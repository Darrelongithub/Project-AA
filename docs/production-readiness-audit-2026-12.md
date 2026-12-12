# Historical snapshot — Project AA Production Readiness & Launch Audit

**Date:** 9 December 2026
**Status:** Historical assessment of the code at that date; not a statement of current routes or readiness. For current Gmail readiness checks, see `docs/activation-email-contract.md` and `docs/saas-operations-runbook.md`.
**Scope:** Infrastructure, multi-tenancy, security, operations and commercial readiness — *not* functional feature correctness (that is being tested separately).
**Method:** Direct inspection of the checked-in implementation (`src/`, `scripts/`, `.github/`), the migration path in `src/db/db.ts`, and the automated gates. Documentation claims were verified against code; where a document and the code disagree, the code is treated as the truth.
**Automated evidence at time of audit:** `npm run typecheck` clean; `npm test` → 109 files / 956 tests passed, 1 skipped; `npm audit --omit=dev` → 0 vulnerabilities; CI workflow runs typecheck → tests → synthetic eval → simulate → stress → build → compiled boot → audit. Tests are synthetic/in-process: they are evidence of code-level behaviour, not of live Gmail, live Paystack, or production load.

---

## A. Launch verdict

### **NOT READY TO PUBLISH**

Project AA is a well-built **single-tenant-capable** case-management product with unusually careful internal engineering (tenant-scoped queries, IDOR hardening, CSRF, scrypt hashing, audit trails, backup/restore tooling, retention). It is **not yet a multi-tenant SaaS product**, because the machinery that turns a product into a service — customer provisioning, platform-level administration, per-customer integrations, and unattended operations — is either missing or installation-global.

Five findings alone would block a public launch:

1. **A new institution cannot obtain an account without a human touching the server or database.** The only account-creating entry point is the first-run `/setup` page, which refuses to run once *any* staff account exists (`src/web/server.ts:322–375`). Institution #2 has no signup, no invite link, no provisioning endpoint. Additional organisations can only be created by an existing admin from inside their own console (`/config/organizations/create`), with no way to give the new organisation an administrator except a head-office admin switching tenant and creating one by hand.
2. **There is no platform-level administration surface.** `/admin/security` and `/admin/billing` are *per-organisation* pages (`src/web/server.ts:1609`, `src/web/billing-routes.ts:327`). No page lists organisations, staff counts, subscription state, integration health or suspension. The platform owner must open `sqlite3` to answer "who are my customers, and are they working?".
3. **There is no way to suspend a customer.** `organizations` has no status/suspension column at all (`src/db/db.ts`, organisations table). Payment failure, abuse, or an off-boarded customer cannot be stopped from the product.
4. **Integrations are installation-global, and tenant administrators can overwrite them.** Gmail address, OAuth client ID, public base URL and the single refresh token live in the global `settings` table / org-1 `secrets` (`src/web/server.ts:2186–2305`, `src/cli/serve.ts:34–46`). `/settings/gmail/credentials` requires only `role === "admin"` — so **any tenant's administrator can replace the whole installation's Gmail credentials and OAuth origin**, redirecting or breaking every other tenant's email ingestion and outbound sending. Gemini is correctly restricted to org 1 (`src/web/server.ts:2444`); Gmail is not.
5. **Outbound mail and inbox polling are single-mailbox.** Every tenant's replies are sent from the one connected Gmail account, and one poll loop ingests one mailbox for all tenants, attributing mail by `Delivered-To`/`To` address with a silent fallback to organisation 1 (`src/db/repo.ts:227–245`, `src/ingestion/index.ts:60–80`). Two institutions cannot each connect their own inbox, and mis-attribution files one institution's correspondence under another's workspace.

None of these are cosmetic. The first three mean you cannot onboard, observe, or off-board a customer. The last two mean "multi-tenant" is currently a data-scoping property, not an operational one.

---

## B. Infrastructure inventory

### Exists and is implemented

