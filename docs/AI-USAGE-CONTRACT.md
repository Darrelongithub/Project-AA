# AI usage, credit and payment contract (implementation note)

Status: **implementation + local test evidence only.** Paid top-ups, model
spending, production migration and deployment remain **OFF/BLOCKED** until the
owner approves the commercial terms and provider/legal evidence listed below.
No number in this document is an approved price, allowance or service-level
commitment unless a deployment's `AI_CREDIT_TERMS_JSON` says so.

This describes what the code actually does as of branch
`arena/07a7c6a8-project-aa`, based on `main@8fa7ab63e8e4e0ce5d61e22937861b01782d0958`.
Primary surfaces:

| Concern | Code |
| --- | --- |
| Journal, lots, reservations, reversal debt | `src/ai/credits.ts` |
| Deployment policy and provider budget | `src/ai/policy.ts`, `src/ai/gateway.ts` |
| Approved commercial facts, UTC grants/expiry | `src/billing/credit-terms.ts` |
| Products, orders, verified fulfillment | `src/billing/ai-topups.ts` |
| Checkout consent/initiation and schedule | `src/billing/topup-checkout.ts` |
| Signed notice routing, refunds/disputes, GET-only reconciliation | `src/billing/topup-reconciliation.ts` |
| Startup/minutely sweep, operator resolution | `src/billing/credit-maintenance.ts`, `src/cli/aiCredits.ts` |
| Base processing admission | `src/billing/processing.ts`, `src/pipeline/index.ts` |
| Owner view | `src/web/credit-usage.ts` (`/ai-usage`, `/billing`) |
| Operator view and alerts | `src/web/platform-usage.ts`, `src/ops/credit-health.ts` |
| Additive schema | `src/db/ai-commerce-schema.ts`, `src/db/ai-schema.ts` |

## 1. Ownership and separation

* The **organization** is billed and owns every credit lot. A top-up order,
  purchase, reversal, hold and grant all carry `organization_id`.
* Staff activity and automatic workflow activity are separate attribution:
  `ai_credit_ledger.actor_kind` is `staff`, `workflow`, `system` or
  `platform`; staff operations also record a staff id. Workflow usage is never
  presented as an individual's usage.
* A provider **expense** is recorded in the platform budget journal
  (`ai_provider_budget_reservations` and `ai_usage_events`) and is distinct from
  a customer **charge** (`ai_credit_ledger`, entry types `purchase`, `grant`,
  `reserve`, `settle`, `release`, `reversal`). A provider attempt with no
  reported cost stays `unknown`; it is never zero.
* Provider cost currency and customer credit currency are explicit,
  independent three-letter codes. A deployment does not need them to match.

## 2. Integers, versions and journal rules

* Credits and money are integer minor units. No floating-point balance is
  stored; display formatting is separate.
* Products are immutable per `(product_key, pricing_version)`; orders copy the
  product's amount, currency, credits and version at creation. Commercial terms
  are immutable per `terms.version` and bind the exact runtime policy SHA-256
  plus owner/legal/provider/Agent1/Agent3 evidence references.
* `ai_credit_ledger` is append-only. SQLite triggers reject `UPDATE` and
  `DELETE`. Every row has a unique `business_key`; duplicates are no-ops, not
  second charges. Payment events carry a unique
  `(provider, provider_event_id)` and a body hash; a replay with different facts
  is an error.
* There is no second balance book. Balances are projections of the journal
  (`ai_credit_lots` + reservations), rebuilt from the ledger; tests assert that
  deleting/updating the journal fails.

## 3. Balances and states

`AiCreditLedger.balance(org, now)` reports:

| Field | Meaning |
| --- | --- |
| `includedGranted`, `purchasedGranted` | Credits ever granted, by source |
| `includedRemaining`, `purchasedRemaining` | Unexpired, unspent units |
| `reserved` | Units held by `active`/`uncertain` reservations |
| `used` | Settled units, net of approved task refunds |
| `reversalDebt` | Purchased units clawed back after they were spent |
| `paymentHold` | A payment adjustment is open or the lot is not fully backed |
| `available` | Remaining − reserved − debt (may be negative) |
| `spendingAllowed` | `available > 0 && !paymentHold` |

