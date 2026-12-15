import { describe, expect, it } from "vitest";
import { inspectMailboxInvariants } from "../src/ops/mailboxInvariant";
import { transitionMailboxConnection } from "../src/ingestion/connections";
import { freshRepo } from "./helpers";

const credentials = (address: string) => ({
  actor: "admin", address, clientId: "client", clientSecret: "secret", refreshToken: `token-${address}`,
  grantedScopes: "https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send",
  verifiedAt: new Date().toISOString(),
});

describe("mailbox lifecycle registry invariant inspection", () => {
  it("verifies contract-to-assignment drift without mutating either registry", () => {
    const repo = freshRepo({ name: "Invariant tenant" });
    const organizationId = repo.listOrganizations()[0].id;
    transitionMailboxConnection(repo, organizationId, "connect", credentials("Current@Example.test"));
    repo.db.prepare(`INSERT INTO organization_mailbox_connections (organization_id,mailbox_address,active)
      VALUES (?, 'old@example.test',1), (?, 'CURRENT@example.test',1)`).run(organizationId, organizationId);

    const before = repo.db.prepare(`SELECT mailbox_address,active FROM organization_mailbox_connections
      WHERE organization_id=? ORDER BY mailbox_address`).all(organizationId);
    const report = inspectMailboxInvariants(repo.db, organizationId);
    const after = repo.db.prepare(`SELECT mailbox_address,active FROM organization_mailbox_connections
      WHERE organization_id=? ORDER BY mailbox_address`).all(organizationId);

    expect(report.issues.map((issue) => issue.code)).toEqual(expect.arrayContaining(["address_mismatch", "duplicate_assignment"]));
    expect(report.countedUsage).toBe(1);
    expect(after).toEqual(before);
    expect(JSON.stringify(report)).not.toContain("token-Current");
    repo.db.close();
  });

  it("detects a missing mirror for a complete counted runtime connection", () => {
    const repo = freshRepo({ name: "Missing assignment" });
    const organizationId = repo.listOrganizations()[0].id;
    repo.saveMailConnection(organizationId, {
      ...credentials("plus+tag@gmail.com"), lifecycleState: "connected",
    });
    repo.db.prepare("DELETE FROM organization_mailbox_connections WHERE organization_id=?").run(organizationId);

    expect(inspectMailboxInvariants(repo.db, organizationId).issues).toEqual([
      { code: "missing_assignment", detail: "Counted runtime mailbox plus+tag@gmail.com has no active billing assignment." },
    ]);
    repo.db.close();
  });

  it("treats pause as a held slot and verifies its active billing mirror", () => {
    const repo = freshRepo({ name: "Paused assignment" });
    const organizationId = repo.listOrganizations()[0].id;
    transitionMailboxConnection(repo, organizationId, "connect", credentials("paused@example.test"));
    transitionMailboxConnection(repo, organizationId, "pause", { actor: "admin" });

    const report = inspectMailboxInvariants(repo.db, organizationId);
    expect(report.lifecycleState).toBe("connected");
    expect(report.countedUsage).toBe(1);
    expect(report.issues).toEqual([]);
    repo.db.close();
  });
});
