import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { Repo, type RetentionEmailArchiveRecord } from "../src/db/repo";
import { freshRepo, webLogin } from "./helpers";
import { SUBSCRIPTION_PLAN, PlanLimitExceededError } from "../src/billing/plans";
import {
  assertMailboxConnectionCapacity,
  disconnectMailbox,
  getPlanUsage,
  recordAiUsageCall,
  recordMailboxConnection,
} from "../src/billing/usage";
import { storeInboundAttachments, associateInboundAttachments } from "../src/intake/attachments";
import { buildOnboardingChecklist, chooseWebForm, markTemplatesReviewed, recordSampleQueue, templateReviewDigest } from "../src/onboarding/progress";
import { createApp } from "../src/web/server";
import { MockSender, type PipelineContext } from "../src/pipeline/adapters";
import { MockVisionAdapter, BudgetedVisionAdapter, type VisionCacheStore, type VisionAdapter } from "../src/extraction/gemini";
import { makeHeuristicWatcher } from "../src/watcher";
import { processEmail } from "../src/pipeline";
import { hashPassword } from "../src/util/password";
import { encryptBackupFile, decryptBackupFile, parseBackupEncryptionKey } from "../src/util/backupCrypto";
import { evaluateReadiness, formatReadinessReport } from "../src/ops/readiness";

const previousEnforcement = process.env.BILLING_ENFORCEMENT;
const tempDirs: string[] = [];
const servers: Array<ReturnType<ReturnType<typeof createApp>["listen"]>> = [];

afterEach(() => {
  for (const server of servers.splice(0)) server.close();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  if (previousEnforcement === undefined) delete process.env.BILLING_ENFORCEMENT;
  else process.env.BILLING_ENFORCEMENT = previousEnforcement;
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "project-aa-saas-test-"));
  tempDirs.push(dir);
  return dir;
}

function namedOrganization(repo: Repo, name: string): number {
  const organization = repo.listOrganizations().find((row) => row.name === name);
  if (!organization) throw new Error(`Missing test organization: ${name}`);
  return organization.id;
}

function ctxFor(repo: Repo): PipelineContext {
  return { repo, adapters: { vision: new MockVisionAdapter(), watcher: makeHeuristicWatcher(), sender: new MockSender() } };
}

async function boot(repo: Repo, extras: Partial<Parameters<typeof createApp>[0]> = {}) {
  const app = createApp({ repo, ctx: ctxFor(repo), ...extras });
  const server = app.listen(0, "127.0.0.1");
  servers.push(server);
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const login = await webLogin(base, "saas-admin", "safe-pass-123");
  if (login.status !== 302) throw new Error("Test administrator could not log in");
  return { base, ...login };
}

function oneAttachment(name = "original.pdf", contents = "original bytes") {
  return [{ filename: name, mimeType: "application/pdf", content: Buffer.from(contents) }];
}

