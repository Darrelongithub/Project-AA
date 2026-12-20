import { createHash, randomUUID } from "node:crypto";
import { BillingRepository, type BillingCheckoutAttempt } from "../db/billing";
import type { Repo } from "../db/repo";
import { decryptBillingSecret, encryptBillingSecret } from "./crypto";
import { PaystackClient, PaystackError, type PaystackTransaction } from "./paystack";
import { routeSignedTopup } from "./topup-reconciliation";
import { log } from "../util/log";
import { billingAccess } from "./policy";
import {
  BILLING_CARD_UPDATE_TERMS_VERSION,
  BILLING_RECOVERY_TERMS_VERSION,
  BILLING_TRIAL_TERMS_VERSION,
  GRANDFATHERED_BILLING_TERMS_VERSIONS,
  KES20000_MONTHLY_PRICE_MINOR,
  LEGACY_BILLING_TERMS_VERSIONS,
  PLAN_PRICE_LABEL,
  SUBSCRIPTION_PLAN,
  cardVerificationLabel,
  cardVerificationMinor,
  minorAmountLabel,
  monthlyChargeForTerms,
  monthlyChargeWithDiscount,
  type MonthlyTermsCharge,
} from "./plans";

export const BILLING_TERMS_VERSION = BILLING_TRIAL_TERMS_VERSION;
export {
  BILLING_CARD_UPDATE_TERMS_VERSION,
  BILLING_RECOVERY_TERMS_VERSION,
  BILLING_TRIAL_TERMS_VERSION,
  GRANDFATHERED_BILLING_TERMS_VERSIONS,
  LEGACY_BILLING_TERMS_VERSIONS,
};

/**
 * Terms versions: NEW consents/checkouts always receive one of the current
 * `usd155-*` versions (US$155/month, USD). The persisted `kes7500-*` and
 * `kes20000-*` versions are grandfathered consent on existing subscriptions/
 * checkout attempts and are still accepted when reconciling those pre-existing
 * records (see GRANDFATHERED_BILLING_TERMS_VERSIONS and monthlyChargeForTerms)
 * — they are never issued for new flows.
 *
 * `currency` exists so trial/card-update consent copy names the verification
 * debit in the currency that flow will actually charge (new flows: USD).
 */
export function billingConsentText(
  purpose: "card_setup" | "manual_recovery",
  startingTrial: boolean,
  currency: string = SUBSCRIPTION_PLAN.currency,
  monthlyPriceLabel?: string,
): string {
  const verification = cardVerificationLabel(currency);
  // The monthly price shown in consent is the current plan price for the
  // currency the new checkout will be issued under — or the caller-supplied
  // agreed label when an operator discount applies to this workspace, so
  // consent names the exact amount that will be charged.
  const price = monthlyPriceLabel ?? (currency === SUBSCRIPTION_PLAN.currency
    ? PLAN_PRICE_LABEL
    : minorAmountLabel(currency, KES20000_MONTHLY_PRICE_MINOR));
  if (purpose === "manual_recovery") return `I authorize an immediate ${price} payment for one month of access and recurring ${price} monthly charges thereafter until I cancel future renewals from Billing. Automatic renewal requires a reusable card authorization; if this card cannot be saved for renewals, I will need to add a reusable card before the next billing date.`;
  if (startingTrial) return `I agree that my card will be verified with a ${verification} transaction that will be refunded after verification. My 7-day free trial starts after card verification. Unless I cancel, I authorize ${price} monthly charges beginning when the trial ends. I can cancel future renewals from Billing.`;
  return `I agree that my card will be verified with a ${verification} transaction that will be refunded after verification. This does not restart or extend my existing trial or paid period. I authorize ${price} monthly renewals at the scheduled billing date until I cancel from Billing.`;
}

function consentVersion(purpose: "card_setup" | "manual_recovery", startingTrial: boolean): string {
  if (purpose === "manual_recovery") return BILLING_RECOVERY_TERMS_VERSION;
  return startingTrial ? BILLING_TERMS_VERSION : BILLING_CARD_UPDATE_TERMS_VERSION;
}
const BILLING_PROVIDER = "paystack";

