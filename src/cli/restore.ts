/**
 * `npm run restore -- <backup-file>` — restore an idle database backup.
 * A live database requires the intentionally explicit --force-active-database override.
 */
import * as fs from "fs";
import * as path from "path";
import { loadConfig } from "../config";
import { ActiveDatabaseRestoreRefusedError } from "../db/activity";
import { restoreDatabaseFromBackup } from "../db/restore";
import { FORCE_ACTIVE_DATABASE_FLAG, parseRestoreArgs } from "./restoreArgs";
import { decryptBackupFile, isEncryptedBackup } from "../db/backupCrypto";

function showUsage(error?: string): never {
  if (error) console.error(`restore: ${error}`);
  console.error(`Usage: npm run restore -- [${FORCE_ACTIVE_DATABASE_FLAG}] ./backups/email-sorter-<stamp>.sqlite`);
  const dir = path.resolve("./backups");
  if (fs.existsSync(dir)) {
    console.error("Available backups:\n  " + fs.readdirSync(dir).join("\n  "));
  }
  process.exit(1);
}

let options: ReturnType<typeof parseRestoreArgs>;
try { options = parseRestoreArgs(process.argv.slice(2)); }
catch (error) { showUsage(error instanceof Error ? error.message : String(error)); }

async function main(): Promise<void> {
  const cfg = loadConfig();
  const backupFile = path.resolve(options.backupFile);
  // An encrypted backup is decrypted to a private temporary file first; the
  // key never touches the database, and the plaintext copy is removed again.
  const plainFile = isEncryptedBackup(backupFile)
    ? await (async () => {
        const target = path.join(path.dirname(backupFile), `.restore-${process.pid}-${Date.now()}.sqlite`);
        await decryptBackupFile(backupFile, target);
        return target;
      })()
    : backupFile;
  try {
    const result = restoreDatabaseFromBackup(plainFile, path.resolve(cfg.dbPath), {
      forceActiveDatabase: options.forceActiveDatabase,
    });
    console.log(`restore: ${result.backupFile} → ${result.databaseFile}. Restart the server to pick it up.`);
    console.log("restore: this database is a COPY — before serving customers, run it with RESTORE_DRILL=1 and confirm no outbound mail or billing occurs.");
  } finally {
    if (plainFile !== backupFile) { try { fs.unlinkSync(plainFile); } catch { /* best effort */ } }
  }
}

main().catch((error) => {
  if (error instanceof ActiveDatabaseRestoreRefusedError) {
    console.error(`restore: ${error.message}`);
  } else {
    console.error(`restore: ${error instanceof Error ? error.message : String(error)}`);
  }
  process.exitCode = 1;
});
