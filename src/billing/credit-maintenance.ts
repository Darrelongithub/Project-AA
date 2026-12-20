import { createHash } from "node:crypto";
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

export interface PilotCreditGrantInput {
  organizationId: number;
  approvedByStaffId: number;
  credits: number;
  currency: string;
  reason: string;
  /** Operator-chosen idempotency key; stored namespaced as `pilot-grant:<key>`. */
  businessKey: string;
  expiresAt?: string | Date | null;
}

export interface PilotCreditGrantResult {
  applied: boolean;
  organizationId: number;
  businessKey: string;
  credits: number;
  currency: string;
  expiresAt: string | null;
  availableAfter: number;
}

/**
 * P2: controlled pilot/test credit grant.
 *
 * Platform-operator only, explicit workspace + amount + configured currency +
 * reason + idempotency key. The ledger entry is a `manual` grant with
 * `amount_minor = 0` — it is not a purchase and makes no payment claim — and
 * the same facts replay as a no-op. Credits alone never dispatch AI work:
 * the gateway still requires the owner-approved deployment policy, provider
 * data policies, trusted adapters and every spend/rate budget.
 */
export function grantPilotCredits(db: Database.Database, input: PilotCreditGrantInput, now = new Date()): PilotCreditGrantResult {
  const raw = input as unknown as Record<string, unknown>;
  for (const field of ["amountMinor", "amount", "paymentReference", "providerReference", "orderId", "provider"]) {
    if (raw[field] !== undefined) {
      throw new CreditLedgerError(`Pilot grants carry no payment facts (${field} is not accepted)`, "payment_claim_not_accepted");
    }
  }
  if (raw.sourceType !== undefined && raw.sourceType !== "manual") {
    throw new CreditLedgerError("Pilot grants are always manual grants", "invalid_source_type");
  }
  const organizationId = input.organizationId;
  if (!Number.isSafeInteger(organizationId) || organizationId < 1) {
    throw new CreditLedgerError("Pilot grant requires an explicit organization id", "invalid_organization");
  }
  if (!Number.isSafeInteger(input.credits) || input.credits < 1) {
    throw new CreditLedgerError("Pilot grant credits must be a positive safe integer", "invalid_credits");
  }
  const reason = typeof input.reason === "string" ? input.reason.trim() : "";
  if (reason.length < 3 || reason.length > 240 || /[\r\n\0]/.test(reason)) {
    throw new CreditLedgerError("Pilot grant requires a reason (3–240 characters, single line)", "invalid_reason");
  }
  const operatorKey = typeof input.businessKey === "string" ? input.businessKey.trim() : "";
  if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{2,119}$/.test(operatorKey)) {
    throw new CreditLedgerError("Pilot grant requires an idempotency businessKey (3–120 chars: letters, digits, . _ : -)", "invalid_business_key");
  }
  const businessKey = `pilot-grant:${operatorKey}`;
  const config = loadAiDeploymentConfig();
  if (input.currency !== config.creditPolicy.currency) {
    throw new CreditLedgerError("Pilot grant currency must equal the configured AI credit currency", "currency_mismatch");
  }
  let expiresAt: string | null = null;
  if (input.expiresAt !== undefined && input.expiresAt !== null) {
    const parsed = input.expiresAt instanceof Date ? input.expiresAt : new Date(input.expiresAt);
    if (!Number.isFinite(parsed.getTime())) throw new CreditLedgerError("Pilot grant expiry is invalid", "invalid_timestamp");
    expiresAt = parsed.toISOString();
  }
  const memoCode = `pilot_grant:${createHash("sha256").update(reason).digest("hex").slice(0, 32)}`;
  return db.transaction(() => {
    requireOperator(db, input.approvedByStaffId);
    const organization = db.prepare("SELECT id, suspended_at FROM organizations WHERE id=?").get(organizationId) as
      { id: number; suspended_at: string | null } | undefined;
    if (!organization) throw new CreditLedgerError("Pilot grant organization not found", "invalid_organization");
    if (organization.suspended_at !== null) throw new CreditLedgerError("Cannot grant pilot credits to a suspended workspace", "organization_suspended");
    const ledger = new AiCreditLedger(db, config.creditPolicy);
    const existing = db.prepare(
      `SELECT entry_type, source_type, credits_amount, credits_delta, amount_minor, currency,
              actor_kind, actor_staff_id, expires_at, memo_code
         FROM ai_credit_ledger WHERE organization_id=? AND business_key=?`,
    ).get(organizationId, businessKey) as {
      entry_type: string; source_type: string; credits_amount: number; credits_delta: number; amount_minor: number;
      currency: string; actor_kind: string; actor_staff_id: number | null; expires_at: string | null; memo_code: string;
    } | undefined;
    if (existing) {
      const sameFacts = existing.entry_type === "grant" && existing.source_type === "manual"
        && existing.credits_amount === input.credits && existing.credits_delta === input.credits
        && existing.amount_minor === 0 && existing.currency === input.currency
        && existing.actor_kind === "staff" && existing.actor_staff_id === input.approvedByStaffId
        && existing.expires_at === expiresAt && existing.memo_code === memoCode;
      if (!sameFacts) {
        throw new CreditLedgerError("Pilot grant business key was reused with different facts", "business_key_conflict");
      }
      return {
        applied: false, organizationId, businessKey, credits: input.credits, currency: input.currency, expiresAt,
        availableAfter: ledger.balance(organizationId, now).available,
      };
    }
    if (expiresAt !== null && Date.parse(expiresAt) <= now.getTime()) {
      throw new CreditLedgerError("Pilot grant expiry must be in the future", "invalid_timestamp");
    }
    ledger.grant({
      organizationId, businessKey, credits: input.credits, currency: input.currency, sourceType: "manual",
      actor: { kind: "staff", staffId: input.approvedByStaffId }, expiresAt, amountMinor: 0, memoCode,
    });
    const operator = db.prepare("SELECT username FROM staff_users WHERE id=?").get(input.approvedByStaffId) as { username: string };
    db.prepare("INSERT INTO audit_log(applicant_id, actor, event, detail) VALUES(NULL,?,?,?)").run(
      operator.username, "ai_pilot_credits_granted",
      `organization #${organizationId}: granted ${input.credits} ${input.currency} manual pilot credits (amount_minor=0, no payment claimed); business_key=${businessKey}; reason=${reason}; expires_at=${expiresAt ?? "none"}`,
    );
    return {
      applied: true, organizationId, businessKey, credits: input.credits, currency: input.currency, expiresAt,
      availableAfter: ledger.balance(organizationId, now).available,
    };
  }).immediate();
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
