import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import type { AiDeploymentConfig } from "../ai/policy";
import { AiCreditLedger, CreditLedgerError, InsufficientCreditsError } from "../ai/credits";
import { BillingRepository } from "../db/billing";
import { billingAccess } from "./policy";

/** Deployment-only. No approved schedule ships with the application. Approval
 * references point to retained evidence; changing any price requires a version. */
export interface CreditTerms {
  version: string;
  approvedAt: string;
  ownerApproval: string;
  legalApproval: string;
  providerApproval: string;
  agent1Contract: string;
  agent3Acceptance: string;
  runtimeSha256: string;
  currency: "KES";
  automaticOverage: false;
  chargeOn: "validated_task";
  regeneration: "new_key";
  partialRefund: "cumulative_floor";
  consumed: "debt_hold";
  includedCredits: number;
  rolloverMonths: number;
  trialEligible: boolean;
  checkoutMinutes: number;
  warningCredits: number;
  monthlyMessages: number;
  monthlyAttachments: number;
  billingOwners: { organizationId: number; staffId: number }[];
}

export const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

/** Processing-only governance is deliberately separate from AI commercial
 * approvals: this owner-approved allowance does not claim provider or legal
 * approval. Its deployment runtime is still hash-pinned and the version is
 * immutable once activated. */
export interface ProcessingAllowanceTerms {
  version: string;
  approvedAt: string;
  ownerApproval: string;
  runtimeSha256: string;
  monthlyMessages: number;
  monthlyAttachments: number;
  rolloverMonths: 0;
  automaticOverage: false;
}

const processingAllowanceKeys = ["version", "approvedAt", "ownerApproval", "runtimeSha256",
  "monthlyMessages", "monthlyAttachments", "rolloverMonths", "automaticOverage"] as const;
const evidenceReference = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

export function parseProcessingAllowanceTerms(raw: string | undefined, runtimeJson: string | undefined): ProcessingAllowanceTerms | null {
  if (!raw || !runtimeJson || Buffer.byteLength(raw) > 8_000 || Buffer.byteLength(runtimeJson) > 8_000) return null;
  try {
    const value = JSON.parse(raw);
    if (!value || typeof value !== "object" || Array.isArray(value) ||
        Object.keys(value).some(key => !(processingAllowanceKeys as readonly string[]).includes(key)) ||
        Object.keys(value).length !== processingAllowanceKeys.length ||
        typeof value.version !== "string" || !evidenceReference.test(value.version) ||
        typeof value.ownerApproval !== "string" || !evidenceReference.test(value.ownerApproval) ||
        typeof value.approvedAt !== "string" ||
        !(/^\d{4}-\d{2}-\d{2}$/.test(value.approvedAt) && !Number.isNaN(Date.parse(value.approvedAt)) && new Date(value.approvedAt).toISOString().slice(0, 10) === value.approvedAt) &&
          !(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value.approvedAt) && new Date(value.approvedAt).toISOString() === value.approvedAt) ||
        Date.parse(value.approvedAt) > Date.now() ||
        value.runtimeSha256 !== sha256(runtimeJson) ||
        !Number.isSafeInteger(value.monthlyMessages) || value.monthlyMessages < 1 ||
        !Number.isSafeInteger(value.monthlyAttachments) || value.monthlyAttachments < 1 ||
        value.rolloverMonths !== 0 || value.automaticOverage !== false) return null;
    return value as ProcessingAllowanceTerms;
  } catch { return null; }
}

export function usageMonth(now: Date, offset = 0): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1)).toISOString();
}

const evidenceKeys = ["version", "ownerApproval", "providerApproval", "legalApproval", "agent1Contract", "agent3Acceptance"] as const;
const numericBounds = {
  includedCredits: [0, Number.MAX_SAFE_INTEGER], rolloverMonths: [0, 120], checkoutMinutes: [1, 1440],
  warningCredits: [0, Number.MAX_SAFE_INTEGER], monthlyMessages: [1, Number.MAX_SAFE_INTEGER], monthlyAttachments: [1, Number.MAX_SAFE_INTEGER],
} as const;
const supportedTerms = {
  currency: "KES", automaticOverage: false, chargeOn: "validated_task", regeneration: "new_key",
  partialRefund: "cumulative_floor", consumed: "debt_hold",
} as const;
const allowedKeys = [...evidenceKeys, ...Object.keys(numericBounds), ...Object.keys(supportedTerms),
  "approvedAt", "runtimeSha256", "trialEligible", "billingOwners"];

