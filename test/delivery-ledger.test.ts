import { afterEach, describe, expect, it } from "vitest";
import { openDb } from "../src/db/db";
import { Repo } from "../src/db/repo";
import { seedDefaults } from "../src/db/seed";
import { deliverEmail, isLoopProtectedMail } from "../src/delivery/dispatcher";
import type { EmailSender } from "../src/pipeline/adapters";

const dbs: ReturnType<typeof openDb>[] = [];
afterEach(() => { for (const db of dbs.splice(0)) db.close(); });
function setup(sender: EmailSender) {
  const db = openDb(":memory:"); dbs.push(db);
  const repo = new Repo(db); seedDefaults(repo);
  const org = repo.createOrganization({ name: "Test workspace" });
  return { repo, org, input: { repo, organizationId: org.id, senderForOrg: () => sender, decisionKey: "decision-1", to: "x@example.test", subject: "test", body: "test", threadId: "", origin: "auto" as const, sleep: async () => {} } };
}
describe("delivery ledger safety", () => {
  it("does not treat simulated sends as provider acceptance", async () => {
    const { repo, input } = setup({ delivers: true, send: async () => ({ simulated: true }) });
    const result = await deliverEmail(input);
    expect(result.status).toBe("held");
    expect(result.heldReason).toBe("simulated");
    expect(repo.getIntent(result.intentId)?.status).not.toBe("accepted");
  });
  it("does not resend an ambiguous outcome", async () => {
    let sends = 0;
    const { repo, input } = setup({ delivers: true, send: async () => { sends++; throw new Error("network timeout"); } });
    const first = await deliverEmail(input);
    expect(first.status).toBe("uncertain");
    await deliverEmail(input);
    expect(sends).toBe(1);
    expect(repo.getIntent(first.intentId)?.status).toBe("uncertain");
  });
  it("marks stale sending leases uncertain instead of reclaiming them", () => {
    const { repo, org } = setup({ delivers: false, send: async () => {} });
    const intent = repo.createDeliveryIntent({ organizationId: org.id, decisionKey: "stale", toAddress: "x@example.test", subject: "s", body: "b", origin: "auto", status: "queued" });
    expect(repo.claimIntent(intent.id, "first", -1000)).toBe(true);
    expect(repo.claimIntent(intent.id, "second")).toBe(false);
    expect(repo.getIntent(intent.id)?.status).toBe("uncertain");
  });
  it("holds suspended workspaces before sending", async () => {
    let sends = 0;
    const { repo, org, input } = setup({ delivers: true, send: async () => { sends++; } });
    repo.suspendOrganization(org.id, "test");
    const result = await deliverEmail(input);
    expect(result.heldReason).toBe("organization_suspended");
    expect(sends).toBe(0);
  });
  it("detects automated and list mail", () => {
    expect(isLoopProtectedMail({ from: "person@example.test", subject: "Hi", headers: { "auto-submitted": "auto-replied" } })).toBe(true);
    expect(isLoopProtectedMail({ from: "list@example.test", subject: "Hi", headers: { "list-id": "test" } })).toBe(true);
  });
});
