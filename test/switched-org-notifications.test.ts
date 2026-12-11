import { afterEach, describe, expect, it } from "vitest";
import { Repo } from "../src/db/repo";
import { openDb } from "../src/db/db";
import { seedDefaults } from "../src/db/seed";
import { createApp } from "../src/web/server";
import { MockSender } from "../src/pipeline/adapters";
import { hashPassword } from "../src/util/password";
import { webLogin } from "./helpers";

describe("notifications follow an admin's active organization", () => {
  let repo: Repo | undefined;
  let server: ReturnType<ReturnType<typeof createApp>["listen"]> | undefined;

  afterEach(() => {
    server?.close();
    server = undefined;
    repo?.db.close();
    repo = undefined;
  });

  it("shows and marks read only the switched-to organization's notices", async () => {
    repo = new Repo(openDb(":memory:"));
    seedDefaults(repo);
    const home = repo.createOrganization({ name: "Head Office" });
    const tenant = repo.createOrganization({ name: "Switched Tenant" });
    // Cross-organization switching is a platform-owner action, never a normal
    // customer-admin permission. Name the head office before the login session.
    repo.setSetting("primary_organization_id", String(home.id));
    repo.createStaff("switch-admin", "Switching Admin", hashPassword("switch-pass-123"), "admin", false, home.id);
    const homeCase = repo.createCase({ emailAddress: "home@example.test", threadId: "home-thread", organizationId: home.id });
    const tenantCase = repo.createCase({ emailAddress: "tenant@example.test", threadId: "tenant-thread", organizationId: tenant.id });
    const adminId = repo.getStaffByUsername("switch-admin")!.id;

    repo.notify("case_update", "HOME_CASE_NOTICE", homeCase.id);
    repo.notify("workspace_update", "HOME_WORKSPACE_NOTICE", null, null, home.id, 0);
    repo.notify("staff_update", "HOME_STAFF_NOTICE", null, adminId);
    repo.notify("case_update", "TENANT_CASE_NOTICE", tenantCase.id);
    repo.notify("workspace_update", "TENANT_WORKSPACE_NOTICE", null, null, tenant.id, 0);

    const app = createApp({
      repo,
      ctx: { repo, adapters: { vision: null as never, watcher: null as never, sender: new MockSender() } },
    });
    server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server!.once("listening", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const login = await webLogin(base, "switch-admin", "switch-pass-123");
    expect(login.status).toBe(302);

    const dashboard = async () => (await fetch(`${base}/`, { headers: { cookie: login.cookie } })).text();
    const homePage = await dashboard();
    expect(homePage).toContain("HOME_CASE_NOTICE");
    expect(homePage).toContain("HOME_WORKSPACE_NOTICE");
    expect(homePage).toContain("HOME_STAFF_NOTICE");
    expect(homePage).not.toContain("TENANT_CASE_NOTICE");

    const switched = await fetch(`${base}/org/switch`, {
      method: "POST",
      headers: { cookie: login.cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ _csrf: login.csrf, organization_id: String(tenant.id) }).toString(),
      redirect: "manual",
    });
    expect(switched.status).toBe(302);

    const tenantPage = await dashboard();
    expect(tenantPage).toContain("TENANT_CASE_NOTICE");
    expect(tenantPage).toContain("TENANT_WORKSPACE_NOTICE");
    expect(tenantPage).not.toContain("HOME_CASE_NOTICE");
    expect(tenantPage).not.toContain("HOME_WORKSPACE_NOTICE");
    expect(tenantPage).not.toContain("HOME_STAFF_NOTICE");

    const marked = await fetch(`${base}/notifications/read-all`, {
      method: "POST",
      headers: { cookie: login.cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ _csrf: login.csrf }).toString(),
      redirect: "manual",
    });
    expect(marked.status).toBe(302);

    const states = Object.fromEntries((repo.db.prepare("SELECT message, read FROM notifications").all() as Array<{ message: string; read: number }>)
      .map((row) => [row.message, row.read]));
    expect(states).toMatchObject({
      HOME_CASE_NOTICE: 0,
      HOME_WORKSPACE_NOTICE: 0,
      HOME_STAFF_NOTICE: 0,
      TENANT_CASE_NOTICE: 1,
      TENANT_WORKSPACE_NOTICE: 1,
    });
  });
});
