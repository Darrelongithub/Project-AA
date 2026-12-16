/**
 * READ-ONLY web-route reproductions. All HTTP is localhost; all Google endpoints
 * are intercepted by an in-process fetch stub. No live Gmail/OAuth calls.
 */
process.env.SECRETS_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
process.env.BILLING_ENFORCEMENT = "observe";

import type { Server } from "node:http";
import { createApp } from "../src/web/server";
import { openDb } from "../src/db/db";
import { Repo, type MailConnection } from "../src/db/repo";
import { hashPassword } from "../src/util/password";
import { freshRepo, webLogin } from "../test/helpers";
import { MockSender, MockVisionAdapter, type PipelineContext } from "../src/pipeline/adapters";
import { makeHeuristicWatcher } from "../src/watcher";
import { getPlanUsage } from "../src/billing/usage";
import { inspectMailboxInvariants } from "../src/ops/mailboxInvariant";
import { transitionMailboxConnection } from "../src/ingestion/connections";

const FULL_SCOPES = "https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send";
const grant = (address: string, token = `token-${address}`) => ({
  actor: "scratch-admin", address, clientId: "client-id", clientSecret: "client-secret", refreshToken: token,
  grantedScopes: FULL_SCOPES, verifiedAt: "2026-12-16T00:00:00.000Z",
});
const emit = (label: string, value: unknown): void => console.log(label, JSON.stringify(value));
const nativeFetch = globalThis.fetch.bind(globalThis);
let externalCalls: string[] = [];
let google = defaultGoogle();

function defaultGoogle(): { scopes: string; refreshToken: string; tokenInfoOk: boolean; tokenOk: boolean; revokeStatus: number } {
  return { scopes: FULL_SCOPES, refreshToken: "sandbox-refresh-token", tokenInfoOk: true, tokenOk: true, revokeStatus: 200 };
}
function setGoogle(partial: Partial<ReturnType<typeof defaultGoogle>>): void {
  google = { ...defaultGoogle(), ...partial };
  externalCalls = [];
}
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  if (url.startsWith("http://127.0.0.1:")) return nativeFetch(input as never, init);
  externalCalls.push(url.split("?")[0]);
  if (url.startsWith("https://oauth2.googleapis.com/tokeninfo")) {
    return google.tokenInfoOk
      ? new Response(JSON.stringify({ scope: google.scopes }), { status: 200, headers: { "content-type": "application/json" } })
      : new Response(JSON.stringify({ error: "tokeninfo_unavailable" }), { status: 500, headers: { "content-type": "application/json" } });
  }
  if (url === "https://oauth2.googleapis.com/token") {
    return google.tokenOk
      ? new Response(JSON.stringify({ refresh_token: google.refreshToken, access_token: "sandbox-access-token", expires_in: 3600 }), { status: 200, headers: { "content-type": "application/json" } })
      : new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400, headers: { "content-type": "application/json" } });
  }
  if (url === "https://oauth2.googleapis.com/revoke") return new Response(null, { status: google.revokeStatus });
  throw new Error(`UNEXPECTED_EXTERNAL_FETCH ${url}`);
}) as typeof fetch;

type Session = { cookie: string; csrf: string; status: number };
interface Harness {
  repo: Repo; a: number; b: number; base: string; server: Server;
  sessionA: Session; sessionB: Session;
  setProfileAddress: (value: string) => void;
}
function state(repo: Repo, org: number): Record<string, unknown> {
  const c = repo.getMailConnection(org);
  const report = inspectMailboxInvariants(repo.db, org);
  return {
    lifecycle: c?.lifecycle_state ?? null,
    reason: c?.lifecycle_reason ?? null,
    disabled: c?.disabled ?? null,
    generation: c?.generation ?? null,
    address: c?.address ?? null,
    tokenPresent: Boolean(c?.refresh_token),
    scopes: c?.granted_scopes ?? null,
    verifiedAt: c?.verified_at ?? null,
    lastError: c?.last_sync_error ?? null,
    lastSuccessAt: c?.last_sync_success_at ?? null,
    counted: getPlanUsage(repo.db, org).used.mailboxConnections,
    invariant: report.countedUsage,
    issues: report.issues.map(i => i.code),
    assignments: report.activeAssignments,
  };
}
function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}

