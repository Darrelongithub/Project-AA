/**
 * Hostile billing bug-hunt regression suite.
 *
 * Each test is named after the invariant (I1..I13) or flow (§3) it verifies
 * and asserts behaviour (access granted/denied, money moved/not moved, DB rows,
 * HTTP status/body, log output) rather than merely inspecting status strings.
 */
import { createHmac } from "node:crypto";
import type { Server } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openDb } from "../src/db/db";
import { Repo } from "../src/db/repo";
import { BillingRepository } from "../src/db/billing";
import { seedDefaults } from "../src/db/seed";
import { decryptBillingSecret, encryptBillingSecret } from "../src/billing/crypto";
import { PaystackClient, PaystackError, parsePaystackWebhook } from "../src/billing/paystack";
import { billingAccess } from "../src/billing/policy";
import {
  BILLING_CARD_UPDATE_TERMS_VERSION,
  BILLING_RECOVERY_TERMS_VERSION,
  BILLING_TRIAL_TERMS_VERSION,
  beginBillingCheckout,
  handlePaystackWebhook,
  paystackEventId,
  runBillingSweep,
  verifyAndProcessCheckout,
} from "../src/billing/service";
import {
  BILLING_TRIAL_TERMS_VERSION as TRIAL_TERMS_MODULE,
  GRANDFATHERED_BILLING_TERMS_VERSIONS,
  KES20000_BILLING_TERMS_VERSIONS,
  KES20000_MONTHLY_PRICE_MINOR,
  LEGACY_BILLING_TERMS_VERSIONS,
  LEGACY_MONTHLY_PRICE_MINOR,
  PLAN_PRICE_LABEL,
  SUBSCRIPTION_PLAN,
  USD_CARD_VERIFICATION_MINOR,
  monthlyChargeForTerms,
} from "../src/billing/plans";
import type { BillingSubscription } from "../src/billing/types";
import { createApp, runEscalationSweep } from "../src/web/server";
import { processEmail } from "../src/pipeline";
import { MockSender, MockVisionAdapter, type PipelineContext } from "../src/pipeline/adapters";
import { makeHeuristicWatcher } from "../src/watcher";
import { hashPassword } from "../src/util/password";
import { configureTestOrganization, webLogin } from "./helpers";

const savedEnv = {
  secret: process.env.PAYSTACK_SECRET_KEY,
  encryption: process.env.BILLING_ENCRYPTION_KEY,
  appUrl: process.env.PUBLIC_APP_URL,
  enforcement: process.env.BILLING_ENFORCEMENT,
};
const originalFetch = globalThis.fetch;
let db: ReturnType<typeof openDb> | undefined;
let server: Server | undefined;

afterEach(async () => {
  if (server) {
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
  }
  db?.close();
  db = undefined;
  globalThis.fetch = originalFetch;
  const restore = (k: keyof NodeJS.ProcessEnv, v: string | undefined) => {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  };
  restore("PAYSTACK_SECRET_KEY", savedEnv.secret);
  restore("BILLING_ENCRYPTION_KEY", savedEnv.encryption);
  restore("PUBLIC_APP_URL", savedEnv.appUrl);
  restore("BILLING_ENFORCEMENT", savedEnv.enforcement);
});

const TEST_SECRET = "sk_test_hostile_secret_999";
const TEST_KEY_B64 = Buffer.alloc(32, 0x2a).toString("base64");

function sign(raw: Buffer, secret = TEST_SECRET): string {
  return createHmac("sha512", secret).update(raw).digest("hex");
}

function makeSub(patch: Partial<BillingSubscription> = {}): BillingSubscription {
  return {
    id: 1,
    organization_id: 1,
    status: "card_required",
    provider: null,
    provider_customer_ref: null,
    provider_subscription_ref: null,
    billing_email: null,
    card_brand: null,
    card_last4: null,
    card_verified_at: null,
    provider_authorization_ciphertext: null,
    card_auth_reusable: false,
    trial_started_at: null,
    trial_ends_at: null,
    current_period_start: null,
    current_period_end: null,
    current_period_verified: false,
    cancel_at_period_end: false,
    cancelled_at: null,
    consent_version: null,
    monthly_amount_minor: null,
    monthly_currency: null,
    consented_at: null,
    last_payment_status: null,
    last_payment_reference: null,
    last_failure_code: null,
    entitlement_revoked_at: null,
    created_at: "2026-12-01T00:00:00.000Z",
    updated_at: "2026-12-01T00:00:00.000Z",
    ...patch,
  };
}

function setupRepo() {
  process.env.PAYSTACK_SECRET_KEY = TEST_SECRET;
  process.env.BILLING_ENCRYPTION_KEY = TEST_KEY_B64;
  process.env.PUBLIC_APP_URL = "https://console.example.test";
  db = openDb(":memory:");
  const repo = new Repo(db);
  seedDefaults(repo);
  configureTestOrganization(repo);
  const billing = new BillingRepository(db);
  billing.ensure(1);
  return { repo, billing };
}

async function bootFullApp(mode: "off" | "observe" | "enforce") {
  process.env.BILLING_ENFORCEMENT = mode;
  const { repo, billing } = setupRepo();
  const sender = new MockSender(true);
  const ctx: PipelineContext = {
    repo,
    adapters: { vision: new MockVisionAdapter(), watcher: makeHeuristicWatcher(), sender },
  };
  repo.createStaff("admin1", "Org1 Admin", hashPassword("admin1-pass-123"), "admin", false, 1);
  repo.createStaff("officer1", "Org1 Officer", hashPassword("officer1-pass-123"), "user", false, 1);
  const org2 = repo.createOrganization({ name: "Tenant Two" });
  billing.ensure(org2.id);
  repo.createStaff("admin2", "Org2 Admin", hashPassword("admin2-pass-123"), "admin", false, org2.id);

  const app = createApp({ repo, ctx });
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server!.once("listening", resolve));
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;
  return { repo, billing, ctx, sender, base, org2 };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("I1 — amount, currency, channel, and identity bound to intent", () => {
  it("I1 rejects boolean/array billing_org_id coercion in checkout metadata and handles JSON-string metadata + Unicode NFC emails", async () => {
    const { repo, billing } = setupRepo();
    billing.createCheckoutAttempt({
      organizationId: 1,
      provider: "paystack",
      reference: "ref_meta_bool",
      purpose: "card_setup",
      billingEmail: "café@example.test",
      consentVersion: BILLING_TRIAL_TERMS_VERSION,
      consentedAt: "2026-12-07T10:00:00.000Z",
      expiresAt: "2026-12-07T10:30:00.000Z",
    });

    // Boolean `true` must NOT coerce via Number(true) === 1 to match org 1.
    globalThis.fetch = (async () => jsonResponse({
      status: true,
      data: {
        id: 1001,
        reference: "ref_meta_bool",
        status: "success",
        amount: USD_CARD_VERIFICATION_MINOR,
        currency: "USD",
        paid_at: "2026-12-07T10:01:00.000Z",
        channel: "card",
        customer: { customer_code: "CUS_1", email: "café@example.test" },
        authorization: { authorization_code: "AUTH_1", reusable: true, last4: "4242", brand: "Visa" },
        metadata: { billing_org_id: true, billing_attempt: "card_setup", billing_terms: BILLING_TRIAL_TERMS_VERSION },
      },
    })) as typeof fetch;
    await expect(verifyAndProcessCheckout(repo, "ref_meta_bool")).rejects.toMatchObject({ code: "checkout_metadata_mismatch" });

    // Array `[1]` must NOT coerce via Number([1]) === 1 to match org 1.
    globalThis.fetch = (async () => jsonResponse({
      status: true,
      data: {
        id: 1002,
        reference: "ref_meta_bool",
        status: "success",
        amount: USD_CARD_VERIFICATION_MINOR,
        currency: "USD",
        paid_at: "2026-12-07T10:01:00.000Z",
        channel: "card",
        customer: { customer_code: "CUS_1", email: "café@example.test" },
        authorization: { authorization_code: "AUTH_1", reusable: true, last4: "4242", brand: "Visa" },
        metadata: { billing_org_id: [1], billing_attempt: "card_setup", billing_terms: BILLING_TRIAL_TERMS_VERSION },
      },
    })) as typeof fetch;
    await expect(verifyAndProcessCheckout(repo, "ref_meta_bool")).rejects.toMatchObject({ code: "checkout_metadata_mismatch" });

    // Valid JSON-string metadata with numeric string "1" + decomposed NFD Unicode email with uppercase succeeds.
    globalThis.fetch = (async (url) => {
      if (String(url).endsWith("/refund")) return jsonResponse({ status: true, data: { status: "processed" } });
      return jsonResponse({
        status: true,
        data: {
          id: 1003,
          reference: "ref_meta_bool",
          status: "success",
          amount: USD_CARD_VERIFICATION_MINOR,
          currency: "USD",
          paid_at: "2026-12-07T10:01:00.000Z",
          channel: "card",
          customer: { customer_code: "CUS_1", email: "CAFE\u0301@EXAMPLE.TEST" },
          authorization: { authorization_code: "AUTH_1", reusable: true, last4: "4242", brand: "Visa" },
          metadata: JSON.stringify({ billing_org_id: "1", billing_attempt: "card_setup", billing_terms: BILLING_TRIAL_TERMS_VERSION }),
        },
      });
    }) as typeof fetch;
    const ok = await verifyAndProcessCheckout(repo, "ref_meta_bool");
    expect(ok.outcome).toBe("trial_started");
  });

  it("I1 rejects recurring renewal verification when channel is not card", async () => {
    const { repo, billing } = setupRepo();
    const trialEnd = "2026-12-07T00:00:00.000Z";
    db!.prepare(`UPDATE billing_subscriptions SET status='trialing', provider='paystack', consent_version='usd155-monthly-trial-v1', 
      provider_customer_ref='CUS_1', provider_authorization_ciphertext=?, card_auth_reusable=1,
      billing_email='owner@example.test', trial_started_at='2026-11-30T00:00:00.000Z',
      trial_ends_at=? WHERE organization_id=1`).run(encryptBillingSecret("AUTH_1"), trialEnd);
    const claim = billing.claimDueCharge({ organizationId: 1, reference: "ren_noncard", dueAt: trialEnd });
    expect(claim?.claimed).toBe(true);

    globalThis.fetch = (async () => jsonResponse({
      status: true,
      data: {
        id: 2001,
        reference: "ren_noncard",
        status: "success",
        amount: SUBSCRIPTION_PLAN.monthlyPriceMinor,
        currency: "USD",
        paid_at: "2026-12-07T00:01:00.000Z",
        channel: "mobile_money",
        customer: { customer_code: "CUS_1", email: "owner@example.test" },
        authorization: { authorization_code: "AUTH_1", reusable: true, last4: "4242", brand: "Visa" },
        metadata: null,
      },
    })) as typeof fetch;
    const raw = Buffer.from(JSON.stringify({ event: "charge.success", data: { id: 2001, reference: "ren_noncard" } }));
    await expect(handlePaystackWebhook(repo, raw, sign(raw))).rejects.toMatchObject({ code: "payment_mismatch" });
    expect(billingAccess(billing.get(1), new Date("2026-12-07T01:00:00.000Z")).decision).toBe("billing_only");
  });

  it("I1 rejects null, zero, empty, or negative transaction ids from provider verify", async () => {
    for (const badId of [null, "", 0, -5, false]) {
      const client = new PaystackClient({
        secret: TEST_SECRET,
        apiBase: "https://paystack.test",
        fetcher: async () => jsonResponse({
          status: true,
          data: {
            id: badId,
            reference: "ref_bad_id",
            status: "success",
            amount: 300,
            currency: "KES",
            paid_at: "2026-12-07T10:00:00.000Z",
            channel: "card",
            customer: { customer_code: "CUS_1", email: "a@b.test" },
            authorization: { authorization_code: "AUTH_1", reusable: true },
            metadata: null,
          },
        }),
      });
      await expect(client.verifyTransaction("ref_bad_id")).rejects.toMatchObject({ code: "verification_mismatch" });
    }
  });
});

