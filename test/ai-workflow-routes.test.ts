/** Route-level authorization, tenant isolation, draft-only and local-preview proofs. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Server } from "http";
import { freshRepo, webLogin } from "./helpers";
import { hashPassword } from "../src/util/password";
import { createApp } from "../src/web/server";
import { MockSender, MockVisionAdapter, type PipelineContext } from "../src/pipeline/adapters";
import { makeHeuristicWatcher } from "../src/watcher";
import { createAiRuntime, parseAiDeploymentConfig } from "../src/ai/policy";
import type { AiProviderExecutor } from "../src/ai/gateway";
import { WorkflowVersionRepository } from "../src/ai/workflow";
import type { Repo } from "../src/db/repo";

const ADMIN_A_PASSWORD = "admin-a-route-pass";
const USER_A_PASSWORD = "user-a-route-pass";
const ADMIN_B_PASSWORD = "admin-b-route-pass";
const WORKFLOW_NAME = "Workspace A Safe Draft Only";

function providerPolicy(): ReturnType<typeof parseAiDeploymentConfig> {
  const task = {
    provider: "test-provider", model: "synthetic-workflow-model", promptVersion: "routes-prompt-v1",
    pipelineVersion: "routes-pipeline-v1", customerCredits: 2, customerCreditCurrency: "KES",
    providerCurrency: "KES", worstCaseCostMinor: 5, maxInputBytes: 8_000, maxOutputTokens: 500, timeoutMs: 1_000,
  };
  return parseAiDeploymentConfig(JSON.stringify({
    policy: {
      enabled: true, ownerApproved: true, providerPricesVerified: true, providerBudgetCurrency: "KES",
      maxProviderRequestsPerDay: 20, maxProviderRequestsPerOrganizationPerDay: 10,
      maxInputBytesPerDay: 100_000, maxOutputTokensPerDay: 10_000,
      maxConcurrentGlobal: 5, maxConcurrentPerOrganization: 2, maxDailyProviderSpendMinor: 1_000,
      tasks: { compile_workflow: task },
    },
    creditPolicy: { approved: true, allocationOrder: "expiry_then_included_then_purchased", currency: "KES" },
    providerPolicies: {
      "test-provider": { approved: true, purpose: "synthetic workflow route test", effectiveDate: "2026-12-12", termsVersion: "synthetic-test-v1", zeroDataRetention: true },
    },
  }));
}

const workflowProposal = {
  schemaVersion: "workflow-rules-v1",
  name: WORKFLOW_NAME,
  conflictPolicy: "review",
  rules: [{
    name: "Route new work to review",
    priority: 0,
    kind: "intake",
    caseTypeCode: null,
    conditions: [{ field: "always", value: true }],
    actions: [{ kind: "review" }],
  }],
};

let repo: Repo;
let organizationA: number;
let organizationB: number;
let sender: MockSender;
let providerCalls = 0;
let server: Server;
let base = "";
let adminA: { cookie: string; csrf: string; status: number };
let userA: { cookie: string; csrf: string; status: number };
let adminB: { cookie: string; csrf: string; status: number };

function post(cookie: string, csrf: string, path: string, values: Record<string, string>) {
  return fetch(`${base}${path}`, {
    method: "POST",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ _csrf: csrf, ...values }),
    redirect: "manual",
  });
}

beforeAll(async () => {
  repo = freshRepo();
  organizationA = repo.onlyOrganizationId()!;
  organizationB = repo.createOrganization({ name: "Workspace B" }).id;
  repo.createStaff("ai-admin-a", "Workspace A Admin", hashPassword(ADMIN_A_PASSWORD), "admin", false, organizationA);
  repo.createStaff("ai-user-a", "Workspace A User", hashPassword(USER_A_PASSWORD), "user", false, organizationA);
  repo.createStaff("ai-admin-b", "Workspace B Admin", hashPassword(ADMIN_B_PASSWORD), "admin", false, organizationB);

  providerCalls = 0;
  const provider: AiProviderExecutor = async () => {
    providerCalls += 1;
    return { output: workflowProposal, usage: { inputTokens: 70, outputTokens: 45, actualCostMinor: 2, costCurrency: "KES" } };
  };
  const deployment = providerPolicy();
  const runtime = createAiRuntime({
    db: repo.db,
    config: deployment,
    providers: new Map([["test-provider", provider]]),
  });
  runtime.credits.grant({
    organizationId: organizationA, businessKey: "ai-workflow-route-test-credits", credits: 50,
    currency: "KES", sourceType: "included", actor: { kind: "system" },
  });
  sender = new MockSender(true);
  const ctx: PipelineContext = {
    repo,
    adapters: { vision: new MockVisionAdapter(), watcher: makeHeuristicWatcher(), sender, aiRuntime: runtime },
  };
  const app = createApp({ repo, ctx });
  // createApp rebuilds real adapters from process configuration on boot; replace
  // them only in this test with the trusted synthetic provider registry above.
  ctx.adapters.aiRuntime = runtime;
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  adminA = await webLogin(base, "ai-admin-a", ADMIN_A_PASSWORD);
  userA = await webLogin(base, "ai-user-a", USER_A_PASSWORD);
  adminB = await webLogin(base, "ai-admin-b", ADMIN_B_PASSWORD);
});

afterAll(async () => {
  if (server?.listening) await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  repo?.db.close();
});

describe("AI workflow and usage routes", () => {
  it("requires authentication, workspace-admin role, and CSRF on the mutation route", async () => {
    const anonymous = await fetch(`${base}/ai-usage`, { redirect: "manual" });
    expect(anonymous.status).toBe(302);
    expect(anonymous.headers.get("location")).toBe("/login");

    const userPage = await fetch(`${base}/ai-workflows`, { headers: { cookie: userA.cookie }, redirect: "manual" });
    expect(userPage.status).toBe(403);
    const userPost = await post(userA.cookie, userA.csrf, "/ai-workflows/draft", {
      request_key: `workflow-draft-${"b".repeat(32)}`, description: "Route new work to a reviewer.",
    });
    expect(userPost.status).toBe(403);

    const missingCsrf = await fetch(`${base}/ai-workflows/draft`, {
      method: "POST",
      headers: { cookie: adminA.cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ request_key: `workflow-draft-${"c".repeat(32)}`, description: "Route new work to a reviewer." }),
      redirect: "manual",
    });
    expect(missingCsrf.status).toBe(403);
    expect(providerCalls).toBe(0);
  });

  it("compiles only a validated immutable draft and previews locally without activation or delivery", async () => {
    const org = repo.listWorkflowRules(organizationA).length;
    const draftResponse = await post(adminA.cookie, adminA.csrf, "/ai-workflows/draft", {
      request_key: `workflow-draft-${"a".repeat(32)}`,
      description: "Route requests to a human reviewer using the existing workspace rules.",
    });
    expect(draftResponse.status).toBe(302);
    const draftMessage = new URLSearchParams((draftResponse.headers.get("location") ?? "").split("?")[1] ?? "").get("msg") ?? "";
    expect(draftMessage).toContain("Validated workflow saved as immutable draft version 1");
    expect(providerCalls).toBe(1);

    const versions = new WorkflowVersionRepository(repo.db);
    const saved = versions.listVersions(organizationA);
    expect(saved).toHaveLength(1);
    expect(JSON.parse(saved[0].content_json).name).toBe(WORKFLOW_NAME);
    expect(versions.activeVersion(organizationA)).toBeNull();
    expect((repo.db.prepare(`SELECT COUNT(*) AS n FROM workflow_activations WHERE organization_id=?`)
      .get(organizationA) as { n: number }).n).toBe(0);
    expect(repo.listWorkflowRules(organizationA)).toHaveLength(org);
    expect(sender.sent).toHaveLength(0);

    const operation = repo.db.prepare(`SELECT * FROM ai_operations WHERE organization_id=? AND task='compile_workflow'`)
      .get(organizationA) as Record<string, unknown>;
    expect(operation.status).toBe("succeeded");
    expect(JSON.stringify(operation)).not.toContain("Route requests to a human reviewer");
    expect(repo.db.prepare(`PRAGMA table_info(ai_operations)`).all().map((column: any) => column.name)).not.toContain("input_json");

    const preview = await post(adminA.cookie, adminA.csrf, "/ai-workflows/preview", {
      version: "1", kind: "intake", case_type_code: "", category: "", sender_state: "unknown",
      docs_state: "empty", docs_on_file: "0", subject: "sample subject", body: "sample body", intake_signals: "open",
    });
    expect(preview.status).toBe(200);
    const previewHtml = await preview.text();
    expect(previewHtml).toContain("Preview · version 1");
    expect(previewHtml).toContain("Route new work to review");
    expect(previewHtml).toContain("Can send:</b> no");
    expect(sender.sent).toHaveLength(0);
    expect((repo.db.prepare(`SELECT COUNT(*) AS n FROM workflow_activations WHERE organization_id=?`)
      .get(organizationA) as { n: number }).n).toBe(0);

    const replay = await post(adminA.cookie, adminA.csrf, "/ai-workflows/draft", {
      request_key: `workflow-draft-${"a".repeat(32)}`,
      description: "Route requests to a human reviewer using the existing workspace rules.",
    });
    expect(replay.status).toBe(302);
    expect(providerCalls).toBe(1);
    expect(new WorkflowVersionRepository(repo.db).listVersions(organizationA)).toHaveLength(1);
  });

  it("does not expose another workspace's draft or let a different tenant preview its version", async () => {
    const pageB = await fetch(`${base}/ai-workflows`, { headers: { cookie: adminB.cookie } });
    const htmlB = await pageB.text();
    expect(pageB.status).toBe(200);
    expect(htmlB).not.toContain(WORKFLOW_NAME);
    expect(htmlB).toContain("No versioned workflow drafts yet.");

    const usageA = await (await fetch(`${base}/ai-usage`, { headers: { cookie: adminA.cookie } })).text();
    const usageB = await (await fetch(`${base}/ai-usage`, { headers: { cookie: adminB.cookie } })).text();
    expect(usageA).toContain("synthetic-workflow-model");
    expect(usageB).not.toContain("synthetic-workflow-model");

    const crossTenantPreview = await post(adminB.cookie, adminB.csrf, "/ai-workflows/preview", {
      version: "1", kind: "intake", case_type_code: "", category: "", sender_state: "unknown",
      docs_state: "empty", docs_on_file: "0", subject: "", body: "", intake_signals: "open",
    });
    expect(crossTenantPreview.status).toBe(302);
    const previewMessage = new URLSearchParams((crossTenantPreview.headers.get("location") ?? "").split("?")[1] ?? "").get("msg") ?? "";
    expect(previewMessage).toContain("not found in this workspace");
  });
});
