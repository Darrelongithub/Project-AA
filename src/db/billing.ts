/** Organization-scoped persistence for subscriptions and provider payment events. */
import type { Database } from "better-sqlite3";
import { billingAccess } from "../billing/policy";
import { SUBSCRIPTION_PLAN, cardVerificationLabel, cardVerificationMinor, discountedMonthlyAmountMinor, minorAmountLabel, monthlyChargeForTerms } from "../billing/plans";
import type { BillingPaymentStatus, BillingSubscription, BillingSubscriptionStatus } from "../billing/types";

interface BillingRow extends Omit<BillingSubscription, "cancel_at_period_end" | "current_period_verified" | "card_auth_reusable"> {
  cancel_at_period_end: number;
  current_period_verified: number;
  card_auth_reusable: number;
}

export type BillingCheckoutPurpose = "card_setup" | "manual_recovery";
export interface BillingCheckoutAttempt {
  id: number;
  organization_id: number;
  provider: string;
  provider_reference: string;
  purpose: BillingCheckoutPurpose;
  billing_email: string;
  consent_version: string;
  consented_at: string;
  /** Agreed monthly charge snapshot from consent time; NULL on legacy rows. */
  monthly_amount_minor: number | null;
  monthly_currency: string | null;
  status: "initialized" | "paid" | "refund_required" | "refund_pending" | "refund_needs_attention" | "refund_failed" | "completed" | "failed" | "expired";
  failure_code: string | null;
  expires_at: string;
  created_at: string;
  updated_at: string;
}

export interface DueBillingSubscription {
  organization_id: number;
  provider: string;
  provider_customer_ref: string;
  provider_authorization_ciphertext: string;
  billing_email: string;
  due_at: string;
  current_period_start: string | null;
  current_period_end: string | null;
  trial_started_at: string | null;
  trial_ends_at: string | null;
  cancel_at_period_end: boolean;
}

const SELECT_SUBSCRIPTION = `
  SELECT id, organization_id, status, provider, provider_customer_ref,
         provider_subscription_ref, billing_email, card_brand, card_last4,
         card_verified_at, provider_authorization_ciphertext, card_auth_reusable,
         trial_started_at, trial_ends_at, current_period_start, current_period_end,
         current_period_verified, cancel_at_period_end, cancelled_at,
         consent_version, consented_at, monthly_amount_minor, monthly_currency,
         last_payment_status,
         last_payment_reference, last_failure_code, entitlement_revoked_at,
         created_at, updated_at
    FROM billing_subscriptions`;

function fromRow(row: BillingRow | undefined): BillingSubscription | null {
  if (!row) return null;
  return {
    ...row,
    cancel_at_period_end: row.cancel_at_period_end === 1,
    current_period_verified: row.current_period_verified === 1,
    card_auth_reusable: row.card_auth_reusable === 1,
  };
}

export type RefundUpdateOutcome = "updated" | "ignored" | "before_charge" | "not_card_setup" | "not_found";

export type PaymentAuthorizationUpdate =
  | {
      reusable: true;
      customerReference: string;
      encryptedAuthorization: string;
      cardBrand: string | null;
      cardLast4: string | null;
      verifiedAt: string;
      requireCurrentSnapshot?: { customerReference: string; encryptedAuthorization: string | null };
    }
  | {
      reusable: false;
      customerReference: string;
      cardBrand: string | null;
      cardLast4: string | null;
      verifiedAt: string;
      requireCurrentSnapshot?: { customerReference: string; encryptedAuthorization: string | null };
    };

export interface VerifiedPaymentInput {
  organizationId: number;
  provider: string;
  providerReference: string;
  idempotencyKey: string;
  kind: "trial_conversion" | "monthly_renewal" | "manual_recovery";
  amountMinor: number;
  currency: string;
  periodStart: string;
  periodEnd: string;
  paidAt: string;
  eventId: string;
  bodySha256?: string;
  authorizationUpdate?: PaymentAuthorizationUpdate;
  completeCheckoutAttempt?: boolean;
}

export class BillingRepository {
  constructor(private readonly db: Database) {}

  get(organizationId: number): BillingSubscription | null {
    return fromRow(this.db.prepare(`${SELECT_SUBSCRIPTION} WHERE organization_id = ?`).get(organizationId) as BillingRow | undefined);
  }

  /**
   * Operator-granted discount percent for this workspace's current USD plan
   * price, or null when none is set. Anything stored outside integer 1–90
   * (legacy/corrupt) reads as no discount — never a wider one.
   */
  getOrganizationDiscountPercent(organizationId: number): number | null {
    const row = this.db.prepare("SELECT plan_discount_percent FROM organizations WHERE id = ?")
      .get(organizationId) as { plan_discount_percent: number | null } | undefined;
    const value = row?.plan_discount_percent;
    return Number.isSafeInteger(value) && (value as number) >= 1 && (value as number) <= 90 ? (value as number) : null;
  }

  /**
   * Set or clear the operator discount for a workspace. Clearing (null)
   * restores list pricing. The agreed-charge snapshot on a USD-terms
   * subscription is updated in the same transaction so FUTURE charges use
   * the new price; already-recorded payments/attempts are never rewritten,
   * and grandfathered KES subscriptions keep their consented KES amount.
   * Returns false when the organization does not exist.
   */
  setOrganizationDiscountPercent(organizationId: number, percent: number | null): boolean {
    if (percent !== null && (!Number.isSafeInteger(percent) || percent < 1 || percent > 90)) {
      throw new Error("Discount percent must be an integer between 1 and 90, or null to clear");
    }
    return this.db.transaction(() => {
      const org = this.db.prepare("SELECT id FROM organizations WHERE id = ?").get(organizationId) as { id: number } | undefined;
      if (!org) return false;
      this.db.prepare("UPDATE organizations SET plan_discount_percent = ? WHERE id = ?").run(percent, organizationId);
      if (percent === null) {
        this.db.prepare(`UPDATE billing_subscriptions SET monthly_amount_minor = NULL, monthly_currency = NULL,
          updated_at = datetime('now') WHERE organization_id = ? AND consent_version LIKE 'usd155-%'`)
          .run(organizationId);
      } else {
        const discounted = discountedMonthlyAmountMinor(SUBSCRIPTION_PLAN.monthlyPriceMinor, percent);
        this.db.prepare(`UPDATE billing_subscriptions SET monthly_amount_minor = ?, monthly_currency = ?,
          updated_at = datetime('now') WHERE organization_id = ? AND consent_version LIKE 'usd155-%'`)
          .run(discounted, SUBSCRIPTION_PLAN.currency, organizationId);
      }
      return true;
    })();
  }

