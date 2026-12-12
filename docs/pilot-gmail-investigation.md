# Pilot Gmail investigation — Kilindini Clearing demo

**Date:** 2026-12-06 · **Branch:** `arena/1f4de751-project-aa` · **Base:** `8f6882b`
**Status:** code audit + synthetic evidence only. **No real Google endpoint was called, no real message was sent, no credential was handled, and no real customer data was read or written.**

This document audits two things the pilot depends on:

1. the Gmail OAuth **scope surface** the application actually requests and the mailbox mutations it can perform; and
2. the **automation gates** that keep a demo or pilot in draft-first mode with an empty auto-send allow-list, so nothing leaves unattended even if a mailbox is connected.

It also records the synthetic demo seed and the synthetic classifier harness that back the "no real data" claim.

---

## 1. Gmail scope audit

### 1.1 The requested scope set is exactly two scopes

The single place the OAuth authorize URL is built is the connect route in
`src/web/server.ts` (`GET /settings/gmail/connect`, around lines 2058–2080).
The scope parameter is a hard-coded string:

```
https://www.googleapis.com/auth/gmail.readonly
https://www.googleapis.com/auth/gmail.send
```

(`src/web/server.ts:2076-2077`; the comment at `src/web/server.ts:2068-2075`
records the same contract.)

| Scope | Granted | Used by |
| --- | --- | --- |
| `gmail.readonly` | read messages, metadata and attachments | `users.messages.list`, `users.messages.get`, `users.messages.attachments.get` |
| `gmail.send` | send messages as the mailbox owner | `users.messages.send` (new reply and stale-thread retry) |
| `gmail.modify` | **never requested** | — |

`gmail.modify` is deliberately absent. It would also grant delete, label,
move and read/unread writes on the mailbox, and this product performs none of
those operations. The code comment at `src/web/server.ts:2071-2075` states
that adding archiving or labelling would be a deliberate re-widening, not a
default.

### 1.2 Every Gmail API call the client can make

`src/ingestion/gmailClient.ts` is the only Gmail API wrapper:

| Call | Location | Purpose |
| --- | --- | --- |
| `users.messages.list` | `src/ingestion/gmailClient.ts:148` | list recent message ids (paginated, label/inbox scope) |
| `users.messages.get` (metadata) | `src/ingestion/gmailClient.ts:165` | size guard before download |
| `users.messages.get` (full) | `src/ingestion/gmailClient.ts:169` | fetch one message and its MIME parts |
| `users.messages.attachments.get` | `src/ingestion/gmailClient.ts:261` | download one attachment |
| `users.messages.send` | `src/ingestion/gmailClient.ts:397` | send the prepared reply in the original thread |
| `users.messages.send` | `src/ingestion/gmailClient.ts:412` | retry as a new message when the thread is gone |

There is no `modify`, `labels`, `history`, `settings` or `drafts` call anywhere
in `src/`. The sender is a thin wrapper over `sendReply`
(`src/ingestion/sender.ts:10-15`); the pipeline calls it only through the
`EmailSender` interface.

### 1.3 Credential storage and OAuth hardening

- The client id and mailbox address are ordinary settings; the **client secret
  and refresh token live in the organization-scoped `secrets` table**, never in
  the renderable settings bag (`src/web/server.ts:2039-2056`,
  `src/db/db.ts:397-403`).
- The authorize and callback routes both require an authenticated **admin**
  (`requireLogin`, `requireRole("admin")`; `src/web/server.ts:2058`,
  `src/web/server.ts:2085`). The callback compares the `state` parameter
  against the stored one and clears it (`src/web/server.ts:2087-2090`).
- The redirect URI is computed in one place so authorize and callback agree
  byte-for-byte (`src/web/oauth.ts:29-34`); a reverse-proxy deployment pins it
  with `gmail_public_base_url`.
- `access_type=offline` and `prompt=consent` are set so a refresh token is
  returned (`src/web/server.ts:2078-2079`).
- A disconnect route clears the connection (`src/web/server.ts:2174`), and the
  server treats `gmail_disabled=1` as "do not poll"
  (`src/cli/serve.ts:74`, `src/cli/serve.ts:90`).

### 1.4 What the pilot must still verify (real-service risk)

The code path is exercised against a local HTTP-shape sandbox, not Google.
`BUGS.md` records the open items: refresh-token behaviour, label semantics,
quota/429 handling and deliverability are unverified (ENV-4); plus-address
alias handling depends on the provider (ENV-5); a listing pass is capped at
1,000 ids and high-volume windows may need a segmented backfill (ENV-9). The
operator checklist in `BUGS.md#real-mail-pilot-unverified` is the authority
for the live run — this document does not authorize one.

---

## 2. Automation gate audit

