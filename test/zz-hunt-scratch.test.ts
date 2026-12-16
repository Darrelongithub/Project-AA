/**
 * Repro harness for AI-GW-HUNT-REPORT.md (read-only hunt; fake providers only).
 * Probes P-A…P-P reproduce every Confirmed finding in the report and pin the
 * checked-clean behaviours listed there. Keep it green alongside the suite.
 */
import { describe, expect, it } from "vitest";
import { freshRepo } from "./helpers";
import { grantCredits, testTask, testDeploymentJson, fakeExecutor } from "./agent1-helpers";
import { parseAiDeploymentConfig, createAiRuntime } from "../src/ai/policy";
import { AiDeferredWorker } from "../src/ai/deferred";
import {
  AiGateway, authorizedAiSystemContext, authorizedAiStaffContext,
  type AiProviderExecutor,
} from "../src/ai/gateway";
import { AiCreditLedger } from "../src/ai/credits";
import { WorkflowActivationService } from "../src/ai/workflow-activation";
import { WorkflowVersionRepository, validateWorkflowDefinition, type WorkflowDefinition } from "../src/ai/workflow";
import { workflowReferencesForRepo } from "../src/ai/workflow-references";
import { buildReplyDraftInput } from "../src/ai/reply-draft";
import { hashPassword } from "../src/util/password";
import type { Repo } from "../src/db/repo";

function runtimeWith(
  repo: Repo,
  tasks: Partial<Record<string, Record<string, unknown>>>,
  providers: Map<string, AiProviderExecutor>,
  overrides: Record<string, unknown> = {},
) {
  const raw = JSON.parse(testDeploymentJson(tasks as never)) as Record<string, unknown>;
  Object.assign(raw.policy as Record<string, unknown>, overrides);
  return createAiRuntime({
    db: repo.db,
    config: parseAiDeploymentConfig(JSON.stringify(raw)),
    providers,
  });
}

const sysCtx = (organizationId: number) =>
  authorizedAiSystemContext({ organizationId, actor: "system", source: "authorized_system_job", tenantResolved: true });

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

function makeAdmin(repo: Repo, org: number): number {
  return repo.createStaffAndReturn(`hunt-admin-${org}-${Math.random().toString(36).slice(2, 8)}`, "Hunt Admin", hashPassword("hunt-pass-1"), "admin", org).id;
}

describe("P-A: budget caps under concurrent calls", () => {
  it("daily request cap holds when 5 calls race", async () => {
    const repo = freshRepo();
    const org = repo.onlyOrganizationId()!;
    let calls = 0;
    const provider: AiProviderExecutor = async () => {
      calls += 1;
      await delay(20);
      return { output: { label: "other", confidence: 0.9 }, usage: { inputTokens: 5, outputTokens: 5, actualCostMinor: 1, costCurrency: "KES" } };
    };
    const runtime = runtimeWith(repo, { classify_intent: testTask() }, new Map([["test-provider", provider]]), {
      maxProviderRequestsPerDay: 2, maxProviderRequestsPerOrganizationPerDay: 2,
    });
    grantCredits(runtime, org, 100);
    const req = (n: number) => ({
      context: sysCtx(org), task: "classify_intent" as const, idempotencyKey: `race-daily-${n}`,
      input: { categories: ["other"], subject: "s", body: "b", hasAttachments: false },
      validateOutput: (v: unknown) => v,
    });
    const results = await Promise.all([1, 2, 3, 4, 5].map((n) => runtime.gateway.run(req(n))));
    const counts = results.reduce((acc, r) => { acc[r.status] = (acc[r.status] ?? 0) + 1; return acc; }, {} as Record<string, number>);
    console.log("P-A results:", JSON.stringify(counts), "providerCalls=", calls);
    expect(calls).toBeLessThanOrEqual(2);
    repo.db.close();
  });

  it("tenant concurrency cap holds when 3 calls race", async () => {
    const repo = freshRepo();
    const org = repo.onlyOrganizationId()!;
    let calls = 0;
    const provider: AiProviderExecutor = async () => {
      calls += 1;
      await delay(50);
      return { output: { label: "other", confidence: 0.9 }, usage: { inputTokens: 5, outputTokens: 5, actualCostMinor: 1, costCurrency: "KES" } };
    };
    const runtime = runtimeWith(repo, { classify_intent: testTask() }, new Map([["test-provider", provider]]), {
      maxConcurrentPerOrganization: 1, maxProviderRequestsPerDay: 100,
    });
    grantCredits(runtime, org, 100);
    const req = (n: number) => ({
      context: sysCtx(org), task: "classify_intent" as const, idempotencyKey: `race-conc-${n}`,
      input: { categories: ["other"], subject: "s", body: "b", hasAttachments: false },
      validateOutput: (v: unknown) => v,
    });
    const results = await Promise.all([1, 2, 3].map((n) => runtime.gateway.run(req(n))));
    const counts = results.reduce((acc, r) => { acc[r.status] = (acc[r.status] ?? 0) + 1; return acc; }, {} as Record<string, number>);
    console.log("P-A2 results:", JSON.stringify(counts), "providerCalls=", calls);
    expect(calls).toBe(1);
    expect(counts.queued ?? 0).toBe(2);
    repo.db.close();
  });

  it("credit reserve race: never spends more credits than the lot holds", async () => {
    const repo = freshRepo();
    const org = repo.onlyOrganizationId()!;
    let calls = 0;
    const provider: AiProviderExecutor = async () => {
      calls += 1;
      await delay(10);
      return { output: { label: "other", confidence: 0.9 }, usage: { inputTokens: 5, outputTokens: 5, actualCostMinor: 1, costCurrency: "KES" } };
    };
    const runtime = runtimeWith(repo, { classify_intent: testTask({ customerCredits: 2 }) }, new Map([["test-provider", provider]]));
    runtime.credits.grant({ organizationId: org, businessKey: "lot-race", credits: 3, currency: "KES", sourceType: "included", actor: { kind: "system" } });
    const req = (n: number) => ({
      context: sysCtx(org), task: "classify_intent" as const, idempotencyKey: `race-credit-${n}`,
      input: { categories: ["other"], subject: "s", body: "b", hasAttachments: false },
      validateOutput: (v: unknown) => v,
    });
    const results = await Promise.all([1, 2, 3, 4].map((n) => runtime.gateway.run(req(n))));
    const counts = results.reduce((acc, r) => { acc[r.status] = (acc[r.status] ?? 0) + 1; return acc; }, {} as Record<string, number>);
    const bal = runtime.credits.balance(org);
    console.log("P-A3 results:", JSON.stringify(counts), "providerCalls=", calls, "available=", bal.available, "reserved=", bal.reserved, "used=", bal.used);
    expect(bal.available).toBeGreaterThanOrEqual(0);
    expect(calls).toBe(1);
    expect(bal.used).toBe(calls * 2);
    repo.db.close();
  });
});

