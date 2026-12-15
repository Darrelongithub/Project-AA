import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { conditionMatches, type RuleAction, type RuleCondition, type RuleMatchInput } from "../rules/workflow";
import type { AiAuthorizationContext, AiTaskResult } from "./gateway";
import { screenWorkflowInstruction, WorkflowInstructionHold } from "./workflow-instructions";
import type { AiRuntime } from "./policy";

export const WORKFLOW_SCHEMA_VERSION = "workflow-rules-v1";
const MAX_WORKFLOW_BYTES = 24_000;
const MAX_RULES = 40;
const MAX_CONDITIONS = 8;
const MAX_ACTIONS = 4;

export type SafeWorkflowAction =
  | { kind: "route"; queue: string; stage?: string }
  | { kind: "link_case"; target: "deterministic_match" }
  | { kind: "check_documents"; documentKeys: string[] }
  | { kind: "request_documents"; documentKeys: string[]; templateKey: string }
  | { kind: "acknowledge"; templateKey: string }
  | { kind: "draft"; templateKey: string }
  | { kind: "review" }
  | { kind: "schedule_reminder"; reminderKey: string };

export interface WorkflowRuleDraft {
  name: string;
  priority: number;
  kind: "intake" | "response";
  caseTypeCode?: string | null;
  conditions: RuleCondition[];
  actions: SafeWorkflowAction[];
}

export interface WorkflowDefinition {
  schemaVersion: typeof WORKFLOW_SCHEMA_VERSION;
  name: string;
  conflictPolicy: "review";
  rules: WorkflowRuleDraft[];
}

export interface WorkflowReferences {
  caseTypeCodes: string[];
  categoryKeys: string[];
  queueKeys: string[];
  stageKeys: string[];
  staffIds: number[];
  templateKeys: string[];
  documentKeys: string[];
  reminderKeys: string[];
}

export interface WorkflowValidation {
  ok: boolean;
  definition?: WorkflowDefinition;
  errors: string[];
  questions: string[];
}

export interface WorkflowVersion {
  id: number;
  organization_id: number;
  version: number;
  schema_version: string;
  content_json: string;
  content_sha256: string;
  created_by_staff_id: number | null;
  created_by_actor: string;
  created_at: string;
}

export interface WorkflowPreviewInput extends RuleMatchInput {
  organizationId: number;
  caseTypeCode?: string | null;
  kind?: "intake" | "response";
}

function record(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}
function onlyKeys(value: Record<string, unknown>, allowed: string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}
function validString(value: unknown, max = 120): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.trim().length <= max && !/[\r\n\0]/.test(value);
}
function unique(values: string[]): string[] { return [...new Set(values.map((value) => value.trim()).filter(Boolean))]; }
function hasReference(values: string[], key: string): boolean { return values.includes(key); }
function validCondition(value: unknown): value is RuleCondition {
  const item = record(value);
  if (!item || typeof item.field !== "string") return false;
  switch (item.field) {
    case "always": return onlyKeys(item, ["field", "value"]) && item.value === true;
    case "sender_state": return onlyKeys(item, ["field", "value"]) && ["known", "unknown"].includes(String(item.value));
    case "has_attachments": return onlyKeys(item, ["field", "value"]) && typeof item.value === "boolean";
    case "body_is_ref": return onlyKeys(item, ["field", "value"]) && item.value === true;
    case "signals": return onlyKeys(item, ["field", "value"]) && item.value === "configured_intake";
    case "subject": case "body": case "text":
      return onlyKeys(item, ["field", "op", "values"]) && ["contains_any", "contains_all", "not_contains"].includes(String(item.op)) &&
        Array.isArray(item.values) && item.values.length > 0 && item.values.length <= 8 && item.values.every((entry) => validString(entry, 80));
    case "category":
      return onlyKeys(item, ["field", "op", "values"]) && ["in", "not_in"].includes(String(item.op)) &&
        Array.isArray(item.values) && item.values.length > 0 && item.values.length <= 8 && item.values.every((entry) => validString(entry, 80));
    case "docs_state": {
      const values = Array.isArray(item.values) ? item.values : Array.isArray(item.value) ? item.value : typeof item.value === "string" ? [item.value] : [];
      return onlyKeys(item, ["field", "value", "values"]) && values.length > 0 && values.length <= 5 &&
        values.every((entry) => ["complete", "empty", "missing", "any", "dirty"].includes(String(entry)));
    }
    default: return false;
  }
}

