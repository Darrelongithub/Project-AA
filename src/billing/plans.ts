/**
 * The one subscription plan offered today. Allowances are deliberately marked
 * provisional: they are a pilot starting point, not a measured capacity claim.
 * Record usage and review provider/hosting costs before changing these values.
 */
export const SUBSCRIPTION_PLAN = {
  code: "workspace_monthly",
  // Owner-approved price effective 2026-12-16: US$155 per workspace per month,
  // charged and settled in USD (displayed explicitly as USD, never a bare "$").
  monthlyPriceMinor: 15_500,
  currency: "USD",
  limits: {
    staff: 5,
    mailboxConnections: 1,
    monthlyCases: 3_000,
    storageBytes: 10_737_418_240,
    monthlyAiCalls: 0,
  },
  allowancesStatus: "provisional_pilot",
} as const;

/**
 * Explicit currency-coded amount label with en-US grouping. Never renders a
 * bare "$" — e.g. minorAmountLabel("USD", 15500) === "USD 155".
 */
export function minorAmountLabel(currency: string, amountMinor: number): string {
  const major = (amountMinor / 100).toLocaleString("en-US", { minimumFractionDigits: 0, maximumFractionDigits: 2 });
  return `${currency} ${major}`;
}

export const PLAN_PRICE_LABEL = minorAmountLabel(SUBSCRIPTION_PLAN.currency, SUBSCRIPTION_PLAN.monthlyPriceMinor);
export const PLAN_PRICE_MONTHLY_LABEL = `${PLAN_PRICE_LABEL} / month`;

// Owner decision D4 (2026-12-16): exact approved consumer wording.
export const USD155_TAX_DISCLOSURE_TEXT = "The subscription price is US$155 per month. Any applicable taxes will be clearly disclosed before payment. You will not be charged more than the total you approve at checkout.";

/**
 * Billing terms versions are persisted consent: they are stored as
 * `consentVersion` on subscriptions/checkout attempts and echoed back as
 * `billing_terms` metadata on webhooks and provider verification responses.
 * Never edit an existing version string in place — issue a new version and
 * keep the old one in the grandfathered set below.
 *
 * US$155/workspace/month (USD) was approved by the owner on 2026-12-16.
 */
export const BILLING_TRIAL_TERMS_VERSION = "usd155-monthly-trial-v1";
export const BILLING_CARD_UPDATE_TERMS_VERSION = "usd155-monthly-card-update-v1";
export const BILLING_RECOVERY_TERMS_VERSION = "usd155-monthly-recovery-v1";

/** The monthly amount/currency bound to each issued terms version. */
const USD155_TERMS_VERSIONS = [
  BILLING_TRIAL_TERMS_VERSION,
  BILLING_CARD_UPDATE_TERMS_VERSION,
  BILLING_RECOVERY_TERMS_VERSION,
] as const;

/**
 * Pre-2026-12-16 KES 7,500/month terms. These versions are already persisted
 * on existing subscriptions/checkout attempts and echoed in webhook metadata;
 * they stay accepted for those pre-existing records (grandfathered) and are
 * never issued for new consents/checkouts.
 */
export const LEGACY_BILLING_TERMS_VERSIONS = [
  "kes7500-monthly-trial-v1",
  "kes7500-monthly-card-update-v1",
  "kes7500-monthly-recovery-v2",
] as const;

/**
 * KES 20,000/month terms issued 2026-12-15..2026-12-16. Grandfathered like
 * the KES 7,500 set: persisted consent keeps its amount AND currency (KES),
 * and these versions are never issued for new consents/checkouts.
 */
export const KES20000_BILLING_TERMS_VERSIONS = [
  "kes20000-monthly-trial-v1",
  "kes20000-monthly-card-update-v1",
  "kes20000-monthly-recovery-v1",
] as const;

/** Every grandfathered (pre-USD 155) terms version still accepted on old records. */
export const GRANDFATHERED_BILLING_TERMS_VERSIONS = [
  ...LEGACY_BILLING_TERMS_VERSIONS,
  ...KES20000_BILLING_TERMS_VERSIONS,
] as const;

/** Every terms version the billing flow may encounter (old + new). */
export const BILLING_TERMS_VERSIONS = [
  ...USD155_TERMS_VERSIONS,
  ...GRANDFATHERED_BILLING_TERMS_VERSIONS,
] as const;

/** The monthly amount recorded under the grandfathered KES 7,500 terms. */
export const LEGACY_MONTHLY_PRICE_MINOR = 750_000;
/** The monthly amount recorded under the grandfathered KES 20,000 terms. */
export const KES20000_MONTHLY_PRICE_MINOR = 2_000_000;

