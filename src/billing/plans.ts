/**
 * The one subscription plan offered today. Allowances are deliberately marked
 * provisional: they are a pilot starting point, not a measured capacity claim.
 * Record usage and review provider/hosting costs before changing these values.
 */
export const SUBSCRIPTION_PLAN = {
  code: "workspace_monthly",
  monthlyPriceMinor: 750_000,
  currency: "KES",
  limits: {
    staff: 5,
    mailboxConnections: 1,
    monthlyCases: 100,
    storageBytes: 1_073_741_824,
    monthlyAiCalls: 100,
  },
  allowancesStatus: "provisional_pilot",
} as const;

export const PLAN_PRICE_LABEL = `${SUBSCRIPTION_PLAN.currency} ${(SUBSCRIPTION_PLAN.monthlyPriceMinor / 100).toLocaleString("en-KE")}`;
export const PLAN_PRICE_MONTHLY_LABEL = `${PLAN_PRICE_LABEL} / month`;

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
