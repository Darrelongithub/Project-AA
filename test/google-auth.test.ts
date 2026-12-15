import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Server } from "node:http";
import { openDb } from "../src/db/db";
import { Repo } from "../src/db/repo";
import { seedDefaults } from "../src/db/seed";
import { hashPassword } from "../src/util/password";
import { createApp } from "../src/web/server";
import type { PipelineContext } from "../src/pipeline/adapters";
import { configureTestOrganization } from "./helpers";

const ENV_KEYS = ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "GOOGLE_ALLOWED_DOMAIN", "GOOGLE_ALLOW_SIGNUP"] as const;
const previousEnv = new Map<string, string | undefined>();
const httpFetch = globalThis.fetch.bind(globalThis);
let repo: Repo;
let server: Server | undefined;
let base = "";
let admin: { token: string; csrf: string };
let staff: { token: string; csrf: string };
let adminId: number;
let staffId: number;

function cookie(sessionToken: string, browserToken?: string): string {
  return `sid=${sessionToken}${browserToken ? `; oauth_browser=${browserToken}` : ""}`;
}

function browserToken(response: Response): string {
  const header = response.headers.get("set-cookie") ?? "";
  const match = /(?:^|[,; ]+)oauth_browser=([a-f0-9]{64})(?:;|$)/i.exec(header);
  if (!match) throw new Error(`oauth_browser cookie missing: ${header}`);
  return match[1];
}