function validAction(value: unknown): value is SafeWorkflowAction {
  const item = record(value);
  if (!item || typeof item.kind !== "string") return false;
  const documentKeysValid = (entries: unknown): entries is string[] => Array.isArray(entries) && entries.length > 0 && entries.length <= 20 && entries.every((entry) => validString(entry, 80));
  switch (item.kind) {
    case "route": return onlyKeys(item, ["kind", "queue", "stage"]) && validString(item.queue) && (item.stage === undefined || validString(item.stage));
    case "link_case": return onlyKeys(item, ["kind", "target"]) && item.target === "deterministic_match";
    case "check_documents": return onlyKeys(item, ["kind", "documentKeys"]) && documentKeysValid(item.documentKeys);
    case "request_documents": return onlyKeys(item, ["kind", "documentKeys", "templateKey"]) && documentKeysValid(item.documentKeys) && validString(item.templateKey);
    case "acknowledge": case "draft": return onlyKeys(item, ["kind", "templateKey"]) && validString(item.templateKey);
    case "review": return onlyKeys(item, ["kind"]);
    case "schedule_reminder": return onlyKeys(item, ["kind", "reminderKey"]) && validString(item.reminderKey);
    default: return false;
  }
}

/** Strict, deterministic validator for model proposals or hand-authored JSON. */
export function validateWorkflowDefinition(raw: unknown, refs: WorkflowReferences): WorkflowValidation {
  const errors: string[] = [];
  const questions: string[] = [];
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    if (Buffer.byteLength(raw, "utf8") > MAX_WORKFLOW_BYTES) return { ok: false, errors: ["Workflow proposal exceeds the byte limit."], questions };
    try { parsed = JSON.parse(raw); } catch { return { ok: false, errors: ["Workflow proposal is not valid JSON."], questions }; }
  }
  const root = record(parsed);
  if (!root || !onlyKeys(root, ["schemaVersion", "name", "conflictPolicy", "rules"])) return { ok: false, errors: ["Workflow must be a strict workflow-rules-v1 object with no extra keys."], questions };
  if (root.schemaVersion !== WORKFLOW_SCHEMA_VERSION) errors.push("Unsupported workflow schema version.");
  if (!validString(root.name, 100)) errors.push("Workflow name is required (maximum 100 characters).");
  if (root.conflictPolicy !== "review") errors.push("Conflict policy must be review.");
  if (!Array.isArray(root.rules) || root.rules.length === 0 || root.rules.length > MAX_RULES) errors.push(`Workflow must contain 1–${MAX_RULES} rules.`);
  const definitions: WorkflowRuleDraft[] = [];
  const names = new Set<string>();
  for (const [index, rawRule] of (Array.isArray(root.rules) ? root.rules : []).entries()) {
    const rule = record(rawRule);
    const prefix = `Rule ${index + 1}`;
    if (!rule || !onlyKeys(rule, ["name", "priority", "kind", "caseTypeCode", "conditions", "actions"])) { errors.push(`${prefix} has unknown fields or is not an object.`); continue; }
    if (!validString(rule.name, 100)) { errors.push(`${prefix} needs a name.`); continue; }
    const normalizedName = rule.name.trim().toLowerCase();
    if (names.has(normalizedName)) errors.push(`${prefix} duplicates a rule name.`);
    names.add(normalizedName);
    if (!Number.isSafeInteger(rule.priority) || (rule.priority as number) < 0 || (rule.priority as number) > 1_000_000) errors.push(`${prefix} priority must be an integer from 0 to 1000000.`);
    if (rule.kind !== "intake" && rule.kind !== "response") errors.push(`${prefix} kind must be intake or response.`);
    const caseTypeCode = rule.caseTypeCode === undefined || rule.caseTypeCode === null ? null : validString(rule.caseTypeCode, 80) ? rule.caseTypeCode.trim() : null;
    if (rule.caseTypeCode !== undefined && rule.caseTypeCode !== null && !caseTypeCode) errors.push(`${prefix} has an invalid case-type reference.`);
    if (caseTypeCode && !hasReference(refs.caseTypeCodes, caseTypeCode)) questions.push(`${prefix}: choose a real tenant-owned case type for “${caseTypeCode}”.`);
    if (!Array.isArray(rule.conditions) || rule.conditions.length === 0 || rule.conditions.length > MAX_CONDITIONS || !rule.conditions.every(validCondition)) errors.push(`${prefix} conditions must use the supported bounded rule-condition schema.`);
    if (!Array.isArray(rule.actions) || rule.actions.length === 0 || rule.actions.length > MAX_ACTIONS || !rule.actions.every(validAction)) errors.push(`${prefix} actions must use the supported bounded action schema; arbitrary code, HTTP, tools and send actions are forbidden.`);
    const conditions = Array.isArray(rule.conditions) && rule.conditions.every(validCondition) ? rule.conditions : [];
    const actions = Array.isArray(rule.actions) && rule.actions.every(validAction) ? rule.actions : [];
    for (const condition of conditions) {
      if (condition.field === "category") {
        for (const key of condition.values) if (!hasReference(refs.categoryKeys, key)) questions.push(`${prefix}: select a message category configured in this workspace.`);
      }
    }
    if (actions.some((action) => action.kind === "link_case") && !conditions.some((condition) => condition.field === "body_is_ref" || (condition.field === "sender_state" && condition.value === "known"))) {
      errors.push(`${prefix} may link only after a deterministic reference or known-sender match.`);
    }
    for (const action of actions) {
      if (action.kind === "route") {
        if (!hasReference(refs.queueKeys, action.queue)) questions.push(`${prefix}: select a queue configured in this workspace.`);
        if (action.stage && !hasReference(refs.stageKeys, action.stage)) questions.push(`${prefix}: select a stage configured in this workspace.`);
      } else if (action.kind === "check_documents" || action.kind === "request_documents") {
        for (const key of action.documentKeys) if (!hasReference(refs.documentKeys, key)) questions.push(`${prefix}: “${key}” is not a configured document requirement.`);
        if (action.kind === "request_documents" && !hasReference(refs.templateKeys, action.templateKey)) questions.push(`${prefix}: select a tenant-owned request template.`);
      } else if (action.kind === "acknowledge" || action.kind === "draft") {
        if (!hasReference(refs.templateKeys, action.templateKey)) questions.push(`${prefix}: select a tenant-owned template.`);
      } else if (action.kind === "schedule_reminder" && !hasReference(refs.reminderKeys, action.reminderKey)) {
        questions.push(`${prefix}: select a permitted reminder setting; the model cannot invent its date or promise.`);
      }
    }
    if (conditions.length && actions.length && Number.isSafeInteger(rule.priority) && (rule.kind === "intake" || rule.kind === "response")) definitions.push({
      name: rule.name.trim(), priority: rule.priority as number, kind: rule.kind, caseTypeCode, conditions, actions,
    });
  }
  if (definitions.some((rule) => rule.actions.some((action) => action.kind === "acknowledge" || action.kind === "draft" || action.kind === "request_documents"))) {
    // Messages are always drafts in this layer. Any delivery is an existing
    // human-approved outbox action under the single sender authority.
  }
  if (errors.length || questions.length) return { ok: false, errors: unique(errors), questions: unique(questions) };
  const definition: WorkflowDefinition = {
    schemaVersion: WORKFLOW_SCHEMA_VERSION,
    name: String(root.name).trim(),
    conflictPolicy: "review",
    rules: definitions.sort((a, b) => a.priority - b.priority || a.name.localeCompare(b.name)),
  };
  return { ok: true, definition, errors: [], questions: [] };
}

