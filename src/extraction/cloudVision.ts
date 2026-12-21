/**
 * Optional Google Cloud Vision OCR fallback — Tier 3b in the extraction
 * chain (src/extraction/extract.ts). Local PDF text and local Tesseract OCR
 * always run first; this adapter is consulted only after they fail the
 * quality gate, and only for workspaces that explicitly opted in.
 *
 * Gates (ALL required, fail-closed):
 *   1. workspace unclear-document policy = "cloud_vision"
 *   2. workspace Cloud Vision opt-in (separate from generative-AI enablement)
 *   3. current versioned provider/data-sharing acknowledgement recorded
 *      (workspace admin, actor + timestamp, audit-logged)
 *   4. platform Cloud Vision credential saved (fail-closed secret store)
 *   5. free-allowance reservation succeeds (atomic, shared monthly pool +
 *      per-workspace monthly cap; exhaustion never creates spend)
 *
 * Cost model (this PR): paid Cloud Vision is DISABLED
 * (`CLOUD_VISION_PAID_ENABLED === false` — requires owner funding/collection
 * policy approval, not present). Customer charge is always zero: no ARS
 * markup, no charge for free-quota usage. Usage is tracked in its own
 * append-only ledger (`cloud_vision_usage`), separate from generative-AI
 * credits. See docs/cloud-vision-ocr.md for the allocation/reconciliation
 * rule, privacy/retention notes, migration and rollback.
 *
 * The ledger is an APPLICATION guard against exceeding the configured free
 * allowance — it is NOT a guaranteed cap on the provider bill. It assumes a
 * dedicated provider project used only by this installation; usage from
 * outside this app, provider-side counting differences, and quota resets
 * not aligned to the UTC month are not controlled by it. EVERY dispatched
 * request counts against the local free pool — including all HTTP 4xx
 * responses — unless official provider billing documentation proves that
 * specific response is non-billable (no such proof is relied upon here).
 * Uncertain outcomes (timeout, network, 5xx, 429, other 4xx, stale
 * reservations after a crash) are therefore always counted conservatively
 * and never automatically retried. A reservation is released ONLY when the
 * request was provably never dispatched (local validation before reserve —
 * in the adapter those paths throw before any row exists).
 *
 * Submission privacy: page images are sent inline (base64) inside the
 * encrypted Vision API request body — never as public/GCS URLs. Document
 * contents and the API key are never written to operational logs.
 */
import * as crypto from "crypto";
import type { Repo } from "../db/repo";
import type { Attachment, VisionExtraction } from "../types";
import { VisionUnavailableError, type VisionAdapter } from "./gemini";
import { rasterizePdf } from "./rasterize";
import { envInt } from "../util/envnum";
import { log } from "../util/log";

/** Paid provider usage stays disabled until an owner funding/collection
 *  policy is approved. There is deliberately no env switch in this PR. */
export const CLOUD_VISION_PAID_ENABLED = false;

export const CLOUD_VISION_DATA_SHARING_VERSION = "cloud-vision-data-sharing-v1";

/** Server-owned acknowledgement text. The client cannot alter its meaning:
 *  the settings route re-validates version + SHA-256 against this constant. */
export const CLOUD_VISION_DATA_SHARING_TEXT =
  "When this workspace's local document reading cannot read a document, page images of that " +
  "document are sent to Google Cloud Vision (OCR text detection) to extract its text. " +
  "Images are submitted privately inside the encrypted API request — no public links are created. " +
  "This is separate from generative AI features and from your subscription. Cloud Vision is " +
  "provided at provider cost with no markup from us; while free provider allowance lasts, your " +
  "charge is zero, and if the free allowance runs out we do not spend on your behalf — the " +
  "document falls back to the action you configured (request a clearer copy or hold for review). " +
  "You can turn this off at any time; local reading continues. Provider-side retention and terms " +
  "are governed by the platform owner's agreement with the provider.";

