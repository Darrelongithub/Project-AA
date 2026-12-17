# Availability, support, and incident procedures

**Owner-approved operating requirements (D1, D7, D8).** This is an operational procedure, not a service-level agreement, legal opinion, or guarantee that an implementation or external deployment control is available. No uptime percentage or resolution-time guarantee is made here.

## Status labels

- **IMPLEMENTED TODAY** means the repository contains the described application behavior. It does not prove that production credentials, staffing, alert delivery, hosting, or provider access are configured.
- **DEPLOYMENT-PENDING** means an owner/operator must configure or provide the capability outside the application, or the application does not currently provide the stated function. Do not tell a customer that it is active until verified in the actual deployment.

## 1. Support and privacy requests

**Contact:** [darrelochimi@gmail.com](mailto:darrelochimi@gmail.com)

### Procedure

1. **IMPLEMENTED TODAY — contact address in this procedure.** Receive support, privacy, data-access, correction, export, or deletion requests at the email above. The address is a contact route; the application does not create or track a support ticket from it.
2. **DEPLOYMENT-PENDING — human-operated acknowledgement target.** Acknowledge each support or privacy request within **2 business days**. This is an acknowledgement target only, not a promise to investigate or resolve within that period. Record the receipt date, acknowledge date, request category, responsible owner, and next update in a restricted operator record. Do not put secrets or case contents in an incident/support subject line.
3. **DEPLOYMENT-PENDING — verify identity and authority before action.** Before any personal-data disclosure, export, or deletion, verify the requester’s identity and their authority to act for the relevant person/controller using the approved privacy process. A logged-in account or an administrator role by itself is not sufficient evidence for an external data-subject request. If identity, scope, or authority is uncertain, do not disclose, export, or delete; ask for the minimum further evidence through a safe channel and escalate to the privacy owner.
4. **DEPLOYMENT-PENDING — verified-request completion aim.** Once a request is verified and scoped, aim to complete it within **30 calendar days**. This is a target, not a legal deadline extension or guaranteed completion time. Track blockers and updates; apply any shorter or otherwise controlling legal deadline instead.
5. For a request involving multiple workspaces or a controller/processor question, identify the relevant controller and data boundary before action. Keep evidence of verification, scope, decisions, completion, and any lawful refusal or limitation in restricted records.

**Implementation boundary:** the app has authenticated, role-restricted workspace export routes, including `/export/workspace.json` (`src/web/server.ts`), but those routes are not an identity-verification workflow for external privacy requests. The repository does not implement the acknowledgement/completion timers or an external privacy-request case-management system.

## 2. Personal-data breach response

### Procedure

1. **IMPLEMENTED TODAY — partial containment controls only.** The application supports disconnecting a tenant mailbox and suspending a workspace, and the operational runbook already directs operators to disable affected intake/automation, preserve evidence, and restrict access (`docs/saas-operations-runbook.md`, §7; `src/web/server.ts`; `src/ingestion/connections.ts`). Disconnect removes local mailbox credentials; workspace suspension stops tenant service and signs out staff. These controls are scoped and are not a universal incident kill switch.
2. **DEPLOYMENT-PENDING — immediate human incident response.** On a suspected exposure, credential compromise, unintended disclosure, or loss of availability/integrity, notify the security/privacy owner and incident lead. Contain the affected path: disconnect the affected organization’s mailbox in Settings → Connections where available, and revoke a compromised Google grant with Google; or suspend the affected workspace using the platform control if broader tenant containment is needed. Stop affected workers/automation or isolate the service at the deployment layer; restrict operator and account access as needed. Verify containment rather than assuming a control succeeded. Do not disable unrelated tenants without incident-lead approval.
3. **IMPLEMENTED TODAY — preserve available evidence.** Preserve relevant restricted logs, audit entries, provider event/reference data, timestamps, configuration/release identifiers, and database/backup evidence. Do not overwrite or restore over the affected live database until evidence and recovery decisions are made. The app records some sync, processing, and security audit events; this is not a complete forensic logging service.
4. **DEPLOYMENT-PENDING — breach determination and controller notice.** The privacy/security owner determines whether a personal-data breach is confirmed, identifies affected customer controllers and the facts that can safely be shared, and coordinates legal advice. Target initial notification to affected customer controllers **within 24 hours of awareness of a confirmed breach**. Send updates as material facts become available. This is an owner-approved target; applicable statutory/legal deadlines and required content govern and may be shorter. Do not wait for the target if law requires earlier notice.
5. **IMPLEMENTED TODAY — safe incident-reporting boundary.** Keep secrets, credentials, tokens, personal data, and case content out of incident reports, logs, email subjects, and general support communications. Share only the minimum facts needed with authorized recipients through a restricted channel. The application’s audit/log paths are not a safe place to paste secrets or case content (`docs/saas-operations-runbook.md`, §7).
6. **DEPLOYMENT-PENDING — follow-up.** Record the incident timeline, containment, affected parties/data, notification decisions and timestamps, recovery actions, and corrective work in restricted records. Resume intake/automation only after the incident lead confirms containment, data integrity, and a safe restart/reconciliation plan.