describe("P-B: insufficient credits never reaches a provider", () => {
  it("zero-credit org: queued, zero provider calls, worker stays needs_review for classify_intent", async () => {
    const repo = freshRepo();
    const org = repo.onlyOrganizationId()!;
    let calls = 0;
    const provider: AiProviderExecutor = async () => {
      calls += 1;
      return { output: { label: "other", confidence: 0.9 }, usage: { inputTokens: 5, outputTokens: 5, actualCostMinor: 1, costCurrency: "KES" } };
    };
    const runtime = runtimeWith(repo, { classify_intent: testTask() }, new Map([["test-provider", provider]]));
    const result = await runtime.gateway.run({
      context: sysCtx(org), task: "classify_intent", idempotencyKey: "no-credit-1",
      input: { categories: ["other"], subject: "s", body: "b", hasAttachments: false },
      validateOutput: (v: unknown) => v,
    });
    console.log("P-B gateway result:", JSON.stringify(result), "calls=", calls);
    expect(result.status).toBe("queued");
    expect(calls).toBe(0);

    const worker = new AiDeferredWorker({ db: repo.db, repo, runtime });
    const pass = await worker.processOnce();
    console.log("P-B worker pass:", JSON.stringify(pass), "calls=", calls);
    expect(pass.status).toBe("needs_review");
    expect(pass.reason).toBe("deferred_output_requires_caller");
    expect(calls).toBe(0);
    const job = repo.db.prepare("SELECT status,reason_code FROM ai_task_queue WHERE organization_id=?").get(org) as { status: string; reason_code: string };
    console.log("P-B job row:", JSON.stringify(job));
    expect(job.status).toBe("needs_review");
    repo.db.close();
  });

  it("extract_unresolved_fields queued job also stays needs_review without a provider call", async () => {
    const repo = freshRepo();
    const org = repo.onlyOrganizationId()!;
    let calls = 0;
    const provider: AiProviderExecutor = async () => {
      calls += 1;
      return { output: { document_type: "id", text: "t", fields: {}, confidence: "high" }, usage: { inputTokens: 5, outputTokens: 5, actualCostMinor: 1, costCurrency: "KES" } };
    };
    const runtime = runtimeWith(repo, { extract_unresolved_fields: testTask() }, new Map([["test-provider", provider]]));
    const result = await runtime.gateway.run({
      context: sysCtx(org), task: "extract_unresolved_fields", idempotencyKey: "no-credit-x",
      input: { mimeType: "image/png", contentBase64: "aGVsbG8=" },
      validateOutput: (v: unknown) => v,
    });
    expect(result.status).toBe("queued");
    const worker = new AiDeferredWorker({ db: repo.db, repo, runtime });
    const pass = await worker.processOnce();
    console.log("P-B2 worker pass:", JSON.stringify(pass), "calls=", calls);
    expect(pass).toMatchObject({ status: "needs_review", reason: "deferred_output_requires_caller" });
    expect(calls).toBe(0);
    repo.db.close();
  });
});

describe("P-C: worker overlap", () => {
  it("two workers racing one queued job dispatch exactly one provider call", async () => {
    const repo = freshRepo();
    const org = repo.onlyOrganizationId()!;
    let calls = 0;
    const provider: AiProviderExecutor = async () => {
      calls += 1;
      await delay(30);
      return { output: { draft: "probe draft", abstain: false }, usage: { inputTokens: 5, outputTokens: 5, actualCostMinor: 1, costCurrency: "KES" } };
    };
    const runtime = runtimeWith(repo, { draft_reply: testTask() }, new Map([["test-provider", provider]]));
    const enq = await runtime.gateway.run({
      context: sysCtx(org), task: "draft_reply", idempotencyKey: "overlap-1",
      input: { template: "t", facts: {} },
      validateOutput: (v: unknown) => v,
    });
    expect(enq.status).toBe("queued");
    grantCredits(runtime, org, 50);
    const w1 = new AiDeferredWorker({ db: repo.db, repo, runtime });
    const w2 = new AiDeferredWorker({ db: repo.db, repo, runtime });
    const [r1, r2] = await Promise.all([w1.processOnce(), w2.processOnce()]);
    console.log("P-C results:", JSON.stringify([r1, r2]), "calls=", calls);
    expect(calls).toBe(1);
    expect([r1.status, r2.status].filter((s) => s === "completed")).toHaveLength(1);
    repo.db.close();
  });
});

