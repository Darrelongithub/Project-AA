# Optional Google Cloud Vision OCR fallback

Status: implemented in this PR, **dormant by default**. No deployment, no
credentials provisioned by this change, no live calls in tests (provider
HTTP boundary is stubbed). Paid Cloud Vision remains **disabled** until an
owner funding/collection policy is approved.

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
6. **Extraction provenance conflates vision providers.**
   `extraction_provenance.source_kind` has a CHECK list ending in
   `gemini_vision`; adding a `cloud_vision` kind would need a table rebuild
   on existing databases. This PR keeps the stored method `gemini_vision`
   for every vision-tier reading and records the actual provider in the
   result (`vision_provider`), audit trail, and the usage ledger. Splitting
   the provenance kind is a possible follow-up migration, deliberately out
   of scope here.
7. **No PDF page-image path existed for a non-generative provider.**
   `rasterizePdf` existed for local Tesseract; Cloud Vision's inline API
   takes images, not PDFs (PDF input requires GCS URIs — public document
   URLs are prohibited for this feature).

## 2. Design (smallest coherent change)

Local PDF text → local Tesseract OCR → **Tier 3: workspace-policy vision**
unchanged in position (`src/extraction/extract.ts`):

- If the workspace policy is `cloud_vision`, the workspace opted in, the
  data-sharing acknowledgement is current, a platform credential exists,
  and a free-allowance reservation succeeds → Cloud Vision
  `DOCUMENT_TEXT_DETECTION` runs. Submission is **inline base64 inside the
  encrypted request body** (one request, ≤ configured pages) — no public
  or GCS URLs. An attempted-but-failed Cloud Vision call does **not** fall
  through to generative vision; the pipeline applies the configured
  fallback action instead.
- Otherwise (not opted in) the existing generative vision tier behaves
  exactly as before.
- A successful vision reading of either provider flows through the same
  code classification, field extraction, confidence scoring and ≤74 cap
  (never auto-passes), so OCR-derived fields are validated by the same
  gates as every other tier before downstream use.

After extraction, the pipeline applies the workspace's unclear-document
action to documents that ended unreadable (`failure_kind` of `unreadable`
or `vision_unavailable`; encrypted/corrupt/oversized/empty files always
hold for review):

- **request_clearer** — selects the existing `missing_documents` reply
  template (it quotes each document's failure reason and asks for a clear
  re-send). Evidence qualification still holds the draft for staff
  approval; nothing is auto-sent. Duplicate prevention: byte-identical
  resubmissions are already deduplicated by document SHA, and if a
  clearer-copy draft is already queued for the case no second draft is
  created (`unclear_document_clearer_skipped_duplicate` audit).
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
  even if a page returned no text); `released` (HTTP 4xx definitive
  rejection, 429, or never-dispatched — billed 0; transport-level
  provider errors are reconciled against the monthly provider invoice);
  `uncertain` (timeout/network/5xx after dispatch, invalid 200 body, or a
  reservation swept after process death — billed = reserved, counted
  conservatively, **never retried automatically**). Transitions out of
  `reserved` happen exactly once; replays are no-ops.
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

- **Migration:** additive only. `cloud_vision_usage` table + indexes are
  `IF NOT EXISTS` in the existing AI schema bundle, applied by the normal
  startup `ensureSchema`. No existing table is altered; the provenance
  CHECK lists are untouched (see gap 6). A newly added platform secret key
  string (`cloud_vision_api_key`) joins the fail-closed credential store —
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
| Policy ≠ cloud_vision / no opt-in / stale ack | Cloud not attempted; existing tiers + pipeline action |
| No platform credential | Unavailable (budget); pipeline action; zero calls |
| Pool or workspace cap exhausted | Unavailable; zero calls; zero spend |
| Concurrency limit reached | Unavailable; no reservation burned |
| HTTP 200, usable text | Settled; text validated by normal extraction gates (≤74, human-held) |
| HTTP 200, empty/garbage | Settled (or uncertain if unparseable); unreadable → configured action |
| HTTP 4xx / 429 | Released (0 units); pipeline action |
| Timeout / network / 5xx | Uncertain (units counted); never retried; pipeline action |
| Still unreadable after all tiers | Request-clearer draft (held, deduplicated) or hold for review — never a silent pass |
