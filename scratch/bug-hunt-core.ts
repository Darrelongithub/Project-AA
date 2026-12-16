/**
 * READ-ONLY mailbox lifecycle bug hunt: local synthetic reproductions only.
 * No live Gmail/OAuth calls. All databases are in-memory or scratch SQLite files.
 */
process.env.SECRETS_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
process.env.BILLING_ENFORCEMENT = "observe";

import * as fs from "node:fs";
import Database from "better-sqlite3";
import { openDb } from "../src/db/db";
import { Repo, type MailConnection } from "../src/db/repo";
import { seedDefaults } from "../src/db/seed";
import { getPlanUsage } from "../src/billing/usage";
import { inspectMailboxInvariants } from "../src/ops/mailboxInvariant";
import {
  ConnectionLocks,
  backfillOrganizationMailbox,
  connectionCredentials,
  connectionIsConnected,
  syncAllMailboxes,
  syncOrganizationMailbox,
  transitionMailboxConnection,
  type ConnectionSyncDeps,
} from "../src/ingestion/connections";
import { resolveLookbackDays } from "../src/ingestion/sync";
import type { GmailClient } from "../src/ingestion/gmailClient";
import type { PipelineContext } from "../src/pipeline/adapters";
import { MockSender, MockVisionAdapter } from "../src/pipeline/adapters";
import { makeHeuristicWatcher } from "../src/watcher";
import type { IncomingEmail } from "../src/types";
import { freshRepo } from "../test/helpers";

const scopes = "https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send";
const grant = (address: string, token = `token-${address}`) => ({
  actor: "scratch-admin", address, clientId: "client-id", clientSecret: "client-secret", refreshToken: token,
  grantedScopes: scopes, verifiedAt: "2026-12-16T00:00:00.000Z",
});
const emit = (label: string, value: unknown): void => console.log(label, JSON.stringify(value));
const one = <T>(db: Database.Database, sql: string, ...args: unknown[]): T => db.prepare(sql).get(...args) as T;
const n = (db: Database.Database, sql: string, ...args: unknown[]): number => Number((one<{ n: number }>(db, sql, ...args).n) ?? 0);

function state(repo: Repo, org: number): Record<string, unknown> {
  const c = repo.getMailConnection(org);
  const report = inspectMailboxInvariants(repo.db, org);
  return {
    lifecycle: c?.lifecycle_state ?? null,
    reason: c?.lifecycle_reason ?? null,
    disabled: c?.disabled ?? null,
    generation: c?.generation ?? null,
    address: c?.address ?? null,
    scopes: c?.granted_scopes ?? null,
    verifiedAt: c?.verified_at ?? null,
    lastError: c?.last_sync_error ?? null,
    backfillThroughDays: c?.backfill_through_days ?? null,
    countedUsage: getPlanUsage(repo.db, org).used.mailboxConnections,
    invariantCount: report.countedUsage,
    invariantIssues: report.issues.map(i => i.code),
    activeAssignments: report.activeAssignments,
  };
}

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}
const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

function email(id: string): IncomingEmail {
  return {
    id, threadId: `thread-${id}`, from: "sender@example.test", subject: `Synthetic ${id}`,
    body: "Please open a case for this synthetic message.", receivedAt: "2026-12-16T00:00:00.000Z",
    attachments: [], to: "intake@example.test",
  };
}
function pipelineCtx(repo: Repo): PipelineContext {
  return { repo, adapters: { vision: new MockVisionAdapter(), watcher: makeHeuristicWatcher(), sender: new MockSender() } };
}
function fakeClient(opts: {
  ids?: string[] | ((days: number) => string[]);
  list?: (days: number) => Promise<string[]>;
  fetch?: (id: string) => Promise<IncomingEmail>;
  lookbacks?: number[];
} = {}): GmailClient {
  return {
    watchTarget: () => "sandbox inbox",
    listRecentMessageIds: async (days: number) => {
      opts.lookbacks?.push(days);
      if (opts.list) return opts.list(days);
      if (typeof opts.ids === "function") return opts.ids(days);
      return opts.ids ?? [];
    },
    fetchEmail: async (id: string) => opts.fetch ? opts.fetch(id) : email(id),
  } as unknown as GmailClient;
}