| Capability | Evidence |
|---|---|
| Organisation model, per-org branding/ref-prefix/reply-to/inbound address | `src/db/db.ts` `organizations`; `src/db/repo.ts:175–260`; `src/branding.ts` |
| Server-side tenant scoping on cases, staff, config, exports | `caseScopeFor`, `applicantVisibleTo`, `caseTypeVisibleTo`; `/case/:id` choke point; org checks on `/config/*`, `/staff/*`, `/export/*` |
| Staff accounts, roles (`admin`/`user`), per-user case-type scopes, four automation permissions, enable/disable | `src/web/server.ts` `/staff/*`; `test/h2-staff-org-scope.test.ts`, `test/h3-*` |
| Password auth (scrypt + timing-safe compare), 8-hour DB sessions, CSRF on every mutation, per-IP login/reset throttling, account-enumeration-safe reset | `src/util/password.ts`, `src/web/auth.ts`, `src/web/throttle.ts` |
| One-time admin-issued password reset codes (30 min, single use, revoked by re-issue) | `src/db/repo.ts:1881–1960`, `password_reset_codes` table |
| Google Sign-In / account linking with state + browser binding + verified email, optional `GOOGLE_ALLOWED_DOMAIN` | `src/web/server.ts:414–606`, `oauth_transactions` |
| Gmail OAuth connect/callback/disconnect/test/backfill with narrow scopes (`gmail.readonly`, `gmail.send`), redirect-URI pinning | `src/web/server.ts:2205–2330`, `src/web/oauth.ts` |
| Paystack billing: hosted checkout, KES 3 card verification then KES 7,500/month, HMAC-SHA512 webhook verification with amount/currency/channel/metadata assertions, idempotent event table, reconciliation sweep, cancel-at-period-end, grace/entitlement policy, AES-256-GCM encrypted reusable authorizations | `src/billing/*`, `src/db/billing.ts`, `src/web/billing-routes.ts` |
| Tenant billing UI, payment history, retry, cancellation, billing audit | `/billing`, `/admin/billing` |
| Webhook intake API with per-org permanent keys, per-org rate limits, payload caps, delivery log | `src/web/webhook.ts`, `/api/v1/ingest/:key` |
| SQLite WAL + busy timeout, versioned migrations, legacy-data preservation, schema rebuild | `src/db/db.ts` |
| Online backup (SQLite backup API), restore with live-DB refusal via PID lease, encrypted retention archive | `src/cli/backup.ts`, `src/cli/restore.ts`, `src/db/activity.ts`, `src/db/retention.ts` |
| Audit log, decision log, security console (per org), exports (CSV, formula-injection neutralised) | `src/db/repo.ts`, `/admin/security`, `/export/*` |
| In-process sweeps with overlap guards; dead-letter parking; in-app notifications | `src/cli/serve.ts`, `src/util/once.ts` |
| CI gates (typecheck, tests, synthetic eval, simulate, stress, build, boot, audit) | `.github/workflows/ci.yml` |

### Partially implemented

| Capability | Gap |
|---|---|
| Multi-tenancy | Data rows are scoped; **integrations, secrets, ingestion and settings are not**. Global `settings` table; secrets default to org 1; one Gmail mailbox; retention/ladder/Gemini keys installation-wide. |
| Billing | Code-complete for Paystack, but `BILLING_ENFORCEMENT` defaults to `off` (`src/billing/policy.ts:69`), no live-account evidence, platform-wide revenue oversight absent, no invoice/tax handling, no dunning email path. |
| Onboarding | First-run setup only. No self-service registration, no invitations, no "create institution + first admin" flow. |
| Platform administration | Nothing beyond org-1 admin's ability to switch tenants (`can_switch_org`) and create bare organisations. |
| Account lifecycle | Staff can be created/disabled; there is no role change route, no ownership transfer, no self-service password reset, no invite delivery, no "who is the owner?" concept. |
| Observability | `/healthz` returns `{"ok":true}` unconditionally (`src/web/server.ts:3050`) — it does not touch the database, queue, or integrations. No metrics, error reporting, or alerting. In-app notifications are the only failure surface. |
| Deployment | Docs and a Linux setup script exist; no service unit/supervisor file, no `SIGTERM` handling, no configuration validation at boot, no backup schedule in the repo. |
| Data protection | Billing authorizations are encrypted; Gmail refresh tokens and Gemini API keys are stored as plaintext in `secrets` (`src/db/repo.ts:2087–2105`). Backups are unencrypted files. No org data export/delete/closure. |

