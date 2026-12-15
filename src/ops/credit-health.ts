import type Database from "better-sqlite3";
import { usageMonth } from "../billing/credit-terms";

interface AlertPolicy {
  unknownCosts: number; agedMinutes: number; paymentFailures: number; pendingMinutes: number;
  escalateMinutes: number; repeatMinutes: number;
}
const keys: (keyof AlertPolicy)[] = ["unknownCosts", "agedMinutes", "paymentFailures", "pendingMinutes", "escalateMinutes", "repeatMinutes"];
export function alertPolicy(raw = process.env.AI_USAGE_ALERTS_JSON): AlertPolicy | null {
  if (!raw || raw.length > 2000) return null;
  try {
    const policy = JSON.parse(raw);
    return policy && Object.keys(policy).length === keys.length && keys.every(k => Number.isSafeInteger(policy[k]) && policy[k] >= 1 && policy[k] <= 1_000_000)
      ? policy : null;
  } catch { return null; }
}

/** No messages, provider ids, account secrets, reports or per-request input. */
export function usageHealth(db: Database.Database, now = new Date(), policy = alertPolicy()) {
  const count = (sql: string, ...params: unknown[]) => (db.prepare(sql).get(...params) as { n: number }).n;
  const before = (minutes: number) => new Date(now.getTime() - minutes * 60_000).toISOString();
  const unknown = count(`SELECT COUNT(*) AS n FROM ai_provider_budget_reservations WHERE status='unknown'`);
  const holds = count(`SELECT COUNT(*) AS n FROM ai_credit_reservations WHERE status IN ('active','uncertain')`);
  const aged = policy ? count(`SELECT COUNT(*) AS n FROM ai_credit_reservations WHERE status IN ('active','uncertain')
    AND datetime(created_at)<=datetime(?)`, before(policy.agedMinutes)) : null;
  const pending = policy ? count(`SELECT COUNT(*) AS n FROM ai_topup_orders WHERE status='pending' AND datetime(created_at)<=datetime(?)`, before(policy.pendingMinutes)) : null;
  // A failed notice/check stays in the journal forever; only unresolved or
  // recent failures are current exceptions. Terminal checkout outcomes are not
  // exceptions, and an aged terminal failure would otherwise alert forever.
  const recent = before(24 * 60);
  const checkoutFailures = count(`SELECT COUNT(*) AS n FROM ai_topup_orders o LEFT JOIN ai_topup_checks c ON c.order_id=o.id
    WHERE o.status='needs_review'
      OR (c.error_code IS NOT NULL AND c.next_check_at IS NOT NULL AND c.error_code NOT IN ('checkout_expired','checkout_failed','init_rejected'))
      OR EXISTS (SELECT 1 FROM ai_credit_payment_events e WHERE e.order_id=o.id AND (e.status='received'
        OR (e.status='failed' AND datetime(e.received_at)>=datetime(?))))
      OR EXISTS (SELECT 1 FROM ai_topup_cases a WHERE a.order_id=o.id AND a.status='open')`, recent);
  const webhookFailures = count(`SELECT COUNT(*) AS n FROM billing_webhook_events WHERE status='failed'
    AND datetime(received_at)>=datetime(?)`, recent);
  const missing = count(`SELECT COUNT(*) AS n FROM ai_usage_events WHERE datetime(created_at)>=datetime(?)`, usageMonth(now))
    - count(`SELECT COUNT(*) AS n FROM ai_provider_attempts WHERE datetime(created_at)>=datetime(?)`, usageMonth(now));
  return { policy, unknown, holds, aged, pending, checkoutFailures, webhookFailures, unmatchedAttempts: Math.abs(missing) };
}

type Alert = { code: string; severity: "warning" | "critical" | "resolved"; count: number };
/** Persist transition and repeat interval across restarts, even for two overlapping sweeps. */
export function creditAlerts(db: Database.Database, now = new Date(), policy = alertPolicy()): Alert[] {
  if (!policy) return [];
  return db.transaction(() => {
    const h = usageHealth(db, now, policy);
    const metrics: [string, number, number][] = [
      ["unknown_costs", h.unknown, policy.unknownCosts], ["missing_attempts", h.unmatchedAttempts, 1],
      ["aged_holds", h.aged!, 1], ["pending_topups", h.pending!, 1],
      ["payment_failures", h.checkoutFailures + h.webhookFailures, policy.paymentFailures],
    ];
    const alerts: Alert[] = [];
    for (const [code, count, threshold] of metrics) {
      const prior = db.prepare("SELECT opened_at,last_notified_at,severity FROM ai_usage_alerts WHERE alert_key=?").get(code) as
        { opened_at: string; last_notified_at: string; severity: Alert["severity"] } | undefined;
      if (count < threshold && (!prior || prior.severity === "resolved")) continue;
      const at = now.toISOString();
      const opened = prior && prior.severity !== "resolved" ? prior.opened_at : at;
      const severity = count < threshold ? "resolved" : now.getTime() - Date.parse(opened) >= policy.escalateMinutes * 60_000 ? "critical" : "warning";
      if (prior?.severity === severity && now.getTime() - Date.parse(prior.last_notified_at) < policy.repeatMinutes * 60_000) continue;
      db.prepare(`INSERT INTO ai_usage_alerts(alert_key,opened_at,last_notified_at,severity) VALUES(?,?,?,?) ON CONFLICT(alert_key)
        DO UPDATE SET opened_at=excluded.opened_at,last_notified_at=excluded.last_notified_at,severity=excluded.severity`).run(code, opened, at, severity);
      alerts.push({ code, severity, count });
    }
    return alerts;
  }).immediate();
}
