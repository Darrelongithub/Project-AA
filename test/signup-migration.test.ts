import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db/db";
import { Repo } from "../src/db/repo";
import { seedDefaults } from "../src/db/seed";
import { hashPassword } from "../src/util/password";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("signup integration with the tenant model", () => {
  it("upgrades a v2 OAuth table while preserving the existing session binding", () => {
    const dir = mkdtempSync(join(tmpdir(), "aa-oauth-upgrade-")); dirs.push(dir);
    const file = join(dir, "db.sqlite");
    const db = openDb(file);
    db.exec(`DROP TABLE oauth_transactions;
      CREATE TABLE oauth_transactions (
        state_hash TEXT PRIMARY KEY, browser_hash TEXT NOT NULL,
        purpose TEXT NOT NULL CHECK (purpose IN ('google_login','google_link','gmail_connect')),
        staff_id INTEGER REFERENCES staff_users(id) ON DELETE CASCADE,
        organization_id INTEGER REFERENCES organizations(id) ON DELETE CASCADE,
        session_hash TEXT, expires_at TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      INSERT INTO oauth_transactions (state_hash, browser_hash, purpose, session_hash, expires_at)
        VALUES ('state-hash', 'browser-hash', 'gmail_connect', 'session-hash', '2100-01-01T00:00:00.000Z');
      PRAGMA user_version = 2;`);
    db.close();
    const upgraded = openDb(file);
    expect(upgraded.pragma("user_version", { simple: true })).toBe(4);
    expect(upgraded.prepare("SELECT purpose, session_hash FROM oauth_transactions WHERE state_hash = ?").get("state-hash"))
      .toEqual({ purpose: "gmail_connect", session_hash: "session-hash" });
    const oauthColumns = (upgraded.pragma("table_info(oauth_transactions)") as Array<{ name: string }>).map((column) => column.name);
    expect(oauthColumns).toEqual(expect.arrayContaining(["desktop_return", "desktop_challenge", "desktop_origin"]));
    expect(upgraded.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('desktop_handoff_codes','desktop_flow_tickets') ORDER BY name").all())
      .toEqual([{ name: "desktop_flow_tickets" }, { name: "desktop_handoff_codes" }]);
    expect(upgraded.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='ai_operations'").get())
      .toEqual({ name: "ai_operations" });
    expect(() => upgraded.prepare("INSERT INTO oauth_transactions (state_hash, browser_hash, purpose, expires_at) VALUES (?, ?, ?, ?)")
      .run("new-state", "browser-hash", "google_signup", "2100-01-01T00:00:00.000Z")).not.toThrow();
    expect(upgraded.pragma("foreign_key_check")).toEqual([]);
    upgraded.close();
  });

  it("creates constrained desktop handoff and mailbox flow storage on a fresh database", () => {
    const db = openDb(":memory:");
    try {
      const handoff = db.pragma("table_info(desktop_handoff_codes)") as Array<{ name: string; notnull: number }>;
      expect(handoff.find((column) => column.name === "origin")?.notnull).toBe(1);
      expect(handoff.find((column) => column.name === "state_hash")?.notnull).toBe(1);
      expect(handoff.find((column) => column.name === "desktop_challenge")?.notnull).toBe(1);
      const tickets = db.pragma("table_info(desktop_flow_tickets)") as Array<{ name: string; notnull: number }>;
      expect(tickets.find((column) => column.name === "session_token")?.notnull).toBe(1);
      expect(tickets.find((column) => column.name === "organization_id")?.notnull).toBe(1);
      expect(tickets.find((column) => column.name === "origin")?.notnull).toBe(1);
      expect(db.pragma("foreign_key_check")).toEqual([]);
    } finally { db.close(); }
  });

  it("rolls back a conflicting linked email and does not create a workspace", () => {
    const db = openDb(":memory:");
    try {
      const repo = new Repo(db); seedDefaults(repo);
      const org = repo.createOrganization({ name: "Existing workspace" });
      repo.createStaff("existing", "Existing", hashPassword("existing-password"), "admin", false, org.id);
      const user = repo.getStaffByUsername("existing")!;
      repo.linkGoogleAccount(user.id, "person@example.test", "existing-sub");
      const before = repo.listOrganizations().length;
      expect(() => repo.createGoogleSignup({ sub: "different-sub", email: "person@example.test", displayName: "Person", passwordHash: hashPassword("unusable-password") })).toThrow();
      expect(repo.listOrganizations()).toHaveLength(before);
      expect(repo.getStaffByGoogleSub("different-sub")).toBeUndefined();
    } finally { db.close(); }
  });

  it("never reactivates an inactive Google identity via signup", () => {
    const db = openDb(":memory:");
    try {
      const repo = new Repo(db); seedDefaults(repo);
      const session = repo.createGoogleSignup({ sub: "inactive-sub", email: "new@example.test", displayName: "New user", passwordHash: hashPassword("unusable-password") });
      const user = repo.getSession(session.token)!.staff;
      db.prepare("UPDATE staff_users SET active = 0 WHERE id = ?").run(user.id);
      expect(() => repo.createGoogleSignup({ sub: "inactive-sub", email: "new@example.test", displayName: "New user", passwordHash: hashPassword("unusable-password") })).toThrow();
      expect(repo.listOrganizations()).toHaveLength(1);
    } finally { db.close(); }
  });
});
