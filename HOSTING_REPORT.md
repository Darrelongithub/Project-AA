# ARS: KES 0 hosting investigation

**Date:** 2026-12-15 (UTC)

**Repository:** `Darrelongithub/Project-AA`

**Branch:** `arena/f684ce51-project-aa`

**Application source pin:** `5321c7d49800adaa39614d87086f89561a7c6c7c` (same as `origin/main` when checked). Application source is unchanged.

## Decision

- **Go for an owner-run, controlled Oracle Cloud Always Free proof:** one Ubuntu 24.04 ARM64 `VM.Standard.A1.Flex` instance, **2 OCPUs / 12 GB RAM total**, with a **50 GB** boot volume. Base compute/storage can be **KES 0** if the owner is eligible, capacity is available, and only Always Free resources are provisioned. No trial credit or paid upgrade is required for Always Free eligibility; do not rely on the promotional trial as permanent hosting.
- **No-go for customer go-live on the current application pin:** the full-page PDF raster fallback renders vector-only PDFs blank, even though native libraries load and the same fixture succeeds through a separate PDF.js-compatible reference renderer. The application source was not changed in this investigation. ARM64/Ubuntu/cloud, public TLS, off-host backup and live integrations also remain unproven.
- **No-go for Cloudflare Workers Free as a drop-in ARS host:** it is a useful edge/backup option, not a replacement for the current long-lived Express/SQLite/native Node process. Cloudflare Containers are paid; a Workers/D1/R2 rewrite would be a separate project, not a KES 0 deployment of this checkout.
- **No cloud account, VM, bucket, domain, public listener, mail, AI, billing, or paid resource was created.** The proof uses synthetic data and a temporary SQLite database; it does not expose a public service. This is a targeted Oracle/Cloudflare feasibility comparison, not an exhaustive provider market survey; a short trial or an ephemeral free tier is not counted as permanent KES 0 hosting.

## KES 0: what is and is not covered

| Item | Current documented position | What it means for ARS |
| --- | --- | --- |
| Oracle A1 compute | 1,500 OCPU-hours and 9,000 GB-hours per month; for Always Free, **2 OCPUs and 12 GB total**; home region only, subject to capacity | Use one 2/12 VM. The older 4/24 allowance is not used here. A 31-day month at 2/12 is 1,488 OCPU-hours and 8,928 GB-hours, within those allowances. Do not provision extra A1 capacity. |
| Oracle boot/block storage | 200 GB combined; five volume backups; default boot volume 50 GB | 50 GB is a conservative starting point and counts against the 200 GB. The documentation also says 47 GB minimum in one section; 50 GB is the documented default and is used in this plan. |
| Oracle Object Storage | Always Free-only: 20 GB combined across Standard/Infrequent Access/Archive and 50,000 API requests/month; trial/paid listings differ | Use a private dedicated Standard bucket and prefix for encrypted backups; enforce 30-day retention and monitor size. Oracle warns that if trial objects exceed 20 GB at trial end, **all** objects are deleted. |
| Oracle network | 10 TB outbound/month; 2 VCNs for free-only tenancies; outbound TCP/25 blocked by default | Use Gmail's HTTPS API if authorized; do not rely on direct SMTP. Only open SSH and, if using direct TLS, 80/443. No load balancer is required. |
| Oracle account and support | One free account per person; eligible card/phone may be required; temporary verification holds; no SLA and community-only support for Always Free-only users | This is not a contractual production SLA. Oracle can reclaim an idle VM: 7 days with 95th-percentile CPU below 20%, network below 20%, and, for A1, memory below 20%. Accounts idle 30+ days may be suspended/terminated. |
| Domain/TLS | Caddy/Let's Encrypt can provide certificates; a stable public hostname is needed for public trusted TLS | If the owner already controls a domain/subdomain, no new registration cost is assumed. If not, a paid domain may break a strict KES 0 total. Do not treat a random `trycloudflare.com` URL as a production hostname. |
| Mail/AI/billing | No real provider was used | Gmail, Gemini/Groq and Paystack are separate services and policies. Hosting being KES 0 does not guarantee that provider usage, a mailbox subscription, taxes, domains, or other external services cost KES 0. |