function normalizeWorkflowReferences(raw: WorkflowReferences): WorkflowReferences {
  const stringFields: Array<keyof Omit<WorkflowReferences, "staffIds">> = [
    "caseTypeCodes", "categoryKeys", "queueKeys", "stageKeys", "templateKeys", "documentKeys", "reminderKeys",
  ];
  const refs = raw as unknown as Record<string, unknown>;
  const normalized: Record<string, unknown> = {};
  for (const field of stringFields) {
    const values = refs[field];
    if (!Array.isArray(values) || values.length > 200 || !values.every((value) => validString(value, 80))) {
      throw new Error(`Workflow reference list ${field} is invalid or too large.`);
    }
    normalized[field] = unique(values as string[]);
  }
  if (!Array.isArray(refs.staffIds) || refs.staffIds.length > 200 ||
      !refs.staffIds.every((value) => Number.isSafeInteger(value) && value > 0)) {
    throw new Error("Workflow staff reference list is invalid or too large.");
  }
  normalized.staffIds = [...new Set(refs.staffIds as number[])].sort((a, b) => a - b);
  return normalized as unknown as WorkflowReferences;
}

/**
 * Compile one proposal through the same owner-approved gateway as extraction
 * and classification. The description is transient; the durable operation
 * record contains only its byte count, hash-key, budget, and outcome metadata.
 * Even successful model output is only a proposal until separately validated
 * against tenant references and then explicitly saved as an immutable draft.
 */
