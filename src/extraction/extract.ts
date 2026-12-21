/**
 * The extraction fallback chain — FIXED LOGIC, not a judgment call:
 *
 *   PDFs:   pdfjs text layer → Tesseract on embedded images → full-page rasterise
 *           (free)             (free)                          + Tesseract (free)
 *                                                 → vision tier (last resort)
 *   Images: preprocessed local Tesseract OCR → vision tier only when OCR
 *           does not clear the document-type quality gate.
 *
 * The vision tier is EXPLICITLY selected by the caller (deps.visionProvider):
 * "cloud_vision" runs only the Cloud Vision OCR adapter, "generative" runs
 * only the generative vision adapter, and "none" (the default) runs no
 * provider at all — the document comes back unreadable so the pipeline can
 * hold it for review or draft a clearer-copy request. There is NO
 * fall-through between providers: a selected provider that fails, times out,
 * or declines after selection never triggers the other one. The pipeline
 * resolves the selection from the workspace's unclear-document policy +
 * opt-in state and (for generative) its own enablement / cost-acceptance /
 * data-sharing gates — see src/pipeline/index.ts and
 * src/extraction/cloudVision.ts. Local tiers always first.
 *
 * Each tier's output is quality-checked (against thresholds that fit the
 * document TYPE) before it is accepted. Code (not AI) does the final
 * document-type classification and field parsing; a vision model's own type
 * guess is only used when the code classifier is stumped, and then at
 * reduced confidence.
 *
 * Round 19 — CONFIDENCE v2. The score is no longer "how nice the text
 * looks". It answers the real question — can we TRUST this document?
 *   1. field quality   — did we actually read the facts this document exists
 *                        to carry (names, dates, identifiers and configured scalar facts)?
 *   2. accuracy        — were the facts read from a native text layer or a
 *                        real OCR pass rather than a vision-model guess?
 *   3. forgery resistance — native text layers on official formats are far
 *                        harder to fake than a vision reading of a photo.
 * Cross-document name/DOB consistency is applied by the pipeline (it needs
 * the whole file, not one attachment).
 */
import * as crypto from "crypto";
import type { Attachment, Confidence, DocType, ExtractionFailureKind, ExtractionMethod, ExtractionProvenanceMetadata, ExtractionResult, ExtractedFields } from "../types";
import { classifyDocumentType } from "./classify";
import { extractFields } from "./fields";
import { isGoodText, assessTextQuality, thresholdsFor } from "./quality";
import { pdfRead, PDF_MAX_PAGES } from "./pdfText";
import { countPdfImageXObjects, extractPdfImages, MAX_EMBEDDED_PDF_IMAGES, pdfContainsImageXObjects } from "./pdfImages";
import { rasterizePdf, preprocessImage, RASTER_DEFAULTS } from "./rasterize";
import type { VisionAdapter } from "./gemini";
import { VisionUnavailableError } from "./gemini";
import { CloudVisionNotAttemptedError } from "./cloudVision";
import { log, logField } from "../util/log";

/** The ONE provider permitted at the Tier-3 vision step for this call.
 *  "none" means local tiers only — the document is reported unreadable so
 *  the pipeline applies the workspace's configured unclear-document action
 *  (hold for review / request a clearer copy). Providers never fall through
 *  to each other: a selected provider that fails, times out, or declines
 *  after selection ends the vision tier. */
export type VisionProviderSelection = "cloud_vision" | "generative" | "none";

export interface ExtractDeps {
  /** Generative vision adapter (Tier 3). Runs ONLY when
   *  `visionProvider === "generative"` — the caller must have verified the
   *  workspace's own enablement, extra-cost acceptance and generative
   *  provider/data-sharing approval before selecting it. */
  vision?: VisionAdapter;
  /** Cloud Vision OCR adapter (Tier 3b). Runs ONLY when
   *  `visionProvider === "cloud_vision"`; workspace opt-in + acknowledgement
   *  + credential + free-allowance gates are re-checked inside the adapter. */
  cloudVision?: VisionAdapter;
  /** Which single provider may run at the Tier-3 vision step, resolved by
   *  the pipeline from workspace policy + gates. Defaults to "none"
   *  (fail-closed): a provider is dispatched only when explicitly selected. */
  visionProvider?: VisionProviderSelection;
  /** Organization id threads tenant-scoped AI usage and cache entries. */
  organizationId?: number;
  /** OCR tier; pass undefined to disable (e.g. DISABLE_OCR=1). */
  ocr?: (image: Buffer, ext?: "png" | "jpg") => Promise<string | null>;
  /** Set false to skip the rasterise tier (tests). Default on. */
  rasterize?: boolean;
}

