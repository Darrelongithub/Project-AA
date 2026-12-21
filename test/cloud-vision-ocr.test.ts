/**
 * Optional Google Cloud Vision OCR fallback — synthetic evidence only.
 * The provider HTTP boundary is an in-process stub; no live calls, no real
 * keys, no documents leave the process. Covers: fail-closed defaults,
 * workspace-admin authorization, versioned data-sharing acknowledgement,
 * all three unclear-document policies (request clearer / hold / Cloud
 * Vision), quota exhaustion with zero spend, timeout/uncertain outcomes,
 * idempotent settlement, duplicate prevention, bounds, and log redaction.
 */
import type { Server } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openDb } from "../src/db/db";
import { Repo } from "../src/db/repo";
import { seedDefaults } from "../src/db/seed";
import { createApp } from "../src/web/server";
import { MockSender, MockVisionAdapter, type PipelineContext } from "../src/pipeline/adapters";
import { makeHeuristicWatcher } from "../src/watcher";
import { hashPassword } from "../src/util/password";
import { processEmail } from "../src/pipeline";
import { extractAttachment } from "../src/extraction/extract";
import { VisionUnavailableError } from "../src/extraction/gemini";
import {
  CLOUD_VISION_DATA_SHARING_TEXT, CLOUD_VISION_DATA_SHARING_VERSION, CLOUD_VISION_PAID_ENABLED,
  CloudVisionAdapter, CloudVisionNotAttemptedError, applyUnclearDocumentSettings,
  cloudVisionMonthlySummary, loadCloudVisionConfig, resolveCloudVisionApiKey,
  resolveUnclearDocumentPlan, type CloudVisionConfig, type CloudVisionFetch,
} from "../src/extraction/cloudVision";
import { acceptWorkspaceAiCostDisclosure, workspaceAiState, AI_COST_DISCLOSURE_VERSION } from "../src/ai/workspace-ai";
import { makeScannedPdf } from "../src/simulation/pdfFactory";
import { sha256 } from "../src/billing/credit-terms";
import { freshRepo, webLogin } from "./helpers";
import type { IncomingEmail } from "../src/types";

const OCR_TEXT = "SERVICE REQUEST FORM\nNAME: ALICE EXAMPLE\nDATE OF BIRTH: 1 JANUARY 1990\nREFERENCE: KE-001";

function testConfig(overrides: Partial<CloudVisionConfig> = {}): CloudVisionConfig {
  return {
    monthlyFreeUnits: 100, perWorkspaceMonthlyUnits: 50, maxPages: 5,
    maxImageBytes: 4 * 1024 * 1024, maxTotalBytes: 7_500_000,
    timeoutMs: 20_000, rasterTimeoutMs: 30_000, maxConcurrent: 2,
    ...overrides,
  };
}

interface FetchCall { url: string; key: string | null; body: { requests: Array<{ image: { content: string }; features: Array<{ type: string }> }> } }

function stubFetch(mode: "ok" | "http500" | "http400" | "http429" | "abort" | "garbage" | "empty", text = OCR_TEXT) {
  const calls: FetchCall[] = [];
  const fetchFn: CloudVisionFetch = async (url, init) => {
    const body = JSON.parse(init.body) as FetchCall["body"];
    calls.push({ url, key: init.headers["x-goog-api-key"] ?? null, body });
    switch (mode) {
      case "ok": return { status: 200, json: async () => ({ responses: body.requests.map(() => ({ fullTextAnnotation: { text } })) }) };
      case "empty": return { status: 200, json: async () => ({ responses: body.requests.map(() => ({})) }) };
      case "garbage": return { status: 200, json: async () => { throw new Error("not json"); } };
      case "abort": { const e = new Error("The operation was aborted"); e.name = "AbortError"; throw e; }
      case "http500": return { status: 500, json: async () => ({ error: { message: "synthetic outage" } }) };
      case "http400": return { status: 400, json: async () => ({ error: { message: "synthetic bad request" } }) };
      case "http429": return { status: 429, json: async () => ({ error: { message: "synthetic quota" } }) };
    }
  };
  return { calls, fetchFn };
}

/** Repo with org1 + an admin, Cloud Vision opted in for org1 per current config. */
function optedInRepo(config: CloudVisionConfig = testConfig()) {
  const repo = freshRepo();
  const orgId = repo.onlyOrganizationId()!;
  const admin = repo.createStaffAndReturn("vision-admin", "Vision Admin", "x", "admin", orgId);
  repo.setPlatformSecret("cloud_vision_api_key", "synthetic-vision-key");
  applyUnclearDocumentSettings(repo, orgId, { staffId: admin.id, username: "vision-admin" }, {
    policy: "cloud_vision", failureAction: "hold_review", visionOptin: true,
    ackVersion: CLOUD_VISION_DATA_SHARING_VERSION, ackAccepted: true,
  });
  return { repo, orgId, admin, config };
}

