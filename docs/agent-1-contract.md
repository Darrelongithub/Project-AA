# Agent 1 runtime contract — implemented scope

- **Status:** implemented Agent 1 runtime contract and handoff boundaries; not a launch approval.
- **Reviewed:** 2026-12-12.
- **Baseline:** `8fa7ab63e8e4e0ce5d61e22937861b01782d0958` (`origin/main` after `git fetch origin main` on 2026-12-12).
- **Working branch:** `arena/bdd520c1-project-aa`.
- **Owned docs:** `docs/ai-runtime-contract.md`, `docs/agent-1-contract.md`, and the provider/source ledger in this file. Agent 2 owns credit/payment business rules, pricing/allowances, customer usage and capacity benchmarks. Agent 3 owns mailbox lifecycle/health, Gmail sender/delivery safety, release integration and customer trust surfaces. Shared `src/web/server.ts`, `src/db/db.ts`, `src/db/ai-schema.ts` and `src/db/repo.ts` edits are additive and narrow; this contract does not overwrite another owner's rules.

## 1. Baseline findings against the actual code

| Source | Contract says | Actual code at baseline | Implemented Agent 1 change |
|---|---|---|---|
| `docs/ai-runtime-contract.md` | AI off by default; one gateway; strict policy; queue stores metadata only | Correct at baseline. `parseAiDeploymentConfig` failed closed, `AiGateway.run` owned reservations/budgets/attempts, and `enqueue` stored no input. | AI-off and all existing budget, idempotency, timeout, attempt, usage and uncertain-outcome controls are retained. Metadata-only queueing is replaced by encrypted bounded replay in §6 and documented in `docs/ai-runtime-contract.md`. |
| `docs/ai-runtime-contract.md` | `compile_workflow` creates drafts only; `draft_reply` has no caller | Correct at baseline. `WorkflowVersionRepository` had activation/deactivation/rollback methods but no web mutation routes; `previewWorkflow` was local and `canSend: false`. `draft_reply` had no production caller. | Explicit owner approval now publishes one immutable version into `workflow_rules` transactionally; activation/deactivation/rollback, run provenance, deterministic instruction screening and a gateway-backed `POST /case/:id/ai-reply` caller are implemented. No second rule authority was added. |
| `docs/activation-email-contract.md` | Mailbox/outbox work is incomplete; existing tenant mailbox/outbox is authoritative | Correct. `outbox` holds queued drafts and `/case/:id/draft` is the human release path. | AI drafts use `outbox(mode='queued', needs_approval=1)` with additive `source_ai_operation_id` and `source_workflow_version_id` columns; no provider or AI route sends. The mergeable delivery contract is recorded in `docs/activation-email-contract.md`; Agent 3 remains authoritative for delivery. |
| `src/ai/providers/gemini.ts` | Gemini is the only registered production adapter | Correct at baseline. The Gemini SDK was legacy `@google/generative-ai` 0.21.0; the official Gemini libraries page says it is deprecated as of 2025-11-30. | Groq is added through the same `AiProviderExecutor` interface, exact model IDs are pinned, and the Gemini provider is migrated to `@google/genai` 3.9.0 with SDK retries disabled. Live provider checks remain BLOCKED. |

`src/ai/{gateway,credits,policy,workflow,adapters}.ts`, `src/db/ai-schema.ts`, `src/rules/workflow.ts`, `src/drafting/*` and the existing web routes are reused. This work does not rebuild the credit ledger, deterministic evidence/decision rules, template renderer, mailbox, sender or human outcome path. Human-only final approvals/rejections remain in force; model confidence is never a permission.

## 2. Provider policy, exact models, and routing

### 2.1 Deployment-policy shape

`AI_RUNTIME_POLICY_JSON` remains server/deployment-owned, is never tenant-editable, and fails closed on unknown fields. The strict top-level shape gains one optional, strictly parsed key:

