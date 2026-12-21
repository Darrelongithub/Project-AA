/**
 * Bug-hunt regression tests (branch arena/5d7e64a3, base b497e0c).
 *
 * BH-01: BILLING_ENFORCEMENT=enforce must suppress the ARS automated
 *        follow-up reminder sweep the same way it suppresses the feature-13
 *        ladder and the scheduled-email sweep (docs/saas-billing-blueprint.md:
 *        "no queued mail may bypass a billing lockout").
 * BH-02: a partial failure on a multi-recipient scheduled email must not
 *        re-send to recipients that already received the same occurrence.
 * BH-03: a crash mid-send must not strand a row forever in an in-flight
 *        state ('sending' / 'running') with no operator recovery path —
 *        stale leases are recovered by the next sweep.
 * BH-05: a rate-limited reminder must DEFER (retried once the limit
 *        clears), not be recorded as a permanently-skipped dedupe row.
 *
 * All senders are synthetic MockSenders; no provider is called.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDb } from "../src/db/db";
import { Repo } from "../src/db/repo";
import { ArsRepo } from "../src/db/ars-repo";
import { seedDefaults } from "../src/db/seed";
import { BillingRepository } from "../src/db/billing";
import { MockSender, MockVisionAdapter, type PipelineContext } from "../src/pipeline/adapters";
import { makeHeuristicWatcher } from "../src/watcher";
import {
  runAutomatedFollowupSweep, runBulkCampaignSweep,
  runJobQueueSweep, runScheduledEmailSweep,
} from "../src/sweeps/ars-sweeps";
import { recordOutboundSend, setAutomationPaused } from "../src/ops/automation-controls";

function makeHarness() {
  const db = openDb(":memory:");
  const repo = new Repo(db);
  seedDefaults(repo, { live: false });
  const org1 = (repo.listOrganizations()[0] ?? repo.createOrganization({ name: "Primary Org", refPrefix: "ORG" })).id;
  const ars = new ArsRepo(repo);
  const sentMessages: Array<{ to: string; subject: string }> = [];
  const sender = new MockSender(true);
  const origSend = sender.send.bind(sender);
  sender.send = async (to, subject, body, threadId, extras, orgId) => {
    sentMessages.push({ to, subject });
    return origSend(to, subject, body, threadId, extras, orgId);
  };
  const ctx: PipelineContext = { repo, adapters: { vision: new MockVisionAdapter(), watcher: makeHeuristicWatcher(), sender } };
  return { repo, ars, org1, ctx, sentMessages, sender };
}

const ageInflight = (repo: Repo, table: string, id: number): void => {
  repo.db.prepare(`UPDATE ${table} SET updated_at = datetime('now', '-3600 seconds') WHERE id = ?`).run(id);
};

describe("bug hunt: ARS sweep lockouts, idempotency and crash recovery", () => {
  let h: ReturnType<typeof makeHarness>;
  const prevEnforcement = process.env.BILLING_ENFORCEMENT;

  beforeEach(() => { h = makeHarness(); });
  afterEach(() => {
    if (prevEnforcement === undefined) delete process.env.BILLING_ENFORCEMENT;
    else process.env.BILLING_ENFORCEMENT = prevEnforcement;
  });

  it("BH-01: billing enforcement defers automated ARS reminders for restricted tenants", async () => {
    h.ars.createFollowupRule(h.org1, {
      name: "Payment reminder", trigger_type: "payment_due", delay_hours: 1,
      subject_template: "Balance reminder", body_template: "Dear {{name}}, please pay.",
      action_mode: "send", created_by: null,
    });
    h.ars.upsertPaymentStatus(h.org1, {
      reference: "INV-BH01", contact_email: "payer@example.org", contact_name: "Paul",
      label: "Term 1", amount_due: 5000, amount_paid: 0, currency: "KES",
      due_date: new Date(Date.now() + 86400_000).toISOString().slice(0, 10),
      status: "unpaid", source: "manual",
    });
    new BillingRepository(h.repo.db).ensure(h.org1);

    process.env.BILLING_ENFORCEMENT = "enforce";
    const restricted = await runAutomatedFollowupSweep(h.repo, h.ars, h.ctx);
    // No mail leaves the building while billing is unresolved, and no dedupe
    // row is burned: the reminder must fire once the lockout lifts.
    expect(h.sentMessages).toHaveLength(0);
    expect(restricted).toBe(0);
    expect(h.ars.listReminderHistory(h.org1)).toHaveLength(0);

    process.env.BILLING_ENFORCEMENT = "off";
    const afterRelief = await runAutomatedFollowupSweep(h.repo, h.ars, h.ctx);
    expect(afterRelief).toBe(1);
    expect(h.sentMessages).toHaveLength(1);
    expect(h.sentMessages[0].to).toBe("payer@example.org");
  });

  it("BH-02: a retry after partial failure does not re-send to recipients who already got the mail", async () => {
    // Recipient 2 rejects on the first run; recipient 1 succeeds.
    let failBad = true;
    const sender = h.ctx.adapters.sender as MockSender;
    const origSend = sender.send.bind(sender);
    sender.send = async (to, subject, body, threadId, extras, orgId) => {
      if (failBad && to === "bad@example.org") throw new Error("simulated provider rejection");
      return origSend(to, subject, body, threadId, extras, orgId);
    };

    const row = h.ars.createScheduledEmail(h.org1, {
      created_by: null, to_addresses: "ok@example.org,bad@example.org",
      subject: "Notice", body: "Hello", timezone: "UTC",
      scheduled_for: new Date(Date.now() - 10 * 60_000).toISOString(),
      recurrence: "none", status: "pending",
    });

    await runScheduledEmailSweep(h.repo, h.ars, h.ctx);
    expect(h.sentMessages.map((m) => m.to)).toEqual(["ok@example.org"]);

    // The backoff elapses; the failed recipient becomes deliverable again.
    failBad = false;
    h.repo.db.prepare("UPDATE scheduled_emails SET next_run_at = ? WHERE id = ?")
      .run(new Date(Date.now() - 60_000).toISOString(), row.id);
    await runScheduledEmailSweep(h.repo, h.ars, h.ctx);

    const okCount = h.sentMessages.filter((m) => m.to === "ok@example.org").length;
    const badCount = h.sentMessages.filter((m) => m.to === "bad@example.org").length;
    expect(okCount).toBe(1); // the already-delivered recipient must not repeat
    expect(badCount).toBe(1);
    expect(h.ars.getScheduledEmail(h.org1, row.id)?.status).toBe("sent");
  });

  it("BH-02b: on the ledger path the retry key stays stable so the ledger blocks the delivered recipient", async () => {
    // Same partial failure, but the email belongs to a case, so every send
    // goes through the delivery ledger. The idempotency key must identify
    // the OCCURRENCE (not the current backoff time), or each retry looks
    // like a brand-new message and the ledger happily sends again.
    // The rejection is definitive (HTTP 400 ⇒ provider_rejected): an
    // ambiguous throw would be held for mailbox review by design, not
    // retried.
    let failBad = true;
    const sender = h.ctx.adapters.sender as MockSender;
    const origSend = sender.send.bind(sender);
    sender.send = async (to, subject, body, threadId, extras, orgId) => {
      if (failBad && to === "bad@example.org") throw Object.assign(new Error("simulated provider rejection"), { code: 400 });
      return origSend(to, subject, body, threadId, extras, orgId);
    };

    const c = h.repo.createCase({ emailAddress: "owner@example.org", threadId: "t-bh02b", organizationId: h.org1 });
    const row = h.ars.createScheduledEmail(h.org1, {
      created_by: null, applicant_id: c.id, to_addresses: "ok@example.org,bad@example.org",
      subject: "Case notice", body: "Hello", timezone: "UTC",
      scheduled_for: new Date(Date.now() - 10 * 60_000).toISOString(),
      recurrence: "none", status: "pending",
    });

    await runScheduledEmailSweep(h.repo, h.ars, h.ctx);
    expect(h.sentMessages.map((m) => m.to)).toEqual(["ok@example.org"]);

    failBad = false;
    h.repo.db.prepare("UPDATE scheduled_emails SET next_run_at = ? WHERE id = ?")
      .run(new Date(Date.now() - 60_000).toISOString(), row.id);
    await runScheduledEmailSweep(h.repo, h.ars, h.ctx);

    expect(h.sentMessages.filter((m) => m.to === "ok@example.org")).toHaveLength(1);
    expect(h.sentMessages.filter((m) => m.to === "bad@example.org")).toHaveLength(1);
    // Exactly one correspondence row per delivered recipient, too.
    const mails = h.repo.db.prepare("SELECT to_addr FROM emails WHERE thread_id = ?").all(`sched-${row.id}`) as Array<{ to_addr: string }>;
    expect(mails.filter((m) => m.to_addr === "ok@example.org")).toHaveLength(1);
    expect(h.ars.getScheduledEmail(h.org1, row.id)?.status).toBe("sent");
  });

  it("BH-03a: a job stuck in 'running' by a crash is recovered and completes", async () => {
    const jobId = h.ars.enqueueJob(h.org1, "noop_job", { test: true });
    expect(jobId).not.toBeNull();
    // Simulate a worker that claimed the job and died mid-flight.
    h.repo.db.prepare(
      "UPDATE job_queue SET status = 'running', attempts = 1, updated_at = datetime('now', '-3600 seconds') WHERE id = ?",
    ).run(jobId);

    const done = await runJobQueueSweep(h.repo, h.ars);
    expect(done).toBeGreaterThanOrEqual(1);
    const status = (h.repo.db.prepare("SELECT status FROM job_queue WHERE id = ?").get(jobId) as { status: string }).status;
    expect(status).toBe("completed");
  });

  it("BH-03b: a scheduled email stuck in 'sending' by a crash is recovered and sent", async () => {
    const row = h.ars.createScheduledEmail(h.org1, {
      created_by: null, to_addresses: "crash@example.org",
      subject: "After crash", body: "Hello", timezone: "UTC",
      scheduled_for: new Date(Date.now() - 10 * 60_000).toISOString(),
      recurrence: "none", status: "pending",
    });
    expect(h.ars.claimScheduledEmail(row.id, row.next_run_at!)).toBe(true);
    ageInflight(h.repo, "scheduled_emails", row.id);

    const processed = await runScheduledEmailSweep(h.repo, h.ars, h.ctx);
    expect(processed).toBe(1);
    expect(h.sentMessages.map((m) => m.to)).toEqual(["crash@example.org"]);
    expect(h.ars.getScheduledEmail(h.org1, row.id)?.status).toBe("sent");
  });

  it("BH-03c: a bulk campaign stuck in 'sending' by a crash resumes and finishes", async () => {
    const grp = h.ars.createContactGroup(h.org1, { name: "Parents", group_type: "parent" });
    const c1 = h.ars.upsertContact(h.org1, { email: "member@example.org", full_name: "Member" });
    h.ars.setContactGroupMember(h.org1, grp.id, c1.id, true);
    const camp = h.ars.createBulkCampaign(h.org1, {
      name: "Term Notice", subject: "Hello {{name}}", body: "Update.",
      group_id: grp.id, timezone: "UTC",
      scheduled_for: new Date(Date.now() - 60_000).toISOString(), send_limit: 50,
      created_by: null, institutionName: "Primary Org",
    });
    h.ars.approveAndConfirmCampaign(h.org1, camp.id, "admin");
    // Crash after the sweep flipped it to 'sending' and before it finished.
    h.repo.db.prepare("UPDATE bulk_campaigns SET status = 'sending', started_at = datetime('now'), updated_at = datetime('now', '-3600 seconds') WHERE id = ?").run(camp.id);

    const sent = await runBulkCampaignSweep(h.repo, h.ars, h.ctx);
    expect(sent).toBe(1);
    expect(h.sentMessages.map((m) => m.to)).toEqual(["member@example.org"]);
    const status = (h.repo.db.prepare("SELECT status FROM bulk_campaigns WHERE id = ?").get(camp.id) as { status: string }).status;
    expect(status).toBe("sent");
  });

  it("BH-07: a failed reminder reaches a person instead of being dropped silently", async () => {
    h.ars.createFollowupRule(h.org1, {
      name: "Due reminder", trigger_type: "payment_due", delay_hours: 1,
      subject_template: "Reminder", body_template: "Dear {{name}}, please pay.",
      action_mode: "send", created_by: null,
    });
    h.ars.upsertPaymentStatus(h.org1, {
      reference: "INV-BH07", contact_email: "payer7@example.org", contact_name: "Pat",
      label: "Term 3", amount_due: 2500, amount_paid: 0, currency: "KES",
      due_date: new Date(Date.now() + 86400_000).toISOString().slice(0, 10),
      status: "unpaid", source: "manual",
    });

    // The provider rejects the send (network blip / 5xx). The recipient is a
    // payment contact with no case, so no outbox draft can carry the failure
    // — like the feature-13 ladder (draft + audit) and the scheduled-email
    // sweep (notify on final failure), the failure MUST reach a person.
    const sender = h.ctx.adapters.sender as MockSender;
    const origSend = sender.send.bind(sender);
    sender.send = async (to, subject, body, threadId, extras, orgId) => {
      if (to === "payer7@example.org") throw new Error("simulated provider outage");
      return origSend(to, subject, body, threadId, extras, orgId);
    };

    const blocked = await runAutomatedFollowupSweep(h.repo, h.ars, h.ctx);
    expect(blocked).toBe(0);
    expect(h.sentMessages).toHaveLength(0);

    const history = h.ars.listReminderHistory(h.org1);
    expect(history.map((r) => r.status)).toContain("failed");

    // The failure must surface as an in-app notification for the org —
    // pre-fix nothing but the history row existed, so a transient outage
    // silently and permanently dropped a payment reminder.
    const notes = h.repo.db.prepare("SELECT kind, message FROM notifications WHERE organization_id = ?").all(h.org1) as Array<{ kind: string; message: string }>;
    expect(notes.some((n) => n.kind === "error" && /reminder/i.test(n.message) && n.message.includes("payer7@example.org"))).toBe(true);
  });

  async function seedRawReminder(contact: string): Promise<void> {
    h.ars.createFollowupRule(h.org1, {
      name: "Due reminder", trigger_type: "payment_due", delay_hours: 1,
      subject_template: "Reminder", body_template: "Dear {{name}}, please pay.",
      action_mode: "send", created_by: null,
    });
    h.ars.upsertPaymentStatus(h.org1, {
      reference: `INV-${contact}`, contact_email: contact, contact_name: "Pat",
      label: "Term 4", amount_due: 2500, amount_paid: 0, currency: "KES",
      due_date: new Date(Date.now() + 86400_000).toISOString().slice(0, 10),
      status: "unpaid", source: "manual",
    });
  }

  it("BH-08: pausing automation defers a no-case reminder instead of burning it as a phantom draft", async () => {
    await seedRawReminder("pause8@example.org");
    setAutomationPaused(h.repo, h.org1, true, "test");

    // While paused there is no case to save a draft on: nothing may be
    // recorded, or the dedupe key burns claiming "saved as draft" for a
    // draft that does not exist — and the reminder would never fire after
    // resume. The scheduled-email sweep defers pause the same way.
    await runAutomatedFollowupSweep(h.repo, h.ars, h.ctx);
    expect(h.sentMessages).toHaveLength(0);
    expect(h.ars.listReminderHistory(h.org1)).toHaveLength(0);

    setAutomationPaused(h.repo, h.org1, false, "test");
    const delivered = await runAutomatedFollowupSweep(h.repo, h.ars, h.ctx);
    expect(delivered).toBe(1);
    expect(h.sentMessages.map((m) => m.to)).toEqual(["pause8@example.org"]);
    expect(h.ars.listReminderHistory(h.org1).map((r) => r.status)).toEqual(["sent"]);
  });

  it("BH-08b: a disconnected mailbox defers a no-case reminder instead of burning it", async () => {
    await seedRawReminder("offline8@example.org");
    const sender = h.ctx.adapters.sender as MockSender;
    const originalProbe = sender.deliversFor.bind(sender);
    sender.deliversFor = () => false;

    await runAutomatedFollowupSweep(h.repo, h.ars, h.ctx);
    expect(h.sentMessages).toHaveLength(0);
    expect(h.ars.listReminderHistory(h.org1)).toHaveLength(0);

    sender.deliversFor = originalProbe;
    const delivered = await runAutomatedFollowupSweep(h.repo, h.ars, h.ctx);
    expect(delivered).toBe(1);
    expect(h.sentMessages.map((m) => m.to)).toEqual(["offline8@example.org"]);
    expect(h.ars.listReminderHistory(h.org1).map((r) => r.status)).toEqual(["sent"]);
  });

  it("BH-05: a rate-limited reminder defers instead of being dropped as a permanent skip", async () => {
    h.ars.createFollowupRule(h.org1, {
      name: "Due reminder", trigger_type: "payment_due", delay_hours: 1,
      subject_template: "Reminder", body_template: "Dear {{name}}, please pay.",
      action_mode: "send", created_by: null,
    });
    h.ars.upsertPaymentStatus(h.org1, {
      reference: "INV-BH05", contact_email: "late@example.org", contact_name: "Late",
      label: "Term 2", amount_due: 1000, amount_paid: 0, currency: "KES",
      due_date: new Date(Date.now() + 86400_000).toISOString().slice(0, 10),
      status: "unpaid", source: "manual",
    });
    // One prior send exhausts the hourly budget of 1.
    h.repo.setOrganizationSetting(h.org1, "hourly_send_limit", "1");
    recordOutboundSend(h.repo, h.org1, "single", 1);

    const blocked = await runAutomatedFollowupSweep(h.repo, h.ars, h.ctx);
    expect(blocked).toBe(0);
    expect(h.sentMessages).toHaveLength(0);
    // Nothing was attempted, so nothing may be recorded as done: the dedupe
    // row would suppress the reminder forever after the limit clears.
    expect(h.ars.listReminderHistory(h.org1)).toHaveLength(0);

    // The window rolls over; the reminder must now go out.
    h.repo.db.prepare("DELETE FROM email_send_log WHERE organization_id = ?").run(h.org1);
    const delivered = await runAutomatedFollowupSweep(h.repo, h.ars, h.ctx);
    expect(delivered).toBe(1);
    expect(h.sentMessages).toHaveLength(1);
    expect(h.sentMessages[0].to).toBe("late@example.org");
  });
});
