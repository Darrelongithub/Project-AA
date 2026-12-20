import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { openDb } from "../src/db/db";
import { Repo } from "../src/db/repo";
import { BillingRepository } from "../src/db/billing";
import { billingAccess, isPreTrialBrowsing } from "../src/billing/policy";
import { discountedMonthlyAmountMinor, monthlyChargeWithDiscount, USD155_TAX_DISCLOSURE_TEXT } from "../src/billing/plans";
import { authMiddleware } from "../src/web/auth";
import { mountBillingRoutes } from "../src/web/billing-routes";
import { createApp } from "../src/web/server";
import { freshRepo, configureTestOrganization, webLogin } from "./helpers";
import { hashPassword } from "../src/util/password";
import { MockSender, MockVisionAdapter, type PipelineContext } from "../src/pipeline/adapters";
import { makeHeuristicWatcher } from "../src/watcher";
import type { BillingSubscription } from "../src/billing/types";

/**
 * Two owner-requested behaviours:
 * 1. Pre-trial browsing — a workspace that has never started its free trial
 *    can look around read-only (the trial clock starts only at card
 *    verification); writes stay billing-gated under enforcement.
 * 2. Operator discounts — a platform admin can reduce a workspace's USD
 *    plan price by a whole percent; the agreed amount is snapshotted at
 *    consent and charged/verified exactly, and the platform console shows
 *    per-workspace charge + month-to-date processed usage.
 */

const NOW = new Date("2026-12-19T12:00:00.000Z");

function subscription(patch: Partial<BillingSubscription> = {}): BillingSubscription {
  return {
    id: 1, organization_id: 1, status: "card_required", provider: null,
    provider_customer_ref: null, provider_subscription_ref: null, billing_email: null,
    card_brand: null, card_last4: null, card_verified_at: null,
    provider_authorization_ciphertext: null, card_auth_reusable: false,
    trial_started_at: null, trial_ends_at: null, current_period_start: null,
    current_period_end: null, current_period_verified: false, cancel_at_period_end: false,
    cancelled_at: null, consent_version: null, consented_at: null,
    monthly_amount_minor: null, monthly_currency: null,
    last_payment_status: null, last_payment_reference: null, last_failure_code: null,
    entitlement_revoked_at: null, created_at: "2026-12-01T00:00:00.000Z",
    updated_at: "2026-12-01T00:00:00.000Z", ...patch,
  };
}

describe("pre-trial browsing policy", () => {
  it("allows browsing only before a trial has ever started", () => {
    const fresh = subscription();
    expect(isPreTrialBrowsing(billingAccess(fresh, NOW), fresh)).toBe(true);

    const noRow = subscription({ status: "card_required" });
    expect(isPreTrialBrowsing({ decision: "billing_only", reason: "no_subscription" }, null)).toBe(true);
    void noRow;

    const startedTrial = subscription({
      status: "trialing", trial_started_at: "2026-12-01T00:00:00.000Z", trial_ends_at: "2026-12-08T00:00:00.000Z",
    });
    expect(isPreTrialBrowsing(billingAccess(startedTrial, NOW), startedTrial)).toBe(false);

    const failed = subscription({ status: "payment_failed", trial_started_at: "2026-11-01T00:00:00.000Z" });
    expect(isPreTrialBrowsing(billingAccess(failed, NOW), failed)).toBe(false);

    const active = subscription({
      status: "active", current_period_verified: true,
      current_period_start: "2026-12-01T00:00:00.000Z", current_period_end: "2027-01-01T00:00:00.000Z",
    });
    expect(isPreTrialBrowsing(billingAccess(active, NOW), active)).toBe(false);
  });
});

describe("operator discount pricing helpers", () => {
  it("discounts only the current USD terms, clamped to 90%", () => {
    expect(discountedMonthlyAmountMinor(15_500, 20)).toBe(12_400);
    expect(discountedMonthlyAmountMinor(15_500, null)).toBe(15_500);
    expect(discountedMonthlyAmountMinor(15_500, 0)).toBe(15_500);
    expect(discountedMonthlyAmountMinor(15_500, 95)).toBe(1_550);
    expect(monthlyChargeWithDiscount("usd155-monthly-trial-v1", 25)).toEqual({ amountMinor: 11_625, currency: "USD" });
    // Grandfathered KES consent is never repriced by an operator discount.
    expect(monthlyChargeWithDiscount("kes7500-monthly-trial-v1", 50)).toEqual({ amountMinor: 750_000, currency: "KES" });
    expect(monthlyChargeWithDiscount("kes20000-monthly-trial-v1", 50)).toEqual({ amountMinor: 2_000_000, currency: "KES" });
  });
});

