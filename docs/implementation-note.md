# Activation work — incomplete implementation and verification

Base: `4e4c954eddef47114ccab7bba97d451bce14d42f`; working branch
`arena/4004a45e-project-aa`. This is an unfinished candidate, **not safe to
deploy or use with real mail**. No live provider calls or charges were made.
`IMPLEMENTATION-DESIGN.md` was not present in the checkout or the searched
workspace locations.

## What exists

- Mock-tested Google signup creates a new organization, admin, starter
  templates and subscription in a transaction; returning Google subjects do
  not create a second workspace. Existing password hashing/sessions remain.
- Schema v3 introduces connection and delivery tables, an operator flag, and
  OAuth transaction fields. Legacy shared-connection ownership is marked only
  for an unambiguous matching inbound address. Unknown ownership is held.
- Versioned AES-GCM token envelope and a per-organization registry exist.
  Delivery work adds a ledger, loop detection, a lease and an uncertain state;
  mock outcomes are held instead of recorded as provider acceptance. Stale
  sending leases are never automatically resent.
- Existing global Gmail routes now require a platform operator. This is NOT a
  complete isolation fix: other global configuration paths and global settings
  views still need review and customer-safe tenant scoping.

## Blocking gaps

- The organization-owned Gmail OAuth/connect/test/sync/disconnect UI and
  callback routes in the contract are **not implemented**. Customers cannot
  yet connect an inbox. Existing global settings screens must not be confused
  with these proposed routes. No private operator setup instructions should be
  used to validate this unfinished flow.
- Existing signup and settings surfaces have not been fully audited for tenant
  isolation. OAuth state currently binds browser and user, not the specific
  session. Gmail scope/profile/refresh-token handling is not integrated.
- Sync locking is process-local, not a durable cross-process job lease. The
  checkpoint is not a provider cursor and failure recovery is incomplete.
  Manual non-draft decision keys are not stable across retries; review paths,
  durable background dispatch and full disconnection/revocation handling are
  not finished. Held intent retry and UI messaging require more work. Do not
  use the candidate to send external mail.
- Legacy global settings and send paths, policy gates, revocation, suspension,
  mailbox ownership and all two-organization journeys require end-to-end tests.
  Chromium integrated mock-provider journeys have not been run.
- Actual Google validation is **BLOCKED**: no privately configured credentials
  or authorized controlled recipients. HTTP 200 would demonstrate provider
  acceptance, not recipient delivery. Restricted-scope verification/security
  assessment and Testing-mode refresh-token expiry require review before live
  deployment; approval cannot be inherited from any upstream project.

## Verification (local only)

- `npm run typecheck`: passed at the recorded checkpoint.
- `npm run build`: passed; compiled mock server booted with a temporary empty
  database. `/healthz` returned 200 with `{"ok":true}`; `/setup` returned 200.
- `npm test`: 944 passed, 18 failed, 1 skipped (963 total); many older tests
  expect mock senders to count as genuinely sent. Assertions were not weakened.
  See the failing test list in the local run output; regressions still require
  investigation before integration.
- `npm run eval:synthetic`: 100/100 synthetic, 30/30 holdout; synthetic only.
- `npm run simulate`: 409/409 checks, 26 scenarios; mock only.
- `npm run stress`: 1000/1000 generated cases; mock only.
- `npx vitest run test/delivery-ledger.test.ts test/google-auth.test.ts test/fresh-boot-migration.test.ts test/ppr-p07-migration.test.ts`: 28 passed. This is not end-to-end provider evidence.
- `npm ci` failed in this sandbox because nodejs.org headers and canvas system
  build dependencies were unavailable. Local verification used
  `npm ci --ignore-scripts` followed by `npm_config_nodedir=/usr/local npm
  rebuild better-sqlite3 esbuild sharp`; canvas was not rebuilt.

Back up the entire database and external keys before any future migration.
Rollback is by restoring the **pre-migration backup and matching application
version**, not by merely decrementing SQLite user_version; the new schema and
new data cannot safely be used by the old application. Key rotation tooling
and key recovery procedures remain unfinished. Never put keys in source control
or chat. No production migration has been run.