async function countingSequence(): Promise<void> {
  const repo = freshRepo({ name: "Counting sequence" });
  const org = repo.listOrganizations()[0].id;
  const steps: Array<[string, () => void, 0 | 1]> = [
    ["connect", () => { transitionMailboxConnection(repo, org, "connect", grant("first@example.test")); }, 1],
    ["reconnect same address", () => { transitionMailboxConnection(repo, org, "reconnect", grant("first@example.test", "token-2")); }, 1],
    ["replace address", () => { transitionMailboxConnection(repo, org, "replace_address", grant("replacement@example.test", "token-3")); }, 1],
    ["pause", () => { transitionMailboxConnection(repo, org, "pause", { actor: "scratch-admin" }); }, 1],
    ["resume", () => { transitionMailboxConnection(repo, org, "resume", { actor: "scratch-admin" }); }, 1],
    ["transient outage recorded", () => { repo.recordMailSync(org, repo.getMailConnection(org)!.generation, { at: "2026-12-16T01:00:00.000Z", error: "temporary outage" }); }, 1],
    ["organization suspended", () => { repo.setOrganizationSuspended(org, "maintenance"); }, 1],
    ["organization resumed", () => { repo.setOrganizationSuspended(org, null); }, 1],
    ["revoked before observation", () => { repo.recordMailSync(org, repo.getMailConnection(org)!.generation, { at: "2026-12-16T01:01:00.000Z", error: "legacy invalid_grant text" }); }, 1],
    ["invalid_grant confirmed", () => { transitionMailboxConnection(repo, org, "revoke_confirmed", { actor: "system", reason: "invalid_grant" }); }, 0],
    ["reconnect after needs_reconnect", () => { transitionMailboxConnection(repo, org, "reconnect", grant("replacement@example.test", "token-4")); }, 1],
    ["disconnect", () => { transitionMailboxConnection(repo, org, "disconnect", { actor: "scratch-admin" }); }, 0],
    ["manual incomplete", () => { transitionMailboxConnection(repo, org, "manual_save", { actor: "scratch-admin", address: "manual@example.test", clientId: "client-id", clientSecret: "client-secret" }); }, 0],
  ];
  const rows: Array<Record<string, unknown>> = [];
  for (const [label, action, expected] of steps) {
    action();
    const s = state(repo, org);
    rows.push({ step: label, expected, counted: s.countedUsage, invariant: s.invariantCount, issues: s.invariantIssues, lifecycle: s.lifecycle, disabled: s.disabled });
    if (s.countedUsage !== expected || s.invariantCount !== expected || (s.invariantIssues as string[]).length) {
      rows[rows.length - 1].MISMATCH = true;
    }
  }
  emit("COUNTING_SEQUENCE", rows);
  repo.db.close();
}

async function directSaveAndEnvAdoption(): Promise<void> {
  const repo = freshRepo({ name: "Direct save" });
  const org = repo.listOrganizations()[0].id;
  // This is the exact call shape of src/cli/serve.ts:59 and src/cli/ingest.ts:47.
  repo.saveMailConnection(org, {
    address: "env-adopted@example.test", clientId: "env-client", clientSecret: "env-secret", refreshToken: "env-token",
  });
  const direct = state(repo, org);
  emit("DIRECT_SAVE_UNVERIFIED", {
    ...direct,
    connectionIsConnected: connectionIsConnected(repo.getMailConnection(org), {}),
    credentialsPresent: Boolean(connectionCredentials(repo.getMailConnection(org), {})),
  });
  repo.db.close();

  const manual = freshRepo({ name: "Manual save" });
  const manualOrg = manual.listOrganizations()[0].id;
  transitionMailboxConnection(manual, manualOrg, "manual_save", {
    actor: "scratch-admin", address: "env-adopted@example.test", clientId: "env-client", clientSecret: "env-secret", refreshToken: "env-token",
  });
  const manualState = state(manual, manualOrg);
  emit("MANUAL_SAVE_SAME_CREDENTIALS", {
    lifecycle: manualState.lifecycle, counted: manualState.countedUsage, invariant: manualState.invariantCount,
  });
  manual.db.close();
}

