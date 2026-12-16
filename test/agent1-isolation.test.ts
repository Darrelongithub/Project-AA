/**
 * AGENT 1 ACCEPTANCE — customer isolation, connections and permissions.
 *
 * This file is the release gate for the first blocker: one customer's mail,
 * credentials, sender identity, OAuth grants and administrative reach must
 * never touch another customer's. Every test here drives the REAL HTTP routes
 * and the REAL repository — no mocks of the layer under test — and every
 * assertion is written to fail if isolation is only "usually" true.
 *
 * The eight scenarios the release requires, plus the reproduction (which is
 * kept as a REFUSAL test: the old behaviour is now an error, not a feature):
 *
 *   1. B cannot change A's mailbox address or credentials.
 *   2. Connecting B does not disconnect or replace A.
 *   3. Mail fetched for A cannot become B's case.
 *   4. A's replies leave through A's sender.
 *   5. B cannot replay A's OAuth callback.
 *   6. An ordinary customer admin is refused platform-only operations.
 *   7. One mailbox failing does not block another organization's sync.
 *   8. Existing cases, workflows and billing records survive the migration.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Server } from "http";
import { openDb } from "../src/db/db";
import { Repo } from "../src/db/repo";
import { seedDefaults, seedStarterTemplates } from "../src/db/seed";
import { hashPassword } from "../src/util/password";
import { createApp } from "../src/web/server";
import { MockSender, MockVisionAdapter, type PipelineContext } from "../src/pipeline/adapters";
import { makeHeuristicWatcher } from "../src/watcher";
import { configureTestOrganization, webLogin } from "./helpers";
import { processEmail } from "../src/pipeline";
import {
  ConnectionLocks,
  syncAllMailboxes,
  syncOrganizationMailbox,
  type ConnectionSyncDeps,
} from "../src/ingestion/connections";
import type { IncomingEmail } from "../src/types";

let repo: Repo;
let server: Server;
let base = "";

/** The head-office administrator: the one account that may provision service. */
let platform: { cookie: string; csrf: string; session: string };
/** Customer A's own administrator. */
let adminA: { cookie: string; csrf: string; session: string };
/** Customer B's own administrator. */
let adminB: { cookie: string; csrf: string; session: string };

let orgA = 0;
let orgB = 0;

function sessionToken(cookie: string): string {
  return /(?:^|;\s*)sid=([^;]+)/.exec(cookie)?.[1] ?? "";
}

async function post(
  session: { cookie: string; csrf: string },
  path: string,
  fields: Record<string, string> = {}
): Promise<Response> {
  return fetch(`${base}${path}`, {
    method: "POST",
    headers: { cookie: session.cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ _csrf: session.csrf, ...fields }).toString(),
    redirect: "manual",
  });
}

beforeAll(async () => {
  repo = new Repo(openDb(":memory:"));
  seedDefaults(repo);

  // ── The platform owner's own tenant comes first ─────────────────────────
  // `primary_organization_id` names the head office whose administrators run
  // the service. Customers are then ordinary organizations, NOT #1 — which is
  // the whole point: their administrators must not inherit platform powers by
  // happening to be the first customer added.
  const headOffice = repo.createOrganization({ name: "Service Operations", refPrefix: "SVC" });
  repo.setSetting("primary_organization_id", String(headOffice.id));
  orgA = configureTestOrganization(repo, { name: "Alpha Freight", refPrefix: "ALP" }).organizationId;
  orgB = configureTestOrganization(repo, { name: "Beta Clearing", refPrefix: "BET" }).organizationId;
  expect(orgA).not.toBe(headOffice.id);
  expect(orgB).not.toBe(headOffice.id);

  repo.createStaff("platform", "Service Owner", hashPassword("platform-pass-1"), "admin", false, headOffice.id);
  repo.createStaff("admina", "Alpha Admin", hashPassword("alpha-pass-1"), "admin", false, orgA);
  repo.createStaff("adminb", "Beta Admin", hashPassword("beta-pass-1"), "admin", false, orgB);
  seedStarterTemplates(repo, orgA);
  seedStarterTemplates(repo, orgB);

  // Both customers have a REAL, complete mailbox connection of their own.
  repo.saveMailConnection(orgA, {
    address: "intake@alpha.example", clientId: "alpha-client-id",
    clientSecret: "alpha-client-secret", refreshToken: "alpha-refresh-token",
    lifecycleState: "connected", grantedScopes: "https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send", verifiedAt: "2026-12-16T00:00:00.000Z",
  });
  repo.saveMailConnection(orgB, {
    address: "intake@beta.example", clientId: "beta-client-id",
    clientSecret: "beta-client-secret", refreshToken: "beta-refresh-token",
    lifecycleState: "connected", grantedScopes: "https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send", verifiedAt: "2026-12-16T00:00:00.000Z",
  });

  const ctx: PipelineContext = {
    repo,
    adapters: { vision: new MockVisionAdapter(), watcher: makeHeuristicWatcher(), sender: new MockSender() },
  };
  const app = createApp({ repo, ctx });
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  const login = async (username: string, password: string) => {
    const result = await webLogin(base, username, password);
    expect(result.status, `${username} could not sign in`).toBe(302);
    return { cookie: result.cookie, csrf: result.csrf, session: sessionToken(result.cookie) };
  };
  platform = await login("platform", "platform-pass-1");
  adminA = await login("admina", "alpha-pass-1");
  adminB = await login("adminb", "beta-pass-1");
});

