/**
 * F1 regression coverage: AI policy-off and tenant pause do not lease/burn
 * queued work. Every provider is a local synthetic stub; no live calls/spend.
 */
import { describe, expect, it } from "vitest";
import { freshRepo } from "./helpers";
import { grantCredits, testDeploymentJson, testTask } from "./agent1-helpers";
import { AiDeferredWorker } from "../src/ai/deferred";
import { authorizedAiSystemContext, type AiProviderCall, type AiProviderExecutor } from "../src/ai/gateway";
import { createAiRuntime, parseAiDeploymentConfig, type AiRuntime } from "../src/ai/policy";
import { buildReplyDraftInput, draftAiReply } from "../src/ai/reply-draft";
import { seedStarterTemplates } from "../src/db/seed";
import type { Repo } from "../src/db/repo";

const usage = { inputTokens: 8, outputTokens: 12, actualCostMinor: 2, costCurrency: "KES" };
const systemContext = (organizationId: number) => authorizedAiSystemContext({
  organizationId, actor: "system", source: "authorized_system_job", tenantResolved: true,
});

function configuredRuntime(repo: Repo, provider: AiProviderExecutor, enabledPolicy?: string): AiRuntime {
  return createAiRuntime({
    db: repo.db,
    config: parseAiDeploymentConfig(enabledPolicy ?? testDeploymentJson({ draft_reply: testTask() })),
    providers: new Map([["test-provider", provider]]),
    isWorkspacePaused: (organizationId) => repo.isOrganizationSuspended(organizationId) ||
      repo.getOrganizationSetting(organizationId, "ai_paused", "0") === "1",
  });
}

function newCase(repo: Repo, organizationId: number, label: string): number {
  const applicant = repo.createCase({
    emailAddress: `${label.toLowerCase()}@example.test`,
    threadId: `thread-${label}`,
    organizationId,
    fullName: label,
  });
  return applicant.id;
}

async function enqueueDraft(repo: Repo, runtime: AiRuntime, organizationId: number, applicantId: number, key: string): Promise<number> {
  const input = buildReplyDraftInput(repo, applicantId, organizationId, "status_answer");
  const result = await draftAiReply(runtime, {
    repo,
    context: systemContext(organizationId),
    idempotencyKey: key,
    input,
  });
  expect(result.status).toBe("queued");
  if (result.status !== "queued") throw new Error("expected a queued synthetic fixture");
  return result.queueId;
}

function queueRow(repo: Repo, jobId: number): {
  status: string; reason_code: string; attempt_count: number; lease_owner: string | null;
  lease_until: string | null; next_attempt_at: string | null; operation_id: string | null;
} {
  return repo.db.prepare(`SELECT status,reason_code,attempt_count,lease_owner,lease_until,next_attempt_at,operation_id
    FROM ai_task_queue WHERE id=?`).get(jobId) as never;
}

function cipherCount(repo: Repo, jobId: number): number {
  return Number((repo.db.prepare("SELECT COUNT(*) AS n FROM ai_deferred_inputs WHERE job_id=?").get(jobId) as { n: number }).n);
}

