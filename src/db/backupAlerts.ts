/**
 * Backup alerting — a backup nobody notices failing is not a backup.
 *
 * Failures go to stderr (supervisor/cron mail), a line in the alert log, and,
 * when BACKUP_ALERT_WEBHOOK is set, an HTTPS POST. Nothing here ever throws:
 * an alerting problem must not mask the backup result, so notification
 * outcomes are reported separately from (and never change) the backup result.
 *
 * Webhook delivery reporting rules:
 * - Only a 2xx response counts as delivered; any other HTTP status is a
 *   notification failure (the numeric status itself is safe to log).
 * - The webhook URL is a secret-bearing value (it commonly embeds a token),
 *   so it — and tokens, and raw exception messages/causes that may contain
 *   them — are never logged. Failures are reported by category only:
 *   HTTP status, timeout, or network error.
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

/** Notification outcome, kept strictly separate from the backup result. */
export type WebhookNotifyResult =
  | { delivered: true; status: number }
  | { delivered: false; reason: "http_status"; status: number }
  | { delivered: false; reason: "timeout" | "network_error" | "invalid_url" | "not_configured" };

/**
 * POST one alert payload to BACKUP_ALERT_WEBHOOK. Never throws and never logs
 * the URL, any token in it, or a raw exception message/cause (fetch errors
 * routinely embed the request URL). Only the HTTP status number, or a coarse
 * failure category, is ever reported.
 */
export async function notifyWebhook(payload: Record<string, unknown>): Promise<WebhookNotifyResult> {
  const url = (process.env.BACKUP_ALERT_WEBHOOK ?? "").trim();
  if (!url) return { delivered: false, reason: "not_configured" };
  if (!/^https:\/\//i.test(url)) {
    log("backup alert webhook failed: configured URL is not HTTPS; notification not sent", "warn");
    return { delivered: false, reason: "invalid_url" };
  }
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(5_000),
    });
    if (response.status < 200 || response.status >= 300) {
      log(`backup alert webhook failed: endpoint responded HTTP ${response.status}`, "warn");
      return { delivered: false, reason: "http_status", status: response.status };
    }
    return { delivered: true, status: response.status };
  } catch (error) {
    const name = (error as { name?: unknown })?.name;
    if (name === "TimeoutError" || name === "AbortError") {
      log("backup alert webhook failed: request timed out", "warn");
      return { delivered: false, reason: "timeout" };
    }
    // Deliberately NOT (error as Error).message: fetch failures embed the
    // request URL, which carries the webhook token.
    log("backup alert webhook failed: network error", "warn");
    return { delivered: false, reason: "network_error" };
  }
}

export function alertBackupFailure(message: string, logFile = path.resolve(process.env.BACKUP_DIR || "./backups", "backup-alerts.log")): void {
  append(logFile, `FAILURE ${message}`);
  log(`backup-failure ${message.slice(0, 300)}`, "error");
  void notifyWebhook({ event: "backup_failed", message, at: new Date().toISOString() });
}

export function alertBackupSuccess(file: string, bytes: number): void {
  void notifyWebhook({ event: "backup_ok", file: path.basename(file), bytes, at: new Date().toISOString() });
}