### Missing entirely

- Public or invitation-based customer signup.
- Platform console (tenant list, status, usage, integration health, suspension, provisioning).
- Organisation suspension/deactivation/deletion, and any customer off-boarding.
- Per-organisation integration credentials (Gmail/Gemini) and per-organisation ingestion.
- Email delivery (SMTP/provider) for invitations, password resets, payment failures, or alerts.
- Metrics/error-reporting/alerting integration; log rotation; disk-capacity guard.
- Automated backup scheduling and off-site/encrypted backup storage.
- Data Processing Agreement, privacy notice, sub-processor list, lawful-basis/retention documentation for applicant PII.
- 2FA / SSO, session revocation UI, IP allow-listing.

---

## C. Customer journey (today)

1. **Discovery.** Nothing in the product addresses this: no marketing site, no pricing page, no signup URL. A prospect must contact you.
2. **Obtaining an account.** There is no self-service path. You either (a) run the installer for them and hand over the first-run credentials, or (b) log in as head office and create an organisation at `/config`, then switch into it and create their administrator by hand. **Developer/platform intervention: required.**
3. **First sign-in.** The customer visits `/login`, signs in with a username and a password **you chose for them** (there is no invite link; `/staff/add` requires the admin to type a password, `src/web/server.ts:2870–2890`). The customer is expected to reset it via an admin-issued code (`/reset-password`) — which you must generate and send out of band.
4. **Configuration.** Case types, document slots, rules, templates, branding, inbound address — all genuinely self-service in the console.
5. **Connecting Google / Gmail.** The customer's admin opens Settings → Connections and must supply **an OAuth client ID and secret** (`/settings/gmail/credentials`). Unless you pre-provision `GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET`, the institution is expected to create its own Google Cloud project — unrealistic for most customers. **Developer intervention: required.** Worse, connecting replaces the installation-wide mailbox for *every* tenant (blocker #4/#5), so the second customer cannot connect independently at all.
6. **Connecting other services** (Gemini key, webhook intake key) — the webhook key is per-tenant and self-service; the Gemini key is installation-wide and restricted to org 1.
7. **Inviting staff.** The admin creates accounts with chosen passwords; no email invitation, no forced password change on first login.
8. **Billing.** If `BILLING_ENFORCEMENT` is on and Paystack is configured, the admin can verify a card (KES 3, refunded) and start a 7-day trial, then KES 7,500/month, cancel renewals, retry after failure. If enforcement is off (the default), no payment is required at all.
9. **Ongoing use.** Works while one process runs on one machine. Nobody is watching integration failure except in-app notifications the customer may not open.

**Steps that require you, today:** account creation, organisation creation, first admin creation, password delivery, Gmail OAuth client provisioning, Gmail mailbox attachment, and every recovery action for a locked-out owner.

---

## D. Platform owner journey (today)

There is **no** central interface. Concretely, today you would:

- list customers with `sqlite3 data/*.sqlite "select * from organizations"`;
- count staff with `select organization_id, count(*) from staff_users group by 1`;
- read subscription state from `billing_subscriptions`;
- read integration status from the global `settings` keys (`gmail_last_sync_at`, `gmail_last_error`, `gmail_disabled`);
- suspend a customer by editing rows (there is no such column — you would have to disable every staff account individually);
- create a customer by running the app's own admin UI as head office;
- investigate an incident from `audit_log` / `logs/` on the host.

`/admin/billing` is explicitly *"Billing state for this workspace only"*. `can_switch_org` lets the org-1 administrator jump between tenants, but that is an operator convenience inside the product, not an administration surface, and it carries no status, usage, or safety controls.