// ── Billing-routes harness (enforcement on) ──────────────────────────────────

let server: Server | undefined;
let db: ReturnType<typeof openDb> | undefined;
const oldEnforcement = process.env.BILLING_ENFORCEMENT;
afterEach(() => {
  server?.close(); server = undefined;
  db?.close(); db = undefined;
  if (oldEnforcement === undefined) delete process.env.BILLING_ENFORCEMENT;
  else process.env.BILLING_ENFORCEMENT = oldEnforcement;
});

async function bootBilling(mode: "off" | "observe" | "enforce") {
  process.env.BILLING_ENFORCEMENT = mode;
  db = openDb(":memory:");
  const repo = new Repo(db);
  configureTestOrganization(repo);
  repo.createStaff("admin", "Billing Admin", hashPassword("test-password-123"), "admin");
  repo.createStaff("staff", "Workspace Staff", hashPassword("staff-password-123"), "user");
  const session = repo.createSession(1);
  const staffSession = repo.createSession(repo.getStaffByUsername("staff")!.id);
  const app = express();
  app.use(express.urlencoded({ extended: false }));
  app.use(express.json());
  app.use(authMiddleware(repo));
  mountBillingRoutes(app, repo);
  app.get("/product", (_req, res) => res.send("product data"));
  app.post("/product", (_req, res) => res.send("product mutation"));
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server!.once("listening", resolve));
  const port = (server.address() as AddressInfo).port;
  return { repo, cookie: `sid=${session.token}`, csrf: session.csrf, staffCookie: `sid=${staffSession.token}`, base: `http://127.0.0.1:${port}` };
}

describe("pre-trial browsing under enforcement", () => {
  it("locks expired/failed states even for reads, but not first-time browsing", async () => {
    const { base, cookie, repo } = await bootBilling("enforce");
    const billing = new BillingRepository(repo.db);
    billing.ensure(1);

    // Fresh card_required: browse GET, write locked.
    expect((await fetch(`${base}/product`, { headers: { cookie } })).status).toBe(200);
    expect((await fetch(`${base}/product`, { method: "POST", headers: { cookie }, redirect: "manual" })).status).toBe(303);

    // Trial started and expired unpaid: reads lock again.
    repo.db.prepare(`UPDATE billing_subscriptions SET status='trialing',
      trial_started_at='2026-11-01T00:00:00.000Z', trial_ends_at='2026-11-08T00:00:00.000Z'
      WHERE organization_id=1`).run();
    const expiredGet = await fetch(`${base}/product`, { headers: { cookie }, redirect: "manual" });
    expect(expiredGet.status).toBe(303);
    expect(expiredGet.headers.get("location")).toBe("/billing");

    // Payment failed: reads lock too (browsing is pre-trial only).
    repo.db.prepare(`UPDATE billing_subscriptions SET status='payment_failed' WHERE organization_id=1`).run();
    expect((await fetch(`${base}/product`, { headers: { cookie }, redirect: "manual" })).status).toBe(303);
  });

  it("offers the explicit choice on the billing page before any trial starts", async () => {
    const { base, cookie } = await bootBilling("enforce");
    const html = await (await fetch(`${base}/billing`, { headers: { cookie } })).text();
    expect(html).toContain("You're browsing — no trial has started");
    expect(html).toContain("Continue browsing the workspace");
    expect(html).toContain("does not start until you verify a card");
    expect(html).toContain("Add card and start 7-day trial");
  });
});

