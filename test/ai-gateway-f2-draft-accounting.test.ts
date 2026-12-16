/**
 * F2 regression coverage: durable reply output and credit settlement are atomic.
 * All model results are synthetic local stubs; no live provider calls or spend.
 */
import { describe, expect, it } from "vitest";
import { freshRepo } from "./helpers";
import { grantCredits, testRuntime, testTask } from "./agent1-helpers";
import { AiDeferredWorker } from "../src/ai/deferred";
import { authorizedAiSystemContext, type AiProviderCall, type AiProviderExecutor } from "../src/ai/gateway";
import type { AiRuntime } from "../src/ai/policy";
import { buildReplyDraftInput, draftAiReply, type ReplyDraftInput } from "../src/ai/reply-draft";
import type { Repo } from "../src/db/repo";

const usage = { inputTokens: 10, outputTokens: 14, actualCostMinor: 2, costCurrency: "KES" };
const systemContext = (organizationId: number) => authorizedAiSystemContext({
  organizationId, actor: "system", source: "authorized_system_job", tenantResolved: true,
});
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Fixture = {
  repo: Repo;
  runtime: AiRuntime;
  organizationId: number;
  applicantId: number;
  input: ReplyDraftInput;
  providerCalls: () => number;
};

function fixture(options: {
  beforeProviderReturn?: (repo: Repo, applicantId: number, call: AiProviderCall) => void | Promise<void>;
  providerDelayMs?: number;
} = {}): Fixture {
  const repo = freshRepo();
  const organizationId = repo.onlyOrganizationId()!;
  const applicant = repo.createCase({
    emailAddress: "f2-contact@example.test",
    threadId: "f2-thread",
    organizationId,
    fullName: "F2 Contact",
  });
  const input = buildReplyDraftInput(repo, applicant.id, organizationId, "status_answer");
  let calls = 0;
  const provider: AiProviderExecutor = async (call) => {
    calls += 1;
    await options.beforeProviderReturn?.(repo, applicant.id, call);
    if (options.providerDelayMs) await delay(options.providerDelayMs);
    const request = call.input as { requiredFacts: string[] };
    return { output: { draft: request.requiredFacts.join(" ") }, usage };
  };
  const runtime = testRuntime(repo, { draft_reply: testTask() }, new Map([["test-provider", provider]]));
  return { repo, runtime, organizationId, applicantId: applicant.id, input, providerCalls: () => calls };
}

async function queueReply(f: Fixture, key: string): Promise<number> {
  const result = await draftAiReply(f.runtime, {
    repo: f.repo,
    context: systemContext(f.organizationId),
    idempotencyKey: key,
    input: f.input,
  });
  expect(result.status).toBe("queued");
  if (result.status !== "queued") throw new Error("expected no-credit fixture to queue");
  return result.queueId;
}

