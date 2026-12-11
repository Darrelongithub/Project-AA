# SaaS go-live checklist (operator copy)

**Decision record / release:** ____________________  
**Named business owner:** ____________________  
**Billing/provider owner:** ____________________  
**Privacy/security owner:** ____________________  
**Date and timezone:** ____________________

> Keep `BILLING_ENFORCEMENT=off` until the Stage 0 decision record is complete, provisional allowances are approved against observed usage, and the restore/recovery drill passes. This checklist is not Kenyan legal or tax advice.

## Stage 0 — owner/provider/legal decisions

- [ ] Approve plan price, currency, billing unit, included services, allowances and overage/stop behavior.
- [ ] Confirm card-required trial length, first charge date/time/timezone, retries, grace, delayed webhook and customer disclosure.
- [ ] Approve exact recurring-payment consent, evidence retention, cancellation mechanism/effective date and acknowledgment. Confirm with payment provider.
- [ ] Confirm payment provider eligibility, settlement, tokenization/recurring rules, webhook signature/retry behavior, fees, refunds and disputes.
- [ ] Obtain Kenyan tax advice on registration, VAT/rate, eTIMS/invoice/receipt, credit notes, tax point and records; confirm provider settlement/receipt evidence.
- [ ] Approve refunds, chargebacks, failure handling, customer notices, recovery and support escalation.
- [ ] Approve expiry lockout, grace, admin recovery, export and retention/deletion behavior.
- [ ] Approve privacy notice, lawful basis, data roles, customer requests, cross-border transfers, subprocessors, incident/breach process and retention.
- [ ] Privacy owner approves the implemented per-organization retention schedule: each organization's `retention_days` archives then purges its completed cases by `updated_at` and applicant-less Mail by message time. Demo cases are excluded unless explicitly included; applicant-less Mail has no demo marker and is treated as live. Dead-letter metadata and source-mailbox copies remain under separately approved retention, and no-case attachment bytes are not stored by the app.
- [ ] Approve capacity allowances only after tenant usage, resource headroom, provider invoices and stress tests are reviewed.
- [ ] Name accountable billing, security/privacy, backup/restore, incident and support owners with escalation contacts.
- [ ] Store dated decision record and qualified approvals. No unresolved Stage 0 item.

## Production environment

- [ ] `NODE_ENV=production`; stable persistent `DB_PATH`; TLS and `PUBLIC_APP_URL=https://...`.
- [ ] Stable 32-byte `BILLING_ENCRYPTION_KEY`, stored in secret management and escrowed with a tested rotation procedure.
- [ ] Independent 32-byte `BACKUP_ENCRYPTION_KEY`, stored/escrowed separately; key recovery tested.
- [ ] Private persistent `BACKUP_DIR`; dedicated restricted `BACKUP_REMOTE_TARGET`; approved `BACKUP_RETENTION_DAYS`.
- [ ] Payment provider production credentials/webhooks verified; least-privilege access and no secrets in source/logs.
- [ ] Chosen tenant intake selected/configured; mailbox sync/API delivery verified; dead-letter owner and alerts assigned.
- [ ] For Gmail, either restrict live operation to the explicitly approved single-tenant pilot or complete and test per-organization OAuth credentials/sync isolation; current connector credentials and sync loop are installation-wide.
- [ ] Monitoring and private alert route work; `/healthz` remains non-disclosing.

## Tenant readiness and operations checks

- [ ] `npm run readiness` completed; all production `FAIL` checks resolved; relevant warnings resolved.
- [ ] `/onboarding` seven checks pass, including a saved sample reaching the intended queue.
- [ ] `/billing` tenant-scoped usage counts reconciled against DB/provider/storage observations; alerts/limit handling approved.
- [ ] Expired, canceled, failed, delayed, duplicate, renewed and recovered billing scenarios tested in staging.
- [ ] Provider webhook signature/idempotency/reconciliation, customer consent, receipt/invoice, cancellation and refund flows verified.
- [ ] Billing recovery and admin data export remain available after product access expires; export excludes credentials and secrets.
- [ ] Tenant isolation verified for credentials, cache, attachments, exports, usage, staff, routes and background work.
- [ ] Backup schedule, local/remote retention, failure alerts and disk alert tested.
- [ ] Encrypted backup restored to an isolated database; GCM authentication, SQLite integrity, representative cases/attachments/configuration verified.
- [ ] Restore drill confirms application side effects are not started automatically; production restore suppression/reconciliation plan documented.
- [ ] Support, incident, privacy, backup and billing escalation contacts tested.
- [ ] Readiness report, restore evidence, release/build/migration and approver archived securely.

## Enforcement release decision

- [ ] Staging `observe` results reviewed against expected entitlements.
- [ ] Fresh encrypted off-host backup and isolated restore completed.
- [ ] Rollback owner, steps, decision authority and customer support staffed.
- [ ] Owner/provider/legal approvals complete; provisional allowances explicitly affirmed or replaced.
- [ ] Canary cohort and monitoring window approved.
- [ ] Final authorized sign-off: ____________________  Date/time: ____________________
- [ ] Change `BILLING_ENFORCEMENT` from `off` only after all above boxes pass; retain audit and consent evidence.

See [`saas-operations-runbook.md`](saas-operations-runbook.md) for detailed procedures and the non-negotiable Stage 0 gate.
