/**
 * Real-browser flow with a clearly labelled FAKE provider. The test performs a
 * real login and form submission when a Chromium binary is available. It skips
 * with an explicit reason only when the sandbox/CI has no browser executable
 * (install with `npx playwright install chromium-headless-shell` or set
 * PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH). No live model or sender is used.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Server } from "http";
import { chromium, type Browser, type Page } from "playwright-core";
import { freshRepo } from "./helpers";
import { grantCredits, testRuntime, testTask } from "./agent1-helpers";
import { hashPassword } from "../src/util/password";
import { createApp } from "../src/web/server";
import { MockSender, MockVisionAdapter, type PipelineContext } from "../src/pipeline/adapters";
import { makeHeuristicWatcher } from "../src/watcher";
import type { AiProviderCall, AiProviderExecutor, AiProviderResult } from "../src/ai/gateway";
import { WorkflowVersionRepository, type WorkflowDefinition } from "../src/ai/workflow";
import { workflowReferencesForRepo } from "../src/ai/workflow-references";
import type { Repo } from "../src/db/repo";

const PASSWORD = "agent1-browser-pass";

const provider: AiProviderExecutor = async (call: AiProviderCall): Promise<AiProviderResult> => {
  const input = call.input as Record<string, unknown>;
  const facts = (input.facts ?? {}) as Record<string, unknown>;
  return {
    output: {
      draft: `Hello ${String(facts.contactName ?? "Contact")},\n\nCase reference ${String(facts.caseRef ?? "")}. Current stage: ${String(facts.statusLabel ?? "")}.\n\n${String(facts.institution ?? "")}`,
      abstain: false,
    },
    usage: { inputTokens: 20, outputTokens: 10, actualCostMinor: 2, costCurrency: "KES" },
  };
};

let repo: Repo;
let sender: MockSender;
let server: Server;
let browser: Browser | null = null;
let page: Page | null = null;
let base = "";
let caseId = 0;
let workflowVersion = 0;

beforeAll(async () => {
  repo = freshRepo();
  const orgId = repo.onlyOrganizationId()!;
  repo.createStaffAndReturn("agent1-browser-admin", "Browser Admin", hashPassword(PASSWORD), "admin", orgId);
  const applicant = repo.createCase({
    emailAddress: "browser-flow@example.test", threadId: "browser-flow-thread", organizationId: orgId,
    fullName: "Browser Contact", caseTypeCode: "SERVICE_REQUEST",
  });
  caseId = applicant.id;
  repo.insertEmail({
    applicant_id: caseId, message_id: "browser-flow-message", thread_id: applicant.thread_id,
    direction: "in", from_addr: applicant.email_address, to_addr: "intake@example.test",
    subject: "Browser flow", body: "Please provide a status update", category: null, auto: 0,
    at: new Date().toISOString(), attachments: [],
  });
  const definition: WorkflowDefinition = {
    schemaVersion: "workflow-rules-v1",
    name: "Browser activation proof",
    conflictPolicy: "review",
    rules: [{
      name: "Route browser intake to review", priority: 0, kind: "intake", caseTypeCode: null,
      conditions: [{ field: "always", value: true }], actions: [{ kind: "review" }],
    }],
  };
  workflowVersion = new WorkflowVersionRepository(repo.db).saveDraft({
    organizationId: orgId, definition, references: workflowReferencesForRepo(repo, orgId), actor: "browser-test",
  }).version;
  const runtime = testRuntime(repo, { draft_reply: testTask() }, new Map([["test-provider", provider]]));
  grantCredits(runtime, orgId, 50);
  sender = new MockSender(true);
  const ctx: PipelineContext = { repo, adapters: { vision: new MockVisionAdapter(), watcher: makeHeuristicWatcher(), sender } };
  const app = createApp({ repo, ctx });
  ctx.adapters.aiRuntime = runtime;
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
    browser = await chromium.launch(executablePath ? {
      executablePath,
      args: ["--no-sandbox", "--disable-dev-shm-usage"],
    } : {});
  } catch (error) {
    console.warn(`agent1-browser: Chromium unavailable — ${(error as Error).message.split("\n")[0]}. Install a browser binary or set PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH.`);
    browser = null;
  }
  if (browser) page = await (await browser.newContext()).newPage();
}, 60_000);

afterAll(async () => {
  await browser?.close();
  if (server?.listening) await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  repo?.db.close();
});

describe("Agent 1 browser flow (FAKE PROVIDER)", () => {
  it("creates a human-approval AI draft without sending or approving", async (t) => {
    if (!page || !browser) {
      // Documented environment limitation: no Chromium binary in this sandbox.
      t.skip();
      return;
    }
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`${base}/login`);
    await page.fill('input[name="username"]', "agent1-browser-admin");
    await page.fill('input[name="password"]', PASSWORD);
    await Promise.all([page.waitForNavigation(), page.click("button.btn")]);
    await page.goto(`${base}/case/${caseId}`);
    expect(await page.locator("#ai-reply").count()).toBe(1);
    expect(await page.locator("#ai-reply").innerText()).toContain("FAKE PROVIDER");
    await page.selectOption('#ai-reply select[name="template_key"]', "status_answer");
    await Promise.all([
      page.waitForNavigation(),
      page.click('#ai-reply button:has-text("Create AI draft for human review")'),
    ]);
    const html = await page.content();
    expect(html).toContain("AI-generated draft saved for human approval");
    expect(html).toContain("Draft held for approval");
    expect(html).toContain("not sent");
    expect(html).not.toContain("Reply sent");
    expect(errors).toEqual([]);
    expect(sender.sent).toHaveLength(0);
    const draft = repo.queuedOutbox(caseId)!;
    expect(draft.needs_approval).toBe(1);
    expect(draft.source_ai_operation_id).toBeTruthy();

    // A second real-browser flow: explicit activation of an immutable version.
    // This changes live rules only; it never sends mail.
    await page.goto(`${base}/ai-workflows`);
    expect(await page.locator("#workflow-activation").count()).toBe(1);
    await page.selectOption('#workflow-activation select[name="version"]', String(workflowVersion));
    await page.check('#workflow-activation input[name="explicit_approval"]');
    await Promise.all([
      page.waitForNavigation(),
      page.click('#workflow-activation button:has-text("Activate selected version")'),
    ]);
    const workflowsHtml = await page.content();
    expect(workflowsHtml).toContain("activated transactionally");
    expect(workflowsHtml).toContain("Preview never sends");
    expect(Number((repo.db.prepare("SELECT COUNT(*) AS n FROM workflow_rules WHERE source_workflow_version_id IS NOT NULL").get() as { n: number }).n)).toBe(1);
    expect(sender.sent).toHaveLength(0);
    expect(errors).toEqual([]);
  }, 60_000);
});
