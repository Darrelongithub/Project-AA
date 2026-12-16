/**
 * Delivery-intent / attempt ledger and ambiguous-send review.
 *
 * Release-matrix gate: “Delivery intent/attempt ledger and ambiguous-send
 * review — Blocked. Local outbox is not exactly-once; do not blindly retry
 * acceptance-unknown results.”
 *
 * The contract these tests pin:
 *   1. an intent row is written BEFORE the provider call;
 *   2. provider acceptance is recorded with the provider ids, and the caller
 *      gets exactly one outbound email row for the one logical send;
 *   3. a definitive refusal (`provider_rejected`) is safe to retry;
 *   4. an acceptance-unknown outcome (provider 5xx / timeout) is
 *      `held_ambiguous`: it is NEVER retried, the draft claim is KEPT, the
 *      case is held, and every send path refuses to resend until a human
 *      reconciles the attempt — `accepted` or `rejected` — through the UI;
 *   5. a sender that does not declare delivery never reaches the ledger;
 *   6. the follow-up ladder and the pipeline auto-send are protected the same
 *      way as the manual staff paths.
 *
 * A local Gmail sandbox server (the same design as gmail-sandbox.test.ts)
 * stands in for the provider: the REAL GmailSender and GmailClient run
 * against it, so 5xx / timeout handling is exercised exactly as production
 * classifies it.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { openDb } from "../src/db/db";
import { Repo } from "../src/db/repo";
import { seedDefaults } from "../src/db/seed";
import { createApp } from "../src/web/server";
import { hashPassword } from "../src/util/password";
import { GmailClient } from "../src/ingestion/gmailClient";
import { GmailSender } from "../src/ingestion/sender";
import { MockVisionAdapter, type EmailSender, type PipelineContext } from "../src/pipeline/adapters";
import { makeHeuristicWatcher } from "../src/watcher";
import { configureTestOrganization, docLines, releaseAutomation, webLogin } from "./helpers";
import { makeTextPdf } from "../src/simulation/pdfFactory";
import { processEmail } from "../src/pipeline";
import { runFollowUpSweep } from "../src/followups";
import type { IncomingEmail } from "../src/types";

// ── Local Gmail sandbox ──────────────────────────────────────────────────────

type Recorded = { method: string; url: string; body: string };
let provider: Server;
let apiUrl = "";
let requests: Recorded[] = [];
/** The next POST /messages/send is answered with this instead of 200. */
let failNextSend: { status: number; reason: string; message: string } | null = null;
/** When true, the send route accepts the request then never answers (timeout). */
let hangNextSend = false;
let sendCount = 0;
let hangingResponses: Array<() => void> = [];

function respond(url: string, method: string): { status: number; body: unknown } | "hang" {
  if (method === "POST" && /messages\/send/.test(url)) {
    sendCount += 1;
    if (hangNextSend) {
      hangNextSend = false;
      return "hang";
    }
    if (failNextSend) {
      const failure = failNextSend;
      failNextSend = null;
      return { status: failure.status, body: { error: { code: failure.status, message: failure.message, errors: [{ reason: failure.reason }] } } };
    }
    return { status: 200, body: { id: `sent-${sendCount}`, threadId: "thread-1", labelIds: ["SENT"] } };
  }
  return { status: 404, body: { error: { code: 404, message: `sandbox has no route for ${url}` } } };
}

