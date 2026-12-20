/**
 * Owner-only Gmail alert for a failed staging backup.
 *
 * This module is intentionally standalone from the backup CLI: systemd starts
 * the sender through OnFailure=, so an alert is attempted even when Node/the
 * backup process fails before its own in-process alerting code can run. The
 * sender uses the already-maintained googleapis client with a separate
 * Desktop OAuth grant whose only scope is gmail.send.
 *
 * Safety rules enforced here:
 * - sender and recipient are both the fixed owner address;
 * - the credential file must contain exactly the gmail.send scope;
 * - credential contents, authorization codes and raw provider errors are
 *   never returned or logged (only coarse categories/statuses);
 * - attempts are time-bounded, retries are limited to failures that are
 *   known not to have been accepted by Gmail, and a lock plus persistent
 *   suppression state prevents duplicate-alert storms;
 * - this function never throws. A delivery failure is therefore reported as
 *   data and cannot replace or hide the backup service's own failed result.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { log } from "../util/log";
import { readPrivateJsonFile, SecureJsonFileError, writePrivateJsonFileAtomically } from "./secureJsonFile";

export const BACKUP_ALERT_OWNER_EMAIL = "darrelochimi@gmail.com" as const;
export const GMAIL_SEND_SCOPE = "https://www.googleapis.com/auth/gmail.send" as const;
export const DEFAULT_BACKUP_ALERT_CREDENTIALS_FILE = "/etc/ars/backup-alert-gmail.json";
export const DEFAULT_BACKUP_ALERT_STATE_FILE = "/opt/ars/runtime/backup-alert-email-state.json";
export const DEFAULT_BACKUP_ALERT_SERVICE_UNIT = "ars-backup.service";

const DUPLICATE_WINDOW_MS = 24 * 60 * 60 * 1000;
const SUCCESS_COOLDOWN_MS = 15 * 60 * 1000;
const FAILURE_COOLDOWN_MS = 5 * 60 * 1000;
const LOCK_STALE_MS = 2 * 60 * 1000;
const DEFAULT_ATTEMPT_TIMEOUT_MS = 8 * 1000;
const DEFAULT_OVERALL_TIMEOUT_MS = 25 * 1000;
const DEFAULT_MAX_ATTEMPTS = 3;

export interface BackupAlertGmailCredentials {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  scope: string;
  intendedAccountEmail?: string;
}

export interface BackupFailureIncident {
  unit?: string;
  result?: string;
  exitStatus?: number;
  invocationId?: string;
  occurredAt?: Date;
  hostname?: string;
}

export type BackupFailureEmailFailureReason =
  | "not_configured"
  | "insecure_credentials"
  | "invalid_credentials"
  | "unexpected_scope"
  | "account_mismatch"
  | "state_unavailable"
  | "auth_rejected"
  | "rate_limited"
  | "transient_rejected"
  | "ambiguous_outcome"
  | "provider_rejected"
  | "deadline_exceeded"
  | "internal_error";

export type BackupFailureEmailSuppressionReason =
  | "duplicate_suppressed"
  | "cooldown_suppressed"
  | "failure_cooldown_suppressed"
  | "in_progress_suppressed";

export type BackupFailureEmailResult =
  | { delivered: true; attempts: number; providerMessageId: string | null }
  | { delivered: false; suppressed: true; reason: BackupFailureEmailSuppressionReason; attempts: 0 }
  | { delivered: false; suppressed: false; reason: BackupFailureEmailFailureReason | "dry_run"; attempts: number; status?: number };

export interface BackupFailureEmailDeps {
  credentialsFile?: string;
  stateFile?: string;
  sendRaw?: (raw: string, credentials: BackupAlertGmailCredentials, timeoutMs: number) => Promise<unknown>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  attemptTimeoutMs?: number;
  overallTimeoutMs?: number;
  maxAttempts?: number;
  dryRun?: boolean;
}

interface CredentialFileShape {
  client_id?: unknown;
  clientId?: unknown;
  client_secret?: unknown;
  clientSecret?: unknown;
  refresh_token?: unknown;
  refreshToken?: unknown;
  scope?: unknown;
  intended_account_email?: unknown;
  account_email?: unknown;
  intendedAccountEmail?: unknown;
  accountEmail?: unknown;
}

interface AlertState {
  last_sent_at?: unknown;
  last_incident_hash?: unknown;
  last_attempt_at?: unknown;
  last_attempt_incident_hash?: unknown;
}

export function parseScopeSet(scope: string): string[] {
  return [...new Set(scope.trim().split(/\s+/).filter(Boolean))];
}

export function hasExactGmailSendScope(scope: unknown): scope is string {
  return typeof scope === "string" && parseScopeSet(scope).length === 1 && parseScopeSet(scope)[0] === GMAIL_SEND_SCOPE;
}

function cleanCredential(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

class BackupAlertConfigError extends Error {
  readonly reason: BackupFailureEmailFailureReason;

  constructor(reason: BackupFailureEmailFailureReason) {
    super("Backup-alert Gmail configuration is invalid.");
    this.name = "BackupAlertConfigError";
    this.reason = reason;
  }
}

export function loadBackupAlertGmailCredentials(file: string): BackupAlertGmailCredentials {
  let raw: CredentialFileShape;
  try {
    raw = readPrivateJsonFile<CredentialFileShape>(file);
  } catch (error) {
    if (error instanceof SecureJsonFileError) {
      if (error.code === "missing") throw new BackupAlertConfigError("not_configured");
      if (error.code === "insecure_permissions" || error.code === "not_regular_file" || error.code === "too_large") {
        throw new BackupAlertConfigError("insecure_credentials");
      }
    }
    throw new BackupAlertConfigError("invalid_credentials");
  }

  const clientId = cleanCredential(raw.client_id ?? raw.clientId);
  const clientSecret = cleanCredential(raw.client_secret ?? raw.clientSecret);
  const refreshToken = cleanCredential(raw.refresh_token ?? raw.refreshToken);
  const scope = typeof raw.scope === "string" ? raw.scope.trim() : "";
  if (!clientId || !clientSecret || !refreshToken || !scope) {
    throw new BackupAlertConfigError("invalid_credentials");
  }
  if (!hasExactGmailSendScope(scope)) {
    throw new BackupAlertConfigError("unexpected_scope");
  }

  const intendedRaw = raw.intended_account_email ?? raw.account_email ?? raw.intendedAccountEmail ?? raw.accountEmail;
  const intendedAccountEmail = typeof intendedRaw === "string" ? intendedRaw.trim().toLowerCase() : "";
  if (intendedAccountEmail && intendedAccountEmail !== BACKUP_ALERT_OWNER_EMAIL) {
    throw new BackupAlertConfigError("account_mismatch");
  }

  return {
    clientId,
    clientSecret,
    refreshToken,
    scope: GMAIL_SEND_SCOPE,
    ...(intendedAccountEmail ? { intendedAccountEmail } : {}),
  };
}

function safeToken(value: string | undefined, fallback: string): string {
  const clean = (value ?? "").trim();
  if (/[\u0000-\u0020\u007f]/.test(clean)) return fallback;
  return /^[A-Za-z0-9_.-]{1,128}$/.test(clean) ? clean : fallback;
}

function safeHostname(value: string | undefined): string {
  const clean = (value ?? "").trim();
  return /^[A-Za-z0-9._-]{1,100}$/.test(clean) ? clean : "unknown-host";
}

export function buildBackupFailureEmail(incident: BackupFailureIncident = {}): { raw: string; subject: string; text: string } {
  const occurredAt = incident.occurredAt instanceof Date && !Number.isNaN(incident.occurredAt.getTime())
    ? incident.occurredAt
    : new Date();
  const unit = safeToken(incident.unit, DEFAULT_BACKUP_ALERT_SERVICE_UNIT);
  const result = safeToken(incident.result, "unknown");
  const invocationId = safeToken(incident.invocationId, "unknown");
  const exitStatus = Number.isInteger(incident.exitStatus) && incident.exitStatus !== undefined && incident.exitStatus >= 0 && incident.exitStatus <= 255
    ? incident.exitStatus
    : "unknown";
  const subject = "[ARS staging] Backup failed — action required";
  const lines = [
    "Project AA staging backup failed.",
    "",
    `Time (UTC): ${occurredAt.toISOString()}`,
    `Service: ${unit}`,
    `Result: ${result}`,
    `Exit status: ${exitStatus}`,
    `Invocation ID: ${invocationId}`,
    `Host: ${safeHostname(incident.hostname ?? os.hostname())}`,
    "",
    "Inspect the service journal for the safe operator details:",
    `journalctl -u ${unit} -n 100 --no-pager`,
    "",
    "This alert was sent by the systemd OnFailure sender using a gmail.send-only grant.",
    "No backup contents, journal text, or credentials are included in this email.",
  ];
  const text = `${lines.join("\n")}\n`;
  const rawText = [
    `From: ${BACKUP_ALERT_OWNER_EMAIL}`,
    `To: ${BACKUP_ALERT_OWNER_EMAIL}`,
    `Subject: ${subject}`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=UTF-8",
    "",
    text,
  ].join("\r\n");
  return {
    raw: Buffer.from(rawText, "utf8").toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""),
    subject,
    text,
  };
}

function providerStatus(error: unknown): number {
  const candidate = error as { status?: unknown; code?: unknown; response?: { status?: unknown } };
  const raw = candidate?.status ?? candidate?.code ?? candidate?.response?.status;
  const status = typeof raw === "number" ? raw : typeof raw === "string" && /^\d{3}$/.test(raw) ? Number(raw) : 0;
  return Number.isInteger(status) && status >= 100 && status <= 599 ? status : 0;
}

function providerCode(error: unknown): string {
  const candidate = error as { code?: unknown; cause?: { code?: unknown }; response?: { data?: { error?: { errors?: Array<{ reason?: unknown }> } } }; errors?: Array<{ reason?: unknown }> };
  const direct = typeof candidate?.code === "string" ? candidate.code : "";
  const cause = typeof candidate?.cause?.code === "string" ? candidate.cause.code : "";
  const reason = candidate?.response?.data?.error?.errors?.[0]?.reason ?? candidate?.errors?.[0]?.reason;
  return `${direct} ${cause} ${typeof reason === "string" ? reason : ""}`.toLowerCase();
}

interface ClassifiedFailure {
  reason: BackupFailureEmailFailureReason;
  retryable: boolean;
  status?: number;
}

function classifyProviderFailure(error: unknown): ClassifiedFailure {
  const status = providerStatus(error);
  const code = providerCode(error);
  const name = (error as { name?: unknown })?.name;
  if (status === 401 || status === 403 || /(^|\s)(invalid_grant|invalid_client|unauthorized_client)(\s|$)/.test(code)) {
    return { reason: "auth_rejected", retryable: false, ...(status ? { status } : {}) };
  }
  if (status === 429 || /(^|\s)(ratelimitexceeded|userratelimitexceeded|rate_limit_exceeded)(\s|$)/.test(code)) {
    return { reason: "rate_limited", retryable: true, status: 429 };
  }
  if (status === 408) {
    return { reason: "transient_rejected", retryable: true, status };
  }
  // DNS/connect failures happen before dispatch and cannot have created a
  // message. Timeouts, resets and 5xx responses are ambiguous: Gmail may
  // already have accepted the message, so retrying could duplicate it.
  if (/(^|\s)(econnrefused|enotfound|eai_again)(\s|$)/.test(code)) {
    return { reason: "transient_rejected", retryable: true, ...(status ? { status } : {}) };
  }
  if (status >= 500 && status <= 599) {
    return { reason: "ambiguous_outcome", retryable: false, status };
  }
  if (name === "TimeoutError" || name === "AbortError") {
    return { reason: "ambiguous_outcome", retryable: false, ...(status ? { status } : {}) };
  }
  if (status >= 400 && status <= 499) {
    return { reason: "provider_rejected", retryable: false, status };
  }
  return { reason: "ambiguous_outcome", retryable: false, ...(status ? { status } : {}) };
}

async function sendWithGoogle(
  raw: string,
  credentials: BackupAlertGmailCredentials,
  timeoutMs: number,
): Promise<{ id?: unknown }> {
  // Existing maintained Google client (package.json: googleapis). The app's
  // mailbox client is not reused; this grant and credential file are separate.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { google } = require("googleapis") as typeof import("googleapis");
  const auth = new google.auth.OAuth2(credentials.clientId, credentials.clientSecret);
  auth.setCredentials({ refresh_token: credentials.refreshToken });
  const gmail = google.gmail({ version: "v1", auth, timeout: timeoutMs });
  const response = await gmail.users.messages.send({
    userId: "me",
    requestBody: { raw },
  });
  return { id: response?.data?.id };
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      const error = new Error("Provider request timed out.");
      error.name = "TimeoutError";
      reject(error);
    }, timeoutMs);
    void Promise.resolve(promise).then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error: unknown) => { clearTimeout(timer); reject(error); },
    );
  });
}

function readState(file: string): AlertState {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as AlertState;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function timestampMs(value: unknown): number {
  if (typeof value !== "string") return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function incidentHash(incident: BackupFailureIncident, nowMs: number): string {
  const stable = incident.invocationId?.trim()
    ? `invocation:${incident.invocationId.trim()}`
    : [
        incident.unit ?? DEFAULT_BACKUP_ALERT_SERVICE_UNIT,
        incident.result ?? "unknown",
        incident.exitStatus ?? "unknown",
        Math.floor(nowMs / 60_000).toString(),
      ].join("|");
  return createHash("sha256").update(stable).digest("hex");
}

interface LockHandle {
  fd: number;
  file: string;
}

function acquireStateLock(stateFile: string, nowMs: number): LockHandle | null {
  const lockFile = `${stateFile}.lock`;
  const directory = path.dirname(path.resolve(stateFile));
  try {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  } catch {
    throw new BackupAlertConfigError("state_unavailable");
  }

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(lockFile, "wx", 0o600);
      fs.writeFileSync(fd, `${process.pid} ${new Date(nowMs).toISOString()}\n`, "utf8");
      fs.fsyncSync(fd);
      return { fd, file: lockFile };
    } catch (error) {
      if ((error as { code?: unknown })?.code !== "EEXIST") {
        throw new BackupAlertConfigError("state_unavailable");
      }
      try {
        const stat = fs.statSync(lockFile);
        if (nowMs - stat.mtimeMs > LOCK_STALE_MS) {
          fs.unlinkSync(lockFile);
          continue;
        }
      } catch {
        throw new BackupAlertConfigError("state_unavailable");
      }
      return null;
    }
  }
  throw new BackupAlertConfigError("state_unavailable");
}

function releaseStateLock(lock: LockHandle): void {
  try { fs.closeSync(lock.fd); } catch { /* best effort */ }
  try { fs.unlinkSync(lock.file); } catch { /* stale-lock recovery handles leftovers */ }
}

