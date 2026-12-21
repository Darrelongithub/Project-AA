/**
 * Best-effort extraction of embedded images from a PDF byte stream.
 *
 * Scanned PDFs are usually just big images wrapped in a PDF shell. To hand
 * them to Tesseract we pull the image XObjects out directly:
 *   - /DCTDecode  → the stream is a JPEG; use it as-is
 *   - /FlateDecode→ zlib-inflate, undo PNG predictors if present, re-encode
 *     as PNG
 * Anything exotic (JPXDecode, CCITT, JBIG2…) is skipped by this fast path;
 * the caller next tries full-page pdf.js rasterisation before any vision fallback.
 */
import * as zlib from "zlib";
import { encodePNG, unfilterPNG } from "./png";

export interface ExtractedImage {
  buffer: Buffer;
  kind: "jpeg" | "png";
  width: number;
  height: number;
}

/** Bound decoded image memory, independent of the compressed PDF size. */
export const MAX_EMBEDDED_IMAGE_PIXELS = 16_000_000;
export const MAX_EMBEDDED_PDF_IMAGES = 3;

/**
 * Object numbers referenced as `/SMask` — alpha masks, not page content.
 * Scanned/photo PDFs routinely carry one SMask per image (e.g. every
 * pdfkit-embedded PNG with transparency). Feeding a blank alpha mask to
 * OCR as if it were a page would poison coverage accounting ("page
 * unread") and waste a capped extraction slot, so masks are never counted
 * or extracted as images.
 */
function smaskObjectRefs(s: string): Set<number> {
  const refs = new Set<number>();
  for (const m of s.matchAll(/\/SMask\s+(\d+)\s+\d+\s+R/g)) refs.add(parseInt(m[1], 10));
  return refs;
}

/** Detect content image XObjects (SMasks excluded) even when their codec or dimensions are unsupported. */
export function countPdfImageXObjects(pdfBuf: Buffer): number {
  const s = pdfBuf.toString("latin1");
  const total = [...s.matchAll(/\/Subtype\s*\/Image\b/g)].length;
  return Math.max(0, total - smaskObjectRefs(s).size);
}

export function pdfContainsImageXObjects(pdfBuf: Buffer): boolean {
  return countPdfImageXObjects(pdfBuf) > 0;
}

function num(dict: string, re: RegExp): number | undefined {
  const m = dict.match(re);
  return m ? parseInt(m[1], 10) : undefined;
}

export function extractPdfImages(pdfBuf: Buffer, maxImages = MAX_EMBEDDED_PDF_IMAGES): ExtractedImage[] {
  const s = pdfBuf.toString("latin1");
  const out: ExtractedImage[] = [];
  const smasks = smaskObjectRefs(s);
  const re = /\/Subtype\s*\/Image/g;
  let m: RegExpExecArray | null;

  while ((m = re.exec(s)) !== null && out.length < maxImages) {
    const objStart = s.lastIndexOf(" obj", m.index);
    if (objStart < 0) continue;
    // Skip alpha masks (see smaskObjectRefs): they are not page content.
    // objStart sits on the space before "obj", so the header reads "<num> <gen>".
    const numMatch = s.slice(0, objStart).match(/(\d+)\s+\d+\s*$/);
    if (numMatch && smasks.has(parseInt(numMatch[1], 10))) continue;
    const dictStart = s.indexOf("<<", objStart);
    const streamStart = s.indexOf("stream", m.index);
    const endobj = s.indexOf("endobj", m.index);
    if (dictStart < 0 || streamStart < 0) continue;
    if (endobj > 0 && dictStart > endobj) continue;

    const dict = s.slice(dictStart, streamStart);
    const width = num(dict, /\/Width\s+(\d+)/);
    const height = num(dict, /\/Height\s+(\d+)/);
    if (!width || !height || width > 10000 || height > 10000 || width * height > MAX_EMBEDDED_IMAGE_PIXELS) continue;
    // The unfilter/re-encode path below assumes 8 bits per component. Skip
    // 16-bit data here so it falls through to page rasterisation instead of
    // decoding into garbage pixels and feeding misleading OCR text.
    const bpc = num(dict, /\/BitsPerComponent\s+(\d+)/) ?? 8;
    if (bpc !== 8) continue;

    let dataStart = streamStart + "stream".length;
    if (s[dataStart] === "\r") dataStart++;
    if (s[dataStart] === "\n") dataStart++;
    const endstream = s.indexOf("endstream", dataStart);
    if (endstream < 0) continue;
    let dataEnd = endstream;
    while (dataEnd > dataStart && (s[dataEnd - 1] === "\n" || s[dataEnd - 1] === "\r")) dataEnd--;
    const raw = Buffer.from(pdfBuf.subarray(dataStart, dataEnd));

    if (/\/DCTDecode/.test(dict)) {
      out.push({ buffer: raw, kind: "jpeg", width, height });
      continue;
    }

    if (/\/FlateDecode/.test(dict)) {
      const colors = /\/DeviceRGB/.test(dict) ? 3 : 1;
      const predictor = num(dict, /\/Predictor\s+(\d+)/) ?? 0;
      const expected = width * height * colors;
      // PNG-predictor rows carry one filter byte each. Set zlib's output cap
      // before inflating so a tiny stream cannot expand without bound.
      const maxInflatedBytes = expected + (predictor >= 10 ? height : 0);
      let inflated: Buffer;
      try {
        inflated = zlib.inflateSync(raw, { maxOutputLength: maxInflatedBytes });
      } catch {
        continue;
      }
      let pixels: Buffer;
      if (predictor >= 10) {
        try {
          pixels = unfilterPNG(inflated, width, height, colors);
        } catch {
          continue;
        }
      } else if (inflated.length >= expected) {
        pixels = Buffer.from(inflated.subarray(0, expected));
      } else {
        continue;
      }
      out.push({
        buffer: encodePNG(width, height, colors as 1 | 3, pixels),
        kind: "png",
        width,
        height,
      });
      continue;
    }
    // Unsupported codec → skip; the Gemini tier will handle the document.
  }
  return out;
}
