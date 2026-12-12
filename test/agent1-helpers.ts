/** Shared synthetic-only fixtures for Agent 1 runtime v2 tests. */
import type { AiProviderExecutor, AiTask } from "../src/ai/gateway";
import { createAiRuntime, parseAiDeploymentConfig, type AiRuntime } from "../src/ai/policy";
import type { Repo } from "../src/db/repo";
import type { AiUsageHooks } from "../src/ai/usage-hooks";

export const TEST_TERMS = {
  approved: true,
  purpose: "synthetic gateway wiring test — not a live provider approval",
  effectiveDate: "2026-12-12",
  termsVersion: "synthetic-test-v1",
  zeroDataRetention: true,
} as const;

export function testProviderPolicies(providers: string[] = ["test-provider"]): Record<string, unknown> {
  return Object.fromEntries(providers.map((provider) => [provider, {
    ...TEST_TERMS,
    ...(provider === "groq" ? { previewAccepted: true } : {}),
  }]));
}

export function testTask(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    provider: "test-provider",
    model: "synthetic-model",
    promptVersion: "agent1-prompt-v1",
    pipelineVersion: "agent1-pipeline-v1",
    customerCredits: 2,
    customerCreditCurrency: "KES",
    providerCurrency: "KES",
    worstCaseCostMinor: 5,
    maxInputBytes: 20_000,
    maxOutputTokens: 500,
    timeoutMs: 1_000,
    ...overrides,
  };
}

export function testDeploymentJson(tasks: Partial<Record<AiTask, Record<string, unknown>>>, providers?: string[]): string {
  const providerNames = providers ?? [...new Set(Object.values(tasks).flatMap((task) => [
    String(task?.provider ?? "test-provider"),
    ...(task?.fallback && typeof task.fallback === "object" ? [String((task.fallback as Record<string, unknown>).provider ?? "test-provider")] : []),
  ]))];
  return JSON.stringify({
    policy: {
      enabled: true,
      ownerApproved: true,
      providerPricesVerified: true,
      providerBudgetCurrency: "KES",
      maxProviderRequestsPerDay: 100,
      maxProviderRequestsPerOrganizationPerDay: 50,
      maxInputBytesPerDay: 2_000_000,
      maxOutputTokensPerDay: 100_000,
      maxConcurrentGlobal: 20,
      maxConcurrentPerOrganization: 10,
      maxDailyProviderSpendMinor: 100_000,
      tasks,
    },
    creditPolicy: { approved: true, allocationOrder: "expiry_then_included_then_purchased", currency: "KES" },
    providerPolicies: testProviderPolicies(providerNames),
  });
}

export function testRuntime(repo: Repo, tasks: Partial<Record<AiTask, Record<string, unknown>>>,
  providers: Map<string, AiProviderExecutor>, hooks?: AiUsageHooks): AiRuntime {
  return createAiRuntime({
    db: repo.db,
    config: parseAiDeploymentConfig(testDeploymentJson(tasks)),
    providers,
    ...(hooks ? { usageHooks: hooks } : {}),
  });
}

export function grantCredits(runtime: AiRuntime, organizationId: number, credits = 200): void {
  runtime.credits.grant({
    organizationId,
    businessKey: `agent1-test-credits-${organizationId}-${Date.now()}-${Math.random()}`,
    credits,
    currency: "KES",
    sourceType: "included",
    actor: { kind: "system" },
  });
}

export function fakeExecutor(output: unknown, usage: Record<string, unknown> = {
  inputTokens: 20, outputTokens: 10, actualCostMinor: 2, costCurrency: "KES",
}): AiProviderExecutor {
  return async () => ({ output, usage: usage as never });
}
