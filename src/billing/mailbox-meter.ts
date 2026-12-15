import type Database from "better-sqlite3";
import { mailboxConnectionIsCounted } from "../ingestion/connections";
import type { MailConnection } from "../db/repo";

/** Billing consumes the lifecycle authority from connections.ts. It never
 * infers paid state from pause flags or the compatibility assignment table. */
export function mailboxAllowance(db: Database.Database, organizationId: number): { used: number; includes(address: string): boolean } {
  const rows = db.prepare(`SELECT organization_id, address, client_id, client_secret, refresh_token, lifecycle_state
    FROM organization_mail_connections WHERE organization_id=?`).all(organizationId) as Array<
      Pick<MailConnection, "organization_id" | "address" | "client_id" | "client_secret" | "refresh_token" | "lifecycle_state">
    >;
  const counted = rows.filter(mailboxConnectionIsCounted);
  return {
    used: counted.length,
    includes: address => counted.some(row => row.address.trim().toLowerCase() === address.trim().toLowerCase()),
  };
}
