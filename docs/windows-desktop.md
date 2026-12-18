# ARS Windows desktop client — browser return, packaging and evidence

> **Status: HOSTED WINDOWS PROOF PASSED FOR PR #66 HEAD; PHYSICAL-DEVICE
> TESTING, WACK AND STORE CERTIFICATION ARE NOT ESTABLISHED.** The successful
> `windows-latest` run was for PR #66 head `c5a47c9` (merged at `c613751`) and
> used synthetic Google responses at the provider boundary. Its artifact JSON
> and raw logs were not independently reviewed. The active MSIX identity remains
> **placeholder, unverified, and NOT FOR STORE SUBMISSION**. Do not infer
> physical-device validation, live-Google compatibility, WACK results, or Store
> readiness/certification from CI success.

| Item | Current value |
|---|---|
| PR #66 code head | `c5a47c9385751af90330718fa14beb0abf412577` (merged into `c613751e37ff620a650db91f7bf25f1ff1894907`) |
| Hosted Windows evidence | **PASS** — [run 50349042994](https://github.com/Darrelongithub/Project-AA/actions/runs/50349042994), all four Windows jobs succeeded; artifact/raw-log contents not independently reviewed |
| Follow-up base | `main` at merge commit `c613751e37ff620a650db91f7bf25f1ff1894907`; this follow-up is docs-only |
| Desktop runtime | Electron **45.7.0**, pinned by `desktop/package-lock.json` |
| Local-proof version | `0.1.0` (`0.1.0.0` in the MSIX manifest) |
| Identity gate | **OPEN** — see `desktop/identity.config.json`; no Store submission is authorised |
| Physical device / WACK / Store certification | **Not established** by the hosted CI run; each remains a separate gate |

## 1. Scope and compatibility

The shell still loads the existing server-rendered ARS web application in one
Electron window. PR #66 added a versioned desktop-return protocol in
`src/util/desktop-auth.ts`, `src/web/server.ts`, `src/db/db.ts` and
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
environment-adoption tests. PR #66 does not claim those portability issues
are fixed or that the full Windows web suite passes.

The hosted Windows results in §4 are tied specifically to PR #66 head
`c5a47c9`, which was merged into `main` as `c613751`. They are not a Windows
run on the merge commit or on this docs-only follow-up, and they must not be
relabelled as physical-device evidence.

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
exchange remain server-side; the implementation does not add `code_challenge`
or `code_verifier` to Google's own token endpoint. Release notes must not shorten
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

### Linux re-verification recorded at the merge commit

The [PR #66 post-merge verification record](https://github.com/Darrelongithub/Project-AA/pull/66)
reports an independent Linux re-run at `c613751` on 2026-12-18. These
regression checks do not establish Windows behavior:

| Check | Recorded result |
|---|---|
| Root TypeScript | `npm run typecheck -- --pretty false` — exit 0 |
| Full web suite | **153 files; 1,357 passed; 2 skipped** (local Chromium skips; CI executes them) |
| Focused desktop/web auth, cookie and migration suites | **31/31 passed** |
| Desktop TypeScript | `npm --prefix desktop run typecheck -- --pretty false` — exit 0 |
| Desktop tests | **28/28 passed** |
| CI-only proof backend | Standalone strict TypeScript check — exit 0 |
| Workflow structure | YAML parsed; all four Windows job keys retained |

### Hosted Windows proof on PR #66 head

[Windows run 50349042994](https://github.com/Darrelongithub/Project-AA/actions/runs/50349042994)
completed successfully on PR #66 head
`c5a47c9385751af90330718fa14beb0abf412577`. That head is merged into main at
`c613751e37ff620a650db91f7bf25f1ff1894907`. GitHub's run/job/step API reports
all four jobs completed successfully:

1. `auth routes + pinned Electron/Edge auth + CHIPS restart proof`;
2. `build shell + unsigned MSIX (Store-shaped, placeholder identity)`;
3. `sideload install / launch / upgrade / uninstall (self-signed, local proof)`;
4. `packaged launch / sign-in / dashboard screenshots vs LOCAL backend`.

The auth job's successful step conclusions cover the hosted-runner boundary
preflight, pinned Electron install/version check, strict typechecks, the focused
web-auth tests and desktop tests, ephemeral HTTPS/Edge setup, the real
Edge/Electron proof, and its always-run cleanup. The checked-in proof scripts
fail the step if a required assertion fails. In particular, the source asserts
that the hosted Windows runner is an elevated GitHub-hosted disposable runner;
that a real Edge process and pinned Electron shell complete two canonical
protocol activations (sign-in and mailbox); that a deliberately signed-out Edge
session resumes as the same administrator; and that the persistent session
cookie is HttpOnly, Secure, SameSite=None and correctly CHIPS-partitioned, then
accepted by the real ARS identity endpoint. A fresh Electron process must
reload the authenticated overview and mailbox, make a new identity-endpoint
request, and do so without starting another OAuth flow. The successful cleanup
step is source-gated to remove the exact ephemeral public CA from LocalMachine
Root, verify its absence, and remove the proof-owned policy/protocol data.

The ARS routes, SQLite state, Edge process and Electron process are real in
this proof. Only Google's provider boundary is synthetic: the runner routes the
Google authorization host to the proof stub, which returns test responses. This
does **not** prove live Google consent, a production OAuth client, or live
Google compatibility. The other green jobs are also local-proof scope: an
unsigned package with placeholder identity, a self-signed hosted sideload
lifecycle, and packaged UI smoke against a local mock backend with synthetic
accounts. Their success is not Store certification or physical-device testing.

Two separate CI runs at the same PR head also completed successfully:
[run 50349032951](https://github.com/Darrelongithub/Project-AA/actions/runs/50349032951)
and [run 50349042960](https://github.com/Darrelongithub/Project-AA/actions/runs/50349042960)
(each reports the repository CI job `typecheck · tests · simulate · stress · build · boot`).

**Artifact/raw-log review limitation:** The PR #66 post-merge record says
artifact downloads failed. For this follow-up, I did not independently review
the artifact JSON or raw GitHub Actions logs. This summary relies on the
workflow and proof-script source in merged main, GitHub API run/job/step
conclusions, and the Linux re-verification recorded above. No artifact contents
are claimed as inspected.

**Scope boundary:** This is evidence of the checked-in automated proof running
on GitHub-hosted Windows for PR #66 head `c5a47c9`. It is not evidence from a
physical Windows device, a customer's machine, or a WACK run. The workflow does
not submit to Partner Center or the Microsoft Store; it does not establish
Store certification. The docs-only follow-up does not rerun the Windows job or
extend its evidence to a different code SHA.

## 5. Packaging and identity gate

`desktop/identity.config.json` remains the single identity source. Its active
values are deliberately labelled local proof/placeholder. The
`ownerTranscribedUnverified` block is not approved for a Store build. Before any
submission, the owner must confirm Name, Publisher and PublisherDisplayName
character-for-character against Partner Center, record confirmation source and
date, deliberately switch the manifest generator to the verified block, and
review the reverse-domain application ID and version.

The successful hosted build job checked an unsigned MSIX against the current
placeholder identity; the hosted sideload job used a self-signed local-proof
certificate. Neither is a WACK result, a Store submission, or Store
certification. The workflow does not submit packages to Partner Center or the
Microsoft Store.

The manifest now declares the `ars-desktop` protocol in addition to the existing
full-trust entry point and capabilities. No camera, microphone or location
capability is added. The proof scripts under `desktop/scripts` are CI-only and
are excluded from electron-builder's packaged files.

Existing unsigned-MSIX verification, ephemeral-certificate sideload,
install/launch/upgrade/profile-retention/uninstall and packaged UI jobs are
unchanged. Run them on the candidate SHA being reviewed before treating
packaging as verified.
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
7. For a candidate code SHA, run the Windows workflow and record its exact SHA
   and run link. This proves only the automated behavior on the GitHub-hosted
   Windows runner; it does not replace the next checks.
8. On a separate clean physical Windows device, perform the manual install,
   sign-in/mailbox return, restart, logout and sideload/upgrade/uninstall checks.
   Keep the device-specific steps and results distinct from hosted-run evidence.
9. Separately run the Windows App Certification Kit (WACK) against the release
   candidate in a suitable Windows test environment and retain its report. A
   WACK result is not itself Microsoft Store certification.
10. Do not claim Store certification until an authorized package has actually
    been submitted through Partner Center and Microsoft has returned a
    certification decision. The placeholder identity must not be submitted.

## 7. Remaining release blockers

- The hosted Windows runtime proof passed for PR #66 head `c5a47c9` (merged at
  `c613751`), but it does not establish physical-device testing. No physical
  Windows-device result or WACK report is recorded here.
- The provider boundary was synthetic. Live Google consent and a production
  OAuth client have not been demonstrated by the hosted run.
- Store identity remains placeholder/unverified; privacy-policy URL, support
  contact, production backend and final listing/legal review remain owner
  actions. No Store submission or certification result is claimed.
- The native handoff uses S256 as described in §2; any requirement for
  Google-side `code_challenge` needs a separately reviewed provider-flow design.
- No production credential, real customer data or purchased certificate is
  authorised by this document.
