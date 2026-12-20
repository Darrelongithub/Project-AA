import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { Server } from "node:http";
import { openDb } from "../src/db/db";
import { Repo } from "../src/db/repo";
import { ArsRepo } from "../src/db/ars-repo";
import { seedDefaults } from "../src/db/seed";
import { MockSender, MockVisionAdapter, type PipelineContext } from "../src/pipeline/adapters";
import { makeHeuristicWatcher } from "../src/watcher";
import { createApp } from "../src/web/server";
import { hashPassword } from "../src/util/password";
import { webLogin } from "./helpers";

let server: Server;
let base = "";
let repo: Repo;
let ars: ArsRepo;
let org1: number;
let org2: number;

async function login(username: string, password: string): Promise<{ cookie: string; csrf: string }> {
  const r = await webLogin(base, username, password);
  expect(r.status).toBe(302);
  return { cookie: r.cookie, csrf: r.csrf };
}

beforeAll(async () => {
  repo = new Repo(openDb(":memory:"));
  seedDefaults(repo, { live: false });
  org1 = (repo.listOrganizations()[0] ?? repo.createOrganization({ name: "Primary Org", refPrefix: "ORG" })).id;
  org2 = repo.createOrganization({ name: "Tenant Two", refPrefix: "TWO" }).id;
  ars = new ArsRepo(repo);

  repo.createStaff("admin1", "Admin One", hashPassword("Passw0rd!One"), "admin", false, org1);
  repo.createStaff("officer1", "Officer One", hashPassword("Passw0rd!Off"), "officer", false, org1);
  repo.createStaff("admin2", "Admin Two", hashPassword("Passw0rd!Two"), "admin", false, org2);

  const ctx: PipelineContext = { repo, adapters: { vision: new MockVisionAdapter(), watcher: makeHeuristicWatcher(), sender: new MockSender(true) } };
  const app = createApp({ repo, ctx, gmailConfigured: false });
  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as { port: number };
  base = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe("ARS routes, RBAC, CSRF, API v1 & cross-tenant security", () => {
  it("keeps /status retired at 404 and redirects unauthenticated users from ARS pages", async () => {
    expect((await fetch(`${base}/status`, { redirect: "manual" })).status).toBe(404);
    for (const p of ["/scheduled", "/followups", "/departments", "/routing", "/contacts", "/campaigns", "/knowledge", "/workflows", "/analytics", "/compliance", "/education", "/integrations", "/ops-status", "/notifications/centre", "/help"]) {
      const r = await fetch(`${base}${p}`, { redirect: "manual" });
      expect(r.status).toBe(302);
    }
  });

  it("renders all 17 module pages and exports CSV/PDF/ICS cleanly for admin", async () => {
    const { cookie } = await login("admin1", "Passw0rd!One");
    for (const p of ["/scheduled", "/followups", "/departments", "/routing", "/contacts", "/campaigns", "/knowledge", "/workflows", "/analytics", "/compliance", "/education", "/integrations", "/ops-status", "/notifications/centre", "/help", "/mail?f=archive", "/mail/history?email=x@example.org"]) {
      const r = await fetch(`${base}${p}`, { headers: { cookie } });
      expect(r.status, `GET ${p}`).toBe(200);
    }
    const csv = await fetch(`${base}/analytics/export.csv`, { headers: { cookie } });
    expect(csv.headers.get("content-type")).toContain("text/csv");
    const pdf = await fetch(`${base}/analytics/export.pdf`, { headers: { cookie } });
    expect(pdf.headers.get("content-type")).toContain("application/pdf");
    const ics = await fetch(`${base}/scheduled/calendar.ics`, { headers: { cookie } });
    expect(ics.headers.get("content-type")).toContain("text/calendar");
  });

  it("enforces RBAC (403 for officers) and CSRF on mutating POST routes", async () => {
    const officer = await login("officer1", "Passw0rd!Off");
    for (const p of ["/compliance", "/integrations"]) {
      expect((await fetch(`${base}${p}`, { headers: { cookie: officer.cookie } })).status).toBe(403);
    }
    const noCsrf = await fetch(`${base}/ops-status/automation-pause`, {
      method: "POST",
      headers: { cookie: officer.cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ paused: "1" }),
    });
    expect(noCsrf.status).toBe(403);

    const admin = await login("admin1", "Passw0rd!One");
    const adminNoCsrf = await fetch(`${base}/departments/create`, {
      method: "POST",
      headers: { cookie: admin.cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ name: "Forged" }),
    });
    expect(adminNoCsrf.status).toBe(403);
  });

  it("isolates cross-tenant contacts, KB docs, search, and session revocation", async () => {
    const admin1 = await login("admin1", "Passw0rd!One");
    const admin2 = await login("admin2", "Passw0rd!Two");

    const c1 = ars.upsertContact(org1, { email: "secret1@example.org", full_name: "OrgOne Secret" });
    ars.createKnowledgeDoc(org1, { title: "OrgOne Confidential Handbook", source_type: "manual", content_text: "UniqueAlphaToken", created_by: "admin1" });

    expect((await fetch(`${base}/contacts/${c1.id}`, { headers: { cookie: admin2.cookie } })).status).toBe(404);

    const s1 = await (await fetch(`${base}/api/search?q=UniqueAlphaToken`, { headers: { cookie: admin1.cookie } })).json() as { knowledge: unknown[] };
    const s2 = await (await fetch(`${base}/api/search?q=UniqueAlphaToken`, { headers: { cookie: admin2.cookie } })).json() as { knowledge: unknown[] };
    expect(s1.knowledge).toHaveLength(1);
    expect(s2.knowledge).toHaveLength(0);

    // Org 2 admin cannot revoke Org 1 sessions
    const officer = await login("officer1", "Passw0rd!Off");
    await fetch(`${base}/admin/security/sessions/revoke`, {
      method: "POST",
      headers: { cookie: admin2.cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ _csrf: admin2.csrf, username: "officer1" }),
    });
    expect((await fetch(`${base}/account`, { headers: { cookie: officer.cookie } })).status).toBe(200);

    // Org 1 admin CAN revoke officer1's sessions
    await fetch(`${base}/admin/security/sessions/revoke`, {
      method: "POST",
      headers: { cookie: admin1.cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ _csrf: admin1.csrf, username: "officer1" }),
    });
    expect((await fetch(`${base}/account`, { redirect: "manual", headers: { cookie: officer.cookie } })).status).toBe(302);
  });

  it("authenticates REST API v1 with Bearer keys and enforces scopes + tenant isolation", async () => {
    expect((await fetch(`${base}/api/v1/status`)).status).toBe(401);

    const { generateApiKey } = await import("../src/integrations/registry");
    const ro = generateApiKey();
    const rw = generateApiKey();
    ars.createApiKey(org1, "ReadOnly", ro.prefix, ro.hash, ["read"], "admin1");
    ars.createApiKey(org2, "Org2RW", rw.prefix, rw.hash, ["read", "write"], "admin2");

    expect((await fetch(`${base}/api/v1/status`, { headers: { authorization: `Bearer ${ro.rawKey}` } })).status).toBe(200);
    expect((await fetch(`${base}/api/v1/contacts`, {
      method: "POST",
      headers: { authorization: `Bearer ${ro.rawKey}`, "content-type": "application/json" },
      body: JSON.stringify({ email: "blocked@example.org" }),
    })).status).toBe(403);

    const created = await fetch(`${base}/api/v1/contacts`, {
      method: "POST",
      headers: { authorization: `Bearer ${rw.rawKey}`, "content-type": "application/json" },
      body: JSON.stringify({ email: "org2only@example.org", full_name: "Org2 Contact" }),
    });
    expect(created.status).toBe(201);

    const org1Contacts = await (await fetch(`${base}/api/v1/contacts`, { headers: { authorization: `Bearer ${ro.rawKey}` } })).json() as { contacts: Array<{ email: string }> };
    expect(org1Contacts.contacts.some((c) => c.email === "org2only@example.org")).toBe(false);
  });

  it("verifies signed public unsubscribe tokens and rejects tampered ones", async () => {
    const { createUnsubscribeToken } = await import("../src/integrations/registry");
    const token = createUnsubscribeToken(org1, "leave@example.org");
    expect((await fetch(`${base}/unsubscribe/invalid-token`)).status).toBe(400);
    expect((await fetch(`${base}/unsubscribe/${token}`)).status).toBe(200);
    expect((await fetch(`${base}/unsubscribe/${token}`, { method: "POST" })).status).toBe(200);
    expect(ars.isUnsubscribed(org1, "leave@example.org")).toBe(true);
  });
});
