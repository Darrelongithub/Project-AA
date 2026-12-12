import type { Repo } from "../db/repo";
import { toExistingWorkflowRules, validateWorkflowDefinition, WorkflowVersionRepository, type WorkflowDefinition } from "./workflow";
import { caseTypeIdForCode, workflowReferencesForRepo } from "./workflow-references";

export class WorkflowActivationError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "WorkflowActivationError";
  }
}

export interface WorkflowActivationInput {
  organizationId: number;
  staffId: number;
  staffRole: string;
  actor: string;
  version?: number;
  expectedActiveVersion: number | null;
  idempotencyKey: string;
  explicitApproval: boolean;
  note?: string;
}

export interface WorkflowActivationRecord {
  id: number;
  action: string;
  version: number | null;
  actor: string;
  note: string;
  created_at: string;
}

/**
 * One transactional boundary between immutable workflow versions and the
 * existing workflow_rules engine. Structured-form rules (source NULL) are
 * never replaced. Activation never sends or changes a case outcome.
 */
export class WorkflowActivationService {
  private readonly versions: WorkflowVersionRepository;

  constructor(private readonly repo: Repo) {
    this.versions = new WorkflowVersionRepository(repo.db);
  }

  activeVersionNumber(organizationId: number): number | null {
    return this.versions.activeVersion(organizationId)?.version ?? null;
  }

  activations(organizationId: number, limit = 30): WorkflowActivationRecord[] {
    return this.repo.db.prepare(`SELECT a.id,a.action,v.version,a.actor,a.note,a.created_at
      FROM workflow_activations a LEFT JOIN workflow_versions v ON v.id=a.workflow_version_id
      WHERE a.organization_id=? ORDER BY a.id DESC LIMIT ?`).all(organizationId, limit) as WorkflowActivationRecord[];
  }

  activate(input: WorkflowActivationInput): void { this.publish("activate", input); }
  rollback(input: WorkflowActivationInput): void { this.publish("rollback", input); }
  deactivate(input: WorkflowActivationInput): void { this.publish("deactivate", input); }

  private publish(action: "activate" | "rollback" | "deactivate", input: WorkflowActivationInput): void {
    const orgId = input.organizationId;
    if (!Number.isSafeInteger(orgId) || orgId < 1 || !Number.isSafeInteger(input.staffId) || input.staffId < 1 ||
        input.staffRole !== "admin" || input.explicitApproval !== true || !/^[a-zA-Z0-9:_-]{8,160}$/.test(input.idempotencyKey)) {
      throw new WorkflowActivationError("activation_invalid_approval", "An explicit workspace-admin approval and fresh request key are required.");
    }
    if (action !== "deactivate" && (!Number.isSafeInteger(input.version) || (input.version ?? 0) < 1)) {
      throw new WorkflowActivationError("activation_version_not_found", "Choose a workflow version in this workspace.");
    }
    const active = this.versions.activeVersion(orgId);
    if ((active?.version ?? null) !== input.expectedActiveVersion) {
      throw new WorkflowActivationError("activation_conflict", "The active workflow changed. Refresh and approve the current version explicitly.");
    }
    const version = action === "deactivate" ? active : this.versions.getVersion(orgId, input.version!);
    if (!version || (action !== "deactivate" && !version)) {
      throw new WorkflowActivationError("activation_version_not_found", "Workflow version not found in this workspace.");
    }
    if (action === "deactivate" && !version) return;

    let rules: ReturnType<typeof toExistingWorkflowRules> = [];
    if (action !== "deactivate") {
      const references = workflowReferencesForRepo(this.repo, orgId);
      let snapshot: unknown;
      try { snapshot = JSON.parse(version.content_json); } catch {
        throw new WorkflowActivationError("workflow_schema_invalid", "The immutable workflow snapshot cannot be read.");
      }
      const validation = validateWorkflowDefinition(snapshot, references);
      if (!validation.ok || !validation.definition) {
        throw new WorkflowActivationError("workflow_wrong_tenant_reference", "Current tenant references no longer validate this version.");
      }
      rules = toExistingWorkflowRules(validation.definition as WorkflowDefinition, orgId,
        (code) => caseTypeIdForCode(this.repo, orgId, code));
    }

    const apply = this.repo.db.transaction(() => {
      // Append-only approval record and replay check. Its nested immediate
      // transaction is a SQLite savepoint inside this same transaction.
      if (action === "deactivate") {
        this.versions.deactivate({
          organizationId: orgId, staffId: input.staffId, role: input.staffRole,
          idempotencyKey: input.idempotencyKey, explicitApproval: true,
        });
      } else {
        this.versions.activate({
          organizationId: orgId, version: input.version!, staffId: input.staffId, role: input.staffRole,
          action, idempotencyKey: input.idempotencyKey, explicitApproval: true, note: input.note,
        });
      }
      // Replace only rows published from an earlier immutable AI version.
      this.repo.db.prepare(`DELETE FROM workflow_rules WHERE organization_id=? AND source_workflow_version_id IS NOT NULL`).run(orgId);
      if (action !== "deactivate") {
        const insert = this.repo.db.prepare(`INSERT INTO workflow_rules
          (organization_id,case_type_id,kind,name,position,enabled,conditions,action,source_workflow_version_id)
          VALUES (?,?,?,?,?,1,?,?,?)`);
        for (const rule of rules) {
          insert.run(orgId, rule.case_type_id, rule.kind, rule.name, rule.position,
            JSON.stringify(rule.conditions), JSON.stringify(rule.action), version.id);
        }
        this.repo.db.prepare(`INSERT INTO workflow_active_versions (organization_id,workflow_version_id,updated_at)
          VALUES (?,?,datetime('now')) ON CONFLICT(organization_id) DO UPDATE SET
          workflow_version_id=excluded.workflow_version_id,updated_at=datetime('now')`).run(orgId, version.id);
      } else {
        this.repo.db.prepare("DELETE FROM workflow_active_versions WHERE organization_id=?").run(orgId);
      }
      const held = this.repo.db.prepare(`UPDATE outbox SET needs_approval=1,claimed_at=NULL
        WHERE mode='queued' AND source_ai_operation_id IS NOT NULL
          AND applicant_id IN (SELECT id FROM applicants WHERE organization_id=?)`).run(orgId);
      if (held.changes > 0) {
        this.repo.audit(null, input.actor, "workflow_policy_changed_held_draft",
          `${action}; held ${held.changes} unsent AI draft(s) for human review; no mail sent`);
      }
      this.repo.audit(null, input.actor, `workflow_${action === "rollback" ? "rollback" : action === "deactivate" ? "deactivation" : "activation"}`,
        `${action}; version=${action === "deactivate" ? active?.version ?? 0 : input.version}; request=${input.idempotencyKey}; live_rules=${rules.length}; preview_never_sends=1`);
    });
    try {
      apply.immediate();
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      if (/reused for different/i.test(message)) throw new WorkflowActivationError("activation_replay_conflict", message);
      if (/never activated/i.test(message)) throw new WorkflowActivationError("rollback_never_activated", message);
      if (/not found/i.test(message)) throw new WorkflowActivationError("activation_version_not_found", message);
      throw new WorkflowActivationError("activation_failed", "Workflow activation did not complete; live rules were not changed.");
    }
  }
}
