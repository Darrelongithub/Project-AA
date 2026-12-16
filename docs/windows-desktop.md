# ARS Windows desktop client — design, identity gate, evidence, Store readiness

> **Status: LOCAL PROOF ONLY — NOT FOR STORE SUBMISSION.**
> Identity is **placeholder, unverified** (Step-0 gate open, §2). There is **no
> production backend yet**, so every screenshot, account and package in this
> workstream is synthetic/local evidence. **Nothing has been submitted to the
> Microsoft Store, and this document authorises no submission.**

| | |
|---|---|
| Workstream | Windows desktop client (MSIX) for the public-paid launch gate |
| Scope rule | Reuse the existing web app (`src/web/**`) unchanged inside a native shell. **No `src/**` changes were made** (see §9 regression proof). |
| Branch note | Task brief asked for `feat/windows-desktop-msix`; the Arena session is bound to `arena/b8a49474-project-aa`, so all work is on that branch and the PR is opened from it. Owner may rename/retarget later. |
| Base commit | `feca6927d1e006074a1efb677f43a70d695af410` (verified: `HEAD == origin/main` before starting) |

---

## 1. What was built

A small Electron main process (`desktop/src/main.ts`, ~400 lines) that:

1. Resolves one backend URL (`ARS_BACKEND_URL` env → user-saved URL → baked
   build default → local-proof default `http://localhost:8080`) with strict,
   plain-words validation (`desktop/src/config.ts`, unit-tested).
2. Opens one window on the backend origin. The hosted pages are the existing
   server-rendered UI, byte-for-byte the same HTML a browser receives.
3. Keeps the web session in a persistent Electron partition
   (`persist:ars-desktop`): the web app's own DB-backed `sid` cookie
   (`src/web/auth.ts`, `HttpOnly`, 8-hour server-side expiry) survives
   restarts like a browser profile. **The shell stores no tokens and handles
   no credentials** — its only persisted settings file is the backend URL
   (`desktop-settings.json` in the OS user-data folder).
4. Applies a pure, unit-tested navigation policy (`desktop/src/policy.ts`):
   backend origin stays in-window; other http(s) origins and `mailto:` go to
   the system browser; Google auth hosts hand off to the system browser with
   a plain-words interstitial (§4); everything else is blocked.
5. Never shows a blank window: malformed config → `bad-config` page,
   unreachable/timeout/certificate failure → `unreachable` page, each with
   Retry / Open-in-browser / Change-backend actions (local pages under
   `desktop/src/pages/`).
6. Packages for Windows as a real **MSIX** via electron-builder's unpacked
   layout + Microsoft's **winapp CLI** (`winapp package`) from a generated
   `Package.appxmanifest` whose identity comes from one config file (§2, §5).