export function requirePublicAppUrl(): string {
  const value = process.env.PUBLIC_APP_URL?.trim();
  if (!value) throw new PaystackError("PUBLIC_APP_URL is required for hosted checkout", "billing_config_missing");
  let url: URL;
  try { url = new URL(value); } catch { throw new PaystackError("PUBLIC_APP_URL is invalid", "billing_config_missing"); }
  if (url.protocol !== "https:" && process.env.NODE_ENV !== "test") throw new PaystackError("PUBLIC_APP_URL must use HTTPS", "billing_config_missing");
  if (url.username || url.password || url.search || url.hash) throw new PaystackError("PUBLIC_APP_URL must be a clean origin/path", "billing_config_missing");
  return url.toString().replace(/\/$/, "");
}

export async function beginBillingCheckout(input: {
  repo: Repo;
  organizationId: number;
  purpose: "card_setup" | "manual_recovery";
  email: string;
  consented: boolean;
}): Promise<string> {
  if (process.env.RESTORE_DRILL === "1") {
    throw new PaystackError("Restore drill: billing is disabled in this environment", "restore_drill");
  }
  if (input.repo.isOrganizationSuspended(input.organizationId)) {
    throw new PaystackError("This workspace is suspended; billing cannot start until the platform operator reactivates it", "workspace_suspended");
  }
  if (!input.consented) throw new PaystackError("Recurring billing consent is required", "consent_required");
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(input.email.trim())) throw new PaystackError("Enter a valid billing email", "invalid_email");
  const provider = new PaystackClient();
  // Validate encryption configuration before exposing a checkout URL: successful
  // tokenization must never produce an authorization we cannot store safely.
  encryptBillingSecret("configuration-check");
  const publicUrl = requirePublicAppUrl();
  const reference = `pa_${randomUUID().replace(/-/g, "")}`;
  const now = new Date();
  const billing = new BillingRepository(input.repo.db);
  const currentSubscription = billing.get(input.organizationId);
  if (!currentSubscription) throw new PaystackError("Billing record is missing", "billing_record_missing");
  if (currentSubscription.entitlement_revoked_at) {
    throw new PaystackError("Subscription entitlement has been revoked; operator review is required", "entitlement_revoked");
  }
  if (input.purpose === "manual_recovery") {
    const entitlement = billingAccess(currentSubscription, now);
    if (currentSubscription.status !== "payment_failed" || currentSubscription.cancel_at_period_end || entitlement.decision === "full_access") {
      throw new PaystackError("A recovery payment is not available for this subscription state", "recovery_not_available");
    }
  }
  const startingTrial = input.purpose === "card_setup" && currentSubscription.status === "card_required" && !currentSubscription.trial_started_at;
  const termsVersion = consentVersion(input.purpose, startingTrial);
  // Amount AND currency are bound to the terms version this checkout issues.
  // An operator discount for this workspace (current USD terms only) is
  // baked into the agreed monthly snapshot persisted on the attempt, so
  // verification and renewals charge exactly what was consented here.
  const terms = monthlyChargeForTerms(termsVersion);
  const agreed = monthlyChargeWithDiscount(termsVersion, billing.getOrganizationDiscountPercent(input.organizationId));
  const attempt = billing.createCheckoutAttempt({
    organizationId: input.organizationId,
    provider: BILLING_PROVIDER,
    reference,
    purpose: input.purpose,
    billingEmail: input.email,
    consentVersion: termsVersion,
    consentedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + 30 * 60_000).toISOString(),
    monthlyAmountMinor: agreed.amountMinor,
    monthlyCurrency: agreed.currency,
  });
  try {
    const checkout = await provider.initializeCardCheckout({
      email: attempt.billing_email,
      amountMinor: input.purpose === "card_setup" ? cardVerificationMinor(terms.currency) : agreed.amountMinor,
      currency: terms.currency,
      reference,
      callbackUrl: `${publicUrl}/billing/paystack/callback`,
      metadata: {
        billing_org_id: input.organizationId,
        billing_attempt: input.purpose,
        billing_terms: termsVersion,
      },
    });
    return checkout.authorizationUrl;
  } catch (error) {
    new BillingRepository(input.repo.db).markCheckoutFailure(BILLING_PROVIDER, reference,
      error instanceof PaystackError ? error.code : "checkout_init_failed");
    throw error;
  }
}

function primitiveId(value: unknown): string | null {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}

export function paystackEventId(event: string, data: Record<string, unknown>): string {
  const reference =
    primitiveId(data.reference) ??
    primitiveId(data.transaction_reference) ??
    "unknown";
  const id = primitiveId(data.id) ?? primitiveId(data.refund_reference) ?? "no-id";
  const raw = `${event}:${id}:${reference}`;
  if (raw.length <= 190) return raw;
  const digest = createHash("sha256").update(raw).digest("hex").slice(0, 32);
  return `${raw.slice(0, 157)}:${digest}`;
}

