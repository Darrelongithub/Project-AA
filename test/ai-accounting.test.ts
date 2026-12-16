import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDb } from "../src/db/db";
import { Repo } from "../src/db/repo";
import { AiCreditLedger } from "../src/ai/credits";
import { createAiRuntime, loadAiDeploymentConfig } from "../src/ai/policy";
import { approvedTerms, ensureIncludedCredits, parseCreditTerms, sha256, usageMonth } from "../src/billing/credit-terms";
import { maintainCredits, resolveCreditHold, runCreditSweep } from "../src/billing/credit-maintenance";
import { admitProcessing, processingUsage } from "../src/billing/processing";
import { alertPolicy, creditAlerts, usageHealth } from "../src/ops/credit-health";
import { platformUsagePanel } from "../src/web/platform-usage";
import { fixtureProduct, fixtureSubscription, task, testCreditEnv } from "./credit-fixtures";
import { topupContext } from "../src/billing/topup-checkout";
import { AiProviderFailure } from "../src/ai/gateway";

let repo: Repo, org: number, staffId: number, ledger: AiCreditLedger, dir: string, file: string;
const policy = { currency: "KES", approved: true, allocationOrder: "expiry_then_included_then_purchased" as const };
function configure(override = {}) {
  const env = testCreditEnv(org, staffId, override);
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
  return env;
}
function configureProcessing(monthlyMessages: number, monthlyAttachments: number) {
  const runtime = JSON.stringify({ version: "synthetic-processing-runtime-v1", mode: "rules-only" });
  vi.stubEnv("PROCESSING_ALLOWANCE_RUNTIME_JSON", runtime);
  vi.stubEnv("PROCESSING_ALLOWANCE_TERMS_JSON", JSON.stringify({
    version: "workspace-processing-v1", approvedAt: "2026-12-16", ownerApproval: "synthetic-owner-approval",
    runtimeSha256: sha256(runtime), monthlyMessages, monthlyAttachments, rolloverMonths: 0, automaticOverage: false,
  }));
}
const at = new Date("2026-12-19T09:00:00Z");
const next = new Date(usageMonth(at, 1));
function operation(operationId: string, owner = org) {
  repo.db.prepare(`INSERT INTO ai_operations(operation_id,organization_id,task,idempotency_key,status,provider,model,pipeline_version,
    prompt_version,actor_kind,input_bytes,max_output_tokens,usage_state,customer_credit_currency,created_at)
    VALUES(?,?,'extract_unresolved_fields',?,'reserved','fixture','m','p','v','workflow',12,5,'unknown','KES',?)`)
    .run(operationId, owner, operationId, at.toISOString());
  return { organizationId: owner, operationId, businessKey: operationId, currency: "KES", now: at, expiresAt: next };
}
function grant(credits: number, businessKey = "seed", expiresAt?: Date) {
  ledger.grant({ organizationId: org, credits, businessKey, sourceType: "included", actor: { kind: "system" }, currency: "KES", expiresAt });
}
function purchase() {
  const service = topupContext(repo.db)!.service;
  const p = fixtureProduct(repo, org, staffId);
  const o = service.createOrder({ organizationId: org, productId: p.id, provider: "paystack", quantity: 1, idempotencyKey: "fixture" });
  service.fulfillVerified({ organizationId: org, orderId: o.id, provider: "paystack", providerReference: o.provider_reference,
    status: "success", amountMinor: o.amount_minor, currency: o.currency, eventId: "test-verified", bodySha256: "f".repeat(64), ledger, paidAt: at });
  return { organizationId: org, purchaseBusinessKey: `topup:paystack:${o.provider_reference}`, currency: "KES",
    providerReference: o.provider_reference, businessKey: "test-refund", reasonCode: "cash_refund" };
}
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "aa-credits-")); file = join(dir, "test.sqlite");
  repo = new Repo(openDb(file)); org = repo.createOrganization({ name: "Fixture" }).id;
  staffId = repo.createStaffAndReturn("owner", "Owner", "x", "admin", org).id;
  repo.setPlatformAdmin(staffId, true);
  fixtureSubscription(repo, org);
  ledger = new AiCreditLedger(repo.db, policy);
  configure();
});
afterEach(() => { repo.db.close(); rmSync(dir, { recursive: true, force: true }); vi.unstubAllEnvs(); });

