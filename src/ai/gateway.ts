import { createHash, randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { AiCreditLedger, InsufficientCreditsError, type CreditActor } from "./credits";
import { encryptSecret, secretsEncryptionAvailable } from "../util/secretbox";
import { approvedModelCapability, isProductionProvider } from "./providers/models";
import { providerPolicyApproved, type ProviderPolicyMap } from "./provider-policy";
import type { AiUsageHooks } from "./usage-hooks";

export const AI_TASKS = ["compile_workflow", "classify_intent", "extract_unresolved_fields", "draft_reply"] as const;
export type AiTask = (typeof AI_TASKS)[number];
export type AiProviderAttemptStatus = "succeeded" | "no_result" | "rejected" | "failed" | "timeout" | "rate_limited" | "uncertain";

export interface AiAuthorizationContext {
  readonly organizationId: number;
  readonly actor: CreditActor;
  readonly source: "server_session" | "authorized_workflow" | "authorized_system_job";
  readonly staffRole?: "admin" | "user";
  readonly permissionChecked: true;
}

/** Create only after the server has authenticated the staff session and selected its tenant. */
export function authorizedAiStaffContext(staff: {
  id: number;
  organization_id: number | null | undefined;
  role: "admin" | "user";
  active: number;
  permissionChecked: true;
}): AiAuthorizationContext {
  if (!Number.isSafeInteger(staff.id) || staff.id < 1 || !Number.isSafeInteger(staff.organization_id) || (staff.organization_id ?? 0) < 1 || staff.active !== 1 || staff.permissionChecked !== true) {
    throw new AiAuthorizationError("An authenticated, active staff session with an authorized organization is required.");
  }
  return { organizationId: staff.organization_id!, actor: { kind: "staff", staffId: staff.id }, source: "server_session", staffRole: staff.role, permissionChecked: true };
}

/** Background tasks must receive a tenant already resolved by a trusted connector/job. */
export function authorizedAiSystemContext(input: {
  organizationId: number;
  actor: "workflow" | "system";
  source: "authorized_workflow" | "authorized_system_job";
  tenantResolved: true;
}): AiAuthorizationContext {
  if (!Number.isSafeInteger(input.organizationId) || input.organizationId < 1 || input.tenantResolved !== true) {
    throw new AiAuthorizationError("System AI work requires a server-resolved tenant context.");
  }
  return { organizationId: input.organizationId, actor: { kind: input.actor }, source: input.source, permissionChecked: true };
}

export interface ApprovedTaskPolicy {
  provider: string;
  model: string;
  promptVersion: string;
  pipelineVersion: string;
  workflowVersionId?: number | null;
  customerCredits: number;
  customerCreditCurrency: string;
  providerCurrency: string;
  /** Owner-approved upper bound for one request's provider expense. */
  worstCaseCostMinor: number;
  maxInputBytes: number;
  maxOutputTokens: number;
  timeoutMs: number;
  /** A single fallback is opt-in and its cost is reserved before the primary call. */
  fallback?: {
    provider: string;
    model: string;
    worstCaseCostMinor: number;
    reason: "rate_limited" | "provider_unavailable";
  };
}

export interface AiRuntimePolicy {
  enabled: boolean;
  ownerApproved: boolean;
  providerPricesVerified: boolean;
  /** One global currency per policy window; no implicit FX conversion. */
  providerBudgetCurrency: string;
  maxProviderRequestsPerDay: number;
  maxProviderRequestsPerOrganizationPerDay: number;
  maxInputBytesPerDay: number;
  maxOutputTokensPerDay: number;
  maxConcurrentGlobal: number;
  maxConcurrentPerOrganization: number;
  maxDailyProviderSpendMinor: number;
  tasks: Partial<Record<AiTask, ApprovedTaskPolicy>>;
}

export interface AiProviderUsage {
  inputTokens?: number | null;
  outputTokens?: number | null;
  cachedInputTokens?: number | null;
  reasoningTokens?: number | null;
  imageUnits?: number | null;
  durationMs?: number | null;
  actualCostMinor?: number | null;
  costCurrency?: string | null;
  providerRequestId?: string | null;
}

export interface AiProviderResult {
  output: unknown;
  usage?: AiProviderUsage;
}

export interface AiProviderCall {
  provider: string;
  model: string;
  task: AiTask;
  input: unknown;
  maxOutputTokens: number;
  timeoutMs: number;
  signal: AbortSignal;
  /** This id is safe to log with provider support; it contains no customer text. */
  operationId: string;
}

export type AiProviderExecutor = (call: AiProviderCall) => Promise<AiProviderResult>;
export type AiOutputValidator<T> = (value: unknown) => T | null;

export type AiDeferredSourceKind = "case" | "case_message" | "case_attachment" | "operator_instruction";

/** Recovery metadata for an encrypted, retention-aware deferred replay. */
export interface AiTaskReplay {
  sourceKind: AiDeferredSourceKind;
  /** Tenant-owned durable row id, or a stable hash for transient operator text. */
  sourceId: string;
  /** Optional prior logical operation this request explicitly regenerates. */
  regenerationOf?: string;
}

export interface AiTaskRequest<T> {
  context: AiAuthorizationContext;
  task: AiTask;
  /** Stable per logical task. Never derived from a caller's organization field. */
  idempotencyKey: string;
  input: unknown;
  validateOutput: AiOutputValidator<T>;
  /**
   * Optional durable output write. It runs in the same SQLite transaction as
   * credit settlement, before settlement, so an artifact and its charge commit
   * together or neither commits. Implementations must be idempotent by operationId.
   */
  persistOutput?: (output: T, operationId: string) => void;
  replay?: AiTaskReplay;
}

/** Provider implementations are assembled by trusted server bootstrap only. */
export type AiProviderRegistry = ReadonlyMap<string, AiProviderExecutor>;

export type AiTaskResult<T> =
  | { status: "succeeded"; operationId: string; output: T; usageState: "known" | "unknown" }
  | { status: "no_result" | "uncertain" | "held"; operationId: string; reasonCode: string }
  | { status: "queued"; queueId: number; reasonCode: string }
  | { status: "duplicate"; operationId: string; priorStatus: string };

export interface AiQueuedTask {
  id: number;
  organization_id: number;
  task: AiTask;
  idempotency_key: string;
  actor_kind: CreditActor["kind"];
  actor_staff_id: number | null;
  input_bytes: number;
  status: "queued" | "running" | "completed" | "needs_review" | "cancelled";
  reason_code: string;
  operation_id: string | null;
  created_at: string;
  updated_at: string;
  workflow_version_id?: number | null;
  prompt_version?: string | null;
  pipeline_version?: string | null;
  provider?: string | null;
  model?: string | null;
  pricing_version?: string | null;
  customer_credits?: number | null;
  customer_credit_currency?: string | null;
  source_kind?: AiDeferredSourceKind | null;
  source_id?: string | null;
  source_sha256?: string | null;
  regeneration_of?: string | null;
  lease_owner?: string | null;
  lease_until?: string | null;
  attempt_count?: number;
  max_attempts?: number;
  next_attempt_at?: string | null;
  expires_at?: string | null;
  last_error_code?: string | null;
}

export interface AiGatewayOptions {
  providerPolicies?: ProviderPolicyMap;
  pricingVersion?: string;
  usageHooks?: AiUsageHooks;
  deferredRetentionHours?: number;
  /** Runtime-level gate also includes the approved credit-policy configuration. */
  isEnabled?: () => boolean;
}

export class AiAuthorizationError extends Error {
  readonly code = "ai_unauthorized";
  constructor(message: string) { super(message); this.name = "AiAuthorizationError"; }
}

export class AiGatewayDisabledError extends Error {
  readonly code = "ai_disabled";
  constructor(message = "AI is disabled until the owner approves task credits and dated provider budget limits.") { super(message); this.name = "AiGatewayDisabledError"; }
}

export class AiBudgetExceededError extends Error {
  readonly code: string;
  constructor(code: "daily_requests" | "tenant_requests" | "monthly_requests" | "input_bytes" | "output_tokens" | "concurrency" | "provider_spend" | "circuit_open") {
    super(`AI request held: ${code.replaceAll("_", " ")} limit reached.`);
    this.name = "AiBudgetExceededError";
    this.code = code;
  }
}

export class AiProviderFailure extends Error {
  constructor(
    readonly kind: "rate_limited" | "provider_unavailable" | "timeout" | "rejected" | "uncertain",
    readonly safeCode: string,
    message = "Provider attempt failed",
  ) {
    super(message);
    this.name = "AiProviderFailure";
  }
}

function assertCurrency(value: string): void {
  if (!/^[A-Z]{3}$/.test(value)) throw new AiGatewayDisabledError("AI provider and credit policy currencies must be explicit three-letter codes.");
}
function assertSafePositive(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value <= 0 || value > Number.MAX_SAFE_INTEGER) throw new AiGatewayDisabledError(`Approved ${name} limit is missing or unsafe.`);
}
function toInputBytes(input: unknown): number {
  let serialized: string;
  try { serialized = JSON.stringify(input); } catch { throw new AiGatewayDisabledError("AI input is not serializable."); }
  if (typeof serialized !== "string") throw new AiGatewayDisabledError("AI input must be a JSON-safe object.");
  return Buffer.byteLength(serialized, "utf8");
}
function countOrZero(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw new AiGatewayDisabledError("Provider returned an invalid usage counter.");
  return value as number;
}
function safeIdentifier(value: string, name: string): string {
  const result = value.trim();
  if (!result || result.length > 180 || /[\r\n\0]/.test(result)) throw new AiGatewayDisabledError(`Invalid ${name}.`);
  return result;
}
function utcDayStart(now: Date): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString();
}
function classifyFailure(error: unknown): AiProviderFailure {
  if (error instanceof AiProviderFailure) return error;
  if (error instanceof AiBudgetExceededError) {
    if (error.code === "circuit_open") return new AiProviderFailure("provider_unavailable", "provider_circuit_open", "Provider circuit is open.");
    return new AiProviderFailure("rejected", `request_held_${error.code}`, "Provider request was held before dispatch.");
  }
  if (error instanceof Error && (error.name === "TimeoutError" || /timeout|timed out/i.test(error.message))) {
    return new AiProviderFailure("timeout", "provider_timeout", "Provider deadline expired.");
  }
  // A generic rejection may have happened after dispatch. Treat it as
  // uncertain, not as a zero-cost failure or retryable result.
  return new AiProviderFailure("uncertain", "provider_outcome_uncertain", "Provider outcome is uncertain.");
}

