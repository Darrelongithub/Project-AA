/**
 * AI usage is scoped to the account's own organization.
 *
 * A platform admin who has switched to viewing another organization must not
 * see that organization's (or anyone else's) credits/usage — the route refuses
 * with a proper page, and the sidebar/command palette stop advertising the
 * link while switched. Tenant protection is unchanged; only the bare-403 UX
 * and the dead link are fixed.
 */
import { afterEach, describe, expect, it } from "vitest";
import { Repo } from "../src/db/repo";
import { openDb } from "../src/db/db";
import { seedDefaults } from "../src/db/seed";
import { createApp } from "../src/web/server";
import { MockSender } from "../src/pipeline/adapters";
import { hashPassword } from "../src/util/password";
import { webLogin } from "./helpers";

describe("AI usage scope while viewing another organization", () => {
  let repo: Repo | undefined;
  let server: ReturnType<ReturnType<typeof createApp>["listen"]> | undefined;

  afterEach(() => {
    server?.close();
    server = undefined;
    repo?.db.close();
    repo = undefined;
  });

  it("refuses with a rendered page (not a bare 403) and hides the nav link while switched", async () => {
    repo = new Repo(openDb(":memory:"));
    seedDefaults(repo);
    const home = repo.createOrganization({ name: "Head Office" });
    const tenant = repo.createOrganization({ name: "Tenant Workspace" });
    // Cross-organization switching is a platform-owner action. Name the head
    // office before the login session (same fixture as switched-org tests).
    repo.setSetting("primary_organization_id", String(home.id));
    repo.createStaff("switch-admin", "Switching Admin", hashPassword("switch-pass-123"), "admin", false, home.id);

    const app = createApp({
      repo,
      ctx: { repo, adapters: { vision: null as never, watcher: null as never, sender: new MockSender() } },
    });
    server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server!.once("listening", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const login = await webLogin(base, "switch-admin", "switch-pass-123");
    expect(login.status).toBe(302);

    const switchTo = async (orgId: number) => {
      const res = await fetch(`${base}/org/switch`, {
        method: "POST",
        headers: { cookie: login.cookie, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ _csrf: login.csrf, organization_id: String(orgId) }).toString(),
        redirect: "manual",
      });
      expect(res.status).toBe(302);
    };
    const get = async (path: string) => fetch(`${base}${path}`, { headers: { cookie: login.cookie }, redirect: "manual" });

    // At home: the page renders and the sidebar/palette advertise it.
    const homeUsage = await get("/ai-usage");
    expect(homeUsage.status).toBe(200);
    const homeDashboard = await (await get("/")).text();
    expect(homeDashboard).toContain('<span class="nav-label">AI usage</span>');
    expect(homeDashboard).toContain('"label":"AI usage"');

    // Switched to the tenant: refusal is a rendered, explanatory page.
    await switchTo(tenant.id);
    const refused = await get("/ai-usage");
    expect(refused.status).toBe(403);
    const refusedBody = await refused.text();
    expect(refusedBody).toContain("Available only in your own organization");
    expect(refusedBody).toContain("organization switcher in the sidebar");
    expect(refusedBody).toContain("Skip to main content"); // full layout chrome, not a bare status body
    expect(refusedBody.trim()).not.toBe("Forbidden");

    // While switched, neither the sidebar nor the palette offers the link.
    const tenantDashboard = await (await get("/")).text();
    expect(tenantDashboard).not.toContain('<span class="nav-label">AI usage</span>');
    expect(tenantDashboard).not.toContain('"label":"AI usage"');

    // Back home: link and page are available again.
    await switchTo(home.id);
    const backDashboard = await (await get("/")).text();
    expect(backDashboard).toContain('<span class="nav-label">AI usage</span>');
    expect((await get("/ai-usage")).status).toBe(200);
  });
});