export async function compileWorkflowDraft(runtime: AiRuntime, input: {
  context: AiAuthorizationContext;
  idempotencyKey: string;
  description: string;
  references: WorkflowReferences;
}): Promise<{ result: AiTaskResult<unknown>; validation?: WorkflowValidation }> {
  if (typeof input.description !== "string" || !input.description.trim() || Buffer.byteLength(input.description, "utf8") > 8_000) {
    throw new Error("Workflow description must contain 1–8000 UTF-8 bytes.");
  }
  const references = normalizeWorkflowReferences(input.references);
  const screen = screenWorkflowInstruction(input.description, references);
  if (!screen.ok) throw new WorkflowInstructionHold(screen.code, screen.questions);
  const result = await runtime.gateway.run({
    context: input.context,
    task: "compile_workflow",
    idempotencyKey: input.idempotencyKey,
    input: { description: input.description, references },
    replay: {
      sourceKind: "operator_instruction",
      sourceId: `workflow:${createHash("sha256").update(input.description).digest("hex").slice(0, 32)}`,
    },
    validateOutput: (value) => {
      if (!record(value)) return null;
      try {
        return Buffer.byteLength(JSON.stringify(value), "utf8") <= MAX_WORKFLOW_BYTES ? value : null;
      } catch {
        return null;
      }
    },
  });
  return result.status === "succeeded"
    ? { result, validation: validateWorkflowDefinition(result.output, references) }
    : { result };
}

function existingAction(actions: SafeWorkflowAction[]): RuleAction {
  const result: RuleAction = {};
  for (const action of actions) {
    switch (action.kind) {
      case "route": result.queue = action.queue; if (action.stage) result.stage = action.stage; break;
      case "link_case": result.decision = "attach"; break;
      case "check_documents": break; // conditions use the existing docs_state evaluator
      case "request_documents": result.reply_action = "draft"; result.template_key = action.templateKey; result.request_info = true; break;
      case "acknowledge": case "draft": result.reply_action = "draft"; result.template_key = action.templateKey; break;
      case "review": result.decision = "review"; result.reply_action = "hold"; break;
      case "schedule_reminder": result.followup = "ladder"; result.followup_action = "draft"; break;
    }
  }
  return result;
}

export interface WorkflowPreview {
  previewOnly: true;
  canSend: false;
  version: number | null;
  outcome: "matched" | "review";
  matchedRules: string[];
  actions: SafeWorkflowAction[];
  reason: string;
}

