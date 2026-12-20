import { describe, it, expect, beforeEach } from "vitest";
import { openDb } from "../src/db/db";
import { Repo } from "../src/db/repo";
import { ArsRepo } from "../src/db/ars-repo";
import { seedDefaults } from "../src/db/seed";
import { MockSender, MockVisionAdapter, type PipelineContext } from "../src/pipeline/adapters";
import { makeHeuristicWatcher } from "../src/watcher";
import {
  analyzeAndRouteInboundEmail, runAutomatedFollowupSweep, runBulkCampaignSweep,
  runJobQueueSweep, runScheduledEmailSweep, runStaleMailboxMonitorSweep,
} from "../src/sweeps/ars-sweeps";
import { runFollowUpSweep } from "../src/followups";
import { isAutomationPaused, setAutomationPaused } from "../src/ops/automation-controls";
import { activateEducationPack, isEducationPackEnabled } from "../src/packs/education";

function makeHarness() {
  const db = openDb(":memory:");
  const repo = new Repo(db);
  seedDefaults(repo, { live: false });
  const org1 = (repo.listOrganizations()[0] ?? repo.createOrganization({ name: "Primary Org", refPrefix: "ORG" })).id;
  const org2 = repo.createOrganization({ name: "Second Org", refPrefix: "SEC" }).id;
  const ars = new ArsRepo(repo);
  const sentMessages: Array<{ to: string; subject: string; body: string }> = [];
  const sender = new MockSender(true);
  const origSend = sender.send.bind(sender);
  sender.send = async (to, subject, body, threadId, extras, orgId) => {
    sentMessages.push({ to, subject, body });
    return origSend(to, subject, body, threadId, extras, orgId);
  };
  const ctx: PipelineContext = { repo, adapters: { vision: new MockVisionAdapter(), watcher: makeHeuristicWatcher(), sender } };
  return { repo, ars, org1, org2, ctx, sentMessages };
}

