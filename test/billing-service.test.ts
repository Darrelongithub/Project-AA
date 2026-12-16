import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { openDb } from "../src/db/db";
import { Repo } from "../src/db/repo";
import { BillingRepository } from "../src/db/billing";
import { decryptBillingSecret } from "../src/billing/crypto";
import {
  BILLING_CARD_UPDATE_TERMS_VERSION,
  BILLING_RECOVERY_TERMS_VERSION,
  BILLING_TRIAL_TERMS_VERSION,
  beginBillingCheckout,
  handlePaystackWebhook,
  runBillingSweep,
} from "../src/billing/service";
import { USD_CARD_VERIFICATION_MINOR, SUBSCRIPTION_PLAN } from "../src/billing/plans";
import { billingAccess } from "../src/billing/policy";

const previousEnv = {
  secret: process.env.PAYSTACK_SECRET_KEY,
  encryption: process.env.BILLING_ENCRYPTION_KEY,
  appUrl: process.env.PUBLIC_APP_URL,
};
const originalFetch = globalThis.fetch;
let db: ReturnType<typeof openDb> | undefined;
afterEach(() => {
  db?.close(); db = undefined;
  globalThis.fetch = originalFetch;
  if (previousEnv.secret === undefined) delete process.env.PAYSTACK_SECRET_KEY; else process.env.PAYSTACK_SECRET_KEY = previousEnv.secret;
  if (previousEnv.encryption === undefined) delete process.env.BILLING_ENCRYPTION_KEY; else process.env.BILLING_ENCRYPTION_KEY = previousEnv.encryption;
  if (previousEnv.appUrl === undefined) delete process.env.PUBLIC_APP_URL; else process.env.PUBLIC_APP_URL = previousEnv.appUrl;
});

function fixture() {
  db = openDb(":memory:");
  const repo = new Repo(db);
  const organization = repo.createOrganization({ name: "Billing test tenant" });
  const billing = new BillingRepository(db);
  billing.ensure(organization.id);
  return { repo, billing, organizationId: organization.id };
}

