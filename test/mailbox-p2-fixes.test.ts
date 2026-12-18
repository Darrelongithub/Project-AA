/**
 * Deferred mailbox P2 findings from the 2026-12-16 lifecycle bug hunt
 * (docs/bug-hunts/mailbox-lifecycle-2026-12-16.md): F-08, F-10, F-11,
 * F-14 and F-15 — the five that were confirmed/suspected but left open
 * after the PR #47 fix round.
 *
 * Reproduction-first: each case follows the report's exact sequence.
 * Stubbed/injected Gmail only — no live provider call. Google's revoke
 * endpoint is intercepted through an in-process fetch stub; mailbox
 * listings come from injected fake clients; databases are in-memory.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Server } from "http";
import { openDb } from "../src/db/db";
import { Repo } from "../src/db/repo";
import { seedDefaults } from "../src/db/seed";
import { assertMailboxConnectionCapacity, getPlanUsage } from "../src/billing/usage";
import { hashPassword } from "../src/util/password";
import { createApp } from "../src/web/server";
import { MockSender, MockVisionAdapter, type PipelineContext } from "../src/pipeline/adapters";
import { makeHeuristicWatcher } from "../src/watcher";
import {
  ConnectionLocks,
  backfillOrganizationMailbox,
  syncOrganizationMailbox,
  transitionMailboxConnection,
  type ConnectionSyncDeps,
} from "../src/ingestion/connections";
import { BACKFILL_WINDOWS } from "../src/ingestion/sync";
import type { GmailClient } from "../src/ingestion/gmailClient";
import { inspectMailboxInvariants } from "../src/ops/mailboxInvariant";
import { freshRepo, webLogin } from "./helpers";

const requiredScopes = "https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send";
const grant = (address: string, refreshToken = `token-${address}`) => ({
  actor: "p2-regression", address, clientId: "test-client", clientSecret: "test-secret", refreshToken,
  grantedScopes: requiredScopes, verifiedAt: "2026-12-16T00:00:00.000Z",
});

function deferred<T = void>(): { promise: Promise<T>; resolve: (value?: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => { resolve = accept; });
  return { promise, resolve: (value?: T) => resolve(value as T) };
}

function count(repo: Repo, sql: string, ...params: unknown[]): number {
  return Number((repo.db.prepare(sql).get(...params) as { n: number }).n);
}

function syncDeps(repo: Repo, client: GmailClient): ConnectionSyncDeps {
  return {
    repo,
    ctx: { repo, adapters: {} } as PipelineContext,
    locks: new ConnectionLocks(),
    clientFactory: () => client,
  };
}

/** Injected sandbox client: records every lookback the sync asks it to list. */
function recordingClient(lookbacks: number[], block?: { started: () => void; release: Promise<void> }): GmailClient {
  return {
    watchTarget: () => "sandbox inbox",
    listRecentMessageIds: async (days: number) => {
      lookbacks.push(days);
      if (block) {
        block.started();
        await block.release;
      }
      return [];
    },
  } as unknown as GmailClient;
}

