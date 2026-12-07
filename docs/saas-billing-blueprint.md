# Project-AA paid SaaS: research and delivery blueprint

**Research checked:** 6 December 2026. Payment-provider features and Kenyan regulatory requirements can change; re-verify with the provider and qualified Kenyan counsel before launch.  
**Implementation status:** billing is implemented for deterministic/mocked provider testing, but not live-activated. This document began as the pre-implementation research snapshot; statements below that describe the repository before the billing work are historical. Use [`saas-billing-implementation-blueprint.md`](saas-billing-implementation-blueprint.md) for current behavior, configuration, known limits and launch gates.  
**Owner-selected terms:** 7-day free trial, then KES 7,500/month; no separate pilot fee. The Kenya card setup transparently discloses a KES 3 verification debit/refund request; do not describe card setup as a zero-charge flow.  
**Logic QA:** see [`saas-billing-logic-review.md`](saas-billing-logic-review.md) for current verified behavior and remaining pre-launch risks.

## Executive recommendation

Project-AA is a configurable, organization-scoped case-intake product, not yet a hosted SaaS. The repository already has useful foundations—organization-scoped data/configuration, staff login and permissions, audit history, CSRF protections, and deployment/backup guidance—but it has no plans, checkout, payment ledger, subscription lifecycle, billing portal, or paid-access gate.

Build paid access around the **organization** (the paying tenant), not around an individual staff login. For a Kenya-first MVP:

1. Use the owner-selected free-trial and monthly price below as the initial pricing hypothesis; confirm scope, terms and unit economics before publishing.
2. Integrate a payment provider behind a small adapter. Paystack is a plausible first evaluation: its subscription API supports recurring charges with reusable card authorization, while its Kenya mobile-money documentation says mobile-money authorizations are not reusable. Therefore, do **not** market M-Pesa as automatically recurring through that channel. Treat M-Pesa as a customer-approved monthly payment/renewal flow unless Safaricom confirms that the business has access to an appropriate standing-order product and the product team deliberately implements it.
3. Let verified provider events—not a browser redirect or a client-supplied “paid” flag—activate or renew an organization. Make webhook handling authenticated, idempotent, auditable, and recoverable by reconciliation.
4. Block all paid product features as soon as the account is unpaid/charge failure is confirmed; there is no grace period. Preserve a narrow billing/recovery route so customers can restore payment or cancel, and retain data under the published retention policy.
5. Start with a single-region, persistent application host and a tested backup/restore process only for a tightly controlled pilot. SQLite is the current storage engine and is not a horizontally scalable SaaS database. Plan a PostgreSQL migration before multi-instance/high-availability scale; do not assume the current repo can simply switch database URLs.

## What exists / what is missing

| Area | Repository position | Billing implication |
| --- | --- | --- |
| Organizations / tenant data | Organization rows and tenant-aware repository operations exist; staff may be associated with organizations. | A subscription can be attached to an organization, but validate every access path against that organization. |
| Authentication | Local staff accounts, sessions, password verification, CSRF, roles and scoped permissions. | No customer self-serve organization creation/owner onboarding or billing identity workflow is present. |
| Storage | Synchronous `better-sqlite3`; WAL; one configured `DB_PATH`. | Appropriate for a single-instance pilot with persistent disk and backups, not shared multi-node SaaS operation. |
| Ingestion and jobs | Gmail/webhook ingestion, follow-ups, and CLI/scheduled tasks. | A web-page gate alone is insufficient: worker jobs, outbound mail, API endpoints and public intake need explicit, deliberate subscription policy. |
| Operations | Deployment recipe and backup/restore scripts exist. | No hosted billing callback, subscription reconciliation, customer portal, alerts or billing runbook exists. |
| Payments | No billing/payment/subscription implementation found. | All billing code and schema are new work. |

## Product and access policy to decide

### Owner-selected starting prices, trial and access scope

**Payment-method requirement:** a card is required before starting the free trial and is the planned method for the first monthly charge and automatic renewals, subject to recurring-card support and a compliant trial setup being enabled for the approved merchant account. Do not launch this promise until the selected provider's no-charge card setup and delayed first-charge flow have been tested end to end. M-Pesa is not part of this proposed card-required trial flow; decide separately whether to offer it as a manual pay-now/recovery option.

