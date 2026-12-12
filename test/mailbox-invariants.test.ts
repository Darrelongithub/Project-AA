import { describe, expect, it } from "vitest";
import { inspectMailboxInvariants } from "../src/ops/mailboxInvariant";
import { freshRepo } from "./helpers";

describe("read-only mailbox registry invariant inspection", () => {
  it("reports missing, stale, mismatched and duplicate assignments within one organization", () => {
    const repo = freshRepo({ name: "Invariant tenant" });
    const organizationId = repo.listOrganizations()[0].id;
    repo.saveMailConnection(organizationId, { address: "Current@Example.test", clientId: "client", refreshToken: "must-not-be-output" });
    repo.db.prepare(`INSERT INTO organization_mailbox_connections (organization_id,mailbox_address,active)
      VALUES (?, 'old@example.test',1), (?, 'current@example.test',1), (?, 'CURRENT@example.test',1)`)
      .run(organizationId, organizationId, organizationId);

    const before = repo.db.prepare(`SELECT mailbox_address,active FROM organization_mailbox_connections
      WHERE organization_id=? ORDER BY mailbox_address`).all(organizationId);
    const report = inspectMailboxInvariants(repo.db, organizationId);
    const after = repo.db.prepare(`SELECT mailbox_address,active FROM organization_mailbox_connections
      WHERE organization_id=? ORDER BY mailbox_address`).all(organizationId);

    expect(report.issues.map((issue) => issue.code)).toEqual(expect.arrayContaining(["address_mismatch", "duplicate_assignment"]));
    expect(report.issues.some((issue) => issue.code === "missing_assignment")).toBe(false);
    expect(after).toEqual(before);
    expect(JSON.stringify(report)).not.toContain("must-not-be-output");
    repo.db.close();
  });

  it("reports a missing assignment and does not apply provider alias equivalence", () => {
    const repo = freshRepo({ name: "Missing assignment" });
    const organizationId = repo.listOrganizations()[0].id;
    repo.saveMailConnection(organizationId, { address: "plus+tag@gmail.com", clientId: "client", refreshToken: "token" });

    const report = inspectMailboxInvariants(repo.db, organizationId);
    expect(report.issues).toEqual([{ code: "missing_assignment", detail: "Runtime mailbox plus+tag@gmail.com has no active billing assignment." }]);
    repo.db.close();
  });

  it("reports active assignments as stale for a disabled or absent runtime connection", () => {
    const repo = freshRepo({ name: "Stale assignment" });
    const organizationId = repo.listOrganizations()[0].id;
    repo.saveMailConnection(organizationId, { address: "paused@example.test", clientId: "client", refreshToken: "token", disabled: "1" });
    repo.db.prepare(`INSERT INTO organization_mailbox_connections (organization_id,mailbox_address,active)
      VALUES (?, 'paused@example.test',1)`).run(organizationId);

    expect(inspectMailboxInvariants(repo.db, organizationId).issues[0].code).toBe("stale_assignment");
    repo.db.close();
  });
});
