import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openDb } from "../src/db/db";
import { seedDefaults } from "../src/db/seed";
import { Repo } from "../src/db/repo";
import { BillingRepository } from "../src/db/billing";
import type { GmailClient } from "../src/ingestion/gmailClient";
import type { IncomingEmail } from "../src/types";
import { ingestNewEmails } from "../src/ingestion";
import { syncOrganizationMailbox } from "../src/ingestion/connections";
import { admitProcessing, processingExhaustedSince, processingExhaustionOutcome, processingUsage } from "../src/billing/processing";
import { sha256 } from "../src/billing/credit-terms";
import { MockSender, MockVisionAdapter, type PipelineContext } from "../src/pipeline/adapters";
import { makeHeuristicWatcher } from "../src/watcher";
import { configureTestOrganization, freshRepo } from "./helpers";

const runtimeJson = JSON.stringify({ version: "synthetic-processing-runtime-v1", slot: "org-month-sha256", admission: "transactional", resume: "widened-lookback" });
const ownerReference = "evidence-owner-processing-allowance-2026-12-16";
function configureTerms(monthlyMessages = 2, monthlyAttachments = 4): void {
  vi.stubEnv("BILLING_ENFORCEMENT", "enforce");
  vi.stubEnv("RESTORE_DRILL", "0");
  vi.stubEnv("PROCESSING_ALLOWANCE_RUNTIME_JSON", runtimeJson);
  vi.stubEnv("PROCESSING_ALLOWANCE_TERMS_JSON", JSON.stringify({
    version: "workspace-processing-v1", approvedAt: "2026-12-16", ownerApproval: ownerReference,
    runtimeSha256: sha256(runtimeJson), monthlyMessages, monthlyAttachments, rolloverMonths: 0, automaticOverage: false,
  }));
  vi.stubEnv("AI_CREDIT_TERMS_JSON", "");
  vi.stubEnv("AI_RUNTIME_POLICY_JSON", "");
}
function ctxFor(repo: Repo): PipelineContext {
  return { repo, adapters: { vision: new MockVisionAdapter(), watcher: makeHeuristicWatcher(), sender: new MockSender() } };
}
function inbound(id: string, org: number, receivedAt = "2026-11-10T12:05:00.000Z"): IncomingEmail {
  return { id, threadId: `${id}-thread`, from: `${id}@example.test`, to: "intake@example.test", subject: "Service request",
    body: "Please help with my service request.", receivedAt, attachments: [], organizationId: org };
}
function enablePaidPeriod(repo: Repo, org: number): void {
  const billing = new BillingRepository(repo.db);
  billing.ensure(org);
  repo.db.prepare(`UPDATE billing_subscriptions SET status='active',current_period_start='2026-11-01T00:00:00.000Z',
    current_period_end='2027-01-01T00:00:00.000Z',current_period_verified=1 WHERE organization_id=?`).run(org);
}

afterEach(() => vi.unstubAllEnvs());

