# ARS desktop shell (Windows / MSIX) — LOCAL PROOF ONLY

Native desktop window for the existing ARS web app. It loads the web UI from a
configured backend (`ARS_BACKEND_URL`), keeps the web app's own session in a
persistent Electron partition, opens external links in the system browser, and
shows plain-words local error pages when the backend cannot be reached.

Google sign-in and Gmail authorization use fixed system-browser entry points,
an S256-bound single-use ARS handoff and the canonical
`ars-desktop://auth/return` deep link. The verifier and session ID never appear
in the deep link. Mailbox return requires the same administrator and tenant in
the browser and desktop. HTTPS is required except for explicitly opted-in
loopback development (`ARS_ALLOW_INSECURE_DEVELOPMENT=1` on both processes).
See [`docs/windows-desktop.md`](../docs/windows-desktop.md) for the exact PKCE
boundary, tenant checks, cookie/CHIPS transport and current evidence status;
Windows runtime proof is not claimed until the pinned CI job is green.

**Placeholder identity — NOT FOR STORE SUBMISSION.** The same document records
the Step-0 identity gate, packaging controls and Windows manual-test runbook.

Quick start (development):

```bash
cd desktop
npm ci
npm run typecheck
npm test
ARS_BACKEND_URL=http://localhost:8080 npm start   # backend: npm run serve at repo root
```

The quick-start HTTP origin supports the existing password UI, not a desktop
Google return unless the explicit loopback opt-in is set on both sides.

Packaging (Windows): `node scripts/package-msix.mjs`, proof:
`pwsh -File scripts/windows/sideload-smoke.ps1`.
Identity lives only in `identity.config.json` — never copy it elsewhere.
