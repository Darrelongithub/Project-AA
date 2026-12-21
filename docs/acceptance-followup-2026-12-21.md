# Acceptance follow-up — tenant/queue, Windows, Paystack (2026-12-21)

This is a supplemental evidence note for `docs/living-readiness-2026-12-21.md`. No live/staging DB, provider account, payment, mailbox, deployment or customer data was accessed.

## Tenant, queue and usage acceptance

### Existing test coverage located

Source inspection found synthetic/disposable DB tests already targeting:

- `test/agent1-isolation.test.ts`: organization scoping, role/tenant override denial, OAuth state tenant binding, concurrent same-organization sync suppression and per-tenant sending boundary.
- `test/tenant-attribution.test.ts`: recipient attribution, conflicting/unmatched address holds, connector binding and suspended/unattributable intake refusal.
- `test/processing-allowance.test.ts`: distinct-message accounting, retry/race handling, reset behavior and persistence on repository reopen.
- `test/delivery-ledger.test.ts`: intent-before-provider ordering, ambiguous 5xx/timeout handling, duplicate guard and held/review paths. Its fake provider outcomes are not evidence of real delivery.

### Execution attempt / outcome

- Command: `npx vitest run test/tenant-attribution.test.ts test/agent1-isolation.test.ts test/processing-allowance.test.ts --reporter=dot`.
- Result: 23 test failures and 27 skipped; all failures trace to missing `better-sqlite3` native binding, so no behavioral pass/fail conclusion is available for these tests.
- `npm rebuild better-sqlite3 --nodedir=/usr` was also attempted. The sandbox has no Node headers (`/usr/include/node/node.h` absent); system `node-gyp` fallback failed due missing `/usr/common.gypi`. Normal prebuild retrieval failed certificate verification; fetching Node headers failed due network `ECONNRESET`.
- No code changes were needed or made from the failed test run. Continue DB acceptance when a permitted matching native build toolchain is available. Do not modify or point tests at staging.
- PR #79 CI later produced two runs for the **same head SHA** `4e6e30027ea4b96a3dd3b2c19ea7a2bf0e35c123`: push run `50871449581` completed **success**, while pull-request run `50871464993` failed at the generic `Tests` step. GitHub check annotations expose only `Process completed with exit code 1`, not the test failure details; downloading logs failed with EOF. This split result indicates the failure was not reproducible in the same-commit push run, but does not identify or prove a particular test as flaky. Retest the updated PR head and inspect logs if it fails again; do not call the failure fixed based solely on the successful duplicate run.

### Acceptance still required

Run the listed suites plus queue recovery/process interruption/concurrency and delivery idempotency coverage in CI or a disposable local DB environment with working native bindings. Record counts and failure categories. Ensure an ordinary customer cannot access cross-tenant records, queued work is recovered exactly once after restart, and hard usage pause blocks at/over allowance without silent overage. Record send simulation as `simulated/stubbed`; reserve `provider accepted` and `delivered` for appropriate real provider evidence, which is not authorized here.

## Windows CI verification

`gh run list --workflow windows-desktop.yml --limit 10 --json ...` identified run **50785793813**, completed `success` at `2026-12-21T11:00:26Z`, workflow `Windows desktop (MSIX, local-proof)`, branch `arena/f5227d67-project-aa`, head `920458034910230b073a01e0c1fccdadddb1f5b0`. This is not the active branch or its commit.

`gh run view 50785793813 --json ...` reports all four jobs successful:

1. unsigned MSIX build, placeholder identity;
2. auth routes and pinned Electron/Edge auth + CHIPS restart proof;
3. self-signed local sideload install, launch, upgrade, uninstall;
4. packaged launch/sign-in/dashboard smoke against a local mock backend and synthetic accounts.

The job step records show the auth proof and sideload/upgrade/uninstall paths executed in GitHub-hosted Windows CI. This supports hosted disposable CI evidence only. It does not establish physical-device acceptance, live Google compatibility, Store identity/certification, or Store readiness. Attempts to fetch the run logs/artifacts with `gh run download 50785793813 --dir /tmp/project-aa-run-50785793813` failed with EOF against GitHub Actions artifact/log hosts. Artifact contents therefore remain unreviewed. No changes made to identity, workflow or Store settings.

Still requires an owner-approved physical Windows machine for device-specific install/update/sign-in checks, and access to artifacts through a working GitHub artifact download path if evidence-content review is required.

