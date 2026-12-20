# UI REDESIGN PASS (desktop) - changes and bugs found

## What changed
- NEW `src/web/design.ts`: one design layer, loaded after the base stylesheet and before the tenant brand variables (organization colours still drive every accent). `src/web/views.ts`: loads it, adds nav tooltips, sentence-case "Workspace", moves org-switcher inline styles to CSS.
- Look: neutral paper and ink, hairline rules, flat cards (no hover lift), sentence-case labels instead of tracked all-caps, Geist Mono (already bundled) for references and figures, ledger-style tables, quieter badges, single control height/radius.
- Dashboard tiles and stage gauges became ruled cells instead of cards inside cards; their wrapper cards lost their frame.
- Motion: cross-page View Transition (sidebar stays put), animated sidebar active marker, command palette and toast transitions, animated `<details>`, button progress state while a form submits. Nothing loops. `prefers-reduced-motion` disables all of it.

## Bugs found and fixed (each verified in the browser or by a test)
1. Sidebar was ~470px taller than a 900px window: Settings, Security, Account, user chip and Sign out were below the fold. Now fits; footer is pinned.
2. Brand subtitle ("CASE OPERATIONS WORKSPACE") was clipped.
3. Queue/case rows turned fully orange (background and text): `.case-row` reuses the `b-orange` badge class. Fixed.
4. Queue table: "Open" button was cut off the right edge and refs wrapped onto three lines.
5. Every card lifted on hover and focused inputs shifted 1px, moving controls under the cursor while editing. Removed.
6. Page and sidebar entrance animations replayed on every navigation; logo had an infinite hover animation. Removed.
7. Case page action column stuck 84px from the top with a hidden inner scroll; offsets corrected.
8. My own regression, caught by `test/responsive.test.ts` and the audit: overflow on case and platform pages. Fixed before shipping.

## Found, not changed
- `/ai-usage` returns a bare 403 when an admin has switched to another organization (tenant protection, by design); the sidebar still lists the link.
- Mobile layout was out of scope for this pass. Fields on `/templates` and `/settings` clip at 390px.
- `/cases` has a 4-8px clipped `.sub` text inside its stage tiles.

## Verification
- `npm run typecheck` and `npm run build`: clean.
- Full test suite, 8 shards: 1,389 tests, 0 failures.
- Desktop audit of 17 pages at 1440px: no horizontal overflow, no console errors (except the deliberate /ai-usage 403).

## Integration into main (2026-12-20)
Integrated as a presentation layer only, onto the current main-line code (which
also carries the pre-trial browsing, discount/usage and Gmail backup-alert work):
- Adopted directly: `src/web/design.ts` (new) and the four corresponding hunks in
  `src/web/views.ts`. The snapshot was diffed file-by-file against main first:
  apart from these files, `WHAT_CHANGED.md` and a stray root `eng.traineddata`
  (OCR data, already shipped gzipped under `tessdata/` — not integrated), the
  snapshot was identical to main, so no backend, API, routing, auth, state or
  database code changed and no dependency was added or altered.
- The design layer loads after the base stylesheet and before the per-tenant
  brand variables, so organization colours still drive every accent; nav
  descriptions stay in the DOM (hidden visually, exposed as title tooltips).
- Verified after integration: typecheck and production build clean; full suite
  159 files / 1,425 passed / 4 skipped (known local Chromium skips; browser
  tests execute in CI); new `test/design-layer.test.ts` (10 tests) pins CSS
  order, the busy-state script and the case-row fix; live HTTP checks against a
  mock-mode dev server: login, 16 key pages at 200, theme and staff-create form
  submissions persist across sessions, Geist Mono asset serves.
- Not verified in this sandbox (no browser binary): visual layout/overflow and
  animation behaviour — covered by the CI browser tests, not by local evidence.

### Follow-up fixes (2026-12-20, commit `b7b3547`)
The three "found, not changed" items above are now fixed:
- `/ai-usage` while switched to another organization renders an explanatory
  page (still 403, tenant protection unchanged) instead of a bare `Forbidden`,
  and the sidebar/palette no longer link to it in that context.
- `/templates` editor/preview split is now a `.tpl-split` class collapsing to
  one column below 900px; at ≤700px form fields stack full-width
  (`.formrow`/`.field` min-widths dropped) — `/templates` and `/settings`
  fields no longer clip at 390px.
- `/cases` gauge captions: `.g-ring` now uses `aspect-ratio: 200/170` and
  `width: min(180px, 100%)` instead of a fixed 180×150 box that clipped the
  153px-tall SVG render.

---

# WHAT CHANGED

Summary of work done on Project-AA in this redesign / simplification pass.

---

## 1. UI redesign (light-first, no AI-slop look)

**Files:** `src/web/views.ts`, `test/light-mode.test.ts`

