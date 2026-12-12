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

const MAILBOX_POLL_INTERVAL_MS = 60_000;
const MAILBOX_STALE_AFTER_MS = 15 * MAILBOX_POLL_INTERVAL_MS;

function syncReason(error: string): string {
  const normalized = error.toLowerCase();
  if (/invalid_grant|revok|expired|unauthori[sz]ed|401/.test(normalized)) return "Provider authorization may be expired or revoked; reconnect and verify consent.";
  if (/scope|insufficient|permission|403/.test(normalized)) return "Provider access may be missing required scopes; review OAuth consent and granted permissions.";
  if (/timeout|timed out|econn|network|fetch failed/.test(normalized)) return "Provider/network request failed; check connectivity and retry policy.";
  return "A mailbox sync error is recorded; inspect the tenant's private connection details.";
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
    migrationCurrent = version >= 4 && required.every((table) => present.has(table)) &&
      ["last_sync_attempt_at", "last_sync_success_at"].every((column) =>
        (db.prepare("PRAGMA table_info(organization_mail_connections)").all() as Array<{ name: string }>).some((row) => row.name === column));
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

  try {
    const organizations = db.prepare(`SELECT o.id, o.suspended_at,
        COALESCE(p.web_form_enabled, 0) AS web_form_enabled,
        c.address, c.client_id, c.client_secret, c.refresh_token, c.disabled,
        c.last_sync_attempt_at, c.last_sync_success_at, c.last_sync_error, c.last_sync_error_at
      FROM organizations o
      LEFT JOIN onboarding_progress p ON p.organization_id=o.id
      LEFT JOIN organization_mail_connections c ON c.organization_id=o.id
      ORDER BY o.id`).all() as Array<{
        id: number; suspended_at: string | null; web_form_enabled: number;
        address: string | null; client_id: string | null; client_secret: string | null;
        refresh_token: string | null; disabled: string | null;
        last_sync_attempt_at: string | null; last_sync_success_at: string | null;
        last_sync_error: string | null; last_sync_error_at: string | null;
      }>;
    const envClientSecret = (env.GOOGLE_CLIENT_SECRET ?? env.GMAIL_OAUTH_CLIENT_SECRET ?? "").trim();
    const mailboxEnvConfigured = Boolean(
      env.GMAIL_ADDRESS?.trim() || env.GMAIL_OAUTH_CLIENT_ID?.trim() || env.GMAIL_OAUTH_REFRESH_TOKEN?.trim()
    );
    const evaluated: Array<{ status: ReadinessStatus; expected: boolean }> = [];

    for (const org of organizations) {
      const prefix = `organization #${org.id}`;
      if (org.suspended_at) {
        append(checks, `mailbox_sync_org_${org.id}`, { status: "WARN", detail: `${prefix} is suspended; mailbox polling is skipped and this tenant is not treated as healthy or as an active sync failure.` });
        evaluated.push({ status: "WARN", expected: false });
        continue;
      }
      if (org.disabled === "1" || org.disabled === "true") {
        append(checks, `mailbox_sync_org_${org.id}`, { status: "WARN", detail: `${prefix} mailbox is explicitly paused/disabled; it is not counted as an expected active poll.` });
        evaluated.push({ status: "WARN", expected: false });
        continue;
      }

      const configured = Boolean(org.address?.trim() && org.client_id?.trim() &&
        (org.client_secret?.trim() || envClientSecret) && org.refresh_token?.trim());
      const hasConnectionRow = org.address !== null || org.client_id !== null || org.refresh_token !== null || org.client_secret !== null;
      if (!configured) {
        if (!hasConnectionRow && org.web_form_enabled) {
          append(checks, `mailbox_sync_org_${org.id}`, { status: "PASS", detail: `${prefix} has no mailbox and has explicitly selected API/web-form intake.` });
          evaluated.push({ status: "PASS", expected: false });
        } else if (!hasConnectionRow) {
          append(checks, `mailbox_sync_org_${org.id}`, { status: "WARN", detail: `${prefix} has no configured mailbox and no explicit API/web-form intake selection.` });
          evaluated.push({ status: "WARN", expected: false });
        } else {
          const status: ReadinessStatus = critical && !org.web_form_enabled ? "FAIL" : "WARN";
          append(checks, `mailbox_sync_org_${org.id}`, { status, detail: `${prefix} has an incomplete mailbox connection; authorization is not verified${org.web_form_enabled ? " (API/web-form intake is selected)" : ""}. Complete the tenant's OAuth connection or explicitly choose another intake.` });
          evaluated.push({ status, expected: !org.web_form_enabled });
        }
        continue;
      }

      const attemptAt = org.last_sync_attempt_at ? Date.parse(org.last_sync_attempt_at) : NaN;
      const successAt = org.last_sync_success_at ? Date.parse(org.last_sync_success_at) : NaN;
      const errorAt = org.last_sync_error_at ? Date.parse(org.last_sync_error_at) : NaN;
      const error = (org.last_sync_error ?? "").trim();
      const successIsValid = Number.isFinite(successAt) && successAt <= now.getTime() + 5 * 60_000;
      const attemptIsValid = Number.isFinite(attemptAt) && attemptAt <= now.getTime() + 5 * 60_000 &&
        (!successIsValid || attemptAt >= successAt);
      const fresh = successIsValid && now.getTime() - successAt <= MAILBOX_STALE_AFTER_MS;
      const healthy = !error && attemptIsValid && fresh;
      const status: ReadinessStatus = healthy ? "PASS" : critical ? "FAIL" : "WARN";
      const attemptDetail = attemptIsValid ? new Date(attemptAt).toISOString() : org.last_sync_attempt_at ? "invalid/future timestamp" : "not recorded";
      const successDetail = successIsValid ? new Date(successAt).toISOString() : org.last_sync_success_at ? "invalid/future timestamp" : "not recorded";
      const errorAtDetail = Number.isFinite(errorAt) && errorAt <= now.getTime() + 5 * 60_000
        ? new Date(errorAt).toISOString() : org.last_sync_error_at ? "invalid/future timestamp" : "not recorded";
      const reason = error ? ` Last error at: ${errorAtDetail}; reason: ${syncReason(error)}`
        : !attemptIsValid ? " Last attempt is unknown or has an invalid/future timestamp."
        : !successIsValid ? " No valid successful sync is recorded."
        : !fresh ? " Last successful sync is stale beyond the 15-minute grace."
        : "";
      append(checks, `mailbox_sync_org_${org.id}`, {
        status,
        detail: `${prefix} mailbox connection is configured (credentials are not provider-verified). Last attempt: ${attemptDetail}; last success: ${successDetail}; expected poll interval: ${MAILBOX_POLL_INTERVAL_MS / 1000} seconds; stale grace: ${MAILBOX_STALE_AFTER_MS / 60_000} minutes; pending/backoff state: not persisted.${reason}`,
      });
      evaluated.push({ status, expected: true });
    }

    const expected = evaluated.filter((row) => row.expected);
    const aggregateStatus: ReadinessStatus = expected.some((row) => row.status === "FAIL")
      ? "FAIL" : expected.some((row) => row.status === "WARN")
        ? (critical ? "FAIL" : "WARN") : expected.length ? "PASS"
          : evaluated.some((row) => row.status === "WARN") ? "WARN" : "PASS";
    append(checks, "mailbox_sync", {
      status: aggregateStatus,
      detail: expected.length
        ? `${expected.length} active mailbox connection(s) evaluated independently; one healthy tenant cannot mask another tenant's sync failure.`
        : organizations.length ? "No active mailbox connection requires polling; see per-organization intake, suspension, and pause states." : "No organizations exist, so no tenant mailbox can be evaluated.",
    });

    if (mailboxEnvConfigured && !organizations.some((org) => org.address?.trim() && org.refresh_token?.trim())) {
      append(checks, "mailbox_environment_config", { status: "WARN", detail: "Installation-level Gmail environment values exist without a persisted organization connection; they are not treated as tenant authorization or healthy sync evidence. Adopt/configure the mailbox for its owner explicitly." });
    }
  } catch {
    append(checks, "mailbox_sync", { status: critical ? "FAIL" : "WARN", detail: "Organization mailbox connection state could not be verified." });
  }

  return { checks, exitCode: checks.some((check) => check.status === "FAIL") ? 1 : 0 };
}

export function formatReadinessReport(report: ReadinessReport): string {
  return report.checks.map((check) => `${check.status} ${check.name} — ${check.detail}`).join("\n");
}
