/** Application-path regression coverage for PDF extraction and full-page raster OCR. */
import * as fs from "node:fs";
import * as path from "node:path";
import PDFDocument from "pdfkit";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { extractAttachment } from "../src/extraction/extract";
import { ocrImage, shutdownOcr } from "../src/extraction/ocr";
import { extractPdfImages } from "../src/extraction/pdfImages";
import { pdfRead } from "../src/extraction/pdfText";
import { rasterizePdf } from "../src/extraction/rasterize";
import { renderTextImage } from "../src/extraction/png";
import { makeScannedPdf, makeTextPdf } from "../src/simulation/pdfFactory";
import type { Attachment } from "../src/types";

const FIXTURE_LINES = [
  "SYNTHETIC HOSTING PROOF",
  "APPLICATION REQUEST FORM",
  "Name: Example Person",
  "Reference: HOST-12345",
  "Please process this synthetic document for a local hosting test.",
];

const NATIVE_LINES = [
  "SERVICE REQUEST FORM",
  "NAME: ALEX MORGAN",
  "CONSENT: YES",
  "REFERENCE: NATIVE-43210",
];

interface FontPath {
  commands: unknown[];
  toSVG(): string;
}

interface FontGlyph {
  path: FontPath;
}

interface FontPosition {
  xOffset: number;
  yOffset: number;
  xAdvance: number;
}

interface FontRun {
  glyphs: FontGlyph[];
  positions: FontPosition[];
}

interface OutlineFont {
  unitsPerEm: number;
  layout(text: string): FontRun;
}

function vectorFontPath(): string {
  const candidates = [
    process.env.PROOF_FONT,
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    "/usr/share/fonts/truetype/liberation2/LiberationSans-Regular.ttf",
    "/Library/Fonts/Arial.ttf",
    "C:\\Windows\\Fonts\\arial.ttf",
  ];
  const fontPath = candidates.find((candidate): candidate is string => Boolean(candidate && fs.existsSync(candidate)));
  if (!fontPath) {
    throw new Error("The vector-only PDF fixture needs a local TrueType font; set PROOF_FONT or install DejaVu Sans.");
  }
  return path.resolve(fontPath);
}

function pdfFrom(build: (doc: PDFKit.PDFDocument) => void): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: "A4",
      margin: 45,
      compress: false,
      info: { CreationDate: new Date("2026-01-01T00:00:00.000Z") },
    });
    const chunks: Buffer[] = [];
    doc.on("data", (chunk: Buffer) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
    build(doc);
    doc.end();
  });
}

/**
 * Build text-shaped contours, not a PDF text object or embedded bitmap. This
 * exercises PDF.js's vector/path rendering route with a deterministic fixture.
 */
function makeVectorOnlyPdf(lines: string[]): Promise<Buffer> {
  const fontkit = require("fontkit") as { openSync: (fontPath: string) => OutlineFont };
  const font = fontkit.openSync(vectorFontPath());
  return pdfFrom((doc) => {
    const size = 25;
    for (const [lineIndex, line] of lines.entries()) {
      const run = font.layout(line);
      let x = 45;
      const baseline = 70 + lineIndex * 48;
      for (const [glyphIndex, glyph] of run.glyphs.entries()) {
        const position = run.positions[glyphIndex];
        if (glyph.path.commands.length > 0) {
          doc.save();
          doc.translate(
            x + (position.xOffset * size) / font.unitsPerEm,
            baseline - (position.yOffset * size) / font.unitsPerEm
          );
          doc.scale(size / font.unitsPerEm, -size / font.unitsPerEm);
          doc.path(glyph.path.toSVG()).fill("black");
          doc.restore();
        }
        x += (position.xAdvance * size) / font.unitsPerEm;
      }
    }
  });
}

async function makeMixedPdf(): Promise<Buffer> {
  const { png } = await renderTextImage(["SCANNED SUPPLEMENT", "REFERENCE: MIXED-24680"]);
  return pdfFrom((doc) => {
    doc.font("Helvetica").fontSize(14).text(NATIVE_LINES.join("\n"), 45, 45, { width: 505 });
    doc.image(png, 45, 260, { width: 505 });
  });
}

async function makeFourPageScannedPdf(): Promise<Buffer> {
  const pages = await Promise.all(Array.from({ length: 4 }, (_, index) =>
    renderTextImage([`SCANNED PAGE ${index + 1}`, `REFERENCE: MULTI-${index + 1}`])
  ));
  return pdfFrom((doc) => {
    pages.forEach((page, index) => {
      if (index > 0) doc.addPage();
      doc.image(page.png, 45, 45, { width: 505 });
    });
  });
}

const asPdfAttachment = (filename: string, content: Buffer): Attachment => ({
  filename,
  mimeType: "application/pdf",
  content,
});

let nativePdf: Buffer;
let scannedPdf: Buffer;
let vectorPdf: Buffer;
let mixedPdf: Buffer;
let blankPdf: Buffer;

beforeAll(async () => {
  nativePdf = await makeTextPdf(NATIVE_LINES);
  scannedPdf = await makeScannedPdf(FIXTURE_LINES);
  vectorPdf = await makeVectorOnlyPdf(FIXTURE_LINES);
  mixedPdf = await makeMixedPdf();
  blankPdf = await pdfFrom(() => undefined);
});

afterAll(async () => {
  await shutdownOcr();
});

