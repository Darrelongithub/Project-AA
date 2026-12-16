/**
 * The one subscription plan offered today. Allowances are deliberately marked
 * provisional: they are a pilot starting point, not a measured capacity claim.
 * Record usage and review provider/hosting costs before changing these values.
 */
export const SUBSCRIPTION_PLAN = {
  code: "workspace_monthly",
  // Owner-approved price effective 2026-12-15: KES 20,000 per workspace per month.
  monthlyPriceMinor: 2_000_000,
  currency: "KES",
  limits: {
    staff: 5,
    mailboxConnections: 1,
    monthlyCases: 3_000,
    storageBytes: 10_737_418_240,
    monthlyAiCalls: 0,
  },
  allowancesStatus: "provisional_pilot",
} as const;

export const PLAN_PRICE_LABEL = `${SUBSCRIPTION_PLAN.currency} ${(SUBSCRIPTION_PLAN.monthlyPriceMinor / 100).toLocaleString("en-KE")}`;
export const PLAN_PRICE_MONTHLY_LABEL = `${PLAN_PRICE_LABEL} / month`;

/**
 * Billing terms versions are persisted consent: they are stored as
 * `consentVersion` on subscriptions/checkout attempts and echoed back as
 * `billing_terms` metadata on webhooks and provider verification responses.
 * Never edit an existing version string in place — issue a new version and
 * keep the old one in the grandfathered set below.
 *
 * KES 20,000/workspace/month was approved by the owner on 2026-12-15.
 */
export const BILLING_TRIAL_TERMS_VERSION = "kes20000-monthly-trial-v1";
export const BILLING_CARD_UPDATE_TERMS_VERSION = "kes20000-monthly-card-update-v1";
export const BILLING_RECOVERY_TERMS_VERSION = "kes20000-monthly-recovery-v1";

/**
 * Pre-2026-12-15 KES 7,500/month terms. These versions are already persisted
 * on existing subscriptions/checkout attempts and echoed in webhook metadata;
 * they stay accepted for those pre-existing records (grandfathered) and are
 * never issued for new consents/checkouts.
 */
export const LEGACY_BILLING_TERMS_VERSIONS = [
  "kes7500-monthly-trial-v1",
  "kes7500-monthly-card-update-v1",
  "kes7500-monthly-recovery-v2",
] as const;

/** Every terms version the billing flow may encounter (old + new). */
export const BILLING_TERMS_VERSIONS = [
  BILLING_TRIAL_TERMS_VERSION,
  BILLING_CARD_UPDATE_TERMS_VERSION,
  BILLING_RECOVERY_TERMS_VERSION,
  ...LEGACY_BILLING_TERMS_VERSIONS,
] as const;

/** The monthly amount recorded under the grandfathered KES 7,500 terms. */
export const LEGACY_MONTHLY_PRICE_MINOR = 750_000;

/**
 * Monthly charge amount bound to a consent/terms version. Grandfathered
 * KES 7,500 terms keep their recorded KES 7,500 amount so pre-existing
 * checkout intents, pending renewals and webhooks reconcile at the price the
 * customer actually consented to; every other (current) version uses the
 * owner-approved plan price.
 */
export function monthlyAmountMinorForTerms(termsVersion: string): number {
  return (LEGACY_BILLING_TERMS_VERSIONS as readonly string[]).includes(termsVersion)
    ? LEGACY_MONTHLY_PRICE_MINOR
    : SUBSCRIPTION_PLAN.monthlyPriceMinor;
}

export type PlanLimitKey = keyof typeof SUBSCRIPTION_PLAN.limits;
export type PlanUsage = Record<PlanLimitKey, number>;

type AdmissionKey = PlanLimitKey | "monthlyMessages" | "monthlyAttachments";
export const PLAN_LIMIT_LABELS: Record<AdmissionKey, string> = {
  monthlyMessages: "messages processed this month",
  monthlyAttachments: "attachments processed this month",
  staff: "active staff",
  mailboxConnections: "connected mailboxes",
  monthlyCases: "new cases this month",
  storageBytes: "stored inbound attachments",
  monthlyAiCalls: "AI requests this month",
};

export function formatPlanLimit(key: PlanLimitKey, value = SUBSCRIPTION_PLAN.limits[key]): string {
  if (key === "storageBytes") {
    const gib = value / 1_073_741_824;
    return `${Number.isInteger(gib) ? gib : gib.toFixed(1)} GiB`;
  }
  return String(value);
}

export function planUsageState(key: PlanLimitKey, used: number): "ok" | "approaching" | "exhausted" {
  const limit = SUBSCRIPTION_PLAN.limits[key];
  // Zero included AI calls is a prepaid-only model, not a zero-cap request
  // gate; credit reservations decide whether a paid request may proceed.
  if (key === "monthlyAiCalls" && limit === 0) return "ok";
  if (used >= limit) return "exhausted";
  return used >= Math.max(1, Math.ceil(limit * 0.8)) ? "approaching" : "ok";
}

/** Metering semantics are shared by every server-side enforcement point. */
export class PlanLimitExceededError extends Error {
  readonly code = "plan_limit_exceeded";
  constructor(readonly limitKey: AdmissionKey, readonly used: number, readonly limit: number) {
    super(`${PLAN_LIMIT_LABELS[limitKey]} allowance reached (${used}/${limit}). No new work was accepted.`);
    this.name = "PlanLimitExceededError";
  }
}