function didThrow(fn: () => unknown): boolean {
  try {
    fn();
    return false;
  } catch {
    return true;
  }
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("F08 — backfill bookkeeping is generation-guarded", () => {
  it("a backfill under the CURRENT generation still records its window, deepest wins", async () => {
    const repo = freshRepo({ name: "F08 current backfill" });
    const org = repo.listOrganizations()[0].id;
    transitionMailboxConnection(repo, org, "connect", grant("f08@example.test"));
    const lookbacks: number[] = [];
    const deps = syncDeps(repo, recordingClient(lookbacks));

    const first = await backfillOrganizationMailbox(deps, org, 90);
    expect(first.ran).toBe(true);
    expect(first.error).toBeNull();
    expect(repo.getMailConnection(org)!.backfill_through_days).toBe(90);

    // A shallower window never lowers the recorded depth (MAX semantics).
    const shallower = await backfillOrganizationMailbox(deps, org, 30);
    expect(shallower.ran).toBe(true);
    expect(repo.getMailConnection(org)!.backfill_through_days).toBe(90);
    expect(lookbacks).toEqual([90, 30]);
    repo.db.close();
  });

  it("a stale in-flight backfill cannot stamp a newer generation's grant as backfilled", async () => {
    const repo = freshRepo({ name: "F08 stale backfill" });
    const org = repo.listOrganizations()[0].id;
    transitionMailboxConnection(repo, org, "connect", grant("f08-stale@example.test", "old-token"));
    const oldGeneration = repo.getMailConnection(org)!.generation;
    const started = deferred();
    const release = deferred();
    const deps = syncDeps(repo, recordingClient([], {
      started: () => started.resolve(),
      release: release.promise,
    }));

    // Start a 365-day backfill under generation N…
    const stale = backfillOrganizationMailbox(deps, org, 365);
    await started.promise;
    // …reconnect with a new token while it is in flight…
    transitionMailboxConnection(repo, org, "reconnect", grant("f08-stale@example.test", "new-token"));
    const newGeneration = repo.getMailConnection(org)!.generation;
    // …and let the old-grant pass complete.
    release.resolve();
    const result = await stale;

    const current = repo.getMailConnection(org)!;
    expect(result.error).toBeNull();
    expect(oldGeneration).toBeLessThan(newGeneration);
    expect(current.generation).toBe(newGeneration);
    expect(current.refresh_token).toBe("new-token");
    expect(current.lifecycle_state).toBe("connected");
    // The stale pass must not record ITS window on the newer grant.
    expect(current.backfill_through_days).toBe(0);
    expect(inspectMailboxInvariants(repo.db, org).issues).toEqual([]);
    repo.db.close();
  });
});

describe("F15 — a supplied lookbackDays is clamped with resolveLookbackDays semantics", () => {
  it("edge lookbacks never reach the Gmail client unclamped (0/-1/huge → 1..365, non-finite → 14)", async () => {
    const repo = freshRepo({ name: "F15 lookback edges" });
    const org = repo.listOrganizations()[0].id;
    transitionMailboxConnection(repo, org, "connect", grant("f15@example.test"));
    const lookbacks: number[] = [];
    const deps = syncDeps(repo, recordingClient(lookbacks));

    const edges = [0, -1, 9999, Number.NaN, null as unknown as number, Infinity];
    for (const days of edges) {
      const pass = await syncOrganizationMailbox(deps, org, { lookbackDays: days });
      expect(pass.ran).toBe(true);
      expect(pass.error).toBeNull();
    }

    // finite → round + clamp 1..365; non-finite/null → the 14-day default.
    expect(lookbacks).toEqual([1, 1, 365, 14, 14, 14]);
    repo.db.close();
  });

  it("BACKFILL_WINDOWS values (30/90/365) pass through unchanged", async () => {
    const repo = freshRepo({ name: "F15 backfill windows" });
    const org = repo.listOrganizations()[0].id;
    transitionMailboxConnection(repo, org, "connect", grant("f15-window@example.test"));
    const lookbacks: number[] = [];
    const deps = syncDeps(repo, recordingClient(lookbacks));

    for (const days of BACKFILL_WINDOWS) {
      const pass = await backfillOrganizationMailbox(deps, org, days);
      expect(pass.ran).toBe(true);
      expect(pass.error).toBeNull();
    }

    expect(lookbacks).toEqual([30, 90, 365]);
    expect(repo.getMailConnection(org)!.backfill_through_days).toBe(365);
    repo.db.close();
  });

  it("guardrail: UNDEFINED lookbackDays still means a normal sync resolved from organization settings", async () => {
    const repo = freshRepo({ name: "F15 undefined means normal sync" });
    const org = repo.listOrganizations()[0].id;
    transitionMailboxConnection(repo, org, "connect", grant("f15-normal@example.test"));
    const lookbacks: number[] = [];
    const deps = syncDeps(repo, recordingClient(lookbacks));

    // No setting → the default window, exactly like resolveLookbackDays.
    const defaulted = await syncOrganizationMailbox(deps, org);
    expect(defaulted.ran).toBe(true);
    expect(lookbacks).toEqual([14]);

    // The organization's own setting still drives the ordinary poll.
    repo.setOrganizationSetting(org, "gmail_lookback_days", "45");
    const configured = await syncOrganizationMailbox(deps, org);
    expect(configured.ran).toBe(true);
    expect(lookbacks).toEqual([14, 45]);
    repo.db.close();
  });
});

describe("F14 — the lifecycle authority enforces the route preflight's counting", () => {
  const states: Array<[string, (repo: Repo, org: number) => void]> = [
    ["no row", () => undefined],
    ["needs_verification", (repo, org) => repo.saveMailConnection(org, {
      address: "uv@example.test", clientId: "client", clientSecret: "secret", refreshToken: "uv-token",
    })],
    ["connected", (repo, org) => transitionMailboxConnection(repo, org, "connect", grant("conn@example.test"))],
    ["connected+paused", (repo, org) => {
      transitionMailboxConnection(repo, org, "connect", grant("paused@example.test"));
      transitionMailboxConnection(repo, org, "pause", { actor: "p2-regression" });
    }],
    ["needs_reconnect", (repo, org) => {
      transitionMailboxConnection(repo, org, "connect", grant("revoked@example.test"));
      transitionMailboxConnection(repo, org, "revoke_confirmed", { actor: "p2-regression", reason: "invalid_grant" });
    }],
    ["disconnected", (repo, org) => {
      transitionMailboxConnection(repo, org, "connect", grant("gone@example.test"));
      transitionMailboxConnection(repo, org, "disconnect", { actor: "p2-regression" });
    }],
  ];

  it("refuses exactly when the route preflight refuses, for every lifecycle state", () => {
    vi.stubEnv("BILLING_ENFORCEMENT", "enforce");
    for (const [label, setup] of states) {
      const repo = freshRepo({ name: `F14 ${label}` });
      const org = repo.listOrganizations()[0].id;
      setup(repo, org);
      const routeRefused = didThrow(() => assertMailboxConnectionCapacity(repo.db, org, "next@example.test"));
      const lifecycleRefused = didThrow(() =>
        transitionMailboxConnection(repo, org, "connect", grant("next@example.test")));
      expect({ state: label, lifecycleRefused }).toEqual({ state: label, lifecycleRefused: routeRefused });
      repo.db.close();
    }
  });

  it("a malformed mailbox address is refused by both levels alike", () => {
    vi.stubEnv("BILLING_ENFORCEMENT", "enforce");
    const repo = freshRepo({ name: "F14 malformed address" });
    const org = repo.listOrganizations()[0].id;
    expect(didThrow(() => assertMailboxConnectionCapacity(repo.db, org, "not-an-address"))).toBe(true);
    expect(didThrow(() => transitionMailboxConnection(repo, org, "connect", {
      actor: "p2-regression", address: "not-an-address", clientId: "c", clientSecret: "s", refreshToken: "t",
    }))).toBe(true);
    expect(repo.getMailConnection(org)).toBeNull();
    repo.db.close();
  });

  it("counting contract: connected-equivalent states hold one slot; needs_verification/disconnected hold none; replace/reconnect never double-counts", () => {
    const repo = freshRepo({ name: "F14 counting contract" });
    const org = repo.listOrganizations()[0].id;
    const used = () => getPlanUsage(repo.db, org).used.mailboxConnections;
    const issues = () => inspectMailboxInvariants(repo.db, org).issues;

    // needs_verification does not count.
    repo.saveMailConnection(org, {
      address: "contract@example.test", clientId: "client", clientSecret: "secret", refreshToken: "contract-token",
    });
    expect(repo.getMailConnection(org)!.lifecycle_state).toBe("needs_verification");
    expect(used()).toBe(0);
    expect(issues()).toEqual([]);

    // connect → one slot.
    transitionMailboxConnection(repo, org, "connect", grant("contract@example.test"));
    expect(used()).toBe(1);
    expect(issues()).toEqual([]);

    // Same-organization address replacement reuses the held slot.
    transitionMailboxConnection(repo, org, "replace_address", grant("contract-2@example.test"));
    expect(used()).toBe(1);
    expect(issues()).toEqual([]);

    // Reconnect of the same address reuses it too.
    transitionMailboxConnection(repo, org, "reconnect", grant("contract-2@example.test", "fresh-token"));
    expect(used()).toBe(1);
    expect(issues()).toEqual([]);

    // A pause keeps the slot (connected-equivalent).
    transitionMailboxConnection(repo, org, "pause", { actor: "p2-regression" });
    expect(used()).toBe(1);
    expect(issues()).toEqual([]);

    // disconnect releases it; needs_verification/disconnected hold none.
    transitionMailboxConnection(repo, org, "disconnect", { actor: "p2-regression" });
    expect(used()).toBe(0);
    expect(issues()).toEqual([]);
    repo.db.close();
  });
});

// ── Web-route findings (F-10, F-11) ────────────────────────────────────────

type Session = { cookie: string; csrf: string };

interface WebHarness {
  repo: Repo;
  a: number;
  b: number;
  base: string;
  server: Server;
  sessionA: Session;
  sessionB: Session;
}

async function startHarness(
  opts: {
    organizationSync?: (organizationId: number) => Promise<{ ran: boolean; result: Error | null }>;
  } = {}
): Promise<WebHarness> {
  const repo = new Repo(openDb(":memory:"));
  seedDefaults(repo);
  const orgA = repo.createOrganization({ name: "P2 Alpha Coop", refPrefix: "P2A" }).id;
  const orgB = repo.createOrganization({ name: "P2 Beta Freight", refPrefix: "P2B" }).id;
  repo.createStaff("p2-alpha", "P2 Alpha", hashPassword("alpha-pass-1"), "admin", false, orgA);
  repo.createStaff("p2-beta", "P2 Beta", hashPassword("beta-pass-1"), "admin", false, orgB);
  const ctx: PipelineContext = {
    repo,
    adapters: { vision: new MockVisionAdapter(), watcher: makeHeuristicWatcher(), sender: new MockSender() },
  };
  const app = createApp({
    repo,
    ctx,
    gmailProfileVerifier: async () => ({ emailAddress: "p2-profile@example.test", messagesTotal: 0 }),
    organizationSync: opts.organizationSync,
  });
  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const sessionA = await webLogin(base, "p2-alpha", "alpha-pass-1");
  const sessionB = await webLogin(base, "p2-beta", "beta-pass-1");
  return { repo, a: orgA, b: orgB, base, server, sessionA, sessionB };
}

async function closeHarness(h: WebHarness): Promise<void> {
  await new Promise<void>((resolve) => h.server.close(() => resolve()));
  h.repo.db.close();
}

async function post(
  h: WebHarness,
  session: Session,
  path: string,
  fields: Record<string, string> = {}
): Promise<{ status: number; location: string }> {
  const res = await fetch(`${h.base}${path}`, {
    method: "POST",
    redirect: "manual",
    headers: { cookie: session.cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ _csrf: session.csrf, ...fields }).toString(),
  });
  return { status: res.status, location: decodeURIComponent(res.headers.get("location") ?? "") };
}