/** Preview uses the repository's deterministic scope/order semantics; no sender is available here. */
export function previewWorkflow(definition: WorkflowDefinition, input: WorkflowPreviewInput, version: number | null = null): WorkflowPreview {
  if (!Number.isSafeInteger(input.organizationId) || input.organizationId < 1) throw new Error("Authorized workspace context is required for workflow preview.");
  const matched = definition.rules.filter((rule) =>
    (!input.kind || rule.kind === input.kind) &&
    (!rule.caseTypeCode || rule.caseTypeCode === input.caseTypeCode) &&
    rule.conditions.every((condition) => conditionMatches(condition, input))
  ).sort((a, b) => Number(!a.caseTypeCode) - Number(!b.caseTypeCode) || a.priority - b.priority || a.name.localeCompare(b.name));
  if (matched.length === 0) return { previewOnly: true, canSend: false, version, outcome: "review", matchedRules: [], actions: [{ kind: "review" }], reason: "No rule matched; route to human review." };
  const first = matched[0];
  const tied = matched.filter((rule) => rule.caseTypeCode === first.caseTypeCode && rule.priority === first.priority);
  const signatures = new Set(tied.map((rule) => JSON.stringify(rule.actions)));
  if (tied.length > 1 && signatures.size > 1) return { previewOnly: true, canSend: false, version, outcome: "review", matchedRules: tied.map((rule) => rule.name), actions: [{ kind: "review" }], reason: "Conflicting rules at the same priority; fail to human review." };
  const chosen = tied[0];
  return { previewOnly: true, canSend: false, version, outcome: "matched", matchedRules: tied.map((rule) => rule.name), actions: chosen.actions, reason: `Matched ${chosen.name}; all reply actions remain drafts, and no email was sent.` };
}

/** Mapping is intentionally restricted to the existing rule action contract. */
export function toExistingWorkflowRules(definition: WorkflowDefinition, organizationId: number,
  resolveCaseTypeId: (caseTypeCode: string) => number | null): Array<{
  organization_id: number; case_type_id: number | null; kind: "intake" | "response"; name: string; position: number;
  enabled: number; conditions: RuleCondition[]; action: RuleAction;
}> {
  if (!Number.isSafeInteger(organizationId) || organizationId < 1) throw new Error("Authorized organization id required.");
  return definition.rules.map((rule, position) => {
    const caseTypeId = rule.caseTypeCode ? resolveCaseTypeId(rule.caseTypeCode) : null;
    if (rule.caseTypeCode && (!Number.isSafeInteger(caseTypeId) || (caseTypeId ?? 0) < 1)) throw new Error("Workflow case-type reference no longer resolves inside this organization.");
    return {
      organization_id: organizationId,
      case_type_id: caseTypeId,
      kind: rule.kind,
      name: rule.name,
      position,
      enabled: 1,
      conditions: rule.conditions,
      action: existingAction(rule.actions),
    };
  });
}

export class WorkflowVersionRepository {
  constructor(private readonly db: Database.Database) {}

  listVersions(organizationId: number, limit = 50): WorkflowVersion[] {
    if (!Number.isSafeInteger(organizationId) || organizationId < 1 || !Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
      throw new Error("Invalid workflow version query.");
    }
    return this.db.prepare(`SELECT * FROM workflow_versions WHERE organization_id=? ORDER BY version DESC LIMIT ?`)
      .all(organizationId, limit) as WorkflowVersion[];
  }

  getVersion(organizationId: number, versionNumber: number): WorkflowVersion | null {
    if (!Number.isSafeInteger(organizationId) || organizationId < 1 || !Number.isSafeInteger(versionNumber) || versionNumber < 1) return null;
    return (this.db.prepare(`SELECT * FROM workflow_versions WHERE organization_id=? AND version=?`)
      .get(organizationId, versionNumber) as WorkflowVersion | undefined) ?? null;
  }

  saveDraft(input: { organizationId: number; definition: WorkflowDefinition; references: WorkflowReferences; actor: string; staffId?: number | null }): WorkflowVersion {
    if (!Number.isSafeInteger(input.organizationId) || input.organizationId < 1) throw new Error("An authorized organization id is required.");
    if (input.staffId !== undefined && input.staffId !== null && (!Number.isSafeInteger(input.staffId) || input.staffId < 1)) throw new Error("Invalid workflow author.");
    const references = normalizeWorkflowReferences(input.references);
    const validation = validateWorkflowDefinition(input.definition, references);
    if (!validation.ok || !validation.definition) throw new Error("Workflow cannot be versioned until all schema errors and missing-setting questions are resolved.");
    const definition = validation.definition;
    const serialized = JSON.stringify(definition);
    if (Buffer.byteLength(serialized, "utf8") > MAX_WORKFLOW_BYTES) throw new Error("Workflow snapshot exceeds the size limit.");
    const hash = createHash("sha256").update(serialized).digest("hex");
    const actor = input.actor.trim().replace(/[\r\n\0]/g, " ").slice(0, 120);
    if (!actor) throw new Error("Workflow versions need an attributed author.");
    return this.db.transaction(() => {
      const previous = this.db.prepare(`SELECT * FROM workflow_versions WHERE organization_id=? AND content_sha256=?`)
        .get(input.organizationId, hash) as WorkflowVersion | undefined;
      if (previous) return previous;
      const nextVersion = Number((this.db.prepare(`SELECT COALESCE(MAX(version),0)+1 AS n FROM workflow_versions WHERE organization_id=?`)
        .get(input.organizationId) as { n: number }).n);
      this.db.prepare(`INSERT INTO workflow_versions
        (organization_id,version,schema_version,content_json,content_sha256,created_by_staff_id,created_by_actor)
        VALUES (?,?,?,?,?,?,?)`).run(input.organizationId, nextVersion, definition.schemaVersion, serialized, hash, input.staffId ?? null, actor);
      return this.db.prepare(`SELECT * FROM workflow_versions WHERE organization_id=? AND version=?`)
        .get(input.organizationId, nextVersion) as WorkflowVersion;
    }).immediate();
  }

