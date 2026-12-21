/**
 * Item 6: suspension must mean the same thing on EVERY path — web requests,
 * intake, approved sends, follow-ups and background jobs — and it must be an
 * explicit decision that it also stops future renewal charges.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Server } from "http";
import { openDb } from "../src/db/db";
import { Repo } from "../src/db/repo";
import { seedDefaults } from "../src/db/seed";
import { hashPassword } from "../src/util/password";
import { createApp, runEscalationSweep } from "../src/web/server";
import { MockSender, MockVisionAdapter, type PipelineContext } from "../src/pipeline/adapters";
import { makeHeuristicWatcher } from "../src/watcher";
import { processEmail } from "../src/pipeline";
import { ingestNewEmails } from "../src/ingestion";
import { runFollowUpSweep } from "../src/followups";
import { BillingRepository } from "../src/db/billing";
import { webLogin } from "./helpers";
import type { IncomingEmail } from "../src/types";

let repo: Repo;
let server: Server | undefined;
let base = "";
let orgId = 0;
let caseId = 0;
let sender: MockSender;
let ctx: PipelineContext;

function mail(over: Partial<IncomingEmail> = {}): IncomingEmail {
  return {
    id: "susp-1", threadId: "susp-thread", from: "sam@example.org", fromName: "Sam Okonkwo",
    subject: "Service request", body: "Please advise on our service request.",
    receivedAt: new Date().toISOString(), attachments: [], ...over,
  } as IncomingEmail;
}

beforeEach(async () => {
  repo = new Repo(openDb(":memory:"));
  seedDefaults(repo);
  const org = repo.createOrganization({ name: "Suspended Cooperative", refPrefix: "SUS" });
  orgId = org.id;
  repo.updateOrganization(orgId, { inboundAddress: "intake@suspended.example" });
  repo.createStaff("admin", "Administrator", hashPassword("admin123"), "admin", false, orgId);
  // A case that already exists (created before suspension in each test).
  caseId = repo.createCase({
    emailAddress: "sam@example.org", threadId: "susp-case-thread", organizationId: orgId,
    fullName: "Sam Okonkwo",
  }).id;
  sender = new MockSender();
  ctx = { repo, adapters: { vision: new MockVisionAdapter(), watcher: makeHeuristicWatcher(), sender } };
  const app = createApp({ repo, ctx });
  await new Promise<void>((resolve) => { server = app.listen(0, "127.0.0.1", () => resolve()); });
  base = `http://127.0.0.1:${(server!.address() as { port: number }).port}`;
});

afterEach(() => {
  server?.close();
  server = undefined;
});

describe("suspension stops every path", () => {
  it("web: open sessions are ended and re-login is refused", async () => {
    const session = await webLogin(base, "admin", "admin123");
    expect(session.status).toBe(302);
    expect((await fetch(`${base}/`, { headers: { cookie: session.cookie }, redirect: "manual" })).status).toBe(200);

    repo.setOrganizationSuspended(orgId, "unpaid (test)");
    repo.purgeOrganizationSessions(orgId);

    // The session is gone: the request lands on the login page (or the
    // suspension page for the short window before the token is purged).
    const after = await fetch(`${base}/`, { headers: { cookie: session.cookie }, redirect: "manual" });
    expect([302, 403]).toContain(after.status);

    const loginPage = await (await fetch(`${base}/login`)).text();
    const csrf = loginPage.match(/name="_csrf" value="([a-f0-9]+)"/)?.[1]
      ?? loginPage.match(/<meta name="csrf" content="([a-f0-9]+)">/)?.[1] ?? "";
    const relogin = await fetch(`${base}/login`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ username: "admin", password: "admin123", _csrf: csrf }).toString(),
      redirect: "manual",
    });
    // The sign-in attempt is refused with the suspension page (403).
    expect([302, 403]).toContain(relogin.status);
    if (relogin.status === 403) expect(await relogin.text()).toMatch(/suspended/i);
    else expect(decodeURIComponent(relogin.headers.get("location") ?? "")).toMatch(/suspended/i);
    repo.db.prepare("UPDATE organizations SET suspended_at = NULL, suspended_reason = NULL WHERE id = ?").run(orgId);
    expect(repo.isOrganizationSuspended(orgId)).toBe(false);
  });

  it("intake: no case is created and no reply is sent", async () => {
    repo.setOrganizationSuspended(orgId, "test");
    const results = await ingestNewEmails(
      {
        watchTarget: () => "sandbox",
        listRecentMessageIds: async () => ["susp-mail-1"],
        fetchEmail: async () => mail({ id: "susp-mail-1", to: "intake@suspended.example" }),
      } as never,
      ctx, 14, { autoMissingDocsEmails: false, autoStatusAnswers: false }, orgId,
    );
    expect(results.length).toBe(0);
    expect(repo.allApplicants(0, []).length).toBe(0);
    expect(sender.sent.length).toBe(0);
  });

  it("pipeline: a suspended tenant is refused with a visible reason", async () => {
    repo.setOrganizationSuspended(orgId, "test");
    const result = await processEmail(mail({ organizationId: orgId }), ctx);
    expect(result.skipped).toBe(true);
    if (!result.skipped) throw new Error("expected a skip");
    expect(result.skipReason).toBe("organization_suspended");
    expect(sender.sent.length).toBe(0);
  });

  it("approved sends: the manual route sends nothing", async () => {
    sender.sent.length = 0;

    repo.setOrganizationSuspended(orgId, "test");
    const session = await webLogin(base, "admin", "admin123");
    // Suspended accounts cannot sign in; act through a still-valid session.
    repo.db.prepare("UPDATE organizations SET suspended_at = NULL WHERE id = ?").run(orgId);
    const live = await webLogin(base, "admin", "admin123");
    repo.setOrganizationSuspended(orgId, "test");
    expect(session.status).toBeDefined();
    const csrf = (await (await fetch(`${base}/settings`, { headers: { cookie: live.cookie } })).text())
      .match(/<meta name="csrf" content="([a-f0-9]+)">/)?.[1] ?? live.csrf;
    const res = await fetch(`${base}/case/${caseId}/send`, {
      method: "POST",
      headers: { cookie: live.cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ _csrf: csrf, template: "missing_documents" }).toString(),
      redirect: "manual",
    });
    // The request is refused (403 from the suspension gate) or bounced back
    // with an explanation; either way nothing is sent.
    expect([302, 403]).toContain(res.status);
    expect(sender.sent.length).toBe(0);
  });

  it("follow-ups: the ladder pauses and sends nothing", async () => {
    repo.setFollowup(caseId, 1, new Date(Date.now() - 86_400_000).toISOString());
    sender.sent.length = 0;

    repo.setOrganizationSuspended(orgId, "test");
    const processed = await runFollowUpSweep(repo, ctx);
    expect(processed).toBe(0);
    expect(sender.sent.length).toBe(0);
  });

  it("background job: the escalation sweep skips a suspended tenant", async () => {
    repo.setOrganizationSuspended(orgId, "test");
    const escalated = runEscalationSweep(repo, 0);
    expect(escalated).toBe(0);
  });

  it("billing: suspension cancels the future renewal (explicit policy)", async () => {
    const billing = new BillingRepository(repo.db);
    // Put the tenant on an active, verified period that would renew.
    repo.db.prepare(`UPDATE billing_subscriptions SET status='active', current_period_verified=1,
      current_period_start='2026-01-01T00:00:00.000Z', current_period_end='2099-01-01T00:00:00.000Z'
      WHERE organization_id = ?`).run(orgId);
    const before = billing.get(orgId);
    expect(Boolean(before?.cancel_at_period_end)).toBe(false);

    repo.createStaff("operator", "Operator", hashPassword("operator-pass-1"), "admin");
    repo.setPlatformAdmin(repo.getStaffByUsername("operator")!.id, true);
    const login = await webLogin(base, "operator", "operator-pass-1");
    const res = await fetch(`${base}/platform/organizations/suspend`, {
      method: "POST",
      headers: { cookie: login.cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ _csrf: login.csrf, organization_id: String(orgId), reason: "test" }).toString(),
      redirect: "manual",
    });
    expect(res.status).toBe(302);
    expect(repo.isOrganizationSuspended(orgId)).toBe(true);
    const after = billing.get(orgId);
    expect(Boolean(after?.cancel_at_period_end)).toBe(true);
    expect(after?.status).toBe("cancel_at_period_end");
    // The audit trail says so, so the decision is never a mystery later.
    const audit = repo.recentAudit(10).find((row) => row.event === "platform_organization_suspended");
    expect(audit?.detail).toMatch(/renewal canceled/);
  });
});

describe("BH-09 — the suspension guard exempts platform OPERATORS, not just the raw grant", () => {
  it("a named-head-office owner passes the guard (and reaches the console) while plain staff of the same workspace are still refused", async () => {
    // Appoint THIS workspace the head office: its admin then derives
    // platform-owner (isPlatformOwner) with NO is_platform_admin grant —
    // the appointment the console's own guards accept everywhere else.
    repo.setSetting("primary_organization_id", String(orgId));

    const ownerSession = await webLogin(base, "admin", "admin123");
    expect(ownerSession.status).toBe(302);

    // A second member of the same suspended workspace, not an admin →
    // not an owner: the control that proves the exemption is the APPOINTMENT.
    repo.createStaff("clerk", "Clerk", hashPassword("clerk1234"), "user", false, orgId);
    const clerkSession = await webLogin(base, "clerk", "clerk1234");
    expect(clerkSession.status).toBe(302);

    // Suspend WITHOUT purging sessions — the surviving-session window this
    // guard exists for ("a browser that was already open").
    repo.setOrganizationSuspended(orgId, "BH-09 (test)");

    const ownerHome = await fetch(`${base}/`, { headers: { cookie: ownerSession.cookie }, redirect: "manual" });
    const clerkHome = await fetch(`${base}/`, { headers: { cookie: clerkSession.cookie }, redirect: "manual" });

    // The owner is a platform operator by appointment: exempt, so they can
    // investigate and reach the console to restore the workspace — the same
    // access a raw-granted operator gets (the console routes run
    // isPlatformOperator, which accepts exactly this appointment).
    expect(ownerHome.status).toBe(200);
    const ownerConsole = await fetch(`${base}/platform`, { headers: { cookie: ownerSession.cookie }, redirect: "manual" });
    expect(ownerConsole.status).toBe(200);

    // An ordinary staff member of the SAME suspended workspace is still
    // refused: the guard keeps every tenant member out.
    expect(clerkHome.status).toBe(403);
  });
});
