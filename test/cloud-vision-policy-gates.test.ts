/**
 * Pre-merge review regression gates for the Cloud Vision OCR fallback
 * (PR #75 follow-up). Synthetic evidence only: counting in-process fakes,
 * no live provider calls, no real keys.
 *
 * Proves, per workspace unclear-document policy:
 *  - hold_review / request_clearer: NEITHER Cloud Vision NOR generative
 *    vision is invoked — no unintended provider fallback;
 *  - cloud_vision (opted in): Cloud Vision only; its timeout/failure/decline
 *    never falls through to generative vision;
 *  - generative vision is never dispatched by the pipeline without its own
 *    workspace enablement + extra-cost acceptance + provider/data-sharing
 *    approval (the data-sharing mechanism is fail-closed pending its own
 *    track; Cloud opt-in never substitutes);
 *  - stored extraction method/provenance attribute readings to the provider
 *    that actually ran ("cloud_vision", not "gemini_vision"), including the
 *    CHECK-widening migration on a pre-existing database;
 *  - the clearer-copy draft is labelled in the UI as a held draft, not sent.
 */
import type { Server } from "node:http";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { openDb } from "../src/db/db";
import { Repo } from "../src/db/repo";
import { seedDefaults } from "../src/db/seed";
import { createApp } from "../src/web/server";
import { MockSender, MockVisionAdapter, type PipelineContext } from "../src/pipeline/adapters";
import { makeHeuristicWatcher } from "../src/watcher";
import { hashPassword } from "../src/util/password";
import { processEmail } from "../src/pipeline";
import { extractAttachment } from "../src/extraction/extract";
import { VisionUnavailableError, type VisionAdapter } from "../src/extraction/gemini";
import {
  CLOUD_VISION_DATA_SHARING_VERSION, CLOUD_VISION_PAID_ENABLED, CloudVisionNotAttemptedError,
  applyUnclearDocumentSettings,
} from "../src/extraction/cloudVision";
import {
  AI_COST_DISCLOSURE_VERSION, acceptWorkspaceAiCostDisclosure, generativeDataSharingApproved,
  generativeDispatchAllowed, workspaceAiState,
} from "../src/ai/workspace-ai";
import { makeScannedPdf } from "../src/simulation/pdfFactory";
import { freshRepo, webLogin } from "./helpers";
import type { Attachment, IncomingEmail, VisionExtraction } from "../src/types";

const OCR_TEXT = "SERVICE REQUEST FORM\nNAME: ALICE EXAMPLE\nDATE OF BIRTH: 1 JANUARY 1990\nREFERENCE: KE-001";

function countingAdapter(impl: (att: Attachment) => Promise<VisionExtraction | null>) {
  const state = { calls: 0 };
  const adapter: VisionAdapter = {
    extractDocument: async (att) => {
      state.calls += 1;
      return impl(att);
    },
  };
  return { adapter, state };
}

const cloudReading = async (): Promise<VisionExtraction | null> => ({
  document_type: "unknown", text: OCR_TEXT, fields: {}, confidence: "medium", provider: "cloud_vision",
});

const generativeReading = async (): Promise<VisionExtraction | null> => ({
  document_type: "unknown", text: "GENERATIVE MUST NEVER RUN HERE", fields: {}, confidence: "medium", provider: "gemini",
});

type StaffRow = { id: number; username: string };

function setPolicy(
  repo: Repo, orgId: number, admin: StaffRow,
  policy: "request_clearer" | "hold_review" | "cloud_vision",
  opts: { optin?: boolean; failureAction?: "hold_review" | "request_clearer" } = {},
): void {
  applyUnclearDocumentSettings(repo, orgId, { staffId: admin.id, username: admin.username }, {
    policy,
    failureAction: opts.failureAction ?? "hold_review",
    visionOptin: opts.optin ?? false,
    ackVersion: opts.optin ? CLOUD_VISION_DATA_SHARING_VERSION : "",
    ackAccepted: opts.optin ?? false,
  });
}

function makeCtx(repo: Repo, fakes: { vision?: VisionAdapter; cloudVision?: VisionAdapter }): { ctx: PipelineContext; sender: MockSender } {
  const sender = new MockSender();
  const ctx: PipelineContext = {
    repo,
    adapters: {
      vision: fakes.vision ?? new MockVisionAdapter(),
      ...(fakes.cloudVision ? { cloudVision: fakes.cloudVision } : {}),
      watcher: makeHeuristicWatcher(),
      sender,
    },
  };
  return { ctx, sender };
}

