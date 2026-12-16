/**
 * R-47-1 — a fresh single-customer deployment whose complete mailbox comes
 * from `GMAIL_*` env vars (or a tenant manual save) is adopted as
 * `needs_verification`: saved, uncounted, unpollable (F-05 / PR #47). The only
 * promotion path to `connected` is the Settings verification action, which
 * repeats the OAuth callback's provider checks against the saved grant.
 *
 * SYNTHETIC EVIDENCE ONLY — nothing in this file can reach Google:
 *   - token refresh + Gmail profile go through the injected client factory
 *     (stubbed per test);
 *   - tokeninfo goes through a stubbed global `fetch` that either answers
 *     synthetically or fails any request to a Google host;
 *   - the spawned CLI checks run under a network guard that aborts any
 *     outbound fetch/http/https attempt before the entry point is imported.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import type { Server } from "http";
import { getPlanUsage } from "../src/billing/usage";
import { openDb } from "../src/db/db";
import { Repo } from "../src/db/repo";
import { seedDefaults } from "../src/db/seed";
import { hashPassword } from "../src/util/password";
import {
  ConnectionLocks,
  connectionCredentials,
  connectionIsConnected,
  syncAllMailboxes,
  testOrganizationConnection,
  transitionMailboxConnection,
  verifyOrganizationMailbox,
  type ConnectionSyncDeps,
} from "../src/ingestion/connections";
import type { GmailClient } from "../src/ingestion/gmailClient";
import { inspectMailboxInvariants } from "../src/ops/mailboxInvariant";
import { MockSender, MockVisionAdapter, type PipelineContext } from "../src/pipeline/adapters";
import { makeHeuristicWatcher } from "../src/watcher";
import { createApp } from "../src/web/server";
import { freshRepo, webLogin } from "./helpers";

const REQUIRED_SCOPES = "https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send";
const ENV_ADDRESS = "intake@single-customer.example.test";
const SYNTHETIC = {
  clientId: "synthetic-env-client.apps.googleusercontent.invalid",
  clientSecret: "synthetic-env-secret-not-real",
  refreshToken: "1//synthetic-refresh-token-not-real",
};
/** Captured before any stubbing: localhost fetch still needs a real client. */
const liveFetch = globalThis.fetch.bind(globalThis);

type VerifyFactory = NonNullable<ConnectionSyncDeps["clientFactory"]>;

function count(repo: Repo, sql: string, ...params: unknown[]): number {
  return Number((repo.db.prepare(sql).get(...params) as { n: number }).n);
}

/** Exactly what `adoptEnvironmentMailbox`/`ingest` write: a complete tuple with
 *  NO lifecycle input → `needs_verification` (F-05 / PR #47 behaviour). */
function adoptEnvironmentMailbox(repo: Repo, organizationId: number, address = ENV_ADDRESS, refreshToken = SYNTHETIC.refreshToken): void {
  repo.saveMailConnection(organizationId, {
    address,
    clientId: SYNTHETIC.clientId,
    clientSecret: SYNTHETIC.clientSecret,
    refreshToken,
  });
}

interface StubOptions {
  /** Profile address the stubbed Gmail profile returns (default: the saved one). */
  profileAddress?: string;
  /** Replace the token refresh (e.g. to throw a provider-confirmed invalid_grant). */
  accessToken?: () => Promise<string>;
}

/** A stubbed Gmail client: refresh + profile + list, no network of any kind. */
function gmailStub(options: StubOptions = {}): { factory: VerifyFactory; profileCalls: () => number } {
  let profileCalls = 0;
  const factory: VerifyFactory = (credentials) => ({
    watchTarget: () => "synthetic sandbox inbox",
    getAccessToken: options.accessToken ?? (async () => "synthetic-access-token"),
    getProfile: async () => {
      profileCalls += 1;
      return { emailAddress: options.profileAddress ?? credentials.address.toLowerCase(), messagesTotal: 1 };
    },
    listRecentMessageIds: async () => [],
  }) as unknown as GmailClient;
  return { factory, profileCalls: () => profileCalls };
}

/** Answer Google's tokeninfo synthetically (string scope) or with an HTTP
 *  failure status (number). Anything else outbound is refused loudly. */
function stubTokeninfo(scopeOrStatus: string | number): void {
  vi.stubGlobal("fetch", vi.fn(async (input: unknown) => {
    const url = String(input);
    if (!url.includes("oauth2.googleapis.com/tokeninfo")) {
      throw new Error(`unexpected outbound request in synthetic test: ${url}`);
    }
    if (typeof scopeOrStatus === "number") {
      return new Response(JSON.stringify({ error: "temporary outage" }), {
        status: scopeOrStatus, headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ scope: scopeOrStatus }), {
      status: 200, headers: { "content-type": "application/json" },
    });
  }));
}

// ── Route harness (settings surface) ────────────────────────────────────────

let repo: Repo;
let server: Server | undefined;
let base = "";
let orgA = 0;
let orgB = 0;
let a: { cookie: string; csrf: string };
let b: { cookie: string; csrf: string };
let u: { cookie: string; csrf: string };
let activeFactory: VerifyFactory | undefined;

