import type Database from "better-sqlite3";
import { loadAiDeploymentConfig } from "../ai/policy";
import { usageMonth } from "../billing/credit-terms";
import { PLAN_PRICE_MONTHLY_LABEL } from "../billing/plans";
import { kes } from "../billing/topup-checkout";
import { usageHealth } from "../ops/credit-health";
import { esc } from "./views";

export function platformUsagePanel(db: Database.Database, now = new Date()): string {
  const health = usageHealth(db, now);
  const start = usageMonth(now);
  const attempts = db.prepare(`SELECT a.organization_id,a.provider,a.model,COUNT(*) AS n,SUM(a.attempt_number>1) AS retries,
      SUM(a.usage_state='unknown') AS missing,SUM(a.actual_cost_minor IS NULL) AS unpriced,
      SUM(a.actual_cost_minor) AS known,a.cost_currency FROM ai_provider_attempts a
    WHERE datetime(a.created_at)>=datetime(?) GROUP BY a.organization_id,a.provider,a.model,a.cost_currency
    ORDER BY n DESC,a.organization_id LIMIT 200`).all(start) as Array<{ organization_id: number; provider: string; model: string; n: number;
      retries: number; missing: number; unpriced: number; known: number | null; cost_currency: string | null }>;
  const exceptions = db.prepare(`SELECT r.organization_id,r.status,COUNT(*) AS n,MIN(datetime(r.created_at)) AS oldest,
      SUM(r.credits_reserved) AS reserved FROM ai_credit_reservations r WHERE status IN ('active','uncertain') GROUP BY r.organization_id,r.status
      ORDER BY oldest LIMIT 50`).all() as Array<{ organization_id: number; status: string; n: number; oldest: string; reserved: number }>;
  const recent = new Date(now.getTime() - 24 * 60 * 60_000).toISOString();
  const checks = db.prepare(`SELECT o.organization_id,o.id,o.status,c.error_code FROM ai_topup_orders o
    LEFT JOIN ai_topup_checks c ON c.order_id=o.id WHERE o.status='needs_review'
      OR (c.error_code IS NOT NULL AND c.next_check_at IS NOT NULL AND c.error_code NOT IN ('checkout_expired','checkout_failed','init_rejected'))
      OR EXISTS(SELECT 1 FROM ai_credit_payment_events e WHERE e.order_id=o.id AND (e.status='received'
        OR (e.status='failed' AND datetime(e.received_at)>=datetime(?))))
      OR EXISTS(SELECT 1 FROM ai_topup_cases a WHERE a.order_id=o.id AND a.status='open') ORDER BY o.id LIMIT 50`).all(recent) as
    { organization_id: number; id: number; status: string; error_code: string | null }[];
  const cash = db.prepare(`SELECT SUM(CASE WHEN entry_type='purchase' THEN amount_minor ELSE -amount_minor END) AS net
    FROM ai_credit_ledger WHERE entry_type IN ('purchase','reversal') AND currency='KES' AND datetime(created_at)>=datetime(?)`)
    .get(start) as { net: number | null };
  const expenses = db.prepare(`SELECT currency,SUM(actual_cost_minor) AS known,SUM(CASE WHEN status IN ('unknown','active')
    THEN reserved_cost_minor END) AS risk FROM ai_provider_budget_reservations WHERE datetime(reserved_at)>=datetime(?) GROUP BY currency`)
    .all(start) as { currency: string; known: number | null; risk: number | null }[];
  const policy = loadAiDeploymentConfig();
  const alerts = db.prepare("SELECT alert_key,severity FROM ai_usage_alerts WHERE severity<>'resolved' ORDER BY alert_key").all() as { alert_key: string; severity: string }[];
  return `<section class="card" id="ai-operations"><div class="row" style="justify-content:space-between;flex-wrap:wrap"><h2>AI usage &amp; payments</h2>
    <span class="badge ${health.policy ? "b-gray" : "b-orange"}">${health.policy ? "Log alerts configured" : "Alerts not configured"}</span></div>
    <p><b>${health.unknown}</b> unknown provider costs · <b>${health.holds}</b> credit holds · <b>${health.unmatchedAttempts}</b> unmatched request counts this month · <b>${health.checkoutFailures}</b> top-up exceptions · <b>${health.webhookFailures}</b> subscription webhook failures</p>
    ${health.policy ? `<p>${health.aged} holds over ${health.policy.agedMinutes} min · ${health.pending} pending orders over ${health.policy.pendingMinutes} min · escalates after ${health.policy.escalateMinutes} min</p>
      <p>${alerts.map(a => `<span class="badge ${a.severity === "critical" ? "b-red" : "b-orange"}">${esc(a.severity)} · ${esc(a.alert_key.replaceAll("_", " "))}</span>`).join(" ")}</p>` : ""}
    <p class="small muted">Local logs only. External routing and on-call coverage are not verified. Runbook: docs/AI-USAGE-CONTRACT.md</p>
    <h3>Month to date · UTC</h3>
    <p>Base list price: ${esc(PLAN_PRICE_MONTHLY_LABEL)} per paying workspace, not receipts. Net top-up activity: ${cash.net === null ? "none" : `${cash.net < 0 ? "−" : ""}${kes(Math.abs(cash.net))}`} before fees and tax.</p>
    <p>${policy.enabled ? `Daily provider cap: ${policy.policy.maxDailyProviderSpendMinor} ${esc(policy.policy.providerBudgetCurrency)} minor units` : "Daily provider budget not configured"}.</p>
    ${expenses.map(e => `<p>${esc(e.currency)} minor units · reconciled/reported expense: ${e.known ?? "unknown"} · reserved exposure: ${e.risk ?? "none"}</p>`).join("")}
    <p class="small muted">Do not net different currencies. Unknown expense is not zero. For paid replacement costs, fees, compute, backup and support assumptions see docs/capacity-plan.md.</p>
    <div class="tablewrap"><table><thead><tr><th>Workspace</th><th>Provider · model</th><th>Attempts / retries</th><th>Unknown usage / cost</th><th>Reported subtotal (minor)</th></tr></thead>
      <tbody>${attempts.map(a => `<tr><td>#${a.organization_id}</td><td>${esc(a.provider)} · ${esc(a.model)}</td><td>${a.n} / ${a.retries}</td><td>${a.missing} / ${a.unpriced}</td><td>${a.known == null ? "Not reported" : `${esc(a.cost_currency)} ${a.known}`}</td></tr>`).join("") || '<tr><td colspan="5">No provider attempts reported.</td></tr>'}</tbody></table></div>
    ${exceptions.length ? `<h3>Open reservations</h3><ul>${exceptions.map(h => `<li>Workspace #${h.organization_id} · ${h.n} ${esc(h.status)} · ${h.reserved} credits · oldest ${esc(h.oldest)} UTC</li>`).join("")}</ul>` : ""}
    ${checks.length ? `<h3>Payment review</h3><ul>${checks.map(c => `<li>Workspace #${c.organization_id} · order #${c.id} · ${esc(c.status)} · ${esc(c.error_code ?? "verify notice")}</li>`).join("")}</ul>` : ""}
  </section>`;
}