describe("tenant usage meters and enforced limits", () => {
  it("counts staff, mailbox assignments, cases, attachment bytes and AI requests by tenant", () => {
    process.env.BILLING_ENFORCEMENT = "off";
    const repo = freshRepo({ name: "Usage tenant A" });
    const orgA = namedOrganization(repo, "Usage tenant A");
    const orgB = repo.createOrganization({ name: "Usage tenant B" }).id;
    repo.createStaff("usage-a", "Usage A", "hash-a", "admin", false, orgA);
    repo.createStaff("usage-a-demo", "Usage A Demo", "hash-demo", "user", true, orgA);
    repo.createStaff("usage-b", "Usage B", "hash-b", "admin", false, orgB);
    const caseA = repo.createCase({ emailAddress: "a@example.test", threadId: "a-thread", organizationId: orgA });
    const caseADemo = repo.createCase({ emailAddress: "a-demo@example.test", threadId: "a-demo-thread", organizationId: orgA });
    repo.db.prepare("UPDATE applicants SET demo=1 WHERE id=?").run(caseADemo.id);
    const caseB = repo.createCase({ emailAddress: "b@example.test", threadId: "b-thread", organizationId: orgB });
    storeInboundAttachments({ db: repo.db, organizationId: orgA, messageId: "mail-a", attachments: oneAttachment("a.pdf", "12345"), receivedAt: new Date().toISOString() });
    storeInboundAttachments({ db: repo.db, organizationId: orgA, messageId: "mail-a-demo", attachments: oneAttachment("a-demo.pdf", "demo bytes"), receivedAt: new Date().toISOString() });
    storeInboundAttachments({ db: repo.db, organizationId: orgB, messageId: "mail-b", attachments: oneAttachment("b.pdf", "12"), receivedAt: new Date().toISOString() });
    associateInboundAttachments(repo.db, orgA, "mail-a", caseA.id);
    associateInboundAttachments(repo.db, orgA, "mail-a-demo", caseADemo.id);
    associateInboundAttachments(repo.db, orgB, "mail-b", caseB.id);
    repo.saveMailConnection(orgA, {
      address: "office-a@example.test", clientId: "client-a", clientSecret: "secret-a", refreshToken: "test-a",
      lifecycleState: "connected", grantedScopes: "https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send", verifiedAt: "2026-12-16T00:00:00.000Z",
    });
    repo.saveMailConnection(orgB, {
      address: "office-b@example.test", clientId: "client-b", clientSecret: "secret-b", refreshToken: "test-b",
      lifecycleState: "connected", grantedScopes: "https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send", verifiedAt: "2026-12-16T00:00:00.000Z",
    });
    expect(getPlanUsage(repo.db, orgA).used.mailboxConnections).toBe(1); // runtime without assignment
    recordMailboxConnection(repo.db, orgA, "office-a@example.test");
    recordMailboxConnection(repo.db, orgB, "office-b@example.test");
    recordAiUsageCall(repo.db, { organizationId: orgA, purpose: "classifier", model: "model-a", inputBytes: 10 });
    recordAiUsageCall(repo.db, { organizationId: orgB, purpose: "watcher", model: "model-b", inputBytes: 20 });

    expect(getPlanUsage(repo.db, orgA).used).toMatchObject({ staff: 1, mailboxConnections: 1, monthlyCases: 1, storageBytes: 5, monthlyAiCalls: 1 });
    expect(getPlanUsage(repo.db, orgB).used).toMatchObject({ staff: 1, mailboxConnections: 1, monthlyCases: 1, storageBytes: 2, monthlyAiCalls: 1 });
    expect(getPlanUsage(repo.db, orgA).limits).toEqual(SUBSCRIPTION_PLAN.limits);
    repo.db.close();
  });

  it("keeps AI usage telemetry uncapped by included-plan requests while mailbox slots remain enforced", () => {
    process.env.BILLING_ENFORCEMENT = "off";
    const repo = freshRepo({ name: "Limit tenant" });
    const orgId = namedOrganization(repo, "Limit tenant");
    recordAiUsageCall(repo.db, { organizationId: orgId, purpose: "test" });
    process.env.BILLING_ENFORCEMENT = "enforce";
    recordAiUsageCall(repo.db, { organizationId: orgId, purpose: "prepaid request one" });
    recordAiUsageCall(repo.db, { organizationId: orgId, purpose: "prepaid request two" });
    expect(getPlanUsage(repo.db, orgId).used.monthlyAiCalls).toBe(3);

    repo.saveMailConnection(orgId, {
      address: "one@example.test", clientId: "client", clientSecret: "secret", refreshToken: "test-one",
      lifecycleState: "connected", grantedScopes: "https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send", verifiedAt: "2026-12-16T00:00:00.000Z",
    });
    recordMailboxConnection(repo.db, orgId, "one@example.test");
    // Replacing an address within the same workspace reuses its one held slot.
    expect(() => assertMailboxConnectionCapacity(repo.db, orgId, "two@example.test")).not.toThrow();
    repo.disconnectMailConnection(orgId);
    expect(getPlanUsage(repo.db, orgId).used.mailboxConnections).toBe(0); // stale assignment alone isn't billable
    disconnectMailbox(repo.db, orgId, "one@example.test");
    repo.saveMailConnection(orgId, { address: "two@example.test", clientId: "client", clientSecret: "secret", refreshToken: "test-two", disabled: "", lifecycleState: "connected" });
    recordMailboxConnection(repo.db, orgId, "two@example.test");
    expect(getPlanUsage(repo.db, orgId).used.mailboxConnections).toBe(1);
    repo.db.close();
  });

  it("does not store another original after the tenant storage allowance is full", () => {
    process.env.BILLING_ENFORCEMENT = "off";
    const repo = freshRepo({ name: "Storage limit tenant" });
    const orgId = namedOrganization(repo, "Storage limit tenant");
    repo.db.prepare(`INSERT INTO inbound_attachments
      (organization_id,message_id,attachment_index,filename,mime,byte_size,sha256,content,received_at)
      VALUES (?, 'existing-mail', 0, 'existing.pdf', 'application/pdf', ?, ?, X'', ?)`)
      .run(orgId, SUBSCRIPTION_PLAN.limits.storageBytes, "0".repeat(64), new Date().toISOString());
    expect(getPlanUsage(repo.db, orgId).used.storageBytes).toBe(SUBSCRIPTION_PLAN.limits.storageBytes);

    process.env.BILLING_ENFORCEMENT = "enforce";
    expect(() => storeInboundAttachments({
      db: repo.db, organizationId: orgId, messageId: "over-limit-mail",
      attachments: oneAttachment("extra.pdf", "one more byte"), receivedAt: new Date().toISOString(),
    })).toThrow(PlanLimitExceededError);
    expect((repo.db.prepare("SELECT COUNT(*) AS n FROM inbound_attachments WHERE organization_id=? AND message_id='over-limit-mail'")
      .get(orgId) as { n: number }).n).toBe(0);
    repo.db.close();
  });

  it("rolls back a new case and originals when the tenant monthly case allowance is full", async () => {
    process.env.BILLING_ENFORCEMENT = "enforce";
    const repo = freshRepo({ name: "Case limit tenant" });
    const orgId = namedOrganization(repo, "Case limit tenant");
    const now = new Date();
    repo.db.prepare(`UPDATE billing_subscriptions SET status='active', current_period_start=?,
      current_period_end=?, current_period_verified=1 WHERE organization_id=?`)
      .run(new Date(now.getTime() - 60_000).toISOString(), new Date(now.getTime() + 86_400_000).toISOString(), orgId);
    for (let i = 0; i < SUBSCRIPTION_PLAN.limits.monthlyCases; i += 1) {
      repo.createCase({ emailAddress: `case-${i}@example.test`, threadId: `existing-${i}`, organizationId: orgId, caseTypeCode: "SERVICE_REQUEST" });
    }

    await expect(processEmail({
      id: "quota-intake-1", threadId: "quota-thread-1", from: "new-case@example.test", to: "intake@example.test",
      subject: "SERVICE_REQUEST application", body: "I am applying for a service request and attached my request form.",
      receivedAt: new Date().toISOString(), attachments: oneAttachment("request.pdf"), organizationId: orgId, caseTypeCode: "SERVICE_REQUEST",
    }, ctxFor(repo))).rejects.toBeInstanceOf(PlanLimitExceededError);
    expect(getPlanUsage(repo.db, orgId).used.monthlyCases).toBe(SUBSCRIPTION_PLAN.limits.monthlyCases);
    expect((repo.db.prepare("SELECT COUNT(*) AS n FROM applicants WHERE organization_id=? AND email_address='new-case@example.test'")
      .get(orgId) as { n: number }).n).toBe(0);
    expect((repo.db.prepare("SELECT COUNT(*) AS n FROM inbound_attachments WHERE organization_id=? AND message_id='quota-intake-1'")
      .get(orgId) as { n: number }).n).toBe(0);
    repo.db.close();
  });

  it("never reuses a legacy global vision cache row across organizations", () => {
    const repo = freshRepo({ name: "Vision cache tenant A" });
    const orgA = namedOrganization(repo, "Vision cache tenant A");
    const orgB = repo.createOrganization({ name: "Vision cache tenant B" }).id;
    const sha = "a".repeat(64);
    const cached = { document_type: "unknown" as const, text: "tenant-local extraction", fields: {}, confidence: "medium" as const };
    repo.db.prepare("INSERT INTO gemini_cache (sha256, result_json) VALUES (?,?)").run(sha, JSON.stringify(cached));

    expect(repo.visionCacheGet(sha, 1)).toBeNull();
    expect(repo.visionCacheGet(sha, orgA)).toBeNull();
    repo.visionCacheSet(sha, cached, orgA);
    expect(repo.visionCacheGet(sha, orgA)).toEqual(cached);
    expect(repo.visionCacheGet(sha, orgB)).toBeNull();
    repo.db.close();
  });

  it("does not apply a zero-included monthly AI request cap to gateway-managed vision calls", async () => {
    const result = { document_type: "unknown" as const, text: "read", fields: {}, confidence: "medium" as const };
    let providerCalls = 0;
    let recordedCalls = 0;
    const store: VisionCacheStore = {
      get: () => null,
      set: () => undefined,
      callsToday: () => 0,
      noteCall: () => undefined,
      callsThisMonth: () => SUBSCRIPTION_PLAN.limits.monthlyAiCalls,
      recordUsageCall: () => { recordedCalls += 1; },
    };
    const inner: VisionAdapter = { extractDocument: async () => { providerCalls += 1; return result; } };
    const attachment = oneAttachment("scan.pdf")[0];

    process.env.BILLING_ENFORCEMENT = "off";
    await new BudgetedVisionAdapter(inner, store).extractDocument(attachment, { organizationId: 27 });
    expect(providerCalls).toBe(1);
    expect(recordedCalls).toBe(1);

    process.env.BILLING_ENFORCEMENT = "enforce";
    // Zero included requests does not impose a free-call quota on paid-credit
    // work; the gateway's existing prepaid ledger is authoritative.
    await new BudgetedVisionAdapter(inner, store).extractDocument({ ...attachment, content: Buffer.from("different") }, { organizationId: 27 });
    expect(providerCalls).toBe(2);
    expect(recordedCalls).toBe(2);
  });
});

