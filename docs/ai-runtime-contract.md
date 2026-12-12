# AI runtime contract and rollout status

This document is the operational contract for optional provider-backed work in Project AA. It does not approve a provider, spend, customer-credit price, data-processing purpose, or production rollout.

## Current release posture

AI is **off by default**. If `AI_RUNTIME_POLICY_JSON` is missing, malformed, incomplete, or contains an unknown key, `parseAiDeploymentConfig` returns a disabled configuration. A saved Gemini credential is not an authorization to make a call. Runtime provider work also requires `MODE=live`, a platform-managed credential, an owner-approved bounded task policy, a trusted provider adapter, an approved credit policy, and sufficient organization credits. The default runtime has no approved production policy in this repository.

Paid AI top-ups are **not available**. `src/billing/ai-topups.ts` contains gated ledger primitives, but the web application exposes no AI top-up checkout or fulfillment webhook. Do not set paid-product flags or represent a top-up as purchased. Subscription checkout is a separate, existing billing feature and does not grant AI credits or authorize model work.

No automated check makes a real Gemini request or payment. Provider-bound tests use a fake executor or intercept synthetic Gemini HTTP at the provider boundary. No production pricing, merchant terms, data-processing agreement, or real provider invoice was verified by these tests.

## Trust boundary and runtime gates

1. `AI_RUNTIME_POLICY_JSON` is a server/deployment setting, not a tenant-editable preference. It has a strict top-level `{ policy, creditPolicy }` shape. Unknown fields, unsafe numeric values, unsupported providers/models, currency mismatches, or missing approval flags fail closed.
2. `ownerApproved`, `providerPricesVerified`, `creditPolicy.approved`, and the allocation order must all permit spending. The `providerPricesVerified` flag is an operator assertion; it is **not** backed by an automatic price feed, invoice import, or stored source-and-date evidence. Record the external approval and effective date before setting it true.
3. `buildAdapters` registers a provider only in live mode, with the platform-managed Gemini key and an enabled deployment policy. Environment-only API keys are ignored. Settings key-save does not probe the provider.
4. `AiGateway.run` accepts only an authenticated server-created staff/system context, an enumerated task, a stable idempotency key, and a validator. Provider code is constructed only in the trusted server bootstrap and receives bounded input/output and an abort signal.
5. Each attempt is reserved and metered before network dispatch. The queue stores metadata only; it does not persist input for later replay. An ambiguous or timed-out provider outcome is held as `uncertain` with unknown usage and reserved credits/provider capacity until reconciliation.

The only production SDK `generateContent` call belongs in `src/ai/providers/gemini.ts`. Classification, extraction, workflow drafting, and future task adapters must go through the gateway. The watcher is currently deterministic-only; direct Gemini watcher and vision adapters have been removed.

## Task contract

| Task | Current caller | Boundary |
|---|---|---|
| `classify_intent` | Tenant message categorization | The provider may return only a configured tenant category plus a bounded confidence. Off-list/invalid/provider-failure output falls back to deterministic classification. A fallback or confidence below `CLASSIFIER_MIN_CONFIDENCE` (0.70) is held for staff. The label is routing metadata only; it cannot create a business outcome. |
| `extract_unresolved_fields` | Last-resort document vision after local PDF/OCR tiers fail quality checks | Strict output validation limits type, text bytes, fields and field lengths. Code still parses/classifies evidence; a vision read cannot clear the human gate on its own. The model may receive attachment bytes through the trusted adapter. |
| `compile_workflow` | Workspace-admin `/ai-workflows/draft` | Only a strict schema is accepted. References are checked against that tenant. Success creates an immutable draft; it does not activate rules, alter live routing, or send mail. `/ai-workflows/preview` is deterministic/local and always returns `canSend: false`. |
| `draft_reply` | Reserved task enum only | No current production caller or gateway-backed reply-drafting adapter is wired. Do not describe it as available. |

Workflow proposals are limited to existing safe action shapes; arbitrary code, HTTP, tools, direct send actions, and model-selected business outcomes are not accepted. Normal automation still depends on the existing deterministic rules, evidence gates, staff permissions, and sender checks.

## Bounds, accounting, and failure policy

Every enabled task policy must explicitly supply provider/model, prompt and pipeline version, customer credits, currencies, worst-case provider cost, maximum input bytes, output tokens, and timeout. The global policy supplies daily request caps (global and per organization), daily input-byte/output-token limits, maximum concurrency (global and per organization), and maximum daily provider spend. The billing plan may add a monthly organization request cap. These are **configured guardrails**, not proven production capacity or unit economics.

A fallback is optional, must use a different trusted provider, have an approved reason (`rate_limited` or `provider_unavailable`), and have its cost/request/token capacity reserved before the primary attempt. There is at most one fallback attempt. Timeouts and generic post-dispatch errors are uncertain, not free failures and not replayable successes.

Customer credits are an append-only ledger with explicit grants, lot allocation, reservations, settlements, releases, refunds/reversals, and expiry. Provider cost and customer credits are separate currencies/units. Missing provider usage remains unknown; do not infer a zero charge. Owner-approved credit grants are available as an internal ledger operation, not a public purchase mechanism.

`/ai-usage` is workspace-admin-only and organization-scoped. It exposes operation and queue metadata, budgets, balances and unknown holds, never task input. `/ai-workflows` and both mutation routes are workspace-admin-only and CSRF-protected. Dedicated route tests assert authentication, role, CSRF, immutability, local preview, no activation/no send, and cross-tenant isolation.

## Extraction provenance and data minimization

For every completed attachment extraction in the case pipeline, `extraction_provenance` appends the owning organization, source message identifier, attachment index, content SHA-256, extraction configuration version (`extraction-chain-v1`), extraction method/source kind, available page measurements, local OCR elapsed time, whether the vision tier was consulted, and actor kind. It stores no attachment bytes, filename, extracted text, or prompt. Rows are unique per organization/message/index/content hash/config version and have no-update/no-delete triggers; retries are idempotent.

`ai_used` means the vision tier was consulted (a tenant-scoped cache result may still count); it is not a count of billable provider requests. Use `ai_operations` and `ai_provider_attempts` for provider-attempt status and usage. Extracted document text remains in the existing document/evidence store because the case workflow requires it; this ledger does not make the application a content-free system.

## External approvals required before enabling

- Confirm the lawful purpose, notice/consent, data residency/cross-border transfer, subprocessor terms, retention, deletion and incident handling for sending message/document content to the chosen provider.
- Verify provider model availability, rates, units, currencies, token/image accounting, timeout behavior and invoice interpretation against current primary provider terms; retain dated evidence outside this code flag.
- Define tenant credit price/expiry/refund rules and internal operator grant/reconciliation authority. Do not sell credits until commercial terms and a real checkout/webhook/fulfillment flow are separately designed, tested and approved.
- Establish real-data evaluation, held-out calibration, uncertainty/fallback policy, capacity/load tests, monitoring and owner sign-off. Synthetic fixtures are regression tests, not evidence of real-world accuracy, provider quality or capacity.

See [`ai-runtime-capacity.md`](ai-runtime-capacity.md) for the synthetic concurrency measurement and its limitations, and [`ai-runtime-scenarios.v1.json`](ai-runtime-scenarios.v1.json) for the machine-readable contract cases.