Oracle is the recommended fit because this checkout needs a real filesystem, Node native modules, SQLite WAL, a persistent process and timers. The plan is one writer, not two A1 instances sharing SQLite. An A1 allocation is not guaranteed: Oracle documents `out of host capacity`; retry another availability domain when available or wait. The owner must choose a permanent home region; Johannesburg `af-johannesburg-1` is a documented South Africa region with one availability domain, but no Nairobi region or capacity is assumed. Confirm current eligibility and region in the owner's console; do not upgrade merely to avoid a wait when KES 0 is mandatory.

### Cloudflare comparison

| Option | Fit for this checkout |
| --- | --- |
| Workers Free | 100,000 requests/day, 10 ms CPU per invocation, 128 MB isolate memory. The virtual filesystem is in-memory and `/tmp` is request-scoped; it cannot persist this SQLite/WAL/attachment design. Native `better-sqlite3`, `canvas` and local OCR are not a drop-in. |
| D1 | Free limit is 500 MB/database and 5 GB/account; 2 MB maximum row/string/BLOB. ARS stores attachment bytes in SQLite and uses synchronous transactions and SQLite-specific APIs. D1 would require an async repository migration, attachment/object storage design and backup redesign; it is not a direct SQLite replacement. |
| R2 | Standard free allowance is 10 GB-month, 1M Class A and 10M Class B operations/month and free egress. It can be an optional off-host backup target with an owner-created account/credentials, but it is not a filesystem for a running SQLite process. Not configured or tested here. |
| Cloudflare Containers | Paid Workers plan; Cloudflare lists a $5 USD/month minimum and separate container/egress charges. Containers are `linux/amd64` and disk is ephemeral by default; not a KES 0, persistent, drop-in alternative. |
| Cloudflare Tunnel | Named tunnels are free for ordinary use; an account and a controlled domain on Cloudflare are required for stable published hostnames. It can front an Oracle VM without opening 80/443; quick tunnels are temporary and unsuitable for OAuth callbacks or production. Not installed/tested here. |

## Local proof (not ARM/cloud proof)

- Host: Debian 12 x86_64, 2 CPUs, about 3.94 GiB RAM, no swap; 17.29 GiB available to the final harness. Node **22.24.0**, npm **10.9.9**. The package engine is `>=22.13.0`.
- `npm run typecheck` and `npm run build`: passed. Full Vitest: **134 files, 1,153 passed, 2 skipped**. Skips are the two browser tests because the default Playwright Chromium executable was absent. Shell syntax and offline systemd unit verification passed (fake root; no target execution). No application source was changed.
- Synthetic harness: **22/23 pass; 1 fail** (exit 2). The failing check is the application full-page PDF raster; the separate reference renderer passes. See the [sanitized JSON evidence](infra/hosting-proof/evidence/local-2026-12-15.json) for exact output.

| Harness group | Result | What was exercised |
| --- | --- | --- |
| Native | 6/6 | SQLite 3.49.2; Sharp 0.35.5/libvips 8.18.7; `@napi-rs/canvas`; tracked English Tesseract model (2,952,873 bytes); PDF.js ESM bridge; `canvas` 3.2.3/Cairo 1.18.2/Pango 1.54.0. Local canvas JPEG/GIF/rsvg codec versions were `null`; Sharp and the embedded JPEG path still worked. The target installer requests those optional codec headers. |
| Extraction | 7/8 | Native PDF text; PNG and JPEG local OCR; scanned PDF embedded PNG and JPEG OCR; vector fixture validation; and the separate `@napi-rs/canvas` reference. Only the application's vector full-page raster failed. |
| Server | 6/6 | Compiled HTTP boot; `/healthz` and `/login` 200; anonymous attachment 302 to `/login`, owner 200 with exact bytes and `private, no-store`, other tenant 404; encrypted local backup 929,792 bytes (0700 dir/0600 file); active restore refused (exit 1); isolated restore `integrity_check=ok`, schema 4, WAL and exact attachment; SIGTERM drain exit 0; restart preserved session and attachment. |
| Workers | 2/2 | Standalone AI worker with and without `--once` exits 0 and stays idle when providers are disabled; it is **not** a separate persistent worker in that configuration. The main server owns its schedulers and starts a deferred AI timer only when enabled and a trusted provider is configured. |
| Resources | 1/1 | Synthetic 128 MiB SHA-256 (114 ms), 16 MiB fsync (18 ms)/read (10 ms), 378 MiB max RSS for the harness; observations, not capacity or SLA. No load, throughput, latency, concurrency, ARM or cloud benchmark was performed. |

