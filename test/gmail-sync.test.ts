/**
 * Gmail sync: visible window, configurable lookback, one-off backfill.
 *
 * Production feedback: "I can't see all my mail" / "Gmail doesn't refresh".
 * The 60-second poll exists and works — but it only ever fetched a 2-day
 * window (env-only), so everything older than 48h was never ingested and
 * the "All Mail" history could never actually be all mail. Now:
 *   - lookback window is an ORGANIZATION setting (default 14 days, env still
 *     overrides, clamped 1..365) and is SHOWN on that organization's card;
 *   - a one-off "Pull older mail" backfill (30/90/365 days) brings in
 *     history the poll never saw — for that organization's own mailbox;
 *   - when a piece of the connection is missing the failure names it
 *     instead of the opaque "Gmail is not connected".
 *
 * Since Agent 1 there is no installation-wide mailbox: every expectation here
 * is per-organization, and the routes act on the session's organization.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDb } from "../src/db/db";
import { Repo } from "../src/db/repo";
import { seedDefaults } from "../src/db/seed";
import { hashPassword } from "../src/util/password";
import { createApp } from "../src/web/server";
import { MockSender, type PipelineContext } from "../src/pipeline/adapters";
import { resolveLookbackDays } from "../src/ingestion/sync";
import { missingConnectionParts } from "../src/ingestion/connections";
import { configureTestOrganization, webLogin } from "./helpers";

let repo: Repo;

beforeEach(() => {
  repo = new Repo(openDb(":memory:"));
  seedDefaults(repo);
  configureTestOrganization(repo);
});

describe("resolveLookbackDays (organization setting > env > default, clamped)", () => {
  it("defaults to 14 days when nothing is configured", () => {
    expect(resolveLookbackDays(repo, 1, undefined)).toBe(14);
  });
  it("the organization's own setting wins over the env value", () => {
    repo.setOrganizationSetting(1, "gmail_lookback_days", "30");
    expect(resolveLookbackDays(repo, 1, 2)).toBe(30);
  });
  it("one organization's window does not move another's", () => {
    const other = repo.createOrganization({ name: "Other Tenant", refPrefix: "OTH" });
    repo.setOrganizationSetting(other.id, "gmail_lookback_days", "90");
    expect(resolveLookbackDays(repo, other.id, undefined)).toBe(90);
    expect(resolveLookbackDays(repo, 1, undefined)).toBe(14);
  });
  it("the env value wins when no setting is stored", () => {
    expect(resolveLookbackDays(repo, 1, 7)).toBe(7);
  });
  it("out-of-range values are clamped, not trusted", () => {
    repo.setOrganizationSetting(1, "gmail_lookback_days", "99999");
    expect(resolveLookbackDays(repo, 1, undefined)).toBe(365);
    repo.setOrganizationSetting(1, "gmail_lookback_days", "0");
    expect(resolveLookbackDays(repo, 1, undefined)).toBe(1);
  });
});

describe("missingConnectionParts names the missing pieces", () => {
  it("all four present → nothing missing", () => {
    expect(missingConnectionParts(
      { address: "a@b.c", client_id: "x", client_secret: "y", refresh_token: "z" } as never,
      {},
    )).toEqual([]);
  });
  it("a token-only connect names the two missing credentials", () => {
    expect(missingConnectionParts(
      { address: "a@b.c", client_id: "", client_secret: "", refresh_token: "z" } as never,
      {},
    ).sort()).toEqual(["client id", "client secret"]);
  });
  it("the client secret may come from the environment, and then is not missing", () => {
    expect(missingConnectionParts(
      { address: "a@b.c", client_id: "x", client_secret: "", refresh_token: "z" } as never,
      { clientSecret: "env-secret" },
    )).toEqual([]);
  });
});

describe("backfill route + settings card", () => {
  let server: ReturnType<ReturnType<typeof createApp>["listen"]>;
  let base = "";
  let backfillCalls: Array<{ organizationId: number; days: number }> = [];
  let admin: { cookie: string; csrf: string };

  function boot(): void {
    backfillCalls = [];
    repo.createOrganization({ name: "Example Service Cooperative", refPrefix: "ORG" });
    repo.saveMailConnection(1, { address: "office@example.org", clientId: "sync-client", clientSecret: "sync-secret", refreshToken: "sync-token", lifecycleState: "connected" });
    repo.createStaff("admin", "Sync Admin", hashPassword("admin123"), "admin");
    const sender = new MockSender();
    const ctx: PipelineContext = { repo, adapters: { vision: null as never, watcher: null as never, sender } };
    const app = createApp({
      repo,
      ctx,
      organizationSync: async () => ({ ran: true, result: null }),
      organizationBackfill: async (organizationId: number, days: number) => {
        backfillCalls.push({ organizationId, days });
        return { ran: true, result: null };
      },
    });
    server = app.listen(0);
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  }

  beforeEach(boot);
  afterEach(() => server?.close());

  it("POST /settings/gmail/backfill runs one pass for the SESSION's organization", async () => {
    admin = await webLogin(base, "admin", "admin123");
    const res = await fetch(`${base}/settings/gmail/backfill`, {
      method: "POST",
      headers: { cookie: admin.cookie, "content-type": "application/x-www-form-urlencoded" },
      body: `_csrf=${encodeURIComponent(admin.csrf)}&days=90`,
      redirect: "manual",
    });
    expect(res.status).toBe(302);
    expect(backfillCalls).toEqual([{ organizationId: 1, days: 90 }]);
    const audits = repo.recentAudit(5).filter((a) => a.event === "gmail_backfill");
    expect(audits.length).toBe(1);
    expect(audits[0].detail).toMatch(/90/);
    expect(audits[0].detail).toMatch(/organization 1/);
  });

  it("an organization id in the request body is ignored — the session decides the tenant", async () => {
    const other = repo.createOrganization({ name: "Victim Tenant", refPrefix: "VIC" });
    admin = await webLogin(base, "admin", "admin123");
    await fetch(`${base}/settings/gmail/backfill`, {
      method: "POST",
      headers: { cookie: admin.cookie, "content-type": "application/x-www-form-urlencoded" },
      body: `_csrf=${encodeURIComponent(admin.csrf)}&days=30&organization_id=${other.id}&organizationId=${other.id}`,
      redirect: "manual",
    });
    // Still the caller's own organization, never the one it named.
    expect(backfillCalls).toEqual([{ organizationId: 1, days: 30 }]);
  });

  it("rejects windows outside the offered choices", async () => {
    admin = await webLogin(base, "admin", "admin123");
    const res = await fetch(`${base}/settings/gmail/backfill`, {
      method: "POST",
      headers: { cookie: admin.cookie, "content-type": "application/x-www-form-urlencoded" },
      body: `_csrf=${encodeURIComponent(admin.csrf)}&days=7`,
      redirect: "manual",
    });
    expect(res.status).toBe(302); // bounced back with an error flash
    expect(backfillCalls).toEqual([]);
  });

  it("the settings card shows the fetch window and a backfill control when connected", async () => {
    admin = await webLogin(base, "admin", "admin123");
    repo.saveMailConnection(1, { address: "office@example.org", clientId: "x", clientSecret: "y", refreshToken: "z", lifecycleState: "connected" });
    const html = await (await fetch(`${base}/settings`, { headers: { cookie: admin.cookie } })).text();
    expect(html).toMatch(/last 14 days/i);
    expect(html).toMatch(/Pull older mail/i);
    expect(html).toContain("/settings/gmail/backfill");
  });

  it("a token-only connect warns about the exact missing credentials", async () => {
    admin = await webLogin(base, "admin", "admin123");
    repo.saveMailConnection(1, { address: "office@example.org", refreshToken: "z" });
    const html = await (await fetch(`${base}/settings`, { headers: { cookie: admin.cookie } })).text();
    expect(html).toMatch(/missing/i);
    expect(html).toMatch(/client id/i);
    expect(html).toMatch(/client secret/i);
  });
});
