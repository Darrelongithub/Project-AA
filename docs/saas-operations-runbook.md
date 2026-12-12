# SaaS launch and operations runbook

> **Release gate:** this repository contains implementation and pilot defaults, not business, tax, legal, privacy, payment-provider, or capacity approval. Keep `BILLING_ENFORCEMENT=off` until every Stage 0 owner/provider/legal decision below is signed off and the observed-usage and recovery checks pass. Provisional plan allowances are not capacity commitments.

## 1. Stage 0 — decisions required before charging or lockout

Record a dated decision and named owner for each item. Obtain provider confirmation where marked; use qualified Kenyan legal/tax advice where marked.

| Decision | Required confirmation |
| --- | --- |
| Offer, currency, price, and unit | Approve or change the current KES 7,500 per month per workspace starting value, included services, and any overage policy. |
| Trial and first charge | Confirm whether to use the current card-required seven-day trial, exact first-charge date/time and timezone, retries, grace period, and treatment of a delayed provider webhook. Confirm the customer can see these details before consent. |
| Consent and renewals | Approve the exact checkout consent copy/version, recurring-payment authorization, durable consent evidence, cancellation mechanism and effective date, and how customer requests are acknowledged. Provider confirmation required. |
| Refunds and disputes | Set refund eligibility, timelines, reversal handling, chargeback/dispute owner, evidence retention, and customer notification. Provider confirmation required. |
| Taxes, invoices, receipts | Kenyan tax adviser must confirm VAT/tax registration and rates, eTIMS/invoice/receipt obligations, invoice fields/sequence, credit notes, tax point, and record retention. Provider confirmation required for its receipt/settlement data. |
| Provider and merchant eligibility | Confirm the merchant-of-record, supported business/entity and country, settlement bank/currency/FX/fees, recurring charge and card-tokenization permissions, webhook signatures/retries, refunds, dispute process, and account ownership. Provider confirmation required. |
| Lockout and recovery | Approve exactly which write/read/sync/export/billing actions are blocked for failed, canceled, or expired access; timing; grace; recovery and data export/retention. Verify billing recovery and admin export stay usable. |
| Privacy and security | Approve privacy notice, data-controller/processor roles, lawful basis, data-subject requests, cross-border/cloud/provider transfers, subprocessors, breach response and retention/deletion schedule. Legal/privacy advice required. |
| Allowances and capacity | Replace or affirm each `provisional_pilot` allowance only after measured resource use, per-tenant storage/AI accounting, stress tests, operational headroom and support capacity. Define warnings, hard stops, overage handling, and appeals. |
| Support and ownership | Name accountable billing, security, privacy, backup/restore, incident and customer-support owners, response targets, escalation route, and customer-facing contact details. |

No checkmark in this engineering runbook is a substitute for a signed-off decision record. Never infer consent or tax treatment from a successful payment.

## 2. Required environment and deployment controls

