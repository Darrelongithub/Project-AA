# ARS desktop shell (Windows / MSIX) — LOCAL PROOF ONLY

Native desktop window for the existing ARS web app. It loads the web UI
unchanged from a configured backend (`ARS_BACKEND_URL`), keeps the web
app's own session in a persistent profile, opens external links in the
system browser, and shows plain-words local error pages when the backend
cannot be reached.

**Placeholder identity — NOT FOR STORE SUBMISSION.** See
[`docs/windows-desktop.md`](../docs/windows-desktop.md) for the design,
the Step-0 identity gate, tooling research, evidence table, Store
readiness pack and the Windows manual-test runbook.

Quick start (development):

```bash
cd desktop
npm ci
npm run typecheck
npm test
ARS_BACKEND_URL=http://localhost:8080 npm start   # backend: npm run serve at repo root
```

Packaging (Windows): `node scripts/package-msix.mjs`, proof:
`pwsh -File scripts/windows/sideload-smoke.ps1`.
Identity lives only in `identity.config.json` — never copy it elsewhere.
