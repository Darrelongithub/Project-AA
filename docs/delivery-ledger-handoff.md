# Delivery-intent ledger and uncertain-send review — Agent 3 handoff

**Branch:** `arena/5b1f97d4-project-aa` (from `main` @ `ef418a4`).
**Scope:** Agent 3 mailbox/delivery ownership only. No sender, OAuth, sync lease,
billing or routing change was made outside the outbound-send ledger.

## What was built

| Piece | Where | Contract |
| --- | --- | --- |
| `delivery_attempts` table + 3 indexes | `src/db/db.ts` `SCHEMA` (after `outbox`); fresh and upgraded DBs get it from the same `CREATE TABLE IF NOT EXISTS`; `user_version` remains **4** | One row per logical send **attempt**. `idempotency_key UNIQUE`; `state CHECK IN ('intent_recorded','provider_accepted','provider_rejected','held_ambiguous')`; `ambiguous` flag; `provider_message_id`, `provider_thread_id`, `error_code`, `to_address`, `subject`, `actor_kind`, `actor_ref`, timestamps. `outbox_id` intentionally has **no** FK: the row outlives the draft. |
| Repo ledger API | `src/db/repo.ts` | `recordDeliveryIntent`, `markProviderAccepted`, `markProviderRejected`, `markHeldAmbiguous`, `reconcileDeliveryAttempt` (only from `held_ambiguous`/`intent_recorded`), `getDeliveryAttempt`, `getDeliveryAttemptByKey`, `deliveryAttemptsByKey` (base key + `:n` retry suffixes), `pendingDeliveryAttemptFor(applicantId, orgId)`, `listDeliveryAttemptsForApplicant`. All validate the organization through `requireOrganizationId`. `deleteApplicantFull` deletes the case's attempts. `securityConsoleSnapshot` audit-error whitelist includes `delivery_outcome_uncertain` and `delivery_attempt_reconciled`. |
| Shared send path | `src/delivery/ledger.ts` (`deliverWithLedger`, `MailDeliveryUnavailableError`), `src/delivery/errors.ts` | 1) If `senderDeliversFor` is not exactly `true`, throw `MailDeliveryUnavailableError` **before** any row is written — an undeclared/offline sender never gets the mail and leaves no ledger trace. 2) Re-read the key family: `provider_accepted` → `blocked: already_delivered`; `held_ambiguous`/`intent_recorded` → `blocked: unresolved`. 3) Case-wide hold: any pending attempt for the case blocks every send path. 4) Insert `intent_recorded` with a derived key (`key`, then `key:2`, `key:3`… after definitive refusals only). 5) On success: `provider_accepted` + normalized `SendResult` (`providerMessageId`, `providerThreadId`). 6) On failure: `classifyGmailError` — `ambiguous:true` (timeout, network/drop, 5xx) → `held_ambiguous`, nothing thrown; definitive refusal → `provider_rejected`; “not connected” (web or sender wording) → `provider_rejected` + `MailDeliveryUnavailableError` rethrown. |
| Sender contract | `src/pipeline/adapters.ts`, `src/ingestion/sender.ts` | `EmailSender.send(...): Promise<SendResult>`; `SendExtras.messageId?` (RFC 5322 Message-ID header — **evidence, not provider idempotency**). `MockSender.send` returns `{ providerMessageId: "mock-N", providerThreadId: threadId || null }`. `GmailSender.send` normalizes the client result and still **throws** on failure; extras are forwarded verbatim. |
| Staff send paths | `src/web/server.ts` | `sendOrgMail` now goes through `deliverWithLedger` and returns a `DeliveryOutcome`. Wired into `POST /case/:id/draft` (`draft:<outboxId>`), `/case/:id/send` (`manual:<ts>:<rand>`), `/case/:id/send-pack` (`pack:<ts>:<rand>`), `POST /compose` (`composewin:<ts>:<rand>`), `POST /case/:id/compose` (`compose:<ts>:<rand>`; its previously missing `MailDeliveryUnavailableError` branch was added). On `ambiguous`: the draft claim is **kept**, `delivery_outcome_uncertain` is audited, and the redirect says the mail may already have been sent. On `blocked`: nothing reaches the wire; a hold that belongs to this draft stays claimed, any other block releases the claim. On definitive refusal: claim released, `send_failed` audited (`send_failed` remains the only audit event for it). |
| Reconcile route | `src/web/server.ts` `POST /case/:id/delivery-attempt/:attemptId/resolve` | Body: `_csrf`, `resolution=accepted\|rejected`. Permission: `record_outcome` (`requirePermission`, same gate as the outcome panel). One resolution per attempt (`reconcileDeliveryAttempt` state gate). `rejected` releases the queued draft claim so the officer may retry deliberately; `accepted` never resends. Audits `delivery_attempt_reconciled`. |
| Case page UI | `src/web/pages.ts` | Held-ambiguous notice + the two reconcile forms appear inside the held-draft card, and in a standalone “Send outcome unknown” card when there is no queued draft. Buttons are `btn ghost` / `btn ghost danger` (never an earlier `button.btn`, so the browser tests' first-`button.btn` login click is unaffected). The draft form, its `decision=send|edit|discard` buttons and the `/compose` form markup are unchanged. `securityEventLabel` maps the two new events. |
| Pipeline auto-send | `src/pipeline/index.ts` | Auto-send uses `deliverWithLedger` with key `auto:<org>:<email.id>`. Ambiguous (or blocked-unresolved): `delivery_outcome_uncertain` audit, queued outbox, `review_needed` notification, `queueForHuman`, `autoSent` stays false, no retry. Definitive refusal keeps the existing `send_failed` + queued + notify flow. Offline sender keeps `email_not_delivered`. |
| Follow-up ladder | `src/followups/index.ts` | Rung send uses `deliverWithLedger` with key `followup:<org>:<case>:rung-<n>`. Success still writes only `followup_sent` (no `emails` row). Ambiguous: `delivery_outcome_uncertain`, queued draft, `review_needed`, no `followup_sent`. Definitive refusal keeps `followup_send_failed`. |
| Tests | `test/delivery-ledger.test.ts` (13 tests) | Local Gmail sandbox HTTP server + the **real** `GmailSender`/`GmailClient`; a fake `clientFor` for 5xx/timeout-shaped failures; staff paths, claim retention, case-wide hold, reconcile (accepted/rejected, permission, one-shot), double-submit, no-draft hold card, security-console snapshot, pipeline auto-send, follow-up ladder, definitive-refusal fall-through, undeclared sender. `test/two-organization-connections.test.ts` recording sender updated to return `SendResult`. |

## Verification (this branch, 2026-12-15)

- `npx tsc --noEmit` — clean.
- `npx vitest run` — **136 files, 1171 passed, 2 skipped** (the two skips are the
  pre-existing Chromium-dependent browser tests).
- New file: `test/delivery-ledger.test.ts` 13/13.

## Deliberate gaps (not omissions by accident)

1. **No automatic stale-ambiguous reconciliation.** A `held_ambiguous` (or
   process-crash `intent_recorded`) attempt stays held until a human with
   `record_outcome` reconciles it. There is no timer, sweeper, or “auto-resolve
   after N minutes” — a wrong automatic guess is exactly the blind resend the
   gate forbids.
2. **No auto-resend after `accepted`.** Reconciliation records the truth; it
   never puts a second message on the wire. A `rejected` reconciliation only
   releases the draft claim so an officer can press Send again deliberately.
3. **Message-ID is not provider idempotency.** `SendExtras.messageId` produces a
   stable RFC 5322 `Message-ID` header for investigation/reconciliation. Gmail
   does not deduplicate on it, so the ledger never treats it as a guarantee.
4. **`delivery_attempts` is excluded from workspace export and retention
   archive shapes.** `/export/workspace.json` and `archiveAndDeleteDueApplicant`
   were left byte-for-byte as they were; the ledger is operational state, not
   tenant configuration or mail content. `deleteApplicantFull` (used by the
   retention deletion path and the demo purge) does delete the case's attempts.
   If a future tenant-export contract requires delivery evidence, that is a
   deliberate schema decision, not an oversight.
5. **Case-wide hold is conservative.** While any attempt for a case is
   unresolved, *all* send paths for that case are blocked (a different template,
   a different draft, a compose window). One mailbox question per case at a time
   is the intended ceiling; staff resolve the held attempt to proceed.
6. **Live-provider evidence is still outstanding.** Everything above is proven
   against the local HTTP-shape sandbox and fake senders. The release-matrix
   live gate (controlled mailbox, acceptance-unknown recovery, procedure step 6)
   remains Blocked for the operator/Agent 3.
7. **Web/API sender identity unchanged.** No OAuth scope, connection lifecycle,
   provider profile or billing change was touched; `deliversFor` remains the
   single per-organization delivery declaration.