- Set `NODE_ENV=production`, a stable absolute `DB_PATH`, `PUBLIC_APP_URL=https://...`, and a reverse proxy/TLS configuration that preserves HTTPS and forwards the correct host/protocol.
- Configure a persistent, unique `BILLING_ENCRYPTION_KEY` (32 random bytes, encoded as 64 hex characters or canonical base64). Back up and escrow it independently; rotate only with a tested migration/re-encryption plan. Do not reuse it as the backup key.
- Configure an independent random `BACKUP_ENCRYPTION_KEY` (32 bytes, same accepted encodings) and preserve it in a separately access-controlled secret manager/escrow. Loss of this key makes all encrypted backups unrecoverable.
- Set `BACKUP_DIR` on a private persistent volume, `BACKUP_REMOTE_TARGET` to a dedicated encrypted-backup-only prefix supported by `rclone`, and `BACKUP_RETENTION_DAYS` to the approved retention (integer 1–3650). Use provider credentials via the deployment secret manager, not a shell command line or source file. Limit remote credentials to that prefix.
- Backups are AES-256-GCM encrypted and use a plaintext SQLite temporary snapshot that is removed after the job. Protect the host, temporary directory, swap and volume as sensitive-data locations. Use a dedicated runtime identity and restrictive filesystem permissions.
- Configure the selected intake route (Gmail or explicitly selected API/web-form), provider credentials, health monitoring, structured log/alert delivery, firewall, request limits, session/cookie security and a documented incident contact. Do not expose the readiness CLI output as a public endpoint; `/healthz` remains intentionally non-disclosing.
- **Gmail isolation status:** runtime credentials, sync timestamps/errors, pause state and polling are stored per organization in `organization_mail_connections`; synthetic two-organization isolation tests exist. A shared OAuth *client* may be supplied through deployment environment variables, but refresh tokens are not inherited. This is not live-provider evidence: controlled Google consent, actual mailbox/scopes, refresh, send acceptance and independent recipient receipt remain separate gates. Environment-only mailbox settings are adopted by the CLI for the first organization, never used as proof for multiple tenants.
- **Mailbox allowance semantics remain unresolved:** runtime authorization is in `organization_mail_connections`; paid usage is separately counted from active rows in `organization_mailbox_connections`. OAuth initiation does not reserve a row; callback success, successful test, manual sync and backfill may assign one, with sync/backfill assigning before outcome. Saving a replacement address does not retire the prior assignment, so stale/mismatched rows are possible. Explicit disconnect deactivates usage; pause, provider outage, failed/revoked authorization and organization suspension do not automatically deactivate it. This is not yet an approved billing policy. Obtain owner approval before enforcing paid mailbox limits; do not reconcile by activating a connection. `npm run mailbox:invariants -- --organization-id=<id>` is a read-only SQLite inspection (no provider calls, trim/case-fold address matching only, no token output); it reports drift and exits non-zero on issues. No dry-run mailbox-assignment reconciliation command is provided.
- `BILLING_ENFORCEMENT=off` stays the default. `observe` does not enforce lockout. Start with `observe` only for a controlled, approved validation; use `enforce` only after the hard gate and all production checks below pass.

## 3. Pre-launch verification

1. Take a separate encrypted backup and restore it to an isolated, disposable path. Verify authenticated decryption, SQLite integrity, representative counts, attachments and configuration. Keep the application stopped for the test; the restore CLI does not launch application side effects.
2. Run `npm run readiness` on the deployed host. In production/enforce mode, resolve every `FAIL`; resolve `WARN` items that apply to the chosen intake. The command prints safe check names/details but no secrets or absolute data paths. It checks HTTPS URL, DB writable/migrations, encryption-key format, billing-provider configuration when enforcement is on, a recent encrypted/off-host/retained backup, and mailbox sync or explicit API/web-form selection.
3. Complete the seven-step tenant checklist at `/onboarding`: workspace name, active case type, required document(s), template review, intake channel, staff, and a sample that reaches the selected queue. An API/web-form checkbox records selection; it does not create credentials or prove downstream delivery.
4. Check `/billing` per tenant. Confirm the allowance counts match direct tenant-scoped DB observations for active staff, assigned mailboxes, non-demo cases, original inbound attachment bytes, and recorded AI provider requests. AI counts do not equal tokens, model cost, or invoice charges. Review provider invoices and actual storage before choosing limits.
5. Exercise an expired/test subscription in a non-production copy: intake, direct routes, background sweeps, cancellation, failed/delayed/duplicate webhooks, renewal, recovery, data export, tenant separation, audit records and customer messaging. Confirm no cross-tenant cache or attachment visibility and no credentials in exports/logs.
6. Verify checkout/renewal consent, provider status/reference, receipt or invoice flow, cancellation confirmation, refund handling, failed charge, card removal, retention and support steps against the signed Stage 0 decision record.
7. Record results, approver, release build, DB migration version, sample tenant, provider/environment and timestamp. Re-run after material config/provider/migration changes.

## 4. Billing enforcement rollout

1. Keep enforcement off while decision items or provisional capacity remain unresolved.
2. In a staging clone, use `BILLING_ENFORCEMENT=observe` with realistic tenants; compare would-block audit events to expected outcomes and fix any mismatch.
3. Take a fresh backup and verify an isolated restore. Confirm operator is able to stop the rollout and restore the pre-change database.
4. After owner/provider/legal approval, apply enforcement to a canary tenant cohort. Check billable status, plan usage, intake blocks, admin billing pages, private data export, scheduled jobs, audit trail and support alerts.
5. Expand only after the approved observation window and incident owner sign-off. Monitor provider webhook failures, reconciliation, billing-support queue and usage-limit near misses.
6. Roll back to `observe` or `off` if consent, invoice/refund, entitlement, tenant isolation, recovery or customer-impact behavior deviates from the approved decision record. Do not delete billing/audit evidence during rollback.