describe("F10 — unverified manual credentials are never displayed as live/connected", () => {
  it("the settings card shows the verification-required state, offers no sync/live presentation", async () => {
    const syncCalls: number[] = [];
    const h = await startHarness({
      organizationSync: async (organizationId) => {
        syncCalls.push(organizationId);
        return { ran: true, result: null };
      },
    });
    try {
      // The report's exact sequence: save all four credential fields…
      const saved = await post(h, h.sessionA, "/settings/gmail/credentials", {
        gmail_address: "manual-p2@example.test",
        gmail_client_id: "manual-client",
        gmail_client_secret: "manual-secret",
        gmail_refresh_token_manual: "manual-token",
      });
      expect(saved.status).toBe(302);
      const connection = h.repo.getMailConnection(h.a)!;
      expect(connection.lifecycle_state).toBe("needs_verification");
      expect(getPlanUsage(h.repo.db, h.a).used.mailboxConnections).toBe(0);

      // …read the settings page…
      const page = await (await fetch(`${h.base}/settings`, { headers: { cookie: h.sessionA.cookie } })).text();
      expect(page).toContain("saved — awaiting Google verification");
      expect(page).not.toContain("connected — live sorting on");
      expect(page).not.toContain("Signed in as");
      expect(page).not.toContain("/settings/gmail/sync");
      expect(page).toContain("/settings/gmail/verify");

      // …and the sync route still refuses with no mailbox polled.
      const sync = await post(h, h.sessionA, "/settings/gmail/sync");
      expect(sync.location).toContain("Google verification is required before syncing this mailbox.");
      expect(syncCalls).toEqual([]);
      expect(inspectMailboxInvariants(h.repo.db, h.a).issues).toEqual([]);
    } finally {
      await closeHarness(h);
    }
  });
});