function usageRows(repo: Repo) {
  return repo.db.prepare("SELECT * FROM cloud_vision_usage ORDER BY id").all() as Array<Record<string, unknown>>;
}

const pngAtt = (content: Buffer, filename = "scan.png") => ({ filename, mimeType: "image/png", content });

describe("defaults and plan resolution (fail-closed)", () => {
  it("a new workspace defaults to hold-for-review with Cloud Vision off", () => {
    const repo = freshRepo();
    const orgId = repo.createOrganization({ name: "Fresh Workspace" }).id;
    expect(resolveUnclearDocumentPlan(repo, orgId)).toMatchObject({
      policy: "hold_review", failureAction: "hold_review", visionOptin: false,
      ack: null, ackCurrent: false, cloudAllowed: false, effectiveAction: "hold_review",
    });
    expect(resolveUnclearDocumentPlan(repo, 999_999).cloudAllowed).toBe(false);
    repo.db.close();
  });

  it("corrupt stored values fall back to hold-for-review, never to a provider", () => {
    const repo = freshRepo();
    const orgId = repo.onlyOrganizationId()!;
    repo.setOrganizationSetting(orgId, "unclear_document_policy", "cloud_visionn");
    repo.setOrganizationSetting(orgId, "cloud_vision_optin", "1");
    const plan = resolveUnclearDocumentPlan(repo, orgId);
    expect(plan.policy).toBe("hold_review");
    expect(plan.cloudAllowed).toBe(false);
    repo.db.close();
  });

  it("deployment config defaults to disabled and clamps hostile values", () => {
    expect(loadCloudVisionConfig({} as NodeJS.ProcessEnv)).toMatchObject({
      monthlyFreeUnits: 0, perWorkspaceMonthlyUnits: 0, maxPages: 5, maxConcurrent: 2,
    });
    expect(CLOUD_VISION_PAID_ENABLED).toBe(false);
    const clamped = loadCloudVisionConfig({
      CLOUD_VISION_FREE_MONTHLY_UNITS: "abc", CLOUD_VISION_MAX_PAGES: "999",
      CLOUD_VISION_TIMEOUT_MS: "-5", CLOUD_VISION_MAX_CONCURRENT: "99",
    } as NodeJS.ProcessEnv);
    expect(clamped.monthlyFreeUnits).toBe(0);
    expect(clamped.maxPages).toBe(10);
    expect(clamped.timeoutMs).toBe(20_000);
    expect(clamped.maxConcurrent).toBe(8);
  });

  it("Cloud Vision enablement is separate from generative-AI enablement (both directions)", () => {
    const repo = freshRepo();
    const orgId = repo.onlyOrganizationId()!;
    const admin = repo.createStaffAndReturn("sep-admin", "Sep Admin", "x", "admin", orgId);
    // Generative AI on does not allow Cloud Vision.
    acceptWorkspaceAiCostDisclosure(repo, orgId, { staffId: admin.id, username: "sep-admin" }, AI_COST_DISCLOSURE_VERSION, true);
    expect(workspaceAiState(repo, orgId).dispatchAllowed).toBe(true);
    expect(resolveUnclearDocumentPlan(repo, orgId).cloudAllowed).toBe(false);
    repo.db.close();

    // Cloud Vision opt-in does not enable generative AI.
    const repo2 = freshRepo();
    const org2 = repo2.onlyOrganizationId()!;
    const admin2 = repo2.createStaffAndReturn("sep-admin", "Sep Admin", "x", "admin", org2);
    applyUnclearDocumentSettings(repo2, org2, { staffId: admin2.id, username: "sep-admin" }, {
      policy: "cloud_vision", failureAction: "hold_review", visionOptin: true,
      ackVersion: CLOUD_VISION_DATA_SHARING_VERSION, ackAccepted: true,
    });
    expect(resolveUnclearDocumentPlan(repo2, org2).cloudAllowed).toBe(true);
    expect(workspaceAiState(repo2, org2).dispatchAllowed).toBe(false);
    repo2.db.close();
  });
});

