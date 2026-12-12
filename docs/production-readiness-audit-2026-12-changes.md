# Historical production-readiness remediation snapshot — December 2026

This records changes and test results at its original review point. It is not current release evidence and does not describe the latest code by itself. Consult current source/tests and the dated readiness note before release decisions.

At that review point, it documented what the audit (`docs/production-readiness-audit-2026-12.md`) changed, what was
tested, what the results were, and what was deliberately **still** open. Nothing here is a mock or a
staged success: every route below is wired to the real repository and database, and every test runs the
real Express app over HTTP.

---

## 1. What changed

### 1.1 Platform administration (new capability, separate from tenant `admin`)

| Piece | Where |
|---|---|
| `staff_users.is_platform_admin` column (migration + fresh schema) | `src/db/db.ts` (`ADDITIONS`) |
| `isPlatformAdmin`, `setPlatformAdmin`, `platformAdminCount`, `bootstrapPlatformAdmin` | `src/db/repo.ts` |
| `listPlatformOrganizations()` — one row per institution: created date, active/total staff, case count, last mail, last case activity, inbound address, subscription status/period/trial, last payment failure | `src/db/repo.ts` |
| `requirePlatformAdmin` guard (404 for everyone else, so the surface is not enumerable from a customer account) | `src/web/auth.ts` |
| Console UI and suspended-workspace page | `src/web/platform.ts` (new) |
| `/platform`, `/platform/organizations/create`, `/platform/organizations/suspend`, `/platform/organizations/reactivate`, `/platform/admins/grant`, `/platform/admins/revoke`, `/platform/reset-code` | `src/web/server.ts` |
| Sidebar + command-palette entry, visible only to operators | `src/web/views.ts` |
| First-run `/setup` administrator becomes the installation operator | `src/web/server.ts` |
| Bootstrap for installations that predate the console: `PLATFORM_ADMIN_USERNAME=<existing admin>` at boot, or `npm run platform:grant -- <username>` | `src/cli/serve.ts`, `src/cli/platformGrant.ts` (new), `package.json` |

The console shows counts and status only. Applicant content is still reached through the audited tenant
switcher (now also available to platform operators), not through a cross-tenant data browser.

### 1.2 Customer provisioning without a password hand-off

`/platform/organizations/create` creates, in one transaction: the institution, its starter reply
templates, its permanent ingest key, and one administrator with an **unguessable placeholder password**.
The operator is shown a **single-use 30-minute reset code** (existing, audited reset-code machinery) and
hands it to the customer out of band; the customer chooses their own password at `/reset-password`.
The operator never knows or chooses the customer's password, and no database access is involved.

### 1.3 Organisation suspension and off-boarding control

| Piece | Where |
|---|---|
| `organizations.suspended_at`, `organizations.suspended_reason` | `src/db/db.ts` |
| `organizationSuspension`, `setOrganizationSuspended`, `purgeOrganizationSessions` | `src/db/repo.ts` |
| Per-request suspension gate (403 page explaining the state, with a working sign-out) | `src/web/server.ts` |
| Login refusal for a suspended institution (password and Google sign-in) | `src/web/server.ts` |
| Suspend/reactivate from the platform console, audited with operator, reason and session count | `src/web/server.ts` |

Data is retained; nothing is deleted. An already-open browser stops working because every session for
that institution is purged on suspension.

### 1.4 Cross-tenant configuration takeover closed

`/settings/gmail/credentials`, `/connect`, `/callback`, `/test`, `/sync`, `/backfill` and `/disconnect`
were guarded by `role === "admin"` only — any customer's administrator could replace the installation's
mailbox, OAuth client and public origin, affecting every other customer. They now require the head-office
tenant or a platform operator (`requireInstallationAdmin`), and tenant admins see a read-only Connections
panel that shows their own inbound address instead of a control they must not use. Gemini was already
head-office-only and remains so.

Institution creation (`/config/organizations/create`) is likewise an operator action now; tenant admins
keep every other configuration surface. This also removes the "any tenant admin can mint unlimited
organisations with ingest keys" path.

### 1.5 Account lifecycle