/** One provider-request and credit authority for bounded, auditable model work. */
export class AiGateway {
  private static readonly CIRCUIT_FAILURE_THRESHOLD = 3;
  private static readonly CIRCUIT_COOLDOWN_MS = 5 * 60_000;

  constructor(
    private readonly db: Database.Database,
    private readonly credits: AiCreditLedger,
    private readonly policy: AiRuntimePolicy,
    private readonly providers: AiProviderRegistry,
    private readonly isWorkspacePaused: (organizationId: number) => boolean = () => false,
    private readonly monthlyOrganizationRequestLimit?: number,
    private readonly options: AiGatewayOptions = {},
  ) {}

  /** The configured workspace-pause callback (also used by tests/deferred). */
  workspacePaused(organizationId: number): boolean {
    return this.isWorkspacePaused(organizationId);
  }

  /** The effective server-owned enablement gate used by requests and queue views. */
  isEnabled(): boolean {
    return (this.options.isEnabled?.() ?? true) && this.policy.enabled &&
      this.policy.ownerApproved && this.policy.providerPricesVerified;
  }

  private assertApprovedProvider(provider: string, model: string, task: AiTask): void {
    const policies = this.options.providerPolicies;
    if (!policies) return; // direct unit construction uses a synthetic registry
    if (!providerPolicyApproved(policies, provider)) {
      throw new AiGatewayDisabledError("The provider's dated data-processing policy is not approved.");
    }
    if (isProductionProvider(provider) && !approvedModelCapability(provider, model, task, policies.get(provider))) {
      throw new AiGatewayDisabledError("The exact provider model is not approved for this task capability.");
    }
  }

  private currentTask(operationId: string): AiTask {
    const row = this.db.prepare("SELECT task FROM ai_operations WHERE operation_id=?").get(operationId) as { task?: string } | undefined;
    return AI_TASKS.includes(row?.task as AiTask) ? row!.task as AiTask : "classify_intent";
  }

  private emitUsage(input: {
    organizationId: number; operationId: string; task: AiTask; policy: ApprovedTaskPolicy;
    outcome: "settled" | "released" | "uncertain"; usageState: "known" | "unknown";
    providerCostMinor: number | null; reasonCode: string; at: string;
  }): void {
    const hooks = this.options.usageHooks;
    if (!hooks) return;
    try {
      hooks.emit({
        organizationId: input.organizationId,
        operationId: input.operationId,
        task: input.task,
        provider: input.policy.provider,
        model: input.policy.model,
        promptVersion: input.policy.promptVersion,
        pipelineVersion: input.policy.pipelineVersion,
        pricingVersion: this.options.pricingVersion ?? "unknown",
        customerCredits: input.policy.customerCredits,
        currency: input.policy.customerCreditCurrency,
        usageState: input.usageState,
        providerCostMinor: input.providerCostMinor,
        outcome: input.outcome,
        reasonCode: input.reasonCode,
        at: input.at,
      });
    } catch {
      // Hooks are observational; a subscriber failure must not corrupt the ledger.
    }
  }

