/**
 * ARS background sweeps and inbound intelligence orchestration:
 *  - analyzeAndRouteInboundEmail: language, sensitivity, spam, duplicate, KB, routing, workflows
 *  - runScheduledEmailSweep: future & recurring scheduled sends with delivery reporting
 *  - runAutomatedFollowupSweep: event/condition-driven reminders + auto-cancel + history
 *  - runBulkCampaignSweep: confirmed/scheduled bulk sending with unsubscribe & rate limits
 *  - runStaleMailboxMonitorSweep: alerts admins when a connected mailbox stops syncing
 *  - runJobQueueSweep: reliable background task runner with exponential backoff & DLQ
 */
import type { Repo } from "../db/repo";
import type { ArsRepo } from "../db/ars-repo";
import { senderDeliversFor, type PipelineContext, type SendExtras } from "../pipeline/adapters";
import { deliverWithLedger } from "../delivery/ledger";
import { organizationName, organizationSender, emailBanner } from "../branding";
import { BillingRepository } from "../db/billing";
import { billingAccess, billingEnforcementMode } from "../billing/policy";
import { log, logField } from "../util/log";
import { detectLanguage } from "../ai/language";
import { detectSensitiveContent } from "../security/sensitive";
import { detectSpam, evaluateRoutingRules, normalizeEnquiryHash } from "../routing";
import { nextRecurrenceIso, splitRecipients } from "../scheduling";
import { executeWorkflowSteps, parseWorkflowSteps } from "../workflows/engine";
import { checkSendRateLimit, detectStaleMailboxes, isAutomationPaused, recordOutboundSend, retryBackoffIso } from "../ops/automation-controls";
import { createUnsubscribeToken, dispatchOutboundWebhook } from "../integrations/registry";

/**
 * Claim lease for rows a sweep has moved into an in-flight state
 * ('running' in job_queue, 'sending' in scheduled_emails/bulk_campaigns).
 * A crash between claim and finalize strands the row: no other sweep
 * selects those states, and the retry/cancel/worker paths all refuse them —
 * the work would never run again. Every sweep therefore recovers in-flight
 * rows older than this lease back to a runnable state. Ten minutes sits
 * comfortably above the 5s webhook dispatch timeout (src/web/webhook.ts)
 * and above the per-send loops here, so a live peer worker is never robbed
 * of its claim, while downtime after a restart is bounded to one lease
 * window.
 */
const INFLIGHT_LEASE_MS = 10 * 60_000;
function leaseCutoffIso(): string {
  return new Date(Date.now() - INFLIGHT_LEASE_MS).toISOString();
}

/** Recipients still owed on a resumed attempt (JSON list written when a run
 * ends with a subset rejected). NULL or unusable ⇒ the full recipient list. */
function retryRecipientList(raw: string | null | undefined): string[] | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.length > 0 && parsed.every((x) => typeof x === "string")) return parsed as string[];
  } catch { /* fall through to the full list */ }
  return null;
}

export async function emitWebhookEvent(
  ars: ArsRepo,
  organizationId: number,
  eventName: string,
  payload: Record<string, unknown>,
): Promise<void> {
  const hooks = ars.listOutboundWebhooks(organizationId).filter((h) => h.enabled === 1);
  for (const hook of hooks) {
    let events: string[] = [];
    try { events = JSON.parse(hook.events_json || "[]"); } catch { events = []; }
    if (!events.includes("*") && !events.includes(eventName)) continue;
    const secret = ars.webhookSigningSecret(hook);
    const res = await dispatchOutboundWebhook(hook.target_url, secret, eventName, payload);
    ars.recordWebhookLog(organizationId, hook.id, eventName, res.statusCode, res.ok, res.error, JSON.stringify(payload));
  }
}

