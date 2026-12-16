/**
 * BUG-HUNT FIX REGRESSION SUITE (F1–F9 + S1–S4).
 *
 * Every test asserts the FIXED behaviour of the corresponding finding:
 * a regression here means the fix broke. Patterns mirror
 * test/delivery-ledger.test.ts: real GmailSender/GmailClient against a local
 * sandbox server, fake senders elsewhere — never live Gmail.
 */
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { openDb } from "../src/db/db";
import { Repo, type RetentionArchiveRecord } from "../src/db/repo";
import { seedDefaults } from "../src/db/seed";
import { createApp } from "../src/web/server";
import { hashPassword } from "../src/util/password";
import { GmailClient, classifyGmailError } from "../src/ingestion/gmailClient";
import { MockVisionAdapter, type EmailSender, type PipelineContext } from "../src/pipeline/adapters";
import { makeHeuristicWatcher } from "../src/watcher";
import { configureTestOrganization, docLines, releaseAutomation, webLogin } from "./helpers";
import { makeTextPdf } from "../src/simulation/pdfFactory";
import { processEmail } from "../src/pipeline";
import { runFollowUpSweep } from "../src/followups";
import { deliverWithLedger } from "../src/delivery/ledger";
import type { IncomingEmail } from "../src/types";

// ── shared web boot ─────────────────────────────────────────────────────────

type Boot = {
  repo: Repo;
  senderCalls: { count: number };
  failWith: (() => unknown) | null;
  /** When set, send() parks on this promise until released (in-flight send). */
  gate: { promise: Promise<void> | null; open: (() => void) | null };
  base: string;
  auth: { cookie: string; csrf: string };
  close: () => void;
};

async function bootWeb(): Promise<Boot> {
  const repo = new Repo(openDb(":memory:"));
  seedDefaults(repo);
  configureTestOrganization(repo);
  repo.createStaff("admin", "Admin", hashPassword("admin123"), "admin");
  repo.saveMailConnection(1, {
    address: "intake@example.org", clientId: "sandbox-client-id",
    clientSecret: "sandbox-client-secret", refreshToken: "sandbox-refresh-token",
    lifecycleState: "connected", grantedScopes: "https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send", verifiedAt: "2026-12-16T00:00:00.000Z",
  });
  const senderCalls = { count: 0 };
  let failWith: (() => unknown) | null = null;
  let gateResolve: (() => void) | null = null;
  let gatePromise: Promise<void> | null = null;
  const sender: EmailSender = {
    delivers: true,
    deliversFor: () => true,
    async send() {
      senderCalls.count += 1;
      // Only the FIRST call parks on the gate (the in-flight send under test).
      if (senderCalls.count === 1 && gatePromise) await gatePromise;
      if (failWith) throw failWith();
      return { providerMessageId: `ok-${senderCalls.count}`, providerThreadId: "t" };
    },
  };
  const ctx: PipelineContext = { repo, adapters: { vision: new MockVisionAdapter(), watcher: makeHeuristicWatcher(), sender } };
  const app = createApp({ repo, ctx });
  const server: Server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const login = await webLogin(base, "admin", "admin123");
  expect(login.status).toBe(302);
  const auth = { cookie: login.cookie, csrf: login.csrf };
  const b: Boot = {
    repo, senderCalls,
    get failWith() { return failWith; },
    set failWith(v: (() => unknown) | null) { failWith = v; },
    gate: {
      get promise() { return gatePromise; },
      set promise(v: Promise<void> | null) { gatePromise = v; },
      get open() { return gateResolve; },
      set open(v: (() => void) | null) { gateResolve = v; },
    },
    base, auth,
    close: () => server.close(),
  } as Boot;
  return b;
}

const post = (b: Boot, path: string, body: Record<string, string>) =>
  fetch(`${b.base}${path}`, {
    method: "POST",
    headers: { cookie: b.auth.cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ _csrf: b.auth.csrf, ...body }),
    redirect: "manual",
  });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(cond: () => boolean, ms = 5000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("waitFor: condition never met");
    await sleep(10);
  }
}

const loc = (res: Response) => decodeURIComponent(res.headers.get("location") ?? "");

// ── F1: reconcile must never fire on a LIVE in-flight attempt ───────────────