describe("settings validation and data-sharing acknowledgement", () => {
  it("opt-in requires current-version explicit acknowledgement, recorded with actor and timestamp", () => {
    const repo = freshRepo();
    const orgId = repo.onlyOrganizationId()!;
    const admin = repo.createStaffAndReturn("ack-admin", "Ack Admin", "x", "admin", orgId);
    const actor = { staffId: admin.id, username: "ack-admin" };
    const base = { policy: "cloud_vision" as const, failureAction: "hold_review" as const, visionOptin: true };

    expect(() => applyUnclearDocumentSettings(repo, orgId, actor, { ...base, ackVersion: CLOUD_VISION_DATA_SHARING_VERSION, ackAccepted: false }))
      .toThrow(/Acknowledgement/);
    expect(() => applyUnclearDocumentSettings(repo, orgId, actor, { ...base, ackVersion: "cloud-vision-data-sharing-v0", ackAccepted: true }))
      .toThrow(/current Cloud Vision data-sharing version/);
    expect(() => applyUnclearDocumentSettings(repo, orgId, actor, { ...base, policy: "sometimes" as never, ackVersion: CLOUD_VISION_DATA_SHARING_VERSION, ackAccepted: true }))
      .toThrow(/Unknown unclear-document policy/);
    expect(() => applyUnclearDocumentSettings(repo, 999_999, actor, { ...base, ackVersion: CLOUD_VISION_DATA_SHARING_VERSION, ackAccepted: true }))
      .toThrow(/Unknown workspace/);
    expect(resolveUnclearDocumentPlan(repo, orgId).cloudAllowed).toBe(false);

    const before = Date.now();
    const plan = applyUnclearDocumentSettings(repo, orgId, actor, { ...base, ackVersion: CLOUD_VISION_DATA_SHARING_VERSION, ackAccepted: true });
    expect(plan.cloudAllowed).toBe(true);
    expect(plan.ack).toMatchObject({ version: CLOUD_VISION_DATA_SHARING_VERSION, staffId: admin.id, username: "ack-admin" });
    expect(Date.parse(plan.ack!.acceptedAt)).toBeGreaterThanOrEqual(before - 5_000);
    expect(Date.parse(plan.ack!.acceptedAt)).toBeLessThanOrEqual(Date.now());
    const audit = repo.db.prepare("SELECT actor, event FROM audit_log WHERE event IN ('cloud_vision_data_sharing_accepted','unclear_document_policy_updated') ORDER BY id")
      .all() as Array<{ actor: string; event: string }>;
    expect(audit.map((r) => r.event)).toEqual(["unclear_document_policy_updated", "cloud_vision_data_sharing_accepted"]);
    expect(audit.every((r) => r.actor === "ack-admin")).toBe(true);

    // Opting back out retains the acknowledgement history but blocks allowance.
    const off = applyUnclearDocumentSettings(repo, orgId, actor, {
      policy: "cloud_vision", failureAction: "request_clearer", visionOptin: false, ackVersion: "", ackAccepted: false,
    });
    expect(off.cloudAllowed).toBe(false);
    expect(off.ackCurrent).toBe(true);
    expect(off.effectiveAction).toBe("request_clearer");
    repo.db.close();
  });

  it("a stale acknowledgement version no longer allows Cloud Vision", () => {
    const { repo, orgId } = optedInRepo();
    repo.setOrganizationSetting(orgId, "cloud_vision_ack_version", "cloud-vision-data-sharing-v0");
    const plan = resolveUnclearDocumentPlan(repo, orgId);
    expect(plan.ackCurrent).toBe(false);
    expect(plan.cloudAllowed).toBe(false);
    repo.db.close();
  });
});

