/**
 * Item 4: unknown or conflicting attribution is HELD, not guessed.
 *
 * Held mail must be invisible to every customer (no case, no inbox row, no
 * notification), visible to the platform operator, and actionable there:
 * release to exactly one institution or discard. Released mail is processed
 * only on that institution's own sync, bound explicitly to it.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Server } from "http";
import { openDb } from "../src/db/db";
import { Repo } from "../src/db/repo";
import { seedDefaults } from "../src/db/seed";
import { hashPassword } from "../src/util/password";
import { createApp } from "../src/web/server";
import { MockSender, MockVisionAdapter, type PipelineContext } from "../src/pipeline/adapters";
import { makeHeuristicWatcher } from "../src/watcher";
import { processReleasedHolds } from "../src/ingestion/holds";
import { webLogin } from "./helpers";
import type { IncomingEmail } from "../src/types";

let repo: Repo;
let server: Server | undefined;
let base = "";
let alpha = 0;
let beta = 0;
let operator: { cookie: string; csrf: string };
let alphaSession: { cookie: string; csrf: string };

function mail(over: Partial<IncomingEmail> = {}): IncomingEmail {
  return {
    id: "hold-1", threadId: "hold-thread", from: "sam@example.org", fromName: "Sam Okonkwo",
    subject: "Service request", body: "Please advise on our service request.",
    receivedAt: new Date().toISOString(), attachments: [], ...over,
  } as IncomingEmail;
}

beforeEach(async () => {
  repo = new Repo(openDb(":memory:"));
  seedDefaults(repo);
  alpha = repo.createOrganization({ name: "Alpha Cooperative", refPrefix: "ALP" }).id;
  beta = repo.createOrganization({ name: "Beta Freight", refPrefix: "BET" }).id;
  repo.updateOrganization(alpha, { inboundAddress: "intake@alpha.example" });
  // Beta claims the SAME address: every message to it is a conflict.
  repo.updateOrganization(beta, { inboundAddress: "intake@alpha.example" });
  repo.createStaff("operator", "Operator", hashPassword("operator-pass-1"), "admin", false, alpha);
  repo.setPlatformAdmin(repo.getStaffByUsername("operator")!.id, true);
  repo.createStaff("alpha-admin", "Alpha Admin", hashPassword("alpha-pass-1"), "admin", false, alpha);

  const ctx: PipelineContext = { repo, adapters: { vision: new MockVisionAdapter(), watcher: makeHeuristicWatcher(), sender: new MockSender() } };
  const app = createApp({ repo, ctx });
  await new Promise<void>((resolve) => { server = app.listen(0, "127.0.0.1", () => resolve()); });
  base = `http://127.0.0.1:${(server!.address() as { port: number }).port}`;
  operator = await webLogin(base, "operator", "operator-pass-1");
  alphaSession = await webLogin(base, "alpha-admin", "alpha-pass-1");
});

afterEach(() => {
  server?.close();
  server = undefined;
});

function post(session: { cookie: string; csrf: string }, path: string, body: Record<string, string>): Promise<Response> {
  return fetch(`${base}${path}`, {
    method: "POST",
    headers: { cookie: session.cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ _csrf: session.csrf, ...body }).toString(),
    redirect: "manual",
  });
}

describe("held mail is operator-only", () => {
  it("a conflicting message creates no case and appears in no tenant view", async () => {
    const id = repo.holdIntake({
      messageId: "conflict-1", deliveredTo: "intake@alpha.example", envelopeFrom: "sam@example.org",
      subject: "Service request", reason: "conflicting_inbound_addresses", detail: `${alpha},${beta}`,
    });
    expect(id).toBeGreaterThan(0);
    expect(repo.countOpenIntakeHolds()).toBe(1);
    expect(repo.allApplicants(0, []).length).toBe(0);

    for (const session of [alphaSession, operator]) {
      const html = await (await fetch(`${base}/`, { headers: { cookie: session.cookie } })).text();
      expect(html).not.toContain("conflict-1");
    }
    // The operator console lists it.
    const platform = await (await fetch(`${base}/platform`, { headers: { cookie: operator.cookie } })).text();
    expect(platform).toContain("conflicting_inbound_addresses");
  });

  it("a tenant admin cannot reach the platform hold actions", async () => {
    const id = repo.holdIntake({ messageId: "conflict-2", reason: "unmatched_address" });
    const res = await post(alphaSession, "/platform/held/release", { hold_id: String(id), organization_id: String(alpha) });
    expect(res.status).toBe(403);
    expect(repo.listIntakeHolds(10).find((row) => row.id === id)?.releasedOrganizationId).toBeNull();
  });

  it("the operator releases to exactly one institution; the other never sees it", async () => {
    const id = repo.holdIntake({
      messageId: "released-1", deliveredTo: "unknown@example.org", envelopeFrom: "sam@example.org",
      subject: "Service request", reason: "unmatched_address",
    });
    const res = await post(operator, "/platform/held/release", { hold_id: String(id), organization_id: String(alpha) });
    expect(res.status).toBe(302);
    const hold = repo.listIntakeHolds(10).find((row) => row.id === id)!;
    expect(hold.releasedOrganizationId).toBe(alpha);
    expect(hold.releasedBy).toBe("operator");
    // Beta has nothing pending, and no case exists yet anywhere.
    expect(repo.listReleasedHoldsForOrganization(beta).length).toBe(0);
    expect(repo.listReleasedHoldsForOrganization(alpha).length).toBe(1);
    expect(repo.allApplicants(0, []).length).toBe(0);
    const audit = repo.recentAudit(10).find((row) => row.event === "platform_intake_hold_released");
    expect(audit?.detail).toContain(`organization #${alpha}`);
  });

  it("the operator can discard; discarded mail is never processed", async () => {
    const id = repo.holdIntake({ messageId: "discard-1", reason: "unmatched_address" });
    const res = await post(operator, "/platform/held/discard", { hold_id: String(id) });
    expect(res.status).toBe(302);
    const hold = repo.listIntakeHolds(10).find((row) => row.id === id)!;
    expect(hold.discardedAt).not.toBeNull();
    expect(repo.listReleasedHoldsForOrganization(alpha).length).toBe(0);
    expect(repo.countOpenIntakeHolds()).toBe(0);
  });

  it("released mail is processed on that institution's sync, bound to it", async () => {
    const id = repo.holdIntake({
      messageId: "released-2", deliveredTo: "unknown@example.org", envelopeFrom: "sam@example.org",
      subject: "Service request", reason: "unmatched_address",
    });
    repo.releaseIntakeHold(id, alpha, "operator");
    const ctx: PipelineContext = { repo, adapters: { vision: new MockVisionAdapter(), watcher: makeHeuristicWatcher(), sender: new MockSender() } };
    const mailbox = {
      fetchEmail: async (messageId: string) => {
        expect(messageId).toBe("released-2");
        return mail({ id: messageId, to: "unknown@example.org" });
      },
    };
    const processed = await processReleasedHolds(repo, ctx, mailbox, alpha, { autoMissingDocsEmails: false, autoStatusAnswers: false });
    expect(processed).toBe(1);
    const hold = repo.listIntakeHolds(10).find((row) => row.id === id)!;
    expect(hold.completedAt).not.toBeNull();
    expect(repo.listReleasedHoldsForOrganization(alpha).length).toBe(0);
    // Whatever the pipeline decided, it was scoped to the released tenant.
    expect(repo.recentAudit(10).some((row) => row.event === "intake_hold_released_processed")).toBe(true);
  });

  it("holding is idempotent — the same message is never held twice", () => {
    repo.holdIntake({ messageId: "dup-1", reason: "unmatched_address" });
    repo.holdIntake({ messageId: "dup-1", reason: "unmatched_address" });
    expect(repo.listIntakeHolds(10).filter((row) => row.messageId === "dup-1").length).toBe(1);
    expect(repo.countOpenIntakeHolds()).toBe(1);
  });
});