**Conclusion:** ordinary customer-management tasks require direct database and shell access. That contradicts the requirement that a platform owner must not need manual DB intervention — and it also means there is no audit trail for platform actions (the audit log has no actor-tenant separation and no organisation column).

---

## E. Critical launch blockers

| # | Blocker | Why it blocks launch | Evidence |
|---|---|---|---|
| E1 | No provisioning path for a new institution | Cannot onboard customer #1 without a shell, customer #2 without a shell + hand-built admin | `/setup` gated on `staffCount() === 0`; no signup/invite routes |
| E2 | No platform administration console | Cannot see customers, status, usage, integrations, or act on them without SQL | only per-tenant `/admin/*` pages |
| E3 | No organisation suspension / off-boarding | Cannot stop a non-paying or abusive tenant, cannot close an account, cannot honour a deletion request | no status column in `organizations` |
| E4 | Tenant admins can overwrite installation-wide Gmail credentials and OAuth origin | Privilege escalation across tenants; one tenant can break or hijack another's mail | `/settings/gmail/credentials` + `/settings/gmail/connect` guard only `role === "admin"`; globals in `settings`/`secrets` org 1 |
| E5 | One mailbox for all tenants; attribution by recipient address with silent fallback to org 1 | Two institutions cannot each connect their own inbox; mis-delivered mail can be filed under the wrong tenant's workspace | `organizationForInboundAddress` fallback; `src/ingestion/index.ts:60–80` |
| E6 | Secrets at rest are plaintext (Gmail refresh token, Gemini key); backups unencrypted | A stolen DB/backup yields mailbox and AI credentials for every tenant | `secrets` table; `src/cli/backup.ts` |
| E7 | Health check does not check anything | A dead/locked database still reports healthy; a supervisor/uptime monitor will not restart or alert | `app.get("/healthz", … res.json({ok:true}))` |
| E8 | No monitoring/alerting for integration failure | Gmail token revocation, webhook silence, or disk exhaustion can stop intake with nobody noticing | only in-app `notify()` and log lines |
| E9 | Billing enforcement off by default and unproven against live Paystack | Free access by default; no evidence of a real end-to-end payment, refund of the KES 3 verification, or webhook delivery | `BILLING_ENFORCEMENT` default `off`; docs say not live-activated |
| E10 | No ownership transfer / role change; owner lockout needs operator intervention | Institution cannot recover if its only admin leaves; no self-service password reset | `/staff/*` has no role change; reset codes are admin-issued |
| E11 | No configuration validation at boot | `COOKIE_SECURE`/`TRUST_PROXY` can be omitted behind HTTPS (insecure cookie, all rate limits collapse to one IP); billing can be half-configured | env read ad hoc across `src/web/server.ts`, `src/billing/*` |
| E12 | No graceful shutdown | Deploys/restarts can interrupt in-flight writes and leave the DB busy | `src/cli/serve.ts` has no signal handlers |
| E13 | Cross-tenant configuration writes on org creation | Any tenant admin can create unlimited organisations (each with an ingest key) that only head office can administer | `/config/organizations/create` guard is `requireRole("admin")` |

---

## F. Post-launch improvements

- Per-organisation Gmail **and** outbound sender (E5 is listed as a blocker because it also breaks isolation; the full per-tenant connector refactor can follow a pilot if tenants share one head-office mailbox deliberately — but each tenant must at least have its own sender identity and polling scope).
- Live 2FA/TOTP, session list + revoke, IP allow-listing, SSO for enterprise customers.
- Email delivery service (invitations, resets, dunning, alert digests).
- Metrics (Prometheus/OpenTelemetry), error reporting (Sentry), uptime checks, disk-capacity alerts, log rotation.
- Automated, encrypted, off-site backups with restore drills on a schedule.
- Organisation data export (full JSON/CSV bundle) and account closure workflow with retention/erasure semantics.
- Per-organisation retention and SLA settings (currently installation-global defaults).
- Audit log: add `organization_id`, plus platform-action audit for the console.
- Billing depth: invoices, tax, plan tiers, proration, dunning emails, revenue reporting.
- Rate limiting for the authenticated surface (currently login/reset/webhook only), CSP/HSTS once embedding requirements are settled.
- SQLite → PostgreSQL only when concurrency/latency measurements demand it (see §6 below).
- Dead code/stale docs clean-up; the repo carries an extensive `BUGS.md` history that should be distilled before handover.