**Implementation boundary:** there is no demonstrated universal incident switch, forensic evidence vault, breach-notification workflow, or automated controller-notice timer. Per-mailbox controls exist, but containment across Gmail, API/web intake, AI, scheduled jobs, and outgoing actions requires deployment-specific operator steps and rehearsal.

## 3. Availability, outage communication, and critical-problem reporting

### What customers can expect

- **IMPLEMENTED TODAY — in-app notices for selected events.** The app has tenant-scoped in-app notifications, including some Gmail sync failures, parked mail, and case/workflow review events (`src/db/repo.ts`, `src/ingestion/index.ts`, `src/web/server.ts`). They appear in the workspace notification UI. These are event-driven notices, not an operator broadcast or a guaranteed real-time alert.
- **DEPLOYMENT-PENDING — outage updates.** There is no public status page or application-wide outage announcement/broadcast function. Until one is separately deployed, use the support email above for customer outage updates and use existing in-app notices only where the application actually generates/displays a relevant notice. Do not claim that all affected users were notified in-app. If the app is unavailable, email is the interim customer channel.
- **DEPLOYMENT-PENDING — external availability monitoring.** `/healthz` returns a minimal `{ok:true}` response and is not a readiness or integration check (`src/web/server.ts`). The repository does not provide an external uptime monitor, on-call pager, or a configured status page. An operator must arrange host/process supervision and external monitoring/alert delivery before relying on unattended service. No availability percentage is promised.

### Outage procedure

1. **DEPLOYMENT-PENDING.** When an operator or customer reports an outage, record when it was first observed, affected workspace(s), affected function(s), and a safe contact route. Do not infer platform-wide health from `/healthz` alone.
2. **IMPLEMENTED TODAY.** For a controlled private operator check, use the existing runbook’s readiness procedure (`npm run readiness`) and inspect the relevant tenant’s connection state/error in Settings. `/healthz` is only a minimal liveness response. Do not expose readiness output publicly (`docs/saas-operations-runbook.md`, §§2–3, 7).
3. **DEPLOYMENT-PENDING.** Send an initial concise update to affected customer controllers by support email when an outage is confirmed; describe known scope, work-around if verified, and when the next update is expected. Use the same channel for updates and recovery notice. Do not invent an ETA. Record delivery attempts and failed email delivery; if the application is down, do not claim its in-app notice was delivered.
4. **DEPLOYMENT-PENDING.** Escalate host, database, provider, security, and data-integrity issues to the named incident/technical owner. Restore service only after the owner verifies the cause, safe restart/restore plan, and any queued-work reconciliation. Keep pending cases and source mail intact (see §7).

### Critical-problem reports

**DEPLOYMENT-PENDING — human escalation by email.** Send critical problems to [darrelochimi@gmail.com](mailto:darrelochimi@gmail.com) with the subject beginning **`URGENT`** (for example, `URGENT — workspace intake unavailable`). Include only a short, non-sensitive summary, affected function/workspace identifier where safe, first-observed time and a reply contact. Never include passwords, tokens, secrets, applicant data, or case contents. This subject convention is an owner-approved routing aid, not an automated pager or guaranteed response time. If email itself is unavailable, use the separately documented deployment/owner contact; no alternate emergency channel is configured by this repository.

## 4. Gmail intake failures and failed-job recovery

### Detect and triage a failed Gmail pass