describe("F11 — a failed remote revoke is surfaced in the disconnect response", () => {
  function stubRevoke(status: number): string[] {
    const externalCalls: string[] = [];
    const nativeFetch = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      // The test client itself uses fetch — keep loopback requests real.
      if (url.startsWith("http://127.0.0.1:")) return nativeFetch(input as never, init);
      externalCalls.push(url.split("?")[0]);
      if (url === "https://oauth2.googleapis.com/revoke") return new Response(null, { status });
      return nativeFetch(input as never, init);
    }));
    return externalCalls;
  }

  it("HTTP 500 from Google: redirect says so plainly; local outcomes stay identical", async () => {
    const h = await startHarness();
    transitionMailboxConnection(h.repo, h.a, "connect", grant("f11-a@example.test", "alpha-token"));
    transitionMailboxConnection(h.repo, h.b, "connect", grant("f11-b@example.test", "beta-token"));
    const beforeA = JSON.stringify(h.repo.getMailConnection(h.a));
    const externalCalls = stubRevoke(500);
    try {
      const response = await post(h, h.sessionB, "/settings/gmail/disconnect");
      expect(response.status).toBe(302);

      // The admin must be told the remote half did not confirm…
      expect(response.location).toContain("local credentials were removed and its mailbox slot was released");
      expect(response.location).toContain("Google did not confirm");
      expect(response.location).toMatch(/revoke .*app access/i);

      // …while every local outcome is byte-for-byte the success path.
      const b = h.repo.getMailConnection(h.b)!;
      expect(b.lifecycle_state).toBe("disconnected");
      expect(b.lifecycle_reason).toBe("explicit_disconnect");
      expect(b.refresh_token.trim()).toBe("");
      expect(getPlanUsage(h.repo.db, h.b).used.mailboxConnections).toBe(0);
      expect(inspectMailboxInvariants(h.repo.db, h.b).issues).toEqual([]);
      expect(JSON.stringify(h.repo.getMailConnection(h.a))).toBe(beforeA);
      expect(getPlanUsage(h.repo.db, h.a).used.mailboxConnections).toBe(1);
      expect(count(h.repo, "SELECT COUNT(*) AS n FROM audit_log WHERE event='gmail_remote_revoke_failed'")).toBe(1);
      expect(count(h.repo, "SELECT COUNT(*) AS n FROM audit_log WHERE event='gmail_disconnected'")).toBe(1);
      expect(externalCalls).toContain("https://oauth2.googleapis.com/revoke");
    } finally {
      vi.unstubAllGlobals();
      await closeHarness(h);
    }
  });

  it("control: a confirmed remote revoke keeps the ordinary success message", async () => {
    const h = await startHarness();
    transitionMailboxConnection(h.repo, h.a, "connect", grant("f11-ok-a@example.test", "alpha-token"));
    transitionMailboxConnection(h.repo, h.b, "connect", grant("f11-ok-b@example.test", "beta-token"));
    const externalCalls = stubRevoke(200);
    try {
      const response = await post(h, h.sessionB, "/settings/gmail/disconnect");
      expect(response.status).toBe(302);
      expect(response.location).toContain(
        "Gmail disconnected for this organization — local credentials were removed and its mailbox slot was released."
      );
      expect(response.location).not.toContain("did not confirm");
      expect(count(h.repo, "SELECT COUNT(*) AS n FROM audit_log WHERE event='gmail_remote_revoke_failed'")).toBe(0);
      expect(count(h.repo, "SELECT COUNT(*) AS n FROM audit_log WHERE event='gmail_disconnected'")).toBe(1);
      expect(externalCalls).toContain("https://oauth2.googleapis.com/revoke");
      expect(getPlanUsage(h.repo.db, h.b).used.mailboxConnections).toBe(0);
      expect(getPlanUsage(h.repo.db, h.a).used.mailboxConnections).toBe(1);
    } finally {
      vi.unstubAllGlobals();
      await closeHarness(h);
    }
  });
});
