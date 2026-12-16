# Read-only mailbox lifecycle bug hunt

Adds the finished bug-hunt report and local reproduction scripts/outputs. No source fix is included and `src/` is unchanged.

- Owner-approved counting contract was exercised across connect, reconnect, replace, pause/resume, outage, suspension, observed/confirmed revocation, disconnect and incomplete credentials.
- 7 P1 and 6 P2 confirmed findings, plus 2 P2 suspected findings, are documented with exact sequences and outputs.
- Cross-tenant adoption, OAuth profile/scope refusals, duplicate replay, concurrent polls, backfill bookkeeping, generation guards, revoke-on-disconnect and needs-reconnect surfacing were checked.
- All reproductions use synthetic credentials, local/in-memory SQLite, injected fake Gmail clients and an in-process Google endpoint stub. No live Gmail/OAuth call was made.
- `npm run typecheck` clean; full `npx vitest run` clean: 138 files / 1197 passed / 2 skipped.
- Branch base: `95f11f93278bce587a077edaa83de76bc3f8996d`. Remote `main` moved during the hunt to `1fb0893ba133547543ba312299aa5d375d6a4de8` (billing price/terms work, outside the mailbox hunt area).

See `docs/bug-hunts/mailbox-lifecycle-2026-12-16.md` for the complete report and `scratch/*-output.txt` for captured repro output.