export function analyzeAndRouteInboundEmail(
  repo: Repo,
  ars: ArsRepo,
  input: {
    organizationId: number;
    emailId: number | null;
    applicantId: number | null;
    messageId: string;
    fromAddress: string;
    subject: string;
    body: string;
    category: string;
    confidence: number;
    priority: string;
    hasAttachments: boolean;
  },
): {
  language: string;
  sensitive: boolean;
  isSpam: boolean;
  isDuplicate: boolean;
  missingInfo: boolean;
  departmentId: number | null;
  priority: string;
  category: string;
} {
  const text = `${input.subject}\n${input.body}`;
  const lang = detectLanguage(text);
  const sensitiveScan = detectSensitiveContent(input.subject, input.body);
  const spamScan = detectSpam(input.subject, input.body, input.fromAddress);
  const contentHash = normalizeEnquiryHash(input.fromAddress, input.subject, input.body);
  const dupMatch = ars.findRecentDuplicateEmail(input.organizationId, contentHash, input.messageId, 48);
  const dupOf = dupMatch.emailId;
  const isDuplicate = dupMatch.found;

  const routingRules = ars.listRoutingRules(input.organizationId);
  const routed = evaluateRoutingRules(routingRules, {
    fromAddress: input.fromAddress,
    subject: input.subject,
    body: input.body,
    category: input.category,
    priority: input.priority,
  });

  const kb = ars.retrieveKnowledge(input.organizationId, text, {
    departmentId: routed.departmentId,
    limit: 3,
    logGapOnMiss: input.category === "general_enquiry" || input.category === "fee_enquiry" || input.category === "application",
    applicantId: input.applicantId,
    category: routed.category,
  });

  ars.saveEmailAnalysis(input.organizationId, {
    email_id: input.emailId,
    applicant_id: input.applicantId,
    message_id: input.messageId,
    language: lang.code,
    language_confidence: lang.confidence,
    intent: routed.category,
    intent_confidence: input.confidence,
    spam_score: spamScan.score,
    is_spam: spamScan.isSpam,
    spam_reasons: spamScan.reasons,
    is_duplicate: isDuplicate,
    duplicate_of_email_id: dupOf,
    sensitive_flags: sensitiveScan.flags,
    kb_sources: kb.sources.map((s) => ({ kind: s.kind, id: s.id, title: s.title, version: s.version, score: s.score })),
    missing_info: kb.missingInfo,
    suggested_department_id: routed.departmentId,
    content_hash: contentHash,
  });

  let finalDept = routed.departmentId;
  let finalPriority = sensitiveScan.sensitive ? "high" : routed.priority;
  let finalCategory = routed.category;

  if (input.applicantId) {
    if (finalDept) ars.assignCaseDepartment(input.organizationId, input.applicantId, finalDept);
    if (routed.assignToStaffId) {
      repo.db.prepare("UPDATE applicants SET assigned_to = COALESCE(assigned_to, ?) WHERE id = ? AND organization_id = ?")
        .run(routed.assignToStaffId, input.applicantId, input.organizationId);
    }
    if (sensitiveScan.sensitive) {
      const existingFlag = repo.db.prepare("SELECT 1 FROM flags WHERE applicant_id = ? AND type = 'sensitive_content' AND active = 1").get(input.applicantId);
      if (!existingFlag) {
        repo.db.prepare("INSERT INTO flags (applicant_id, type, detail) VALUES (?,?,?)")
          .run(input.applicantId, "sensitive_content", sensitiveScan.flags.map((f) => f.label).join(", "));
      }
      repo.notify("review_needed", `Sensitive information detected (${sensitiveScan.flags.map((f) => f.label).join(", ")}) — held for human review`, input.applicantId);
    }
    if (spamScan.isSpam) {
      const existingFlag = repo.db.prepare("SELECT 1 FROM flags WHERE applicant_id = ? AND type = 'suspected_spam' AND active = 1").get(input.applicantId);
      if (!existingFlag) {
        repo.db.prepare("INSERT INTO flags (applicant_id, type, detail) VALUES (?,?,?)")
          .run(input.applicantId, "suspected_spam", spamScan.reasons.join(", "));
      }
    }
    if (isDuplicate) {
      const existingFlag = repo.db.prepare("SELECT 1 FROM flags WHERE applicant_id = ? AND type = 'duplicate_enquiry' AND active = 1").get(input.applicantId);
      if (!existingFlag) {
        repo.db.prepare("INSERT INTO flags (applicant_id, type, detail) VALUES (?,?,?)")
          .run(input.applicantId, "duplicate_enquiry", dupOf !== null ? `Matches earlier email #${dupOf}` : "Matches an earlier enquiry within 48 hours");
      }
    }
  }

  // Evaluate enabled visual workflows triggered on email_received
  const wfList = ars.listWorkflows(input.organizationId).filter((w) => w.enabled === 1 && w.trigger_event === "email_received");
  for (const wf of wfList) {
    const steps = parseWorkflowSteps(wf.steps_json);
    const result = executeWorkflowSteps(steps, {
      sender: input.fromAddress,
      subject: input.subject,
      body: input.body,
      category: finalCategory,
      priority: finalPriority,
      hasAttachments: input.hasAttachments,
      language: lang.code,
      sensitive: sensitiveScan.sensitive,
      spam: spamScan.isSpam,
      confidence: input.confidence,
    });
    ars.recordWorkflowExecution(input.organizationId, {
      workflow_id: wf.id,
      applicant_id: input.applicantId,
      trigger_event: "email_received",
      status: result.status,
      steps_log: result.stepsLog,
      error_message: result.errorMessage,
      duration_ms: result.durationMs,
    });
    if (result.status === "completed" && input.applicantId) {
      if (result.sideEffects.departmentId && !finalDept) {
        finalDept = result.sideEffects.departmentId;
        ars.assignCaseDepartment(input.organizationId, input.applicantId, finalDept);
      }
      if (result.sideEffects.priority === "high") {
        finalPriority = "high";
        repo.db.prepare("UPDATE applicants SET priority = 'high' WHERE id = ? AND organization_id = ?").run(input.applicantId, input.organizationId);
      }
      if (result.sideEffects.category) {
        finalCategory = result.sideEffects.category;
      }
      if (result.sideEffects.escalate) {
        repo.db.prepare("UPDATE applicants SET escalated = 1 WHERE id = ? AND organization_id = ?").run(input.applicantId, input.organizationId);
      }
      if (result.sideEffects.notifyMessage) {
        repo.notify("review_needed", `${wf.name}: ${result.sideEffects.notifyMessage}`, input.applicantId);
      }
    }
  }

  return {
    language: lang.code,
    sensitive: sensitiveScan.sensitive,
    isSpam: spamScan.isSpam,
    isDuplicate,
    missingInfo: kb.missingInfo,
    departmentId: finalDept,
    priority: finalPriority,
    category: finalCategory,
  };
}