function metadataObject(value: PaystackTransaction["metadata"]): Record<string, unknown> {
  if (typeof value === "string") {
    try {
      const parsed: unknown = JSON.parse(value);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
    } catch { return {}; }
  }
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function parsePositiveInt(value: unknown): number | null {
  if (typeof value === "number") return Number.isSafeInteger(value) && value > 0 ? value : null;
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const n = Number(value.trim());
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  }
  return null;
}

function normalizeEmail(value: string): string {
  return value.trim().normalize("NFC").toLowerCase();
}

function addMonth(dateIso: string): string {
  const date = new Date(dateIso);
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth() + 1;
  const day = Math.min(date.getUTCDate(), new Date(Date.UTC(year, month + 1, 0)).getUTCDate());
  return new Date(Date.UTC(year, month, day, date.getUTCHours(), date.getUTCMinutes(), date.getUTCSeconds(), date.getUTCMilliseconds())).toISOString();
}

function assertAttemptMetadata(transaction: PaystackTransaction, attempt: BillingCheckoutAttempt): void {
  const metadata = metadataObject(transaction.metadata);
  // Deliberate accept-set: the stored `consent_version` on the checkout attempt
  // is the source of truth. It is either a current usd155-* version issued for
  // this checkout or a grandfathered kes7500-*/kes20000-* version persisted on
  // a pre-existing checkout (GRANDFATHERED_BILLING_TERMS_VERSIONS). The provider
  // metadata must echo that exact stored version — so old KES attempts still
  // reconcile, while a new checkout can never be settled against an old version
  // or vice versa.
  const acceptedTermsVersions = new Set([attempt.consent_version]);
  const matchesStoredVersion = typeof metadata.billing_terms === "string" && acceptedTermsVersions.has(metadata.billing_terms);
  if (parsePositiveInt(metadata.billing_org_id) !== attempt.organization_id || metadata.billing_attempt !== attempt.purpose || !matchesStoredVersion) {
    throw new PaystackError("Payment metadata does not match the stored checkout intent", "checkout_metadata_mismatch");
  }
  if (normalizeEmail(transaction.customer.email) !== normalizeEmail(attempt.billing_email)) {
    throw new PaystackError("Payment email does not match the billing intent", "checkout_customer_mismatch");
  }
}

