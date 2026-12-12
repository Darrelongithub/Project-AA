# AI usage, prepaid payments and workload delivery — 2026-12-12

Branch: `arena/07a7c6a8-project-aa`
Base: `main@8fa7ab63e8e4e0ce5d61e22937861b01782d0958`
Extends existing primitives (`src/ai/credits.ts`, `src/billing/ai-topups.ts`,
Paystack billing, AI policy/usage/schema, existing console). **No competing
ledger and no UI redesign.**

Status: **implementation + local evidence. Paid activation is OFF.** No real
charge, refund, model spend, production migration or deployment was performed.
No numeric allowance, top-up price or commercial term is owner-approved.

## Implemented

| Area | What exists now |
| --- | --- |
| Accounting | Append-only integer journal with unique business keys, lots, allocator, reservation/settlement/release/uncertain states, expiry/rollover, UTC grants, task refunds to original lots, cumulative-floor reversals and debt/payment holds. Provider expense and customer charge are separate journals. |
| Attribution | Ledger and operations record organization + actor kind + staff id where applicable; workflow usage renders as automatic workflow, never a person. |
| Processing | One admission per `(organization, message id, UTC month)` with fixed attachment count and fail-closed message/attachment caps (only under enforce + approved terms). No AI charge for template/local replies. |
| Top-ups | Gated server-owned SKU/version/amount/quantity/currency/org, designated billing owner + admin + CSRF, one-time consent before initialization, no client-chosen price, GET-only return. |
| Payments | Existing verified Paystack flow extended for `ai-` references: raw HMAC, status/amount/currency/reference/org/metadata/email/domain/channel/time checks, transactional idempotent fulfillment, duplicate/delayed/out-of-order safety, failed/expired handling. |
| Adjustments | Scoped GET refund/dispute re-reads, stable case keys, linked dispute/refund single reversal, partial/full refunds, chargeback on merchant-accepted, open-case payment holds, reversal debt after spend. |
| Recovery | Startup + minutely local credit sweep independent of subscriptions/provider credentials; GET-only reconciliation of due orders; operator `inspect`/`resolve` with ticket evidence and explicit platform-admin grant. |
| Surfaces | `/ai-usage` owner balances/period/tasks/holds/prices/history; `/billing` period explanation/history; workflow regeneration charges; platform usage/alerts panel with explicit “Alerts not configured”. |
| Benchmark | Frozen 1,000-message labelled corpus (600 calibration / 400 held-out), objectives frozen first, real pipeline + file-backed SQLite + local OCR + fake sender, restart/replay, concurrent workers, local negative control. |
| Economics | `npm run capacity:plan` for 1/5/10/20/50/100 workspaces × low/base/high, burst, storage/CPU/RAM, provider estimate, fees, support sensitivity; triggers/runbook in `docs/capacity-plan.md`. |

## Tested (this branch)

* **130 test files / 1,125 passed / 1 skipped** (`npm test`), `npm run typecheck`
  and `npm run build` pass.
* `test/ai-accounting.test.ts` (8): four separate processes reserving one 5-credit
  lot (one reserved, three blocked), restart with SQLite integrity/foreign-key
  checks, append-only triggers, UTC grant/reset/rollover, approval/version gates,
  split settlement, task refunds, expiry, reversal/debt, regeneration, failed
  tasks, unknown-cost operator resolution, timeout uncertain hold, alert
  dedupe/escalation/resolution, unconfigured sweep safety.
* `test/ai-topup-payments.test.ts` (17): app route role/CSRF/tenant isolation,
  server-owned price, return URL grant-free, raw signature, duplicate checkout
  and webhook, delayed failure, missed webhook sweep, wrong
  amount/currency/reference/domain/metadata/order/version/customer, expired/late
  payment, partial/full refunds, chargeback, cross-tenant reference reuse,
  cancelled subscription unchanged and no subscription checkout/payment rows.
* `test/workload-benchmark.test.ts` (3): frozen spec/split/whole groups,
  deterministic hash, no content leakage, real pipeline restart/replay, local
  OCR exact fields, no provider calls, negative-control OCR loss.
* Existing focused suites: `ai-runtime`, `ai-topups-disabled`,
  `ai-workflow-routes`, `billing-*`, `mailbox-invariants`, `saas-readiness`.

## Measured workload (synthetic, single host)

