import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDb } from "../src/db/db";
import { Repo } from "../src/db/repo";
import { AiCreditLedger, type CreditPolicy } from "../src/ai/credits";
import {
  AiGateway, AiGatewayDisabledError, AiProviderFailure, authorizedAiSystemContext,
  type AiProviderExecutor, type AiRuntimePolicy, type ApprovedTaskPolicy,
} from "../src/ai/gateway";
import { createAiRuntime, parseAiDeploymentConfig } from "../src/ai/policy";
import { previewWorkflow, type WorkflowDefinition, type WorkflowPreviewInput } from "../src/ai/workflow";

const CREDIT_POLICY: CreditPolicy = {
  approved: true,
  allocationOrder: "expiry_then_included_then_purchased",
  currency: "KES",
};

function taskPolicy(overrides: Partial<ApprovedTaskPolicy> = {}): ApprovedTaskPolicy {
  return {
    provider: "test-provider",
    model: "test-model",
    promptVersion: "prompt-v1",
    pipelineVersion: "pipeline-v1",
    customerCredits: 2,
    customerCreditCurrency: "KES",
    providerCurrency: "KES",
    worstCaseCostMinor: 10,
    maxInputBytes: 20_000,
    maxOutputTokens: 50,
    timeoutMs: 5_000,
    ...overrides,
  };
}

function runtimePolicy(options: {
  task?: ApprovedTaskPolicy;
  maxOutputTokensPerDay?: number;
} = {}): AiRuntimePolicy {
  return {
    enabled: true,
    ownerApproved: true,
    providerPricesVerified: true,
    providerBudgetCurrency: "KES",
    maxProviderRequestsPerDay: 100,
    maxProviderRequestsPerOrganizationPerDay: 100,
    maxInputBytesPerDay: 2_000_000,
    maxOutputTokensPerDay: options.maxOutputTokensPerDay ?? 100_000,
    maxConcurrentGlobal: 100,
    maxConcurrentPerOrganization: 20,
    maxDailyProviderSpendMinor: 100_000,
    tasks: { classify_intent: options.task ?? taskPolicy() },
  };
}

function approvedDeploymentJson(): string {
  return JSON.stringify({
    policy: {
      ...runtimePolicy(),
      tasks: { classify_intent: taskPolicy() },
    },
    creditPolicy: CREDIT_POLICY,
    providerPolicies: {
      "test-provider": { approved: true, purpose: "synthetic gateway test", effectiveDate: "2026-12-12", termsVersion: "synthetic-test-v1", zeroDataRetention: true },
      "secondary-provider": { approved: true, purpose: "synthetic fallback test", effectiveDate: "2026-12-12", termsVersion: "synthetic-test-v1", zeroDataRetention: true },
    },
  });
}

let repo: Repo;
let organizationId: number;
let context: ReturnType<typeof authorizedAiSystemContext>;
let credits: AiCreditLedger;

beforeEach(() => {
  repo = new Repo(openDb(":memory:"));
  organizationId = repo.createOrganization({ name: "AI runtime test workspace" }).id;
  context = authorizedAiSystemContext({ organizationId, actor: "system", source: "authorized_system_job", tenantResolved: true });
  credits = new AiCreditLedger(repo.db, CREDIT_POLICY);
});

afterEach(() => repo.db.close());

function grant(creditsToGrant = 20): void {
  credits.grant({
    organizationId,
    businessKey: `test-grant-${organizationId}`,
    credits: creditsToGrant,
    currency: "KES",
    sourceType: "included",
    actor: { kind: "system" },
  });
}

function request(idempotencyKey: string, input: unknown = { subject: "Help", categories: ["general"], hasAttachments: false }) {
  return {
    context,
    task: "classify_intent" as const,
    idempotencyKey,
    input,
    validateOutput: (value: unknown) => {
      if (!value || typeof value !== "object" || Array.isArray(value)) return null;
      const item = value as Record<string, unknown>;
      return typeof item.label === "string" && typeof item.confidence === "number"
        ? { label: item.label, confidence: item.confidence }
        : null;
    },
  };
}

function successExecutor(calls: string[] = []): AiProviderExecutor {
  return async (call) => {
    calls.push(call.operationId);
    return {
      output: { label: "general", confidence: 0.91 },
      usage: { inputTokens: 18, outputTokens: 7, actualCostMinor: 4, costCurrency: "KES" },
    };
  };
}