async function processVerifiedTransaction(
  repo: Repo,
  provider: PaystackClient,
  transaction: PaystackTransaction,
  options: { callback?: boolean; bodySha256?: string; eventId?: string } = {},
): Promise<{ outcome: "trial_started" | "card_updated" | "payment_applied" | "already_processed" | "pending" | "card_not_reusable"; organizationId: number }> {
  const billing = new BillingRepository(repo.db);
  const attempt = billing.getCheckoutAttempt(BILLING_PROVIDER, transaction.reference);
  if (!attempt) throw new PaystackError("No internal checkout intent exists for this reference", "checkout_intent_not_found");
  assertAttemptMetadata(transaction, attempt);
  // The expected amount AND currency are bound to the consent version stored on
  // the attempt: new usd155-* checkouts expect the current plan price in USD
  // (or the USD verification debit for card setup); grandfathered
  // kes7500-*/kes20000-* checkouts still expect the exact KES amount and
  // currency they consented to.
  const terms: MonthlyTermsCharge = monthlyChargeForTerms(attempt.consent_version);
  // Recovery checkouts settle at the agreed monthly snapshot recorded at
  // consent time (operator discount included); legacy attempts without a
  // snapshot derive from the consent version as before.
  const agreedCurrency = attempt.monthly_currency === "USD" || attempt.monthly_currency === "KES"
    ? attempt.monthly_currency
    : terms.currency;
  const expectedAmount = attempt.purpose === "card_setup"
    ? cardVerificationMinor(terms.currency)
    : (Number.isSafeInteger(attempt.monthly_amount_minor) ? (attempt.monthly_amount_minor as number) : terms.amountMinor);
  if (transaction.status !== "success") {
    if (["failed", "abandoned", "reversed"].includes(transaction.status)) billing.markCheckoutFailure(BILLING_PROVIDER, transaction.reference, `provider_${transaction.status}`);
    return { outcome: "pending", organizationId: attempt.organization_id };
  }
  if (transaction.amount !== expectedAmount || transaction.currency !== agreedCurrency || transaction.channel !== "card") {
    throw new PaystackError("Verified payment amount, currency, or channel did not match the intent", "payment_mismatch");
  }
  if (!transaction.paid_at || !Number.isFinite(Date.parse(transaction.paid_at))) throw new PaystackError("Verified transaction has no valid paid timestamp", "invalid_paid_at");

  if (attempt.purpose === "card_setup") {
    if (!transaction.authorization.authorization_code || !transaction.authorization.reusable) {
      billing.rejectNonReusableCard({ provider: BILLING_PROVIDER, reference: transaction.reference, paidAt: transaction.paid_at });
      if (billing.claimSetupRefund(BILLING_PROVIDER, transaction.reference)) {
        try {
          const refundState = await provider.refundTransaction(transaction.reference, expectedAmount);
          billing.markCheckoutRefunded(BILLING_PROVIDER, transaction.reference, refundState);
        } catch (error) {
          if (error instanceof PaystackError && !error.retryable && !isProviderCredentialError(error)) {
            billing.markCheckoutRefundNeedsAttention(BILLING_PROVIDER, transaction.reference);
          } else {
            billing.retrySetupRefund(BILLING_PROVIDER, transaction.reference);
          }
        }
      }
      return { outcome: "card_not_reusable" as const, organizationId: attempt.organization_id };
    }
    const completed = billing.completeCardSetup({
      provider: BILLING_PROVIDER,
      reference: transaction.reference,
      encryptedAuthorization: encryptBillingSecret(transaction.authorization.authorization_code),
      customerReference: transaction.customer.customer_code,
      cardBrand: transaction.authorization.brand ?? transaction.authorization.card_type ?? null,
      cardLast4: transaction.authorization.last4 ?? null,
      paidAt: transaction.paid_at,
      now: new Date().toISOString(),
    });
    // The trial starts only after card verification. The verification debit
    // (KES 3 or USD 2, per the attempt's terms currency) is not a plan
    // payment; request its refund exactly once and retry if needed.
    if (billing.claimSetupRefund(BILLING_PROVIDER, transaction.reference)) {
      try {
        const refundState = await provider.refundTransaction(transaction.reference, expectedAmount);
        billing.markCheckoutRefunded(BILLING_PROVIDER, transaction.reference, refundState);
      } catch (error) {
        if (error instanceof PaystackError && !error.retryable && !isProviderCredentialError(error)) {
          billing.markCheckoutRefundNeedsAttention(BILLING_PROVIDER, transaction.reference);
        } else {
          billing.retrySetupRefund(BILLING_PROVIDER, transaction.reference);
        }
        log(`billing_refund_deferred organizationId=${completed.organizationId}`, "warn");
      }
    }
    return { outcome: completed.startedTrialByAttempt ? "trial_started" : "card_updated", organizationId: completed.organizationId };
  }

  const subscription = billing.get(attempt.organization_id);
  if (!subscription) throw new PaystackError("Billing subscription no longer exists", "billing_record_missing");
  // The owner can update their billing email/card in the recovery checkout.
  // Apply the card update atomically inside applyVerifiedPayment so replays or
  // rejected payments (e.g. revoked entitlements) never overwrite newer cards.
  const authorizationUpdate = transaction.authorization.reusable && transaction.authorization.authorization_code
    ? {
        reusable: true as const,
        customerReference: transaction.customer.customer_code,
        encryptedAuthorization: encryptBillingSecret(transaction.authorization.authorization_code),
        cardBrand: transaction.authorization.brand ?? transaction.authorization.card_type ?? null,
        cardLast4: transaction.authorization.last4 ?? null,
        verifiedAt: transaction.paid_at,
      }
    : {
        reusable: false as const,
        customerReference: transaction.customer.customer_code,
        cardBrand: transaction.authorization.brand ?? transaction.authorization.card_type ?? null,
        cardLast4: transaction.authorization.last4 ?? null,
        verifiedAt: transaction.paid_at,
      };
  const start = subscription.current_period_verified &&
      subscription.current_period_end &&
      Date.parse(subscription.current_period_end) > Date.now()
    ? subscription.current_period_end
    : transaction.paid_at;
  const periodStart = new Date(start).toISOString();
  const periodEnd = addMonth(periodStart);
  const eventId = options.eventId ?? `callback:${transaction.reference}:${transaction.id}`;
  const bodySha256 = options.bodySha256;
  const idempotencyKey = `checkout:${transaction.reference}`;
  const applied = billing.applyVerifiedPayment({
    organizationId: attempt.organization_id,
    provider: BILLING_PROVIDER,
    providerReference: transaction.reference,
    idempotencyKey,
    kind: "manual_recovery",
    amountMinor: expectedAmount,
    currency: agreedCurrency,
    periodStart,
    periodEnd,
    paidAt: transaction.paid_at,
    eventId,
    authorizationUpdate,
    completeCheckoutAttempt: true,
    ...(bodySha256 ? { bodySha256 } : {}),
  });
  return { outcome: applied ? "payment_applied" : "already_processed", organizationId: attempt.organization_id };
}