async function migrationEnvSecret(): Promise<void> {
  const file = "scratch/migration-env-secret.sqlite";
  for (const p of [file, `${file}-wal`, `${file}-shm`]) if (fs.existsSync(p)) fs.rmSync(p);
  const previous = process.env.GOOGLE_CLIENT_SECRET;
  process.env.GOOGLE_CLIENT_SECRET = "platform-client-secret";
  let db = openDb(file);
  const repo = new Repo(db);
  seedDefaults(repo);
  const org = repo.createOrganization({ name: "Legacy env-secret tenant" }).id;
  repo.saveMailConnection(org, {
    address: "legacy@example.test", clientId: "legacy-client-id", clientSecret: undefined,
    refreshToken: "legacy-refresh-token", lifecycleState: "connected",
  });
  const before = getPlanUsage(db, org).used.mailboxConnections;
  db.close();

  // Real pre-lifecycle schema: no lifecycle/scope/attempt columns, but it DOES
  // have last_sync_error_at (introduced with per-tenant mail connections).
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
  const after = new Repo(db);
  const s = state(after, org);
  emit("MIGRATION_ENV_SECRET", {
    before, afterCounted: s.countedUsage, lifecycle: s.lifecycle, reason: s.reason,
    invariant: s.invariantCount, issues: s.invariantIssues, assignments: s.activeAssignments,
    connectionIsConnected: connectionIsConnected(after.getMailConnection(org), {}),
  });
  db.close();
  if (previous === undefined) delete process.env.GOOGLE_CLIENT_SECRET; else process.env.GOOGLE_CLIENT_SECRET = previous;
}

async function unverifiedOwnershipReplace(): Promise<void> {
  const repo = freshRepo({ name: "Ownership A" });
  const a = repo.listOrganizations()[0].id;
  const b = repo.createOrganization({ name: "Ownership B" }).id;
  const oldAddress = "manual-a@example.test";
  const oldToken = "manual-token-a";
  transitionMailboxConnection(repo, a, "manual_save", { actor: "admin-a", address: oldAddress, clientId: "client", clientSecret: "secret", refreshToken: oldToken });
  const claimsAfterFirst = n(repo.db, "SELECT COUNT(*) AS n FROM organization_mail_connection_claims");
  transitionMailboxConnection(repo, a, "manual_save", { actor: "admin-a", address: "manual-a2@example.test", clientId: "client", clientSecret: "secret", refreshToken: "manual-token-a2" });
  const claimsAfterReplace = n(repo.db, "SELECT COUNT(*) AS n FROM organization_mail_connection_claims");
  let rejected = false;
  let error = "";
  try {
    transitionMailboxConnection(repo, b, "manual_save", { actor: "admin-b", address: oldAddress, clientId: "client", clientSecret: "secret", refreshToken: oldToken });
  } catch (e) { rejected = true; error = (e as Error).message; }
  const adopted = repo.getMailConnection(b);
  emit("UNVERIFIED_REPLACE_ADOPTION", {
    claimsAfterFirst, claimsAfterReplace, rejected, error,
    bAddress: adopted?.address ?? null, bTokenPresent: Boolean(adopted?.refresh_token), bLifecycle: adopted?.lifecycle_state ?? null,
    aAddress: repo.getMailConnection(a)?.address ?? null,
  });
  repo.db.close();

  const disconnectRepo = freshRepo({ name: "Ownership disconnect A" });
  const da = disconnectRepo.listOrganizations()[0].id;
  const db = disconnectRepo.createOrganization({ name: "Ownership disconnect B" }).id;
  transitionMailboxConnection(disconnectRepo, da, "manual_save", { actor: "admin-a", address: oldAddress, clientId: "client", clientSecret: "secret", refreshToken: oldToken });
  transitionMailboxConnection(disconnectRepo, da, "disconnect", { actor: "admin-a" });
  let disconnectRejected = false;
  try {
    transitionMailboxConnection(disconnectRepo, db, "manual_save", { actor: "admin-b", address: "other@example.test", clientId: "client", clientSecret: "secret", refreshToken: oldToken });
  } catch { disconnectRejected = true; }
  emit("DISCONNECT_CLAIM_CONTROL", { disconnectRejected, bRow: Boolean(disconnectRepo.getMailConnection(db)) });
  disconnectRepo.db.close();
}

