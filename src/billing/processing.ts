import type Database from "better-sqlite3";
import { parseProcessingAllowanceTerms, sha256, usageMonth,
  type ProcessingAllowanceTerms } from "./credit-terms";
import { PlanLimitExceededError } from "./plans";

const exhaustedSinceKey = "processing_allowance_exhausted_since";
const notice80Prefix = "processing_allowance_80_notice_";
const notice100Key = "processing_allowance_100_notice_month";
const DAY_MS = 86_400_000;

export function processingUsage(db: Database.Database, org: number, now: Date) {
  return db.prepare(`SELECT COUNT(*) AS messages,COALESCE(SUM(attachments),0) AS attachments FROM intake_processing_usage
    WHERE organization_id=? AND month_utc=?`).get(org, usageMonth(now)) as { messages: number; attachments: number };
}

/** A missing pair of processing terms variables deliberately preserves legacy
 * unenforced behavior. A partially configured or malformed pair fails closed. */
export function configuredProcessingAllowanceTerms(env = process.env): ProcessingAllowanceTerms | null {
  if (env.BILLING_ENFORCEMENT !== "enforce" || env.RESTORE_DRILL === "1") return null;
  const raw = env.PROCESSING_ALLOWANCE_TERMS_JSON;
  const runtime = env.PROCESSING_ALLOWANCE_RUNTIME_JSON;
  if (!raw && !runtime) return null;
  const terms = parseProcessingAllowanceTerms(raw, runtime);
  if (!terms) throw new Error("Processing allowance terms are configured but invalid or their runtime hash does not match.");
  return terms;
}

export function nextProcessingReset(now: Date): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString();
}

export function widenedResumeLookback(defaultDays: number, exhaustedSince: string, now: Date): number {
  const since = Date.parse(exhaustedSince);
  if (!Number.isFinite(since)) return defaultDays;
  const days = Math.max(0, Math.ceil((now.getTime() - since) / DAY_MS)) + 1;
  return Math.max(defaultDays, days);
}

function setting(db: Database.Database, org: number, key: string): string {
  const row = db.prepare("SELECT value FROM organization_settings WHERE organization_id=? AND key=?").get(org, key) as { value: string } | undefined;
  return row?.value ?? "";
}
function setSetting(db: Database.Database, org: number, key: string, value: string): void {
  db.prepare(`INSERT INTO organization_settings(organization_id,key,value,updated_at) VALUES(?,?,?,datetime('now'))
    ON CONFLICT(organization_id,key) DO UPDATE SET value=excluded.value,updated_at=datetime('now')`).run(org, key, value);
}
function notify(db: Database.Database, org: number, message: string): void {
  db.prepare(`INSERT INTO notifications(organization_id,demo,staff_id,applicant_id,kind,message)
    VALUES(?,0,NULL,NULL,'billing_allowance',?)`).run(org, message);
}
function monthLabel(now: Date): string { return usageMonth(now).slice(0, 7); }
function resetLabel(now: Date): string { return `${nextProcessingReset(now).slice(0, 10)} 00:00 UTC`; }

function pinTerms(db: Database.Database, terms: ProcessingAllowanceTerms): void {
  const digest = sha256(JSON.stringify(terms, Object.keys(terms).sort()));
  const key = `processing_allowance_terms_sha256:${terms.version}`;
  db.prepare("INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO NOTHING").run(key, digest);
  const pinned = db.prepare("SELECT value FROM settings WHERE key=?").get(key) as { value: string } | undefined;
  if (!pinned || pinned.value !== digest) throw new Error(`Processing allowance terms version ${terms.version} changed after activation.`);
}

/** Persist the exhausted window and emit at most one 100% notice per org/month.
 * Call only inside the same immediate transaction as the relevant meter read. */
export function markProcessingExhausted(db: Database.Database, org: number, terms: ProcessingAllowanceTerms,
  used: { messages: number; attachments: number }, now: Date, meter: "messages" | "attachments" = "messages"): string {
  const reset = resetLabel(now);
  if (!setting(db, org, exhaustedSinceKey)) setSetting(db, org, exhaustedSinceKey, now.toISOString());
  const month = monthLabel(now);
  if (setting(db, org, notice100Key) !== month) {
    setSetting(db, org, notice100Key, month);
    const message = meter === "messages"
      ? `Your monthly email-processing allowance is exhausted: ${used.messages} of ${terms.monthlyMessages} messages used. Processing will resume automatically at the monthly reset on ${reset}. Messages remain in Gmail.`
      : used.attachments >= terms.monthlyAttachments
        ? `Your monthly attachment allowance is exhausted: ${used.attachments} of ${terms.monthlyAttachments} attachments used. Messages that need attachments remain in Gmail; processing will resume automatically at the monthly reset on ${reset}.`
        : `This message would exceed the monthly attachment allowance: ${used.attachments} of ${terms.monthlyAttachments} attachments are already used. The message remains in Gmail and processing will retry automatically at the monthly reset on ${reset}.`;
    notify(db, org, message);
  }
  return reset;
}