describe("I2 — access granted strictly by verified time", () => {
  it("I2 denies inverted period, Invalid Date now, live period with revocation, and honors verified paid period even if status is trialing past trial end", () => {
    const now = new Date("2026-12-07T12:00:00.000Z");
    expect(billingAccess(makeSub({
      status: "active", current_period_verified: true,
      current_period_start: "2026-12-10T00:00:00.000Z", current_period_end: "2026-12-01T00:00:00.000Z",
    }), now).decision).toBe("billing_only");
    expect(billingAccess(makeSub({
      status: "active", current_period_verified: true,
      current_period_start: "2026-12-01T00:00:00.000Z", current_period_end: "2027-01-01T00:00:00.000Z",
    }), new Date("invalid")).decision).toBe("billing_only");
    expect(billingAccess(makeSub({
      status: "active", current_period_verified: true,
      current_period_start: "2026-12-01T00:00:00.000Z", current_period_end: "2027-01-01T00:00:00.000Z",
      entitlement_revoked_at: "2026-12-06T00:00:00.000Z",
    }), now)).toMatchObject({ decision: "billing_only", reason: "entitlement_revoked" });
    expect(billingAccess(makeSub({
      status: "trialing",
      trial_started_at: "2026-11-01T00:00:00.000Z", trial_ends_at: "2026-11-08T00:00:00.000Z",
      current_period_verified: true,
      current_period_start: "2026-12-01T00:00:00.000Z", current_period_end: "2027-01-01T00:00:00.000Z",
    }), now)).toMatchObject({ decision: "full_access", reason: "paid_period_active" });
  });
});

describe("I3 — paid time cannot be revoked or truncated", () => {
  it("I3 rejects a late trial_conversion charge.success once a verified paid period already exists", () => {
    const { billing } = setupRepo();
    billing.createCheckoutAttempt({
      organizationId: 1, provider: "paystack", reference: "setup_1", purpose: "card_setup",
      billingEmail: "owner@example.test", consentVersion: BILLING_TRIAL_TERMS_VERSION,
      consentedAt: "2026-11-01T00:00:00.000Z", expiresAt: "2026-11-01T00:30:00.000Z",
    });
    billing.completeCardSetup({
      provider: "paystack", reference: "setup_1", encryptedAuthorization: "ct",
      customerReference: "CUS_1", cardBrand: "Visa", cardLast4: "4242",
      paidAt: "2026-11-01T00:01:00.000Z", now: "2026-11-01T00:01:00.000Z",
    });
    const trialEnd = billing.get(1)!.trial_ends_at!; // 2026-11-08
    const claimed = billing.claimDueCharge({ organizationId: 1, reference: "tc_old", dueAt: trialEnd });
    expect(claimed?.claimed).toBe(true);
    billing.markPaymentFailed({
      organizationId: 1, provider: "paystack", reference: "tc_old",
      failureCode: "http_400", eventId: "fail_tc_old",
    });

    // Tenant recovers later (2026-12-01 -> 2027-01-01) and renews to 2027-06-01.
    billing.createCheckoutAttempt({
      organizationId: 1, provider: "paystack", reference: "rec_now", purpose: "manual_recovery",
      billingEmail: "owner@example.test", consentVersion: BILLING_RECOVERY_TERMS_VERSION,
      consentedAt: "2026-12-01T00:00:00.000Z", expiresAt: "2026-12-01T00:30:00.000Z",
    });
    billing.applyVerifiedPayment({
      organizationId: 1, provider: "paystack", providerReference: "rec_now",
      idempotencyKey: "checkout:rec_now", kind: "manual_recovery",
      amountMinor: SUBSCRIPTION_PLAN.monthlyPriceMinor, currency: "USD",
      periodStart: "2026-12-01T00:00:00.000Z", periodEnd: "2027-01-01T00:00:00.000Z",
      paidAt: "2026-12-01T00:01:00.000Z", eventId: "evt_rec_now",
    });

    // Late webhook for the old failed trial_conversion must NOT roll current_period_end back to 2026-12-08!
    expect(() => billing.applyVerifiedPayment({
      organizationId: 1, provider: "paystack", providerReference: "tc_old",
      idempotencyKey: `renewal:1:${trialEnd}`, kind: "trial_conversion",
      amountMinor: SUBSCRIPTION_PLAN.monthlyPriceMinor, currency: "USD",
      periodStart: trialEnd, periodEnd: "2026-12-08T00:01:00.000Z",
      paidAt: "2026-11-08T00:02:00.000Z", eventId: "evt_late_tc_old",
    })).toThrow("does not match the current subscription period");

    const sub = billing.get(1)!;
    expect(sub.current_period_end).toBe("2027-01-01T00:00:00.000Z");
    expect(billingAccess(sub, new Date("2026-12-20T00:00:00.000Z")).decision).toBe("full_access");
  });

  it("I3 preserves active access when a second distinct manual_recovery settles contiguously during a paid period", async () => {
    const { repo, billing } = setupRepo();
    const now = new Date();
    const paidAt = new Date(now.getTime() - 10_000).toISOString();
    const oldStart = new Date(now.getTime() - 60 * 86_400_000).toISOString();
    const oldEnd = new Date(now.getTime() - 30 * 86_400_000).toISOString();
    db!.prepare(`UPDATE billing_subscriptions SET status='payment_failed', current_period_verified=1,
      current_period_start=?, current_period_end=? WHERE organization_id=1`).run(oldStart, oldEnd);

    // Older expired attempt rec_1 + newer attempt rec_2 (customer paid both tabs).
    billing.createCheckoutAttempt({
      organizationId: 1, provider: "paystack", reference: "rec_1", purpose: "manual_recovery",
      billingEmail: "owner@example.test", consentVersion: BILLING_RECOVERY_TERMS_VERSION,
      consentedAt: new Date(now.getTime() - 60 * 60_000).toISOString(),
      expiresAt: new Date(now.getTime() - 30 * 60_000).toISOString(),
    });
    billing.createCheckoutAttempt({
      organizationId: 1, provider: "paystack", reference: "rec_2", purpose: "manual_recovery",
      billingEmail: "owner@example.test", consentVersion: BILLING_RECOVERY_TERMS_VERSION,
      consentedAt: new Date(now.getTime() - 5 * 60_000).toISOString(),
      expiresAt: new Date(now.getTime() + 25 * 60_000).toISOString(),
    });

    globalThis.fetch = (async (url) => {
      const ref = decodeURIComponent(String(url).split("/").pop()!);
      return jsonResponse({
        status: true,
        data: {
          id: ref === "rec_1" ? 3001 : 3002,
          reference: ref,
          status: "success",
          amount: SUBSCRIPTION_PLAN.monthlyPriceMinor,
          currency: "USD",
          paid_at: paidAt,
          channel: "card",
          customer: { customer_code: "CUS_1", email: "owner@example.test" },
          authorization: { authorization_code: "AUTH_1", reusable: true, last4: "4242", brand: "Visa" },
          metadata: { billing_org_id: 1, billing_attempt: "manual_recovery", billing_terms: BILLING_RECOVERY_TERMS_VERSION },
        },
      });
    }) as typeof fetch;

    await verifyAndProcessCheckout(repo, "rec_2");
    const afterFirst = billing.get(1)!;
    expect(billingAccess(afterFirst, now).decision).toBe("full_access");

    await verifyAndProcessCheckout(repo, "rec_1");
    const afterSecond = billing.get(1)!;
    // Customer paid for 2 contiguous months — must STILL have full access right now, not locked out for month 1!
    expect(billingAccess(afterSecond, now).decision).toBe("full_access");
    expect(Date.parse(afterSecond.current_period_end!)).toBeGreaterThan(Date.parse(afterFirst.current_period_end!));
  });

  it("I3 ignores unverified future current_period_end when starting a manual_recovery period", async () => {
    const { repo, billing } = setupRepo();
    const now = new Date();
    const paidAt = new Date(now.getTime() - 5_000).toISOString();
    const bogusFuture = new Date(now.getTime() + 20 * 86_400_000).toISOString();
    db!.prepare(`UPDATE billing_subscriptions SET status='payment_failed', current_period_verified=0,
      current_period_start=?, current_period_end=? WHERE organization_id=1`)
      .run(new Date(now.getTime() - 10 * 86_400_000).toISOString(), bogusFuture);

    billing.createCheckoutAttempt({
      organizationId: 1, provider: "paystack", reference: "rec_unver", purpose: "manual_recovery",
      billingEmail: "owner@example.test", consentVersion: BILLING_RECOVERY_TERMS_VERSION,
      consentedAt: paidAt, expiresAt: new Date(now.getTime() + 30 * 60_000).toISOString(),
    });
    globalThis.fetch = (async () => jsonResponse({
      status: true,
      data: {
        id: 3010, reference: "rec_unver", status: "success", amount: SUBSCRIPTION_PLAN.monthlyPriceMinor, currency: "USD",
        paid_at: paidAt, channel: "card",
        customer: { customer_code: "CUS_1", email: "owner@example.test" },
        authorization: { authorization_code: "AUTH_1", reusable: true, last4: "4242", brand: "Visa" },
        metadata: { billing_org_id: 1, billing_attempt: "manual_recovery", billing_terms: BILLING_RECOVERY_TERMS_VERSION },
      },
    })) as typeof fetch;
    await verifyAndProcessCheckout(repo, "rec_unver");
    const sub = billing.get(1)!;
    expect(sub.current_period_start).toBe(paidAt);
    expect(billingAccess(sub, now).decision).toBe("full_access");
  });

  it("I3 does not overwrite an active subscription when an older abandoned manual_recovery fails late", () => {
    const { billing } = setupRepo();
    db!.prepare("UPDATE billing_subscriptions SET status='payment_failed' WHERE organization_id=1").run();
    billing.createCheckoutAttempt({
      organizationId: 1, provider: "paystack", reference: "rec_abandoned", purpose: "manual_recovery",
      billingEmail: "owner@example.test", consentVersion: BILLING_RECOVERY_TERMS_VERSION,
      consentedAt: "2026-12-01T00:00:00.000Z", expiresAt: "2026-12-01T00:30:00.000Z",
    });
    billing.createCheckoutAttempt({
      organizationId: 1, provider: "paystack", reference: "rec_paid", purpose: "manual_recovery",
      billingEmail: "owner@example.test", consentVersion: BILLING_RECOVERY_TERMS_VERSION,
      consentedAt: "2026-12-01T01:00:00.000Z", expiresAt: "2026-12-01T01:30:00.000Z",
    });
    billing.applyVerifiedPayment({
      organizationId: 1, provider: "paystack", providerReference: "rec_paid",
      idempotencyKey: "checkout:rec_paid", kind: "manual_recovery",
      amountMinor: SUBSCRIPTION_PLAN.monthlyPriceMinor, currency: "USD",
      periodStart: "2026-12-01T01:01:00.000Z", periodEnd: "2027-01-01T01:01:00.000Z",
      paidAt: "2026-12-01T01:01:00.000Z", eventId: "evt_rec_paid",
    });
    expect(billing.get(1)?.status).toBe("active");

    // Late charge.failed webhook for the abandoned first attempt arrives.
    billing.markCheckoutFailure("paystack", "rec_abandoned", "provider_charge_failed");
    const sub = billing.get(1)!;
    expect(sub.status).toBe("active");
    expect(sub.last_payment_status).toBe("paid");
    expect(sub.last_payment_reference).toBe("rec_paid");
    expect(sub.last_failure_code).toBeNull();
  });

  it("I3 clamps month-end renewals on non-leap and leap February without overflowing into March", () => {
    const { billing } = setupRepo();
    db!.prepare(`UPDATE billing_subscriptions SET status='active', provider='paystack', consent_version='usd155-monthly-trial-v1',
      provider_customer_ref='CUS_1', provider_authorization_ciphertext='ct', card_auth_reusable=1,
      current_period_verified=1, current_period_start='2026-12-31T10:00:00.000Z',
      current_period_end='2027-01-31T10:00:00.000Z' WHERE organization_id=1`).run();
    const nonLeap = billing.claimDueCharge({ organizationId: 1, reference: "jan_2027", dueAt: "2027-01-31T10:00:00.000Z" });
    expect(nonLeap?.periodEnd).toBe("2027-02-28T10:00:00.000Z");

    db!.prepare(`UPDATE billing_subscriptions SET status='active', current_period_verified=1,
      current_period_start='2027-12-31T10:00:00.000Z',
      current_period_end='2028-01-31T10:00:00.000Z' WHERE organization_id=1`).run();
    const leap = billing.claimDueCharge({ organizationId: 1, reference: "jan_2028", dueAt: "2028-01-31T10:00:00.000Z" });
    expect(leap?.periodEnd).toBe("2028-02-29T10:00:00.000Z");
  });
});

