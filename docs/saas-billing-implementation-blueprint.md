# Project-AA billing implementation and launch runbook

**Reviewed:** 6 December 2026  
**Repository status:** implemented for deterministic/mocked provider testing; not live-activated.

The offer is **7 days free, then KES 7,500/month**, with no separate pilot fee. Enforcement remains `off` by default. This runbook describes what is now in this branch and what must happen before any real merchant is charged.

## Implemented in this repository

- SQLite billing subscription, checkout-intent, payment-ledger, webhook-inbox, and audit records with forward migration; tenant scope is derived from the authenticated session or verified provider intent.
- Hosted Paystack card checkout with server-side amount, currency, tenant and consent binding. Project-AA does not receive PAN/CVV. The return URL triggers a server-side transaction verification; a redirect alone never grants access.
- Raw-body HMAC-SHA512 webhook signature verification, durable event idempotency, verified transaction lookup, amount/currency/customer/reference validation, replay-safe payment application and refund-status transitions.
- Reusable authorization ciphertext protected by AES-256-GCM (`BILLING_ENCRYPTION_KEY`); no raw authorization code is stored or logged.
- Trial start after verified reusable card setup. Since zero-amount verification has not been established for Kenya, the customer UI and consent explicitly disclose a **KES 3 verification debit** and an immediate refund request. The debit is not described as free or as a subscription fee. Refunds can remain pending, fail, or need operator attention.
- First KES 7,500 charge after the seven-day trial, then verified monthly renewals; transient charges are reconciled without blindly charging again. Failed charges do not cut short already-paid time. Recovery checkout charges KES 7,500 immediately for a paid month. Cancellation stops future renewals while preserving the valid trial/paid-through interval.
- Tenant billing/recovery UI, CSRF-protected card/recovery/cancel mutations, payment history, and an admin billing overview. Billing and recovery remain available when product access is restricted.
- Access modes: `BILLING_ENFORCEMENT=off|observe|enforce`, default `off`. Enforced access checks cover authenticated web operations, the shared intake pipeline (including incoming mail and public ingest), and scheduled follow-up mail. No historic organization is silently locked out by schema migration.
- Scheduled renewal/refund reconciliation in the service process and a one-shot `npm run billing:reconcile` command.
- Offline tests use a mocked Paystack HTTP boundary. They do **not** establish live merchant eligibility or replace a real Paystack sandbox cycle.

Key implementation files: `src/billing/{crypto,paystack,policy,service}.ts`, `src/db/billing.ts`, billing schema in `src/db/db.ts`, `src/web/billing-routes.ts`, and `src/cli/billingReconcile.ts`.

## Before enabling live charges

1. Confirm the billing entity, Kenya merchant-account eligibility, settlement setup, Paystack production/sandbox access, and the exact reusable-card and recurring-charge behavior for this account.
2. Owner/legal review the visible consent text and the KES 3 debit/refund experience. Confirm the refund outcome and customer-support process with the actual merchant account. The customer may temporarily see the debit while their bank processes the refund.
3. Configure `PAYSTACK_SECRET_KEY`, a stable 32-byte base64 `BILLING_ENCRYPTION_KEY`, `PUBLIC_APP_URL` (HTTPS), and the billing settings shown in `.env.example`. Keep secrets in deployment secret storage; never commit them.
4. Register `POST /billing/paystack/webhook` in Paystack and test raw signatures, duplicate/delayed events, transaction verification, KES 3 refund state, trial conversion, decline/reconciliation, cancellation, and recovery against the merchant's sandbox. Verify the first KES 7,500 subscription debit occurs only after day 7.
5. Confirm legal/tax receipts, refund and cancellation policies, operator ownership of refund exceptions, and tenant data retention/recovery policy. The implementation makes no claim about tax treatment or receipt compliance.
6. Run with enforcement `off`, then `observe`, review the per-tenant billing records and audit trail, and only enable `enforce` for an explicitly reviewed cohort. Rollback is to `observe` or `off`; do not mass-enable for existing tenants.

## Offer and state rules

- Trial begins only after the provider-verified KES 3 card transaction has a reusable authorization. A non-reusable card does not start the trial; a refund is requested and the UI asks the customer to try another card.
- Trial interval is seven days from verified setup. No KES 7,500 subscription payment occurs during the trial. At expiry, charge KES 7,500; grant access only on verified success.
- Each verified KES 7,500 payment covers one month. A failed/pending renewal never extends access and does not truncate the already-paid period. There is no grace-access state.
- Canceling during a valid trial or paid interval disables future automatic charges but honors the remaining trial/paid time. Stale outbound follow-up messages are not replayed automatically on billing recovery.
- Preserve tenant data and billing recovery access during restriction. Enforcement is opt-in and defaults off.

## Configuration and operations

- `BILLING_ENFORCEMENT=off` is the safe default. `observe` logs aggregate tenant access decisions without denying work. `enforce` blocks non-billing web operations and product processing where policy says access is not current.
- `PAYSTACK_SECRET_KEY` authenticates server-to-server calls. `BILLING_ENCRYPTION_KEY` must remain stable across deploys/backups; losing it makes stored authorizations unusable and requires card setup again. Rotate it only with an explicit decrypt/re-encrypt migration plan.
- `PUBLIC_APP_URL` must be the public HTTPS origin/path; it is used for the Paystack callback URL.
- `npm run billing:reconcile` runs one reconciliation pass. The long-lived server also runs the scheduled sweep. Alert operators on errors and refund states needing attention; this project does not yet send an external alert/digest.
- `GET /billing` shows tenant status/recovery; `GET /admin/billing` is the current workspace-admin overview. There is no separate platform-level billing-operator role yet.

## Validation

`npm run typecheck`, `npm test`, `npm run stress`, and `npm run build` are expected local gates. Billing tests are part of `npm test`; all provider-specific tests are network-mocked and require no merchant secrets. A browser responsive test may skip when Playwright Chromium is not installed. Run a real provider sandbox acceptance pass before enabling enforcement or live charges.