```json
{
  "policy": { "enabled": false, "ownerApproved": false, "providerPricesVerified": false, "providerBudgetCurrency": "KES", "maxProviderRequestsPerDay": 1, "maxProviderRequestsPerOrganizationPerDay": 1, "maxInputBytesPerDay": 1, "maxOutputTokensPerDay": 1, "maxConcurrentGlobal": 1, "maxConcurrentPerOrganization": 1, "maxDailyProviderSpendMinor": 1, "tasks": {} },
  "creditPolicy": { "approved": false, "allocationOrder": "expiry_then_included_then_purchased", "currency": "KES" },
  "providerPolicies": {
    "gemini": { "approved": false, "purpose": "bounded tenant intake assistance", "effectiveDate": "2026-12-12", "termsVersion": "google-ai-additional-terms-2026-03-23", "zeroDataRetention": false },
    "groq": { "approved": false, "purpose": "bounded tenant intake assistance", "effectiveDate": "2026-12-12", "termsVersion": "groq-services-agreement-2026-06-22", "zeroDataRetention": true }
  }
}
```

`providerPolicies` keys are restricted to `gemini` and `groq` in production. Test-only provider names remain usable through an injected `AiProviderRegistry`; a test must still supply an approved policy for its synthetic provider. Each entry permits only `approved`, `purpose`, `effectiveDate`, `termsVersion`, `zeroDataRetention`, and optional `previewAccepted`; `effectiveDate` must be `YYYY-MM-DD`, and all values are metadata, not a live terms feed. A provider is callable only when its entry has `approved: true` and a dated, non-empty terms version. Preview/enterprise model IDs require `previewAccepted: true`. A cross-provider fallback additionally requires **both** entries approved, a different provider, an approved `rate_limited`/`provider_unavailable` reason, pre-reserved worst-case cost for both attempts, and the existing maximum of two attempts. The primary task policy is the default route; the fallback is never routinely called. `parseAiDeploymentConfig` also derives a stable `pricingVersion` digest from the credit policy and per-task prices so deferred jobs captured under a different price are held for review instead of silently replayed.

Credentials are platform-managed only: `gemini_api_key` and `groq_api_key` in the installation secret store, readable only by trusted server bootstrap. There is one credential per provider; no environment fallback, account/key rotation, key array or quota-evasion path. Saving a credential only writes the secret; it never probes a provider, changes policy, authorizes spend or sets `enabled`. `MODE=live`, an enabled strict policy, approved provider data policies, approved credit policy, sufficient credits, a trusted adapter and an authorized server context are all still required.

### 2.2 Approved exact model IDs and task capability

Exact IDs are allowlisted in `src/ai/providers/models.ts`. A task policy naming any other model is rejected before registration or dispatch. The table is capability-specific, not a claim that every Groq-hosted model has the same output/vision features.

| Provider | Exact model ID | Strict JSON output | Vision input | Allowed tasks | Note |
|---|---|---|---|---|---|
| `groq` | `openai/gpt-oss-20b` | `strict: true` | no | `classify_intent`, `compile_workflow`, `draft_reply` | Production model; text only. |
| `groq` | `openai/gpt-oss-120b` | `strict: true` | no | `classify_intent`, `compile_workflow`, `draft_reply` | Production model; text only. |
| `groq` | `qwen/qwen3.8-27b` | `strict: true` | yes (max 3 images / 20 MB request) | all four tasks, including `extract_unresolved_fields` | Preview model in current Groq docs; use only with separately approved data policy and owner acceptance. |
| `groq` | `meta-models/muse-spark-open` | `strict: true` | yes (max 5 images) | all four tasks | Limited-preview/enterprise model in current docs; blocked by default unless explicitly owner-approved. |
| `gemini` | `gemini-3.8-flash` | `responseMimeType` + schema/strict validator | text, image, PDF | all four tasks | Current stable exact model ID used by `DEFAULT_GEMINI_MODEL`; deprecated `gemini-2.5-*` aliases are not approved. |

`openai/gpt-oss-safeguard-20b` supports only best-effort structured output and is **not** approved. Withdrawn/deprecated Groq IDs (`llama-3.1-8b-instant`, `llama-3.3-70b-versatile`, `qwen/qwen3-32b`, `meta-llama/llama-4-scout-17b-16e-instruct`, `groq/compound*`, etc.) are not approved. `qwen/qwen3.8-27b` and `meta-models/muse-spark-open` are the only Groq IDs permitted for `extract_unresolved_fields`; a text-only Groq model configured for vision is rejected. `meta-models/muse-spark-open` is allowed by code only when its preview status is separately accepted in `providerPolicies`; no repository default selects it.

### 2.3 Provider executor contract

