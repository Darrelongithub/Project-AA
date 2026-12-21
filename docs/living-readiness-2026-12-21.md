# Living readiness record — 2026-12-21

**Scope:** continuation of the owner-set acceptance boundaries. This is an evidence ledger and work allocation, not release approval. No purchase, cloud resource, deployment, live provider connection, charge, customer-data test, real email, Store action, account application, agreement or legal conclusion was made. Azure remains staging/mock/restore-drill and owner-restricted; cloud document fallback remains deferred.

## Baseline and execution evidence

- Branch: `arena/28ccdd61-project-aa`; baseline commit: `d6e1ac2b3f898978fa816ec4d453d64e84c78157` (the branch's sole visible commit at this checkpoint).
- Environment: repository sandbox, Linux x64, Node `v22.22.3`; no staging DB or customer data used.
- `npm ci --ignore-scripts --no-audit --no-fund`: exit 0. This intentionally skipped native build scripts.
- `npm run typecheck`: exit 0.
- `npm run eval:synthetic`: exit 0; deterministic keyword matcher, 100 synthetic messages (70 development/30 holdout), 30/30 holdout accuracy, 18/18 allowed-category holdout auto-send precision. This is **not** degraded-document extraction evidence.
- Focused Vitest invocation: `npx vitest run test/document-matrix.test.ts test/pdf-hardening.test.ts test/review-hardening.test.ts test/intake-holds.test.ts test/delivery-ledger.test.ts test/processing-allowance.test.ts test/desktop-auth.test.ts test/backup-failure-gmail-alerts.test.ts --reporter=dot`: 48 passed, 5 skipped, 47 failed. Seven suites fail because `better-sqlite3` native binding is unavailable after script-disabled install; one suite passed. `npm rebuild better-sqlite3` failed because the prebuilt download certificate could not be verified and node-gyp could not fetch Node headers (network `ECONNRESET`). This is an environment/toolchain blocker, not a product regression determination. Re-run on supported CI/toolchain before accepting those areas.
- GitHub CI metadata inspected with `gh run list`. Latest listed CI success is run `50772374683` on `main` commit for PR #75, and the latest listed Windows workflow success is `50771720840` for PR #76. These runs are **not this branch's commit**; their artifact contents and physical-device behavior have not been reviewed here. CI success must not be represented as acceptance of this branch or a physical Windows device.

## Work allocation / non-overlapping ownership

These are work packets, not claims that separate agents are available. Keep edits in the listed areas isolated; any shared source changes are serialized and integrated through one final CI run. Each packet must update this ledger with commit, environment, exact commands, observed outcomes and remaining gates.

| Packet | Primary ownership | Acceptance output and boundary |
|---|---|---|
| A — local extraction | `src/extraction/**`, `test/**` extraction specs, `docs/eval-template.csv` and a new synthetic-only evaluation record | Separate tuning and held-out degraded-document sets; report false acceptance, critical-field accuracy, review rate, runtime and peak memory. Exercise review/clearer-copy request. Keep confidence floor/safety criteria unchanged; no fabricated values, duplicate requests, or automatic sending. Do not use cloud fallback. |
| B — tenant/auth/queue/failures | isolated tests under `test/**` and `docs/tenant-isolation-and-operations.md` (avoid shared migrations/source without serialization) | Synthetic DBs only; ordinary customer privileges, cross-tenant denials, recovery, concurrency, process interruption, duplicate prevention and usage limits. Explicitly label mocked/simulated send result vs provider acceptance/delivery evidence. Never open or modify staging DB. |
| C — Windows | `.github/workflows/windows-desktop.yml`, `desktop/**`, `docs/windows-desktop.md` | Query runs for exact head, download/review latest CI artifacts and logs, exercise disposable hosted tests inside existing bounds. Document installer, upgrade and sign-in paths. Physical-device, WACK, Store identity and certification remain separate gates; no Store submission or identity edits. |
| D — payments/legal | `docs/billing-usd155.md`, a focused provider eligibility evidence note, existing billing tests only if needed | Verify official current provider eligibility for a Kenyan individual, customer card payments and own-bank settlement; distinguish supported, conditional, and unverified. Reconcile USD155/month, one mailbox, 3,000 processed emails, safe hard pause and no silent overage. List policy/DPA/tax questions for owner/professional. No account applications, agreements, live charges or legal approval claims. |
| E — operations/recovery | `docs/deploy-recipe.md`, `docs/saas-operations-runbook.md`, backup OAuth implementation/tests, isolated drill records | Compare deploy changes to actual running version only from owner-supplied evidence; versioned deploy/rollback including migration compatibility. Full restored-app drill only in isolated location with restore-drill guard. Review password-free OAuth helper and owner-only steps without authorizing credentials or sends. Define bounded soak/stop conditions. |
| F — Gmail acceptance preparation | Gmail/OAuth/ingestion/send source and tests, `docs/pilot-gmail-investigation.md` | Inventory signup/OAuth/receive/process/send; add missing safe controls and synthetic integration tests. Provide exact owner steps for a dedicated test mailbox and bounded live-delivery test. Do not connect a real mailbox or send until a separate explicit authorization. |

## Existing evidence and unresolved gates

- Existing docs identify tenant boundaries, operator-only held intake, restore-drill fail-closed behavior, owner-only Gmail backup alert, and the USD155 plan. Those documents are design/implementation records; they do not replace the fresh acceptance tests above.
- Existing synthetic classifier results do not measure attachment extraction, critical fields, false acceptance, or memory/runtime on degraded PDFs. That benchmark remains unperformed.
- Focused DB-backed acceptance is presently blocked in this sandbox by unavailable native SQLite bindings. Obtain a permitted Node headers/prebuild path or run under the checked-in supported CI environment; do not weaken tests to bypass it.
- No verified running-version identifier, deployed change list, or staging snapshot was provided in this workspace checkpoint. Therefore no deployment/rollback command is authorized or presented as executable against staging.
- Provider eligibility / settlement / individual-merchant status, current legal obligations, tax handling, and policy/DPA language require source-by-source verification and appropriate owner/professional decision. Existing Paystack notes are prior research, not proof that a specific individual account is eligible or enabled.
- Latest Windows CI evidence must be fetched and tied to the exact tested commit; neither CI nor artifacts establish acceptance on a physical Windows machine.
- Dedicated test mailbox, explicit live-send authorization, production payment enablement, physical-device Windows checks, and owner/legal decisions remain closed gates.

## Follow-up evidence (2026-12-21)

See `docs/acceptance-followup-2026-12-21.md` for the attempted tenant/usage suite results and environment blocker, the exact latest hosted Windows run reviewed (including artifact retrieval failure and non-physical-device limitation), and official Paystack eligibility research. Published Paystack terms indicate an unregistered Kenyan individual may generally use a Starter Business subject to activation; own-bank USD settlement is conditional on a Kenyan-domiciled USD account and provider review, and the published Kenya Starter Business lifetime collection limit (KES 600,000) is a potential scale blocker. No specific account eligibility is verified.

## Owner decisions to batch (no action taken)

1. Confirm whether a disposable **physical Windows device** is available and who may conduct installation, in-place upgrade, sign-in, and uninstall checks (separate from CI).
2. Supply the exact currently running application version/commit and approve a named isolated restore-drill location, or confirm that only local disposable restore drills are permitted.
3. Confirm the provider/payment target to research (existing Paystack plan is documented; individual eligibility and own-bank payout conditions still need current official-source confirmation) and nominate a qualified Kenyan tax/privacy reviewer for unresolved legal language.
4. When preparation is complete, issue separate explicit approvals for (a) connecting the dedicated test mailbox and (b) one bounded live delivery test; neither approval is implied by this work request.