describe("operator discounts in the billing repository", () => {
  it("snapshots the discounted USD amount and leaves KES consent untouched", async () => {
    const { repo } = await bootBilling("off");
    const billing = new BillingRepository(repo.db);
    const org2 = repo.createOrganization({ name: "Legacy Org", refPrefix: "LEG" }).id;
    billing.ensure(1);
    billing.ensure(org2);
    repo.db.prepare(`UPDATE billing_subscriptions SET consent_version='usd155-monthly-trial-v1' WHERE organization_id=1`).run();
    repo.db.prepare(`UPDATE billing_subscriptions SET consent_version='kes7500-monthly-trial-v1' WHERE organization_id=?`).run(org2);

    expect(billing.setOrganizationDiscountPercent(1, 25)).toBe(true);
    expect(billing.getOrganizationDiscountPercent(1)).toBe(25);
    let sub = billing.get(1)!;
    expect(sub.monthly_amount_minor).toBe(11_625);
    expect(sub.monthly_currency).toBe("USD");

    expect(billing.setOrganizationDiscountPercent(org2, 50)).toBe(true);
    sub = billing.get(org2)!;
    expect(sub.monthly_amount_minor).toBeNull();
    expect(sub.monthly_currency).toBeNull();

    expect(billing.setOrganizationDiscountPercent(1, null)).toBe(true);
    expect(billing.getOrganizationDiscountPercent(1)).toBeNull();
    expect(billing.get(1)!.monthly_amount_minor).toBeNull();

    expect(billing.setOrganizationDiscountPercent(9999, 10)).toBe(false);
    expect(() => billing.setOrganizationDiscountPercent(1, 95)).toThrow(/1 and 90/);
  });

  it("charges the discounted snapshot on trial conversion, KES at its consented amount", async () => {
    const { repo } = await bootBilling("off");
    const billing = new BillingRepository(repo.db);
    const org2 = repo.createOrganization({ name: "Legacy Org", refPrefix: "LEG" }).id;
    const trialEndsAt = new Date(Date.now() + 86_400_000).toISOString();
    const armTrial = (orgId: number, consent: string) => {
      billing.ensure(orgId);
      repo.db.prepare(`UPDATE billing_subscriptions SET status='trialing', consent_version=?,
        trial_started_at=?, trial_ends_at=?, provider='paystack', provider_customer_ref='cus_test',
        provider_authorization_ciphertext='enc-test', card_auth_reusable=1, billing_email='a@example.test'
        WHERE organization_id=?`).run(consent, new Date(Date.now() - 86_400_000).toISOString(), trialEndsAt, orgId);
    };
    armTrial(1, "usd155-monthly-trial-v1");
    armTrial(org2, "kes7500-monthly-trial-v1");
    billing.setOrganizationDiscountPercent(1, 20);
    billing.setOrganizationDiscountPercent(org2, 50);

    const due = new Date(Date.parse(trialEndsAt) + 60_000).toISOString();
    expect(billing.claimDueCharge({ organizationId: 1, reference: "renewal-usd-1", dueAt: due })?.claimed).toBe(true);
    expect(billing.claimDueCharge({ organizationId: org2, reference: "renewal-kes-1", dueAt: due })?.claimed).toBe(true);

    const amounts = repo.db.prepare(`SELECT organization_id, provider_reference, amount_minor, currency
      FROM billing_payments WHERE kind='trial_conversion' ORDER BY organization_id`).all() as Array<
      { organization_id: number; provider_reference: string; amount_minor: number; currency: string }>;
    expect(amounts).toEqual([
      { organization_id: 1, provider_reference: "renewal-usd-1", amount_minor: 12_400, currency: "USD" },
      { organization_id: org2, provider_reference: "renewal-kes-1", amount_minor: 750_000, currency: "KES" },
    ]);
  });

  it("shows the discounted price and consent amount on the billing page", async () => {
    const { base, cookie, repo } = await bootBilling("enforce");
    const billing = new BillingRepository(repo.db);
    billing.ensure(1);
    billing.setOrganizationDiscountPercent(1, 20);

    const html = await (await fetch(`${base}/billing`, { headers: { cookie } })).text();
    expect(html).toContain("<b>USD 124 / month</b>");
    expect(html).toContain("Operator discount applied — list price USD 155 / month");
    expect(html).toContain("authorize USD 124 monthly charges");
    expect(html).not.toContain(USD155_TAX_DISCLOSURE_TEXT);
  });
});

// ── Full-app harness: navigation crawl + platform discount route ─────────────

describe("dashboard navigation while browsing (full app)", () => {
  it("lets pre-trial admin and officer browse every nav destination, writes locked", async () => {
    process.env.BILLING_ENFORCEMENT = "enforce";
    const repo = freshRepo({ name: "Browse Org", refPrefix: "BRW" });
    repo.createStaff("browse-admin", "Browse Admin", hashPassword("browse-admin-pass"), "admin", false, 1);
    repo.createStaff("browse-officer", "Browse Officer", hashPassword("browse-officer-pass"), "user", false, 1);
    const ctx: PipelineContext = { repo, adapters: { vision: new MockVisionAdapter(), watcher: makeHeuristicWatcher(), sender: new MockSender() } };
    const appServer: Server = createApp({ repo, ctx }).listen(0, "127.0.0.1");
    server = appServer;
    await new Promise<void>((resolve) => appServer.once("listening", resolve));
    const base = `http://127.0.0.1:${(appServer.address() as AddressInfo).port}`;

    const admin = await webLogin(base, "browse-admin", "browse-admin-pass");
    const officer = await webLogin(base, "browse-officer", "browse-officer-pass");
    expect([admin.status, officer.status]).toEqual([302, 302]);

    // Every sidebar destination must be reachable read-only before trial start
    // (this is the "dashboard looks unusable / can't navigate" report).
    for (const path of ["/", "/cases", "/applicants", "/mail", "/compose", "/account"]) {
      const res = await fetch(`${base}${path}`, { headers: { cookie: officer.cookie }, redirect: "manual" });
      expect(res.status, path).toBe(200);
    }
    for (const path of ["/", "/cases", "/applicants", "/mail", "/compose", "/billing", "/ai-usage", "/onboarding", "/staff", "/config", "/templates", "/admin/security", "/settings", "/account"]) {
      const res = await fetch(`${base}${path}`, { headers: { cookie: admin.cookie }, redirect: "manual" });
      expect(res.status, path).toBe(200);
    }

    // A state-changing request is still refused pre-trial (redirect to Billing).
    const write = await fetch(`${base}/settings`, {
      method: "POST",
      headers: { cookie: admin.cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ _csrf: admin.csrf }),
      redirect: "manual",
    });
    expect(write.status).toBe(303);
    expect(write.headers.get("location")).toBe("/billing");
  });
});