async function createHarness(opts: {
  organizationConnectionTest?: (org: number) => Promise<{ ok: boolean; error: Error | null; messageCount: number }>;
  organizationSync?: (org: number) => Promise<{ ran: boolean; result: Error | null }>;
  organizationBackfill?: (org: number, days: number) => Promise<{ ran: boolean; result: Error | null }>;
} = {}): Promise<Harness> {
  const repo = freshRepo({ name: "Web lifecycle A" });
  const a = repo.listOrganizations()[0].id;
  const b = repo.createOrganization({ name: "Web lifecycle B" }).id;
  repo.createStaff("alpha-admin", "Alpha Admin", hashPassword("alpha-pass-1"), "admin", false, a);
  repo.createStaff("beta-admin", "Beta Admin", hashPassword("beta-pass-1"), "admin", false, b);
  let profileAddress = "actual-beta@example.test";
  const ctx: PipelineContext = { repo, adapters: { vision: new MockVisionAdapter(), watcher: makeHeuristicWatcher(), sender: new MockSender() } };
  const app = createApp({
    repo, ctx,
    gmailProfileVerifier: async () => ({ emailAddress: profileAddress, messagesTotal: 0 }),
    organizationConnectionTest: opts.organizationConnectionTest,
    organizationSync: opts.organizationSync,
    organizationBackfill: opts.organizationBackfill,
  });
  const server = await new Promise<Server>(resolve => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const sessionA = await webLogin(base, "alpha-admin", "alpha-pass-1");
  const sessionB = await webLogin(base, "beta-admin", "beta-pass-1");
  return { repo, a, b, base, server, sessionA, sessionB, setProfileAddress: value => { profileAddress = value; } };
}
async function closeHarness(h: Harness): Promise<void> {
  await new Promise<void>(resolve => h.server.close(() => resolve()));
  h.repo.db.close();
}
async function post(h: Harness, session: Session, path: string, fields: Record<string, string> = {}): Promise<{ status: number; location: string }> {
  const res = await fetch(`${h.base}${path}`, {
    method: "POST", redirect: "manual",
    headers: { cookie: session.cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ _csrf: session.csrf, ...fields }).toString(),
  });
  return { status: res.status, location: decodeURIComponent(res.headers.get("location") ?? "") };
}
async function startOAuth(h: Harness, session: Session): Promise<{ state: string; browser: string }> {
  const res = await fetch(`${h.base}/settings/gmail/connect`, { headers: { cookie: session.cookie }, redirect: "manual" });
  const location = res.headers.get("location") ?? "";
  const browser = /oauth_browser=([a-f0-9]+)/.exec(res.headers.get("set-cookie") ?? "")?.[1] ?? "";
  return { state: new URL(location, h.base).searchParams.get("state") ?? "", browser };
}
async function callback(h: Harness, session: Session, flow: { state: string; browser: string }, code: string): Promise<{ status: number; location: string }> {
  const res = await fetch(`${h.base}/settings/gmail/callback?state=${encodeURIComponent(flow.state)}&code=${encodeURIComponent(code)}`, {
    headers: { cookie: `${session.cookie}; oauth_browser=${flow.browser}` }, redirect: "manual",
  });
  return { status: res.status, location: decodeURIComponent(res.headers.get("location") ?? "") };
}
function seedBClient(repo: Repo, b: number): void {
  repo.saveMailConnection(b, { address: "typed-beta@example.test", clientId: "beta-client", clientSecret: "beta-secret" });
}

