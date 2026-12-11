/**
 * Backup alerting — a backup nobody notices failing is not a backup.
 *
 * Failures go to stderr (supervisor/cron mail), a line in the alert log, and,
 * when BACKUP_ALERT_WEBHOOK is set, an HTTPS POST. Nothing here ever throws:
 * an alerting problem must not mask the backup result.
 */
import * as fs from "fs";
import * as path from "path";
import { log } from "../util/log";

function append(target: string, line: string): void {
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.appendFileSync(target, `${new Date().toISOString()} ${line}\n`, { mode: 0o600 });
  } catch { /* the stderr line below still exists */ }
}

async function notify(payload: Record<string, unknown>): Promise<void> {
  const url = (process.env.BACKUP_ALERT_WEBHOOK ?? "").trim();
  if (!url || !/^https:\/\//i.test(url)) return;
  try {
    await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(5_000),
    });
  } catch (error) {
    log(`backup alert webhook failed: ${(error as Error).message.slice(0, 200)}`, "warn");
  }
}

export function alertBackupFailure(message: string, logFile = path.resolve(process.env.BACKUP_DIR || "./backups", "backup-alerts.log")): void {
  append(logFile, `FAILURE ${message}`);
  log(`backup-failure ${message.slice(0, 300)}`, "error");
  void notify({ event: "backup_failed", message, at: new Date().toISOString() });
}

export function alertBackupSuccess(file: string, bytes: number): void {
  void notify({ event: "backup_ok", file: path.basename(file), bytes, at: new Date().toISOString() });
}