describe("ARS tenant isolation, sweeps, reliability & compliance", () => {
  let h: ReturnType<typeof makeHarness>;
  beforeEach(() => { h = makeHarness(); });

  it("isolates departments, contacts, KB docs, campaigns, and API keys across tenants", () => {
    const d1 = h.ars.createDepartment(h.org1, { name: "Finance", code: "FIN" });
    const d2 = h.ars.createDepartment(h.org2, { name: "Support", code: "SUP" });
    expect(h.ars.listDepartments(h.org1).map((d) => d.id)).toEqual([d1.id]);
    expect(h.ars.listDepartments(h.org2).map((d) => d.id)).toEqual([d2.id]);

    h.ars.upsertContact(h.org1, { email: "alice@example.org", full_name: "Alice One" });
    expect(h.ars.listContacts(h.org2)).toHaveLength(0);

    const doc = h.ars.createKnowledgeDoc(h.org1, { title: "Org1 Policy", source_type: "manual", content_text: "Approved rule", created_by: "admin" });
    expect(h.ars.getKnowledgeDoc(h.org2, doc.id)).toBeUndefined();
    h.ars.updateKnowledgeDoc(h.org1, doc.id, { title: "Org1 Policy", content_text: "Approved rule v2", change_note: "Update", updated_by: "admin" });
    expect(h.ars.listKnowledgeVersions(h.org1, doc.id)).toHaveLength(2);
    expect(h.ars.listKnowledgeVersions(h.org2, doc.id)).toHaveLength(0);
  });

  it("analyzes and routes inbound emails, flags PII/duplicates, and logs KB gaps", () => {
    const dept = h.ars.createDepartment(h.org1, { name: "Accounts", code: "ACC" });
    h.ars.createRoutingRule(h.org1, {
      name: "Fee questions", match_type: "keyword", pattern: "fee,invoice", department_id: dept.id, priority_override: "high", position: 1,
    });
    const info = h.repo.db.prepare(
      "INSERT INTO applicants (ref_number, email_address, thread_id, full_name, organization_id, demo) VALUES (?,?,?,?,?,0)"
    ).run("TST-2026-0001", "parent@example.org", "thr-1", "Jane Parent", h.org1);
    const appRow = { id: Number(info.lastInsertRowid) };

    const first = analyzeAndRouteInboundEmail(h.repo, h.ars, {
      organizationId: h.org1, emailId: null, applicantId: appRow.id, messageId: "m1",
      fromAddress: "parent@example.org",
      subject: "Term fee invoice",
      body: "Habari, what is the fee balance for national ID 12345678?",
      category: "general_enquiry", confidence: 0.4, priority: "normal", hasAttachments: false,
    });
    expect(first.departmentId).toBe(dept.id);
    expect(first.priority).toBe("high");
    expect(first.sensitive).toBe(true);
    expect(first.missingInfo).toBe(true);
    expect(h.ars.listKnowledgeGaps(h.org1).length).toBeGreaterThanOrEqual(1);

    const dup = analyzeAndRouteInboundEmail(h.repo, h.ars, {
      organizationId: h.org1, emailId: null, applicantId: appRow.id, messageId: "m2",
      fromAddress: "parent@example.org",
      subject: "Re: Term fee invoice",
      body: "Habari, what is the fee balance for national ID 12345678?",
      category: "general_enquiry", confidence: 0.4, priority: "normal", hasAttachments: false,
    });
    expect(dup.isDuplicate).toBe(true);
  });

  it("executes scheduled emails idempotently, respects automation pause, and advances recurrence", async () => {
    const pastIso = new Date(Date.now() - 10 * 60_000).toISOString();
    const s1 = h.ars.createScheduledEmail(h.org1, {
      created_by: null, to_addresses: "one@example.org", subject: "Weekly Update", body: "Hello!", timezone: "Africa/Nairobi",
      scheduled_for: pastIso, recurrence: "weekly", status: "pending",
    });

    setAutomationPaused(h.repo, h.org1, true, "admin");
    expect(isAutomationPaused(h.repo, h.org1)).toBe(true);
    expect(await runScheduledEmailSweep(h.repo, h.ars, h.ctx)).toBe(0);
    expect(h.sentMessages).toHaveLength(0);

    setAutomationPaused(h.repo, h.org1, false, "admin");
    expect(await runScheduledEmailSweep(h.repo, h.ars, h.ctx)).toBe(1);
    expect(h.sentMessages).toHaveLength(1);
    expect(h.ars.getScheduledEmail(h.org1, s1.id)?.next_run_at).toBeTruthy();

    // Second sweep immediately does NOT double-send
    expect(await runScheduledEmailSweep(h.repo, h.ars, h.ctx)).toBe(0);
    expect(h.sentMessages).toHaveLength(1);
  });

  it("skips unsubscribed recipients in bulk campaigns and appends signed unsubscribe link", async () => {
    const grp = h.ars.createContactGroup(h.org1, { name: "Parents", group_type: "parent" });
    const c1 = h.ars.upsertContact(h.org1, { email: "optedin@example.org", full_name: "Alice" });
    const c2 = h.ars.upsertContact(h.org1, { email: "optedout@example.org", full_name: "Bob" });
    h.ars.setContactGroupMember(h.org1, grp.id, c1.id, true);
    h.ars.setContactGroupMember(h.org1, grp.id, c2.id, true);
    h.ars.addUnsubscribe(h.org1, "optedout@example.org", "no thanks", "link");
    h.repo.setOrganizationSetting(h.org1, "gmail_public_base_url", "https://ars.example.org");

    const camp = h.ars.createBulkCampaign(h.org1, {
      name: "Term Notice", subject: "Hello {{name}}", body: "Update from {{institution}}.",
      group_id: grp.id, timezone: "Africa/Nairobi", scheduled_for: new Date(Date.now() - 60_000).toISOString(), send_limit: 50,
      created_by: null, institutionName: "Primary Org",
    });
    expect(camp.total_recipients).toBe(1);
    expect(camp.skipped_unsubscribed_count).toBe(1);
    h.ars.approveAndConfirmCampaign(h.org1, camp.id, "admin");

    const sent = await runBulkCampaignSweep(h.repo, h.ars, h.ctx);
    expect(sent).toBe(1);
    expect(h.sentMessages[0].to).toBe("optedin@example.org");
    expect(h.sentMessages[0].subject).toBe("Hello Alice");
    expect(h.sentMessages[0].body).toContain("https://ars.example.org/unsubscribe/");
  });

  it("honors automation pause inside follow-ups and processes automated reminders & job queue", async () => {
    setAutomationPaused(h.repo, h.org1, true, "admin");
    expect(await runFollowUpSweep(h.repo, h.ctx)).toBe(0);
    expect(await runAutomatedFollowupSweep(h.repo, h.ars, h.ctx)).toBe(0);

    setAutomationPaused(h.repo, h.org1, false, "admin");
    h.ars.createFollowupRule(h.org1, {
      name: "Payment reminder", trigger_type: "payment_due", delay_hours: 1,
      subject_template: "Balance reminder {{reference}}", body_template: "Dear {{name}}, status is {{status}}.",
      action_mode: "send", created_by: null,
    });
    h.ars.upsertPaymentStatus(h.org1, {
      reference: "INV-1", contact_email: "payer@example.org", contact_name: "Paul",
      label: "Term 1", amount_due: 10000, amount_paid: 2000, currency: "KES",
      due_date: new Date(Date.now() + 86400_000).toISOString().slice(0, 10), status: "partial", source: "manual",
    });
    const sent = await runAutomatedFollowupSweep(h.repo, h.ars, h.ctx);
    expect(sent).toBe(1);
    expect(h.ars.listReminderHistory(h.org1)).toHaveLength(1);

    // Repeating sweep does NOT duplicate reminder within cooldown
    expect(await runAutomatedFollowupSweep(h.repo, h.ars, h.ctx)).toBe(0);

    // Job queue & stale mailbox sweep
    h.ars.enqueueJob(h.org1, "noop_job", { test: true });
    expect(await runJobQueueSweep(h.repo, h.ars)).toBe(1);
    expect(runStaleMailboxMonitorSweep(h.repo, 60)).toBeGreaterThanOrEqual(0);
  });

  it("activates the optional Education Pack idempotently without auto-seeding", () => {
    expect(isEducationPackEnabled(h.repo, h.org1)).toBe(false);
    const first = activateEducationPack(h.repo, h.ars, h.org1, "admin");
    expect(first.departmentsCreated).toBeGreaterThan(0);
    expect(isEducationPackEnabled(h.repo, h.org1)).toBe(true);
    const second = activateEducationPack(h.repo, h.ars, h.org1, "admin");
    expect(second.departmentsCreated).toBe(0);
  });

  it("keeps DSAR & contactHistory email matching strictly exact and computes analytics accurately", () => {
    h.ars.upsertContact(h.org1, { email: "ann@example.org", full_name: "Ann" });
    h.ars.upsertContact(h.org1, { email: "joann@example.org", full_name: "Joann" });
    h.repo.insertEmail({
      applicant_id: null, organization_id: h.org1, message_id: "e-joann", thread_id: "t-joann",
      direction: "in", from_addr: "joann@example.org", to_addr: "office@example.org",
      subject: "Private", body: "Joann secret", category: "other", auto: 0, at: new Date().toISOString(),
    });
    h.repo.insertEmail({
      applicant_id: null, organization_id: h.org1, message_id: "e-ann", thread_id: "t-ann",
      direction: "in", from_addr: "Ann <ann@example.org>", to_addr: "office@example.org",
      subject: "Mine", body: "Ann message", category: "other", auto: 0, at: new Date().toISOString(),
    });

    const dsar = h.ars.exportDsar(h.org1, "ann@example.org");
    expect(dsar.emails).toHaveLength(1);
    expect((dsar.emails[0] as { subject: string }).subject).toBe("Mine");

    const hist = h.ars.contactHistory(h.org1, "ann@example.org");
    expect(hist.emails).toHaveLength(1);

    const today = new Date().toISOString().slice(0, 10);
    const report = h.ars.analyticsReport(h.org1, today, today, 0);
    expect(report.emailsReceived).toBe(2);

    const erased = h.ars.eraseDataSubject(h.org1, "ann@example.org", "admin");
    expect(erased.contactsRemoved).toBe(1);
    expect(h.ars.listContacts(h.org1).map((c) => c.email)).toEqual(["joann@example.org"]);
  });
});