Reservation states: `active` (pre-dispatch hold), `settled` (customer charge),
`released` (validated no-result/known failure), `uncertain` (outcome unknown;
stays held until reconciliation). Expiry is a journal event, not a deletion.

Allocation is configuration (`allocationOrder`, currently
`expiry_then_included_then_purchased`): earliest expiry first, then included,
then purchased. Settlement records the exact lots it consumed, so a later task
refund returns units to the original lots and expiries rather than minting a new
generic lot. Refunds are idempotent by hashed replay key and cannot exceed what
was settled.

**Expiry/rollover.** Included grants expire at the first UTC month boundary
after `allowance month + rolloverMonths`; purchased lots expire after the
product's `expiry_days`. Expired unused units are journaled out and cannot
create debt. A reversal of purchased units that were already spent or expired
creates `reversalDebt` and `paymentHold`; new spending is blocked, including
when other credits exist, until an operator records an approved resolution.

**Included grants.** `ensureIncludedCredits` grants once per organization per
UTC eligibility month, regardless of subscription renewal date or terms version.
It requires an eligible non-suspended, active paying subscription or an approved
trial. Terms version changes must be pinned with `pinCreditTerms`; a runtime
that presents a different version is refused rather than silently re-priced.

**Subscription period vs usage period.** The subscription's
`current_period_start/end` drive access and renewal. AI usage, included grants,
processing admissions and plan usage reset on the **UTC calendar month**, not
the subscription anniversary. This is shown on `/ai-usage`; it is a deliberate
policy choice, not an inferred billing period.

## 4. One logical task, one charge

* The gateway dedupes by `(organization, task, idempotency key)` before any
  dispatch. A duplicate returns `duplicate` and does not reserve again.
* One customer reservation covers a logical task. Provider retries and a
  primary→fallback attempt are inside that one operation and cannot create a
  second customer charge.
* `validateOutput` runs before settlement. Invalid or missing output becomes
  `no_result` and releases the hold. A known provider rejection/timeout is
  `released` only when the adapter can prove no usable result was delivered;
  generic/timeout exceptions are `uncertain` and remain held.
* Regeneration is a **new logical task** with a new idempotency key, and is
  charged separately. The UI states this next to the workflow's estimated
  credits. A retry of the same generation reuses the key and is free.
* Partial documents: extraction may store a partially read document with a
  capped confidence; the customer is charged only for the authorized AI task
  that ran, not per page. If no AI ran, no AI credit is charged. Local OCR and
  template replies consume the base processing allowance, not AI credits.
* Unknown provider cost: the provider budget journals `reserved`/`unknown` and
  the daily platform cap counts unknown units at their reserved worst case.
  Timeouts alone never release a customer hold. An operator must reopen and
  reconcile the operation with a ticket reference.

## 5. Processing allowances (no AI charge)

`admitProcessing` is an admission gate for **every** inbound message (including
parked and failed ones): one slot per hashed `(organization, message id)` per
UTC month, with the attachment count fixed on first admission. It applies only
when billing enforcement is `enforce` and an approved terms document exists.
Template replies and local deterministic work do not consume AI credits.
Exceeding `monthlyMessages` or `monthlyAttachments` fails closed; a retry of the
same message does not consume a second slot.

This is a bounded base-service allowance, not unlimited free processing. The
numeric values are **not approved** and ship only inside
`AI_CREDIT_TERMS_JSON`.

## 6. Prepaid top-ups

### Gates

`topupContext` returns a context only if:

1. `AI_TOPUPS_ENABLED=1` (sales) or `AI_TOPUPS_RECONCILE_ONLY=1` (read-only
   reconciliation);
2. an approved, valid `AI_CREDIT_TERMS_JSON` exists;
3. Paystack secret is present;
4. test secret (`sk_test_`) is used outside `MODE=live`;
5. a live secret (`sk_live_`) is used only with `MODE=live` **and**
   `AI_TOPUPS_LIVE_APPROVAL` equal to the approved terms version.

No route or checkout is registered by default; `test/ai-topups-disabled.test.ts`
asserts that. Sales additionally require the caller to be an active, non-demo
workspace administrator **named as a billing owner** in the pinned terms, the
organization to have credit access and no pause/debt/hold, and (in live mode) a
stored Gemini credential plus a configured live task.

