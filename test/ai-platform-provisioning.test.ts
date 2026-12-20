/**
 * P1/P2/P3/P5 — AI provisioning hardening.
 *
 * Synthetic only: no live provider, no real key, no payment. Covers fail-closed
 * AI credential storage, unified platform-secret ownership (including a
 * primary organization that is not id 1), the operator pilot-grant CLI
 * service, and the platform AI pause control with tenant denial.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Server } from "node:http";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { openDb } from "../src/db/db";
import { Repo } from "../src/db/repo";
import { seedDefaults } from "../src/db/seed";
import { resolveGeminiCredentials, resolveGroqCredentials, MockSender, MockVisionAdapter } from "../src/pipeline/adapters";
import { makeHeuristicWatcher } from "../src/watcher";
import { createApp } from "../src/web/server";
import { grantPilotCredits } from "../src/billing/credit-maintenance";
import { AiCreditLedger } from "../src/ai/credits";
import { createAiRuntime, loadAiDeploymentConfig, parseAiDeploymentConfig } from "../src/ai/policy";
import { authorizedAiSystemContext } from "../src/ai/gateway";
import { testDeploymentJson, testTask, testRuntime } from "./agent1-helpers";
import { freshRepo, webLogin } from "./helpers";
import { hashPassword } from "../src/util/password";

const KEY = Buffer.alloc(32, 7).toString("base64");

function rawSecret(repo: Repo, key: string, organizationId: number): string | undefined {
  const row = repo.db.prepare("SELECT value FROM secrets WHERE organization_id=? AND key=?").get(organizationId, key) as { value: string } | undefined;
  return row?.value;
}

describe("P1: AI credentials fail closed without working secret encryption", () => {
  let repo: Repo;
  let orgId: number;
  beforeEach(() => {
    repo = freshRepo();
    orgId = repo.onlyOrganizationId()!;
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    repo.db.close();
  });

  it("refuses to save a platform AI key without SECRETS_ENCRYPTION_KEY and preserves unrelated rows", () => {
    repo.db.prepare("INSERT INTO secrets(organization_id,key,value) VALUES(?,?,?)").run(orgId, "gmail_client_secret", "legacy-unrelated-value");
    vi.stubEnv("SECRETS_ENCRYPTION_KEY", "");
    expect(() => repo.setSecret("gemini_api_key", "synthetic-key", orgId)).toThrow(/Refusing to save an installation AI credential/);
    expect(() => repo.setPlatformSecret("groq_api_key", "synthetic-key")).toThrow(/Refusing to save an installation AI credential/);
    expect(repo.hasSecret("gemini_api_key", orgId)).toBe(false);
    expect(rawSecret(repo, "gmail_client_secret", orgId)).toBe("legacy-unrelated-value");
    expect(repo.getSecret("gmail_client_secret", orgId)).toBe("legacy-unrelated-value");
  });

  it("saves AI keys only as versioned ciphertext and resolves them", () => {
    repo.setPlatformSecret("gemini_api_key", "synthetic-gemini-key");
    const raw = rawSecret(repo, "gemini_api_key", orgId)!;
    expect(raw.startsWith("v1.")).toBe(true);
    expect(raw).not.toContain("synthetic-gemini-key");
    expect(resolveGeminiCredentials(repo)).toEqual({ apiKey: "synthetic-gemini-key" });
    expect(repo.hasUsablePlatformSecret("gemini_api_key")).toBe(true);
  });

  it("never uses a legacy plaintext AI row", () => {
    repo.db.prepare("INSERT INTO secrets(organization_id,key,value) VALUES(?,?,?)").run(orgId, "groq_api_key", "legacy-plaintext-key");
    expect(repo.hasPlatformSecret("groq_api_key")).toBe(true);
    expect(repo.getPlatformSecret("groq_api_key")).toBe("");
    expect(repo.hasUsablePlatformSecret("groq_api_key")).toBe(false);
    expect(resolveGroqCredentials(repo)).toBeNull();
    vi.stubEnv("SECRETS_ENCRYPTION_KEY", "");
    expect(resolveGroqCredentials(repo)).toBeNull();
  });
});

describe("P5: platform-secret owner resolution follows the named primary organization", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("reads and writes only under the primary organization when it is not id 1", () => {
    const repo = freshRepo();
    const first = repo.onlyOrganizationId()!;
    const primary = repo.createOrganization({ name: "Platform Owner Tenant" }).id;
    const tenant = repo.createOrganization({ name: "Ordinary Tenant" }).id;
    repo.setSetting("primary_organization_id", String(primary));
    expect(repo.platformSecretOwnerOrganizationId()).toBe(primary);

    repo.setSecret("groq_api_key", "tenant-filed-key", tenant);
    repo.setPlatformSecret("groq_api_key", "primary-filed-key");
    expect(rawSecret(repo, "groq_api_key", primary)).toBeDefined();
    expect(resolveGroqCredentials(repo)).toEqual({ apiKey: "primary-filed-key" });

    repo.deletePlatformSecret("groq_api_key");
    // The tenant-filed decoy is never a fallback.
    expect(resolveGroqCredentials(repo)).toBeNull();
    expect(repo.getSecret("groq_api_key", tenant)).toBe("tenant-filed-key");
    expect(first).toBe(1);
    expect(primary).not.toBe(1);
    repo.db.close();
  });
});

describe("P2: controlled pilot credit grants", () => {
  const now = new Date("2026-12-20T00:00:00Z");
  let repo: Repo;
  let primaryOrg: number;
  let targetOrg: number;
  let operatorId: number;
  let tenantAdminId: number;

  beforeEach(() => {
    vi.stubEnv("AI_RUNTIME_POLICY_JSON", testDeploymentJson({ classify_intent: testTask() }));
    repo = freshRepo();
    primaryOrg = repo.onlyOrganizationId()!;
    targetOrg = repo.createOrganization({ name: "Pilot Workspace" }).id;
    operatorId = repo.createStaffAndReturn("operator", "Operator", "x", "admin", primaryOrg).id;
    repo.setPlatformAdmin(operatorId, true);
    tenantAdminId = repo.createStaffAndReturn("tenant-admin", "Tenant Admin", "x", "admin", targetOrg).id;
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    repo.db.close();
  });

  const ledger = () => new AiCreditLedger(repo.db, loadAiDeploymentConfig().creditPolicy);
  const grantInput = (overrides: Record<string, unknown> = {}) => ({
    organizationId: targetOrg,
    approvedByStaffId: operatorId,
    credits: 25,
    currency: "KES",
    reason: "Synthetic pilot acceptance grant",
    businessKey: "pilot-2026-001",
    expiresAt: "2027-01-20T00:00:00.000Z",
    ...overrides,
  });

  it("grants manual zero-payment credits idempotently with an audit trail", () => {
    const result = grantPilotCredits(repo.db, grantInput(), now);
    expect(result).toMatchObject({ applied: true, organizationId: targetOrg, credits: 25, currency: "KES", availableAfter: 25 });
    expect(result.businessKey).toBe("pilot-grant:pilot-2026-001");
    expect(ledger().balance(targetOrg, now)).toMatchObject({ available: 25, used: 0, includedGranted: 0, purchasedGranted: 0 });

    const row = repo.db.prepare(
      `SELECT entry_type, source_type, credits_delta, amount_minor, currency, actor_kind, actor_staff_id, provider_reference, memo_code
         FROM ai_credit_ledger WHERE organization_id=? AND business_key=?`,
    ).get(targetOrg, result.businessKey) as Record<string, unknown>;
    expect(row).toMatchObject({
      entry_type: "grant", source_type: "manual", credits_delta: 25, amount_minor: 0, currency: "KES",
      actor_kind: "staff", actor_staff_id: operatorId, provider_reference: null,
    });
    expect(String(row.memo_code)).toMatch(/^pilot_grant:/);

    const audits = repo.db.prepare("SELECT actor, event, detail FROM audit_log WHERE event='ai_pilot_credits_granted'").all() as Array<{ actor: string; detail: string }>;
    expect(audits).toHaveLength(1);
    expect(audits[0].actor).toBe("operator");
    expect(audits[0].detail).toContain("pilot-grant:pilot-2026-001");
    expect(audits[0].detail).toContain("Synthetic pilot acceptance grant");
    expect(audits[0].detail).toContain("no payment claimed");

    const replay = grantPilotCredits(repo.db, grantInput(), now);
    expect(replay.applied).toBe(false);
    expect(ledger().balance(targetOrg, now).available).toBe(25);
    expect(repo.db.prepare("SELECT COUNT(*) AS n FROM ai_credit_ledger WHERE organization_id=? AND business_key=?").get(targetOrg, result.businessKey)).toEqual({ n: 1 });
    expect(repo.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE event='ai_pilot_credits_granted'").get()).toEqual({ n: 1 });

    expect(() => grantPilotCredits(repo.db, grantInput({ credits: 26 }), now)).toThrow(/reused with different facts/);
    expect(ledger().balance(targetOrg, now).available).toBe(25);
  });

  it("refuses non-operators, wrong currency, payment claims and suspended workspaces", () => {
    expect(() => grantPilotCredits(repo.db, grantInput({ approvedByStaffId: tenantAdminId }), now)).toThrow(/platform administrator/);
    expect(() => grantPilotCredits(repo.db, grantInput({ organizationId: 9999 }), now)).toThrow(/not found|currency/);
    expect(() => grantPilotCredits(repo.db, grantInput({ currency: "USD" }), now)).toThrow(/currency/);
    expect(() => grantPilotCredits(repo.db, grantInput({ amountMinor: 500 }) as never, now)).toThrow(/payment facts/);
    expect(() => grantPilotCredits(repo.db, grantInput({ reason: "x" }), now)).toThrow(/reason/);
    repo.setOrganizationSuspended(targetOrg, "test suspension");
    expect(() => grantPilotCredits(repo.db, grantInput(), now)).toThrow(/suspended/);
    expect(ledger().balance(targetOrg, now).available).toBe(0);
    expect(repo.db.prepare("SELECT COUNT(*) AS n FROM ai_credit_ledger").get()).toEqual({ n: 0 });
  });

  it("credits alone never bypass provider-policy gates or an AI pause", async () => {
    grantPilotCredits(repo.db, grantInput(), now);
    const request = (organizationId: number) => ({
      context: authorizedAiSystemContext({ organizationId, actor: "system", source: "authorized_system_job", tenantResolved: true }),
      task: "classify_intent" as const,
      idempotencyKey: "pilot-policy-gate-check",
      input: { categories: ["other"], subject: "Synthetic", body: "Synthetic body", hasAttachments: false },
      validateOutput: (value: unknown) => value,
    });

    const noProvider = testRuntime(repo, { classify_intent: testTask() }, new Map());
    await expect(noProvider.gateway.run(request(targetOrg), now)).rejects.toThrow(/no trusted server adapter/);
    expect(noProvider.credits.balance(targetOrg, now).available).toBe(25);
    expect(noProvider.credits.balance(targetOrg, now).used).toBe(0);

    let calls = 0;
    const pausedRuntime = createAiRuntime({
      db: repo.db,
      config: parseAiDeploymentConfig(testDeploymentJson({ classify_intent: testTask() })),
      providers: new Map([["test-provider", async () => {
        calls += 1;
        return { output: { label: "other" }, usage: { inputTokens: 1, outputTokens: 1, actualCostMinor: 1, costCurrency: "KES" } };
      }]]),
      isWorkspacePaused: (organizationId) => repo.getOrganizationSetting(organizationId, "ai_paused", "0") === "1",
    });
    repo.setOrganizationSetting(targetOrg, "ai_paused", "1");
    const held = await pausedRuntime.gateway.run(request(targetOrg), now);
    expect(held).toMatchObject({ status: "held", reasonCode: "workspace_ai_paused" });
    expect(calls).toBe(0);
    expect(pausedRuntime.credits.balance(targetOrg, now)).toMatchObject({ available: 25, used: 0 });
  });
});

describe("P2 CLI: ai:credits grant", () => {
  it("applies a pilot grant from an explicit JSON file and replays as a no-op", async () => {
    const dir = mkdtempSync(join(tmpdir(), "aa-pilot-grant-"));
    const file = join(dir, "test.sqlite");
    const inputPath = join(dir, "grant.json");
    try {
      const repo = new Repo(openDb(file));
      repo.createOrganization({ name: "Platform Owner" });
      const target = repo.createOrganization({ name: "CLI Pilot Workspace" }).id;
      const operator = repo.createStaffAndReturn("cli-operator", "CLI Operator", "x", "admin", 1);
      repo.setPlatformAdmin(operator.id, true);
      repo.db.close();
      writeFileSync(inputPath, JSON.stringify({
        organizationId: target, approvedByStaffId: operator.id, credits: 7, currency: "KES",
        reason: "CLI synthetic pilot check", businessKey: "cli-pilot-1",
      }));

      const run = () => new Promise<{ code: number | null; stdout: string; stderr: string }>((resolveRun) => {
        const child = spawn(process.execPath, ["--import", "tsx", "src/cli/aiCredits.ts", "grant", inputPath, "--apply"], {
          cwd: resolve(__dirname, ".."),
          env: {
            ...process.env, DB_PATH: file, MODE: "mock", LOG_TO_FILE: "0",
            AI_RUNTIME_POLICY_JSON: testDeploymentJson({ classify_intent: testTask() }),
          },
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = ""; let stderr = "";
        child.stdout!.on("data", (d: Buffer) => { stdout += d.toString(); });
        child.stderr!.on("data", (d: Buffer) => { stderr += d.toString(); });
        child.once("error", (error) => resolveRun({ code: null, stdout, stderr: stderr + String(error) }));
        child.once("close", (code) => resolveRun({ code, stdout, stderr }));
      });

      const first = await run();
      expect(first.code, first.stderr).toBe(0);
      expect(JSON.parse(first.stdout)).toMatchObject({ applied: true, organizationId: target, credits: 7, availableAfter: 7 });
      const second = await run();
      expect(second.code, second.stderr).toBe(0);
      expect(JSON.parse(second.stdout)).toMatchObject({ applied: false, availableAfter: 7 });

      const check = new Repo(openDb(file));
      try {
        expect(check.db.prepare("SELECT COUNT(*) AS n FROM ai_credit_ledger WHERE organization_id=? AND source_type='manual' AND amount_minor=0").get(target)).toEqual({ n: 1 });
        expect(check.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE event='ai_pilot_credits_granted' AND actor='cli-operator'").get()).toEqual({ n: 1 });
      } finally { check.db.close(); }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("P1/P3/P5 over HTTP: platform authorization, credential refusal, AI pause", () => {
  let repo: Repo;
  let server: Server;
  let base: string;
  let operator: { cookie: string; csrf: string };
  let tenant: { cookie: string; csrf: string };
  let tenantOrgId: number;

  beforeAll(async () => {
    repo = new Repo(openDb(":memory:"));
    seedDefaults(repo);
    const home2 = repo.createOrganization({ name: "Northside Cooperative", refPrefix: "NSC" });
    const other2 = repo.createOrganization({ name: "Hillcrest Cooperative", refPrefix: "HLC" });
    tenantOrgId = other2.id;
    repo.createStaff("operator", "Installation Operator", hashPassword("operator-pass-1"), "admin", false, home2.id);
    repo.createStaff("tenantadmin", "Tenant Admin", hashPassword("tenant-pass-1"), "admin", false, other2.id);
    repo.setPlatformAdmin(repo.getStaffByUsername("operator")!.id, true);
    const app = createApp({ repo, ctx: { repo, adapters: { vision: new MockVisionAdapter(), watcher: makeHeuristicWatcher(), sender: new MockSender() } } });
    await new Promise<void>((resolveListen) => { server = app.listen(0, "127.0.0.1", () => resolveListen()); });
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const op = await webLogin(base, "operator", "operator-pass-1");
    const te = await webLogin(base, "tenantadmin", "tenant-pass-1");
    expect(op.status).toBe(302);
    expect(te.status).toBe(302);
    operator = { cookie: op.cookie, csrf: op.csrf };
    tenant = { cookie: te.cookie, csrf: te.csrf };
  });
  afterAll(() => server?.close());
  afterEach(() => vi.unstubAllEnvs());

  async function post(path: string, session: { cookie: string; csrf: string }, fields: Record<string, string>): Promise<Response> {
    return fetch(`${base}${path}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie: session.cookie },
      body: new URLSearchParams({ _csrf: session.csrf, ...fields }),
      redirect: "manual",
    });
  }

  it("denies a tenant admin on AI credential and pause routes without side effects", async () => {
    expect((await post("/platform/gemini", tenant, { gemini_api_key: "tenant-attempt-key" })).status).toBe(403);
    expect((await post("/settings/gemini", tenant, { gemini_api_key: "tenant-attempt-key" })).status).toBe(403);
    expect((await post("/platform/organizations/ai-pause", tenant, {
      organization_id: String(tenantOrgId), ai_paused: "1",
    })).status).toBe(403);
    expect(repo.hasPlatformSecret("gemini_api_key")).toBe(false);
    expect(repo.getOrganizationSetting(tenantOrgId, "ai_paused", "0")).toBe("0");
    expect(repo.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE event LIKE 'platform_%ai%' OR event LIKE '%gemini%'").get()).toEqual({ n: 0 });
  });

  it("refuses an AI credential save over HTTP when secret encryption is unavailable", async () => {
    vi.stubEnv("SECRETS_ENCRYPTION_KEY", KEY);
    const okSave = await post("/platform/gemini", operator, { gemini_api_key: "synthetic-http-key" });
    expect(okSave.status).toBe(302);
    expect(repo.hasUsablePlatformSecret("gemini_api_key")).toBe(true);
    repo.deletePlatformSecret("gemini_api_key");

    vi.stubEnv("SECRETS_ENCRYPTION_KEY", "");
    const refused = await post("/platform/gemini", operator, { gemini_api_key: "synthetic-http-key" });
    const body = await refused.text();
    expect(refused.status).toBe(400);
    expect(body).toContain("Credential not saved");
    expect(body).toContain("SECRETS_ENCRYPTION_KEY");
    expect(body).not.toContain("synthetic-http-key");
    expect(repo.hasPlatformSecret("gemini_api_key")).toBe(false);
  });

  it("pause and resume through the platform console are audited and reversible", async () => {
    const paused = await post("/platform/organizations/ai-pause", operator, {
      organization_id: String(tenantOrgId), ai_paused: "1",
    });
    expect(paused.status).toBe(302);
    expect(paused.headers.get("location")).toContain("#institutions");
    expect(repo.getOrganizationSetting(tenantOrgId, "ai_paused", "0")).toBe("1");

    const page = await (await fetch(`${base}/platform`, { headers: { cookie: operator.cookie } })).text();
    expect(page).toContain("AI paused");
    expect(page).toContain("Resume AI");

    const resumed = await post("/platform/organizations/ai-pause", operator, {
      organization_id: String(tenantOrgId), ai_paused: "0",
    });
    expect(resumed.status).toBe(302);
    expect(repo.getOrganizationSetting(tenantOrgId, "ai_paused", "0")).toBe("0");
    const events = repo.db.prepare(
      "SELECT event, actor, detail FROM audit_log WHERE event IN ('platform_organization_ai_paused','platform_organization_ai_resumed') ORDER BY id",
    ).all() as Array<{ event: string; actor: string; detail: string }>;
    expect(events.map((e) => e.event)).toEqual(["platform_organization_ai_paused", "platform_organization_ai_resumed"]);
    expect(events.every((e) => e.actor === "operator" && e.detail.includes(`#${tenantOrgId}`))).toBe(true);
  });
});