export async function verifyAndProcessCheckout(repo: Repo, reference: string): Promise<{ outcome: string; organizationId: number }> {
  const provider = new PaystackClient();
  const transaction = await provider.verifyTransaction(reference);
  return processVerifiedTransaction(repo, provider, transaction);
}

export async function handlePaystackWebhook(repo: Repo, rawBody: Buffer, signature: string | undefined): Promise<{ duplicate: boolean; outcome: string }> {
  const provider = new PaystackClient();
  if (!provider.verifyWebhookSignature(rawBody, signature)) throw new PaystackError("Invalid Paystack webhook signature", "invalid_signature");
  const { parsePaystackWebhook } = await import("./paystack");
  const webhook = parsePaystackWebhook(rawBody);
  const eventId = paystackEventId(webhook.event, webhook.data);
  const bodySha256 = createHash("sha256").update(rawBody).digest("hex");
  const topup = await routeSignedTopup(repo.db, provider, webhook, bodySha256);
  if (topup) return topup;
  const billing = new BillingRepository(repo.db);
  const begin = billing.beginWebhookEvent(BILLING_PROVIDER, eventId, bodySha256);
  if (begin === "processed") return { duplicate: true, outcome: "already_processed" };
  try {
    if (webhook.event === "charge.success") {
      const reference = typeof webhook.data.reference === "string" ? webhook.data.reference : "";
      if (!reference) throw new PaystackError("Successful charge webhook is missing its reference", "invalid_webhook");
      const verified = await provider.verifyTransaction(reference);
      const checkout = billing.getCheckoutAttempt(BILLING_PROVIDER, reference);
      let outcome: string;
      if (checkout) {
        const result = await processVerifiedTransaction(repo, provider, verified, { eventId, bodySha256 });
        outcome = result.outcome;
      } else {
        // Automatic renewals are created as payment-ledger claims, not checkout
        // attempts. Route their success through the same verified/idempotent
        // payment application as reconciliation rather than endlessly 500ing.
        const details = billing.chargeDetails(BILLING_PROVIDER, reference);
        if (!details) throw new PaystackError("No internal payment intent exists for this reference", "payment_intent_not_found");
        if (details.status === "paid") outcome = "already_processed";
        else {
          if (verified.status !== "success") throw new PaystackError("Charge-success event does not verify as successful", "payment_status_mismatch");
          applyVerifiedRenewal(billing, details, verified, eventId, bodySha256);
          outcome = "payment_applied";
        }
      }
      billing.finishWebhookEvent(BILLING_PROVIDER, eventId, "processed");
      return { duplicate: false, outcome };
    }
    if (webhook.event === "charge.failed") {
      const reference = typeof webhook.data.reference === "string" ? webhook.data.reference : "";
      const attempt = reference ? billing.getCheckoutAttempt(BILLING_PROVIDER, reference) : null;
      if (attempt) billing.markCheckoutFailure(BILLING_PROVIDER, reference, "provider_charge_failed");
      else {
        const pending = reference ? billing.chargeDetails(BILLING_PROVIDER, reference) : null;
        if (pending) billing.markPaymentFailed({
          organizationId: pending.organization_id,
          provider: BILLING_PROVIDER,
          reference,
          failureCode: "provider_charge_failed",
          eventId,
        });
      }
      billing.finishWebhookEvent(BILLING_PROVIDER, eventId, "processed");
      return { duplicate: false, outcome: "failure_recorded" };
    }
    if (["refund.pending", "refund.processing", "refund.processed", "refund.failed", "refund.needs-attention"].includes(webhook.event)) {
      const reference = typeof webhook.data.transaction_reference === "string" && webhook.data.transaction_reference.trim()
        ? webhook.data.transaction_reference.trim()
        : typeof webhook.data.reference === "string" && webhook.data.reference.trim()
          ? webhook.data.reference.trim()
          : "";
      if (!reference) throw new PaystackError("Refund webhook is missing its reference", "invalid_webhook");
      const updateOutcome = webhook.event === "refund.processed"
        ? billing.markCheckoutRefunded(BILLING_PROVIDER, reference, "processed")
        : webhook.event === "refund.failed"
          ? billing.markCheckoutRefunded(BILLING_PROVIDER, reference, "failed")
          : webhook.event === "refund.needs-attention"
            ? billing.markCheckoutRefundNeedsAttention(BILLING_PROVIDER, reference)
            : billing.markCheckoutRefunded(BILLING_PROVIDER, reference, "pending");
      if (updateOutcome === "before_charge") {
        throw new PaystackError("Refund event arrived before verified card setup", "refund_before_charge", true);
      }
      if (updateOutcome === "not_card_setup") {
        const orgId = billing.recordPlanRefundNotice(BILLING_PROVIDER, reference, webhook.event);
        log(`billing_plan_refund_review organizationId=${orgId ?? "unknown"} event=${webhook.event}`, "warn");
        billing.finishWebhookEvent(BILLING_PROVIDER, eventId, "ignored");
        return { duplicate: false, outcome: "ignored" };
      }
      if (updateOutcome === "not_found") {
        log(`billing_refund_unknown_reference event=${webhook.event}`, "warn");
        billing.finishWebhookEvent(BILLING_PROVIDER, eventId, "ignored");
        return { duplicate: false, outcome: "ignored" };
      }
      billing.finishWebhookEvent(BILLING_PROVIDER, eventId, "processed");
      return { duplicate: false, outcome: "refund_updated" };
    }
    billing.finishWebhookEvent(BILLING_PROVIDER, eventId, "ignored");
    return { duplicate: false, outcome: "ignored" };
  } catch (error) {
    billing.finishWebhookEvent(BILLING_PROVIDER, eventId, "failed", error instanceof PaystackError ? error.code : "processing_failed");
    throw error;
  }
}