describe("P-D: policy changed mid-flight", () => {
  it("queued job replays only under unchanged prompt/model/pricing policy", async () => {
    const repo = freshRepo();
    const org = repo.onlyOrganizationId()!;
    let calls = 0;
    const provider: AiProviderExecutor = async () => {
      calls += 1;
      return { output: { draft: "hello", abstain: false }, usage: { inputTokens: 5, outputTokens: 5, actualCostMinor: 1, costCurrency: "KES" } };
    };
    const runtimeV1 = runtimeWith(repo, { draft_reply: testTask({ promptVersion: "prompt-v1" }) }, new Map([["test-provider", provider]]));
    const enq = await runtimeV1.gateway.run({
      context: sysCtx(org), task: "draft_reply", idempotencyKey: "policy-change-1",
      input: { template: "t", facts: {} },
      validateOutput: (v: unknown) => v,
    });
    expect(enq.status).toBe("queued");
    const runtimeV2 = runtimeWith(repo, { draft_reply: testTask({ promptVersion: "prompt-v2" }) }, new Map([["test-provider", provider]]));
    grantCredits(runtimeV2, org, 50);
    const worker = new AiDeferredWorker({ db: repo.db, repo, runtime: runtimeV2 });
    const pass = await worker.processOnce();
    console.log("P-D pass:", JSON.stringify(pass), "calls=", calls);
    expect(pass).toMatchObject({ status: "needs_review", reason: "deferred_policy_changed" });
    expect(calls).toBe(0);
    repo.db.close();
  });
});

describe("P-E: ciphertext tamper handling", () => {
  it("tampered ciphertext → needs_review, no provider call", async () => {
    const repo = freshRepo();
    const org = repo.onlyOrganizationId()!;
    let calls = 0;
    const provider: AiProviderExecutor = async () => {
      calls += 1;
      return { output: { draft: "hello", abstain: false }, usage: { inputTokens: 5, outputTokens: 5, actualCostMinor: 1, costCurrency: "KES" } };
    };
    const runtime = runtimeWith(repo, { draft_reply: testTask() }, new Map([["test-provider", provider]]));
    const enq = await runtime.gateway.run({
      context: sysCtx(org), task: "draft_reply", idempotencyKey: "tamper-1",
      input: { template: "t", facts: {} },
      validateOutput: (v: unknown) => v,
    });
    expect(enq.status).toBe("queued");
    const row = repo.db.prepare("SELECT id FROM ai_task_queue WHERE organization_id=?").get(org) as { id: number };
    const enc = repo.db.prepare("SELECT encrypted_input FROM ai_deferred_inputs WHERE job_id=?").get(row.id) as { encrypted_input: string };
    const parts = enc.encrypted_input.split(".");
    const payload = parts[2];
    const flipped = (payload[0] === "A" ? "B" : "A") + payload.slice(1);
    repo.db.prepare("UPDATE ai_deferred_inputs SET encrypted_input=? WHERE job_id=?").run(`${parts[0]}.${parts[1]}.${flipped}`, row.id);
    grantCredits(runtime, org, 50);
    const worker = new AiDeferredWorker({ db: repo.db, repo, runtime });
    const pass = await worker.processOnce();
    console.log("P-E tamper pass:", JSON.stringify(pass), "calls=", calls);
    expect(pass.status).toBe("needs_review");
    expect(calls).toBe(0);
    repo.db.close();
  });

  it("mismatched input digest → deferred_input_tampered, no provider call", async () => {
    const repo = freshRepo();
    const org = repo.onlyOrganizationId()!;
    let calls = 0;
    const provider: AiProviderExecutor = async () => {
      calls += 1;
      return { output: { draft: "hello", abstain: false }, usage: { inputTokens: 5, outputTokens: 5, actualCostMinor: 1, costCurrency: "KES" } };
    };
    const runtime = runtimeWith(repo, { draft_reply: testTask() }, new Map([["test-provider", provider]]));
    const enq = await runtime.gateway.run({
      context: sysCtx(org), task: "draft_reply", idempotencyKey: "tamper-2",
      input: { template: "t", facts: {} },
      validateOutput: (v: unknown) => v,
    });
    expect(enq.status).toBe("queued");
    const row = repo.db.prepare("SELECT id FROM ai_task_queue WHERE organization_id=?").get(org) as { id: number };
    repo.db.prepare("UPDATE ai_deferred_inputs SET input_sha256=? WHERE job_id=?").run("f".repeat(64), row.id);
    grantCredits(runtime, org, 50);
    const worker = new AiDeferredWorker({ db: repo.db, repo, runtime });
    const pass = await worker.processOnce();
    console.log("P-E2 digest pass:", JSON.stringify(pass), "calls=", calls);
    expect(pass).toMatchObject({ status: "needs_review", reason: "deferred_input_tampered" });
    expect(calls).toBe(0);
    repo.db.close();
  });
});

describe("P-F: paused/suspended orgs", () => {
  it("direct gateway run for a paused workspace returns held with zero provider calls", async () => {
    const repo = freshRepo();
    const org = repo.onlyOrganizationId()!;
    let calls = 0;
    const provider: AiProviderExecutor = async () => {
      calls += 1;
      return { output: { label: "other", confidence: 0.9 }, usage: { inputTokens: 5, outputTokens: 5, actualCostMinor: 1, costCurrency: "KES" } };
    };
    const raw = JSON.parse(testDeploymentJson({ classify_intent: testTask() } as never)) as Record<string, unknown>;
    const config = parseAiDeploymentConfig(JSON.stringify(raw));
    const credits = new AiCreditLedger(repo.db, config.creditPolicy);
    const gateway = new AiGateway(repo.db, credits, config.policy, new Map([["test-provider", provider]]), () => true);
    credits.grant({ organizationId: org, businessKey: "paused-lot", credits: 50, currency: "KES", sourceType: "included", actor: { kind: "system" } });
    const result = await gateway.run({
      context: sysCtx(org), task: "classify_intent", idempotencyKey: "paused-1",
      input: { categories: ["other"], subject: "s", body: "b", hasAttachments: false },
      validateOutput: (v: unknown) => v,
    });
    console.log("P-F direct paused:", JSON.stringify(result), "calls=", calls);
    expect(result.status).toBe("held");
    expect(calls).toBe(0);
    const ops = Number((repo.db.prepare("SELECT COUNT(*) n FROM ai_operations").get() as { n: number }).n);
    expect(ops).toBe(0);
    repo.db.close();
  });

  it("suspended workspace: deferred job requeues with no provider call", async () => {
    const repo = freshRepo();
    const org = repo.onlyOrganizationId()!;
    let calls = 0;
    const provider: AiProviderExecutor = async () => {
      calls += 1;
      return { output: { draft: "hello", abstain: false }, usage: { inputTokens: 5, outputTokens: 5, actualCostMinor: 1, costCurrency: "KES" } };
    };
    const runtime = runtimeWith(repo, { draft_reply: testTask() }, new Map([["test-provider", provider]]));
    const enq = await runtime.gateway.run({
      context: sysCtx(org), task: "draft_reply", idempotencyKey: "suspended-1",
      input: { template: "t", facts: {} },
      validateOutput: (v: unknown) => v,
    });
    expect(enq.status).toBe("queued");
    grantCredits(runtime, org, 50);
    repo.db.prepare("UPDATE organizations SET suspended_at=datetime('now') WHERE id=?").run(org);
    const worker = new AiDeferredWorker({ db: repo.db, repo, runtime });
    const pass = await worker.processOnce();
    console.log("P-F2 suspended pass:", JSON.stringify(pass), "calls=", calls);
    expect(pass.status).toBe("queued");
    expect(pass.reason).toBe("workspace_ai_paused");
    expect(calls).toBe(0);
    repo.db.close();
  });
});

