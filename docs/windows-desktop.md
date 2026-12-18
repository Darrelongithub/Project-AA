# ARS Windows desktop client — browser return, packaging and evidence

> **Status: IMPLEMENTATION UNDER VERIFICATION — WINDOWS RUNTIME PROOF PENDING.**
> The active MSIX identity is **placeholder, unverified, and NOT FOR STORE
> SUBMISSION**. Do not claim seamless Google/mailbox return, CHIPS persistence,
> live-Google compatibility, or Store readiness until the evidence gates below
> are green for the exact commit being reviewed.

| Item | Current value |
|---|---|
| Session branch | `arena/8f34dd64-project-aa` |
| Base commit | `756c4e0f38e16d6020e1e00b9014bae1a42f967e` |
| Desktop runtime | Electron **45.7.0**, pinned by `desktop/package-lock.json` |
| Local-proof version | `0.1.0` (`0.1.0.0` in the MSIX manifest) |
| Identity gate | **OPEN** — see `desktop/identity.config.json`; no Store submission is authorised |
| Windows evidence | The additive `auth-runtime-proof` workflow job must run on Windows; no result is claimed in this local checkpoint |

## 1. Scope and compatibility

The shell still loads the existing server-rendered ARS web application in one
Electron window. This branch intentionally adds a versioned desktop-return
protocol in `src/util/desktop-auth.ts`, `src/web/server.ts`, `src/db/db.ts` and
`src/db/repo.ts`; the old statement that `src/**` was untouched is obsolete.

Ordinary browser authentication keeps its existing routes and destinations when
the explicit desktop marker is absent. Existing Google identity linking,
signup, Gmail verification, tenant ownership checks, session deletion on
logout, packaging identity checks, sideload/upgrade tests and UI smoke jobs are
retained. The full web suite is the regression gate, not an assumption that a
shared auth file cannot affect the web app.

The Windows workflow remains additive and contains all four jobs:

1. `auth-runtime-proof` — focused auth-route/desktop checks plus the pinned
   Electron/Edge authentication and restart proof;
2. `build-msix`;
3. `sideload-smoke`;
4. `ui-proof`.