function paystackHarness(options: { reusable?: boolean } = {}) {
  process.env.PAYSTACK_SECRET_KEY = "sk_test_billing";
  process.env.BILLING_ENCRYPTION_KEY = Buffer.alloc(32, 11).toString("base64");
  process.env.PUBLIC_APP_URL = "https://billing.example.test";
  let initBody: Record<string, unknown> | null = null;
  let setupReference = "";
  let renewalPaidAt = "2026-12-13T12:00:10.000Z";
  let renewalStatus = "success";
  let verifyNotFound = false;
  let recoveryReusable = true;
  let recoveryCustomerCode = "CUS_TEST_1";
  const calls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push(url);
    if (url.endsWith("/transaction/initialize")) {
        initBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        setupReference = String(initBody.reference);
        return new Response(JSON.stringify({ status: true, data: {
        authorization_url: "https://checkout.paystack.com/test_access",
        access_code: "test_access", reference: initBody.reference,
      } }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.includes("/transaction/verify/")) {
      const reference = decodeURIComponent(url.split("/").pop()!);
      const isCheckout = reference === setupReference;
      const purpose = (initBody?.metadata as Record<string, unknown> | undefined)?.billing_attempt;
      const cardSetup = isCheckout && purpose === "card_setup";
      const metadata = isCheckout ? initBody?.metadata as Record<string, unknown> : null;
      if (!cardSetup && verifyNotFound) return new Response(JSON.stringify({ status: false, message: "Transaction not found" }), {
        status: 404, headers: { "content-type": "application/json" },
      });
      return new Response(JSON.stringify({ status: true, data: {
        id: cardSetup ? 92001 : 92002,
        reference,
        status: cardSetup ? "success" : renewalStatus,
        amount: cardSetup ? USD_CARD_VERIFICATION_MINOR : SUBSCRIPTION_PLAN.monthlyPriceMinor,
        currency: "USD",
        paid_at: cardSetup ? "2026-12-06T12:05:00.000Z" : renewalPaidAt,
        channel: "card",
        customer: { customer_code: cardSetup ? "CUS_TEST_1" : recoveryCustomerCode, email: "owner@example.test" },
        authorization: {
          authorization_code: cardSetup ? "AUTH_TOKEN_PRIVATE" : "AUTH_TOKEN_REFRESHED",
          reusable: cardSetup ? options.reusable ?? true : recoveryReusable,
          last4: "4242",
          brand: "Visa",
        },
        metadata,
      } }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.endsWith("/transaction/charge_authorization")) {
      const charge = JSON.parse(String(init?.body)) as Record<string, unknown>;
      expect(charge.amount).toBe(SUBSCRIPTION_PLAN.monthlyPriceMinor);
      expect(charge.currency).toBe("USD");
      return new Response(JSON.stringify({ status: true, data: { status: "success", reference: charge.reference } }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.endsWith("/refund")) {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      expect(body.amount).toBe(USD_CARD_VERIFICATION_MINOR);
      return new Response(JSON.stringify({ status: true, data: { status: "processed", id: 501 } }), { status: 200, headers: { "content-type": "application/json" } });
    }
    throw new Error(`Unexpected Paystack test URL ${url}`);
  }) as typeof fetch;
  return {
    calls,
    getInit: () => initBody,
    setRenewalPaidAt: (value: string) => { renewalPaidAt = value; },
    setRenewalStatus: (value: string) => { renewalStatus = value; },
    setVerifyNotFound: (value: boolean) => { verifyNotFound = value; },
    setRecoveryCard: (reusable: boolean, customerCode: string) => { recoveryReusable = reusable; recoveryCustomerCode = customerCode; },
  };
}

async function setupWebhook(repo: Repo, organizationId: number, options: { reusable?: boolean } = {}) {
  const testProvider = paystackHarness(options);
  const checkoutUrl = await beginBillingCheckout({
    repo, organizationId, purpose: "card_setup", email: "owner@example.test", consented: true,
  });
  expect(checkoutUrl).toBe("https://checkout.paystack.com/test_access");
  const init = testProvider.getInit()!;
  const reference = String(init.reference);
  const rawBody = Buffer.from(JSON.stringify({ event: "charge.success", data: { id: 92001, reference } }));
  const signature = createHmac("sha512", "sk_test_billing").update(rawBody).digest("hex");
  const result = await handlePaystackWebhook(repo, rawBody, signature);
  return { result, reference, rawBody, signature, testProvider };
}

describe("Paystack billing lifecycle", () => {
  it("refuses immediate recovery charges unless the subscription is failed and no longer entitled", async () => {
    const { repo, organizationId } = fixture();
    paystackHarness();
    await expect(beginBillingCheckout({
      repo, organizationId, purpose: "manual_recovery", email: "owner@example.test", consented: true,
    })).rejects.toMatchObject({ code: "recovery_not_available" });
    repo.db.prepare(`UPDATE billing_subscriptions SET status = 'payment_failed', current_period_verified = 1,
      current_period_start = ?, current_period_end = ? WHERE organization_id = ?`)
      .run("2026-01-01T00:00:00.000Z", "2099-01-01T00:00:00.000Z", organizationId);
    await expect(beginBillingCheckout({
      repo, organizationId, purpose: "manual_recovery", email: "owner@example.test", consented: true,
    })).rejects.toMatchObject({ code: "recovery_not_available" });
  });

  it("initializes hosted card setup, verifies provider facts, stores only encrypted authorization, refunds USD 2, and starts one seven-day trial", async () => {
    const { repo, billing, organizationId } = fixture();
    const { result, rawBody, signature, testProvider, reference } = await setupWebhook(repo, organizationId);
    expect(result).toMatchObject({ duplicate: false, outcome: "trial_started" });
    expect(testProvider.calls).toHaveLength(3);
    const row = billing.get(organizationId)!;
    expect(row).toMatchObject({ status: "trialing", card_auth_reusable: true, card_last4: "4242", provider_customer_ref: "CUS_TEST_1" });
    expect(row.provider_authorization_ciphertext).not.toContain("AUTH_TOKEN_PRIVATE");
    expect(decryptBillingSecret(row.provider_authorization_ciphertext!)).toBe("AUTH_TOKEN_PRIVATE");
    expect(Date.parse(row.trial_ends_at!) - Date.parse(row.trial_started_at!)).toBe(7 * 86_400_000);
    expect(billing.listPayments(organizationId)).toMatchObject([{ kind: "card_setup", amount_minor: USD_CARD_VERIFICATION_MINOR, status: "refunded", refund_status: "processed" }]);
    // New card-setup consent is recorded under the approved USD 155 terms version.
    expect(row.consent_version).toBe(BILLING_TRIAL_TERMS_VERSION);
    expect(testProvider.getInit()).toMatchObject({
      amount: USD_CARD_VERIFICATION_MINOR,
      currency: "USD",
      metadata: { billing_attempt: "card_setup", billing_terms: BILLING_TRIAL_TERMS_VERSION },
    });
    expect(SUBSCRIPTION_PLAN.monthlyPriceMinor).toBe(15_500);
    expect(SUBSCRIPTION_PLAN.currency).toBe("USD");
    billing.markCheckoutRefunded("paystack", reference, "pending");
    billing.markCheckoutRefundNeedsAttention("paystack", reference);
    expect(billing.listPayments(organizationId)[0]).toMatchObject({ status: "refunded", refund_status: "processed" });
    const trialStartMs = Date.parse(row.trial_started_at!);
    const trialEndMs = Date.parse(row.trial_ends_at!);
    expect(billingAccess(row, new Date(trialStartMs - 1)).decision).toBe("billing_only");
    expect(billingAccess(row, new Date(trialStartMs + 86_400_000)).decision).toBe("full_access");
    expect(billingAccess(row, new Date(trialEndMs - 1)).decision).toBe("full_access");
    expect(billingAccess(row, new Date(trialEndMs)).decision).toBe("billing_only");
    const replay = await handlePaystackWebhook(repo, rawBody, signature);
    expect(replay).toMatchObject({ duplicate: true, outcome: "already_processed" });
    expect(testProvider.calls).toHaveLength(3);
    expect(billing.get(organizationId)?.trial_started_at).toBe(row.trial_started_at);
  });

  it("issues the USD 155 card-update terms version and stays at the card-verification amount after the trial has started", async () => {
    const { repo, billing, organizationId } = fixture();
    const { testProvider } = await setupWebhook(repo, organizationId);
    // The trial has already started, so a card setup is a card update, not a new trial.
    await beginBillingCheckout({ repo, organizationId, purpose: "card_setup", email: "owner@example.test", consented: true });
    const init = testProvider.getInit()!;
    expect(init).toMatchObject({
      amount: USD_CARD_VERIFICATION_MINOR,
      currency: "USD",
      metadata: { billing_attempt: "card_setup", billing_terms: BILLING_CARD_UPDATE_TERMS_VERSION },
    });
    const reference = String(init.reference);
    expect(billing.getCheckoutAttempt("paystack", reference)?.consent_version).toBe(BILLING_CARD_UPDATE_TERMS_VERSION);
    // The card-update consent re-bases later renewals on the approved USD 155 terms.
    expect(billing.get(organizationId)?.consent_version).toBe(BILLING_CARD_UPDATE_TERMS_VERSION);
  });

  it("recovery payment never silently keeps charging the previous card when the new method is not reusable", async () => {
    const { repo, billing, organizationId } = fixture();
    const { testProvider } = await setupWebhook(repo, organizationId);
    const paidAt = new Date(Date.now() + 1_000).toISOString();
    testProvider.setRenewalPaidAt(paidAt);
    testProvider.setRecoveryCard(false, "CUS_NEW_CARD");
    repo.db.prepare(`UPDATE billing_subscriptions SET status = 'payment_failed', current_period_verified = 1,
      current_period_start = ?, current_period_end = ?, cancel_at_period_end = 0 WHERE organization_id = ?`)
      .run("2026-11-01T00:00:00.000Z", "2026-12-01T00:00:00.000Z", organizationId);

    await beginBillingCheckout({ repo, organizationId, purpose: "manual_recovery", email: "owner@example.test", consented: true });
    const recoveryInit = testProvider.getInit()!;
    expect(recoveryInit).toMatchObject({
      amount: SUBSCRIPTION_PLAN.monthlyPriceMinor,
      currency: "USD",
      metadata: { billing_attempt: "manual_recovery", billing_terms: BILLING_RECOVERY_TERMS_VERSION },
    });
    const reference = String(recoveryInit.reference);
    expect(billing.getCheckoutAttempt("paystack", reference)?.consent_version).toBe(BILLING_RECOVERY_TERMS_VERSION);
    expect(billing.listPayments(organizationId).find((payment) => payment.provider_reference === reference))
      .toMatchObject({ kind: "manual_recovery", amount_minor: SUBSCRIPTION_PLAN.monthlyPriceMinor });
    const body = Buffer.from(JSON.stringify({ event: "charge.success", data: { id: 92004, reference } }));
    const signature = createHmac("sha512", "sk_test_billing").update(body).digest("hex");
    expect(await handlePaystackWebhook(repo, body, signature)).toMatchObject({ outcome: "payment_applied" });
    expect(billing.get(organizationId)).toMatchObject({
      status: "active", current_period_verified: true, card_auth_reusable: false,
      provider_authorization_ciphertext: null, provider_customer_ref: "CUS_NEW_CARD",
    });
    expect(billing.listPayments(organizationId).find((payment) => payment.kind === "manual_recovery")?.status).toBe("paid");

    const periodEnd = billing.get(organizationId)!.current_period_end!;
    await runBillingSweep(repo, new Date(Date.parse(periodEnd) + 1));
    expect(testProvider.calls.some((url) => url.endsWith("/transaction/charge_authorization"))).toBe(false);
  });

  it("settles a charge against the card snapshot even if the admin updates their card mid-flight", async () => {
    const { repo, billing, organizationId } = fixture();
    await setupWebhook(repo, organizationId);
    const trialEnd = Date.parse(billing.get(organizationId)!.trial_ends_at!);
    await runBillingSweep(repo, new Date(trialEnd + 1));
    const payment = billing.listPayments(organizationId).find((item) => item.kind === "trial_conversion")!;
    repo.db.prepare(`UPDATE billing_subscriptions SET provider_customer_ref = 'CUS_NEW_CARD',
      provider_authorization_ciphertext = 'new-card-ciphertext', card_last4 = '1111',
      card_auth_reusable = 1, card_verified_at = datetime('now') WHERE organization_id = ?`)
      .run(organizationId);

    const body = Buffer.from(JSON.stringify({ event: "charge.success", data: { id: 92005, reference: payment.provider_reference } }));
    const signature = createHmac("sha512", "sk_test_billing").update(body).digest("hex");
    expect(await handlePaystackWebhook(repo, body, signature)).toMatchObject({ outcome: "payment_applied" });
    expect(billing.get(organizationId)).toMatchObject({
      status: "active", provider_customer_ref: "CUS_NEW_CARD",
      provider_authorization_ciphertext: "new-card-ciphertext", card_last4: "1111",
    });
  });

  it("does not turn a prolonged provider-pending debit into a retryable failure", async () => {
    const { repo, billing, organizationId } = fixture();
    const { testProvider } = await setupWebhook(repo, organizationId);
    const trialEnd = Date.parse(billing.get(organizationId)!.trial_ends_at!);
    testProvider.setRenewalStatus("pending");
    await runBillingSweep(repo, new Date(trialEnd + 1));
    for (const minutes of [6, 12, 18, 24]) await runBillingSweep(repo, new Date(trialEnd + minutes * 60_000));

    expect(testProvider.calls.filter((url) => url.endsWith("/transaction/charge_authorization"))).toHaveLength(1);
    expect(billing.listPayments(organizationId).find((payment) => payment.kind === "trial_conversion")?.status).toBe("pending");
    expect(billing.get(organizationId)?.status).toBe("payment_pending");
    await expect(beginBillingCheckout({
      repo, organizationId, purpose: "manual_recovery", email: "owner@example.test", consented: true,
    })).rejects.toMatchObject({ code: "recovery_not_available" });
  });

  it("does not repeat a debit when the provider still cannot find the original reference", async () => {
    const { repo, billing, organizationId } = fixture();
    const { testProvider } = await setupWebhook(repo, organizationId);
    const trialEnd = Date.parse(billing.get(organizationId)!.trial_ends_at!);
    await runBillingSweep(repo, new Date(trialEnd + 1));
    testProvider.setVerifyNotFound(true);
    for (const minutes of [6, 12, 18, 24]) await runBillingSweep(repo, new Date(trialEnd + minutes * 60_000));

    expect(testProvider.calls.filter((url) => url.endsWith("/transaction/charge_authorization"))).toHaveLength(1);
    expect(billing.listPayments(organizationId).find((payment) => payment.kind === "trial_conversion")?.status).toBe("pending");
    expect(billing.get(organizationId)?.status).toBe("payment_pending");
  });

  it("marks only a definitive provider charge rejection as a failed renewal", async () => {
    const { repo, billing, organizationId } = fixture();
    await setupWebhook(repo, organizationId);
    const trialEnd = Date.parse(billing.get(organizationId)!.trial_ends_at!);
    globalThis.fetch = (async () => new Response(JSON.stringify({ status: false, message: "Insufficient funds" }), {
      status: 400, headers: { "content-type": "application/json" },
    })) as typeof fetch;

    await runBillingSweep(repo, new Date(trialEnd + 1));
    expect(billing.get(organizationId)?.status).toBe("payment_failed");
    expect(billing.listPayments(organizationId).find((payment) => payment.kind === "trial_conversion")?.status).toBe("failed");
  });

  it("keeps an autobilling intent pending when Paystack credentials are rejected", async () => {
    const { repo, billing, organizationId } = fixture();
    const { testProvider } = await setupWebhook(repo, organizationId);
    const trialEnd = Date.parse(billing.get(organizationId)!.trial_ends_at!);
    globalThis.fetch = (async () => new Response(JSON.stringify({ status: false, message: "Unauthorized" }), {
      status: 401, headers: { "content-type": "application/json" },
    })) as typeof fetch;

    await runBillingSweep(repo, new Date(trialEnd + 1));
    const renewal = billing.listPayments(organizationId).find((payment) => payment.kind === "trial_conversion")!;
    expect(renewal.status).toBe("pending");
    expect(billing.get(organizationId)?.status).toBe("payment_pending");

    await runBillingSweep(repo, new Date(trialEnd + 6 * 60_000));
    expect(billing.listPayments(organizationId).find((payment) => payment.kind === "trial_conversion")?.status).toBe("pending");
    expect(billing.get(organizationId)?.status).toBe("payment_pending");
    expect(testProvider.calls.some((url) => url.endsWith("/transaction/charge_authorization"))).toBe(false);
  });

  it("charges the first month only after trial expiry, verifies the renewal, and grants exactly one paid month", async () => {
    const { repo, billing, organizationId } = fixture();
    const { testProvider } = await setupWebhook(repo, organizationId);
    const trialEnd = billing.get(organizationId)!.trial_ends_at!;
    const endMs = Date.parse(trialEnd);
    testProvider.setRenewalPaidAt(new Date(endMs + 10_000).toISOString());
    const beforeEnd = new Date(endMs - 1);
    await runBillingSweep(repo, beforeEnd);
    expect(testProvider.calls.some((url) => url.endsWith("/transaction/charge_authorization"))).toBe(false);

    const atEnd = new Date(endMs + 1);
    await runBillingSweep(repo, atEnd);
    expect(testProvider.calls.filter((url) => url.endsWith("/transaction/charge_authorization"))).toHaveLength(1);
    expect(billingAccess(billing.get(organizationId), atEnd).decision).toBe("billing_only");

    const renewalReference = String(billing.listPayments(organizationId)[0].provider_reference);
    const renewalBody = Buffer.from(JSON.stringify({ event: "charge.success", data: { id: 92002, reference: renewalReference } }));
    const renewalSignature = createHmac("sha512", "sk_test_billing").update(renewalBody).digest("hex");
    const webhookResult = await handlePaystackWebhook(repo, renewalBody, renewalSignature);
    expect(webhookResult).toMatchObject({ duplicate: false, outcome: "payment_applied" });
    expect(await handlePaystackWebhook(repo, renewalBody, renewalSignature)).toMatchObject({ duplicate: true });
    const lateFailureBody = Buffer.from(JSON.stringify({ event: "charge.failed", data: { id: 92003, reference: renewalReference } }));
    const lateFailureSignature = createHmac("sha512", "sk_test_billing").update(lateFailureBody).digest("hex");
    await handlePaystackWebhook(repo, lateFailureBody, lateFailureSignature);
    const paid = billing.get(organizationId)!;
    expect(paid).toMatchObject({ status: "active", last_payment_status: "paid", current_period_verified: true });
    expect(paid.current_period_start).toBe(trialEnd);
    const periodStart = new Date(trialEnd);
    const targetMonth = periodStart.getUTCMonth() + 1;
    const clampedDay = Math.min(periodStart.getUTCDate(), new Date(Date.UTC(periodStart.getUTCFullYear(), targetMonth + 1, 0)).getUTCDate());
    const periodEnd = new Date(Date.UTC(periodStart.getUTCFullYear(), targetMonth, clampedDay, periodStart.getUTCHours(), periodStart.getUTCMinutes(), periodStart.getUTCSeconds(), periodStart.getUTCMilliseconds()));
    expect(paid.current_period_end).toBe(periodEnd.toISOString());
    expect(billingAccess(paid, new Date(endMs + 1)).decision).toBe("full_access");
    expect(billing.listPayments(organizationId)).toHaveLength(2);

    const nextPeriodEnd = Date.parse(paid.current_period_end!);
    await runBillingSweep(repo, new Date(nextPeriodEnd - 1));
    expect(testProvider.calls.filter((url) => url.endsWith("/transaction/charge_authorization"))).toHaveLength(1);
    await runBillingSweep(repo, new Date(nextPeriodEnd + 1));
    expect(testProvider.calls.filter((url) => url.endsWith("/transaction/charge_authorization"))).toHaveLength(2);
    const secondRenewal = billing.listPayments(organizationId).find((payment) => payment.kind === "monthly_renewal")!;
    expect(secondRenewal).toMatchObject({ status: "pending", amount_minor: SUBSCRIPTION_PLAN.monthlyPriceMinor, currency: "USD" });
    await runBillingSweep(repo, new Date(nextPeriodEnd + 2));
    expect(testProvider.calls.filter((url) => url.endsWith("/transaction/charge_authorization"))).toHaveLength(2);
  });

  it("does not auto-deduct after cancellation during the free trial", async () => {
    const { repo, billing, organizationId } = fixture();
    const { testProvider } = await setupWebhook(repo, organizationId);
    const trialEnd = Date.parse(billing.get(organizationId)!.trial_ends_at!);
    billing.requestCancelAtPeriodEnd(organizationId, "staff:1", new Date().toISOString());
    await runBillingSweep(repo, new Date(trialEnd + 1));
    expect(testProvider.calls.some((url) => url.endsWith("/transaction/charge_authorization"))).toBe(false);
    expect(billing.get(organizationId)).toMatchObject({ cancel_at_period_end: true, status: "trialing" });
  });

  it("refunds a card verification transaction when the card cannot be reused and never starts a trial", async () => {
    const { repo, billing, organizationId } = fixture();
    const { result, testProvider } = await setupWebhook(repo, organizationId, { reusable: false });
    expect(result.outcome).toBe("card_not_reusable");
    expect(testProvider.calls).toHaveLength(3);
    expect(billing.get(organizationId)).toMatchObject({ status: "card_required", trial_started_at: null, card_auth_reusable: false });
    expect(billing.listPayments(organizationId)).toMatchObject([{ kind: "card_setup", amount_minor: USD_CARD_VERIFICATION_MINOR, status: "refunded" }]);
  });
});