---

## G. Manual verification checklist

### G1. Verifiable in code / automated tests (already covered or added)

- Tenant scoping of cases, staff, config, exports, audit views (IDOR suite).
- CSRF rejection on mutations; session expiry; disabled staff losing sessions.
- Password reset code single-use/expiry/revocation.
- Billing webhook signature rejection, amount/currency mismatch rejection, duplicate event idempotency.
- Organization suspension blocking access (added — see §H).
- Platform console access control: ordinary admins 403 (added — §H).
- Gmail credential routes refusing non-head-office admins (added — §H).
- `/healthz` reporting database failure (added — §H).

### G2. Requires real accounts, external services, production deployment or humans

1. Real Google OAuth: create a Web-application OAuth client, add the exact production redirect URIs, publish the consent screen (or list test users), and complete connect → disconnect → reconnect for two different tenants.
2. Token expiry/revocation: revoke access in the Google account, confirm the console surfaces the error and does not silently stop ingesting.
3. Real Gmail ingestion: send mail to the tenant's address, confirm attribution, case creation, reply threading, and that mail for tenant B never lands in tenant A.
4. Deliverability: send to real recipients; check SPF/DKIM/DMARC for the sending domain, spam placement, and reply-to behaviour.
5. Paystack (test keys, then live): KES 3 verification and refund, 7-day trial start, KES 7,500 charge, webhook delivery over public HTTPS, duplicate webhook replay, failed-payment retry, cancel-at-period-end, expiry→restriction→restore.
6. Billing enforcement: run `observe` in production for a week, reconcile logs with real subscriptions, then `enforce`.
7. Backup/restore drill on the production host: take a backup under load, restore into a fresh directory, boot the app against it, verify counts and login, measure RTO/RPO.
8. Supervisor/restart: kill -9 the process, confirm the supervisor restarts it and `/healthz` recovers; deploy a new version and confirm in-flight work and shutdown.
9. Load/concurrency: realistic peak (concurrent staff, webhook bursts, Gmail backfill) against the single-process SQLite deployment; measure p95 latency and `SQLITE_BUSY` rates.
10. Privacy/legal: DPA, privacy notice, lawful basis for applicant data, sub-processor list (Google, Paystack), cross-border transfer position, retention schedule sign-off, data-subject request procedure.
11. Human usability test: a real institution completes onboarding, staff invites, configuration and first live case with **no** operator involvement.

---

## 6. Deployment, configuration and SQLite (assessment)

**What is sound.** Node ≥22.13, single Express process, SQLite in WAL mode with `busy_timeout`, versioned migrations that survive legacy databases, online backup API, and a documented HTTPS-proxy deployment (`docs/deploy-recipe.md`). Dependencies are pinned, `npm audit` is clean, and CI builds and boots the compiled server.

**What is missing or fragile.**

- **No config validation.** Every variable is read where it is used. A missing `COOKIE_SECURE=1` behind HTTPS silently yields a non-`Secure` session cookie; a missing `TRUST_PROXY=1` makes every per-IP limiter a single global bucket (documented in code, not enforced).
- **No process supervision artefact** (systemd/PM2/Docker) and **no `SIGTERM` handling**, so restarts are abrupt.
- **Readiness** is a static `{ok:true}`; nothing proves the database is writable, the poller is alive, or the outbox is draining.
- **Backups** are manual scripts with no schedule, no encryption, and no off-site copy in the repo.
- **Logs** go to stdout with framed, sanitised fields; no rotation, no shipping, no error reporting.
- **File storage** is inside SQLite (`attachments.content`, document-pack `content` BLOBs), which is secure-by-default (no web-served directory) but grows the database; capacity must be planned and `VACUUM`/retention operated.

