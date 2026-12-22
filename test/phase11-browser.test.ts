/**
 * Phase 11 — real-browser verification for the redesign (REDESIGN-PROMPT.md).
 *
 * Skips itself unless PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH points at a Chromium
 * binary — the same contract `agent1-browser` uses. For the @sparticuz build,
 * run with the extracted shared libraries on the loader path:
 *
 *   LD_LIBRARY_PATH=/tmp/al2023/lib \
 *   PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/tmp/chromium \
 *   npx vitest run test/phase11-browser.test.ts
 *
 * What it proves, per the definition of done:
 *  - the 12-combination matrix (admin/officer × desktop/360px × paper,
 *    obsidian, ember) renders Overview and Cases with the right data-mode,
 *    no accidental horizontal overflow, and no console/page/network errors;
 *  - every inventory route loads for the role that may see it, the officer
 *    header never links admin-only destinations, and /platform stays
 *    platform-admin-only;
 *  - the interactions work in a real engine: mode switch (POST /theme +
 *    ars-mode4 persistence), command palette (Ctrl/Cmd-K), header search
 *    handing off to the palette, overview ring pinning, the register's
 *    debounced filter, and the notices "mark every notice as read".
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Server } from "http";
import type { AddressInfo } from "node:net";
import { webLogin, configureTestOrganization, docLines } from "./helpers";
import { mustProcessed } from "./harness";
import { openDb } from "../src/db/db";
import { Repo } from "../src/db/repo";
import { seedDefaults } from "../src/db/seed";
import { MockSender, MockVisionAdapter, type PipelineContext } from "../src/pipeline/adapters";
import { makeHeuristicWatcher } from "../src/watcher";
import { processEmail } from "../src/pipeline";
import { createApp } from "../src/web/server";
import { makeTextPdf } from "../src/simulation/pdfFactory";
import { hashPassword } from "../src/util/password";
import type { IncomingEmail } from "../src/types";
import { chromium, type Browser, type Page } from "playwright-core";

// The project's tsconfig is server-side (no DOM lib). These ambient names are
// only ever referenced inside page.evaluate callbacks, which run in Chromium —
// the declarations exist purely so the callbacks type-check.
declare const document: any;
declare const localStorage: any;

const EXECUTABLE = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
const MODES = ["paper", "obsidian", "ember"] as const;
const ROLES = ["admin", "officer"] as const;
const VIEWPORTS = { desktop: { width: 1280, height: 900 }, mobile: { width: 360, height: 740 } } as const;

let server: Server;
let base = "";
let repo: Repo;
let caseId = 0;
let threadKey = "";
let adminCookie = "";
let officerCookie = "";
let browser: Browser;

/** Console errors, page crashes and real (non-aborted) request failures. */
type Fault = string;
function watch(page: Page, faults: Fault[], label: string): void {
  page.on("console", (msg) => {
    if (msg.type() === "error") faults.push(`${label} console: ${msg.text()}`);
  });
  page.on("pageerror", (err) => faults.push(`${label} pageerror: ${err.message}`));
  page.on("requestfailed", (req) => {
    const reason = req.failure()?.errorText ?? "";
    if (!reason.includes("ERR_ABORTED")) faults.push(`${label} requestfailed: ${req.url()} ${reason}`);
  });
}

async function openPage(opts: {
  cookie: string;
  mode: (typeof MODES)[number];
  viewport: { width: number; height: number };
  path: string;
  faults: Fault[];
  label: string;
}): Promise<Page> {
  const context = await browser.newContext({ viewport: opts.viewport });
  const eq = opts.cookie.indexOf("=");
  await context.addCookies([
    { name: opts.cookie.slice(0, eq), value: opts.cookie.slice(eq + 1), url: base },
    { name: "theme", value: opts.mode, url: base },
  ]);
  const page = await context.newPage();
  watch(page, opts.faults, opts.label);
  const res = await page.goto(`${base}${opts.path}`, { waitUntil: "load", timeout: 30_000 });
  expect(res?.status(), `${opts.label} status`).toBe(200);
  await page.waitForTimeout(150);
  return page;
}