function outboxCount(repo: Repo, applicantId: number): number {
  return Number((repo.db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE applicant_id=?").get(applicantId) as { n: number }).n);
}

function settleCount(repo: Repo, organizationId: number): number {
  return Number((repo.db.prepare("SELECT COUNT(*) AS n FROM ai_credit_ledger WHERE organization_id=? AND entry_type='settle'")
    .get(organizationId) as { n: number }).n);
}

function operation(repo: Repo, organizationId: number): { operation_id: string; status: string; customer_credits_settled: number } {
  return repo.db.prepare(`SELECT operation_id,status,customer_credits_settled FROM ai_operations
    WHERE organization_id=? ORDER BY id DESC LIMIT 1`).get(organizationId) as never;
}

describe("AI gateway F2 — draft write and charge commit together", () => {
  it("queued job with two racing workers creates one durable approval draft and one net charge", async () => {
    const f = fixture({ providerDelayMs: 15 });
    const key = "f2-happy-race-001";
    const jobId = await queueReply(f, key);
    grantCredits(f.runtime, f.organizationId, 20);
    const firstWorker = new AiDeferredWorker({ db: f.repo.db, repo: f.repo, runtime: f.runtime, leaseOwner: "f2-worker-a" });
    const secondWorker = new AiDeferredWorker({ db: f.repo.db, repo: f.repo, runtime: f.runtime, leaseOwner: "f2-worker-b" });

    const results = await Promise.all([firstWorker.processOnce(), secondWorker.processOnce()]);
    expect(results.filter((result) => result.status === "completed")).toHaveLength(1);
    expect(results.filter((result) => result.status === "idle")).toHaveLength(1);
    expect(f.providerCalls()).toBe(1);
    expect(outboxCount(f.repo, f.applicantId)).toBe(1);
    expect(f.repo.queuedOutbox(f.applicantId)).toMatchObject({ needs_approval: 1 });
    expect(f.runtime.credits.balance(f.organizationId).used).toBe(2);
    expect(settleCount(f.repo, f.organizationId)).toBe(1);
    expect(f.repo.db.prepare("SELECT status,attempt_count,lease_owner,lease_until FROM ai_task_queue WHERE id=?").get(jobId))
      .toMatchObject({ status: "completed", attempt_count: 1, lease_owner: null, lease_until: null });

    // An at-least-once request replay sees the already committed operation;
    // its persistence callback is not invoked and neither artifact nor charge duplicates.
    const replay = await draftAiReply(f.runtime, {
      repo: f.repo,
      context: systemContext(f.organizationId),
      idempotencyKey: key,
      input: f.input,
    });
    expect(replay).toMatchObject({ status: "duplicate", priorStatus: "succeeded" });
    expect(f.providerCalls()).toBe(1);
    expect(outboxCount(f.repo, f.applicantId)).toBe(1);
    expect(f.runtime.credits.balance(f.organizationId).used).toBe(2);
    expect(settleCount(f.repo, f.organizationId)).toBe(1);
    f.repo.db.close();
  });

  it("source deleted after provider return releases credits exactly once and leaves no draft or lease", async () => {
    const f = fixture({ beforeProviderReturn: (repo, applicantId) => repo.deleteApplicantFull(applicantId) });
    const jobId = await queueReply(f, "f2-source-vanished-001");
    grantCredits(f.runtime, f.organizationId, 20);
    const worker = new AiDeferredWorker({ db: f.repo.db, repo: f.repo, runtime: f.runtime });

    const result = await worker.processOnce();
    expect(result).toMatchObject({ jobId, status: "completed", reason: "draft_source_deleted" });
    expect(f.providerCalls()).toBe(1);
    expect(f.repo.getApplicant(f.applicantId)).toBeUndefined();
    expect(outboxCount(f.repo, f.applicantId)).toBe(0);
    expect(f.runtime.credits.balance(f.organizationId)).toMatchObject({ used: 0, reserved: 0 });
    expect(settleCount(f.repo, f.organizationId)).toBe(0);
    expect(f.repo.db.prepare("SELECT entry_type FROM ai_credit_ledger WHERE organization_id=? AND operation_id=(SELECT operation_id FROM ai_task_queue WHERE id=?)")
      .all(f.organizationId, jobId)).toEqual([{ entry_type: "reserve" }, { entry_type: "release" }]);
    expect(f.repo.db.prepare("SELECT status,customer_credits_settled FROM ai_operations WHERE operation_id=(SELECT operation_id FROM ai_task_queue WHERE id=?)")
      .get(jobId)).toEqual({ status: "no_result", customer_credits_settled: 0 });
    expect(f.repo.db.prepare("SELECT status,lease_owner,lease_until FROM ai_task_queue WHERE id=?").get(jobId))
      .toMatchObject({ status: "completed", lease_owner: null, lease_until: null });
    expect(f.repo.db.prepare("SELECT COUNT(*) AS n FROM ai_deferred_inputs WHERE job_id=?").get(jobId)).toEqual({ n: 0 });
    f.repo.db.close();
  });

  it("retry after a crash following provider return but before draft write is duplicate-safe", async () => {
    const f = fixture();
    grantCredits(f.runtime, f.organizationId, 20);
    const internals = f.runtime.gateway as unknown as { finishSuccess: (...args: unknown[]) => void };
    const original = internals.finishSuccess.bind(f.runtime.gateway);
    internals.finishSuccess = () => { throw new Error("synthetic crash after provider return, before draft write"); };
    try {
      await expect(draftAiReply(f.runtime, {
        repo: f.repo, context: systemContext(f.organizationId), idempotencyKey: "f2-crash-before-write-001", input: f.input,
      })).rejects.toThrow("synthetic crash");
    } finally {
      internals.finishSuccess = original;
    }
    expect(outboxCount(f.repo, f.applicantId)).toBe(0);
    expect(f.runtime.credits.balance(f.organizationId).used).toBe(0);
    expect(f.runtime.gateway.markStaleOperationsUncertain(new Date(Date.now() + 600_000))).toBe(1);

    const retry = await draftAiReply(f.runtime, {
      repo: f.repo, context: systemContext(f.organizationId), idempotencyKey: "f2-crash-before-write-001", input: f.input,
    });
    expect(retry).toMatchObject({ status: "duplicate", priorStatus: "uncertain" });
    expect(f.providerCalls()).toBe(1);
    expect(outboxCount(f.repo, f.applicantId)).toBe(0);
    expect(f.runtime.credits.balance(f.organizationId).used).toBe(0);
    expect(settleCount(f.repo, f.organizationId)).toBe(0);
    f.repo.db.close();
  });

  it("a crash after draft write but before settlement rolls both back; retry cannot duplicate", async () => {
    const f = fixture();
    grantCredits(f.runtime, f.organizationId, 20);
    const ledger = f.runtime.credits as unknown as { settle: (...args: unknown[]) => unknown };
    const original = ledger.settle.bind(f.runtime.credits);
    ledger.settle = () => { throw new Error("synthetic crash after draft write, before settlement"); };
    try {
      await expect(draftAiReply(f.runtime, {
        repo: f.repo, context: systemContext(f.organizationId), idempotencyKey: "f2-crash-before-settle-001", input: f.input,
      })).rejects.toThrow("synthetic crash");
    } finally {
      ledger.settle = original;
    }
    expect(outboxCount(f.repo, f.applicantId)).toBe(0);
    expect(f.runtime.credits.balance(f.organizationId).used).toBe(0);
    expect(f.runtime.gateway.markStaleOperationsUncertain(new Date(Date.now() + 600_000))).toBe(1);

    const retry = await draftAiReply(f.runtime, {
      repo: f.repo, context: systemContext(f.organizationId), idempotencyKey: "f2-crash-before-settle-001", input: f.input,
    });
    expect(retry).toMatchObject({ status: "duplicate", priorStatus: "uncertain" });
    expect(f.providerCalls()).toBe(1);
    expect(outboxCount(f.repo, f.applicantId)).toBe(0);
    expect(f.runtime.credits.balance(f.organizationId).used).toBe(0);
    expect(settleCount(f.repo, f.organizationId)).toBe(0);
    f.repo.db.close();
  });

  it("a crash after settlement but before the response preserves exactly one draft and charge", async () => {
    const f = fixture();
    grantCredits(f.runtime, f.organizationId, 20);
    const internals = f.runtime.gateway as unknown as { finishSuccess: (...args: unknown[]) => void };
    const original = internals.finishSuccess.bind(f.runtime.gateway);
    internals.finishSuccess = (...args: unknown[]) => {
      original(...args);
      throw new Error("synthetic crash after settlement, before response");
    };
    try {
      await expect(draftAiReply(f.runtime, {
        repo: f.repo, context: systemContext(f.organizationId), idempotencyKey: "f2-crash-after-settle-001", input: f.input,
      })).rejects.toThrow("synthetic crash");
    } finally {
      internals.finishSuccess = original;
    }
    expect(outboxCount(f.repo, f.applicantId)).toBe(1);
    expect(f.runtime.credits.balance(f.organizationId).used).toBe(2);
    expect(settleCount(f.repo, f.organizationId)).toBe(1);
    expect(operation(f.repo, f.organizationId)).toMatchObject({ status: "succeeded", customer_credits_settled: 2 });

    const retry = await draftAiReply(f.runtime, {
      repo: f.repo, context: systemContext(f.organizationId), idempotencyKey: "f2-crash-after-settle-001", input: f.input,
    });
    expect(retry).toMatchObject({ status: "duplicate", priorStatus: "succeeded" });
    expect(f.providerCalls()).toBe(1);
    expect(outboxCount(f.repo, f.applicantId)).toBe(1);
    expect(f.runtime.credits.balance(f.organizationId).used).toBe(2);
    expect(settleCount(f.repo, f.organizationId)).toBe(1);
    f.repo.db.close();
  });
});
