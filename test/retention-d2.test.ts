import { beforeEach, describe, expect, it } from "vitest";
import { openDb } from "../src/db/db";
import { Repo } from "../src/db/repo";
import { configureTestOrganization, freshRepo } from "./helpers";
import { seedDefaults, seedStarterTemplates } from "../src/db/seed";
import { syncOrganizationMailbox } from "../src/ingestion/connections";
import type { GmailClient } from "../src/ingestion/gmailClient";
import type { IncomingEmail } from "../src/types";
import { MockSender, MockVisionAdapter, type PipelineContext } from "../src/pipeline/adapters";
import { makeHeuristicWatcher } from "../src/watcher";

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

  describe("3b. Dead-letter re-park after a resolution (F1 regression)", () => {
    const now = new Date("2026-12-17T00:00:00.000Z");
    const resolvedCutoff = new Date(now.getTime() - 30 * 24 * 3600_000).toISOString(); // 2026-11-17T00:00:00.000Z
    const unresolvedCutoff = new Date(now.getTime() - 90 * 24 * 3600_000).toISOString(); // 2026-09-18T00:00:00.000Z
    const recentCreatedAt = "2026-12-17 00:00:00"; // never due on the 90-day unresolved path

    it("re-parking through parkDeadLetter clears resolved_at, keeps dead=1, and the sweep keeps the row", () => {
      const rawDb = (repo as unknown as { db: import("better-sqlite3").Database }).db;
      const messageId = "dl-repark-park";

      // Parked, then a human resolves it.
      const parked = repo.parkDeadLetter({
        organizationId: orgId, message_id: messageId, subject: "Repark subject",
        from_addr: "sender@example.test", error: "oversized mail",
      });
      expect(parked.dead).toBe(1);
      expect(parked.resolved_at).toBeFalsy();

      repo.resetDeadLetter(parked.id, orgId);
      // The resolution is 40 days old — on the pre-F1 code this alone made the
      // row purgeable, even after it failed again.
      rawDb.prepare("UPDATE dead_letters SET resolved_at = ?, created_at = ? WHERE id = ?")
        .run("2026-11-07 00:00:00", recentCreatedAt, parked.id);

      // The message fails again: re-parked through parkDeadLetter.
      const reparked = repo.parkDeadLetter({
        organizationId: orgId, message_id: messageId, subject: "Repark subject",
        from_addr: "sender@example.test", error: "oversized mail, second attempt",
      });
      expect(reparked.id).toBe(parked.id);
      expect(reparked.dead).toBe(1);
      expect(reparked.resolved_at).toBeNull();
      expect(reparked.hold).toBe(0);

      // Neither path is due (created_at is recent), so the sweep keeps it.
      expect(repo.purgeDueDeadLetters(resolvedCutoff, unresolvedCutoff, 0, false)).toBe(0);
      expect(repo.getDeadLetter(parked.id, orgId)).toBeTruthy();

      // Resolved again 31 days ago: now the RESOLVED path may purge it.
      repo.resetDeadLetter(parked.id, orgId);
      rawDb.prepare("UPDATE dead_letters SET resolved_at = ?, created_at = ? WHERE id = ?")
        .run("2026-11-16 00:00:00", recentCreatedAt, parked.id);
      expect(repo.purgeDueDeadLetters(resolvedCutoff, unresolvedCutoff, 0, false)).toBe(1);
      expect(repo.getDeadLetter(parked.id, orgId)).toBeUndefined();
    });

    it("reaching dead=1 again through recordDeadLetter attempts clears resolved_at and the sweep keeps the row", () => {
      const rawDb = (repo as unknown as { db: import("better-sqlite3").Database }).db;
      const messageId = "dl-repark-attempts";

      const parked = repo.parkDeadLetter({
        organizationId: orgId, message_id: messageId, subject: "Retry subject",
        from_addr: "sender@example.test", error: "temporary failure",
      });
      repo.resetDeadLetter(parked.id, orgId);
      rawDb.prepare("UPDATE dead_letters SET resolved_at = ?, created_at = ? WHERE id = ?")
        .run("2026-11-07 00:00:00", recentCreatedAt, parked.id);

      // The very next failure already withdraws the resolution — even before
      // the retry budget is spent.
      const firstFailure = repo.recordDeadLetter({
        organizationId: orgId, message_id: messageId, subject: "Retry subject",
        from_addr: "sender@example.test", error: "temporary failure again",
      });
      expect(firstFailure.dead).toBe(false);
      let row = repo.getDeadLetter(parked.id, orgId);
      expect(row?.resolved_at).toBeNull();
      expect(row?.dead).toBe(0);

      // Spend the rest of the retry budget: the row is parked again.
      let last = firstFailure;
      for (let attempt = firstFailure.attempts; attempt < repo.deadLetterMaxAttempts(); attempt++) {
        last = repo.recordDeadLetter({
          organizationId: orgId, message_id: messageId, subject: "Retry subject",
          from_addr: "sender@example.test", error: `failure ${attempt + 1}`,
        });
      }
      expect(last.dead).toBe(true);
      row = repo.getDeadLetter(parked.id, orgId);
      expect(row?.dead).toBe(1);
      expect(row?.resolved_at).toBeNull();

      // A dead row is governed SOLELY by the unresolved created_at path.
      expect(repo.purgeDueDeadLetters(resolvedCutoff, unresolvedCutoff, 0, false)).toBe(0);
      expect(repo.getDeadLetter(parked.id, orgId)).toBeTruthy();

      // Resolved again 31 days ago: the resolved path purges it.
      repo.resetDeadLetter(parked.id, orgId);
      rawDb.prepare("UPDATE dead_letters SET resolved_at = ?, created_at = ? WHERE id = ?")
        .run("2026-11-16 00:00:00", recentCreatedAt, parked.id);
      expect(repo.purgeDueDeadLetters(resolvedCutoff, unresolvedCutoff, 0, false)).toBe(1);
      expect(repo.getDeadLetter(parked.id, orgId)).toBeUndefined();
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

  describe("5. Reconnection safety (synthetic stubbed-Gmail test)", () => {
    it("after a ledger purge and reconnect, normal sync does NOT process mail received before disconnection", async () => {
      // Step 1: Connect mailbox at Day 0 (2026-01-01)
      repo.saveMailConnection(orgId, {
        address: "intake@example.test",
        clientId: "cid",
        clientSecret: "sec",
        refreshToken: "rt",
        lifecycleState: "connected",
        grantedScopes: "https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send",
        verifiedAt: "2026-01-01T00:00:00.000Z",
      });

      const day0 = new Date("2026-01-01T10:00:00.000Z");
      const oldEmail: IncomingEmail = {
        id: "msg-day0-old",
        threadId: "thread-day0",
        subject: "Application from Day 0",
        from: "alice@example.test",
        fromName: "Alice",
        to: "intake@example.test",
        body: "Please find my application.",
        receivedAt: day0.toISOString(),
        organizationId: orgId,
        caseTypeCode: "SERVICE_REQUEST",
        attachments: [],
      };

      // Ingest oldEmail at Day 0
      let clientMessages = [oldEmail];
      let currentTestTime: Date | null = day0;
      const fakeGmail = {
        watchTarget: () => "sandbox inbox",
        listRecentMessageIds: async (lookbackDays: number) => {
          // Synthetic stub simulation: filter messages within lookbackDays
          const cutoffMs = (currentTestTime?.getTime() ?? day0.getTime()) - lookbackDays * 86_400_000;
          return clientMessages
            .filter((m) => new Date(m.receivedAt).getTime() >= cutoffMs)
            .map((m) => m.id);
        },
        fetchEmail: async (id: string) => {
          const found = clientMessages.find((m) => m.id === id);
          if (!found) throw new Error("not found");
          return found;
        },
      } as unknown as GmailClient;

      const deps = {
        repo,
        ctx: testContext(repo),
        clientFactory: () => fakeGmail,
      };

      const sync1 = await syncOrganizationMailbox(deps, orgId, { now: day0, lookbackDays: 14 });
      expect(sync1.processed).toBe(1);
      expect(repo.isProcessed(oldEmail.id, orgId)).toBe(true);

      // Step 2: Disconnect mailbox at Day 1 (2026-01-02)
      repo.disconnectMailConnection(orgId);
      const rawDb = (repo as unknown as { db: import("better-sqlite3").Database }).db;
      rawDb.prepare("UPDATE organization_mailbox_connections SET disconnected_at = '2026-01-02 00:00:00' WHERE organization_id = ?")
        .run(orgId);

      // Step 3: Fast-forward to Day 100 (2026-04-11, >90 days disconnected)
      const day100 = new Date("2026-04-11T10:00:00.000Z");
      currentTestTime = day100;

      // Run data retention sweep: completed processed_emails row is purged
      const cutoff90d = new Date(day100.getTime() - 90 * 24 * 3600_000).toISOString();
      const purged = repo.purgeDueProcessedEmails(cutoff90d, false);
      expect(purged).toBe(1);
      expect(repo.isProcessed(oldEmail.id, orgId)).toBe(false); // ledger was purged

      // Step 4: Organization reconnects at Day 100
      repo.saveMailConnection(orgId, {
        address: "intake@example.test",
        clientId: "cid",
        clientSecret: "sec",
        refreshToken: "rt-new",
        disabled: "",
        lifecycleState: "connected",
        grantedScopes: "https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send",
        verifiedAt: day100.toISOString(),
      });

      // Mailbox in Gmail has both the old pre-disconnect message (from Day 0) and a brand new message (Day 100)
      const newEmail: IncomingEmail = {
        id: "msg-day100-new",
        threadId: "thread-day100",
        subject: "Application from Day 100",
        from: "bob@example.test",
        fromName: "Bob",
        to: "intake@example.test",
        body: "New submission after reconnect.",
        receivedAt: day100.toISOString(),
        organizationId: orgId,
        caseTypeCode: "SERVICE_REQUEST",
        attachments: [],
      };
      clientMessages = [oldEmail, newEmail];

      // Step 5: NORMAL sync runs with default lookback (14 days)
      const sync2 = await syncOrganizationMailbox(deps, orgId, { now: day100, lookbackDays: 14 });
      expect(sync2.processed).toBe(1);

      // Verification: new message is processed, old pre-disconnect message is NOT processed/re-sent
      expect(repo.isProcessed(newEmail.id, orgId)).toBe(true);
      expect(repo.isProcessed(oldEmail.id, orgId)).toBe(false);
    });
  });

  describe("5b. Reconnect floor after a ledger purge (F2 regression, synthetic stubbed Gmail)", () => {
    const DAY_MS = 86_400_000;
    const SYNTHETIC_SCOPES = "https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send";

    /** SYNTHETIC STUB: a Gmail stand-in with no network, no provider and no
     *  credentials. It lists by receivedAt window and fetches from memory. */
    function stubMailbox(state: { messages: IncomingEmail[]; now: Date }) {
      return {
        watchTarget: () => "synthetic sandbox inbox",
        listRecentMessageIds: async (lookbackDays: number) => {
          const cutoffMs = state.now.getTime() - lookbackDays * DAY_MS;
          return state.messages.filter((m) => new Date(m.receivedAt).getTime() >= cutoffMs).map((m) => m.id);
        },
        fetchEmail: async (id: string) => {
          const found = state.messages.find((m) => m.id === id);
          if (!found) throw new Error("not found");
          return found;
        },
      } as unknown as GmailClient;
    }

    function syntheticMessage(id: string, receivedAt: Date, subject: string): IncomingEmail {
      return {
        id,
        threadId: `thread-${id}`,
        subject,
        from: "sender@example.test",
        fromName: "Synthetic Sender",
        to: "intake@example.test",
        body: "Please find my application.",
        receivedAt: receivedAt.toISOString(),
        organizationId: orgId,
        caseTypeCode: "SERVICE_REQUEST",
        attachments: [],
      };
    }

    function connect(verifiedAt: string): void {
      repo.saveMailConnection(orgId, {
        address: "intake@example.test",
        clientId: "cid",
        clientSecret: "sec",
        refreshToken: `rt-${verifiedAt}`,
        disabled: "",
        lifecycleState: "connected",
        grantedScopes: SYNTHETIC_SCOPES,
        verifiedAt,
      });
    }

    function rawDb(): import("better-sqlite3").Database {
      return (repo as unknown as { db: import("better-sqlite3").Database }).db;
    }

    function setDisconnectedAt(instant: string): void {
      rawDb().prepare("UPDATE organization_mailbox_connections SET disconnected_at = ? WHERE organization_id = ?").run(instant, orgId);
    }

    it("normal sync skips mail received before the floor, while the operator-explicit backfill still ingests it", async () => {
      // A year-wide window proves the FLOOR does the work, not the window.
      repo.setOrganizationSetting(orgId, "gmail_lookback_days", "365");
      connect("2026-01-01T00:00:00.000Z");

      const day0 = new Date("2026-01-01T10:00:00.000Z");
      const oldEmail = syntheticMessage("msg-floor-old", day0, "Application from Day 0");
      const state = { messages: [oldEmail], now: day0 };
      const gmail = stubMailbox(state);
      const deps = { repo, ctx: testContext(repo), clientFactory: () => gmail };

      const first = await syncOrganizationMailbox(deps, orgId, { now: day0 });
      expect(first.processed).toBe(1);
      expect(repo.isProcessed(oldEmail.id, orgId)).toBe(true);

      // Disconnect at Day 1 and fast-forward past 90 days.
      repo.disconnectMailConnection(orgId);
      setDisconnectedAt("2026-01-02 00:00:00");
      const day100 = new Date("2026-04-11T10:00:00.000Z");
      state.now = day100;
      const purgeCutoff = new Date(day100.getTime() - 90 * DAY_MS).toISOString();

      // A DRY RUN deletes nothing, so it must not create a floor.
      expect(repo.purgeDueProcessedEmails(purgeCutoff, true)).toBe(1);
      expect(repo.getReconnectFloorAt(orgId)).toBeNull();

      // The real sweep deletes the completed ledger row and persists the floor
      // at the disconnect instant it used.
      expect(repo.purgeDueProcessedEmails(purgeCutoff, false)).toBe(1);
      expect(repo.isProcessed(oldEmail.id, orgId)).toBe(false);
      expect(repo.getReconnectFloorAt(orgId)).toBe("2026-01-02T00:00:00.000Z");

      // Reconnect; the mailbox now holds the pre-disconnect mail and brand new mail.
      connect(day100.toISOString());
      const newEmail = syntheticMessage("msg-floor-new", day100, "Application from Day 100");
      state.messages = [oldEmail, newEmail];

      // NORMAL sync (no lookbackDays): the 365-day window lists both messages,
      // and the floor keeps the pre-disconnect one out.
      const normal = await syncOrganizationMailbox(deps, orgId, { now: day100 });
      expect(normal.processed).toBe(1);
      expect(repo.isProcessed(newEmail.id, orgId)).toBe(true);
      expect(repo.isProcessed(oldEmail.id, orgId)).toBe(false);
      expect(repo.isDeadLetter(oldEmail.id, orgId)).toBe(false);
      // Skipped BEFORE the pipeline: no hold, no case, and no allowance admission.
      expect((rawDb().prepare("SELECT COUNT(*) AS n FROM applicants WHERE organization_id=? AND demo=0").get(orgId) as { n: number }).n).toBe(1);
      expect((rawDb().prepare("SELECT COUNT(*) AS n FROM intake_processing_usage WHERE organization_id=?").get(orgId) as { n: number }).n).toBe(0);

      // OPERATOR-EXPLICIT backfill (lookbackDays supplied) ignores the floor.
      const backfill = await syncOrganizationMailbox(deps, orgId, { now: day100, lookbackDays: 365 });
      expect(backfill.processed).toBe(1);
      expect(repo.isProcessed(oldEmail.id, orgId)).toBe(true);
      expect(repo.getReconnectFloorAt(orgId)).toBe("2026-01-02T00:00:00.000Z");
    });

    it("without a ledger purge there is no floor and normal sync behaviour is unchanged", async () => {
      repo.setOrganizationSetting(orgId, "gmail_lookback_days", "365");
      connect("2026-01-01T00:00:00.000Z");

      const now = new Date("2026-04-11T10:00:00.000Z");
      const beforeDisconnect = syntheticMessage("msg-no-floor", new Date("2026-03-15T09:00:00.000Z"), "Application before the disconnect");
      const state = { messages: [beforeDisconnect], now };
      const gmail = stubMailbox(state);
      const deps = { repo, ctx: testContext(repo), clientFactory: () => gmail };

      // A short disconnect: nothing is >90 days due, so the sweep deletes nothing.
      repo.disconnectMailConnection(orgId);
      setDisconnectedAt("2026-04-01 00:00:00");
      expect(repo.purgeDueProcessedEmails(new Date(now.getTime() - 90 * DAY_MS).toISOString(), false)).toBe(0);
      expect(repo.getReconnectFloorAt(orgId)).toBeNull();

      connect(now.toISOString());
      const normal = await syncOrganizationMailbox(deps, orgId, { now });
      expect(normal.processed).toBe(1);
      expect(repo.isProcessed(beforeDisconnect.id, orgId)).toBe(true);
      expect(repo.getReconnectFloorAt(orgId)).toBeNull();
    });

    it("the persisted floor only moves forward, never back", () => {
      connect("2026-01-01T00:00:00.000Z");
      const day100 = new Date("2026-04-11T10:00:00.000Z");
      const purgeCutoff = new Date(day100.getTime() - 90 * DAY_MS).toISOString();

      repo.claimProcessed("msg-floor-first", "thread-first", orgId);
      repo.completeProcessed("msg-floor-first", orgId);
      repo.disconnectMailConnection(orgId);
      setDisconnectedAt("2026-01-02 00:00:00");
      expect(repo.purgeDueProcessedEmails(purgeCutoff, false)).toBe(1);
      expect(repo.getReconnectFloorAt(orgId)).toBe("2026-01-02T00:00:00.000Z");

      // A later purge that used an EARLIER disconnect instant must not lower it.
      repo.claimProcessed("msg-floor-second", "thread-second", orgId);
      repo.completeProcessed("msg-floor-second", orgId);
      setDisconnectedAt("2025-12-01 00:00:00");
      expect(repo.purgeDueProcessedEmails(purgeCutoff, false)).toBe(1);
      expect(repo.getReconnectFloorAt(orgId)).toBe("2026-01-02T00:00:00.000Z");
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
