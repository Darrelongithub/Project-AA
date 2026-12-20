/**
 * Visual Workflow Builder engine — no-code multi-step automation with
 * trigger events, IF/THEN conditional steps, safe actions, dry-run testing,
 * execution trace logs, and reusable generic templates.
 */

export type WorkflowTriggerEvent =
  | "email_received"
  | "case_created"
  | "unanswered_timeout"
  | "document_missing"
  | "payment_overdue"
  | "deadline_approaching"
  | "manual";

export interface WorkflowConditionSpec {
  field: "category" | "priority" | "subject" | "body" | "sender" | "has_attachments" | "language" | "sensitive" | "spam" | "confidence_lt";
  op: "equals" | "contains" | "not_contains" | "in" | "lt";
  value: string;
}

export interface WorkflowStep {
  id: string;
  type: "condition" | "categorize" | "assign_department" | "assign_staff" | "set_priority" | "retrieve_knowledge" | "generate_reply" | "schedule_followup" | "escalate" | "notify_staff" | "require_approval";
  label: string;
  condition?: WorkflowConditionSpec;
  onFalse?: "stop" | "continue";
  config: Record<string, string | number | boolean>;
}

export interface WorkflowTestInput {
  sender: string;
  subject: string;
  body: string;
  category: string;
  priority: string;
  hasAttachments: boolean;
  language: string;
  sensitive: boolean;
  spam: boolean;
  confidence: number;
}

export interface WorkflowStepLog {
  stepId: string;
  type: WorkflowStep["type"];
  label: string;
  status: "executed" | "matched" | "not_matched" | "skipped" | "error";
  detail: string;
}

export interface WorkflowRunResult {
  status: "completed" | "failed" | "skipped";
  stepsLog: WorkflowStepLog[];
  errorMessage: string;
  durationMs: number;
  sideEffects: {
    category?: string;
    priority?: string;
    departmentId?: number;
    assignStaffId?: number;
    escalate?: boolean;
    requireApproval?: boolean;
    draftTemplate?: string;
    followupDelayHours?: number;
    retrieveKb?: boolean;
    notifyMessage?: string;
  };
}

export const WORKFLOW_TRIGGERS: Array<{ value: WorkflowTriggerEvent; label: string }> = [
  { value: "email_received", label: "New email received" },
  { value: "case_created", label: "New case opened" },
  { value: "unanswered_timeout", label: "Unanswered conversation timeout" },
  { value: "document_missing", label: "Required document missing" },
  { value: "payment_overdue", label: "Authorized payment overdue" },
  { value: "deadline_approaching", label: "Approaching deadline" },
  { value: "manual", label: "Manual execution" },
];

