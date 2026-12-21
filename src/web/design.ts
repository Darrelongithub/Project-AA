/**
 * Design layer. Loaded after the base stylesheet in views.ts and BEFORE the
 * per-organization brand variables, so a tenant's primary/accent colours still
 * drive every --plum-* token below.
 *
 * Direction: a quiet records office. Neutral paper, ink type, hairline rules,
 * one accent (the tenant's). Surfaces are flat; structure comes from rules and
 * spacing, not nested cards. Identifiers and figures use Geist Mono. Motion
 * answers an action (page change, open, expand, confirm) and nothing loops.
 */
export const DESIGN_CSS = `
@font-face { font-family: "Geist Mono"; font-style: normal; font-weight: 100 900; font-display: swap; src: url("/assets/fonts/geist-mono.woff2") format("woff2"); }

/* ── Tokens ─────────────────────────────────────────────────────────────── */
:root {
  --mono: "Geist Mono", ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  --ease-out: cubic-bezier(.22, 1, .36, 1);
  --t-fast: 120ms; --t-base: 180ms; --t-slow: 260ms;
  --ctl-h: 44px;
  --r: 8px; --r-sm: 6px; --radius-sm: 6px; --radius-md: 8px; --radius-lg: 10px;
  --shell-rail: 232px;
}
@media (pointer: fine) { :root { --ctl-h: 38px; } }
[data-theme="light"] {
  --bg: #f5f5f3; --bg2: #efefec; --card: #fff; --card2: #f8f8f6; --card-raised: #fff;
  --ink: #1b1a20; --ink2: #47454f; --ink3: #6a6873; --muted: #5d5b66;
  --line: #e1e0dc; --line2: #eceae6; --card-edge: #e1e0dc; --card-side: #e1e0dc;
  --plum-wash: color-mix(in srgb, var(--plum-fill) 5%, #fff);
  --plum-blush: color-mix(in srgb, var(--plum-fill) 7%, #fff);
  --plum-line: color-mix(in srgb, var(--plum-fill) 22%, #fff);
  --shell-bg: #fbfbf9; --shell-line: #e5e3df; --shell-hover: #f0efec;
  --shell-active: color-mix(in srgb, var(--plum-fill) 9%, #fff); --shell-active-line: transparent;
  --shadow: none; --shadow-lg: 0 12px 32px -12px rgba(30,28,40,.22), 0 2px 6px rgba(30,28,40,.06);
  --sh: none; --sh2: none;
}
[data-theme="dark"] {
  --bg: #0e0e11; --bg2: #131317; --card: #151519; --card2: #1a1a1f; --card-raised: #1a1a1f;
  --line: #2a2a31; --line2: #222228; --card-edge: #2a2a31; --card-side: #2a2a31;
  --shell-bg: #111114; --shell-line: #25252b; --shell-hover: rgba(255,255,255,.05);
  --shadow: none; --shadow-lg: 0 16px 40px -16px rgba(0,0,0,.7); --sh: none; --sh2: none;
}
body { background: var(--bg); font-feature-settings: "tnum" 0, "cv11" 1; }
.sitehead::before, [data-theme] .sitehead.sidebar::before { background: none; height: 0; width: 0; }

/* Case rows reuse the badge colour classes (b-orange…) only to pick a left marker;
   without this the whole row inherited the badge background and text colour. */
tr.case-row[class*="b-"] { background: transparent; color: inherit; border-color: transparent; }
.case-ref { white-space: nowrap; font-size: 12.5px; font-weight: 600; }
.workspace.preferences h1 { font-size: clamp(26px, 2.6vw, 32px); line-height: 1.12; margin: 0 0 6px; }

/* Remaining tracked all-caps labels inside setup and readiness panels. */
.readiness-card *, .setup-guide *, .note-banner { text-transform: none !important; letter-spacing: 0 !important; }

/* ── Type: sentence case, no tracked all-caps labels ───────────────────── */
h1 { font-size: clamp(26px, 2.6vw, 32px); font-weight: 700; letter-spacing: -.028em; }
h2 { font-size: 18px; font-weight: 650; letter-spacing: -.018em; }
th, .kicker, .eyebrow, .stat .l, .stat-mini .l, .herostat .l, .ruletable th, .nav-kicker,
.workspace-eyebrow, .sidebar .org-switcher label, .meta-grid .field .lbl, .op-strip .op .lbl,
.doctable th, .doc-detail .kv2 .k, .readiness-progress span, .flow-node .fn-kicker,
.flow-panel .fp-check, .flow-panel label, .flow-group-head .fg-note {
  text-transform: none !important; letter-spacing: 0 !important;
}
th { font-size: 12px; font-weight: 600; }
.kicker, .eyebrow { font-size: 12.5px; font-weight: 600; color: var(--muted); }
.mono, code, .ref { font-family: var(--mono); font-size: .92em; letter-spacing: -.01em; font-variant-numeric: tabular-nums; }
.lede, .sub { max-width: 68ch; }
.sidebar .org-switcher label { font-size: 12px !important; font-weight: 600; }

/* ── Shell: rail pinned top to bottom, footer never leaves the screen ──── */
.sitehead.sidebar { box-shadow: none; border-right: 1px solid var(--shell-line); overflow: hidden; }
.sidebar .head-in { min-height: 0; height: 100%; padding: 20px 12px 12px; overflow: hidden; }
.sidebar .head-brand { padding: 0 8px 18px; gap: 10px; }
.brand-copy b { font-size: 14px; letter-spacing: .02em; }
.brand-copy small { white-space: normal; letter-spacing: .02em; line-height: 1.3; font-size: 10.5px; font-weight: 600; max-width: 130px; }
.nav-kicker { display: none; }
.sidebar .head-nav { flex: 1 1 auto; min-height: 0; overflow-y: auto; overscroll-behavior: contain; gap: 1px; padding-right: 2px; }
.sidebar .head-nav a { position: relative; min-height: 36px; padding: 7px 10px; gap: 10px; border: 0; border-radius: 6px; font-size: 13.5px; font-weight: 550; transition: background var(--t-fast) ease, color var(--t-fast) ease; }
.sidebar .head-nav a:hover { background: var(--shell-hover); border: 0; }
.sidebar .head-nav a.active { background: var(--shell-active); color: var(--ink); font-weight: 650; }
.sidebar .head-nav a.active::after { left: -12px; right: auto; top: 8px; bottom: 8px; width: 3px; height: auto; border-radius: 0 3px 3px 0; background: var(--plum-fill); animation: railIn var(--t-slow) var(--ease-out) both; }
.sidebar .head-nav a .icn { width: 17px; height: 17px; flex: none; }
.nav-copy { display: block; min-width: 0; }
.nav-description { display: none; }
.sidebar-footer { flex: none; margin-top: 8px; padding-top: 10px; border-top: 1px solid var(--shell-line); display: grid; grid-template-columns: 1fr auto; align-items: center; column-gap: 8px; }
.sidebar-footer .org-switcher, .sidebar-footer .org-current { grid-column: 1 / -1; margin: 0 0 8px !important; }
.sidebar .org-current { font-size: 12.5px; font-weight: 600; color: var(--ink2); }
.sidebar .userchip { border: 0; padding: 0; min-width: 0; }
.sidebar .userchip b { font-size: 13px; }
.sidebar-actions { padding: 0; gap: 2px; }
.sidebar-actions .iconbtn { width: 32px; min-width: 32px; height: 32px; min-height: 32px; border: 0; background: transparent; border-radius: 6px; }
.sidebar-actions .iconbtn:hover { background: var(--shell-hover); color: var(--ink); border: 0; }
.workspace.preferences > .wrap { padding: 28px clamp(24px, 4vw, 56px) 80px; }
.workspacebar { min-height: 40px; margin-bottom: 24px; padding-bottom: 14px; border-bottom: 1px solid var(--line); align-items: center; }
.workspacebar > div { flex-direction: row; align-items: baseline; gap: 10px; flex-wrap: wrap; }
.workspace-eyebrow { font-size: 13px; font-weight: 650; color: var(--ink); }
.workspace-eyebrow i { color: var(--muted); }
.workspace-caption { font: 400 13px/1.3 var(--font-body); color: var(--muted); letter-spacing: 0; }
.workspacebar .searchbtn { min-width: 220px; border-color: var(--line); border-radius: 6px; background: var(--card); min-height: 34px; padding: 5px 10px; transition: border-color var(--t-fast) ease, color var(--t-fast) ease; }
.workspacebar .searchbtn:hover { border-color: var(--plum-fill); }
.workspacebar .kbd { background: var(--card2); border-color: var(--line); color: var(--muted); }
@media (max-width: 700px) { .sidebar .head-in { overflow: visible; height: auto; } .sitehead.sidebar { overflow: visible; } .sidebar .head-nav { overflow-x: auto; overflow-y: visible; flex-direction: row; } .sidebar-footer { display: flex; } }

/* ── Small screens: fields stack full-width instead of clipping ───────── */
@media (max-width: 700px) {
  .workspace.preferences > .wrap { padding: 20px 16px 64px; }
  .workspace.preferences .card, .workspace.preferences .case-main > .card, .workspace.preferences .case-side .card { padding: 18px 16px; }
  .formrow > div { min-width: 0; flex-basis: 100% !important; }
  .field { min-width: 0 !important; }
  input, select, textarea { min-width: 0; }
}

/* ── Surfaces: flat, hairline, no lift on hover ───────────────────────── */
.card, .card-v3, .case-head, .stepper-band, .emailcard { border-radius: var(--radius-lg); box-shadow: none; border-color: var(--line); }
.workspace.preferences .card, .workspace.preferences .case-main > .card, .workspace.preferences .case-side .card { padding: 22px 24px; margin-bottom: 20px; border-radius: var(--radius-lg); }
.card { overflow-x: auto; }
.kv dd, .kv .mono, .card .mono { overflow-wrap: anywhere; }
.card.nopad { overflow: hidden; }
.card:hover, .case-head:hover, .stepper-band:hover, .gauge:hover { transform: none; box-shadow: none; }
.card-head { padding: 18px 22px 0; }
.card:has(table), .card.nopad { overflow-x: auto; }
.card:not(.nopad) th, .card:not(.nopad) td { padding-right: 12px; }
.scorebar { width: 56px; }
/* Wrapper cards that only frame a ruled grid add nothing: drop their frame. */
.card.overview-counts, .card:has(> .gauges), .card:has(> .section-heading + .gauges) { background: transparent; border: 0; padding: 0; margin-bottom: 24px; }
.card.overview-counts .section-heading, .card:has(> .gauges) .section-heading { margin-bottom: 10px; }
/* Case page: the action column sticks near the top and scrolls on its own if taller than the window. */
.case-side { top: 20px; max-height: calc(100vh - 40px); scrollbar-gutter: stable; }
@media (max-width: 1000px) { .case-side { top: auto; max-height: none; } }
input:focus, textarea:focus, select:focus { transform: none; }

/* Dashboard: header becomes a page title with a rule; tiles become ruled cells. */
.overview-header { background: transparent; border: 0; border-bottom: 1px solid var(--line); border-radius: 0; box-shadow: none; padding: 4px 0 22px; margin-bottom: 24px; }
.overview-stats { border-top: 0; padding-top: 6px; }
.overview-stats dd { font-family: var(--mono); font-size: 20px; font-weight: 600; letter-spacing: -.02em; }
.overview-count-grid { gap: 0; border: 1px solid var(--line); border-radius: var(--radius-md); overflow: hidden; background: var(--card); }
.overview-count { border: 0; border-radius: 0; background: transparent; min-height: 96px; border-right: 1px solid var(--line); transition: background var(--t-fast) ease; }
.overview-count:last-child { border-right: 0; }
.overview-count:hover { background: var(--plum-wash); }
.overview-count strong { font-family: var(--mono); font-weight: 600; font-size: 28px; letter-spacing: -.03em; color: var(--ink); }
.gauges { gap: 0; border: 1px solid var(--line); border-radius: var(--radius-md); overflow: hidden; background: var(--card); }
.gauge, .gauge.g-blue, .gauge.g-green, .gauge.g-orange, .gauge.g-yellow, .gauge.g-red { border: 0; border-right: 1px solid var(--line); border-radius: 0; background: transparent; box-shadow: none; transition: background var(--t-fast) ease; }
.gauge:last-child { border-right: 0; }
.gauge:hover { background: var(--plum-wash); }
.stat, .stat-mini { border-radius: var(--radius-md); box-shadow: none; }
.stat .n, .stat-mini .n, .attn .n, .big b { font-family: var(--mono); font-weight: 600; letter-spacing: -.03em; }
.attn { border-radius: var(--radius-sm); }
.automation-summary { background: transparent; border: 0; border-top: 1px solid var(--line); border-radius: 0; padding: 18px 0 0; }

/* ── Status & badges: quiet, not pills ────────────────────────────────── */
.badge { border: 0; border-radius: 4px; padding: 2px 7px; font-size: 12px; font-weight: 600; letter-spacing: 0; }
.pill { border-radius: 4px; }
.st { padding: 0; background: transparent !important; border-radius: 0; font-weight: 600; }
.chip, .tabs a { border-radius: 6px; font-size: 13px; font-weight: 600; transition: background var(--t-fast) ease, color var(--t-fast) ease, border-color var(--t-fast) ease; }
.tabs a.on, .chip.sel { box-shadow: none; }

/* ── Tables: ledgers ──────────────────────────────────────────────────── */
table { font-size: 13.5px; }
th { padding: 10px 16px; background: transparent; border-bottom: 1px solid var(--line); color: var(--muted); white-space: nowrap; }
td { padding: 12px 16px; border-bottom: 1px solid var(--line2); }
.workspace.preferences .card:has(> table), .workspace.preferences .case-main > .card:has(> table) { padding: 12px 0 4px; }
.card:has(> table) > :not(table) { margin-left: 16px; margin-right: 16px; }
.workspace.preferences .card:has(> table) table { font-size: 13px; }
.workspace.preferences .card:has(> table) th, .workspace.preferences .card:has(> table) td, .workspace.preferences .card.nopad th, .workspace.preferences .card.nopad td { padding: 10px 8px; white-space: normal; }
.workspace.preferences .card:has(> table) th:first-child, .workspace.preferences .card:has(> table) td:first-child { padding-left: 14px; }
.workspace.preferences .card:has(> table) th:last-child, .workspace.preferences .card:has(> table) td:last-child { padding-right: 14px; }
.case-person { min-width: 0; gap: 10px; }
.case-person .avatar { width: 30px !important; height: 30px !important; font-size: 11px; }
td .badge, td .nowrap { white-space: nowrap; }
.card:not(.nopad) th, .card:not(.nopad) td { padding-right: 16px; }
.card.nopad table { margin-top: 6px; }
tbody tr { transition: background var(--t-fast) ease; }
tbody tr:hover td, .card.nopad table tr:hover td { background: var(--plum-wash); }
td a { font-weight: 600; }
td, th { font-variant-numeric: tabular-nums; }
.tbl-v3 .r { transition: background var(--t-fast) ease; }

/* ── Buttons & fields: one height, one radius, no lift ────────────────── */
.btn { min-height: var(--ctl-h); padding: 8px 16px; border-radius: 6px; box-shadow: none; font-weight: 600; letter-spacing: 0; transition: background-color var(--t-fast) ease, border-color var(--t-fast) ease, color var(--t-fast) ease, transform var(--t-fast) ease; }
.btn:hover { transform: none; box-shadow: none; }
.btn:active { transform: translateY(1px); }
.btn.small { min-height: calc(var(--ctl-h) - 6px); padding: 5px 11px; border-radius: 6px; }
.btn.ghost { background: var(--card); }
.btn.ghost:hover { background: var(--plum-wash); }
.iconbtn { border-radius: 6px; }
@media (pointer: fine) { .iconbtn { width: 36px; min-width: 36px; height: 36px; min-height: 36px; } }
input:not([type="checkbox"]):not([type="radio"]):not([type="hidden"]), select, textarea { min-height: var(--ctl-h); border-radius: 6px; padding: 7px 11px; transition: border-color var(--t-fast) ease, box-shadow var(--t-fast) ease; }
textarea { min-height: 88px; }
label { font-size: 12.5px; font-weight: 600; letter-spacing: 0; color: var(--ink2); }
input:hover:not(:focus):not([disabled]), select:hover:not(:focus):not([disabled]), textarea:hover:not(:focus):not([disabled]) { border-color: var(--ink3); }
.btn[aria-busy="true"] { position: relative; color: transparent !important; pointer-events: none; }
.btn[aria-busy="true"]::after { content: ""; position: absolute; width: 14px; height: 14px; border-radius: 50%; border: 2px solid rgba(255,255,255,.5); border-top-color: #fff; animation: spin .7s linear infinite; }
.btn.ghost[aria-busy="true"]::after { border-color: var(--line); border-top-color: var(--plum-fill); }

/* ── Expandable sections (details) animate open ───────────────────────── */
details { interpolate-size: allow-keywords; }
details::details-content { block-size: 0; overflow: clip; transition: block-size var(--t-slow) var(--ease-out), content-visibility var(--t-slow) allow-discrete; }
details[open]::details-content { block-size: auto; }
details > summary { cursor: pointer; border-radius: 4px; transition: color var(--t-fast) ease; }

/* ── Overlays: palette and toast ──────────────────────────────────────── */
.palette { background: rgba(20,19,26,.38); backdrop-filter: none; }
.palette.open { animation: fadeIn var(--t-base) ease both; }
.palette-box { border-radius: 10px; animation: popIn var(--t-base) var(--ease-out) both; }
.pal-item { transition: background var(--t-fast) ease; }
.flash { border-radius: 8px; backdrop-filter: none; background: var(--card); box-shadow: var(--shadow-lg); animation: toastIn var(--t-slow) var(--ease-out) both; }
.flash.bye { transition: opacity var(--t-base) ease, transform var(--t-base) ease; transform: translateY(8px); }
.flash:not(.err)::before { background: var(--green); }

/* ── Empty / loading / error ─────────────────────────────────────────── */
.empty, .empty-state { padding: 28px 8px; text-align: center; color: var(--muted); }
.skeleton { border-radius: 4px; }
.skeleton::after { animation-duration: 1.4s; }
.err-page { max-width: 520px; margin: 12vh auto; }

/* ── Sign-in and setup ───────────────────────────────────────────────── */
.loginbox.card { max-width: 420px; margin: 8vh auto 0; padding: 32px 32px 28px; border-radius: 12px; box-shadow: none; animation: popIn var(--t-slow) var(--ease-out) both; }
.loginbox h1 { font-size: 24px; }
.brand-lockup { letter-spacing: .02em; }

/* ── Motion: one page transition, nothing that loops ──────────────────── */
@keyframes fadeIn { from { opacity: 0; } to { opacity: 1; } }
@keyframes popIn { from { opacity: 0; transform: translateY(6px) scale(.985); } to { opacity: 1; transform: none; } }
@keyframes toastIn { from { opacity: 0; transform: translateY(12px); } to { opacity: 1; transform: none; } }
@keyframes railIn { from { transform: scaleY(.3); opacity: 0; } to { transform: none; opacity: 1; } }
@keyframes spin { to { transform: rotate(360deg); } }
@keyframes contentIn { from { opacity: 0; transform: translateY(4px); } to { opacity: 1; transform: none; } }
body { animation: none; }
.sitehead.sidebar, .sidebar .head-nav a { animation: none; }
.wrap > *, .wrap > *:nth-child(n) { animation: none; }
.aa-mark-white:hover { animation: none; }
@supports not (view-transition-name: none) { .wrap { animation: contentIn var(--t-slow) var(--ease-out) both; } }
@view-transition { navigation: auto; }
.sitehead.sidebar { view-transition-name: rail; }
::view-transition-old(root) { animation: 110ms ease both vtOut; }
::view-transition-new(root) { animation: 200ms var(--ease-out) both vtIn; }
::view-transition-group(rail) { animation-duration: 0s; }
@keyframes vtOut { to { opacity: 0; } }
@keyframes vtIn { from { opacity: 0; transform: translateY(4px); } }

/* ── Appearance modes ───────────────────────────────────────────────────
   data-theme (light/dark) keeps the token contract older screens rely on;
   data-mode refines the surface: paper = light, obsidian = cool dark,
   ember = warm dark. Tokens mirror the supplied design. */
[data-mode="paper"] {
  --bg: #f4f4f1; --bg2: #eceee9; --card: #ffffff; --card2: #f6f6f2; --card-raised: #ffffff;
  --ink: #15151f; --ink2: #34343f; --ink3: #5c5c6a; --muted: #6b6b7a;
  --line: #e5e7eb; --line2: #eef0f2; --card-edge: #e5e7eb; --card-side: #e5e7eb;
  --shell-bg: #fbfbf9; --shell-line: #e5e7eb; --shell-hover: #f1f1ee;
  --logo-acc: #5b4bff; --logo-on: #ffffff;
  --k1: #059669; --k2: #0284c7; --k3: #d97706; --k4: #7c3aed; --k5: #db2777;
}
[data-mode="obsidian"] {
  --bg: #08080d; --bg2: #0c0d13; --card: #0f0f17; --card2: #161620; --card-raised: #161620;
  --ink: #f0f0f6; --ink2: #c9c9d4; --ink3: #a5a5b5; --muted: #9292a6;
  --line: rgba(255,255,255,.09); --line2: rgba(255,255,255,.06); --card-edge: rgba(255,255,255,.09); --card-side: rgba(255,255,255,.09);
  --shell-bg: #0b0b12; --shell-line: rgba(255,255,255,.08); --shell-hover: rgba(255,255,255,.05);
  --shell-active: rgba(139,141,255,.16);
  --logo-acc: #8b8dff; --logo-on: #0a0b1c;
  --k1: #34d399; --k2: #38bdf8; --k3: #fbbf24; --k4: #a78bfa; --k5: #f472b6;
  color-scheme: dark;
}
[data-mode="ember"] {
  --bg: #0b0807; --bg2: #120d0a; --card: #150f0c; --card2: #1f1612; --card-raised: #1f1612;
  --ink: #f6eee7; --ink2: #ddd0c4; --ink3: #b6a695; --muted: #a29488;
  --line: rgba(255,235,215,.10); --line2: rgba(255,235,215,.06); --card-edge: rgba(255,235,215,.10); --card-side: rgba(255,235,215,.10);
  --shell-bg: #100b08; --shell-line: rgba(255,235,215,.09); --shell-hover: rgba(255,235,215,.05);
  --shell-active: rgba(255,138,76,.16);
  --logo-acc: #ff8a4c; --logo-on: #1c0b02;
  --k1: #a3e635; --k2: #2dd4bf; --k3: #ffb347; --k4: #c084fc; --k5: #fb7185;
  color-scheme: dark;
}

/* Brand mark: the supplied ARS square, tinted by the active appearance. */
.ars-mark svg { display: block; border-radius: 22%; transition: transform var(--t-fast) var(--ease-out); }
.head-brand:hover .ars-mark svg { transform: translateY(-1px); }

/* Appearance dots: active mode carries a 1.5px ring at a 2px offset. */
.mode-dots { display: inline-flex; align-items: center; gap: 6px; padding: 4px; border-radius: 99px; background: var(--card2); border: 1px solid var(--line); margin-right: 2px; }
.mode-dot { width: 18px; height: 18px; min-width: 18px; min-height: 18px; border-radius: 50%; border: 0; padding: 0; cursor: pointer; transition: transform var(--t-fast) var(--ease-out), box-shadow var(--t-fast) ease; }
.mode-dot:hover { transform: scale(1.15); }
.mode-dot.on { box-shadow: 0 0 0 2px var(--card2), 0 0 0 3.5px var(--ink); }
.mode-dot:focus-visible { outline: 2px solid var(--plum-mid); outline-offset: 2px; }

/* ── Queue rings: identical size; active differs by line work, not size ─
   The arc is each queue's actual share of all placed cases (--v). */
.k1 { --k: var(--k1); } .k2 { --k: var(--k2); } .k3 { --k: var(--k3); } .k4 { --k: var(--k4); } .k5 { --k: var(--k5); }
.gauges-card { margin-bottom: 20px; }
.qrings { display: flex; justify-content: center; align-items: flex-start; gap: clamp(10px, 3vw, 34px); flex-wrap: wrap; padding: 10px 0 4px; }
.qring { width: 124px; text-align: center; text-decoration: none; display: block; border-radius: 14px; padding: 8px 6px 6px; transition: background var(--t-fast) ease; }
.qring .ringbox { position: relative; display: block; width: 124px; height: 124px; margin: 0 auto; transition: transform .45s var(--ease-out), opacity var(--t-base) ease; }
.qring svg { width: 100%; height: 100%; display: block; transform: rotate(-90deg); overflow: visible; }
.qring circle { fill: none; stroke-width: 10; stroke-linecap: round; }
.qring .bg { stroke: color-mix(in srgb, var(--k) 16%, var(--line)); }
.qring .fg { stroke: var(--k); stroke-dasharray: 377; stroke-dashoffset: calc(377 - 377 * var(--v, 0)); animation: qringIn 1.3s .25s var(--ease-out) both; filter: drop-shadow(0 0 3px color-mix(in srgb, var(--k) 30%, transparent)); }
@keyframes qringIn { from { stroke-dashoffset: 377; } }
.qring .it { position: absolute; inset: 0; display: grid; place-content: center; font: 600 34px/1 var(--mono); letter-spacing: -.04em; color: var(--ink); font-variant-numeric: tabular-nums; }
.qring .nm { display: flex; align-items: flex-start; justify-content: center; min-height: 36px; margin-top: 10px; font-weight: 600; font-size: 13px; line-height: 1.3; color: var(--muted); transition: color var(--t-base) ease; }
.qring:not(.f) .ringbox { opacity: .82; }
.qring:hover .ringbox { opacity: 1; }
.qring:hover .nm { color: var(--ink); }
.qring.f { background: color-mix(in srgb, var(--k) 7%, var(--card)); box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--k) 38%, var(--line)); }
.qring.f .ringbox { transform: scale(1.04); }
.qring.f .nm { color: var(--k); }
.qring:focus-visible { outline: 2px solid var(--k); outline-offset: 2px; }
@media (max-width: 760px) { .qrings { gap: 6px; } .qring { width: 104px; } .qring .ringbox { width: 104px; height: 104px; } .qring .it { font-size: 28px; } }

/* ── Sub-filter pills ─────────────────────────────────────────────────── */
.subs { display: flex; gap: 8px; justify-content: center; flex-wrap: wrap; margin-top: 14px; }
.chips { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 14px; }
.chip.subpill { display: inline-flex; align-items: center; gap: 7px; padding: 5px 13px; border-radius: 99px; border: 1px solid var(--line); background: var(--card2); color: var(--ink2); text-decoration: none; font-size: 12.5px; font-weight: 600; transition: border-color var(--t-fast) ease, background var(--t-fast) ease, color var(--t-fast) ease, transform var(--t-fast) var(--ease-out); }
.chip.subpill i { width: 6px; height: 6px; border-radius: 50%; background: var(--k, var(--plum-fill)); flex: none; }
.chip.subpill b { font-family: var(--mono); font-weight: 500; opacity: .8; }
.chip.subpill:hover { border-color: var(--k, var(--ink3)); color: var(--ink); transform: translateY(-1px); }
.chip.subpill.sel { border-color: var(--k, var(--plum-fill)); background: color-mix(in srgb, var(--k, var(--plum-fill)) 14%, var(--card)); color: var(--ink); }
.chip.subpill:focus-visible { outline: 2px solid var(--k, var(--plum-mid)); outline-offset: 2px; }

/* ── Dashboard queue preview card ─────────────────────────────────────── */
.queue-preview .qh { display: flex; justify-content: space-between; align-items: flex-end; gap: 16px; flex-wrap: wrap; margin-bottom: 14px; }
.queue-preview .qh h2 { margin: 0; display: flex; align-items: center; gap: 10px; font-size: 19px; }
.queue-preview .qh h2 i { width: 9px; height: 9px; border-radius: 50%; background: var(--k); flex: none; }
.queue-preview .qh h2 small { font-size: 12.5px; font-weight: 500; color: var(--muted); }
.queue-preview .clear { color: var(--muted); font-size: 13px; font-weight: 600; text-decoration: none; }
.queue-preview .clear:hover { color: var(--ink); }
.qrow { display: grid; grid-template-columns: 5px 118px minmax(180px, 1.3fr) 190px 175px auto; align-items: center; gap: 14px; padding: 10px 12px 10px 0; margin-bottom: 8px; border-radius: 10px; background: var(--card2); border: 1px solid var(--line2); animation: qrowIn .5s var(--ease-out) both; animation-delay: calc(var(--i, 0) * 55ms); transition: border-color var(--t-fast) ease, transform var(--t-base) var(--ease-out); }
.qrow:hover { border-color: color-mix(in srgb, var(--k) 45%, var(--line)); transform: translateX(3px); }
.qrow .bar { align-self: stretch; margin: -10px 0; border-radius: 10px 0 0 10px; background: var(--k); }
.qrow .ref { font-size: 12px; }
.qrow .who { display: flex; align-items: center; gap: 10px; min-width: 0; }
.qrow .who b { display: block; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.qrow .who small { display: block; color: var(--muted); font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.qrow .wait { font-family: var(--mono); font-size: 12px; }
@keyframes qrowIn { from { opacity: 0; transform: translateY(10px); } }
@media (max-width: 950px) { .qrow { grid-template-columns: 5px 1fr auto; } .qrow .ref, .qrow .qstate, .qrow .wait { display: none; } }

/* ── Timestamps, badge alignment, keyboard focus row ─────────────────── */
.ts-old { color: #b45309; }
[data-theme="dark"] .ts-old { color: #fbbf24; }
td .badge { display: inline-flex; align-items: center; justify-content: center; min-width: 118px; text-align: center; }
tr.case-row.row-focus td { background: var(--plum-wash); }
tr.case-row.row-focus { outline: 2px solid color-mix(in srgb, var(--plum-fill) 45%, transparent); outline-offset: -2px; }
.keys-hint { display: flex; gap: 18px; flex-wrap: wrap; margin-top: 12px; }
.keys-hint span { display: inline-flex; gap: 5px; align-items: center; }

@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { animation-duration: .001ms !important; animation-delay: 0ms !important; animation-iteration-count: 1 !important; transition-duration: .001ms !important; scroll-behavior: auto !important; }
  ::view-transition-group(*), ::view-transition-old(*), ::view-transition-new(*) { animation: none !important; }
  details::details-content { transition: none; }
}
`;