function responseJson(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

function stubGoogleFetch(identity: { sub: string; email: string; email_verified?: boolean }, tokenExtra: Record<string, unknown> = {}) {
  const fetchMock = vi.fn(async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === "https://oauth2.googleapis.com/token") {
      return responseJson({ access_token: "mock-access", ...tokenExtra });
    }
    if (url === "https://openidconnect.googleapis.com/v1/userinfo") {
      return responseJson({ email_verified: true, name: "Test Person", ...identity });
    }
    return responseJson({ error: "unexpected_url" }, 404);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

beforeEach(async () => {
  for (const key of ENV_KEYS) previousEnv.set(key, process.env[key]);
  process.env.GOOGLE_CLIENT_ID = "test-client-id";
  process.env.GOOGLE_CLIENT_SECRET = "test-client-secret";
  delete process.env.GOOGLE_ALLOWED_DOMAIN;
  delete process.env.GOOGLE_ALLOW_SIGNUP;

  repo = new Repo(openDb(":memory:"));
  seedDefaults(repo);
  configureTestOrganization(repo);
  repo.createStaff("admin", "Test Admin", hashPassword("admin-password-123"), "admin");
  repo.createStaff("staff", "Test Staff", hashPassword("staff-password-123"), "user");
  adminId = repo.getStaffByUsername("admin")!.id;
  staffId = repo.getStaffByUsername("staff")!.id;
  repo.linkGoogleAccount(adminId, "admin@example.test", "google-sub-admin");
  admin = repo.createSession(adminId);
  staff = repo.createSession(staffId);

  const ctx: PipelineContext = { repo, adapters: { vision: null as never, watcher: null as never, sender: null as never } };
  server = createApp({ repo, ctx, gmailProfileVerifier: async (input) => ({ emailAddress: input.address, messagesTotal: 0 }) }).listen(0);
  await new Promise<void>((resolve) => server!.once("listening", resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterEach(async () => {
  vi.unstubAllGlobals();
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = undefined;
  repo.db.close();
  for (const key of ENV_KEYS) {
    const value = previousEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  previousEnv.clear();
});

async function beginLogin() {
  const response = await httpFetch(`${base}/auth/google`, { redirect: "manual" });
  expect(response.status).toBe(302);
  const authorize = new URL(response.headers.get("location")!);
  return { response, authorize, browser: browserToken(response) };
}

async function beginLink(session: { token: string; csrf: string }) {
  return httpFetch(`${base}/auth/google/link`, {
    method: "POST",
    redirect: "manual",
    headers: { cookie: cookie(session.token), "content-type": "application/x-www-form-urlencoded" },
    body: `_csrf=${encodeURIComponent(session.csrf)}`,
  });
}

describe("Google customer signup", () => {
  it("creates a separate customer workspace once and rejects callback replay", async () => {
    const initial = repo.listOrganizations().length;
    stubGoogleFetch({ sub: "new-customer-sub", email: "customer@example.test" });
    const begin = async () => {
      const response = await httpFetch(`${base}/auth/google/signup`, { redirect: "manual" });
      return { browser: browserToken(response), state: new URL(response.headers.get("location")!).searchParams.get("state")! };
    };
    const flow = await begin();
    const callbackUrl = `${base}/auth/google/callback?state=${flow.state}&code=mock-code`;
    const callback = await httpFetch(callbackUrl, { headers: { cookie: cookie("", flow.browser) }, redirect: "manual" });
    expect(callback.headers.get("location")).toBe("/");
    expect(callback.headers.get("set-cookie")).toContain("sid=");
    const customer = repo.getStaffByGoogleSub("new-customer-sub")!;
    expect(customer.role).toBe("admin");
    expect(repo.isPlatformAdmin(customer.id)).toBe(false);
    expect(repo.getSession(repo.createSession(customer.id).token)?.staff.can_switch_org).toBe(false);
    expect(repo.listOrganizations()).toHaveLength(initial + 1);
    expect(repo.db.prepare("SELECT status FROM billing_subscriptions WHERE organization_id = ?").get(customer.organization_id)).toEqual({ status: "card_required" });
    const replay = await httpFetch(callbackUrl, { headers: { cookie: cookie("", flow.browser) }, redirect: "manual" });
    expect(decodeURIComponent(replay.headers.get("location")!)).toContain("could not be verified");
    const second = await begin();
    const returning = await httpFetch(`${base}/auth/google/callback?state=${second.state}&code=mock-code`, { headers: { cookie: cookie("", second.browser) }, redirect: "manual" });
    expect(returning.headers.get("location")).toBe("/");
    expect(repo.listOrganizations()).toHaveLength(initial + 1);
    const customerSession = repo.createSession(customer.id);
    const forbidden = await httpFetch(`${base}/platform`, { redirect: "manual", headers: { cookie: cookie(customerSession.token) } });
    expect(forbidden.status).toBe(403);
  });
});

describe("Google identity OAuth security and behavior", () => {
  it("expires state, binds it to the initiating browser, and atomically permits only one consume", () => {
    const state = "e".repeat(64);
    const browser = "f".repeat(64);
    repo.createOAuthTransaction({
      state, browserToken: browser, purpose: "google_login", staffId: null,
      // Sign-in authenticates a person, not a mailbox: no tenant is bound.
      organizationId: null,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    expect(repo.consumeOAuthTransaction({ state, browserToken: "0".repeat(64), staffId: null })).toBeNull();
    // A person-level transaction carries no tenant; the returned record says so.
    expect(repo.consumeOAuthTransaction({ state, browserToken: browser, staffId: null })).toEqual({ purpose: "google_login", staffId: null, organizationId: null });
    expect(repo.consumeOAuthTransaction({ state, browserToken: browser, staffId: null })).toBeNull();

    const expired = "1".repeat(64);
    repo.createOAuthTransaction({
      state: expired, browserToken: browser, purpose: "google_login", staffId: null,
      organizationId: null,
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
    });
    expect(repo.consumeOAuthTransaction({ state: expired, browserToken: browser, staffId: null })).toBeNull();
  });

  it("uses browser-bound, independent state and requests no Gmail scopes", async () => {
    const first = await beginLogin();
    const second = await beginLogin();
    expect(first.authorize.searchParams.get("scope")).toBe("openid email profile");
    expect(first.authorize.searchParams.has("access_type")).toBe(false);
    expect(first.authorize.searchParams.get("scope")).not.toMatch(/gmail/i);
    expect(first.authorize.searchParams.get("state")).toMatch(/^[a-f0-9]{64}$/);
    expect(second.authorize.searchParams.get("state")).not.toBe(first.authorize.searchParams.get("state"));
    expect(repo.db.prepare("SELECT COUNT(*) AS n FROM oauth_transactions WHERE purpose = 'google_login'").get()).toEqual({ n: 2 });

    const rejected = await httpFetch(`${base}/auth/google/callback?state=${first.authorize.searchParams.get("state")}&code=unused`, {
      headers: { cookie: cookie("", second.browser) }, redirect: "manual",
    });
    expect(rejected.status).toBe(302);
    expect(decodeURIComponent(rejected.headers.get("location")!)).toContain("could not be verified");
  });

  it("does not let an unlinked Google account replace the workspace Gmail token or auto-login by username", async () => {
    // The head-office organization's mailbox connection stands in for "the
    // workspace Gmail token" of old: signing in with Google must not touch it.
    repo.saveMailConnection(1, { address: "intake@example.org", clientId: "cid", refreshToken: "existing-workspace-refresh-token", disabled: "1" });
    repo.createStaff("victim", "Victim Account", hashPassword("victim-password-123"), "user");
    const flow = await beginLogin();
    const fetchMock = stubGoogleFetch(
      { sub: "attacker-google-sub", email: "victim@example.test" },
      { refresh_token: "attacker-mailbox-token" },
    );

    const callback = await httpFetch(`${base}/auth/google/callback?state=${flow.authorize.searchParams.get("state")}&code=mock-code`, {
      headers: { cookie: cookie("", flow.browser) }, redirect: "manual",
    });
    expect(callback.status, await callback.text()).toBe(302);
    expect(decodeURIComponent(callback.headers.get("location")!)).toContain("No staff account is linked");
    expect(callback.headers.get("set-cookie") ?? "").not.toContain("sid=");
    const connection = repo.getMailConnection(1)!;
    expect(connection.refresh_token).toBe("existing-workspace-refresh-token");
    expect(connection.disabled).toBe("1");
    expect(repo.getStaffByGoogleSub("attacker-google-sub")).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("requires CSRF to initiate linking, binds the callback to that staff session, and rejects identity takeover", async () => {
    const noCsrf = await httpFetch(`${base}/auth/google/link`, {
      method: "POST", headers: { cookie: cookie(staff.token), "content-type": "application/x-www-form-urlencoded" }, body: "", redirect: "manual",
    });
    expect(noCsrf.status).toBe(403);

    const start = await beginLink(staff);
    expect(start.status).toBe(302);
    const authorize = new URL(start.headers.get("location")!);
    const browser = browserToken(start);
    expect(authorize.searchParams.get("scope")).toBe("openid email profile");
    const fetchMock = stubGoogleFetch({ sub: "google-sub-admin", email: "admin@example.test" });

    const callback = await httpFetch(`${base}/auth/google/callback?state=${authorize.searchParams.get("state")}&code=mock-code`, {
      headers: { cookie: cookie(staff.token, browser) }, redirect: "manual",
    });
    expect(callback.status).toBe(302);
    expect(decodeURIComponent(callback.headers.get("location")!)).toContain("already linked to another staff account");
    expect(repo.getStaffByGoogleSub("google-sub-admin")?.id).toBe(adminId);
    expect(repo.getGoogleEmailForStaff(staffId)).toBeNull();
    expect(repo.getMailConnection(1)?.refresh_token ?? "").toBe("");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("links a verified identity only to the initiating account and keeps identity OAuth separate from Gmail", async () => {
    repo.saveMailConnection(1, { address: "intake@example.org", clientId: "cid", refreshToken: "mailbox-token" });
    const start = await beginLink(staff);
    const authorize = new URL(start.headers.get("location")!);
    const browser = browserToken(start);
    stubGoogleFetch({ sub: "google-sub-staff", email: "staff@example.test" }, { refresh_token: "must-not-be-stored" });

    const callback = await httpFetch(`${base}/auth/google/callback?state=${authorize.searchParams.get("state")}&code=mock-code`, {
      headers: { cookie: cookie(staff.token, browser) }, redirect: "manual",
    });
    expect(callback.status).toBe(302);
    expect(decodeURIComponent(callback.headers.get("location")!)).toContain("Google account linked successfully");
    expect(repo.getStaffByGoogleSub("google-sub-staff")?.id).toBe(staffId);
    expect(repo.getGoogleEmailForStaff(staffId)).toBe("staff@example.test");
    expect(repo.getMailConnection(1)?.refresh_token).toBe("mailbox-token");

    const account = await httpFetch(`${base}/account`, { headers: { cookie: cookie(staff.token) } });
    expect(await account.text()).toContain("Linked as <b>staff@example.test</b>");
  });

  it("signs in only the account linked by immutable Google subject and never uses the Gmail token response", async () => {
    repo.saveMailConnection(1, { address: "intake@example.org", clientId: "cid", refreshToken: "workspace-mail-token" });
    const flow = await beginLogin();
    stubGoogleFetch({ sub: "google-sub-admin", email: "admin@example.test" }, { refresh_token: "not-for-login" });

    const callback = await httpFetch(`${base}/auth/google/callback?state=${flow.authorize.searchParams.get("state")}&code=mock-code`, {
      headers: { cookie: cookie("", flow.browser) }, redirect: "manual",
    });
    expect(callback.status).toBe(302);
    expect(callback.headers.get("location")).toBe("/");
    expect(callback.headers.get("set-cookie")).toContain("sid=");
    expect(repo.getMailConnection(1)?.refresh_token).toBe("workspace-mail-token");
  });

  it("stores Gmail refresh credentials only through the admin-bound Gmail authorization callback", async () => {
    // The OAuth client and mailbox belong to the organization that authorizes them.
    repo.saveMailConnection(1, { address: "mailbox@example.test", clientId: "gmail-client-id", clientSecret: "gmail-client-secret" });
    const start = await httpFetch(`${base}/settings/gmail/connect`, {
      headers: { cookie: cookie(admin.token) }, redirect: "manual",
    });
    expect(start.status).toBe(302);
    const authorize = new URL(start.headers.get("location")!);
    const browser = browserToken(start);
    expect(authorize.searchParams.get("scope")).toContain("gmail.readonly");
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes("tokeninfo")) return responseJson({ scope: "https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send" });
      return responseJson({ refresh_token: "verified-mailbox-token", access_token: "mock-mailbox-access", expires_in: 3600 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const wrongSession = await httpFetch(`${base}/settings/gmail/callback?state=${authorize.searchParams.get("state")}&code=mock-code`, {
      headers: { cookie: cookie(staff.token, browser) }, redirect: "manual",
    });
    expect(wrongSession.status).toBe(403);
    expect(repo.getMailConnection(1)?.refresh_token ?? "").toBe("");
    expect(fetchMock).not.toHaveBeenCalled();

    const callback = await httpFetch(`${base}/settings/gmail/callback?state=${authorize.searchParams.get("state")}&code=mock-code`, {
      headers: { cookie: cookie(admin.token, browser) }, redirect: "manual",
    });
    expect(callback.status).toBe(302);
    expect(repo.getMailConnection(1)?.refresh_token).toBe("verified-mailbox-token");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