describe("P-G: deferred attempt exhaustion under a transient pause", () => {
  it("queued work drops to needs_review (ciphertext purged) after 3 pause requeues", async () => {
    const repo = freshRepo();
    const org = repo.onlyOrganizationId()!;
    let calls = 0;
    const provider: AiProviderExecutor = async () => {
      calls += 1;
      return { output: { draft: "hello", abstain: false }, usage: { inputTokens: 5, outputTokens: 5, actualCostMinor: 1, costCurrency: "KES" } };
    };
    const runtime = runtimeWith(repo, { draft_reply: testTask() }, new Map([["test-provider", provider]]));
    const enq = await runtime.gateway.run({
      context: sysCtx(org), task: "draft_reply", idempotencyKey: "pause-burn-1",
      input: { template: "t", facts: {} },
      validateOutput: (v: unknown) => v,
    });
    expect(enq.status).toBe("queued");
    grantCredits(runtime, org, 50);
    repo.setOrganizationSetting(org, "ai_paused", "1");
    const worker = new AiDeferredWorker({ db: repo.db, repo, runtime });
    const passes = [];
    let t = Date.now();
    for (let i = 0; i < 3; i += 1) {
      t += 60_000;
      passes.push(await worker.processOnce(new Date(t)));
    }
    console.log("P-G passes:", JSON.stringify(passes), "calls=", calls);
    const job = repo.db.prepare("SELECT status,reason_code FROM ai_task_queue WHERE organization_id=?").get(org) as { status: string; reason_code: string };
    const input = repo.db.prepare("SELECT COUNT(*) n FROM ai_deferred_inputs").get() as { n: number };
    console.log("P-G final job:", JSON.stringify(job), "remaining ciphertext rows:", input.n);
    expect(job.status).toBe("needs_review");
    expect(job.reason_code).toBe("deferred_attempts_exhausted");
    expect(input.n).toBe(0);
    expect(calls).toBe(0);
    // un-pause and confirm the work is gone (must be re-requested)
    repo.setOrganizationSetting(org, "ai_paused", "0");
    const after = await worker.processOnce(new Date(t + 60_000));
    console.log("P-G after unpause:", JSON.stringify(after));
    expect(after.status).toBe("idle");
    repo.db.close();
  });
});

