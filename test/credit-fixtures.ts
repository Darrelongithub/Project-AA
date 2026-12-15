/** Entirely synthetic. No saved secret, no external transaction or network. */
import { createHmac, randomBytes } from "node:crypto";
import { type CreditTerms, sha256 } from "../src/billing/credit-terms";
import { BillingRepository } from "../src/db/billing";
import type { Repo } from "../src/db/repo";
import { topupContext } from "../src/billing/topup-checkout";
import type { PaystackTransaction } from "../src/billing/paystack";
import { authorizedAiSystemContext } from "../src/ai/gateway";

export function testCreditEnv(organizationId: number, staffId: number, overrides: Partial<CreditTerms> = {}) {
  const runtime = JSON.stringify({
    policy: {
      enabled: true, ownerApproved: true, providerPricesVerified: true, providerBudgetCurrency: "USD", maxProviderRequestsPerDay: 100,
      maxProviderRequestsPerOrganizationPerDay: 20, maxInputBytesPerDay: 1_000_000, maxOutputTokensPerDay: 10_000,
      maxConcurrentGlobal: 10, maxConcurrentPerOrganization: 6, maxDailyProviderSpendMinor: 20,
      tasks: { classify_intent: { provider: "test-provider", model: "fixture-v1", promptVersion: "p1", pipelineVersion: "pipe1",
        customerCredits: 3, customerCreditCurrency: "KES", providerCurrency: "USD", worstCaseCostMinor: 5,
        maxInputBytes: 1000, maxOutputTokens: 50, timeoutMs: 2000 } },
    }, creditPolicy: { approved: true, currency: "KES", allocationOrder: "expiry_then_included_then_purchased" },
    // The runtime contract requires a dated approved data policy for every
    // task provider, synthetic ones included; this is not a live approval.
    providerPolicies: {
      "test-provider": {
        approved: true, purpose: "synthetic credit fixture — not a live provider approval",
        effectiveDate: "2026-01-01", termsVersion: "synthetic-fixture-v1", zeroDataRetention: true,
      },
    },
  });
  const terms: CreditTerms = {
    version: "fixture-v1", currency: "KES", ownerApproval: "synthetic-owner", legalApproval: "synthetic-legal",
    providerApproval: "synthetic-provider", agent1Contract: "fixture-only-1", agent3Acceptance: "fixture-only-3",
    approvedAt: "2026-01-01T00:00:00.000Z", runtimeSha256: sha256(runtime), automaticOverage: false,
    chargeOn: "validated_task", regeneration: "new_key", partialRefund: "cumulative_floor", consumed: "debt_hold",
    includedCredits: 0, rolloverMonths: 0, trialEligible: false, checkoutMinutes: 30, warningCredits: 5,
    monthlyMessages: 10, monthlyAttachments: 8, billingOwners: [{ organizationId, staffId }], ...overrides,
  };
  return { MODE: "mock", BILLING_ENFORCEMENT: "enforce", RESTORE_DRILL: "0", PUBLIC_APP_URL: "https://test.example.invalid",
    AI_RUNTIME_POLICY_JSON: runtime, AI_CREDIT_TERMS_JSON: JSON.stringify(terms), AI_TOPUPS_ENABLED: "1",
    PAYSTACK_SECRET_KEY: `sk_test_${randomBytes(24).toString("hex")}` };
}

export function fixtureSubscription(repo: Repo, org: number): void {
  new BillingRepository(repo.db).ensure(org);
  repo.db.prepare(`UPDATE billing_subscriptions SET status='cancel_at_period_end',billing_email='owner@example.test',
    current_period_start='2026-01-15T12:00:00.000Z',current_period_end='2099-01-15T12:00:00.000Z',current_period_verified=1,
    cancel_at_period_end=1,consent_version='prior-recurring-terms',consented_at='2026-01-15T12:00:00.000Z' WHERE organization_id=?`).run(org);
}
export function fixtureProduct(repo: Repo, organizationId: number, approvedByStaffId: number, pricingVersion = 1) {
  return topupContext(repo.db)!.service.createProductVersion({ organizationId, productKey: "fixture-pack", label: "Test pack",
    pricingVersion, credits: 10, amountMinor: 3000, currency: "KES", ownerApproved: true, approvedByStaffId,
    approvedAt: "2026-01-01T00:00:00.000Z", sourceUrl: "https://example.invalid/test-prices", expiryDays: 90 });
}
export function task(org: number, idempotencyKey: string) {
  return { context: authorizedAiSystemContext({ organizationId: org, actor: "workflow", source: "authorized_workflow", tenantResolved: true }),
    task: "classify_intent" as const, idempotencyKey, input: { subject: "CONTENT-MUST-NOT-APPEAR" },
    validateOutput: (value: unknown) => value === "ok" ? "ok" : null };
}

export class OfflinePaystack {
  calls: string[] = [];
  checkout!: { amount: number; reference: string; metadata: Record<string, number | string>; currency: string; email: string; callback_url: string };
  transaction!: PaystackTransaction;
  refunds: Record<string, unknown>[] = [];
  disputes: Record<string, unknown>[] = [];
  failAt: "init" | "verify" | null = null;
  readonly fetch: typeof fetch = async (url, init) => {
    const { origin, pathname, searchParams } = new URL(String(url));
    if (origin !== "https://api.paystack.co") throw new Error("Outside network forbidden");
    this.calls.push(`${init?.method} ${pathname}`);
    const ok = (data: unknown) => new Response(JSON.stringify({ status: true, data }));
    if (pathname === "/transaction/initialize" && init?.method === "POST") {
      const { reference, amount, currency, email, metadata } = this.checkout = JSON.parse(String(init.body));
      this.transaction = { id: 101, domain: "test", reference, amount, currency, metadata, status: "success", channel: "card",
        paid_at: new Date().toISOString(), customer: { customer_code: "test-customer", email },
        authorization: { authorization_code: "NEVER-PERSIST-THIS", reusable: true, last4: "0000" } };
      if (this.failAt === "init") throw new Error("Timeout");
      return ok({ reference, authorization_url: "https://checkout.paystack.com/test-only", access_code: "unused" });
    }
    if (this.failAt === "verify") throw new Error("Interrupted");
    if (init?.method !== "GET") throw new Error("No charges or refunds permitted");
    if (pathname.startsWith("/transaction/verify/")) return ok(this.transaction);
    if (searchParams.get("transaction") !== String(this.transaction.id)) throw new Error("Unscoped read");
    if (pathname === "/refund") return ok(this.refunds);
    if (pathname === "/dispute") return ok(this.disputes);
    throw new Error("Unknown route");
  };
  refund(id: number, amount: number, status = "processed", dispute: number | null = null) {
    return { id, amount, domain: "test", transaction: this.transaction.id, currency: "KES", status, dispute };
  }
  notice(event = "charge.success", more: Record<string, unknown> = {}) {
    const data = event.startsWith("refund.") ? { transaction_reference: this.checkout.reference, ...more }
      : event.startsWith("charge.dispute.") ? { transaction: { reference: this.checkout.reference }, ...more }
        : { reference: this.checkout.reference, id: this.transaction.id, ...more };
    const body = Buffer.from(JSON.stringify({ event, data }, null, 2));
    const signature = createHmac("sha512", process.env.PAYSTACK_SECRET_KEY!).update(body).digest("hex");
    return { body, signature };
  }
}
