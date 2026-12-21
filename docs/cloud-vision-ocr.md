# Optional Google Cloud Vision OCR fallback

Status: implemented in this PR, **dormant by default**. No deployment, no
credentials provisioned by this change, no live calls in tests (provider
HTTP boundary is stubbed). Paid Cloud Vision remains **disabled** until an
owner funding/collection policy is approved. Pre-merge review corrections
are included: explicit single-provider Tier-3 selection (no fall-through,
no provider under hold/clearer policies), generative dispatch fail-closed
pending its data-sharing approval track, correct `cloud_vision`
attribution in stored method/provenance (with migration), conservative
counting every dispatched request (incl. all HTTP 4xx) against the free
pool, and held-draft UI labelling — see
`test/cloud-vision-policy-gates.test.ts`.

## 1. Gaps found in the existing architecture (pre-implementation report)

1. **No workspace-configurable unclear-document behaviour.** When every local
   tier failed, the pipeline always did the same thing: the document was
   stored unreadable and the case held for review with a generic suggested
   reply. There was no per-workspace choice between "request a clearer
   copy", "hold for review", or "try another OCR provider", and the
   missing-documents template (which can quote the failure reason) was
   never selected for unreadable documents — the `cleanMissingCase` path
   requires high-confidence documents by construction.
2. **Unreadable kinds were indistinguishable downstream.** `ExtractionResult`
   carried only a human `failure_reason` string. Encrypted/corrupt/
   oversized files looked the same as merely-blurry scans, so a
   "request clearer copy" policy could not be applied safely (a clearer
   copy does not fix an encrypted PDF). Fixed additively with
   `failure_kind`.
3. **The only vision tier was generative AI (Gemini) behind the AI credit
   gateway.** There was no non-generative OCR provider option, and no way
   to use OCR without generative-AI enablement + prepaid AI credits. Cost
   tracking for a second provider had no home: the credit ledger is
   generative-AI-only by design.
4. **No provider data-sharing consent record existed** for any document
   provider (the generative-AI disclosure from PR #73 covers extra cost
   only and is explicitly not data-sharing consent). Cloud Vision needed
   its own versioned acknowledgement, separate from Groq/Gemini enablement.
5. **No per-provider usage reservation exists for OCR.** The Gemini vision
   path has a SHA cache + daily budget + circuit breaker
   (`BudgetedVisionAdapter`), but nothing stops two tenants (or two
   processes) from spending a shared monthly free allowance concurrently,
   and nothing reconciles "we sent it, did Google bill it?".
6. **Extraction provenance conflated vision providers (fixed in review).**
   `extraction_provenance.source_kind` had a CHECK list ending in
   `gemini_vision`, and Cloud Vision readings were initially stamped with
   method/source_kind `gemini_vision` (true provider only in
   `vision_provider`/audit/ledger) — misleading attribution for every
   consumer of the stored method. Fixed in code: `cloud_vision` is now a
   first-class `ExtractionMethod` and provenance `source_kind`, admitted on
   existing databases by a `rebuildConstraint` migration at startup
   (rows copied verbatim, append-only triggers recreated, idempotent).
   Consumers audited: `documents.extraction_method` (case page now labels
   it "Cloud Vision OCR"), provenance ledger, confidence scoring (both
   vision methods capped ≤74), rules facts/flags (score-gated at ≥75, so
   vision-tier readings of either provider remain excluded from auto-facts
   and flagged `low_confidence`), matching pass-through, and the pipeline
   routing-hint tier recomputation (now includes `cloud_vision`).
7. **No PDF page-image path existed for a non-generative provider.**
   `rasterizePdf` existed for local Tesseract; Cloud Vision's inline API
   takes images, not PDFs (PDF input requires GCS URIs — public document
   URLs are prohibited for this feature).

## 2. Design (smallest coherent change)

