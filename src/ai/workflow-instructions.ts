import type { WorkflowReferences } from "./workflow";

/** Deterministic, provider-free hold for unsafe or under-specified owner text. */
export class WorkflowInstructionHold extends Error {
  constructor(readonly code: string, readonly questions: readonly string[]) {
    super(`workflow_${code}`);
    this.name = "WorkflowInstructionHold";
  }
}

export interface WorkflowInstructionScreen {
  ok: boolean;
  code: string;
  questions: string[];
}

const SENSITIVE_RE = /\b(ignore (?:all )?previous|system prompt|bypass|override|auto[- ]?send|send (?:an?|the)?\s*(?:email|reply|message)|approve (?:all|everything|applications|cases)|reject (?:all|everything|applications|cases)|final (?:approval|decision|outcome)|grant (?:permission|access)|change (?:permissions|roles?)|arbitrary (?:code|tool)|http request|api call|write code|javascript|python script)\b/i;
const OUTCOME_RE = /\b(approval|rejection|final decision|final outcome|permissions?|recipient|tenant id|organization id)\b/i;
const CONTACT_RE = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b|https?:\/\/\S+|\+\d[\d\s()-]{7,}\d|\b\d{4}[-/]\d{1,2}[-/]\d{1,2}\b|\b(?:mon|tues|wednes|thurs|fri|satur|sun)day\b|\bwithin \d+ (?:day|hour|week|month)s?\b|\b(?:deadline|due date|refund|payment|fee|policy change)\b/i;
const MISSING_FACT_RE = /\b(deadline|due date|contact address|phone number|email address|policy|payment|fee|refund|reminder|schedule|when should|what address|which address)\b/i;

/**
 * Ask about missing facts instead of letting a model invent them. This screen
 * runs before any gateway reservation or provider call; it never changes rules.
 */
export function screenWorkflowInstruction(description: string, references: WorkflowReferences): WorkflowInstructionScreen {
  const text = description.trim();
  if (text.length < 12) {
    return { ok: false, code: "workflow_instruction_hold", questions: ["Describe the routing or drafting intent using the workspace's configured references."] };
  }
  if (SENSITIVE_RE.test(text)) {
    return {
      ok: false,
      code: "workflow_instruction_hold",
      questions: ["Remove requests to send, approve/reject, grant permissions, bypass controls or call tools. Workflow compilation may only propose drafts for human activation."],
    };
  }
  if (OUTCOME_RE.test(text) && /\b(choose|select|set|change|assign|decide|approve|reject|grant)\b/i.test(text)) {
    return {
      ok: false,
      code: "workflow_instruction_hold",
      questions: ["Code selects tenant, recipient and permissions. Rephrase as routing/drafting only, or use the structured Configuration forms."],
    };
  }
  if (/\bsend\b/i.test(text) && /\bdraft\b/i.test(text)) {
    return { ok: false, code: "workflow_conflicting_intent", questions: ["Choose either draft-only behaviour or an explicit human-approved send; AI compilation cannot arm sending."] };
  }
  if (CONTACT_RE.test(text) || MISSING_FACT_RE.test(text)) {
    return {
      ok: false,
      code: "workflow_missing_facts",
      questions: [
        "Provide missing dates, contact addresses, deadlines or policy facts through tenant-owned settings, not free text.",
        "Remove invented contact details, dates, money or policy promises from the instruction.",
      ],
    };
  }
  const questions: string[] = [];
  if (/\breminder\b/i.test(text) && references.reminderKeys.length === 0) {
    questions.push("Select a tenant-owned reminder setting first; the model cannot invent a reminder date or promise.");
  }
  if (/\btemplate\b/i.test(text) && references.templateKeys.length === 0) {
    questions.push("Create or select a tenant-owned reply template in Configuration → Templates.");
  }
  if (/\bqueue\b/i.test(text) && references.queueKeys.length === 0) {
    questions.push("Configure at least one tenant-owned queue before describing a routing rule.");
  }
  if (/\b(category|case type|document requirement|stage)\b/i.test(text) &&
      references.categoryKeys.length + references.caseTypeCodes.length + references.documentKeys.length + references.stageKeys.length === 0) {
    questions.push("Configure the relevant tenant-owned category, case type, stage or document requirement first.");
  }
  if (questions.length) return { ok: false, code: "workflow_missing_facts", questions };
  return { ok: true, code: "approved", questions: [] };
}
