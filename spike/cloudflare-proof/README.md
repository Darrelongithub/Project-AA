# ARS × Cloudflare — bounded compatibility proof (NON-PRODUCTION)

**Status:** isolated spike. Not deployed, not wired to any real provider, not part of
the production build. Companion report: [`docs/cloudflare-feasibility-2026-12-18.md`](../../docs/cloudflare-feasibility-2026-12-18.md).

This directory proves (or breaks) the **smallest representative ARS flow** on a
Cloudflare-shaped stack, entirely inside the **local emulator** (wrangler/miniflare —
the real `workerd` runtime, with D1 backed by local SQLite and queues simulated
locally):

1. synthetic staff sign-in (session cookie + CSRF),
2. tenant-scoped record persisted in D1,
3. synthetic inbound-email job enqueued on a Queue,
4. deterministic processing via **production domain logic imported unchanged**,
5. one **simulated** delivery intent/result in a ledger with idempotency keys,
6. tenant-scoped display of result + usage.

No real Gmail calls, no sends, no payments, no AI spend. The delivery intent
resolves as `provider_rejected(synthetic_no_sender)` — a definitive pre-wire
refusal, mirroring how production's `MailDeliveryUnavailableError` resolves an
attempt when no sender is wired.

## Production code reused by import (unmodified)

| Module | What the spike reuses |
| --- | --- |
| `src/categorize/index.ts` | `categorizeEmail()` — deterministic category routing |
| `src/rules/workflow.ts` | `firstMatchingRule()` + `WorkflowRule` types — tenant rule evaluation |
| `src/drafting/tpl.ts` | `renderTpl()` + `DEFAULT_TEMPLATE_PARTIALS` — reply templating |
| `src/util/password.ts` | `hashPassword()` / `verifyPassword()` — scrypt hashes; passing login tests are evidence the production hash format verifies inside workerd (`nodejs_compat`) |

## Stubs and deliberate exclusions (nothing here is silently substituted)

| Area | Stub in this spike |
| --- | --- |
| Gmail polling / push | `POST /api/synthetic-inbound` (authenticated, CSRF-checked) injects a synthetic job. No `users.watch`, no Pub/Sub, no history sync. |
| Sender | None exists. Delivery intents resolve `provider_rejected(synthetic_no_sender)`. The ledger/idempotency pattern is what's proven, not Gmail delivery. |
| Attachments / OCR / PDF | Modelled as a boolean flag on the job. No bytes, no Tesseract, no pdf.js, no sharp/canvas. |
| Rules & templates | Fixed synthetic arrays in `src/worker.ts` stand in for tenant-owned DB rows. |
| Billing / payments / AI | Absent entirely. Usage table is a minimal counter, not the production credit ledger. |
| Login throttling | Not implemented (production's `LoginThrottle` is in-memory per process; a Workers port needs a durable store). |
| Sessions | 8-hour fixed expiry, DB rows; no sliding renewal, no platform-admin model. |
| Production schema | The spike schema is a minimal slice, not the production schema. No migration tooling provenance. |

## Run it

```sh
cd spike/cloudflare-proof
npm install               # own package.json; the root package.json is untouched
npm run typecheck
npm test                  # 16 tests in the local workerd emulator
```

Optional interactive run (still fully local):

```sh
npm run migrate:local
node scripts/seed-local.mjs   # synthetic users: ada/proof-pass-a-12345 (org A), baraka/proof-pass-b-12345 (org B)
npm run dev                   # http://127.0.0.1:8787
```

## What the tests prove

`test/proof.test.ts` (16 tests, all inside the emulated runtime):

- **sign-in**: production scrypt verification works; wrong password refused.
- **enqueue auth**: unauthenticated → 401; missing CSRF → 403; tenant is bound
  from the session (a body claiming another organization is ignored).
- **processing**: a synthetic submission becomes a case categorized by the
  production categorizer, matched by production rule evaluation, rendered by
  the production templating, recorded in the delivery ledger, metered once.
- **replay**: delivering the same queue message twice leaves exactly one case,
  one delivery attempt, one usage event per kind.
- **failure/retry**: a poisoned message is retried with **zero** partial rows
  (one D1 `batch()` = one atomic unit); a good message in the same batch is
  unaffected; dead letters are audit-recorded and acked, never retried.
- **tenant isolation**: org A's session gets 404 for org B's case; dashboards
  show only the session's tenant.
- **cron**: the sweep holds stale `intent_recorded` rows as `held_ambiguous`
  and is idempotent across runs.

## Deployment status

**Not deployed.** Deployment requires an owner-authorized Cloudflare account and
was out of scope for this spike (see the report's OWNER CHECK REQUIRED items).
The D1 `database_id` in `wrangler.toml` is a placeholder used only by the local
emulator.
