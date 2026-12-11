/**
 * Shared delivery dispatcher: manual approvals and automatic replies use
 * this ONE implementation. Every send is a persisted intent with a unique
 * application decision key, claimed atomically under a lease, with gates
 * rechecked before dispatch and every attempt recorded separately.
 *
 * Truthfulness rules:
 *  - `accepted` means the provider accepted the message (HTTP 200) —
 *    never "recipient delivered".
 *  - A timeout / no-response after the request may have reached the
 *    provider is `uncertain`: never blindly resent.
 *  - Test doubles are visibly simulated (`simulated=1`) and never
 *    recorded as genuine provider acceptance.
 *  - Mock/offline senders (delivers !== true) produce `held` intents
 *    with an explicit reason — never a fake acceptance.
 */
import * as crypto from "crypto";
import type { Repo } from "../db/repo";
import type { EmailSender, SendExtras } from "../pipeline/adapters";
import type { AttemptOutcome, DeliveryStatus, HeldReason } from "../types";
import { BillingRepository } from "../db/billing";
import { billingAccess, billingEnforcementMode } from "../billing/policy";
import { classifyGmailError } from "../ingestion/gmailClient";
import { log, logField } from "../util/log";

export interface DeliverInput {
  repo: Repo;
  senderForOrg: (organizationId: number) => EmailSender | null;
  organizationId: number;
  applicantId?: number | null;
  to: string;
  subject: string;
  body: string;
  threadId: string;
  extras?: SendExtras;
  decisionKey: string;
  origin: "auto" | "manual";
  /** Caller-side gate already evaluated (draft_mode, category_not_allowed,
   *  evidence_review, permission_required). Held without dispatch. */
  preHeldReason?: HeldReason | null;
  /** Incoming mail was auto-generated/bounce/list mail (loop protection). */
  loopProtected?: boolean;
  /** Injectable sleep for bounded retries (tests). */
  sleep?: (ms: number) => Promise<void>;
}

export interface DeliverResult {
  status: DeliveryStatus;
  heldReason: HeldReason | null;
  intentId: number;
  providerMessageId: string | null;
  providerThreadId: string | null;
  simulated: boolean;
  error?: string;
}

const MAX_ATTEMPTS = 3;
const RETRY_DELAYS_MS = [250, 1000];

export function stableMessageId(decisionKey: string): string {
  return `${crypto.createHash("sha256").update(decisionKey).digest("hex").slice(0, 32)}@project-aa.local`;
}

export function autoDecisionKey(applicantId: number, triggeringEmailId: string, templateKey: string): string {
  return crypto.createHash("sha256").update(`auto:${applicantId}:${triggeringEmailId}:${templateKey}`).digest("hex");
}

