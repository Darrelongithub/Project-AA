/**
 * Regression checks for Gemini adapter lifecycle and reverse-proxy OAuth UI.
 * The adapter lifecycle test supplies a test-only, explicitly approved AI
 * runtime policy: a saved credential alone is intentionally insufficient to
 * enable provider work in normal deployments.
 *
 * AUX-1 checks that Google's OAuth error_description is surfaced with a hint.
 * AUX-2 checks that a public plain-http redirect URI behind a proxy is clearly
 * identified and points admins to the configured Public base URL.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as http from "node:http";
import { createHash } from "node:crypto";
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
let ctx: PipelineContext;
let cookie = "";
let originalMode: string | undefined;
let originalAiRuntimePolicy: string | undefined;
/** The signed-in admin's session token, lifted from the session cookie: the
 *  Gmail OAuth state is bound to BOTH the organization and the session. */
let adminSessionToken = "";

function approvedVisionRuntimePolicy(): string {
  const visionTask = {
    provider: "gemini", model: "gemini-3.8-flash", promptVersion: "bughunt-vision-v1", pipelineVersion: "bughunt-pipeline-v1",
    customerCredits: 1, customerCreditCurrency: "KES", providerCurrency: "KES", worstCaseCostMinor: 10,
    maxInputBytes: 2_000_000, maxOutputTokens: 200, timeoutMs: 5_000,
  };
  return JSON.stringify({
    policy: {
      enabled: true, ownerApproved: true, providerPricesVerified: true, providerBudgetCurrency: "KES",
      maxProviderRequestsPerDay: 20, maxProviderRequestsPerOrganizationPerDay: 10,
      maxInputBytesPerDay: 20_000_000, maxOutputTokensPerDay: 10_000,
      maxConcurrentGlobal: 10, maxConcurrentPerOrganization: 5, maxDailyProviderSpendMinor: 10_000,
      tasks: { extract_unresolved_fields: visionTask },
    },
    creditPolicy: { approved: true, allocationOrder: "expiry_then_included_then_purchased", currency: "KES" },
    providerPolicies: {
      gemini: { approved: true, purpose: "synthetic HTTP-boundary vision test", effectiveDate: "2026-12-12", termsVersion: "synthetic-test-v1", zeroDataRetention: true },
    },
  });
}

beforeEach(() => {
  originalMode = process.env.MODE;
  originalAiRuntimePolicy = process.env.AI_RUNTIME_POLICY_JSON;
  process.env.MODE = "live";
  process.env.AI_RUNTIME_POLICY_JSON = approvedVisionRuntimePolicy();
  repo = new Repo(openDb(":memory:"));
  seedDefaults(repo);
  // The installation has a tenant before anybody signs in — its own first-run
  // step created it. Every organization-bound credential below belongs to it.
  repo.createOrganization({ name: "Example Service Cooperative", refPrefix: "ORG" });
  repo.createStaff("admin", "System Administrator", hashPassword("admin123"), "admin");
});

afterEach(async () => {
  if (server?.listening) await new Promise<void>((resolve, reject) => server!.close((error) => error ? reject(error) : resolve()));
  server = undefined;
  if (originalMode === undefined) delete process.env.MODE;
  else process.env.MODE = originalMode;
  if (originalAiRuntimePolicy === undefined) delete process.env.AI_RUNTIME_POLICY_JSON;
  else process.env.AI_RUNTIME_POLICY_JSON = originalAiRuntimePolicy;
});

async function startServer(): Promise<{ csrf: string }> {
  ctx = { repo, adapters: { vision: null as never, watcher: null as never, sender: new MockSender() } };
  const app = createApp({ repo, ctx });
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  // The model credential is a platform capability now, so the operator flag is
  // what the settings route checks — not "organization 1".
  repo.setPlatformAdmin(repo.getStaffByUsername("admin")!.id, true);
  const { cookie: c, csrf } = await webLogin(base, "admin", "admin123");
  cookie = c;
  adminSessionToken = /(?:^|;\s*)sid=([^;]+)/.exec(c)?.[1] ?? "";
  return { csrf };
}

/** GET with an arbitrary Host header — simulates a reverse proxy. */
function rawGet(path: string, hostHeader: string): Promise<{ status: number; html: string }> {
  return new Promise((resolve) => {
    const req = http.get(
      { host: "127.0.0.1", port: Number(base.split(":")[2]), path, headers: { cookie, host: hostHeader, "user-agent": "probe" } },
      (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, html: body }));
      }
    );
    req.on("error", (e) => resolve({ status: -1, html: String(e) }));
  });
}