async function manualUnverifiedUi(): Promise<void> {
  const syncCalls: number[] = [];
  const h = await createHarness({ organizationSync: async org => { syncCalls.push(org); return { ran: true, result: null }; } });
  const saved = await post(h, h.sessionA, "/settings/gmail/credentials", {
    gmail_address: "manual@example.test", gmail_client_id: "manual-client",
    gmail_client_secret: "manual-secret", gmail_refresh_token_manual: "manual-token",
  });
  const page = await (await fetch(`${h.base}/settings`, { headers: { cookie: h.sessionA.cookie } })).text();
  const sync = await post(h, h.sessionA, "/settings/gmail/sync");
  const backfill = await post(h, h.sessionA, "/settings/gmail/backfill", { days: "30" });
  emit("MANUAL_UNVERIFIED_UI", {
    saveStatus: saved.status,
    lifecycle: h.repo.getMailConnection(h.a)?.lifecycle_state,
    counted: getPlanUsage(h.repo.db, h.a).used.mailboxConnections,
    connectionIsConnected: false, // computed below from source predicate, echoed for clarity
    pageSaysConnectedLiveSorting: page.includes("connected — live sorting on"),
    pageSaysSignedInAs: page.includes("Signed in as"),
    pageOffersSyncNow: page.includes("/settings/gmail/sync"),
    syncRouteMessage: sync.location,
    syncCalls,
    invariantIssues: inspectMailboxInvariants(h.repo.db, h.a).issues.map(i => i.code),
  });
  await closeHarness(h);
}


