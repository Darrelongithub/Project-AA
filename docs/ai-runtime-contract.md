# AI runtime contract and rollout status

**Reviewed and updated:** 2026-12-12. This document describes the implemented optional provider-backed runtime. It does **not** approve a provider, spend, customer-credit price, data-processing purpose, or production rollout. See [`agent-1-contract.md`](agent-1-contract.md) for API, error, permission and schema details and [`agent-1-completion.md`](agent-1-completion.md) for evidence.

## Current release posture

AI is **off by default**. If `AI_RUNTIME_POLICY_JSON` is missing, malformed, incomplete, or contains an unknown key, `parseAiDeploymentConfig` returns a disabled configuration. A saved `gemini_api_key` or `groq_api_key` is not authorization to make a call. Runtime provider work also requires `MODE=live`, a platform-managed credential, an owner-approved bounded task policy, a dated approved `providerPolicies` entry for the provider, a trusted provider adapter, an approved credit policy, and sufficient organization credits. The repository has no approved production policy, no private provider keys, no approved DPA/price-card evidence, and no authorized spend budget.

Paid AI top-ups are **not available**. `src/billing/ai-topups.ts` contains gated ledger primitives, but the web application exposes no AI top-up checkout or fulfillment webhook. Subscription checkout is separate and does not grant AI credits or authorize model work.

No automated check makes a real Groq/Gemini request or payment. Provider-bound tests use synthetic executors, intercepted synthetic HTTP at the SDK boundary, and real browser flows with a clearly labelled FAKE PROVIDER. Real provider quality, cost and live checks remain **BLOCKED**.

## Trust boundary and runtime gates

1. `AI_RUNTIME_POLICY_JSON` is server/deployment-owned. Its strict top-level shape is `{ policy, creditPolicy, providerPolicies }`. Unknown fields, unsafe numeric values, unsupported providers/models, missing dated provider approval, currency mismatches, or missing approval flags fail closed. Exact Groq/Gemini model IDs are pinned in `src/ai/providers/models.ts`; preview models additionally require `previewAccepted: true`.
2. `ownerApproved`, `providerPricesVerified`, `creditPolicy.approved`, and the allocation order must all permit spending. `providerPricesVerified` is an operator assertion, not an automatic price feed or invoice import. Record external approval and effective date before setting it true.
3. `buildAdapters` registers Gemini and/or Groq only in live mode, with one platform-managed encrypted secret each and an approved provider data policy. Environment-only API keys are ignored. Key-save routes never probe a provider and never enable spend.
4. `AiGateway.run` accepts only an authenticated server-created staff/system context, an enumerated task, a stable idempotency key, and a validator. Provider code is constructed only in trusted server bootstrap and receives bounded input/output, timeout and an abort signal. SDK retries are disabled (`maxRetries: 0` for Groq; `retryOptions.attempts: 1` for the current Google GenAI SDK); the gateway owns the bounded second fallback attempt.
5. Each attempt is reserved and metered before dispatch. The former metadata-only queue is replaced by **encrypted, bounded, retention-aware replay** in `ai_deferred_inputs`; see § Deferred work. Unknown usage stays unknown; ambiguous or timed-out provider outcomes are `uncertain` with held credits/provider capacity until reconciliation.
6. `AiUsageHooks` emits immutable, tenant-scoped settled/released/uncertain facts for Agent 2. Hooks never mutate the credit ledger or infer zero cost from unknown usage.

The only production SDK calls belong in `src/ai/providers/gemini.ts` (`@google/genai` 3.9.0) and `src/ai/providers/groq.ts` (`groq-sdk` 1.6.0). Classification, extraction, workflow drafting and reply drafting go through the gateway. The watcher remains deterministic-only.

## Task contract

| Task | Implemented caller | Boundary |
|---|---|---|
| `classify_intent` | Tenant message categorization | Strict `{label,confidence,abstain}` envelope; only configured tenant categories are accepted. Abstention, off-list/invalid output, 429/outage/timeout/malformed output fall back to deterministic classification. Confidence below `CLASSIFIER_MIN_CONFIDENCE` (0.70) is held for staff. The label is routing metadata, never a business outcome. |
| `extract_unresolved_fields` | Last-resort document vision after local PDF/OCR tiers fail quality checks | Strict output validation limits type, text bytes, fields and field lengths. Code still parses/classifies evidence; a vision read cannot clear the human gate. Only exact vision-capable approved model IDs may receive attachment bytes. |
| `compile_workflow` | Workspace-admin `/ai-workflows/draft` | A deterministic instruction screen holds sensitive/conflicting/unknown intent and asks about missing facts before any provider call. Strict `workflow-rules-v1` schema and current tenant references are validated. Success creates an immutable draft only. `/ai-workflows/preview` remains deterministic/local with `canSend: false`. |
| `draft_reply` | `POST /case/:id/ai-reply` | Gateway-backed bounded context and approved template facts only. Code selects recipient and authorized conversation. Strict `{draft,abstain}` validation rejects markup, unsupported promises, invented dates/numbers/addresses and missing fixed facts. Success writes only an approval-only outbox draft. Regeneration is an explicit new logical operation with a fresh key and ordinary charge. |