/** Bump when extraction routing, thresholds, parsers, or prompts change materially. */
export const EXTRACTION_CONFIG_VERSION = "extraction-chain-v2";

interface ExtractionTelemetry {
  pageCount: number | null;
  pagesProcessed: number | null;
  ocrElapsedMs: number;
  aiUsed: boolean;
}

/**
 * The numeric confidence gate. A document must score at or above this to
 * count toward an automatic (no-human) pass; below it the case stays with a
 * reviewer.
 */
export const MIN_AUTO_PASS_SCORE = 75;

/**
 * Text-quality sub-score (0-100). Kept anchored to the confidence tier so
 * the legacy contract holds: high ⇒ ≥75, medium ⇒ 55–74, low ⇒ ≤45.
 * This is ONE input to confidence v2 — not the whole answer any more.
 */
export function readabilityScore(confidence: Confidence, text: string): number {
  const trimmed = (text || "").trim();
  if (!trimmed) return confidence === "high" ? 85 : confidence === "medium" ? 60 : 20;
  const q = assessTextQuality(text);
  const lengthSat = Math.min(1, q.length / 400);
  const vocabSat = Math.min(1, q.distinctWords / 25);
  let score = Math.round(100 * (0.5 * q.letterRatio + 0.3 * lengthSat + 0.2 * vocabSat));
  if (q.maxRepeatRun > 20) score = Math.min(score, 40);
  if (confidence === "high") score = Math.max(score, 85);
  else if (confidence === "medium") score = Math.min(Math.max(score, 55), 74);
  else score = Math.min(score, 45);
  return Math.max(5, Math.min(100, score));
}

// ── Confidence v2 ────────────────────────────────────────────────────────────

/** How trustworthy is the way this text was obtained? (forgery resistance) */
const METHOD_SCORE: Record<ExtractionResult["method"], number> = {
  pdf_text: 95, // native text layer — structure must really be there
  ocr: 70, // real OCR pass; pixel-level, but mechanical
  pdf_raster: 68, // same, after rendering pages first
  gemini_vision: 50, // model reading: occasionally inventive
  cloud_vision: 50, // external OCR service reading: opaque like a model reading; capped below auto-pass like gemini_vision
  none: 0,
};

/**
 * Field-quality sub-score: did we read the facts this document type exists
 * to carry? A birth certificate with no name is useless no matter how clean
 * the OCR was.
 */
export function fieldScore(fields: ExtractedFields, docType: DocType): number {
  const hasName = Boolean(fields?.name);
  if (docType === "unknown") return 10;
  if (docType === "id") return (hasName ? 45 : 0) + (fields.idNumber ? 45 : 0) + (fields.dateOfBirth ? 10 : 0);
  if (docType === "birth_cert") return (hasName ? 60 : 0) + (fields.dateOfBirth ? 40 : 0);
  if (docType === "passport_photo") return hasName ? 70 : 25;
  return hasName ? 80 : 40;
}

export interface ConfidenceInput {
  text: string;
  fields: ExtractedFields;
  docType: DocType;
  method: ExtractionResult["method"];
  /** Tier the text came from: pdf_text high, OCR medium, vision as reported. */
  tier: Confidence;
}

export interface ConfidenceVerdict {
  confidence: Confidence;
  score: number;
  /** Human-readable reasons the score is what it is. */
  reasons: string[];
}

/**
 * Confidence v2: weighted blend of text quality, field presence and method
 * trust, capped when the document type is unknown (a doc we can't even
 * place never auto-passes).
 */
