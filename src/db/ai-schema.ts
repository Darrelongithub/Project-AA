import { AI_COMMERCE_SCHEMA } from "./ai-commerce-schema";
/** Durable, tenant-scoped AI, workflow, credit and extraction records. */
export const AI_SCHEMA_TABLES = `
CREATE TABLE IF NOT EXISTS workflow_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  version INTEGER NOT NULL CHECK (version BETWEEN 1 AND 9007199254740991),
  schema_version TEXT NOT NULL,
  content_json TEXT NOT NULL,
  content_sha256 TEXT NOT NULL,
  created_by_staff_id INTEGER REFERENCES staff_users(id) ON DELETE SET NULL,
  created_by_actor TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (organization_id, version),
  UNIQUE (organization_id, content_sha256)
);
CREATE TABLE IF NOT EXISTS workflow_activations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  workflow_version_id INTEGER NOT NULL REFERENCES workflow_versions(id) ON DELETE RESTRICT,
  action TEXT NOT NULL CHECK (action IN ('activate','rollback','deactivate')),
  idempotency_key TEXT NOT NULL,
  actor_staff_id INTEGER REFERENCES staff_users(id) ON DELETE SET NULL,
  actor TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (organization_id, idempotency_key)
);
CREATE TABLE IF NOT EXISTS workflow_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  workflow_version_id INTEGER REFERENCES workflow_versions(id) ON DELETE SET NULL,
  run_key TEXT NOT NULL,
  trigger_kind TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('completed','review','failed','cancelled')),
  result_code TEXT NOT NULL DEFAULT '',
  actor_kind TEXT NOT NULL CHECK (actor_kind IN ('staff','workflow','system')),
  actor_staff_id INTEGER REFERENCES staff_users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (organization_id, run_key)
);

CREATE TABLE IF NOT EXISTS ai_operations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  operation_id TEXT NOT NULL UNIQUE,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  task TEXT NOT NULL CHECK (task IN ('compile_workflow','classify_intent','extract_unresolved_fields','draft_reply')),
  idempotency_key TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('reserved','running','succeeded','no_result','failed','uncertain','held')),
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  pipeline_version TEXT NOT NULL,
  prompt_version TEXT NOT NULL,
  workflow_version_id INTEGER REFERENCES workflow_versions(id) ON DELETE SET NULL,
  actor_kind TEXT NOT NULL CHECK (actor_kind IN ('staff','workflow','system')),
  actor_staff_id INTEGER REFERENCES staff_users(id) ON DELETE SET NULL,
  input_bytes INTEGER NOT NULL CHECK (input_bytes BETWEEN 0 AND 9007199254740991),
  max_output_tokens INTEGER NOT NULL CHECK (max_output_tokens BETWEEN 1 AND 9007199254740991),
  input_tokens INTEGER CHECK (input_tokens IS NULL OR input_tokens BETWEEN 0 AND 9007199254740991),
  output_tokens INTEGER CHECK (output_tokens IS NULL OR output_tokens BETWEEN 0 AND 9007199254740991),
  cached_input_tokens INTEGER CHECK (cached_input_tokens IS NULL OR cached_input_tokens BETWEEN 0 AND 9007199254740991),
  reasoning_tokens INTEGER CHECK (reasoning_tokens IS NULL OR reasoning_tokens BETWEEN 0 AND 9007199254740991),
  image_units INTEGER CHECK (image_units IS NULL OR image_units BETWEEN 0 AND 9007199254740991),
  usage_state TEXT NOT NULL CHECK (usage_state IN ('known','unknown')),
  duration_ms INTEGER CHECK (duration_ms IS NULL OR duration_ms BETWEEN 0 AND 9007199254740991),
  estimated_cost_minor INTEGER CHECK (estimated_cost_minor IS NULL OR estimated_cost_minor BETWEEN 0 AND 9007199254740991),
  actual_cost_minor INTEGER CHECK (actual_cost_minor IS NULL OR actual_cost_minor BETWEEN 0 AND 9007199254740991),
  cost_currency TEXT CHECK (cost_currency IS NULL OR (length(cost_currency)=3 AND cost_currency=upper(cost_currency))),
  customer_credit_currency TEXT NOT NULL CHECK (length(customer_credit_currency)=3 AND customer_credit_currency=upper(customer_credit_currency)),
  customer_credits_reserved INTEGER NOT NULL DEFAULT 0 CHECK (customer_credits_reserved BETWEEN 0 AND 9007199254740991),
  customer_credits_settled INTEGER NOT NULL DEFAULT 0 CHECK (customer_credits_settled BETWEEN 0 AND 9007199254740991),
  error_code TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  started_at TEXT,
  completed_at TEXT,
  UNIQUE (organization_id, idempotency_key)
);
CREATE TABLE IF NOT EXISTS ai_provider_circuit_state (
  provider TEXT PRIMARY KEY,
  consecutive_failures INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_failures BETWEEN 0 AND 1000000),
  open_until TEXT,
  probe_operation_id TEXT,
  probe_lease_until TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS ai_task_queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  task TEXT NOT NULL CHECK (task IN ('compile_workflow','classify_intent','extract_unresolved_fields','draft_reply')),
  idempotency_key TEXT NOT NULL,
  actor_kind TEXT NOT NULL CHECK (actor_kind IN ('staff','workflow','system')),
  actor_staff_id INTEGER REFERENCES staff_users(id) ON DELETE SET NULL,
  input_bytes INTEGER NOT NULL CHECK (input_bytes BETWEEN 0 AND 9007199254740991),
  status TEXT NOT NULL CHECK (status IN ('queued','running','completed','needs_review','cancelled')),
  reason_code TEXT NOT NULL,
  operation_id TEXT REFERENCES ai_operations(operation_id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (organization_id, task, idempotency_key)
);
CREATE TABLE IF NOT EXISTS ai_provider_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  operation_id TEXT NOT NULL REFERENCES ai_operations(operation_id) ON DELETE CASCADE,
  attempt_number INTEGER NOT NULL CHECK (attempt_number BETWEEN 1 AND 2),
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('succeeded','no_result','rejected','failed','timeout','rate_limited','uncertain')),
  provider_request_id TEXT,
  input_tokens INTEGER CHECK (input_tokens IS NULL OR input_tokens BETWEEN 0 AND 9007199254740991),
  output_tokens INTEGER CHECK (output_tokens IS NULL OR output_tokens BETWEEN 0 AND 9007199254740991),
  cached_input_tokens INTEGER CHECK (cached_input_tokens IS NULL OR cached_input_tokens BETWEEN 0 AND 9007199254740991),
  reasoning_tokens INTEGER CHECK (reasoning_tokens IS NULL OR reasoning_tokens BETWEEN 0 AND 9007199254740991),
  image_units INTEGER CHECK (image_units IS NULL OR image_units BETWEEN 0 AND 9007199254740991),
  usage_state TEXT NOT NULL CHECK (usage_state IN ('known','unknown')),
  duration_ms INTEGER CHECK (duration_ms IS NULL OR duration_ms BETWEEN 0 AND 9007199254740991),
  estimated_cost_minor INTEGER CHECK (estimated_cost_minor IS NULL OR estimated_cost_minor BETWEEN 0 AND 9007199254740991),
  actual_cost_minor INTEGER CHECK (actual_cost_minor IS NULL OR actual_cost_minor BETWEEN 0 AND 9007199254740991),
  cost_currency TEXT CHECK (cost_currency IS NULL OR (length(cost_currency)=3 AND cost_currency=upper(cost_currency))),
  error_code TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (operation_id, attempt_number)
);

CREATE TABLE IF NOT EXISTS ai_credit_products (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  product_key TEXT NOT NULL,
  pricing_version INTEGER NOT NULL CHECK (pricing_version BETWEEN 1 AND 9007199254740991),
  label TEXT NOT NULL,
  credits INTEGER NOT NULL CHECK (credits BETWEEN 1 AND 9007199254740991),
  amount_minor INTEGER NOT NULL CHECK (amount_minor BETWEEN 0 AND 9007199254740991),
  currency TEXT NOT NULL CHECK (length(currency)=3 AND currency=upper(currency)),
  expiry_days INTEGER CHECK (expiry_days IS NULL OR expiry_days BETWEEN 1 AND 36500),
  owner_approved INTEGER NOT NULL DEFAULT 0 CHECK (owner_approved IN (0,1)),
  paid_enabled INTEGER NOT NULL DEFAULT 0 CHECK (paid_enabled IN (0,1)),
  approved_by_staff_id INTEGER REFERENCES staff_users(id) ON DELETE SET NULL,
  approved_at TEXT,
  source_url TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (organization_id, product_key, pricing_version)
);

CREATE TABLE IF NOT EXISTS ai_credit_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  business_key TEXT NOT NULL,
  entry_type TEXT NOT NULL CHECK (entry_type IN ('grant','purchase','reserve','settle','release','refund','reversal','expiry')),
  source_type TEXT NOT NULL CHECK (source_type IN ('included','purchased','manual','refund','system')),
  lot_key TEXT,
  credits_amount INTEGER NOT NULL CHECK (credits_amount BETWEEN 0 AND 9007199254740991),
  credits_delta INTEGER NOT NULL CHECK (credits_delta BETWEEN -9007199254740991 AND 9007199254740991),
  amount_minor INTEGER NOT NULL CHECK (amount_minor BETWEEN 0 AND 9007199254740991),
  currency TEXT NOT NULL CHECK (length(currency)=3 AND currency=upper(currency)),
  product_id INTEGER REFERENCES ai_credit_products(id) ON DELETE SET NULL,
  operation_id TEXT REFERENCES ai_operations(operation_id) ON DELETE SET NULL,
  reservation_id INTEGER,
  provider_reference TEXT,
  actor_kind TEXT NOT NULL CHECK (actor_kind IN ('staff','workflow','system','provider')),
  actor_staff_id INTEGER REFERENCES staff_users(id) ON DELETE SET NULL,
  expires_at TEXT,
  memo_code TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (organization_id, business_key)
);
CREATE TABLE IF NOT EXISTS ai_credit_reservations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  operation_id TEXT NOT NULL REFERENCES ai_operations(operation_id) ON DELETE CASCADE,
  business_key TEXT NOT NULL,
  credits_reserved INTEGER NOT NULL CHECK (credits_reserved BETWEEN 1 AND 9007199254740991),
  credits_settled INTEGER NOT NULL DEFAULT 0 CHECK (credits_settled BETWEEN 0 AND 9007199254740991),
  status TEXT NOT NULL CHECK (status IN ('active','settled','released','expired','uncertain')),
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (organization_id, operation_id),
  UNIQUE (organization_id, business_key)
);
CREATE TABLE IF NOT EXISTS ai_credit_reservation_allocations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  reservation_id INTEGER NOT NULL REFERENCES ai_credit_reservations(id) ON DELETE CASCADE,
  lot_key TEXT NOT NULL,
  credits INTEGER NOT NULL CHECK (credits BETWEEN 1 AND 9007199254740991),
  allocation_order INTEGER NOT NULL CHECK (allocation_order BETWEEN 0 AND 1000000),
  UNIQUE (reservation_id, lot_key)
);

CREATE TABLE IF NOT EXISTS ai_provider_budget_reservations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  operation_id TEXT NOT NULL REFERENCES ai_operations(operation_id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  reserved_cost_minor INTEGER NOT NULL CHECK (reserved_cost_minor BETWEEN 0 AND 9007199254740991),
  actual_cost_minor INTEGER CHECK (actual_cost_minor IS NULL OR actual_cost_minor BETWEEN 0 AND 9007199254740991),
  request_units INTEGER NOT NULL DEFAULT 1 CHECK (request_units BETWEEN 0 AND 2),
  reserved_output_tokens INTEGER NOT NULL DEFAULT 0 CHECK (reserved_output_tokens BETWEEN 0 AND 9007199254740991),
  currency TEXT NOT NULL CHECK (length(currency)=3 AND currency=upper(currency)),
  status TEXT NOT NULL CHECK (status IN ('active','settled','released','unknown')),
  reserved_at TEXT NOT NULL DEFAULT (datetime('now')),
  settled_at TEXT,
  UNIQUE (operation_id)
);

CREATE TABLE IF NOT EXISTS ai_operation_reconciliations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  operation_id TEXT NOT NULL REFERENCES ai_operations(operation_id) ON DELETE CASCADE,
  action TEXT NOT NULL CHECK (action IN ('provider_confirmed','no_result','released','settled','manual_hold')),
  usage_state TEXT NOT NULL CHECK (usage_state IN ('known','unknown')),
  input_tokens INTEGER CHECK (input_tokens IS NULL OR input_tokens BETWEEN 0 AND 9007199254740991),
  output_tokens INTEGER CHECK (output_tokens IS NULL OR output_tokens BETWEEN 0 AND 9007199254740991),
  actual_cost_minor INTEGER CHECK (actual_cost_minor IS NULL OR actual_cost_minor BETWEEN 0 AND 9007199254740991),
  cost_currency TEXT CHECK (cost_currency IS NULL OR (length(cost_currency)=3 AND cost_currency=upper(cost_currency))),
  actor_kind TEXT NOT NULL CHECK (actor_kind IN ('staff','system','provider')),
  actor_staff_id INTEGER REFERENCES staff_users(id) ON DELETE SET NULL,
  reason_code TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS ai_topup_orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  product_id INTEGER NOT NULL REFERENCES ai_credit_products(id) ON DELETE RESTRICT,
  quantity INTEGER NOT NULL CHECK (quantity BETWEEN 1 AND 1000),
  credits INTEGER NOT NULL CHECK (credits BETWEEN 1 AND 9007199254740991),
  amount_minor INTEGER NOT NULL CHECK (amount_minor BETWEEN 0 AND 9007199254740991),
  currency TEXT NOT NULL CHECK (length(currency)=3 AND currency=upper(currency)),
  provider TEXT NOT NULL,
  provider_reference TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','paid','failed','refunded','reversed','needs_review')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (organization_id, idempotency_key),
  UNIQUE (provider, provider_reference)
);
CREATE TABLE IF NOT EXISTS ai_credit_payment_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider TEXT NOT NULL,
  provider_event_id TEXT NOT NULL,
  body_sha256 TEXT NOT NULL,
  order_id INTEGER REFERENCES ai_topup_orders(id) ON DELETE SET NULL,
  status TEXT NOT NULL CHECK (status IN ('received','processed','ignored','failed')),
  error_code TEXT,
  received_at TEXT NOT NULL DEFAULT (datetime('now')),
  processed_at TEXT,
  UNIQUE (provider, provider_event_id)
);

CREATE TABLE IF NOT EXISTS extraction_provenance (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  source_email_id TEXT NOT NULL,
  attachment_index INTEGER NOT NULL CHECK (attachment_index BETWEEN 0 AND 1000),
  content_sha256 TEXT NOT NULL,
  extraction_config_version TEXT NOT NULL,
  extraction_method TEXT NOT NULL,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('pdf_text','embedded_ocr','page_raster_ocr','image_ocr','gemini_vision','cloud_vision','none')),
  page_count INTEGER CHECK (page_count IS NULL OR page_count BETWEEN 0 AND 100000),
  pages_processed INTEGER CHECK (pages_processed IS NULL OR pages_processed BETWEEN 0 AND 100000),
  ocr_elapsed_ms INTEGER CHECK (ocr_elapsed_ms IS NULL OR ocr_elapsed_ms BETWEEN 0 AND 9007199254740991),
  ai_used INTEGER NOT NULL CHECK (ai_used IN (0,1)),
  actor_kind TEXT NOT NULL CHECK (actor_kind IN ('staff','workflow','system')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (organization_id, source_email_id, attachment_index, content_sha256, extraction_config_version)
);
CREATE TABLE IF NOT EXISTS extraction_cache (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  content_sha256 TEXT NOT NULL,
  extraction_config_version TEXT NOT NULL,
  result_json TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at TEXT NOT NULL,
  UNIQUE (organization_id, content_sha256, extraction_config_version)
);
CREATE TABLE IF NOT EXISTS cloud_vision_usage (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  operation_key TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('reserved','settled','uncertain','released')),
  requested_units INTEGER NOT NULL CHECK (requested_units BETWEEN 0 AND 9007199254740991),
  billed_units INTEGER NOT NULL DEFAULT 0 CHECK (billed_units BETWEEN 0 AND 9007199254740991),
  pages INTEGER NOT NULL DEFAULT 0 CHECK (pages BETWEEN 0 AND 9007199254740991),
  customer_charge_minor INTEGER NOT NULL DEFAULT 0 CHECK (customer_charge_minor = 0),
  provider_cost_minor INTEGER,
  cost_currency TEXT,
  error_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (organization_id, operation_key)
);
`;