- `/staff/role` — promote/demote within one institution, refusing self-change, refusing to remove the last
  active administrator, and refusing any change to a platform operator by a tenant admin.
- `/staff/toggle` — refuses disabling the last active administrator; disabling now also ends that
  member's sessions (a disabled account can no longer keep a live cookie).
- `/staff/password` and `/staff/reset-code` — refuse to act on a platform operator unless the actor is one.
- The staff table shows a `platform` badge on operator accounts and a role selector where the actor may
  legitimately use it.

### 1.6 Readiness, shutdown and configuration validation

- `/healthz` now executes a real database probe and returns **503** with `{ok:false,database:"unavailable"}`
  when it fails, instead of an unconditional `{ok:true}`.
- `SIGTERM`/`SIGINT` drain the HTTP server, close SQLite, and exit; a 15-second watchdog forces exit if a
  request hangs.
- `src/util/preflight.ts` validates the deployment at boot and logs framed `config_*` findings: mock mode,
  missing `COOKIE_SECURE`/`TRUST_PROXY`, missing/invalid `PUBLIC_APP_URL`, billing enforcement without
  `PAYSTACK_SECRET_KEY`/`BILLING_ENCRYPTION_KEY`/HTTPS (errors, refuse to boot), missing
  `ARCHIVE_ENCRYPTION_KEY`, missing Google OAuth client.
- Security headers added: `X-Content-Type-Options: nosniff`, `Referrer-Policy: same-origin`,
  `Permissions-Policy` (camera/microphone/geolocation off). No CSP yet — the console uses inline styles
  and may be embedded in a preview frame.

---

## 2. Tests added or updated

| File | Covers |
|---|---|
| `test/platform-console.test.ts` (new, 11 tests) | console invisible/unusable for tenant admins (404); tenant cannot create organisations from `/config`; full provisioning → reset code → customer-chosen password → sign-in; suspension ends an open session and refuses fresh logins; reactivation restores access; Gmail credential writes refused for a tenant and allowed for head office; tenant cannot disable/reset/demote a platform operator; self-demotion refused and successor promotion works; `/healthz` proves the database |
| `test/preflight.test.ts` (new, 5 tests) | every unsafe default warns; a complete live configuration is clean; enforcement without Paystack is an error; enforcement without HTTPS is an error; non-HTTPS/dirty `PUBLIC_APP_URL` is an error |
| `test/case-type.test.ts`, `test/ppr-attachment-sets.test.ts`, `test/ppr-p19-generic-pipeline.test.ts` | these provision a second institution through the admin route, so their acting administrator is now explicitly flagged as a platform operator — the behaviour under test (tenant configuration) is unchanged |

Existing suites that already pin tenant isolation, staff scoping, billing webhooks, CSRF and the reset-code
lifecycle were left untouched and still pass.

---

## 3. Automated results (actual, this branch)

| Gate | Result |
|---|---|
| `npm run typecheck` | clean |
| `npm test` (vitest, 111 files) | **111 files passed; 972 passed, 1 skipped** |
| `npm run eval:synthetic` | accuracy and auto-send precision bars MET; no misclassified messages |
| `npm run simulate` | 409/409 checks passed across 26 scenarios |
| `npm run stress` | 1000/1000 cases clean; determinism 11/11 |
| `npm run build` | clean |
| Compiled server boot (`dist/src/cli/serve.js`, fresh DB) | answered `GET /healthz` with `{"ok":true,"database":"ok"}`, every log line framed, no migration errors |
| Graceful shutdown | `SIGTERM` → `serve: draining` → `serve: stopped cleanly`, exit 0 |
| `npm audit --omit=dev` | 0 vulnerabilities |

Sandbox note: the native `better-sqlite3` binding had to be compiled from source against the local Node
headers (`node-gyp rebuild --nodedir=/usr/local`) because outbound access to `nodejs.org` prebuilds is
restricted here. This is an environment detail, not a repository change — `node_modules` is not committed.

---

## 4. What is still open (deliberately, and why)