### Confirmed application blocker: vector-only PDF raster

The generated fixture is a 49,772-byte, one-page PDF with **no text layer and no embedded image**; its visible letters are vector outlines. PDF.js 6 emitted 817 operator commands including 136 `constructPath` operations. The application renderer in `src/extraction/rasterize.ts` uses `canvas` 3.2.3 (`node-canvas`). That package's native `fill(path)`/`stroke(path)` ignores a supplied `Path2D` object; PDF.js auto-polyfills global `Path2D` from `@napi-rs/canvas`. The application raster was all white and Tesseract returned an empty string; the end-to-end extraction returned `method=none` (manual review) without a vision provider. The separate reference used a matching `@napi-rs/canvas` canvas/context and the same PDF.js options at scale 2.2: it produced a 1,309 × 1,852 PNG (85,543 bytes) and OCR recognized `SYNTHETIC` and `HOST-12345`. This proves fixture validity and a candidate fix, **not** that the application path was fixed.

Suggested follow-up (not implemented): make `@napi-rs/canvas` a direct dependency (currently optional through PDF.js), use its canvas/context and native `DOMMatrix` consistently in `src/extraction/rasterize.ts` (the handwritten global DOMMatrix is incomplete), add a vector-PDF regression test, rerun the harness and full suite, and then rerun on ARM64. Keep the hardened PDF options. Do not treat passing native import checks as proof that rendering works.

### Local installation limitation

The first `npm ci` hit a sandbox certificate/header issue and `canvas` had no prebuilt binary/headers. SQLite was rebuilt with the pinned Node headers; `canvas` was then compiled from source with Cairo/Pango/Pixman and other libraries under the ignored `.arena/hosting-native/` directory. GitHub asset download failed in the sandbox; Debian apt HTTP was also unavailable. The owner-run Ubuntu installer instead installs the standard native build headers via apt and verifies Node's x64/ARM64 SHA256; **it has not been run**. The sandbox's source-build environment is not a target installation or a committed dependency. See `infra/hosting-proof/README.md` for the exact local commands and limitations.

## Target design and operations

- Use a single VM; do not run multiple ARS instances against the same SQLite file. `src/cli/serve.ts` binds `0.0.0.0:8080`; restrict ingress so port 8080 is never public. Use an owner-controlled reverse proxy and `TRUST_PROXY=1` only behind exactly one controlled proxy. Use `COOKIE_SECURE=1` and a clean `PUBLIC_APP_URL=https://…` origin when public.
- For direct Caddy TLS, public DNS must point to the VM and 80/443 must be reachable; Caddy data must persist. Restrict SSH 22 to the operator's IP. The example Caddyfile is optional and was not run. Alternatively, use a named Cloudflare Tunnel with a domain and keep 80/443 closed at origin; review forwarding topology before enabling proxy trust.
- The `ars` systemd service is unprivileged, uses persistent `/opt/ars/data`, `/opt/ars/backups`, `/opt/ars/logs` and `/opt/ars/runtime`, and restarts on failure. Backup timer: 02:15 UTC (05:15 Nairobi); retention archive timer: 03:15 UTC (06:15 Nairobi), opt-in. The installer does **not** enable/start services or alter the firewall.
- Backups are AES-256-GCM snapshots via SQLite's online backup API. Production requires a confirmed off-host rclone copy of both ciphertext and manifest and successful local/remote retention; otherwise the backup command exits 1. Local backup and isolated restore were proven, **off-host copy was not**. Use OCI Object Storage instance-principal auth with least privilege and a dedicated backup-only prefix; keep encryption keys outside the backup destination. Do not use the backup bucket as a live SQLite filesystem.
- `RESTORE_DRILL=1` is for isolated restored copies only; it disables mailbox polling/sending, followups and billing but does **not** globally disable the AI adapter. Keep AI config/credentials blank and the restored copy network-isolated. Do not expose a drill copy to customers. Remove `RESTORE_DRILL=1` only for an owner-approved live deployment.
- `/healthz` checks only a SQLite `SELECT 1`; it does not prove integrations or capacity. Use the private `npm run readiness` command, monitor failed/missing backups and mailbox connection state, and perform a monthly restore drill. The 60-second mailbox polling and 2/5-minute followup/escalation sweeps are in-process; do not start a second app process against the same DB.
- The checkout is single-node, with data in SQLite and attachments stored as BLOBs. High availability, multi-writer scaling, an SLA, or data residency requirements need a separate design and owner review. The 2/12 VM is a starting point, not a measured capacity guarantee.