`src/ai/providers/groq.ts` exports `GroqProviderExecutor` (bound `execute`) and `src/ai/providers/gemini.ts` exports the migrated `GeminiProviderExecutor`. Both are constructed only in `buildAdapters` with platform-managed keys. The released SDKs are `groq-sdk` 1.6.0 (Apache-2.0) and `@google/genai` 3.9.0 (Apache-2.0). Groq is configured with `maxRetries: 0`, an explicit per-call timeout and the gateway's `AbortSignal`; the Google GenAI SDK is configured with `retryOptions.attempts: 1`, per-call timeout and abort signal. Gateway fallback is the only bounded second attempt. No provider call exists outside `src/ai/providers/{gemini,groq}.ts`.

For every task the adapters send a system prompt, bounded task data as untrusted content, and a strict JSON schema/object mode where the model supports it. `compile_workflow` uses JSON object mode plus the strict `workflow-rules-v1` gateway validator because the recursive rule union is not expressible in Groq's strict-schema subset. Gateway validators remain authoritative: unknown keys, off-list categories, `abstain: true`, malformed JSON, refusals, oversize output and unsupported promises are `no_result`, never a business decision. Provider usage maps only documented counters; absent/partial usage stays `null`/`unknown` and `actualCostMinor` is never inferred from a response. HTTP `429` is `rate_limited`; `502/503/504` and pre-dispatch transient failures are `provider_unavailable`; `4xx` is `rejected`; timeout or a generic post-dispatch failure is `uncertain`. `AiGateway` holds credits/provider capacity for uncertain outcomes until reconciliation; it never blindly redispatches them.

Classification output is the strict envelope `{label, confidence, abstain}`. `label` must be one of the caller's tenant-owned allow-listed categories; `confidence` is bounded `0..1` and is only a routing threshold, never permission. Abstention or an off-list label falls back to deterministic classification and human hold where the existing 0.70 floor requires it.

## 3. Workflow approval, activation, deactivation and rollback

### 3.1 Route/API contract

All mutations require an authenticated active workspace admin, `publish_rules` permission, CSRF, a fresh server-issued request key, and `explicit_approval=1`. Routes are scoped to `req.staff.organization_id`; body tenant/organization identifiers are ignored.

| Route | Body | Result |
|---|---|---|
| `POST /ai-workflows/activate` | `version`, `request_key`, `explicit_approval=1`, `expected_active_version` (empty when none), optional `note` | Validates the immutable version against current tenant references, then transactionally appends an audited activation and republishes that version into `workflow_rules`. |
| `POST /ai-workflows/deactivate` | `request_key`, `explicit_approval=1`, `expected_active_version` | Transactionally disables managed live rules, holds unsent AI drafts, and appends a deactivation. |
| `POST /ai-workflows/rollback` | `version` (a previously activated version), same approval fields | Same transaction as activate; refuses a version never activated in this workspace. |

`GET /ai-workflows` lists immutable versions, the active version and append-only activation history for the tenant. `POST /ai-workflows/preview` remains deterministic/local and always returns `canSend: false`; no sender or outbox write is reachable from preview. `POST /ai-workflows/draft` remains draft-only.

`WorkflowActivationService.publish(input)` in `src/ai/workflow-activation.ts` is the single transactional boundary. It uses `WorkflowVersionRepository.activate/deactivate` (append-only) and a new `workflow_active_versions` singleton pointer, then updates only `workflow_rules` rows with `source_workflow_version_id` equal to the prior managed version. Structured form-edited rows have `NULL` source and remain usable. This is the same `workflow_rules` table consumed by `rulesForCaseScope`/`firstMatchingRule`; no parallel rule evaluator is introduced.

Before publishing, `validateWorkflowDefinition` is re-run against the acting tenant's current case types, categories, queues, stages, templates and document requirements. `toExistingWorkflowRules` resolves case-type IDs only inside that tenant. Missing references produce questions, not guesses. A deterministic instruction screen rejects or holds sensitive/conflicting/unknown intent (send/approve/reject/bypass, permissions, recipients/contact addresses, invented deadlines, policy/payment changes, prompt-injection phrases); such requests never call a provider or create a version. `reminderKeys` remains empty until a tenant-owned typed reminder setting exists, so no model may invent a date or promise. Conditions/actions remain strictly allowlisted; arbitrary code, HTTP, tools, model-selected tenant/recipient/permissions, and direct-send actions are rejected.

