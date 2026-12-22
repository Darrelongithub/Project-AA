# Deployment artifact — corrected instructions (2026-12-21, revision 2)

**This revision supersedes the first version.** Corrections applied per owner
direction: (1) **no on-VM native rebuild fallback** — if the target-native smoke
fails, the artifact is rejected for that host, full stop; (2) **no ordinary
file copy of a live SQLite database** — isolated copies are made only via the
SQLite online backup API / encrypted-backup restore path, in separate writable
paths; (3) **no live providers, payments, Gmail sends, or production database
access** during acceptance; (4) **no deployment until target-native smoke AND
isolated migration/app acceptance both pass.**

The sandbox tarball and its checksum are **unchanged** by this revision. Where
the `MANIFEST.json` inside the tarball conflicts with this document, this
document wins (see §9 errata).

## 1. Files and links

| Item | Location |
|---|---|
| Sandbox artifact (103 MB) | `artifact/project-aa-b497e0c-ubuntu24.04-node22.24.0.tar.gz` in this workspace |
| Its checksum file | `artifact/project-aa-b497e0c-ubuntu24.04-node22.24.0.tar.gz.sha256` |
| Manifest (extracted copy) | `artifact/MANIFEST.json` (identical to the copy inside the tarball) |
| These instructions | `docs/deployment-artifact.md` — https://github.com/Darrelongithub/Project-AA/blob/main/docs/deployment-artifact.md |
| Packaging workflow (file) | `.github/workflows/package-artifact.yml` — https://github.com/Darrelongithub/Project-AA/blob/main/.github/workflows/package-artifact.yml |
| **Run the packaging workflow (owner)** | **https://github.com/Darrelongithub/Project-AA/actions/workflows/package-artifact.yml** → “Run workflow” |
| Pinned source commit | https://github.com/Darrelongithub/Project-AA/commit/b497e0cf6f5794f6a67fae649c6d2db334230ab8 |
| PR #77 (source of the pin) | https://github.com/Darrelongithub/Project-AA/pull/77 |

## 2. Sandbox artifact identity (label: SANDBOX artifact — not the CI artifact)

