/**
 * Strictly tenant-scoped repository for the ARS module suite.
 * Every read and write requires an explicit `organizationId` (never defaults
 * to tenant 1) so one institution can never read or mutate another's records.
 */
import * as crypto from "node:crypto";
import type Database from "better-sqlite3";
import type { Repo } from "./repo";
import { encryptSecret, decryptSecret, secretsEncryptionAvailable } from "../util/secretbox";
import { hashContent, rankKnowledge, type KnowledgeRetrievalResult, type SearchableKbDoc, type SearchableKbFaq } from "../knowledge";
import { findDuplicateContacts, normalizeEmail, type ParsedContactRow } from "../contacts/csv";
import type { RecurrenceKind } from "../scheduling";
import { parseWorkflowSteps, type WorkflowStep, type WorkflowTriggerEvent } from "../workflows/engine";
import { retryBackoffIso } from "../ops/automation-controls";

export interface DepartmentRow {
  id: number;
  organization_id: number;
  name: string;
  code: string;
  description: string;
  email: string;
  supervisor_staff_id: number | null;
  active: number;
  created_at: string;
  updated_at: string;
}

export interface ExtraMailboxRow {
  id: number;
  organization_id: number;
  label: string;
  address: string;
  department_id: number | null;
  provider: string;
  client_id: string;
  client_secret: string;
  refresh_token: string;
  disabled: number;
  lifecycle_state: string;
  last_sync_at: string | null;
  last_sync_error: string;
  created_at: string;
  updated_at: string;
}

export interface ScheduledEmailRow {
  id: number;
  organization_id: number;
  demo: number;
  created_by: number | null;
  applicant_id: number | null;
  to_addresses: string;
  cc_addresses: string;
  subject: string;
  body: string;
  template_key: string;
  timezone: string;
  scheduled_for: string;
  next_run_at: string | null;
  recurrence: RecurrenceKind;
  recurrence_interval: number;
  recurrence_end_at: string | null;
  status: "draft" | "pending" | "sending" | "sent" | "cancelled" | "failed";
  attempts: number;
  max_attempts: number;
  last_error: string;
  sent_at: string | null;
  provider_message_id: string | null;
  /** Stable occurrence identity for idempotency keys; set on claim, cleared when the occurrence resolves. */
  attempt_anchor: string | null;
  /** JSON subset of to_addresses still owed after a partial failure. */
  retry_recipients: string | null;
  idempotency_key: string;
  created_at: string;
  updated_at: string;
}

export interface PaymentStatusRow {
  id: number;
  organization_id: number;
  applicant_id: number | null;
  contact_email: string;
  contact_name: string;
  reference: string;
  label: string;
  amount_due: number;
  amount_paid: number;
  currency: string;
  due_date: string | null;
  status: "unpaid" | "partial" | "overdue" | "paid" | "waived";
  source: string;
  updated_at: string;
  created_at: string;
}

export interface FollowupRuleRow {
  id: number;
  organization_id: number;
  name: string;
  trigger_type: "unanswered_email" | "incomplete_application" | "missing_document" | "payment_due" | "approaching_deadline" | "custom_condition";
  delay_hours: number;
  condition_json: string;
  sequence_json: string;
  template_key: string;
  subject_template: string;
  body_template: string;
  action_mode: "draft" | "approve" | "send";
  stop_on_reply: number;
  stop_on_complete: number;
  enabled: number;
  created_by: number | null;
  created_at: string;
  updated_at: string;
}

export interface ContactRow {
  id: number;
  organization_id: number;
  email: string;
  full_name: string;
  phone: string;
  organization_label: string;
  category: string;
  department_id: number | null;
  custom_fields_json: string;
  consent_status: "opted_in" | "neutral" | "unsubscribed";
  preferences_json: string;
  notes: string;
  created_at: string;
  updated_at: string;
}

export interface ContactGroupRow {
  id: number;
  organization_id: number;
  name: string;
  group_type: string;
  description: string;
  filter_json: string;
  created_at: string;
  member_count?: number;
}

export interface BulkCampaignRow {
  id: number;
  organization_id: number;
  demo: number;
  name: string;
  subject: string;
  body: string;
  template_id: number | null;
  group_id: number | null;
  segment_category: string;
  timezone: string;
  scheduled_for: string | null;
  status: "draft" | "pending_approval" | "scheduled" | "sending" | "sent" | "cancelled" | "failed";
  requires_confirmation: number;
  confirmed_by: string | null;
  confirmed_at: string | null;
  approved_by: string | null;
  approved_at: string | null;
  send_limit: number;
  total_recipients: number;
  sent_count: number;
  failed_count: number;
  bounced_count: number;
  skipped_unsubscribed_count: number;
  created_by: number | null;
  started_at: string | null;
  completed_at: string | null;
  last_error: string;
  created_at: string;
  updated_at: string;
}

export interface KnowledgeDocRow extends SearchableKbDoc {
  organization_id: number;
  source_type: "upload" | "website" | "manual";
  source_url: string;
  filename: string;
  mime: string;
  content_hash: string;
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface KnowledgeFaqRow extends SearchableKbFaq {
  organization_id: number;
  updated_by: string;
  updated_at: string;
  created_at: string;
}

export interface WorkflowRow {
  id: number;
  organization_id: number;
  name: string;
  description: string;
  trigger_event: WorkflowTriggerEvent;
  enabled: number;
  steps_json: string;
  template_key: string;
  version: number;
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface OutboundWebhookRow {
  id: number;
  organization_id: number;
  name: string;
  target_url: string;
  events_json: string;
  secret_hash: string;
  signing_secret_encrypted: string;
  enabled: number;
  last_status: number | null;
  last_error: string;
  last_triggered_at: string | null;
  created_at: string;
}

export interface EmailAnalysisRow {
  id: number;
  organization_id: number;
  email_id: number | null;
  applicant_id: number | null;
  message_id: string;
  language: string;
  language_confidence: number;
  intent: string;
  intent_confidence: number;
  spam_score: number;
  is_spam: number;
  spam_reasons_json: string;
  is_duplicate: number;
  duplicate_of_email_id: number | null;
  sensitive_flags_json: string;
  kb_sources_json: string;
  missing_info: number;
  suggested_department_id: number | null;
  content_hash: string;
  analyzed_at: string;
}

export interface AnalyticsReport {
  from: string;
  to: string;
  emailsReceived: number;
  emailsSent: number;
  emailsProcessed: number;
  automatedResponsesSent: number;
  automatedDraftsQueued: number;
  humanHandledEmails: number;
  avgResponseMinutes: number | null;
  unansweredEnquiries: number;
  automationEffectivenessPct: number;
  failedOperations: {
    deadLetters: number;
    failedScheduled: number;
    failedDeliveries: number;
    failedWorkflows: number;
    failedJobs: number;
    total: number;
  };
  byDepartment: Array<{ departmentId: number | null; name: string; totalCases: number; openCases: number; resolvedCases: number; avgResponseMinutes: number | null }>;
  byCategory: Array<{ category: string; count: number; pct: number }>;
  dailyVolume: Array<{ day: string; received: number; sent: number }>;
}

export const DEFAULT_DASHBOARD_WIDGETS = [
  "quick_actions",
  "case_activity",
  "triage",
  "stage_gauges",
  "scheduled_summary",
  "kb_gaps",
  "system_health",
  "alerts",
];

function seal(value: string): string {
  if (!value) return "";
  return secretsEncryptionAvailable() ? encryptSecret(value) : value;
}

function unseal(value: string): string {
  if (!value) return "";
  try {
    return decryptSecret(value);
  } catch {
    return value;
  }
}

export class ArsRepo {
  readonly db: Database.Database;
  constructor(private repo: Repo) {
    this.db = repo.db;
  }

  // ── Departments (Modules 5 & 7) ───────────────────────────────────────────

  listDepartments(organizationId: number, includeInactive = false): DepartmentRow[] {
    return this.db.prepare(
      `SELECT * FROM departments WHERE organization_id = ?${includeInactive ? "" : " AND active = 1"} ORDER BY name`
    ).all(organizationId) as DepartmentRow[];
  }

  getDepartment(organizationId: number, id: number): DepartmentRow | undefined {
    return this.db.prepare("SELECT * FROM departments WHERE organization_id = ? AND id = ?").get(organizationId, id) as DepartmentRow | undefined;
  }

  getDepartmentByCode(organizationId: number, code: string): DepartmentRow | undefined {
    return this.db.prepare("SELECT * FROM departments WHERE organization_id = ? AND lower(code) = lower(?)").get(organizationId, code) as DepartmentRow | undefined;
  }

  createDepartment(organizationId: number, input: { name: string; code?: string; description?: string; email?: string; supervisor_staff_id?: number | null }): DepartmentRow {
    const cleanCode = (input.code || input.name).toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "").slice(0, 40) || "dept";
    const info = this.db.prepare(
      `INSERT INTO departments (organization_id, name, code, description, email, supervisor_staff_id) VALUES (?,?,?,?,?,?)`
    ).run(organizationId, input.name.trim(), cleanCode, (input.description ?? "").trim(), (input.email ?? "").trim().toLowerCase(), input.supervisor_staff_id ?? null);
    return this.getDepartment(organizationId, Number(info.lastInsertRowid))!;
  }

  updateDepartment(organizationId: number, id: number, input: { name: string; description?: string; email?: string; supervisor_staff_id?: number | null; active?: boolean }): boolean {
    const info = this.db.prepare(
      `UPDATE departments SET name = ?, description = ?, email = ?, supervisor_staff_id = ?, active = ?, updated_at = datetime('now') WHERE organization_id = ? AND id = ?`
    ).run(input.name.trim(), (input.description ?? "").trim(), (input.email ?? "").trim().toLowerCase(), input.supervisor_staff_id ?? null, input.active === false ? 0 : 1, organizationId, id);
    return info.changes > 0;
  }

  assignStaffDepartment(organizationId: number, staffId: number, departmentId: number | null, isSupervisor: boolean, sharedInboxAccess: boolean): boolean {
    if (departmentId !== null && !this.getDepartment(organizationId, departmentId)) return false;
    const info = this.db.prepare(
      `UPDATE staff_users SET department_id = ?, is_supervisor = ?, shared_inbox_access = ? WHERE id = ? AND organization_id = ?`
    ).run(departmentId, isSupervisor ? 1 : 0, sharedInboxAccess ? 1 : 0, staffId, organizationId);
    return info.changes > 0;
  }

  assignCaseDepartment(organizationId: number, applicantId: number, departmentId: number | null): boolean {
    if (departmentId !== null && !this.getDepartment(organizationId, departmentId)) return false;
    const info = this.db.prepare(
      `UPDATE applicants SET department_id = ?, updated_at = datetime('now') WHERE id = ? AND organization_id = ?`
    ).run(departmentId, applicantId, organizationId);
    return info.changes > 0;
  }