async function stalePollGeneration(): Promise<void> {
  const repo = freshRepo({ name: "Stale poll A" });
  const a = repo.listOrganizations()[0].id;
  const b = repo.createOrganization({ name: "Stale poll B" }).id;
  transitionMailboxConnection(repo, a, "connect", grant("a@example.test", "old-token"));
  transitionMailboxConnection(repo, b, "connect", grant("b@example.test", "b-token"));
  const beforeB = JSON.stringify(repo.getMailConnection(b));
  const started = deferred();
  const release = deferred();
  const oldGeneration = repo.getMailConnection(a)!.generation;
  const deps: ConnectionSyncDeps = {
    repo, ctx: { repo, adapters: {} } as PipelineContext,
    locks: new ConnectionLocks(),
    clientFactory: () => fakeClient({
      list: async () => { started.resolve(); await release.promise; throw new Error("invalid_grant"); },
    }),
  };
  const poll = syncOrganizationMailbox(deps, a);
  await started.promise;
  transitionMailboxConnection(repo, a, "reconnect", grant("a@example.test", "new-token"));
  const afterReconnect = state(repo, a);
  release.resolve();
  const result = await poll;
  const after = state(repo, a);
  emit("STALE_POLL_INVALIDATES_NEW_GRANT", {
    oldGeneration, newGenerationAfterReconnect: afterReconnect.generation,
    afterReconnect: { lifecycle: afterReconnect.lifecycle, counted: afterReconnect.countedUsage, token: repo.getMailConnection(a)?.refresh_token === "new-token" ? "new-token" : "changed" },
    pollError: result.error?.message ?? null,
    after: { lifecycle: after.lifecycle, reason: after.reason, disabled: after.disabled, counted: after.countedUsage, invariant: after.invariantCount, issues: after.invariantIssues, lastError: after.lastError, generation: after.generation },
    bUntouched: JSON.stringify(repo.getMailConnection(b)) === beforeB,
  });
  repo.db.close();
}

async function perMessageInvalidGrant(): Promise<void> {
  const repo = freshRepo({ name: "Per-message invalid_grant" });
  const org = repo.listOrganizations()[0].id;
  repo.setOrganizationInboundAddress(org, "intake@example.test");
  transitionMailboxConnection(repo, org, "connect", grant("intake@example.test"));
  const deps: ConnectionSyncDeps = {
    repo, ctx: pipelineCtx(repo), locks: new ConnectionLocks(),
    clientFactory: () => fakeClient({
      ids: ["m-revoked"],
      fetch: async () => { throw new Error("invalid_grant: Token has been expired or revoked"); },
    }),
  };
  const rows = [];
  for (let i = 1; i <= 5; i++) {
    const result = await syncOrganizationMailbox(deps, org);
    rows.push({
      pass: i, pollError: result.error?.message ?? null, processed: result.processed,
      lifecycle: repo.getMailConnection(org)?.lifecycle_state,
      counted: getPlanUsage(repo.db, org).used.mailboxConnections,
      lastError: repo.getMailConnection(org)?.last_sync_error,
      deadLetters: n(repo.db, "SELECT COUNT(*) AS n FROM dead_letters WHERE organization_id=?", org),
    });
  }
  emit("PER_MESSAGE_INVALID_GRANT", rows);
  repo.db.close();
}

