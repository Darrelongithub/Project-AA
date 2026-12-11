/**
 * Tier 3: Gemini vision — last resort for documents that beat pdf-parse and
 * Tesseract (bad scans, skewed photos, handwriting). Gemini is a SENSOR
 * here: it reports structured facts; plain code still classifies and the
 * rules engine still decides.
 *
 * MockVisionAdapter keeps tests/simulation deterministic: it returns the
 * sidecar `mockVision` payload attached to simulated attachments (i.e. it
 * simulates what the real model would have read).
 *
 * Round 19 — resilience wrappers:
 *   - VisionUnavailableError distinguishes "the vision model is unavailable"
 *     (timeout / API error / budget / open circuit) from "the document was
 *     read and nothing came back". The pipeline turns the former into an
 *     explicit human-review reason instead of a generic failure.
 *   - BudgetedVisionAdapter adds a SHA-256 result cache (the same bytes are
 *     never paid for twice), a daily call budget, and a circuit breaker that
 *     stops hammering a dead API.
 */
import * as crypto from "crypto";
import { envInt } from "../util/envnum";
import { TimeoutError, withTimeout } from "../util/withTimeout";
import type { Attachment, DocType, VisionExtraction } from "../types";
import { DOC_TYPES } from "../types";
import { PlanLimitExceededError, SUBSCRIPTION_PLAN } from "../billing/plans";
import { enforcePlanLimits } from "../billing/usage";

export interface VisionAdapter {
  extractDocument(att: Attachment, context?: { organizationId?: number }): Promise<VisionExtraction | null>;
}

/** Cached stand-in for "the model read this and found nothing". */
const NULL_MARKER: VisionExtraction = {
  document_type: "unknown",
  text: "__null__",
  fields: {},
  confidence: "low",
};

function isNullMarker(v: VisionExtraction): boolean {
  return v.text === "__null__";
}

/** A cache row must at least smell like a VisionExtraction or it's a miss. */
export function isValidCachedVision(v: unknown): v is VisionExtraction {
  return (
    !!v &&
    typeof v === "object" &&
    typeof (v as any).document_type === "string" &&
    typeof (v as any).text === "string" &&
    ["high", "medium", "low"].includes((v as any).confidence) &&
    typeof (v as any).fields === "object" &&
    (v as any).fields !== null
  );
}

/** Why the vision tier could not run — surfaced verbatim to staff. */
export type VisionFailureKind = "timeout" | "api" | "budget" | "circuit";

export class VisionUnavailableError extends Error {
  kind: VisionFailureKind;
  constructor(kind: VisionFailureKind, message: string) {
    super(message);
    this.kind = kind;
    this.name = "VisionUnavailableError";
  }
}

/** Persistence behind the vision cache + daily budget (repo implements). */
export interface VisionCacheStore {
  get(sha256: string, organizationId?: number): VisionExtraction | null;
  set(sha256: string, result: VisionExtraction, organizationId?: number): void;
  /** Paid vision calls made today (UTC day); remains an installation guardrail. */
  callsToday(): number;
  noteCall(): void;
  /** Tenant-scoped provider calls this UTC month. Optional for older test adapters. */
  callsThisMonth?(organizationId: number): number;
  /** Cost/usage measurement by tenant and purpose, not a capacity claim. */
  recordUsageCall?(input: { organizationId: number; purpose: string; model?: string; inputBytes: number }): void;
}

export function parseVisionJson(raw: string): VisionExtraction | null {
  try {
    let s = (raw || "").trim();
    s = s.replace(/^```(?:json)?/i, "").replace(/```$/, "").trim();
    const start = s.indexOf("{");
    const end = s.lastIndexOf("}");
    if (start < 0 || end <= start) return null;
    const obj = JSON.parse(s.slice(start, end + 1));
    const type: DocType = DOC_TYPES.includes(obj.document_type) ? obj.document_type : "unknown";
    const conf = ["high", "medium", "low"].includes(obj.confidence) ? obj.confidence : "low";
    return {
      document_type: type,
      text: typeof obj.text === "string" ? obj.text : "",
      fields: obj.fields && typeof obj.fields === "object" ? obj.fields : {},
      confidence: conf,
    };
  } catch {
    return null;
  }
}

