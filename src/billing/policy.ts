import type { BillingAccessResult, BillingSubscription } from "./types";

function timestamp(value: string | null | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Access is granted by a verified trial window or a verified paid period, not
 * by a display status. A failed next renewal cannot take away time already paid
 * for, but it cannot extend that entitlement past current_period_end.
 *
 * `now` is injected so exact deadline behavior is deterministic in tests.
 */
export function billingAccess(
  subscription: BillingSubscription | null | undefined,
  now: Date,
  enabled = true,
): BillingAccessResult {
  if (!enabled) return { decision: "full_access", reason: "billing_disabled" };
  if (!subscription) return { decision: "billing_only", reason: "no_subscription" };
  if (subscription.entitlement_revoked_at) return { decision: "billing_only", reason: "entitlement_revoked" };

  const nowMs = now.getTime();
  const trialStart = timestamp(subscription.trial_started_at);
  const trialEnd = timestamp(subscription.trial_ends_at);
  if (
    subscription.status === "trialing" &&
    trialStart !== null && trialEnd !== null &&
    trialStart <= nowMs && nowMs < trialEnd
  ) {
    return { decision: "full_access", reason: "trial_active", trialEndsAt: subscription.trial_ends_at! };
  }

  const periodStart = timestamp(subscription.current_period_start);
  const periodEnd = timestamp(subscription.current_period_end);
  if (
    subscription.current_period_verified &&
    periodStart !== null && periodEnd !== null &&
    periodStart <= nowMs && nowMs < periodEnd
  ) {
    return { decision: "full_access", reason: "paid_period_active", currentPeriodEnd: subscription.current_period_end! };
  }

  if (subscription.status === "card_required") return { decision: "billing_only", reason: "card_required" };
  if (subscription.status === "payment_pending") return { decision: "billing_only", reason: "payment_unresolved" };
  if (subscription.status === "payment_failed" || subscription.last_payment_status === "failed") {
    return { decision: "billing_only", reason: "payment_failed" };
  }
  if (subscription.status === "trialing" || (trialEnd !== null && nowMs >= trialEnd && !subscription.current_period_verified)) {
    return {
      decision: "billing_only",
      reason: "trial_expired_unpaid",
      ...(subscription.trial_ends_at ? { trialEndsAt: subscription.trial_ends_at } : {}),
    };
  }
  if (subscription.status === "active" || subscription.status === "cancel_at_period_end" || periodEnd !== null) {
    return {
      decision: "billing_only",
      reason: "period_expired",
      ...(subscription.current_period_end ? { currentPeriodEnd: subscription.current_period_end } : {}),
    };
  }
  return { decision: "billing_only", reason: "no_subscription" };
}

/**
 * Pre-trial browsing: a workspace that has never started a trial
 * (`card_required` with no trial timestamp, or no subscription row yet) may
 * LOOK AROUND its own workspace read-only without starting the trial clock.
 * The trial still starts only at card verification; browsing grants no
 * entitlement to processing/sending (those paths check `full_access`
 * themselves), and any state-changing request stays billing-gated. Trial
 * expiry, payment failure, period expiry and revoked entitlement are NOT
 * browsing — those stay locked to billing recovery.
 */
export function isPreTrialBrowsing(
  access: BillingAccessResult,
  subscription: BillingSubscription | null | undefined,
): boolean {
  if (access.decision === "full_access") return false;
  if (subscription?.trial_started_at) return false;
  return access.reason === "card_required" || access.reason === "no_subscription";
}

/** Existing local installs are unmetered until the owner opts into enforcement. */
export function billingEnforcementMode(value: string | undefined): "off" | "observe" | "enforce" {
  if (value === "observe" || value === "enforce") return value;
  return "off";
}