describe("credit journal and recovery", () => {
  it("four simultaneous writers cannot reserve more than the five-credit lot; crash and reopen safely", async () => {
    grant(5);
    const workers = ["a", "b", "c", "d"].map(id => {
      operation(id);
      const child = fork(join(process.cwd(), "test/credit-worker.ts"), [file, id, String(org)], { execArgv: ["--import", "tsx"] });
      return { child, ready: once(child, "message"), exit: once(child, "exit") };
    });
    try {
      await Promise.all(workers.map(w => w.ready));
      const outcomes = workers.map(({ child }) => { const result = once(child, "message"); child.send("reserve"); return result; });
      expect((await Promise.all(outcomes)).map(([result]) => result).sort()).toEqual(["blocked", "blocked", "blocked", "reserved"]);
      await Promise.all(workers.map(w => w.exit));
    } finally { for (const { child } of workers) if (child.connected) child.kill(); }
    expect(ledger.balance(org)).toMatchObject({ reserved: 3, available: 2 });
    repo.db.prepare(`UPDATE ai_operations SET status='running' WHERE customer_credits_reserved>0`).run();
    repo.db.close(); repo = new Repo(openDb(file)); ledger = new AiCreditLedger(repo.db, policy);
    const future = new Date(Date.now() + 86_400_000);
    maintainCredits(repo.db, future); maintainCredits(repo.db, future);
    expect(ledger.balance(org, future)).toMatchObject({ reserved: 3, available: 2 });
    expect(repo.db.prepare("SELECT status FROM ai_credit_reservations").get()).toEqual({ status: "uncertain" });
    expect(repo.db.pragma("foreign_key_check")).toEqual([]);
    expect(repo.db.pragma("integrity_check", { simple: true })).toBe("ok");
  });

  it("requires every approval, binds the price to the runtime and pins UTC reset independent of subscription renewal", () => {
    const env = configure({ includedCredits: 5 });
    const terms = approvedTerms(loadAiDeploymentConfig())!;
    expect(terms.includedCredits).toBe(5);
    for (const key of ["agent1Contract", "agent3Acceptance", "legalApproval", "providerApproval", "ownerApproval", "includedCredits", "automaticOverage", "rolloverMonths"]) {
      expect(parseCreditTerms(JSON.stringify({ ...terms, [key]: undefined }), env.AI_RUNTIME_POLICY_JSON)).toBeNull();
    }
    expect(parseCreditTerms(env.AI_CREDIT_TERMS_JSON, env.AI_RUNTIME_POLICY_JSON.replace('"customerCredits":3', '"customerCredits":1'))).toBeNull();
    expect(parseCreditTerms(JSON.stringify({ ...terms, automaticOverage: true }), env.AI_RUNTIME_POLICY_JSON)).toBeNull();
    maintainCredits(repo.db, at); maintainCredits(repo.db, at);
    expect(ledger.balance(org, at).includedRemaining).toBe(5);
    expect(() => ensureIncludedCredits(repo.db, ledger, org, { ...terms, includedCredits: 7 }, at)).toThrow(/version/);
    expect(maintainCredits(repo.db, next)).toBe(5);
    expect(maintainCredits(repo.db, next)).toBe(0);
    expect(ledger.balance(org, next)).toMatchObject({ available: 5, includedGranted: 10 });
    expect(() => repo.db.exec("DELETE FROM ai_credit_ledger")).toThrow(/append-only/);
    expect(() => repo.db.exec("UPDATE ai_credit_ledger SET credits_delta=0")).toThrow(/append-only/);
    repo.db.prepare("UPDATE billing_subscriptions SET entitlement_revoked_at=?").run(next.toISOString());
    maintainCredits(repo.db, new Date(usageMonth(next, 1)));
    expect(ledger.balance(org, new Date(usageMonth(next, 1))).available).toBe(0);
  });

  it("rolls over only the approved AI-credit months and enforces processing terms with AI disabled", () => {
    configure({ rolloverMonths: 1, includedCredits: 4, monthlyMessages: 2, monthlyAttachments: 1 });
    configureProcessing(2, 1);
    maintainCredits(repo.db, at); maintainCredits(repo.db, next);
    expect(ledger.balance(org, next).available).toBe(8);
    expect(maintainCredits(repo.db, new Date(usageMonth(next, 1)))).toBe(4);
    admitProcessing(repo.db, org, "m1", 1, at); admitProcessing(repo.db, org, "m1", 1, at);
    expect(() => admitProcessing(repo.db, org, "m2", 1, at)).toThrow(/attachments/);
    admitProcessing(repo.db, org, "template", 0, at);
    expect(() => admitProcessing(repo.db, org, "m3", 0, at)).toThrow(/messages/);
    expect(processingUsage(repo.db, org, at)).toEqual({ messages: 2, attachments: 1 });
    expect(processingUsage(repo.db, org, next)).toEqual({ messages: 0, attachments: 0 });
    expect(ledger.balance(org).used).toBe(0);
  });

  it("sweeps without provider or approval configuration and never invents a grant", async () => {
    for (const key of ["AI_CREDIT_TERMS_JSON", "AI_RUNTIME_POLICY_JSON", "AI_TOPUPS_ENABLED", "AI_TOPUPS_RECONCILE_ONLY"]) vi.stubEnv(key, "");
    await expect(runCreditSweep(repo.db, at)).resolves.toEqual({ expired: 0, payments: { checked: 0, failed: 0 }, alerts: [] });
    expect(ledger.balance(org, at).includedRemaining).toBe(0);
  });

  it("keeps allocation/expiry on split settlement and task refund; partial unused units are released exactly once", () => {
    grant(2, "included", next); purchase();
    const op = operation("doc-one");
    ledger.reserve({ ...op, credits: 7 });
    expect(ledger.reserve({ ...op, credits: 7 }).status).toBe("active");
    expect(ledger.settle({ ...op, credits: 5 })).toMatchObject({ released: 2, settled: 5 });
    expect(ledger.settle({ ...op, credits: 5 }).settled).toBe(5);
    expect(() => ledger.settle({ ...op, credits: 4 })).toThrow(/change/);
    expect(ledger.balance(org, at)).toMatchObject({ includedRemaining: 0, purchasedRemaining: 7, reserved: 0 });
    const refund = { ...op, credits: 3, businessKey: "doc-correction" };
    ledger.refundSettled(refund); ledger.refundSettled(refund);
    expect(ledger.balance(org, at)).toMatchObject({ used: 2, includedRemaining: 2, purchasedRemaining: 8 });
    expect(() => ledger.refundSettled({ ...refund, credits: 4 })).toThrow(/reused/);
    expect(ledger.expireCredits(org, next)).toBe(2);
    expect(ledger.balance(org, next).available).toBe(8);
    expect(ledger.ledger(org).filter(l => l.entry_type === "settle").every(l => l.actor_kind === "workflow" && !l.actor_staff_id)).toBe(true);
  });

  it("reversals against open reservations cannot steal from other lots and expired unused units create no debt", () => {
    const reversal = purchase();
    const op = operation("doc-two");
    ledger.reserve({ ...op, credits: 3 });
    grant(12, "other");
    expect(ledger.reversePurchase({ ...reversal, amountMinor: 2700 }).debt).toBe(0);
    expect(ledger.balance(org, at)).toMatchObject({ paymentHold: true, includedRemaining: 12, available: 0 });
    ledger.settle(op);
    expect(ledger.balance(org, at)).toMatchObject({ reversalDebt: 2, available: -2, includedRemaining: 12 });
    expect(() => ledger.reversePurchase({ ...reversal, businessKey: "over", amountMinor: 301 })).toThrow(/Excess/);
    expect(() => ledger.reversePurchase({ ...reversal, providerReference: "foreign" })).toThrow();
    ledger.refundSettled({ ...op, credits: 3 });
    expect(ledger.expireCredits(org, new Date("2027-05-03"))).toBe(1);
    expect(ledger.reversePurchase({ ...reversal, businessKey: "rest", amountMinor: 300 })).toEqual({ reversed: 0, debt: 0 });
    expect(ledger.balance(org, new Date("2027-05-03")).available).toBe(12);
  });

  it("zero included credits block uncredited work but allow a prepaid purchase through the ledger", async () => {
    configure({ includedCredits: 0 });
    let providerCalls = 0;
    const runtime = createAiRuntime({ db: repo.db, providers: new Map([["test-provider", async () => {
      providerCalls++;
      return { output: "ok" };
    }]]) });
    expect(await runtime.gateway.run(task(org, "no-credit"))).toMatchObject({ status: "queued", reasonCode: "insufficient_credits" });
    expect(providerCalls).toBe(0);
    purchase(); // synthetic verified top-up fixture; no live payment-provider request
    expect((await runtime.gateway.run(task(org, "prepaid-credit"))).status).toBe("succeeded");
    expect(providerCalls).toBe(1);
    expect(runtime.credits.balance(org).includedGranted).toBe(0);
  });

  it("a failed document releases, regeneration has a separate key, missing costs retain the platform budget and require evidence", async () => {
    configure({ includedCredits: 20 });
    let calls = 0;
    const runtime = createAiRuntime({ db: repo.db, providers: new Map([["test-provider", async () => {
      calls++;
      if (calls === 1) throw new AiProviderFailure("rejected", "provider_rejected");
      return { output: calls === 2 ? "invalid" : "ok" };
    }]]) });
    const run = (key: string) => runtime.gateway.run(task(org, key));
    expect((await run("failed")).status).toBe("no_result");
    expect((await run("bad-schema")).status).toBe("no_result");
    const good = await run("generation-1");
    if (good.status !== "succeeded") throw new Error("valid result expected");
    expect((await run("generation-1")).status).toBe("duplicate");
    expect((await run("generation-2")).status).toBe("succeeded");
    expect(calls).toBe(4);
    expect(runtime.credits.balance(org)).toMatchObject({ available: 14, reserved: 0, used: 6 });
    expect(usageHealth(repo.db).unknown).toBe(4);
    expect(await run("generation-3")).toMatchObject({ status: "queued", reasonCode: "provider_spend" });
    const input = { org, staffId, action: "expense" as const, operationId: good.operationId, ticket: "invoice-1", costMinor: 1, currency: "USD" };
    expect(() => resolveCreditHold(repo.db, { ...input, currency: "KES" })).toThrow();
    expect(resolveCreditHold(repo.db, input)).toBe(true);
    expect(resolveCreditHold(repo.db, input)).toBe(false);
    expect(usageHealth(repo.db).unknown).toBe(3);
    const panel = platformUsagePanel(repo.db);
    expect(panel).toContain("Alerts not configured");
    expect(panel).not.toContain("CONTENT-MUST-NOT-APPEAR");
    expect(panel).toContain("fixture-v1");
  });

  it("reconciles timeout only on operator evidence; alerts dedupe, escalate and resolve", async () => {
    configure({ includedCredits: 7 });
    const runtime = createAiRuntime({ db: repo.db, providers: new Map([["test-provider", async () => { throw new Error("timeout"); }]]) });
    const result = await runtime.gateway.run(task(org, "interrupted"));
    if (result.status !== "uncertain") throw new Error("expected uncertain");
    const policy = { unknownCosts: 1, agedMinutes: 10, paymentFailures: 1, pendingMinutes: 5, escalateMinutes: 10, repeatMinutes: 30 };
    const now = new Date();
    expect(alertPolicy("{broken")).toBeNull();
    expect(creditAlerts(repo.db, now, policy)).toEqual([{ code: "unknown_costs", severity: "warning", count: 1 }]);
    expect(creditAlerts(repo.db, now, policy)).toEqual([]);
    const later = new Date(now.getTime() + 11 * 60_000);
    maintainCredits(repo.db, later);
    expect(creditAlerts(repo.db, later, policy).map(a => a.severity)).toEqual(["critical", "warning"]);
    expect(ledger.balance(org).reserved).toBe(3);
    const input = { staffId, org, ticket: "no-output-verified", action: "no_result" as const, operationId: result.operationId };
    expect(() => resolveCreditHold(repo.db, { ...input, org: org + 1 })).toThrow();
    const worker = repo.createStaffAndReturn("worker", "Worker", "x", "user", org).id;
    expect(() => resolveCreditHold(repo.db, { ...input, staffId: worker })).toThrow();
    expect(resolveCreditHold(repo.db, input)).toBe(true);
    expect(ledger.balance(org)).toMatchObject({ reserved: 0, used: 0 });
    expect(usageHealth(repo.db).unknown).toBe(1);
    expect(creditAlerts(repo.db, later, policy)).toEqual([{ code: "aged_holds", severity: "resolved", count: 0 }]);
  });
});