export async function runScheduledEmailSweep(repo: Repo, ars: ArsRepo, ctx: PipelineContext, nowIso = new Date().toISOString()): Promise<number> {
  // Recovery: a crash between claim (status='sending') and finalize would
  // strand the row forever — due selects only 'pending', cancel and retry
  // refuse 'sending', and nothing else ever clears it. Past-lease rows
  // return to 'pending' for an immediate retry (the claim already consumed
  // an attempt, so a send that keeps crashing exhausts its budget and
  // lands in 'failed' where the operator can see it).
  const sendCutoff = leaseCutoffIso();
  repo.db.prepare(
    `UPDATE scheduled_emails SET status = 'failed', last_error = 'interrupted send; retry budget spent', updated_at = datetime('now')
     WHERE status = 'sending' AND datetime(updated_at) <= datetime(?) AND attempts >= max_attempts`,
  ).run(sendCutoff);
  repo.db.prepare(
    `UPDATE scheduled_emails SET status = 'pending', last_error = 'recovered from an interrupted send', updated_at = datetime('now')
     WHERE status = 'sending' AND datetime(updated_at) <= datetime(?)`,
  ).run(sendCutoff);
  const due = ars.dueScheduledEmails(nowIso);
  let processed = 0;
  const billing = new BillingRepository(repo.db);
  const enforcement = billingEnforcementMode(process.env.BILLING_ENFORCEMENT);

  for (const row of due) {
    const orgId = row.organization_id;
    if (repo.isOrganizationSuspended(orgId)) {
      log(`scheduled: #${row.id} skipped — organization #${orgId} is suspended`, "warn");
      continue;
    }
    if (isAutomationPaused(repo, orgId)) {
      log(`scheduled: #${row.id} paused — automation is paused for organization #${orgId}`, "warn");
      continue;
    }
    if (enforcement === "enforce" && billingAccess(billing.get(orgId), new Date()).decision !== "full_access") {
      ars.logScheduledEmail(orgId, row.id, "skipped", row.to_addresses, null, "Billing unresolved");
      continue;
    }
    // A resumed attempt (partial failure, or a crash recovered above) sends
    // only to the recipients that were NOT delivered yet — re-running the
    // full list would duplicate mail that already went out (BH-02).
    const recipients = retryRecipientList(row.retry_recipients) ?? splitRecipients(row.to_addresses);
    if (recipients.length === 0) {
      repo.db.prepare("UPDATE scheduled_emails SET status = 'failed', last_error = 'No valid recipient email addresses', next_run_at = NULL, updated_at = datetime('now') WHERE id = ?").run(row.id);
      ars.logScheduledEmail(orgId, row.id, "failed", row.to_addresses, null, "No valid recipient email addresses");
      continue;
    }
    const rate = checkSendRateLimit(repo, orgId, recipients.length);
    if (!rate.allowed) {
      log(`scheduled: #${row.id} deferred — ${logField(rate.reason ?? "rate limited")}`, "warn");
      continue;
    }
    if (!senderDeliversFor(ctx.adapters.sender, orgId)) {
      log(`scheduled: #${row.id} deferred — no delivering mail connection for organization #${orgId}`, "warn");
      continue;
    }
    // One occurrence = one idempotency key. The anchor is captured on the
    // claim and reused on every retry of this occurrence, so the delivery
    // ledger can recognise an already-delivered recipient instead of
    // treating each retry (whose scheduled time moved) as a brand-new
    // message (BH-02).
    const runAt = row.next_run_at!;
    const anchor = row.attempt_anchor ?? runAt;
    if (!ars.claimScheduledEmail(row.id, runAt)) continue;

    const extras: SendExtras = {
      organizationId: orgId,
      banner: emailBanner(repo, orgId),
      attachments: [],
      ...organizationSender(repo, orgId),
    };
    let allOk = true;
    let lastError = "";
    let lastMsgId: string | null = null;
    const failedRecipients: string[] = [];

    for (const to of recipients) {
      try {
        const key = `${row.idempotency_key}:${anchor}:${to}`;
        const outcome = row.applicant_id
          ? await deliverWithLedger({
              repo,
              sender: ctx.adapters.sender,
              organizationId: orgId,
              applicantId: row.applicant_id,
              to,
              subject: row.subject,
              body: row.body,
              threadId: "",
              extras,
              actorKind: "system",
              actorRef: "scheduler",
              idempotencyKey: key,
            })
          : await ctx.adapters.sender.send(to, row.subject, row.body, "", extras, orgId).then((res) => ({
              status: "sent" as const,
              providerMessageId: res.providerMessageId,
            }));

        if (outcome.status === "sent") {
          lastMsgId = "providerMessageId" in outcome ? outcome.providerMessageId ?? null : outcome.attempt?.provider_message_id ?? null;
          recordOutboundSend(repo, orgId, "scheduled", 1);
          if (row.applicant_id) {
            repo.insertEmail({
              applicant_id: row.applicant_id,
              message_id: key,
              thread_id: `sched-${row.id}`,
              direction: "out",
              from_addr: "",
              to_addr: to,
              subject: row.subject,
              body: row.body,
              category: null,
              auto: 1,
              at: new Date().toISOString(),
              attachments: [],
            });
          }
        } else if (outcome.status === "blocked" && outcome.reason === "already_delivered") {
          // Idempotent replay — treat as succeeded so recurring mail advances cleanly.
        } else {
          allOk = false;
          failedRecipients.push(to);
          lastError = "message" in outcome ? outcome.message : "Delivery blocked";
        }
      } catch (err) {
        allOk = false;
        failedRecipients.push(to);
        lastError = err instanceof Error ? err.message : String(err);
      }
    }

    if (allOk) {
      // Next occurrence derives from the anchor (this occurrence's original
      // scheduled time), not from a retry's backoff time — retries must not
      // drift the recurrence chain.
      const nextIso = nextRecurrenceIso(anchor, row.recurrence, row.recurrence_interval, row.timezone, row.recurrence_end_at);
      if (nextIso) {
        repo.db.prepare(
          `UPDATE scheduled_emails SET status = 'pending', attempts = 0, sent_at = datetime('now'), next_run_at = ?, last_error = '', provider_message_id = ?, attempt_anchor = NULL, retry_recipients = NULL, updated_at = datetime('now') WHERE id = ?`
        ).run(nextIso, lastMsgId, row.id);
      } else {
        repo.db.prepare(
          `UPDATE scheduled_emails SET status = 'sent', sent_at = datetime('now'), next_run_at = NULL, last_error = '', provider_message_id = ?, attempt_anchor = NULL, retry_recipients = NULL, updated_at = datetime('now') WHERE id = ?`
        ).run(lastMsgId, row.id);
      }
      ars.logScheduledEmail(orgId, row.id, "sent", recipients.join(", "), lastMsgId, "");
      repo.audit(row.applicant_id, "scheduler", "scheduled_email_sent", `#${row.id} → ${recipients.join(", ")} (${row.subject})`);
      processed++;
    } else {
      // Persist which recipients are still owed, so the retry below (and an
      // operator's manual retry) resumes exactly the unsent subset instead
      // of duplicating the messages this occurrence already delivered.
      const owed = failedRecipients.length > 0 ? JSON.stringify(failedRecipients) : null;
      const attempts = row.attempts + 1;
      if (attempts >= row.max_attempts) {
        repo.db.prepare(
          `UPDATE scheduled_emails SET status = 'failed', last_error = ?, next_run_at = NULL, retry_recipients = ?, updated_at = datetime('now') WHERE id = ?`
        ).run(lastError.slice(0, 500), owed, row.id);
        repo.notify("error", `Scheduled email "${row.subject}" failed after ${attempts} attempts: ${lastError.slice(0, 120)}`, row.applicant_id ?? null, row.created_by ?? null, orgId, row.demo);
      } else {
        repo.db.prepare(
          `UPDATE scheduled_emails SET status = 'pending', last_error = ?, next_run_at = ?, retry_recipients = ?, updated_at = datetime('now') WHERE id = ?`
        ).run(lastError.slice(0, 500), retryBackoffIso(attempts), owed, row.id);
      }
      ars.logScheduledEmail(orgId, row.id, "failed", recipients.join(", "), lastMsgId, lastError.slice(0, 500));
    }
  }
  return processed;
}

