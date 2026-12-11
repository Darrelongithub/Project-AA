# Tenant isolation, held intake and operational guarantees

This document states the decisions behind the shared-tenant work: what the code
guarantees, what it deliberately refuses to do, and where the operational lines
sit. It is written to be checked against the code and the tests, not to be
believed on its own.

## 1. One platform, many institutions

| Concept | Where it lives | Who may change it |
| --- | --- | --- |
| Institution (tenant) | `organizations` | Platform operator (provision), the institution (name/branding/ref prefix) |
| Tenant configuration (case types, documents, rules, templates, staff) | tenant-scoped rows | That institution's `admin` |
| **Mailbox** (address, OAuth client secret, refresh token, sync state) | `organization_integrations`, PK `(organization_id, provider)` | That institution's `admin` |
| **Sender** (From name/address/reply-to) | resolved per institution from its own connection + branding | That institution |
| Documents, model key (Gemini), public origin, held mail, suspension, tenant switching | installation | `is_platform_admin` only |

There is no installation-wide mailbox. Being **organization 1** grants no
capability: the old "head-office admin" checks (Gmail credentials, the Gemini
key, tenant switching) now require `is_platform_admin` and answer `404` to
everyone else. `test/platform-console.test.ts` and
`test/two-organization-connections.test.ts` pin this.

## 2. Attribution happens before case-type routing

A fetched message is attributed to exactly one institution **before** any case
type, rule, template or reference prefix is consulted:

```
matched   — exactly one institution's inbound address was a recipient
unmatched — none matched
conflict  — more than one institution claims a recipient address
```

- `matched` → processed as that institution.
- `unmatched` → resolved only when the installation has exactly **one**
  institution; otherwise **held**.
- `conflict` → always **held** (never broken by row order).
- A connection is bound to its own institution: mail fetched by institution B is
  B's, whatever the address says. If the address belongs to another institution
  or is ambiguous, the message is held rather than handed across.
- A suspended institution's mail is skipped entirely — no case, no reply.

## 3. Held intake is operator-only

`intake_holds` rows are visible only in `/platform` → **Held mail**:
`heldAt`, sender, subject, the reason (`unmatched_address`,
`conflicting_inbound_addresses`, `address_belongs_to_another_tenant`), and the
connection that fetched it. Held mail:

- creates no case and no email row;
- appears in no customer's inbox, queue, notification or report;
- is released by the platform operator to exactly one institution, or discarded;
- when released, is fetched and processed on **that institution's next sync**,
  bound to it explicitly (`src/ingestion/holds.ts`), then marked completed;
- is idempotent: `UNIQUE (provider, message_id)` means the same message cannot be
  held twice, regardless of repeated poll passes.

## 4. Senders are per institution

`OrganizationSenderRouter` resolves a sender from the *sending* institution's own
connection; an institution with no connection gets the draft-recording sender
(delivers nothing) rather than another institution's mailbox. Every send path
sets `SendExtras.organizationId`, and delivery capability is asked per
institution (`senderDelivers`). The From address comes from that institution's
connection, not from a shared setting.

## 5. Suspension — one meaning, every path

Suspension is a platform action with data retained. It:

| Path | Effect |
| --- | --- |
| Web | sessions of that institution are purged; sign-in and every page answer the suspension page (403) |
| Intake | inbox polling skipped; any attributable mail is not processed |
| Approved sends | manual template send refused; automated sends refused (`organization_suspended`) |
| Follow-ups | ladder paused and audited, nothing sent |
| Escalation sweep | case skipped |
| Billing | **future renewal canceled at period end** |
| Data | never deleted |

**Billing decision (explicit, not incidental):** a suspended customer is never
charged again. Suspension calls `requestCancelAtPeriodEnd` in the same operation
and records it in the audit line; `runBillingSweep` also skips suspended
organizations as a second line of defence. **Reactivation does not silently
restart billing** — the customer re-enables it from Billing, so consent remains
unambiguous. `test/suspension-all-paths.test.ts` exercises every row above.

## 6. Secrets and backups

- Integration credentials are AES-256-GCM, versioned (`v1.<keyId>.<payload>`),
  keyed by `SECRETS_ENCRYPTION_KEY` which never lives in the database.
- `secrets` rows are encrypted on write by a current build; legacy plaintext rows
  are readable so an upgrade cannot lock anyone out, and
  `npm run secrets:encrypt` rewrites them (and migrates a legacy single mailbox
  into organization 1's connection).
- A database backup contains every customer document, so it is encrypted as a
  whole with a **separate** key (`BACKUP_ENCRYPTION_KEY`); plaintext backups
  require an explicit `ALLOW_UNENCRYPTED_BACKUPS=1`.
- Backups are scheduled off-site with failure alerts; see
  `docs/deploy-recipe.md` §OP-8.

## 7. A restored environment must not act

`RESTORE_DRILL=1` is a hard, process-wide guard, not a convention:

- Gmail polling and follow-up/escalation sweeps do not start;
- every sender resolves to the recording sender (nothing leaves the process);
- `runBillingSweep` returns before any provider call;
- `beginBillingCheckout` throws `restore_drill`;
- `POST /billing/paystack/webhook` answers `503`.

`scripts/restore-drill.sh` restores a real encrypted backup into a temp
directory, boots it in this mode on a loopback port, waits for `/healthz`, checks
that the guards were logged, then deletes the copy. Evidence of the last run is
recorded in `docs/production-readiness-audit-2026-12-changes.md`.

## 8. What is still unverified

Live Gmail (token exchange, fetching, sending), Paystack (checkout, renewal,
webhook) and any real deployment remain **unverified** in this development
environment: they need real credentials and a real host. Nothing in this
document should be read as evidence that they were exercised.