describe("AI runtime policy and gateway", () => {
  it("fails closed on missing, malformed, unknown-field and zero-budget deployment policy", () => {
    expect(parseAiDeploymentConfig(undefined).enabled).toBe(false);
    expect(parseAiDeploymentConfig("not-json").enabled).toBe(false);
    const valid = parseAiDeploymentConfig(approvedDeploymentJson());
    expect(valid.enabled).toBe(true);

    const extra = JSON.parse(approvedDeploymentJson()) as Record<string, unknown>;
    (extra.policy as Record<string, unknown>).allowAllTools = true;
    expect(parseAiDeploymentConfig(JSON.stringify(extra)).enabled).toBe(false);

    const zeroBudget = JSON.parse(approvedDeploymentJson()) as Record<string, unknown>;
    (zeroBudget.policy as Record<string, unknown>).maxOutputTokensPerDay = 0;
    expect(parseAiDeploymentConfig(JSON.stringify(zeroBudget)).enabled).toBe(false);
  });

  it("does not dispatch or persist input when the default deployment policy is disabled", async () => {
    let providerCalls = 0;
    const runtime = createAiRuntime({
      db: repo.db,
      config: parseAiDeploymentConfig(undefined),
      providers: new Map([["test-provider", async () => {
        providerCalls += 1;
        return { output: { label: "general", confidence: 0.9 }, usage: { inputTokens: 1, outputTokens: 1 } };
      }]]),
    });
    await expect(runtime.gateway.run(request("disabled-policy", { subject: "PRIVATE INPUT", body: "never stored" })))
      .rejects.toBeInstanceOf(AiGatewayDisabledError);
    expect(providerCalls).toBe(0);
    expect((repo.db.prepare(`SELECT COUNT(*) AS n FROM ai_operations WHERE organization_id=?`).get(organizationId) as { n: number }).n).toBe(0);
    expect((repo.db.prepare(`SELECT COUNT(*) AS n FROM ai_task_queue WHERE organization_id=?`).get(organizationId) as { n: number }).n).toBe(0);
  });

  it("settles one successful operation once and returns an idempotent duplicate on replay", async () => {
    grant();
    const calls: string[] = [];
    const gateway = new AiGateway(repo.db, credits, runtimePolicy(), new Map([["test-provider", successExecutor(calls)]]));

    const result = await gateway.run(request("case-1:classification"));
    expect(result.status).toBe("succeeded");
    expect(calls).toHaveLength(1);
    expect(credits.balance(organizationId).available).toBe(18);
    expect(credits.balance(organizationId).used).toBe(2);

    const duplicate = await gateway.run(request("case-1:classification"));
    expect(duplicate).toMatchObject({ status: "duplicate", priorStatus: "succeeded" });
    expect(calls).toHaveLength(1);
    expect((repo.db.prepare("SELECT COUNT(*) AS n FROM ai_credit_ledger WHERE organization_id=? AND entry_type='settle'")
      .get(organizationId) as { n: number }).n).toBe(1);
  });

  it("aborts a hung provider at the task deadline and keeps credits held as uncertain", async () => {
    grant();
    const observedSignal: { current?: AbortSignal } = {};
    const hangingExecutor: AiProviderExecutor = async (call) => {
      observedSignal.current = call.signal;
      return new Promise<never>(() => undefined);
    };
    const gateway = new AiGateway(repo.db, credits, runtimePolicy({ task: taskPolicy({ timeoutMs: 25 }) }),
      new Map([["test-provider", hangingExecutor]]));

    const result = await gateway.run(request("provider-timeout"));
    expect(result.status).toBe("uncertain");
    expect(observedSignal.current?.aborted).toBe(true);
    expect(credits.balance(organizationId)).toMatchObject({ available: 18, reserved: 2 });
    expect(repo.db.prepare("SELECT status FROM ai_operations WHERE organization_id=?").get(organizationId))
      .toEqual({ status: "uncertain" });
    expect(repo.db.prepare("SELECT status FROM ai_credit_reservations WHERE organization_id=?").get(organizationId))
      .toEqual({ status: "uncertain" });
    expect(repo.db.prepare("SELECT status FROM ai_provider_attempts WHERE organization_id=?").get(organizationId))
      .toEqual({ status: "timeout" });
  });

  it("queues only metadata when the monthly plan request cap is reached", async () => {
    grant();
    const calls: string[] = [];
    const gateway = new AiGateway(repo.db, credits, runtimePolicy(), new Map([["test-provider", successExecutor(calls)]]), () => false, 1);
    expect((await gateway.run(request("first"))).status).toBe("succeeded");

    const privateInput = { subject: "PRIVATE SUBJECT NOT TO PERSIST", body: "PRIVATE BODY NOT TO PERSIST" };
    const held = await gateway.run(request("second", privateInput));
    expect(held).toMatchObject({ status: "queued", reasonCode: "monthly_requests" });
    expect(calls).toHaveLength(1);
    const queue = gateway.queuedTasks(organizationId);
    expect(queue).toHaveLength(1);
    expect(queue[0]).toMatchObject({ status: "queued", reason_code: "monthly_requests" });
    expect(JSON.stringify(queue[0])).not.toContain("PRIVATE");
    expect(repo.db.prepare("PRAGMA table_info(ai_task_queue)").all().map((row: any) => row.name)).not.toContain("input_json");
  });

  it("enforces the per-workspace concurrency cap and queues metadata-only overflow", async () => {
    grant(100);
    let active = 0;
    let peakActive = 0;
    let calls = 0;
    const delayedExecutor: AiProviderExecutor = async () => {
      calls += 1;
      active += 1;
      peakActive = Math.max(peakActive, active);
      try {
        await new Promise((resolve) => setTimeout(resolve, 25));
        return { output: { label: "general", confidence: 0.9 }, usage: { inputTokens: 8, outputTokens: 5, actualCostMinor: 1, costCurrency: "KES" } };
      } finally {
        active -= 1;
      }
    };
    const policy = runtimePolicy();
    policy.maxConcurrentGlobal = 2;
    policy.maxConcurrentPerOrganization = 2;
    const gateway = new AiGateway(repo.db, credits, policy, new Map([["test-provider", delayedExecutor]]));

    const results = await Promise.all(Array.from({ length: 12 }, (_, index) =>
      gateway.run(request(`concurrency-${index}`, { subject: `PRIVATE-CONCURRENCY-${index}`, body: "do not persist" }))));
    expect(peakActive).toBe(2);
    expect(calls).toBe(2);
    expect(results.filter((result) => result.status === "succeeded")).toHaveLength(2);
    expect(results.filter((result) => result.status === "queued")).toHaveLength(10);
    expect(gateway.queuedTasks(organizationId)).toHaveLength(10);
    expect(JSON.stringify(gateway.queuedTasks(organizationId))).not.toContain("PRIVATE-CONCURRENCY");
  });

  it("reserves both provider attempts up front and charges customer credits once on a permitted fallback", async () => {
    grant();
    const fallbackTask = taskPolicy({
      fallback: { provider: "secondary-provider", model: "secondary-model", worstCaseCostMinor: 5, reason: "rate_limited" },
    });
    const policy = runtimePolicy({ task: fallbackTask });
    const calls: string[] = [];
    const providers = new Map<string, AiProviderExecutor>([
      ["test-provider", async () => { calls.push("primary"); throw new AiProviderFailure("rate_limited", "provider_rate_limited"); }],
      ["secondary-provider", async () => {
        calls.push("fallback");
        return { output: { label: "general", confidence: 0.9 }, usage: { inputTokens: 12, outputTokens: 6, actualCostMinor: 3, costCurrency: "KES" } };
      }],
    ]);
    const gateway = new AiGateway(repo.db, credits, policy, providers);

    const result = await gateway.run(request("fallback-on-rate-limit"));
    expect(result.status).toBe("succeeded");
    expect(calls).toEqual(["primary", "fallback"]);
    expect((repo.db.prepare("SELECT COUNT(*) AS n FROM ai_provider_attempts WHERE organization_id=?")
      .get(organizationId) as { n: number }).n).toBe(2);
    expect(repo.db.prepare("SELECT status,reserved_cost_minor,actual_cost_minor,request_units FROM ai_provider_budget_reservations WHERE organization_id=?")
      .get(organizationId)).toMatchObject({ status: "unknown", reserved_cost_minor: 15, actual_cost_minor: null, request_units: 0 });
    expect((repo.db.prepare("SELECT COUNT(*) AS n FROM ai_usage_events WHERE organization_id=?")
      .get(organizationId) as { n: number }).n).toBe(2);
    expect((repo.db.prepare("SELECT SUM(credits_amount) AS n FROM ai_credit_ledger WHERE organization_id=? AND entry_type='settle'")
      .get(organizationId) as { n: number }).n).toBe(2);
  });

  it("uses the full output-token cap when provider output usage is missing", async () => {
    grant();
    let calls = 0;
    const partialUsage: AiProviderExecutor = async () => {
      calls += 1;
      return { output: { label: "general", confidence: 0.9 }, usage: { inputTokens: 8, outputTokens: null } };
    };
    const gateway = new AiGateway(repo.db, credits, runtimePolicy({ maxOutputTokensPerDay: 50 }), new Map([["test-provider", partialUsage]]));
    expect((await gateway.run(request("partial-usage-1"))).status).toBe("succeeded");
    expect((await gateway.run(request("partial-usage-2"))).status).toBe("queued");
    expect(calls).toBe(1);
    expect(repo.db.prepare("SELECT usage_state,output_tokens FROM ai_provider_attempts WHERE organization_id=?")
      .get(organizationId)).toEqual({ usage_state: "unknown", output_tokens: null });
  });

  it("holds credits and provider capacity when an expired lease may have reached a provider", () => {
    grant();
    const now = new Date("2026-12-11T10:00:00.000Z");
    const operationId = "operation-expired-running";
    repo.db.prepare(`INSERT INTO ai_operations
      (operation_id,organization_id,task,idempotency_key,status,provider,model,pipeline_version,prompt_version,actor_kind,
       input_bytes,max_output_tokens,usage_state,customer_credit_currency,created_at)
      VALUES (?,?,? ,?,'reserved','test-provider','test-model','pipeline-v1','prompt-v1','system',0,50,'unknown','KES',?)`)
      .run(operationId, organizationId, "classify_intent", "classify_intent:expired", now.toISOString());
    credits.reserve({
      organizationId, operationId, businessKey: `ai:${operationId}`, credits: 3, currency: "KES",
      now, expiresAt: new Date(now.getTime() + 1_000),
    });
    repo.db.prepare("UPDATE ai_operations SET status='running',started_at=? WHERE operation_id=?").run(now.toISOString(), operationId);

    const afterLease = new Date(now.getTime() + 2_000);
    credits.expireCredits(organizationId, afterLease);
    expect(credits.getReservation(organizationId, operationId)?.status).toBe("uncertain");
    expect(credits.balance(organizationId, afterLease)).toMatchObject({ reserved: 3, available: 17 });
    expect(repo.db.prepare("SELECT status FROM ai_operations WHERE operation_id=?").get(operationId)).toEqual({ status: "uncertain" });

    const gateway = new AiGateway(repo.db, credits, runtimePolicy(), new Map());
    gateway.reconcile({
      organizationId, operationId, outcome: "no_result", actor: { kind: "system" }, reasonCode: "provider_checked_no_result",
    });
    expect(credits.balance(organizationId, afterLease).reserved).toBe(0);
    expect(credits.balance(organizationId, afterLease).available).toBe(20);
    expect(repo.db.prepare("SELECT status FROM ai_operations WHERE operation_id=?").get(operationId)).toEqual({ status: "no_result" });
    expect((repo.db.prepare("SELECT COUNT(*) AS n FROM ai_operation_reconciliations WHERE operation_id=?")
      .get(operationId) as { n: number }).n).toBe(1);
  });
});

