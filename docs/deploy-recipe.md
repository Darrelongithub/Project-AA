# Live deployment recipe (OP-8)

**Pilot terms:** 10 December 2026. This is an operational checklist, not evidence that a live-mail pilot has occurred. Keep the pilot in draft mode until the owner explicitly authorizes release.

## Runtime and environment

- Use Node.js **22.13 or newer** (the package engine is `>=22.13.0`). Install reproducibly with `npm ci`.
- Set `MODE=live`, `TRUST_PROXY=1`, and `COOKIE_SECURE=1` only when the app is behind exactly one controlled HTTPS reverse proxy. The proxy must strip/rewrite incoming forwarding headers and send correct forwarded protocol/client address values. Do not expose the app directly to untrusted traffic with proxy trust enabled.
- Set `HOST` to control the bind address. Unset keeps the default `0.0.0.0` (all interfaces). Behind an on-host reverse proxy, set `HOST=127.0.0.1` explicitly so the app is reachable only through the proxy (the `infra/hosting-proof/oracle/ars.env.example` template does this). An explicitly empty or invalid `HOST` value refuses startup with a clear error — it never silently falls back to all interfaces. The boot log prints the actual configured `HOST:PORT`.
- Set `DB_PATH` to a persistent, access-restricted SQLite file location. Ensure the service account can write it and its directory. Keep database files, backup files, OAuth credentials, and `.env` out of source control and public web roots.
- Supply Gmail/Gemini credentials through the deployment secret manager or protected environment injection; never put credentials in this recipe, shell history, logs, or checked-in files. Grant Gmail least privilege; do not grant `gmail.modify`.
- Keep `automation_mode=draft` and the automatic-send allowlist empty during setup and pilot preparation. No deployment setting or rule bypasses the Green-only, confidence >= 0.70, and human-only decision safeguards. Only factual, fully qualified Green responses may be eligible for automatic sending under the existing gates; outcomes remain human-recorded.

## Install and start

```sh
node --version                 # must be v22.13.0 or later
npm ci
npm run typecheck
npm test
npm run build
MODE=live TRUST_PROXY=1 COOKIE_SECURE=1 npm start
```

Use a process supervisor (systemd/container orchestrator) with restart-on-failure, a dedicated unprivileged account, restricted ingress, and persistent storage. On boot the service logs `config_*` findings for unsafe or incomplete configuration and refuses to start when a setting cannot work (billing enforcement without Paystack/encryption keys or HTTPS, an invalid `PUBLIC_APP_URL`). Treat those as deploy failures, not noise. `SIGTERM` drains in-flight work and closes SQLite before exit, so give the supervisor a stop timeout of at least 20 seconds. Run migrations from the application boot path against a verified backup; do not edit the production SQLite schema by hand.

### Platform administration (who runs the installation)

- The administrator created by first-run `/setup` is the **platform operator** and sees `/platform`.
- On an installation created before that console existed, promote an existing administrator once:
  `PLATFORM_ADMIN_USERNAME=<username> npm start` (one boot) or `npm run platform:grant -- <username>`.
  Further grants/revocations happen inside `/platform`; tenant administrators can never grant the role.
- `/platform` is where a new institution is provisioned (institution + its first administrator + a
  one-time reset code the customer redeems to set their own password), where an institution is suspended
  or reactivated, and where connection health and subscription state are visible. Operators are exempt
  from suspension so they can investigate a suspended customer.
- Suspension closes the product for that institution (all of its sessions are ending) and keeps its data.
  Reactivation restores access; nothing is deleted.

### Health checks and monitoring