function applyVerifiedRenewal(
  billing: BillingRepository,
  details: NonNullable<ReturnType<BillingRepository["chargeDetails"]>>,
  tx: PaystackTransaction,
  eventId: string,
  bodySha256?: string,
): boolean {
  const subscription = billing.get(details.organization_id);
  if (!subscription || !details.expected_customer_ref ||
      tx.status !== "success" || tx.channel !== "card" ||
      tx.amount !== details.amount_minor || tx.currency !== details.currency ||
      tx.customer.customer_code !== details.expected_customer_ref ||
      !tx.paid_at || !Number.isFinite(Date.parse(tx.paid_at)) ||
      !details.period_start || !details.period_end) {
    throw new PaystackError("Recurring payment verification mismatch", "payment_mismatch");
  }
  if (details.kind !== "trial_conversion" && details.kind !== "monthly_renewal") {
    throw new PaystackError("Payment intent is not a recurring charge", "payment_intent_mismatch");
  }
  const snapshot = {
    customerReference: tx.customer.customer_code,
    encryptedAuthorization: details.authorization_ciphertext,
  };
  const authorizationUpdate = tx.authorization.reusable && tx.authorization.authorization_code
    ? {
        reusable: true as const,
        customerReference: tx.customer.customer_code,
        encryptedAuthorization: encryptBillingSecret(tx.authorization.authorization_code),
        cardBrand: tx.authorization.brand ?? tx.authorization.card_type ?? null,
        cardLast4: tx.authorization.last4 ?? null,
        verifiedAt: tx.paid_at,
        requireCurrentSnapshot: snapshot,
      }
    : undefined;
  return billing.applyVerifiedPayment({
    organizationId: details.organization_id,
    provider: BILLING_PROVIDER,
    providerReference: tx.reference,
    idempotencyKey: details.idempotency_key,
    kind: details.kind,
    amountMinor: tx.amount,
    currency: tx.currency,
    periodStart: details.period_start,
    periodEnd: details.period_end,
    paidAt: tx.paid_at,
    eventId,
    ...(authorizationUpdate ? { authorizationUpdate } : {}),
    ...(bodySha256 ? { bodySha256 } : {}),
  });
}