describe("onboarding progress and handlers", () => {
  it("marks readiness only while saved template review and the sample queue remain current", () => {
    process.env.BILLING_ENFORCEMENT = "off";
    const repo = freshRepo({ name: "Onboarding tenant" });
    const orgId = namedOrganization(repo, "Onboarding tenant");
    repo.createStaff("onboard-admin", "Admin", "hash-1", "admin", false, orgId);
    repo.createStaff("onboard-user", "Operator", "hash-2", "user", false, orgId);
    const applicant = repo.createCase({ emailAddress: "sample@example.test", threadId: "sample-thread", organizationId: orgId });
    const digest = templateReviewDigest(repo, orgId);
    markTemplatesReviewed(repo.db, orgId, digest);
    chooseWebForm(repo.db, orgId, true);
    recordSampleQueue(repo.db, { organizationId: orgId, applicantId: applicant.id, expectedQueue: "enquiries", actualQueue: "enquiries" });

    const ready = buildOnboardingChecklist(repo, orgId);
    expect(ready.steps).toHaveLength(7);
    expect(ready.complete).toBe(true);
    expect(ready.readyAt).toBeTruthy();
    expect(ready.templatesReviewed).toBe(true);

    const template = repo.listTemplates(orgId)[0];
    repo.upsertTemplate(template.key, template.name, template.subject, `${template.body}\nUpdated wording`, Boolean(template.include_banner), template.attach_pack, orgId, template.case_type_id);
    const changed = buildOnboardingChecklist(repo, orgId);
    expect(changed.steps.find((step) => step.key === "review_templates")?.complete).toBe(false);
    expect(changed.complete).toBe(false);
    expect(changed.readyAt).toBeNull();

    repo.updateApplicant(applicant.id, { routing: "human_review" });
    const wrongQueue = buildOnboardingChecklist(repo, orgId);
    expect(wrongQueue.steps.find((step) => step.key === "sample_submission")?.complete).toBe(false);
    expect(wrongQueue.sample?.actualQueue).toBe("human_review");
    repo.db.close();
  });

  it("serves the admin checklist and persists explicit template and web-form actions", async () => {
    process.env.BILLING_ENFORCEMENT = "off";
    const repo = freshRepo({ name: "Onboarding route tenant" });
    const orgId = namedOrganization(repo, "Onboarding route tenant");
    repo.createStaff("saas-admin", "SaaS Admin", hashPassword("safe-pass-123"), "admin", false, orgId);
    const session = await boot(repo);
    const health = await fetch(`${session.base}/healthz`);
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ ok: true, database: "ok" });
    const page = await (await fetch(`${session.base}/onboarding`, { headers: { cookie: session.cookie } })).text();
    expect(page).toContain("Getting started");
    expect(page).toContain("Run a test submission");
    expect(page).toContain("Complete all seven steps");

    const post = async (pathname: string, data: Record<string, string>) => {
      const form = new URLSearchParams({ _csrf: session.csrf, ...data });
      return fetch(`${session.base}${pathname}`, {
        method: "POST",
        headers: { cookie: session.cookie, "content-type": "application/x-www-form-urlencoded" },
        body: form,
        redirect: "manual",
      });
    };
    expect((await post("/onboarding/web-form", { enabled: "1" })).status).toBe(303);
    expect((await post("/onboarding/templates-reviewed", {})).status).toBe(303);
    const progress = repo.db.prepare("SELECT web_form_enabled, templates_reviewed_at, templates_reviewed_hash FROM onboarding_progress WHERE organization_id=?")
      .get(orgId) as { web_form_enabled: number; templates_reviewed_at: string; templates_reviewed_hash: string };
    expect(progress.web_form_enabled).toBe(1);
    expect(progress.templates_reviewed_at).toBeTruthy();
    expect(progress.templates_reviewed_hash).toMatch(/^[a-f0-9]{64}$/);
    repo.db.close();
  });
});