> **Superseded in part, 2026-12-09.** Items 1 and 2 below described the state before the shared-tenant
> work. Per-institution mailboxes/senders, held intake, encrypted credentials and encrypted off-site
> backups are now implemented, tested and documented (see §6). The remaining blockers are listed in §6.4.

These are **not** fixed by this change set. They remain launch blockers for a paying, unattended rollout,
and the audit's verdict therefore remains **READY AFTER SPECIFIC FIXES** (pilot with operator-provisioned
accounts) rather than **READY TO PUBLISH**.

1. **Per-institution Gmail/sender.** One mailbox still serves the installation; attribution is by inbound
   address with a fallback to organisation 1. Two institutions cannot connect separate inboxes or send
   from their own address. The console now states this explicitly, and the takeover path is closed, but
   the architecture is unchanged. Options: (a) per-organisation Gmail credentials + one poll loop per
   connected tenant (the correct fix, a real refactor of ingestion and sending), or (b) a contractual
   single-mailbox model with per-tenant sender identities. Decide before selling to a second institution.
2. **Secrets at rest.** The Gmail refresh token and Gemini API key are plaintext in the `secrets` table;
   backups are unencrypted files. Billing authorizations are already AES-256-GCM encrypted. Next step:
   encrypt secret values with a key from the environment (as `billing/crypto.ts` does) and encrypt or
   restrict backups, with a documented key-rotation procedure.
3. **Monitoring and alerting.** Readiness is now honest, but nothing outside the process watches it in
   this repository: no systemd/container unit, no uptime check, no error reporting, no metric for poll
   failures or webhook silence. In-app notifications remain the only failure surface a customer sees.
4. **Billing.** Code paths are complete and tested against synthetic provider events, but there is no
   evidence of a live Paystack lifecycle (KES 3 verification + refund, charge, renewal, failure, cancel),
   enforcement still defaults to `off`, and there is no dunning email. Run `observe`, reconcile with
   `npm run billing:reconcile`, then `enforce` — with the preflight checks now refusing half-configured
   enforcement.
5. **Self-service signup.** Institutions still cannot create their own account; an operator must
   provision. That is now a product decision (invitation-only) rather than a database chore, but it is
   not self-service.
6. **Email delivery, privacy/DPA, data export and account closure**, per-organisation retention, 2FA and
   session management — all unchanged and listed in the audit's section F.
7. **SQLite.** Unchanged and still appropriate for a single-instance pilot; revisit when you need more than
   one instance, sustained concurrent writes, or a backup window shorter than the current file size allows.

---

## 5. Honest answer after remediation

> *"If I deployed Project AA today, could a real institution independently create or obtain its account,
> connect its services, use the software securely, manage its staff, maintain its subscription, and
> receive reliable service without me manually configuring things behind the scenes?"*

**Still no — but the operator is no longer forced into the database, and the security gap that let one
tenant reconfigure another is closed.**

- **Obtain an account:** you provision it in the console in one step and hand over a one-time code. The
  institution chooses its own password. Independent self-signup does not exist.
- **Connect its services:** no — the mailbox is still installation-wide, and the customer cannot attach
  a second one. This is the single remaining blocker that forces you behind the scenes.
- **Use the software securely:** yes for data isolation, auth, CSRF and suspension; integrations and
  secrets remain installation-scoped and plaintext at rest.
- **Manage its staff:** yes, including promotion/demotion and last-admin protection, but without email
  invitations.
- **Maintain its subscription:** only once you configure Paystack and move enforcement to observe/enforce,
  and only with manual oversight of failures.
- **Receive reliable service:** better (honest readiness, graceful restarts, validated config) but not yet
  unattended: no external monitoring, alerting, scheduled encrypted backups, or per-tenant integration
  health alarms.

Launch sequence I would accept: (1) pilot with one institution on the shared mailbox, contractually agreed;
(2) fix per-tenant mail and secret encryption; (3) prove the Paystack lifecycle in `observe`, then
`enforce`; (4) add uptime/error monitoring and scheduled encrypted off-site backups with a restore drill;
(5) then open to independent institutions.

---

## 6. Shared-tenant architecture (2026-12-09)

