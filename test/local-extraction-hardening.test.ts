/**
 * Local extraction hardening — synthetic evidence only, no live calls.
 *
 * Covers the evidence-backed gaps found in the local PDF-text/Tesseract
 * pipeline (Cloud Vision and generative fallbacks stay dormant/disabled):
 *  - mixed text/scanned PDFs: per-page text-layer coverage, page-selective
 *    OCR merge for textless pages, and honest "page not read" vs "field
 *    missing" signalling when OCR cannot cover a page;
 *  - embedded-image tier: bounded preprocessing (EXIF rotation) before OCR
 *    and coverage honesty when preparation/OCR yields nothing for a page;
 *  - raster tier: rendered-but-empty pages are reported, not silently
 *    treated as complete;
 *  - bounds: page-selective rendering, small-page upscale inside the pixel
 *    cap, and OCR serialisation on the single shared worker (one job at a
 *    time; a timeout kill affects only the active job).
 */
import * as fs from "node:fs";
import PDFDocument from "pdfkit";
import sharp from "sharp";
import { afterAll, describe, expect, it, vi } from "vitest";
import { extractAttachment } from "../src/extraction/extract";
import { ocrImage, shutdownOcr } from "../src/extraction/ocr";
import { extractPdfImages } from "../src/extraction/pdfImages";
import { pdfRead } from "../src/extraction/pdfText";
import { preprocessImage, rasterizePdf } from "../src/extraction/rasterize";
import { renderTextImage } from "../src/extraction/png";
import { makeTextPdf } from "../src/simulation/pdfFactory";
import type { Attachment } from "../src/types";

const mockState = vi.hoisted(() => ({ inflight: 0, max: 0, workers: 0, terminates: 0 }));

const TEXT_PAGE_1 = [
  "SERVICE REQUEST FORM",
  "NAME: ALICE EXAMPLE",
  "CONSENT: YES",
  "REFERENCE: NATIVE-11111",
  "PLEASE PROCESS THIS APPLICATION WITH CARE",
];
const TEXT_PAGE_3 = [
  "SUPPLEMENTARY NOTES FROM THE APPLICANT",
  "ADDRESS: 1 EXAMPLE STREET",
  "TELEPHONE: 0700000000",
  "PLEASE CONTACT THE APPLICANT ABOUT THIS REQUEST",
];
const SCANNED_PAGE_LINES = [
  "SCANNED SUPPLEMENT PAGE",
  "ID NUMBER: 12345678",
  "DATE OF BIRTH: 1 JANUARY 1990",
  "REFERENCE: SCANNED-22222",
];
const GOOD_OCR_TEXT = [
  "SERVICE REQUEST FORM",
  "NAME: ALICE EXAMPLE",
  "CONSENT: YES",
  "REFERENCE: EMB-11111",
  "PLEASE PROCESS THIS APPLICATION",
].join("\n");

function pdfFrom(build: (doc: PDFKit.PDFDocument) => void, size: [number, number] = [595, 842]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: size as never, margin: 45, compress: false });
    const chunks: Buffer[] = [];
    doc.on("data", (c: Buffer) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
    build(doc);
    doc.end();
  });
}

/** Page 1 text layer, page 2 scanned image only, page 3 text layer. */
async function makeMixedPagesPdf(): Promise<Buffer> {
  const { png } = await renderTextImage(SCANNED_PAGE_LINES, { scale: 4, padding: 48 });
  return pdfFrom((doc) => {
    doc.font("Helvetica").fontSize(14).text(TEXT_PAGE_1.join("\n"), 45, 45, { width: 505 });
    doc.addPage();
    doc.image(png, 45, 45, { width: 505 });
    doc.addPage();
    doc.font("Helvetica").fontSize(14).text(TEXT_PAGE_3.join("\n"), 45, 45, { width: 505 });
  });
}

async function makeTwoPageScannedPdf(): Promise<Buffer> {
  const pages = await Promise.all([0, 1].map((i) =>
    renderTextImage([`SCANNED PAGE ${i + 1}`, `REFERENCE: TWO-${i + 1}`], { scale: 4, padding: 48 })));
  return pdfFrom((doc) => {
    pages.forEach((page, index) => {
      if (index > 0) doc.addPage();
      doc.image(page.png, 45, 45, { width: 505 });
    });
  });
}

