import express from "express";
import type { Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { openDb } from "../src/db/db";
import { Repo } from "../src/db/repo";
import { BillingRepository } from "../src/db/billing";
import { configureTestOrganization } from "./helpers";
import { hashPassword } from "../src/util/password";
import { authMiddleware } from "../src/web/auth";
import { mountBillingRoutes } from "../src/web/billing-routes";
import { BILLING_TRIAL_TERMS_VERSION, KES20000_BILLING_TERMS_VERSIONS, LEGACY_BILLING_TERMS_VERSIONS, PLAN_PRICE_LABEL, PLAN_PRICE_MONTHLY_LABEL, SUBSCRIPTION_PLAN, USD155_TAX_DISCLOSURE_TEXT } from "../src/billing/plans";

let server: Server | undefined;
let db: ReturnType<typeof openDb> | undefined;
const oldEnforcement = process.env.BILLING_ENFORCEMENT;
afterEach(() => {
  server?.close(); server = undefined;
  db?.close(); db = undefined;
  if (oldEnforcement === undefined) delete process.env.BILLING_ENFORCEMENT;
  else process.env.BILLING_ENFORCEMENT = oldEnforcement;
});

async function boot(mode: "off" | "observe" | "enforce") {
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
  const port = (server.address() as { port: number }).port;
  return { repo, cookie: `sid=${session.token}`, csrf: session.csrf, staffCookie: `sid=${staffSession.token}`, base: `http://127.0.0.1:${port}` };
}

describe("billing recovery and access routes", () => {
  it("keeps recovery available while pre-trial browsing stays read-only", async () => {
    const { base, cookie } = await boot("enforce");
    // Pre-trial (card_required, never started): GETs browse the workspace —
    // the trial clock has not started and nothing is charged.
    const browsing = await fetch(`${base}/product`, { headers: { cookie }, redirect: "manual" });
    expect(browsing.status).toBe(200);
    // State changes stay locked to billing until the trial actually starts.
    const locked = await fetch(`${base}/product`, { method: "POST", headers: { cookie }, redirect: "manual" });
    expect(locked.status).toBe(303);
    expect(locked.headers.get("location")).toBe("/billing");
    const recovery = await fetch(`${base}/billing`, { headers: { cookie } });
    expect(recovery.status).toBe(200);
    const html = await recovery.text();
    // Current plan copy is explicit USD: "USD 155 / month". The D4 sentence
    // uses the approved "US$155" form; no standalone dollar price is rendered.
    expect(html).toContain("USD 155 / month");
    expect(html).toContain(PLAN_PRICE_MONTHLY_LABEL);
    expect(html).toContain(USD155_TAX_DISCLOSURE_TEXT);
    expect(html).toContain("authorize USD 155 monthly charges");
    expect(PLAN_PRICE_LABEL).toBe("USD 155");
    expect(SUBSCRIPTION_PLAN.monthlyPriceMinor).toBe(15_500);
    expect(SUBSCRIPTION_PLAN.currency).toBe("USD");
    expect(html).not.toMatch(/(?<!US)\$155/);
    expect(html).not.toContain("KES 7,500");
    expect(html).not.toContain("KES 20,000 / month");
    expect(html).toContain("card required");
    expect(html).toContain("class=\"workspace preferences\"");
    expect(html).toContain("href=\"/billing\"");
  });

  it("shows the D4 disclosure for USD terms and keeps grandfathered plan and next-charge copy in KES", async () => {
    const { base, cookie, repo } = await boot("off");
    const billing = new BillingRepository(repo.db);
    billing.ensure(1);
    const periodStart = new Date(Date.now() - 86_400_000).toISOString();
    const periodEnd = new Date(Date.now() + 30 * 86_400_000).toISOString();
    const setTerms = (version: string) => repo.db.prepare(`UPDATE billing_subscriptions
      SET status='active', consent_version=?, current_period_verified=1,
          current_period_start=?, current_period_end=?, card_auth_reusable=1,
          card_brand='Visa', card_last4='4242'
      WHERE organization_id=1`).run(version, periodStart, periodEnd);
    const page = async () => (await fetch(`${base}/billing`, { headers: { cookie } })).text();

    setTerms(BILLING_TRIAL_TERMS_VERSION);
    const usdHtml = await page();
    expect(usdHtml).toContain(USD155_TAX_DISCLOSURE_TEXT);
    expect(usdHtml).toContain("<b>USD 155 / month</b>");
    expect(usdHtml).toContain("Next USD 155 charge is due");

    const legacyContexts = [
      ...LEGACY_BILLING_TERMS_VERSIONS.map((version) => ({ version, price: "KES 7,500" })),
      ...KES20000_BILLING_TERMS_VERSIONS.map((version) => ({ version, price: "KES 20,000" })),
    ];
    for (const { version, price } of legacyContexts) {
      setTerms(version);
      const legacyHtml = await page();
      expect(legacyHtml).not.toContain(USD155_TAX_DISCLOSURE_TEXT);
      expect(legacyHtml).toContain(`<b>${price} / month</b>`);
      expect(legacyHtml).toContain(`Next ${price} charge is due`);
      expect(legacyHtml).not.toContain("USD 155 / month");
      expect(legacyHtml).not.toContain("Next USD 155 charge is due");
    }
    // The optional card-update checkbox describes a new USD checkout; the
    // persisted legacy plan and its scheduled next charge remain KES-labelled.
  });

  it("keeps billing details and navigation private to administrators", async () => {
    const { base, staffCookie, repo } = await boot("off");
    const billing = new BillingRepository(repo.db);
    billing.ensure(1);
    repo.db.prepare("UPDATE billing_subscriptions SET billing_email = ? WHERE organization_id = 1")
      .run("secret-billing@example.test");

    const page = await fetch(`${base}/billing`, { headers: { cookie: staffCookie } });
    expect(page.status).toBe(403);
    const html = await page.text();
    expect(html).toContain("Ask your workspace administrator");
    expect(html).not.toContain("secret-billing@example.test");
    expect(html).not.toContain("KES 7,500");
    expect(html).not.toContain("KES 20,000");
    expect(html).not.toContain("USD 155");
    expect(html).not.toContain(PLAN_PRICE_LABEL);
    expect(html).not.toContain("href=\"/billing\"");

    const operations = await fetch(`${base}/admin/billing`, { headers: { cookie: staffCookie } });
    expect(operations.status).toBe(403);
  });

  it("does not expose billing reasons in enforcement responses to regular staff", async () => {
    const { base, staffCookie } = await boot("enforce");
    // Pre-trial regular staff browse read-only (no billing reason disclosed);
    // only the write is refused, with the same generic message as before.
    const browsing = await fetch(`${base}/product`, {
      headers: { cookie: staffCookie, accept: "application/json" },
    });
    expect(browsing.status).toBe(200);
    const blocked = await fetch(`${base}/product`, {
      method: "POST",
      headers: { cookie: staffCookie, accept: "application/json" },
    });
    expect(blocked.status).toBe(403);
    const body = await blocked.json();
    expect(body).toEqual({
      error: "workspace_access_limited",
      message: "Workspace access is limited. Contact your administrator.",
    });
    expect(JSON.stringify(body)).not.toMatch(/payment|billing|trial|card|amount/i);
  });

  it("allows verified active trial access and preserves explicit observe/off rollout modes", async () => {
    const active = await boot("enforce");
    active.repo.db.prepare("UPDATE billing_subscriptions SET status='trialing', trial_started_at=?, trial_ends_at=? WHERE organization_id=1")
      .run("2026-12-01T00:00:00.000Z", "2099-01-01T00:00:00.000Z");
    expect((await fetch(`${active.base}/product`, { headers: { cookie: active.cookie } })).status).toBe(200);
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
    db!.close(); db = undefined;

    const observe = await boot("observe");
    expect((await fetch(`${observe.base}/product`, { headers: { cookie: observe.cookie } })).status).toBe(200);
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
    db!.close(); db = undefined;

    const off = await boot("off");
    expect((await fetch(`${off.base}/product`, { headers: { cookie: off.cookie } })).status).toBe(200);
  });

  it("renders tenant billing in the workspace shell without exposing another tenant's billing records", async () => {
    const { base, cookie, repo } = await boot("off");
    const other = repo.createOrganization({ name: "Private Other Tenant" });
    new BillingRepository(repo.db).ensure(other.id);
    repo.db.prepare("UPDATE billing_subscriptions SET billing_email = ? WHERE organization_id = ?")
      .run("private-other@example.test", other.id);

    const response = await fetch(`${base}/admin/billing`, { headers: { cookie } });
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("class=\"workspace preferences\"");
    expect(html).toContain("Billing operations");
    expect(html).not.toContain("private-other@example.test");
    const planResponse = await fetch(`${base}/billing`, { headers: { cookie } });
    expect(planResponse.status).toBe(200);
    expect(await planResponse.text()).toContain("0 included AI calls");
  });

  it("requires the authenticated session CSRF token for cancellation writes", async () => {
    const { base, cookie, csrf } = await boot("off");
    const denied = await fetch(`${base}/billing/cancel`, { method: "POST", headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, body: "" });
    expect(denied.status).toBe(403);
    const allowed = await fetch(`${base}/billing/cancel`, { method: "POST", headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, body: `_csrf=${encodeURIComponent(csrf)}`, redirect: "manual" });
    expect(allowed.status).toBe(409); // card_required cannot cancel a subscription
  });

  it("links the billing dead-ends and support line to the approved support address", async () => {
    const { base, cookie, repo } = await boot("enforce");
    const billing = new BillingRepository(repo.db);
    billing.ensure(1);
    // Force the revoked dead-end so its "contact support" copy is rendered.
    repo.db.prepare("UPDATE billing_subscriptions SET entitlement_revoked_at = ? WHERE organization_id = 1")
      .run("2026-01-01T00:00:00.000Z");
    const html = await (await fetch(`${base}/billing`, { headers: { cookie } })).text();

    // The always-present support line uses the exact approved address.
    expect(html).toContain("Support: <a href=\"mailto:darrelochimi@gmail.com\">darrelochimi@gmail.com</a>");
    // The revoked dead-end is a mailto to the same address, not bare text.
    expect(html).toContain('Entitlement revoked · <a href="mailto:darrelochimi@gmail.com">contact support</a>');
    const mailtos = html.match(/href="mailto:([^"]+)"/g) ?? [];
    expect(mailtos.length).toBeGreaterThan(0);
    expect([...new Set(mailtos)]).toEqual(['href="mailto:darrelochimi@gmail.com"']);
    // No other invented contact address or placeholder URL appears.
    expect(html).not.toMatch(/mailto:(?!darrelochimi@gmail\.com)[^"]+/);
  });
});
