/** Regression coverage for the confirmed mailbox lifecycle P1 findings F01–F07. */
import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import Database from "better-sqlite3";
import { getPlanUsage } from "../src/billing/usage";
import { openDb } from "../src/db/db";
import { Repo } from "../src/db/repo";
import { seedDefaults } from "../src/db/seed";
import {
  ConnectionLocks,
  connectionCredentials,
  connectionIsConnected,
  syncAllMailboxes,
  syncOrganizationMailbox,
  transitionMailboxConnection,
  type ConnectionSyncDeps,
} from "../src/ingestion/connections";
import type { GmailClient } from "../src/ingestion/gmailClient";
import { MockSender, MockVisionAdapter, type PipelineContext } from "../src/pipeline/adapters";
import { makeHeuristicWatcher } from "../src/watcher";
import { inspectMailboxInvariants } from "../src/ops/mailboxInvariant";
import { configureTestOrganization, freshRepo } from "./helpers";

const requiredScopes = "https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send";
const grant = (address: string, refreshToken = `token-${address}`) => ({
  actor: "f-regression", address, clientId: "test-client", clientSecret: "test-secret", refreshToken,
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

function testContext(repo: Repo): PipelineContext {
  return {
    repo,
    adapters: { vision: new MockVisionAdapter(), watcher: makeHeuristicWatcher(), sender: new MockSender() },
  };
}

function incomingEmail(id: string, to: string) {
  return {
    id, threadId: `thread-${id}`, from: "sender@example.test", subject: `Synthetic ${id}`,
    body: "Please open a case for this synthetic message.", receivedAt: "2026-12-16T00:00:00.000Z",
    attachments: [], to,
  };
}

describe("mailbox P1 regressions", () => {
  it("F01 — stale-poll invalid_grant is audited but cannot revoke a newer generation", async () => {
    const repo = freshRepo({ name: "F01 tenant A" });
    const orgA = repo.listOrganizations()[0].id;
    const orgB = repo.createOrganization({ name: "F01 tenant B" }).id;
    transitionMailboxConnection(repo, orgA, "connect", grant("f01-a@example.test", "old-token"));
    transitionMailboxConnection(repo, orgB, "connect", grant("f01-b@example.test", "b-token"));
    const beforeB = JSON.stringify(repo.getMailConnection(orgB));
    const listingStarted = deferred();
    const releaseListing = deferred();
    const oldGeneration = repo.getMailConnection(orgA)!.generation;
    const deps: ConnectionSyncDeps = {
      repo,
      ctx: { repo, adapters: {} } as PipelineContext,
      locks: new ConnectionLocks(),
      clientFactory: () => ({
        watchTarget: () => "sandbox inbox",
        listRecentMessageIds: async () => {
          listingStarted.resolve();
          await releaseListing.promise;
          throw new Error("invalid_grant");
        },
      }) as unknown as GmailClient,
    };

    const stalePoll = syncOrganizationMailbox(deps, orgA);
    await listingStarted.promise;
    transitionMailboxConnection(repo, orgA, "reconnect", grant("f01-a@example.test", "new-token"));
    const currentGeneration = repo.getMailConnection(orgA)!.generation;
    releaseListing.resolve();
    const result = await stalePoll;

    const current = repo.getMailConnection(orgA)!;
    expect(result.error?.message).toBe("invalid_grant");
    expect(oldGeneration).toBeLessThan(currentGeneration);
    expect(current.generation).toBe(currentGeneration);
    expect(current.refresh_token).toBe("new-token");
    expect(current.lifecycle_state).toBe("connected");
    expect(getPlanUsage(repo.db, orgA).used.mailboxConnections).toBe(1);
    expect(count(repo, "SELECT COUNT(*) AS n FROM audit_log WHERE event='gmail_stale_revoke_observed'")).toBe(1);
    expect(JSON.stringify(repo.getMailConnection(orgB))).toBe(beforeB);
    repo.db.close();
  });

  it("F02 — per-message invalid_grant escapes fetch dead-lettering and releases the counted slot", async () => {
    const repo = freshRepo({ name: "F02 tenant" });
    const org = repo.listOrganizations()[0].id;
    repo.setOrganizationInboundAddress(org, "f02-intake@example.test");
    transitionMailboxConnection(repo, org, "connect", grant("f02-intake@example.test", "f02-token"));
    const deps: ConnectionSyncDeps = {
      repo,
      ctx: testContext(repo),
      locks: new ConnectionLocks(),
      clientFactory: () => ({
        watchTarget: () => "sandbox inbox",
        listRecentMessageIds: async () => ["m-f02-revoked"],
        fetchEmail: async () => { throw new Error("invalid_grant: Token has been expired or revoked"); },
      }) as unknown as GmailClient,
    };

    const result = await syncOrganizationMailbox(deps, org);
    const connection = repo.getMailConnection(org)!;
    expect(result.error?.message).toMatch(/invalid_grant/);
    expect(connection.lifecycle_state).toBe("needs_reconnect");
    expect(connection.lifecycle_reason).toBe("invalid_grant_confirmed");
    expect(connection.last_sync_error).toMatch(/authorization is no longer valid/i);
    expect(getPlanUsage(repo.db, org).used.mailboxConnections).toBe(0);
    expect(count(repo, "SELECT COUNT(*) AS n FROM dead_letters WHERE organization_id=? AND message_id=?", org, "m-f02-revoked")).toBe(0);
    repo.db.close();
  });

  it("F04 — an undecryptable row records a tenant-local error while syncAll polls healthy tenants", async () => {
    const repo = freshRepo({ name: "F04 tenant A" });
    const orgA = repo.listOrganizations()[0].id;
    const orgB = repo.createOrganization({ name: "F04 tenant B" }).id;
    transitionMailboxConnection(repo, orgA, "connect", grant("f04-a@example.test", "a-token"));
    transitionMailboxConnection(repo, orgB, "connect", grant("f04-b@example.test", "b-token"));
    const bGeneration = repo.getMailConnection(orgB)!.generation;
    repo.recordMailSync(orgB, bGeneration, { at: "2026-12-16T01:00:00.000Z", error: "pre-existing B error" });
    repo.db.prepare("UPDATE organization_mail_connections SET refresh_token='v1.deadbeef.AA' WHERE organization_id=?").run(orgA);
    const clientFactories: number[] = [];
    const deps: ConnectionSyncDeps = {
      repo,
      ctx: { repo, adapters: {} } as PipelineContext,
      locks: new ConnectionLocks(),
      clientFactory: (_credentials, connection) => {
        clientFactories.push(connection.organization_id);
        return {
          watchTarget: () => "sandbox inbox",
          listRecentMessageIds: async () => [],
        } as unknown as GmailClient;
      },
    };

    const results = await syncAllMailboxes(deps, { concurrency: 2 });
    const aError = (repo.db.prepare("SELECT last_sync_error FROM organization_mail_connections WHERE organization_id=?").get(orgA) as { last_sync_error: string }).last_sync_error;

    expect(results.map((result) => result.organizationId)).toEqual([orgB]);
    expect(clientFactories).toEqual([orgB]);
    expect(aError).toMatch(/could not be decrypted/i);
    expect(getPlanUsage(repo.db, orgA).used.mailboxConnections).toBe(1);
    expect(inspectMailboxInvariants(repo.db, orgA).issues).toEqual([]);
    expect(repo.getMailConnection(orgB)?.last_sync_error).toBe("");
    expect(count(repo, "SELECT COUNT(*) AS n FROM audit_log WHERE event='mail_connection_decryption_failed'")).toBe(1);
    repo.db.close();
  });

  it("F05 — complete direct/env credentials stay unverified and uncounted without provider verification", () => {
    const repo = freshRepo({ name: "F05 direct save" });
    const org = repo.listOrganizations()[0].id;
    repo.saveMailConnection(org, {
      address: "f05-env@example.test", clientId: "env-client", clientSecret: "env-secret", refreshToken: "env-token",
    });
    const connection = repo.getMailConnection(org)!;

    expect(connection.lifecycle_state).toBe("needs_verification");
    expect(connection.granted_scopes).toBe("");
    expect(connection.verified_at).toBeNull();
    expect(connectionCredentials(connection)).toBeNull();
    expect(connectionIsConnected(connection)).toBe(false);
    expect(getPlanUsage(repo.db, org).used.mailboxConnections).toBe(0);
    expect(inspectMailboxInvariants(repo.db, org).countedUsage).toBe(0);
    expect(inspectMailboxInvariants(repo.db, org).issues).toEqual([]);
    repo.db.close();
  });

  it("F06 — the legacy migration recognizes the same environment client-secret fallback as polling", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "mailbox-f06-"));
    const file = path.join(directory, "legacy.sqlite");
    const previousGoogleSecret = process.env.GOOGLE_CLIENT_SECRET;
    const previousGmailSecret = process.env.GMAIL_OAUTH_CLIENT_SECRET;
    process.env.GOOGLE_CLIENT_SECRET = "";
    process.env.GMAIL_OAUTH_CLIENT_SECRET = " platform-client-secret ";
    let db: ReturnType<typeof openDb> | null = null;
    try {
      db = openDb(file);
      const repo = new Repo(db);
      seedDefaults(repo);
      const org = repo.createOrganization({ name: "F06 legacy env-secret tenant" }).id;
      repo.saveMailConnection(org, {
        address: "f06-legacy@example.test", clientId: "legacy-client", clientSecret: "",
        refreshToken: "legacy-refresh-token", lifecycleState: "connected",
      });
      expect(getPlanUsage(db, org).used.mailboxConnections).toBe(1);
      db.close();
      db = null;

      // Recreate the pre-lifecycle schema exactly as a v3 install would have it.
      const legacy = new Database(file);
      legacy.exec(`
        ALTER TABLE organization_mail_connections DROP COLUMN last_sync_attempt_at;
        ALTER TABLE organization_mail_connections DROP COLUMN last_sync_success_at;
        ALTER TABLE organization_mail_connections DROP COLUMN lifecycle_state;
        ALTER TABLE organization_mail_connections DROP COLUMN granted_scopes;
        ALTER TABLE organization_mail_connections DROP COLUMN verified_at;
        ALTER TABLE organization_mail_connections DROP COLUMN lifecycle_reason;
        UPDATE organization_mail_connections SET last_sync_at='2026-12-01T00:00:00.000Z', last_sync_error='';
      `);
      legacy.pragma("user_version = 3");
      legacy.close();

      db = openDb(file);
      const migrated = new Repo(db);
      const connection = migrated.getMailConnection(org)!;
      expect(connection.lifecycle_state).toBe("connected");
      expect(connection.lifecycle_reason).toBe("legacy_complete_connection");
      expect(connection.client_secret).toBe("");
      expect(connectionCredentials(connection)?.clientSecret).toBe("platform-client-secret");
      expect(getPlanUsage(db, org).used.mailboxConnections).toBe(1);
      expect(inspectMailboxInvariants(db, org).countedUsage).toBe(1);
      expect(inspectMailboxInvariants(db, org).issues).toEqual([]);
    } finally {
      db?.close();
      if (previousGoogleSecret === undefined) delete process.env.GOOGLE_CLIENT_SECRET;
      else process.env.GOOGLE_CLIENT_SECRET = previousGoogleSecret;
      if (previousGmailSecret === undefined) delete process.env.GMAIL_OAUTH_CLIENT_SECRET;
      else process.env.GMAIL_OAUTH_CLIENT_SECRET = previousGmailSecret;
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it("F07 — an abandoned claim survives restart until poll reconciliation, then reprocesses and completes", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "mailbox-f07-"));
    const file = path.join(directory, "restart.sqlite");
    let db: ReturnType<typeof openDb> | null = null;
    try {
      db = openDb(file);
      let repo = new Repo(db);
      seedDefaults(repo);
      const { organizationId: org } = configureTestOrganization(repo, { name: "F07 restart tenant" });
      const intake = "f07-intake@example.test";
      repo.setOrganizationInboundAddress(org, intake);
      transitionMailboxConnection(repo, org, "connect", grant(intake, "f07-token"));

      expect(repo.claimProcessed("m-f07-crash", "thread-f07-crash", org)).toBe(true);
      expect(repo.claimProcessed("m-f07-crash", "thread-f07-crash", org)).toBe(false);
      // Simulate a hard exit after the durable claim, before the pipeline finishes.
      db.prepare("UPDATE processed_emails SET claimed_at=datetime('now','-3601 seconds') WHERE organization_id=? AND email_id=?")
        .run(org, "m-f07-crash");
      db.close();
      db = null;

      db = openDb(file);
      repo = new Repo(db);
      expect(repo.isProcessed("m-f07-crash", org)).toBe(true);
      const client = {
        watchTarget: () => "sandbox inbox",
        listRecentMessageIds: async () => ["m-f07-crash"],
        fetchEmail: async (id: string) => incomingEmail(id, intake),
      } as unknown as GmailClient;
      const result = await syncOrganizationMailbox({
        repo,
        ctx: testContext(repo),
        locks: new ConnectionLocks(),
        clientFactory: () => client,
      }, org);

      const processed = repo.db.prepare("SELECT claimed_at,completed_at FROM processed_emails WHERE organization_id=? AND email_id=?")
        .get(org, "m-f07-crash") as { claimed_at: string | null; completed_at: string | null } | undefined;
      expect(result.error).toBeNull();
      expect(result.processed).toBe(1);
      expect(processed?.claimed_at).toBeTruthy();
      expect(processed?.completed_at).toBeTruthy();
      expect(repo.claimProcessed("m-f07-crash", "thread-f07-crash", org)).toBe(false);
      expect(count(repo, "SELECT COUNT(*) AS n FROM audit_log WHERE event='processed_email_stale_claim_released'")).toBe(1);
    } finally {
      db?.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});
