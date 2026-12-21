/** Runtime persistence for content-free, tenant-scoped extraction provenance. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { processEmail } from "../src/pipeline";
import { MockSender, MockVisionAdapter, type PipelineContext } from "../src/pipeline/adapters";
import { makeHeuristicWatcher } from "../src/watcher";
import { extractAttachment, EXTRACTION_CONFIG_VERSION } from "../src/extraction/extract";
import { makeScannedPdf, makeTextPdf } from "../src/simulation/pdfFactory";
import { renderTextImage } from "../src/extraction/png";
import type { Attachment, IncomingEmail } from "../src/types";
import { freshRepo } from "./helpers";
import type { Repo } from "../src/db/repo";

let repo: Repo;
let organizationId: number;
let ctx: PipelineContext;

beforeEach(() => {
  repo = freshRepo();
  organizationId = repo.onlyOrganizationId()!;
  ctx = { repo, adapters: { vision: new MockVisionAdapter(), watcher: makeHeuristicWatcher(), sender: new MockSender() } };
});

afterEach(() => repo.db.close());

describe("extraction provenance ledger", () => {
  it("persists method and page measurements for a pipeline extraction without persisting document content", async () => {
    const pdf = await makeTextPdf(["SERVICE REQUEST FORM", "NAME: ALEX MORGAN", "CONSENT: YES"]);
    const email: IncomingEmail = {
      id: "provenance-message-1",
      threadId: "provenance-thread-1",
      from: "alex@example.test",
      subject: "Service request",
      body: "Please process my service request. Consent: yes",
      receivedAt: new Date().toISOString(),
      organizationId,
      caseTypeCode: "SERVICE_REQUEST",
      attachments: [{ filename: "request.pdf", mimeType: "application/pdf", content: pdf }],
    };

    const result = await processEmail(email, ctx);
    expect(result.skipped).not.toBe(true);
    const rows = repo.db.prepare(`SELECT * FROM extraction_provenance WHERE organization_id=?`).all(organizationId) as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      organization_id: organizationId,
      source_email_id: email.id,
      attachment_index: 0,
      extraction_config_version: EXTRACTION_CONFIG_VERSION,
      extraction_method: "pdf_text",
      source_kind: "pdf_text",
      page_count: 1,
      pages_processed: 1,
      ai_used: 0,
      actor_kind: "system",
    });
    expect(rows[0].content_sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(rows[0].ocr_elapsed_ms).toBe(0);
    expect(JSON.stringify(rows[0])).not.toContain("SERVICE REQUEST FORM");
    expect(JSON.stringify(rows[0])).not.toContain("ALEX MORGAN");

    const replay = repo.recordExtractionProvenance({
      organizationId,
      sourceEmailId: email.id,
      attachmentIndex: 0,
      contentSha256: String(rows[0].content_sha256),
      configVersion: EXTRACTION_CONFIG_VERSION,
      extractionMethod: "pdf_text",
      provenance: { sourceKind: "pdf_text", pageCount: 1, pagesProcessed: 1, ocrElapsedMs: 0, aiUsed: false },
      actorKind: "system",
    });
    expect(replay).toBe(false);
    expect((repo.db.prepare(`SELECT COUNT(*) AS n FROM extraction_provenance WHERE organization_id=?`)
      .get(organizationId) as { n: number }).n).toBe(1);

    expect(() => repo.db.prepare(`UPDATE extraction_provenance SET ai_used=1 WHERE id=?`).run(rows[0].id)).toThrow(/append-only/i);
    expect(() => repo.db.prepare(`DELETE FROM extraction_provenance WHERE id=?`).run(rows[0].id)).toThrow(/append-only/i);
  });

  it("keeps a distinct provenance row for a duplicate document but skips a replayed email", async () => {
    const pdf = await makeTextPdf(["SERVICE REQUEST FORM", "NAME: ALEX MORGAN", "CONSENT: YES"]);
    const mail = (id: string): IncomingEmail => ({
      id,
      threadId: `provenance-thread-${id}`,
      from: "alex@example.test",
      subject: "Service request",
      body: "Please process my service request. Consent: yes",
      receivedAt: "2026-10-03T00:00:00.000Z",
      organizationId,
      caseTypeCode: "SERVICE_REQUEST",
      attachments: [{ filename: "request.pdf", mimeType: "application/pdf", content: pdf }],
    });

    const firstEmail = mail("provenance-original-message");
    const firstResult = await processEmail(firstEmail, ctx);
    expect(firstResult.skipped).not.toBe(true);
    const applicantId = firstResult.applicantId!;
    const firstRows = repo.db.prepare(`SELECT source_email_id,content_sha256 FROM extraction_provenance WHERE organization_id=?`)
      .all(organizationId) as Array<{ source_email_id: string; content_sha256: string }>;
    expect(firstRows).toHaveLength(1);

    const replay = await processEmail(mail(firstEmail.id), ctx);
    expect(replay.skipped).toBe(true);
    expect((repo.db.prepare(`SELECT COUNT(*) AS n FROM extraction_provenance WHERE organization_id=?`)
      .get(organizationId) as { n: number }).n).toBe(1);
    expect((repo.db.prepare(`SELECT COUNT(*) AS n FROM documents WHERE applicant_id=?`)
      .get(applicantId) as { n: number }).n).toBe(1);

    const duplicateResult = await processEmail(mail("provenance-duplicate-message"), ctx);
    expect(duplicateResult.skipped).not.toBe(true);
    const rows = repo.db.prepare(`SELECT source_email_id,attachment_index,content_sha256 FROM extraction_provenance
      WHERE organization_id=? ORDER BY source_email_id`).all(organizationId) as Array<{
        source_email_id: string; attachment_index: number; content_sha256: string;
      }>;
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.source_email_id)).toEqual(["provenance-duplicate-message", "provenance-original-message"]);
    expect(rows.every((row) => row.attachment_index === 0)).toBe(true);
    expect(rows[0].content_sha256).toBe(rows[1].content_sha256);

    const documents = repo.db.prepare(`SELECT source_email_id,is_duplicate,duplicate_of FROM documents
      WHERE applicant_id=? ORDER BY id`).all(applicantId) as Array<{
        source_email_id: string; is_duplicate: number; duplicate_of: number | null;
      }>;
    expect(documents).toHaveLength(2);
    expect(documents[0]).toMatchObject({ source_email_id: "provenance-original-message", is_duplicate: 0, duplicate_of: null });
    expect(documents[1]).toMatchObject({ source_email_id: "provenance-duplicate-message", is_duplicate: 1 });
    expect(documents[1].duplicate_of).toBeTruthy();
  });

  it("records distinct execution metadata for embedded OCR, image OCR, vision, and unreadable outcomes", async () => {
    const ocrText = "REPUBLIC OF KENYA\nNATIONAL ID\nNAME: JOHN DOE\nID NUMBER: 12345678";
    const scannedPdf = await makeScannedPdf(["NATIONAL ID", "NAME: JOHN DOE", "ID NUMBER: 12345678"]);
    const embeddedOcr = await extractAttachment(
      { filename: "scan.pdf", mimeType: "application/pdf", content: scannedPdf },
      { ocr: async () => ocrText, rasterize: false }
    );
    expect(embeddedOcr.method).toBe("ocr");
    expect(embeddedOcr.provenance).toMatchObject({
      sourceKind: "embedded_ocr", pageCount: 1, pagesProcessed: 1, aiUsed: false,
    });
    expect(embeddedOcr.provenance!.ocrElapsedMs).toBeGreaterThanOrEqual(0);

    const rendered = await renderTextImage(["NATIONAL ID", "NAME: JOHN DOE", "ID NUMBER: 12345678"]);
    const image: Attachment = { filename: "id.png", mimeType: "image/png", content: rendered.png };
    const imageOcr = await extractAttachment(image, { ocr: async () => ocrText });
    expect(imageOcr.method).toBe("ocr");
    expect(imageOcr.provenance).toMatchObject({
      sourceKind: "image_ocr", pageCount: 1, pagesProcessed: 1, aiUsed: false,
    });

    const vision = await extractAttachment(image, {
      ocr: async () => "1111 llll ???",
      visionProvider: "generative",
      vision: {
        extractDocument: async () => ({
          document_type: "id", text: ocrText, fields: { name: "JOHN DOE", idNumber: "12345678" }, confidence: "medium",
        }),
      },
    });
    expect(vision.method).toBe("gemini_vision");
    expect(vision.provenance).toMatchObject({
      sourceKind: "gemini_vision", pageCount: 1, pagesProcessed: 1, aiUsed: true,
    });

    const consultedButUnreadable = await extractAttachment(image, {
      ocr: async () => "1111 llll ???",
      visionProvider: "generative",
      vision: { extractDocument: async () => null },
    });
    expect(consultedButUnreadable.method).toBe("none");
    expect(consultedButUnreadable.provenance).toMatchObject({
      sourceKind: "none", pageCount: 1, pagesProcessed: 1, aiUsed: true,
    });
    expect(consultedButUnreadable.provenance!.ocrElapsedMs).toBeGreaterThanOrEqual(0);
  });

  it("isolates identical message and content identifiers across organizations", () => {
    const otherOrganizationId = repo.createOrganization({ name: "Other workspace" }).id;
    const record = (targetOrganizationId: number) => repo.recordExtractionProvenance({
      organizationId: targetOrganizationId,
      sourceEmailId: "shared-provider-message-id",
      attachmentIndex: 0,
      contentSha256: "a".repeat(64),
      configVersion: EXTRACTION_CONFIG_VERSION,
      extractionMethod: "gemini_vision",
      provenance: { sourceKind: "gemini_vision", pageCount: 1, pagesProcessed: 1, ocrElapsedMs: 3, aiUsed: true },
      actorKind: "system",
    });

    expect(record(organizationId)).toBe(true);
    expect(record(otherOrganizationId)).toBe(true);
    expect((repo.db.prepare(`SELECT COUNT(*) AS n FROM extraction_provenance WHERE source_email_id=?`)
      .get("shared-provider-message-id") as { n: number }).n).toBe(2);
  });
});