/** Minimal hand-built PDF whose single image XObject is a DCTDecode stream
 *  carrying EXIF orientation (pdfkit strips EXIF when embedding, so the
 *  fixture is assembled byte-by-byte with a correct xref). The JPEG pixels
 *  are rotated 90° CW; EXIF orientation 8 says "rotate 90° CCW to display"
 *  — exactly a sideways phone-scan photo wrapped in a PDF. */
async function makeRotatedEmbeddedJpegPdf(): Promise<Buffer> {
  const { png } = await renderTextImage(
    ["ROTATED EMBEDDED PROOF", "NAME: ROTATED PERSON", "REFERENCE: ROT-90090"],
    { scale: 4, padding: 48 },
  );
  const jpeg = await sharp(png).rotate(90).jpeg({ quality: 92 }).withMetadata({ orientation: 8 }).toBuffer();
  const meta = await sharp(jpeg).metadata();
  expect(meta.orientation).toBe(8); // fixture sanity: EXIF present on the raw JPEG
  const content = Buffer.from("q 505 0 0 505 45 45 cm /Im1 Do Q", "latin1");
  const objects: Buffer[] = [
    Buffer.from("<< /Type /Catalog /Pages 2 0 R >>", "latin1"),
    Buffer.from("<< /Type /Pages /Kids [3 0 R] /Count 1 >>", "latin1"),
    Buffer.from("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /XObject << /Im1 5 0 R >> >> >>", "latin1"),
    Buffer.concat([Buffer.from(`<< /Length ${content.length} >>\nstream\n`, "latin1"), content, Buffer.from("\nendstream", "latin1")]),
    Buffer.concat([
      Buffer.from(`<< /Type /XObject /Subtype /Image /Width ${meta.width} /Height ${meta.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>\nstream\n`, "latin1"),
      jpeg,
      Buffer.from("\nendstream", "latin1"),
    ]),
  ];
  const chunks: Buffer[] = [Buffer.from("%PDF-1.4\n", "latin1")];
  let offset = chunks[0].length;
  const offsets: number[] = [];
  objects.forEach((obj, i) => {
    offsets.push(offset);
    const head = Buffer.from(`${i + 1} 0 obj\n`, "latin1");
    const tail = Buffer.from("\nendobj\n", "latin1");
    chunks.push(head, obj, tail);
    offset += head.length + obj.length + tail.length;
  });
  const xrefAt = offset;
  const xrefLines = [`xref\n0 ${objects.length + 1}\n`, "0000000000 65535 f \n"];
  for (const o of offsets) xrefLines.push(`${String(o).padStart(10, "0")} 00000 n \n`);
  chunks.push(Buffer.from(xrefLines.join(""), "latin1"));
  chunks.push(Buffer.from(`trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`, "latin1"));
  return Buffer.concat(chunks);
}

const asPdf = (filename: string, content: Buffer): Attachment => ({ filename, mimeType: "application/pdf", content });

afterAll(async () => {
  await shutdownOcr();
});

describe("per-page text-layer coverage (pdfRead)", () => {
  it("reports exactly the textless pages of a mixed PDF", async () => {
    const mixed = await makeMixedPagesPdf();
    const read = await pdfRead(mixed);
    expect(read.inspection).toMatchObject({ status: "ok", numPages: 3, truncated: false });
    expect(read.inspection.pagesWithoutText).toEqual([2]);
    expect(read.pageTexts).toHaveLength(3);
    expect(read.pageTexts[0]).toContain("ALICE EXAMPLE");
    expect(read.pageTexts[1].trim()).toBe("");
    expect(read.pageTexts[2]).toContain("SUPPLEMENTARY NOTES");
  });

  it("reports no textless pages for a pure text PDF", async () => {
    const read = await pdfRead(await makeTextPdf(TEXT_PAGE_1));
    expect(read.inspection.pagesWithoutText).toEqual([]);
  });
});

