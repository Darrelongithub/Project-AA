# Activation and email integration contract — current status

**Status: Agent 1 delivery handoff implemented; Agent 3 mailbox lifecycle,
health and release integration remain incomplete. Do not treat this as
production-ready.** This document records the Agent 1 → Agent 2/Agent 3
integration boundaries against the current code. The newer tenant work merged into
`main` is the authoritative mailbox implementation; see
[tenant isolation and operations](tenant-isolation-and-operations.md). No
separate mailbox table, credential system or delivery dispatcher from the
previous WIP branch is integrated.

## Identity and signup

| Route | Method | Access | Behavior |
| --- | --- | --- | --- |
| `/signup` | GET | public | Redirects to `/auth/google/signup` when Google is configured; otherwise returns 503. |
| `/auth/google/signup` | GET | public | Starts browser-bound, expiring, single-use Google identity authorization with `openid email profile` scopes. |
| `/auth/google` | GET | public | Starts sign-in for an existing linked identity. |
| `/auth/google/callback` | GET | public, state-bound | Exchanges the authorization code; verifies Google userinfo and verified email. Signup uses Google's subject as the identity boundary and creates the workspace, customer admin, subscription and session in one transaction. Returning subjects use their existing workspace. No domain-based joining. |
| `/auth/google/link` | POST | signed in + CSRF | Links the verified identity to the acting staff member. |
| `/setup` | GET/POST | first-run only | Existing owner setup, distinct from signup. |

Staff passwords continue to use the existing scrypt verifier and sessions.
Signup generates an unknown random password, does not grant platform privileges,
and refuses a signup that would claim the configured platform-owner workspace.
Inactive accounts and suspended workspaces cannot be reactivated by signup.
A same-email conflict is refused, not linked automatically. The Google identity
is obtained from Google's userinfo endpoint over TLS; no live-provider test has
been performed.

## Existing connection surfaces

The existing `/settings/gmail/credentials`, `/settings/gmail/connect`,
`/settings/gmail/callback`, `/settings/gmail/test`, `/settings/gmail/sync`,
`/settings/gmail/backfill` and `/settings/gmail/disconnect` routes operate on
the authenticated organization's existing `organization_mail_connections`
record. Mutation routes require administrator access and CSRF; OAuth state is
bound to browser, session, user and organization. Consult the route handlers
and `docs/tenant-isolation-and-operations.md` for the current view models and
limitations. This branch does **not** add the proposed
`/settings/connections/*` routes; Agent 2 must not target them as implemented.

There is not yet a verified replacement for the legacy customer-entered OAuth
client configuration, provider profile and granted-scope verification or
durable cross-process sync leases/checkpoints. The former WIP implementation
conflicted with the newer shared-tenant architecture and has been removed from
the candidate, not silently treated as complete.

A delivery-intent/attempt ledger and uncertain-send review workflow now exist:
every outbound send (staff templates, draft approvals, compose, pipeline
auto-send, follow-up rungs) records an intent row in `delivery_attempts` before
the provider call, keyed by a stable idempotency key (`draft:<outboxId>`,
`auto:<org>:<messageId>`, `followup:<org>:<case>:rung-<n>`, or a timestamp key
for manual sends). A provider acceptance records the provider message/thread
ids; a definitive refusal releases the send for retry with a new key suffix; an
acceptance-unknown outcome (timeout, dropped connection, provider 5xx) is
`held_ambiguous` — the draft claim is kept, the case is held, every send path
for the case refuses to resend, and staff with the “Record outcome” permission
resolve the attempt as delivered or not delivered (`POST
/case/:id/delivery-attempt/:attemptId/resolve`, audit
`delivery_attempt_reconciled`). See `test/delivery-ledger.test.ts`.

Limits of this ledger (deliberate): it is a per-attempt intent/evidence record,
not a provider idempotency guarantee (the RFC 5322 Message-ID is evidence, not
deduplication; Gmail has no send idempotency key). There is no automatic
reconciliation of stale `held_ambiguous` attempts, no automatic resend after an
accepted reconciliation, and `delivery_attempts` is excluded from workspace
export and retention archive shapes. A provider acceptance does not prove
recipient delivery; mock output is not live-provider evidence.

## Agent 1 → Agent 3 delivery handoff (implemented)

Agent 1 does not add a sender, Gmail MIME path, delivery dispatcher, delivery
intent, final approval or rejection. AI-generated reply text enters the system
only through the existing `outbox` table as:

- `mode='queued'`, `needs_approval=1`, `claimed_at=NULL`;
- `source_ai_operation_id=<AiGateway operation UUID>` and
  `source_workflow_version_id=<active immutable version id or NULL>`;
