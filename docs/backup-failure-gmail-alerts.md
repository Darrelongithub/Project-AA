# Owner-only Gmail backup-failure alerts (staging)

**Status:** implemented for owner-run staging configuration. This change was not deployed by the PR, no live email was sent while developing it, and no Google credential exists in Git, chat, command arguments, or logs.

## What this does

When systemd marks `ars-backup.service` as failed, systemd starts `ars-backup-failure-email.service`. That separate sender emails the fixed owner address:

- From: `darrelochimi@gmail.com`
- To: `darrelochimi@gmail.com`
- Subject: `[ARS staging] Backup failed — action required`

Because systemd triggers it, the alert path does not depend on the backup Node process having started. Missing Node, a bad environment file, a permission failure, an OOM kill, or an ordinary non-zero backup exit all reach the same handler.

The email contains only fixed text plus safe metadata (time, service, systemd result/status, invocation ID, hostname). It does not include journal excerpts, backup contents, customer data, tokens, or provider error text.

## Security model

- Sender library: the already-packaged, maintained `googleapis` Node client. No new mail library was added.
- OAuth client: a **new, separate Google Desktop-app OAuth client/token store created only for this alert sender**. Do not reuse the rclone OAuth client, the tenant mailbox OAuth client, or their token files.
- Scope requested and enforced: exactly `https://www.googleapis.com/auth/gmail.send`.
  - The authorization helper rejects a grant whose returned/access-token scope set is not exactly that one scope.
  - The VM sender again refuses to run unless its credential file records exactly that scope.
  - No `gmail.readonly`, `gmail.modify`, full-mail access, OpenID/email profile scope, or SMTP password is used.
- Sender and recipient are constants in code. Environment variables cannot redirect the alert to another address.
- Alert delivery is bounded:
  - at most 3 send attempts;
  - each attempt is capped at 8 seconds;
  - the whole send operation is capped at 25 seconds (systemd allows 45 seconds);
  - only failures known not to have been accepted by Gmail are retried (429, 408, DNS/connect failures). Timeouts and 5xx responses are treated as ambiguous and are not retried, avoiding duplicate mail;
  - a lock file plus persistent state suppresses the same incident for 24 hours, other alerts for 15 minutes after a successful send, and repeated attempts for 5 minutes after a failure.
- If Gmail delivery fails, the alert unit logs only a coarse category/status and exits non-zero. It is a separate systemd unit, so it cannot hide or replace the backup unit's failed result.

## Credential locations and permissions

### Fedora workstation (authorization only)

Create the downloaded Desktop-client JSON and the resulting sender credential below the user's config directory:

```text
~/.config/project-aa/                         directory mode 0700
~/.config/project-aa/gmail-alert-oauth-client.json   file mode 0600 (stays on Fedora)
~/.config/project-aa/backup-alert-gmail.json         file mode 0600 (copied once to VM)
```

The first file is Google's downloaded client JSON for the new Desktop client. The helper writes the second file atomically with mode `0600`; it contains the client ID/secret and refresh token needed by the VM sender, but no browser authorization code and no access token.

### Azure VM (sender only)

```text
/etc/ars/backup-alert-gmail.json             root:ars mode 0640
/opt/ars/runtime/backup-alert-email-state.json   created by ars, mode 0600
/opt/ars/runtime/backup-alert-email-state.json.lock  transient sender lock
```

`/etc/ars` is outside the deployed application tree `/opt/ars/app`. The documented VM directory mode is `0750 root:ars`. The sender rejects credential files that are symlinks, non-regular files, world-accessible, group-writable/executable, oversized, or otherwise not `0600`, `0640`, `0400`, or `0440`.

Do not place the credential JSON in `/opt/ars/app`, a backup directory, the SQLite database, `ars.env`, shell history, Git, chat, or command-line arguments.

## One-time authorization on Fedora

Prerequisite: complete the VM repurpose/owner gates before installing or testing this on the VM. Do not deploy from this PR automatically.

1. In Google Cloud Console, create or select a project dedicated to this alert sender and enable the Gmail API for that project.
2. Configure the OAuth consent screen for that project. Add `darrelochimi@gmail.com` as a test user while it is in testing, or publish/verify it as Google requires for durable unattended use. **Testing-mode refresh tokens expire after 7 days**; a staging alert that must keep working unattended needs the published/verified state Google requires, otherwise re-authorization is a weekly operational task.
3. Create **OAuth client ID → Desktop app**. Do not use an existing rclone or mailbox client.
4. Download the client JSON through a private channel to the Fedora workstation, for example with your file manager or password manager. Never paste it into chat:

   ```sh
   install -d -m 700 ~/.config/project-aa
   # Place the downloaded file at:
   # ~/.config/project-aa/gmail-alert-oauth-client.json
   chmod 600 ~/.config/project-aa/gmail-alert-oauth-client.json
   ```

5. From a Project-AA checkout on Fedora, run the browser helper:

   ```sh
   npm ci --ignore-scripts
   npm run backup:alert-auth
   ```

   The helper uses PKCE, opens the browser with `xdg-open`, listens only on an ephemeral `127.0.0.1` port, and waits for Google's loopback callback. Sign in as `darrelochimi@gmail.com`, confirm that the consent screen asks only to send email on your behalf, and approve.