export async function deliverEmail(input: DeliverInput): Promise<DeliverResult> {
  const { repo, organizationId } = input;
  const sleep = input.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  // Idempotency: an existing terminal intent is returned, never resent.
  const existing = repo.getIntentByDecisionKey(input.decisionKey);
  if (existing) {
    if (existing.status === "accepted") {
      return { status: "accepted", heldReason: null, intentId: existing.id, providerMessageId: existing.provider_message_id, providerThreadId: existing.provider_thread_id, simulated: existing.simulated === 1 };
    }
    if (existing.status === "uncertain") {
      return { status: "held", heldReason: "uncertain_review", intentId: existing.id, providerMessageId: null, providerThreadId: null, simulated: false, error: "Previous attempt ended with an uncertain outcome — review required before resending." };
    }
    if (existing.status === "canceled") {
      return { status: "held", heldReason: "mailbox_disconnected", intentId: existing.id, providerMessageId: null, providerThreadId: null, simulated: false, error: "Delivery was canceled (mailbox disconnected)." };
    }
  }

  const hold = (reason: HeldReason, error?: string): DeliverResult => {
    const intent = repo.createDeliveryIntent({
      organizationId, applicantId: input.applicantId ?? null, decisionKey: input.decisionKey,
      origin: input.origin, toAddress: input.to, subject: input.subject, body: input.body,
      threadId: input.threadId, messageIdHeader: stableMessageId(input.decisionKey),
      status: "held", heldReason: reason,
    });
    repo.recordAttempt({ intentId: intent.id, organizationId, outcome: "held", errorCode: reason, error: error ?? reason });
    repo.audit(input.applicantId ?? null, "system", "delivery_held", `${reason}: "${input.subject}" to ${input.to}`);
    return { status: "held", heldReason: reason, intentId: intent.id, providerMessageId: null, providerThreadId: null, simulated: false, error };
  };

  // ── Pre-dispatch gates (rechecked on every dispatch) ────────────────────
  if (repo.organizationSuspension(organizationId).suspended) {
    return hold("organization_suspended", "This workspace is suspended — sending is held.");
  }
  const billingMode = billingEnforcementMode(process.env.BILLING_ENFORCEMENT);
  if (billingMode === "enforce") {
    const entitlement = billingAccess(new BillingRepository(repo.db).get(organizationId), new Date());
    if (entitlement.decision !== "full_access") {
      return hold("billing_restricted", `Sending is restricted while billing is unresolved (${entitlement.reason}).`);
    }
  }
  if (input.origin === "auto" && repo.getSetting(`automation_paused_${organizationId}`, repo.getSetting("automation_paused", "")) === "1") {
    return hold("automation_paused", "Automated sending is paused (emergency pause).");
  }
  if (input.loopProtected) {
    return hold("loop_protection", "Auto-generated/bounce/list mail is never auto-answered.");
  }
  if (input.preHeldReason) {
    return hold(input.preHeldReason);
  }
  const sender = input.senderForOrg(organizationId);
  if (!sender || sender.delivers !== true) {
    return hold("mailbox_disconnected", "No connected mailbox for this workspace — nothing was sent.");
  }
  if (input.origin === "auto") {
    const budgetRaw = repo.getSetting(`send_budget_per_day_${organizationId}`, repo.getSetting("send_budget_per_day", "500"));
    const budget = Number(budgetRaw);
    if (Number.isFinite(budget) && budget >= 0 && repo.countAcceptedToday(organizationId) >= budget) {
      return hold("send_budget_exceeded", `Daily send budget (${budget}) reached for this workspace.`);
    }
  }

  // ── Claim + dispatch ────────────────────────────────────────────────────
  const intent = repo.createDeliveryIntent({
    organizationId, applicantId: input.applicantId ?? null, decisionKey: input.decisionKey,
    origin: input.origin, toAddress: input.to, subject: input.subject, body: input.body,
    threadId: input.threadId, messageIdHeader: stableMessageId(input.decisionKey),
    status: "queued",
  });
  if (!repo.claimIntent(intent.id, `dispatcher:${process.pid}`)) {
    const current = repo.getIntent(intent.id)!;
    return { status: current.status, heldReason: current.held_reason, intentId: intent.id, providerMessageId: current.provider_message_id, providerThreadId: current.provider_thread_id, simulated: current.simulated === 1, error: "Intent is already being dispatched." };
  }

  const extras: SendExtras = { ...(input.extras ?? {}), organizationId, messageId: stableMessageId(input.decisionKey) };
  let lastError = "";
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const outcome = await sender.send(input.to, input.subject, input.body, input.threadId, extras);
      const simulated = outcome?.simulated === true;
      const providerMessageId = outcome?.providerMessageId ?? null;
      const providerThreadId = outcome?.providerThreadId ?? null;
      if (simulated) {
        repo.updateIntent(intent.id, { status: "held", heldReason: "simulated", simulated: 1 });
        repo.recordAttempt({ intentId: intent.id, organizationId, outcome: "accepted_simulated", simulated: 1 });
        repo.audit(input.applicantId ?? null, "system", "delivery_simulated", "Simulated only — no provider acceptance.");
        return { status: "held", heldReason: "simulated", intentId: intent.id, providerMessageId: null, providerThreadId: null, simulated: true, error: "Simulated only — no email was submitted to a provider." };
      }
      repo.updateIntent(intent.id, { status: "accepted", providerMessageId, providerThreadId, simulated: 0 });
      repo.recordAttempt({
        intentId: intent.id, organizationId,
        outcome: simulated ? "accepted_simulated" : "accepted",
        providerMessageId, providerThreadId, simulated: simulated ? 1 : 0,
      });
      repo.audit(input.applicantId ?? null, "system", simulated ? "delivery_accepted_simulated" : "delivery_accepted",
        `${simulated ? "SIMULATED send accepted by test double" : `Provider accepted message ${providerMessageId ?? "(no id)"}`}: "${input.subject}" to ${input.to}`);
      return { status: "accepted", heldReason: null, intentId: intent.id, providerMessageId, providerThreadId, simulated };
    } catch (e) {
      const classified = classifyGmailError(e);
      lastError = classified.message;
      const outcome: AttemptOutcome = classified.outcome;
      repo.recordAttempt({ intentId: intent.id, organizationId, outcome, errorCode: classified.code, error: classified.message.slice(0, 500) });
      log(`delivery: attempt ${attempt} for intent ${intent.id} -> ${classified.outcome} (${logField(classified.code)})`, classified.ambiguous ? "warn" : "error");
      if (classified.ambiguous) {
        // Crash/timeout after possible provider acceptance: uncertain.
        // Never blindly resend — a human reconciles.
        repo.updateIntent(intent.id, { status: "uncertain" });
        repo.audit(input.applicantId ?? null, "system", "delivery_uncertain", `Send outcome uncertain (${classified.code}) — review required, not resent: "${input.subject}"`);
        return { status: "uncertain", heldReason: null, intentId: intent.id, providerMessageId: null, providerThreadId: null, simulated: false, error: classified.message };
      }
      if (!classified.retryable || attempt >= MAX_ATTEMPTS) {
        repo.updateIntent(intent.id, { status: "failed" });
        repo.audit(input.applicantId ?? null, "system", "delivery_failed", `Send failed (${classified.code}): ${classified.message.slice(0, 200)}`);
        return { status: "failed", heldReason: null, intentId: intent.id, providerMessageId: null, providerThreadId: null, simulated: false, error: classified.message };
      }
      await sleep(RETRY_DELAYS_MS[Math.min(attempt - 1, RETRY_DELAYS_MS.length - 1)]);
    }
  }
  repo.updateIntent(intent.id, { status: "failed" });
  return { status: "failed", heldReason: null, intentId: intent.id, providerMessageId: null, providerThreadId: null, simulated: false, error: lastError };
}

/** Bounce / auto-generated / list mail detection for loop protection. */
export function isLoopProtectedMail(email: { from: string; subject: string; headers?: Record<string, string> }): boolean {
  const headers = email.headers ?? {};
  const autoSubmitted = String(headers["auto-submitted"] ?? "").toLowerCase();
  if (autoSubmitted && autoSubmitted !== "no") return true;
  if (headers["x-failed-recipients"] || headers["x-failed-recipient"] || headers["list-id"] || headers["list-unsubscribe"]) return true;
  if (/^(bulk|list|junk)$/i.test(String(headers["precedence"] ?? "").trim())) return true;
  if (/mailer-daemon|postmaster|delivery.*status.*notification/i.test(email.from)) return true;
  if (/delivery status notification|undelivered mail returned|failure notice|message not delivered/i.test(email.subject)) return true;
  return false;
}
