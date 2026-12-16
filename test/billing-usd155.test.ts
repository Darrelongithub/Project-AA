/**
 * USD 155 pricing acceptance suite (owner-approved 2026-12-16).
 *
 * ALL provider evidence here is SYNTHETIC: globalThis.fetch is stubbed and no
 * live Paystack account, dashboard, or network endpoint is ever contacted.
 * Test values are synthetic (sk_test_*, example.test emails, fake references).
 *
 * Covers the acceptance items:
 *  - new trial/card-update/recovery issue usd155-* terms at "USD 155"
 *  - stubbed checkout payload {amount 15500, currency USD} for recovery
 *  - USD tx on USD terms passes; KES tx on USD terms rejected (payment_mismatch)
 *  - grandfathered kes7500/kes20000 intents verify in KES; USD tx rejected
 *  - card verification: KES 3.00 and USD 2.00 amounts incl. refund paths
 *  - limits guard: SUBSCRIPTION_PLAN.limits pinned to the approved
 *    processing-allowance terms (2026-12-16) + allowancesStatus unchanged,
 *    AI credit/top-up KES policy unchanged
 *  - mixed-currency dashboard: KES+USD receipts labelled per currency, never
 *    summed together
 */
import { createHmac } from "node:crypto";
import express from "express";
import type { Server } from "node:http";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openDb } from "../src/db/db";
import { Repo } from "../src/db/repo";
import { BillingRepository } from "../src/db/billing";
import { configureTestOrganization } from "./helpers";
import { hashPassword } from "../src/util/password";
import { authMiddleware } from "../src/web/auth";
import { mountBillingRoutes } from "../src/web/billing-routes";
import {
  BILLING_CARD_UPDATE_TERMS_VERSION,
  BILLING_RECOVERY_TERMS_VERSION,
  BILLING_TRIAL_TERMS_VERSION,
  beginBillingCheckout,
  billingConsentText,
  handlePaystackWebhook,
  runBillingSweep,
  verifyAndProcessCheckout,
} from "../src/billing/service";
import {
  KES_CARD_VERIFICATION_MINOR,
  LEGACY_MONTHLY_PRICE_MINOR,
  PLAN_PRICE_LABEL,
  PLAN_PRICE_MONTHLY_LABEL,
  SUBSCRIPTION_PLAN,
  USD_CARD_VERIFICATION_MINOR,
  cardVerificationLabel,
} from "../src/billing/plans";
import { kes } from "../src/billing/topup-checkout";
import { encryptBillingSecret } from "../src/billing/crypto";

const previousEnv = {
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
  restore("PAYSTACK_SECRET_KEY", previousEnv.secret);
  restore("BILLING_ENCRYPTION_KEY", previousEnv.encryption);
  restore("PUBLIC_APP_URL", previousEnv.appUrl);
  restore("BILLING_ENFORCEMENT", previousEnv.enforcement);
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

type TxStub = {
  amount: number;
  currency: string;
  status?: string;
  channel?: string;
  reusable?: boolean;
  customerCode?: string;
  email?: string;
  metadata?: Record<string, unknown>;
};

/**
 * Synthetic Paystack stub: captures initialize/refund/charge payloads and
 * serves configurable verify facts per reference. Never touches the network.
 */
function paystackStub() {
  process.env.PAYSTACK_SECRET_KEY = "sk_test_usd155_synthetic";
  process.env.BILLING_ENCRYPTION_KEY = Buffer.alloc(32, 0x5d).toString("base64");
  process.env.PUBLIC_APP_URL = "https://billing.example.test";
  const initializes: Array<Record<string, unknown>> = [];
  const refunds: number[] = [];
  const charges: Array<Record<string, unknown>> = [];
  const metadataByRef = new Map<string, Record<string, unknown>>();
  const stubs = new Map<string, TxStub>();
  const ids = new Map<string, number>();
  let nextId = 77000;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/transaction/initialize")) {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      initializes.push(body);
      metadataByRef.set(String(body.reference), body.metadata as Record<string, unknown>);
      return jsonResponse({ status: true, data: {
        authorization_url: "https://checkout.paystack.com/synthetic",
        access_code: "synthetic", reference: body.reference,
      } });
    }
    if (url.includes("/transaction/verify/")) {
      const reference = decodeURIComponent(url.split("/").pop()!);
      const stub = stubs.get(reference);
      if (!stub) return jsonResponse({ status: false, message: "Transaction not found" }, 404);
      let id = ids.get(reference);
      if (id === undefined) { nextId += 1; id = nextId; ids.set(reference, id); }
      return jsonResponse({ status: true, data: {
        id,
        reference,
        status: stub.status ?? "success",
        amount: stub.amount,
        currency: stub.currency,
        paid_at: stub.status === "pending" ? null : "2026-12-16T10:00:00.000Z",
        channel: stub.channel ?? "card",
        customer: { customer_code: stub.customerCode ?? "CUS_SYN", email: stub.email ?? "owner@example.test" },
        authorization: { authorization_code: "AUTH_SYN", reusable: stub.reusable ?? true, last4: "4242", brand: "Visa" },
        metadata: stub.metadata ?? metadataByRef.get(reference) ?? null,
      } });
    }
    if (url.endsWith("/transaction/charge_authorization")) {
      charges.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      const body = charges[charges.length - 1];
      return jsonResponse({ status: true, data: { status: "success", reference: body.reference } });
    }
    if (url.endsWith("/refund")) {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      refunds.push(Number(body.amount));
      return jsonResponse({ status: true, data: { status: "processed", id: 9001 } });
    }
    throw new Error(`Unexpected synthetic Paystack URL ${url}`);
  }) as typeof fetch;
  return {
    initializes,
    refunds,
    charges,
    setTx: (reference: string, stub: TxStub) => stubs.set(reference, stub),
  };
}