- `to_address` copied by code from the tenant-owned `applicants.email_address`;
- `subject` from the rendered tenant-owned template; plain-text sanitized body;
- `template_key` remains a tenant-owned key for existing pack attachment behavior.

`GET /case/:id` and `POST /case/:id/draft` remain the human review/release
surfaces. Agent 3 may add delivery-intent/outbox columns but must preserve the
source columns above and recheck suspension, sender health, `needs_approval`,
`approve_automation`, claimed-draft lease, internal-note markers and template
auto-send gates at send time. On workflow activation, deactivation or rollback,
Agent 1 resets unsent AI drafts to `needs_approval=1`, clears `claimed_at` and
audits `workflow_policy_changed_held_draft`; Agent 3's delivery worker must treat
that as a hold, never a send authorization. No provider outcome or model
confidence creates a delivery intent or final case outcome. This is a mergeable
contract, not a record that Agent 3 has accepted it.

## Migration and rollback

`PRAGMA user_version` remains **4**. Agent 1's guarded additive migration runs
on every boot and creates `workflow_active_versions`, `ai_deferred_inputs`,
new nullable `ai_task_queue` recovery columns, `workflow_rules.source_workflow_version_id`,
`outbox.source_ai_operation_id`, `outbox.source_workflow_version_id` and their
indexes. Fresh and existing databases receive the same shape; existing rows keep
`NULL` source columns. Schema version 4 also includes the earlier OAuth-purpose
migration and explicit per-connection last-attempt and last-success sync
timestamps. On upgrade it backfills attempt evidence from legacy `last_sync_at`
and infers a success timestamp only where no legacy sync error was recorded;
the global Gmail sync settings were already retired by the prior migration.
Private CLI readiness now reads organization connection rows and does not let
legacy global settings mask tenant health.

Before deployment, back up the database and its external secrets key. To roll
back, restore the pre-upgrade backup with its matching application version;
decrementing `user_version` does not reverse a migration. Purge
`ai_deferred_inputs` on rollback because the old build does not understand its
retention rule. No production migration was performed.

## Release coordination and explicit gaps (reviewed 2026-12-12)

The runtime grant and billing assignment are still separate stores. Current callers do not establish one authoritative lifecycle operation across credentials save, OAuth callback, test, sync/backfill, environment adoption, disconnect and address replacement. `getPlanUsage` currently counts active billing assignment rows; this is not evidence that each row represents a usable, scope-verified grant. Do not enable paid mailbox enforcement on this basis.

Proposed semantics for owner/Agent2 decision only: a usable, connected authorization counts until explicit disconnect; a transient provider failure or organization suspension does not free a slot. Still requires explicit policy for incomplete credentials, missing required scope, explicit pause/disabled state, address replacement, token revocation and reconnect. No authorization may be inferred from a legacy row or another organization. A rejected callback must not create a grant; address replacement must not silently leave two billable active assignments. Environment adoption must be tenant-explicit and transactional with any assignment once a policy is approved.

The invariant command remains read-only. Do not perform manual table edits as reconciliation: the uncertain-send resolution route is the authorized, audited path (permission-gated, one resolution per attempt, transactionally gated by the attempt’s state). A dry-run/authorized reconciliation of provider *billing* state still needs conflicts-to-hold, operator authorization, backup, audit record, transaction/idempotency and rollback before use; diagnostic output must never trigger customer financial changes.

See [release matrix and controlled acceptance protocol](release-matrix-2026-12-12.md). Agent1/Agent2 reviewed SHAs were not available for this candidate; no merge is represented here.

## Remaining verification

Agent 1 added real Chromium browser flows with a clearly labelled FAKE
PROVIDER: creating an approval-only AI draft and explicitly activating an
immutable workflow version through the UI. Those flows prove wiring and
human-only release gates; they do not prove live mail delivery, model accuracy
or provider quality. The compiled server was also booted in mock mode with AI
off, and `node dist/src/cli/ai-worker.js -- --once` reported
`policy_not_configured; no provider work`.

Gmail's restricted-scope verification and potential security assessment,
consent audience, Testing-mode refresh-token expiry, canonical callback URL,
cookies, key recovery and live-provider evidence for the delivery-intent
ledger and uncertain-send review remain Agent 3 work and must be assessed
privately by the operator before any live
deployment. Live Google/Groq/Gemini validation remains **BLOCKED** without
privately configured credentials, approved data-processing terms and an
explicitly authorized spend budget and controlled recipients.
