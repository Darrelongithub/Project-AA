process.env.SECRETS_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
process.env.GOOGLE_CLIENT_SECRET = "env-client-secret";

import Database from "better-sqlite3";
import * as fs from "node:fs";
import { openDb } from "../src/db/db";
import { Repo } from "../src/db/repo";
import { seedDefaults } from "../src/db/seed";
import { getPlanUsage } from "../src/billing/usage";
import { inspectMailboxInvariants } from "../src/ops/mailboxInvariant";

const file = "scratch/migration-probe.sqlite";
for (const p of [file, `${file}-wal`, `${file}-shm`]) if (fs.existsSync(p)) fs.rmSync(p);
let db = openDb(file);
const repo = new Repo(db);
seedDefaults(repo);
const org = repo.createOrganization({ name: "Legacy env-secret tenant" }).id;
repo.saveMailConnection(org, {
  address: "legacy@example.test",
  clientId: "legacy-client-id",
  clientSecret: undefined,
  refreshToken: "legacy-refresh-token",
  lifecycleState: "connected",
});
console.log("BEFORE_MIGRATION", JSON.stringify({
  state: repo.getMailConnection(org)?.lifecycle_state,
  counted: getPlanUsage(repo.db, org).used.mailboxConnections,
  invariant: inspectMailboxInvariants(repo.db, org),
}));
db.close();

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

try {
  db = openDb(file);
  const after = new Repo(db);
  const row = after.getMailConnection(org);
  console.log("AFTER_MIGRATION", JSON.stringify({
    state: row?.lifecycle_state,
    reason: row?.lifecycle_reason,
    counted: getPlanUsage(db, org).used.mailboxConnections,
    invariant: inspectMailboxInvariants(db, org),
    columns: (db.prepare("PRAGMA table_info(organization_mail_connections)").all() as Array<{name:string}>).map(r=>r.name),
  }));
  db.close();
} catch (error) {
  console.log("MIGRATION_ERROR", JSON.stringify({ message: (error as Error).message, stack: (error as Error).stack?.split("\n").slice(0,5) }));
}
