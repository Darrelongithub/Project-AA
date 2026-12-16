# Mailbox lifecycle contract and sync — read-only bug hunt

**Branch:** `arena/b912d828-project-aa` · **Base:** `95f11f93278bce587a077edaa83de76bc3f8996d` · **Date:** 2026-12-16 UTC.

**Main movement:** the local `main`/`origin/main` was `d3f3d9a` at session start (already ahead of the base, adding `test/mock-mode-fail-closed.test.ts`). During the hunt the remote advanced again to `1fb0893ba133547543ba312299aa5d375d6a4de8` (PR #41, KES 20,000 subscription/terms work); final `git ls-remote origin refs/heads/main` still returned `1fb0893`. Those changes are outside the mailbox lifecycle/sync hunt area. All work stayed on the named working branch; no branch switch, commit, push, fix, or `src/` edit was made.

**Constraints observed:** synthetic credentials and local sandbox patterns only. Google OAuth/tokeninfo/revoke endpoints were intercepted by an in-process `fetch` stub; Gmail API calls were injected fake clients. No real Gmail/OAuth call, live mailbox, or real credential was used. SQLite databases were in-memory or scratch files.

**Owner-approved contract:** `docs/mailbox-lifecycle.md` and `src/ingestion/connections.ts:54-64`: connected=1, pause=1, outage=1, suspension=1, revoked-before-confirmation=1, `invalid_grant`/confirmed revoke=0, replace=1, disconnect=0, incomplete/no refresh token=0.

**Reproductions:**
- `npx tsx scratch/bug-hunt-core.ts > scratch/core-output.txt`
- `npx tsx scratch/bug-hunt-web.ts > scratch/web-output.txt`
- `npx tsx scratch/restart-midpoll.ts`
- `npx tsx scratch/migration-probe.ts`

**Baseline gates:** `npm run typecheck` clean; `npx vitest run --reporter=dot` clean: 138 files / 1197 passed / 2 skipped. Relevant existing lifecycle tests also passed. `git diff --name-only` is empty; only untracked `scratch/` files exist.

---

## Findings

### F-01 — P1 · Confirmed — A stale poll’s `invalid_grant` invalidates newer credentials
**Exact sequence:** connect org A with `old-token` (generation 1) and org B; start a poll for A whose `listRecentMessageIds()` blocks; reconnect A with `new-token` (generation 2, counted 1); release the stale poll with `invalid_grant`.

**Output (`STALE_POLL_INVALIDATES_NEW_GRANT`):**
```text
oldGeneration=1; newGenerationAfterReconnect=2;
afterReconnect {lifecycle:"connected", counted:1, token:"new-token"}
pollError "invalid_grant"
after {lifecycle:"needs_reconnect", reason:"invalid_grant_confirmed", disabled:"1",
       counted:0, invariant:0, issues:[], lastError:"", generation:3}
bUntouched:true
```
The generation guard protects `recordMailSync` (`src/db/repo.ts:2838-2863`) and the stale error write is correctly ignored, but `src/ingestion/connections.ts:348-351` calls `transitionMailboxConnection(..., "revoke_confirmed")` without comparing the poll’s generation to the current row. The newer connected grant is therefore marked `needs_reconnect`, its billing slot is released, and the stale poll advances the generation again. This violates connected=1 and the documented stale-credential guard.

### F-02 — P1 · Confirmed — `invalid_grant` observed while fetching one message is swallowed
**Exact sequence:** connect a counted mailbox; have `listRecentMessageIds()` return `m-revoked`; have `fetchEmail("m-revoked")` throw `invalid_grant`; run five polls.

**Output (`PER_MESSAGE_INVALID_GRANT`):** every pass had `pollError:null`, `processed:0`, `lifecycle:"connected"`, `counted:1`, `lastError:""`; dead-letter attempts rose to 5 and the message was parked. No `needs_reconnect`, no slot release, no `last_sync_error`.

`src/ingestion/index.ts:67-86` catches every per-message fetch failure as a dead-letter and continues. `ingestNewEmails` then returns successfully, so `src/ingestion/connections.ts:339-359` records a successful sync and never calls `classifyGmailError` (`src/ingestion/gmailClient.ts:44-69`). The same failure at `listRecentMessageIds` is handled correctly; the per-message path is the gap. Owner table: `invalid_grant` observed → 0 and reconnect required.

### F-03 — P1 · Confirmed — Cross-tenant adoption after an unverified same-org replacement
**Exact sequence (real HTTP routes):** org A `POST /settings/gmail/credentials` with `manual-a@example.test` / `manual-token-a`; org A saves different address/token; org B `POST /settings/gmail/credentials` with A’s original address/token.

**Output (`UNVERIFIED_MANUAL_ROUTE_ADOPTION`):**
```text
firstStatus=302; replaceStatus=302; adoptStatus=302
claimsAfterFirst=0; claimsAfterReplace=0
aAddress="manual-a2@example.test"; bAddress="manual-a@example.test"
bTokenPresent=true; bLifecycle="needs_verification"; crossTenantAudit=0
```
A control with A explicitly disconnected stored claims and rejected B (`DISCONNECT_CLAIM_CONTROL`: `disconnectRejected:true, bRow:false`). Claims are only stored for a row already `connected` or the new `connected` state (`src/db/repo.ts:2793-2800`); live-row checks (`src/db/repo.ts:2743-2755`) cannot see A’s replaced credentials; disconnect does store claims (`src/db/repo.ts:2821-2824`). The manual-save route is `src/web/server.ts:3059-3077`. The same repository method backs the OAuth callback, so the ownership hole is not manual-save-specific.

### F-04 — P1 · Confirmed — One tenant’s unreadable credential blocks every tenant’s poll
**Exact sequence:** connect org A and B; give B a pre-existing `last_sync_error`; replace A’s encrypted `refresh_token` with an invalid ciphertext; call `syncAllMailboxes`.

**Output (`ONE_CORRUPTED_CREDENTIAL_BLOCKS_ALL_POLLS`):**
```text
syncAllError "Stored secret was encrypted with a different SECRETS_ENCRYPTION_KEY"
results null; bUnchangedBeforeIsolatedPoll true; bErrorBeforeIsolatedPoll "pre-existing B error"
isolatedB {ran:true, error:null, lastError:""}
```
`syncAllMailboxes` calls `repo.listMailConnections()` before per-tenant concurrency (`src/ingestion/connections.ts:367-384`), and that method decrypts all rows in one map (`src/db/repo.ts:2665-2668`, `openSecret` at `src/db/repo.ts:154-158`). One bad row throws before any tenant is polled; B is not polled and retains its error. A direct B-only poll succeeds, proving the failure is global list decryption rather than B’s mailbox. Normal transient A failure was isolated correctly (see checked-clean).

### F-05 — P1 · Confirmed — Environment/direct credential save auto-counts an unverified, scope-less grant
**Exact sequence:** call `repo.saveMailConnection` with complete synthetic credentials and no lifecycle/scopes/verified time, matching `src/cli/serve.ts:54-64` and `src/cli/ingest.ts:43-52`.

**Output (`DIRECT_SAVE_UNVERIFIED`):**
```text
lifecycle "connected"; reason "verification_required"; scopes ""; verifiedAt null
countedUsage 1; invariantCount 1; invariantIssues [];
activeAssignments ["env-adopted@example.test"]
connectionIsConnected true; credentialsPresent true
```
The same credentials through `manual_save` produced `needs_verification`, counted 0 (`MANUAL_SAVE_SAME_CREDENTIALS`). `src/db/repo.ts:2723-2725` promotes a fresh complete row to `connected` solely from credential presence. `mailboxConnectionIsCounted` (`src/ingestion/connections.ts:66-69`), `getPlanUsage` (`src/billing/usage.ts:33`) and the invariant (`src/ops/mailboxInvariant.ts:33`) then treat it as a counted, usable connection despite no provider profile, scope set, or verification time.

### F-06 — P1 · Confirmed — Legacy env-secret connection loses its counted slot on migration
**Exact sequence:** create a real pre-lifecycle-shaped row with address/client id/refresh token but no stored client secret; supply `GOOGLE_CLIENT_SECRET` in the environment; verify counted=1; drop the lifecycle/scope/attempt columns, set `user_version=3`, reopen through `openDb`.

**Output (`MIGRATION_ENV_SECRET`):**
```text
before 1
afterCounted 0; lifecycle "needs_verification"; reason "incomplete_legacy_connection"
invariant 0; issues []; assignments []; connectionIsConnected false
```
`src/db/db.ts:1157-1169` treats a legacy row as complete only when `trim(client_secret)<>''`; it ignores the same environment client-secret fallback used by `mailboxConnectionIsCounted` and `connectionCredentials` (`src/ingestion/connections.ts:66-69,172-183`). The compatibility assignment is deactivated and polling stops after upgrade.

### F-07 — P1 · Confirmed — Hard restart between claim and completion silently loses a message
**Exact sequence:** file DB; child process calls `repo.claimProcessed("m-crash", ..., 1)` and exits immediately (the durable state after `src/pipeline/index.ts:180-183` but before a crash can reach `unmarkProcessed` at `src/pipeline/index.ts:199-203`); parent reopens through `openDb` and polls with `m-crash`.

**Output (`scratch/restart-midpoll.ts`):**
```text
CHILD {"claimed":true,"isProcessed":true}
RESTART_MID_POLL before {isProcessedAfterRestart:true, applicants:0, deadLetters:0}
sync {ran:true, error:null, reportedProcessed:0}
after {applicants:0, emails:0, processedRows:1}
```
`processed_emails` has no lease/timestamp (`src/db/db.ts:346-352`), and boot does not reconcile claims. `src/db/repo.ts:3419-3430` only unmarks on an in-process exception. A hard crash/OOM/SIGKILL leaves the claim, so all later polls skip the message; no case, email, or dead-letter records it.

### F-08 — P2 · Confirmed — Backfill bookkeeping is write-only and not generation-guarded
**Exact sequence:** call `backfillOrganizationMailbox` for 90, 90, 30 days with an injected client recording lookbacks; then start a 365-day backfill under generation 1, reconnect with a new token while it is in flight, and let it complete.

**Output:**
```text
BACKFILL_REPEAT_BOOKKEEPING lookbacks [90,90,30], calls [
 {days:90,ran:true,error:null,backfillThroughDays:90},
 {days:90,ran:true,error:null,backfillThroughDays:90},
 {days:30,ran:true,error:null,backfillThroughDays:90}]
STALE_BACKFILL_BOOKKEEPING oldGen 1, newGen 2, resultError null,
 token "new-token", backfillThroughDays 365, generationAfter 2
```
`src/ingestion/connections.ts:393-404` records the deepest window but never reads `backfill_through_days`; `src/db/repo.ts:2867-2870` has no generation parameter. A repository-wide search found no reader other than the interface/schema. Repeats still perform deep provider listings (message dedupe still prevents duplicate cases), and a stale old-grant pass can mark the new grant as having completed a 365-day backfill.

### F-09 — P2 · Confirmed — Stale successful “Test connection” clears an error on a newer generation
**Exact sequence:** connect with `old-token` (generation 1); record a pre-existing outage; start `POST /settings/gmail/test` whose injected test blocks; reconnect with `new-token` (generation 2); release the stale test as successful.

**Output (`STALE_CONNECTION_TEST_CLEARS_NEW_GENERATION`):**
```text
oldGen 1; newGen 2; testCalls 1
errorBeforeRelease "pre-existing outage on old grant"
errorAfter ""; lastSuccessAt "2026-12-16T09:39:02.245Z"
token "new-token"; generationAfter 2
```
`src/web/server.ts:3274` reads the *current* generation after the test instead of the generation captured at `src/web/server.ts:3241`. The stale old-grant result therefore bypasses the guard in `src/db/repo.ts:2838-2863`, clears the newer connection’s error, and stamps a successful sync time even though no poll under the new grant occurred.

### F-10 — P2 · Confirmed — Complete unverified manual credentials are displayed as live/connected
**Exact sequence:** `POST /settings/gmail/credentials` with all four credential fields; `GET /settings`; `POST /settings/gmail/sync`.

**Output (`MANUAL_UNVERIFIED_UI`):**
```text
lifecycle "needs_verification"; counted 0
pageSaysConnectedLiveSorting true; pageSaysSignedInAs true; pageOffersSyncNow true
syncRouteMessage "Google verification is required before syncing this mailbox."
syncCalls []; invariantIssues []
```
`src/web/pages.ts:2506` derives `connected` from credential presence and `disabled` only; it ignores `lifecycle_state`. The card renders the connected badge/controls at `src/web/pages.ts:2530-2532,2577-2583`, while the route refuses to sync at `src/web/server.ts:3314`. Billing/invariant correctly say 0.

### F-11 — P2 · Confirmed — Remote revoke failure is not surfaced in the disconnect response
**Exact sequence:** connect A and B; stub `https://oauth2.googleapis.com/revoke` to return HTTP 500; `POST /settings/gmail/disconnect` as B.

**Output (`REMOTE_REVOKE_FAILURE`):**
```text
redirect "Gmail disconnected for this organization — local credentials were removed and its mailbox slot was released."
b {lifecycle:"disconnected", tokenPresent:false, counted:0, invariant:0, issues:[]}
aUntouched true; aCounted 1
audits {remoteFailed:1, disconnected:1}; externalCalls ["https://oauth2.googleapis.com/revoke"]
```
Local state is correct: credentials cleared, slot released, mirror clean, A untouched. However `src/web/server.ts:3283-3303` only writes an audit event on provider failure and always redirects with the ordinary success message; the administrator is not told the remote token may still be valid.

### F-12 — P2 · Confirmed — `needs_reconnect` is mislabeled on Sync now and Backfill
**Exact sequence:** record a safe revoked-grant error, transition to `needs_reconnect`, then call test/sync/backfill routes with injected handlers.

**Output (`NEEDS_RECONNECT_SURFACING`):**
```text
state {lifecycle:"needs_reconnect", counted:0, invariant:0, issues:[]}
pageSaysReconnectRequired true; pageSaysNotConnected true; pageShowsLastSyncError true
testMessage "Not connected: Google authorization needs reconnecting. This mailbox no longer holds a counted slot."
syncMessage "Google verification is required before syncing this mailbox."
backfillMessage "Google verification is required before backfilling this mailbox."
testCalls []; syncCalls []; backfillCalls []
```
Settings and Test connection surface the state correctly (`src/web/pages.ts:2535-2537,2587`; `src/web/server.ts:3250-3253`). `src/web/server.ts:3314` and `src/web/server.ts:3339-3341` use the generic verification message for every non-connected lifecycle, including confirmed revocation.

### F-13 — P2 · Confirmed — Scope-verification outage is reported as scope denial
**Exact sequence:** org B OAuth callback with tokeninfo returning HTTP 500 and a synthetic complete token response.

**Output (`OAUTH_TOKENINFO_UNAVAILABLE`):** redirect `"Google did not grant both required permissions…"`; `gmail_connect_rejected_scope` audit 1; B row unchanged, counted 0, invariant clean; no provider state saved. `src/web/server.ts:3189-3191` merges `!infoResponse.ok` with a genuine missing-scope response. State safety is clean, but operator diagnosis and audit classification are wrong.

### F-14 — P2 · Suspected — Lifecycle authority’s own capacity guard is inert
`src/ingestion/connections.ts:106-109` checks `SUBSCRIPTION_PLAN.limits.mailboxConnections < 1`; `src/billing/plans.ts:12` fixes that limit at 1, so the condition can never be true. Route-level `assertMailboxConnectionCapacity` preflights connect/callback in the tested flows, and no production caller bypassing it was found. Flagged as suspected because the documented single lifecycle authority does not itself enforce a quota if another caller invokes `connect`/`replace_address` directly.

### F-15 — P2 · Suspected — Direct `lookbackDays` option bypasses clamping
`resolveLookbackDays` correctly clamps organization settings (`src/ingestion/sync.ts:29-33`), but `src/ingestion/connections.ts:333-337` uses `opts.lookbackDays` verbatim. A direct programmatic call recorded `[0,-1,9999,null]` passed to the Gmail client (`LOOKBACK_EDGES`; `null` is `NaN` serialized by JSON). Production routes only pass `BACKFILL_WINDOWS` values (`src/web/server.ts:3330-3334`) or the resolved value; no user-facing path was found, hence Suspected.

---

## Checked clean

- **Owner counting table, linear lifecycle:** connect=1; reconnect same address=1; replace=1; pause=1; resume=1; transient outage=1; suspension=1; suspension lifted=1; revoked-before-confirmation=1; `revoke_confirmed`=0; reconnect after `needs_reconnect`=1; disconnect=0; incomplete manual save=0. `getPlanUsage`, `inspectMailboxInvariants.countedUsage`, and `issues=[]` agreed after every one of the 13 steps (`COUNTING_SEQUENCE`).
- **Billing/mirror invariant after transitions:** no missing/stale/duplicate/mismatched active assignment after connect, reconnect, replace, pause/resume, outage, suspension, confirmed revoke, disconnect, reconnect, or incomplete save.
- **`invalid_grant` observed at mailbox listing or Test connection:** sync path set `needs_reconnect`/`invalid_grant_confirmed`, counted 0, invariant clean, B byte-for-byte untouched; test route did the same with the sanitized error and B counted 1 (`INVALID_GRANT_IN_TEST_ROUTE`).
- **Needs-reconnect state fundamentals:** settings page says “Google authorization — reconnect required” and “not connected”; Test connection says reconnect required and releases the slot; counted/invariant are 0 with no active assignment.
- **Revoke-on-disconnect local correctness:** HTTP 500 remote revoke still cleared local credentials, set `disconnected`, released slot, left A untouched, and produced a clean invariant; audit recorded both `gmail_remote_revoke_failed` and `gmail_disconnected`.
- **OAuth cross-tenant/profile/scope refusals:** verified profile address bound to A, refresh token bound to A with a different profile address, A disconnected then same address/token presented, scope-deficient grant, and tokeninfo failure all saved nothing in B, left A’s token unchanged, kept A counted 1 / B counted 0, and left invariants clean. Profile/address bound cases produced the cross-tenant audit; scope cases produced the scope audit.
- **Profile-address mismatch with unbound verified address:** callback stored the verified profile address, exact granted scopes and verification time; B counted 1, invariant clean, A untouched.
- **Duplicate replay:** the same message id twice in one listing plus a replay poll produced one `processed_emails` row and one pipeline result; second poll processed 0.
- **Same message id in two tenants:** one processed row per organization; one tenant did not suppress the other (`SAME_MESSAGE_TWO_TENANTS`).
- **Two concurrent polls, shared lock:** one `ran:true`, one `ran:false`; one processed claim.
- **Two concurrent polls, independent locks (two-process analogue):** both ran, but atomic `claimProcessed` left one processed row; no duplicate pipeline claim.
- **Normal cross-tenant transient failure:** A’s outage recorded only A’s `last_sync_error`; B’s pre-existing error stayed unchanged when B was not polled. In `syncAllMailboxes`, B’s own successful poll cleared its own error while A’s error remained; counts stayed 1/1 and invariants were clean.
- **Backfill state safety:** repeated/deep windows did not create duplicate processed rows or duplicate assignments; only the bookkeeping/API-repeat behavior in F-08 is defective.
- **Lookback setting edges:** `0→1`, `-10→1`, `99999→365`, `abc→14`, `1e3→365`, `0.4→1`, whitespace→14; one organization’s setting did not move another’s.
- **No P0 finding, no live provider call, no source edit.** `git diff --name-only` empty; only untracked `scratch/` reproduction/report files.