Every `processEmail` run records a stable `workflow_runs` row (`run_key = pipeline:<organizationId>:<messageId>`) with the active immutable version ID, trigger kind, result code and actor. An idempotency replay with different facts is refused. A run under no active AI version records `workflow_version_id = NULL`, preserving provenance for structured-form rules too.

### 3.2 Unsent work and send gates

`outbox` gains `source_ai_operation_id TEXT` and `source_workflow_version_id INTEGER`. AI drafts are inserted with `mode='queued'`, `needs_approval=1`, and their operation/version IDs. On activate/deactivate/rollback, unsent rows with a non-null AI operation are reset to `needs_approval=1` and `claimed_at=NULL`, with an audit event `workflow_policy_changed_held_draft`; deleted/sent drafts are not recreated. Template auto-send remains controlled separately by the existing per-category automation allowlist and deterministic gates. Every release rechecks suspension, sender availability, approval permission, claimed-draft lease and internal-note markers in the existing `/case/:id/draft` path. Activation never sends, approves or rejects a case.

## 4. Gateway-backed reply drafting

`src/ai/reply-draft.ts` exports `buildReplyDraftInput(repo, ...)`, `validateReplyDraft(...)`, `sanitizeDraftText(...)`, `escapeDraftHtml(...)`, and `draftAiReply(runtime, ...)`. The caller is `POST /case/:id/ai-reply`, requiring login, `send_automated` permission (admins hold it implicitly), CSRF, a fresh `request_key`, an owned `template_key`, and `action=draft|regenerate`. `regenerate` is explicit, requires a **new** request key and is charged as a new logical operation under Agent 2's ordinary `draft_reply` price; replaying the old key returns `duplicate` with no new reservation. There is no free retry loop and no confidence-based permission.

Code selects `to_address` from the tenant-owned applicant row and the authorized conversation from `emails` rows scoped by `organization_id` and `applicant_id` (at most 4 recent messages / 12 KB of sanitized subject+body). The entire mailbox is never supplied. Approved facts are limited to the case ref, contact name, case type, status label, institution, checklist/missing-document labels and the rendered tenant-owned template. Fixed facts are rendered by `src/drafting` first; the model may only produce bounded draft text. Prompt content is labelled untrusted and cannot select a recipient, tenant, permission or outcome.

Provider output is a strict `{draft, abstain}` envelope. Validation rejects abstention, empty/oversize text, HTML/script/markup, control characters, unsupported promises (approval/rejection, guaranteed decisions, deadlines, refunds), and invented dates/times/numbers/URLs/emails/phone/money tokens not present in the approved facts. Required fixed facts from the rendered template must survive. `sanitizeDraftText` escapes/normalizes display text; server views already `esc()` the outbox body. On success the code writes **only** an existing `outbox` queued draft with `needs_approval=1`; it never calls a sender, changes a case outcome, or grants approval. On `no_result`, `held`, `uncertain`, disabled AI, duplicate, insufficient credits or exhaustion, intake and deterministic/template processing continue; the route shows an actionable hold reason and an audit event records the reason code without customer text.

## 5. Agent 2 handoff — credit reservation/settlement boundary

Agent 1 does **not** change `src/ai/credits.ts`, customer prices, allowances, purchases, refunds, expiry or capacity policy. `AiGateway.run` remains the only caller of `credits.reserve/settle/release/markUncertain`. The boundaries are:

1. One logical operation = one tenant-scoped `(task, idempotencyKey)` = one reservation of `customerCredits`, made in the existing immediate transaction **before** provider dispatch.
2. A successful validated output settles once; `no_result`/pre-dispatch hold releases once; timeout/ambiguous post-dispatch outcome remains `uncertain` until `AiGateway.reconcile`. Restart, duplicate submission and safe deferred replay reuse the same idempotency key and must not create a second reservation or settlement.
3. Regeneration is a new explicit logical operation with a new key and a new ordinary charge. Cross-provider fallback is reserved up front for at most two provider attempts but settles the **one** logical customer operation once.
4. `AiUsageHooks` (`src/ai/usage-hooks.ts`) is implemented: `createAiRuntime` accepts an injected hook and `AiGateway` emits immutable, tenant-scoped `settled`, `released` and `uncertain` events after the corresponding ledger transaction. Each event carries `organizationId`, `operationId`, `task`, `provider`, `model`, `promptVersion`, `pipelineVersion`, `pricingVersion`, `customerCredits`, currency, usage state, provider cost if known, reason code and UTC time. Agent 2 can subscribe for real usage/capacity/customer reporting without altering the gateway or inferring a zero cost from unknown provider usage.
5. `pricingVersion` is a SHA-256 digest over the deployment's credit-policy allocation/currency and the task's customer credit price/currency. A deferred job captured with a different digest is cancelled for review, not silently replayed at a new price.

