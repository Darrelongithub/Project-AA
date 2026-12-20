/**
 * Pre-merge verification for PR #73 — workspace AI enablement conditions:
 * disabled by default, home-workspace-admin-only enablement, server-validated
 * versioned extra-cost disclosure acceptance (actor + timestamp recorded),
 * operator-pause independence (platform Resume cannot override a
 * customer-disabled workspace or a missing/stale acceptance), and zero
 * provider calls while disabled or without prepaid credits.
 *
 * All providers are local counting stubs; no live calls, keys or payments.
 * Provider/data-sharing disclosure is tracked separately and is asserted
 * here only as NOT implemented by this acceptance.
 */
import type { Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { openDb } from "../src/db/db";
import { Repo } from "../src/db/repo";
import { seedDefaults } from "../src/db/seed";
import { createApp } from "../src/web/server";
import { MockSender, MockVisionAdapter } from "../src/pipeline/adapters";
import { makeHeuristicWatcher } from "../src/watcher";
import { hashPassword } from "../src/util/password";
import { sha256 } from "../src/billing/credit-terms";
import { SUBSCRIPTION_PLAN } from "../src/billing/plans";
import {
  AI_COST_DISCLOSURE_TEXT, AI_COST_DISCLOSURE_VERSION,
  acceptWorkspaceAiCostDisclosure, disableWorkspaceAi,
  workspaceAiDispatchBlocked, workspaceAiState,
} from "../src/ai/workspace-ai";
import { AiDeferredWorker } from "../src/ai/deferred";
import { authorizedAiSystemContext, type AiProviderCall, type AiProviderExecutor } from "../src/ai/gateway";
import { createAiRuntime, parseAiDeploymentConfig, type AiRuntime } from "../src/ai/policy";
import { buildReplyDraftInput, draftAiReply } from "../src/ai/reply-draft";
import { grantCredits, testDeploymentJson, testTask } from "./agent1-helpers";
import { freshRepo, webLogin } from "./helpers";

const usage = { inputTokens: 8, outputTokens: 12, actualCostMinor: 2, costCurrency: "KES" };
const DISCLOSURE_SHA = sha256(AI_COST_DISCLOSURE_TEXT);

function productionRuntime(repo: Repo, provider: AiProviderExecutor): AiRuntime {
  // The exact callback production wiring uses (src/pipeline/adapters.ts).
  return createAiRuntime({
    db: repo.db,
    config: parseAiDeploymentConfig(testDeploymentJson({ draft_reply: testTask() })),
    providers: new Map([["test-provider", provider]]),
    isWorkspacePaused: (organizationId) => workspaceAiDispatchBlocked(repo, organizationId),
  });
}

function countingProvider(calls: number[]): AiProviderExecutor {
  return async (call: AiProviderCall) => {
    calls.push(1);
    const input = call.input as { requiredFacts?: string[] };
    return { output: { draft: (input.requiredFacts ?? ["synthetic"]).join(" ") }, usage };
  };
}

function newCase(repo: Repo, organizationId: number, label: string): number {
  return repo.createCase({
    emailAddress: `${label.toLowerCase().replaceAll(" ", "-")}@example.test`,
    threadId: `thread-${label}`,
    organizationId,
    fullName: label,
  }).id;
}

async function draft(repo: Repo, runtime: AiRuntime, organizationId: number, applicantId: number, key: string) {
  const input = buildReplyDraftInput(repo, applicantId, organizationId, "status_answer");
  return draftAiReply(runtime, {
    repo,
    context: authorizedAiSystemContext({ organizationId, actor: "system", source: "authorized_system_job", tenantResolved: true }),
    idempotencyKey: key,
    input,
  });
}

describe("workspace AI state machine (fail-closed defaults)", () => {
  it("a new workspace is customer-disabled with no acceptance, even with credits", () => {
    const repo = freshRepo();
    const orgId = repo.createOrganization({ name: "Brand New Workspace" }).id;
    const state = workspaceAiState(repo, orgId);
    expect(state).toMatchObject({ customerEnabled: false, operatorPaused: false, acceptance: null, dispatchAllowed: false, blockedReason: "customer_disabled" });
    expect(repo.getOrganizationSetting(orgId, "ai_enabled", "<unset>")).toBe("<unset>");
    repo.db.close();
  });

  it("acceptance records actor, username, timestamp and version, and is audited", () => {
    const repo = freshRepo();
    const orgId = repo.onlyOrganizationId()!;
    const admin = repo.createStaffAndReturn("acct-admin", "Acct Admin", "x", "admin", orgId);
    const before = Date.now();
    const state = acceptWorkspaceAiCostDisclosure(repo, orgId, { staffId: admin.id, username: "acct-admin" }, AI_COST_DISCLOSURE_VERSION, true);
    const after = Date.now();

    expect(state.customerEnabled).toBe(true);
    expect(state.acceptanceCurrent).toBe(true);
    expect(state.dispatchAllowed).toBe(true);
    expect(state.acceptance).toMatchObject({ version: AI_COST_DISCLOSURE_VERSION, staffId: admin.id, username: "acct-admin" });
    const acceptedAt = Date.parse(state.acceptance!.acceptedAt);
    expect(acceptedAt).toBeGreaterThanOrEqual(before);
    expect(acceptedAt).toBeLessThanOrEqual(after);
    const rows = repo.db.prepare("SELECT actor, detail FROM audit_log WHERE event='workspace_ai_cost_disclosure_accepted'").all() as Array<{ actor: string; detail: string }>;
    expect(rows).toHaveLength(1);
    expect(rows[0].actor).toBe("acct-admin");
    expect(rows[0].detail).toContain(`#${orgId}`);
    expect(rows[0].detail).toContain(AI_COST_DISCLOSURE_VERSION);
    repo.db.close();
  });

  it("rejects wrong-version, unaccepted, unattributed and unknown-workspace enablement", () => {
    const repo = freshRepo();
    const orgId = repo.onlyOrganizationId()!;
    const admin = repo.createStaffAndReturn("acct-admin", "Acct Admin", "x", "admin", orgId);
    const actor = { staffId: admin.id, username: "acct-admin" };
    expect(() => acceptWorkspaceAiCostDisclosure(repo, orgId, actor, "ai-extra-cost-v0", true)).toThrow(/current AI extra-cost disclosure/);
    expect(() => acceptWorkspaceAiCostDisclosure(repo, orgId, actor, AI_COST_DISCLOSURE_VERSION, false)).toThrow(/required/);
    expect(() => acceptWorkspaceAiCostDisclosure(repo, orgId, { staffId: 0, username: "" }, AI_COST_DISCLOSURE_VERSION, true)).toThrow(/attributed/);
    expect(() => acceptWorkspaceAiCostDisclosure(repo, 999_999, actor, AI_COST_DISCLOSURE_VERSION, true)).toThrow(/Unknown workspace/);
    expect(workspaceAiState(repo, orgId).customerEnabled).toBe(false);
    expect(Number((repo.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE event='workspace_ai_cost_disclosure_accepted'").get() as { n: number }).n)).toBe(0);
    repo.db.close();
  });

  it("a stale-version or incomplete acceptance blocks dispatch even when enabled", () => {
    const repo = freshRepo();
    const orgId = repo.onlyOrganizationId()!;
    const admin = repo.createStaffAndReturn("acct-admin", "Acct Admin", "x", "admin", orgId);
    acceptWorkspaceAiCostDisclosure(repo, orgId, { staffId: admin.id, username: "acct-admin" }, AI_COST_DISCLOSURE_VERSION, true);

    // Superseded disclosure version.
    repo.setOrganizationSetting(orgId, "ai_cost_disclosure_version", "ai-extra-cost-v0");
    expect(workspaceAiState(repo, orgId)).toMatchObject({ customerEnabled: true, acceptanceCurrent: false, dispatchAllowed: false, blockedReason: "acceptance_stale" });

    // Incomplete record (timestamp removed) is not an acceptance at all.
    acceptWorkspaceAiCostDisclosure(repo, orgId, { staffId: admin.id, username: "acct-admin" }, AI_COST_DISCLOSURE_VERSION, true);
    repo.db.prepare("DELETE FROM organization_settings WHERE organization_id=? AND key='ai_cost_disclosure_accepted_at'").run(orgId);
    expect(workspaceAiState(repo, orgId)).toMatchObject({ acceptance: null, dispatchAllowed: false, blockedReason: "acceptance_missing" });
    repo.db.close();
  });

  it("operator pause and suspension block dispatch; customer disable is independent and audited", () => {
    const repo = freshRepo();
    const orgId = repo.onlyOrganizationId()!;
    const admin = repo.createStaffAndReturn("acct-admin", "Acct Admin", "x", "admin", orgId);
    acceptWorkspaceAiCostDisclosure(repo, orgId, { staffId: admin.id, username: "acct-admin" }, AI_COST_DISCLOSURE_VERSION, true);

    repo.setOrganizationSetting(orgId, "ai_paused", "1");
    expect(workspaceAiState(repo, orgId)).toMatchObject({ operatorPaused: true, dispatchAllowed: false, blockedReason: "operator_paused" });
    repo.setOrganizationSetting(orgId, "ai_paused", "0");
    expect(workspaceAiState(repo, orgId).dispatchAllowed).toBe(true);

    repo.db.prepare("UPDATE organizations SET suspended_at=datetime('now') WHERE id=?").run(orgId);
    expect(workspaceAiState(repo, orgId)).toMatchObject({ suspended: true, dispatchAllowed: false, blockedReason: "suspended" });
    repo.db.prepare("UPDATE organizations SET suspended_at=NULL WHERE id=?").run(orgId);

    const disabled = disableWorkspaceAi(repo, orgId, { staffId: admin.id, username: "acct-admin" });
    expect(disabled).toMatchObject({ customerEnabled: false, dispatchAllowed: false, blockedReason: "customer_disabled" });
    // Acceptance history is retained but cannot dispatch while disabled.
    expect(disabled.acceptanceCurrent).toBe(true);
    const rows = repo.db.prepare("SELECT actor FROM audit_log WHERE event='workspace_ai_disabled'").all() as Array<{ actor: string }>;
    expect(rows.map((r) => r.actor)).toEqual(["acct-admin"]);
    repo.db.close();
  });

  it("adds no provider/data-sharing acceptance and no subscription AI (tracked separately)", () => {
    const repo = freshRepo();
    const orgId = repo.onlyOrganizationId()!;
    const admin = repo.createStaffAndReturn("acct-admin", "Acct Admin", "x", "admin", orgId);
    acceptWorkspaceAiCostDisclosure(repo, orgId, { staffId: admin.id, username: "acct-admin" }, AI_COST_DISCLOSURE_VERSION, true);
    for (const key of ["ai_provider_disclosure_version", "ai_data_sharing_version", "ai_provider_accepted_at"]) {
      expect(repo.getOrganizationSetting(orgId, key, "")).toBe("");
    }
    expect(SUBSCRIPTION_PLAN.limits.monthlyAiCalls).toBe(0);
    repo.db.close();
  });
});

describe("zero provider dispatch while disabled, paused or unfunded (production gate wiring)", () => {
  it("foreground: held with zero calls while customer-disabled despite balance; succeeds after acceptance", async () => {
    const repo = freshRepo();
    const orgId = repo.onlyOrganizationId()!;
    const admin = repo.createStaffAndReturn("acct-admin", "Acct Admin", "x", "admin", orgId);
    const calls: number[] = [];
    const runtime = productionRuntime(repo, countingProvider(calls));
    grantCredits(runtime, orgId, 20); // balance alone must never dispatch
    const applicantId = newCase(repo, orgId, "Foreground Case");

    const held = await draft(repo, runtime, orgId, applicantId, "ws-ai-fg-disabled");
    expect(held).toMatchObject({ status: "held", reasonCode: "workspace_ai_paused" });
    expect(calls).toHaveLength(0);
    expect(runtime.credits.balance(orgId).used).toBe(0);

    acceptWorkspaceAiCostDisclosure(repo, orgId, { staffId: admin.id, username: "acct-admin" }, AI_COST_DISCLOSURE_VERSION, true);
    const ok = await draft(repo, runtime, orgId, applicantId, "ws-ai-fg-enabled");
    expect(ok.status).toBe("succeeded");
    expect(calls).toHaveLength(1);
    expect(runtime.credits.balance(orgId).used).toBe(2);
    repo.db.close();
  });

  it("foreground: operator pause holds even when enabled + accepted + funded", async () => {
    const repo = freshRepo();
    const orgId = repo.onlyOrganizationId()!;
    const admin = repo.createStaffAndReturn("acct-admin", "Acct Admin", "x", "admin", orgId);
    acceptWorkspaceAiCostDisclosure(repo, orgId, { staffId: admin.id, username: "acct-admin" }, AI_COST_DISCLOSURE_VERSION, true);
    repo.setOrganizationSetting(orgId, "ai_paused", "1");
    const calls: number[] = [];
    const runtime = productionRuntime(repo, countingProvider(calls));
    grantCredits(runtime, orgId, 20);
    const applicantId = newCase(repo, orgId, "Paused Case");

    const held = await draft(repo, runtime, orgId, applicantId, "ws-ai-fg-paused");
    expect(held).toMatchObject({ status: "held", reasonCode: "workspace_ai_paused" });
    expect(calls).toHaveLength(0);
    repo.db.close();
  });

  it("insufficient prepaid credits: queued with zero provider calls, enabled or not", async () => {
    const repo = freshRepo();
    const orgId = repo.onlyOrganizationId()!;
    const admin = repo.createStaffAndReturn("acct-admin", "Acct Admin", "x", "admin", orgId);
    acceptWorkspaceAiCostDisclosure(repo, orgId, { staffId: admin.id, username: "acct-admin" }, AI_COST_DISCLOSURE_VERSION, true);
    const calls: number[] = [];
    const runtime = productionRuntime(repo, countingProvider(calls));
    const applicantId = newCase(repo, orgId, "Unfunded Case");

    const queued = await draft(repo, runtime, orgId, applicantId, "ws-ai-unfunded");
    expect(queued.status).toBe("queued");
    expect(calls).toHaveLength(0);

    const worker = new AiDeferredWorker({ db: repo.db, repo, runtime });
    const first = await worker.processOnce(new Date(Date.now() + 60_000));
    expect(first?.status).toBe("queued");
    expect(calls).toHaveLength(0);

    grantCredits(runtime, orgId, 20);
    const done = await worker.processOnce(new Date(Date.now() + 120_000));
    expect(done).toMatchObject({ status: "completed", reason: "succeeded" });
    expect(calls).toHaveLength(1);
    repo.db.close();
  });

  it("deferred replay: disabling after queueing stops dispatch with zero calls until re-enabled", async () => {
    const repo = freshRepo();
    const orgId = repo.onlyOrganizationId()!;
    const admin = repo.createStaffAndReturn("acct-admin", "Acct Admin", "x", "admin", orgId);
    acceptWorkspaceAiCostDisclosure(repo, orgId, { staffId: admin.id, username: "acct-admin" }, AI_COST_DISCLOSURE_VERSION, true);
    const calls: number[] = [];
    const runtime = productionRuntime(repo, countingProvider(calls));
    const applicantId = newCase(repo, orgId, "Deferred Case");

    // Queue while enabled but unfunded, then fund, then disable before replay.
    const queued = await draft(repo, runtime, orgId, applicantId, "ws-ai-deferred");
    expect(queued.status).toBe("queued");
    grantCredits(runtime, orgId, 20);
    disableWorkspaceAi(repo, orgId, { staffId: admin.id, username: "acct-admin" });

    const worker = new AiDeferredWorker({ db: repo.db, repo, runtime });
    const blocked = await worker.processOnce(new Date(Date.now() + 60_000));
    expect(blocked?.status).toBe("queued");
    expect(calls).toHaveLength(0);
    const row = repo.db.prepare("SELECT status, reason_code FROM ai_task_queue WHERE id=?").get((queued as { queueId: number }).queueId) as { status: string; reason_code: string };
    expect(row.status).toBe("queued");

    acceptWorkspaceAiCostDisclosure(repo, orgId, { staffId: admin.id, username: "acct-admin" }, AI_COST_DISCLOSURE_VERSION, true);
    const done = await worker.processOnce(new Date(Date.now() + 120_000));
    expect(done).toMatchObject({ status: "completed", reason: "succeeded" });
    expect(calls).toHaveLength(1);
    repo.db.close();
  });
});

describe("workspace AI enablement over HTTP (authorization + acceptance)", () => {
  let repo: Repo;
  let server: Server;
  let base: string;
  let operatorOrgId: number;
  let tenantOrgId: number;
  let operatorId: number;
  let tenantAdminId: number;
  let operator: { cookie: string; csrf: string };
  let tenantAdmin: { cookie: string; csrf: string };
  let tenantUser: { cookie: string; csrf: string };
  let demoAdmin: { cookie: string; csrf: string };

  afterEach(() => { /* state reset per test via fresh settings below */ });

  async function setup(): Promise<void> {
    repo = new Repo(openDb(":memory:"));
    seedDefaults(repo);
    const home = repo.createOrganization({ name: "Operator Home", refPrefix: "OPH" });
    const tenant = repo.createOrganization({ name: "Tenant Workspace", refPrefix: "TNW" });
    operatorOrgId = home.id;
    tenantOrgId = tenant.id;
    repo.createStaff("operator", "Installation Operator", hashPassword("operator-pass-1"), "admin", false, home.id);
    repo.createStaff("tenantadmin", "Tenant Admin", hashPassword("tenant-pass-1"), "admin", false, tenant.id);
    repo.createStaff("tenantuser", "Tenant User", hashPassword("tenant-pass-2"), "user", false, tenant.id);
    repo.createStaff("demoadmin", "Demo Admin", hashPassword("tenant-pass-3"), "admin", true, tenant.id);
    operatorId = repo.getStaffByUsername("operator")!.id;
    tenantAdminId = repo.getStaffByUsername("tenantadmin")!.id;
    repo.setPlatformAdmin(operatorId, true);
    const app = createApp({ repo, ctx: { repo, adapters: { vision: new MockVisionAdapter(), watcher: makeHeuristicWatcher(), sender: new MockSender() } } });
    await new Promise<void>((resolveListen) => { server = app.listen(0, "127.0.0.1", () => resolveListen()); });
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const op = await webLogin(base, "operator", "operator-pass-1");
    const ta = await webLogin(base, "tenantadmin", "tenant-pass-1");
    const tu = await webLogin(base, "tenantuser", "tenant-pass-2");
    const da = await webLogin(base, "demoadmin", "tenant-pass-3");
    expect(op.status).toBe(302);
    expect(ta.status).toBe(302);
    operator = { cookie: op.cookie, csrf: op.csrf };
    tenantAdmin = { cookie: ta.cookie, csrf: ta.csrf };
    tenantUser = { cookie: tu.cookie, csrf: tu.csrf };
    demoAdmin = { cookie: da.cookie, csrf: da.csrf };
  }

  async function teardown(): Promise<void> {
    server?.close();
    repo.db.close();
  }

  async function post(path: string, session: { cookie: string; csrf: string }, fields: Record<string, string>): Promise<Response> {
    return fetch(`${base}${path}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie: session.cookie },
      body: new URLSearchParams({ _csrf: session.csrf, ...fields }),
      redirect: "manual",
    });
  }

  const validEnable = { disclosure_version: AI_COST_DISCLOSURE_VERSION, disclosure_sha256: DISCLOSURE_SHA, accept: "1" };

  it("page shows disabled-by-default with the current disclosure; data-sharing explicitly separate", async () => {
    await setup();
    try {
      const res = await fetch(`${base}/ai-usage`, { headers: { cookie: tenantAdmin.cookie } });
      const html = await res.text();
      expect(res.status).toBe(200);
      expect(html).toContain("Workspace AI disabled");
      expect(html).toContain(`Extra-cost disclosure ${AI_COST_DISCLOSURE_VERSION}`);
      expect(html).toContain(AI_COST_DISCLOSURE_TEXT);
      expect(html).toContain(DISCLOSURE_SHA);
      expect(html).toContain("not part of this acceptance");
      expect(html).toContain('action="/ai-usage/enable"');
      expect(workspaceAiState(repo, tenantOrgId).customerEnabled).toBe(false);
    } finally { await teardown(); }
  });

  it("enablement requires acceptance of the current server disclosure (no checkbox, bad hash, stale version all fail closed)", async () => {
    await setup();
    try {
      const lotsBefore = Number((repo.db.prepare("SELECT COUNT(*) AS n FROM ai_credit_ledger").get() as { n: number }).n);

      const noAccept = await post("/ai-usage/enable", tenantAdmin, { disclosure_version: AI_COST_DISCLOSURE_VERSION, disclosure_sha256: DISCLOSURE_SHA });
      expect(noAccept.status).toBe(302);
      expect(decodeURIComponent(noAccept.headers.get("location") ?? "")).toMatch(/Acceptance of the AI extra-cost disclosure is required/);
      expect(workspaceAiState(repo, tenantOrgId).customerEnabled).toBe(false);

      const badHash = await post("/ai-usage/enable", tenantAdmin, { ...validEnable, disclosure_sha256: "0".repeat(64) });
      expect(badHash.status).toBe(302);
      expect(decodeURIComponent(badHash.headers.get("location") ?? "")).toMatch(/does not match the server copy/);
      expect(workspaceAiState(repo, tenantOrgId).customerEnabled).toBe(false);

      const stale = await post("/ai-usage/enable", tenantAdmin, { ...validEnable, disclosure_version: "ai-extra-cost-v0" });
      expect(stale.status).toBe(302);
      expect(decodeURIComponent(stale.headers.get("location") ?? "")).toMatch(/current AI extra-cost disclosure/);
      expect(workspaceAiState(repo, tenantOrgId).customerEnabled).toBe(false);

      // Failed attempts granted nothing and recorded no acceptance.
      expect(Number((repo.db.prepare("SELECT COUNT(*) AS n FROM ai_credit_ledger").get() as { n: number }).n)).toBe(lotsBefore);
      expect(repo.getOrganizationSetting(tenantOrgId, "ai_cost_disclosure_accepted_at", "")).toBe("");
    } finally { await teardown(); }
  });

  it("only a home-workspace administrator can enable: non-admin, demo and switched-operator attempts are denied", async () => {
    await setup();
    try {
      expect((await post("/ai-usage/enable", tenantUser, validEnable)).status).toBe(403);
      expect(workspaceAiState(repo, tenantOrgId).customerEnabled).toBe(false);

      const demoRes = await post("/ai-usage/enable", demoAdmin, validEnable);
      expect([403, 302]).toContain(demoRes.status);
      expect(workspaceAiState(repo, tenantOrgId).customerEnabled).toBe(false);

      // Platform operator viewing the tenant through org switching is not a
      // home-workspace administrator of the viewed tenant.
      repo.setActiveOrganization(operatorId, tenantOrgId);
      const switched = await post("/ai-usage/enable", operator, validEnable);
      expect(switched.status).toBe(403);
      expect(workspaceAiState(repo, tenantOrgId).customerEnabled).toBe(false);
      repo.setActiveOrganization(operatorId, operatorOrgId);
    } finally { await teardown(); }
  });

  it("home admin acceptance enables with actor + timestamp; disable and re-enable-without-acceptance fail closed", async () => {
    await setup();
    try {
      const before = Date.now();
      const ok = await post("/ai-usage/enable", tenantAdmin, validEnable);
      expect(ok.status).toBe(302);
      expect(decodeURIComponent(ok.headers.get("location") ?? "")).toContain("Workspace AI enabled");
      const state = workspaceAiState(repo, tenantOrgId);
      expect(state.dispatchAllowed).toBe(true);
      expect(state.acceptance).toMatchObject({ version: AI_COST_DISCLOSURE_VERSION, staffId: tenantAdminId, username: "tenantadmin" });
      expect(Date.parse(state.acceptance!.acceptedAt)).toBeGreaterThanOrEqual(before - 5_000);
      expect(repo.getOrganizationSetting(tenantOrgId, "ai_cost_disclosure_accepted_by", "")).toBe(String(tenantAdminId));
      const audit = repo.db.prepare("SELECT actor, detail FROM audit_log WHERE event='workspace_ai_cost_disclosure_accepted'").all() as Array<{ actor: string; detail: string }>;
      expect(audit).toHaveLength(1);
      expect(audit[0].actor).toBe("tenantadmin");
      expect(audit[0].detail).toContain(AI_COST_DISCLOSURE_VERSION);

      const page = await (await fetch(`${base}/ai-usage`, { headers: { cookie: tenantAdmin.cookie } })).text();
      expect(page).toContain("Workspace AI enabled");
      expect(page).toContain("tenantadmin");

      const disabled = await post("/ai-usage/disable", tenantAdmin, {});
      expect(disabled.status).toBe(302);
      expect(workspaceAiState(repo, tenantOrgId)).toMatchObject({ customerEnabled: false, dispatchAllowed: false });

      // Re-enabling again requires a fresh explicit acceptance.
      const sneaky = await post("/ai-usage/enable", tenantAdmin, { disclosure_version: AI_COST_DISCLOSURE_VERSION, disclosure_sha256: DISCLOSURE_SHA });
      expect(sneaky.status).toBe(302);
      expect(workspaceAiState(repo, tenantOrgId).customerEnabled).toBe(false);
    } finally { await teardown(); }
  });

  it("platform Resume only clears the operator pause: it cannot override customer-disabled AI or missing acceptance", async () => {
    await setup();
    try {
      // Customer never enabled. Operator pause then resume must not enable.
      expect((await post("/platform/organizations/ai-pause", operator, { organization_id: String(tenantOrgId), ai_paused: "1" })).status).toBe(302);
      expect(workspaceAiState(repo, tenantOrgId)).toMatchObject({ operatorPaused: true, customerEnabled: false, dispatchAllowed: false });
      expect((await post("/platform/organizations/ai-pause", operator, { organization_id: String(tenantOrgId), ai_paused: "0" })).status).toBe(302);
      expect(workspaceAiState(repo, tenantOrgId)).toMatchObject({ operatorPaused: false, customerEnabled: false, dispatchAllowed: false, blockedReason: "customer_disabled" });

      // Enabled + accepted: operator pause blocks, resume restores (only the pause).
      expect((await post("/ai-usage/enable", tenantAdmin, validEnable)).status).toBe(302);
      expect((await post("/platform/organizations/ai-pause", operator, { organization_id: String(tenantOrgId), ai_paused: "1" })).status).toBe(302);
      expect(workspaceAiState(repo, tenantOrgId)).toMatchObject({ customerEnabled: true, dispatchAllowed: false, blockedReason: "operator_paused" });
      expect((await post("/platform/organizations/ai-pause", operator, { organization_id: String(tenantOrgId), ai_paused: "0" })).status).toBe(302);
      expect(workspaceAiState(repo, tenantOrgId).dispatchAllowed).toBe(true);

      // Customer disables again; a subsequent pause+resume cycle still cannot re-enable.
      expect((await post("/ai-usage/disable", tenantAdmin, {})).status).toBe(302);
      expect((await post("/platform/organizations/ai-pause", operator, { organization_id: String(tenantOrgId), ai_paused: "1" })).status).toBe(302);
      expect((await post("/platform/organizations/ai-pause", operator, { organization_id: String(tenantOrgId), ai_paused: "0" })).status).toBe(302);
      expect(workspaceAiState(repo, tenantOrgId)).toMatchObject({ customerEnabled: false, dispatchAllowed: false, blockedReason: "customer_disabled" });

      // Missing acceptance (enabled flag only) also survives a resume.
      repo.setOrganizationSetting(tenantOrgId, "ai_enabled", "1");
      repo.db.prepare("DELETE FROM organization_settings WHERE organization_id=? AND key LIKE 'ai_cost_disclosure_%'").run(tenantOrgId);
      expect((await post("/platform/organizations/ai-pause", operator, { organization_id: String(tenantOrgId), ai_paused: "0" })).status).toBe(302);
      expect(workspaceAiState(repo, tenantOrgId)).toMatchObject({ dispatchAllowed: false, blockedReason: "acceptance_missing" });
    } finally { await teardown(); }
  });
});