export function parseCreditTerms(raw: string | undefined, runtimeJson: string | undefined): CreditTerms | null {
  if (!raw || !runtimeJson || Buffer.byteLength(raw) > 48_000 || Buffer.byteLength(runtimeJson) > 48_000) return null;
  try {
    const v = JSON.parse(raw);
    if (!v || typeof v !== "object" || Array.isArray(v) || Object.keys(v).some(k => !allowedKeys.includes(k))) return null;
    if (!evidenceKeys.every(k => typeof v[k] === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/.test(v[k])) ||
        typeof v.approvedAt !== "string" || new Date(v.approvedAt).toISOString() !== v.approvedAt || Date.parse(v.approvedAt) > Date.now() ||
        v.runtimeSha256 !== sha256(runtimeJson) || typeof v.trialEligible !== "boolean" ||
        !Object.entries(supportedTerms).every(([k, value]) => v[k] === value) ||
        !Object.entries(numericBounds).every(([k, [lo, hi]]) => Number.isSafeInteger(v[k]) && v[k] >= lo && v[k] <= hi) ||
        !Array.isArray(v.billingOwners) || !v.billingOwners.every((o: CreditTerms["billingOwners"][number]) =>
          o && Object.keys(o).length === 2 && Number.isSafeInteger(o.organizationId) && o.organizationId > 0 &&
          Number.isSafeInteger(o.staffId) && o.staffId > 0)) return null;
    return v as CreditTerms;
  } catch { return null; }
}

export function approvedTerms(config: AiDeploymentConfig, env = process.env): CreditTerms | null {
  if (!config.enabled || config.creditPolicy.currency !== "KES" || !Object.keys(config.policy.tasks).length ||
      env.RESTORE_DRILL === "1" || env.BILLING_ENFORCEMENT !== "enforce") return null;
  return parseCreditTerms(env.AI_CREDIT_TERMS_JSON, env.AI_RUNTIME_POLICY_JSON);
}

export function pinCreditTerms(db: Database.Database, terms: CreditTerms): void {
  // Directory changes don't reprice existing orders. Pin all commercial facts.
  const facts = allowedKeys.filter(k => k !== "billingOwners").sort();
  const digest = sha256(JSON.stringify(terms, facts));
  db.prepare(`INSERT INTO ai_credit_terms(version,terms_sha256,runtime_sha256,approved_at,owner_approval,
      provider_approval,legal_approval,integration_approval) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(version) DO NOTHING`)
    .run(terms.version, digest, terms.runtimeSha256, terms.approvedAt, terms.ownerApproval,
      terms.providerApproval, terms.legalApproval, `${terms.agent1Contract}/${terms.agent3Acceptance}`);
  if (!db.prepare("SELECT 1 FROM ai_credit_terms WHERE version=? AND terms_sha256=?").get(terms.version, digest)) {
    throw new CreditLedgerError("Commercial terms changed without a new version", "terms_conflict");
  }
}

export function hasCreditAccess(db: Database.Database, org: number, terms: CreditTerms, now: Date): boolean {
  if (!db.prepare("SELECT 1 FROM organizations WHERE id=? AND suspended_at IS NULL").get(org)) return false;
  const access = billingAccess(new BillingRepository(db).get(org), now);
  return access.reason === "paid_period_active" || (terms.trialEligible && access.reason === "trial_active");
}

/** Grant once per eligible UTC month, never on renewal, return or webhook.
 * The period key intentionally excludes policy version and subscription id. */
export function ensureIncludedCredits(db: Database.Database, ledger: AiCreditLedger, org: number, terms: CreditTerms, now = new Date()): boolean {
  return db.transaction(() => {
    if (!hasCreditAccess(db, org, terms, now)) return false;
    pinCreditTerms(db, terms);
    const start = usageMonth(now);
    const inserted = db.prepare(`INSERT INTO ai_credit_periods(organization_id,month_utc,terms_version)
      VALUES(?,?,?) ON CONFLICT(organization_id,month_utc) DO NOTHING`).run(org, start, terms.version);
    if (inserted.changes && terms.includedCredits > 0) {
      ledger.grant({ organizationId: org, sourceType: "included", currency: terms.currency, credits: terms.includedCredits,
        businessKey: `included:${start}`, actor: { kind: "system" }, expiresAt: usageMonth(now, 1 + terms.rolloverMonths),
        memoCode: `terms:${terms.version}` });
    }
    return true;
  }).immediate();
}

/** Existing gateway calls reserve inside BEGIN IMMEDIATE. Keep the existing
 * explicitly granted, non-commercial pilot when no paid policy was ever used. */
export function runtimeCreditLedger(db: Database.Database, config: AiDeploymentConfig): AiCreditLedger {
  const terms = approvedTerms(config);
  return new AiCreditLedger(db, config.creditPolicy, (ledger, org, credits, now) => {
    if (terms) {
      if (!ensureIncludedCredits(db, ledger, org, terms, now)) throw new InsufficientCreditsError(0, credits);
      return terms.version;
    }
    if (process.env.AI_CREDIT_TERMS_JSON || process.env.AI_TOPUPS_ENABLED === "1" ||
        db.prepare(`SELECT 1 FROM ai_credit_periods WHERE organization_id=? UNION ALL
          SELECT 1 FROM ai_topup_orders WHERE organization_id=? LIMIT 1`).get(org, org)) {
      throw new InsufficientCreditsError(0, credits);
    }
    return null;
  });
}
