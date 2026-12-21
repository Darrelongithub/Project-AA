/**
 * UI redesign pass: appearance modes, proportional queue rings, sentence-case
 * queue labels, functional sub-filters, 24h timestamp urgency, new ARS logo.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { webLogin, configureTestOrganization, docLines } from "./helpers";
import { mustProcessed } from "./harness";
import type { Server } from "http";
import { openDb } from "../src/db/db";
import { Repo } from "../src/db/repo";
import { seedDefaults } from "../src/db/seed";
import { MockSender, MockVisionAdapter, type PipelineContext } from "../src/pipeline/adapters";
import { makeHeuristicWatcher } from "../src/watcher";
import { processEmail } from "../src/pipeline";
import { createApp } from "../src/web/server";
import { makeTextPdf } from "../src/simulation/pdfFactory";
import { hashPassword } from "../src/util/password";
import { ringFrac, isStale24h, ageLabel } from "../src/web/pages";
import type { IncomingEmail } from "../src/types";

let server: Server;
let base = "";

beforeAll(async () => {
  const db = openDb(":memory:");
  const repo = new Repo(db);
  seedDefaults(repo);
  configureTestOrganization(repo);
  repo.createStaff("admin", "System Administrator", hashPassword("admin123"), "admin");
  const sender = new MockSender(true);
  const ctx: PipelineContext = {
    repo,
    adapters: { vision: new MockVisionAdapter(), watcher: makeHeuristicWatcher(), sender },
  };

  const name = "REDESIGN TEST CONTACT";
  const atts = await Promise.all(
    [
      ["r-form.pdf", "request_form"],
      ["r-id.pdf", "id"],
    ].map(async ([fn, dt]) => ({
      filename: fn,
      mimeType: "application/pdf",
      content: await makeTextPdf(docLines(dt, { name })),
    }))
  );
  const mkEmail = (id: string, from: string, receivedAt: string): IncomingEmail => ({
    id, threadId: `t-${id}`, from, fromName: "Redesign Test",
    subject: "Service request documents",
    body: "Please find my request form and identity document attached.\nConsent: yes",
    organizationId: 1, caseTypeCode: "SERVICE_REQUEST",
    receivedAt, attachments: atts,
  } as IncomingEmail);

  // One fresh complete case and one received two days ago (both land in the
  // completed queue, so the ring share is 2/2 and one timestamp goes stale).
  mustProcessed(await processEmail(mkEmail("ui-1", "fresh@example.org", new Date().toISOString()), ctx));
  const twoDaysAgo = new Date(Date.now() - 48 * 3600 * 1000).toISOString();
  mustProcessed(await processEmail(mkEmail("ui-2", "stale@example.org", twoDaysAgo), ctx));
  // created_at is stamped at insert; backdate the stale fixture row directly.
  db.prepare("UPDATE applicants SET created_at = ? WHERE email_address = ?").run(twoDaysAgo, "stale@example.org");

  const app = createApp({ repo, ctx });
  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  base = `http://127.0.0.1:${(addr as { port: number }).port}`;
});

afterAll(() => {
  server?.close();
});

async function login(): Promise<{ cookie: string; csrf: string }> {
  const r = await webLogin(base, "admin", "admin123");
  expect(r.status).toBe(302);
  return { cookie: r.cookie, csrf: r.csrf };
}

describe("ring proportion and timestamp helpers", () => {
  it("ringFrac is the actual share of the total", () => {
    expect(ringFrac(4, 14)).toBeCloseTo(4 / 14);
    expect(ringFrac(0, 14)).toBe(0);
    expect(ringFrac(14, 14)).toBe(1);
    expect(ringFrac(20, 14)).toBe(1); // clamped
    expect(ringFrac(3, 0)).toBe(0);
  });

  it("timestamp urgency flips only after 24 hours", () => {
    const now = new Date("2026-12-21T12:00:00Z");
    expect(isStale24h("2026-12-21T11:00:00Z", now)).toBe(false);
    expect(isStale24h("2026-12-20T12:00:00Z", now)).toBe(false); // exactly 24h
    expect(isStale24h("2026-12-20T11:59:00Z", now)).toBe(true);
    expect(isStale24h("2026-12-22T12:00:00Z", now)).toBe(false); // future
    expect(isStale24h(null, now)).toBe(false);
    expect(isStale24h("not-a-date", now)).toBe(false);
  });

  it("ageLabel renders compact relative ages", () => {
    const now = new Date("2026-12-21T12:00:00Z");
    expect(ageLabel("2026-12-21T11:59:30Z", now)).toBe("just now");
    expect(ageLabel("2026-12-21T07:00:00Z", now)).toBe("5h ago");
    expect(ageLabel("2026-12-19T12:00:00Z", now)).toBe("2d ago");
    expect(ageLabel(undefined, now)).toBe("");
  });
});

describe("appearance modes", () => {
  it("maps mode cookies onto data-mode while keeping data-theme", async () => {
    const { cookie } = await login();
    const ember = await (await fetch(`${base}/`, { headers: { cookie: `${cookie}; theme=ember` } })).text();
    expect(ember).toContain('data-mode="ember"');
    expect(ember).toContain('data-theme="dark"');
    const paper = await (await fetch(`${base}/`, { headers: { cookie: `${cookie}; theme=paper` } })).text();
    expect(paper).toContain('data-mode="paper"');
    expect(paper).toContain('data-theme="light"');
    // Legacy cookie values keep working.
    const legacy = await (await fetch(`${base}/`, { headers: { cookie: `${cookie}; theme=dark` } })).text();
    expect(legacy).toContain('data-mode="obsidian"');
    expect(legacy).toContain('data-theme="dark"');
  });

  it("renders the three appearance dots with the active one pressed", async () => {
    const { cookie } = await login();
    const home = await (await fetch(`${base}/`, { headers: { cookie: `${cookie}; theme=ember` } })).text();
    for (const mode of ["obsidian", "ember", "paper"]) {
      expect(home).toContain(`data-set-mode="${mode}"`);
    }
    expect(home).toContain('aria-label="Ember appearance"');
    expect(home).toMatch(/data-set-mode="ember"[^>]*aria-pressed="true"/);
    expect(home).toMatch(/data-set-mode="paper"[^>]*aria-pressed="false"/);
  });

  it("POST /theme stores a named mode, and a bare post still toggles", async () => {
    const { cookie, csrf } = await login();
    const set = await fetch(`${base}/theme`, {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded", referer: `${base}/` },
      body: new URLSearchParams({ _csrf: csrf, theme: "ember" }).toString(),
      redirect: "manual",
    });
    expect(set.status).toBe(302);
    expect(set.headers.get("set-cookie") || "").toContain("theme=ember");

    const tog = await fetch(`${base}/theme`, {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded", referer: `${base}/` },
      body: new URLSearchParams({ _csrf: csrf }).toString(),
      redirect: "manual",
    });
    expect(tog.status).toBe(302);
    expect(tog.headers.get("set-cookie") || "").toContain("theme=dark");
  });
});

describe("fresh install: staff sign-in reachable before setup", () => {
  let server2: Server;
  let base2 = "";

  beforeAll(async () => {
    const repo2 = new Repo(openDb(":memory:"));
    seedDefaults(repo2); // no organization, no staff accounts at all
    const ctx2: PipelineContext = {
      repo: repo2,
      adapters: { vision: new MockVisionAdapter(), watcher: makeHeuristicWatcher(), sender: new MockSender(true) },
    };
    const app2 = createApp({ repo: repo2, ctx: ctx2 });
    await new Promise<void>((resolve) => {
      server2 = app2.listen(0, "127.0.0.1", () => resolve());
    });
    base2 = `http://127.0.0.1:${(server2.address() as { port: number }).port}`;
  });

  afterAll(() => {
    server2?.close();
  });

  it("GET /login renders the staff sign-in page instead of assuming an administrator", async () => {
    const res = await fetch(`${base2}/login`, { redirect: "manual" });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Sign in");
    expect(html).toContain('href="/setup"');
  });

  it("the workspace root still funnels to setup, which now offers staff sign-in", async () => {
    const root = await fetch(`${base2}/`, { redirect: "manual" });
    expect(root.status).toBe(302);
    expect(root.headers.get("location")).toBe("/setup");
    const setup = await (await fetch(`${base2}/setup`)).text();
    expect(setup).toContain('href="/login"');
    expect(setup).toContain("Staff sign in");
  });

  it("login follows the saved theme on a fresh install; logged-out dots persist", async () => {
    const emberPage = await (await fetch(`${base2}/login`, { headers: { cookie: "theme=ember" } })).text();
    expect(emberPage).toContain('data-mode="ember"');
    expect(emberPage).toContain('data-theme="dark"');
    const post = await fetch(`${base2}/theme`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded", referer: `${base2}/login` },
      body: new URLSearchParams({ theme: "ember" }).toString(),
    });
    expect(post.status).toBe(302);
    expect(post.headers.get("set-cookie") || "").toContain("theme=ember");
  });
});

describe("queues: rings, labels, sub-filters", () => {
  it("dashboard rings carry actual proportions and sentence-case labels", async () => {
    const { cookie } = await login();
    const home = await (await fetch(`${base}/`, { headers: { cookie } })).text();
    expect(home).toContain('class="qrings"');
    // Both seeded cases carry documents: human review holds 2 of 2 cases.
    expect(home).toContain('style="--v:1.0000"');
    expect(home).toContain('style="--v:0.0000"');
    for (const label of ["Completed &amp; verified", "Waiting for documents", "Human review", "Decision", "Enquiries"]) {
      expect(home).toContain(label);
    }
    expect(home).not.toContain("Human Review Required");
    expect(home).not.toContain("Waiting for Documents");
    expect(home).toContain("queue-preview");
    expect(home).toContain('href="/applicants?queue=completed"');
  });

  it("queues page: sub-filter pills link to real filtered views with a way back", async () => {
    const { cookie } = await login();
    const page = await (await fetch(`${base}/applicants?queue=human_review`, { headers: { cookie } })).text();
    expect(page).toContain("Needs verification");
    expect(page).toContain("/applicants?queue=human_review&sub=verification_required");
    expect(page).toContain("Ready for review");
    expect(page).toContain("Escalated");
    expect(page).not.toContain("Evidence requires verification");

    const filtered = await (await fetch(`${base}/applicants?queue=human_review&sub=verification_required`, { headers: { cookie } })).text();
    expect(filtered).toContain("← Complete queue");
    expect(filtered).toContain('href="/applicants?queue=human_review"');
  });

  it("queues page marks the two-day-old case with the amber timestamp class", async () => {
    const { cookie } = await login();
    // Both seeded cases carry documents, so they sit in Human review; assert
    // the rendered cell classes, not the (always present) stylesheet rules.
    const page = await (await fetch(`${base}/applicants?queue=human_review`, { headers: { cookie } })).text();
    expect(page).toContain('class="ts ts-old"');
    expect(page).toContain('class="ts ts-fresh"');
    expect(page).toContain("2d ago");
  });
});

describe("supplied ARS logo", () => {
  it("login page follows the saved mode while logged out and labels staff sign-in", async () => {
    const page = await (await fetch(`${base}/login`, { headers: { cookie: "theme=ember" } })).text();
    expect(page).toContain('data-mode="ember"');
    expect(page).toContain('data-theme="dark"');
    expect(page).toContain("Staff sign in with the username");
  });

  it("register (cases) page follows the mode and carries the new brand", async () => {
    const { cookie } = await login();
    const page = await (await fetch(`${base}/cases`, { headers: { cookie: `${cookie}; theme=ember` } })).text();
    expect(page).toContain('data-mode="ember"');
    expect(page).toContain('data-set-mode="ember"');
    expect(page).toContain("<b>Project ARS</b>");
    expect(page).not.toContain('class="mark">aa<');
  });

  it("login and shell render the new mark, not the retired aᵃ", async () => {
    const loginPage = await (await fetch(`${base}/login`)).text();
    expect(loginPage).toContain("Project ARS");
    expect(loginPage).toContain("M13.2 36 24 12l10.8 24");
    expect(loginPage).not.toContain("a<sup>a</sup>");

    const { cookie } = await login();
    const home = await (await fetch(`${base}/`, { headers: { cookie } })).text();
    expect(home).toContain("ars-mark");
    expect(home).toContain("<b>Project ARS</b>");
  });

  it("favicon serves the new mark", async () => {
    const res = await fetch(`${base}/assets/favicon`);
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("M13.2 36 24 12l10.8 24");
  });
});
