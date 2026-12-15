/**
 * Delivery-intent ledger — the one place outbound mailbox sends are recorded
 * and classified.
 *
 * The contract (docs/activation-email-contract.md, release-matrix gate
 * "Delivery intent/attempt ledger and ambiguous-send review"):
 *
 *   1. BEFORE the provider call, a durable intent row is written with a
 *      unique idempotency key. A repeated logical send (double click, retried
 *      job, duplicate sweeper) finds that row and is refused — it never
 *      creates a second attempt, let alone a second email.
 *   2. A provider-accepted answer records the provider message/thread ids and
 *      the attempt is `provider_accepted`.
 *   3. A definitive refusal (4xx, quota, bad credentials) is
 *      `provider_rejected`: resending is safe. The caller may retry with a NEW
 *      logical key; the ledger derives `key:2`, `key:3`… automatically.
 *   4. An acceptance-unknown outcome (timeout, dropped connection, provider
 *      5xx) is `held_ambiguous`: the mail may already be on the wire. Every
 *      further send for the case is blocked until a human checks the mailbox
 *      and reconciles the attempt (`provider_accepted` or
 *      `provider_rejected`). Acceptance-unknown NEVER causes a blind resend.
 *
 * A sender that does not declare delivery (`senderDeliversFor` is not exactly
 * true) is never asked to send and never earns a ledger row.
 */
import type { Repo } from "../db/repo";
import type { DeliveryAttemptRow } from "../types";
import { senderDeliversFor, type EmailSender, type SendExtras } from "../pipeline/adapters";
import { classifyGmailError, type SendResult } from "../ingestion/gmailClient";
import { MailDeliveryUnavailableError } from "./errors";

export { MailDeliveryUnavailableError };

export interface DeliveryRequest {
  repo: Repo;
  sender: EmailSender;
  organizationId: number;
  applicantId: number;
  to: string;
  subject: string;
  body: string;
  threadId: string;
  extras: SendExtras | undefined;
  /** Who triggered the send: a staff username, or "system" for automation. */
  actorKind: "staff" | "system";
  actorRef: string;
  /** Stable identity of the LOGICAL send (e.g. `draft:42`, `auto:msg-1`). */
  idempotencyKey: string;
  /** The held outbox draft this send belongs to, when there is one. */
  outboxId?: number | null;
}

export type DeliveryOutcome =
  | { status: "sent"; attempt: DeliveryAttemptRow; result: SendResult }
  | { status: "ambiguous"; attempt: DeliveryAttemptRow; error: unknown; message: string }
  | { status: "rejected"; attempt: DeliveryAttemptRow; error: unknown; message: string }
  | { status: "blocked"; attempt: DeliveryAttemptRow | undefined; reason: "already_delivered" | "unresolved" };

/** Is this error a pre-wire "mail is not connected" refusal? Covers both the
 *  web-layer error class and the GmailSender's own "not connected" throw —
 *  neither touched the wire, so neither can be an ambiguous outcome. */
function isUnavailable(e: unknown): boolean {
  if (e instanceof MailDeliveryUnavailableError) return true;
  const message = e instanceof Error ? e.message : String(e ?? "");
  return /not connected/i.test(message);
}

/** UNIQUE-constraint failure on the idempotency key (a racing identical send). */
function isDuplicateKeyError(e: unknown): boolean {
  const err = e as { code?: string; message?: string };
  return /SQLITE_CONSTRAINT/i.test(String(err?.code ?? "")) && /idempotency_key/i.test(String(err?.message ?? ""));
}

/**
 * Execute one logical send through the ledger. Never throws a provider
 * failure: definitive refusals and ambiguous outcomes come back as values so
 * each caller can keep its own audit/notification wording. The one exception
 * that IS thrown is `MailDeliveryUnavailableError` — raised BEFORE any ledger
 * row is written, so an offline install leaves no trace of an attempt.
 */
