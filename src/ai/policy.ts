import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { runtimeCreditLedger } from "../billing/credit-terms";
import { SUBSCRIPTION_PLAN } from "../billing/plans";
import { enforcePlanLimits } from "../billing/usage";
import { AiCreditLedger, type CreditAllocationOrder, type CreditPolicy } from "./credits";
import { AiGateway, type AiProviderExecutor, type AiProviderRegistry, type AiRuntimePolicy } from "./gateway";
import { parseProviderPolicies, providerPolicyApproved, type ProviderPolicyMap } from "./provider-policy";
import { approvedModelCapability, isProductionProvider } from "./providers/models";
import type { AiUsageHooks } from "./usage-hooks";

export interface AiDeploymentConfig {
  policy: AiRuntimePolicy;
  creditPolicy: CreditPolicy;
  providerPolicies: ProviderPolicyMap;
  /** Stable digest of customer credit policy and per-task prices for deferred replay. */
  pricingVersion: string;
  enabled: boolean;
  disabledReason: string | null;
}

export interface AiRuntime {
  readonly config: AiDeploymentConfig;
  readonly credits: AiCreditLedger;
  readonly gateway: AiGateway;
  readonly providers: AiProviderRegistry;
  readonly usageHooks?: AiUsageHooks;
}

const ALLOCATION_ORDERS: CreditAllocationOrder[] = [
  "expiry_then_included_then_purchased",
  "expiry_then_purchased_then_included",
];
const TASK_KEYS = ["compile_workflow", "classify_intent", "extract_unresolved_fields", "draft_reply"] as const;
const POLICY_KEYS = [
  "enabled", "ownerApproved", "providerPricesVerified", "providerBudgetCurrency",
  "maxProviderRequestsPerDay", "maxProviderRequestsPerOrganizationPerDay", "maxInputBytesPerDay",
  "maxOutputTokensPerDay", "maxConcurrentGlobal", "maxConcurrentPerOrganization", "maxDailyProviderSpendMinor", "tasks",
];
const DEPLOYMENT_KEYS = ["policy", "creditPolicy", "providerPolicies"];

function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
function hasOnlyKeys(value: Record<string, unknown>, keys: string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}
function safeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER;
}
function safeCurrency(value: unknown): value is string { return typeof value === "string" && /^[A-Z]{3}$/.test(value); }
function safeVersionText(value: unknown, max = 120): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.trim().length <= max && !/[\r\n\0]/.test(value);
}
function safeProvider(value: unknown): value is string {
  return typeof value === "string" && /^[a-z][a-z0-9_-]{0,39}$/.test(value);
}
function safeModel(value: unknown): value is string {
  // Exact production IDs include provider namespaces such as openai/gpt-oss-20b.
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:\/-]{0,119}$/.test(value);
}

function disabledConfig(reason: string): AiDeploymentConfig {
  const policy: AiRuntimePolicy = {
    enabled: false,
    ownerApproved: false,
    providerPricesVerified: false,
    providerBudgetCurrency: "XXX",
    maxProviderRequestsPerDay: 0,
    maxProviderRequestsPerOrganizationPerDay: 0,
    maxInputBytesPerDay: 0,
    maxOutputTokensPerDay: 0,
    maxConcurrentGlobal: 0,
    maxConcurrentPerOrganization: 0,
    maxDailyProviderSpendMinor: 0,
    tasks: {},
  };
  return {
    policy,
    creditPolicy: { approved: false, currency: "XXX" },
    providerPolicies: new Map(),
    pricingVersion: "disabled",
    enabled: false,
    disabledReason: reason,
  };
}

function taskRouteApproved(providerPolicies: ProviderPolicyMap, provider: string, model: string, task: (typeof TASK_KEYS)[number]): boolean {
  if (!providerPolicyApproved(providerPolicies, provider)) return false;
  // Synthetic providers are usable only through an injected registry in tests;
  // production provider adapters are pinned to exact model IDs and capabilities.
  if (!isProductionProvider(provider)) return true;
  return approvedModelCapability(provider, model, task, providerPolicies.get(provider)) !== null;
}