## 5. Backup schedule, monitoring and recovery

- Run `npm run backup` at least daily via the host scheduler, and after material migration/release events. Prevent overlapping jobs. Retain the logs in private operator monitoring.
- The job takes a consistent SQLite online snapshot, encrypts it with AES-256-GCM, writes a manifest with authentication tag and SHA-256 digests, optionally copies ciphertext plus manifest using `rclone`, prunes local backups by age and applies remote age retention. Configure a dedicated remote prefix; rclone deletion is scoped to that configured target.
- In production or enforcement mode, a missing backup key fails closed; missing/failed off-host copy or retention makes the job exit non-zero. Alert on non-zero exit, no fresh `last-success.json`, missing ciphertext/manifest, off-host failure, or low disk space. Do not alert with secret values or customer content.
- Run `npm run readiness` from private monitoring at deployment and periodically. Its backup pass is not a restore proof: perform a real isolated restore drill at the approved interval (at least quarterly and after encryption/backup format changes). Record recovery point/time and measured restore duration.
- To restore, stop all application/background workers or use the deliberate `--force-active-database` override only under the approved incident procedure. Run `npm run restore -- <encrypted-file>`; it requires the adjacent `.manifest.json` and backup key, authenticates the file, checks SHA-256 and SQLite integrity, then replaces the configured DB. Restore does not boot the application. Start it separately only after the incident commander confirms environment, provider/webhook/background-job suppression, email/automation side effects, and reconciliation plan.
- Keep encryption keys, backup manifests and files together under separate access controls. Never paste secrets or customer data into tickets or chat. Do not delete the last known-good backup until a newer backup has a confirmed off-host copy and restore validation.
- SQLite snapshot is a full tenant database, including case and attachment content; limit access and retention accordingly. Backup encryption does not encrypt the live database.

## 6. Case, parked-mail and no-case retention

- `npm run retain` uses each organization's own `retention_days` setting for its completed cases and applicant-less Mail rows. Completed cases become due by `updated_at`; a no-case Mail row becomes due by its message timestamp (`at`). Each live record is placed in an authenticated AES-256-GCM archive and verified before the database row is removed. Archive files are private (`0600`) in a private directory (`0700`). Lowering an organization's setting takes effect on the next sweep.
- Demo cases are excluded unless `--all-realms` / `RETAIN_ALL_REALMS=1` is explicitly set. Applicant-less email rows have no demo marker and are treated as live mail (matching Mail-window visibility), so `--all-realms` does not change their inclusion. They are still scoped to their owning organization and use its own retention cutoff. Their archive contains the stored message body and metadata, including attachment filenames; no-case attachment bytes are not stored in `inbound_attachments` and therefore are not included.
- The sweep deliberately leaves dead-letter retry metadata, the processed-email idempotency ledger and external source-mailbox copies untouched. Retention of the provider/mailbox copy and dead-letter metadata remains a separate operational/privacy policy; an archive of an app row does not delete data from Gmail or another provider. Case-associated original attachment bytes are included in that case's archive.
- Before go-live, the privacy owner must approve this archive-then-purge schedule and separately approve source-mailbox and dead-letter retention. Do not describe `npm run retain` as deleting provider copies or unattached attachment bytes that the application never stored.

## 7. Daily and incident operations

- Review backup job and off-host retention; check `npm run readiness`; review billing reconciliation and provider webhook queues; review mailbox/API intake sync and dead letters; review AI/attachment usage and allowance warnings; monitor disk, process restarts, database errors and alert delivery.
- Reconcile provider state against internal payments/subscriptions and signed customer-consent records. Escalate ambiguous, delayed, duplicate, refunded or disputed transactions to the named billing owner; never manually mark a payment paid from a browser redirect alone.
- For suspected tenant exposure, credential leak, data loss or billing consent error: disable affected intake/automation and, if needed, set enforcement to `off`; preserve audit/provider evidence; restrict access; notify the security/privacy owner; follow legally approved breach and customer-notification timelines. Do not include secrets or case content in incident telemetry.
- For storage/AI allowance warnings, first validate the meter and plan definition. Contact the tenant and apply only approved limits/overage policy. Do not silently raise a tenant’s limits or reject accepted email without the approved retention/retry path.
- Keep `/healthz` as `{ok:true}` only; readiness details stay in trusted operator channels.
