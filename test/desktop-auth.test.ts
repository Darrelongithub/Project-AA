import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Server } from "node:http";
import { request as httpRequest } from "node:http";
import { openDb } from "../src/db/db";
import { Repo } from "../src/db/repo";
import { seedDefaults } from "../src/db/seed";
import { hashPassword } from "../src/util/password";
import { desktopVerifierChallenge } from "../src/util/desktop-auth";
import { createApp } from "../src/web/server";
import type { PipelineContext } from "../src/pipeline/adapters";
import { configureTestOrganization } from "./helpers";

const httpFetch = globalThis.fetch.bind(globalThis);
const ENV_KEYS = ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "COOKIE_SECURE", "COOKIE_PARTITIONED", "ARS_ALLOW_INSECURE_DEVELOPMENT"] as const;
const previousEnv = new Map<string, string | undefined>();
let repo: Repo;
let server: Server | undefined;
let base = "";
let admin: { token: string; csrf: string };
let adminId: number;

const verifier = Buffer.alloc(32, 7).toString("base64url");
const wrongVerifier = Buffer.alloc(32, 8).toString("base64url");
const challenge = desktopVerifierChallenge(verifier)!;
const state = Buffer.alloc(32, 1).toString("hex");

function cookie(sessionToken: string, browserToken?: string): string {
  return `sid=${sessionToken}${browserToken ? `; oauth_browser=${browserToken}` : ""}`;
}

function browserToken(response: Response): string {
  const header = response.headers.get("set-cookie") ?? "";
  const match = /(?:^|[,; ]+)oauth_browser=([a-f0-9]{64})(?:;|$)/i.exec(header);
  if (!match) throw new Error("oauth_browser cookie missing");
  return match[1];
}

function sessionToken(response: Response): string {
  const header = response.headers.getSetCookie().find((value) => value.startsWith("sid=")) ?? "";
  const match = /^sid=([a-f0-9]{64});/.exec(header);
  if (!match) throw new Error("sid cookie missing");
  return match[1];
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

function stubIdentity(): void {
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === "https://oauth2.googleapis.com/token") return json({ access_token: "identity-access" });
    if (url === "https://openidconnect.googleapis.com/v1/userinfo") {
      return json({ sub: "google-sub-admin", email: "admin@example.test", email_verified: true, name: "Test Admin" });
    }
    return json({ error: "unexpected_url" }, 404);
  }));
}

function stubMailbox(): void {
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === "https://oauth2.googleapis.com/token") {
      return json({ refresh_token: "verified-mailbox-token", access_token: "mailbox-access", expires_in: 3600 });
    }
    if (url.includes("tokeninfo")) {
      return json({ scope: "https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send" });
    }
    return json({ error: "unexpected_url" }, 404);
  }));
}

async function startSignin(): Promise<{ browser: string; authorize: URL }> {
  const response = await httpFetch(`${base}/auth/google?desktop=1&desktop_state=${state}&desktop_challenge=${challenge}`, { redirect: "manual" });
  expect(response.status).toBe(302);
  const authorize = new URL(response.headers.get("location")!);
  expect(authorize.origin).toBe("https://accounts.google.com");
  expect(authorize.searchParams.get("state")).toBe(state);
  return { browser: browserToken(response), authorize };
}

async function finishSignin(): Promise<{ link: URL; code: string; browserSession: string; callback: Response }> {
  const start = await startSignin();
  stubIdentity();
  const callback = await httpFetch(`${base}/auth/google/callback?state=${state}&code=provider-code`, {
    headers: { cookie: cookie("", start.browser) }, redirect: "manual",
  });
  expect(callback.status).toBe(302);
  const location = callback.headers.get("location")!;
  expect(location.startsWith("ars-desktop://auth/return?")).toBe(true);
  const link = new URL(location);
  const code = link.searchParams.get("code")!;
  expect(link.searchParams.get("flow")).toBe("signin");
  expect(link.searchParams.get("state")).toBe(state);
  expect(code).toMatch(/^[a-f0-9]{64}$/);
  expect(location).not.toContain(verifier);
  expect(location).not.toContain(challenge);
  const browserSession = sessionToken(callback);
  expect(location).not.toContain(browserSession);
  return { link, code, browserSession, callback };
}