### Server-owned SKU

The browser posts only `product_id`, the pre-consent `intent`, the terms version
and the one-time consent field (plus CSRF). Credits, amount, currency, quantity
(one pack), organization and pricing version come from the server-side product
row. Orders copy them. A browser cannot choose credits or price.

### Consent and initiation

A one-time consent is recorded before card initialization in the same immediate
transaction as the order and check schedule. Its text explicitly says it does
**not** authorize renewal or automatic overage and that refunds reverse credits.
A duplicate POST reuses the existing intent and does not initialize a second
checkout. `/billing/ai-topups/return` is GET-only and **never** grants credits or
changes the subscription; it redirects to `/ai-usage#orders`.

Recurring subscription consent is a separate table and flow
(`billing_subscriptions.consent_*`). A top-up never restarts a canceled
subscription, never adds a reusable authorization and never changes renewal.

### Verification and fulfillment

The existing raw-body Paystack webhook verifies `x-paystack-signature`
(HMAC-SHA512) before routing. `routeSignedTopup` runs before subscription
handling for `ai-` references. It verifies the transaction against Paystack
(`GET /transaction/verify/:reference`) and requires:

* status `success` (for a purchase), test/live `domain`, card channel;
* exact reference, amount in subunits, currency, customer email digest;
* metadata binding to this attempt, organization, order, product and immutable
  pricing version;
* payment time not before consent and not after the checkout window.

A signed notice that does not match, an unknown order, a reused reference in
another tenant or order, or a conflicting event body is refused and leaves
credits unchanged. The purchase key is `topup:<provider>:<reference>`; the lot
key is `topup-lot:<provider>:<reference>`. Fulfillment writes the verification,
purchase ledger entry, order status, payment event and projection in one
transaction. Duplicate, delayed and out-of-order webhook/callback/reconciliation
deliveries are no-ops. The success callback URL alone grants nothing.

### Failed and expired checkout

A failed/abandoned/expired transaction is recorded as `failed` with a check
code and no credits. A delayed success after an expiry is held for review, not
credited. A payment that succeeded within the window but arrived after an
expiry is credited once, because the verification facts—not the webhook
arrival time—decide. A later failure notice cannot undo a verified success.

### Refunds, partial refunds, disputes

Before every decision the reconciler re-reads the transaction's refunds and
disputes with **scoped GETs** (`/refund?transaction=…`, `/dispute?transaction=…`)
and refuses incomplete or mismatched pages. Amounts are integer subunits.

* Each adjustment has a stable case key (`refund:<id>` or `dispute:<id>`), and a
  refund linked to a dispute shares that dispute's key so one loss is reversed
  only once.
* `processed` refunds and merchant-accepted disputes create append-only
  reversal entries for the refunded fraction, rounded down cumulatively; total
  reversal can never exceed the purchase. A failed refund or declined dispute
  closes the case without reversing.
* `refund.pending/processing/needs-attention/failed`, open disputes and a
  received refund/dispute notice without a fully verified provider image place a
  `paymentHold` and block spending. A partially refunded purchase keeps its
  unrefunded units available.
* Reversals after units were consumed create debt, not a silent negative lot
  hidden by other credits.
* Chargeback = a dispute resolved against the merchant (merchant-accepted), not
  the mere creation of a dispute.

### Reconciliation and restarts

`reconcileTopups` processes at most 10 due orders per run using GET-only
verification. The server runs `runCreditSweep` at startup and every minute; it
also expires lots, ensures included grants and evaluates alerts. The AI sweep
does not depend on the subscription sweep or on Paystack being configured.
`npm run ai:credits -- inspect` prints open holds/orders and health;
`npm run ai:credits -- sweep --apply` runs the same local maintenance;
`npm run ai:credits -- resolve <file> --apply` records an operator decision.