describe("mixed text/scanned PDFs", () => {
  it("OCRs only the textless page and merges in page order (still partial, never auto-pass)", async () => {
    const mixed = await makeMixedPagesPdf();
    let seenBuf: Buffer | null = null;
    const ocr = vi.fn(async (buf: Buffer) => {
      seenBuf = buf;
      return "OCR MERGED SUPPLEMENT\nREFERENCE: OCR-77777\nPLEASE NOTE THIS OCR PAGE CONTENT";
    });
    const result = await extractAttachment(asPdf("mixed.pdf", mixed), { ocr });
    expect(ocr).toHaveBeenCalledTimes(1); // page-selective: only page 2 rendered
    const seen = seenBuf!;
    expect([seen[0], seen[1], seen[2], seen[3]]).toEqual([0x89, 0x50, 0x4e, 0x47]); // PNG render
    expect(result.method).toBe("pdf_raster");
    expect(result.text).toContain("ALICE EXAMPLE"); // native page 1
    expect(result.text).toContain("OCR-77777"); // OCR page 2, in place
    expect(result.text).toContain("SUPPLEMENTARY NOTES"); // native page 3
    expect(result.partial_read).toBe(true);
    expect(result.confidence_score ?? 100).toBeLessThan(75);
    expect(result.failure_reason).toMatch(/page\(s\) 2 had no text layer and were read by OCR/i);
    expect(result.provenance).toMatchObject({ sourceKind: "page_raster_ocr", pageCount: 3, pagesProcessed: 3, aiUsed: false });
  });

  it("real OCR reads the scanned page's critical fields into the merged document", async () => {
    const mixed = await makeMixedPagesPdf();
    const result = await extractAttachment(asPdf("mixed.pdf", mixed), { ocr: ocrImage });
    expect(result.method).toBe("pdf_raster");
    expect(result.partial_read).toBe(true);
    expect(result.fields.name).toBe("ALICE EXAMPLE");
    expect(result.fields.idNumber).toBe("12345678");
    expect(result.fields.dateOfBirth).toBeTruthy();
  });

  it("without OCR, textless pages stay explicitly unread (not silently missing fields)", async () => {
    const mixed = await makeMixedPagesPdf();
    const result = await extractAttachment(asPdf("mixed.pdf", mixed), {});
    expect(result.method).toBe("pdf_text");
    expect(result.text).toContain("ALICE EXAMPLE");
    expect(result.text).not.toContain("SCANNED SUPPLEMENT");
    expect(result.partial_read).toBe(true);
    expect(result.confidence_score ?? 100).toBeLessThan(75);
    expect(result.failure_reason).toMatch(/page\(s\) 2 had no text layer and could not be read automatically/i);
    expect(result.provenance).toMatchObject({ pageCount: 3, pagesProcessed: 2 });
  });
});

describe("embedded-image tier (rotation + coverage honesty)", () => {
  it("EXIF-rotated embedded JPEG is normalised before OCR and read", async () => {
    const pdf = await makeRotatedEmbeddedJpegPdf();
    const images = extractPdfImages(pdf);
    expect(images).toHaveLength(1);
    expect(images[0].kind).toBe("jpeg");
    const rawMeta = await sharp(images[0].buffer).metadata();
    expect(rawMeta.width!).toBeLessThan(rawMeta.height!); // pixels sideways
    const prepared = await preprocessImage(images[0].buffer);
    expect(prepared).not.toBeNull();
    const prepMeta = await sharp(prepared!).metadata();
    expect(prepMeta.width!).toBeGreaterThan(prepMeta.height!); // upright after EXIF rotation

    const result = await extractAttachment(asPdf("rotated.pdf", pdf), { ocr: ocrImage });
    expect(result.method).toBe("ocr");
    expect(result.text).toContain("ROTATED EMBEDDED PROOF");
  });

  it("an embedded page yielding no OCR text makes coverage incomplete (partial + unread note)", async () => {
    const pdf = await makeTwoPageScannedPdf();
    let calls = 0;
    const ocr = vi.fn(async () => {
      calls += 1;
      return calls === 1 ? GOOD_OCR_TEXT : "";
    });
    const result = await extractAttachment(asPdf("two.pdf", pdf), { ocr });
    expect(result.method).toBe("ocr");
    expect(result.partial_read).toBe(true);
    expect(result.confidence_score ?? 100).toBeLessThan(75);
    expect(result.failure_reason).toMatch(/unread/i);
  });
});

describe("raster tier coverage honesty", () => {
  it("rendered pages that produce no text are reported as partial, not complete", async () => {
    const pdf = await makeTwoPageScannedPdf();
    // Tier 2 consumes one OCR call per embedded image it attempts (≤3);
    // count them with the production extractor so sequencing is stable.
    const tier2Calls = Math.min(extractPdfImages(pdf, 4).length, 3);
    let calls = 0;
    const ocr = vi.fn(async () => {
      calls += 1;
      // Tier 2 (embedded): nothing. Tier 2½ (raster): page 1 good, page 2 empty.
      return calls === tier2Calls + 1 ? GOOD_OCR_TEXT : "";
    });
    const result = await extractAttachment(asPdf("two.pdf", pdf), { ocr });
    expect(result.method).toBe("pdf_raster");
    expect(result.partial_read).toBe(true);
    expect(result.failure_reason).toMatch(/produced no readable text/i);
  });
});