function testContext(): PipelineContext {
  return {
    repo,
    adapters: { vision: new MockVisionAdapter(), watcher: makeHeuristicWatcher(), sender: new MockSender() },
  };
}

/** Raw HTTP POST: the test client must keep working while global fetch is
 *  stubbed for Google's tokeninfo (same pattern as two-organization tests). */
function httpPost(pathname: string, cookieHeader: string, body: Record<string, string>): Promise<{ status: number; location: string }> {
  const port = (server!.address() as { port: number }).port;
  const payload = new URLSearchParams({ ...body }).toString();
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1", port, path: pathname, method: "POST",
      headers: {
        Cookie: cookieHeader,
        "Content-Type": "application/x-www-form-urlencoded",
        "Content-Length": Buffer.byteLength(payload),
      },
    }, (res) => {
      res.resume();
      resolve({ status: res.statusCode ?? 0, location: String(res.headers.location ?? "") });
    });
    req.on("error", reject);
    req.end(payload);
  });
}

function verifyViaRoute(session: { cookie: string; csrf: string }): Promise<{ status: number; location: string }> {
  return httpPost("/settings/gmail/verify", session.cookie, { _csrf: session.csrf });
}

beforeEach(async () => {
  // Deny-by-default: no test may reach a Google host, whatever route runs.
  vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (/googleapis\.com|google\.com/i.test(url)) throw new Error(`LIVE PROVIDER CALL BLOCKED IN TESTS: ${url}`);
    return liveFetch(input as never, init);
  }));
  activeFactory = gmailStub().factory;
  repo = new Repo(openDb(":memory:"));
  seedDefaults(repo);
  orgA = repo.createOrganization({ name: "Verify Tenant A", refPrefix: "VFA" }).id;
  orgB = repo.createOrganization({ name: "Verify Tenant B", refPrefix: "VFB" }).id;
  repo.createStaff("a-admin", "A Admin", hashPassword("a-pass-1"), "admin", false, orgA);
  repo.createStaff("b-admin", "B Admin", hashPassword("b-pass-1"), "admin", false, orgB);
  repo.createStaff("a-user", "A User", hashPassword("a-user-pass-1"), "user", false, orgA);
  const app = createApp({
    repo,
    ctx: testContext(),
    gmailConfigured: true,
    // Mirrors the serve.ts wiring: the real operation, stubbed client factory.
    organizationConnectionVerify: (organizationId, actor) =>
      verifyOrganizationMailbox({ repo, envSecret: "", clientFactory: activeFactory }, organizationId, { actor }),
  });
  await new Promise<void>((resolve) => { server = app.listen(0, "127.0.0.1", () => resolve()); });
  base = `http://127.0.0.1:${(server!.address() as { port: number }).port}`;
  a = await webLogin(base, "a-admin", "a-pass-1");
  b = await webLogin(base, "b-admin", "b-pass-1");
  u = await webLogin(base, "a-user", "a-user-pass-1");
});

afterEach(async () => {
  server?.close();
  server = undefined;
  repo?.db.close();
  vi.unstubAllGlobals();
});

// ── The verification operation ──────────────────────────────────────────────