`GET /healthz` is a minimal public liveness/database response; it does not expose tenant connection detail. Point the supervisor/uptime monitor at it — do not treat an HTTP 200 from `/login` as readiness. Run `npm run readiness` through a private operator channel for per-organization connection health (expected poll: 60 seconds; stale grace: 15 minutes). The result is not provider verification and includes no pending/backoff evidence because the current schema does not persist that state. Use `npm run mailbox:invariants -- --organization-id=<id>` for a read-only comparison of the runtime and billing registries; it does not repair drift or decide billable semantics. Alert on: repeated `/healthz` failures, boot-time `config_*` errors, any institution's connection showing **failing** or **not polled for over 36 hours** in `/platform` (the panel raises an "Attention" banner and per-row state from `organization_mail_connections`), a non-zero `npm run backup` exit, a missing daily backup, and any restore-drill failure. Keep the alert channel and the on-call owner written down before the first customer.

## Encryption keys (set these before the first mailbox)

| Key | What it protects | Notes |
| --- | --- | --- |
| `SECRETS_ENCRYPTION_KEY` | Mailbox client secrets and refresh tokens, ingest keys — the `secrets` table and `organization_mail_connections` | Required in live mode. `openssl rand -base64 32`. Keep it outside the database and the repo. |
| `BACKUP_ENCRYPTION_KEY` | The whole database file at rest (every customer document, case and audit line) | Use a **different** key. Store it somewhere other than the backup destination. |
| `ARCHIVE_ENCRYPTION_KEY` | Retained archive bundles (`npm run retain`) | Separate again. |
| `BILLING_ENCRYPTION_KEY` | Reusable card authorizations | Required when billing is enforced. |

Values written by the application carry `v1.<keyId>.<payload>` — an explicit version and a key id, AES-256-GCM, so a wrong key or a tampered row fails loudly instead of producing a garbage token. **Plaintext is never written by a current build.** An installation upgraded from an older build may still hold plaintext rows; migrate them explicitly:

```sh
npm run backup                     # first
npm run secrets:encrypt -- --dry-run
npm run secrets:encrypt
```

The migration encrypts every plaintext secret, moves a legacy single-mailbox configuration (`gmail_address`/`gmail_client_id` settings plus the `gmail_client_secret`/`gmail_refresh_token` secrets) into **organization 1's own connection**, and clears those legacy keys. It is idempotent. Losing `SECRETS_ENCRYPTION_KEY` means customers reconnect their mailboxes; it does not expose documents.

## Per-institution mailboxes (no shared mailbox)

Each institution connects its own Gmail address from **its own** Settings → Connections. It stores its own OAuth client secret and refresh token (encrypted), its own sync state, and its own sender. `GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET` may supply a shared OAuth *client* for the installation, but never a refresh token.

There is deliberately no installation-wide mailbox any more. Mail is attributed before case-type routing:

