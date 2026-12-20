# Oracle Always Free: owner-run ARS preparation

**Status:** templates and a local synthetic proof only. No Oracle account, VM, bucket, DNS, firewall change, service start, public endpoint or paid resource was created. The installer and target proof have not run on Ubuntu/ARM64 or OCI. The application source pin is `5321c7d49800adaa39614d87086f89561a7c6c7c`; the known vector-PDF raster failure remains and is a go-live blocker.

## 1. Provision only Always Free resources

1. Use an owner-controlled Oracle account. Oracle's current Always Free A1 allowance is **2 OCPUs / 12 GB total**, not 4/24. It is available in the tenancy's permanent home region, subject to capacity; Chuncheon is excluded for A1. Oracle's published entitlement is 1,500 OCPU-hours and 9,000 GB-hours/month. Do not provision extra A1 capacity, even during a trial; Oracle says excess A1 instances can be disabled/deleted when a trial ends. Do not upgrade if KES 0 is mandatory.
2. Choose an Always Free-eligible `VM.Standard.A1.Flex` ARM64 instance: **2 OCPUs, 12 GB RAM**, one instance, **Ubuntu 24.04**, and a **50 GB** boot volume. The 50 GB default is conservative; 200 GB of boot/block storage and five volume backups are shared across the tenancy. Check the console's *Governance & Administration → Tenancy Management → Limits, Quotas and Usage* and current capacity. Johannesburg `af-johannesburg-1` is documented, but it has one availability domain; availability and region choice are the owner's decision.
3. Use a VCN public subnet with a public IPv4 if using direct Caddy; a private subnet is possible with an outbound-only named Cloudflare Tunnel and an approved way to administer the host. Do not assign an unnecessary load balancer or paid shape. The installer does not create networking or assign public IPs.
4. Configure a stateful security list/NSG: TCP 22 only from the operator's IP; TCP 80/443 only if the owner approves direct TLS; **never public TCP 8080**. Check OCI security rules and Ubuntu host firewall/iptables separately; the script changes neither. Outbound HTTPS is needed for package downloads, Gmail API, optional providers and backups. Oracle blocks outbound TCP/25 by default; this application uses Gmail's HTTPS API, not direct SMTP.
5. Set up SSH using an owner-controlled public key. Never put private keys or cloud credentials in the repository or chat. The OS user for administration is typically `ubuntu`; the application uses a separate unprivileged `ars` account.
6. An owner-controlled stable hostname is required for public trusted TLS and stable OAuth callbacks. Caddy can manage certificates if DNS points to the VM, 80/443 are reachable and its data persists. If the owner already controls a domain, no new domain cost is assumed; otherwise registration/renewal may exceed KES 0. A named Cloudflare Tunnel is an optional outbound-only alternative but needs an account and a domain; a quick tunnel is temporary and not production-ready.

## 2. Checkout and prepare (owner-run only)

The checkout must already exist; the installer does not clone or provision. The following commands are examples to be run by the owner on the target, after reviewing them. They download from GitHub and Node's distribution site, install apt prerequisites and write to `/opt/ars` and `/etc` as root:

```sh
sudo install -d -m 0755 -o root -g root /opt/ars
id ars >/dev/null 2>&1 || sudo useradd --system --user-group --home-dir /opt/ars --no-create-home --shell /usr/sbin/nologin ars
sudo install -d -m 0755 -o ars -g ars /opt/ars/app
sudo -u ars git clone https://github.com/Darrelongithub/Project-AA.git /opt/ars/app
sudo -u ars git -C /opt/ars/app fetch origin arena/f684ce51-project-aa
sudo -u ars git -C /opt/ars/app checkout arena/f684ce51-project-aa
sudo bash /opt/ars/app/infra/hosting-proof/oracle/install-host.sh /opt/ars/app
sudo -u ars bash /opt/ars/app/infra/hosting-proof/oracle/check-host.sh /opt/ars/app
```

If the branch has not been pushed, provide the exact reviewed checkout to the host via an owner-approved mechanism; do not fetch an unrelated branch. The installer accepts a checkout that contains the pin and whose application paths exactly match it, including no untracked application source. It refuses a different application source or a checkout `.env` rather than silently labelling it as this proof; use `/etc/ars/ars.env`. It requires Ubuntu 24.04, systemd, x64/ARM64 and a checkout owned by `ars`.

What the installer does:

