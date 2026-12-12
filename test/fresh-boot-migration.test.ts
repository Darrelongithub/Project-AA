/**
 * Boot-time migrations on real files.
 *
 * These checks deliberately open file-based databases instead of `:memory:`:
 * an in-memory fixture is created inside the same connection that already knows
 * the current schema, so it can never show a migration tripping over state an
 * older release left behind. Two such states are pinned here — a genuinely empty
 * file (a fresh install) and a legacy file whose `UNIQUE (email_address,
 * thread_id)` constraint is rebuilt while a `cases` view still references the
 * table. The second one used to abort every boot with
 * `error in view cases: no such table: main.applicants`.
 */
import { afterEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { openDb } from "../src/db/db";

const LEGACY_TABLES = `
  CREATE TABLE applicants (
    id INTEGER PRIMARY KEY AUTOINCREMENT, ref_number TEXT NOT NULL UNIQUE,
    email_address TEXT NOT NULL, thread_id TEXT NOT NULL, full_name TEXT,
    intake TEXT, priority TEXT NOT NULL DEFAULT 'normal',
    lifecycle TEXT NOT NULL DEFAULT 'application_received', requirements_snapshot TEXT,
    decision_by TEXT, decision_reason TEXT, decision_at TEXT, req_result TEXT, routing TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (email_address, thread_id));
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE organizations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, logo TEXT,
    ref_prefix TEXT NOT NULL DEFAULT 'ORG', theme TEXT, created_at TEXT);
  CREATE TABLE intakes (name TEXT PRIMARY KEY, deadline TEXT);
  CREATE TABLE processed_emails (email_id TEXT PRIMARY KEY, processed_at TEXT NOT NULL DEFAULT (datetime('now')));
  CREATE TABLE templates (key TEXT PRIMARY KEY, name TEXT NOT NULL, subject TEXT NOT NULL, body TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (datetime('now')));
`;

describe("fresh file-based database boot", () => {
  let tempDir: string | undefined;

  /** A file exactly as an older release would have left it: one real case row,
   * the pre-tenant uniqueness constraint and the extra statements given below. */
  function buildLegacyFile(name: string, extra: (db: Database.Database) => void = () => {}): string {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "project-aa-fresh-boot-"));
    const file = path.join(tempDir, `${name}.sqlite`);
    const db = new Database(file);
    db.pragma("foreign_keys = OFF");
    db.exec(LEGACY_TABLES);
    db.prepare("INSERT INTO applicants (ref_number, email_address, thread_id, full_name) VALUES (?, ?, ?, ?)").run("LW-2025-000123", "amara@example.test", "t-1", "Amara Njoroge");
    db.prepare("INSERT INTO organizations (id, name) VALUES (1, ?)").run("Legacy Workspace Ltd");
    db.prepare("INSERT INTO intakes (name, deadline) VALUES (?, ?)").run("September 2025", "2025-08-01");
    db.prepare("INSERT INTO processed_emails (email_id) VALUES (?)").run("m-1");
    extra(db);
    db.close();
    return file;
  }

  afterEach(() => {
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
    tempDir = undefined;
  });

  it("migrates a genuinely empty SQLite file before creating the cases view", () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "project-aa-fresh-boot-"));
    const file = path.join(tempDir, "fresh.sqlite");
    fs.writeFileSync(file, "");
    expect(fs.statSync(file).size).toBe(0);

    const db = openDb(file);
    try {
      expect(db.name).toBe(file);
      expect(db.pragma("user_version", { simple: true })).toBe(4);
      expect(
        db.prepare("SELECT name, type FROM sqlite_master WHERE name IN (?, ?) ORDER BY name").all("applicants", "cases")
      ).toEqual([
        { name: "applicants", type: "table" },
        { name: "cases", type: "view" },
      ]);
      expect(db.prepare("SELECT COUNT(*) AS n FROM cases").get()).toEqual({ n: 0 });
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('ai_operations','ai_credit_ledger','ai_task_queue') ORDER BY name").all())
        .toEqual([{ name: "ai_credit_ledger" }, { name: "ai_operations" }, { name: "ai_task_queue" }]);
    } finally {
      db.close();
    }
  });

  it("backfills legacy mailbox attempts without mistaking failed syncs for success", () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "project-aa-fresh-boot-"));
    const file = path.join(tempDir, "mail-sync-v3.sqlite");
    let current = openDb(file);
    current.prepare("INSERT INTO organizations (id,name) VALUES (1,'Legacy mailbox workspace')").run();
    current.prepare("INSERT INTO organizations (id,name) VALUES (2,'Legacy mailbox workspace B')").run();
    current.prepare(`INSERT INTO organization_mail_connections
      (organization_id,address,client_id,refresh_token,last_sync_at,last_sync_error)
      VALUES (1,'failed@example.test','client','token','2026-12-10T10:00:00.000Z','invalid_grant')`).run();
    current.prepare(`INSERT INTO organization_mail_connections
      (organization_id,address,client_id,refresh_token,last_sync_at,last_sync_error)
      VALUES (2,'success@example.test','client','token','2026-12-10T11:00:00.000Z','')`).run();
    current.close();

    const legacy = new Database(file);
    legacy.exec("ALTER TABLE organization_mail_connections DROP COLUMN last_sync_success_at; ALTER TABLE organization_mail_connections DROP COLUMN last_sync_attempt_at;");
    legacy.pragma("user_version = 3");
    legacy.close();

    current = openDb(file);
    try {
      expect(current.prepare(`SELECT last_sync_attempt_at,last_sync_success_at,last_sync_error_at
        FROM organization_mail_connections WHERE organization_id=1`).get()).toEqual({
        last_sync_attempt_at: "2026-12-10T10:00:00.000Z",
        last_sync_success_at: null,
        last_sync_error_at: "2026-12-10T10:00:00.000Z",
      });
      expect(current.prepare(`SELECT last_sync_attempt_at,last_sync_success_at,last_sync_error_at
        FROM organization_mail_connections WHERE organization_id=2`).get()).toEqual({
        last_sync_attempt_at: "2026-12-10T11:00:00.000Z",
        last_sync_success_at: "2026-12-10T11:00:00.000Z",
        last_sync_error_at: null,
      });
    } finally {
      current.close();
    }
  });

  it("rebuilds the applicants constraint on a legacy file that still has the cases view", () => {
    const file = buildLegacyFile("view", (db) => db.exec("CREATE VIEW cases AS SELECT a.* FROM applicants a"));

    const db = openDb(file);
    try {
      // The reported failure was here: the view made SQLite abort the rename
      // that follows the applicants rebuild, so nothing was ever migrated.
      const definition = (db.prepare("SELECT sql FROM sqlite_master WHERE name = 'applicants'").get() as { sql: string }).sql;
      expect(definition).toMatch(/UNIQUE \(organization_id, email_address, thread_id\)/);
      expect(db.prepare("SELECT COUNT(*) AS n FROM applicants WHERE ref_number = 'LW-2025-000123'").get()).toEqual({ n: 1 });
      // Rows, ids and the AUTOINCREMENT high-water mark survive the rebuild.
      expect((db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'applicants'").get() as { seq: number }).seq).toBe(1);
      // The compatibility view is back, and it reads the rebuilt table.
      expect(db.prepare("SELECT type FROM sqlite_master WHERE name = 'cases'").get()).toEqual({ type: "view" });
      expect(db.prepare("SELECT full_name FROM cases WHERE ref_number = 'LW-2025-000123'").get()).toEqual({ full_name: "Amara Njoroge" });
      // OAuth transaction storage is added by the same forward migration to
      // legacy files, without disturbing existing case data.
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'oauth_transactions'").get()).toEqual({ name: "oauth_transactions" });
      expect(db.prepare("PRAGMA foreign_key_list(oauth_transactions)").all()).toEqual(expect.arrayContaining([
        expect.objectContaining({ table: "staff_users", from: "staff_id", to: "id", on_delete: "CASCADE" }),
      ]));
      // The submission window was rebuilt per tenant in the same transaction.
      expect((db.prepare("SELECT sql FROM sqlite_master WHERE name = 'intakes'").get() as { sql: string }).sql).toMatch(/PRIMARY KEY \(organization_id, name\)/);
      expect(db.prepare("SELECT deadline FROM intakes WHERE name = 'September 2025'").get()).toEqual({ deadline: "2025-08-01" });
    } finally {
      db.close();
    }

    // Re-opening a migrated database must be a no-op, not a second migration.
    const again = openDb(file);
    try {
      expect(again.prepare("SELECT COUNT(*) AS n FROM cases").get()).toEqual({ n: 1 });
    } finally {
      again.close();
    }
  });

  it("adds tenant/realm attribution to legacy notifications and dead letters without guessing unlinked ownership", () => {
    const file = buildLegacyFile("notifications", (db) => {
      db.exec(`CREATE TABLE notifications (
        id INTEGER PRIMARY KEY AUTOINCREMENT, staff_id INTEGER, applicant_id INTEGER,
        kind TEXT NOT NULL, message TEXT NOT NULL, read INTEGER NOT NULL DEFAULT 0,
        at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE dead_letters (
        id INTEGER PRIMARY KEY AUTOINCREMENT, message_id TEXT NOT NULL UNIQUE,
        subject TEXT NOT NULL DEFAULT '', from_addr TEXT NOT NULL DEFAULT '',
        error TEXT NOT NULL DEFAULT '', attempts INTEGER NOT NULL DEFAULT 1,
        dead INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      INSERT INTO notifications (kind,message) VALUES ('legacy','unattributed legacy notice');
      INSERT INTO dead_letters (message_id,subject,error) VALUES ('legacy-message','legacy subject','legacy failure');`);
    });

    const db = openDb(file);
    try {
      const notificationColumns = new Set((db.prepare("PRAGMA table_info(notifications)").all() as Array<{ name: string }>).map((column) => column.name));
      const deadLetterColumns = new Set((db.prepare("PRAGMA table_info(dead_letters)").all() as Array<{ name: string }>).map((column) => column.name));
      expect(notificationColumns.has("organization_id")).toBe(true);
      expect(notificationColumns.has("demo")).toBe(true);
      expect(deadLetterColumns.has("organization_id")).toBe(true);
      expect(deadLetterColumns.has("demo")).toBe(true);
      expect(db.prepare("SELECT organization_id,demo FROM notifications WHERE message='unattributed legacy notice'").get()).toEqual({ organization_id: null, demo: 0 });
      expect(db.prepare("SELECT organization_id,demo FROM dead_letters WHERE message_id='legacy-message'").get()).toEqual({ organization_id: null, demo: 0 });
    } finally {
      db.close();
    }
  });

  it("restores an organization's own view over a rebuilt table", () => {
    const file = buildLegacyFile("own-view", (db) => db.exec("CREATE VIEW v_roster AS SELECT ref_number, full_name FROM applicants WHERE lifecycle = 'application_received'"));

    const db = openDb(file);
    try {
      expect(db.prepare("SELECT type FROM sqlite_master WHERE name = 'v_roster'").get()).toEqual({ type: "view" });
      expect(db.prepare("SELECT COUNT(*) AS n FROM v_roster").get()).toEqual({ n: 1 });
    } finally {
      db.close();
    }
  });

  it("refuses to shadow a legacy table named cases instead of hiding its rows", () => {
    const file = buildLegacyFile("table", (db) => {
      db.exec("ALTER TABLE applicants RENAME TO applicants_old");
      db.exec("CREATE TABLE cases (id INTEGER PRIMARY KEY, ref_number TEXT NOT NULL)");
      db.exec("INSERT INTO cases (id, ref_number) VALUES (1, 'LW-2024-000001')");
    });

    expect(() => openDb(file)).toThrow(/legacy table named 'cases'/);
    // The refusal is transactional: the untouched file still holds its rows.
    const check = new Database(file, { readonly: true });
    try {
      expect(check.prepare("SELECT ref_number FROM cases").all()).toEqual([{ ref_number: "LW-2024-000001" }]);
    } finally {
      check.close();
    }
  });
});