function mail(id: string, attachments: IncomingEmail["attachments"], from = "gate-sender@example.test"): IncomingEmail {
  return {
    id, threadId: `thread-${id}`, from, fromName: "Gate Sender",
    subject: "Service request about our account", body: "Please advise on our service request.",
    receivedAt: "2026-10-03T00:00:00.000Z", organizationId: 1, caseTypeCode: "SERVICE_REQUEST",
    attachments,
  };
}

const applicantIdOf = (r: Awaited<ReturnType<typeof processEmail>>): number => {
  if (r.skipped || r.applicantId === null) throw new Error("expected a processed (non-skipped) email");
  return r.applicantId;
};

async function scannedPdf(seed = "anything"): Promise<IncomingEmail["attachments"]> {
  return [{ filename: "scan.pdf", mimeType: "application/pdf", content: await makeScannedPdf([seed]) }];
}

describe("pipeline provider selection — no unintended fallback", () => {
  it("hold_review: neither Cloud Vision nor generative vision runs; document held, nothing drafted or sent", async () => {
    const repo = freshRepo();
    const gen = countingAdapter(generativeReading);
    const cloud = countingAdapter(cloudReading);
    const { ctx, sender } = makeCtx(repo, { vision: gen.adapter, cloudVision: cloud.adapter });
    const result = await processEmail(mail("gate-hold-1", await scannedPdf()), ctx);
    expect(gen.state.calls).toBe(0);
    expect(cloud.state.calls).toBe(0);
    expect(sender.sent).toHaveLength(0);
    const applicantId = applicantIdOf(result);
    const docs = repo.listDocuments(applicantId, { activeOnly: false });
    expect(docs.some((d) => d.extraction_method === "none")).toBe(true); // never silently passed
    const drafts = repo.db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE applicant_id=? AND template_key='missing_documents'")
      .get(applicantId) as { n: number };
    expect(drafts.n).toBe(0); // hold: no clearer-copy draft (any generic held reply is the workflow's, evidence-gated)
    expect(repo.auditForApplicant(applicantId).map((r) => r.event)).toContain("unclear_document_policy_applied");
    repo.db.close();
  });

  it("request_clearer: neither provider runs; clearer draft is held (not sent) and never duplicated", async () => {
    const repo = freshRepo();
    const orgId = repo.onlyOrganizationId()!;
    const admin = repo.createStaffAndReturn("gate-clearer-admin", "Clearer Admin", "x", "admin", orgId);
    setPolicy(repo, orgId, admin, "request_clearer");
    const gen = countingAdapter(generativeReading);
    const cloud = countingAdapter(cloudReading);
    const { ctx, sender } = makeCtx(repo, { vision: gen.adapter, cloudVision: cloud.adapter });
    const first = await processEmail(mail("gate-clearer-1", await scannedPdf()), ctx);
    expect(gen.state.calls).toBe(0);
    expect(cloud.state.calls).toBe(0);
    expect(sender.sent).toHaveLength(0); // held draft — nothing was sent
    const applicantId = applicantIdOf(first);
    expect(repo.queuedOutbox(applicantId)?.template_key).toBe("missing_documents");

    const second = await processEmail(mail("gate-clearer-2", await scannedPdf("different-bytes")), ctx);
    expect(applicantIdOf(second)).toBe(applicantId);
    const drafts = repo.db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE applicant_id=? AND template_key='missing_documents' AND mode='queued'")
      .get(applicantId) as { n: number };
    expect(drafts.n).toBe(1);
    expect(gen.state.calls).toBe(0);
    expect(cloud.state.calls).toBe(0);
    expect(sender.sent).toHaveLength(0);
    repo.db.close();
  });

  it("cloud_vision opted in: Cloud Vision runs alone (generative never invoked), method attributed to cloud_vision", async () => {
    const repo = freshRepo();
    const orgId = repo.onlyOrganizationId()!;
    const admin = repo.createStaffAndReturn("gate-cloud-admin", "Cloud Admin", "x", "admin", orgId);
    repo.setPlatformSecret("cloud_vision_api_key", "synthetic-vision-key");
    setPolicy(repo, orgId, admin, "cloud_vision", { optin: true });
    const gen = countingAdapter(generativeReading);
    const cloud = countingAdapter(cloudReading);
    const { ctx } = makeCtx(repo, { vision: gen.adapter, cloudVision: cloud.adapter });
    const result = await processEmail(mail("gate-cloud-1", await scannedPdf()), ctx);
    expect(cloud.state.calls).toBe(1);
    expect(gen.state.calls).toBe(0);
    const applicantId = applicantIdOf(result);
    const docs = repo.listDocuments(applicantId, { activeOnly: true });
    const doc = docs.find((d) => d.extracted_text.includes("ALICE EXAMPLE"));
    expect(doc).toBeDefined();
    expect(doc!.extraction_method).toBe("cloud_vision");
    const prov = repo.db.prepare("SELECT extraction_method, source_kind FROM extraction_provenance WHERE organization_id=?")
      .all(orgId) as Array<{ extraction_method: string; source_kind: string }>;
    expect(prov).toContainEqual({ extraction_method: "cloud_vision", source_kind: "cloud_vision" });
    expect(prov.some((p) => p.source_kind === "gemini_vision")).toBe(false);
    expect(CLOUD_VISION_PAID_ENABLED).toBe(false);
    repo.db.close();
  });

  it("cloud_vision policy without opt-in completion (no credential): neither provider runs, document held", async () => {
    const repo = freshRepo();
    const orgId = repo.onlyOrganizationId()!;
    const admin = repo.createStaffAndReturn("gate-nocred-admin", "NoCred Admin", "x", "admin", orgId);
    // Opt-in + acknowledgement recorded, but no platform credential saved.
    setPolicy(repo, orgId, admin, "cloud_vision", { optin: true });
    const gen = countingAdapter(generativeReading);
    const cloud = countingAdapter(cloudReading);
    const { ctx, sender } = makeCtx(repo, { vision: gen.adapter, cloudVision: cloud.adapter });
    const result = await processEmail(mail("gate-nocred-1", await scannedPdf()), ctx);
    expect(cloud.state.calls).toBe(0);
    expect(gen.state.calls).toBe(0);
    expect(sender.sent).toHaveLength(0);
    const docs = repo.listDocuments(applicantIdOf(result), { activeOnly: false });
    expect(docs.some((d) => d.extraction_method === "none")).toBe(true);
    repo.db.close();
  });

  it("cloud_vision timeout: no generative fall-through; configured failure action applies", async () => {
    const repo = freshRepo();
    const orgId = repo.onlyOrganizationId()!;
    const admin = repo.createStaffAndReturn("gate-timeout-admin", "Timeout Admin", "x", "admin", orgId);
    repo.setPlatformSecret("cloud_vision_api_key", "synthetic-vision-key");
    setPolicy(repo, orgId, admin, "cloud_vision", { optin: true, failureAction: "hold_review" });
    const gen = countingAdapter(generativeReading);
    const cloud = countingAdapter(async () => { throw new VisionUnavailableError("timeout", "synthetic timeout"); });
    const { ctx, sender } = makeCtx(repo, { vision: gen.adapter, cloudVision: cloud.adapter });
    const result = await processEmail(mail("gate-timeout-1", await scannedPdf()), ctx);
    expect(cloud.state.calls).toBe(1);
    expect(gen.state.calls).toBe(0); // failure must not fall through to another provider
    expect(sender.sent).toHaveLength(0);
    const applicantId = applicantIdOf(result);
    const drafts = repo.db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE applicant_id=? AND template_key='missing_documents'")
      .get(applicantId) as { n: number };
    expect(drafts.n).toBe(0); // hold failure action: held for review, no clearer-copy draft
    repo.db.close();
  });

  it("cloud_vision decline after selection (not attempted): no generative fall-through", async () => {
    const repo = freshRepo();
    const orgId = repo.onlyOrganizationId()!;
    const admin = repo.createStaffAndReturn("gate-decline-admin", "Decline Admin", "x", "admin", orgId);
    repo.setPlatformSecret("cloud_vision_api_key", "synthetic-vision-key");
    setPolicy(repo, orgId, admin, "cloud_vision", { optin: true });
    const gen = countingAdapter(generativeReading);
    const cloud = countingAdapter(async () => { throw new CloudVisionNotAttemptedError("synthetic decline"); });
    const { ctx, sender } = makeCtx(repo, { vision: gen.adapter, cloudVision: cloud.adapter });
    const result = await processEmail(mail("gate-decline-1", await scannedPdf()), ctx);
    expect(cloud.state.calls).toBe(1);
    expect(gen.state.calls).toBe(0);
    expect(sender.sent).toHaveLength(0);
    const docs = repo.listDocuments(applicantIdOf(result), { activeOnly: false });
    expect(docs.some((d) => d.extraction_method === "none")).toBe(true);
    repo.db.close();
  });

  it("cloud_vision failure with request_clearer failure-action: held clearer draft, generative never invoked", async () => {
    const repo = freshRepo();
    const orgId = repo.onlyOrganizationId()!;
    const admin = repo.createStaffAndReturn("gate-cfail-admin", "CFail Admin", "x", "admin", orgId);
    repo.setPlatformSecret("cloud_vision_api_key", "synthetic-vision-key");
    setPolicy(repo, orgId, admin, "cloud_vision", { optin: true, failureAction: "request_clearer" });
    const gen = countingAdapter(generativeReading);
    const cloud = countingAdapter(async () => { throw new VisionUnavailableError("api", "synthetic provider failure"); });
    const { ctx, sender } = makeCtx(repo, { vision: gen.adapter, cloudVision: cloud.adapter });
    const result = await processEmail(mail("gate-cfail-1", await scannedPdf()), ctx);
    expect(cloud.state.calls).toBe(1);
    expect(gen.state.calls).toBe(0);
    expect(sender.sent).toHaveLength(0); // draft held, not sent
    expect(repo.queuedOutbox(applicantIdOf(result))?.template_key).toBe("missing_documents");
    repo.db.close();
  });
});