Four independent gates must all be open before any message is auto-sent. The
demo seed opens none of them.

### 2.1 Draft-first (global switch)

- The installation default is `automation_mode = "draft"`
  (`src/config.ts:77`), seeded by `seedDefaults`.
- `Repo.automationAllowedGlobally()` is false while that setting is `draft`
  (`src/db/repo.ts:2917-2919`); `globalAutomationMode()` reports the same
  value (`src/db/repo.ts:2928-2930`).
- In the pipeline, `replyMode` is `draft` when the case type's own default is
  `draft`/`hold`, otherwise it defers to `repo.automationMode(category)`
  (`src/pipeline/index.ts:845`). A draft reply is rendered normally but
  `heldForApproval` queues it for a person and audits `automation_held`
  (`src/pipeline/index.ts:847-856`).
- The only way to change the global mode is an authenticated, CSRF-protected
  admin POST (`src/web/server.ts:2415-2420`).

### 2.2 Empty auto-send allow-list

- The allow-list is the `automation_config` table (`src/db/db.ts:90-93`). It
  starts **empty**: no rows are created by boot, setup or either demo seed.
- `Repo.automationMode(category)` returns `auto` only when the global switch
  is released **and** a row for that exact category says `auto`
  (`src/db/repo.ts:2910-2915`). Releasing the global switch alone releases
  nothing.
- The per-category switch is an authenticated, CSRF-protected admin POST
  (`src/web/server.ts:2422-2429`).
- `test/demo-clearing.test.ts` asserts the seeded demo leaves
  `globalAutomationMode() === "draft"` and `allAutomationConfig() === []`.

### 2.3 Green-only (a non-Green case is never auto-sent)

- The pure gate in `src/gate/index.ts` returns `auto_send` only for a Green
  verdict with a watcher that ran and found nothing off; Orange and Red always
  return `human_queue` (`src/gate/index.ts:48-65`). A Green verdict with no
  watcher run is also refused (`src/gate/index.ts:56-58`).
- The pipeline's `fullyQualified` requires Green **and** no active blocking
  flags **and** all documents at/above the auto-pass score **and** no watcher
  flag (`src/pipeline/index.ts:700-702`). `heldForQualification` then holds the
  reply whenever the verdict is not Green, the evidence gate is on and the
  case is not fully qualified, there are blocking flags, any document is below
  the floor, or the watcher flagged (`src/pipeline/index.ts:865-884`).
- `evidence_gate = 0` cannot waive the Green requirement: the
  `finalStatus !== "Green"` term is unconditional
  (`src/pipeline/index.ts:866`). A `send` response rule likewise cannot waive
  it — `ruleHoldsReply` and the evidence gate are checked before the send
  branch (`src/pipeline/index.ts:999-1002`).
- The watcher can only downgrade Green → Red (`src/pipeline/index.ts:626-646`);
  it never upgrades.

### 2.4 Confidence floor 0.70 (untouched)

- `CLASSIFIER_MIN_CONFIDENCE = 0.7` (`src/categorize/index.ts:63`). A model
  label below it is treated as a guess and held for a person
  (`src/pipeline/index.ts:157-160`, `src/pipeline/index.ts:674-683`).
- The real-label harness uses the same constant as its
  `highConfidenceWrongFloor` (`scripts/eval-classifier.ts:33-42`) and its
  `isHumanBound` check refuses a label that is off-allow-list, a fallback, or
  below the floor (`scripts/eval-classifier.ts:190-193`).
- The synthetic harness imports the constant and never redefines it
  (`src/eval/synthetic.ts:28-33`). No change in this work touched the value.

### 2.5 No-delivery is not a silent success

If no delivering sender is connected, the pipeline writes a queued outbox row
and audits `email_not_delivered`; it writes **no** outbound-email row and **no**
auto-sent record (`src/pipeline/index.ts:1032-1048`). A send failure is
caught, dead-lettered to the human queue and audited as `send_failed`
(`src/pipeline/index.ts:1050-1068`).

---

## 3. The Kilindini Clearing demo seed

`npm run seed:demo-clearing` (`src/cli/seedDemoClearing.ts`,
`src/db/demoClearing.ts`) is optional and idempotent. It creates one
organization, `Kilindini Clearing Ltd` (prefix `KCL`), alongside the existing
tenants and never reads, copies or edits their rows.

| Piece | Count | Where |
| --- | --- | --- |
| Case types | 4 — `IMPORT`, `EXPORT`, `TRANSIT`, `ENQUIRY` | `src/db/demoClearing.ts:79` |
| Document matrix | 5 slots per case type (bill of lading, commercial invoice, packing list, certificate of origin, customs declaration) | `src/db/demoClearing.ts:51-58` |
| Templates | 7 — 4 case-type + 3 organization-wide | `src/db/demoClearing.ts:243` |
| Inbound aliases | 4 (`imports@`, `exports@`, `transit@`, `enquiries@…example.test`) | `src/db/demoClearing.ts:299` |
| Synthetic emails + PDFs | 40 email rows, each with one generated PDF | `src/db/demoClearing.ts:376`, `src/db/demoClearing.ts:433` |

