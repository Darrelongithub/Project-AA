import { createHash } from "node:crypto";
import type { VisionAdapter } from "../extraction/gemini";
import { VisionUnavailableError } from "../extraction/gemini";
import type { VisionExtraction } from "../types";
import type { CategoryClassificationInput, CategoryLabeler, ConfiguredCategoryLabel } from "../categorize";
import { authorizedAiSystemContext, AiGatewayDisabledError, type AiTaskResult } from "./gateway";
import type { AiRuntime } from "./policy";

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
export function strictVisionValidator(value: unknown): VisionExtraction | null {
  const item = record(value);
  const documentTypes = ["request_form", "id", "birth_cert", "passport_photo", "supporting_document", "unknown"];
  const fieldKeys = ["name", "idNumber", "issueDate", "dateOfBirth"];
  if (!item || typeof item.document_type !== "string" || !documentTypes.includes(item.document_type) ||
      typeof item.text !== "string" || Buffer.byteLength(item.text, "utf8") > 64_000 ||
      !["high", "medium", "low"].includes(String(item.confidence))) return null;
  const rawFields = record(item.fields);
  if (!rawFields || Object.keys(rawFields).length > fieldKeys.length || Object.keys(rawFields).some((key) => !fieldKeys.includes(key))) return null;
  const fields: Record<string, string | null> = {};
  for (const [key, field] of Object.entries(rawFields)) {
    if (field !== null && (typeof field !== "string" || Buffer.byteLength(field, "utf8") > 500)) return null;
    fields[key] = field;
  }
  return { document_type: item.document_type as VisionExtraction["document_type"], text: item.text, fields, confidence: item.confidence as VisionExtraction["confidence"] };
}
function resultFailure(result: AiTaskResult<unknown>): Error {
  const reasonCode = result.status === "duplicate"
    ? `duplicate_${result.priorStatus}`
    : result.status === "succeeded"
      ? "unexpected_duplicate_success"
      : result.reasonCode;
  return new AiGatewayDisabledError(`AI task did not return a result (${reasonCode}); continue with deterministic review.`);
}

/** Only invoked after local PDF text/OCR has failed the extraction quality gate. */
export class GatewayVisionAdapter implements VisionAdapter {
  constructor(private readonly runtime: AiRuntime) {}

  async extractDocument(att: { filename: string; mimeType: string; content: Buffer }, context?: { organizationId?: number }): Promise<VisionExtraction | null> {
    const organizationId = context?.organizationId;
    if (!Number.isSafeInteger(organizationId) || (organizationId ?? 0) < 1) throw new VisionUnavailableError("budget", "Tenant context is required; document kept for human review.");
    const taskPolicy = this.runtime.config.policy.tasks.extract_unresolved_fields;
    if (!taskPolicy) throw new VisionUnavailableError("budget", "AI extraction is disabled; document kept for human review.");
    const digest = createHash("sha256").update(att.content).digest("hex");
    const call = await this.runtime.gateway.run({
      context: authorizedAiSystemContext({ organizationId: organizationId!, actor: "system", source: "authorized_system_job", tenantResolved: true }),
      task: "extract_unresolved_fields",
      idempotencyKey: `vision:${taskPolicy.promptVersion}:${digest}`,
      input: { mimeType: att.mimeType, contentBase64: att.content.toString("base64") },
      validateOutput: strictVisionValidator,
      replay: { sourceKind: "case_attachment", sourceId: `attachment:${digest}` },
    });
    if (call.status === "succeeded") return call.output;
    if (call.status === "no_result") return null;
    throw new VisionUnavailableError(call.status === "uncertain" ? "api" : "budget", "AI extraction was held or uncertain; document kept for human review.");
  }
}

/** Optional routing suggestion. It never changes the deterministic category used by workflow rules. */
export function makeGatewayCategoryLabeler(runtime: AiRuntime): CategoryLabeler {
  return async (input: CategoryClassificationInput, categories: string[]): Promise<ConfiguredCategoryLabel> => {
    const organizationId = input.organizationId;
    if (!Number.isSafeInteger(organizationId) || (organizationId ?? 0) < 1) throw new Error("Authorized tenant context required.");
    const taskPolicy = runtime.config.policy.tasks.classify_intent;
    if (!taskPolicy) throw new Error("Optional classifier is disabled.");
    const stableInput = { subject: input.subject, body: input.body, hasAttachments: input.hasAttachments ?? false, categories, extraInstructions: input.extraInstructions ?? "" };
    const digest = createHash("sha256").update(JSON.stringify(stableInput)).digest("hex");
    const correlation = typeof input.correlationId === "string" && input.correlationId.trim()
      ? createHash("sha256").update(input.correlationId).digest("hex")
      : digest;
    const result = await runtime.gateway.run({
      context: authorizedAiSystemContext({ organizationId: organizationId!, actor: "system", source: "authorized_system_job", tenantResolved: true }),
      task: "classify_intent",
      idempotencyKey: `classification:${taskPolicy.promptVersion}:${correlation}:${digest}`,
      input: { ...stableInput, categories },
      validateOutput: (value) => {
        const item = record(value);
        if (!item || Object.keys(item).some((key) => !["label", "confidence", "abstain"].includes(key)) ||
            item.abstain === true || typeof item.label !== "string" || !categories.includes(item.label) ||
            typeof item.confidence !== "number" || !Number.isFinite(item.confidence) || item.confidence < 0 || item.confidence > 1) return null;
        // `source: "gemini"` is the existing model-source enum, not a provider claim.
        return { label: item.label, confidence: item.confidence, source: "gemini" } as ConfiguredCategoryLabel;
      },
      replay: {
        sourceKind: "case_message",
        sourceId: typeof input.correlationId === "string" && input.correlationId.length <= 180 && !/[\r\n\0]/.test(input.correlationId)
          ? input.correlationId : `message:${correlation}`,
      },
    });
    if (result.status === "succeeded") return result.output;
    throw resultFailure(result);
  };
}