export async function runAutomatedFollowupSweep(repo: Repo, ars: ArsRepo, ctx: PipelineContext): Promise<number> {
  let processed = 0;
  const orgs = repo.listOrganizations();
  const billing = new BillingRepository(repo.db);
  const enforcement = billingEnforcementMode(process.env.BILLING_ENFORCEMENT);
  for (const org of orgs) {
    if (repo.isOrganizationSuspended(org.id)) continue;
    const paused = isAutomationPaused(repo, org.id);
    const rules = ars.listFollowupRules(org.id).filter((r) => r.enabled === 1);
    const instName = organizationName(repo, org.id);
    // Billing lockout (BH-01): under BILLING_ENFORCEMENT=enforce this sweep
    // must defer exactly like the feature-13 ladder (followups/index.ts) and
    // the scheduled-email sweep — "no queued mail may bypass a billing
    // lockout" (docs/saas-billing-blueprint.md). The whole org is deferred
    // with no reminder_history row, so its reminders fire on the first sweep
    // after the lockout lifts instead of being burned as skipped.
    if (
      rules.length > 0 &&
      enforcement === "enforce" &&
      billingAccess(billing.get(org.id), new Date()).decision !== "full_access"
    ) {
      log(`followup: organization #${org.id} deferred — billing unresolved`, "warn");
      repo.audit(null, "system", "billing_followup_blocked", `organization ${org.id}: automated ARS reminders deferred while billing is unresolved`);
      continue;
    }

    for (const rule of rules) {
      const delayMs = rule.delay_hours * 3600_000;
      const cutoffIso = new Date(Date.now() - delayMs).toISOString();
      const render = (tpl: string, vars: Record<string, string>) =>
        tpl
          .replace(/\{\{\s*name\s*\}\}/gi, vars.name || "there")
          .replace(/\{\{\s*ref\s*\}\}/gi, vars.ref || "")
          .replace(/\{\{\s*institution\s*\}\}/gi, instName)
          .replace(/\{\{\s*amount\s*\}\}/gi, vars.amount || "")
          .replace(/\{\{\s*due_date\s*\}\}/gi, vars.due_date || "");

      const dispatchReminder = async (opts: {
        applicantId: number | null;
        paymentStatusId?: number | null;
        recipient: string;
        dedupeKey: string;
        vars: Record<string, string>;
      }): Promise<void> => {
        const already = repo.db.prepare("SELECT 1 FROM reminder_history WHERE dedupe_key = ?").get(opts.dedupeKey);
        if (already) return;
        const subject = render(rule.subject_template || "Reminder — {{institution}}", opts.vars);
        const body = render(rule.body_template || "Dear {{name}},\n\nThis is a reminder from {{institution}}.", opts.vars);

        if (rule.action_mode === "send" && !paused && senderDeliversFor(ctx.adapters.sender, org.id)) {
          const rate = checkSendRateLimit(repo, org.id, 1);
          if (!rate.allowed) {
            // Deferred, not skipped (BH-05): recording a 'skipped' row would
            // burn the dedupe_key forever — the unique index plus the `already`
            // guard treat ANY recorded row as handled, so the reminder would
            // be dropped even after the rate window clears. Nothing was sent,
            // so nothing is recorded; the guard re-evaluates next sweep.
            log(`followup: ${rule.name} — rate limited for organization #${org.id}, deferring`, "warn");
            return;
          }
          try {
            const extras: SendExtras = { organizationId: org.id, banner: emailBanner(repo, org.id), attachments: [], ...organizationSender(repo, org.id) };
            const res = opts.applicantId
              ? await deliverWithLedger({ repo, sender: ctx.adapters.sender, organizationId: org.id, applicantId: opts.applicantId, to: opts.recipient, subject, body, threadId: "", extras, actorKind: "system", actorRef: `followup_rule:${rule.id}`, idempotencyKey: opts.dedupeKey })
              : await ctx.adapters.sender.send(opts.recipient, subject, body, "", extras, org.id).then(() => ({ status: "sent" as const }));
            if (res.status === "sent") {
              recordOutboundSend(repo, org.id, "followup", 1);
              ars.recordReminderHistory(org.id, { rule_id: rule.id, applicant_id: opts.applicantId, payment_status_id: opts.paymentStatusId, recipient: opts.recipient, trigger_type: rule.trigger_type, dedupe_key: opts.dedupeKey, status: "sent", subject });
              processed++;
              return;
            }
          } catch (err) {
            const detail = err instanceof Error ? err.message : String(err);
            ars.recordReminderHistory(org.id, { rule_id: rule.id, applicant_id: opts.applicantId, payment_status_id: opts.paymentStatusId, recipient: opts.recipient, trigger_type: rule.trigger_type, dedupe_key: opts.dedupeKey, status: "failed", subject, detail });
            // A failure must reach a person (BH-07): the feature-13 ladder
            // holds EVERY failed reminder as a staff draft, and the
            // scheduled-email sweep notifies on final failure. With a case we
            // hold the draft exactly like the ladder (a throw here is a
            // pre-wire refusal, and the ledger blocks the draft while any
            // attempt is unresolved). A payment contact has no case to hold a
            // draft on, so the failure is raised as a notification instead of
            // being dropped silently behind the dedupe guard.
            if (opts.applicantId) {
              repo.addOutbox({ applicant_id: opts.applicantId, to_address: opts.recipient, subject, body, mode: "queued", template_key: rule.template_key || "followup_rule" });
              repo.audit(opts.applicantId, "system", "followup_send_failed", `reminder "${subject}" to ${opts.recipient} failed, held as draft (${detail})`);
            } else {
              repo.notify("error", `Automated reminder "${subject}" to ${opts.recipient} failed and was not sent: ${detail}`, null, rule.created_by, org.id);
            }
            return;
          }
        }
        if (opts.applicantId) {
          repo.addOutbox({
            applicant_id: opts.applicantId,
            to_address: opts.recipient,
            subject,
            body,
            mode: "queued",
            template_key: rule.template_key || "followup_rule",
            needs_approval: rule.action_mode === "approve" ? 1 : 0,
          });
        } else if (paused || !senderDeliversFor(ctx.adapters.sender, org.id)) {
          // No case to hold a draft on, and the condition is transient
          // (automation paused / mailbox disconnected): DEFER without
          // recording (BH-08). A 'drafted' row here would burn the dedupe
          // key while claiming a draft that does not exist, so the reminder
          // would never fire after resume or reconnect — the scheduled-email
          // sweep defers these same conditions the same way.
          log(`followup: ${rule.name} — deferred for ${opts.recipient} (${paused ? "automation paused" : "no delivering mail connection"})`, "warn");
          return;
        } else {
          // Draft/approve mode for a recipient with no case: the history row
          // is the only review surface, so a person is told as well instead
          // of the row silently standing in for a draft that cannot exist.
          repo.notify("review_needed", `A ${rule.action_mode === "approve" ? "reminder awaits approval" : "reminder draft"} for ${opts.recipient} needs staff action: ${subject}`, null, rule.created_by, org.id);
        }
        ars.recordReminderHistory(org.id, {
          rule_id: rule.id,
          applicant_id: opts.applicantId,
          payment_status_id: opts.paymentStatusId,
          recipient: opts.recipient,
          trigger_type: rule.trigger_type,
          dedupe_key: opts.dedupeKey,
          status: rule.action_mode === "approve" ? "awaiting_approval" : "drafted",
          subject,
          detail: paused ? "Automation paused; saved as draft" : "Queued for staff review",
        });
        processed++;
      };

      if (rule.trigger_type === "unanswered_email") {
        const cutoffNorm = cutoffIso.replace("T", " ").slice(0, 19);
        const rows = repo.db.prepare(`
          SELECT a.id, a.ref_number, a.full_name, a.email_address,
                 MAX(replace(substr(ei.at, 1, 19), 'T', ' ')) AS last_in_at
          FROM applicants a
          JOIN emails ei ON ei.applicant_id = a.id AND ei.direction = 'in'
          WHERE a.organization_id = ? AND a.lifecycle <> 'completed'
          GROUP BY a.id
          HAVING MAX(replace(substr(ei.at, 1, 19), 'T', ' ')) <= ?
            AND NOT EXISTS (
              SELECT 1 FROM emails eo
              WHERE eo.applicant_id = a.id AND eo.direction = 'out'
                AND replace(substr(eo.at, 1, 19), 'T', ' ') >= MAX(replace(substr(ei.at, 1, 19), 'T', ' '))
            )
        `).all(org.id, cutoffNorm) as Array<{ id: number; ref_number: string; full_name: string | null; email_address: string; last_in_at: string }>;
        for (const row of rows) {
          await dispatchReminder({
            applicantId: row.id,
            recipient: row.email_address,
            dedupeKey: `rf:${rule.id}:unanswered:${row.id}:${row.last_in_at}`,
            vars: { name: row.full_name ?? "", ref: row.ref_number },
          });
        }
      } else if (rule.trigger_type === "incomplete_application" || rule.trigger_type === "missing_document") {
        const cutoffNorm = cutoffIso.replace("T", " ").slice(0, 19);
        const rows = repo.db.prepare(`
          SELECT id, ref_number, full_name, email_address, updated_at
          FROM applicants
          WHERE organization_id = ? AND lifecycle IN ('application_received','documents_received')
            AND replace(substr(updated_at, 1, 19), 'T', ' ') <= ?
        `).all(org.id, cutoffNorm) as Array<{ id: number; ref_number: string; full_name: string | null; email_address: string; updated_at: string }>;
        for (const row of rows) {
          await dispatchReminder({
            applicantId: row.id,
            recipient: row.email_address,
            dedupeKey: `rf:${rule.id}:${rule.trigger_type}:${row.id}:${row.updated_at.slice(0, 10)}`,
            vars: { name: row.full_name ?? "", ref: row.ref_number },
          });
        }
      } else if (rule.trigger_type === "payment_due") {
        const payments = ars.listPaymentStatuses(org.id).filter((p) => p.status === "unpaid" || p.status === "partial" || p.status === "overdue");
        for (const p of payments) {
          const balance = Math.max(0, p.amount_due - p.amount_paid);
          if (balance <= 0) continue;
          await dispatchReminder({
            applicantId: p.applicant_id,
            paymentStatusId: p.id,
            recipient: p.contact_email,
            dedupeKey: `rf:${rule.id}:pay:${p.id}:${p.status}:${p.due_date || "nodue"}`,
            vars: { name: p.contact_name, ref: p.reference, amount: `${p.currency} ${balance.toFixed(2)}`, due_date: p.due_date || "as scheduled" },
          });
        }
      } else if (rule.trigger_type === "approaching_deadline") {
        const windows = repo.db.prepare("SELECT name, deadline FROM intakes WHERE organization_id = ? AND deadline IS NOT NULL AND deadline <> ''").all(org.id) as Array<{ name: string; deadline: string }>;
        const horizon = Date.now() + delayMs;
        for (const w of windows) {
          const dl = Date.parse(w.deadline);
          if (!Number.isFinite(dl) || dl < Date.now() || dl > horizon) continue;
          const cases = repo.db.prepare("SELECT id, ref_number, full_name, email_address FROM applicants WHERE organization_id = ? AND intake = ? AND lifecycle <> 'completed'").all(org.id, w.name) as Array<{ id: number; ref_number: string; full_name: string | null; email_address: string }>;
          for (const c of cases) {
            await dispatchReminder({
              applicantId: c.id,
              recipient: c.email_address,
              dedupeKey: `rf:${rule.id}:dl:${w.name}:${c.id}:${w.deadline}`,
              vars: { name: c.full_name ?? "", ref: c.ref_number, due_date: w.deadline },
            });
          }
        }
      }
    }
  }
  return processed;
}