**Pilot/test grants.** `npm run ai:credits -- grant <file> --apply` records a
controlled manual grant from a JSON file with `organizationId`,
`approvedByStaffId` (an active platform administrator), `credits`, `currency`
(must equal the configured AI credit currency), `reason`, `businessKey`
(idempotency key) and optional `expiresAt`. The entry is a `manual` ledger
grant with `amount_minor = 0` — no payment is claimed — and replaying the same
business key with the same facts is a no-op; reusing it with different facts
is refused. The grant is audited (`ai_pilot_credits_granted`). Credits never
bypass the owner-approved deployment policy, provider data policies, trusted
adapters, spend/rate budgets, or a workspace AI pause: the gateway re-checks
all of them before any dispatch. Installation AI credentials likewise require
working `SECRETS_ENCRYPTION_KEY` encryption (saves are refused without it, and
legacy plaintext AI rows are never used), are filed under the single resolved
platform-secret owner (the named `primary_organization_id` tenant), and a
workspace's `ai_paused` switch is set from the platform console.

**Workspace enablement (customer opt-in).** AI is disabled by default for
every workspace. A home-workspace administrator enables it from AI usage
(`/ai-usage`) only after accepting the current versioned extra-cost
disclosure (`ai-extra-cost-v1` in `src/ai/workspace-ai.ts`): the server
recomputes the disclosure SHA-256 and validates the version and explicit
acceptance, then records actor and timestamp in organization settings and
writes a `workspace_ai_cost_disclosure_accepted` audit row. Dispatch
requires every gate open at once — customer-enabled with *current*
acceptance, not operator-paused (`ai_paused`), not suspended — on top of
the deployment policy, trusted provider, budget and prepaid-credit gates,
for foreground and deferred-replay work alike. The platform Resume action
only clears `ai_paused`; it cannot enable a customer-disabled workspace or
substitute for a missing/stale acceptance. Credits cannot be bought for a
disabled workspace (checkout eligibility uses the same gate). AI remains
extra-cost only: `monthlyAiCalls` is 0, there is no automatic top-up and
no automatic overage. The provider/data-sharing disclosure and consent are
tracked separately and are **not** implemented by this acceptance — do not
treat enablement as data-sharing consent. Verified in
`test/workspace-ai-enablement.test.ts` (15 tests, counting fake providers).

## 7. Operator resolution (never inferred)

Unknown provider costs and aged holds are resolved only by an explicit
platform administrator (`staff_users.is_platform_admin=1`, active, non-demo,
workspace admin) with a ticket reference:

* `no_result`: only an `uncertain` operation with a verified absence of a
  usable result can release the customer hold.
* `expense`: a provider budget hold may be set to a reported integer cost in the
  recorded currency with evidence. This records provider expense; it does not
  silently charge the customer.

Ticket replay with the same facts is idempotent; a different decision for the
same ticket is refused. Recorded actions are appended to
`ai_operation_reconciliations`.

## 8. Customer and platform views

`/ai-usage` (own, non-demo workspace administrator; `no-store`) shows the UTC
period, subscription period, included/purchased/reserved/available balances,
task and actor breakdown, warnings, pending/uncertain holds, versioned products,
one-time checkout (when enabled), top-up orders and refund status. `/billing`
adds the reset-period explanation and links to history. Drafts show the
regeneration charge implication. Staff (non-admin) receive 403 and no prices,
balances or billing email. The platform console adds per-tenant/provider/model
attempts, retries, unknown/unpriced usage, open reservation age, top-up review
cases, net top-up activity and alerts. It shows no messages, addresses,
documents, tokens or secrets. When alert configuration is absent it says
**"Alerts not configured"** rather than implying coverage.

## 9. Alerts and runbook

Alerts are local log rows (`ai_usage_alerts`), not a paging service. Configure
`AI_USAGE_ALERTS_JSON` with exactly six positive integers:

```json
{"unknownCosts":1,"agedMinutes":60,"paymentFailures":1,"pendingMinutes":30,"escalateMinutes":120,"repeatMinutes":60}
```

Each metric opens once, repeats no more often than `repeatMinutes`, escalates to
`critical` after `escalateMinutes`, and writes a `resolved` row when it clears.
Daily provider budget alerts are not configured by this object; the separate
provider daily cap is in the approved runtime policy.