describe("P-H: workflow activation with references that no longer exist", () => {
  it("rollback to a version whose case type was retired is refused; live rules unchanged", () => {
    const repo = freshRepo();
    const organizationId = repo.onlyOrganizationId()!;
    const staffId = makeAdmin(repo, organizationId);
    const versions = new WorkflowVersionRepository(repo.db);
    const refs = workflowReferencesForRepo(repo, organizationId);
    const definition: WorkflowDefinition = {
      schemaVersion: "workflow-rules-v1", name: "v1 workflow", conflictPolicy: "review",
      rules: [{ name: "route vendors", priority: 1, kind: "intake", caseTypeCode: "VENDOR_INTAKE",
        conditions: [{ field: "always", value: true }], actions: [{ kind: "route", queue: "human_review" }] }],
    };
    const v1 = versions.saveDraft({ organizationId, definition, references: refs, actor: "staff:probe", staffId });
    const service = new WorkflowActivationService(repo);
    const base = { organizationId, staffId, staffRole: "admin", actor: "probe", explicitApproval: true };
    service.activate({ ...base, version: v1.version, expectedActiveVersion: null, idempotencyKey: "activate-key-0001" });
    const rulesAfterV1 = Number((repo.db.prepare("SELECT COUNT(*) n FROM workflow_rules WHERE organization_id=? AND source_workflow_version_id IS NOT NULL").get(organizationId) as { n: number }).n);
    const definition2: WorkflowDefinition = { ...definition, name: "v2 workflow", rules: [{ ...definition.rules[0], name: "route access", caseTypeCode: "ACCESS_REQUEST" }] };
    const v2 = versions.saveDraft({ organizationId, definition: definition2, references: refs, actor: "staff:probe", staffId });
    service.activate({ ...base, version: v2.version, expectedActiveVersion: v1.version, idempotencyKey: "activate-key-0002" });
    repo.db.prepare("UPDATE case_types SET active=0 WHERE organization_id=? AND code='VENDOR_INTAKE'").run(organizationId);
    let err: unknown = null;
    try {
      service.rollback({ ...base, version: v1.version, expectedActiveVersion: v2.version, idempotencyKey: "rollback-key-0001" });
    } catch (e) { err = e; }
    console.log("P-H rollback error:", err instanceof Error ? `${err.name}:${(err as { code?: string }).code}` : String(err));
    expect(err).toBeTruthy();
    const active = versions.activeVersion(organizationId);
    const rulesNow = Number((repo.db.prepare("SELECT COUNT(*) n FROM workflow_rules WHERE organization_id=? AND source_workflow_version_id IS NOT NULL").get(organizationId) as { n: number }).n);
    console.log("P-H active version:", active?.version, "rules before:", rulesAfterV1, "after:", rulesNow);
    expect(active?.version).toBe(v2.version);
    expect(rulesNow).toBe(rulesAfterV1);
    repo.db.close();
  });

  it("activating a version whose case type is retired is refused", () => {
    const repo = freshRepo();
    const organizationId = repo.onlyOrganizationId()!;
    const staffId = makeAdmin(repo, organizationId);
    const versions = new WorkflowVersionRepository(repo.db);
    const refs = workflowReferencesForRepo(repo, organizationId);
    const definition: WorkflowDefinition = {
      schemaVersion: "workflow-rules-v1", name: "v1 workflow", conflictPolicy: "review",
      rules: [{ name: "route vendors", priority: 1, kind: "intake", caseTypeCode: "VENDOR_INTAKE",
        conditions: [{ field: "always", value: true }], actions: [{ kind: "route", queue: "human_review" }] }],
    };
    const v1 = versions.saveDraft({ organizationId, definition, references: refs, actor: "staff:probe", staffId });
    repo.db.prepare("UPDATE case_types SET active=0 WHERE organization_id=? AND code='VENDOR_INTAKE'").run(organizationId);
    const service = new WorkflowActivationService(repo);
    let err: unknown = null;
    try {
      service.activate({ organizationId, staffId, staffRole: "admin", actor: "probe",
        version: v1.version, expectedActiveVersion: null, idempotencyKey: "activate-key-0003", explicitApproval: true });
    } catch (e) { err = e; }
    console.log("P-H2 activate error:", err instanceof Error ? `${err.name}:${(err as { code?: string }).code}` : String(err));
    expect(err).toBeTruthy();
    const active = versions.activeVersion(organizationId);
    expect(active).toBeNull();
    repo.db.close();
  });

  it("deactivating an already-deactivated workspace: intended no-op guard is unreachable (throws)", () => {
    const repo = freshRepo();
    const organizationId = repo.onlyOrganizationId()!;
    const staffId = makeAdmin(repo, organizationId);
    const versions = new WorkflowVersionRepository(repo.db);
    const refs = workflowReferencesForRepo(repo, organizationId);
    const definition: WorkflowDefinition = {
      schemaVersion: "workflow-rules-v1", name: "v1 workflow", conflictPolicy: "review",
      rules: [{ name: "route vendors", priority: 1, kind: "intake", caseTypeCode: "VENDOR_INTAKE",
        conditions: [{ field: "always", value: true }], actions: [{ kind: "route", queue: "human_review" }] }],
    };
    const v1 = versions.saveDraft({ organizationId, definition, references: refs, actor: "staff:probe", staffId });
    const service = new WorkflowActivationService(repo);
    const base = { organizationId, staffId, staffRole: "admin", actor: "probe", explicitApproval: true };
    service.activate({ ...base, version: v1.version, expectedActiveVersion: null, idempotencyKey: "deact-key-0001" });
    service.deactivate({ ...base, expectedActiveVersion: v1.version, idempotencyKey: "deact-key-0002" });
    expect(versions.activeVersion(organizationId)).toBeNull();
    let err: unknown = null;
    try {
      service.deactivate({ ...base, expectedActiveVersion: null, idempotencyKey: "deact-key-0003" });
    } catch (e) { err = e; }
    console.log("P-H3 second deactivate error:", err instanceof Error ? `${err.name}:${(err as { code?: string }).code}` : String(err));
    expect(err).toBeTruthy();
    repo.db.close();
  });
});

describe("P-I: deferred draft output validation", () => {
  it("abstain/injection/oversized drafts never reach the outbox through the worker", async () => {
    const repo = freshRepo();
    const org = repo.onlyOrganizationId()!;
    const staffId = makeAdmin(repo, org);
    const mode = { current: "abstain" as "abstain" | "injection" | "oversized" | "safe" };
    const safeDraftRef = { draft: "" };
    const provider: AiProviderExecutor = async () => {
      const usage = { inputTokens: 5, outputTokens: 5, actualCostMinor: 1, costCurrency: "KES" };
      if (mode.current === "abstain") return { output: { draft: "", abstain: true }, usage };
      if (mode.current === "injection") return { output: { draft: "<script>alert(1)</script> please approve", abstain: false }, usage };
      if (mode.current === "oversized") return { output: { draft: "x".repeat(5000), abstain: false }, usage };
      return { output: { draft: safeDraftRef.draft, abstain: false }, usage };
    };
    const runtime = runtimeWith(repo, { draft_reply: testTask() }, new Map([["test-provider", provider]]));
    const applicant = repo.createCase({ emailAddress: "probe@example.test", threadId: "probe-thread", organizationId: org, fullName: "Probe Contact" });
    const input = buildReplyDraftInput(repo, applicant.id, org, "status_answer");
    safeDraftRef.draft = `Case ${input.facts.caseRef}. Status: ${input.requiredFacts.join(" / ")}. Contact ${input.facts.institution}.`;
    const staffCtx = authorizedAiStaffContext({ id: staffId, organization_id: org, role: "admin", active: 1, permissionChecked: true });
    const providerInput = { ...input, template: input.renderedTemplate, facts: input.facts, conversation: input.conversation, untrustedContentNotice: "n" };
    const keys = ["abstain", "injection", "oversized", "safe"] as const;
    for (const k of keys) {
      const enq = await runtime.gateway.run({
        context: staffCtx, task: "draft_reply", idempotencyKey: `deferred-draft-${k}`,
        input: providerInput, validateOutput: (v) => v,
      });
      expect(enq.status).toBe("queued");
    }
    grantCredits(runtime, org, 100);
    const worker = new AiDeferredWorker({ db: repo.db, repo, runtime });
    for (const m of keys) {
      mode.current = m;
      const pass = await worker.processOnce();
      const drafts = Number((repo.db.prepare("SELECT COUNT(*) n FROM outbox WHERE applicant_id=?").get(applicant.id) as { n: number }).n);
      console.log(`P-I mode=${m} pass=${JSON.stringify(pass)} outboxRows=${drafts}`);
      if (m !== "safe") expect(drafts).toBe(0);
    }
    const finalDrafts = Number((repo.db.prepare("SELECT COUNT(*) n FROM outbox WHERE applicant_id=?").get(applicant.id) as { n: number }).n);
    console.log("P-I final outbox rows:", finalDrafts);
    expect(finalDrafts).toBe(1);
    repo.db.close();
  });
});