/** The two invariants every matrix combination must satisfy. */
async function assertHealthy(page: Page, label: string, mode: string): Promise<void> {
  expect(await page.getAttribute("html", "data-mode"), `${label} data-mode`).toBe(mode);
  const m = await page.evaluate(() => {
    const client = document.documentElement.clientWidth;
    const wide: string[] = [];
    if (document.documentElement.scrollWidth > client + 1) {
      for (const el of Array.from(document.querySelectorAll("*")) as any[]) {
        const r = el.getBoundingClientRect();
        if (r.right > client + 1 || el.scrollWidth > client + 1) {
          const cls = typeof el.className === "string" && el.className ? "." + el.className.split(/\s+/).slice(0, 3).join(".") : "";
          wide.push(`${el.tagName.toLowerCase()}${cls} right=${Math.round(r.right)} sw=${el.scrollWidth}`);
          if (wide.length >= 8) break;
        }
      }
    }
    return {
      scroll: document.documentElement.scrollWidth,
      client,
      body: document.body.scrollWidth,
      wide,
    };
  });
  expect(
    m.scroll,
    `${label} horizontal overflow (doc ${m.scroll} > ${m.client})\n${m.wide.join("\n")}`
  ).toBeLessThanOrEqual(m.client + 1);
  expect(m.body, `${label} horizontal overflow (body)`).toBeLessThanOrEqual(m.client + 1);
}

beforeAll(async () => {
  const db = openDb(":memory:");
  repo = new Repo(db);
  seedDefaults(repo);
  configureTestOrganization(repo);
  repo.createStaff("admin", "System Administrator", hashPassword("admin123"), "admin");
  const officer = repo.createStaffAndReturn("officer", "Case Officer", hashPassword("officer123"), "user", 1);
  const sender = new MockSender(true);
  const ctx: PipelineContext = {
    repo,
    adapters: { vision: new MockVisionAdapter(), watcher: makeHeuristicWatcher(), sender },
  };

  const atts = await Promise.all(
    [
      ["r-form.pdf", "request_form"],
      ["r-id.pdf", "id"],
    ].map(async ([fn, dt]) => ({
      filename: fn,
      mimeType: "application/pdf",
      content: await makeTextPdf(docLines(dt, { name: "PHASE ELEVEN CONTACT" })),
    }))
  );
  const mkEmail = (id: string, from: string, receivedAt: string): IncomingEmail =>
    ({
      id,
      threadId: `t-${id}`,
      from,
      fromName: "Phase 11",
      subject: "Service request documents",
      body: "Please find my request form and identity document attached.\nConsent: yes",
      organizationId: 1,
      caseTypeCode: "SERVICE_REQUEST",
      receivedAt,
      attachments: atts,
    }) as IncomingEmail;
  mustProcessed(await processEmail(mkEmail("p11-1", "p11-fresh@example.org", new Date().toISOString()), ctx));
  const twoDaysAgo = new Date(Date.now() - 48 * 3600 * 1000).toISOString();
  mustProcessed(await processEmail(mkEmail("p11-2", "p11-stale@example.org", twoDaysAgo), ctx));
  db.prepare("UPDATE applicants SET created_at = ? WHERE email_address = ?").run(twoDaysAgo, "p11-stale@example.org");
  caseId = (db.prepare("SELECT id FROM applicants ORDER BY id LIMIT 1").get() as { id: number }).id;
  threadKey = "t-p11-1";

  // One unread notice so the bell pip and the mark-as-read action render.
  const admin = repo.getStaffByUsername("admin")!;
  repo.notify("phase11", "Phase 11 verification notice", null, admin.id, 1, 0);

  const app = createApp({ repo, ctx });
  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => resolve());
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const [a, o] = await Promise.all([
    webLogin(base, "admin", "admin123"),
    webLogin(base, "officer", "officer123"),
  ]);
  expect([a.status, o.status]).toEqual([302, 302]);
  adminCookie = a.cookie;
  officerCookie = o.cookie;

  browser = await chromium.launch({
    executablePath: EXECUTABLE,
    args: ["--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage"],
  });
  expect(officer.role).toBe("user");
}, 180_000);

