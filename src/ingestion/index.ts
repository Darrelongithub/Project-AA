/**
 * /ingestion — detect new emails and hand them to the pipeline.
 * Idempotent: processed message ids are recorded and never re-processed.
 *
 * Round 19: POISON MAIL is isolated, not skipped. A message that keeps
 * failing (pathological attachment, provider hiccup) accumulates attempts in
 * the dead-letter table; after the retry budget it is parked and surfaced
 * to a human with the reason. Oversized mail is parked at once — retrying a
 * 40 MB scan five times gains nothing. A single auth failure (refresh token
 * expired) logs loudly and notifies staff instead of silently ending the
 * poll.
 */
import type { ProcessResult } from "../types";
import { processEmail, type PipelineOptions } from "../pipeline";
import type { PipelineContext } from "../pipeline/adapters";
import { log, logField } from "../util/log";
import { EmailTooLargeError, type GmailClient } from "./gmailClient";

export async function ingestNewEmails(
  gmail: GmailClient,
  ctx: PipelineContext,
  lookbackDays: number,
  opts?: PipelineOptions,
  /** The tenant that OWNS this mailbox connection. Mail fetched through a
   *  tenant's own connection belongs to that tenant unless it names a different
   *  tenant's address — which is a conflict, held for an operator, never a
   *  guess. */
  boundOrganizationId?: number,
): Promise<ProcessResult[]> {
  const { repo } = ctx;
  let ids: string[];
  try {
    ids = await gmail.listRecentMessageIds(lookbackDays);
  } catch (e) {
    // One refresh-token failure must not silently stop ingestion: report it
    // and try again on the next poll.
    const msg = (e as Error).message || String(e);
    log(`ingestion: mailbox listing failed — ${logField(msg)}`, "error");
    repo.notify(
      "review_needed",
      `Gmail sync failed (${gmail.watchTarget()}): ${msg.slice(0, 200)} — check the Gmail connection settings`,
      null
    );
    return [];
  }
  log(`ingestion: ${ids.length} recent message(s) in ${gmail.watchTarget()}`);
  const results: ProcessResult[] = [];

  for (const id of ids) {
    if (repo.isProcessed(id)) continue;
    if (repo.isDeadLetter(id)) continue; // parked → a human owns it now

    let email;
    try {
      email = await gmail.fetchEmail(id);
    } catch (e) {
      const msg = (e as Error).message || String(e);
      if (e instanceof EmailTooLargeError) {
        repo.parkDeadLetter({ message_id: id, subject: "", from_addr: "", error: msg });
        repo.notify("review_needed", `Oversized mail parked (~${(e.sizeEstimate / 1024 / 1024).toFixed(0)} MB): ask the sender for smaller scans`, null);
        log(`ingestion: ${id} parked — ${logField(msg)}`, "error");
        continue;
      }
      const dl = repo.recordDeadLetter({ message_id: id, subject: "", from_addr: "", error: msg });
      if (dl.dead) {
        repo.notify("review_needed", `Message ${id} failed ${dl.attempts} times and was parked: ${msg.slice(0, 200)}`, null);
        log(`ingestion: ${id} dead-lettered after ${dl.attempts} attempts — ${logField(msg)}`, "error");
      } else {
        log(`ingestion: failed to fetch ${id} (attempt ${dl.attempts}): ${logField(msg)}`, "error");
      }
      continue;
    }

    // WHICH tenant owns this message? Never a silent fallback.
    //
    //  - Fetched through a tenant's own connection: that tenant owns it, unless
    //    the message names ANOTHER tenant's inbound address (shared mailbox) —
    //    a conflict, held for an operator.
    //  - Address-based intake (webhook/CLI): exactly one matching address wins;
    //    two matching addresses are a conflict; no match resolves only when the
    //    installation has exactly one organization. Anything else is HELD.
    //
    // A hold is visible to no customer and creates no case: the product does
    // not file one institution's correspondence inside another's workspace.
    const attribution = repo.organizationForInboundAddress(email.to);
    let targetOrganization: number | null = null;
    if (boundOrganizationId !== undefined) {
      if (attribution.kind === "conflict") {
        repo.holdIntake({
          messageId: email.id, connectionOrganizationId: boundOrganizationId,
          deliveredTo: email.to, envelopeFrom: email.from, subject: email.subject,
          reason: "conflicting_inbound_addresses",
          detail: `connected to #${boundOrganizationId}; message names #${attribution.organizationIds.join(" and #")}`,
        });
        log(`ingestion: held ${logField(email.id)} — conflicting tenant addresses`, "warn");
        continue;
      }
      if (attribution.kind === "matched" && attribution.organizationId !== boundOrganizationId) {
        repo.holdIntake({
          messageId: email.id, connectionOrganizationId: boundOrganizationId,
          deliveredTo: email.to, envelopeFrom: email.from, subject: email.subject,
          reason: "address_belongs_to_another_tenant",
          detail: `mailbox belongs to #${boundOrganizationId}; message addressed to #${attribution.organizationId}`,
        });
        log(`ingestion: held ${logField(email.id)} — addressed to another tenant`, "warn");
        continue;
      }
      targetOrganization = boundOrganizationId;
    } else if (attribution.kind === "matched") {
      targetOrganization = attribution.organizationId;
    } else if (attribution.kind === "conflict") {
      repo.holdIntake({
        messageId: email.id, deliveredTo: email.to, envelopeFrom: email.from, subject: email.subject,
        reason: "conflicting_inbound_addresses",
        detail: `message names #${attribution.organizationIds.join(" and #")}`,
      });
      log(`ingestion: held ${logField(email.id)} — conflicting tenant addresses`, "warn");
      continue;
    } else {
      const only = repo.onlyOrganizationId();
      if (only === null) {
        repo.holdIntake({
          messageId: email.id, deliveredTo: email.to, envelopeFrom: email.from, subject: email.subject,
          reason: "unmatched_recipient",
          detail: "no organization owns this address and the installation has more than one tenant",
        });
        log(`ingestion: held ${logField(email.id)} — no tenant owns the recipient address`, "warn");
        continue;
      }
      targetOrganization = only;
    }

    // A suspended institution does not process mail. The message is left
    // unprocessed so it flows again after reactivation.
    if (repo.isOrganizationSuspended(targetOrganization)) {
      log(`ingestion: organization #${targetOrganization} is suspended — mail left unprocessed`, "warn");
      continue;
    }
    email.organizationId = targetOrganization;

    log(`ingestion: processing "${logField(email.subject)}" from ${logField(email.from)} → organization #${targetOrganization}`);
    try {
      results.push(await processEmail(email, ctx, opts));
      // Successful processing clears any earlier failure record.
      repo.clearDeadLetterByMessage(email.id);
    } catch (e) {
      // One poison email (constraint race, pathological PDF, DB hiccup) must
      // not kill the rest of the batch — and it must not vanish either.
      const msg = (e as Error).message || String(e);
      const dl = repo.recordDeadLetter({
        message_id: email.id,
        subject: email.subject,
        from_addr: email.from,
        error: msg,
      });
      if (dl.dead) {
        repo.notify(
          "review_needed",
          `Message "${email.subject}" from ${email.from} failed ${dl.attempts} times and was parked: ${msg.slice(0, 200)}`,
          null
        );
        log(`ingestion: "${logField(email.subject)}" dead-lettered after ${dl.attempts} attempts`, "error");
      } else {
        log(`ingestion: "${logField(email.subject)}" failed processing (attempt ${dl.attempts}): ${logField(msg)}`, "error");
      }
    }
  }
  return results;
}