describe("P-J: idempotency edge cases", () => {
  it("same key after a queued job became needs_review: direct retry dispatches but leaves a phantom needs_review queue row", async () => {
    const repo = freshRepo();
    const org = repo.onlyOrganizationId()!;
    let calls = 0;
    const provider: AiProviderExecutor = async () => {
      calls += 1;
      return { output: { label: "other", confidence: 0.9 }, usage: { inputTokens: 5, outputTokens: 5, actualCostMinor: 1, costCurrency: "KES" } };
    };
    const runtime = runtimeWith(repo, { classify_intent: testTask() }, new Map([["test-provider", provider]]));
    const enq = await runtime.gateway.run({
      context: sysCtx(org), task: "classify_intent", idempotencyKey: "phantom-1",
      input: { categories: ["other"], subject: "s", body: "b", hasAttachments: false },
      validateOutput: (v: unknown) => v,
    });
    expect(enq.status).toBe("queued");
    const worker = new AiDeferredWorker({ db: repo.db, repo, runtime });
    const pass = await worker.processOnce();
    expect(pass).toMatchObject({ status: "needs_review", reason: "deferred_output_requires_caller" });
    grantCredits(runtime, org, 50);
    const retry = await runtime.gateway.run({
      context: sysCtx(org), task: "classify_intent", idempotencyKey: "phantom-1",
      input: { categories: ["other"], subject: "s", body: "b", hasAttachments: false },
      validateOutput: (v: unknown) => v,
    });
    const job = repo.db.prepare("SELECT status,operation_id FROM ai_task_queue WHERE organization_id=?").get(org) as { status: string; operation_id: string | null };
    const op = repo.db.prepare("SELECT status FROM ai_operations WHERE organization_id=?").get(org) as { status: string } | undefined;
    console.log("P-J retry:", JSON.stringify(retry), "job:", JSON.stringify(job), "op:", JSON.stringify(op), "calls=", calls);
    expect(retry.status).toBe("succeeded");
    console.log("P-J queue-row-still:", job.status, "op:", op?.status, "job.operation_id:", job.operation_id);
    repo.db.close();
  });
});

describe("P-K: cross-tenant credit guard", () => {
  it("a reservation cannot be opened against another tenant's operation", async () => {
    const repo = freshRepo();
    const orgA = repo.onlyOrganizationId()!;
    const orgB = repo.createOrganization({ name: "Org B" }).id;
    const runtime = runtimeWith(repo, { classify_intent: testTask() }, new Map([["test-provider", fakeExecutor({ label: "other", confidence: 0.9 })]]));
    grantCredits(runtime, orgB, 20);
    const r = await runtime.gateway.run({
      context: sysCtx(orgB), task: "classify_intent", idempotencyKey: "op-b-1",
      input: { categories: ["other"], subject: "s", body: "b", hasAttachments: false },
      validateOutput: (v: unknown) => v,
    });
    expect(r.status).toBe("succeeded");
    const opId = (r as { operationId: string }).operationId;
    let err: unknown = null;
    try {
      runtime.credits.reserve({ organizationId: orgA, operationId: opId, businessKey: "steal", credits: 1, currency: "KES", expiresAt: new Date(Date.now() + 60_000) });
    } catch (e) { err = e; }
    console.log("P-K reserve cross-tenant error:", err instanceof Error ? `${err.name}:${(err as { code?: string }).code}` : String(err));
    expect(err).toBeTruthy();
    repo.db.close();
  });
});

describe("P-L: deferred compile_workflow replay uses the references frozen at enqueue time", () => {
  it("a case type retired after enqueue still validates in the worker (stale-reference draft)", async () => {
    const repo = freshRepo();
    const org = repo.onlyOrganizationId()!;
    const staffId = makeAdmin(repo, org);
    let calls = 0;
    const definition: WorkflowDefinition = {
      schemaVersion: "workflow-rules-v1", name: "stale refs workflow", conflictPolicy: "review",
      rules: [{ name: "route vendors", priority: 1, kind: "intake", caseTypeCode: "VENDOR_INTAKE",
        conditions: [{ field: "always", value: true }], actions: [{ kind: "route", queue: "human_review" }] }],
    };
    const provider: AiProviderExecutor = async () => {
      calls += 1;
      return { output: definition, usage: { inputTokens: 5, outputTokens: 5, actualCostMinor: 1, costCurrency: "KES" } };
    };
    const runtime = runtimeWith(repo, { compile_workflow: testTask({ maxInputBytes: 20_000 }) }, new Map([["test-provider", provider]]));
    const refs = workflowReferencesForRepo(repo, org);
    const description = "Route vendor intake messages into the human review queue for manual assessment.";
    const enq = await runtime.gateway.run({
      context: authorizedAiStaffContext({ id: staffId, organization_id: org, role: "admin", active: 1, permissionChecked: true }),
      task: "compile_workflow", idempotencyKey: "stale-refs-1",
      input: { description, references: refs },
      validateOutput: (v) => v,
    });
    console.log("P-L enqueue:", JSON.stringify(enq));
    expect(enq.status).toBe("queued");
    // case type retired while the job waits
    repo.db.prepare("UPDATE case_types SET active=0 WHERE organization_id=? AND code='VENDOR_INTAKE'").run(org);
    grantCredits(runtime, org, 50);
    const worker = new AiDeferredWorker({ db: repo.db, repo, runtime });
    const pass = await worker.processOnce();
    console.log("P-L worker pass:", JSON.stringify(pass), "calls=", calls);
    const version = repo.db.prepare("SELECT id,version,content_json FROM workflow_versions WHERE organization_id=? ORDER BY id DESC LIMIT 1").get(org) as { id: number; version: number; content_json: string } | undefined;
    console.log("P-L saved version:", version?.version);
    expect(version).toBeTruthy();
    // the saved draft no longer validates against CURRENT references
    const currentRefs = workflowReferencesForRepo(repo, org);
    const check = validateWorkflowDefinition(JSON.parse(version!.content_json), currentRefs);
    console.log("P-L current-refs validation ok:", check.ok, "errors:", JSON.stringify(check.errors), "questions:", JSON.stringify(check.questions));
    expect(check.ok).toBe(false);
    // and activation must refuse it
    const service = new WorkflowActivationService(repo);
    let err: unknown = null;
    try {
      service.activate({ organizationId: org, staffId, staffRole: "admin", actor: "probe",
        version: version!.version, expectedActiveVersion: null, idempotencyKey: "stale-activate-01", explicitApproval: true });
    } catch (e) { err = e; }
    console.log("P-L activation error:", err instanceof Error ? `${err.name}:${(err as { code?: string }).code}` : String(err));
    expect(err).toBeTruthy();
    repo.db.close();
  });
});