Nine-point directive: finish the shared-tenant architecture before adding product features. This section
records what was built, what ran, and what is still not proven.

### 6.1 What changed

| Area | Change | Where |
|---|---|---|
| Platform capability | No "organization 1 / head-office admin" shortcut remains. Gemini key, public origin, mailbox-free installation settings, tenant switching, held mail and provisioning all require `is_platform_admin`; a tenant admin gets `404`. A platform admin sees `Platform console` in the nav and changes the model key there. | `src/web/server.ts`, `src/web/platform.ts`, `src/db/repo.ts` (`getSession.can_switch`) |
| Per-institution mailbox | New `organization_mail_connections` table, PK `organization_id` (one connection per institution): address, encrypted client secret + refresh token, `disabled_at`, `last_sync_at`, `last_error`. `src/ingestion/connections.ts` resolves one institution's connection: stored credentials win; env may supply a shared OAuth *client* only; a refresh token is never borrowed. | `src/db/db.ts`, `src/db/repo.ts`, `src/ingestion/connections.ts` |
| Per-institution sending | `OrganizationSenderRouter` + `EmailSender.deliversFor`; `SendExtras.organizationId` at every send site (pipeline auto-send, follow-ups, manual template send); `senderDelivers(sender, org)` replaces the global `sender.delivers` check; `organizationSender` takes the From address from that institution's own connection. | `src/ingestion/senderRouter.ts`, `src/pipeline/adapters.ts`, `src/pipeline/index.ts`, `src/followups/index.ts`, `src/web/server.ts`, `src/branding.ts` |
| Attribution before routing | `organizationForInboundAddress` returns `matched | unmatched | conflict`; the organization-1 fallback is gone; `processEmail` refuses an unattributed or suspended tenant with a visible skip reason. A mailbox's own connection owns its mail; mail addressed to another institution or to two institutions is held. | `src/db/repo.ts`, `src/ingestion/index.ts`, `src/pipeline/index.ts` |
| Held intake | New `intake_holds` table (operator-only, `UNIQUE (provider, message_id)`), reasons `unmatched_address` / `conflicting_inbound_addresses` / `address_belongs_to_another_tenant`. `/platform` lists them with release-to-one-institution and discard; released mail is fetched and processed on that institution's next sync (`src/ingestion/holds.ts`), bound explicitly. No customer view ever shows held mail. | `src/db/db.ts`, `src/db/repo.ts`, `src/web/platform.ts`, `src/web/server.ts`, `src/ingestion/holds.ts` |
| Per-institution sync | `serve` builds a mailbox per institution from its own connection, polls every non-suspended connection, records per-institution sync/error, and drains that institution's released holds. `gmailSync`/`gmailBackfill`/`gmailTest` are scoped to the acting institution; the OAuth callback rejects a transaction started in another institution. | `src/cli/serve.ts`, `src/web/server.ts` |
| Suspension | One meaning on every path: sessions purged, sign-in and pages refused, intake skipped, manual/automated sends refused, follow-ups and escalation skipped, mailbox polling skipped. **Billing policy is explicit:** suspension also cancels the future renewal at period end, and reactivation does not silently restart billing. | `src/web/server.ts`, `src/ingestion/index.ts`, `src/followups/index.ts`, `src/billing/service.ts` |
| Encrypted credentials | `src/util/secretbox.ts`: `v1.<keyId>.<payload>`, AES-256-GCM, key id in the value, refuses plaintext. `secrets` writes are encrypted when `SECRETS_ENCRYPTION_KEY` is set; `organization_mail_connections` secrets are always encrypted (a missing key is an error, not a fallback). Legacy plaintext stays readable and is migrated explicitly by `npm run secrets:encrypt`, which also moves a legacy single mailbox into organization 1's connection. | `src/util/secretbox.ts`, `src/db/repo.ts`, `src/cli/encryptSecrets.ts` |
| Encrypted backups + alerts + drill | `npm run backup` encrypts the whole database (customer documents included) with `BACKUP_ENCRYPTION_KEY`, refuses plaintext by default, and alerts on failure (log line + optional HTTPS webhook). `restore` decrypts `.enc` transparently. `scripts/restore-drill.sh` restores into a temp copy, boots with `RESTORE_DRILL=1`, requires `/healthz` 200, asserts the drill guards, then deletes the copy. | `src/db/backupCrypto.ts`, `src/db/backupAlerts.ts`, `src/cli/backup.ts`, `src/cli/restore.ts`, `scripts/restore-drill.sh` |
| Restored copy cannot act | `RESTORE_DRILL=1` disables mailbox polling, follow-up/escalation sweeps, all outbound senders (recording sender), the billing sweep, hosted checkout and the Paystack webhook (503). | `src/cli/serve.ts`, `src/billing/service.ts`, `src/web/billing-routes.ts` |