describe("Settings verification promotes only on full provider confirmation", () => {
  it("happy: env-adopted row verifies (stub profile + tokeninfo + refresh) → connected, counted=1, polled by syncAllMailboxes", async () => {
    const r = freshRepo({ name: "R47 happy path" });
    const org = r.listOrganizations()[0].id;
    adoptEnvironmentMailbox(r, org);

    // PR #47 baseline: complete credentials, still unverified and uncounted.
    expect(r.getMailConnection(org)?.lifecycle_state).toBe("needs_verification");
    expect(getPlanUsage(r.db, org).used.mailboxConnections).toBe(0);
    expect(connectionIsConnected(r.getMailConnection(org))).toBe(false);
    expect(connectionCredentials(r.getMailConnection(org))).toBeNull();

    stubTokeninfo(REQUIRED_SCOPES);
    const { factory } = gmailStub();
    const before = r.getMailConnection(org)!.generation;
    const result = await verifyOrganizationMailbox({ repo: r, clientFactory: factory }, org, { actor: "ops-admin" });

    expect(result.ok).toBe(true);
    expect(result.promoted).toBe(true);
    const row = r.getMailConnection(org)!;
    expect(row.lifecycle_state).toBe("connected");
    expect(row.granted_scopes).toContain("gmail.readonly");
    expect(row.granted_scopes).toContain("gmail.send");
    expect(row.verified_at).toBeTruthy();
    expect(row.lifecycle_reason).toBe("google_identity_and_scopes_verified");
    expect(row.generation).toBeGreaterThan(before);
    expect(getPlanUsage(r.db, org).used.mailboxConnections).toBe(1);
    expect(inspectMailboxInvariants(r.db, org).countedUsage).toBe(1);
    expect(inspectMailboxInvariants(r.db, org).issues).toEqual([]);
    expect(count(r, "SELECT COUNT(*) AS n FROM audit_log WHERE event='gmail_verify_promoted'")).toBe(1);
    expect(count(r, "SELECT COUNT(*) AS n FROM audit_log WHERE event='gmail_connect'")).toBe(1);

    // The regression this fixes: syncAllMailboxes now polls the row.
    const results = await syncAllMailboxes({
      repo: r,
      ctx: { repo: r, adapters: {} } as PipelineContext,
      locks: new ConnectionLocks(),
      clientFactory: factory,
    });
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ organizationId: org, ran: true, processed: 0, error: null });

    // And the connectivity test can finally run (it needs connected credentials).
    const tested = await testOrganizationConnection({ repo: r, clientFactory: factory }, org);
    expect(tested.ok).toBe(true);
    r.db.close();
  });

  it("negative: a profile address that differs from the saved mailbox stays unverified, count 0, audited", async () => {
    const r = freshRepo({ name: "R47 identity mismatch" });
    const org = r.listOrganizations()[0].id;
    adoptEnvironmentMailbox(r, org);
    const before = JSON.stringify(r.getMailConnection(org));

    stubTokeninfo(REQUIRED_SCOPES);
    const { factory, profileCalls } = gmailStub({ profileAddress: "someone-else@example.test" });
    const result = await verifyOrganizationMailbox({ repo: r, clientFactory: factory }, org, { actor: "ops-admin" });

    expect(result.ok).toBe(false);
    expect(result.promoted).toBe(false);
    expect(result.failure).toBe("identity_mismatch");
    expect(result.message).toMatch(/different mailbox/);
    expect(result.message).toMatch(/Nothing was changed/);
    expect(profileCalls()).toBe(1);
    expect(JSON.stringify(r.getMailConnection(org))).toBe(before);
    expect(r.getMailConnection(org)?.lifecycle_state).toBe("needs_verification");
    expect(getPlanUsage(r.db, org).used.mailboxConnections).toBe(0);
    expect(count(r, "SELECT COUNT(*) AS n FROM audit_log WHERE event='gmail_verify_rejected_identity'")).toBe(1);
    r.db.close();
  });

  it("negative: a missing required scope stays unverified and never consults the profile", async () => {
    const r = freshRepo({ name: "R47 missing scope" });
    const org = r.listOrganizations()[0].id;
    adoptEnvironmentMailbox(r, org);
    const before = JSON.stringify(r.getMailConnection(org));

    stubTokeninfo("https://www.googleapis.com/auth/gmail.readonly");
    const { factory, profileCalls } = gmailStub();
    const result = await verifyOrganizationMailbox({ repo: r, clientFactory: factory }, org, { actor: "ops-admin" });

    expect(result.ok).toBe(false);
    expect(result.failure).toBe("missing_scopes");
    expect(result.message).toMatch(/did not grant both required permissions/);
    expect(profileCalls()).toBe(0);
    expect(JSON.stringify(r.getMailConnection(org))).toBe(before);
    expect(getPlanUsage(r.db, org).used.mailboxConnections).toBe(0);
    expect(count(r, "SELECT COUNT(*) AS n FROM audit_log WHERE event='gmail_verify_rejected_scope'")).toBe(1);
    r.db.close();
  });

  it("negative: an unexpected Gmail scope identifier stops for owner review, not a scope denial", async () => {
    const r = freshRepo({ name: "R47 unexpected scope" });
    const org = r.listOrganizations()[0].id;
    adoptEnvironmentMailbox(r, org);
    const before = JSON.stringify(r.getMailConnection(org));

    // gmail.modify looks like a Gmail scope but is not one of the two expected
    // identifiers — the callback's stop rule, reused verbatim.
    stubTokeninfo(`https://www.googleapis.com/auth/gmail.modify ${REQUIRED_SCOPES}`);
    const { factory } = gmailStub();
    const result = await verifyOrganizationMailbox({ repo: r, clientFactory: factory }, org, { actor: "ops-admin" });

    expect(result.ok).toBe(false);
    expect(result.failure).toBe("unexpected_scopes");
    expect(result.message).toMatch(/unexpected Gmail permission identifier/);
    expect(result.message).toMatch(/Nothing was changed/);
    expect(JSON.stringify(r.getMailConnection(org))).toBe(before);
    expect(count(r, "SELECT COUNT(*) AS n FROM audit_log WHERE event='gmail_verify_scope_strings_unexpected'")).toBe(1);
    expect(count(r, "SELECT COUNT(*) AS n FROM audit_log WHERE event='gmail_verify_rejected_scope'")).toBe(0);
    r.db.close();
  });

  it("negative: tokeninfo outage is a retryable failure — nothing saved, nothing changed", async () => {
    const r = freshRepo({ name: "R47 tokeninfo outage" });
    const org = r.listOrganizations()[0].id;
    adoptEnvironmentMailbox(r, org);
    const before = JSON.stringify(r.getMailConnection(org));

    stubTokeninfo(503);
    const { factory } = gmailStub();
    const result = await verifyOrganizationMailbox({ repo: r, clientFactory: factory }, org, { actor: "ops-admin" });

    expect(result.ok).toBe(false);
    expect(result.promoted).toBe(false);
    expect(result.failure).toBe("tokeninfo_unavailable");
    expect(result.message).toMatch(/could not verify the Gmail permissions just now/);
    expect(result.message).toMatch(/Nothing was changed/);
    expect(JSON.stringify(r.getMailConnection(org))).toBe(before);
    expect(getPlanUsage(r.db, org).used.mailboxConnections).toBe(0);
    expect(count(r, "SELECT COUNT(*) AS n FROM audit_log WHERE event='gmail_verify_tokeninfo_unavailable'")).toBe(1);
    expect(count(r, "SELECT COUNT(*) AS n FROM audit_log WHERE event='gmail_verify_rejected_scope'")).toBe(0);
    r.db.close();
  });

  it("negative: provider-confirmed invalid_grant moves the row to needs_reconnect (count 0), generation-guarded", async () => {
    const r = freshRepo({ name: "R47 invalid_grant" });
    const org = r.listOrganizations()[0].id;
    adoptEnvironmentMailbox(r, org);

    const { factory } = gmailStub({
      accessToken: async () => { throw new Error("invalid_grant: Token has been expired or revoked"); },
    });
    const result = await verifyOrganizationMailbox({ repo: r, clientFactory: factory }, org, { actor: "ops-admin" });

    expect(result.ok).toBe(false);
    expect(result.failure).toBe("invalid_grant");
    expect(result.message).toMatch(/reconnect/i);
    const row = r.getMailConnection(org)!;
    expect(row.lifecycle_state).toBe("needs_reconnect");
    expect(row.lifecycle_reason).toBe("invalid_grant_confirmed");
    // Counting table: needs_verification was 0, needs_reconnect is 0 — no
    // billing state changed; the transition only records that reconnect is due.
    expect(getPlanUsage(r.db, org).used.mailboxConnections).toBe(0);
    expect(inspectMailboxInvariants(r.db, org).issues).toEqual([]);
    expect(count(r, "SELECT COUNT(*) AS n FROM audit_log WHERE event='gmail_revoked_confirmed'")).toBe(1);
    expect(count(r, "SELECT COUNT(*) AS n FROM audit_log WHERE event='gmail_verify_promoted'")).toBe(0);
    r.db.close();
  });

  it("stale: a generation bump mid-verification makes the promotion a no-op that is audited", async () => {
    const r = freshRepo({ name: "R47 stale promotion" });
    const org = r.listOrganizations()[0].id;
    adoptEnvironmentMailbox(r, org);

    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const refreshStarted = new Promise<void>((resolve) => { started = resolve; });
    const factory: VerifyFactory = (credentials) => ({
      watchTarget: () => "synthetic sandbox inbox",
      getAccessToken: async () => { started(); await gate; return "synthetic-access-token"; },
      getProfile: async () => ({ emailAddress: credentials.address.toLowerCase(), messagesTotal: 1 }),
      listRecentMessageIds: async () => [],
    }) as unknown as GmailClient;
    stubTokeninfo(REQUIRED_SCOPES);

    const pending = verifyOrganizationMailbox({ repo: r, clientFactory: factory }, org, { actor: "ops-admin" });
    await refreshStarted;
    // The row changes while the provider checks are running: same mailbox, a
    // replacement refresh token — generation advances past the captured one.
    transitionMailboxConnection(r, org, "manual_save", {
      actor: "ops-admin", address: ENV_ADDRESS,
      clientId: SYNTHETIC.clientId, clientSecret: SYNTHETIC.clientSecret,
      refreshToken: "replacement-refresh-token",
    });
    const bumped = r.getMailConnection(org)!;
    expect(bumped.generation).toBeGreaterThan(1);
    release();
    const result = await pending;

    expect(result.ok).toBe(false);
    expect(result.promoted).toBe(false);
    expect(result.failure).toBe("stale");
    expect(result.message).toMatch(/changed while it was being verified/);
    const current = r.getMailConnection(org)!;
    expect(current.generation).toBe(bumped.generation);
    expect(current.lifecycle_state).toBe("needs_verification");
    expect(current.refresh_token).toBe("replacement-refresh-token");
    expect(current.granted_scopes).toBe("");
    expect(getPlanUsage(r.db, org).used.mailboxConnections).toBe(0);
    expect(count(r, "SELECT COUNT(*) AS n FROM audit_log WHERE event='gmail_stale_verification_ignored'")).toBe(1);
    expect(count(r, "SELECT COUNT(*) AS n FROM audit_log WHERE event='gmail_verify_promoted'")).toBe(0);
    expect(count(r, "SELECT COUNT(*) AS n FROM audit_log WHERE event='gmail_connect'")).toBe(0);
    r.db.close();
  });

  it("a connectivity test on an unverified row never promotes; on a connected row it changes no lifecycle", async () => {
    const r = freshRepo({ name: "R47 test never promotes" });
    const org = r.listOrganizations()[0].id;
    adoptEnvironmentMailbox(r, org);

    // Bare listMessages success on a needs_verification row: refuses, no promotion.
    const { factory } = gmailStub();
    const unverifiedTest = await testOrganizationConnection({ repo: r, clientFactory: factory }, org);
    expect(unverifiedTest.ok).toBe(false);
    expect(unverifiedTest.error?.message).toMatch(/missing: Google identity and permissions/i);
    expect(r.getMailConnection(org)?.lifecycle_state).toBe("needs_verification");
    expect(getPlanUsage(r.db, org).used.mailboxConnections).toBe(0);

    // On an already-connected row the test leaves lifecycle/generation alone.
    transitionMailboxConnection(r, org, "connect", {
      actor: "ops-admin", address: ENV_ADDRESS,
      clientId: SYNTHETIC.clientId, clientSecret: SYNTHETIC.clientSecret,
      refreshToken: SYNTHETIC.refreshToken, grantedScopes: REQUIRED_SCOPES,
      verifiedAt: "2026-12-16T00:00:00.000Z",
    });
    const before = JSON.stringify(r.getMailConnection(org));
    const connectedTest = await testOrganizationConnection({ repo: r, clientFactory: factory }, org);
    expect(connectedTest.ok).toBe(true);
    expect(JSON.stringify(r.getMailConnection(org))).toBe(before);
    r.db.close();
  });

  it("repeated verify is idempotent: no provider contact, no writes, same message", async () => {
    const r = freshRepo({ name: "R47 idempotent replay" });
    const org = r.listOrganizations()[0].id;
    adoptEnvironmentMailbox(r, org);
    stubTokeninfo(REQUIRED_SCOPES);
    const { factory } = gmailStub();
    const first = await verifyOrganizationMailbox({ repo: r, clientFactory: factory }, org, { actor: "ops-admin" });
    expect(first.promoted).toBe(true);
    const after = JSON.stringify(r.getMailConnection(org));

    const second = await verifyOrganizationMailbox({
      repo: r,
      clientFactory: () => { throw new Error("provider must not be contacted on replay"); },
    }, org, { actor: "ops-admin" });
    expect(second.ok).toBe(true);
    expect(second.promoted).toBe(false);
    expect(second.message).toMatch(/already verified/);
    expect(JSON.stringify(r.getMailConnection(org))).toBe(after);
    expect(count(r, "SELECT COUNT(*) AS n FROM audit_log WHERE event='gmail_verify_promoted'")).toBe(1);
    r.db.close();
  });

  it("F-05 guard: a tenant manual save still lands needs_verification and uncounted", () => {
    const r = freshRepo({ name: "R47 F05 guard" });
    const org = r.listOrganizations()[0].id;
    transitionMailboxConnection(r, org, "manual_save", {
      actor: "a-admin", address: "manual@example.test",
      clientId: "manual-client", clientSecret: "manual-secret", refreshToken: "manual-token",
    });
    const row = r.getMailConnection(org)!;
    expect(row.lifecycle_state).toBe("needs_verification");
    expect(row.granted_scopes).toBe("");
    expect(row.verified_at).toBeNull();
    expect(connectionCredentials(row)).toBeNull();
    expect(connectionIsConnected(row)).toBe(false);
    expect(getPlanUsage(r.db, org).used.mailboxConnections).toBe(0);
    r.db.close();
  });
});

