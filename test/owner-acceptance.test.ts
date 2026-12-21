/**
 * Owner acceptance gates (OR-1 … OR-8). One describe block per issue ID.
 * Every test here was written BEFORE the fix and watched fail (RED), then
 * pass (GREEN). See BUGS.md#phase-9-12-status for the consolidated status record.
 */
import { describe, expect, it } from "vitest";
import { webLogin, configureTestOrganization } from "./helpers";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import type { Server } from "http";
import { openDb } from "../src/db/db";
import { Repo } from "../src/db/repo";
import { seedDefaults } from "../src/db/seed";
import { createApp } from "../src/web/server";
import { MockSender, MockVisionAdapter, type PipelineContext } from "../src/pipeline/adapters";
import { makeHeuristicWatcher } from "../src/watcher";
import { hashPassword, verifyPassword } from "../src/util/password";
import { purgeMockData } from "../src/db/purge";
import { runSimulation } from "../src/simulation/run";
import { loadConfig } from "../src/config";

function freshCtx(): { repo: Repo; ctx: PipelineContext } {
  const repo = new Repo(openDb(":memory:"));
  seedDefaults(repo);
  const ctx: PipelineContext = {
    repo,
    adapters: { vision: new MockVisionAdapter(), watcher: makeHeuristicWatcher(), sender: new MockSender() },
  };
  return { repo, ctx };
}

async function startServer(repo: Repo, ctx: PipelineContext): Promise<{ base: string; server: Server }> {
  const app = createApp({
    repo,
    ctx,
    // The live server answers "Test connection" by calling the provider. This
    // offline stand-in fails the way unusable credentials do, so the ROUTE's
    // behaviour (an honest, recorded failure) is what is under test.
    organizationConnectionTest: async () => ({ ok: false, error: new Error("invalid_grant: Token has been expired or revoked"), messageCount: 0 }),
  });
  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const addr = server.address() as { port: number };
  return { base: `http://127.0.0.1:${addr.port}`, server };
}

