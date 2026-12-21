/**
 * Tier 1: embedded text-layer extraction. Free, local, first attempt — always.
 *
 * Note on tooling: the spec named `pdf-parse`, but that package pins a 2018
 * pdf.js core that fails nondeterministically ("bad XRef entry", state
 * leaking between parses) on modern PDF generators. We use the maintained
 * pdf.js directly (pdfjs-dist legacy build) — same engine family, same
 * free/local cost profile, dramatically more reliable.
 *
 * Round 19: failures are CLASSIFIED instead of swallowed. "It didn't work"
 * is not one situation: a password-protected PDF needs a different message
 * to the applicant than a corrupt upload or a valid-but-empty file.
 */
import { openPdfDocument, PDF_PARSE_TIMEOUT_MS, PdfTimeoutError, promiseWithTimeout, type OpenedPdf } from "./pdfOptions";

export type PdfStatus = "ok" | "encrypted" | "corrupt" | "empty" | "timeout";

export interface PdfInspection {
  status: PdfStatus;
  numPages: number;
  /** True when the page cap trimmed the read. */
  truncated: boolean;
  /** Raw error text for logs (never shown to applicants). */
  error?: string;
  /**
   * 1-based page numbers (within the page cap) whose text layer produced no
   * text at all — scanned/image-only pages inside an otherwise text-born
   * PDF. Populated by `pdfRead` only; `pdfInspect` leaves it unset. This is
   * what lets the caller tell "page had no text layer" (unread, needs OCR)
   * from "page was read and the field simply isn't there".
   */
  pagesWithoutText?: number[];
}

export const PDF_MAX_PAGES = 25;

interface TextItem {
  str: string;
  transform: number[]; // [a, b, c, d, x, y]
}

/** Classify WHY a pdf.js open failed. A budget overrun is its own reason: the
 *  file may be perfectly valid, we simply refuse to spend forever on it. */
function classifyOpenError(e: unknown): { status: "encrypted" | "corrupt" | "timeout"; error: string } {
  const name = (e as any)?.name || "";
  const msg = String((e as Error)?.message || e);
  if (e instanceof PdfTimeoutError || name === "PdfTimeoutError") return { status: "timeout", error: msg };
  if (/password/i.test(name) || /PasswordException/.test(name) || /password/i.test(msg)) {
    return { status: "encrypted", error: msg };
  }
  return { status: "corrupt", error: msg };
}

/** Open a PDF and classify WHY it can't be opened. */
export async function pdfInspect(buf: Buffer): Promise<PdfInspection> {
  try {
    const { doc, close } = await openPdfDocument(new Uint8Array(buf), "text");
    const numPages = doc.numPages;
    await close();
    if (numPages === 0) return { status: "empty", numPages: 0, truncated: false };
    return { status: "ok", numPages, truncated: numPages > PDF_MAX_PAGES };
  } catch (e) {
    const c = classifyOpenError(e);
    return { status: c.status, numPages: 0, truncated: false, error: c.error };
  }
}

export interface PdfTextResult {
  text: string | null;
  inspection: PdfInspection;
  /** Per-page text-layer text (index = page − 1), pages beyond the cap absent. */
  pageTexts: string[];
}

/**
 * Text layer + inspection in ONE pass — the document is opened a single
 * time. `text` is null when it could not be opened at all; check
 * `inspection.status` for the reason.
 */
export async function pdfRead(buf: Buffer): Promise<PdfTextResult> {
  const started = Date.now();
  let opened: OpenedPdf;
  try {
    const remaining = Math.max(1, PDF_PARSE_TIMEOUT_MS - (Date.now() - started));
    opened = await openPdfDocument(new Uint8Array(buf), "text", {}, remaining);
  } catch (e) {
    const c = classifyOpenError(e);
    return {
      text: null,
      inspection: { status: c.status, numPages: 0, truncated: false, error: c.error },
      pageTexts: [],
    };
  }

  const { doc, close } = opened;
  const numPages = doc.numPages;
  const inspection: PdfInspection =
    numPages === 0
      ? { status: "empty", numPages: 0, truncated: false, pagesWithoutText: [] }
      : { status: "ok", numPages, truncated: numPages > PDF_MAX_PAGES, pagesWithoutText: [] };

  const lines: string[] = [];
  const pageTexts: string[] = [];
  const pagesWithoutText: number[] = [];
  try {
    const remaining = PDF_PARSE_TIMEOUT_MS - (Date.now() - started);
    if (remaining <= 0) throw new PdfTimeoutError(PDF_PARSE_TIMEOUT_MS);
    await promiseWithTimeout((async () => {
      const limit = Math.min(numPages, PDF_MAX_PAGES);
      for (let p = 1; p <= limit; p++) {
        const page = await doc.getPage(p);
        try {
          const content = await page.getTextContent();
          const pageText = itemsToLines(content.items as TextItem[]);
          lines.push(pageText);
          pageTexts.push(pageText);
          if (!pageText.trim()) pagesWithoutText.push(p);
        } finally {
          page.cleanup();
        }
      }
    })(), remaining, () => new PdfTimeoutError(PDF_PARSE_TIMEOUT_MS));
  } catch (e) {
    await close();
    const timedOut = e instanceof PdfTimeoutError || (e as any)?.name === "PdfTimeoutError";
    return {
      text: null,
      inspection: {
        ...inspection,
        pagesWithoutText,
        status: timedOut ? "timeout" : "corrupt",
        error: String((e as Error)?.message || e),
      },
      pageTexts,
    };
  }
  await close();
  inspection.pagesWithoutText = pagesWithoutText;
  return { text: lines.join("\n"), inspection, pageTexts };
}

/** Legacy signature kept for callers that only want the text. */
export async function pdfExtractText(buf: Buffer): Promise<string | null> {
  const r = await pdfRead(buf);
  return r.text;
}

/** Reassemble text items into visual lines (grouped by y-coordinate). */
function itemsToLines(items: TextItem[]): string {
  const rows = new Map<number, Array<{ x: number; str: string }>>();
  for (const it of items) {
    if (!it.str) continue;
    const y = Math.round(it.transform[5]);
    const x = it.transform[4];
    if (!rows.has(y)) rows.set(y, []);
    rows.get(y)!.push({ x, str: it.str });
  }
  return [...rows.entries()]
    .sort((a, b) => b[0] - a[0]) // top of page first
    .map(([, cells]) => cells.sort((a, b) => a.x - b.x).map((c) => c.str).join(" "))
    .join("\n");
}