export const UNCLEAR_POLICY_SETTING = "unclear_document_policy";
export const CLOUD_VISION_FAILURE_ACTION_SETTING = "cloud_vision_failure_action";
export const CLOUD_VISION_OPTIN_SETTING = "cloud_vision_optin";
export const CLOUD_VISION_ACK_VERSION_SETTING = "cloud_vision_ack_version";
export const CLOUD_VISION_ACK_BY_SETTING = "cloud_vision_ack_by";
export const CLOUD_VISION_ACK_BY_USERNAME_SETTING = "cloud_vision_ack_by_username";
export const CLOUD_VISION_ACK_AT_SETTING = "cloud_vision_ack_at";

export type UnclearDocumentPolicy = "request_clearer" | "hold_review" | "cloud_vision";
export type CloudVisionFailureAction = "request_clearer" | "hold_review";

export interface CloudVisionAck {
  version: string;
  staffId: number;
  username: string;
  acceptedAt: string;
}

export interface UnclearDocumentPlan {
  policy: UnclearDocumentPolicy;
  failureAction: CloudVisionFailureAction;
  visionOptin: boolean;
  ack: CloudVisionAck | null;
  ackCurrent: boolean;
  /** Every workspace-level Cloud Vision gate except credential + quota. */
  cloudAllowed: boolean;
  /** What happens to a still-unreadable document after every OCR tier. */
  effectiveAction: "request_clearer" | "hold_review";
}

const POLICIES: readonly UnclearDocumentPolicy[] = ["request_clearer", "hold_review", "cloud_vision"];
const ACTIONS: readonly CloudVisionFailureAction[] = ["request_clearer", "hold_review"];

function parseAck(repo: Repo, organizationId: number): CloudVisionAck | null {
  const version = repo.getOrganizationSetting(organizationId, CLOUD_VISION_ACK_VERSION_SETTING, "");
  const staffIdRaw = repo.getOrganizationSetting(organizationId, CLOUD_VISION_ACK_BY_SETTING, "");
  const username = repo.getOrganizationSetting(organizationId, CLOUD_VISION_ACK_BY_USERNAME_SETTING, "");
  const acceptedAt = repo.getOrganizationSetting(organizationId, CLOUD_VISION_ACK_AT_SETTING, "");
  const staffId = Number(staffIdRaw);
  if (!version || !Number.isSafeInteger(staffId) || staffId < 1 || !username || !acceptedAt
    || !Number.isFinite(Date.parse(acceptedAt))) return null;
  return { version, staffId, username, acceptedAt };
}

export function resolveUnclearDocumentPlan(repo: Repo, organizationId: number): UnclearDocumentPlan {
  const fallback: UnclearDocumentPlan = {
    policy: "hold_review", failureAction: "hold_review", visionOptin: false,
    ack: null, ackCurrent: false, cloudAllowed: false, effectiveAction: "hold_review",
  };
  if (!repo.getOrganization(organizationId)) return fallback;
  const policyRaw = repo.getOrganizationSetting(organizationId, UNCLEAR_POLICY_SETTING, "") as UnclearDocumentPolicy;
  const policy = POLICIES.includes(policyRaw) ? policyRaw : "hold_review";
  const failureRaw = repo.getOrganizationSetting(organizationId, CLOUD_VISION_FAILURE_ACTION_SETTING, "") as CloudVisionFailureAction;
  const failureAction = ACTIONS.includes(failureRaw) ? failureRaw : "hold_review";
  const visionOptin = repo.getOrganizationSetting(organizationId, CLOUD_VISION_OPTIN_SETTING, "0") === "1";
  const ack = parseAck(repo, organizationId);
  const ackCurrent = ack?.version === CLOUD_VISION_DATA_SHARING_VERSION;
  const cloudAllowed = policy === "cloud_vision" && visionOptin && ackCurrent;
  const effectiveAction = policy === "request_clearer" ? "request_clearer"
    : policy === "cloud_vision" ? failureAction : "hold_review";
  return { policy, failureAction, visionOptin, ack, ackCurrent, cloudAllowed, effectiveAction };
}

export interface UnclearDocumentActor {
  staffId: number;
  username: string;
}

export interface UnclearDocumentInput {
  policy: UnclearDocumentPolicy;
  failureAction: CloudVisionFailureAction;
  visionOptin: boolean;
  ackVersion: string;
  ackAccepted: boolean;
}

/**
 * Persist a workspace's unclear-document settings. Authorization
 * (home-workspace administrator) is enforced by the route; this function
 * validates enums + acknowledgement server-side and audits the change.
 */