Layout: `desktop/src` (shell), `desktop/scripts` (identity gate, manifest
generator, packager, Windows proof scripts, local-backend seeder),
`desktop/packaging` (manifest template), `desktop/build/appx` (MSIX assets
generated from the web app's own mark, §6), `desktop/test` (13 Node tests),
`.github/workflows/windows-desktop.yml` (Windows CI, §7).

## 2. Step 0 — Identity Verification Gate (**OPEN — placeholder in use**)

Owner-transcribed, **UNVERIFIED** values (recorded verbatim in
`desktop/identity.config.json` under `ownerTranscribedUnverified`, **not**
used for any build):

| Field | Owner-transcribed (unverified) |
|---|---|
| Name | `Darrel.ARSAutomatedReplySystem` |
| Publisher | `CN=0268096C-C06C-4C53-AC4C-6E36D07EED21` |
| PublisherDisplayName | `Darrel` |

**Confirmation source/date: — none yet. Owner action required:** confirm each
value character-for-character against Partner Center → product → **Product
identity** (Microsoft's checklist requires the manifest's `Identity/Name`,
`Identity/Publisher` and `Properties/PublisherDisplayName` to match that page
exactly, case-sensitively [2](https://learn.microsoft.com/en-us/windows/apps/publish/store-readiness-checklist)),
then record `confirmedBy / confirmedAt / source` in `identity.config.json`,
switch `generate-manifest.mjs` to the verified block in its own commit, and
bump the version. **Any mismatch or ambiguity = STOP and report** (per brief).
No company name, publisher or support identity has been invented.

Until then the active build identity is the obvious placeholder in the same
file (`LOCALPROOF.ARSAutomatedReplySystem`, `CN=ARS Local Proof
(Placeholder)`, "LOCAL PROOF ONLY — NOT FOR STORE SUBMISSION"),
`scripts/check-identity.mjs` fails the build if that ever drifts toward the
unverified values, and every artefact is labelled **NOT FOR STORE SUBMISSION**.

Related identity blockers for a future Store build (see §10): the Electron
`appId` is also a placeholder (`com.ars.localproof.desktop`) — a reverse-domain
ID needs a domain the owner actually controls; do not invent one.

## 3. Tooling choice — Electron (with a Tauri-shaped escape hatch)

Compared on the brief's axes (sources cited; "this sandbox" = the Linux
environment this work was done in: Node 22 present, **no Rust/Go/.NET
toolchain, and outbound network limited to github/npm/pypi hosts**, which in
practice blocks GitHub *release-asset* downloads and the Rust toolchain host):

| Axis | Tauri 2 (WebView2 shell) | **Electron (chosen)** | Others considered |
|---|---|---|---|
| Windows 10/11 | Windows 10+; WebView2 preinstalled on all Windows 11 devices and the vast majority of Windows 10, bootstrapper covers the rest [1](https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/distribution) | Windows 10+ x64/arm64, bundled Chromium (one rendering target everywhere) [3](https://licenseseat.com/tauri-vs-electron) | Wails (Go+WebView2), .NET WebView2, Neutralino, Qt WebEngine |
| MSIX path | **No first-party MSIX**: official bundlers are MSI(WiX)/NSIS only [1](https://v2.tauri.app/distribute/windows-installer/); MSIX needs Microsoft's winapp CLI manually or a third-party plugin | electron-builder 26.x (latest published) has **no MSIX target either** (verified in the installed `app-builder-lib` schema — legacy AppX only; the `msix` docs describe unreleased work [1](https://www.electron.build/docs/msix/)). Chosen path is therefore Microsoft's documented one: **electron-builder `dir` layout + winapp CLI `winapp package`** [3](https://learn.microsoft.com/en-us/windows/apps/dev-tools/winapp-cli/guides/electron-packaging), stable tools only, no alpha builder pinned | Forge `maker-msix` (experimental [5](https://www.npmjs.com/package/@electron-forge/maker-msix)) rejected: same makeappx core, less manifest control |
| Google sign-in | WebView2 is an embedded webview → blocked by Google policy (below) | Bundled Chromium/CEF-class → equally blocked (below). **Tie: neither shell may host Google OAuth.** | System-browser-only shells (PWA) excluded by the brief and insufficient alone |
| Session persistence | WebView2 user-data folder persists cookies | Session partition persists cookies; profile under MSIX `LocalState` (§5) | — |
| Licence (all KES 0, no paid components) | MIT OR Apache-2.0 [3](https://licenseseat.com/tauri-vs-electron) | Electron MIT; electron-builder MIT; `@microsoft/winappcli` MIT (verified in the published tarballs). Chromium ships its own licence bundle inside the package | Qt flagged in research as commercial/LGPL — extra care needed [3](https://licenseseat.com/tauri-vs-electron); Wails/Neutralino MIT but need Go/C++ toolchains absent here |
| Artefact size | ~3–15 MB typical (system webview) [2](https://blog.openreplay.com/comparing-electron-tauri-desktop-applications/) | ~80–250 MB typical (bundled Chromium+Node) [2](https://blog.openreplay.com/comparing-electron-tauri-desktop-applications/). **Accepted cost**, recorded honestly: metered connections will feel this; revisit if size becomes a launch blocker | — |
| Buildable *here* + in CI | Rust toolchain cannot be installed in this sandbox (download host blocked) → zero local compile/test evidence possible | npm-only toolchain: typecheck + 13 unit tests + logic all run locally; binary-dependent steps run on `windows-latest` (unrestricted) | Go/.NET likewise uninstallable here |

**Decision: Electron**, because (a) it is the only candidate whose toolchain
fully exists in this sandbox *and* on Windows CI, (b) its MSIX path is
Microsoft's own documented Electron guidance, and (c) on the decisive auth
axis Tauri offers no advantage (next section). The size penalty is real and
documented. If artefact size later dominates, the web-reuse design ports to
Tauri with the same config/policy split (`config.ts`/`policy.ts` are
shell-agnostic TypeScript).

Rejected outright: **PWA/PWABuilder-only** (brief non-goal), paid signers or
update services (KES 0), any shell that stores its own tokens.

## 4. Auth & session — what the existing flow allows (and the one honest limit)

Inspected in `src/web/server.ts` / `auth.ts` / `oauth.ts` (read-only):

- **Username/password sign-in** (`POST /login`, one-time form token, scrypt,
  DB session, `sid` cookie `HttpOnly; SameSite=Lax` locally / `None; Secure`
  behind HTTPS): runs entirely on the backend origin → works in the shell
  unchanged and persists via the profile. This is the in-app sign-in path,
  proven against a local backend (§8).
- **Google sign-in** (`GET /auth/google` → `accounts.google.com/o/oauth2/v2/auth`,
  scopes `openid email profile` only): Google has blocked OAuth in embedded
  webviews since 2021 — `403 disallowed_useragent` [3](https://support.google.com/accounts/answer/16668185?hl=en) —
  because the host app could intercept credentials. Loading it inside any
  webview would strand users on a Google error page, so the shell hands the
  URL to the **system browser** and shows `google-handoff.html`.
  **Honest limit:** the backend binds OAuth state to its `oauth_browser`
  cookie + server-side transaction, and the callback sets `sid` in whichever
  browser completes it. A system-browser completion therefore signs in *the
  browser*, not the desktop window, and **no compliant trick (no token
  copying, no cookie extraction) may move that session into the shell
  without a backend change** (e.g. a loopback/deep-link return). Per the
  brief's escalation rule that backend change is **not** made here; it is
  logged as Store-launch blocker B-6 (§10). In-app Google sign-in is not
  claimed anywhere in the listing draft.
- **Gmail connect** (Settings → Connections; scopes
  `gmail.readonly` + `gmail.send`, `access_type=offline`): also handed to the
  system browser, where it *can* complete end-to-end (the admin signs in to
  ARS in the browser when asked; the resulting connection is stored
  server-side per organization, encrypted at rest). Returning to the desktop
  window and pressing Reload shows it. Steps are in the runbook (§11).
- **Session expiry**: the backend's 8-hour expiry + `requireLogin` redirects
  to `/login` by itself; the shell deliberately does not intercept it, so an
  expired session shows the existing re-login flow. Sign-out is the web
  app's own `POST /logout` (CSRF-checked, server session deleted).

## 5. Packaging, version, upgrade, uninstall

- **Artefact**: `ars-desktop.exe` (Electron 45.7.0, x64) + `app.asar`, packed
  into `.msix` by winapp CLI (Windows SDK makeappx under the hood) using
  `desktop/build/Package.appxmanifest` generated from
  `packaging/Package.appxmanifest.template.xml`.
- **Version policy (single source)**: `desktop/package.json` `version` is
  `x.y.z`; the MSIX version is `x.y.z.0` (fourth part reserved for Store use,
  per Microsoft's version rules [1](https://learn.microsoft.com/en-us/windows/apps/publish/publish-your-app/msix/app-package-requirements)).
  `check-identity.mjs` + `verify-msix.ps1` fail on drift; the running shell
  reports the same `x.y.z` via `app.getVersion()` (smoke JSON records it).
  Bump patch for fixes, minor for features; every Store submission must be
  higher than the previous one. **After first publish, identity or version
  scheme changes need owner coordination — do not improvise.**
- **Signing**: Store submissions need **no purchased certificate** — the
  Store re-signs MSIX/AppX after certification; the uploaded package may be
  unsigned [1](https://learn.microsoft.com/en-us/windows/apps/publish/publish-your-app/msix/app-package-requirements).
  Local installs use an **ephemeral self-signed dev cert** (`winapp cert
  generate`, subject auto-inferred from the manifest), trusted only on the
  test machine (`winapp cert install`) and deleted with the temp folder.
  Direct-download (non-Store) distribution would need a trusted cert — not
  bought, not planned (KES 0).
- **Upgrade**: installing a higher-version MSIX over the old one is the
  supported path (version must increase [2](https://learn.microsoft.com/en-us/windows/apps/publish/store-readiness-checklist)).
  Shell profile data (cookies, saved backend URL) lives in the package's
  per-user `LocalState`; the CI sideload proof writes a retention marker,
  upgrades, and asserts it survives (`retention-write/check` smoke scenarios).
  Server-side sessions are unaffected by shell upgrades (still bounded by
  the 8-hour server expiry).
- **Uninstall**: `Remove-AppxPackage` / Settings → Apps. The shell registers
  **no services, startup tasks or background processes** (single full-trust
  process, single-instance lock, quits when windows close), so nothing is
  orphaned; the proof script asserts no `ars-desktop` process remains and
  **records the observed fate of `LocalState`** (deleted vs retained) instead
  of assuming it.
- **Capabilities declared**: `internetClient`, `privateNetworkClientServer`
  (localhost/LAN backends), `runFullTrust` (required for Electron/Win32).
  No camera/mic/location capabilities.

## 6. Assets (from the real app only)

Icons/tiles are redrawn by `desktop/scripts/generate_assets.py` (Pillow,
dev-only) from the web app's own mark in `src/web/logo.ts` (`#26113f` /
`#bda5e5` "aᵃ"; verbatim SVG kept at `desktop/assets/logo-source.svg`):
`build/icon.png` 512², `build/appx/` StoreLogo 50², Square44 44², Square150
150², Wide 310×150, LargeTile 310², SmallTile 71², Badge 24², Splash 620×300
— the asset set electron-builder/winapp expect for MSIX [1](https://www.electron.build/docs/msix/).
Screenshots come only from the running real UI against a local backend
(§8); none are mocked up. Store-listing screenshots must be recaptured once
identity/branding and a production-shaped backend exist (§10).

## 7. CI — Windows builds inside the free allowance

`.github/workflows/windows-desktop.yml` (new, additive; the existing
`ci.yml` is untouched): three `windows-latest` jobs — `build-msix`
(unsigned MSIX + manifest verification + hashes), `sideload-smoke`
(self-signed install/launch/upgrade/uninstall), `ui-proof` (packaged
launch/sign-in/dashboard/screenshots against a local mock backend seeded
with synthetic accounts).

**Cost basis (checked 2026-12-16):** this repo is **public**
(`gh repo view`: private=false). GitHub's billing docs state standard
GitHub-hosted runners in public repositories "remain free independently and
do not reduce the included compute usage" [2](https://docs.github.com/en/billing/concepts/product-billing/github-actions);
only **larger** runners are billed in public repos [4](https://docs.github.com/en/billing/reference/actions-minute-multipliers) —
none are used. Triggers are path-limited (`desktop/**` + the workflow file)
with cancellation of superseded runs. **If the repo becomes private, stop:
re-check the allowance (Free private allowance is $12/mo of compute at
$0.010/min Windows [2](https://docs.github.com/en/billing/concepts/product-billing/github-actions)) and get owner approval before running.**

## 8. Evidence (executed vs BLOCKED, environment-labelled)

Environments: **LINUX-SANDBOX** (this machine: Debian 12, Node v22.22.3,
npm 10.9.8 — *Electron/Tauri binaries cannot be downloaded here: GitHub
release-asset hosts are outside the sandbox egress allowlist, and headless
Chromium additionally lacks system NSS libraries*), **WINDOWS-CI**
(`windows-latest` via the workflow above — results linked from the PR),
**REAL-WINDOWS** (owner machine — runbook in §11; not run by this agent).

| # | Item | Where | Result |
|---|---|---|---|
| E1 | Base gate `HEAD == feca6927… == origin/main` | LINUX-SANDBOX | **Executed ✓** |
| E2 | Root typecheck `tsc --noEmit` (unchanged suite config) | LINUX-SANDBOX | **Executed ✓** (exit 0). Sandbox note: `npm ci` needed `--ignore-scripts` + a from-source `better-sqlite3` build (`node-gyp --nodedir=/usr/local`) because prebuild downloads are egress-blocked; CI runners don't need this |
| E3 | Full vitest suite, unmodified | LINUX-SANDBOX | **Executed ✓ 143 files, 1264 passed, 2 skipped** (208s). The 2 skips are pre-existing; `src/**` diff is empty (§9) |
| E4 | Desktop typecheck `npm run typecheck` (Electron 45.7.0 types, TS 5.9.3) | LINUX-SANDBOX | **Executed ✓** |
| E5 | Desktop unit tests: config validation/precedence, navigation policy (incl. OAuth-return URLs stay in-window, Google handoff, scheme blocking), manifest identity/version | LINUX-SANDBOX | **Executed ✓ 13/13** (`npm test` in `desktop/`) |
| E6 | Identity gate `node scripts/check-identity.mjs` | LINUX-SANDBOX | **Executed ✓** prints placeholder status, `0.1.0 → 0.1.0.0` |
| E7 | Manifest generation + XML well-formedness | LINUX-SANDBOX | **Executed ✓** (`build/Package.appxmanifest`; gitignored build output) |
| E8 | Asset generation from `src/web/logo.ts` mark | LINUX-SANDBOX | **Executed ✓** 9 PNGs (§6) |
| E9 | Local backend HTTP proof: `/healthz`, first-run setup, sign-in, dashboard, 2nd-account creation, sign-out, wrong-password 401, **second-account isolation (no first-account bleed)** | LINUX-SANDBOX vs LOCAL backend (`MODE=mock`, loopback, synthetic `proof.admin`/`proof.second`) via committed `desktop/scripts/seed-local-backend.mjs` | **Executed ✓ 11/11** |
| E10 | Electron Linux/Windows binary-dependent build (`electron-builder --win dir`) | LINUX-SANDBOX | **BLOCKED here, by environment**: builder reaches "packaging platform=win32" then the Electron 45.7.0 binary download fails (`Client network socket disconnected…` — release-asset egress). Same command runs in WINDOWS-CI. Not a code failure; log retained in PR discussion |
| E11 | MSIX build (unsigned, Store-shaped) + `verify-msix.ps1` manifest/hash check | WINDOWS-CI (`build-msix`) | **Executed ✓ PASS** (run [49822067683](https://github.com/Darrelongithub/Project-AA/actions/runs/49822067683), 2026-12-16, all steps incl. Verify). Artefact `ars-msix-local-proof-1b4b90f2…` (zip 222,603,303 bytes — contains the `.msix`, its `.msixupload` twin, `verify.json`; the MSIX SHA-256 is recorded in that `verify.json` and reproducible with `Get-FileHash` after download; artefact storage is not reachable from the authoring sandbox, so no hash is transcribed here rather than invented) |
| E12 | Sideload install → packaged launch (unreachable smoke) → upgrade (profile retention) → uninstall (no orphans, LocalState fate observed) | WINDOWS-CI (`sideload-smoke`, ephemeral self-signed cert) | **Executed ✓ PASS** (same run; script exits non-zero on any failed sub-step, job step succeeded; step-level JSON in artefact `ars-sideload-smoke-1b4b90f2…`, 5,078 bytes). Covers acceptance: install ✓ launch ✓ upgrade+retention ✓ uninstall-clean ✓ |
| E13 | Packaged launch → real sign-in → dashboard → sign-out → 2nd-account isolation, with screenshots (`signin.png`, `dashboard-account-a.png`, `dashboard-account-a-second.png`) | WINDOWS-CI (`ui-proof`) against LOCAL mock backend, synthetic accounts | **Executed ✓ PASS** (same run; artefact `ars-ui-proof-1b4b90f2…`, 170,162 bytes: screenshots + smoke JSON + backend log). Screenshots live in that artefact (downloadable from the Actions run page); they are **not** committed to the repo because artefact storage is unreachable from the authoring sandbox (E14) — download and file them under `desktop/assets/screenshots/` with LOCAL PROOF labels if wanted |
| E14 | Screenshots from a browser in this sandbox | LINUX-SANDBOX | **BLOCKED**: no Electron binary (E10) and headless Chromium needs `libnspr4/libnss3`, absent with apt egress blocked. Capture path is E13/§11, not a mock-up. Artefact *downloads* (E11–E13 payloads) are likewise unreachable from here (Azure storage host outside the egress allowlist) — owners download them from the run page |
| E15 | Google sign-in inside shell | — | **Not executed by design**: Google blocks embedded webviews (E-policy, §4). System-browser handoff + password sign-in documented; seamless Google return = blocker B-6 |
| E16 | Real-Windows (physical) install/launch/upgrade/uninstall, WACK run | REAL-WINDOWS | **BLOCKED — owner action**: run §11 verbatim and attach logs. Never claimed from CI alone |

Negative cases covered: malformed config URL (E5 + `bad-config` smoke in
E12/E13 path), backend down (`unreachable` smoke + E12), expired session
(existing web `/login` redirect — E9 sign-out analogue; timed 8h expiry not
waited out, see §11 step 7 for the accelerated local variant), wrong
password (E9). Crash-loop/blank-window: all load failures funnel to local
pages (code-reviewed + smoke-asserted page URLs, E12).

## 9. Regression proof (web app untouched)

- `git status` for this change: only `desktop/**`,
  `.github/workflows/windows-desktop.yml`, `docs/windows-desktop.md` are new.
  `git diff` over `src/**`, root `package.json`, `tsconfig.json`,
  `vitest.config.mts` is **empty** (verify: `git diff feca6927… -- src package.json tsconfig.json vitest.config.mts`).
- Root typecheck + full suite run green *after* the change as well (same
  commands as E2/E3; the existing `ci.yml` re-runs them on the PR).
- No DB migration, no backend flag. **Rollback = delete `desktop/`, the
  workflow file and this doc.** The web app is unaffected.

## 10. Store readiness pack (**draft only — DO NOT SUBMIT**)

### 10.1 Draft listing copy (shipped functionality only; placeholder display name)

- **Name (reserved product name needed)**: from verified identity, not yet
  reserved/confirmed — owner action.
- **Short description draft**: "ARS Automated Reply System — staff console
  for your ARS workspace: review incoming cases and documents, follow
  configured checklists and rules, and handle replies your organisation has
  approved. A desktop window onto your organisation's ARS service."
- **Description draft** (must be re-checked against the live service before
  any submission): case intake from connected mailboxes; document checklists
  and deterministic rule evaluation with human review for anything uncertain
  (a machine outcome is never an approval/rejection); organisation-owned
  case types, templates and branding; staff roles/scopes; automated replies
  only as configured and approved by the organisation. **Excludes** (not
  shipped/proven): in-app Google sign-in (§4), offline work, production
  availability claims (no production backend exists yet).
- **Category/age rating/keywords**: owner to complete (questionnaire in
  Partner Center at submission time).

### 10.2 Asset checklist

| Asset | Status |
|---|---|
| App icons / MSIX tiles (§6 sizes) | **Ready (placeholder branding)** — regenerate/confirm after identity verification |
| Screenshots ≥1366×768 of real UI | **LOCAL PROOF captures via E13** — must recapture for listing (production-shaped data, final name/branding, no "Local Proof" org) |
| Store logo / promotional art | Owner-action (designer), no stock/invented imagery |
| Privacy policy URL | **BLOCKER B-2** |
| Support contact / website | **BLOCKER B-3** |

### 10.3 Privacy-data declarations (match actual practices — from `src/**` inspection)

The **shell** collects/transmits nothing itself (no telemetry/analytics;
stores only the backend URL + browser-profile cookies/cache locally).
The **service it connects to** (must be declared consistently):

- Account identity: username, display name; optional Google identity
  (`openid email profile`: Google `sub`, email, name) for linked sign-in.
- Mail content: per-organisation Gmail access (`gmail.readonly`,
  `gmail.send` only) — message bodies/headers and attachments (≤10 MB) are
  read to create cases; refresh tokens stored **encrypted at rest**
  (AES-256-GCM when `SECRETS_ENCRYPTION_KEY` is set); sending only through
  the organisation's own connected mailbox.
- Document processing: PDF text extraction locally; OCR locally
  (Tesseract); **optional** AI gateway may send extracted text/images to
  configured providers (Gemini/Groq) under tenant credits/policy — in
  `MODE=mock` nothing leaves the machine. Listing/privacy text must name
  the enabled providers before live use.
- Billing (if enabled): Paystack processes card payments; reusable
  authorisations encrypted at rest; no card numbers touch ARS servers.
- Retention (defaults in code): case/mail retention 730 days, then
  encrypted archives; backups encrypted. Final figures need owner/legal
  sign-off (B-4).
- Store privacy questionnaire answers must be completed from the above at
  submission time; a privacy policy is mandatory for apps handling personal
  information [1](https://learn.microsoft.com/en-us/windows/apps/publish/store-policies) —
  Win32/Desktop-Bridge-style packaged apps always need the URL on the
  Properties page [2](https://learn.microsoft.com/en-us/windows/apps/publish/fix-submission-failures).

### 10.4 Blockers (each: owner-action unless noted)

| # | Blocker | Needed from |
|---|---|---|
| B-1 | Step-0 identity unconfirmed (§2); product name not shown reserved | Owner in Partner Center (confirm + record source/date) |
| B-2 | No privacy-policy URL (no public site yet) | Owner: publish policy from §10.3 + legal review (incl. Kenya DPA/ODPC position per `docs/saas-billing-blueprint.md`) |
| B-3 | No production backend URL / support contact (Oracle pending — out of scope here) | Owner/ops; then bake `ARS_BACKEND_URL` via `scripts/write-build-default.mjs` and re-run E11–E13 shape |
| B-4 | Retention/AI-provider/sub-processor statements need legal sign-off | Owner/legal |
| B-5 | Listing screenshots/copy final pass + age-rating questionnaire + pricing | Owner at submission (future, separately approved) |
| B-6 | Seamless in-app Google sign-in needs a backend return mechanism (deep-link/loopback) | **Backend change — escalated, not done** (brief rule). Until then: password in-app, Google in browser (§4) |
| B-7 | Real-Windows WACK + clean-machine install test (E16) | Owner machine (§11) |
| B-8 | Reverse-domain `appId` needs an owned domain | Owner |

## 11. Manual test runbook (REAL-WINDOWS, owner/manager)

Prereqs: Windows 10 1809+/11, Node 22.13+, PowerShell 5.1+/7, repo checked
out, `cd desktop; npm ci`. Local backend (separate terminal, repo root):
`$env:DB_PATH="$env:TEMP\ars-local.sqlite3"; $env:PORT="8080"; $env:MODE="mock"; npm run serve`
then `node desktop/scripts/seed-local-backend.mjs` (synthetic accounts
`proof.admin` / `proof.second`; passwords are the non-secret constants in
that file — local proof only).

1. **Build+install**: `pwsh -File scripts/windows/sideload-smoke.ps1`
   (builds signed MSIX with an ephemeral cert; installs; smokes; upgrades;
   uninstalls; writes `summary.json`). Confirm every step `ok:true`.
   Manual equivalent: `npm run package:msix` with `ARS_CERT_FILE` set (see
   script header), `Add-AppxPackage`, launch from Start.
2. **Launch/sign-in**: open "ARS Automated Reply System (Local Proof)",
   sign in as `proof.admin` → dashboard; reload (Ctrl+R behaviour via
   Retry/restart app) → still signed in (profile persistence); close and
   relaunch → still signed in until the 8h server expiry.
3. **Navigate**: open cases/queues/settings; confirm an external link
   (e.g. any off-backend help link) opens in the default browser, not a
   second in-app window.
4. **Google handoff**: (only if the test backend has Google configured —
   skip on mock) click "Continue with Google" → browser opens, shell shows
   the handoff page; sign in with username/password in-app instead. In
   Settings → Connections, "Connect with Google" → complete in browser →
   back in app → Reload → connection visible.
5. **Backend down**: stop the backend process → in app press Reload /
   relaunch → plain-words unreachable page (never blank) → restart backend
   → Try again → dashboard returns.
6. **Malformed config**: quit app; `ARS_BACKEND_URL='ht!tp://bad'` launch
   (`& "$env:LOCALAPPDATA\…\ars-desktop.exe"` or installed Start entry with
   env set for the session) → bad-config page explains and accepts a fix;
   enter `http://localhost:8080` → connects (saved for next launch).
7. **Expired session (accelerated, local DB only)**: sign in; stop backend;
   delete the session row (`node -e` with better-sqlite3 against the temp
   DB: `DELETE FROM sessions`) or simply use Sign out; restart backend;
   reload app → web app's own `/login` appears; sign in as `proof.second`
   → no trace of the first account.
8. **Upgrade/uninstall**: re-run step 1's script (it does v1→v2 + retention
   + uninstall assertions), then also remove via Settings → Apps once and
   confirm no `ars-desktop` process remains in Task Manager and note
   whether `%LOCALAPPDATA%\Packages\<family>\LocalState` was removed.
9. **WACK**: run the Windows App Certification Kit on the `.msix` and
   attach the report. Record Windows edition/build, Node/npm/winapp
   versions with every log.

## 12. Exact commands & environments

```powershell
# Desktop (any OS for the first three; Windows for packaging)
cd desktop
npm ci                      # Windows installs @microsoft/winappcli; Linux/macOS skip it (optional, win32-only)
npm run typecheck           # tsc -p tsconfig.json --noEmit
npm test                    # build + node --test (13 tests)
node scripts/check-identity.mjs
node scripts/package-msix.mjs        # Windows only past the staging step; unsigned without ARS_CERT_FILE
pwsh -File scripts/windows/verify-msix.ps1 -MsixPath release/msix/*.msix
pwsh -File scripts/windows/sideload-smoke.ps1   # local sideload proof (self-signed)

# Regression (repo root, unchanged)
npm run typecheck
npm test
git diff feca6927d1e006074a1efb677f43a70d695af410 -- src package.json tsconfig.json vitest.config.mts   # must be empty
```

Tool versions used for local evidence: Node v22.22.3, npm 10.9.8,
TypeScript 5.9.3, Electron 45.7.0, electron-builder 26.18.0,
`@microsoft/winappcli` 0.8.0 (all MIT — §3). CI pins the same via
`desktop/package-lock.json` on `windows-latest`.

**No live evidence exists in this workstream.** All accounts, mail and
backends above are synthetic/loopback (`MODE=mock` sends nothing). No
Partner Center login, no Store submission, no certificate purchase, no
credential of any kind was used or requested. **Stop before submission:
a future submission needs the owner's explicit approval recorded in the
PR, B-1…B-8 closed, and E16 evidence attached.**