const VISION_PROMPT = `You are a document reader for a general intake system.
Transcribe the visible text faithfully; do not invent unread values or make decisions.
Return only JSON: {"document_type":"request_form|id|birth_cert|passport_photo|unknown","text":"visible text","fields":{"name":null,"idNumber":null,"dateOfBirth":null},"confidence":"high|medium|low"}.
If you cannot read a field, use null. The local deterministic pipeline verifies all output.`;

/** A hung vision call must never stall the pipeline forever. */
const VISION_TIMEOUT_MS = envInt(process.env.GEMINI_TIMEOUT_MS, 60_000);

/**
 * The default Gemini model, in ONE place. The old default (gemini-1.5-flash)
 * no longer exists in the v1beta API — probes and live reading 404'd with
 * "models/gemini-1.5-flash is not found". And since 2026-09-18 access to the
 * 2.5 generation is limited to users who actively used it in the past, so a
 * new key/project can't lean on it either. Current GA Flash: gemini-3.8-flash
 * (GA 2026-09-02, per the Gemini API changelog).
 */
export const DEFAULT_GEMINI_MODEL = "gemini-3.8-flash";

/** Model names Google has removed from the API — the settings card calls them out. */
export const DEAD_GEMINI_MODELS = new Set([
  "gemini-1.5-flash",
  "gemini-1.5-flash-001",
  "gemini-1.5-flash-8b",
  "gemini-1.5-pro",
  "gemini-1.5-pro-001",
  "gemini-1.0-pro",
  "gemini-1.0-pro-001",
  "gemini-pro",
]);

export class GeminiVisionAdapter implements VisionAdapter {
  private model: any;
  private timeoutMs: number;

  constructor(
    apiKey: string,
    modelName = DEFAULT_GEMINI_MODEL,
    model?: unknown,
    timeoutMs = VISION_TIMEOUT_MS
  ) {
    this.timeoutMs = timeoutMs;
    if (model) {
      this.model = model;
      return;
    }
    // Lazy require so mock mode never needs the SDK at runtime. A missing
    // SDK is a configuration error — say so loudly instead of throwing an
    // opaque MODULE_NOT_FOUND deep in request handling.
    let GoogleGenerativeAI: any;
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      ({ GoogleGenerativeAI } = require("@google/generative-ai"));
    } catch (e) {
      throw new Error(
        `A Gemini API key is configured but the @google/generative-ai SDK failed to load: ${(e as Error).message}`
      );
    }
    const gen = new GoogleGenerativeAI(apiKey);
    this.model = gen.getGenerativeModel({ model: modelName });
  }

  async extractDocument(att: Attachment): Promise<VisionExtraction | null> {
    try {
      const res: any = await withTimeout(
        this.model.generateContent([
          VISION_PROMPT,
          {
            inlineData: {
              mimeType: att.mimeType || "application/pdf",
              data: att.content.toString("base64"),
            },
          },
        ]),
        this.timeoutMs,
        "gemini vision call"
      );
      return parseVisionJson(res.response.text());
    } catch (e) {
      const msg = (e as Error)?.message || String(e);
      if (e instanceof TimeoutError || /timed out/i.test(msg)) {
        throw new VisionUnavailableError("timeout", `Vision model timed out (${this.timeoutMs / 1000}s)`);
      }
      throw new VisionUnavailableError("api", `Vision model call failed: ${msg.slice(0, 200)}`);
    }
  }

  /** Settings-page key test: one real API round-trip that THROWS on failure. */
  async probeKey(): Promise<void> {
    const res: any = await withTimeout(
      this.model.generateContent("Reply with the single word OK."),
      this.timeoutMs,
      "gemini key test"
    );
    const text = String(res?.response?.text() ?? "");
    if (!text.trim()) throw new Error("Gemini returned an empty response");
  }
}