describe("encrypted backup format and operator readiness", () => {
  it("restores an authenticated SQLite backup through the CLI before activating it", async () => {
    const dir = tempDir();
    const source = path.join(dir, "source.sqlite");
    const encrypted = path.join(dir, "snapshot.sqlite.enc");
    const target = path.join(dir, "live.sqlite");
    const key = Buffer.alloc(32, 41);
    const sourceDb = new Database(source);
    sourceDb.exec("CREATE TABLE restore_probe (value TEXT NOT NULL)");
    sourceDb.prepare("INSERT INTO restore_probe(value) VALUES (?)").run("verified snapshot");
    sourceDb.close();

    const manifest = await encryptBackupFile(source, encrypted, key);
    fs.writeFileSync(`${encrypted}.manifest.json`, JSON.stringify(manifest));
    execFileSync(process.execPath, [path.resolve("node_modules/tsx/dist/cli.mjs"), "src/cli/restore.ts", encrypted], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        DB_PATH: target,
        BACKUP_ENCRYPTION_KEY: key.toString("base64"),
        NODE_ENV: "test",
      },
      stdio: "pipe",
    });

    const restored = new Database(target, { readonly: true, fileMustExist: true });
    try {
      expect(restored.prepare("SELECT value FROM restore_probe").get()).toEqual({ value: "verified snapshot" });
      expect(restored.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    } finally { restored.close(); }
  });

  it("round-trips a backup with AES-GCM and rejects a modified ciphertext", async () => {
    const dir = tempDir();
    const source = path.join(dir, "source.sqlite");
    const encrypted = path.join(dir, "snapshot.sqlite.enc");
    const restored = path.join(dir, "restored.sqlite");
    const damaged = path.join(dir, "damaged.sqlite");
    const key = Buffer.alloc(32, 17);
    fs.writeFileSync(source, Buffer.from("sqlite snapshot bytes\0with binary"));
    const manifest = await encryptBackupFile(source, encrypted, key);
    await decryptBackupFile(encrypted, restored, manifest, key);
    expect(fs.readFileSync(restored)).toEqual(fs.readFileSync(source));
    expect(manifest.algorithm).toBe("aes-256-gcm");
    expect(() => parseBackupEncryptionKey("not-a-key")).toThrow(/32 bytes|canonical base64/);

    const ciphertext = fs.readFileSync(encrypted);
    ciphertext[0] ^= 0xff;
    fs.writeFileSync(encrypted, ciphertext);
    await expect(decryptBackupFile(encrypted, damaged, manifest, key)).rejects.toThrow();
    expect(fs.existsSync(damaged)).toBe(false);
  });

  it("reports private readiness checks without exposing environment secrets", () => {
    const repo = freshRepo({ name: "Readiness tenant" });
    const orgId = namedOrganization(repo, "Readiness tenant");
    chooseWebForm(repo.db, orgId, true);
    const report = evaluateReadiness({
      db: repo.db,
      env: {
        NODE_ENV: "test",
        BILLING_ENFORCEMENT: "off",
        PUBLIC_APP_URL: "https://app.example.test",
        BILLING_ENCRYPTION_KEY: Buffer.alloc(32, 21).toString("base64"),
        PAYSTACK_SECRET_KEY: "never-print-this-secret",
      },
      backupDir: path.join(tempDir(), "missing-backups"),
    });
    const output = formatReadinessReport(report);
    expect(report.exitCode).toBe(0);
    expect(report.checks.find((check) => check.name === "database_writable")?.status).toBe("PASS");
    expect(report.checks.find((check) => check.name === "mailbox_sync")?.status).toBe("PASS");
    expect(output).not.toContain("never-print-this-secret");

    const enforced = evaluateReadiness({
      db: repo.db,
      env: { NODE_ENV: "production", BILLING_ENFORCEMENT: "enforce", PUBLIC_APP_URL: "http://bad.example.test" },
      backupDir: path.join(tempDir(), "missing-backups"),
    });
    expect(enforced.exitCode).toBe(1);
    expect(enforced.checks.some((check) => check.status === "FAIL")).toBe(true);
    repo.db.close();
  });
});

