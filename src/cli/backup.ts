/**
 * `npm run backup` — a consistent, ENCRYPTED copy of the database.
 *
 * 1. SQLite's online backup API writes a torn-free snapshot while the service
 *    keeps running (a checkpoint-then-copy loses writes landing in between).
 * 2. The snapshot is encrypted with BACKUP_ENCRYPTION_KEY and the plaintext
 *    copy is removed. A backup contains every customer document, so it is data
 *    at rest like any other — secret encryption does not cover it.
 * 3. Any failure is loud: non-zero exit, a line in the alert log, and an
 *    optional webhook POST. A silent backup failure is discovered on the day
 *    it is needed.
 *
 * Off-site copy is the operator's scheduler (see docs/deploy-recipe.md):
 *   BACKUP_DIR=/secure/backups npm run backup && rclone copy …
 */
import * as fs from "fs";
import * as path from "path";
import { loadConfig } from "../config";
import { openDb } from "../db/db";
import { encryptBackupFile, isEncryptedBackup } from "../db/backupCrypto";
import { alertBackupFailure, alertBackupSuccess } from "../db/backupAlerts";

const ALERT_LOG = path.resolve(process.env.BACKUP_DIR || "./backups", "backup-alerts.log");

async function main(): Promise<void> {
  const cfg = loadConfig();
  const dbFile = path.resolve(cfg.dbPath);
  if (!fs.existsSync(dbFile)) throw new Error(`nothing to back up — ${dbFile} does not exist`);

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const outDir = path.resolve(process.env.BACKUP_DIR || "./backups");
  fs.mkdirSync(outDir, { recursive: true });

  const plain = path.join(outDir, `.email-sorter-${stamp}.sqlite.tmp`);
  const encrypted = path.join(outDir, `email-sorter-${stamp}.sqlite.enc`);

  const db = openDb(cfg.dbPath);
  try {
    await db.backup(plain);
  } finally {
    db.close();
  }

  try {
    if (process.env.BACKUP_ENCRYPTION_KEY) {
      await encryptBackupFile(plain, encrypted);
      fs.unlinkSync(plain);
    } else if (process.env.ALLOW_UNENCRYPTED_BACKUPS === "1") {
      // Explicit, documented escape hatch (e.g. a filesystem that encrypts at
      // the volume level). Never the default.
      fs.renameSync(plain, encrypted.replace(/\.enc$/, ".sqlite"));
      console.warn("backup: WARNING — BACKUP_ENCRYPTION_KEY is unset; wrote a PLAINTEXT backup (ALLOW_UNENCRYPTED_BACKUPS=1).");
    } else {
      fs.unlinkSync(plain);
      throw new Error("BACKUP_ENCRYPTION_KEY is not set — refusing to write an unencrypted backup of customer documents. Set the key, or set ALLOW_UNENCRYPTED_BACKUPS=1 to accept plaintext.");
    }
  } catch (error) {
    try { if (fs.existsSync(plain)) fs.unlinkSync(plain); } catch { /* best effort */ }
    throw error;
  }

  const file = fs.existsSync(encrypted) ? encrypted : encrypted.replace(/\.enc$/, ".sqlite");
  const size = fs.statSync(file).size;
  const valid = file.endsWith(".enc") ? isEncryptedBackup(file) : false;
  if (file.endsWith(".enc") && !valid) throw new Error(`wrote ${file} but it is not a valid encrypted backup`);
  alertBackupSuccess(file, size);
  console.log(`backup: wrote ${file} (${(size / 1024).toFixed(0)} KB)${file.endsWith(".enc") ? " — encrypted (AES-256-GCM)" : ""}`);
}

main().catch((error) => {
  const message = (error as Error).message;
  console.error(`backup failed: ${message}`);
  alertBackupFailure(message, ALERT_LOG);
  process.exit(1);
});
