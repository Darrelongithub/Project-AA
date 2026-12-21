# Bug Hunt Ledger — Project-AA

Sustained multi-pass bug hunt against latest `main`. Findings are only recorded
once demonstrated with a failing repro (test-first) — hypotheses stay in the
review notes and are never counted.

## Session outcome (checkpoint)

| Item | Value |
| --- | --- |
| Starting commit | `b497e0cf6f5794f6a67fae649c6d2db334230ab8` |
| Final commits | `6ee53a4` (batch 1: BH-01…BH-05) → `a125e9f` (batch 2: BH-06) → `46e5dde` (ledger checkpoint) → `316a192` (batch 3: BH-07, BH-08) → `1845cc4` (ledger batch-3 outcome) → `4f02433` (batch 4: BH-09 + timing-safe CSRF hardening) → `0f37e31`/`4eea5f4` (batch 5: BH-10 attachment-meter sync freeze) → `61b442f` (batch 6: BH-11 360px header overflow + BH-12 identity-gate collision) |
| PR | #78 open against main — **not merged, no auto-merge** (https://github.com/Darrelongithub/Project-AA/pull/78) |
| Confirmed bugs | **12 distinct root causes** (BH-01 High, BH-02/03/05/07/08/10/11 Medium, BH-04/06/09/12 Low), each with a failing test written first (BH-11/BH-12: failing OR-3 spec / failing CI gate) |
| Test results | Baseline 169 files / 1544 passed / 4 skipped / 0 failed → final **171 files / 1562 passed / 0 skipped / 0 failed** with Chromium enabled (CI parity; browserless sandbox shows 1558 passed + 4 browser skips) (+18 new tests, 0 regressions); typecheck + build + eval:synthetic + simulate (409/409) + stress (1000/1000) + boot gate + audit + identity gate + whitespace all PASS |
| Skips / env limits | 4 pre-existing skips unchanged; native `canvas` not buildable in sandbox (unused by `src/`); node headers fetched via `npm_config_nodedir`; egress restricted to npm/GitHub/PyPI; no Windows host for live installer runs. Mid-session `node_modules` was wiped externally — restored with `npm_config_nodedir=/usr/local npm ci --ignore-scripts` + manual `npm_config_nodedir=/usr/local npx node-gyp rebuild --release` in `node_modules/better-sqlite3`; full suite re-verified green after reinstall |
| Migration / rollback notes | Two additive columns via `ARS_ADDITIONS` (`scheduled_emails.attempt_anchor`, `retry_recipients`) — forward-only, no destructive change; rollback = redeploy previous release, columns are ignored by old code (old code reads `SELECT *` into an interface without them — safe) |
| Live-device acceptance gaps | No live Gmail/Paystack/provider calls, no real mailbox, no Windows device — payment webhook replay and desktop-auth flows verified only by synthetic tests |
| Living Doc | Checkpoint appended to "Darrel × Arena — Living Conversation Memory" (Google Doc) |
| Resumable next steps | DONE: all 20-pass coverage + two clean rescans; candidate list (a)–(l) fully resolved; CI red at base diagnosed and fixed (BH-11 responsive overflow, BH-12 identity-gate collision) with every CI step verified locally. **Next: push batch 6 → watch CI go green → merge PR #78.** Post-merge leftovers (non-blocking): Windows installer has no sources in this repo; live-device acceptance by constraint |

## Baseline / environment

| Item | Value |
| --- | --- |
| Starting commit | `b497e0cf6f5794f6a67fae649c6d2db334230ab8` (= origin/main at session start) |
| Branch | `arena/5d7e64a3-project-aa` |
| Node / npm | v22.22.3 / 10.9.8, Linux x86_64 |
| Install | `npm_config_nodedir=/usr/local npm ci --ignore-scripts` + manual `npx node-gyp rebuild --release` for better-sqlite3 (nodejs.org headers not reachable from sandbox); `@napi-rs/canvas` prebuilt; native `canvas` not required by `src/` |
| Typecheck | PASS (`npm run typecheck`) |
| Build | PASS (`npm run build`) |
| Baseline full suite | **PASS — 169 files, 1544 passed, 4 skipped, 0 failed, 291.75s** (process `full-test-suite-baseline-196121d6`, started 12:48:57) |
| Open PRs / issues at start | none |
| Egress | npm registry, GitHub, PyPI only; synthetic data + MockSenders throughout; no live sends, payments, or provider calls |

## Findings

### BH-01 — High — automated ARS reminders bypass `BILLING_ENFORCEMENT=enforce`