/** Strictly read a server-owned numeric policy. No safe/paid defaults are invented. */
export function parseAiDeploymentConfig(raw: string | undefined): AiDeploymentConfig {
  if (!raw?.trim()) return disabledConfig("policy_not_configured");
  if (Buffer.byteLength(raw, "utf8") > 48_000) return disabledConfig("policy_too_large");
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return disabledConfig("policy_invalid_json"); }
  const root = object(parsed);
  if (!root || !hasOnlyKeys(root, DEPLOYMENT_KEYS) || !object(root.policy) || !object(root.creditPolicy)) return disabledConfig("policy_invalid_shape");
  const rawPolicy = object(root.policy)!;
  const rawCredits = object(root.creditPolicy)!;
  const providerPolicies = parseProviderPolicies(root.providerPolicies);
  if (!providerPolicies) return disabledConfig("policy_invalid_provider_policies");
  if (!hasOnlyKeys(rawPolicy, POLICY_KEYS) || !hasOnlyKeys(rawCredits, ["approved", "allocationOrder", "currency"])) return disabledConfig("policy_unknown_fields");
  if (typeof rawPolicy.enabled !== "boolean" || typeof rawPolicy.ownerApproved !== "boolean" || typeof rawPolicy.providerPricesVerified !== "boolean") return disabledConfig("policy_missing_approval_flags");
  if (!safeCurrency(rawPolicy.providerBudgetCurrency) || !safeCurrency(rawCredits.currency)) return disabledConfig("policy_currency_missing");
  if (typeof rawCredits.approved !== "boolean" ||
      (rawCredits.allocationOrder !== undefined && !ALLOCATION_ORDERS.includes(rawCredits.allocationOrder as CreditAllocationOrder))) return disabledConfig("credit_policy_incomplete");
  for (const key of ["maxProviderRequestsPerDay", "maxProviderRequestsPerOrganizationPerDay", "maxInputBytesPerDay", "maxOutputTokensPerDay", "maxConcurrentGlobal", "maxConcurrentPerOrganization", "maxDailyProviderSpendMinor"]) {
    if (!safeNumber(rawPolicy[key]) || rawPolicy[key] < 1) return disabledConfig(`policy_invalid_${key}`);
  }
  const rawTasks = object(rawPolicy.tasks);
  if (!rawTasks || !hasOnlyKeys(rawTasks, [...TASK_KEYS])) return disabledConfig("policy_invalid_tasks");
  const tasks: AiRuntimePolicy["tasks"] = {};
  for (const task of TASK_KEYS) {
    const rawTask = rawTasks[task];
    if (rawTask === undefined) continue;
    const taskConfig = object(rawTask);
    if (!taskConfig || !hasOnlyKeys(taskConfig, [
      "provider", "model", "promptVersion", "pipelineVersion", "workflowVersionId", "customerCredits",
      "customerCreditCurrency", "providerCurrency", "worstCaseCostMinor", "maxInputBytes", "maxOutputTokens", "timeoutMs", "fallback",
    ])) return disabledConfig(`policy_invalid_task_${task}`);
    if (!safeProvider(taskConfig.provider) || !safeModel(taskConfig.model) ||
        !safeVersionText(taskConfig.promptVersion) || !safeVersionText(taskConfig.pipelineVersion) ||
        !safeNumber(taskConfig.customerCredits) || taskConfig.customerCredits < 1 || !safeCurrency(taskConfig.customerCreditCurrency) ||
        !safeCurrency(taskConfig.providerCurrency) || taskConfig.providerCurrency !== rawPolicy.providerBudgetCurrency ||
        !safeNumber(taskConfig.worstCaseCostMinor) || taskConfig.worstCaseCostMinor < 1 || !safeNumber(taskConfig.maxInputBytes) || taskConfig.maxInputBytes < 1 || taskConfig.maxInputBytes > 10_000_000 ||
        !safeNumber(taskConfig.maxOutputTokens) || taskConfig.maxOutputTokens < 1 || taskConfig.maxOutputTokens > 64_000 || !safeNumber(taskConfig.timeoutMs) || taskConfig.timeoutMs < 1 || taskConfig.timeoutMs > 120_000) {
      return disabledConfig(`policy_incomplete_task_${task}`);
    }
    if (taskConfig.customerCreditCurrency !== rawCredits.currency) return disabledConfig(`policy_credit_currency_mismatch_${task}`);
    if (!taskRouteApproved(providerPolicies!, taskConfig.provider as string, taskConfig.model as string, task)) {
      return disabledConfig(`policy_provider_or_model_not_approved_${task}`);
    }
    if (taskConfig.workflowVersionId !== undefined && taskConfig.workflowVersionId !== null && (!safeNumber(taskConfig.workflowVersionId) || taskConfig.workflowVersionId < 1)) return disabledConfig(`policy_invalid_workflow_version_${task}`);
    let fallback: NonNullable<AiRuntimePolicy["tasks"][typeof task]>["fallback"] = undefined;
    if (taskConfig.fallback !== undefined) {
      const rawFallback = object(taskConfig.fallback);
      if (!rawFallback || !hasOnlyKeys(rawFallback, ["provider", "model", "worstCaseCostMinor", "reason"]) ||
          !safeProvider(rawFallback.provider) || !safeModel(rawFallback.model) ||
          !safeNumber(rawFallback.worstCaseCostMinor) || rawFallback.worstCaseCostMinor < 1 ||
          (rawFallback.reason !== "rate_limited" && rawFallback.reason !== "provider_unavailable")) return disabledConfig(`policy_invalid_fallback_${task}`);
      if (rawFallback.provider === taskConfig.provider) return disabledConfig(`policy_same_provider_fallback_${task}`);
      if (!taskRouteApproved(providerPolicies!, rawFallback.provider as string, rawFallback.model as string, task)) {
        return disabledConfig(`policy_fallback_provider_or_model_not_approved_${task}`);
      }
      fallback = rawFallback as NonNullable<typeof fallback>;
    }
    tasks[task] = {
      provider: taskConfig.provider.trim(),
      model: taskConfig.model.trim(),
      promptVersion: taskConfig.promptVersion.trim(),
      pipelineVersion: taskConfig.pipelineVersion.trim(),
      workflowVersionId: taskConfig.workflowVersionId as number | null | undefined,
      customerCredits: taskConfig.customerCredits,
      customerCreditCurrency: taskConfig.customerCreditCurrency,
      providerCurrency: taskConfig.providerCurrency,
      worstCaseCostMinor: taskConfig.worstCaseCostMinor,
      maxInputBytes: taskConfig.maxInputBytes,
      maxOutputTokens: taskConfig.maxOutputTokens,
      timeoutMs: taskConfig.timeoutMs,
      ...(fallback ? { fallback } : {}),
    };
  }
  const policy: AiRuntimePolicy = {
    enabled: rawPolicy.enabled,
    ownerApproved: rawPolicy.ownerApproved,
    providerPricesVerified: rawPolicy.providerPricesVerified,
    providerBudgetCurrency: rawPolicy.providerBudgetCurrency,
    maxProviderRequestsPerDay: rawPolicy.maxProviderRequestsPerDay as number,
    maxProviderRequestsPerOrganizationPerDay: rawPolicy.maxProviderRequestsPerOrganizationPerDay as number,
    maxInputBytesPerDay: rawPolicy.maxInputBytesPerDay as number,
    maxOutputTokensPerDay: rawPolicy.maxOutputTokensPerDay as number,
    maxConcurrentGlobal: rawPolicy.maxConcurrentGlobal as number,
    maxConcurrentPerOrganization: rawPolicy.maxConcurrentPerOrganization as number,
    maxDailyProviderSpendMinor: rawPolicy.maxDailyProviderSpendMinor as number,
    tasks,
  };
  const creditPolicy: CreditPolicy = {
    approved: rawCredits.approved,
    allocationOrder: rawCredits.allocationOrder as CreditAllocationOrder | undefined,
    currency: rawCredits.currency,
  };
  const enabled = policy.enabled && policy.ownerApproved && policy.providerPricesVerified && creditPolicy.approved && Boolean(creditPolicy.allocationOrder);
  const prices = Object.fromEntries(TASK_KEYS.map((task) => [task, tasks[task] ? {
    customerCredits: tasks[task]!.customerCredits,
    customerCreditCurrency: tasks[task]!.customerCreditCurrency,
    worstCaseCostMinor: tasks[task]!.worstCaseCostMinor,
    providerCurrency: tasks[task]!.providerCurrency,
  } : null]));
  const pricingVersion = createHash("sha256").update(JSON.stringify({ creditPolicy, prices })).digest("hex").slice(0, 32);
  return {
    policy, creditPolicy, providerPolicies: providerPolicies!, pricingVersion, enabled,
    disabledReason: enabled ? null : "approval_or_price_gate_blocked",
  };
}