## 6. Durable deferred work — chosen strategy

**Chosen strategy: encrypted bounded input/reference with retention-aware authorized replay.** The baseline metadata-only queue is not represented as guaranteed completion. The alternative (references to retained source records plus regeneration) is not used as the primary mechanism because transient owner instructions have no existing durable source record.

`AiTaskRequest` gains an optional `replay` descriptor with `sourceKind` (`case`, `case_message`, `case_attachment`, `operator_instruction`), a tenant-scoped `sourceId`, a content SHA-256 and a `regenerationOf` operation ID when applicable. On pre-dispatch `AiBudgetExceededError`/`InsufficientCreditsError`, `AiGateway.enqueue` writes an `ai_task_queue` job plus an `ai_deferred_inputs` row containing `encryptSecret(JSON.stringify(input))`, its digest, key ID and `expires_at`. The plaintext payload is bounded by the approved task's `maxInputBytes`; no input, output, prompt text or secret is written to `ai_operations`, `ai_task_queue`, logs or usage hooks. If `SECRETS_ENCRYPTION_KEY` is unavailable, the gateway returns an explicit `held` reason rather than storing plaintext or losing the work.

Each job retains `organization_id`, `actor_kind`, `actor_staff_id`, `task`, `idempotency_key`, `workflow_version_id`, `prompt_version`, `pipeline_version`, `provider`, `model`, `pricing_version`, `customer_credits`, currency, source kind/ID/hash, attempt count, lease owner/until, next-attempt time, status and reason. Statuses remain `queued|running|completed|needs_review|cancelled`. Input is purged on completion, cancellation, expiry, deleted-source recovery, uncertain acceptance or tamper detection. Metadata is retained for audit only; retention defaults to 24 hours and is configurable by `AI_DEFERRED_RETENTION_HOURS` (1–168). Expired rows are cancelled and purged, never replayed. No hidden copy survives indefinitely and deleted source documents are not recreated.

`AiDeferredWorker.claim` uses one immediate SQLite transaction and tenant-fair ranking (oldest per-tenant rank first), `lease_owner`, `lease_until` and a compare-and-swap update. `AiDeferredWorker.processOnce(now)`:
1. calls `gateway.markStaleOperationsUncertain(now - lease)`, recovers **safe** stale leases with no dispatched operation, and marks dispatched/interrupted operations `needs_review` (never replayed);
2. purges expired inputs and cancels jobs whose source row was deleted or whose tenant/staff/AI/security gate is now closed;
3. atomically claims one fair job, rechecks the captured workflow/prompt/model/pricing versions against current policy, decrypts/authenticates the bounded input, rebuilds a trusted server `AiAuthorizationContext`, and re-runs `gateway.run` with the **same** idempotency key;
4. rechecks budgets inside the gateway before any provider dispatch; on another pre-dispatch hold, requeues with bounded exponential backoff and does not increment provider attempts beyond `max_attempts`;
5. applies a succeeded `compile_workflow` or `draft_reply` output through a task-specific handler and marks complete; classification/vision deferred jobs are held for caller review instead of spending a provider call on an output the deterministic caller already replaced. `duplicate`, `uncertain`, `running`, `reserved`, `held` and post-success application failures become `needs_review` with an actionable reason, never a second provider dispatch; `no_result` completes without customer settlement.

Cancel is allowed for `queued` work and safe pre-dispatch leases; it purges input and appends an audit-safe reason. A job with an uncertain operation cannot be cancelled as a success: it goes to `AiGateway.reconcile` (`provider_confirmed`, `no_result`, `released`, `manual_hold`) and then `needs_review`/`completed`. There is no exactly-once model/provider guarantee; the ledger supplies at-most-one customer settlement per logical operation and explicit reconciliation for unknown outcomes. `npm run ai:worker -- --once` and the server's optional periodic worker use the same class; compiled boot does not perform live provider work unless the owner-approved policy and platform credentials are present.