describe("P-M: AI draft written while a non-AI queued draft exists", () => {
  it("writeAiReplyDraft keeps the pre-existing template draft and adds a second queued row", async () => {
    const repo = freshRepo();
    const org = repo.onlyOrganizationId()!;
    const applicant = repo.createCase({ emailAddress: "dup@example.test", threadId: "dup-thread", organizationId: org, fullName: "Dup Contact" });
    // a deterministic template draft already sits in the outbox
    repo.addOutbox({
      applicant_id: applicant.id, to_address: "dup@example.test", subject: "Template draft", body: "Template body",
      mode: "queued", template_key: "status_answer", needs_approval: 1,
    });
    const before = Number((repo.db.prepare("SELECT COUNT(*) n FROM outbox WHERE applicant_id=?").get(applicant.id) as { n: number }).n);
    const { writeAiReplyDraft } = await import("../src/ai/reply-draft");
    const input = buildReplyDraftInput(repo, applicant.id, org, "status_answer");
    writeAiReplyDraft(repo, input, "op-without-prior-ai", "AI draft body");
    const after = Number((repo.db.prepare("SELECT COUNT(*) n FROM outbox WHERE applicant_id=?").get(applicant.id) as { n: number }).n);
    const rows = repo.db.prepare("SELECT id,needs_approval,source_ai_operation_id,body FROM outbox WHERE applicant_id=?").all(applicant.id) as Array<Record<string, unknown>>;
    console.log("P-M outbox before:", before, "after:", after, JSON.stringify(rows));
    expect(after).toBe(before + 1);
    repo.db.close();
  });
});

describe("P-N: gateway charges before the draft write; source deleted between", () => {
  it("credits settle even though writeAiReplyDraft then fails", async () => {
    const repo = freshRepo();
    const org = repo.onlyOrganizationId()!;
    let calls = 0;
    const provider: AiProviderExecutor = async () => {
      calls += 1;
      return { output: { draft: "Valid draft with case ref and institution", abstain: false }, usage: { inputTokens: 5, outputTokens: 5, actualCostMinor: 1, costCurrency: "KES" } };
    };
    const runtime = runtimeWith(repo, { draft_reply: testTask() }, new Map([["test-provider", provider]]));
    const applicant = repo.createCase({ emailAddress: "gone@example.test", threadId: "gone-thread", organizationId: org, fullName: "Gone Contact" });
    const input = buildReplyDraftInput(repo, applicant.id, org, "status_answer");
    grantCredits(runtime, org, 50);
    const result = await runtime.gateway.run({
      context: sysCtx(org), task: "draft_reply", idempotencyKey: "charge-then-fail",
      input: { ...input, template: input.renderedTemplate, facts: input.facts, conversation: input.conversation, untrustedContentNotice: "n" },
      validateOutput: (v) => v,
    });
    expect(result.status).toBe("succeeded");
    // case deleted between success and the only durable write
    repo.deleteApplicantFull(applicant.id);
    const { writeAiReplyDraft } = await import("../src/ai/reply-draft");
    let err: unknown = null;
    try { writeAiReplyDraft(repo, input, (result as { operationId: string }).operationId, "draft"); } catch (e) { err = e; }
    const bal = runtime.credits.balance(org);
    console.log("P-N write error:", err instanceof Error ? err.message : String(err), "used credits:", bal.used, "providerCalls:", calls);
    expect(err).toBeTruthy();
    expect(bal.used).toBe(2); // charged, no draft exists
    repo.db.close();
  });
});

describe("P-O: owner disables AI (enabled:false) while a queued job waits", () => {
  it("job burns attempts as 'worker_interrupted' and purges ciphertext instead of a policy hold", async () => {
    const repo = freshRepo();
    const org = repo.onlyOrganizationId()!;
    let calls = 0;
    const provider: AiProviderExecutor = async () => {
      calls += 1;
      return { output: { draft: "hello", abstain: false }, usage: { inputTokens: 5, outputTokens: 5, actualCostMinor: 1, costCurrency: "KES" } };
    };
    const runtimeOn = runtimeWith(repo, { draft_reply: testTask() }, new Map([["test-provider", provider]]));
    const enq = await runtimeOn.gateway.run({
      context: sysCtx(org), task: "draft_reply", idempotencyKey: "policy-off-1",
      input: { template: "t", facts: {} }, validateOutput: (v: unknown) => v,
    });
    expect(enq.status).toBe("queued");
    const raw = JSON.parse(testDeploymentJson({ draft_reply: testTask() } as never)) as Record<string, unknown>;
    const off = parseAiDeploymentConfig(JSON.stringify({ ...raw, policy: { ...(raw.policy as Record<string, unknown>), enabled: false } }));
    expect(off.enabled).toBe(false);
    expect(Object.keys(off.policy.tasks)).toContain("draft_reply");
    expect(off.pricingVersion).toBe(runtimeOn.config.pricingVersion); // the enabled flag is NOT part of the pricing hash
    const runtimeOff = createAiRuntime({ db: repo.db, config: off, providers: new Map([["test-provider", provider]]) });
    const worker = new AiDeferredWorker({ db: repo.db, repo, runtime: runtimeOff });
    const passes = [];
    let t = Date.now();
    for (let i = 0; i < 3; i += 1) { t += 60_000; passes.push(await worker.processOnce(new Date(t))); }
    const job = repo.db.prepare("SELECT status,reason_code,last_error_code FROM ai_task_queue WHERE organization_id=?").get(org) as Record<string, string>;
    const cipher = Number((repo.db.prepare("SELECT COUNT(*) n FROM ai_deferred_inputs").get() as { n: number }).n);
    console.log("P-O passes:", JSON.stringify(passes), "job:", JSON.stringify(job), "ciphertext:", cipher, "calls:", calls);
    expect(calls).toBe(0);
    expect(job.status).toBe("needs_review");
    expect(cipher).toBe(0);
    repo.db.close();
  });
});