  // ── Multiple Mailboxes (Module 1) ─────────────────────────────────────────

  listExtraMailboxes(organizationId: number): ExtraMailboxRow[] {
    return this.db.prepare("SELECT * FROM organization_extra_mailboxes WHERE organization_id = ? ORDER BY address").all(organizationId) as ExtraMailboxRow[];
  }

  saveExtraMailbox(organizationId: number, input: { label: string; address: string; department_id?: number | null; client_id?: string; client_secret?: string; refresh_token?: string }): ExtraMailboxRow {
    const address = normalizeEmail(input.address);
    this.db.prepare(`
      INSERT INTO organization_extra_mailboxes (organization_id, label, address, department_id, client_id, client_secret, refresh_token, lifecycle_state)
      VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT(organization_id, address) DO UPDATE SET
        label = excluded.label,
        department_id = excluded.department_id,
        client_id = CASE WHEN excluded.client_id <> '' THEN excluded.client_id ELSE organization_extra_mailboxes.client_id END,
        client_secret = CASE WHEN excluded.client_secret <> '' THEN excluded.client_secret ELSE organization_extra_mailboxes.client_secret END,
        refresh_token = CASE WHEN excluded.refresh_token <> '' THEN excluded.refresh_token ELSE organization_extra_mailboxes.refresh_token END,
        updated_at = datetime('now')
    `).run(
      organizationId,
      input.label.trim() || address,
      address,
      input.department_id ?? null,
      (input.client_id ?? "").trim(),
      seal((input.client_secret ?? "").trim()),
      seal((input.refresh_token ?? "").trim()),
      input.refresh_token?.trim() ? "connected" : "needs_verification"
    );
    return this.db.prepare("SELECT * FROM organization_extra_mailboxes WHERE organization_id = ? AND address = ?").get(organizationId, address) as ExtraMailboxRow;
  }

  toggleExtraMailbox(organizationId: number, id: number, disabled: boolean): boolean {
    return this.db.prepare("UPDATE organization_extra_mailboxes SET disabled = ?, updated_at = datetime('now') WHERE organization_id = ? AND id = ?").run(disabled ? 1 : 0, organizationId, id).changes > 0;
  }

  removeExtraMailbox(organizationId: number, id: number): boolean {
    return this.db.prepare("DELETE FROM organization_extra_mailboxes WHERE organization_id = ? AND id = ?").run(organizationId, id).changes > 0;
  }

  // ── Saved Views (Module 17) ───────────────────────────────────────────────

  listSavedViews(organizationId: number, staffId: number, surface = "mail"): Array<{ id: number; name: string; query_json: string; is_shared: number; staff_id: number | null }> {
    return this.db.prepare(
      `SELECT id, name, query_json, is_shared, staff_id FROM saved_views WHERE organization_id = ? AND surface = ? AND (staff_id = ? OR is_shared = 1) ORDER BY name`
    ).all(organizationId, surface, staffId) as Array<{ id: number; name: string; query_json: string; is_shared: number; staff_id: number | null }>;
  }

  createSavedView(organizationId: number, staffId: number, name: string, query: Record<string, string>, isShared = false, surface = "mail"): number {
    const info = this.db.prepare(
      `INSERT INTO saved_views (organization_id, staff_id, name, surface, query_json, is_shared) VALUES (?,?,?,?,?,?)`
    ).run(organizationId, staffId, name.trim().slice(0, 80), surface, JSON.stringify(query), isShared ? 1 : 0);
    return Number(info.lastInsertRowid);
  }

  deleteSavedView(organizationId: number, staffId: number, isAdmin: boolean, id: number): boolean {
    if (isAdmin) return this.db.prepare("DELETE FROM saved_views WHERE organization_id = ? AND id = ?").run(organizationId, id).changes > 0;
    return this.db.prepare("DELETE FROM saved_views WHERE organization_id = ? AND id = ? AND staff_id = ?").run(organizationId, id, staffId).changes > 0;
  }

  // ── Routing Rules & Email Analysis (Modules 2, 5, 11) ─────────────────────

  listRoutingRules(organizationId: number) {
    return this.db.prepare("SELECT * FROM routing_rules WHERE organization_id = ? ORDER BY position, id").all(organizationId) as Array<{
      id: number; organization_id: number; name: string; match_type: "keyword" | "sender" | "domain" | "category" | "priority";
      pattern: string; department_id: number | null; assign_to_staff_id: number | null; priority_override: string | null;
      category_override: string | null; escalate_after_hours: number | null; position: number; enabled: number;
    }>;
  }

  createRoutingRule(organizationId: number, input: {
    name: string; match_type: string; pattern: string; department_id?: number | null; assign_to_staff_id?: number | null;
    priority_override?: string | null; category_override?: string | null; escalate_after_hours?: number | null; position?: number;
  }): number {
    const info = this.db.prepare(
      `INSERT INTO routing_rules (organization_id, name, match_type, pattern, department_id, assign_to_staff_id, priority_override, category_override, escalate_after_hours, position) VALUES (?,?,?,?,?,?,?,?,?,?)`
    ).run(
      organizationId, input.name.trim(), input.match_type, input.pattern.trim(),
      input.department_id ?? null, input.assign_to_staff_id ?? null,
      input.priority_override?.trim() || null, input.category_override?.trim() || null,
      input.escalate_after_hours ?? null, input.position ?? 0
    );
    return Number(info.lastInsertRowid);
  }

  toggleRoutingRule(organizationId: number, id: number, enabled: boolean): boolean {
    return this.db.prepare("UPDATE routing_rules SET enabled = ?, updated_at = datetime('now') WHERE organization_id = ? AND id = ?").run(enabled ? 1 : 0, organizationId, id).changes > 0;
  }

  deleteRoutingRule(organizationId: number, id: number): boolean {
    return this.db.prepare("DELETE FROM routing_rules WHERE organization_id = ? AND id = ?").run(organizationId, id).changes > 0;
  }

  saveEmailAnalysis(organizationId: number, row: {
    email_id: number | null;
    applicant_id: number | null;
    message_id: string;
    language: string;
    language_confidence: number;
    intent: string;
    intent_confidence: number;
    spam_score: number;
    is_spam: boolean;
    spam_reasons: string[];
    is_duplicate: boolean;
    duplicate_of_email_id: number | null;
    sensitive_flags: Array<{ key: string; label: string; severity: string }>;
    kb_sources: Array<{ kind: string; id: number; title: string; version: number; score: number }>;
    missing_info: boolean;
    suggested_department_id: number | null;
    content_hash: string;
  }): void {
    this.db.prepare(`
      INSERT INTO email_analysis (
        organization_id, email_id, applicant_id, message_id, language, language_confidence,
        intent, intent_confidence, spam_score, is_spam, spam_reasons_json,
        is_duplicate, duplicate_of_email_id, sensitive_flags_json, kb_sources_json,
        missing_info, suggested_department_id, content_hash
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(organization_id, message_id) DO UPDATE SET
        language = excluded.language,
        language_confidence = excluded.language_confidence,
        intent = excluded.intent,
        intent_confidence = excluded.intent_confidence,
        spam_score = excluded.spam_score,
        is_spam = excluded.is_spam,
        spam_reasons_json = excluded.spam_reasons_json,
        is_duplicate = excluded.is_duplicate,
        duplicate_of_email_id = excluded.duplicate_of_email_id,
        sensitive_flags_json = excluded.sensitive_flags_json,
        kb_sources_json = excluded.kb_sources_json,
        missing_info = excluded.missing_info,
        suggested_department_id = excluded.suggested_department_id,
        content_hash = excluded.content_hash,
        analyzed_at = datetime('now')
    `).run(
      organizationId, row.email_id, row.applicant_id, row.message_id, row.language, row.language_confidence,
      row.intent, row.intent_confidence, row.spam_score, row.is_spam ? 1 : 0, JSON.stringify(row.spam_reasons),
      row.is_duplicate ? 1 : 0, row.duplicate_of_email_id, JSON.stringify(row.sensitive_flags), JSON.stringify(row.kb_sources),
      row.missing_info ? 1 : 0, row.suggested_department_id, row.content_hash
    );
  }

  findRecentDuplicateEmail(organizationId: number, contentHash: string, excludeMessageId?: string, windowHours = 48): { found: boolean; emailId: number | null } {
    const row = this.db.prepare(`
      SELECT id, email_id FROM email_analysis
      WHERE organization_id = ? AND content_hash = ? AND content_hash <> ''
        AND message_id <> ? AND analyzed_at >= datetime('now', ?)
      ORDER BY id ASC LIMIT 1
    `).get(organizationId, contentHash, excludeMessageId ?? "", `-${Math.max(1, windowHours)} hours`) as { id: number; email_id: number | null } | undefined;
    return row ? { found: true, emailId: row.email_id ?? null } : { found: false, emailId: null };
  }

  analysisForCase(organizationId: number, applicantId: number): EmailAnalysisRow[] {
    return this.db.prepare("SELECT * FROM email_analysis WHERE organization_id = ? AND applicant_id = ? ORDER BY id DESC").all(organizationId, applicantId) as EmailAnalysisRow[];
  }

  listFlaggedAnalyses(organizationId: number, limit = 40): EmailAnalysisRow[] {
    return this.db.prepare(
      `SELECT * FROM email_analysis WHERE organization_id = ? AND (is_spam = 1 OR is_duplicate = 1 OR sensitive_flags_json <> '[]' OR missing_info = 1) ORDER BY id DESC LIMIT ?`
    ).all(organizationId, limit) as EmailAnalysisRow[];
  }

  // ── Scheduled Emails (Module 3) ───────────────────────────────────────────

  listScheduledEmails(organizationId: number, opts: { status?: string; demo?: number; limit?: number } = {}): ScheduledEmailRow[] {
    const conds = ["organization_id = ?"];
    const params: unknown[] = [organizationId];
    if (opts.demo !== undefined) { conds.push("demo = ?"); params.push(opts.demo); }
    if (opts.status && opts.status !== "all") { conds.push("status = ?"); params.push(opts.status); }
    params.push(Math.min(250, opts.limit ?? 100));
    return this.db.prepare(`SELECT * FROM scheduled_emails WHERE ${conds.join(" AND ")} ORDER BY COALESCE(next_run_at, scheduled_for) ASC, id DESC LIMIT ?`).all(...params) as ScheduledEmailRow[];
  }

  getScheduledEmail(organizationId: number, id: number): ScheduledEmailRow | undefined {
    return this.db.prepare("SELECT * FROM scheduled_emails WHERE organization_id = ? AND id = ?").get(organizationId, id) as ScheduledEmailRow | undefined;
  }