Workflow activation, deactivation and rollback are explicit, audited, admin+`publish_rules` routes. They republish one immutable version into the existing `workflow_rules` engine in one transaction, preserve structured-form rules, and hold unsent AI drafts for fresh human approval. Every successfully claimed intake run records the active immutable version in `workflow_runs`. Preview and activation never send mail or create a final outcome.

AI reply drafts are never automatically sent, approved or rejected. Template auto-send remains separately configured through the existing deterministic gates and per-category allowlist. Draft failure, duplicate, disabled AI, insufficient credits, uncertain outcome or exhaustion preserves intake and deterministic/template processing with an actionable hold reason.

## Bounds, accounting, and failure policy

Every enabled task policy explicitly supplies provider/model, prompt and pipeline version, customer credits, currencies, worst-case provider cost, maximum input bytes, output tokens and timeout. The global policy supplies daily request caps (global and per organization), daily input-byte/output-token limits, maximum concurrency (global and per organization), and maximum daily provider spend. The billing plan may add a monthly organization request cap. These are configured guardrails, not proven production capacity or unit economics.

A fallback is optional, must use a different trusted provider with both dated data policies approved, have an approved reason (`rate_limited` or `provider_unavailable`), and have its cost/request/token capacity reserved before the primary attempt. There is at most one fallback attempt; the primary route is the default and both providers are not routinely called. One logical operation settles one customer reservation once, even when a fallback provider attempt occurs.

Customer credits remain an append-only ledger with grants, lot allocation, reservations, settlements, releases, refunds/reversals and expiry. Provider cost and customer credits are separate currencies/units. Missing provider usage remains unknown; no code infers a zero charge.

`/ai-usage` is workspace-admin-only and organization-scoped. It exposes operation and queue metadata, budgets, balances and unknown holds, never task input. `/ai-workflows` and its mutation routes are workspace-admin-only, `publish_rules`-gated for activation and CSRF-protected. Route and browser tests assert authentication, role, CSRF, immutability, local preview, no send, activation conflict/replay, rollback, wrong-tenant isolation, and human-approval-only drafting.

## Deferred work

`AiGateway.enqueue` stores an authenticated, encrypted, bounded input in `ai_deferred_inputs` plus recovery metadata in `ai_task_queue`: tenant, actor, workflow/prompt/model/pricing versions, idempotency key, source kind/ID/hash, lease, attempt count, next attempt and expiry. Default retention is 24 hours (`AI_DEFERRED_RETENTION_HOURS`, 1–168). `SECRETS_ENCRYPTION_KEY` is required; without it the gateway returns an explicit `held` reason instead of storing plaintext or a metadata-only job.

`AiDeferredWorker` uses atomic fair leases, stale-lease recovery, restart recovery, bounded attempts, cancel and reconcile semantics. On replay it rechecks authorization, current policy/pricing versions, credits, workspace pause/suspension, source existence and security gates before any provider dispatch. Safe pre-dispatch holds may be retried with the same idempotency key; a dispatched or interrupted operation is marked uncertain and is never blindly redispatched. Deleted sources are not recreated; terminal, expired, uncertain and reconciled jobs purge ciphertext. `npm run ai:worker -- --once` and the optional in-process server worker use the same class. There is no exactly-once model/provider guarantee.

## Extraction provenance and data minimization

For every completed attachment extraction, `extraction_provenance` appends the owning organization, source message identifier, attachment index, content SHA-256, extraction configuration version, method/source kind, page measurements, local OCR elapsed time, whether the vision tier was consulted, and actor kind. It stores no attachment bytes, filename, extracted text or prompt. Rows are unique per organization/message/index/content hash/config version and have no-update/no-delete triggers; retries are idempotent.

`ai_used` means the vision tier was consulted, not a count of billable provider requests. Use `ai_operations` and `ai_provider_attempts` for provider-attempt status and usage. Extracted document text remains in the existing document/evidence store because the case workflow requires it; this ledger does not make the application content-free.

## External approvals required before enabling

- Confirm lawful purpose, notice/consent, data residency/cross-border transfer, subprocessor terms, retention, deletion and incident handling for sending message/document content to Groq and/or Gemini. Privately verify the Groq DPA, ZDR posture and Gemini paid-service terms.
- Verify provider model availability, rates, units, currencies, token/image accounting, timeout behavior and invoice interpretation against current primary provider terms; retain dated evidence outside the code flag.
- Define tenant credit price/expiry/refund rules and internal operator grant/reconciliation authority. Do not sell credits until commercial terms and a real checkout/webhook/fulfillment flow are separately designed, tested and approved.
- Establish real-data evaluation, held-out calibration, uncertainty/fallback policy, capacity/load tests, monitoring and owner sign-off. Synthetic fixtures and fake-provider browser flows are wiring regressions, not evidence of real-world accuracy, provider quality, legal approval or cost.

See [`ai-runtime-capacity.md`](ai-runtime-capacity.md) for the synthetic concurrency measurement and limitations, [`ai-runtime-scenarios.v1.json`](ai-runtime-scenarios.v1.json) for machine-readable contract cases, and [`agent-1-contract.md`](agent-1-contract.md) for the dated source/license/version ledger.
