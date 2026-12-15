import type Database from "better-sqlite3";
import { mailboxConnectionIsCounted } from "../ingestion/connections";
import type { MailConnection } from "../db/repo";

export interface MailboxInvariantIssue {
  code: "missing_assignment" | "stale_assignment" | "address_mismatch" | "duplicate_assignment";
  detail: string;
}

export interface MailboxInvariantReport {
  organizationId: number;
  issues: MailboxInvariantIssue[];
  connectionAddress: string | null;
  activeAssignments: string[];
  lifecycleState: MailConnection["lifecycle_state"] | null;
  lifecycleReason: string | null;
  countedUsage: number;
}

/** Read-only verifier for the shared lifecycle contract and billing mirror. */
export function inspectMailboxInvariants(db: Database.Database, organizationId: number): MailboxInvariantReport {
  if (!Number.isSafeInteger(organizationId) || organizationId < 1) throw new Error("A valid organization id is required");
  if (!db.prepare("SELECT 1 FROM organizations WHERE id=?").get(organizationId)) throw new Error("Organization does not exist");

  const connection = db.prepare(`SELECT organization_id, address, client_id, client_secret, refresh_token, lifecycle_state, lifecycle_reason
    FROM organization_mail_connections WHERE organization_id=?`).get(organizationId) as Pick<MailConnection,
      "organization_id" | "address" | "client_id" | "client_secret" | "refresh_token" | "lifecycle_state" | "lifecycle_reason"> | undefined;
  const assignments = db.prepare(`SELECT mailbox_address FROM organization_mailbox_connections
    WHERE organization_id=? AND active=1 ORDER BY mailbox_address`).all(organizationId) as Array<{ mailbox_address: string }>;
  const connectionAddress = connection?.address.trim() || null;
  const activeAssignments = assignments.map((row) => row.mailbox_address.trim());
  const normalize = (address: string): string => address.trim().toLowerCase();
  const shouldCount = mailboxConnectionIsCounted(connection ?? null);
  const expected = shouldCount ? normalize(connection!.address) : null;
  const assignedCounts = new Map<string, number>();
  for (const address of activeAssignments) {
    const key = normalize(address);
    assignedCounts.set(key, (assignedCounts.get(key) ?? 0) + 1);
  }

  const issues: MailboxInvariantIssue[] = [];
  for (const [address, count] of assignedCounts) {
    if (count > 1) issues.push({ code: "duplicate_assignment", detail: `${count} active assignment rows normalize to ${address}.` });
  }
  if (expected && !assignedCounts.has(expected)) {
    issues.push({ code: "missing_assignment", detail: `Counted runtime mailbox ${expected} has no active billing assignment.` });
  }
  for (const address of assignedCounts.keys()) {
    if (!expected) {
      issues.push({ code: "stale_assignment", detail: `Active billing assignment ${address} is not counted by the lifecycle contract (${connection?.lifecycle_state ?? "no connection"}).` });
    } else if (address !== expected) {
      issues.push({ code: "address_mismatch", detail: `Active billing assignment ${address} differs from counted runtime mailbox ${expected}.` });
    }
  }

  return {
    organizationId,
    issues,
    connectionAddress,
    activeAssignments,
    lifecycleState: connection?.lifecycle_state ?? null,
    lifecycleReason: connection?.lifecycle_reason ?? null,
    countedUsage: shouldCount ? 1 : 0,
  };
}

export function formatMailboxInvariantReport(report: MailboxInvariantReport): string {
  const header = `organization #${report.organizationId} · runtime address: ${report.connectionAddress ?? "none"} · state: ${report.lifecycleState ?? "none"} · counted: ${report.countedUsage} · active assignments: ${report.activeAssignments.length}`;
  if (!report.issues.length) return `${header}\nPASS registries_match · lifecycle contract and billing mirror agree.`;
  return `${header}\n${report.issues.map((issue) => `WARN ${issue.code} · ${issue.detail}`).join("\n")}`;
}