Safety properties, pinned by `test/demo-clearing.test.ts`:

- **Idempotent.** A second run reports `already present`, seeds 0 messages and
  skips the 40 existing ones; existing case types, templates, aliases and
  messages are never overwritten.
- **Isolated.** A full snapshot of Organization #1's case types, document
  definitions, templates, workflow rules, settings and secrets is byte-identical
  before and after seeding.
- **Draft-first intact.** Every seeded case type has
  `default_reply_action = "draft"` and `evidence_gate = 1`
  (`src/db/demoClearing.ts:460-461`); the seeded response rule is
  `reply_action: "draft"` (`src/db/demoClearing.ts:479`).
- **No credentials, no real data.** All addresses are on reserved `.test`
  domains; no `gmail_*` setting and no Gmail/Gemini secret is written; the only
  secret is the per-organization webhook ingest key that `createOrganization`
  always issues. PDFs are generated locally with `pdfkit`
  (`src/simulation/pdfFactory.ts`) and their text says so.

---

## 4. Synthetic classifier evaluation harness

`npm run eval:synthetic` (`scripts/eval-synthetic.ts`,
`src/eval/synthetic.ts`) is a **regression** harness over a synthetic corpus,
not evidence about real mail. It loads the committed frozen v1 fixture at
`src/eval/fixtures/classifier-calibration-v1.json` rather than regenerating
examples during evaluation; its pinned SHA-256 is
`fc8540385f4e12231727b8db9b79247c1865d689932e24c37bde373e44232cd3`.

- 100 deterministic messages, 30 held out (`SYNTHETIC_TOTAL`,
  `SYNTHETIC_HOLDOUT`; `src/eval/synthetic.ts:22-23`). The holdout is every
  10th message starting at index 0/1/2, so it is interleaved across all eight
  categories rather than one category.
- The product's deterministic keyword matcher labels each message; the report
  gives holdout accuracy, full-corpus accuracy and auto-send precision over the
  candidate allow-list (`general_enquiry`, `fee_enquiry`, `missing_document`,
  `follow_up`).
- Bars: holdout accuracy ≥ 90%, auto-send precision ≥ 95%
  (`src/eval/synthetic.ts:28-33`). The CLI exits non-zero if either bar fails or
  any message is misclassified.
- The 0.70 floor is the product constant, imported
  (`src/eval/synthetic.ts:32`); the harness never writes a database, never
  contacts Gmail/Gemini and never changes the product allow-list.
- `test/eval-synthetic.test.ts` pins the corpus size, the honest split, both
  bars, the floor value and the product's auto-send rule (allow-list + source +
  floor). It also proves the harness fails loudly on a corrupted corpus.

Current synthetic result: **100/100 full-corpus, 30/30 holdout (100%), 18/18
auto-send (100%)**. Real categories may only be allow-listed after real
labelled mail clears the bars in `scripts/eval-classifier.ts` and an
administrator acts; until then the allow-list stays empty.

---

## 5. Verification

Run from the repository root:

```bash
npm run typecheck
npm test
npm run eval:synthetic
DB_PATH=/tmp/throwaway.sqlite npm run seed:demo-clearing   # throwaway database
```

On this worktree: `npm run typecheck` clean; the full suite passes (100 files,
859 tests + 1 environment-gated skip, plus the new `demo-clearing` and
`eval-synthetic` files); `npm run eval:synthetic` prints both bars MET and
exits 0; `npm run seed:demo-clearing` against a throwaway `DB_PATH` creates the
4 case types, 5-slot matrix, 7 templates, 4 aliases and 40 email+PDF pairs, and
a second run adds nothing.

`npm audit --omit=dev` remains the production audit gate; no production
dependency changed.

---

## 6. Residual risks / follow-ups

- The live Gmail path is still unverified against Google: refresh-token
  renewal, label semantics, quota/429 and deliverability (ENV-4). The pilot
  checklist in `BUGS.md#real-mail-pilot-unverified` governs any real run.
- Plus-address alias routing depends on provider behaviour (ENV-5); an
  unmatched or ambiguous alias must stay human-routed.
- A single listing pass is capped at 1,000 message ids; a high-volume pilot
  mailbox may need a segmented backfill (ENV-9).
- The synthetic harness proves the deterministic matcher on a distribution we
  wrote. It is not a substitute for the real-label harness, and it does not
  change the empty allow-list.