export const AI_SCHEMA_INDEXES_AND_TRIGGERS = `
${AI_COMMERCE_SCHEMA}
CREATE INDEX IF NOT EXISTS idx_workflow_versions_org_created ON workflow_versions(organization_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_workflow_activations_org_recent ON workflow_activations(organization_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_workflow_runs_org_recent ON workflow_runs(organization_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_ai_operations_org_recent ON ai_operations(organization_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_ai_operations_status ON ai_operations(status, created_at);
CREATE INDEX IF NOT EXISTS idx_ai_queue_org_status ON ai_task_queue(organization_id,status,id);
CREATE INDEX IF NOT EXISTS idx_ai_attempts_org_recent ON ai_provider_attempts(organization_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_ai_credit_ledger_org_recent ON ai_credit_ledger(organization_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_ai_credit_ledger_lot ON ai_credit_ledger(organization_id, lot_key, id);
CREATE INDEX IF NOT EXISTS idx_ai_credit_reservations_active ON ai_credit_reservations(organization_id, status, expires_at);
CREATE INDEX IF NOT EXISTS idx_ai_provider_budget_active ON ai_provider_budget_reservations(status, reserved_at);
CREATE INDEX IF NOT EXISTS idx_ai_reconciliations_org_recent ON ai_operation_reconciliations(organization_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_ai_topup_orders_org_recent ON ai_topup_orders(organization_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_ai_payment_events_work ON ai_credit_payment_events(status, id);
CREATE INDEX IF NOT EXISTS idx_extraction_provenance_org_recent ON extraction_provenance(organization_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_extraction_cache_expiry ON extraction_cache(organization_id, expires_at);
CREATE INDEX IF NOT EXISTS idx_cloud_vision_usage_org_month ON cloud_vision_usage(organization_id, created_at);
CREATE INDEX IF NOT EXISTS idx_cloud_vision_usage_status ON cloud_vision_usage(status, created_at);
CREATE TRIGGER IF NOT EXISTS workflow_versions_no_update BEFORE UPDATE ON workflow_versions BEGIN SELECT RAISE(ABORT, 'workflow versions are immutable'); END;
CREATE TRIGGER IF NOT EXISTS workflow_versions_no_delete BEFORE DELETE ON workflow_versions BEGIN SELECT RAISE(ABORT, 'workflow versions are immutable'); END;
CREATE TRIGGER IF NOT EXISTS workflow_activations_no_update BEFORE UPDATE ON workflow_activations BEGIN SELECT RAISE(ABORT, 'workflow activations are append-only'); END;
CREATE TRIGGER IF NOT EXISTS workflow_activations_no_delete BEFORE DELETE ON workflow_activations BEGIN SELECT RAISE(ABORT, 'workflow activations are append-only'); END;
CREATE TRIGGER IF NOT EXISTS ai_credit_products_no_update BEFORE UPDATE ON ai_credit_products BEGIN SELECT RAISE(ABORT, 'AI credit product versions are immutable'); END;
CREATE TRIGGER IF NOT EXISTS ai_credit_products_no_delete BEFORE DELETE ON ai_credit_products BEGIN SELECT RAISE(ABORT, 'AI credit product versions are immutable'); END;
CREATE TRIGGER IF NOT EXISTS extraction_provenance_no_update BEFORE UPDATE ON extraction_provenance BEGIN SELECT RAISE(ABORT, 'extraction provenance is append-only'); END;
CREATE TRIGGER IF NOT EXISTS extraction_provenance_no_delete BEFORE DELETE ON extraction_provenance BEGIN SELECT RAISE(ABORT, 'extraction provenance is append-only'); END;
CREATE TRIGGER IF NOT EXISTS ai_credit_ledger_no_update BEFORE UPDATE ON ai_credit_ledger BEGIN SELECT RAISE(ABORT, 'AI credit ledger is append-only'); END;
CREATE TRIGGER IF NOT EXISTS ai_credit_ledger_no_delete BEFORE DELETE ON ai_credit_ledger BEGIN SELECT RAISE(ABORT, 'AI credit ledger is append-only'); END;
CREATE TRIGGER IF NOT EXISTS ai_provider_attempts_no_update BEFORE UPDATE ON ai_provider_attempts BEGIN SELECT RAISE(ABORT, 'AI provider attempts are append-only'); END;
CREATE TRIGGER IF NOT EXISTS ai_provider_attempts_no_delete BEFORE DELETE ON ai_provider_attempts BEGIN SELECT RAISE(ABORT, 'AI provider attempts are append-only'); END;
CREATE TRIGGER IF NOT EXISTS ai_operation_reconciliations_no_update BEFORE UPDATE ON ai_operation_reconciliations BEGIN SELECT RAISE(ABORT, 'AI operation reconciliations are append-only'); END;
CREATE TRIGGER IF NOT EXISTS ai_operation_reconciliations_no_delete BEFORE DELETE ON ai_operation_reconciliations BEGIN SELECT RAISE(ABORT, 'AI operation reconciliations are append-only'); END;
`;

