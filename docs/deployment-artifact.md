# Deployment artifact — instructions

Prepared 2026-12-21 per owner directive: on-VM compilation failed twice on
Azure (default heap, then 768 MiB). **No more on-VM builds, no VM resize, no
automatic deployment.** The working Azure deployment is untouched.

## Artifact identity

| Field | Value |
|---|---|
| File | `project-aa-b497e0c-ubuntu24.04-node22.24.0.tar.gz` |
| SHA-256 | `0a2262f1edb238f4ebe0efac4fa5b6585eea45c45d87794b20cd830b7da1f019` |
| Source SHA (full) | `b497e0cf6f5794f6a67fae649c6d2db334230ab8` (PR #77 merge commit on `main`) |
| Size | 103 MB compressed / 7,872 entries |
| Start command | `node dist/src/cli/serve.js` |

Inside the tarball: `dist/` (compiled output incl. `src/extraction/pdfjs-esm.mjs`;
fonts are base64-inlined in `dist/src/web/fonts.js`), `package.json`,
`package-lock.json`, production `node_modules/`, and `MANIFEST.json`.
**Excluded by design:** secrets / `.env` files, databases, and
`Project-AA-main-redesigned.zip` (verified by scan of the final tarball).

## Build evidence (honest status)

The owner-directed build environment was disposable **Ubuntu 24.04 x64 CI,
Node 22.24.0**. A GitHub Actions workflow (`.github/workflows/package-artifact.yml`,
commit `02a6efd`) implements exactly that, but GitHub denied the agent token
`workflow_dispatch` (HTTP 403), so the workflow could not be triggered from here.
The artifact was therefore built in the Arena sandbox with the **official Node
22.24.0 binary** from a clean archive of the pinned SHA (`git archive b497e0c…`),
`npm ci` from the lockfile. Differences vs. the CI runner, and mitigations:

- Sandbox is Debian 12 (glibc 2.36) vs Ubuntu 24.04 (glibc 2.39). Every native
  binary in the artifact was version-scanned (`objdump -T`): better-sqlite3
  (compiled here) needs ≤ GLIBC_2.34, sharp prebuild ≤ 2.17, @napi-rs/canvas
  prebuild ≤ 2.16 — all load on Ubuntu 24.04. Still verify on the target (below).
- Node 22.24.0 ABI 127 is identical on both. Gates run under 22.24.0:
  typecheck pass; full suite **169 files / 1,544 passed / 4 skipped**; build pass.
- `canvas` (node-canvas) could not fetch its prebuild in the sandbox and its
  source build needs system cairo/pango. It is only used by
  `test/troubleshooter.ts` — **the server never imports it**. It ships unbuilt;
  leave it or `npm rebuild canvas` on the target if ever needed.
- better-sqlite3 was compiled once with node-gyp (prebuild host unreachable from
  the sandbox). On the target, confirm it loads; if not, `npm rebuild
  better-sqlite3` there (a small single-module compile, unlike the full build
  that OOM'd).

If you want a pure-CI rebuild: trigger **Package deployment artifact**
(`package-artifact.yml`) from the Actions tab with the default SHA — it asserts
Node 22.24.0 + exact SHA, re-runs all gates, and uploads the same-named artifact.

## Target-machine acceptance (before any production start)

This artifact is **build evidence, not runtime acceptance**. On the target:

1. `sha256sum -c project-aa-b497e0c-ubuntu24.04-node22.24.0.tar.gz.sha256`
2. Prereqs: Linux x64, glibc ≥ 2.34 (Ubuntu 24.04 = 2.39), Node 22.x (ABI 127;
   22.24.0 recommended).
3. Native smoke (must all pass):
   `node -e "require('better-sqlite3'); require('sharp'); require('@napi-rs/canvas'); require.resolve('tesseract.js')"`
4. If better-sqlite3 refuses to load: `npm rebuild better-sqlite3` (only that
   module) and re-check. Do **not** attempt a full on-VM build.

## Deploy procedure (manual, in downtime) — unchanged from BUGS.md C2

Follow **BUGS.md → "Existing database migration (C2)"** exactly; in short:

1. Stop all writers.
2. Filesystem-copy the DB (+ `-wal`/`-shm`) — do **not** use `npm run backup`
   against the original (it opens the DB and migrates).
3. Record `PRAGMA user_version` + row counts; verify the backup read-only.
4. **Isolated migration test:** run the new code against a *copy* —
   `DB_PATH=/path/to/copy.sqlite node dist/src/cli/serve.js` — verify schema/counts.
5. Only then migrate the original, during downtime.
6. **Rollback:** stop writers, remove `-wal`/`-shm`, restore the pre-migration
   copy, run the previous code.
7. Keep paid Cloud Vision disabled (`CLOUD_VISION_PAID_ENABLED=false`).

## Compatibility verdicts

- **SQLite (better-sqlite3):** linux-x64, ABI 127, glibc ≤ 2.34 — target-verify per above.
- **sharp:** upstream linux-x64-gnu prebuild, glibc ≤ 2.17 — no compile needed.
- **OCR (tesseract.js):** pure WASM core — platform-neutral, no system binary.
- **pdf.js rasterisation (@napi-rs/canvas):** linux-x64-gnu prebuild, glibc ≤ 2.16.
- No Fedora/Windows native modules are in this artifact; everything is linux-x64.
