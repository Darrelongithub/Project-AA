import type Database from "better-sqlite3";
import { mailboxAllowance } from "./mailbox-meter";
import { mailboxConnectionIsCounted } from "../ingestion/connections";
import { PlanLimitExceededError, SUBSCRIPTION_PLAN, type PlanLimitKey, type PlanUsage } from "./plans";

export interface PlanUsageSnapshot {
  organizationId: number;
  monthStart: string;
  limits: typeof SUBSCRIPTION_PLAN.limits;
  used: PlanUsage;
  remaining: PlanUsage;
  warnings: PlanLimitKey[];
}

function utcMonthStart(now: Date): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
}

function assertOrganizationId(organizationId: number): void {
  if (!Number.isSafeInteger(organizationId) || organizationId < 1) throw new Error("Invalid organization id for plan usage");
}

/** Tenant-scoped usage; legacy mailbox assignments are export compatibility only. */
export function getPlanUsage(db: Database.Database, organizationId: number, now = new Date()): PlanUsageSnapshot {
  assertOrganizationId(organizationId);
  const monthStart = utcMonthStart(now);
  const count = (sql: string, ...params: unknown[]): number => {
    const row = db.prepare(sql).get(...params) as { n?: number } | undefined;
    return Number(row?.n ?? 0);
  };
  const used: PlanUsage = {
    staff: count("SELECT COUNT(*) AS n FROM staff_users WHERE COALESCE(organization_id,1)=? AND COALESCE(demo,0)=0 AND active=1", organizationId),
    mailboxConnections: mailboxAllowance(db, organizationId).used,
    monthlyCases: count("SELECT COUNT(*) AS n FROM applicants WHERE COALESCE(organization_id,1)=? AND demo=0 AND datetime(created_at)>=datetime(?)", organizationId, monthStart),
    storageBytes: count(`SELECT COALESCE(SUM(i.byte_size),0) AS n FROM inbound_attachments i
      WHERE i.organization_id=? AND (i.applicant_id IS NULL OR COALESCE((SELECT a.demo FROM applicants a WHERE a.id=i.applicant_id),0)=0)`, organizationId),
    monthlyAiCalls: count("SELECT COUNT(*) AS n FROM ai_usage_events WHERE organization_id=? AND datetime(created_at)>=datetime(?)", organizationId, monthStart),
  };
  const remaining = Object.fromEntries(Object.entries(SUBSCRIPTION_PLAN.limits).map(([key, limit]) => [
    key,
    Math.max(0, limit - used[key as PlanLimitKey]),
  ])) as PlanUsage;
  const warnings = (Object.keys(SUBSCRIPTION_PLAN.limits) as PlanLimitKey[]).filter((key) => {
    const limit = SUBSCRIPTION_PLAN.limits[key];
    if (key === "monthlyAiCalls" && limit === 0) return false;
    return used[key] >= Math.max(1, Math.ceil(limit * 0.8));
  });
  return { organizationId, monthStart, limits: SUBSCRIPTION_PLAN.limits, used, remaining, warnings };
}

export function assertPlanCapacity(db: Database.Database, organizationId: number, key: PlanLimitKey, additional = 1, now = new Date()): void {
  if (!Number.isSafeInteger(additional) || additional < 0) throw new Error("Invalid plan usage increment");
  const usage = getPlanUsage(db, organizationId, now);
  if (usage.used[key] + additional > usage.limits[key]) {
    throw new PlanLimitExceededError(key, usage.used[key], usage.limits[key]);
  }
}

function normalizedMailboxAddress(mailboxAddress: string): string {
  const address = mailboxAddress.trim().toLowerCase();
  const parts = address.split("@");
  if (parts.length !== 2 || !parts[0] || !parts[1] || parts.some((part) => !part.trim() || part !== part.trim()) || !parts[1].includes(".")) {
    throw new Error("A valid mailbox address is required");
  }
  return address;
}