- delivered-to matches exactly one institution's inbound address → that institution;
- no match, or two institutions claiming the same address → **held** in `/platform` → Held mail. Nothing is created, no customer can see it. The operator releases it to one institution (processed on that institution's next sync) or discards it;
- a connection is bound to its own institution: mail fetched by tenant B is never filed under tenant A, even if the address says so.

Platform capabilities are separate from the tenant `admin` role: provisioning, suspension, tenant switching, held mail and installation credentials all require `is_platform_admin` (grant with `npm run platform:grant -- <username>` or in `/platform`). Being organization 1 grants nothing.

## Suspension (what it does, on purpose)

`POST /platform/organizations/suspend` ends the institution's sessions, blocks sign-in, pauses intake (no cases, no replies), blocks manual and automated sends, pauses follow-ups and escalation, skips its mailbox polling, and **cancels its future renewal at period end** — a suspended customer is never charged again. Reactivation restores access but does **not** silently restart billing: the customer re-enables it from Billing, so consent stays explicit. The audit line records both the suspension and the billing cancellation.

## OP-8 scheduled, encrypted, off-site backups

`npm run backup` writes an AES-256-GCM encrypted snapshot using SQLite's online backup API (consistent while the service keeps writing). It refuses to write a plaintext backup unless `BACKUP_ENCRYPTION_KEY` is unset **and** `ALLOW_UNENCRYPTED_BACKUPS=1` is set explicitly.

```sh
# /etc/cron.d/project-aa-backup  (runs as the service account)
17 2 * * *  cd /srv/project-aa && set -a && . ./.env && set +a && \
  BACKUP_DIR=/srv/backups npm run backup >> /var/log/paa-backup.log 2>&1 && \
  rclone copy /srv/backups remote:paa-backups/$(date +\%F) --immutable
```

- **Off-site:** the second half of the line copies the encrypted file to object storage with immutable (write-once) semantics and a retention rule. Never keep the only copy on the same host as the database.
- **Failure alert:** a non-zero exit is visible to cron/monitoring; failures are also appended to `$BACKUP_DIR/backup-alerts.log` and POSTed to `BACKUP_ALERT_WEBHOOK` (https only) when it is set. Alert on *absence* of a fresh backup too — an unmonitored backup is not a backup. For systemd staging hosts, `ars-backup.service` also has an `OnFailure=` Gmail sender (`ars-backup-failure-email.service`) so failures before Node starts still alert the owner; see `docs/backup-failure-gmail-alerts.md` for the separate `gmail.send`-only OAuth flow, credential permissions, and revocation.
- **Key custody:** `BACKUP_ENCRYPTION_KEY` lives in the secret manager / host environment, never in `/srv/backups`, the database, or the repository. Losing it loses the backups; losing the backups is worse.
- **Retention:** keep enough generations to cover the recovery window you promised the owner (e.g. 7 daily + 4 weekly), and delete expired copies from the off-site store, not just the host.

## Restore, and the isolated restore drill

Restore against a **separate, idle** database path, never over a live database:

```sh
MODE=live DB_PATH=/srv/project-aa/restore-test.sqlite scripts/restore.sh /srv/backups/email-sorter-<stamp>.sqlite.enc
```

`restore.sh` detects the `.enc` format, requires `BACKUP_ENCRYPTION_KEY`, decrypts to a private temp file, and removes it afterwards. Restore refuses to replace a database detected as active; `--force-active-database` exists only for a reviewed recovery where the target is known idle — never to skip the stop-writers step. Preserve the pre-restore database until recovery is confirmed.

Prove the backup actually comes back, on a throwaway copy, with the guards on:

```sh
BACKUP_ENCRYPTION_KEY=… SECRETS_ENCRYPTION_KEY=… MODE=mock \
  scripts/restore-drill.sh /srv/backups/email-sorter-<stamp>.sqlite.enc
```

The drill restores into a temp directory, boots it with `RESTORE_DRILL=1` on a loopback port, waits for a real `/healthz` 200, asserts the process logged the drill banner and that billing is disabled, then stops it and deletes the copy. In drill mode outbound mail is recorded, not sent; the mailbox poll, the billing sweep, hosted checkout and the Paystack webhook are all disabled. Run it after every restore-procedure change and at least monthly; record the date and result.

Latest drill evidence: **run 2026-12-09 in this workspace** on an encrypted backup produced by `npm run backup` — restore OK, `/healthz` 200, drill guards present, temp copy removed. That is a drill of the procedure, not a rehearsal on production data.

## Pilot checklist — 10 Dec 2026

1. Owner confirms scope, contact point, data retention, incident/rollback plan, and lawful authority for the selected mail/data.
2. Confirm HTTPS, proxy topology, secure cookies, least-privilege credentials, storage permissions, monitoring, tested backup and restore, and no secret leakage.
3. Re-run typecheck and tests; run `npm run seed:demo-org` twice in a disposable test database and confirm the second run creates no duplicate seed records. Never use demo seed data in production.
4. Exercise representative messages in simulation/staging. Confirm uncertain/fallback classifications below 0.70 go to a person, non-Green cases cannot auto-send, and no machine decides an outcome. Review audit evidence.
5. Start the real-mail pilot in draft-only mode. A human reviews all cases and drafts. Do not expand the send allowlist or enable automatic sending as part of this recipe.
6. Stop immediately on unexpected sends, tenant/data leakage, missing audit trails, backup/restore failure, or safety-gate regression. Preserve evidence, disable live processing, notify the owner, and restore only via the reviewed recovery procedure.

A successful checklist is not a substitute for explicit owner approval or the human review required by the product.