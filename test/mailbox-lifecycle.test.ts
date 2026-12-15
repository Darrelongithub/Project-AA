import { describe, expect, it } from "vitest";
import { getPlanUsage } from "../src/billing/usage";
import { inspectMailboxInvariants } from "../src/ops/mailboxInvariant";
import { transitionMailboxConnection } from "../src/ingestion/connections";
import { syncOrganizationMailbox } from "../src/ingestion/connections";
import type { GmailClient } from "../src/ingestion/gmailClient";
import type { PipelineContext } from "../src/pipeline/adapters";
import { freshRepo } from "./helpers";

const requiredScopes = "https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send";
const grant = (address: string, token = `token-${address}`) => ({
  actor: "test-admin", address, clientId: "client-id", clientSecret: "client-secret", refreshToken: token,
  grantedScopes: requiredScopes, verifiedAt: new Date().toISOString(),
});

const ownerTable = [
  { label: "usable authorized connection", initial: false, event: "connect", count: 1 },
  { label: "same-org reconnect", initial: true, event: "reconnect", count: 1 },
  { label: "same-org address replacement", initial: true, event: "replace_address", count: 1 },
  { label: "admin-disabled pause", initial: true, event: "pause", count: 1 },
  { label: "resume", initial: true, event: "resume", count: 1 },
  { label: "disable alias", initial: true, event: "disable", count: 1 },
  { label: "transient sync failure", initial: true, event: "transient", count: 1 },
  { label: "organization suspension", initial: true, event: "suspend", count: 1 },
  { label: "invalid_grant / confirmed revocation", initial: true, event: "revoke_confirmed", count: 0 },
  { label: "explicit disconnect", initial: true, event: "disconnect", count: 0 },
  { label: "manual incomplete / no refresh token", initial: false, event: "manual_save", count: 0 },
] as const;

describe("approved mailbox lifecycle counting contract", () => {
  it.each(ownerTable)("$label counts $count and leaves runtime and billing registries consistent", ({ initial, event, count }) => {
    const repo = freshRepo({ name: `Lifecycle ${event}` });
    const organizationId = repo.listOrganizations()[0].id;
    if (initial) transitionMailboxConnection(repo, organizationId, "connect", grant("first@example.test"));
    if (event === "resume") transitionMailboxConnection(repo, organizationId, "pause", { actor: "test-admin" });
    if (event === "transient") repo.recordMailSync(organizationId, repo.getMailConnection(organizationId)!.generation, { at: new Date().toISOString(), error: "temporary outage" });
    if (event === "suspend") repo.setOrganizationSuspended(organizationId, "maintenance");
    if (event === "manual_save") {
      transitionMailboxConnection(repo, organizationId, "manual_save", { actor: "test-admin", address: "manual@example.test", clientId: "client-id", clientSecret: "client-secret" });
    } else if (event !== "transient" && event !== "suspend") {
      const nextAddress = event === "replace_address" ? "replacement@example.test" : "first@example.test";
      transitionMailboxConnection(repo, organizationId, event, {
        ...grant(nextAddress, `next-${event}-token`),
        ...(event === "revoke_confirmed" ? { reason: "invalid_grant" } : {}),
      });
    }

    expect(getPlanUsage(repo.db, organizationId).used.mailboxConnections).toBe(count);
    const report = inspectMailboxInvariants(repo.db, organizationId);
    expect(report.countedUsage).toBe(count);
    expect(report.issues).toEqual([]);
    repo.db.close();
  });

  it("retains a non-secret ownership claim after disconnect so another tenant cannot adopt the old token", () => {
    const repo = freshRepo({ name: "Claim owner" });
    const orgA = repo.listOrganizations()[0].id;
    const orgB = repo.createOrganization({ name: "Claim challenger" }).id;
    transitionMailboxConnection(repo, orgA, "connect", grant("owner@example.test", "historical-token"));
    transitionMailboxConnection(repo, orgA, "disconnect", { actor: "test-admin" });
    expect(() => transitionMailboxConnection(repo, orgB, "manual_save", {
      actor: "test-admin", address: "challenger@example.test", clientId: "client-id", clientSecret: "client-secret", refreshToken: "historical-token",
    })).toThrow(/already bound to another organization/);
    expect(repo.getMailConnection(orgB)).toBeNull();
    expect(getPlanUsage(repo.db, orgA).used.mailboxConnections).toBe(0);
    repo.db.close();
  });

  it("sync observing invalid_grant sets needs_reconnect and releases the slot; tenant B is untouched", async () => {
    const repo = freshRepo({ name: "Revocation A" });
    const orgA = repo.listOrganizations()[0].id;
    const orgB = repo.createOrganization({ name: "Revocation B" }).id;
    transitionMailboxConnection(repo, orgA, "connect", grant("a@example.test", "token-a"));
    transitionMailboxConnection(repo, orgB, "connect", grant("b@example.test", "token-b"));
    const beforeB = JSON.stringify(repo.getMailConnection(orgB));
    const result = await syncOrganizationMailbox({
      repo,
      ctx: { repo, adapters: {} } as PipelineContext,
      clientFactory: () => ({ watchTarget: () => "sandbox inbox", listRecentMessageIds: async () => { throw new Error("invalid_grant"); } }) as unknown as GmailClient,
    }, orgA);

    expect(result.error?.message).toBe("invalid_grant");
    expect(repo.getMailConnection(orgA)?.lifecycle_state).toBe("needs_reconnect");
    expect(repo.getMailConnection(orgA)?.lifecycle_reason).toBe("invalid_grant_confirmed");
    expect(getPlanUsage(repo.db, orgA).used.mailboxConnections).toBe(0);
    expect(getPlanUsage(repo.db, orgB).used.mailboxConnections).toBe(1);
    expect(JSON.stringify(repo.getMailConnection(orgB))).toBe(beforeB);
    expect(inspectMailboxInvariants(repo.db, orgA).issues).toEqual([]);
    expect(inspectMailboxInvariants(repo.db, orgB).issues).toEqual([]);
    repo.db.close();
  });
});
