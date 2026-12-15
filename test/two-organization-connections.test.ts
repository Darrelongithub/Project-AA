/**
 * Item 5 of the shared-tenant directive: TWO institutions, each with its own
 * mailbox, exercised through the REAL routes.
 *
 * What must hold:
 *   - a credential save, OAuth start/callback and disconnect act on the acting
 *     institution only;
 *   - sync and backfill are scoped to one institution's connection;
 *   - the outbound sender is chosen per institution;
 *   - changing, breaking or disconnecting B leaves A byte-for-byte intact.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as http from "node:http";
import type { Server } from "http";
import { openDb } from "../src/db/db";
import { Repo } from "../src/db/repo";
import { seedDefaults } from "../src/db/seed";
import { hashPassword } from "../src/util/password";
import { createApp } from "../src/web/server";
import { MockSender, MockVisionAdapter, senderDeliversFor, type EmailSender, type SendExtras, type PipelineContext } from "../src/pipeline/adapters";
import { makeHeuristicWatcher } from "../src/watcher";
import { connectionCredentials, connectionIsConnected } from "../src/ingestion/connections";
import { webLogin } from "./helpers";

let repo: Repo;
let server: Server | undefined;
let base = "";
let a: { cookie: string; csrf: string };
let b: { cookie: string; csrf: string };
let orgA = 0;
let orgB = 0;
let profileAddress = "intake@beta.example";

async function post(session: { cookie: string; csrf: string }, path: string, body: Record<string, string>): Promise<Response> {
  return fetch(`${base}${path}`, {
    method: "POST",
    headers: { cookie: session.cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ _csrf: session.csrf, ...body }).toString(),
    redirect: "manual",
  });
}

/**
 * Bypass the global fetch. These tests stub `fetch` to fake Google's token
 * endpoint, and the test client itself uses fetch — an http request keeps the
 * two apart.
 */
function httpGet(path: string, cookieHeader: string): Promise<{ status: number; location: string; setCookie: string }> {
  const port = (server!.address() as { port: number }).port;
  return new Promise((resolve, reject) => {
    http.get({ host: "127.0.0.1", port, path, headers: { Cookie: cookieHeader } }, (res) => {
      res.resume();
      resolve({ status: res.statusCode ?? 0, location: String(res.headers.location ?? ""), setCookie: String(res.headers["set-cookie"] ?? "") });
    }).on("error", reject);
  });
}

async function startOAuth(session: { cookie: string }): Promise<{ state: string; browser: string }> {
  const start = await httpGet("/settings/gmail/connect", session.cookie);
  const browser = /oauth_browser=([a-f0-9]+)/.exec(start.setCookie)?.[1] ?? "";
  return { state: new URL(start.location, base).searchParams.get("state")!, browser };
}

function stubGoogleGrant(scopes = "https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send", refreshToken = "sandbox-refresh-token"): void {
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
    const url = String(input);
    const body = url.includes("tokeninfo") ? { scope: scopes }
      : { refresh_token: refreshToken, access_token: "sandbox-access-token", expires_in: 3600 };
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }));
}

/** A connection A that must survive everything done to B. */
function connectA(): void {
  repo.saveGmailConnection(orgA, {
    address: "intake@alpha.example", clientId: "alpha-client", clientSecret: "alpha-secret", refreshToken: "alpha-token",
  });
}

beforeEach(async () => {
  repo = new Repo(openDb(":memory:"));
  seedDefaults(repo);
  const org1 = repo.createOrganization({ name: "Alpha Cooperative", refPrefix: "ALP" });
  const org2 = repo.createOrganization({ name: "Beta Freight", refPrefix: "BET" });
  orgA = org1.id;
  orgB = org2.id;
  repo.createStaff("alpha-admin", "Alpha Admin", hashPassword("alpha-pass-1"), "admin", false, orgA);
  repo.createStaff("beta-admin", "Beta Admin", hashPassword("beta-pass-1"), "admin", false, orgB);

  const sender = new MockSender();
  const ctx: PipelineContext = { repo, adapters: { vision: new MockVisionAdapter(), watcher: makeHeuristicWatcher(), sender } };
  profileAddress = "intake@beta.example";
  const app = createApp({ repo, ctx, gmailProfileVerifier: async () => ({ emailAddress: profileAddress, messagesTotal: 0 }) });
  await new Promise<void>((resolve) => { server = app.listen(0, "127.0.0.1", () => resolve()); });
  base = `http://127.0.0.1:${(server!.address() as { port: number }).port}`;
  a = await webLogin(base, "alpha-admin", "alpha-pass-1");
  b = await webLogin(base, "beta-admin", "beta-pass-1");
});

