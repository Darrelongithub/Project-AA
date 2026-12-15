# Release matrix — 2026-12-12

**Candidate:** branch `arena/e3039649-project-aa`; SHA recorded at execution/review time (this file is not evidence of a merged or deployed release). Baseline: `8fa7ab63e8e4e0ce5d61e22937861b01782d0958`. No production action or live provider call was authorized or performed.

| Gate | State | Evidence / owner action |
|---|---|---|
| Signup, tenant identity and private health | Implemented; automated-tested historically | Existing merged code and historical reports; rerun full suite for candidate. |
| Mailbox lifecycle authority / billing registry agreement | Incomplete | Runtime connection and billing assignment remain separate. Invariant CLI is read-only. Do not enable paid mailbox enforcement until owner and Agent2 approve semantics. |
| Gmail profile, scope and refresh-token completeness verification | Blocked | Not established by current contract; operator/engineering must implement and verify using controlled account. |
| Durable sync leases/checkpoints and restart-safe bounded retry | Blocked | Not evidenced in current contract. |
| Delivery intent/attempt ledger and ambiguous-send review | Implemented locally; live gate still Blocked | `delivery_attempts` ledger (intent before dispatch, provider ids on acceptance, `held_ambiguous` for acceptance-unknown, human reconcile via `POST /case/:id/delivery-attempt/:attemptId/resolve`). Automated evidence: `test/delivery-ledger.test.ts` (local sandbox, no live provider). Live gate still requires controlled-account evidence (procedure step 6) and an approved reconciliation workflow for production. |
| Agent1 runtime contract integration | Pending | Exact Agent1 branch SHA/reviewed merge not supplied. |
| Agent2 metering/payment integration | Pending | Exact Agent2 SHA and measured workload evidence not supplied. |
| Full tests, typecheck, build, compiled boot on this candidate | Not run in this turn | Run in CI/release candidate and attach logs. Historical passing focused tests are not a fresh run. |
| Real Chromium signup/connection/AI/credits/payment journeys | Blocked | No authorized controlled staging accounts/browser evidence supplied. |
| Real Google provider acceptance and independent recipient receipt | Blocked | No assistant-owned throwaway account or explicit controlled-account/recipient authorization. Do not use connected Gmail. |
| Live payment eligibility/settlement | Blocked | Separate owner/Agent2 approval, payment eligibility and settlement evidence required. |
| Google OAuth publication/restricted-scope review | Blocked | Operator and Google requirements require private assessment. |
| Pricing/support/service factual surfaces | Incomplete | Public copy must use approved plan configuration; support contact/hours and escalation owner need configuration. |
| Terms/privacy/refund/DPA/retention/invoice/tax approvals | Blocked | Drafts require owner and qualified review; do not label legal text final. |
| Off-host backup/key recovery/isolated restore | Blocked pending evidence | Follow runbook; a missing destination or key is BLOCKED, never “monitoring active.” |
| Customer pilot | **NO-GO** | Resolve blockers above, obtain named owner approvals, pin exact candidate SHA and rerun evidence. |

## Required owner actions

1. Owner + Agent2: approve counting semantics and enforcement switch; specifically define incomplete credential, scope deficiency, pause/disabled, address replacement, suspension and revocation. Proposed policy (not approved): usable connected authorization counts until explicit disconnect; transient outage/suspension does not free a slot.
2. Owner: configure support contact/hours, escalation and export/closure policy; approve customer-facing plan values from configuration.
3. Qualified privacy/legal/tax reviewers: approve jurisdiction-appropriate policies, retention, invoice and tax wording.
4. Operator: configure OAuth client/canonical callback/cookies privately, Google publication requirements, backup destination/key custody and monitoring destination.
5. Agent1/Agent2: provide exact candidate branch SHAs, reviewed integrations, runtime and measured capacity/payment evidence.
6. Owner: authorize controlled staging accounts and recipients explicitly before any live-provider spend or mail send.

## Acceptance procedure (live gate; do not run without authorization)

Use an isolated staging deployment pinned to an exact candidate SHA, restore-tested backup, privately configured OAuth client/secrets, controlled accounts/recipient and automation disabled. Record evidence without credentials or message contents beyond synthetic tags.

1. Verify signup creates exactly one customer organization/admin; repeat login and confirm no duplicate or platform privilege.
2. In a real browser connect a controlled mailbox; exercise denied consent, inspect actual profile and granted scopes, and verify incomplete/reconnect behavior.
3. Send a uniquely tagged synthetic inbound message and verify it appears only in the intended workspace/case.
4. Send exactly one manual reply; record provider acceptance/Sent evidence separately from independent recipient receipt.
5. Exercise one narrowly permitted automatic template reply through the same sender; pause automation immediately and record acceptance and receipt separately.
6. Test refresh after expiry, revocation/reconnect, process restart, duplicate sync replay and ambiguous send recovery; acceptance-unknown must not cause blind resend.
7. Repeat isolation with a second controlled mailbox/workspace. If unavailable, mark that gate separately BLOCKED.

Never treat Gmail connector access, mocks, green tests, or API acceptance as proof of Project-AA OAuth, recipient delivery, or all gates passed.