function isProviderCredentialError(error: unknown): error is PaystackError {
  return error instanceof PaystackError && (error.code === "http_401" || error.code === "http_403");
}

function isDefinitiveChargeRejection(error: unknown): error is PaystackError {
  // Only a concrete client rejection of the charge request is a card/payment
  // failure. A mismatched response or unknown HTTP error may hide a debit.
  return error instanceof PaystackError && (error.code === "http_400" || error.code === "http_422");
}

async function issueClaimedCharge(
  billing: BillingRepository,
  provider: PaystackClient,
  details: { organization_id: number; email: string | null; authorization_ciphertext: string | null; amount_minor: number; currency: string },
  reference: string,
  deferUntil: string,
): Promise<void> {
  if (!details.authorization_ciphertext || !details.email) {
    billing.deferPaymentCheck(BILLING_PROVIDER, reference, deferUntil);
    log(`billing_renewal_missing_charge_snapshot organizationId=${details.organization_id}`, "error");
    return;
  }
  let authorizationCode: string;
  try {
    authorizationCode = decryptBillingSecret(details.authorization_ciphertext);
  } catch {
    billing.deferPaymentCheck(BILLING_PROVIDER, reference, deferUntil);
    log(`billing_renewal_decrypt_failed organizationId=${details.organization_id}`, "error");
    return;
  }
  // Record the charge attempt BEFORE calling Paystack so a mid-flight crash or
  // concurrent process cannot issue a second debit on the same intent.
  if (!billing.claimChargeAttempt(BILLING_PROVIDER, reference, deferUntil)) return;
  try {
    await provider.chargeAuthorization({
      email: details.email,
      authorizationCode,
      amountMinor: details.amount_minor,
      currency: details.currency,
      reference,
    });
  } catch (chargeError) {
    if (isProviderCredentialError(chargeError)) {
      billing.releaseUnauthenticatedChargeAttempt(BILLING_PROVIDER, reference, deferUntil);
      log(`billing_provider_auth_deferred organizationId=${details.organization_id}`, "error");
    } else if (isDefinitiveChargeRejection(chargeError)) {
      // A provider-declared rejection of the debit itself is a definitive
      // failure; a transport/409 result remains ambiguous and is reconciled.
      billing.markPaymentFailed({
        organizationId: details.organization_id,
        provider: BILLING_PROVIDER,
        reference,
        failureCode: chargeError.code,
        eventId: `charge-failed:${reference}`,
      });
    } else {
      log(`billing_renewal_charge_deferred organizationId=${details.organization_id}`, "warn");
    }
  }
}