export function applyUnclearDocumentSettings(
  repo: Repo,
  organizationId: number,
  actor: UnclearDocumentActor,
  input: UnclearDocumentInput,
  now: Date = new Date(),
): UnclearDocumentPlan {
  if (!repo.getOrganization(organizationId)) throw new Error("Unknown workspace.");
  if (!POLICIES.includes(input.policy)) throw new Error("Unknown unclear-document policy.");
  if (!ACTIONS.includes(input.failureAction)) throw new Error("Unknown Cloud Vision failure action.");
  if (!Number.isSafeInteger(actor.staffId) || actor.staffId < 1 || !actor.username.trim()) {
    throw new Error("Unclear-document settings require an attributed workspace administrator.");
  }
  if (input.visionOptin) {
    if (input.ackVersion !== CLOUD_VISION_DATA_SHARING_VERSION) {
      throw new Error("This is not the current Cloud Vision data-sharing version. Reload AI usage and acknowledge the current version.");
    }
    if (input.ackAccepted !== true) {
      throw new Error("Acknowledgement of the Cloud Vision data-sharing disclosure is required to opt in.");
    }
  }
  const acceptedAt = now.toISOString();
  repo.db.transaction(() => {
    repo.setOrganizationSetting(organizationId, UNCLEAR_POLICY_SETTING, input.policy);
    repo.setOrganizationSetting(organizationId, CLOUD_VISION_FAILURE_ACTION_SETTING, input.failureAction);
    repo.setOrganizationSetting(organizationId, CLOUD_VISION_OPTIN_SETTING, input.visionOptin ? "1" : "0");
    repo.audit(null, actor.username, "unclear_document_policy_updated",
      `organization #${organizationId}: unclear-document policy=${input.policy}; cloud-vision failure action=${input.failureAction}; cloud vision opt-in=${input.visionOptin ? "on" : "off"}`);
    if (input.visionOptin) {
      repo.setOrganizationSetting(organizationId, CLOUD_VISION_ACK_VERSION_SETTING, CLOUD_VISION_DATA_SHARING_VERSION);
      repo.setOrganizationSetting(organizationId, CLOUD_VISION_ACK_BY_SETTING, String(actor.staffId));
      repo.setOrganizationSetting(organizationId, CLOUD_VISION_ACK_BY_USERNAME_SETTING, actor.username);
      repo.setOrganizationSetting(organizationId, CLOUD_VISION_ACK_AT_SETTING, acceptedAt);
      repo.audit(null, actor.username, "cloud_vision_data_sharing_accepted",
        `organization #${organizationId}: Cloud Vision data-sharing ${CLOUD_VISION_DATA_SHARING_VERSION} acknowledged; Cloud Vision OCR opted in`);
    }
  }).immediate();
  return resolveUnclearDocumentPlan(repo, organizationId);
}

/** Platform credential: fail-closed (missing/plaintext/undecryptable = unusable). */
export function resolveCloudVisionApiKey(repo: Repo): string | null {
  try {
    const key = repo.getPlatformSecret("cloud_vision_api_key");
    return key.trim() ? key : null;
  } catch {
    return null;
  }
}

// ── Deployment configuration (server-owned env; zero defaults = disabled) ────

export interface CloudVisionConfig {
  /** Shared platform free-allowance pool per UTC month. 0 disables. */
  monthlyFreeUnits: number;
  /** Per-workspace share of the pool per UTC month. 0 disables. */
  perWorkspaceMonthlyUnits: number;
  /** Max pages/images submitted per document. */
  maxPages: number;
  /** Max raw bytes per submitted image. */
  maxImageBytes: number;
  /** Max total raw bytes per request. */
  maxTotalBytes: number;
  /** Provider request timeout. */
  timeoutMs: number;
  /** PDF rasterisation budget before submission. */
  rasterTimeoutMs: number;
  /** Max simultaneous provider requests in this process. */
  maxConcurrent: number;
}

function clampInt(value: number, min: number, max: number, fallback: number): number {
  return Number.isFinite(value) ? Math.min(max, Math.max(min, Math.floor(value))) : fallback;
}

