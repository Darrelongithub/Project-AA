# Activation email contract — signup, Gmail connections, delivery

**Owner:** Agent 1 (schema, auth, provider logic, workers, business behavior).
**Consumer:** Agent 2 (presentation). This document is the shared contract.
**Status: DESIGN / WORK IN PROGRESS — not an implemented integration contract.**
The connection routes, UI, session binding, durable sync locks and complete delivery integration below are targets, not available functionality. Do not integrate Agent 2 against them yet. Current work is unsafe for production and must not be deployed. See `docs/implementation-note.md` for known gaps and verification results. Branch `arena/4004a45e-project-aa` is based on `4e4c954`.
**Auth library decision:** Better Auth 1.7.30 was spiked (see
`docs/implementation-note.md`) and deliberately **not** adopted: it is
the Node 22 CommonJS/ESM loading spike succeeded, but replacing the established
session, membership and `scrypt:` password model needs a complete migration;
adding Better Auth alongside it would create a second authoritative session
system. The existing single session system is extended
instead. **There is exactly one session system.**

---

## 1. Target routes (except signup/login, these are proposed)

All routes are server-rendered HTML with redirects (no JSON API surface for
these journeys). State-changing POSTs require the session CSRF token
(`_csrf` field or `x-csrf-token` header) unless noted. GET OAuth start
routes are redirects to Google and are bound to the browser cookie +
server-side transaction (see §4).

### 1.1 Signup and login

| Route | Method | Auth | Purpose |
|---|---|---|---|
| `/signup` | GET | public | Redirects to Google signup when configured; there is no signup form yet. |
| `/auth/google/signup` | GET | public | Starts Google signup flow (purpose `google_signup`). Redirects to Google with `openid email profile` only. |
| `/auth/google` | GET | public | Existing Google login flow (purpose `google_login`). Unchanged semantics. |
| `/auth/google/callback` | GET | public, browser-bound | Handles `google_login`, `google_link`, **and `google_signup`**. For signup: existing `sub` → login to existing workspace (no duplicate workspace); new `sub` → create workspace transactionally. |
| `/auth/google/link` | POST | login + CSRF | Existing: link verified Google identity to the signed-in staff account. This is also the **invitation-acceptance** path: an admin-created staff member signs in (password or admin-issued reset code) and links Google. |
| `/login` | GET/POST | public | Existing password login. Legacy `scrypt:` hashes verified unchanged. |
| `/setup` | GET/POST | public, first-run only | Existing first-run setup. **Not** customer signup. Unchanged. |

Signup identity rules (enforced server-side):

- Authorization boundary is the provider `sub` (stable issuer+subject),
  never email alone. Email is stored as a display/verification attribute.
- No automatic workspace join by email domain. `GOOGLE_ALLOWED_DOMAIN`,
  when set, only *refuses* identities outside the domain.
- Repeated callbacks for the same `sub` never create a second workspace:
  the callback looks up `sub` first; creation runs inside one transaction
  that re-checks `sub` before inserting.
- A new signup creates: one `organizations` row, one `staff_users` row
  (`role='admin'`, `organization_id` = new org, `platform_operator=0`),
  one `billing_subscriptions` row (`card_required`, via
  `createOrganization`), starter reply templates, and one session.
  A customer **never** becomes a platform operator by signing up.
- Google-only accounts get an unusable random password hash (random bytes
  hashed with scrypt); they sign in with Google. They can set a password
  later through the existing admin-issued reset-code flow. Legacy password
  accounts keep working with no cutover.
- Username for Google signup is derived from the email local part,
  normalized (`normalizeUsername`), uniquified with a numeric suffix if
  taken. The user can rename it later (`/account/username`).

### 1.2 Organization-owned Gmail connections

The platform operator configures **one** Google OAuth client in the
environment (`GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`, legacy
`GMAIL_OAUTH_CLIENT_ID` / `GMAIL_OAUTH_CLIENT_SECRET` still read as
fallback). Customers never enter developer client IDs/secrets.

| Route | Method | Auth | Purpose |
|---|---|---|---|
| `/settings/connections` | GET | login + admin | Organization-owned connection page (new). Shows connection state (§3), verified mailbox, capabilities, last successful sync, sanitized next-action error, and Connect/Test/Sync/Disconnect actions. |
| `/settings/connections/gmail/connect` | POST | login + admin + CSRF | Starts mailbox authorization for the **acting organization only**. Creates a single-use, expiring OAuth transaction bound to session user + organization + operation. Redirects to Google with `gmail.readonly` + `gmail.send` only, `access_type=offline`, `prompt=consent`. |
| `/settings/connections/gmail/callback` | GET | login + admin, browser-bound | Verifies state (single-use, bound to initiating user + organization), exchanges the code, verifies the mailbox profile and granted scopes, stores encrypted credentials for that organization only. |
| `/settings/connections/gmail/test` | POST | login + admin + CSRF | Verifies the acting organization's connection (profile + scopes). Scoped to acting org. |
| `/settings/connections/gmail/sync` | POST | login + admin + CSRF | Runs one sync pass for the acting organization's connection only. |
| `/settings/connections/gmail/disconnect` | POST | login + admin + CSRF | Disconnects the acting organization's connection, revokes queued delivery work promptly, clears stored refresh credential. Other organizations are untouched. |