Local PDF text → local Tesseract OCR → **Tier 3: explicitly selected vision**
(`src/extraction/extract.ts`, selection resolved by the pipeline per
workspace in `src/pipeline/index.ts`):

- The pipeline selects **exactly one** provider (or none) per email from
  the workspace's unclear-document policy + gates, and passes only that
  provider's adapter. `extract.ts` itself fails closed: with no explicit
  `visionProvider`, no provider runs.
- Policy `cloud_vision` + opt-in + current data-sharing acknowledgement +
  platform credential configured → **Cloud Vision only**
  (`DOCUMENT_TEXT_DETECTION`, inline base64 inside the encrypted request
  body, ≤ configured pages — no public or GCS URLs). Its failure, timeout,
  or decline after selection **never falls through** to generative vision;
  the configured failure action applies instead. There are no automatic
  retries (one dispatch per document operation, guarded by the ledger's
  idempotency key).
- Policy `hold_review` or `request_clearer` → **no provider runs at all**
  (neither Cloud Vision nor generative vision). The workspace chose hold /
  clearer-copy; invoking a provider would be an unintended fallback.
- Policy `cloud_vision` with gates incomplete (not opted in, stale
  acknowledgement, no credential) → **no provider runs** (held). Generative
  vision is never substituted for a missing Cloud opt-in.
- **Generative vision** would additionally require its OWN workspace
  enablement + current extra-cost acceptance + provider/data-sharing
  approval (`generativeDispatchAllowed` in `src/ai/workspace-ai.ts`). The
  data-sharing approval mechanism has not shipped (separate pending
  disclosure track), so that predicate is fail-closed and the pipeline
  never selects generative vision today. Cloud Vision opt-in/ack never
  substitutes for it, and it is never selected under hold/clearer policies
  or after a Cloud Vision attempt. Direct `extractAttachment` callers can
  still select `"generative"` explicitly (used by tests proving the
  extract-level tier order: local OCR first, generative call last).
- A successful vision reading flows through the same code classification,
  field extraction, confidence scoring and ≤74 cap (never auto-passes), so
  OCR-derived fields are validated by the same gates as every other tier
  before downstream use. Stored method attribution follows the selected
  provider (`cloud_vision` vs `gemini_vision`), never an adapter claim.

After extraction, the pipeline applies the workspace's unclear-document
action to documents that ended unreadable (`failure_kind` of `unreadable`
or `vision_unavailable`; encrypted/corrupt/oversized/empty files always
hold for review):

- **request_clearer** — selects the existing `missing_documents` reply
  template (it quotes each document's failure reason and asks for a clear
  re-send). This is a **held draft, never an automatic send**: evidence
  qualification holds it for staff approval, and the case UI labels it
  accurately — "Clearer-copy request — draft held for approval · not sent"
  with text stating nothing has been sent to the applicant. Duplicate
  prevention: byte-identical resubmissions are already deduplicated by
  document SHA, and if a clearer-copy draft is already queued for the case
  no second draft is created (`unclear_document_clearer_skipped_duplicate`
  audit).
- **hold_review** — current behaviour, now explicit and audited
  (`unclear_document_policy_applied`).

Settings (per workspace, home-workspace admins only, CSRF, audited):
`unclear_document_policy`, `cloud_vision_failure_action`,
`cloud_vision_optin`, and the acknowledgement record
(`cloud_vision-data-sharing-v1`: version, staff id, username, timestamp;
SHA-256 of the server-owned text re-validated on submit). Default policy
is `hold_review`; Cloud Vision opt-in defaults off and is independent of
generative-AI enablement in both directions (tested).

Deployment config (env, all zero/off by default in
`loadCloudVisionConfig`): `CLOUD_VISION_FREE_MONTHLY_UNITS` (shared pool),
`CLOUD_VISION_PER_WORKSPACE_MONTHLY_UNITS`, `CLOUD_VISION_MAX_PAGES` (5),
`CLOUD_VISION_MAX_IMAGE_BYTES` (4 MiB), `CLOUD_VISION_MAX_TOTAL_BYTES`
(6 MiB), `CLOUD_VISION_TIMEOUT_MS` (20 s),
`CLOUD_VISION_RASTER_TIMEOUT_MS` (30 s), `CLOUD_VISION_MAX_CONCURRENT` (2).
All values are clamped; garbage env fails closed to disabled/defaults.