describe("tenant mailbox readiness", () => {
  const now = new Date("2026-12-11T12:00:00.000Z");
  const env = { NODE_ENV: "test", BILLING_ENFORCEMENT: "off", GOOGLE_CLIENT_SECRET: "test-oauth-client-secret" };

  function connect(repo: Repo, organizationId: number, address: string): void {
    repo.saveMailConnection(organizationId, { address, clientId: `client-${organizationId}`, refreshToken: `refresh-${organizationId}` });
  }

  function mailboxStatus(repo: Repo, orgId: number, environment: NodeJS.ProcessEnv = env) {
    return evaluateReadiness({ db: repo.db, env: environment, now, backupDir: path.join(tempDir(), "missing") })
      .checks.find((check) => check.name === `mailbox_sync_org_${orgId}`)!;
  }

  it("evaluates every tenant's own health; a stale mailbox cannot be hidden by another tenant or legacy global settings", () => {
    const repo = freshRepo({ name: "Health A" });
    const orgA = namedOrganization(repo, "Health A");
    const orgB = repo.createOrganization({ name: "Health B" }).id;
    connect(repo, orgA, "a@health.test");
    connect(repo, orgB, "b@health.test");
    repo.recordMailSync(orgA, repo.getMailConnection(orgA)!.generation, { at: "2026-12-11T11:58:00.000Z", clearError: true });
    repo.recordMailSync(orgB, repo.getMailConnection(orgB)!.generation, { at: "2026-12-11T11:30:00.000Z", clearError: true });
    repo.setSetting("gmail_last_sync_at", "2026-12-11T12:00:00.000Z");
    repo.setSetting("gmail_last_error", "legacy-global-error-must-not-be-read");

    expect(mailboxStatus(repo, orgA).status).toBe("PASS");
    expect(mailboxStatus(repo, orgB).status).toBe("WARN");
    // Reverse the health assignment: A stale / B healthy must also remain visible.
    repo.recordMailSync(orgA, repo.getMailConnection(orgA)!.generation, { at: "2026-12-11T11:30:00.000Z", clearError: true });
    repo.recordMailSync(orgB, repo.getMailConnection(orgB)!.generation, { at: "2026-12-11T11:58:00.000Z", clearError: true });
    expect(mailboxStatus(repo, orgA).status).toBe("WARN");
    expect(mailboxStatus(repo, orgB).status).toBe("PASS");
    const report = evaluateReadiness({ db: repo.db, env, now, backupDir: path.join(tempDir(), "missing") });
    expect(report.checks.find((check) => check.name === "mailbox_sync")?.status).toBe("WARN");
    expect(formatReadinessReport(report)).not.toContain("legacy-global-error-must-not-be-read");
    repo.db.close();
  });

  it("reports a recorded error despite a recent attempt and preserves last-success separately", () => {
    const repo = freshRepo({ name: "Error tenant" });
    const orgId = namedOrganization(repo, "Error tenant");
    const healthyOrgId = repo.createOrganization({ name: "Healthy sibling" }).id;
    connect(repo, orgId, "error@health.test");
    connect(repo, healthyOrgId, "healthy@health.test");
    const generation = repo.getMailConnection(orgId)!.generation;
    repo.recordMailSync(healthyOrgId, repo.getMailConnection(healthyOrgId)!.generation, { at: "2026-12-11T11:59:00.000Z", clearError: true });
    repo.recordMailSync(orgId, generation, { at: "2026-12-11T11:55:00.000Z", clearError: true });
    repo.recordMailSync(orgId, generation, { at: "2026-12-11T11:59:00.000Z", error: "invalid_grant secret-value-should-not-print" });
    const row = repo.getMailConnection(orgId)!;
    expect(row.last_sync_success_at).toBe("2026-12-11T11:55:00.000Z");
    expect(row.last_sync_attempt_at).toBe("2026-12-11T11:59:00.000Z");
    const result = mailboxStatus(repo, orgId);
    expect(result.status).toBe("WARN");
    expect(result.detail).toContain("authorization may be expired or revoked");
    expect(result.detail).not.toContain("secret-value-should-not-print");
    expect(mailboxStatus(repo, healthyOrgId).status).toBe("PASS");
    repo.db.close();
  });

  it("marks absent/future evidence unknown and distinguishes API intake, disabled and suspended workspaces", () => {
    const repo = freshRepo({ name: "No timestamp" });
    const orgA = namedOrganization(repo, "No timestamp");
    const orgB = repo.createOrganization({ name: "Web intake" }).id;
    const orgC = repo.createOrganization({ name: "Paused" }).id;
    const orgD = repo.createOrganization({ name: "Suspended" }).id;
    const orgE = repo.createOrganization({ name: "No sync evidence" }).id;
    connect(repo, orgA, "none@health.test");
    connect(repo, orgC, "paused@health.test");
    connect(repo, orgD, "suspended@health.test");
    connect(repo, orgE, "unknown@health.test");
    chooseWebForm(repo.db, orgB, true);
    repo.saveMailConnection(orgC, { disabled: "1" });
    repo.db.prepare("UPDATE organizations SET suspended_at=? WHERE id=?").run("2026-12-01T00:00:00.000Z", orgD);
    const futureGeneration = repo.getMailConnection(orgA)!.generation;
    repo.recordMailSync(orgA, futureGeneration, { at: "2026-12-12T12:00:00.000Z", clearError: true });

    expect(mailboxStatus(repo, orgA).status).toBe("WARN");
    expect(mailboxStatus(repo, orgA).detail).toContain("invalid/future timestamp");
    expect(mailboxStatus(repo, orgE).detail).toContain("not recorded");
    expect(mailboxStatus(repo, orgB).status).toBe("PASS");
    expect(mailboxStatus(repo, orgC).detail).toContain("explicitly paused/disabled");
    expect(mailboxStatus(repo, orgD).detail).toContain("is suspended");
    repo.db.close();
  });

  it("keeps a broken mailbox visible when another organization uses only API/web-form intake", () => {
    const repo = freshRepo({ name: "API-only A" });
    const orgA = namedOrganization(repo, "API-only A");
    const orgB = repo.createOrganization({ name: "Mailbox B" }).id;
    chooseWebForm(repo.db, orgA, true);
    connect(repo, orgB, "b@health.test");
    repo.recordMailSync(orgB, repo.getMailConnection(orgB)!.generation, { at: "2026-12-11T11:59:00.000Z", error: "insufficient scope" });

    expect(mailboxStatus(repo, orgA).status).toBe("PASS");
    expect(mailboxStatus(repo, orgB).detail).toContain("missing required scopes");
    const report = evaluateReadiness({ db: repo.db, env, now, backupDir: path.join(tempDir(), "missing") });
    expect(report.checks.find((check) => check.name === "mailbox_sync")?.status).toBe("WARN");
    repo.db.close();
  });

  it("does not treat environment-only legacy credentials as a tenant connection", () => {
    const repo = freshRepo({ name: "Environment-only" });
    const orgId = namedOrganization(repo, "Environment-only");
    const report = evaluateReadiness({
      db: repo.db,
      env: { ...env, GMAIL_ADDRESS: "legacy@example.test", GMAIL_OAUTH_CLIENT_ID: "client", GMAIL_OAUTH_REFRESH_TOKEN: "refresh" },
      now,
      backupDir: path.join(tempDir(), "missing"),
    });
    expect(mailboxStatus(repo, orgId, { ...env, GMAIL_ADDRESS: "legacy@example.test" }).status).toBe("WARN");
    expect(report.checks.find((check) => check.name === "mailbox_environment_config")?.status).toBe("WARN");
    repo.db.close();
  });
});

