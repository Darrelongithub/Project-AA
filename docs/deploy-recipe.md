# Live deployment recipe (OP-8)

**Pilot terms:** 10 December 2026. This is an operational checklist, not evidence that a live-mail pilot has occurred. Keep the pilot in draft mode until the owner explicitly authorizes release.

## Runtime and environment

- Use Node.js **22.13 or newer** (the package engine is `>=22.13.0`). Install reproducibly with `npm ci`.
- Set `MODE=live`, `TRUST_PROXY=1`, and `COOKIE_SECURE=1` only when the app is behind exactly one controlled HTTPS reverse proxy. The proxy must strip/rewrite incoming forwarding headers and send correct forwarded protocol/client address values. Do not expose the app directly to untrusted traffic with proxy trust enabled.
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

Use a process supervisor (systemd/container orchestrator) with restart-on-failure, a dedicated unprivileged account, restricted ingress, and persistent storage. Configure health monitoring and log rotation without recording secrets or message bodies. Run migrations from the application boot path against a verified backup; do not edit the production SQLite schema by hand.

## OP-8 backup and restore

Run a backup before upgrades/migrations and on a scheduled cadence, then copy it to protected storage with retention appropriate to the data. The online SQLite backup API produces a consistent snapshot while the service is active:

```sh
BACKUP_DIR=/secure/backups MODE=live DB_PATH=/srv/project-aa/data.sqlite scripts/backup.sh
```

Verify the resulting file exists, has nonzero size, and is readable by SQLite; protect it as sensitive personal data. Backups can contain personal information and stored operational data. Test restore periodically against a **separate, idle** database path, never over the live database:

```sh
MODE=live DB_PATH=/srv/project-aa/restore-test.sqlite scripts/restore.sh /secure/backups/email-sorter-<stamp>.sqlite
```

Restore refuses to replace a database detected as active. Stop all writers before any production restore; inspect the restore CLI's explicit `--force-active-database` option only for a deliberate, reviewed recovery where the target is known to be idle. Do not use that override to bypass the normal stop-writers procedure. Validate the restored application and row counts before routing traffic back. Preserve the pre-restore database until recovery is confirmed.

## Pilot checklist — 10 Dec 2026

1. Owner confirms scope, contact point, data retention, incident/rollback plan, and lawful authority for the selected mail/data.
2. Confirm HTTPS, proxy topology, secure cookies, least-privilege credentials, storage permissions, monitoring, tested backup and restore, and no secret leakage.
3. Re-run typecheck and tests; run `npm run seed:demo-org` twice in a disposable test database and confirm the second run creates no duplicate seed records. Never use demo seed data in production.
4. Exercise representative messages in simulation/staging. Confirm uncertain/fallback classifications below 0.70 go to a person, non-Green cases cannot auto-send, and no machine decides an outcome. Review audit evidence.
5. Start the real-mail pilot in draft-only mode. A human reviews all cases and drafts. Do not expand the send allowlist or enable automatic sending as part of this recipe.
6. Stop immediately on unexpected sends, tenant/data leakage, missing audit trails, backup/restore failure, or safety-gate regression. Preserve evidence, disable live processing, notify the owner, and restore only via the reviewed recovery procedure.

A successful checklist is not a substitute for explicit owner approval or the human review required by the product.