// ── Tenant isolation and permissions ────────────────────────────────────────

describe("tenant isolation and permissions for the verify action", () => {
  it("verifying org A never reads, promotes or dirties org B's row", async () => {
    adoptEnvironmentMailbox(repo, orgA, "intake@tenant-a.example.test", "1//synthetic-token-tenant-a");
    adoptEnvironmentMailbox(repo, orgB, "intake@tenant-b.example.test", "1//synthetic-token-tenant-b");
    const bBefore = JSON.stringify(repo.getMailConnection(orgB));
    const bGeneration = repo.getMailConnection(orgB)!.generation;

    stubTokeninfo(REQUIRED_SCOPES);
    activeFactory = gmailStub().factory;
    const result = await verifyOrganizationMailbox({ repo, envSecret: "", clientFactory: activeFactory }, orgA, { actor: "a-admin" });

    expect(result.promoted).toBe(true);
    expect(repo.getMailConnection(orgA)?.lifecycle_state).toBe("connected");
    expect(JSON.stringify(repo.getMailConnection(orgB))).toBe(bBefore);
    expect(repo.getMailConnection(orgB)!.generation).toBe(bGeneration);
    expect(repo.getMailConnection(orgB)?.lifecycle_state).toBe("needs_verification");
    expect(getPlanUsage(repo.db, orgA).used.mailboxConnections).toBe(1);
    expect(getPlanUsage(repo.db, orgB).used.mailboxConnections).toBe(0);
    expect(count(repo, "SELECT COUNT(*) AS n FROM audit_log WHERE event='gmail_verify_promoted' AND detail LIKE ?", `%organization ${orgA}%`)).toBe(1);
    expect(count(repo, "SELECT COUNT(*) AS n FROM audit_log WHERE event='gmail_verify_promoted' AND detail LIKE ?", `%organization ${orgB}%`)).toBe(0);
  });

  it("route: each session's verify acts only on its own organization", async () => {
    adoptEnvironmentMailbox(repo, orgA, "intake@tenant-a.example.test", "1//synthetic-token-tenant-a");
    adoptEnvironmentMailbox(repo, orgB, "intake@tenant-b.example.test", "1//synthetic-token-tenant-b");
    stubTokeninfo(REQUIRED_SCOPES);
    activeFactory = gmailStub().factory;

    const resA = await verifyViaRoute(a);
    expect(resA.status).toBe(302);
    expect(decodeURIComponent(resA.location)).toMatch(/Gmail verified for intake@tenant-a\.example\.test/);
    expect(repo.getMailConnection(orgA)?.lifecycle_state).toBe("connected");
    expect(repo.getMailConnection(orgB)?.lifecycle_state).toBe("needs_verification");
    expect(getPlanUsage(repo.db, orgA).used.mailboxConnections).toBe(1);
    expect(getPlanUsage(repo.db, orgB).used.mailboxConnections).toBe(0);

    const aAfter = JSON.stringify(repo.getMailConnection(orgA));
    const resB = await verifyViaRoute(b);
    expect(resB.status).toBe(302);
    expect(decodeURIComponent(resB.location)).toMatch(/Gmail verified for intake@tenant-b\.example\.test/);
    expect(repo.getMailConnection(orgB)?.lifecycle_state).toBe("connected");
    expect(JSON.stringify(repo.getMailConnection(orgA))).toBe(aAfter);
    expect(getPlanUsage(repo.db, orgB).used.mailboxConnections).toBe(1);
  });

  it("route: a non-admin staff member is refused (same permission as the test route) and nothing changes", async () => {
    adoptEnvironmentMailbox(repo, orgA, "intake@tenant-a.example.test");
    const before = JSON.stringify(repo.getMailConnection(orgA));
    stubTokeninfo(REQUIRED_SCOPES);

    const res = await verifyViaRoute(u);
    expect(res.status).toBe(403);
    expect(JSON.stringify(repo.getMailConnection(orgA))).toBe(before);
    expect(getPlanUsage(repo.db, orgA).used.mailboxConnections).toBe(0);
    expect(count(repo, "SELECT COUNT(*) AS n FROM audit_log WHERE event LIKE 'gmail_verify%'")).toBe(0);
  });

  it("route: failure messages are plain words with nothing promoted", async () => {
    adoptEnvironmentMailbox(repo, orgA, "intake@tenant-a.example.test");
    const before = JSON.stringify(repo.getMailConnection(orgA));
    stubTokeninfo(503);

    const res = await verifyViaRoute(a);
    expect(res.status).toBe(302);
    const message = decodeURIComponent(res.location);
    expect(message).toMatch(/could not verify the Gmail permissions just now/);
    expect(message).toMatch(/Nothing was changed/);
    expect(JSON.stringify(repo.getMailConnection(orgA))).toBe(before);
    expect(getPlanUsage(repo.db, orgA).used.mailboxConnections).toBe(0);
    expect(count(repo, "SELECT COUNT(*) AS n FROM audit_log WHERE event='gmail_verify_tokeninfo_unavailable'")).toBe(1);
  });

  it("route: an already-connected row answers idempotently without contacting the provider", async () => {
    transitionMailboxConnection(repo, orgA, "connect", {
      actor: "a-admin", address: "intake@tenant-a.example.test",
      clientId: "connected-client", clientSecret: "connected-secret", refreshToken: "connected-token",
      grantedScopes: REQUIRED_SCOPES, verifiedAt: "2026-12-16T00:00:00.000Z",
    });
    const before = JSON.stringify(repo.getMailConnection(orgA));
    activeFactory = () => { throw new Error("provider must not be contacted"); };

    const res = await verifyViaRoute(a);
    expect(res.status).toBe(302);
    expect(decodeURIComponent(res.location)).toMatch(/already verified/);
    expect(JSON.stringify(repo.getMailConnection(orgA))).toBe(before);
  });

  it("mock mode refuses verification before any provider interaction (PR #40 fail-closed)", async () => {
    adoptEnvironmentMailbox(repo, orgA, "intake@tenant-a.example.test");
    const before = JSON.stringify(repo.getMailConnection(orgA));
    const spy = vi.fn(async () => ({ ok: false, promoted: false, message: "must not run" }));

    server?.close();
    const app = createApp({
      repo,
      ctx: testContext(),
      gmailConfigured: false,
      organizationConnectionVerify: spy,
    });
    await new Promise<void>((resolve) => { server = app.listen(0, "127.0.0.1", () => resolve()); });
    base = `http://127.0.0.1:${(server!.address() as { port: number }).port}`;
    const session = await webLogin(base, "a-admin", "a-pass-1");

    const res = await httpPost("/settings/gmail/verify", session.cookie, { _csrf: session.csrf });
    expect(res.status).toBe(302);
    expect(decodeURIComponent(res.location)).toMatch(/Mock mode: mailbox verification is disabled/);
    expect(spy).not.toHaveBeenCalled();
    expect(JSON.stringify(repo.getMailConnection(orgA))).toBe(before);
  });

  it("route: verification unavailable (server started without live mail sync) is a plain refusal", async () => {
    adoptEnvironmentMailbox(repo, orgA, "intake@tenant-a.example.test");
    const before = JSON.stringify(repo.getMailConnection(orgA));

    server?.close();
    const app = createApp({ repo, ctx: testContext(), gmailConfigured: true });
    await new Promise<void>((resolve) => { server = app.listen(0, "127.0.0.1", () => resolve()); });
    base = `http://127.0.0.1:${(server!.address() as { port: number }).port}`;
    const session = await webLogin(base, "a-admin", "a-pass-1");

    const res = await httpPost("/settings/gmail/verify", session.cookie, { _csrf: session.csrf });
    expect(res.status).toBe(302);
    expect(decodeURIComponent(res.location)).toMatch(/Verification is unavailable/);
    expect(JSON.stringify(repo.getMailConnection(orgA))).toBe(before);
  });
});