export async function deliverWithLedger(req: DeliveryRequest): Promise<DeliveryOutcome> {
  const { repo, sender, organizationId, applicantId, idempotencyKey } = req;

  // No intent row, no provider call, no attempt: an undeclared/offline sender
  // must not even see the message.
  if (!senderDeliversFor(sender, organizationId)) throw new MailDeliveryUnavailableError();

  // Matching logical attempts: the base key and any retry suffixes (`key:2`…).
  const prior = repo.deliveryAttemptsByKey(idempotencyKey, organizationId);
  const accepted = prior.find((row) => row.state === "provider_accepted");
  if (accepted) return { status: "blocked", attempt: accepted, reason: "already_delivered" };
  const unresolvedForKey = prior.find((row) => row.state === "held_ambiguous" || row.state === "intent_recorded");
  if (unresolvedForKey) return { status: "blocked", attempt: unresolvedForKey, reason: "unresolved" };

  // Case-wide hold: while ANY attempt for this case is unresolved, nothing
  // else leaves the building — the operator resolves the mailbox question
  // first (conflicts-to-hold, never send two uncertain messages).
  const pending = repo.pendingDeliveryAttemptFor(applicantId, organizationId);
  if (pending) return { status: "blocked", attempt: pending, reason: "unresolved" };

  const attemptKey = prior.length === 0 ? idempotencyKey : `${idempotencyKey}:${prior.length + 1}`;
  let attemptId: number;
  try {
    attemptId = repo.recordDeliveryIntent({
      organization_id: organizationId,
      applicant_id: applicantId,
      outbox_id: req.outboxId ?? null,
      idempotency_key: attemptKey,
      to_address: req.to,
      subject: req.subject,
      actor_kind: req.actorKind,
      actor_ref: req.actorRef,
    });
  } catch (e) {
    if (isDuplicateKeyError(e)) {
      const raced = repo.getDeliveryAttemptByKey(attemptKey, organizationId);
      return { status: "blocked", attempt: raced, reason: "already_delivered" };
    }
    throw e;
  }

  try {
    const raw = await sender.send(req.to, req.subject, req.body, req.threadId, req.extras, organizationId);
    const result: SendResult = {
      providerMessageId: typeof raw?.providerMessageId === "string" ? raw.providerMessageId : null,
      providerThreadId: typeof raw?.providerThreadId === "string" ? raw.providerThreadId : req.threadId || null,
    };
    repo.markProviderAccepted(attemptId, result.providerMessageId, result.providerThreadId);
    return { status: "sent", attempt: repo.getDeliveryAttempt(attemptId, organizationId)!, result };
  } catch (e) {
    if (isUnavailable(e)) {
      // The sender refused before touching the wire: definitively not sent.
      repo.markProviderRejected(attemptId, "mail_unavailable");
      throw e instanceof MailDeliveryUnavailableError
        ? e
        : new MailDeliveryUnavailableError(e instanceof Error ? e.message : undefined);
    }
    const classification = classifyGmailError(e);
    const message = classification.message || (e instanceof Error ? e.message : String(e));
    if (classification.ambiguous) {
      repo.markHeldAmbiguous(attemptId, classification.code);
      return { status: "ambiguous", attempt: repo.getDeliveryAttempt(attemptId, organizationId)!, error: e, message };
    }
    repo.markProviderRejected(attemptId, classification.code);
    return { status: "rejected", attempt: repo.getDeliveryAttempt(attemptId, organizationId)!, error: e, message };
  }
}

/** Human-facing detail line for a duplicate/unresolved block. */
export function blockedDeliveryMessage(outcome: DeliveryOutcome & { status: "blocked" }): string {
  if (outcome.reason === "already_delivered") {
    return "That reply was already delivered by the provider — nothing was sent again.";
  }
  const id = outcome.attempt ? ` (#${outcome.attempt.id})` : "";
  return `An earlier send for this case has an uncertain outcome${id} — check the mailbox and record the delivery outcome before resending.`;
}