describe("data preservation", () => {
  it("archives original inbound bytes before retention removes a completed case", () => {
    const repo = freshRepo({ name: "Retention tenant" });
    const orgId = namedOrganization(repo, "Retention tenant");
    const applicant = repo.createCase({ emailAddress: "archive@example.test", threadId: "archive-thread", organizationId: orgId });
    const bytes = Buffer.from("original inbound document");
    storeInboundAttachments({ db: repo.db, organizationId: orgId, messageId: "archive-message", attachments: oneAttachment("archive.pdf", bytes.toString()), receivedAt: new Date().toISOString() });
    associateInboundAttachments(repo.db, orgId, "archive-message", applicant.id);
    const sha = (repo.db.prepare("SELECT sha256 FROM inbound_attachments WHERE organization_id=? AND message_id='archive-message'")
      .get(orgId) as { sha256: string }).sha256;
    const cachedVision = { document_type: "unknown" as const, text: "extracted personal content", fields: {}, confidence: "medium" as const };
    repo.visionCacheSet(sha, cachedVision, orgId);
    repo.db.prepare("UPDATE applicants SET lifecycle='completed', updated_at='2000-01-01T00:00:00.000Z' WHERE id=?").run(applicant.id);
    let archived: Record<string, unknown> | undefined;
    const reference = repo.archiveAndDeleteDueApplicant(applicant.id, "2026-01-01T00:00:00.000Z", 730, (record) => { archived = record; });
    expect(reference).toBe(applicant.ref_number);
    expect((archived?.inbound_attachments as Array<{ content_base64: string }>)[0].content_base64).toBe(bytes.toString("base64"));
    expect((repo.db.prepare("SELECT COUNT(*) AS n FROM inbound_attachments WHERE applicant_id=?").get(applicant.id) as { n: number }).n).toBe(0);
    expect(repo.visionCacheGet(sha, orgId)).toBeNull();
    repo.db.close();
  });

  it("archives aged applicant-less Mail by message time without deleting retry metadata", () => {
    const repo = freshRepo({ name: "Parked Mail retention tenant" });
    const orgId = namedOrganization(repo, "Parked Mail retention tenant");
    const oldAt = "2020-01-02T03:04:05.000Z";
    const oldId = repo.insertEmail({
      applicant_id: null, organization_id: orgId, message_id: "parked-old", thread_id: "parked-thread",
      direction: "in", from_addr: "old-sender@example.test", to_addr: "intake@example.test",
      subject: "Old parked subject", body: "Old parked message body", category: "other", auto: 0,
      at: oldAt, attachments: ["invoice.pdf"],
    });
    const recentId = repo.insertEmail({
      applicant_id: null, organization_id: orgId, message_id: "parked-recent", thread_id: "recent-thread",
      direction: "in", from_addr: "recent@example.test", to_addr: "intake@example.test",
      subject: "Recent parked subject", body: "Recent body", category: "other", auto: 0,
      at: new Date().toISOString(),
    });
    repo.recordDeadLetter({ organizationId: orgId, demo: 0, message_id: "parked-old", subject: "retry subject", from_addr: "old-sender@example.test", error: "temporary retry" });
    expect(repo.claimProcessed("parked-old", "parked-thread", orgId)).toBe(true);
    const deadLetterBefore = repo.db.prepare("SELECT * FROM dead_letters WHERE message_id='parked-old'").get();
    const cutoff = "2026-01-01T00:00:00.000Z";
    expect(repo.dueUnlinkedEmails(orgId, cutoff).map((email) => email.id)).toContain(oldId);
    expect(repo.dueUnlinkedEmails(orgId, cutoff).map((email) => email.id)).not.toContain(recentId);

    expect(() => repo.archiveAndDeleteDueUnlinkedEmail(oldId, orgId, cutoff, 730, () => {
      throw new Error("simulated archive disk failure");
    })).toThrow("simulated archive disk failure");
    expect(repo.db.prepare("SELECT body FROM emails WHERE id=?").get(oldId)).toEqual({ body: "Old parked message body" });

    let archive: RetentionEmailArchiveRecord | undefined;
    expect(repo.archiveAndDeleteDueUnlinkedEmail(oldId, orgId, cutoff, 730, (record) => { archive = record; })).toBe(oldId);
    expect(archive?.archive_type).toBe("unlinked_email");
    expect(archive?.retention_days).toBe(730);
    expect((archive?.email as { body: string }).body).toBe("Old parked message body");
    expect((archive?.email as { attachments: string }).attachments).toBe('["invoice.pdf"]');
    expect(repo.db.prepare("SELECT id FROM emails WHERE id=?").get(oldId)).toBeUndefined();
    expect(repo.db.prepare("SELECT id FROM emails WHERE id=?").get(recentId)).toEqual({ id: recentId });
    expect(repo.db.prepare("SELECT * FROM dead_letters WHERE message_id='parked-old'").get()).toEqual(deadLetterBefore);
    expect(repo.isProcessed("parked-old", orgId)).toBe(true);
    repo.db.close();
  });

  it("keeps the billing recovery export available after product access expires and excludes secrets", async () => {
    process.env.BILLING_ENFORCEMENT = "enforce";
    const repo = freshRepo({ name: "Export tenant" });
    const orgId = namedOrganization(repo, "Export tenant");
    repo.createStaff("saas-admin", "SaaS Admin", hashPassword("safe-pass-123"), "admin", false, orgId);
    repo.createStaff("saas-demo-admin", "SaaS Demo Admin", hashPassword("safe-pass-123"), "admin", true, orgId);
    const applicant = repo.createCase({ emailAddress: "export@example.test", threadId: "export-thread", organizationId: orgId, fullName: "Export Person" });
    const foreignOrgId = repo.createOrganization({ name: "Export other tenant" }).id;
    const foreignApplicant = repo.createCase({ emailAddress: "foreign@example.test", threadId: "foreign-thread", organizationId: foreignOrgId, fullName: "Foreign Person" });
    repo.createStaff("foreign-export-user", "Foreign Export User", hashPassword("safe-pass-123"), "user", false, foreignOrgId);
    const demoApplicant = repo.createCase({ emailAddress: "demo-export@example.test", threadId: "demo-export-thread", organizationId: orgId, fullName: "Demo Only Person" });
    repo.db.prepare("UPDATE applicants SET demo=1 WHERE id=?").run(demoApplicant.id);
    const demoBytes = Buffer.from("demo original file");
    const fileBytes = Buffer.from("private original file");
    const unassignedBytes = Buffer.from("unassigned inbound bytes");
    storeInboundAttachments({ db: repo.db, organizationId: orgId, messageId: "export-message", attachments: oneAttachment("private.pdf", fileBytes.toString()), receivedAt: new Date().toISOString() });
    associateInboundAttachments(repo.db, orgId, "export-message", applicant.id);
    storeInboundAttachments({ db: repo.db, organizationId: orgId, messageId: "export-unassigned-message", attachments: oneAttachment("unassigned-live.pdf", unassignedBytes.toString()), receivedAt: new Date().toISOString() });
    repo.insertEmail({
      applicant_id: demoApplicant.id, message_id: "demo-only-email", thread_id: "demo-export-thread", direction: "in",
      from_addr: "demo-export@example.test", to_addr: "", subject: "DEMO-ONLY-SUBJECT", body: "DEMO-ONLY-BODY",
      category: "application", auto: 0, at: new Date().toISOString(),
    });
    storeInboundAttachments({ db: repo.db, organizationId: orgId, messageId: "demo-export-message", attachments: oneAttachment("demo-only.pdf", demoBytes.toString()), receivedAt: new Date().toISOString() });
    associateInboundAttachments(repo.db, orgId, "demo-export-message", demoApplicant.id);
    storeInboundAttachments({ db: repo.db, organizationId: foreignOrgId, messageId: "foreign-message", attachments: oneAttachment("foreign-private.pdf", "other tenant bytes"), receivedAt: new Date().toISOString() });
    associateInboundAttachments(repo.db, foreignOrgId, "foreign-message", foreignApplicant.id);
    repo.logWebhookDelivery({
      organizationId: orgId, outcome: "accepted", statusCode: 200, externalId: "tenant-webhook-id", senderEmail: "export@example.test",
      applicantId: applicant.id, metadata: { source: "TENANT-WEBHOOK-METADATA" },
    });
    repo.logWebhookDelivery({
      organizationId: orgId, outcome: "accepted", statusCode: 200, externalId: "demo-webhook-id", senderEmail: "demo-export@example.test",
      applicantId: demoApplicant.id, metadata: { source: "DEMO-ONLY-WEBHOOK-METADATA" },
    });
    repo.logWebhookDelivery({
      organizationId: foreignOrgId, outcome: "accepted", statusCode: 200, externalId: "foreign-webhook-id", senderEmail: "foreign@example.test",
      applicantId: foreignApplicant.id, metadata: { source: "FOREIGN-WEBHOOK-METADATA" },
    });
    repo.logWebhookDelivery({
      organizationId: orgId, outcome: "rejected", statusCode: 400, externalId: "unassigned-webhook-id",
      metadata: { source: "UNASSIGNED-WEBHOOK-METADATA" },
    });
    const tenantStaffId = (repo.db.prepare("SELECT id FROM staff_users WHERE username='saas-admin'").get() as { id: number }).id;
    const demoStaffId = (repo.db.prepare("SELECT id FROM staff_users WHERE username='saas-demo-admin'").get() as { id: number }).id;
    const foreignStaffId = (repo.db.prepare("SELECT id FROM staff_users WHERE username='foreign-export-user'").get() as { id: number }).id;
    repo.notify("case_update", "TENANT-CASE-NOTIFICATION", applicant.id);
    repo.notify("staff_update", "TENANT-STAFF-NOTIFICATION", null, tenantStaffId);
    repo.notify("case_update", "DEMO-CASE-NOTIFICATION", demoApplicant.id);
    repo.notify("staff_update", "DEMO-STAFF-NOTIFICATION", null, demoStaffId);
    repo.notify("case_update", "FOREIGN-CASE-TO-TENANT-STAFF", foreignApplicant.id, tenantStaffId);
    repo.notify("case_update", "TENANT-CASE-TO-FOREIGN-STAFF", applicant.id, foreignStaffId);
    repo.notify("system", "UNATTRIBUTED-CROSS-TENANT-PRIVATE", null);
    repo.notify("system", "TENANT-WORKSPACE-NOTIFICATION", null, null, orgId, 0);
    repo.notify("system", "DEMO-WORKSPACE-NOTIFICATION", null, null, orgId, 1);
    const liveStaff = repo.getStaff(tenantStaffId)!;
    const demoStaff = repo.getStaff(demoStaffId)!;
    const liveNotifications = repo.notificationsFor(tenantStaffId, 50, 0, repo.caseScopeFor(liveStaff)).map((row) => row.message);
    const demoNotifications = repo.notificationsFor(demoStaffId, 50, 1, repo.caseScopeFor(demoStaff)).map((row) => row.message);
    expect(liveNotifications).toEqual(expect.arrayContaining(["TENANT-CASE-NOTIFICATION", "TENANT-STAFF-NOTIFICATION", "TENANT-WORKSPACE-NOTIFICATION"]));
    expect(liveNotifications).not.toContain("UNATTRIBUTED-CROSS-TENANT-PRIVATE");
    expect(liveNotifications).not.toContain("DEMO-CASE-NOTIFICATION");
    expect(liveNotifications).not.toContain("FOREIGN-CASE-TO-TENANT-STAFF");
    expect(liveNotifications).not.toContain("TENANT-CASE-TO-FOREIGN-STAFF");
    expect(demoNotifications).toEqual(expect.arrayContaining(["DEMO-CASE-NOTIFICATION", "DEMO-STAFF-NOTIFICATION", "DEMO-WORKSPACE-NOTIFICATION"]));
    expect(demoNotifications).not.toContain("TENANT-CASE-NOTIFICATION");
    expect(repo.unreadCount(tenantStaffId, 0, repo.caseScopeFor(liveStaff))).toBe(3);
    expect(repo.unreadCount(demoStaffId, 1, repo.caseScopeFor(demoStaff))).toBe(3);
    const liveDeadLetter = repo.parkDeadLetter({ organizationId: orgId, message_id: "live-dead-letter", subject: "LIVE-PARKED-MAIL", from_addr: "live@example.test", error: "live issue", demo: 0 });
    const demoDeadLetter = repo.parkDeadLetter({ organizationId: orgId, message_id: "demo-dead-letter", subject: "DEMO-PARKED-MAIL", from_addr: "demo@example.test", error: "demo issue", demo: 1 });
    const foreignDeadLetter = repo.parkDeadLetter({ organizationId: foreignOrgId, message_id: "foreign-dead-letter", subject: "FOREIGN-PARKED-MAIL", from_addr: "foreign@example.test", error: "foreign issue", demo: 0 });
    expect(repo.listDeadLetters(true, orgId, 0).map((row) => row.id)).toEqual([liveDeadLetter.id]);
    expect(repo.listDeadLetters(true, orgId, 1).map((row) => row.id)).toEqual([demoDeadLetter.id]);
    expect(repo.getDeadLetter(foreignDeadLetter.id, orgId, 0)).toBeUndefined();
    recordMailboxConnection(repo.db, orgId, "export-mailbox@example.test");
    recordAiUsageCall(repo.db, { organizationId: orgId, purpose: "export-test", model: "test-model", inputBytes: 12 });
    repo.createStaff("export-user", "Export User", hashPassword("safe-pass-123"), "user", false, orgId);
    repo.setSecret("gmail_refresh_token", "provider-secret-must-not-export", orgId);
    repo.setSecret("webhook_ingest_key", "webhook-secret-must-not-export", orgId);
    const session = await boot(repo);
    const billingPage = await (await fetch(`${session.base}/billing`, { headers: { cookie: session.cookie } })).text();
    expect(billingPage).toContain("Plan usage");
    expect(billingPage).toContain("stored inbound attachments");
    const response = await fetch(`${session.base}/export/workspace.json`, { headers: { cookie: session.cookie }, redirect: "manual" });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    const payload = await response.json() as {
      applicants: Array<{ id: number; full_name: string }>;
      emails: Array<{ applicant_id: number | null; subject: string; body: string }>;
      notifications: Array<{ message: string }>;
      webhook_deliveries: Array<{ applicant_id: number | null; external_id: string; metadata: string }>;
      original_attachments: Array<{ content_base64: string; filename: string }>;
      usage: { used: { storageBytes: number; monthlyAiCalls: number } };
      mailbox_connections: Array<{ mailbox_address: string; active: number }>;
      ai_usage_events: Array<{ purpose: string; model: string }>;
    };
    expect(payload.applicants.some((row) => row.id === applicant.id && row.full_name === "Export Person")).toBe(true);
    expect(payload.applicants.some((row) => row.id === foreignApplicant.id || row.id === demoApplicant.id)).toBe(false);
    expect(payload.emails.some((row) => row.applicant_id === demoApplicant.id || row.subject === "DEMO-ONLY-SUBJECT" || row.body === "DEMO-ONLY-BODY")).toBe(false);
    expect(payload.notifications.map((row) => row.message)).toEqual(expect.arrayContaining(["TENANT-CASE-NOTIFICATION", "TENANT-STAFF-NOTIFICATION", "TENANT-WORKSPACE-NOTIFICATION"]));
    expect(payload.notifications.map((row) => row.message)).not.toEqual(expect.arrayContaining(["FOREIGN-CASE-TO-TENANT-STAFF", "TENANT-CASE-TO-FOREIGN-STAFF"]));
    const webhookMetadata = payload.webhook_deliveries.map((row) => row.metadata);
    expect(webhookMetadata).toContain(JSON.stringify({ source: "TENANT-WEBHOOK-METADATA" }));
    expect(webhookMetadata).toContain(JSON.stringify({ source: "UNASSIGNED-WEBHOOK-METADATA" }));
    expect(webhookMetadata).not.toContain(JSON.stringify({ source: "DEMO-ONLY-WEBHOOK-METADATA" }));
    expect(webhookMetadata).not.toContain(JSON.stringify({ source: "FOREIGN-WEBHOOK-METADATA" }));
    expect(payload.original_attachments).toHaveLength(2);
    const exportedAttachments = Object.fromEntries(payload.original_attachments.map((row) => [row.filename, Buffer.from(row.content_base64, "base64")]));
    expect(exportedAttachments["private.pdf"]).toEqual(fileBytes);
    expect(exportedAttachments["unassigned-live.pdf"]).toEqual(unassignedBytes);
    expect(payload.usage.used.storageBytes).toBe(fileBytes.byteLength + unassignedBytes.byteLength);
    expect(payload.usage.used.monthlyAiCalls).toBe(1);
    expect(payload.mailbox_connections).toEqual([expect.objectContaining({ mailbox_address: "export-mailbox@example.test", active: 1 })]);
    expect(payload.ai_usage_events).toEqual([expect.objectContaining({ purpose: "export-test", model: "test-model" })]);
    const serialized = JSON.stringify(payload);
    expect(serialized).not.toContain("foreign@example.test");
    expect(serialized).not.toContain("foreign-private.pdf");
    expect(serialized).not.toContain("DEMO-ONLY-SUBJECT");
    expect(serialized).not.toContain("demo-only.pdf");
    expect(serialized).not.toContain("DEMO-ONLY-WEBHOOK-METADATA");
    expect(serialized).not.toContain("FOREIGN-WEBHOOK-METADATA");
    expect(serialized).not.toContain("FOREIGN-CASE-TO-TENANT-STAFF");
    expect(serialized).not.toContain("TENANT-CASE-TO-FOREIGN-STAFF");
    expect(serialized).not.toContain("UNATTRIBUTED-CROSS-TENANT-PRIVATE");
    expect(serialized).not.toContain("provider-secret-must-not-export");
    expect(serialized).not.toContain("webhook-secret-must-not-export");
    expect(serialized).not.toContain("scrypt:");

    const demoLogin = await webLogin(session.base, "saas-demo-admin", "safe-pass-123");
    expect(demoLogin.status).toBe(302);
    const demoResponse = await fetch(`${session.base}/export/workspace.json`, { headers: { cookie: demoLogin.cookie }, redirect: "manual" });
    expect(demoResponse.status).toBe(200);
    const demoPayload = await demoResponse.json() as typeof payload;
    expect(demoPayload.applicants.map((row) => row.id)).toEqual([demoApplicant.id]);
    expect(demoPayload.emails.map((row) => row.subject)).toContain("DEMO-ONLY-SUBJECT");
    expect(demoPayload.original_attachments.map((row) => row.filename)).toEqual(["demo-only.pdf"]);
    expect(demoPayload.notifications.map((row) => row.message)).toEqual(expect.arrayContaining(["DEMO-CASE-NOTIFICATION", "DEMO-STAFF-NOTIFICATION", "DEMO-WORKSPACE-NOTIFICATION"]));
    expect(demoPayload.notifications.map((row) => row.message)).not.toContain("TENANT-CASE-NOTIFICATION");
    expect(demoPayload.webhook_deliveries.map((row) => row.metadata)).toEqual([JSON.stringify({ source: "DEMO-ONLY-WEBHOOK-METADATA" })]);
    expect(JSON.stringify(demoPayload)).not.toContain("TENANT-WEBHOOK-METADATA");
    expect(JSON.stringify(demoPayload)).not.toContain("UNASSIGNED-WEBHOOK-METADATA");
    repo.markNotificationsRead(tenantStaffId);
    expect(repo.unreadCount(tenantStaffId, 0, repo.caseScopeFor(liveStaff))).toBe(0);
    expect(repo.unreadCount(demoStaffId, 1, repo.caseScopeFor(demoStaff))).toBe(3);

    const ordinaryUser = await webLogin(session.base, "export-user", "safe-pass-123");
    const denied = await fetch(`${session.base}/export/workspace.json`, { headers: { cookie: ordinaryUser.cookie }, redirect: "manual" });
    expect(denied.status).toBe(403);
    repo.db.close();
  });
});