  async run<T>(request: AiTaskRequest<T>, now = new Date()): Promise<AiTaskResult<T>> {
    const organizationId = request.context.organizationId;
    if (!Number.isSafeInteger(organizationId) || organizationId < 1 || request.context.permissionChecked !== true) throw new AiAuthorizationError("The AI request lacks an authorized server context.");
    if (request.context.actor.kind === "provider") throw new AiAuthorizationError("Provider callbacks cannot initiate customer AI work.");
    if (request.context.actor.kind === "staff" && (!Number.isSafeInteger(request.context.actor.staffId) || (request.context.actor.staffId ?? 0) < 1)) throw new AiAuthorizationError("AI staff actions must be attributed to the initiating staff member.");
    if (request.task === "compile_workflow" && request.context.actor.kind === "staff" && request.context.staffRole !== "admin") throw new AiAuthorizationError("Only a workspace administrator may compile a workflow.");
    if (!this.isEnabled()) throw new AiGatewayDisabledError();
    if (this.isWorkspacePaused(organizationId)) return { status: "held", operationId: "", reasonCode: "workspace_ai_paused" };

    const taskPolicy = this.policy.tasks[request.task];
    if (!taskPolicy) throw new AiGatewayDisabledError(`No owner-approved policy is configured for ${request.task}.`);
    assertSafePositive(taskPolicy.customerCredits, "customer credit price");
    assertSafePositive(taskPolicy.worstCaseCostMinor, "provider request cost");
    assertSafePositive(taskPolicy.maxInputBytes, "task input");
    assertSafePositive(taskPolicy.maxOutputTokens, "task output token");
    assertSafePositive(taskPolicy.timeoutMs, "task deadline");
    assertCurrency(taskPolicy.customerCreditCurrency);
    assertCurrency(taskPolicy.providerCurrency);
    assertCurrency(this.policy.providerBudgetCurrency);
    if (taskPolicy.providerCurrency !== this.policy.providerBudgetCurrency || !taskPolicy.provider || !taskPolicy.model || !taskPolicy.promptVersion || !taskPolicy.pipelineVersion) {
      throw new AiGatewayDisabledError("Provider/model/version and budget currency policy are incomplete or inconsistent.");
    }
    this.assertApprovedProvider(taskPolicy.provider, taskPolicy.model, request.task);
    if (taskPolicy.fallback) this.assertApprovedProvider(taskPolicy.fallback.provider, taskPolicy.fallback.model, request.task);
    const primaryExecutor = this.providers.get(taskPolicy.provider);
    if (!primaryExecutor) throw new AiGatewayDisabledError("The approved provider has no trusted server adapter.");
    if (taskPolicy.fallback) {
      assertSafePositive(taskPolicy.fallback.worstCaseCostMinor, "fallback provider request cost");
      if (!taskPolicy.fallback.provider || taskPolicy.fallback.provider === taskPolicy.provider || !taskPolicy.fallback.model || !this.providers.has(taskPolicy.fallback.provider)) {
        throw new AiGatewayDisabledError("A fallback must be explicitly approved, bounded and supplied by a trusted server adapter.");
      }
    }
    this.requirePolicyBudgets();
    const inputBytes = toInputBytes(request.input);
    if (inputBytes > taskPolicy.maxInputBytes) throw new AiGatewayDisabledError("AI input exceeded its task byte cap.");
    const idempotencyKey = `${request.task}:${safeIdentifier(request.idempotencyKey, "idempotency key")}`;
    const operationId = randomUUID();
    const estimatedCostMinor = taskPolicy.worstCaseCostMinor + (taskPolicy.fallback?.worstCaseCostMinor ?? 0);
    const requestUnits = taskPolicy.fallback ? 2 : 1;
    const reservedOutputTokens = taskPolicy.maxOutputTokens * requestUnits;
    if (!Number.isSafeInteger(estimatedCostMinor) || estimatedCostMinor > Number.MAX_SAFE_INTEGER ||
        !Number.isSafeInteger(reservedOutputTokens) || reservedOutputTokens > Number.MAX_SAFE_INTEGER) {
      throw new AiGatewayDisabledError("Provider request reservation exceeds the safe integer range.");
    }
    const nowIso = now.toISOString();
    const dayStart = utcDayStart(now);
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();

    let authorization: { duplicate: true; operationId: string; priorStatus: string } | { duplicate: false; operationId: string; priorStatus: "" };
    try {
      authorization = this.db.transaction(() => {
        const existing = this.db.prepare(`SELECT operation_id,status FROM ai_operations WHERE organization_id=? AND idempotency_key=?`)
          .get(organizationId, idempotencyKey) as { operation_id: string; status: string } | undefined;
        if (existing) return { duplicate: true as const, operationId: existing.operation_id, priorStatus: existing.status };
        const priorQueue = this.db.prepare(`SELECT id,status FROM ai_task_queue WHERE organization_id=? AND task=? AND idempotency_key=?`)
          .get(organizationId, request.task, idempotencyKey) as { id: number; status: string } | undefined;
        if (priorQueue?.status === "cancelled") throw new AiAuthorizationError("This queued AI task was cancelled and cannot be replayed.");
        this.assertBudgets(organizationId, inputBytes, taskPolicy, estimatedCostMinor, dayStart, monthStart, requestUnits);
        this.reserveProviderCircuit(taskPolicy.provider, operationId, now, taskPolicy.timeoutMs + 120_000);
        this.db.prepare(`INSERT INTO ai_operations
          (operation_id,organization_id,task,idempotency_key,status,provider,model,pipeline_version,prompt_version,
           workflow_version_id,actor_kind,actor_staff_id,input_bytes,max_output_tokens,usage_state,estimated_cost_minor,cost_currency,
           customer_credit_currency,customer_credits_reserved,created_at)
          VALUES (?,?,?,?,'reserved',?,?,?,?,?,?,?,?,?,'unknown',?,?,?,?,?)`).run(
            operationId, organizationId, request.task, idempotencyKey, taskPolicy.provider, taskPolicy.model,
            taskPolicy.pipelineVersion, taskPolicy.promptVersion, taskPolicy.workflowVersionId ?? null,
            request.context.actor.kind, request.context.actor.staffId ?? null, inputBytes, taskPolicy.maxOutputTokens,
            estimatedCostMinor, taskPolicy.providerCurrency, taskPolicy.customerCreditCurrency, taskPolicy.customerCredits, nowIso,
          );
        this.credits.reserve({
          organizationId,
          operationId,
          businessKey: `ai:${operationId}`,
          credits: taskPolicy.customerCredits,
          currency: taskPolicy.customerCreditCurrency,
          expiresAt: new Date(now.getTime() + taskPolicy.timeoutMs + 120_000),
          now,
        });
        this.db.prepare(`INSERT INTO ai_provider_budget_reservations
          (organization_id,operation_id,provider,reserved_cost_minor,currency,status,request_units,reserved_output_tokens,reserved_at)
          VALUES (?,?,?,?,?,'active',?,?,?)`).run(
            organizationId, operationId, taskPolicy.provider, estimatedCostMinor, taskPolicy.providerCurrency,
            requestUnits, reservedOutputTokens, nowIso,
          );
        this.db.prepare(`UPDATE ai_operations SET status='running',started_at=? WHERE operation_id=?`)
          .run(nowIso, operationId);
        // A deferred worker holds a safe pre-dispatch lease with status
        // 'running' and no operation id. Bind that lease to this operation so
        // an interrupted dispatch is recoverable as uncertain, never as a safe
        // replay. Structured-form rows with an operation id are untouched.
        this.db.prepare(`UPDATE ai_task_queue SET status='running',reason_code='reserved',operation_id=?,updated_at=?
          WHERE organization_id=? AND task=? AND idempotency_key=? AND status IN ('queued','running') AND operation_id IS NULL`)
          .run(operationId, nowIso, organizationId, request.task, idempotencyKey);
        return { duplicate: false as const, operationId, priorStatus: "" as const };
      }).immediate();
    } catch (error) {
      if (error instanceof AiBudgetExceededError || error instanceof InsufficientCreditsError) {
        return this.enqueue(request, taskPolicy, idempotencyKey, inputBytes, error instanceof AiBudgetExceededError ? error.code : "insufficient_credits", now);
      }
      throw error;
    }

    if (authorization.duplicate) return { status: "duplicate", operationId: authorization.operationId, priorStatus: authorization.priorStatus };

    const started = Date.now();
    const attempts: Array<{ provider: string; model: string; usage: AiProviderUsage | null; status: AiProviderAttemptStatus; errorCode?: string }> = [];
    let output: T | null = null;
    let lastFailure: AiProviderFailure | null = null;
    let attemptNumber = 0;
    const maxAttempts = taskPolicy.fallback ? 2 : 1;
    const executors: Array<{ provider: string; model: string; execute: AiProviderExecutor }> = [
      { provider: taskPolicy.provider, model: taskPolicy.model, execute: primaryExecutor },
      ...(taskPolicy.fallback ? [{ provider: taskPolicy.fallback.provider, model: taskPolicy.fallback.model, execute: this.providers.get(taskPolicy.fallback.provider)! }] : []),
    ];

    for (let index = 0; index < maxAttempts; index += 1) {
      const target = executors[index];
      attemptNumber = attempts.length + 1;
      const controller = new AbortController();
      let dispatched = false;
      let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
      let result: AiProviderResult;
      try {
        this.startProviderAttempt(organizationId, operationId, target.provider, target.model, inputBytes, request.task, now, taskPolicy.timeoutMs);
        dispatched = true;
        const deadline = new Promise<never>((_resolve, reject) => {
          deadlineTimer = setTimeout(() => {
            controller.abort();
            reject(new AiProviderFailure("timeout", "provider_timeout", "Provider deadline expired."));
          }, taskPolicy.timeoutMs);
        });
        result = await Promise.race([
          target.execute({
            provider: target.provider,
            model: target.model,
            task: request.task,
            input: request.input,
            maxOutputTokens: taskPolicy.maxOutputTokens,
            timeoutMs: taskPolicy.timeoutMs,
            signal: controller.signal,
            operationId,
          }),
          deadline,
        ]);
      } catch (error) {
        lastFailure = classifyFailure(error);
        if (dispatched) {
          this.recordProviderOutcome(target.provider, operationId, false, new Date());
          attempts.push({ provider: target.provider, model: target.model, usage: null, status: this.attemptStatus(lastFailure.kind), errorCode: lastFailure.safeCode });
          this.persistAttempt(organizationId, operationId, attemptNumber, target.provider, target.model, null, this.attemptStatus(lastFailure.kind), lastFailure.safeCode, Date.now() - started);
        }
        if (lastFailure.kind === "rate_limited" || lastFailure.kind === "provider_unavailable") {
          if (index === 0 && taskPolicy.fallback?.reason === lastFailure.kind) continue;
          this.finishNoResult(organizationId, operationId, taskPolicy, "provider_unavailable", attempts, now, !dispatched && attempts.length === 0 ? 0 : null, "unknown");
          return { status: "no_result", operationId, reasonCode: lastFailure.safeCode };
        }
        if (lastFailure.kind === "rejected") {
          this.finishNoResult(organizationId, operationId, taskPolicy, "provider_rejected", attempts, now, !dispatched && attempts.length === 0 ? 0 : null, "unknown");
          return { status: "no_result", operationId, reasonCode: lastFailure.safeCode };
        }
        this.markUncertain(organizationId, operationId, lastFailure.safeCode);
        return { status: "uncertain", operationId, reasonCode: lastFailure.safeCode };
      } finally {
        if (deadlineTimer) clearTimeout(deadlineTimer);
      }
      this.recordProviderOutcome(target.provider, operationId, true, new Date());

      let usage: AiProviderUsage | null = null;
      try { usage = this.safeUsage(result.usage, taskPolicy.providerCurrency); }
      catch { usage = null; }
      let validated: T | null = null;
      try { validated = request.validateOutput(result.output); }
      catch { validated = null; }
      const providerStatus: AiProviderAttemptStatus = validated === null ? "no_result" : "succeeded";
      attempts.push({ provider: target.provider, model: target.model, usage, status: providerStatus });
      this.persistAttempt(organizationId, operationId, attemptNumber, target.provider, target.model, usage, providerStatus, undefined, Date.now() - started);
      if (validated !== null) {
        output = validated;
        break;
      }
      // Provider returned a response but it did not satisfy the strict output
      // contract. It is a no-result task: no customer credits are settled.
      lastFailure = null;
      break;
    }

    const knownCost = attempts.every((attempt) => attempt.usage?.actualCostMinor !== null && attempt.usage?.actualCostMinor !== undefined)
      ? attempts.reduce((sum, attempt) => sum + (attempt.usage?.actualCostMinor ?? 0), 0)
      : null;
    const usageKnown = attempts.length > 0 && attempts.every((attempt) => attempt.usage !== null && this.usageHasCounts(attempt.usage));
    if (output !== null) {
      if (knownCost !== null && knownCost > estimatedCostMinor) {
        this.finishNoResult(organizationId, operationId, taskPolicy, "provider_cost_cap_breach", attempts, now, knownCost, "unknown");
        return { status: "held", operationId, reasonCode: "provider_cost_cap_breach" };
      }
      let persistFailed = false;
      try {
        this.finishSuccess(organizationId, operationId, taskPolicy, knownCost, usageKnown, now, request.persistOutput
          ? () => {
            try { request.persistOutput!(output as T, operationId); }
            catch (error) { persistFailed = true; throw error; }
          }
          : undefined);
      } catch (error) {
        if (!persistFailed) throw error;
        const reasonCode = request.task === "draft_reply" && error instanceof Error && error.message === "draft_source_deleted"
          ? "draft_source_deleted" : "draft_persist_failed";
        // The output transaction rolled back before this compensating release.
        // Existing ledger idempotency keys make the void/release exactly once.
        this.finishNoResult(organizationId, operationId, taskPolicy, reasonCode, attempts, now, knownCost, usageKnown ? "known" : "unknown");
        return { status: "no_result", operationId, reasonCode };
      }
      return { status: "succeeded", operationId, output, usageState: usageKnown ? "known" : "unknown" };
    }
    this.finishNoResult(organizationId, operationId, taskPolicy, "no_valid_result", attempts, now, knownCost, usageKnown ? "known" : "unknown");
    return { status: "no_result", operationId, reasonCode: lastFailure?.safeCode ?? "no_valid_result" };
  }

