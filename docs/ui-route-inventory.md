# UI route and screen inventory

**Historical baseline:** `origin/arena/45a1d046-project-aa` at `bf22bcd1701dc8f8ec662408c9044e13bb07e716`. This snapshot predates Google signup, the tenant onboarding route and subsequent connection/readiness work; claims below have been refreshed where they no longer match the current handlers. Recheck the route contract against source before using this as a release checklist.

This inventory records the current server-rendered browser surface and the activation gaps that require Agent 1's real handlers. It is not a promise that a missing route exists. Browser UI work must preserve the routes, CSRF inputs, permissions and stored configuration listed below.

## Public entry, identity and access

| Route / surface | Existing screen or behavior | Activation gap / scope |
|---|---|---|
| `GET/POST /setup` | Single-use first-install bootstrap creates the first workspace and administrator. | Initial installation setup only; customer signup is separate. |
| `GET/POST /signup` | Public signup entry; redirects to Google identity signup when configured, otherwise unavailable. | Does not itself create a tenant; preserve distinct consent and account-claim checks. |
| `GET /auth/google/signup`, `GET /auth/google/callback` | Browser-bound Google identity signup; successful verified identity creates workspace/admin/billing/session transactionally; returning identity goes to its existing workspace. | Callback is shared with identity login and selected by OAuth state. Separate from Gmail mailbox OAuth; no domain-based tenant joining. |
| `GET/POST /login` | Username/password sign-in, rate limit, suspension messaging, one-time login CSRF. Google sign-in link appears only when OAuth is configured. | Google login accepts an existing linked staff identity; distinct from signup. |
| `GET /auth/google`, `GET /auth/google/callback` | Google identity login/link flow for existing accounts. | Identity consent does not grant Gmail mailbox scopes. |
| `POST /auth/google/link`, `POST /auth/google/unlink` | Account linking controls on Account. | Preserve CSRF and account-only scope. |
| `GET/POST /reset-password` | Redeem administrator-issued one-time reset code. | No invitation acceptance or first-password setup route exists. |
| `GET /login?msg=…` | Google and login return/error messages. | No structured public error view model/enum contract is present. |
| `POST /theme` | Theme preference action from the public or authenticated shell. | Keep existing route and CSRF behavior. |
| `GET /`, `GET /org/switch` (POST) | Overview/dashboard and admin organization switch form where permitted. | No dedicated workspace switcher route/page; switcher is in the shell when the signed-in admin has multiple allowed organizations. |

## Work surfaces

| Route / surface | Existing screen or behavior | Notes |
|---|---|---|
| `GET /cases?stage=…` | Case pipeline list and stage filters. | Keep filters, counts and links. |
| `GET /applicants` | Case queues and queue filters. | Existing primary review surface. |
| `GET /queue` | Compatibility redirect to the pending queue. | Do not remove without updating legacy links/tests. |
| `GET /case/:id` | Case detail, evidence/checklist, communications, outcome and audit/activity. | Preserve evidence and permission gates; no machine decision may become a recorded outcome. |
| `GET /case/:id/replay` | Decision/evaluation replay. | Read-only explanation; do not style it as an outcome action. |
| `GET /intake/test` | Admin-only sample intake/test preview. | Existing sample processing route; not a production send confirmation. |
| `GET /mail` | Mail list and filters. | Connection/empty/error states are currently mostly inherited from the global notice. |
| `GET /mail/thread/:tkey` | Mail thread and actions. | Preserve action route and mailbox scoping. |
| `GET /compose`, `GET /case/:id/compose` | Compose or case-bound response forms. | Send is a real handler; no UI-only send-success state may be added. |
| `POST /case/:id/delivery-attempt/:attemptId/resolve` | Reconcile an acceptance-unknown send (`resolution=accepted|rejected`). Rendered in the held-draft card or a “Send outcome unknown” card on `GET /case/:id` when a pending `delivery_attempts` row exists. | Requires the “Record outcome” permission; CSRF; one resolution per attempt; audits `delivery_attempt_reconciled`. No resend is automatic after acceptance. |
| `GET /pack/:key` | Authenticated attachment pack access. | File handling, not a general content page. |
| `GET /notifications`, dashboard `#alerts` | Notices, read-all action. | Empty state exists on dashboard. |

## Workspace configuration and administration

| Route / surface | Existing screen or behavior | Notes |
|---|---|---|
| `GET /config` | Case types, document requirements, rule/workflow editor and preview, aliases, attachment sets, configuration checklist. | Existing checklist state is based on saved records; keep editable customer terminology and avoid forcing industry defaults. |
| `GET /templates` | Reply template list/editor, starter/reset actions. | Organization-owned content; keep existing values and template actions. |
| `GET /settings` | Organization identity/branding, connections, web submissions, intake, automation, SLAs, retention, categories and related settings. | Connection section currently exposes developer credential fields in an advanced panel; the customer-facing primary action needs a simpler state contract from Agent 1. |
| `GET /staff` (`/team` redirects) | Staff accounts, role/permissions/scopes, activation, reset-code issuance. | Role-specific and permissioned. |
| `GET /account` | Profile, username, password, appearance and linked Google identity. | Staff self-service. |
| `GET /admin/security` | Tenant admin security/audit/health console. | Keep operator-only controls separate from customer admin. |
| `GET /platform` | Platform-operator-only institution, connection, billing and held-mail console. | Protected by `requirePlatformAdmin`; not a tenant Connections page. |
| `GET /billing`, `GET /admin/billing` | Workspace billing/recovery and admin billing status. | Existing billing state and recovery forms; role-gated. |
| `GET /billing/paystack/callback` | Verified billing callback return. | State is read from backend checkout attempt, not inferred from button click. |
| `/export/*.csv` | Applicants, labels, queue and audit exports. | Download routes; admin-only. |

## Cross-cutting states and explicit absences

- Authenticated shell: overview, cases, queues, mail, compose, account; admin-only billing, staff, configuration, templates, security and settings; platform link only for platform administrators.
- Connection setup/status: `Settings → Connections` is the customer-facing mailbox surface; Google identity login does not grant Gmail mailbox scopes. Its tenant page shows that organization's connection/sync state. Private CLI readiness now reports per-organization attempt/success/error health; pending/backoff is not persisted and provider authorization is not proven by stored credentials.
- Outbound state: held drafts and provider send outcomes are represented in case/mail data and audit events. A delivery-attempt ledger (`delivery_attempts`) records intent/acceptance/refusal/uncertain outcomes and exposes a held-ambiguous notice with explicit reconcile actions on the case page; there is still no complete shared `held | queued | sending | accepted | failed | uncertain` vocabulary across every screen, and reconciliation is manual (no automatic stale-attempt sweep).
- Loading/empty/validation/forbidden/not-found/server-error: empty states exist on several views; server-rendered forms have no common pending/loading affordance. Branded 404 and sanitized 500 screens exist. Some permission failures remain plain-text 403 responses.
- **Absent or incomplete:** invitation acceptance/password setup and a unified, end-to-end activation contract that includes verified provider profile/scopes and durable delivery/recovery states. `/signup`, Google signup and `/onboarding` exist, but their presence is not evidence of a live Gmail journey. Keep the remaining limitations visible; do not simulate success in the browser.
- No route-level evidence is a provider verification. Browser screenshots use synthetic data only; provider operations remain blocked without explicit authorization and configured credentials.