function boundedPositive(value: number | undefined, fallback: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(1, Math.floor(value)));
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Send one backup-failure alert, or suppress it as a duplicate/cooldown.
 * This function never throws and never logs credential or provider-message
 * text. systemd's separate alert unit means a failure here cannot hide the
 * backup unit's failed result.
 */
export async function sendBackupFailureEmail(
  incident: BackupFailureIncident = {},
  deps: BackupFailureEmailDeps = {},
): Promise<BackupFailureEmailResult> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? defaultSleep;
  const random = deps.random ?? Math.random;
  const credentialsFile = deps.credentialsFile ?? process.env.BACKUP_ALERT_GMAIL_CREDENTIALS_FILE ?? DEFAULT_BACKUP_ALERT_CREDENTIALS_FILE;
  const stateFile = deps.stateFile ?? process.env.BACKUP_ALERT_GMAIL_STATE_FILE ?? DEFAULT_BACKUP_ALERT_STATE_FILE;
  const maxAttempts = boundedPositive(deps.maxAttempts, DEFAULT_MAX_ATTEMPTS, 5);
  const overallTimeoutMs = boundedPositive(deps.overallTimeoutMs, DEFAULT_OVERALL_TIMEOUT_MS, 60 * 1000);
  const configuredAttemptTimeoutMs = boundedPositive(deps.attemptTimeoutMs, DEFAULT_ATTEMPT_TIMEOUT_MS, 30 * 1000);
  const startedAt = now();
  let lock: LockHandle | null = null;

  try {
    const credentials = loadBackupAlertGmailCredentials(credentialsFile);
    lock = acquireStateLock(stateFile, startedAt);
    if (!lock) return { delivered: false, suppressed: true, reason: "in_progress_suppressed", attempts: 0 };

    const state = readState(stateFile);
    const hash = incidentHash(incident, startedAt);
    const lastSentAt = timestampMs(state.last_sent_at);
    const lastSentHash = typeof state.last_incident_hash === "string" ? state.last_incident_hash : "";
    const lastAttemptAt = timestampMs(state.last_attempt_at);

    if (lastSentHash === hash && lastSentAt > 0 && startedAt - lastSentAt < DUPLICATE_WINDOW_MS) {
      return { delivered: false, suppressed: true, reason: "duplicate_suppressed", attempts: 0 };
    }
    if (lastSentAt > 0 && startedAt - lastSentAt < SUCCESS_COOLDOWN_MS) {
      return { delivered: false, suppressed: true, reason: "cooldown_suppressed", attempts: 0 };
    }
    if (lastAttemptAt > 0 && startedAt - lastAttemptAt < FAILURE_COOLDOWN_MS && lastAttemptAt >= lastSentAt) {
      return { delivered: false, suppressed: true, reason: "failure_cooldown_suppressed", attempts: 0 };
    }

    if (deps.dryRun ?? process.env.BACKUP_ALERT_GMAIL_DRY_RUN === "1") {
      return { delivered: false, suppressed: false, reason: "dry_run", attempts: 0 };
    }

    const nextState: AlertState = {
      ...state,
      last_attempt_at: new Date(startedAt).toISOString(),
      last_attempt_incident_hash: hash,
    };
    try {
      writePrivateJsonFileAtomically(stateFile, nextState);
    } catch {
      return { delivered: false, suppressed: false, reason: "state_unavailable", attempts: 0 };
    }

    const email = buildBackupFailureEmail({ ...incident, occurredAt: incident.occurredAt ?? new Date(startedAt) });
    const sendRaw = deps.sendRaw ?? sendWithGoogle;
    let attempts = 0;
    let lastFailure = { reason: "internal_error" as BackupFailureEmailFailureReason, status: undefined as number | undefined };

    while (attempts < maxAttempts) {
      const elapsed = now() - startedAt;
      const remaining = overallTimeoutMs - elapsed;
      if (remaining <= 0) {
        return { delivered: false, suppressed: false, reason: "deadline_exceeded", attempts, ...(lastFailure.status ? { status: lastFailure.status } : {}) };
      }
      attempts += 1;
      const attemptTimeoutMs = Math.min(configuredAttemptTimeoutMs, remaining);
      try {
        const response = await withTimeout(
          Promise.resolve().then(() => sendRaw(email.raw, credentials, attemptTimeoutMs)),
          attemptTimeoutMs,
        );
        const providerMessageId = typeof response === "string"
          ? response
          : response && typeof response === "object" && "id" in response && typeof (response as { id?: unknown }).id === "string"
            ? (response as { id: string }).id
            : null;
        try {
          writePrivateJsonFileAtomically(stateFile, {
            ...nextState,
            last_attempt_at: new Date(now()).toISOString(),
            last_attempt_incident_hash: hash,
            last_sent_at: new Date(now()).toISOString(),
            last_incident_hash: hash,
          });
        } catch {
          log("backup failure email was sent but suppression state could not be updated", "warn");
        }
        return { delivered: true, attempts, providerMessageId };
      } catch (error) {
        const classified = classifyProviderFailure(error);
        lastFailure = { reason: classified.reason, status: classified.status };
        if (!classified.retryable || attempts >= maxAttempts) break;
        const elapsedAfterFailure = now() - startedAt;
        const remainingAfterFailure = overallTimeoutMs - elapsedAfterFailure;
        if (remainingAfterFailure <= 0) {
          return { delivered: false, suppressed: false, reason: "deadline_exceeded", attempts, ...(classified.status ? { status: classified.status } : {}) };
        }
        const backoff = Math.min(remainingAfterFailure, 500 * 2 ** (attempts - 1) + Math.floor(Math.max(0, Math.min(1, random())) * 250));
        if (backoff > 0) await sleep(backoff);
      }
    }

    return {
      delivered: false,
      suppressed: false,
      reason: lastFailure.reason,
      attempts,
      ...(lastFailure.status ? { status: lastFailure.status } : {}),
    };
  } catch (error) {
    if (error instanceof BackupAlertConfigError) {
      return { delivered: false, suppressed: false, reason: error.reason, attempts: 0 };
    }
    log("backup failure email sender encountered an internal error", "error");
    return { delivered: false, suppressed: false, reason: "internal_error", attempts: 0 };
  } finally {
    if (lock) releaseStateLock(lock);
  }
}