export async function runBulkCampaignSweep(repo: Repo, ars: ArsRepo, ctx: PipelineContext, nowIso = new Date().toISOString()): Promise<number> {
  // Recovery: a crash after the claim (status='sending') strands the
  // campaign — due selects only 'scheduled' and nothing else clears the
  // state. Past-lease rows return to 'scheduled'; per-recipient idempotency
  // (bulk_campaign_recipients.status) means the resumed run only sends to
  // recipients still marked 'pending'.
  repo.db.prepare(
    `UPDATE bulk_campaigns SET status = 'scheduled', last_error = 'recovered from an interrupted send', updated_at = datetime('now')
     WHERE status = 'sending' AND datetime(updated_at) <= datetime(?)`,
  ).run(leaseCutoffIso());
  const nowNorm = nowIso.replace("T", " ").slice(0, 19);
  const due = repo.db.prepare(
    `SELECT * FROM bulk_campaigns WHERE status = 'scheduled' AND (scheduled_for IS NULL OR replace(substr(scheduled_for, 1, 19), 'T', ' ') <= ?) ORDER BY id ASC LIMIT 20`
  ).all(nowNorm) as Array<{ id: number; organization_id: number; name: string; requires_confirmation: number; confirmed_by: string | null; send_limit: number }>;

  let sentTotal = 0;
  for (const camp of due) {
    const orgId = camp.organization_id;
    if (repo.isOrganizationSuspended(orgId) || isAutomationPaused(repo, orgId)) continue;
    if (camp.requires_confirmation && !camp.confirmed_by) continue;
    if (!senderDeliversFor(ctx.adapters.sender, orgId)) continue;

    // CAS claim: only the worker that actually flips scheduled→sending may
    // run the campaign (the WHERE clause plus the changes check make two
    // concurrent sweeps mutually exclusive rather than double-sending).
    const claimed = repo.db.prepare("UPDATE bulk_campaigns SET status = 'sending', started_at = COALESCE(started_at, datetime('now')), updated_at = datetime('now') WHERE id = ? AND status = 'scheduled'").run(camp.id).changes;
    if (!claimed) continue;
    const recipients = repo.db.prepare(
      `SELECT * FROM bulk_campaign_recipients WHERE campaign_id = ? AND status = 'pending' ORDER BY id LIMIT ?`
    ).all(camp.id, camp.send_limit) as Array<{ id: number; email: string; name: string; rendered_subject: string; rendered_body: string; idempotency_key: string }>;

    const extras: SendExtras = { organizationId: orgId, banner: emailBanner(repo, orgId), attachments: [], ...organizationSender(repo, orgId) };
    let sent = 0;
    let failed = 0;
    let skippedUnsub = 0;
    for (const r of recipients) {
      if (ars.isUnsubscribed(orgId, r.email)) {
        repo.db.prepare("UPDATE bulk_campaign_recipients SET status = 'skipped_unsubscribed' WHERE id = ?").run(r.id);
        skippedUnsub++;
        continue;
      }
      const rate = checkSendRateLimit(repo, orgId, 1);
      if (!rate.allowed) {
        repo.db.prepare("UPDATE bulk_campaigns SET status = 'scheduled', last_error = ? WHERE id = ?").run(rate.reason || "Rate limit reached", camp.id);
        break;
      }
      try {
        const token = createUnsubscribeToken(orgId, r.email);
        const origin = (repo.getOrganizationSetting(orgId, "gmail_public_base_url", "") || repo.getSetting("gmail_public_base_url", "") || repo.getSetting("public_origin", "")).trim().replace(/\/+$/, "");
        const unsubLink = origin ? `${origin}/unsubscribe/${token}` : `/unsubscribe/${token}`;
        const bodyWithOptOut = `${r.rendered_body}\n\n---\nTo unsubscribe from future announcements: ${unsubLink}`;
        const result = await ctx.adapters.sender.send(r.email, r.rendered_subject, bodyWithOptOut, "", extras, orgId);
        repo.db.prepare("UPDATE bulk_campaign_recipients SET status = 'sent', provider_message_id = ?, sent_at = datetime('now') WHERE id = ?").run(result.providerMessageId ?? null, r.id);
        recordOutboundSend(repo, orgId, "bulk", 1);
        sent++;
        sentTotal++;
      } catch (err) {
        repo.db.prepare("UPDATE bulk_campaign_recipients SET status = 'failed', error = ? WHERE id = ?").run(err instanceof Error ? err.message : String(err), r.id);
        failed++;
      }
    }

    const remaining = (repo.db.prepare("SELECT COUNT(*) AS n FROM bulk_campaign_recipients WHERE campaign_id = ? AND status = 'pending'").get(camp.id) as { n: number }).n;
    repo.db.prepare(`
      UPDATE bulk_campaigns SET
        sent_count = sent_count + ?,
        failed_count = failed_count + ?,
        skipped_unsubscribed_count = skipped_unsubscribed_count + ?,
        status = ?,
        completed_at = CASE WHEN ? = 0 THEN datetime('now') ELSE completed_at END,
        updated_at = datetime('now')
      WHERE id = ?
    `).run(sent, failed, skippedUnsub, remaining === 0 ? "sent" : "scheduled", remaining, camp.id);
    if (remaining === 0) {
      repo.audit(null, "system", "bulk_campaign_sent", `${camp.name}: sent=${sent} failed=${failed} unsubscribed=${skippedUnsub}`);
    }
  }
  return sentTotal;
}