- **Commit / location**: `b497e0cf` — `src/sweeps/ars-sweeps.ts`, `runAutomatedFollowupSweep` → `dispatchReminder` (send branch), pre-fix lines ~436–445.
- **Violated invariant**: `docs/saas-billing-blueprint.md:149` — "no queued mail may bypass a billing lockout". Every other outbound worker gates on the mode: the feature-13 ladder (`src/followups/index.ts`), the scheduled-email sweep (`ars-sweeps.ts` billing check before claim), manual send checks suspension, bulk campaigns pause via `isAutomationPaused`. The automated follow-up sweep was the only ungated sender.
- **Minimal repro**: `BILLING_ENFORCEMENT=enforce`; `BillingRepository.ensure(org)` (→ `card_required`); ARS follow-up rule `action_mode=send` + a due `payment_due` status; run `runAutomatedFollowupSweep`.
- **Expected**: 0 sends; org deferred with `billing_followup_blocked` audit; reminder fires after the lockout lifts.
- **Actual (pre-fix)**: reminder sent to the payer — a locked-out tenant's mail still left the building; under enforcement this was a fail-open.
- **Impact**: unauthorized outbound sends for delinquent tenants; violates the billing lockout guarantee the product documents.
- **Regression test**: `test/bug-hunt-ar-sweeps.test.ts` → "BH-01: billing enforcement defers automated ARS reminders for restricted tenants" (failing pre-fix: 1 send + a burned history row; passes post-fix, includes the control sweep after enforcement is turned off).
- **Root cause**: the sweep predated the enforcement mode and never gained the gate when it was added to its siblings.
- **Fix**: org-level gate at the top of the org loop — `billingEnforcementMode(enforce) && billingAccess(...).decision !== "full_access"` ⇒ skip the org's rules entirely (no `reminder_history` row, so nothing is burned) + `billing_followup_blocked` audit, mirroring the ladder.
- **Verification**: typecheck PASS; BH-01 test PASS; targeted suites PASS (see below). Note: bulk-campaign and manual sends are likewise ungated, but they are staff-initiated by design (same as the feature-13 manual send) — recorded as design-consistent, not part of this finding.

### BH-02 — Medium — partial failure re-sends a multi-recipient scheduled email to recipients who already received it

