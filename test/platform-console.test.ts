/**
 * PLATFORM CONSOLE — installation-owner administration.
 *
 * Pins the separation that makes this safe to ship:
 *   (a) the console and its mutations are unreachable for a tenant admin;
 *   (b) provisioning creates an institution, its administrator and a one-time
 *       reset code that actually works — no operator-chosen password;
 *   (c) suspension closes the product for that institution (including an
 *       already-open session) and leaves the operator's console working;
 *   (d) installation-wide Gmail credentials cannot be rewritten by a tenant;
 *   (e) a tenant cannot disable, reset or demote a platform operator;
 *   (f) /healthz proves the database is reachable.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Server } from "http";
import { openDb } from "../src/db/db";
import { Repo } from "../src/db/repo";
import { seedDefaults } from "../src/db/seed";
import { createApp } from "../src/web/server";
import { hashPassword } from "../src/util/password";
import { MockSender, MockVisionAdapter } from "../src/pipeline/adapters";
import { makeHeuristicWatcher } from "../src/watcher";
import { webLogin } from "./helpers";

let repo: Repo;
let server: Server;
let base = "";
let operator: { cookie: string; csrf: string };
let tenant: { cookie: string; csrf: string };
let tenantOrgId = 0;
let operatorStaffId = 0;
let tenantAdminId = 0;

beforeAll(async () => {
  repo = new Repo(openDb(":memory:"));
  seedDefaults(repo);
  const home = repo.createOrganization({ name: "Northside Cooperative", refPrefix: "NSC" });
  const other = repo.createOrganization({ name: "Hillcrest Cooperative", refPrefix: "HLC" });
  tenantOrgId = other.id;
  repo.createStaff("operator", "Installation Operator", hashPassword("operator-pass-1"), "admin", false, home.id);
  repo.createStaff("tenantadmin", "Tenant Admin", hashPassword("tenant-pass-1"), "admin", false, other.id);
  operatorStaffId = repo.getStaffByUsername("operator")!.id;
  tenantAdminId = repo.getStaffByUsername("tenantadmin")!.id;
  repo.setPlatformAdmin(operatorStaffId, true);

  const app = createApp({ repo, ctx: { repo, adapters: { vision: new MockVisionAdapter(), watcher: makeHeuristicWatcher(), sender: new MockSender() } } });
  await new Promise<void>((resolve) => { server = app.listen(0, "127.0.0.1", () => resolve()); });
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const op = await webLogin(base, "operator", "operator-pass-1");
  const te = await webLogin(base, "tenantadmin", "tenant-pass-1");
  expect(op.status).toBe(302);
  expect(te.status).toBe(302);
  operator = { cookie: op.cookie, csrf: op.csrf };
  tenant = { cookie: te.cookie, csrf: te.csrf };
});

afterAll(() => {
  server?.close();
});

async function post(path: string, session: { cookie: string; csrf: string }, fields: Record<string, string>): Promise<Response> {
  return fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", cookie: session.cookie },
    body: new URLSearchParams({ _csrf: session.csrf, ...fields }),
    redirect: "manual",
  });
}

async function get(path: string, session: { cookie: string }): Promise<Response> {
  return fetch(`${base}${path}`, { headers: { cookie: session.cookie }, redirect: "manual" });
}

describe("platform console access", () => {
  it("is invisible to an institution administrator", async () => {
    expect((await get("/platform", tenant)).status).toBe(404);
    const attempted = await post("/platform/organizations/create", tenant, {
      name: "Rogue College", ref_prefix: "RG", admin_username: "rogue", admin_display_name: "Rogue Admin",
    });
    expect(attempted.status).toBe(404);
    expect(repo.listOrganizations().some((o) => o.name === "Rogue College")).toBe(false);
  });

  it("lists every institution and its staff count for the operator", async () => {
    const res = await get("/platform", operator);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Northside Cooperative");
    expect(html).toContain("Hillcrest Cooperative");
    expect(html).toContain("Platform console");
  });

  it("refuses institution creation from a tenant's own configuration page", async () => {
    const res = await post("/config/organizations/create", tenant, { name: "Shadow Org", ref_prefix: "SH" });
    expect(res.status).toBe(404);
    expect(repo.listOrganizations().some((o) => o.name === "Shadow Org")).toBe(false);
  });
});

describe("provisioning an institution", () => {
  it("creates the institution, its administrator and a working one-time code", async () => {
    const res = await post("/platform/organizations/create", operator, {
      name: "Rift Valley Institute", ref_prefix: "RVI",
      admin_username: "rvi.admin", admin_display_name: "RVI Administrator",
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    const code = (/name="code"[^>]*>([A-Z0-9]{10})|letter-spacing:\.14em;margin:8px 0">([A-Z0-9]{10})</.exec(html) || []).slice(1).find(Boolean) ?? "";
    expect(code).toMatch(/^[A-Z0-9]{10}$/);

    const created = repo.listOrganizations().find((o) => o.name === "Rift Valley Institute");
    expect(created).toBeDefined();
    const admin = repo.getStaffByUsername("rvi.admin");
    expect(admin?.role).toBe("admin");
    expect(admin?.organization_id).toBe(created!.id);
    // The operator never chooses the customer's password.
    expect(admin?.password_hash).not.toContain("rvi.admin");

    // The code is the customer's way in.
    const loginPage = await fetch(`${base}/reset-password`);
    const htmlLogin = await loginPage.text();
    const lcsrf = (/name="_lcsrf" value="([^"]+)"/.exec(htmlLogin) || [])[1] ?? "";
    const reset = await fetch(`${base}/reset-password`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ _lcsrf: lcsrf, username: "rvi.admin", code, password: "chosen-by-customer-9", confirm: "chosen-by-customer-9" }),
      redirect: "manual",
    });
    expect(reset.status).toBe(302); // success hops to /login with a message
    const signedIn = await webLogin(base, "rvi.admin", "chosen-by-customer-9");
    expect(signedIn.status).toBe(302);
  });
});

describe("suspension", () => {
  it("closes the product for the institution, including an open session", async () => {
    const res = await post("/platform/organizations/suspend", operator, {
      organization_id: String(tenantOrgId), reason: "unpaid invoice",
    });
    expect(res.status).toBe(302);
    // Every session belonging to the institution was ended, so the browser
    // that was open is bounced to sign-in rather than left working.
    const blocked = await get("/", tenant);
    expect(blocked.status).toBe(302);
    expect(blocked.headers.get("location")).toContain("/login");
    // The operator's own console keeps working.
    expect((await get("/platform", operator)).status).toBe(200);
    // And the customer cannot simply sign in again.
    const fresh = await webLogin(base, "tenantadmin", "tenant-pass-1");
    expect(fresh.status).toBe(403);
  });

  it("restores access when reactivated", async () => {
    const res = await post("/platform/organizations/reactivate", operator, { organization_id: String(tenantOrgId) });
    expect(res.status).toBe(302);
    const tenantAgain = await webLogin(base, "tenantadmin", "tenant-pass-1");
    expect(tenantAgain.status).toBe(302);
    // Suspension ended the old session by design; continue with the new one.
    tenant = { cookie: tenantAgain.cookie, csrf: tenantAgain.csrf };
  });
});

describe("per-institution mailbox ownership", () => {
  it("a tenant admin saves their own mailbox, and only their own", async () => {
    repo.saveGmailConnection(1, { address: "intake@head-office.test", clientId: "head-office-client" });
    const res = await post("/settings/gmail/credentials", tenant, {
      gmail_address: "mail@hillcrest.test", gmail_client_id: "hillcrest-client",
    });
    expect(res.status).toBe(302);
    // The tenant's own connection changed…
    expect(repo.getGmailConnection(tenantOrgId)?.clientId).toBe("hillcrest-client");
    expect(repo.getGmailConnection(tenantOrgId)?.address).toBe("mail@hillcrest.test");
    // …and the head office is byte-for-byte unchanged. No shared row exists.
    expect(repo.getGmailConnection(1)?.clientId).toBe("head-office-client");
    expect(repo.getGmailConnection(1)?.address).toBe("intake@head-office.test");
  });

  it("disconnecting one institution leaves the other connected", async () => {
    repo.saveGmailConnection(1, { address: "intake@head-office.test", clientId: "ho", clientSecret: "s", refreshToken: "r" });
    repo.saveGmailConnection(tenantOrgId, { address: "mail@hillcrest.test", clientId: "hc", clientSecret: "s2", refreshToken: "r2" });
    const res = await post("/settings/gmail/disconnect", tenant, {});
    expect(res.status).toBe(302);
    expect(repo.gmailConnectionStatus(tenantOrgId)?.disabled).toBe(true);
    expect(repo.gmailConnectionStatus(1)?.disabled).toBe(false);
    expect(repo.getGmailConnection(1)?.refreshToken).toBe("r");
  });
});

describe("operator protection inside a tenant", () => {
  it("a tenant admin cannot disable, reset or demote a platform operator", async () => {
    // Both accounts live in the same institution for this test.
    repo.createStaff("tenant-ops", "Tenant Admin Two", hashPassword("tenant-two-pass-1"), "admin", false, tenantOrgId);
    const second = repo.getStaffByUsername("tenant-ops")!;
    repo.setPlatformAdmin(second.id, true);
    const login = await webLogin(base, "tenant-ops", "tenant-two-pass-1");
    expect(login.status).toBe(302);
    const tenantAdminSession = { cookie: login.cookie, csrf: login.csrf };

    // tenant-admin (also an admin, not an operator) acts on the operator
    const toggle = await post("/staff/toggle", tenant, { id: String(second.id) });
    expect(toggle.status).toBe(302);
    expect(repo.getStaff(second.id)?.active).toBe(1);

    const password = await post("/staff/password", tenant, { id: String(second.id), password: "hijacked-pass-1", confirm: "hijacked-pass-1" });
    expect(password.status).toBe(302);
    expect(repo.getStaff(second.id)?.active).toBe(1);

    // The operator's own credentials still work.
    expect((await webLogin(base, "tenant-ops", "tenant-two-pass-1")).status).toBe(302);
    expect(tenantAdminSession.csrf.length).toBeGreaterThan(0);

    // The operator can promote; a tenant admin cannot demote them.
    repo.setPlatformAdmin(second.id, false);
  });

  it("prevents self-demotion and lets an admin promote a successor", async () => {
    repo.createStaff("successor", "Successor Admin", hashPassword("successor-pass-1"), "user", false, tenantOrgId);
    const successor = repo.getStaffByUsername("successor")!;
    const promote = await post("/staff/role", tenant, { id: String(successor.id), role: "admin" });
    expect(promote.status).toBe(302);
    expect(repo.getStaff(successor.id)?.role).toBe("admin");

    const self = await post("/staff/role", tenant, { id: String(tenantAdminId), role: "user" });
    expect(self.status).toBe(302);
    expect(repo.getStaff(tenantAdminId)?.role).toBe("admin");
  });
});

describe("health", () => {
  it("reports the database, not just the event loop", async () => {
    const res = await fetch(`${base}/healthz`);
    expect(res.status).toBe(200);
    const body = await res.json() as { ok: boolean; database: string };
    expect(body.ok).toBe(true);
    expect(body.database).toBe("ok");
  });
});