// ── Restart / replay durability ─────────────────────────────────────────────

describe("restart and replay", () => {
  it("unverified survives restart unverified; promoted survives as connected; replay stays idempotent", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "r47-verify-"));
    const file = path.join(directory, "replay.sqlite");
    let db: ReturnType<typeof openDb> | null = null;
    try {
      db = openDb(file);
      let r = new Repo(db);
      seedDefaults(r);
      const org = r.createOrganization({ name: "Replay tenant" }).id;
      adoptEnvironmentMailbox(r, org);
      db.close();
      db = null;

      // Restart 1: the adopted row is still saved-but-unverified and uncounted.
      db = openDb(file);
      r = new Repo(db);
      expect(r.getMailConnection(org)?.lifecycle_state).toBe("needs_verification");
      expect(getPlanUsage(db, org).used.mailboxConnections).toBe(0);
      stubTokeninfo(REQUIRED_SCOPES);
      const verified = await verifyOrganizationMailbox({ repo: r, clientFactory: gmailStub().factory }, org, { actor: "ops-admin" });
      expect(verified.promoted).toBe(true);
      db.close();
      db = null;

      // Restart 2: the promotion is durable; replaying verify is a no-op.
      db = openDb(file);
      r = new Repo(db);
      const row = r.getMailConnection(org)!;
      expect(row.lifecycle_state).toBe("connected");
      expect(row.granted_scopes).toContain("gmail.send");
      expect(row.verified_at).toBeTruthy();
      expect(getPlanUsage(db, org).used.mailboxConnections).toBe(1);
      const after = JSON.stringify(row);
      const replay = await verifyOrganizationMailbox({
        repo: r,
        clientFactory: () => { throw new Error("provider must not be contacted on replay"); },
      }, org, { actor: "ops-admin" });
      expect(replay.ok).toBe(true);
      expect(replay.promoted).toBe(false);
      expect(JSON.stringify(r.getMailConnection(org))).toBe(after);
    } finally {
      db?.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});