async function duplicateAndConcurrency(): Promise<void> {
  const repo = freshRepo({ name: "Duplicate replay" });
  const org = repo.listOrganizations()[0].id;
  repo.setOrganizationInboundAddress(org, "intake@example.test");
  transitionMailboxConnection(repo, org, "connect", grant("intake@example.test"));
  let listCalls = 0;
  const client = fakeClient({
    ids: () => { listCalls++; return listCalls === 1 ? ["m-duplicate", "m-duplicate"] : ["m-duplicate"]; },
  });
  const deps: ConnectionSyncDeps = { repo, ctx: pipelineCtx(repo), locks: new ConnectionLocks(), clientFactory: () => client };
  const first = await syncOrganizationMailbox(deps, org);
  const afterFirst = {
    processed: first.processed,
    applicants: n(repo.db, "SELECT COUNT(*) AS n FROM applicants WHERE organization_id=?", org),
    processedRows: n(repo.db, "SELECT COUNT(*) AS n FROM processed_emails WHERE organization_id=?", org),
  };
  const second = await syncOrganizationMailbox(deps, org);
  const afterSecond = {
    processed: second.processed,
    applicants: n(repo.db, "SELECT COUNT(*) AS n FROM applicants WHERE organization_id=?", org),
    processedRows: n(repo.db, "SELECT COUNT(*) AS n FROM processed_emails WHERE organization_id=?", org),
  };
  emit("DUPLICATE_REPLAY", { afterFirst, afterSecond });
  repo.db.close();

  const concurrentRepo = freshRepo({ name: "Concurrent polls" });
  const cOrg = concurrentRepo.listOrganizations()[0].id;
  concurrentRepo.setOrganizationInboundAddress(cOrg, "intake@example.test");
  transitionMailboxConnection(concurrentRepo, cOrg, "connect", grant("intake@example.test"));
  const delayed = fakeClient({
    ids: ["m-concurrent"],
    fetch: async id => { await sleep(25); return email(id); },
  });
  const sharedLocks = new ConnectionLocks();
  const d1: ConnectionSyncDeps = { repo: concurrentRepo, ctx: pipelineCtx(concurrentRepo), locks: sharedLocks, clientFactory: () => delayed };
  const d2: ConnectionSyncDeps = { repo: concurrentRepo, ctx: pipelineCtx(concurrentRepo), locks: sharedLocks, clientFactory: () => delayed };
  const sameLock = await Promise.all([syncOrganizationMailbox(d1, cOrg), syncOrganizationMailbox(d2, cOrg)]);
  emit("CONCURRENT_SAME_ORG_SHARED_LOCK", {
    ran: sameLock.map(r => r.ran), processed: sameLock.map(r => r.processed),
    applicants: n(concurrentRepo.db, "SELECT COUNT(*) AS n FROM applicants WHERE organization_id=?", cOrg),
  });
  concurrentRepo.db.close();

  const crossProcessRepo = freshRepo({ name: "Concurrent polls independent locks" });
  const xOrg = crossProcessRepo.listOrganizations()[0].id;
  crossProcessRepo.setOrganizationInboundAddress(xOrg, "intake@example.test");
  transitionMailboxConnection(crossProcessRepo, xOrg, "connect", grant("intake@example.test"));
  const delayed2 = fakeClient({ ids: ["m-race"], fetch: async id => { await sleep(25); return email(id); } });
  const e1: ConnectionSyncDeps = { repo: crossProcessRepo, ctx: pipelineCtx(crossProcessRepo), locks: new ConnectionLocks(), clientFactory: () => delayed2 };
  const e2: ConnectionSyncDeps = { repo: crossProcessRepo, ctx: pipelineCtx(crossProcessRepo), locks: new ConnectionLocks(), clientFactory: () => delayed2 };
  const independent = await Promise.all([syncOrganizationMailbox(e1, xOrg), syncOrganizationMailbox(e2, xOrg)]);
  emit("CONCURRENT_SAME_ORG_INDEPENDENT_LOCKS", {
    ran: independent.map(r => r.ran), processed: independent.map(r => r.processed),
    applicants: n(crossProcessRepo.db, "SELECT COUNT(*) AS n FROM applicants WHERE organization_id=?", xOrg),
    processedRows: n(crossProcessRepo.db, "SELECT COUNT(*) AS n FROM processed_emails WHERE organization_id=?", xOrg),
  });
  crossProcessRepo.db.close();
}

async function crossTenantErrors(): Promise<void> {
  const repo = freshRepo({ name: "Cross-tenant errors A" });
  const a = repo.listOrganizations()[0].id;
  const b = repo.createOrganization({ name: "Cross-tenant errors B" }).id;
  transitionMailboxConnection(repo, a, "connect", grant("a@example.test"));
  transitionMailboxConnection(repo, b, "connect", grant("b@example.test"));
  repo.recordMailSync(b, repo.getMailConnection(b)!.generation, { at: "2026-12-16T01:00:00.000Z", error: "pre-existing B error" });
  const beforeB = JSON.stringify(repo.getMailConnection(b));
  const deps: ConnectionSyncDeps = {
    repo, ctx: { repo, adapters: {} } as PipelineContext, locks: new ConnectionLocks(),
    clientFactory: (_creds, conn) => fakeClient({
      list: async () => { if (conn.organization_id === a) throw new Error("transient A outage"); return []; },
    }),
  };
  const onlyA = await syncOrganizationMailbox(deps, a);
  emit("CROSS_TENANT_SINGLE_FAILURE", {
    aError: repo.getMailConnection(a)?.last_sync_error,
    bUnchanged: JSON.stringify(repo.getMailConnection(b)) === beforeB,
    bError: repo.getMailConnection(b)?.last_sync_error,
    aCount: getPlanUsage(repo.db, a).used.mailboxConnections,
    bCount: getPlanUsage(repo.db, b).used.mailboxConnections,
    onlyAError: onlyA.error?.message ?? null,
  });

  const all = await syncAllMailboxes(deps, { concurrency: 2 });
  emit("CROSS_TENANT_SYNC_ALL", {
    results: all.map(r => ({ org: r.organizationId, ran: r.ran, error: r.error?.message ?? null, processed: r.processed })),
    aError: repo.getMailConnection(a)?.last_sync_error,
    bError: repo.getMailConnection(b)?.last_sync_error,
    aIssues: inspectMailboxInvariants(repo.db, a).issues.map(i => i.code),
    bIssues: inspectMailboxInvariants(repo.db, b).issues.map(i => i.code),
  });
  repo.db.close();
}

