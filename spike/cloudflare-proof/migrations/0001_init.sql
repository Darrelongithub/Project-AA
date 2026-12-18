-- NON-PRODUCTION spike schema: the smallest tenant-scoped slice of ARS needed
-- to prove (or break) the Cloudflare Workers + D1 + Queues model.
--
-- Design constraint driven by D1: no interactive transactions (BEGIN/COMMIT
-- across round trips). Every multi-row write in this spike is EITHER a single
-- statement or one env.DB.batch([...]) of idempotent statements
-- (INSERT ... ON CONFLICT DO NOTHING / guarded UPDATEs), so a retried batch is
-- a no-op rather than a duplicate. See docs/cloudflare-feasibility-2026-12-18.md.

CREATE TABLE organizations (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT NOT NULL,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE staff_users (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  username        TEXT NOT NULL UNIQUE,
  display_name    TEXT NOT NULL,
  password_hash   TEXT NOT NULL, -- production scrypt format: scrypt:<salt>:<hash>
  role            TEXT NOT NULL DEFAULT 'user',
  active          INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE sessions (
  token       TEXT PRIMARY KEY,
  staff_id    INTEGER NOT NULL REFERENCES staff_users(id),
  csrf        TEXT NOT NULL,
  expires_at  TEXT NOT NULL,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE cases (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  ref_number      TEXT NOT NULL,
  sender_email    TEXT NOT NULL,
  subject         TEXT NOT NULL DEFAULT '',
  category        TEXT,
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (organization_id, ref_number)
);

-- Processed-mail ledger: one row per provider message id per tenant.
-- The UNIQUE constraint is the dedupe mechanism a retried queue delivery
-- cannot defeat.
CREATE TABLE inbound_messages (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  message_id      TEXT NOT NULL,
  sender_email    TEXT NOT NULL,
  subject         TEXT NOT NULL DEFAULT '',
  body            TEXT NOT NULL DEFAULT '',
  category        TEXT,
  matched_rule    TEXT,
  case_id         INTEGER REFERENCES cases(id),
  processed_at    TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (organization_id, message_id)
);

-- Delivery-intent ledger, mirroring src/delivery/ledger.ts semantics:
-- an intent row with a unique idempotency key is written BEFORE any provider
-- call; state transitions are monotonic and guarded. This spike wires NO real
-- sender, so intents resolve as provider_rejected(synthetic_no_sender) — a
-- definitive pre-wire refusal, exactly like MailDeliveryUnavailableError.
CREATE TABLE delivery_attempts (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id     INTEGER NOT NULL REFERENCES organizations(id),
  case_id             INTEGER REFERENCES cases(id),
  idempotency_key     TEXT NOT NULL,
  to_address          TEXT NOT NULL,
  subject             TEXT NOT NULL,
  body                TEXT NOT NULL,
  state               TEXT NOT NULL DEFAULT 'intent_recorded',
  -- intent_recorded | provider_accepted | provider_rejected | held_ambiguous
  provider_message_id TEXT,
  failure_code        TEXT,
  actor_ref           TEXT NOT NULL,
  created_at          TEXT NOT NULL DEFAULT (datetime('now')),
  resolved_at         TEXT,
  UNIQUE (organization_id, idempotency_key)
);

-- Usage metering. UNIQUE(org, kind, ref) makes metering retry-safe: a replayed
-- job records the event once, never twice.
CREATE TABLE usage_events (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  kind            TEXT NOT NULL, -- 'email_processed' | 'delivery_recorded'
  quantity        INTEGER NOT NULL DEFAULT 1,
  ref             TEXT NOT NULL,
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (organization_id, kind, ref)
);

CREATE TABLE audit_log (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER,
  actor           TEXT NOT NULL,
  action          TEXT NOT NULL,
  detail          TEXT NOT NULL DEFAULT '',
  created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);