From `docs/workload-results-2026-12-12.json` (held-out, current config):
400 messages/288 cases; critical fields 111/112 (100% native PDFs); false
parking/intake/wrong links/routing mismatch 0; unsupported replies/auto-sends 0;
errors/SQLITE_BUSY 0; restart handled; p95 2,783 ms; 15.1 msg/s; 96 ms CPU/message;
15.1 KiB SQLite growth/message; 838 MiB peak RSS; provider calls 0.
The no-OCR control read 64/112 documents, quantifying local OCR dependence.
This is not production capacity. Paid model results are **BLOCKED**.

## Blocked / not claimed

| Item | State |
| --- | --- |
| Owner-approved allowances, top-up prices, expiry, refund/consumed-credit policy | **BLOCKED** — no approved values shipped; `AI_CREDIT_TERMS_JSON` absent by default |
| Provider/legal approvals, live Paystack approval, real paid activation | **BLOCKED** — flags off; no live approval env |
| Test-mode Paystack transaction, real webhook delivery, real refund/dispute | **BLOCKED** — only an in-process HTTP test double; merchant sandbox unverified |
| Screenshots | **BLOCKED** — no secret-free authenticated browser session was captured; no payment evidence to show |
| Paid Gemini/local model comparison and billed token/cost data | **BLOCKED** — no budget/provider approval; no model calls |
| 1,000 external messages | Not done; fake sender only |
| PostgreSQL/multi-process/SQLite horizontal scaling | Not claimed; assessment required at 50–100 workspaces |
| Agent1 gateway semantics sign-off; Agent3 authoritative mailbox count/release API | **Open** — interim `src/billing/mailbox-meter.ts` projection is not Agent3’s API |
| 24/7 paging/uptime | Not claimed; local alerts only |

Known implementation gaps: the benchmark runs in billing `observe` mode (so the
base processing gate is proven by unit tests, not by the workload); local OCR
missed one rendered document; `reconcileTopups` has no provider sandbox evidence;
platform alerts are log rows, not paging; no browser screenshot flow.

## Operator setup (no secrets in files)

```bash
# Disabled by default. Do not enable until approvals below are recorded.
AI_TOPUPS_ENABLED=0
AI_TOPUPS_RECONCILE_ONLY=0

# Required only for a specifically approved deployment:
BILLING_ENFORCEMENT=enforce
AI_RUNTIME_POLICY_JSON='<approved runtime policy JSON>'
AI_CREDIT_TERMS_JSON='<approved terms JSON, runtimeSha256 pinned>'
AI_USAGE_ALERTS_JSON='{"unknownCosts":1,"agedMinutes":60,"paymentFailures":1,"pendingMinutes":30,"escalateMinutes":120,"repeatMinutes":60}'
# PAYSTACK_SECRET_KEY and PUBLIC_APP_URL are deployment secrets/settings,
# never committed. Live mode additionally requires MODE=live and
# AI_TOPUPS_LIVE_APPROVAL equal to the approved terms version.

npm run typecheck && npm test && npm run build
npm run ai:credits -- inspect
npm run ai:credits -- sweep --apply
npm run bench:workload -- --split=both --config=all
npm run capacity:plan
```

Create a paid product only through an operator action with an approved price
source and expiry; `AiTopupService.createProductVersion` refuses incomplete
approval. No product or order is seeded by this branch.

## Migration and rollback

Additive schema only (`src/db/ai-commerce-schema.ts`, appended to the existing
AI schema indexes/triggers). Existing tables and legacy ledger rows are
preserved; no destructive migration. Rollback: disable sales
(`AI_TOPUPS_ENABLED=0`), optionally run reconcile-only, back up, deploy the
previous binary. Do not drop journal tables; restore from a pre-deployment backup
after reconciling holds/orders. No production migration was executed.

## Sources (accessed 2026-12-12)

* Gemini pricing: https://ai.google.dev/gemini-api/docs/pricing
* Gemini rate limits: https://ai.google.dev/gemini-api/docs/rate-limits
* Paystack Kenya fees: https://support.paystack.com/en/articles/2130306 and
  https://v4.paystack.com/ke/pricing?localeUpdate=true
* Paystack refunds/disputes: https://paystack.com/docs/payments/refunds/,
  https://paystack.com/docs/payments/manage-disputes/, https://paystack.com/docs/api/refund/,
  https://paystack.com/docs/api/dispute/

Prices/quotas are cited planning references, not live account/billing evidence.