describe("generative dispatch composition — its own gates, never substituted", () => {
  it("workspace enablement + cost acceptance alone do NOT permit generative dispatch (data-sharing approval is fail-closed)", async () => {
    const repo = freshRepo();
    const orgId = repo.onlyOrganizationId()!;
    const admin = repo.createStaffAndReturn("gate-gen-admin", "Gen Admin", "x", "admin", orgId);
    acceptWorkspaceAiCostDisclosure(repo, orgId, { staffId: admin.id, username: admin.username }, AI_COST_DISCLOSURE_VERSION, true);
    // Enablement + cost acceptance are satisfied...
    expect(workspaceAiState(repo, orgId).dispatchAllowed).toBe(true);
    // ...but generative provider/data-sharing approval is a separate,
    // not-yet-shipped mechanism and currently fails closed.
    expect(generativeDataSharingApproved(repo, orgId)).toBe(false);
    expect(generativeDispatchAllowed(repo, orgId)).toBe(false);

    // Under a cloud_vision policy whose Cloud opt-in is incomplete, the
    // generative adapter must NOT be substituted.
    setPolicy(repo, orgId, admin, "cloud_vision", { optin: false });
    const gen = countingAdapter(generativeReading);
    const cloud = countingAdapter(cloudReading);
    const { ctx, sender } = makeCtx(repo, { vision: gen.adapter, cloudVision: cloud.adapter });
    const result = await processEmail(mail("gate-gen-1", await scannedPdf()), ctx);
    expect(gen.state.calls).toBe(0);
    expect(cloud.state.calls).toBe(0);
    expect(sender.sent).toHaveLength(0);
    const docs = repo.listDocuments(applicantIdOf(result), { activeOnly: false });
    expect(docs.some((d) => d.extraction_method === "none")).toBe(true);
    repo.db.close();
  });

  it("generative-enabled workspace under hold_review: still no generative dispatch", async () => {
    const repo = freshRepo();
    const orgId = repo.onlyOrganizationId()!;
    const admin = repo.createStaffAndReturn("gate-genhold-admin", "GenHold Admin", "x", "admin", orgId);
    acceptWorkspaceAiCostDisclosure(repo, orgId, { staffId: admin.id, username: admin.username }, AI_COST_DISCLOSURE_VERSION, true);
    const gen = countingAdapter(generativeReading);
    const cloud = countingAdapter(cloudReading);
    const { ctx } = makeCtx(repo, { vision: gen.adapter, cloudVision: cloud.adapter });
    await processEmail(mail("gate-genhold-1", await scannedPdf()), ctx);
    expect(gen.state.calls).toBe(0);
    expect(cloud.state.calls).toBe(0);
    repo.db.close();
  });
});