- **Light mode is the default** (dark still available via toggle).
- **Instrument Serif removed** — entire UI uses **Manrope** only.
- **Purple theme kept** and refined for light paper backgrounds.
- Heavy **3D beveled card shadows removed**; replaced with soft modern shadows.
- Improved **home mast** for light mode (no stuck dark control-room block).
- Stronger **case headers**, **lifecycle stepper**, **gauges**, and **tables**.
- Design tokens cleaned so light text never vanishes on paper.

---

## 2. University language purged

**Files:** `src/db/seed.ts`, `src/web/pages.ts`, `src/web/server.ts`, `src/types.ts`, `src/categorize/index.ts`

- Removed product copy that framed the app as a university / admissions-only system.
- Product remains **general-purpose** document intake (as intended in the README).
- Legacy internal DB names (`applicants`, `programmes`) kept for schema stability; staff-facing wording is neutral.

---

## 3. Easy startup — process templates

**Files:** `src/db/seed.ts`, `src/web/server.ts`, `src/web/pages.ts`

One-click templates on home + empty queues:

| Template | Code | Purpose |
|----------|------|---------|
| Application / registration | `APPLICATION` | Forms, ID, certificates |
| Job applications | `JOB_APPLICATION` | CV, ID, supporting papers (employer path) |
| General document intake | `GENERAL_INTAKE` | Minimal checklist |

- Route: `POST /setup/process-template` with `template=applications|hiring|generic`
- All starters are **idempotent**, **draft-first**, **human review by default**
- Custom case types still available under Configuration

---

## 4. Visual if/then flowchart

**Files:** `src/web/pages.ts`, `src/web/views.ts`

- **Config → Workflow rules** now shows a **Live path** diagram:
  - Email received → intake rules → documents checked → response rules
  - Each enabled rule rendered as a node: **If** conditions → **Then** actions
  - Colour cues for park / review / send paths
- Existing form-based rule editor unchanged (still the source of truth)
- Intro text explains first-match-wins order in plain language

---

## 5. Email banner fix (was showing as a loose image)

**File:** `src/ingestion/gmailClient.ts`

**Bug:** Banner was attached as `Content-Disposition: inline` with a CID, but the body was **plain text only**, so many clients showed a separate picture instead of a header banner.

**Fix:** When a banner is present, mail is built as:

1. `multipart/alternative` (plain text + HTML)
2. HTML embeds `<img src="cid:organization-banner">` at the top
3. Banner remains a true inline related part

---

## 6. Customizable email signature

**Files:** `src/branding.ts`, `src/web/server.ts`, `src/web/pages.ts`, `src/pipeline/adapters.ts`, `src/ingestion/gmailClient.ts`

- Settings under **Configuration → Email signature**:
  - Name, title, phone, extra line
- Appended to **plain-text** and **HTML** outbound mail
- Organization name used if signature fields are empty
- Sender identity (From name / Reply-To) still comes from organization settings

Routes:

- `POST /config/branding/signature`

---

## 7. Classifier guidance (Gemini)

**Files:** `src/categorize/index.ts`, `src/pipeline/index.ts`, `src/web/server.ts`, `src/web/pages.ts`

- Free-text **classifier prompt** stored in settings (`classifier_prompt`)
- Passed into Gemini as additional guidance when labelling mail
- Categories allow-list still enforced (model cannot invent outcomes)
- UI: **Configuration → Classifier guidance (Gemini)**

Routes:

- `POST /config/classifier-prompt`

---

## 8. Employer-style gap review (findings)

| Scenario | Result |
|----------|--------|
| Job application intake | Supported via **Job applications** template |
| Missing / wrong documents | Human review + missing-docs templates |
| Follow-ups / status | Templates + follow-up ladder in workflow rules |
| Banner as real header | **Fixed** |
| Signature / name at bottom | **Added** |
| Reject / shortlist | Human `record_outcome` only (by design) |
| Unknown sender + forged ref | No auto disclosure (by design) |
| Park non-relevant mail | Intake rules + park path |
| Custom Gemini “what to look for” | **Added** (org-level guidance) |
| Drag-drop flowchart builder | Visual **read-only** path added; full canvas editor still future work |

---

## How to apply this pack

Copy these files into your project (from the zip), then restart:

- `src/db/seed.ts`
- `src/web/server.ts`
- `src/web/pages.ts`
- `src/web/views.ts`
- `src/ingestion/gmailClient.ts`
- `src/branding.ts`
- `src/pipeline/index.ts`
- `src/pipeline/adapters.ts`
- `src/categorize/index.ts`
- `src/types.ts`
- `test/light-mode.test.ts`
- `WHAT_CHANGED.md` (this file)

```bash
npm run serve
```

Recommended first run path:

1. Log in as admin
2. Choose a process template (e.g. Job applications)
3. Set organization name + optional signature + banner
4. Open **Config → Workflow rules** and review the Live path
5. Optional: add classifier guidance and connect Gmail