6. If the browser cannot reach the loopback callback, run the manual fallback:

   ```sh
   GMAIL_ALERT_AUTH_MANUAL=1 npm run backup:alert-auth
   ```

   Paste the full callback URL at the terminal prompt. Do not paste it into chat, Git, or a command argument, and do not reuse it after the exchange.

On success the helper prints only the local credential path and scope. It does not print values.

## Copy the credential to the VM

Transfer the generated file by the owner's approved private SSH method. The following uses paths only—no secret is typed on a command line:

```sh
scp ~/.config/project-aa/backup-alert-gmail.json <ssh-user>@<vm-host>:/tmp/backup-alert-gmail.json
ssh <ssh-user>@<vm-host> \
  'sudo install -o root -g ars -m 0640 /tmp/backup-alert-gmail.json /etc/ars/backup-alert-gmail.json && sudo rm -f /tmp/backup-alert-gmail.json'
```

Then verify metadata without printing the file:

```sh
sudo stat -c '%U:%G %a %n' /etc/ars /etc/ars/backup-alert-gmail.json
sudo install -d -o ars -g ars -m 0750 /opt/ars/runtime
```

Remove the Fedora copy after the VM copy is verified if the workstation copy is not being kept as the recovery master. Keeping both is acceptable only if both remain `0700`/`0600` owner-only storage; deleting the VM file does not revoke Google's grant.

## Install the systemd units (owner-run)

The repository templates are:

- `infra/hosting-proof/oracle/ars-backup.service` — now includes `OnFailure=ars-backup-failure-email.service`.
- `infra/hosting-proof/oracle/ars-backup-failure-email.service` — standalone fixed-sender unit.

If using `install-host.sh` on the prepared VM, it installs/verifies both units. Otherwise install them explicitly, reload systemd, and verify:

```sh
sudo install -m 0644 infra/hosting-proof/oracle/ars-backup.service /etc/systemd/system/ars-backup.service
sudo install -m 0644 infra/hosting-proof/oracle/ars-backup-failure-email.service /etc/systemd/system/ars-backup-failure-email.service
sudo systemctl daemon-reload
sudo systemd-analyze verify ars-backup.service ars-backup-failure-email.service
```

Do not start the alert service as a connection test until the owner is ready to receive the real test email. A dry run validates the credential and suppression state without sending:

```sh
sudo -u ars sh -c 'cd /opt/ars/app && BACKUP_ALERT_GMAIL_DRY_RUN=1 /opt/ars/node/bin/node dist/src/cli/backupFailureEmail.js'
```

After explicit owner approval, one real test sends exactly one email and starts the suppression window:

```sh
sudo systemctl start ars-backup-failure-email.service
sudo journalctl -u ars-backup-failure-email.service -n 50 --no-pager
```

## Revocation and rotation

To revoke access completely:

1. In the Google Account for `darrelochimi@gmail.com`, open **Security → Your connections to third-party apps and services** and remove the backup-alert grant.
2. On the VM, remove `/etc/ars/backup-alert-gmail.json` and the sender state/lock files.
3. On Fedora, remove `~/.config/project-aa/backup-alert-gmail.json`.
4. If the client secret may have been exposed, delete or disable that Desktop OAuth client in Google Cloud Console, create a new Desktop client, and repeat the Fedora authorization flow. Deleting local files alone does not revoke Google's grant; deleting the Google grant alone does not remove local secret copies—do both.

To rotate after a suspected exposure, revoke first, then remove local copies, then create the replacement client/grant. Never reuse an authorization code or a token copied through chat/Git.

## Troubleshooting (safe categories)

The journal deliberately contains categories and HTTP statuses only, never raw provider messages:

- `not_configured` — credential file missing at `/etc/ars/backup-alert-gmail.json`.
- `insecure_credentials` — file mode/type is unsafe; fix ownership/mode above.
- `invalid_credentials` / `unexpected_scope` / `account_mismatch` — regenerate with the Fedora helper using the new Desktop client.
- `auth_rejected` — Google rejected the refresh grant; re-authorize or publish/verify the consent app if testing-mode expiry applies.
- `rate_limited` / `transient_rejected` — bounded retries already ran; inspect Gmail status and the backup journal.
- `ambiguous_outcome` — Gmail may have accepted the message; check Sent mail before manually resending.
- `duplicate_suppressed`, `cooldown_suppressed`, `failure_cooldown_suppressed`, `in_progress_suppressed` — anti-storm suppression is working.
- `state_unavailable` — the `ars` account cannot write the runtime state/lock path.

## Verification boundary

Automated tests use a stub transport and a stub OAuth client. They prove scope enforcement, fixed sender/recipient, redaction, retry bounds, suppression, credential-file permissions, PKCE/loopback parsing, and systemd template wiring. They do not prove a live Google grant or mailbox delivery. The first real send is an owner-run staging test after deployment approval.