### 6.2 Tests added or updated

| File | Covers |
|---|---|
| `test/two-organization-connections.test.ts` (new, 6) | two institutions through the real routes: B's credential save leaves A byte-identical; OAuth transaction is bound to the institution that started it and another institution cannot consume the state; disconnect B leaves A's token intact; sync/backfill are called with the acting institution only; sender selection per institution; `connectionCredentials` never lends A's token to B |
| `test/suspension-all-paths.test.ts` (new, 7) | web (sessions purged, sign-in refused), intake (no case), pipeline skip reason, manual send (nothing sent), follow-ups (nothing sent), escalation sweep (skipped), billing (renewal canceled + audit text) |
| `test/intake-holds.test.ts` (new, 6) | held mail invisible to tenants, operator-only actions (a customer administrator gets 403), release to exactly one institution, discard, released mail processed on that institution's sync, idempotent holding |
| `test/secretbox.test.ts` (new, 11) | round trip, fresh nonce, refuses missing key, malformed key, wrong key, tampered ciphertext, legacy plaintext refusal, truncated payload; connection secrets stored encrypted and never in the status surface; write-only UI keeps stored secrets; disconnect destroys credentials but keeps the address |
| `test/backups-and-restore-drill.test.ts` (new, 7) | whole-file encrypt/decrypt round trip, no plaintext in the backup, missing key refused, wrong key/tampered file refused, alert line written; in drill mode checkout throws, the sweep makes no provider call, the webhook answers 503 |
| `test/tenant-attribution.test.ts` (rewritten) | `matched`/`unmatched`/`conflict`; no organization-1 fallback; conflict detection; bound connection owns its mail; a message naming another institution is held, not filed; suspended mail not processed; pipeline refuses unattributed/suspended |
| `test/agent1-isolation.test.ts` (from `main`) | two customer institutions with real mailboxes, per-connection locks/generations, dedupe per (message, organization), held mail and platform powers — kept and made to pass against this branch's attribution rule |
| `test/platform-console.test.ts` | the old "head office may administer the shared mailbox" tests replaced by per-institution ownership and isolated disconnect |
| `test/web.test.ts`, `test/owner-acceptance.test.ts`, `test/gmail-*.test.ts`, `test/google-auth.test.ts`, `test/bughunt4.test.ts`, `test/pipeline-order-proofs.test.ts`, `test/gemini-model.test.ts`, `test/v5.test.ts`, `test/message-categories.test.ts`, `test/config-customisation.test.ts`, `test/demo-org.test.ts`, `test/billing-bughunt.test.ts`, `test/preflight.test.ts`, `test/ppr-secrets.test.ts` | updated to the per-institution model, platform-only model key, encrypted secrets, tenant switching as a platform capability, and the two new preflight findings |

### 6.3 Results (actual, this branch)