---

## Intentionally unchanged

- Core pipeline, rules engine, SQLite schema compatibility
- Human-only outcomes (no machine approval/rejection)
- Tenant isolation and audit logging
- Advanced case-type / document matrix editors (still available for power users)

---

## 9. Interactive flowchart editor (centrepiece)

**Files:** `src/web/pages.ts`, `src/web/views.ts`

The **Workflow rules** screen is now an interactive flowchart editor:

- Visual path: **Email received → intake steps → documents checked → response steps**
- **Click a step** to edit **If** / **Then** in a side panel
- **+ Add intake step** / **+ Add response step**
- Toggle On/Off on each card; Save / Delete from the panel
- Colour legend: open/continue · human review · send · park
- Advanced table + full form moved under a collapsed **Advanced** section

Saves still go through the existing secure endpoints (`/config/workflow-rules/save`, toggle, delete). First matching enabled rule still wins.


---

## 10. Break-test fixes (pre full-project pack)

See **BUGS.md** (top section) for the table. Summary of code fixes:

1. **`seed.ts`** — RuleNode import moved to file top (build break).
2. **`pages.ts`** — removed unused `firstCond`.
3. **`gmailClient.ts`** — banner embedded as real HTML CID header; plain part can take `signatureText`.
4. **`server.ts` `sendOrgMail`** — no double signature when banner HTML path is used.
5. **`branding.ts` `emailBanner`** — custom banner not limited to organization id 1.

Full project zip includes UI redesign, process templates, flowchart editor, classifier guidance, signatures, and these fixes.

---

## 11. Correctness pass over the redesign (2026-10-07)

The ten changes above shipped without a typecheck, without tests, and inside an
archive that omitted the compiler config, the test config, `src/logs/index.ts`
and 22 test files — so nothing had ever run them. A read-only scan
(**`BUG_SCAN.md`**, 16 findings) was performed and every fixable finding was
fixed and pinned with tests.

**Build / test gates**

- `src/web/server.ts` — the `PROCESS_TEMPLATES` import was unused, and
  `noUnusedLocals` makes that a hard error: `npm run typecheck`, `npm run build`
  and the first step of CI were all red. The three starter cards are now
  rendered **from** `PROCESS_TEMPLATES` (two hand-written copies in `pages.ts`
  are gone), and the save route validates the requested template against the
  catalogue instead of a second hard-coded list.
- `test/web.test.ts` — the Instrument Serif assertion outlived the font it was
  asserting on; it now asserts the type system is Manrope throughout.
- `src/web/pages.ts` — trailing whitespace removed (`git diff --check` is clean).

**Flowchart editor** (previously able to lose configuration silently)

- Conditions 2 and 3 are no longer dropped on save — the panel renders one row
  per condition, up to the three the parser accepts.
- A rule with more conditions than the panel can express is now **flagged and
  refused** rather than silently truncated.
- Every action field the panel does not surface (SLA, attachment set, follow-up
  ladder, template map, priority, assign, audit code, fallback, request-info)
  travels as a hidden mirror carrying its current value, so saving from the
  diagram no longer resets them.
- Editing a switched-off rule no longer switches it back on.
- The chain is now drawn with the engine's own comparator and scoping helpers,
  grouped per case type with the organization-wide group last, so the picture
  matches `firstMatchingRule`. The preview route uses the same comparator.
- A rule with no conditions is labelled **"Never matches"** and round-trips as
  `[]` instead of being upgraded to a match-everything catch-all.
- Nodes respond to Enter/Space, and the On/Off control is reachable without
  hover (touch) and on keyboard focus.

**Cross-tenant correctness**

- `emailBanner` no longer applies organization 1's uploaded banner to every
  tenant; settings are read and written per organization, with the legacy
  un-suffixed key honoured for organization 1 only.
- Email signature and classifier guidance are scoped the same way.
- Seeding a process template no longer appends its hotwords to the shared
  `intake_hotwords` setting, so one tenant's starter cannot widen another
  tenant's intake.
- Classifier guidance is now placed **before** the output contract in the Gemini
  prompt, so operator text cannot override the JSON format the parser relies on.

**Mail**

- The inline banner keeps a real file extension (`organization-banner.png`), so
  a PNG or SVG banner is not degraded to a generic attachment — the regression
  the multipart rewrite set out to fix.
- Both MIME paths now share one "already signed" rule, so a quoted reply that
  merely mentions the signer no longer loses its signature.

**Cleanup**

- The two dead Instrument Serif WOFF2 blobs and their routes are gone
  (~58 KB of base64 that nothing requested any more).

**New: a troubleshooter for failing tests**

`npm test` now ends with a classified diagnosis of every failure, and
`npm run test:troubleshoot` gives a deeper, re-runnable pass with environment
pre-flight. See **`TROUBLESHOOTING.md`**.