export function computeConfidence(input: ConfidenceInput): ConfidenceVerdict {
  const reasons: string[] = [];
  const textScore = readabilityScore(input.tier, input.text);
  const fScore = fieldScore(input.fields, input.docType);
  const mScore = METHOD_SCORE[input.method] ?? 0;

  let score = Math.round(0.4 * textScore + 0.45 * fScore + 0.15 * mScore);
  reasons.push(`text quality ${textScore}/100, critical fields ${fScore}/100, extraction method ${mScore}/100`);

  if (input.docType === "unknown") {
    if (score > 45) {
      reasons.push("document type not identified — capped at 45 until a human classifies it");
    }
    score = Math.min(score, 45);
  }
  if ((input.method === "gemini_vision" || input.method === "cloud_vision") && score > 74) {
    // An external vision/OCR reading, however fluent, is the easiest tier to
    // fool (and, for a generative model, the one that can hallucinate
    // fields). It earns trust only after a human confirms — so it can never
    // auto-pass on its own.
    reasons.push("external vision/OCR reading held below the auto-pass line pending human confirmation");
    score = 74;
  }
  if (input.method === "ocr" || input.method === "pdf_raster") {
    // OCR is inherently degraded evidence: plausible-looking character
    // recognition errors can still satisfy lexical and field-presence
    // heuristics. Keep all OCR-derived documents in human review rather than
    // letting a false-positive quality check auto-advance a case.
    reasons.push("OCR-derived reading held below the auto-pass line pending human confirmation");
    score = Math.min(score, 74);
  }
  const confidence: Confidence = score >= MIN_AUTO_PASS_SCORE ? "high" : score >= 45 ? "medium" : "low";
  return { confidence, score: Math.max(5, Math.min(100, score)), reasons };
}

/**
 * A document we could only read PARTLY — pages beyond the cap, a rendering
 * time budget, pages too large to rasterise — is never evidence for an
 * automated reply. Its score is capped below the auto-pass floor so the case
 * keeps a blocking flag and a person reads it (Phase C1-2). The text is still
 * recorded: partial information is useful to the human, just not to a machine.
 */
export const PARTIAL_READ_SCORE = 60;

function finish(
  filename: string,
  text: string,
  method: ExtractionResult["method"],
  tier: Confidence,
  note?: string,
  partialRead = false
): Omit<ExtractionResult, "sha256"> {
  const document_type = classifyDocumentType(text);
  const fields = extractFields(text);
  const verdict = computeConfidence({ text, fields, docType: document_type, method, tier });
  const score = partialRead ? Math.min(verdict.score, PARTIAL_READ_SCORE) : verdict.score;
  const confidence: Confidence = score >= MIN_AUTO_PASS_SCORE ? "high" : score >= 45 ? "medium" : "low";
  return {
    filename,
    document_type,
    method,
    text,
    fields,
    confidence,
    confidence_score: score,
    failure_reason: note ?? null,
    partial_read: partialRead || undefined,
  };
}

/**
 * Hard cap on attachment size, same as the portal upload limit. Oversized
 * files are recorded as unreadable so a human sees them; they are never fed
 * to the heavy tiers.
 */
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

function unreadable(
  filename: string,
  sha256: string,
  reason: string,
  score = 15,
  kind: ExtractionFailureKind = "unreadable"
): ExtractionResult {
  return {
    filename,
    document_type: "unknown",
    method: "none",
    text: "",
    fields: {},
    confidence: "low",
    confidence_score: score,
    failure_reason: reason,
    failure_kind: kind,
    sha256,
  };
}

