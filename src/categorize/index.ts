/**
 * Email categorization (feature 26) — deterministic keyword rules.
 * No AI: categories are routing hints for humans, never decisions.
 */
import type { EmailCategory } from "../types";

const COMPLAINT_RE = /\b(complain(?:t|ts|ing)?|grievance|dissatisf\w*|unacceptable|appall\w*|rude|escalat\w*|ombuds\w*)\b/i;
const FEE_RE = /\b(fee(?:s)?|payment|invoice|deposit|billing|arrears|quote|quotation|pricing|price(?:s)?)\b/i;
const MISSING_RE =
  /\b(have you received|received my|status of my|any update on my|missing (?:my )?document|my documents\??$|confirm(?:ing)? receipt|acknowledge(?:ment)? of)\b/i;
const FOLLOWUP_RE = /\b(follow(?:ing)?[\s-]?up|follow up|kindly respond|any update|gentle reminder|reminder|still waiting|awaiting (?:your )?response)\b/i;
const APPLICATION_RE = /\b(apply|applying|application|request|service request|register(?:ing)? for)\b/i;
// Context words that make a question about US worth a human reply. Deliberately
// domain-free: a freight quote, a booking, an account or an order is the same
// shape of message as a registration-style question used to be.
const ENQUIRY_CONTEXT_RE = /\b(request|requests|services?|requirements?|eligib(?:le|ility)|quote|quotation|order|booking|appointment|account|contract|delivery|shipment|consignment|invoice|support|intake|how to apply)\b/i;
const ENQUIRY_RE = /\b(enquir(?:y|ies)|enquire|inquir(?:y|ies)|inquire|question|whether|could you|would like to know|please advise|is there any possibility|how (?:can|do) i)\b|\?/i;
const SUBMISSION_RE = /\b(document(?:s)?|certificate(?:s)?|transcript(?:s)?|attachment(?:s)?|scanned|copies)\b/i;
/**
 * An attachment is not automatically a document submission. Applicants often
 * attach a screenshot as evidence while asking a question. Only treat it as
 * a submission when the language says the applicant is actually sending
 * their application/document set.
 */
const EXPLICIT_SUBMISSION_RE = /\b(?:please\s+)?find attached\b|\b(?:attached|enclosed)\s+(?:are|is)\s+(?:my|the)\s+(?:application|documents?|transcripts?|certificates?|forms?)\b|\b(?:submitt?(?:ed|ing)?|upload(?:ed|ing)?|send(?:ing)?)\s+(?:my|the)?\s*(?:application|documents?|transcripts?|certificates?|forms?)\b|\bcompleted\s+application\s+form\b/i;

export function categorizeEmail(
  subject: string,
  body: string,
  hasAttachments: boolean
): EmailCategory {
  const text = `${subject}\n${body}`;
  const isGeneralEnquiry = ENQUIRY_CONTEXT_RE.test(text) && ENQUIRY_RE.test(text);
  const isExplicitSubmission = EXPLICIT_SUBMISSION_RE.test(text);

  if (COMPLAINT_RE.test(text)) return "complaint";
  // Evidence attached to an eligibility/general intake question is still an
  // enquiry. This prevents a screenshot from putting the case in the
  // "Documents received" workflow merely because Gmail reported an
  // attachment. The image is retained and OCR'd; only its routing label is
  // corrected.
  if (isGeneralEnquiry && !isExplicitSubmission) return "general_enquiry";
  if (hasAttachments && SUBMISSION_RE.test(text)) return "document_submission";
  if (FEE_RE.test(text)) return "fee_enquiry";
  if (MISSING_RE.test(text)) return "missing_document";
  if (FOLLOWUP_RE.test(text)) return "follow_up";
  if (APPLICATION_RE.test(text)) return "application";
  if (ENQUIRY_CONTEXT_RE.test(text)) return "general_enquiry";
  if (hasAttachments) return "document_submission";
  return "other";
}

/** Priority assignment from category (feature 27). Complaints jump the line. */
export function priorityForCategory(category: EmailCategory): "normal" | "high" {
  return category === "complaint" ? "high" : "normal";
}

/**
 * Below this confidence a model label is treated as a guess: the message is
 * routed by the deterministic matcher AND held for a person. The owner-settled
 * 0.70 value is a routing threshold, not a decision threshold (see README.md#automation-and-outcomes).
 */
export const CLASSIFIER_MIN_CONFIDENCE = 0.7;

export interface ConfiguredCategoryLabel {
  label: string;
  confidence: number;
  source?: "gemini" | "fallback";
}

export interface CategoryClassificationInput {
  subject: string;
  body: string;
  /** Tenant context for scoped provider usage measurement. */
  organizationId?: number;
  /** Stable message-level idempotency source; hashed before it reaches the ledger. */
  correlationId?: string;
  hasAttachments?: boolean;
  /** Optional organization guidance for what Gemini should look for. */
  extraInstructions?: string;
}

export interface CategoryClassificationTrace {
  classifier: "gemini" | "deterministic_regex";
  outcome: "returned" | "failed" | "rejected" | "not_configured" | "not_run";
  label?: string;
  confidence?: number;
  reason?: string;
}

