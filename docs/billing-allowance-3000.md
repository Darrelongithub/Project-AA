# Workspace processing allowance — `workspace-processing-v1`

**Status:** owner-approved terms, recorded in [`evidence/owner-processing-allowance-2026-12-16.md`](evidence/owner-processing-allowance-2026-12-16.md). The values are enforceable limits, not a measured capacity claim. This document authorizes no hosting, provider, or other spend.

## Terms

| Meter / rule | Included allowance / behavior |
|---|---:|
| Processed email messages | 3,000 per organization per UTC calendar month, one mailbox |
| Attachments | 6,000 per organization per UTC calendar month |
| Warning | Admin-visible notice at 80% usage |
| Hard limit | Admission stops at 100%; no automatic overage |
| Rollover | 0 months |
| AI | 0 included AI calls or credits in the workspace plan; AI work requires prepaid credits under the separate AI credit ledger |
| New cases | 3,000 per UTC calendar month |
| Stored inbound attachment bytes | 10 GiB (10,737,418,240 bytes) per organization; enforced transactionally before persistence |
| Staff / mailbox connections | 5 / 1; unchanged |

Plan copy uses explicit numeric limits only.

### Meter definitions

- A **message** is one distinct `(organization, UTC month, SHA-256(organizationId:messageId))` admission slot. It is reserved immediately before pipeline work, independently of AI. A same-message retry in the same month reuses the slot; a changed attachment count for that message ID is rejected. The same Gmail message seen next month is one new monthly slot.
- **Attachments** is the attachment count on admitted messages. The count is stored with the slot and cannot change under an existing message ID. Admission checks the aggregate before inserting a slot.
- **Cases** counts newly created non-demo cases in the UTC month. Case creation and the capacity check share an immediate transaction.
- **Storage** sums persisted inbound attachment byte sizes by organization. New bytes are rejected inside the same immediate transaction as the attachment rows; an over-limit attachment is not partially stored.
- **AI** is not a subscription request quota. `monthlyAiCalls=0` means zero included AI calls; the dashboard labels this as prepaid-credit-only. The existing AI credit ledger remains authoritative: a prepaid reservation can proceed, and a request without available credit is refused by that ledger. The existing AI `chargeOn=validated_task` and `automaticOverage=false` semantics are unchanged.

## Terms governance and activation

Processing-only terms are deliberately separate from `AI_CREDIT_TERMS_JSON`: they require a retained owner-approval reference and a SHA-256 hash of the exact processing runtime JSON. They do **not** contain or imply legal/provider approvals. Each terms version is pinned in the existing installation `settings` store; reusing a version with different content fails closed. The runtime hash must match byte-for-byte.

Required environment variables:

- `BILLING_ENFORCEMENT=enforce` — the existing enforcement switch; its meaning is unchanged.
- `PROCESSING_ALLOWANCE_RUNTIME_JSON` — the exact JSON text describing the runtime contract, set on one line and kept unchanged after hashing.
- `PROCESSING_ALLOWANCE_TERMS_JSON` — the versioned terms JSON containing the runtime hash and owner evidence reference.

Example generation (Bash + Node built-ins only; replace values only with retained approval/runtime artefacts; no secret values are needed):

```sh
export BILLING_ENFORCEMENT=enforce
export OWNER_APPROVAL_REF=evidence-owner-processing-allowance-2026-12-16
export OWNER_APPROVED_AT=2026-12-16
export PROCESSING_ALLOWANCE_RUNTIME_JSON='{"version":"workspace-processing-runtime-v1","month":"UTC-calendar","slot":"organization-month-sha256","admission":"transactional-hard-limit","resume":"widen-from-exhausted-since"}'

RUNTIME_SHA256=$(printf '%s' "$PROCESSING_ALLOWANCE_RUNTIME_JSON" | node -e 'let s="";process.stdin.setEncoding("utf8");process.stdin.on("data",x=>s+=x);process.stdin.on("end",()=>process.stdout.write(require("node:crypto").createHash("sha256").update(s).digest("hex")))')
export PROCESSING_ALLOWANCE_TERMS_JSON=$(node - "$RUNTIME_SHA256" "$OWNER_APPROVED_AT" "$OWNER_APPROVAL_REF" <<'NODE'
const [runtimeSha256, approvedAt, ownerApproval] = process.argv.slice(2);
process.stdout.write(JSON.stringify({
  version: "workspace-processing-v1",
  approvedAt,
  ownerApproval,
  runtimeSha256,
  monthlyMessages: 3000,
  monthlyAttachments: 6000,
  rolloverMonths: 0,
  automaticOverage: false
}));
NODE
)
```