| Field | Value |
|---|---|
| File | `project-aa-b497e0c-ubuntu24.04-node22.24.0.tar.gz` |
| SHA-256 | `0a2262f1edb238f4ebe0efac4fa5b6585eea45c45d87794b20cd830b7da1f019` |
| Source SHA (full) | `b497e0cf6f5794f6a67fae649c6d2db334230ab8` (PR #77 merge commit on `main`) |
| Size | 103 MB compressed / 7,872 entries |
| Start command | `node dist/src/cli/serve.js` |

> Note (2026-12-21): the untracked workspace copy of this tarball was lost in an
> Arena sandbox reset. The checksum above remains its identity; rebuild it with
> the §5 commands if needed, or supersede it with the §3 CI artifact.
>
> **Rejected artifact (2026-12-22):** the first owner-run CI artifact — produced
> by the pre-fix workflow — is **rejected for standalone offline OCR**: it omits
> `tessdata/eng.traineddata.gz`, which `src/extraction/ocr.ts` at the pin loads
> from `<process.cwd()>/tessdata` (downloading it at runtime if absent). Retain
> it only as superseded evidence; do not deploy it standalone. The fixed
> workflow (§3) ships verified language data and must be re-run for a new
> artifact/checksum.

Inside: `dist/` (compiled output incl. `src/extraction/pdfjs-esm.mjs`; fonts are
base64-inlined in `dist/src/web/fonts.js`), `package.json`, `package-lock.json`,
production `node_modules/`, `MANIFEST.json`. **Excluded by design** (scan-verified
against the final tarball): secrets / `.env` files, databases, and
`Project-AA-main-redesigned.zip`.

## 3. The originally requested Ubuntu 24.04 CI artifact (owner-triggered)

The packaging workflow builds the genuine article — disposable **GitHub-hosted
`ubuntu-24.04` x64, Node 22.24.0, plain `npm ci` from the lockfile** (install
scripts run, so every native module is downloaded/built for Ubuntu/glibc on the
runner), then typecheck → full tests → build → forbidden-file scans → native
smoke → manifest + tarball + checksum, uploaded as a run artifact. It also
fetches and verifies the English language data (`@tesseract.js-data/eng@1.0.0`,
`4.0.0_best_int/eng.traineddata.gz`, sha256 `45b4cb34…`, 2,952,873 bytes; MIT
package / Apache-2.0 upstream) into `tessdata/` at the artifact root, and runs a
hard-gate OCR smoke — a synthetic “INVOICE 12345” PNG through the packaged
`ocrImage` with external network blocked (`unshare -rn`, Node-preload fallback)
— failing the whole packaging job if the data is absent/mismatched or OCR
fails. Re-running produces the **new** CI artifact/checksum that supersedes the
rejected pre-fix one (§2 note).

The agent token was denied dispatch (HTTP 403 `workflow_dispatch`, re-confirmed
2026-12-21). This workflow is added to `main` by its own small PR (workflow +
these instructions only — no application code). **Owner: please trigger it** at
https://github.com/Darrelongithub/Project-AA/actions/workflows/package-artifact.yml
→ **Run workflow** (leave `source_sha` at its default — the pinned candidate
`b497e0cf6f5794f6a67fae649c6d2db334230ab8`; the job checks out exactly that
commit and fails unless `HEAD` matches, so the packaged application is the pin,
never latest `main`), or from a terminal signed in as yourself:

```bash
gh workflow run package-artifact.yml \
  -f source_sha=b497e0cf6f5794f6a67fae649c6d2db334230ab8
```

⚠️ **Do not substitute checksums.** The CI run produces a file with the *same
name* but a *different* SHA-256 (different binaries, build timestamps, and a
genuine Ubuntu manifest). Record the CI checksum separately as
`CI-UBUNTU24.04` evidence; the sandbox checksum in §2 remains the identity of
the sandbox artifact until you decide which one to deploy.

## 4. Test inventory reconciled against pinned `b497e0c`

At the pinned commit, `test/` contains **177 files**: **169 `*.test.ts`** plus
8 helpers (`agent1-helpers.ts`, `credit-fixtures.ts`, `credit-worker.ts`,
`harness.ts`, `helpers.ts`, `setup-env.ts`, `troubleshootReporter.ts`,
`troubleshooter.ts`). Vitest is configured (`vitest.config.ts`) with
`include: ["test/**/*.test.ts"]`, so the suite is exactly those 169 files.

The sandbox build ran, under Node v22.24.0 (`npm test` = `vitest run`):

```
Test Files  169 passed (169)
Tests       1544 passed | 4 skipped (1548)
```

(The raw log replay was re-verified during this revision.) Typecheck
(`tsc --noEmit`) and build (`tsc -p tsconfig.json` + `pdfjs-esm.mjs` copy) also
passed under 22.24.0. **Build evidence only — not runtime acceptance (§7–§8).**

## 5. Exact installation commands used for the sandbox artifact

Environment: Arena sandbox, Debian 12 x86_64 (glibc 2.36), no Docker. Node
22.24.0 was obtained as the official npm package (ABI 127):

```bash
mkdir -p /tmp/node224 && cd /tmp/node224
npm init -y >/dev/null 2>&1
npm install node@22.24.0 --no-audit --no-fund
export PATH=/tmp/node224/node_modules/node/bin:$PATH   # node v22.24.0
node --version                                          # v22.24.0
```

Clean source tree from the pin (note: the redesign ZIP *is* tracked at the pin
and was present in this tree; it was excluded at staging, §2):

```bash
git archive b497e0cf6f5794f6a67fae649c6d2db334230ab8 | tar -x -C /tmp/ars-build
cd /tmp/ars-build
```

Two failed attempts, for the record: (a) plain `npm ci --no-audit --no-fund` —
better-sqlite3’s prebuild download failed (host unreachable) and its node-gyp
fallback could not fetch Node headers; (b) same with
`npm_config_nodedir=/usr/local` — better-sqlite3 then proceeded but `canvas`
failed (`prebuild-install` download blocked → source build → `pkg-config: not
found`; system cairo/pango absent). The successful install used
`--ignore-scripts` plus **one manual native build**:

```bash
export npm_config_nodedir=/usr/local        # local Node headers (ABI 127, same as 22.24.0)
rm -rf node_modules
npm ci --ignore-scripts --no-audit --no-fund
cd node_modules/better-sqlite3
npx node-gyp rebuild --nodedir=/usr/local   # <-- the only manual native build
cd /tmp/ars-build
node -e "require('better-sqlite3')"         # verified loading
npm run typecheck && npm test && npm run build
```

Staging (production tree) repeated the pattern exactly:

```bash
mkdir -p /tmp/ars-artifact/project-aa
cp -r dist /tmp/ars-artifact/project-aa/dist
cp package.json package-lock.json /tmp/ars-artifact/project-aa/
cd /tmp/ars-artifact/project-aa
npm ci --omit=dev --ignore-scripts --no-audit --no-fund
cd node_modules/better-sqlite3 && npx node-gyp rebuild --nodedir=/usr/local
cd /tmp/ars-artifact/project-aa            # native smoke (§6 verdicts), scan, tar:
tar -czf project-aa-b497e0c-ubuntu24.04-node22.24.0.tar.gz -C /tmp/ars-artifact project-aa
sha256sum project-aa-b497e0c-ubuntu24.04-node22.24.0.tar.gz
```

The CI workflow (§3) differs in exactly one respect: plain `npm ci` /
`npm ci --omit=dev` **with** scripts, on a real Ubuntu 24.04 runner — no
`--ignore-scripts`, no manual node-gyp step. (Its tessdata step is:
`npm pack @tesseract.js-data/eng@1.0.0` → verify tarball sha512 integrity →
copy `package/4.0.0_best_int/eng.traineddata.gz` to `tessdata/` → sha256 +
size + `gzip -t` hard gates → offline OCR smoke.)

## 6. Compatibility verdicts (from the artifact as built)

| Dependency | Form in sandbox artifact | Requirement | Target implication |
|---|---|---|---|
| better-sqlite3 | compiled here, linux-x64, ABI 127 | ≤ GLIBC_2.34 (scanned) | loads on Ubuntu 24.04 (glibc 2.39); **verify by require — failure = reject, never rebuild on-VM** |
| sharp | upstream linux-x64 prebuild | ≤ GLIBC_2.17 | no compile needed |
| @napi-rs/canvas | upstream linux-x64-gnu prebuild | ≤ GLIBC_2.16 | no compile needed |
| tesseract.js + English data | WASM core 5.1.1 **plus shipped `tessdata/eng.traineddata.gz`** (`4.0.0_best_int`, 2,952,873 B, sha256 `45b4cb346724ac1774f1c36f42f182b887bcdb28ebe63e6fff90ac41f3fcff91`; decompressed 5,199,098 B sha256 `5dc5d8d6…d747` — byte-identical payload to the file tracked on `main` since PR #78) | source `@tesseract.js-data/eng@1.0.0` (npm, sha512-verified), licence MIT (package) / Apache-2.0 (upstream traineddata) | **mandatory, offline**: `ocr.ts` loads `<cwd>/tessdata` — run the server from the artifact root; absence triggers a runtime download (gates fail packaging without it) |
| canvas (node-canvas) | source only, **native binding absent** | — | **not imported by the server** (only `test/troubleshooter.ts`); leave unbuilt |

No Fedora/Windows native modules are in the artifact; everything is linux-x64.

## 7. Hard rules

- **No on-VM native rebuild fallback.** No `npm rebuild`, no node-gyp, no
  compiling anything on the target. Smoke failure ⇒ reject that artifact for
  that host; fix host prerequisites (Node version/glibc) or use the CI artifact.
- **No ordinary copy of a live SQLite database.** Never `cp` a `.sqlite` (or
  `-wal`/`-shm`) file as a copy mechanism. Isolated copies come only from the
  SQLite **online backup API** or the app’s **encrypted backup → restore** path.
- **Separate writable paths.** The isolated drill gets its own directory tree
  (app extraction, `DB_PATH`, `BACKUP_DIR`, logs/cwd) — verified distinct from
  production paths before anything starts.
- **No live providers, payments, Gmail sends, or production database access**
  during acceptance. The drill runs with `RESTORE_DRILL=1 MODE=mock` (recording
  sender only, polling/billing disabled by the app itself), loopback-only,
  paid Cloud Vision off (`CLOUD_VISION_PAID_ENABLED=false`).
- **No deployment until both gates pass:** target-native smoke (§8.2) **and**
  isolated migration/app acceptance (§8.3). Either failure stops the deploy;
  production stays untouched.

## 8. Target acceptance procedure (in order; stop at any failure)

### 8.1 Integrity + prerequisites

```bash
sha256sum -c project-aa-b497e0c-ubuntu24.04-node22.24.0.tar.gz.sha256
node --version        # must be v22.24.0 (Node 22.x / ABI 127 minimum)
ldd --version | head -1   # glibc >= 2.34 (Ubuntu 24.04 = 2.39)
```

### 8.2 Target-native smoke (gate 1)

Extract into a **new directory separate from the production install**, then
first confirm the shipped language data (absent ⇒ reject, §2 note):

```bash
test -s tessdata/eng.traineddata.gz
echo "45b4cb346724ac1774f1c36f42f182b887bcdb28ebe63e6fff90ac41f3fcff91  tessdata/eng.traineddata.gz" | sha256sum -c -
node -e "
(async () => {
  const D = require('better-sqlite3'); const db = new D(':memory:');
  db.exec('create table t(v)'); db.prepare('insert into t values(?)').run('ok'); db.close();
  const sharp = require('sharp');
  await sharp({create:{width:2,height:2,channels:3,background:'#fff'}}).png().toBuffer();
  require('@napi-rs/canvas'); require.resolve('tesseract.js'); require.resolve('pdfjs-dist/package.json');
  console.log('SMOKE OK', process.version);
})().catch(e => { console.error('SMOKE FAILED — artifact rejected for this host', e); process.exit(1); });
"
```

(`canvas` is intentionally not required — see §6.) **If this fails: STOP. Do
not rebuild anything on the VM.**

### 8.3 Isolated copy + migration/app acceptance (gate 2)

1. **Stop all writers** on the source (server + timers/services). Confirm none remain.
2. **Make the isolated copy via the online backup API only** — source opened
   read-only, app code never opens the production DB (opening it with new code
   *is* the migration). Using any existing better-sqlite3 install (e.g. the
   current deployment’s):

   ```bash
   node -e "
   const D = require('better-sqlite3');
   (async () => {
     const ro = new D(process.env.SRC_DB, { readonly: true });
     await ro.backup(process.env.DST_COPY); ro.close();
     const c = new D(process.env.DST_COPY, { readonly: true });
     console.log('integrity:', c.prepare('PRAGMA integrity_check').get().integrity_check);
     console.log('user_version:', c.prepare('PRAGMA user_version').get().user_version);
     c.close();
   })().catch(e => { console.error(e); process.exit(1); });
   "
   ```

   (This exact pattern was test-verified during this revision.) An equally
   valid route: pre-upgrade `npm run backup` (encrypted, online-backup-API
   based, run under the *current* code) → new code’s restore CLI with
   `DB_PATH` pointed at the isolated target →
   `node dist/src/cli/restore.js <backup>.sqlite.enc` (with
   `BACKUP_ENCRYPTION_KEY`, `RESTORE_TEMP_DIR` in the isolated tree). Record
   `user_version` + row counts from the copy read-only (BUGS.md C2 lists the
   tables) and confirm `integrity_check = ok`.
3. **Separate writable paths** — e.g. `/srv/drill/<stamp>/{app,data,backups,logs}`;
   verify `realpath` of the drill `DB_PATH` differs from production, and the
   drill app/backups/logs are not symlinks into production.
4. **Run the new code only against the isolated copy, offline-safe:**

   ```bash
   cd /srv/drill/<stamp>/app
   env -i PATH="$PATH" HOME="$HOME" \
     RESTORE_DRILL=1 MODE=mock HOST=127.0.0.1 PORT=<non-production-port> \
     DB_PATH=/srv/drill/<stamp>/data/drill.sqlite \
     BACKUP_DIR=/srv/drill/<stamp>/backups \
     CLOUD_VISION_PAID_ENABLED=false BILLING_ENFORCEMENT=off LOG_TO_FILE=0 \
     node dist/src/cli/serve.js
   ```

   `env -i` guarantees no Gmail/provider secrets leak in. Confirm the boot log
   shows the **RESTORE DRILL** banner (outbound mail recorded only, polling and
   billing disabled). Opening the copy *is* the migration.
5. **Verify the migrated copy** per BUGS.md C2 step 4 (schema changes,
   `user_version` = 2, markers, unchanged row counts, spot-check cases/deadlines);
   browse Overview/Queues/a case read-only. Send nothing; trigger nothing.
6. Stop the drill server.

**Gate:** §8.2 smoke pass **and** §8.3 clean ⇒ deployment may proceed to §8.4.
Any mismatch ⇒ STOP, retain both files, production untouched, report.

### 8.4 Production deployment (only after both gates pass)

Follow **BUGS.md → “Existing database migration (C2)”** in downtime, with the
copy method replaced by §8.3’s online-backup snapshot (the verified
pre-migration snapshot from the drill step, re-taken the same way if writers
ran since): stop writers → verified snapshot → open the original **once** with
the new code → repeat §8.3 step-5 checks → inspect app → start service.
**Rollback:** stop writers, restore the verified pre-migration snapshot
(encrypted restore CLI, or snapshot file placed while all writers are stopped —
creation was via online backup API, never a live file copy), run the pre-C2
code, verify old schema/counts before restarting. Keep paid Cloud Vision
disabled.

## 9. Errata — in-tarball `MANIFEST.json` vs. this revision

The manifest inside the sandbox tarball is frozen build evidence and cannot be
edited without changing the checksum (§2 stands). Two of its notes are
**superseded** by this document:

- “fall back to `npm rebuild better-sqlite3` there if it refuses” → **withdrawn**
  (§7: no on-VM rebuild; smoke failure rejects the artifact).
- “either `npm rebuild canvas` … or leave unbuilt” → **withdrawn** (§6/§7:
  canvas stays unbuilt; it is not a runtime dependency).