describe("I4 — exactly-once side effects and webhook event ids", () => {
  it("I4 replaying an old non-reusable manual_recovery callback never wipes a newer reusable card", async () => {
    const { repo, billing } = setupRepo();
    const paidAt = "2026-12-07T08:00:00.000Z";
    db!.prepare("UPDATE billing_subscriptions SET status='payment_failed' WHERE organization_id=1").run();
    billing.createCheckoutAttempt({
      organizationId: 1, provider: "paystack", reference: "rec_old_nonreuse", purpose: "manual_recovery",
      billingEmail: "owner@example.test", consentVersion: BILLING_RECOVERY_TERMS_VERSION,
      consentedAt: paidAt, expiresAt: "2026-12-07T08:30:00.000Z",
    });

    globalThis.fetch = (async () => jsonResponse({
      status: true,
      data: {
        id: 4001, reference: "rec_old_nonreuse", status: "success", amount: SUBSCRIPTION_PLAN.monthlyPriceMinor, currency: "USD",
        paid_at: paidAt, channel: "card",
        customer: { customer_code: "CUS_OLD", email: "owner@example.test" },
        authorization: { authorization_code: "AUTH_OLD", reusable: false, last4: "0000", brand: "Mastercard" },
        metadata: { billing_org_id: 1, billing_attempt: "manual_recovery", billing_terms: BILLING_RECOVERY_TERMS_VERSION },
      },
    })) as typeof fetch;

    expect((await verifyAndProcessCheckout(repo, "rec_old_nonreuse")).outcome).toBe("payment_applied");
    expect(billing.get(1)?.card_auth_reusable).toBe(false);

    // Admin subsequently adds a new reusable card.
    const newerCt = encryptBillingSecret("AUTH_NEW_REUSABLE");
    billing.storeVerifiedAuthorization({
      organizationId: 1, provider: "paystack", customerReference: "CUS_NEW",
      encryptedAuthorization: newerCt, cardBrand: "Visa", cardLast4: "4242",
      verifiedAt: "2026-12-07T09:00:00.000Z",
    });

    // Browser refreshes old recovery callback URL (or webhook arrives with new event id).
    const replay = await verifyAndProcessCheckout(repo, "rec_old_nonreuse");
    expect(replay.outcome).toBe("already_processed");
    const sub = billing.get(1)!;
    expect(sub.card_auth_reusable).toBe(true);
    expect(sub.provider_customer_ref).toBe("CUS_NEW");
    expect(sub.provider_authorization_ciphertext).toBe(newerCt);
    expect(sub.card_last4).toBe("4242");
  });

  it("I4 failed applyVerifiedPayment on revoked entitlement does not partially mutate stored card authorization", async () => {
    const { repo, billing } = setupRepo();
    const originalCt = encryptBillingSecret("AUTH_ORIGINAL");
    db!.prepare(`UPDATE billing_subscriptions SET status='payment_failed', provider='paystack',
      provider_customer_ref='CUS_ORIG', provider_authorization_ciphertext=?, card_auth_reusable=1,
      card_last4='1111' WHERE organization_id=1`).run(originalCt);
    billing.createCheckoutAttempt({
      organizationId: 1, provider: "paystack", reference: "rec_revoked", purpose: "manual_recovery",
      billingEmail: "owner@example.test", consentVersion: BILLING_RECOVERY_TERMS_VERSION,
      consentedAt: "2026-12-07T08:00:00.000Z", expiresAt: "2026-12-07T08:30:00.000Z",
    });
    // Revoke after checkout was started.
    db!.prepare("UPDATE billing_subscriptions SET entitlement_revoked_at='2026-12-07T08:05:00.000Z' WHERE organization_id=1").run();

    globalThis.fetch = (async () => jsonResponse({
      status: true,
      data: {
        id: 4002, reference: "rec_revoked", status: "success", amount: SUBSCRIPTION_PLAN.monthlyPriceMinor, currency: "USD",
        paid_at: "2026-12-07T08:06:00.000Z", channel: "card",
        customer: { customer_code: "CUS_ATTACK", email: "owner@example.test" },
        authorization: { authorization_code: "AUTH_NEW", reusable: false, last4: "9999", brand: "Visa" },
        metadata: { billing_org_id: 1, billing_attempt: "manual_recovery", billing_terms: BILLING_RECOVERY_TERMS_VERSION },
      },
    })) as typeof fetch;

    await expect(verifyAndProcessCheckout(repo, "rec_revoked")).rejects.toThrow("revoked");
    const sub = billing.get(1)!;
    expect(sub.provider_customer_ref).toBe("CUS_ORIG");
    expect(sub.provider_authorization_ciphertext).toBe(originalCt);
    expect(sub.card_auth_reusable).toBe(true);
  });

  it("I4 paystackEventId uses transaction_reference for refund webhooks and avoids truncation/object collisions", () => {
    const a = paystackEventId("refund.processed", { transaction_reference: "pa_tenant_a" });
    const b = paystackEventId("refund.processed", { transaction_reference: "pa_tenant_b" });
    expect(a).not.toBe(b);

    const longPrefix = "x".repeat(200);
    const l1 = paystackEventId("charge.success", { id: 1, reference: `${longPrefix}_1` });
    const l2 = paystackEventId("charge.success", { id: 1, reference: `${longPrefix}_2` });
    expect(l1.length).toBeLessThanOrEqual(190);
    expect(l2.length).toBeLessThanOrEqual(190);
    expect(l1).not.toBe(l2);

    const o1 = paystackEventId("refund.processed", { id: { nested: 1 }, transaction_reference: "ref_1" });
    expect(o1).not.toContain("[object Object]");
  });

  it("I4 finishWebhookEvent never downgrades an already processed event back to failed under concurrent retry", () => {
    const { billing } = setupRepo();
    expect(billing.beginWebhookEvent("paystack", "charge.success:9:ref9", "sha_a")).toBe("new");
    expect(billing.beginWebhookEvent("paystack", "charge.success:9:ref9", "sha_a")).toBe("pending");
    billing.finishWebhookEvent("paystack", "charge.success:9:ref9", "processed");
    // Slower concurrent worker fails after winner already committed 'processed'.
    billing.finishWebhookEvent("paystack", "charge.success:9:ref9", "failed", "provider_unavailable");
    expect(billing.beginWebhookEvent("paystack", "charge.success:9:ref9", "sha_a")).toBe("processed");
  });

  it("I4 concurrent webhook + browser callback for the same manual_recovery reference apply payment exactly once", async () => {
    const { repo, billing } = setupRepo();
    db!.prepare("UPDATE billing_subscriptions SET status='payment_failed' WHERE organization_id=1").run();
    const paidAt = new Date().toISOString();
    billing.createCheckoutAttempt({
      organizationId: 1, provider: "paystack", reference: "rec_race", purpose: "manual_recovery",
      billingEmail: "owner@example.test", consentVersion: BILLING_RECOVERY_TERMS_VERSION,
      consentedAt: paidAt, expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
    });
    globalThis.fetch = (async () => {
      await new Promise((r) => setTimeout(r, 15));
      return jsonResponse({
        status: true,
        data: {
          id: 4050, reference: "rec_race", status: "success", amount: SUBSCRIPTION_PLAN.monthlyPriceMinor, currency: "USD",
          paid_at: paidAt, channel: "card",
          customer: { customer_code: "CUS_R", email: "owner@example.test" },
          authorization: { authorization_code: "AUTH_R", reusable: true, last4: "4242", brand: "Visa" },
          metadata: { billing_org_id: 1, billing_attempt: "manual_recovery", billing_terms: BILLING_RECOVERY_TERMS_VERSION },
        },
      });
    }) as typeof fetch;

    const raw = Buffer.from(JSON.stringify({ event: "charge.success", data: { id: 4050, reference: "rec_race" } }));
    const [wh, cb] = await Promise.all([
      handlePaystackWebhook(repo, raw, sign(raw)),
      verifyAndProcessCheckout(repo, "rec_race"),
    ]);
    expect([wh.outcome, cb.outcome].sort()).toEqual(["already_processed", "payment_applied"]);
    expect(billing.listPayments(1).filter((p) => p.status === "paid")).toHaveLength(1);
    const sub = billing.get(1)!;
    // Period must be exactly 1 month, never 2 months.
    const diffDays = (Date.parse(sub.current_period_end!) - Date.parse(sub.current_period_start!)) / 86_400_000;
    expect(diffDays).toBeGreaterThanOrEqual(28);
    expect(diffDays).toBeLessThanOrEqual(31);
  });
});