describe("F1 — a live (intent_recorded) send cannot be reconciled until it settles", () => {
  let b: Boot;
  afterEach(() => { b?.close(); });

  it("resolve mid-flight is refused, the claim stays held, and the one in-flight send completes alone", async () => {
    b = await bootWeb();
    const a = b.repo.getOrCreateApplicant("inflight@example.org", "thr-inflight", { caseTypeCode: "SERVICE_REQUEST" });
    b.repo.addOutbox({ applicant_id: a.id, to_address: a.email_address, subject: "Slow reply", body: "Body.", mode: "queued" });

    // Gate the provider call: the first send stays in flight until we open it.
    let open!: () => void;
    const gated = new Promise<void>((r) => { open = r; });
    b.gate.promise = gated;
    b.gate.open = () => open();

    const p1 = post(b, `/case/${a.id}/draft`, { decision: "send", subject: "Slow reply", body: "Body." });
    await waitFor(() => b.senderCalls.count === 1);

    // The attempt is live: intent_recorded, NOT reconcilable, and the case
    // page offers no resolve controls while the provider call is in flight.
    const live = b.repo.listDeliveryAttemptsForApplicant(a.id, 1);
    expect(live).toHaveLength(1);
    expect(live[0].state).toBe("intent_recorded");
    expect(b.repo.pendingDeliveryAttemptFor(a.id, 1)?.state).toBe("intent_recorded");
    expect(b.repo.deliveryAttemptReconcilable(live[0].id, 1)).toBe(false);
    const page = await (await fetch(`${b.base}/case/${a.id}`, { headers: { cookie: b.auth.cookie } })).text();
    expect(page).toContain("delivery-hold");
    expect(page).toContain("still in progress");
    expect(page).not.toContain(`/delivery-attempt/${live[0].id}/resolve`);

    // FIXED: the route refuses to reconcile a fresh intent row — the verdict
    // would otherwise release the claim and let a second dispatch race the
    // first, and a late provider answer would overwrite the human decision.
    const res = await post(b, `/case/${a.id}/delivery-attempt/${live[0].id}/resolve`, { resolution: "rejected" });
    expect(res.status).toBe(302);
    expect(loc(res)).toContain("still in progress");
    expect(b.repo.getDeliveryAttempt(live[0].id, 1)!.state).toBe("intent_recorded");
    const claimed = b.repo.db.prepare("SELECT claimed_at FROM outbox WHERE applicant_id = ?").get(a.id) as { claimed_at: string | null };
    expect(claimed.claimed_at).not.toBeNull(); // claim KEPT — nothing released it

    // A retry while the first send is live is refused — the kept claim stops
    // it at the draft gate ("already being sent"); the ledger hold would stop
    // it as "uncertain outcome" either way. No second dispatch, ever.
    const r2 = await post(b, `/case/${a.id}/draft`, { decision: "send", subject: "Slow reply", body: "Body." });
    expect(loc(r2)).not.toContain("Reply sent");
    expect(loc(r2)).toMatch(/already being sent|uncertain outcome/);
    expect(b.senderCalls.count).toBe(1);

    // The single in-flight send completes on its own: ONE dispatch, ONE email.
    open();
    const r1 = await p1;
    expect(loc(r1)).toContain("Reply sent");
    expect(b.senderCalls.count).toBe(1);
    const attempts = b.repo.listDeliveryAttemptsForApplicant(a.id, 1);
    expect(attempts).toHaveLength(1);
    expect(attempts[0].state).toBe("provider_accepted");
    expect(b.repo.emailsForApplicant(a.id).filter((e) => e.direction === "out")).toHaveLength(1);
  });

  it("a crash-remnant intent row becomes reconcilable once stale; a late completion cannot flip the human verdict", async () => {
    b = await bootWeb();
    const a = b.repo.getOrCreateApplicant("crashed@example.org", "thr-crash", { caseTypeCode: "SERVICE_REQUEST" });
    b.repo.addOutbox({ applicant_id: a.id, to_address: a.email_address, subject: "Crash", body: "Body.", mode: "queued" });
    // Simulate a process death after recordDeliveryIntent, before any outcome.
    const attemptId = b.repo.recordDeliveryIntent({
      organization_id: 1, applicant_id: a.id, outbox_id: b.repo.queuedOutbox(a.id)!.id,
      idempotency_key: `draft:${b.repo.queuedOutbox(a.id)!.id}`,
      to_address: a.email_address, subject: "Crash", actor_kind: "staff", actor_ref: "officer",
    });

    // Fresh row: hold shown, but no resolve controls (it could be live).
    const page1 = await (await fetch(`${b.base}/case/${a.id}`, { headers: { cookie: b.auth.cookie } })).text();
    expect(page1).toContain("delivery-hold");
    expect(page1).toContain("still in progress");
    expect(page1).not.toContain(`/delivery-attempt/${attemptId}/resolve`);
    expect(b.repo.deliveryAttemptReconcilable(attemptId, 1)).toBe(false);
    const refused = await post(b, `/case/${a.id}/delivery-attempt/${attemptId}/resolve`, { resolution: "rejected" });
    expect(loc(refused)).toContain("still in progress");
    expect(b.repo.getDeliveryAttempt(attemptId, 1)!.state).toBe("intent_recorded");

    // Sends stay blocked while the row is unresolved.
    const send = await post(b, `/case/${a.id}/draft`, { decision: "send", subject: "Crash", body: "Body." });
    expect(loc(send)).toContain("uncertain outcome");
    expect(b.senderCalls.count).toBe(0);

    // Stale enough to be a crash remnant → reconcilable (10-minute window).
    b.repo.db.prepare("UPDATE delivery_attempts SET updated_at = datetime('now','-610 seconds') WHERE id = ?").run(attemptId);
    expect(b.repo.deliveryAttemptReconcilable(attemptId, 1)).toBe(true);
    const page2 = await (await fetch(`${b.base}/case/${a.id}`, { headers: { cookie: b.auth.cookie } })).text();
    expect(page2).toContain(`/delivery-attempt/${attemptId}/resolve`);

    const res = await post(b, `/case/${a.id}/delivery-attempt/${attemptId}/resolve`, { resolution: "rejected" });
    expect(res.status).toBe(302);
    expect(b.repo.getDeliveryAttempt(attemptId, 1)!.state).toBe("provider_rejected");

    // Defense in depth: a late wire completion can never flip a reconciled row.
    b.repo.markProviderAccepted(attemptId, "late-message", "late-thread");
    expect(b.repo.getDeliveryAttempt(attemptId, 1)!.state).toBe("provider_rejected");

    // The released draft retries as a NEW logical attempt and succeeds.
    const retry = await post(b, `/case/${a.id}/draft`, { decision: "send", subject: "Crash", body: "Body." });
    expect(loc(retry)).toContain("Reply sent");
    expect(b.senderCalls.count).toBe(1);
  });
});