Legacy routes `/settings/gmail/*` (credentials save, connect, callback,
test, sync, backfill, disconnect) are **preserved** for existing
installations. They operate on the legacy installation-global connection,
which is migrated to its explicit owner (see §6) and otherwise held for an
operator. New work should use `/settings/connections/*`.

OAuth state handling (both identity and mailbox flows):

- `state` is 32 random bytes (hex), stored only as SHA-256 hash in
  `oauth_transactions`, bound to the `oauth_browser` HttpOnly cookie hash,
  the initiating staff id, the organization id (mailbox flow), and the
  purpose. Expires after 10 minutes. Consumed atomically (single-use):
  replayed or cross-browser state is rejected.
- Return destination is allowlisted server-side (fixed per-purpose paths);
  no user-supplied `return_to` is honored.
- Ownership is enforced at **both** start and callback: the callback
  requires the same signed-in staff id and organization id recorded at
  start.

Mailbox verification on callback:

- After code exchange, the app calls Gmail `users.getProfile` for the
  connected mailbox and checks the token response `scope` includes both
  `gmail.readonly` and `gmail.send`. Partial consent → connection is
  recorded as `missing_permissions`, not `connected`.
- Login email and connected mailbox may differ; the **verified mailbox
  address** from the profile is what is stored and displayed.
- If the token response omits `refresh_token` but a valid stored refresh
  token already exists for this organization+mailbox, the stored token is
  preserved. If no usable refresh credential exists, the connection is
  `needs_reconnect`, never `connected`.
- A mailbox already connected to a **different** organization is refused
  with an explicit error. No silent reassignment, no duplication.

### 1.3 Existing compose/approve actions (unchanged route names)

| Route | Behavior change |
|---|---|
| `POST /case/:id/draft` (Send/Edit/Discard) | Send now routes through the shared delivery implementation (§5) for the case's organization. Held reasons are surfaced in the redirect message. |
| `POST /case/:id/send`, `POST /case/:id/send-pack`, `POST /case/:id/compose`, `POST /compose` | Same shared delivery implementation, scoped to the case's organization connection. |
| Pipeline auto-replies (`src/pipeline`) | Same shared delivery implementation. Decisions create a held draft (with visible reason) or an approved outgoing intent — never a direct unrecorded send. |

---

## 2. Permissions

- Connection actions (`/settings/connections/*`): `requireLogin` +
  `requireRole("admin")` (organization admin). The organization is always
  the acting staff member's own organization (`organization_id` from the
  session). There is no request parameter that can select another
  organization.
- Signup: public. Creates a customer-admin (`role='admin'`) in a **new**
  organization with `platform_operator=0`.
- Platform operator capability (`can_switch_org`) is driven **only** by
  the `staff_users.platform_operator` flag, never by organization id.
  Legacy first-run admins are migrated to `platform_operator=1` (see §6);
  new signups never receive it.
- Draft approval still requires the `approve_automation` permission for
  drafts flagged `needs_approval` (unchanged).

---

## 3. Connection states (`gmail_connections.status`)

| State | Meaning | Next action shown |
|---|---|---|
| `not_connected` | No connection record, or disconnected. | “Connect Gmail”. |
| `connecting` | OAuth started, callback not yet completed. | “Finish connecting in the Google window.” |
| `connected` | Credentials stored **and** profile+scopes verified. Initial sync may still be pending — credentials-connected is not the same as sync-completed; `last_successful_sync_at` is shown separately. | Test / Sync / Disconnect. |
| `syncing` | A sync pass is in flight for this connection. | “Syncing…” |
| `needs_reconnect` | No usable refresh credential (e.g. missing refresh token, revoked). | “Reconnect Gmail”. |
| `missing_permissions` | Granted scopes do not include both required scopes. | “Reconnect and approve both read and send access.” |
| `error` | Last operation failed; `error_code` + sanitized `last_error` explain why. | Retry / Reconnect. |

View model fields for Agent 2: `status`, `mailbox_address` (verified),
`scopes` (granted), `can_read`, `can_send`, `last_successful_sync_at`,
`last_error` (sanitized, no secrets), `error_code`, `connected_at`,
`updated_at`. Secrets are never in the view model.

---

## 4. Delivery states (`delivery_intents.status`)

| State | Meaning |
|---|---|
| `held` | Not sent. `held_reason` says exactly which gate blocked it (see below). A held draft remains visible in the human queue. |
| `queued` | Approved intent waiting for dispatch. |
| `sending` | Claimed by a dispatcher under a lease (`lease_expires_at`, `claimed_by`). Stale leases are reclaimable after expiry. |
| `accepted` | Provider accepted the message (HTTP 200 from Gmail). **Accepted/submitted, not recipient-delivered.** `provider_message_id` + `provider_thread_id` are persisted. |
| `failed` | Definite failure (provider explicitly rejected, or pre-send gate failure at dispatch). Bounded retries apply only to definite transient failures. |
| `uncertain` | Outcome unknown (e.g. timeout after the request may have reached the provider). **Never blindly resent.** Requires human review / reconciliation. |
| `canceled` | Supported: disconnect/revocation cancels queued intents for that connection. |