describe("I5 — card-verification refund lifecycle (USD 2 / KES 3) and out-of-order webhooks", () => {
  it("I5 out-of-order refund.processed before charge.success does not swallow card setup or block trial start", async () => {
    const { repo, billing } = setupRepo();
    billing.createCheckoutAttempt({
      organizationId: 1, provider: "paystack", reference: "setup_ooo", purpose: "card_setup",
      billingEmail: "owner@example.test", consentVersion: BILLING_TRIAL_TERMS_VERSION,
      consentedAt: "2026-12-07T10:00:00.000Z", expiresAt: "2026-12-07T10:30:00.000Z",
    });

    const refundRaw = Buffer.from(JSON.stringify({
      event: "refund.processed",
      data: { id: 501, transaction_reference: "setup_ooo" },
    }));
    // Must fail closed (retryable 500 path) instead of marking an unverified attempt 'completed'.
    await expect(handlePaystackWebhook(repo, refundRaw, sign(refundRaw))).rejects.toMatchObject({ code: "refund_before_charge" });
    expect(billing.getCheckoutAttempt("paystack", "setup_ooo")?.status).toBe("initialized");

    // Now charge.success arrives — trial MUST start and card MUST be saved!
    globalThis.fetch = (async (url) => {
      if (String(url).endsWith("/refund")) return jsonResponse({ status: true, data: { status: "pending" } });
      return jsonResponse({
        status: true,
        data: {
          id: 5001, reference: "setup_ooo", status: "success", amount: USD_CARD_VERIFICATION_MINOR, currency: "USD",
          paid_at: "2026-12-07T10:01:00.000Z", channel: "card",
          customer: { customer_code: "CUS_OOO", email: "owner@example.test" },
          authorization: { authorization_code: "AUTH_OOO", reusable: true, last4: "4242", brand: "Visa" },
          metadata: { billing_org_id: 1, billing_attempt: "card_setup", billing_terms: BILLING_TRIAL_TERMS_VERSION },
        },
      });
    }) as typeof fetch;
    const chargeRaw = Buffer.from(JSON.stringify({ event: "charge.success", data: { id: 5001, reference: "setup_ooo" } }));
    expect((await handlePaystackWebhook(repo, chargeRaw, sign(chargeRaw))).outcome).toBe("trial_started");
    expect(billing.get(1)?.status).toBe("trialing");

    // Retried refund.processed now settles cleanly.
    expect((await handlePaystackWebhook(repo, refundRaw, sign(refundRaw))).outcome).toBe("refund_updated");
    expect(billing.listPayments(1)[0]).toMatchObject({ status: "refunded", refund_status: "processed" });
  });

  it("I5 non-card_setup (plan) refund webhook is audited for human review and never mutates card_setup state or lies refund_updated", async () => {
    const { repo, billing } = setupRepo();
    db!.prepare("UPDATE billing_subscriptions SET status='payment_failed' WHERE organization_id=1").run();
    billing.createCheckoutAttempt({
      organizationId: 1, provider: "paystack", reference: "plan_ref_1", purpose: "manual_recovery",
      billingEmail: "owner@example.test", consentVersion: BILLING_RECOVERY_TERMS_VERSION,
      consentedAt: "2026-12-07T00:00:00.000Z", expiresAt: "2026-12-07T00:30:00.000Z",
    });
    billing.applyVerifiedPayment({
      organizationId: 1, provider: "paystack", providerReference: "plan_ref_1",
      idempotencyKey: "checkout:plan_ref_1", kind: "manual_recovery",
      amountMinor: SUBSCRIPTION_PLAN.monthlyPriceMinor, currency: "USD",
      periodStart: "2026-12-07T00:01:00.000Z", periodEnd: "2027-01-07T00:01:00.000Z",
      paidAt: "2026-12-07T00:01:00.000Z", eventId: "evt_plan_1",
    });

    const raw = Buffer.from(JSON.stringify({
      event: "refund.processed",
      data: { id: 502, transaction_reference: "plan_ref_1" },
    }));
    const res = await handlePaystackWebhook(repo, raw, sign(raw));
    expect(res.outcome).toBe("ignored");
    const audits = db!.prepare("SELECT event, organization_id FROM billing_audit_events WHERE organization_id = 1").all() as Array<{ event: string; organization_id: number }>;
    expect(audits.some((a) => a.event === "plan_payment_refund_received")).toBe(true);
    expect(billing.listPayments(1)[0]).toMatchObject({ status: "paid", refund_status: null });

    // Unknown reference is also ignored cleanly, not reported as refund_updated.
    const unknownRaw = Buffer.from(JSON.stringify({
      event: "refund.processed",
      data: { id: 503, transaction_reference: "no_such_ref" },
    }));
    expect((await handlePaystackWebhook(repo, unknownRaw, sign(unknownRaw))).outcome).toBe("ignored");
  });

  it("I5 PaystackClient.refundTransaction accepts 'processing' as pending and marks 'needs-attention'/'failed' non-retryable", async () => {
    const processingClient = new PaystackClient({
      secret: TEST_SECRET, apiBase: "https://paystack.test",
      fetcher: async () => jsonResponse({ status: true, data: { status: "processing" } }),
    });
    expect(await processingClient.refundTransaction("ref_p", 300)).toBe("pending");

    const needsAttnClient = new PaystackClient({
      secret: TEST_SECRET, apiBase: "https://paystack.test",
      fetcher: async () => jsonResponse({ status: true, data: { status: "needs-attention" } }),
    });
    await expect(needsAttnClient.refundTransaction("ref_na", 300)).rejects.toMatchObject({ retryable: false });
  });

  it("I5 refund webhook with missing reference rejects as invalid_webhook and 401 on setup refund defers to refund_required", async () => {
    const { repo, billing } = setupRepo();
    const emptyRef = Buffer.from(JSON.stringify({ event: "refund.processed", data: { id: 599 } }));
    await expect(handlePaystackWebhook(repo, emptyRef, sign(emptyRef))).rejects.toMatchObject({ code: "invalid_webhook" });

    billing.createCheckoutAttempt({
      organizationId: 1, provider: "paystack", reference: "setup_401", purpose: "card_setup",
      billingEmail: "owner@example.test", consentVersion: BILLING_TRIAL_TERMS_VERSION,
      consentedAt: "2026-12-07T10:00:00.000Z", expiresAt: "2026-12-07T10:30:00.000Z",
    });
    globalThis.fetch = (async (url) => {
      if (String(url).endsWith("/refund")) return jsonResponse({ status: false, message: "Unauthorized" }, 401);
      return jsonResponse({
        status: true,
        data: {
          id: 5099, reference: "setup_401", status: "success", amount: USD_CARD_VERIFICATION_MINOR, currency: "USD",
          paid_at: "2026-12-07T10:01:00.000Z", channel: "card",
          customer: { customer_code: "CUS_401", email: "owner@example.test" },
          authorization: { authorization_code: "AUTH_401", reusable: true, last4: "4242", brand: "Visa" },
          metadata: { billing_org_id: 1, billing_attempt: "card_setup", billing_terms: BILLING_TRIAL_TERMS_VERSION },
        },
      });
    }) as typeof fetch;

    expect((await verifyAndProcessCheckout(repo, "setup_401")).outcome).toBe("trial_started");
    expect(billing.getCheckoutAttempt("paystack", "setup_401")?.status).toBe("refund_required");
    expect(billing.listPayments(1)[0]).toMatchObject({ refund_status: "required" });
  });
});