## 7. Errors, permissions, and API result codes

| Surface | Permission | Error / result | HTTP / behavior |
|---|---|---|---|
| All AI work | trusted server context; tenant resolved; active non-suspended workspace; AI not paused | `ai_unauthorized`, `ai_disabled`, `workspace_ai_paused` | thrown / `held`; no provider dispatch |
| Provider policy | platform admin for credentials; deployment owner for policy | `provider_data_policy_not_approved`, `unsupported_model`, `model_capability_mismatch`, `same_provider_fallback`, `cross_provider_policy_missing` | policy disabled or `AiGatewayDisabledError`; no spend |
| Provider call | gateway only | `provider_rate_limited`, `provider_unavailable`, `provider_request_rejected`, `provider_timeout`, `provider_outcome_uncertain`, `no_valid_result`, `provider_cost_cap_breach` | `no_result` for safe pre-dispatch/malformed; `uncertain` holds credits/capacity for timeout/ambiguous outcome |
| Workflow draft | workspace admin + CSRF | `workflow_instruction_hold`, `workflow_missing_facts`, `workflow_wrong_tenant_reference`, `workflow_schema_invalid` | 302 flash with actionable hold/questions; no provider call, version, activation or send |
| Activation | workspace admin + `publish_rules` + CSRF + `explicit_approval` | `activation_conflict`, `activation_replay_conflict`, `activation_version_not_found`, `rollback_never_activated` | 409 for conflict/replay, 404 for wrong tenant/version, 302 success; no partial live rule set |
| AI reply | active staff with `send_automated` (or admin) + CSRF; case/template in own tenant | `draft_disabled`, `draft_failure:<reason>`, `draft_uncertain`, `draft_duplicate`, `draft_wrong_tenant`, `draft_invalid_output`, `draft_promise_rejected`, `draft_source_deleted` | 302 hold; intake/template processing remains; no send/approval |
| Deferred jobs | server worker / tenant admin for cancel view; staff/system for reconcile | `deferred_input_key_missing`, `deferred_input_expired`, `deferred_source_deleted`, `deferred_policy_changed`, `deferred_attempts_exhausted`, `deferred_worker_interrupted`, `deferred_duplicate_uncertain` | queued/held/needs_review; encrypted input purged on terminal/review state |

Error strings sent to browsers contain reason codes and bounded guidance only, never provider secrets, raw customer text, stack traces or raw model output.

## 8. Schema changes (additive, coordinated)

`src/db/ai-schema.ts` owns new AI tables. `src/db/db.ts` runs an idempotent guarded `AI_RUNTIME_V2_ADDITIONS` after `AI_SCHEMA_TABLES` on every boot; `PRAGMA user_version` remains `4` to avoid colliding with Agent 2/3 migrations. Fresh and existing databases receive the same columns. No production migration is performed by this branch.

- `ai_task_queue` gains nullable/additive columns: `workflow_version_id`, `prompt_version`, `pipeline_version`, `provider`, `model`, `pricing_version`, `customer_credits`, `customer_credit_currency`, `source_kind`, `source_id`, `source_sha256`, `regeneration_of`, `lease_owner`, `lease_until`, `attempt_count`, `max_attempts`, `next_attempt_at`, `expires_at`, `last_error_code`.
- `ai_deferred_inputs(job_id PRIMARY KEY REFERENCES ai_task_queue(id) ON DELETE CASCADE, encrypted_input TEXT NOT NULL, input_sha256 TEXT NOT NULL, key_id TEXT NOT NULL, created_at, expires_at)` stores only `v1.<keyId>.<payload>` authenticated ciphertext.
- `workflow_active_versions(organization_id PRIMARY KEY, workflow_version_id, updated_at)` is the transactional active pointer; `workflow_activations` remains append-only.
- `workflow_rules` gains `source_workflow_version_id INTEGER REFERENCES workflow_versions(id) ON DELETE SET NULL`; `NULL` means structured-form/manual ownership and is never replaced by activation.
- `outbox` gains `source_ai_operation_id TEXT` and `source_workflow_version_id INTEGER` for Agent 3's delivery handoff; existing rows remain valid with `NULL`.
- New indexes: `idx_ai_queue_fair(organization_id,status,next_attempt_at,id)`, `idx_ai_queue_lease(status,lease_until)`, `idx_ai_deferred_inputs_expiry(expires_at)`, `idx_workflow_rules_source(organization_id,source_workflow_version_id)`, `idx_outbox_ai_source(source_ai_operation_id)`.