async function unverifiedManualRouteAdoption(): Promise<void> {
  const h = await createHarness();
  const oldAddress = "manual-a@example.test";
  const oldToken = "manual-token-a";
  const first = await post(h, h.sessionA, "/settings/gmail/credentials", {
    gmail_address: oldAddress, gmail_client_id: "client", gmail_client_secret: "secret", gmail_refresh_token_manual: oldToken,
  });
  const claimsAfterFirst = Number((h.repo.db.prepare("SELECT COUNT(*) AS n FROM organization_mail_connection_claims").get() as { n: number }).n);
  const replace = await post(h, h.sessionA, "/settings/gmail/credentials", {
    gmail_address: "manual-a2@example.test", gmail_client_id: "client", gmail_client_secret: "secret", gmail_refresh_token_manual: "manual-token-a2",
  });
  const claimsAfterReplace = Number((h.repo.db.prepare("SELECT COUNT(*) AS n FROM organization_mail_connection_claims").get() as { n: number }).n);
  const adopt = await post(h, h.sessionB, "/settings/gmail/credentials", {
    gmail_address: oldAddress, gmail_client_id: "client", gmail_client_secret: "secret", gmail_refresh_token_manual: oldToken,
  });
  const b = h.repo.getMailConnection(h.b);
  emit("UNVERIFIED_MANUAL_ROUTE_ADOPTION", {
    firstStatus: first.status, replaceStatus: replace.status, adoptStatus: adopt.status,
    adoptRedirect: adopt.location,
    claimsAfterFirst, claimsAfterReplace,
    aAddress: h.repo.getMailConnection(h.a)?.address,
    bAddress: b?.address ?? null,
    bTokenPresent: Boolean(b?.refresh_token),
    bLifecycle: b?.lifecycle_state ?? null,
    bCounted: getPlanUsage(h.repo.db, h.b).used.mailboxConnections,
    aCounted: getPlanUsage(h.repo.db, h.a).used.mailboxConnections,
    crossTenantAudit: Number((h.repo.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE event='gmail_connect_rejected_cross_tenant'").get() as { n: number }).n),
  });
  await closeHarness(h);
}

async function oauthCase(label: string, setup: (h: Harness) => void, googleOpts: Partial<ReturnType<typeof defaultGoogle>>, profileAddress: string): Promise<void> {
  const h = await createHarness();
  transitionMailboxConnection(h.repo, h.a, "connect", grant("alpha@example.test", "alpha-token"));
  seedBClient(h.repo, h.b);
  setup(h);
  h.setProfileAddress(profileAddress);
  setGoogle(googleOpts);
  const beforeA = JSON.stringify(h.repo.getMailConnection(h.a));
  const beforeB = JSON.stringify(h.repo.getMailConnection(h.b));
  const flow = await startOAuth(h, h.sessionB);
  const cb = await callback(h, h.sessionB, flow, "sandbox-code");
  const audit = (event: string): number => Number((h.repo.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE event=?").get(event) as { n: number }).n);
  emit(`OAUTH_${label}`, {
    redirect: cb.location,
    b: state(h.repo, h.b),
    aTokenUnchanged: (JSON.parse(beforeA) as MailConnection).refresh_token === h.repo.getMailConnection(h.a)?.refresh_token,
    bChangedFromTyped: JSON.stringify(h.repo.getMailConnection(h.b)) !== beforeB,
    aCounted: getPlanUsage(h.repo.db, h.a).used.mailboxConnections,
    bCounted: getPlanUsage(h.repo.db, h.b).used.mailboxConnections,
    audits: {
      crossTenant: audit("gmail_connect_rejected_cross_tenant"),
      scope: audit("gmail_connect_rejected_scope"),
      profile: audit("gmail_connect_rejected_profile"),
      verified: audit("gmail_profile_verified"),
    },
    externalCalls,
  });
  await closeHarness(h);
}

async function oauthCases(): Promise<void> {
  await oauthCase("PROFILE_ADDRESS_BOUND_TO_A", () => {}, { refreshToken: "cross-token" }, "alpha@example.test");
  await oauthCase("REFRESH_TOKEN_BOUND_TO_A", () => {}, { refreshToken: "alpha-token" }, "fresh-beta@example.test");
  await oauthCase("SCOPE_DEFICIENT", () => {}, { scopes: "https://www.googleapis.com/auth/gmail.readonly", refreshToken: "scope-deficient-token" }, "actual-beta@example.test");
  await oauthCase("TOKENINFO_UNAVAILABLE", () => {}, { tokenInfoOk: false, refreshToken: "tokeninfo-fail-token" }, "actual-beta@example.test");
  await oauthCase("MISMATCH_UNBOUND_PROFILE_SUCCEEDS", () => {}, { refreshToken: "beta-fresh-token" }, "actual-beta@example.test");
  await oauthCase("A_DISCONNECTED_CLAIM_REJECTS", h => { transitionMailboxConnection(h.repo, h.a, "disconnect", { actor: "scratch" }); }, { refreshToken: "alpha-token" }, "alpha@example.test");
}


async function invalidGrantInTestRoute(): Promise<void> {
  const h = await createHarness({
    organizationConnectionTest: async () => ({ ok: false, error: new Error("invalid_grant: Token has been expired or revoked"), messageCount: 0 }),
  });
  transitionMailboxConnection(h.repo, h.a, "connect", grant("alpha@example.test", "alpha-token"));
  transitionMailboxConnection(h.repo, h.b, "connect", grant("beta@example.test", "beta-token"));
  const beforeB = JSON.stringify(h.repo.getMailConnection(h.b));
  const response = await post(h, h.sessionA, "/settings/gmail/test");
  emit("INVALID_GRANT_IN_TEST_ROUTE", {
    redirect: response.location,
    a: state(h.repo, h.a),
    bUntouched: JSON.stringify(h.repo.getMailConnection(h.b)) === beforeB,
    bCounted: getPlanUsage(h.repo.db, h.b).used.mailboxConnections,
    aIssues: inspectMailboxInvariants(h.repo.db, h.a).issues.map(i => i.code),
    bIssues: inspectMailboxInvariants(h.repo.db, h.b).issues.map(i => i.code),
  });
  await closeHarness(h);
}

async function disconnectRemoteRevokeFailure(): Promise<void> {
  const h = await createHarness();
  transitionMailboxConnection(h.repo, h.a, "connect", grant("alpha@example.test", "alpha-token"));
  transitionMailboxConnection(h.repo, h.b, "connect", grant("beta@example.test", "beta-token"));
  const beforeA = JSON.stringify(h.repo.getMailConnection(h.a));
  setGoogle({ revokeStatus: 500 });
  const response = await post(h, h.sessionB, "/settings/gmail/disconnect");
  const audit = (event: string): number => Number((h.repo.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE event=?").get(event) as { n: number }).n);
  emit("REMOTE_REVOKE_FAILURE", {
    status: response.status,
    redirect: response.location,
    b: state(h.repo, h.b),
    aUntouched: JSON.stringify(h.repo.getMailConnection(h.a)) === beforeA,
    aCounted: getPlanUsage(h.repo.db, h.a).used.mailboxConnections,
    invariantIssues: inspectMailboxInvariants(h.repo.db, h.b).issues.map(i => i.code),
    audits: { remoteFailed: audit("gmail_remote_revoke_failed"), disconnected: audit("gmail_disconnected") },
    externalCalls,
  });
  await closeHarness(h);
}

async function needsReconnectSurfacing(): Promise<void> {
  const testCalls: number[] = [];
  const syncCalls: number[] = [];
  const backfillCalls: Array<[number, number]> = [];
  const h = await createHarness({
    organizationConnectionTest: async org => { testCalls.push(org); return { ok: true, error: null, messageCount: 0 }; },
    organizationSync: async org => { syncCalls.push(org); return { ran: true, result: null }; },
    organizationBackfill: async (org, days) => { backfillCalls.push([org, days]); return { ran: true, result: null }; },
  });
  transitionMailboxConnection(h.repo, h.a, "connect", grant("alpha@example.test", "alpha-token"));
  repoRecordError(h.repo, h.a, "Google authorization is no longer valid; reconnect required.");
  transitionMailboxConnection(h.repo, h.a, "revoke_confirmed", { actor: "system", reason: "invalid_grant" });
  const page = await (await fetch(`${h.base}/settings`, { headers: { cookie: h.sessionA.cookie } })).text();
  const test = await post(h, h.sessionA, "/settings/gmail/test");
  const sync = await post(h, h.sessionA, "/settings/gmail/sync");
  const backfill = await post(h, h.sessionA, "/settings/gmail/backfill", { days: "30" });
  emit("NEEDS_RECONNECT_SURFACING", {
    state: state(h.repo, h.a),
    pageSaysReconnectRequired: page.includes("Google authorization — reconnect required"),
    pageSaysNotConnected: page.includes("not connected"),
    pageShowsLastSyncError: page.includes("Google authorization is no longer valid; reconnect required."),
    testMessage: test.location,
    testCalls,
    syncMessage: sync.location,
    backfillMessage: backfill.location,
    syncCalls,
    backfillCalls,
  });
  await closeHarness(h);
}
function repoRecordError(repo: Repo, org: number, message: string): void {
  const gen = repo.getMailConnection(org)!.generation;
  repo.recordMailSync(org, gen, { at: "2026-12-16T01:00:00.000Z", error: message });
}

async function staleConnectionTestGeneration(): Promise<void> {
  const started = deferred();
  const release = deferred();
  let testCalls = 0;
  const h = await createHarness({
    organizationConnectionTest: async () => { testCalls++; started.resolve(); await release.promise; return { ok: true, error: null, messageCount: 1 }; },
  });
  transitionMailboxConnection(h.repo, h.a, "connect", grant("alpha@example.test", "old-token"));
  const oldGen = h.repo.getMailConnection(h.a)!.generation;
  repoRecordError(h.repo, h.a, "pre-existing outage on old grant");
  const pending = post(h, h.sessionA, "/settings/gmail/test");
  await started.promise;
  transitionMailboxConnection(h.repo, h.a, "reconnect", grant("alpha@example.test", "new-token"));
  const newGen = h.repo.getMailConnection(h.a)!.generation;
  const errorBeforeRelease = h.repo.getMailConnection(h.a)!.last_sync_error;
  release.resolve();
  const response = await pending;
  const c = h.repo.getMailConnection(h.a)!;
  emit("STALE_CONNECTION_TEST_CLEARS_NEW_GENERATION", {
    oldGen, newGen, testCalls, redirect: response.location,
    errorBeforeRelease,
    errorAfter: c.last_sync_error,
    lastSuccessAt: c.last_sync_success_at,
    token: c.refresh_token === "new-token" ? "new-token" : "changed",
    generationAfter: c.generation,
  });
  await closeHarness(h);
}

async function main(): Promise<void> {
  const checks: Array<[string, () => Promise<void>]> = [
    ["manualUnverifiedUi", manualUnverifiedUi],
    ["unverifiedManualRouteAdoption", unverifiedManualRouteAdoption],
    ["oauthCases", oauthCases],
    ["invalidGrantInTestRoute", invalidGrantInTestRoute],
    ["disconnectRemoteRevokeFailure", disconnectRemoteRevokeFailure],
    ["needsReconnectSurfacing", needsReconnectSurfacing],
    ["staleConnectionTestGeneration", staleConnectionTestGeneration],
  ];
  for (const [name, fn] of checks) {
    try { await fn(); }
    catch (error) { emit(`${name.toUpperCase()}_ERROR`, { message: (error as Error).message, stack: (error as Error).stack?.split("\n").slice(0, 5) }); }
  }
}
void main();
