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
import type { IncomingEmail, ProcessResult } from "../types";
import { processEmail, type PipelineOptions } from "../pipeline";
import type { PipelineContext } from "../pipeline/adapters";
import { log, logField } from "../util/log";
import { EmailTooLargeError, classifyGmailError, type GmailClient } from "./gmailClient";
import { PlanLimitExceededError } from "../billing/plans";
import { markMonthlyCaseLimit } from "../billing/processing";
import { receivedBeforeReconnectFloor } from "./sync";

export async function ingestNewEmails(
  gmail: GmailClient,
  ctx: PipelineContext,
  lookbackDays: number,
  opts: PipelineOptions | undefined,
  /** The organization whose CONNECTION this mailbox is. Required: ownership is
   *  bound here, at the connector boundary, and is never re-derived later from
   *  a recipient header. */
  organizationId: number,
  /** Resume-window work is ordered by message receivedAt, not Gmail's page order. */
  oldestFirst = false,
  /**
   * The organization's D2 RECONNECT FLOOR (see `receivedBeforeReconnectFloor`),
   * or null. A NORMAL sync passes the stored floor; the operator-explicit
   * backfill (`syncOrganizationMailbox` with `lookbackDays` supplied) passes
   * null and therefore still ingests deep history on purpose.
   */
  reconnectFloorAt: string | null = null
): Promise<ProcessResult[]> {
  const { repo } = ctx;
  // SUSPENSION: a suspended institution's mailbox is not polled at all. Nothing
  // is fetched, nothing is filed, no reply is drafted and no case is created —
  // the subscription and the data remain, the service does not run.
  if (repo.isOrganizationSuspended(organizationId)) {
    log(`ingestion: organization #${organizationId} is suspended — mailbox not polled`);
    return [];
  }
  let ids: string[];
  try {
    ids = await gmail.listRecentMessageIds(lookbackDays, oldestFirst ? { maxPages: Number.MAX_SAFE_INTEGER } : undefined);
  } catch (e) {
    // One refresh-token failure must not silently stop ingestion: report it
    // and try again on the next poll. The notification names the ORGANIZATION
    // whose mailbox failed, so its own staff — not every tenant — see it.
    const msg = (e as Error).message || String(e);
    log(`ingestion: organization #${organizationId} mailbox listing failed — ${logField(msg)}`, "error");
    repo.notify(
      "review_needed",
      `Mail sync failed for organization #${organizationId} (${gmail.watchTarget()}): ${msg.slice(0, 200)} — an administrator must check this organization's connection`,
      null,
      null,
      organizationId,
      0,
    );
    throw e;
  }
  const cached = new Map<string, IncomingEmail | null>();
  const handleFetchFailure = (id: string, e: unknown): void => {
    const msg = (e as Error).message || String(e);
    if (e instanceof EmailTooLargeError) {
      repo.parkDeadLetter({ organizationId, message_id: id, subject: "", from_addr: "", error: msg });
      repo.notify("review_needed", `Oversized mail parked (~${(e.sizeEstimate / 1024 / 1024).toFixed(0)} MB): ask the sender for smaller scans`, null, null, organizationId, 0);
      log(`ingestion: ${id} parked — ${logField(msg)}`, "error");
      return;
    }
    if (classifyGmailError(e).outcome === "revoked_token") {
      log(`ingestion: organization #${organizationId} authorization failed while fetching ${logField(id)}`, "error");
      throw e;
    }
    const dl = repo.recordDeadLetter({ organizationId, message_id: id, subject: "", from_addr: "", error: msg });
    if (dl.dead) {
      repo.notify("review_needed", `Message ${id} failed ${dl.attempts} times and was parked: ${msg.slice(0, 200)}`, null, null, organizationId, 0);
      log(`ingestion: ${id} dead-lettered after ${dl.attempts} attempts — ${logField(msg)}`, "error");
    } else {
      log(`ingestion: failed to fetch ${id} (attempt ${dl.attempts}): ${logField(msg)}`, "error");
    }
  };
  if (oldestFirst) {
    // Gmail page order is not used as a correctness assumption: fetch the
    // resume window once, then order by the message's own receivedAt timestamp.
    for (const id of ids) {
      if (repo.isProcessed(id, organizationId) || repo.isDeadLetter(id, organizationId)) continue;
      try { cached.set(id, await gmail.fetchEmail(id)); }
      catch (error) { cached.set(id, null); handleFetchFailure(id, error); }
    }
    ids.sort((a, b) => {
      const time = (cached.get(a)?.receivedAt ?? "9999-12-31T23:59:59.999Z");
      const other = (cached.get(b)?.receivedAt ?? "9999-12-31T23:59:59.999Z");
      return time.localeCompare(other) || a.localeCompare(b);
    });
  }
  log(`ingestion: ${ids.length} recent message(s) in ${gmail.watchTarget()} for organization #${organizationId}`);
  const results: ProcessResult[] = [];

  for (const id of ids) {
    // Duplicate handling belongs to the CONNECTION: the same message id may
    // legitimately appear in two tenants' mailboxes, and one tenant having
    // processed it must not suppress the other.
    if (repo.isProcessed(id, organizationId)) continue;
    if (repo.isDeadLetter(id, organizationId)) continue; // parked → a human owns it now

    let email: IncomingEmail | null;
    if (cached.has(id)) {
      email = cached.get(id) ?? null;
      if (!email) continue;
    } else {
      try { email = await gmail.fetchEmail(id); }
      catch (error) { handleFetchFailure(id, error); continue; }
    }

    // D2 RECONNECT FLOOR. The processed-mail ledger purge that follows a
    // >90-day disconnect deleted this organization's "already processed"
    // records, so pre-disconnect history would look new. Normal sync skips it;
    // this happens BEFORE the pipeline, so a skipped message consumes no
    // processing allowance (message/attachment/case) and creates no hold, case
    // or reply. The operator-explicit backfill passes no floor at all.
    if (receivedBeforeReconnectFloor(email.receivedAt, reconnectFloorAt)) {
      log(`ingestion: ${logField(id)} received ${logField(email.receivedAt)} is before the reconnect floor — skipped (explicit backfill still ingests it)`, "warn");
      continue;
    }

    // OWNERSHIP IS BOUND HERE — and checked, never assumed.
    //
    // The message came out of THIS organization's mailbox through THIS
    // organization's credentials, which is authoritative. But an address header
    // can still DISAGREE with that binding: a forwarded message that names
    // another institution's intake address, or one that names two institutions
    // at once. Those are not ties to break and not mail to refile — they are
    // held for an operator, where no customer can see them and no case is
    // created. An address never moves mail into another tenant.
    const attribution = repo.organizationForInboundAddress(email.to);
    if (attribution.kind === "conflict") {
      repo.holdIntake({
        messageId: email.id, connectionOrganizationId: organizationId,
        deliveredTo: email.to, envelopeFrom: email.from, subject: email.subject,
        reason: "conflicting_inbound_addresses",
        detail: `connected to #${organizationId}; message names #${attribution.organizationIds.join(" and #")}`,
      });
      log(`ingestion: held ${logField(email.id)} — conflicting tenant addresses`, "warn");
      continue;
    }
    if (attribution.kind === "matched" && attribution.organizationId !== organizationId) {
      repo.holdIntake({
        messageId: email.id, connectionOrganizationId: organizationId,
        deliveredTo: email.to, envelopeFrom: email.from, subject: email.subject,
        reason: "address_belongs_to_another_tenant",
        detail: `mailbox belongs to #${organizationId}; message addressed to #${attribution.organizationId}`,
      });
      log(`ingestion: held ${logField(email.id)} — addressed to another tenant`, "warn");
      continue;
    }
    email.organizationId = organizationId;

    log(`ingestion: processing "${logField(email.subject)}" from ${logField(email.from)} → organization #${organizationId}`);
    try {
      results.push(await processEmail(email, ctx, opts));
      // Successful processing clears any earlier failure record for this
      // connection only.
      repo.clearDeadLetterByMessage(email.id, organizationId);
    } catch (e) {
      // Message/attachment allowance denials are not poison mail. The pipeline
      // wrapper released its claim; leave Gmail and dead-letter state untouched
      // so the next UTC month can list and admit this message automatically.
      if (e instanceof PlanLimitExceededError) {
        if (e.limitKey === "monthlyMessages" || e.limitKey === "monthlyAttachments" || e.limitKey === "monthlyCases") {
          if (e.limitKey === "monthlyCases") markMonthlyCaseLimit(repo.db, organizationId, e.used, e.limit, opts?.now ?? new Date());
          log(`ingestion: ${email.id} denied by retryable ${e.limitKey} allowance; left in Gmail`, "warn");
          continue;
        }
        const detail = `${e.message} Original message remains in Gmail; no case was created.`;
        repo.parkDeadLetter({ organizationId, message_id: email.id, subject: email.subject, from_addr: email.from, error: detail, demo: 0 });
        repo.notify("review_needed", `Inbound message parked at ${e.limitKey} allowance — no case was created; review usage before retrying.`, null, null, organizationId, 0);
        log(`ingestion: ${email.id} parked by ${e.limitKey} plan allowance`, "warn");
        continue;
      }
      // One poison email (constraint race, pathological PDF, DB hiccup) must
      // not kill the rest of the batch — and it must not vanish either.
      const msg = (e as Error).message || String(e);
      const dl = repo.recordDeadLetter({
        organizationId,
        message_id: email.id,
        subject: email.subject,
        from_addr: email.from,
        error: msg,
        demo: 0,
      });
      if (dl.dead) {
        repo.notify(
          "review_needed",
          `Message "${email.subject}" from ${email.from} failed ${dl.attempts} times and was parked: ${msg.slice(0, 200)}`,
          null,
          null,
          organizationId,
          0,
        );
        log(`ingestion: "${logField(email.subject)}" dead-lettered after ${dl.attempts} attempts`, "error");
      } else {
        log(`ingestion: "${logField(email.subject)}" failed processing (attempt ${dl.attempts}): ${logField(msg)}`, "error");
      }
    }
  }
  return results;
}
