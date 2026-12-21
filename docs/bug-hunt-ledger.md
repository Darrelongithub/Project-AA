# Bug Hunt Ledger — Project-AA

Sustained multi-pass bug hunt against latest `main`. Findings are only recorded
once demonstrated with a failing repro (test-first) — hypotheses stay in the
review notes and are never counted.

## Session outcome (checkpoint)

| Item | Value |
| --- | --- |
| Starting commit | `b497e0cf6f5794f6a67fae649c6d2db334230ab8` |
| Final commits | `6ee53a4` (batch 1: BH-01…BH-05) → `a125e9f` (batch 2: BH-06) → `46e5dde` (ledger checkpoint) → `316a192` (batch 3: BH-07, BH-08) |
| PR | #78 open against main — **not merged, no auto-merge** (https://github.com/Darrelongithub/Project-AA/pull/78) |
| Confirmed bugs | **8 distinct root causes** (BH-01 High, BH-02/03/05/07/08 Medium, BH-04/06 Low), each with a failing test written first |
| Test results | Baseline 169 files / 1544 passed / 4 skipped / 0 failed → final **171 files / 1556 passed / 4 skipped / 0 failed** (+12 new tests, 0 regressions); typecheck + build PASS |
| Skips / env limits | 4 pre-existing skips unchanged; native `canvas` not buildable in sandbox (unused by `src/`); node headers fetched via `npm_config_nodedir`; egress restricted to npm/GitHub/PyPI; no Windows host for live installer runs |
| Migration / rollback notes | Two additive columns via `ARS_ADDITIONS` (`scheduled_emails.attempt_anchor`, `retry_recipients`) — forward-only, no destructive change; rollback = redeploy previous release, columns are ignored by old code (old code reads `SELECT *` into an interface without them — safe) |
| Live-device acceptance gaps | No live Gmail/Paystack/provider calls, no real mailbox, no Windows device — payment webhook replay and desktop-auth flows verified only by synthetic tests |
| Living Doc | Checkpoint appended to "Darrel × Arena — Living Conversation Memory" (Google Doc) |
| Resumable next steps | DONE: evidence-gate pass, case-matching pass, candidate (l) → BH-07/BH-08, two consecutive clean rescans (3 and 4). Remaining: owner review/merge of PR #78; optional deeper passes (Windows installer — no sources in repo; webhook parked/skip candidate (d); doc-drift candidate (a)) |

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

## Resolved / not a bug (recorded so they are not re-hunted)

- **Candidate (f)** `updateSupportTicket WHERE id=?` — caller is `ars-routes.ts:1147` under `requirePlatformAdmin` (platform console scope); not a tenant-isolation defect.
- **Candidate (i)** `caseTypeVisibleTo` org predicate — org check present; no cross-tenant leak.
- **Mailbox-lifecycle leads F-01/F-02** (older hunt P1s) — both fixed in current main (generation transition in `connections.ts`; `revoked_token` re-throw in `ingestion/index.ts`).
- **Backup/restore spot check** — `RestoreSourceIsTargetError` guard and RESTORE_DRILL messaging correct.
- **`src/ai/workspace-ai.ts` spot check** — fail-closed enablement intact; `generativeDataSharingApproved` is structurally always false (fail-closed), no defect.
- **Bulk-campaign + manual-send billing gap** — staff-initiated sends match the feature-13 manual-send design; not a lockout bypass. (Only the *automated* sweep was confirmed as BH-01.)
- **Unconfirmed / deprioritized candidates** (not counted): (a) `requirePlatformOwner` ≡ `requirePlatformAdmin` doc drift; (b) `csrfCheck` non-constant-time compare; (c) delivery-ledger duplicate-key race labeling; (d) webhook claim released on parked/skip paths; (e) 0-attachment admission asymmetry; (g) `markUncertain` multi-statement txn; (h) `assertBudgets` counts stale uncertain ops (conservative); (i) suspension guard exempts only `is_platform_admin`; (j) followup rung silently skipped when template missing. ~~(l) `reminder_history` `'failed'` rows~~ — promoted to **BH-07**.

## Score

**8 distinct confirmed root causes** (BH-01 … BH-08), each with a failing regression test written first and passing after the fix.

## Review passes covered so far

auth/session · roles & platform-owner separation · cross-tenant access · input/filesystem · webhook ingress · delivery ledger · AI gateway/credits/deferred · billing service/policy · PDF/inventory of extraction · pipeline precedence/holds · follow-ups · scheduling · ARS sweeps (deep, batches 1–3) · backup/restore spot · workspace-AI spot · ARS repo routes scoping · evidence/confidence gates (pass 7) · case matching/frozen config (pass 8) · consent/checkout · metering resets · AI reservations · OCR internals · desktop auth · **two consecutive clean targeted rescans (outbound send sites; session/permission invalidation)**.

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