// ── Boot/ingest truthfulness: spawned CLIs under a network guard ────────────

const root = path.resolve(__dirname, "..");
const serveEntry = path.join(root, "src/cli/serve.ts");
const ingestEntry = path.join(root, "src/cli/ingest.ts");
const encryptionKey = Buffer.alloc(32, 7).toString("base64");
const outboundAttemptMarker = "test:outbound-network-attempt";

/** Deny outbound fetch/http/https before the CLI entry point is imported, so
 *  any accidental provider call fails loudly without touching the network. */
const networkGuardProbe = `data:text/javascript,${encodeURIComponent(`
  import http from "node:http";
  import https from "node:https";
  import { syncBuiltinESMExports } from "node:module";
  const marker = ${JSON.stringify(outboundAttemptMarker)};
  const deny = (kind, target) => {
    const message = marker + " " + kind + " " + String(target ?? "");
    console.error(message);
    throw new Error(message);
  };
  globalThis.fetch = async (input) => deny("fetch", typeof input === "string" ? input : input?.url);
  const describe = (args) => {
    const first = args[0];
    if (typeof first === "string" || first instanceof URL) return String(first);
    if (first && typeof first === "object") {
      return (first.protocol ?? "") + "//" + (first.hostname ?? first.host ?? "") + (first.path ?? "");
    }
    return "";
  };
  http.request = (...args) => deny("http.request", describe(args));
  http.get = (...args) => deny("http.get", describe(args));
  https.request = (...args) => deny("https.request", describe(args));
  https.get = (...args) => deny("https.get", describe(args));
  syncBuiltinESMExports();