export function loadCloudVisionConfig(env: NodeJS.ProcessEnv = process.env): CloudVisionConfig {
  return {
    monthlyFreeUnits: clampInt(envInt(env.CLOUD_VISION_FREE_MONTHLY_UNITS, 0), 0, 10_000_000, 0),
    perWorkspaceMonthlyUnits: clampInt(envInt(env.CLOUD_VISION_PER_WORKSPACE_MONTHLY_UNITS, 0), 0, 10_000_000, 0),
    maxPages: clampInt(envInt(env.CLOUD_VISION_MAX_PAGES, 5), 1, 10, 5),
    maxImageBytes: clampInt(envInt(env.CLOUD_VISION_MAX_IMAGE_BYTES, 4 * 1024 * 1024), 64 * 1024, 10 * 1024 * 1024, 4 * 1024 * 1024),
    maxTotalBytes: clampInt(envInt(env.CLOUD_VISION_MAX_TOTAL_BYTES, 6 * 1024 * 1024), 64 * 1024, 7_500_000, 6 * 1024 * 1024),
    timeoutMs: clampInt(envInt(env.CLOUD_VISION_TIMEOUT_MS, 20_000), 1_000, 60_000, 20_000),
    rasterTimeoutMs: clampInt(envInt(env.CLOUD_VISION_RASTER_TIMEOUT_MS, 30_000), 1_000, 120_000, 30_000),
    maxConcurrent: clampInt(envInt(env.CLOUD_VISION_MAX_CONCURRENT, 2), 1, 8, 2),
  };
}

// ── Usage ledger: atomic reservation, idempotent settlement ─────────────────

export type CloudVisionUsageStatus = "reserved" | "settled" | "uncertain" | "released";

export interface CloudVisionUsageRow {
  id: number;
  organization_id: number;
  operation_key: string;
  status: CloudVisionUsageStatus;
  requested_units: number;
  billed_units: number;
  pages: number;
  customer_charge_minor: number;
  provider_cost_minor: number | null;
  error_code: string | null;
  created_at: string;
  updated_at: string;
}

function monthStartIso(now: Date): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
}

function usageRow(db: Repo["db"], organizationId: number, operationKey: string): CloudVisionUsageRow | undefined {
  return db.prepare("SELECT * FROM cloud_vision_usage WHERE organization_id=? AND operation_key=?")
    .get(organizationId, operationKey) as CloudVisionUsageRow | undefined;
}

/** A reservation whose process died mid-flight becomes uncertain (counted),
 *  never silently reusable — the provider may have processed it. */
function sweepStaleReservations(db: Repo["db"], now: Date, config: CloudVisionConfig): void {
  const cutoff = new Date(now.getTime() - (config.timeoutMs + config.rasterTimeoutMs + 60_000)).toISOString();
  db.prepare(`UPDATE cloud_vision_usage SET status='uncertain', billed_units=requested_units,
    error_code='stale_reservation_swept', updated_at=?
    WHERE status='reserved' AND created_at<=?`).run(now.toISOString(), cutoff);
}

function monthUnitsUsed(db: Repo["db"], now: Date, organizationId?: number): number {
  const since = monthStartIso(now);
  const row = (organizationId === undefined
    ? db.prepare(`SELECT COALESCE(SUM(CASE WHEN status='reserved' THEN requested_units ELSE billed_units END),0) AS n
        FROM cloud_vision_usage WHERE status IN ('reserved','settled','uncertain') AND created_at>=?`).get(since)
    : db.prepare(`SELECT COALESCE(SUM(CASE WHEN status='reserved' THEN requested_units ELSE billed_units END),0) AS n
        FROM cloud_vision_usage WHERE status IN ('reserved','settled','uncertain') AND created_at>=? AND organization_id=?`).get(since, organizationId)) as { n: number };
  return Number(row.n);
}

/**
 * Reserve `requestedUnits` against the shared free pool + per-workspace cap
 * in ONE immediate transaction. Idempotent per (workspace, operationKey):
 * a settled/uncertain/reserved operation can never be dispatched twice; a
 * released (never-dispatched) reservation may be claimed again.
 */
