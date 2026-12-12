import type Database from "better-sqlite3";

/** Single integration point for Agent3's allowance API. Baseline only has
 * one runtime connector per org: project active authorized addresses without
 * opening secrets. No assignment rows, config-only addresses or fees. Do not
 * activate paid terms before Agent3 confirms pause/reconnect semantics. */
export function mailboxAllowance(db: Database.Database, organizationId: number): { used: number; includes(address: string): boolean } {
  const rows = db.prepare(`SELECT lower(trim(address)) AS address FROM organization_mail_connections
    WHERE organization_id=? AND trim(address)<>'' AND trim(refresh_token)<>'' AND lower(disabled) NOT IN ('1','true')`)
    .all(organizationId) as { address: string }[];
  return { used: rows.length, includes: address => rows.some(r => r.address === address.trim().toLowerCase()) };
}