  /** List work metadata only; queued inputs and customer content are never persisted. */
  queuedTasks(organizationId: number, limit = 100): AiQueuedTask[] {
    if (!Number.isSafeInteger(organizationId) || organizationId < 1) throw new AiAuthorizationError("Invalid queue organization.");
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new AiAuthorizationError("Invalid queue page size.");
    const rows = this.db.prepare(`SELECT * FROM ai_task_queue WHERE organization_id=? AND status IN ('queued','running','needs_review')
      ORDER BY id LIMIT ?`).all(organizationId, limit) as AiQueuedTask[];
    const blockedReason = !this.isEnabled() ? "ai_disabled"
      : this.isWorkspacePaused(organizationId) ? "workspace_ai_paused" : null;
    return blockedReason
      ? rows.map((row) => row.status === "queued" ? { ...row, reason_code: blockedReason } : row)
      : rows;
  }

  /** Mark old in-flight tasks uncertain after a restart; never replay them blindly. */
  markStaleOperationsUncertain(before: Date): number {
    const cutoff = before.toISOString();
    const staleRows = this.db.transaction(() => {
      const rows = this.db.prepare(`SELECT organization_id,operation_id FROM ai_operations
        WHERE status IN ('reserved','running') AND COALESCE(started_at,created_at)<?`).all(cutoff) as Array<{ organization_id: number; operation_id: string }>;
      for (const row of rows) {
        this.db.prepare(`UPDATE ai_operations SET status='uncertain',error_code='worker_interrupted' WHERE operation_id=?`)
          .run(row.operation_id);
        this.db.prepare(`UPDATE ai_credit_reservations SET status='uncertain',updated_at=datetime('now')
          WHERE organization_id=? AND operation_id=? AND status='active'`).run(row.organization_id, row.operation_id);
        this.db.prepare(`UPDATE ai_provider_budget_reservations SET status='unknown',settled_at=COALESCE(settled_at,datetime('now')) WHERE operation_id=? AND status='active'`)
          .run(row.operation_id);
        this.db.prepare(`UPDATE ai_task_queue SET status='needs_review',reason_code='worker_interrupted',updated_at=datetime('now') WHERE operation_id=?`)
          .run(row.operation_id);
        this.db.prepare(`DELETE FROM ai_deferred_inputs WHERE job_id IN
          (SELECT id FROM ai_task_queue WHERE operation_id=?)`).run(row.operation_id);
      }
      return rows;
    }).immediate();
    if (this.options.usageHooks) {
      for (const row of staleRows) {
        const op = this.db.prepare(`SELECT task,provider,model,prompt_version,pipeline_version,customer_credits_reserved,customer_credit_currency
          FROM ai_operations WHERE operation_id=?`).get(row.operation_id) as Record<string, unknown> | undefined;
        if (!op) continue;
        this.emitUsage({
          organizationId: row.organization_id, operationId: row.operation_id, task: op.task as AiTask,
          policy: {
            provider: String(op.provider), model: String(op.model), promptVersion: String(op.prompt_version),
            pipelineVersion: String(op.pipeline_version), customerCredits: Number(op.customer_credits_reserved ?? 0),
            customerCreditCurrency: String(op.customer_credit_currency ?? "XXX"), providerCurrency: "XXX",
            worstCaseCostMinor: 0, maxInputBytes: 0, maxOutputTokens: 0, timeoutMs: 0,
          },
          outcome: "uncertain", usageState: "unknown", providerCostMinor: null,
          reasonCode: "worker_interrupted", at: new Date().toISOString(),
        });
      }
    }
    return staleRows.length;
  }

