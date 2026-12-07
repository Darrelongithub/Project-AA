# SaaS billing logic review — current implementation

**Reviewed:** 6 December 2026. This is the post-implementation review of `src/billing`, the billing repository/routes, and tests. The original pre-build review is superseded. For customer-facing offer and deployment steps, see [`saas-billing-implementation-blueprint.md`](saas-billing-implementation-blueprint.md).

## Invariants checked in code/tests

- Offer: **7 days free, then KES 7,500/month**, no separate pilot fee.
- A KES 3 card verification debit is shown in the UI and consent. The app requests a refund; neither this debit nor a checkout return is treated as subscription payment. If the card is not reusable, no trial starts and refund follow-up is retained for recovery.
- A trial starts only after the verified KES 3 payment returns a reusable authorization. Monthly access after the trial requires a separately verified KES 7,500 charge.
- The provider-return route re-verifies the transaction server-side; verified webhooks require raw-body signature validation and transaction verification. The internal checkout attempt binds the tenant, amount, currency, customer and consent version.
- Payment and event references are idempotent. Replayed success does not extend a period twice. A pending/failed renewal cannot truncate time already paid for or extend it beyond the recorded end.
- Cancellation suppresses future due charges while honoring the valid trial/paid period. Recovery remains reachable and requires a verified KES 7,500 payment to restore access after expiry.
- Enforcement defaults off; `off|observe|enforce` modes are present. Restricted shared intake and scheduled follow-up work are covered; tenant data is retained.
- Reusable authorization is AES-256-GCM encrypted with an externally managed key. Raw card number/CVV are never stored.

## Remaining launch risks and operator decisions

1. **Merchant activation:** no Paystack merchant credentials, approval or account sandbox were supplied. The mocked integration tests do not validate this merchant's Kenya eligibility, reusable authorization behavior, refunds, event timing or settlement.
2. **KES 3 refund experience:** the owner must approve the exact disclosure/consent and support process. Bank posting time can vary; reconcile `pending`, `needs-attention`, `failed` and `processed` states. Do not launch until this behavior is confirmed in the merchant account.
3. **Terms/legal/tax:** confirm billing entity, receipts/tax presentation, refund/cancellation policy, retention, customer notices and consent wording with qualified counsel/provider. This implementation makes no compliance determination.
4. **Operational alerts:** billing pages and audit state exist, but no external alert/daily digest is configured. Assign an operator for refund exceptions and payment failures before live charges.
5. **Product scope and cost controls:** the plan grants full feature access, while usage caps/fair-use limits and unit economics have not been defined. Do not market unlimited AI/OCR/storage or add undisclosed limits.
6. **Platform operator role:** `/admin/billing` is a workspace-admin overview, not a dedicated cross-tenant platform-operator permission. Tenant data is not shown there, but production support ownership and access review remain needed.
7. **Worker coverage:** shared intake and scheduled follow-up processing are checked. Before enabling enforcement in a production deployment, review all deployment-specific workers, external integrations, direct CLI invocations, and any non-web path that can perform paid product work.
8. **Key management:** protect backups/deployments of `BILLING_ENCRYPTION_KEY`. Loss makes stored authorizations unreadable and requires card setup again; rotation requires an explicit decrypt/re-encrypt operation.

## Validation recorded

Latest local validation on this branch: `npm run typecheck` passed; the full suite passed **107 test files, 899 passed, 1 skipped**; `npm run stress` passed **1,000/1,000**; `npm run build` passed; `git diff --check` passed. The responsive browser test is skipped because Playwright Chromium is not installed. No live Paystack sandbox or production call was made.

For sensitive rollout, use `off` → `observe` and review records/audit decisions before an explicitly approved tenant cohort is moved to `enforce`. Existing tenants must not be bulk-locked by default.