export function reserveCloudVisionUsage(
  repo: Repo,
  organizationId: number,
  operationKey: string,
  requestedUnits: number,
  config: CloudVisionConfig,
  now: Date = new Date(),
): CloudVisionUsageRow {
  return repo.db.transaction(() => {
    sweepStaleReservations(repo.db, now, config);
    const existing = usageRow(repo.db, organizationId, operationKey);
    if (existing && existing.status !== "released") {
      throw new VisionUnavailableError("budget",
        "Cloud Vision was already attempted for this document; kept for human review without a second provider call.");
    }
    if (config.monthlyFreeUnits <= 0 || config.perWorkspaceMonthlyUnits <= 0) {
      throw new VisionUnavailableError("budget",
        "Cloud Vision free allowance is not configured; document kept for human review.");
    }
    if (monthUnitsUsed(repo.db, now) + requestedUnits > config.monthlyFreeUnits) {
      throw new VisionUnavailableError("budget",
        "Cloud Vision shared free allowance is exhausted for this month; no charge was made and the document was kept for human review.");
    }
    if (monthUnitsUsed(repo.db, now, organizationId) + requestedUnits > config.perWorkspaceMonthlyUnits) {
      throw new VisionUnavailableError("budget",
        "This workspace's Cloud Vision monthly allowance is exhausted; no charge was made and the document was kept for human review.");
    }
    const nowIso = now.toISOString();
    if (existing) {
      // Released = provably never dispatched; reclaim the same row.
      repo.db.prepare(`UPDATE cloud_vision_usage SET status='reserved', requested_units=?, billed_units=0,
        pages=0, error_code=NULL, created_at=?, updated_at=? WHERE id=?`)
        .run(requestedUnits, nowIso, nowIso, existing.id);
    } else {
      repo.db.prepare(`INSERT INTO cloud_vision_usage
        (organization_id, operation_key, status, requested_units, billed_units, pages,
         customer_charge_minor, provider_cost_minor, cost_currency, error_code, created_at, updated_at)
        VALUES(?,?,?,?,0,0,0,NULL,NULL,NULL,?,?)`)
        .run(organizationId, operationKey, "reserved", requestedUnits, nowIso, nowIso);
    }
    return usageRow(repo.db, organizationId, operationKey)!;
  }).immediate();
}

function transitionUsage(
  repo: Repo, organizationId: number, operationKey: string,
  to: Exclude<CloudVisionUsageStatus, "reserved">,
  billedUnits: number | null,
  pages: number | null,
  errorCode: string | null,
  now: Date = new Date(),
): void {
  repo.db.transaction(() => {
    const row = usageRow(repo.db, organizationId, operationKey);
    if (!row || row.status !== "reserved") return; // idempotent: settled/uncertain/released are final
    repo.db.prepare(`UPDATE cloud_vision_usage SET status=?, billed_units=?, pages=?, error_code=?, updated_at=?
      WHERE id=? AND status='reserved'`)
      .run(to, billedUnits ?? row.requested_units, pages ?? row.pages, errorCode, now.toISOString(), row.id);
  }).immediate();
}

export function settleCloudVisionUsage(repo: Repo, organizationId: number, operationKey: string, pages: number, now?: Date): void {
  transitionUsage(repo, organizationId, operationKey, "settled", null, pages, null, now);
}

export function releaseCloudVisionUsage(repo: Repo, organizationId: number, operationKey: string, errorCode: string, now?: Date): void {
  transitionUsage(repo, organizationId, operationKey, "released", 0, 0, errorCode, now);
}

export function markCloudVisionUncertain(repo: Repo, organizationId: number, operationKey: string, errorCode: string, now?: Date): void {
  transitionUsage(repo, organizationId, operationKey, "uncertain", null, null, errorCode, now);
}

export function cloudVisionMonthlySummary(repo: Repo, organizationId: number, config: CloudVisionConfig, now: Date = new Date()): {
  poolUsed: number; poolLimit: number; workspaceUsed: number; workspaceLimit: number;
} {
  repo.db.transaction(() => sweepStaleReservations(repo.db, now, config)).immediate();
  return {
    poolUsed: monthUnitsUsed(repo.db, now),
    poolLimit: config.monthlyFreeUnits,
    workspaceUsed: monthUnitsUsed(repo.db, now, organizationId),
    workspaceLimit: config.perWorkspaceMonthlyUnits,
  };
}