`approvedAt` is the approval date recorded in the retained evidence (date-only is accepted when no approval time is recorded); do not invent a timestamp. `ownerApproval` must resolve to a retained artefact. The sample runtime JSON is a public contract string, not a secret. The application validates the hash and exact terms shape on activation. Operators should retain both exact environment values in the deployment's controlled configuration record. No AI runtime JSON or AI credit terms are required to activate the processing cap.

If both processing terms variables are absent, the processing allowance remains in legacy unenforced mode and no processing slots are reserved. If only one is present or either is invalid, startup/poll admission fails closed rather than silently dropping the configured limit. With `BILLING_ENFORCEMENT` unset, existing legacy behavior is unchanged. The other plan guards retain their existing enforcement semantics.

## Exhaustion, notices, and reset/resume

- The first poll that observes 3,000 messages already used persists `processing_allowance_exhausted_since`, returns a plain-language outcome naming usage and the next reset (`YYYY-MM-01 00:00 UTC`), and does not list or fetch Gmail messages. Polls that month repeat the outcome but do not repeat the 100% notice. Per-message admission remains the race-safe backstop.
- The 80% and 100% messages are workspace-scoped records in the existing notification path, visible to admins. They use plain words, name the meter and usage, and include the UTC reset date. Each 80% meter warning is once per organization/month; the 100% notice is once per organization/month.
- An allowance denial does not park a dead letter, record a poison retry, create a case, reserve a processed claim, or mark the message processed. The original stays in Gmail. Existing old dead-letter rows that explicitly match the former allowance-denial wording are treated as retryable; oversized and other poison mail remain dead-lettered for human review.
- On the first poll after UTC month rollover, the persisted denial timestamp widens the normal lookback to `max(configured lookback, ceil(days since exhausted-since) + 1 buffer day)`. The existing Gmail listing is called with that day window; during a resume it paginates the returned window and sorts fetched messages by their own `receivedAt` timestamps oldest-first. Existing completed/claimed-message checks dedupe previously processed neighbours. A new-month admission creates one new monthly slot; a successful new-month admission then clears the old exhaustion timestamp. A process restart or database reopen retains both usage slots and denial state.
- The attachment meter's hard denial also records the denial window, so a message refused because its attachment set would cross the monthly attachment cap is reconsidered after reset.

Example proof: a message denied at `2026-11-10T12:00:00Z` and polled at `2026-12-01T00:00:00Z` produces a resume lookback of at least 22 days (20 days elapsed from Nov 10 to Nov 30 plus the day-boundary buffer; the function rounds up elapsed days and adds one). This exceeds the default 14-day window, includes the denied message, and oldest-first order lets older unprocessed mail use the next month's slots before newer arrivals.

## Rollback

Unset both `PROCESSING_ALLOWANCE_TERMS_JSON` and `PROCESSING_ALLOWANCE_RUNTIME_JSON` to return the processing meter to legacy unenforced behavior; do not delete usage rows or the persistent terms pin. Existing usage rows are harmless and remain available for audit/dashboard review. To reactivate the same terms, restore the exact pinned JSON. Any changed terms require a new version and a new owner approval record. The standard `BILLING_ENFORCEMENT` switch remains unchanged and controls all pre-existing plan guards as before.

## Test boundary

Allowance, notices, reset clocks, stored state, and Gmail listing behavior are tested with synthetic terms, fake messages, injected dates, and stub Gmail clients. Tests make no live Gmail, AI-provider, or payment-provider calls. This runbook is deployment documentation only; it does not connect a mailbox, provision hosting, or authorize spending.
