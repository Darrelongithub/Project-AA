import { createHash, randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import type { Repo } from "../db/repo";
import { decryptSecret } from "../util/secretbox";
import {
  AiGateway, AiGatewayDisabledError, authorizedAiStaffContext, authorizedAiSystemContext,
  type AiAuthorizationContext, type AiDeferredSourceKind, type AiQueuedTask,
} from "./gateway";
import type { AiRuntime } from "./policy";
import { validateWorkflowDefinition, WorkflowVersionRepository, type WorkflowDefinition, type WorkflowReferences } from "./workflow";
import { strictVisionValidator } from "./adapters";
import { validateReplyDraft, writeAiReplyDraft, type ReplyDraftInput } from "./reply-draft";

export interface AiDeferredJob extends AiQueuedTask {
  workflow_version_id: number | null;
  prompt_version: string | null;
  pipeline_version: string | null;
  provider: string | null;
  model: string | null;
  pricing_version: string | null;
  customer_credits: number | null;
  customer_credit_currency: string | null;
  source_kind: AiDeferredSourceKind | null;
  source_id: string | null;
  source_sha256: string | null;
  regeneration_of: string | null;
  lease_owner: string | null;
  lease_until: string | null;
  attempt_count: number;
  max_attempts: number;
  next_attempt_at: string | null;
  expires_at: string | null;
  last_error_code: string | null;
}

export interface AiDeferredWorkerOptions {
  db: Database.Database;
  repo: Repo;
  runtime: AiRuntime;
  leaseOwner?: string;
  leaseMs?: number;
}

export interface AiDeferredProcessResult {
  jobId: number | null;
  status: "idle" | "queued" | "completed" | "needs_review" | "cancelled";
  reason: string;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/**
 * Durable, encrypted, retention-aware replay. A safe pre-dispatch hold can be
 * replayed with its original idempotency key; a dispatched/interrupted
 * operation is reconciled as uncertain and never blindly redispatched.
 */
export class AiDeferredWorker {
  private readonly db: Database.Database;
  private readonly repo: Repo;
  private readonly runtime: AiRuntime;
  private readonly gateway: AiGateway;
  private readonly leaseOwner: string;
  private readonly leaseMs: number;

  constructor(options: AiDeferredWorkerOptions) {
    this.db = options.db;
    this.repo = options.repo;
    this.runtime = options.runtime;
    this.gateway = options.runtime.gateway;
    this.leaseOwner = options.leaseOwner ?? `worker:${randomUUID()}`;
    const leaseMs = options.leaseMs;
    this.leaseMs = typeof leaseMs === "number" && Number.isSafeInteger(leaseMs) && leaseMs >= 1_000 ? leaseMs : 300_000;
  }

  /** One bounded pass: recover safe leases, honor durable holds, then claim one fair job. */
  async processOnce(now = new Date()): Promise<AiDeferredProcessResult> {
    const nowIso = now.toISOString();
    // A global policy-off/restart must be observational only: do not recover,
    // expire, lease, increment attempts, or purge any queued work while AI is off.
    if (!this.runtime.config.enabled || !this.gateway.isEnabled()) {
      const queued = this.db.prepare(`SELECT id FROM ai_task_queue WHERE status='queued' ORDER BY id LIMIT 1`)
        .get() as { id: number } | undefined;
      return { jobId: queued?.id ?? null, status: "queued", reason: "ai_disabled" };
    }
    this.recoverStale(now, nowIso);
    this.purgeExpired(nowIso);
    const job = this.claim(nowIso);
    if (!job) {
      const paused = this.pausedQueuedJob(nowIso);
      return paused
        ? { jobId: paused.id, status: "queued", reason: "workspace_ai_paused" }
        : { jobId: null, status: "idle", reason: "" };
    }
    // Close the claim-to-dispatch window before validation can terminalize or
    // purge work. Gateway.run repeats these gates immediately before reserving
    // the operation; this check returns a newly blocked safe lease unchanged.
    const blocked = this.blockedBeforeDispatch(job.organization_id);
    if (blocked) {
      this.releaseBlockedClaim(job, blocked, nowIso);
      return { jobId: job.id, status: "queued", reason: blocked };
    }
    if (!this.sourceExists(job)) {
      this.setJobState(job.id, "needs_review", "deferred_source_deleted", true, nowIso);
      return { jobId: job.id, status: "needs_review", reason: "deferred_source_deleted" };
    }
    const policy = this.runtime.config.policy.tasks[job.task];
    if (!policy || job.pricing_version !== this.runtime.config.pricingVersion ||
        job.provider !== policy.provider || job.model !== policy.model ||
        job.prompt_version !== policy.promptVersion || job.pipeline_version !== policy.pipelineVersion) {
      this.setJobState(job.id, "needs_review", "deferred_policy_changed", true, nowIso);
      return { jobId: job.id, status: "needs_review", reason: "deferred_policy_changed" };
    }
    if (job.task === "classify_intent" || job.task === "extract_unresolved_fields") {
      // The original caller already used deterministic fallback. Do not spend a
      // provider call on an output that has no authorized replay handler.
      this.setJobState(job.id, "needs_review", "deferred_output_requires_caller", true, nowIso);
      return { jobId: job.id, status: "needs_review", reason: "deferred_output_requires_caller" };
    }
    let plaintext: string;
    let input: Record<string, unknown>;
    try {
      const stored = this.db.prepare("SELECT * FROM ai_deferred_inputs WHERE job_id=?").get(job.id) as {
        encrypted_input: string; input_sha256: string; expires_at: string;
      } | undefined;
      if (!stored || stored.expires_at <= nowIso) throw new Error("deferred_input_expired");
      plaintext = decryptSecret(stored.encrypted_input);
      const digest = createHash("sha256").update(plaintext).digest("hex");
      if (digest !== stored.input_sha256 || (job.source_sha256 && digest !== job.source_sha256)) throw new Error("deferred_input_tampered");
      if (Buffer.byteLength(plaintext, "utf8") > policy.maxInputBytes) throw new Error("deferred_input_too_large");
      const parsed = JSON.parse(plaintext) as unknown;
      const parsedRecord = record(parsed);
      if (!parsedRecord) throw new Error("deferred_input_tampered");
      input = parsedRecord;
    } catch (error) {
      const reason = error instanceof Error && /expired|tampered|too_large|key/i.test(error.message)
        ? `deferred_input_${error.message.replace(/^deferred_input_/, "")}` : "deferred_input_key_missing";
      this.setJobState(job.id, "needs_review", reason.slice(0, 100), true, nowIso);
      return { jobId: job.id, status: "needs_review", reason: reason.slice(0, 100) };
    }
    let context: AiAuthorizationContext;
    try {
      context = this.authorizationFor(job);
    } catch {
      this.setJobState(job.id, "needs_review", "deferred_authorization_revoked", true, nowIso);
      return { jobId: job.id, status: "needs_review", reason: "deferred_authorization_revoked" };
    }
    const rawKey = job.idempotency_key.startsWith(`${job.task}:`)
      ? job.idempotency_key.slice(job.task.length + 1) : job.idempotency_key;
    try {
      const result = await this.gateway.run({
        context,
        task: job.task,
        idempotencyKey: rawKey,
        input,
        validateOutput: (value) => this.validateFor(job, input, value),
        ...(job.task === "draft_reply" ? {
          persistOutput: (value: unknown, operationId: string) => {
            const draft = record(value)?.draft;
            if (typeof draft !== "string") throw new Error("deferred_apply_failed");
            const reply = input as unknown as ReplyDraftInput;
            writeAiReplyDraft(this.repo, reply, operationId, draft);
            this.repo.audit(null, "system", "ai_reply_draft_created",
              `deferred_job=${job.id}; operation=${operationId}; needs_approval=1; sent=0; approved=0`);
          },
        } : {}),
        replay: {
          sourceKind: job.source_kind ?? "operator_instruction",
          sourceId: job.source_id ?? `job:${job.id}`,
          ...(job.regeneration_of ? { regenerationOf: job.regeneration_of } : {}),
        },
      }, now);
      if (result.status === "held" && result.reasonCode === "workspace_ai_paused") {
        this.releaseBlockedClaim(job, "workspace_ai_paused", nowIso);
        return { jobId: job.id, status: "queued", reason: "workspace_ai_paused" };
      }
      if (result.status === "queued") {
        const outcome = this.requeue(job, `deferred_${result.reasonCode}`, now, nowIso);
        return { jobId: job.id, status: outcome.status, reason: outcome.reason };
      }
      if (result.status === "no_result") {
        this.setJobState(job.id, "completed", `no_result_${result.reasonCode}`.slice(0, 100), true, nowIso);
        return { jobId: job.id, status: "completed", reason: result.reasonCode };
      }
      if (result.status !== "succeeded") {
        const reason = `${result.status}_${"reasonCode" in result ? result.reasonCode : "prior_status"}`;
        this.setJobState(job.id, "needs_review", reason.slice(0, 100), true, nowIso);
        return { jobId: job.id, status: "needs_review", reason: reason.slice(0, 100) };
      }
      if (job.task !== "draft_reply") {
        try {
          this.db.transaction(() => {
            this.applyOutput(job, input, result.output, result.operationId);
            this.setJobStateRaw(job.id, "completed", "succeeded", true, nowIso);
          }).immediate();
        } catch {
          this.setJobState(job.id, "needs_review", "deferred_apply_failed", true, nowIso);
          return { jobId: job.id, status: "needs_review", reason: "deferred_apply_failed" };
        }
      }
      // draft_reply has already been written, settled, and marked complete by
      // AiGateway in one transaction. Other task outputs are applied here.
      return { jobId: job.id, status: "completed", reason: "succeeded" };
    } catch (error) {
      const claimed = this.db.prepare("SELECT operation_id FROM ai_task_queue WHERE id=?").get(job.id) as { operation_id: string | null } | undefined;
      if (error instanceof AiGatewayDisabledError && !claimed?.operation_id) {
        this.releaseBlockedClaim(job, "ai_disabled", nowIso);
        return { jobId: job.id, status: "queued", reason: "ai_disabled" };
      }
      if (claimed?.operation_id) {
        this.setJobState(job.id, "needs_review", "deferred_worker_interrupted", true, nowIso);
        return { jobId: job.id, status: "needs_review", reason: "deferred_worker_interrupted" };
      }
      const outcome = this.requeue(job, "deferred_worker_interrupted", now, nowIso);
      return { jobId: job.id, status: outcome.status, reason: outcome.reason };
    }
  }

  /** Cancel queued work or a safe pre-dispatch lease; uncertain work goes to review. */
  cancel(input: { jobId: number; organizationId: number; reasonCode: string; staffId?: number | null }): void {
    const reason = input.reasonCode.replace(/[\r\n\0]/g, " ").slice(0, 100) || "operator_cancelled";
    this.db.transaction(() => {
      const job = this.db.prepare("SELECT status,operation_id FROM ai_task_queue WHERE id=? AND organization_id=?")
        .get(input.jobId, input.organizationId) as { status: string; operation_id: string | null } | undefined;
      if (!job) throw new Error("Job not found in this workspace.");
      if (job.status === "queued" || (job.status === "running" && !job.operation_id)) {
        this.setJobStateRaw(input.jobId, "cancelled", reason, true, new Date().toISOString());
      } else {
        this.setJobStateRaw(input.jobId, "needs_review", "deferred_cancel_requires_reconcile", true, new Date().toISOString());
      }
      this.repo.audit(null, input.staffId ? `staff:${input.staffId}` : "system", "ai_deferred_job_cancelled",
        `job=${input.jobId}; organization=${input.organizationId}; reason=${reason}`);
    }).immediate();
  }

  /** Reconcile an uncertain operation; the append-only gateway journal stays authoritative. */
  reconcile(input: {
    jobId: number; organizationId: number;
    outcome: "provider_confirmed" | "no_result" | "released" | "manual_hold";
    reasonCode: string; staffId?: number | null;
  }): void {
    const job = this.db.prepare("SELECT operation_id,status FROM ai_task_queue WHERE id=? AND organization_id=?")
      .get(input.jobId, input.organizationId) as { operation_id: string | null; status: string } | undefined;
    if (!job?.operation_id) throw new Error("This deferred job has no uncertain provider operation to reconcile.");
    try {
      this.gateway.reconcile({
        organizationId: input.organizationId,
        operationId: job.operation_id,
        outcome: input.outcome,
        actor: { kind: input.staffId ? "staff" : "system", staffId: input.staffId ?? null },
        reasonCode: input.reasonCode,
      });
    } finally {
      this.db.prepare("DELETE FROM ai_deferred_inputs WHERE job_id=?").run(input.jobId);
    }
  }

  private recoverStale(now: Date, nowIso: string): void {
    this.gateway.markStaleOperationsUncertain(new Date(now.getTime() - this.leaseMs));
    this.db.transaction(() => {
      const rows = this.db.prepare(`SELECT q.id,q.attempt_count,q.max_attempts,
          CASE WHEN EXISTS (SELECT 1 FROM organizations o WHERE o.id=q.organization_id AND o.suspended_at IS NOT NULL)
                 OR EXISTS (SELECT 1 FROM organization_settings s WHERE s.organization_id=q.organization_id
                   AND s.key='ai_paused' AND s.value='1') THEN 1 ELSE 0 END AS paused
        FROM ai_task_queue q
        WHERE q.status='running' AND q.operation_id IS NULL AND q.lease_until IS NOT NULL AND datetime(q.lease_until)<=datetime(?)`)
        .all(nowIso) as Array<{ id: number; attempt_count: number; max_attempts: number; paused: number }>;
      for (const row of rows) {
        if (row.paused) {
          // This was only a safe pre-dispatch lease. Returning it because its
          // tenant is paused releases the claim and restores the consumed slot.
          this.db.prepare(`UPDATE ai_task_queue SET status='queued',reason_code='workspace_ai_paused',
            attempt_count=MAX(0,attempt_count-1),lease_owner=NULL,lease_until=NULL,last_error_code=NULL,updated_at=?
            WHERE id=? AND status='running' AND operation_id IS NULL`).run(nowIso, row.id);
        } else if (row.attempt_count >= row.max_attempts) {
          this.setJobStateRaw(row.id, "needs_review", "deferred_attempts_exhausted", true, nowIso);
        } else {
          this.db.prepare(`UPDATE ai_task_queue SET status='queued',reason_code='safe_lease_recovered',lease_owner=NULL,
            lease_until=NULL,next_attempt_at=?,last_error_code='safe_lease_recovered',updated_at=? WHERE id=? AND status='running'`)
            .run(nowIso, nowIso, row.id);
        }
      }
    }).immediate();
  }

  private purgeExpired(nowIso: string): void {
    this.db.transaction(() => {
      const rows = this.db.prepare(`SELECT q.id FROM ai_task_queue q
        WHERE q.status='queued' AND q.expires_at IS NOT NULL AND datetime(q.expires_at)<=datetime(?)
          AND NOT EXISTS (SELECT 1 FROM organizations o WHERE o.id=q.organization_id AND o.suspended_at IS NOT NULL)
          AND NOT EXISTS (SELECT 1 FROM organization_settings s WHERE s.organization_id=q.organization_id
            AND s.key='ai_paused' AND s.value='1')`).all(nowIso) as Array<{ id: number }>;
      for (const row of rows) this.setJobStateRaw(row.id, "cancelled", "deferred_input_expired", true, nowIso);
      this.db.prepare(`DELETE FROM ai_deferred_inputs
        WHERE datetime(expires_at)<=datetime(?) AND NOT EXISTS (
          SELECT 1 FROM ai_task_queue q WHERE q.id=ai_deferred_inputs.job_id AND q.status='queued'
            AND (EXISTS (SELECT 1 FROM organizations o WHERE o.id=q.organization_id AND o.suspended_at IS NOT NULL)
              OR EXISTS (SELECT 1 FROM organization_settings s WHERE s.organization_id=q.organization_id
                AND s.key='ai_paused' AND s.value='1'))
        )`).run(nowIso);
    }).immediate();
  }

  private claim(nowIso: string): AiDeferredJob | null {
    if (!this.runtime.config.enabled || !this.gateway.isEnabled()) return null;
    const candidate = this.db.prepare(`WITH eligible AS (
      SELECT q.id,q.organization_id,COALESCE(q.next_attempt_at,q.created_at) AS scheduled_at
      FROM ai_task_queue q WHERE q.status='queued'
        AND datetime(COALESCE(q.next_attempt_at,q.created_at))<=datetime(?)
        AND (q.expires_at IS NULL OR datetime(q.expires_at)>datetime(?))
        AND NOT EXISTS (SELECT 1 FROM organizations o WHERE o.id=q.organization_id AND o.suspended_at IS NOT NULL)
        AND NOT EXISTS (SELECT 1 FROM organization_settings s WHERE s.organization_id=q.organization_id
          AND s.key='ai_paused' AND s.value='1')
    ), ranked AS (
      SELECT id,ROW_NUMBER() OVER (PARTITION BY organization_id ORDER BY scheduled_at,id) AS tenant_rank FROM eligible
    ) SELECT q.* FROM ai_task_queue q JOIN ranked r ON r.id=q.id
      WHERE r.tenant_rank=1 ORDER BY COALESCE(q.next_attempt_at,q.created_at),q.id LIMIT 1`).get(nowIso, nowIso) as AiDeferredJob | undefined;
    if (!candidate) return null;
    const leaseUntil = new Date(Date.parse(nowIso) + this.leaseMs).toISOString();
    return this.db.transaction(() => {
      const update = this.db.prepare(`UPDATE ai_task_queue SET status='running',lease_owner=?,lease_until=?,
        attempt_count=attempt_count+1,last_error_code=NULL,updated_at=?
        WHERE id=? AND status='queued' AND datetime(COALESCE(next_attempt_at,created_at))<=datetime(?)
          AND (expires_at IS NULL OR datetime(expires_at)>datetime(?))
          AND NOT EXISTS (SELECT 1 FROM organizations o WHERE o.id=ai_task_queue.organization_id AND o.suspended_at IS NOT NULL)
          AND NOT EXISTS (SELECT 1 FROM organization_settings s WHERE s.organization_id=ai_task_queue.organization_id
            AND s.key='ai_paused' AND s.value='1')`)
        .run(this.leaseOwner, leaseUntil, nowIso, candidate.id, nowIso, nowIso);
      if (update.changes !== 1) return null;
      return { ...candidate, status: "running", lease_owner: this.leaseOwner, lease_until: leaseUntil, attempt_count: candidate.attempt_count + 1 } as AiDeferredJob;
    }).immediate();
  }

  private pausedQueuedJob(nowIso: string): { id: number } | null {
    const row = this.db.prepare(`SELECT q.id FROM ai_task_queue q WHERE q.status='queued'
        AND (EXISTS (SELECT 1 FROM organizations o WHERE o.id=q.organization_id AND o.suspended_at IS NOT NULL)
          OR EXISTS (SELECT 1 FROM organization_settings s WHERE s.organization_id=q.organization_id
            AND s.key='ai_paused' AND s.value='1'))
        ORDER BY COALESCE(q.next_attempt_at,q.created_at),q.id LIMIT 1`).get() as { id: number } | undefined;
    if (!row) return null;
    this.db.prepare(`UPDATE ai_task_queue SET reason_code='workspace_ai_paused',last_error_code=NULL,updated_at=?
      WHERE id=? AND status='queued' AND operation_id IS NULL AND reason_code<>'workspace_ai_paused'`).run(nowIso, row.id);
    return row;
  }

  private blockedBeforeDispatch(organizationId: number): "ai_disabled" | "workspace_ai_paused" | null {
    if (!this.runtime.config.enabled || !this.gateway.isEnabled()) return "ai_disabled";
    // The gateway pause callback is the dispatch authority for every
    // workspace-level gate (customer-enabled + current extra-cost
    // acceptance + not operator-paused + not suspended). Replay reaches the
    // provider only through gateway.run, which re-checks that callback — so
    // a customer-disabled workspace never dispatches, even though the
    // claim-scheduling filters below key on `ai_paused` alone.
    if (this.gateway.workspacePaused(organizationId)) return "workspace_ai_paused";
    return null;
  }

  private releaseBlockedClaim(job: AiDeferredJob, reason: "ai_disabled" | "workspace_ai_paused", nowIso: string): void {
    this.db.prepare(`UPDATE ai_task_queue SET status='queued',reason_code=?,attempt_count=MAX(0,attempt_count-1),
        lease_owner=NULL,lease_until=NULL,last_error_code=NULL,updated_at=?
      WHERE id=? AND status='running' AND operation_id IS NULL AND lease_owner=?`)
      .run(reason, nowIso, job.id, this.leaseOwner);
  }

  private sourceExists(job: AiDeferredJob): boolean {
    const sourceId = job.source_id ?? "";
    const bare = sourceId.replace(/^(?:message|attachment):/, "");
    const orgId = job.organization_id;
    if (job.source_kind === "case") {
      const id = Number(sourceId);
      return Number.isSafeInteger(id) && id > 0 && Boolean(this.db.prepare("SELECT 1 FROM applicants WHERE id=? AND organization_id=?").get(id, orgId));
    }
    if (job.source_kind === "case_message") {
      return Boolean(this.db.prepare("SELECT 1 FROM emails WHERE organization_id=? AND (message_id=? OR CAST(id AS TEXT)=?) LIMIT 1").get(orgId, bare, bare));
    }
    if (job.source_kind === "case_attachment") {
      return Boolean(this.db.prepare("SELECT 1 FROM inbound_attachments WHERE organization_id=? AND (sha256=? OR CAST(id AS TEXT)=?) LIMIT 1").get(orgId, bare, bare));
    }
    // Transient operator instructions have no external durable source row; the
    // authenticated, expiring ciphertext is the only retained copy.
    return job.source_kind === "operator_instruction" || job.source_kind === null;
  }

  private authorizationFor(job: AiDeferredJob): AiAuthorizationContext {
    if (job.actor_kind === "staff" && job.actor_staff_id) {
      const staff = this.db.prepare("SELECT id,organization_id,role,active FROM staff_users WHERE id=?")
        .get(job.actor_staff_id) as { id: number; organization_id: number; role: "admin" | "user"; active: number } | undefined;
      if (!staff || staff.organization_id !== job.organization_id || staff.active !== 1) throw new Error("deferred_authorization_revoked");
      return authorizedAiStaffContext({
        id: staff.id, organization_id: staff.organization_id, role: staff.role, active: 1, permissionChecked: true,
      });
    }
    if (job.actor_kind === "workflow" || job.actor_kind === "system") {
      return authorizedAiSystemContext({
        organizationId: job.organization_id,
        actor: job.actor_kind,
        source: "authorized_system_job",
        tenantResolved: true,
      });
    }
    throw new Error("deferred_authorization_revoked");
  }

  private validateFor(job: AiDeferredJob, input: Record<string, unknown>, value: unknown): unknown {
    if (job.task === "compile_workflow") {
      const references = record(input.references) as unknown as WorkflowReferences | null;
      if (!references) return null;
      try {
        const validation = validateWorkflowDefinition(value, references);
        return validation.ok ? validation.definition : null;
      } catch { return null; }
    }
    if (job.task === "draft_reply") {
      const candidate = input as unknown as ReplyDraftInput;
      if (!record(candidate.facts) || typeof candidate.renderedTemplate !== "string" ||
          typeof candidate.subject !== "string" || !Array.isArray(candidate.requiredFacts)) return null;
      return validateReplyDraft(value, candidate);
    }
    if (job.task === "extract_unresolved_fields") return strictVisionValidator(value);
    if (job.task === "classify_intent") {
      const categories = Array.isArray(input.categories) ? input.categories : [];
      const item = record(value);
      if (!item || item.abstain === true || typeof item.label !== "string" || !categories.includes(item.label) ||
          typeof item.confidence !== "number" || !Number.isFinite(item.confidence) || item.confidence < 0 || item.confidence > 1) return null;
      return { label: item.label, confidence: item.confidence, source: "gemini" };
    }
    return null;
  }

  private applyOutput(job: AiDeferredJob, input: Record<string, unknown>, output: unknown, operationId: string): void {
    if (job.task === "compile_workflow") {
      const references = record(input.references) as unknown as WorkflowReferences;
      const definition = output as WorkflowDefinition;
      if (!references || !definition) throw new Error("deferred_apply_failed");
      const version = new WorkflowVersionRepository(this.db).saveDraft({
        organizationId: job.organization_id, definition, references, actor: "deferred-worker", staffId: job.actor_staff_id,
      });
      this.repo.audit(null, "system", "ai_workflow_draft_created",
        `deferred_job=${job.id}; version=${version.version}; operation=${operationId}; validated=1; activated=0`);
      return;
    }
    if (job.task === "draft_reply") {
      const reply = input as unknown as ReplyDraftInput;
      const draft = record(output)?.draft;
      if (typeof draft !== "string") throw new Error("deferred_apply_failed");
      writeAiReplyDraft(this.repo, reply, operationId, draft);
      this.repo.audit(null, "system", "ai_reply_draft_created",
        `deferred_job=${job.id}; operation=${operationId}; needs_approval=1; sent=0; approved=0`);
      return;
    }
    throw new Error("deferred_apply_failed");
  }

  private requeue(job: AiDeferredJob, reason: string, now: Date, nowIso: string): AiDeferredProcessResult {
    const safeReason = reason.slice(0, 100);
    if (job.attempt_count >= job.max_attempts) {
      this.setJobState(job.id, "needs_review", "deferred_attempts_exhausted", true, nowIso);
      return { jobId: job.id, status: "needs_review", reason: "deferred_attempts_exhausted" };
    }
    const delay = Math.min(60_000, 1_000 * 2 ** Math.min(job.attempt_count, 6));
    this.db.prepare(`UPDATE ai_task_queue SET status='queued',reason_code=?,lease_owner=NULL,lease_until=NULL,
      next_attempt_at=?,last_error_code=?,updated_at=? WHERE id=? AND status IN ('running','queued') AND operation_id IS NULL`)
      .run(safeReason, new Date(now.getTime() + delay).toISOString(), safeReason, nowIso, job.id);
    return { jobId: job.id, status: "queued", reason: safeReason };
  }

  private setJobState(jobId: number, status: AiDeferredProcessResult["status"], reason: string, purge: boolean, nowIso: string): void {
    this.db.transaction(() => this.setJobStateRaw(jobId, status, reason, purge, nowIso)).immediate();
  }

  private setJobStateRaw(jobId: number, status: AiDeferredProcessResult["status"], reason: string, purge: boolean, nowIso: string): void {
    this.db.prepare(`UPDATE ai_task_queue SET status=?,reason_code=?,lease_owner=NULL,lease_until=NULL,
      last_error_code=?,updated_at=? WHERE id=?`)
      .run(status, reason.slice(0, 100), reason.slice(0, 100), nowIso, jobId);
    if (purge) this.db.prepare("DELETE FROM ai_deferred_inputs WHERE job_id=?").run(jobId);
  }
}
