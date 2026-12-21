/**
 * /db — all queries live here. Nothing else in the codebase writes SQL.
 * v2: case management (ref numbers, email history, status history, audit
 * log, notes, staff/sessions, templates, settings, SLAs, notifications,
 * programme/intake-scoped requirements, search, dashboard stats).
 */
import * as crypto from "crypto";
import type { Database } from "better-sqlite3";
import type {
  ApplicantRow,
  Programme,
  Confidence,
  DeadLetter,
  DecisionLogEntry,
  DerivedFlag,
  DocType,
  DocumentRecord,
  EmailCategory,
  EmailRecord,
  ExtractionMethod,
  ExtractionProvenanceMetadata,
  ExtractionProvenanceSourceKind,
  ExtractedFields,
  Flag,
  LifecycleStage,
  RequirementSetEntry,
  RuleNode,
  StaffUser,
  Organization,
  OrganizationTheme,
  CaseType,
  CaseConfigFrozen,
  DocumentDefinition,
  CaseOutcome,
  AttachmentSet,
  Permission,
  DeliveryAttemptRow,
} from "../types";
import { PERMISSIONS } from "../types";
import type { WorkflowRule } from "../rules/workflow";
import { documentRequirementsForCaseType, documentRequirementsFromAxes, fillSlots } from "../documents/matrix";
import { validateRuleTree } from "../rules/caseType";
import type { VisionCacheStore } from "../extraction/gemini";
import { recordAiUsageCall } from "../billing/usage";
import { isValidCachedVision } from "../extraction/gemini";
import type { VisionExtraction } from "../types";
import { instantIso, retentionDue } from "./retention";
import { seedStarterTemplates } from "./seed";
import { normalizeUsername } from "../util/username";
import { decryptSecret, encryptSecret, isEncryptedSecret, secretsEncryptionAvailable } from "../util/secretbox";
import { canonicalDesktopOrigin, desktopVerifierChallenge, isDesktopChallenge, isDesktopState, isDesktopVerifier } from "../util/desktop-auth";

const nowIso = () => new Date().toISOString();

/** Abandoned in-flight intake claims become retryable after this bounded lease. */
export const PROCESSED_EMAIL_CLAIM_LEASE_SECONDS = 30 * 60;

export type OAuthPurpose = "google_login" | "google_link" | "gmail_connect" | "google_signup";

/**
 * Mailbox credentials are stored as versioned authenticated ciphertext. These
 * two helpers are the only places that translate between storage and the row
 * shape the rest of the app sees, so no route can accidentally persist a
 * plaintext token or read one back.
 */
function sealMailSecret(value: string | null | undefined, current: string): string {
  if (value === undefined || value === null || value.trim() === "") return current;
  return encryptSecret(value.trim());
}

function openMailSecrets<Row extends { client_secret: string; refresh_token: string }>(row: Row): Row {
  return { ...row, client_secret: openSecret(row.client_secret), refresh_token: openSecret(row.refresh_token) };
}

/** `disabled` is a text column ("1" when paused) for historical reasons. */
function isMailConnectionDisabled(row: { disabled: string }): boolean {
  return row.disabled === "1" || row.disabled === "true";
}

/** One organization's own mailbox connection (see `organization_mail_connections`). */
export interface MailConnection {
  organization_id: number;
  address: string;
  client_id: string;
  public_base_url: string;
  refresh_token: string;
  client_secret: string;
  disabled: string;
  generation: number;
  last_sync_at: string | null;
  last_sync_attempt_at: string | null;
  last_sync_success_at: string | null;
  last_sync_error: string;
  last_sync_error_at: string | null;
  backfill_through_days: number;
  connected_at: string | null;
  /** Authoritative lifecycle state: connected, needs_reconnect, or disconnected. */
  lifecycle_state: "connected" | "needs_reconnect" | "disconnected" | "needs_verification";
  granted_scopes: string;
  verified_at: string | null;
  lifecycle_reason: string;
  updated_at: string;
}

export class MailConnectionOwnershipError extends Error {
  constructor(readonly kind: "address" | "refresh_token") {
    super(`This mailbox ${kind === "address" ? "address" : "refresh token"} is already bound to another organization`);
    this.name = "MailConnectionOwnershipError";
  }
}

export interface OAuthTransaction {
  purpose: OAuthPurpose;
  staffId: number | null;
  /** The tenant the flow was started for (null for pre-tenant rows). */
  organizationId: number | null;
  /** Present only for an explicit desktop-shell browser handoff. */
  desktopReturn?: true;
  /** Public S256 challenge bound to the desktop-generated state. */
  desktopChallenge?: string;
  /** Exact canonical backend origin bound at the marked start. */
  desktopOrigin?: string;
}

export type DesktopHandoffPurpose = "signin" | "mailbox";
export interface DesktopHandoffExchange {
  purpose: DesktopHandoffPurpose;
  staff: StaffUser;
  organizationId: number | null;
  session: { token: string; csrf: string; expiresAt: string };
}

/** A tenant's Gmail connection, credentials decrypted, or null when absent. */
export interface GmailConnection {
  organizationId: number;
  address: string;
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  disabledAt: string | null;
  lastSyncAt: string | null;
  lastError: string;
  updatedAt: string;
}

/** Presence/health only — never a decrypted secret. */
export interface GmailConnectionStatus {
  organizationId: number;
  address: string;
  clientIdPresent: boolean;
  clientSecretStored: boolean;
  refreshTokenStored: boolean;
  disabled: boolean;
  complete: boolean;
  lifecycleState: MailConnection["lifecycle_state"];
  lifecycleReason: string;
  verifiedAt: string | null;
  grantedScopes: string;
  lastSyncAt: string | null;
  lastError: string;
  updatedAt: string | null;
}

