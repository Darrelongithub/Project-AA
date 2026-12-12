import type Database from "better-sqlite3";

export interface MailboxInvariantIssue {
  code: "missing_assignment" | "stale_assignment" | "address_mismatch" | "duplicate_assignment";
  detail: string;
}

export interface MailboxInvariantReport {
  organizationId: number;
  issues: MailboxInvariantIssue[];
  connectionAddress: string | null;
  activeAssignments: string[];
}

/**
 * Read-only comparison between runtime connection state and billing assignments.
 * This reports drift only; it does not determine paid semantics or reconcile
 * either registry. Address comparison is trim + case-fold only; it does not
 * infer Gmail aliases or provider-specific equivalence.
 */
export function inspectMailboxInvariants(db: Database.Database, organizationId: number): MailboxInvariantReport {
  if (!Number.isSafeInteger(organizationId) || organizationId < 1) throw new Error("A valid organization id is required");
  const organization = db.prepare("SELECT 1 FROM organizations WHERE id=?").get(organizationId);
  if (!organization) throw new Error("Organization does not exist");

  const connection = db.prepare(`SELECT address, disabled FROM organization_mail_connections WHERE organization_id=?`)
    .get(organizationId) as { address: string; disabled: string } | undefined;
  const assignments = db.prepare(`SELECT mailbox_address FROM organization_mailbox_connections
    WHERE organization_id=? AND active=1 ORDER BY mailbox_address`)
    .all(organizationId) as Array<{ mailbox_address: string }>;
  const connectionAddress = connection?.address.trim() || null;
  const activeAssignments = assignments.map((row) => row.mailbox_address.trim());
  const normalize = (address: string): string => address.trim().toLowerCase();
  const expected = connectionAddress ? normalize(connectionAddress) : null;
  const assignedCounts = new Map<string, number>();
  for (const address of activeAssignments) {
    const key = normalize(address);
    assignedCounts.set(key, (assignedCounts.get(key) ?? 0) + 1);
  }

  const issues: MailboxInvariantIssue[] = [];
  for (const [address, count] of assignedCounts) {
    if (count > 1) issues.push({ code: "duplicate_assignment", detail: `${count} active assignment rows normalize to ${address}.` });
  }

  if (expected && connection?.disabled !== "1" && connection?.disabled !== "true" && !assignedCounts.has(expected)) {
    issues.push({ code: "missing_assignment", detail: `Runtime mailbox ${expected} has no active billing assignment.` });
  }
  for (const address of assignedCounts.keys()) {
    if (!expected || connection?.disabled === "1" || connection?.disabled === "true") {
      issues.push({ code: "stale_assignment", detail: `Active billing assignment ${address} has no enabled runtime mailbox address.` });
    } else if (address !== expected) {
      issues.push({ code: "address_mismatch", detail: `Active billing assignment ${address} differs from runtime mailbox ${expected}.` });
    }
  }

  return { organizationId, issues, connectionAddress, activeAssignments };
}

export function formatMailboxInvariantReport(report: MailboxInvariantReport): string {
  const header = `organization #${report.organizationId} · runtime address: ${report.connectionAddress ?? "none"} · active assignments: ${report.activeAssignments.length}`;
  if (!report.issues.length) return `${header}\nPASS registries_match · no address/count drift detected (this is not a billing-policy approval).`;
  return `${header}\n${report.issues.map((issue) => `WARN ${issue.code} · ${issue.detail}`).join("\n")}`;
}
