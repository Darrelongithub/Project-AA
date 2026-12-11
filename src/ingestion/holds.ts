/**
 * Held intake — mail that could not be attributed to exactly one institution.
 *
 * Such a message creates no case, appears in no institution's inbox, and is
 * invisible to every customer. The platform operator releases it to one
 * institution (or discards it). Released mail is fetched and processed on that
 * institution's next sync pass, bound to that institution explicitly.
 */
import type { Repo } from "../db/repo";
import type { PipelineContext } from "../pipeline/adapters";
import { processEmail } from "../pipeline";
import { log } from "../util/log";

/** The minimum surface of GmailClient this needs (tests use a fake). */
export interface HoldMailbox {
  fetchEmail(messageId: string): Promise<import("../types").IncomingEmail>;
}

export async function processReleasedHolds(
  repo: Repo,
  ctx: PipelineContext,
  mailbox: HoldMailbox,
  organizationId: number,
  options: { autoMissingDocsEmails: boolean; autoStatusAnswers: boolean },
): Promise<number> {
  let processed = 0;
  for (const hold of repo.listReleasedHoldsForOrganization(organizationId)) {
    try {
      if (repo.isProcessed(hold.messageId, organizationId)) {
        repo.completeIntakeHold(hold.id, "already processed");
        continue;
      }
      const email = await mailbox.fetchEmail(hold.messageId);
      email.organizationId = organizationId;
      await processEmail(email, ctx, options);
      repo.completeIntakeHold(hold.id, `released to organization #${organizationId}`);
      repo.audit(null, "system", "intake_hold_released_processed", `${hold.messageId} → organization ${organizationId}`);
      processed++;
    } catch (error) {
      const message = (error as Error).message;
      repo.recordGmailError(organizationId, `held message ${hold.messageId} failed: ${message}`);
      log(`released hold ${hold.messageId.slice(0, 80)} failed for organization #${organizationId}: ${message.slice(0, 200)}`, "error");
    }
  }
  return processed;
}
