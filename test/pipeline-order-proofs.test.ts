/**
 * Pipeline-order proofs at the real adapter boundaries.
 *
 * Email classification goes through the authenticated Settings routes, the
 * adapter rebuilt from the saved credential, and the real
 * classifyWithConfiguredCategories implementation. Only Google's HTTP
 * boundary is intercepted; unexpected external network access is blocked.
 *
 * PDF extraction uses real pdf.js and the shipped offline Tesseract model.
 * The Gemini SDK is real; only its outbound HTTP response is simulated.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDb } from "../src/db/db";
import { Repo } from "../src/db/repo";
import { seedDefaults } from "../src/db/seed";
import { AiCreditLedger } from "../src/ai/credits";
import { acceptWorkspaceAiCostDisclosure, AI_COST_DISCLOSURE_VERSION } from "../src/ai/workspace-ai";
import { hashPassword } from "../src/util/password";
import { createApp } from "../src/web/server";
import { loadConfig } from "../src/config";
import { processEmail } from "../src/pipeline";
import { buildAdapters, MockSender, MockVisionAdapter, type PipelineContext } from "../src/pipeline/adapters";
import { makeHeuristicWatcher } from "../src/watcher";
import type { VisionAdapter } from "../src/extraction/gemini";
import { extractAttachment } from "../src/extraction/extract";
import { ocrImage, shutdownOcr } from "../src/extraction/ocr";
import { makeScannedPdf, makeTextPdf } from "../src/simulation/pdfFactory";
import { configureTestOrganization, webLogin } from "./helpers";
import type { IncomingEmail } from "../src/types";

const TEST_GEMINI_KEY = "AIzaSyDUMMY0123456789FakeProofOnly987654321";
const TEST_MODEL = "gemini-3.8-flash";

function approvedTestAiPolicy(): string {
  const task = {
    provider: "gemini", model: TEST_MODEL, promptVersion: "proof-prompt-v1", pipelineVersion: "proof-pipeline-v1",
    customerCredits: 1, customerCreditCurrency: "KES", providerCurrency: "KES", worstCaseCostMinor: 10,
    maxInputBytes: 2_000_000, maxOutputTokens: 200, timeoutMs: 5_000,
  };
  return JSON.stringify({
    policy: {
      enabled: true, ownerApproved: true, providerPricesVerified: true, providerBudgetCurrency: "KES",
      maxProviderRequestsPerDay: 100, maxProviderRequestsPerOrganizationPerDay: 100,
      maxInputBytesPerDay: 20_000_000, maxOutputTokensPerDay: 200_000,
      maxConcurrentGlobal: 20, maxConcurrentPerOrganization: 10, maxDailyProviderSpendMinor: 100_000,
      tasks: { classify_intent: task, extract_unresolved_fields: task },
    },
    creditPolicy: { approved: true, allocationOrder: "expiry_then_included_then_purchased", currency: "KES" },
    providerPolicies: {
      gemini: { approved: true, purpose: "synthetic HTTP-boundary pipeline proof", effectiveDate: "2026-12-12", termsVersion: "synthetic-test-v1", zeroDataRetention: true },
    },
  });
}

type GeminiReplyMode = "probe" | "complaint" | "http_failure" | "off_list" | "vision";
interface GeminiHttpCall {
  url: string;
  apiKey: string | null;
  prompt: string;
}

let replyMode: GeminiReplyMode = "probe";
let geminiCalls: GeminiHttpCall[] = [];
let executionOrder: string[] = [];
let ocrResults: Array<string | null> = [];
let originalGeminiEnv: string | undefined;
let originalGeminiModelEnv: string | undefined;
let originalModeEnv: string | undefined;
let originalAiPolicyEnv: string | undefined;
let server: ReturnType<ReturnType<typeof createApp>["listen"]> | null = null;
let base = "";
let repo: Repo;
let extractionRepos: Repo[] = [];
let ctx: PipelineContext;
let admin: { cookie: string; csrf: string; status: number };

function responseWithText(text: string, status = 200): Response {
  return new Response(JSON.stringify({
    candidates: [{ content: { parts: [{ text }] }, finishReason: "STOP", index: 0 }],
  }), { status, headers: { "content-type": "application/json" } });
}

/** Intercept only the actual Gemini SDK's HTTP request. Local Express login
 *  requests pass through; every other external request is rejected. */
