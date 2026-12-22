/** Focused staff-UI rendering regressions found during the route/state audit. */
import { describe, expect, it } from "vitest";
import type { Server } from "http";
import type { AddressInfo } from "node:net";
import { freshRepo, webLogin } from "./helpers";
import { createApp } from "../src/web/server";
import { hashPassword } from "../src/util/password";
import { MockSender, MockVisionAdapter, senderDeliversFor, type EmailSender, type PipelineContext } from "../src/pipeline/adapters";
import { makeHeuristicWatcher } from "../src/watcher";
import type { Repo } from "../src/db/repo";
import type { MailConnection } from "../src/db/repo";

const PASSWORD_ONE = "tenant-one-pass";
const PASSWORD_TWO = "tenant-two-pass";
const PASSWORD_OFFICER = "tenant-officer-pass";

type Session = { cookie: string; csrf: string; status: number };
type Fixture = {
  repo: Repo;
  base: string;
  org1: number;
  org2: number;
  one: Session;
  two: Session;
  officer: Session;
  close: () => Promise<void>;
};

async function fixture(sender: EmailSender = new MockSender()): Promise<Fixture> {
  const repo = freshRepo({ name: "Tenant One Private", refPrefix: "ONE" });
  const org1 = repo.getOrganization(1)!.id;
  const org2 = repo.createOrganization({ name: "Tenant Two Private", refPrefix: "TWO" }).id;
  repo.createCaseType(org2, { code: "TWO_REQUEST", name: "Tenant Two Request", category: "general" });
  repo.createStaff("one-admin", "One Admin", hashPassword(PASSWORD_ONE), "admin", false, org1);
  repo.createStaff("two-admin", "Two Admin", hashPassword(PASSWORD_TWO), "admin", false, org2);
  repo.createStaff("two-officer", "Two Officer", hashPassword(PASSWORD_OFFICER), "user", false, org2);
  const ctx: PipelineContext = {
    repo,
    adapters: { vision: new MockVisionAdapter(), watcher: makeHeuristicWatcher(), sender },
  };
  const server: Server = await new Promise((resolve) => {
    const listening = createApp({ repo, ctx }).listen(0, "127.0.0.1", () => resolve(listening));
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const [one, two, officer] = await Promise.all([
    webLogin(base, "one-admin", PASSWORD_ONE),
    webLogin(base, "two-admin", PASSWORD_TWO),
    webLogin(base, "two-officer", PASSWORD_OFFICER),
  ]);
  expect([one.status, two.status, officer.status]).toEqual([302, 302, 302]);
  return {
    repo, base, org1, org2, one, two, officer,
    close: async () => {
      if (server.listening) await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      repo.db.close();
    },
  };
}

async function get(f: Fixture, path: string, session: Session = f.two): Promise<Response> {
  return fetch(`${f.base}${path}`, { headers: { cookie: session.cookie }, redirect: "manual" });
}

async function html(f: Fixture, path: string, session: Session = f.two): Promise<string> {
  const response = await get(f, path, session);
  expect(response.status).toBe(200);
  return response.text();
}

function addCase(repo: Repo, organizationId: number, code: string, tag: string) {
  return repo.createCase({
    emailAddress: `${tag}@example.test`, threadId: `thread-${tag}`, organizationId,
    fullName: tag, caseTypeCode: code,
  });
}

function addOutgoing(repo: Repo, organizationId: number, applicantId: number, tag: string, auto = 0): void {
  repo.insertEmail({
    organization_id: organizationId, applicant_id: applicantId, message_id: `out-${tag}`,
    thread_id: `thread-${tag}`, direction: "out", from_addr: "intake@example.test",
    to_addr: "contact@example.test", subject: `Outgoing ${tag}`, body: "Synthetic reply",
    category: null, auto, at: new Date().toISOString(), attachments: [],
  });
}

function saveMailbox(repo: Repo, organizationId: number, state: MailConnection["lifecycle_state"]): MailConnection {
  return repo.saveMailConnection(organizationId, {
    address: "intake@tenant-two.example", clientId: "tenant-two-client",
    clientSecret: "tenant-two-secret", refreshToken: "tenant-two-refresh",
    lifecycleState: state, grantedScopes: "https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send",
    verifiedAt: state === "connected" ? "2026-12-19T00:00:00.000Z" : null,
    lifecycleReason: state,
  });
}

describe("staff UI rendering audit", () => {
  it("the applicants export link names a route that actually exists", async () => {
    const f = await fixture();
    try {
      addCase(f.repo, f.org2, "TWO_REQUEST", "export-case");
      const page = await html(f, "/applicants");
      expect(page).toContain('href="/export/applicants.csv"');
      expect(page).not.toContain('href="/applicants/export.csv"');
      const exported = await get(f, "/export/applicants.csv");
      expect(exported.status).toBe(200);
      expect(exported.headers.get("content-type")).toContain("text/csv");
    } finally { await f.close(); }
  });

  it("Workspace replies and delivery capability use the acting tenant", async () => {
    const sender: EmailSender = {
      delivers: true,
      deliversFor: (organizationId) => organizationId === 1,
      send: async () => ({ providerMessageId: "synthetic", providerThreadId: null }),
    };
    expect(senderDeliversFor(sender, 1)).toBe(true);
    expect(senderDeliversFor(sender, 2)).toBe(false);
    const f = await fixture(sender);
    try {
      const oneCase = addCase(f.repo, f.org1, "SERVICE_REQUEST", "one");
      const twoCase = addCase(f.repo, f.org2, "TWO_REQUEST", "two");
      addOutgoing(f.repo, f.org1, oneCase.id, "one-a");
      addOutgoing(f.repo, f.org1, oneCase.id, "one-b", 1);
      addOutgoing(f.repo, f.org2, twoCase.id, "two-a");

      const twoHome = await html(f, "/");
      expect(twoHome).toMatch(/<span>Replies to date<\/span><b>1<\/b>/);
      expect(twoHome).toContain("Outbound delivery unavailable");
      expect(twoHome).toContain("Outbound delivery is unavailable for this workspace");
      const oneHome = await html(f, "/", f.one);
      expect(oneHome).toMatch(/<span>Replies to date<\/span><b>2<\/b>/);
      expect(oneHome).toContain("Outbound delivery available");
    } finally { await f.close(); }
  });

  it.each([
    { state: "needs_verification" as const, label: "awaiting Google verification" },
    { state: "needs_reconnect" as const, label: "Reconnect required" },
    { state: "disconnected" as const, label: "Disconnected" },
  ])("Settings and Security distinguish mailbox state: $state", async ({ state, label }) => {
    const f = await fixture();
    try {
      if (state === "disconnected") {
        saveMailbox(f.repo, f.org2, "connected");
        f.repo.disconnectMailConnection(f.org2);
      } else {
        saveMailbox(f.repo, f.org2, state);
        // Confirmed revocation sets both needs_reconnect and disabled=1.
        if (state === "needs_reconnect") f.repo.setMailConnectionDisabled(f.org2, true);
      }
      expect(await html(f, "/settings")).toContain(label);
      expect(await html(f, "/admin/security")).toContain(label);
      expect(await html(f, "/")).toContain(label);
    } finally { await f.close(); }
  });

  it("a paused mailbox is Paused, not Connected or Disconnected", async () => {
    const f = await fixture();
    try {
      saveMailbox(f.repo, f.org2, "connected");
      f.repo.setMailConnectionDisabled(f.org2, true);
      for (const path of ["/settings", "/admin/security", "/"]) {
        const page = await html(f, path);
        expect(page).toContain("Paused");
        expect(page).not.toMatch(/Gmail<\/span><b>connected/i);
      }
    } finally { await f.close(); }
  });

  it("a recorded sync failure is not shown as a healthy configuration checklist", async () => {
    const f = await fixture();
    try {
      const connection = saveMailbox(f.repo, f.org2, "connected");
      f.repo.recordMailSync(f.org2, connection.generation, { at: new Date().toISOString(), error: "Temporary provider outage" });
      expect(await html(f, "/admin/security")).toMatch(/Connected · sync failed|Failure recorded/);
      const config = await html(f, "/config?tab=replies");
      const gmailCheck = config.match(/<a href="\/settings#connections" class="readiness-item[^>]*>[\s\S]*?<\/a>/)?.[0] ?? "";
      expect(gmailCheck).toContain("Connect Gmail");
      expect(gmailCheck).not.toContain("readiness-item done");
      expect(await html(f, "/")).toMatch(/sync failed/i);
    } finally { await f.close(); }
  });

  it("ordinary admins cannot read another tenant's configuration; operators keep their existing access", async () => {
    const f = await fixture();
    try {
      const foreignPath = `/config?tab=case-types&organization=${f.org1}`;
      const foreign = await get(f, foreignPath);
      expect(foreign.status).toBe(403);
      expect(await foreign.text()).not.toContain("Tenant One Private");
      const own = await html(f, "/config?tab=case-types");
      expect(own).toContain("Tenant Two Request");
      expect(own).not.toContain("Tenant One Private");

      f.repo.setPlatformAdmin(f.repo.getStaffByUsername("two-admin")!.id, true);
      const operator = await get(f, foreignPath);
      expect(operator.status).toBe(200);
      expect(await operator.text()).toContain("Tenant One Private");
    } finally { await f.close(); }
  });

  it("Register exposes only authorized navigation and real case links", async () => {
    const f = await fixture();
    try {
      const item = addCase(f.repo, f.org2, "TWO_REQUEST", "register-case");
      const officer = await html(f, "/cases", f.officer);
      expect(officer).not.toContain('href="/config');
      expect(officer).not.toContain('href="/export/applicants.csv"');
      expect(officer).not.toContain('href="/settings/gmail/connect"');
      expect(officer).toContain(`<a class="case-link" href="/case/${item.id}"`);
      const admin = await html(f, "/cases");
      // The register's own sidebar folded into the shared top bar, where the
      // admin-only Configuration entry links to /config (the case-types tab
      // remains the config page's own navigation).
      expect(admin).toContain('href="/config"');
      expect(admin).toContain('href="/export/applicants.csv"');
      expect(admin).toContain(`<a class="case-link" href="/case/${item.id}"`);
      expect(await html(f, "/account", f.officer)).not.toContain("Your your");
    } finally { await f.close(); }
  });

  it("Mail conversations have a real link and do not depend on an inline mouse handler", async () => {
    const f = await fixture();
    try {
      const item = addCase(f.repo, f.org2, "TWO_REQUEST", "mail-case");
      f.repo.insertEmail({
        organization_id: f.org2, applicant_id: item.id, message_id: "mail-case-message",
        thread_id: item.thread_id, direction: "in", from_addr: item.email_address,
        to_addr: "intake@tenant-two.example", subject: "Keyboard-accessible conversation",
        body: "Synthetic message", category: null, auto: 0, at: new Date().toISOString(), attachments: [],
      });
      const page = await html(f, "/mail?f=all");
      const threadPath = `/mail/thread/${encodeURIComponent(item.thread_id)}`;
      expect(page).toContain(`<a class="mail-thread-link" href="${threadPath}"`);
      expect(page).not.toMatch(/<tr[^>]*onclick="location\.href/);
      expect(await html(f, threadPath)).toContain("Keyboard-accessible conversation");
    } finally { await f.close(); }
  });

  it("parked Mail reads, actions and audit exports fail closed across tenants with colliding thread keys", async () => {
    const f = await fixture();
    try {
      const threadId = "shared-parked-thread";
      for (const [organizationId, tag] of [[f.org1, "one"], [f.org2, "two"]] as const) {
        f.repo.insertEmail({
          organization_id: organizationId, applicant_id: null, message_id: `parked-${tag}`,
          thread_id: threadId, direction: "in", from_addr: `${tag}@example.test`,
          to_addr: "intake@example.test", subject: `TENANT ${tag.toUpperCase()} PARKED SUBJECT`,
          body: `TENANT ${tag.toUpperCase()} PARKED PRIVATE BODY`, category: "other", auto: 0,
          at: new Date().toISOString(), attachments: [],
        });
      }
      f.repo.audit(null, "system", "email_parked_non_intake", "UNATTRIBUTED_SYSTEM_AUDIT_CANARY");

      const own = await html(f, `/mail/thread/${threadId}`);
      expect(own).toContain("TENANT TWO PARKED PRIVATE BODY");
      expect(own).not.toContain("TENANT ONE PARKED PRIVATE BODY");

      const action = await fetch(`${f.base}/mail/thread/${threadId}/action`, {
        method: "POST", redirect: "manual",
        headers: { cookie: f.two.cookie, "content-type": "application/x-www-form-urlencoded" },
        body: `_csrf=${encodeURIComponent(f.two.csrf)}&action=star&back=${encodeURIComponent("/mail?f=all")}`,
      });
      expect(action.status).toBe(302);
      expect(f.repo.emailsForThread(threadId, f.org2).every((email) => (email.labels ?? "").includes("starred"))).toBe(true);
      expect(f.repo.emailsForThread(threadId, f.org1).every((email) => !(email.labels ?? "").includes("starred"))).toBe(true);

      const audit = await get(f, "/export/audit.csv");
      expect(audit.status).toBe(200);
      expect(await audit.text()).not.toContain("UNATTRIBUTED_SYSTEM_AUDIT_CANARY");
    } finally { await f.close(); }
  });
});