## 3. Allocation and reconciliation rule (proposal, implemented as specified)

Cloud Vision bills per **unit** (one DOCUMENT_TEXT_DETECTION feature on one
image = 1 unit; provider free tier and prices are **unverified** — the
platform owner must confirm current allowance/pricing from the provider
console before configuring any pool; this code never asserts a price).

- **Shared pool, first-come reservation.** One installation-wide monthly
  free-unit pool (`CLOUD_VISION_FREE_MONTHLY_UNITS`) is shared by all
  workspaces, with a per-workspace monthly sub-cap so one tenant cannot
  starve the rest. Reservation is a single `BEGIN IMMEDIATE` transaction
  that sweeps stale reservations, checks both caps against
  settled+uncertain (billed) plus live reserved units for the UTC calendar
  month, and inserts the reservation — no silent overage is possible.
- **Rounding:** units are whole images. A PDF page that cannot be prepared
  within byte/Page bounds is simply not submitted and not reserved for.
- **Settlement states:** `settled` (HTTP 200 — billed = images submitted,
  even if a page returned no text); `uncertain` (billed = reserved,
  counted conservatively, **never retried automatically** — timeout,
  network error, **every HTTP 4xx including 400 and 429**, 5xx, invalid
  200 body, or a reservation swept after process death); `released`
  (billed 0 — **only** when the request was provably never dispatched;
  local validation failures occur before reservation, so in the adapter
  those paths create no row at all). **Every dispatched request counts
  against the local free pool, including all HTTP 4xx responses**, unless
  official provider billing documentation proves that specific response
  is non-billable. No such proof is relied upon in this code — if the
  owner later obtains it for a specific status, that status alone may be
  reclassified `released` with the documentation cited in code and here.
  Transitions out of `reserved` happen exactly once; replays are no-ops.
- **The ledger is an application guard, not a guaranteed Google billing
  cap.** It bounds usage *originated by this installation* against the
  configured pool. Assumptions the owner must maintain: (a) the provider
  credential belongs to a **dedicated project used only by this
  installation** — usage from consoles, other apps, or other keys in the
  same project is invisible to the ledger and can exhaust or bill outside
  it; (b) provider-side free-quota counting/reset (assumed UTC calendar
  month, 1 unit per image-feature) may differ from the ledger — reconcile
  monthly against the provider billing console/invoice and treat
  differences as `uncertain` until explained; (c) **crash recovery**: a
  reservation whose process died mid-flight is swept to `uncertain`
  (counted) after `timeout + rasterTimeout + 60s` — safe direction, may
  over-count vs the provider bill, never under-counts dispatched work;
  (d) the UTC-month reset is application-side: our counters reset at UTC
  month start regardless of the provider's own reset instant, so keep the
  configured pool at or below the provider's current free allowance with
  headroom for the seam. Paid usage stays disabled, so any provider-side
  counting difference can at worst consume free allowance early — it
  cannot create spend through this code path — but external project usage
  is the owner's billing-console responsibility.
- **Idempotency:** one usage row per (workspace, SHA-256 of document
  bytes). A settled/uncertain/reserved operation is never dispatched
  twice; a `released` (provably never-dispatched) row may be reclaimed.
- **Customer charge is always zero in this PR** (`customer_charge_minor`
  is DB-CHECK-constrained to 0): zero markup, no charge for free usage,
  and pool exhaustion returns "unavailable" rather than spending
  (`CLOUD_VISION_PAID_ENABLED` is a constant `false` with no env switch).
  Attributable provider cost is recorded as `provider_cost_minor = NULL`
  until paid usage is approved and prices are verified; enabling paid
  usage later requires a schema/policy change, not a config flip.

