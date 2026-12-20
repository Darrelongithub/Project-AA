export type BillingSubscriptionStatus =
  | "card_required"
  | "trialing"
  | "payment_pending"
  | "active"
  | "payment_failed"
  | "cancel_at_period_end"
  | "canceled"
  | "expired";

export type BillingPaymentStatus = "pending" | "paid" | "failed" | "refunded" | "reversed";
export type BillingRefundStatus = "required" | "pending" | "needs_attention" | "failed" | "processed";

export interface BillingSubscription {
  id: number;
  organization_id: number;
  status: BillingSubscriptionStatus;
  provider: string | null;
  provider_customer_ref: string | null;
  provider_subscription_ref: string | null;
  billing_email: string | null;
  card_brand: string | null;
  card_last4: string | null;
  card_verified_at: string | null;
  provider_authorization_ciphertext: string | null;
  card_auth_reusable: boolean;
  trial_started_at: string | null;
  trial_ends_at: string | null;
  current_period_start: string | null;
  current_period_end: string | null;
  current_period_verified: boolean;
  cancel_at_period_end: boolean;
  cancelled_at: string | null;
  consent_version: string | null;
  consented_at: string | null;
  /**
   * Agreed monthly charge snapshot (minor units + currency), captured at
   * consent/checkout time so an operator discount granted for this workspace
   * is the amount actually charged and verified. NULL on legacy rows means
   * "derive from consent_version" (see monthlyChargeForTerms).
   */
  monthly_amount_minor: number | null;
  monthly_currency: string | null;
  last_payment_status: BillingPaymentStatus | null;
  last_payment_reference: string | null;
  last_failure_code: string | null;
  entitlement_revoked_at: string | null;
  created_at: string;
  updated_at: string;
}

export type BillingAccessDecision = "full_access" | "billing_only" | "blocked";

export interface BillingAccessResult {
  decision: BillingAccessDecision;
  reason:
    | "billing_disabled"
    | "no_subscription"
    | "trial_active"
    | "paid_period_active"
    | "card_required"
    | "trial_expired_unpaid"
    | "payment_unresolved"
    | "payment_failed"
    | "period_expired"
    | "entitlement_revoked";
  trialEndsAt?: string;
  currentPeriodEnd?: string;
}