  activate(input: { organizationId: number; version: number; staffId: number; role: string; action?: "activate" | "rollback"; idempotencyKey: string; explicitApproval: true; note?: string }): void {
    if (!Number.isSafeInteger(input.organizationId) || input.organizationId < 1 || !Number.isSafeInteger(input.staffId) || input.staffId < 1 || input.role !== "admin" || input.explicitApproval !== true) {
      throw new Error("An explicit workspace-admin approval is required to activate a workflow.");
    }
    const action = input.action ?? "activate";
    if (action !== "activate" && action !== "rollback") throw new Error("Invalid workflow activation action.");
    const key = input.idempotencyKey.trim();
    if (!key || key.length > 160 || /[\r\n\0]/.test(key)) throw new Error("Activation idempotency key is required.");
    const note = (input.note ?? "").replace(/[\r\n\0]/g, " ").slice(0, 300);
    this.db.transaction(() => {
      const previousRequest = this.db.prepare(`SELECT workflow_version_id,action,actor_staff_id,note FROM workflow_activations
        WHERE organization_id=? AND idempotency_key=?`).get(input.organizationId, key) as {
          workflow_version_id: number; action: string; actor_staff_id: number | null; note: string;
        } | undefined;
      if (previousRequest) {
        const requestedVersion = this.db.prepare(`SELECT id FROM workflow_versions WHERE organization_id=? AND version=?`)
          .get(input.organizationId, input.version) as { id: number } | undefined;
        if (requestedVersion?.id === previousRequest.workflow_version_id && previousRequest.action === action &&
            previousRequest.actor_staff_id === input.staffId && previousRequest.note === note) return;
        throw new Error("Activation idempotency key was reused for different workflow facts.");
      }
      const version = this.db.prepare(`SELECT id FROM workflow_versions WHERE organization_id=? AND version=?`)
        .get(input.organizationId, input.version) as { id: number } | undefined;
      if (!version) throw new Error("Workflow version not found in this workspace.");
      if (action === "rollback") {
        const previouslyActivated = this.db.prepare(`SELECT 1 FROM workflow_activations WHERE organization_id=? AND workflow_version_id=?
          AND action IN ('activate','rollback') LIMIT 1`).get(input.organizationId, version.id);
        if (!previouslyActivated) throw new Error("Rollback target was never activated in this workspace.");
      }
      this.db.prepare(`INSERT INTO workflow_activations
        (organization_id,workflow_version_id,action,idempotency_key,actor_staff_id,actor,note)
        VALUES (?,?,?,?,?,?,?)`).run(input.organizationId, version.id, action, key, input.staffId, `staff:${input.staffId}`, note);
    }).immediate();
  }