| Gate | Result |
|---|---|
| `npm run typecheck` | clean |
| `npm test` | **117 files passed; 1043 passed, 1 skipped** (after the merge below) |
| `npm run eval:synthetic` | bars MET; no misclassified messages |
| `npm run simulate` | 409/409 checks |
| `npm run stress` | 1000/1000 clean; determinism 11/11 |
| `npm run build` | clean |
| Boot smoke (`dist/src/cli/serve.js`, fresh DB) | `/healthz` **200** `{"ok":true,"database":"ok"}`; boot log states no institution has a mailbox; `SIGTERM` → `stopped cleanly` |
| `npm run secrets:encrypt -- --dry-run` then `npm run secrets:encrypt` | dry run listed exactly the plaintext row + the legacy mailbox; the real run encrypted it, migrated the legacy mailbox into organization 1's connection, cleared the legacy settings; a second run reported "nothing to do" |
| `npm run backup` (with `BACKUP_ENCRYPTION_KEY`) | wrote `email-sorter-…sqlite.enc`, header `PAA-BACKUP-v1`, no plaintext copy left |
| `scripts/restore-drill.sh` on that backup | restored into a temp directory, booted with `RESTORE_DRILL=1`, `/healthz` 200, drill banner and "billing sweep disabled" present, copy deleted |
| `npm audit --omit=dev` | 0 vulnerabilities |

**Browser checks: not performed.** This sandbox has no Chromium binary (`playwright-core` resolves an
executable that does not exist) and the browser download host is outside the allowed network. The HTML
that a browser would render is exercised through the real Express app in the suites above; no claim is
made that a real browser was driven.

**Live Gmail, Paystack and deployment: unverified.** No real Google token exchange, mailbox fetch, send,
Paystack charge or host deployment was performed here, and none is claimed.

### 6.3b Re-verification after merging `main` (2026-12-09)

`main` had meanwhile landed its own take on per-institution connections (PR #23). The two were
reconciled by hand — no `-X ours`/`-X theirs`, no silently dropped hunk — onto **one** storage model and
one attribution rule, then everything was re-run from scratch:

| Gate | Result after the merge |
|---|---|
| `npm run typecheck` | clean |
| `npm test` | **117 files passed; 1043 passed, 1 skipped** |
| `npm run build` | clean |
| `npm run eval:synthetic` | bars MET; no misclassified messages |
| `npm run simulate` | 409/409 checks |
| `npm run stress` | 1000/1000 clean; determinism 11/11 |
| Boot smoke (fresh DB, `npm run serve`) | `/healthz` **200**; `SIGTERM` → `serve: stopped cleanly` |
| `npm run backup` then `scripts/restore-drill.sh` | encrypted backup written; drill restored it, booted `RESTORE_DRILL=1`, `/healthz` 200, banner + billing guard present |
| `npm run secrets:encrypt -- --dry-run`, real run, re-run | 3 plaintext rows → ciphertext; legacy mailbox migrated to the owning organization's connection; second run "nothing to do" |
| `npm audit --omit=dev` | 0 vulnerabilities |

What the merge changed in behaviour, deliberately:

- **One mailbox table.** `organization_mail_connections` is the only storage; the
  `gmailConnectionStatus`/`getGmailConnection`/`saveGmailConnection` family is a presentation layer over
  it. The parallel `organization_integrations` table is gone.
- **Credentials encrypted on write** in that table too, not just in `secrets`; a missing
  `SECRETS_ENCRYPTION_KEY` refuses the write instead of storing plaintext.
- **Attribution is stricter than either parent.** Mail fetched through an institution's mailbox is
  checked against the recipient header: if it names another institution, or two at once, the message is
  **held** for an operator — it is filed nowhere. `processEmail` refuses an unattributable message and a
  suspended institution rather than falling back to organization 1.
- **Platform powers need an explicit grant** (`staff_users.is_platform_admin`, re-read on every request)
  or an administrator of the tenant `primary_organization_id` *names*; the setting has no implicit value,
  so organization 1 confers nothing by default. `requirePlatformAdmin` answers 403 without that.

### 6.4 Still open after this work

1. Live provider verification (Gmail connect/fetch/send; Paystack checkout, renewal, failure, cancel) with real credentials.
2. External uptime/error monitoring and an on-call channel; the in-app `/platform` "Attention" banner and
   backup alert log exist, but nothing outside the process pages anyone.
3. Self-service signup, DPA/privacy pack, per-institution data export and account closure, per-institution
   retention, 2FA/session management (audit §F).
4. A real deployment (systemd/container unit, HTTPS, proxy) — verified only as a local process here.
5. SQLite at scale, and a second application instance (single-writer assumption unchanged).