describe("P-P: grant-once-per-month", () => {
  it("approved terms grant included credits exactly once across repeated and racing ensures", async () => {
    const { createHash } = await import("node:crypto");
    const { ensureIncludedCredits, approvedTerms } = await import("../src/billing/credit-terms");
    const repo = freshRepo();
    const org = repo.onlyOrganizationId()!;
    const runtimeJson = testDeploymentJson({ draft_reply: testTask() });
    const sha256 = (v: string) => createHash("sha256").update(v).digest("hex");
    const now = new Date();
    const terms: import("../src/billing/credit-terms").CreditTerms = {
      version: "hunt-terms-v1",
      approvedAt: now.toISOString(),
      ownerApproval: "owner-1", providerApproval: "provider-1", legalApproval: "legal-1",
      agent1Contract: "agent1-1", agent3Acceptance: "agent3-1",
      runtimeSha256: sha256(runtimeJson),
      currency: "KES" as const, automaticOverage: false, chargeOn: "validated_task" as const, regeneration: "new_key" as const,
      partialRefund: "cumulative_floor" as const, consumed: "debt_hold" as const,
      includedCredits: 40, rolloverMonths: 0, trialEligible: true,
      checkoutMinutes: 30, warningCredits: 5, monthlyMessages: 100, monthlyAttachments: 100,
      billingOwners: [{ organizationId: org, staffId: 1 }],
    };
    const savedEnv = {
      BILLING_ENFORCEMENT: process.env.BILLING_ENFORCEMENT,
      AI_CREDIT_TERMS_JSON: process.env.AI_CREDIT_TERMS_JSON,
      AI_RUNTIME_POLICY_JSON: process.env.AI_RUNTIME_POLICY_JSON,
      RESTORE_DRILL: process.env.RESTORE_DRILL,
    };
    try {
      delete process.env.RESTORE_DRILL;
      process.env.BILLING_ENFORCEMENT = "enforce";
      process.env.AI_CREDIT_TERMS_JSON = JSON.stringify(terms);
      process.env.AI_RUNTIME_POLICY_JSON = runtimeJson;
      // trial-active subscription
      repo.db.prepare("UPDATE billing_subscriptions SET status='trialing',trial_started_at=?,trial_ends_at=?,current_period_verified=0 WHERE organization_id=?")
        .run(new Date(now.getTime() - 3_600_000).toISOString(), new Date(now.getTime() + 86_400_000).toISOString(), org);
      const config = parseAiDeploymentConfig(runtimeJson);
      expect(config.enabled).toBe(true);
      expect(approvedTerms(config)).toBeTruthy();
      const ledger = new AiCreditLedger(repo.db, config.creditPolicy);
      const countGrants = () => Number((repo.db.prepare("SELECT COUNT(*) n FROM ai_credit_ledger WHERE organization_id=? AND entry_type='grant'").get(org) as { n: number }).n);
      // repeated ensure
      ensureIncludedCredits(repo.db, ledger, org, terms, now);
      ensureIncludedCredits(repo.db, ledger, org, terms, now);
      // racing ensure (sync API — serialized, but assert the invariant anyway)
      await Promise.all([
        Promise.resolve().then(() => ensureIncludedCredits(repo.db, ledger, org, terms, now)),
        Promise.resolve().then(() => ensureIncludedCredits(repo.db, ledger, org, terms, now)),
      ]);
      const grants = countGrants();
      const periods = Number((repo.db.prepare("SELECT COUNT(*) n FROM ai_credit_periods WHERE organization_id=?").get(org) as { n: number }).n);
      console.log("P-P after ensures: grants=", grants, "periods=", periods, "balance=", JSON.stringify(ledger.balance(org, now)));
      expect(grants).toBe(1);
      expect(periods).toBe(1);
      // full gateway path: a reserve triggers the same ensure — no second grant
      const runtime = createAiRuntime({ db: repo.db, config, providers: new Map([["test-provider", fakeExecutor({ draft: "x", abstain: false })]]) });
      const r1 = await runtime.gateway.run({
        context: sysCtx(org), task: "draft_reply", idempotencyKey: "grant-once-1",
        input: { template: "t", facts: {} }, validateOutput: (v: unknown) => v,
      });
      const r2 = await runtime.gateway.run({
        context: sysCtx(org), task: "draft_reply", idempotencyKey: "grant-once-2",
        input: { template: "t", facts: {} }, validateOutput: (v: unknown) => v,
      });
      const bal = runtime.credits.balance(org, new Date(now.getTime() + 60_000));
      console.log("P-P gateway:", r1.status, r2.status, "grants=", countGrants(), "balance=", JSON.stringify(bal));
      expect(r1.status).toBe("succeeded");
      expect(r2.status).toBe("succeeded");
      expect(countGrants()).toBe(1);
      expect(bal.includedGranted).toBe(40);
      expect(bal.used).toBe(4);
    } finally {
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k as keyof typeof savedEnv];
        else process.env[k as keyof typeof savedEnv] = v;
      }
      repo.db.close();
    }
  });
});
