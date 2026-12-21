/**
 * Durable, tenant-scoped schema extensions for the full ARS module suite:
 * departments, extra mailboxes, saved views, routing rules, email analysis,
 * scheduled email sending, automated follow-ups & payment statuses,
 * contacts & groups, bulk campaigns & unsubscribes, institutional knowledge
 * base (with versioning & gap tracking), visual workflows, outbound webhooks,
 * REST API keys, job queue, send rate-limit logs, compliance incidents,
 * support tickets, and per-user dashboard preferences.
 */

export const ARS_SCHEMA_TABLES = `
CREATE TABLE IF NOT EXISTS departments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  code TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL DEFAULT '',
  supervisor_staff_id INTEGER REFERENCES staff_users(id) ON DELETE SET NULL,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (organization_id, code)
);

CREATE TABLE IF NOT EXISTS organization_extra_mailboxes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  label TEXT NOT NULL,
  address TEXT NOT NULL,
  department_id INTEGER REFERENCES departments(id) ON DELETE SET NULL,
  provider TEXT NOT NULL DEFAULT 'gmail',
  client_id TEXT NOT NULL DEFAULT '',
  client_secret TEXT NOT NULL DEFAULT '',
  refresh_token TEXT NOT NULL DEFAULT '',
  disabled INTEGER NOT NULL DEFAULT 0,
  lifecycle_state TEXT NOT NULL DEFAULT 'needs_verification',
  last_sync_at TEXT,
  last_sync_error TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (organization_id, address)
);

CREATE TABLE IF NOT EXISTS saved_views (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  staff_id INTEGER REFERENCES staff_users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  surface TEXT NOT NULL DEFAULT 'mail',
  query_json TEXT NOT NULL DEFAULT '{}',
  is_shared INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS routing_rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  match_type TEXT NOT NULL CHECK (match_type IN ('keyword','sender','domain','category','priority')),
  pattern TEXT NOT NULL,
  department_id INTEGER REFERENCES departments(id) ON DELETE SET NULL,
  assign_to_staff_id INTEGER REFERENCES staff_users(id) ON DELETE SET NULL,
  priority_override TEXT,
  category_override TEXT,
  escalate_after_hours INTEGER,
  position INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS email_analysis (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  email_id INTEGER REFERENCES emails(id) ON DELETE CASCADE,
  applicant_id INTEGER REFERENCES applicants(id) ON DELETE SET NULL,
  message_id TEXT NOT NULL,
  language TEXT NOT NULL DEFAULT 'en',
  language_confidence REAL NOT NULL DEFAULT 0,
  intent TEXT NOT NULL DEFAULT 'other',
  intent_confidence REAL NOT NULL DEFAULT 0,
  spam_score REAL NOT NULL DEFAULT 0,
  is_spam INTEGER NOT NULL DEFAULT 0,
  spam_reasons_json TEXT NOT NULL DEFAULT '[]',
  is_duplicate INTEGER NOT NULL DEFAULT 0,
  duplicate_of_email_id INTEGER REFERENCES emails(id) ON DELETE SET NULL,
  sensitive_flags_json TEXT NOT NULL DEFAULT '[]',
  kb_sources_json TEXT NOT NULL DEFAULT '[]',
  missing_info INTEGER NOT NULL DEFAULT 0,
  suggested_department_id INTEGER REFERENCES departments(id) ON DELETE SET NULL,
  content_hash TEXT NOT NULL DEFAULT '',
  analyzed_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (organization_id, message_id)
);

CREATE TABLE IF NOT EXISTS scheduled_emails (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  demo INTEGER NOT NULL DEFAULT 0,
  created_by INTEGER REFERENCES staff_users(id) ON DELETE SET NULL,
  applicant_id INTEGER REFERENCES applicants(id) ON DELETE SET NULL,
  to_addresses TEXT NOT NULL,
  cc_addresses TEXT NOT NULL DEFAULT '',
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  template_key TEXT NOT NULL DEFAULT '',
  timezone TEXT NOT NULL DEFAULT 'UTC',
  scheduled_for TEXT NOT NULL,
  next_run_at TEXT,
  recurrence TEXT NOT NULL DEFAULT 'none' CHECK (recurrence IN ('none','daily','weekly','monthly','quarterly')),
  recurrence_interval INTEGER NOT NULL DEFAULT 1,
  recurrence_end_at TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('draft','pending','sending','sent','cancelled','failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  last_error TEXT NOT NULL DEFAULT '',
  sent_at TEXT,
  provider_message_id TEXT,
  -- Stable identity of the occurrence currently being attempted: captured on
  -- the claim and reused across retries so the delivery ledger can recognise
  -- already-delivered recipients instead of treating each retry (whose
  -- scheduled time moved) as a brand-new message. NULL between occurrences.
  attempt_anchor TEXT,
  -- JSON subset of to_addresses still owed after a partial failure; a retry
  -- resumes exactly these recipients instead of re-sending the whole list.
  retry_recipients TEXT,
  idempotency_key TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS scheduled_email_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  scheduled_email_id INTEGER NOT NULL REFERENCES scheduled_emails(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('sent','failed','skipped','cancelled')),
  recipients TEXT NOT NULL DEFAULT '',
  provider_message_id TEXT,
  error TEXT NOT NULL DEFAULT '',
  at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS payment_statuses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  applicant_id INTEGER REFERENCES applicants(id) ON DELETE SET NULL,
  contact_email TEXT NOT NULL,
  contact_name TEXT NOT NULL DEFAULT '',
  reference TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  amount_due REAL NOT NULL DEFAULT 0,
  amount_paid REAL NOT NULL DEFAULT 0,
  currency TEXT NOT NULL DEFAULT 'KES',
  due_date TEXT,
  status TEXT NOT NULL DEFAULT 'unpaid' CHECK (status IN ('unpaid','partial','overdue','paid','waived')),
  source TEXT NOT NULL DEFAULT 'authorized_import',
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (organization_id, reference)
);

CREATE TABLE IF NOT EXISTS followup_rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  trigger_type TEXT NOT NULL CHECK (trigger_type IN ('unanswered_email','incomplete_application','missing_document','payment_due','approaching_deadline','custom_condition')),
  delay_hours INTEGER NOT NULL DEFAULT 72,
  condition_json TEXT NOT NULL DEFAULT '{}',
  sequence_json TEXT NOT NULL DEFAULT '[]',
  template_key TEXT NOT NULL DEFAULT '',
  subject_template TEXT NOT NULL DEFAULT '',
  body_template TEXT NOT NULL DEFAULT '',
  action_mode TEXT NOT NULL DEFAULT 'draft' CHECK (action_mode IN ('draft','approve','send')),
  stop_on_reply INTEGER NOT NULL DEFAULT 1,
  stop_on_complete INTEGER NOT NULL DEFAULT 1,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_by INTEGER REFERENCES staff_users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS reminder_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  rule_id INTEGER REFERENCES followup_rules(id) ON DELETE SET NULL,
  applicant_id INTEGER REFERENCES applicants(id) ON DELETE SET NULL,
  payment_status_id INTEGER REFERENCES payment_statuses(id) ON DELETE SET NULL,
  recipient TEXT NOT NULL,
  trigger_type TEXT NOT NULL,
  step_index INTEGER NOT NULL DEFAULT 0,
  dedupe_key TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('sent','drafted','awaiting_approval','cancelled','failed','skipped')),
  subject TEXT NOT NULL DEFAULT '',
  detail TEXT NOT NULL DEFAULT '',
  at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS contacts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  full_name TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  organization_label TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT 'general',
  department_id INTEGER REFERENCES departments(id) ON DELETE SET NULL,
  custom_fields_json TEXT NOT NULL DEFAULT '{}',
  consent_status TEXT NOT NULL DEFAULT 'neutral' CHECK (consent_status IN ('opted_in','neutral','unsubscribed')),
  preferences_json TEXT NOT NULL DEFAULT '{}',
  notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (organization_id, email)
);

CREATE TABLE IF NOT EXISTS contact_groups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  group_type TEXT NOT NULL DEFAULT 'custom',
  description TEXT NOT NULL DEFAULT '',
  filter_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (organization_id, name)
);

CREATE TABLE IF NOT EXISTS contact_group_members (
  group_id INTEGER NOT NULL REFERENCES contact_groups(id) ON DELETE CASCADE,
  contact_id INTEGER NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  added_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (group_id, contact_id)
);

CREATE TABLE IF NOT EXISTS campaign_templates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'announcement',
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (organization_id, name)
);

CREATE TABLE IF NOT EXISTS bulk_campaigns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  demo INTEGER NOT NULL DEFAULT 0,
  name TEXT NOT NULL,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  template_id INTEGER REFERENCES campaign_templates(id) ON DELETE SET NULL,
  group_id INTEGER REFERENCES contact_groups(id) ON DELETE SET NULL,
  segment_category TEXT NOT NULL DEFAULT '',
  timezone TEXT NOT NULL DEFAULT 'UTC',
  scheduled_for TEXT,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','pending_approval','scheduled','sending','sent','cancelled','failed')),
  requires_confirmation INTEGER NOT NULL DEFAULT 0,
  confirmed_by TEXT,
  confirmed_at TEXT,
  approved_by TEXT,
  approved_at TEXT,
  send_limit INTEGER NOT NULL DEFAULT 500,
  total_recipients INTEGER NOT NULL DEFAULT 0,
  sent_count INTEGER NOT NULL DEFAULT 0,
  failed_count INTEGER NOT NULL DEFAULT 0,
  bounced_count INTEGER NOT NULL DEFAULT 0,
  skipped_unsubscribed_count INTEGER NOT NULL DEFAULT 0,
  created_by INTEGER REFERENCES staff_users(id) ON DELETE SET NULL,
  started_at TEXT,
  completed_at TEXT,
  last_error TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS bulk_campaign_recipients (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  campaign_id INTEGER NOT NULL REFERENCES bulk_campaigns(id) ON DELETE CASCADE,
  contact_id INTEGER REFERENCES contacts(id) ON DELETE SET NULL,
  email TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  rendered_subject TEXT NOT NULL DEFAULT '',
  rendered_body TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sent','failed','bounced','skipped_unsubscribed')),
  error TEXT NOT NULL DEFAULT '',
  provider_message_id TEXT,
  idempotency_key TEXT NOT NULL UNIQUE,
  sent_at TEXT
);

CREATE TABLE IF NOT EXISTS email_unsubscribes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'manual',
  unsubscribed_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (organization_id, email)
);

CREATE TABLE IF NOT EXISTS knowledge_documents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'general',
  department_id INTEGER REFERENCES departments(id) ON DELETE SET NULL,
  source_type TEXT NOT NULL DEFAULT 'manual' CHECK (source_type IN ('upload','website','manual')),
  source_url TEXT NOT NULL DEFAULT '',
  filename TEXT NOT NULL DEFAULT '',
  mime TEXT NOT NULL DEFAULT 'text/plain',
  content_text TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  active INTEGER NOT NULL DEFAULT 1,
  created_by TEXT NOT NULL DEFAULT 'system',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS knowledge_document_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  document_id INTEGER NOT NULL REFERENCES knowledge_documents(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  title TEXT NOT NULL,
  content_text TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  change_note TEXT NOT NULL DEFAULT '',
  updated_by TEXT NOT NULL DEFAULT 'system',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (document_id, version)
);

CREATE TABLE IF NOT EXISTS knowledge_faqs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  question TEXT NOT NULL,
  answer TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'general',
  department_id INTEGER REFERENCES departments(id) ON DELETE SET NULL,
  keywords TEXT NOT NULL DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1,
  updated_by TEXT NOT NULL DEFAULT 'system',
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS knowledge_gaps (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  applicant_id INTEGER REFERENCES applicants(id) ON DELETE SET NULL,
  query_text TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT '',
  department_id INTEGER REFERENCES departments(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved','dismissed')),
  resolution_note TEXT NOT NULL DEFAULT '',
  resolved_by TEXT,
  resolved_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS workflows (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  trigger_event TEXT NOT NULL CHECK (trigger_event IN ('email_received','case_created','unanswered_timeout','document_missing','payment_overdue','deadline_approaching','manual')),
  enabled INTEGER NOT NULL DEFAULT 1,
  steps_json TEXT NOT NULL DEFAULT '[]',
  template_key TEXT NOT NULL DEFAULT '',
  version INTEGER NOT NULL DEFAULT 1,
  created_by TEXT NOT NULL DEFAULT 'system',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS workflow_executions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  workflow_id INTEGER NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
  applicant_id INTEGER REFERENCES applicants(id) ON DELETE SET NULL,
  trigger_event TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('completed','failed','skipped')),
  steps_log_json TEXT NOT NULL DEFAULT '[]',
  error_message TEXT NOT NULL DEFAULT '',
  duration_ms INTEGER NOT NULL DEFAULT 0,
  executed_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS outbound_webhooks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  target_url TEXT NOT NULL,
  events_json TEXT NOT NULL DEFAULT '[]',
  secret_hash TEXT NOT NULL DEFAULT '',
  signing_secret_encrypted TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1,
  last_status INTEGER,
  last_error TEXT NOT NULL DEFAULT '',
  last_triggered_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS outbound_webhook_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  webhook_id INTEGER NOT NULL REFERENCES outbound_webhooks(id) ON DELETE CASCADE,
  event_name TEXT NOT NULL,
  status_code INTEGER,
  success INTEGER NOT NULL DEFAULT 0,
  error TEXT NOT NULL DEFAULT '',
  payload_preview TEXT NOT NULL DEFAULT '',
  at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS api_keys (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  key_prefix TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  scopes_json TEXT NOT NULL DEFAULT '["read"]',
  created_by TEXT NOT NULL DEFAULT 'system',
  last_used_at TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS job_queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  job_type TEXT NOT NULL,
  dedupe_key TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','completed','failed','dead_letter')),
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 5,
  next_run_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_error TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (organization_id, dedupe_key)
);

CREATE TABLE IF NOT EXISTS email_send_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  channel TEXT NOT NULL DEFAULT 'gmail',
  kind TEXT NOT NULL DEFAULT 'single',
  recipient_count INTEGER NOT NULL DEFAULT 1,
  sent_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS compliance_incidents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'medium' CHECK (severity IN ('low','medium','high','critical')),
  summary TEXT NOT NULL,
  affected_subjects_estimate INTEGER NOT NULL DEFAULT 0,
  odpc_notification_due_at TEXT,
  odpc_notified_at TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','investigating','reported','resolved')),
  reported_by TEXT NOT NULL,
  remediation_notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS support_tickets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  submitted_by TEXT NOT NULL,
  subject TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'general',
  priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('low','normal','high','urgent')),
  description TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','in_progress','resolved','closed')),
  operator_note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS user_preferences (
  staff_id INTEGER PRIMARY KEY REFERENCES staff_users(id) ON DELETE CASCADE,
  dashboard_widgets_json TEXT NOT NULL DEFAULT '[]',
  default_mail_view TEXT NOT NULL DEFAULT 'inbox',
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`;