async function settlePendingRenewal(
  repo: Repo,
  provider: PaystackClient,
  pending: ReturnType<BillingRepository["pendingPayments"]>[number],
  now: Date,
): Promise<void> {
  const billing = new BillingRepository(repo.db);
  const details = billing.chargeDetails(pending.provider, pending.provider_reference);
  if (!details) return;
  const deferUntil = new Date(now.getTime() + 5 * 60_000).toISOString();
  const defer = (level: "warn" | "error" = "warn"): void => {
    billing.deferPaymentCheck(BILLING_PROVIDER, pending.provider_reference, deferUntil);
    log(`billing_renewal_verify_deferred organizationId=${details.organization_id}`, level);
  };

  let tx: PaystackTransaction;
  try {
    tx = await provider.verifyTransaction(pending.provider_reference);
  } catch (error) {
    // Provider credentials/account permissions are installation failures, not a
    // card decline. Do not burn a charge attempt or unlock recovery checkout.
    if (isProviderCredentialError(error)) {
      defer("error");
      log(`billing_provider_auth_deferred organizationId=${details.organization_id}`, "error");
      return;
    }

    // A reference that is still absent can be charged only if no charge request
    // has ever been issued for this intent AND the live subscription is still
    // eligible to be charged with this exact reusable authorization.
    if (error instanceof PaystackError && error.code === "http_404" && details.attempt_count === 0) {
      const sub = billing.get(details.organization_id);
      const expectedPeriodStart = !sub
        ? null
        : details.kind === "trial_conversion"
          ? (!sub.current_period_verified ? sub.trial_ends_at : null)
          : (sub.current_period_verified ? sub.current_period_end : null);
      const periodMatches = Boolean(
        expectedPeriodStart &&
        details.period_start &&
        Date.parse(expectedPeriodStart) === Date.parse(details.period_start),
      );
      if (!sub || sub.cancel_at_period_end || sub.entitlement_revoked_at || sub.status !== "payment_pending" || !periodMatches) {
        const failureCode = sub?.cancel_at_period_end
          ? "canceled_before_charge"
          : sub?.entitlement_revoked_at
            ? "revoked_before_charge"
            : "superseded_before_charge";
        billing.markPaymentFailed({
          organizationId: details.organization_id,
          provider: BILLING_PROVIDER,
          reference: pending.provider_reference,
          failureCode,
          eventId: `void-uncharged:${pending.provider_reference}`,
        });
        return;
      }
      if (!sub.card_auth_reusable || !sub.provider_authorization_ciphertext || sub.provider_authorization_ciphertext !== details.authorization_ciphertext) {
        defer("error");
        log(`billing_renewal_authorization_changed organizationId=${details.organization_id}`, "error");
        return;
      }
      await issueClaimedCharge(billing, provider, details, pending.provider_reference, deferUntil);
      return;
    }

    // Any non-terminal verification result—including repeated 404, malformed
    // provider responses, and temporary API failures—stays pending. Only a
    // verified failed/abandoned/reversed transaction may expose pay-again UI.
    defer("warn");
    return;
  }

  if (tx.status === "success") {
    try {
      applyVerifiedRenewal(billing, details, tx, `verify:${tx.id}:${tx.reference}`);
    } catch (error) {
      // A verified transaction with mismatched facts is an operator exception,
      // not proof that no debit occurred; never invite a second payment.
      defer("error");
      log(`billing_renewal_settlement_review organizationId=${details.organization_id} code=${error instanceof PaystackError ? error.code : "processing_failed"}`, "error");
    }
    return;
  }
  if (["failed", "abandoned", "reversed"].includes(tx.status)) {
    billing.markPaymentFailed({ organizationId: details.organization_id, provider: BILLING_PROVIDER,
      reference: pending.provider_reference, failureCode: `provider_${tx.status}`, eventId: `verify:${tx.id}:${tx.reference}` });
    return;
  }
  // A provider-reported pending/unknown state is not a decline. Never convert
  // prolonged processing into a retryable customer failure that can double-bill.
  defer();
}

export async function runBillingSweep(repo: Repo, now = new Date()): Promise<void> {
  // A restored environment must never initiate a charge.
  if (process.env.RESTORE_DRILL === "1") return;
  if (!process.env.PAYSTACK_SECRET_KEY || !process.env.BILLING_ENCRYPTION_KEY) return;
  const provider = new PaystackClient();
  const billing = new BillingRepository(repo.db);
  for (const { provider: p, reference, amountMinor } of billing.pendingSetupRefunds()) {
    if (p !== BILLING_PROVIDER || !billing.claimSetupRefund(p, reference)) continue;
    try {
      // Refund exactly what that attempt's terms currency charged (KES 3 / USD 2).
      const state = await provider.refundTransaction(reference, amountMinor);
      billing.markCheckoutRefunded(p, reference, state);
    } catch (error) {
      if (error instanceof PaystackError && !error.retryable && !isProviderCredentialError(error)) {
        billing.markCheckoutRefundNeedsAttention(p, reference);
      } else {
        billing.retrySetupRefund(p, reference);
      }
    }
  }
  const deferUntil = new Date(now.getTime() + 5 * 60_000).toISOString();
  for (const due of billing.dueSubscriptions(now.toISOString())) {
    // Suspension stops renewal charges as well as product access. This is a
    // deliberate policy (see docs/tenant-isolation-and-operations.md), not an
    // accident of the schedule: a suspended customer is never billed again
    // until the operator reactivates AND the customer restarts billing.
    if (repo.isOrganizationSuspended(due.organization_id)) {
      log(`billing: renewal skipped — organization #${due.organization_id} is suspended`);
      continue;
    }
    const claim = billing.claimDueCharge({ organizationId: due.organization_id, reference: `pa_${randomUUID().replace(/-/g, "")}`, dueAt: now.toISOString() });
    if (!claim?.claimed) continue;
    const pending = billing.chargeDetails(claim.provider, claim.reference);
    if (!pending) continue;
    await issueClaimedCharge(billing, provider, pending, claim.reference, deferUntil);
  }
  for (const pending of billing.pendingPayments(now.toISOString())) {
    if (pending.provider === BILLING_PROVIDER) await settlePendingRenewal(repo, provider, pending, now);
  }
}
