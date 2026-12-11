import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";

export type ReadinessStatus = "PASS" | "WARN" | "FAIL";
export interface ReadinessCheck { name: string; status: ReadinessStatus; detail: string }
export interface ReadinessReport { checks: ReadinessCheck[]; exitCode: 0 | 1 }

function keyIs32Bytes(value: string | undefined): boolean {
  const input = value?.trim();
  if (!input) return false;
  if (/^[0-9a-fA-F]{64}$/.test(input)) return true;
  const decoded = Buffer.from(input, "base64");
  return decoded.length === 32 && decoded.toString("base64") === input;
}

function append(checks: ReadinessCheck[], name: string, check: Omit<ReadinessCheck, "name">): void {
  checks.push({ name, ...check });
}

/** Private CLI/readiness report. Never mount this result on a public endpoint. */
export function evaluateReadiness(input: {
  db: Database.Database;
  env: NodeJS.ProcessEnv;
  backupDir?: string;
  now?: Date;
}): ReadinessReport {
  const { db, env } = input;
  const now = input.now ?? new Date();
  const checks: ReadinessCheck[] = [];
  const enforcement = env.BILLING_ENFORCEMENT?.trim() || "off";
  const enforce = enforcement === "enforce";
  const production = env.NODE_ENV === "production";
  const critical = enforce || production;

  let dbWritable = false;
  try {
    const key = `readiness_probe_${randomUUID().replace(/-/g, "")}`;
    db.transaction(() => {
      db.prepare("INSERT INTO settings (key,value) VALUES (?, 'ok')").run(key);
      const row = db.prepare("SELECT value FROM settings WHERE key=?").get(key) as { value: string } | undefined;
      if (row?.value !== "ok") throw new Error("probe mismatch");
      db.prepare("DELETE FROM settings WHERE key=?").run(key);
    })();
    dbWritable = true;
  } catch { dbWritable = false; }
  append(checks, "database_writable", { status: dbWritable ? "PASS" : "FAIL", detail: dbWritable ? "Database write/read/rollback probe succeeded." : "Database could not complete a private write/read probe." });

  let migrationCurrent = false;
  try {
    const version = Number(db.pragma("user_version", { simple: true }));
    const required = ["organizations", "billing_subscriptions", "onboarding_progress", "inbound_attachments", "ai_usage_events"];
    const present = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map((row) => row.name));
    migrationCurrent = version >= 2 && required.every((table) => present.has(table));
  } catch { migrationCurrent = false; }
  append(checks, "migrations_current", { status: migrationCurrent ? "PASS" : "FAIL", detail: migrationCurrent ? "Required schema version and readiness tables are present." : "Required schema version or tables are missing; apply the application migrations." });

  let publicHttps = false;
  try {
    const raw = env.PUBLIC_APP_URL?.trim();
    if (!raw) throw new Error("missing");
    const url = new URL(raw);
    publicHttps = url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash;
  } catch { publicHttps = false; }
  append(checks, "public_url_https", { status: publicHttps ? "PASS" : critical ? "FAIL" : "WARN", detail: publicHttps ? "Configured public application URL uses HTTPS and has no credentials/query/fragment." : "A clean HTTPS PUBLIC_APP_URL is not configured." });

  const billingKeyValid = keyIs32Bytes(env.BILLING_ENCRYPTION_KEY);
  append(checks, "billing_encryption_key", { status: billingKeyValid ? "PASS" : enforce ? "FAIL" : "WARN", detail: billingKeyValid ? "Billing encryption key is present and has the required format." : enforce ? "Enforcement is on but the billing encryption key is missing or invalid." : "Billing encryption is not ready; enforcement must remain off until a valid key is configured." });

  const enforcementValid = ["off", "observe", "enforce"].includes(enforcement);
  append(checks, "billing_enforcement", {
    status: !enforcementValid ? "FAIL" : enforcement === "enforce" ? "PASS" : "WARN",
    detail: !enforcementValid ? "Billing enforcement mode is invalid." : enforcement === "enforce" ? "Billing enforcement is enabled." : enforcement === "observe" ? "Observe mode does not block expired access." : "Billing enforcement is off; paid-access checks are not enforced.",
  });
  if (enforce) {
    const paystackConfigured = Boolean(env.PAYSTACK_SECRET_KEY?.trim());
    append(checks, "billing_provider_config", { status: paystackConfigured ? "PASS" : "FAIL", detail: paystackConfigured ? "Provider secret is configured." : "Enforcement is on but the payment-provider secret is missing." });
  }

  const backupDir = path.resolve(input.backupDir ?? env.BACKUP_DIR ?? "./backups");
  let backupReady = false;
  let backupDetail = "No successful backup manifest was found.";
  try {
    const markerPath = path.join(backupDir, "last-success.json");
    const marker = JSON.parse(fs.readFileSync(markerPath, "utf8")) as { completed_at?: string; file?: string; encrypted?: boolean; offsite_copied?: boolean; retention_ok?: boolean };
    const completedAt = Date.parse(marker.completed_at ?? "");
    const fresh = Number.isFinite(completedAt) && now.getTime() - completedAt <= 26 * 60 * 60_000 && completedAt <= now.getTime() + 5 * 60_000;
    const fileSafe = Boolean(marker.file && path.basename(marker.file) === marker.file);
    const backupFilePresent = fileSafe && fs.existsSync(path.join(backupDir, marker.file!)) && fs.existsSync(path.join(backupDir, `${marker.file}.manifest.json`));
    backupReady = fresh && backupFilePresent && marker.encrypted === true && marker.offsite_copied === true && marker.retention_ok === true;
    backupDetail = backupReady
      ? "A recent encrypted backup exists, its off-host copy was confirmed, and retention completed."
      : !fresh ? "The last successful backup is missing or older than 26 hours." : !backupFilePresent ? "The backup file or its encryption manifest is missing." : !marker.encrypted ? "The most recent backup was not encrypted." : !marker.offsite_copied ? "The most recent backup has no confirmed off-host copy." : "Backup retention did not complete.";
  } catch { /* keep one generic, secret-safe result */ }
  append(checks, "last_successful_backup", { status: backupReady ? "PASS" : critical ? "FAIL" : "WARN", detail: backupDetail });

  let mailboxConnected = false;
  let webFormChosen = false;
  let lastSync = "";
  let syncError = "";
  try {
    const count = (db.prepare("SELECT COUNT(*) AS n FROM organization_mailbox_connections WHERE active=1").get() as { n: number }).n;
    mailboxConnected = count > 0 || Boolean(env.GMAIL_ADDRESS && env.GMAIL_OAUTH_CLIENT_ID && env.GMAIL_OAUTH_CLIENT_SECRET && env.GMAIL_OAUTH_REFRESH_TOKEN);
    webFormChosen = (db.prepare("SELECT COUNT(*) AS n FROM onboarding_progress WHERE web_form_enabled=1").get() as { n: number }).n > 0;
    const getSetting = (key: string) => (db.prepare("SELECT value FROM settings WHERE key=?").get(key) as { value: string } | undefined)?.value ?? "";
    lastSync = getSetting("gmail_last_sync_at");
    syncError = getSetting("gmail_last_error");
    if (!mailboxConnected && webFormChosen) {
      append(checks, "mailbox_sync", { status: "PASS", detail: "No mailbox is selected; a workspace has explicitly selected API/web-form intake." });
    } else if (!mailboxConnected) {
      append(checks, "mailbox_sync", { status: "WARN", detail: "No mailbox is connected and no workspace has selected API/web-form intake." });
    } else {
      const syncAt = Date.parse(lastSync);
      const fresh = Number.isFinite(syncAt) && now.getTime() - syncAt <= 15 * 60_000 && syncAt <= now.getTime() + 5 * 60_000;
      const ok = fresh && !syncError;
      append(checks, "mailbox_sync", { status: ok ? "PASS" : critical ? "FAIL" : "WARN", detail: ok ? "A successful mailbox sync was recorded within the last 15 minutes." : syncError ? "The mailbox reports a sync error." : "The last successful mailbox sync is missing or older than 15 minutes." });
    }
  } catch {
    append(checks, "mailbox_sync", { status: critical ? "FAIL" : "WARN", detail: "Mailbox connection state could not be verified." });
  }

  return { checks, exitCode: checks.some((check) => check.status === "FAIL") ? 1 : 0 };
}

export function formatReadinessReport(report: ReadinessReport): string {
  return report.checks.map((check) => `${check.status} ${check.name} — ${check.detail}`).join("\n");
}