## Owner-run commands and go/no-go gates

See the [Oracle target guide](infra/hosting-proof/oracle/README.md) for full provisioning and operational commands, and the [harness guide](infra/hosting-proof/README.md) for replay details. The short local replay is:

```sh
npm ci --no-audit --no-fund
bash infra/hosting-proof/local-proof.sh       # typecheck + build + all synthetic checks; currently exits 2
bash infra/hosting-proof/local-proof.sh --skip-build server
bash infra/hosting-proof/local-proof.sh --skip-build workers
bash infra/hosting-proof/local-proof.sh --skip-build extraction
```

Before go-live, the owner should: (1) resolve and regression-test the vector raster; (2) run the target check on a real Ubuntu ARM64 VM and record results; (3) verify public DNS/TLS/proxy, secure cookies and no public 8080; (4) configure separate keys and a verified off-host backup plus isolated restore; (5) approve and test real mail/AI/billing separately, with draft-first/human review; (6) set monitoring, retention, incident/rollback ownership and data handling; (7) confirm no paid resources and current quotas. None of these owner steps were performed here.

## Public documentation checked (2026-12-15)

- Oracle Always Free resources and current A1 allocation: https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm
- Oracle Free Tier and trial/upgrade behavior: https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier.htm
- Oracle Free Tier FAQ (eligibility, card, inactivity and support): https://www.oracle.com/cloud/free/faq/
- Oracle regions and availability domains: https://docs.oracle.com/en-us/iaas/Content/General/Concepts/regions.htm
- Oracle instance creation and public IP rules: https://docs.oracle.com/en-us/iaas/Content/Compute/Tasks/launchinginstance.htm
- Oracle Object Storage S3 compatibility (not used by the instance-principal template): https://docs.oracle.com/en-us/iaas/Content/Object/Tasks/s3compatibleapi.htm
- Oracle Object Storage IAM permissions: https://docs.oracle.com/en-us/iaas/Content/Identity/Reference/objectstoragepolicyreference.htm
- rclone native OCI backend and instance principals: https://rclone.org/oracleobjectstorage/
- Cloudflare Workers pricing/limits: https://developers.cloudflare.com/workers/platform/pricing/ ; https://developers.cloudflare.com/workers/platform/limits/
- Cloudflare Workers virtual filesystem: https://developers.cloudflare.com/workers/runtime-apis/nodejs/fs/
- Cloudflare D1 limits: https://developers.cloudflare.com/d1/platform/limits/
- Cloudflare R2 pricing: https://developers.cloudflare.com/r2/pricing/
- Cloudflare Containers pricing and lifecycle: https://developers.cloudflare.com/containers/platform/pricing/ ; https://developers.cloudflare.com/containers/concepts/architecture/
- Cloudflare Tunnel setup and quick-tunnel limitations: https://developers.cloudflare.com/tunnel/setup/ ; https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/
- Caddy automatic HTTPS: https://caddyserver.com/docs/automatic-https
- Node 22.24.0 security release and checksums: https://nodejs.org/en/blog/release/v22.24.0 ; https://nodejs.org/download/release/v22.24.0/SHASUMS256.txt