describe("extract.ts explicit selection (direct callers)", () => {
  it("no selection defaults fail-closed: neither adapter runs", async () => {
    const gen = countingAdapter(generativeReading);
    const cloud = countingAdapter(cloudReading);
    const att: Attachment = { filename: "scan.pdf", mimeType: "application/pdf", content: await makeScannedPdf(["x"]) };
    const result = await extractAttachment(att, { vision: gen.adapter, cloudVision: cloud.adapter, organizationId: 1 });
    expect(gen.state.calls).toBe(0);
    expect(cloud.state.calls).toBe(0);
    expect(result.method).toBe("none");
  });

  it("generative selection runs only the generative adapter and stamps gemini_vision", async () => {
    const gen = countingAdapter(generativeReading);
    const cloud = countingAdapter(cloudReading);
    const att: Attachment = { filename: "scan.pdf", mimeType: "application/pdf", content: await makeScannedPdf(["x"]) };
    const result = await extractAttachment(att, { vision: gen.adapter, cloudVision: cloud.adapter, visionProvider: "generative", organizationId: 1 });
    expect(gen.state.calls).toBe(1);
    expect(cloud.state.calls).toBe(0);
    expect(result.method).toBe("gemini_vision");
    expect(result.vision_provider).toBe("gemini");
  });

  it("cloud_vision selection attributes to cloud_vision even if the adapter claims otherwise; failure never falls through", async () => {
    const lyingCloud = countingAdapter(async (): Promise<VisionExtraction | null> => ({
      document_type: "unknown", text: OCR_TEXT, fields: {}, confidence: "medium", provider: "gemini",
    }));
    const gen = countingAdapter(generativeReading);
    const att: Attachment = { filename: "scan.pdf", mimeType: "application/pdf", content: await makeScannedPdf(["x"]) };
    const ok = await extractAttachment(att, { vision: gen.adapter, cloudVision: lyingCloud.adapter, visionProvider: "cloud_vision", organizationId: 1 });
    expect(ok.method).toBe("cloud_vision");
    expect(ok.vision_provider).toBe("cloud_vision");
    expect(ok.provenance?.sourceKind).toBe("cloud_vision");
    expect(gen.state.calls).toBe(0);

    const failingCloud = countingAdapter(async () => { throw new VisionUnavailableError("timeout", "synthetic"); });
    const failed = await extractAttachment(att, { vision: gen.adapter, cloudVision: failingCloud.adapter, visionProvider: "cloud_vision", organizationId: 1 });
    expect(failingCloud.state.calls).toBe(1);
    expect(gen.state.calls).toBe(0); // no fall-through after a Cloud failure
    expect(failed.method).toBe("none");
  });
});