export const WORKFLOW_TEMPLATES: Array<{
  key: string;
  name: string;
  description: string;
  trigger_event: WorkflowTriggerEvent;
  steps: WorkflowStep[];
}> = [
  {
    key: "enrolment_enquiry",
    name: "Enrolment enquiry workflow",
    description: "Identify enrolment enquiries, retrieve institutional knowledge, draft contextual reply, and hold uncertain messages for staff.",
    trigger_event: "email_received",
    steps: [
      { id: "s1", type: "condition", label: "IF enquiry concerns enrolment/application", condition: { field: "body", op: "contains", value: "enrol,apply,application,intake" }, onFalse: "stop", config: {} },
      { id: "s2", type: "categorize", label: "Categorise as application", config: { category: "application" } },
      { id: "s3", type: "retrieve_knowledge", label: "Retrieve relevant knowledge base documents", config: { limit: 3 } },
      { id: "s4", type: "condition", label: "IF confidence is below 70%", condition: { field: "confidence_lt", op: "lt", value: "0.7" }, onFalse: "continue", config: {} },
      { id: "s5", type: "generate_reply", label: "Draft contextual reply from approved knowledge", config: { template_key: "enquiry_reply", mode: "draft" } },
      { id: "s6", type: "require_approval", label: "Require staff approval before sending", config: { reason: "Safe-by-default institutional policy" } },
    ],
  },
  {
    key: "complaint_escalation",
    name: "Urgent complaint escalation",
    description: "Raise priority, escalate complaints immediately to a supervisor, and notify staff.",
    trigger_event: "email_received",
    steps: [
      { id: "s1", type: "condition", label: "IF category is complaint", condition: { field: "category", op: "equals", value: "complaint" }, onFalse: "stop", config: {} },
      { id: "s2", type: "set_priority", label: "Set priority to high", config: { priority: "high" } },
      { id: "s3", type: "escalate", label: "Escalate to supervisor", config: { reason: "Urgent complaint received" } },
      { id: "s4", type: "notify_staff", label: "Alert team immediately", config: { message: "High-priority complaint requires human review." } },
    ],
  },
  {
    key: "missing_document_followup",
    name: "Missing document reminder chain",
    description: "Check incomplete files and queue a factual reminder draft after 72 hours.",
    trigger_event: "document_missing",
    steps: [
      { id: "s1", type: "schedule_followup", label: "Queue follow-up reminder (72h)", config: { delay_hours: 72, mode: "draft" } },
      { id: "s2", type: "notify_staff", label: "Log reminder notice", config: { message: "Missing document reminder queued for review." } },
    ],
  },
  {
    key: "fee_payment_routing",
    name: "Finance & fee enquiry routing",
    description: "Route billing and fee questions to the Finance department and retrieve fee policy documents.",
    trigger_event: "email_received",
    steps: [
      { id: "s1", type: "condition", label: "IF text mentions fee/payment/invoice", condition: { field: "body", op: "contains", value: "fee,payment,invoice,receipt,billing" }, onFalse: "stop", config: {} },
      { id: "s2", type: "categorize", label: "Categorise as fee_enquiry", config: { category: "fee_enquiry" } },
      { id: "s3", type: "retrieve_knowledge", label: "Check knowledge base for official payment guidance", config: { limit: 3 } },
      { id: "s4", type: "generate_reply", label: "Prepare reply draft for review", config: { template_key: "fee_enquiry", mode: "draft" } },
    ],
  },
  {
    key: "sensitive_data_hold",
    name: "Sensitive correspondence safety gate",
    description: "Hold messages containing sensitive personal, medical, legal, or safeguarding content for human review.",
    trigger_event: "email_received",
    steps: [
      { id: "s1", type: "condition", label: "IF sensitive content detected", condition: { field: "sensitive", op: "equals", value: "true" }, onFalse: "stop", config: {} },
      { id: "s2", type: "set_priority", label: "Raise priority to high", config: { priority: "high" } },
      { id: "s3", type: "require_approval", label: "Block automation — require human review", config: { reason: "Sensitive content flagged" } },
      { id: "s4", type: "escalate", label: "Escalate to supervisor", config: { reason: "Sensitive correspondence compliance check" } },
    ],
  },
];

const VALID_STEP_TYPES = new Set<WorkflowStep["type"]>([
  "condition", "categorize", "assign_department", "assign_staff", "set_priority",
  "retrieve_knowledge", "generate_reply", "schedule_followup", "escalate",
  "notify_staff", "require_approval",
]);