export class MockVisionAdapter implements VisionAdapter {
  /**
   * Attachments without a sidecar hint are treated as unreadable → null,
   * which sends them down the documented total-failure path (method "none").
   * (Previously returned a fake "unknown" object, which downstream labeled
   * as gemini_vision — the comment above promised this behavior; now it
   * actually happens.)
   */
  async extractDocument(att: Attachment): Promise<VisionExtraction | null> {
    return att.mockVision ?? null;
  }
}


/**
 * Wraps any VisionAdapter with a content-hash cache, a daily call budget and
 * a circuit breaker. Cache hits never consume budget. A parsed-null response
 * is also cached (the model saw it and read nothing — re-asking costs money
 * for the same answer).
 */
export class BudgetedVisionAdapter implements VisionAdapter {
  constructor(
    private inner: VisionAdapter,
    private store: VisionCacheStore,
    private dailyBudget: number = envInt(process.env.GEMINI_DAILY_BUDGET, 100),
    private circuitThreshold = 3,
    private circuitCooldownMs = 5 * 60_000,
    private modelName = "unknown"
  ) {}

  private consecutiveFailures = 0;
  private circuitOpenedAt: number | null = null;

  circuitState(): { open: boolean; failures: number } {
    return { open: this.isCircuitOpen(), failures: this.consecutiveFailures };
  }

  private isCircuitOpen(): boolean {
    if (this.circuitOpenedAt === null) return false;
    if (Date.now() - this.circuitOpenedAt >= this.circuitCooldownMs) {
      // Half-open: allow one probe through.
      this.circuitOpenedAt = null;
      this.consecutiveFailures = 0;
      return false;
    }
    return true;
  }

  async extractDocument(att: Attachment, context: { organizationId?: number } = {}): Promise<VisionExtraction | null> {
    const sha = crypto.createHash("sha256").update(att.content).digest("hex");
    const organizationId = context.organizationId ?? 1;

    // 1 — cache first: identical bytes within THIS organization were already
    //     read (or already read as nothing). Cache entries never cross tenants.
    const cached = this.store.get(sha, organizationId);
    if (cached) return isNullMarker(cached) ? null : cached;

    // 2 — plan allowance; exhausted AI goes to the existing human-review path.
    if (enforcePlanLimits() && (this.store.callsThisMonth?.(organizationId) ?? 0) >= SUBSCRIPTION_PLAN.limits.monthlyAiCalls) {
      throw new VisionUnavailableError(
        "budget",
        `Monthly AI allowance exhausted (${SUBSCRIPTION_PLAN.limits.monthlyAiCalls} requests) — document queued for manual review`
      );
    }

    // 3 — global daily safety budget: refuse to overspend; the document goes to a human.
    if (this.store.callsToday() >= this.dailyBudget) {
      throw new VisionUnavailableError(
        "budget",
        `Daily vision-model budget exhausted (${this.dailyBudget} calls) — document queued for human review`
      );
    }

    // 3 — circuit: don't hammer an API that keeps failing.
    if (this.isCircuitOpen()) {
      throw new VisionUnavailableError(
        "circuit",
        "Vision model unavailable (circuit open after repeated failures) — document queued for human review"
      );
    }

    try {
      // Reserve tenant usage before network I/O; Repo's callback performs the
      // enforced cap check and insert atomically. The daily vision guard is
      // separate and remains installation-wide.
      this.store.recordUsageCall?.({ organizationId, purpose: "vision_extraction", model: this.modelName, inputBytes: att.content.byteLength });
      this.store.noteCall();
      const v = await this.inner.extractDocument(att, { organizationId });
      this.consecutiveFailures = 0;
      // Cache BOTH outcomes within the originating organization.
      this.store.set(sha, v ?? NULL_MARKER, organizationId);
      return v;
    } catch (e) {
      const surfaced = e instanceof PlanLimitExceededError
        ? new VisionUnavailableError("budget", "Monthly AI allowance exhausted — document queued for manual review")
        : e;
      if (surfaced instanceof VisionUnavailableError && surfaced.kind !== "budget" && surfaced.kind !== "circuit") {
        this.consecutiveFailures++;
        if (this.consecutiveFailures >= this.circuitThreshold && this.circuitOpenedAt === null) {
          this.circuitOpenedAt = Date.now();
        }
      }
      throw surfaced;
    }
  }
}