async function exchange(body: Record<string, unknown>): Promise<Response> {
  return httpFetch(`${base}/auth/desktop/exchange`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    redirect: "manual",
  });
}

async function exchangeWithHost(body: Record<string, unknown>, host: string): Promise<{ status: number; text: string }> {
  const url = new URL(base);
  const serialized = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      hostname: url.hostname,
      port: Number(url.port),
      path: "/auth/desktop/exchange",
      method: "POST",
      headers: {
        host,
        "content-type": "application/json",
        "content-length": Buffer.byteLength(serialized),
      },
    }, (response) => {
      let text = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { text += chunk; });
      response.on("end", () => resolve({ status: response.statusCode ?? 0, text }));
    });
    request.on("error", reject);
    request.end(serialized);
  });
}

async function issueMailboxTicket(desktopSession: string): Promise<string> {
  const response = await httpFetch(`${base}/auth/desktop/browser-start`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ currentSession: desktopSession, purpose: "mailbox", state, challenge }),
    redirect: "manual",
  });
  expect(response.status).toBe(200);
  expect(response.headers.getSetCookie()).toHaveLength(0);
  const payload = await response.json() as { ok: boolean; purpose: string; ticket: string };
  expect(payload).toEqual({ ok: true, purpose: "mailbox", ticket: expect.stringMatching(/^[a-f0-9]{64}$/) });
  return payload.ticket;
}

function markedMailboxPath(ticket: string): string {
  return `/settings/gmail/connect?desktop=1&desktop_state=${state}&desktop_challenge=${challenge}&desktop_ticket=${ticket}`;
}

async function startMailbox(browserSession: string, desktopSession = admin.token): Promise<{ browser: string; authorize: URL; ticket: string }> {
  repo.saveMailConnection(1, {
    address: "mailbox@example.test", clientId: "gmail-client-id", clientSecret: "gmail-client-secret",
  });
  const ticket = await issueMailboxTicket(desktopSession);
  const response = await httpFetch(`${base}${markedMailboxPath(ticket)}`, {
    headers: { cookie: cookie(browserSession) }, redirect: "manual",
  });
  expect(response.status).toBe(302);
  const authorize = new URL(response.headers.get("location")!);
  expect(authorize.origin).toBe("https://accounts.google.com");
  expect(authorize.searchParams.get("state")).toBe(state);
  return { browser: browserToken(response), authorize, ticket };
}

async function finishMailbox(browserSession: string, desktopSession = admin.token): Promise<{ code: string; link: URL }> {
  const start = await startMailbox(browserSession, desktopSession);
  stubMailbox();
  const callback = await httpFetch(`${base}/settings/gmail/callback?state=${state}&code=mailbox-provider-code`, {
    headers: { cookie: cookie(browserSession, start.browser) }, redirect: "manual",
  });
  expect(callback.status).toBe(302);
  const location = callback.headers.get("location")!;
  expect(location.startsWith("ars-desktop://auth/return?")).toBe(true);
  const link = new URL(location);
  const code = link.searchParams.get("code")!;
  expect(link.searchParams.get("flow")).toBe("mailbox");
  expect(link.searchParams.get("state")).toBe(state);
  expect(repo.getMailConnection(1)?.refresh_token).toBe("verified-mailbox-token");
  return { code, link };
}