describe("CloudVisionAdapter (stubbed provider boundary)", () => {
  it("not opted in: not attempted, zero provider calls, no usage rows", async () => {
    const repo = freshRepo();
    const orgId = repo.onlyOrganizationId()!;
    repo.setPlatformSecret("cloud_vision_api_key", "synthetic-vision-key");
    const { calls, fetchFn } = stubFetch("ok");
    const adapter = new CloudVisionAdapter(repo, testConfig(), fetchFn);
    await expect(adapter.extractDocument(pngAtt(Buffer.from("img")), { organizationId: orgId }))
      .rejects.toBeInstanceOf(CloudVisionNotAttemptedError);
    expect(calls).toHaveLength(0);
    expect(usageRows(repo)).toHaveLength(0);
    repo.db.close();
  });

  it("opted in without a platform credential: unavailable, zero provider calls", async () => {
    const { repo, orgId, config } = optedInRepo();
    repo.deletePlatformSecret("cloud_vision_api_key");
    expect(resolveCloudVisionApiKey(repo)).toBeNull();
    const { calls, fetchFn } = stubFetch("ok");
    const adapter = new CloudVisionAdapter(repo, config, fetchFn);
    const err = await adapter.extractDocument(pngAtt(Buffer.from("img")), { organizationId: orgId }).catch((e) => e);
    expect(err).toBeInstanceOf(VisionUnavailableError);
    expect((err as Error).message).toMatch(/credential is not configured/);
    expect(calls).toHaveLength(0);
    expect(usageRows(repo)).toHaveLength(0);
    repo.db.close();
  });

  it("success: inline private submission, settled usage, zero customer charge", async () => {
    const { repo, orgId, config } = optedInRepo();
    const { calls, fetchFn } = stubFetch("ok");
    const adapter = new CloudVisionAdapter(repo, config, fetchFn);
    const bytes = Buffer.from("fake-png-bytes");
    const result = await adapter.extractDocument(pngAtt(bytes), { organizationId: orgId });
    expect(result).toMatchObject({ provider: "cloud_vision", confidence: "medium" });
    expect(result!.text).toContain("ALICE EXAMPLE");
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://vision.googleapis.com/v1/images:annotate");
    expect(calls[0].key).toBe("synthetic-vision-key");
    expect(calls[0].body.requests).toHaveLength(1);
    expect(calls[0].body.requests[0].image.content).toBe(bytes.toString("base64"));
    const rawBody = JSON.stringify(calls[0].body);
    expect(rawBody).not.toContain("imageUrl");
    expect(rawBody).not.toContain("gcsUri");
    expect(rawBody).not.toContain("http");
    const rows = usageRows(repo);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "settled", requested_units: 1, billed_units: 1, pages: 1, customer_charge_minor: 0, provider_cost_minor: null });
    repo.db.close();
  });

  it("duplicate bytes are never dispatched twice (settlement is idempotent)", async () => {
    const { repo, orgId, config } = optedInRepo();
    const { calls, fetchFn } = stubFetch("ok");
    const adapter = new CloudVisionAdapter(repo, config, fetchFn);
    const att = pngAtt(Buffer.from("same-bytes"));
    await adapter.extractDocument(att, { organizationId: orgId });
    const err = await adapter.extractDocument(att, { organizationId: orgId }).catch((e) => e);
    expect((err as Error).message).toMatch(/already attempted/);
    expect(calls).toHaveLength(1);
    expect(usageRows(repo)).toHaveLength(1);
    repo.db.close();
  });

  it("shared free-pool exhaustion blocksdispatch with zero spend (paid stays disabled)", async () => {
    const { repo, orgId, config } = optedInRepo(testConfig({ monthlyFreeUnits: 1, perWorkspaceMonthlyUnits: 50 }));
    const { calls, fetchFn } = stubFetch("ok");
    const adapter = new CloudVisionAdapter(repo, config, fetchFn);
    await adapter.extractDocument(pngAtt(Buffer.from("first")), { organizationId: orgId });
    const err = await adapter.extractDocument(pngAtt(Buffer.from("second")), { organizationId: orgId }).catch((e) => e);
    expect((err as Error).message).toMatch(/shared free allowance is exhausted/);
    expect(calls).toHaveLength(1); // second document never reached the provider
    expect(usageRows(repo)).toHaveLength(1);
    expect(CLOUD_VISION_PAID_ENABLED).toBe(false);
    repo.db.close();
  });

  it("per-workspace cap blocks even when the shared pool has room", async () => {
    const { repo, orgId, config } = optedInRepo(testConfig({ monthlyFreeUnits: 100, perWorkspaceMonthlyUnits: 1 }));
    const { calls, fetchFn } = stubFetch("ok");
    const adapter = new CloudVisionAdapter(repo, config, fetchFn);
    await adapter.extractDocument(pngAtt(Buffer.from("first")), { organizationId: orgId });
    const err = await adapter.extractDocument(pngAtt(Buffer.from("second")), { organizationId: orgId }).catch((e) => e);
    expect((err as Error).message).toMatch(/workspace's Cloud Vision monthly allowance is exhausted/);
    expect(calls).toHaveLength(1);
    repo.db.close();
  });

  it("timeout is uncertain: units counted, never retried, no silent pass", async () => {
    const { repo, orgId, config } = optedInRepo();
    const { calls, fetchFn } = stubFetch("abort");
    const adapter = new CloudVisionAdapter(repo, config, fetchFn);
    const att = pngAtt(Buffer.from("slow"));
    const err = await adapter.extractDocument(att, { organizationId: orgId }).catch((e) => e);
    expect(err).toBeInstanceOf(VisionUnavailableError);
    expect((err as { kind: string }).kind).toBe("timeout");
    expect(usageRows(repo)[0]).toMatchObject({ status: "uncertain", billed_units: 1, error_code: "timeout" });
    await expect(adapter.extractDocument(att, { organizationId: orgId })).rejects.toMatchObject({ message: expect.stringMatching(/already attempted/) });
    expect(calls).toHaveLength(1);
    repo.db.close();
  });

  it("HTTP fidelity: every dispatched response counts — 500/400/429 all uncertain (counted, never released, never retried)", async () => {
    for (const [mode, status, code] of [["http500", "uncertain", "http_500"], ["http400", "uncertain", "http_400"], ["http429", "uncertain", "http_429"]] as const) {
      const { repo, orgId, config } = optedInRepo();
      const { calls, fetchFn } = stubFetch(mode);
      const adapter = new CloudVisionAdapter(repo, config, fetchFn);
      await adapter.extractDocument(pngAtt(Buffer.from(mode)), { organizationId: orgId }).catch(() => undefined);
      const row = usageRows(repo)[0];
      expect(row.status).toBe(status);
      expect(row.error_code).toBe(code);
      expect(row.billed_units).toBe(1); // dispatched => counted against the free pool, incl. all 4xx
      expect(row.customer_charge_minor).toBe(0);
      expect(calls).toHaveLength(1);
      repo.db.close();
    }
  });

  it("empty/garbage provider readings settle but yield no usable text", async () => {
    for (const mode of ["empty", "garbage"] as const) {
      const { repo, orgId, config } = optedInRepo();
      const { fetchFn } = stubFetch(mode);
      const adapter = new CloudVisionAdapter(repo, config, fetchFn);
      if (mode === "empty") {
        expect(await adapter.extractDocument(pngAtt(Buffer.from("blank")), { organizationId: orgId })).toBeNull();
        expect(usageRows(repo)[0]).toMatchObject({ status: "settled", billed_units: 1 });
      } else {
        await expect(adapter.extractDocument(pngAtt(Buffer.from("blank")), { organizationId: orgId })).rejects.toBeInstanceOf(VisionUnavailableError);
        expect(usageRows(repo)[0]).toMatchObject({ status: "uncertain", billed_units: 1, error_code: "invalid_response" });
      }
      repo.db.close();
    }
  });

  it("oversized images are refused before any reservation or provider call", async () => {
    const { repo, orgId, config } = optedInRepo(testConfig({ maxImageBytes: 1024, maxTotalBytes: 2048 }));
    const { calls, fetchFn } = stubFetch("ok");
    const adapter = new CloudVisionAdapter(repo, config, fetchFn);
    const err = await adapter.extractDocument(pngAtt(Buffer.alloc(4096)), { organizationId: orgId }).catch((e) => e);
    expect((err as Error).message).toMatch(/size limit/);
    expect(calls).toHaveLength(0);
    expect(usageRows(repo)).toHaveLength(0);
    repo.db.close();
  });

  it("concurrency bound: a second simultaneous request is refused without dispatch", async () => {
    const { repo, orgId, config } = optedInRepo(testConfig({ maxConcurrent: 1 }));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const calls: string[] = [];
    const fetchFn: CloudVisionFetch = async (_url, init) => {
      calls.push(init.body);
      await gate;
      return { status: 200, json: async () => ({ responses: [{ fullTextAnnotation: { text: OCR_TEXT } }] }) };
    };
    const adapter = new CloudVisionAdapter(repo, config, fetchFn);
    const first = adapter.extractDocument(pngAtt(Buffer.from("one")), { organizationId: orgId });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const secondErr = await adapter.extractDocument(pngAtt(Buffer.from("two")), { organizationId: orgId }).catch((e) => e);
    expect((secondErr as Error).message).toMatch(/concurrency limit/);
    release();
    expect((await first)?.provider).toBe("cloud_vision");
    expect(calls).toHaveLength(1);
    repo.db.close();
  });

  it("provider/network errors never leak the API key or document content", async () => {
    const { repo, orgId, config } = optedInRepo();
    const secretText = "synthetic-vision-key";
    const docText = "DO-NOT-LEAK-DOCUMENT-CONTENT";
    const fetchFn: CloudVisionFetch = async () => { throw new Error(`boom key=${secretText} doc=${docText}`); };
    const adapter = new CloudVisionAdapter(repo, config, fetchFn);
    const err = await adapter.extractDocument(pngAtt(Buffer.from(docText)), { organizationId: orgId }).catch((e) => e) as Error;
    expect(err.message).not.toContain(secretText);
    expect(err.message).not.toContain(docText);
    const rows = usageRows(repo);
    expect(JSON.stringify(rows)).not.toContain(secretText);
    expect(JSON.stringify(rows)).not.toContain(docText);
    repo.db.close();
  });

  it("monthly summary counts reserved/settled/uncertain against both caps", async () => {
    const { repo, orgId, config } = optedInRepo();
    const ok = stubFetch("ok");
    await new CloudVisionAdapter(repo, config, ok.fetchFn).extractDocument(pngAtt(Buffer.from("a")), { organizationId: orgId });
    const bad = stubFetch("abort");
    await new CloudVisionAdapter(repo, config, bad.fetchFn).extractDocument(pngAtt(Buffer.from("b")), { organizationId: orgId }).catch(() => undefined);
    const summary = cloudVisionMonthlySummary(repo, orgId, config);
    expect(summary).toMatchObject({ poolUsed: 2, poolLimit: 100, workspaceUsed: 2, workspaceLimit: 50 });
    repo.db.close();
  });

  it("extractAttachment: Cloud Vision reading stays below the auto-pass line (fields validated downstream)", async () => {
    const { repo, orgId, config } = optedInRepo();
    const { fetchFn } = stubFetch("ok", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    const adapter = new CloudVisionAdapter(repo, config, fetchFn);
    const att = { filename: "scan.pdf", mimeType: "application/pdf", content: await makeScannedPdf(["anything"]) };
    const result = await extractAttachment(att, { cloudVision: adapter, visionProvider: "cloud_vision", organizationId: orgId });
    expect(result.method).toBe("cloud_vision");
    expect(result.vision_provider).toBe("cloud_vision");
    expect(result.confidence_score ?? 0).toBeLessThan(75);
    repo.db.close();
  });
});