describe("I6 / I7 / I8 — no double debit, no charge after cancel/revoke, no stale card auto-charge", () => {
  it("I6 does not double-debit when charge_authorization times out after debiting or returns 409", async () => {
    const { repo, billing } = setupRepo();
    const trialEnd = "2026-12-07T00:00:00.000Z";
    db!.prepare(`UPDATE billing_subscriptions SET status='trialing', provider='paystack', consent_version='usd155-monthly-trial-v1', 
      provider_customer_ref='CUS_1', provider_authorization_ciphertext=?, card_auth_reusable=1,
      billing_email='owner@example.test', trial_started_at='2026-11-30T00:00:00.000Z',
      trial_ends_at=? WHERE organization_id=1`).run(encryptBillingSecret("AUTH_1"), trialEnd);

    let chargeCalls = 0;
    let mode: "timeout" | "404" | "success" = "timeout";
    globalThis.fetch = (async (url) => {
      if (String(url).endsWith("/transaction/charge_authorization")) {
        chargeCalls += 1;
        if (mode === "timeout") {
          const err = new Error("timed out");
          err.name = "TimeoutError";
          throw err;
        }
      }
      if (String(url).includes("/transaction/verify/")) {
        const ref = decodeURIComponent(String(url).split("/").pop()!);
        if (mode === "404") return jsonResponse({ status: false, message: "Not found" }, 404);
        return jsonResponse({
          status: true,
          data: {
            id: 6001, reference: ref, status: "success", amount: SUBSCRIPTION_PLAN.monthlyPriceMinor, currency: "USD",
            paid_at: "2026-12-07T00:00:05.000Z", channel: "card",
            customer: { customer_code: "CUS_1", email: "owner@example.test" },
            authorization: { authorization_code: "AUTH_1", reusable: true, last4: "4242", brand: "Visa" },
            metadata: null,
          },
        });
      }
      throw new Error(`unexpected ${url}`);
    }) as typeof fetch;

    const t0 = new Date("2026-12-07T00:00:01.000Z");
    await runBillingSweep(repo, t0);
    expect(chargeCalls).toBe(1);
    const ref = String(billing.listPayments(1)[0].provider_reference);
    expect(billing.chargeDetails("paystack", ref)?.attempt_count).toBe(1);

    // 6 minutes later, verify still returns 404 — MUST NOT charge again!
    mode = "404";
    await runBillingSweep(repo, new Date(t0.getTime() + 6 * 60_000));
    expect(chargeCalls).toBe(1);

    // 12 minutes later, verify returns success — settles once.
    mode = "success";
    await runBillingSweep(repo, new Date(t0.getTime() + 12 * 60_000));
    expect(chargeCalls).toBe(1);
    expect(billingAccess(billing.get(1), new Date(t0.getTime() + 12 * 60_000)).decision).toBe("full_access");
  });

  it("I6 records attempt_count BEFORE issuing charge_authorization so a mid-flight crash cannot double-debit", async () => {
    const { repo, billing } = setupRepo();
    const trialEnd = "2026-12-07T00:00:00.000Z";
    db!.prepare(`UPDATE billing_subscriptions SET status='trialing', provider='paystack', consent_version='usd155-monthly-trial-v1', 
      provider_customer_ref='CUS_1', provider_authorization_ciphertext=?, card_auth_reusable=1,
      billing_email='owner@example.test', trial_started_at='2026-11-30T00:00:00.000Z',
      trial_ends_at=? WHERE organization_id=1`).run(encryptBillingSecret("AUTH_1"), trialEnd);

    let attemptCountDuringHttpCall = -1;
    globalThis.fetch = (async (url, init) => {
      if (String(url).endsWith("/transaction/charge_authorization")) {
        const body = JSON.parse(String(init?.body)) as { reference: string };
        attemptCountDuringHttpCall = billing.chargeDetails("paystack", body.reference)!.attempt_count;
        return jsonResponse({ status: true, data: { reference: body.reference, status: "success" } });
      }
      throw new Error(`unexpected ${url}`);
    }) as typeof fetch;

    await runBillingSweep(repo, new Date("2026-12-07T00:00:01.000Z"));
    expect(attemptCountDuringHttpCall).toBe(1);
  });

  it("I8 does not charge a customer who canceled while a pending renewal was deferred with attempt_count=0", async () => {
    const { repo, billing } = setupRepo();
    const trialEnd = "2026-12-07T00:00:00.000Z";
    db!.prepare(`UPDATE billing_subscriptions SET status='trialing', provider='paystack', consent_version='usd155-monthly-trial-v1', 
      provider_customer_ref='CUS_1', provider_authorization_ciphertext=?, card_auth_reusable=1,
      billing_email='owner@example.test', trial_started_at='2026-11-30T00:00:00.000Z',
      trial_ends_at=? WHERE organization_id=1`).run(encryptBillingSecret("AUTH_1"), trialEnd);

    // First sweep fails auth with 401 (no debit occurred; attempt_count remains 0).
    globalThis.fetch = (async () => jsonResponse({ status: false, message: "Unauthorized" }, 401)) as typeof fetch;
    const t0 = new Date("2026-12-07T00:00:01.000Z");
    await runBillingSweep(repo, t0);
    expect(billing.get(1)?.status).toBe("payment_pending");

    // Customer cancels before credentials are repaired.
    billing.requestCancelAtPeriodEnd(1, "staff:1", new Date(t0.getTime() + 60_000).toISOString());
    expect(billing.get(1)?.cancel_at_period_end).toBe(true);

    // Credentials are fixed; verify confirms 404 (never charged). Sweep MUST NOT charge!
    let chargedAfterCancel = false;
    globalThis.fetch = (async (url) => {
      if (String(url).includes("/transaction/verify/")) return jsonResponse({ status: false, message: "Not found" }, 404);
      if (String(url).endsWith("/transaction/charge_authorization")) {
        chargedAfterCancel = true;
        return jsonResponse({ status: true, data: { reference: "x" } });
      }
      throw new Error(`unexpected ${url}`);
    }) as typeof fetch;

    await runBillingSweep(repo, new Date(t0.getTime() + 6 * 60_000));
    expect(chargedAfterCancel).toBe(false);
    expect(billing.get(1)?.status).toBe("canceled");
  });

  it("I7 does not auto-charge a stale pending billing_payments claim after recovery succeeded with a non-reusable card", async () => {
    const { repo, billing } = setupRepo();
    const staleCt = encryptBillingSecret("AUTH_STALE");
    db!.prepare(`UPDATE billing_subscriptions SET status='active', provider='paystack',
      provider_customer_ref='CUS_NEW', provider_authorization_ciphertext=NULL, card_auth_reusable=0,
      billing_email='owner@example.test', current_period_verified=1,
      current_period_start='2026-12-07T00:00:00.000Z', current_period_end='2027-01-07T00:00:00.000Z'
      WHERE organization_id=1`).run();
    // Stale unattempted claim from prior period holding encrypted old card snapshot.
    db!.prepare(`INSERT INTO billing_payments (organization_id, provider, provider_reference, idempotency_key,
      charge_customer_ref, charge_email, charge_authorization_ciphertext, kind, amount_minor, currency,
      status, period_start, period_end, attempt_count, next_attempt_at)
      VALUES (1, 'paystack', 'stale_claim_1', 'renewal:1:2026-12-01T00:00:00.000Z',
      'CUS_OLD', 'owner@example.test', ?, 'trial_conversion', ${SUBSCRIPTION_PLAN.monthlyPriceMinor}, 'USD',
      'pending', '2026-12-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z', 0, '2026-12-01T00:00:00.000Z')`)
      .run(staleCt);

    let chargedStaleCard = false;
    globalThis.fetch = (async (url) => {
      if (String(url).includes("/transaction/verify/")) return jsonResponse({ status: false, message: "Not found" }, 404);
      if (String(url).endsWith("/transaction/charge_authorization")) {
        chargedStaleCard = true;
        return jsonResponse({ status: true, data: { reference: "stale_claim_1" } });
      }
      throw new Error(`unexpected ${url}`);
    }) as typeof fetch;

    await runBillingSweep(repo, new Date("2026-12-07T01:00:00.000Z"));
    expect(chargedStaleCard).toBe(false);
    expect(billing.get(1)?.status).toBe("active");
    expect(billing.chargeDetails("paystack", "stale_claim_1")?.status).toBe("failed");
  });

  it("I6 never auto-charges or opens checkout for a tenant whose entitlement_revoked_at is set", async () => {
    const { repo, billing } = setupRepo();
    const trialEnd = "2026-12-07T00:00:00.000Z";
    db!.prepare(`UPDATE billing_subscriptions SET status='trialing', provider='paystack', consent_version='usd155-monthly-trial-v1', 
      provider_customer_ref='CUS_1', provider_authorization_ciphertext=?, card_auth_reusable=1,
      billing_email='owner@example.test', trial_started_at='2026-11-30T00:00:00.000Z',
      trial_ends_at=?, entitlement_revoked_at='2026-12-05T00:00:00.000Z' WHERE organization_id=1`)
      .run(encryptBillingSecret("AUTH_1"), trialEnd);

    let charged = false;
    globalThis.fetch = (async () => { charged = true; return jsonResponse({ status: true, data: {} }); }) as typeof fetch;
    await runBillingSweep(repo, new Date("2026-12-07T01:00:00.000Z"));
    expect(charged).toBe(false);
    expect(billing.dueSubscriptions("2026-12-07T01:00:00.000Z")).toHaveLength(0);
    expect(billing.claimDueCharge({ organizationId: 1, reference: "rev_1", dueAt: "2026-12-07T01:00:00.000Z" })).toBeNull();

    db!.prepare("UPDATE billing_subscriptions SET status='payment_failed' WHERE organization_id=1").run();
    await expect(beginBillingCheckout({
      repo, organizationId: 1, purpose: "manual_recovery", email: "owner@example.test", consented: true,
    })).rejects.toThrow();
  });

  it("I8 createCheckoutAttempt agrees with beginBillingCheckout on trialing, cancel_at_period_end, active paid period, and uses consentedAt clock", () => {
    const { billing } = setupRepo();
    db!.prepare(`UPDATE billing_subscriptions SET status='trialing',
      trial_started_at='2026-12-01T00:00:00.000Z', trial_ends_at='2026-12-08T00:00:00.000Z'
      WHERE organization_id=1`).run();
    expect(() => billing.createCheckoutAttempt({
      organizationId: 1, provider: "paystack", reference: "rec_trial", purpose: "manual_recovery",
      billingEmail: "owner@example.test", consentVersion: BILLING_RECOVERY_TERMS_VERSION,
      consentedAt: "2026-12-02T00:00:00.000Z", expiresAt: "2026-12-02T00:30:00.000Z",
    })).toThrow();

    db!.prepare(`UPDATE billing_subscriptions SET status='payment_failed', cancel_at_period_end=1
      WHERE organization_id=1`).run();
    expect(() => billing.createCheckoutAttempt({
      organizationId: 1, provider: "paystack", reference: "rec_canceled", purpose: "manual_recovery",
      billingEmail: "owner@example.test", consentVersion: BILLING_RECOVERY_TERMS_VERSION,
      consentedAt: "2026-12-02T00:00:00.000Z", expiresAt: "2026-12-02T00:30:00.000Z",
    })).toThrow();

    db!.prepare(`UPDATE billing_subscriptions SET status='payment_failed', cancel_at_period_end=0,
      current_period_verified=1, current_period_start='2026-12-01T00:00:00.000Z',
      current_period_end='2027-01-01T00:00:00.000Z' WHERE organization_id=1`).run();
    expect(() => billing.createCheckoutAttempt({
      organizationId: 1, provider: "paystack", reference: "rec_live", purpose: "manual_recovery",
      billingEmail: "owner@example.test", consentVersion: BILLING_RECOVERY_TERMS_VERSION,
      consentedAt: "2026-12-10T00:00:00.000Z", expiresAt: "2026-12-10T00:30:00.000Z",
    })).toThrow();

    // Past-clock injected consentedAt enforces active-attempt lock and marks stale attempts expired.
    db!.prepare("UPDATE billing_subscriptions SET status='card_required' WHERE organization_id=1").run();
    billing.createCheckoutAttempt({
      organizationId: 1, provider: "paystack", reference: "cs_1", purpose: "card_setup",
      billingEmail: "owner@example.test", consentVersion: BILLING_TRIAL_TERMS_VERSION,
      consentedAt: "2026-01-01T10:00:00.000Z", expiresAt: "2026-01-01T10:30:00.000Z",
    });
    expect(() => billing.createCheckoutAttempt({
      organizationId: 1, provider: "paystack", reference: "cs_2", purpose: "card_setup",
      billingEmail: "owner@example.test", consentVersion: BILLING_TRIAL_TERMS_VERSION,
      consentedAt: "2026-01-01T10:15:00.000Z", expiresAt: "2026-01-01T10:45:00.000Z",
    })).toThrow("already in progress");

    billing.createCheckoutAttempt({
      organizationId: 1, provider: "paystack", reference: "cs_3", purpose: "card_setup",
      billingEmail: "owner@example.test", consentVersion: BILLING_TRIAL_TERMS_VERSION,
      consentedAt: "2026-01-01T10:31:00.000Z", expiresAt: "2026-01-01T11:01:00.000Z",
    });
    expect(billing.getCheckoutAttempt("paystack", "cs_1")?.status).toBe("expired");
  });

  it("I8 repeat cancellation is idempotent (preserves cancelled_at and audit count), rejects terminal states, and cancels expired periods directly to 'canceled'", () => {
    const { billing } = setupRepo();
    db!.prepare(`UPDATE billing_subscriptions SET status='active', current_period_verified=1,
      current_period_start='2026-12-01T00:00:00.000Z', current_period_end='2027-01-01T00:00:00.000Z'
      WHERE organization_id=1`).run();
    const first = billing.requestCancelAtPeriodEnd(1, "staff:1", "2026-12-05T10:00:00.000Z");
    expect(first.status).toBe("cancel_at_period_end");
    expect(first.cancelled_at).toBe("2026-12-05T10:00:00.000Z");

    const second = billing.requestCancelAtPeriodEnd(1, "staff:1", "2026-12-06T15:00:00.000Z");
    expect(second.cancelled_at).toBe("2026-12-05T10:00:00.000Z");
    const audits = db!.prepare("SELECT from_state, to_state FROM billing_audit_events WHERE organization_id=1 AND event='subscription_cancel_requested'").all() as Array<{ from_state: string | null; to_state: string | null }>;
    expect(audits).toHaveLength(1);
    expect(audits[0]).toEqual({ from_state: "active", to_state: "cancel_at_period_end" });

    // Expired verified period in payment_failed cancels straight to 'canceled', not 'cancel_at_period_end'.
    db!.prepare(`UPDATE billing_subscriptions SET status='payment_failed', cancel_at_period_end=0, cancelled_at=NULL,
      current_period_verified=1, current_period_start='2026-10-01T00:00:00.000Z', current_period_end='2026-11-01T00:00:00.000Z'
      WHERE organization_id=1`).run();
    const canceled = billing.requestCancelAtPeriodEnd(1, "staff:1", "2026-12-07T00:00:00.000Z");
    expect(canceled.status).toBe("canceled");
    expect(() => billing.requestCancelAtPeriodEnd(1, "staff:1", "2026-12-07T01:00:00.000Z")).toThrow();

    db!.prepare("UPDATE billing_subscriptions SET status='expired', cancel_at_period_end=0 WHERE organization_id=1").run();
    expect(() => billing.requestCancelAtPeriodEnd(1, "staff:1", "2026-12-07T01:00:00.000Z")).toThrow();
  });
});