describe("PDF extraction and full-page raster fallback", () => {
  it("uses the native text tier for a text PDF", async () => {
    const result = await extractAttachment(asPdfAttachment("native.pdf", nativePdf), { ocr: ocrImage });

    expect(result.method).toBe("pdf_text");
    expect(result.text).toContain("SERVICE REQUEST FORM");
    expect(result.provenance).toMatchObject({
      sourceKind: "pdf_text",
      pageCount: 1,
      pagesProcessed: 1,
      aiUsed: false,
    });
  });

  it("uses embedded-image OCR for a scanned PDF", async () => {
    const read = await pdfRead(scannedPdf);
    const embeddedImages = extractPdfImages(scannedPdf);
    expect(read.inspection.status).toBe("ok");
    expect(read.text?.trim() ?? "").toBe("");
    expect(embeddedImages.length).toBeGreaterThan(0);

    const result = await extractAttachment(asPdfAttachment("scanned.pdf", scannedPdf), { ocr: ocrImage });

    expect(result.method).toBe("ocr");
    expect(result.text.toUpperCase()).toContain("SYNTHETIC");
    expect(result.provenance).toMatchObject({
      sourceKind: "embedded_ocr",
      pageCount: 1,
      pagesProcessed: 1,
      aiUsed: false,
    });
  });

  it("marks a scanned PDF partial when its embedded-image cap omits pages", async () => {
    const pdf = await makeFourPageScannedPdf();
    let calls = 0;
    const result = await extractAttachment(asPdfAttachment("four-page-scan.pdf", pdf), {
      ocr: async () => {
        calls++;
        return "REPUBLIC OF KENYA NATIONAL ID NAME: ALEX MORGAN ID NUMBER: 12345678 AUTHORITY: INTAKE OFFICE";
      },
      rasterize: false,
    });

    expect(calls).toBe(3); // capped image extraction plus one sentinel proves content was omitted
    expect(result.method).toBe("ocr");
    expect(result.partial_read).toBe(true);
    expect(result.confidence_score).toBeLessThan(75);
    expect(result.failure_reason).toMatch(/could not be mapped to every PDF page/i);
    expect(result.provenance?.pagesProcessed).toBeNull();
  });

  it("prefers valid native text in a mixed text-and-image PDF", async () => {
    const read = await pdfRead(mixedPdf);
    expect(read.inspection.status).toBe("ok");
    expect(read.text).toContain("SERVICE REQUEST FORM");
    expect(extractPdfImages(mixedPdf).length).toBeGreaterThan(0);

    const result = await extractAttachment(asPdfAttachment("mixed.pdf", mixedPdf), { ocr: ocrImage });

    expect(result.method).toBe("pdf_text");
    expect(result.text).toContain("SERVICE REQUEST FORM");
    expect(result.partial_read).toBe(true);
    expect(result.confidence_score).toBeLessThan(75);
    expect(result.failure_reason).toMatch(/embedded images/i);
    expect(result.provenance).toMatchObject({ sourceKind: "pdf_text", pageCount: 1, pagesProcessed: 1, aiUsed: false });
  });

  it("renders glyph-only vector paths and recovers their text through the application OCR tier", async () => {
    const read = await pdfRead(vectorPdf);
    expect(read.inspection.status).toBe("ok");
    expect(read.text?.trim() ?? "").toBe("");
    expect(extractPdfImages(vectorPdf)).toHaveLength(0);

    let rasterHasInk = false;
    let ocrText = "";
    const result = await extractAttachment(asPdfAttachment("vector-only.pdf", vectorPdf), {
      ocr: async (page, ext) => {
        const stats = await sharp(page).stats();
        rasterHasInk ||= stats.channels.slice(0, 3).some((channel) => channel.min < 245);
        ocrText = (await ocrImage(page, ext ?? "png")) ?? "";
        return ocrText;
      },
    });

    expect(rasterHasInk).toBe(true);
    expect(ocrText.toUpperCase()).toContain("SYNTHETIC");
    expect(ocrText.toUpperCase()).toContain("HOST-12345");
    expect(result.method).toBe("pdf_raster");
    expect(result.text.toUpperCase()).toContain("SYNTHETIC");
    expect(result.provenance).toMatchObject({
      sourceKind: "page_raster_ocr",
      pageCount: 1,
      pagesProcessed: 1,
      aiUsed: false,
    });

    const napiCanvas = require("@napi-rs/canvas") as typeof import("@napi-rs/canvas");
    const pdfjsGlobals = globalThis as typeof globalThis & { DOMMatrix?: unknown; Path2D?: unknown };
    expect(pdfjsGlobals.DOMMatrix).toBe(napiCanvas.DOMMatrix);
    expect(pdfjsGlobals.Path2D).toBe(napiCanvas.Path2D);
  });

  it("bounds a page callback that stalls after rendering", async () => {
    const report = await rasterizePdf(nativePdf, { maxPages: 1, timeoutMs: 3000 }, async () => {
      await new Promise<void>(() => { /* hostile OCR adapter never settles */ });
    });
    expect(report.rendered).toBe(1);
    expect(report.timedOut).toBe(true);
  });

  it("routes a blank render with no OCR evidence to manual review", async () => {
    let blankRenderSeen = false;
    const result = await extractAttachment(asPdfAttachment("blank.pdf", blankPdf), {
      ocr: async (page) => {
        const stats = await sharp(page).stats();
        blankRenderSeen = stats.channels.slice(0, 3).every((channel) => channel.min === 255 && channel.max === 255);
        return "";
      },
    });

    expect(blankRenderSeen).toBe(true);
    expect(result.method).toBe("none");
    expect(result.text).toBe("");
    expect(result.failure_reason).toMatch(/manual review/i);
    expect(result.confidence_score).toBeLessThan(75);
    expect(result.provenance).toMatchObject({ sourceKind: "none", pageCount: 1, pagesProcessed: 1, aiUsed: false });
  });
});
