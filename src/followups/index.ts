/**
 * Automatic follow-up ladder (feature 13):
 *
 *   Day 0 → missing-document notification (sent by the pipeline)
 *   Day 3 → reminder
 *   Day 7 → final reminder
 *   Day 10 → case handed to staff
 *
 * The ladder is configurable (`followup_ladder_days` setting, e.g. "3,7,10").
 * Every reminder is factual (the checklist is recomputed from reality at rung
 * time) — if the file became complete meanwhile, the ladder quietly stops.
 *
 * A reminder is only due while required information is still outstanding,
 * which makes its case non-Green. Even an explicit rule `send` action and
 * evidence_gate=0 cannot auto-send it; the rendered reminder is held for staff.
 * Returns the number of rungs processed.
 */
import type { Repo } from "../db/repo";
import { senderDeliversFor, type PipelineContext, type SendExtras } from "../pipeline/adapters";
import { checklistText, renderTemplate } from "../drafting";
import { fillSlots } from "../documents/matrix";
import { docLabel } from "../rules";
import { LIFECYCLE_LABELS } from "../types";
import { log } from "../util/log";
import { organizationName, organizationSender, emailBanner } from "../branding";
import { BillingRepository } from "../db/billing";
import { billingAccess, billingEnforcementMode } from "../billing/policy";
import { deliverWithLedger } from "../delivery/ledger";
import { isAutomationPaused } from "../ops/automation-controls";

const nowIso = () => new Date().toISOString();

export function ladderDays(repo: Repo, organizationId: number): number[] {
  return repo
    .getOrganizationSetting(organizationId, "followup_ladder_days", "3,7,10")
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n) && n > 0);
}

