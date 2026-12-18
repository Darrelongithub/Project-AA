import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDb } from "../src/db/db";
import { Repo } from "../src/db/repo";
import { configureTestOrganization, freshRepo } from "./helpers";
import { seedDefaults, seedStarterTemplates } from "../src/db/seed";
import { syncOrganizationMailbox } from "../src/ingestion/connections";
import type { GmailClient } from "../src/ingestion/gmailClient";
import type { IncomingEmail } from "../src/types";
import { MockSender, MockVisionAdapter, type PipelineContext } from "../src/pipeline/adapters";
import { makeHeuristicWatcher } from "../src/watcher";
import { BillingRepository } from "../src/db/billing";
import { processingUsage } from "../src/billing/processing";
import { sha256 } from "../src/billing/credit-terms";

function testContext(repo: Repo): PipelineContext {
  return {
    repo,
    adapters: {
      sender: new MockSender(true),
      vision: new MockVisionAdapter(),
      watcher: makeHeuristicWatcher(),
    },
  };
}

describe("Owner decisions D2 — data retention sweeps", () => {
  let repo: Repo;
  let orgId: number;

  beforeEach(() => {
    repo = freshRepo();
    orgId = configureTestOrganization(repo, { name: "Retention Test Org" }).organizationId;
    seedStarterTemplates(repo, orgId);
  });

  afterEach(() => { vi.unstubAllEnvs(); });

  describe("1. Audit logs purge (12 months / 365 days)", () => {
    it("purges audit_log rows older than 12 months, keeps boundary and recent, preserves unparseable dates, and leaves billing_audit_events untouched", () => {
      const now = new Date("2026-12-17T00:00:00.000Z");
      const cutoff = new Date(now.getTime() - 365 * 24 * 3600_000).toISOString(); // 2025-12-17T00:00:00.000Z

      const rawDb = (repo as unknown as { db: import("better-sqlite3").Database }).db;
      rawDb.prepare("DELETE FROM audit_log").run();

      // Insert audit_log rows:
      // 1. Boundary: exactly at cutoff (365d ago) -> retained
      rawDb.prepare("INSERT INTO audit_log (actor, event, detail, at) VALUES ('system', 'boundary', 'at limit', ?)")
        .run("2025-12-17 00:00:00");
      // 2. Past limit: 366 days ago -> purged
      rawDb.prepare("INSERT INTO audit_log (actor, event, detail, at) VALUES ('system', 'old', 'past limit', ?)")
        .run("2025-12-16 23:59:59");
      // 3. Recent: 30 days ago -> retained
      rawDb.prepare("INSERT INTO audit_log (actor, event, detail, at) VALUES ('system', 'recent', 'recent event', ?)")
        .run("2026-11-17 00:00:00");
      // 4. Unparseable date -> retained
      rawDb.prepare("INSERT INTO audit_log (actor, event, detail, at) VALUES ('system', 'corrupt_date', 'unparseable', ?)")
        .run("not-a-valid-date");

      // Insert billing_audit_events (must NEVER be touched by this sweep)
      rawDb.prepare(`INSERT INTO billing_audit_events (organization_id, actor, event, detail, at)
        VALUES (?, 'system', 'billing_invoice_created', 'invoice #123', ?)`).run(orgId, "2024-01-01 00:00:00");

      // Dry run first
      const dryPurged = repo.purgeDueAuditLogs(cutoff, 0, true);
      expect(dryPurged).toBe(1);

      // Verify all rows still exist after dry-run
      const allEventsDry = (rawDb.prepare("SELECT event FROM audit_log ORDER BY id").all() as Array<{ event: string }>).map((r) => r.event);
      expect(allEventsDry).toEqual(["boundary", "old", "recent", "corrupt_date"]);

      // Real purge
      const purged = repo.purgeDueAuditLogs(cutoff, 0, false);
      expect(purged).toBe(1);

      const remainingAudit = (rawDb.prepare("SELECT event FROM audit_log ORDER BY id").all() as Array<{ event: string }>).map((r) => r.event);
      expect(remainingAudit).toEqual(["boundary", "recent", "corrupt_date"]);

      // Verify billing_audit_events is intact
      const billingEvents = rawDb.prepare("SELECT event FROM billing_audit_events").all() as Array<{ event: string }>;
      expect(billingEvents).toHaveLength(1);
      expect(billingEvents[0].event).toBe("billing_invoice_created");
    });

    it("respects demo realm exclusion for audit_log rows", () => {
      const now = new Date("2026-12-17T00:00:00.000Z");
      const cutoff = new Date(now.getTime() - 365 * 24 * 3600_000).toISOString();
      const rawDb = (repo as unknown as { db: import("better-sqlite3").Database }).db;
      rawDb.prepare("DELETE FROM audit_log").run();

      // Create live and demo applicants
      const liveApp = repo.getOrCreateApplicant("live@example.test", "t-live");
      const demoApp = repo.getOrCreateApplicant("demo@example.test", "t-demo");
      rawDb.prepare("UPDATE applicants SET demo = 0 WHERE id = ?").run(liveApp.id);
      rawDb.prepare("UPDATE applicants SET demo = 1 WHERE id = ?").run(demoApp.id);

      const oldDate = "2024-01-01 00:00:00";
      rawDb.prepare("INSERT INTO audit_log (applicant_id, actor, event, detail, at) VALUES (?, 'system', 'live_case_event', '', ?)").run(liveApp.id, oldDate);
      rawDb.prepare("INSERT INTO audit_log (applicant_id, actor, event, detail, at) VALUES (?, 'system', 'demo_case_event', '', ?)").run(demoApp.id, oldDate);

      // Live-only purge (realm = 0)
      const purgedLiveOnly = repo.purgeDueAuditLogs(cutoff, 0, false);
      expect(purgedLiveOnly).toBe(1);

      const remainingEvents = (rawDb.prepare("SELECT event FROM audit_log").all() as Array<{ event: string }>).map((r) => r.event);
      expect(remainingEvents).toContain("demo_case_event");
      expect(remainingEvents).not.toContain("live_case_event");

      // All-realms purge (realm = undefined)
      const purgedAll = repo.purgeDueAuditLogs(cutoff, undefined, false);
      expect(purgedAll).toBe(1);

      const remainingEventsAfterAll = (rawDb.prepare("SELECT event FROM audit_log").all() as Array<{ event: string }>).map((r) => r.event);
      expect(remainingEventsAfterAll).not.toContain("demo_case_event");
    });
  });

  describe("2. Processed-mail ledger purge (>90 days disconnected)", () => {
    it("purges completed processed_emails only when mailbox disconnected >90d; keeps active, in-flight claims, and recent disconnects", () => {
      const now = new Date("2026-12-17T00:00:00.000Z");
      const cutoff = new Date(now.getTime() - 90 * 24 * 3600_000).toISOString(); // 2026-09-18T00:00:00.000Z

      const orgActive = orgId;
      const orgRecentDisconnect = repo.createOrganization({ name: "Recent Disconnect Org" }).id;
      const orgOldDisconnect = repo.createOrganization({ name: "Old Disconnect Org" }).id;

      const rawDb = (repo as unknown as { db: import("better-sqlite3").Database }).db;

      // 1. Active org: connection active=1
      rawDb.prepare(`INSERT INTO organization_mailbox_connections (organization_id, mailbox_address, active, connected_at, disconnected_at)
        VALUES (?, 'active@example.test', 1, '2026-01-01 00:00:00', NULL)`).run(orgActive);
      repo.claimProcessed("msg-active-1", "thread-1", orgActive);
      repo.completeProcessed("msg-active-1", orgActive);

      // 2. Recent disconnect: disconnected 10 days ago (2026-12-07)
      rawDb.prepare(`INSERT INTO organization_mailbox_connections (organization_id, mailbox_address, active, connected_at, disconnected_at)
        VALUES (?, 'recent@example.test', 0, '2026-01-01 00:00:00', '2026-12-07 00:00:00')`).run(orgRecentDisconnect);
      repo.claimProcessed("msg-recent-1", "thread-2", orgRecentDisconnect);
      repo.completeProcessed("msg-recent-1", orgRecentDisconnect);

      // 3. Old disconnect: disconnected 100 days ago (2026-09-08)
      rawDb.prepare(`INSERT INTO organization_mailbox_connections (organization_id, mailbox_address, active, connected_at, disconnected_at)
        VALUES (?, 'old@example.test', 0, '2026-01-01 00:00:00', '2026-09-08 00:00:00')`).run(orgOldDisconnect);
      // Completed row
      repo.claimProcessed("msg-old-completed", "thread-3", orgOldDisconnect);
      repo.completeProcessed("msg-old-completed", orgOldDisconnect);
      // In-flight claim (claimed_at set, completed_at is NULL) -> MUST NOT be purged
      repo.claimProcessed("msg-old-inflight", "thread-4", orgOldDisconnect);

      // Dry run
      const dryPurged = repo.purgeDueProcessedEmails(cutoff, true);
      expect(dryPurged).toBe(1);
      expect(repo.isProcessed("msg-old-completed", orgOldDisconnect)).toBe(true);

      // Real purge
      const purged = repo.purgeDueProcessedEmails(cutoff, false);
      expect(purged).toBe(1);

      // Active org kept
      expect(repo.isProcessed("msg-active-1", orgActive)).toBe(true);
      // Recent disconnect kept
      expect(repo.isProcessed("msg-recent-1", orgRecentDisconnect)).toBe(true);
      // Old disconnect: completed row purged
      expect(repo.isProcessed("msg-old-completed", orgOldDisconnect)).toBe(false);
      // Old disconnect: in-flight claim KEPT
      expect(repo.isProcessed("msg-old-inflight", orgOldDisconnect)).toBe(true);
    });

    it("does not purge processed_emails at exactly 90 days boundary or with unparseable disconnected_at", () => {
      const now = new Date("2026-12-17T00:00:00.000Z");
      const cutoff = new Date(now.getTime() - 90 * 24 * 3600_000).toISOString(); // 2026-09-18T00:00:00.000Z
      const rawDb = (repo as unknown as { db: import("better-sqlite3").Database }).db;

      const orgBoundary = repo.createOrganization({ name: "Boundary Disconnect" }).id;
      const orgCorrupt = repo.createOrganization({ name: "Corrupt Disconnect" }).id;

      // Exactly at limit (2026-09-18 00:00:00)
      rawDb.prepare(`INSERT INTO organization_mailbox_connections (organization_id, mailbox_address, active, connected_at, disconnected_at)
        VALUES (?, 'bound@example.test', 0, '2026-01-01 00:00:00', '2026-09-18 00:00:00')`).run(orgBoundary);
      repo.claimProcessed("msg-boundary", "thread-b", orgBoundary);
      repo.completeProcessed("msg-boundary", orgBoundary);

      // Unparseable disconnected_at
      rawDb.prepare(`INSERT INTO organization_mailbox_connections (organization_id, mailbox_address, active, connected_at, disconnected_at)
        VALUES (?, 'corrupt@example.test', 0, '2026-01-01 00:00:00', 'invalid-disconnected-date')`).run(orgCorrupt);
      repo.claimProcessed("msg-corrupt", "thread-c", orgCorrupt);
      repo.completeProcessed("msg-corrupt", orgCorrupt);

      const purged = repo.purgeDueProcessedEmails(cutoff, false);
      expect(purged).toBe(0);

      expect(repo.isProcessed("msg-boundary", orgBoundary)).toBe(true);
      expect(repo.isProcessed("msg-corrupt", orgCorrupt)).toBe(true);
    });
  });

  describe("3. Dead-letter metadata purge (resolved + 30d, unresolved + 90d, hold=1 blocks)", () => {
    it("purges resolved after 30d, unresolved after 90d, and blocks purge on hold=1", () => {
      const now = new Date("2026-12-17T00:00:00.000Z");
      const resolvedCutoff = new Date(now.getTime() - 30 * 24 * 3600_000).toISOString(); // 2026-11-17T00:00:00.000Z
      const unresolvedCutoff = new Date(now.getTime() - 90 * 24 * 3600_000).toISOString(); // 2026-09-18T00:00:00.000Z

      const rawDb = (repo as unknown as { db: import("better-sqlite3").Database }).db;

      // 1. Resolved 40 days ago (2026-11-07) -> PURGED
      rawDb.prepare(`INSERT INTO dead_letters (organization_id, demo, message_id, error, attempts, dead, created_at, updated_at, resolved_at, hold)
        VALUES (?, 0, 'dl-resolved-old', 'parse error', 3, 0, '2026-10-01 00:00:00', '2026-11-07 00:00:00', '2026-11-07 00:00:00', 0)`).run(orgId);

      // 2. Resolved 10 days ago (2026-12-07) -> RETAINED
      rawDb.prepare(`INSERT INTO dead_letters (organization_id, demo, message_id, error, attempts, dead, created_at, updated_at, resolved_at, hold)
        VALUES (?, 0, 'dl-resolved-recent', 'parse error', 3, 0, '2026-11-01 00:00:00', '2026-12-07 00:00:00', '2026-12-07 00:00:00', 0)`).run(orgId);

      // 3. Resolved exactly at 30d boundary (2026-11-17 00:00:00) -> RETAINED
      rawDb.prepare(`INSERT INTO dead_letters (organization_id, demo, message_id, error, attempts, dead, created_at, updated_at, resolved_at, hold)
        VALUES (?, 0, 'dl-resolved-boundary', 'parse error', 3, 0, '2026-10-01 00:00:00', '2026-11-17 00:00:00', '2026-11-17 00:00:00', 0)`).run(orgId);

      // 4. Resolved 40 days ago but hold=1 -> RETAINED (investigation hold)
      rawDb.prepare(`INSERT INTO dead_letters (organization_id, demo, message_id, error, attempts, dead, created_at, updated_at, resolved_at, hold)
        VALUES (?, 0, 'dl-resolved-hold', 'parse error', 3, 0, '2026-10-01 00:00:00', '2026-11-07 00:00:00', '2026-11-07 00:00:00', 1)`).run(orgId);

      // 5. Unresolved 100 days ago (2026-09-08), resolved_at IS NULL -> PURGED
      rawDb.prepare(`INSERT INTO dead_letters (organization_id, demo, message_id, error, attempts, dead, created_at, updated_at, resolved_at, hold)
        VALUES (?, 0, 'dl-unresolved-old', 'hard crash', 3, 1, '2026-09-08 00:00:00', '2026-09-08 00:00:00', NULL, 0)`).run(orgId);

      // 6. Unresolved 50 days ago (2026-10-28), resolved_at IS NULL -> RETAINED
      rawDb.prepare(`INSERT INTO dead_letters (organization_id, demo, message_id, error, attempts, dead, created_at, updated_at, resolved_at, hold)
        VALUES (?, 0, 'dl-unresolved-recent', 'hard crash', 3, 1, '2026-10-28 00:00:00', '2026-10-28 00:00:00', NULL, 0)`).run(orgId);

      // 7. Unresolved 100 days ago but hold=1 -> RETAINED (investigation hold)
      rawDb.prepare(`INSERT INTO dead_letters (organization_id, demo, message_id, error, attempts, dead, created_at, updated_at, resolved_at, hold)
        VALUES (?, 0, 'dl-unresolved-hold', 'hard crash', 3, 1, '2026-09-08 00:00:00', '2026-09-08 00:00:00', NULL, 1)`).run(orgId);

      // 8. Unresolved with unparseable created_at -> RETAINED
      rawDb.prepare(`INSERT INTO dead_letters (organization_id, demo, message_id, error, attempts, dead, created_at, updated_at, resolved_at, hold)
        VALUES (?, 0, 'dl-unresolved-corrupt', 'hard crash', 3, 1, 'corrupt-date', 'corrupt-date', NULL, 0)`).run(orgId);

      // Dry run
      const dryPurged = repo.purgeDueDeadLetters(resolvedCutoff, unresolvedCutoff, 0, true);
      expect(dryPurged).toBe(2); // dl-resolved-old and dl-unresolved-old

      // Real purge
      const purged = repo.purgeDueDeadLetters(resolvedCutoff, unresolvedCutoff, 0, false);
      expect(purged).toBe(2);

      const remainingMessages = (rawDb.prepare("SELECT message_id FROM dead_letters ORDER BY id").all() as Array<{ message_id: string }>).map((r) => r.message_id);

      expect(remainingMessages).not.toContain("dl-resolved-old");
      expect(remainingMessages).not.toContain("dl-unresolved-old");
      expect(remainingMessages).toContain("dl-resolved-recent");
      expect(remainingMessages).toContain("dl-resolved-boundary");
      expect(remainingMessages).toContain("dl-resolved-hold");
      expect(remainingMessages).toContain("dl-unresolved-recent");
      expect(remainingMessages).toContain("dl-unresolved-hold");
      expect(remainingMessages).toContain("dl-unresolved-corrupt");
    });

    it("re-parking clears resolution and keeps the dead row on the unresolved 90d path", () => {
      const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
      const resolvedCutoff = daysAgo(30);
      const unresolvedCutoff = daysAgo(90);
      const input = { organizationId: orgId, message_id: "dl-repark-park", subject: "test", from_addr: "test@example.com", error: "test error" };

      const parked = repo.parkDeadLetter(input);
      repo.resetDeadLetter(parked.id, orgId);
      repo.db.prepare("UPDATE dead_letters SET resolved_at=? WHERE id=?").run(daysAgo(40), parked.id);

      const reparked = repo.parkDeadLetter(input);
      expect(reparked.dead).toBe(1);
      expect(reparked.resolved_at).toBeNull();
      expect(repo.purgeDueDeadLetters(resolvedCutoff, unresolvedCutoff, 0, false)).toBe(0);
      expect(repo.getDeadLetter(parked.id, orgId)).toBeDefined();

      repo.resetDeadLetter(parked.id, orgId);
      repo.db.prepare("UPDATE dead_letters SET resolved_at=? WHERE id=?").run(daysAgo(31), parked.id);
      expect(repo.purgeDueDeadLetters(resolvedCutoff, unresolvedCutoff, 0, false)).toBe(1);
      expect(repo.getDeadLetter(parked.id, orgId)).toBeUndefined();
    });

    it("recordDeadLetter attempts also clear resolution and re-enter the unresolved sweep path", () => {
      const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
      const resolvedCutoff = daysAgo(30);
      const unresolvedCutoff = daysAgo(90);
      const input = { organizationId: orgId, message_id: "dl-repark-record", subject: "test", from_addr: "test@example.com", error: "test error" };
      const maxAttempts = repo.deadLetterMaxAttempts();

      for (let attempt = 0; attempt < maxAttempts; attempt++) repo.recordDeadLetter(input);
      const parked = repo.listDeadLetters(false, orgId)[0];
      expect(parked.dead).toBe(1);
      repo.resetDeadLetter(parked.id, orgId);
      repo.db.prepare("UPDATE dead_letters SET resolved_at=? WHERE id=?").run(daysAgo(40), parked.id);

      for (let attempt = 0; attempt < maxAttempts; attempt++) repo.recordDeadLetter(input);
      const reparked = repo.getDeadLetter(parked.id, orgId)!;
      expect(reparked.dead).toBe(1);
      expect(reparked.resolved_at).toBeNull();
      expect(repo.purgeDueDeadLetters(resolvedCutoff, unresolvedCutoff, 0, false)).toBe(0);
      expect(repo.getDeadLetter(parked.id, orgId)).toBeDefined();

      repo.resetDeadLetter(parked.id, orgId);
      repo.db.prepare("UPDATE dead_letters SET resolved_at=? WHERE id=?").run(daysAgo(31), parked.id);
      expect(repo.purgeDueDeadLetters(resolvedCutoff, unresolvedCutoff, 0, false)).toBe(1);
      expect(repo.getDeadLetter(parked.id, orgId)).toBeUndefined();
    });

    it("repo.resetDeadLetter sets resolved_at and dead=0", () => {
      repo.recordDeadLetter({ organizationId: orgId, message_id: "dl-to-resolve", subject: "test subject", from_addr: "test@example.com", error: "test error" });
      repo.parkDeadLetter({ organizationId: orgId, message_id: "dl-to-resolve", subject: "test subject", from_addr: "test@example.com", error: "test error" });

      const letter = repo.listDeadLetters(false, orgId)[0];
      expect(letter.dead).toBe(1);
      expect(letter.resolved_at).toBeFalsy();

      repo.resetDeadLetter(letter.id, orgId);

      const updated = repo.getDeadLetter(letter.id, orgId);
      expect(updated?.dead).toBe(0);
      expect(updated?.attempts).toBe(0);
      expect(updated?.resolved_at).toBeTruthy();
    });

    it("respects demo realm exclusion for dead letters", () => {
      const now = new Date("2026-12-17T00:00:00.000Z");
      const resolvedCutoff = new Date(now.getTime() - 30 * 24 * 3600_000).toISOString();
      const unresolvedCutoff = new Date(now.getTime() - 90 * 24 * 3600_000).toISOString();
      const rawDb = (repo as unknown as { db: import("better-sqlite3").Database }).db;

      rawDb.prepare(`INSERT INTO dead_letters (organization_id, demo, message_id, error, attempts, dead, created_at, updated_at, resolved_at, hold)
        VALUES (?, 1, 'dl-demo-old', 'parse error', 3, 0, '2026-01-01 00:00:00', '2026-01-01 00:00:00', '2026-01-01 00:00:00', 0)`).run(orgId);

      // In live-only mode (realm = 0), demo dead letter is NOT purged
      const purgedLive = repo.purgeDueDeadLetters(resolvedCutoff, unresolvedCutoff, 0, false);
      expect(purgedLive).toBe(0);

      // In all-realms mode (realm = undefined), demo dead letter IS purged
      const purgedAll = repo.purgeDueDeadLetters(resolvedCutoff, unresolvedCutoff, undefined, false);
      expect(purgedAll).toBe(1);
    });
  });

  describe("4. Disconnected timestamp tracking on mailbox connections", () => {
    it("sets disconnected_at when mailbox is disconnected and clears it when reconnected", () => {
      repo.saveMailConnection(orgId, {
        address: "intake@example.test",
        clientId: "cid",
        clientSecret: "sec",
        refreshToken: "rt",
        lifecycleState: "connected",
        grantedScopes: "https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send",
        verifiedAt: "2026-01-01T00:00:00.000Z",
      });

      const rawDb = (repo as unknown as { db: import("better-sqlite3").Database }).db;
      let mailboxConn = rawDb.prepare("SELECT active, connected_at, disconnected_at FROM organization_mailbox_connections WHERE organization_id = ?")
        .get(orgId) as { active: number; connected_at: string; disconnected_at: string | null };
      expect(mailboxConn.active).toBe(1);
      expect(mailboxConn.disconnected_at).toBeNull();

      // Disconnect
      repo.disconnectMailConnection(orgId);

      mailboxConn = rawDb.prepare("SELECT active, connected_at, disconnected_at FROM organization_mailbox_connections WHERE organization_id = ?")
        .get(orgId) as { active: number; connected_at: string; disconnected_at: string | null };
      expect(mailboxConn.active).toBe(0);
      expect(mailboxConn.disconnected_at).toBeTruthy();

      // Reconnect
      repo.saveMailConnection(orgId, {
        address: "intake@example.test",
        clientId: "cid",
        clientSecret: "sec",
        refreshToken: "rt2",
        lifecycleState: "connected",
        grantedScopes: "https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send",
        verifiedAt: "2026-01-02T00:00:00.000Z",
      });

      mailboxConn = rawDb.prepare("SELECT active, connected_at, disconnected_at FROM organization_mailbox_connections WHERE organization_id = ?")
        .get(orgId) as { active: number; connected_at: string; disconnected_at: string | null };
      expect(mailboxConn.active).toBe(1);
      expect(mailboxConn.disconnected_at).toBeNull();
    });
  });

  describe("5. Reconnection safety (synthetic stubbed-Gmail tests; no live provider calls)", () => {
    const day0 = new Date("2026-01-01T10:00:00.000Z");
    const day100 = new Date("2026-04-11T10:00:00.000Z");
    const disconnectedAt = "2026-01-02 00:00:00";

    const connect = (refreshToken = "rt"): void => {
      repo.saveMailConnection(orgId, {
        address: "intake@example.test",
        clientId: "cid",
        clientSecret: "sec",
        refreshToken,
        disabled: "",
        lifecycleState: "connected",
        grantedScopes: "https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send",
        verifiedAt: day0.toISOString(),
      });
    };
    const syntheticMessage = (id: string, receivedAt: Date): IncomingEmail => ({
      id,
      threadId: `${id}-thread`,
      subject: `Application ${id}`,
      from: `${id}@example.test`,
      fromName: "Synthetic sender",
      to: "intake@example.test",
      body: "Synthetic application body.",
      receivedAt: receivedAt.toISOString(),
      organizationId: orgId,
      caseTypeCode: "SERVICE_REQUEST",
      attachments: [],
    });
    const syntheticClient = (
      messages: () => IncomingEmail[],
      now: () => Date,
      fetched: string[] = [],
      listCalls: Array<{ days: number; maxPages?: number }> = [],
    ): GmailClient => ({
      watchTarget: () => "synthetic sandbox inbox",
      listRecentMessageIds: async (lookbackDays: number, opts: { maxPages?: number } = {}) => {
        listCalls.push({ days: lookbackDays, maxPages: opts.maxPages });
        const cutoffMs = now().getTime() - lookbackDays * 86_400_000;
        return messages()
          .filter((message) => new Date(message.receivedAt).getTime() >= cutoffMs)
          .map((message) => message.id);
      },
      fetchEmail: async (id: string) => {
        fetched.push(id);
        const found = messages().find((message) => message.id === id);
        if (!found) throw new Error("not found");
        return found;
      },
    } as unknown as GmailClient);
    const depsFor = (client: GmailClient) => ({ repo, ctx: testContext(repo), clientFactory: () => client });
    const enableProcessingAllowance = (): void => {
      const runtimeJson = JSON.stringify({ version: "synthetic-reconnect-runtime-v1", slot: "org-month-sha256", admission: "transactional", resume: "widened-lookback" });
      vi.stubEnv("BILLING_ENFORCEMENT", "enforce");
      vi.stubEnv("RESTORE_DRILL", "0");
      vi.stubEnv("PROCESSING_ALLOWANCE_RUNTIME_JSON", runtimeJson);
      vi.stubEnv("PROCESSING_ALLOWANCE_TERMS_JSON", JSON.stringify({
        version: "synthetic-reconnect-allowance-v1", approvedAt: "2026-12-16", ownerApproval: "synthetic-test-only",
        runtimeSha256: sha256(runtimeJson), monthlyMessages: 10, monthlyAttachments: 20, rolloverMonths: 0, automaticOverage: false,
      }));
      vi.stubEnv("AI_CREDIT_TERMS_JSON", "");
      vi.stubEnv("AI_RUNTIME_POLICY_JSON", "");
      const billing = new BillingRepository(repo.db);
      billing.ensure(orgId);
      repo.db.prepare(`UPDATE billing_subscriptions SET status='active',
        current_period_start='2026-01-01T00:00:00.000Z', current_period_end='2027-01-01T00:00:00.000Z',
        current_period_verified=1 WHERE organization_id=?`).run(orgId);
    };

    it("normal sync honours the purge floor while an explicit 365-day backfill ignores it", async () => {
      enableProcessingAllowance();
      repo.setOrganizationSetting(orgId, "gmail_lookback_days", "365");
      connect();
      const oldEmail = syntheticMessage("msg-day0-old", day0);
      let clientMessages = [oldEmail];
      let currentTestTime = day0;
      const fakeGmail = syntheticClient(() => clientMessages, () => currentTestTime);
      const deps = depsFor(fakeGmail);

      // Process the old message through the configured 365-day normal window.
      const sync1 = await syncOrganizationMailbox(deps, orgId, { now: day0 });
      expect(sync1.processed).toBe(1);
      expect(repo.isProcessed(oldEmail.id, orgId)).toBe(true);

      // Disconnect more than 90 days before the synthetic purge instant.
      repo.disconnectMailConnection(orgId);
      repo.db.prepare("UPDATE organization_mailbox_connections SET disconnected_at=? WHERE organization_id=?")
        .run(disconnectedAt, orgId);
      currentTestTime = day100;
      const cutoff90d = new Date(day100.getTime() - 90 * 86_400_000).toISOString();

      // A dry run and a zero-delete purge must not create a floor. The real
      // delete creates it at the exact disconnect instant used for eligibility.
      expect(repo.purgeDueProcessedEmails(cutoff90d, true)).toBe(1);
      expect(repo.getReconnectFloor(orgId)).toBeNull();
      expect(repo.purgeDueProcessedEmails(cutoff90d, false)).toBe(1);
      expect(repo.getReconnectFloor(orgId)).toBe(disconnectedAt);
      expect(repo.isProcessed(oldEmail.id, orgId)).toBe(false);

      connect("rt-new");
      expect(repo.getReconnectFloor(orgId)).toBe(disconnectedAt); // reconnect preserves it
      const newEmail = syntheticMessage("msg-day100-new", day100);
      clientMessages = [oldEmail, newEmail];

      // No lookbackDays: this is normal sync, not an explicit backfill.
      const normal = await syncOrganizationMailbox(deps, orgId, { now: day100 });
      expect(normal.processed).toBe(1);
      expect(repo.isProcessed(newEmail.id, orgId)).toBe(true);
      expect(repo.isProcessed(oldEmail.id, orgId)).toBe(false);
      expect(processingUsage(repo.db, orgId, day100)).toEqual({ messages: 1, attachments: 0 });

      // Supplying lookbackDays is the operator-explicit backfill exception.
      const backfill = await syncOrganizationMailbox(deps, orgId, { now: day100, lookbackDays: 365 });
      expect(backfill.processed).toBe(1);
      expect(repo.isProcessed(oldEmail.id, orgId)).toBe(true);
      expect(repo.isProcessed(newEmail.id, orgId)).toBe(true);
      expect(processingUsage(repo.db, orgId, day100)).toEqual({ messages: 2, attachments: 0 });
    });

    it("keeps the floor through allowance-resume widening without counting skipped mail", async () => {
      enableProcessingAllowance();
      repo.setOrganizationSetting(orgId, "gmail_lookback_days", "14");
      connect();
      repo.claimProcessed("ledger-seed", "thread-seed", orgId);
      repo.completeProcessed("ledger-seed", orgId);
      repo.disconnectMailConnection(orgId);
      repo.db.prepare("UPDATE organization_mailbox_connections SET disconnected_at=? WHERE organization_id=?")
        .run(disconnectedAt, orgId);
      const cutoff90d = new Date(day100.getTime() - 90 * 86_400_000).toISOString();
      expect(repo.purgeDueProcessedEmails(cutoff90d, false)).toBe(1);
      connect("rt-new");

      // A prior-month denial makes this a normal, widened, oldest-first sync.
      repo.setOrganizationSetting(orgId, "processing_allowance_exhausted_since", "2025-12-20T00:00:00.000Z");
      const oldEmail = syntheticMessage("msg-resume-old", day0);
      const newEmail = syntheticMessage("msg-resume-new", day100);
      const listCalls: Array<{ days: number; maxPages?: number }> = [];
      const fakeGmail = syntheticClient(() => [oldEmail, newEmail], () => day100, [], listCalls);
      const result = await syncOrganizationMailbox(depsFor(fakeGmail), orgId, { now: day100 });

      expect(result.error).toBeNull();
      expect(result.processed).toBe(1);
      expect(listCalls).toHaveLength(1);
      expect(listCalls[0].days).toBeGreaterThan(14);
      expect(listCalls[0].maxPages).toBe(Number.MAX_SAFE_INTEGER);
      expect(repo.isProcessed(oldEmail.id, orgId)).toBe(false);
      expect(repo.isProcessed(newEmail.id, orgId)).toBe(true);
      expect(processingUsage(repo.db, orgId, day100)).toEqual({ messages: 1, attachments: 0 });
    });

    it("leaves behaviour unchanged when no ledger rows are deleted and no floor exists", async () => {
      repo.setOrganizationSetting(orgId, "gmail_lookback_days", "365");
      connect();
      repo.disconnectMailConnection(orgId);
      repo.db.prepare("UPDATE organization_mailbox_connections SET disconnected_at=? WHERE organization_id=?")
        .run(disconnectedAt, orgId);
      const cutoff90d = new Date(day100.getTime() - 90 * 86_400_000).toISOString();
      expect(repo.purgeDueProcessedEmails(cutoff90d, false)).toBe(0);
      expect(repo.getReconnectFloor(orgId)).toBeNull();

      connect("rt-new");
      const oldEmail = syntheticMessage("msg-no-purge-old", day0);
      const fakeGmail = syntheticClient(() => [oldEmail], () => day100);
      const result = await syncOrganizationMailbox(depsFor(fakeGmail), orgId, { now: day100 });
      expect(result.processed).toBe(1);
      expect(repo.isProcessed(oldEmail.id, orgId)).toBe(true);
    });
  });

  describe("6. CLI retain execution and error boundaries", () => {
    it("runs log-only purges successfully without ARCHIVE_ENCRYPTION_KEY when no cases are due", async () => {
      const { spawnSync } = await import("child_process");
      const path = await import("path");
      const fs = await import("fs");
      const os = await import("os");

      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "retain-cli-logonly-"));
      const dbPath = path.join(dir, "t.sqlite");
      const testDb = openDb(dbPath);
      const testRepo = new Repo(testDb);
      seedDefaults(testRepo);
      configureTestOrganization(testRepo);

      // Insert old audit log
      testDb.prepare("INSERT INTO audit_log (actor, event, detail, at) VALUES ('system', 'test_old', '', '2024-01-01 00:00:00')").run();
      testDb.close();

      const run = spawnSync("./node_modules/.bin/tsx", ["src/cli/retain.ts"], {
        cwd: path.resolve(__dirname, ".."),
        env: { ...process.env, DB_PATH: dbPath, ARCHIVE_ENCRYPTION_KEY: "" },
        encoding: "utf8",
        timeout: 60_000,
      });

      expect(run.status).toBe(0);
      expect(run.stdout).toContain("1 audit_log row(s) purged");
      expect(run.stdout).toContain("Sweeps: 1 audit log(s), 0 processed email(s), 0 dead letter(s) purged");

      const checkDb = openDb(dbPath);
      const remaining = checkDb.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE event='test_old'").get() as { n: number };
      expect(remaining.n).toBe(0);
      checkDb.close();

      fs.rmSync(dir, { recursive: true, force: true });
    });

    it("supports --dry-run without modifying the database", async () => {
      const { spawnSync } = await import("child_process");
      const path = await import("path");
      const fs = await import("fs");
      const os = await import("os");

      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "retain-cli-dryrun-"));
      const dbPath = path.join(dir, "t.sqlite");
      const testDb = openDb(dbPath);
      const testRepo = new Repo(testDb);
      seedDefaults(testRepo);
      configureTestOrganization(testRepo);

      testDb.prepare("INSERT INTO audit_log (actor, event, detail, at) VALUES ('system', 'dry_audit', '', '2024-01-01 00:00:00')").run();
      testDb.close();

      const run = spawnSync("./node_modules/.bin/tsx", ["src/cli/retain.ts", "--dry-run"], {
        cwd: path.resolve(__dirname, ".."),
        env: { ...process.env, DB_PATH: dbPath, ARCHIVE_ENCRYPTION_KEY: "" },
        encoding: "utf8",
        timeout: 60_000,
      });

      expect(run.status).toBe(0);
      expect(run.stdout).toContain("retain [dry-run]");
      expect(run.stdout).toContain("1 audit_log row(s) would be purged");

      const checkDb = openDb(dbPath);
      const remaining = checkDb.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE event='dry_audit'").get() as { n: number };
      expect(remaining.n).toBe(1); // Not deleted in dry run
      checkDb.close();

      fs.rmSync(dir, { recursive: true, force: true });
    });
  });
});