## 4. Privacy, retention, deletion

- **What leaves the system:** page images of documents local reading
  already failed on, base64-inline over TLS to
  `vision.googleapis.com`, only for opted-in workspaces with current
  acknowledgement. No document URLs (public or GCS) are created.
- **What we store:** the usage ledger stores only hashes, counts, status
  and error codes — no document bytes, no OCR text, no API key. Extracted
  text flows into the existing document record exactly like local OCR /
  Gemini vision text, under the case's existing retention rules.
- **Logs:** operational logs carry org id, pages, units and status only;
  filenames use the existing bounded log-field helper; provider error
  bodies are never echoed (tested: key/document content cannot leak into
  thrown errors, usage rows, or log lines).
- **Provider-side retention/terms: UNVERIFIED.** Whether Google retains
  submitted images, for how long, and under what DPA/zero-retention terms
  depends on the platform owner's Cloud project configuration. This must
  be verified and recorded before a credential is configured; the
  acknowledgement text says exactly that and nothing stronger.
- **Deletion:** deleting a workspace cascades its usage rows
  (`ON DELETE CASCADE`). Turning opt-in off stops all future submissions
  immediately; previously extracted text remains part of the case record
  under normal case retention.

## 5. Migration and rollback

- **Migration:** additive, plus one guarded constraint rebuild.
  `cloud_vision_usage` table + indexes are `IF NOT EXISTS` in the existing
  AI schema bundle, applied by the normal startup migration. The
  `extraction_provenance.source_kind` CHECK is widened to admit
  `cloud_vision` via the existing `rebuildConstraint` helper
  (`provenanceCloudVisionKind`): existing rows are copied verbatim
  (append-only triggers and indexes recreated, AUTOINCREMENT high-water
  preserved), historical `gemini_vision` rows are **not** rewritten (they
  are auditable history from when Cloud readings were misattributed — the
  usage ledger/audit trail identify the true provider for that window),
  and the step is idempotent. A newly added platform secret key string
  (`cloud_vision_api_key`) joins the fail-closed credential store —
  existing rows unaffected, and old binaries simply never read it.
- **Rollback:** deploy the previous binary. The usage table and settings
  rows become inert (ignored), no data loss or corruption. **Keep live AI
  behaviour aligned with the PR #73 rollback warning**: a pre-#73 binary
  restores plaintext-key handling and predates both the workspace opt-in
  gate and this fallback — keep the deployment AI policy disabled, save no
  provider credentials and leave top-up sales off until back on a fixed
  binary (see `docs/AI-USAGE-CONTRACT.md` §12). Cloud Vision specifically
  cannot run on an old binary at all (no code path), so rollback is safe
  for this feature by construction.

## 6. Failure semantics (summary)

| Situation | Outcome |
| --- | --- |
| Policy hold_review / request_clearer | No provider runs (no Cloud, no generative); hold or held clearer draft |
| Policy cloud_vision, gates incomplete (no opt-in / stale ack / no credential) | No provider runs; held; generative never substituted |
| Pool or workspace cap exhausted | Unavailable; zero calls; zero spend; configured failure action |
| Concurrency limit reached | Unavailable; no reservation burned |
| HTTP 200, usable text | Settled; method `cloud_vision`; text validated by normal gates (≤74, human-held) |
| HTTP 200, empty/garbage | Settled (or uncertain if unparseable); unreadable → configured action; no fall-through |
| HTTP 4xx (incl. 400/429) / timeout / network / 5xx after dispatch | Uncertain — every dispatched request counted against the free pool; never retried; pipeline action |
| Provably never dispatched (local validation, before reservation) | No reservation made (nothing to release); pipeline action |
| Still unreadable after all tiers | Held clearer-copy draft (labelled "not sent", deduplicated) or hold for review — never a silent pass |