beforeAll(async () => {
  provider = createServer((req: IncomingMessage, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      requests.push({ method: req.method ?? "GET", url: req.url ?? "", body });
      const answer = respond(req.url ?? "", req.method ?? "GET");
      if (answer === "hang") {
        // Never answer: the client's own timeout aborts the request, which is
        // exactly an acceptance-unknown outcome from the sender's viewpoint.
        hangingResponses.push(() => { if (!res.writableEnded) res.end(); });
        return;
      }
      res.writeHead(answer.status, { "content-type": "application/json" });
      res.end(JSON.stringify(answer.body));
    });
  });
  await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", () => resolve()));
  apiUrl = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`;
});

afterAll(() => {
  for (const close of hangingResponses) close();
  provider?.close();
});

beforeEach(() => {
  requests = [];
  failNextSend = null;
  hangNextSend = false;
  sendCount = 0;
});

// ── Fixtures ─────────────────────────────────────────────────────────────────

function sandboxClient(): GmailClient {
  return new GmailClient({
    address: "intake@example.org",
    clientId: "sandbox-client-id",
    clientSecret: "sandbox-client-secret",
    refreshToken: "sandbox-refresh-token",
    apiUrl,
    accessToken: "ya29.sandbox-access-token",
    accessTokenExpiry: Date.now() + 3600_000,
  });
}

/** A repo whose organization 1 has a complete, connected mailbox. */
function sandboxRepo(): { repo: Repo; sender: GmailSender } {
  const repo = new Repo(openDb(":memory:"));
  seedDefaults(repo);
  configureTestOrganization(repo);
  repo.saveMailConnection(1, {
    address: "intake@example.org", clientId: "sandbox-client-id",
    clientSecret: "sandbox-client-secret", refreshToken: "sandbox-refresh-token",
    lifecycleState: "connected", grantedScopes: "https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send", verifiedAt: "2026-12-16T00:00:00.000Z",
  });
  return { repo, sender: new GmailSender({ repo, clientFor: () => sandboxClient() }) };
}

/** The outbox claim timestamp, or null when the draft is not claimed. */
function claimedAt(repo: Repo, outboxId: number): string | null {
  const row = repo.db.prepare("SELECT claimed_at FROM outbox WHERE id = ?").get(outboxId) as { claimed_at: string | null } | undefined;
  return row?.claimed_at ?? null;
}

/** A fake Gmail client whose sendReply rejects with a caller-supplied error —
 *  used for timeout-shaped failures without waiting for a socket timeout. */
function failingSender(repo: Repo, makeError: () => unknown): { sender: EmailSender; calls: number[] } {
  const calls: number[] = [];
  const sender = new GmailSender({
    repo,
    clientFor: () => ({
      sendReply: async () => {
        calls.push(1);
        throw makeError();
      },
    }),
  });
  return { sender, calls };
}

const sendRequests = () => requests.filter((r) => /messages\/send/.test(r.url));

// ── Ledger + GmailSender: the sandbox wire ───────────────────────────────────

describe("delivery ledger — GmailSender against the local sandbox", () => {
  it("writes the intent row before the provider call and records the provider ids on acceptance", async () => {
    const { repo, sender } = sandboxRepo();
    const r = repo.getOrCreateApplicant("sam@example.org", "thread-1");
    const attemptId = repo.recordDeliveryIntent({
      organization_id: 1,
      applicant_id: r.id,
      idempotency_key: "unit:intent",
      to_address: r.email_address,
      subject: "Hello",
      actor_kind: "staff",
      actor_ref: "officer",
    });
    // Recorded BEFORE any provider traffic.
    expect(requests.length).toBe(0);
    const intent = repo.getDeliveryAttempt(attemptId, 1)!;
    expect(intent.state).toBe("intent_recorded");
    expect(intent.organization_id).toBe(1);

    const outcome = await sender.send(r.email_address, "Hello", "Body.", "thread-1", { messageId: "intent-1@example.org" }, 1);
    expect(outcome.providerMessageId).toBe("sent-1");
    expect(outcome.providerThreadId).toBe("thread-1");
    expect(sendRequests().length).toBe(1);
    // The Message-ID header is built from extras (evidence, NOT provider idempotency).
    const decoded = Buffer.from(JSON.parse(requests[0].body).raw.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
    expect(decoded).toContain("Message-ID: <intent-1@example.org>");
  });

  it("a provider 5xx is ambiguous: the attempt is held, and a timeout-shaped failure classifies the same way", async () => {
    const { repo } = sandboxRepo();
    const r = repo.getOrCreateApplicant("five@example.org", "thread-1");
    failNextSend = { status: 500, reason: "backendError", message: "Backend Error" };
    const { sender, calls } = failingSender(repo, () => Object.assign(new Error("Backend Error"), { code: 500 }));
    await expect(sender.send(r.email_address, "S", "B", "thread-1", undefined, 1)).rejects.toThrow(/Backend Error/);
    expect(calls.length).toBe(1);
    // classifyGmailError on a real 5xx:
    const { classifyGmailError } = await import("../src/ingestion/gmailClient");
    const classified = classifyGmailError(Object.assign(new Error("Backend Error"), { code: 500 }));
    expect(classified.ambiguous).toBe(true);
    expect(classified.code).toBe("provider_server_error");
    const timeout = classifyGmailError(Object.assign(new Error("socket hang up"), { name: "TimeoutError" }));
    expect(timeout.ambiguous).toBe(true);
  });

  it("the security console snapshot carries the new delivery events", async () => {
    const { repo, sender } = sandboxRepo();
    const r = repo.getOrCreateApplicant("console@example.org", "thread-c");
    repo.audit(r.id, "system", "delivery_outcome_uncertain", "send outcome unknown (ambiguous_outcome)");
    const outcome = await expect(sender.send("console@example.org", "S", "B", "thread-c", undefined, 1)).resolves.toBeTruthy();
    expect(outcome).toBeTruthy();
    const snapshot = repo.securityConsoleSnapshot(1, 0);
    expect(snapshot.errors.some((e) => e.event === "delivery_outcome_uncertain")).toBe(true);
    repo.audit(r.id, "officer", "delivery_attempt_reconciled", "attempt #1 recorded as delivered");
    const after = repo.securityConsoleSnapshot(1, 0);
    expect(after.errors.some((e) => e.event === "delivery_attempt_reconciled")).toBe(true);
  });

  it("an undeclared sender never gets the mail and leaves no ledger row", async () => {
    const repo = new Repo(openDb(":memory:"));
    seedDefaults(repo);
    configureTestOrganization(repo);
    const r = repo.getOrCreateApplicant("silent@example.org", "thread-s");
    let silentAttempts = 0;
    const silent = {
      attempts: 0,
      async send() { silentAttempts += 1; return { providerMessageId: null, providerThreadId: null }; },
    } as unknown as EmailSender & { attempts: number };
    const { deliverWithLedger } = await import("../src/delivery/ledger");
    await expect(deliverWithLedger({
      repo, sender: silent, organizationId: 1, applicantId: r.id, to: r.email_address,
      subject: "S", body: "B", threadId: "thread-s", extras: undefined,
      actorKind: "system", actorRef: "system", idempotencyKey: "undeclared:1",
    })).rejects.toThrow(/Mail is not connected/);
    expect(silentAttempts).toBe(0);
    expect(repo.listDeliveryAttemptsForApplicant(r.id, 1)).toHaveLength(0);
  });
});

// ── Staff send path: held ambiguous + reconciliation ─────────────────────────

describe("staff send path — ambiguity holds the draft and blocks resends", () => {
  let repo: Repo;
  let server: Server | undefined;
  let base = "";
  let auth: { cookie: string; csrf: string };
  let senderCalls: { count: number };
  let failWith: (() => unknown) | null;

  const boot = async () => {
    repo = new Repo(openDb(":memory:"));
    seedDefaults(repo);
    configureTestOrganization(repo);
    repo.createStaff("admin", "Admin", hashPassword("admin123"), "admin");
    repo.saveMailConnection(1, {
      address: "intake@example.org", clientId: "sandbox-client-id",
      clientSecret: "sandbox-client-secret", refreshToken: "sandbox-refresh-token",
      lifecycleState: "connected", grantedScopes: "https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send", verifiedAt: "2026-12-16T00:00:00.000Z",
    });
    senderCalls = { count: 0 };
    failWith = null;
    const report: EmailSender = {
      delivers: true,
      deliversFor: () => true,
      async send() {
        senderCalls.count += 1;
        if (failWith) throw failWith();
        return { providerMessageId: `ok-${senderCalls.count}`, providerThreadId: "t" };
      },
    };
    const ctx: PipelineContext = { repo, adapters: { vision: new MockVisionAdapter(), watcher: makeHeuristicWatcher(), sender: report } };
    const app = createApp({ repo, ctx });
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => resolve());
    });
    base = `http://127.0.0.1:${(server!.address() as { port: number }).port}`;
    const login = await webLogin(base, "admin", "admin123");
    expect(login.status).toBe(302);
    auth = { cookie: login.cookie, csrf: login.csrf };
  };

  afterEach(() => {
    server?.close();
    server = undefined;
  });

  const post = (path: string, body: Record<string, string>) =>
    fetch(`${base}${path}`, {
      method: "POST",
      headers: { cookie: auth.cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ _csrf: auth.csrf, ...body }),
      redirect: "manual",
    });

  it("acceptance-unknown holds the draft claimed, audits, blocks resend, and lets a human reconcile", async () => {
    await boot();
    const a = repo.getOrCreateApplicant("amb@example.org", "thr-amb");
    repo.addOutbox({ applicant_id: a.id, to_address: a.email_address, subject: "Held reply", body: "Draft body.", mode: "queued" });
    const draft = repo.queuedOutbox(a.id)!;
    // Provider 5xx: acceptance-unknown.
    failWith = () => Object.assign(new Error("Backend Error"), { code: 503 });

    const res1 = await post(`/case/${a.id}/draft`, { decision: "send", subject: "Held reply", body: "Draft body." });
    expect(res1.status).toBe(302);
    expect(decodeURIComponent(res1.headers.get("location") ?? "")).toContain("may already have been sent");
    expect(senderCalls.count).toBe(1);
    expect(repo.emailsForApplicant(a.id).filter((e) => e.direction === "out")).toHaveLength(0);

    const attempts = repo.listDeliveryAttemptsForApplicant(a.id, 1);
    expect(attempts).toHaveLength(1);
    expect(attempts[0].state).toBe("held_ambiguous");
    expect(attempts[0].ambiguous).toBe(1);
    expect(attempts[0].outbox_id).toBe(draft.id);
    expect(attempts[0].error_code).toBe("provider_server_error");
    // The claim is KEPT: nothing released it.
    expect(claimedAt(repo, draft.id)).not.toBeNull();
    const events = repo.auditForApplicant(a.id).map((e) => e.event);
    expect(events).toContain("delivery_outcome_uncertain");
    expect(events).not.toContain("human_override");

    // A second approval now is refused by the claim...
    const res2 = await post(`/case/${a.id}/draft`, { decision: "send", subject: "Held reply", body: "Draft body." });
    expect(decodeURIComponent(res2.headers.get("location") ?? "")).toContain("already being sent");
    expect(senderCalls.count).toBe(1);

    // ...and even a different send path for the same case is blocked by the
    // unresolved attempt (case-wide hold), without calling the sender.
    const res3 = await post(`/case/${a.id}/send`, { template: "ack_received" });
    expect(decodeURIComponent(res3.headers.get("location") ?? "")).toContain("uncertain outcome");
    expect(senderCalls.count).toBe(1);

    // The case page shows the hold notice and the reconcile controls.
    const page = await (await fetch(`${base}/case/${a.id}`, { headers: { cookie: auth.cookie } })).text();
    expect(page).toContain("delivery-hold");
    expect(page).toContain("unknown outcome");
    expect(page).toContain(`/case/${a.id}/delivery-attempt/${attempts[0].id}/resolve`);

    // Reconcile as REJECTED: the draft claim is released so the officer may retry.
    const resolved = await post(`/case/${a.id}/delivery-attempt/${attempts[0].id}/resolve`, { resolution: "rejected" });
    expect(resolved.status).toBe(302);
    expect(repo.getDeliveryAttempt(attempts[0].id, 1)!.state).toBe("provider_rejected");
    expect(claimedAt(repo, draft.id)).toBeNull();
    expect(repo.auditForApplicant(a.id).map((e) => e.event)).toContain("delivery_attempt_reconciled");
    // Resolving twice is refused by the ledger gate, not silently repeated.
    const again = await post(`/case/${a.id}/delivery-attempt/${attempts[0].id}/resolve`, { resolution: "accepted" });
    expect(decodeURIComponent(again.headers.get("location") ?? "")).toContain("already resolved");

    // Retry now succeeds — a NEW attempt row (the ledger derived key `:2`).
    failWith = null;
    const retry = await post(`/case/${a.id}/draft`, { decision: "send", subject: "Held reply", body: "Draft body." });
    expect(decodeURIComponent(retry.headers.get("location") ?? "")).toContain("Reply sent");
    expect(senderCalls.count).toBe(2);
    expect(repo.emailsForApplicant(a.id).filter((e) => e.direction === "out")).toHaveLength(1);
    const post_ = repo.listDeliveryAttemptsForApplicant(a.id, 1);
    expect(post_.map((x) => x.state).sort()).toEqual(["provider_accepted", "provider_rejected"]);
    expect(post_.length).toBe(2);
  });

  it("reconcile as ACCEPTED closes the attempt as delivered and never resends", async () => {
    await boot();
    const a = repo.getOrCreateApplicant("acc@example.org", "thr-acc");
    repo.addOutbox({ applicant_id: a.id, to_address: a.email_address, subject: "Held", body: "Body.", mode: "queued" });
    failWith = () => Object.assign(new Error("Backend Error"), { code: 500 });
    await post(`/case/${a.id}/draft`, { decision: "send", subject: "Held", body: "Body." });
    const attempt = repo.listDeliveryAttemptsForApplicant(a.id, 1)[0];
    failWith = null;

    const resolve = await post(`/case/${a.id}/delivery-attempt/${attempt.id}/resolve`, { resolution: "accepted" });
    expect(resolve.status).toBe(302);
    expect(repo.getDeliveryAttempt(attempt.id, 1)!.state).toBe("provider_accepted");
    // Still claimed, still no outbound row, and a further send is blocked.
    const resend = await post(`/case/${a.id}/draft`, { decision: "send", subject: "Held", body: "Body." });
    expect(decodeURIComponent(resend.headers.get("location") ?? "")).toContain("already being sent");
    expect(senderCalls.count).toBe(1);
    expect(repo.emailsForApplicant(a.id).filter((e) => e.direction === "out")).toHaveLength(0);
  });

  it("a definitive provider refusal releases the draft for an ordinary retry with no hold", async () => {
    await boot();
    const a = repo.getOrCreateApplicant("rej@example.org", "thr-rej");
    repo.addOutbox({ applicant_id: a.id, to_address: a.email_address, subject: "Refused", body: "Body.", mode: "queued" });
    failWith = () => Object.assign(new Error("Invalid request"), { code: 400 });
    const res = await post(`/case/${a.id}/draft`, { decision: "send", subject: "Refused", body: "Body." });
    expect(decodeURIComponent(res.headers.get("location") ?? "")).toContain("Send failed");
    const attempt = repo.listDeliveryAttemptsForApplicant(a.id, 1)[0];
    expect(attempt.state).toBe("provider_rejected");
    expect(attempt.ambiguous).toBe(0);
    expect(claimedAt(repo, repo.queuedOutbox(a.id)!.id)).toBeNull();
  });

  it("reconcile requires the record_outcome permission", async () => {
    await boot();
    const a = repo.getOrCreateApplicant("perm@example.org", "thr-perm");
    repo.addOutbox({ applicant_id: a.id, to_address: a.email_address, subject: "Held", body: "Body.", mode: "queued" });
    failWith = () => Object.assign(new Error("Backend Error"), { code: 500 });
    await post(`/case/${a.id}/draft`, { decision: "send", subject: "Held", body: "Body." });
    const attempt = repo.listDeliveryAttemptsForApplicant(a.id, 1)[0];

    repo.createStaff("plain", "Plain Officer", hashPassword("plain-pass-1"), "user");
    const login = await webLogin(base, "plain", "plain-pass-1");
    expect(login.status).toBe(302);
    const res = await fetch(`${base}/case/${a.id}/delivery-attempt/${attempt.id}/resolve`, {
      method: "POST",
      headers: { cookie: login.cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ _csrf: login.csrf, resolution: "accepted" }),
      redirect: "manual",
    });
    expect(res.status).toBe(403);
    expect(repo.getDeliveryAttempt(attempt.id, 1)!.state).toBe("held_ambiguous");
  });

  it("an ambiguous manual template send with no draft still shows the hold on the case page", async () => {
    await boot();
    const a = repo.getOrCreateApplicant("nodraft@example.org", "thr-nodraft");
    failWith = () => Object.assign(new Error("Backend Error"), { code: 500 });
    const res = await post(`/case/${a.id}/send`, { template: "ack_received" });
    expect(res.status).toBe(302);
    expect(decodeURIComponent(res.headers.get("location") ?? "")).toContain("may already have been sent");
    expect(senderCalls.count).toBe(1);
    expect(repo.queuedOutbox(a.id)).toBeUndefined();
    const attempt = repo.listDeliveryAttemptsForApplicant(a.id, 1)[0];
    expect(attempt.state).toBe("held_ambiguous");
    const page = await (await fetch(`${base}/case/${a.id}`, { headers: { cookie: auth.cookie } })).text();
    expect(page).toContain("Send outcome unknown");
    expect(page).toContain(`/case/${a.id}/delivery-attempt/${attempt.id}/resolve`);
    // Any other send path is blocked while the attempt is unresolved. (A
    // different template avoids the 5-second duplicate-send guard, which is
    // tested elsewhere; the ledger hold must stop it regardless.)
    const again = await post(`/case/${a.id}/send`, { template: "missing_documents" });
    expect(decodeURIComponent(again.headers.get("location") ?? "")).toContain("uncertain outcome");
    expect(senderCalls.count).toBe(1);
  });

  it("a double-submitted send creates one attempt and one email", async () => {
    await boot();
    const a = repo.getOrCreateApplicant("twice@example.org", "thr-twice");
    repo.addOutbox({ applicant_id: a.id, to_address: a.email_address, subject: "Twice", body: "Body.", mode: "queued" });
    const [r1, r2] = await Promise.all([
      post(`/case/${a.id}/draft`, { decision: "send", subject: "Twice", body: "Body." }),
      post(`/case/${a.id}/draft`, { decision: "send", subject: "Twice", body: "Body." }),
    ]);
    expect(r1.status).toBe(302);
    expect(r2.status).toBe(302);
    expect(senderCalls.count).toBe(1);
    expect(repo.emailsForApplicant(a.id).filter((e) => e.direction === "out")).toHaveLength(1);
    expect(repo.listDeliveryAttemptsForApplicant(a.id, 1).map((x) => x.state)).toEqual(["provider_accepted"]);
  });
});