describe("raster bounds and render quality", () => {
  it("onlyPages renders exactly the requested in-range pages", async () => {
    const mixed = await makeMixedPagesPdf();
    const seen: number[] = [];
    const report = await rasterizePdf(mixed, { onlyPages: [2, 99] }, async (pg) => {
      seen.push(pg.pageNumber);
    });
    expect(seen).toEqual([2]);
    expect(report).toMatchObject({ rendered: 1, skipped: 0, overCap: 0, timedOut: false });
  });

  it("small-format pages are upscaled toward the OCR floor within the pixel cap; A4 is left at default scale", async () => {
    const small = await pdfFrom((doc) => {
      doc.font("Helvetica").fontSize(12).text("SMALL RECEIPT\nTOTAL: 100", 20, 20);
    }, [300, 420]);
    const smallPages: Array<{ width: number; height: number }> = [];
    await rasterizePdf(small, {}, async (pg) => { smallPages.push(pg); });
    expect(smallPages).toHaveLength(1);
    expect(Math.min(smallPages[0].width, smallPages[0].height)).toBeGreaterThanOrEqual(1200);
    expect(smallPages[0].width * smallPages[0].height).toBeLessThanOrEqual(4000 * 4000);

    const a4Pages: Array<{ width: number; height: number }> = [];
    await rasterizePdf(await makeTextPdf(["A4 PAGE"]), {}, async (pg) => { a4Pages.push(pg); });
    expect(a4Pages).toHaveLength(1);
    // A4 at default scale 2.2 ≈ 1310px wide: already above the floor, no gratuitous upscale.
    expect(a4Pages[0].width).toBeGreaterThanOrEqual(1200);
    expect(a4Pages[0].width).toBeLessThan(1600);
  });
});

describe("OCR serialisation on the single shared worker", () => {
  it("runs one job at a time; a timeout kills only the active job and queued jobs proceed", async () => {
    const sleep = (ms: number) => new Promise<void>((resolve) => {
      const t = setTimeout(resolve, ms);
      (t as unknown as { unref?: () => void }).unref?.();
    });
    vi.resetModules();
    mockState.inflight = 0; mockState.max = 0; mockState.workers = 0; mockState.terminates = 0;
    vi.doMock("tesseract.js", () => ({
      createWorker: async () => {
        mockState.workers += 1;
        // Model real terminate semantics: the worker dies, its in-flight
        // recognition dies with it (counted exactly once, synchronously).
        let dead = false;
        let active = false;
        return {
          recognize: async (file: string) => {
            active = true;
            mockState.inflight += 1;
            mockState.max = Math.max(mockState.max, mockState.inflight);
            try {
              const tag = fs.readFileSync(file, "utf8");
              const budget = tag.includes("hang") ? 5_000 : 30;
              const started = Date.now();
              while (Date.now() - started < budget) {
                await sleep(10);
                if (dead) throw new Error("worker terminated");
              }
              return { data: { text: `text:${tag}` } };
            } finally {
              if (active) {
                active = false;
                mockState.inflight -= 1;
              }
            }
          },
          terminate: async () => {
            mockState.terminates += 1;
            dead = true;
            if (active) {
              active = false;
              mockState.inflight -= 1;
            }
          },
        };
      },
    }));
    process.env.OCR_TIMEOUT_MS = "150";
    try {
      const ocr = await import("../src/extraction/ocr");
      const [a, b, c] = await Promise.all([
        ocr.ocrImage(Buffer.from("hang"), "png"),
        ocr.ocrImage(Buffer.from("bravo"), "png"),
        ocr.ocrImage(Buffer.from("charlie"), "png"),
      ]);
      expect(a).toBeNull(); // active job timed out and was killed
      expect(b).toContain("bravo"); // queued jobs then ran on a fresh worker
      expect(c).toContain("charlie");
      expect(mockState.max).toBe(1); // never more than one in-flight recognition
      expect(mockState.terminates).toBe(1);
      expect(mockState.workers).toBe(2);
      await ocr.shutdownOcr();
    } finally {
      delete process.env.OCR_TIMEOUT_MS;
      vi.doUnmock("tesseract.js");
      vi.resetModules();
    }
  });
});
