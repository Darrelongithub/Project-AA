# UI route and screen inventory

**Baseline reviewed before presentation changes:** `origin/arena/45a1d046-project-aa` at `bf22bcd1701dc8f8ec662408c9044e13bb07e716` (fast-forwarded onto the active Arena branch before UI work). Public `main` was still `4e4c954eddef47114ccab7bba97d451bce14d42f` when fetched. No `IMPLEMENTATION-DESIGN.md` or `docs/activation-email-contract.md` exists in that fetched tree. The latest implementation branch includes the platform console and per-organization mailbox/backend changes.

This inventory records the current server-rendered browser surface and the activation gaps that require Agent 1's real handlers. It is not a promise that a missing route exists. Browser UI work must preserve the routes, CSRF inputs, permissions and stored configuration listed below.

## Public entry, identity and access

| Route / surface | Existing screen or behavior | Activation gap / scope |
|---|---|---|
| `GET/POST /setup` | Single-use first-install bootstrap creates the first workspace and administrator; it is not a customer signup flow. | Keep explicitly labeled as initial installation setup. No self-service `/signup` or tenant-creation route exists. |
| `GET/POST /login` | Username/password sign-in, rate limit, suspension messaging, one-time login CSRF. Google sign-in link appears only when OAuth is configured. | Keep distinct from workspace creation. Google login only accepts an already linked staff account. |
| `GET /auth/google`, `GET /auth/google/callback` | Google identity login/link flow; callback redirects sanitized user-facing messages to login/account. | Existing identity consent is separate from Gmail mailbox authorization. No Google signup/create-workspace state exists. |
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
- Connection setup/status: `Settings → Connections` is currently the customer-facing mailbox surface; Google identity login does not grant Gmail mailbox scopes. The backend currently exposes token/config/sync/error facts, but the requested unified activation status/error contract is absent.
- Outbound state: held drafts and provider send outcomes are represented in case/mail data and audit events; a complete shared `held | queued | sending | accepted | failed | uncertain` UI contract with safe recovery actions is absent.
- Loading/empty/validation/forbidden/not-found/server-error: empty states exist on several views; server-rendered forms have no common pending/loading affordance. Branded 404 and sanitized 500 screens exist. Some permission failures remain plain-text 403 responses.
- **Absent:** customer self-service signup, create-workspace-after-Google, accept-invitation/password setup, customer onboarding route, and a structured activation contract. Do not simulate these with client-side success screens. Agent 1 must supply the routes, permissions, view models, states and safe errors before wiring them.
- No route-level evidence is a provider verification. Browser screenshots use synthetic data only; provider operations remain blocked without explicit authorization and configured credentials.