| Stage | Owner-selected price | Access and billing |
| --- | ---: | --- |
| **Free pilot / trial** | **KES 0 for 7 days** | New organization enters card details before access. Trial runs for 7 days from successful card setup. Full product features are available during the trial. No separate pilot fee. |
| **Monthly subscription** | **KES 7,500/month** | If the customer continues after the free trial, begin monthly card billing with explicit consent. Full product features continue while each payment is verified. There is no separate pilot fee. |

This is the working sequence: **card setup → 7-day free pilot/trial → KES 7,500 card charge → KES 7,500 recurring monthly**. Show the exact first charge date/amount, renewal amount/date, and cancellation path before card submission. The customer must explicitly agree to the charge after the free trial; do not charge during the free period or silently auto-convert. Confirm this sequence in customer-facing terms before implementation.

“Full access” means **no feature-tier restriction**. User/mailbox/storage/OCR/AI usage caps and support/configuration scope are not defined. Do not advertise unlimited usage until actual per-tenant costs are measured; any fair-use limit or overage must be disclosed before purchase, not introduced later as an undisclosed condition.

These prices are owner-selected starting prices, **not market-validated**. For context only, some Kenyan CRM products advertise much lower self-serve plans (Elona CRM lists KES 350–1,999/month; Easy Sales CRM lists KES 2,999–14,999/month), but they are not direct equivalents for a workflow-configured intake system with document extraction and onboarding. Track setup/support/AI costs and ask pilot customers about value and willingness to continue. [Elona CRM pricing](https://elonacrm.com/crm-pricing-kenya) · [Easy Sales CRM pricing](https://easysalescrm.com/)

Kenya checkout should display KES. Paystack currently publishes 1.5% for M-Pesa, 2.9% for local cards and 3.8% for international cards, with no integration or maintenance fee; re-confirm before launch. Approximate local-card processing on a KES 7,500 charge is KES 218. This estimate excludes hosting, support, taxes and other operating costs. [Paystack Kenya pricing](https://paystack.com/ke/pricing?localeUpdate=true)

The product does not currently meter or enforce SaaS usage quotas. Do not promise unlimited OCR/AI usage until per-tenant costs are measured; add limits and clear overage terms only after the product can count usage and warn customers. No annual discount or additional tier is recommended until pilot cost and conversion data are known.

Store the approved amount, currency, included scope, tax display, trial/pilot/renewal/cancellation terms, payment methods and refund policy in a versioned plan record; never silently mutate the terms of an existing subscription. Confirm merchant onboarding, eligibility, settlement currency, dispute/refund handling and production approval with the provider before relying on it.

### Subscription and free-trial states

Use explicit states and timestamps rather than a boolean `paid` flag:

- `card_required` — account created but no valid card setup; no product access.
- `trialing` — card setup verified; full feature access until `trial_ends_at` (7 days from setup).
- `subscription_payment_pending` — first charge or monthly renewal is being verified. No access after trial expiry unless payment is verified; for a renewal, keep access only through the already-paid `current_period_end`.
- `active` — verified monthly payment covers the current period.
- `payment_failed` — provider confirms a charge failed. If this is the first charge after trial, lock at trial end; for a renewal, retain access only through the already-paid `current_period_end`, then lock (no grace period).
- `cancel_at_period_end` — renewal is stopped; access continues only through the already-paid period.
- `canceled` / `expired` — no paid period remains; product access is blocked.

Store `trial_started_at`, `trial_ends_at`, `current_period_start`, `current_period_end`, `cancel_at_period_end`, provider customer/subscription references, last verified payment reference and append-only event/payment history. Store no raw card number or CVV. Use UTC internally and display dates/times in the user's locale.

### Immediate lockout when payment is not made

The owner policy is **no grace period: accounts cannot use product features after their free trial or already-paid period ends without verified payment**. A failed renewal does not erase time already paid for: access may continue only until `current_period_end`, never beyond it. Apply the block to all product features—case pages/actions, configuration, exports, ingestion, API work and outbound/scheduled processing. Do not delete tenant data. Keep authentication and a narrow billing-only recovery route available so the billing owner can update the card, retry/pay, cancel, view receipts and contact support. Other staff should see a clear “payment required” screen, not a broken login loop.

1. At the end of the 7-day trial, attempt the disclosed KES 7,500 monthly charge only if the customer gave explicit recurring-payment consent. Until successful payment is verified, block product access and show `payment pending` or `payment failed`.
2. For each later monthly renewal, stop product access at the paid-through boundary until the next KES 7,500 payment is verified.
3. A confirmed failure sends an email and in-app notification and shows “Update card / retry payment.” If no current trial/paid entitlement exists, lock product features immediately. If a renewal failed before the already-paid period ends, keep access only until `current_period_end`; do not extend it without a verified payment.
4. Payment callbacks can be delayed. Never mark an unpaid account as active from the browser return page. Show a distinct pending state; access is allowed only while the trial or previously paid period is still valid. At its end, block until provider verification confirms payment.
5. Cancellation stops future renewal; access continues to the already-paid-through date. After that date it becomes `canceled`/`expired` and product access is blocked.
6. A blocked tenant's pending outbound messages must not send later automatically after payment recovery; preserve existing approval gates. Reject new public submissions before processing and return a clear payment-required response.
7. Lockout is not deletion. Keep tenant data for the published retention period and preserve export/deletion request handling through the billing/support path.

### Simple billing tracker

Build one protected operator-facing **Billing** page with a compact table and a separate tenant-facing **Billing & plan** page. Do not reuse a tenant admin route as a platform-wide support console; operator access must be separate, audited and unable to browse case content by default.

**Operator overview counters:** active free trials, trials ending in 24 hours, first monthly payments pending, active subscriptions, monthly renewals pending, failed/locked accounts, and reconciliation errors. A daily digest can send the same counts and a short exception list to the owner.

**One row per organization:** organization name/ID, billing contact, state badge, trial end date or paid-through date, next KES 7,500 charge/date, last verified payment date/reference, recent failed-payment reason, selected provider/customer/subscription reference and last-updated time. Use safe filters (`card_required`, `trialing`, `subscription_payment_pending`, `active`, `payment_failed`, `canceled`) and sort by next action/due date. Add a detail view for redacted event/payment history and audit trail. Actions: open customer billing view, resend payment link/instructions, retry only through the provider flow, and issue a time-limited audited manual entitlement correction if authorized. Do not add a raw database-edit admin button.

**Tenant-facing page:** clearly show “Free trial — ends [date/time],” “Active — next card charge KES 7,500 on [date],” “Payment pending — app access paused,” or “Payment failed — app access paused.” Show only safe card brand/last-four if the provider returns it; provide update-card/payment and cancel controls. Never store card PAN/CVV or expose a reusable card authorization secret in the UI/logs.

Every state transition should be recorded with timestamp, organization, old/new state, source (`signup`, verified provider event, reconciliation, operator), provider event/payment ID and correlation ID. Alerts should notify the operator for failed/unknown payments, trials nearing expiry, callback backlog and any tenant that is blocked despite a verified payment. A reconciliation report should highlight local/provider mismatches. This makes one screen the source of operational truth rather than a spreadsheet or manually checking provider dashboards.


## Payments research (Kenya-first)

### Paystack as an MVP candidate

Paystack's developer documentation describes the subscription lifecycle as plan → subscription → invoice cycle → state change/cancellation. It documents successful charge and failed-invoice events, as well as subscription cancellation events. Its Kenya mobile-money docs say the authorization is not reusable, a new charge must be initiated each time, and successful fulfillment should wait for the webhook or transaction verification. That means the documented card subscription flow and M-Pesa/mobile-money flow are different products; do not promise automatic recurring M-Pesa charges based on a first M-Pesa payment.

**Proposed decision:** evaluate Paystack card subscriptions for automatic recurring monthly billing, and separately evaluate a manual M-Pesa “pay this month” flow. Before committing, test a real merchant account in sandbox and confirm Kenya merchant eligibility, supported channels/currency, fees, webhook signing/retries, refunds, tax receipts, settlement, dispute handling and go-live requirements. If automatic M-Pesa renewals are a must-have, ask Safaricom directly about commercial availability/eligibility for M-Pesa Ratiba/standing-order integration; do not assume consumer-facing standing orders imply a merchant API is available to this app.

### Safaricom Daraja

Safaricom's developer portal documents M-Pesa APIs (including M-Pesa Express/STK Push and C2B), sandbox-to-production onboarding, asynchronous callbacks and a requirement for an M-Pesa account and portal access for going live. A payment callback listener must be available over HTTPS. For any future Daraja integration, reconcile callbacks idempotently and verify transactions server-side; do not infer payment success from the STK request response alone. A manual monthly renewal is not the same thing as a recurring debit.

### Payment security rules

- Keep provider secret keys in the deployment secret manager, never in browser code, repository, database settings export, audit text or logs.
- Verify webhook authenticity using the provider's documented signature mechanism against the **raw request bytes** before parsing/trusting the event.
- Use provider transaction/event IDs as idempotency keys and enforce uniqueness in storage. Duplicate and out-of-order callbacks must not double-charge, double-extend a period, or reactivate a canceled account incorrectly.
- Verify amount, currency, merchant/account, expected customer/organization, reference, status and plan against server-side pending checkout data. Reject mismatches and record a redacted security event.
- Keep payment recording separate from entitlement decisions. An immutable payment ledger and an append-only webhook/event inbox make support and reconciliation possible.
- Do not log phone numbers, authorization tokens, card data, secrets, full callback bodies or personal details. Retain only the minimum payment metadata needed for accounting, support and legal obligations.
- Include a daily reconciliation mechanism: compare due subscriptions and local payment/event records to provider state, with an alert and an operator review queue for discrepancies. Webhooks are notifications, not the only source of truth.

## Proposed architecture in this repository

### Domain model (new)

Introduce billing tables/entities (names are conceptual until schema design):

- `plans` / immutable plan versions: stable product code, display name, amount in minor units, currency, interval, enabled flag and effective dates.
- `subscriptions`: organization ID, plan version, lifecycle state, trial/paid-through timestamps, provider identifiers, cancellation fields, created/updated timestamps. No separate paid-pilot period or grace-period entitlement is modeled.
- `billing_customers`: organization ID, billing contact fields and provider customer reference. Keep billing contacts separate from staff login identity.
- `payments` (append-only): organization ID, subscription ID, provider reference, amount, currency, status, event/receipt metadata and timestamps; unique provider reference.
- `billing_webhook_events`: provider, unique provider event ID, received/verified/processed states, timestamps and redacted error category. Do not store secrets or unnecessary payload content.
- Optional `billing_audit_events`: actor, organization, action, before/after state summary and request correlation ID.

Apply these protections in the database and repository layer: foreign keys, unique provider IDs, unique event IDs, transactionally applied state changes, explicit organization scoping, and migrations with backup/rollback rehearsal. Do not put billing tables in a tenant-visible generic settings bag.

### Provider boundary

Create a provider interface with operations equivalent to `createCheckout`, `verifyWebhook`, `lookupPayment`, `cancelRenewal` and `reconcileSubscription`. A provider adapter translates provider events into a small internal event vocabulary. Business entitlement logic must not depend on provider-specific status strings. Start with one provider; do not build an abstraction for several gateways prematurely.

Suggested route boundaries:

- Authenticated billing routes for checkout creation, billing portal/status, cancellation and payment-method update; verify that the acting user has billing authority for the current organization.
- A public provider webhook route isolated from staff CSRF routes, with bounded raw-body parsing, signature verification, rate/size limits and fast durable event capture.
- An idempotent worker that processes accepted webhook events and reconciles unresolved transactions.
- A central subscription/entitlement policy service that returns an explicit decision (`full_access`, `billing_only`, or `blocked`) for the organization and action. No grace-access state.

### Enforcement map (must cover every path)

Add authorization tests and central enforcement for all applicable paths, not just page rendering:

- Server-rendered pages and all staff mutation routes.
- JSON/API endpoints, public status endpoints and exports.
- Gmail sync/backfill, scheduled watcher, escalation/follow-up and any CLI or worker that changes tenant data or sends mail.
- Public webhook ingestion: reject new submissions for unpaid/locked organizations before processing; return a clear documented payment-required response and do not silently accept or discard payloads.
- Outbound email and automation: no queued mail may bypass a billing lockout or existing approval/security gates.
- Setup/demo/maintenance routes and multi-organization support tooling: do not let customer billing state block a separately secured platform operator path, and do not allow that path to cross tenant boundaries.

Treat internal jobs as service actors with explicit tenant context. When an organization is locked for non-payment, stop processing and sending while preserving existing data. Reject new public submissions with a clear payment-required response; do not accept them and leave customers believing the work is being handled. Define a safe resume path, and never send stale queued messages automatically after recovery.

## Deployment and operations

### Pilot deployment

A first paid pilot can stay on one app instance and persistent local volume if the owner accepts the operational limitations. Use Node.js `>=22.13.0` as declared by the repo, HTTPS behind one controlled reverse proxy, secure cookies and correct proxy trust, a dedicated unprivileged service account, least-privilege network exposure, secret-manager injection, health checks, alerting, log redaction, and tested offline restore. Keep database and backups off the public web root. Make the payment webhook reachable over HTTPS.

The current `docs/deploy-recipe.md` is an operational starting point for the unbilled app, not a paid SaaS deployment approval. Extend it with gateway setup, webhook endpoint registration, sandbox and live-mode separation, incident response, reconciliation, subscription recovery, customer support, and billing-specific rollback. Do not test billing against production customer tenants.

### Scale decision

SQLite is currently opened as a local file and repository code uses synchronous SQLite-specific APIs. Multiple application instances cannot safely share a normal local SQLite file, and horizontal scaling requires architectural work. Before scaling beyond one persistent app instance, evaluate and test a PostgreSQL port or a single-writer architecture; PostgreSQL is the recommended SaaS target for multiple workers/instances. Include migrations, transaction semantics, tenant isolation, backups/PITR, connection pooling, job queue/outbox, and data export in that project. A hosted SQLite-compatible service is not a drop-in production answer without validating driver/API compatibility, locking and backup behavior.

### Observability / support

Track metrics for trial starts/ends, pilot conversions, verified payments, callback signature failures, duplicate callbacks, unresolved payments, renewals due, locked accounts, reconciliation drift, webhook latency and billing support requests. Avoid personal/payment payloads in metrics. Alert an operator on webhook processing backlog, provider authentication failures, repeated reconciliation mismatch, or a verified-paid tenant incorrectly left locked. Provide a manual, audited operator correction path with dual review for any entitlement override.

## Delivery plan and definition of done

### Stage 0 — decisions and readiness

- Identify legal business/merchant entity, product owner and billing support contact.
- Owner-selected starting terms are a card-required 7-day free trial, then KES 7,500/month for full feature access, with immediate product lockout for unpaid accounts and billing-only recovery. Confirm the delayed first-charge mechanics, consent wording, tax/invoice/receipt treatment, cancellation/refund policy, user/usage limits and data-retention policy.
- Obtain written confirmation of the chosen provider's live eligibility, available recurring channels and commercial terms.
- Map data controller/processor roles and ODPC registration obligations; sign customer data-processing terms where appropriate.
- Decide pilot hosting, recovery objectives (RPO/RTO), budget and who handles incidents/refunds.

**Exit:** written owner-approved policy and provider choice; no payment code begins on unverified assumptions.

### Stage 1 — subscription core (provider-independent)

- Implement schema, plan versioning, subscription state transitions, organization entitlements and audited state changes.
- Add a billing-only route and central enforcement across web, API and background work.
- Add test fixtures/fake provider and deterministic clock to test all transitions.

**Exit:** tests prove unpaid/pending accounts do not get product entitlements; card-required free trial, trial-to-monthly activation, active renewal, failed-payment lockout and cancel-at-period-end behave exactly as policy specifies; locked accounts retain billing recovery access; tenant A cannot inspect or change tenant B billing.

### Stage 2 — provider sandbox integration

- Build hosted checkout/redirect and callback path with signature verification, idempotency, transactionally persisted inbox and event processor.
- Verify payment amount, currency, account, reference and target organization before activation.
- Support retries, duplicates, out-of-order events, timeouts, webhook replay, reconciliation and operator review.
- Add customer-visible billing state and cancellation/payment-recovery flow.

**Exit:** provider sandbox scenarios all pass; callback loss, replay, delay, forgery and bad amount/currency tests cannot grant access; a successful renewal grants only the paid period once.

### Stage 3 — controlled free-trial-to-paid pilot cohort

- Separate test/live keys and callback URLs; complete provider go-live approval.
- Enroll a small number of invited tenants with explicit billing/support contacts and agreed terms, including card-required 7-day trial and KES 7,500 monthly subscription.
- Monitor daily reconciliation and access state; test failed-payment communications, immediate lockout, reactivation, cancellation and backup restore.
- Obtain owner approval before enabling live intake or automation for the first paid customers.

**Exit:** no unresolved payment discrepancies; support and incident ownership are clear; billing access enforcement has been observed in a real but controlled transaction.

### Stage 4 — public launch / scale

- Complete privacy/security/legal review, usage limits, invoices/tax process, customer-facing terms and service status/incident processes.
- Complete load, restore, migration and tenant-isolation validation.
- Move to PostgreSQL before multiple app instances or material growth; add job queue/outbox and operational tooling as needed.
- Publish support channels and service/maintenance expectations.

**Exit:** owner accepts operational risk and support obligations; all release criteria in the launch checklist are signed off.

## Acceptance tests that must exist

1. A browser return URL saying “success” without a verified provider event leaves the subscription pending.
2. Invalid signature, wrong merchant, wrong organization/reference, wrong amount/currency, unknown plan, refunded/failed transaction and malformed body never enable access.
3. Duplicate and out-of-order webhook events are safe and idempotent; a successful transaction extends the paid-through period at most once.
4. A verified successful payment restores a locked account; cancellation preserves access only until the already-paid-through date and then transitions to no product access.
5. An unpaid/failed organization cannot access any product feature, API operations, ingestion, sending, scheduled work or new submissions; authorized billing owners retain only the billing recovery/cancel/support path needed to restore access.
6. Billing changes are organization-scoped and tenant-isolated; staff without billing authority cannot manage payment or subscription details.
7. A delayed/lost webhook is recovered through provider verification/reconciliation without duplicate entitlement or accidental suspension of a paid tenant.
8. Provider outage and app restart do not lose accepted webhook work; processing resumes after recovery.
9. Logs, error pages, analytics and audit records contain no provider secrets, card data, access tokens or unnecessary personal/payment payload.
10. Migration, backup, restore and billing event replay are tested against a disposable copy before production rollout.

## Legal and privacy readiness

This is an engineering blueprint, not Kenyan legal/tax advice. Project-AA handles messages and attachments that may contain personal or sensitive information. Before charging customers, obtain advice on the Data Protection Act and applicable regulations; document whether the service acts as a processor for customer case data and as a controller for its own account/billing/support data; provide appropriate privacy notices and processor terms; set retention, deletion, breach response and international-transfer controls; and confirm whether the business must register with ODPC as controller, processor, or both. ODPC guidance describes registration duties and exemptions that depend on the entity's circumstances and processing activities, so do not rely on a generic threshold summary.

Payment receipts, tax invoicing, VAT/tax obligations, consumer cancellation rights, recurring-payment authorization language and refund policy must be reviewed for the actual legal entity, provider and customers. Show recurring amount, interval, next charge timing, renewal/cancellation terms and how to cancel before checkout, and retain evidence of customer consent.

## Open owner decisions

These questions intentionally remain open rather than being guessed in code:

- Who is the first paying customer and what is the organization unit billed?
- Verify that the chosen provider can collect the first KES 7,500 card payment after the 7-day card-required free trial without charging during the trial.
- Define what “full access” includes operationally: user/mailbox/storage limits, AI/OCR fair-use policy, support and configuration; do not publish unlimited usage claims before cost measurement.
- Confirm if M-Pesa should be offered as a separate customer-initiated pay-now/recovery method; card remains required for trial setup and planned recurring subscription.
- Define immediate failed-payment messaging and retry mechanics (retries may be attempted only while the app remains locked).
- Who is the billing owner, and which users may change payment/cancel?
- Confirm the exact billing-only recovery/export/support routes available while product access is locked, and how long tenant data is retained after cancellation.
- Refund, cancellation, invoice/receipt and tax treatment?
- Launch with one persistent instance, or fund a PostgreSQL migration first?

## Research sources

- Paystack Developers, [How subscriptions work](https://paystack.com/docs/v2/payments/recurring/subscriptions) — plan/subscription/invoice lifecycle and event-based status changes.
- Paystack Developers, [Kenya mobile money](https://paystack.com/docs/v2/ke/payments/channels/mobile-money) — KES flow, customer prompt, webhook verification and non-reusable mobile-money authorizations.
- Safaricom Developers, [Daraja getting started](https://developer.safaricom.co.ke/apis/GettingStarted) — onboarding, asynchronous callbacks and production prerequisites.
- ODPC, [FAQs](https://www.odpc.go.ke/faqs/) and [Guidance Note on Registration of Data Controllers and Data Processors](https://www.odpc.go.ke/wp-content/uploads/2024/02/ODPC-Guidance-Note-on-Registration-of-Data-Controllers-and-Data-Processors.pdf) — registration and role guidance. Confirm current official requirements directly with ODPC/counsel.
- Repository context: [`README.md`](../README.md), [`docs/deploy-recipe.md`](deploy-recipe.md), `src/db/db.ts`, `src/db/repo.ts`, `src/web/auth.ts`, `src/web/server.ts`, `src/cli/serve.ts`.