  /** Reconcile without editing attempts; resolution is a separate append-only journal. */
  reconcile(input: {
    organizationId: number;
    operationId: string;
    outcome: "provider_confirmed" | "no_result" | "released" | "manual_hold";
    usage?: AiProviderUsage;
    actor: { kind: "staff" | "system"; staffId?: number | null };
    reasonCode: string;
  }): void {
    if (!Number.isSafeInteger(input.organizationId) || input.organizationId < 1) throw new AiAuthorizationError("Invalid reconciliation organization");
    const operation = this.db.prepare("SELECT * FROM ai_operations WHERE operation_id=? AND organization_id=?")
      .get(input.operationId, input.organizationId) as {
        status: string; cost_currency: string | null; customer_credit_currency: string; task: AiTask;
        provider: string; model: string; prompt_version: string; pipeline_version: string; customer_credits_reserved: number;
      } | undefined;
    if (!operation || !["uncertain", "running", "reserved"].includes(operation.status)) throw new AiAuthorizationError("Only a pending tenant-owned AI operation can be reconciled.");
    const usage = this.safeUsage(input.usage, operation.cost_currency ?? undefined);
    const action = input.outcome;
    this.db.transaction(() => {
      this.db.prepare(`INSERT INTO ai_operation_reconciliations
        (organization_id,operation_id,action,usage_state,input_tokens,output_tokens,actual_cost_minor,cost_currency,actor_kind,actor_staff_id,reason_code)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(
          input.organizationId, input.operationId, action, usage && this.usageHasCounts(usage) ? "known" : "unknown",
          usage?.inputTokens ?? null, usage?.outputTokens ?? null, usage?.actualCostMinor ?? null,
          usage?.costCurrency ?? operation.cost_currency, input.actor.kind, input.actor.staffId ?? null,
          safeIdentifier(input.reasonCode, "reconciliation reason").slice(0, 100),
        );
      const successOutputUnavailable = action === "provider_confirmed";
      const noResult = successOutputUnavailable || action === "no_result" || action === "released";
      if (noResult) {
        this.credits.release({ organizationId: input.organizationId, operationId: input.operationId,
          currency: operation.customer_credit_currency,
          reasonCode: "reconciled_no_result", reconciled: true });
        this.db.prepare(`UPDATE ai_operations SET status='no_result',usage_state=?,input_tokens=?,output_tokens=?,actual_cost_minor=?,
          completed_at=datetime('now'),error_code='reconciled_no_result' WHERE operation_id=? AND organization_id=?`)
          .run(usage && this.usageHasCounts(usage) ? "known" : "unknown", usage?.inputTokens ?? null, usage?.outputTokens ?? null,
            usage?.actualCostMinor ?? null, input.operationId, input.organizationId);
        this.db.prepare(`UPDATE ai_provider_budget_reservations SET status=?,actual_cost_minor=?,request_units=0,reserved_output_tokens=0,settled_at=datetime('now') WHERE operation_id=?`)
          .run(usage?.actualCostMinor == null ? "unknown" : "settled", usage?.actualCostMinor ?? null, input.operationId);
      } else {
        this.db.prepare(`UPDATE ai_operations SET status='held',completed_at=datetime('now'),error_code='manual_reconciliation_hold'
          WHERE operation_id=? AND organization_id=?`).run(input.operationId, input.organizationId);
        this.db.prepare(`UPDATE ai_provider_budget_reservations SET status='unknown',request_units=0,reserved_output_tokens=0,actual_cost_minor=?,settled_at=datetime('now') WHERE operation_id=?`)
          .run(usage?.actualCostMinor ?? null, input.operationId);
      }
      this.db.prepare(`UPDATE ai_task_queue SET status=?,reason_code=?,updated_at=datetime('now') WHERE operation_id=?`)
        .run(noResult ? "completed" : "needs_review", action, input.operationId);
      this.db.prepare(`DELETE FROM ai_deferred_inputs WHERE job_id IN
        (SELECT id FROM ai_task_queue WHERE operation_id=?)`).run(input.operationId);
    }).immediate();
    this.emitUsage({
      organizationId: input.organizationId, operationId: input.operationId, task: operation.task,
      policy: {
        provider: operation.provider, model: operation.model, promptVersion: operation.prompt_version,
        pipelineVersion: operation.pipeline_version, customerCredits: operation.customer_credits_reserved,
        customerCreditCurrency: operation.customer_credit_currency, providerCurrency: operation.cost_currency ?? "XXX",
        worstCaseCostMinor: 0, maxInputBytes: 0, maxOutputTokens: 0, timeoutMs: 0,
      },
      outcome: action === "manual_hold" ? "uncertain" : "released",
      usageState: usage && this.usageHasCounts(usage) ? "known" : "unknown",
      providerCostMinor: usage?.actualCostMinor ?? null,
      reasonCode: safeIdentifier(input.reasonCode, "reconciliation reason").slice(0, 100),
      at: new Date().toISOString(),
    });
  }

  private enqueue<T>(request: AiTaskRequest<T>, taskPolicy: ApprovedTaskPolicy, idempotencyKey: string,
    inputBytes: number, reasonCode: string, now: Date): AiTaskResult<T> {
    const actor = request.context.actor;
    if (actor.kind === "provider") throw new AiAuthorizationError("Provider callbacks cannot enqueue customer AI work.");
    const serialized = JSON.stringify(request.input);
    if (typeof serialized !== "string") throw new AiGatewayDisabledError("AI input is not serializable.");
    const sourceSha256 = createHash("sha256").update(serialized).digest("hex");
    const replay = request.replay;
    const sourceKind: AiDeferredSourceKind = replay && ["case", "case_message", "case_attachment", "operator_instruction"].includes(replay.sourceKind)
      ? replay.sourceKind : "operator_instruction";
    const sourceId = replay?.sourceId && replay.sourceId.length <= 180 && !/[\r\n\0]/.test(replay.sourceId)
      ? replay.sourceId : `transient:${sourceSha256.slice(0, 32)}`;
    const regenerationOf = replay?.regenerationOf && replay.regenerationOf.length <= 180 && !/[\r\n\0]/.test(replay.regenerationOf)
      ? replay.regenerationOf : null;
    const retentionHours = this.options.deferredRetentionHours ?? 24;
    const expiresAt = new Date(now.getTime() + retentionHours * 3_600_000).toISOString();
    const nowIso = now.toISOString();
    let encrypted: string | null = null;
    if (secretsEncryptionAvailable()) {
      try { encrypted = encryptSecret(serialized); } catch { encrypted = null; }
    }
    if (!encrypted) {
      const durable = this.db.prepare(`SELECT q.id FROM ai_task_queue q JOIN ai_deferred_inputs i ON i.job_id=q.id
        WHERE q.organization_id=? AND q.task=? AND q.idempotency_key=? AND q.status='queued'`)
        .get(request.context.organizationId, request.task, idempotencyKey) as { id: number } | undefined;
      if (durable) return { status: "queued", queueId: durable.id, reasonCode };
      return { status: "held", operationId: "", reasonCode: "deferred_input_key_missing" };
    }
    const keyId = encrypted.split(".")[1] ?? "";
    if (!/^[0-9a-f]{8}$/.test(keyId)) return { status: "held", operationId: "", reasonCode: "deferred_input_key_missing" };

    const row = this.db.transaction(() => {
      const existing = this.db.prepare(`SELECT id,status,reason_code,operation_id FROM ai_task_queue
        WHERE organization_id=? AND task=? AND idempotency_key=?`)
        .get(request.context.organizationId, request.task, idempotencyKey) as { id: number; status: AiQueuedTask["status"]; reason_code: string; operation_id: string | null } | undefined;
      if (existing?.status === "cancelled") throw new AiAuthorizationError("This queued AI task was cancelled and cannot be replayed.");
      // A worker may have claimed a SAFE pre-dispatch lease (no operation id).
      // Another budget/credit hold must return it to the fair queue, not turn a
      // recoverable retry into an uncertain hold.
      if (existing?.status === "running" && existing.operation_id === null) {
        this.db.prepare(`UPDATE ai_task_queue SET status='queued',reason_code=?,updated_at=?,lease_owner=NULL,
          lease_until=NULL,next_attempt_at=? WHERE id=? AND status='running' AND operation_id IS NULL`)
          .run(reasonCode.slice(0, 100), nowIso, nowIso, existing.id);
        return { id: existing.id, status: "queued" as const, reasonCode };
      }
      if (existing?.status === "running" || existing?.status === "completed" || existing?.status === "needs_review") {
        return { id: existing.id, status: existing.status, reasonCode: existing.reason_code };
      }
      let jobId = existing?.id;
      if (existing) {
        this.db.prepare(`UPDATE ai_task_queue SET status='queued',reason_code=?,updated_at=?,next_attempt_at=?,expires_at=?
          WHERE id=? AND status='queued'`).run(reasonCode.slice(0, 100), nowIso, nowIso, expiresAt, existing.id);
      } else {
        const inserted = this.db.prepare(`INSERT INTO ai_task_queue
          (organization_id,task,idempotency_key,actor_kind,actor_staff_id,input_bytes,status,reason_code,created_at,updated_at,
           workflow_version_id,prompt_version,pipeline_version,provider,model,pricing_version,customer_credits,customer_credit_currency,
           source_kind,source_id,source_sha256,regeneration_of,lease_owner,lease_until,attempt_count,max_attempts,next_attempt_at,expires_at,last_error_code)
          VALUES (?,?,?,?,?,?,'queued',?,?,?, ?,?,?,?,?,?,?,?, ?,?,?,?, NULL,NULL,0,3,?,?,?)`).run(
            request.context.organizationId, request.task, idempotencyKey, actor.kind, actor.staffId ?? null,
            inputBytes, reasonCode.slice(0, 100), nowIso, nowIso,
            taskPolicy.workflowVersionId ?? null, taskPolicy.promptVersion, taskPolicy.pipelineVersion,
            taskPolicy.provider, taskPolicy.model, this.options.pricingVersion ?? "unknown",
            taskPolicy.customerCredits, taskPolicy.customerCreditCurrency,
            sourceKind, sourceId, sourceSha256, regenerationOf, nowIso, expiresAt, reasonCode.slice(0, 100),
          );
        jobId = Number(inserted.lastInsertRowid);
      }
      this.db.prepare(`INSERT INTO ai_deferred_inputs (job_id,encrypted_input,input_sha256,key_id,created_at,expires_at)
        VALUES (?,?,?,?,?,?) ON CONFLICT(job_id) DO UPDATE SET
          encrypted_input=excluded.encrypted_input,input_sha256=excluded.input_sha256,key_id=excluded.key_id,expires_at=excluded.expires_at`)
        .run(jobId, encrypted, sourceSha256, keyId, nowIso, expiresAt);
      return { id: jobId!, status: "queued" as const, reasonCode };
    }).immediate();
    if (row.status === "queued") return { status: "queued", queueId: row.id, reasonCode: row.reasonCode };
    return { status: "held", operationId: "", reasonCode: row.reasonCode || row.status };
  }

  private requirePolicyBudgets(): void {
    const p = this.policy;
    assertSafePositive(p.maxProviderRequestsPerDay, "global daily provider request");
    assertSafePositive(p.maxProviderRequestsPerOrganizationPerDay, "workspace daily provider request");
    assertSafePositive(p.maxInputBytesPerDay, "daily input-byte");
    assertSafePositive(p.maxOutputTokensPerDay, "daily output-token");
    assertSafePositive(p.maxConcurrentGlobal, "global concurrency");
    assertSafePositive(p.maxConcurrentPerOrganization, "workspace concurrency");
    assertSafePositive(p.maxDailyProviderSpendMinor, "daily provider spending");
  }

  private assertBudgets(organizationId: number, inputBytes: number, task: ApprovedTaskPolicy, reservedCost: number, dayStart: string, monthStart: string, requestUnits: number): void {
    const count = (sql: string, ...values: unknown[]) => Number((this.db.prepare(sql).get(...values) as { n?: number } | undefined)?.n ?? 0);
    const globalRequests = count(`SELECT
      (SELECT COUNT(*) FROM ai_usage_events WHERE datetime(created_at)>=datetime(?)) +
      (SELECT COALESCE(SUM(request_units),0) FROM ai_provider_budget_reservations WHERE status IN ('active','unknown') AND datetime(reserved_at)>=datetime(?)) AS n`, dayStart, dayStart);
    const tenantRequests = count(`SELECT
      (SELECT COUNT(*) FROM ai_usage_events WHERE organization_id=? AND datetime(created_at)>=datetime(?)) +
      (SELECT COALESCE(SUM(request_units),0) FROM ai_provider_budget_reservations WHERE organization_id=? AND status IN ('active','unknown') AND datetime(reserved_at)>=datetime(?)) AS n`, organizationId, dayStart, organizationId, dayStart);
    if (globalRequests + requestUnits > this.policy.maxProviderRequestsPerDay) throw new AiBudgetExceededError("daily_requests");
    if (tenantRequests + requestUnits > this.policy.maxProviderRequestsPerOrganizationPerDay) throw new AiBudgetExceededError("tenant_requests");
    if (this.monthlyOrganizationRequestLimit !== undefined) {
      assertSafePositive(this.monthlyOrganizationRequestLimit, "monthly workspace AI request");
      const monthlyRequests = count(`SELECT
        (SELECT COUNT(*) FROM ai_usage_events WHERE organization_id=? AND datetime(created_at)>=datetime(?)) +
        (SELECT COALESCE(SUM(request_units),0) FROM ai_provider_budget_reservations
          WHERE organization_id=? AND status IN ('active','unknown') AND datetime(reserved_at)>=datetime(?)) AS n`,
      organizationId, monthStart, organizationId, monthStart);
      if (monthlyRequests + requestUnits > this.monthlyOrganizationRequestLimit) throw new AiBudgetExceededError("monthly_requests");
    }
    const inputBytesToday = count(`SELECT
      (SELECT COALESCE(SUM(input_bytes),0) FROM ai_usage_events WHERE datetime(created_at)>=datetime(?)) +
      (SELECT COALESCE(SUM(o.input_bytes*b.request_units),0) FROM ai_provider_budget_reservations b
        JOIN ai_operations o ON o.operation_id=b.operation_id WHERE b.status IN ('active','unknown') AND datetime(b.reserved_at)>=datetime(?)) AS n`, dayStart, dayStart);
    if (inputBytesToday + inputBytes * requestUnits > this.policy.maxInputBytesPerDay) throw new AiBudgetExceededError("input_bytes");
    const tokensToday = count(`SELECT COALESCE(SUM(CASE WHEN a.usage_state='known' AND a.output_tokens IS NOT NULL THEN a.output_tokens ELSE o.max_output_tokens END),0) AS n
      FROM ai_provider_attempts a JOIN ai_operations o ON o.operation_id=a.operation_id WHERE datetime(a.created_at)>=datetime(?)`, dayStart);
    const activeOutputReserve = count(`SELECT COALESCE(SUM(reserved_output_tokens),0) AS n FROM ai_provider_budget_reservations
      WHERE status IN ('active','unknown') AND datetime(reserved_at)>=datetime(?)`, dayStart);
    if (tokensToday + activeOutputReserve + task.maxOutputTokens * requestUnits > this.policy.maxOutputTokensPerDay) throw new AiBudgetExceededError("output_tokens");
    const globalActive = count(`SELECT COUNT(*) AS n FROM ai_operations WHERE status IN ('reserved','running','uncertain')`);
    const tenantActive = count(`SELECT COUNT(*) AS n FROM ai_operations WHERE organization_id=? AND status IN ('reserved','running','uncertain')`, organizationId);
    if (globalActive >= this.policy.maxConcurrentGlobal || tenantActive >= this.policy.maxConcurrentPerOrganization) throw new AiBudgetExceededError("concurrency");
    const spent = count(`SELECT
      COALESCE(SUM(CASE WHEN status='settled' THEN actual_cost_minor ELSE 0 END),0) +
      COALESCE(SUM(CASE WHEN status IN ('active','unknown') THEN reserved_cost_minor ELSE 0 END),0) AS n
      FROM ai_provider_budget_reservations WHERE currency=? AND datetime(reserved_at)>=datetime(?)`, this.policy.providerBudgetCurrency, dayStart);
    if (spent + reservedCost > this.policy.maxDailyProviderSpendMinor) throw new AiBudgetExceededError("provider_spend");
  }

  private reserveProviderCircuit(provider: string, operationId: string, now: Date, leaseMs: number): void {
    const nowIso = now.toISOString();
    const row = this.db.prepare(`SELECT consecutive_failures,open_until,probe_operation_id,probe_lease_until
      FROM ai_provider_circuit_state WHERE provider=?`).get(provider) as {
        consecutive_failures: number; open_until: string | null; probe_operation_id: string | null; probe_lease_until: string | null;
      } | undefined;
    if (!row) {
      this.db.prepare(`INSERT INTO ai_provider_circuit_state (provider,consecutive_failures,updated_at) VALUES (?,0,?)`)
        .run(provider, nowIso);
      return;
    }
    if (row.open_until !== null) {
      const openUntil = Date.parse(row.open_until);
      if (!Number.isFinite(openUntil) || openUntil > now.getTime()) throw new AiBudgetExceededError("circuit_open");
      if (row.probe_lease_until !== null) {
        const probeLease = Date.parse(row.probe_lease_until);
        if (!Number.isFinite(probeLease) || (probeLease > now.getTime() && row.probe_operation_id !== operationId)) {
          throw new AiBudgetExceededError("circuit_open");
        }
      }
      this.db.prepare(`UPDATE ai_provider_circuit_state SET probe_operation_id=?,probe_lease_until=?,updated_at=? WHERE provider=?`)
        .run(operationId, new Date(now.getTime() + leaseMs).toISOString(), nowIso, provider);
    }
  }

  private recordProviderOutcome(provider: string, operationId: string, ok: boolean, now: Date): void {
    const row = this.db.prepare(`SELECT consecutive_failures FROM ai_provider_circuit_state WHERE provider=?`)
      .get(provider) as { consecutive_failures: number } | undefined;
    const failures = ok ? 0 : (row?.consecutive_failures ?? 0) + 1;
    const openUntil = !ok && failures >= AiGateway.CIRCUIT_FAILURE_THRESHOLD
      ? new Date(now.getTime() + AiGateway.CIRCUIT_COOLDOWN_MS).toISOString()
      : null;
    this.db.prepare(`INSERT INTO ai_provider_circuit_state
      (provider,consecutive_failures,open_until,probe_operation_id,probe_lease_until,updated_at)
      VALUES (?,?,?,?,?,?) ON CONFLICT(provider) DO UPDATE SET consecutive_failures=excluded.consecutive_failures,
        open_until=excluded.open_until,probe_operation_id=NULL,probe_lease_until=NULL,updated_at=excluded.updated_at`)
      .run(provider, failures, openUntil, null, null, now.toISOString());
    void operationId;
  }

  private startProviderAttempt(organizationId: number, operationId: string, provider: string, model: string, inputBytes: number, task: AiTask, at: Date, timeoutMs: number): void {
    this.db.transaction(() => {
      this.reserveProviderCircuit(provider, operationId, at, timeoutMs + 120_000);
      const row = this.db.prepare("SELECT request_units FROM ai_provider_budget_reservations WHERE operation_id=? AND status='active'")
        .get(operationId) as { request_units: number } | undefined;
      if (!row || row.request_units < 1) throw new AiBudgetExceededError("daily_requests");
      this.db.prepare(`INSERT INTO ai_usage_events (organization_id,purpose,model,input_bytes,created_at)
        VALUES (?,?,?,?,?)`).run(organizationId, task, model.slice(0, 80), inputBytes, at.toISOString());
      this.db.prepare(`UPDATE ai_provider_budget_reservations SET request_units=request_units-1 WHERE operation_id=? AND status='active'`)
        .run(operationId);
      // Provider attempt rows are appended after a response is received so
      // unknown usage is represented by NULL rather than an invented zero.
      void provider;
    }).immediate();
  }

  private safeUsage(input: AiProviderUsage | undefined, expectedCurrency?: string): AiProviderUsage | null {
    if (!input) return null;
    const usage: AiProviderUsage = {
      inputTokens: countOrZero(input.inputTokens),
      outputTokens: countOrZero(input.outputTokens),
      cachedInputTokens: countOrZero(input.cachedInputTokens),
      reasoningTokens: countOrZero(input.reasoningTokens),
      imageUnits: countOrZero(input.imageUnits),
      durationMs: countOrZero(input.durationMs),
      actualCostMinor: countOrZero(input.actualCostMinor),
      costCurrency: input.costCurrency ?? null,
      providerRequestId: typeof input.providerRequestId === "string" ? input.providerRequestId.slice(0, 180) : null,
    };
    if (usage.actualCostMinor !== null && usage.actualCostMinor !== undefined) {
      if (!usage.costCurrency || !/^[A-Z]{3}$/.test(usage.costCurrency) || usage.costCurrency !== expectedCurrency) throw new AiGatewayDisabledError("Provider cost currency did not match the approved price card.");
    }
    return usage;
  }

  private usageHasCounts(usage: AiProviderUsage | null): boolean {
    // Treat partial counters as unknown, especially when output usage is absent:
    // daily output-token limits then reserve the full per-attempt maximum.
    return Boolean(usage && usage.inputTokens !== null && usage.inputTokens !== undefined && usage.outputTokens !== null && usage.outputTokens !== undefined);
  }

  private attemptStatus(kind: AiProviderFailure["kind"]): AiProviderAttemptStatus {
    if (kind === "rate_limited") return "rate_limited";
    if (kind === "timeout") return "timeout";
    if (kind === "rejected") return "rejected";
    if (kind === "uncertain") return "uncertain";
    return "failed";
  }

  private persistAttempt(
    organizationId: number, operationId: string, attemptNumber: number, provider: string, model: string,
    usage: AiProviderUsage | null, status: AiProviderAttemptStatus, errorCode: string | undefined, durationMs: number,
  ): void {
    const usageState = this.usageHasCounts(usage) ? "known" : "unknown";
    this.db.transaction(() => {
      this.db.prepare(`INSERT INTO ai_provider_attempts
        (organization_id,operation_id,attempt_number,provider,model,status,provider_request_id,input_tokens,output_tokens,
         cached_input_tokens,reasoning_tokens,image_units,usage_state,duration_ms,estimated_cost_minor,actual_cost_minor,cost_currency,error_code)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
          organizationId, operationId, attemptNumber, provider, model, status, usage?.providerRequestId ?? null,
          usage?.inputTokens ?? null, usage?.outputTokens ?? null, usage?.cachedInputTokens ?? null,
          usage?.reasoningTokens ?? null, usage?.imageUnits ?? null, usageState, durationMs,
          null, usage?.actualCostMinor ?? null, usage?.costCurrency ?? null, errorCode ?? null,
        );
      this.db.prepare(`UPDATE ai_operations SET input_tokens=CASE WHEN ? IS NULL THEN input_tokens ELSE COALESCE(input_tokens,0)+? END,
        output_tokens=CASE WHEN ? IS NULL THEN output_tokens ELSE COALESCE(output_tokens,0)+? END,
        cached_input_tokens=CASE WHEN ? IS NULL THEN cached_input_tokens ELSE COALESCE(cached_input_tokens,0)+? END,
        reasoning_tokens=CASE WHEN ? IS NULL THEN reasoning_tokens ELSE COALESCE(reasoning_tokens,0)+? END,
        image_units=CASE WHEN ? IS NULL THEN image_units ELSE COALESCE(image_units,0)+? END,
        duration_ms=COALESCE(duration_ms,0)+?, usage_state=CASE WHEN ?='unknown' THEN 'unknown' ELSE usage_state END
        WHERE operation_id=? AND organization_id=?`).run(
          usage?.inputTokens ?? null, usage?.inputTokens ?? null, usage?.outputTokens ?? null, usage?.outputTokens ?? null,
          usage?.cachedInputTokens ?? null, usage?.cachedInputTokens ?? null, usage?.reasoningTokens ?? null, usage?.reasoningTokens ?? null,
          usage?.imageUnits ?? null, usage?.imageUnits ?? null, durationMs, usageState, operationId, organizationId,
        );
      this.db.prepare(`UPDATE ai_provider_budget_reservations SET reserved_output_tokens=MAX(0,
        reserved_output_tokens-(SELECT max_output_tokens FROM ai_operations WHERE operation_id=?)) WHERE operation_id=?`)
        .run(operationId, operationId);
    }).immediate();
  }

