/**
 * BH-04 regression (bug hunt, base b497e0c): a reset attempt that pairs a
 * valid code with the WRONG (but existing) username must not consume the
 * code. The documented invariant in src/web/server.ts is "a typo must not
 * burn the one-time code" — the same must hold for a username typo, or a
 * mistyped form silently destroys the member's only reset path until an
 * admin issues another code.
 *
 * The refusal itself stays the identical generic message (no enumeration).
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDb } from "../src/db/db";
import { Repo } from "../src/db/repo";
import { seedDefaults } from "../src/db/seed";
import { hashPassword } from "../src/util/password";
import { createApp } from "../src/web/server";
import { MockSender, type PipelineContext } from "../src/pipeline/adapters";
import { webLogin } from "./helpers";

let repo: Repo;
let server: ReturnType<ReturnType<typeof createApp>["listen"]> | undefined;
let base = "";
let adminCookie = "";
let adminCsrf = "";

beforeEach(() => {
  repo = new Repo(openDb(":memory:"));
  seedDefaults(repo);
  repo.createStaff("admin", "System Administrator", hashPassword("admin123"), "admin");
  repo.createStaff("jane", "Jane Officer", hashPassword("officer123"), "user");
});

afterEach(() => {
  server?.close();
  server = undefined;
});

async function startServer(): Promise<void> {
  const ctx: PipelineContext = { repo, adapters: { vision: null as never, watcher: null as never, sender: new MockSender() } };
  const app = createApp({ repo, ctx });
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const a = await webLogin(base, "admin", "admin123");
  adminCookie = a.cookie;
  adminCsrf = a.csrf;
}

async function issueCodeFor(staffId: number): Promise<string> {
  const res = await fetch(`${base}/staff/reset-code`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", cookie: adminCookie },
    body: `_csrf=${encodeURIComponent(adminCsrf)}&id=${staffId}`,
  });
  const html = await res.text();
  const m = /id="reset-code"[\s\S]*?class="mono"[^>]*>([A-HJ-KM-NP-Z2-9]{10})</.exec(html);
  if (!m) throw new Error(`no code found in staff page: ${html.slice(0, 400)}`);
  return m[1];
}

async function publicResetPost(fields: Record<string, string>): Promise<{ status: number; html: string }> {
  const page = await fetch(`${base}/reset-password`);
  const html = await page.text();
  const hidden = (/name="_lcsrf" value="([^"]+)"/.exec(html) || [])[1] ?? "";
  const body = new URLSearchParams({ ...fields, _lcsrf: hidden }).toString();
  const res = await fetch(`${base}/reset-password`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body,
    redirect: "manual",
  });
  return { status: res.status, html: await res.text() };
}

const GENERIC = /verify that username and code|check the|invalid|try again/i;

describe("BH-06: a self-service password change ends the member's other sessions", () => {
  it("sessions opened before the change die; the session that made the change survives", async () => {
    await startServer();
    // Two independent sessions for the same member (e.g. a stolen one).
    const a = await webLogin(base, "jane", "officer123");
    const b = await webLogin(base, "jane", "officer123");
    const alive = async (cookie: string): Promise<number> =>
      (await fetch(`${base}/`, { headers: { cookie }, redirect: "manual" })).status;
    expect(await alive(a.cookie)).toBe(200);
    expect(await alive(b.cookie)).toBe(200);

    // Jane changes her own password from session A — the standard remedy
    // when a session token may have been compromised.
    const res = await fetch(`${base}/account/password`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie: a.cookie },
      body: new URLSearchParams({
        _csrf: a.csrf, current: "officer123", next: "newpassword9", confirm: "newpassword9",
      }).toString(),
      redirect: "manual",
    });
    expect(res.status).toBe(302);

    // The other session must not outlive the password change…
    expect(await alive(b.cookie)).toBe(302);
    // …while the session that made the change stays usable.
    expect(await alive(a.cookie)).toBe(200);
    // And the new password works, the old one does not.
    expect((await webLogin(base, "jane", "newpassword9")).status).toBe(302);
    expect((await webLogin(base, "jane", "officer123")).status).toBe(401);
  });
});

describe("BH-04: a username typo does not burn a valid reset code", () => {
  it("the code still works for its owner after a wrong-username refusal", async () => {
    await startServer();
    const jane = repo.listStaff().find((s) => s.username === "jane")!;
    const code = await issueCodeFor(jane.id);

    // Typo: an existing account name that is NOT the code's owner.
    const wrong = await publicResetPost({
      username: "admin", code, password: "newpassword9", confirm: "newpassword9",
    });
    expect(wrong.status).toBe(200);
    expect(wrong.html).toMatch(GENERIC);
    // Admin's password is untouched by the mistyped attempt.
    expect((await webLogin(base, "admin", "admin123")).status).toBe(302);

    // The owner's own attempt with the SAME code must still succeed.
    const right = await publicResetPost({
      username: "jane", code, password: "newpassword9", confirm: "newpassword9",
    });
    expect(right.status).toBe(302);
    expect((await webLogin(base, "jane", "newpassword9")).status).toBe(302);
  });
});
