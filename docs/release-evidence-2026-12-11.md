# Release evidence — 2026-12-11

| Pin | Value |
|---|---|
| Active branch | `arena/a615c795-project-aa` |
| Source baseline commit | `2ba64b62972bd09865845bf758000d3e5197086c` |
| Candidate status | Working-tree changes are uncommitted; this baseline SHA is not an immutable release candidate SHA. Re-pin this matrix to the resulting commit before release. |
| Provider evidence | None. No live Google consent, mailbox read, Gmail send, recipient receipt, or production operation was run. |

| Gate | Status | Evidence / boundary |
|---|---|---|
| Implementation | **Implemented locally** | Private CLI readiness derives mailbox state from per-organization connection rows and per-connection sync timestamps. Schema v4 distinguishes last attempt from last successful sync; old `last_sync_at` values are migrated conservatively. Public `/healthz` is unchanged. |
| Local tests | **Passed locally** | `npm test`: 122 files, 1080 passed, 1 skipped (Chromium unavailable); focused readiness/migration/invariant suite passed; `npm run typecheck` and `npm run build` passed. Synthetic tests are not provider evidence. Compiled `dist/src/cli/readiness.js` ran against a temporary DB; the mailbox invariant CLI was also exercised against a temporary organization. |
| Browser journey | **Not run in this repair** | No new browser/operator journey was executed. Existing route tests are local HTTP tests, not a browser acceptance run. |
| Provider verified | **Not run** | No controlled Google mailbox or independent OAuth credentials were available/authorized in this task. |
| Billing semantics | **Blocked on owner decision** | Runtime authorization state and `organization_mailbox_connections` usage assignment can diverge. A read-only organization-scoped invariant checker is implemented; no dry-run reconciliation command exists. Do not enforce mailbox allowances based on an assumed paid-event definition. |
| Live two-tenant Gmail isolation | **Blocked** | Requires two controlled mailboxes/organizations and the separately authorized live acceptance procedure. |

Detailed handler-by-handler credential/assignment behavior is recorded in [`mailbox-lifecycle-inventory-2026-12-11.md`](mailbox-lifecycle-inventory-2026-12-11.md).

## Confirmed implementation and remaining gaps

- Runtime credential, pause and health state lives in `organization_mail_connections`, one row per organization. This does not prove provider-verified authorization.
- `organization_mailbox_connections` remains a separate billing assignment registry. CLI environment adoption writes runtime connection state but does not itself create a usage assignment. OAuth initiation does not reserve a usage row; callback success, successful connection test, manual sync and backfill can create/activate one. Sync/backfill do so before the provider operation succeeds. Explicit disconnect deactivates assignment rows; pause, provider error/revocation and suspension do not. Replacing an address can leave the prior active assignment. These are source-observed code paths, not a reproduced customer billing discrepancy.
- Readiness uses a 60-second expected poll interval and 15-minute stale grace. Missing, malformed or future timestamps cannot pass. Suspended/paused/API-only workspaces are reported distinctly. Pending/backoff is not persisted by the current connection schema. Detailed output is private CLI readiness; no detailed state was added to public health.
- Environment-only Gmail values are not treated as a tenant connection by readiness. Serve/ingest may adopt a complete environment mailbox into the first organization; that behavior does not create proof of another tenant's authorization.
- Provider profile identity and granted scopes are not independently verified by the OAuth callback; runtime token validity is only evidenced by a provider call/test/sync. The UI does not trigger a provider call merely by rendering.

## Live Gmail gate (not executed)

Operator setup must privately provide an isolated test organization, controlled test mailbox, canonical callback/origin, authorized OAuth client/scopes/audience/API configuration and controlled recipient. Keep automation off initially; verify consent, denied consent, mailbox identity/scopes, inbound sync and tenant attribution, manually approved send acceptance, Sent entry and independent recipient receipt separately, bounded automation, refresh/revocation/reconnect and idempotent recovery. A second organization/mailbox is required for live isolation. Never place secrets in chat, documentation, logs or test evidence. Revoke test grants and clean up only under the operator's approved policy.