/**
 * Agent 1 runtime v2 additions. Kept at user_version 4: every statement is
 * guarded or idempotent, so an existing database receives the same shape as a
 * fresh one without colliding with Agent 2/3 migration work.
 */
export const AI_RUNTIME_V2_TABLES = `
CREATE TABLE IF NOT EXISTS workflow_active_versions (
  organization_id INTEGER PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  workflow_version_id INTEGER NOT NULL REFERENCES workflow_versions(id) ON DELETE CASCADE,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS ai_deferred_inputs (
  job_id INTEGER PRIMARY KEY REFERENCES ai_task_queue(id) ON DELETE CASCADE,
  encrypted_input TEXT NOT NULL,
  input_sha256 TEXT NOT NULL,
  key_id TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at TEXT NOT NULL
);
`;

export const AI_RUNTIME_V2_ADDITIONS: ReadonlyArray<readonly [string, string, string]> = [
  ["workflow_rules", "source_workflow_version_id", "INTEGER REFERENCES workflow_versions(id) ON DELETE SET NULL"],
  ["outbox", "source_ai_operation_id", "TEXT"],
  ["outbox", "source_workflow_version_id", "INTEGER REFERENCES workflow_versions(id) ON DELETE SET NULL"],
  ["ai_task_queue", "workflow_version_id", "INTEGER"],
  ["ai_task_queue", "prompt_version", "TEXT"],
  ["ai_task_queue", "pipeline_version", "TEXT"],
  ["ai_task_queue", "provider", "TEXT"],
  ["ai_task_queue", "model", "TEXT"],
  ["ai_task_queue", "pricing_version", "TEXT"],
  ["ai_task_queue", "customer_credits", "INTEGER"],
  ["ai_task_queue", "customer_credit_currency", "TEXT"],
  ["ai_task_queue", "source_kind", "TEXT"],
  ["ai_task_queue", "source_id", "TEXT"],
  ["ai_task_queue", "source_sha256", "TEXT"],
  ["ai_task_queue", "regeneration_of", "TEXT"],
  ["ai_task_queue", "lease_owner", "TEXT"],
  ["ai_task_queue", "lease_until", "TEXT"],
  ["ai_task_queue", "attempt_count", "INTEGER NOT NULL DEFAULT 0"],
  ["ai_task_queue", "max_attempts", "INTEGER NOT NULL DEFAULT 3"],
  ["ai_task_queue", "next_attempt_at", "TEXT"],
  ["ai_task_queue", "expires_at", "TEXT"],
  ["ai_task_queue", "last_error_code", "TEXT"],
];

export const AI_RUNTIME_V2_INDEXES = `
CREATE INDEX IF NOT EXISTS idx_ai_queue_fair ON ai_task_queue(organization_id,status,next_attempt_at,id);
CREATE INDEX IF NOT EXISTS idx_ai_queue_lease ON ai_task_queue(status,lease_until);
CREATE INDEX IF NOT EXISTS idx_ai_deferred_inputs_expiry ON ai_deferred_inputs(expires_at);
CREATE INDEX IF NOT EXISTS idx_workflow_rules_source ON workflow_rules(organization_id,source_workflow_version_id);
CREATE INDEX IF NOT EXISTS idx_outbox_ai_source ON outbox(source_ai_operation_id);
`;