The Windows auth job runs five focused web files (desktop auth, auth utils,
Google auth, signup migration and auth cookies). The repository-wide suite
remains a required gate in the main CI workflow; the focused Windows step is
not represented as a full Windows web-suite run. An exploratory full-suite
Windows attempt ([run 50320135272](https://github.com/Darrelongithub/Project-AA/actions/runs/50320135272))
stopped before Electron with 20 failures in existing AI-worker signal,
archive/backup encryption, outside-repository boot, retention-mode and
environment-adoption tests. This branch does not claim those portability
issues are fixed or that the full Windows web suite passes.

Historical packaging results from another commit are not evidence for this
branch. Every job must be evaluated on the current SHA.

## 2. System-browser architecture

Only two fixed backend entry points can start a desktop handoff:

- `/auth/google` for staff Google sign-in;
- `/settings/gmail/connect` for the signed-in administrator's own mailbox.

Electron main creates 32 random bytes for OAuth state (64 lowercase hex
characters) and a 32-byte PKCE verifier (43 canonical base64url characters).
The verifier stays in the main process and is never placed in a renderer, deep
link, URL query or log. Its SHA-256/base64url S256 challenge is sent to ARS in
the marked start request.

The canonical return is exactly:

```text
ars-desktop://auth/return?flow=<signin|mailbox>&state=<64 lowercase hex>&code=<64 lowercase hex>
```

No backend URL, redirect target, verifier, session ID or additional query key
is accepted. The MSIX manifest and electron-builder configuration declare
`ars-desktop`; Windows activation is handled by the existing single-instance
main process. Malformed or ambiguous activation does not focus, navigate,
exchange or log the supplied value.

**PKCE boundary:** the S256 pair protects the **ARS single-use native handoff
exchange**. Google's existing confidential-web-client authorization and token
exchange remain server-side; this branch does not add `code_challenge` or
`code_verifier` to Google's own token endpoint. Release notes must not shorten
this to an unqualified claim of “Google-side PKCE”.

### Sign-in return

1. Main opens the marked sign-in start in the system browser.
2. ARS preserves its existing browser-cookie/state transaction and Google
   identity checks, then issues a five-minute, single-use handoff reference.
3. The browser follows the canonical deep link. Main binds the return to the
   original flow, exact backend origin and unexpired local transaction.
4. `POST /auth/desktop/exchange` requires the code, state, purpose, origin and
   S256 verifier. It atomically consumes the reference and creates a **distinct**
   desktop session; the browser session is never returned as the desktop
   session.
5. Main parses the exact JSON and `Set-Cookie` shapes, installs the HttpOnly
   cookie through Chromium's CDP transport, and requires a real authenticated
   ARS identity response before showing Overview.

### Mailbox return and tenant isolation

Mailbox authorization additionally requires an existing desktop administrator
session:

1. Main proves that session on the real Settings page and calls
   `POST /auth/desktop/browser-start`. ARS returns only a single-use ticket
   bound to that desktop staff member, tenant, origin, state and challenge.
   The ticket is not a browser session and cannot authenticate anyone.
2. The system browser must sign in as the **same administrator and tenant**
   before Google authorization. If it is signed out, only the exact canonical
   marked mailbox path is preserved through the existing one-time login-CSRF
   flow; arbitrary post-login destinations are refused.
3. The ticket is consumed before Google authorization. A wrong browser account
   cannot reach the provider or mutate the mailbox grant.
4. After Google verifies the profile and required scopes, one immediate SQLite
   transaction rechecks both desktop and browser sessions plus the consumed
   ticket's mailbox purpose and expiry, saves the mailbox lifecycle transition
   and issues the return reference. Revoking either session or expiring the
   ticket during the provider call therefore cannot leave a saved grant after
   a failed return.
5. Final exchange requires the original desktop session and the same staff and
   tenant. Main installs the new session cookie only after the real admin-only
   identity endpoint accepts it, then reloads Settings → Connections.

`GET /auth/desktop/session?purpose=<signin|mailbox>` returns only `ok`,
`purpose`, `staffId` and `organizationId`. It returns no session ID, CSRF token
or mailbox credential. Mailbox purpose also requires an active administrator
and a non-suspended workspace.

Raw handoff codes, state values and mailbox tickets are hashed at rest. The new
references use the existing server-side session row as a foreign key so session
revocation remains effective; session IDs are never put in deep links or audit
messages. Handoff references and mailbox tickets expire after five minutes and
are single-use. Existing OAuth transactions retain their ten-minute expiry and
sessions retain their eight-hour expiry.

## 3. Origin and cookie policy

Desktop Google handoffs require HTTPS. Plain HTTP is accepted only for exact
loopback (`localhost`, `127.0.0.1` or `::1`) when **both** sides explicitly set
`ARS_ALLOW_INSECURE_DEVELOPMENT=1`. This opt-in does not allow LAN addresses or
ordinary HTTP origins. The local HTTP password sign-in path remains available
without weakening the desktop return checks.

The existing web cookie policy remains authoritative:

- HTTPS: `Secure; SameSite=None`; `Partitioned` is added only when
  `COOKIE_SECURE=1` **and** `COOKIE_PARTITIONED=1`;
- explicitly opted-in plain loopback HTTP: non-Secure `SameSite=Lax`, without
  `Partitioned`.

The desktop parser refuses downgrades, duplicate/unknown attributes, ambiguous
expiry and any token/identity mismatch. It does not relax `src/web/auth.ts` to
make a fixture pass.

For CHIPS, main does **not** use Electron `cookies.get()` followed by
`cookies.set()`: the pinned Electron setter drops partition identity. The CDP
transport writes explicit source scheme/port and a canonical schemeful-site
key. The expected key uses the registrable domain (private registries included,
via pinned `tldts` 7.6.9), IP/single-label handling and the scheme's default
port—not the raw backend origin or a non-default port. Read-back compares the
actual partition key, host/path, HttpOnly/Secure/SameSite attributes, source
identity and expiry. Older host/path session cookies are removed so they cannot
shadow the new session; failed installation attempts best-effort restoration
and never report success without authenticated read-back.

## 4. Evidence

### Executed in the Linux workspace on 2026-12-18

| Check | Result |
|---|---|
| Root TypeScript | `npm run typecheck -- --pretty false` — exit 0 |
| Full web suite | **153 files; 1,357 passed; 2 skipped** — the same two environment-dependent Playwright browser skips as the baseline |
| Focused desktop/web auth, cookie and migration suites | **31/31 passed** (included in the full run) |
| Desktop TypeScript | `npm --prefix desktop run typecheck -- --pretty false` — exit 0 |
| Desktop tests | **26/26 passed**, including canonical deep links, S256, strict identity/cookie parsing, replay/origin bindings, private-suffix/default-port CHIPS keys and manifest protocol declaration |
| CI-only proof backend | Standalone strict TypeScript check — exit 0 |
| Workflow structure | YAML parsed successfully; all four job keys retained |
| Patch hygiene | `git diff --check` clean at the recorded checkpoints |

No Electron binary was downloaded or run in this Linux workspace. These checks
are not Windows runtime proof.

### Required pinned Windows runtime proof

The `auth-runtime-proof` job is designed to produce `auth-write.json` and
`auth-read.json` in the `electron-auth-proof-<sha>` artifact:

- **Write phase:** real ARS routes and SQLite behind ephemeral HTTPS; a real,
  headed Microsoft Edge process; the actual Electron main window and UI clicks;
  Google sign-in; a deliberately signed-out Edge session resumed through the
  canonical mailbox login path; Gmail authorization; and two real custom
  protocol activations in second Electron processes.
- **Restart phase:** a fresh Electron process with the same persistent profile.
  It must reload the authenticated overview and connected mailbox, make a new
  request to the real admin-only identity endpoint, and match exactly one
  persistent, HttpOnly, Secure, SameSite=None, correctly partitioned `sid`
  cookie to the identity accepted by ARS.
- Google responses are **synthetic and stubbed only at the provider boundary**.
  Edge maps `accounts.google.com` to the loopback stub for this job. ARS routes,
  database transitions, cookies, deep links and Electron processes are real.
  A green run therefore does not prove the live Google consent screen or a
  production Google client configuration.
- The job first verifies GitHub Actions for `Darrelongithub/Project-AA` on
  github.com, a GitHub-hosted Windows image and an elevated administrator process. It refuses self-hosted runners,
  developer machines and customer machines. Every attempt creates a fresh CA
  with a unique GUID subject and a one-hour validity bound in a new directory
  under `RUNNER_TEMP`; an existing output directory is refused.
- Only the public CA is imported, explicitly into **LocalMachine Root** (never
  CurrentUser). Import and removal each have a 30-second bound. An always-run
  cleanup helper removes the exact owned thumbprint, verifies its absence and
  fails the job on any cleanup error. Policy, protocol and temporary-data
  cleanup are attempted independently so one failure does not skip the others.
- The leaf private key remains under `RUNNER_TEMP` and is deleted during
  cleanup. The artifact uses an explicit file allowlist and never includes the
  proof directory, `key.pem`, certificate private keys or native command logs.
  Neither Edge nor Electron disables certificate verification. Edge's protocol
  allow policy is limited to `https://localhost:8443` and is removed afterwards.
- Evidence files contain runtime versions, non-secret counters, public CA
  identity/validity, cleanup results and cookie attributes only—no session IDs,
  codes, verifiers, tickets, private keys or deep-link URLs.

**Current status: the pinned runtime, HTTPS backend health, LocalMachine trust
setup and cleanup steps passed at `30e7149`, but authentication is not yet
proven.** In [run 50348327533](https://github.com/Darrelongithub/Project-AA/actions/runs/50348327533),
Electron `45.7.0` and Edge `159.0.4402.55` launched and the real throwaway ARS
backend became healthy. One canonical `signin` invocation reached Electron, the
provider authorization and ARS identity callback counters each incremented once,
and the local return transaction was found. Hidden-window construction and
debugger attach succeeded, but `Network.enable` timed out before the exchange
POST. Trust setup, cleanup and artifact upload steps succeeded. The current
revision primes `about:blank` before attach and adds ordering/cleanup regression
tests; desktop tests pass **28/28** locally, but the fix has not run on Windows.
This follows Electron's [documented pre-navigation behavior](https://www.electronjs.org/docs/latest/api/debugger)
and [its own blank-first debugger regression sequence](https://github.com/electron/electron/pull/55227).
The PR Checks page and artifact for the current SHA are authoritative.

| Runtime assertion | Current evidence |
| --- | --- |
| LocalMachine CA import | **Setup step passed at `30e7149`**; revalidate on the current SHA |
| Hidden cookie transport CDP initialization | **Failed at `30e7149`** (`Network.enable` timeout); blank-first fix is unrun on Windows |
| Exact owned-certificate removal and temporary-key cleanup | Cleanup step passed; downloaded evidence and the exact ownership match remain unresolved |
| Edge validates the ephemeral HTTPS chain with verification enabled | **Not proven**; the write flow did not complete |
| Edge activates the canonical custom protocol | **Partial only**; one canonical `signin` invocation was observed, but the return exchange failed |
| Partitioned HttpOnly session survives a fresh Electron process | **Not proven**; no successful restart assertion |

Update this section with the current run link and observed result only after
that run completes. A physical Windows machine, live Google account/client and
Windows App Certification Kit run remain separate owner gates.

## 5. Packaging and identity gate

`desktop/identity.config.json` remains the single identity source. Its active
values are deliberately labelled local proof/placeholder. The
`ownerTranscribedUnverified` block is not approved for a Store build. Before any
submission, the owner must confirm Name, Publisher and PublisherDisplayName
character-for-character against Partner Center, record confirmation source and
date, deliberately switch the manifest generator to the verified block, and
review the reverse-domain application ID and version.

The manifest now declares the `ars-desktop` protocol in addition to the existing
full-trust entry point and capabilities. No camera, microphone or location
capability is added. The proof scripts under `desktop/scripts` are CI-only and
are excluded from electron-builder's packaged files.

Existing unsigned-MSIX verification, ephemeral-certificate sideload,
install/launch/upgrade/profile-retention/uninstall and packaged UI jobs are
unchanged. Run them on the current SHA before treating packaging as verified.
Direct-download distribution still needs an appropriately trusted signing
certificate; no certificate purchase or Store submission is authorised here.

## 6. Manual Windows runbook

Prerequisites: Windows 10/11, Node 22.13+, Microsoft Edge, a configured ARS
backend, and a Google OAuth web client whose exact HTTPS redirect URIs are
registered. Use a test staff account and synthetic mailbox; do not use a real
customer tenant for the proof fixture.

```powershell
# Repository root
npm ci
npm run typecheck
npm test

# Desktop
npm --prefix desktop ci
npm --prefix desktop run typecheck
npm --prefix desktop test
node desktop/scripts/check-identity.mjs
```

1. Start ARS with a trusted HTTPS origin and set `COOKIE_SECURE=1` and
   `COOKIE_PARTITIONED=1` to exercise CHIPS. For loopback-only HTTP development,
   set `ARS_ALLOW_INSECURE_DEVELOPMENT=1` in **both** the server and desktop
   processes. Never disable certificate validation.
2. Start the desktop with `ARS_BACKEND_URL` set to that exact origin. Ordinary
   username/password sign-in should continue to work.
3. Choose **Continue with Google**. Complete Google in Edge/system browser and
   allow the ARS Desktop protocol prompt. Confirm that Overview opens as the
   linked staff member without manually copying a cookie or reloading.
4. In Settings → Connections choose **Connect with Google**. If the system
   browser is signed out, sign in as the same administrator. Confirm that the
   connected mailbox appears automatically and belongs to the same tenant.
5. Close and relaunch Electron. Confirm that the session and mailbox remain
   available until the server-side eight-hour expiry. Sign out and confirm that
   the next launch requires authentication.
6. Try a wrong browser account, replay the same return, and revoke the desktop
   session during authorization. Each must fail closed without switching tenant
   or saving an unverified grant.
7. Run the current Windows workflow for the automated Edge/Electron evidence,
   then perform a clean-machine sideload/upgrade/uninstall and WACK run on a
   physical Windows machine. Attach the actual logs and artifact links.

## 7. Remaining release blockers

- Windows runtime proof has not yet been cited for this SHA; live Google and a
  physical Windows machine have not been tested here.
- Placeholder Store identity, privacy-policy URL, support contact, production
  backend and final listing/legal review remain owner actions.
- The native handoff uses S256 as described in §2; any requirement for
  Google-side `code_challenge` needs a separately reviewed provider-flow design.
- No Microsoft Store submission, production credential, real customer data or
  purchased certificate is authorised by this document.
