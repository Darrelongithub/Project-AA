import { afterEach, describe, expect, it } from "vitest";
import { openDb } from "../src/db/db";
import { BillingRepository } from "../src/db/billing";
import { BILLING_RECOVERY_TERMS_VERSION, BILLING_TRIAL_TERMS_VERSION, SUBSCRIPTION_PLAN } from "../src/billing/plans";
import { Repo } from "../src/db/repo";
import { billingAccess } from "../src/billing/policy";

let db: ReturnType<typeof openDb> | undefined;
afterEach(() => { db?.close(); db = undefined; });
function setup(): BillingRepository {
  db = openDb(":memory:");
  db.prepare("INSERT INTO organizations (name) VALUES (?)").run("Tenant one");
  db.prepare("INSERT INTO organizations (name) VALUES (?)").run("Tenant two");
  return new BillingRepository(db);
}

describe("billing persistence", () => {
  it("creates an initial non-entitled state only for an existing organization", () => {
    const billing = setup();
    expect(billing.ensure(1)).toMatchObject({ organization_id: 1, status: "card_required" });
    expect(() => billing.ensure(999)).toThrow("Unknown organization");
  });

  it("initializes billing tracking as part of creating a new organization", () => {
    db = openDb(":memory:");
    const repo = new Repo(db);
    const org = repo.createOrganization({ name: "Fresh tenant" });
    expect(new BillingRepository(db).get(org.id)).toMatchObject({ status: "card_required", organization_id: org.id });
  });

  it("accepts a verified card setup that arrives after a checkout was marked failed", () => {
    const billing = setup();
    billing.ensure(1);
    billing.createCheckoutAttempt({
      organizationId: 1, provider: "provider-test", reference: "late_success", purpose: "card_setup",
      billingEmail: "owner@example.test", consentVersion: BILLING_TRIAL_TERMS_VERSION, consentedAt: "2026-12-06T12:00:00.000Z",
      expiresAt: "2026-12-06T12:30:00.000Z",
    });
    expect(billing.markCheckoutFailure("provider-test", "late_success", "verification_timeout")).toBe(true);
    const completed = billing.completeCardSetup({
      provider: "provider-test", reference: "late_success", encryptedAuthorization: "ciphertext",
      customerReference: "cust_123", cardBrand: "Visa", cardLast4: "4242",
      paidAt: "2026-12-06T12:05:00.000Z", now: "2026-12-06T12:05:01.000Z",
    });
    expect(completed.newlyStartedTrial).toBe(true);
    expect(billing.get(1)).toMatchObject({ status: "trialing", trial_started_at: "2026-12-06T12:05:01.000Z" });
    expect(billing.markCheckoutFailure("provider-test", "late_success", "late_failure_webhook")).toBe(false);
    expect(billing.getCheckoutAttempt("provider-test", "late_success")?.status).toBe("refund_required");
    expect(billing.listPayments(1)[0]).toMatchObject({ status: "paid", refund_status: "required" });
  });

  it("starts one verified, consented seven-day trial and never resets it", () => {
    const billing = setup();
    expect(billing.ensure(1).status).toBe("card_required");
    billing.createCheckoutAttempt({
      organizationId: 1, provider: "provider-test", reference: "trial_once", purpose: "card_setup",
      billingEmail: "owner@example.test", consentVersion: BILLING_TRIAL_TERMS_VERSION, consentedAt: "2026-12-06T12:00:00.000Z",
      expiresAt: "2026-12-06T12:30:00.000Z",
    });
    const first = billing.completeCardSetup({
      provider: "provider-test", reference: "trial_once", encryptedAuthorization: "ciphertext",
      customerReference: "cust_123", cardBrand: "Visa", cardLast4: "4242",
      paidAt: "2026-12-06T12:00:00.000Z", now: "2026-12-06T12:00:00.000Z",
    });
    const duplicate = billing.completeCardSetup({
      provider: "provider-test", reference: "trial_once", encryptedAuthorization: "changed-ciphertext",
      customerReference: "cust_123", cardBrand: "Visa", cardLast4: "4242",
      paidAt: "2026-12-06T12:00:00.000Z", now: "2027-01-01T00:00:00.000Z",
    });
    expect(first.newlyStartedTrial).toBe(true);
    expect(duplicate.newlyStartedTrial).toBe(false);
    expect(Date.parse(billing.get(1)!.trial_ends_at!) - Date.parse(billing.get(1)!.trial_started_at!)).toBe(7 * 86_400_000);
    expect(billing.get(1)?.provider_authorization_ciphertext).toBe("ciphertext");
    expect(billingAccess(billing.get(1), new Date("2026-12-07T12:00:00.000Z")).decision).toBe("full_access");
    expect(billingAccess(billing.get(2), new Date("2026-12-07T12:00:00.000Z")).decision).toBe("billing_only");
  });

  it("starts the trial only after verified reusable card setup and claims the refund once", () => {
    const billing = setup();
    billing.ensure(1);
    billing.createCheckoutAttempt({
      organizationId: 1, provider: "paystack", reference: "setup_ref", purpose: "card_setup",
      billingEmail: "owner@example.test", consentVersion: BILLING_TRIAL_TERMS_VERSION, consentedAt: "2026-12-06T12:00:00.000Z",
      expiresAt: "2026-12-06T12:30:00.000Z",
    });
    const completed = billing.completeCardSetup({
      provider: "paystack", reference: "setup_ref", encryptedAuthorization: "ciphertext",
      customerReference: "CUS_123", cardBrand: "Visa", cardLast4: "4242",
      paidAt: "2026-12-06T12:01:00.000Z", now: "2026-12-06T12:01:00.000Z",
    });
    expect(completed).toMatchObject({ newlyStartedTrial: true, status: "refund_required" });
    expect(billing.get(1)).toMatchObject({ status: "trialing", card_auth_reusable: true, card_last4: "4242" });
    expect(Date.parse(billing.get(1)!.trial_ends_at!) - Date.parse(billing.get(1)!.trial_started_at!)).toBe(7 * 86_400_000);
    expect(billing.claimSetupRefund("paystack", "setup_ref")).toBe(true);
    expect(billing.claimSetupRefund("paystack", "setup_ref")).toBe(false);
  });

  it("refuses automatic charges without verified periods and a reusable stored authorization", () => {
    const billing = setup();
    billing.ensure(1);
    db!.prepare(`UPDATE billing_subscriptions SET status = 'active', provider = 'provider-test',
      provider_customer_ref = 'cust_123', provider_authorization_ciphertext = 'ciphertext',
      card_auth_reusable = 0, current_period_verified = 1,
      current_period_end = '2026-12-06T12:00:00.000Z' WHERE organization_id = 1`).run();
    expect(billing.claimDueCharge({ organizationId: 1, reference: "no_reuse", dueAt: "2026-12-07T00:00:00.000Z" })).toBeNull();

    db!.prepare(`UPDATE billing_subscriptions SET card_auth_reusable = 1, current_period_verified = 0 WHERE organization_id = 1`).run();
    expect(billing.claimDueCharge({ organizationId: 1, reference: "unverified", dueAt: "2026-12-07T00:00:00.000Z" })).toBeNull();

    db!.prepare(`UPDATE billing_subscriptions SET current_period_verified = 1 WHERE organization_id = 1`).run();
    expect(billing.claimDueCharge({ organizationId: 1, reference: "bad_due_date", dueAt: "not-a-date" })).toBeNull();
  });

  it("applies a verified payment idempotently and preserves paid time after renewal failure", () => {
    const billing = setup();
    billing.ensure(1);
    billing.createCheckoutAttempt({
      organizationId: 1, provider: "provider-test", reference: "trial_for_payment", purpose: "card_setup",
      billingEmail: "owner@example.test", consentVersion: BILLING_TRIAL_TERMS_VERSION, consentedAt: "2026-12-06T12:00:00.000Z",
      expiresAt: "2026-12-06T12:30:00.000Z",
    });
    billing.completeCardSetup({
      provider: "provider-test", reference: "trial_for_payment", encryptedAuthorization: "test-ciphertext",
      customerReference: "cust_123", cardBrand: "Visa", cardLast4: "4242",
      paidAt: "2026-12-06T12:00:00.000Z", now: "2026-12-06T12:00:00.000Z",
    });
    const payment = {
      organizationId: 1,
      provider: "provider-test",
      providerReference: "txn_123",
      idempotencyKey: "renewal:1:2026-12-13T12:00:00.000Z",
      kind: "trial_conversion" as const,
      amountMinor: SUBSCRIPTION_PLAN.monthlyPriceMinor,
      currency: "USD",
      periodStart: "2026-12-13T12:00:00.000Z",
      periodEnd: "2027-01-13T12:00:00.000Z",
      paidAt: "2026-12-13T12:00:01.000Z",
      eventId: "event_123",
    };
    const claimed = billing.claimDueCharge({ organizationId: 1, reference: payment.providerReference, dueAt: payment.periodStart });
    expect(claimed?.claimed).toBe(true);
    expect(billing.applyVerifiedPayment(payment)).toBe(true);
    expect(billing.applyVerifiedPayment(payment)).toBe(false);
    db!.prepare(`INSERT INTO billing_payments (organization_id, provider, provider_reference, idempotency_key,
      kind, amount_minor, currency, status, period_start, period_end)
      VALUES (1, 'provider-test', 'late_old_period', 'late_old_period_key', 'monthly_renewal',
      ${SUBSCRIPTION_PLAN.monthlyPriceMinor}, 'USD', 'failed', '2026-12-13T12:00:00.000Z', '2027-01-13T12:00:00.000Z')`).run();
    expect(() => billing.applyVerifiedPayment({
      ...payment, providerReference: "late_old_period", idempotencyKey: "late_old_period_key",
      kind: "monthly_renewal", eventId: "late_old_period_event",
    })).toThrow("does not match the current subscription period");
    const nextDue = "2027-01-13T12:00:00.000Z";
    expect(billing.claimDueCharge({ organizationId: 1, reference: "renewal_2", dueAt: nextDue })?.claimed).toBe(true);
    billing.markPaymentFailed({ organizationId: 1, provider: "provider-test", reference: "renewal_2", failureCode: "insufficient_funds", eventId: "failure_2" });
    const paidPeriod = billing.get(1)!;
    expect(paidPeriod.status).toBe("payment_failed");
    expect(billingAccess(paidPeriod, new Date("2027-01-01T00:00:00.000Z")).decision).toBe("full_access");
    expect(billingAccess(paidPeriod, new Date("2027-01-13T12:00:00.000Z")).decision).toBe("billing_only");
    expect(billing.listPayments(1)).toHaveLength(4);
    expect(billing.listPayments(2)).toHaveLength(0);
  });

  it("rejects payment amount/currency mismatches and cross-tenant reference reuse", () => {
    const billing = setup();
    billing.ensure(1);
    billing.ensure(2);
    db!.prepare("UPDATE billing_subscriptions SET status='payment_failed', consent_version=? WHERE organization_id=1")
      .run(BILLING_RECOVERY_TERMS_VERSION);
    const input = {
      organizationId: 1, provider: "provider-test", providerReference: "shared_ref",
      idempotencyKey: "checkout:shared_ref", kind: "manual_recovery" as const,
      amountMinor: SUBSCRIPTION_PLAN.monthlyPriceMinor, currency: "USD", periodStart: "2026-12-01T00:00:00.000Z",
      periodEnd: "2027-01-01T00:00:00.000Z", paidAt: "2026-12-01T00:00:00.000Z", eventId: "event_a",
    };
    expect(() => billing.applyVerifiedPayment({ ...input, amountMinor: SUBSCRIPTION_PLAN.monthlyPriceMinor + 1 })).toThrow("amount or currency");
    billing.createCheckoutAttempt({
      organizationId: 1, provider: "provider-test", reference: "shared_ref", purpose: "manual_recovery",
      billingEmail: "owner@example.test", consentVersion: BILLING_RECOVERY_TERMS_VERSION, consentedAt: "2026-12-06T12:00:00.000Z",
      expiresAt: "2026-12-06T12:30:00.000Z",
    });
    billing.applyVerifiedPayment(input);
    expect(() => billing.applyVerifiedPayment({ ...input, organizationId: 2, idempotencyKey: "idemp_2", eventId: "event_b" })).toThrow();
    expect(billing.get(2)?.last_payment_status).toBeNull();
  });
});