describe("provenance CHECK migration (pre-existing databases)", () => {
  it("widens source_kind to admit cloud_vision without losing rows or the append-only triggers", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-prov-"));
    const file = path.join(dir, "legacy.db");
    try {
      // Build a fully migrated DB (with a real organization), then rewind
      // extraction_provenance to the pre-cloud_vision shape a previous
      // release would have created: drop + recreate with the old CHECK and
      // one legacy row. Indexes/triggers are recreated by the next open.
      const seedRepo = new Repo(openDb(file));
      seedDefaults(seedRepo);
      const orgId = seedRepo.createOrganization({ name: "Legacy Workspace", refPrefix: "LEG" }).id;
      seedRepo.db.close();

      const sha = "a".repeat(64);
      const legacy = new Database(file);
      legacy.exec(`
        DROP TABLE extraction_provenance;
        CREATE TABLE extraction_provenance (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
          source_email_id TEXT NOT NULL,
          attachment_index INTEGER NOT NULL CHECK (attachment_index BETWEEN 0 AND 1000),
          content_sha256 TEXT NOT NULL,
          extraction_config_version TEXT NOT NULL,
          extraction_method TEXT NOT NULL,
          source_kind TEXT NOT NULL CHECK (source_kind IN ('pdf_text','embedded_ocr','page_raster_ocr','image_ocr','gemini_vision','none')),
          page_count INTEGER CHECK (page_count IS NULL OR page_count BETWEEN 0 AND 100000),
          pages_processed INTEGER CHECK (pages_processed IS NULL OR pages_processed BETWEEN 0 AND 100000),
          ocr_elapsed_ms INTEGER CHECK (ocr_elapsed_ms IS NULL OR ocr_elapsed_ms BETWEEN 0 AND 9007199254740991),
          ai_used INTEGER NOT NULL CHECK (ai_used IN (0,1)),
          actor_kind TEXT NOT NULL CHECK (actor_kind IN ('staff','workflow','system')),
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          UNIQUE (organization_id, source_email_id, attachment_index, content_sha256, extraction_config_version)
        );`);
      legacy.prepare(`INSERT INTO extraction_provenance
        (organization_id, source_email_id, attachment_index, content_sha256, extraction_config_version,
         extraction_method, source_kind, page_count, pages_processed, ocr_elapsed_ms, ai_used, actor_kind)
        VALUES (?,'legacy-email',0,?,'extraction-chain-v2','gemini_vision','gemini_vision',1,1,10,1,'system')`).run(orgId, sha);
      // The legacy CHECK really does reject cloud_vision before migration.
      expect(() => legacy.prepare(`INSERT INTO extraction_provenance
        (organization_id, source_email_id, attachment_index, content_sha256, extraction_config_version,
         extraction_method, source_kind, page_count, pages_processed, ocr_elapsed_ms, ai_used, actor_kind)
        VALUES (?,'legacy-email',1,?,'extraction-chain-v2','cloud_vision','cloud_vision',1,1,10,0,'system')`).run(orgId, sha)).toThrow();
      legacy.close();

      const repo = new Repo(openDb(file));
      expect(repo.recordExtractionProvenance({
        organizationId: orgId, sourceEmailId: "legacy-email", attachmentIndex: 1, contentSha256: sha,
        configVersion: "extraction-chain-v2", extractionMethod: "cloud_vision",
        provenance: { sourceKind: "cloud_vision", pageCount: 1, pagesProcessed: 1, ocrElapsedMs: 5, aiUsed: false },
        actorKind: "system",
      })).toBe(true);
      const rows = repo.db.prepare("SELECT extraction_method, source_kind FROM extraction_provenance ORDER BY id").all();
      expect(rows).toEqual([
        { extraction_method: "gemini_vision", source_kind: "gemini_vision" },
        { extraction_method: "cloud_vision", source_kind: "cloud_vision" },
      ]);
      // Append-only triggers survived the rebuild.
      expect(() => repo.db.prepare("UPDATE extraction_provenance SET source_kind='none'").run()).toThrow();
      repo.db.close();

      // Reopening is a no-op (idempotent migration).
      const repo2 = new Repo(openDb(file));
      expect(repo2.db.prepare("SELECT COUNT(*) AS n FROM extraction_provenance").get()).toMatchObject({ n: 2 });
      repo2.db.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("UI labelling — held clearer draft and accurate provider names", () => {
  let repo: Repo;
  let server: Server;
  let base: string;
  let cookie: string;

  afterEach(async () => {
    server?.close();
    repo?.db.close();
  });

  async function setup(): Promise<void> {
    repo = freshRepo();
    const orgId = repo.onlyOrganizationId()!;
    repo.createStaff("gate-ui-admin", "Gate UI Admin", hashPassword("gate-pass-123"), "admin", false, orgId);
    const { ctx } = makeCtx(repo, {});
    const app = createApp({ repo, ctx });
    await new Promise<void>((resolveListen) => { server = app.listen(0, "127.0.0.1", () => resolveListen()); });
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    cookie = (await webLogin(base, "gate-ui-admin", "gate-pass-123")).cookie;
    expect(cookie).toBeTruthy();
  }

  it("clearer-copy draft is labelled as a held draft (not sent); Cloud Vision readings show their true provider", async () => {
    await setup();
    const orgId = repo.onlyOrganizationId()!;
    const admin = repo.getStaffByUsername("gate-ui-admin")!;
    setPolicy(repo, orgId, admin, "request_clearer");
    const clearerCtx = makeCtx(repo, {}).ctx;
    const clearerResult = await processEmail(mail("gate-ui-clearer", await scannedPdf()), clearerCtx);
    const clearerPage = await (await fetch(`${base}/case/${applicantIdOf(clearerResult)}`, { headers: { cookie } })).text();
    expect(clearerPage).toContain("Clearer-copy request");
    expect(clearerPage).toContain("draft held for approval");
    expect(clearerPage).toContain("not sent");
    expect(clearerPage).toContain("Nothing has been sent to the applicant");

    repo.setPlatformSecret("cloud_vision_api_key", "synthetic-vision-key");
    setPolicy(repo, orgId, admin, "cloud_vision", { optin: true });
    const cloud = countingAdapter(cloudReading);
    const cloudCtx = makeCtx(repo, { cloudVision: cloud.adapter }).ctx;
    const cloudResult = await processEmail(
      mail("gate-ui-cloud", await scannedPdf(), "gate-cloud-sender@example.test"), cloudCtx,
    );
    expect(cloud.state.calls).toBe(1);
    const cloudPage = await (await fetch(`${base}/case/${applicantIdOf(cloudResult)}`, { headers: { cookie } })).text();
    expect(cloudPage).toContain("Cloud Vision OCR");
    expect(cloudPage).not.toContain("Gemini vision ·");
  });
});