/** Preflight a connector action without creating the assignment row. */
export function assertMailboxConnectionCapacity(db: Database.Database, organizationId: number, mailboxAddress: string): void {
  assertOrganizationId(organizationId);
  const address = normalizedMailboxAddress(mailboxAddress);
  const current = db.prepare(`SELECT lifecycle_state,address,client_id,client_secret,refresh_token FROM organization_mail_connections WHERE organization_id=?`).get(organizationId) as {
    lifecycle_state: "connected" | "needs_reconnect" | "disconnected" | "needs_verification";
    address: string; client_id: string; client_secret: string; refresh_token: string;
  } | undefined;
  // Address replacement for this same organization reuses its held slot.
  if (!enforcePlanLimits() || mailboxAllowance(db, organizationId).includes(address) || mailboxConnectionIsCounted(current ?? null)) return;
  assertPlanCapacity(db, organizationId, "mailboxConnections");
}

/** The quota check and assignment write share an IMMEDIATE transaction. */
export function recordMailboxConnection(db: Database.Database, organizationId: number, mailboxAddress: string): void {
  assertOrganizationId(organizationId);
  const address = normalizedMailboxAddress(mailboxAddress);
  db.transaction(() => {
    assertMailboxConnectionCapacity(db, organizationId, address);
    const existing = db.prepare(`SELECT active FROM organization_mailbox_connections WHERE organization_id=? AND mailbox_address=?`)
      .get(organizationId, address) as { active: number } | undefined;
    if (existing?.active === 1) {
      db.prepare(`UPDATE organization_mailbox_connections SET connected_at=datetime('now'), disconnected_at=NULL
        WHERE organization_id=? AND mailbox_address=?`).run(organizationId, address);
      return;
    }
    if (existing) {
      db.prepare(`UPDATE organization_mailbox_connections SET active=1, connected_at=datetime('now'), disconnected_at=NULL
        WHERE organization_id=? AND mailbox_address=?`).run(organizationId, address);
    } else {
      db.prepare(`INSERT INTO organization_mailbox_connections (organization_id, mailbox_address, active, connected_at, disconnected_at)
        VALUES (?,?,1,datetime('now'),NULL)`).run(organizationId, address);
    }
  }).immediate();
}

export function disconnectMailbox(db: Database.Database, organizationId: number, mailboxAddress?: string): void {
  assertOrganizationId(organizationId);
  if (mailboxAddress?.trim()) db.prepare(`UPDATE organization_mailbox_connections SET active=0, disconnected_at=COALESCE(disconnected_at, datetime('now')) WHERE organization_id=? AND mailbox_address=?`)
    .run(organizationId, mailboxAddress.trim().toLowerCase());
  else db.prepare(`UPDATE organization_mailbox_connections SET active=0, disconnected_at=COALESCE(disconnected_at, datetime('now')) WHERE organization_id=?`).run(organizationId);
}

/**
 * Reserve one provider-request event before the outbound request. The immediate
 * transaction makes an enforced monthly cap race-safe across overlapping
 * webhook, mailbox and UI work. Failed provider requests still count as an
 * attempted request; no call is made if reservation fails.
 */
export function recordAiUsageCall(db: Database.Database, input: { organizationId: number; purpose: string; model?: string; inputBytes?: number; at?: Date }): void {
  assertOrganizationId(input.organizationId);
  const at = (input.at ?? new Date()).toISOString();
  const inputBytes = Number.isFinite(input.inputBytes) ? Math.max(0, Math.trunc(input.inputBytes!)) : 0;
  db.transaction(() => {
    // AI calls are prepaid-credit-only. Keep usage telemetry, but do not block
    // a prepaid request against the plan's zero included-call allowance.
    db.prepare(`INSERT INTO ai_usage_events (organization_id, purpose, model, input_bytes, created_at)
      VALUES (?,?,?,?,?)`).run(
      input.organizationId,
      input.purpose.slice(0, 40),
      (input.model ?? "").slice(0, 80),
      inputBytes,
      at,
    );
  }).immediate();
}

export function enforcePlanLimits(): boolean {
  return process.env.BILLING_ENFORCEMENT === "enforce";
}