describe("I9 — enforcement gate allows paid/observe non-admin staff, exempts required routes, gates escalations, and returns honest ingest status", () => {
  it("I9 allows non-admin staff full workspace access when subscription is active under enforce mode", async () => {
    const { base, repo } = await bootFullApp("enforce");
    repo.db.prepare(`UPDATE billing_subscriptions SET status='active', current_period_verified=1,
      current_period_start='2026-01-01T00:00:00.000Z', current_period_end='2099-01-01T00:00:00.000Z'
      WHERE organization_id=1`).run();
    const staff = await webLogin(base, "officer1", "officer1-pass-123");
    const home = await fetch(`${base}/`, { headers: { cookie: staff.cookie }, redirect: "manual" });
    expect(home.status).toBe(200);
    const search = await fetch(`${base}/api/search?q=test`, {
      headers: { cookie: staff.cookie, accept: "application/json" },
    });
    expect(search.status).toBe(200);
  });

  it("I9 never denies non-admin staff in observe mode even when subscription is card_required", async () => {
    const { base } = await bootFullApp("observe");
    const staff = await webLogin(base, "officer1", "officer1-pass-123");
    const home = await fetch(`${base}/`, { headers: { cookie: staff.cookie }, redirect: "manual" });
    expect(home.status).toBe(200);
    const search = await fetch(`${base}/api/search?q=test`, {
      headers: { cookie: staff.cookie, accept: "application/json" },
    });
    expect(search.status).toBe(200);
  });

  it("I9 exempts public static assets, /org/switch, uppercase /BILLING, /api/v1/ingest/, and returns JSON 402/403 on /api/* without explicit Accept", async () => {
    const { base, repo, org2 } = await bootFullApp("enforce");
    // Org 1 is paid; Org 2 is unpaid (card_required).
    repo.db.prepare(`UPDATE billing_subscriptions SET status='active', current_period_verified=1,
      current_period_start='2026-01-01T00:00:00.000Z', current_period_end='2099-01-01T00:00:00.000Z'
      WHERE organization_id=1`).run();
    const admin1 = await webLogin(base, "admin1", "admin1-pass-123");
    const admin2 = await webLogin(base, "admin2", "admin2-pass-123");

    // Static assets load on /billing even when restricted.
    expect((await fetch(`${base}/assets/favicon`, { headers: { cookie: admin2.cookie }, redirect: "manual" })).status).toBe(200);
    expect((await fetch(`${base}/assets/fonts/manrope.woff2`, { headers: { cookie: admin2.cookie }, redirect: "manual" })).status).toBe(200);
    expect((await fetch(`${base}/BILLING`, { headers: { cookie: admin2.cookie }, redirect: "manual" })).status).toBe(200);

    // JSON API route returns 402 (not 303 redirect) even with default Accept: */*.
    const apiRes = await fetch(`${base}/api/search?q=test`, { headers: { cookie: admin2.cookie }, redirect: "manual" });
    expect(apiRes.status).toBe(402);

    // A tenant admin has no switching capability at all now: the route answers
    // 403 (not a billing 402, and no cross-tenant hop).
    const toOrg2 = await fetch(`${base}/org/switch`, {
      method: "POST", redirect: "manual",
      headers: { cookie: admin1.cookie, "content-type": "application/x-www-form-urlencoded" },
      body: `_csrf=${encodeURIComponent(admin1.csrf)}&organization_id=${org2.id}`,
    });
    expect(toOrg2.status).toBe(403);
    // A platform operator can switch, including into an unpaid org and back.
    repo.setPlatformAdmin(repo.getStaffByUsername("admin1")!.id, true);
    const operatorSwitch = await fetch(`${base}/org/switch`, {
      method: "POST", redirect: "manual",
      headers: { cookie: admin1.cookie, "content-type": "application/x-www-form-urlencoded" },
      body: `_csrf=${encodeURIComponent(admin1.csrf)}&organization_id=${org2.id}`,
    });
    expect(operatorSwitch.status).toBe(302);
    const backToOrg1 = await fetch(`${base}/org/switch`, {
      method: "POST", redirect: "manual",
      headers: { cookie: admin1.cookie, "content-type": "application/x-www-form-urlencoded" },
      body: `_csrf=${encodeURIComponent(admin1.csrf)}&organization_id=1`,
    });
    expect(backToOrg1.status).toBe(302);
    expect((await fetch(`${base}/`, { headers: { cookie: admin1.cookie }, redirect: "manual" })).status).toBe(200);

    // Public webhook for paid Org 1 still works even if caller happens to send unpaid Org 2's session cookie.
    const org1Key = repo.ensureWebhookIngestKey(1);
    const ingestPaid = await fetch(`${base}/api/v1/ingest/${org1Key}`, {
      method: "POST", redirect: "manual",
      headers: { cookie: admin2.cookie, "content-type": "application/json" },
      body: JSON.stringify({ email: "caller@example.test", case_type: "SERVICE_REQUEST", message: "Please process my request" }),
    });
    expect(ingestPaid.status).toBe(200);

    // Public webhook for unpaid Org 2 returns 503 neutral refusal (never lies "already claimed").
    const org2Key = repo.ensureWebhookIngestKey(org2.id);
    const ingestBlocked = await fetch(`${base}/api/v1/ingest/${org2Key}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "caller2@example.test", message: "Please process my request" }),
    });
    expect(ingestBlocked.status).toBe(503);
    const body = await ingestBlocked.json() as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(body.error).not.toMatch(/already claimed|billing|payment|card|trial/i);
  });

  it("I9 runEscalationSweep skips restricted tenants under enforce mode while still escalating paid tenants", async () => {
    const { repo, ctx, org2 } = await bootFullApp("off");
    const c1 = await processEmail({
      id: "esc-1", threadId: "t-esc-1", from: "a@example.test", to: "intake@example.test",
      subject: "Service request", body: "Please process my service request.",
      receivedAt: new Date().toISOString(), attachments: [], organizationId: 1, caseTypeCode: "SERVICE_REQUEST",
    }, ctx);
    repo.createCaseType(org2.id, { code: "GEN", name: "General" });
    const c2 = await processEmail({
      id: "esc-2", threadId: "t-esc-2", from: "b@example.test", to: "intake2@example.test",
      subject: "General", body: "Please process my request.",
      receivedAt: new Date().toISOString(), attachments: [], organizationId: org2.id, caseTypeCode: "GEN",
    }, ctx);
    const oldTime = new Date(Date.now() - 48 * 3600_000).toISOString();
    repo.db.prepare("UPDATE applicants SET created_at = ?, sla_due_at = ? WHERE id IN (?, ?)").run(oldTime, oldTime, c1.applicantId, c2.applicantId);

    // Org 1 is paid; Org 2 is restricted (card_required).
    repo.db.prepare(`UPDATE billing_subscriptions SET status='active', current_period_verified=1,
      current_period_start='2026-01-01T00:00:00.000Z', current_period_end='2099-01-01T00:00:00.000Z'
      WHERE organization_id=1`).run();
    process.env.BILLING_ENFORCEMENT = "enforce";

    const escalated = runEscalationSweep(repo, 8);
    expect(escalated).toBe(1);
    expect(repo.getApplicant(c1.applicantId!)?.priority).toBe("urgent");
    expect(repo.getApplicant(c2.applicantId!)?.priority).not.toBe("urgent");
  });
});

describe("I10 / I11 — tenant isolation, no secret leakage, and no-store coverage", () => {
  it("I10 /export/audit.csv does not leak another tenant's billing_pipeline_blocked reason", async () => {
    const { base, repo, ctx, org2 } = await bootFullApp("enforce");
    repo.db.prepare(`UPDATE billing_subscriptions SET status='active', current_period_verified=1,
      current_period_start='2026-01-01T00:00:00.000Z', current_period_end='2099-01-01T00:00:00.000Z'
      WHERE organization_id=1`).run();
    repo.db.prepare("UPDATE billing_subscriptions SET status='payment_failed' WHERE organization_id=?").run(org2.id);

    await processEmail({
      id: "leak-org2", threadId: "t-leak", from: "x@example.test", to: "x@example.test",
      subject: "hi", body: "hello", receivedAt: new Date().toISOString(),
      attachments: [], organizationId: org2.id,
    }, ctx);

    const admin1 = await webLogin(base, "admin1", "admin1-pass-123");
    const csvRes = await fetch(`${base}/export/audit.csv`, { headers: { cookie: admin1.cookie } });
    expect(csvRes.status).toBe(200);
    const csvText = await csvRes.text();
    expect(csvText).not.toContain(`organization ${org2.id}:`);
    expect(csvText).not.toContain("payment_failed");
    expect(csvText).not.toContain("billing_pipeline_blocked");

    // Legacy unlinked service rows cannot be attributed from their free-form detail.
    repo.audit(null, "system", "billing_pipeline_blocked", `organization ${org2.id}: legacy blocked (payment_failed)`);
    // Pinned staff actions can be attributed to their tenant, but a primary-org
    // admin can switch tenants, so their unlinked events are deliberately omitted.
    repo.audit(null, "officer1", "local_staff_action", "local staff activity");
    repo.audit(null, "admin2", "foreign_staff_action", "foreign staff activity");
    repo.audit(null, "admin1", "switchable_admin_action", "primary admin activity has no safe tenant attribution");
    const csvScoped = await (await fetch(`${base}/export/audit.csv`, { headers: { cookie: admin1.cookie } })).text();
    expect(csvScoped).toContain("local staff activity");
    expect(csvScoped).not.toContain("foreign staff activity");
    expect(csvScoped).not.toContain("legacy blocked");
    expect(csvScoped).not.toContain("primary admin activity");
    const admin2 = await webLogin(base, "admin2", "admin2-pass-123");
    const csvOrg2 = await (await fetch(`${base}/export/audit.csv`, { headers: { cookie: admin2.cookie } })).text();
    expect(csvOrg2).toContain("foreign staff activity");
    expect(csvOrg2).not.toContain("local staff activity");

    // Org 2's blocked intake IS recorded in tenant-scoped billing_audit_events.
    const org2Audit = repo.db.prepare("SELECT event FROM billing_audit_events WHERE organization_id = ? AND event = 'billing_pipeline_blocked'").all(org2.id);
    expect(org2Audit).toHaveLength(1);
    const org1Audit = repo.db.prepare("SELECT event FROM billing_audit_events WHERE organization_id = 1 AND event = 'billing_pipeline_blocked'").all();
    expect(org1Audit).toHaveLength(0);
  });

  it("I11 billing_access_check_failed does not log raw error text and billing endpoints set Cache-Control: no-store", async () => {
    const { base, repo } = await bootFullApp("enforce");
    const admin1 = await webLogin(base, "admin1", "admin1-pass-123");

    // Check no-store on card-setup error, callback 404, and cancel 409.
    const cs = await fetch(`${base}/billing/card-setup`, {
      method: "POST",
      headers: { cookie: admin1.cookie, "content-type": "application/x-www-form-urlencoded" },
      body: `_csrf=${encodeURIComponent(admin1.csrf)}&billing_email=bad&billing_consent=on`,
    });
    expect(cs.status).toBe(400);
    expect(cs.headers.get("cache-control")).toContain("no-store");

    const cb = await fetch(`${base}/billing/paystack/callback?reference=missing`, {
      headers: { cookie: admin1.cookie },
    });
    expect(cb.status).toBe(404);
    expect(cb.headers.get("cache-control")).toContain("no-store");

    // Simulate DB error during access check — verify sensitive error message stays out of logs.
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const origPrepare = repo.db.prepare.bind(repo.db);
    vi.spyOn(repo.db, "prepare").mockImplementation(((sql: string) => {
      if (sql.includes("FROM billing_subscriptions")) {
        throw new Error("SECRET_SQLITE_DETAIL_DO_NOT_LOG");
      }
      return origPrepare(sql);
    }) as typeof repo.db.prepare);
    try {
      const r = await fetch(`${base}/`, { headers: { cookie: admin1.cookie }, redirect: "manual" });
      expect(r.status).toBe(503);
      expect(r.headers.get("cache-control")).toContain("no-store");
      const logged = errSpy.mock.calls.flat().join("\n");
      expect(logged).not.toContain("SECRET_SQLITE_DETAIL_DO_NOT_LOG");
    } finally {
      errSpy.mockRestore();
      vi.restoreAllMocks();
    }
  });
});

describe("I12 — strict AES-256-GCM cryptographic envelope", () => {
  it("I12 rejects non-string envelope fields cleanly, non-canonical base64, tampered iv/tag/ciphertext, and supports 64-char hex keys", () => {
    process.env.BILLING_ENCRYPTION_KEY = "a1".repeat(32);
    const enc = encryptBillingSecret("AUTH_HEX_TEST");
    expect(decryptBillingSecret(enc)).toBe("AUTH_HEX_TEST");

    // Non-string JSON field must throw the envelope error, not raw Node TypeError.
    expect(() => decryptBillingSecret(JSON.stringify({ v: 1, iv: 12345, tag: "x", ciphertext: "y" })))
      .toThrow("Stored billing authorization");
    expect(() => decryptBillingSecret("[]")).toThrow("Stored billing authorization");

    // Non-canonical base64 (whitespace / missing padding) rejected.
    const parsed = JSON.parse(enc) as { v: number; iv: string; tag: string; ciphertext: string };
    expect(() => decryptBillingSecret(JSON.stringify({ ...parsed, tag: `${parsed.tag} ` }))).toThrow("encoding is invalid");
    expect(() => decryptBillingSecret(JSON.stringify({ ...parsed, tag: parsed.tag.replace(/=+$/, "") }))).toThrow("encoding is invalid");
    expect(() => decryptBillingSecret(JSON.stringify({ ...parsed, v: 2 }))).toThrow("version is unsupported");

    // Tampered ciphertext rejected.
    const ctBuf = Buffer.from(parsed.ciphertext, "base64");
    ctBuf[0] ^= 0xff;
    expect(() => decryptBillingSecret(JSON.stringify({ ...parsed, ciphertext: ctBuf.toString("base64") }))).toThrow("failed authentication");
  });
});

describe("I13 — webhook authentication, raw body routing, and oversize caps", () => {
  it("I13 parsePaystackWebhook rejects array data and empty event string", () => {
    expect(() => parsePaystackWebhook(Buffer.from('{"event":"refund.processed","data":[]}'))).toThrow(PaystackError);
    expect(() => parsePaystackWebhook(Buffer.from('{"event":"","data":{}}'))).toThrow(PaystackError);
  });

  it("I13 accepts uppercase/trailing-slash webhook paths with raw body, rejects re-serialized body, and returns 413 without audit pollution on >128kb payload", async () => {
    const { base, repo } = await bootFullApp("off");
    const raw = Buffer.from('{ "event" : "custom.unknown" , "data" : { "id" : 1 , "reference" : "r1" } }');
    const upperSig = sign(raw).toUpperCase();

    // Re-serialized body with signature computed over formatted body MUST fail 401.
    const reserialized = Buffer.from(JSON.stringify(JSON.parse(raw.toString("utf8"))));
    const badSig = await fetch(`${base}/billing/paystack/webhook`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-paystack-signature": upperSig },
      body: reserialized,
    });
    expect(badSig.status).toBe(401);

    // Uppercase path and trailing slash MUST still skip global express.json() and verify raw bytes.
    const upperPath = await fetch(`${base}/BILLING/PAYSTACK/WEBHOOK`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-paystack-signature": upperSig },
      body: raw,
    });
    expect(upperPath.status).toBe(200);

    const raw2 = Buffer.from('{"event":"custom.unknown2","data":{"id":2,"reference":"r2"}}');
    const slashPath = await fetch(`${base}/billing/paystack/webhook/`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-paystack-signature": sign(raw2) },
      body: raw2,
    });
    expect(slashPath.status).toBe(200);

    // >128kb body returns 413 cleanly and writes zero server_error audit rows.
    const beforeErrors = (repo.db.prepare("SELECT COUNT(*) AS c FROM audit_log WHERE event = 'server_error'").get() as { c: number }).c;
    const huge = Buffer.from(`{"event":"charge.success","data":{"pad":"${"A".repeat(140 * 1024)}"}}`);
    const over = await fetch(`${base}/billing/paystack/webhook`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-paystack-signature": sign(huge) },
      body: huge,
    });
    expect(over.status).toBe(413);
    const afterErrors = (repo.db.prepare("SELECT COUNT(*) AS c FROM audit_log WHERE event = 'server_error'").get() as { c: number }).c;
    expect(afterErrors).toBe(beforeErrors);
  });
});

describe("§3 — time injection and displayed truth vs enforced truth", () => {
  it("§3 settlePendingRenewal respects injected now clock for 5-minute deferral backoff and claimDueCharge writes ISO-8601 next_attempt_at", async () => {
    const { repo, billing } = setupRepo();
    const trialEnd = "2026-06-01T00:00:00.000Z";
    db!.prepare(`UPDATE billing_subscriptions SET status='trialing', provider='paystack', consent_version='usd155-monthly-trial-v1', 
      provider_customer_ref='CUS_1', provider_authorization_ciphertext=?, card_auth_reusable=1,
      billing_email='owner@example.test', trial_started_at='2026-05-25T00:00:00.000Z',
      trial_ends_at=? WHERE organization_id=1`).run(encryptBillingSecret("AUTH_1"), trialEnd);

    const claim = billing.claimDueCharge({ organizationId: 1, reference: "iso_ref", dueAt: trialEnd });
    expect(claim?.claimed).toBe(true);
    const row = db!.prepare("SELECT next_attempt_at FROM billing_payments WHERE provider_reference='iso_ref'").get() as { next_attempt_at: string };
    expect(row.next_attempt_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);

    // Mark attempted, verify returns 'pending' at past simulated clock 2026-06-01T00:10:00Z.
    let verifyCalls = 0;
    globalThis.fetch = (async () => {
      verifyCalls += 1;
      return jsonResponse({
        status: true,
        data: {
          id: 7001, reference: "iso_ref", status: "pending", amount: SUBSCRIPTION_PLAN.monthlyPriceMinor, currency: "USD",
          paid_at: null, channel: "card",
          customer: { customer_code: "CUS_1", email: "owner@example.test" },
          authorization: { authorization_code: "AUTH_1", reusable: true },
          metadata: null,
        },
      });
    }) as typeof fetch;

    billing.markChargeAttempt("paystack", "iso_ref", "2026-06-01T00:05:00.000Z");
    await runBillingSweep(repo, new Date("2026-06-01T00:10:00.000Z"));
    expect(verifyCalls).toBe(1);
    const deferred = db!.prepare("SELECT next_attempt_at FROM billing_payments WHERE provider_reference='iso_ref'").get() as { next_attempt_at: string };
    expect(deferred.next_attempt_at).toBe("2026-06-01T00:15:00.000Z");
    // Must re-verify at 00:16 (would have stalled until real Date.now() + 5m before fix!).
    await runBillingSweep(repo, new Date("2026-06-01T00:16:00.000Z"));
    expect(verifyCalls).toBe(2);
  });

  it("§3 GET /billing matches billingAccess() on revoked paid period, expired trial, and non-reusable post-trial card button", async () => {
    const { base, repo } = await bootFullApp("enforce");
    const admin1 = await webLogin(base, "admin1", "admin1-pass-123");

    // Live period with entitlement_revoked_at set -> MUST NOT claim "Paid through" as next billing.
    repo.db.prepare(`UPDATE billing_subscriptions SET status='active', current_period_verified=1,
      current_period_start='2026-01-01T00:00:00.000Z', current_period_end='2099-01-01T00:00:00.000Z',
      trial_started_at='2025-12-25T00:00:00.000Z', card_auth_reusable=0,
      entitlement_revoked_at='2026-12-01T00:00:00.000Z' WHERE organization_id=1`).run();
    const html1 = await (await fetch(`${base}/billing`, { headers: { cookie: admin1.cookie } })).text();
    expect(html1).not.toContain("Paid through 1 Jan 2099");
    expect(html1).not.toContain("Add card and start 7-day trial");

    // Expired trial (status still 'trialing') -> MUST NOT claim trial is active / ending on past date as if live.
    repo.db.prepare(`UPDATE billing_subscriptions SET status='trialing', entitlement_revoked_at=NULL,
      current_period_verified=0, current_period_start=NULL, current_period_end=NULL,
      trial_started_at='2026-01-01T00:00:00.000Z', trial_ends_at='2026-01-08T00:00:00.000Z',
      cancel_at_period_end=1 WHERE organization_id=1`).run();
    const html2 = await (await fetch(`${base}/billing`, { headers: { cookie: admin1.cookie } })).text();
    expect(html2).not.toContain("Your current access remains valid through its end date");
  });

  it("§3 browser callback arriving AFTER webhook redirects with confirmed/trial-started notice, not payment-pending or card-updated", async () => {
    const { base, repo, billing } = await bootFullApp("enforce");
    const admin1 = await webLogin(base, "admin1", "admin1-pass-123");

    // 1. Trial card_setup: webhook processes first, callback arrives second.
    billing.createCheckoutAttempt({
      organizationId: 1, provider: "paystack", reference: "cb_after_wh_trial", purpose: "card_setup",
      billingEmail: "owner@example.test", consentVersion: BILLING_TRIAL_TERMS_VERSION,
      consentedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
    });
    globalThis.fetch = (async (url) => {
      if (String(url).endsWith("/refund")) return jsonResponse({ status: true, data: { status: "processed" } });
      return jsonResponse({
        status: true,
        data: {
          id: 8001, reference: "cb_after_wh_trial", status: "success", amount: USD_CARD_VERIFICATION_MINOR, currency: "USD",
          paid_at: new Date().toISOString(), channel: "card",
          customer: { customer_code: "CUS_CB", email: "owner@example.test" },
          authorization: { authorization_code: "AUTH_CB", reusable: true, last4: "4242", brand: "Visa" },
          metadata: { billing_org_id: 1, billing_attempt: "card_setup", billing_terms: BILLING_TRIAL_TERMS_VERSION },
        },
      });
    }) as typeof fetch;

    const whTrial = Buffer.from(JSON.stringify({ event: "charge.success", data: { id: 8001, reference: "cb_after_wh_trial" } }));
    await handlePaystackWebhook(repo, whTrial, sign(whTrial));
    const cbTrial = await originalFetch(`${base}/billing/paystack/callback?reference=cb_after_wh_trial`, {
      headers: { cookie: admin1.cookie }, redirect: "manual",
    });
    expect(cbTrial.status).toBe(303);
    expect(cbTrial.headers.get("location")).toBe("/billing?notice=trial-started");

    // 2. Manual recovery: webhook processes first, callback arrives second.
    repo.db.prepare("UPDATE billing_subscriptions SET status='payment_failed' WHERE organization_id=1").run();
    const paidAt = new Date().toISOString();
    billing.createCheckoutAttempt({
      organizationId: 1, provider: "paystack", reference: "cb_after_wh_rec", purpose: "manual_recovery",
      billingEmail: "owner@example.test", consentVersion: BILLING_RECOVERY_TERMS_VERSION,
      consentedAt: paidAt, expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
    });
    globalThis.fetch = (async () => jsonResponse({
      status: true,
      data: {
        id: 8002, reference: "cb_after_wh_rec", status: "success", amount: SUBSCRIPTION_PLAN.monthlyPriceMinor, currency: "USD",
        paid_at: paidAt, channel: "card",
        customer: { customer_code: "CUS_CB", email: "owner@example.test" },
        authorization: { authorization_code: "AUTH_CB", reusable: true, last4: "4242", brand: "Visa" },
        metadata: { billing_org_id: 1, billing_attempt: "manual_recovery", billing_terms: BILLING_RECOVERY_TERMS_VERSION },
      },
    })) as typeof fetch;

    const whRec = Buffer.from(JSON.stringify({ event: "charge.success", data: { id: 8002, reference: "cb_after_wh_rec" } }));
    await handlePaystackWebhook(repo, whRec, sign(whRec));
    const cbRec = await originalFetch(`${base}/billing/paystack/callback?reference=cb_after_wh_rec`, {
      headers: { cookie: admin1.cookie }, redirect: "manual",
    });
    expect(cbRec.status).toBe(303);
    expect(cbRec.headers.get("location")).toBe("/billing?notice=payment-confirmed");
  });
});

describe("terms versions — USD 155 current terms with grandfathered kes7500/kes20000 records", () => {
  const legacyTrial = "kes7500-monthly-trial-v1";
  const legacyRecovery = "kes7500-monthly-recovery-v2";
  const kes20000Trial = "kes20000-monthly-trial-v1";
  const kes20000Recovery = "kes20000-monthly-recovery-v1";

  it("exposes the approved USD 155 price, explicit USD label, and usd155-* current terms; unknown terms fail closed", () => {
    expect(SUBSCRIPTION_PLAN.monthlyPriceMinor).toBe(15_500);
    expect(SUBSCRIPTION_PLAN.currency).toBe("USD");
    expect(PLAN_PRICE_LABEL).toBe("USD 155");
    expect(PLAN_PRICE_LABEL).not.toContain("$"); // never a bare "$155"
    expect(BILLING_TRIAL_TERMS_VERSION).toBe(TRIAL_TERMS_MODULE);
    expect(BILLING_TRIAL_TERMS_VERSION).toBe("usd155-monthly-trial-v1");
    expect(BILLING_TRIAL_TERMS_VERSION).not.toMatch(/kes/);
    expect(BILLING_CARD_UPDATE_TERMS_VERSION).toBe("usd155-monthly-card-update-v1");
    expect(BILLING_RECOVERY_TERMS_VERSION).toBe("usd155-monthly-recovery-v1");
    expect(LEGACY_BILLING_TERMS_VERSIONS).toEqual(["kes7500-monthly-trial-v1", "kes7500-monthly-card-update-v1", "kes7500-monthly-recovery-v2"]);
    expect(KES20000_BILLING_TERMS_VERSIONS).toEqual(["kes20000-monthly-trial-v1", "kes20000-monthly-card-update-v1", "kes20000-monthly-recovery-v1"]);
    expect(GRANDFATHERED_BILLING_TERMS_VERSIONS).toEqual([
      ...LEGACY_BILLING_TERMS_VERSIONS, ...KES20000_BILLING_TERMS_VERSIONS,
    ]);
    // Terms-bound lookup: amount AND currency per version.
    expect(monthlyChargeForTerms(BILLING_TRIAL_TERMS_VERSION)).toEqual({ amountMinor: 15_500, currency: "USD" });
    expect(monthlyChargeForTerms(BILLING_RECOVERY_TERMS_VERSION)).toEqual({ amountMinor: 15_500, currency: "USD" });
    expect(monthlyChargeForTerms(legacyTrial)).toEqual({ amountMinor: LEGACY_MONTHLY_PRICE_MINOR, currency: "KES" });
    expect(monthlyChargeForTerms(legacyRecovery)).toEqual({ amountMinor: 750_000, currency: "KES" });
    expect(monthlyChargeForTerms(kes20000Trial)).toEqual({ amountMinor: KES20000_MONTHLY_PRICE_MINOR, currency: "KES" });
    expect(monthlyChargeForTerms(kes20000Recovery)).toEqual({ amountMinor: 2_000_000, currency: "KES" });
    // Unknown versions fail closed — never silently repriced.
    expect(() => monthlyChargeForTerms("v1")).toThrow("Unknown billing terms version");
    expect(() => monthlyChargeForTerms("")).toThrow("Unknown billing terms version");
    expect(() => monthlyChargeForTerms("kes7500-monthly-trial-v9")).toThrow("Unknown billing terms version");
  });

  it("grandfathers a pre-existing kes7500 recovery checkout and webhook at KES 7,500 while new recovery charges USD 155", async () => {
    const { repo, billing } = setupRepo();
    db!.prepare("UPDATE billing_subscriptions SET status='payment_failed' WHERE organization_id=1").run();
    const paidAt = "2026-12-10T08:00:00.000Z";

    // Pre-existing checkout attempt recorded under the old KES 7,500 recovery terms.
    billing.createCheckoutAttempt({
      organizationId: 1, provider: "paystack", reference: "legacy_rec_1", purpose: "manual_recovery",
      billingEmail: "owner@example.test", consentVersion: legacyRecovery,
      consentedAt: "2026-12-10T07:50:00.000Z", expiresAt: "2026-12-10T08:20:00.000Z",
    });
    expect(billing.listPayments(1).find((p) => p.provider_reference === "legacy_rec_1"))
      .toMatchObject({ kind: "manual_recovery", amount_minor: LEGACY_MONTHLY_PRICE_MINOR });

    // A USD 155 (or wrong-amount) settlement must NOT satisfy the grandfathered KES 7,500 intent.
    globalThis.fetch = (async () => jsonResponse({
      status: true,
      data: {
        id: 9101, reference: "legacy_rec_1", status: "success", amount: SUBSCRIPTION_PLAN.monthlyPriceMinor, currency: "USD",
        paid_at: paidAt, channel: "card",
        customer: { customer_code: "CUS_LEGACY", email: "owner@example.test" },
        authorization: { authorization_code: "AUTH_L", reusable: true, last4: "4242", brand: "Visa" },
        metadata: { billing_org_id: 1, billing_attempt: "manual_recovery", billing_terms: legacyRecovery },
      },
    })) as typeof fetch;
    await expect(verifyAndProcessCheckout(repo, "legacy_rec_1")).rejects.toMatchObject({ code: "payment_mismatch" });

    // The exact legacy 7,500 webhook + callback reconcile normally.
    globalThis.fetch = (async () => jsonResponse({
      status: true,
      data: {
        id: 9102, reference: "legacy_rec_1", status: "success", amount: LEGACY_MONTHLY_PRICE_MINOR, currency: "KES",
        paid_at: paidAt, channel: "card",
        customer: { customer_code: "CUS_LEGACY", email: "owner@example.test" },
        authorization: { authorization_code: "AUTH_L", reusable: true, last4: "4242", brand: "Visa" },
        metadata: { billing_org_id: 1, billing_attempt: "manual_recovery", billing_terms: legacyRecovery },
      },
    })) as typeof fetch;
    const raw = Buffer.from(JSON.stringify({ event: "charge.success", data: { id: 9102, reference: "legacy_rec_1" } }));
    expect((await handlePaystackWebhook(repo, raw, sign(raw))).outcome).toBe("payment_applied");
    const sub = billing.get(1)!;
    expect(sub.status).toBe("active");
    expect(sub.consent_version).toBe(legacyRecovery);
    expect(billingAccess(sub, new Date(paidAt)).decision).toBe("full_access");

    // A brand-new recovery flow after the price change issues the usd155-* terms in USD.
    db!.prepare("UPDATE billing_subscriptions SET status='payment_failed', current_period_verified=0, current_period_start=NULL, current_period_end=NULL WHERE organization_id=1").run();
    let newInit: Record<string, unknown> | null = null;
    globalThis.fetch = (async (input, init) => {
      const url = String(input);
      if (url.endsWith("/transaction/initialize")) {
        newInit = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return jsonResponse({ status: true, data: {
          authorization_url: "https://checkout.paystack.com/new_rec", access_code: "new_rec", reference: newInit.reference,
        } });
      }
      throw new Error(`unexpected ${url}`);
    }) as typeof fetch;
    await beginBillingCheckout({ repo, organizationId: 1, purpose: "manual_recovery", email: "owner@example.test", consented: true });
    expect(newInit).toMatchObject({ amount: SUBSCRIPTION_PLAN.monthlyPriceMinor, currency: "USD", metadata: { billing_terms: BILLING_RECOVERY_TERMS_VERSION } });
  });

  it("grandfathers a pre-existing kes7500 trial checkout whose provider metadata still echoes kes7500", async () => {
    const { repo, billing } = setupRepo();
    billing.createCheckoutAttempt({
      organizationId: 1, provider: "paystack", reference: "legacy_setup_1", purpose: "card_setup",
      billingEmail: "owner@example.test", consentVersion: legacyTrial,
      consentedAt: "2026-12-07T10:00:00.000Z", expiresAt: "2026-12-07T10:30:00.000Z",
    });
    globalThis.fetch = (async (url) => {
      if (String(url).endsWith("/refund")) return jsonResponse({ status: true, data: { status: "processed" } });
      return jsonResponse({
        status: true,
        data: {
          id: 9201, reference: "legacy_setup_1", status: "success", amount: 300, currency: "KES",
          paid_at: "2026-12-07T10:01:00.000Z", channel: "card",
          customer: { customer_code: "CUS_LEGACY", email: "owner@example.test" },
          authorization: { authorization_code: "AUTH_LEGACY", reusable: true, last4: "4242", brand: "Visa" },
          metadata: { billing_org_id: 1, billing_attempt: "card_setup", billing_terms: legacyTrial },
        },
      });
    }) as typeof fetch;
    expect((await verifyAndProcessCheckout(repo, "legacy_setup_1")).outcome).toBe("trial_started");
    const sub = billing.get(1)!;
    expect(sub.status).toBe("trialing");
    expect(sub.consent_version).toBe(legacyTrial);

    // Its trial conversion still charges the KES 7,500 the customer consented to.
    const conversion = billing.claimDueCharge({ organizationId: 1, reference: "legacy_conv_1", dueAt: sub.trial_ends_at! });
    expect(conversion?.claimed).toBe(true);
    expect(billing.chargeDetails("paystack", "legacy_conv_1")?.amount_minor).toBe(LEGACY_MONTHLY_PRICE_MINOR);
  });
});
