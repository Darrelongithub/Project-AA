import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Server } from "node:http";
import { freshRepo } from "./helpers";
import { fixtureProduct, fixtureSubscription, OfflinePaystack, task, testCreditEnv } from "./credit-fixtures";
import { Repo } from "../src/db/repo";
import { BillingRepository } from "../src/db/billing";
import { handlePaystackWebhook } from "../src/billing/service";
import { beginTopup, topupContext } from "../src/billing/topup-checkout";
import { reconcileTopups } from "../src/billing/topup-reconciliation";
import { createAiRuntime } from "../src/ai/policy";
import { createApp } from "../src/web/server";
import { MockSender, MockVisionAdapter } from "../src/pipeline/adapters";
import { makeHeuristicWatcher } from "../src/watcher";
import { usageHealth } from "../src/ops/credit-health";
import { acceptWorkspaceAiCostDisclosure, AI_COST_DISCLOSURE_VERSION } from "../src/ai/workspace-ai";

let repo: Repo;
let org: number;
let staffId: number;
let productId: number;
let fake: OfflinePaystack;
let server: Server | undefined;
const nativeFetch = globalThis.fetch;
const intent = "a".repeat(32);
function checkout(key = intent) {
  return beginTopup(repo, { organizationId: org, staffId, productId, intent: key, termsVersion: "fixture-v1", consent: true,
    publicUrl: "https://example.invalid" });
}
const balance = () => topupContext(repo.db)!.ledger.balance(org);
const webhook = async (event?: string, more?: Record<string, unknown>) => {
  const { body, signature } = fake.notice(event, more);
  return handlePaystackWebhook(repo, body, signature);
};
const count = (table: string, where = "1") => (repo.db.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${where}`).get() as { n: number }).n;
const later = (minutes = 3) => new Date(Date.now() + minutes * 60_000);

beforeEach(() => {
  repo = freshRepo();
  org = repo.onlyOrganizationId()!;
  staffId = repo.createStaffAndReturn("owner", "Owner", "not-a-password", "admin", org).id;
  // The workspace has opted in: the billing owner accepted the current
  // extra-cost disclosure, which also enables workspace AI for checkout.
  acceptWorkspaceAiCostDisclosure(repo, org, { staffId, username: "owner" }, AI_COST_DISCLOSURE_VERSION, true);
  fixtureSubscription(repo, org);
  for (const [k, v] of Object.entries(testCreditEnv(org, staffId))) vi.stubEnv(k, v);
  productId = fixtureProduct(repo, org, staffId).id;
  fake = new OfflinePaystack();
  vi.stubGlobal("fetch", fake.fetch);
});
afterEach(() => {
  server?.close(); server = undefined;
  vi.unstubAllEnvs(); vi.unstubAllGlobals(); repo.db.close();
});

describe("Paystack one-time hosted checkout (test-double HTTP boundary only)", () => {
  it("checks active owner, CSRF, server-only price/quantity/org, read-only return, raw HMAC and tenant visibility in the app", async () => {
    const staff = repo.createStaffAndReturn("worker", "Worker", "x", "user", org);
    const admin = repo.createStaffAndReturn("admin", "Admin", "x", "admin", org);
    const tenant = repo.createOrganization({ name: "Elsewhere" }).id;
    const other = repo.createStaffAndReturn("other", "Other", "x", "admin", tenant);
    fixtureSubscription(repo, tenant);
    const ownerSession = repo.createSession(staffId);
    const headers = (token: string) => ({ cookie: `sid=${token}` });
    const app = createApp({ repo, ctx: { repo, adapters: { sender: new MockSender(), vision: new MockVisionAdapter(), watcher: makeHeuristicWatcher() } } });
    server = app.listen(0, "127.0.0.1");
    await new Promise<void>(resolve => server!.once("listening", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const post = (session = ownerSession, overrides: Record<string, string> = {}) => nativeFetch(`${base}/billing/ai-topups/checkout`, {
      method: "POST", redirect: "manual", headers: headers(session.token), body: new URLSearchParams({ _csrf: session.csrf, product_id: String(productId),
        intent, terms_version: "fixture-v1", one_time_consent: "on", ...overrides }),
    });
    const usage = async (token: string) => nativeFetch(`${base}/ai-usage`, { headers: headers(token) });
    const page = await usage(ownerSession.token);
    expect(page.headers.get("cache-control")).toContain("no-store");
    const html = await page.text();
    expect(html).toContain("One pack per checkout");
    expect(html).toContain("Test pack");
    expect((await usage(repo.createSession(staff.id).token)).status).toBe(403);
    expect(await (await usage(repo.createSession(other.id).token)).text()).not.toContain("Test pack");
    for (const actor of [staff, admin, other]) expect((await post(repo.createSession(actor.id))).status).toBe(403);
    expect((await post(ownerSession, { _csrf: "incorrect" })).status).toBe(403);
    const invalid: Record<string, string>[] = [{ one_time_consent: "off" }, { quantity: "2" }, { credits: "50" }, { amount: "1" },
      { organization_id: String(tenant) }, { product_id: String(fixtureProduct(repo, tenant, staffId).id) }, { terms_version: "stale" }];
    for (const override of invalid) {
      expect((await post(ownerSession, override)).status).toBe(400);
    }
    expect(fake.calls).toHaveLength(0);
    const redirect = await post();
    expect(redirect.status).toBe(303);
    expect(redirect.headers.get("location")).toBe("https://checkout.paystack.com/test-only");
    expect(fake.checkout).toMatchObject({ amount: 3000, currency: "KES", metadata: { billing_org_id: org, topup_order: 1, topup_price: 1 } });
    expect((await post()).headers.get("location")).toBe("/ai-usage#orders");
    await nativeFetch(`${base}/billing/ai-topups/return?reference=${fake.checkout.reference}&status=success`, { headers: headers(ownerSession.token) });
    expect(fake.calls).toHaveLength(1);
    expect(balance().available).toBe(0);
    const raw = fake.notice();
    const notify = (body: string) => nativeFetch(`${base}/billing/paystack/webhook`, { method: "POST", body,
      headers: { "Content-Type": "application/json", "x-paystack-signature": raw.signature } });
    expect((await notify(raw.body.toString() + " ")).status).toBe(401);
    expect(balance().available).toBe(0);
    expect((await notify(raw.body.toString())).status).toBe(200);
    expect((await notify(raw.body.toString())).status).toBe(200);
    expect(balance().available).toBe(10);
    expect(await (await usage(ownerSession.token)).text()).not.toContain("NEVER-PERSIST-THIS");
    expect(await (await usage(repo.createSession(other.id).token)).text()).not.toContain("Test pack");
  });

  it("serializes duplicate checkout, webhook, verification sweep, delayed failure, and keeps the canceled subscription identical", async () => {
    const billing = new BillingRepository(repo.db);
    const before = billing.get(org);
    const results = await Promise.all([checkout(), checkout()]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(count("ai_topup_consents")).toBe(1);
    expect(fake.calls).toHaveLength(1);
    await Promise.all([webhook(), webhook(), reconcileTopups(repo.db, later())]);
    expect((await webhook()).duplicate).toBe(true);
    fake.transaction.status = "failed";
    await webhook("charge.failed");
    expect(balance()).toMatchObject({ available: 10, purchasedGranted: 10 });
    expect(count("ai_credit_ledger", "entry_type='purchase'")).toBe(1);
    expect(count("ai_topup_orders", "status='paid'")).toBe(1);
    expect(count("billing_checkout_attempts")).toBe(0);
    expect(count("billing_payments")).toBe(0);
    expect(billing.get(org)).toEqual(before);
    expect(fake.calls.filter(c => c.startsWith("POST"))).toEqual(["POST /transaction/initialize"]);
    const other = repo.createOrganization({ name: "Ref reuse" }).id;
    const product = fixtureProduct(repo, other, staffId);
    expect(() => topupContext(repo.db)!.service.createOrder({ organizationId: other, productId: product.id, quantity: 1,
      provider: "paystack", providerReference: fake.checkout.reference, idempotencyKey: "reused" })).toThrow();
    expect(() => billing.createCheckoutAttempt({ organizationId: other, provider: "paystack", reference: fake.checkout.reference,
      purpose: "card_setup", consentVersion: "v1", consentedAt: new Date().toISOString(), billingEmail: "test@example.test", expiresAt: later().toISOString() })).toThrow();
    await checkout("b".repeat(32)); // same external transaction id for a second reference
    await expect(webhook()).rejects.toThrow();
    expect(balance().purchasedGranted).toBe(10);
  });

  it.each(["currency", "amount", "reference", "domain", "metadata", "customer", "channel", "order", "version", "status"])("refuses incorrect %s", async field => {
    await checkout();
    const tx = fake.transaction;
    if (field === "metadata") tx.metadata = { ...fake.checkout.metadata, billing_org_id: org + 1 };
    else if (field === "order") tx.metadata = { ...fake.checkout.metadata, topup_order: 22 };
    else if (field === "version") tx.metadata = { ...fake.checkout.metadata, topup_price: 9 };
    else if (field === "customer") tx.customer.email = "other@example.test";
    else Object.assign(tx, { [field]: field === "amount" ? 30 : "wrong" });
    await expect(webhook()).rejects.toThrow();
    expect(balance().available).toBe(0);
    expect(usageHealth(repo.db).checkoutFailures).toBe(1);
  });

  it("rejects superseded versions, guards disabled flags, failed init, uncertain verification, and missed webhooks", async () => {
    const next = fixtureProduct(repo, org, staffId, 2);
    await expect(checkout()).rejects.toThrow();
    productId = next.id;
    vi.stubEnv("AI_TOPUPS_ENABLED", "0");
    await expect(checkout()).rejects.toThrow();
    vi.stubEnv("AI_TOPUPS_ENABLED", "1");
    fake.failAt = "init";
    await expect(checkout()).rejects.toThrow();
    expect(await checkout()).toBeNull();
    fake.failAt = "verify";
    expect(await reconcileTopups(repo.db, later())).toEqual({ checked: 1, failed: 1 });
    expect(balance().available).toBe(0);
    fake.failAt = null;
    vi.stubEnv("AI_TOPUPS_ENABLED", "0");
    vi.stubEnv("AI_TOPUPS_RECONCILE_ONLY", "1");
    expect(await reconcileTopups(repo.db, later(10))).toEqual({ checked: 1, failed: 0 });
    expect(balance().available).toBe(10);
    await webhook();
    expect(balance().available).toBe(10);
  });

  it("expires pending checkouts without credit; accepts a delayed in-window proof but not a late payment", async () => {
    await checkout();
    fake.transaction.status = "pending";
    await reconcileTopups(repo.db, later(31));
    expect(count("ai_topup_checks", "error_code='checkout_expired'")).toBe(1);
    expect(balance().available).toBe(0);
    fake.transaction.status = "success";
    await webhook();
    await checkout("b".repeat(32));
    fake.transaction.id++;
    fake.transaction.paid_at = later(34).toISOString();
    await expect(webhook()).rejects.toThrow();
    expect(count("ai_topup_orders", "status='needs_review'")).toBe(1);
    expect(balance()).toMatchObject({ purchasedGranted: 10, paymentHold: true });
  });

  it("reverses partial amounts cumulatively; never re-grants on stale success; debt cannot be hidden with a grant", async () => {
    await checkout();
    await webhook();
    const runtime = createAiRuntime({ db: repo.db, providers: new Map([["test-provider", async () => ({ output: "ok" })]]) });
    await runtime.gateway.run(task(org, "used"));
    fake.refunds = [fake.refund(1, 1000)];
    await webhook("refund.processed", { amount: "1000", refund_reference: null });
    expect(balance().purchasedRemaining).toBe(4); // 10 - 3 used - floor(10/3)
    fake.refunds.push(fake.refund(2, 1000), fake.refund(3, 1000));
    fake.transaction.status = "reversed";
    await webhook("refund.processed", { id: 3, amount: "1000" });
    await webhook("refund.processed", { id: 2, amount: "1000" });
    await webhook("refund.pending", { id: 2 });
    await webhook();
    expect(count("ai_credit_ledger", "entry_type='reversal'")).toBe(3);
    expect(balance()).toMatchObject({ reversalDebt: 3, available: -3, spendingAllowed: false });
    runtime.credits.grant({ organizationId: org, credits: 100, sourceType: "included", businessKey: "next", actor: { kind: "system" }, currency: "KES" });
    expect((await runtime.gateway.run(task(org, "blocked"))).status).toBe("queued");
    expect(balance().includedRemaining).toBe(100);
    expect(balance().available).toBe(-3);
    expect(runtime.credits.balance(org, later(200 * 1440)).reversalDebt).toBe(3);
  });

  it("reconciles an open dispute, a chargeback and a linked refund exactly once", async () => {
    await checkout(); await webhook();
    const tx = fake.transaction;
    const dispute = { id: 71, status: "pending", transaction: tx, domain: "test", currency: "KES" };
    fake.disputes = [dispute];
    await webhook("charge.dispute.create", { id: 71 });
    expect(balance()).toMatchObject({ available: 0, paymentHold: true });
    fake.disputes = [{ ...dispute, status: "resolved", resolution: "merchant-accepted", refund_amount: 3000 }];
    await webhook("charge.dispute.resolve", { id: 71 });
    fake.refunds = [fake.refund(43, 3000, "processed", 71)];
    await webhook("refund.processed", { id: 43 });
    expect(count("ai_credit_ledger", "entry_type='reversal' AND memo_code='chargeback'")).toBe(1);
    expect(count("ai_topup_orders", "status='reversed'")).toBe(1);
    expect(balance()).toMatchObject({ available: 0, reversalDebt: 0, paymentHold: false });
  });

  it("never grants on a reversed transaction before the charge or on an unbound refund", async () => {
    await checkout();
    fake.transaction.status = "reversed";
    fake.refunds = [{ ...fake.refund(5, 3000), transaction: 111 }];
    await expect(webhook("refund.processed", { id: 5 })).rejects.toThrow();
    fake.refunds = [fake.refund(5, 3000)];
    await webhook("refund.processed", { id: 5 });
    fake.transaction.status = "success";
    await webhook();
    expect(balance().purchasedGranted).toBe(0);
    expect(count("ai_topup_orders", "status='refunded'")).toBe(1);
  });
});