export type CategoryTraceRecorder = (attempt: CategoryClassificationTrace) => void;
export type CategoryLabeler = (input: CategoryClassificationInput, categories: string[]) => Promise<ConfiguredCategoryLabel>;

/** Map known deterministic labels onto an equivalent tenant label when one
 *  exists. If no equivalent is configured, preserve the regex result rather
 *  than guessing the first configured label. Only Gemini answers are bound
 *  by the tenant allow-list; a fallback is explicitly sourced as local code. */
function deterministicConfiguredLabel(input: CategoryClassificationInput, allowed: string[]): string {
  const detected = categorizeEmail(input.subject, input.body, input.hasAttachments ?? false);
  const aliases: Record<string, string[]> = {
    general_enquiry: ["general_enquiry", "application", "enquiry", "inquiry"],
    document_submission: ["document_submission", "documents", "document", "support"],
    missing_document: ["missing_document", "document_submission", "support"],
    fee_enquiry: ["fee_enquiry", "fees", "fee", "support"],
    complaint: ["complaint", "grievance", "support"],
    follow_up: ["follow_up", "follow-up", "support"],
    application: ["application", "general_enquiry"],
    other: ["other", "normal", "support"],
  };
  const candidates = aliases[detected] ?? [detected];
  return allowed.find((x) => candidates.includes(x.toLowerCase())) ?? detected;
}

function safeTraceValue(value: unknown, max = 180): string {
  return String(value ?? "").replace(/[\r\n;=]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

/**
 * The optional gateway-backed model is a label sensor, not a decision-maker.
 * The caller supplies the organization's allow-list and this function rejects
 * any model output that is not on it. A model is attempted only when the trusted
 * adapter factory supplied a labeler; failures and invalid/off-list labels
 * return the deterministic regex category and the trace records
 * both stages. The optional trace callback is observational only and does not
 * alter the backwards-compatible result shape.
 */
export async function classifyWithConfiguredCategories(
  input: CategoryClassificationInput,
  categories: string[],
  labeler?: CategoryLabeler,
  recordAttempt?: CategoryTraceRecorder
): Promise<ConfiguredCategoryLabel> {
  const allowed = [...new Set(categories.map((x) => x.trim()).filter(Boolean))];

  if (allowed.length === 0) {
    recordAttempt?.({ classifier: "gemini", outcome: "not_run", reason: "no tenant categories configured" });
    const label = categorizeEmail(input.subject, input.body, input.hasAttachments ?? false);
    recordAttempt?.({ classifier: "deterministic_regex", outcome: "returned", label, confidence: 0, reason: "no tenant categories configured" });
    return { label, confidence: 0, source: "fallback" };
  }

  if (!labeler) {
    recordAttempt?.({ classifier: "gemini", outcome: "not_configured", reason: "no gateway-authorized classifier is configured" });
    const label = deterministicConfiguredLabel(input, allowed);
    recordAttempt?.({ classifier: "deterministic_regex", outcome: "returned", label, confidence: 0, reason: "gateway-authorized AI is not configured" });
    return { label, confidence: 0, source: "fallback" };
  }

  let fallbackReason = "AI gateway call failed";
  let geminiAttempt: CategoryClassificationTrace | null = null;
  try {
    const result = await labeler(input, allowed);
    const rawLabel = safeTraceValue(result?.label, 80);
    const label = allowed.find((x) => x.toLowerCase() === rawLabel.toLowerCase());
    if (!label) {
      fallbackReason = "Gemini returned a label outside the tenant allow-list";
      geminiAttempt = {
        classifier: "gemini", outcome: "rejected", label: rawLabel || "(empty)",
        ...(typeof result?.confidence === "number" ? { confidence: result.confidence } : {}),
        reason: "label is not in the tenant allow-list",
      };
    } else if (!Number.isFinite(result.confidence) || result.confidence < 0) {
      fallbackReason = "Gemini returned an invalid confidence";
      geminiAttempt = {
        classifier: "gemini", outcome: "rejected", label,
        ...(typeof result.confidence === "number" ? { confidence: result.confidence } : {}),
        reason: "confidence is missing, non-finite, or negative",
      };
    } else {
      const confidence = Math.min(1, result.confidence);
      recordAttempt?.({ classifier: "gemini", outcome: "returned", label, confidence });
      return { label, confidence, source: "gemini" };
    }
  } catch (e) {
    const message = safeTraceValue((e as Error)?.message || e, 180);
    fallbackReason = message ? `Gemini request failed: ${message}` : "Gemini request failed";
    geminiAttempt = { classifier: "gemini", outcome: "failed", reason: fallbackReason };
  }

  if (geminiAttempt) recordAttempt?.(geminiAttempt);
  const label = deterministicConfiguredLabel(input, allowed);
  recordAttempt?.({ classifier: "deterministic_regex", outcome: "returned", label, confidence: 0, reason: fallbackReason });
  return { label, confidence: 0, source: "fallback" };
}