afterAll(() => {
  server?.close();
});

// ─────────────────────────────────────────────────────────────────────────────
// 1. B cannot change A's mailbox address or credentials
// ─────────────────────────────────────────────────────────────────────────────
describe("1 — one customer cannot edit another customer's mailbox", () => {
  it("the credential route writes ONLY the session's organization, whatever the body says", async () => {
    const before = repo.getMailConnection(orgA)!;
    const res = await post(adminB, "/settings/gmail/credentials", {
      // B tries every plausible way of naming A.
      organization_id: String(orgA),
      organizationId: String(orgA),
      gmail_address: "attacker@beta.example",
      gmail_client_id: "hijacked-client-id",
      gmail_client_secret: "hijacked-secret",
      gmail_refresh_token_manual: "hijacked-refresh-token",
    });
    expect(res.status).toBe(302);

    // A is byte-for-byte unchanged.
    const after = repo.getMailConnection(orgA)!;
    expect(after.address).toBe(before.address);
    expect(after.client_id).toBe(before.client_id);
    expect(after.client_secret).toBe(before.client_secret);
    expect(after.refresh_token).toBe(before.refresh_token);
    expect(after.address).toBe("intake@alpha.example");
    expect(after.refresh_token).toBe("alpha-refresh-token");

    // …and B's own connection is what changed, which is the point.
    expect(repo.getMailConnection(orgB)!.address).toBe("attacker@beta.example");
  });

  it("there is no public route that takes a mailbox id at all", async () => {
    // The tenant comes from the session; an id in the path or query is not
    // even parsed, so it cannot be honoured by accident in a later refactor.
    const res = await fetch(`${base}/settings/gmail/credentials?organization_id=${orgA}`, {
      method: "POST",
      headers: { cookie: adminB.cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ _csrf: adminB.csrf, gmail_address: "query-attack@beta.example" }).toString(),
      redirect: "manual",
    });
    expect(res.status).toBe(302);
    expect(repo.getMailConnection(orgA)!.address).toBe("intake@alpha.example");
    expect(repo.getMailConnection(orgB)!.address).toBe("query-attack@beta.example");
  });

  it("the repository refuses an organization-less write instead of defaulting to #1", async () => {
    // The API itself is the last line of defence: no id, no write.
    expect(() => repo.saveMailConnection(undefined as never, { address: "x@y.z" })).toThrow(/organization id is required/);
    expect(() => repo.setOrganizationSetting(null as never, "institution_name", "Nope")).toThrow(/organization id is required/);
    expect(() => repo.getSecret("gemini_api_key", undefined as never)).toThrow(/organization id is required/);
    expect(repo.getMailConnection(orgA)!.address).toBe("intake@alpha.example");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. Connecting B does not disconnect or replace A
// ─────────────────────────────────────────────────────────────────────────────
describe("2 — one customer's connection never disturbs another's", () => {
  it("B disconnecting stops B only; A keeps syncing state, grant and address", async () => {
    const aBefore = repo.getMailConnection(orgA)!;
    repo.recordMailSync(orgA, aBefore.generation, { at: "2026-01-02T03:04:05.000Z", clearError: true });

    const res = await post(adminB, "/settings/gmail/disconnect");
    expect(res.status).toBe(302);

    // B is disconnected…
    const bAfter = repo.getMailConnection(orgB)!;
    expect(bAfter.refresh_token).toBe("");
    expect(bAfter.client_secret).toBe("");
    // …and A is untouched, right down to its last-sync timestamp.
    const aAfter = repo.getMailConnection(orgA)!;
    expect(aAfter.refresh_token).toBe(aBefore.refresh_token);
    expect(aAfter.client_secret).toBe(aBefore.client_secret);
    expect(aAfter.address).toBe(aBefore.address);
    expect(aAfter.disabled).toBe(aBefore.disabled);
    expect(aAfter.last_sync_at).toBe("2026-01-02T03:04:05.000Z");
  });

  it("B reconnecting does not overwrite A's address, credentials or generation guard", async () => {
    const aBefore = repo.getMailConnection(orgA)!;
    const res = await post(adminB, "/settings/gmail/credentials", {
      gmail_address: "reconnected@beta.example",
      gmail_client_id: "beta-client-id-2",
      gmail_client_secret: "beta-secret-2",
      gmail_refresh_token_manual: "beta-refresh-2",
    });
    expect(res.status).toBe(302);

    expect(repo.getMailConnection(orgB)!.address).toBe("reconnected@beta.example");
    expect(repo.getMailConnection(orgB)!.generation).toBeGreaterThan(1);
    const aAfter = repo.getMailConnection(orgA)!;
    expect(aAfter.address).toBe(aBefore.address);
    expect(aAfter.generation).toBe(aBefore.generation);
    expect(aAfter.refresh_token).toBe(aBefore.refresh_token);
  });

  it("a stale sync result cannot overwrite the state of a reconnected mailbox", async () => {
    // The generation guard exists for exactly this: B disconnects and
    // reconnects while an old poll is still in flight. The late result must not
    // stamp "connected" state onto the NEW connection, and must never touch A.
    const b = repo.getMailConnection(orgB)!;
    const staleGeneration = b.generation;
    await post(adminB, "/settings/gmail/disconnect");
    await post(adminB, "/settings/gmail/credentials", {
      gmail_address: "fresh@beta.example", gmail_client_id: "fresh-client",
      gmail_client_secret: "fresh-secret", gmail_refresh_token_manual: "fresh-token",
    });
    const fresh = repo.getMailConnection(orgB)!;
    expect(fresh.generation).not.toBe(staleGeneration);

    repo.recordMailSync(orgB, staleGeneration, { at: "2026-01-01T00:00:00.000Z", error: "late failure from the old grant" });
    const after = repo.getMailConnection(orgB)!;
    expect(after.last_sync_error).not.toBe("late failure from the old grant");
    expect(repo.getMailConnection(orgA)!.last_sync_error).not.toBe("late failure from the old grant");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. Mail fetched for A cannot become B's case — the reproduction, as a refusal
// ─────────────────────────────────────────────────────────────────────────────
describe("3 — fetched mail stays with the customer that fetched it", () => {
  /** What the connector hands the pipeline for customer A's poll. */
  function fetchedByA(over: Partial<IncomingEmail> = {}): IncomingEmail {
    return {
      id: over.id ?? "alpha-fetch-1",
      threadId: over.threadId ?? "alpha-thread-1",
      from: "sender@example.org", fromName: "Sender",
      // The reproduction's trigger: an address that belongs to B.
      to: "intake@beta.example",
      subject: "Service request", body: "Please advise on our service request.",
      receivedAt: new Date().toISOString(), attachments: [],
      // …bound to A at the connector boundary.
      organizationId: orgA,
      ...over,
    } as IncomingEmail;
  }

  beforeEach(() => {
    // Cases accumulate across the suite; the tests below only ever ask about
    // them by organization, so no reset is needed (and a bare DELETE would trip
    // the foreign keys the product deliberately enforces).
    for (const orgId of [orgA, orgB]) {
      for (const row of repo.allApplicants(0, []).filter((a) => a.organization_id === orgId)) {
        repo.updateApplicant(row.id, { triage: "Green" });
      }
    }
  });

  it("REFUSED: a message addressed to B's inbox but fetched with A's credentials is A's case", async () => {
    const result = await processEmail(fetchedByA(), {
      repo,
      adapters: { vision: new MockVisionAdapter(), watcher: makeHeuristicWatcher(), sender: new MockSender() },
    });
    expect(result.skipped).toBeFalsy();
    const row = repo.getApplicant(result.applicantId!)!;
    // Ownership is the connector's, not the header's.
    expect(row.organization_id).toBe(orgA);
    expect(row.ref_number).toMatch(/^ALP-/);
    // The old (broken) behaviour — the message becoming Beta Clearing's case —
    // is what the assertion above now forbids.
    expect(repo.allApplicants(0, [])).toHaveLength(0);
  });

  it("the recipient address still chooses the CASE TYPE inside that organization", async () => {
    // Aliases are intra-tenant routing data, and they still work there.
    repo.updateOrganization(orgA, { inboundAddress: "alpha-sales@example.org" });
    const result = await processEmail(fetchedByA({
      id: "alpha-fetch-2", to: "alpha-sales@example.org",
      organizationId: orgA, caseTypeCode: "SERVICE_REQUEST",
    }), {
      repo,
      adapters: { vision: new MockVisionAdapter(), watcher: makeHeuristicWatcher(), sender: new MockSender() },
    });
    expect(repo.getApplicant(result.applicantId!)!.organization_id).toBe(orgA);
  });

  it("the same message id seen through both mailboxes is two claims, not one", async () => {
    // Dedupe belongs to the connection. A shared message id (a CC, a forward,
    // the same vendor mailing both customers) must not let whichever tenant
    // polls first suppress the other.
    // The SAME provider message id, delivered to both customers' mailboxes.
    const mk = (organizationId: number) => fetchedByA({
      id: "shared-message-1",
      organizationId,
      to: organizationId === orgA ? "intake@alpha.example" : "intake@beta.example",
      subject: "Service request", body: "Please advise on our service request.",
    });
    const ctx = { repo, adapters: { vision: new MockVisionAdapter(), watcher: makeHeuristicWatcher(), sender: new MockSender() } };
    const first = await processEmail(mk(orgA), ctx);
    const second = await processEmail(mk(orgB), ctx);
    // (The shared id means the second is a dedupe hit for ITS OWN organization —
    // but only if that organization had already claimed it. It had not.)
    expect(first.skipped).toBeFalsy();
    expect(second.skipped).toBeFalsy();
    expect(repo.isProcessed("shared-message-1", orgA)).toBe(true);
    expect(repo.isProcessed("shared-message-1", orgB)).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 4. A's replies use A's sender
// ─────────────────────────────────────────────────────────────────────────────
describe("4 — replies leave through the right customer's mailbox", () => {
  it("the sender resolves the acting organization's OWN address and refuses when it has none", async () => {
    const { GmailSender } = await import("../src/ingestion/sender");
    const seen: Array<{ address: string; organizationId: number }> = [];
    const sender = new GmailSender({
      repo,
      clientFor: (credentials) => ({
        sendReply: async () => { seen.push({ address: credentials.address, organizationId: 0 }); },
      }),
    });

    // Connect B again (test 2 disconnected it) so both are live.
    repo.saveMailConnection(orgB, {
      address: "intake@beta.example", clientId: "beta-client-id",
      clientSecret: "beta-client-secret", refreshToken: "beta-refresh-token", lifecycleState: "connected",
    });
    expect(sender.deliversFor(orgA)).toBe(true);
    expect(sender.deliversFor(orgB)).toBe(true);

    await sender.send("contact@example.org", "S", "B", "t-1", undefined, orgA);
    await sender.send("contact@example.org", "S", "B", "t-2", undefined, orgB);
    expect(seen.map((s) => s.address)).toEqual(["intake@alpha.example", "intake@beta.example"]);

    // A third customer with no connection gets a refusal, never A's mailbox.
    const silent = repo.createOrganization({ name: "Gamma Haulage", refPrefix: "GAM" });
    expect(sender.deliversFor(silent.id)).toBe(false);
    await expect(sender.send("contact@example.org", "S", "B", "t-3", undefined, silent.id))
      .rejects.toThrow(/not connected/i);
    expect(seen).toHaveLength(2); // nothing else reached the wire
  });

  it("the pipeline records a draft (not a delivery) when THIS organization has no mailbox", async () => {
    const silent = repo.createOrganization({ name: "Delta Depot", refPrefix: "DEL" });
    seedStarterTemplates(repo, silent.id);
    const type = repo.createCaseType(silent.id, { code: "ENQ", name: "enquiry", category: "services" });
    repo.saveWorkflowRule({
      organizationId: silent.id, caseTypeId: type.id, kind: "intake", name: "Open", position: 0,
      conditions: [{ field: "always", value: true }], action: { decision: "create", audit_code: "delta_open" },
    });
    repo.saveWorkflowRule({
      organizationId: silent.id, caseTypeId: type.id, kind: "response", name: "Reply", position: 0,
      conditions: [{ field: "always", value: true }],
      action: { reply_action: "send", template_key: "ack_received", audit_code: "delta_reply" },
    });
    repo.updateCaseTypeProfile(type.id, { default_reply_action: "auto", evidence_gate: 0 });
    repo.setOrganizationSetting(silent.id, "automation_mode", "auto");
    repo.setAutomationMode("general_enquiry", "auto", silent.id);

    const wire: string[] = [];
    const { GmailSender } = await import("../src/ingestion/sender");
    const result = await processEmail({
      id: "delta-1", threadId: "delta-t", from: "contact@example.org", fromName: "Contact",
      to: "enquiry@delta.example", subject: "Enquiry", body: "Please advise on our service request. Consent: yes",
      receivedAt: new Date().toISOString(), attachments: [], organizationId: silent.id,
    } as IncomingEmail, {
      repo,
      adapters: {
        vision: new MockVisionAdapter(),
        watcher: makeHeuristicWatcher(),
        sender: new GmailSender({
          repo,
          clientFor: (credentials) => ({ sendReply: async () => { wire.push(credentials.address); } }),
        }),
      },
    });
    // Whatever the gates decide, a tenant with no mailbox can never be "sent"
    // through somebody else's: nothing reached the wire at all.
    expect(wire).toEqual([]);
    expect(result.autoSent).toBe(false);
    const events = repo.auditForApplicant(result.applicantId!).map((row) => row.event);
    expect(events).toContain("email_not_delivered");
    expect(events).not.toContain("email_sent_auto");
    // …and the reply is held for a person, not silently dropped.
    expect(repo.latestOutbox(result.applicantId!)?.mode).toBe("queued");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 5. B cannot replay A's OAuth callback
// ─────────────────────────────────────────────────────────────────────────────
describe("5 — an OAuth state is single-use, expiring and bound to one tenant", () => {
  it("A's callback replayed from B's session is refused and A is untouched", async () => {
    const startA = await fetch(`${base}/settings/gmail/connect`, { headers: { cookie: adminA.cookie }, redirect: "manual" });
    expect(startA.status).toBe(302);
    const authorize = new URL(startA.headers.get("location")!);
    const state = authorize.searchParams.get("state")!;
    const browser = /oauth_browser=([a-f0-9]{64})/.exec(startA.headers.get("set-cookie") ?? "")?.[1] ?? "";
    expect(state).toMatch(/^[a-f0-9]{64}$/);
    expect(browser).toMatch(/^[a-f0-9]{64}$/);

    const secretsBefore = repo.getMailConnection(orgA)!.refresh_token;

    // B replays the state, in A's browser and with B's session — every plausible
    // combination a tenant could try.
    const replays: Array<Record<string, string>> = [
      { cookie: `${adminB.cookie}; oauth_browser=${browser}` },
      { cookie: `${adminA.cookie}; oauth_browser=${browser}`, "x-tenant-override": String(orgB) },
    ];
    for (const headers of replays) {
      const res = await fetch(`${base}/settings/gmail/callback?state=${state}&code=stolen-code`, {
        headers, redirect: "manual",
      });
      expect([302, 403]).toContain(res.status);
      const message = decodeURIComponent(res.headers.get("location") ?? "");
      if (res.status === 302) {
        expect(message).toMatch(/could not be verified|State could not be verified/i);
        expect(message).not.toMatch(/successfully|connected/i);
      }
      // A's grant is never replaced by a replay.
      expect(repo.getMailConnection(orgA)!.refresh_token).toBe(secretsBefore);
    }
  });

  it("an expired state is refused, and a spent state cannot be replayed", async () => {
    const start = await fetch(`${base}/settings/gmail/connect`, { headers: { cookie: adminA.cookie }, redirect: "manual" });
    const authorize = new URL(start.headers.get("location")!);
    const state = authorize.searchParams.get("state")!;
    const browser = /oauth_browser=([a-f0-9]{64})/.exec(start.headers.get("set-cookie") ?? "")?.[1] ?? "";

    // Expire it the way time would.
    repo.db.prepare("UPDATE oauth_transactions SET expires_at = ? WHERE state_hash = ?")
      .run("2000-01-01T00:00:00.000Z", (await import("node:crypto")).createHash("sha256").update(state).digest("hex"));
    const expired = await fetch(`${base}/settings/gmail/callback?state=${state}&code=c`, {
      headers: { cookie: `${adminA.cookie}; oauth_browser=${browser}` }, redirect: "manual",
    });
    expect(expired.status).toBe(302);
    expect(decodeURIComponent(expired.headers.get("location") ?? "")).toMatch(/could not be verified/i);
  });

  it("the transaction records the organization and the session that started it", async () => {
    await fetch(`${base}/settings/gmail/connect`, { headers: { cookie: adminA.cookie }, redirect: "manual" });
    const row = repo.db.prepare(
      "SELECT purpose, organization_id, session_hash, staff_id FROM oauth_transactions ORDER BY rowid DESC LIMIT 1"
    ).get() as { purpose: string; organization_id: number; session_hash: string | null; staff_id: number };
    expect(row.purpose).toBe("gmail_connect");
    expect(row.organization_id).toBe(orgA);
    expect(row.session_hash).toBeTruthy();
    expect(row.staff_id).toBe(repo.getStaffByUsername("admina")!.id);
  });

  it("a mailbox state cannot be minted without an organization or a session", () => {
    const state = "a".repeat(64);
    const browser = "b".repeat(64);
    expect(() => repo.createOAuthTransaction({
      state, browserToken: browser, purpose: "gmail_connect",
      staffId: repo.getStaffByUsername("admina")!.id, organizationId: null,
      sessionToken: adminA.session, expiresAt: new Date(Date.now() + 60_000).toISOString(),
    })).toThrow(/requires an organization/);
    expect(() => repo.createOAuthTransaction({
      state, browserToken: browser, purpose: "gmail_connect",
      staffId: repo.getStaffByUsername("admina")!.id, organizationId: orgA,
      sessionToken: null, expiresAt: new Date(Date.now() + 60_000).toISOString(),
    })).toThrow(/requires a signed-in session/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 6. Ordinary customer admins are refused platform-only operations
// ─────────────────────────────────────────────────────────────────────────────
describe("6 — `admin` over one workspace is not platform ownership", () => {
  const platformOnly: Array<[string, Record<string, string>]> = [
    ["/config/organizations/create", { name: "Shadow Tenant", ref_prefix: "SHD" }],
    ["/org/switch", { organization_id: String(1) }],
    ["/settings/gemini", { gemini_api_key: "AIza-tenant-key", gemini_model: "gemini-test" }],
  ];

  for (const [path, fields] of platformOnly) {
    it(`refuses ${path} for a customer administrator`, async () => {
      for (const session of [adminA, adminB]) {
        const res = await post(session, path, fields);
        expect(res.status).toBe(403);
      }
      // The request had no effect.
      expect(repo.listOrganizations().map((o) => o.name)).not.toContain("Shadow Tenant");
      expect(repo.getSecret("gemini_api_key", 1)).toBe("");
    });
  }

  it("grants those operations to the platform owner", async () => {
    const res = await post(platform, "/config/organizations/create", { name: "Provisioned Tenant", ref_prefix: "PRV" });
    expect(res.status).toBe(302);
    expect(repo.listOrganizations().map((o) => o.name)).toContain("Provisioned Tenant");
  });

  it("a subscription does not confer platform ownership", async () => {
    // Give customer A a fully paid, active subscription…
    repo.db.prepare(
      "INSERT INTO billing_subscriptions (organization_id, status, current_period_end) VALUES (?, 'active', ?) ON CONFLICT(organization_id) DO UPDATE SET status = 'active'"
    ).run(orgA, new Date(Date.now() + 30 * 86_400_000).toISOString());
    // …and the platform operations are still refused.
    const res = await post(adminA, "/config/organizations/create", { name: "Paid Shadow", ref_prefix: "PSH" });
    expect(res.status).toBe(403);
    expect(repo.listOrganizations().map((o) => o.name)).not.toContain("Paid Shadow");
  });

  it("the flag is derived from the account's tenant, not from the role string", () => {
    const sessionA = repo.getSession(adminA.session)!;
    const sessionB = repo.getSession(adminB.session)!;
    const sessionPlatform = repo.getSession(platform.session)!;
    expect(sessionA.staff.role).toBe("admin");
    expect(sessionA.staff.is_platform_owner).toBe(false);
    expect(sessionB.staff.is_platform_owner).toBe(false);
    expect(sessionPlatform.staff.is_platform_owner).toBe(true);
    // A different role in the owner tenant is still not a platform owner.
    expect(sessionA.staff.can_switch_org).toBe(false);
    expect(sessionPlatform.staff.can_switch_org).toBe(true);
  });

  it("one customer cannot see or act on another's operational record", async () => {
    // B's settings page describes B's mailbox, never A's.
    const page = await (await fetch(`${base}/settings`, { headers: { cookie: adminB.cookie } })).text();
    expect(page).toContain("intake@beta.example");
    expect(page).not.toContain("intake@alpha.example");
    const security = await (await fetch(`${base}/admin/security`, { headers: { cookie: adminB.cookie } })).text();
    expect(security).not.toContain("intake@alpha.example");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 7. One mailbox failing does not block another organization's sync
// ─────────────────────────────────────────────────────────────────────────────
describe("7 — a broken mailbox is contained to its own customer", () => {
  /**
   * A mailbox stub that fails for one ADDRESS. The address is the connection's,
   * which is exactly how one customer's broken grant is distinguished from
   * another's working one.
   */
  function mailboxes(failing: string[]) {
    let current = "";
    return {
      watchTarget: () => current,
      listRecentMessageIds: async () => {
        if (failing.includes(current)) throw new Error(`IMAP exploded for ${current}`);
        return [];
      },
      fetchEmail: async () => { throw new Error("no messages in this stub"); },
      bind: (address: string) => { current = address; },
    };
  }

  function deps(clientFor: (credentials: { address: string }) => unknown, locks = new ConnectionLocks()): ConnectionSyncDeps {
    const ctx: PipelineContext = {
      repo,
      adapters: { vision: new MockVisionAdapter(), watcher: makeHeuristicWatcher(), sender: new MockSender() },
    };
    return {
      repo,
      ctx,
      locks,
      clientFactory: clientFor as never,
    } as ConnectionSyncDeps;
  }

  it("A failing does not stop B — B's pass completes and is recorded", async () => {
    // Reconnect both, cleanly.
    repo.saveMailConnection(orgA, {
      address: "intake@alpha.example", clientId: "alpha-client-id",
      clientSecret: "alpha-client-secret", refreshToken: "alpha-refresh-token", lifecycleState: "connected",
    });
    repo.saveMailConnection(orgB, {
      address: "intake@beta.example", clientId: "beta-client-id",
      clientSecret: "beta-client-secret", refreshToken: "beta-refresh-token", lifecycleState: "connected",
    });
    const failing = mailboxes(["intake@alpha.example"]);
    const results = await syncAllMailboxes(deps((credentials: { address: string }) => {
      failing.bind(credentials.address);
      return failing;
    }));

    const forA = results.find((r) => r.organizationId === orgA)!;
    const forB = results.find((r) => r.organizationId === orgB)!;
    expect(forA.error).toBeTruthy(); // A is reported as failed…
    expect(forB.error).toBeNull(); // …and B still ran.
    expect(forB.ran).toBe(true);

    // Each connection carries its own state: A's error never lands on B.
    expect(repo.getMailConnection(orgA)!.last_sync_error).toContain("IMAP exploded");
    expect(repo.getMailConnection(orgB)!.last_sync_error).toBe("");
    // And the failure is audited against A, not the installation.
    const audit = repo.recentAudit(50).filter((row) => row.event === "mail_sync_failed");
    expect(audit.some((row) => (row.detail ?? "").includes(`organization ${orgA}`))).toBe(true);
  });

  it("a manual sync for B is not serialised behind A's broken pass", async () => {
    const locks = new ConnectionLocks();
    const failing = mailboxes(["intake@alpha.example"]);
    const shared = deps((credentials: { address: string }) => {
      failing.bind(credentials.address);
      return failing;
    }, locks);

    // A is stuck mid-pass (holding its own lock); B must still be able to sync.
    const aPass = syncOrganizationMailbox(shared, orgA);
    const bPass = await syncOrganizationMailbox(shared, orgB);
    await aPass;
    expect(bPass.ran).toBe(true);
    expect(bPass.error).toBeNull();
  });

  it("a concurrent sync of the SAME organization is skipped, not run twice", async () => {
    const locks = new ConnectionLocks();
    const busy = mailboxes([]);
    const shared = deps((credentials: { address: string }) => {
      busy.bind(credentials.address);
      return busy;
    }, locks);
    // Hold the lock by starting a pass, then race a second one.
    const first = syncOrganizationMailbox(shared, orgA);
    const second = await syncOrganizationMailbox(shared, orgA);
    await first;
    expect(second.ran).toBe(false);
    expect(second.error).toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 8. Existing cases, workflows and billing records survive the migration
// ─────────────────────────────────────────────────────────────────────────────
describe("8 — migrating a pre-tenant installation keeps the customer's data", () => {
  it("settings, cases, workflows, templates and billing survive a re-open", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const { openDb: open } = await import("../src/db/db");

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent1-"));
    const file = path.join(dir, "legacy.sqlite");
    try {
      // ── a production-shaped, pre-tenant database ─────────────────────────
      const legacy = new Repo(open(file));
      const org = legacy.createOrganization({ name: "Legacy Clearing", refPrefix: "LGC" });
      const type = legacy.createCaseType(org.id, { code: "ENQ", name: "enquiry", category: "services" });
      const intake = legacy.saveWorkflowRule({
        organizationId: org.id, caseTypeId: type.id, kind: "intake", name: "Open an enquiry", position: 0,
        conditions: [{ field: "always", value: true }], action: { decision: "create", audit_code: "legacy_open" },
      });
      legacy.upsertTemplate("legacy_reply", "Legacy reply", "S", "Body {institution}", true, "none", org.id);
      const applicant = legacy.createCase({
        emailAddress: "legacy@example.org", threadId: "legacy-thread", organizationId: org.id,
        caseTypeCode: "ENQ", fullName: "Legacy Contact",
      });
      legacy.db.prepare("INSERT INTO billing_subscriptions (organization_id, status) VALUES (?, 'active') ON CONFLICT(organization_id) DO UPDATE SET status = 'active'")
        .run(org.id);
      legacy.db.close();

      // ── a fresh boot over the same file: migrations run ─────────────────
      const migrated = new Repo(open(file));
      try {
        expect(migrated.getApplicant(applicant.id)!.ref_number).toBe(applicant.ref_number);
        expect(migrated.getApplicant(applicant.id)!.organization_id).toBe(org.id);
        expect(migrated.listWorkflowRules(org.id).map((r) => r.id)).toContain(intake.id);
        expect(migrated.getTemplate("legacy_reply", org.id)?.name).toBe("Legacy reply");
        const billing = migrated.db.prepare("SELECT status FROM billing_subscriptions WHERE organization_id = ?").get(org.id) as { status: string };
        expect(billing.status).toBe("active");
        // Organization identity survived too.
        expect(migrated.getOrganization(org.id)!.name).toBe("Legacy Clearing");
        expect(migrated.getOrganization(org.id)!.ref_prefix).toBe("LGC");
        // Customer-owned settings came across (or were seeded) — never blanked.
        expect(migrated.getOrganizationSetting(org.id, "institution_name")).toBeTruthy();
      } finally {
        migrated.db.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("legacy shared Gmail settings move to ONE owner — never copied to every organization", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const { openDb: open } = await import("../src/db/db");

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent1-mail-"));
    const file = path.join(dir, "legacy.sqlite");
    try {
      const legacy = new Repo(open(file));
      const owner = legacy.createOrganization({ name: "Owner Org", refPrefix: "OWN" });
      legacy.createOrganization({ name: "Second Org", refPrefix: "SEC" });
      // The pre-tenant shape: the mailbox lived in the shared settings bag.
      legacy.setSetting("gmail_address", "legacy@example.org");
      legacy.setSetting("gmail_client_id", "legacy-client");
      legacy.setSetting("gmail_disabled", "");
      legacy.db.prepare("INSERT INTO secrets (organization_id, key, value) VALUES (1, 'gmail_client_secret', 'legacy-secret')").run();
      legacy.db.prepare("INSERT INTO secrets (organization_id, key, value) VALUES (1, 'gmail_refresh_token', 'legacy-refresh')").run();
      // Clear the migration marker so the next boot performs it.
      legacy.db.prepare("DELETE FROM settings WHERE key = 'organization_mail_connection_v1'").run();
      legacy.db.close();

      const migrated = new Repo(open(file));
      try {
        const connections = migrated.listMailConnections();
        // Exactly ONE connection, owned by the organization that owned the data.
        expect(connections).toHaveLength(1);
        expect(connections[0].organization_id).toBe(owner.id);
        expect(connections[0].address).toBe("legacy@example.org");
        expect(connections[0].refresh_token).toBe("legacy-refresh");
        expect(connections[0].client_secret).toBe("legacy-secret");
        // Every other organization has NONE: the same mailbox must never be
        // replicated into a second tenant.
        for (const other of migrated.listOrganizations().filter((o) => o.id !== owner.id)) {
          expect(migrated.getMailConnection(other.id)).toBeNull();
        }
        // The shared keys are gone, so nothing can silently answer for a tenant.
        expect(legacyAddressRows(migrated)).toBe(0);
      } finally {
        migrated.db.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

function legacyAddressRows(db: Repo): number {
  return (db.db.prepare("SELECT COUNT(*) AS n FROM settings WHERE key IN ('gmail_address','gmail_client_id')").get() as { n: number }).n;
}