function installGeminiHttpBoundary(): void {
  const networkFetch = globalThis.fetch.bind(globalThis);
  vi.stubGlobal("fetch", (async (input: any, init?: any) => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(rawUrl);
    if (url.hostname === "generativelanguage.googleapis.com") {
      let body: any = {};
      try {
        body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
      } catch {
        body = {};
      }
      const prompt = (body.contents ?? [])
        .flatMap((content: any) => content.parts ?? [])
        .map((part: any) => typeof part.text === "string" ? part.text : "")
        .filter(Boolean)
        .join("\n");
      const headers = new Headers(init?.headers);
      geminiCalls.push({ url: url.toString(), apiKey: headers.get("x-goog-api-key"), prompt });
      executionOrder.push("gemini:http");

      if (/Reply with the single word OK/i.test(prompt) || replyMode === "probe") {
        return responseWithText("OK");
      }
      if (replyMode === "http_failure") {
        return new Response(JSON.stringify({ error: { code: 503, message: "synthetic Gemini outage", status: "UNAVAILABLE" } }), {
          status: 503, statusText: "Service Unavailable", headers: { "content-type": "application/json" },
        });
      }
      if (replyMode === "off_list") {
        return responseWithText(JSON.stringify({ label: "approve_everything", confidence: 0.99 }));
      }
      if (replyMode === "vision") {
        return responseWithText(JSON.stringify({
          document_type: "request_form",
          text: "SERVICE REQUEST FORM\nNAME: GEMINI READER",
          fields: { name: "GEMINI READER" },
          confidence: "medium",
        }));
      }
      return responseWithText(JSON.stringify({ label: "complaint", confidence: 0.92 }));
    }
    if (["127.0.0.1", "localhost", "::1"].includes(url.hostname)) {
      return networkFetch(input, init);
    }
    throw new Error(`Blocked unexpected external network request in proof test: ${url.origin}`);
  }) as typeof fetch);
}

async function post(path: string, body: Record<string, string>): Promise<Response> {
  return fetch(`${base}${path}`, {
    method: "POST",
    headers: { cookie: admin.cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ _csrf: admin.csrf, ...body }).toString(),
    redirect: "manual",
  });
}