async function extractAttachmentInternal(
  att: Attachment,
  deps: ExtractDeps,
  telemetry: ExtractionTelemetry
): Promise<ExtractionResult> {
  const sha256 = crypto.createHash("sha256").update(att.content).digest("hex");
  // A filename is chosen by the sender, so every log line about it uses a single-line,
  // bounded copy. `fileTag` is for logs only — storage and matching keep the real name.
  const fileTag = logField(att.filename);

  if (att.content.length > MAX_ATTACHMENT_BYTES) {
    log(
      `extraction: ${fileTag} rejected — ${(att.content.length / 1024 / 1024).toFixed(1)} MB exceeds the ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB cap`,
      "warn"
    );
    return unreadable(
      att.filename,
      sha256,
      `File is larger than the ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB limit — please re-send a smaller scan.`,
      15, "oversized"
    );
  }

  const isPdf =
    att.mimeType === "application/pdf" || /\.pdf$/i.test(att.filename);
  // Gmail normally supplies a useful image MIME type, but forwarded phone
  // photos sometimes arrive as application/octet-stream (and newer phones
  // can use HEIC/WebP). The filename is a safe second signal; sharp will
  // still validate the bytes before OCR touches them.
  const isImage =
    /^image\/(png|jpe?g|tiff?|webp|heic|heif)$/i.test(att.mimeType) ||
    /\.(png|jpe?g|tiff?|webp|heic|heif)$/i.test(att.filename);
  if (isImage) telemetry.pageCount = 1;

  // ── Tier 3 (vision) shared by both branches ──────────────────────────────
  // PDFs and images reach it only after their available local text/OCR tiers
  // fail the quality gate. One call per attachment, ever. The caller selects
  // EXACTLY ONE provider (deps.visionProvider, default "none"); there is no
  // fall-through: a selected provider that fails, times out, returns no
  // usable reading, or declines after selection ends the vision tier and the
  // pipeline applies the workspace's configured unclear-document action.
  let visionError: VisionUnavailableError | null = null;
  let visionTried = false;
  let safeImageForVision: Buffer | null = null;
  let unsafeImageInput = false;
  const runVision = async (): Promise<ExtractionResult | null> => {
    if (visionTried || unsafeImageInput) return null;
    const selection: VisionProviderSelection = deps.visionProvider ?? "none";
    if (selection === "none") return null;
    if (selection === "cloud_vision" && !deps.cloudVision) return null;
    if (selection === "generative" && !deps.vision) return null;
    visionTried = true;
    let v: Awaited<ReturnType<VisionAdapter["extractDocument"]>> = null;
    const ext = att.filename.match(/\.(png|jpe?g|tiff?|webp|heic|heif)$/i)?.[1]?.toLowerCase();
    const inferredMime = ext
      ? ext === "jpg" || ext === "jpeg" ? "image/jpeg" : ext === "tif" || ext === "tiff" ? "image/tiff" : `image/${ext}`
      : att.mimeType;
    const safeImage = safeImageForVision ? { ...att, mimeType: "image/png", content: safeImageForVision } : null;
    const visionAttachment = safeImage ?? (/^image\//i.test(att.mimeType) ? att : { ...att, mimeType: inferredMime });
    const organizationId = deps.organizationId ?? 1;
    if (selection === "cloud_vision") {
      // Tier 3b — Cloud Vision OCR as the single selected provider. Every
      // workspace gate (policy, opt-in, acknowledgement, credential, quota)
      // is re-checked inside the adapter. Any failure or decline ends the
      // vision tier — generative vision is NEVER tried instead.
      try {
        v = await deps.cloudVision!.extractDocument(visionAttachment, { organizationId });
      } catch (e) {
        if (e instanceof CloudVisionNotAttemptedError) return null;
        if (e instanceof VisionUnavailableError) {
          visionError = e;
          return null;
        }
        throw e;
      }
      if (!v) return null;
    } else {
      try {
        v = await deps.vision!.extractDocument(visionAttachment, { organizationId });
      } catch (e) {
        if (e instanceof VisionUnavailableError) visionError = e;
        else throw e;
      }
      if (!v) return null;
    }
    // Attribution follows the SELECTED provider, never an adapter-reported
    // claim: stored method/provenance name the provider that actually ran.
    const method: ExtractionMethod = selection === "cloud_vision" ? "cloud_vision" : "gemini_vision";
    const provider: "cloud_vision" | "gemini" | "mock" =
      selection === "cloud_vision" ? "cloud_vision" : v.provider === "mock" ? "mock" : "gemini";
    const visionProvider = provider === "mock" ? undefined : provider;
    // Code classifies; the provider's guess is a fallback signal only.
    const codeType: DocType = classifyDocumentType(v.text || "");
    const document_type = codeType !== "unknown" ? codeType : v.document_type;
    let tier: Confidence = v.confidence;
    if (codeType === "unknown" && document_type !== "unknown") tier = "low";
    const fields: ExtractedFields = { ...v.fields, ...extractFields(v.text || "") };
    const verdict = computeConfidence({
      text: v.text || "",
      fields,
      docType: document_type,
      method,
      tier,
    });
    log(`extraction: ${fileTag} → ${provider === "cloud_vision" ? "Cloud Vision OCR" : provider === "mock" ? "mock vision" : "Gemini vision"} (${verdict.confidence} confidence, score ${verdict.score})`);
    // A successful HTTP response is not necessarily a useful reading. Some
    // vision responses contain an empty/unknown JSON object; treating that as
    // authoritative used to skip OCR and lose a perfectly readable photo.
    // Let the local photo path have a chance whenever the model returned no
    // text and no fields at all.
    const usefulField = Object.values(fields).some((value) => {
      if (value === null || value === undefined || value === "") return false;
      if (typeof value === "string") return value.trim().length > 0;
      if (typeof value === "object") return Object.keys(value as object).length > 0;
      return true;
    });
    if (!v.text?.trim() && !usefulField) return null;
    return {
      filename: att.filename,
      document_type,
      method,
      text: v.text || "",
      fields,
      confidence: verdict.confidence,
      confidence_score: verdict.score,
      failure_reason: null,
      vision_provider: visionProvider,
      sha256,
    };
  };

  if (isPdf) {
    // ── Inspect first: WHY a PDF fails matters ───────────────────────────
    const { text: rawText, inspection, pageTexts } = await pdfRead(att.content);
    telemetry.pageCount = inspection.numPages;
    telemetry.pagesProcessed = inspection.status === "empty" ? 0 : null;
    if (inspection.status === "encrypted") {
      log(`extraction: ${fileTag} is password-protected`, "warn");
      return unreadable(
        att.filename,
        sha256,
        "The PDF is password-protected. Please remove the password and send it again.",
        15, "encrypted"
      );
    }
    if (inspection.status === "corrupt") {
      log(`extraction: ${fileTag} is corrupt (${logField(inspection.error)})`, "warn");
      return unreadable(
        att.filename,
        sha256,
        "The file appears to be damaged or incomplete. Please re-export the PDF and send it again.",
        15, "corrupt"
      );
    }
    if (inspection.status === "timeout") {
      log(`extraction: ${fileTag} exceeded the PDF parse budget (${logField(inspection.error)})`, "warn");
      return unreadable(
        att.filename,
        sha256,
        "The file took too long to read, so it was not processed. Please send a simpler or smaller PDF — a person will look at this one.",
        15, "timeout"
      );
    }
    if (inspection.status === "empty") {
      log(`extraction: ${fileTag} contains no pages`, "warn");
      return unreadable(
        att.filename,
        sha256,
        "The PDF has no readable pages. Please re-scan the document and send it again.",
        15, "empty"
      );
    }
    const truncNote = inspection.truncated
      ? `Only the first 25 of ${inspection.numPages} pages were read.`
      : undefined;
    if (truncNote) log(`extraction: ${fileTag} — ${logField(truncNote)}`, "warn");

    // Embedded-image probing is bounded by a small sentinel count so we can
    // tell when the OCR tier would otherwise silently skip later pages.
    let embeddedImages: ReturnType<typeof extractPdfImages> | null = null;
    const getEmbeddedImages = () => embeddedImages ??= extractPdfImages(att.content, MAX_EMBEDDED_PDF_IMAGES + 1);

    // ── Tier 1: embedded text layer ──────────────────────────────────────
    if (rawText) {
      const t1Type = classifyDocumentType(rawText);
      if (isGoodText(rawText, t1Type)) {
        const inCapPages = Math.min(inspection.numPages, PDF_MAX_PAGES);
        const textlessPages = (inspection.pagesWithoutText ?? []).filter((p) => p <= inCapPages);
        const embeddedImageNote = pdfContainsImageXObjects(att.content)
          ? "The PDF also contains embedded images not covered by its native text layer."
          : undefined;

        // Mixed text/scanned PDF: some pages have a text layer, others are
        // images only. OCR just the textless pages (page-selective render)
        // and merge in page order — so scanned-page fields are READ, not
        // silently absent. The merged document is still partial evidence
        // (part native text, part OCR) and never auto-passes. If OCR is
        // unavailable or cannot cover every textless page, keep the
        // text-only result below WITH an explicit uncovered-pages note and
        // partial flag: "page not read" must stay distinguishable from
        // "field genuinely missing" downstream.
        if (textlessPages.length > 0 && deps.ocr && deps.rasterize !== false) {
          const ocrTextByPage = new Map<number, string>();
          try {
            await rasterizePdf(
              att.content,
              { onlyPages: textlessPages, maxPages: RASTER_DEFAULTS.maxPages },
              async (pg) => {
                const t = await deps.ocr!(pg.buffer, "png");
                if (t?.trim()) ocrTextByPage.set(pg.pageNumber, t);
              }
            );
          } catch (e) {
            log(`extraction: ${fileTag} — OCR of textless pages failed (${logField((e as Error).message)})`, "warn");
          }
          const mergedText = Array.from({ length: inCapPages }, (_, i) => {
            const p = i + 1;
            const native = pageTexts[p - 1];
            return native?.trim() ? native : (ocrTextByPage.get(p) ?? "");
          }).join("\n").trim();
          const coveredAll = textlessPages.every((p) => ocrTextByPage.has(p));
          if (coveredAll && mergedText && isGoodText(mergedText, classifyDocumentType(mergedText))) {
            telemetry.pagesProcessed = inCapPages;
            const notes = truncNote ? [truncNote] : [];
            notes.push(`Page(s) ${textlessPages.join(", ")} had no text layer and were read by OCR.`);
            if (embeddedImageNote) notes.push(embeddedImageNote);
            log(`extraction: ${fileTag} → embedded text layer + OCR of page(s) ${textlessPages.join(", ")} (partial; human review required)`);
            return { ...finish(att.filename, mergedText, "pdf_raster", "medium", notes.join(" "), true), sha256 };
          }
          log(`extraction: ${fileTag} → text layer covers ${inCapPages - textlessPages.length} of ${inCapPages} page(s); textless page(s) could not be OCR-read`, "warn");
        }

        telemetry.pagesProcessed = inCapPages - textlessPages.length;
        const notes = truncNote ? [truncNote] : [];
        if (textlessPages.length > 0) {
          notes.push(`Page(s) ${textlessPages.join(", ")} had no text layer and could not be read automatically.`);
        }
        // Native text extraction does not include text drawn into image
        // XObjects. Keep the readable layer, but do not treat a mixed PDF as
        // complete evidence without a reviewer checking those images.
        if (embeddedImageNote) notes.push(embeddedImageNote);
        const note = notes.length ? notes.join(" ") : undefined;
        log(`extraction: ${fileTag} → embedded text layer${note ? " (partial; human review required)" : " (high confidence)"}`);
        return { ...finish(att.filename, rawText, "pdf_text", "high", note, notes.length > 0), sha256 };
      }
    }

    // ── Tier 2: OCR on embedded images ───────────────────────────────────
    if (deps.ocr) {
      const discovered = getEmbeddedImages();
      const images = discovered.slice(0, MAX_EMBEDDED_PDF_IMAGES);
      const imageObjectCount = countPdfImageXObjects(att.content);
      const imageCoverageComplete = discovered.length <= MAX_EMBEDDED_PDF_IMAGES
        && images.length === imageObjectCount
        && (inspection.numPages === 1 || images.length === inspection.numPages);
      const parts: string[] = [];
      let ocrCoveredAll = images.length > 0;
      for (const img of images) {
        // Same bounded normalisation as photo attachments (EXIF rotation,
        // resize, pixel cap) before OCR: embedded phone-scan JPEGs are
        // routinely sideways, and raw streams must not bypass the input
        // bounds. An image that cannot be prepared or yields no text makes
        // coverage incomplete — its page is UNREAD, not "field missing".
        const prepared = await preprocessImage(img.buffer);
        if (!prepared) {
          ocrCoveredAll = false;
          log(`extraction: ${fileTag} → embedded image could not be normalised for OCR (page unread)`, "warn");
          continue;
        }
        const t = await deps.ocr(prepared, "png");
        if (t?.trim()) parts.push(t);
        else ocrCoveredAll = false;
      }
      const coverageComplete = imageCoverageComplete && ocrCoveredAll;
      telemetry.pagesProcessed = coverageComplete ? Math.min(inspection.numPages, images.length) : null;
      const joined = parts.join("\n");
      if (joined && isGoodText(joined, classifyDocumentType(joined))) {
        log(`extraction: ${fileTag} → Tesseract OCR on embedded images`);
        const notes = truncNote ? [truncNote] : [];
        if (!coverageComplete) {
          notes.push("Embedded images could not be mapped to every PDF page; later or additional page content may be unread.");
        }
        return { ...finish(att.filename, joined, "ocr", "medium", notes.length ? notes.join(" ") : undefined, notes.length > 0), sha256 };
      }
      if (images.length === 0) {
        log(`extraction: ${fileTag} → no usable embedded images found for OCR`);
      } else {
        log(`extraction: ${fileTag} → embedded-image OCR failed quality check`);
      }
    }

    // ── Tier 2½: full-page rasterisation ─────────────────────────────────
    // Phone "Scan" apps wrap images in PDFs with exotic filters; 16-bit
    // scans and JPX/JBIG2 XObjects are skipped above. Rendering the pages
    // ourselves gives Tesseract clean PNGs to read. Pages stream through
    // one at a time (OCR → discard) so memory holds a single page.
    if (deps.ocr && deps.rasterize !== false) {
      try {
        const ocr = deps.ocr;
        const parts: string[] = [];
        let pagesWithText = 0;
        const report = await rasterizePdf(
          att.content,
          { maxPages: Math.min(RASTER_DEFAULTS.maxPages, inspection.numPages || RASTER_DEFAULTS.maxPages) },
          async (pg) => {
            const t = await ocr(pg.buffer, "png");
            if (t?.trim()) {
              parts.push(t);
              pagesWithText++;
            }
          }
        );
        telemetry.pagesProcessed = Math.max(telemetry.pagesProcessed ?? 0, report.rendered);
        const joined = parts.join("\n");
        if (joined && isGoodText(joined, classifyDocumentType(joined))) {
          log(`extraction: ${fileTag} → rasterised ${report.rendered} page(s) + Tesseract OCR`);
          const notes: string[] = [];
          if (truncNote) notes.push(truncNote);
          else if (report.overCap > 0) {
            notes.push(`Rendered ${report.rendered} of ${inspection.numPages} pages (per-document page limit).`);
          } else if (report.rendered < inspection.numPages) {
            notes.push(`Rendered ${report.rendered} of ${inspection.numPages} pages.`);
          }
          if (report.skipped > 0) notes.push(`${report.skipped} page(s) were too large to render.`);
          if (report.timedOut) notes.push("Rendering stopped at the time limit; later pages were not read.");
          if (report.rendered > 0 && pagesWithText < report.rendered) {
            notes.push(`${report.rendered - pagesWithText} rendered page(s) produced no readable text.`);
          }
          return { ...finish(att.filename, joined, "pdf_raster", "medium", notes.length ? notes.join(" ") : undefined, notes.length > 0), sha256 };
        }
      } catch (e) {
        log(`extraction: rasterise failed for ${fileTag}: ${logField((e as Error).message)}`);
      }
    }
  } else if (isImage) {
    // Validate and normalise image attachments before local OCR or vision.
    // EXIF rotation and contrast normalisation help with sideways/low-light
    // shots; unvalidated raw image bytes never reach either OCR path.
    const prep = await preprocessImage(att.content);
    if (!prep) {
      // A malformed or over-limit image must not bypass local validation by
      // going raw to either Tesseract or the vision adapter.
      unsafeImageInput = true;
      telemetry.pagesProcessed = 0;
    } else {
      safeImageForVision = prep;
    }
    if (deps.ocr && prep) {
      const t = await deps.ocr(prep, "png");
      if (t && isGoodText(t, classifyDocumentType(t))) {
        log(`extraction: ${fileTag} → Tesseract OCR on image (medium confidence)`);
        const screenshotNote = /screen\s?shot|screen\s?capture|screencap/i.test(att.filename)
          ? "This looks like a screenshot. Where possible, please send the official document as a PDF or a photo of the paper original."
          : undefined;
        return { ...finish(att.filename, t, "ocr", "medium", screenshotNote), sha256 };
      }
    }
  }

  // ── Tier 3: the single explicitly selected vision provider (if any) ─────
  const visionFallback = await runVision();
  if (visionFallback) return visionFallback;

  // Nothing read it. Record WHY — a vision outage is a different situation
  // from an unreadable document, and the pipeline tells staff which one.
  const verr = visionError as VisionUnavailableError | null;
  if (verr) {
    log(`extraction: ${fileTag} → vision model unavailable (${verr.kind}: ${logField(verr.message)})`, "warn");
    return unreadable(att.filename, sha256, `Vision model unavailable (${verr.kind}). The document is preserved for human review.`, 15, "vision_unavailable");
  }
  log(`extraction: ${fileTag} → unreadable by all tiers`, "warn");
  const handwrittenHint = !isPdf
    ? " It may be handwritten, blurred, or a photo of a screen — a clear scan of the original will help."
    : "";
  return unreadable(
    att.filename,
    sha256,
    `The document could not be read automatically.${handwrittenHint} It has been kept for manual review.`
  );
}

/** Attach content-free execution metadata to every completed extraction path. */
export async function extractAttachment(att: Attachment, deps: ExtractDeps): Promise<ExtractionResult> {
  const telemetry: ExtractionTelemetry = { pageCount: null, pagesProcessed: null, ocrElapsedMs: 0, aiUsed: false };
  const wrappedDeps: ExtractDeps = { ...deps };
  if (deps.ocr) {
    wrappedDeps.ocr = async (image, ext) => {
      const started = Date.now();
      try { return await deps.ocr!(image, ext); }
      finally { telemetry.ocrElapsedMs += Math.max(0, Date.now() - started); }
    };
  }
  if (deps.vision) {
    wrappedDeps.vision = {
      extractDocument: async (attachment, context) => {
        telemetry.aiUsed = true;
        return deps.vision!.extractDocument(attachment, context);
      },
    };
  }
  if (deps.cloudVision) {
    wrappedDeps.cloudVision = {
      extractDocument: async (attachment, context) => {
        try {
          const result = await deps.cloudVision!.extractDocument(attachment, context);
          telemetry.aiUsed = true;
          return result;
        } catch (e) {
          // A not-attempted outcome (workspace not opted in) is not AI use;
          // the generative tier that may follow accounts for itself.
          if (!(e instanceof CloudVisionNotAttemptedError)) telemetry.aiUsed = true;
          throw e;
        }
      },
    };
  }

  const result = await extractAttachmentInternal(att, wrappedDeps, telemetry);
  const isPdf = att.mimeType.toLowerCase() === "application/pdf" || /\.pdf$/i.test(att.filename);
  const isImage = /^image\/(png|jpe?g|tiff?|webp|heic|heif)$/i.test(att.mimeType) || /\.(png|jpe?g|tiff?|webp|heic|heif)$/i.test(att.filename);
  const sourceKind: ExtractionProvenanceMetadata["sourceKind"] = result.method === "ocr"
    ? isPdf ? "embedded_ocr" : "image_ocr"
    : result.method === "pdf_raster" ? "page_raster_ocr" : result.method;
  const pagesProcessed = telemetry.pagesProcessed ?? (isImage && (deps.ocr || telemetry.aiUsed) ? 1 : null);
  return {
    ...result,
    provenance: {
      sourceKind,
      pageCount: telemetry.pageCount,
      pagesProcessed,
      ocrElapsedMs: Math.round(telemetry.ocrElapsedMs),
      aiUsed: telemetry.aiUsed,
    },
  };
}

export { assessTextQuality, thresholdsFor };
