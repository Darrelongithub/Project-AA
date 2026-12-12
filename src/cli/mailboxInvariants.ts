import Database from "better-sqlite3";
import { loadConfig } from "../config";
import { formatMailboxInvariantReport, inspectMailboxInvariants } from "../ops/mailboxInvariant";

function organizationIdFromArgs(args: string[]): number {
  const value = args.find((arg) => arg.startsWith("--organization-id="))?.slice("--organization-id=".length);
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id < 1) throw new Error("Usage: npm run mailbox:invariants -- --organization-id=<id>");
  return id;
}

let db: Database.Database | undefined;
try {
  const organizationId = organizationIdFromArgs(process.argv.slice(2));
  const cfg = loadConfig();
  db = new Database(cfg.dbPath, { readonly: true, fileMustExist: true });
  const version = Number(db.pragma("user_version", { simple: true }));
  if (version < 4) throw new Error("Database schema is older than version 4; apply migrations before inspection");
  const report = inspectMailboxInvariants(db, organizationId);
  console.log(formatMailboxInvariantReport(report));
  if (report.issues.length) process.exitCode = 1;
} catch (error) {
  console.error(`mailbox:invariants: ${error instanceof Error ? error.message : "could not inspect mailbox registries"}`);
  process.exitCode = 1;
} finally {
  try { db?.close(); } catch { /* no credentials are reported here */ }
}