describe("pipeline unclear-document policies", () => {
  function ctxWith(repo: Repo, cloudVision?: CloudVisionAdapter): PipelineContext {
    return {
      repo,
      adapters: {
        vision: new MockVisionAdapter(),
        ...(cloudVision ? { cloudVision } : {}),
        watcher: makeHeuristicWatcher(),
        sender: new MockSender(),
      },
    };
  }

  function mail(id: string, attachments: IncomingEmail["attachments"]): IncomingEmail {
    return {
      id, threadId: `thread-${id}`, from: "pipeline-sender@example.test", fromName: "Proof Sender",
      subject: "Service request about our account", body: "Please advise on our service request.",
      receivedAt: "2026-10-03T00:00:00.000Z", organizationId: 1, caseTypeCode: "SERVICE_REQUEST",
      attachments,
    };
  }

  const unreadablePng = (seed: string) => [{ filename: "scan.png", mimeType: "image/png", content: Buffer.from(`not-a-real-png-${seed}`) }];

  const applicantIdOf = (r: Awaited<ReturnType<typeof processEmail>>): number => {
    if (r.skipped || r.applicantId === null) throw new Error("expected a processed (non-skipped) email");
    return r.applicantId;
  };

  it("(a) request_clearer: held missing-documents draft, never sent, never duplicated", async () => {
    const repo = freshRepo();
    const orgId = repo.onlyOrganizationId()!;
    const admin = repo.createStaffAndReturn("pol-admin", "Pol Admin", "x", "admin", orgId);
    applyUnclearDocumentSettings(repo, orgId, { staffId: admin.id, username: "pol-admin" }, {
      policy: "request_clearer", failureAction: "hold_review", visionOptin: false, ackVersion: "", ackAccepted: false,
    });
    const ctx = ctxWith(repo);
    const first = await processEmail(mail("clearer-1", unreadablePng("a")), ctx);
    expect(first.autoKind).toBe("missing_docs");
    expect(first.autoSent).toBe(false);
    if (!(ctx.adapters.sender instanceof MockSender)) throw new Error("expected mock sender");
    expect(ctx.adapters.sender.sent).toHaveLength(0); // held for staff approval, never auto-sent
    const applicantId = applicantIdOf(first);
    const queued1 = repo.queuedOutbox(applicantId);
    expect(queued1?.template_key).toBe("missing_documents");

    // A second, different unreadable file must not draft a duplicate request.
    const second = await processEmail(mail("clearer-2", unreadablePng("b")), ctx);
    expect(applicantIdOf(second)).toBe(applicantId);
    const drafts = repo.db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE applicant_id=? AND template_key='missing_documents' AND mode='queued'")
      .get(applicantId) as { n: number };
    expect(drafts.n).toBe(1);
    const audits = repo.auditForApplicant(applicantId).map((r) => r.event);
    expect(audits).toContain("unclear_document_clearer_requested");
    expect(audits).toContain("unclear_document_clearer_skipped_duplicate");
    repo.db.close();
  });

  it("(b) hold_review (default): held for a person, no clearer-copy draft", async () => {
    const repo = freshRepo();
    const ctx = ctxWith(repo);
    const result = await processEmail(mail("hold-1", unreadablePng("a")), ctx);
    const applicantId = applicantIdOf(result);
    expect(result.autoSent).toBe(false);
    expect(result.autoKind).not.toBe("missing_docs");
    const drafts = repo.db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE applicant_id=? AND template_key='missing_documents'")
      .get(applicantId) as { n: number };
    expect(drafts.n).toBe(0);
    const events = repo.auditForApplicant(applicantId).map((r) => r.event);
    expect(events).toContain("unclear_document_policy_applied");
    const docs = repo.listDocuments(applicantId, { activeOnly: false });
    expect(docs.some((d) => d.extraction_method === "none")).toBe(true); // never silently passed
    repo.db.close();
  });

  it("(c) Cloud Vision success supplies validated text; case still held below auto-pass", async () => {
    const { repo, orgId, admin, config } = optedInRepo();
    void admin;
    const { calls, fetchFn } = stubFetch("ok");
    const adapter = new CloudVisionAdapter(repo, config, fetchFn);
    const ctx = ctxWith(repo, adapter);
    const pdf = await makeScannedPdf(["SERVICE REQUEST FORM", "NAME: ALICE EXAMPLE"]);
    const result = await processEmail(mail("cloud-ok", [{ filename: "scan.pdf", mimeType: "application/pdf", content: pdf }]), ctx);
    expect(calls).toHaveLength(1);
    expect(calls[0].body.requests.length).toBeGreaterThanOrEqual(1);
    const docs = repo.listDocuments(applicantIdOf(result), { activeOnly: true });
    const doc = docs.find((d) => d.extracted_text.includes("ALICE EXAMPLE"));
    expect(doc).toBeDefined();
    expect(doc!.extraction_method).toBe("cloud_vision");
    expect(usageRows(repo)[0]).toMatchObject({ organization_id: orgId, status: "settled", customer_charge_minor: 0 });
    repo.db.close();
  });

  it("(c) Cloud Vision failure falls back to the configured request-clearer action, once", async () => {
    const repo = freshRepo();
    const orgId = repo.onlyOrganizationId()!;
    const admin = repo.createStaffAndReturn("fb-admin", "Fb Admin", "x", "admin", orgId);
    repo.setPlatformSecret("cloud_vision_api_key", "synthetic-vision-key");
    applyUnclearDocumentSettings(repo, orgId, { staffId: admin.id, username: "fb-admin" }, {
      policy: "cloud_vision", failureAction: "request_clearer", visionOptin: true,
      ackVersion: CLOUD_VISION_DATA_SHARING_VERSION, ackAccepted: true,
    });
    const { calls, fetchFn } = stubFetch("http500");
    const adapter = new CloudVisionAdapter(repo, testConfig(), fetchFn);
    const ctx = ctxWith(repo, adapter);
    const pdf = await makeScannedPdf(["unreadable scan"]);
    const result = await processEmail(mail("cloud-fail", [{ filename: "scan.pdf", mimeType: "application/pdf", content: pdf }]), ctx);
    expect(result.autoKind).toBe("missing_docs");
    expect(result.autoSent).toBe(false);
    expect(calls).toHaveLength(1); // uncertain outcome is never retried
    expect(usageRows(repo)[0]).toMatchObject({ status: "uncertain", customer_charge_minor: 0 });
    expect(repo.queuedOutbox(applicantIdOf(result))?.template_key).toBe("missing_documents");
    repo.db.close();
  });
});