export function parseWorkflowSteps(json: string): WorkflowStep[] {
  try {
    const parsed = JSON.parse(json || "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((s): s is WorkflowStep => Boolean(s && typeof s === "object" && VALID_STEP_TYPES.has((s as WorkflowStep).type)))
      .slice(0, 30)
      .map((s, idx) => ({
        id: String(s.id || `step_${idx + 1}`).slice(0, 40),
        type: s.type,
        label: String(s.label || s.type.replace(/_/g, " ")).slice(0, 140),
        ...(s.condition ? { condition: s.condition } : {}),
        ...(s.onFalse === "continue" || s.onFalse === "stop" ? { onFalse: s.onFalse } : {}),
        config: s.config && typeof s.config === "object" ? s.config : {},
      }));
  } catch {
    return [];
  }
}

export function evaluateCondition(cond: WorkflowConditionSpec, input: WorkflowTestInput): boolean {
  const expected = String(cond.value ?? "").trim().toLowerCase();
  const fieldVal = (() => {
    switch (cond.field) {
      case "category": return input.category.toLowerCase();
      case "priority": return input.priority.toLowerCase();
      case "subject": return input.subject.toLowerCase();
      case "body": return `${input.subject}\n${input.body}`.toLowerCase();
      case "sender": return input.sender.toLowerCase();
      case "language": return input.language.toLowerCase();
      case "has_attachments": return String(input.hasAttachments);
      case "sensitive": return String(input.sensitive);
      case "spam": return String(input.spam);
      case "confidence_lt": return String(input.confidence);
      default: return "";
    }
  })();

  if (cond.op === "equals") return fieldVal === expected;
  if (cond.op === "lt") {
    const a = Number(fieldVal);
    const b = Number(expected);
    return Number.isFinite(a) && Number.isFinite(b) && a < b;
  }
  const terms = expected.split(",").map((t) => t.trim()).filter(Boolean);
  if (terms.length === 0) return false;
  if (cond.op === "in") return terms.includes(fieldVal);
  if (cond.op === "contains") return terms.some((t) => fieldVal.includes(t));
  if (cond.op === "not_contains") return terms.every((t) => !fieldVal.includes(t));
  return false;
}

/** Pure, side-effect-free workflow runner used by both dry-run tests and live execution. */
export function executeWorkflowSteps(steps: WorkflowStep[], input: WorkflowTestInput): WorkflowRunResult {
  const start = Date.now();
  const stepsLog: WorkflowStepLog[] = [];
  const sideEffects: WorkflowRunResult["sideEffects"] = {};
  let errorMessage = "";
  let status: WorkflowRunResult["status"] = "completed";
  let halted = false;

  for (const step of steps) {
    if (halted) {
      stepsLog.push({ stepId: step.id, type: step.type, label: step.label, status: "skipped", detail: "Stopped by earlier condition" });
      continue;
    }
    try {
      switch (step.type) {
        case "condition": {
          if (!step.condition) {
            stepsLog.push({ stepId: step.id, type: step.type, label: step.label, status: "error", detail: "Missing condition definition" });
            status = "failed";
            errorMessage = `Condition step "${step.label}" has no condition configured`;
            halted = true;
            break;
          }
          const matched = evaluateCondition(step.condition, input);
          stepsLog.push({
            stepId: step.id,
            type: step.type,
            label: step.label,
            status: matched ? "matched" : "not_matched",
            detail: `${step.condition.field} ${step.condition.op} "${step.condition.value}" => ${matched}`,
          });
          if (!matched && (step.onFalse ?? "stop") === "stop") {
            halted = true;
            status = "skipped";
          }
          break;
        }
        case "categorize": {
          const cat = String(step.config.category ?? "").trim();
          if (cat) sideEffects.category = cat;
          stepsLog.push({ stepId: step.id, type: step.type, label: step.label, status: "executed", detail: `Category set to "${cat || "unchanged"}"` });
          break;
        }
        case "set_priority": {
          const prio = String(step.config.priority ?? "high").trim().toLowerCase();
          if (prio === "normal" || prio === "high") sideEffects.priority = prio;
          stepsLog.push({ stepId: step.id, type: step.type, label: step.label, status: "executed", detail: `Priority set to "${prio}"` });
          break;
        }
        case "assign_department": {
          const deptId = Number(step.config.department_id);
          if (Number.isInteger(deptId) && deptId > 0) sideEffects.departmentId = deptId;
          stepsLog.push({ stepId: step.id, type: step.type, label: step.label, status: "executed", detail: deptId > 0 ? `Assigned to department #${deptId}` : "No department selected" });
          break;
        }
        case "assign_staff": {
          const staffId = Number(step.config.staff_id);
          if (Number.isInteger(staffId) && staffId > 0) sideEffects.assignStaffId = staffId;
          stepsLog.push({ stepId: step.id, type: step.type, label: step.label, status: "executed", detail: staffId > 0 ? `Assigned to staff #${staffId}` : "No staff member selected" });
          break;
        }
        case "retrieve_knowledge": {
          sideEffects.retrieveKb = true;
          stepsLog.push({ stepId: step.id, type: step.type, label: step.label, status: "executed", detail: `Retrieve up to ${Number(step.config.limit ?? 3)} approved KB source(s)` });
          break;
        }
        case "generate_reply": {
          const tpl = String(step.config.template_key ?? "enquiry_reply").trim();
          sideEffects.draftTemplate = tpl;
          stepsLog.push({ stepId: step.id, type: step.type, label: step.label, status: "executed", detail: `Prepared draft reply using template "${tpl}"` });
          break;
        }
        case "schedule_followup": {
          const hrs = Math.max(1, Number(step.config.delay_hours ?? 72));
          sideEffects.followupDelayHours = hrs;
          stepsLog.push({ stepId: step.id, type: step.type, label: step.label, status: "executed", detail: `Scheduled follow-up reminder after ${hrs}h` });
          break;
        }
        case "escalate": {
          sideEffects.escalate = true;
          stepsLog.push({ stepId: step.id, type: step.type, label: step.label, status: "executed", detail: String(step.config.reason ?? "Escalated for supervisor review") });
          break;
        }
        case "require_approval": {
          sideEffects.requireApproval = true;
          stepsLog.push({ stepId: step.id, type: step.type, label: step.label, status: "executed", detail: String(step.config.reason ?? "Human approval required before sending") });
          break;
        }
        case "notify_staff": {
          const msg = String(step.config.message ?? "Workflow notification triggered").trim();
          sideEffects.notifyMessage = msg;
          stepsLog.push({ stepId: step.id, type: step.type, label: step.label, status: "executed", detail: msg });
          break;
        }
      }
    } catch (err) {
      status = "failed";
      errorMessage = err instanceof Error ? err.message : String(err);
      stepsLog.push({ stepId: step.id, type: step.type, label: step.label, status: "error", detail: errorMessage });
      halted = true;
    }
  }

  return {
    status,
    stepsLog,
    errorMessage,
    durationMs: Date.now() - start,
    sideEffects,
  };
}
