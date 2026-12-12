import type Database from "better-sqlite3";
import { AiCreditLedger, CreditLedgerError } from "../ai/credits";
import { createAiRuntime, loadAiDeploymentConfig } from "../ai/policy";
import { creditAlerts } from "../ops/credit-health";
import { log } from "../util/log";
import { approvedTerms, ensureIncludedCredits } from "./credit-terms";
import { reconcileTopups } from "./topup-reconciliation";

/** Local work runs even if checkout is off or provider credentials are gone.
 * Use the recorded currency for old holds, never substitute the new price. */
export function maintainCredits(db: Database.Database, now = new Date()): number {
  if (process.env.RESTORE_DRILL === "1") return 0;
  const config = loadAiDeploymentConfig();
  const terms = approvedTerms(config);
  const orgs = db.prepare(`SELECT o.id,(SELECT l.currency FROM ai_credit_ledger l WHERE l.organization_id=o.id LIMIT 1) AS currency
    FROM organizations o WHERE ? OR EXISTS(SELECT 1 FROM ai_credit_ledger l WHERE l.organization_id=o.id)`)
    .all(terms ? 1 : 0) as { id: number; currency: string | null }[];
  let expired = 0;
  for (const org of orgs) {
    const currency = org.currency ?? config.creditPolicy.currency;
    const ledger = new AiCreditLedger(db, { ...config.creditPolicy, currency });
    expired += ledger.expireCredits(org.id, now);
    if (terms && currency === terms.currency) {
      try { ensureIncludedCredits(db, ledger, org.id, terms, now); }
      catch (error) {
        // One workspace's un-pinned terms version must not stop expiry, alerting
        // or payment reconciliation for every other workspace.
        log(`ai_credit_grant_failed organization=${org.id} code=${error instanceof Error ? error.name : "Error"}`, "error");
      }
    }
  }
  return expired;
}

export async function runCreditSweep(db: Database.Database, now = new Date()) {
  if (process.env.RESTORE_DRILL === "1") return;
  const expired = maintainCredits(db, now);
  const alerts = creditAlerts(db, now);
  for (const alert of alerts) {
    log(`ai_usage_alert code=${alert.code} severity=${alert.severity} count=${alert.count} runbook=AI-USAGE-CONTRACT`,
      alert.severity === "critical" ? "error" : alert.severity === "resolved" ? "info" : "warn");
  }
  const payments = await reconcileTopups(db, now);
  return { expired, payments, alerts };
}

export function requireOperator(db: Database.Database, staffId: number): void {
  if (!Number.isSafeInteger(staffId) || !db.prepare(`SELECT 1 FROM staff_users WHERE id=? AND active=1 AND demo=0
    AND role='admin' AND is_platform_admin=1`).get(staffId)) throw new CreditLedgerError("Explicit platform administrator required");
}

/** Operator-only, evidence-backed resolution. Never infer free usage. Confirmed
 * provider work without recoverable validated output isn't a customer success. */
export function resolveCreditHold(db: Database.Database, input: {
  org: number; staffId: number; operationId: string; ticket: string;
  action: "no_result" | "expense"; costMinor?: number; currency?: string;
}): boolean {
  const { org, staffId, operationId, ticket, action, costMinor, currency } = input;
  if (!Number.isSafeInteger(org) || org < 1 || !/^[a-zA-Z0-9_.:-]{1,80}$/.test(ticket)) throw new CreditLedgerError("Invalid reconciliation scope or ticket");
  return db.transaction(() => {
    requireOperator(db, staffId);
    const row = db.prepare(`SELECT o.status,o.customer_credit_currency,b.status AS budget,b.currency FROM ai_operations o
      JOIN ai_provider_budget_reservations b ON b.operation_id=o.operation_id AND b.organization_id=o.organization_id
      WHERE o.organization_id=? AND o.operation_id=?`).get(org, operationId) as
      { status: string; customer_credit_currency: string; budget: string; currency: string } | undefined;
    if (!row) throw new CreditLedgerError("Operation or provider hold not found");
    const prior = db.prepare(`SELECT action,actual_cost_minor,cost_currency FROM ai_operation_reconciliations
      WHERE organization_id=? AND operation_id=? AND reason_code=?`).get(org, operationId, ticket) as
      { action: string; actual_cost_minor: number | null; cost_currency: string | null } | undefined;
    if (prior) {
      if ((action === "no_result" && prior.action === "no_result") || (action === "expense" && prior.action === "settled" &&
          prior.actual_cost_minor === costMinor && prior.cost_currency === currency)) return false;
      throw new CreditLedgerError("Reconciliation ticket conflict");
    }
    if (action === "no_result" && row.status === "uncertain") {
      const config = loadAiDeploymentConfig();
      config.creditPolicy.currency = row.customer_credit_currency;
      createAiRuntime({ db, config }).gateway.reconcile({ organizationId: org, operationId, actor: { kind: "staff", staffId },
        outcome: "no_result", reasonCode: ticket });
      return true;
    }
    if (action !== "expense" || row.budget !== "unknown" || !["succeeded", "no_result", "failed"].includes(row.status) ||
        !Number.isSafeInteger(costMinor) || costMinor! < 0 || currency !== row.currency) throw new CreditLedgerError("Evidence does not match a resolvable hold");
    db.prepare(`INSERT INTO ai_operation_reconciliations(organization_id,operation_id,action,usage_state,actual_cost_minor,cost_currency,
      actor_kind,actor_staff_id,reason_code) VALUES(?,?,'settled','unknown',?,?,'staff',?,?)`)
      .run(org, operationId, costMinor, currency, staffId, ticket);
    db.prepare(`UPDATE ai_provider_budget_reservations SET status='settled',actual_cost_minor=?,settled_at=datetime('now')
      WHERE operation_id=? AND organization_id=?`).run(costMinor, operationId, org);
    return true;
  }).immediate();
}
