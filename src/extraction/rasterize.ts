/**
 * Full-page rasterisation (round 19).
 *
 * Scanned PDFs are images wrapped in a PDF shell. When the embedded-image
 * tier can't pull a usable XObject out (phone "Scan" apps, 16-bit scans,
 * JPX/CCITT/JBIG2 filters), we RENDER each page ourselves with pdf.js and
 * hand the rendered PNGs to Tesseract — no external tools needed.
 *
 * Rendering engine: pdfjs-dist (already a dependency) + @napi-rs/canvas.
 * Sharp/libvips has no PDF loader and Ghostscript is not available on this box,
 * so this is the local path.
 *
 * Hard limits protect the worker from pathological files: a page cap, a
 * per-page pixel cap, and an overall time budget.
 */
import type { Canvas, SKRSContext2D } from "@napi-rs/canvas";
import { envInt, envNum } from "../util/envnum";
import { log, logField } from "../util/log";

import { openPdfDocument, PDF_PARSE_TIMEOUT_MS, PdfTimeoutError, promiseWithTimeout } from "./pdfOptions";

// pdf.js's legacy Node build installs @napi-rs/canvas's native DOMMatrix and
// Path2D polyfills when it loads. Do not shadow them with a partial substitute:
// the canvas factory below deliberately uses that same implementation.

export interface RasterPage {
  pageNumber: number;
  /** PNG bytes of the rendered page. */
  buffer: Buffer;
  width: number;
  height: number;
}

export interface RasterReport {
  /** Pages actually rendered and handed to the callback. */
  rendered: number;
  /** Pages dropped because they exceed the pixel cap even at minimum scale. */
  skipped: number;
  /** Pages beyond the per-document page cap (never attempted). */
  overCap: number;
  /** True when the time budget ended the run early. */
  timedOut: boolean;
}

export interface RasterOptions {
  /** Pages beyond this are dropped (the text tier still read them if any). */
  maxPages?: number;
  /** Render scale; 1.0 ≈ 72 dpi. 2.2 ≈ 160 dpi — good OCR, sane size. */
  scale?: number;
  /** Refuse to render pages larger than this (width × height after scale). */
  maxPixelsPerPage?: number;
  /** Overall render time budget in ms. */
  timeoutMs?: number;
  /**
   * Render ONLY these 1-based pages (mixed text/scanned PDFs: the text
   * layer already covered the rest). Out-of-range pages are ignored;
   * `maxPages` still caps how many of them are attempted.
   */
  onlyPages?: number[];
}

/** Small-format pages (receipts, cards) render tiny at the default scale and
 *  OCR badly. When the caller did not pick a scale explicitly, upscale such
 *  pages toward this smaller-dimension floor — still inside the per-page
 *  pixel cap, so worst-case memory is unchanged. Standard A4 at the default
 *  scale already clears the floor and is left untouched. */
export const RASTER_MIN_DIM_PX = 1200;
export const RASTER_MAX_UPSCALE = 4;

export const MAX_IMAGE_INPUT_PIXELS = 16_000_000;

export const RASTER_DEFAULTS: Required<Omit<RasterOptions, "onlyPages">> = {
  maxPages: envInt(process.env.RASTER_MAX_PAGES, 10),
  scale: envNum(process.env.RASTER_SCALE, 2.2),
  maxPixelsPerPage: envInt(process.env.RASTER_MAX_PIXELS, 4000 * 4000),
  timeoutMs: envInt(process.env.RASTER_TIMEOUT_MS, 120_000),
};

/**
 * Render up to `maxPages` pages of a PDF and hand each PNG to `onPage`
 * IMMEDIATELY — the caller OCRs it and drops the buffer, so memory holds
 * one page at a time instead of the whole rendered document. Throws when
 * the file can't be opened (the caller's status check explains why).
 */