**SQLite suitability.** For a pilot of a few institutions and low tens of concurrent staff, the current architecture is adequate: reads dominate, writes are short, WAL allows one writer with concurrent readers, and all writes are serialised in one process. It becomes the wrong choice when (a) you need more than one application instance for availability, (b) sustained write concurrency (simultaneous webhook bursts + Gmail backfill + staff actions) exceeds SQLite's single-writer budget and `SQLITE_BUSY` retries appear, or (c) the database grows past convenient backup/restore windows because of attachment BLOBs. **Do not migrate to PostgreSQL pre-emptively** — measure `SQLITE_BUSY` rate and backup duration first. Do, however, treat the single instance as a single point of failure and plan a warm-standby restore (backup + boot) with a tested RTO.

---

## H. Remediation applied in this audit

See `docs/production-readiness-audit-2026-12-changes.md` for the exact changes, tests and remaining blockers, and the updated verdict after remediation. The changes are deliberately narrow: platform administration, organisation suspension, provisioning, installation-integration lockdown, readiness/health, shutdown, boot-time configuration checks, and last-admin protection. Nothing was mocked, and no security control was relaxed to make onboarding easier.

**2026-12-09 — shared-tenant architecture.** Per-institution mailbox connections, sync state and senders; attribution before case routing with no organization-1 fallback; operator-only held intake; suspension enforced on web, intake, approved sends, follow-ups and background jobs (and it cancels future renewals by explicit policy); versioned AES-256-GCM credential encryption with an explicit migration; encrypted off-site backups, failure alerts and an isolated restore drill. Evidence and remaining blockers: `docs/production-readiness-audit-2026-12-changes.md` §6. Guarantees: `docs/tenant-isolation-and-operations.md`. **Live Gmail, Paystack and deployment checks remain unverified.**

---

## Final honest answer

> *"If I deployed Project AA today, could a real institution independently create or obtain its account, connect its services, use the software securely, manage its staff, maintain its subscription, and receive reliable service without me manually configuring things behind the scenes?"*

**No.** Not today.

- **Create/obtain an account:** no. There is no signup or invitation path; the only provisioning is first-run setup or an operator building an organisation and typing a password.
- **Connect its services:** **now yes, per institution** (2026-12-09): each institution connects its own mailbox and sender from its own Settings, credentials encrypted; an installation OAuth client may be provided by the operator. Live Gmail remains unverified here. See §H and `docs/tenant-isolation-and-operations.md`.
- **Use the software securely:** yes for tenant isolation and suspension; secrets and backups are encrypted with keys kept outside the database. The remaining gaps are operational (monitoring, live provider rehearsal), not architectural.
- **Manage its staff:** mostly yes, within one tenant — create, scope, permission, disable, reset — but no invites, no role changes, no ownership transfer.
- **Maintain its subscription:** only if you configure Paystack, turn enforcement on, and accept that there is no platform-wide billing oversight; untested against live provider events.
- **Receive reliable service:** partly. Readiness is honest, shutdown is graceful, encrypted off-site backups and a tested restore drill exist with failure alerts in the process and the documented scheduler; what is still missing is external monitoring/on-call and a real host deployment.

**What must change before launch:** the remediation in §H closes the "can't onboard, can't observe, can't suspend, can hijack another tenant's mail" gaps at the product level. Closed since this audit: per-institution Gmail/sender, held (operator-reviewed) unattributable mail, encrypted credentials, encrypted off-site backups with a tested restore drill, and suspension across every path including billing. Still required before *paying* customers: (1) live Paystack verification with enforcement in `observe` then `enforce`; (2) external monitoring + on-call, supervised restarts and a real host deployment; (3) a privacy/DPA package for applicant data; (4) a real end-to-end onboarding rehearsal by an institution with no operator present; (5) live Gmail rehearsal with a real mailbox.