export function runStaleMailboxMonitorSweep(repo: Repo, maxStaleMinutes = 120): number {
  const stale = detectStaleMailboxes(repo, maxStaleMinutes);
  for (const s of stale) {
    const recent = repo.db.prepare(
      `SELECT 1 FROM notifications WHERE organization_id = ? AND kind = 'sync_stale' AND at >= datetime('now', '-6 hours')`
    ).get(s.organizationId);
    if (recent) continue;
    repo.db.prepare("INSERT INTO notifications (organization_id, demo, kind, message) VALUES (?,0,'sync_stale',?)")
      .run(s.organizationId, `Mailbox ${logField(s.address, 100)} has not synchronized ${s.minutesSinceSync === null ? "yet" : `for ${s.minutesSinceSync} minutes`}. Check Settings → Connections.`);
  }
  return stale.length;
}

export async function runJobQueueSweep(repo: Repo, ars: ArsRepo): Promise<number> {
  // Recovery: a crash between the claim (status='running') and the final
  // update would strand the job forever — the due query below selects only
  // 'queued', and retryJob explicitly refuses running rows. Return
  // past-lease claims to the queue (the claim already consumed one
  // attempt, so a job that keeps dying still reaches dead_letter), and
  // give up on rows whose retry budget is already spent.
  const jobCutoff = leaseCutoffIso();
  repo.db.prepare(
    `UPDATE job_queue SET status = 'dead_letter', last_error = 'worker lease expired after restart; retry budget spent', updated_at = datetime('now')
     WHERE status = 'running' AND datetime(updated_at) <= datetime(?) AND attempts >= max_attempts`,
  ).run(jobCutoff);
  repo.db.prepare(
    `UPDATE job_queue SET status = 'queued', next_run_at = datetime('now'), last_error = 'worker lease expired after restart', updated_at = datetime('now')
     WHERE status = 'running' AND datetime(updated_at) <= datetime(?)`,
  ).run(jobCutoff);
  const nowNorm = new Date().toISOString().replace("T", " ").slice(0, 19);
  const due = repo.db.prepare(
    `SELECT * FROM job_queue WHERE status = 'queued' AND replace(substr(next_run_at, 1, 19), 'T', ' ') <= ? ORDER BY id ASC LIMIT 25`
  ).all(nowNorm) as Array<{ id: number; organization_id: number; job_type: string; payload_json: string; attempts: number }>;

  let done = 0;
  for (const job of due) {
    const claimed = repo.db.prepare("UPDATE job_queue SET status = 'running', attempts = attempts + 1, updated_at = datetime('now') WHERE id = ? AND status = 'queued'").run(job.id).changes;
    if (!claimed) continue;
    try {
      const payload = JSON.parse(job.payload_json || "{}") as Record<string, unknown>;
      if (job.job_type === "webhook_dispatch") {
        await emitWebhookEvent(ars, job.organization_id, String(payload.event || "case.updated"), (payload.data as Record<string, unknown>) || {});
      }
      repo.db.prepare("UPDATE job_queue SET status = 'completed', last_error = '', updated_at = datetime('now') WHERE id = ?").run(job.id);
      done++;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const outcome = ars.failJobAttempt(job.id, msg);
      if (outcome === "dead_letter") {
        repo.notify("error", `Background job #${job.id} (${job.job_type}) moved to dead-letter queue: ${msg.slice(0, 120)}`, null, null, job.organization_id, 0);
      }
    }
  }
  return done;
}