export async function runFollowUpSweep(repo: Repo, ctx: PipelineContext): Promise<number> {
  const due = repo.dueFollowUps(nowIso());
  let processed = 0;

  const billing = new BillingRepository(repo.db);
  const enforcement = billingEnforcementMode(process.env.BILLING_ENFORCEMENT);
  for (const a of due) {
    const organizationId = a.organization_id ?? 1;
    // A suspended workspace sends nothing. The sweep runs without a request
    // context, so the web suspension guard never sees it — skip BEFORE the
    // rung claim, so the ladder resumes exactly where it stopped once the
    // workspace is active again.
    if (repo.isOrganizationSuspended(organizationId)) {
      log(`followups: ${a.ref_number} skipped — organization #${organizationId} is suspended`, "warn");
      continue;
    }
    if (isAutomationPaused(repo, organizationId)) {
      log(`followups: ${a.ref_number} paused — automation is paused for organization #${organizationId}`, "warn");
      continue;
    }
    // The reminder ladder is the ORGANIZATION's own cadence: one customer
    // pulling its ladder tighter must not re-time another customer's reminders.
    const ladder = ladderDays(repo, organizationId);
    if (ladder.length === 0) continue;
    const entitlement = billingAccess(billing.get(organizationId), new Date());
    if (enforcement === "enforce" && entitlement.decision !== "full_access") {
      repo.audit(a.id, "system", "billing_followup_blocked", `organization ${organizationId}: scheduled reminder skipped while billing is unresolved`);
      continue;
    }
    if (enforcement === "observe" && entitlement.decision !== "full_access") {
      log(`billing_followup_observed organizationId=${organizationId}`);
    }
    // Recompute from reality: maybe the documents arrived since scheduling.
    const requirements = repo.effectiveRequirements(a).filter((r) => r.required);
    const activeDocs = repo.listDocuments(a.id, { activeOnly: true });
    const present = activeDocs.map((d) => d.document_type);
    const { missing } = fillSlots(requirements, present);

    if (missing.length === 0) {
      repo.setFollowup(a.id, 0, null);
      repo.audit(a.id, "system", "followup_stopped", "file became complete; ladder cancelled");
      continue;
    }

    // Ladder dates are ABSOLUTE offsets from the day the ladder was armed
    // (followup_base_at): "3,7,10" fires on Day 3, Day 7 and Day 10 — not
    // 3 days, then 7 days AFTER that, then 10 days after THAT.
    const baseMs = a.followup_base_at ? new Date(a.followup_base_at).getTime() : Date.now();

    const rung = a.followup_rung + 1;
    if (rung < ladder.length) {
      // Claim the rung BEFORE anything visible happens (draft, notify, audit):
      // a second sweeper holding the same stale due-list loses this update by
      // definition of changes>0 and skips — no duplicate reminder, no rung jump.
      const nextAt = new Date(baseMs + ladder[rung] * 24 * 3600_000).toISOString();
      if (!repo.claimFollowupRung(a.id, a.followup_rung, rung, nextAt)) {
        log(`followups: ${a.ref_number} rung ${rung} already claimed by another sweep — skipped`, "warn");
        continue;
      }
      const organizationId = a.organization_id ?? 1;
      // PPR P1-3: the RULE that armed the ladder decides how each rung responds
      // (send / draft / approve / hold / none). Default "hold" keeps every rung
      // with a person. A "send" rung additionally requires the profile gate to
      // be off, global automation to be released, and the case to be Green —
      // which an outstanding required document can never satisfy.
      const rungAction = (a as { followup_action?: string }).followup_action ?? "hold";
      const caseType = repo.caseTypeForCase(a.id);
      const gateOn = (caseType?.evidence_gate ?? 1) !== 0;
      // The global draft-first switch governs EVERY outgoing reply, including
      // reminder rungs: a rule that says "send" cannot outvote it.
      const globalAuto = repo.automationAllowedGlobally(organizationId);
      // P1-9: the rung wording comes from the case's own templates — a case
      // type never inherits another type's vocabulary.
      const tpl = repo.getTemplate("missing_documents", organizationId, caseType?.id);
      if (rungAction === "none") {
        repo.audit(a.id, "system", "followup_action_none", `rung ${rung}/${ladder.length - 1} skipped (rule follow-up action = do nothing)`);
        processed++;
        continue;
      }
      if (tpl) {
        const rendered = renderTemplate(tpl.subject, tpl.body, {
          ref: a.ref_number,
          institution: organizationName(repo, organizationId),
          name: a.full_name ?? undefined,
          missingLabels: missing.map((m) => docLabel(m.document_type)),
          checklist: checklistText({ requirements, presentTypes: present }),
          statusLabel: LIFECYCLE_LABELS[a.lifecycle],
        });
        const subject = rung === ladder.length - 1 ? `[FINAL REMINDER] ${rendered.subject}` : `[REMINDER] ${rendered.subject}`;
        if (rungAction === "send" && !gateOn && globalAuto && a.triage === "Green") {
          // Explicit rule action + un-gated case type + the global switch
          // released + a Green case: only then may the reminder go out.
          if (!senderDeliversFor(ctx.adapters.sender, organizationId)) {
            repo.addOutbox({ applicant_id: a.id, to_address: a.email_address, subject, body: rendered.body, mode: "queued", template_key: "missing_documents" });
            repo.audit(a.id, "system", "email_not_delivered", `no mail connection is configured, so "${subject}" was NOT delivered to ${a.email_address}; reminder kept as a draft`);
            repo.notify("review_needed", `${a.ref_number}: reminder could not be delivered — mail is not connected`, a.id);
            log(`followups: ${a.ref_number} rung ${rung} held; mail is not connected`, "warn");
          } else {
            const extras: SendExtras = { organizationId, banner: emailBanner(repo, organizationId), attachments: [], ...organizationSender(repo, organizationId) };
            try {
              // Delivery-intent ledger, keyed by the rung WITHIN its ladder
              // cycle (the arm date): a re-run of the same rung in the same
              // cycle — even in another process — can never put two reminders
              // on the wire, while a re-armed ladder (the applicant replied
              // and the cycle restarted) is a NEW logical reminder and must
              // not be blocked by the previous cycle's accepted attempt.
              const cycle = a.followup_base_at ?? "0";
              const outcome = await deliverWithLedger({
                repo,
                sender: ctx.adapters.sender,
                organizationId,
                applicantId: a.id,
                to: a.email_address,
                subject,
                body: rendered.body,
                threadId: "",
                extras,
                actorKind: "system",
                actorRef: "system",
                idempotencyKey: `followup:${organizationId}:${a.id}:base-${cycle}:rung-${rung}`,
              });
              if (outcome.status === "sent") {
                // The reminder joins the case's outbound history like every
                // other send path — without this row the sent reminder is
                // invisible in Correspondence and the mail window.
                repo.insertEmail({
                  applicant_id: a.id,
                  message_id: `followup:${organizationId}:${a.id}:base-${cycle}:rung-${rung}`,
                  thread_id: a.thread_id,
                  direction: "out",
                  from_addr: "",
                  to_addr: a.email_address,
                  subject,
                  body: rendered.body,
                  category: null,
                  auto: 1,
                  at: new Date().toISOString(),
                  attachments: [],
                });
                repo.addOutbox({ applicant_id: a.id, to_address: a.email_address, subject, body: rendered.body, mode: "auto", template_key: "missing_documents" });
                repo.audit(a.id, "system", "followup_sent", `rung ${rung}/${ladder.length - 1} reminder sent (${subject})`);
                log(`followups: ${a.ref_number} rung ${rung} reminder sent`);
              } else if (outcome.status === "blocked" && outcome.reason === "already_delivered") {
                // The ledger already recorded this rung as delivered — a
                // repeated sweep for the same cycle. Not a failure: no draft
                // (a queued draft would be a duplicate waiting to happen) and
                // no "send failed" alarm. Heal the outbound history row if
                // the first run crashed before writing it.
                const reminderKey = `followup:${organizationId}:${a.id}:base-${cycle}:rung-${rung}`;
                const hasEmailRow = repo.db
                  .prepare("SELECT 1 FROM emails WHERE applicant_id = ? AND message_id = ?")
                  .get(a.id, reminderKey);
                if (!hasEmailRow) {
                  repo.insertEmail({
                    applicant_id: a.id,
                    message_id: reminderKey,
                    thread_id: a.thread_id,
                    direction: "out",
                    from_addr: "",
                    to_addr: a.email_address,
                    subject,
                    body: rendered.body,
                    category: null,
                    auto: 1,
                    at: new Date().toISOString(),
                    attachments: [],
                  });
                }
                repo.audit(a.id, "system", "followup_sent",
                  `rung ${rung}/${ladder.length - 1} reminder already recorded as delivered (attempt #${outcome.attempt?.id ?? "?"}) — not resent`);
                log(`followups: ${a.ref_number} rung ${rung} already delivered — not resent`);
              } else if (outcome.status === "ambiguous" || (outcome.status === "blocked" && outcome.reason === "unresolved")) {
                const detail = outcome.status === "ambiguous"
                  ? `(${outcome.attempt.error_code ?? "ambiguous"}): ${outcome.message}`
                  : `(#${outcome.attempt?.id ?? "?"} is still unresolved)`;
                repo.addOutbox({ applicant_id: a.id, to_address: a.email_address, subject, body: rendered.body, mode: "queued", template_key: "missing_documents" });
                repo.notify("review_needed", `${a.ref_number}: reminder (rung ${rung}/${ladder.length - 1}) send outcome is unknown — check the mailbox before resending`, a.id);
                repo.audit(a.id, "system", "delivery_outcome_uncertain", `rung ${rung} reminder outcome unknown ${detail}`);
                log(`followups: ${a.ref_number} rung ${rung} reminder outcome unknown — held`, "warn");
              } else {
                const detail = outcome.status === "rejected" ? outcome.message : "an earlier attempt with this key already has a recorded outcome";
                repo.addOutbox({ applicant_id: a.id, to_address: a.email_address, subject, body: rendered.body, mode: "queued", template_key: "missing_documents" });
                repo.audit(a.id, "system", "followup_send_failed", `rung ${rung} send failed, held as draft (${detail})`);
                log(`followups: ${a.ref_number} rung ${rung} send failed — held`, "warn");
              }
            } catch (e) {
              repo.addOutbox({ applicant_id: a.id, to_address: a.email_address, subject, body: rendered.body, mode: "queued", template_key: "missing_documents" });
              repo.audit(a.id, "system", "followup_send_failed", `rung ${rung} send failed, held as draft (${e instanceof Error ? e.message : String(e)})`);
              log(`followups: ${a.ref_number} rung ${rung} send failed — held`, "warn");
            }
          }
        } else if (rungAction === "draft") {
          repo.addOutbox({ applicant_id: a.id, to_address: a.email_address, subject, body: rendered.body, mode: "queued", template_key: "missing_documents" });
          repo.notify("review_needed", `${a.ref_number}: follow-up reminder (rung ${rung}/${ladder.length - 1}) drafted — review and send`, a.id);
          repo.audit(a.id, "system", "followup_drafted", `rung ${rung}/${ladder.length - 1} drafted for staff (${subject})`);
          log(`followups: ${a.ref_number} rung ${rung} reminder drafted`);
        } else if (rungAction === "approve") {
          repo.addOutbox({ applicant_id: a.id, to_address: a.email_address, subject, body: rendered.body, mode: "queued", template_key: "missing_documents", needs_approval: 1 });
          repo.notify("review_needed", `${a.ref_number}: follow-up reminder (rung ${rung}/${ladder.length - 1}) awaiting automation approval`, a.id);
          repo.audit(a.id, "system", "followup_awaiting_approval", `rung ${rung}/${ladder.length - 1} queued for approval (${subject})`);
          log(`followups: ${a.ref_number} rung ${rung} reminder awaiting approval`);
        } else {
          // "hold" (generic default), "send" on a gate-on profile, or any
          // "send" for a non-Green case: the still-missing required document
          // means this reminder is not qualified for automatic mail.
          repo.addOutbox({ applicant_id: a.id, to_address: a.email_address, subject, body: rendered.body, mode: "queued", template_key: "missing_documents" });
          repo.notify("review_needed", `${a.ref_number}: follow-up reminder (rung ${rung}/${ladder.length - 1}) drafted — review and send`, a.id);
          repo.audit(a.id, "system", "followup_held_qualification", `rung ${rung}/${ladder.length - 1} held as a suggested reply (${subject})`);
          log(`followups: ${a.ref_number} rung ${rung} reminder held for staff`);
        }
      }
      processed++;
    } else {
      // Ladder exhausted → human. Same optimistic claim: only one sweeper may
      // escalate this case, even if both read the same stale due-list.
      if (!repo.claimFollowupRung(a.id, a.followup_rung, rung, null)) {
        log(`followups: ${a.ref_number} ladder-exhaustion already claimed by another sweep — skipped`, "warn");
        continue;
      }
      repo.setLifecycle(a.id, "awaiting_review", "system", "follow-up ladder exhausted — documents still outstanding");
      repo.notify("review_needed", `${a.ref_number}: no response to ${ladder.length - 1} reminders — staff follow-up needed`, a.id);
      repo.audit(a.id, "system", "followup_exhausted", "escalated to staff after full reminder ladder");
      log(`followups: ${a.ref_number} ladder exhausted → human review`, "warn");
    }
  }
  return processed;
}
