/**
 * Immutable, tenant-scoped usage facts for Agent 2's real usage and capacity
 * reporting. Hooks are observational: they never mutate the credit ledger and
 * never infer zero cost from an unknown provider outcome.
 */
export interface AiUsageHookEvent {
  organizationId: number;
  operationId: string;
  task: string;
  provider: string;
  model: string;
  promptVersion: string;
  pipelineVersion: string;
  pricingVersion: string;
  customerCredits: number;
  currency: string;
  usageState: "known" | "unknown";
  providerCostMinor: number | null;
  outcome: "settled" | "released" | "uncertain";
  reasonCode: string;
  at: string;
}

export interface AiUsageHooks {
  emit(event: AiUsageHookEvent): void;
}

/** In-memory collector for tests and optional in-process subscribers. */
export class CollectingAiUsageHooks implements AiUsageHooks {
  readonly events: AiUsageHookEvent[] = [];
  emit(event: AiUsageHookEvent): void {
    this.events.push(Object.freeze({ ...event }));
  }
}
