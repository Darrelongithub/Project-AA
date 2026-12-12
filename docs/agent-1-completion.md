# Agent 1 completion package — implemented scope and evidence

**Date:** 2026-12-12 UTC.  
**Branch:** `arena/bdd520c1-project-aa` (status `active`).  
**Baseline reviewed:** `8fa7ab63e8e4e0ce5d61e22937861b01782d0958` (`origin/main` after `git fetch origin main`).  
**First contract commit:** `9dc6081` — `docs/agent-1-contract.md` (APIs, errors, permissions, schema changes and dated source/license/version ledger).  
**Implementation commit:** `cb3795a` — code, tests, owned docs and dependency updates.  
**Pull request:** [#32](https://github.com/Darrelongithub/Project-AA/pull/32) from `arena/bdd520c1-project-aa` to `main`; opened, not merged. This document is a follow-up documentation commit on the same branch.

This branch is **not a public-launch-ready claim**. No live Groq/Gemini call, live spend, external send, production database migration or deployment was performed. No Agent 2 pricing/allowance/capacity decision or Agent 3 mailbox/delivery acceptance decision was recorded; the sections below are mergeable boundaries and real usage hooks, not fabricated agreement.

## Implemented / tested / blocked

| Area | Status | Evidence / boundary |
|---|---|---|
| Groq through existing gateway | Implemented and tested with synthetic HTTP | `src/ai/providers/groq.ts`, exact model allowlist in `src/ai/providers/models.ts`, strict `providerPolicies`, platform-managed `groq_api_key`, `maxRetries: 0`, gateway timeout/signal, 429/503/malformed-output tests. Real Groq quality/cost/live checks **BLOCKED**. |
| Gemini current SDK/runtime compatibility | Implemented and tested with synthetic HTTP | Migrated to `@google/genai` 3.9.0; `retryOptions.attempts: 1`; `responseMimeType`, optional `responseJsonSchema`, timeout/abort signal; baseline Gemini HTTP-boundary proofs still pass. Live Gemini checks **BLOCKED**. |
| AI-off, credentials and spend gates | Implemented and tested | Missing/malformed policy disables runtime; one platform secret per provider; `/platform/groq` and existing Gemini key-save never probe or authorize spend; synthetic credential-save test asserts no network call. |
| Organization/global budgets, idempotency, attempts, usage | Reused and extended | Existing `AiGateway` reservation/settlement/release/uncertain paths retained; usage hooks added; unknown provider cost stays `null`; fallback requires both approved data policies and at most two attempts. |
| Workflow instruction screening | Implemented and tested | `src/ai/workflow-instructions.ts` holds sensitive/conflicting/unknown intent and asks about missing facts before any provider call; route audits `workflow_instruction_hold`. |
| Workflow approval/activation/rollback | Implemented and tested | `/ai-workflows/activate`, `/deactivate`, `/rollback`; explicit approval, admin + `publish_rules`, CSRF, expected active version, append-only activations, transactional `workflow_rules` replacement, structured-form rules preserved, unsent AI drafts held, `workflow_runs` provenance. Preview still cannot send. |
| AI reply drafting | Implemented and tested | `/case/:id/ai-reply` via `draft_reply`; bounded four-message/12 KB context, code-selected recipient, approved template facts, strict `{draft,abstain}` validation, human-approval-only outbox draft, explicit regeneration with new logical charge, no sender calls or outcome changes. |
| Durable deferred work | Implemented and tested | Encrypted bounded `ai_deferred_inputs` replay; fair atomic leases, restart/stale-lease recovery, bounded attempts, cancel/reconcile, expiry, deleted-source recovery, paused/revoked authorization checks, pricing-version review, no uncertain redispatch. `npm run ai:worker -- --once` and optional in-process worker. |
| Agent 2 usage hooks | Implemented and tested | `src/ai/usage-hooks.ts`: immutable tenant-scoped settled/released/uncertain events with operation, task, provider/model, prompt/pipeline/pricing versions, credits, currency, usage state, known provider cost, reason and UTC time. `CollectingAiUsageHooks` used in tests. Credit rules/pricing/allowances/capacity benchmark remain Agent 2 work. |
| Agent 3 delivery handoff | Implemented contract and columns | `outbox.source_ai_operation_id`, `outbox.source_workflow_version_id`, `needs_approval=1`; documented in `docs/activation-email-contract.md`. Mailbox lifecycle/health, delivery-intent ledger and uncertain-send review remain Agent 3 work. |
| Live provider quality/cost/legal checks | **BLOCKED** | Requires privately configured keys, approved Groq DPA/ZDR and Gemini paid-service terms, owner-approved rate card and explicitly authorized spend budget. No secrets were requested or stored in chat. |
| Production migration/deployment/public launch | **BLOCKED** | No production DB migration, deployment, live send or external provider call performed. Do not call this launch-ready. |

## API, error, permission and schema contracts

- Full contract: [`agent-1-contract.md`](agent-1-contract.md) §§2–9; owned runtime contract: [`ai-runtime-contract.md`](ai-runtime-contract.md); Agent 3 delivery contract: [`activation-email-contract.md`](activation-email-contract.md).
- New/changed routes: `POST /platform/groq`, `POST /ai-workflows/activate`, `POST /ai-workflows/deactivate`, `POST /ai-workflows/rollback`, `POST /case/:id/ai-reply`. Existing `/ai-workflows/draft`, `/ai-workflows/preview`, `/ai-usage`, `/case/:id/draft` remain authoritative.
- Worker commands: `npm run ai:worker -- --once`; compiled equivalent `node dist/src/cli/ai-worker.js -- --once`. Optional server interval uses `AI_DEFERRED_WORKER_INTERVAL_MS`.
- Error/result matrix, permissions and HTTP behavior: [`agent-1-contract.md`](agent-1-contract.md) §7.
- Schema: guarded additive v2 AI tables/columns while `PRAGMA user_version` stays `4`: `workflow_active_versions`, `ai_deferred_inputs`, `ai_task_queue` recovery columns, `workflow_rules.source_workflow_version_id`, `outbox.source_ai_operation_id`, `outbox.source_workflow_version_id` and indexes. Existing rows remain valid with `NULL` sources.

## Source, license and version ledger

The dated ledger is in [`agent-1-contract.md`](agent-1-contract.md) §10. Installed exact versions are `groq-sdk` 1.6.0 (Apache-2.0) and `@google/genai` 3.9.0 (Apache-2.0); legacy `@google/generative-ai` was removed. Primary pages fetched/reviewed on 2026-12-12 include Groq Structured Outputs, Vision, Supported Models, Services Agreement, Your Data, official `groq-typescript` README/npm metadata, Gemini API libraries, Structured Outputs, Gemini 3.8 Flash model card and Gemini API Additional Terms. No owner-approved price card, Groq DPA acceptance, model-quality evaluation, invoice or live cost measurement is implied by those citations.

## Private configuration and migration/rollback

Private configuration instructions are in [`agent-1-contract.md`](agent-1-contract.md) §11: set `SECRETS_ENCRYPTION_KEY` outside the database; save `gemini_api_key`/`groq_api_key` only through the platform console; set server-owned `AI_RUNTIME_POLICY_JSON` with dated provider policies, exact approved model IDs, bounded task routes and Agent 2's approved credit policy; optionally set `AI_DEFERRED_RETENTION_HOURS` and `AI_DEFERRED_WORKER_INTERVAL_MS`; privately record legal/DPA/ZDR/price/spend approvals before enabling. No secrets are included here.

Migration/rollback is in [`agent-1-contract.md`](agent-1-contract.md) §8 and [`activation-email-contract.md`](activation-email-contract.md): back up the database and external secrets key, run the normal boot migration, keep `user_version = 4`, and restore a pre-upgrade backup with its matching application version for rollback. Purge `ai_deferred_inputs` on rollback because an old build does not understand its retention rule. Do not decrement `user_version` or delete immutable ledger/version rows. No production migration was performed.

## Verification evidence (no secrets)

| Check | Command / environment | Result |
|---|---|---|
| Focused Agent 1 tests | `npx vitest run test/agent1-provider-runtime.test.ts test/agent1-workflow-activation.test.ts test/agent1-reply-deferred.test.ts test/agent1-browser.test.ts` | 9 + 7 + 12 + 1 = 29 tests passed (browser test runs with a provisioned Chromium binary). |
| Baseline AI/runtime route proofs | `npx vitest run test/ai-runtime.test.ts test/ai-workflow-routes.test.ts test/gemini-model.test.ts test/bughunt4.test.ts test/pipeline-order-proofs.test.ts` | 31 tests passed after strict `providerPolicies` were added to synthetic fixtures. |
| Typecheck | `npm run typecheck` | Passed. |
| Build | `npm run build` | Passed; compiled `dist/src/cli/serve.js`, `dist/src/cli/ai-worker.js`, `dist/src/ai/providers/groq.js` present. |
| Full suite without browser binary | `npm test -- --reporter=dot` | 131 files passed, 1124 tests passed, 2 documented browser skips. |
| Full suite with real Chromium and fake provider | `LD_LIBRARY_PATH=/tmp/al2023/lib FONTCONFIG_PATH=/tmp/fonts HOME=/tmp PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/tmp/chromium npm test -- --reporter=dot` | **131 files passed, 1127 tests passed, 0 skipped.** Chromium was provisioned from the npm registry into `/tmp` for this run; no browser binary or secret is committed. |
| Real browser flow | `test/agent1-browser.test.ts` with `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/tmp/chromium` | Passed: real login, clearly labelled `FAKE PROVIDER (test-provider)`, AI draft creation and explicit workflow activation; asserted no send, no approval, no page errors and approval-only outbox draft. |
| Responsive browser regression | `test/responsive.test.ts` with the same Chromium | Passed across admin/officer routes, light/dark themes and 1280/1024/768/480/360 px. A small additive `data-theme` fix was made to the register page so this real-browser assertion is meaningful. |
| Compiled mock boot | `node dist/src/cli/serve.js` on `0.0.0.0:4319` with `MODE=mock`, temp DB, no AI policy | Server listened; `/` redirected to `/setup` (302), `/login` returned 302; clean SIGTERM. `node dist/src/cli/ai-worker.js -- --once` logged `idle — policy_not_configured; no provider work`. |
| Browser/compiled logs | Captured in `/tmp/agent1-final-full-suite.log` and process logs | No provider secrets, raw customer text, stack traces with secrets or raw model output were included in committed evidence. |

All provider-bound tests use fake executors, synthetic SDK HTTP or a clearly labelled fake provider. They prove wiring, isolation, authorization, accounting and human-only release gates; they do **not** prove model accuracy, provider quality, legal approval or cost.

## Handoffs

- **Agent 2:** subscribe to `AiUsageHooks` (`src/ai/usage-hooks.ts`) for real settled/released/uncertain usage facts. The gateway remains the only credit authority; one logical operation settles one reservation once. Pricing, allowances, purchases, refunds, expiry and the customer usage/capacity benchmark remain Agent 2 decisions. See [`agent-1-contract.md`](agent-1-contract.md) §5.
- **Agent 3:** preserve `outbox.source_ai_operation_id` and `outbox.source_workflow_version_id`, treat `workflow_policy_changed_held_draft` as a hold, and keep `/case/:id/draft` as the human release path with current suspension, sender, permission, claim and internal-note gates. See [`activation-email-contract.md`](activation-email-contract.md) and [`agent-1-contract.md`](agent-1-contract.md) §9.