beforeEach(async () => {
  for (const key of ENV_KEYS) previousEnv.set(key, process.env[key]);
  process.env.GOOGLE_CLIENT_ID = "test-client-id";
  process.env.GOOGLE_CLIENT_SECRET = "test-client-secret";
  delete process.env.COOKIE_SECURE;
  delete process.env.COOKIE_PARTITIONED;
  process.env.ARS_ALLOW_INSECURE_DEVELOPMENT = "1";
  repo = new Repo(openDb(":memory:"));
  seedDefaults(repo);
  configureTestOrganization(repo);
  repo.createStaff("admin", "Test Admin", hashPassword("admin-password-123"), "admin");
  repo.createStaff("staff", "Test Staff", hashPassword("staff-password-123"), "user");
  adminId = repo.getStaffByUsername("admin")!.id;
  repo.linkGoogleAccount(adminId, "admin@example.test", "google-sub-admin");
  admin = repo.createSession(adminId);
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

describe("desktop Google return", () => {
  it("binds state, S256 verifier, handoff and a distinct session; replay and wrong bindings fail generically", async () => {
    const { code, browserSession } = await finishSignin();
    const valid = { code, purpose: "signin", state, verifier };
    const wrongVerifierResponse = await exchange({ ...valid, verifier: wrongVerifier });
    const wrongStateResponse = await exchange({ ...valid, state: Buffer.alloc(32, 9).toString("hex") });
    const wrongPurposeResponse = await exchange({ ...valid, purpose: "mailbox", currentSession: admin.token });
    expect(wrongVerifierResponse.status).toBe(401);
    expect(wrongStateResponse.status).toBe(401);
    expect(wrongPurposeResponse.status).toBe(401);
    const generic = await wrongVerifierResponse.text();
    expect(await wrongStateResponse.text()).toBe(generic);
    expect(await wrongPurposeResponse.text()).toBe(generic);

    const success = await exchange(valid);
    expect(success.status).toBe(200);
    const payload = await success.json() as {
      ok: boolean; purpose: string; staffId: number; organizationId: number;
      session: { token: string; expiresAt: string };
    };
    expect(payload.ok).toBe(true);
    expect(payload.purpose).toBe("signin");
    expect(payload.staffId).toBe(adminId);
    expect(payload.organizationId).toBe(1);
    expect(payload.session.token).toMatch(/^[a-f0-9]{64}$/);
    expect(payload.session.token).not.toBe(browserSession);
    expect(repo.getSession(payload.session.token)?.staff.id).toBe(adminId);
    const verified = await httpFetch(`${base}/auth/desktop/session?purpose=signin`, {
      headers: { cookie: cookie(payload.session.token) }, redirect: "manual",
    });
    expect(verified.status).toBe(200);
    expect(await verified.json()).toEqual({ ok: true, purpose: "signin", staffId: adminId, organizationId: 1 });
    const setCookie = success.headers.getSetCookie().find((value) => value.startsWith("sid="))!;
    expect(setCookie).toContain(`sid=${payload.session.token}`);
    expect(setCookie).toContain("Path=/");
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Lax");
    expect(setCookie).toContain("Max-Age=28800");
    expect(setCookie).not.toContain("Partitioned");

    const replay = await exchange(valid);
    expect(replay.status).toBe(401);
    expect(await replay.text()).toBe(generic);
    const handoff = repo.db.prepare("SELECT * FROM desktop_handoff_codes").get() as Record<string, unknown>;
    expect(handoff.consumed_at).not.toBeNull();
    const persisted = JSON.stringify(handoff);
    // The browser session remains a server-side foreign key by design; raw
    // code/state/verifier and the new desktop session must not be persisted.
    for (const secret of [code, state, verifier, payload.session.token]) expect(persisted).not.toContain(secret);
    const audits = repo.db.prepare("SELECT actor, event, detail FROM audit_log WHERE event LIKE 'desktop_%'").all() as Array<Record<string, unknown>>;
    expect(audits.some((row) => row.event === "desktop_handoff_exchanged")).toBe(true);
    expect(audits.filter((row) => row.event === "desktop_handoff_refused")).toHaveLength(4);
    const auditText = JSON.stringify(audits);
    for (const secret of [code, state, verifier, wrongVerifier, browserSession, payload.session.token]) expect(auditText).not.toContain(secret);
  });

  it("refuses an exchange after the browser session is revoked", async () => {
    const { code, browserSession } = await finishSignin();
    repo.deleteSession(browserSession);
    const before = repo.db.prepare("SELECT COUNT(*) AS n FROM sessions").get() as { n: number };
    const response = await exchange({ code, purpose: "signin", state, verifier });
    expect(response.status).toBe(401);
    const after = repo.db.prepare("SELECT COUNT(*) AS n FROM sessions").get() as { n: number };
    expect(after.n).toBe(before.n);
  });

  it("returns a mailbox only to the same desktop staff account and tenant", async () => {
    const browserSession = repo.createSession(adminId);
    const { code } = await finishMailbox(browserSession.token);
    const response = await exchange({ code, purpose: "mailbox", state, verifier, currentSession: admin.token });
    expect(response.status).toBe(200);
    const payload = await response.json() as { session: { token: string } };
    expect(payload.session.token).not.toBe(admin.token);
    expect(payload.session.token).not.toBe(browserSession.token);
    expect(repo.getSession(payload.session.token)?.staff.id).toBe(adminId);
  });

  it("burns a mailbox return presented with a different administrator account", async () => {
    repo.createStaff("otheradmin", "Other Admin", hashPassword("other-password-123"), "admin");
    const otherId = repo.getStaffByUsername("otheradmin")!.id;
    const otherSession = repo.createSession(otherId);
    const browserSession = repo.createSession(adminId);
    const { code } = await finishMailbox(browserSession.token);
    const before = repo.db.prepare("SELECT COUNT(*) AS n FROM sessions").get() as { n: number };
    const response = await exchange({ code, purpose: "mailbox", state, verifier, currentSession: otherSession.token });
    expect(response.status).toBe(401);
    const after = repo.db.prepare("SELECT COUNT(*) AS n FROM sessions").get() as { n: number };
    expect(after.n).toBe(before.n);
    const replay = await exchange({ code, purpose: "mailbox", state, verifier, currentSession: admin.token });
    expect(replay.status).toBe(401);
  });

  it("refuses a mailbox return after the account switches organization", async () => {
    repo.setPlatformAdmin(adminId, true);
    const otherOrg = repo.createOrganization({ name: "Other tenant", refPrefix: "OTHER" });
    const browserSession = repo.createSession(adminId);
    const { code } = await finishMailbox(browserSession.token);
    repo.setActiveOrganization(adminId, otherOrg.id);
    const response = await exchange({ code, purpose: "mailbox", state, verifier, currentSession: admin.token });
    expect(response.status).toBe(401);
    expect(repo.getSession(admin.token)?.staff.organization_id).toBe(otherOrg.id);
  });

  it("refuses a wrong browser administrator before Google or any mailbox mutation", async () => {
    repo.saveMailConnection(1, {
      address: "mailbox@example.test", clientId: "gmail-client-id", clientSecret: "gmail-client-secret",
    });
    repo.createStaff("otheradmin", "Other Admin", hashPassword("other-password-123"), "admin");
    const other = repo.getStaffByUsername("otheradmin")!;
    const otherSession = repo.createSession(other.id);
    const ticket = await issueMailboxTicket(admin.token);
    const provider = vi.fn();
    vi.stubGlobal("fetch", provider);
    const beforeOAuth = repo.db.prepare("SELECT COUNT(*) AS n FROM oauth_transactions").get() as { n: number };
    const beforeGrant = repo.getMailConnection(1)?.refresh_token;

    const wrongBrowser = await httpFetch(`${base}${markedMailboxPath(ticket)}`, {
      headers: { cookie: cookie(otherSession.token) }, redirect: "manual",
    });
    expect(wrongBrowser.status).toBe(302);
    expect(wrongBrowser.headers.get("location")).not.toContain("accounts.google.com");
    expect(provider).not.toHaveBeenCalled();
    expect(repo.db.prepare("SELECT COUNT(*) AS n FROM oauth_transactions").get()).toEqual(beforeOAuth);
    expect(repo.getMailConnection(1)?.refresh_token).toBe(beforeGrant);

    // The wrong-account attempt burns the reference; it is not a login ticket.
    const replay = await httpFetch(`${base}${markedMailboxPath(ticket)}`, {
      headers: { cookie: cookie(admin.token) }, redirect: "manual",
    });
    expect(replay.headers.get("location")).not.toContain("accounts.google.com");
    expect(provider).not.toHaveBeenCalled();
    const stored = JSON.stringify(repo.db.prepare("SELECT * FROM desktop_flow_tickets").get());
    // The existing session foreign key is server-side revocation state, just as
    // in desktop_handoff_codes. Raw ticket/state/verifier never appear at rest.
    for (const secret of [ticket, state, verifier]) expect(stored).not.toContain(secret);
  });

  it("resumes a signed-out browser only through the canonical marked login path", async () => {
    repo.saveMailConnection(1, {
      address: "mailbox@example.test", clientId: "gmail-client-id", clientSecret: "gmail-client-secret",
    });
    const ticket = await issueMailboxTicket(admin.token);
    const markedPath = markedMailboxPath(ticket);
    const signedOut = await httpFetch(`${base}${markedPath}`, { redirect: "manual" });
    expect(signedOut.status).toBe(302);
    const loginLocation = signedOut.headers.get("location")!;
    const loginUrl = new URL(loginLocation, base);
    expect(loginUrl.pathname).toBe("/login");
    expect(loginUrl.searchParams.get("next")).toBe(markedPath);

    const loginPage = await httpFetch(`${base}${loginLocation}`);
    const html = await loginPage.text();
    const csrf = /name="_lcsrf" value="([a-f0-9]+)"/.exec(html)?.[1];
    expect(csrf).toBeTruthy();
    const login = await httpFetch(`${base}/login`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ _lcsrf: csrf!, username: "admin", password: "admin-password-123" }),
      redirect: "manual",
    });
    expect(login.status).toBe(302);
    expect(login.headers.get("location")).toBe(markedPath);
    const browserSession = sessionToken(login);

    const started = await httpFetch(`${base}${markedPath}`, {
      headers: { cookie: cookie(browserSession) }, redirect: "manual",
    });
    expect(started.status).toBe(302);
    expect(started.headers.get("location")).toContain("https://accounts.google.com");
    const oauthBrowser = browserToken(started);
    stubMailbox();
    const callback = await httpFetch(`${base}/settings/gmail/callback?state=${state}&code=mailbox-provider-code`, {
      headers: { cookie: cookie(browserSession, oauthBrowser) }, redirect: "manual",
    });
    const link = new URL(callback.headers.get("location")!);
    expect(link.protocol).toBe("ars-desktop:");
    const code = link.searchParams.get("code")!;
    const exchanged = await exchange({ code, purpose: "mailbox", state, verifier, currentSession: admin.token });
    expect(exchanged.status).toBe(200);

    // Arbitrary destinations are never accepted as post-login redirects.
    const arbitrary = await httpFetch(`${base}/login?next=${encodeURIComponent("https://attacker.invalid/")}`);
    const arbitraryCsrf = /name="_lcsrf" value="([a-f0-9]+)"/.exec(await arbitrary.text())?.[1]!;
    const arbitraryLogin = await httpFetch(`${base}/login`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ _lcsrf: arbitraryCsrf, username: "admin", password: "admin-password-123" }),
      redirect: "manual",
    });
    expect(arbitraryLogin.headers.get("location")).toBe("/");
  });

  it("binds exchange to the backend origin without burning a wrong-origin attempt", async () => {
    const { code } = await finishSignin();
    const port = new URL(base).port;
    const wrongOrigin = await exchangeWithHost(
      { code, purpose: "signin", state, verifier },
      `localhost:${port}`,
    );
    expect(wrongOrigin.status).toBe(401);
    const correctOrigin = await exchange({ code, purpose: "signin", state, verifier });
    expect(correctOrigin.status).toBe(200);
  });

  it("rolls back mailbox finalization when the desktop session is revoked during the provider call", async () => {
    const desktopSession = repo.createSession(adminId);
    const browserSession = repo.createSession(adminId);
    const start = await startMailbox(browserSession.token, desktopSession.token);
    const beforeGrant = repo.getMailConnection(1)?.refresh_token;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url === "https://oauth2.googleapis.com/token") {
        repo.deleteSession(desktopSession.token);
        return json({ refresh_token: "must-not-be-saved", access_token: "mailbox-access", expires_in: 3600 });
      }
      if (url.includes("tokeninfo")) {
        return json({ scope: "https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send" });
      }
      return json({ error: "unexpected_url" }, 404);
    }));
    const callback = await httpFetch(`${base}/settings/gmail/callback?state=${state}&code=mailbox-provider-code`, {
      headers: { cookie: cookie(browserSession.token, start.browser) }, redirect: "manual",
    });
    expect(callback.status).toBe(302);
    expect(callback.headers.get("location")).not.toContain("ars-desktop://");
    expect(repo.getMailConnection(1)?.refresh_token).toBe(beforeGrant);
    expect(repo.db.prepare("SELECT COUNT(*) AS n FROM desktop_handoff_codes").get()).toEqual({ n: 0 });
  });

  it("rolls back mailbox finalization when its consumed ticket expires during the provider call", async () => {
    const desktopSession = repo.createSession(adminId);
    const browserSession = repo.createSession(adminId);
    const start = await startMailbox(browserSession.token, desktopSession.token);
    const beforeGrant = repo.getMailConnection(1)?.refresh_token;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url === "https://oauth2.googleapis.com/token") {
        repo.db.prepare("UPDATE desktop_flow_tickets SET expires_at = ?").run(new Date(Date.now() - 1000).toISOString());
        return json({ refresh_token: "must-not-be-saved", access_token: "mailbox-access", expires_in: 3600 });
      }
      if (url.includes("tokeninfo")) {
        return json({ scope: "https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send" });
      }
      return json({ error: "unexpected_url" }, 404);
    }));
    const callback = await httpFetch(`${base}/settings/gmail/callback?state=${state}&code=mailbox-provider-code`, {
      headers: { cookie: cookie(browserSession.token, start.browser) }, redirect: "manual",
    });
    expect(callback.status).toBe(302);
    expect(callback.headers.get("location")).not.toContain("ars-desktop://");
    expect(repo.getMailConnection(1)?.refresh_token).toBe(beforeGrant);
    expect(repo.db.prepare("SELECT COUNT(*) AS n FROM desktop_handoff_codes").get()).toEqual({ n: 0 });
  });

  it("rechecks consumed mailbox ticket purpose as well as expiry", () => {
    const desktopSession = repo.createSession(adminId);
    const browserSession = repo.createSession(adminId);
    const ticket = repo.issueDesktopFlowTicket({
      currentSession: desktopSession.token, purpose: "mailbox", state, challenge, origin: base,
    });
    expect(repo.consumeDesktopFlowTicket({
      ticket, purpose: "mailbox", state, challenge, origin: base, staffId: adminId, organizationId: 1,
    })).toEqual({ staffId: adminId, organizationId: 1 });
    const active = {
      state, origin: base, staffId: adminId, organizationId: 1, browserSession: browserSession.token,
    };
    expect(repo.desktopMailboxFlowActive(active)).toBe(true);

    // Simulate a legacy/corrupted row to prove the finalization query does not
    // rely solely on the schema CHECK for its purpose boundary.
    repo.db.pragma("ignore_check_constraints = ON");
    try {
      repo.db.prepare("UPDATE desktop_flow_tickets SET purpose = 'signin'").run();
      expect(repo.desktopMailboxFlowActive(active)).toBe(false);
    } finally {
      repo.db.pragma("ignore_check_constraints = OFF");
    }
    repo.db.prepare("UPDATE desktop_flow_tickets SET purpose = 'mailbox', expires_at = ?")
      .run(new Date(Date.now() - 1000).toISOString());
    expect(repo.desktopMailboxFlowActive(active)).toBe(false);
  });

  it("allows exactly one concurrent exchange and rejects a revoked desktop mailbox session", async () => {
    const signin = await finishSignin();
    const valid = { code: signin.code, purpose: "signin", state, verifier };
    const before = repo.db.prepare("SELECT COUNT(*) AS n FROM sessions").get() as { n: number };
    const results = await Promise.all([exchange(valid), exchange(valid)]);
    expect(results.map((result) => result.status).sort()).toEqual([200, 401]);
    const after = repo.db.prepare("SELECT COUNT(*) AS n FROM sessions").get() as { n: number };
    expect(after.n).toBe(before.n + 1);

    const desktopSession = repo.createSession(adminId);
    const browserSession = repo.createSession(adminId);
    const mailbox = await finishMailbox(browserSession.token, desktopSession.token);
    repo.deleteSession(desktopSession.token);
    const beforeRevoked = repo.db.prepare("SELECT COUNT(*) AS n FROM sessions").get() as { n: number };
    const revoked = await exchange({
      code: mailbox.code, purpose: "mailbox", state, verifier, currentSession: desktopSession.token,
    });
    expect(revoked.status).toBe(401);
    expect(repo.db.prepare("SELECT COUNT(*) AS n FROM sessions").get()).toEqual(beforeRevoked);
  });

  it("requires explicit loopback opt-in and rejects expired handoffs generically", async () => {
    delete process.env.ARS_ALLOW_INSECURE_DEVELOPMENT;
    const before = repo.db.prepare("SELECT COUNT(*) AS n FROM oauth_transactions").get() as { n: number };
    const refused = await httpFetch(`${base}/auth/google?desktop=1&desktop_state=${state}&desktop_challenge=${challenge}`, { redirect: "manual" });
    expect(refused.status).toBe(302);
    expect(refused.headers.get("location")).toContain("/login?msg=");
    expect(repo.db.prepare("SELECT COUNT(*) AS n FROM oauth_transactions").get()).toEqual(before);
    process.env.ARS_ALLOW_INSECURE_DEVELOPMENT = "1";

    const { code } = await finishSignin();
    repo.db.prepare("UPDATE desktop_handoff_codes SET expires_at = ?").run(new Date(Date.now() - 1000).toISOString());
    const sessionsBefore = repo.db.prepare("SELECT COUNT(*) AS n FROM sessions").get() as { n: number };
    const expired = await exchange({ code, purpose: "signin", state, verifier });
    expect(expired.status).toBe(401);
    expect(repo.db.prepare("SELECT COUNT(*) AS n FROM sessions").get()).toEqual(sessionsBefore);
  });

  it("rejects malformed desktop markers without creating an OAuth transaction", async () => {
    const before = repo.db.prepare("SELECT COUNT(*) AS n FROM oauth_transactions").get() as { n: number };
    const response = await httpFetch(`${base}/auth/google?desktop=1&desktop_state=${state}&desktop_challenge=bad`, { redirect: "manual" });
    expect(response.status).toBe(302);
    expect(decodeURIComponent(response.headers.get("location")!)).toContain("desktop sign-in link is invalid");
    const after = repo.db.prepare("SELECT COUNT(*) AS n FROM oauth_transactions").get() as { n: number };
    expect(after.n).toBe(before.n);
  });
});
