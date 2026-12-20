import { describe, expect, it } from "vitest";
import { billingAccess } from "../src/billing/policy";
import type { BillingSubscription } from "../src/billing/types";

const now = new Date("2026-12-06T12:00:00.000Z");

function subscription(patch: Partial<BillingSubscription> = {}): BillingSubscription {
  return {
    id: 1,
    organization_id: 10,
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

describe("billing access policy", () => {
  it("preserves existing local installations when enforcement is disabled", () => {
    expect(billingAccess(null, now, false)).toMatchObject({ decision: "full_access", reason: "billing_disabled" });
  });

  it("requires a card-backed trial and grants access only before the exact seven-day end", () => {
    const trial = subscription({
      status: "trialing",
      trial_started_at: "2026-12-01T12:00:00.000Z",
      trial_ends_at: "2026-12-08T12:00:00.000Z",
    });
    expect(billingAccess(trial, now).decision).toBe("full_access");
    expect(billingAccess(trial, new Date("2026-12-08T11:59:59.999Z")).decision).toBe("full_access");
    expect(billingAccess(trial, new Date("2026-12-08T12:00:00.000Z"))).toMatchObject({ decision: "billing_only", reason: "trial_expired_unpaid" });
    expect(billingAccess(trial, new Date("2026-12-01T11:59:59.999Z")).decision).toBe("billing_only");
  });

  it("blocks at trial end if the first charge is pending or failed", () => {
    const expired = {
      trial_started_at: "2026-11-29T12:00:00.000Z",
      trial_ends_at: "2026-12-06T12:00:00.000Z",
    };
    expect(billingAccess(subscription({ ...expired, status: "payment_pending" }), now).decision).toBe("billing_only");
    expect(billingAccess(subscription({ ...expired, status: "payment_failed", last_payment_status: "failed" }), now).decision).toBe("billing_only");
  });

  it("keeps a verified paid period usable through its exact end, even if the next renewal failed", () => {
    const failedRenewal = subscription({
      status: "payment_failed",
      last_payment_status: "failed",
      current_period_verified: true,
      current_period_start: "2026-11-15T00:00:00.000Z",
      current_period_end: "2026-12-15T00:00:00.000Z",
    });
    expect(billingAccess(failedRenewal, now)).toMatchObject({ decision: "full_access", reason: "paid_period_active" });
    expect(billingAccess(failedRenewal, new Date("2026-12-15T00:00:00.000Z"))).toMatchObject({ decision: "billing_only", reason: "payment_failed" });
  });

  it("does not grant a future period before its start or extend access beyond its end", () => {
    const future = subscription({
      status: "active",
      last_payment_status: "paid",
      current_period_verified: true,
      current_period_start: "2026-12-07T00:00:00.000Z",
      current_period_end: "2027-01-07T00:00:00.000Z",
    });
    expect(billingAccess(future, now).decision).toBe("billing_only");
    expect(billingAccess(future, new Date("2027-01-07T00:00:00.000Z")).decision).toBe("billing_only");
  });

  it("does not treat an unverified or reversed payment as entitlement", () => {
    const unverified = subscription({
      status: "active",
      last_payment_status: "paid",
      current_period_start: "2026-11-15T00:00:00.000Z",
      current_period_end: "2026-12-15T00:00:00.000Z",
    });
    const reversed = subscription({
      status: "active",
      last_payment_status: "reversed",
      current_period_verified: false,
      current_period_start: "2026-11-15T00:00:00.000Z",
      current_period_end: "2026-12-15T00:00:00.000Z",
      entitlement_revoked_at: "2026-12-05T00:00:00.000Z",
    });
    expect(billingAccess(unverified, now).decision).toBe("billing_only");
    expect(billingAccess(reversed, now)).toMatchObject({ decision: "billing_only", reason: "entitlement_revoked" });
  });

  it("cancellation stops renewal but preserves the already-paid period", () => {
    const canceled = subscription({
      status: "cancel_at_period_end",
      cancel_at_period_end: true,
      current_period_verified: true,
      current_period_start: "2026-11-15T00:00:00.000Z",
      current_period_end: "2026-12-15T00:00:00.000Z",
    });
    expect(billingAccess(canceled, now).decision).toBe("full_access");
    expect(billingAccess(canceled, new Date("2026-12-15T00:00:00.000Z")).decision).toBe("billing_only");
  });

  it("fails closed on malformed dates and missing subscription records", () => {
    expect(billingAccess(null, now).decision).toBe("billing_only");
    expect(billingAccess(subscription({
      status: "trialing",
      trial_started_at: "not-a-date",
      trial_ends_at: "not-a-date",
    }), now).decision).toBe("billing_only");
  });

  it("holds the entitlement invariant under 10,000 randomized period/status combinations", () => {
    let seed = 0x5eed;
    const random = (): number => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0x1_0000_0000;
    };
    const nowMs = now.getTime();
    for (let i = 0; i < 10_000; i += 1) {
      const start = nowMs + Math.floor((random() - 0.5) * 20 * 86_400_000);
      const end = start + Math.floor(random() * 20 * 86_400_000);
      const verified = random() >= 0.5;
      const status = (random() < 0.5 ? "active" : "payment_failed") as BillingSubscription["status"];
      const row = subscription({
        status,
        current_period_verified: verified,
        current_period_start: new Date(start).toISOString(),
        current_period_end: new Date(end).toISOString(),
        last_payment_status: status === "active" ? "paid" : "failed",
      });
      const expected = verified && start <= nowMs && nowMs < end;
      expect(billingAccess(row, now).decision === "full_access").toBe(expected);
    }
  });
});