Held reasons (`held_reason`, explicit — the user never has to guess):

- `draft_mode` — global automation mode is `draft`.
- `category_not_allowed` — category not on the auto-send allowlist.
- `evidence_review` — case not fully evidenced / classifier hold.
- `permission_required` — actor lacks the required permission.
- `billing_restricted` — billing enforcement blocks sending.
- `organization_suspended` — organization is suspended.
- `mailbox_disconnected` — no connected mailbox for this organization.
- `automation_paused` — emergency automation pause is on.
- `send_budget_exceeded` — per-organization daily send budget reached.
- `loop_protection` — auto-generated/bounce/list mail detected.
- `uncertain_review` — a previous attempt ended uncertain.
- `simulated` — mock sender; visibly simulated, never recorded as
  provider acceptance.

Error classification for attempts (`delivery_attempts.outcome` /
`error_code`): `quota` (429 / quota 403), `insufficient_scope` (403),
`revoked_token` (`invalid_grant` / 401), `transient` (definite 5xx
rejection — bounded retry with backoff), `ambiguous` (timeout / no
response — uncertain, no retry), `rejected` (other definite 4xx).

Exactly-once sending is **not** promised: a crash after provider
acceptance but before local commit yields `uncertain`. A stable
`Message-ID` header is set for investigation; it is not a provider
idempotency guarantee.

---

## 5. Shared delivery implementation

Manual approval and automatic replies use the **same** MIME/Gmail delivery
implementation (`GmailClient.sendReply`, returning provider message/thread
ids). The dispatcher (`src/delivery/dispatcher.ts`):

1. Creates or reuses an intent keyed by a unique application decision key
   (`decision_key`). Duplicate decisions return the existing intent.
2. Claims atomically (`queued → sending` with lease). Restarts and stale
   leases are handled by lease expiry.
3. Rechecks before dispatch: organization suspension, billing policy,
   mailbox authorization (connection `connected` + scopes), automation
   pause, send budget, loop protection.
4. Sends via the **per-organization** connection client. The authenticated
   connector determines organization ownership before pipeline entry;
   aliases select a case type within that owner only.
5. Persists provider message/thread ids on acceptance; records every
   attempt separately.

Sync (`src/delivery/sync.ts`): durable per-connection sync jobs with
per-connection locking/checkpoints, bounded concurrency, and
mailbox-scoped provider-message deduplication
(`processed_emails` PK `(organization_id, email_id)`). One broken mailbox
never blocks others. Controlled polling only; Pub/Sub is not a
prerequisite.

---

## 6. Migration, rollback, key recovery

- Migrations are additive and data-preserving (see
  `docs/migration-and-rollback.md`). Fresh and legacy databases migrate
  forward; rollback is “restore the pre-migration database backup”
  (new tables/columns are ignored by the old binary, which keeps working
  against the legacy global connection).
- Legacy shared Gmail connection migration: the legacy `gmail_address` +
  secrets migrate to a `gmail_connections` row **only** when the address
  matches exactly one organization's `inbound_address` (explicit owner).
  Otherwise the legacy connection is **held for an operator**
  (`legacy_gmail_hold` setting + audit), never assigned to organization 1
  and never duplicated across tenants.
- Token encryption: AES-256-GCM, versioned envelope (`v:1`), key id
  (`kid`) stored beside the ciphertext. Key from
  `CONNECTION_ENCRYPTION_KEY` (base64 32 bytes or 64 hex), external to the
  DB. Rotation: add new key, re-encrypt, bump `kid`; old key retained
  until all rows migrated. Recovery: restore the key from the secret
  manager; without it, connections show `needs_reconnect` (fail closed,
  no plaintext fallback).
- Platform secrets (`GOOGLE_CLIENT_SECRET`, `CONNECTION_ENCRYPTION_KEY`)
  are separate from customer connection secrets (encrypted refresh
  tokens). Tenant-secret helpers no longer silently default to
  organization 1 for connection data: all new connection code passes the
  organization id explicitly.

---

## 7. What Agent 2 should render

- `/signup` page (public): workspace name, name, username, password,
  Google button (when configured), link to `/login`.
- `/settings/connections`: connection card with the §3 state, verified
  mailbox, capabilities (`can_read`/`can_send`), last successful sync,
  sanitized error + next action, and the four actions. Show
  “credentials connected” and “initial sync completed” as **separate**
  facts.
- Delivery/held UI: show `held_reason` in plain words (mapping in §4) and
  delivery state with provider ids on `accepted`. Mock/simulated sends
  must be labeled simulated.
- Do not create a duplicate connection page; `/settings/connections` is
  the one organization-owned surface. Legacy `/settings#connections`
  remains for the legacy global connection only.