describe("HTTP: authorization and acknowledgement over /ai-usage", () => {
  let repo: Repo;
  let server: Server;
  let base: string;
  let operatorOrgId: number;
  let tenantOrgId: number;
  let operatorId: number;
  let operator: { cookie: string; csrf: string };
  let tenantAdmin: { cookie: string; csrf: string };
  let tenantUser: { cookie: string; csrf: string };
  let demoAdmin: { cookie: string; csrf: string };

  async function setup(): Promise<void> {
    repo = new Repo(openDb(":memory:"));
    seedDefaults(repo);
    const home = repo.createOrganization({ name: "Operator Home", refPrefix: "OPH" });
    const tenant = repo.createOrganization({ name: "Tenant Workspace", refPrefix: "TNW" });
    operatorOrgId = home.id;
    tenantOrgId = tenant.id;
    repo.createStaff("operator", "Installation Operator", hashPassword("operator-pass-1"), "admin", false, home.id);
    repo.createStaff("tenantadmin", "Tenant Admin", hashPassword("tenant-pass-1"), "admin", false, tenant.id);
    repo.createStaff("tenantuser", "Tenant User", hashPassword("tenant-pass-2"), "user", false, tenant.id);
    repo.createStaff("demoadmin", "Demo Admin", hashPassword("tenant-pass-3"), "admin", true, tenant.id);
    operatorId = repo.getStaffByUsername("operator")!.id;
    repo.setPlatformAdmin(operatorId, true);
    const app = createApp({ repo, ctx: { repo, adapters: { vision: new MockVisionAdapter(), watcher: makeHeuristicWatcher(), sender: new MockSender() } } });
    await new Promise<void>((resolveListen) => { server = app.listen(0, "127.0.0.1", () => resolveListen()); });
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const op = await webLogin(base, "operator", "operator-pass-1");
    const ta = await webLogin(base, "tenantadmin", "tenant-pass-1");
    const tu = await webLogin(base, "tenantuser", "tenant-pass-2");
    const da = await webLogin(base, "demoadmin", "tenant-pass-3");
    expect(op.cookie).toBeTruthy();
    expect(ta.cookie).toBeTruthy();
    operator = { cookie: op.cookie, csrf: op.csrf };
    tenantAdmin = { cookie: ta.cookie, csrf: ta.csrf };
    tenantUser = { cookie: tu.cookie, csrf: tu.csrf };
    demoAdmin = { cookie: da.cookie, csrf: da.csrf };
  }

  async function teardown(): Promise<void> {
    server?.close();
    repo.db.close();
  }

  async function post(path: string, session: { cookie: string; csrf: string }, fields: Record<string, string>): Promise<Response> {
    return fetch(`${base}${path}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie: session.cookie },
      body: new URLSearchParams({ _csrf: session.csrf, ...fields }),
      redirect: "manual",
    });
  }

  const optInFields = {
    unclear_policy: "cloud_vision", failure_action: "request_clearer", vision_optin: "1",
    ack_version: CLOUD_VISION_DATA_SHARING_VERSION, ack_sha256: sha256(CLOUD_VISION_DATA_SHARING_TEXT), ack_accept: "1",
  };

  afterEach(async () => { if (server) await teardown(); });

  it("page shows the policy panel with current disclosure; opt-in authorization is enforced", async () => {
    await setup();
    const html = await (await fetch(`${base}/ai-usage`, { headers: { cookie: tenantAdmin.cookie } })).text();
    expect(html).toContain("Unreadable documents");
    expect(html).toContain(`Cloud Vision data-sharing ${CLOUD_VISION_DATA_SHARING_VERSION}`);
    expect(html).toContain("page images of that document are sent to Google Cloud Vision");
    expect(html).toContain('action="/ai-usage/unclear-policy"');

    // Non-admin, demo, and switched-operator attempts are all denied.
    expect((await post("/ai-usage/unclear-policy", tenantUser, optInFields)).status).toBe(403);
    expect([403, 302]).toContain((await post("/ai-usage/unclear-policy", demoAdmin, optInFields)).status);
    repo.setActiveOrganization(operatorId, tenantOrgId);
    expect((await post("/ai-usage/unclear-policy", operator, optInFields)).status).toBe(403);
    repo.setActiveOrganization(operatorId, operatorOrgId);
    expect(resolveUnclearDocumentPlan(repo, tenantOrgId).cloudAllowed).toBe(false);
  });

  it("bad acknowledgement hash and missing acceptance fail closed; valid opt-in records actor and time", async () => {
    await setup();
    const badHash = await post("/ai-usage/unclear-policy", tenantAdmin, { ...optInFields, ack_sha256: "0".repeat(64) });
    expect(badHash.status).toBe(302);
    expect(decodeURIComponent(badHash.headers.get("location") ?? "")).toMatch(/does not match the server copy/);
    expect(resolveUnclearDocumentPlan(repo, tenantOrgId).cloudAllowed).toBe(false);

    const { ack_accept: _omit, ...noAccept } = optInFields;
    const missing = await post("/ai-usage/unclear-policy", tenantAdmin, noAccept);
    expect(missing.status).toBe(302);
    expect(decodeURIComponent(missing.headers.get("location") ?? "")).toMatch(/Acknowledgement/);
    expect(resolveUnclearDocumentPlan(repo, tenantOrgId).cloudAllowed).toBe(false);

    const before = Date.now();
    const ok = await post("/ai-usage/unclear-policy", tenantAdmin, optInFields);
    expect(ok.status).toBe(302);
    const plan = resolveUnclearDocumentPlan(repo, tenantOrgId);
    expect(plan.cloudAllowed).toBe(true);
    expect(plan.effectiveAction).toBe("request_clearer");
    expect(plan.ack!.username).toBe("tenantadmin");
    expect(Date.parse(plan.ack!.acceptedAt)).toBeGreaterThanOrEqual(before - 5_000);
    const audit = repo.db.prepare("SELECT actor FROM audit_log WHERE event='cloud_vision_data_sharing_accepted'").all() as Array<{ actor: string }>;
    expect(audit.map((r) => r.actor)).toEqual(["tenantadmin"]);
  });

  it("platform credential route is platform-admin only and fail-closed without encryption", async () => {
    await setup();
    expect((await post("/platform/cloud-vision", tenantAdmin, { cloud_vision_api_key: "tenant-attempt" })).status).toBe(403);
    expect(repo.hasPlatformSecret("cloud_vision_api_key")).toBe(false);

    const ok = await post("/platform/cloud-vision", operator, { cloud_vision_api_key: "synthetic-vision-key" });
    expect(ok.status).toBe(302);
    expect(resolveCloudVisionApiKey(repo)).toBe("synthetic-vision-key");

    vi.stubEnv("SECRETS_ENCRYPTION_KEY", "");
    try {
      const refused = await post("/platform/cloud-vision", operator, { cloud_vision_api_key: "another-key" });
      expect(refused.status).toBe(400);
      expect(await refused.text()).toContain("Credential not saved");
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
