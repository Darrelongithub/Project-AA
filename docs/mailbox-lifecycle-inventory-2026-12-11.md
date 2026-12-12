# Mailbox lifecycle and registry inventory — 2026-12-11

**Source baseline:** `2ba64b62972bd09865845bf758000d3e5197086c` on `arena/a615c795-project-aa`. The repair in this working tree is not committed; this inventory records source behavior and local checks, not a customer incident reproduction. No live Google call was made.

## Current lifecycle facts from handlers

| Operation | Runtime connection (`organization_mail_connections`) | Billing assignment (`organization_mailbox_connections`) |
|---|---|---|
| Save credentials | `/settings/gmail/credentials` writes this organization’s row, retaining omitted secret values; increments generation. | No assignment is written by save alone. |
| Connect initiation | `/settings/gmail/connect` checks capacity and creates browser/session/org-bound OAuth state. It does not make provider calls or create authorization. | No row is reserved at initiation. |
| OAuth denial/state refusal | Refused/denied flows do not update the runtime grant. Missing refresh token returns before a successful connect write. Provider scopes/profile are not independently verified here. | No new assignment from these failure paths. |
| OAuth success | Callback exchanges code and writes refresh token for the session’s organization; OAuth exchange failure is audited without logging token material. | Assignment is recorded before saving the returned grant; if the runtime save throws, a newly activated assignment is deactivated. Existing rows remain. |
| Connection test | A provider listing call is made only after explicit admin action; result records per-connection attempt/success/error. | Assignment is recorded only after a successful test. |
| Manual sync/backfill | Per-organization sync uses its connection and records result on that connection. | The action can record/activate assignment before the provider operation returns, so failure may leave active usage. |
| Address replacement/reconnect | Saving a different address updates the single runtime row for the organization; reconnect increments generation. | The previous address assignment is not automatically retired; later connect/test/sync/backfill may add the new address. |
| Explicit disconnect | Clears refresh token/client secret, marks runtime connection disabled and preserves its row/address for status. | Deactivates all assignment rows for the organization. |
| Suspension | Intake pipeline skips suspended organizations; the runtime connection row is retained. Suspension is not equivalent to explicit disconnect. | Suspension does not deactivate the usage assignment. |
| Environment fallback | Serve/ingest can adopt a complete environment mailbox into the first organization when that organization lacks a connection. Environment OAuth client secret may also fill a missing per-connection secret. | CLI adoption does not itself create a billing assignment. It is not evidence of a second tenant’s authorization. |
| Legacy migration | DB migration moves legacy global settings/secrets into the selected legacy owner’s connection and removes retired global Gmail sync settings. Schema v4 conservatively backfills last attempt and only infers last success where old error state is empty. | Legacy mailbox assignment is not automatically proven by runtime state. |

## Billing allowance decision still required

The implementation does not yet enforce a single definition such as “usable connected authorization consumes allowance until explicit disconnect.” The source shows multiple paths and the two registries can drift. No inconsistent tenant counts have been reproduced from a live database. Before enabling mailbox allowance enforcement, an owner must approve treatment of failed consent, missing scopes/refresh token, transient provider outage, explicit pause/disabled state, suspension, reconnect/address replacement and manual sync/backfill. Do not auto-activate connections to reconcile data.

`npm run mailbox:invariants -- --organization-id=<id>` is read-only (SQLite read-only handle; no provider calls). It reports missing/stale/duplicate/address-mismatched active assignment rows, prints no credentials/tokens, and compares addresses by trim/case only. It does not infer aliases, update tables, or authorize billing. There is no dry-run reconciliation/backup/audit/rollback tool yet.

## Health semantics implemented

Private `npm run readiness` examines each organization independently. A complete stored connection is not described as provider-verified. It reports attempt/success timestamps, sanitized error category, 60-second expected poll interval and 15-minute stale grace; missing, invalid and future timestamps cannot pass. A tenant’s API/web-form selection is evaluated only for that tenant. Suspended, disabled, API-only and no-intake states are separate. `/healthz` remains minimal. Pending/backoff state is not stored and therefore is reported as unavailable, not inferred.

Local test coverage includes both A-healthy/B-stale and A-stale/B-healthy, isolated provider errors, missing/future evidence, API-only tenant with a broken mailbox in another tenant, suspended/disabled states, environment-only legacy config, conservative legacy DB timestamp migration, and invariant-checker non-mutation. It does not replace browser, provider, migration interruption recovery, or paid-semantics approval.