  deactivate(input: { organizationId: number; staffId: number; role: string; idempotencyKey: string; explicitApproval: true }): void {
    if (!Number.isSafeInteger(input.organizationId) || input.organizationId < 1 || input.role !== "admin" ||
        !Number.isSafeInteger(input.staffId) || input.staffId < 1 || input.explicitApproval !== true) {
      throw new Error("An explicit workspace-admin approval is required.");
    }
    const key = input.idempotencyKey.trim();
    if (!key || key.length > 160 || /[\r\n\0]/.test(key)) throw new Error("Deactivation idempotency key is required.");
    this.db.transaction(() => {
      const previousRequest = this.db.prepare(`SELECT workflow_version_id,action,actor_staff_id FROM workflow_activations
        WHERE organization_id=? AND idempotency_key=?`).get(input.organizationId, key) as {
          workflow_version_id: number; action: string; actor_staff_id: number | null;
        } | undefined;
      if (previousRequest) {
        const active = this.activeVersion(input.organizationId);
        if (previousRequest.action === "deactivate" && previousRequest.actor_staff_id === input.staffId &&
            (!active || active.id === previousRequest.workflow_version_id)) return;
        throw new Error("Deactivation idempotency key was reused for different workflow facts.");
      }
      const active = this.activeVersion(input.organizationId);
      if (!active) return;
      this.db.prepare(`INSERT INTO workflow_activations
        (organization_id,workflow_version_id,action,idempotency_key,actor_staff_id,actor,note)
        VALUES (?,?, 'deactivate',?,?,?,?)`).run(input.organizationId, active.id, key, input.staffId, `staff:${input.staffId}`, "explicitly deactivated");
    }).immediate();
  }

  activeVersion(organizationId: number): WorkflowVersion | null {
    if (!Number.isSafeInteger(organizationId) || organizationId < 1) throw new Error("Invalid workflow workspace.");
    const row = this.db.prepare(`SELECT v.*,a.action FROM workflow_activations a
      JOIN workflow_versions v ON v.id=a.workflow_version_id AND v.organization_id=a.organization_id
      WHERE a.organization_id=? ORDER BY a.id DESC LIMIT 1`).get(organizationId) as (WorkflowVersion & { action: string }) | undefined;
    if (!row || row.action === "deactivate") return null;
    const { action: _action, ...version } = row;
    return version;
  }

  recordRun(input: { organizationId: number; runKey: string; triggerKind: string; status: "completed" | "review" | "failed" | "cancelled"; resultCode: string; actor: "staff" | "workflow" | "system"; staffId?: number | null }): number {
    if (!Number.isSafeInteger(input.organizationId) || input.organizationId < 1) throw new Error("Authorized organization id required.");
    const key = input.runKey.trim();
    const triggerKind = input.triggerKind.trim().replace(/[\r\n\0]/g, " ").slice(0, 80);
    const resultCode = input.resultCode.trim().replace(/[\r\n\0]/g, " ").slice(0, 100);
    if (!key || key.length > 180 || /[\r\n\0]/.test(key)) throw new Error("Workflow run idempotency key required.");
    if (!triggerKind || !resultCode || !["completed", "review", "failed", "cancelled"].includes(input.status) ||
        !["staff", "workflow", "system"].includes(input.actor)) throw new Error("Invalid workflow run facts.");
    if (input.actor === "staff" && (!Number.isSafeInteger(input.staffId) || (input.staffId ?? 0) < 1)) throw new Error("Staff workflow runs must be attributed.");
    return this.db.transaction(() => {
      const existing = this.db.prepare(`SELECT id,trigger_kind,status,result_code,actor_kind,actor_staff_id FROM workflow_runs
        WHERE organization_id=? AND run_key=?`).get(input.organizationId, key) as {
          id: number; trigger_kind: string; status: string; result_code: string; actor_kind: string; actor_staff_id: number | null;
        } | undefined;
      if (existing) {
        if (existing.trigger_kind !== triggerKind || existing.status !== input.status || existing.result_code !== resultCode ||
            existing.actor_kind !== input.actor || existing.actor_staff_id !== (input.staffId ?? null)) {
          throw new Error("Workflow run idempotency key was reused for different run facts.");
        }
        return existing.id;
      }
      const active = this.activeVersion(input.organizationId);
      const result = this.db.prepare(`INSERT INTO workflow_runs
        (organization_id,workflow_version_id,run_key,trigger_kind,status,result_code,actor_kind,actor_staff_id)
        VALUES (?,?,?,?,?,?,?,?)`).run(input.organizationId, active?.id ?? null, key, triggerKind,
          input.status, resultCode, input.actor, input.staffId ?? null);
      return Number(result.lastInsertRowid);
    }).immediate();
  }
}