## Paystack account eligibility — official-source check

Research date: 2026-12-21. Sources checked are Paystack official materials linked below. This verifies published general policy, not eligibility or activation of a specific owner's account.

| Question | Official published information | Conclusion / limitation |
|---|---|---|
| Can an individual in Kenya create an account? | Paystack Kenya announcement says non-registered individual business owners can use most Paystack features as “Starter Businesses”; it lists ID, proof of address and a bank account in the person's name. [Paystack Kenya launch](https://paystack.com/blog/company-news/kenya) | **Generally yes, conditional on Paystack review/activation and submitted Kenyan documents.** Not proof that a particular account has been accepted. |
| Can an individual receive settlement to their own bank? | Paystack “Getting your money” says Kenya Starter Business payout must be a personal account whose details match ID/passport; its sole-proprietorship and registered-business rows have different name requirements. [Getting your money](https://support.paystack.com/en/articles/2125314) | **Published as supported for qualifying Starter Business**, subject to account type, identity match, bank support and provider verification. “Individual” should not be casually relabeled “sole proprietor”: Paystack distinguishes account types. |
| Can customers pay by card? | Official Kenya launch lists online card acceptance (Visa, Mastercard, Amex) and current pricing describes card acceptance/fees. [Kenya launch](https://paystack.com/blog/company-news/kenya) · [Kenya pricing](https://paystack.com/ke/pricing) | **Published general capability.** Live acceptance depends on successful activation, enabled methods and risk/compliance review. |
| Can customers pay in USD and can the owner settle USD to a Kenyan bank? | Paystack says Kenya can charge/settle USD, but international payments must be enabled; USD payout requires a USD account domiciled at a Kenyan bank and review/confirmation. [International payment enablement](https://support.paystack.com/en/articles/2130690) · [Getting your money](https://support.paystack.com/en/articles/2125314) | **Conditional capability, not automatic eligibility.** A regular KES personal bank account does not meet the stated USD payout condition. The individual’s bank/account name, domiciliary USD account availability and Paystack approval remain unverified. |
| Can a Starter account sustain the intended volume? | Paystack currently publishes a Kenya Starter Business collection cap of KES 600,000 lifetime; its business-type guidance says limits vary and may require Registered Business status to lift. [Business types](https://support.paystack.com/en/articles/2128898) | **Material potential blocker.** A USD155 monthly subscription could reach the cap after a relatively small number of collected payments depending on FX and other collections. Do not assume Starter Business fits the subscription plan; owner must compare all collections against cap and ask Paystack about the appropriate account category before deciding. No upgrade is recommended or performed here. |
| Is the product category eligible for international payments? | Paystack lists certain categories as ineligible or requiring extra scrutiny; some digital-product and web-development categories require additional evidence. [International payment eligibility](https://support.paystack.com/en/articles/2127682) | The official list does not conclusively classify this particular SaaS subscription. Ask Paystack to confirm category and requirements; do not infer approval from generic Kenya capability. |

### Billing behavior cross-check

Repository docs describe the owner-approved target as USD 155/month, one mailbox, 3,000 processed emails, with allowance enforcement and fail-closed pause; see `docs/billing-usd155.md`, `docs/billing-allowance-3000.md`, and `test/processing-allowance.test.ts`. The current focused allowance tests could not execute because the native SQLite binding is unavailable in this sandbox. No charge was attempted. Before payment readiness is accepted, rerun billing/allowance tests in supported CI and confirm UI/checkout terms explicitly present USD currency, one mailbox, 3,000 allowance, hard pause and no silent overage. Provider acceptance/settlement remains separate from code behavior.

### Decisions / unresolved checks

- Owner to determine whether operating as a Paystack Starter Business is appropriate and whether the KES 600,000 lifetime limit is compatible with expected all-product collections; obtain provider confirmation for SaaS product classification.
- Owner to confirm availability and identity-name match for the required Kenyan USD-domiciled bank account if USD payout is needed; Paystack must approve account eligibility and international/USD settings.
- Qualified Kenyan tax/privacy professional review remains required for taxes, policy/DPA and customer disclosures. Nothing in this research is legal or tax advice or an approval.
- No application, account, settlement account, upgrade, agreement, sandbox charge, live charge, payment enablement, or provider contact was initiated.