1. **IMPLEMENTED TODAY.** Each connected organization is polled independently. Normal automatic polling runs on the server’s minute schedule; an error for one connection is logged and recorded without intentionally stopping other organizations (`src/cli/serve.ts`, `src/ingestion/connections.ts`). The Connections screen shows the last successful sync and any last sync error; a failed sync is also reported to that organization’s staff as an in-app notice in relevant failure paths (`src/web/pages.ts`, `src/ingestion/index.ts`).
2. **IMPLEMENTED TODAY.** For the affected tenant, an administrator should open Settings → Connections, read the displayed last error/status, and use **Test connection** or **Sync now** after fixing a confirmed configuration/authentication issue. For revoked/expired Google authorization, reconnect/verify that organization’s mailbox; do not treat a saved but unverified connection as connected (`src/web/server.ts`, `src/web/pages.ts`). A manual sync already in progress is reported as skipped; wait for it to finish before trying again.
3. **IMPLEMENTED TODAY.** If a message repeatedly fails fetching/processing, it is parked after the configured dead-letter attempt threshold (default **5**; `src/db/repo.ts`). Oversized mail is parked immediately. Administrators can review **Configuration → Requirements → Parked mail**. **Retry** clears that tenant’s parked state and queues the message for the next sync; first fix the cause, then allow the next poll or select **Sync now**. **Drop** removes the parked item and means it will not be retried by the app; use only after an authorized decision that dropping is appropriate (`src/web/pages.ts`, `src/web/server.ts`).
4. **IMPLEMENTED TODAY.** A normal sync is idempotent for already-processed message IDs and leaves the source messages in Gmail; processing does not intentionally delete source mail. Review pending cases and the parked-mail queue after recovery. Keep the database and evidence intact during outage recovery.

### Lookback and exact backfill procedure

- **IMPLEMENTED TODAY.** Automatic sync defaults to a **14-day** lookback, configurable per organization and clamped to 1–365 days (`src/ingestion/sync.ts`). Gmail searches All Mail (excluding sent, spam, and trash unless a narrower label is configured) (`src/ingestion/gmailClient.ts`).
- **IMPLEMENTED TODAY — exact supported operator action.** To retrieve older mail, sign in as that workspace’s administrator, open **Settings → Connections**, choose **30 days**, **90 days**, or **365 days** in the **Pull older mail** selector, then click **Pull older mail**. This submits the existing `/settings/gmail/backfill` form with a `days` value of `30`, `90`, or `365`. There is **no documented CLI backfill command**; do not substitute an invented shell command or call the route manually.
- **IMPLEMENTED TODAY — bounded scan.** Gmail listing defaults to at most 10 pages × 100 messages (up to 1,000 IDs in a pass); the one-off backfill uses that normal listing bound. A very high-volume mailbox may have more relevant mail than one pass scans. Do not represent a successful button result as proof that every historical message was fetched. Escalate a suspected >1,000-message window to support/engineering for a controlled recovery plan; do not improvise undocumented API/CLI commands (`src/ingestion/gmailClient.ts`, `src/ingestion/index.ts`, `docs/saas-operations-runbook.md`).
- **DEPLOYMENT-PENDING.** There is no external monitor that guarantees a failed poll or stale connection is seen by an operator. In-app error notices and private application logs are not a staffed alerting service.

## 5. AI-provider unavailability

1. **IMPLEMENTED TODAY.** The AI gateway uses an approved configured provider and may use a configured fallback for provider-unavailable/rate-limited outcomes when the task policy allows it (`src/ai/gateway.ts`). Do not change provider, model, limits, or policy outside the approved deployment process.
2. **IMPLEMENTED TODAY.** If the provider returns unavailable/rate-limited, the direct AI operation may finish as `no_result`; a dispatched timeout or ambiguous outcome is recorded as `uncertain`. These are not equivalent to a completed result. Existing deterministic rules/manual review remain the safe path; staff must review the underlying case rather than treat missing AI output as approval, rejection, or completed work.
3. **IMPLEMENTED TODAY — deferred work is conditional, not an outage promise.** Some work can be queued when a pre-dispatch budget/credit gate holds it. The queue stores authenticated encrypted input with retention limits; when enabled and a provider adapter is present, the in-process deferred worker runs periodically (default 30 seconds). A temporary provider failure during replay can instead move a job to `needs_review`; a dispatched uncertain operation is not blindly re-dispatched (`src/ai/gateway.ts`, `src/ai/deferred.ts`, `src/cli/serve.ts`). Do not promise that every failed AI request will queue or automatically recover.
4. **IMPLEMENTED TODAY.** A workspace administrator can inspect recent operations and queue state in **AI usage** (`/ai-usage`). For uncertain operations, do not manually retry a potentially dispatched operation just to clear an error. The repository has reconciliation logic but no workspace-facing AI reconciliation action; escalate to the authorized operator to verify provider outcome and reconcile using the supported internal path before any new attempt. AI-generated reply drafts remain drafts for human review, not automatically sent mail.
5. **DEPLOYMENT-PENDING.** The repository does not provide a staffed AI-provider incident alert or external provider-availability monitor. Escalate an ongoing provider outage using the critical-problem email convention in §3.