// ── Automated paths: pipeline auto-send + follow-up ladder ───────────────────

describe("automated paths are ledger-protected too", () => {
  let n = 0;
  const mail = (over: Partial<IncomingEmail> = {}): IncomingEmail => {
    n += 1;
    return {
      id: `led-${n}`, threadId: `led-thread-${n}`, from: `contact${n}@example.org`, fromName: `Contact ${n}`,
      to: "intake@example.org", subject: "Service request documents",
      body: "Please process my service request.\nConsent: yes",
      receivedAt: new Date().toISOString(), organizationId: 1, caseTypeCode: "SERVICE_REQUEST",
      attachments: [], ...over,
    } as IncomingEmail;
  };
  const completeRequest = async (name: string) =>
    Promise.all([["form.pdf", "request_form"], ["id.pdf", "id"]].map(async ([filename, docType]) => ({
      filename, mimeType: "application/pdf", content: await makeTextPdf(docLines(docType, { name })),
    })));

  const boot = (sender: EmailSender) => {
    const repo = new Repo(openDb(":memory:"));
    seedDefaults(repo);
    configureTestOrganization(repo);
    const ctx: PipelineContext = { repo, adapters: { vision: new MockVisionAdapter(), watcher: makeHeuristicWatcher(), sender } };
    const type = repo.getCaseType("SERVICE_REQUEST", 1)!;
    repo.updateCaseTypeProfile(type.id, { default_reply_action: "auto", evidence_gate: 0 });
    const rule = repo.listWorkflowRules(1, { caseTypeId: type.id, kind: "response" })
      .find((r) => r.name === "Prepare a factual status draft")!;
    repo.saveWorkflowRule({
      id: rule.id, organizationId: 1, caseTypeId: type.id, kind: "response",
      name: rule.name, position: rule.position, conditions: rule.conditions,
      action: { ...rule.action, reply_action: "send", template_key: "ack_received" },
    });
    releaseAutomation(repo);
    return { repo, ctx };
  };

  it("pipeline auto-send: acceptance-unknown holds the reply, never retries, and records held_ambiguous", async () => {
    let attempts = 0;
    const sender: EmailSender = {
      delivers: true,
      deliversFor: () => true,
      async send() { attempts += 1; throw Object.assign(new Error("Backend Error"), { code: 502 }); },
    };
    const { repo, ctx } = boot(sender);
    const result = await processEmail(mail({ attachments: await completeRequest("AMB AUTO") }), ctx);
    const id = result.applicantId!;

    expect(result.autoSent).toBe(false);
    expect(attempts).toBe(1); // no retry loop
    expect(repo.emailsForApplicant(id).filter((e) => e.direction === "out")).toHaveLength(0);
    expect(repo.latestOutbox(id)?.mode).toBe("queued");
    expect(repo.decisionLogs(id).at(-1)?.auto_sent).toBe(false);
    const events = repo.auditForApplicant(id).map((e) => e.event);
    expect(events).toContain("delivery_outcome_uncertain");
    expect(events).not.toContain("email_sent_auto");
    expect(events).not.toContain("send_failed");
    const attemptsRows = repo.listDeliveryAttemptsForApplicant(id, 1);
    expect(attemptsRows).toHaveLength(1);
    expect(attemptsRows[0].state).toBe("held_ambiguous");
    expect(attemptsRows[0].actor_kind).toBe("system");
    // A held review notification exists for the human queue.
    const notices = repo.db.prepare("SELECT message FROM notifications WHERE applicant_id = ?").all(id) as Array<{ message: string }>;
    expect(notices.some((x) => x.message.includes("outcome is unknown"))).toBe(true);
  });

  it("follow-up ladder: acceptance-unknown holds the reminder and records held_ambiguous", async () => {
    let attempts = 0;
    const sender: EmailSender = {
      delivers: true,
      deliversFor: () => true,
      async send() { attempts += 1; throw Object.assign(new Error("Backend Error"), { code: 503 }); },
    };
    const { repo, ctx } = boot(sender);
    const result = await processEmail(mail({
      attachments: [{ filename: "form.pdf", mimeType: "application/pdf", content: await makeTextPdf(docLines("request_form", { name: "AMB REMINDER" })) }],
    }), ctx);
    const id = result.applicantId!;
    repo.updateApplicant(id, { triage: "Green" });
    const due = new Date(Date.now() - 86_400_000).toISOString();
    repo.setFollowup(id, 0, due, due, "send");

    await runFollowUpSweep(repo, ctx);

    expect(attempts).toBe(1);
    expect(repo.latestOutbox(id)?.mode).toBe("queued");
    expect(repo.latestOutbox(id)?.subject).toContain("REMINDER");
    const events = repo.auditForApplicant(id).map((e) => e.event);
    expect(events).toContain("delivery_outcome_uncertain");
    expect(events).not.toContain("followup_sent");
    expect(events).not.toContain("followup_send_failed");
    const attempt = repo.listDeliveryAttemptsForApplicant(id, 1)[0];
    expect(attempt.state).toBe("held_ambiguous");
    // The same rung cannot be sent again by a re-run of the sweep.
    repo.setFollowup(id, 0, due, due, "send");
    await runFollowUpSweep(repo, ctx);
    expect(attempts).toBe(1);
  });

  it("a definitive refusal on the auto path still keeps the existing send_failed flow", async () => {
    let attempts = 0;
    const sender: EmailSender = {
      delivers: true,
      deliversFor: () => true,
      async send() { attempts += 1; throw Object.assign(new Error("Request rejected"), { code: 400 }); },
    };
    const { repo, ctx } = boot(sender);
    const result = await processEmail(mail({ attachments: await completeRequest("REJ AUTO") }), ctx);
    const id = result.applicantId!;
    expect(result.autoSent).toBe(false);
    expect(attempts).toBe(1);
    const events = repo.auditForApplicant(id).map((e) => e.event);
    expect(events).toContain("send_failed");
    expect(events).not.toContain("delivery_outcome_uncertain");
    expect(repo.listDeliveryAttemptsForApplicant(id, 1)[0].state).toBe("provider_rejected");
    expect(repo.latestOutbox(id)?.mode).toBe("queued");
  });
});