// ── Adapter ───────────────────────────────────────────────────────────────────

/** Thrown when the Cloud Vision workspace gates do not permit an attempt.
 *  Under explicit single-provider selection, a decline after Cloud Vision
 *  was selected ends the vision tier — there is NO generative fall-through.
 *  Thrown only before any image preparation/reservation, so no provider
 *  request was dispatched and no ledger units were consumed. */
export class CloudVisionNotAttemptedError extends VisionUnavailableError {
  constructor(message: string) {
    super("budget", message);
    this.name = "CloudVisionNotAttemptedError";
  }
}

export type CloudVisionFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal },
) => Promise<{ status: number; json: () => Promise<unknown> }>;

const VISION_ENDPOINT = "https://vision.googleapis.com/v1/images:annotate";
const INLINE_MIME: Record<string, string> = {
  "image/png": "image/png", "image/jpeg": "image/jpeg", "image/jpg": "image/jpeg",
  "image/gif": "image/gif", "image/webp": "image/webp", "image/bmp": "image/bmp",
  "image/tiff": "image/tiff",
};

interface PreparedImage { content: Buffer; mimeType: string }

function sha256Hex(value: Buffer | string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

export class CloudVisionAdapter implements VisionAdapter {
  private inFlight = 0;

  constructor(
    private readonly repo: Repo,
    private readonly config: CloudVisionConfig,
    private readonly fetchFn: CloudVisionFetch = (url, init) => fetch(url, init) as ReturnType<CloudVisionFetch>,
  ) {}

  private async prepareImages(att: Attachment): Promise<PreparedImage[]> {
    const isPdf = att.mimeType === "application/pdf" || /\.pdf$/i.test(att.filename);
    if (isPdf) {
      const pages: PreparedImage[] = [];
      let total = 0;
      try {
        await rasterizePdf(att.content, {
          maxPages: this.config.maxPages, scale: 2, timeoutMs: this.config.rasterTimeoutMs,
        }, async (page) => {
          if (page.buffer.length > this.config.maxImageBytes) return;
          if (total + page.buffer.length > this.config.maxTotalBytes) return;
          total += page.buffer.length;
          pages.push({ content: page.buffer, mimeType: "image/png" });
        });
      } catch {
        throw new VisionUnavailableError("api", "Cloud Vision could not render this PDF's pages; document kept for human review.");
      }
      return pages;
    }
    const mime = INLINE_MIME[att.mimeType.toLowerCase()];
    if (!mime) {
      throw new VisionUnavailableError("api", "Cloud Vision does not accept this document type; document kept for human review.");
    }
    if (att.content.length > this.config.maxImageBytes || att.content.length > this.config.maxTotalBytes) {
      throw new VisionUnavailableError("api", "Document image exceeds the Cloud Vision size limit; document kept for human review.");
    }
    return [{ content: att.content, mimeType: mime }];
  }

  async extractDocument(att: Attachment, context: { organizationId?: number } = {}): Promise<VisionExtraction | null> {
    const organizationId = context.organizationId;
    if (!Number.isSafeInteger(organizationId) || (organizationId ?? 0) < 1) {
      throw new VisionUnavailableError("budget", "Tenant context is required; document kept for human review.");
    }
    const plan = resolveUnclearDocumentPlan(this.repo, organizationId!);
    if (!plan.cloudAllowed) {
      throw new CloudVisionNotAttemptedError("Cloud Vision is not enabled for this workspace.");
    }
    const apiKey = resolveCloudVisionApiKey(this.repo);
    if (!apiKey) {
      throw new VisionUnavailableError("budget", "Cloud Vision credential is not configured; document kept for human review.");
    }
    if (this.inFlight >= this.config.maxConcurrent) {
      throw new VisionUnavailableError("api", "Cloud Vision concurrency limit reached; document kept for human review.");
    }
    const images = await this.prepareImages(att);
    if (images.length === 0) {
      throw new VisionUnavailableError("api", "No readable page image could be prepared for Cloud Vision; document kept for human review.");
    }
    const operationKey = sha256Hex(`cloud-vision-v1:${organizationId}:${sha256Hex(att.content)}`);
    this.inFlight++;
    try {
      reserveCloudVisionUsage(this.repo, organizationId!, operationKey, images.length, this.config);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.config.timeoutMs);
      let response: { status: number; json: () => Promise<unknown> };
      try {
        response = await this.fetchFn(VISION_ENDPOINT, {
          method: "POST",
          headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
          body: JSON.stringify({
            requests: images.map((image) => ({
              image: { content: image.content.toString("base64") },
              features: [{ type: "DOCUMENT_TEXT_DETECTION", maxResults: 1 }],
            })),
          }),
          signal: controller.signal,
        });
      } catch (error) {
        // Timeout/network after dispatch: the provider may have processed
        // (and billed) this request. Count the reserved units, never retry.
        const timedOut = error instanceof Error && error.name === "AbortError";
        markCloudVisionUncertain(this.repo, organizationId!, operationKey, timedOut ? "timeout" : "network_error");
        log(`cloudvision: org #${organizationId} outcome uncertain (${timedOut ? "timeout" : "network"}) units=${images.length}`, "warn");
        throw new VisionUnavailableError(timedOut ? "timeout" : "api",
          "Cloud Vision request outcome is uncertain; the document was kept for human review and will not be retried automatically.");
      } finally {
        clearTimeout(timer);
      }
      if (response.status === 200) {
        let payload: unknown;
        try {
          payload = await response.json();
        } catch {
          markCloudVisionUncertain(this.repo, organizationId!, operationKey, "invalid_response");
          throw new VisionUnavailableError("api", "Cloud Vision returned an unreadable response; document kept for human review.");
        }
        settleCloudVisionUsage(this.repo, organizationId!, operationKey, images.length);
        const texts: string[] = [];
        const responses = (payload as { responses?: Array<{ fullTextAnnotation?: { text?: string }; textAnnotations?: Array<{ description?: string }>; error?: unknown }> })?.responses;
        if (Array.isArray(responses)) {
          for (const item of responses) {
            const text = item?.fullTextAnnotation?.text ?? item?.textAnnotations?.[0]?.description ?? "";
            if (typeof text === "string" && text.trim()) texts.push(text);
          }
        }
        const joined = texts.join("\n").trim();
        log(`cloudvision: org #${organizationId} settled pages=${images.length} text_chars=${joined.length}`);
        if (joined.length < 10) return null; // no usable reading; caller applies the configured fallback
        return { document_type: "unknown", text: joined, fields: {}, confidence: "medium", provider: "cloud_vision" };
      }
      if (response.status === 429) {
        // Conservative accounting: a 429 is provider evidence of throttling,
        // not proof the request was unprocessed/unbilled. Count the reserved
        // units as uncertain and never retry automatically. Revisit only on
        // billing-console evidence that 429s are never billed.
        markCloudVisionUncertain(this.repo, organizationId!, operationKey, "http_429");
        log(`cloudvision: org #${organizationId} uncertain http=429 units=${images.length}`, "warn");
        throw new VisionUnavailableError("budget", "Cloud Vision rate limit reached; the request was counted conservatively against the free allowance, was not retried, and the document was kept for human review.");
      }
      if (response.status >= 400 && response.status < 500) {
        // Every dispatched request counts against the local free pool,
        // including all HTTP 4xx responses, unless official provider
        // billing documentation proves that specific response is
        // non-billable. No such proof is relied upon here, so count the
        // reserved units as uncertain and never retry automatically.
        // Reservations are released only when a request was provably never
        // dispatched (local validation before reserve — no row exists).
        markCloudVisionUncertain(this.repo, organizationId!, operationKey, `http_${response.status}`);
        log(`cloudvision: org #${organizationId} uncertain http=${response.status} units=${images.length}`, "warn");
        throw new VisionUnavailableError("api", `Cloud Vision rejected the request (HTTP ${response.status}); it was counted conservatively against the free allowance, was not retried, and the document was kept for human review.`);
      }
      markCloudVisionUncertain(this.repo, organizationId!, operationKey, `http_${response.status}`);
      log(`cloudvision: org #${organizationId} uncertain http=${response.status} units=${images.length}`, "warn");
      throw new VisionUnavailableError("api", "Cloud Vision request outcome is uncertain; the document was kept for human review and will not be retried automatically.");
    } finally {
      this.inFlight--;
    }
  }
}