/** What a recipient address tells us about ownership. Never a guess. */
function timingSafeEqualText(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

/** Read a stored secret that may predate encryption. */
function openSecret(stored: string | null | undefined): string {
  if (!stored) return "";
  return isEncryptedSecret(stored) ? decryptSecret(stored) : stored;
}

export type InboundAttribution =
  | { kind: "matched"; organizationId: number }
  | { kind: "unmatched" }
  | { kind: "conflict"; organizationIds: number[] };

/**
 * The per-organization public ingest key (Phase 18 webhook). It is a
 * credential, so it lives in the secrets store exactly like a Gmail token:
 * never reachable through a settings read, never written into a log line or an
 * audit detail.
 */
export const WEBHOOK_KEY_SECRET = "webhook_ingest_key";

/** Fallback when the setting is absent or unparsable — the same value
 *  `DEFAULT_SETTINGS.webhook_rate_limit_per_minute` seeds (the pattern
 *  `retention_days` follows: a seeded default plus a read-side fallback). */
export const DEFAULT_WEBHOOK_RATE_PER_MINUTE = 30;

/** How long an empty claim (a submission that opened no case) is honoured
 *  before a retry may take the identifier over. */
export const WEBHOOK_CLAIM_TAKEOVER_MS = 15 * 60_000;

/**
 * Defaults for customer-owned settings, applied to each organization
 * individually when it is created (and to pre-existing organizations on boot).
 *
 * These are NOT installation defaults: two organizations may legitimately hold
 * different values for every one of them, and nothing here may be read from
 * another tenant as a fallback.
 */
export const ORGANIZATION_SETTING_DEFAULTS: Record<string, string> = {
  institution_name: "Organization",
  sla_target_hours: "4",
  escalation_hours: "8",
  // v3
  unanswered_target_hours: "4", // unanswered-email panel threshold
  followup_ladder_days: "3,7,10", // Day 3 reminder, Day 7 final, Day 10 → human
  retention_days: "730", // completed cases kept 2 years, then archived+removed
  automation_mode: "draft", // 'draft' holds EVERY automated reply for approval
  intake_hotwords: "", // per-tenant additions; the installation list is separate
};

/** PPR P0-1: the only keys that may live in the secrets store. */
export const SECRET_KEYS: readonly string[] = ["gemini_api_key", "groq_api_key", "cloud_vision_api_key", "gmail_client_secret", "gmail_refresh_token", WEBHOOK_KEY_SECRET];

/**
 * Secrets that belong to the SERVICE rather than to one customer's mailbox —
 * the installation-wide AI provider key. They are stored on the platform-owner
 * tenant (organization 1), and are readable as "unset" during the one window
 * where no tenant exists yet: before first-run setup creates the first one.
 */
export const PLATFORM_SECRET_KEYS: readonly string[] = ["gemini_api_key", "groq_api_key", "cloud_vision_api_key"];
export const GENERIC_STAGE_PRESET: Array<{ id: string; label: string }> = [
  { id: "application_received", label: "Received" },
  { id: "documents_received", label: "Information received" },
  { id: "awaiting_review", label: "In review" },
  { id: "completed", label: "Completed" },
];
export const GENERIC_QUEUE_PRESET: Array<{ id: string; label: string }> = [
  { id: "new", label: "New" },
  { id: "in_progress", label: "In progress" },
  { id: "waiting", label: "Waiting" },
  { id: "done", label: "Done" },
];

/** Query shape for {@link Repo.searchApplicants} — shared with the web layer. */
export interface ApplicantSearchQuery {
  q?: string;
  filter?: "all" | "awaiting_docs" | "human_review" | "complete" | "overdue";
  /** Case-type code filter. (The column was named `programme` before C2.) */
  caseTypeCode?: string;
  intake?: string;
  limit?: number;
  /** Realm scope: 0 = live only, 1 = demo only, undefined = all. */
  demo?: number;
  /** OR-8: case-type visibility scope. null/undefined = unscoped; an empty
   * list matches nothing. */
  caseTypes?: string[] | null;
}

/** Per-staff workload + responsiveness metrics for the Team page. */
export interface StaffStatsRow {
  id: number;
  username: string;
  display_name: string;
  role: string;
  active: number;
  demo: number;
  assignedCases: number;
  emailsReceived: number;
  emailsSent: number;
  avgResponseMinutes: number | null;
  casesCompleted: number;
}

/** Existing audit/session/decision data assembled for the read-only admin console. */
export interface SecurityConsoleSnapshot {
  logins: Array<{ id: number; at: string; username: string; display_name: string; role: string }>;
  activeSessions: Array<{ username: string; display_name: string; role: string; created_at: string; expires_at: string }>;
  pipelineRuns: Array<{ id: number; applicant_id: number; timestamp: string; ref_number: string; case_type_code: string | null; triggering_email_id: string; computed_status: string; reasoning: string; auto_sent: number }>;
  errors: Array<{ id: number; applicant_id: number | null; at: string; actor: string; display_name: string; event: string; detail: string; ref_number: string | null; attempts: number | null; source: "audit" | "dead-letter" }>;
  integritySignals: Array<{ id: number; applicant_id: number; at: string; actor: string; display_name: string; event: string; detail: string; ref_number: string; latest_computed_status: string | null; latest_reasoning: string | null; latest_decision_at: string | null }>;
  /** Public ingest calls, their own source type: never mixed into mail ingestion. */
  webhookDeliveries: Array<{ id: number; at: string; outcome: string; status_code: number; external_id: string; sender_email: string; case_type_code: string; ref_number: string; applicant_id: number | null; detail: string }>;
}

type ScopeTag = string[] & { organizationId?: number; allCaseTypes?: boolean };

export type ApplicantLookupSite =
  | "repo.create"
  | "repo.refreeze.requirements"
  | "repo.refreeze.result"
  | "pipeline.phone-enrichment"
  | "pipeline.requirements-case"
  | "pipeline.requirements"
  | "pipeline.human-review"
  | "pipeline.lifecycle"
  | "pipeline.result";

export class ApplicantNotFoundError extends Error {
  readonly code = "APPLICANT_NOT_FOUND" as const;

  constructor(readonly applicantId: number, readonly lookupSite: ApplicantLookupSite) {
    super(`Case ${applicantId} no longer exists at ${lookupSite}`);
    this.name = "ApplicantNotFoundError";
  }
}

export interface RetentionArchiveRecord {
  archived_at: string;
  retention_days: number;
  applicant: ApplicantRow;
  [section: string]: unknown;
}

export interface RetentionUnlinkedEmail extends EmailRecord {
  id: number;
  organization_id: number;
}

export interface RetentionEmailArchiveRecord {
  archive_type: "unlinked_email";
  archived_at: string;
  retention_days: number;
  email: RetentionUnlinkedEmail;
}

/** A tagged scope meaning "every case type, but only in this organization". */
function isAllCaseTypes(s: string[] | null | undefined): boolean { return Boolean(s && (s as ScopeTag).allCaseTypes); }
/** An explicit empty scope = deliberately no access. */
function isNoAccess(s: string[] | null | undefined): boolean { return Boolean(s && s.length === 0 && !isAllCaseTypes(s)); }

/**
 * An `intent_recorded` row younger than this may still be a LIVE send: the
 * provider call is in flight right now, not crashed. Only a settled
 * `held_ambiguous` outcome (the provider already answered) or an intent row
 * old enough to be a crash remnant may be reconciled by a human — resolving
 * a live row would release the draft claim and let a second dispatch race
 * the first. Mirrors the 10-minute stale-claim window on outbox drafts.
 */
export const DELIVERY_INTENT_RECONCILE_AFTER_SECONDS = 600;
const RECONCILABLE_ATTEMPT_STATE_SQL =
  `(state = 'held_ambiguous' OR (state = 'intent_recorded' AND updated_at <= datetime('now', '-${DELIVERY_INTENT_RECONCILE_AFTER_SECONDS} seconds')))`;

export class Repo {
  constructor(public db: Database) {}

  primaryOrganizationId(): number {
    const id = Number(this.getSetting("primary_organization_id", "1"));
    if (!Number.isSafeInteger(id) || id < 1) throw new Error("Invalid primary organization setting");
    return id;
  }

  // ── Organizations and generic case configuration ───────────────────────

  getOrganization(id: number): Organization | undefined {
    const row = this.db.prepare("SELECT id, name, logo, ref_prefix, theme, from_name, reply_to, locale, timezone, inbound_address FROM organizations WHERE id = ?").get(id) as
      | { id: number; name: string; logo: string | null; ref_prefix: string; theme: string; from_name: string | null; reply_to: string | null; locale: string | null; timezone: string | null; inbound_address: string | null }
      | undefined;
    if (!row) return undefined;
    let theme: OrganizationTheme = { primary: "#3b1d5f", accent: "#9a78c7" };
    try { theme = { ...theme, ...(JSON.parse(row.theme || "{}") as Partial<OrganizationTheme>) }; } catch { /* use safe defaults */ }
    return {
      id: row.id, name: row.name, logo: row.logo, ref_prefix: row.ref_prefix || "ORG", theme,
      from_name: row.from_name, reply_to: row.reply_to, locale: row.locale, timezone: row.timezone,
      inbound_address: row.inbound_address,
    };
  }

  /** Create a tenant with no inherited case content. */
  createOrganization(input: { name: string; logo?: string | null; refPrefix?: string; theme?: Partial<OrganizationTheme> }): Organization {
    const name = input.name.trim();
    if (!name) throw new Error("Organization name is required");
    const theme = {
      primary: input.theme?.primary ?? "#3b1d5f",
      accent: input.theme?.accent ?? "#9a78c7",
    };
    const prefix = (input.refPrefix ?? "ORG").trim().toUpperCase();
    if (!/^[A-Z][A-Z0-9]{0,7}$/.test(prefix)) throw new Error("Reference prefix must be 1–8 characters and start with a letter");
    const result = this.db.prepare("INSERT INTO organizations (name, logo, ref_prefix, theme) VALUES (?,?,?,?)")
      .run(name, input.logo ?? null, prefix, JSON.stringify(theme));
    const created = this.getOrganization(Number(result.lastInsertRowid))!;
    // Billing remains opt-in during rollout, but every tenant gets an explicit
    // non-entitled starting record for operations tracking and future gating.
    this.db.prepare("INSERT OR IGNORE INTO billing_subscriptions (organization_id, status) VALUES (?, 'card_required')").run(created.id);
    // One permanent ingest key per organization, issued when the organization
    // exists — an administrator never chooses it, because an org-settable slug
    // is a brute-force target and a guessable URL is a leaked URL.
    this.ensureWebhookIngestKey(created.id);
    // The name signed on outgoing mail is its own CUSTOMER-OWNED setting (a
    // workspace can be "Riverdale College" in the console and "Customer
    // Operations" on letters). It belongs to the organization that just came
    // into existence: no other tenant's name is read, and no other tenant's
    // outgoing mail is renamed.
    this.setOrganizationSetting(created.id, "institution_name", name);
    for (const [key, value] of Object.entries(ORGANIZATION_SETTING_DEFAULTS)) {
      if (!this.hasOrganizationSetting(created.id, key)) this.setOrganizationSetting(created.id, key, value);
    }
    return created;
  }

  /**
   * WHICH tenant does an inbound message belong to? Resolved from the address
   * it was delivered to (Delivered-To/To, any of several recipients), matched
   * against each organization's own inbound address.
   *
   * `matched: false` means the address named no tenant and this is a fallback:
   * the only organization when there is exactly one, otherwise the head office.
   * Callers surface that — silently filing another tenant's mail under
   * organization 1 is how cases end up in the wrong workspace.
   */
  organizationForInboundAddress(recipients: string | Array<string | null | undefined> | null | undefined): InboundAttribution {
    const addresses = ([] as Array<string | null | undefined>).concat(recipients ?? [])
      .flatMap((raw) => String(raw ?? "").split(/[,;\s]+/))
      .map((part) => part.replace(/^<|>$/g, "").trim().toLowerCase())
      .filter((part) => part.includes("@"));
    const rows = this.db.prepare("SELECT id, inbound_address FROM organizations").all() as Array<{ id: number; inbound_address: string | null }>;
    const matches = new Set<number>();
    for (const address of addresses) {
      for (const row of rows) {
        if ((row.inbound_address ?? "").toLowerCase() === address) matches.add(row.id);
      }
    }
    if (matches.size === 0) return { kind: "unmatched" };
    if (matches.size === 1) return { kind: "matched", organizationId: [...matches][0] };
    // Two institutions' addresses on one message: this is a conflict, not a
    // tie to be broken by row order. The mail is held for an operator.
    return { kind: "conflict", organizationIds: [...matches].sort((a, b) => a - b) };
  }

  /** The single organization in this installation, or null when there are zero
   *  or several. Used ONLY to resolve mail that names no tenant at all — a
   *  multi-tenant installation never gets an implicit destination. */
  onlyOrganizationId(): number | null {
    const rows = this.db.prepare("SELECT id FROM organizations ORDER BY id LIMIT 2").all() as Array<{ id: number }>;
    return rows.length === 1 ? rows[0].id : null;
  }

  isOrganizationSuspended(organizationId: number): boolean {
    return this.organizationSuspension(organizationId).suspendedAt !== null;
  }

  listOrganizations(): Organization[] {
    return (this.db.prepare("SELECT id FROM organizations ORDER BY id").all() as Array<{ id: number }>)
      .map((r) => this.getOrganization(r.id)!).filter(Boolean);
  }

  // ── Platform administration (installation owner) ────────────────────────
  //
  // A platform administrator runs the installation: provisions institutions,
  // suspends them, and reads integration/usage health. This is deliberately
  // NOT the same thing as an institution's own admin — tenant admins never
  // receive these methods' capabilities, and no platform action is reachable
  // from a tenant route.

  /** Is this staff account an installation operator? */
  isPlatformAdmin(staffId: number): boolean {
    const row = this.db.prepare("SELECT is_platform_admin FROM staff_users WHERE id = ?").get(staffId) as { is_platform_admin: number } | undefined;
    return row?.is_platform_admin === 1;
  }

  setPlatformAdmin(staffId: number, enabled: boolean): void {
    this.db.prepare("UPDATE staff_users SET is_platform_admin = ? WHERE id = ?").run(enabled ? 1 : 0, staffId);
  }

  platformAdminCount(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM staff_users WHERE is_platform_admin = 1 AND active = 1").get() as { n: number };
    return row.n;
  }

  /** Promote a username named by the operator at boot, when no operator exists. */
  bootstrapPlatformAdmin(username: string): boolean {
    const staff = this.getStaffByUsername(username);
    if (!staff) return false;
    this.setPlatformAdmin(staff.id, true);
    return true;
  }

  /** Active administrators in one institution — used to refuse the last-admin removal. */
  activeAdminCount(organizationId: number): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM staff_users WHERE COALESCE(organization_id, 1) = ? AND role = 'admin' AND active = 1")
      .get(organizationId) as { n: number };
    return row.n;
  }

  setStaffRole(id: number, role: "admin" | "user"): void {
    this.db.prepare("UPDATE staff_users SET role = ? WHERE id = ?").run(role, id);
  }

  /** Suspension state of one institution (NULL fields = active). */
  organizationSuspension(organizationId: number): { suspendedAt: string | null; reason: string | null } {
    const row = this.db
      .prepare("SELECT suspended_at, suspended_reason FROM organizations WHERE id = ?")
      .get(organizationId) as { suspended_at: string | null; suspended_reason: string | null } | undefined;
    return { suspendedAt: row?.suspended_at ?? null, reason: row?.suspended_reason ?? null };
  }

  setOrganizationSuspended(organizationId: number, reason: string | null): void {
    if (reason === null) {
      this.db.prepare("UPDATE organizations SET suspended_at = NULL, suspended_reason = NULL WHERE id = ?").run(organizationId);
      return;
    }
    this.db
      .prepare("UPDATE organizations SET suspended_at = datetime('now'), suspended_reason = ? WHERE id = ?")
      .run(reason.slice(0, 300), organizationId);
  }

  /**
   * One row per institution for the platform console: identity, age, staff,
   * case volume, last observed activity, integration readiness and billing
   * state. Counts only — no applicant content leaves a tenant's scope here.
   */
  listPlatformOrganizations(): Array<{
    id: number; name: string; refPrefix: string; createdAt: string;
    suspendedAt: string | null; suspendedReason: string | null;
    activeStaff: number; staffTotal: number; cases: number;
    lastEmailAt: string | null; lastCaseAt: string | null;
    inboundAddress: string;
    billingStatus: string; trialEndsAt: string | null; periodEnd: string | null;
    billingEmail: string; lastPaymentStatus: string | null; lastFailureCode: string | null;
    planDiscountPercent: number | null;
    agreedAmountMinor: number | null; agreedCurrency: string | null;
    processedThisMonth: number;
  }> {
    const rows = this.db.prepare(`
      SELECT o.id AS id, o.name AS name, o.ref_prefix AS refPrefix, o.created_at AS createdAt,
             o.suspended_at AS suspendedAt, o.suspended_reason AS suspendedReason,
             o.inbound_address AS inboundAddress,
             (SELECT COUNT(*) FROM staff_users s WHERE COALESCE(s.organization_id, 1) = o.id AND s.active = 1) AS activeStaff,
             (SELECT COUNT(*) FROM staff_users s WHERE COALESCE(s.organization_id, 1) = o.id) AS staffTotal,
             (SELECT COUNT(*) FROM applicants a WHERE a.organization_id = o.id) AS cases,
             (SELECT MAX(e.at) FROM emails e WHERE e.organization_id = o.id) AS lastEmailAt,
             (SELECT MAX(a.updated_at) FROM applicants a WHERE a.organization_id = o.id) AS lastCaseAt,
             COALESCE(b.status, 'card_required') AS billingStatus,
             b.trial_ends_at AS trialEndsAt, b.current_period_end AS periodEnd,
             COALESCE(b.billing_email, '') AS billingEmail,
             b.last_payment_status AS lastPaymentStatus, b.last_failure_code AS lastFailureCode,
             o.plan_discount_percent AS planDiscountPercent,
             b.monthly_amount_minor AS agreedAmountMinor, b.monthly_currency AS agreedCurrency,
             (SELECT COUNT(*) FROM processed_emails p WHERE p.organization_id = o.id
               AND datetime(p.processed_at) >= datetime('now', 'start of month')) AS processedThisMonth
      FROM organizations o
      LEFT JOIN billing_subscriptions b ON b.organization_id = o.id
      ORDER BY o.id
    `).all() as Array<{
      id: number; name: string; refPrefix: string; createdAt: string;
      suspendedAt: string | null; suspendedReason: string | null; inboundAddress: string | null;
      activeStaff: number; staffTotal: number; cases: number;
      lastEmailAt: string | null; lastCaseAt: string | null;
      billingStatus: string; trialEndsAt: string | null; periodEnd: string | null;
      billingEmail: string; lastPaymentStatus: string | null; lastFailureCode: string | null;
      planDiscountPercent: number | null;
      agreedAmountMinor: number | null; agreedCurrency: string | null;
      processedThisMonth: number;
    }>;
    return rows.map((row) => ({ ...row, inboundAddress: row.inboundAddress ?? "" }));
  }

  // ── Per-organization Gmail connections ──────────────────────────────────
  //
  // The mailbox belongs to the institution. There is one row per organization
  // (`organization_mail_connections`) and there is deliberately no
  // installation-wide fallback: an organization with no connection simply has
  // no mailbox. These accessors are the presentation-layer view of that row —
  // status without secrets, credentials with them — and the storage itself is
  // owned by getMailConnection/saveMailConnection below. Credentials are
  // written as versioned authenticated ciphertext (src/util/secretbox.ts).

  gmailConnectionStatus(organizationId: number): GmailConnectionStatus | null {
    const row = this.getMailConnection(organizationId);
    if (!row) return null;
    const clientSecretStored = Boolean(row.client_secret);
    const refreshTokenStored = Boolean(row.refresh_token);
    const disabled = isMailConnectionDisabled(row);
    return {
      organizationId: row.organization_id,
      address: row.address,
      clientIdPresent: Boolean(row.client_id),
      clientSecretStored,
      refreshTokenStored,
      disabled,
      complete: Boolean(row.lifecycle_state === "connected" && row.address && row.client_id && clientSecretStored && refreshTokenStored),
      lifecycleState: row.lifecycle_state,
      lifecycleReason: row.lifecycle_reason,
      verifiedAt: row.verified_at,
      grantedScopes: row.granted_scopes,
      lastSyncAt: row.last_sync_at,
      lastError: row.last_sync_error ?? "",
      updatedAt: row.updated_at ?? null,
    };
  }

  /** Credentials decrypted for one org. Throws SecretBoxError when the key is
   *  missing/rotated or a value was tampered with — callers surface it as that
   *  tenant's connection error, never as another tenant's. */
  getGmailConnection(organizationId: number): GmailConnection | null {
    const row = this.getMailConnection(organizationId);
    if (!row) return null;
    return {
      organizationId: row.organization_id,
      address: row.address,
      clientId: row.client_id,
      clientSecret: row.client_secret,
      refreshToken: row.refresh_token,
      disabledAt: isMailConnectionDisabled(row) ? row.updated_at ?? nowIso() : null,
      lastSyncAt: row.last_sync_at,
      lastError: row.last_sync_error ?? "",
      updatedAt: row.updated_at,
    };
  }

  /** Every org with a connection row (complete or not), for the sync loop. */
  listGmailConnections(): GmailConnection[] {
    return this.listMailConnections()
      .map((row) => this.getGmailConnection(row.organization_id))
      .filter((row): row is GmailConnection => row !== null);
  }

  /**
   * Save this tenant's mailbox credentials. Empty optional secret fields keep
   * the stored value (the UI is write-only). Any provided secret is encrypted
   * or the write is refused.
   */
  saveGmailConnection(organizationId: number, input: {
    address: string;
    clientId: string;
    clientSecret?: string;
    refreshToken?: string;
  }): void {
    const address = input.address.trim();
    if (!address || !address.includes("@")) throw new Error("A mailbox address is required");
    this.saveMailConnection(organizationId, {
      address,
      clientId: (input.clientId ?? "").trim(),
      clientSecret: input.clientSecret?.trim() ? input.clientSecret.trim() : undefined,
      refreshToken: input.refreshToken?.trim() ? input.refreshToken.trim() : undefined,
    });
    // A connection is only meaningful with an inbound address for this tenant,
    // so mail can be routed unambiguously.
    const org = this.getOrganization(organizationId);
    if (org && !org.inbound_address) this.setOrganizationInboundAddress(organizationId, address);
  }

  /**
   * Disconnect a tenant's mailbox. The credentials are destroyed (the row
   * itself is kept so the address and sync history survive and reconnecting is
   * a deliberate act, not an accidental resurrection of a stale token).
   */
  clearGmailConnection(organizationId: number): void {
    this.disconnectMailConnection(organizationId);
  }

  setGmailConnectionDisabled(organizationId: number, disabled: boolean): void {
    this.setMailConnectionDisabled(organizationId, disabled);
  }

  recordGmailSync(organizationId: number, at: string): void {
    const row = this.getMailConnection(organizationId);
    if (!row) throw new Error(`recordGmailSync: organization ${organizationId} has no mailbox connection`);
    this.recordMailSync(organizationId, row.generation, { at, clearError: true });
  }

  recordGmailError(organizationId: number, message: string): void {
    const row = this.getMailConnection(organizationId);
    if (!row) return;
    this.recordMailSync(organizationId, row.generation, { at: nowIso(), error: message });
  }

  // ── Intake holds (attribution the product refuses to guess) ─────────────
  //
  // Mail whose owner cannot be established is not filed anywhere and is not
  // visible to any customer. An operator releases it to a chosen tenant (the
  // next sync for that tenant processes it) or discards it.

  holdIntake(input: {
    provider?: string;
    messageId: string;
    connectionOrganizationId?: number | null;
    deliveredTo?: string;
    envelopeFrom?: string;
    subject?: string;
    reason: string;
    detail?: string;
  }): number {
    const result = this.db.prepare(
      `INSERT OR IGNORE INTO intake_holds
         (provider, message_id, connection_organization_id, delivered_to, envelope_from, subject, reason, detail)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      input.provider ?? "gmail",
      input.messageId,
      input.connectionOrganizationId ?? null,
      (input.deliveredTo ?? "").slice(0, 320),
      (input.envelopeFrom ?? "").slice(0, 320),
      (input.subject ?? "").slice(0, 400),
      input.reason,
      (input.detail ?? "").slice(0, 500),
    );
    return Number(result.lastInsertRowid);
  }

  listIntakeHolds(limit = 100): Array<{
    id: number; provider: string; messageId: string; connectionOrganizationId: number | null;
    deliveredTo: string; envelopeFrom: string; subject: string; reason: string; detail: string;
    heldAt: string; releasedAt: string | null; releasedBy: string | null;
    releasedOrganizationId: number | null; completedAt: string | null; discardedAt: string | null;
  }> {
    return (this.db.prepare(
      `SELECT id, provider, message_id AS messageId, connection_organization_id AS connectionOrganizationId,
              delivered_to AS deliveredTo, envelope_from AS envelopeFrom, subject, reason, detail,
              held_at AS heldAt, released_at AS releasedAt, released_by AS releasedBy,
              released_organization_id AS releasedOrganizationId, completed_at AS completedAt,
              discarded_at AS discardedAt
       FROM intake_holds ORDER BY id DESC LIMIT ?`
    ).all(limit)) as never;
  }

  countOpenIntakeHolds(): number {
    const row = this.db.prepare(
      "SELECT COUNT(*) AS n FROM intake_holds WHERE completed_at IS NULL AND discarded_at IS NULL"
    ).get() as { n: number };
    return row.n;
  }

  releaseIntakeHold(id: number, organizationId: number, actor: string): boolean {
    if (!this.getOrganization(organizationId)) return false;
    const result = this.db.prepare(
      `UPDATE intake_holds
         SET released_at = datetime('now'), released_by = ?, released_organization_id = ?
       WHERE id = ? AND completed_at IS NULL AND discarded_at IS NULL AND released_at IS NULL`
    ).run(actor.slice(0, 80), organizationId, id);
    return Number(result.changes) === 1;
  }

  discardIntakeHold(id: number, actor: string): boolean {
    const result = this.db.prepare(
      `UPDATE intake_holds SET discarded_at = datetime('now'), released_by = ?
       WHERE id = ? AND completed_at IS NULL AND discarded_at IS NULL`
    ).run(actor.slice(0, 80), id);
    return Number(result.changes) === 1;
  }

  /** Holds an operator has released to this tenant and that still need to be
   *  fetched and processed. */
  listReleasedHoldsForOrganization(organizationId: number, limit = 20): Array<{ id: number; messageId: string; provider: string }> {
    return this.db.prepare(
      `SELECT id, message_id AS messageId, provider FROM intake_holds
       WHERE released_organization_id = ? AND released_at IS NOT NULL
         AND completed_at IS NULL AND discarded_at IS NULL
       ORDER BY id LIMIT ?`
    ).all(organizationId, limit) as Array<{ id: number; messageId: string; provider: string }>;
  }

  completeIntakeHold(id: number, detail: string): void {
    this.db.prepare(
      "UPDATE intake_holds SET completed_at = datetime('now'), detail = ? WHERE id = ?"
    ).run(detail.slice(0, 500), id);
  }

  setOrganizationInboundAddress(organizationId: number, address: string): void {
    this.db.prepare("UPDATE organizations SET inbound_address = ? WHERE id = ?").run(address.trim().toLowerCase(), organizationId);
  }

  organizationRefPrefix(organizationId = 1): string {
    return this.getOrganization(organizationId)?.ref_prefix || "ORG";
  }

  updateOrganization(id: number, patch: { name?: string; logo?: string | Buffer | null; refPrefix?: string; theme?: Partial<OrganizationTheme>; fromName?: string | null; replyTo?: string | null; locale?: string | null; timezone?: string | null; inboundAddress?: string | null }): void {
    const current = this.getOrganization(id);
    if (!current) return;
    const theme = { ...current.theme, ...(patch.theme ?? {}) };
    const logo = patch.logo === undefined ? current.logo : Buffer.isBuffer(patch.logo) ? `data:application/octet-stream;base64,${patch.logo.toString("base64")}` : patch.logo;
    const name = patch.name?.trim() || current.name;
    const refPrefix = patch.refPrefix === undefined ? current.ref_prefix : patch.refPrefix.trim().toUpperCase();
    if (!/^[A-Z]{1,8}$/.test(refPrefix)) throw new Error("Reference prefix must be 1–8 letters");
    const text = (v: string | null | undefined, prev: string | null | undefined): string | null =>
      v === undefined ? (prev ?? null) : v === null || v.trim() === "" ? null : v.trim().replace(/[\r\n]+/g, " ");
    const inbound = text(patch.inboundAddress, current.inbound_address)?.toLowerCase() ?? null;
    if (inbound && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(inbound)) throw new Error("Inbound address must be a valid email address");
    this.db.prepare("UPDATE organizations SET name = ?, logo = ?, ref_prefix = ?, theme = ?, from_name = ?, reply_to = ?, locale = ?, timezone = ?, inbound_address = ? WHERE id = ?")
      .run(name, logo, refPrefix, JSON.stringify(theme),
        text(patch.fromName, current.from_name), text(patch.replyTo, current.reply_to),
        text(patch.locale, current.locale), text(patch.timezone, current.timezone), inbound, id);
    if (id === 1 && patch.name !== undefined) {
      this.db.prepare("INSERT INTO settings (key, value) VALUES ('institution_name', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(name);
    }
  }

  createCaseType(organizationId: number, input: { code: string; name: string; category?: string; config?: Record<string, unknown>; defaultReplyAction?: string; evidenceGate?: boolean }): CaseType {
    if (!this.getOrganization(organizationId)) throw new Error("Unknown organization");
    const code = input.code.trim().toUpperCase();
    const name = input.name.trim();
    if (!/^[A-Z][A-Z0-9_:-]{0,63}$/.test(code) || !name || name.length > 200) throw new Error("A valid case-type code and name are required");
    if (input.config?.rules !== undefined) validateRuleTree(input.config.rules);
    this.db.prepare("INSERT INTO case_types (organization_id, code, name, category, config, default_reply_action, evidence_gate, stages, queues) VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(organization_id,code) DO NOTHING")
      .run(organizationId, code, name, input.category?.trim() || "general", JSON.stringify(input.config ?? {}), input.defaultReplyAction ?? "draft", input.evidenceGate === false ? 0 : 1, JSON.stringify(GENERIC_STAGE_PRESET), JSON.stringify(GENERIC_QUEUE_PRESET));
    return this.getCaseType(code, organizationId)!;
  }

  /**
   * Rename, re-code or re-categorise an existing case type.
   *
   * A code is the stable identifier staff and inbound aliases refer to, so it
   * is normalised exactly like `createCaseType` does and is refused when it
   * would collide with a sibling type. Retired rows are skipped by the
   * collision check so a code can be re-used only once the old type is gone
   * from the active list.
   */
  updateCaseTypeIdentity(id: number, patch: { name?: string; code?: string; category?: string }): void {
    const current = this.db.prepare("SELECT id, organization_id, code, name, category FROM case_types WHERE id = ?").get(id) as
      { id: number; organization_id: number; code: string; name: string; category: string } | undefined;
    if (!current) throw new Error("Unknown case type");
    const code = patch.code === undefined ? current.code : patch.code.trim().toUpperCase();
    const name = patch.name === undefined ? current.name : patch.name.trim();
    const category = patch.category === undefined ? current.category : patch.category.trim() || "general";
    if (!/^[A-Z][A-Z0-9_:-]{0,63}$/.test(code)) throw new Error("Case type code must start with a letter and use letters, digits, _ - or : only");
    if (!name || name.length > 200) throw new Error("A case type name is required (200 characters or fewer)");
    if (code !== current.code) {
      const clash = this.db.prepare("SELECT id FROM case_types WHERE organization_id = ? AND code = ? AND active = 1 AND id <> ?").get(current.organization_id, code, id);
      if (clash) throw new Error(`This organization already has a case type called ${code}`);
    }
    this.db.prepare("UPDATE case_types SET code = ?, name = ?, category = ? WHERE id = ?").run(code, name, category, id);
    this.bumpCaseTypeConfigVersion(id);
  }

  /**
   * Retire a case type: it disappears from every picker and stops being
   * offered as a route, while existing cases keep the history they froze.
   * Retiring is deliberately a soft delete — a case type is referenced by
   * cases, aliases and workflow rules, and a hard delete would orphan them.
   */
  retireCaseType(id: number): void {
    const current = this.db.prepare("SELECT id FROM case_types WHERE id = ?").get(id) as { id: number } | undefined;
    if (!current) throw new Error("Unknown case type");
    this.db.prepare("UPDATE case_types SET active = 0 WHERE id = ?").run(id);
    // A retired type must not keep routing inbound mail.
    this.db.prepare("UPDATE case_type_aliases SET active = 0 WHERE case_type_id = ?").run(id);
    this.db.prepare("UPDATE workflow_rules SET enabled = 0 WHERE case_type_id = ?").run(id);
  }

  /** Bring a retired case type back, re-using its code if still free. */
  reactivateCaseType(id: number): void {
    const row = this.db.prepare("SELECT organization_id, code FROM case_types WHERE id = ?").get(id) as { organization_id: number; code: string } | undefined;
    if (!row) throw new Error("Unknown case type");
    const clash = this.db.prepare("SELECT id FROM case_types WHERE organization_id = ? AND code = ? AND active = 1 AND id <> ?").get(row.organization_id, row.code, id);
    if (clash) throw new Error(`This organization already has an active case type called ${row.code}`);
    this.db.prepare("UPDATE case_types SET active = 1 WHERE id = ?").run(id);
  }

  getCaseType(code: string, organizationId = 1): CaseType | undefined {
    const row = this.db.prepare("SELECT id, organization_id, code, name, category, config, active, terminology, stages, queues, config_version, default_reply_action, evidence_gate FROM case_types WHERE organization_id = ? AND code = ? COLLATE NOCASE")
      .get(organizationId, code.trim()) as (Omit<CaseType, "config" | "terminology" | "stages" | "queues"> & { config: string; terminology: string; stages: string; queues: string }) | undefined;
    return row ? this.rowToCaseType(row) : undefined;
  }

  private rowToCaseType(row: Omit<CaseType, "config" | "terminology" | "stages" | "queues"> & { config: string; terminology: string; stages: string; queues: string }): CaseType {
    let config: Record<string, unknown> = {};
    try { config = JSON.parse(row.config || "{}"); } catch { /* safe empty config */ }
    let terminology: Record<string, string> = {};
    try { terminology = JSON.parse(row.terminology || "{}"); } catch { /* safe empty */ }
    let stages: Array<{ id: string; label: string }> = [];
    try { stages = JSON.parse(row.stages || "[]"); } catch { /* safe empty */ }
    let queues: Array<{ id: string; label: string }> = [];
    try { queues = JSON.parse(row.queues || "[]"); } catch { /* safe empty */ }
    return { ...row, config, terminology, stages, queues };
  }

  listCaseTypes(organizationId = 1): CaseType[] {
    const rows = this.db.prepare("SELECT code FROM case_types WHERE organization_id = ? AND active = 1 ORDER BY code").all(organizationId) as Array<{ code: string }>;
    return rows.map((r) => this.getCaseType(r.code, organizationId)!).filter(Boolean);
  }

  /** Look a workflow profile up by its row id (any organization). */
  caseTypeById(id: number): CaseType | undefined {
    const row = this.db.prepare("SELECT organization_id, code FROM case_types WHERE id = ?").get(id) as { organization_id: number; code: string } | undefined;
    return row ? this.getCaseType(row.code, row.organization_id) : undefined;
  }

  /** Case types this organization has retired — still referenced by history. */
  listRetiredCaseTypes(organizationId = 1): CaseType[] {
    const rows = this.db.prepare("SELECT code FROM case_types WHERE organization_id = ? AND active = 0 ORDER BY code").all(organizationId) as Array<{ code: string }>;
    return rows.map((r) => this.getCaseType(r.code, organizationId)!).filter(Boolean);
  }

  listCases(organizationId?: number): ApplicantRow[] {
    // `0` is retained as the legacy live-realm selector used by the old
    // dashboard; organization ids are positive and use the canonical path.
    if (organizationId === 0) return this.allApplicants(0);
    const sql = organizationId === undefined
      ? "SELECT a.* FROM applicants a ORDER BY a.id"
      : "SELECT a.* FROM applicants a WHERE COALESCE(a.organization_id, 1) = ? ORDER BY a.id";
    return (organizationId === undefined ? this.db.prepare(sql).all() : this.db.prepare(sql).all(organizationId)) as ApplicantRow[];
  }

  getCase(id: number): ApplicantRow | undefined { return this.getApplicant(id); }

  listCasesForStaff(staff: { id: number; role: string; organization_id?: number | null }): ApplicantRow[] {
    return this.listCases(staff.organization_id ?? 1).filter((a) => this.caseTypeVisibleTo(staff, a) && this.applicantVisibleTo(staff, a));
  }

  caseTypeForCase(id: number): CaseType | undefined {
    const row = this.db.prepare("SELECT case_type_id FROM applicants WHERE id = ?").get(id) as { case_type_id?: number | null } | undefined;
    return row?.case_type_id ? this.getCaseTypeById(row.case_type_id) : undefined;
  }

  private getCaseTypeById(id: number): CaseType | undefined {
    const row = this.db.prepare("SELECT organization_id, code FROM case_types WHERE id = ?").get(id) as { organization_id: number; code: string } | undefined;
    return row ? this.getCaseType(row.code, row.organization_id) : undefined;
  }

  listDocumentDefinitions(caseTypeId: number): DocumentDefinition[] {
    type Row = Omit<DocumentDefinition, "required" | "blocking" | "axis_values"> & { required: number; blocking: number; axis_values: string | null };
    return (this.db.prepare("SELECT id, case_type_id, key, label, required, blocking, position, axis, axis_values FROM document_definitions WHERE case_type_id = ? ORDER BY position, id").all(caseTypeId) as Row[])
      .map((d) => {
        let values: string[] | null = null;
        if (d.axis_values) { try { const parsed: unknown = JSON.parse(d.axis_values); if (Array.isArray(parsed)) values = parsed.map(String); } catch { values = null; } }
        return { ...d, required: !!d.required, blocking: !!d.blocking, axis_values: values };
      });
  }

  upsertDocumentDefinition(caseTypeId: number, input: {
    key: string; label: string; required?: boolean; blocking?: boolean; position?: number;
    /** Axis this slot depends on; the slot applies only for `values` of it. */
    axis?: string | null; values?: string[] | null;
  }): void {
    const key = input.key.trim().toLowerCase().replace(/[^a-z0-9_:-]+/g, "_");
    if (!key || !input.label.trim()) throw new Error("Document key and label are required");
    const axis = input.axis?.trim() ? input.axis.trim() : null;
    const values = axis ? [...new Set((input.values ?? []).map((v) => String(v).trim()).filter(Boolean))] : [];
    if (axis && !values.length) throw new Error(`Pick at least one value of “${axis}”, or clear the axis so the slot always applies`);
    this.db.prepare(
      "INSERT INTO document_definitions (case_type_id, key, label, required, blocking, position, axis, axis_values) VALUES (?,?,?,?,?,?,?,?) " +
      "ON CONFLICT(case_type_id,key) DO UPDATE SET label=excluded.label, required=excluded.required, blocking=excluded.blocking, position=excluded.position, axis=excluded.axis, axis_values=excluded.axis_values"
    ).run(caseTypeId, key, input.label.trim(), input.required === false ? 0 : 1, input.blocking === false ? 0 : 1, input.position ?? 0,
      axis, axis ? JSON.stringify(values) : null);
    this.bumpCaseTypeConfigVersion(caseTypeId);
  }

  /**
   * The checklist a case is measured against, honouring organization-defined
   * axes: a slot that names an axis applies only when this case's selection for
   * that axis is one of the slot's values. A slot with no axis, or a case with
   * no selection, always applies — so an organization that never configures an
   * axis sees exactly the checklist it configured, unchanged.
   */
  documentRequirementsForCase(caseTypeId: number, selections?: Record<string, string> | null): Array<{ key: string; label: string; required: boolean; blocking: boolean }> {
    const definitions = this.listDocumentDefinitions(caseTypeId);
    if (!definitions.some((d) => d.axis)) return documentRequirementsForCaseType({ caseType: { id: caseTypeId, code: "generic" }, definitions }).map((d) => ({ key: d.key, label: d.label, required: d.required, blocking: d.blocking }));
    const owner = this.db.prepare("SELECT organization_id FROM case_types WHERE id = ?").get(caseTypeId) as { organization_id: number } | undefined;
    const axes = this.listOrganizationDocumentAxes(owner?.organization_id ?? 0);
    const resolved = documentRequirementsFromAxes({ axes, selections: selections ?? {}, definitions });
    return resolved.map((d) => ({ key: d.key, label: d.label, required: d.required, blocking: d.blocking }));
  }

  /** Axis values this case is assessed against (empty when none were set). */
  axisSelections(a: { axis_selections?: string | null }): Record<string, string> {
    if (!a.axis_selections) return {};
    try {
      const parsed: unknown = JSON.parse(a.axis_selections);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) if (typeof v === "string" && v.trim()) out[k] = v.trim();
      return out;
    } catch { return {}; }
  }

  setAxisSelections(applicantId: number, selections: Record<string, string>): void {
    this.db.prepare("UPDATE applicants SET axis_selections = ?, updated_at = datetime('now') WHERE id = ?")
      .run(Object.keys(selections).length ? JSON.stringify(selections) : null, applicantId);
  }

  deleteDocumentDefinition(caseTypeId: number, key: string): void {
    this.db.prepare("DELETE FROM document_definitions WHERE case_type_id = ? AND key = ?").run(caseTypeId, key.trim().toLowerCase());
    this.bumpCaseTypeConfigVersion(caseTypeId);
  }

  updateCaseTypeRules(caseTypeId: number, nodes: RuleNode[]): void {
    validateRuleTree(nodes);
    const row = this.db.prepare("SELECT config FROM case_types WHERE id = ?").get(caseTypeId) as { config?: string } | undefined;
    let config: Record<string, unknown> = {};
    try { config = JSON.parse(row?.config || "{}"); } catch { /* replace corrupt config safely */ }
    config.rules = nodes;
    this.db.prepare("UPDATE case_types SET config = ? WHERE id = ?").run(JSON.stringify(config), caseTypeId);
    this.bumpCaseTypeConfigVersion(caseTypeId);
  }

  caseTypeRules(caseType: CaseType): RuleNode[] {
    const raw = caseType.config?.rules;
    return Array.isArray(raw) ? raw as RuleNode[] : [];
  }

  // ── PPR P0-3: configuration versioning + per-case freeze ─────────────────
  /** Publishing rules/documents for a profile bumps its configuration version. */
  bumpCaseTypeConfigVersion(caseTypeId: number): number {
    this.db.prepare("UPDATE case_types SET config_version = config_version + 1 WHERE id = ?").run(caseTypeId);
    return this.caseTypeConfigVersion(caseTypeId);
  }

  caseTypeConfigVersion(caseTypeId: number): number {
    const row = this.db.prepare("SELECT config_version FROM case_types WHERE id = ?").get(caseTypeId) as { config_version?: number } | undefined;
    return row?.config_version ?? 1;
  }

  /**
   * Freeze the exact profile configuration a case is opened under. Existing
   * snapshots are immutable — later edits never rewrite them (audit F6).
   */
  freezeCaseConfig(a: ApplicantRow): void {
    if (a.case_config_frozen) return;
    const caseType = this.caseTypeForCase(a.id);
    const frozen: CaseConfigFrozen = {
      config_version: caseType?.config_version ?? 1,
      rules: caseType ? this.caseTypeRules(caseType) : null,
      documents: caseType ? this.documentRequirementsForCase(caseType.id, this.axisSelections(a)) : null,
      frozen_at: nowIso(),
    };
    this.db.prepare("UPDATE applicants SET case_config_frozen = ?, config_version_frozen = ?, config_version_frozen_at = ? WHERE id = ?")
      .run(JSON.stringify(frozen), frozen.config_version, frozen.frozen_at, a.id);
  }

  /** The frozen configuration snapshot of a case (null for legacy rows). */
  caseConfigFrozen(a: ApplicantRow): CaseConfigFrozen | null {
    if (!a.case_config_frozen) return null;
    try {
      const parsed: unknown = JSON.parse(a.case_config_frozen);
      if (!parsed || typeof parsed !== "object") throw new Error("not an object");
      return parsed as CaseConfigFrozen;
    } catch {
      throw new Error("Frozen case configuration is corrupt — repair the case explicitly before processing");
    }
  }

  /** Explicit, human-approved upgrade of a case to the profile's CURRENT
   * configuration version. Never happens implicitly (PPR P0-3). */
  reFreezeCaseConfig(a: ApplicantRow): CaseConfigFrozen {
    this.db.transaction(() => {
      this.db.prepare("UPDATE applicants SET case_config_frozen = NULL, requirements_snapshot = NULL WHERE id = ?").run(a.id);
      this.freezeCaseConfig({ ...a, case_config_frozen: null } as ApplicantRow);
      this.freezeRequirementsSnapshot(this.requireApplicant(a.id, "repo.refreeze.requirements"));
    })();
    const refreshed = this.requireApplicant(a.id, "repo.refreeze.result");
    const frozen = this.caseConfigFrozen(refreshed);
    if (!frozen) throw new Error(`Case ${a.id} has no configuration snapshot after re-freeze`);
    return frozen;
  }

  // ── PPR P0-4: workflow rules (intake + response behaviour as data) ───────

  listWorkflowRules(organizationId = 1, opts: { caseTypeId?: number | null; kind?: "intake" | "response" } = {}): WorkflowRule[] {
    let sql = "SELECT * FROM workflow_rules WHERE organization_id = ?";
    const params: unknown[] = [organizationId];
    if (opts.caseTypeId !== undefined) {
      if (opts.caseTypeId === null) {
        sql += " AND case_type_id IS NULL";
      } else {
        sql += " AND (case_type_id = ? OR case_type_id IS NULL)";
        params.push(opts.caseTypeId);
      }
    }
    if (opts.kind) {
      sql += " AND kind = ?";
      params.push(opts.kind);
    }
    sql += " ORDER BY position, id";
    const rows = this.db.prepare(sql).all(...params) as Array<Omit<WorkflowRule, "conditions" | "action"> & { conditions: string; action: string }>;
    return rows.map((r) => {
      let conditions: WorkflowRule["conditions"] = [];
      let action: WorkflowRule["action"] = {};
      try { conditions = JSON.parse(r.conditions || "[]"); } catch { /* safe empty */ }
      try { action = JSON.parse(r.action || "{}"); } catch { /* safe empty */ }
      return { ...r, conditions, action };
    });
  }

  getWorkflowRule(id: number): WorkflowRule | undefined {
    const row = this.db.prepare("SELECT * FROM workflow_rules WHERE id = ?").get(id) as (Omit<WorkflowRule, "conditions" | "action"> & { conditions: string; action: string }) | undefined;
    if (!row) return undefined;
    let conditions: WorkflowRule["conditions"] = [];
    let action: WorkflowRule["action"] = {};
    try { conditions = JSON.parse(row.conditions || "[]"); } catch { /* safe empty */ }
    try { action = JSON.parse(row.action || "{}"); } catch { /* safe empty */ }
    return { ...row, conditions, action };
  }

  saveWorkflowRule(input: {
    id?: number; organizationId: number; caseTypeId?: number | null; kind?: "intake" | "response";
    name: string; position?: number; enabled?: boolean; conditions: WorkflowRule["conditions"]; action: WorkflowRule["action"];
  }): WorkflowRule {
    const name = input.name.trim();
    if (!name) throw new Error("Rule name is required");
    const kind = input.kind ?? "intake";
    // Saving a rule that already exists in this scope updates it: a repeated
    // POST (retry, double submit) must never duplicate a published rule.
    const duplicate = input.id ? undefined : this.db.prepare(
      "SELECT id FROM workflow_rules WHERE organization_id = ? AND COALESCE(case_type_id, -1) = ? AND kind = ? AND name = ?"
    ).get(input.organizationId, input.caseTypeId ?? null, kind, name) as { id: number } | undefined;
    const targetId = input.id ?? duplicate?.id;
    if (targetId) {
      this.db.prepare(
        "UPDATE workflow_rules SET name = ?, kind = ?, case_type_id = ?, position = ?, enabled = ?, conditions = ?, action = ?, updated_at = datetime('now') WHERE id = ? AND organization_id = ?"
      ).run(name, kind, input.caseTypeId ?? null, input.position ?? 0, input.enabled === false ? 0 : 1,
        JSON.stringify(input.conditions ?? []), JSON.stringify(input.action ?? {}), targetId, input.organizationId);
    } else {
      const nextPos = input.position ?? ((this.db.prepare("SELECT COALESCE(MAX(position), -1) + 1 AS p FROM workflow_rules WHERE organization_id = ?").get(input.organizationId) as { p: number }).p);
      this.db.prepare(
        "INSERT INTO workflow_rules (organization_id, case_type_id, kind, name, position, enabled, conditions, action) VALUES (?,?,?,?,?,?,?,?)"
      ).run(input.organizationId, input.caseTypeId ?? null, kind, name, nextPos, input.enabled === false ? 0 : 1,
        JSON.stringify(input.conditions ?? []), JSON.stringify(input.action ?? {}));
    }
    const savedId = targetId ?? Number((this.db.prepare("SELECT id FROM workflow_rules WHERE organization_id = ? AND name = ? AND kind = ? AND COALESCE(case_type_id, -1) = COALESCE (?, -1) ORDER BY id DESC")
      .get(input.organizationId, name, kind, input.caseTypeId ?? null) as { id: number } | undefined)?.id ?? 0);
    // Rule edits are configuration publishes (PPR P0-3).
    if (input.caseTypeId) this.bumpCaseTypeConfigVersion(input.caseTypeId);
    const saved = this.getWorkflowRule(savedId);
    if (!saved) throw new Error("Workflow rule could not be saved");
    return saved;
  }

  deleteWorkflowRule(id: number, organizationId = 1): void {
    const row = this.db.prepare("SELECT case_type_id FROM workflow_rules WHERE id = ? AND organization_id = ?").get(id, organizationId) as { case_type_id: number | null } | undefined;
    this.db.prepare("DELETE FROM workflow_rules WHERE id = ? AND organization_id = ?").run(id, organizationId);
    if (row?.case_type_id) this.bumpCaseTypeConfigVersion(row.case_type_id);
  }

  /**
   * Move a rule one place earlier or later inside its own scope.
   *
   * "First match wins" is only usable if the order is editable, and the scope
   * is the same one the flowchart draws: rules pinned to one case type never
   * trade places with organization-wide rules, because `compareRuleOrder`
   * always runs case-type rules first. Positions are rewritten as 0,10,20…
   * so there is always room to insert a step between two neighbours later.
   *
   * Returns the new order of rule ids, or null when the rule is unknown or
   * already at the end of its chain.
   */
  moveWorkflowRule(id: number, organizationId: number, dir: "up" | "down"): number[] | null {
    const target = this.getWorkflowRule(id);
    if (!target || target.organization_id !== organizationId) return null;
    const siblings = this.db.prepare(
      "SELECT id, position FROM workflow_rules WHERE organization_id = ? AND kind = ? AND COALESCE(case_type_id, -1) = COALESCE(?, -1) ORDER BY position, id"
    ).all(organizationId, target.kind, target.case_type_id) as Array<{ id: number; position: number }>;
    const from = siblings.findIndex((r) => r.id === id);
    if (from < 0) return null;
    const to = dir === "up" ? from - 1 : from + 1;
    if (to < 0 || to >= siblings.length) return null;
    const order = siblings.map((r) => r.id);
    [order[from], order[to]] = [order[to], order[from]];
    const update = this.db.prepare("UPDATE workflow_rules SET position = ?, updated_at = datetime('now') WHERE id = ? AND organization_id = ?");
    order.forEach((ruleId, index) => update.run(index * 10, ruleId, organizationId));
    if (target.case_type_id) this.bumpCaseTypeConfigVersion(target.case_type_id);
    return order;
  }

  updateCaseTypeProfile(id: number, patch: { default_reply_action?: "auto" | "draft"; evidence_gate?: 0 | 1 }): void {
    if (!this.caseTypeById(id)) throw new Error("Unknown case type");
    if (patch.default_reply_action !== undefined) this.db.prepare("UPDATE case_types SET default_reply_action = ? WHERE id = ?").run(patch.default_reply_action, id);
    if (patch.evidence_gate !== undefined) this.db.prepare("UPDATE case_types SET evidence_gate = ? WHERE id = ?").run(patch.evidence_gate, id);
    this.bumpCaseTypeConfigVersion(id);
  }

  /** PPR P1-1/P1-2: profile vocabulary (five surface words) + stage/queue sets.
   *  Internal ids never move — only labels and membership are edited. */
  updateCaseTypeVocabulary(id: number, patch: {
    terminology?: Record<string, string>;
    stages?: Array<{ id: string; label: string; requires?: string[] }>;
    queues?: Array<{ id: string; label: string }>;
  }): void {
    const current = this.caseTypeById(id);
    if (!current) throw new Error("Unknown workflow profile");
    const terminology = patch.terminology ?? current.terminology;
    const stages = patch.stages ?? current.stages;
    const queues = patch.queues ?? current.queues;
    this.db.prepare("UPDATE case_types SET terminology = ?, stages = ?, queues = ? WHERE id = ?")
      .run(JSON.stringify(terminology), JSON.stringify(stages), JSON.stringify(queues), id);
    this.bumpCaseTypeConfigVersion(id);
  }

  // ── PPR P0-5: attachment sets (organization-owned groups of sendable files) ──

  listAttachmentSets(organizationId = 1): Array<AttachmentSet & { file_count: number; bytes: number }> {
    const rows = this.db.prepare(
      `SELECT s.*, (SELECT COUNT(*) FROM attachment_set_files f WHERE f.set_id = s.id) AS file_count,
              (SELECT COALESCE(SUM(LENGTH(f.content)), 0) FROM attachment_set_files f WHERE f.set_id = s.id) AS bytes
       FROM attachment_sets s WHERE s.organization_id = ? ORDER BY s.position, s.id`
    ).all(organizationId) as never[];
    return rows as never[];
  }

  getAttachmentSet(id: number): AttachmentSet | undefined {
    return this.db.prepare("SELECT * FROM attachment_sets WHERE id = ?").get(id) as never;
  }

  attachmentSetByName(organizationId: number, name: string): AttachmentSet | undefined {
    return this.db.prepare("SELECT * FROM attachment_sets WHERE organization_id = ? AND name = ?").get(organizationId, name) as never;
  }

  createAttachmentSet(organizationId: number, name: string, description = ""): AttachmentSet {
    const clean = name.trim();
    if (!clean) throw new Error("Set name is required");
    const nextPos = (this.db.prepare("SELECT COALESCE(MAX(position), -1) + 1 AS p FROM attachment_sets WHERE organization_id = ?").get(organizationId) as { p: number }).p;
    this.db.prepare("INSERT INTO attachment_sets (organization_id, name, description, position) VALUES (?,?,?,?)").run(organizationId, clean, description.trim(), nextPos);
    return this.attachmentSetByName(organizationId, clean)!;
  }

  deleteAttachmentSet(id: number, organizationId = 1): void {
    this.db.prepare("DELETE FROM attachment_sets WHERE id = ? AND organization_id = ?").run(id, organizationId);
  }

  addAttachmentSetFile(setId: number, file: { filename: string; mime?: string; content: Buffer; provenance?: string }): number {
    const nextPos = (this.db.prepare("SELECT COALESCE(MAX(position), -1) + 1 AS p FROM attachment_set_files WHERE set_id = ?").get(setId) as { p: number }).p;
    this.db.prepare("INSERT INTO attachment_set_files (set_id, filename, mime, content, provenance, position) VALUES (?,?,?,?,?,?)")
      .run(setId, file.filename, file.mime ?? "application/pdf", file.content, file.provenance ?? "uploaded", nextPos);
    this.db.prepare("UPDATE attachment_sets SET updated_at = datetime('now') WHERE id = ?").run(setId);
    return (this.db.prepare("SELECT id FROM attachment_set_files WHERE set_id = ? ORDER BY id DESC LIMIT 1").get(setId) as { id: number }).id;
  }

  listAttachmentSetFiles(setId: number): Array<{ id: number; filename: string; mime: string; content: Buffer; provenance: string }> {
    return this.db.prepare("SELECT id, filename, mime, content, provenance FROM attachment_set_files WHERE set_id = ? ORDER BY position, id").all(setId) as never;
  }

  deleteAttachmentSetFile(id: number): void {
    this.db.prepare("DELETE FROM attachment_set_files WHERE id = ?").run(id);
  }

  /**
   * PPR P0-5: resolve an attachment reference to the exact files that ride
   * along. A reference is a set name owned by the organization (or `set:<id>`).
   * Only the sending organization's own sets resolve — there is no global or
   * bundled fallback (earlier installations seeded their sets from
   * its own migration data at setup time).
   */
  attachmentSetFiles(organizationId: number, ref: string | null | undefined): { label: string; files: Array<{ filename: string; mimeType: string; content: Buffer }>; issues: string[] } {
    const issues: string[] = [];
    const label = (ref ?? "").trim();
    if (!label || label === "none") return { label: "none", files: [], issues };
    let set: AttachmentSet | undefined;
    if (label.startsWith("set:")) set = this.getAttachmentSet(Number(label.slice(4)));
    else set = this.attachmentSetByName(organizationId, label);
    if (!set || set.organization_id !== organizationId) {
      return { label, files: [], issues: [`Attachment set '${label}' does not exist for this organization`] };
    }
    const files = this.listAttachmentSetFiles(set.id)
      .filter((f) => f.content && f.filename)
      .map((f) => ({ filename: f.filename, mimeType: f.mime || "application/pdf", content: f.content }));
    if (!files.length) issues.push(`Attachment set '${set.name}' is empty`);
    return { label: set.name, files, issues };
  }

  listOrganizationDocumentAxes(organizationId = 1): Array<{ key: string; label: string; values: string[] }> {
    const rows = this.db.prepare("SELECT axis_key, label, values_json FROM organization_document_axes WHERE organization_id = ? ORDER BY axis_key").all(organizationId) as Array<{ axis_key: string; label: string; values_json: string }>;
    return rows.map((r) => {
      let values: string[] = [];
      try { values = JSON.parse(r.values_json) as string[]; } catch { /* safe empty axis */ }
      return { key: r.axis_key, label: r.label, values };
    });
  }

  replaceOrganizationDocumentAxes(organizationId: number, axes: Array<{ key: string; label: string; values: string[] }>): void {
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM organization_document_axes WHERE organization_id = ?").run(organizationId);
      const insert = this.db.prepare("INSERT INTO organization_document_axes (organization_id, axis_key, label, values_json) VALUES (?,?,?,?)");
      for (const axis of axes) insert.run(organizationId, axis.key.trim(), axis.label.trim(), JSON.stringify([...new Set(axis.values.map((v) => v.trim()).filter(Boolean))]));
    })();
  }

  replaceDocumentDefinitions(caseTypeId: number, definitions: Array<{ key: string; label: string; required: boolean; blocking: boolean }>): void {
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM document_definitions WHERE case_type_id = ?").run(caseTypeId);
      const insert = this.db.prepare("INSERT INTO document_definitions (case_type_id, key, label, required, blocking, position) VALUES (?,?,?,?,?,?)");
      definitions.forEach((d, position) => insert.run(caseTypeId, d.key.trim(), d.label.trim(), d.required ? 1 : 0, d.blocking ? 1 : 0, position));
    })();
    this.bumpCaseTypeConfigVersion(caseTypeId);
  }

  listEmailCategories(organizationId = 1): Array<{ id: number; organization_id: number; key: string; label: string; active: number }> {
    return this.db.prepare("SELECT id, organization_id, key, label, active FROM organization_categories WHERE organization_id = ? AND active = 1 ORDER BY id").all(organizationId) as never[];
  }

  /** Retire a label without deleting history: messages already carrying it
   *  keep it, and Gemini stops being offered it. */
  setEmailCategoryActive(organizationId: number, key: string, active: boolean): void {
    this.db.prepare("UPDATE organization_categories SET active = ? WHERE organization_id = ? AND key = ?")
      .run(active ? 1 : 0, organizationId, key.trim());
  }

  /** Change the staff-facing label while keeping the machine key stable. */
  updateEmailCategoryLabel(organizationId: number, key: string, label: string): boolean {
    const cleanLabel = label.trim();
    if (!cleanLabel) throw new Error("email category label cannot be blank");
    const result = this.db.prepare("UPDATE organization_categories SET label = ? WHERE organization_id = ? AND key = ? AND active = 1")
      .run(cleanLabel, organizationId, key.trim());
    return result.changes === 1;
  }

  addEmailCategory(organizationId: number, input: { key: string; label: string }): void {
    this.db.prepare("INSERT INTO organization_categories (organization_id, key, label) VALUES (?,?,?) ON CONFLICT(organization_id, key) DO UPDATE SET label=excluded.label, active=1")
      .run(organizationId, input.key.trim(), input.label.trim());
  }

  listOrganizationPackSlots(organizationId = 1): Array<{ organization_id: number; key: string; filename: string | null; mime: string | null; content: Buffer | null }> {
    return this.db.prepare("SELECT organization_id,key,filename,mime,content FROM organization_pack_slots WHERE organization_id = ? ORDER BY key").all(organizationId) as Array<{ organization_id: number; key: string; filename: string | null; mime: string | null; content: Buffer | null }>;
  }

  setOrganizationPackSlot(organizationId: number, key: string, file: { filename: string; mime: string; content: Buffer }): void {
    this.db.prepare("INSERT INTO organization_pack_slots (organization_id, key, filename, mime, content, updated_at) VALUES (?,?,?,?,?,datetime('now')) ON CONFLICT(organization_id,key) DO UPDATE SET filename=excluded.filename, mime=excluded.mime, content=excluded.content, updated_at=datetime('now')")
      .run(organizationId, key, file.filename, file.mime, file.content);
  }

  // ── Reference numbers (feature 1) ────────────────────────────────────────

  nextRefNumber(prefix: string, year: number): string {
    const tx = this.db.transaction(() => {
      this.db
        .prepare("INSERT OR IGNORE INTO ref_counters (year, last_seq) VALUES (?, 0)")
        .run(year);
      this.db.prepare("UPDATE ref_counters SET last_seq = last_seq + 1 WHERE year = ?").run(year);
      const { last_seq } = this.db
        .prepare("SELECT last_seq FROM ref_counters WHERE year = ?")
        .get(year) as { last_seq: number };
      return `${prefix}-${year}-${String(last_seq).padStart(6, "0")}`;
    });
    return tx();
  }

  findByRef(ref: string): ApplicantRow | undefined {
    return this.db
      .prepare("SELECT * FROM applicants WHERE ref_number = ? COLLATE NOCASE")
      .get(ref.trim()) as ApplicantRow | undefined;
  }

  // ── Applicants ───────────────────────────────────────────────────────────

  /** How many staff accounts exist (drives the first-run setup gate). */
  staffCount(): number {
    return ((this.db.prepare("SELECT COUNT(*) AS n FROM staff_users").get() as { n: number }).n);
  }

  getOrCreateApplicant(emailAddress: string, threadId: string, opts: { fullName?: string; refPrefix?: string; organizationId?: number; caseTypeCode?: string } = {}): ApplicantRow {
    const addr = emailAddress.trim().toLowerCase();
    const organizationId = opts.organizationId ?? this.primaryOrganizationId();
    if (!this.getOrganization(organizationId)) throw new Error("Unknown organization — complete setup first");
    const type = opts.caseTypeCode ? this.getCaseType(opts.caseTypeCode, organizationId) : undefined;
    if (opts.caseTypeCode && !type) throw new Error("Unknown case type for this organization");
    return this.db.transaction(() => {
      const existing = this.db.prepare("SELECT * FROM applicants WHERE organization_id = ? AND email_address = ? AND thread_id = ?").get(organizationId, addr, threadId) as ApplicantRow | undefined;
      if (existing) return existing;
      const ref = this.nextRefNumber(opts.refPrefix ?? this.organizationRefPrefix(organizationId), new Date().getFullYear());
      const created = this.db.prepare("INSERT INTO applicants (ref_number,email_address,thread_id,full_name,organization_id,case_type_id,case_type_code,category) VALUES (?,?,?,?,?,?,?,?)").run(ref, addr, threadId, opts.fullName ?? null, organizationId, type?.id ?? null, type?.code ?? null, type?.category ?? null);
      const row = this.requireApplicant(Number(created.lastInsertRowid), "repo.create");
      this.audit(row.id, "system", "case_created", `Case ${row.ref_number} opened for ${addr}`);
      return row;
    })();
  }


  /** Canonical generic entry point; Applicant terminology is retained only
   * in the compatibility implementation above. */
  createCase(input: { emailAddress: string; threadId: string; organizationId?: number; caseTypeCode?: string; fullName?: string; refPrefix?: string }): ApplicantRow {
    return this.getOrCreateApplicant(input.emailAddress, input.threadId, input);
  }

  getApplicant(id: number): ApplicantRow | undefined {
    return this.db.prepare("SELECT * FROM applicants WHERE id = ?").get(id) as ApplicantRow | undefined;
  }

  /** Re-read a case at a critical boundary and fail with typed context if it vanished. */
  requireApplicant(id: number, lookupSite: ApplicantLookupSite): ApplicantRow {
    const applicant = this.getApplicant(id);
    if (!applicant) throw new ApplicantNotFoundError(id, lookupSite);
    return applicant;
  }

  updateApplicant(
    id: number,
    patch: Partial<
      Pick<
        ApplicantRow,
        | "full_name"
        | "phone"
        | "case_type_code"
        | "intake"
        | "priority"
        | "assigned_to"
        | "lifecycle"
        | "triage"
        | "queue"
        | "sla_due_at"
        | "sla_handled_at"
        | "escalated"
        | "transfer"
        | "nationality"
        | "req_result"
        | "routing"
        | "routing_reason"
      >
    >
  ): void {
    // Column names are interpolated into SQL — only ever from this allow-list,
    // never from caller-provided strings.
    const ALLOWED = new Set([
      "full_name", "phone", "case_type_code", "intake", "priority", "assigned_to",
      "lifecycle", "triage", "queue", "sla_due_at", "sla_handled_at", "escalated",
      "transfer", "nationality", "req_result", "routing", "routing_reason",
    ]);
    const keys = Object.keys(patch) as Array<keyof typeof patch>;
    if (keys.length === 0) return;
    for (const k of keys) {
      if (!ALLOWED.has(k)) throw new Error(`updateApplicant: refusing unknown column "${k}"`);
    }
    const setSql = keys.map((k) => `${k} = ?`).join(", ");
    const vals = keys.map((k) => patch[k] ?? null);
    this.db.prepare(`UPDATE applicants SET ${setSql}, updated_at = ? WHERE id = ?`).run(...vals, nowIso(), id);
    if (Object.prototype.hasOwnProperty.call(patch, "case_type_code")) {
      // `category` is the case type's OWN grouping, which is what createCase and
      // updateCase stamp onto the row. Copying the code into it here made one
      // column mean two different things depending on which path wrote it, so
      // anything that groups or filters by category saw a case-type code (or
      // nothing at all) — the same "two cases at once" defect that keeping
      // case_type_id and case_type_code coherent exists to prevent.
      this.db
        .prepare(
          `UPDATE applicants SET category = (
             SELECT ct.category FROM case_types ct
              WHERE ct.code = applicants.case_type_code AND ct.organization_id = applicants.organization_id
           ) WHERE id = ?`
        )
        .run(id);
    }
  }

  updateCase(id: number, patch: { category?: string | null; case_type_id?: number | null }): void {
    if (Object.keys(patch).some((key) => !["category", "case_type_id"].includes(key))) throw new Error("updateCase: refusing unknown column");
    const current = this.getCase(id);
    if (!current) throw new Error("Unknown case");
    if (patch.case_type_id != null && this.caseTypeById(patch.case_type_id)?.organization_id !== current.organization_id) throw new Error("Case type belongs to another organization");
    this.db.transaction(() => {
      if (patch.category !== undefined) this.db.prepare("UPDATE applicants SET category = ? WHERE id = ?").run(patch.category,id);
      if (patch.case_type_id !== undefined) {
        this.db.prepare("UPDATE applicants SET case_type_id = ? WHERE id = ?").run(patch.case_type_id,id);
        // Keep the denormalised columns coherent with the type: the code and
        // the category are read all over the console, and a case whose
        // case_type_id and case_type_code disagreed would be two cases at once.
        const type = patch.case_type_id === null ? undefined : this.caseTypeById(patch.case_type_id);
        this.db.prepare("UPDATE applicants SET case_type_code = ?, category = ?, updated_at = ? WHERE id = ?")
          .run(type?.code ?? null, type?.category ?? null, nowIso(), id);
      }
    })();
  }

  /** The only runtime path for a human-recorded case outcome. Outcome,
   * provenance, lifecycle, SLA acknowledgement and audit are committed as one
   * typed decision so generic patch methods cannot create an unattributed
   * decision. Automatic outcomes are deliberately not supported by this path. */
  recordHumanOutcome(
    id: number,
    decision: { outcome: Exclude<CaseOutcome, "auto_approved">; actor: string; reason: string }
  ): void {
    const actor = decision.actor.trim();
    const reason = decision.reason.trim();
    if (!actor) throw new Error("A decision actor is required");
    if (!reason || reason.length > 2000) throw new Error("A human outcome requires a reason of 1–2000 characters");
    if (!["approved_after_review", "not_approved", "undecided"].includes(String(decision.outcome))) {
      throw new Error("Invalid human outcome");
    }

    const decidedAt = nowIso();
    this.db.transaction(() => {
      const current = this.getApplicant(id);
      if (!current) throw new Error("Unknown case");
      this.db.prepare(
        `UPDATE applicants
         SET outcome = ?, outcome_route = 'human', decision_by = ?, decision_reason = ?, decision_at = ?, updated_at = ?
         WHERE id = ?`
      ).run(decision.outcome, actor, reason, decidedAt, decidedAt, id);
      if (current.sla_due_at && !current.sla_handled_at) {
        this.updateApplicant(id, { sla_handled_at: decidedAt });
      }
      this.setLifecycle(id, decision.outcome === "undecided" ? "awaiting_review" : "completed", actor, reason);
      this.audit(id, actor, "human_outcome_recorded", `${decision.outcome}: ${reason}`);
    })();
  }

  // ── Lifecycle + status history (features 15, 16) ─────────────────────────

  setLifecycle(id: number, to: LifecycleStage, actor: string, reason: string): void {
    const current = this.getApplicant(id);
    if (!current || current.lifecycle === to) return;
    this.db
      .prepare("INSERT INTO status_history (applicant_id, from_status, to_status, actor, reason) VALUES (?,?,?,?,?)")
      .run(id, current.lifecycle, to, actor, reason);
    this.updateApplicant(id, { lifecycle: to });
    this.audit(id, actor, "status_changed", `${current.lifecycle} → ${to}: ${reason}`);
  }

  statusHistory(applicantId: number): Array<{ from_status: string; to_status: string; actor: string; reason: string; at: string }> {
    return this.db
      .prepare("SELECT from_status, to_status, actor, reason, at FROM status_history WHERE applicant_id = ? ORDER BY id")
      .all(applicantId) as never[];
  }

  // ── Audit log (feature 17) ───────────────────────────────────────────────

  audit(applicantId: number | null, actor: string, event: string, detail = ""): number {
    const result = this.db
      .prepare("INSERT INTO audit_log (applicant_id, actor, event, detail) VALUES (?,?,?,?)")
      .run(applicantId, actor, event, detail);
    return Number(result.lastInsertRowid);
  }

  /** Attach pre-routing audit rows (written before a case exists) to the case
   *  that the intake rules subsequently opened. Updating the foreign key keeps
   *  their original audit ids/timestamps, so the case history preserves the
   *  true classifier-before-routing order. Parked mail leaves these rows
   *  case-less and searchable in the global audit log by message_id. */
  attachAuditRowsToApplicant(auditIds: number[], applicantId: number): void {
    const ids = [...new Set(auditIds)].filter((id) => Number.isSafeInteger(id) && id > 0);
    if (!ids.length) return;
    this.db
      .prepare(`UPDATE audit_log SET applicant_id = ? WHERE applicant_id IS NULL AND id IN (${ids.map(() => "?").join(",")})`)
      .run(applicantId, ...ids);
  }

  auditForApplicant(applicantId: number): Array<{ at: string; actor: string; event: string; detail: string }> {
    return this.db
      .prepare("SELECT at, actor, event, detail FROM audit_log WHERE applicant_id = ? ORDER BY id DESC LIMIT 200")
      .all(applicantId) as never[];
  }

  /** Most recent audit rows, newest first (CSV export). */
  recentAudit(limit: number): Array<{ at: string; actor: string; event: string; detail: string; applicant_id: number | null }> {
    return this.db
      .prepare("SELECT at, actor, event, detail, applicant_id FROM audit_log ORDER BY id DESC LIMIT ?")
      .all(limit) as never[];
  }

  /**
   * Read-only security-console view assembled from existing records. Every
   * tenant-bearing query is constrained to both the acting organization and
   * the existing live/demo realm. System-level service configuration is read
   * separately by the page; this method never exposes credentials or tokens.
   */
  securityConsoleSnapshot(organizationId: number, demo: 0 | 1): SecurityConsoleSnapshot {
    const logins = this.db.prepare(
      `SELECT al.id, al.at, s.username, s.display_name, s.role
       FROM audit_log al
       JOIN staff_users s ON s.username = al.actor COLLATE NOCASE
       WHERE al.event = 'staff_login'
         AND COALESCE(s.organization_id, 1) = ? AND COALESCE(s.demo, 0) = ?
       ORDER BY al.id DESC LIMIT 20`
    ).all(organizationId, demo) as SecurityConsoleSnapshot["logins"];

    const activeSessions = this.db.prepare(
      `SELECT s.username, s.display_name, s.role, se.created_at, se.expires_at
       FROM sessions se
       JOIN staff_users s ON s.id = se.staff_id
       WHERE COALESCE(s.organization_id, 1) = ? AND COALESCE(s.demo, 0) = ?
         AND s.active = 1 AND se.expires_at > ?
       ORDER BY se.created_at DESC LIMIT 20`
    ).all(organizationId, demo, nowIso()) as SecurityConsoleSnapshot["activeSessions"];

    const pipelineRuns = this.db.prepare(
      `SELECT d.id, a.id AS applicant_id, d.timestamp, a.ref_number, a.case_type_code, d.triggering_email_id,
              d.computed_status, d.reasoning, d.auto_sent
       FROM decision_logs d
       JOIN applicants a ON a.id = d.applicant_id
       WHERE COALESCE(a.organization_id, 1) = ? AND COALESCE(a.demo, 0) = ?
       ORDER BY d.id DESC LIMIT 20`
    ).all(organizationId, demo) as SecurityConsoleSnapshot["pipelineRuns"];

    const auditErrors = this.db.prepare(
      `SELECT al.id, a.id AS applicant_id, al.at, al.actor,
              CASE WHEN al.event = 'process_crash' THEN 'Shared runtime' ELSE COALESCE(s.display_name, al.actor) END AS display_name,
              al.event, al.detail, a.ref_number, NULL AS attempts, 'audit' AS source
       FROM audit_log al
       LEFT JOIN applicants a ON a.id = al.applicant_id
       LEFT JOIN staff_users s ON s.username = al.actor COLLATE NOCASE
       WHERE al.event IN (
           'send_failed', 'email_not_delivered', 'followup_send_failed',
           'delivery_outcome_uncertain', 'delivery_attempt_reconciled',
           'gmail_sync_failed', 'gmail_test_failed', 'gemini_test_failed', 'server_error', 'process_crash'
         )
         AND (
           (a.id IS NOT NULL AND COALESCE(a.organization_id, 1) = ? AND COALESCE(a.demo, 0) = ?)
           OR (al.applicant_id IS NULL AND s.id IS NOT NULL
               AND COALESCE(s.organization_id, 1) = ? AND COALESCE(s.demo, 0) = ?)
           OR (al.applicant_id IS NULL AND al.event = 'process_crash' AND al.actor = 'system')
         )
       ORDER BY al.id DESC LIMIT 40`
    ).all(organizationId, demo, organizationId, demo) as SecurityConsoleSnapshot["errors"];

    const deadLetterErrors = this.db.prepare(
      `SELECT d.id, NULL AS applicant_id, d.updated_at AS at, 'ingestion' AS actor, 'Mail pipeline' AS display_name,
              'ingestion_dead_letter' AS event, d.error AS detail, NULL AS ref_number,
              d.attempts, 'dead-letter' AS source
       FROM dead_letters d
       WHERE d.organization_id=? AND d.demo=?
       ORDER BY d.updated_at DESC, d.id DESC LIMIT 40`
    ).all(organizationId, demo) as SecurityConsoleSnapshot["errors"];
    const utcMillis = (value: string): number => Date.parse(value.includes("T") ? value : `${value.replace(" ", "T")}Z`);
    const errors = [...auditErrors, ...deadLetterErrors]
      .sort((a, b) => utcMillis(b.at) - utcMillis(a.at))
      .slice(0, 20);

    const integritySignals = this.db.prepare(
      `SELECT al.id, a.id AS applicant_id, al.at, al.actor, COALESCE(s.display_name, al.actor) AS display_name,
              al.event, al.detail, a.ref_number,
              d.computed_status AS latest_computed_status,
              d.reasoning AS latest_reasoning,
              d.timestamp AS latest_decision_at
       FROM audit_log al
       JOIN applicants a ON a.id = al.applicant_id
       LEFT JOIN staff_users s ON s.username = al.actor COLLATE NOCASE
       LEFT JOIN decision_logs d ON d.id = (
         SELECT d2.id FROM decision_logs d2
         WHERE d2.applicant_id = a.id AND datetime(d2.timestamp) <= datetime(al.at)
         ORDER BY d2.id DESC LIMIT 1
       )
       WHERE COALESCE(a.organization_id, 1) = ? AND COALESCE(a.demo, 0) = ?
         AND (
           al.event IN ('human_outcome_recorded', 'human_override', 'case_type_changed', 'case_config_upgraded')
           OR (al.event = 'status_changed' AND al.actor <> 'system')
         )
       ORDER BY al.id DESC LIMIT 20`
    ).all(organizationId, demo) as SecurityConsoleSnapshot["integritySignals"];

    const webhookDeliveries = this.db.prepare(
      `SELECT id, received_at AS at, outcome, status_code, external_id, sender_email, case_type_code, ref_number, applicant_id, detail
       FROM webhook_deliveries WHERE organization_id=? AND (
         applicant_id IN (SELECT id FROM applicants WHERE COALESCE(organization_id,1)=? AND COALESCE(demo,0)=?)
         OR (applicant_id IS NULL AND ?=0)
       ) ORDER BY id DESC LIMIT 20`
    ).all(organizationId, organizationId, demo, demo) as SecurityConsoleSnapshot["webhookDeliveries"];

    return { logins, activeSessions, pipelineRuns, errors, integritySignals, webhookDeliveries };
  }

  // ── Programmes & intakes ─────────────────────────────────────────────────

  listProgrammes(): Programme[] {
    return this.db
      .prepare(
        `SELECT p.code, p.name, p.school, p.entry_requirements, p.owner_id, s.display_name AS owner_name, p.level
         FROM programmes p LEFT JOIN staff_users s ON s.id = p.owner_id
         ORDER BY p.school, p.code`
      )
      .all() as never[];
  }

  programmeByCode(code: string): Programme | undefined {
    return this.db
      .prepare(
        `SELECT p.code, p.name, p.school, p.entry_requirements, p.owner_id, s.display_name AS owner_name, p.level
         FROM programmes p LEFT JOIN staff_users s ON s.id = p.owner_id
         WHERE p.code = ? COLLATE NOCASE`
      )
      .get(code) as Programme | undefined;
  }

  /** Editable catalogue fields (name/school/entry requirements) — Configuration. */
  updateProgramme(code: string, fields: { name?: string; school?: string; entry_requirements?: string }): void {
    const cur = this.db.prepare("SELECT name, school, entry_requirements FROM programmes WHERE code = ?").get(code) as
      | { name: string; school: string; entry_requirements: string }
      | undefined;
    if (!cur) return;
    this.db
      .prepare("UPDATE programmes SET name = ?, school = ?, entry_requirements = ? WHERE code = ?")
      .run(
        fields.name?.trim() || cur.name,
        fields.school !== undefined ? fields.school.trim() || cur.school : cur.school,
        fields.entry_requirements !== undefined ? fields.entry_requirements.trim() : cur.entry_requirements,
        code
      );
  }

  /** Courses are worked by people: a new case lands with its course's owner. */
  ownerOfProgramme(code: string | null): number | null {
    if (!code) return null;
    // The join on active staff matters: a deactivated officer must never
    // receive freshly routed cases (or the notifications that come with them).
    const row = this.db
      .prepare(
        `SELECT p.owner_id FROM programmes p
         JOIN staff_users s ON s.id = p.owner_id AND s.active = 1
         WHERE p.code = ? COLLATE NOCASE`
      )
      .get(code) as { owner_id: number | null } | undefined;
    return row?.owner_id ?? null;
  }

  addProgramme(code: string, name: string, school = "", entry = "", level = "general"): void {
    this.db
      .prepare(
        `INSERT INTO programmes (code, name, school, entry_requirements, level) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(code) DO UPDATE SET name = excluded.name,
           school = CASE WHEN programmes.school = '' THEN excluded.school ELSE programmes.school END,
           entry_requirements = CASE WHEN programmes.entry_requirements = '' THEN excluded.entry_requirements ELSE programmes.entry_requirements END,
           level = excluded.level`
      )
      .run(code.toUpperCase(), name, school, entry, level);
  }

  /** Assign (or unassign, with null) the staff member who handles a course. */
  assignProgrammeOwner(code: string, staffId: number | null): void {
    this.db.prepare("UPDATE programmes SET owner_id = ? WHERE code = ?").run(staffId, code);
  }

  // ── Phase D3 (Q7 step 2): inbound address -> case type ───────────────────

  /** Every candidate spelling of a recipient header value: the address as
   *  written, and (Q9, PROVISIONAL) its plus-addressing base. Lower-cased and
   *  trimmed, display names and angle brackets stripped. */
  aliasKeyCandidates(raw: string): string[] {
    const addresses = String(raw ?? "")
      .split(/[,;\s]+/)
      .map((part) => part.replace(/^<|>$/g, "").trim().toLowerCase())
      .filter((part) => part.includes("@"));
    const candidates = new Set<string>();
    for (const address of addresses) {
      candidates.add(address);
      const plus = address.indexOf("+");
      if (plus > 0 && plus < address.indexOf("@")) candidates.add(`${address.slice(0, plus)}@${address.slice(address.indexOf("@") + 1)}`);
    }
    return [...candidates];
  }

  listCaseTypeAliases(organizationId: number, opts: { includeRetired?: boolean } = {}): Array<{ id: number; organization_id: number; case_type_id: number; address: string; active: number; case_type_code: string | null }> {
    return this.db.prepare(
      `SELECT a.id, a.organization_id, a.case_type_id, a.address, a.active, t.code AS case_type_code
         FROM case_type_aliases a LEFT JOIN case_types t ON t.id = a.case_type_id
        WHERE a.organization_id = ?${opts.includeRetired ? "" : " AND a.active = 1"}
        ORDER BY a.address`
    ).all(organizationId) as never[];
  }

  /**
   * Claim an inbound address for one of THIS organization's case types.
   * Addresses are unique installation-wide, so an address another organization
   * already holds is refused rather than silently shared.
   */
  addCaseTypeAlias(organizationId: number, caseTypeId: number, address: string): { ok: true; address: string } | { ok: false; reason: string } {
    const normalized = address.trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(normalized)) return { ok: false, reason: "that is not a valid email address" };
    const type = this.caseTypeById(caseTypeId);
    if (!type || type.organization_id !== organizationId) return { ok: false, reason: "unknown case type for this organization" };
    const existing = this.db.prepare("SELECT organization_id FROM case_type_aliases WHERE address = ?").get(normalized) as { organization_id: number } | undefined;
    if (existing && existing.organization_id !== organizationId) {
      return { ok: false, reason: "that address is already used by another organization — an address can only belong to one tenant" };
    }
    this.db.prepare(
      `INSERT INTO case_type_aliases (organization_id, case_type_id, address, active) VALUES (?,?,?,1)
       ON CONFLICT(address) DO UPDATE SET organization_id = excluded.organization_id, case_type_id = excluded.case_type_id, active = 1`
    ).run(organizationId, caseTypeId, normalized);
    return { ok: true, address: normalized };
  }

  /** Retiring keeps the row (history, and the address stays reserved for this
   *  tenant) but stops it routing anything. */
  retireCaseTypeAlias(organizationId: number, address: string): boolean {
    const normalized = address.trim().toLowerCase();
    const row = this.db.prepare("SELECT id FROM case_type_aliases WHERE organization_id = ? AND address = ?").get(organizationId, normalized) as { id: number } | undefined;
    if (!row) return false;
    this.db.prepare("UPDATE case_type_aliases SET active = 0 WHERE id = ?").run(row.id);
    return true;
  }

  /**
   * Which case type do the addresses this message was delivered to select?
   * Only this tenant's own ACTIVE aliases are considered — an alias belonging
   * to another organization can never route this tenant's mail. Two aliases
   * pointing at different case types are AMBIGUOUS: the caller must not guess.
   */
  resolveInboundAlias(
    organizationId: number,
    recipients: string | Array<string | null | undefined> | null | undefined
  ): { status: "match"; caseTypeId: number; caseTypeCode: string; alias: string }
    | { status: "ambiguous"; aliases: Array<{ alias: string; caseTypeCode: string | null }> }
    | { status: "none" } {
    const candidates = ([] as Array<string | null | undefined>).concat(recipients ?? []).flatMap((raw) => this.aliasKeyCandidates(String(raw ?? "")));
    if (candidates.length === 0) return { status: "none" };
    const rows = this.db.prepare(
      `SELECT a.address, a.case_type_id, t.code AS case_type_code
         FROM case_type_aliases a LEFT JOIN case_types t ON t.id = a.case_type_id
        WHERE a.organization_id = ? AND a.active = 1`
    ).all(organizationId) as Array<{ address: string; case_type_id: number; case_type_code: string | null }>;
    const hits = rows.filter((row) => candidates.includes(row.address));
    if (hits.length === 0) return { status: "none" };
    const distinct = [...new Set(hits.map((h) => h.case_type_id))];
    if (distinct.length > 1) {
      return { status: "ambiguous", aliases: hits.map((h) => ({ alias: h.address, caseTypeCode: h.case_type_code })) };
    }
    return { status: "match", caseTypeId: hits[0].case_type_id, caseTypeCode: hits[0].case_type_code ?? "", alias: hits[0].address };
  }

  /**
   * Inbound messages for labelling (Phase D1), most recent first, for ONE
   * organization only. Parked (case-less) mail is included on purpose: the
   * messages a classifier must learn to refuse are part of the measurement.
   */
  labelableMessages(organizationId: number, limit: number): Array<{ id: string; subject: string; body: string; category: string | null; from_addr: string; at: string }> {
    return this.db.prepare(
      // The ORDER BY is qualified: an unqualified "id" resolves to the
      // message_id alias and would sort alphabetically, not newest-first.
      `SELECT message_id AS id, subject, body, category, from_addr, at
         FROM emails
        WHERE organization_id = ? AND direction = 'in'
        ORDER BY emails.id DESC
        LIMIT ?`
    ).all(organizationId, Math.max(1, Math.floor(limit))) as never[];
  }

  /** Submission windows are tenant data: the same name in two organizations is
   *  two different windows with two different deadlines. */
  listIntakes(organizationId = 1): string[] {
    return (this.db.prepare("SELECT name FROM intakes WHERE organization_id = ? ORDER BY rowid").all(organizationId) as Array<{ name: string }>).map((r) => r.name);
  }

  addIntake(name: string, organizationId = 1): void {
    this.db.prepare("INSERT OR IGNORE INTO intakes (organization_id, name) VALUES (?,?)").run(organizationId, name);
  }

  effectiveRequirements(a: ApplicantRow): RequirementSetEntry[] {
    if (a.requirements_snapshot) {
      try { const snapshot: unknown = JSON.parse(a.requirements_snapshot); if (!Array.isArray(snapshot)) throw new Error("Invalid document snapshot"); return snapshot as RequirementSetEntry[]; }
      catch { throw new Error("Frozen document requirements are corrupt — restore or explicitly re-freeze this case before processing"); }
    }
    const frozen = this.caseConfigFrozen(a);
    const type = this.caseTypeForCase(a.id);
    // A frozen snapshot already had the axes applied when it was taken, so it
    // is returned as-is; only the live path resolves them again now.
    if (frozen?.documents) return frozen.documents.map((definition) => ({ document_type: definition.key, label: definition.label, required: definition.required, blocking: definition.blocking }));
    return type ? this.documentRequirementsForCase(type.id, this.axisSelections(a)).map((definition) => ({ document_type: definition.key, label: definition.label, required: definition.required, blocking: definition.blocking })) : [];
  }

  /** Freeze the current requirement set onto the applicant on first triage.
   * effectiveRequirements (not raw resolveRequirements) so applicant-level
   * additions — like the credit transfer form for transfer applicants — are
   * captured in the frozen set too. */
  freezeRequirementsSnapshot(a: ApplicantRow): void {
    if (a.requirements_snapshot) return;
    const snapshot = this.effectiveRequirements(a);
    this.db
      .prepare("UPDATE applicants SET requirements_snapshot = ? WHERE id = ?")
      .run(JSON.stringify(snapshot), a.id);
  }

  resolveRequirements(code: string | null, _intake: string | null, organizationId = 1): RequirementSetEntry[] {
    const type = code ? this.getCaseType(code, organizationId) : undefined;
    return type ? this.listDocumentDefinitions(type.id).map((definition) => ({ document_type: definition.key, label: definition.label, required: definition.required, blocking: definition.blocking })) : [];
  }

  /** Append content-free extraction provenance. Replays are idempotent; rows cannot be updated or deleted. */
  recordExtractionProvenance(input: {
    organizationId: number;
    sourceEmailId: string;
    attachmentIndex: number;
    contentSha256: string;
    configVersion: string;
    extractionMethod: ExtractionMethod;
    provenance: ExtractionProvenanceMetadata;
    actorKind: "staff" | "workflow" | "system";
  }): boolean {
    const organizationId = this.requireOrganizationId(input.organizationId, "recordExtractionProvenance");
    const sourceEmailId = input.sourceEmailId.trim();
    const configVersion = input.configVersion.trim();
    if (!sourceEmailId || sourceEmailId.length > 512 || /[\r\n\0]/.test(sourceEmailId) ||
        !Number.isSafeInteger(input.attachmentIndex) || input.attachmentIndex < 0 || input.attachmentIndex > 1000 ||
        !/^[a-f0-9]{64}$/i.test(input.contentSha256) ||
        !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/.test(configVersion) ||
        !["pdf_text", "ocr", "pdf_raster", "gemini_vision", "cloud_vision", "none"].includes(input.extractionMethod) ||
        !["staff", "workflow", "system"].includes(input.actorKind)) {
      throw new Error("Invalid extraction provenance identity or version.");
    }
    const metadata = input.provenance;
    if (!metadata || typeof metadata !== "object") throw new Error("Invalid extraction provenance measurements.");
    const expectedKinds: Record<Exclude<ExtractionMethod, "ocr">, ExtractionProvenanceSourceKind> = {
      pdf_text: "pdf_text", pdf_raster: "page_raster_ocr", gemini_vision: "gemini_vision", cloud_vision: "cloud_vision", none: "none",
    };
    const sourceKindValid = input.extractionMethod === "ocr"
      ? metadata.sourceKind === "embedded_ocr" || metadata.sourceKind === "image_ocr"
      : metadata.sourceKind === expectedKinds[input.extractionMethod];
    const validCount = (value: number | null, max: number) => value === null || (Number.isSafeInteger(value) && value >= 0 && value <= max);
    if (!metadata || !sourceKindValid || typeof metadata.aiUsed !== "boolean" ||
        !validCount(metadata.pageCount, 100_000) || !validCount(metadata.pagesProcessed, 100_000) ||
        !Number.isSafeInteger(metadata.ocrElapsedMs) || metadata.ocrElapsedMs < 0) {
      throw new Error("Invalid extraction provenance measurements.");
    }
    const result = this.db.prepare(`INSERT OR IGNORE INTO extraction_provenance
      (organization_id,source_email_id,attachment_index,content_sha256,extraction_config_version,extraction_method,
       source_kind,page_count,pages_processed,ocr_elapsed_ms,ai_used,actor_kind)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      organizationId, sourceEmailId, input.attachmentIndex, input.contentSha256.toLowerCase(), configVersion,
      input.extractionMethod, metadata.sourceKind, metadata.pageCount, metadata.pagesProcessed,
      metadata.ocrElapsedMs, metadata.aiUsed ? 1 : 0, input.actorKind,
    );
    return Number(result.changes) === 1;
  }

  // ── Documents (features 5, 6, 9, 22) ─────────────────────────────────────

  insertDocument(d: {
    applicant_id: number;
    document_type: DocType;
    source_email_id: string;
    extraction_method: ExtractionMethod;
    extracted_text: string;
    extracted_fields: ExtractedFields;
    confidence: Confidence;
    confidence_score?: number;
    received_at: string;
    sha256?: string;
    is_duplicate?: boolean;
    duplicate_of?: number | null;
    extraction_note?: string;
  }): number {
    const res = this.db
      .prepare(
        `INSERT INTO documents
           (applicant_id, document_type, source_email_id, extraction_method,
            extracted_text, extracted_fields, confidence, confidence_score, received_at,
            sha256, is_duplicate, duplicate_of, extraction_note)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        d.applicant_id,
        d.document_type,
        d.source_email_id,
        d.extraction_method,
        d.extracted_text,
        JSON.stringify(d.extracted_fields ?? {}),
        d.confidence,
        d.confidence_score ?? 0,
        d.received_at,
        d.sha256 ?? null,
        d.is_duplicate ? 1 : 0,
        d.duplicate_of ?? null,
        d.extraction_note ?? ""
      );
    return Number(res.lastInsertRowid);
  }

  /**
   * Re-score a document after cross-document consistency checks (confidence
   * v2): the score, tier and the human-readable note travel together.
   */
  updateDocumentConfidence(
    docId: number,
    patch: { confidence?: Confidence; confidence_score?: number; extraction_note?: string }
  ): void {
    const sets: string[] = [];
    const args: unknown[] = [];
    if (patch.confidence !== undefined) { sets.push("confidence = ?"); args.push(patch.confidence); }
    if (patch.confidence_score !== undefined) { sets.push("confidence_score = ?"); args.push(patch.confidence_score); }
    if (patch.extraction_note !== undefined) { sets.push("extraction_note = ?"); args.push(patch.extraction_note); }
    if (!sets.length) return;
    this.db.prepare(`UPDATE documents SET ${sets.join(", ")} WHERE id = ?`).run(...args, docId);
  }

  /** Active (non-superseded, non-duplicate) documents for an applicant. */
  findDuplicate(applicantId: number, sha256: string): DocumentRecord | undefined {
    return this.db
      .prepare(
        `SELECT * FROM documents
         WHERE applicant_id = ? AND sha256 = ? AND is_duplicate = 0
         ORDER BY id LIMIT 1`
      )
      .get(applicantId, sha256) as DocumentRecord | undefined;
  }

  supersedeOlder(applicantId: number, docType: DocType, newId: number): number {
    const res = this.db
      .prepare(
        `UPDATE documents
         SET superseded_by = ?
         WHERE applicant_id = ? AND document_type = ? AND id <> ?
           AND superseded_by IS NULL AND is_duplicate = 0`
      )
      .run(newId, applicantId, docType, newId);
    return res.changes;
  }

  private rowToDocument(r: any): DocumentRecord {
    // The row's JSON is OURS, but a corrupt DB must degrade one document —
    // never take down every listDocuments() call in the system.
    let extractedFields: Record<string, unknown> = {};
    try {
      extractedFields = JSON.parse(r.extracted_fields || "{}");
    } catch {
      extractedFields = {};
    }
    return {
      id: r.id,
      applicant_id: r.applicant_id,
      document_type: r.document_type,
      source_email_id: r.source_email_id,
      extraction_method: r.extraction_method,
      extracted_text: r.extracted_text,
      extracted_fields: extractedFields,
      confidence: r.confidence,
      confidence_score: r.confidence_score ?? 0,
      superseded_by: r.superseded_by,
      received_at: r.received_at,
      sha256: r.sha256 ?? undefined,
      is_duplicate: r.is_duplicate,
      duplicate_of: r.duplicate_of,
      extraction_note: r.extraction_note ?? "",
    };
  }

  listDocuments(applicantId: number, opts: { activeOnly?: boolean } = {}): DocumentRecord[] {
    const { activeOnly = true } = opts;
    const sql = activeOnly
      ? "SELECT * FROM documents WHERE applicant_id = ? AND superseded_by IS NULL AND is_duplicate = 0 ORDER BY id"
      : "SELECT * FROM documents WHERE applicant_id = ? ORDER BY id";
    return (this.db.prepare(sql).all(applicantId) as any[]).map((r) => this.rowToDocument(r));
  }

  countSuperseded(applicantId: number): number {
    return (
      this.db
        .prepare("SELECT COUNT(*) AS n FROM documents WHERE applicant_id = ? AND superseded_by IS NOT NULL")
        .get(applicantId) as { n: number }
    ).n;
  }

  countDuplicates(applicantId: number): number {
    return (
      this.db
        .prepare("SELECT COUNT(*) AS n FROM documents WHERE applicant_id = ? AND is_duplicate = 1")
        .get(applicantId) as { n: number }
    ).n;
  }

  // ── Flags ────────────────────────────────────────────────────────────────

  syncFlags(applicantId: number, derived: DerivedFlag[]): void {
    const key = (t: string, d: string) => `${t}::${d}`;
    const tx = this.db.transaction(() => {
      const existing = this.db
        .prepare("SELECT id, type, detail FROM flags WHERE applicant_id = ? AND active = 1")
        .all(applicantId) as Array<{ id: number; type: string; detail: string }>;
      const derivedKeys = new Set(derived.map((f) => key(f.type, f.detail)));
      const existingKeys = new Set(existing.map((r) => key(r.type, r.detail)));
      const deactivate = this.db.prepare("UPDATE flags SET active = 0 WHERE id = ?");
      const insert = this.db.prepare("INSERT INTO flags (applicant_id, type, detail, active) VALUES (?, ?, ?, 1)");
      for (const row of existing) {
        if (!derivedKeys.has(key(row.type, row.detail))) deactivate.run(row.id);
      }
      for (const f of derived) {
        if (!existingKeys.has(key(f.type, f.detail))) insert.run(applicantId, f.type, f.detail);
      }
    });
    tx();
  }

  activeFlags(applicantId: number): Flag[] {
    return this.db
      .prepare("SELECT * FROM flags WHERE applicant_id = ? AND active = 1 ORDER BY id")
      .all(applicantId) as Flag[];
  }

  // ── Email history (feature 4) ────────────────────────────────────────────

  insertEmail(e: Omit<EmailRecord, "id" | "attachments"> & { channel?: string; attachments?: string[] }): number {
    const res = this.db
      .prepare(
        `INSERT INTO emails (organization_id, applicant_id, message_id, thread_id, direction, from_addr, to_addr, subject, body, category, auto, channel, at, attachments)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        e.applicant_id ? this.getApplicant(e.applicant_id)?.organization_id ?? this.primaryOrganizationId() : e.organization_id ?? this.primaryOrganizationId(),
        e.applicant_id,
        e.message_id,
        e.thread_id,
        e.direction,
        e.from_addr,
        e.to_addr,
        e.subject,
        e.body,
        e.category,
        e.auto,
        e.channel ?? "email",
        e.at,
        e.attachments && e.attachments.length ? JSON.stringify(e.attachments) : ""
      );
    return Number(res.lastInsertRowid);
  }

  /** Parse the stored attachment list; tolerant of legacy empty rows. */
  parseAttachmentList(raw: string | null | undefined): string[] {
    if (!raw) return [];
    try {
      const v = JSON.parse(raw);
      return Array.isArray(v) ? v.map((x) => String(x)) : [];
    } catch {
      return [];
    }
  }

  /** Active document count per applicant — ONE query for every export. */
  documentCountsByApplicant(): Map<number, number> {
    const rows = this.db
      .prepare(
        `SELECT applicant_id AS id, COUNT(*) AS n FROM documents WHERE superseded_by IS NULL AND is_duplicate = 0 GROUP BY applicant_id`
      )
      .all() as Array<{ id: number; n: number }>;
    return new Map(rows.map((r) => [r.id, r.n]));
  }

  /** Distinct active flag types per applicant — ONE query for every export. */
  activeFlagTypesByApplicant(): Map<number, string[]> {
    const rows = this.db
      .prepare(`SELECT applicant_id AS id, type FROM flags WHERE active = 1 ORDER BY applicant_id, type`)
      .all() as Array<{ id: number; type: string }>;
    const out = new Map<number, string[]>();
    for (const r of rows) {
      const list = out.get(r.id) ?? [];
      if (!list.includes(r.type)) list.push(r.type);
      out.set(r.id, list);
    }
    return out;
  }

  emailsForApplicant(applicantId: number): EmailRecord[] {
    return this.db
      .prepare("SELECT * FROM emails WHERE applicant_id = ? ORDER BY at, id")
      .all(applicantId) as EmailRecord[];
  }

  // ── Mail window (Gmail-style): conversations grouped by thread ────────────
  /** A thread key groups a conversation; emails without a thread_id form a
   *  singleton conversation keyed by their own id. */
  static threadKeySql(alias: string): string {
    return `COALESCE(NULLIF(${alias}.thread_id, ''), 'email-' || ${alias}.id)`;
  }

  /**
   * Conversation list for the mail window: one row per thread (the latest
   * email), with message count and unread count. Scoped by case type, realm-
   * filtered by demo, optionally searched and limited to unread threads.
   * One aggregate query — no N+1.
   */
  /** Gmail folders. bin/spam are exclusive — a conversation there is hidden
   *  from every other folder until restored. */
  /** Conversations per mail-window page (round 9: All Mail is paginated, not capped). */
  static MAIL_PAGE_SIZE = 50;

  static MAIL_FOLDER_WHERE: Record<string, string> = {
    inbox: "agg.in_n > 0 AND agg.arch_n = 0 AND agg.spam_n = 0 AND agg.bin_n = 0",
    starred: "agg.star_n > 0 AND agg.spam_n = 0 AND agg.bin_n = 0",
    important: "agg.imp_n > 0 AND agg.spam_n = 0 AND agg.bin_n = 0",
    sent: "agg.out_n > 0 AND agg.spam_n = 0 AND agg.bin_n = 0",
    archive: "agg.arch_n > 0 AND agg.spam_n = 0 AND agg.bin_n = 0",
    all: "agg.spam_n = 0 AND agg.bin_n = 0",
    spam: "agg.spam_n > 0 AND agg.bin_n = 0",
    bin: "agg.bin_n > 0",
  };

  mailThreads(opts: {
    caseTypes?: string[] | null; demo?: number; q?: string; unreadOnly?: boolean; page?: number; folder?: string;
    category?: string; status?: string; priority?: string; departmentId?: number; assignedTo?: number;
    sender?: string; dateFrom?: string; dateTo?: string; hasAttachments?: boolean;
  }): Array<EmailRecord & { tkey: string; thread_n: number; unread_n: number; star_n: number; imp_n: number; arch_n: number; a_name: string | null; a_email: string | null; ref_number: string | null; case_type_code: string | null; lifecycle: string | null }> {
    // Parked case-less mail has no case type to match. It must not bypass
    // an explicitly empty staff scope and become a data leak in All Mail.
    if (isNoAccess(opts.caseTypes)) return [];
    const where: string[] = [];
    const params: unknown[] = [];
    // Round 9: case rows are realm- and case-type-scoped through the join;
    // PARKED rows (applicant_id NULL — the intake hotword gate) carry no
    // case type of their own, so they are visible to live accounts only.
    const demo = opts.demo ?? 0;
    const appConds: string[] = [];
    if (opts.demo !== undefined) { appConds.push("a.demo = ?"); params.push(opts.demo); }
    const scope = this.scopePred("a", opts.caseTypes);
    if (scope.sql) { appConds.push(scope.sql.replace(/^ AND /, "")); params.push(...scope.params); }
    const appCondSql = appConds.length ? appConds.join(" AND ") : "1=1";
    // Applicant-less mail has no demo marker: show it only in the live realm
    // of the organization that owns the connection and the stored mail row.
    const organizationId = (opts.caseTypes as ScopeTag | null | undefined)?.organizationId;
    const parked = organizationId === undefined ? "1=1" : "e.organization_id = ?";
    if (organizationId !== undefined) params.push(organizationId);
    where.push(`((e.applicant_id IS NOT NULL AND ${appCondSql}) OR (e.applicant_id IS NULL AND ${demo} = 0 AND ${parked}))`);
    if (opts.q) {
      const escaped = opts.q.replace(/[\\%_]/g, (ch) => `\\${ch}`);
      const like = `%${escaped}%`;
      where.push(`(e.subject LIKE ? ESCAPE '\\' OR e.body LIKE ? ESCAPE '\\' OR a.full_name LIKE ? ESCAPE '\\' OR a.email_address LIKE ? ESCAPE '\\' OR a.ref_number LIKE ? ESCAPE '\\')`);
      params.push(like, like, like, like, like);
    }
    if (opts.sender) {
      const escaped = opts.sender.replace(/[\\%_]/g, (ch) => `\\${ch}`);
      const like = `%${escaped}%`;
      where.push(`(e.from_addr LIKE ? ESCAPE '\\' OR a.email_address LIKE ? ESCAPE '\\' OR a.full_name LIKE ? ESCAPE '\\')`);
      params.push(like, like, like);
    }
    if (opts.category) {
      where.push(`(e.category = ? OR a.category = ?)`);
      params.push(opts.category, opts.category);
    }
    if (opts.status) {
      where.push(`a.lifecycle = ?`);
      params.push(opts.status);
    }
    if (opts.priority) {
      where.push(`a.priority = ?`);
      params.push(opts.priority);
    }
    if (opts.departmentId) {
      where.push(`(e.department_id = ? OR a.department_id = ?)`);
      params.push(opts.departmentId, opts.departmentId);
    }
    if (opts.assignedTo) {
      where.push(`a.assigned_to = ?`);
      params.push(opts.assignedTo);
    }
    if (opts.dateFrom) {
      where.push(`replace(substr(e.at, 1, 10), 'T', ' ') >= ?`);
      params.push(opts.dateFrom.slice(0, 10));
    }
    if (opts.dateTo) {
      where.push(`replace(substr(e.at, 1, 10), 'T', ' ') <= ?`);
      params.push(opts.dateTo.slice(0, 10));
    }
    if (opts.hasAttachments) {
      where.push(`e.attachments <> '' AND e.attachments <> '[]'`);
    }
    const whereSql = where.length ? "WHERE " + where.join(" AND ") : "";
    const folder = Repo.MAIL_FOLDER_WHERE[opts.folder ?? "inbox"] ?? Repo.MAIL_FOLDER_WHERE.inbox;
    const unreadOnly = opts.unreadOnly ? " AND agg.unread_n > 0" : "";
    const sql = `
      WITH keyed AS (
        SELECT e.*, COALESCE(NULLIF(e.thread_id, ''), 'email-' || e.id) AS tkey,
               a.full_name AS a_name, a.email_address AS a_email, a.ref_number AS ref_number,
               a.case_type_code AS case_type_code, a.lifecycle AS lifecycle
        FROM emails e LEFT JOIN applicants a ON a.id = e.applicant_id
        ${whereSql}
      ),
      agg AS (
        SELECT tkey, MAX(id) AS last_id, MAX(at) AS last_at, COUNT(*) AS n,
               SUM(CASE WHEN direction = 'in' THEN 1 ELSE 0 END) AS in_n,
               SUM(CASE WHEN direction = 'out' THEN 1 ELSE 0 END) AS out_n,
               SUM(CASE WHEN direction = 'in' AND read = 0 THEN 1 ELSE 0 END) AS unread_n,
               SUM(CASE WHEN labels LIKE '%"starred"%' THEN 1 ELSE 0 END) AS star_n,
               SUM(CASE WHEN labels LIKE '%"important"%' THEN 1 ELSE 0 END) AS imp_n,
               SUM(CASE WHEN labels LIKE '%"archived"%' THEN 1 ELSE 0 END) AS arch_n,
               SUM(CASE WHEN labels LIKE '%"spam"%' THEN 1 ELSE 0 END) AS spam_n,
               SUM(CASE WHEN labels LIKE '%"bin"%' THEN 1 ELSE 0 END) AS bin_n
        FROM keyed GROUP BY tkey
      )
      SELECT k.*, agg.n AS thread_n, agg.unread_n AS unread_n, agg.star_n AS star_n, agg.imp_n AS imp_n, agg.arch_n AS arch_n
      FROM agg JOIN keyed k ON k.id = agg.last_id
      WHERE ${folder}${unreadOnly}
      ORDER BY agg.last_at DESC, k.id DESC
      LIMIT ${Repo.MAIL_PAGE_SIZE} OFFSET ${(Math.max(1, Math.floor(opts.page ?? 1)) - 1) * Repo.MAIL_PAGE_SIZE}`;
    return this.db.prepare(sql).all(...params) as never[];
  }

  /** Every email in one conversation, oldest first. */
  emailsForThread(tkey: string, organizationId = this.primaryOrganizationId()): EmailRecord[] {
    return this.db
      .prepare(`SELECT e.* FROM emails e WHERE ${Repo.threadKeySql("e")} = ? AND e.organization_id = ? ORDER BY e.at, e.id`)
      .all(tkey, organizationId) as EmailRecord[];
  }

  /** Opening a conversation reads its incoming mail. */
  markThreadRead(tkey: string, organizationId = this.primaryOrganizationId()): void {
    this.db
      .prepare(`UPDATE emails SET read = 1 WHERE direction = 'in' AND ${Repo.threadKeySql("emails")} = ? AND organization_id = ?`)
      .run(tkey, organizationId);
  }

  /** Marking a conversation unread returns it to the Unread filter. */
  markThreadUnread(tkey: string, organizationId = this.primaryOrganizationId()): void {
    this.db
      .prepare(`UPDATE emails SET read = 0 WHERE direction = 'in' AND ${Repo.threadKeySql("emails")} = ? AND organization_id = ?`)
      .run(tkey, organizationId);
  }

  /** Sidebar counts per folder (conversations), one aggregate query. */
  mailFolderCounts(opts: { caseTypes?: string[] | null; demo?: number }): Record<string, number> {
    if (isNoAccess(opts.caseTypes)) {
      return Object.fromEntries(Object.keys(Repo.MAIL_FOLDER_WHERE).map((folder) => [folder, 0]));
    }
    const where: string[] = [];
    const params: unknown[] = [];
    // Round 9: same realm rule as mailThreads — parked (applicant-less)
    // mail counts for live accounts only.
    const demo = opts.demo ?? 0;
    const appConds: string[] = [];
    if (opts.demo !== undefined) { appConds.push("a.demo = ?"); params.push(opts.demo); }
    const scope = this.scopePred("a", opts.caseTypes);
    if (scope.sql) { appConds.push(scope.sql.replace(/^ AND /, "")); params.push(...scope.params); }
    const appCondSql = appConds.length ? appConds.join(" AND ") : "1=1";
    // Applicant-less mail has no demo marker: show it only in the live realm
    // of the organization that owns the connection and the stored mail row.
    const organizationId = (opts.caseTypes as ScopeTag | null | undefined)?.organizationId;
    const parked = organizationId === undefined ? "1=1" : "e.organization_id = ?";
    if (organizationId !== undefined) params.push(organizationId);
    where.push(`((e.applicant_id IS NOT NULL AND ${appCondSql}) OR (e.applicant_id IS NULL AND ${demo} = 0 AND ${parked}))`);
    const whereSql = where.length ? "WHERE " + where.join(" AND ") : "";
    const row = this.db.prepare(`
      WITH keyed AS (
        SELECT e.direction, e.read, e.labels,
               COALESCE(NULLIF(e.thread_id, ''), 'email-' || e.id) AS tkey
        FROM emails e LEFT JOIN applicants a ON a.id = e.applicant_id
        ${whereSql}
      ),
      agg AS (
        SELECT tkey,
               SUM(CASE WHEN direction = 'in' THEN 1 ELSE 0 END) AS in_n,
               SUM(CASE WHEN direction = 'out' THEN 1 ELSE 0 END) AS out_n,
               SUM(CASE WHEN direction = 'in' AND read = 0 THEN 1 ELSE 0 END) AS unread_n,
               SUM(CASE WHEN labels LIKE '%"starred"%' THEN 1 ELSE 0 END) AS star_n,
               SUM(CASE WHEN labels LIKE '%"important"%' THEN 1 ELSE 0 END) AS imp_n,
               SUM(CASE WHEN labels LIKE '%"archived"%' THEN 1 ELSE 0 END) AS arch_n,
               SUM(CASE WHEN labels LIKE '%"spam"%' THEN 1 ELSE 0 END) AS spam_n,
               SUM(CASE WHEN labels LIKE '%"bin"%' THEN 1 ELSE 0 END) AS bin_n
        FROM keyed GROUP BY tkey
      )
      SELECT
        SUM(CASE WHEN in_n > 0 AND arch_n = 0 AND spam_n = 0 AND bin_n = 0 THEN 1 ELSE 0 END) AS inbox,
        SUM(CASE WHEN in_n > 0 AND arch_n = 0 AND spam_n = 0 AND bin_n = 0 AND unread_n > 0 THEN 1 ELSE 0 END) AS unread,
        SUM(CASE WHEN star_n > 0 AND spam_n = 0 AND bin_n = 0 THEN 1 ELSE 0 END) AS starred,
        SUM(CASE WHEN imp_n > 0 AND spam_n = 0 AND bin_n = 0 THEN 1 ELSE 0 END) AS important,
        SUM(CASE WHEN out_n > 0 AND spam_n = 0 AND bin_n = 0 THEN 1 ELSE 0 END) AS sent,
        SUM(CASE WHEN arch_n > 0 AND spam_n = 0 AND bin_n = 0 THEN 1 ELSE 0 END) AS archive,
        SUM(CASE WHEN spam_n = 0 AND bin_n = 0 THEN 1 ELSE 0 END) AS all_mail,
        SUM(CASE WHEN spam_n > 0 AND bin_n = 0 THEN 1 ELSE 0 END) AS spam,
        SUM(CASE WHEN bin_n > 0 THEN 1 ELSE 0 END) AS bin
      FROM agg`).get(...params) as Record<string, number>;
    return { inbox: row.inbox ?? 0, unread: row.unread ?? 0, starred: row.starred ?? 0, important: row.important ?? 0, sent: row.sent ?? 0, archive: row.archive ?? 0, all: row.all_mail ?? 0, spam: row.spam ?? 0, bin: row.bin ?? 0 };
  }

  /**
   * Apply/remove a label on every message of a conversation (gmail semantics:
   * labels live on the conversation). Restore = strip bin, spam AND archived
   * so the conversation lands back in Inbox/Sent exactly where it came from.
   */
  setThreadLabel(tkey: string, label: string, on: boolean, organizationId = this.primaryOrganizationId()): void {
    const rows = this.emailsForThread(tkey, organizationId);
    const update = this.db.prepare("UPDATE emails SET labels = ? WHERE id = ?");
    for (const e of rows) {
      let arr: string[] = [];
      try { arr = JSON.parse(e.labels || "[]") as string[]; } catch { arr = []; }
      const set = new Set(arr.filter((x) => typeof x === "string"));
      if (label === "restore") { set.delete("bin"); set.delete("spam"); set.delete("archived"); }
      else if (on) set.add(label);
      else set.delete(label);
      update.run(JSON.stringify([...set].sort()), e.id);
    }
  }

  /** Aggregate label state of a conversation (any message labelled = labelled). */
  threadLabelState(tkey: string, organizationId = this.primaryOrganizationId()): { starred: boolean; important: boolean; archived: boolean; spam: boolean; bin: boolean } {
    const rows = this.emailsForThread(tkey, organizationId);
    const has = (l: string) => rows.some((e) => (e.labels || "").includes(`"${l}"`));
    return { starred: has("starred"), important: has("important"), archived: has("archived"), spam: has("spam"), bin: has("bin") };
  }

  /** Revoke every active session for a staff account within an organization. */
  revokeAllSessionsForStaff(staffId: number, organizationId: number): number {
    return this.db.prepare(
      `DELETE FROM sessions WHERE staff_id IN (SELECT id FROM staff_users WHERE id = ? AND COALESCE(organization_id, 1) = ?)`
    ).run(staffId, organizationId).changes;
  }

  /** Revoke every active session for a username within an organization (safe for admin UI without exposing tokens). */
  revokeSessionsByUsername(username: string, organizationId: number): number {
    return this.db.prepare(
      `DELETE FROM sessions WHERE staff_id IN (SELECT id FROM staff_users WHERE lower(username) = lower(?) AND COALESCE(organization_id, 1) = ?)`
    ).run(username, organizationId).changes;
  }

  // ── Staff users & sessions (features 31, 32) ─────────────────────────────

  /**
   * H-2: the account belongs to a REAL tenant — never a hard-coded one.
   * `organizationId` defaults to 1 for the first-run admin (the only case
   * where no tenant exists yet), but every staff-adding route passes the
   * acting administrator's own organization.
   */
  createStaff(username: string, displayName: string, passwordHash: string, role: string, demo = false, organizationId = 1): void {
    this.db
      .prepare(
        "INSERT INTO staff_users (username, display_name, password_hash, role, demo, organization_id) VALUES (?,?,?,?,?,?)"
      )
      .run(username, displayName, passwordHash, role, demo ? 1 : 0, organizationId);
  }

  createStaffAndReturn(
    username: string,
    displayName: string,
    passwordHash: string,
    role: "admin" | "user" = "user",
    organizationId = 1
  ): StaffUser {
    this.createStaff(username, displayName, passwordHash, role, false, organizationId);
    return this.getStaffByUsername(username)!;
  }

  // ── PPR P1-8: fine-grained automation permissions ───────────────────────
  // The four actions that used to hide behind the admin/user role split are
  // distinct permissions now. Admins implicitly hold all four; other staff
  // hold exactly what is granted, defaulting to the two sending-related ones
  // (sending replies and approving automation were always staff work).

  permissionsFor(staffId: number): string[] {
    return (this.db.prepare("SELECT permission FROM staff_permissions WHERE staff_id = ?").all(staffId) as Array<{ permission: string }>).map((r) => r.permission);
  }

  setPermissions(staffId: number, permissions: string[]): void {
    this.db.prepare("DELETE FROM staff_permissions WHERE staff_id = ?").run(staffId);
    const insert = this.db.prepare("INSERT OR IGNORE INTO staff_permissions (staff_id, permission) VALUES (?, ?)");
    for (const p of permissions) {
      if (PERMISSIONS.includes(p as Permission)) insert.run(staffId, p);
    }
  }

  hasPermission(staffId: number, permission: Permission): boolean {
    const staff = this.getStaff(staffId);
    if (!staff) return false;
    if (staff.role === "admin") return true;
    const rows = this.db.prepare("SELECT COUNT(*) AS n FROM staff_permissions WHERE staff_id = ?").get(staffId) as { n: number };
    if (rows.n > 0) {
      return (this.db.prepare("SELECT 1 FROM staff_permissions WHERE staff_id = ? AND permission = ?").get(staffId, permission)) !== undefined;
    }
    // No explicit grants yet: the historical default — regular staff may
    // send replies and approve automation; publishing rules and recording
    // outcomes need an explicit grant.
    return permission === "send_automated" || permission === "approve_automation";
  }

  /** Rename an account (e.g. giving the demo admin a human name). */
  setStaffDisplayName(id: number, displayName: string): void {
    this.db.prepare("UPDATE staff_users SET display_name = ? WHERE id = ?").run(displayName, id);
  }

  /**
   * M-2: usernames have one canonical case (lowercase, see util/username.ts)
   * and are matched case-insensitively, so an account created before the rule
   * still resolves whichever way it is typed.
   */
  getStaffByUsername(username: string): (StaffUser & { password_hash: string }) | undefined {
    return this.db
      .prepare("SELECT id, username, display_name, password_hash, role, active, demo, organization_id, is_platform_admin FROM staff_users WHERE username = ? COLLATE NOCASE")
      .get(username) as never;
  }

  getStaff(id: number): StaffUser | undefined {
    return this.db
      .prepare("SELECT id, username, display_name, role, active, demo, organization_id, is_platform_admin FROM staff_users WHERE id = ?")
      .get(id) as StaffUser | undefined;
  }

  /**
   * Is this staff member a PLATFORM OWNER — someone who manages the service and
   * its customer provisioning, as opposed to an administrator of one customer's
   * workspace?
   *
   * The test is deliberately narrow and deliberately not `role === "admin"`:
   * the account must (a) be an administrator, (b) belong to the platform-owner
   * tenant — the head office named by `primary_organization_id` (organization 1
   * on an installation that never named one), and (c) not be a demo account.
   * A customer administrator, and any subscription they hold, fails (b).
   */
  isPlatformOwner(staff: { id: number; role: string; organization_id?: number | null; demo?: number } | null | undefined): boolean {
    if (!staff || staff.role !== "admin") return false;
    if ((staff.demo ?? 0) === 1) return false;
    const home = this.getStaff(staff.id)?.organization_id ?? staff.organization_id ?? null;
    if (home === null) return false;
    // The head-office tenant has to be NAMED. `primary_organization_id` has a
    // read-side default of 1 so pre-tenant installations keep working, but that
    // default must NOT confer platform powers: on a fresh multi-tenant install
    // it would hand the first customer's administrator the whole installation.
    // Until an operator names the head office (or grants the operator role
    // explicitly), there is no platform owner — which is the safe answer.
    const named = this.getSetting("primary_organization_id", "").trim();
    if (!named) return false;
    const ownerTenant = Number(named);
    if (!Number.isSafeInteger(ownerTenant) || ownerTenant < 1) return false;
    return Number(home) === ownerTenant;
  }

  listStaff(organizationId?: number): StaffUser[] {
    const sql = organizationId === undefined
      ? "SELECT id, username, display_name, role, active, demo, organization_id, is_platform_admin FROM staff_users ORDER BY id"
      : "SELECT id, username, display_name, role, active, demo, organization_id, is_platform_admin FROM staff_users WHERE COALESCE(organization_id, 1) = ? ORDER BY id";
    return (organizationId === undefined
      ? this.db.prepare(sql).all()
      : this.db.prepare(sql).all(organizationId)) as StaffUser[];
  }

  /**
   * H-3: cross-tenant guard. Resolve a staff id ONLY when the account belongs
   * to the acting administrator's organization — the single entry point every
   * /staff/* route uses before acting on a target id.
   */
  staffInOrganization(staffId: number, organizationId: number): StaffUser | undefined {
    const staff = this.getStaff(staffId);
    if (!staff) return undefined;
    return (staff.organization_id ?? 1) === organizationId ? staff : undefined;
  }

  setStaffUsername(id: number, username: string): void {
    this.db.prepare("UPDATE staff_users SET username = ? WHERE id = ?").run(username, id);
  }

  setStaffPassword(id: number, passwordHash: string): void {
    this.db.prepare("UPDATE staff_users SET password_hash = ? WHERE id = ?").run(passwordHash, id);
  }

  setStaffActive(id: number, active: boolean): void {
    this.db.prepare("UPDATE staff_users SET active = ? WHERE id = ?").run(active ? 1 : 0, id);
  }

  createSession(staffId: number): { token: string; csrf: string; expiresAt: string } {
    // Expired rows were previously only purged at boot; purge on every login so
    // the table can't grow without bound on a long-running server.
    this.purgeExpiredSessions();
    const token = crypto.randomBytes(32).toString("hex");
    const csrf = crypto.randomBytes(16).toString("hex");
    const expiresAt = new Date(Date.now() + 8 * 3600_000).toISOString();
    this.db
      .prepare("INSERT INTO sessions (token, staff_id, csrf, expires_at) VALUES (?,?,?,?)")
      .run(token, staffId, csrf, expiresAt);
    return { token, csrf, expiresAt };
  }

  getSession(token: string): { staff: StaffUser; csrf: string } | undefined {
    const row = this.db
      .prepare(
        `SELECT s.csrf AS csrf, s.expires_at AS expires_at, u.id AS id, u.username AS username,
                u.display_name AS display_name, u.role AS role, u.active AS active, u.demo AS demo,
                u.organization_id AS organization_id, u.active_organization_id AS active_organization_id,
                u.is_platform_admin AS is_platform_admin
         FROM sessions s JOIN staff_users u ON u.id = s.staff_id
         WHERE s.token = ?`
      )
      .get(token) as any;
    if (!row) return undefined;
    if (new Date(row.expires_at).getTime() < Date.now() || row.active !== 1) return undefined;
    return {
      csrf: row.csrf,
      staff: (() => {
        const home = row.organization_id ?? null;
        const isPlatformOwner = this.isPlatformOwner({
          id: row.id, role: row.role, organization_id: home, demo: row.demo,
        });
        // Switching between customer workspaces is platform power: it is how the
        // service is administered, not something a customer's own administrator
        // does on a subscription. An explicitly granted operator can switch too.
        const canSwitch = isPlatformOwner || row.is_platform_admin === 1;
        const active = canSwitch && row.active_organization_id && this.getOrganization(row.active_organization_id) ? row.active_organization_id : home;
        return {
          id: row.id, username: row.username, display_name: row.display_name, role: row.role, active: row.active, demo: row.demo,
          organization_id: active, can_switch_org: canSwitch, is_platform_owner: isPlatformOwner,
          is_platform_admin: row.is_platform_admin === 1,
        };
      })(),
    };
  }

  deleteSession(token: string): void {
    this.db.prepare("DELETE FROM sessions WHERE token = ?").run(token);
  }

  /**
   * One-time admin-issued password reset codes (forgot password).
   *
   * The code is shown exactly ONCE, in the issuing admin's response body
   * (never a URL — no history/referrer leakage), and travels out-of-band
   * to the member. It is valid until `expires_at`, is revoked the moment a
   * newer code is issued for the same member, and is consumed exactly once
   * by the public reset route.
   */
  issueResetCode(staffId: number, issuedBy: string, ttlMs = 30 * 60_000): string {
    // No 0/O/1/I — codes get read over the phone and typed from WhatsApp.
    const alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
    let code = "";
    for (;;) {
      code = Array.from(crypto.randomBytes(10)).map((b) => alphabet[b % alphabet.length]).join("");
      if (!this.db.prepare("SELECT 1 FROM password_reset_codes WHERE code = ?").get(code)) break;
    }
    const now = new Date().toISOString();
    this.db
      .transaction(() => {
        this.db
          .prepare("UPDATE password_reset_codes SET revoked_at = ? WHERE staff_id = ? AND used_at IS NULL AND revoked_at IS NULL")
          .run(now, staffId);
        this.db
          .prepare("INSERT INTO password_reset_codes (code, staff_id, issued_by, expires_at) VALUES (?,?,?,?)")
          .run(code, staffId, issuedBy, new Date(Date.now() + ttlMs).toISOString());
      })();
    return code;
  }

  /**
   * Atomically consume a code — scoped to the member it was issued for.
   * Returns that member id on success, or null when the code is unknown,
   * revoked, expired, already used, or belongs to a DIFFERENT member. The
   * single UPDATE is the point of claim, so two racing redemptions can't
   * both win, and a submission that pairs a valid code with the wrong
   * (existing) username cannot burn the owner's one-time code: the member
   * check happens inside the claim, not after it.
   */
  consumeResetCode(code: string, staffId: number): number | null {
    const trimmed = code.trim().toUpperCase();
    const now = new Date().toISOString();
    const r = this.db
      .prepare("UPDATE password_reset_codes SET used_at = ? WHERE code = ? AND staff_id = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?")
      .run(now, trimmed, staffId, now);
    if (Number(r.changes) === 0) return null;
    return staffId;
  }

  /** End every live session of a member (always run after their password changes). */
  /** End a member's sessions. `exceptToken` keeps one session alive — used by
   *  the self-service password change, which must end every OTHER session
   *  (a password change is the remedy when a token may be compromised)
   *  without logging out the member who just made the change. */
  purgeStaffSessions(staffId: number, exceptToken?: string): number {
    const r = exceptToken
      ? this.db.prepare("DELETE FROM sessions WHERE staff_id = ? AND token <> ?").run(staffId, exceptToken)
      : this.db.prepare("DELETE FROM sessions WHERE staff_id = ?").run(staffId);
    return Number(r.changes);
  }

  /** End every session belonging to one institution (suspension, incident). */
  purgeOrganizationSessions(organizationId: number): number {
    const r = this.db
      .prepare("DELETE FROM sessions WHERE staff_id IN (SELECT id FROM staff_users WHERE COALESCE(organization_id, 1) = ?)")
      .run(organizationId);
    return Number(r.changes);
  }

  purgeExpiredSessions(): void {
    this.db.prepare("DELETE FROM sessions WHERE expires_at < ?").run(new Date().toISOString());
  }

  // ── Notes (feature 34) ───────────────────────────────────────────────────

  addNote(applicantId: number, staffId: number | null, body: string): void {
    this.db.prepare("INSERT INTO notes (applicant_id, staff_id, body) VALUES (?,?,?)").run(applicantId, staffId, body);
  }

  notesForApplicant(applicantId: number): Array<{ id: number; body: string; at: string; display_name: string | null }> {
    return this.db
      .prepare(
        `SELECT n.id, n.body, n.at, u.display_name FROM notes n
         LEFT JOIN staff_users u ON u.id = n.staff_id
         WHERE n.applicant_id = ? ORDER BY n.id DESC`
      )
      .all(applicantId) as never[];
  }

  // ── Templates (feature 35) ───────────────────────────────────────────────

  getTemplate(key: string, organizationId = 1, caseTypeId?: number): { key: string; name: string; subject: string; body: string; include_banner: number; attach_pack: string; case_type_id: number } | undefined {
    // PPR P0-6 precedence: the profile's own row → organization-wide row →
    // the shared legacy store. A template key is not a
    // closed enum — any key a profile needs can exist and shadow freely.
    const rows = this.db.prepare(
      "SELECT key, name, subject, body, include_banner, attach_pack, case_type_id FROM organization_templates WHERE organization_id = ? AND key = ?"
    ).all(organizationId, key) as never[];
    const typed = rows as Array<{ case_type_id: number }>;
    // case_type_id = 0 → organization-wide; > 0 → ONLY that profile's cases.
    // An explicit caseTypeId never picks up another profile's template.
    const scoped = caseTypeId !== undefined
      ? typed.find((r) => r.case_type_id === caseTypeId) ?? typed.find((r) => r.case_type_id === 0)
      : typed[0];
    if (scoped) return scoped as never;
    const legacy = this.db.prepare(
      "SELECT key, name, subject, body, include_banner, attach_pack, 0 AS case_type_id FROM templates WHERE key = ? AND COALESCE(organization_id, 1) = ?"
    ).get(key, organizationId) as never;
    return legacy ?? undefined;
  }

  listTemplates(organizationId = 1): Array<{ key: string; name: string; subject: string; body: string; include_banner: number; attach_pack: string; case_type_id: number }> {
    const owned = this.db.prepare("SELECT key, name, subject, body, include_banner, attach_pack, case_type_id FROM organization_templates WHERE organization_id = ? ORDER BY key").all(organizationId) as any[];
    const legacy = this.db.prepare("SELECT key, name, subject, body, include_banner, attach_pack, 0 AS case_type_id FROM templates WHERE COALESCE(organization_id, 1) = ? ORDER BY key").all(organizationId) as any[];
    const byKey = new Map([...legacy, ...owned].map((row: any) => [row.key, row]));
    return [...byKey.values()] as never[];
  }

  /** PPR P0-6: the profile's own default, captured when the template was
   *  created — "Reset to default" restores exactly this, never someone
   *  else's wording. */
  templateDefaultSnapshot(key: string, organizationId = 1): { name: string; subject: string; body: string; include_banner: number; attach_pack: string } | null {
    const row = (this.db.prepare("SELECT default_snapshot FROM organization_templates WHERE organization_id = ? AND key = ?").get(organizationId, key)
      ?? this.db.prepare("SELECT default_snapshot FROM templates WHERE key = ? AND COALESCE(organization_id, 1) = ?").get(key, organizationId)) as { default_snapshot: string | null } | undefined;
    if (!row?.default_snapshot) return null;
    try { return JSON.parse(row.default_snapshot); } catch { return null; }
  }

  /** OR-7: attachPack names one of the organization's attachment sets ("none"
   *  for no attachments). PPR P0-6: caseTypeId binds the template to one
   *  workflow profile (0 = organization-wide); the default snapshot is
   *  captured at creation and never rewritten by later edits. */
  upsertTemplate(key: string, name: string, subject: string, body: string, includeBanner?: boolean, attachPack?: string, organizationId = 1, caseTypeId = 0): void {
    // PPR P0-5 (E3 close): a template may attach NOTHING or one of the
    // organization's OWN attachment sets — validated here at the repo level,
    // not just in one route. Unknown refs fail loudly; nothing is silently
    // coerced, and no privileged pack vocabulary exists to abuse.
    let pack: string | null = null;
    if (attachPack !== undefined) {
      pack = attachPack.trim() || "none";
      if (pack !== "none") {
        const set = pack.startsWith("set:") ? this.getAttachmentSet(Number(pack.slice(4))) : this.attachmentSetByName(organizationId, pack);
        if (!set || set.organization_id !== organizationId) {
          throw new Error(`Unknown attachment set '${attachPack}' for organization ${organizationId}`);
        }
        pack = set.name;
      }
    }
    const bannerVal = includeBanner === undefined ? 1 : includeBanner ? 1 : 0;
    const snapshot = JSON.stringify({ name, subject, body, include_banner: bannerVal, attach_pack: pack ?? "none" });
    const current = this.getTemplate(key, organizationId, caseTypeId);
    // All new writes use the organization-owned store, including organization
    // 1. A legacy fallback may still supply `current` while an old database is
    // transitioning; preserve its original default snapshot on that first
    // modern write rather than redefining the administrator's edit as default.
    const priorDefault = this.templateDefaultSnapshot(key, organizationId);
    const initialSnapshot = priorDefault ? JSON.stringify(priorDefault) : snapshot;
    this.db.prepare(
      `INSERT INTO organization_templates (organization_id, key, name, subject, body, include_banner, attach_pack, case_type_id, default_snapshot) VALUES (?,?,?,?,?,?,?,?,?)
       ON CONFLICT(organization_id, key) DO UPDATE SET name=excluded.name, subject=excluded.subject, body=excluded.body,
         include_banner=COALESCE(?, organization_templates.include_banner), attach_pack=COALESCE(?, organization_templates.attach_pack),
         case_type_id=excluded.case_type_id, updated_at=datetime('now')`
    ).run(organizationId, key, name, subject, body, includeBanner === undefined ? current?.include_banner ?? 1 : bannerVal,
      pack ?? current?.attach_pack ?? "none", caseTypeId, initialSnapshot,
      includeBanner === undefined ? null : bannerVal, pack);
  }

  setTemplateBanner(key: string, include: boolean, organizationId = 1): void {
    const current = this.getTemplate(key, organizationId);
    if (!current) return;
    this.upsertTemplate(
      current.key,
      current.name,
      current.subject,
      current.body,
      include,
      current.attach_pack,
      organizationId,
      current.case_type_id
    );
  }

  // ── Organization mailbox connections ────────────────────────────────────
  //
  // Each organization owns its own mailbox connection end to end: credentials,
  // the OAuth grant, the pause flag, the sync clock and the last error. Every
  // operation names its organization, and none of them can read or write a
  // different tenant's row.

  /** The connection row for one organization, or null when it has none. */
  /**
   * This organization's mailbox connection, or null.
   *
   * An organization that does not exist yet (a fresh install's first-run pages,
   * where the acting tenant is notional) has no connection — it must not throw,
   * because reading it is how the console decides whether to warn that mail is
   * not connected. Writes still refuse an unknown organization.
   */
  getMailConnection(organizationId: number): MailConnection | null {
    const id = Number(organizationId);
    if (Number.isInteger(id) && id > 0 && !this.getOrganization(id)) return null;
    const owner = this.requireOrganizationId(organizationId, "getMailConnection");
    const row = this.db.prepare("SELECT * FROM organization_mail_connections WHERE organization_id = ?").get(owner) as MailConnection | undefined;
    return row ? openMailSecrets(row) : null;
  }

  /** Organizations that currently hold a connection (connected or paused).
   * A corrupt ciphertext is isolated to its tenant: record a safe local error,
   * return that row without usable credentials, and let callers continue with
   * every other organization's connection. */
  listMailConnections(): MailConnection[] {
    const rows = this.db.prepare("SELECT * FROM organization_mail_connections ORDER BY organization_id").all() as MailConnection[];
    return rows.map((row) => {
      try {
        return openMailSecrets(row);
      } catch {
        const at = nowIso();
        const error = "Stored Gmail credentials could not be decrypted; check SECRETS_ENCRYPTION_KEY.";
        this.recordMailSync(row.organization_id, row.generation, { at, error });
        if (row.last_sync_error !== error) {
          this.audit(null, "system", "mail_connection_decryption_failed", `organization ${row.organization_id}: stored credentials could not be decrypted`);
        }
        // Ciphertext is never returned to runtime consumers as though it were
        // plaintext; the empty token makes this row ineligible for polling.
        return {
          ...row,
          client_secret: "",
          refresh_token: "",
          last_sync_attempt_at: at,
          last_sync_error: error,
          last_sync_error_at: at,
        };
      }
    });
  }

  /** Keep the compatibility billing registry transactionally mirrored from the
   * authoritative lifecycle row; billing usage itself reads the lifecycle. */
  private synchronizeMailboxBillingMirror(organizationId: number): void {
    const row = this.db.prepare(`SELECT address, client_id, client_secret, refresh_token, lifecycle_state FROM organization_mail_connections WHERE organization_id=?`)
      .get(organizationId) as { address: string; client_id: string; client_secret: string; refresh_token: string; lifecycle_state: string } | undefined;
    this.db.prepare("UPDATE organization_mailbox_connections SET active=0, disconnected_at=COALESCE(disconnected_at, datetime('now')) WHERE organization_id=? AND active=1").run(organizationId);
    if (!row || row.lifecycle_state !== "connected" || !row.address.trim() || !row.client_id.trim()
      || !(row.client_secret.trim() || process.env.GOOGLE_CLIENT_SECRET?.trim() || process.env.GMAIL_OAUTH_CLIENT_SECRET?.trim())
      || !row.refresh_token.trim()) return;
    this.db.prepare(`INSERT INTO organization_mailbox_connections (organization_id,mailbox_address,active,connected_at,disconnected_at)
      VALUES (?,?,1,datetime('now'),NULL) ON CONFLICT(organization_id,mailbox_address) DO UPDATE SET active=1, connected_at=datetime('now'), disconnected_at=NULL`)
      .run(organizationId, row.address.trim().toLowerCase());
  }

  /**
   * Save the parts of a connection an administrator typed. Only the named
   * organization's row is written; a blank secret field keeps the stored value
   * (the console never renders one back to be re-submitted).
   */
  saveMailConnection(
    organizationId: number,
    input: {
      address?: string | null;
      clientId?: string | null;
      clientSecret?: string | null;
      refreshToken?: string | null;
      publicBaseUrl?: string | null;
      disabled?: string | null;
      lifecycleState?: MailConnection["lifecycle_state"];
      grantedScopes?: string | null;
      verifiedAt?: string | null;
      lifecycleReason?: string | null;
    }
  ): MailConnection {
    const owner = this.requireOrganizationId(organizationId, "saveMailConnection");
    return this.db.transaction(() => {
    const existing = this.getMailConnection(owner);
    const pick = (next: string | null | undefined, current: string): string =>
      next === undefined || next === null ? current : next.trim();
    const address = pick(input.address, existing?.address ?? "");
    // The address is the tenant's intake mailbox. Refuse an obviously invalid
    // one here, at the boundary that owns it, rather than at send time.
    if (address && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(address)) {
      throw new Error("The mailbox address is not a valid email address");
    }
    const refreshToken = pick(input.refreshToken, existing?.refresh_token ?? "");
    const clientId = pick(input.clientId, existing?.client_id ?? "");
    const clientSecretValue = pick(input.clientSecret, existing?.client_secret ?? "");
    const credentialIdentityChanged = Boolean(existing && (
      address.toLowerCase() !== existing.address.trim().toLowerCase() || clientId !== existing.client_id
      || clientSecretValue !== existing.client_secret || refreshToken !== existing.refresh_token
    ));
    // A complete credential tuple is not proof that Google verified the
    // mailbox identity or granted the required scopes. Only the OAuth callback
    // lifecycle transition may opt a fresh row into `connected`; direct/env
    // saves remain unverified until that provider check succeeds.
    const lifecycleState = input.lifecycleState ?? (existing
      ? existing.lifecycle_state === "connected" && credentialIdentityChanged ? "needs_verification" : existing.lifecycle_state
      : "needs_verification");
    const grantedScopes = input.grantedScopes === undefined
      ? credentialIdentityChanged ? "" : existing?.granted_scopes ?? ""
      : input.grantedScopes;
    const verifiedAt = input.verifiedAt === undefined
      ? credentialIdentityChanged ? null : existing?.verified_at ?? null
      : input.verifiedAt;
    const lifecycleReason = input.lifecycleReason === undefined
      ? credentialIdentityChanged ? "credentials_changed_require_google_verification" : existing?.lifecycle_reason ?? "verification_required"
      : input.lifecycleReason;
    const claimHash = (kind: "address" | "refresh_token", value: string): string => crypto.createHash("sha256")
      .update(`gmail-connection-claim-v1:${kind}:${kind === "address" ? value.trim().toLowerCase() : value}`)
      .digest("hex");
    const claimOwner = (kind: "address" | "refresh_token", value: string): number | undefined => {
      if (!value) return undefined;
      return (this.db.prepare(`SELECT organization_id FROM organization_mail_connection_claims WHERE claim_type=? AND claim_hash=?`)
        .get(kind, claimHash(kind, value)) as { organization_id: number } | undefined)?.organization_id;
    };
    const nextAddressOwner = claimOwner("address", address);
    const nextTokenOwner = claimOwner("refresh_token", refreshToken);
    if (nextAddressOwner !== undefined && nextAddressOwner !== owner) throw new MailConnectionOwnershipError("address");
    if (nextTokenOwner !== undefined && nextTokenOwner !== owner) throw new MailConnectionOwnershipError("refresh_token");
    // Mailbox identity and the grant are global ownership keys. Never permit
    // a tenant to adopt another tenant's address or refresh token, including
    // through the manual-credential route.
    const owners = this.listMailConnections().filter((row) => row.organization_id !== owner);
    if (address && owners.some((row) => row.address.trim().toLowerCase() === address.toLowerCase())) {
      throw new MailConnectionOwnershipError("address");
    }
    if (refreshToken && owners.some((row) => row.refresh_token === refreshToken)) {
      throw new MailConnectionOwnershipError("refresh_token");
    }
    this.db.prepare(`INSERT INTO organization_mail_connections
        (organization_id, address, client_id, client_secret, refresh_token, public_base_url, disabled, connected_at, generation, lifecycle_state, granted_scopes, verified_at, lifecycle_reason, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, datetime('now'))
      ON CONFLICT(organization_id) DO UPDATE SET
        address = excluded.address,
        client_id = excluded.client_id,
        client_secret = excluded.client_secret,
        refresh_token = excluded.refresh_token,
        public_base_url = excluded.public_base_url,
        disabled = excluded.disabled,
        connected_at = COALESCE(organization_mail_connections.connected_at, excluded.connected_at),
        lifecycle_state = excluded.lifecycle_state,
        granted_scopes = excluded.granted_scopes,
        verified_at = excluded.verified_at,
        lifecycle_reason = excluded.lifecycle_reason,
        -- Credential changes start a new generation: a poll already in flight
        -- under the previous credentials is stale news, not this row's state.
        generation = organization_mail_connections.generation + 1,
        updated_at = datetime('now')`)
      .run(owner, address, clientId,
        // A provided secret is encrypted here or the write fails; an omitted
        // one keeps the ciphertext that is already stored.
        sealMailSecret(clientSecretValue, ""),
        sealMailSecret(refreshToken, ""),
        pick(input.publicBaseUrl, existing?.public_base_url ?? ""),
        input.disabled === undefined || input.disabled === null ? existing?.disabled ?? "" : input.disabled.trim(),
        existing?.connected_at ?? nowIso(),
        lifecycleState,
        grantedScopes,
        verifiedAt,
        lifecycleReason);
    const storeClaim = (kind: "address" | "refresh_token", value: string) => {
      if (value.trim()) this.db.prepare(`INSERT OR IGNORE INTO organization_mail_connection_claims (claim_type,claim_hash,organization_id)
        VALUES (?,?,?)`).run(kind, claimHash(kind, value), owner);
    };
    // Ownership is durable across replacement and verification: typed or
    // otherwise unverified credentials still reserve the previous tenant's
    // address/token fingerprints, just like a verified grant. This prevents a
    // second tenant adopting them after the first tenant changes credentials.
    if (existing) {
      storeClaim("address", existing.address);
      storeClaim("refresh_token", existing.refresh_token);
    }
    storeClaim("address", address);
    storeClaim("refresh_token", refreshToken);
    this.synchronizeMailboxBillingMirror(owner);
    return this.getMailConnection(owner)!;
    }).immediate();
  }

  /** Pause or resume ONE organization's connection without touching another. */
  setMailConnectionDisabled(organizationId: number, disabled: boolean): void {
    const owner = this.requireOrganizationId(organizationId, "setMailConnectionDisabled");
    const row = this.getMailConnection(owner);
    if (!row) throw new Error(`setMailConnectionDisabled: organization ${owner} has no mailbox connection`);
    this.db.prepare("UPDATE organization_mail_connections SET disabled = ?, generation = generation + 1, updated_at = datetime('now') WHERE organization_id = ?")
      .run(disabled ? "1" : "", owner);
    this.synchronizeMailboxBillingMirror(owner);
  }

  /** Forget ONE organization's connection: credentials and grant, nothing else. */
  disconnectMailConnection(organizationId: number): boolean {
    const owner = this.requireOrganizationId(organizationId, "disconnectMailConnection");
    return this.db.transaction(() => {
      const existing = this.getMailConnection(owner);
      if (existing?.address.trim()) this.db.prepare(`INSERT OR IGNORE INTO organization_mail_connection_claims (claim_type,claim_hash,organization_id)
        VALUES ('address',?,?)`).run(crypto.createHash("sha256").update(`gmail-connection-claim-v1:address:${existing.address.trim().toLowerCase()}`).digest("hex"), owner);
      if (existing?.refresh_token.trim()) this.db.prepare(`INSERT OR IGNORE INTO organization_mail_connection_claims (claim_type,claim_hash,organization_id)
        VALUES ('refresh_token',?,?)`).run(crypto.createHash("sha256").update(`gmail-connection-claim-v1:refresh_token:${existing.refresh_token}`).digest("hex"), owner);
      const changed = this.db.prepare(`UPDATE organization_mail_connections SET
          refresh_token = '', client_secret = '', disabled = '1', lifecycle_state = 'disconnected', lifecycle_reason = 'explicit_disconnect', generation = generation + 1,
          last_sync_error = '', last_sync_error_at = NULL, updated_at = datetime('now')
        WHERE organization_id = ?`).run(owner).changes;
      this.synchronizeMailboxBillingMirror(owner);
      return changed > 0;
    }).immediate();
  }

  /**
   * Record the outcome of one organization's poll. `generation` guards against
   * a slow, superseded pass writing its result over newer credentials.
   */
  recordMailSync(
    organizationId: number,
    generation: number,
    outcome: { at: string; error?: string | null } | { at: string; clearError: true }
  ): boolean {
    const owner = this.requireOrganizationId(organizationId, "recordMailSync");
    const error = "error" in outcome ? (outcome.error ?? "").slice(0, 300) : "";
    if (error) {
      return this.db.prepare(`UPDATE organization_mail_connections SET
          last_sync_attempt_at = ?,
          last_sync_error = ?,
          last_sync_error_at = ?,
          updated_at = datetime('now')
        WHERE organization_id = ? AND generation = ?`)
        .run(outcome.at, error, outcome.at, owner, generation).changes > 0;
    }
    return this.db.prepare(`UPDATE organization_mail_connections SET
        last_sync_at = ?,
        last_sync_attempt_at = ?,
        last_sync_success_at = ?,
        last_sync_error = '',
        last_sync_error_at = NULL,
        updated_at = datetime('now')
      WHERE organization_id = ? AND generation = ?`)
      .run(outcome.at, outcome.at, outcome.at, owner, generation).changes > 0;
  }

  /** Remember the deepest one-off backfill completed by this connection generation. */
  recordMailBackfill(organizationId: number, days: number, generation: number): boolean {
    const owner = this.requireOrganizationId(organizationId, "recordMailBackfill");
    return this.db.prepare("UPDATE organization_mail_connections SET backfill_through_days = MAX(backfill_through_days, ?), updated_at = datetime('now') WHERE organization_id = ? AND generation = ?")
      .run(Math.max(1, Math.floor(days)), owner, generation).changes > 0;
  }

  // ── Settings ─────────────────────────────────────────────────────────────
  //
  // Two stores, two answers:
  //
  //   getSetting/setSetting                   — INSTALLATION-wide configuration
  //                                             (deployment knobs the platform
  //                                             owner controls).
  //   getOrganizationSetting/…Organization…   — CUSTOMER-owned configuration,
  //                                             one value per organization.
  //
  // The organization id is a REQUIRED parameter on the customer-owned methods.
  // The version that is easy to forget used to default to organization 1 —
  // which is exactly how one tenant's Gmail settings served everybody. Nothing
  // here reads another tenant's value as a fallback: a missing row means the
  // organization has not set it.

  getSetting(key: string, fallback: string): string {
    const row = this.db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined;
    return row ? row.value : fallback;
  }

  setSetting(key: string, value: string): void {
    this.db
      .prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(key, value);
  }

  /** A customer-owned setting for ONE organization. No cross-tenant fallback. */
  /**
   * Read one customer-owned setting for ONE organization.
   *
   * A missing row is "this organization never set it" and yields `fallback`.
   * An organization that does not exist at all is treated the same way for
   * READS — the console must render on a fresh install, before first-run setup
   * has created a tenant, and it must render as unset rather than borrowing
   * anything. Writes stay strict: `setOrganizationSetting` refuses an unknown
   * organization, so nothing can be stored against a tenant that does not exist.
   */
  getOrganizationSetting(organizationId: number, key: string, fallback = ""): string {
    const id = Number(organizationId);
    if (Number.isInteger(id) && id > 0 && !this.getOrganization(id)) return fallback;
    const owner = this.requireOrganizationId(organizationId, `getOrganizationSetting(${key})`);
    const row = this.db
      .prepare("SELECT value FROM organization_settings WHERE organization_id = ? AND key = ?")
      .get(owner, key) as { value: string } | undefined;
    return row ? row.value : fallback;
  }

  setOrganizationSetting(organizationId: number, key: string, value: string): void {
    const owner = this.requireOrganizationId(organizationId, `setOrganizationSetting(${key})`);
    this.db
      .prepare(`INSERT INTO organization_settings (organization_id, key, value, updated_at)
        VALUES (?, ?, ?, datetime('now'))
        ON CONFLICT(organization_id, key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`)
      .run(owner, key, value);
  }

  /** Presence test — an empty string that was saved on purpose counts. */
  hasOrganizationSetting(organizationId: number, key: string): boolean {
    const id = Number(organizationId);
    if (Number.isInteger(id) && id > 0 && !this.getOrganization(id)) return false;
    const owner = this.requireOrganizationId(organizationId, `hasOrganizationSetting(${key})`);
    return this.db.prepare("SELECT 1 FROM organization_settings WHERE organization_id = ? AND key = ?").get(owner, key) !== undefined;
  }

  deleteOrganizationSetting(organizationId: number, key: string): void {
    const owner = this.requireOrganizationId(organizationId, `deleteOrganizationSetting(${key})`);
    this.db.prepare("DELETE FROM organization_settings WHERE organization_id = ? AND key = ?").run(owner, key);
  }

  /** Every customer-owned setting this organization has actually set. */
  allOrganizationSettings(organizationId: number): Record<string, string> {
    const id = Number(organizationId);
    if (Number.isInteger(id) && id > 0 && !this.getOrganization(id)) return {};
    const owner = this.requireOrganizationId(organizationId, "allOrganizationSettings");
    const rows = this.db
      .prepare("SELECT key, value FROM organization_settings WHERE organization_id = ?")
      .all(owner) as Array<{ key: string; value: string }>;
    return Object.fromEntries(rows.filter((row) => !SECRET_KEYS.includes(row.key)).map((row) => [row.key, row.value]));
  }

  /**
   * The organization id must be a real, positive integer naming a live tenant.
   * `undefined`/`null`/`0`/NaN are refused rather than coerced: a coercion is
   * how "the caller forgot" turns into "organization 1".
   */
  private requireOrganizationId(organizationId: number | null | undefined, operation: string): number {
    const id = Number(organizationId);
    if (!Number.isInteger(id) || id <= 0) {
      throw new Error(`${operation}: an organization id is required (received ${String(organizationId)})`);
    }
    if (!this.getOrganization(id)) throw new Error(`${operation}: no such organization ${id}`);
    return id;
  }

  /** PPR P0-1: credentials never flow through ordinary settings.
   *
   *  Secrets are INSTALLATION-scoped: the only keys that live here power
   *  installation-wide services (a model provider, the per-tenant webhook keys
   *  keyed by their own organization row). Customer mailbox credentials are not
   *  secrets rows at all — they live on that organization's own connection. */
  /**
   * Read one organization's stored secret.
   *
   * `organizationId` is REQUIRED — there is no "installation" slot that
   * silently answers for every tenant. The one exception is a PLATFORM secret
   * (the installation-wide AI key) read before any organization exists at all:
   * a fresh install has no tenant to file it under yet, and its own first-run
   * screens must still render "no key saved". That returns empty — never
   * another organization's value — and stops being possible the moment setup
   * creates the first organization.
   */
  getSecret(key: string, organizationId: number): string {
    if (!this.getOrganization(Number(organizationId))) {
      if (PLATFORM_SECRET_KEYS.includes(key) && this.listOrganizations().length === 0) return "";
      this.requireOrganizationId(organizationId, `getSecret(${key})`);
    }
    const row = this.db.prepare("SELECT value FROM secrets WHERE organization_id = ? AND key = ?").get(Number(organizationId), key) as { value: string } | undefined;
    const value = row?.value ?? "";
    if (!value || !isEncryptedSecret(value)) return value;
    // A tampered or wrong-key row must be a visible error, not an empty secret
    // that silently disables a connection.
    return decryptSecret(value);
  }

  /**
   * Secrets are stored in the versioned encrypted format whenever a key is
   * configured (`npm run secrets:encrypt` rewrites legacy plaintext rows). A
   * legacy plaintext row is still READ so an upgrade cannot lock anyone out.
   */
  setSecret(key: string, value: string, organizationId: number): void {
    if (!SECRET_KEYS.includes(key)) throw new Error(`Unknown secret key: ${key}`);
    // P1: installation AI credentials never fall back to plaintext. Other
    // legacy secret rows keep their existing behaviour untouched.
    if (value !== "" && PLATFORM_SECRET_KEYS.includes(key) && !secretsEncryptionAvailable()) {
      throw new Error(
        "Refusing to save an installation AI credential without working secret encryption. " +
        "Set a valid SECRETS_ENCRYPTION_KEY (32 bytes) outside the database, then save the credential again.",
      );
    }
    const owner = this.requireOrganizationId(organizationId, `setSecret(${key})`);
    let stored = value;
    if (value !== "") {
      if (secretsEncryptionAvailable()) {
        stored = encryptSecret(value);
      } else if (!this.warnedUnencryptedSecrets) {
        this.warnedUnencryptedSecrets = true;
        console.warn(
          "secrets: SECRETS_ENCRYPTION_KEY is not set — new secrets are stored UNENCRYPTED. " +
          "Set the key and run `npm run secrets:encrypt`.",
        );
      }
    }
    this.db
      .prepare("INSERT INTO secrets (organization_id, key, value, updated_at) VALUES (?,?,?,datetime('now')) ON CONFLICT(organization_id, key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')")
      .run(owner, key, stored);
  }

  private warnedUnencryptedSecrets = false;

  /** True when this row is already in the encrypted format (for the migration CLI). */
  secretIsEncrypted(key: string, organizationId: number): boolean {
    const row = this.db.prepare("SELECT value FROM secrets WHERE organization_id = ? AND key = ?").get(Number(organizationId), key) as { value: string } | undefined;
    return isEncryptedSecret(row?.value);
  }

  deleteSecret(key: string, organizationId: number): void {
    const owner = this.requireOrganizationId(organizationId, `deleteSecret(${key})`);
    this.db.prepare("DELETE FROM secrets WHERE organization_id = ? AND key = ?").run(owner, key);
  }

  hasSecret(key: string, organizationId: number): boolean {
    if (!this.getOrganization(Number(organizationId))) {
      // Same rule as getSecret: a platform key on an install with no tenants
      // yet is "not set", never somebody else's key.
      if (PLATFORM_SECRET_KEYS.includes(key) && this.listOrganizations().length === 0) return false;
      this.requireOrganizationId(organizationId, `hasSecret(${key})`);
    }
    return this.db.prepare("SELECT 1 FROM secrets WHERE organization_id = ? AND key = ? AND value <> ''").get(Number(organizationId), key) !== undefined;
  }

  /**
   * P5: the ONE resolution rule for installation-wide AI credentials.
   *
   * The named platform-owner tenant (`primary_organization_id`) is the owner
   * when it exists. On legacy installations that never named one, the sole
   * tenant — or organization 1 / the first tenant — preserves the historical
   * filing. Every reader and writer of `PLATFORM_SECRET_KEYS` goes through
   * this method (via the helpers below); no caller hardcodes an organization.
   * A key filed under any other tenant is invisible here, never a fallback.
   */
  platformSecretOwnerOrganizationId(): number | null {
    const namedRaw = this.getSetting("primary_organization_id", "").trim();
    const organizations = this.listOrganizations();
    if (organizations.length === 0) return null;
    if (namedRaw) {
      const named = Number(namedRaw);
      if (!Number.isSafeInteger(named) || named < 1) throw new Error("Invalid primary organization setting");
      return named;
    }
    if (organizations.length === 1) return organizations[0].id;
    return organizations.find((organization) => organization.id === 1)?.id ?? organizations[0].id;
  }

  private requirePlatformSecretKey(key: string): void {
    if (!PLATFORM_SECRET_KEYS.includes(key)) throw new Error(`Not a platform secret key: ${key}`);
  }

  /** Presence (any non-empty stored value) under the resolved owner. */
  hasPlatformSecret(key: string): boolean {
    this.requirePlatformSecretKey(key);
    const owner = this.platformSecretOwnerOrganizationId();
    if (owner === null || !this.getOrganization(owner)) return false;
    return this.hasSecret(key, owner);
  }

  /**
   * The usable platform credential, or "" when there is none that may be
   * used: no owner yet, nothing stored, a legacy plaintext row, or no working
   * `SECRETS_ENCRYPTION_KEY`. A tampered / wrong-key encrypted row still
   * throws from `getSecret` so the failure stays loud at save/rebuild time;
   * adapter resolution converts that to "no credential" (see adapters.ts).
   */
  getPlatformSecret(key: string): string {
    this.requirePlatformSecretKey(key);
    const owner = this.platformSecretOwnerOrganizationId();
    if (owner === null || !this.getOrganization(owner)) return "";
    if (!this.hasSecret(key, owner)) return "";
    if (!this.secretIsEncrypted(key, owner) || !secretsEncryptionAvailable()) return "";
    return this.getSecret(key, owner);
  }

  /** True only when `getPlatformSecret` would return a real key right now. */
  hasUsablePlatformSecret(key: string): boolean {
    try {
      return this.getPlatformSecret(key).trim() !== "";
    } catch {
      return false;
    }
  }

  setPlatformSecret(key: string, value: string): void {
    this.requirePlatformSecretKey(key);
    const owner = this.platformSecretOwnerOrganizationId();
    if (owner === null) {
      throw new Error("Cannot save an installation AI credential before the platform-owner organization exists.");
    }
    if (value !== "" && !secretsEncryptionAvailable()) {
      throw new Error(
        "Refusing to save an installation AI credential without working secret encryption. " +
        "Set a valid SECRETS_ENCRYPTION_KEY (32 bytes) outside the database, then save the credential again.",
      );
    }
    this.setSecret(key, value, owner);
  }

  deletePlatformSecret(key: string): void {
    this.requirePlatformSecretKey(key);
    const owner = this.platformSecretOwnerOrganizationId();
    if (owner === null) return;
    this.deleteSecret(key, owner);
  }

  // ── Webhook ingest (Phase 18) ────────────────────────────────────────────

  /**
   * 24 random bytes, base64url: 32 characters drawn from a 62-symbol alphabet.
   * The key is generated here and nowhere else, so there is no code path in
   * which a human types something that has to be unguessable.
   */
  private newWebhookIngestKey(): string {
    for (let attempt = 0; attempt < 8; attempt++) {
      const candidate = crypto.randomBytes(24).toString("base64url");
      // Unique across the installation, not merely within the tenant: two
      // organizations answering to the same key would be an ownership bug that
      // no lookup could detect afterwards.
      const taken = this.db.prepare("SELECT 1 FROM secrets WHERE key = ? AND value = ?").get(WEBHOOK_KEY_SECRET, candidate);
      if (!taken) return candidate;
    }
    throw new Error("Could not generate a unique ingest key");
  }

  webhookIngestKey(organizationId: number): string | null {
    const row = this.db
      .prepare("SELECT value FROM secrets WHERE organization_id = ? AND key = ? AND value <> ''")
      .get(organizationId, WEBHOOK_KEY_SECRET) as { value: string } | undefined;
    const stored = row?.value ?? "";
    if (!stored) return null;
    return isEncryptedSecret(stored) ? decryptSecret(stored) : stored;
  }

  /** Issue on demand: organizations created before this feature, or whose key
   *  row was removed, get a working key without a migration or a redeploy. */
  ensureWebhookIngestKey(organizationId: number): string {
    return this.webhookIngestKey(organizationId) ?? this.setWebhookIngestKey(organizationId);
  }

  /**
   * Issue (or replace) the key. Rotation is a single row update and the lookup
   * below is by value, so the previous key is dead the instant this returns —
   * there is no cache, grace period or second copy to invalidate.
   */
  setWebhookIngestKey(organizationId: number, actor = "system"): string {
    const previous = this.webhookIngestKey(organizationId);
    const key = this.newWebhookIngestKey();
    this.setSecret(WEBHOOK_KEY_SECRET, key, organizationId);
    // Self-auditing, so no caller can rotate a credential quietly. The event
    // names the difference between a first issue and a rotation, and the value
    // itself is never written into the row.
    this.audit(null, actor, previous ? "webhook_key_rotated" : "webhook_key_issued",
      previous ? `organization ${organizationId}: the previous key stopped working immediately` : `organization ${organizationId}: ingest key issued`);
    return key;
  }

  /**
   * The ONLY resolution from key to tenant: one indexed exact-match lookup.
   * A syntactically hopeless string is refused without touching the database,
   * and both that case and a well-formed unknown key return the same null, so
   * nothing about the key format is observable from the outside.
   */
  organizationForWebhookKey(key: string): number | null {
    if (!/^[A-Za-z0-9_-]{20,64}$/.test(key)) return null;
    // Values are encrypted with a per-row nonce, so an exact SQL match is
    // impossible by design. Compare against the decrypted values instead, in
    // constant time, and keep the same single failure story for a wrong key.
    const rows = this.db
      .prepare("SELECT organization_id, value FROM secrets WHERE key = ?")
      .all(WEBHOOK_KEY_SECRET) as Array<{ organization_id: number; value: string }>;
    for (const row of rows) {
      let stored = row.value;
      if (!stored) continue;
      if (isEncryptedSecret(stored)) {
        try { stored = decryptSecret(stored); } catch { continue; }
      }
      if (timingSafeEqualText(stored, key)) {
        return this.getOrganization(row.organization_id) ? row.organization_id : null;
      }
    }
    return null;
  }

  /** Public ingest calls per minute, per key. A corrupt or absent value falls
   *  back to the documented default instead of disabling the limiter (NaN > 0
   *  is false, and `if (limit > 0)` would then never rate-limit anyone). */
  /**
   * The ingest budget for THIS organization. A per-tenant control cannot live in
   * the shared `settings` table: an administrator of one tenant writing a row
   * that throttles another tenant is a cross-tenant configuration write, which
   * every other settings surface here refuses. So the tenant's own value wins
   * when it has one, and the installation-wide setting is the default it follows
   * until then.
   */
  webhookRateLimitPerMinute(organizationId = 1): number {
    const own = this.db.prepare("SELECT webhook_rate_limit_per_minute FROM organizations WHERE id = ?").get(organizationId) as
      | { webhook_rate_limit_per_minute: string | null }
      | undefined;
    const parsed = Number((own?.webhook_rate_limit_per_minute ?? "").trim());
    if (Number.isFinite(parsed) && parsed > 0) return Math.min(10_000, Math.floor(parsed));
    const fallback = Number(String(this.getSetting("webhook_rate_limit_per_minute", String(DEFAULT_WEBHOOK_RATE_PER_MINUTE))).trim());
    return Number.isFinite(fallback) && fallback > 0 ? Math.min(10_000, Math.floor(fallback)) : DEFAULT_WEBHOOK_RATE_PER_MINUTE;
  }

  /** `null` hands the organization back to the installation default. */
  setWebhookRateLimitPerMinute(organizationId: number, value: number | null): void {
    const stored = value === null ? null : String(Math.min(10_000, Math.max(1, Math.floor(value))));
    const changed = this.db.prepare("UPDATE organizations SET webhook_rate_limit_per_minute = ? WHERE id = ?").run(stored, organizationId);
    if (!changed.changes) throw new Error(`setWebhookRateLimitPerMinute: no such organization ${organizationId}`);
  }

  /**
   * Idempotency for a caller that retries: the claim is taken BEFORE the
   * pipeline runs, exactly like `claimProcessed`, so two concurrent submissions
   * with one `external_id` cannot both open a case. The second caller is told
   * what the first produced instead of being handed a duplicate to reconcile.
   */
  claimWebhookExternalId(organizationId: number, externalId: string): { claimed: boolean; applicantId: number | null; refNumber: string | null } {
    const res = this.db
      .prepare("INSERT OR IGNORE INTO webhook_claims (organization_id, external_id, claimed_at) VALUES (?,?,?)")
      .run(organizationId, externalId, nowIso());
    if (res.changes > 0) return { claimed: true, applicantId: null, refNumber: null };
    const row = this.db
      .prepare("SELECT applicant_id, ref_number, claimed_at FROM webhook_claims WHERE organization_id = ? AND external_id = ?")
      .get(organizationId, externalId) as { applicant_id: number | null; ref_number: string; claimed_at: string } | undefined;
    if (!row) return { claimed: false, applicantId: null, refNumber: null };
    if (row.applicant_id === null && Date.now() - Date.parse(row.claimed_at) > WEBHOOK_CLAIM_TAKEOVER_MS) {
      // A claim that produced nothing and has been idle long past any real
      // request is a crashed run, not a concurrent one: hand it over rather than
      // locking the caller's identifier away forever. Two genuinely concurrent
      // submissions never reach this — the loser's row is seconds old.
      this.db
        .prepare("UPDATE webhook_claims SET claimed_at = ? WHERE organization_id = ? AND external_id = ? AND applicant_id IS NULL")
        .run(nowIso(), organizationId, externalId);
      return { claimed: true, applicantId: null, refNumber: null };
    }
    return { claimed: false, applicantId: row.applicant_id, refNumber: row.ref_number || null };
  }

  /** Attach the case a claim produced, so a later retry returns the same ref. */
  recordWebhookClaim(organizationId: number, externalId: string, applicantId: number, refNumber: string): void {
    this.db
      .prepare("UPDATE webhook_claims SET applicant_id = ?, ref_number = ? WHERE organization_id = ? AND external_id = ?")
      .run(applicantId, refNumber, organizationId, externalId);
  }

  /** A submission that failed before it became a case must not burn its id —
   *  release it so a corrected retry can still be accepted. */
  releaseWebhookClaim(organizationId: number, externalId: string): void {
    this.db.prepare("DELETE FROM webhook_claims WHERE organization_id = ? AND external_id = ?").run(organizationId, externalId);
  }

  logWebhookDelivery(d: {
    organizationId: number; outcome: string; statusCode: number; externalId?: string; senderEmail?: string;
    caseTypeCode?: string; refNumber?: string; applicantId?: number | null; detail?: string; payloadBytes?: number; metadata?: Record<string, string>;
  }): void {
    this.db
      .prepare(
        `INSERT INTO webhook_deliveries
         (organization_id, received_at, outcome, status_code, external_id, sender_email, case_type_code,
          ref_number, applicant_id, detail, payload_bytes, metadata)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
      )
      .run(
        d.organizationId, nowIso(), d.outcome, d.statusCode, d.externalId ?? "", d.senderEmail ?? "", d.caseTypeCode ?? "",
        d.refNumber ?? "", d.applicantId ?? null, (d.detail ?? "").slice(0, 500), d.payloadBytes ?? 0,
        JSON.stringify(d.metadata ?? {})
      );
  }

  /** The tenant's own self-diagnosis list — newest first, this organization only. */
  listWebhookDeliveries(organizationId: number, limit = 20): Array<{
    id: number; received_at: string; outcome: string; status_code: number; external_id: string;
    sender_email: string; case_type_code: string; ref_number: string; detail: string; applicant_id: number | null;
  }> {
    const rows = this.db
      .prepare(
        `SELECT id, received_at, outcome, status_code, external_id, sender_email, case_type_code, ref_number, detail, applicant_id
         FROM webhook_deliveries WHERE organization_id = ? ORDER BY id DESC LIMIT ?`
      )
      .all(organizationId, Math.max(1, Math.min(100, limit))) as never[];
    return rows as never[];
  }

  allSettings(): Record<string, string> {
    const rows = this.db.prepare("SELECT key, value FROM settings").all() as Array<{ key: string; value: string }>;
    // Defense in depth: even if a secret key somehow reappears in settings,
    // a generic settings read must never return it (PPR P0-1).
    return Object.fromEntries(rows.filter((r) => !SECRET_KEYS.includes(r.key)).map((r) => [r.key, r.value]));
  }

  // ── Notifications (feature 39) ───────────────────────────────────────────

  notify(
    kind: string,
    message: string,
    applicantId: number | null,
    staffId: number | null = null,
    organizationId?: number,
    demo?: number,
  ): void {
    const applicant = applicantId === null ? undefined : this.getApplicant(applicantId);
    const staff = staffId === null ? undefined : this.getStaff(staffId);
    const resolvedOrganizationId = applicant?.organization_id ?? staff?.organization_id ?? organizationId ?? null;
    const resolvedDemo = applicant?.demo ?? staff?.demo ?? demo ?? 0;
    this.db.prepare(`INSERT INTO notifications (organization_id,demo,staff_id,applicant_id,kind,message)
      VALUES (?,?,?,?,?,?)`).run(resolvedOrganizationId, resolvedDemo, staffId, applicantId, kind, message);
  }

  /**
   * Notifications without a case are shown only when explicitly addressed to
   * this staff account. Rows with neither case nor staff cannot be attributed
   * safely to a tenant, so they stay out of tenant workspaces. Case notices are
   * constrained by organization, realm, and the staff member's case scope.
   */
  notificationsFor(staffId: number, limit = 50, demo?: number, caseTypes?: string[] | null): Array<{ id: number; kind: string; message: string; read: number; at: string; applicant_id: number | null }> {
    if (isNoAccess(caseTypes)) return [];
    const staff = this.getStaff(staffId);
    if (!staff) return [];
    const organizationId = (caseTypes as ScopeTag | null | undefined)?.organizationId ?? staff.organization_id ?? 1;
    const realm = demo ?? staff.demo ?? 0;
    const scope = this.scopePred("a", caseTypes);
    const sql = `SELECT n.id AS id, n.kind AS kind, n.message AS message, n.read AS read, n.at AS at, n.applicant_id AS applicant_id
      FROM notifications n LEFT JOIN applicants a ON a.id = n.applicant_id
      WHERE (
        (n.organization_id=? AND n.demo=? AND n.applicant_id IS NOT NULL
          AND COALESCE(a.organization_id,1)=? AND COALESCE(a.demo,0)=?
          AND (n.staff_id IS NULL OR n.staff_id=?)${scope.sql})
        OR (n.organization_id=? AND n.demo=? AND n.applicant_id IS NULL AND n.staff_id=?)
        OR (n.organization_id=? AND n.demo=? AND n.applicant_id IS NULL AND n.staff_id IS NULL)
      ) ORDER BY n.id DESC LIMIT ?`;
    const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.min(500, Math.trunc(limit))) : 50;
    return this.db.prepare(sql).all(
      organizationId, realm, organizationId, realm, staffId, ...scope.params,
      organizationId, realm, staffId, organizationId, realm, safeLimit,
    ) as never[];
  }

  unreadCount(staffId: number, demo?: number, caseTypes?: string[] | null): number {
    if (isNoAccess(caseTypes)) return 0;
    const staff = this.getStaff(staffId);
    if (!staff) return 0;
    const organizationId = (caseTypes as ScopeTag | null | undefined)?.organizationId ?? staff.organization_id ?? 1;
    const realm = demo ?? staff.demo ?? 0;
    const scope = this.scopePred("a", caseTypes);
    return (this.db.prepare(`SELECT COUNT(*) AS n FROM notifications n LEFT JOIN applicants a ON a.id = n.applicant_id
      WHERE n.read=0 AND (
        (n.organization_id=? AND n.demo=? AND n.applicant_id IS NOT NULL
          AND COALESCE(a.organization_id,1)=? AND COALESCE(a.demo,0)=?
          AND (n.staff_id IS NULL OR n.staff_id=?)${scope.sql})
        OR (n.organization_id=? AND n.demo=? AND n.applicant_id IS NULL AND n.staff_id=?)
        OR (n.organization_id=? AND n.demo=? AND n.applicant_id IS NULL AND n.staff_id IS NULL)
      )`).get(
        organizationId, realm, organizationId, realm, staffId, ...scope.params,
        organizationId, realm, staffId, organizationId, realm,
      ) as { n: number }).n;
  }

  markNotificationsRead(staffId: number, activeOrganizationId?: number, activeDemo?: number, caseTypes?: string[] | null): void {
    const staff = this.getStaff(staffId);
    if (!staff) return;
    const organizationId = activeOrganizationId ?? staff.organization_id ?? 1;
    const realm = activeDemo ?? staff.demo ?? 0;
    const scope = this.scopePred("a", caseTypes === undefined ? this.caseScopeFor(staff) : caseTypes);
    this.db.prepare(`UPDATE notifications SET read=1 WHERE (
      organization_id=? AND demo=? AND (staff_id IS NULL OR staff_id=?) AND applicant_id IN (
        SELECT a.id FROM applicants a WHERE COALESCE(a.organization_id,1)=? AND COALESCE(a.demo,0)=?${scope.sql}
      )
    ) OR (organization_id=? AND demo=? AND applicant_id IS NULL AND staff_id=?)
      OR (organization_id=? AND demo=? AND applicant_id IS NULL AND staff_id IS NULL)`)
      .run(organizationId, realm, staffId, organizationId, realm, ...scope.params,
        organizationId, realm, staffId, organizationId, realm);
  }

  // ── SLA / escalation (features 28, 29) ───────────────────────────────────

  escalate(id: number): void {
    this.updateApplicant(id, { priority: "urgent", escalated: 1 });
  }

  /**
   * Open cases nobody has handled yet.
   *
   * Without a window, a case qualifies once its own SLA clock has run out.
   * With `escalationHours` — the Settings `escalation_hours` value — the window
   * replaces that test: a case is escalated once it has been open this long,
   * so "respond within 4 h" and "raise it after 8 h" stay two independent
   * numbers the office can set. Before the window was applied here, the setting
   * only appeared inside the audit text and every value behaved like 0.
   *
   * `created_at` is written by SQLite as 'YYYY-MM-DD HH:MM:SS', a different
   * shape from the ISO stamps Node writes, so the age test compares julianday()
   * values instead of strings (see src/db/retention.ts for the same trap).
   */
  overdueCases(escalationHours = 0): ApplicantRow[] {
    const now = new Date().toISOString();
    const window = Number.isFinite(escalationHours) && escalationHours > 0 ? escalationHours : 0;
    if (!window) {
      return this.db
        .prepare(
          `SELECT * FROM applicants
           WHERE sla_due_at IS NOT NULL AND sla_handled_at IS NULL AND escalated = 0
             AND sla_due_at < ? AND lifecycle IN ('awaiting_review','documents_received','application_received')`
        )
        .all(now) as ApplicantRow[];
    }
    return this.db
      .prepare(
        `SELECT * FROM applicants
         WHERE sla_due_at IS NOT NULL AND sla_handled_at IS NULL AND escalated = 0
           AND julianday(?) - julianday(created_at) >= ?
           AND lifecycle IN ('awaiting_review','documents_received','application_received')`
      )
      .all(now, window / 24) as ApplicantRow[];
  }

  // ── Decision logs ────────────────────────────────────────────────────────

  insertDecisionLog(l: {
    applicant_id: number;
    triggering_email_id: string;
    computed_status: string;
    reasoning: string;
    auto_sent: boolean;
  }): number {
    const res = this.db
      .prepare(
        `INSERT INTO decision_logs (applicant_id, triggering_email_id, computed_status, reasoning, auto_sent)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(l.applicant_id, l.triggering_email_id, l.computed_status, l.reasoning, l.auto_sent ? 1 : 0);
    return Number(res.lastInsertRowid);
  }

  decisionLogs(applicantId?: number): DecisionLogEntry[] {
    const rows = (
      applicantId === undefined
        ? this.db.prepare("SELECT * FROM decision_logs ORDER BY id").all()
        : this.db.prepare("SELECT * FROM decision_logs WHERE applicant_id = ? ORDER BY id").all(applicantId)
    ) as any[];
    return rows.map((r) => ({
      id: r.id,
      applicant_id: r.applicant_id,
      triggering_email_id: r.triggering_email_id,
      computed_status: r.computed_status,
      reasoning: r.reasoning,
      auto_sent: r.auto_sent === 1,
      timestamp: r.timestamp,
    }));
  }

  // ── Idempotency ──────────────────────────────────────────────────────────

  /**
   * Has this message already been processed? Scoped to the organization whose
   * CONNECTION fetched it: duplicate handling belongs to the connection, so a
   * message id seen by one tenant's mailbox never suppresses another tenant's
   * copy of it, and a case can never be skipped because a different customer
   * happened to receive the same id.
   */
  isProcessed(emailId: string, organizationId: number): boolean {
    const owner = this.requireOrganizationId(organizationId, "isProcessed");
    return !!this.db.prepare("SELECT 1 FROM processed_emails WHERE organization_id = ? AND email_id = ?").get(owner, emailId);
  }

  /**
   * Release only unfinished claims whose bounded lease expired. A live claim
   * still blocks duplicate workers; a process that died after claiming no
   * longer makes the message disappear forever. Called at poll start and also
   * available to maintenance/recovery callers.
   */
  reconcileStaleProcessedClaims(organizationId: number): number {
    const owner = this.requireOrganizationId(organizationId, "reconcileStaleProcessedClaims");
    const released = this.db.transaction(() => this.db.prepare(`DELETE FROM processed_emails
      WHERE organization_id=? AND completed_at IS NULL
        AND COALESCE(claimed_at,processed_at) < datetime('now', ?)`)
      .run(owner, `-${PROCESSED_EMAIL_CLAIM_LEASE_SECONDS} seconds`).changes).immediate();
    if (released > 0) {
      this.audit(null, "system", "processed_email_stale_claim_released",
        `organization ${owner}: released ${released} unfinished message claim(s) after the ${PROCESSED_EMAIL_CLAIM_LEASE_SECONDS}-second lease`);
    }
    return released;
  }

  /**
   * Atomically claim a message at the START of the pipeline: false means
   * another (concurrent) run already owns it — treat as skipped. Claiming
   * at the end instead lets two concurrent runs pass the isProcessed gate and
   * double-process (double drafts, double sends). Completion is recorded after
   * the pipeline returns; a thrown error unmarks the claim for dead-letter retry.
   *
   * This is the ONLY way a message may be marked: the caller has to see the
   * verdict, which is why there is no fire-and-forget `markProcessed` variant —
   * an INSERT OR IGNORE that reports nothing re-opens the exact race the claim
   * exists to close. The claim is keyed by (organization, message), so two
   * connections that legitimately see one message each still process once.
   */
  claimProcessed(emailId: string, threadId: string, organizationId: number): boolean {
    const owner = this.requireOrganizationId(organizationId, "claimProcessed");
    const res = this.db.prepare(`INSERT OR IGNORE INTO processed_emails
      (organization_id,email_id,thread_id,processed_at,claimed_at,completed_at)
      VALUES (?,?,?,datetime('now'),datetime('now'),NULL)`)
      .run(owner, emailId, threadId);
    return res.changes > 0;
  }

  /** Mark a successfully returned pipeline run complete; retain it for dedupe. */
  completeProcessed(emailId: string, organizationId: number): void {
    const owner = this.requireOrganizationId(organizationId, "completeProcessed");
    this.db.prepare(`UPDATE processed_emails
      SET processed_at=datetime('now'), completed_at=datetime('now')
      WHERE organization_id=? AND email_id=? AND completed_at IS NULL`)
      .run(owner, emailId);
  }

  /** Dead-letter retry: let the next poll see the message again. */
  unmarkProcessed(emailId: string, organizationId: number): void {
    const owner = this.requireOrganizationId(organizationId, "unmarkProcessed");
    this.db.prepare("DELETE FROM processed_emails WHERE organization_id = ? AND email_id = ?").run(owner, emailId);
  }

  // ── Outbox / human queue ─────────────────────────────────────────────────

  addOutbox(o: {
    applicant_id: number; to_address: string; subject: string; body: string; mode: "auto" | "queued";
    template_key?: string; needs_approval?: number;
    source_ai_operation_id?: string | null; source_workflow_version_id?: number | null;
  }): void {
    this.db
      .prepare(`INSERT INTO outbox
        (applicant_id, to_address, subject, body, mode, template_key, needs_approval, source_ai_operation_id, source_workflow_version_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(o.applicant_id, o.to_address, o.subject, o.body, o.mode, o.template_key ?? "", o.needs_approval ? 1 : 0,
        o.source_ai_operation_id ?? null, o.source_workflow_version_id ?? null);
  }

  latestOutbox(applicantId: number): { subject: string; body: string; mode: string } | undefined {
    return this.db
      .prepare("SELECT subject, body, mode FROM outbox WHERE applicant_id = ? ORDER BY id DESC LIMIT 1")
      .get(applicantId) as never;
  }

  /** Direction of each applicant's most recent email — one query, for queues. */
  lastEmailDirections(ids: number[]): Map<number, "in" | "out"> {
    if (ids.length === 0) return new Map();
    const rows = this.db
      .prepare(
        `SELECT e.applicant_id AS applicant_id, e.direction AS direction FROM emails e
         JOIN (SELECT applicant_id, MAX(id) AS max_id FROM emails
               WHERE applicant_id IN (${ids.map(() => "?").join(",")}) GROUP BY applicant_id) m
           ON m.max_id = e.id`
      )
      .all(...ids) as Array<{ applicant_id: number; direction: "in" | "out" }>;
    return new Map(rows.map((r) => [r.applicant_id, r.direction]));
  }

  /** Human-readable reason from each applicant's LATEST evaluation — one query. */
  latestEvaluationReasons(ids: number[]): Map<number, string> {
    if (ids.length === 0) return new Map();
    const rows = this.db
      .prepare(
        `SELECT e.applicant_id AS applicant_id, e.reason AS reason FROM evaluations e
         JOIN (SELECT applicant_id, MAX(id) AS max_id FROM evaluations
               WHERE applicant_id IN (${ids.map(() => "?").join(",")}) GROUP BY applicant_id) m
           ON m.max_id = e.id`
      )
      .all(...ids) as Array<{ applicant_id: number; reason: string }>;
    const out = new Map<number, string>();
    for (const r of rows) if (r.reason) out.set(r.applicant_id, r.reason);
    return out;
  }

  /** Active document counts per applicant — one query, for queues. */
  docCounts(ids: number[]): Map<number, number> {
    if (ids.length === 0) return new Map();
    const rows = this.db
      .prepare(
        `SELECT applicant_id, COUNT(*) AS n FROM documents
         WHERE superseded_by IS NULL AND is_duplicate = 0 AND applicant_id IN (${ids.map(() => "?").join(",")})
         GROUP BY applicant_id`
      )
      .all(...ids) as Array<{ applicant_id: number; n: number }>;
    return new Map(rows.map((r) => [r.applicant_id, r.n]));
  }

  /** Latest QUEUED draft awaiting a human [Send]/[Edit]/[Discard] decision. */
  queuedOutbox(applicantId: number): {
    id: number; subject: string; body: string; template_key?: string; needs_approval?: number;
    source_ai_operation_id?: string | null; source_workflow_version_id?: number | null;
  } | undefined {
    return this.db
      .prepare(`SELECT id, subject, body, template_key, needs_approval, source_ai_operation_id, source_workflow_version_id
        FROM outbox WHERE applicant_id = ? AND mode = 'queued' ORDER BY id DESC LIMIT 1`)
      .get(applicantId) as never;
  }

  updateOutbox(id: number, subject: string, body: string): void {
    this.db.prepare("UPDATE outbox SET subject = ?, body = ? WHERE id = ?").run(subject, body, id);
  }

  /**
   * Atomically claim a held draft for sending. Two concurrent approvals (the
   * send is awaited in between!) both used to read the still-queued draft and
   * mail the same reply twice; the claim is the gate — only the first update
   * wins. Claims older than 10 minutes are re-claimable: a sender that died
   * mid-send must not strand the draft forever.
   */
  claimOutboxDraft(id: number, nowIso: string): boolean {
    const staleBefore = new Date(new Date(nowIso).getTime() - 10 * 60_000).toISOString();
    const res = this.db
      .prepare(`UPDATE outbox SET claimed_at = ? WHERE id = ? AND (claimed_at IS NULL OR claimed_at < ?)`)
      .run(nowIso, id, staleBefore);
    return res.changes > 0;
  }

  /** Send failed after the claim was taken — let the officer retry. */
  releaseOutboxDraft(id: number): void {
    this.db.prepare("UPDATE outbox SET claimed_at = NULL WHERE id = ?").run(id);
  }

  deleteOutbox(id: number): void {
    this.db.prepare("DELETE FROM outbox WHERE id = ?").run(id);
  }

  // ── Delivery intent ledger ───────────────────────────────────────────────
  // Every outbound send through the mailbox records its intent BEFORE the
  // provider call and its outcome after. When the outcome is unknown (the
  // provider timed out or 5xx'd) the attempt is `held_ambiguous` until a
  // human checks the sent folder and reconciles it. Nothing is ever resent
  // while an unresolved attempt exists for the case.

  /**
   * Write the intent row. Throws if the idempotency key already exists —
   * that is the point: a repeated logical send (double-click, retried job)
   * must not create a second attempt, let alone a second email.
   */
  recordDeliveryIntent(i: {
    organization_id: number;
    applicant_id: number;
    outbox_id?: number | null;
    idempotency_key: string;
    to_address: string;
    subject: string;
    actor_kind: string;
    actor_ref?: string;
  }): number {
    const owner = this.requireOrganizationId(i.organization_id, "recordDeliveryIntent");
    const res = this.db
      .prepare(`INSERT INTO delivery_attempts
        (organization_id, applicant_id, outbox_id, idempotency_key, state, to_address, subject, actor_kind, actor_ref)
        VALUES (?, ?, ?, ?, 'intent_recorded', ?, ?, ?, ?)`)
      .run(owner, i.applicant_id, i.outbox_id ?? null, i.idempotency_key, i.to_address, i.subject, i.actor_kind, i.actor_ref ?? "");
    return Number(res.lastInsertRowid);
  }

  // The wire-outcome marks only ever move a row OUT of `intent_recorded`,
  // and never past a terminal state: once a human has reconciled the attempt
  // ("one attempt, one resolution"), a late provider answer must not flip
  // their verdict — a hung send that completes after a reconciliation stays
  // exactly what the officer recorded.
  markProviderAccepted(id: number, providerMessageId: string | null, providerThreadId: string | null): void {
    this.db
      .prepare(`UPDATE delivery_attempts
        SET state = 'provider_accepted', provider_message_id = ?, provider_thread_id = ?,
            error_code = NULL, ambiguous = 0, updated_at = datetime('now')
        WHERE id = ? AND state = 'intent_recorded'`)
      .run(providerMessageId, providerThreadId, id);
  }

  markProviderRejected(id: number, errorCode: string | null): void {
    this.db
      .prepare(`UPDATE delivery_attempts
        SET state = 'provider_rejected', error_code = ?, ambiguous = 0, updated_at = datetime('now')
        WHERE id = ? AND state = 'intent_recorded'`)
      .run(errorCode, id);
  }

  markHeldAmbiguous(id: number, errorCode: string | null): void {
    this.db
      .prepare(`UPDATE delivery_attempts
        SET state = 'held_ambiguous', error_code = ?, ambiguous = 1, updated_at = datetime('now')
        WHERE id = ? AND state = 'intent_recorded'`)
      .run(errorCode, id);
  }

  /**
   * Human reconciliation of a held attempt: they checked the mailbox and
   * know whether the mail went out. Only reconcilable attempts can be
   * reconciled, and only once — the WHERE clause is the gate.
   *
   * `held_ambiguous` means the provider already answered (unknown outcome):
   * reconcilable immediately. `intent_recorded` may be a LIVE send in this
   * very process, so it only becomes reconcilable once it is old enough to
   * be a crash remnant (DELIVERY_INTENT_RECONCILE_AFTER_SECONDS).
   */
  reconcileDeliveryAttempt(id: number, organizationId: number, resolution: "accepted" | "rejected"): boolean {
    const owner = this.requireOrganizationId(organizationId, "reconcileDeliveryAttempt");
    const res = this.db
      .prepare(`UPDATE delivery_attempts
        SET state = ?, ambiguous = 0, updated_at = datetime('now')
        WHERE id = ? AND organization_id = ? AND ${RECONCILABLE_ATTEMPT_STATE_SQL}`)
      .run(resolution === "accepted" ? "provider_accepted" : "provider_rejected", id, owner);
    return res.changes > 0;
  }

  /** May this attempt be reconciled right now? (Same rule as the update gate;
   *  the case page uses it to hide the resolve controls on a live send.) */
  deliveryAttemptReconcilable(id: number, organizationId: number): boolean {
    const owner = this.requireOrganizationId(organizationId, "deliveryAttemptReconcilable");
    const row = this.db
      .prepare(`SELECT 1 FROM delivery_attempts
        WHERE id = ? AND organization_id = ? AND ${RECONCILABLE_ATTEMPT_STATE_SQL} LIMIT 1`)
      .get(id, owner);
    return row !== undefined;
  }

  getDeliveryAttempt(id: number, organizationId: number): DeliveryAttemptRow | undefined {
    const owner = this.requireOrganizationId(organizationId, "getDeliveryAttempt");
    return this.db
      .prepare("SELECT * FROM delivery_attempts WHERE id = ? AND organization_id = ?")
      .get(id, owner) as DeliveryAttemptRow | undefined;
  }

  getDeliveryAttemptByKey(idempotencyKey: string, organizationId: number): DeliveryAttemptRow | undefined {
    const owner = this.requireOrganizationId(organizationId, "getDeliveryAttemptByKey");
    return this.db
      .prepare("SELECT * FROM delivery_attempts WHERE idempotency_key = ? AND organization_id = ?")
      .get(idempotencyKey, owner) as DeliveryAttemptRow | undefined;
  }

  /**
   * Every attempt belonging to one LOGICAL send: the base key plus any retry
   * suffixes the ledger derived (`key:2`, `key:3`…). Uses a prefix compare via
   * substr (not LIKE) so keys containing `%`/`_` cannot over-match.
   */
  deliveryAttemptsByKey(idempotencyKey: string, organizationId: number): DeliveryAttemptRow[] {
    const owner = this.requireOrganizationId(organizationId, "deliveryAttemptsByKey");
    const prefix = `${idempotencyKey}:`;
    return this.db
      .prepare(`SELECT * FROM delivery_attempts
        WHERE organization_id = ? AND (idempotency_key = ? OR substr(idempotency_key, 1, ?) = ?)
        ORDER BY id ASC`)
      .all(owner, idempotencyKey, prefix.length, prefix) as DeliveryAttemptRow[];
  }

  /** Unresolved outcome for this case (held or crashed mid-send), oldest first. */
  pendingDeliveryAttemptFor(applicantId: number, organizationId: number): DeliveryAttemptRow | undefined {
    const owner = this.requireOrganizationId(organizationId, "pendingDeliveryAttemptFor");
    return this.db
      .prepare(`SELECT * FROM delivery_attempts
        WHERE applicant_id = ? AND organization_id = ? AND state IN ('held_ambiguous','intent_recorded')
        ORDER BY id ASC LIMIT 1`)
      .get(applicantId, owner) as DeliveryAttemptRow | undefined;
  }

  listDeliveryAttemptsForApplicant(applicantId: number, organizationId: number): DeliveryAttemptRow[] {
    const owner = this.requireOrganizationId(organizationId, "listDeliveryAttemptsForApplicant");
    return this.db
      .prepare("SELECT * FROM delivery_attempts WHERE applicant_id = ? AND organization_id = ? ORDER BY id DESC")
      .all(applicantId, owner) as DeliveryAttemptRow[];
  }

  /**
   * Applicants who received an enquiry-style incoming email today (one SQL
   * query — the case page must not do one query per applicant).
   *
   * The list is exactly the `EmailCategory` values that describe a question
   * rather than a submission, so it must stay inside that vocabulary: it used
   * to name `case_enquiry` (no such category exists) while leaving out
   * `general_enquiry`, which is the label ordinary enquiries are filed under —
   * so the Awaiting-review tile ignored nearly every enquiry it was built to
   * catch.
   */
  enquiryApplicantIdsToday(startISO: string, caseTypes?: string[] | null, demo?: number): Set<number> {
    const scope = this.scopePred("a", caseTypes);
    const realm = demo === undefined ? "" : " AND a.demo = ?";
    const params = demo === undefined ? scope.params : [demo, ...scope.params];
    const rows = this.db
      .prepare(
        `SELECT DISTINCT e.applicant_id AS id FROM emails e JOIN applicants a ON a.id = e.applicant_id
         WHERE e.direction = 'in' AND e.at >= ?
           AND e.category IN ('general_enquiry','fee_enquiry','follow_up','complaint','other')${realm}${scope.sql}`
      )
      .all(startISO, ...params) as Array<{ id: number }>;
    return new Set(rows.map((r) => r.id));
  }

  // ── Stage model (v5): every applicant sits in exactly one level ──────────
  // finished / unfinished / pending are the three buckets staff think in;
  // awaiting_review inside pending is the classic "human queue".

  stageCounts(demo?: number, caseTypes?: string[] | null): {
    finished: number;
    unfinished: number;
    pending: number;
    enquiries: number;
    application_received: number;
    documents_received: number;
    documents_checked: number;
    awaiting_review: number;
    verification: number;
    completed: number;
    total: number;
  } {
    const where: string[] = [];
    const params: unknown[] = [];
    if (demo !== undefined) { where.push("demo = ?"); params.push(demo); }
    const scope = this.scopePred("applicants", caseTypes);
    if (scope.sql) { where.push(scope.sql.replace(/^ AND /, "")); params.push(...scope.params); }
    const rows = this.db
      .prepare(`SELECT lifecycle, COUNT(*) AS n FROM applicants${where.length ? " WHERE " + where.join(" AND ") : ""} GROUP BY lifecycle`)
      .all(...params) as Array<{
      lifecycle: string;
      n: number;
    }>;
    const by = new Map(rows.map((r) => [r.lifecycle, r.n]));
    const g = (k: string) => by.get(k) ?? 0;
    const total = rows.reduce((n, r) => n + r.n, 0);
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    const enquiries = this.enquiryApplicantIdsToday(start.toISOString(), caseTypes, demo).size;
    return {
      finished: g("completed"),
      unfinished: g("application_received") + g("documents_received") + g("documents_checked"),
      pending: g("awaiting_review") + g("verification"),
      enquiries,
      application_received: g("application_received"),
      documents_received: g("documents_received"),
      documents_checked: g("documents_checked"),
      awaiting_review: g("awaiting_review"),
      verification: g("verification"),
      completed: g("completed"),
      total,
    };
  }

  /** Per-applicant "who approved/completed this file" attribution. */
  approverFor(applicantId: number): { actor: string; at: string } | undefined {
    return this.db
      .prepare(
        `SELECT actor, at FROM status_history WHERE applicant_id = ? AND to_status = 'completed' AND actor != 'system'
         ORDER BY id DESC LIMIT 1`
      )
      .get(applicantId) as { actor: string; at: string } | undefined;
  }

  /** Counters for the Overview "Today" panel. */
  todayStats(demo?: number, caseTypes?: string[] | null): { emailsToday: number; docsToday: number; completedToday: number } {
    // date('now') is UTC — in UTC+3 the "today" counters would reset at 03:00
    // local. Compute THIS machine's local day boundaries instead.
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    const end = new Date(start.getTime() + 24 * 3600_000);
    const lo = start.toISOString();
    const hi = end.toISOString();
    const dp: unknown[] = demo === undefined ? [] : [demo];
    const scope = this.scopePred("a", caseTypes);
    const pred = (demo === undefined ? "" : " AND a.demo = ?") + scope.sql;
    const one = (sql: string) => (this.db.prepare(sql).get(lo, hi, ...dp, ...scope.params) as { n: number }).n;
    // The window compares INSTANTS through julianday(), never as text:
    // emails.at and documents.received_at are ISO stamps written by Node, while
    // status_history.at comes from SQLite's `datetime('now')` default
    // ("2026-05-01 08:00:00"). Compared as strings that row sorts before every
    // ISO bound (a space is below 'T' at position 11), so today's completions
    // fell outside today and the counter stuck at zero — the same trap
    // src/db/retention.ts documents for the retention sweep.
    const duringToday = (column: string) =>
      `julianday(${column}) >= julianday(?) AND julianday(${column}) < julianday(?)`;
    return {
      emailsToday: one(`SELECT COUNT(*) AS n FROM emails e JOIN applicants a ON a.id = e.applicant_id WHERE e.direction = 'in' AND ${duringToday("e.at")}${pred}`),
      docsToday: one(`SELECT COUNT(*) AS n FROM documents d JOIN applicants a ON a.id = d.applicant_id WHERE ${duringToday("d.received_at")}${pred}`),
      completedToday: one(`SELECT COUNT(*) AS n FROM status_history h JOIN applicants a ON a.id = h.applicant_id WHERE h.to_status = 'completed' AND ${duringToday("h.at")}${pred}`),
    };
  }

  /** The human work queue (feature 11): cases whose latest decision wasn't auto-resolved. */
  queueView(demo?: number, caseTypes?: string[] | null): Array<ApplicantRow & { computed_status: string; reasoning: string; auto_sent: boolean; decided_at: string; flag_summary: string }> {
    const scope = this.scopePred("a", caseTypes);
    const demoSql = (demo === undefined ? "" : " AND a.demo = ?") + scope.sql;
    const demoParams: unknown[] = demo === undefined ? [...scope.params] : [demo, ...scope.params];
    const rows = this.db
      .prepare(
        `SELECT a.*, d.computed_status, d.reasoning, d.auto_sent, d.timestamp AS decided_at
         FROM decision_logs d
         JOIN (SELECT applicant_id, MAX(id) AS max_id FROM decision_logs GROUP BY applicant_id) latest
           ON latest.max_id = d.id
         JOIN applicants a ON a.id = d.applicant_id
         WHERE (
             a.lifecycle NOT IN ('completed','verification')
             -- Completed files stay out of the review queue UNLESS something
             -- still needs a human: a held draft or an active blocking flag.
             OR EXISTS (SELECT 1 FROM flags f2 WHERE f2.applicant_id = a.id AND f2.active = 1 AND f2.type != 'duplicate_submission')
             OR EXISTS (SELECT 1 FROM outbox o2 WHERE o2.applicant_id = a.id AND o2.mode = 'queued')
           )
           AND (
             d.auto_sent = 0
             -- A case whose latest decision auto-sent still needs a human
             -- when a blocking flag is active or a draft is held for approval.
             OR EXISTS (SELECT 1 FROM flags f WHERE f.applicant_id = a.id AND f.active = 1 AND f.type != 'duplicate_submission')
             OR EXISTS (SELECT 1 FROM outbox o WHERE o.applicant_id = a.id AND o.mode = 'queued')
           )${demoSql}
         ORDER BY
           CASE a.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 ELSE 2 END,
           d.id`
      )
      .all(...demoParams) as any[];
    // Flags for the whole page in ONE query (was: one query per row — the
    // queue page and CSV export fired hundreds of statements).
    const flagMap = new Map<number, string>();
    if (rows.length > 0) {
      const flagRows = this.db
        .prepare(
          `SELECT applicant_id, group_concat(DISTINCT type) AS types
           FROM flags
           WHERE active = 1 AND type != 'duplicate_submission' AND applicant_id IN (${rows.map(() => "?").join(",")})
           GROUP BY applicant_id`
        )
        .all(...rows.map((r) => r.id)) as Array<{ applicant_id: number; types: string }>;
      for (const f of flagRows) flagMap.set(f.applicant_id, f.types);
    }
    return rows.map((r) => ({
      ...r,
      auto_sent: r.auto_sent === 1,
      flag_summary: flagMap.get(r.id) ?? "",
    }));
  }

  // ── Search & filters (features 18, 19) ───────────────────────────────────

  searchApplicants(opts: ApplicantSearchQuery): ApplicantRow[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (opts.demo !== undefined) {
      where.push("demo = ?");
      params.push(opts.demo);
    }
    if (opts.q) {
      // Phone matching: compare against the raw column, the digits-only form,
      // and the domestic form (leading 254 shown as 0) so "0700111" finds
      // "+254700111222".
      where.push(
        `(ref_number LIKE ? ESCAPE '\\' OR full_name LIKE ? ESCAPE '\\' OR email_address LIKE ? ESCAPE '\\' OR phone LIKE ? ESCAPE '\\'
          OR replace(replace(replace(coalesce(phone,''),'+',''),' ',''),'-','') LIKE ? ESCAPE '\\'
          OR (CASE WHEN replace(replace(replace(coalesce(phone,''),'+',''),' ',''),'-','') LIKE '254%'
                   THEN '0' || substr(replace(replace(replace(coalesce(phone,''),'+',''),' ',''),'-',''), 4)
                   ELSE replace(replace(replace(coalesce(phone,''),'+',''),' ',''),'-','')
              END) LIKE ? ESCAPE '\\')`
      );
      // Escape LIKE wildcards — a user-typed "%" must match a literal "%",
      // not the whole table.
      const escaped = opts.q.replace(/[\\%_]/g, (ch) => `\\${ch}`);
      const like = `%${escaped}%`;
      params.push(like, like, like, like, like, like);
    }
    if (opts.caseTypeCode) {
      where.push("case_type_code = ?");
      params.push(opts.caseTypeCode);
    }
    if (opts.intake) {
      where.push("intake = ?");
      params.push(opts.intake);
    }
    const scope = this.scopePred("applicants", opts.caseTypes);
    if (scope.sql) {
      where.push(scope.sql.replace(/^ AND /, ""));
      params.push(...scope.params);
    }
    const now = new Date().toISOString();
    switch (opts.filter) {
      case "awaiting_docs":
        where.push("lifecycle IN ('application_received','documents_received') AND triage = 'Red'");
        break;
      case "human_review":
        where.push("lifecycle = 'awaiting_review'");
        break;
      case "complete":
        where.push("lifecycle IN ('documents_checked','verification','completed')");
        break;
      case "overdue":
        where.push("sla_due_at IS NOT NULL AND sla_handled_at IS NULL AND sla_due_at < ?");
        params.push(now);
        break;
    }
    const sql = `SELECT * FROM applicants ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY id DESC LIMIT ?`;
    params.push(opts.limit ?? 200);
    return this.db.prepare(sql).all(...params) as ApplicantRow[];
  }

  // ── Dashboard analytics (feature 30) ─────────────────────────────────────

  dashboardStats(demo?: number, caseTypes?: string[] | null): Record<string, number | string> {
    // Realm scope: every applicant-derived count filters by the caller's demo
    // flag so live admins never see seeded (mock) data and vice versa.
    // OR-8: the case-type scope applies to every count too.
    const scope = this.scopePred("a", caseTypes);
    const pred = (demo === undefined ? "" : " AND a.demo = ?") + scope.sql;
    const dp: unknown[] = demo === undefined ? [...scope.params] : [demo, ...scope.params];
    const one = (sql: string, p: unknown[] = []) => (this.db.prepare(sql).get(...p) as { n: number }).n;
    const applications = one(`SELECT COUNT(*) AS n FROM applicants a WHERE 1=1${pred}`, dp);
    // M-4: superseded documents are inactive everywhere else (case view,
    // CSV) — the dashboard must not count them either.
    const documents = one(
      `SELECT COUNT(*) AS n FROM documents d JOIN applicants a ON a.id = d.applicant_id WHERE d.is_duplicate = 0 AND d.superseded_by IS NULL${pred}`,
      dp
    );
    const autoHandled = one(
      `SELECT COUNT(*) AS n FROM decision_logs d JOIN applicants a ON a.id = d.applicant_id WHERE d.auto_sent = 1${pred}`,
      dp
    );
    const humanReview = one(`SELECT COUNT(*) AS n FROM applicants a WHERE a.lifecycle = 'awaiting_review'${pred}`, dp);
    const incomplete = one(
      `SELECT COUNT(*) AS n FROM applicants a WHERE a.lifecycle IN ('application_received','documents_received') AND a.triage = 'Red'${pred}`,
      dp
    );
    const completed = one(`SELECT COUNT(*) AS n FROM applicants a WHERE a.lifecycle = 'completed'${pred}`, dp);
    const overdue = one(
      `SELECT COUNT(*) AS n FROM applicants a WHERE a.sla_due_at IS NOT NULL AND a.sla_handled_at IS NULL AND a.sla_due_at < ? AND a.lifecycle NOT IN ('completed','verification')${pred}`,
      [new Date().toISOString(), ...dp]
    );
    // Avg time from email receipt → automated decision (minutes), last 7 days.
    // (Previously had no date filter and silently averaged all-time.)
    const avgRow = this.db
      .prepare(
        `SELECT AVG((julianday(d.timestamp) - julianday(e.at)) * 24 * 60) AS m
         FROM decision_logs d
         JOIN applicants a ON a.id = d.applicant_id
         JOIN emails e ON e.message_id = d.triggering_email_id AND e.direction = 'in'
         WHERE d.auto_sent = 1 AND d.timestamp > datetime('now', '-7 days')${pred}`
      )
      .get(...dp) as { m: number | null };
    const avgResponseMin = avgRow?.m && avgRow.m > 0 ? Math.round(avgRow.m * 10) / 10 : 0;
    // Avg time from queue → first staff action (hours).
    const avgReview = this.db
      .prepare(
        `SELECT AVG((julianday(h.at) - julianday(d.timestamp)) * 24) AS h
         FROM status_history h
         JOIN applicants a ON a.id = h.applicant_id
         JOIN (SELECT applicant_id, MAX(id) AS max_id FROM decision_logs WHERE auto_sent = 0 GROUP BY applicant_id) dl
           ON dl.applicant_id = h.applicant_id
         JOIN decision_logs d ON d.id = dl.max_id
         WHERE h.actor <> 'system' AND h.at >= d.timestamp${pred}`
      )
      .get(...dp) as { h: number | null };
    const avgReviewHours = avgReview?.h && avgReview.h > 0 ? Math.round(avgReview.h * 10) / 10 : 0;
    return { applications, documents, autoHandled, humanReview, incomplete, completed, overdue, avgResponseMin, avgReviewHours };
  }

  /**
   * Most common MISSING required documents across OPEN (not completed, not
   * in verification) cases — scoped by realm + caseTypes like every other
   * admin number. Each applicant counts once per missing type, judged by
   * the frozen requirement snapshot where present (else live rules), minus
   * their active (non-superseded) documents.
   */
  commonMissingDocs(demo?: number, caseTypes?: string[] | null, limit = 5): Array<{ type: string; count: number }> {
    const counts = new Map<string, number>();
    for (const a of this.allApplicants(demo, caseTypes)) {
      if (a.lifecycle === "completed" || a.lifecycle === "verification") continue;
      // The SAME slot semantics as decide(): fillSlots decides what counts as
      // present, so the tile must not count as missing a document the pipeline
      // already considers received. A literal type-set difference used to show
      // complete files as short.
      const present = this.listDocuments(a.id, { activeOnly: true }).map((d) => d.document_type);
      const { missing } = fillSlots(this.effectiveRequirements(a), present);
      for (const m of missing) counts.set(m.document_type, (counts.get(m.document_type) ?? 0) + 1);
    }
    return [...counts.entries()]
      .map(([type, count]) => ({ type, count }))
      .sort((x, y) => y.count - x.count)
      .slice(0, limit);
  }

  // ── Export (feature 38) ──────────────────────────────────────────────────

  allApplicants(demo?: number, caseTypes?: string[] | null): ApplicantRow[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (demo !== undefined) { where.push("demo = ?"); params.push(demo); }
    const scope = this.scopePred("applicants", caseTypes);
    if (scope.sql) { where.push(scope.sql.replace(/^ AND /, "")); params.push(...scope.params); }
    return this.db
      .prepare(`SELECT * FROM applicants${where.length ? " WHERE " + where.join(" AND ") : ""} ORDER BY id`)
      .all(...params) as ApplicantRow[];
  }

  // ═══════════════════════════ v3 additions ═══════════════════════════════

  // ── Conversation reconstruction (feature 4): one applicant may span many
  //    threads (phones, forwards, new subjects). The applicant record is the
  //    source of truth; threads are linked to it. ──────────────────────────

  findByEmailAny(emailAddress: string, organizationId?: number): ApplicantRow | undefined {
    // DEMO: an explicit organization never matches another tenant's contact.
    if (organizationId !== undefined) {
      return this.db
        .prepare("SELECT * FROM applicants WHERE email_address = ? AND COALESCE(organization_id, 1) = ? ORDER BY id LIMIT 1")
        .get(emailAddress.trim().toLowerCase(), organizationId) as ApplicantRow | undefined;
    }
    return this.db
      .prepare("SELECT * FROM applicants WHERE email_address = ? ORDER BY id LIMIT 1")
      .get(emailAddress.trim().toLowerCase()) as ApplicantRow | undefined;
  }

  linkThread(applicantId: number, threadId: string): void {
    this.db
      .prepare("INSERT OR IGNORE INTO applicant_threads (applicant_id, thread_id) VALUES (?, ?)")
      .run(applicantId, threadId);
  }

  threadsForApplicant(applicantId: number): string[] {
    const rows = this.db
      .prepare("SELECT thread_id FROM applicant_threads WHERE applicant_id = ? ORDER BY rowid")
      .all(applicantId) as Array<{ thread_id: string }>;
    return rows.map((r) => r.thread_id);
  }

  // ── Tasks (feature 25) ───────────────────────────────────────────────────

  addTask(applicantId: number, title: string, staffId: number | null): void {
    this.db.prepare("INSERT INTO tasks (applicant_id, title, staff_id) VALUES (?,?,?)").run(applicantId, title, staffId);
  }

  listTasks(applicantId: number): Array<{ id: number; title: string; done: number; display_name: string | null; created_at: string; done_at: string | null }> {
    return this.db
      .prepare(
        `SELECT t.id, t.title, t.done, t.created_at, t.done_at, u.display_name
         FROM tasks t LEFT JOIN staff_users u ON u.id = t.staff_id
         WHERE t.applicant_id = ? ORDER BY t.done, t.id`
      )
      .all(applicantId) as never[];
  }

  toggleTask(taskId: number, done: boolean): void {
    this.db
      .prepare("UPDATE tasks SET done = ?, done_at = ? WHERE id = ?")
      .run(done ? 1 : 0, done ? new Date().toISOString() : null, taskId);
  }

  // ── Automation config (features 17, 18) ──────────────────────────────────

  /**
   * May this category's automated reply go out by itself?
   *
   * Two switches, both off by default:
   *  1. the global `automation_mode` — while it is `draft`, EVERY automated
   *     reply waits for a human whatever any rule or case type says;
   *  2. an explicit per-category ALLOWLIST. A category sends only when it was
   *     deliberately added (`mode = 'auto'`); an empty allowlist means nothing
   *     is ever sent automatically. This used to be a blocklist, so switching
   *     the global mode to `auto` released every category at once.
   */
  automationMode(category: string, organizationId: number): "auto" | "draft" {
    if (!this.automationAllowedGlobally(organizationId)) return "draft";
    const owner = this.requireOrganizationId(organizationId, "automationMode");
    const row = this.db.prepare("SELECT mode FROM automation_config WHERE organization_id = ? AND category = ?").get(owner, category) as { mode: string } | undefined;
    return row?.mode === "auto" ? "auto" : "draft";
  }

  /** The single global switch: is automated sending released at all for this organization? */
  automationAllowedGlobally(organizationId: number): boolean {
    return this.getOrganizationSetting(organizationId, "automation_mode", "draft") !== "draft";
  }

  /**
   * The same switch as a value, for anything that displays it. Reads must not
   * pick their own default: the console used to ask `getSetting("automation_mode",
   * "auto")`, so on a database with no row for the key (never touched in
   * Settings, or purged) the screen promised `auto` while the pipeline held
   * every reply — a safety switch shown as the opposite of its state.
   */
  globalAutomationMode(organizationId: number): "auto" | "draft" {
    return this.automationAllowedGlobally(organizationId) ? "auto" : "draft";
  }

  /** Release (or hold) ONE organization's automated sending for one category. */
  setAutomationMode(category: string, mode: "auto" | "draft", organizationId: number): void {
    const owner = this.requireOrganizationId(organizationId, "setAutomationMode");
    this.db
      .prepare(
        "INSERT INTO automation_config (organization_id, category, mode) VALUES (?, ?, ?) ON CONFLICT(organization_id, category) DO UPDATE SET mode = excluded.mode"
      )
      .run(owner, category, mode);
  }

  allAutomationConfig(organizationId: number): Array<{ category: string; mode: string }> {
    const owner = this.requireOrganizationId(organizationId, "allAutomationConfig");
    return this.db
      .prepare("SELECT category, mode FROM automation_config WHERE organization_id = ? ORDER BY category")
      .all(owner) as never[];
  }

  /**
   * Re-categorise the latest incoming email of a case (used when triage put
   * an email in the wrong bucket). Returns false when the case has no
   * incoming email yet. The caller is responsible for the audit entry.
   */
  updateLatestEmailCategory(applicantId: number, category: EmailCategory): boolean {
    const info = this.db
      .prepare(
        `UPDATE emails SET category = ?
         WHERE id = (SELECT id FROM emails WHERE applicant_id = ? AND direction = 'in' ORDER BY at DESC, id DESC LIMIT 1)`
      )
      .run(category, applicantId);
    return info.changes > 0;
  }

  /**
   * Listener stats: one row per staff member.
   * - emailsReceived: incoming mail on cases currently assigned to them
   * - emailsSent: replies they personally approved/sent (audit trail)
   * - avgResponseMinutes: mean gap between an incoming email and the next
   *   outgoing reply on their assigned cases
   * - casesCompleted: distinct cases they moved to "completed"
   */
  staffStats(demo?: number, organizationId?: number): StaffStatsRow[] {
    const staff = this.listStaff(organizationId);
    const demoSql = demo === undefined ? "" : " AND a.demo = ?";
    const dp: unknown[] = demo === undefined ? [] : [demo];
    const qAssigned = this.db.prepare(`SELECT COUNT(*) AS c FROM applicants a WHERE a.assigned_to = ?${demoSql}`);
    const qReceived = this.db.prepare(
      `SELECT COUNT(*) AS c FROM emails e
       JOIN applicants a ON a.id = e.applicant_id
       WHERE e.direction = 'in' AND a.assigned_to = ?${demoSql}`
    );
    const qSent = this.db.prepare(
      `SELECT COUNT(*) AS c FROM audit_log
       WHERE actor = ? AND event IN ('email_sent_manual','human_override')`
    );
    const qCompleted = this.db.prepare(
      `SELECT COUNT(DISTINCT h.applicant_id) AS c FROM status_history h
       JOIN applicants a ON a.id = h.applicant_id
       WHERE h.actor = ? AND h.to_status = 'completed'${demoSql}`
    );
    const qAvg = this.db.prepare(
      `SELECT AVG((julianday(o.at) - julianday(i.at)) * 1440.0) AS mins
       FROM emails i
       JOIN applicants a ON a.id = i.applicant_id
       JOIN emails o ON o.applicant_id = i.applicant_id AND o.direction = 'out'
         AND o.at = (SELECT MIN(o2.at) FROM emails o2
                     WHERE o2.applicant_id = i.applicant_id
                       AND o2.direction = 'out' AND o2.at > i.at)
       WHERE i.direction = 'in' AND a.assigned_to = ?${demoSql}`
    );
    return staff.map((s) => {
      const assigned = (qAssigned.get(s.id, ...dp) as { c: number }).c;
      const received = (qReceived.get(s.id, ...dp) as { c: number }).c;
      const sent = (qSent.get(s.username) as { c: number }).c;
      const completed = (qCompleted.get(s.username, ...dp) as { c: number }).c;
      const avg = qAvg.get(s.id, ...dp) as { mins: number | null };
      return {
        id: s.id,
        username: s.username,
        display_name: s.display_name,
        role: s.role,
        active: s.active,
        demo: s.demo ?? 0,
        assignedCases: assigned,
        emailsReceived: received,
        emailsSent: sent,
        avgResponseMinutes: avg.mins === null || avg.mins === undefined ? null : Math.round(avg.mins),
        casesCompleted: completed,
      };
    });
  }

  // ── Intakes with deadlines (features 20, 21) ─────────────────────────────

  listIntakeRows(organizationId = 1): Array<{ name: string; deadline: string | null }> {
    return this.db.prepare("SELECT name, deadline FROM intakes WHERE organization_id = ? ORDER BY rowid").all(organizationId) as never[];
  }

  addIntakeWithDeadline(name: string, deadline: string | null, organizationId = 1): void {
    this.db
      .prepare("INSERT INTO intakes (organization_id, name, deadline) VALUES (?, ?, ?) ON CONFLICT(organization_id, name) DO UPDATE SET deadline = excluded.deadline")
      .run(organizationId, name, deadline);
  }

  intakeDeadline(intake: string | null, organizationId = 1): string | null {
    if (!intake) return null;
    const row = this.db.prepare("SELECT deadline FROM intakes WHERE organization_id = ? AND name = ?").get(organizationId, intake) as { deadline: string | null } | undefined;
    return row?.deadline ?? null;
  }

  // ── Automatic follow-ups (feature 13) ────────────────────────────────────

  /**
   * @param baseAt when set, (re)arms the ladder base date — rung N fires at
   * base + ladder[N] days, so "3,7,10" means Day 3 / Day 7 / Day 10 from the
   * first notice, not stacked intervals.
   */
  setFollowup(applicantId: number, rung: number, nextAt: string | null, baseAt?: string | null, action?: string): void {
    if (action !== undefined) {
      this.db
        .prepare("UPDATE applicants SET followup_rung = ?, followup_next_at = ?, followup_base_at = ?, followup_action = ?, updated_at = ? WHERE id = ?")
        .run(rung, nextAt, baseAt ?? null, action, nowIso(), applicantId);
    } else if (baseAt !== undefined) {
      this.db
        .prepare("UPDATE applicants SET followup_rung = ?, followup_next_at = ?, followup_base_at = ?, updated_at = ? WHERE id = ?")
        .run(rung, nextAt, baseAt, nowIso(), applicantId);
    } else {
      this.db
        .prepare("UPDATE applicants SET followup_rung = ?, followup_next_at = ?, updated_at = ? WHERE id = ?")
        .run(rung, nextAt, nowIso(), applicantId);
    }
  }

  /**
   * Optimistic rung claim for the follow-up ladder: advance rung + next_at in
   * ONE update guarded on the rung the sweeper READ. Two sweepers holding the
   * same stale due-list — one holds the row, one drafts a duplicate — used to
   * both write; with the claim, exactly one wins by definition of changes>0.
   */
  claimFollowupRung(applicantId: number, expectedRung: number, nextRung: number, nextAt: string | null): boolean {
    const res = this.db
      .prepare(
        `UPDATE applicants SET followup_rung = ?, followup_next_at = ?
         WHERE id = ? AND followup_rung = ?
           AND lifecycle IN ('application_received','documents_received')`
      )
      .run(nextRung, nextAt, applicantId, expectedRung);
    return res.changes > 0;
  }

  dueFollowUps(now: string): ApplicantRow[] {
    return this.db
      .prepare(
        `SELECT * FROM applicants
         WHERE followup_next_at IS NOT NULL AND followup_next_at <= ?
           AND lifecycle IN ('application_received','documents_received')`
      )
      .all(now) as ApplicantRow[];
  }

  // ── Unanswered email detection (feature 1) ───────────────────────────────

  unansweredCases(caseTypes?: string[] | null, demo?: number): Array<{ applicant: ApplicantRow; lastInAt: string; hours: number }> {
    // Any outgoing email (automated or human) counts as "answered" — that is
    // the specified behavior (a factual auto-reply IS a reply). Batched into
    // one query; previously this ran one query per applicant (N+1).
    const scope = this.scopePred("a", caseTypes);
    const realm = demo === undefined ? "" : " AND a.demo = ?";
    const params = demo === undefined ? scope.params : [demo, ...scope.params];
    const rows = this.db
      .prepare(
        `SELECT a.id AS aid, MAX(e.at) AS last_in
         FROM applicants a
         JOIN emails e ON e.applicant_id = a.id AND e.direction = 'in'
         WHERE a.lifecycle NOT IN ('completed')${realm}${scope.sql}
         GROUP BY a.id`
      )
      .all(...params) as Array<{ aid: number; last_in: string }>;
    if (rows.length === 0) return [];
    const replies = this.db
      .prepare(
        `SELECT applicant_id, MAX(at) AS last_out
         FROM emails
         WHERE direction = 'out' AND applicant_id IN (${rows.map(() => "?").join(",")})
         GROUP BY applicant_id`
      )
      .all(...rows.map((r) => r.aid)) as Array<{ applicant_id: number; last_out: string }>;
    const lastOut = new Map(replies.map((r) => [r.applicant_id, r.last_out]));
    const out: Array<{ applicant: ApplicantRow; lastInAt: string; hours: number }> = [];
    const now = Date.now();
    for (const r of rows) {
      const outAt = lastOut.get(r.aid);
      if (outAt && outAt >= r.last_in) continue;
      const a = this.getApplicant(r.aid);
      if (!a) continue;
      out.push({ applicant: a, lastInAt: r.last_in, hours: Math.max(0, Math.round((now - new Date(r.last_in).getTime()) / 3600_000)) });
    }
    return out.sort((x, y) => y.hours - x.hours);
  }

  // ── Analytics (features 28–31) ───────────────────────────────────────────

  categoryCounts(caseTypes?: string[] | null, demo?: number): Array<{ category: string; n: number }> {
    const scope = this.scopePred("a", caseTypes);
    const realm = demo === undefined ? "" : " AND a.demo = ?";
    const params = demo === undefined ? scope.params : [demo, ...scope.params];
    return this.db
      .prepare(
        `SELECT coalesce(e.category,'other') AS category, COUNT(*) AS n
         FROM emails e JOIN applicants a ON a.id = e.applicant_id
         WHERE e.direction = 'in'${realm}${scope.sql} GROUP BY e.category ORDER BY n DESC`
      )
      .all(...params) as never[];
  }

  /** Round 10: the three current markings per case (applicants.triage),
   *  realm- and case-type-scoped like every other dashboard number. */
  triageCounts(demo?: number, caseTypes?: string[] | null): { green: number; orange: number; red: number } {
    const scope = this.scopePred("a", caseTypes);
    const dp: unknown[] = demo === undefined ? [...scope.params] : [demo, ...scope.params];
    const pred = (demo === undefined ? "" : " AND a.demo = ?") + scope.sql;
    const one = (sql: string) => (this.db.prepare(sql).get(...dp) as { n: number }).n;
    return {
      green: one(`SELECT COUNT(*) AS n FROM applicants a WHERE a.triage = 'Green'${pred}`),
      orange: one(`SELECT COUNT(*) AS n FROM applicants a WHERE a.triage = 'Orange'${pred}`),
      red: one(`SELECT COUNT(*) AS n FROM applicants a WHERE a.triage = 'Red'${pred}`),
    };
  }

  accuracyStats(demo?: number, caseTypes?: string[] | null): Record<string, number> {
    const scope = this.scopePred("a", caseTypes);
    const dp: unknown[] = demo === undefined ? [...scope.params] : [demo, ...scope.params];
    const pred = (demo === undefined ? "" : " AND a.demo = ?") + scope.sql;
    const one = (sql: string) => (this.db.prepare(sql).get(...dp) as { n: number }).n;
    return {
      greenCases: one(`SELECT COUNT(*) AS n FROM decision_logs d JOIN applicants a ON a.id = d.applicant_id WHERE d.computed_status = 'Green'${pred}`),
      watcherCatches: one(`SELECT COUNT(*) AS n FROM audit_log l JOIN applicants a ON a.id = l.applicant_id WHERE l.event = 'watcher_downgrade'${pred}`),
      humanOverrides: one(`SELECT COUNT(*) AS n FROM audit_log l JOIN applicants a ON a.id = l.applicant_id WHERE l.event = 'human_override'${pred}`),
      sendErrors: one(`SELECT COUNT(*) AS n FROM audit_log l JOIN applicants a ON a.id = l.applicant_id WHERE l.event = 'send_failed'${pred}`),
      autoSends: one(`SELECT COUNT(*) AS n FROM emails e JOIN applicants a ON a.id = e.applicant_id WHERE e.direction = 'out' AND e.auto = 1${pred}`),
      humanSends: one(`SELECT COUNT(*) AS n FROM emails e JOIN applicants a ON a.id = e.applicant_id WHERE e.direction = 'out' AND e.auto = 0${pred}`),
      reopened: one(`SELECT COUNT(*) AS n FROM audit_log l JOIN applicants a ON a.id = l.applicant_id WHERE l.event = 'case_reopened'${pred}`),
    };
  }


  // ── Data retention (feature 38) ──────────────────────────────────────────

  /**
   * List aged Mail rows that have no case for ONE organization. `at` is the
   * message's received/sent timestamp; `julianday` accepts SQLite and ISO
   * values, while an invalid timestamp safely fails the predicate and is kept.
   * Applicant-less mail has no demo marker and is treated as live mail, as it
   * is in the Mail window; demo/live filtering therefore applies only to cases.
   */
  dueUnlinkedEmails(organizationId: number, cutoffIso: string): RetentionUnlinkedEmail[] {
    const owner = this.requireOrganizationId(organizationId, "dueUnlinkedEmails");
    return this.db.prepare(`SELECT * FROM emails
      WHERE organization_id=? AND applicant_id IS NULL AND julianday(at) < julianday(?)
      ORDER BY at, id`).all(owner, cutoffIso) as RetentionUnlinkedEmail[];
  }

  /**
   * Persist an authenticated archive and remove one no-case Mail row under an
   * IMMEDIATE transaction. Ownership, linkage and age are rechecked so a stale
   * candidate cannot cross tenant boundaries; archive failure rolls back.
   */
  archiveAndDeleteDueUnlinkedEmail(
    emailId: number,
    organizationId: number,
    cutoffIso: string,
    retentionDays: number,
    writeArchive: (record: RetentionEmailArchiveRecord) => void,
  ): number | undefined {
    const owner = this.requireOrganizationId(organizationId, "archiveAndDeleteDueUnlinkedEmail");
    const tx = this.db.transaction(() => {
      const email = this.db.prepare("SELECT * FROM emails WHERE id=? AND organization_id=? AND applicant_id IS NULL")
        .get(emailId, owner) as RetentionUnlinkedEmail | undefined;
      if (!email || !retentionDue(email.at, cutoffIso)) return undefined;

      const record: RetentionEmailArchiveRecord = {
        archive_type: "unlinked_email",
        archived_at: nowIso(),
        retention_days: retentionDays,
        email,
      };
      writeArchive(record);
      const removed = this.db.prepare("DELETE FROM emails WHERE id=? AND organization_id=? AND applicant_id IS NULL")
        .run(emailId, owner);
      if (removed.changes !== 1) throw new Error("no-case email changed during retention; no data was removed");
      return email.id;
    });
    return tx.immediate();
  }

  /**
   * Build a complete archive snapshot and delete its live rows under one
   * IMMEDIATE transaction. The writer must persist/verify the snapshot before
   * returning; a thrown file/encryption error rolls the database transaction
   * back. Re-checking the lifecycle and cutoff here prevents a stale candidate
   * list from deleting a case changed while the sweep was in progress.
   */
  archiveAndDeleteDueApplicant(
    applicantId: number,
    cutoffIso: string,
    retentionDays: number,
    writeArchive: (record: RetentionArchiveRecord) => void,
  ): string | undefined {
    const tx = this.db.transaction(() => {
      const applicant = this.getApplicant(applicantId);
      if (!applicant || applicant.lifecycle !== "completed" || !retentionDue(applicant.updated_at, cutoffIso)) {
        return undefined;
      }
      const record: RetentionArchiveRecord = {
        archived_at: nowIso(),
        retention_days: retentionDays,
        applicant,
        documents: this.listDocuments(applicantId, { activeOnly: false }),
        emails: this.emailsForApplicant(applicantId),
        inbound_attachments: (this.db.prepare(`SELECT id, message_id, attachment_index, filename, mime, byte_size, sha256, received_at, content
          FROM inbound_attachments WHERE organization_id=? AND applicant_id=? ORDER BY id`)
          .all(applicant.organization_id ?? 1, applicantId) as Array<Record<string, unknown>>).map((file) => {
            const content = Buffer.isBuffer(file.content) ? file.content : Buffer.from(file.content as Uint8Array);
            const { content: _content, ...metadata } = file;
            return { ...metadata, content_base64: content.toString("base64") };
          }),
        flags: this.activeFlags(applicantId),
        notes: this.notesForApplicant(applicantId),
        status_history: this.statusHistory(applicantId),
        decision_logs: this.decisionLogs(applicantId),
        audit: this.auditForApplicant(applicantId),
        // The delivery-attempt ledger outlives the case in the archive too:
        // a held_ambiguous attempt is the ONLY record that a possibly-sent
        // email ever left the building (no outbound emails row exists for
        // it), so retention must preserve it alongside the audit trail.
        delivery_attempts: this.listDeliveryAttemptsForApplicant(applicantId, applicant.organization_id ?? 1),
      };
      writeArchive(record);
      this.deleteApplicantFull(applicantId);
      return applicant.ref_number;
    });
    return tx.immediate();
  }

  /** Fully remove an applicant's data (used after archiving). */
  deleteApplicantFull(applicantId: number): void {
    const tx = this.db.transaction(() => {
      const applicant = this.getApplicant(applicantId);
      const organizationId = applicant?.organization_id ?? 1;
      const attachmentHashes = this.db.prepare(`SELECT DISTINCT sha256 FROM inbound_attachments
        WHERE organization_id=? AND applicant_id=?`).all(organizationId, applicantId) as Array<{ sha256: string }>;
      for (const { sha256 } of attachmentHashes) {
        // Vision results contain extracted text/fields. They are tenant-scoped,
        // but retention must remove them with the original case as well.
        this.db.prepare("DELETE FROM gemini_cache WHERE sha256=?").run(`org:${organizationId}:${sha256}`);
      }
      for (const t of ["documents", "inbound_attachments", "flags", "emails", "notes", "tasks", "decision_logs", "status_history", "audit_log", "outbox", "applicant_threads", "notifications", "evaluations", "webhook_claims", "delivery_attempts"]) {
        this.db.prepare(`DELETE FROM ${t} WHERE applicant_id = ?`).run(applicantId);
      }
      // The delivery log is kept, but disowned: it is the record that a call
      // arrived (an operator's only trace of a burst of traffic), not the
      // applicant's data. Its foreign key is cleared and the contact address it
      // quoted goes with the case, so nothing about the person survives the
      // retention deletion that the archive record does not already hold.
      this.db
        .prepare("UPDATE webhook_deliveries SET applicant_id = NULL, ref_number = '', sender_email = '', metadata = '{}' WHERE applicant_id = ?")
        .run(applicantId);
      this.db.prepare("DELETE FROM applicants WHERE id = ?").run(applicantId);
    });
    tx();
  }

  /**
   * Purge audit_log rows strictly older than cutoffIso (D2 retention).
   * Demo-realm rows are excluded unless realm is undefined (all realms).
   * Billing audit events (billing_audit_events) are never touched.
   */
  purgeDueAuditLogs(cutoffIso: string, realm?: number, dryRun = false): number {
    const rows = (realm === 0
      ? this.db.prepare(`SELECT al.id, al.at FROM audit_log al
          LEFT JOIN applicants a ON a.id = al.applicant_id
          WHERE al.applicant_id IS NULL OR COALESCE(a.demo, 0) = 0`).all()
      : this.db.prepare("SELECT id, at FROM audit_log").all()
    ) as Array<{ id: number; at: string }>;

    const dueIds: number[] = [];
    for (const r of rows) {
      if (retentionDue(r.at, cutoffIso)) {
        dueIds.push(r.id);
      }
    }

    if (dryRun || dueIds.length === 0) return dueIds.length;

    return this.db.transaction(() => {
      const stmt = this.db.prepare("DELETE FROM audit_log WHERE id = ?");
      let deleted = 0;
      for (const id of dueIds) {
        deleted += stmt.run(id).changes;
      }
      return deleted;
    }).immediate();
  }

  /**
   * The per-organization RECONNECT FLOOR (D2 / F2): the instant before which a
   * NORMAL sync must not process mail for this organization.
   *
   * It is stored on the organization (not on the connection row, which a
   * disconnect/reconnect rewrites), so it survives reconnection, and it only
   * ever moves forward. null means "this organization's processed-mail ledger
   * has never been purged" — the behaviour before the floor existed.
   *
   * Only the operator-explicit backfill (`lookbackDays` supplied to
   * syncOrganizationMailbox) ignores it.
   */
  getReconnectFloorAt(organizationId: number): string | null {
    const owner = this.requireOrganizationId(organizationId, "getReconnectFloorAt");
    const row = this.db.prepare("SELECT reconnect_floor_at FROM organizations WHERE id = ?")
      .get(owner) as { reconnect_floor_at: string | null } | undefined;
    return row?.reconnect_floor_at || null;
  }

  /**
   * Raise (never lower) one organization's reconnect floor. Called ONLY by the
   * processed-mail ledger purge, and only when that purge actually deleted
   * rows. An unparseable instant is ignored rather than invented: an unusable
   * floor must never silently suppress mail.
   */
  private raiseReconnectFloorAt(organizationId: number, disconnectInstant: string): void {
    const owner = this.requireOrganizationId(organizationId, "raiseReconnectFloorAt");
    const next = instantIso(disconnectInstant);
    if (!next) return;
    const current = this.getReconnectFloorAt(owner);
    const currentInstant = current ? instantIso(current) : null;
    if (currentInstant && currentInstant >= next) return; // never move backward
    this.db.prepare("UPDATE organizations SET reconnect_floor_at = ? WHERE id = ?").run(next, owner);
  }

  /**
   * Purge completed processed_emails rows for organizations whose mailbox has been
   * disconnected for strictly more than 90 days (D2 retention).
   * In-flight claims (completed_at IS NULL) and active connections are never purged.
   * intake_processing_usage and organization_mail_connection_claims are never touched.
   *
   * When this actually deletes rows for an organization, that organization's
   * reconnect floor is raised to the disconnect instant this sweep used — so a
   * later reconnect cannot re-ingest mail whose "already processed" record was
   * just discarded. A dry run deletes nothing and therefore sets no floor.
   */
  purgeDueProcessedEmails(cutoffIso: string, dryRun = false): number {
    const orgRows = this.db.prepare(`SELECT DISTINCT organization_id FROM processed_emails
      UNION SELECT DISTINCT organization_id FROM organization_mailbox_connections`).all() as Array<{ organization_id: number }>;

    let totalPurged = 0;
    for (const { organization_id } of orgRows) {
      const activeMailbox = this.db.prepare(
        "SELECT 1 FROM organization_mailbox_connections WHERE organization_id = ? AND active = 1 LIMIT 1"
      ).get(organization_id);
      if (activeMailbox) continue;

      const connectedMail = this.db.prepare(
        "SELECT 1 FROM organization_mail_connections WHERE organization_id = ? AND lifecycle_state = 'connected' LIMIT 1"
      ).get(organization_id);
      if (connectedMail) continue;

      const mailboxRows = this.db.prepare(
        "SELECT active, disconnected_at FROM organization_mailbox_connections WHERE organization_id = ?"
      ).all(organization_id) as Array<{ active: number; disconnected_at: string | null }>;

      // The disconnect instant this sweep judged due — the one the reconnect
      // floor must be set to if rows are actually deleted below.
      let disconnectInstant: string;
      if (mailboxRows.length === 0) {
        const mailConn = this.db.prepare(
          "SELECT lifecycle_state, updated_at FROM organization_mail_connections WHERE organization_id = ?"
        ).get(organization_id) as { lifecycle_state: string; updated_at: string } | undefined;
        if (!mailConn || mailConn.lifecycle_state !== "disconnected") continue;
        if (!retentionDue(mailConn.updated_at, cutoffIso)) continue;
        disconnectInstant = mailConn.updated_at;
      } else {
        if (mailboxRows.some((m) => m.active === 1)) continue;
        let maxDisconnectedAt: string | null = null;
        let hasInvalid = false;
        for (const m of mailboxRows) {
          if (!m.disconnected_at) {
            hasInvalid = true;
            break;
          }
          if (!maxDisconnectedAt || m.disconnected_at > maxDisconnectedAt) {
            maxDisconnectedAt = m.disconnected_at;
          }
        }
        if (hasInvalid || !maxDisconnectedAt) continue;
        if (!retentionDue(maxDisconnectedAt, cutoffIso)) continue;
        disconnectInstant = maxDisconnectedAt;
      }

      if (dryRun) {
        const count = (this.db.prepare(
          "SELECT COUNT(*) AS n FROM processed_emails WHERE organization_id = ? AND completed_at IS NOT NULL"
        ).get(organization_id) as { n: number }).n;
        totalPurged += count;
      } else {
        const result = this.db.transaction(() => {
          const deleted = this.db.prepare(
            "DELETE FROM processed_emails WHERE organization_id = ? AND completed_at IS NOT NULL"
          ).run(organization_id).changes;
          // IF AND ONLY IF rows were really deleted: this organization's
          // already-processed record is gone, so normal sync must not treat
          // pre-disconnect mail as new.
          if (deleted > 0) this.raiseReconnectFloorAt(organization_id, disconnectInstant);
          return deleted;
        }).immediate();
        totalPurged += result;
      }
    }
    return totalPurged;
  }

  /**
   * Purge dead_letters metadata (D2 retention):
   * - 30 days after resolution (resolved_at is set and strictly older than resolvedCutoffIso)
   * - 90 days from created_at for unresolved rows (resolved_at is null/empty and created_at strictly older than unresolvedCutoffIso)
   * - ONLY if NOT on investigation hold (hold = 0).
   * Demo-realm rows are excluded unless realm is undefined.
   *
   * A PARKED row (dead = 1) is governed SOLELY by the unresolved created_at
   * path, whatever an earlier resolution left behind: parking a message means a
   * human still owns it, so the 30-day-after-resolution clock must never delete
   * it. Investigation hold blocks both paths.
   */
  purgeDueDeadLetters(resolvedCutoffIso: string, unresolvedCutoffIso: string, realm?: number, dryRun = false): number {
    const rows = (realm === 0
      ? this.db.prepare("SELECT id, created_at, resolved_at, dead, hold FROM dead_letters WHERE demo = 0").all()
      : this.db.prepare("SELECT id, created_at, resolved_at, dead, hold FROM dead_letters").all()
    ) as Array<{ id: number; created_at: string; resolved_at: string | null; dead: number; hold: number }>;

    const dueIds: number[] = [];
    for (const r of rows) {
      if (r.hold === 1 || r.hold > 0) continue;

      // Resolution aging applies only to rows that are NOT parked. A dead row
      // falls through to the unresolved created_at path below.
      if (r.dead === 0 && r.resolved_at) {
        if (retentionDue(r.resolved_at, resolvedCutoffIso)) {
          dueIds.push(r.id);
        }
      } else {
        if (retentionDue(r.created_at, unresolvedCutoffIso)) {
          dueIds.push(r.id);
        }
      }
    }

    if (dryRun || dueIds.length === 0) return dueIds.length;

    return this.db.transaction(() => {
      const stmt = this.db.prepare("DELETE FROM dead_letters WHERE id = ?");
      let deleted = 0;
      for (const id of dueIds) {
        deleted += stmt.run(id).changes;
      }
      return deleted;
    }).immediate();
  }

  // ═══ Evidence rules engine (round 18) ══════════════════════════════════

  // ── OR-8: visibility scoping — the ONLY place scope is decided ─────────

  /** The case types a staff member may see.
   *
   * null = deliberately unscoped/full visibility (the default), a non-empty
   * array = assigned case types, and [] = deliberately no access. Keeping the
   * last state in staff_users makes an empty scope real instead of silently
   * turning it into unrestricted access.
   */
  visibleCaseTypesFor(staff: { id: number; role: string }): string[] | null {
    if (staff.role === "admin") return null;
    const rows = this.caseTypeScopesFor(staff.id);
    if (rows.length) return rows;
    return this.caseTypeScopeModeFor(staff.id) === "none" ? [] : null;
  }

  /** The case-list scope for a staff member — their case-type scope
   *  (visibleCaseTypesFor) PLUS their organization, so queues, dashboards,
   *  mail and search never mix tenants. Pass it anywhere a `caseTypes` scope
   *  is accepted. */
  caseScopeFor(staff: { id: number; role: string; organization_id?: number | null }): string[] {
    const caseTypes = this.visibleCaseTypesFor(staff);
    return Object.assign(caseTypes ? [...caseTypes] : [], { organizationId: staff.organization_id ?? 1, allCaseTypes: caseTypes === null });
  }

  /** Switch an admin's active organization (the sidebar switcher). */
  setActiveOrganization(staffId: number, organizationId: number): void {
    if (!this.getOrganization(organizationId)) throw new Error("Unknown organization");
    this.db.prepare("UPDATE staff_users SET active_organization_id = ? WHERE id = ?").run(organizationId, staffId);
  }

  /** Would this staff member see this case anywhere in the console? A case is
   * only visible inside its own organization, and scoped staff only see the
   * case types assigned to them; a case with no case type is never shared with
   * scoped staff. */
  applicantVisibleTo(staff: { id: number; role: string; organization_id?: number | null }, a: ApplicantRow): boolean {
    return this.caseTypeVisibleTo(staff, a);
  }

  /** SQL predicate restricting case rows to the given case-type codes.
   * `caseTypes === null/undefined` = full visibility; an EMPTY scoped list
   * matches nothing (never accidentally everything); a case with no case type
   * is never shared with scoped staff. */
  private scopePred(alias: string, caseTypes?: string[] | null): { sql: string; params: string[] } {
    if (caseTypes === undefined || caseTypes === null) return { sql: "", params: [] };
    const org = (caseTypes as ScopeTag).organizationId;
    const orgSql = org !== undefined ? ` AND COALESCE(${alias}.organization_id, 1) = ${Number(org)}` : "";
    if (isAllCaseTypes(caseTypes)) return { sql: orgSql, params: [] };
    if (caseTypes.length === 0) return { sql: " AND 0 = 1", params: [] };
    const marks = caseTypes.map(() => "?").join(",");
    return {
      sql: `${orgSql} AND EXISTS (SELECT 1 FROM case_types ct WHERE ct.id = ${alias}.case_type_id AND UPPER(ct.code) IN (${marks}))`,
      params: caseTypes.map((code) => code.toUpperCase()),
    };
  }

  // ── Staff visibility scopes (OR-8: case type × staff matrix) ────────────


  /** Replace a staff member's whole case-type set in ONE action. An empty set
   * is an explicit no-access scope; use clearCaseTypeScopes() to restore full
   * visibility. */
  setCaseTypeScopes(staffId: number, caseTypes: string[]): void {
    const clean = [...new Set(caseTypes.map((x) => x.trim().toUpperCase()).filter(Boolean))];
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM staff_case_type_scopes WHERE staff_id = ?").run(staffId);
      this.db.prepare("UPDATE staff_users SET case_type_scope_mode = ? WHERE id = ?").run(clean.length ? "scoped" : "none", staffId);
      const insert = this.db.prepare("INSERT OR IGNORE INTO staff_case_type_scopes (staff_id, case_type_code) VALUES (?,?)");
      for (const code of clean) insert.run(staffId, code);
    })();
  }

  /** Restore an officer's default full visibility explicitly. */
  clearCaseTypeScopes(staffId: number): void {
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM staff_case_type_scopes WHERE staff_id = ?").run(staffId);
      this.db.prepare("UPDATE staff_users SET case_type_scope_mode = 'unscoped' WHERE id = ?").run(staffId);
    })();
  }

  caseTypeScopeModeFor(staffId: number): "unscoped" | "scoped" | "none" {
    const row = this.db.prepare("SELECT case_type_scope_mode FROM staff_users WHERE id = ?").get(staffId) as { case_type_scope_mode?: string } | undefined;
    if (row?.case_type_scope_mode === "none" || row?.case_type_scope_mode === "scoped") return row.case_type_scope_mode;
    return "unscoped";
  }

  caseTypeScopesFor(staffId: number): string[] {
    const rows = this.db.prepare("SELECT case_type_code FROM staff_case_type_scopes WHERE staff_id = ? ORDER BY case_type_code").all(staffId) as Array<{ case_type_code: string }>;
    return rows.map((r) => r.case_type_code);
  }

  /** Row-level twin of scopePred. */
  caseTypeVisibleTo(staff: { id: number; role: string; organization_id?: number | null }, a: ApplicantRow): boolean {
    if ((a.organization_id ?? 1) !== (staff.organization_id ?? 1)) return false;
    const scope = this.visibleCaseTypesFor(staff);
    if (!scope) return true;
    if (!a.case_type_id) return false;
    const code = this.caseTypeForCase(a.id)?.code;
    return Boolean(code) && scope.map((x) => x.toUpperCase()).includes(String(code).toUpperCase());
  }







  // ── Evaluations ────────────────────────────────────────────────────────────

  insertEvaluation(row: {
    applicant_id: number;
    set_id: number | null;
    /** The case type this evaluation ran against (column renamed by C2). */
    case_type_code: string | null;
    system: string | null;
    set_version: number | null;
    result: string;
    routing: string;
    reason: string;
    reason_code: string;
    detail: string;
    rule_snapshot: string;
  }): number {
    const res = this.db
      .prepare(
        `INSERT INTO evaluations (applicant_id, set_id, case_type_code, system, set_version, result, routing, reason, reason_code, detail, rule_snapshot)
         VALUES (?,?,?,?,?,?,?,?,?,?,?)`
      )
      .run(row.applicant_id, row.set_id, row.case_type_code, row.system, row.set_version, row.result, row.routing, row.reason, row.reason_code, row.detail, row.rule_snapshot);
    return Number(res.lastInsertRowid);
  }

  latestEvaluation(applicantId: number): (import("../types").EvaluationReport & { id: number }) | null {
    const r = this.db
      .prepare("SELECT * FROM evaluations WHERE applicant_id = ? ORDER BY id DESC LIMIT 1")
      .get(applicantId) as Record<string, unknown> | undefined;
    if (!r) return null;
    try {
      const report = JSON.parse(String(r.detail)) as import("../types").EvaluationReport;
      return { ...report, id: r.id as number };
    } catch {
      return null;
    }
  }

  evaluationsForApplicant(applicantId: number): Array<{ id: number; result: string; routing: string; reason: string; evaluated_at: string; set_version: number | null; system: string | null }> {
    return this.db
      .prepare("SELECT id, result, routing, reason, evaluated_at, set_version, system FROM evaluations WHERE applicant_id = ? ORDER BY id DESC LIMIT 50")
      .all(applicantId) as never[];
  }

  // ── Vision cache (round 19) ──────────────────────────────────────────────
  // Gemini results cached by content SHA-256 so the same bytes are never paid
  // for twice; a dead vision model can replay the last-known reading instead
  // of failing the document.

  visionCacheGet(sha256: string, organizationId = 1): VisionExtraction | null {
    // Prefix every tenant, including the legacy/default organization, so a
    // pre-migration global cache row can never become a cross-tenant hit.
    const cacheKey = `org:${organizationId}:${sha256}`;
    const r = this.db.prepare("SELECT result_json FROM gemini_cache WHERE sha256 = ?").get(cacheKey) as
      | { result_json: string }
      | undefined;
    if (!r) return null;
    try {
      const parsed = JSON.parse(r.result_json);
      // A corrupt/truncated cache row is a MISS, never trusted data.
      if (!isValidCachedVision(parsed)) {
        this.db.prepare("DELETE FROM gemini_cache WHERE sha256 = ?").run(cacheKey);
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  visionCacheSet(sha256: string, result: VisionExtraction, organizationId = 1): void {
    const cacheKey = `org:${organizationId}:${sha256}`;
    this.db
      .prepare(
        `INSERT INTO gemini_cache (sha256, result_json) VALUES (?, ?)
         ON CONFLICT(sha256) DO UPDATE SET result_json = excluded.result_json`
      )
      .run(cacheKey, JSON.stringify(result));
  }

  visionCallsToday(): number {
    const today = new Date().toISOString().slice(0, 10);
    const key = `gemini_calls_${today}`;
    const val = this.getSetting(key, "0");
    const n = Number(val);
    return Number.isFinite(n) ? n : 0;
  }

  noteVisionCall(): void {
    const today = new Date().toISOString().slice(0, 10);
    const key = `gemini_calls_${today}`;
    this.setSetting(key, String(this.visionCallsToday() + 1));
    // One counter row per day accumulates forever otherwise; drop the rest.
    this.db
      .prepare(`DELETE FROM settings WHERE key LIKE 'gemini_calls_%' AND key <> ?`)
      .run(key);
  }

  /** Adapter factory: tenant-scoped cache, global emergency daily budget, tenant AI meter. */
  visionCacheStore(): VisionCacheStore {
    return {
      get: (sha, organizationId = 1) => this.visionCacheGet(sha, organizationId),
      set: (sha, result, organizationId = 1) => this.visionCacheSet(sha, result, organizationId),
      callsToday: () => this.visionCallsToday(),
      noteCall: () => this.noteVisionCall(),
      callsThisMonth: (organizationId) => {
        const monthStart = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1)).toISOString();
        return (this.db.prepare(`SELECT COUNT(*) AS n FROM ai_usage_events
          WHERE organization_id=? AND datetime(created_at)>=datetime(?)`).get(organizationId, monthStart) as { n: number }).n;
      },
      recordUsageCall: (input) => recordAiUsageCall(this.db, input),
    };
  }

  // ── Dead-letter queue (round 19) ─────────────────────────────────────────
  // Poison mail accumulates attempts here; after DEAD_LETTER_MAX_ATTEMPTS it
  // is parked (dead=1) and surfaced to a human instead of being retried
  // forever.

  deadLetterMaxAttempts(): number {
    const n = Number(this.getSetting("dead_letter_max_attempts", "5"));
    return Number.isFinite(n) && n > 0 ? n : 5;
  }

  // Dead letters are scoped to the CONNECTION that fetched the message: two
  // organizations may hold the same message id (a shared message, a forwarded
  // copy), and one tenant parking it must never hide it from another.
  recordDeadLetter(input: {
    organizationId: number;
    message_id: string;
    subject: string;
    from_addr: string;
    error: string;
    demo?: number;
  }): { attempts: number; dead: boolean; id: number } {
    const owner = this.requireOrganizationId(input.organizationId, "recordDeadLetter");
    const demo = input.demo === 1 ? 1 : 0;
    const existing = this.db.prepare("SELECT * FROM dead_letters WHERE organization_id = ? AND message_id = ?")
      .get(owner, input.message_id) as DeadLetter | undefined;
    if (existing) {
      const attempts = existing.attempts + 1;
      const dead = attempts >= this.deadLetterMaxAttempts() ? 1 : existing.dead;
      // A new failure after a resolution means the row is UNRESOLVED again:
      // clearing resolved_at is what stops a re-failing message from being
      // purged on the old 30-day-after-resolution clock (D2 / F1).
      this.db.prepare(`UPDATE dead_letters SET attempts=?, error=?, dead=?, resolved_at=NULL, updated_at=datetime('now') WHERE id=? AND organization_id=?`)
        .run(attempts, input.error, dead, existing.id, owner);
      return { attempts, dead: dead === 1, id: existing.id };
    }
    const attempts = 1;
    const dead = attempts >= this.deadLetterMaxAttempts() ? 1 : 0;
    const result = this.db.prepare(`INSERT INTO dead_letters
      (organization_id,demo,message_id,subject,from_addr,error,attempts,dead) VALUES (?,?,?,?,?,?,?,?)`)
      .run(owner, demo, input.message_id, input.subject, input.from_addr, input.error, attempts, dead);
    return { attempts, dead: dead === 1, id: Number(result.lastInsertRowid) };
  }

  listDeadLetters(onlyDead: boolean, organizationId: number, demo = 0): DeadLetter[] {
    const owner = this.requireOrganizationId(organizationId, "listDeadLetters");
    const sql = onlyDead
      ? "SELECT * FROM dead_letters WHERE organization_id=? AND demo=? AND dead=1 ORDER BY updated_at DESC"
      : "SELECT * FROM dead_letters WHERE organization_id=? AND demo=? ORDER BY updated_at DESC";
    return this.db.prepare(sql).all(owner, demo) as DeadLetter[];
  }

  /**
   * Park a message permanently (known-unprocessable, e.g. oversized mail):
   * no retry budget, straight to this connection's human queue.
   */
  parkDeadLetter(input: {
    organizationId: number;
    message_id: string;
    subject: string;
    from_addr: string;
    error: string;
    demo?: number;
  }): DeadLetter {
    const owner = this.requireOrganizationId(input.organizationId, "parkDeadLetter");
    const demo = input.demo === 1 ? 1 : 0;
    const max = this.deadLetterMaxAttempts();
    this.db.prepare(`INSERT INTO dead_letters
      (organization_id,demo,message_id,subject,from_addr,error,attempts,dead) VALUES (?,?,?,?,?,?,?,1)
      ON CONFLICT(organization_id,message_id) DO UPDATE SET
        subject=excluded.subject, from_addr=excluded.from_addr, error=excluded.error,
        -- Re-parking a previously resolved row makes it unresolved again
        -- (D2 / F1): the resolution clock no longer applies to it.
        attempts=MAX(dead_letters.attempts,excluded.attempts), dead=1, resolved_at=NULL, updated_at=datetime('now')`)
      .run(owner, demo, input.message_id, input.subject, input.from_addr, input.error, max);
    return this.db.prepare("SELECT * FROM dead_letters WHERE organization_id=? AND message_id=?")
      .get(owner, input.message_id) as DeadLetter;
  }

  /** Retry, drop, and lookup are constrained to the acting organization and realm. */
  resetDeadLetter(id: number, organizationId: number, demo = 0): void {
    const owner = this.requireOrganizationId(organizationId, "resetDeadLetter");
    this.db.prepare(`UPDATE dead_letters SET dead=0, attempts=0, resolved_at=datetime('now'), updated_at=datetime('now')
      WHERE id=? AND organization_id=? AND demo=?`).run(id, owner, demo);
  }

  setDeadLetterHold(id: number, hold: boolean, organizationId: number, demo = 0): void {
    const owner = this.requireOrganizationId(organizationId, "setDeadLetterHold");
    this.db.prepare(`UPDATE dead_letters SET hold=?, updated_at=datetime('now')
      WHERE id=? AND organization_id=? AND demo=?`).run(hold ? 1 : 0, id, owner, demo);
  }

  removeDeadLetter(id: number, organizationId: number, demo = 0): void {
    const owner = this.requireOrganizationId(organizationId, "removeDeadLetter");
    this.db.prepare("DELETE FROM dead_letters WHERE id=? AND organization_id=? AND demo=?").run(id, owner, demo);
  }

  getDeadLetter(id: number, organizationId: number, demo = 0): DeadLetter | undefined {
    const owner = this.requireOrganizationId(organizationId, "getDeadLetter");
    return this.db.prepare("SELECT * FROM dead_letters WHERE id=? AND organization_id=? AND demo=?")
      .get(id, owner, demo) as DeadLetter | undefined;
  }

  /** Clear retry metadata only for the connection that successfully processed it. */
  clearDeadLetterByMessage(messageId: string, organizationId: number): void {
    const owner = this.requireOrganizationId(organizationId, "clearDeadLetterByMessage");
    this.db.prepare("DELETE FROM dead_letters WHERE organization_id=? AND message_id=?").run(owner, messageId);
  }

  // ── Case routing helpers (round 19) ──────────────────────────────────────

  /**
   * Open cases of one case type that have NO human owner yet. When ownership
   * changes these can flow to the new owner automatically — but a case somebody
   * already picked up is never re-routed behind their back.
   */
  openUnassignedCasesForCaseType(caseTypeCode: string, demo: 0 | 1): ApplicantRow[] {
    // Realm-scoped: an ownership change in the live console must never re-route
    // demo cases (and vice versa) — case-type codes are shared across realms.
    const rows = this.db
      .prepare(
        `SELECT * FROM applicants
         WHERE case_type_code = ? AND assigned_to IS NULL AND lifecycle <> 'completed'
           AND IFNULL(demo, 0) = ?
         ORDER BY id`
      )
      .all(caseTypeCode, demo) as ApplicantRow[];
    return rows;
  }

  /** Every open case (any programme, any realm) — for bulk re-evaluation. */
  openApplicantIds(): number[] {
    const rows = this.db
      .prepare(`SELECT id FROM applicants WHERE lifecycle <> 'completed' ORDER BY id`)
      .all() as Array<{ id: number }>;
    return rows.map((r) => r.id);
  }

  isDeadLetter(messageId: string, organizationId: number): boolean {
    const owner = this.requireOrganizationId(organizationId, "isDeadLetter");
    const row = this.db.prepare("SELECT dead,error FROM dead_letters WHERE organization_id=? AND message_id=?")
      .get(owner, messageId) as { dead: number; error: string } | undefined;
    if (!row?.dead) return false;
    // Allowance denials from older builds were incorrectly parked alongside
    // poison messages. Let only those recognizable quota rows re-enter the
    // retry path; genuine malformed/oversized mail remains human-owned.
    if (/(?:messages processed this month|attachments processed this month|new cases this month) allowance reached/i.test(row.error)) return false;
    return true;
  }

  // ── Dashboard hero (v3) — real unsent-draft stats, no fake capacity ─────

  /** Queued drafts awaiting human approval. Scoped like every other dashboard number. */
  /**
   * How much correspondence the register's sidebar should show: every inbound
   * message on a case the acting user may see. Same realm and case-type scope
   * as every other count on that page.
   */
  inboundMessageCount(demo?: number, caseTypes?: string[] | null): number {
    const scope = this.scopePred("a", caseTypes);
    const demoSql = demo === undefined ? "" : " AND a.demo = ?";
    const params: unknown[] = demo === undefined ? [...scope.params] : [demo, ...scope.params];
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM emails e JOIN applicants a ON a.id = e.applicant_id
          WHERE e.direction = 'in'${demoSql}${scope.sql}`
      )
      .get(...params) as { n: number } | undefined;
    return Number(row?.n ?? 0);
  }

  queuedDraftStats(demo?: number, caseTypes?: string[] | null): { total: number; oldestHours: number | null; greenReady: number; needsEdit: number } {
    const scope = this.scopePred("a", caseTypes);
    const demoSql = demo === undefined ? "" : " AND a.demo = ?";
    const dp: unknown[] = demo === undefined ? [...scope.params] : [demo, ...scope.params];
    const pred = demoSql + scope.sql;
    const row = this.db.prepare(
      `SELECT COUNT(*) as n, MIN(o.created_at) as oldest FROM outbox o JOIN applicants a ON a.id=o.applicant_id WHERE o.mode='queued'${pred}`
    ).get(...dp) as { n: number; oldest: string | null };
    const total = Number(row?.n ?? 0);
    let oldestHours: number | null = null;
    if (row?.oldest) {
      const ms = Date.now() - new Date(row.oldest.includes("T") ? row.oldest : row.oldest.replace(" ", "T") + "Z").getTime();
      oldestHours = Math.max(0, Math.round(ms / 3600_000));
    }
    const greenReady = Number((this.db.prepare(`SELECT COUNT(*) as n FROM outbox o JOIN applicants a ON a.id=o.applicant_id WHERE o.mode='queued' AND a.triage='Green'${pred}`).get(...dp) as { n: number }).n);
    const needsEdit = Math.max(0, total - greenReady);
    return { total, oldestHours, greenReady, needsEdit };
  }

  /** Weekly handled counts for bar chart — last 7 days inclusive. */
  weeklyHandled(demo?: number, caseTypes?: string[] | null): number[] {
    const scope = this.scopePred("a", caseTypes);
    const dp: unknown[] = demo === undefined ? [...scope.params] : [demo, ...scope.params];
    const pred = (demo === undefined ? "" : " AND a.demo = ?") + scope.sql;
    const out: number[] = [];
    for (let i = 6; i >= 0; i--) {
      const d = new Date(); d.setHours(0,0,0,0); d.setDate(d.getDate() - i);
      const lo = d.toISOString(); const hi = new Date(d.getTime()+86400000).toISOString();
      const n = (this.db.prepare(`SELECT COUNT(*) AS n FROM status_history h JOIN applicants a ON a.id=h.applicant_id WHERE h.to_status='completed' AND julianday(h.at) >= julianday(?) AND julianday(h.at) < julianday(?)${pred}`).get(lo, hi, ...dp) as { n:number }).n;
      out.push(Number(n));
    }
    return out;
  }

  /**
   * OAuth state is persisted by hash, scoped to a browser token, short-lived,
   * and consumed atomically. This supports multiple concurrent logins without
   * putting raw state values in the database or sharing one global nonce.
   */
  /**
   * Bind a mailbox browser start to the existing DESKTOP administrator and
   * tenant. The returned ticket is only a reference: redeeming it never creates
   * a browser session and never returns the desktop session id.
   */
  issueDesktopFlowTicket(input: {
    currentSession: string;
    purpose: DesktopHandoffPurpose;
    state: string;
    challenge: string;
    origin: string;
    now?: number;
    ttlMs?: number;
  }): string {
    const now = input.now ?? Date.now();
    const ttlMs = input.ttlMs ?? 5 * 60_000;
    const origin = canonicalDesktopOrigin(input.origin);
    if (!Number.isFinite(now) || !Number.isInteger(ttlMs) || ttlMs < 1 || ttlMs > 5 * 60_000
      || !isDesktopState(input.currentSession) || !isDesktopState(input.state)
      || !isDesktopChallenge(input.challenge) || !origin || origin !== input.origin
      || input.purpose !== "mailbox") throw new Error("Invalid desktop flow ticket request");
    const desktopSession = this.getSession(input.currentSession);
    const organizationId = desktopSession?.staff.organization_id;
    const staff = desktopSession ? this.getStaff(desktopSession.staff.id) : undefined;
    if (!desktopSession || !staff || staff.active !== 1 || staff.role !== "admin"
      || !Number.isInteger(organizationId) || Number(organizationId) <= 0
      || this.organizationSuspension(organizationId!).suspendedAt) {
      throw new Error("Desktop flow ticket session is not an active administrator");
    }
    const ticket = crypto.randomBytes(32).toString("hex");
    const ticketHash = crypto.createHash("sha256").update(ticket).digest("hex");
    const stateHash = crypto.createHash("sha256").update(input.state).digest("hex");
    const nowIso = new Date(now).toISOString();
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM desktop_flow_tickets WHERE expires_at <= ?").run(nowIso);
      this.db.prepare(`INSERT INTO desktop_flow_tickets
        (ticket_hash, staff_id, session_token, organization_id, purpose, state_hash, desktop_challenge, origin, expires_at)
        VALUES (?,?,?,?, 'mailbox', ?,?,?,?)`)
        .run(ticketHash, staff.id, input.currentSession, organizationId, stateHash, input.challenge, origin,
          new Date(now + ttlMs).toISOString());
    }).immediate();
    return ticket;
  }

  /** Consume a mailbox start only for the same browser staff/tenant/origin. */
  consumeDesktopFlowTicket(input: {
    ticket: string;
    purpose: DesktopHandoffPurpose;
    state: string;
    challenge: string;
    origin: string;
    staffId: number;
    organizationId: number;
    now?: number;
  }): { staffId: number; organizationId: number } | null {
    const origin = canonicalDesktopOrigin(input.origin);
    const nowMs = input.now ?? Date.now();
    if (!isDesktopState(input.ticket) || !isDesktopState(input.state)
      || !isDesktopChallenge(input.challenge) || !origin || origin !== input.origin
      || input.purpose !== "mailbox" || !Number.isFinite(nowMs)
      || !Number.isInteger(input.staffId) || input.staffId <= 0
      || !Number.isInteger(input.organizationId) || input.organizationId <= 0) return null;
    const now = new Date(nowMs).toISOString();
    const ticketHash = crypto.createHash("sha256").update(input.ticket).digest("hex");
    const stateHash = crypto.createHash("sha256").update(input.state).digest("hex");
    return this.db.transaction(() => {
      const claimed = this.db.prepare(`UPDATE desktop_flow_tickets SET consumed_at = ?
        WHERE ticket_hash = ? AND purpose = 'mailbox' AND state_hash = ?
          AND desktop_challenge = ? AND origin = ? AND consumed_at IS NULL AND expires_at > ?`)
        .run(now, ticketHash, stateHash, input.challenge, origin, now).changes;
      if (claimed !== 1) return null;
      const binding = this.db.prepare(`SELECT t.staff_id AS staff_id, t.session_token AS session_token,
          t.organization_id AS organization_id
        FROM desktop_flow_tickets t
        JOIN sessions s ON s.token = t.session_token AND s.staff_id = t.staff_id AND s.expires_at > ?
        JOIN staff_users u ON u.id = t.staff_id AND u.active = 1 AND u.role = 'admin'
        WHERE t.ticket_hash = ?`)
        .get(now, ticketHash) as { staff_id: number; session_token: string; organization_id: number } | undefined;
      if (!binding || binding.staff_id !== input.staffId || binding.organization_id !== input.organizationId
        || this.organizationSuspension(binding.organization_id).suspendedAt) return null;
      const desktopSession = this.getSession(binding.session_token);
      if (!desktopSession || desktopSession.staff.id !== input.staffId || desktopSession.staff.role !== "admin"
        || desktopSession.staff.organization_id !== input.organizationId) return null;
      return { staffId: binding.staff_id, organizationId: binding.organization_id };
    }).immediate();
  }

  /** Recheck both sides of a mailbox flow while its final write lock is held. */
  desktopMailboxFlowActive(input: {
    state: string;
    origin: string;
    staffId: number;
    organizationId: number;
    browserSession: string;
    now?: number;
  }): boolean {
    const origin = canonicalDesktopOrigin(input.origin);
    if (!isDesktopState(input.state) || !origin || origin !== input.origin
      || !isDesktopState(input.browserSession) || !Number.isFinite(input.now ?? Date.now())) return false;
    const now = new Date(input.now ?? Date.now()).toISOString();
    const stateHash = crypto.createHash("sha256").update(input.state).digest("hex");
    const flow = this.db.prepare(`SELECT t.session_token AS session_token
      FROM desktop_flow_tickets t
      JOIN sessions s ON s.token = t.session_token AND s.staff_id = t.staff_id AND s.expires_at > ?
      WHERE t.purpose = 'mailbox' AND t.expires_at > ?
        AND t.state_hash = ? AND t.origin = ? AND t.staff_id = ? AND t.organization_id = ?
        AND t.consumed_at IS NOT NULL`)
      .get(now, now, stateHash, origin, input.staffId, input.organizationId) as { session_token: string } | undefined;
    if (!flow) return false;
    const desktopSession = this.getSession(flow.session_token);
    const browserSession = this.getSession(input.browserSession);
    return Boolean(desktopSession && browserSession
      && desktopSession.staff.id === input.staffId && browserSession.staff.id === input.staffId
      && desktopSession.staff.role === "admin" && browserSession.staff.role === "admin"
      && desktopSession.staff.organization_id === input.organizationId
      && browserSession.staff.organization_id === input.organizationId
      && !this.organizationSuspension(input.organizationId).suspendedAt);
  }

  /**
   * Issue a browser -> desktop return code after an authenticated callback.
   * The raw code is returned once to the route; only its SHA-256 hash is
   * stored. The existing browser session is a foreign key, so exchange can
   * prove both its continued validity and its staff-account binding.
   */
  issueDesktopHandoff(input: {
    staffId: number;
    sessionToken: string;
    purpose: DesktopHandoffPurpose;
    state: string;
    challenge: string;
    origin: string;
    organizationId: number | null;
    now?: number;
    ttlMs?: number;
  }): string {
    const now = input.now ?? Date.now();
    const ttlMs = input.ttlMs ?? 5 * 60_000;
    const origin = canonicalDesktopOrigin(input.origin);
    if (!Number.isFinite(now) || !Number.isInteger(ttlMs) || ttlMs < 1 || ttlMs > 5 * 60_000
      || !isDesktopState(input.sessionToken) || !isDesktopState(input.state)
      || !isDesktopChallenge(input.challenge) || !origin || origin !== input.origin
      || (input.purpose !== "signin" && input.purpose !== "mailbox")
      || (input.purpose === "mailbox"
        ? !Number.isInteger(input.organizationId) || Number(input.organizationId) <= 0
        : input.organizationId !== null)) {
      throw new Error("Invalid desktop handoff request");
    }
    const browserSession = this.getSession(input.sessionToken);
    const staff = this.getStaff(input.staffId);
    if (!browserSession || browserSession.staff.id !== input.staffId
      || !staff || staff.active !== 1 || (input.purpose === "mailbox" && staff.role !== "admin")
      || (input.purpose === "mailbox" && browserSession.staff.organization_id !== input.organizationId)
      || this.organizationSuspension(input.purpose === "mailbox" ? input.organizationId! : staff.organization_id ?? 1).suspendedAt) {
      throw new Error("Desktop handoff session does not match an active staff account");
    }
    const code = crypto.randomBytes(32).toString("hex"); // 256 random bits
    const codeHash = crypto.createHash("sha256").update(code).digest("hex");
    const stateHash = crypto.createHash("sha256").update(input.state).digest("hex");
    const nowIso = new Date(now).toISOString();
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM desktop_handoff_codes WHERE expires_at <= ?").run(nowIso);
      this.db.prepare(`INSERT INTO desktop_handoff_codes
        (code_hash, staff_id, session_token, purpose, organization_id, state_hash, desktop_challenge, origin, expires_at)
        VALUES (?,?,?,?,?,?,?,?,?)`)
        .run(codeHash, input.staffId, input.sessionToken, input.purpose, input.organizationId, stateHash, input.challenge, origin, new Date(now + ttlMs).toISOString());
    }).immediate();
    return code;
  }

  /**
   * Atomically spend a return code and create a DISTINCT desktop session.
   * The presented state must hash to the state bound at the authenticated
   * callback, and S256(verifier) must equal the challenge bound to both the
   * OAuth transaction and this handoff. Unknown, expired, replayed,
   * wrong-purpose/state/verifier/account, revoked-session, inactive-account
   * and suspended-workspace cases all return null. The verifier and raw state
   * are never persisted; the original browser session is never returned.
   */
  exchangeDesktopHandoff(input: {
    code: string;
    purpose: DesktopHandoffPurpose;
    state: string;
    verifier: string;
    origin: string;
    /** Existing desktop session; required and account/tenant-matched for mailbox. */
    currentSession: string | null;
    now?: number;
  }): DesktopHandoffExchange | null {
    const challenge = typeof input.verifier === "string" ? desktopVerifierChallenge(input.verifier) : null;
    const origin = canonicalDesktopOrigin(input.origin);
    if (!isDesktopState(input.code) || !isDesktopState(input.state) || !challenge || !isDesktopVerifier(input.verifier)
      || !origin || origin !== input.origin
      || (input.purpose !== "signin" && input.purpose !== "mailbox")
      || (input.purpose === "mailbox" ? !isDesktopState(input.currentSession) : input.currentSession !== null)) return null;
    const nowMs = input.now ?? Date.now();
    if (!Number.isFinite(nowMs)) return null;
    const now = new Date(nowMs).toISOString();
    const codeHash = crypto.createHash("sha256").update(input.code).digest("hex");
    const stateHash = crypto.createHash("sha256").update(input.state).digest("hex");
    return this.db.transaction(() => {
      // The conditional UPDATE is the single-use claim and checks every public
      // binding before any session is created. IMMEDIATE takes the write lock
      // before claiming, so two processes cannot both exchange the code.
      const claimed = this.db.prepare(`UPDATE desktop_handoff_codes SET consumed_at = ?
        WHERE code_hash = ? AND purpose = ? AND state_hash = ? AND desktop_challenge = ? AND origin = ?
          AND consumed_at IS NULL AND expires_at > ?`)
        .run(now, codeHash, input.purpose, stateHash, challenge, origin, now).changes;
      if (claimed !== 1) return null;
      const binding = this.db.prepare(`SELECT h.staff_id AS staff_id, h.session_token AS session_token,
          h.organization_id AS handoff_organization_id, s.expires_at AS session_expires_at,
          u.active AS active, u.organization_id AS organization_id, u.role AS role
        FROM desktop_handoff_codes h
        JOIN sessions s ON s.token = h.session_token AND s.staff_id = h.staff_id
        JOIN staff_users u ON u.id = h.staff_id
        WHERE h.code_hash = ? AND s.expires_at > ? AND u.active = 1`)
        .get(codeHash, now) as { staff_id: number; session_token: string; handoff_organization_id: number | null; session_expires_at: string; active: number; organization_id: number | null; role: string } | undefined;
      if (!binding || (input.purpose === "mailbox" && binding.role !== "admin")) return null;
      const staff = this.getStaff(binding.staff_id);
      if (!staff || staff.active !== 1 || (input.purpose === "mailbox" && staff.role !== "admin")) return null;
      const browserSession = this.getSession(binding.session_token);
      if (!browserSession || browserSession.staff.id !== binding.staff_id) return null;
      const suspensionOrganization = input.purpose === "mailbox"
        ? binding.handoff_organization_id
        : browserSession.staff.organization_id;
      if (suspensionOrganization === null || suspensionOrganization === undefined
        || this.organizationSuspension(suspensionOrganization).suspendedAt) return null;
      if (input.purpose === "mailbox") {
        // Mailbox authorization must return to the SAME staff account and
        // tenant that already existed in the desktop, not switch accounts or
        // workspaces merely because the system browser had a different login.
        if (binding.handoff_organization_id === null
          || browserSession.staff.organization_id !== binding.handoff_organization_id) return null;
        const currentSession = this.getSession(input.currentSession!);
        if (!currentSession
          || currentSession.staff.id !== binding.staff_id || currentSession.staff.role !== "admin"
          || currentSession.staff.organization_id !== binding.handoff_organization_id) return null;
      }
      const session = this.createSession(staff.id);
      // Commit the audit with the claim + new session. It intentionally holds
      // only the staff actor and purpose — never codes, state or session ids.
      this.audit(null, staff.username, "desktop_handoff_exchanged", `purpose=${input.purpose}`);
      const organizationId = (input.purpose === "mailbox"
        ? binding.handoff_organization_id
        : browserSession.staff.organization_id) ?? null;
      return { purpose: input.purpose, staff, organizationId, session };
    }).immediate();
  }

  /**
   * Record a pending OAuth round trip.
   *
   * The row binds the state to more than a browser: the PURPOSE (sign in vs
   * connect a mailbox), the staff account, the ORGANIZATION the flow was
   * started for, and the server-side session that started it. A callback is
   * therefore only accepted by the same tenant and the same sign-in session —
   * an attacker who obtains a state string has not obtained a mailbox.
   */
  createOAuthTransaction(input: {
    state: string;
    browserToken: string;
    purpose: OAuthPurpose;
    staffId: number | null;
    /**
     * The organization the transaction belongs to. REQUIRED for connecting a
     * mailbox — the whole point is that the state carries the tenant, so a
     * callback can only ever land on the organization that started it.
     *
     * Staff SIGN-IN and identity linking authenticate a PERSON, not a mailbox,
     * and happen before any tenant is chosen; those carry `null` (no tenant)
     * and are refused if a tenant is supplied.
     */
    organizationId: number | null;
    sessionToken?: string | null;
    desktopReturn?: boolean;
    desktopChallenge?: string;
    desktopOrigin?: string;
    expiresAt: string;
  }): void {
    if (!/^[a-f0-9]{64}$/i.test(input.state) || !/^[a-f0-9]{64}$/i.test(input.browserToken)) {
      throw new Error("Invalid OAuth transaction token");
    }
    const desktopReturn = input.desktopReturn === true;
    const desktopOrigin = canonicalDesktopOrigin(input.desktopOrigin);
    if (desktopReturn && !(["google_login", "gmail_connect"] as OAuthPurpose[]).includes(input.purpose)) {
      throw new Error("Invalid desktop OAuth purpose");
    }
    if (desktopReturn ? !isDesktopState(input.state) || !isDesktopChallenge(input.desktopChallenge)
      || !desktopOrigin || desktopOrigin !== input.desktopOrigin
      : input.desktopChallenge !== undefined || input.desktopOrigin !== undefined) {
      throw new Error("Invalid desktop OAuth binding");
    }
    const isMailbox = input.purpose === "gmail_connect";
    if (isMailbox) {
      if (input.organizationId === null || input.organizationId === undefined) {
        throw new Error("createOAuthTransaction: connecting a mailbox requires an organization");
      }
      if (input.staffId === null || !input.sessionToken) {
        // Connecting a mailbox is an authenticated, organization-bound action.
        // Recording it without the session would make the state replayable from
        // anywhere that learns it.
        throw new Error("createOAuthTransaction: connecting a mailbox requires a signed-in session");
      }
    } else if (input.organizationId !== null && input.organizationId !== undefined) {
      throw new Error("createOAuthTransaction: staff sign-in and linking are not tenant operations");
    }
    const organizationId = isMailbox ? this.requireOrganizationId(input.organizationId, "createOAuthTransaction") : null;
    const stateHash = crypto.createHash("sha256").update(input.state).digest("hex");
    const browserHash = crypto.createHash("sha256").update(input.browserToken).digest("hex");
    const sessionHash = input.sessionToken ? crypto.createHash("sha256").update(input.sessionToken).digest("hex") : null;
    const desktopChallenge = desktopReturn ? input.desktopChallenge! : null;
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM oauth_transactions WHERE expires_at <= ?").run(nowIso());
      this.db.prepare(`INSERT INTO oauth_transactions
        (state_hash, browser_hash, purpose, staff_id, organization_id, session_hash, desktop_return, desktop_challenge, desktop_origin, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(stateHash, browserHash, input.purpose, input.staffId, organizationId, sessionHash, desktopReturn ? 1 : 0,
          desktopChallenge, desktopReturn ? desktopOrigin : null, new Date(input.expiresAt).toISOString());
    })();
  }

  /**
   * Spend a transaction exactly once. Returns null — for every reason — when
   * the state is unknown, expired, already spent, presented from a different
   * browser, a different staff account, a different ORGANIZATION, or a
   * different sign-in session. Callers cannot tell those apart, which is the
   * point: none of that is the caller's business.
   */
  consumeOAuthTransaction(input: {
    state: string;
    browserToken: string;
    staffId: number | null;
    organizationId?: number | null;
    sessionToken?: string | null;
    now?: string;
  }): OAuthTransaction | null {
    if (!/^[a-f0-9]{64}$/i.test(input.state) || !/^[a-f0-9]{64}$/i.test(input.browserToken)) return null;
    const stateHash = crypto.createHash("sha256").update(input.state).digest("hex");
    const browserHash = crypto.createHash("sha256").update(input.browserToken).digest("hex");
    return this.db.transaction(() => {
      const row = this.db.prepare(`SELECT purpose, staff_id, organization_id, session_hash, browser_hash, desktop_return, desktop_challenge, desktop_origin FROM oauth_transactions
        WHERE state_hash = ? AND expires_at > ?`)
        .get(stateHash, new Date(input.now ?? nowIso()).toISOString()) as
        { purpose: OAuthPurpose; staff_id: number | null; organization_id: number | null; session_hash: string | null; browser_hash: string; desktop_return: number; desktop_challenge: string | null; desktop_origin: string | null } | undefined;
      if (!row) return null;
      // A state presented from a DIFFERENT browser is refused WITHOUT spending
      // it: a stranger who learns a state string must not be able to cancel an
      // administrator's pending connection. (Nothing is granted, either.)
      if (row.browser_hash !== browserHash) return null;
      // From here the state was genuinely presented by the browser that started
      // it, so it is spent whatever else does not match — a transaction that
      // reached the wrong tenant or session is burned, not retryable.
      const removed = this.db.prepare("DELETE FROM oauth_transactions WHERE state_hash = ?").run(stateHash).changes;
      if (removed !== 1) return null;
      if (row.staff_id !== null && row.staff_id !== input.staffId) return null;
      if (row.session_hash !== null) {
        const sessionHash = input.sessionToken ? crypto.createHash("sha256").update(input.sessionToken).digest("hex") : "";
        if (sessionHash !== row.session_hash) return null;
      }
      if (row.organization_id !== null) {
        const requested = Number(input.organizationId);
        if (!Number.isInteger(requested) || requested !== row.organization_id) return null;
      }
      return {
        purpose: row.purpose,
        staffId: row.staff_id,
        organizationId: row.organization_id,
        ...(row.desktop_return === 1 ? {
          desktopReturn: true as const,
          desktopChallenge: row.desktop_challenge ?? "",
          desktopOrigin: row.desktop_origin ?? "",
        } : {}),
      };
    })();
  }

  getGoogleEmailForStaff(staffId: number): string | null {
    const row = this.db.prepare("SELECT google_email FROM staff_users WHERE id = ?").get(staffId) as { google_email: string | null } | undefined;
    return row?.google_email ?? null;
  }

  getStaffByGoogleSub(sub: string): (StaffUser & { password_hash: string; google_email: string | null; google_sub: string | null }) | undefined {
    return this.db.prepare(`SELECT id, username, display_name, password_hash, role, active, demo,
      organization_id, google_email, google_sub FROM staff_users WHERE google_sub = ? AND active = 1`)
      .get(sub) as (StaffUser & { password_hash: string; google_email: string | null; google_sub: string | null }) | undefined;
  }

  /** Create a customer workspace, first admin and session in one transaction.
   * An inactive linked identity is not eligible to create a new account. */
  createGoogleSignup(input: { sub: string; email: string; displayName: string; passwordHash: string }): { token: string; csrf: string; expiresAt: string } {
    const sub = input.sub.trim();
    const email = input.email.trim().toLowerCase();
    if (!sub || !email) throw new Error("Verified Google identity is incomplete");
    return this.db.transaction(() => {
      const existing = this.db.prepare("SELECT id, active, organization_id FROM staff_users WHERE google_sub = ?").get(sub) as { id: number; active: number; organization_id: number | null } | undefined;
      if (existing) {
        if (existing.active !== 1 || !existing.organization_id || this.organizationSuspension(existing.organization_id).suspendedAt) throw new Error("Account unavailable");
        return this.createSession(existing.id);
      }
      const base = (normalizeUsername(email.split("@")[0]).replace(/[^a-z0-9._-]/g, "").slice(0, 24) || "user").padEnd(2, "0");
      let username = base;
      for (let suffix = 2; this.getStaffByUsername(username); suffix++) username = `${base.slice(0, 20)}${suffix}`;
      const displayName = (input.displayName.trim() || username).slice(0, 100);
      const org = this.createOrganization({ name: `${displayName}'s workspace`.slice(0, 120) });
      seedStarterTemplates(this, org.id);
      this.createStaff(username, displayName, input.passwordHash, "admin", false, org.id);
      const staff = this.getStaffByUsername(username)!;
      // A preconfigured platform-owner tenant must never be claimed through
      // public signup, even if its numeric id happens to be the next one.
      if (this.isPlatformOwner(staff)) throw new Error("Workspace id reserved for platform owner");
      this.linkGoogleAccount(staff.id, email, sub);
      this.audit(null, username, "customer_signup", `Workspace ${org.id} created`);
      return this.createSession(staff.id);
    })();
  }

  linkGoogleAccount(staffId: number, email: string, sub: string): void {
    const normalizedEmail = email.trim().toLowerCase();
    if (!normalizedEmail || !sub.trim()) throw new Error("Verified Google identity is incomplete");
    this.db.transaction(() => {
      const conflict = this.db.prepare(`SELECT id FROM staff_users
        WHERE id <> ? AND (google_sub = ? OR lower(google_email) = lower(?)) LIMIT 1`)
        .get(staffId, sub, normalizedEmail);
      if (conflict) throw new Error("This Google account is already linked to another staff account");
      const updated = this.db.prepare(`UPDATE staff_users SET google_email = ?, google_sub = ?
        WHERE id = ? AND active = 1`).run(normalizedEmail, sub, staffId).changes;
      if (updated !== 1) throw new Error("Staff account is unavailable");
    })();
  }

  unlinkGoogleAccount(staffId: number): void {
    this.db.prepare("UPDATE staff_users SET google_email = NULL, google_sub = NULL WHERE id = ?").run(staffId);
  }


  weeklyHandledByTriage(demo?: number, caseTypes?: string[] | null): Array<{ total:number; green:number; orange:number; red:number }> {
    // For demo, distribute total proportionally to current triage — real per-day triage history not stored.
    const totals = this.weeklyHandled(demo, caseTypes);
    const tri = this.triageCounts(demo, caseTypes);
    const sum = tri.green + tri.orange + tri.red || 1;
    return totals.map(t => ({
      total: t,
      green: Math.round(t * tri.green / sum),
      orange: Math.round(t * tri.orange / sum),
      red: Math.max(0, t - Math.round(t * tri.green / sum) - Math.round(t * tri.orange / sum)),
    }));
  }
}