  private finishSuccess(organizationId: number, operationId: string, taskPolicy: ApprovedTaskPolicy,
    knownCost: number | null, usageKnown: boolean, now: Date, persistOutput?: () => void): void {
    this.db.transaction(() => {
      // Durable task artifacts (for example an approval-only reply draft) are
      // written before settlement in this same immediate transaction. A crash
      // before COMMIT leaves neither artifact nor net charge.
      persistOutput?.();
      this.credits.settle({ organizationId, operationId, credits: taskPolicy.customerCredits, currency: taskPolicy.customerCreditCurrency });
      this.db.prepare(`UPDATE ai_operations SET status='succeeded',usage_state=?,actual_cost_minor=?,cost_currency=?,completed_at=?
        WHERE operation_id=? AND organization_id=?`).run(usageKnown ? "known" : "unknown", knownCost, knownCost === null ? null : taskPolicy.providerCurrency,
          now.toISOString(), operationId, organizationId);
      this.db.prepare(`UPDATE ai_provider_budget_reservations SET status=?,actual_cost_minor=?,request_units=0,reserved_output_tokens=0,settled_at=? WHERE operation_id=?`)
        .run(knownCost === null ? "unknown" : "settled", knownCost, now.toISOString(), operationId);
      this.db.prepare(`UPDATE ai_task_queue SET status='completed',reason_code='succeeded',lease_owner=NULL,lease_until=NULL,
        last_error_code=NULL,updated_at=? WHERE operation_id=?`)
        .run(now.toISOString(), operationId);
      this.db.prepare(`DELETE FROM ai_deferred_inputs WHERE job_id IN
        (SELECT id FROM ai_task_queue WHERE operation_id=?)`).run(operationId);
    }).immediate();
    this.emitUsage({
      organizationId, operationId, task: this.currentTask(operationId), policy: taskPolicy,
      outcome: "settled", usageState: usageKnown ? "known" : "unknown",
      providerCostMinor: knownCost, reasonCode: "succeeded", at: now.toISOString(),
    });
  }