async function createAuthenticatedSettingsApp(): Promise<void> {
  process.env.MODE = "live";
  repo = new Repo(openDb(":memory:"));
  seedDefaults(repo);
  configureTestOrganization(repo);
  new AiCreditLedger(repo.db, {
    approved: true, allocationOrder: "expiry_then_included_then_purchased", currency: "KES",
  }).grant({
    organizationId: 1, businessKey: "proof-ai-credit-grant", credits: 1_000, currency: "KES",
    sourceType: "included", actor: { kind: "system" },
  });
  repo.createStaff("proof-admin", "Proof Admin", hashPassword("proof-admin-pass-1"), "admin");
  // The model key is installation-wide and platform-only now.
  repo.setPlatformAdmin(repo.getStaffByUsername("proof-admin")!.id, true);
  // Workspace AI is opt-in: the proof workspace's admin has accepted the
  // current extra-cost disclosure, so the gateway may dispatch for org 1.
  acceptWorkspaceAiCostDisclosure(repo, 1,
    { staffId: repo.getStaffByUsername("proof-admin")!.id, username: "proof-admin" },
    AI_COST_DISCLOSURE_VERSION, true);
  ctx = {
    repo,
    adapters: { vision: new MockVisionAdapter(), watcher: makeHeuristicWatcher(), sender: new MockSender() },
  };
  server = createApp({ repo, ctx }).listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server!.once("listening", resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  admin = await webLogin(base, "proof-admin", "proof-admin-pass-1");
  expect(admin.status).toBe(302);
}

async function configureThroughSettings(): Promise<void> {
  for (const [key, label] of [
    ["general_enquiry", "General enquiry"],
    ["complaint", "Complaint"],
    ["other", "Other"],
  ]) {
    const result = await post("/settings/categories/create", { key, label });
    expect(result.status).toBe(302);
  }
  const saved = await post("/settings/gemini", { gemini_api_key: TEST_GEMINI_KEY, gemini_model: TEST_MODEL });
  expect(saved.status).toBe(302);
  expect(decodeURIComponent(saved.headers.get("location") ?? "")).toMatch(/credential saved/i);
  expect(repo.getSecret("gemini_api_key", 1)).toBe(TEST_GEMINI_KEY);
  expect(ctx.adapters.categorizer).toBeTypeOf("function");
  expect(geminiCalls).toHaveLength(0); // saving a key never makes a billable probe call
}

function addComplaintIntakeRule(decision: "create" | "ignore", auditCode: string): void {
  const service = repo.getCaseType("SERVICE_REQUEST", 1)!;
  repo.saveWorkflowRule({
    organizationId: 1,
    caseTypeId: service.id,
    kind: "intake",
    name: `Proof ${auditCode}`,
    position: 0,
    conditions: [{ field: "category", op: "in", values: ["complaint"] }],
    action: { decision, audit_code: auditCode },
  });
}

function testMail(id: string, subject = "Service request about our account"): IncomingEmail {
  return {
    id,
    threadId: `thread-${id}`,
    from: `${id}@example.test`,
    fromName: "Proof Sender",
    subject,
    body: "Please advise on our service request.",
    receivedAt: "2026-10-03T00:00:00.000Z",
    organizationId: 1,
    caseTypeCode: "SERVICE_REQUEST",
    attachments: [],
  };
}

function chronologicalCaseAudit(applicantId: number) {
  return repo.auditForApplicant(applicantId).reverse();
}

beforeEach(() => {
  extractionRepos = [];
  originalGeminiEnv = process.env.GEMINI_API_KEY;
  originalGeminiModelEnv = process.env.GEMINI_MODEL;
  originalModeEnv = process.env.MODE;
  originalAiPolicyEnv = process.env.AI_RUNTIME_POLICY_JSON;
  delete process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_MODEL;
  process.env.MODE = "live";
  process.env.AI_RUNTIME_POLICY_JSON = approvedTestAiPolicy();
  replyMode = "probe";
  geminiCalls = [];
  executionOrder = [];
  ocrResults = [];
  installGeminiHttpBoundary();
});

afterEach(async () => {
  vi.unstubAllGlobals();
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = null;
  await shutdownOcr();
  for (const proofRepo of extractionRepos) proofRepo.db.close();
  if (originalGeminiEnv === undefined) delete process.env.GEMINI_API_KEY;
  else process.env.GEMINI_API_KEY = originalGeminiEnv;
  if (originalGeminiModelEnv === undefined) delete process.env.GEMINI_MODEL;
  else process.env.GEMINI_MODEL = originalGeminiModelEnv;
  if (originalModeEnv === undefined) delete process.env.MODE;
  else process.env.MODE = originalModeEnv;
  if (originalAiPolicyEnv === undefined) delete process.env.AI_RUNTIME_POLICY_JSON;
  else process.env.AI_RUNTIME_POLICY_JSON = originalAiPolicyEnv;
});

describe("Gemini-first email categorization through authenticated Settings", () => {
  it("ignores an environment-only API key across adapters, classification, and key removal", async () => {
    process.env.GEMINI_API_KEY = TEST_GEMINI_KEY;
    process.env.MODE = "live";
    await createAuthenticatedSettingsApp();

    // Neither the server's boot-time rebuild nor CLI adapter construction may
    // treat the process environment as a secret source.
    expect(ctx.adapters.vision.constructor.name).toBe("MockVisionAdapter");
    const envAdapters = buildAdapters(loadConfig(), new MockSender(), repo);
    expect(envAdapters.vision.constructor.name).toBe("MockVisionAdapter");
    expect(envAdapters.categorizer).toBeUndefined();
    for (const [key, label] of [["general_enquiry", "General enquiry"], ["complaint", "Complaint"], ["other", "Other"]]) {
      await post("/settings/categories/create", { key, label });
    }

    const result = await processEmail(testMail("proof-environment-key"), ctx);
    expect(result.category).toBe("general_enquiry"); // deterministic classifier, not the env-key-backed fake Gemini answer
    expect(geminiCalls).toHaveLength(0);
    expect(repo.auditForApplicant(result.applicantId!).some((row) => row.event === "email_classifier_gemini" && row.detail.includes("outcome=not_configured"))).toBe(true);

    // The same key becomes active only after it is deliberately saved in the
    // secret store. Removing that secret must not fall back to the still-set env.
    const saved = await post("/settings/gemini", { gemini_api_key: TEST_GEMINI_KEY, gemini_model: TEST_MODEL });
    expect(decodeURIComponent(saved.headers.get("location") ?? "")).toMatch(/credential saved/i);
    expect(ctx.adapters.vision.constructor.name).toBe("BudgetedVisionAdapter");
    expect(geminiCalls).toHaveLength(0); // saving the credential does not make a provider request

    const cleared = await post("/settings/gemini", { clear: "1" });
    expect(decodeURIComponent(cleared.headers.get("location") ?? "")).toContain("falls back to text/OCR only");
    expect(repo.getSecret("gemini_api_key", 1)).toBe("");
    expect(ctx.adapters.vision.constructor.name).toBe("MockVisionAdapter");
    expect(geminiCalls).toHaveLength(0); // no environment-key fallback after removal
  });

  it("uses the saved real adapter before intake matching; audit records the model result", async () => {
    await createAuthenticatedSettingsApp();
    await configureThroughSettings();
    addComplaintIntakeRule("create", "proof_gemini_complaint_route");
    replyMode = "complaint";

    const result = await processEmail(testMail("proof-category-success"), ctx);
    expect(result.skipped).toBeFalsy();
    expect(result.category).toBe("complaint");
    const categoryCalls = geminiCalls.filter((call) => !/Reply with the single word OK/i.test(call.prompt));
    expect(categoryCalls).toHaveLength(1);
    expect(categoryCalls[0].apiKey).toBe(TEST_GEMINI_KEY);
    expect(categoryCalls[0].url).toContain("/models/gemini-3.8-flash:generateContent");
    expect(categoryCalls[0].prompt).toContain('["general_enquiry","complaint","other"]');

    const audit = chronologicalCaseAudit(result.applicantId!);
    const classifierAt = audit.findIndex((row) => row.event === "email_classifier_gemini" && row.detail.includes("message_id=proof-category-success"));
    const ruleAt = audit.findIndex((row) => row.event === "proof_gemini_complaint_route");
    expect(classifierAt).toBeGreaterThanOrEqual(0);
    expect(audit[classifierAt].detail).toContain("outcome=returned; label=complaint; confidence=0.92");
    expect(ruleAt).toBeGreaterThan(classifierAt); // rule selected using Gemini's complaint label
    expect(audit.some((row) => row.event === "email_classifier_fallback" && row.detail.includes("message_id=proof-category-success"))).toBe(false);
    expect(audit.find((row) => row.event === "email_labelled")!.detail).toContain("source=gemini");
  });

  it.each([
    ["http_failure", "outcome=failed", "label=general_enquiry"],
    ["off_list", "outcome=failed; reason=Gemini request failed: AI task did not return a result (no_valid_result)", "label=general_enquiry"],
  ] as const)("runs the regex fallback only after Gemini %s", async (mode, geminiAudit, fallbackAudit) => {
    await createAuthenticatedSettingsApp();
    await configureThroughSettings();
    addComplaintIntakeRule("create", "proof_gemini_complaint_route");
    replyMode = mode;

    const messageId = `proof-category-${mode}`;
    const result = await processEmail(testMail(messageId), ctx);
    expect(result.skipped).toBeFalsy();
    expect(result.category).toBe("general_enquiry");
    const audit = chronologicalCaseAudit(result.applicantId!);
    const geminiAt = audit.findIndex((row) => row.event === "email_classifier_gemini" && row.detail.includes(`message_id=${messageId}`));
    const fallbackAt = audit.findIndex((row) => row.event === "email_classifier_fallback" && row.detail.includes(`message_id=${messageId}`));
    const routeAt = audit.findIndex((row) => row.event === "proof_gemini_complaint_route");
    expect(geminiAt).toBeGreaterThanOrEqual(0);
    expect(audit[geminiAt].detail).toContain(geminiAudit);
    expect(fallbackAt).toBeGreaterThan(geminiAt);
    expect(audit[fallbackAt].detail).toContain(fallbackAudit);
    expect(routeAt).toBe(-1); // fallback category did not match the complaint rule
  });

  it("classifies before an intake rule is allowed to park the message", async () => {
    await createAuthenticatedSettingsApp();
    await configureThroughSettings();
    addComplaintIntakeRule("ignore", "proof_gemini_complaint_park");
    replyMode = "complaint";

    const messageId = "proof-classify-before-park";
    const result = await processEmail(testMail(messageId, "Park only after Gemini classifies me"), ctx);
    expect(result.skipped).toBe(true);
    const audit = repo.recentAudit(100).reverse();
    const geminiAt = audit.findIndex((row) => row.event === "email_classifier_gemini" && row.detail.includes(`message_id=${messageId}`));
    const parkAt = audit.findIndex((row) => row.event === "proof_gemini_complaint_park");
    expect(geminiCalls.filter((call) => !/Reply with the single word OK/i.test(call.prompt))).toHaveLength(1);
    expect(geminiAt).toBeGreaterThanOrEqual(0);
    expect(audit[geminiAt].detail).toContain("outcome=returned; label=complaint");
    expect(parkAt).toBeGreaterThan(geminiAt);
  });
});

async function gatewayVision(): Promise<VisionAdapter> {
  const proofRepo = new Repo(openDb(":memory:"));
  extractionRepos.push(proofRepo);
  seedDefaults(proofRepo);
  const { organizationId } = configureTestOrganization(proofRepo);
  proofRepo.setSecret("gemini_api_key", TEST_GEMINI_KEY, 1);
  // Opted-in workspace (see createAuthenticatedSettingsApp).
  const proofStaff = proofRepo.createStaffAndReturn("proof-vision-admin", "Proof Vision Admin", hashPassword("proof-vision-pass-1"), "admin", organizationId);
  acceptWorkspaceAiCostDisclosure(proofRepo, organizationId,
    { staffId: proofStaff.id, username: "proof-vision-admin" }, AI_COST_DISCLOSURE_VERSION, true);
  new AiCreditLedger(proofRepo.db, {
    approved: true, allocationOrder: "expiry_then_included_then_purchased", currency: "KES",
  }).grant({
    organizationId, businessKey: "proof-extraction-credits", credits: 1_000, currency: "KES",
    sourceType: "included", actor: { kind: "system" },
  });
  return buildAdapters(loadConfig(), new MockSender(), proofRepo).vision;
}

describe("PDF text, real offline OCR, then bounded gateway vision fallback", () => {
  const trackedRealOcr = async (image: Buffer, ext?: "png" | "jpg"): Promise<string | null> => {
    executionOrder.push("ocr:start");
    const text = await ocrImage(image, ext);
    ocrResults.push(text);
    executionOrder.push("ocr:complete");
    return text;
  };

  it("accepts good embedded PDF text without invoking OCR or Gemini", async () => {
    replyMode = "vision";
    const pdf = await makeTextPdf(["SERVICE REQUEST FORM", "NAME: ALICE EXAMPLE", "CONSENT: YES"]);
    const result = await extractAttachment(
      { filename: "digital.pdf", mimeType: "application/pdf", content: pdf },
      { vision: await gatewayVision(), ocr: trackedRealOcr, organizationId: 1 }
    );
    expect(result.method).toBe("pdf_text");
    expect(result.text).toContain("ALICE EXAMPLE");
    expect(executionOrder).toEqual([]);
    expect(ocrResults).toEqual([]);
    expect(geminiCalls).toEqual([]);
  });

  it("reads a scanned, image-only PDF with the actual local Tesseract OCR before Gemini", async () => {
    replyMode = "vision";
    const pdf = await makeScannedPdf(["SERVICE REQUEST FORM", "NAME: ALICE EXAMPLE", "CONSENT: YES"]);
    const result = await extractAttachment(
      { filename: "scanned.pdf", mimeType: "application/pdf", content: pdf },
      { vision: await gatewayVision(), ocr: trackedRealOcr, organizationId: 1 }
    );
    expect(result.method).toBe("ocr");
    expect(result.text).toContain("SERVICE REQUEST FORM");
    expect(result.text).toContain("ALICE EXAMPLE");
    expect(executionOrder).toContain("ocr:start");
    expect(executionOrder.at(-1)).toBe("ocr:complete");
    expect(ocrResults.some((text) => text?.includes("ALICE EXAMPLE"))).toBe(true);
    expect(geminiCalls).toEqual([]); // good OCR ends the chain before Gemini
  });

  it("runs real OCR on an unreadable scan, then makes the Gemini SDK HTTP call last", async () => {
    replyMode = "vision";
    const pdf = await makeScannedPdf([]); // blank scanned page: real Tesseract returns no usable text
    const result = await extractAttachment(
      { filename: "unreadable-scan.pdf", mimeType: "application/pdf", content: pdf },
      { vision: await gatewayVision(), visionProvider: "generative", ocr: trackedRealOcr, organizationId: 1 }
    );
    expect(executionOrder.filter((event) => event === "ocr:start").length).toBeGreaterThan(0);
    expect(executionOrder.filter((event) => event === "ocr:complete").length).toBeGreaterThan(0);
    expect(ocrResults.every((text) => !text?.trim())).toBe(true); // actual local OCR found no usable text
    expect(geminiCalls).toHaveLength(1);
    const geminiAt = executionOrder.indexOf("gemini:http");
    const lastOcrAt = executionOrder.lastIndexOf("ocr:complete");
    expect(geminiAt).toBeGreaterThan(lastOcrAt);
    expect(result.method).toBe("gemini_vision");
    expect(result.text).toContain("GEMINI READER");
    expect(geminiCalls[0].apiKey).toBe(TEST_GEMINI_KEY);
    expect(geminiCalls[0].prompt).toContain("Read visible text and fields only");
  });
});