/** Small, dependency-free behaviour: busy state for submitting forms. */
export const DESIGN_JS = `
(function () {
  // A submitting form shows progress on its button and ignores a second click.
  document.addEventListener('submit', function (e) {
    var f = e.target; if (!f || f.dataset.noBusy !== undefined) return;
    var b = e.submitter || f.querySelector('button[type=submit], button:not([type])');
    if (!b || b.classList.contains('iconbtn') || b.closest('.sidebar')) return;
    if (b.getAttribute('aria-busy') === 'true') { e.preventDefault(); return; }
    setTimeout(function () {
      if (e.defaultPrevented) return;
      b.setAttribute('aria-busy', 'true');
      // A response that downloads a file never unloads the page; do not strand the button.
      setTimeout(function () { b.removeAttribute('aria-busy'); }, 6000);
    }, 0);
  });
  // Coming back via the back button must not leave buttons stuck in progress.
  window.addEventListener('pageshow', function (e) {
    if (e.persisted) document.querySelectorAll('[aria-busy="true"]').forEach(function (b) { b.removeAttribute('aria-busy'); });
  });
  // Appearance dots: swap data-mode/data-theme in place and persist via /theme.
  // Without scripting the same dots are plain forms and reload the page.
  document.addEventListener('click', function (e) {
    var b = e.target.closest ? e.target.closest('[data-set-mode]') : null;
    if (!b) return;
    var mode = b.dataset.setMode;
    var form = b.closest('form');
    if (!mode) return;
    if (mode === document.documentElement.dataset.mode) { e.preventDefault(); return; }
    e.preventDefault();
    var body = new URLSearchParams();
    if (form) form.querySelectorAll('input').forEach(function (i) { body.set(i.name, i.value); });
    fetch('/theme', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: body.toString(), credentials: 'same-origin' })
      .then(function () {
        document.documentElement.dataset.mode = mode;
        document.documentElement.dataset.theme = mode === 'paper' ? 'light' : 'dark';
        document.querySelectorAll('.mode-dot').forEach(function (d) {
          var on = d.dataset.setMode === mode;
          d.classList.toggle('on', on);
          d.setAttribute('aria-pressed', on ? 'true' : 'false');
        });
      })
      .catch(function () { if (form) form.submit(); });
  });
})();
`;