- Installs `ca-certificates curl xz-utils git build-essential python3 pkg-config libcairo2-dev libpango1.0-dev libjpeg-dev libgif-dev librsvg2-dev fonts-dejavu-core rclone` via apt. Enable Ubuntu's `universe` repository if rclone is unavailable. rclone's native OCI backend was added in 1.60; check the installed version if the backend is missing.
- Downloads Node **22.24.0** from `nodejs.org` and verifies SHA256 before extraction: x64 `d97f6cf3dcda8aac8401ffc168b0e6b6debb387a10816752e40e4bc88de33fa2`; ARM64 `2c80687029b236cb3db838be270e061391b6cee0bf32ac9aa303a3f15c405152`. It checks bundled npm **10.9.9**.
- Creates `/opt/ars/{data,backups,logs,runtime}`, `/opt/ars/data/archive` (0700/0750 as appropriate), links checkout `logs` to `/opt/ars/logs`, and runs `npm ci` and `npm run build` as `ars` with the pinned Node headers and a private npm cache. It leaves dev dependencies installed so operator commands are available. It checks native module imports, not application raster correctness.
- Installs systemd units/timers and secret-free config templates (`/etc/ars/ars.env` and `/etc/ars/rclone.conf`, root:ars 0640); it does not overwrite existing files. It reloads systemd and verifies units, but does **not** start/enable anything or modify the firewall.
- The target check prints OS/user/runtime/rclone/resources and runs the synthetic harness. The current application pin is expected to return exit 2 because of the vector raster; do not report it as a fully passing target proof.

## 3. Configure safely

`/etc/ars/ars.env` starts with `MODE=mock`, `RESTORE_DRILL=1`, `COOKIE_SECURE=0`, `TRUST_PROXY=0`, `BILLING_ENFORCEMENT=off`, blank integrations and blank remote backup target. It is a safe preparation template, **not** a public/live configuration. Never commit real values. Generate independent keys in a protected owner environment, not in chat or shell history:

```sh
openssl rand -base64 32   # generate separately for each key; store in owner secret custody
```

- `SECRETS_ENCRYPTION_KEY`: required in live mode; protects stored mailbox credentials.
- `BACKUP_ENCRYPTION_KEY`: protects database backups; keep outside the backup destination.
- `ARCHIVE_ENCRYPTION_KEY`: protects retention archives; separate key.
- `BILLING_ENCRYPTION_KEY`: separate; required when billing is enforced, together with provider configuration.
- Keep `NODE_ENV=production` for a real installation. The backup CLI then exits 1 unless it confirms off-host copy and retention. Use the harness (which sets `NODE_ENV=test`) for a local-only synthetic backup.
- For owner-approved go-live only: set `MODE=live`, remove `RESTORE_DRILL=1`, set `PUBLIC_APP_URL=https://your-controlled-hostname`, `COOKIE_SECURE=1` and `TRUST_PROXY=1` only when behind exactly one controlled HTTPS proxy. Keep billing off until separately approved/configured. Configure mailbox OAuth/AI only through owner-approved channels and least privilege; no real provider was tested here.
- The service binds the `HOST` env value on port 8080 (default `0.0.0.0` when unset). The deployment template sets `HOST=127.0.0.1` so the app is reachable only through the on-host reverse proxy; block public 8080 at OCI and host layers regardless. The optional `Caddyfile.example` assumes direct TLS and proxies to `127.0.0.1:8080`. Caddy automatic HTTPS requires public DNS, reachable 80/443 and persistent writable data. If adding a CDN/edge, review trusted proxy headers and topology; do not expose the backend directly with proxy trust enabled.

## 4. Backups and restore drill

1. Create a **private**, dedicated OCI Object Storage bucket, e.g. `ars-backups`, in the home region. Keep `Standard` tier for the backup path. The Always Free-only limit is 20 GB combined and 50,000 API requests/month; Oracle warns that exceeding 20 GB when a trial ends deletes all objects. Monitor usage and retention.
2. Create a dynamic group restricted to this VM and grant least-privilege access to that bucket. The native rclone config uses instance-principal auth and stores no API key. Scope policies to the bucket, e.g. `read buckets` and `manage objects` in the relevant compartment conditioned on `target.bucket.name='ars-backups'`; `manage objects` is required for create/delete/retention. Do not grant tenancy-wide or bucket-management access. Configure namespace, compartment OCID and region in `/etc/ars/rclone.conf`.
3. Set `BACKUP_REMOTE_TARGET=oci:ars-backups/ars` (a dedicated non-root prefix). The CLI uses `rclone copyto` for both `.enc` and `.manifest.json`, then `rclone delete --min-age 30d` under that prefix. Keep it backup-only. The local/remote retention default is 30 days; configure it to meet the owner's recovery window. Do not put unrelated objects under that prefix.
4. Verify remote access from the `ars` account without exposing secrets:

```sh
sudo -u ars rclone --config /etc/ars/rclone.conf lsf oci:ars-backups/ars
sudo systemctl start ars-backup.service
sudo journalctl -u ars-backup.service -n 50 --no-pager
sudo cat /opt/ars/backups/last-success.json
```