describe("platform operator discount + usage (full app)", () => {
  it("sets, shows, and clears a workspace discount; usage is visible per workspace", async () => {
    process.env.BILLING_ENFORCEMENT = "off";
    const repo = freshRepo({ name: "Platform Org", refPrefix: "PLT" });
    const org2 = repo.createOrganization({ name: "Discount Org", refPrefix: "DSC" }).id;
    repo.createStaff("platform-op", "Platform Op", hashPassword("platform-op-pass"), "admin", false, 1);
    repo.setPlatformAdmin(repo.getStaffByUsername("platform-op")!.id, true);
    repo.createStaff("plain-admin", "Plain Admin", hashPassword("plain-admin-pass"), "admin", false, 1);
    const billing = new BillingRepository(repo.db);
    billing.ensure(org2);
    repo.db.prepare(`UPDATE billing_subscriptions SET consent_version='usd155-monthly-trial-v1', status='active',
      current_period_verified=1, current_period_start='2026-12-01T00:00:00.000Z', current_period_end='2027-01-01T00:00:00.000Z'
      WHERE organization_id=?`).run(org2);
    for (let i = 0; i < 3; i++) {
      repo.db.prepare("INSERT INTO processed_emails (organization_id, email_id, thread_id) VALUES (?, ?, ?)")
        .run(org2, `seed-${i}`, `thread-${i}`);
    }

    const ctx: PipelineContext = { repo, adapters: { vision: new MockVisionAdapter(), watcher: makeHeuristicWatcher(), sender: new MockSender() } };
    const appServer: Server = createApp({ repo, ctx }).listen(0, "127.0.0.1");
    server = appServer;
    await new Promise<void>((resolve) => appServer.once("listening", resolve));
    const base = `http://127.0.0.1:${(appServer.address() as AddressInfo).port}`;
    const op = await webLogin(base, "platform-op", "platform-op-pass");
    const plain = await webLogin(base, "plain-admin", "plain-admin-pass");
    expect([op.status, plain.status]).toEqual([302, 302]);

    const postDiscount = (session: { cookie: string; csrf: string }, percent: string) => fetch(`${base}/platform/organizations/discount`, {
      method: "POST",
      headers: { cookie: session.cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ _csrf: session.csrf, organization_id: String(org2), discount_percent: percent }),
      redirect: "manual",
    });

    // A non-platform admin cannot set discounts.
    expect((await postDiscount(plain, "25")).status).toBe(403);
    expect(billing.getOrganizationDiscountPercent(org2)).toBeNull();

    // Out-of-range percent is refused.
    expect((await postDiscount(op, "95")).status).toBe(400);

    const set = await postDiscount(op, "25");
    expect(set.status).toBe(302);
    expect(set.headers.get("location")).toContain("/platform?msg=");
    expect(billing.getOrganizationDiscountPercent(org2)).toBe(25);
    expect(billing.get(org2)!.monthly_amount_minor).toBe(11_625);

    const page = await (await fetch(`${base}/platform`, { headers: { cookie: op.cookie } })).text();
    expect(page).toContain("−25% operator discount");
    expect(page).toContain("USD 116.25 / month");
    expect(page).toContain("Processed this month: 3 / 3000");
    expect(page).toContain('action="/platform/organizations/discount"');

    const cleared = await postDiscount(op, "");
    expect(cleared.status).toBe(302);
    expect(billing.getOrganizationDiscountPercent(org2)).toBeNull();
    expect(billing.get(org2)!.monthly_amount_minor).toBeNull();
  });
});