  createScheduledEmail(organizationId: number, input: {
    demo?: number;
    created_by: number | null;
    applicant_id?: number | null;
    to_addresses: string;
    cc_addresses?: string;
    subject: string;
    body: string;
    template_key?: string;
    timezone: string;
    scheduled_for: string;
    recurrence?: RecurrenceKind;
    recurrence_interval?: number;
    recurrence_end_at?: string | null;
    status?: "draft" | "pending";
  }): ScheduledEmailRow {
    const status = input.status ?? "pending";
    const idempotencyKey = `sched:${organizationId}:${crypto.randomUUID()}`;
    const info = this.db.prepare(`
      INSERT INTO scheduled_emails (
        organization_id, demo, created_by, applicant_id, to_addresses, cc_addresses,
        subject, body, template_key, timezone, scheduled_for, next_run_at,
        recurrence, recurrence_interval, recurrence_end_at, status, idempotency_key
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      organizationId, input.demo ?? 0, input.created_by, input.applicant_id ?? null,
      input.to_addresses.trim(), (input.cc_addresses ?? "").trim(),
      input.subject.trim(), input.body, (input.template_key ?? "").trim(),
      input.timezone, input.scheduled_for, status === "pending" ? input.scheduled_for : null,
      input.recurrence ?? "none", Math.max(1, input.recurrence_interval ?? 1),
      input.recurrence_end_at ?? null, status, idempotencyKey
    );
    return this.getScheduledEmail(organizationId, Number(info.lastInsertRowid))!;
  }

  updateScheduledEmail(organizationId: number, id: number, input: {
    to_addresses: string;
    cc_addresses?: string;
    subject: string;
    body: string;
    timezone: string;
    scheduled_for: string;
    recurrence: RecurrenceKind;
    recurrence_interval: number;
    recurrence_end_at?: string | null;
    status: "draft" | "pending";
  }): boolean {
    const info = this.db.prepare(`
      UPDATE scheduled_emails SET
        to_addresses = ?, cc_addresses = ?, subject = ?, body = ?, timezone = ?,
        scheduled_for = ?, next_run_at = ?, recurrence = ?, recurrence_interval = ?,
        recurrence_end_at = ?, status = ?, last_error = '',
        attempt_anchor = NULL, retry_recipients = NULL, updated_at = datetime('now')
      WHERE organization_id = ? AND id = ? AND status IN ('draft','pending','failed')
    `).run(
      input.to_addresses.trim(), (input.cc_addresses ?? "").trim(), input.subject.trim(), input.body,
      input.timezone, input.scheduled_for, input.status === "pending" ? input.scheduled_for : null,
      input.recurrence, Math.max(1, input.recurrence_interval), input.recurrence_end_at ?? null,
      input.status, organizationId, id
    );
    return info.changes > 0;
  }

  cancelScheduledEmail(organizationId: number, id: number): boolean {
    const info = this.db.prepare(
      `UPDATE scheduled_emails SET status = 'cancelled', next_run_at = NULL, updated_at = datetime('now') WHERE organization_id = ? AND id = ? AND status IN ('draft','pending','failed')`
    ).run(organizationId, id);
    if (info.changes > 0) this.logScheduledEmail(organizationId, id, "cancelled", "", null, "Cancelled by staff");
    return info.changes > 0;
  }

  retryScheduledEmail(organizationId: number, id: number): boolean {
    return this.db.prepare(
      `UPDATE scheduled_emails SET status = 'pending', attempts = 0, last_error = '', next_run_at = ?, updated_at = datetime('now') WHERE organization_id = ? AND id = ? AND status = 'failed'`
    ).run(new Date().toISOString(), organizationId, id).changes > 0;
  }

  dueScheduledEmails(nowIso: string): ScheduledEmailRow[] {
    const norm = nowIso.replace("T", " ").slice(0, 19);
    return this.db.prepare(
      `SELECT * FROM scheduled_emails WHERE status = 'pending' AND next_run_at IS NOT NULL AND replace(substr(next_run_at, 1, 19), 'T', ' ') <= ? ORDER BY replace(substr(next_run_at, 1, 19), 'T', ' ') ASC LIMIT 100`
    ).all(norm) as ScheduledEmailRow[];
  }

  claimScheduledEmail(id: number, expectedNextRunAt: string): boolean {
    const info = this.db.prepare(
      `UPDATE scheduled_emails SET status = 'sending', attempts = attempts + 1, updated_at = datetime('now'), attempt_anchor = COALESCE(attempt_anchor, ?) WHERE id = ? AND status = 'pending' AND next_run_at = ?`
    ).run(expectedNextRunAt, id, expectedNextRunAt);
    if (info.changes === 0) return false;
    // The claim was granted only if the row's scheduled time is still in the
    // past; if the world moved past it (clock skew, a concurrent reschedule),
    // back out of 'sending' so the row is not stranded waiting for a lease
    // recovery that would only re-claim an impossible time.
    const row = this.db.prepare("SELECT next_run_at FROM scheduled_emails WHERE id = ?").get(id) as { next_run_at: string | null } | undefined;
    if (row?.next_run_at && row.next_run_at > new Date().toISOString()) {
      this.db.prepare("UPDATE scheduled_emails SET status = 'pending', attempts = attempts - 1, updated_at = datetime('now') WHERE id = ? AND status = 'sending'").run(id);
      return false;
    }
    return true;
  }

  logScheduledEmail(organizationId: number, scheduledEmailId: number, status: "sent" | "failed" | "skipped" | "cancelled", recipients: string, providerMessageId: string | null, error: string): void {
    this.db.prepare(
      `INSERT INTO scheduled_email_logs (organization_id, scheduled_email_id, status, recipients, provider_message_id, error) VALUES (?,?,?,?,?,?)`
    ).run(organizationId, scheduledEmailId, status, recipients, providerMessageId, error);
  }

  listScheduledLogs(organizationId: number, limit = 60) {
    return this.db.prepare(
      `SELECT l.*, s.subject FROM scheduled_email_logs l JOIN scheduled_emails s ON s.id = l.scheduled_email_id WHERE l.organization_id = ? ORDER BY l.id DESC LIMIT ?`
    ).all(organizationId, limit) as Array<{ id: number; scheduled_email_id: number; subject: string; status: string; recipients: string; provider_message_id: string | null; error: string; at: string }>;
  }

  // ── Follow-up Rules, Reminder History & Authorized Payment Statuses (Module 4) ──

  listFollowupRules(organizationId: number): FollowupRuleRow[] {
    return this.db.prepare("SELECT * FROM followup_rules WHERE organization_id = ? ORDER BY id DESC").all(organizationId) as FollowupRuleRow[];
  }

  createFollowupRule(organizationId: number, input: {
    name: string;
    trigger_type: FollowupRuleRow["trigger_type"];
    delay_hours: number;
    condition_json?: string;
    sequence_json?: string;
    template_key?: string;
    subject_template: string;
    body_template: string;
    action_mode: "draft" | "approve" | "send";
    stop_on_reply?: boolean;
    stop_on_complete?: boolean;
    created_by: number | null;
  }): number {
    const info = this.db.prepare(`
      INSERT INTO followup_rules (
        organization_id, name, trigger_type, delay_hours, condition_json, sequence_json,
        template_key, subject_template, body_template, action_mode, stop_on_reply, stop_on_complete, created_by
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      organizationId, input.name.trim(), input.trigger_type, Math.max(1, input.delay_hours),
      input.condition_json || "{}", input.sequence_json || "[]", input.template_key || "",
      input.subject_template.trim(), input.body_template, input.action_mode,
      input.stop_on_reply === false ? 0 : 1, input.stop_on_complete === false ? 0 : 1, input.created_by
    );
    return Number(info.lastInsertRowid);
  }

  toggleFollowupRule(organizationId: number, id: number, enabled: boolean): boolean {
    return this.db.prepare("UPDATE followup_rules SET enabled = ?, updated_at = datetime('now') WHERE organization_id = ? AND id = ?").run(enabled ? 1 : 0, organizationId, id).changes > 0;
  }

  deleteFollowupRule(organizationId: number, id: number): boolean {
    return this.db.prepare("DELETE FROM followup_rules WHERE organization_id = ? AND id = ?").run(organizationId, id).changes > 0;
  }

  recordReminderHistory(organizationId: number, entry: {
    rule_id?: number | null;
    applicant_id?: number | null;
    payment_status_id?: number | null;
    recipient: string;
    trigger_type: string;
    step_index?: number;
    dedupe_key: string;
    status: "sent" | "drafted" | "awaiting_approval" | "cancelled" | "failed" | "skipped";
    subject: string;
    detail?: string;
  }): boolean {
    const info = this.db.prepare(`
      INSERT OR IGNORE INTO reminder_history (
        organization_id, rule_id, applicant_id, payment_status_id, recipient,
        trigger_type, step_index, dedupe_key, status, subject, detail
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      organizationId, entry.rule_id ?? null, entry.applicant_id ?? null, entry.payment_status_id ?? null,
      entry.recipient, entry.trigger_type, entry.step_index ?? 0, entry.dedupe_key,
      entry.status, entry.subject, entry.detail ?? ""
    );
    return info.changes > 0;
  }

  listReminderHistory(organizationId: number, limit = 100) {
    return this.db.prepare(
      `SELECT * FROM reminder_history WHERE organization_id = ? ORDER BY id DESC LIMIT ?`
    ).all(organizationId, limit) as Array<{
      id: number; rule_id: number | null; applicant_id: number | null; payment_status_id: number | null;
      recipient: string; trigger_type: string; step_index: number; status: string; subject: string; detail: string; at: string;
    }>;
  }

  listPaymentStatuses(organizationId: number, status?: string): PaymentStatusRow[] {
    if (status && status !== "all") {
      return this.db.prepare("SELECT * FROM payment_statuses WHERE organization_id = ? AND status = ? ORDER BY due_date ASC, id DESC").all(organizationId, status) as PaymentStatusRow[];
    }
    return this.db.prepare("SELECT * FROM payment_statuses WHERE organization_id = ? ORDER BY due_date ASC, id DESC").all(organizationId) as PaymentStatusRow[];
  }

  upsertPaymentStatus(organizationId: number, input: {
    applicant_id?: number | null;
    contact_email: string;
    contact_name?: string;
    reference: string;
    label?: string;
    amount_due: number;
    amount_paid?: number;
    currency?: string;
    due_date?: string | null;
    status: PaymentStatusRow["status"];
    source?: string;
  }): PaymentStatusRow {
    this.db.prepare(`
      INSERT INTO payment_statuses (
        organization_id, applicant_id, contact_email, contact_name, reference, label,
        amount_due, amount_paid, currency, due_date, status, source
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(organization_id, reference) DO UPDATE SET
        applicant_id = COALESCE(excluded.applicant_id, payment_statuses.applicant_id),
        contact_email = excluded.contact_email,
        contact_name = excluded.contact_name,
        label = excluded.label,
        amount_due = excluded.amount_due,
        amount_paid = excluded.amount_paid,
        currency = excluded.currency,
        due_date = excluded.due_date,
        status = excluded.status,
        source = excluded.source,
        updated_at = datetime('now')
    `).run(
      organizationId, input.applicant_id ?? null, normalizeEmail(input.contact_email),
      (input.contact_name ?? "").trim(), input.reference.trim(), (input.label ?? "").trim(),
      Number(input.amount_due) || 0, Number(input.amount_paid) || 0,
      (input.currency ?? "KES").trim().toUpperCase().slice(0, 8),
      input.due_date?.trim() || null, input.status, input.source ?? "authorized_import"
    );
    return this.db.prepare("SELECT * FROM payment_statuses WHERE organization_id = ? AND reference = ?").get(organizationId, input.reference.trim()) as PaymentStatusRow;
  }

  // ── Contacts & Groups (Module 9) ──────────────────────────────────────────

  listContacts(organizationId: number, opts: { q?: string; category?: string; groupId?: number; limit?: number } = {}): ContactRow[] {
    const conds = ["c.organization_id = ?"];
    const params: unknown[] = [organizationId];
    let join = "";
    if (opts.groupId) {
      join = "JOIN contact_group_members m ON m.contact_id = c.id AND m.group_id = ?";
      params.unshift(opts.groupId);
    }
    if (opts.category && opts.category !== "all") {
      conds.push("c.category = ?");
      params.push(opts.category);
    }
    if (opts.q) {
      const like = `%${opts.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      conds.push(`(c.full_name LIKE ? ESCAPE '\\' OR c.email LIKE ? ESCAPE '\\' OR c.phone LIKE ? ESCAPE '\\' OR c.organization_label LIKE ? ESCAPE '\\' OR c.custom_fields_json LIKE ? ESCAPE '\\')`);
      params.push(like, like, like, like, like);
    }
    params.push(Math.min(1000, opts.limit ?? 300));
    return this.db.prepare(`SELECT c.* FROM contacts c ${join} WHERE ${conds.join(" AND ")} ORDER BY c.full_name, c.email LIMIT ?`).all(...params) as ContactRow[];
  }

  getContact(organizationId: number, id: number): ContactRow | undefined {
    return this.db.prepare("SELECT * FROM contacts WHERE organization_id = ? AND id = ?").get(organizationId, id) as ContactRow | undefined;
  }

  upsertContact(organizationId: number, input: {
    email: string;
    full_name?: string;
    phone?: string;
    organization_label?: string;
    category?: string;
    department_id?: number | null;
    custom_fields?: Record<string, string>;
    consent_status?: ContactRow["consent_status"];
    preferences?: Record<string, unknown>;
    notes?: string;
  }): ContactRow {
    const email = normalizeEmail(input.email);
    this.db.prepare(`
      INSERT INTO contacts (
        organization_id, email, full_name, phone, organization_label, category,
        department_id, custom_fields_json, consent_status, preferences_json, notes
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(organization_id, email) DO UPDATE SET
        full_name = CASE WHEN excluded.full_name <> '' THEN excluded.full_name ELSE contacts.full_name END,
        phone = CASE WHEN excluded.phone <> '' THEN excluded.phone ELSE contacts.phone END,
        organization_label = CASE WHEN excluded.organization_label <> '' THEN excluded.organization_label ELSE contacts.organization_label END,
        category = CASE WHEN excluded.category <> '' THEN excluded.category ELSE contacts.category END,
        department_id = COALESCE(excluded.department_id, contacts.department_id),
        custom_fields_json = excluded.custom_fields_json,
        consent_status = excluded.consent_status,
        preferences_json = excluded.preferences_json,
        notes = CASE WHEN excluded.notes <> '' THEN excluded.notes ELSE contacts.notes END,
        updated_at = datetime('now')
    `).run(
      organizationId, email, (input.full_name ?? "").trim(), (input.phone ?? "").trim(),
      (input.organization_label ?? "").trim(), (input.category ?? "general").trim(),
      input.department_id ?? null, JSON.stringify(input.custom_fields ?? {}),
      input.consent_status ?? "neutral", JSON.stringify(input.preferences ?? {}),
      (input.notes ?? "").trim()
    );
    return this.db.prepare("SELECT * FROM contacts WHERE organization_id = ? AND email = ?").get(organizationId, email) as ContactRow;
  }

  importContacts(organizationId: number, rows: ParsedContactRow[], groupId?: number | null): { imported: number; updated: number } {
    let imported = 0;
    let updated = 0;
    const tx = this.db.transaction(() => {
      for (const row of rows) {
        const existing = this.db.prepare("SELECT id FROM contacts WHERE organization_id = ? AND email = ?").get(organizationId, row.email) as { id: number } | undefined;
        const contact = this.upsertContact(organizationId, row);
        if (existing) updated++;
        else imported++;
        if (groupId) {
          this.db.prepare("INSERT OR IGNORE INTO contact_group_members (group_id, contact_id) VALUES (?,?)").run(groupId, contact.id);
        }
      }
    });
    tx();
    return { imported, updated };
  }

  findDuplicateContactsForOrg(organizationId: number) {
    const all = this.db.prepare("SELECT id, email, full_name, phone, category FROM contacts WHERE organization_id = ? ORDER BY id").all(organizationId) as Array<{ id: number; email: string; full_name: string; phone: string; category: string }>;
    return findDuplicateContacts(all);
  }

  mergeContacts(organizationId: number, keepId: number, removeId: number): boolean {
    if (keepId === removeId) return false;
    const keep = this.getContact(organizationId, keepId);
    const remove = this.getContact(organizationId, removeId);
    if (!keep || !remove) return false;
    const tx = this.db.transaction(() => {
      const mergedFields = { ...JSON.parse(remove.custom_fields_json || "{}"), ...JSON.parse(keep.custom_fields_json || "{}") };
      this.db.prepare(`
        UPDATE contacts SET
          full_name = CASE WHEN full_name <> '' THEN full_name ELSE ? END,
          phone = CASE WHEN phone <> '' THEN phone ELSE ? END,
          organization_label = CASE WHEN organization_label <> '' THEN organization_label ELSE ? END,
          custom_fields_json = ?,
          notes = trim(notes || CASE WHEN ? <> '' THEN char(10) || ? ELSE '' END),
          updated_at = datetime('now')
        WHERE organization_id = ? AND id = ?
      `).run(remove.full_name, remove.phone, remove.organization_label, JSON.stringify(mergedFields), remove.notes, remove.notes, organizationId, keepId);
      this.db.prepare(`
        INSERT OR IGNORE INTO contact_group_members (group_id, contact_id)
        SELECT group_id, ? FROM contact_group_members WHERE contact_id = ?
      `).run(keepId, removeId);
      this.db.prepare("DELETE FROM contacts WHERE organization_id = ? AND id = ?").run(organizationId, removeId);
    });
    tx();
    return true;
  }

  listContactGroups(organizationId: number): ContactGroupRow[] {
    return this.db.prepare(`
      SELECT g.*, COUNT(m.contact_id) AS member_count
      FROM contact_groups g
      LEFT JOIN contact_group_members m ON m.group_id = g.id
      WHERE g.organization_id = ?
      GROUP BY g.id
      ORDER BY g.name
    `).all(organizationId) as ContactGroupRow[];
  }

  createContactGroup(organizationId: number, input: { name: string; group_type?: string; description?: string }): ContactGroupRow {
    this.db.prepare(
      `INSERT OR IGNORE INTO contact_groups (organization_id, name, group_type, description) VALUES (?,?,?,?)`
    ).run(organizationId, input.name.trim(), (input.group_type ?? "custom").trim(), (input.description ?? "").trim());
    return this.db.prepare("SELECT * FROM contact_groups WHERE organization_id = ? AND name = ?").get(organizationId, input.name.trim()) as ContactGroupRow;
  }

  setContactGroupMember(organizationId: number, groupId: number, contactId: number, add: boolean): boolean {
    const group = this.db.prepare("SELECT id FROM contact_groups WHERE organization_id = ? AND id = ?").get(organizationId, groupId);
    const contact = this.getContact(organizationId, contactId);
    if (!group || !contact) return false;
    if (add) this.db.prepare("INSERT OR IGNORE INTO contact_group_members (group_id, contact_id) VALUES (?,?)").run(groupId, contactId);
    else this.db.prepare("DELETE FROM contact_group_members WHERE group_id = ? AND contact_id = ?").run(groupId, contactId);
    return true;
  }

  contactGroupsForContact(organizationId: number, contactId: number): ContactGroupRow[] {
    return this.db.prepare(
      `SELECT g.* FROM contact_groups g JOIN contact_group_members m ON m.group_id = g.id WHERE g.organization_id = ? AND m.contact_id = ? ORDER BY g.name`
    ).all(organizationId, contactId) as ContactGroupRow[];
  }

  contactHistory(organizationId: number, email: string) {
    const addr = normalizeEmail(email);
    const exactMatch = (field: string): boolean => {
      const m: string[] = String(field ?? "").toLowerCase().match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/g) ?? [];
      return m.includes(addr);
    };
    const cases = this.db.prepare(
      `SELECT id, ref_number, full_name, case_type_code, lifecycle, triage, priority, created_at FROM applicants WHERE organization_id = ? AND lower(email_address) = ? ORDER BY id DESC LIMIT 100`
    ).all(organizationId, addr) as Array<{ id: number; ref_number: string; full_name: string | null; case_type_code: string | null; lifecycle: string; triage: string | null; priority: string; created_at: string }>;
    const rawEmails = this.db.prepare(
      `SELECT id, applicant_id, thread_id, direction, from_addr, to_addr, subject, body, at, auto FROM emails WHERE organization_id = ? AND (lower(from_addr) LIKE ? OR lower(to_addr) LIKE ?) ORDER BY at DESC, id DESC LIMIT 300`
    ).all(organizationId, `%${addr}%`, `%${addr}%`) as Array<{ id: number; applicant_id: number | null; thread_id: string | null; direction: string; from_addr: string; to_addr: string; subject: string; body: string; at: string; auto: number }>;
    const emails = rawEmails.filter((e) => exactMatch(e.from_addr) || exactMatch(e.to_addr)).slice(0, 200);
    return { cases, emails };
  }

  // ── Bulk Communication & Unsubscribes (Module 6) ──────────────────────────

  listCampaignTemplates(organizationId: number) {
    return this.db.prepare("SELECT * FROM campaign_templates WHERE organization_id = ? ORDER BY name").all(organizationId) as Array<{ id: number; name: string; category: string; subject: string; body: string; updated_at: string }>;
  }

  createCampaignTemplate(organizationId: number, input: { name: string; category?: string; subject: string; body: string }): number {
    const info = this.db.prepare(
      `INSERT INTO campaign_templates (organization_id, name, category, subject, body) VALUES (?,?,?,?,?)
       ON CONFLICT(organization_id, name) DO UPDATE SET category = excluded.category, subject = excluded.subject, body = excluded.body, updated_at = datetime('now')`
    ).run(organizationId, input.name.trim(), (input.category ?? "announcement").trim(), input.subject.trim(), input.body);
    return Number(info.lastInsertRowid);
  }

  listUnsubscribes(organizationId: number) {
    return this.db.prepare("SELECT * FROM email_unsubscribes WHERE organization_id = ? ORDER BY unsubscribed_at DESC LIMIT 500").all(organizationId) as Array<{ id: number; email: string; reason: string; source: string; unsubscribed_at: string }>;
  }

  isUnsubscribed(organizationId: number, email: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM email_unsubscribes WHERE organization_id = ? AND email = ?").get(organizationId, normalizeEmail(email)));
  }

  addUnsubscribe(organizationId: number, email: string, reason = "", source = "manual"): void {
    const addr = normalizeEmail(email);
    this.db.prepare(
      `INSERT INTO email_unsubscribes (organization_id, email, reason, source) VALUES (?,?,?,?)
       ON CONFLICT(organization_id, email) DO UPDATE SET reason = excluded.reason, source = excluded.source, unsubscribed_at = datetime('now')`
    ).run(organizationId, addr, reason.trim(), source);
    this.db.prepare("UPDATE contacts SET consent_status = 'unsubscribed', updated_at = datetime('now') WHERE organization_id = ? AND email = ?").run(organizationId, addr);
  }

  removeUnsubscribe(organizationId: number, email: string): boolean {
    const addr = normalizeEmail(email);
    const info = this.db.prepare("DELETE FROM email_unsubscribes WHERE organization_id = ? AND email = ?").run(organizationId, addr);
    if (info.changes > 0) {
      this.db.prepare("UPDATE contacts SET consent_status = 'opted_in', updated_at = datetime('now') WHERE organization_id = ? AND email = ?").run(organizationId, addr);
    }
    return info.changes > 0;
  }

  listBulkCampaigns(organizationId: number): BulkCampaignRow[] {
    return this.db.prepare("SELECT * FROM bulk_campaigns WHERE organization_id = ? ORDER BY id DESC LIMIT 100").all(organizationId) as BulkCampaignRow[];
  }

  getBulkCampaign(organizationId: number, id: number): BulkCampaignRow | undefined {
    return this.db.prepare("SELECT * FROM bulk_campaigns WHERE organization_id = ? AND id = ?").get(organizationId, id) as BulkCampaignRow | undefined;
  }

  listCampaignRecipients(organizationId: number, campaignId: number) {
    return this.db.prepare(
      `SELECT r.* FROM bulk_campaign_recipients r JOIN bulk_campaigns c ON c.id = r.campaign_id WHERE c.organization_id = ? AND r.campaign_id = ? ORDER BY r.id LIMIT 500`
    ).all(organizationId, campaignId) as Array<{ id: number; email: string; name: string; status: string; error: string; sent_at: string | null; rendered_subject: string }>;
  }

  createBulkCampaign(organizationId: number, input: {
    name: string;
    subject: string;
    body: string;
    group_id?: number | null;
    segment_category?: string;
    template_id?: number | null;
    timezone: string;
    scheduled_for?: string | null;
    send_limit: number;
    created_by: number | null;
    institutionName: string;
    demo?: number;
    confirmThreshold?: number;
  }): BulkCampaignRow {
    const contacts = this.listContacts(organizationId, {
      groupId: input.group_id ?? undefined,
      category: input.segment_category || undefined,
      limit: Math.max(1, input.send_limit),
    });
    const unsubs = new Set(this.listUnsubscribes(organizationId).map((u) => u.email));
    const group = input.group_id ? this.listContactGroups(organizationId).find((g) => g.id === input.group_id) : undefined;
    const requiresConfirmation = contacts.length >= (input.confirmThreshold ?? 25) ? 1 : 0;
    const initialStatus: BulkCampaignRow["status"] = input.scheduled_for ? "scheduled" : requiresConfirmation ? "pending_approval" : "draft";

    let skippedUnsub = 0;
    const id = this.db.transaction(() => {
      const info = this.db.prepare(`
        INSERT INTO bulk_campaigns (
          organization_id, demo, name, subject, body, template_id, group_id, segment_category,
          timezone, scheduled_for, status, requires_confirmation, send_limit,
          total_recipients, skipped_unsubscribed_count, created_by
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      `).run(
        organizationId, input.demo ?? 0, input.name.trim(), input.subject.trim(), input.body,
        input.template_id ?? null, input.group_id ?? null, input.segment_category ?? "",
        input.timezone ?? "UTC", input.scheduled_for ?? null, initialStatus, requiresConfirmation,
        input.send_limit, contacts.length, 0, input.created_by ?? null
      );
      const campaignId = Number(info.lastInsertRowid);
      const insertRecip = this.db.prepare(`
        INSERT INTO bulk_campaign_recipients (
          campaign_id, contact_id, email, name, rendered_subject, rendered_body, status, idempotency_key
        ) VALUES (?,?,?,?,?,?,?,?)
      `);
      for (const c of contacts) {
        const isUnsub = c.consent_status === "unsubscribed" || unsubs.has(normalizeEmail(c.email));
        if (isUnsub) skippedUnsub++;
        const firstName = (c.full_name || c.email.split("@")[0]).split(/\s+/)[0];
        let custom: Record<string, string> = {};
        try { custom = JSON.parse(c.custom_fields_json || "{}"); } catch { custom = {}; }
        const render = (tpl: string) =>
          tpl
            .replace(/\{\{\s*name\s*\}\}/gi, c.full_name || firstName)
            .replace(/\{\{\s*first_name\s*\}\}/gi, firstName)
            .replace(/\{\{\s*email\s*\}\}/gi, c.email)
            .replace(/\{\{\s*group\s*\}\}/gi, group?.name || c.category)
            .replace(/\{\{\s*institution\s*\}\}/gi, input.institutionName)
            .replace(/\{\{\s*([a-z0-9_]+)\s*\}\}/gi, (_m, k) => custom[k] ?? "");
        insertRecip.run(
          campaignId, c.id, c.email, c.full_name, render(input.subject), render(input.body),
          isUnsub ? "skipped_unsubscribed" : "pending",
          `camp:${organizationId}:${campaignId}:${c.id}:${normalizeEmail(c.email)}`
        );
      }
      this.db.prepare("UPDATE bulk_campaigns SET skipped_unsubscribed_count = ?, total_recipients = ? WHERE id = ?").run(skippedUnsub, contacts.length - skippedUnsub, campaignId);
      return campaignId;
    })();
    return this.getBulkCampaign(organizationId, id)!;
  }

  approveAndConfirmCampaign(organizationId: number, campaignId: number, actor: string): boolean {
    const camp = this.getBulkCampaign(organizationId, campaignId);
    if (!camp || camp.status === "sent" || camp.status === "cancelled") return false;
    const schedule = camp.scheduled_for || new Date().toISOString();
    return this.db.prepare(`
      UPDATE bulk_campaigns SET
        confirmed_by = ?, confirmed_at = datetime('now'),
        approved_by = ?, approved_at = datetime('now'),
        scheduled_for = ?, status = 'scheduled', updated_at = datetime('now')
      WHERE organization_id = ? AND id = ?
    `).run(actor, actor, schedule, organizationId, campaignId).changes > 0;
  }

  cancelBulkCampaign(organizationId: number, campaignId: number): boolean {
    return this.db.prepare(
      `UPDATE bulk_campaigns SET status = 'cancelled', updated_at = datetime('now') WHERE organization_id = ? AND id = ? AND status IN ('draft','pending_approval','scheduled')`
    ).run(organizationId, campaignId).changes > 0;
  }

  // ── Knowledge Base (Module 8) ─────────────────────────────────────────────

  listKnowledgeDocs(organizationId: number, departmentId?: number | null): KnowledgeDocRow[] {
    if (departmentId !== undefined && departmentId !== null) {
      return this.db.prepare("SELECT * FROM knowledge_documents WHERE organization_id = ? AND active = 1 AND (department_id IS NULL OR department_id = ?) ORDER BY updated_at DESC, id DESC").all(organizationId, departmentId) as KnowledgeDocRow[];
    }
    return this.db.prepare("SELECT * FROM knowledge_documents WHERE organization_id = ? ORDER BY active DESC, updated_at DESC, id DESC").all(organizationId) as KnowledgeDocRow[];
  }

  getKnowledgeDoc(organizationId: number, id: number): KnowledgeDocRow | undefined {
    return this.db.prepare("SELECT * FROM knowledge_documents WHERE organization_id = ? AND id = ?").get(organizationId, id) as KnowledgeDocRow | undefined;
  }

  createKnowledgeDoc(organizationId: number, input: {
    title: string;
    category?: string;
    department_id?: number | null;
    source_type: "upload" | "website" | "manual";
    source_url?: string;
    filename?: string;
    mime?: string;
    content_text: string;
    created_by: string;
  }): KnowledgeDocRow {
    const hash = hashContent(input.content_text);
    const id = this.db.transaction(() => {
      const info = this.db.prepare(`
        INSERT INTO knowledge_documents (
          organization_id, title, category, department_id, source_type, source_url,
          filename, mime, content_text, content_hash, version, created_by
        ) VALUES (?,?,?,?,?,?,?,?,?,?,1,?)
      `).run(
        organizationId, input.title.trim(), (input.category ?? "general").trim(), input.department_id ?? null,
        input.source_type ?? "manual", (input.source_url ?? "").trim(), (input.filename ?? "").trim(),
        (input.mime ?? "text/plain").trim(), input.content_text.trim(), hash, input.created_by
      );
      const docId = Number(info.lastInsertRowid);
      this.db.prepare(
        `INSERT INTO knowledge_document_versions (document_id, version, title, content_text, content_hash, change_note, updated_by) VALUES (?,1,?,?,?,'Initial version',?)`
      ).run(docId, input.title.trim(), input.content_text.trim(), hash, input.created_by);
      return docId;
    })();
    return this.getKnowledgeDoc(organizationId, id)!;
  }

  updateKnowledgeDoc(organizationId: number, id: number, input: { title: string; category?: string; department_id?: number | null; content_text: string; change_note?: string; updated_by: string }): KnowledgeDocRow | undefined {
    const current = this.getKnowledgeDoc(organizationId, id);
    if (!current) return undefined;
    const hash = hashContent(input.content_text);
    const nextVersion = current.version + 1;
    this.db.transaction(() => {
      this.db.prepare(`
        UPDATE knowledge_documents SET title = ?, category = ?, department_id = ?, content_text = ?, content_hash = ?, version = ?, updated_at = datetime('now')
        WHERE organization_id = ? AND id = ?
      `).run(input.title.trim(), (input.category ?? current.category).trim(), input.department_id ?? null, input.content_text.trim(), hash, nextVersion, organizationId, id);
      this.db.prepare(
        `INSERT INTO knowledge_document_versions (document_id, version, title, content_text, content_hash, change_note, updated_by) VALUES (?,?,?,?,?,?,?)`
      ).run(id, nextVersion, input.title.trim(), input.content_text.trim(), hash, (input.change_note ?? "Updated content").trim(), input.updated_by);
    })();
    return this.getKnowledgeDoc(organizationId, id);
  }

  listKnowledgeVersions(organizationId: number, docId: number) {
    return this.db.prepare(
      `SELECT v.* FROM knowledge_document_versions v JOIN knowledge_documents d ON d.id = v.document_id WHERE d.organization_id = ? AND v.document_id = ? ORDER BY v.version DESC`
    ).all(organizationId, docId) as Array<{ id: number; version: number; title: string; content_text: string; change_note: string; updated_by: string; created_at: string }>;
  }

  toggleKnowledgeDoc(organizationId: number, id: number, active: boolean): boolean {
    return this.db.prepare("UPDATE knowledge_documents SET active = ?, updated_at = datetime('now') WHERE organization_id = ? AND id = ?").run(active ? 1 : 0, organizationId, id).changes > 0;
  }

  listKnowledgeFaqs(organizationId: number, departmentId?: number | null): KnowledgeFaqRow[] {
    if (departmentId !== undefined && departmentId !== null) {
      return this.db.prepare("SELECT * FROM knowledge_faqs WHERE organization_id = ? AND active = 1 AND (department_id IS NULL OR department_id = ?) ORDER BY id DESC").all(organizationId, departmentId) as KnowledgeFaqRow[];
    }
    return this.db.prepare("SELECT * FROM knowledge_faqs WHERE organization_id = ? ORDER BY active DESC, id DESC").all(organizationId) as KnowledgeFaqRow[];
  }

  createKnowledgeFaq(organizationId: number, input: { question: string; answer: string; category?: string; department_id?: number | null; keywords?: string; updated_by: string }): number {
    const info = this.db.prepare(
      `INSERT INTO knowledge_faqs (organization_id, question, answer, category, department_id, keywords, updated_by) VALUES (?,?,?,?,?,?,?)`
    ).run(organizationId, input.question.trim(), input.answer.trim(), (input.category ?? "general").trim(), input.department_id ?? null, (input.keywords ?? "").trim(), input.updated_by);
    return Number(info.lastInsertRowid);
  }

  deleteKnowledgeFaq(organizationId: number, id: number): boolean {
    return this.db.prepare("DELETE FROM knowledge_faqs WHERE organization_id = ? AND id = ?").run(organizationId, id).changes > 0;
  }

  retrieveKnowledge(organizationId: number, query: string, opts: { departmentId?: number | null; limit?: number; logGapOnMiss?: boolean; applicantId?: number | null; category?: string } = {}): KnowledgeRetrievalResult {
    const docs = this.listKnowledgeDocs(organizationId, opts.departmentId);
    const faqs = this.listKnowledgeFaqs(organizationId, opts.departmentId);
    const res = rankKnowledge(query, docs, faqs, { departmentId: opts.departmentId, limit: opts.limit });
    if (res.missingInfo && opts.logGapOnMiss && query.trim().length >= 8) {
      this.logKnowledgeGap(organizationId, query.trim().slice(0, 300), opts.applicantId ?? null, opts.category ?? "", opts.departmentId ?? null);
    }
    return res;
  }

  logKnowledgeGap(organizationId: number, queryText: string, applicantId: number | null, category = "", departmentId: number | null = null): void {
    const dup = this.db.prepare(
      `SELECT 1 FROM knowledge_gaps WHERE organization_id = ? AND lower(query_text) = lower(?) AND status = 'open'`
    ).get(organizationId, queryText);
    if (dup) return;
    this.db.prepare(
      `INSERT INTO knowledge_gaps (organization_id, applicant_id, query_text, category, department_id) VALUES (?,?,?,?,?)`
    ).run(organizationId, applicantId, queryText, category, departmentId);
  }

  listKnowledgeGaps(organizationId: number, status?: string) {
    if (status && status !== "all") {
      return this.db.prepare("SELECT * FROM knowledge_gaps WHERE organization_id = ? AND status = ? ORDER BY id DESC LIMIT 100").all(organizationId, status) as Array<{ id: number; applicant_id: number | null; query_text: string; category: string; department_id: number | null; status: string; resolution_note: string; resolved_by: string | null; created_at: string }>;
    }
    return this.db.prepare("SELECT * FROM knowledge_gaps WHERE organization_id = ? ORDER BY status = 'open' DESC, id DESC LIMIT 100").all(organizationId) as Array<{ id: number; applicant_id: number | null; query_text: string; category: string; department_id: number | null; status: string; resolution_note: string; resolved_by: string | null; created_at: string }>;
  }

  resolveKnowledgeGap(organizationId: number, id: number, status: "resolved" | "dismissed", note: string, actor: string): boolean {
    return this.db.prepare(
      `UPDATE knowledge_gaps SET status = ?, resolution_note = ?, resolved_by = ?, resolved_at = datetime('now') WHERE organization_id = ? AND id = ?`
    ).run(status, note.trim(), actor, organizationId, id).changes > 0;
  }

  // ── Visual Workflows (Module 12) ──────────────────────────────────────────

  listWorkflows(organizationId: number): WorkflowRow[] {
    return this.db.prepare("SELECT * FROM workflows WHERE organization_id = ? ORDER BY id DESC").all(organizationId) as WorkflowRow[];
  }

  getWorkflow(organizationId: number, id: number): WorkflowRow | undefined {
    return this.db.prepare("SELECT * FROM workflows WHERE organization_id = ? AND id = ?").get(organizationId, id) as WorkflowRow | undefined;
  }

  createWorkflow(organizationId: number, input: {
    name: string;
    description?: string;
    trigger_event: WorkflowTriggerEvent;
    steps: WorkflowStep[];
    enabled?: boolean;
    template_key?: string;
    created_by: string;
  }): WorkflowRow {
    const cleanSteps = parseWorkflowSteps(JSON.stringify(input.steps));
    const info = this.db.prepare(
      `INSERT INTO workflows (organization_id, name, description, trigger_event, enabled, steps_json, template_key, created_by) VALUES (?,?,?,?,?,?,?,?)`
    ).run(organizationId, input.name.trim(), (input.description ?? "").trim(), input.trigger_event, input.enabled === false ? 0 : 1, JSON.stringify(cleanSteps), input.template_key ?? "", input.created_by);
    return this.getWorkflow(organizationId, Number(info.lastInsertRowid))!;
  }

  updateWorkflow(organizationId: number, id: number, input: { name: string; description?: string; trigger_event: WorkflowTriggerEvent; steps: WorkflowStep[] }): boolean {
    const cleanSteps = parseWorkflowSteps(JSON.stringify(input.steps));
    return this.db.prepare(
      `UPDATE workflows SET name = ?, description = ?, trigger_event = ?, steps_json = ?, version = version + 1, updated_at = datetime('now') WHERE organization_id = ? AND id = ?`
    ).run(input.name.trim(), (input.description ?? "").trim(), input.trigger_event, JSON.stringify(cleanSteps), organizationId, id).changes > 0;
  }

  toggleWorkflow(organizationId: number, id: number, enabled: boolean): boolean {
    return this.db.prepare("UPDATE workflows SET enabled = ?, updated_at = datetime('now') WHERE organization_id = ? AND id = ?").run(enabled ? 1 : 0, organizationId, id).changes > 0;
  }

  deleteWorkflow(organizationId: number, id: number): boolean {
    return this.db.prepare("DELETE FROM workflows WHERE organization_id = ? AND id = ?").run(organizationId, id).changes > 0;
  }

  recordWorkflowExecution(organizationId: number, entry: {
    workflow_id: number; applicant_id: number | null; trigger_event: string;
    status: "completed" | "failed" | "skipped"; steps_log: unknown[]; error_message: string; duration_ms: number;
  }): void {
    this.db.prepare(
      `INSERT INTO workflow_executions (organization_id, workflow_id, applicant_id, trigger_event, status, steps_log_json, error_message, duration_ms) VALUES (?,?,?,?,?,?,?,?)`
    ).run(organizationId, entry.workflow_id, entry.applicant_id, entry.trigger_event, entry.status, JSON.stringify(entry.steps_log), entry.error_message, entry.duration_ms);
  }

  listWorkflowExecutions(organizationId: number, limit = 60) {
    return this.db.prepare(
      `SELECT e.*, w.name AS workflow_name FROM workflow_executions e JOIN workflows w ON w.id = e.workflow_id WHERE e.organization_id = ? ORDER BY e.id DESC LIMIT ?`
    ).all(organizationId, limit) as Array<{ id: number; workflow_id: number; workflow_name: string; applicant_id: number | null; trigger_event: string; status: string; steps_log_json: string; error_message: string; duration_ms: number; executed_at: string }>;
  }

  // ── Outbound Webhooks & API Keys (Module 15) ──────────────────────────────

  listOutboundWebhooks(organizationId: number): OutboundWebhookRow[] {
    return this.db.prepare("SELECT * FROM outbound_webhooks WHERE organization_id = ? ORDER BY id DESC").all(organizationId) as OutboundWebhookRow[];
  }

  createOutboundWebhook(organizationId: number, input: { name: string; target_url: string; events: string[]; secret: string }): number {
    const hash = crypto.createHash("sha256").update(input.secret).digest("hex");
    const info = this.db.prepare(
      `INSERT INTO outbound_webhooks (organization_id, name, target_url, events_json, secret_hash, signing_secret_encrypted) VALUES (?,?,?,?,?,?)`
    ).run(organizationId, input.name.trim(), input.target_url.trim(), JSON.stringify(input.events), hash, seal(input.secret));
    return Number(info.lastInsertRowid);
  }

  webhookSigningSecret(webhook: OutboundWebhookRow): string {
    return unseal(webhook.signing_secret_encrypted);
  }

  recordWebhookLog(organizationId: number, webhookId: number, eventName: string, statusCode: number | null, success: boolean, error: string, preview: string): void {
    this.db.prepare("UPDATE outbound_webhooks SET last_status = ?, last_error = ?, last_triggered_at = datetime('now') WHERE organization_id = ? AND id = ?").run(statusCode, error, organizationId, webhookId);
    this.db.prepare("INSERT INTO outbound_webhook_logs (organization_id, webhook_id, event_name, status_code, success, error, payload_preview) VALUES (?,?,?,?,?,?,?)").run(organizationId, webhookId, eventName, statusCode, success ? 1 : 0, error, preview.slice(0, 500));
  }

  deleteOutboundWebhook(organizationId: number, id: number): boolean {
    return this.db.prepare("DELETE FROM outbound_webhooks WHERE organization_id = ? AND id = ?").run(organizationId, id).changes > 0;
  }

  listWebhookLogs(organizationId: number, limit = 40) {
    return this.db.prepare(
      `SELECT l.*, w.name AS webhook_name FROM outbound_webhook_logs l JOIN outbound_webhooks w ON w.id = l.webhook_id WHERE l.organization_id = ? ORDER BY l.id DESC LIMIT ?`
    ).all(organizationId, limit) as Array<{ id: number; webhook_name: string; event_name: string; status_code: number | null; success: number; error: string; at: string }>;
  }

  listApiKeys(organizationId: number) {
    return this.db.prepare("SELECT id, name, key_prefix, scopes_json, created_by, last_used_at, revoked_at, created_at FROM api_keys WHERE organization_id = ? ORDER BY id DESC").all(organizationId) as Array<{ id: number; name: string; key_prefix: string; scopes_json: string; created_by: string; last_used_at: string | null; revoked_at: string | null; created_at: string }>;
  }

  createApiKey(organizationId: number, name: string, prefix: string, hash: string, scopes: string[], createdBy: string): number {
    const info = this.db.prepare(
      `INSERT INTO api_keys (organization_id, name, key_prefix, key_hash, scopes_json, created_by) VALUES (?,?,?,?,?,?)`
    ).run(organizationId, name.trim(), prefix, hash, JSON.stringify(scopes), createdBy);
    return Number(info.lastInsertRowid);
  }

  findActiveApiKeyByHash(hash: string): { id: number; organization_id: number; scopes: string[] } | null {
    const row = this.db.prepare("SELECT id, organization_id, scopes_json FROM api_keys WHERE key_hash = ? AND revoked_at IS NULL").get(hash) as { id: number; organization_id: number; scopes_json: string } | undefined;
    if (!row) return null;
    this.db.prepare("UPDATE api_keys SET last_used_at = datetime('now') WHERE id = ?").run(row.id);
    let scopes: string[] = ["read"];
    try { scopes = JSON.parse(row.scopes_json || '["read"]'); } catch { scopes = ["read"]; }
    return { id: row.id, organization_id: row.organization_id, scopes };
  }

  revokeApiKey(organizationId: number, id: number): boolean {
    return this.db.prepare("UPDATE api_keys SET revoked_at = datetime('now') WHERE organization_id = ? AND id = ? AND revoked_at IS NULL").run(organizationId, id).changes > 0;
  }

  // ── Processing Job Queue (Module 16) ──────────────────────────────────────

  enqueueJob(organizationId: number, jobType: string, payload: Record<string, unknown>, dedupeKey?: string, maxAttempts = 5): number | null {
    const info = this.db.prepare(
      `INSERT OR IGNORE INTO job_queue (organization_id, job_type, dedupe_key, payload_json, max_attempts) VALUES (?,?,?,?,?)`
    ).run(organizationId, jobType, dedupeKey ?? null, JSON.stringify(payload), Math.max(1, maxAttempts));
    return info.changes > 0 ? Number(info.lastInsertRowid) : null;
  }

  listJobs(organizationId: number, status?: string, limit = 100) {
    if (status && status !== "all") {
      return this.db.prepare("SELECT * FROM job_queue WHERE organization_id = ? AND status = ? ORDER BY id DESC LIMIT ?").all(organizationId, status, limit) as Array<{ id: number; job_type: string; status: string; attempts: number; max_attempts: number; next_run_at: string; last_error: string; updated_at: string }>;
    }
    return this.db.prepare("SELECT * FROM job_queue WHERE organization_id = ? ORDER BY id DESC LIMIT ?").all(organizationId, limit) as Array<{ id: number; job_type: string; status: string; attempts: number; max_attempts: number; next_run_at: string; last_error: string; updated_at: string }>;
  }

  retryJob(organizationId: number, id: number): boolean {
    return this.db.prepare("UPDATE job_queue SET status = 'queued', attempts = 0, last_error = '', next_run_at = datetime('now'), updated_at = datetime('now') WHERE organization_id = ? AND id = ? AND status IN ('failed','dead_letter')").run(organizationId, id).changes > 0;
  }

  discardJob(organizationId: number, id: number): boolean {
    return this.db.prepare("DELETE FROM job_queue WHERE organization_id = ? AND id = ? AND status IN ('failed','dead_letter','queued')").run(organizationId, id).changes > 0;
  }

  failJobAttempt(id: number, errorMessage: string): "requeued" | "dead_letter" {
    const row = this.db.prepare("SELECT attempts, max_attempts FROM job_queue WHERE id = ?").get(id) as { attempts: number; max_attempts: number } | undefined;
    if (!row) return "dead_letter";
    if (row.attempts >= row.max_attempts) {
      this.db.prepare("UPDATE job_queue SET status = 'dead_letter', last_error = ?, updated_at = datetime('now') WHERE id = ?").run(errorMessage.slice(0, 500), id);
      return "dead_letter";
    }
    this.db.prepare("UPDATE job_queue SET status = 'queued', next_run_at = ?, last_error = ?, updated_at = datetime('now') WHERE id = ?").run(retryBackoffIso(row.attempts), errorMessage.slice(0, 500), id);
    return "requeued";
  }

  // ── Compliance Incidents (Module 11 — Kenya DPA / ODPC) ───────────────────

  listComplianceIncidents(organizationId: number) {
    return this.db.prepare("SELECT * FROM compliance_incidents WHERE organization_id = ? ORDER BY id DESC LIMIT 100").all(organizationId) as Array<{
      id: number; title: string; severity: string; summary: string; affected_subjects_estimate: number;
      odpc_notification_due_at: string | null; odpc_notified_at: string | null; status: string; reported_by: string; remediation_notes: string; created_at: string;
    }>;
  }

  createComplianceIncident(organizationId: number, input: { title: string; severity: string; summary: string; affected_subjects_estimate: number; reported_by: string }): number {
    // Kenya Data Protection Act 2019: 72-hour ODPC notification deadline
    const due72h = new Date(Date.now() + 72 * 3600_000).toISOString();
    const info = this.db.prepare(
      `INSERT INTO compliance_incidents (organization_id, title, severity, summary, affected_subjects_estimate, odpc_notification_due_at, reported_by) VALUES (?,?,?,?,?,?,?)`
    ).run(organizationId, input.title.trim(), input.severity, input.summary.trim(), Math.max(0, input.affected_subjects_estimate), due72h, input.reported_by);
    return Number(info.lastInsertRowid);
  }

  updateComplianceIncidentStatus(organizationId: number, id: number, status: string, notes: string): boolean {
    const notifiedClause = status === "reported" ? ", odpc_notified_at = COALESCE(odpc_notified_at, datetime('now'))" : "";
    return this.db.prepare(
      `UPDATE compliance_incidents SET status = ?, remediation_notes = ?, updated_at = datetime('now')${notifiedClause} WHERE organization_id = ? AND id = ?`
    ).run(status, notes.trim(), organizationId, id).changes > 0;
  }

  exportDsar(organizationId: number, email: string) {
    const addr = normalizeEmail(email);
    const exactMatch = (field: string): boolean => {
      const m: string[] = String(field ?? "").toLowerCase().match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/g) ?? [];
      return m.includes(addr);
    };
    const contact = this.db.prepare("SELECT * FROM contacts WHERE organization_id = ? AND email = ?").get(organizationId, addr) ?? null;
    const cases = this.db.prepare("SELECT id, ref_number, email_address, full_name, phone, case_type_code, lifecycle, triage, priority, category, outcome, created_at, updated_at FROM applicants WHERE organization_id = ? AND lower(email_address) = ?").all(organizationId, addr);
    const rawEmails = this.db.prepare("SELECT id, direction, from_addr, to_addr, subject, body, at, category FROM emails WHERE organization_id = ? AND (lower(from_addr) LIKE ? OR lower(to_addr) LIKE ?) ORDER BY at DESC LIMIT 500").all(organizationId, `%${addr}%`, `%${addr}%`) as Array<{ id: number; direction: string; from_addr: string; to_addr: string; subject: string; body: string; at: string; category: string }>;
    const emails = rawEmails.filter((e) => exactMatch(e.from_addr) || exactMatch(e.to_addr));
    const payments = this.db.prepare("SELECT reference, label, amount_due, amount_paid, currency, due_date, status, updated_at FROM payment_statuses WHERE organization_id = ? AND contact_email = ?").all(organizationId, addr);
    const unsubscribes = this.db.prepare("SELECT email, reason, source, unsubscribed_at FROM email_unsubscribes WHERE organization_id = ? AND email = ?").all(organizationId, addr);
    const reminders = this.db.prepare("SELECT trigger_type, status, subject, detail, at FROM reminder_history WHERE organization_id = ? AND lower(recipient) = ? ORDER BY at DESC LIMIT 200").all(organizationId, addr);
    return { exportedAt: new Date().toISOString(), organizationId, dataSubjectEmail: addr, contact, cases, emails, payments, unsubscribes, reminders };
  }

  eraseDataSubject(organizationId: number, email: string, actor: string): { contactsRemoved: number; unsubscribed: boolean; casesAnonymized: number } {
    const addr = normalizeEmail(email);
    const anon = `erased-${crypto.createHash("sha256").update(addr).digest("hex").slice(0, 10)}@erased.invalid`;
    let contactsRemoved = 0;
    let casesAnonymized = 0;
    this.db.transaction(() => {
      contactsRemoved = this.db.prepare("DELETE FROM contacts WHERE organization_id = ? AND email = ?").run(organizationId, addr).changes;
      casesAnonymized = this.db.prepare(
        `UPDATE applicants SET full_name = '[Erased Data Subject]', phone = NULL, email_address = ?, updated_at = datetime('now') WHERE organization_id = ? AND lower(email_address) = ?`
      ).run(anon, organizationId, addr).changes;
      this.addUnsubscribe(organizationId, addr, "Data subject erasure request", "dsar_erasure");
      this.repo.audit(null, actor, "compliance_erasure", `contactsRemoved=${contactsRemoved} casesAnonymized=${casesAnonymized}`);
    })();
    return { contactsRemoved, unsubscribed: true, casesAnonymized };
  }

  // ── Support Tickets (Module 14) ───────────────────────────────────────────

  listSupportTickets(organizationId?: number) {
    if (organizationId !== undefined) {
      return this.db.prepare("SELECT t.*, o.name AS organization_name FROM support_tickets t JOIN organizations o ON o.id = t.organization_id WHERE t.organization_id = ? ORDER BY t.id DESC LIMIT 100").all(organizationId) as Array<{ id: number; organization_id: number; organization_name: string; submitted_by: string; subject: string; category: string; priority: string; description: string; status: string; operator_note: string; created_at: string }>;
    }
    return this.db.prepare("SELECT t.*, o.name AS organization_name FROM support_tickets t JOIN organizations o ON o.id = t.organization_id ORDER BY t.status = 'open' DESC, t.id DESC LIMIT 100").all() as Array<{ id: number; organization_id: number; organization_name: string; submitted_by: string; subject: string; category: string; priority: string; description: string; status: string; operator_note: string; created_at: string }>;
  }

  createSupportTicket(organizationId: number, input: { submitted_by: string; subject: string; category: string; priority: string; description: string }): number {
    const info = this.db.prepare(
      `INSERT INTO support_tickets (organization_id, submitted_by, subject, category, priority, description) VALUES (?,?,?,?,?,?)`
    ).run(organizationId, input.submitted_by, input.subject.trim(), input.category.trim(), input.priority, input.description.trim());
    return Number(info.lastInsertRowid);
  }

  updateSupportTicket(id: number, status: string, operatorNote: string): boolean {
    return this.db.prepare("UPDATE support_tickets SET status = ?, operator_note = ?, updated_at = datetime('now') WHERE id = ?").run(status, operatorNote.trim(), id).changes > 0;
  }

  // ── User Dashboard Widget Preferences (Module 17) ─────────────────────────

  getDashboardWidgets(staffId: number): string[] {
    const row = this.db.prepare("SELECT dashboard_widgets_json FROM user_preferences WHERE staff_id = ?").get(staffId) as { dashboard_widgets_json: string } | undefined;
    if (!row) return [...DEFAULT_DASHBOARD_WIDGETS];
    try {
      const parsed = JSON.parse(row.dashboard_widgets_json);
      if (Array.isArray(parsed) && parsed.length > 0) return parsed.map(String);
    } catch { /* fall through */ }
    return [...DEFAULT_DASHBOARD_WIDGETS];
  }

  saveDashboardWidgets(staffId: number, widgets: string[]): void {
    const clean = widgets.filter((w) => DEFAULT_DASHBOARD_WIDGETS.includes(w));
    this.db.prepare(`
      INSERT INTO user_preferences (staff_id, dashboard_widgets_json, updated_at) VALUES (?,?,datetime('now'))
      ON CONFLICT(staff_id) DO UPDATE SET dashboard_widgets_json = excluded.dashboard_widgets_json, updated_at = datetime('now')
    `).run(staffId, JSON.stringify(clean.length ? clean : DEFAULT_DASHBOARD_WIDGETS));
  }

  // ── Analytics & Date-Range Reporting (Module 10) ──────────────────────────

  analyticsReport(organizationId: number, fromDate: string, toDate: string, demo = 0): AnalyticsReport {
    const fromIso = `${fromDate.slice(0, 10)} 00:00:00`;
    const toIso = `${toDate.slice(0, 10)} 23:59:59`;
    const normDate = (col: string) => `replace(substr(${col}, 1, 19), 'T', ' ')`;

    const emailCounts = this.db.prepare(`
      SELECT
        SUM(CASE WHEN e.direction = 'in' THEN 1 ELSE 0 END) AS received,
        SUM(CASE WHEN e.direction = 'out' THEN 1 ELSE 0 END) AS sent,
        SUM(CASE WHEN e.direction = 'out' AND e.auto = 1 THEN 1 ELSE 0 END) AS auto_sent,
        SUM(CASE WHEN e.direction = 'out' AND e.auto = 0 THEN 1 ELSE 0 END) AS human_sent
      FROM emails e
      LEFT JOIN applicants a ON a.id = e.applicant_id
      WHERE e.organization_id = ?
        AND (a.id IS NULL OR a.demo = ?)
        AND ${normDate("e.at")} BETWEEN ? AND ?
    `).get(organizationId, demo, fromIso, toIso) as { received: number | null; sent: number | null; auto_sent: number | null; human_sent: number | null };

    const processed = (this.db.prepare(`
      SELECT COUNT(*) AS n FROM applicants WHERE organization_id = ? AND demo = ? AND ${normDate("created_at")} BETWEEN ? AND ?
    `).get(organizationId, demo, fromIso, toIso) as { n: number }).n;

    const draftsQueued = (this.db.prepare(`
      SELECT COUNT(*) AS n FROM outbox o JOIN applicants a ON a.id = o.applicant_id WHERE a.organization_id = ? AND a.demo = ? AND o.mode = 'queued'
    `).get(organizationId, demo) as { n: number }).n;

    const avgResp = this.db.prepare(`
      SELECT AVG((julianday(sla_handled_at) - julianday(created_at)) * 1440.0) AS mins
      FROM applicants
      WHERE organization_id = ? AND demo = ? AND sla_handled_at IS NOT NULL AND ${normDate("created_at")} BETWEEN ? AND ?
    `).get(organizationId, demo, fromIso, toIso) as { mins: number | null };

    const unanswered = (this.db.prepare(`
      SELECT COUNT(*) AS n FROM applicants a
      WHERE a.organization_id = ? AND a.demo = ? AND a.lifecycle <> 'completed'
        AND EXISTS (SELECT 1 FROM emails e WHERE e.applicant_id = a.id AND e.direction = 'in')
        AND NOT EXISTS (SELECT 1 FROM emails e WHERE e.applicant_id = a.id AND e.direction = 'out'
          AND e.at >= (SELECT MAX(ei.at) FROM emails ei WHERE ei.applicant_id = a.id AND ei.direction = 'in'))
    `).get(organizationId, demo) as { n: number }).n;

    const deadLetters = (this.db.prepare("SELECT COUNT(*) AS n FROM dead_letters WHERE organization_id = ? AND demo = ? AND resolved_at IS NULL").get(organizationId, demo) as { n: number }).n;
    const failedScheduled = (this.db.prepare("SELECT COUNT(*) AS n FROM scheduled_emails WHERE organization_id = ? AND status = 'failed'").get(organizationId) as { n: number }).n;
    const failedDeliveries = (this.db.prepare(`SELECT COUNT(*) AS n FROM delivery_attempts WHERE organization_id = ? AND state IN ('provider_rejected','held_ambiguous') AND ${normDate("created_at")} BETWEEN ? AND ?`).get(organizationId, fromIso, toIso) as { n: number }).n;
    const failedWorkflows = (this.db.prepare(`SELECT COUNT(*) AS n FROM workflow_executions WHERE organization_id = ? AND status = 'failed' AND ${normDate("executed_at")} BETWEEN ? AND ?`).get(organizationId, fromIso, toIso) as { n: number }).n;
    const failedJobs = (this.db.prepare("SELECT COUNT(*) AS n FROM job_queue WHERE organization_id = ? AND status IN ('failed','dead_letter')").get(organizationId) as { n: number }).n;

    const deptRows = this.db.prepare(`
      SELECT a.department_id AS dept_id, COALESCE(d.name, 'Unassigned') AS name,
        COUNT(*) AS total_cases,
        SUM(CASE WHEN a.lifecycle <> 'completed' THEN 1 ELSE 0 END) AS open_cases,
        SUM(CASE WHEN a.lifecycle = 'completed' THEN 1 ELSE 0 END) AS resolved_cases,
        AVG(CASE WHEN a.sla_handled_at IS NOT NULL THEN (julianday(a.sla_handled_at) - julianday(a.created_at)) * 1440.0 END) AS avg_mins
      FROM applicants a
      LEFT JOIN departments d ON d.id = a.department_id
      WHERE a.organization_id = ? AND a.demo = ? AND ${normDate("a.created_at")} BETWEEN ? AND ?
      GROUP BY a.department_id
      ORDER BY total_cases DESC
    `).all(organizationId, demo, fromIso, toIso) as Array<{ dept_id: number | null; name: string; total_cases: number; open_cases: number; resolved_cases: number; avg_mins: number | null }>;

    const catRows = this.db.prepare(`
      SELECT COALESCE(NULLIF(a.category, ''), 'uncategorised') AS category, COUNT(*) AS n
      FROM applicants a
      WHERE a.organization_id = ? AND a.demo = ? AND ${normDate("a.created_at")} BETWEEN ? AND ?
      GROUP BY category ORDER BY n DESC
    `).all(organizationId, demo, fromIso, toIso) as Array<{ category: string; n: number }>;
    const catTotal = catRows.reduce((s, r) => s + r.n, 0) || 1;

    const dailyRows = this.db.prepare(`
      SELECT substr(${normDate("e.at")}, 1, 10) AS day,
        SUM(CASE WHEN e.direction = 'in' THEN 1 ELSE 0 END) AS received,
        SUM(CASE WHEN e.direction = 'out' THEN 1 ELSE 0 END) AS sent
      FROM emails e
      LEFT JOIN applicants a ON a.id = e.applicant_id
      WHERE e.organization_id = ? AND (a.id IS NULL OR a.demo = ?) AND ${normDate("e.at")} BETWEEN ? AND ?
      GROUP BY day ORDER BY day ASC
    `).all(organizationId, demo, fromIso, toIso) as Array<{ day: string; received: number; sent: number }>;

    const sentTotal = Number(emailCounts.sent ?? 0);
    const autoSent = Number(emailCounts.auto_sent ?? 0);

    return {
      from: fromDate.slice(0, 10),
      to: toDate.slice(0, 10),
      emailsReceived: Number(emailCounts.received ?? 0),
      emailsSent: sentTotal,
      emailsProcessed: processed,
      automatedResponsesSent: autoSent,
      automatedDraftsQueued: draftsQueued,
      humanHandledEmails: Number(emailCounts.human_sent ?? 0),
      avgResponseMinutes: avgResp.mins !== null && Number.isFinite(avgResp.mins) ? Math.round(avgResp.mins) : null,
      unansweredEnquiries: unanswered,
      automationEffectivenessPct: sentTotal > 0 ? Math.round((autoSent / sentTotal) * 100) : 0,
      failedOperations: {
        deadLetters,
        failedScheduled,
        failedDeliveries,
        failedWorkflows,
        failedJobs,
        total: deadLetters + failedScheduled + failedDeliveries + failedWorkflows + failedJobs,
      },
      byDepartment: deptRows.map((r) => ({
        departmentId: r.dept_id,
        name: r.name,
        totalCases: r.total_cases,
        openCases: r.open_cases,
        resolvedCases: r.resolved_cases,
        avgResponseMinutes: r.avg_mins !== null && Number.isFinite(r.avg_mins) ? Math.round(r.avg_mins) : null,
      })),
      byCategory: catRows.map((r) => ({ category: r.category, count: r.n, pct: Math.round((r.n / catTotal) * 100) })),
      dailyVolume: dailyRows.map((r) => ({ day: r.day, received: Number(r.received ?? 0), sent: Number(r.sent ?? 0) })),
    };
  }
}