**Rollback:** deploy the previous application build against a pre-upgrade backup with its matching `SECRETS_ENCRYPTION_KEY`; the additive tables/columns are ignored by the old code. Do not decrement `user_version` or delete ledger/version rows. If rolling forward again, the guarded migration recreates missing columns. Purge deferred ciphertext on rollback because the old build does not understand its retention rule.

## 9. Agent 3 mergeable delivery contract

Agent 1 writes no sender, Gmail, MIME or delivery-intent code. The delivery contract is:

- AI-generated reply text may enter the system only as `outbox` with `mode='queued'`, `needs_approval=1`, `claimed_at=NULL`, `source_ai_operation_id=<AiGateway operation UUID>` and `source_workflow_version_id=<active version or NULL>`. `template_key` remains a tenant-owned template key for attachment-pack behavior.
- `to_address` is copied by code from the tenant-owned `applicants.email_address`; `thread_id` comes from the case. The model never supplies either. The body is plain text, sanitized, and contains no internal routing note.
- `GET /case/:id` and `POST /case/:id/draft` remain the human review/release surfaces. Agent 3 may add delivery-intent/outbox columns but must preserve these source columns and recheck suspension, sender health, `needs_approval`, `approve_automation`, claimed-draft lease, internal-note markers and template auto-send gates at send time.
- On workflow policy change Agent 1 sets unsent AI drafts back to `needs_approval=1`, clears `claimed_at`, and audits `workflow_policy_changed_held_draft`. Agent 3's delivery worker must treat that as a hold, not a send authorization. No provider outcome or model confidence can create a delivery intent, final approval or rejection.

These columns, routes and hold semantics are implemented and covered by route/browser tests; the same contract is repeated in `docs/activation-email-contract.md` for merge coordination. No Agent 3 acceptance decision is recorded here.

## 10. Source, license and version ledger (reviewed 2026-12-12)

