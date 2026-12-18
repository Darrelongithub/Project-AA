/**
 * Parked-mail admin routes — investigation hold, retry and drop.
 *
 * The hold column and Repo.setDeadLetterHold landed without an operator
 * control. These tests pin the route guardrails for the hold POST (admin +
 * CSRF, org/demo scoping via getDeadLetter, redirect back to the parked-mail
 * card, audit with org + message id) and the badge/controls the requirements
 * tab renders for them, and re-check the retry/drop guardrails beside them.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDb } from "../src/db/db";
import { Repo } from "../src/db/repo";
import { seedDefaults } from "../src/db/seed";
import { hashPassword } from "../src/util/password";
import { createApp } from "../src/web/server";
import { MockSender, type PipelineContext } from "../src/pipeline/adapters";
import { webLogin, configureTestOrganization } from "./helpers";

let repo: Repo;
let server: ReturnType<ReturnType<typeof createApp>["listen"]>;
let base = "";
let admin: { cookie: string; csrf: string };
let member: { cookie: string; csrf: string };
let otherAdmin: { cookie: string; csrf: string };
let otherOrganizationId: number;
let ownLetterId: number;
let foreignLetterId: number;

beforeEach(async () => {
  repo = new Repo(openDb(":memory:"));
  seedDefaults(repo);
  configureTestOrganization(repo);
  repo.createStaff("admin", "Hold Admin", hashPassword("admin-pass-1"), "admin", false, 1);
  repo.createStaff("member", "Hold Member", hashPassword("member-pass-1"), "user", false, 1);
  otherOrganizationId = repo.createOrganization({ name: "Other Tenant", refPrefix: "OTH" }).id;
  repo.createStaff("admin-two", "Other Admin", hashPassword("other-pass-1"), "admin", false, otherOrganizationId);

  const own = repo.parkDeadLetter({
    organizationId: 1, message_id: "own-hold-message", subject: "Own parked mail",
    from_addr: "sender@example.test", error: "own failure", demo: 0,
  });
  const foreign = repo.parkDeadLetter({
    organizationId: otherOrganizationId, message_id: "foreign-hold-message", subject: "Foreign parked mail",
    from_addr: "sender@example.test", error: "foreign failure", demo: 0,
  });
  ownLetterId = own.id;
  foreignLetterId = foreign.id;

  const sender = new MockSender();
  const ctx: PipelineContext = { repo, adapters: { vision: null as never, watcher: null as never, sender } };
  const app = createApp({ repo, ctx });
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  admin = await webLogin(base, "admin", "admin-pass-1");
  member = await webLogin(base, "member", "member-pass-1");
  otherAdmin = await webLogin(base, "admin-two", "other-pass-1");
});

afterEach(() => {
  server?.close();
  repo?.db.close();
});

async function post(path: string, cookie: string, csrf: string, body: Record<string, string>): Promise<Response> {
  return fetch(`${base}${path}`, {
    method: "POST",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ _csrf: csrf, ...body }).toString(),
    redirect: "manual",
  });
}

async function requirementsPage(cookie: string): Promise<string> {
  return (await fetch(`${base}/config?tab=requirements`, { headers: { cookie } })).text();
}

describe("parked-mail admin routes", () => {
  it("requires an admin session and CSRF for hold writes", async () => {
    const anonymous = await fetch(`${base}/config/dead-letter/hold`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: `id=${ownLetterId}&hold=1`,
      redirect: "manual",
    });
    expect(anonymous.status).toBe(302);
    expect(anonymous.headers.get("location")).toBe("/login");

    const asMember = await post("/config/dead-letter/hold", member.cookie, member.csrf, { id: String(ownLetterId), hold: "1" });
    expect(asMember.status).toBe(403);

    const noCsrf = await fetch(`${base}/config/dead-letter/hold`, {
      method: "POST",
      headers: { cookie: admin.cookie, "content-type": "application/x-www-form-urlencoded" },
      body: `id=${ownLetterId}&hold=1`,
      redirect: "manual",
    });
    expect(noCsrf.status).toBe(403);

    expect(repo.getDeadLetter(ownLetterId, 1, 0)?.hold).toBe(0);
  });

  it("does not let one tenant hold another tenant's parked mail", async () => {
    const res = await post("/config/dead-letter/hold", otherAdmin.cookie, otherAdmin.csrf, { id: String(ownLetterId), hold: "1" });
    expect(res.status).toBe(302);
    expect(decodeURIComponent(res.headers.get("location") ?? "")).toContain("no longer exists");
    expect(repo.getDeadLetter(ownLetterId, 1, 0)?.hold).toBe(0);

    // The same admin CAN hold their own tenant's parked mail.
    const own = await post("/config/dead-letter/hold", otherAdmin.cookie, otherAdmin.csrf, { id: String(foreignLetterId), hold: "1" });
    expect(own.status).toBe(302);
    expect(repo.getDeadLetter(foreignLetterId, otherOrganizationId, 0)?.hold).toBe(1);
  });

  it("persists an investigation hold and shows the badge on the requirements tab", async () => {
    const res = await post("/config/dead-letter/hold", admin.cookie, admin.csrf, { id: String(ownLetterId), hold: "1" });
    expect(res.status).toBe(302);
    const location = decodeURIComponent(res.headers.get("location") ?? "");
    expect(location).toContain("/config?tab=requirements");
    expect(location).toContain("#deadletters");
    expect(location).toContain("is on investigation hold");

    expect(repo.getDeadLetter(ownLetterId, 1, 0)?.hold).toBe(1);
    const page = await requirementsPage(admin.cookie);
    expect(page).toContain("On investigation hold");
    expect(page).toContain('action="/config/dead-letter/hold"');
    expect(page).toContain('name="hold" value="0"');
    expect(page).toContain(">Release hold</button>");
    // The parked-mail card carries the same approved support mailto.
    expect(page).toContain('Support: <a href="mailto:darrelochimi@gmail.com">darrelochimi@gmail.com</a>');
  });

  it("releases the hold and clears the badge", async () => {
    await post("/config/dead-letter/hold", admin.cookie, admin.csrf, { id: String(ownLetterId), hold: "1" });
    const res = await post("/config/dead-letter/hold", admin.cookie, admin.csrf, { id: String(ownLetterId), hold: "0" });
    expect(res.status).toBe(302);
    expect(decodeURIComponent(res.headers.get("location") ?? "")).toContain("hold released");
    expect(repo.getDeadLetter(ownLetterId, 1, 0)?.hold).toBe(0);
    const page = await requirementsPage(admin.cookie);
    expect(page).not.toContain("On investigation hold");
    expect(page).toContain('name="hold" value="1"');
    expect(page).toContain(">Hold</button>");
  });

  it("writes dead_letter_hold_set and dead_letter_hold_cleared audit events with org and message id", async () => {
    await post("/config/dead-letter/hold", admin.cookie, admin.csrf, { id: String(ownLetterId), hold: "1" });
    await post("/config/dead-letter/hold", admin.cookie, admin.csrf, { id: String(ownLetterId), hold: "0" });
    const events = repo.recentAudit(20).filter((row) => row.event === "dead_letter_hold_set" || row.event === "dead_letter_hold_cleared");
    expect(events.map((row) => row.event).sort()).toEqual(["dead_letter_hold_cleared", "dead_letter_hold_set"]);
    for (const row of events) {
      expect(row.actor).toBe("admin");
      expect(row.detail).toContain("organization 1");
      expect(row.detail).toContain("own-hold-message");
    }
  });

  it("keeps the retry and drop guardrails: admin + CSRF + org scope", async () => {
    const asMember = await post("/config/dead-letter/retry", member.cookie, member.csrf, { id: String(ownLetterId) });
    expect(asMember.status).toBe(403);
    const noCsrf = await fetch(`${base}/config/dead-letter/delete`, {
      method: "POST",
      headers: { cookie: admin.cookie, "content-type": "application/x-www-form-urlencoded" },
      body: `id=${ownLetterId}`,
      redirect: "manual",
    });
    expect(noCsrf.status).toBe(403);

    const foreign = await post("/config/dead-letter/retry", otherAdmin.cookie, otherAdmin.csrf, { id: String(ownLetterId) });
    expect(foreign.status).toBe(302);
    expect(repo.getDeadLetter(ownLetterId, 1, 0)?.dead).toBe(1);

    const retry = await post("/config/dead-letter/retry", admin.cookie, admin.csrf, { id: String(ownLetterId) });
    expect(retry.status).toBe(302);
    expect(repo.getDeadLetter(ownLetterId, 1, 0)?.dead).toBe(0);
    expect(repo.recentAudit(20).some((row) => row.event === "dead_letter_retry" && row.detail.includes("own-hold-message"))).toBe(true);

    const drop = await post("/config/dead-letter/delete", admin.cookie, admin.csrf, { id: String(ownLetterId) });
    expect(drop.status).toBe(302);
    expect(repo.getDeadLetter(ownLetterId, 1, 0)).toBeUndefined();
    expect(repo.recentAudit(20).some((row) => row.event === "dead_letter_dropped" && row.detail.includes("own-hold-message"))).toBe(true);
  });
});