export const ARS_SCHEMA_INDEXES = `
CREATE INDEX IF NOT EXISTS idx_departments_org ON departments(organization_id, active);
CREATE INDEX IF NOT EXISTS idx_extra_mailboxes_org ON organization_extra_mailboxes(organization_id, disabled);
CREATE INDEX IF NOT EXISTS idx_saved_views_org ON saved_views(organization_id, surface, staff_id);
CREATE INDEX IF NOT EXISTS idx_routing_rules_org ON routing_rules(organization_id, enabled, position);
CREATE INDEX IF NOT EXISTS idx_email_analysis_org_email ON email_analysis(organization_id, email_id);
CREATE INDEX IF NOT EXISTS idx_email_analysis_hash ON email_analysis(organization_id, content_hash, analyzed_at);
CREATE INDEX IF NOT EXISTS idx_scheduled_emails_due ON scheduled_emails(status, next_run_at);
CREATE INDEX IF NOT EXISTS idx_scheduled_emails_org ON scheduled_emails(organization_id, status, scheduled_for);
CREATE INDEX IF NOT EXISTS idx_scheduled_logs_email ON scheduled_email_logs(scheduled_email_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_payment_statuses_org ON payment_statuses(organization_id, status, due_date);
CREATE INDEX IF NOT EXISTS idx_followup_rules_org ON followup_rules(organization_id, enabled, trigger_type);
CREATE INDEX IF NOT EXISTS idx_reminder_history_org ON reminder_history(organization_id, at DESC);
CREATE INDEX IF NOT EXISTS idx_contacts_org ON contacts(organization_id, category, email);
CREATE INDEX IF NOT EXISTS idx_contacts_phone ON contacts(organization_id, phone);
CREATE INDEX IF NOT EXISTS idx_bulk_campaigns_org ON bulk_campaigns(organization_id, status, scheduled_for);
CREATE INDEX IF NOT EXISTS idx_bulk_recipients_campaign ON bulk_campaign_recipients(campaign_id, status);
CREATE INDEX IF NOT EXISTS idx_unsubscribes_org ON email_unsubscribes(organization_id, email);
CREATE INDEX IF NOT EXISTS idx_kb_docs_org ON knowledge_documents(organization_id, active, department_id);
CREATE INDEX IF NOT EXISTS idx_kb_versions_doc ON knowledge_document_versions(document_id, version DESC);
CREATE INDEX IF NOT EXISTS idx_kb_faqs_org ON knowledge_faqs(organization_id, active, department_id);
CREATE INDEX IF NOT EXISTS idx_kb_gaps_org ON knowledge_gaps(organization_id, status, id DESC);
CREATE INDEX IF NOT EXISTS idx_workflows_org ON workflows(organization_id, enabled, trigger_event);
CREATE INDEX IF NOT EXISTS idx_workflow_execs_org ON workflow_executions(organization_id, workflow_id, executed_at DESC);
CREATE INDEX IF NOT EXISTS idx_outbound_webhooks_org ON outbound_webhooks(organization_id, enabled);
CREATE INDEX IF NOT EXISTS idx_outbound_webhook_logs_wh ON outbound_webhook_logs(webhook_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_api_keys_org ON api_keys(organization_id, revoked_at);
CREATE INDEX IF NOT EXISTS idx_job_queue_due ON job_queue(status, next_run_at);
CREATE INDEX IF NOT EXISTS idx_email_send_log_org ON email_send_log(organization_id, sent_at DESC);
CREATE INDEX IF NOT EXISTS idx_compliance_incidents_org ON compliance_incidents(organization_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_support_tickets_org ON support_tickets(organization_id, status, created_at DESC);
`;

export const ARS_ADDITIONS: Array<[string, string, string]> = [
  ["applicants", "department_id", "INTEGER REFERENCES departments(id) ON DELETE SET NULL"],
  ["staff_users", "department_id", "INTEGER REFERENCES departments(id) ON DELETE SET NULL"],
  ["staff_users", "shared_inbox_access", "INTEGER NOT NULL DEFAULT 1"],
  ["staff_users", "is_supervisor", "INTEGER NOT NULL DEFAULT 0"],
  ["emails", "department_id", "INTEGER REFERENCES departments(id) ON DELETE SET NULL"],
  ["scheduled_emails", "attempt_anchor", "TEXT"],
  ["scheduled_emails", "retry_recipients", "TEXT"],
];