afterAll(async () => {
  await browser?.close();
  if (server?.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
  repo?.db.close();
});

describe.skipIf(!EXECUTABLE)("phase 11 — real browser verification", () => {
  it(
    "12-combination matrix: Overview and Cases stay healthy in every role × viewport × mode",
    async () => {
      const faults: Fault[] = [];
      for (const role of ROLES) {
        const cookie = role === "admin" ? adminCookie : officerCookie;
        for (const [vpName, viewport] of Object.entries(VIEWPORTS)) {
          for (const mode of MODES) {
            const label = `${role}/${vpName}/${mode}`;
            for (const path of ["/", "/cases", "/applicants"]) {
              const page = await openPage({ cookie, mode, viewport, path, faults, label: `${label}${path}` });
              await assertHealthy(page, `${label}${path}`, mode);
              // The floating shell and the page itself both have to be there.
              expect(await page.locator(".arsheader").count(), `${label}${path} header`).toBeGreaterThan(0);
              expect(await page.locator("main#main-content").count(), `${label}${path} main`).toBeGreaterThan(0);
              await page.context().close();
            }
          }
        }
      }
      expect(faults, `browser faults:\n${faults.join("\n")}`).toEqual([]);
    },
    600_000
  );

  it(
    "every inventory route loads for its role, with admin destinations officer-invisible",
    async () => {
      const faults: Fault[] = [];
      const officerRoutes = [
        "/", "/cases", "/applicants", "/queue", "/mail", "/compose", "/scheduled", "/followups",
        "/contacts", "/campaigns", "/knowledge", "/analytics", "/departments", "/routing",
        "/workflows", "/education", "/ops-status", "/notifications/centre", "/help",
        `/case/${caseId}`, `/case/${caseId}/replay`, `/mail/thread/${encodeURIComponent(threadKey)}`,
        "/account", "/notifications",
      ];
      const adminRoutes = [
        ...officerRoutes,
        "/intake/test", "/config", "/templates", "/settings", "/staff", "/admin/security",
        "/billing", "/admin/billing", "/compliance", "/integrations", "/onboarding",
      ];
      for (const path of adminRoutes) {
        const page = await openPage({ cookie: adminCookie, mode: "paper", viewport: VIEWPORTS.desktop, path, faults, label: `admin${path}` });
        expect(await page.locator(".arsheader").count(), `admin${path} header`).toBeGreaterThan(0);
        await page.context().close();
      }
      for (const path of officerRoutes) {
        const page = await openPage({ cookie: officerCookie, mode: "paper", viewport: VIEWPORTS.desktop, path, faults, label: `officer${path}` });
        expect(await page.locator(".arsheader").count(), `officer${path} header`).toBeGreaterThan(0);
        await page.context().close();
      }

      // The officer must never be offered admin-only destinations.
      const officerHome = await openPage({ cookie: officerCookie, mode: "paper", viewport: VIEWPORTS.desktop, path: "/", faults, label: "officer-nav" });
      const officerHrefs = await officerHome.locator(".arsheader a[href]").evaluateAll((as) => as.map((a) => a.getAttribute("href") ?? ""));
      for (const forbidden of ["/config", "/staff", "/templates", "/admin/security", "/settings", "/billing", "/platform"]) {
        expect(officerHrefs.some((h) => h.startsWith(forbidden)), `officer header links ${forbidden}`).toBe(false);
      }
      await officerHome.context().close();

      // Exports are downloads, not shell pages: right content type, admin only.
      const csv = await fetch(`${base}/export/applicants.csv`, { headers: { cookie: adminCookie } });
      expect(csv.status).toBe(200);
      expect(csv.headers.get("content-type") ?? "").toContain("csv");
      const csvOfficer = await fetch(`${base}/export/applicants.csv`, { headers: { cookie: officerCookie }, redirect: "manual" });
      expect([302, 403], `officer export blocked (got ${csvOfficer.status})`).toContain(csvOfficer.status);

      // Platform console stays platform-admin-only for a tenant admin.
      const platform = await fetch(`${base}/platform`, { headers: { cookie: adminCookie }, redirect: "manual" });
      expect([302, 403]).toContain(platform.status);

      expect(faults, `browser faults:\n${faults.join("\n")}`).toEqual([]);
    },
    600_000
  );

  it(
    "interactions: mode switch persists, palette and search open, rings pin, register filters, notices clear",
    async () => {
      const faults: Fault[] = [];
      const context = await browser.newContext({ viewport: VIEWPORTS.desktop });
      const eq = adminCookie.indexOf("=");
      await context.addCookies([
        { name: adminCookie.slice(0, eq), value: adminCookie.slice(eq + 1), url: base },
      ]);
      const page = await context.newPage();
      watch(page, faults, "interactions");

      // ── Overview: mode switch via the shared dots ──────────────────────
      await page.goto(`${base}/`, { waitUntil: "load" });
      expect(await page.getAttribute("html", "data-mode")).toBe("paper");
      await page.click('button[data-set-mode="ember"]');
      await page.waitForFunction(() => document.documentElement.dataset.mode === "ember");
      expect(
        await page.evaluate(() => localStorage.getItem("ars-mode4")),
        "ars-mode4 written on switch"
      ).toBe("ember");
      await page.reload({ waitUntil: "load" });
      expect(await page.getAttribute("html", "data-mode"), "mode persists across reload").toBe("ember");

      // ── Command palette + header search hand-off ───────────────────────
      await page.keyboard.press("Control+k");
      await page.waitForSelector("#palette.open", { timeout: 5_000 });
      await page.fill("#palette-q", "config");
      await page.waitForTimeout(250);
      const paletteText = await page.locator("#palette-res").innerText();
      expect(paletteText.toLowerCase()).toContain("configuration");
      await page.keyboard.press("Escape");
      await page.waitForFunction(() => !document.getElementById("palette")!.classList.contains("open"));

      // The header search hands off to the palette on pages without a queue
      // filter (on Overview it filters the queue instead — checked below).
      await page.goto(`${base}/cases`, { waitUntil: "load" });
      await page.fill("#q", "mail");
      await page.waitForSelector("#palette.open", { timeout: 5_000 });
      await page.keyboard.press("Escape");
      await page.goto(`${base}/`, { waitUntil: "load" });

      // ── Overview rings: hover pins a ring and filters the queue ────────
      // The server pre-pins the default queue, so pin a different ring.
      // Resolve the key once: pinning adds `.f`, which would make a live
      // `:not(.f)` locator jump to the next unpinned slot.
      const ringKey = await page.locator("#rings .slot:not(.f)").first().getAttribute("data-slot");
      expect(ringKey, "an unpinned ring exists").toBeTruthy();
      const ring = page.locator(`#rings .slot[data-slot="${ringKey}"]`);
      await ring.hover();
      await page.waitForTimeout(400); // 110 ms hover intent + FLIP settle
      expect(await ring.evaluate((el) => el.classList.contains("f")), "hovered ring pinned").toBe(true);
      const caption = await page.locator("#qtitle-label, #qtitle").first().innerText();
      expect(caption.length).toBeGreaterThan(0);
      // Leaving returns the pin after 200 ms.
      await page.mouse.move(4, 4);
      await page.waitForTimeout(500);
      expect(await ring.evaluate((el) => el.classList.contains("f")), "pin released on leave").toBe(false);

      // ── Notices: bell target and working mark-as-read ──────────────────
      // Earlier sweeps may have opened the notifications centre (which marks
      // what it shows), so re-seed one unread notice for this assertion.
      repo.notify("phase11-refresh", "Phase 11 mark-as-read notice", null, repo.getStaffByUsername("admin")!.id, 1, 0);
      await page.reload({ waitUntil: "load" });
      const bell = page.locator('a.iconbtn[href="/#alerts"]');
      expect(await bell.count(), "bell in header").toBeGreaterThan(0);
      expect(await bell.locator(".pip").count(), "unread pip on the bell").toBeGreaterThan(0);
      const markAll = page.locator('#alerts form[action="/notifications/read-all"] button');
      expect(await markAll.count(), "mark-as-read action present").toBeGreaterThan(0);
      await Promise.all([
        page.waitForNavigation({ waitUntil: "load" }),
        markAll.click(),
      ]);
      expect(
        await page.locator('#alerts form[action="/notifications/read-all"]').count(),
        "notice cleared after mark-as-read"
      ).toBe(0);

      // ── Register: debounced filter submits with the typed query ────────
      await page.goto(`${base}/cases`, { waitUntil: "load" });
      await page.fill("#reg-q", "phase eleven");
      await page.waitForURL(/q=phase\+eleven|q=phase%20eleven/, { timeout: 5_000 });

      // Assignment control exists for the admin on the register.
      expect(await page.locator(".assignwrap select").count()).toBeGreaterThan(0);

      expect(faults, `browser faults:\n${faults.join("\n")}`).toEqual([]);
      await context.close();
    },
    300_000
  );
});
