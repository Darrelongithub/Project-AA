# Historical activation merge reconciliation note

This is a historical report for the merge candidate described below, not the current release status. Current changes and verification must be checked against the active branch and its tests.

Base for that branch was `4e4c954eddef47114ccab7bba97d451bce14d42f`.
The conflict resolution incorporates `main` at `e5985ed` and preserves its
newer per-organization connection, session-bound OAuth state, suspension,
platform-permission, secret encryption, intake-hold and backup work. The
incompatible, unfinished alternate connection registry/dispatcher and their
unintegrated tests were removed from the candidate; they remain in the earlier
WIP commit's history and are **not** claimed as delivered.

This candidate ports Google signup onto the existing identity and tenant
model. Google signup creates an organization, customer admin, initial billing
record, templates and session transactionally; repeated signup for an existing
subject returns its workspace. Existing legacy scrypt credentials are unchanged.
An inactive identity or suspended workspace is refused, and an identity cannot
claim a configured platform-owner tenant through public signup. The v3 schema
migration widens the OAuth purpose constraint while preserving session binding.

Existing connection code and its tests come from `main`; this merge does not
complete the originally requested operator-only OAuth client, profile and scope
verification, durable cross-process sync jobs, transactional send-intent
ledger, uncertain-send reconciliation, or browser mock-provider journeys.
Neither a successful test suite nor this conflict resolution establishes that
the entire original request is complete. Live Google validation remains
**BLOCKED** without privately configured operator credentials and authorized
controlled recipients. No production migration, external mail or charge was
initiated.

## Local verification of reconciled candidate

- `npm run typecheck`: passed.
- `npm test`: 1044 passed, 1 skipped (Chromium executable unavailable), 0 failed.
- `npm run build`: passed; the compiled mock server booted in restore-drill
  mode. `/healthz` and `/setup` returned HTTP 200; `/signup` returned 503 as
  expected without Google credentials. No polling, sends or billing ran.
- `npm run eval:synthetic`: 100/100 synthetic, 30/30 holdout; synthetic only.
- `npm run simulate`: 409/409 checks in 26 scenarios; mock only.
- `npm run stress`: 1000/1000 generated cases; mock only.
- Focused signup, migration, tenant-isolation, two-organization mailbox and
  suspension tests: 63 passed before the additional migration regression tests.
  A subsequent focused run including those regressions: 32 passed.

The full-suite result above predates the additional signup migration tests in
`test/signup-migration.test.ts`; see the PR check results for the final run.
In this sandbox, dependency installation required `npm ci --ignore-scripts`
then `npm_config_nodedir=/usr/local npm rebuild better-sqlite3 esbuild sharp`:
canvas system build dependencies were unavailable. Never use this shortcut as
a deployment instruction.

Before any future migration, back up the database and external secrets keys.
Rollback requires restoring the pre-upgrade backup and matching application
version; merely changing SQLite `user_version` is not a rollback. Consult
`docs/deploy-recipe.md` and `docs/tenant-isolation-and-operations.md` for the
existing key, backup and tenant handling.
