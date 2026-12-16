# Workspace mailbox lifecycle and billing authority

`src/ingestion/connections.ts` is the lifecycle authority. The runtime row in
`organization_mail_connections` carries the lifecycle state; billing usage is
derived from the same counted-state predicate. The legacy
`organization_mailbox_connections` table is maintained as a compatibility
mirror in the same transaction as each lifecycle transition and is checked by
`src/ops/mailboxInvariant.ts`.

## Approved counting table (owner-approved 2026-12-15)

| Condition | Counted mailbox slots |
| --- | ---: |
| Usable, authorized connection | 1 |
| Administrator-disabled pause | 1 (slot remains held) |
| Transient outage or synchronization failure | 1 |
| Organization suspension | 1 (suspension is read-only for mailbox lifecycle) |
| Revoked/invalid grant, before an invalid grant or explicit revoke is confirmed | 1 |
| `invalid_grant` observed, or explicit revoke confirmed | 0; reconnect is required |
| Address replacement within the same organization | 1 (the assignment is replaced) |
| Disconnect | 0 |
| Incomplete credentials or no refresh token | 0 |

`BILLING_ENFORCEMENT=observe` remains the default. Enforced capacity checks
use this same lifecycle predicate and allow an address replacement to reuse the
organization's existing slot. No pricing values are changed here.

## Transitions and data safety

`connect`, `reconnect`, `replace_address`, `pause`, `resume`, `disable`,
`revoke_confirmed`, `disconnect`, and manual credential save run as SQLite
IMMEDIATE transactions. Each transition is tenant-scoped, advances the
connection generation, records a secret-free audit event, and reconciles the
billing mirror before commit. Organization suspension does not mutate the
mailbox row. A stale in-flight synchronization cannot overwrite newer
credentials because the existing generation guard remains in force.

The OAuth callback now requires a refresh token and access token, reads the
actual `scope` field from Google's tokeninfo response, and calls
`GmailClient.getProfile()`. It stores the verified profile address (not the
administrator-entered address), the exact granted scope set and verification
time only after the profile and both required Gmail scopes have been checked.
A profile address or refresh token already bound to another organization is
rejected without saving credentials. Non-secret SHA-256 ownership fingerprints
persist after disconnect so a formerly bound refresh token cannot later be
adopted by another organization. Manual saves use the same ownership checks and
remain `needs_verification` until Google verification succeeds.

An observed `invalid_grant` marks the row `needs_reconnect`, maintains an audit
trail and releases its billing assignment. Explicit disconnect attempts
best-effort remote token revocation; local disconnect and slot release do not
depend on Google's response. Tokens and client secrets are never written to
logs or audit details.

## Migration and rollback

The migration adds lifecycle, scope and verification columns plus the
non-secret ownership-claims table. Existing legacy rows are conservatively
backfilled to `connected` when address, client ID, and refresh token are
present and either a stored client secret or the installation's
`GOOGLE_CLIENT_SECRET` / `GMAIL_OAUTH_CLIENT_SECRET` fallback is available;
incomplete rows become `needs_verification`. The compatibility billing mirror
is reconciled from the backfilled contract, and new rows do not get legacy
backfilled on later boots. Direct/environment credential saves do not establish
provider identity or scopes and therefore remain `needs_verification` until
Google verification succeeds.

The same additive migration adds `claimed_at` and `completed_at` to
`processed_emails`. Existing rows are backfilled as completed so their dedupe
behavior is preserved. New claims are completed only after the pipeline returns
successfully; unfinished claims older than the 30-minute lease are released at
the next mailbox poll, allowing a crashed worker's message to be retried. The
lease intentionally avoids racing a still-running short-lived worker; recovery
is not immediate on restart.

Rollback is a code revert; the additive columns/table are harmless and are not
destructive.

Tests use stubbed OAuth token/tokeninfo responses and an injected profile
verifier or local sandbox. No tests make live Gmail or OAuth calls.
