/** SQLite schema and transactional, data-preserving forward migrations. */
import Database from "better-sqlite3";
import * as fs from "fs";
import * as path from "path";
import legacyStorage from "../../migrations/legacy-storage.json";
import { markDatabaseActive } from "./activity";
import { encryptSecret, secretsEncryptionAvailable } from "../util/secretbox";
import {
  AI_SCHEMA_TABLES, AI_SCHEMA_INDEXES_AND_TRIGGERS,
  AI_RUNTIME_V2_TABLES, AI_RUNTIME_V2_ADDITIONS, AI_RUNTIME_V2_INDEXES,
} from "./ai-schema";
import { ARS_SCHEMA_TABLES, ARS_SCHEMA_INDEXES, ARS_ADDITIONS } from "./ars-schema";

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS applicants (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  ref_number     TEXT NOT NULL UNIQUE,
  email_address  TEXT NOT NULL,
  thread_id      TEXT NOT NULL,
  full_name      TEXT,
  phone          TEXT,
  case_type_code TEXT,
  intake         TEXT,
  priority       TEXT NOT NULL DEFAULT 'normal',
  assigned_to    INTEGER REFERENCES staff_users(id),
  lifecycle      TEXT NOT NULL DEFAULT 'application_received',
  triage         TEXT,
  sla_due_at     TEXT,
  sla_handled_at TEXT,
  escalated      INTEGER NOT NULL DEFAULT 0,
  requirements_snapshot TEXT,
  requirements_structured TEXT,
  followup_rung  INTEGER NOT NULL DEFAULT 0,
  followup_next_at TEXT,
  followup_base_at TEXT,
  demo           INTEGER NOT NULL DEFAULT 0,
  organization_id INTEGER,
  case_type_id    INTEGER,
  category       TEXT,
  outcome        TEXT NOT NULL DEFAULT 'undecided',
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at     TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (organization_id, email_address, thread_id)
);
CREATE INDEX IF NOT EXISTS idx_applicants_ref ON applicants(ref_number);
CREATE INDEX IF NOT EXISTS idx_applicants_lifecycle ON applicants(lifecycle);

CREATE TABLE IF NOT EXISTS programmes (
  code TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  school TEXT NOT NULL DEFAULT '',
  entry_requirements TEXT NOT NULL DEFAULT '',
  owner_id INTEGER REFERENCES staff_users(id),
  level TEXT NOT NULL DEFAULT 'general'
);


CREATE TABLE IF NOT EXISTS intakes (
  organization_id INTEGER NOT NULL DEFAULT 1,
  name     TEXT NOT NULL,
  deadline TEXT,
  PRIMARY KEY (organization_id, name)
);