| Signal | Action |
| --- | --- |
| Unknown provider cost / unmatched request | Stop new paid dispatch for the tenant if unresolved; inspect the operation; do not zero it; resolve with ticket evidence. |
| Aged active/uncertain hold | Check the gateway operation and provider dashboard; reconcile or escalate; do not release on time alone. |
| Pending top-up | Run `npm run ai:credits -- inspect`; verify with Paystack by reference; never grant from a callback URL. |
| Payment webhook failure / open adjustment | Preserve the raw notice, re-read scoped refund/dispute lists, keep `paymentHold` until verified, then reconcile. |
| Provider quota/limit | Reduce concurrency/queue (bounded), obtain an approved paid quota or model change; do not create extra accounts. |
| OCR saturation | Bound OCR workers; queue locally with fairness; do not drop mail silently. |
| SQLite `busy`/multi-process need | Measure; move to PostgreSQL/coordinated queue only after a documented assessment. No horizontal SQLite claim. |

There is no 24/7 staffing, paging or uptime guarantee in this repository.

## 10. Approval gates (all currently open)

Before enabling paid top-ups in any environment:

- [ ] Owner approves exact included credits, rollover months, monthly
  messages/attachments, top-up products, prices, expiry, warning thresholds and
  refund/consumed-credit policy in `AI_CREDIT_TERMS_JSON`, with a version and
  timestamp.
- [ ] Provider/legal approvals are recorded, including local tax/consumer terms.
- [ ] Agent1 confirms reservation/failure/regeneration semantics against
  `src/ai/gateway.ts`; Agent3 confirms the authoritative mailbox
  allowance/release API and integrated acceptance. The interim
  `src/billing/mailbox-meter.ts` projection is **not** an Agent3 API.
- [ ] A test-mode Paystack transaction is verified and reconciled with evidence
  (this repository currently has **none**).
- [ ] No real charge, refund, model spend or production migration has been
  executed.

## 11. Test evidence in this branch

| Area | Test |
| --- | --- |
| Four process/SQLite reservations, restart, append-only, grants/reset/rollover | `test/ai-accounting.test.ts` |
| Checkout owner/CSRF/price/tamper/callback/duplicate/delayed/refund/dispute/cancellation | `test/ai-topup-payments.test.ts` |
| Top-ups disabled by default | `test/ai-topups-disabled.test.ts` |
| Foreground billing routes, access, roles | `test/billing-*.test.ts` |
| Workload spec/split/labels and file-backed pipeline | `test/workload-benchmark.test.ts` |

`test/ai-topup-payments.test.ts` intercepts Paystack HTTP with an in-process test
double. It proves request/response handling and idempotency, **not** merchant
sandbox behavior. A provider sandbox response shape, a real webhook delivery and
a real refund remain unverified and are listed as BLOCKED in the delivery table.

## 12. Migration and rollback

The schema is additive (`AI_COMMERCE_SCHEMA` appended to
`AI_SCHEMA_INDEXES_AND_TRIGGERS`); existing tables and the legacy ledger shape
are preserved, and new tables are `IF NOT EXISTS`. Startup uses the existing
`ensureSchema` path. There is no destructive migration in this branch.

Rollback: stop paid sales (`AI_TOPUPS_ENABLED=0`), leave reconciliation-only mode
if needed, back up the database, and deploy the previous binary. Do **not** drop
the journal tables: they are the audit record. If a full schema rollback is ever
required, restore from the pre-deployment backup after reconciling open holds and
orders; document any credits granted during the window. No production migration
has been run.

**Keep live AI disabled across any rollback to a pre-PR-#73 binary.** Older
binaries are unsafe for live AI in two ways this branch fixes: they will use
legacy plaintext AI credential rows (no fail-closed refusal, no ciphertext-only
requirement), and they do not enforce the workspace opt-in gate
(`ai_enabled` + current extra-cost acceptance are ignored, so a
customer-disabled workspace can dispatch if the deployment policy and
credits allow). Therefore, before and during any rollback: keep the deployment
AI policy disabled (no approved `AI_RUNTIME_POLICY_JSON` with `enabled: true`),
save no provider credentials, and leave top-up sales off. Only re-enable live
AI after returning to a binary containing the fail-closed credential handling
and the workspace opt-in gate, and re-verifying every workspace's
`ai_enabled`/acceptance settings and the operator `ai_paused` state.