afterEach(() => {
  server?.close();
  server = undefined;
  vi.unstubAllGlobals();
});

describe("two institutions, two mailboxes", () => {
  it("credentials saved by B do not touch A", async () => {
    connectA();
    const before = JSON.stringify(repo.getGmailConnection(orgA));

    const saved = await post(b, "/settings/gmail/credentials", {
      gmail_address: "intake@beta.example", gmail_client_id: "beta-client",
      gmail_client_secret: "beta-secret", gmail_refresh_token_manual: "beta-token",
    });
    expect(saved.status).toBe(302);

    expect(repo.getGmailConnection(orgB)?.address).toBe("intake@beta.example");
    expect(repo.getGmailConnection(orgA)).toBeTruthy();
    expect(JSON.stringify(repo.getGmailConnection(orgA))).toBe(before);
  });

  it("the OAuth callback writes only to the institution that started the flow", async () => {
    connectA();
    repo.saveGmailConnection(orgB, { address: "intake@beta.example", clientId: "beta-client", clientSecret: "beta-secret" });
    const before = JSON.stringify(repo.getGmailConnection(orgA));

    const start = await fetch(`${base}/settings/gmail/connect`, { headers: { cookie: b.cookie }, redirect: "manual" });
    expect(start.status).toBe(302);
    const authorize = new URL(start.headers.get("location")!);
    const browser = /oauth_browser=([a-f0-9]+)/.exec(start.headers.get("set-cookie") ?? "")?.[1] ?? "";
    const state = authorize.searchParams.get("state")!;
    // The transaction remembers WHICH institution started it.
    const row = repo.db.prepare("SELECT organization_id FROM oauth_transactions ORDER BY created_at DESC LIMIT 1").get() as { organization_id: number | null };
    expect(row.organization_id).toBe(orgB);

    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      const body = url.includes("tokeninfo")
        ? { scope: "https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send" }
        : { refresh_token: "beta-fresh-token", access_token: "sandbox-access-token", expires_in: 3600 };
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    }));
    const callback = await httpGet(`/settings/gmail/callback?state=${state}&code=code-for-beta`, `${b.cookie}; oauth_browser=${browser}`);
    expect(callback.status).toBe(302);
    expect(repo.getGmailConnection(orgB)?.refreshToken).toBe("beta-fresh-token");
    expect(JSON.stringify(repo.getGmailConnection(orgA))).toBe(before);

    // And A's session cannot finish B's flow even if it learns the state.
    const second = await httpGet("/settings/gmail/connect", b.cookie);
    const stateB = new URL(second.location, base).searchParams.get("state")!;
    const browserB = /oauth_browser=([a-f0-9]+)/.exec(second.setCookie)?.[1] ?? "";
    const betaBefore = JSON.stringify(repo.getGmailConnection(orgB));
    const stolen = await httpGet(`/settings/gmail/callback?state=${stateB}&code=code`, `${a.cookie}; oauth_browser=${browserB}`);
    // Another institution's session cannot consume the state (it is bound to
    // the administrator who started the flow), and nothing is written.
    expect(stolen.status).toBe(302);
    expect(decodeURIComponent(stolen.location)).toMatch(/could not be verified/i);
    expect(JSON.stringify(repo.getGmailConnection(orgB))).toBe(betaBefore);
  });

  it("stores the verified Gmail profile address, scopes and verification timestamp, replacing typed address", async () => {
    repo.saveMailConnection(orgB, { address: "typed@beta.example", clientId: "beta-client", clientSecret: "beta-secret" });
    profileAddress = "actual@beta.example";
    const flow = await startOAuth(b);
    stubGoogleGrant(undefined, "beta-verified-token");
    const callback = await httpGet(`/settings/gmail/callback?state=${flow.state}&code=verified-code`, `${b.cookie}; oauth_browser=${flow.browser}`);
    expect(callback.status).toBe(302);
    const saved = repo.getMailConnection(orgB)!;
    expect(saved.address).toBe("actual@beta.example");
    expect(saved.refresh_token).toBe("beta-verified-token");
    expect(saved.lifecycle_state).toBe("connected");
    expect(saved.granted_scopes).toContain("gmail.readonly");
    expect(saved.granted_scopes).toContain("gmail.send");
    expect(saved.verified_at).toBeTruthy();
    expect(repo.getMailConnection(orgA)).toBeNull();
  });

  it("refuses a verified profile address bound to another organization without partial persistence", async () => {
    connectA();
    repo.saveMailConnection(orgB, { address: "typed@beta.example", clientId: "beta-client", clientSecret: "beta-secret" });
    profileAddress = "intake@alpha.example";
    const flow = await startOAuth(b);
    stubGoogleGrant(undefined, "cross-tenant-token");
    const callback = await httpGet(`/settings/gmail/callback?state=${flow.state}&code=verified-code`, `${b.cookie}; oauth_browser=${flow.browser}`);
    expect(decodeURIComponent(callback.location)).toMatch(/already connected to another organization/i);
    expect(repo.getMailConnection(orgB)?.refresh_token).toBe("");
    expect(repo.getMailConnection(orgB)?.address).toBe("typed@beta.example");
    expect((repo.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE event='gmail_connect_rejected_cross_tenant'").get() as { n: number }).n).toBe(1);
    expect(repo.getMailConnection(orgA)?.refresh_token).toBe("alpha-token");
  });

  it("refuses scope-deficient grants before calling profile verification or saving credentials", async () => {
    repo.saveMailConnection(orgB, { address: "typed@beta.example", clientId: "beta-client", clientSecret: "beta-secret" });
    const before = JSON.stringify(repo.getMailConnection(orgB));
    const flow = await startOAuth(b);
    stubGoogleGrant("https://www.googleapis.com/auth/gmail.readonly", "scope-deficient-token");
    const callback = await httpGet(`/settings/gmail/callback?state=${flow.state}&code=verified-code`, `${b.cookie}; oauth_browser=${flow.browser}`);
    expect(decodeURIComponent(callback.location)).toMatch(/did not grant both required permissions/i);
    expect(JSON.stringify(repo.getMailConnection(orgB))).toBe(before);
    expect((repo.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE event='gmail_connect_rejected_scope'").get() as { n: number }).n).toBe(1);
  });

  it("stops for owner review when Google returns an unexpected Gmail scope identifier", async () => {
    repo.saveMailConnection(orgB, { address: "typed@beta.example", clientId: "beta-client", clientSecret: "beta-secret" });
    const before = JSON.stringify(repo.getMailConnection(orgB));
    const flow = await startOAuth(b);
    stubGoogleGrant("https://www.googleapis.com/auth/gmail.modify", "unexpected-scope-token");
    const callback = await httpGet(`/settings/gmail/callback?state=${flow.state}&code=unexpected-scope`, `${b.cookie}; oauth_browser=${flow.browser}`);
    expect(decodeURIComponent(callback.location)).toMatch(/unexpected Gmail permission identifier/i);
    expect(JSON.stringify(repo.getMailConnection(orgB))).toBe(before);
    expect((repo.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE event='gmail_connect_scope_strings_unexpected'").get() as { n: number }).n).toBe(1);
  });

  it("refuses a profile-less OAuth grant without saving any credential", async () => {
    repo.saveMailConnection(orgB, { address: "typed@beta.example", clientId: "beta-client", clientSecret: "beta-secret" });
    const before = JSON.stringify(repo.getMailConnection(orgB));
    profileAddress = "";
    const flow = await startOAuth(b);
    stubGoogleGrant(undefined, "profileless-token");
    const callback = await httpGet(`/settings/gmail/callback?state=${flow.state}&code=profileless-code`, `${b.cookie}; oauth_browser=${flow.browser}`);
    expect(decodeURIComponent(callback.location)).toMatch(/could not verify the mailbox address/i);
    expect(JSON.stringify(repo.getMailConnection(orgB))).toBe(before);
    expect((repo.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE event='gmail_connect_rejected_profile'").get() as { n: number }).n).toBe(1);
  });

  it("manual credentials cannot reuse a different tenant's address or refresh token", async () => {
    connectA();
    const before = JSON.stringify(repo.getMailConnection(orgA));
    await post(b, "/settings/gmail/credentials", {
      gmail_address: "intake@alpha.example", gmail_client_id: "beta-client",
      gmail_client_secret: "beta-secret", gmail_refresh_token_manual: "alpha-token",
    });
    expect(repo.getMailConnection(orgB)).toBeNull();
    expect(JSON.stringify(repo.getMailConnection(orgA))).toBe(before);
    expect((repo.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE event='gmail_connect_rejected_cross_tenant'").get() as { n: number }).n).toBe(1);
  });

  it("disconnecting B leaves A connected and able to send", async () => {
    connectA();
    repo.saveGmailConnection(orgB, {
      address: "intake@beta.example", clientId: "beta-client", clientSecret: "beta-secret", refreshToken: "beta-token",
    });
    const before = JSON.stringify(repo.getGmailConnection(orgA));
    const nativeFetch = globalThis.fetch.bind(globalThis);
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) =>
      String(input).includes("oauth2.googleapis.com/revoke")
        ? new Response(null, { status: 200 })
        : nativeFetch(input, init)));

    const out = await post(b, "/settings/gmail/disconnect", {});
    expect(out.status).toBe(302);
    expect(repo.gmailConnectionStatus(orgB)?.disabled).toBe(true);
    expect(repo.getGmailConnection(orgB)?.refreshToken).toBe("");
    expect(connectionCredentials(repo.getMailConnection(orgB))).toBeNull();
    expect(connectionIsConnected(repo.getMailConnection(orgB))).toBe(false);

    expect(JSON.stringify(repo.getGmailConnection(orgA))).toBe(before);
    expect(connectionCredentials(repo.getMailConnection(orgA))?.refreshToken).toBe("alpha-token");
  });

  it("sync and backfill are asked for one institution, and only that one", async () => {
    connectA();
    repo.saveGmailConnection(orgB, {
      address: "intake@beta.example", clientId: "beta-client", clientSecret: "beta-secret", refreshToken: "beta-token",
    });
    const syncCalls: number[] = [];
    const backfillCalls: Array<[number, number]> = [];
    const ctx: PipelineContext = { repo, adapters: { vision: new MockVisionAdapter(), watcher: makeHeuristicWatcher(), sender: new MockSender() } };
    const app = createApp({
      repo, ctx,
      organizationSync: async (organizationId: number) => { syncCalls.push(organizationId); return { ran: true, result: null }; },
      organizationBackfill: async (organizationId: number, days: number) => {
        backfillCalls.push([organizationId, days]);
        return { ran: true, result: null };
      },
    });
    server?.close();
    await new Promise<void>((resolve) => { server = app.listen(0, "127.0.0.1", () => resolve()); });
    base = `http://127.0.0.1:${(server!.address() as { port: number }).port}`;
    a = await webLogin(base, "alpha-admin", "alpha-pass-1");
    b = await webLogin(base, "beta-admin", "beta-pass-1");

    expect((await post(a, "/settings/gmail/sync", {})).status).toBe(302);
    expect((await post(b, "/settings/gmail/backfill", { days: "90" })).status).toBe(302);
    expect(syncCalls).toEqual([orgA]);
    expect(backfillCalls).toEqual([[orgB, 90]]);
    // Neither request touched the other institution's sync state.
    expect(repo.gmailConnectionStatus(orgB)?.lastSyncAt ?? "").toBe("");
  });

  it("outbound mail is sent by the institution's own sender", async () => {
    const sent: Array<{ organizationId?: number; to: string }> = [];
    const recording = (tag: string, owners: number[]): EmailSender => ({
      delivers: true,
      deliversFor: (organizationId: number) => owners.includes(organizationId),
      async send(to: string, _subject: string, _body: string, _threadId: string, _extras: SendExtras | undefined, organizationId: number) {
        sent.push({ organizationId, to });
        if (!organizationId) throw new Error(`${tag} sent without an organization`);
        return { providerMessageId: `${tag}-message-${sent.length}`, providerThreadId: null };
      },
    });
    const sender = recording("A", [orgA]);
    expect(senderDeliversFor(sender, orgA)).toBe(true);
    // The institution with no connection never borrows another's sender.
    expect(senderDeliversFor(sender, orgB)).toBe(false);

    await sender.send("applicant@example.test", "s", "b", "t", undefined, orgA);
    expect(sent).toEqual([{ organizationId: orgA, to: "applicant@example.test" }]);
  });

  it("connectionCredentials never lends one tenant's token to another", () => {
    connectA();
    expect(repo.getMailConnection(orgB)).toBeNull();
    expect(connectionCredentials(repo.getMailConnection(orgB))).toBeNull();
    const alpha = connectionCredentials(repo.getMailConnection(orgA))!;
    expect(alpha.refreshToken).toBe("alpha-token");
    expect(alpha.address).toBe("intake@alpha.example");
    // An environment OAuth client is installation configuration, not a token:
    // it may complete a missing client secret, never a missing refresh token.
    expect(connectionCredentials(repo.getMailConnection(orgB), { clientSecret: "env-secret" })).toBeNull();
    expect(connectionCredentials({ ...repo.getMailConnection(orgA)!, client_secret: "" }, { clientSecret: "env-secret" })?.clientSecret)
      .toBe("env-secret");
  });
});
