/** Additive migration, run inside openDb's existing migration transaction.
 * Orders and settlement sources are immutable. Only the existing ledger moves
 * credits; none of the operational tables below is a balance or a second book. */
const immutable = (table: string) => ["UPDATE", "DELETE"].map((verb) => `
CREATE TRIGGER IF NOT EXISTS ${table}_no_${verb.toLowerCase()} BEFORE ${verb} ON ${table}
BEGIN SELECT RAISE(ABORT, 'immutable AI billing record'); END;`).join("\n");

export const AI_COMMERCE_SCHEMA = `
CREATE TABLE IF NOT EXISTS ai_credit_terms (
  version TEXT PRIMARY KEY,
  terms_sha256 TEXT NOT NULL,
  runtime_sha256 TEXT NOT NULL,
  approved_at TEXT NOT NULL,
  owner_approval TEXT NOT NULL,
  provider_approval TEXT NOT NULL,
  legal_approval TEXT NOT NULL,
  integration_approval TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ai_credit_periods (
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  month_utc TEXT NOT NULL,
  terms_version TEXT NOT NULL REFERENCES ai_credit_terms(version),
  PRIMARY KEY(organization_id,month_utc)
);
CREATE TABLE IF NOT EXISTS ai_topup_consents (
  order_id INTEGER PRIMARY KEY REFERENCES ai_topup_orders(id),
  actor_staff_id INTEGER NOT NULL REFERENCES staff_users(id),
  terms_version TEXT NOT NULL REFERENCES ai_credit_terms(version),
  consent_sha256 TEXT NOT NULL,
  email_sha256 TEXT NOT NULL,
  consented_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  environment TEXT NOT NULL CHECK(environment IN ('test','live'))
);
CREATE TABLE IF NOT EXISTS ai_topup_verifications (
  order_id INTEGER PRIMARY KEY REFERENCES ai_topup_orders(id),
  transaction_id INTEGER UNIQUE NOT NULL CHECK(transaction_id BETWEEN 1 AND 9007199254740991),
  paid_at TEXT NOT NULL
);
-- Work queue/projection only. Do not persist provider responses or card tokens.
CREATE TABLE IF NOT EXISTS ai_topup_checks (
  order_id INTEGER PRIMARY KEY REFERENCES ai_topup_orders(id),
  next_check_at TEXT,
  last_checked_at TEXT,
  error_code TEXT,
  attempts INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_ai_topup_checks_due ON ai_topup_checks(next_check_at);
-- Refund/dispute lifecycle keyed independently of individual webhook deliveries.
CREATE TABLE IF NOT EXISTS ai_topup_cases (
  case_key TEXT PRIMARY KEY,
  order_id INTEGER NOT NULL REFERENCES ai_topup_orders(id),
  status TEXT NOT NULL CHECK(status IN ('open','closed','reversed')),
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ai_topup_case_order ON ai_topup_cases(order_id,status);
CREATE TABLE IF NOT EXISTS ai_usage_alerts (
  alert_key TEXT PRIMARY KEY,
  opened_at TEXT NOT NULL,
  last_notified_at TEXT NOT NULL,
  severity TEXT NOT NULL CHECK(severity IN ('warning','critical','resolved'))
);
CREATE TABLE IF NOT EXISTS intake_processing_usage (
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  month_utc TEXT NOT NULL,
  message_sha256 TEXT NOT NULL,
  attachments INTEGER NOT NULL CHECK (attachments BETWEEN 0 AND 9007199254740991),
  PRIMARY KEY(organization_id,month_utc,message_sha256)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_ai_purchase_once ON ai_credit_ledger(provider_reference) WHERE entry_type='purchase';
CREATE INDEX IF NOT EXISTS idx_ai_reversal_order ON ai_credit_ledger(organization_id,provider_reference,entry_type);
CREATE INDEX IF NOT EXISTS idx_ai_events_order ON ai_credit_payment_events(order_id,status);
CREATE TRIGGER IF NOT EXISTS ai_order_facts BEFORE UPDATE OF organization_id,product_id,quantity,credits,amount_minor,
  currency,provider,provider_reference,idempotency_key,created_at ON ai_topup_orders
BEGIN SELECT RAISE(ABORT,'top-up order facts are immutable'); END;
CREATE TRIGGER IF NOT EXISTS ai_order_reference BEFORE INSERT ON ai_topup_orders
WHEN EXISTS(SELECT 1 FROM billing_checkout_attempts WHERE provider=NEW.provider AND provider_reference=NEW.provider_reference)
  OR EXISTS(SELECT 1 FROM billing_payments WHERE provider=NEW.provider AND provider_reference=NEW.provider_reference)
BEGIN SELECT RAISE(ABORT,'subscription reference already in use'); END;
${["billing_checkout_attempts", "billing_payments"].map((table) => `
CREATE TRIGGER IF NOT EXISTS ${table}_ai_reference BEFORE INSERT ON ${table}
WHEN EXISTS(SELECT 1 FROM ai_topup_orders WHERE provider=NEW.provider AND provider_reference=NEW.provider_reference)
BEGIN SELECT RAISE(ABORT,'top-up reference already in use'); END;`).join("\n")}
${["ai_credit_terms", "ai_credit_periods", "ai_topup_consents", "ai_topup_verifications", "ai_credit_reservation_allocations"].map(immutable).join("\n")}
`;
