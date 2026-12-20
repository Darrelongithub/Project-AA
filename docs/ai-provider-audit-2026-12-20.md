# Groq / Gemini integration and multi-tenant AI provisioning — audit

**Date:** 2026-12-20 · **Base:** `main@129d567` (PR #72 merged) · **Branch:** `arena/ef73b11b-project-aa`
**Constraints honored:** no deploy, no provider enabled, no key added, no live call, no charge. Code inspection + synthetic test suites only.
**Coordination:** no open PRs found at audit start; no other agent task duplicated — this is an audit, no production code changed.

**Evidence tiers used below**

- **CODE** — read in the current tree (file references given).
- **SYNTH** — synthetic tests with fake executors (run 2026-12-20: 11 AI suites, **70 passed**). Wiring/accounting evidence only.
- **UNVERIFIED** — critical uncertainty sent to owner review (§11). Nothing UNVERIFIED is treated as passing.

---

## 1. Executive answer

| Question | Answer |
|---|---|
| Providers / models | Gemini (`@google/genai` 3.9.0) + Groq (`groq-sdk` 1.6.0) behind one gateway. Exact model allowlist in `src/ai/providers/models.ts` (5 IDs). Real SDK adapters, retries disabled in SDKs. **Model existence/capability/pricing: UNVERIFIED (§11 C1).** |
| Credentials | **Owner/platform-managed only.** One installation-wide key per provider in the encrypted secret store. No per-workspace/BYOK AI keys; env vars never supply AI keys. Credits are per-workspace; keys are not. |
| Isolation | All AI state (operations, ledger lots, queue, cache, provenance) is organization-scoped. Shared key + shared global budgets are the deliberate blast radius. |
| Prepaid enforcement | Append-only KES lot ledger; atomic reserve inside the gateway transaction; settle-once on validated success only; hard stop on exhausted balance / payment hold / reversal debt. **Actual provider cost is never measured** (executors return `null`); worst-case reservation is the only spend bound. |
| Local-first | Preserved: PDF text → local Tesseract OCR → vision last resort, vision capped below the auto-pass line. Deterministic categorization remains authoritative; model label is suggestion-only. |
| Live readiness | **NO-GO for enablement** until §11 items are owner-verified and §12 P0–P3 land. The machinery is unusually fail-closed; the missing pieces are evidence, price accounting, and operator surfaces — not wiring. |

## 2. Provider adapters, models, configuration, fallback order

**Adapters (CODE).** `src/ai/providers/gemini.ts` (`GoogleGenAI`, `retryOptions.attempts: 1`, per-call `httpOptions.timeout` + abort signal) and `src/ai/providers/groq.ts` (`maxRetries: 0`, `idempotencyKey: operationId` on Groq only). Both map results to one `AiProviderResult {output, usage}` and classify failures to `rate_limited | provider_unavailable | rejected | uncertain` (`src/ai/gateway.ts` `AiProviderFailure`). Both refuse any model/task not in the allowlist before any network I/O.

**Approved exact models (CODE, `src/ai/providers/models.ts`).**

| Provider | Model | Vision | Tasks | Notes |
|---|---|---|---|---|
| groq | `openai/gpt-oss-20b` | no | classify, compile, draft | strict JSON |
| groq | `openai/gpt-oss-120b` | no | classify, compile, draft | strict JSON |
| groq | `qwen/qwen3.8-27b` | yes | all 4 | **preview** — needs `previewAccepted` |
| groq | `meta-models/muse-spark-open` | yes | all 4 | **preview/enterprise** — needs `previewAccepted` |
| gemini | `gemini-3.8-flash` | yes | all 4 | text/image/PDF |

No wildcards, no family matching, no silent substitution. A text-only model configured for vision is rejected at dispatch (`model_capability_mismatch`).

**Configuration (CODE).** Three deployment-owned env JSON documents; absence/malformation of any required piece fails closed to a disabled runtime with a reason code (`src/ai/policy.ts` `parseAiDeploymentConfig`):

1. `AI_RUNTIME_POLICY_JSON` — `{policy, creditPolicy, providerPolicies}`: per-task routes (`provider`, `model`, `customerCredits`, `worstCaseCostMinor`, byte/token/timeout caps, optional single fallback), global budgets, approval flags (`enabled && ownerApproved && providerPricesVerified && creditPolicy.approved && allocationOrder` all required), and per-provider dated data-policy records (`approved`, `purpose`, `effectiveDate`, `termsVersion`, `zeroDataRetention`, optional `previewAccepted`).
2. `AI_CREDIT_TERMS_JSON` — commercial credit terms (KES), hash-pinned to the runtime JSON, with evidence references (owner/provider/legal approvals). **No approved schedule ships in the repo**; `includedCredits` may be `0`. Consistent with the standing instruction: **no included AI allowance is approved.**
3. `AI_TOPUPS_ENABLED=1` (+ Paystack secret) — prepaid pack sales only; live-mode additionally requires `AI_TOPUPS_LIVE_APPROVAL` to equal the terms version (`src/billing/topup-checkout.ts`).

Executors are registered only when **all** hold (`src/pipeline/adapters.ts` `buildAdapters`): `MODE=live`, a stored platform key exists, deployment config is enabled, and that provider's data policy is approved. Key-save routes never probe a provider and never enable spend (platform console copy states this; CODE confirms redirect-only handlers).

**Fallback order (CODE, gateway).** Primary route only, by default. An optional single fallback may be configured per task: different provider, both data policies approved, reason restricted to `rate_limited` or `provider_unavailable`, and **both** worst-case costs reserved before dispatch. Max 2 attempts total; the fallback is never routinely called. Timeouts/uncertain outcomes are never retried. The same-provider retry does not exist anywhere in the gateway path.

**Tasks (CODE).** `classify_intent` (suggestion-only label), `extract_unresolved_fields` (last-resort vision), `compile_workflow` (immutable draft proposal; activation is a separate human action), `draft_reply` (approval-only outbox draft; strict anti-invention validator in `src/ai/reply-draft.ts`).

## 3. Credential ownership — owner-managed, per-workspace, or both?

**Both providers: owner/platform-managed only. There is no per-workspace AI credential.**

- Keys live in the `secrets` table as `gemini_api_key` / `groq_api_key`, filed under the primary organization (see §4 for the org-1 inconsistency). One key serves every institution.
- Read paths: `resolveGeminiCredentials` / `resolveGroqCredentials` (`src/pipeline/adapters.ts`) use `repo.getSecret(key, 1)`; environment variables are never read for AI keys.
- Write paths: `POST /platform/gemini`, `POST /platform/groq` (platform-admin + CSRF, audited as `platform_gemini_key_changed` / `platform_groq_key_changed`, key material never logged) and `POST /settings/gemini` (also platform-admin-gated despite living under Settings; supports clear). Saving rebuilds adapters but cannot enable calls without the approved runtime policy.
- Customers fund usage through **credits** (prepaid KES packs or terms-granted included lots), never through their own provider keys. Contrast with Gmail, where each workspace holds its own mailbox credentials. A customer admin cannot see, change, or supply an AI key.
- Top-up checkout additionally requires the designated billing owner from the terms (`isBillingOwner`: exact org+staff, admin, non-demo, active). A switched platform admin cannot purchase for a tenant.

## 4. Workspace isolation, secret storage/redaction, controls

**Isolation (CODE).** `ai_operations`, `ai_credit_ledger` lots, `ai_credit_reservations`, `ai_provider_budget_reservations`, `ai_provider_attempts`, `ai_task_queue`, `ai_deferred_inputs`, vision cache (`visionCacheStore`, keyed by org + content SHA-256) and `extraction_provenance` are all organization-scoped; idempotency is `(organization, task, key)`; gateway contexts must be server-created (`authorizedAiStaffContext` / `authorizedAiSystemContext`) with the tenant resolved server-side — caller-supplied org fields are never trusted. Workflow references are built strictly inside the tenant (`src/ai/workflow-references.ts`). The `/ai-usage` page now refuses while switched to another org (fixed in PR #72 follow-up). Shared-by-design: the provider key, global daily budgets, and the per-provider circuit breaker are installation-wide, so one tenant can consume global headroom owed to others' caps (owner sets both levels).

**Secret storage (CODE, `src/util/secretbox.ts` + `src/db/repo.ts`).** AES-256-GCM, versioned `v1.<keyId>.<nonce||ct||tag>`, key from `SECRETS_ENCRYPTION_KEY` (32 bytes, outside the DB). Deferred AI inputs use the same encryption and are **held, not stored**, when no key is configured. Tampered/wrong-key rows throw loudly. Gaps: **`setSecret` stores plaintext with a single console warning when the encryption key is unset** (legacy plaintext remains readable by design; `npm run secrets:encrypt` migrates). AI keys should fail closed here — see G1/P1. Also, the secret-owner org is inconsistent: adapters and the Settings route hardcode organization `1`, while platform routes/view use `primaryOrganizationId()` — equivalent while org 1 is primary, fragile otherwise (G5/P5).

**Redaction (CODE).** Provider errors are mapped to safe codes (`rate_limited`, `provider_unavailable`, …); browsers receive reason codes and bounded guidance only. `ai_operations` stores metadata (task/provider/model/versions/bytes/counters), never input text. Audit entries for classifier attempts carry bounded (≤180-char, control-stripped) label/confidence/reason. Extraction provenance stores hashes/counts/method, no text or bytes. One exception: adapter-rebuild failures are stored as `gemini_last_error` (raw `Error.message`, 300 chars) and shown to platform admins — bounded and escaped, but should be codes (G9).

**Owner/customer controls that exist (CODE).** Platform-admin-only key management with audit; owner-approved deployment policy in env (not UI-editable); per-org suspension blocks AI; `ai_paused` per-org setting is **enforced** by gateway + worker but has **no operator surface** (G3/P3); workflow activation requires admin + `publish_rules`, is audited, and holds unsent AI drafts on policy change; customers can inspect their own balance/holds/orders on `/ai-usage` and are hard-stopped, never auto-charged (automatic overage is structurally `false` in terms).

## 5. Prepaid balance enforcement, reservations, reconciliation, retries, hard stop

**Ledger (CODE, `src/ai/credits.ts`, `src/billing/credit-terms.ts`).** Append-only lot ledger (`grant | purchase | reserve | settle | release | refund | reversal | expiry`), allocation order `expiry_then_included_then_purchased` or `…_purchased_then_included` (policy-chosen), lots expire, negative lots / reversal debt / `paymentHold` block all reservations. Purchases credit lots only via `applyVerifiedPurchase`, which re-verifies provider status + amount + currency + reference against the server-owned order and requires product `owner_approved && paid_enabled`; browser input can never name amount/SKU.

**Atomic reservation (CODE, gateway `run`).** One `BEGIN IMMEDIATE` transaction: idempotency check → budget assertions → circuit reservation → `ai_operations` insert → credit reserve (lot allocations) → provider-budget reservation (primary + fallback worst cases) → queue lease binding. Settlement writes the durable artifact (`persistOutput`, e.g. approval-only draft) **in the same transaction** before settling credits — artifact and charge commit together or neither does. Exactly one settlement per logical operation; replays return `duplicate`.

**Hard stop at exhausted balance (CODE).** `reserve` throws `InsufficientCreditsError` before any dispatch when available < price, a lot is negative, reversal debt exists, or payment is held. Gateway converts that to an encrypted deferred queue entry (or explicit `held` if encryption is unavailable) — **never a dispatch**. The worker replays only after re-checking current policy/pricing/credits/pause/source existence.

**Actual-cost reconciliation (CODE + GAP).** Both executors return `actualCostMinor: null` always ("Provider token counters are not an approved platform-currency charge"). Consequence: every settled operation's provider-budget reservation closes as `unknown` and keeps consuming its **worst-case** amount against the daily spend cap for that UTC day (conservative = safe, but it means the daily spend budget is a worst-case budget, not a measured one, and unit economics are unknown). Token counters are recorded when the provider returns them; partial counters stay `unknown`, never zero. A reconciliation path exists — `AiGateway.reconcile` (append-only journal; `provider_confirmed | no_result | released | manual_hold`) plus operator CLI `npm run ai:credits resolve` (`src/billing/credit-maintenance.ts`) — but it needs owner-supplied actuals because no price card converts tokens → minor. See C3/G4/P4.

**Retry accounting (CODE).** Customer charge is per logical operation (`customerCredits` reserved once; fallback attempt does not re-charge the customer). Provider-side cost risk is bounded by reserving both worst cases up front. SDK retries are off; gateway attempts ≤2 (primary + configured fallback, only on `rate_limited`/`provider_unavailable` with matching configured reason); timeout/uncertain are never auto-retried. Deferred worker `max_attempts=3` applies only to pre-dispatch claims; a dispatched-then-interrupted operation becomes `uncertain` + `needs_review`, never blindly redispatched. Regeneration (e.g. a fresh reply draft) is a new idempotency key = a new, disclosed charge. Asymmetry: Groq receives `idempotencyKey=operationId`; the Gemini adapter sends no idempotency key (§11 C4).

**Included allowance.** Plan `monthlyAiCalls` is `0` and explicitly excluded from credit gating; subscription includes zero AI. Any included credits can only come from deployment terms (`includedCredits`, bounds allow 0) granted once per eligible UTC month — **none is approved today**; the shipped default must stay absent/0. A pilot path exists in the ledger (manual grants) but **no CLI/UI can issue one** (`ai:credits` has inspect/sweep/resolve/product only) — G2/P2.

## 6. Spend/rate limits, usage visibility, failure/timeout handling

**Budgets (CODE, owner-set in policy; all must be ≥1 or the runtime disables).** Global daily provider requests; per-org daily requests; daily input bytes; daily output tokens (reserved at per-attempt max, reconciled to actual counters where known); global + per-org concurrency; daily provider spend in **one** currency (no implicit FX). Counts include `active`/`unknown` reservations, so in-flight and uncertain work always consumes headroom. A monthly per-org request cap exists in the gateway constructor but is not wired by `createAiRuntime` (plan meter is display-only; paid work is credit-gated).

**Visibility (CODE).** Customers (`/ai-usage`, home-org admins): balance/reserved/used, per-task prices, this-month runs by actor with credits, active/uncertain holds, terms summary (included=0 called out explicitly), top-up offers/history, low-balance/payment-hold warnings. Platform: credential presence + last error on the platform console; uncertain holds/orders via `npm run ai:credits inspect`; expiry/payment reconciliation sweep runs in the server loop (`runCreditSweep`) with coded alerts. `AiUsageHooks` events exist for subscribers but no production subscriber is wired (the `ai_usage_events`/`ai_operations` tables are the record). There is no platform-console UI listing uncertain AI operations (G6).

**Failure taxonomy (CODE).**

| Signal | Class | Customer credits | Provider budget | Next step |
|---|---|---|---|---|
| HTTP 429 | `rate_limited` | released unless fallback succeeds | attempt consumed | fallback (if configured+reason matches) else `no_result` |
| HTTP 502/503/504 | `provider_unavailable` | same as above | same | same |
| Other 4xx | `rejected` | released | attempt consumed | `no_result`; deterministic/local path continues |
| Timeout/abort/post-dispatch unknown | `timeout`/`uncertain` | **held** (`uncertain`) | `unknown`, worst case retained for the day | `needs_review`; reconcile via journal/CLI; never auto-retried |
| Invalid/absent output | `no_result` | released | actuals if counters present | deterministic fallback / human queue |
| Known cost > reserved worst case | `provider_cost_cap_breach` | released | `unknown` | `held` for review |
| Insufficient credits / budget / circuit open | — (pre-dispatch) | not reserved | not reserved | encrypted deferred queue or explicit `held` |

Timeouts: per-task `timeoutMs` (≤120s policy cap) enforced by `AbortController` + `Promise.race`; the Groq SDK default 120s is overridden per call. Circuit breakers: gateway DB breaker per provider (3 consecutive failures → 5 min open, single half-open probe lease) plus an in-process vision-adapter breaker. Intake never breaks on AI failure: classification falls back to deterministic keywords, vision falls back to human review, drafts simply don't appear.

## 7. What customer content leaves ARS — and required consent/privacy changes

All payloads are bounded, labelled untrusted data under a system prompt that forbids decisions/sends/tool-use; outputs are strictly validated before any effect. Per task (CODE):

| Task | Leaves ARS | Stays home |
|---|---|---|
| `classify_intent` | Email **subject + full body**, attachment presence flag, tenant's own `classifier_prompt` (`extraInstructions`), category allow-list | Routing decision (deterministic), message storage |
| `extract_unresolved_fields` | The **document/image/PDF bytes** (base64; Groq adapter caps ~20 MB encoded, Gemini mime-allowlisted), nothing else | Everything else; only invoked after local tiers fail (§8) |
| `draft_reply` | Rendered **approved template + facts object** (ref, names, status/checklist labels) | The conversation snapshot is in the gateway/deferred input (encrypted at rest) but the adapters do **not** send it; recipient/thread chosen by code |
| `compile_workflow` | Operator description (≤8,000 chars) + tenant reference lists (case-type codes, category/queue/stage/template/document keys, **active staff IDs**) | Activation (human), rule engine (local) |

Also leaving: provider request IDs returned (kept); token counters (kept). Nothing else — no whole-mailbox, no other tenant's data, no credentials.

**Required changes before any customer enablement (owner/legal — not code-solved today):**

1. Customer-facing subprocessor/privacy disclosure naming Groq and Google, purposes per task (§7 table), retention/deletion at the provider, cross-border transfer basis, and incident/DPA terms. In-app copy currently explains the installation-wide key and policy gating to admins; it does not disclose provider retention/transfer to end customers (G10-adjacent; P7).
2. Verify DPA + zero-data-retention posture from primary provider terms (see C2). The `zeroDataRetention` policy field is metadata only — approval does not require it to be `true`, and nothing verifies provider-side behavior.
3. A tenant-admin acknowledgement gate before AI tasks are enabled for a workspace, recorded like top-up consent (hash + actor + timestamp). Purchase consent exists; data-sharing consent does not.
4. Minimization review: classify sends the full body (bounded only by the task byte cap) — consider head-truncation/quoted-text stripping; compile sends staff IDs — consider dropping IDs the model cannot act on (G10/G12).

## 8. Local extraction/OCR-first (verified preserved)

Chain (`src/extraction/extract.ts`): **Tier 1** embedded PDF text → **Tier 2** local Tesseract OCR (images and PDF-embedded images; language data ships locally) → **Tier 3** vision, only when the quality gate fails. Confidence scoring caps any vision read below the auto-pass line (`MIN_AUTO_PASS_SCORE=75`; vision held ≤74 "pending human confirmation"), so a model reading can never silently clear a case. `extraction_provenance` records method/org/hash/counts/timings with no text or bytes. When AI is gated off, vision is the mock adapter and documents go to humans. Caveat (naming only): tier is labelled `gemini_vision` and classifier source `gemini` even when the routed provider is Groq (G7/P6).

## 9. Bounded owner-only synthetic live-provider acceptance test (design — NOT run)

Purpose: prove one real provider round-trip end-to-end (ledger, metering, taxonomy) with synthetic content only, under a hard spend ceiling, with instant teardown. Prerequisites: §11 C1–C3 owner-verified with dated evidence; P1–P3 landed; staging per the Azure repurpose gates (G0–G3) — until then this remains a design.

1. **Isolate.** Dedicated throwaway organization + admin on staging; `MODE=live`; `SECRETS_ENCRYPTION_KEY` set; top-ups **off** (`AI_TOPUPS_ENABLED` unset); Paystack untouched.
2. **One provider, one task.** Save one platform key (Gemini *or* Groq). Minimal `AI_RUNTIME_POLICY_JSON`: only `classify_intent` configured (extract/draft/compile absent ⇒ gateway-disabled for them; vision stays mock), per-org daily requests = 1, global daily requests small, `maxDailyProviderSpendMinor` = owner-approved test ceiling, short timeout, **no fallback** (worst-case exposure = 1 × `worstCaseCostMinor`).
3. **Fund synthetically.** Grant the test org a few credits via the new operator grant CLI (P2) — do not fake commercial terms for a test. Verify balance shows exactly the grant.
4. **One synthetic message.** Ingest a made-up enquiry (no customer data) into the test org with categories configured. Expected, all asserted from DB rows + `/ai-usage`: exactly one `ai_provider_attempts` row with known counters and provider request id; one settled operation; balance decreased by exactly `customerCredits`; `ai_usage_events` +1; deterministic category unchanged (suggestion only); no mail sent; no other task fired.
5. **Exhaustion drill.** Second synthetic message ⇒ no dispatch; task held (deferred/held reason), balance unchanged, provider attempt count still 1.
6. **Failure drill (optional, owner-presence).** Temporarily corrupt the staging key ⇒ taxonomy behaves per §6 table (rejected/uncertain correct, credits released or held-correctly), then restore. Never drill against production keys.
7. **Teardown.** Remove the key (platform console `clear`), blank the policy env, restart; confirm AI-disabled states everywhere and zero registry entries; purge the test org per retention; retain evidence (operation ids, counters, request ids — no secrets, no content) and owner sign-off before any customer org is enabled.

Pass record template: date, provider+model, policy digest (`runtimeSha256`), worst-case bound, actual counters, credits before/after, taxonomy outcomes, teardown confirmation.

## 10. Existing capabilities (positive inventory)

Fail-closed strict policy parsing; exact-model allowlists; dual approval gates (data-policy + deployment-policy + per-provider registry); platform-only audited key management; AES-GCM secret storage with held-not-stored deferred inputs; atomic reserve/settle/release with idempotency and duplicate detection; append-only reconciliation journal + operator CLI; encrypted retention-bounded deferred queue with lease/fairness/replay re-checks; DB + in-process circuit breakers; per-tenant/global budgets in one explicit currency; hard-stop credit ledger with payment-hold/reversal-debt blocks; server-verified purchase grants; designated-billing-owner checkout with hashed one-time consent; local-first extraction with vision confidence cap and provenance; suggestion-only classification; approval-only drafts with anti-invention validation; immutable workflow drafts with human activation; comprehensive synthetic suites (**SYNTH**: 11 files / 70 tests pass, incl. accounting, pause, draft-settlement, top-up and worker-liveness scenarios).

## 11. Critical uncertainties — owner review required (do not silently pass)

- **C1 — Model reality.** Whether `gemini-3.8-flash`, `qwen/qwen3.8-27b`, `meta-models/muse-spark-open` (and the `openai/gpt-oss-*` Groq IDs) exist as exact callable IDs with the claimed strict-JSON/vision behavior, limits (images/MB/context/output), deprecation status, and prices. Repo docs (2026-12-12) assert they were checked then; this audit could not re-verify (no provider access by design). **Owner: confirm against primary provider docs/console and record dated evidence before any enablement.**
- **C2 — Provider terms.** DPA, zero-data-retention, training-use, retention/deletion, residency/transfer, subprocessor terms for both providers. `zeroDataRetention` in policy is an unverified operator assertion; approval does not require it. Preview/enterprise models (C1) may carry different terms.
- **C3 — Actual cost.** No price card exists; executors return `actualCostMinor=null`. Owner spend is bounded by worst-case reservations but never measured; margin per task-credit price is unknown.
- **C4 — Gemini idempotency.** Groq sends `idempotencyKey=operationId`; Gemini sends none. Today's no-retry design prevents double-billing paths, but any future retry must not be added to Gemini without provider idempotency or accept possible double provider-billing (customer charge stays single-settlement regardless).
- **C5 — Lawful basis.** Sending customer email/document content to US/unknown-region processors needs notice/consent/DPA decisions (§7). Purchase consent exists; data-sharing consent does not.
- **C6 — Preview-model terms.** `qwen/qwen3.8-27b` and `meta-models/muse-spark-open` are flagged preview/enterprise in code; their data handling, availability, and exit terms are unreviewed.

## 12. Gaps register

| # | Sev | Gap |
|---|---|---|
| G1 | HIGH | `setSecret` falls back to **plaintext** (single warning) when `SECRETS_ENCRYPTION_KEY` is unset — AI keys can rest unencrypted. |
| G2 | HIGH | No operator path to grant pilot/test credits (`ledger.grant` has no CLI/UI caller except terms-driven included grants). |
| G3 | MED | `ai_paused` kill switch enforced everywhere but settable nowhere (no UI/CLI). |
| G4 | MED | Actual provider cost never computed (C3): daily spend budget is worst-case-only; `unknown` settlements consume it all day. |
| G5 | MED | AI secret owner org inconsistent: literal `1` (adapters, Settings route) vs `primaryOrganizationId()` (platform routes/view). |
| G6 | MED | Uncertain-hold reconciliation is CLI-only; no platform-console visibility/actions; `AiUsageHooks` has no production subscriber. |
| G7 | LOW | Provenance naming debt: `gemini_vision` / `source:"gemini"` / "Gemini categorizer" labels even when Groq routed the call. |
| G8 | LOW | `docs/ai-runtime-contract.md` stale: claims no top-up checkout exists (gated checkout now exists). |
| G9 | LOW | `gemini_last_error` persists raw error text (≤300 chars) instead of codes. |
| G10 | MED | `classify_intent` sends the full message body; minimization (truncate/strip quotes) not implemented. |
| G11 | LOW | Live top-up eligibility secretly requires a Gemini task without fallback (`topup-checkout.ts`) — Groq-only deployments could never sell credits; undocumented coupling. |
| G12 | LOW | `compile_workflow` sends tenant staff IDs to the provider; likely unnecessary (IDs are for code-side resolution). |

## 13. Minimal implementation plan (ordered; each step small, independently reviewable)

- **P0 (owner, no code).** Close C1–C6 on paper: verify exact model IDs/capabilities/prices and DPA/ZDR/retention/residency from primary provider sources; record a dated evidence pack outside the repo flags. Decide ZDR requirement per provider; decide preview-model eligibility.
- **P1.** Fail closed secret storage for platform keys: refuse `setSecret` for `PLATFORM_SECRET_KEYS` when encryption is unavailable (live mode startup check as backstop); add deploy-checklist verification that stored AI rows are `v1.` format.
- **P2.** `npm run ai:credits grant` — platform-admin-guarded (reuse `requireOperator`), idempotent business key, audited; unblocks pilot + §9 without fake terms.
- **P3.** Operator surface for `ai_paused`: platform-console per-org toggle (platform-admin, CSRF, audit) — or CLI verbs if console is deferred.
- **P4.** Actual-cost price card: owner-verified per-model token prices added to deployment policy; gateway converts recorded counters to `actualCostMinor` (existing currency check in `safeUsage`); budget reservations then settle with actuals while worst-case reservation stays. Until P4, keep treating spend as worst-case (current safe behavior).
- **P5.** Unify AI secret owner on `primaryOrganizationId()` (adapters resolver + Settings route).
- **P6.** Provider-neutral provenance: record actual provider alongside legacy method enum (additive), fix log/audit labels.
- **P7.** Privacy pack (owner/legal): subprocessor disclosure, retention/transfer copy, tenant-admin AI acknowledgement gate recorded before per-org enablement.
- **P8 (optional).** Platform-console uncertain-operations list reusing `gateway.reconcile` / `resolveCreditHold`; fix G8 doc drift and G11 coupling note.
- **P9.** Run the §9 bounded acceptance test; owner sign-off; then enable task-by-task (classify → extract → draft → compile), each with its own budget review.

**Verdict:** the integration is real, gateway-mediated, and fail-closed; multi-tenancy is sound for credits/isolation with a single shared provider credential by design. Nothing here is live-ready until the §11 evidence exists — the code already refuses to pretend otherwise.