// ── F2/F9: follow-up sweep must respect suspension AND write an email row ───

describe("F2 — a suspended organization receives no follow-up mail; F9 the sent reminder joins the email history", () => {
  it("the sweep skips a suspended org without claiming the rung, then sends (with an email row) once active", async () => {
    const b = await bootWeb();
    try {
      const a = b.repo.getOrCreateApplicant("suspended-followup@example.org", "thr-susp-fu", { caseTypeCode: "SERVICE_REQUEST" });
      const type = b.repo.getCaseType("SERVICE_REQUEST", 1)!;
      b.repo.updateCaseTypeProfile(type.id, { default_reply_action: "auto", evidence_gate: 0 });
      releaseAutomation(b.repo);
      b.repo.updateApplicant(a.id, { triage: "Green" });
      const past = new Date(Date.now() - 86_400_000).toISOString();
      b.repo.setFollowup(a.id, 0, past, past, "send");
      // The workspace is SUSPENDED (platform action / billing).
      b.repo.setOrganizationSuspended(1, "test suspension");
      expect(b.repo.isOrganizationSuspended(1)).toBe(true);

      const ctx: PipelineContext = { repo: b.repo, adapters: { vision: new MockVisionAdapter(), watcher: makeHeuristicWatcher(), sender: {
        delivers: true, deliversFor: () => true,
        async send() { b.senderCalls.count += 1; return { providerMessageId: `ok-${b.senderCalls.count}`, providerThreadId: "t" }; },
      } } };
      await runFollowUpSweep(b.repo, ctx);

      // FIXED: the sweep skips BEFORE the rung claim — nothing sent, no rung
      // consumed, no misleading audit; the ladder resumes after unsuspend.
      expect(b.senderCalls.count).toBe(0);
      expect(b.repo.getApplicant(a.id)!.followup_rung).toBe(0);
      const skipped = b.repo.auditForApplicant(a.id).map((e) => e.event);
      expect(skipped).not.toContain("followup_sent");
      expect(skipped).not.toContain("followup_send_failed");
      expect(b.repo.listDeliveryAttemptsForApplicant(a.id, 1)).toHaveLength(0);

      // Contrast: every web path for the same org is refused — the suspension
      // middleware answers 403 before the route (server.ts:203-230).
      const res = await post(b, `/case/${a.id}/send`, { template: "ack_received" });
      expect(res.status).toBe(403);
      expect(b.senderCalls.count).toBe(0);

      // Once active again, the same rung goes out normally…
      b.repo.setOrganizationSuspended(1, null);
      await runFollowUpSweep(b.repo, ctx);
      expect(b.senderCalls.count).toBe(1);
      expect(b.repo.getApplicant(a.id)!.followup_rung).toBe(1);
      const attempts = b.repo.listDeliveryAttemptsForApplicant(a.id, 1);
      expect(attempts).toHaveLength(1);
      expect(attempts[0].state).toBe("provider_accepted");
      const events = b.repo.auditForApplicant(a.id).map((e) => e.event);
      expect(events).toContain("followup_sent");

      // F9 FIXED: the sent reminder now has an outbound email row (auto, keyed
      // by cycle + rung) so it appears in Correspondence and the mail window.
      const out = b.repo.emailsForApplicant(a.id).filter((e) => e.direction === "out");
      expect(out).toHaveLength(1);
      expect(out[0].message_id).toBe(`followup:1:${a.id}:base-${past}:rung-1`);
      expect(out[0].auto).toBe(1);
      expect(out[0].subject).toContain("REMINDER");
    } finally {
      b.close();
    }
  });
});

// ── F3: pipeline reprocess of an accepted auto-send is not a failure ────────