describe("AI gateway F1 — pause and disable preserve queued attempts", () => {
  it("worker restart with AI disabled is read-only, then re-enabling resumes FIFO order", async () => {
    const repo = freshRepo();
    const organizationId = repo.onlyOrganizationId()!;
    const providerOrder: number[] = [];
    const provider: AiProviderExecutor = async (call: AiProviderCall) => {
      const input = call.input as { applicantId: number; requiredFacts: string[] };
      providerOrder.push(input.applicantId);
      return { output: { draft: input.requiredFacts.join(" ") }, usage };
    };
    const runtimeOn = configuredRuntime(repo, provider);
    const firstCase = newCase(repo, organizationId, "First FIFO Case");
    const secondCase = newCase(repo, organizationId, "Second FIFO Case");
    const firstJob = await enqueueDraft(repo, runtimeOn, organizationId, firstCase, "f1-off-fifo-1");
    const secondJob = await enqueueDraft(repo, runtimeOn, organizationId, secondCase, "f1-off-fifo-2");
    const before = [queueRow(repo, firstJob), queueRow(repo, secondJob)];
    const firstCipher = repo.db.prepare("SELECT encrypted_input FROM ai_deferred_inputs WHERE job_id=?").get(firstJob);
    const secondCipher = repo.db.prepare("SELECT encrypted_input FROM ai_deferred_inputs WHERE job_id=?").get(secondJob);

    const raw = JSON.parse(testDeploymentJson({ draft_reply: testTask() })) as Record<string, unknown>;
    (raw.policy as Record<string, unknown>).enabled = false;
    const runtimeOff = configuredRuntime(repo, provider, JSON.stringify(raw));
    const offWorker = new AiDeferredWorker({ db: repo.db, repo, runtime: runtimeOff });
    const blocked = await offWorker.processOnce(new Date(Date.now() + 60_000));

    expect(blocked).toMatchObject({ jobId: firstJob, status: "queued", reason: "ai_disabled" });
    expect(queueRow(repo, firstJob)).toEqual(before[0]);
    expect(queueRow(repo, secondJob)).toEqual(before[1]);
    expect(repo.db.prepare("SELECT encrypted_input FROM ai_deferred_inputs WHERE job_id=?").get(firstJob)).toEqual(firstCipher);
    expect(repo.db.prepare("SELECT encrypted_input FROM ai_deferred_inputs WHERE job_id=?").get(secondJob)).toEqual(secondCipher);
    expect(cipherCount(repo, firstJob)).toBe(1);
    expect(cipherCount(repo, secondJob)).toBe(1);
    expect(providerOrder).toEqual([]);
    expect(runtimeOff.gateway.queuedTasks(organizationId).map((row) => row.reason_code)).toEqual(["ai_disabled", "ai_disabled"]);

    grantCredits(runtimeOn, organizationId, 20);
    const resumed = new AiDeferredWorker({ db: repo.db, repo, runtime: runtimeOn });
    const start = Date.now() + 120_000;
    expect(await resumed.processOnce(new Date(start))).toMatchObject({ jobId: firstJob, status: "completed", reason: "succeeded" });
    expect(await resumed.processOnce(new Date(start + 60_000))).toMatchObject({ jobId: secondJob, status: "completed", reason: "succeeded" });
    expect(providerOrder).toEqual([firstCase, secondCase]);
    expect(queueRow(repo, firstJob).attempt_count).toBe(1);
    expect(queueRow(repo, secondJob).attempt_count).toBe(1);
    expect(runtimeOn.credits.balance(organizationId).used).toBe(4);
    repo.db.close();
  });

  it.each([
    { name: "global disable", reason: "ai_disabled" as const },
    { name: "tenant pause", reason: "workspace_ai_paused" as const },
  ])("a $name between lease and dispatch releases the safe lease and restores its attempt", async ({ reason }) => {
    const repo = freshRepo();
    const organizationId = repo.onlyOrganizationId()!;
    const providerCalls: number[] = [];
    const provider: AiProviderExecutor = async (call: AiProviderCall) => {
      const input = call.input as { applicantId: number; requiredFacts: string[] };
      providerCalls.push(input.applicantId);
      return { output: { draft: input.requiredFacts.join(" ") }, usage };
    };
    const runtime = configuredRuntime(repo, provider);
    const applicantId = newCase(repo, organizationId, "Claim Window");
    const jobId = await enqueueDraft(repo, runtime, organizationId, applicantId, `f1-claim-window-${reason}`);
    grantCredits(runtime, organizationId, 20);
    const worker = new AiDeferredWorker({ db: repo.db, repo, runtime });
    const internals = worker as unknown as { claim: (nowIso: string) => unknown };
    const originalClaim = internals.claim.bind(worker);
    internals.claim = (nowIso) => {
      const job = originalClaim(nowIso);
      if (reason === "ai_disabled") runtime.config.enabled = false;
      else repo.setOrganizationSetting(organizationId, "ai_paused", "1");
      return job;
    };

    expect(await worker.processOnce()).toMatchObject({ jobId, status: "queued", reason });
    internals.claim = originalClaim;
    expect(queueRow(repo, jobId)).toMatchObject({
      status: "queued", reason_code: reason, attempt_count: 0, lease_owner: null, lease_until: null, operation_id: null,
    });
    expect(cipherCount(repo, jobId)).toBe(1);
    expect(providerCalls).toEqual([]);
    expect(runtime.credits.balance(organizationId).used).toBe(0);

    if (reason === "ai_disabled") runtime.config.enabled = true;
    else repo.setOrganizationSetting(organizationId, "ai_paused", "0");
    expect(await worker.processOnce(new Date(Date.now() + 60_000))).toMatchObject({ jobId, status: "completed", reason: "succeeded" });
    expect(providerCalls).toEqual([applicantId]);
    expect(runtime.credits.balance(organizationId).used).toBe(2);
    repo.db.close();
  });

  it("a paused tenant is not leased while another tenant runs; both tenants retain isolation and FIFO", async () => {
    const repo = freshRepo();
    const organizationA = repo.onlyOrganizationId()!;
    const organizationB = repo.createOrganization({ name: "F1 Tenant B" }).id;
    seedStarterTemplates(repo, organizationB);
    const calls: number[] = [];
    const provider: AiProviderExecutor = async (call: AiProviderCall) => {
      const input = call.input as { applicantId: number; requiredFacts: string[] };
      calls.push(input.applicantId);
      return { output: { draft: input.requiredFacts.join(" ") }, usage };
    };
    const runtime = configuredRuntime(repo, provider);
    const caseA = newCase(repo, organizationA, "Tenant A Case");
    const caseB = newCase(repo, organizationB, "Tenant B Case");
    const caseBSecond = newCase(repo, organizationB, "Tenant B Second Case");
    const jobA = await enqueueDraft(repo, runtime, organizationA, caseA, "f1-tenant-a");
    const jobB = await enqueueDraft(repo, runtime, organizationB, caseB, "f1-tenant-b");
    const jobBSecond = await enqueueDraft(repo, runtime, organizationB, caseBSecond, "f1-tenant-b-second");
    grantCredits(runtime, organizationA, 20);
    grantCredits(runtime, organizationB, 20);
    const worker = new AiDeferredWorker({ db: repo.db, repo, runtime });

    repo.setOrganizationSetting(organizationA, "ai_paused", "1");
    expect(await worker.processOnce(new Date(Date.now() + 60_000))).toMatchObject({ jobId: jobB, status: "completed" });
    repo.setOrganizationSetting(organizationB, "ai_paused", "1");
    const blockedA = await worker.processOnce(new Date(Date.now() + 120_000));
    expect(blockedA).toMatchObject({ jobId: jobA, status: "queued", reason: "workspace_ai_paused" });
    expect(queueRow(repo, jobA)).toMatchObject({ status: "queued", attempt_count: 0, reason_code: "workspace_ai_paused", lease_owner: null, lease_until: null, operation_id: null });
    expect(cipherCount(repo, jobA)).toBe(1);
    expect(runtime.credits.balance(organizationA).used).toBe(0);
    expect(runtime.credits.balance(organizationB).used).toBe(2);
    expect(calls).toEqual([caseB]);

    repo.setOrganizationSetting(organizationA, "ai_paused", "0");
    expect(await worker.processOnce(new Date(Date.now() + 180_000))).toMatchObject({ jobId: jobA, status: "completed" });
    expect(queueRow(repo, jobBSecond)).toMatchObject({ status: "queued", attempt_count: 0, lease_owner: null, lease_until: null, operation_id: null });
    expect(cipherCount(repo, jobBSecond)).toBe(1);
    expect(runtime.credits.balance(organizationA).used).toBe(2);
    expect(runtime.credits.balance(organizationB).used).toBe(2);
    expect(calls).toEqual([caseB, caseA]);

    repo.setOrganizationSetting(organizationB, "ai_paused", "0");
    expect(await worker.processOnce(new Date(Date.now() + 240_000))).toMatchObject({ jobId: jobBSecond, status: "completed" });
    expect(calls).toEqual([caseB, caseA, caseBSecond]);
    expect(runtime.credits.balance(organizationB).used).toBe(4);
    repo.db.close();
  });

  it("an in-flight draft finishes durably when AI is turned off; the next item stays untouched", async () => {
    const repo = freshRepo();
    const organizationId = repo.onlyOrganizationId()!;
    let runtime: AiRuntime;
    const calls: number[] = [];
    const provider: AiProviderExecutor = async (call: AiProviderCall) => {
      const input = call.input as { applicantId: number; requiredFacts: string[] };
      calls.push(input.applicantId);
      if (calls.length === 1) runtime.config.enabled = false;
      return { output: { draft: input.requiredFacts.join(" ") }, usage };
    };
    runtime = configuredRuntime(repo, provider);
    const firstCase = newCase(repo, organizationId, "In Flight First");
    const secondCase = newCase(repo, organizationId, "In Flight Second");
    const firstJob = await enqueueDraft(repo, runtime, organizationId, firstCase, "f1-midbatch-1");
    const secondJob = await enqueueDraft(repo, runtime, organizationId, secondCase, "f1-midbatch-2");
    grantCredits(runtime, organizationId, 20);
    const worker = new AiDeferredWorker({ db: repo.db, repo, runtime });

    expect(await worker.processOnce()).toMatchObject({ jobId: firstJob, status: "completed", reason: "succeeded" });
    expect(repo.queuedOutbox(firstCase)?.source_ai_operation_id).toBeTruthy();
    expect(runtime.credits.balance(organizationId).used).toBe(2);
    expect(await worker.processOnce()).toMatchObject({ jobId: secondJob, status: "queued", reason: "ai_disabled" });
    expect(queueRow(repo, secondJob)).toMatchObject({ status: "queued", attempt_count: 0, operation_id: null, lease_owner: null, lease_until: null });
    expect(cipherCount(repo, secondJob)).toBe(1);
    expect(providerOrderForRows(repo, firstCase, secondCase)).toEqual(["completed", "queued"]);
    expect(calls).toEqual([firstCase]);

    runtime.config.enabled = true;
    expect(await worker.processOnce(new Date(Date.now() + 60_000))).toMatchObject({ jobId: secondJob, status: "completed" });
    expect(calls).toEqual([firstCase, secondCase]);
    expect(runtime.credits.balance(organizationId).used).toBe(4);
    repo.db.close();
  });
});

function providerOrderForRows(repo: Repo, firstCase: number, secondCase: number): string[] {
  return [firstCase, secondCase].map((caseId) => {
    const row = repo.db.prepare("SELECT status FROM ai_task_queue WHERE source_id=? ORDER BY id LIMIT 1").get(String(caseId)) as { status: string };
    return row.status;
  });
}