describe("deterministic workflow preview", () => {
  const definition: WorkflowDefinition = {
    schemaVersion: "workflow-rules-v1",
    name: "Case-type precedence",
    conflictPolicy: "review",
    rules: [
      { name: "Global draft", priority: 0, kind: "response", conditions: [{ field: "always", value: true }], actions: [{ kind: "draft", templateKey: "general" }] },
      { name: "Vendor review", priority: 50, kind: "response", caseTypeCode: "VENDOR", conditions: [{ field: "always", value: true }], actions: [{ kind: "review" }] },
      { name: "Other-type route", priority: 0, kind: "response", caseTypeCode: "OTHER", conditions: [{ field: "always", value: true }], actions: [{ kind: "route", queue: "billing" }] },
    ],
  };
  const input: WorkflowPreviewInput = {
    organizationId: 4,
    caseTypeCode: "VENDOR",
    kind: "response",
    senderState: "known",
    subject: "Status",
    body: "Checking in",
    hasAttachments: false,
    category: "general_enquiry",
    bodyIsRef: false,
    intakeSignals: "open",
    docsState: "empty",
    docsOnFile: 0,
  };

  it("filters case-type-specific rules and gives the selected type precedence over global rules", () => {
    const preview = previewWorkflow(definition, input, 3);
    expect(preview).toMatchObject({ outcome: "matched", matchedRules: ["Vendor review"], version: 3, canSend: false });
    expect(preview.actions).toEqual([{ kind: "review" }]);
    expect(preview.reason).toContain("no email was sent");

    const other = previewWorkflow(definition, { ...input, caseTypeCode: "OTHER" });
    expect(other.matchedRules).toEqual(["Other-type route"]);
  });
});