`)}`;

interface CliChild {
  child: ChildProcess;
  readonly output: string;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

function freePort(): Promise<number> {
  return new Promise((done, reject) => {
    const srv = http.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as { port: number }).port;
      srv.close(() => done(port));
    });
  });
}

function spawnCli(entry: string, extraEnv: NodeJS.ProcessEnv): CliChild {
  const child = spawn(process.execPath, ["--import", "tsx", "--import", networkGuardProbe, entry], {
    cwd: root,
    env: { ...process.env, ...extraEnv },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout!.on("data", (chunk: Buffer) => { output += chunk.toString(); });
  child.stderr!.on("data", (chunk: Buffer) => { output += chunk.toString(); });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("error", () => resolve({ code: null, signal: null }));
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  return { child, get output() { return output; }, exited };
}

async function waitForOutput(proc: CliChild, needle: string, timeoutMs = 30_000): Promise<void> {
  const started = Date.now();
  while (!proc.output.includes(needle)) {
    if (proc.child.exitCode !== null || proc.child.signalCode !== null || Date.now() - started >= timeoutMs) {
      throw new Error(`process did not log ${JSON.stringify(needle)} (code=${proc.child.exitCode}, signal=${proc.child.signalCode}):\n${proc.output}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function waitForExit(proc: CliChild, timeoutMs = 15_000): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  return Promise.race([
    proc.exited,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`process did not exit:\n${proc.output}`)), timeoutMs)),
  ]);
}

/** One organization in a fresh file DB, so the environment mailbox has an owner. */
function seedFileDatabase(file: string): void {
  const seeded = new Repo(openDb(file));
  seeded.createOrganization({ name: "Single Customer Deployment" });
  seeded.db.close();
}

function cliEnv(dbPath: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of ["MODE", "GMAIL_ADDRESS", "GMAIL_OAUTH_CLIENT_ID", "GMAIL_OAUTH_CLIENT_SECRET", "GMAIL_OAUTH_REFRESH_TOKEN",
    "GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "RESTORE_DRILL", "BILLING_ENFORCEMENT", "SEED_DEMO_ORG", "SEED_DEMO_CLEARING"]) {
    delete env[key];
  }
  return Object.assign(env, {
    DB_PATH: dbPath,
    LOG_TO_FILE: "0",
    LOG_LEVEL: "info",
    SECRETS_ENCRYPTION_KEY: encryptionKey,
    ...extra,
  });
}

describe("boot and ingest report the truth about an env-adopted mailbox", () => {
  it("serve: adoption is logged saved-but-unverified, the row is never listed as will-be-polled, no provider call happens", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "r47-serve-"));
    const dbPath = path.join(directory, "serve.sqlite");
    seedFileDatabase(dbPath);
    const port = await freePort();

    const server = spawnCli(serveEntry, cliEnv(dbPath, {
      PORT: String(port),
      MODE: "live",
      GMAIL_ADDRESS: ENV_ADDRESS,
      GMAIL_OAUTH_CLIENT_ID: SYNTHETIC.clientId,
      GMAIL_OAUTH_CLIENT_SECRET: SYNTHETIC.clientSecret,
      GMAIL_OAUTH_REFRESH_TOKEN: SYNTHETIC.refreshToken,
    }));
    try {
      await waitForOutput(server, "listening on");
      // The boot report is written inside the listen callback, right after the
      // "listening on" line — wait for it before asserting on the output.
      await waitForOutput(server, "SAVED BUT UNVERIFIED");
      expect(server.output).toContain("environment mailbox attached to organization #1");
      expect(server.output).toMatch(/saved, unverified — verify it in Settings → Connections before it polls/);
      expect(server.output).not.toContain("will be polled");
      expect(server.output).toContain("SAVED BUT UNVERIFIED");
      // No live provider interaction: not one outbound attempt, no secrets in logs.
      expect(server.output).not.toContain(outboundAttemptMarker);
      expect(server.output).not.toContain(SYNTHETIC.refreshToken);
      expect(server.output).not.toContain(SYNTHETIC.clientSecret);

      expect(server.child.kill("SIGTERM")).toBe(true);
      const exit = await waitForExit(server);
      expect(exit.code).toBe(0);

      // The adoption itself: saved, unverified, uncounted, audited in those words.
      const check = new Repo(openDb(dbPath));
      try {
        const row = check.getMailConnection(1)!;
        expect(row.lifecycle_state).toBe("needs_verification");
        expect(getPlanUsage(check.db, 1).used.mailboxConnections).toBe(0);
        const adoption = check.db
          .prepare("SELECT detail FROM audit_log WHERE event='mail_connection_from_environment'")
          .get() as { detail: string } | undefined;
        expect(adoption?.detail).toMatch(/saved but unverified/);
        expect(adoption?.detail).toMatch(/before it polls/);
      } finally {
        check.db.close();
      }
    } finally {
      if (server.child.exitCode === null && server.child.signalCode === null) server.child.kill("SIGKILL");
      await server.exited;
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it("ingest: an unverified env mailbox exits with a plain-words unverified message and polls nothing", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "r47-ingest-"));
    const dbPath = path.join(directory, "ingest.sqlite");
    seedFileDatabase(dbPath);

    const ingest = spawnCli(ingestEntry, cliEnv(dbPath, {
      MODE: "live",
      GMAIL_ADDRESS: ENV_ADDRESS,
      GMAIL_OAUTH_CLIENT_ID: SYNTHETIC.clientId,
      GMAIL_OAUTH_CLIENT_SECRET: SYNTHETIC.clientSecret,
      GMAIL_OAUTH_REFRESH_TOKEN: SYNTHETIC.refreshToken,
    }));
    try {
      const exit = await waitForExit(ingest);
      expect(exit.code).not.toBe(0);
      expect(ingest.output).toMatch(/environment mailbox adopted by organization #1 — saved but unverified/);
      expect(ingest.output).toMatch(/saved but UNVERIFIED/);
      expect(ingest.output).toMatch(/Settings → Connections/);
      expect(ingest.output).not.toContain("pass starting");
      expect(ingest.output).not.toContain(outboundAttemptMarker);
      expect(ingest.output).not.toContain(SYNTHETIC.refreshToken);

      const check = new Repo(openDb(dbPath));
      try {
        expect(check.getMailConnection(1)?.lifecycle_state).toBe("needs_verification");
        expect(getPlanUsage(check.db, 1).used.mailboxConnections).toBe(0);
      } finally {
        check.db.close();
      }
    } finally {
      if (ingest.child.exitCode === null && ingest.child.signalCode === null) ingest.child.kill("SIGKILL");
      await ingest.exited;
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});