The backup marker must show `encrypted: true`, `offsite_copied: true` and `retention_ok: true`; the command must exit 0. Confirm both ciphertext and manifest are actually present remotely. The local synthetic proof did **not** test rclone, IAM or OCI Object Storage.

5. Owner-only Gmail failure alert (optional, after the Azure/owner deployment gates): `ars-backup.service` triggers `ars-backup-failure-email.service` through systemd `OnFailure=`, including failures before Node starts. Authorize a separate Desktop OAuth client with only `gmail.send` from Fedora, copy its credential file to `/etc/ars/backup-alert-gmail.json` as `root:ars 0640`, and follow `docs/backup-failure-gmail-alerts.md`. The installer writes no credential and sends no email.

6. Restore only to an isolated database path (never over a live target). The CLI authenticates the ciphertext/manifest, checks SQLite integrity and refuses an active database. Preserve any existing target; `--force-active-database` is for an intentional, reviewed recovery after writers are stopped, not to skip safety checks. Example after the owner has stored the matching keys in `/etc/ars/ars.env`:

```sh
# Optional: download a specific remote generation and its manifest first.
# Replace REPLACE_WITH_REAL_BACKUP.sqlite.enc with the actual filename.
sudo -u ars rclone --config /etc/ars/rclone.conf copyto \
  oci:ars-backups/ars/REPLACE_WITH_REAL_BACKUP.sqlite.enc \
  /opt/ars/backups/REPLACE_WITH_REAL_BACKUP.sqlite.enc
sudo -u ars rclone --config /etc/ars/rclone.conf copyto \
  oci:ars-backups/ars/REPLACE_WITH_REAL_BACKUP.sqlite.enc.manifest.json \
  /opt/ars/backups/REPLACE_WITH_REAL_BACKUP.sqlite.enc.manifest.json
# The environment file is shell-safe when values follow the supplied template.
sudo -u ars bash -c '
  set -a; . /etc/ars/ars.env; set +a
  export DB_PATH=/opt/ars/data/restore-drill.sqlite MODE=mock RESTORE_DRILL=1
  cd /opt/ars/app
  /opt/ars/node/bin/node dist/src/cli/restore.js /opt/ars/backups/REPLACE_WITH_REAL_BACKUP.sqlite.enc
'
```

For a restored copy, keep `MODE=mock`, `RESTORE_DRILL=1`, blank AI/provider credentials, and network isolation. `RESTORE_DRILL` guards mailbox polling/sending, followups and billing, but not the AI adapter. Do not expose a restored copy to customers. Verify application data and attachment bytes, run a private `/healthz` check, then stop and remove the disposable copy. The repository's `docs/deploy-recipe.md` describes the operator drill and key custody in more detail.

## 5. Start only after owner approval

```sh
# Preparation/inspection only; do not start before reviewing config and backup:
sudo systemctl daemon-reload
sudo systemctl enable --now ars.service
sudo systemctl enable --now ars-backup.timer
# Optional: enable only after owner approval and archive key configuration:
# sudo systemctl enable --now ars-retain.timer
sudo systemctl status ars.service --no-pager
sudo journalctl -u ars.service -n 75 --no-pager
curl -fsS http://127.0.0.1:8080/healthz
```

Timers: backup 02:15 UTC (05:15 Nairobi), retention archive 03:15 UTC (06:15 Nairobi), each with up to 15 minutes randomized delay and `Persistent=true`. The service drains SIGTERM (15-second internal force timeout; unit stop timeout 20 seconds). Use `npm run readiness` through a private operator channel; `/healthz` only runs `SELECT 1` and does not verify integrations, backups or capacity. Monitor missing/failed backups and mailbox state; the free tier has no SLA. Never run a second ARS process against the same SQLite file.

## 6. What remains unproven

- ARM64 native builds and runtime, Ubuntu 24.04 apt/package versions, OCI capacity and region choice, real public DNS/TLS/proxy/firewall, Caddy configuration execution, OCI IAM/rclone/off-host restore and production load.
- The application's vector full-page raster fails locally even after canvas loads. The separate reference proves a candidate fix, not application success. Do not mark go-live complete until this is fixed and rerun on target.
- Live Gmail/OAuth, AI providers, Paystack, and any real customer data are out of scope and were not tested. Oracle may reclaim idle A1 VMs after seven days below its published thresholds; monitor and maintain off-host backups.

Public references: Oracle Always Free https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm ; Oracle Free Tier https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier.htm ; instance creation https://docs.oracle.com/en-us/iaas/Content/Compute/Tasks/launchinginstance.htm ; native rclone OCI backend https://rclone.org/oracleobjectstorage/ ; Caddy HTTPS https://caddyserver.com/docs/automatic-https .
