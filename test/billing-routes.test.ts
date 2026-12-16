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
import { PLAN_PRICE_LABEL, PLAN_PRICE_MONTHLY_LABEL, SUBSCRIPTION_PLAN } from "../src/billing/plans";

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
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server!.once("listening", resolve));
  const port = (server.address() as { port: number }).port;
  return { repo, cookie: `sid=${session.token}`, csrf: session.csrf, staffCookie: `sid=${staffSession.token}`, base: `http://127.0.0.1:${port}` };
}

describe("billing recovery and access routes", () => {
  it("keeps recovery available when product routes are locked", async () => {
    const { base, cookie } = await boot("enforce");
    const locked = await fetch(`${base}/product`, { headers: { cookie }, redirect: "manual" });
    expect(locked.status).toBe(303);
    expect(locked.headers.get("location")).toBe("/billing");
    const recovery = await fetch(`${base}/billing`, { headers: { cookie } });
    expect(recovery.status).toBe(200);
    const html = await recovery.text();
    // Current plan copy is explicit USD: "USD 155 / month", never a bare "$155".
    expect(html).toContain("USD 155 / month");
    expect(html).toContain(PLAN_PRICE_MONTHLY_LABEL);
    expect(html).toContain("authorize USD 155 monthly charges");
    expect(PLAN_PRICE_LABEL).toBe("USD 155");
    expect(SUBSCRIPTION_PLAN.monthlyPriceMinor).toBe(15_500);
    expect(SUBSCRIPTION_PLAN.currency).toBe("USD");
    expect(html).not.toContain("$155");
    expect(html).not.toContain("KES 7,500");
    expect(html).not.toContain("KES 20,000 / month");
    expect(html).toContain("card required");
    expect(html).toContain("class=\"workspace preferences\"");
    expect(html).toContain("href=\"/billing\"");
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
    const blocked = await fetch(`${base}/product`, {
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
});
