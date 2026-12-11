/**
 * `npm run backup` — a consistent encrypted SQLite snapshot, optionally copied
 * to a dedicated rclone off-host prefix, then pruned by the approved retention.
 * The database contains all customer cases and documents; plaintext backups
 * are never written or retained.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { loadConfig } from "../config";
import { openDb } from "../db/db";
import { alertBackupFailure, alertBackupSuccess } from "../db/backupAlerts";
import { pruneLocalBackups } from "../ops/backupRetention";
import { encryptBackupFile, parseBackupEncryptionKey, type BackupFileManifest } from "../util/backupCrypto";

const cfg = loadConfig();
const dbFile = path.resolve(cfg.dbPath);
const outDir = path.resolve(process.env.BACKUP_DIR || "./backups");
const production = process.env.NODE_ENV === "production" || process.env.BILLING_ENFORCEMENT === "enforce";
const alertLog = path.join(outDir, "backup-alerts.log");

function atomicJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`);
  const fd = fs.openSync(temporary, "wx", 0o600);
  try {
    fs.writeFileSync(fd, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    fs.fsyncSync(fd);
  } catch (error) {
    try { fs.unlinkSync(temporary); } catch { /* best effort */ }
    throw error;
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(temporary, file);
  } catch (error) {
    try { fs.unlinkSync(temporary); } catch { /* best effort */ }
    throw error;
  }
}

function retentionDays(): number {
  const raw = Number(process.env.BACKUP_RETENTION_DAYS ?? 30);
  if (!Number.isInteger(raw) || raw < 1 || raw > 3650) throw new Error("BACKUP_RETENTION_DAYS must be an integer from 1 to 3650.");
  return raw;
}

function dedicatedRemoteTarget(): string {
  let target = process.env.BACKUP_REMOTE_TARGET?.trim() ?? "";
  while (target.endsWith("/")) target = target.slice(0, -1);
  if (!target) return "";
  const separator = target.indexOf(":");
  const remoteName = separator > 0 ? target.slice(0, separator).trim() : "";
  const remotePath = separator > 0 ? target.slice(separator + 1) : "";
  const safeRemoteName = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(remoteName);
  const safePath = remotePath.length > 0 && !remotePath.startsWith("/") && !remotePath.includes("\\") &&
    remotePath.split("/").every((part) => part.length > 0 && part !== "." && part !== "..");
  if (!safeRemoteName || !safePath) {
    throw new Error("BACKUP_REMOTE_TARGET must be a named rclone remote plus a non-root, backup-only path without dot segments.");
  }
  return target;
}

function rclone(args: string[]): boolean {
  try {
    const result = spawnSync("rclone", args, { stdio: "ignore", timeout: 10 * 60_000, windowsHide: true });
    return result.status === 0 && !result.error;
  } catch { return false; }
}

async function main(): Promise<void> {
  if (!fs.existsSync(dbFile)) throw new Error("Database file does not exist.");
  const key = parseBackupEncryptionKey(process.env.BACKUP_ENCRYPTION_KEY);
  const keepDays = retentionDays();
  const remoteBase = dedicatedRemoteTarget();
  fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const outDirStat = fs.lstatSync(outDir);
  if (!outDirStat.isDirectory() || outDirStat.isSymbolicLink()) {
    throw new Error("Backup output path must be a private directory, not a symlink.");
  }
  fs.chmodSync(outDir, 0o700);

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const baseName = `email-sorter-${stamp}.sqlite`;
  const plaintextPath = path.join(outDir, `.${baseName}.${process.pid}.tmp`);
  const encryptedPath = path.join(outDir, `${baseName}.enc`);
  const manifestPath = `${encryptedPath}.manifest.json`;
  let db: ReturnType<typeof openDb> | undefined;
  try {
    // SQLite's online backup API provides a consistent snapshot while the
    // service is writing. Originals and configuration are all in this file.
    db = openDb(cfg.dbPath);
    const priorUmask = process.umask(0o077);
    try { await db.backup(plaintextPath); }
    finally { process.umask(priorUmask); }
    fs.chmodSync(plaintextPath, 0o600);
    db.close();
    db = undefined;

    const encrypted: BackupFileManifest = await encryptBackupFile(plaintextPath, encryptedPath, key);
    const manifest = { ...encrypted, completed_at: new Date().toISOString(), encrypted: true };
    try {
      atomicJson(manifestPath, manifest);
    } catch (error) {
      try { fs.unlinkSync(encryptedPath); } catch { /* do not leave an unusable partial backup */ }
      throw error;
    }
    const size = fs.statSync(encryptedPath).size;

    let offsiteCopied = false;
    if (remoteBase) {
      const remoteFile = `${remoteBase}/${path.basename(encryptedPath)}`;
      offsiteCopied = rclone(["copyto", encryptedPath, remoteFile]) &&
        rclone(["copyto", manifestPath, `${remoteFile}.manifest.json`]);
      if (!offsiteCopied) console.error("backup: off-host copy failed; local encrypted backup kept; readiness will remain blocked.");
    } else {
      console.error("backup: WARN — BACKUP_REMOTE_TARGET is not configured; no off-host copy was made.");
    }

    let retentionOk = pruneLocalBackups(outDir, keepDays);
    if (!retentionOk) console.error("backup: local retention cleanup failed; inspect backup storage permissions.");
    if (remoteBase && offsiteCopied) {
      // BACKUP_REMOTE_TARGET must be a dedicated backup-only prefix. rclone
      // applies the same age window to encrypted files and their sidecars.
      const remoteRetentionOk = rclone(["delete", "--min-age", `${keepDays}d`, remoteBase]);
      retentionOk = retentionOk && remoteRetentionOk;
      if (!remoteRetentionOk) console.error("backup: remote retention command failed; inspect private operator logs.");
    } else if (production) {
      retentionOk = false;
    }

    atomicJson(path.join(outDir, "last-success.json"), {
      completed_at: new Date().toISOString(),
      file: path.basename(encryptedPath),
      encrypted: true,
      offsite_copied: offsiteCopied,
      retention_ok: retentionOk,
      retention_days: keepDays,
    });
    console.log(`backup: encrypted SQLite snapshot written (${(size / 1024).toFixed(0)} KB); off-host=${offsiteCopied ? "confirmed" : "not confirmed"}; retention=${retentionOk ? "ok" : "needs attention"}`);
    if (production && (!offsiteCopied || !retentionOk)) {
      alertBackupFailure("Encrypted snapshot is local, but required off-host copy or retention was not confirmed.", alertLog);
      process.exitCode = 1;
    } else {
      alertBackupSuccess(encryptedPath, size);
    }
  } finally {
    try { db?.close(); } catch { /* closed if backup completed */ }
    try { fs.unlinkSync(plaintextPath); } catch { /* remove sensitive plaintext snapshot */ }
  }
}

main().catch(() => {
  const safeMessage = "Backup failed; inspect private operator logs. No plaintext backup was retained.";
  console.error(`backup: ${safeMessage}`);
  alertBackupFailure(safeMessage, alertLog);
  process.exitCode = 1;
});