function maybeWarnAndExhaust(db: Database.Database, org: number, terms: ProcessingAllowanceTerms,
  used: { messages: number; attachments: number }, now: Date): void {
  const month = monthLabel(now);
  const meters = [
    { key: "messages", label: "email messages", used: used.messages, limit: terms.monthlyMessages },
    { key: "attachments", label: "attachments", used: used.attachments, limit: terms.monthlyAttachments },
  ];
  for (const meter of meters) {
    const key = `${notice80Prefix}${meter.key}`;
    if (meter.used >= Math.ceil(meter.limit * 0.8) && setting(db, org, key) !== month) {
      setSetting(db, org, key, month);
      notify(db, org, `You have used ${meter.used} of ${meter.limit} ${meter.label} in this UTC month (80% or more). The allowance resets on ${resetLabel(now)}.`);
    }
  }
  if (used.messages >= terms.monthlyMessages) {
    markProcessingExhausted(db, org, terms, used, now, "messages");
  } else if (used.attachments >= terms.monthlyAttachments) {
    markProcessingExhausted(db, org, terms, used, now, "attachments");
  }
}

/** Read durable denial state for the reset-window lookback. */
export function processingExhaustedSince(db: Database.Database, org: number): string {
  return setting(db, org, exhaustedSinceKey);
}

/** Intake-slot reservation, not settlement: counts every distinct message
 * accepted into the pipeline. The unique (org, UTC month, SHA-256(org:messageId))
 * slot is reserved in an immediate transaction; retry reuses the slot, and
 * changed attachment counts under that id remain an error. */
export function admitProcessing(db: Database.Database, org: number, messageId: string, attachments: number, now = new Date()): void {
  const terms = configuredProcessingAllowanceTerms();
  if (!terms) return;
  if (!messageId || !Number.isSafeInteger(attachments) || attachments < 0) throw new Error("Invalid processing intake");
  const denial = db.transaction((): PlanLimitExceededError | null => {
    pinTerms(db, terms);
    const month = usageMonth(now);
    const key = sha256(`${org}:${messageId}`);
    const prior = db.prepare(`SELECT attachments FROM intake_processing_usage WHERE organization_id=? AND month_utc=? AND message_sha256=?`)
      .get(org, month, key) as { attachments: number } | undefined;
    const used = processingUsage(db, org, now);
    if (prior) {
      if (prior.attachments !== attachments) throw new Error("Attachment count changed under existing message id");
      // Clear an earlier month's denial only after a message has an admitted
      // slot in the new month. Do not clear a current-month exhaustion marker.
      const since = setting(db, org, exhaustedSinceKey);
      if (since && Date.parse(since) < Date.parse(month) && used.messages < terms.monthlyMessages) {
        db.prepare("DELETE FROM organization_settings WHERE organization_id=? AND key=?").run(org, exhaustedSinceKey);
      }
      return null;
    }
    if (used.messages >= terms.monthlyMessages) {
      markProcessingExhausted(db, org, terms, used, now);
      return new PlanLimitExceededError("monthlyMessages", used.messages, terms.monthlyMessages);
    }
    if (attachments > terms.monthlyAttachments - used.attachments) {
      maybeWarnAndExhaust(db, org, terms, used, now);
      markProcessingExhausted(db, org, terms, used, now, "attachments");
      return new PlanLimitExceededError("monthlyAttachments", used.attachments, terms.monthlyAttachments);
    }
    db.prepare(`INSERT INTO intake_processing_usage(organization_id,month_utc,message_sha256,attachments) VALUES(?,?,?,?)`).run(org, month, key, attachments);
    const nextUsed = { messages: used.messages + 1, attachments: used.attachments + attachments };
    maybeWarnAndExhaust(db, org, terms, nextUsed, now);
    const since = setting(db, org, exhaustedSinceKey);
    if (since && Date.parse(since) < Date.parse(month)) {
      db.prepare("DELETE FROM organization_settings WHERE organization_id=? AND key=?").run(org, exhaustedSinceKey);
    }
    return null;
  }).immediate();
  if (denial) throw denial;
}

/** Case-count capacity is also a monthly hard limit. Keep those denials out of
 * poison-mail parking and retain the denial window so reset can widen the next
 * inbox poll. */
export function markMonthlyCaseLimit(db: Database.Database, org: number, used: number, limit: number, now = new Date()): void {
  db.transaction(() => {
    const month = monthLabel(now);
    if (!setting(db, org, exhaustedSinceKey)) setSetting(db, org, exhaustedSinceKey, now.toISOString());
    if (setting(db, org, notice100Key) !== month) {
      setSetting(db, org, notice100Key, month);
      notify(db, org, `Your monthly new-case allowance is reached: ${used} of ${limit} cases used. The message remains in Gmail and will retry after the UTC reset on ${resetLabel(now)}.`);
    }
  }).immediate();
}

export function processingExhaustionOutcome(db: Database.Database, org: number, now = new Date()): string | null {
  const terms = configuredProcessingAllowanceTerms();
  if (!terms) return null;
  return db.transaction(() => {
    pinTerms(db, terms);
    const used = processingUsage(db, org, now);
    // ONLY the message meter may stop the whole mailbox sync: when it is
    // full, every future message is unadmittable, so listing and fetching
    // would be pure waste. The attachment meter is deliberately per-message
    // (admitProcessing admits attachment-free mail past a full attachment
    // meter, and the operator notice says messages THAT NEED ATTACHMENTS
    // "remain in Gmail" while the rest keep processing) — gating the sync on
    // it too froze the entire inbox until the monthly reset (BH-10). Case
    // capacity is likewise per-message and never reaches this gate.
    if (used.messages < terms.monthlyMessages) return null;
    const reset = markProcessingExhausted(db, org, terms, used, now, "messages");
    return `The monthly email-processing allowance is exhausted (${used.messages} of ${terms.monthlyMessages} messages). Mail remains in Gmail; processing resumes automatically at ${reset}.`;
  }).immediate();
}
