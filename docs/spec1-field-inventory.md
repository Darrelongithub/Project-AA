# Spec 1 — Field Inventory (homepage redesign)

**Date:** 2026-12-06  
**Source:** src/web/pages.ts `adminDashboard` (L204) + `officerDashboard` (L380) + src/web/views.ts `layout`, `gauge`

## Admin dashboard — current fields (every number, link, table, form, conditional)

| # | Item | Type | Data source | Link / action | Status in redesign |
|---|------|:----:|-------------|:---:|---|
| A1 | Greeting with first name + `greeting()` | text | c.user.display_name | — | **keep** hero band h1 |
| A2 | Active case count (`applications`) + "all times East Africa" | number | s.applications | — | **keep** hero subtitle |
| A3 | Live clock `heroClock()` ticking locally | widget | JS | — | **keep** hero right |
| A4 | "SYSTEM IN OPERATION" indicator | badge | static | — | **keep** |
| A5 | First-run setup prompts (no case types) | card | listCaseTypes empty | POST /setup/process-template (3 templates) + links to /config?tab=case-types, /config?tab=rules | **keep** as admin-only setup card in same style |
| A6 | Gauge row "At a glance" — Finished, In progress, Awaiting review, Enquiries today | 4 gauges | stage.finished, stage.unfinished, stage.pending, stage.enquiries | each links to /cases?stage=... | **keep** — restyle to v3 tinted cards |
| A7 | Gauge row "By stage" — Received, Documents received, Documents checked, Awaiting review, Verification, Completed | 6 gauges | stage.application_received etc | each links to stage filter | **keep** |
| A8 | Notices card — unread badge, up to 6 alerts, kind badge, message, "open" link, date, "Mark every notice as read" POST to /notifications/read-all with _csrf | card + form | notificationsFor(c.user.id,6) + c.unread | form POST /notifications/read-all, each alert link to /case/:id | **keep** exact form + CSRF + empty state |
| A9 | Most requested missing documents (top 5) with case counts | KV list | commonMissingDocs(5) | — | **keep** |
| A10 | Triage tile — Green / Orange / Red counts with descriptions | tile | triageCounts | — | **keep** |
| A11 | Needs attention list (admin vs officer differ; admin currently not showing officer's attention list but officer shows 5 rows: unanswered emails, cases past response target, waiting for human review, incomplete files, replies processed automatically) | list | s.overdue, s.humanReview, s.incomplete, s.autoHandled, unanswered | each links to /applicants or /queue | **keep** — officer already has it, add to admin variant for parity |
| A12 | Today stats (emails, documents, cases completed, avg automatic response 7 days, avg review time) — currently officer only | KV | todayStats | — | **keep** — add to admin too |
| A13 | "What needs my attention" table — ref link, correspondent, triage badge, priority badge, flags summary, SLA text with overdue styling; empty state | table 0..8 rows | queueView | /case/:id | **keep** (officer only currently) |
| A14 | Correspondence awaiting reply (target hours) with hours waiting + overdue styling, empty state | table 0..8 rows | unansweredCases | /case/:id | **keep** (officer) |
| A15 | "Where applicants get stuck" category distribution (top 6, percentages, bar) | table | categoryCounts | — | **keep** — rename to neutral "Where enquiries gather" |
| A16 | Automation accuracy — percentage, Clean Greens, Watcher catches, Human overrides, Send errors (red when >0), automated vs human sends, reopened cases | card | accuracyStats | — | **keep** |
| A17 | Team practice table — Member of staff, Cases entrusted, Emails in/out, Avg response, Files concluded | table | staffStats | link to /staff | **keep** admin-only |
| A18 | Completed files and decisions — Ref, Correspondent, Case, Decision / completed by, When (12 rows) | table | allApplicants filtered completed + approverFor | /case/:id | **keep** admin-only |
| A19 | Workspace card — Gmail connected + last sync, Gemini key status, automation mode with change link, active staff count with link to /staff, Replies to date | KV | hasSecret(gmail_refresh_token), getSetting(gmail_last_sync_at), globalAutomationMode, team active count, accuracyStats | manage links | **keep** admin-only |
| A20 | Nav items + role split (admins get Staff Configuration, Configuration, Templates, Security Console, Settings), theme toggle, org branding (logo, name, theme colours) | layout shell | organizationName, organizationTheme | nav links | **keep** — restyle header to white with 4-colour stripe + search |
| A21 | Hero hero gauge concept: Unsent drafts (9 drafts, 3h oldest, 6 Ready Green, 3 Need an edit) — needs real data | gauge card | outbox queued + triage | links to queue | **add** real query: queuedDraftStats; fallback to Awaiting review if query not available |

## Officer dashboard — current fields (extra / differences)

| # | Item | Data source | Notes |
|---|------|-------------|-------|
| O1 | Same A1–A4 header | — | keep |
| O2 | Same A6–A10 gauges & notices & missing docs & triage | — | keep |
| O3 | Attention list (5 rows) + Today card (in 2-col wide) | s + unanswered | keep |
| O4 | What needs my attention (8 rows) | queueView | keep |
| O5 | Correspondence awaiting reply + Where applicants get stuck (2-col wide) | unansweredCases + categoryCounts | keep |
| O6 | Automation accuracy | accuracyStats | keep |
| O7 | No Team / Completed files / Workspace (admin-only) | — | officer stays without those |

## Gauge requirements

- Keep `gauge()` + `gaugeRow()` as single implementation, inputs (n,label,href,tone,caption), server-rendered links.
- Restyle to v3: 240° sweep, thin track (#eef0f3), gradient arc, knob, threshold ticks (where provided — not for homepage, must not invent fake capacity/thresholds).
- Palette: blue #29A2C6, yellow #FFCB18, green #73B66B, orange #FF6D31. Map old tones: purple→blue, red→orange. Status text always visible, note Red=orange and Orange=yellow in new palette.

## Integration rules preserved

- Server-rendered HTML only, no new frameworks/deps, esc() everywhere, CSRF on POST, tenant + case-type scope via caseScopeFor.
- Layout shell updated but other pages (cases, queue, case, mail, settings, login) must remain readable under new tokens.
- Responsive 360/768/1280, focus states, AA contrast, prefers-reduced-motion.

## Explicit removals (with reason)

- "applicant emails unanswered" label → neutral "enquiries awaiting reply" (legacy school wording; no behavior change, same count).
- "Where applicants get stuck" heading → "Where enquiries gather" (neutral).
- Old plum/purple design tokens → replaced by v3 tokens; per-tenant branding override retained.
- Fake capacity ("of 20") and "On track / Getting busy" threshold labels from concept → **removed** unless backed by real setting (currently not a real setting).