  private finishNoResult(organizationId: number, operationId: string, taskPolicy: ApprovedTaskPolicy, reasonCode: string,
    _attempts: Array<{ usage: AiProviderUsage | null }>, now: Date, knownCost: number | null = null, usageState: "known" | "unknown" = "unknown"): void {
    this.db.transaction(() => {
      this.credits.release({ organizationId, operationId, currency: taskPolicy.customerCreditCurrency, reasonCode });
      this.db.prepare(`UPDATE ai_operations SET status='no_result',usage_state=?,actual_cost_minor=?,cost_currency=?,error_code=?,completed_at=?
        WHERE operation_id=? AND organization_id=?`).run(usageState, knownCost, knownCost === null ? null : taskPolicy.providerCurrency,
          reasonCode.slice(0, 100), now.toISOString(), operationId, organizationId);
      this.db.prepare(`UPDATE ai_provider_budget_reservations SET status=?,actual_cost_minor=?,request_units=0,reserved_output_tokens=0,settled_at=? WHERE operation_id=?`)
        .run(knownCost === null ? "unknown" : "settled", knownCost, now.toISOString(), operationId);
      this.db.prepare(`UPDATE ai_task_queue SET status='completed',reason_code=?,updated_at=? WHERE operation_id=?`)
        .run(reasonCode.slice(0, 100), now.toISOString(), operationId);
      this.db.prepare(`DELETE FROM ai_deferred_inputs WHERE job_id IN
        (SELECT id FROM ai_task_queue WHERE operation_id=?)`).run(operationId);
    }).immediate();
    this.emitUsage({
      organizationId, operationId, task: this.currentTask(operationId), policy: taskPolicy,
      outcome: "released", usageState, providerCostMinor: knownCost,
      reasonCode: reasonCode.slice(0, 100), at: now.toISOString(),
    });
  }