function fixture() {
  db = openDb(":memory:");
  const repo = new Repo(db);
  const organization = repo.createOrganization({ name: "USD 155 tenant" });
  const billing = new BillingRepository(db);
  billing.ensure(organization.id);
  return { repo, billing, organizationId: organization.id };
}

function sign(raw: Buffer, secret = "sk_test_usd155_synthetic"): string {
  return createHmac("sha512", secret).update(raw).digest("hex");
}

async function startTrial(repo: Repo, org: number, stub: ReturnType<typeof paystackStub>): Promise<string> {
  const url = await beginBillingCheckout({ repo, organizationId: org, purpose: "card_setup", email: "owner@example.test", consented: true });
  expect(url).toBe("https://checkout.paystack.com/synthetic");
  const init = stub.initializes[stub.initializes.length - 1];
  const reference = String(init.reference);
  stub.setTx(reference, { amount: USD_CARD_VERIFICATION_MINOR, currency: "USD" });
  expect((await verifyAndProcessCheckout(repo, reference)).outcome).toBe("trial_started");
  return reference;
}

describe("USD 155 pricing acceptance (synthetic provider evidence only)", () => {
  it("new trial checkout issues usd155-monthly-trial-v1, shows USD 155 / USD 2 copy, charges USD 2, refunds USD 2, and rejects a KES verification tx", async () => {
    const { repo, billing, organizationId } = fixture();
    const stub = paystackStub();
    expect(PLAN_PRICE_LABEL).toBe("USD 155");
    expect(PLAN_PRICE_MONTHLY_LABEL).toBe("USD 155 / month");
    expect(PLAN_PRICE_LABEL).not.toContain("$");

    const consent = billingConsentText("card_setup", true);
    expect(consent).toContain("USD 155");
    expect(consent).toContain(cardVerificationLabel("USD")); // "USD 2"
    expect(consent).not.toContain("KES 3");

    const url = await beginBillingCheckout({ repo, organizationId, purpose: "card_setup", email: "owner@example.test", consented: true });
    expect(url).toBe("https://checkout.paystack.com/synthetic");
    const init = stub.initializes[0];
    expect(init).toMatchObject({
      amount: USD_CARD_VERIFICATION_MINOR, // USD 2.00, Paystack's documented USD minimum
      currency: "USD",
      metadata: { billing_attempt: "card_setup", billing_terms: BILLING_TRIAL_TERMS_VERSION },
    });
    const reference = String(init.reference);
    expect(billing.getCheckoutAttempt("paystack", reference)?.consent_version).toBe("usd155-monthly-trial-v1");

    // A KES transaction on USD terms must be rejected as payment_mismatch.
    stub.setTx(reference, { amount: KES_CARD_VERIFICATION_MINOR, currency: "KES" });
    await expect(verifyAndProcessCheckout(repo, reference)).rejects.toMatchObject({ code: "payment_mismatch" });
    expect(billing.get(organizationId)?.status).toBe("card_required");

    // The matching USD verification settles and its USD 2 refund is requested exactly once.
    stub.setTx(reference, { amount: USD_CARD_VERIFICATION_MINOR, currency: "USD" });
    expect((await verifyAndProcessCheckout(repo, reference)).outcome).toBe("trial_started");
    expect(stub.refunds).toEqual([USD_CARD_VERIFICATION_MINOR]);
    expect(billing.listPayments(organizationId)).toMatchObject([
      { kind: "card_setup", amount_minor: USD_CARD_VERIFICATION_MINOR, currency: "USD", refund_status: "processed" },
    ]);
    expect(billing.get(organizationId)).toMatchObject({ status: "trialing", consent_version: BILLING_TRIAL_TERMS_VERSION });
  });

  it("card-update checkout issues usd155-monthly-card-update-v1 at USD 2 and settles only a matching USD tx", async () => {
    const { repo, billing, organizationId } = fixture();
    const stub = paystackStub();
    await startTrial(repo, organizationId, stub);

    await beginBillingCheckout({ repo, organizationId, purpose: "card_setup", email: "owner@example.test", consented: true });
    const init = stub.initializes[stub.initializes.length - 1];
    expect(init).toMatchObject({
      amount: USD_CARD_VERIFICATION_MINOR,
      currency: "USD",
      metadata: { billing_attempt: "card_setup", billing_terms: BILLING_CARD_UPDATE_TERMS_VERSION },
    });
    const reference = String(init.reference);

    stub.setTx(reference, { amount: USD_CARD_VERIFICATION_MINOR, currency: "KES" });
    await expect(verifyAndProcessCheckout(repo, reference)).rejects.toMatchObject({ code: "payment_mismatch" });

    stub.setTx(reference, { amount: USD_CARD_VERIFICATION_MINOR, currency: "USD" });
    expect((await verifyAndProcessCheckout(repo, reference)).outcome).toBe("card_updated");
    expect(billing.get(organizationId)?.consent_version).toBe(BILLING_CARD_UPDATE_TERMS_VERSION);
    expect(stub.refunds).toEqual([USD_CARD_VERIFICATION_MINOR, USD_CARD_VERIFICATION_MINOR]);
  });

  it("new recovery checkout issues usd155-monthly-recovery-v1 as stubbed {amount 15500, currency USD}; KES tx rejected, USD tx applied", async () => {
    const { repo, billing, organizationId } = fixture();
    const stub = paystackStub();
    await startTrial(repo, organizationId, stub);
    repo.db.prepare("UPDATE billing_subscriptions SET status='payment_failed' WHERE organization_id = ?").run(organizationId);

    const consent = billingConsentText("manual_recovery", false);
    expect(consent).toContain("USD 155");

    await beginBillingCheckout({ repo, organizationId, purpose: "manual_recovery", email: "owner@example.test", consented: true });
    const init = stub.initializes[stub.initializes.length - 1];
    expect(init).toMatchObject({
      amount: 15_500,
      currency: "USD",
      metadata: { billing_attempt: "manual_recovery", billing_terms: BILLING_RECOVERY_TERMS_VERSION },
    });
    const reference = String(init.reference);
    expect(billing.listPayments(organizationId).find((p) => p.provider_reference === reference))
      .toMatchObject({ kind: "manual_recovery", amount_minor: 15_500, currency: "USD" });

    // USD 155 settled in KES must not satisfy the USD intent.
    stub.setTx(reference, { amount: 15_500, currency: "KES" });
    await expect(verifyAndProcessCheckout(repo, reference)).rejects.toMatchObject({ code: "payment_mismatch" });

    stub.setTx(reference, { amount: 15_500, currency: "USD" });
    expect((await verifyAndProcessCheckout(repo, reference)).outcome).toBe("payment_applied");
    expect(billing.listPayments(organizationId).find((p) => p.provider_reference === reference))
      .toMatchObject({ status: "paid", amount_minor: 15_500, currency: "USD" });
    expect(billing.get(organizationId)).toMatchObject({ status: "active", consent_version: BILLING_RECOVERY_TERMS_VERSION });
  });

  it("grandfathered kes20000 checkout + recurring webhook verify at KES 2,000,000; USD tx rejected on both paths", async () => {
    const { repo, billing, organizationId } = fixture();
    const stub = paystackStub();
    const kes20000Recovery = "kes20000-monthly-recovery-v1";

    // Pre-existing (pre-USD) recovery intent persisted under KES 20,000 terms.
    repo.db.prepare("UPDATE billing_subscriptions SET status='payment_failed' WHERE organization_id = ?").run(organizationId);
    billing.createCheckoutAttempt({
      organizationId, provider: "paystack", reference: "kes2k_rec_1", purpose: "manual_recovery",
      billingEmail: "owner@example.test", consentVersion: kes20000Recovery,
      consentedAt: "2026-12-15T12:00:00.000Z", expiresAt: "2026-12-15T12:30:00.000Z",
    });
    expect(billing.listPayments(organizationId).find((p) => p.provider_reference === "kes2k_rec_1"))
      .toMatchObject({ amount_minor: 2_000_000, currency: "KES" });

    // A USD 155 transaction must NOT settle the grandfathered KES intent.
    const recMetadata = { billing_org_id: organizationId, billing_attempt: "manual_recovery", billing_terms: kes20000Recovery };
    stub.setTx("kes2k_rec_1", { amount: 15_500, currency: "USD", metadata: recMetadata });
    await expect(verifyAndProcessCheckout(repo, "kes2k_rec_1")).rejects.toMatchObject({ code: "payment_mismatch" });

    // The exact consented KES 2,000,000 settles.
    stub.setTx("kes2k_rec_1", { amount: 2_000_000, currency: "KES", metadata: recMetadata });
    expect((await verifyAndProcessCheckout(repo, "kes2k_rec_1")).outcome).toBe("payment_applied");

    // Recurring webhook path: claim charges KES 2,000,000 (captured on the stub),
    // a USD verify does not apply, then the KES verify applies exactly once.
    repo.db.prepare(`UPDATE billing_subscriptions SET status='trialing', provider='paystack', consent_version='kes20000-monthly-trial-v1',
      provider_customer_ref='CUS_K2K', provider_authorization_ciphertext=?, card_auth_reusable=1,
      billing_email='owner@example.test', trial_started_at='2026-12-01T00:00:00.000Z',
      trial_ends_at='2026-12-08T00:00:00.000Z', current_period_verified=0 WHERE organization_id=?`)
      .run(encryptBillingSecret("AUTH_SYN_K2K"), organizationId);
    const claim = billing.claimDueCharge({ organizationId, reference: "kes2k_renew_1", dueAt: "2026-12-08T00:00:00.000Z" });
    expect(claim?.claimed).toBe(true);
    expect(billing.chargeDetails("paystack", "kes2k_renew_1")).toMatchObject({ amount_minor: 2_000_000, currency: "KES" });

    // Sweep #1: provider has never seen this reference (404) → issues the
    // charge exactly once, in the consented currency (KES 2,000,000).
    await runBillingSweep(repo, new Date("2026-12-08T00:00:05.000Z"));
    expect(stub.charges).toHaveLength(1);
    expect(stub.charges[0]).toMatchObject({ amount: 2_000_000, currency: "KES" });
    expect(billing.chargeDetails("paystack", "kes2k_renew_1")?.status).toBe("pending");

    // Sweep #2: a USD 155 verification of that KES charge must NOT apply.
    stub.setTx("kes2k_renew_1", { amount: 15_500, currency: "USD", customerCode: "CUS_K2K" });
    await runBillingSweep(repo, new Date("2026-12-08T00:06:00.000Z"));
    expect(billing.chargeDetails("paystack", "kes2k_renew_1")?.status).toBe("pending");
    expect(stub.charges).toHaveLength(1); // never re-charged

    // Sweep #3: the exact consented KES 2,000,000 verification applies once.
    stub.setTx("kes2k_renew_1", { amount: 2_000_000, currency: "KES", customerCode: "CUS_K2K" });
    await runBillingSweep(repo, new Date("2026-12-08T00:12:00.000Z"));
    expect(billing.chargeDetails("paystack", "kes2k_renew_1")?.status).toBe("paid");

    const raw = Buffer.from(JSON.stringify({ event: "charge.success", data: { reference: "kes2k_renew_1" } }));
    const replay = await handlePaystackWebhook(repo, raw, sign(raw));
    expect(replay).toMatchObject({ duplicate: false, outcome: "already_processed" });
  });

  it("grandfathered kes7500 intent verifies at KES 750,000 and rejects a USD transaction", async () => {
    const { repo, billing, organizationId } = fixture();
    const stub = paystackStub();
    const legacyRecovery = "kes7500-monthly-recovery-v2";
    repo.db.prepare("UPDATE billing_subscriptions SET status='payment_failed' WHERE organization_id = ?").run(organizationId);
    billing.createCheckoutAttempt({
      organizationId, provider: "paystack", reference: "kes7k_rec_1", purpose: "manual_recovery",
      billingEmail: "owner@example.test", consentVersion: legacyRecovery,
      consentedAt: "2026-12-10T07:50:00.000Z", expiresAt: "2026-12-10T08:20:00.000Z",
    });
    expect(billing.listPayments(organizationId).find((p) => p.provider_reference === "kes7k_rec_1"))
      .toMatchObject({ amount_minor: LEGACY_MONTHLY_PRICE_MINOR, currency: "KES" });

    const legacyMetadata = { billing_org_id: organizationId, billing_attempt: "manual_recovery", billing_terms: legacyRecovery };
    stub.setTx("kes7k_rec_1", { amount: LEGACY_MONTHLY_PRICE_MINOR, currency: "USD", metadata: legacyMetadata });
    await expect(verifyAndProcessCheckout(repo, "kes7k_rec_1")).rejects.toMatchObject({ code: "payment_mismatch" });

    stub.setTx("kes7k_rec_1", { amount: LEGACY_MONTHLY_PRICE_MINOR, currency: "KES", metadata: legacyMetadata });
    expect((await verifyAndProcessCheckout(repo, "kes7k_rec_1")).outcome).toBe("payment_applied");
    expect(billing.get(organizationId)?.consent_version).toBe(legacyRecovery);
  });

  it("card verification amounts: KES terms keep KES 3.00 (refund path) and USD terms use USD 2.00 (refund path)", async () => {
    // KES flow: grandfathered kes7500 card setup verifies at 300 minor KES and refunds 300.
    const kes = fixture();
    const kesStub = paystackStub();
    kes.billing.createCheckoutAttempt({
      organizationId: kes.organizationId, provider: "paystack", reference: "kes_setup_1", purpose: "card_setup",
      billingEmail: "owner@example.test", consentVersion: "kes7500-monthly-trial-v1",
      consentedAt: "2026-12-16T09:00:00.000Z", expiresAt: "2026-12-16T09:30:00.000Z",
    });
    kesStub.setTx("kes_setup_1", {
      amount: KES_CARD_VERIFICATION_MINOR, currency: "KES",
      metadata: { billing_org_id: kes.organizationId, billing_attempt: "card_setup", billing_terms: "kes7500-monthly-trial-v1" },
    });
    expect((await verifyAndProcessCheckout(kes.repo, "kes_setup_1")).outcome).toBe("trial_started");
    expect(kesStub.refunds).toEqual([KES_CARD_VERIFICATION_MINOR]);
    expect(kes.billing.listPayments(kes.organizationId)).toMatchObject([
      { kind: "card_setup", amount_minor: 300, currency: "KES", refund_status: "processed" },
    ]);
    expect(cardVerificationLabel("KES")).toBe("KES 3");
    expect(cardVerificationLabel("USD")).toBe("USD 2");
    db?.close(); db = undefined;
    globalThis.fetch = originalFetch;

    // USD flow: non-reusable card path refunds the USD 2 verification debit.
    const usd = fixture();
    const usdStub = paystackStub();
    const url = await beginBillingCheckout({
      repo: usd.repo, organizationId: usd.organizationId, purpose: "card_setup", email: "owner@example.test", consented: true,
    });
    expect(url).toContain("checkout.paystack.com");
    const init = usdStub.initializes[0];
    const reference = String(init.reference);
    expect(init).toMatchObject({ amount: USD_CARD_VERIFICATION_MINOR, currency: "USD" });
    usdStub.setTx(reference, { amount: USD_CARD_VERIFICATION_MINOR, currency: "USD", reusable: false });
    expect((await verifyAndProcessCheckout(usd.repo, reference)).outcome).toBe("card_not_reusable");
    expect(usdStub.refunds).toEqual([USD_CARD_VERIFICATION_MINOR]);
    expect(usd.billing.listPayments(usd.organizationId)).toMatchObject([
      { kind: "card_setup", amount_minor: 200, currency: "USD", refund_status: "processed" },
    ]);
    expect(usd.billing.get(usd.organizationId)).toMatchObject({ status: "card_required", trial_started_at: null });
  });

  it("limits guard: approved processing-allowance limits, allowancesStatus, and the AI top-up KES policy are unchanged", () => {
    // Limits are owned by the approved processing-allowance terms (2026-12-16),
    // not byte-identical to the pre-pricing pilot plan: monthlyCases 3000,
    // storageBytes 10 GiB (10_737_418_240), monthlyAiCalls 0 (AI calls are
    // billed via KES credit/top-ups instead). Asserted against literal values,
    // not against SUBSCRIPTION_PLAN itself, so any silent limits edit still
    // fails this test.
    expect(SUBSCRIPTION_PLAN.limits).toEqual({
      staff: 5,
      mailboxConnections: 1,
      monthlyCases: 3_000,
      storageBytes: 10_737_418_240,
      monthlyAiCalls: 0,
    });
    expect(SUBSCRIPTION_PLAN.allowancesStatus).toBe("provisional_pilot");
    expect(SUBSCRIPTION_PLAN.code).toBe("workspace_monthly");

    // AI credit/top-up flow stays KES-labelled (read-only policy files).
    expect(kes(750_000)).toBe("KES 7,500.00");
    expect(kes(3_000)).toBe("KES 30.00");
    const creditTermsSource = readFileSync(join(__dirname, "..", "src", "billing", "credit-terms.ts"), "utf8");
    const topupsSource = readFileSync(join(__dirname, "..", "src", "billing", "ai-topups.ts"), "utf8");
    expect(creditTermsSource).toContain('currency: "KES"');
    expect(topupsSource).toContain('input.currency !== "KES"');
    // The AI top-up checkout itself must still initialize in KES.
    const topupCheckoutSource = readFileSync(join(__dirname, "..", "src", "billing", "topup-checkout.ts"), "utf8");
    expect(topupCheckoutSource).toContain('currency: "KES"');
  });

  it("mixed-currency dashboard: seeded KES+USD receipts are labelled per currency and never summed together", async () => {
    process.env.BILLING_ENFORCEMENT = "off";
    db = openDb(":memory:");
    const repo = new Repo(db);
    configureTestOrganization(repo);
    repo.createStaff("admin", "Billing Admin", hashPassword("test-password-123"), "admin");
    const session = repo.createSession(1);
    const billing = new BillingRepository(repo.db);
    billing.ensure(1);
    // Seed receipts in BOTH currencies: grandfathered KES 7,500 recovery,
    // KES 3 card verification, and a USD 155 recovery.
    const insert = repo.db.prepare(`INSERT INTO billing_payments
      (organization_id, provider, provider_reference, idempotency_key, kind, amount_minor, currency, status, refund_status, paid_at)
      VALUES (?, 'paystack', ?, ?, ?, ?, ?, ?, ?, ?)`);
    insert.run(1, "mix_kes_rec", "checkout:mix_kes_rec", "manual_recovery", 750_000, "KES", "paid", null, "2026-12-10T08:00:00.000Z");
    insert.run(1, "mix_kes_setup", "checkout:mix_kes_setup", "card_setup", 300, "KES", "refunded", "processed", "2026-12-09T08:00:00.000Z");
    insert.run(1, "mix_usd_rec", "checkout:mix_usd_rec", "manual_recovery", 15_500, "USD", "paid", null, "2026-12-16T08:00:00.000Z");

    const app = express();
    app.use(express.urlencoded({ extended: false }));
    app.use(express.json());
    app.use(authMiddleware(repo));
    mountBillingRoutes(app, repo);
    server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server!.once("listening", resolve));
    const port = (server.address() as { port: number }).port;
    const html = await (await fetch(`http://127.0.0.1:${port}/billing`, { headers: { cookie: `sid=${session.token}` } })).text();

    // Each receipt shows its own currency label...
    expect(html).toContain("KES 7,500");
    expect(html).toContain("USD 155");
    expect(html).toContain("KES 3 refund");
    expect(html).toContain("USD 155 / month");
    // ...and no figure ever nets or sums across currencies.
    const crossCurrencySums = ["765,500", "765500", "750155", "750,155", "15,655", "15655"];
    for (const summed of crossCurrencySums) expect(html).not.toContain(summed);

    // Static guard: no dashboard query SUMs billing_payments across currencies.
    const webDir = join(__dirname, "..", "src", "web");
    for (const file of readdirSync(webDir).filter((name) => name.endsWith(".ts"))) {
      const source = readFileSync(join(webDir, file), "utf8");
      const sumsPayments = /SUM\([^)]*\)/.test(source) && source.includes("billing_payments");
      expect(sumsPayments, `${file} must not SUM over billing_payments`).toBe(false);
    }
    // The AI top-up query on the platform dashboard stays explicitly KES-filtered.
    const platformUsage = readFileSync(join(webDir, "platform-usage.ts"), "utf8");
    expect(platformUsage).toContain("currency='KES'");
    expect(platformUsage).toContain("PLAN_PRICE_MONTHLY_LABEL");
  });
});