describe("N1 — clearing a saved Gemini key deactivates its live adapter", () => {
  it("boots a live vision adapter only with a saved key and an approved policy", async () => {
    repo.setSecret("gemini_api_key", "AIzaFAKE-KEY", 1);
    await startServer();
    // A saved key plus this explicit test-only policy constructs a gateway-backed adapter.
    expect(ctx.adapters.aiRuntime?.config.enabled).toBe(true);
    expect(ctx.adapters.vision.constructor.name).toBe("BudgetedVisionAdapter");
  });

  it("clearing the key rebuilds the adapter registry without Gemini", async () => {
    repo.setSecret("gemini_api_key", "AIzaFAKE-KEY", 1);
    const { csrf } = await startServer();
    expect(ctx.adapters.vision.constructor.name).toBe("BudgetedVisionAdapter");

    // Admin removes the key through the real settings route.
    const res = await fetch(`${base}/settings/gemini`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie },
      body: `clear=1&_csrf=${encodeURIComponent(csrf)}`,
      redirect: "manual",
    });
    expect(res.status).toBe(302);
    expect(repo.getSecret("gemini_api_key", 1)).toBe("");

    // Clearing the credential rebuilds the registry and returns extraction
    // to the local mock adapter; no stale provider object remains attached.
    expect(ctx.adapters.vision.constructor.name).toBe("MockVisionAdapter");

    // Watcher checks are deterministic in both states and never make a Gemini
    // call; they can only flag or downgrade a case.
    const w = await ctx.adapters.watcher({
      applicantEmail: "jane.doe@example.org",
      subject: "My documents",
      docs: [
        {
          document_type: "academic_cert",
          extraction_method: "pdf_text",
          confidence: "high",
          name: "JANE DOE",
          textExcerpt: "Kenya Certificate of Secondary Education — certificate of achievement",
        },
      ],
    });
    expect(w.source).toBe("heuristic");
    expect(w.flagged).toBe(false);
  });
});

describe("AUX-1 — the OAuth callback must surface Google's error_description", () => {
  it("shows the description (and a hint), not just the opaque code", async () => {
    await startServer();
    const state = "a".repeat(64);
    const browserToken = "b".repeat(64);
    repo.createOAuthTransaction({ state, browserToken, purpose: "gmail_connect", staffId: repo.getStaffByUsername("admin")!.id, organizationId: 1, sessionToken: adminSessionToken, expiresAt: new Date(Date.now() + 60_000).toISOString() });

    const res = await fetch(
      `${base}/settings/gmail/callback?state=${state}&error=access_denied&error_description=${encodeURIComponent("User denied the request")}`,
      { headers: { cookie: `${cookie}; oauth_browser=${browserToken}` }, redirect: "manual" }
    );
    expect(res.status).toBe(302);
    const msg = new URL(res.headers.get("location")!, base).searchParams.get("msg") ?? "";
    expect(msg).toContain("access_denied");
    // RED before the fix: the description was discarded.
    expect(msg).toContain("User denied the request");
    expect(repo.db.prepare("SELECT COUNT(*) AS n FROM oauth_transactions WHERE state_hash = ?").get(createHash("sha256").update(state).digest("hex"))).toEqual({ n: 0 }); // state consumed
  });

  it("hint for redirect_uri_mismatch points at the registered URI", async () => {
    await startServer();
    const state = "c".repeat(64);
    const browserToken = "d".repeat(64);
    repo.createOAuthTransaction({ state, browserToken, purpose: "gmail_connect", staffId: repo.getStaffByUsername("admin")!.id, organizationId: 1, sessionToken: adminSessionToken, expiresAt: new Date(Date.now() + 60_000).toISOString() });

    const res = await fetch(`${base}/settings/gmail/callback?state=${state}&error=redirect_uri_mismatch`, {
      headers: { cookie: `${cookie}; oauth_browser=${browserToken}` },
      redirect: "manual",
    });
    const msg = new URL(res.headers.get("location")!, base).searchParams.get("msg") ?? "";
    expect(msg).toContain("redirect_uri_mismatch");
    // RED before the fix: no hint at all.
    expect(msg.toLowerCase()).toContain("byte-for-byte");
  });
});

describe("AUX-2 — behind a proxy, the settings page must warn about the un-registerable http:// URI", () => {
  it("warns when the computed redirect URI is plain-http on a public host", async () => {
    await startServer();
    // Reverse proxy in front: public Host header, plain http hop, no base URL.
    const { html } = await rawGet("/settings", "intake.example.org");
    // The (broken) URI is what the app would actually send to Google:
    expect(html).toContain("http://intake.example.org/settings/gmail/callback");
    // RED before the fix: no warning, no pointer at the escape hatch.
    expect(html).toMatch(/behind a proxy/i);
    expect(html).toMatch(/Public base URL/i);
  });

  it("no warning once the public base URL is set (and the URI is https)", async () => {
    await startServer();
    repo.setSetting("gmail_public_base_url", "https://intake.example.org");
    const { html } = await rawGet("/settings", "intake.example.org");
    expect(html).not.toMatch(/behind a proxy/i);
    expect(html).toContain("https://intake.example.org/settings/gmail/callback");
  });

  it("no warning for a plain local (loopback) deployment", async () => {
    await startServer();
    const { html } = await rawGet("/settings", "localhost");
    expect(html).not.toMatch(/behind a proxy/i);
  });
});