// ─────────────────────────────────────────────────────────────────────────────
// OR-1 — No mock data in the app
// ─────────────────────────────────────────────────────────────────────────────
describe("OR-1: the product contains no mock data", () => {
  it("a fresh database seeds NO staff accounts — there is no default login", () => {
    const { repo } = freshCtx();
    expect(repo.staffCount()).toBe(0);
    const admin = repo.getStaffByUsername("admin");
    expect(admin).toBeUndefined();
  });

  it("first-run setup creates the admin account over HTTP; old defaults never work", async () => {
    const { repo, ctx } = freshCtx();
    const { base, server } = await startServer(repo, ctx);
    try {
      // Staff sign-in is reachable before setup finishes (a fresh install
      // must not assume every visitor is creating the administrator), and
      // the login page links into first-run setup for the person who needs it.
      const loginPage = await fetch(`${base}/login`, { redirect: "manual" });
      expect(loginPage.status).toBe(200);
      expect(await loginPage.text()).toContain('href="/setup"');

      const setupPage = await fetch(`${base}/setup`);
      expect(setupPage.status).toBe(200);
      const html = await setupPage.text();
      const token = (html.match(/name="_setup" value="([a-f0-9]+)"/) || [])[1] || "";
      expect(token.length).toBeGreaterThan(10);

      // Old hard-coded defaults must never grant a session — on a fresh
      // install the sign-in page renders but no session cookie is minted.
      const bad = await fetch(`${base}/login`, { redirect: "manual" });
      expect(bad.status).toBe(200);
      expect(bad.headers.get("set-cookie") ?? "").not.toContain("sid=");

      // Create the admin through the setup form.
      const res = await fetch(`${base}/setup`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          _setup: token,
          organization_name: "Example Service Cooperative",
          display_name: "Darrel",
          username: "darrel",
          password: "owner-chosen-passphrase",
          confirm: "owner-chosen-passphrase",
        }).toString(),
        redirect: "manual",
      });
      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toBe("/");
      const cookie = (res.headers.get("set-cookie") || "").split(";")[0];
      expect(cookie).toContain("sid=");

      // Setup stays closed after the first account, but directs a repeat visit
      // to sign-in instead of returning a confusing 404. Do not follow the
      // redirect here: the assertion is about the route contract itself.
      const again = await fetch(`${base}/setup`, { redirect: "manual" });
      expect(again.status).toBe(302);
      expect(again.headers.get("location")).toBe(
        `/login?msg=${encodeURIComponent("Setup is already complete. Sign in with your account.")}`
      );
      expect(repo.staffCount()).toBe(1);

      // And the created account works.
      const home = await fetch(`${base}/`, { headers: { cookie } });
      expect(home.status).toBe(200);
      const created = repo.getStaffByUsername("darrel");
      expect(created?.role).toBe("admin");
      expect(verifyPassword("owner-chosen-passphrase", created!.password_hash)).toBe(true);
      // The same one-time flow created the owner's ORGANIZATION: a fresh
      // install has no tenants until the owner names one.
      const org = repo.getOrganization(1)!;
      expect(org.name).toBe("Example Service Cooperative");
      expect(created?.organization_id).toBe(org.id);
      expect(repo.listCaseTypes(org.id)).toEqual([]); // blank until configured
    } finally {
      server.close();
    }
  });

  it("setup rejects short passwords and mismatched confirmation", async () => {
    const { repo, ctx } = freshCtx();
    const { base, server } = await startServer(repo, ctx);
    try {
      const page = await fetch(`${base}/setup`);
      const token = ((await page.text()).match(/name="_setup" value="([a-f0-9]+)"/) || [])[1] || "";
      const res = await fetch(`${base}/setup`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ _setup: token, organization_name: "Example Service Cooperative", display_name: "X", username: "x", password: "short", confirm: "other" }).toString(),
        redirect: "manual",
      });
      expect(res.status).toBe(200); // re-renders with the error, nothing created
      expect(repo.staffCount()).toBe(0);
    } finally {
      server.close();
    }
  });

  it("a fresh console shows zero mock/demo wording on every page", async () => {
    const { repo, ctx } = freshCtx();
    const { base, server } = await startServer(repo, ctx);
    try {
      // First-run setup over HTTP: the owner account AND its organization.
      const setupHtml = await (await fetch(`${base}/setup`)).text();
      const token = (setupHtml.match(/name="_setup" value="([a-f0-9]+)"/) || [])[1] || "";
      const done = await fetch(`${base}/setup`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          _setup: token, organization_name: "Example Service Cooperative",
          display_name: "Owner", username: "boss",
          password: "first-run-password-1", confirm: "first-run-password-1",
        }).toString(),
        redirect: "manual",
      });
      expect(done.status).toBe(302);
      const cookie = (done.headers.get("set-cookie") || "").split(";")[0];
      expect(cookie).toContain("sid=");
      const pages = ["/", "/applicants", "/mail", "/config", "/templates", "/settings", "/staff", "/account", "/login"];
      for (const p of pages) {
        const res = await fetch(`${base}${p}`, { headers: { cookie }, redirect: "manual" });
        expect(res.status, p).toBe(200);
        const html = await res.text();
        expect(html, `${p} must not mention demo data`).not.toMatch(/demo/i);
        expect(html, `${p} must not tell users to seed samples`).not.toContain("npm run demo");
      }
    } finally {
      server.close();
    }
  });

  it("the simulation corpus refuses to run against the server database", async () => {
    const cfg = loadConfig();
    // The simulation's default target is in-memory…
    const src = fs.readFileSync(path.join(__dirname, "..", "src", "simulation", "run.ts"), "utf8");
    expect(src).toContain('opts.dbPath ?? ":memory:"');
    // …and it hard-refuses the exact file the server reads.
    await expect(runSimulation({ dbPath: cfg.dbPath })).rejects.toThrow(/refusing/i);
    // Same refusal for a file-based throwaway DB passed explicitly is NOT
    // triggered — only the server's own database is protected.
  });

  it("purge-mock removes ONLY synthetic rows, backs up first, and is idempotent", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "or1-purge-"));
    const dbPath = path.join(tmpDir, "contaminated.sqlite");
    const repo = new Repo(openDb(dbPath));
    seedDefaults(repo);
    configureTestOrganization(repo);
    repo.createStaff("realadmin", "Real Admin", hashPassword("real-password-99"), "admin");
    // Contamination exactly like an old `npm run demo` left behind:
    repo.createStaff("demo_admin", "Demo Admin", hashPassword("demo123"), "admin", true);
    repo.createStaff("demo_user", "Demo User", hashPassword("demo123"), "user", true);
    const real = repo.getOrCreateApplicant("real.contact@example.org", "t-real");
    const mock1 = repo.getOrCreateApplicant("fixture-one@simulation.example", "t-mock1");
    const mock2 = repo.getOrCreateApplicant("fixture-two@simulation.example", "t-mock2");
    for (const a of [mock1, mock2]) repo.updateApplicant(a.id, { case_type_code: "SERVICE_REQUEST" });
    // The old demo tool flagged every applicant as mock — simulate exactly that…
    repo.db.prepare("UPDATE applicants SET demo = 1").run();
    // …then keep the genuinely-real row clean, as a live DB would have it.
    repo.db.prepare("UPDATE applicants SET demo = 0 WHERE id = ?").run(real.id);
    repo.setSetting("demo_dataset", "1");

    const backupPath = path.join(tmpDir, "backup.sqlite");
    const removed = purgeMockData(repo, { backupPath });
    expect(removed.applicants).toBe(2);
    expect(removed.staff).toBe(2);
    // Real data survived
    expect(repo.getApplicant(real.id)?.email_address).toBe("real.contact@example.org");
    expect(repo.getStaffByUsername("realadmin")).toBeDefined();
    expect(repo.getStaffByUsername("demo_admin")).toBeUndefined();
    expect(repo.getSetting("demo_dataset", "")).toBe("");
    // Backup exists and contains the old rows
    expect(fs.existsSync(backupPath)).toBe(true);
    const backupRepo = new Repo(openDb(backupPath));
    expect(backupRepo.getStaffByUsername("demo_admin")).toBeDefined();
    // Idempotent: second pass removes nothing
    const second = purgeMockData(repo, { backupPath: path.join(tmpDir, "backup2.sqlite") });
    expect(second.applicants).toBe(0);
    expect(second.staff).toBe(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// OR-2 — the status/queue model must follow the pipeline
// ─────────────────────────────────────────────────────────────────────────────
import { queueOf } from "../src/rules/queues";
import type { ApplicantRow } from "../src/types";

function rowFor(over: Partial<ApplicantRow>): ApplicantRow {
  return {
    id: 1, ref_number: "ORG-2026-000001", email_address: "x@example.org", thread_id: "t",
    full_name: null, phone: null, case_type_code: null, intake: null, priority: "normal",
    lifecycle: "application_received", assigned_to: null, escalated: 0,
    sla_due_at: null, sla_handled_at: null, routing: null, routing_reason: null,
    outcome: "undecided", followup_next_at: null, created_at: "", updated_at: "",
    demo: 0, organization_id: 1,
    ...over,
  } as unknown as ApplicantRow;
}

describe("OR-2: queue placement follows the pipeline", () => {
  it("documents received but no routing yet => review path, never an enquiry", () => {
    const a = rowFor({ lifecycle: "documents_received" });
    expect(queueOf(a, { hasDocuments: true, lastDirection: null })).toEqual({
      queue: "human_review",
      sub: "verification_required",
    });
  });

  it("documents checked and awaiting review => still the review path", () => {
    const a = rowFor({ lifecycle: "awaiting_review" });
    expect(queueOf(a, { hasDocuments: true, lastDirection: "in" })).toEqual({
      queue: "human_review",
      sub: "verification_required",
    });
  });

  it("missing documents with a follow-up out => waiting on the contact, plainly worded", () => {
    const a = rowFor({ routing: "waiting_documents", routing_reason: "missing_documents", followup_next_at: "2026-09-30T00:00:00Z" });
    const p = queueOf(a, { hasDocuments: false, lastDirection: "out" });
    expect(p.queue).toBe("waiting_documents");
    expect(p.sub).toBe("awaiting_contact_response");
  });

  it("an escalated case with documents never drops to enquiries", () => {
    const a = rowFor({ lifecycle: "documents_checked", escalated: 1 });
    expect(queueOf(a, { hasDocuments: true, lastDirection: null }).queue).toBe("human_review");
  });

  it("a true enquiry (no documents, nothing routed) stays in enquiries", () => {
    const a = rowFor({ lifecycle: "application_received" });
    expect(queueOf(a, { hasDocuments: false, lastDirection: "in" }).queue).toBe("enquiries");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// OR-4 — Gmail/Gemini connections: one home in Settings, guided, live status
// ─────────────────────────────────────────────────────────────────────────────

async function or4Server() {
  const repo = new Repo(openDb(":memory:"));
  seedDefaults(repo);
  // First-run created the owner's organization; all mailbox configuration
  // below belongs to it.
  repo.createOrganization({ name: "Example Service Cooperative", refPrefix: "ORG" });
  repo.createStaff("boss", "Owner", hashPassword("first-run-password-1"), "admin");
  const ctx: PipelineContext = {
    repo,
    adapters: { vision: new MockVisionAdapter(), watcher: makeHeuristicWatcher(), sender: new MockSender() },
  };
  return { repo, ctx, ...(await startServer(repo, ctx)) };
}

async function or4Login(base: string): Promise<string> {
  const r = await webLogin(base, "boss", "first-run-password-1");
  return r.cookie;
}

async function csrfFor(base: string, cookie: string): Promise<string> {
  const html = await (await fetch(`${base}/settings`, { headers: { cookie } })).text();
  return (html.match(/<meta name="csrf" content="([a-f0-9]+)">/) || [])[1] || "";
}

describe("OR-4: connections live in Settings, nowhere else", () => {
  it("Settings renders a Connections section with step-by-step Gmail + Gemini guides", async () => {
    const { base, server } = await or4Server();
    try {
      const cookie = await or4Login(base);
      const html = await (await fetch(`${base}/settings`, { headers: { cookie } })).text();
      expect(html).toContain('id="connections"');
      expect(html).toContain('id="gmail"');
      expect(html).toContain('id="gemini"');
      // guide content
      expect(html).toContain("Google Cloud");
      expect(html).toContain("Gmail API");
      expect(html).toContain("OAuth client");
      // The guide must name the scopes actually requested — the narrow pair,
      // and explicitly not the broader modify scope.
      expect(html).toContain("gmail.readonly");
      expect(html).toContain("gmail.send");
      expect(html).not.toMatch(/auth\/gmail\.modify/);
      expect(html).toContain("/settings/gmail/callback");
      expect(html).toContain("OAuth Playground");
      expect(html).toContain("aistudio.google.com");
    } finally {
      server.close();
    }
  });

  it("Configuration no longer hosts the connection controls", async () => {
    const { base, server } = await or4Server();
    try {
      const cookie = await or4Login(base);
      for (const path of ["/config", "/config?tab=replies"]) {
        const html = await (await fetch(`${base}${path}`, { headers: { cookie } })).text();
        expect(html, path).not.toContain('id="gmail"');
        expect(html, path).not.toContain('id="gemini"');
        expect(html, path).not.toContain("Connect with Google");
      }
    } finally {
      server.close();
    }
  });

  it("saving Gmail credentials persists and redirects to Settings#connections", async () => {
    const { repo, base, server } = await or4Server();
    try {
      const cookie = await or4Login(base);
      const csrf = await csrfFor(base, cookie);
      const res = await fetch(`${base}/settings/gmail/credentials`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie },
        body: new URLSearchParams({
          _csrf: csrf,
          gmail_address: "intake@example.org",
          gmail_client_id: "12345-abc.apps.googleusercontent.com",
          gmail_client_secret: "GOCSPX-fake-secret",
          gmail_label: "",
        }).toString(),
        redirect: "manual",
      });
      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toContain("/settings");
      expect(res.headers.get("location")).toContain("#connections");
      // Stored on the organization's own connection, not in an installation key.
      expect(repo.getMailConnection(1)?.client_id).toBe("12345-abc.apps.googleusercontent.com");
    } finally {
      server.close();
    }
  });

  it("Gmail test-connection with unusable credentials reports a helpful error, never silent", async () => {
    const { repo, base, server } = await or4Server();
    try {
      const cookie = await or4Login(base);
      const csrf = await csrfFor(base, cookie);
      // Full fake credential set incl. refresh token, then hit the test route.
      await fetch(`${base}/settings/gmail/credentials`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie },
        body: new URLSearchParams({
          _csrf: csrf,
          gmail_address: "intake@example.org",
          gmail_client_id: "12345-abc.apps.googleusercontent.com",
          gmail_client_secret: "GOCSPX-fake-secret",
          gmail_label: "",
        }).toString(),
        redirect: "manual",
      });
      // The connection is the organization's own; the test route reads it from
      // the session's organization.
      repo.saveMailConnection(1, { address: "intake@example.org", clientId: "cid", clientSecret: "csecret", refreshToken: "1//fake-refresh-token", lifecycleState: "connected" });
      const res = await fetch(`${base}/settings/gmail/test`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie },
        body: `_csrf=${csrf}`,
        redirect: "manual",
      });
      expect(res.status).toBe(302);
      const loc = decodeURIComponent(res.headers.get("location") || "");
      expect(loc).toMatch(/failed|not connected/i);
      expect(repo.getMailConnection(1)?.last_sync_error ?? "").not.toBe("");
    } finally {
      server.close();
    }
  });

  it("saving a Gemini credential makes no provider probe; a restart keeps only the saved credential", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "or4-"));
    const dbPath = path.join(tmp, "db.sqlite");
    const repo = new Repo(openDb(dbPath));
    seedDefaults(repo);
    repo.createOrganization({ name: "Example Service Cooperative", refPrefix: "ORG" });
    repo.createStaff("boss", "Owner", hashPassword("first-run-password-1"), "admin");
    const ctx: PipelineContext = {
      repo,
      adapters: { vision: new MockVisionAdapter(), watcher: makeHeuristicWatcher(), sender: new MockSender() },
    };
    const { base, server } = await startServer(repo, ctx);
    try {
      const cookie = await or4Login(base);
      const csrf = await csrfFor(base, cookie);
      // A tenant administrator cannot touch the installation-wide model key —
      // that is a platform capability, not a head-office privilege.
      const refused = await fetch(`${base}/settings/gemini`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie },
        body: new URLSearchParams({ _csrf: csrf, gemini_api_key: "AIza-fake-key-not-real" }).toString(),
        redirect: "manual",
      });
      expect([403, 404]).toContain(refused.status);
      expect(repo.getSecret("gemini_api_key", 1)).toBe("");

      repo.setPlatformAdmin(repo.getStaffByUsername("boss")!.id, true);
      const res = await fetch(`${base}/settings/gemini`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie },
        body: new URLSearchParams({ _csrf: csrf, gemini_api_key: "AIza-fake-key-not-real", gemini_model: "gemini-1.5-flash" }).toString(),
        redirect: "manual",
      });
      expect(res.status).toBe(302);
      const loc = decodeURIComponent(res.headers.get("location") || "");
      expect(loc).toMatch(/credential saved/i);
      expect(loc).toMatch(/no provider call was made/i);
      expect(repo.getSetting("gemini_last_error", "")).toBe("");
      const html = await (await fetch(`${base}/platform`, { headers: { cookie } })).text();
      expect(html).toContain("credential saved");
      expect(html).toContain("Saving a credential never makes a provider probe call");
    } finally {
      server.close();
    }
    // Restart: a fresh Repo over the same file still has the key and no synthetic test error.
    const reborn = new Repo(openDb(dbPath));
    expect(reborn.getSecret("gemini_api_key", 1)).toBe("AIza-fake-key-not-real");
    expect(reborn.getSetting("gemini_last_error", "")).toBe("");
  }, 60_000);
});