export type MonthlyTermsCurrency = "KES" | "USD";
export type MonthlyTermsCharge = { amountMinor: number; currency: MonthlyTermsCurrency };

/**
 * Monthly charge amount AND currency bound to a consent/terms version.
 * - `kes7500-*` keeps KES 750,000 minor, `kes20000-*` keeps KES 2,000,000 minor
 *   (grandfathered consent: amount and currency are both persisted terms).
 * - `usd155-*` and any current issued version use the owner-approved plan price
 *   (US$155 = 15,500 minor USD).
 * Unknown versions fail closed (throw) so a stray/legacy string can never be
 * silently repriced or charged in the wrong currency.
 */
/**
 * Operator-granted discount on the current USD plan price.
 *
 * `discountPercent` is the installation operator's per-workspace setting
 * (stored on the organization row; null/0 = no discount). Only integer
 * percents 1–90 have any effect — anything else (including values read back
 * from a legacy/corrupt row) discounts nothing, so a bad value can never
 * widen a discount. Grandfathered KES terms are never discounted: the
 * discount applies exclusively to the current USD-denominated terms, whose
 * persisted consent already binds amount+currency per workspace (see the
 * monthly amount snapshot on billing_subscriptions/checkout attempts).
 */
export function discountedMonthlyAmountMinor(listMinor: number, discountPercent: number | null | undefined): number {
  if (!Number.isSafeInteger(discountPercent) || (discountPercent as number) <= 0) return listMinor;
  const percent = Math.min(90, discountPercent as number);
  return Math.max(1, Math.round((listMinor * (100 - percent)) / 100));
}

export function monthlyChargeWithDiscount(termsVersion: string, discountPercent: number | null | undefined): MonthlyTermsCharge {
  const base = monthlyChargeForTerms(termsVersion);
  if (base.currency !== SUBSCRIPTION_PLAN.currency) return base;
  return { amountMinor: discountedMonthlyAmountMinor(base.amountMinor, discountPercent), currency: base.currency };
}

export function monthlyChargeForTerms(termsVersion: string): MonthlyTermsCharge {
  if ((LEGACY_BILLING_TERMS_VERSIONS as readonly string[]).includes(termsVersion)) {
    return { amountMinor: LEGACY_MONTHLY_PRICE_MINOR, currency: "KES" };
  }
  if ((KES20000_BILLING_TERMS_VERSIONS as readonly string[]).includes(termsVersion)) {
    return { amountMinor: KES20000_MONTHLY_PRICE_MINOR, currency: "KES" };
  }
  if ((USD155_TERMS_VERSIONS as readonly string[]).includes(termsVersion)) {
    return { amountMinor: SUBSCRIPTION_PLAN.monthlyPriceMinor, currency: "USD" };
  }
  throw new Error(`Unknown billing terms version: ${termsVersion}`);
}

/** True for the persisted pre-USD-155 consent versions (KES, grandfathered). */
export function isGrandfatheredTerms(termsVersion: string): boolean {
  return (GRANDFATHERED_BILLING_TERMS_VERSIONS as readonly string[]).includes(termsVersion);
}

/**
 * Refundable card-verification (tokenization) debits, per currency.
 * - KES 3.00 keeps the pre-existing amount (Paystack's documented KES minimum).
 * - USD 2.00 is Paystack's documented USD transaction minimum / recommended
 *   first-charge amount for recurring card tokenization (official docs cited
 *   in docs/billing-usd155.md). Never reuse 300 here: that would mean USD 3.00.
 */
export const KES_CARD_VERIFICATION_MINOR = 300;
export const USD_CARD_VERIFICATION_MINOR = 200;

/** Fail closed on any currency without a documented verification amount. */
export function cardVerificationMinor(currency: string): number {
  if (currency === "KES") return KES_CARD_VERIFICATION_MINOR;
  if (currency === "USD") return USD_CARD_VERIFICATION_MINOR;
  throw new Error(`Unsupported card verification currency: ${currency}`);
}

/** Explicitly currency-coded verification label, e.g. "KES 3" or "USD 2". */
export function cardVerificationLabel(currency: string): string {
  return minorAmountLabel(currency, cardVerificationMinor(currency));
}

export type PlanLimitKey = keyof typeof SUBSCRIPTION_PLAN.limits;
export type PlanUsage = Record<PlanLimitKey, number>;

type AllowanceKey = PlanLimitKey | "monthlyMessages" | "monthlyAttachments";
export const PLAN_LIMIT_LABELS: Record<AllowanceKey, string> = {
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
  constructor(readonly limitKey: AllowanceKey, readonly used: number, readonly limit: number) {
    super(`${PLAN_LIMIT_LABELS[limitKey]} allowance reached (${used}/${limit}). No new work was accepted.`);
    this.name = "PlanLimitExceededError";
  }
}