  /** Create a non-entitled billing row for a new/legacy organization. */
  ensure(organizationId: number): BillingSubscription {
    if (!Number.isSafeInteger(organizationId) || organizationId < 1) throw new Error("Invalid organization ID");
    this.db.prepare(`
      INSERT INTO billing_subscriptions (organization_id, status)
      SELECT id, 'card_required' FROM organizations WHERE id = ?
      ON CONFLICT(organization_id) DO NOTHING
    `).run(organizationId);
    const row = this.get(organizationId);
    if (!row) throw new Error("Unknown organization");
    return row;
  }

  createCheckoutAttempt(input: {
    organizationId: number;
    provider: string;
    reference: string;
    purpose: BillingCheckoutPurpose;
    billingEmail: string;
    consentVersion: string;
    consentedAt: string;
    expiresAt: string;
    /**
     * Agreed MONTHLY charge snapshot from consent time (e.g. after an
     * operator discount). Persisted on the attempt so verification and the
     * subscription snapshot charge exactly what was consented, even if the
     * operator later changes the discount. Omit on legacy paths: the amount
     * then derives from consent_version as before.
     */
    monthlyAmountMinor?: number | null;
    monthlyCurrency?: string | null;
  }): BillingCheckoutAttempt {
    const email = input.billingEmail.trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error("A valid billing email is required");
    if (!input.provider || !input.reference || !input.consentVersion || !input.consentedAt) throw new Error("Incomplete checkout consent details");
    // The monthly amount AND currency are bound to the consent version being
    // recorded: new usd155-* consents record the current USD plan price, while
    // grandfathered kes7500-*/kes20000-* consents keep their KES amounts.
    const terms = monthlyChargeForTerms(input.consentVersion);
    const agreed = Number.isSafeInteger(input.monthlyAmountMinor) && (input.monthlyCurrency === "USD" || input.monthlyCurrency === "KES")
      ? { amountMinor: input.monthlyAmountMinor as number, currency: input.monthlyCurrency as typeof terms.currency }
      : null;
    const amount = input.purpose === "card_setup" ? cardVerificationMinor(terms.currency) : (agreed?.amountMinor ?? terms.amountMinor);
    const result = this.db.transaction(() => {
      const subscription = this.get(input.organizationId);
      if (!subscription) throw new Error("Billing record not found");
      if (subscription.entitlement_revoked_at) {
        throw new Error("Subscription entitlement has been revoked; operator review is required");
      }
      const consentedAt = new Date(input.consentedAt).toISOString();
      const expiresAt = new Date(input.expiresAt).toISOString();
      if (input.purpose === "manual_recovery") {
        const entitlement = billingAccess(subscription, new Date(consentedAt));
        if (subscription.status !== "payment_failed" || subscription.cancel_at_period_end || entitlement.decision === "full_access") {
          throw new Error("A recovery payment is not available in the current state");
        }
      }
      this.db.prepare(`UPDATE billing_checkout_attempts SET status = 'expired', updated_at = datetime('now')
        WHERE organization_id = ? AND purpose = ? AND status = 'initialized' AND expires_at <= ?`)
        .run(input.organizationId, input.purpose, consentedAt);
      const activeAttempt = this.db.prepare(`SELECT 1 FROM billing_checkout_attempts
        WHERE organization_id = ? AND purpose = ? AND status = 'initialized' AND expires_at > ? LIMIT 1`)
        .get(input.organizationId, input.purpose, consentedAt);
      if (activeAttempt) throw new Error("A checkout for this billing action is already in progress");
      this.db.prepare(`INSERT INTO billing_checkout_attempts
        (organization_id, provider, provider_reference, purpose, billing_email, consent_version, consented_at, expires_at, monthly_amount_minor, monthly_currency)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(input.organizationId, input.provider, input.reference, input.purpose, email,
          input.consentVersion.slice(0, 80), consentedAt, expiresAt, agreed?.amountMinor ?? null, agreed?.currency ?? null);
      this.db.prepare(`INSERT INTO billing_payments
        (organization_id, provider, provider_reference, idempotency_key, kind, amount_minor, currency, status)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')`)
        .run(input.organizationId, input.provider, input.reference, `checkout:${input.reference}`,
          input.purpose, amount, terms.currency);
      this.db.prepare(`UPDATE billing_subscriptions SET billing_email = ?, consent_version = ?, consented_at = ?, updated_at = datetime('now')
        WHERE organization_id = ?`).run(email, input.consentVersion.slice(0, 80), consentedAt, input.organizationId);
      this.audit(input.organizationId, `staff`, `checkout_started_${input.purpose}`, subscription.status, subscription.status, input.reference,
        input.purpose === "card_setup"
          ? `${minorAmountLabel(terms.currency, amount)} card verification; refund requested after successful reusable-card verification.`
          : `${minorAmountLabel(terms.currency, amount)} recovery payment started.`);
      return this.db.prepare("SELECT * FROM billing_checkout_attempts WHERE provider = ? AND provider_reference = ?")
        .get(input.provider, input.reference) as BillingCheckoutAttempt;
    })();
    return result;
  }

  getCheckoutAttempt(provider: string, reference: string): BillingCheckoutAttempt | null {
    return (this.db.prepare("SELECT * FROM billing_checkout_attempts WHERE provider = ? AND provider_reference = ?")
      .get(provider, reference) as BillingCheckoutAttempt | undefined) ?? null;
  }

  completeCardSetup(input: {
    provider: string;
    reference: string;
    encryptedAuthorization: string;
    customerReference: string;
    cardBrand: string | null;
    cardLast4: string | null;
    paidAt: string;
    now: string;
  }): { organizationId: number; newlyStartedTrial: boolean; startedTrialByAttempt: boolean; status: BillingCheckoutAttempt["status"] } {
    return this.db.transaction(() => {
      const attempt = this.getCheckoutAttempt(input.provider, input.reference);
      if (!attempt || attempt.purpose !== "card_setup") throw new Error("Card setup checkout not found");
      const subscription = this.get(attempt.organization_id);
      if (!subscription) throw new Error("Billing record not found");
      if (["refund_required", "refund_pending", "refund_needs_attention", "refund_failed", "completed"].includes(attempt.status)) {
        const started = Boolean(this.db.prepare(`SELECT 1 FROM billing_audit_events
          WHERE organization_id = ? AND provider_reference = ? AND event = 'card_verified_refund_pending'
            AND from_state = 'card_required' AND to_state = 'trialing' LIMIT 1`)
          .get(attempt.organization_id, input.reference));
        return { organizationId: attempt.organization_id, newlyStartedTrial: false, startedTrialByAttempt: started, status: attempt.status };
      }
      // A provider-verified success outranks an earlier transport/status failure:
      // webhooks can arrive late or after an initialization/verification timeout.
      // Refund/completed states above remain terminal to avoid replaying setup.
      if (!["initialized", "paid", "failed", "expired"].includes(attempt.status)) throw new Error("Card setup attempt is not active");
      const paidAt = new Date(input.paidAt).toISOString();
      const nowMs = Date.parse(input.now);
      if (!Number.isFinite(nowMs)) throw new Error("Invalid card setup timestamp");
      const startedAt = subscription.trial_started_at ?? new Date(nowMs).toISOString();
      const trialEnd = subscription.trial_ends_at ?? new Date(Date.parse(startedAt) + 7 * 86_400_000).toISOString();
      this.db.prepare(`UPDATE billing_payments SET status = 'paid', refund_status = 'required', paid_at = ?, updated_at = datetime('now')
        WHERE provider = ? AND provider_reference = ? AND organization_id = ? AND kind = 'card_setup'`)
        .run(paidAt, input.provider, input.reference, attempt.organization_id);
      const startTrial = !subscription.trial_started_at && subscription.status === "card_required";
      this.db.prepare(`UPDATE billing_subscriptions SET
        status = CASE WHEN ? = 1 THEN 'trialing' ELSE status END,
        provider = ?, provider_customer_ref = ?, provider_authorization_ciphertext = ?,
        card_auth_reusable = 1, card_brand = ?, card_last4 = ?, card_verified_at = ?,
        billing_email = ?, trial_started_at = ?, trial_ends_at = ?, last_failure_code = NULL,
        monthly_amount_minor = COALESCE(?, monthly_amount_minor),
        monthly_currency = COALESCE(?, monthly_currency),
        updated_at = datetime('now') WHERE organization_id = ?`)
        .run(startTrial ? 1 : 0, input.provider, input.customerReference, input.encryptedAuthorization,
          input.cardBrand?.slice(0, 40) ?? null, input.cardLast4 && /^\d{4}$/.test(input.cardLast4) ? input.cardLast4 : null,
          paidAt, attempt.billing_email, startedAt, trialEnd,
          attempt.monthly_amount_minor ?? null, attempt.monthly_currency ?? null, attempt.organization_id);
      this.db.prepare(`UPDATE billing_checkout_attempts SET status = 'refund_required', updated_at = datetime('now')
        WHERE id = ?`).run(attempt.id);
      const verificationLabel = cardVerificationLabel(monthlyChargeForTerms(attempt.consent_version).currency);
      this.audit(attempt.organization_id, "provider", "card_verified_refund_pending", subscription.status,
        startTrial ? "trialing" : subscription.status, input.reference, `Reusable authorization verified; ${verificationLabel} refund queued.`);
      return { organizationId: attempt.organization_id, newlyStartedTrial: startTrial, startedTrialByAttempt: startTrial, status: "refund_required" as const };
    })();
  }

  markCheckoutCompleted(provider: string, reference: string): void {
    this.db.prepare(`UPDATE billing_checkout_attempts SET status = 'completed', updated_at = datetime('now')
      WHERE provider = ? AND provider_reference = ? AND status IN ('initialized','paid','failed','expired')`).run(provider, reference);
  }

  markCheckoutFailure(provider: string, reference: string, failureCode: string): boolean {
    return this.db.transaction(() => {
      const attempt = this.getCheckoutAttempt(provider, reference);
      if (!attempt || ["completed", "failed", "expired", "refund_required", "refund_pending", "refund_needs_attention", "refund_failed"].includes(attempt.status)) return false;
      const payment = this.db.prepare(`SELECT status FROM billing_payments WHERE provider = ? AND provider_reference = ?`)
        .get(provider, reference) as { status: BillingPaymentStatus } | undefined;
      if (!payment || payment.status === "paid" || payment.status === "refunded" || payment.status === "reversed") return false;
      const sub = this.get(attempt.organization_id);
      this.db.prepare(`UPDATE billing_checkout_attempts SET status = 'failed', failure_code = ?, updated_at = datetime('now') WHERE id = ?`)
        .run(failureCode.slice(0, 100), attempt.id);
      this.db.prepare(`UPDATE billing_payments SET status = 'failed', failure_code = ?, updated_at = datetime('now') WHERE provider = ? AND provider_reference = ?`)
        .run(failureCode.slice(0, 100), provider, reference);
      const affectsSub = attempt.purpose === "manual_recovery" && sub?.status === "payment_failed";
      if (affectsSub) {
        this.db.prepare(`UPDATE billing_subscriptions SET status = 'payment_failed', last_payment_status = 'failed',
          last_payment_reference = ?, last_failure_code = ?, updated_at = datetime('now') WHERE organization_id = ?`)
          .run(reference, failureCode.slice(0, 100), attempt.organization_id);
      }
      this.audit(attempt.organization_id, "provider", "checkout_failed", sub?.status ?? null, sub?.status ?? null, reference, failureCode.slice(0, 100));
      return true;
    })();
  }

  rejectNonReusableCard(input: { provider: string; reference: string; paidAt: string }): void {
    this.db.transaction(() => {
      const attempt = this.getCheckoutAttempt(input.provider, input.reference);
      if (!attempt || attempt.purpose !== "card_setup") throw new Error("Card setup checkout not found");
      if (!["initialized", "paid", "failed", "expired"].includes(attempt.status)) return;
      const sub = this.get(attempt.organization_id);
      this.db.prepare(`UPDATE billing_payments SET status = 'paid', refund_status = 'required', paid_at = ?, updated_at = datetime('now')
        WHERE provider = ? AND provider_reference = ? AND kind = 'card_setup'`)
        .run(new Date(input.paidAt).toISOString(), input.provider, input.reference);
      this.db.prepare(`UPDATE billing_checkout_attempts SET status = 'refund_required', failure_code = 'card_not_reusable', updated_at = datetime('now') WHERE id = ?`)
        .run(attempt.id);
      this.db.prepare(`UPDATE billing_subscriptions SET last_failure_code = 'card_not_reusable', updated_at = datetime('now') WHERE organization_id = ?`)
        .run(attempt.organization_id);
      const verificationLabel = cardVerificationLabel(monthlyChargeForTerms(attempt.consent_version).currency);
      this.audit(attempt.organization_id, "provider", "card_rejected_non_reusable", sub?.status ?? null, sub?.status ?? null,
        input.reference, `Non-reusable card rejected; ${verificationLabel} refund queued.`);
    })();
  }

  claimSetupRefund(provider: string, reference: string): boolean {
    return this.db.transaction(() => {
      const claimed = this.db.prepare(`UPDATE billing_checkout_attempts SET status = 'refund_pending', updated_at = datetime('now')
        WHERE provider = ? AND provider_reference = ? AND purpose = 'card_setup' AND status = 'refund_required'`).run(provider, reference).changes === 1;
      if (claimed) this.db.prepare(`UPDATE billing_payments SET refund_status = 'pending', updated_at = datetime('now')
        WHERE provider = ? AND provider_reference = ? AND kind = 'card_setup'`).run(provider, reference);
      return claimed;
    })();
  }

  retrySetupRefund(provider: string, reference: string): void {
    this.db.transaction(() => {
      this.db.prepare(`UPDATE billing_checkout_attempts SET status = 'refund_required', updated_at = datetime('now')
        WHERE provider = ? AND provider_reference = ? AND purpose = 'card_setup' AND status = 'refund_pending'`).run(provider, reference);
      this.db.prepare(`UPDATE billing_payments SET refund_status = 'required', updated_at = datetime('now')
        WHERE provider = ? AND provider_reference = ? AND kind = 'card_setup' AND refund_status != 'processed'`).run(provider, reference);
    })();
  }

  markCheckoutRefunded(provider: string, reference: string, providerStatus: string): RefundUpdateOutcome {
    return this.db.transaction((): RefundUpdateOutcome => {
      const attempt = this.getCheckoutAttempt(provider, reference);
      if (!attempt) {
        const payment = this.db.prepare("SELECT kind FROM billing_payments WHERE provider = ? AND provider_reference = ?")
          .get(provider, reference) as { kind: string } | undefined;
        return payment ? "not_card_setup" : "not_found";
      }
      if (attempt.purpose !== "card_setup") return "not_card_setup";
      if (["initialized", "failed", "expired"].includes(attempt.status)) return "before_charge";
      const completed = providerStatus === "processed" || providerStatus === "success";
      const failed = providerStatus === "failed";
      // A delayed pending/failed notification must never undo a provider-confirmed
      // refund. Likewise, a late pending event cannot erase an operator exception.
      if (attempt.status === "completed" && !completed) return "ignored";
      if (["refund_failed", "refund_needs_attention"].includes(attempt.status) && !failed && !completed) return "ignored";
      const nextStatus = completed ? "completed" : failed ? "refund_failed" : "refund_pending";
      const refundStatus = completed ? "processed" : failed ? "failed" : "pending";
      this.db.prepare(`UPDATE billing_checkout_attempts SET status = ?, updated_at = datetime('now') WHERE id = ?`)
        .run(nextStatus, attempt.id);
      this.db.prepare(`UPDATE billing_payments SET refund_status = ?,
          status = CASE WHEN ? = 'processed' THEN 'refunded' ELSE status END,
          failure_code = CASE WHEN ? = 'failed' THEN 'card_verification_refund_failed' ELSE failure_code END,
          updated_at = datetime('now') WHERE provider = ? AND provider_reference = ? AND kind = 'card_setup'`)
        .run(refundStatus, refundStatus, refundStatus, provider, reference);
      if (failed) this.db.prepare(`UPDATE billing_subscriptions SET last_failure_code = 'card_verification_refund_failed', updated_at = datetime('now') WHERE organization_id = ?`)
        .run(attempt.organization_id);
      this.audit(attempt.organization_id, "provider", "card_verification_refund_updated", attempt.status, nextStatus,
        reference, `Refund status: ${refundStatus}.`);
      return "updated";
    })();
  }

  markCheckoutRefundNeedsAttention(provider: string, reference: string): RefundUpdateOutcome {
    return this.db.transaction((): RefundUpdateOutcome => {
      const attempt = this.getCheckoutAttempt(provider, reference);
      if (!attempt) {
        const payment = this.db.prepare("SELECT kind FROM billing_payments WHERE provider = ? AND provider_reference = ?")
          .get(provider, reference) as { kind: string } | undefined;
        return payment ? "not_card_setup" : "not_found";
      }
      if (attempt.purpose !== "card_setup") return "not_card_setup";
      if (["initialized", "failed", "expired"].includes(attempt.status)) return "before_charge";
      if (attempt.status === "completed") return "ignored";
      this.db.prepare(`UPDATE billing_checkout_attempts SET status = 'refund_needs_attention', updated_at = datetime('now') WHERE id = ?`)
        .run(attempt.id);
      this.db.prepare(`UPDATE billing_payments SET refund_status = 'needs_attention', updated_at = datetime('now')
        WHERE provider = ? AND provider_reference = ? AND kind = 'card_setup' AND refund_status != 'processed'`).run(provider, reference);
      this.db.prepare(`UPDATE billing_subscriptions SET last_failure_code = 'card_verification_refund_needs_attention', updated_at = datetime('now') WHERE organization_id = ?`)
        .run(attempt.organization_id);
      this.audit(attempt.organization_id, "system", "card_verification_refund_needs_attention", attempt.status,
        "refund_needs_attention", reference, "Refund request needs operator attention.");
      return "updated";
    })();
  }

  recordPlanRefundNotice(provider: string, reference: string, webhookEvent: string): number | null {
    const payment = this.db.prepare("SELECT organization_id, kind, status FROM billing_payments WHERE provider = ? AND provider_reference = ?")
      .get(provider, reference) as { organization_id: number; kind: string; status: string } | undefined;
    if (!payment) return null;
    const sub = this.get(payment.organization_id);
    this.audit(
      payment.organization_id,
      "provider",
      "plan_payment_refund_received",
      sub?.status ?? null,
      sub?.status ?? null,
      reference,
      `${webhookEvent} received for ${payment.kind} (${payment.status}); human operator review required.`,
    );
    return payment.organization_id;
  }

  recordAudit(organizationId: number, actor: string, event: string, detail: string, reference: string | null = null): void {
    const sub = this.get(organizationId);
    this.audit(organizationId, actor, event, sub?.status ?? null, sub?.status ?? null, reference, detail);
  }

  /** Refund amounts/currency come from the stored card-setup payment row (KES 3 vs USD 2). */
  pendingSetupRefunds(): Array<{ provider: string; reference: string; amountMinor: number; currency: string }> {
    return this.db.prepare(`SELECT a.provider, a.provider_reference AS reference,
        p.amount_minor AS amountMinor, p.currency AS currency
      FROM billing_checkout_attempts a
      JOIN billing_payments p ON p.provider = a.provider AND p.provider_reference = a.provider_reference
        AND p.kind = 'card_setup'
      WHERE a.purpose = 'card_setup' AND a.status = 'refund_required' ORDER BY a.id LIMIT 50`).all() as Array<{ provider: string; reference: string; amountMinor: number; currency: string }>;
  }

  dueSubscriptions(now: string): DueBillingSubscription[] {
    return this.db.prepare(`SELECT organization_id, provider, provider_customer_ref,
        provider_authorization_ciphertext, billing_email, trial_ends_at AS due_at,
        current_period_start, current_period_end, trial_started_at, trial_ends_at,
        cancel_at_period_end
      FROM billing_subscriptions
      WHERE status = 'trialing' AND trial_ends_at <= ? AND cancel_at_period_end = 0
        AND entitlement_revoked_at IS NULL
        AND provider_authorization_ciphertext IS NOT NULL AND card_auth_reusable = 1
      UNION ALL
      SELECT organization_id, provider, provider_customer_ref,
        provider_authorization_ciphertext, billing_email, current_period_end AS due_at,
        current_period_start, current_period_end, trial_started_at, trial_ends_at,
        cancel_at_period_end
      FROM billing_subscriptions
      WHERE status = 'active' AND current_period_verified = 1 AND current_period_end <= ? AND cancel_at_period_end = 0
        AND entitlement_revoked_at IS NULL
        AND provider_authorization_ciphertext IS NOT NULL AND card_auth_reusable = 1
      ORDER BY due_at LIMIT 50`).all(now, now) as DueBillingSubscription[];
  }

  claimDueCharge(input: { organizationId: number; reference: string; dueAt: string }): { claimed: boolean; reference: string; kind: "trial_conversion" | "monthly_renewal"; periodStart: string; periodEnd: string; provider: string } | null {
    return this.db.transaction(() => {
      const sub = this.get(input.organizationId);
      if (!sub || sub.cancel_at_period_end || sub.entitlement_revoked_at || !sub.provider || !sub.provider_customer_ref ||
          !sub.card_auth_reusable || !sub.provider_authorization_ciphertext) return null;
      const isTrial = sub.status === "trialing";
      const isRenewal = sub.status === "active" && sub.current_period_verified && Boolean(sub.current_period_end);
      if (!(isTrial || isRenewal)) return null;
      const kind: "trial_conversion" | "monthly_renewal" = isTrial ? "trial_conversion" : "monthly_renewal";
      const periodStart = isTrial ? sub.trial_ends_at : sub.current_period_end;
      if (!periodStart || !Number.isFinite(Date.parse(periodStart))) return null;
      const startDate = new Date(periodStart);
      const month = startDate.getUTCMonth() + 1;
      const endDay = Math.min(startDate.getUTCDate(), new Date(Date.UTC(startDate.getUTCFullYear(), month + 1, 0)).getUTCDate());
      const periodEnd = new Date(Date.UTC(startDate.getUTCFullYear(), month, endDay, startDate.getUTCHours(), startDate.getUTCMinutes(), startDate.getUTCSeconds(), startDate.getUTCMilliseconds())).toISOString();
      const dueAt = Date.parse(input.dueAt);
      if (!Number.isFinite(dueAt) || dueAt < Date.parse(periodStart)) return null;
      // Recurring charges are terms-bound: grandfathered kes7500-*/kes20000-*
      // consent keeps its KES amount and currency; usd155-* consent renews in
      // USD at the current plan price. Unknown consent fails closed. A
      // subscription-level agreed-charge snapshot (operator discount baked
      // in at consent) wins over the terms-derived list price.
      const snapshot = Number.isSafeInteger(sub.monthly_amount_minor)
        && (sub.monthly_currency === "USD" || sub.monthly_currency === "KES")
        ? { amountMinor: sub.monthly_amount_minor as number, currency: sub.monthly_currency as "USD" | "KES" }
        : null;
      const terms = snapshot ?? monthlyChargeForTerms(sub.consent_version ?? "");
      const idempotencyKey = `renewal:${input.organizationId}:${periodStart}`;
      const existing = this.db.prepare("SELECT provider_reference, status FROM billing_payments WHERE provider = ? AND idempotency_key = ?")
        .get(sub.provider, idempotencyKey) as { provider_reference: string; status: string } | undefined;
      if (existing) return { claimed: false, reference: existing.provider_reference, kind, periodStart, periodEnd, provider: sub.provider };
      this.db.prepare(`INSERT INTO billing_payments (organization_id, provider, provider_reference, idempotency_key,
          charge_customer_ref, charge_email, charge_authorization_ciphertext, kind,
          amount_minor, currency, status, period_start, period_end, next_attempt_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`)
        .run(input.organizationId, sub.provider, input.reference, idempotencyKey,
          sub.provider_customer_ref, sub.billing_email, sub.provider_authorization_ciphertext,
          kind, terms.amountMinor, terms.currency,
          periodStart, periodEnd, new Date(dueAt).toISOString());
      this.db.prepare(`UPDATE billing_subscriptions SET status = 'payment_pending', updated_at = datetime('now') WHERE organization_id = ?`)
        .run(input.organizationId);
      return { claimed: true, reference: input.reference, kind, periodStart, periodEnd, provider: sub.provider };
    })();
  }

  pendingPayments(now: string, limit = 50): Array<{ organization_id: number; provider: string; provider_reference: string; idempotency_key: string; kind: string; period_start: string | null; period_end: string | null; created_at: string }> {
    return this.db.prepare(`SELECT organization_id, provider, provider_reference, idempotency_key, kind, period_start, period_end, created_at
      FROM billing_payments WHERE status = 'pending' AND kind IN ('trial_conversion','monthly_renewal')
        AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
      ORDER BY id LIMIT ?`).all(now, Math.max(1, Math.min(100, Math.trunc(limit)))) as Array<{ organization_id: number; provider: string; provider_reference: string; idempotency_key: string; kind: string; period_start: string | null; period_end: string | null; created_at: string }>;
  }

  chargeDetails(provider: string, reference: string): { organization_id: number; email: string | null; authorization_ciphertext: string | null; expected_customer_ref: string | null; amount_minor: number; currency: string; kind: string; period_start: string | null; period_end: string | null; idempotency_key: string; status: BillingPaymentStatus; attempt_count: number; created_at: string; card_verified_at: string | null; current_customer_ref: string | null } | null {
    return (this.db.prepare(`SELECT p.organization_id, COALESCE(p.charge_email, s.billing_email) AS email,
        COALESCE(p.charge_authorization_ciphertext, s.provider_authorization_ciphertext) AS authorization_ciphertext,
        COALESCE(p.charge_customer_ref, s.provider_customer_ref) AS expected_customer_ref,
        s.provider_customer_ref AS current_customer_ref, s.card_verified_at,
        p.amount_minor, p.currency, p.kind, p.period_start, p.period_end, p.idempotency_key,
        p.status, p.attempt_count, p.created_at
      FROM billing_payments p JOIN billing_subscriptions s ON s.organization_id = p.organization_id
      WHERE p.provider = ? AND p.provider_reference = ? AND p.kind IN ('trial_conversion','monthly_renewal')`)
      .get(provider, reference) as { organization_id: number; email: string | null; authorization_ciphertext: string | null; expected_customer_ref: string | null; amount_minor: number; currency: string; kind: string; period_start: string | null; period_end: string | null; idempotency_key: string; status: BillingPaymentStatus; attempt_count: number; created_at: string; card_verified_at: string | null; current_customer_ref: string | null } | undefined) ?? null;
  }

  storeNonReusableAuthorization(input: {
    organizationId: number;
    provider: string;
    customerReference: string;
    cardBrand: string | null;
    cardLast4: string | null;
    verifiedAt: string;
  }): void {
    const verifiedAt = new Date(input.verifiedAt).toISOString();
    const result = this.db.prepare(`UPDATE billing_subscriptions SET provider = ?, provider_customer_ref = ?,
      provider_authorization_ciphertext = NULL, card_auth_reusable = 0, card_brand = ?,
      card_last4 = ?, card_verified_at = ?, updated_at = datetime('now') WHERE organization_id = ?`)
      .run(input.provider, input.customerReference, input.cardBrand?.slice(0, 40) ?? null,
        input.cardLast4 && /^\d{4}$/.test(input.cardLast4) ? input.cardLast4 : null,
        verifiedAt, input.organizationId);
    if (result.changes !== 1) throw new Error("Billing record not found");
  }

  claimChargeAttempt(provider: string, reference: string, nextAttemptAt: string): boolean {
    return this.db.prepare(`UPDATE billing_payments SET attempt_count = attempt_count + 1, last_attempt_at = datetime('now'),
      next_attempt_at = ?, updated_at = datetime('now')
      WHERE provider = ? AND provider_reference = ? AND status = 'pending' AND attempt_count = 0`)
      .run(nextAttemptAt, provider, reference).changes === 1;
  }

  releaseUnauthenticatedChargeAttempt(provider: string, reference: string, nextAttemptAt: string): void {
    this.db.prepare(`UPDATE billing_payments SET attempt_count = CASE WHEN attempt_count > 0 THEN attempt_count - 1 ELSE 0 END,
      next_attempt_at = ?, updated_at = datetime('now')
      WHERE provider = ? AND provider_reference = ? AND status = 'pending'`)
      .run(nextAttemptAt, provider, reference);
  }

  markChargeAttempt(provider: string, reference: string, nextAttemptAt: string): void {
    this.db.prepare(`UPDATE billing_payments SET attempt_count = attempt_count + 1, last_attempt_at = datetime('now'),
      next_attempt_at = ?, updated_at = datetime('now') WHERE provider = ? AND provider_reference = ? AND status = 'pending'`)
      .run(nextAttemptAt, provider, reference);
  }

  deferPaymentCheck(provider: string, reference: string, nextAttemptAt: string): void {
    this.db.prepare(`UPDATE billing_payments SET next_attempt_at = ?, updated_at = datetime('now')
      WHERE provider = ? AND provider_reference = ? AND status = 'pending'`)
      .run(nextAttemptAt, provider, reference);
  }

  beginWebhookEvent(provider: string, eventId: string, bodySha256: string): "new" | "pending" | "processed" {
    return this.db.transaction(() => {
      const row = this.db.prepare("SELECT status, body_sha256 FROM billing_webhook_events WHERE provider = ? AND provider_event_id = ?")
        .get(provider, eventId) as { status: string; body_sha256: string } | undefined;
      if (row) {
        if (row.body_sha256 && row.body_sha256 !== bodySha256) throw new Error("Webhook event ID body mismatch");
        return row.status === "processed" || row.status === "ignored" ? "processed" : "pending";
      }
      this.db.prepare("INSERT INTO billing_webhook_events (provider, provider_event_id, body_sha256, status) VALUES (?, ?, ?, 'received')")
        .run(provider, eventId, bodySha256);
      return "new";
    })();
  }

  finishWebhookEvent(provider: string, eventId: string, status: "processed" | "ignored" | "failed", errorCode?: string): void {
    this.db.prepare(`UPDATE billing_webhook_events SET status = ?, error_code = ?, processed_at = CASE WHEN ? IN ('processed','ignored') THEN datetime('now') ELSE NULL END
      WHERE provider = ? AND provider_event_id = ?
        AND (? IN ('processed','ignored') OR status NOT IN ('processed','ignored'))`)
      .run(status, errorCode?.slice(0, 80) ?? null, status, provider, eventId, status);
  }

  /**
   * Records a charge only after the provider adapter verified its signature,
   * merchant account, reference, amount and status. Period boundaries are
   * passed in from verified provider data/reconciliation, never browser input.
   */
  applyVerifiedPayment(input: VerifiedPaymentInput): boolean {
    if (!Number.isSafeInteger(input.organizationId) || input.organizationId < 1) throw new Error("Invalid organization ID");
    if (!input.provider.trim() || !input.providerReference.trim() || !input.idempotencyKey.trim() || !input.eventId.trim()) throw new Error("Missing provider payment identifiers");
    const start = Date.parse(input.periodStart);
    const end = Date.parse(input.periodEnd);
    const paid = Date.parse(input.paidAt);
    if (![start, end, paid].every(Number.isFinite) || end <= start) throw new Error("Invalid provider billing period");

    return this.db.transaction(() => {
      const subscription = this.get(input.organizationId);
      if (!subscription) throw new Error("Billing record not found");
      if (subscription.entitlement_revoked_at) throw new Error("Subscription entitlement has been revoked; operator review is required");

      const existingEvent = this.db.prepare("SELECT status, body_sha256 FROM billing_webhook_events WHERE provider = ? AND provider_event_id = ?")
        .get(input.provider, input.eventId) as { status: string; body_sha256: string } | undefined;
      if (existingEvent?.body_sha256 && input.bodySha256 && existingEvent.body_sha256 !== input.bodySha256) {
        throw new Error("Provider event ID was replayed with a different signed body");
      }
      if (existingEvent?.status === "processed") return false;
      if (!existingEvent) {
        this.db.prepare(`INSERT INTO billing_webhook_events (provider, provider_event_id, body_sha256, status)
                         VALUES (?, ?, ?, 'received')`).run(input.provider, input.eventId, input.bodySha256 ?? "");
      }
      const existingPayment = this.db.prepare("SELECT id, organization_id, status, kind, idempotency_key, amount_minor, currency FROM billing_payments WHERE provider = ? AND provider_reference = ?")
        .get(input.provider, input.providerReference) as { id: number; organization_id: number; status: BillingPaymentStatus; kind: string; idempotency_key: string; amount_minor: number; currency: string } | undefined;
      // Amount AND currency validation is bound to the recorded intent / stored
      // consent: a checkout or renewal intent recorded under grandfathered
      // kes7500-*/kes20000-* terms settles at the exact KES amount and currency
      // the customer consented to; every new usd155-* consent settles at the
      // approved USD plan price. No intent falls back to the plan default.
      const expected = existingPayment
        ? { amountMinor: existingPayment.amount_minor, currency: existingPayment.currency }
        : monthlyChargeForTerms(this.get(input.organizationId)?.consent_version ?? "");
      if (input.amountMinor !== expected.amountMinor || input.currency !== expected.currency) throw new Error(`Payment amount or currency does not match the stored billing intent`);
      if (input.kind !== "manual_recovery" && !existingPayment) throw new Error("Provider payment has no internal billing intent");
      if (existingPayment && (existingPayment.organization_id !== input.organizationId || existingPayment.kind !== input.kind || existingPayment.idempotency_key !== input.idempotencyKey)) {
        throw new Error("Provider reference does not match the organization billing intent");
      }
      if (existingPayment && !["pending", "paid", "failed"].includes(existingPayment.status)) {
        throw new Error("Provider payment intent is not payable");
      }
      if (input.kind === "manual_recovery" && !existingPayment) throw new Error("Recovery payment intent was not found");
      if (existingPayment?.status === "paid") {
        this.db.prepare("UPDATE billing_webhook_events SET status = 'processed', processed_at = datetime('now') WHERE provider = ? AND provider_event_id = ?")
          .run(input.provider, input.eventId);
        return false;
      }
      if (input.kind === "trial_conversion" || input.kind === "monthly_renewal") {
        const expectedPeriodStart = input.kind === "trial_conversion"
          ? (!subscription.current_period_verified ? subscription.trial_ends_at : null)
          : subscription.current_period_verified ? subscription.current_period_end : null;
        if (!expectedPeriodStart || Date.parse(expectedPeriodStart) !== start) {
          throw new Error("Recurring payment intent does not match the current subscription period");
        }
      }

      if (input.authorizationUpdate) {
        const auth = input.authorizationUpdate;
        const snapshotMatches = !auth.requireCurrentSnapshot || (
          subscription.provider_customer_ref === auth.requireCurrentSnapshot.customerReference &&
          subscription.provider_authorization_ciphertext === auth.requireCurrentSnapshot.encryptedAuthorization
        );
        if (snapshotMatches) {
          const verifiedAt = new Date(auth.verifiedAt).toISOString();
          const last4 = auth.cardLast4 && /^\d{4}$/.test(auth.cardLast4) ? auth.cardLast4 : null;
          if (auth.reusable) {
            this.db.prepare(`UPDATE billing_subscriptions SET provider = ?, provider_customer_ref = ?,
              provider_authorization_ciphertext = ?, card_auth_reusable = 1, card_brand = ?,
              card_last4 = ?, card_verified_at = ?, updated_at = datetime('now') WHERE organization_id = ?`)
              .run(input.provider, auth.customerReference, auth.encryptedAuthorization,
                auth.cardBrand?.slice(0, 40) ?? null, last4, verifiedAt, input.organizationId);
          } else {
            this.db.prepare(`UPDATE billing_subscriptions SET provider = ?, provider_customer_ref = ?,
              provider_authorization_ciphertext = NULL, card_auth_reusable = 0, card_brand = ?,
              card_last4 = ?, card_verified_at = ?, updated_at = datetime('now') WHERE organization_id = ?`)
              .run(input.provider, auth.customerReference, auth.cardBrand?.slice(0, 40) ?? null,
                last4, verifiedAt, input.organizationId);
          }
        }
      }

      this.db.prepare(`
        INSERT INTO billing_payments (
          organization_id, provider, provider_reference, idempotency_key, kind,
          amount_minor, currency, status, period_start, period_end, paid_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'paid', ?, ?, ?, datetime('now'))
        ON CONFLICT(provider, provider_reference) DO UPDATE SET
          status = 'paid', period_start = excluded.period_start,
          period_end = excluded.period_end, paid_at = excluded.paid_at,
          charge_authorization_ciphertext = NULL, charge_email = NULL,
          updated_at = datetime('now')
      `).run(
        input.organizationId, input.provider, input.providerReference, input.idempotencyKey,
        input.kind, input.amountMinor, input.currency, new Date(start).toISOString(),
        new Date(end).toISOString(), new Date(paid).toISOString(),
      );

      // When extending an already-live verified period contiguously (e.g. a second
      // manual_recovery settled before current_period_end), keep current_period_start
      // at the earlier boundary so the tenant stays entitled continuously now.
      const prevStart = subscription.current_period_start ? Date.parse(subscription.current_period_start) : Number.NaN;
      const prevEnd = subscription.current_period_end ? Date.parse(subscription.current_period_end) : Number.NaN;
      const keepPrevStart = subscription.current_period_verified &&
        Number.isFinite(prevStart) && Number.isFinite(prevEnd) &&
        prevStart < start && prevEnd === start && paid < start;
      const effectiveStartIso = new Date(keepPrevStart ? prevStart : start).toISOString();

      const state: BillingSubscriptionStatus = subscription.cancel_at_period_end ? "cancel_at_period_end" : "active";
      const oldState = subscription.status;
      this.db.prepare(`
        UPDATE billing_subscriptions
           SET status = ?, provider = ?, current_period_start = ?, current_period_end = ?,
               current_period_verified = 1, last_payment_status = 'paid',
               last_payment_reference = ?, last_failure_code = NULL,
               monthly_amount_minor = ?, monthly_currency = ?,
               updated_at = datetime('now')
         WHERE organization_id = ?
      `).run(state, input.provider, effectiveStartIso, new Date(end).toISOString(), input.providerReference,
        input.amountMinor, input.currency, input.organizationId);
      if (input.completeCheckoutAttempt) {
        this.markCheckoutCompleted(input.provider, input.providerReference);
      }
      this.db.prepare("UPDATE billing_webhook_events SET status = 'processed', processed_at = datetime('now') WHERE provider = ? AND provider_event_id = ?")
        .run(input.provider, input.eventId);
      this.audit(input.organizationId, "provider", "payment_verified", oldState, state, input.providerReference, `${input.amountMinor} ${input.currency}`);
      return true;
    })();
  }

  markPaymentFailed(input: { organizationId: number; provider: string; reference: string; failureCode: string; eventId: string }): boolean {
    return this.db.transaction(() => {
      const subscription = this.get(input.organizationId);
      if (!subscription) throw new Error("Billing record not found");
      const payment = this.db.prepare(`SELECT status, period_start FROM billing_payments
        WHERE provider = ? AND provider_reference = ? AND organization_id = ?`)
        .get(input.provider, input.reference, input.organizationId) as { status: BillingPaymentStatus; period_start: string | null } | undefined;
      if (!payment || payment.status === "paid" || payment.status === "refunded" || payment.status === "reversed") return false;
      const failureCode = input.failureCode.slice(0, 100);
      this.db.prepare(`UPDATE billing_payments SET status = 'failed', failure_code = ?,
        charge_authorization_ciphertext = NULL, charge_email = NULL, updated_at = datetime('now')
        WHERE provider = ? AND provider_reference = ? AND organization_id = ?`)
        .run(failureCode, input.provider, input.reference, input.organizationId);
      const expectedPeriodStart = subscription.current_period_verified
        ? subscription.current_period_end
        : subscription.trial_ends_at;
      const isCurrentCharge = Boolean(payment.period_start && expectedPeriodStart &&
        new Date(payment.period_start).getTime() === new Date(expectedPeriodStart).getTime());
      const affectsCurrentSubscription =
        (subscription.status === "payment_pending" && isCurrentCharge) ||
        (subscription.status === "payment_failed" && subscription.last_payment_reference === input.reference);
      this.db.prepare(`
        INSERT OR IGNORE INTO billing_webhook_events (provider, provider_event_id, body_sha256, status, processed_at)
        VALUES (?, ?, '', 'processed', datetime('now'))
      `).run(input.provider, input.eventId);
      if (!affectsCurrentSubscription) {
        this.audit(input.organizationId, "provider", "stale_payment_failure_ignored", subscription.status, subscription.status,
          input.reference, `Stale failure recorded without changing current entitlement: ${failureCode}`);
        return false;
      }
      const oldState = subscription.status;
      this.db.prepare(`
        UPDATE billing_subscriptions SET status = 'payment_failed', last_payment_status = 'failed',
               last_failure_code = ?, last_payment_reference = ?, updated_at = datetime('now')
         WHERE organization_id = ?
      `).run(failureCode, input.reference, input.organizationId);
      this.audit(input.organizationId, "provider", "payment_failed", oldState, "payment_failed", input.reference, failureCode);
      return true;
    })();
  }

  requestCancelAtPeriodEnd(organizationId: number, actor: string, now: string): BillingSubscription {
    const nowIso = new Date(now).toISOString();
    const nowMs = Date.parse(nowIso);
    return this.db.transaction(() => {
      const current = this.get(organizationId);
      if (!current || !["trialing", "payment_pending", "active", "payment_failed", "cancel_at_period_end"].includes(current.status)) {
        throw new Error("Subscription cannot be canceled in its current state");
      }
      if (current.cancel_at_period_end && current.cancelled_at) {
        return current;
      }
      const periodActive = current.current_period_verified &&
        Boolean(current.current_period_end) &&
        Date.parse(current.current_period_end!) > nowMs;
      const trialActive = current.status === "trialing" &&
        Boolean(current.trial_ends_at) &&
        Date.parse(current.trial_ends_at!) > nowMs;
      const nextStatus: BillingSubscriptionStatus = periodActive
        ? "cancel_at_period_end"
        : trialActive
          ? "trialing"
          : "canceled";
      this.db.prepare(`
        UPDATE billing_subscriptions SET cancel_at_period_end = 1, cancelled_at = COALESCE(cancelled_at, ?),
               status = ?, updated_at = datetime('now')
         WHERE organization_id = ?
      `).run(nowIso, nextStatus, organizationId);
      const updated = this.get(organizationId)!;
      this.audit(organizationId, actor, "subscription_cancel_requested", current.status, updated.status, null, "Future renewal canceled.");
      return updated;
    })();
  }

  storeVerifiedAuthorization(input: {
    organizationId: number;
    provider: string;
    customerReference: string;
    encryptedAuthorization: string;
    cardBrand: string | null;
    cardLast4: string | null;
    verifiedAt: string;
  }): void {
    const verifiedAt = new Date(input.verifiedAt).toISOString();
    const result = this.db.prepare(`UPDATE billing_subscriptions SET provider = ?, provider_customer_ref = ?,
      provider_authorization_ciphertext = ?, card_auth_reusable = 1, card_brand = ?,
      card_last4 = ?, card_verified_at = ?, updated_at = datetime('now') WHERE organization_id = ?`)
      .run(input.provider, input.customerReference, input.encryptedAuthorization,
        input.cardBrand?.slice(0, 40) ?? null, input.cardLast4 && /^\d{4}$/.test(input.cardLast4) ? input.cardLast4 : null,
        verifiedAt, input.organizationId);
    if (result.changes !== 1) throw new Error("Billing record not found");
  }

  listOverview(): BillingSubscription[] {
    return (this.db.prepare(`${SELECT_SUBSCRIPTION} ORDER BY
      CASE status WHEN 'payment_failed' THEN 0 WHEN 'payment_pending' THEN 1 WHEN 'trialing' THEN 2 WHEN 'active' THEN 3 ELSE 4 END,
      COALESCE(trial_ends_at, current_period_end, created_at) ASC`).all() as BillingRow[]).map((row) => fromRow(row)!);
  }

  listPayments(organizationId: number, limit = 50): Array<Record<string, unknown>> {
    const safeLimit = Math.max(1, Math.min(100, Math.trunc(limit)));
    return this.db.prepare(`SELECT provider, provider_reference, kind, amount_minor, currency, status, refund_status,
                                   period_start, period_end, failure_code, paid_at, created_at
                              FROM billing_payments WHERE organization_id = ? ORDER BY id DESC LIMIT ?`)
      .all(organizationId, safeLimit) as Array<Record<string, unknown>>;
  }

  private audit(organizationId: number | null, actor: string, event: string, from: string | null, to: string | null, reference: string | null, detail: string): void {
    this.db.prepare(`INSERT INTO billing_audit_events (organization_id, actor, event, from_state, to_state, provider_reference, detail)
                     VALUES (?, ?, ?, ?, ?, ?, ?)`).run(organizationId, actor, event, from, to, reference, detail.slice(0, 300));
  }
}