## 6. Failed jobs and safe recovery summary

| Failure | IMPLEMENTED TODAY action | Do not do |
| --- | --- | --- |
| Gmail connection/auth error | Check tenant’s Settings → Connections error; repair/reconnect/verify; **Sync now**. | Do not assume the sync ran because a request was submitted or `/healthz` is green. |
| Repeated/oversized inbound message | Review Configuration → Requirements → Parked mail; fix cause, then **Retry**; verify next sync and resulting case. | Do not press **Drop** as a retry; it discards the app’s retry record. |
| Mail older than lookback | Use Settings → Connections → **Pull older mail** with 30/90/365 days. | Do not invent an undocumented command or claim a large window was fully enumerated. |
| AI `no_result` | Use deterministic/manual case review; inspect `/ai-usage`. | Do not treat no result as an answer or assume automatic replay. |
| AI `uncertain` / dispatched operation | Check provider outcome and use the supported reconciliation process before any new attempt. | Do not blindly resend/redispatch; duplicate external work or charging may result. |
| App/database outage | Preserve live DB and backups; incident lead chooses restart/restore and validates reconciliation. | Do not overwrite production state or delete pending/source records to make a queue appear empty. |

## 7. Preserve pending cases during downtime

1. **IMPLEMENTED TODAY.** Existing cases and queued work are stored in the application database; incoming Gmail messages remain in the source mailbox because intake reads rather than deletes them. The app’s message claim/idempotency records help avoid duplicate processing after restart (`src/ingestion/index.ts`, `src/db/repo.ts`).
2. **DEPLOYMENT-PENDING.** During downtime, preserve the configured live database, its storage volume, and the source mailbox. Do not recreate the workspace, replace its database with an older backup, purge parked mail, or disconnect/delete data as a shortcut. Restrict access and record any operator action.
3. **IMPLEMENTED TODAY.** After service is restored, inspect existing open/pending cases, review sync errors and parked mail, then run **Sync now** for the affected organization. If the interruption exceeds the configured lookback or older mail is missing, use the exact backfill workflow in §4. Normal sync/backfill is bounded to at most 1,000 listed message IDs per pass; see its limit before declaring recovery complete.
4. **DEPLOYMENT-PENDING.** Before restoring a backup, follow the restore/side-effect controls in `docs/saas-operations-runbook.md` §5. The incident lead must decide how to reconcile mail, pending AI operations, outbound delivery attempts, billing/webhooks, and any writes since that backup. Do not replay uncertain sends or AI provider operations without checking whether the provider already accepted them.

## 8. Known gaps and owner-policy/code differences

The approved response targets and notification duties above are procedures, not timers enforced by the application. As of this document:

- Support email, two-business-day acknowledgement, 30-calendar-day completion aim, identity/authority verification, and 24-hour confirmed-breach notification are not implemented as application workflows or automated deadlines.
- `/healthz` is minimal; there is no public status page, external uptime monitor, or repository-configured on-call/paging channel. Do not claim one exists or publish an uptime percentage.
- In-app notifications exist, but there is no general outage broadcast feature; outage communication must use support email and only the relevant in-app notices the app actually generates.
- The app’s export routes enforce authenticated administrator access, not the owner-approved independent verification of an external requester’s identity and authority. The manual verification gate in §1 must be applied before any disclosure/export/deletion.
- Mailbox disconnect and workspace suspension are not a one-step global containment switch. API/web intake, AI, background jobs, outbound email, and persistent storage need deployment-specific containment and recovery steps.
- AI queueing is limited to certain eligible pre-dispatch holds; provider failure after dispatch may become `no_result` or `uncertain`/`needs_review`, not an automatically retried queued job.
- Gmail retries/backfill are bounded by message listing pagination. The successful UI action does not guarantee a complete historical scan when a window has more than 1,000 relevant messages.