export async function rasterizePdf(
  buf: Buffer,
  opts: RasterOptions = {},
  onPage?: (page: RasterPage) => Promise<void> | void
): Promise<RasterReport> {
  // Canvas is only needed for the full-page PDF fallback. Keep it lazy so
  // native-text PDFs and image OCR do not load the renderer unnecessarily.
  // pdf.js also uses @napi-rs/canvas for its DOMMatrix/Path2D polyfills; using
  // one implementation here keeps the factory context and native paths aligned.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { createCanvas } = require("@napi-rs/canvas");
  const o = { ...RASTER_DEFAULTS, ...opts };
  const started = Date.now();
  const report: RasterReport = { rendered: 0, skipped: 0, overCap: 0, timedOut: false };

  const canvasFactory = {
    create(width: number, height: number): { canvas: Canvas; context: SKRSContext2D } {
      const canvas = createCanvas(width, height);
      return { canvas, context: canvas.getContext("2d") };
    },
    reset(c: { canvas: Canvas; context: SKRSContext2D }, width: number, height: number): void {
      c.canvas.width = width;
      c.canvas.height = height;
    },
    destroy(c: { canvas: Canvas; context: SKRSContext2D }): void {
      c.canvas.width = 0;
      c.canvas.height = 0;
    },
  };

  // Hardened options + the parse budget live in pdfOptions; the canvas factory
  // is the only render-specific extra.
  const openBudget = Math.min(PDF_PARSE_TIMEOUT_MS, Math.max(1, o.timeoutMs - (Date.now() - started)));
  const { doc, close } = await openPdfDocument(new Uint8Array(buf), "render", { canvasFactory }, openBudget);

  try {
    const candidates = o.onlyPages
      ? [...new Set(o.onlyPages)].filter((p) => p >= 1 && p <= doc.numPages).sort((a, b) => a - b)
      : Array.from({ length: doc.numPages }, (_, i) => i + 1);
    const attempted = candidates.slice(0, o.maxPages);
    report.overCap += candidates.length - attempted.length;
    for (const p of attempted) {
      const remaining = o.timeoutMs - (Date.now() - started);
      if (remaining <= 0) {
        report.timedOut = true;
        log(`rasterize: time budget reached after ${report.rendered} page(s)`, "warn");
        break;
      }
      try {
        await promiseWithTimeout((async () => {
          const page = await doc.getPage(p);
          try {
            // Explicit page rotation: pdf.js defaults to `page.rotate`
            // today, but correct sideways-scan rendering must not depend on
            // a library default surviving an upgrade.
            let viewport = page.getViewport({ scale: o.scale, rotation: page.rotate });
            // Guard against absurd page sizes (a hostile PDF can claim 100000×…).
            while (viewport.width * viewport.height > o.maxPixelsPerPage && viewport.scale > 0.5) {
              viewport = page.getViewport({ scale: viewport.scale * 0.8, rotation: page.rotate });
            }
            if (viewport.width * viewport.height > o.maxPixelsPerPage) {
              report.skipped++;
              log(`rasterize: page ${p} skipped — still ${Math.round(viewport.width * viewport.height / 1e6)}MP at minimum scale`, "warn");
              return;
            }
            // Small-format pages: upscale toward the OCR-friendly minimum
            // dimension, bounded by the same pixel cap and scale ceiling.
            // Only when the caller left the scale to defaults — an explicit
            // scale (e.g. Cloud Vision's) is honoured exactly.
            if (opts.scale === undefined) {
              while (
                Math.min(viewport.width, viewport.height) < RASTER_MIN_DIM_PX
                && viewport.scale < RASTER_MAX_UPSCALE
              ) {
                const next = page.getViewport({
                  scale: Math.min(RASTER_MAX_UPSCALE, viewport.scale * 1.25),
                  rotation: page.rotate,
                });
                if (next.width * next.height > o.maxPixelsPerPage) break;
                viewport = next;
              }
            }

            const { canvas, context } = canvasFactory.create(
              Math.floor(viewport.width),
              Math.floor(viewport.height)
            );
            context.fillStyle = "white";
            context.fillRect(0, 0, canvas.width, canvas.height);

            await page.render({ canvasContext: context as any, viewport, canvasFactory } as any).promise;
            const raster: RasterPage = {
              pageNumber: p,
              buffer: canvas.toBuffer("image/png"),
              width: canvas.width,
              height: canvas.height,
            };
            report.rendered++;
            if (onPage) await onPage(raster);
          } finally {
            page.cleanup();
          }
        })(), remaining, () => new PdfTimeoutError(o.timeoutMs));
      } catch (e) {
        if (!(e instanceof PdfTimeoutError) && (e as any)?.name !== "PdfTimeoutError") throw e;
        report.timedOut = true;
        log(`rasterize: time budget reached after ${report.rendered} page(s)`, "warn");
        break;
      }
    }
  } finally {
    await close();
  }
  return report;
}

/**
 * Pre-flight an image attachment before OCR: normalise to PNG and apply
 * EXIF rotation (phone photos routinely carry sideways ID shots). A hard
 * pixel cap is applied before OCR; null means the bytes could not be safely
 * normalised and must not be sent to the OCR engine as a raw fallback.
 */
export async function preprocessImage(buf: Buffer): Promise<Buffer | null> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const sharp = require("sharp");
    return await sharp(buf, { animated: false, limitInputPixels: MAX_IMAGE_INPUT_PIXELS })
      .rotate() // auto-rotate by EXIF orientation
      // Phone cameras often produce a very large, slightly blurred image.
      // Put it in a predictable OCR range, then improve local contrast and
      // edges without destroying colour information used by some IDs.
      .resize({ width: 2400, height: 3200, fit: "inside", withoutEnlargement: false })
      .normalize()
      .sharpen({ sigma: 1 })
      .png()
      .toBuffer();
  } catch (e) {
    // Do not bypass the pixel/decoder checks with raw bytes. The caller skips
    // local OCR and takes its normal human-review or vision fallback path.
    log(`preprocessImage: sharp failed (${logField((e as Error).message)}); skipping local OCR`);
    return null;
  }
}