async function backfillBookkeeping(): Promise<void> {
  const repo = freshRepo({ name: "Backfill bookkeeping" });
  const org = repo.listOrganizations()[0].id;
  transitionMailboxConnection(repo, org, "connect", grant("intake@example.test"));
  const lookbacks: number[] = [];
  const deps: ConnectionSyncDeps = {
    repo, ctx: { repo, adapters: {} } as PipelineContext, locks: new ConnectionLocks(),
    clientFactory: () => fakeClient({ ids: [], lookbacks }),
  };
  const calls: Array<{ days: number; ran: boolean; error: string | null; backfillThroughDays: number }> = [];
  for (const days of [90, 90, 30]) {
    const r = await backfillOrganizationMailbox(deps, org, days);
    calls.push({ days, ran: r.ran, error: r.error?.message ?? null, backfillThroughDays: repo.getMailConnection(org)!.backfill_through_days });
  }
  emit("BACKFILL_REPEAT_BOOKKEEPING", { lookbacks, calls });
  repo.db.close();

  const staleRepo = freshRepo({ name: "Stale backfill" });
  const sOrg = staleRepo.listOrganizations()[0].id;
  transitionMailboxConnection(staleRepo, sOrg, "connect", grant("intake@example.test", "old-token"));
  const started = deferred();
  const release = deferred();
  const oldGen = staleRepo.getMailConnection(sOrg)!.generation;
  const staleDeps: ConnectionSyncDeps = {
    repo: staleRepo, ctx: { repo: staleRepo, adapters: {} } as PipelineContext, locks: new ConnectionLocks(),
    clientFactory: () => fakeClient({ list: async () => { started.resolve(); await release.promise; return []; } }),
  };
  const running = backfillOrganizationMailbox(staleDeps, sOrg, 365);
  await started.promise;
  transitionMailboxConnection(staleRepo, sOrg, "reconnect", grant("intake@example.test", "new-token"));
  const newGen = staleRepo.getMailConnection(sOrg)!.generation;
  release.resolve();
  const result = await running;
  emit("STALE_BACKFILL_BOOKKEEPING", {
    oldGen, newGen, resultError: result.error?.message ?? null,
    token: staleRepo.getMailConnection(sOrg)?.refresh_token === "new-token" ? "new-token" : "changed",
    backfillThroughDays: staleRepo.getMailConnection(sOrg)!.backfill_through_days,
    generationAfter: staleRepo.getMailConnection(sOrg)!.generation,
  });
  staleRepo.db.close();
}



async function sameMessageTwoTenants(): Promise<void> {
  const repo = freshRepo({ name: "Shared message A" });
  const a = repo.listOrganizations()[0].id;
  const b = repo.createOrganization({ name: "Shared message B" }).id;
  transitionMailboxConnection(repo, a, "connect", grant("a@example.test", "a-token"));
  transitionMailboxConnection(repo, b, "connect", grant("b@example.test", "b-token"));
  const shared = fakeClient({
    ids: ["m-shared"],
    fetch: async id => ({ ...email(id), to: "unmatched@example.test" }),
  });
  const deps: ConnectionSyncDeps = { repo, ctx: pipelineCtx(repo), locks: new ConnectionLocks(), clientFactory: () => shared };
  const ra = await syncOrganizationMailbox(deps, a);
  const rb = await syncOrganizationMailbox(deps, b);
  emit("SAME_MESSAGE_TWO_TENANTS", {
    processed: [ra.processed, rb.processed],
    processedRowsByOrg: [a, b].map(org => n(repo.db, "SELECT COUNT(*) AS n FROM processed_emails WHERE organization_id=? AND email_id='m-shared'", org)),
  });
  repo.db.close();
}