describe("F3 — reprocessing an already-delivered auto-send records the truth instead of queueing a duplicate", () => {
  it("second run: no send_failed, no queued draft, a dedup audit — and no second wire send", async () => {
    let n = 0;
    const mail = (over: Partial<IncomingEmail> = {}): IncomingEmail => {
      n += 1;
      return {
        id: `reproc-${n}`, threadId: `reproc-thread-${n}`, from: `contact${n}@example.org`, fromName: `Contact ${n}`,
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

    const repo = new Repo(openDb(":memory:"));
    seedDefaults(repo);
    configureTestOrganization(repo);
    let attempts = 0;
    const sender: EmailSender = {
      delivers: true, deliversFor: () => true,
      async send() { attempts += 1; return { providerMessageId: `ok-${attempts}`, providerThreadId: "t" }; },
    };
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

    const email = mail({ attachments: await completeRequest("REPROC") });
    const first = await processEmail(email, ctx);
    const id = first.applicantId!;
    expect(first.autoSent).toBe(true);
    expect(attempts).toBe(1);
    expect(repo.emailsForApplicant(id).filter((e) => e.direction === "out")).toHaveLength(1);

    // Documented dead-letter release: any throw AFTER the successful send
    // un-marks the email so the ingest retry re-runs the WHOLE pipeline for a
    // message that already went out.
    repo.unmarkProcessed(email.id, 1);
    const second = await processEmail(email, ctx);

    // The ledger held the resend (one attempt, still accepted, one outbound row).
    expect(attempts).toBe(1);
    expect(repo.listDeliveryAttemptsForApplicant(id, 1)).toHaveLength(1);
    expect(repo.listDeliveryAttemptsForApplicant(id, 1)[0].state).toBe("provider_accepted");
    expect(repo.emailsForApplicant(id).filter((e) => e.direction === "out")).toHaveLength(1);

    // FIXED: already_delivered is NOT a failure — no send_failed alarm, no
    // queued draft waiting for a staff member to send a duplicate, and the
    // audit says what actually happened. The reply is recorded as delivered.
    expect(second.autoSent).toBe(true);
    const audits = repo.auditForApplicant(id).map((e) => `${e.event}:${e.detail}`);
    expect(audits.some((x) => x.startsWith("email_sent_auto:") && x.includes("already delivered"))).toBe(true);
    expect(audits.some((x) => x.startsWith("send_failed:"))).toBe(false);
    expect(repo.queuedOutbox(id)).toBeUndefined();
  });
});

// ── F4: follow-up rung key carries the ladder cycle identity ────────────────

describe("F4 — a re-armed ladder's rung 1 is a NEW logical reminder, not a blocked repeat", () => {
  it("cycle 2 rung 1 sends (a fresh key) instead of being mislabeled a send failure", async () => {
    const b = await bootWeb();
    try {
      const a = b.repo.getOrCreateApplicant("rearm@example.org", "thr-rearm", { caseTypeCode: "SERVICE_REQUEST" });
      const type = b.repo.getCaseType("SERVICE_REQUEST", 1)!;
      b.repo.updateCaseTypeProfile(type.id, { default_reply_action: "auto", evidence_gate: 0 });
      releaseAutomation(b.repo);
      b.repo.updateApplicant(a.id, { triage: "Green" });
      const past = new Date(Date.now() - 86_400_000).toISOString();
      b.repo.setFollowup(a.id, 0, past, past, "send");
      const ctx: PipelineContext = { repo: b.repo, adapters: { vision: new MockVisionAdapter(), watcher: makeHeuristicWatcher(), sender: {
        delivers: true, deliversFor: () => true,
        async send() { b.senderCalls.count += 1; return { providerMessageId: `ok-${b.senderCalls.count}`, providerThreadId: "t" }; },
      } } };

      // Cycle 1, rung 1 sends normally.
      await runFollowUpSweep(b.repo, ctx);
      expect(b.senderCalls.count).toBe(1);
      expect(b.repo.listDeliveryAttemptsForApplicant(a.id, 1)[0].state).toBe("provider_accepted");

      // The applicant replies → the pipeline re-arms the ladder at rung 0.
      // Days later rung 1 comes due again in a NEW cycle:
      const due = new Date(Date.now() - 86_400_000).toISOString();
      b.repo.setFollowup(a.id, 0, due, due, "send");
      await runFollowUpSweep(b.repo, ctx);

      // FIXED: the key now carries the cycle (base date), so the previous
      // cycle's accepted attempt no longer blocks this reminder.
      expect(b.senderCalls.count).toBe(2);
      const attempts = b.repo.listDeliveryAttemptsForApplicant(a.id, 1);
      expect(attempts).toHaveLength(2);
      expect(attempts.every((x) => x.state === "provider_accepted")).toBe(true);
      const audits = b.repo.auditForApplicant(a.id).map((e) => `${e.event}:${e.detail}`);
      expect(audits.some((x) => x.startsWith("followup_send_failed:"))).toBe(false);
      expect(b.repo.queuedOutbox(a.id)).toBeUndefined();
      // Both reminders are in the outbound history (F9), keyed per cycle.
      const out = b.repo.emailsForApplicant(a.id).filter((e) => e.direction === "out");
      expect(out).toHaveLength(2);
      expect(out.map((e) => e.message_id).every((m) => m?.includes(":base-"))).toBe(true);
    } finally {
      b.close();
    }
  });
});

// ── F5: /compose (standalone window) must apply the realm guard ─────────────

describe("F5 — /compose refuses cross-realm cases on GET and POST", () => {
  it("live admin can neither open nor send a reply on a demo case via /compose", async () => {
    const b = await bootWeb();
    try {
      const liveCase = b.repo.getOrCreateApplicant("live-realm@example.org", "thr-live-r", { caseTypeCode: "SERVICE_REQUEST" });
      const demoCase = b.repo.getOrCreateApplicant("demo-realm@example.org", "thr-demo-r", { caseTypeCode: "SERVICE_REQUEST" });
      b.repo.db.prepare("UPDATE applicants SET demo = 1 WHERE id = ?").run(demoCase.id);
      const demo = b.repo.getApplicant(demoCase.id)!;
      expect(demo.demo).toBe(1);

      // Every /case/:id surface refuses the cross-realm case (server.ts:956-963).
      const casePage = await fetch(`${b.base}/case/${demo.id}`, { headers: { cookie: b.auth.cookie } });
      expect(casePage.status).toBe(404);
      const caseCompose = await fetch(`${b.base}/case/${demo.id}/compose?template=ack_received`, { headers: { cookie: b.auth.cookie } });
      expect(caseCompose.status).toBe(404);

      // FIXED: the standalone composer applies the same realm guard — GET
      // falls back to the recipient picker (no composer for the demo case).
      const get = await fetch(`${b.base}/compose?case=${demo.id}`, { headers: { cookie: b.auth.cookie } });
      expect(get.status).toBe(200);
      const getBody = await get.text();
      expect(getBody).toContain("Who is this reply for?");
      expect(getBody).not.toContain("Send now");

      // POST refuses before any dispatch.
      const res = await post(b, "/compose", { case: String(demo.id), subject: "Realm leak", body: "Should not go out." });
      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toBe("/compose");
      expect(b.senderCalls.count).toBe(0);
      expect(b.repo.emailsForApplicant(demo.id).filter((e) => e.direction === "out")).toHaveLength(0);
      expect(b.repo.listDeliveryAttemptsForApplicant(demo.id, 1)).toHaveLength(0);
      // The live case was untouched.
      expect(b.repo.emailsForApplicant(liveCase.id)).toHaveLength(0);
    } finally {
      b.close();
    }
  });
});

// ── F6/S4: sendReply retries only thread-shaped definitive refusals ─────────

describe("F6 — sendReply never retries an ambiguous outcome; S4 connection failures are definitive", () => {
  let provider: Server;
  let apiUrl = "";
  let sends: Array<{ body: string }> = [];
  let respondWith: Array<{ status: number; body: unknown }> = [];

  afterAll(() => { provider?.close(); });

  const ensureServer = async () => {
    if (provider) return;
    provider = createServer((req: IncomingMessage, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c as Buffer));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        if (req.method === "POST" && /messages\/send/.test(req.url ?? "")) {
          sends.push({ body });
          const answer = respondWith.shift() ?? { status: 200, body: { id: `sent-${sends.length}`, threadId: "thread-1" } };
          res.writeHead(answer.status, { "content-type": "application/json" });
          res.end(JSON.stringify(answer.body));
          return;
        }
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: 404, message: "no route" } }));
      });
    });
    await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", () => resolve()));
    apiUrl = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`;
  };

  const client = () => new GmailClient({
    address: "intake@example.org",
    clientId: "sandbox-client-id", clientSecret: "sandbox-client-secret", refreshToken: "sandbox-refresh-token",
    apiUrl, accessToken: "ya29.sandbox", accessTokenExpiry: Date.now() + 3600_000,
  });

  it("a 500 whose text matches /thread|invalid/ is NOT retried — one wire attempt, then the ambiguity surfaces", async () => {
    await ensureServer();
    sends = [];
    // Provider 500 → classifyGmailError says AMBIGUOUS (may already be
    // accepted). The message contains "invalid"/"thread", but an ambiguous
    // outcome must never be silently retried: one POST only, then throw so
    // the ledger can hold the attempt for review.
    respondWith = [
      { status: 500, body: { error: { code: 500, message: "invalid threadId: backend failure", errors: [{ reason: "backendError" }] } } },
      { status: 200, body: { id: "sent-2", threadId: "thread-1", labelIds: ["SENT"] } },
    ];
    expect(classifyGmailError(Object.assign(new Error("invalid threadId: backend failure"), { code: 500 })).ambiguous).toBe(true);

    await expect(client().sendReply("to@example.org", "S", "B", "thread-1", undefined)).rejects.toThrow();
    expect(sends).toHaveLength(1);
  });

  it("even a plain 400 'Invalid request' gets no hidden second provider call", async () => {
    await ensureServer();
    sends = [];
    respondWith = [
      { status: 400, body: { error: { code: 400, message: "Invalid request", errors: [{ reason: "invalid" }] } } },
      { status: 200, body: { id: "sent-2", threadId: "thread-1", labelIds: ["SENT"] } },
    ];
    await expect(client().sendReply("to@example.org", "S", "B", "thread-1", undefined)).rejects.toThrow();
    expect(sends).toHaveLength(1); // a definitive non-thread refusal is permanent
  });

  it("a definitive 400 NOT-FOUND thread error still retries as a fresh message (gmail-sandbox contract)", async () => {
    await ensureServer();
    sends = [];
    respondWith = [
      { status: 400, body: { error: { code: 404, message: "No thread found: thread-1", errors: [{ reason: "notFound" }] } } },
      { status: 200, body: { id: "sent-2", threadId: "thread-1", labelIds: ["SENT"] } },
    ];
    const result = await client().sendReply("to@example.org", "S", "B", "thread-1", undefined);
    expect(sends).toHaveLength(2);
    expect(result.providerMessageId).toBe("sent-2");
  });

  it("S4 — ECONNREFUSED/ENOTFOUND are definitive rejections; timeouts stay ambiguous", () => {
    expect(classifyGmailError(Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:9"), { code: "ECONNREFUSED" })))
      .toMatchObject({ ambiguous: false, outcome: "rejected" });
    expect(classifyGmailError(Object.assign(new Error("getaddrinfo ENOTFOUND smtp.example.org"), { code: "ENOTFOUND" })))
      .toMatchObject({ ambiguous: false, outcome: "rejected" });
    expect(classifyGmailError(Object.assign(new Error("socket hang up"), { name: "TimeoutError" })).ambiguous).toBe(true);
    expect(classifyGmailError(Object.assign(new Error("Backend Error"), { code: 500 })).ambiguous).toBe(true);
  });
});

// ── S2/S3: ledger pre-wire gates ────────────────────────────────────────────

describe("S2/S3 — pre-wire wording and suspension are decided before any provider call", () => {
  const freshRepo = () => {
    const repo = new Repo(openDb(":memory:"));
    seedDefaults(repo);
    configureTestOrganization(repo);
    return repo;
  };

  it("S2: a provider error that merely mentions 'not connected' is HELD, never released as pre-wire", async () => {
    const repo = freshRepo();
    const r = repo.getOrCreateApplicant("s2@example.org", "thr-s2");
    let calls = 0;
    const sender: EmailSender = {
      delivers: true, deliversFor: () => true,
      async send() { calls += 1; throw new Error("upstream socket not connected"); },
    };
    const req = {
      repo, sender, organizationId: 1, applicantId: r.id, to: r.email_address,
      subject: "S2", body: "B", threadId: "thr-s2", extras: undefined,
      actorKind: "system" as const, actorRef: "system", idempotencyKey: "s2:1",
    };
    const outcome = await deliverWithLedger(req);
    expect(outcome.status).toBe("ambiguous");
    expect(calls).toBe(1);
    expect(repo.listDeliveryAttemptsForApplicant(r.id, 1)[0].state).toBe("held_ambiguous");

    // The claim is NOT released: the same logical send is refused, untouched.
    const again = await deliverWithLedger(req);
    expect(again.status).toBe("blocked");
    expect(calls).toBe(1);
  });

  it("S3: a suspended workspace is refused before any ledger row (mid-run gate)", async () => {
    const repo = freshRepo();
    const r = repo.getOrCreateApplicant("s3@example.org", "thr-s3");
    let calls = 0;
    const sender: EmailSender = {
      delivers: true, deliversFor: () => true,
      async send() { calls += 1; return { providerMessageId: "ok", providerThreadId: "t" }; },
    };
    const req = {
      repo, sender, organizationId: 1, applicantId: r.id, to: r.email_address,
      subject: "S3", body: "B", threadId: "thr-s3", extras: undefined,
      actorKind: "system" as const, actorRef: "system", idempotencyKey: "s3:1",
    };
    repo.setOrganizationSuspended(1, "test suspension");
    await expect(deliverWithLedger(req)).rejects.toThrow(/suspended/i);
    expect(calls).toBe(0);
    expect(repo.listDeliveryAttemptsForApplicant(r.id, 1)).toHaveLength(0);

    repo.setOrganizationSuspended(1, null);
    const ok = await deliverWithLedger(req);
    expect(ok.status).toBe("sent");
    expect(calls).toBe(1);
  });
});

// ── F7: ledger evidence survives export and retention ───────────────────────

describe("F7 — delivery attempts are exported and archived with the case", () => {
  it("export/workspace.json carries delivery_attempts; the retention archive record preserves them", async () => {
    const b = await bootWeb();
    try {
      const a = b.repo.getOrCreateApplicant("ledgerdata@example.org", "thr-ledger", { caseTypeCode: "SERVICE_REQUEST" });
      const attemptId = b.repo.recordDeliveryIntent({
        organization_id: 1, applicant_id: a.id, idempotency_key: "held:1",
        to_address: a.email_address, subject: "Possibly sent", actor_kind: "staff", actor_ref: "officer",
      });
      b.repo.markHeldAmbiguous(attemptId, "provider_server_error");
      expect(b.repo.listDeliveryAttemptsForApplicant(a.id, 1)).toHaveLength(1);

      const exp = await fetch(`${b.base}/export/workspace.json`, { headers: { cookie: b.auth.cookie } });
      expect(exp.status).toBe(200);
      const payload = JSON.parse(await exp.text()) as Record<string, unknown>;
      expect(payload.outbox).toBeDefined();
      const attempts = payload.delivery_attempts as Array<{ idempotency_key: string; state: string }>;
      expect(Array.isArray(attempts)).toBe(true);
      expect(attempts.some((x) => x.idempotency_key === "held:1" && x.state === "held_ambiguous")).toBe(true);

      // Retention: the archive snapshot now carries the ledger rows too —
      // the possibly-sent evidence outlives the live table.
      b.repo.setLifecycle(a.id, "completed", "system", "test completion");
      b.repo.db.prepare("UPDATE applicants SET updated_at = ? WHERE id = ?")
        .run(new Date(Date.now() - 60 * 86_400_000).toISOString(), a.id);
      let captured: RetentionArchiveRecord | undefined;
      const ref = b.repo.archiveAndDeleteDueApplicant(a.id, new Date().toISOString(), 30, (rec) => { captured = rec; });
      expect(ref).toBeTruthy();
      const archivedAttempts = captured?.delivery_attempts as Array<{ idempotency_key: string }> | undefined;
      expect(archivedAttempts?.map((x) => x.idempotency_key)).toContain("held:1");

      // The live rows go with the case (the archive holds them now).
      const remaining = b.repo.db.prepare("SELECT COUNT(*) AS n FROM delivery_attempts WHERE id = ?").get(attemptId) as { n: number };
      expect(remaining.n).toBe(0);
    } finally {
      b.close();
    }
  });
});

// ── F8/F8b/F8c: double-submit on every fresh-key send path ──────────────────

describe("F8 — double-submitted sends are ignored by the 5-second guard", () => {
  it("compose is blocked while an attempt for the case is held; a double-submit sends ONCE", async () => {
    const b = await bootWeb();
    try {
      const a = b.repo.getOrCreateApplicant("heldcompose@example.org", "thr-hc", { caseTypeCode: "SERVICE_REQUEST" });
      b.failWith = () => Object.assign(new Error("Backend Error"), { code: 500 });
      const r1 = await post(b, `/case/${a.id}/send`, { template: "ack_received" });
      expect(loc(r1)).toContain("may already have been sent");
      expect(b.senderCalls.count).toBe(1);
      b.failWith = null;

      // Different send path, same case: blocked by the case-wide hold. ✓
      const compose = await post(b, "/compose", { case: String(a.id), subject: "While held", body: "Should be blocked." });
      expect(compose.status).toBe(200); // compose window re-rendered with the error
      expect(await compose.text()).toContain("uncertain outcome");
      expect(b.senderCalls.count).toBe(1);

      const caseCompose = await post(b, `/case/${a.id}/compose`, { template: "ack_received", subject: "While held", body: "Should be blocked." });
      expect(loc(caseCompose)).toContain("uncertain outcome");
      expect(b.senderCalls.count).toBe(1);

      // Reconcile so the next probe starts clean, then double-submit compose.
      const attempt = b.repo.listDeliveryAttemptsForApplicant(a.id, 1)[0];
      await post(b, `/case/${a.id}/delivery-attempt/${attempt.id}/resolve`, { resolution: "rejected" });
      const [c1, c2] = await Promise.all([
        post(b, "/compose", { case: String(a.id), subject: "Double", body: "Click." }),
        post(b, "/compose", { case: String(a.id), subject: "Double", body: "Click." }),
      ]);
      expect(c1.status).toBe(302);
      expect(c2.status).toBe(302);
      // FIXED: exactly one dispatch; the other submit is ignored with a
      // visible "Duplicate send ignored" redirect (5-second SendGuard).
      expect(b.senderCalls.count).toBe(2); // 1 held attempt + 1 from the pair
      const dups = [c1, c2].filter((r) => loc(r).includes("Duplicate send ignored"));
      expect(dups).toHaveLength(1);
      expect(b.repo.emailsForApplicant(a.id).filter((e) => e.direction === "out")).toHaveLength(1);
      const accepted = b.repo.listDeliveryAttemptsForApplicant(a.id, 1).filter((x) => x.state === "provider_accepted");
      expect(accepted).toHaveLength(1);
    } finally {
      b.close();
    }
  });

  it("F8b — the same double-submit on /case/:id/compose sends once", async () => {
    const b = await bootWeb();
    try {
      const a = b.repo.getOrCreateApplicant("dblcasecompose@example.org", "thr-dcc", { caseTypeCode: "SERVICE_REQUEST" });
      const [c1, c2] = await Promise.all([
        post(b, `/case/${a.id}/compose`, { template: "ack_received", subject: "Double case", body: "Click." }),
        post(b, `/case/${a.id}/compose`, { template: "ack_received", subject: "Double case", body: "Click." }),
      ]);
      expect(c1.status).toBe(302);
      expect(c2.status).toBe(302);
      expect(b.senderCalls.count).toBe(1);
      const dups = [c1, c2].filter((r) => loc(r).includes("Duplicate send ignored"));
      expect(dups).toHaveLength(1);
      expect(b.repo.emailsForApplicant(a.id).filter((e) => e.direction === "out")).toHaveLength(1);
      const accepted = b.repo.listDeliveryAttemptsForApplicant(a.id, 1).filter((x) => x.state === "provider_accepted");
      expect(accepted).toHaveLength(1);
    } finally {
      b.close();
    }
  });

  it("F8c — the same double-submit on /case/:id/send-pack sends once", async () => {
    const b = await bootWeb();
    try {
      const a = b.repo.getOrCreateApplicant("dblpack@example.org", "thr-dp", { caseTypeCode: "SERVICE_REQUEST" });
      // The pack must be complete before the guard is reached: an empty set is
      // refused by the incomplete-pack block (PR #42) before any dispatch, so
      // the double-submit would never be exercised. Give it a real synthetic file.
      const pack = b.repo.createAttachmentSet(1, "Hunt Pack");
      b.repo.addAttachmentSetFile(pack.id, {
        filename: "hunt-pack-form.pdf", mime: "application/pdf",
        content: await makeTextPdf(docLines("request_form", { name: "Double Pack" })), provenance: "uploaded",
      });
      const [c1, c2] = await Promise.all([
        post(b, `/case/${a.id}/send-pack`, { kind: "Hunt Pack" }),
        post(b, `/case/${a.id}/send-pack`, { kind: "Hunt Pack" }),
      ]);
      expect(c1.status).toBe(302);
      expect(c2.status).toBe(302);
      expect(b.senderCalls.count).toBe(1);
      const dups = [c1, c2].filter((r) => loc(r).includes("Duplicate send ignored"));
      expect(dups).toHaveLength(1);
      expect(b.repo.emailsForApplicant(a.id).filter((e) => e.direction === "out")).toHaveLength(1);
    } finally {
      b.close();
    }
  });
});

// ── checked-clean: tenant/wrong-case guards still hold ──────────────────────

describe("checked-clean — cross-tenant / wrong-case attempt ids", () => {
  it("cross-tenant resolve is refused by the case middleware; wrong-case attempt id is a 404", async () => {
    const b = await bootWeb();
    try {
      const caseA = b.repo.getOrCreateApplicant("a-tenant1@example.org", "thr-a1", { caseTypeCode: "SERVICE_REQUEST" });
      const caseB = b.repo.getOrCreateApplicant("b-tenant1@example.org", "thr-b1", { caseTypeCode: "SERVICE_REQUEST" });
      const attemptId = b.repo.recordDeliveryIntent({
        organization_id: 1, applicant_id: caseA.id, idempotency_key: "held:x",
        to_address: caseA.email_address, subject: "Held", actor_kind: "staff", actor_ref: "officer",
      });
      b.repo.markHeldAmbiguous(attemptId, "provider_server_error");

      // Same org, different case: route's applicant check → 404.
      const wrongCase = await post(b, `/case/${caseB.id}/delivery-attempt/${attemptId}/resolve`, { resolution: "rejected" });
      expect(wrongCase.status).toBe(404);
      expect(b.repo.getDeliveryAttempt(attemptId, 1)!.state).toBe("held_ambiguous");

      // Other tenant's staff: /case middleware refuses before the handler.
      const org2 = b.repo.createOrganization({ name: "Other Tenant", refPrefix: "OTH" });
      b.repo.createStaff("admin2", "Admin Two", hashPassword("admin456"), "admin", false, org2.id);
      const login2 = await webLogin(b.base, "admin2", "admin456");
      expect(login2.status).toBe(302);
      const cross = await fetch(`${b.base}/case/${caseA.id}/delivery-attempt/${attemptId}/resolve`, {
        method: "POST",
        headers: { cookie: login2.cookie, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ _csrf: login2.csrf, resolution: "rejected" }),
        redirect: "manual",
      });
      expect(cross.status).toBe(403);
      expect(b.repo.getDeliveryAttempt(attemptId, 1)!.state).toBe("held_ambiguous");
    } finally {
      b.close();
    }
  });
});