describe("owner-approved processing allowance (synthetic/stubbed; no live Gmail or provider calls)", () => {
  it("admits normal traffic, counts distinct messages once, reuses same-month retry, and refuses changed attachment counts", async () => {
    configureTerms();
    const repo = freshRepo({ name: "Synthetic allowance org" });
    const org = repo.onlyOrganizationId()!;
    const now = new Date("2026-10-15T12:00:00.000Z");
    await Promise.all(Array.from({ length: 6 }, () => Promise.resolve().then(() => admitProcessing(repo.db, org, "same-id", 2, now))));
    admitProcessing(repo.db, org, "second-id", 2, now);
    expect(processingUsage(repo.db, org, now)).toEqual({ messages: 2, attachments: 4 });
    expect(() => admitProcessing(repo.db, org, "same-id", 1, now)).toThrow(/Attachment count changed/);
    expect(() => admitProcessing(repo.db, org, "denied-id", 0, now)).toThrow(/messages processed this month/);
    expect(processingUsage(repo.db, org, now)).toEqual({ messages: 2, attachments: 4 });
    const notices = repo.db.prepare("SELECT message FROM notifications WHERE organization_id=? AND kind='billing_allowance'")
      .all(org) as Array<{ message: string }>;
    expect(notices.some(({ message }) => message.includes("80%") && message.includes("2026-11-01 00:00 UTC"))).toBe(true);
    expect(notices.some(({ message }) => message.includes("2 of 2 messages") && message.includes("2026-11-01 00:00 UTC"))).toBe(true);
    const count = notices.length;
    expect(processingExhaustionOutcome(repo.db, org, now)).toContain("resumes automatically");
    expect(processingExhaustionOutcome(repo.db, org, now)).toContain("2026-11-01 00:00 UTC");
    expect((repo.db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE organization_id=? AND kind='billing_allowance'").get(org) as { n: number }).n).toBe(count);
    expect((repo.db.prepare("SELECT COUNT(*) AS n FROM dead_letters WHERE organization_id=? AND message_id='denied-id'").get(org) as { n: number }).n).toBe(0);
    repo.db.close();
  });

  it("does not list/fetch at the message cap; after reset a 20-day denial is widened, sorted, admitted and processed once", async () => {
    configureTerms(1, 6);
    const repo = freshRepo({ name: "Synthetic resume org" });
    const org = repo.onlyOrganizationId()!;
    repo.saveMailConnection(org, { address: "resume@example.test", clientId: "synthetic-client", clientSecret: "synthetic-secret", refreshToken: "synthetic-refresh", lifecycleState: "connected" });
    enablePaidPeriod(repo, org);
    const oldMail = inbound("denied-old-mail", org);
    const calls = { factory: 0, list: 0, fetch: 0, days: 0, fetched: [] as string[] };
    const fakeGmail = {
      watchTarget: () => "synthetic mailbox",
      listRecentMessageIds: async (days: number) => { calls.list++; calls.days = days; return ["processed-neighbor", oldMail.id]; },
      fetchEmail: async (id: string) => { calls.fetch++; calls.fetched.push(id); return oldMail; },
    } as unknown as GmailClient;
    const deps = { repo, ctx: ctxFor(repo), clientFactory: () => { calls.factory++; return fakeGmail; } };
    const exhaustedAt = new Date("2026-11-10T12:00:00.000Z");
    admitProcessing(repo.db, org, "fill-month", 0, exhaustedAt);
    repo.claimProcessed("processed-neighbor", "neighbor-thread", org);
    repo.completeProcessed("processed-neighbor", org);
    const blocked = await syncOrganizationMailbox(deps, org, { now: exhaustedAt });
    expect(blocked.outcome).toContain("2026-12-01 00:00 UTC");
    expect(calls).toMatchObject({ factory: 0, list: 0, fetch: 0 });
    expect(processingExhaustedSince(repo.db, org)).toBe(exhaustedAt.toISOString());

    const resumedAt = new Date("2026-12-01T00:00:00.000Z");
    const resumed = await syncOrganizationMailbox(deps, org, { now: resumedAt, lookbackDays: 14 });
    expect(resumed.error).toBeNull();
    expect(resumed.processed).toBe(1);
    expect(calls.days).toBeGreaterThanOrEqual(22); // 20.5 elapsed days, rounded up, plus one buffer day
    expect(calls.fetched).toEqual([oldMail.id]); // processed neighbor was deduped without fetching
    expect(repo.isProcessed(oldMail.id, org)).toBe(true);
    expect(repo.isProcessed("processed-neighbor", org)).toBe(true);
    expect(processingUsage(repo.db, org, resumedAt)).toEqual({ messages: 1, attachments: 0 });
    expect(processingExhaustedSince(repo.db, org)).toBe(""); // successful new-month admission clears old window
    const caseCount = Number((repo.db.prepare("SELECT COUNT(*) AS n FROM applicants WHERE organization_id=? AND demo=0").get(org) as { n: number }).n);
    const repeated = await syncOrganizationMailbox(deps, org, { now: resumedAt, lookbackDays: 14 });
    expect(repeated.processed).toBe(0);
    expect(repeated.outcome).toContain("2027-01-01 00:00 UTC");
    expect(calls.list).toBe(1); // the next exhausted poll does not list Gmail
    expect(calls.fetched).toEqual([oldMail.id]);
    expect(Number((repo.db.prepare("SELECT COUNT(*) AS n FROM applicants WHERE organization_id=? AND demo=0").get(org) as { n: number }).n)).toBe(caseCount);
    repo.db.close();
  });

  it("releases a claimed message on per-message race denial and never dead-letters allowance failures", async () => {
    configureTerms(1, 4);
    const repo = freshRepo({ name: "Synthetic race org" });
    const org = repo.onlyOrganizationId()!;
    enablePaidPeriod(repo, org);
    const one = inbound("first-mail", org, "2026-12-02T12:00:00.000Z");
    const denied = inbound("second-mail", org, "2026-12-02T12:01:00.000Z");
    const fakeGmail = {
      watchTarget: () => "synthetic mailbox",
      listRecentMessageIds: async () => [one.id, denied.id],
      fetchEmail: async (id: string) => id === one.id ? one : denied,
    } as unknown as GmailClient;
    const results = await ingestNewEmails(fakeGmail, ctxFor(repo), 14,
      { autoMissingDocsEmails: true, autoStatusAnswers: true, now: new Date("2026-12-02T12:00:00.000Z") }, org);
    expect(results).toHaveLength(1);
    expect(repo.isProcessed(one.id, org)).toBe(true);
    expect(repo.isProcessed(denied.id, org)).toBe(false);
    expect(repo.isDeadLetter(denied.id, org)).toBe(false);
    expect((repo.db.prepare("SELECT COUNT(*) AS n FROM dead_letters WHERE organization_id=? AND message_id=?").get(org, denied.id) as { n: number }).n).toBe(0);
    expect((repo.db.prepare("SELECT COUNT(*) AS n FROM applicants WHERE organization_id=? AND demo=0").get(org) as { n: number }).n).toBe(1);
    repo.db.close();
  });

  it("keeps an attachment-cap denial retryable and gives the same message a new slot after reset", () => {
    configureTerms(3, 1);
    const repo = freshRepo({ name: "Synthetic attachment allowance" });
    const org = repo.onlyOrganizationId()!;
    const november = new Date("2026-11-15T00:00:00.000Z");
    admitProcessing(repo.db, org, "uses-one-attachment", 1, november);
    expect(() => admitProcessing(repo.db, org, "denied-attachment-mail", 1, november)).toThrow(/attachments processed this month/);
    expect(processingExhaustedSince(repo.db, org)).toBe(november.toISOString());
    expect(processingUsage(repo.db, org, november)).toEqual({ messages: 1, attachments: 1 });
    const december = new Date("2026-12-01T00:00:00.000Z");
    admitProcessing(repo.db, org, "denied-attachment-mail", 1, december);
    expect(processingUsage(repo.db, org, december)).toEqual({ messages: 1, attachments: 1 });
    expect(processingExhaustedSince(repo.db, org)).toBe("");
    repo.db.close();
  });

  it("BH-10: a full ATTACHMENT allowance keeps processing mail without attachments — only the message cap stops the sync", async () => {
    configureTerms(3, 1); // 3 messages/month, 1 attachment/month
    const repo = freshRepo({ name: "Synthetic attachment-exhaustion org" });
    const org = repo.onlyOrganizationId()!;
    repo.saveMailConnection(org, { address: "att@example.test", clientId: "synthetic-client", clientSecret: "synthetic-secret", refreshToken: "synthetic-refresh", lifecycleState: "connected" });
    enablePaidPeriod(repo, org);
    const now = new Date("2026-11-10T12:00:00.000Z");
    // Fill the ATTACHMENT meter (its only slot); the message meter still has
    // 2 of 3 slots open.
    admitProcessing(repo.db, org, "big-attachment", 1, now);
    expect(processingUsage(repo.db, org, now)).toEqual({ messages: 1, attachments: 1 });

    const plain = inbound("plain-mail", org);
    const withAttachment: IncomingEmail = {
      ...inbound("with-attachment", org),
      attachments: [{ filename: "form.pdf", mimeType: "application/pdf", content: Buffer.from("synthetic") }],
    };
    const calls = { list: 0, fetch: 0 };
    const fakeGmail = {
      watchTarget: () => "synthetic mailbox",
      listRecentMessageIds: async () => { calls.list++; return [plain.id, withAttachment.id]; },
      fetchEmail: async (id: string) => { calls.fetch++; return id === plain.id ? plain : withAttachment; },
    } as unknown as GmailClient;
    const deps = { repo, ctx: ctxFor(repo), clientFactory: () => fakeGmail };
    const pass = await syncOrganizationMailbox(deps, org, { now });

    // The sync must run: the operator's own 100% notice promises "messages
    // that need attachments remain in Gmail" while the rest keep processing,
    // and admitProcessing's arithmetic deliberately admits attachment-free
    // mail past a full attachment meter (0 > remaining is false). Pre-fix the
    // pre-sync gate aborted the WHOLE mailbox on either meter, so no message
    // was listed, fetched or admitted until the monthly reset.
    expect(pass.error).toBeNull();
    expect(pass.outcome ?? null).toBeNull();
    expect(pass.processed).toBe(1);
    expect(calls.list).toBe(1);
    expect(repo.isProcessed(plain.id, org)).toBe(true);

    // The attachment-bearing neighbour is denied PER MESSAGE — retryable,
    // never dead-lettered, exactly the designed attachment-cap behavior.
    expect(repo.isProcessed(withAttachment.id, org)).toBe(false);
    expect(repo.isDeadLetter(withAttachment.id, org)).toBe(false);
    expect(processingUsage(repo.db, org, now)).toEqual({ messages: 2, attachments: 1 });

    // The operator still learns the attachment meter is full.
    const notices = repo.db.prepare("SELECT message FROM notifications WHERE organization_id=? AND kind='billing_allowance'")
      .all(org) as Array<{ message: string }>;
    expect(notices.some(({ message }) => message.includes("attachment allowance is exhausted"))).toBe(true);
    repo.db.close();
  });

  it("retries legacy allowance dead letters but keeps actual poison mail parked", () => {
    const repo = freshRepo({ name: "Synthetic dead-letter distinction" });
    const org = repo.onlyOrganizationId()!;
    repo.parkDeadLetter({ organizationId: org, message_id: "old-limit", subject: "", from_addr: "", error: "messages processed this month allowance reached (1/1). Original message remains in Gmail." });
    repo.parkDeadLetter({ organizationId: org, message_id: "poison", subject: "", from_addr: "", error: "malformed PDF after repeated attempts" });
    expect(repo.isDeadLetter("old-limit", org)).toBe(false);
    expect(repo.isDeadLetter("poison", org)).toBe(true);
    repo.db.close();
  });

  it("uses organization-scoped state and creates a new monthly slot for the same message", () => {
    configureTerms(1, 4);
    const repo = freshRepo({ name: "Synthetic isolation A" });
    const orgA = repo.onlyOrganizationId()!;
    const orgB = repo.createOrganization({ name: "Synthetic isolation B" }).id;
    const november = new Date("2026-11-20T12:00:00.000Z");
    const december = new Date("2026-12-02T12:00:00.000Z");
    admitProcessing(repo.db, orgA, "same-id", 0, november);
    expect(processingExhaustionOutcome(repo.db, orgA, november)).not.toBeNull();
    expect(processingExhaustionOutcome(repo.db, orgB, november)).toBeNull();
    admitProcessing(repo.db, orgB, "same-id", 0, december);
    expect(processingUsage(repo.db, orgB, december)).toEqual({ messages: 1, attachments: 0 });
    expect(processingUsage(repo.db, orgA, december)).toEqual({ messages: 0, attachments: 0 });
    expect((repo.db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE organization_id=? AND kind='billing_allowance'").get(orgA) as { n: number }).n).toBe(2);
    expect((repo.db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE organization_id=? AND kind='billing_allowance'").get(orgB) as { n: number }).n).toBe(2);
    repo.db.close();
  });

  it("retains usage and denial state after SQLite repository reopen", () => {
    configureTerms(1, 2);
    const dir = mkdtempSync(join(tmpdir(), "processing-allowance-reopen-"));
    const file = join(dir, "workspace.sqlite");
    let repo = new Repo(openDb(file));
    seedDefaults(repo);
    const org = configureTestOrganization(repo).organizationId;
    try {
      const now = new Date("2026-11-03T00:00:00.000Z");
      admitProcessing(repo.db, org, "one", 1, now);
      const since = processingExhaustedSince(repo.db, org);
      expect(since).toBe(now.toISOString());
      repo.db.close();
      repo = new Repo(openDb(file));
      expect(processingUsage(repo.db, org, now)).toEqual({ messages: 1, attachments: 1 });
      expect(processingExhaustedSince(repo.db, org)).toBe(since);
      expect(repo.claimProcessed("already-done", "thread", org)).toBe(true);
      repo.completeProcessed("already-done", org);
      expect(repo.isProcessed("already-done", org)).toBe(true);
    } finally {
      repo.db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps unconfigured processing in legacy mode", () => {
    vi.stubEnv("BILLING_ENFORCEMENT", "enforce");
    vi.stubEnv("PROCESSING_ALLOWANCE_TERMS_JSON", "");
    vi.stubEnv("PROCESSING_ALLOWANCE_RUNTIME_JSON", "");
    const repo = freshRepo({ name: "Synthetic legacy org" });
    const org = repo.onlyOrganizationId()!;
    const now = new Date("2026-11-01T00:00:00.000Z");
    for (let index = 0; index < 5; index++) admitProcessing(repo.db, org, `legacy-${index}`, 0, now);
    expect(processingUsage(repo.db, org, now)).toEqual({ messages: 0, attachments: 0 });
    repo.db.close();
  });
});