async function corruptedCredentialBlocksAllPolls(): Promise<void> {
  const repo = freshRepo({ name: "Corrupted credential A" });
  const a = repo.listOrganizations()[0].id;
  const b = repo.createOrganization({ name: "Corrupted credential B" }).id;
  transitionMailboxConnection(repo, a, "connect", grant("a@example.test", "a-token"));
  transitionMailboxConnection(repo, b, "connect", grant("b@example.test", "b-token"));
  repo.recordMailSync(b, repo.getMailConnection(b)!.generation, { at: "2026-12-16T01:00:00.000Z", error: "pre-existing B error" });
  const beforeB = JSON.stringify(repo.getMailConnection(b));
  repo.db.prepare("UPDATE organization_mail_connections SET refresh_token='v1.deadbeef.AA' WHERE organization_id=?").run(a);
  const deps: ConnectionSyncDeps = {
    repo, ctx: { repo, adapters: {} } as PipelineContext, locks: new ConnectionLocks(),
    clientFactory: (_creds, conn) => fakeClient({ ids: [], lookbacks: conn.organization_id === b ? [] : [] }),
  };
  let syncAllError: string | null = null;
  let results: unknown = null;
  try { results = await syncAllMailboxes(deps, { concurrency: 2 }); }
  catch (e) { syncAllError = (e as Error).message; }
  const bUnchanged = JSON.stringify(repo.getMailConnection(b)) === beforeB;
  let isolatedB: Record<string, unknown> | null = null;
  try {
    const r = await syncOrganizationMailbox(deps, b);
    isolatedB = { ran: r.ran, error: r.error?.message ?? null, lastError: repo.getMailConnection(b)?.last_sync_error ?? null };
  } catch (e) { isolatedB = { threw: (e as Error).message }; }
  emit("ONE_CORRUPTED_CREDENTIAL_BLOCKS_ALL_POLLS", {
    syncAllError, results, bUnchangedBeforeIsolatedPoll: bUnchanged,
    bErrorBeforeIsolatedPoll: (JSON.parse(beforeB) as MailConnection).last_sync_error,
    isolatedB,
  });
  repo.db.close();
}

async function lookbackEdges(): Promise<void> {
  const reader = {
    getSetting: () => "",
    getOrganizationSetting: (_org: number, _key: string, fallback: string) => fallback,
  };
  const values: Record<string, string> = { zero: "0", negative: "-10", huge: "99999", nan: "abc", exp: "1e3", fraction: "0.4", whitespace: "   " };
  const resolved: Record<string, number> = {};
  for (const [key, value] of Object.entries(values)) {
    resolved[key] = resolveLookbackDays({
      ...reader,
      getOrganizationSetting: () => value,
    }, 1, undefined);
  }
  const repo = freshRepo({ name: "Lookback direct option" });
  const org = repo.listOrganizations()[0].id;
  transitionMailboxConnection(repo, org, "connect", grant("intake@example.test"));
  const direct: number[] = [];
  const deps: ConnectionSyncDeps = {
    repo, ctx: { repo, adapters: {} } as PipelineContext, locks: new ConnectionLocks(),
    clientFactory: () => fakeClient({ ids: [], lookbacks: direct }),
  };
  for (const days of [0, -1, 9999, Number.NaN]) await syncOrganizationMailbox(deps, org, { lookbackDays: days });
  emit("LOOKBACK_EDGES", { resolved, directOptionsPassedUnvalidated: direct });
  repo.db.close();
}

async function main(): Promise<void> {
  const checks: Array<[string, () => Promise<void>]> = [
    ["countingSequence", countingSequence],
    ["directSaveAndEnvAdoption", directSaveAndEnvAdoption],
    ["migrationEnvSecret", migrationEnvSecret],
    ["unverifiedOwnershipReplace", unverifiedOwnershipReplace],
    ["stalePollGeneration", stalePollGeneration],
    ["perMessageInvalidGrant", perMessageInvalidGrant],
    ["duplicateAndConcurrency", duplicateAndConcurrency],
    ["crossTenantErrors", crossTenantErrors],
    ["backfillBookkeeping", backfillBookkeeping],
    ["sameMessageTwoTenants", sameMessageTwoTenants],
    ["corruptedCredentialBlocksAllPolls", corruptedCredentialBlocksAllPolls],
    ["lookbackEdges", lookbackEdges],
  ];
  for (const [name, fn] of checks) {
    try { await fn(); }
    catch (error) { emit(`${name.toUpperCase()}_ERROR`, { message: (error as Error).message, stack: (error as Error).stack?.split("\n").slice(0, 4) }); }
  }
}
void main();