- **Commit / location**: `b497e0cf` — `src/sweeps/ars-sweeps.ts` `runScheduledEmailSweep` (pre-fix ~262 `key = ${idempotency_key}:${runAt}:${to}` + failure path `next_run_at = retryBackoffIso(...)`), interacting with `src/db/ars-repo.ts` `claimScheduledEmail`.
- **Violated invariant**: delivery-ledger contract (`src/delivery/ledger.ts` header): "a repeated logical send … is refused — it never creates a second attempt, let alone a second email". The key embedded the **mutable** `next_run_at`, which the failure path rewrites to the backoff time, so every retry looked like a brand-new logical send; the non-applicant path (`applicant_id` null) had no idempotency at all and re-ran the full recipient list.
- **Minimal repro**: scheduled email to `ok@example.org,bad@example.org`; provider rejects `bad` (definitive 400) on run 1 → row retries with a backoff; run 2 (both deliverable) sends the full list again.
- **Expected**: run 2 delivers only to `bad@example.org`; `ok` receives exactly one message per occurrence.
- **Actual (pre-fix)**: `ok` received the message twice (raw path: 2 sends; ledger path: ledger saw a new key and sent again).
- **Impact**: duplicate outbound mail to already-notified recipients (customer-visible; violates the ledger contract).
- **Regression tests**: `test/bug-hunt-ar-sweeps.test.ts` → "BH-02" (raw path) and "BH-02b" (ledger path; asserts exactly one `emails` row per recipient too).
- **Root cause**: occurrence identity was derived from a field the retry path mutates, and the retry loop re-sends the entire recipient list without per-recipient state.
- **Fix**:
  1. new column `scheduled_emails.attempt_anchor` (in `ARS_SCHEMA_TABLES` + `ARS_ADDITIONS`) — captured at claim (`COALESCE(attempt_anchor, next_run_at)`), used for every key of the occurrence, cleared when the occurrence resolves (sent / next recurrence); recurrence now derives from the anchor so retries cannot drift the chain;
  2. new column `scheduled_emails.retry_recipients` — the failure path persists the JSON subset that is still owed; retries (including an operator's retry of a `failed` row) resume exactly that subset; cleared on success and on staff edit (`updateScheduledEmail`).
- **Verification**: typecheck PASS; BH-02/BH-02b PASS; `delivery-ledger`, `ars-sweeps-and-reliability` PASS.
- **Residual (documented, not claimed fixed)**: a crash between a raw (non-applicant) send and the row's finalize still re-runs the full list on recovery — closing that window needs per-recipient durable state on the raw path (the ledger covers the applicant-linked path). Extremely narrow window; candidate for a follow-up.

### BH-03 — Medium — a crash mid-send permanently strands in-flight rows (no recovery path)

- **Commit / location**: `b497e0cf` — `src/sweeps/ars-sweeps.ts`: claim of `job_queue.running` (pre-fix ~583), `bulk_campaigns.sending` (pre-fix ~510); `src/db/ars-repo.ts` `claimScheduledEmail` → `scheduled_emails.sending`.
- **Violated invariant**: every claimed state must be recoverable — `retryJob` refuses `running`; `cancelScheduledEmail`/`retryScheduledEmail` refuse `sending`; due queries select only `pending`/`queued`/`scheduled`; nothing else ever clears these states. A restart after claim-but-before-finalize therefore dropped the work forever (job DLQ never reached, campaign never finishes, scheduled email never sends), with no operator tool to release it.
- **Minimal repro**: claim a job (`UPDATE job_queue SET status='running'`, aged `updated_at`), then run `runJobQueueSweep` → job never completes. Same for `scheduled_emails.sending` and `bulk_campaigns.sending`.
- **Expected**: the next sweep recovers past-lease in-flight rows back to a runnable state (and gives up cleanly when the retry budget is spent).
- **Actual (pre-fix)**: rows sit in the in-flight state forever; sweeps return 0; the campaign/email/job is dead.
- **Impact**: silent permanent loss of scheduled work after any crash/restart at the wrong moment; operators have no recovery lever.
- **Regression tests**: `test/bug-hunt-ar-sweeps.test.ts` → BH-03a (job → completes), BH-03b (scheduled email → sent), BH-03c (bulk campaign → finishes).
- **Root cause**: leases were assumed to be released by the owning process; no restart reconciliation existed.
- **Fix**: 10-minute `INFLIGHT_LEASE_MS` (≫ the 5s webhook dispatch timeout, so live peers are never robbed); each sweep runs recovery **before** its due SELECT — `running` → `queued` (→ `dead_letter` when `attempts >= max_attempts`), `sending` → `pending` (→ `failed` when the budget is spent), bulk `sending` → `scheduled` (per-recipient `bulk_campaign_recipients.status` makes the resume duplicate-safe); bulk claim now checks `.changes` so two concurrent sweeps cannot both run a campaign.
- **Verification**: typecheck PASS; BH-03a/b/c PASS; `ars-sweeps-and-reliability` PASS.

### BH-04 — Low — a reset attempt with the wrong (existing) username burns the owner's one-time code

- **Commit / location**: `b497e0cf` — `src/web/server.ts` reset-password POST (pre-fix ~1041) calling `src/db/repo.ts` `consumeResetCode` (~2600).
- **Violated invariant**: the route's own documented rule — "a typo must not burn the one-time code" (already pinned for weak/mismatched passwords by `test/forgot-password.test.ts`). The code belongs to one member; a submission that names a *different existing* account consumed it anyway, because the claim matched on `code` alone and the `ownerId === member.id` check ran **after** the UPDATE.
- **Minimal repro**: admin issues a code for `jane`; POST `/reset-password` with `username=admin` + that code → refused (generic); POST again with `username=jane` + the same code → refused — the code is gone.
- **Expected**: the wrong-username attempt is refused with the identical generic message and the code remains valid for its owner (matching the weak-password invariant).
- **Actual (pre-fix)**: code consumed on the first attempt; the legitimate member must ask an admin to re-issue.
- **Impact**: availability of the reset path — a typo (or a malicious actor who knows the code but not the username) can deny the legitimate reset until an admin intervenes. No privilege gain, no enumeration (refusal message unchanged), hence Low.
- **Regression test**: `test/bug-hunt-reset-code.test.ts` (failing pre-fix: owner's retry got 200/generic instead of 302).
- **Root cause**: claim and owner-check were two separate steps; the claim wasn't member-scoped.
- **Fix**: `consumeResetCode(code, staffId)` — the member match moves **inside** the atomic UPDATE (`AND staff_id = ?`); the route treats a null result as the same generic refusal.
- **Verification**: typecheck PASS; BH-04 test PASS; `forgot-password` (all 12 invariants incl. enumeration/rate-limit) PASS.

### BH-05 — Medium — a rate-limited reminder is recorded as a permanent skip and never retried

- **Commit / location**: `b497e0cf` — `src/sweeps/ars-sweeps.ts` `dispatchReminder` rate-limit branch (pre-fix ~437–439), with `src/db/ars-schema.ts` `reminder_history.dedupe_key UNIQUE` (:184) and `src/db/ars-repo.ts` `recordReminderHistory` `INSERT OR IGNORE` (:668).
- **Violated invariant**: a guard must not consume the work it defers — `checkSendRateLimit` is a *deferral* (the sibling scheduled-email sweep defers silently and retries later). The reminder path instead wrote a `reminder_history` row with the dedupe key; the `already` guard at the top of `dispatchReminder` blocks on **any** recorded row, and the unique+`INSERT OR IGNORE` key means that row can never be replaced. Once the rate window cleared, the reminder was still permanently dropped.
- **Minimal repro**: hourly limit 1, one prior send, due `payment_due` reminder → sweep 1 rate-limited (records `skipped`); clear the send log; sweep 2 → 0 sends, 1 history row.
- **Expected**: sweep 1 records nothing (nothing was sent); sweep 2 delivers the reminder.
- **Actual (pre-fix)**: sweep 1 burned the dedupe key; sweep 2 never sent.
- **Impact**: silent permanent loss of a customer reminder after any transient rate-limit — a delivery-reliability defect in an area the runbook explicitly reviews (`docs/saas-billing-logic-review.md` worker coverage).
- **Regression test**: `test/bug-hunt-ar-sweeps.test.ts` → "BH-05: a rate-limited reminder defers instead of being dropped as a permanent skip".
- **Root cause**: the rate-limit branch reused the "recorded outcome" helper for a non-outcome.
- **Fix**: defer without recording (log + return), identical to the sibling sweep's deferral; the `already` guard then re-evaluates on the next sweep. The same rule applies to BH-01's billing skip (deferred, not recorded).
- **Verification**: typecheck PASS; BH-05 test PASS; `ars-sweeps-and-reliability` PASS.

### BH-06 — Low — self-service password change leaves the member's other sessions alive

- **Commit / location**: `b497e0cf` — `src/web/server.ts` `POST /account/password` (pre-fix ~2401).
- **Violated invariant**: every other credential-change path in the product ends sessions — admin password reset (`purgeStaffSessions`), admin-issued reset code (purges + test pins "existing sessions are ended"), admin changing a member's password, account deactivation, suspension. The self-service change (the path a user reaches for when a token may be compromised) did not, so a stolen session survived the remedy for up to the 8-hour session TTL.
- **Minimal repro**: log in as the same member in two browsers; change the password in one; the second session still loads the dashboard.
- **Expected**: the change ends every session except the one that made it (mirroring the other paths; ASVS session invalidation on credential change).
- **Actual (pre-fix)**: all sessions, including the pre-existing one, remain valid for up to 8 hours.
- **Impact**: a password change does not lock out an attacker holding a stolen session cookie — the primary remediation is ineffective until natural expiry. No privilege gain, requires a pre-stolen session ⇒ Low.
- **Regression test**: `test/bug-hunt-reset-code.test.ts` → "BH-06: a self-service password change ends the member's other sessions" (failing pre-fix: session B returned 200 instead of 302).
- **Root cause**: the route updated the hash and audited but never called the session purge its siblings use.
- **Fix**: `purgeStaffSessions(staffId, exceptToken?)` — purge all sessions except `req.sessionId` after the hash update; audit reports how many other sessions ended.
- **Verification**: typecheck PASS; BH-06 test PASS; `web` (51), `forgot-password` (12), `auth-cookies`, `desktop-auth` (14) all PASS.

### BH-07 — Medium — a failed no-case reminder is dropped with no signal to anyone

- **Commit / location**: `b497e0cf` — `src/sweeps/ars-sweeps.ts` `dispatchReminder` catch branch (pre-fix ~453).
- **Violated invariant**: the feature-13 ladder (`src/followups/index.ts` catch + every non-sent branch) holds **every** failed reminder as a staff-visible outbox draft with audit; the scheduled-email sweep `repo.notify`s on final failure. The ARS reminder catch recorded a `failed` history row and returned — for a payment contact (no case) there is no draft to hold, no notification, no audit: a transient provider outage silently and permanently burned a payment reminder behind the dedupe guard.
- **Minimal repro**: raw-recipient `payment_due` rule; sender throws once; sweep → 0 sends, `failed` history row, **nothing else**; sender recovers; sweep → still 0 (guard blocks).
- **Expected**: the failure reaches a person — draft + audit when a case exists (ladder parity), notification when it does not (scheduled-sweep parity).
- **Actual (pre-fix)**: silent permanent drop.
- **Impact**: money-critical reminders lost on transient outages with no operator signal.
- **Regression test**: `test/bug-hunt-ar-sweeps.test.ts` → "BH-07: a failed reminder reaches a person instead of being dropped silently" (asserts the `error` notification; failing pre-fix).
- **Fix**: catch now holds a draft + `followup_send_failed` audit for case recipients (exactly the ladder's wording/behaviour) and raises an `error` notification for no-case recipients.

### BH-08 — Medium — pausing/disconnecting burns no-case reminders as phantom "drafts"

- **Commit / location**: `b497e0cf` — `src/sweeps/ars-sweeps.ts` `dispatchReminder` fall-through (pre-fix ~486–505).
- **Violated invariant**: an outcome row must correspond to an artifact (sent mail, a real draft, a notification), and transient conditions must defer rather than consume (BH-05 rule; the scheduled-email sweep defers pause and missing-connection **before** claiming, recording nothing). The fall-through recorded `drafted`/`awaiting_approval` with detail "Automation paused; saved as draft" / "Queued for staff review" for recipients that cannot have drafts: with automation paused or the mailbox disconnected, a raw-recipient reminder burned its dedupe key claiming a draft that does not exist — after resume/reconnect it never fired. (Case recipients genuinely get the outbox draft and are unaffected.)
- **Minimal repro**: raw `payment_due` rule; `setAutomationPaused(org, true)`; sweep → `drafted` row recorded, no artifact; resume; sweep → 0 sends forever. Same with `sender.deliversFor → false`.
- **Expected**: defer without recording (scheduled-sweep parity); after resume/reconnect the reminder sends.
- **Actual (pre-fix)**: phantom `drafted` row + permanent loss.
- **Impact**: any pause or mailbox outage silently destroys upcoming payment reminders for no-case contacts — an ordinary operator workflow (pause during an incident) corrupts the queue.
- **Regression tests**: `test/bug-hunt-ar-sweeps.test.ts` → BH-08 (pause) and BH-08b (disconnected mailbox); both failing pre-fix.
- **Fix**: in the fall-through, a no-case recipient under a transient condition (paused or no delivering connection) defers with a log and no record; draft/approve-mode no-case recipients get a `review_needed` notification in addition to the honest history row. Applicant paths unchanged (real drafts).

### BH-09 — Low — suspension guard exempts only the raw platform-admin flag

- **Commit / location**: `4f02433` — `src/web/server.ts` suspension guard (pre-fix line ~236, `staff.is_platform_admin === true`).
- **Violated invariant**: the guard's own documented contract — "Platform operators are exempt so they can investigate" — and parity with every console route guard, which runs `isPlatformOperator` (raw operator grant **or** named head-office administrator). The guard implemented a strictly narrower exemption than the rest of the platform-operator surface.
- **Minimal repro**: `setSetting("primary_organization_id", orgId)`; log in as that org's admin (no raw grant — derives platform-owner); `setOrganizationSuspended(orgId, …)` **without** purging sessions (the surviving-session window the guard exists for); GET `/` → 403 suspended page, GET `/platform` → 403. The identical session with `is_platform_admin` → 200 on both.
- **Expected**: a platform operator by either appointment passes the guard (console reachable → workspace restorable); ordinary staff of the suspended workspace are still refused.
- **Actual (pre-fix)**: the named-head-office owner was refused on every path including the console and `/org/switch`, while a raw-granted colleague with identical standing could investigate and reactivate — a two-tier operator definition at the one guard that gates everything.
- **Impact**: recovery-path lockout for owner-appointed operators (narrow trigger: surviving session + suspended active workspace — e.g. a cross-org operator whose active tenant was suspended by a colleague); inconsistent operator semantics.
- **Regression test**: `test/suspension-all-paths.test.ts` → BH-09 (owner 200 on `/` and `/platform`, control clerk of the same workspace 403); failing pre-fix (owner got 403).
- **Fix**: `if (!staff || isPlatformOperator(staff)) return next();` — the exact predicate the console's `requirePlatformAdmin` runs. Both flags are live per request: `getSession` recomputes `is_platform_owner` from the named head office every call, and `authMiddleware` re-reads the raw grant.

### BH-10 — Medium — a full attachment allowance froze the ENTIRE inbox until reset

- **Commit / location**: `0f37e31` — `src/billing/processing.ts` `processingExhaustionOutcome` (pre-fix) + the gate at `src/ingestion/connections.ts:383-386`.
- **Violated invariant**: the two monthly meters are independent and per-message where they can be: `admitProcessing` checks the message cap as "deny everything" (`used.messages >= monthlyMessages`) but the attachment cap as per-message arithmetic (`attachments > monthlyAttachments - used.attachments` — with `attachments = 0` this is false, so **attachment-free mail is admitted past a full attachment meter**), and the operator's own 100% notice promises "Messages that need attachments remain in Gmail; processing will resume automatically at the monthly reset" — i.e. the rest keeps processing. Case capacity likewise denies per message and never gates the sync. The pre-sync gate flattened both meters into "either full → abort the whole mailbox".
- **Minimal repro**: terms `{monthlyMessages: 3, monthlyAttachments: 1}`; admit one 1-attachment message (usage `{1, 1}` — message meter 1 of 3); run `syncOrganizationMailbox` with a mailbox listing one plain-text and one attachment-bearing message.
- **Expected**: the sync runs — plain mail listed, fetched, admitted, processed; the attachment-bearing message denied per message (retryable, no dead-letter); the operator keeps the attachment-full notice.
- **Actual (pre-fix)**: `processingExhaustionOutcome` returned the attachment-exhausted string, the gate returned `processed: 0` before any listing (`factory/list/fetch` never called) — **zero intake, auto-replies and case creation for up to a full calendar month** while two message slots sat idle, and the notice text told the operator only attachment mail was waiting.
- **Impact**: with enforcement on and an attachment-heavy intake, one filled attachment meter silently stops the whole product for the tenant until the UTC reset — the strongest metering failure mode in the billing pass; contradicts the documented operator promise.
- **Regression test**: `test/processing-allowance.test.ts` → "BH-10: a full ATTACHMENT allowance keeps processing mail without attachments — only the message cap stops the sync" (fails pre-fix on `pass.outcome` non-null + `processed` 0; passes post-fix with `processed: 1`, per-message denial, no dead-letter, notice still emitted).
- **Fix**: `processingExhaustionOutcome` now returns a blocking outcome only when the **message** meter is full (the only meter where every future message is unadmittable); attachment exhaustion stays on the per-message path in `admitProcessing` (retryable denial + 80%/100% notices, `exhaustedSince` written at fill time so the widened next-month lookback is unchanged). The unreachable attachment branch of the outcome text was removed with it.

### BH-11 — Medium — every staff page scrolled sideways at 360px (OR-3 red since base)

- **Commit / location**: `61b442f` — `src/web/views.ts`, the NOIR sidebar's `@media (max-width: 700px)` top-strip (pre-fix line ~1290, `grid-template-columns:1fr auto`).
- **Violated invariant**: OR-3 (`test/responsive.test.ts`) — no horizontal page scroll at any common width (1280/1024/768/480/360) on every staff page, both roles, both themes. The spec shipped with the base and has failed every CI run since; it only *skips* in browserless sandboxes, which hid the failure from local runs.
- **Minimal repro**: 360×900 viewport, any staff route: `document.documentElement.scrollWidth = 397 > 360` (28/28 matrix entries at 360px; other widths pass).
- **Expected**: header grid fits the viewport; the nav strip scrolls internally.
- **Actual (pre-fix)**: the `1fr` track's automatic minimum is `.brand-copy`'s nowrap min-content (153px) and the `auto` track floors at the sidebar action buttons (228px) — 381px of tracks + gaps inside a 335px content box; the row-2 nav spanning `1/-1` measured 385px, pushing root scroll width to 397.
- **Impact**: horizontal scrolling on every page of the product at phone widths — the exact regression OR-3 exists to prevent; introduced by the base merge together with the spec itself.
- **Regression test**: the existing `test/responsive.test.ts` OR-3 matrix (28 failures pre-fix with a real Chromium, 0 post-fix); `agent1-browser` also verified green (4/4 together).
- **Fix**: `grid-template-columns: minmax(0,1fr) auto` + `min-width:0` on the brand + `overflow:hidden`/`text-overflow:ellipsis` on the nowrap brand copy, so the track shrinks and the copy clips instead of pinning the grid open. Nav, buttons and all other styling untouched.

### BH-12 — Low — the base's own identity gate could never pass its own code

- **Commit / location**: `61b442f` — `.github/workflows/ci.yml` gate `rg -qi 'riara|kcse|kcpe|igcse|admission' src` (added at base `b497e0c`) vs `src/billing/plans.ts` / `processing.ts` / `pipeline/index.ts` (same merge).
- **Violated invariant**: a check added to the repository must be satisfiable by the repository: the CI identity gate failed on the base commit itself, so no branch off main could ever go green.
- **Minimal repro**: `rg -qi 'riara|kcse|kcpe|igcse|admission' src` →6 matches, all the billing quota vocabulary (`AdmissionKey`, "Invalid processing admission", two comments) — none school/exam identity.
- **Expected**: gate clean (no school-identity strings).
- **Actual**: gate red on every run → the Tests step never even completed a green pipeline.
- **Impact**: CI has been structurally red since the base; PR #78 could not be honestly merged.
- **Regression check**: the gate command itself (re-run after the fix → clean); typecheck + full suite confirm the rename.
- **Fix**: the gate (an approved expectation) is untouched; the internal vocabulary was renamed instead — `AdmissionKey` → `AllowanceKey`, "Invalid processing admission" → "Invalid processing intake", comments reworded. No user-visible string, config key, or test expectation changed (verified: no test references the old identifiers).

## Resolved / not a bug (recorded so they are not re-hunted)

- **Candidate (f)** `updateSupportTicket WHERE id=?` — caller is `ars-routes.ts:1147` under `requirePlatformAdmin` (platform console scope); not a tenant-isolation defect.
- ~~**Candidate (i)** `caseTypeVisibleTo` org predicate~~ — org check present; no cross-tenant leak. (Distinct from the suspension-guard candidate, also lettered (i) in the original triage list, now promoted to **BH-09**.)
- **Mailbox-lifecycle leads F-01/F-02** (older hunt P1s) — both fixed in current main (generation transition in `connections.ts`; `revoked_token` re-throw in `ingestion/index.ts`).
- **Backup/restore spot check** — `RestoreSourceIsTargetError` guard and RESTORE_DRILL messaging correct.
- **`src/ai/workspace-ai.ts` spot check** — fail-closed enablement intact; `generativeDataSharingApproved` is structurally always false (fail-closed), no defect.
- **Bulk-campaign + manual-send billing gap** — staff-initiated sends match the feature-13 manual-send design; not a lockout bypass. (Only the *automated* sweep was confirmed as BH-01.)
- **Unconfirmed / deprioritized candidates** (not counted): ~~(a) `requirePlatformOwner` ≡ `requirePlatformAdmin` doc drift~~ — resolved batch 4: both guards share `isPlatformOperator` by design (appointments fail closed: explicit grant or named head office; the org-1 default confers nothing) — the "stricter than" doc comment was stale and was corrected; ~~(b) `csrfCheck` non-constant-time compare~~ — fixed batch 4 as hardening (length-guarded `crypto.timingSafeEqual`, not counted as a defect); ~~(c) delivery-ledger duplicate-key race labeling~~ — resolved batch 5: the `isDuplicateKeyError` catch is unreachable defense-in-depth — same-org races are serialised by `BEGIN IMMEDIATE` with in-transaction reads (the second writer sees the first's committed state and takes the state-based path), cross-org key collisions are impossible because every `deliverWithLedger` key embeds a globally-unique value (`draft:<outboxId>`, `auto:<org>:<msgId>`, `sched:<org>:<uuid>`, `rf:<ruleId>:…`, `followup:<org>:<applicant>:…`, or timestamp+random), no client-controlled key reaches the ledger (`request_key` values go only to AI/workflow services behind strict regexes), and there is no `DELETE FROM delivery_attempts` that could open a suffix gap (`base:N+1` stays contiguous); ~~(d) webhook claim released on parked/skip paths~~ — resolved batch 4: retry converges because identity matches a known sender in any thread, webhook mail carries `attachments: []` (the post-creation provenance throw is unreachable), and the release paths had no case to strand; ~~(e) 0-attachment admission asymmetry~~ — promoted to **BH-10**; ~~(g) `markUncertain` multi-statement txn~~ — resolved: both UPDATEs run inside `db.transaction(…).immediate()` (`credits.ts:422`); ~~(h) `assertBudgets` counts stale uncertain ops~~ — resolved: fail-closed by design (stale reservations expire via `expireReservationsInside`, daily windows age out, `uncertain` requires explicit reconcile — conservative direction only); ~~(i) suspension guard exempts only `is_platform_admin`~~ — promoted to **BH-09**; ~~(j) followup rung silently skipped when template missing~~ — resolved: every org-creation path seeds `missing_documents` (`server.ts:518/2581/3102`, `repo.ts:5741`, `seed.ts`), there is no in-app template delete route, and `renderTemplate` is non-throwing — the `if (tpl)` guard is defense against direct-DB tampering only, and ladder exhaustion still escalates to a human. ~~(l) `reminder_history` `'failed'` rows~~ — promoted to **BH-07**.

## Score

**12 distinct confirmed root causes** (BH-01 … BH-12), each with a failing regression test (or failing gate) demonstrated first and passing after the fix.

## Review passes covered so far

auth/session · roles & platform-owner separation · cross-tenant access · input/filesystem · webhook ingress · delivery ledger · AI gateway/credits/deferred · billing service/policy · PDF/inventory of extraction · pipeline precedence/holds · follow-ups · scheduling · ARS sweeps (deep, batches 1–3) · backup/restore spot · workspace-AI spot · ARS repo routes scoping · evidence/confidence gates (pass 7) · case matching/frozen config (pass 8) · consent/checkout · metering resets · AI reservations · OCR internals · desktop auth · logs/secret-redaction spot check (batch 4) · **two consecutive clean targeted rescans (outbound send sites; session/permission invalidation)**.

Not deep-dived (documented gaps): Windows installer packaging (no installer sources in this repo — external), a live Windows device run, and live-provider acceptance (synthetic only by constraint).

### Pass log (batch 2)

- Subscription consent / Paystack checkout & webhook replay — clean (consent snapshot wins for renewals, unknown terms fail closed, signed webhooks are wakeups re-verified against provider truth).
- Processed-email metering / resets — clean (calendar-month display counter via SQLite `start of month`; no charge coupling).
- AI reservations/quotas — clean (reserve/settle in immediate transactions; mailbox-capacity writes race-safe).
- Extraction/OCR internals — clean (temp-file `try/finally`, serialised worker chain, timeout kills worker, hardening tests present); local-tmp symlink angle noted as out-of-scope hypothesis for a single-user install.
- Desktop auth / installer — covered by `desktop-auth` suite (14 PASS); no installer sources in repo.
- Targeted rescan 1 (ARS send/record cluster) — clean; known candidate (l) narrowed: the `'failed'`-record burn additionally requires a pre-wire throw race (suspension/offline between gate and send).
- Targeted rescan 2 (reset/auth cluster) — **found BH-06**; fixed as above.

### Pass log (batch 3)

- Pass 7, evidence/confidence gates — clean: pipeline holds every non-Green case regardless of `evidence_gate` (the flag waives nothing at the send boundary; ladder gate at `followups/index.ts:108`); extraction caps partial reads and cross-check downgrades (`capped = min(score, 55)`); classifier below floor → human hold.
- Pass 8, case matching / frozen config — clean: `getOrCreateApplicant` matches tenant-scoped (`organization_id + email + thread_id`), `freezeCaseConfig` immutable (F6), corrupt snapshot fails closed, `reFreezeCaseConfig` human-approved only (3 call sites, boundary-tested), evaluation facts have a prototype-pollution guard, `updateApplicant` uses a typed field allowlist.
- Candidate (l) resolved as **BH-07** (failure signal) and its sibling branch as **BH-08** (phantom drafts on pause/disconnect) — both fixed test-first in batch 3.
- Targeted rescan 3 (every direct `sender.send` site in `src/`) — **clean**: exactly four sites (delivery ledger choke point, scheduled sweep raw path, followup dispatch raw path, bulk campaign); each now enumerated with its gates; no ungated sender remains.
- Targeted rescan 4 (session/permission invalidation post-BH-06) — **clean**: every credential change purges sessions (reset, self, admin, deactivation, org purge); role and platform-admin changes are re-read live per request, so no stale session carries old privileges.
- **Two consecutive clean targeted rescans achieved (3 and 4)** — stop condition satisfied alongside the pass coverage above.

### Pass log (batch 4 — candidate-resolution sweep)

- Logs / secret-redaction spot check — **clean**: `gmailAlertAuth` prints only the OAuth URL ("No credentials were printed"), reset codes are never logged, `billing-routes` logs `error.code` only, Paystack errors are fixed strings or the provider message sliced to 160 chars, the webhook signature check uses `crypto.timingSafeEqual`.
- Candidate sweep outcomes: (a)(d)(g)(h)(j) resolved not-a-bug (details in the resolved list above); (b) fixed as hardening (timing-safe CSRF); **(i) promoted to BH-09** and fixed test-first; (c)(e) remain deprioritized with no demonstrated defect.
- BH-09 verified: red pre-fix (owner 403 on `/` and `/platform`), green post-fix; control clerk still 403. Targeted suites after the fix — suspension-all-paths, platform-console, saas-readiness, tenant-attribution, web, safe-by-default, mailbox-lifecycle: **124/124 PASS**; CSRF-sensitive suites (web, auth-cookies, forgot-password, desktop-auth, safe-by-default): **95/95 PASS**; webhook suites (hostile/ingest/settings-ui): **57/57 PASS**; typecheck PASS.
- Full suite after batch 4: **171 files / 1557 passed / 4 skipped / 0 failed (297.27s)** — +1 test (BH-09), 0 regressions.

### Pass log (batch 5 — last candidates closed)

- Candidate (c) closed as unreachable after full enumeration: key inventory (all delivery keys embed global ids/UUIDs/random), `BEGIN IMMEDIATE` serialization with in-transaction reads, no `DELETE FROM delivery_attempts`, no client-controlled key on the delivery path. Defense-in-depth catch retained, label never observable in a wrong state.
- Candidate (e) promoted to **BH-10** (Medium) and fixed test-first: the pre-sync gate aborted the whole mailbox when the ATTACHMENT meter filled even though `admitProcessing` admits attachment-free mail past it and the operator notice promises the rest keeps processing. Fix restricts the blocking outcome to the message meter only.
- Environment: `node_modules` was wiped externally mid-session; restored with the documented `npm_config_nodedir=/usr/local npm ci --ignore-scripts` + manual better-sqlite3 rebuild recipe (canvas prebuild still unavailable/unused).
- Targeted suites after BH-10: processing-allowance **9/9 PASS**; gmail-sync, gmail-sync-skip, two-organization-connections, pipeline-order-proofs, ppr-p19-generic-pipeline, webhook-ingest, billing-bughunt **110/110 PASS**; typecheck PASS.
- Full suite after batch 5: **171 files / 1558 passed / 4 skipped / 0 failed (331.33s)** — +1 test (BH-10), 0 regressions, fresh install verified.
- **Candidate list exhausted**: every triaged candidate (a)–(j) and (l) now has a recorded outcome — 3 promoted to findings (BH-09, BH-10, BH-07), 1 fixed as hardening ((b) timing-safe CSRF), 6 resolved not-a-bug ((a)(d)(f)(g)(h)(j)), 1 closed unreachable ((c)). No open items besides owner review of PR #78.

### Pass log (batch 6 — CI-red investigation, fix, and pre-merge verification)

- Every CI run on this branch (and on the base itself) failed at the `Tests` step; raw run logs are unreachable from this sandbox (GitHub's log blob host is not in the egress allowlist), so CI was reproduced locally instead.
- Browser parity: Playwright's CDN is blocked, so a real Chromium was obtained from the npm registry (`@sparticuz/chromium` + its bundled Amazon-Linux libs for the three missing `nss/nspr` shared objects) and both browser specs were executed for the first time locally.
- **Found BH-11**: OR-3's 360px matrix failed 28/28 (root scroll width 397 on every page) — the sidebar top-strip grid floors; fixed in `views.ts`, specs then 4/4.
- **Found BH-12**: the base's own `rg` identity gate matched the base's own billing term "admission"; gate kept, vocabulary renamed; gate now clean.
- Full CI step battery verified locally before push: typecheck ✓ · full suite **171/1562/0** with Chromium ✓ · `eval:synthetic` (no misclassifications) ✓ · `simulate` 409/409 ✓ · `stress` 1000/1000 ✓ · `build` ✓ · compiled-server boot gate (HTTP 200, fresh DB, all log lines framed) ✓ · `npm audit --omit=dev` (0 vulnerabilities) ✓ · identity gate ✓ · `git diff --check` ✓.
- Environment notes for resumption: browser specs are CI-only unless `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` points at a Chromium; the sandbox copy lives at `/tmp/chromium` with `LD_LIBRARY_PATH=/tmp/al2023/lib` (both are temp-dir artifacts — recreate via `@sparticuz/chromium` if wiped).
