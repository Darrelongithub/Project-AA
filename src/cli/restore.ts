import * as fs from "node:fs";
import * as path from "node:path";
import { randomBytes } from "node:crypto";
import Database from "better-sqlite3";
import { loadConfig } from "../config";
import { decryptBackupFile, parseBackupEncryptionKey, type BackupFileManifest } from "../util/backupCrypto";
import { restoreDatabaseFromBackup } from "../db/restore";
import { parseRestoreArgs, FORCE_ACTIVE_DATABASE_FLAG } from "./restoreArgs";

function removeSqliteFiles(file: string): void {
  for (const candidate of [file, `${file}-wal`, `${file}-shm`]) {
    try { fs.unlinkSync(candidate); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

function readManifest(file: string): BackupFileManifest {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("Backup manifest is not a regular file.");
  return JSON.parse(fs.readFileSync(file, "utf8")) as BackupFileManifest;
}

async function main(): Promise<void> {
  const cfg = loadConfig();
  const options = parseRestoreArgs(process.argv.slice(2));
  const source = path.resolve(options.backupFile);
  const sourceStat = fs.lstatSync(source);
  if (!sourceStat.isFile() || sourceStat.isSymbolicLink()) throw new Error("Encrypted backup is not a regular file.");

  const liveDb = path.resolve(cfg.dbPath);
  const key = parseBackupEncryptionKey(process.env.BACKUP_ENCRYPTION_KEY);
  const manifest = readManifest(`${source}.manifest.json`);
  const tempRoot = path.resolve(process.env.RESTORE_TEMP_DIR || path.dirname(liveDb));
  fs.mkdirSync(tempRoot, { recursive: true, mode: 0o700 });
  const tempDb = path.join(tempRoot, `.restore-verified-${process.pid}-${randomBytes(12).toString("hex")}.sqlite`);
  try {
    await decryptBackupFile(source, tempDb, manifest, key);
    // Inspect the decrypted SQLite snapshot using an unconfigured temporary
    // connection. It is not imported into the application, so restored data
    // cannot trigger mail, webhooks, billing, or case automation.
    const probe = new Database(tempDb, { readonly: true, fileMustExist: true });
    try {
      const result = probe.prepare("PRAGMA integrity_check").get() as { integrity_check?: string };
      if (result.integrity_check !== "ok") throw new Error("SQLite integrity check failed.");
      const tables = probe.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table'").get() as { n: number };
      if (!tables.n) throw new Error("Backup contains no schema.");
    } finally { probe.close(); }

    // Only after authentication and SQLite integrity checks does the restore
    // replace the requested database. Explicit --force-active-database remains
    // required when the target has a live lease.
    const staged = `${liveDb}.restoring-${process.pid}-${randomBytes(8).toString("hex")}`;
    try {
      fs.copyFileSync(tempDb, staged, fs.constants.COPYFILE_EXCL);
      restoreDatabaseFromBackup(staged, liveDb, { forceActiveDatabase: options.forceActiveDatabase });
    } finally { removeSqliteFiles(staged); }
    console.log(`restore: authenticated encrypted backup restored to ${liveDb}; application processes were not started.`);
    console.log("restore: this database is a copy — before serving customers, run it with RESTORE_DRILL=1 and confirm no outbound mail or billing occurs.");
  } finally { removeSqliteFiles(tempDb); }
}

void main().catch(() => {
  console.error(`restore: failed. No unverified backup was activated. Use ${FORCE_ACTIVE_DATABASE_FLAG} only for an intentional live-target restore and inspect private operator logs.`);
  process.exitCode = 1;
});