| Item | Version / exact ID | Source and date | License / compatibility note |
|---|---|---|---|
| Groq strict structured outputs | `openai/gpt-oss-20b`, `openai/gpt-oss-120b`, `qwen/qwen3.8-27b`, `meta-models/muse-spark-open` | [Groq Structured Outputs](https://console.groq.com/docs/structured-outputs), indexed 2025-10-19; reviewed 2026-12-12 | `strict:true` requires all fields required and `additionalProperties:false`; best-effort models are not approved. |
| Groq vision capability | `qwen/qwen3.8-27b`, `meta-models/muse-spark-open` | [Groq Images and Vision](https://console.groq.com/docs/vision), reviewed 2026-12-12 | Qwen: 3 images, 20 MB, 2048 tokens/image; Muse: 5 images, limited preview. No assumption for text-only models. |
| Groq production/preview model status and exact IDs | `openai/gpt-oss-20b`, `openai/gpt-oss-120b`, `qwen/qwen3.8-27b`, `meta-models/muse-spark-open` | [Groq Supported Models](https://console.groq.com/docs/models.md), reviewed 2026-12-12; [Groq Changelog](https://console.groq.com/docs/changelog), indexed 2026-09-21; [Deprecations](https://console.groq.com/docs/deprecations), reviewed 2026-12-12 | 2026 shutdowns for older Llama/Qwen/Scout IDs recorded; preview models are not production defaults. |
| Groq API terms/data | Customer Data, DPA, default non-retention, ZDR | [Groq Services Agreement](https://console.groq.com/docs/legal/services-agreement), last modified 2026-06-22; [Your Data in GroqCloud](https://console.groq.com/docs/your-data), reviewed 2026-12-12 | Operator must privately verify DPA, region, ZDR, AUP and approved purpose; this code flag is not a legal approval. |
| Groq TypeScript SDK | `groq-sdk` 1.6.0 | [npm registry](https://registry.npmjs.org/groq-sdk), version resolved 2026-12-12; [official repo](https://github.com/groq/groq-typescript), main commit 2026-09-04; [releases](https://github.com/groq/groq-typescript/releases) | Apache-2.0; Node.js 20 LTS+, TypeScript >=4.9; SDK defaults to 2 retries and 1-minute timeout, so adapter pins `maxRetries:0` and per-call timeout. Repo requires Node >=22.13.0. |
| Gemini model and structured outputs | `gemini-3.8-flash` | [Gemini 3.8 Flash model card](https://ai.google.dev/gemini-api/docs/models/gemini-3.8-flash), fetched 2026-12-12, latest update Sep 2026; [Structured outputs](https://ai.google.dev/gemini-api/docs/structured-output), fetched 2026-12-12 | Inputs text/image/video/audio/PDF, output text; structured outputs supported. `DEFAULT_GEMINI_MODEL` already matches. |
| Gemini API terms | Paid vs Unpaid data use | [Gemini API Additional Terms](https://ai.google.dev/terms), fetched 2026-12-12, effective 2026-03-23 | Unpaid services may use content to improve products and must not receive sensitive personal data; paid services have different terms. Private approval and billing status required. |
| Gemini JS SDK | installed `@google/genai` 3.9.0 (Apache-2.0, Node >=22); legacy `@google/generative-ai` removed | [Gemini API libraries](https://ai.google.dev/gemini-api/docs/libraries), fetched 2026-12-12 (legacy JS library deprecated 2025-11-30); [npm registry](https://registry.npmjs.org/@google/genai), resolved 2026-12-12 | The provider now uses `GoogleGenAI.models.generateContent` with `responseMimeType`, optional `responseJsonSchema`, per-call timeout/abort signal and `retryOptions.attempts:1`. Repo requires Node >=22.13.0. Live Gemini checks are BLOCKED. |

No public price, invoice, DPA acceptance, model-quality evaluation or live cost measurement is implied by these citations. Tests use fake executors or synthetic HTTP at the provider boundary.

## 11. Private configuration, verification and blocked work

Private operator configuration (never paste secrets into chat or commit them):

1. Set `SECRETS_ENCRYPTION_KEY` to a 32-byte value (for example, from `openssl rand -base64 32`) in the platform secret manager; keep a backup with the database. Save `gemini_api_key` and/or `groq_api_key` through the platform-admin console only. No environment provider key is read.
2. Set server-owned `AI_RUNTIME_POLICY_JSON` with dated `providerPolicies`, exact allowlisted model IDs, one task route per enabled task, bounded bytes/tokens/timeout, and an approved credit policy from Agent 2. Set `previewAccepted: true` only for an owner-accepted limited-preview model. Set `AI_DEFERRED_RETENTION_HOURS` within 1–168 if the 24-hour default is unsuitable, and `AI_DEFERRED_WORKER_INTERVAL_MS` (1000–900000) if the 30-second in-process worker interval is unsuitable.
3. Privately record acceptance of Gemini/Groq terms, DPA/ZDR, lawful purpose, notice/consent, residency, subprocessor list, retention, deletion, incident handling, current rate card, and an explicitly authorized spend budget. Do not set `providerPricesVerified`, `ownerApproved` or `enabled` until those records exist.
4. Run `npm run ai:worker -- --once` (or `node dist/src/cli/ai-worker.js -- --once` for a compiled deployment) in staging with the owner-approved policy; inspect `/ai-usage`, `ai_task_queue`, `ai_deferred_inputs` retention and reconciliation. Real provider quality/cost/live checks are **BLOCKED** without privately configured keys, approved terms and explicit spend authorization.

Verification owned by Agent 1 is recorded in [`agent-1-completion.md`](agent-1-completion.md): focused two-tenant isolation, unsupported model/capability, 429/outage/timeout/malformed JSON/injection, insufficient credits, duplicate submissions, activation conflict/replay/wrong-tenant references, preview cannot send, policy rollback and held unsent drafts, job restart/deleted-source recovery, bounded fallback, no direct provider bypass, full suite, typecheck, build, compiled mock boot and real-browser flows with a clearly labelled fake provider. Fake-provider success is a wiring regression test, not evidence of model accuracy, provider quality, legal approval or cost.
