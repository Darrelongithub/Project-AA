import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { countPdfImageXObjects, extractPdfImages, MAX_EMBEDDED_IMAGE_PIXELS, MAX_EMBEDDED_PDF_IMAGES } from "../src/extraction/pdfImages";

function imagePdf(options: {
  width: number;
  height: number;
  filter: "FlateDecode" | "DCTDecode";
  stream: Buffer;
}): Buffer {
  const header = Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Subtype /Image /Width ${options.width} /Height ${options.height} /BitsPerComponent 8 /ColorSpace /DeviceRGB /Filter /${options.filter} >>\nstream\n`);
  return Buffer.concat([header, options.stream, Buffer.from("\nendstream\nendobj\n")]);
}

describe("embedded PDF image resource bounds", () => {
  it("keeps a valid in-budget image extractable", () => {
    const pdf = imagePdf({ width: 4, height: 4, filter: "FlateDecode", stream: deflateSync(Buffer.alloc(4 * 4 * 3, 180)) });
    const images = extractPdfImages(pdf);
    expect(images).toHaveLength(1);
    expect(images[0]).toMatchObject({ width: 4, height: 4, kind: "png" });
  });

  it("rejects inflated streams that exceed the declared pixel payload", () => {
    const pdf = imagePdf({
      width: 4,
      height: 4,
      filter: "FlateDecode",
      stream: deflateSync(Buffer.alloc(1024 * 1024, 65)),
    });
    expect(extractPdfImages(pdf)).toEqual([]);
  });

  it("skips images above the decoded-pixel cap before inflation", () => {
    const pdf = imagePdf({
      width: 5000,
      height: 4000,
      filter: "FlateDecode",
      stream: deflateSync(Buffer.alloc(32, 65)),
    });
    expect(5000 * 4000).toBeGreaterThan(MAX_EMBEDDED_IMAGE_PIXELS);
    expect(extractPdfImages(pdf)).toEqual([]);
  });

  it("uses a small explicit image count cap for scanned PDFs", () => {
    expect(MAX_EMBEDDED_PDF_IMAGES).toBe(3);
    const objects: Buffer[] = [Buffer.from("%PDF-1.4\n")];
    for (let index = 1; index <= MAX_EMBEDDED_PDF_IMAGES + 1; index++) {
      objects.push(Buffer.from(`${index} 0 obj\n<< /Subtype /Image /Width 1 /Height 1 /BitsPerComponent 8 /Filter /DCTDecode >>\nstream\n`));
      objects.push(Buffer.from([0xff, 0xd8, index, 0xff, 0xd9]));
      objects.push(Buffer.from("\nendstream\nendobj\n"));
    }
    const pdf = Buffer.concat(objects);
    const images = extractPdfImages(pdf, MAX_EMBEDDED_PDF_IMAGES + 1);
    expect(images).toHaveLength(MAX_EMBEDDED_PDF_IMAGES + 1);
    expect(countPdfImageXObjects(pdf)).toBe(MAX_EMBEDDED_PDF_IMAGES + 1);
  });
});