export function loadAiDeploymentConfig(env: NodeJS.ProcessEnv = process.env): AiDeploymentConfig {
  return parseAiDeploymentConfig(env.AI_RUNTIME_POLICY_JSON);
}

/** Bounded retention for encrypted deferred inputs; invalid values fail to 24h. */
export function deferredRetentionHours(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.AI_DEFERRED_RETENTION_HOURS ?? "24");
  return Number.isSafeInteger(raw) && raw >= 1 && raw <= 168 ? raw : 24;
}

export function createAiRuntime(input: {
  db: Database.Database;
  config?: AiDeploymentConfig;
  providers?: AiProviderRegistry;
  isWorkspacePaused?: (organizationId: number) => boolean;
  usageHooks?: AiUsageHooks;
}): AiRuntime {
  const config = input.config ?? loadAiDeploymentConfig();
  const providers = input.providers ?? new Map<string, AiProviderExecutor>();
  const credits = runtimeCreditLedger(input.db, config);
  const monthlyRequestLimit = enforcePlanLimits() ? SUBSCRIPTION_PLAN.limits.monthlyAiCalls : undefined;
  const gateway = new AiGateway(input.db, credits, config.policy, providers, input.isWorkspacePaused, monthlyRequestLimit, {
    providerPolicies: config.providerPolicies,
    pricingVersion: config.pricingVersion,
    usageHooks: input.usageHooks,
    deferredRetentionHours: deferredRetentionHours(),
    isEnabled: () => config.enabled,
  });
  return { config, credits, gateway, providers, ...(input.usageHooks ? { usageHooks: input.usageHooks } : {}) };
}
