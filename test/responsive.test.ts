/**
 * OR-3 — responsive regression: no horizontal page scroll at any common
 * width, on every staff page, verified in REAL Chromium (playwright-core).
 * Skips with a clear reason when no browser binary is installed
 * (`npx playwright install chromium-headless-shell` + system libs). A manually
 * provisioned Chromium can be supplied with PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Server } from "http";
import { chromium, type Browser, type Page } from "playwright-core";
import { openDb } from "../src/db/db";
import { Repo } from "../src/db/repo";
import { seedDefaults } from "../src/db/seed";
import { hashPassword } from "../src/util/password";
import { createApp } from "../src/web/server";
import { MockSender, MockVisionAdapter, type PipelineContext } from "../src/pipeline/adapters";
import { makeHeuristicWatcher } from "../src/watcher";
import { configureTestOrganization } from "./helpers";

let server: Server;
let base = "";
let browser: Browser | null = null;
let page: Page | null = null;

beforeAll(async () => {
  const repo = new Repo(openDb(":memory:"));
  seedDefaults(repo);
  // A configured tenant, created before any account: list and case pages only
  // render real table content when the workspace has case types.
  configureTestOrganization(repo);
  repo.createStaff("boss", "Responsive Tester", hashPassword("responsive-pass-1"), "admin");
  repo.createStaff("officer", "Responsive Officer", hashPassword("responsive-pass-2"), "user");
  // One case and conversation so list/case/mail pages render real content.
  const responsiveCase = repo.createCase({
    emailAddress: "resp@example.org", threadId: "t-resp", organizationId: 1,
    fullName: "Responsive Test", caseTypeCode: "SERVICE_REQUEST",
  });
  repo.insertEmail({
    organization_id: 1, applicant_id: responsiveCase.id, message_id: "m-resp",
    thread_id: responsiveCase.thread_id, direction: "in", from_addr: responsiveCase.email_address,
    to_addr: "intake@example.org", subject: "Responsive conversation", body: "Synthetic browser fixture",
    category: null, auto: 0, at: new Date().toISOString(), attachments: [],
  });
  const ctx: PipelineContext = {
    repo,
    adapters: { vision: new MockVisionAdapter(), watcher: makeHeuristicWatcher(), sender: new MockSender() },
  };
  const app = createApp({ repo, ctx });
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
  } catch (e) {
    // Chromium unavailable (CI sandbox): say WHY loudly, then runtime-skip.
    console.warn(`responsive: chromium unavailable — ${(e as Error).message.split("\n")[0]}`);
    browser = null;
  }
  if (!browser) return;
  page = await (await browser.newContext()).newPage();
  await page.goto(`${base}/login`);
  await page.fill('input[name="username"]', "boss");
  await page.fill('input[name="password"]', "responsive-pass-1");
  await Promise.all([page.waitForNavigation(), page.click('button.btn')]);
  expect(await page.locator("html").getAttribute("data-theme")).toBe("light");
}, 60_000);

afterAll(async () => {
  await browser?.close();
  server?.close();
});

describe("OR-3: responsive layout", () => {
  it("no horizontal page scroll across staff pages, roles, themes and common widths", async (t) => {
    if (!page || !browser) { t.skip(); return; }
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(`admin: ${e.message}`));
    const widths = [1280, 1024, 768, 480, 360];
    const adminRoutes = ["/", "/applicants", "/mail", "/staff", "/config", "/settings", "/account", "/case/1"];
    const officerRoutes = ["/", "/cases", "/applicants", "/mail", "/compose", "/account", "/case/1"];
    const bad: string[] = [];

    const checkMatrix = async (target: Page, role: string, routes: string[]) => {
      target.on("pageerror", (e) => errors.push(`${role}: ${e.message}`));
      for (const theme of ["light", "dark"]) {
        await target.context().addCookies([{ name: "theme", value: theme, url: base, httpOnly: true, sameSite: "Lax" }]);
        for (const route of routes) {
          await target.goto(`${base}${route}`, { waitUntil: "networkidle" }).catch(() => undefined);
          const renderedTheme = await target.locator("html").getAttribute("data-theme");
          if (renderedTheme !== theme) bad.push(`${role}/${theme}${route} (theme=${renderedTheme})`);
          for (const width of widths) {
            await target.setViewportSize({ width, height: 900 });
            await target.waitForTimeout(60);
            const metrics = await target.evaluate(
              "(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }))()"
            ) as { sw: number; cw: number };
            if (metrics.sw > metrics.cw + 1) bad.push(`${role}/${theme}${route}@${width}px (${metrics.sw}>${metrics.cw})`);
          }
        }
      }
    };

    await checkMatrix(page, "admin", adminRoutes);

    const officerPage = await browser.newPage();
    await officerPage.goto(`${base}/login`);
    await officerPage.fill('input[name="username"]', "officer");
    await officerPage.fill('input[name="password"]', "responsive-pass-2");
    await Promise.all([officerPage.waitForNavigation(), officerPage.click('button.btn')]);
    expect(await officerPage.locator("html").getAttribute("data-theme")).toBe("light");
    await checkMatrix(officerPage, "officer", officerRoutes);

    expect(bad).toEqual([]);
    expect(errors).toEqual([]);
  }, 120_000);

  it("the Workflow Rules editor parses and opens its step form in Chromium", async (t) => {
    if (!browser) { t.skip(); return; }
    const target = await browser.newPage();
    const errors: string[] = [];
    target.on("pageerror", (error) => errors.push(error.message));
    try {
      await target.goto(`${base}/login`);
      await target.fill('input[name="username"]', "boss");
      await target.fill('input[name="password"]', "responsive-pass-1");
      await Promise.all([target.waitForNavigation(), target.click('button.btn')]);
      await target.goto(`${base}/config?tab=rules`, { waitUntil: "networkidle" });
      expect(errors).toEqual([]);
      await target.locator('[data-add="intake"]').first().click();
      expect(await target.locator("#flow-panel-form").isVisible()).toBe(true);
      expect(await target.locator("#fp-name").evaluate((element) => element === element.ownerDocument.activeElement)).toBe(true);
      expect(errors).toEqual([]);
    } finally {
      await target.close();
    }
  }, 60_000);

  it("case and mail conversations remain keyboard/no-JavaScript links", async (t) => {
    if (!browser) { t.skip(); return; }
    const context = await browser.newContext({ javaScriptEnabled: false, reducedMotion: "reduce" });
    const target = await context.newPage();
    try {
      await target.goto(`${base}/login`);
      await target.fill('input[name="username"]', "boss");
      await target.fill('input[name="password"]', "responsive-pass-1");
      await Promise.all([target.waitForNavigation(), target.click('form[action="/login"] button[type="submit"]')]);

      await target.goto(`${base}/cases`);
      const caseLink = target.locator('tbody tr[data-href] a.case-link[href^="/case/"]');
      expect.soft(await caseLink.count()).toBe(1);
      if (await caseLink.count()) {
        await caseLink.focus();
        await Promise.all([target.waitForNavigation(), target.keyboard.press("Enter")]);
        expect(target.url()).toContain("/case/1");
      }

      await target.goto(`${base}/mail?f=all`);
      const mailLink = target.locator("a.mail-thread-link");
      expect.soft(await mailLink.count()).toBe(1);
      if (await mailLink.count()) {
        await mailLink.focus();
        await Promise.all([target.waitForNavigation(), target.keyboard.press("Enter")]);
        expect(target.url()).toContain("/mail/thread/");
      }
    } finally {
      await context.close();
    }
  }, 60_000);
});