  private markUncertain(organizationId: number, operationId: string, errorCode: string): void {
    this.credits.markUncertain(organizationId, operationId);
    this.db.prepare(`UPDATE ai_provider_budget_reservations SET status='unknown',request_units=0,reserved_output_tokens=0,settled_at=datetime('now') WHERE operation_id=?`)
      .run(operationId);
    this.db.prepare(`UPDATE ai_operations SET status='uncertain',usage_state='unknown',error_code=? WHERE operation_id=? AND organization_id=?`)
      .run(errorCode.slice(0, 100), operationId, organizationId);
    this.db.prepare(`UPDATE ai_task_queue SET status='needs_review',reason_code=?,updated_at=datetime('now') WHERE operation_id=?`)
      .run(errorCode.slice(0, 100), operationId);
    this.db.prepare(`DELETE FROM ai_deferred_inputs WHERE job_id IN
      (SELECT id FROM ai_task_queue WHERE operation_id=?)`).run(operationId);
    const op = this.db.prepare(`SELECT task,provider,model,prompt_version,pipeline_version,customer_credits_reserved,customer_credit_currency,cost_currency
      FROM ai_operations WHERE operation_id=?`).get(operationId) as Record<string, unknown> | undefined;
    if (op) this.emitUsage({
      organizationId, operationId, task: op.task as AiTask,
      policy: {
        provider: String(op.provider), model: String(op.model), promptVersion: String(op.prompt_version),
        pipelineVersion: String(op.pipeline_version), customerCredits: Number(op.customer_credits_reserved ?? 0),
        customerCreditCurrency: String(op.customer_credit_currency ?? "XXX"), providerCurrency: String(op.cost_currency ?? "XXX"),
        worstCaseCostMinor: 0, maxInputBytes: 0, maxOutputTokens: 0, timeoutMs: 0,
      },
      outcome: "uncertain", usageState: "unknown", providerCostMinor: null,
      reasonCode: errorCode.slice(0, 100), at: new Date().toISOString(),
    });
  }
}