-- Phase D3 (Q7 step 2): inbound address -> case type. An address is unique
-- across the whole installation, never just within a tenant: the same mailbox
-- address must not be claimable by two organizations.
CREATE TABLE IF NOT EXISTS case_type_aliases (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  case_type_id    INTEGER NOT NULL REFERENCES case_types(id),
  address         TEXT NOT NULL UNIQUE,
  active          INTEGER NOT NULL DEFAULT 1,
  created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_case_type_aliases_org ON case_type_aliases(organization_id, active);

CREATE TABLE IF NOT EXISTS applicant_threads (
  applicant_id INTEGER NOT NULL REFERENCES applicants(id),
  thread_id    TEXT NOT NULL,
  linked_at    TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (applicant_id, thread_id)
);

CREATE TABLE IF NOT EXISTS tasks (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  applicant_id INTEGER NOT NULL REFERENCES applicants(id),
  title        TEXT NOT NULL,
  done         INTEGER NOT NULL DEFAULT 0,
  staff_id     INTEGER REFERENCES staff_users(id),
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  done_at      TEXT
);
CREATE INDEX IF NOT EXISTS idx_tasks_applicant ON tasks(applicant_id);

-- The per-category send allowlist is CUSTOMER-owned: one organization releasing
-- a category must never release it for another tenant.
CREATE TABLE IF NOT EXISTS automation_config (
  organization_id INTEGER NOT NULL DEFAULT 1,
  category TEXT NOT NULL,
  mode     TEXT NOT NULL DEFAULT 'auto',
  PRIMARY KEY (organization_id, category)
);

CREATE TABLE IF NOT EXISTS documents (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  applicant_id      INTEGER NOT NULL REFERENCES applicants(id),
  document_type     TEXT NOT NULL,
  source_email_id   TEXT NOT NULL,
  extraction_method TEXT NOT NULL,
  extracted_text    TEXT NOT NULL DEFAULT '',
  extracted_fields  TEXT NOT NULL DEFAULT '{}',
  confidence        TEXT NOT NULL,
  superseded_by     INTEGER REFERENCES documents(id),
  received_at       TEXT NOT NULL,
  sha256            TEXT,
  is_duplicate      INTEGER NOT NULL DEFAULT 0,
  duplicate_of      INTEGER REFERENCES documents(id),
  confidence_score  INTEGER NOT NULL DEFAULT 0,
  extraction_note   TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_documents_applicant ON documents(applicant_id, document_type);
CREATE INDEX IF NOT EXISTS idx_documents_hash ON documents(sha256);

-- Dead letters belong to the connection that fetched the message: two tenants
-- may legitimately receive the same mailbox message id (a shared message), and
-- one tenant parking it must never hide it from the other.
CREATE TABLE IF NOT EXISTS dead_letters (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER REFERENCES organizations(id) ON DELETE SET NULL,
  demo            INTEGER NOT NULL DEFAULT 0,
  message_id      TEXT NOT NULL,
  subject         TEXT NOT NULL DEFAULT '',
  from_addr       TEXT NOT NULL DEFAULT '',
  error           TEXT NOT NULL DEFAULT '',
  attempts        INTEGER NOT NULL DEFAULT 1,
  dead            INTEGER NOT NULL DEFAULT 0,
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at      TEXT NOT NULL DEFAULT (datetime('now')),
  resolved_at     TEXT,
  hold            INTEGER NOT NULL DEFAULT 0,
  UNIQUE (organization_id, message_id)
);
CREATE INDEX IF NOT EXISTS idx_dead_letters_workspace ON dead_letters(organization_id, demo, dead, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_dead_letters_message ON dead_letters(message_id);

CREATE TABLE IF NOT EXISTS gemini_cache (
  sha256      TEXT PRIMARY KEY,
  result_json TEXT NOT NULL,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS flags (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  applicant_id INTEGER NOT NULL REFERENCES applicants(id),
  type         TEXT NOT NULL,
  detail       TEXT NOT NULL DEFAULT '',
  active       INTEGER NOT NULL DEFAULT 1,
  created_at   TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_flags_applicant ON flags(applicant_id);

CREATE TABLE IF NOT EXISTS emails (
  organization_id INTEGER NOT NULL DEFAULT 1,
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  applicant_id INTEGER REFERENCES applicants(id),
  message_id   TEXT NOT NULL,
  thread_id    TEXT,
  direction    TEXT NOT NULL,
  from_addr    TEXT NOT NULL,
  to_addr      TEXT NOT NULL DEFAULT '',
  subject      TEXT NOT NULL DEFAULT '',
  body         TEXT NOT NULL DEFAULT '',
  category     TEXT,
  auto         INTEGER NOT NULL DEFAULT 0,
  channel      TEXT NOT NULL DEFAULT 'email',
  at           TEXT NOT NULL DEFAULT (datetime('now')),
  attachments  TEXT NOT NULL DEFAULT '',
  read         INTEGER NOT NULL DEFAULT 0,
  labels       TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX IF NOT EXISTS idx_emails_applicant ON emails(applicant_id, at);

CREATE TABLE IF NOT EXISTS status_history (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  applicant_id INTEGER NOT NULL REFERENCES applicants(id),
  from_status  TEXT,
  to_status    TEXT NOT NULL,
  actor        TEXT NOT NULL,
  reason       TEXT NOT NULL DEFAULT '',
  at           TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_status_history_applicant ON status_history(applicant_id);

CREATE TABLE IF NOT EXISTS audit_log (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  applicant_id INTEGER REFERENCES applicants(id),
  at           TEXT NOT NULL DEFAULT (datetime('now')),
  actor        TEXT NOT NULL DEFAULT 'system',
  event        TEXT NOT NULL,
  detail       TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_audit_applicant ON audit_log(applicant_id, at);

CREATE TABLE IF NOT EXISTS notes (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  applicant_id INTEGER NOT NULL REFERENCES applicants(id),
  staff_id     INTEGER REFERENCES staff_users(id),
  body         TEXT NOT NULL,
  at           TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_notes_applicant ON notes(applicant_id);

CREATE TABLE IF NOT EXISTS staff_users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  username      TEXT NOT NULL UNIQUE,
  display_name  TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'user',
  case_type_scope_mode TEXT NOT NULL DEFAULT 'unscoped',
  active        INTEGER NOT NULL DEFAULT 1,
  demo          INTEGER NOT NULL DEFAULT 0,
  organization_id INTEGER,
  -- Explicit platform-operator grant (in addition to the computed rule that
  -- makes an administrator of the platform-owner tenant an operator).
  is_platform_admin INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS sessions (
  token      TEXT PRIMARY KEY,
  staff_id   INTEGER NOT NULL REFERENCES staff_users(id),
  csrf       TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS password_reset_codes (
  code        TEXT PRIMARY KEY,
  staff_id    INTEGER NOT NULL REFERENCES staff_users(id),
  issued_by   TEXT NOT NULL,
  expires_at  TEXT NOT NULL,
  used_at     TEXT,
  revoked_at  TEXT
);

CREATE TABLE IF NOT EXISTS notifications (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER REFERENCES organizations(id) ON DELETE CASCADE,
  demo            INTEGER NOT NULL DEFAULT 0,
  staff_id        INTEGER REFERENCES staff_users(id),
  applicant_id    INTEGER REFERENCES applicants(id),
  kind            TEXT NOT NULL,
  message         TEXT NOT NULL,
  read            INTEGER NOT NULL DEFAULT 0,
  at              TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_notifications_workspace ON notifications(organization_id, demo, id);

CREATE TABLE IF NOT EXISTS templates (
  key        TEXT PRIMARY KEY,
  organization_id INTEGER,
  name       TEXT NOT NULL,
  subject    TEXT NOT NULL,
  body       TEXT NOT NULL,
  default_snapshot TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Installation-wide settings ONLY. Anything a customer owns lives in
-- organization_settings below; nothing customer-specific is stored here and no
-- read of this table may stand in for an organization's value (that is how
-- organization 1's Gmail credentials silently served every tenant).
CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Customer-owned configuration: one row per organization and key. A missing row
-- means "this organization has not set it", never "use another tenant's value".
CREATE TABLE IF NOT EXISTS organization_settings (
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  key   TEXT NOT NULL,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (organization_id, key)
);

CREATE TABLE IF NOT EXISTS oauth_transactions (
  state_hash TEXT PRIMARY KEY,
  browser_hash TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('google_login','google_link','gmail_connect','google_signup')),
  staff_id INTEGER REFERENCES staff_users(id) ON DELETE CASCADE,
  -- The tenant the flow was STARTED for, and the server-side session that
  -- started it. A callback is accepted only for the same organization and the
  -- same sign-in session — a state string alone is not a claim on a mailbox.
  organization_id INTEGER REFERENCES organizations(id) ON DELETE CASCADE,
  session_hash TEXT,
  -- Set only when the exact desktop shell handed the start URL to the system
  -- browser. Ordinary web OAuth callbacks keep their existing destinations.
  desktop_return INTEGER NOT NULL DEFAULT 0,
  -- Public S256 challenge for a desktop-marked transaction. The verifier is
  -- never stored or sent to the browser; legacy/web rows keep this NULL.
  desktop_challenge TEXT,
  -- Canonical backend origin bound at the marked start and checked again at
  -- callback/exchange. Ordinary web OAuth rows keep this NULL.
  desktop_origin TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_oauth_transactions_expiry ON oauth_transactions(expires_at);

-- Browser -> desktop Google returns. Only SHA-256(code) is persisted; the
-- raw code exists solely in the short-lived deep link and exchange request.
-- The session foreign key reuses the existing server-side session store and
-- proves which browser session authenticated the staff member. The session id
-- is never put in a deep link; neither it nor the raw code enters an audit log.
CREATE TABLE IF NOT EXISTS desktop_handoff_codes (
  code_hash     TEXT PRIMARY KEY,
  staff_id      INTEGER NOT NULL REFERENCES staff_users(id) ON DELETE CASCADE,
  session_token TEXT NOT NULL REFERENCES sessions(token) ON DELETE CASCADE,
  purpose       TEXT NOT NULL CHECK (purpose IN ('signin','mailbox')),
  -- Mailbox returns also retain the tenant authorized in the system browser.
  organization_id INTEGER REFERENCES organizations(id) ON DELETE CASCADE,
  -- Hash of the desktop-generated OAuth state and its public S256 challenge.
  -- Both are required at exchange; upgraded legacy rows with NULL cannot pass.
  state_hash    TEXT NOT NULL,
  desktop_challenge TEXT NOT NULL,
  origin        TEXT NOT NULL,
  expires_at    TEXT NOT NULL,
  consumed_at   TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_desktop_handoff_codes_expiry ON desktop_handoff_codes(expires_at);

-- A mailbox start references the expected DESKTOP staff/tenant without
-- authenticating the system browser. The raw ticket is single-use and hashed
-- at rest. Browser login and this binding must match before Gmail authorization;
-- no browser session is created by ticket issue or redemption.
CREATE TABLE IF NOT EXISTS desktop_flow_tickets (
  ticket_hash   TEXT PRIMARY KEY,
  staff_id      INTEGER NOT NULL REFERENCES staff_users(id) ON DELETE CASCADE,
  session_token TEXT NOT NULL REFERENCES sessions(token) ON DELETE CASCADE,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  purpose       TEXT NOT NULL CHECK (purpose IN ('mailbox')),
  state_hash    TEXT NOT NULL,
  desktop_challenge TEXT NOT NULL,
  origin        TEXT NOT NULL,
  expires_at    TEXT NOT NULL,
  consumed_at   TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_desktop_flow_tickets_expiry ON desktop_flow_tickets(expires_at);

-- One mailbox connection per organization. The lifecycle of a connection
-- (credentials, OAuth grant, last sync, last error, pause) is the tenant's own;
-- disconnecting one organization can never touch another's row.
CREATE TABLE IF NOT EXISTS organization_mail_connections (
  organization_id INTEGER PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  address      TEXT NOT NULL DEFAULT '',
  client_id    TEXT NOT NULL DEFAULT '',
  public_base_url TEXT NOT NULL DEFAULT '',
  refresh_token   TEXT NOT NULL DEFAULT '',
  client_secret   TEXT NOT NULL DEFAULT '',
  -- '' = connected, '1' = paused by the organization's own administrator.
  disabled     TEXT NOT NULL DEFAULT '',
  -- Bumped on every credential change; a poll that completes under an old
  -- generation is stale news and is not written back as the connection's state.
  generation   INTEGER NOT NULL DEFAULT 0,
  -- Short human-readable state for an administrator who reconnects later.
  -- last_sync_at remains the compatibility field for last successful sync.
  last_sync_at TEXT,
  last_sync_attempt_at TEXT,
  last_sync_success_at TEXT,
  last_sync_error TEXT NOT NULL DEFAULT '',
  last_sync_error_at TEXT,
  -- Backfill bookkeeping: deep windows already pulled, so "Pull older mail"
  -- is idempotent per connection.
  backfill_through_days INTEGER NOT NULL DEFAULT 0,
  connected_at TEXT,
  updated_at   TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS ref_counters (
  year     INTEGER PRIMARY KEY,
  last_seq INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS decision_logs (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  applicant_id        INTEGER NOT NULL REFERENCES applicants(id),
  triggering_email_id TEXT NOT NULL,
  computed_status     TEXT NOT NULL,
  reasoning           TEXT NOT NULL,
  auto_sent           INTEGER NOT NULL DEFAULT 0,
  timestamp           TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_decision_logs_applicant ON decision_logs(applicant_id);

CREATE TABLE IF NOT EXISTS processed_emails (
  organization_id INTEGER NOT NULL DEFAULT 1,
  email_id     TEXT NOT NULL,
  thread_id    TEXT NOT NULL,
  processed_at TEXT NOT NULL DEFAULT (datetime('now')),
  -- A claim is in flight while claimed_at is set and completed_at is NULL.
  -- The lease lets a later poll reclaim a claim abandoned by a hard crash.
  claimed_at TEXT,
  completed_at TEXT,
  PRIMARY KEY (organization_id, email_id)
);

CREATE TABLE IF NOT EXISTS outbox (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  applicant_id INTEGER NOT NULL REFERENCES applicants(id),
  to_address   TEXT NOT NULL,
  subject      TEXT NOT NULL,
  body         TEXT NOT NULL,
  mode         TEXT NOT NULL,
  template_key TEXT NOT NULL DEFAULT '',
  needs_approval INTEGER NOT NULL DEFAULT 0,
  claimed_at   TEXT,
  created_at   TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_outbox_applicant ON outbox(applicant_id, mode);

-- Delivery-intent ledger: one row per logical outbound attempt. Written
-- BEFORE the provider call so an ambiguous outcome (timeout / provider 5xx)
-- leaves durable evidence and is held for a human instead of blindly
-- resent. The row outlives the outbox draft (deleted on success), so
-- outbox_id deliberately carries no foreign key.
CREATE TABLE IF NOT EXISTS delivery_attempts (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id     INTEGER NOT NULL DEFAULT 1,
  applicant_id        INTEGER NOT NULL REFERENCES applicants(id),
  outbox_id           INTEGER,
  idempotency_key     TEXT NOT NULL UNIQUE,
  state               TEXT NOT NULL CHECK (state IN ('intent_recorded','provider_accepted','provider_rejected','held_ambiguous')),
  to_address          TEXT NOT NULL DEFAULT '',
  subject             TEXT NOT NULL DEFAULT '',
  provider_message_id TEXT,
  provider_thread_id  TEXT,
  error_code          TEXT,
  ambiguous           INTEGER NOT NULL DEFAULT 0,
  actor_kind          TEXT NOT NULL DEFAULT 'system',
  actor_ref           TEXT NOT NULL DEFAULT '',
  created_at          TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at          TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_delivery_attempts_applicant ON delivery_attempts(applicant_id, id);
CREATE INDEX IF NOT EXISTS idx_delivery_attempts_org_state ON delivery_attempts(organization_id, state);
CREATE INDEX IF NOT EXISTS idx_delivery_attempts_outbox ON delivery_attempts(outbox_id);



CREATE TABLE IF NOT EXISTS course_doc_requirements (
  programme      TEXT NOT NULL,
  document_type  TEXT NOT NULL,
  PRIMARY KEY (programme, document_type)
);



CREATE TABLE IF NOT EXISTS evaluations (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  applicant_id INTEGER NOT NULL REFERENCES applicants(id),
  set_id       INTEGER,
  case_type_code TEXT,
  system       TEXT,
  set_version  INTEGER,
  result       TEXT NOT NULL,
  routing      TEXT NOT NULL,
  reason       TEXT NOT NULL DEFAULT '',
  reason_code  TEXT NOT NULL DEFAULT '',
  detail       TEXT NOT NULL DEFAULT '{}',
  rule_snapshot TEXT NOT NULL DEFAULT '[]',
  evaluated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_evaluations_applicant ON evaluations(applicant_id);

CREATE TABLE IF NOT EXISTS organizations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  -- Public ingest budget for this tenant (Phase 18). Nullable on purpose: no
  -- value means "follow the installation default", so an upgraded database
  -- behaves exactly as it did before the column existed.
  webhook_rate_limit_per_minute TEXT,
  logo TEXT,
  ref_prefix TEXT NOT NULL DEFAULT 'ORG',
  theme TEXT NOT NULL DEFAULT '{"primary":"#334155","accent":"#0f766e"}',
  -- Suspension: non-NULL means the institution and everything it owns is
  -- blocked. Data is retained; only access and mail are stopped.
  suspended_at TEXT,
  suspended_reason TEXT,
  -- D2 reconnection floor: the instant of the disconnect whose processed-mail
  -- ledger purge actually deleted rows. Normal sync never processes mail
  -- received before it; an operator-explicit backfill ignores it. Org-scoped
  -- on purpose: it survives reconnect and is never lowered.
  reconnect_floor_at TEXT,
  -- Operator-granted discount on the current USD plan price, as a whole
  -- percent (1-90). NULL means no discount. The agreed charge itself is
  -- snapshotted onto billing_subscriptions at consent time.
  plan_discount_percent INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS case_types (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'general',
  config TEXT NOT NULL DEFAULT '{}',
  active INTEGER NOT NULL DEFAULT 1,
  terminology TEXT NOT NULL DEFAULT '{}',
  stages TEXT NOT NULL DEFAULT '[]',
  queues TEXT NOT NULL DEFAULT '[]',
  config_version INTEGER NOT NULL DEFAULT 1,
  default_reply_action TEXT NOT NULL DEFAULT 'draft',
  -- Profile evidence-gate preference; it cannot waive the mandatory Green,
  -- fully-qualified requirement for automated mail. Matches ADDITIONS and
  -- createCaseType (on by default).
  evidence_gate INTEGER NOT NULL DEFAULT 1,
  UNIQUE (organization_id, code)
);
CREATE TABLE IF NOT EXISTS organization_categories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  label TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  UNIQUE (organization_id, key)
);
CREATE TABLE IF NOT EXISTS organization_document_axes (
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  axis_key TEXT NOT NULL,
  label TEXT NOT NULL,
  values_json TEXT NOT NULL DEFAULT '[]',
  PRIMARY KEY (organization_id, axis_key)
);
CREATE TABLE IF NOT EXISTS document_definitions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  case_type_id INTEGER NOT NULL REFERENCES case_types(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  label TEXT NOT NULL,
  required INTEGER NOT NULL DEFAULT 1,
  blocking INTEGER NOT NULL DEFAULT 1,
  position INTEGER NOT NULL DEFAULT 0,
  UNIQUE (case_type_id, key)
);
CREATE TABLE IF NOT EXISTS organization_templates (
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  name TEXT NOT NULL,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  include_banner INTEGER NOT NULL DEFAULT 1,
  attach_pack TEXT NOT NULL DEFAULT 'none',
  case_type_id INTEGER NOT NULL DEFAULT 0,
  default_snapshot TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (organization_id, key)
);
CREATE TABLE IF NOT EXISTS organization_pack_slots (
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  filename TEXT,
  mime TEXT,
  content BLOB,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (organization_id, key)
);
CREATE TABLE IF NOT EXISTS staff_case_type_scopes (
  staff_id INTEGER NOT NULL REFERENCES staff_users(id) ON DELETE CASCADE,
  case_type_code TEXT NOT NULL,
  PRIMARY KEY (staff_id, case_type_code)
);
CREATE TABLE IF NOT EXISTS secrets (
  organization_id INTEGER NOT NULL DEFAULT 1,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (organization_id, key)
);
-- ── Intake holds (attribution the product refuses to guess) ─────────────────
-- Mail whose organization cannot be established unambiguously is held here.
-- It is NOT filed into any tenant and NOT disclosed to customers; only a
-- platform operator sees it and decides where it belongs.
CREATE TABLE IF NOT EXISTS intake_holds (
  id                        INTEGER PRIMARY KEY AUTOINCREMENT,
  provider                  TEXT NOT NULL DEFAULT 'gmail',
  message_id                TEXT NOT NULL,
  connection_organization_id INTEGER,
  delivered_to              TEXT NOT NULL DEFAULT '',
  envelope_from             TEXT NOT NULL DEFAULT '',
  subject                   TEXT NOT NULL DEFAULT '',
  reason                    TEXT NOT NULL,
  detail                    TEXT NOT NULL DEFAULT '',
  held_at                   TEXT NOT NULL DEFAULT (datetime('now')),
  released_at               TEXT,
  released_by               TEXT,
  released_organization_id  INTEGER,
  completed_at              TEXT,
  discarded_at              TEXT,
  UNIQUE (provider, message_id)
);
CREATE INDEX IF NOT EXISTS idx_intake_holds_open ON intake_holds(discarded_at, completed_at, id);

CREATE TABLE IF NOT EXISTS workflow_rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  case_type_id INTEGER REFERENCES case_types(id) ON DELETE CASCADE,
  kind TEXT NOT NULL DEFAULT 'intake',
  name TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1,
  conditions TEXT NOT NULL DEFAULT '[]',
  action TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_workflow_rules_scope ON workflow_rules(organization_id, case_type_id, kind, position);

CREATE TABLE IF NOT EXISTS attachment_sets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  position INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (organization_id, name)
);
CREATE TABLE IF NOT EXISTS attachment_set_files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  set_id INTEGER NOT NULL REFERENCES attachment_sets(id) ON DELETE CASCADE,
  filename TEXT NOT NULL,
  mime TEXT NOT NULL DEFAULT 'application/pdf',
  content BLOB NOT NULL,
  provenance TEXT NOT NULL DEFAULT 'uploaded',
  position INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_attachment_set_files ON attachment_set_files(set_id, position);

-- Durable originals for inbound files. Extracted text alone is not a substitute
-- for the file a sender supplied. One record per organization/message/slot also
-- makes retries idempotent and lets quota checks account for original bytes.
CREATE TABLE IF NOT EXISTS inbound_attachments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  applicant_id INTEGER REFERENCES applicants(id) ON DELETE SET NULL,
  message_id TEXT NOT NULL,
  attachment_index INTEGER NOT NULL,
  filename TEXT NOT NULL,
  mime TEXT NOT NULL,
  byte_size INTEGER NOT NULL CHECK (byte_size >= 0),
  sha256 TEXT NOT NULL,
  content BLOB NOT NULL,
  received_at TEXT NOT NULL,
  UNIQUE (organization_id, message_id, attachment_index)
);
CREATE INDEX IF NOT EXISTS idx_inbound_attachments_case ON inbound_attachments(organization_id, applicant_id, id);

-- Connector identity/usage is tenant-scoped even while the live Gmail adapter
-- is being migrated from its installation-wide settings to the Agent 1 API.
CREATE TABLE IF NOT EXISTS organization_mailbox_connections (
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  mailbox_address TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  connected_at TEXT NOT NULL DEFAULT (datetime('now')),
  disconnected_at TEXT,
  PRIMARY KEY (organization_id, mailbox_address)
);

-- Durable, non-secret ownership fingerprints prevent cross-tenant adoption
-- even after a local disconnect clears the live refresh token.
CREATE TABLE IF NOT EXISTS organization_mail_connection_claims (
  claim_type TEXT NOT NULL CHECK (claim_type IN ('address','refresh_token')),
  claim_hash TEXT NOT NULL,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (claim_type, claim_hash)
);

CREATE TABLE IF NOT EXISTS onboarding_progress (
  organization_id INTEGER PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  templates_reviewed_at TEXT,
  templates_reviewed_hash TEXT,
  web_form_enabled INTEGER NOT NULL DEFAULT 0,
  sample_case_id INTEGER REFERENCES applicants(id) ON DELETE SET NULL,
  sample_expected_queue TEXT,
  sample_verified_queue TEXT,
  ready_at TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- One row per actual provider request. This measures volume by tenant and
-- purpose; allowances are provisional and do not claim a cost/capacity figure.
CREATE TABLE IF NOT EXISTS ai_usage_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  purpose TEXT NOT NULL,
  model TEXT NOT NULL DEFAULT '',
  input_bytes INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_ai_usage_org_time ON ai_usage_events(organization_id, created_at);

CREATE TABLE IF NOT EXISTS staff_permissions (
  staff_id INTEGER NOT NULL REFERENCES staff_users(id) ON DELETE CASCADE,
  permission TEXT NOT NULL,
  granted_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (staff_id, permission)
);

-- Phase 18: the public webhook surface. The credential itself lives in the
-- secrets store (key webhook_ingest_key) and is deliberately NOT stored in
-- either table below — a delivery log that carried the key would leak it to
-- anyone who can read the log. webhook_claims is the idempotency ledger (one
-- row per organization + external_id); webhook_deliveries is the newest-first
-- record of what arrived and what became of it, for the tenant's own diagnosis.
CREATE TABLE IF NOT EXISTS webhook_claims (
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  external_id     TEXT NOT NULL,
  applicant_id    INTEGER REFERENCES applicants(id),
  ref_number      TEXT NOT NULL DEFAULT '',
  claimed_at      TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (organization_id, external_id)
);

CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  received_at     TEXT NOT NULL,
  outcome         TEXT NOT NULL,
  status_code     INTEGER NOT NULL,
  external_id     TEXT NOT NULL DEFAULT '',
  sender_email    TEXT NOT NULL DEFAULT '',
  case_type_code  TEXT NOT NULL DEFAULT '',
  ref_number      TEXT NOT NULL DEFAULT '',
  applicant_id    INTEGER REFERENCES applicants(id),
  detail          TEXT NOT NULL DEFAULT '',
  payload_bytes   INTEGER NOT NULL DEFAULT 0,
  metadata        TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_recent ON webhook_deliveries(organization_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_case ON webhook_deliveries(applicant_id);

-- Billing foundation: one current billing record per organization. Raw card
-- numbers/CVV are never stored; reusable provider auth codes are AES-GCM
-- ciphertext under an externally managed key, plus safe card display metadata.
CREATE TABLE IF NOT EXISTS billing_subscriptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL UNIQUE REFERENCES organizations(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'card_required' CHECK (status IN ('card_required','trialing','payment_pending','active','payment_failed','cancel_at_period_end','canceled','expired')),
  provider TEXT,
  provider_customer_ref TEXT,
  provider_subscription_ref TEXT,
  billing_email TEXT,
  card_brand TEXT,
  card_last4 TEXT,
  card_verified_at TEXT,
  provider_authorization_ciphertext TEXT,
  card_auth_reusable INTEGER NOT NULL DEFAULT 0 CHECK (card_auth_reusable IN (0,1)),
  trial_started_at TEXT,
  trial_ends_at TEXT,
  current_period_start TEXT,
  current_period_end TEXT,
  current_period_verified INTEGER NOT NULL DEFAULT 0 CHECK (current_period_verified IN (0,1)),
  cancel_at_period_end INTEGER NOT NULL DEFAULT 0 CHECK (cancel_at_period_end IN (0,1)),
  cancelled_at TEXT,
  consent_version TEXT,
  consented_at TEXT,
  last_payment_status TEXT CHECK (last_payment_status IS NULL OR last_payment_status IN ('pending','paid','failed','refunded','reversed')),
  last_payment_reference TEXT,
  last_failure_code TEXT,
  entitlement_revoked_at TEXT,
  -- Agreed monthly charge snapshot (minor + currency) from consent time:
  -- an operator discount is baked in here so renewals charge exactly what
  -- was consented. NULL = derive from consent_version (legacy rows).
  monthly_amount_minor INTEGER,
  monthly_currency TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_billing_subscriptions_status_due ON billing_subscriptions(status, trial_ends_at, current_period_end);
CREATE UNIQUE INDEX IF NOT EXISTS idx_billing_provider_subscription ON billing_subscriptions(provider, provider_subscription_ref) WHERE provider_subscription_ref IS NOT NULL;

CREATE TABLE IF NOT EXISTS billing_payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  provider_reference TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  charge_customer_ref TEXT,
  charge_email TEXT,
  charge_authorization_ciphertext TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('card_setup','trial_conversion','monthly_renewal','manual_recovery')),
  amount_minor INTEGER NOT NULL CHECK (amount_minor >= 0),
  currency TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','paid','failed','refunded','reversed')),
  period_start TEXT,
  period_end TEXT,
  failure_code TEXT,
  refund_status TEXT CHECK (refund_status IS NULL OR refund_status IN ('required','pending','needs_attention','failed','processed')),
  paid_at TEXT,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  last_attempt_at TEXT,
  next_attempt_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (provider, provider_reference),
  UNIQUE (provider, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_billing_payments_org_recent ON billing_payments(organization_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_billing_payments_status ON billing_payments(status, created_at);

CREATE TABLE IF NOT EXISTS billing_checkout_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  provider_reference TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('card_setup','manual_recovery')),
  billing_email TEXT NOT NULL,
  consent_version TEXT NOT NULL,
  consented_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'initialized' CHECK (status IN ('initialized','paid','refund_required','refund_pending','refund_needs_attention','refund_failed','completed','failed','expired')),
  -- Agreed MONTHLY charge snapshot from consent time (minor + currency);
  -- the card-setup verification debit is derived from its currency, never
  -- from this amount. NULL = derive from consent_version (legacy rows).
  monthly_amount_minor INTEGER,
  monthly_currency TEXT,
  failure_code TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (provider, provider_reference)
);
CREATE INDEX IF NOT EXISTS idx_billing_checkout_org_recent ON billing_checkout_attempts(organization_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_billing_checkout_pending ON billing_checkout_attempts(status, expires_at);

CREATE TABLE IF NOT EXISTS billing_webhook_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider TEXT NOT NULL,
  provider_event_id TEXT NOT NULL,
  body_sha256 TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'received' CHECK (status IN ('received','processed','ignored','failed')),
  error_code TEXT,
  received_at TEXT NOT NULL DEFAULT (datetime('now')),
  processed_at TEXT,
  UNIQUE (provider, provider_event_id)
);
CREATE INDEX IF NOT EXISTS idx_billing_webhook_events_work ON billing_webhook_events(status, id);

CREATE TABLE IF NOT EXISTS billing_audit_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER REFERENCES organizations(id) ON DELETE SET NULL,
  actor TEXT NOT NULL,
  event TEXT NOT NULL,
  from_state TEXT,
  to_state TEXT,
  provider_reference TEXT,
  correlation_id TEXT,
  detail TEXT NOT NULL DEFAULT '',
  at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_billing_audit_org_recent ON billing_audit_events(organization_id, id DESC);`;

const ADDITIONS: Array<[string, string, string]> = [["billing_payments", "refund_status", "TEXT CHECK (refund_status IS NULL OR refund_status IN ('required','pending','needs_attention','failed','processed'))"], ["billing_payments", "charge_customer_ref", "TEXT"], ["billing_payments", "charge_email", "TEXT"], ["billing_payments", "charge_authorization_ciphertext", "TEXT"], ["billing_subscriptions", "card_verified_at", "TEXT"], ["billing_subscriptions", "provider_authorization_ciphertext", "TEXT"], ["billing_subscriptions", "card_auth_reusable", "INTEGER NOT NULL DEFAULT 0"], ["billing_payments", "attempt_count", "INTEGER NOT NULL DEFAULT 0"], ["billing_payments", "last_attempt_at", "TEXT"], ["billing_payments", "next_attempt_at", "TEXT"], ["applicants", "requirements_snapshot", "TEXT"], ["applicants", "nationality", "TEXT"], ["applicants", "followup_rung", "INTEGER NOT NULL DEFAULT 0"], ["applicants", "followup_next_at", "TEXT"], ["applicants", "followup_base_at", "TEXT"], ["applicants", "followup_action", "TEXT NOT NULL DEFAULT 'hold'"], ["emails", "channel", "TEXT NOT NULL DEFAULT 'email'"], ["emails", "attachments", "TEXT NOT NULL DEFAULT ''"], ["outbox", "template_key", "TEXT NOT NULL DEFAULT ''"], ["outbox", "needs_approval", "INTEGER NOT NULL DEFAULT 0"], ["outbox", "claimed_at", "TEXT"], ["programmes", "owner_id", "INTEGER REFERENCES staff_users(id)"], ["programmes", "school", "TEXT NOT NULL DEFAULT ''"], ["programmes", "entry_requirements", "TEXT NOT NULL DEFAULT ''"], ["templates", "include_banner", "INTEGER NOT NULL DEFAULT 1"], ["templates", "organization_id", "INTEGER"], ["staff_users", "demo", "INTEGER NOT NULL DEFAULT 0"], ["staff_users", "organization_id", "INTEGER"], ["staff_users", "active_organization_id", "INTEGER"], ["organizations", "ref_prefix", "TEXT NOT NULL DEFAULT 'ORG'"], ["organizations", "from_name", "TEXT"], ["organizations", "reply_to", "TEXT"], ["organizations", "locale", "TEXT"], ["organizations", "timezone", "TEXT"], ["organizations", "inbound_address", "TEXT"], ["organizations", "webhook_rate_limit_per_minute", "TEXT"], ["case_types", "terminology", "TEXT NOT NULL DEFAULT '{}'"], ["case_types", "stages", "TEXT NOT NULL DEFAULT '[]'"], ["case_types", "queues", "TEXT NOT NULL DEFAULT '[]'"], ["case_types", "config_version", "INTEGER NOT NULL DEFAULT 1"], ["case_types", "default_reply_action", "TEXT NOT NULL DEFAULT 'draft'"], ["applicants", "case_config_frozen", "TEXT"], ["applicants", "config_version_frozen", "INTEGER"], ["applicants", "config_version_frozen_at", "TEXT"], ["applicants", "queue", "TEXT"], ["intakes", "deadline", "TEXT"], ["applicants", "requirements_structured", "TEXT"], ["programmes", "level", "TEXT NOT NULL DEFAULT 'general'"], ["applicants", "transfer", "INTEGER NOT NULL DEFAULT 0"], ["applicants", "demo", "INTEGER NOT NULL DEFAULT 0"], ["applicants", "organization_id", "INTEGER"], ["applicants", "case_type_id", "INTEGER"], ["applicants", "category", "TEXT"], ["applicants", "outcome", "TEXT NOT NULL DEFAULT 'undecided'"], ["documents", "confidence_score", "INTEGER NOT NULL DEFAULT 0"], ["documents", "extraction_note", "TEXT NOT NULL DEFAULT ''"], ["applicants", "req_result", "TEXT"], ["applicants", "routing", "TEXT"], ["applicants", "routing_reason", "TEXT"], ["applicants", "decision_by", "TEXT"], ["applicants", "decision_reason", "TEXT"], ["applicants", "decision_at", "TEXT"], ["templates", "attach_pack", "TEXT NOT NULL DEFAULT 'none'"], ["templates", "default_snapshot", "TEXT"], ["organization_templates", "case_type_id", "INTEGER NOT NULL DEFAULT 0"], ["organization_templates", "default_snapshot", "TEXT"], ["applicants", "outcome_route", "TEXT"], ["case_types", "evidence_gate", "INTEGER NOT NULL DEFAULT 1"], ["emails", "organization_id", "INTEGER NOT NULL DEFAULT 1"], ["processed_emails", "organization_id", "INTEGER NOT NULL DEFAULT 1"], ["processed_emails", "claimed_at", "TEXT"], ["processed_emails", "completed_at", "TEXT"], ["staff_users", "case_type_scope_mode", "TEXT NOT NULL DEFAULT 'unscoped'"], ["applicants", "case_type_code", "TEXT"], ["evaluations", "case_type_code", "TEXT"], ["intakes", "organization_id", "INTEGER NOT NULL DEFAULT 1"], ["organization_mail_connections", "last_sync_attempt_at", "TEXT"], ["organization_mail_connections", "last_sync_success_at", "TEXT"], ["organization_mail_connections", "lifecycle_state", "TEXT NOT NULL DEFAULT 'legacy'"], ["organization_mail_connections", "granted_scopes", "TEXT NOT NULL DEFAULT ''"], ["organization_mail_connections", "verified_at", "TEXT"], ["organization_mail_connections", "lifecycle_reason", "TEXT NOT NULL DEFAULT 'legacy_backfill'"],
  // Columns the running code reads on ordinary requests. A database created by
  // an older release may lack any of them: CREATE TABLE IF NOT EXISTS never
  // adds a column to a table that already exists, so each one is declared here
  // too — otherwise an upgrade opens fine and then fails on the first query
  // (this is how the missing outbox.claimed_at column shipped).
  ["staff_users", "active", "INTEGER NOT NULL DEFAULT 1"],
  ["case_types", "active", "INTEGER NOT NULL DEFAULT 1"],
  ["emails", "read", "INTEGER NOT NULL DEFAULT 0"],
  ["emails", "labels", "TEXT NOT NULL DEFAULT '[]'"],
  ["documents", "sha256", "TEXT"],
  ["documents", "is_duplicate", "INTEGER NOT NULL DEFAULT 0"],
  ["status_history", "reason", "TEXT NOT NULL DEFAULT ''"],
  ["applicants", "triage", "TEXT"],
  ["applicants", "phone", "TEXT"],
  // Organization-defined axes: a document slot can declare that it applies
  // only for certain values of an axis, and a case carries the values that
  // apply to it. Both are nullable — an unset axis or an unset selection means
  // "every slot applies", which is exactly the behaviour before axes existed.
  ["document_definitions", "axis", "TEXT"],
  ["document_definitions", "axis_values", "TEXT"],
  ["applicants", "axis_selections", "TEXT"],
  ["staff_users", "is_platform_admin", "INTEGER NOT NULL DEFAULT 0"],
  ["staff_users", "google_email", "TEXT"],
  ["staff_users", "google_sub", "TEXT"],
  ["onboarding_progress", "templates_reviewed_hash", "TEXT"],
  ["notifications", "organization_id", "INTEGER REFERENCES organizations(id) ON DELETE CASCADE"],
  ["notifications", "demo", "INTEGER NOT NULL DEFAULT 0"],
  ["dead_letters", "organization_id", "INTEGER REFERENCES organizations(id) ON DELETE SET NULL"],
  ["dead_letters", "demo", "INTEGER NOT NULL DEFAULT 0"],
  ["dead_letters", "resolved_at", "TEXT"],
  ["dead_letters", "hold", "INTEGER NOT NULL DEFAULT 0"],
  ["organization_mailbox_connections", "disconnected_at", "TEXT"],
  // D2 reconnection floor (per organization). NULL means "no purge has ever
  // deleted this organization's processed-mail ledger", which is exactly the
  // behaviour before the column existed.
  ["organizations", "reconnect_floor_at", "TEXT"],
  // Customer-owned configuration is per organization; the shared `secrets`
  // table becomes installation-scoped (organization 1) so a platform-wide
  // secret can never be shadowed by a customer row and vice versa.
  ["organization_settings", "updated_at", "TEXT NOT NULL DEFAULT ''"],
  ["oauth_transactions", "organization_id", "INTEGER REFERENCES organizations(id) ON DELETE CASCADE"],
  ["oauth_transactions", "session_hash", "TEXT"],
  ["oauth_transactions", "desktop_return", "INTEGER NOT NULL DEFAULT 0"],
  // Operator discount (organizations) + agreed monthly-charge snapshots
  // (subscriptions/attempts), added 2026-12-20: see the CREATE TABLE comments.
  ["organizations", "plan_discount_percent", "INTEGER"],
  ["billing_subscriptions", "monthly_amount_minor", "INTEGER"],
  ["billing_subscriptions", "monthly_currency", "TEXT"],
  ["billing_checkout_attempts", "monthly_amount_minor", "INTEGER"],
  ["billing_checkout_attempts", "monthly_currency", "TEXT"],
  ["oauth_transactions", "desktop_challenge", "TEXT"],
  ["oauth_transactions", "desktop_origin", "TEXT"],
  ["desktop_handoff_codes", "state_hash", "TEXT"],
  ["desktop_handoff_codes", "desktop_challenge", "TEXT"],
  ["desktop_handoff_codes", "organization_id", "INTEGER REFERENCES organizations(id) ON DELETE CASCADE"],
  ["desktop_handoff_codes", "origin", "TEXT"]];

/**
 * SCHEMA carries tables and indexes in one string, and an index may reference
 * a column that ADDITIONS only creates on an UPGRADED database. migrate()
 * therefore runs the tables first, adds whatever columns are missing, and only
 * then creates the indexes — otherwise an upgrade dies on the first index that
 * references a new column (a fresh database never noticed: its tables are
 * created complete).
 */
const SCHEMA_STATEMENTS = SCHEMA.split(/;\s*\n/).map((statement) => statement.trim()).filter(Boolean);
const isIndexStatement = (statement: string): boolean => /^CREATE (?:UNIQUE )?INDEX/i.test(statement);
export const SCHEMA_TABLES = SCHEMA_STATEMENTS.filter((statement) => !isIndexStatement(statement)).map((statement) => `${statement};`).join("\n");
export const SCHEMA_INDEXES = SCHEMA_STATEMENTS.filter(isIndexStatement).map((statement) => `${statement};`).join("\n");

function columns(db: Database.Database, table: string): Set<string> {
  return new Set((db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>).map((column) => column.name));
}
/**
 * A view stores no rows of its own, but SQLite re-parses every view in the
 * schema each time a table is dropped, renamed or rebuilt. `DROP TABLE`
 * itself succeeds, so the failure surfaces on the NEXT schema statement — for
 * example the `ALTER TABLE ... RENAME TO applicants` at the end of
 * rebuildConstraint — as `error in view cases: no such table: main.applicants`
 * on a database an older release left with the compatibility view and the
 * pre-tenant `UNIQUE (email_address, thread_id)` constraint.
 *
 * suspendViews() therefore lifts every view out of the schema before migrate()
 * starts touching tables, and resumeViews() puts them back afterwards. Views
 * carry no data, so the round trip cannot lose anything; a view whose backing
 * table this release retires on purpose (dropObsolete) is left dropped rather
 * than aborting an upgrade.
 */
function suspendViews(db: Database.Database): Array<{ name: string; sql: string }> {
  const views = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'view' AND sql IS NOT NULL ORDER BY rowid").all() as Array<{ name: string; sql: string }>;
  for (const view of views) db.exec(`DROP VIEW "${view.name.replace(/"/g, '""')}"`);
  return views;
}
function resumeViews(db: Database.Database, views: Array<{ name: string; sql: string }>): void {
  for (const view of views) {
    // migrate() may have installed its own definition for this name (the `cases`
    // compatibility view); never let an older copy overwrite it.
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(view.name)) continue;
    try {
      db.exec(view.sql);
    } catch {
      // The view read a table this release retired deliberately; a definition
      // that cannot resolve is of no use to anyone, so it stays dropped.
    }
  }
}
/**
 * The `cases` object is a read alias over `applicants`, recreated on every boot
 * so it always matches the current column list. A legacy database that still
 * keeps its own TABLE under that name is refused instead of being silently
 * shadowed: the rows in it would otherwise stay invisible to the application.
 */
function installCasesView(db: Database.Database): void {
  const existing = db.prepare("SELECT type FROM sqlite_master WHERE name = 'cases'").get() as { type: string } | undefined;
  if (existing && existing.type !== "view") {
    throw new Error("A legacy table named 'cases' is blocking the compatibility view; merge it into 'applicants' before upgrading");
  }
  if (existing) db.exec("DROP VIEW cases");
  db.exec("CREATE VIEW cases AS SELECT a.* FROM applicants a");
}
/** Rebuild only a known obsolete uniqueness constraint, preserving custom columns,
 * indexes, triggers, row IDs and the AUTOINCREMENT high-water mark. Foreign keys
 * are disabled by openDb before this transaction, then checked before commit. */
function rebuildConstraint(db: Database.Database, table: string, definition: string): void {
  const objects = db.prepare("SELECT sql FROM sqlite_master WHERE tbl_name = ? AND type IN ('index','trigger') AND sql IS NOT NULL").all(table) as Array<{ sql: string }>;
  const names = (db.prepare(`PRAGMA table_xinfo("${table}")`).all() as Array<{ name: string; hidden: number }>).filter((column) => !column.hidden).map((column) => `"${column.name.replace(/"/g, '""')}"`).join(",");
  const sequenceExists = db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'sqlite_sequence'").get();
  const sequence = sequenceExists ? db.prepare("SELECT seq FROM sqlite_sequence WHERE name = ?").get(table) as { seq: number } | undefined : undefined;
  const temporary = `${table}_tenant_migration`;
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(temporary)) throw new Error(`Reserved migration table already exists: ${temporary}`);
  const create = definition.replace(/^CREATE TABLE\s+(?:IF NOT EXISTS\s+)?(?:"[^"]+"|`[^`]+`|\[[^\]]+\]|\w+)/i, `CREATE TABLE "${temporary}"`);
  db.exec(create);
  db.exec(`INSERT INTO "${temporary}" (${names}) SELECT ${names} FROM "${table}"`);
  db.exec(`DROP TABLE "${table}"`);
  db.exec(`ALTER TABLE "${temporary}" RENAME TO "${table}"`);
  for (const object of objects) db.exec(object.sql);
  if (sequence) db.prepare("UPDATE sqlite_sequence SET seq = MAX(seq, ?) WHERE name = ?").run(sequence.seq, table);
}
/** Drop what the generic model replaced: the school catalogue and the
 * school × staff scope matrix. Visibility scope is now the case type, so an
 * officer who was school-scoped becomes NO-ACCESS (never wider than before)
 * until an administrator assigns case types. */
function dropObsolete(db: Database.Database): void {
  const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((table) => table.name));
  if (tables.has("staff_users") && columns(db, "staff_users").has("scope_mode")) {
    db.exec("UPDATE staff_users SET case_type_scope_mode = 'none' WHERE scope_mode IN ('none','scoped') AND case_type_scope_mode = 'unscoped'");
    db.exec("ALTER TABLE staff_users DROP COLUMN scope_mode");
  }
  for (const table of ["staff_scopes", "schools"]) if (tables.has(table)) db.exec(`DROP TABLE "${table}"`);
}

/** Cloud Vision readings were initially recorded with source_kind
 *  'gemini_vision' (the pre-existing provenance CHECK had no cloud value).
 *  Rebuild that one CHECK to also admit 'cloud_vision' so stored provenance
 *  names the provider that actually produced the reading. Existing rows are
 *  copied verbatim (append-only triggers are re-created by the rebuild);
 *  historical rows keep their recorded kind — they are auditable history, not
 *  rewritten. Idempotent: a no-op once the widened CHECK is in place. */
function provenanceCloudVisionKind(db: Database.Database): void {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'extraction_provenance'").get() as { sql: string } | undefined;
  const sql = row?.sql ?? "";
  if (!sql || /'cloud_vision'/.test(sql)) return;
  if (!/source_kind[^)]*'gemini_vision'/.test(sql)) return; // unexpected shape — leave untouched
  rebuildConstraint(db, "extraction_provenance", sql.replace("'image_ocr','gemini_vision'", "'image_ocr','gemini_vision','cloud_vision'"));
}

function tenantConstraints(db: Database.Database): void {
  const caseSql = (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'applicants'").get() as { sql: string }).sql;
  const obsolete = /UNIQUE\s*\(\s*"?email_address"?\s*,\s*"?thread_id"?\s*\)/i;
  if (obsolete.test(caseSql)) rebuildConstraint(db, "applicants", caseSql.replace(obsolete, "UNIQUE (organization_id, email_address, thread_id)"));
  // Submission windows used to be global (name PRIMARY KEY), so two tenants
  // naming the same window shared one deadline. Rebuild per tenant, preserving
  // the existing rows and their deadlines (they are attributed to the head
  // office, which is where every window lived before).
  const intakesRow = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'intakes'").get() as { sql: string } | undefined;
  const intakesSql = intakesRow?.sql;
  const globalIntakes = /"?name"?\s+TEXT\s+PRIMARY KEY/i;
  if (intakesSql && globalIntakes.test(intakesSql)) {
    // ADDITIONS has normally added organization_id by now; declaring it again
    // here would fail the rebuild with "duplicate column name".
    const withTenantColumn = /organization_id/i.test(intakesSql)
      ? intakesSql
      : intakesSql.replace(/\)\s*$/, ", organization_id INTEGER NOT NULL DEFAULT 1)");
    rebuildConstraint(
      db,
      "intakes",
      withTenantColumn.replace(globalIntakes, "name TEXT NOT NULL").replace(/\)\s*$/, ", PRIMARY KEY (organization_id, name))")
    );
  }
  // The per-category send allowlist used to be global (category PRIMARY KEY),
  // so one tenant's release sent mail for every tenant. Rebuild per tenant.
  const automationSql = (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'automation_config'").get() as { sql: string } | undefined)?.sql;
  if (automationSql && /"category"\s+TEXT\s+PRIMARY KEY/i.test(automationSql)) {
    const withTenant = /organization_id/i.test(automationSql)
      ? automationSql
      : automationSql.replace(/\)\s*$/, ", organization_id INTEGER NOT NULL DEFAULT 1)");
    rebuildConstraint(
      db,
      "automation_config",
      withTenant.replace(/"category"\s+TEXT\s+PRIMARY KEY/i, "category TEXT NOT NULL").replace(/\)\s*$/, ", PRIMARY KEY (organization_id, category))")
    );
  }
  const processedSql = (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'processed_emails'").get() as { sql: string }).sql;
  const singleKey = /("?email_id"?\s+TEXT)\s+PRIMARY KEY/i;
  if (singleKey.test(processedSql)) rebuildConstraint(db, "processed_emails", processedSql.replace(singleKey, "$1 NOT NULL").replace(/\)\s*$/, ", PRIMARY KEY (organization_id, email_id))"));
  // Dead letters used to be keyed by message id alone, so one tenant parking a
  // message hid it from every other tenant that received the same id. Rebuild
  // to a per-organization key, preserving existing rows (they belong to the
  // connection that parked them — the head office, where the only connection
  // used to live).
  const deadSql = (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'dead_letters'").get() as { sql: string } | undefined)?.sql;
  if (deadSql && /message_id\s+TEXT\s+NOT\s+NULL\s+UNIQUE/i.test(deadSql)) {
    rebuildConstraint(
      db,
      "dead_letters",
      deadSql
        .replace(/message_id\s+TEXT\s+NOT\s+NULL\s+UNIQUE/i, "message_id TEXT NOT NULL")
        .replace(/\)\s*$/, ", UNIQUE (organization_id, message_id))")
    );
  }
}

export const LEGACY_SETTINGS_ORGANIZATION_MIGRATION_MARKER = "organization_settings_v1";

/**
 * Which organization owns the data a pre-tenant database already contains.
 *
 * The old shared Gmail configuration, the legacy settings rows and the cases
 * fetched through that one connection all belong to the installation's FIRST
 * organization — the tenant every earlier release hard-coded. There is no
 * second candidate, and guessing one would be worse than saying so.
 */
function legacyOwningOrganization(db: Database.Database): number | null {
  const explicit = db.prepare("SELECT value FROM settings WHERE key = 'primary_organization_id'").get() as { value: string } | undefined;
  const named = Number(String(explicit?.value ?? "").trim());
  if (Number.isInteger(named) && named > 0 && db.prepare("SELECT 1 FROM organizations WHERE id = ?").get(named)) return named;
  const first = db.prepare("SELECT id FROM organizations ORDER BY id LIMIT 1").get() as { id: number } | undefined;
  return first?.id ?? null;
}

/** Settings a customer owns: they belong to an organization, never to the
 *  installation. A bare (installation-scoped) row for one of these is legacy
 *  state and is handed to the organization below. */
export const CUSTOMER_OWNED_SETTING_KEYS: readonly string[] = [
  "institution_name",
  "sla_target_hours",
  "escalation_hours",
  "unanswered_target_hours",
  "followup_ladder_days",
  "retention_days",
  "automation_mode",
  "intake_hotwords",
  "classifier_prompt",
  "gmail_public_base_url",
  "gmail_lookback_days",
  "gmail_last_sync_at",
  "gmail_last_error",
  "splash_tagline",
];

/**
 * Move the single shared Gmail configuration to the organization that owned it
 * (and its secrets, where the old code wrote them). Organization 1 is the only
 * tenant that ever existed before this change, so it is the only recipient.
 *
 * Explicitly NOT a copy loop: the same mailbox credentials must never appear
 * under a second organization, whatever the future multi-tenant shape.
 */
function migrateLegacyMailConnection(db: Database.Database, markerKey: string): void {
  if (db.prepare("SELECT 1 FROM settings WHERE key = ?").get(markerKey)) return;
  const hasLegacyRows = db.prepare("SELECT COUNT(*) AS n FROM settings WHERE key IN ('gmail_address','gmail_client_id') AND value <> ''").get() as { n: number };
  const hasLegacySecrets = db.prepare("SELECT COUNT(*) AS n FROM secrets WHERE organization_id = 1 AND key IN ('gmail_client_secret','gmail_refresh_token') AND value <> ''").get() as { n: number };
  if (hasLegacyRows.n === 0 && hasLegacySecrets.n === 0) {
    db.prepare("INSERT INTO settings (key, value) VALUES (?, '1')").run(markerKey);
    return;
  }
  const owner = legacyOwningOrganization(db);
  if (owner === null) return; // no tenant to own it — keep the rows, retry next boot
  const read = (key: string): string => (db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined)?.value ?? "";
  const secretAtHeadOffice = (key: string): string => (db.prepare("SELECT value FROM secrets WHERE organization_id = 1 AND key = ?").get(key) as { value: string } | undefined)?.value ?? "";
  // The credentials are written in the encrypted format when a key is
  // configured; a plaintext legacy row is still readable, and
  // `npm run secrets:encrypt` rewrites it.
  const seal = (value: string): string => (value && secretsEncryptionAvailable() ? encryptSecret(value) : value);
  const connection = {
    address: read("gmail_address"),
    client_id: read("gmail_client_id"),
    public_base_url: read("gmail_public_base_url"),
    refresh_token: seal(secretAtHeadOffice("gmail_refresh_token")),
    client_secret: seal(secretAtHeadOffice("gmail_client_secret")),
    disabled: read("gmail_disabled"),
    last_sync_at: read("gmail_last_sync_at") || null,
    last_sync_error: read("gmail_last_error"),
  };
  db.prepare(`INSERT INTO organization_mail_connections
      (organization_id, address, client_id, public_base_url, refresh_token, client_secret, disabled, last_sync_at, last_sync_error, connected_at)
      VALUES (?,?,?,?,?,?,?,?,?, datetime('now'))
      ON CONFLICT(organization_id) DO NOTHING`)
    .run(owner, connection.address, connection.client_id, connection.public_base_url,
      connection.refresh_token, connection.client_secret, connection.disabled,
      connection.last_sync_at, connection.last_sync_error);
  // The old shared rows are retired so nothing can read them as a fallback for
  // a DIFFERENT organization. The values now live in one organization's
  // connection and nowhere else.
  db.prepare("DELETE FROM settings WHERE key IN ('gmail_address','gmail_client_id','gmail_disabled','gmail_last_sync_at','gmail_last_error')").run();
  db.prepare("DELETE FROM secrets WHERE organization_id = 1 AND key IN ('gmail_client_secret','gmail_refresh_token')").run();
  db.prepare("INSERT INTO settings (key, value) VALUES (?, '1')").run(markerKey);
}

/**
 * Hand every customer-owned setting to the organization that owned the data.
 *
 * Existing values are preserved verbatim (cases, workflows and billing read
 * them), and the bare row is removed so no organization can inherit another
 * tenant's value by omission. The marker makes the step once-only: a value an
 * administrator later clears must not be resurrected on the next boot.
 */
function migrateLegacyOrganizationSettings(db: Database.Database): void {
  const marker = db.prepare("SELECT 1 FROM settings WHERE key = ?").get(LEGACY_SETTINGS_ORGANIZATION_MIGRATION_MARKER);
  if (marker) return;
  const legacyRows = db.prepare(
    `SELECT key, value FROM settings WHERE key IN (${CUSTOMER_OWNED_SETTING_KEYS.map(() => "?").join(",")})`
  ).all(...CUSTOMER_OWNED_SETTING_KEYS) as Array<{ key: string; value: string }>;
  if (legacyRows.length === 0) {
    db.prepare("INSERT INTO settings (key, value) VALUES (?, '1')").run(LEGACY_SETTINGS_ORGANIZATION_MIGRATION_MARKER);
    return;
  }
  const owner = legacyOwningOrganization(db);
  if (owner === null) return; // no tenant yet — keep the rows and retry after setup
  const insert = db.prepare(`INSERT INTO organization_settings (organization_id, key, value)
    VALUES (?, ?, ?) ON CONFLICT(organization_id, key) DO NOTHING`);
  for (const row of legacyRows) insert.run(owner, row.key, row.value);
  db.prepare(`DELETE FROM settings WHERE key IN (${CUSTOMER_OWNED_SETTING_KEYS.map(() => "?").join(",")})`).run(...CUSTOMER_OWNED_SETTING_KEYS);
  db.prepare("INSERT INTO settings (key, value) VALUES (?, '1')").run(LEGACY_SETTINGS_ORGANIZATION_MIGRATION_MARKER);
}

export const LEGACY_TEMPLATE_MIGRATION_MARKER = "organization_templates_v1";

/**
 * Copy legacy shared-template rows into the organization-owned store without
 * deleting or rewriting their source rows. Existing organization rows win, so
 * an administrator's newer edit is never replaced by an older fallback.
 *
 * The marker prevents a deliberately deleted/changed organization row from
 * being resurrected on every boot. If a legacy row refers to an organization
 * that does not exist yet, it remains readable through the fallback and the
 * marker is withheld so a later boot can finish the copy after that tenant is
 * restored.
 */
function migrateLegacyTemplates(db: Database.Database): void {
  if (db.prepare("SELECT 1 FROM settings WHERE key = ?").get(LEGACY_TEMPLATE_MIGRATION_MARKER)) return;

  db.exec(`
    INSERT OR IGNORE INTO organization_templates (
      organization_id, key, name, subject, body, include_banner,
      attach_pack, case_type_id, default_snapshot, updated_at
    )
    SELECT COALESCE(t.organization_id, 1), t.key, t.name, t.subject, t.body,
           t.include_banner, t.attach_pack, 0, t.default_snapshot, t.updated_at
      FROM templates t
      JOIN organizations o ON o.id = COALESCE(t.organization_id, 1)
  `);

  const unresolved = db.prepare(
    `SELECT COUNT(*) AS n
       FROM templates t
       LEFT JOIN organizations o ON o.id = COALESCE(t.organization_id, 1)
      WHERE o.id IS NULL`
  ).get() as { n: number };
  if (unresolved.n === 0) {
    db.prepare("INSERT INTO settings (key, value) VALUES (?, '1')").run(LEGACY_TEMPLATE_MIGRATION_MARKER);
  }
}

function migrate(db: Database.Database): void {
  const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((table) => table.name));
  // Legacy storage names are rewritten while views are still attached, so SQLite
  // updates any view text that mentions the renamed table or column.
  for (const [from, to] of Object.entries(legacyStorage.tables)) if (tables.has(from) && !tables.has(to)) db.exec(`ALTER TABLE "${from}" RENAME TO "${to}"`);
  for (const [table, mapping] of Object.entries(legacyStorage.columns)) {
    const existing = columns(db, table);
    for (const [from, to] of Object.entries(mapping)) if (existing.has(from) && !existing.has(to)) db.exec(`ALTER TABLE "${table}" RENAME COLUMN "${from}" TO "${to}"`);
  }
  // Everything from here on creates, rebuilds or replaces tables, so the views
  // go first (see suspendViews) — otherwise a database left with the old
  // `cases` view aborts the whole migration on the applicants rebuild. The base
  // schema is also bootstrapped before any constraint rebuild: a fresh database
  // has to own the `applicants` table before tenantConstraints() can rewrite its
  // uniqueness constraint and before the compatibility view is recreated.
  const suspendedViews = suspendViews(db);
  db.exec(SCHEMA_TABLES);
  // AI/billing additions are isolated from the account/UI schema. They are
  // created in the same forward-only transaction, after their tenant parents.
  db.exec(AI_SCHEMA_TABLES);
  db.exec(AI_RUNTIME_V2_TABLES);
  db.exec(ARS_SCHEMA_TABLES);
  for (const [table, name, definition] of AI_RUNTIME_V2_ADDITIONS) if (!columns(db, table).has(name)) db.exec(`ALTER TABLE "${table}" ADD COLUMN "${name}" ${definition}`);
  for (const [table, name, definition] of ARS_ADDITIONS) if (!columns(db, table).has(name)) db.exec(`ALTER TABLE "${table}" ADD COLUMN "${name}" ${definition}`);
  for (const [table, name, definition] of ADDITIONS) if (!columns(db, table).has(name)) db.exec(`ALTER TABLE "${table}" ADD COLUMN "${name}" ${definition}`);
  // SQLite requires constant defaults when adding a column to an existing
  // table. Fill legacy organization settings with a timestamp after adding the
  // column, while fresh tables use their normal datetime('now') default.
  db.exec("UPDATE organization_settings SET updated_at=datetime('now') WHERE updated_at=''");
  // Rows predating explicit claim state were durable completed messages. Keep
  // them as dedupe records; only claims written with claimed_at and no
  // completed_at are eligible for stale-lease reconciliation.
  db.exec(`UPDATE processed_emails
    SET claimed_at = COALESCE(claimed_at, processed_at),
        completed_at = COALESCE(completed_at, processed_at)
    WHERE claimed_at IS NULL AND completed_at IS NULL`);
  // Existing complete runtime rows are conservatively retained as counted.
  // Match connectionCredentials' installation-wide secret fallback exactly:
  // a legacy row with no stored OAuth client secret is still complete when
  // GOOGLE_CLIENT_SECRET or GMAIL_OAUTH_CLIENT_SECRET supplies that client.
  // New/manual rows enter needs_verification and are never promoted by restart.
  const envClientSecret = process.env.GOOGLE_CLIENT_SECRET?.trim() || process.env.GMAIL_OAUTH_CLIENT_SECRET?.trim() || "";
  const hasEnvClientSecret = envClientSecret ? 1 : 0;
  const legacyConnectionComplete = `trim(address)<>'' AND trim(client_id)<>'' AND trim(refresh_token)<>''
      AND (trim(client_secret)<>'' OR ?=1)`;
  db.prepare(`UPDATE organization_mail_connections
    SET lifecycle_state = CASE WHEN ${legacyConnectionComplete} THEN 'connected' ELSE 'needs_verification' END,
        lifecycle_reason = CASE WHEN ${legacyConnectionComplete} THEN 'legacy_complete_connection' ELSE 'incomplete_legacy_connection' END
    WHERE lifecycle_state='legacy'`).run(hasEnvClientSecret, hasEnvClientSecret);
  // Bring the compatibility assignment registry into line with the lifecycle
  // contract during upgrade, including cleanup of stale historical rows.
  db.exec(`UPDATE organization_mailbox_connections SET active=0;
    INSERT INTO organization_mailbox_connections (organization_id,mailbox_address,active)
    SELECT organization_id,lower(trim(address)),1 FROM organization_mail_connections
      WHERE lifecycle_state='connected' AND trim(address)<>'' AND trim(refresh_token)<>''
    ON CONFLICT(organization_id,mailbox_address) DO UPDATE SET active=1,connected_at=datetime('now');`);
  // Older versions stored either the last success OR the latest failed poll in
  // last_sync_at. Preserve it as an attempt timestamp, and only infer success
  // when no sync error was recorded. Future writes use the explicit columns.
  db.exec(`UPDATE organization_mail_connections
    SET last_sync_attempt_at = COALESCE(last_sync_attempt_at, last_sync_at),
        last_sync_success_at = COALESCE(last_sync_success_at, CASE WHEN COALESCE(last_sync_error, '') = '' THEN last_sync_at END),
        last_sync_error_at = COALESCE(last_sync_error_at, CASE WHEN COALESCE(last_sync_error, '') <> '' THEN last_sync_at END)
    WHERE last_sync_at IS NOT NULL`);
  // Widen the legacy CHECK without losing existing, session-bound transactions.
  const oauthSql = (db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='oauth_transactions'").get() as { sql: string }).sql;
  if (!oauthSql.includes("'google_signup'")) {
    db.exec(`CREATE TABLE oauth_transactions_v3 (
      state_hash TEXT PRIMARY KEY, browser_hash TEXT NOT NULL,
      purpose TEXT NOT NULL CHECK (purpose IN ('google_login','google_link','gmail_connect','google_signup')),
      staff_id INTEGER REFERENCES staff_users(id) ON DELETE CASCADE,
      organization_id INTEGER REFERENCES organizations(id) ON DELETE CASCADE,
      session_hash TEXT, desktop_return INTEGER NOT NULL DEFAULT 0,
      desktop_challenge TEXT, desktop_origin TEXT,
      expires_at TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    INSERT INTO oauth_transactions_v3
      (state_hash, browser_hash, purpose, staff_id, organization_id, session_hash, desktop_return, desktop_challenge, desktop_origin, expires_at, created_at)
      SELECT state_hash, browser_hash, purpose, staff_id, organization_id, session_hash, desktop_return, desktop_challenge, desktop_origin, expires_at, created_at FROM oauth_transactions;
    DROP TABLE oauth_transactions;
    ALTER TABLE oauth_transactions_v3 RENAME TO oauth_transactions;`);
  }
  db.exec(SCHEMA_INDEXES);
  db.exec(AI_SCHEMA_INDEXES_AND_TRIGGERS);
  db.exec(AI_RUNTIME_V2_INDEXES);
  db.exec(ARS_SCHEMA_INDEXES);
  db.exec("UPDATE emails SET organization_id = (SELECT COALESCE(organization_id,1) FROM applicants WHERE id = emails.applicant_id) WHERE applicant_id IS NOT NULL");
  // Older releases keyed the vision cache globally by file hash. Those entries
  // are un-attributable to a tenant and may contain extracted personal data, so
  // discard them rather than migrating them into any tenant's cache namespace.
  db.prepare("DELETE FROM gemini_cache WHERE sha256 NOT LIKE 'org:%'").run();
  dropObsolete(db);
  tenantConstraints(db);
  provenanceCloudVisionKind(db);
  // Attribute legacy dead letters only when an existing email row proves the
  // tenant. Unlinked fetch failures remain unassigned instead of being guessed
  // into the primary workspace.
  db.exec(`UPDATE dead_letters SET
    organization_id = (SELECT COALESCE(e.organization_id,1) FROM emails e WHERE e.message_id=dead_letters.message_id ORDER BY e.id DESC LIMIT 1),
    demo = COALESCE((SELECT COALESCE(a.demo,0) FROM emails e LEFT JOIN applicants a ON a.id=e.applicant_id
      WHERE e.message_id=dead_letters.message_id ORDER BY e.id DESC LIMIT 1), 0)
    WHERE organization_id IS NULL AND EXISTS (SELECT 1 FROM emails e WHERE e.message_id=dead_letters.message_id)`);
  // Legacy notifications had no tenant key. Attribute rows from their linked
  // case/staff records; leave fully unlinked notices unattributed so tenant
  // workspaces never expose them by guessing that they belong to organization 1.
  db.exec(`UPDATE notifications SET
    organization_id = COALESCE((SELECT COALESCE(a.organization_id,1) FROM applicants a WHERE a.id=notifications.applicant_id), organization_id),
    demo = COALESCE((SELECT COALESCE(a.demo,0) FROM applicants a WHERE a.id=notifications.applicant_id), demo)
    WHERE applicant_id IS NOT NULL`);
  db.exec(`UPDATE notifications SET
    organization_id = COALESCE((SELECT COALESCE(s.organization_id,1) FROM staff_users s WHERE s.id=notifications.staff_id), organization_id),
    demo = COALESCE((SELECT COALESCE(s.demo,0) FROM staff_users s WHERE s.id=notifications.staff_id), demo)
    WHERE applicant_id IS NULL AND staff_id IS NOT NULL`);
  const marker = db.prepare("SELECT 1 FROM settings WHERE key = 'generic_storage_v2'").get();
  if (!marker) {
    if (columns(db, "applicants").has("legacy_outcome")) {
      for (const [from, to] of Object.entries(legacyStorage.outcomes)) db.prepare("UPDATE applicants SET outcome = ? WHERE legacy_outcome = ? AND outcome = 'undecided'").run(to, from);
    }
    if (columns(db, "case_types").has("legacy_module")) db.exec("UPDATE case_types SET default_reply_action = 'draft' WHERE legacy_module = 1");
    // Existing customer data is preserved; new installations remain empty.
    const existingData = (db.prepare("SELECT (SELECT COUNT(*) FROM applicants) + (SELECT COUNT(*) FROM staff_users) AS n").get() as { n: number }).n;
    if (existingData && !db.prepare("SELECT 1 FROM organizations WHERE id = 1").get()) {
      const name = (db.prepare("SELECT value FROM settings WHERE key = 'institution_name'").get() as { value: string } | undefined)?.value || "Imported workspace";
      db.prepare("INSERT INTO organizations (id, name) VALUES (1, ?)").run(name);
    }
    db.exec("UPDATE applicants SET organization_id = 1 WHERE organization_id IS NULL");
    db.exec("UPDATE staff_users SET organization_id = 1 WHERE organization_id IS NULL");
    db.exec("INSERT INTO settings (key, value) VALUES ('generic_storage_v2', '1')");
  }
  const fromName = db.prepare("SELECT value FROM settings WHERE key = 'from_name'").get() as { value: string } | undefined;
  if (fromName && db.prepare("SELECT 1 FROM organizations WHERE id = 1").get()) {
    db.prepare("UPDATE organizations SET from_name = COALESCE(from_name, ?) WHERE id = 1").run(fromName.value);
    db.exec("DELETE FROM settings WHERE key = 'from_name'");
  }
  // Move secrets out of the settings export without overwriting stored keys.
  for (const key of ["gemini_api_key", "groq_api_key", "gmail_client_secret", "gmail_refresh_token"]) {
    const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined;
    if (row) { db.prepare("INSERT OR IGNORE INTO secrets (organization_id,key,value) VALUES (1,?,?)").run(key,row.value); db.prepare("DELETE FROM settings WHERE key = ?").run(key); }
  }
  // Non-destructive template migration: the old table stays in place as a
  // read fallback until a separately approved cleanup removes it.
  migrateLegacyTemplates(db);
  // Tenant ownership of the old shared configuration. Order matters: the
  // settings move first (so `primary_organization_id`/`institution_name`, which
  // describe the owning tenant, are already where the connection lookup reads
  // them), then the single mailbox connection is attributed to that tenant.
  migrateLegacyOrganizationSettings(db);
  migrateLegacyMailConnection(db, "organization_mail_connection_v1");
  db.exec("CREATE INDEX IF NOT EXISTS idx_outbox_applicant ON outbox(applicant_id)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_cases_org_email ON applicants(organization_id,email_address)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_emails_org_thread ON emails(organization_id,thread_id)");
  installCasesView(db);
  // Materialize billing state for every tenant, including legacy installations,
  // so operations can track trials/locks without waiting for a tenant visit.
  db.exec("INSERT OR IGNORE INTO billing_subscriptions (organization_id, status) SELECT id, 'card_required' FROM organizations");
  resumeViews(db, suspendedViews);
  db.pragma("user_version = 4");
}
export function openDb(file: string): Database.Database {
  if (file !== ":memory:") fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  const releaseActivity = markDatabaseActive(file);
  let db: Database.Database;
  try {
    db = new Database(file);
  } catch (error) {
    releaseActivity();
    throw error;
  }
  const originalClose = db.close.bind(db);
  try {
    Object.defineProperty(db, "close", {
      configurable: true,
      value: () => {
        originalClose();
        releaseActivity();
      },
    });
  } catch (error) {
    try { originalClose(); } finally { releaseActivity(); }
    throw error;
  }
  try {
    db.pragma("journal_mode = WAL");
    db.pragma("foreign_keys = OFF");
    db.pragma("busy_timeout = 5000");
    if (Number(db.pragma("user_version", { simple: true })) > 4) throw new Error("Database was created by a newer version of the application");
    const existingViolations = new Set((db.pragma("foreign_key_check") as unknown[]).map((row) => JSON.stringify(row)));
    db.transaction(() => {
      migrate(db);
      const introduced = (db.pragma("foreign_key_check") as unknown[]).filter((row) => !existingViolations.has(JSON.stringify(row)));
      if (introduced.length) throw new Error(`Migration would introduce ${introduced.length} foreign-key violations; no changes saved`);
    })();
    db.pragma("foreign_keys = ON");
    return db;
  } catch (error) { db.close(); throw error; }
}
