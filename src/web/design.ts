/**
 * Design layer — the single stylesheet for the whole application.
 *
 * Structure: reference tokens (the three appearance modes) first, then the
 * migrated component rules every page still relies on, then the reference
 * shell, Overview furniture and component tuning on top. views.ts emits this
 * inside the first <style> block; the per-organization brandStyle follows it
 * so tenant --plum-* colours still win.
 */
export const DESIGN_CSS = `

@font-face { font-family: "Geist"; font-style: normal; font-weight: 100 900; font-display: swap; src: url("/assets/fonts/geist.woff2") format("woff2"); }
@font-face { font-family: "Geist Mono"; font-style: normal; font-weight: 100 900; font-display: swap; src: url("/assets/fonts/geist-mono.woff2") format("woff2"); }

/* Shared token contract: color, typography, spacing, status, and shell roles. */
:root {
  color-scheme: dark;
  --ink: #f4eff8; --ink2: #d3c9df; --ink3: #a79bb3;
  --bg: #0a0810; --bg2: #14101a; --line: #342b40; --line2: #292232;
  --card: #130f19; --card2: #1b1623; --card-raised: #211a2b;
  --card-edge: #4a395a; --card-side: #30273a; --muted: #b8adC5;
  --plum: #c4a9e5; --plum-hover: #875faf; --plum-mid: #c4a9e5; --plum-soft: #b497d8;
  --plum-light: #decaf2; --plum-outline: #765b91; --plum-deep: #c4a9e5; --plum-fill: #704b98;
  --plum-blush: #21182c; --plum-wash: #1c1526; --plum-line: #43324f;
  --magenta: #d8c2eb; --magenta-bg: #281d32; --magenta-line: #4c3a5b;
  --bone: #e3d8eb; --bone-wash: #211b29;
  --green: #91d0a7; --green-bg: #17271e; --green-line: #355b43;
  --orange: #efbd76; --orange-bg: #2d2215; --orange-line: #654c2d;
  --red: #f09aa7; --red-bg: #301b23; --red-line: #683642;
  --blue: #9bbce7; --blue-bg: #192539; --blue-line: #3c5272;
  --yellow: #efbd76; --blue-50: #192539; --blue-700: #7da4d8;
  --r: 12px; --r-sm: 8px;
  --sh: 0 1px 2px rgba(0,0,0,.22), 0 1px 1px rgba(0,0,0,.16);
  --sh2: 0 8px 24px -12px rgba(0,0,0,.72), 0 2px 5px rgba(0,0,0,.22);
  --shadow: 0 2px 8px rgba(0,0,0,.24), 0 14px 36px -20px rgba(0,0,0,.6);
  --shadow-lg: 0 4px 16px rgba(0,0,0,.28), 0 24px 54px -28px rgba(0,0,0,.72);
  --text-xs: 11px; --text-sm: 12.5px; --text-md: 14px; --text-lg: 16px;
  --text-xl: 20px; --text-2xl: 28px; --text-3xl: 36px; --text-display: clamp(30px, 4vw, 44px);
  --leading-tight: 1.2; --leading-copy: 1.55; --leading-loose: 1.7;
  --space-1: 4px; --space-2: 8px; --space-3: 12px; --space-4: 16px;
  --space-5: 20px; --space-6: 24px; --space-8: 32px; --space-10: 40px;
  --space-12: 48px; --space-16: 64px;
  --radius-sm: 8px; --radius-md: 12px; --radius-lg: 16px; --radius-pill: 999px;
  --shell-rail: 250px; --shell-rail-collapsed: 72px;
  --shell-bg: #100c16; --shell-ink: #f4eff8; --shell-muted: #b4a9bf;
  --shell-line: rgba(196,169,229,.16); --shell-hover: rgba(255,255,255,.045);
  --shell-active: rgba(133,94,174,.22); --shell-active-line: rgba(196,169,229,.32);
  --focus-ring: 0 0 0 3px color-mix(in srgb, var(--plum-mid) 34%, transparent);
  /* Retained aliases used by older page components while they migrate. */
  --slab-lip: rgba(255,255,255,.08); --slab-lip-hover: rgba(255,255,255,.12);
  --slab-inner: rgba(59,29,95,.08); --slab-inner-hover: rgba(59,29,95,.12);
  --slab-cast: rgba(0,0,0,.24); --slab-cast-hover: rgba(0,0,0,.32); --slab-foot: rgba(0,0,0,.16);
}
[data-theme="dark"] {
  color-scheme: dark;
  --bg: #0a0810; --card: #130f19; --card2: #1b1623; --card-raised: #211a2b;
  --ink: #f4eff8; --muted: #b8adc5; --line: #342b40; --line2: #292232;
  --plum: #c4a9e5; --plum-hover: #875faf; --plum-mid: #c4a9e5; --plum-soft: #b497d8;
  --plum-light: #decaf2; --plum-outline: #765b91; --plum-deep: #c4a9e5; --plum-fill: #704b98;
  --plum-blush: #21182c; --plum-wash: #1c1526; --plum-line: #43324f;
  --green: #91d0a7; --green-bg: #17271e; --green-line: #355b43;
  --orange: #efbd76; --orange-bg: #2d2215; --orange-line: #654c2d;
  --red: #f09aa7; --red-bg: #301b23; --red-line: #683642;
  --blue: #9bbce7; --blue-bg: #192539; --blue-line: #3c5272;
  --shell-bg: #100c16; --shell-ink: #f4eff8; --shell-muted: #b4a9bf;
}
[data-theme="light"] {
  color-scheme: light;
  --ink: #251c30; --ink2: #51475f; --ink3: #71677d;
  --bg: #f6f3f9; --bg2: #f0edf4; --line: #e3dce9; --line2: #d7cfdf;
  --card: #ffffff; --card2: #f7f4fa; --card-raised: #ffffff;
  --card-edge: #ded5e8; --card-side: #e6dfec; --muted: #5f566b;
  --plum: #563477; --plum-hover: #452665; --plum-mid: #654284; --plum-soft: #80639f;
  --plum-light: #654284; --plum-outline: #76568e; --plum-deep: #553477; --plum-fill: #553477;
  --plum-blush: #f2edf7; --plum-wash: #f5f0f8; --plum-line: #ddd2e9;
  --magenta: #614475; --magenta-bg: #f4eff7; --magenta-line: #ded3e7;
  --bone: #3c3247; --bone-wash: #f0edf3;
  --green: #286443; --green-bg: #e8f3eb; --green-line: #c4dfcd;
  --orange: #86520b; --orange-bg: #faf0de; --orange-line: #ecd5aa;
  --red: #a33e52; --red-bg: #fae9ed; --red-line: #edc4cd;
  --blue: #355a8e; --blue-bg: #eaf0f8; --blue-line: #c9d6e9;
  --yellow: #86520b; --blue-50: #eaf0f8; --blue-700: #355a8e;
  --shadow: 0 1px 3px rgba(48,30,62,.05), 0 6px 18px -10px rgba(48,30,62,.16);
  --shadow-lg: 0 3px 8px rgba(48,30,62,.06), 0 18px 42px -22px rgba(48,30,62,.20);
  --shell-bg: #fbf9fd; --shell-ink: #251c30; --shell-muted: #5f566b;
  --shell-line: #e3dce9; --shell-hover: #f4f0f7;
  --shell-active: #eee7f4; --shell-active-line: #d6c7e4;
  --slab-lip: rgba(255,255,255,.9); --slab-lip-hover: rgba(255,255,255,1);
  --slab-inner: rgba(59,29,95,.08); --slab-inner-hover: rgba(59,29,95,.12);
  --slab-cast: rgba(59,29,95,.10); --slab-cast-hover: rgba(59,29,95,.14); --slab-foot: rgba(59,29,95,.06);
}

/* ── Tokens: non-colour scale + type (the colour contract lives in the
   [data-theme] and [data-mode] blocks below; brand plum stays tenant-owned
   via :root/[data-theme] and brandStyle). ───────────────────────────────── */
:root {
  --mono: "Geist Mono", ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  --sans: "Geist", system-ui, -apple-system, "Segoe UI", "Helvetica Neue", Arial, sans-serif;
  --font-body: "Geist", system-ui, -apple-system, "Segoe UI", "Helvetica Neue", Arial, sans-serif;
  --font-display: "Geist", system-ui, -apple-system, "Segoe UI", sans-serif;
  --display: var(--font-display);
  --ease: cubic-bezier(.22, 1, .36, 1);
  --ease-out: cubic-bezier(.22, 1, .36, 1);
  --t-fast: 120ms; --t-base: 180ms; --t-slow: 260ms;
  --ctl-h: 44px;
  --r: 8px; --r-sm: 6px; --radius-sm: 8px; --radius-md: 12px; --radius-lg: 16px;
}
@media (pointer: fine) { :root { --ctl-h: 38px; } }
body { background: var(--bg); font-feature-settings: "tnum" 0, "cv11" 1; }

/* ── The reference's three appearance modes: exact tokens, single source ──
   These are declared after the [data-theme] palette so data-mode is
   the last word on every surface; data-theme never overrides data-mode. */
[data-mode="obsidian"] {
  color-scheme: dark;
  --bg: #08080d; --panel: #0f0f17; --panel2: #161620;
  --line: rgba(255,255,255,.08); --ink: #f0f0f6; --mut: #9292a6;
  --acc: #8b8dff; --on: #0a0b1c;
  --k1: #34d399; --k2: #38bdf8; --k3: #fbbf24; --k4: #a78bfa; --k5: #f472b6;
  --bg2: #0b0b12; --card: var(--panel); --card2: var(--panel2); --card-raised: var(--panel2);
  --ink2: #c9c9d4; --ink3: #a5a5b5; --muted: var(--mut);
  --line2: rgba(255,255,255,.05); --card-edge: var(--line); --card-side: var(--line);
  --shell-bg: #0b0b12; --shell-ink: var(--ink); --shell-muted: var(--mut);
  --shell-line: var(--line); --shell-hover: rgba(255,255,255,.05);
  --shell-active: rgba(139,141,255,.16); --shell-active-line: transparent;
  --logo-acc: #8b8dff; --logo-on: #0a0b1c;
}
[data-mode="ember"] {
  color-scheme: dark;
  --bg: #0b0807; --panel: #150f0c; --panel2: #1f1612;
  --line: rgba(255,235,215,.09); --ink: #f6eee7; --mut: #a29488;
  --acc: #ff8a4c; --on: #1c0b02;
  --k1: #a3e635; --k2: #2dd4bf; --k3: #ffb347; --k4: #c084fc; --k5: #fb7185;
  --bg2: #120c09; --card: var(--panel); --card2: var(--panel2); --card-raised: var(--panel2);
  --ink2: #ddd0c4; --ink3: #b6a695; --muted: var(--mut);
  --line2: rgba(255,235,215,.05); --card-edge: var(--line); --card-side: var(--line);
  --shell-bg: #100b08; --shell-ink: var(--ink); --shell-muted: var(--mut);
  --shell-line: var(--line); --shell-hover: rgba(255,235,215,.05);
  --shell-active: rgba(255,138,76,.16); --shell-active-line: transparent;
  --logo-acc: #ff8a4c; --logo-on: #1c0b02;
}
[data-mode="paper"] {
  color-scheme: light;
  --bg: #f4f4f1; --panel: #ffffff; --panel2: #f6f6f2;
  --line: #e5e7eb; --ink: #15151f; --mut: #6b6b7a;
  --acc: #5b4bff; --on: #ffffff;
  --k1: #059669; --k2: #0284c7; --k3: #d97706; --k4: #7c3aed; --k5: #db2777;
  --bg2: #fbfbfa; --card: var(--panel); --card2: var(--panel2); --card-raised: var(--panel);
  --ink2: #34343f; --ink3: #5c5c6a; --muted: var(--mut);
  --line2: #eef0f2; --card-edge: var(--line); --card-side: var(--line);
  --shell-bg: #fbfbf9; --shell-ink: var(--ink); --shell-muted: var(--mut);
  --shell-line: var(--line); --shell-hover: #f1f1ee;
  --shell-active: color-mix(in srgb, var(--acc) 9%, #fff); --shell-active-line: transparent;
  --logo-acc: #5b4bff; --logo-on: #ffffff;
}

* { box-sizing: border-box; }
button:disabled, .btn[disabled] { opacity: .55; cursor: not-allowed; transform: none; }
.sr-only { position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0; border: 0; clip: rect(0 0 0 0); overflow: hidden; }

a:focus-visible, button:focus-visible, .btn:focus-visible, .iconbtn:focus-visible,
.tabs a:focus-visible, .searchbtn:focus-visible, summary:focus-visible, input:focus-visible, select:focus-visible, textarea:focus-visible {
  outline: 2px solid var(--plum-mid); outline-offset: 2px; box-shadow: var(--focus-ring);
}
html { scroll-behavior: smooth; }
body {
  margin: 0; color: var(--ink);
  background: var(--bg);
  background-attachment: fixed;
  font-family: var(--font-body); font-size: var(--text-md); line-height: var(--leading-copy);
  -webkit-font-smoothing: antialiased; text-rendering: optimizeLegibility;
}
a { color: var(--plum-mid); text-decoration: none; }
a:hover { text-decoration: underline; }

/* Type hierarchy: Manrope for everything — clean, modern, no decorative serif. */
h1 { font-family: var(--font-display); font-weight: 700; font-size: var(--text-2xl); letter-spacing: -.03em; line-height: var(--leading-tight); margin: 0 0 var(--space-2); color: var(--ink); }
h2 { font-family: var(--font-display); font-size: var(--text-xl); font-weight: 650; text-transform: none; letter-spacing: -.02em; line-height: 1.2; color: var(--ink); margin: 0 0 var(--space-3); display: flex; align-items: baseline; gap: var(--space-2); flex-wrap: wrap; }

h2 .small { font-family: var(--font-body); font-weight: 600; text-transform: none; letter-spacing: 0; }
.kicker { font-family: var(--font-body); font-size: 10px; font-weight: 800; text-transform: uppercase; letter-spacing: .18em; color: var(--plum-mid); margin-bottom: 10px; }
.lede { color: var(--muted); font-size: 15px; letter-spacing: .005em; margin: 6px 0 0; max-width: 52ch; }
.sub { color: var(--muted); font-size: 14px; letter-spacing: .005em; margin: 0 0 26px; }

/* Hero — greeting left, one quiet stat right. */
.hero { display: flex; align-items: flex-end; justify-content: space-between; gap: 28px; margin: 8px 0 18px; padding: 26px 30px 22px; border: 1px solid var(--plum-line); border-radius: 12px; background: var(--card); box-shadow: var(--shadow); }
.hero h1 { margin-bottom: 4px; }
.hero .row { display: flex; align-items: center; gap: 14px; flex-wrap: wrap; min-width: 0; }
.hero.hero-center { flex-direction: column; align-items: center; text-align: center; }
.herostat { text-align: right; border-left: 1px solid var(--line); padding-left: 28px; flex: none; }
.herostat .n { font-family: var(--display); font-size: 46px; line-height: 1; color: var(--ink); font-variant-numeric: tabular-nums; }
.herostat .l { color: var(--muted); font-size: 12px; letter-spacing: .06em; text-transform: uppercase; font-weight: 700; margin-top: 6px; }
@media (max-width: 760px) { .hero { flex-direction: column; align-items: flex-start; } .herostat { border-left: none; padding-left: 0; text-align: left; } }

/* ── Cards ─────────────────────────────────────────────────────────────── */
.card { background: var(--card); border: 1px solid var(--line); border-radius: var(--radius-lg); padding: 28px 32px; margin-bottom: 24px; box-shadow: var(--shadow); transition: box-shadow .2s ease, border-color .2s ease; }
.card:hover { box-shadow: var(--shadow-lg); }
.card.nopad { padding: 0; overflow: hidden; }
.card-head { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; padding: 20px 24px 0; }
.card-head h2 { margin: 0; }
.card .kv { margin: 4px 0 0; }
.cols { display: grid; grid-template-columns: 1fr 1fr; gap: 36px; align-items: start; }
.cols.wide { grid-template-columns: 7fr 3fr; }
.cols > .card { margin-bottom: 24px; }
.cols3 { display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 28px; align-items: start; }
@media (max-width: 1000px) { .cols3 { grid-template-columns: 1fr; } }
@media (max-width: 1000px) { .cols, .cols.wide { grid-template-columns: 1fr; } }
.tpl-split { display: grid; grid-template-columns: minmax(0,1.2fr) minmax(0,1fr); gap: 22px; }
@media (max-width: 900px) { .tpl-split { grid-template-columns: 1fr; } }

/* Key|value rows: the quiet replacement for stat-card grids. */
.kv { display: grid; gap: 0; font-size: 13.5px; }
.kv > div { display: flex; justify-content: space-between; align-items: baseline; gap: 16px; padding: 9px 0; border-bottom: 1px solid var(--line2); }
.kv > div:last-child { border-bottom: none; }
.kv span { color: var(--muted); }
.kv b { font-weight: 700; text-align: right; font-variant-numeric: tabular-nums; }
.kv dt { color: var(--muted); font-weight: 600; } .kv dd { margin: 0; }
.stat { border: 1px solid var(--line); border-radius: 10px; padding: 16px 18px; background: var(--card); }
.stat .n { font-family: var(--display); font-size: 30px; line-height: 1.1; font-variant-numeric: tabular-nums; }
.stat .l { color: var(--muted); font-size: 11px; text-transform: uppercase; letter-spacing: .1em; margin-top: 4px; font-weight: 700; }
.stat.alert .n { color: var(--red); }
.grid.stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px; margin-bottom: 18px; }

/* Attention list — numbers and words, no coloured tiles. */
.attn-row { display: flex; align-items: center; gap: 16px; padding: 12px 24px; border-bottom: 1px solid var(--line2); color: var(--ink); text-decoration: none; transition: background .12s; }
.attn-row:last-child { border-bottom: none; }
.attn-row:hover { background: var(--card2); text-decoration: none; }
.attn-row .n { font-family: var(--display); font-size: 24px; min-width: 44px; text-align: right; font-variant-numeric: tabular-nums; }
.attn-row .t-red { color: var(--red); } .attn-row .t-orange { color: var(--orange); }
.attn-row .t-blue { color: var(--blue); } .attn-row .t-green { color: var(--green); }
.attn-row .l { font-size: 13.5px; font-weight: 600; }
.attn-row .arrow { margin-left: auto; color: var(--muted); transition: transform .15s, color .15s; }
.attn-row:hover .arrow { transform: translateX(3px); color: var(--plum); }
/* attention grid — the dashboard tiles */
.attn-banner { border-left: 2px solid var(--plum-mid); }
.attn-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(215px, 1fr)); gap: 10px; }
.attn { display: flex; gap: 10px; align-items: center; text-decoration: none; color: var(--ink); background: var(--card); border: 1px solid var(--line); border-radius: 8px; padding: 11px 13px; font-size: 12.5px; font-weight: 600; transition: border-color .15s; }
.attn:hover { border-color: var(--plum-soft); text-decoration: none; }
.attn .n { font-size: 18px; font-weight: 800; font-variant-numeric: tabular-nums; min-width: 26px; text-align: center; }
.attn.b-red .n { color: var(--red); } .attn.b-orange .n { color: var(--orange); }
.attn.b-blue .n { color: var(--blue); } .attn.b-green .n { color: var(--green); }
.barwrap { background: var(--line2); border-radius: 99px; height: 8px; overflow: hidden; }
.bar { background: var(--plum-mid); height: 100%; border-radius: 99px; }

/* ── Tables ────────────────────────────────────────────────────────────── */
table { width: 100%; border-collapse: collapse; font-size: 13.5px; }
th { text-align: left; font-size: 10.5px; text-transform: uppercase; letter-spacing: .08em; color: var(--muted); font-weight: 750; padding: 14px 20px 12px; border-bottom: 1px solid var(--line); background: transparent; }
td { padding: 14px 20px; border-bottom: 1px solid var(--line2); vertical-align: middle; }
.card:not(.nopad) th, .card:not(.nopad) td { padding-left: 0; padding-right: 14px; }
.card:not(.nopad) th:first-child, .card:not(.nopad) td:first-child { padding-left: 0; }
tr:last-child td { border-bottom: none; }
table tr { transition: background .12s ease; }
.card.nopad table tr:hover td { background: var(--plum-wash); }
.card.nopad table { margin-top: 14px; }
.card.nopad table tr:hover td a { color: var(--plum-deep); }

/* ── Badges & avatars ──────────────────────────────────────────────────── */
.badge { display: inline-flex; align-items: center; gap: 5px; border-radius: 5px; padding: 2px 9px; font-size: 11px; font-weight: 800; letter-spacing: .03em; border: 1px solid transparent; white-space: nowrap; }
.b-red { background: var(--red-bg); color: var(--red); border-color: var(--red-line); }
.b-green { background: var(--green-bg); color: var(--green); border-color: var(--green-line); }
.b-orange { background: var(--orange-bg); color: var(--orange); border-color: var(--orange-line); }
.b-blue { background: var(--blue-bg); color: var(--blue); border-color: var(--blue-line); }
.b-gray { background: var(--card2); color: var(--muted); border-color: var(--line); }
.b-magenta { background: var(--magenta-bg); color: var(--magenta); border-color: var(--magenta-line); }
.b-purple { background: var(--plum-wash); color: var(--plum); border-color: var(--plum-line); }
.bdot { font-size: 9px; line-height: 1; display: inline-block; transform: translateY(-.5px); }
.scorewrap { display: inline-flex; align-items: center; gap: 8px; }
.scorebar { display: inline-block; width: 74px; height: 6px; border-radius: 4px; background: var(--line); overflow: hidden; vertical-align: middle; }
.scorebar-fill { display: block; height: 100%; border-radius: 4px; }
.scorebar-fill.good { background: var(--plum-fill); }
.scorebar-fill.low { background: var(--orange); }
.avatar { border-radius: 50%; display: inline-flex; align-items: center; justify-content: center; color: #fff; font-weight: 800; flex: none; letter-spacing: .02em; }
.nameline { display: flex; align-items: center; gap: 9px; }
.pill { background: var(--plum-mid); color: #fff; border-radius: 999px; padding: 1px 8px; font-size: 11px; font-weight: 800; margin-left: 8px; }

/* ── Buttons: boringly confident ───────────────────────────────────────── */
.btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 7px;
  background: var(--plum-fill); color: #fff; border: 1px solid transparent; border-radius: var(--radius-sm);
  min-height: 44px;
  box-shadow: var(--shadow);
  padding: 10px 18px; font-family: inherit; font-size: 13.5px; font-weight: 650; letter-spacing: .01em;
  cursor: pointer; text-decoration: none; transition: background .18s, box-shadow .18s, transform .15s, border-color .15s, color .15s;
}
.btn:hover { background: var(--plum-hover); text-decoration: none; box-shadow: 0 4px 14px -4px rgba(59,29,95,.35); transform: translateY(-1px); }
.btn:active { transform: none; box-shadow: none; }
.btn.ghost { background: transparent; color: var(--ink); border-color: var(--line); box-shadow: none; }
.btn.ghost:hover { border-color: var(--plum-soft); color: var(--plum-deep); background: var(--plum-wash); box-shadow: none; }
.btn.danger { background: var(--red); }
.btn.danger:hover { background: color-mix(in srgb, var(--red) 88%, black); }
.btn.ghost.danger { background: transparent; color: var(--red); border-color: var(--red-line); }
.btn.ghost.danger:hover { background: var(--red-bg); border-color: var(--red); }
.btn.small { min-height: 44px; padding: 7px 12px; font-size: 12px; border-radius: 7px; }

/* ── Forms ─────────────────────────────────────────────────────────────── */
label { display: block; font-size: 12px; font-weight: 700; color: var(--muted); margin: 12px 0 5px; letter-spacing: .02em; }
input:not([type="checkbox"]):not([type="radio"]):not([type="hidden"]), select, textarea {
  width: 100%; min-height: 44px; background: var(--card); border: 1px solid var(--line); border-radius: 8px;
  color: var(--ink); font-family: inherit; font-size: 13.5px; padding: 9px 12px; transition: border-color .15s, box-shadow .15s;
}
button { font: inherit; }
input[type="checkbox"], input[type="radio"] { width: auto; min-width: 20px; min-height: 20px; accent-color: var(--plum-mid); }
input:focus, select:focus, textarea:focus { outline: none; border-color: var(--plum-mid); box-shadow: 0 0 0 3px color-mix(in srgb, var(--plum-mid) 18%, transparent); }
input::placeholder, textarea::placeholder { color: color-mix(in srgb, var(--muted) 70%, transparent); }
.formrow { display: flex; gap: 14px; flex-wrap: wrap; align-items: flex-end; }
.formrow > div { flex: 1; min-width: 150px; }
input[type="checkbox"] { width: auto; }

/* ── Tabs (filters) ────────────────────────────────────────────────────── */
.tabs { display: flex; gap: 8px; flex-wrap: wrap; margin: 6px 0 22px; }
.tabs a { padding: 7px 16px; border-radius: 8px; border: 1px solid var(--line); background: transparent; color: var(--muted); font-weight: 700; font-size: 12.5px; text-decoration: none; transition: all .15s; }
.tabs a:hover { color: var(--plum); border-color: var(--plum-soft); text-decoration: none; }
.tabs a.on { background: var(--plum-fill); color: #fff; border-color: var(--plum-mid); box-shadow: 0 2px 8px -3px color-mix(in srgb, var(--plum-mid) 60%, transparent); }
.tabs a.on:hover { color: #fff; }

/* ── Gauges: v3 dashboard dials — 240° sweep, thin track, knob ───────── */
.gauges { display: grid; grid-template-columns: repeat(auto-fit, minmax(148px, 1fr)); gap: 14px; }
.gauge {
  display: flex; flex-direction: column; align-items: center; gap: 8px; text-align: center;
  background: var(--card); border: 1px solid var(--line); border-radius: var(--r);
  padding: 20px 14px 16px; text-decoration: none; box-shadow: var(--sh);
  transition: transform .18s ease, box-shadow .18s ease, border-color .18s ease;
}
.gauge:hover { transform: translateY(-2px); border-color: var(--plum-outline); box-shadow: var(--sh2); text-decoration: none; }
.g-ring { position: relative; display: block; width: min(180px, 100%); margin-inline: auto; aspect-ratio: 200 / 170; }
.g-ring .gsvg { display:block; width:100%; height:100%; overflow:visible; }
.gauge .g-l { font-size: 12px; font-weight: 700; letter-spacing: .02em; color: var(--ink2); margin-top: 0; }
.gauge .g-c { font-size: 11px; color: var(--ink3); }
.gauge.g-purple .g-l { color: var(--plum-mid); }
.gauge.g-green .g-l { color: var(--green); }
.gauge.g-orange .g-l, .gauge.g-red .g-l { color: var(--orange); }
.gauge.g-blue .g-l { color: var(--blue); }
.gauge:hover .g-l { color: var(--plum-mid); }
/* Status tint stays subtle and follows the active theme. */
.gauge.g-blue { background: var(--card); border-color: var(--line); }
.gauge.g-green { background: color-mix(in srgb, var(--green-bg) 45%, var(--card)); border-color: var(--green-line); }
.gauge.g-orange { background: color-mix(in srgb, var(--orange-bg) 45%, var(--card)); border-color: var(--orange-line); }
.gauge.g-yellow { background: color-mix(in srgb, var(--orange-bg) 45%, var(--card)); border-color: var(--orange-line); }
.gauge.g-red { background: color-mix(in srgb, var(--red-bg) 45%, var(--card)); border-color: var(--red-line); }
.dotk{ display:inline-block; width:7px; height:7px; border-radius:50%; margin-right:6px; vertical-align:1px; }
/* Dashboard components: concise, semantic and theme-token driven. */
.overview-header {
  display: grid;
  grid-template-columns: minmax(0, 1.4fr) minmax(240px, .8fr);
  gap: 20px 32px;
  align-items: start;
  max-width: 1510px;
  margin: 0 auto 18px;
  padding: clamp(20px, 3vw, 32px);
  background: var(--card);
  border: 1px solid var(--line);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow);
}
.overview-title .eyebrow, .automation-summary .eyebrow {
  margin: 0 0 7px;
  color: var(--plum-mid);
  font-size: 11px;
  font-weight: 800;
  letter-spacing: .12em;
  text-transform: uppercase;
}
.overview-title h1 { margin: 0 0 8px; font-size: clamp(30px, 3.3vw, 42px); }
.overview-title .lede { max-width: 66ch; margin: 0; font-size: 15px; }
.overview-controls { display: grid; align-content: start; gap: 9px; min-width: 0; }
.overview-controls .badge { white-space: normal; line-height: 1.4; padding: 8px 10px; }
.overview-controls .btn { width: 100%; }
.overview-stats {
  grid-column: 1 / -1;
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px;
  margin: 0;
  padding: 16px 0 0;
  border-top: 1px solid var(--line);
}
.overview-stats > div { min-width: 0; }
.overview-stats dt { color: var(--muted); font-size: 12px; }
.overview-stats dd { margin: 2px 0 0; color: var(--ink); font-size: 22px; font-weight: 750; font-variant-numeric: tabular-nums; }
.dashboard-content { max-width: 1510px; margin: 0 auto; padding: 0; }
.overview-counts { padding: 22px 24px; }
.section-heading { display:flex; justify-content:space-between; align-items:flex-end; gap:14px; margin-bottom:16px; }
.section-heading h2 { margin:0; }
.section-heading p { margin:4px 0 0; color:var(--muted); }
.overview-count-grid { display:grid; grid-template-columns:repeat(4,minmax(0,1fr)); gap:10px; }
.overview-count {
  display:grid; grid-template-rows:auto 1fr auto; gap:5px; min-width:0; min-height:112px;
  padding:14px 16px; border:1px solid var(--line); border-radius:var(--radius-md);
  background:var(--card2); color:var(--ink); text-decoration:none;
}
.overview-count:hover { border-color:var(--plum-outline); background:var(--plum-wash); text-decoration:none; }
.overview-count > span { color:var(--muted); font-size:12px; font-weight:700; }
.overview-count strong { color:var(--plum-mid); font-size:30px; line-height:1.1; font-variant-numeric:tabular-nums; }
.overview-count small { color:var(--muted); font-size:12px; }
.sec { padding:20px 24px; }
.sh { display:flex; justify-content:space-between; align-items:flex-end; gap:12px; margin-bottom:16px; }
.sh h2 { margin:0; }
.sh p { color:var(--muted); font-size:13px; margin:4px 0 0; }
.cols-v3 { display:grid; grid-template-columns:minmax(0,1.6fr) minmax(260px,1fr); gap:18px; margin:0 0 22px; }
.card-v3 { min-width:0; background:var(--card); border:1px solid var(--line); border-radius:var(--radius-lg); box-shadow:var(--shadow); }
.card-v3 .ch { display:flex; justify-content:space-between; align-items:center; gap:12px; padding:18px 20px 12px; }
.card-v3 .ch h3 { font-size:16px; font-weight:700; letter-spacing:-.015em; margin:0; }
.card-v3 .ch a { font-size:13px; color:var(--plum-mid); font-weight:650; }
.tbl-v3 .r { display:grid; grid-template-columns:minmax(0,1fr) 130px 72px; gap:12px; align-items:center; min-height:60px; padding:12px 20px; border-top:1px solid var(--line); text-decoration:none; color:inherit; }
.tbl-v3 .r:hover { background:var(--card2); text-decoration:none; }
.tbl-v3 .r > div { min-width:0; }
.tbl-v3 b { font-weight:700; font-size:14px; display:block; }
.tbl-v3 small { color:var(--muted); font-size:12px; display:block; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.st { display:inline-flex; align-items:center; gap:7px; font-size:12px; font-weight:700; color:var(--ink); padding:4px 9px; border-radius:var(--radius-pill); justify-self:start; }
.st.s-r { background:var(--red-bg); color:var(--red); }
.st.s-o { background:var(--orange-bg); color:var(--orange); }
.st.s-g { background:var(--green-bg); color:var(--green); }
.st.s-n { background:var(--card2); color:var(--muted); }
.st i { width:8px; height:8px; border-radius:50%; flex:none; }
.age { text-align:right; color:var(--muted); font-size:12px; font-variant-numeric:tabular-nums; }
.chart { padding:0 20px 20px; }
.bars { display:flex; align-items:flex-end; gap:12px; height:120px; padding-top:8px; border-bottom:1px solid var(--line); }
.bars div { flex:1; min-width:0; border-radius:6px 6px 2px 2px; position:relative; display:flex; flex-direction:column; overflow:visible; }
.bars div i { display:block; width:100%; min-height:2px; border-radius:6px 6px 2px 2px; }
.bars div span { position:absolute; top:-20px; left:50%; transform:translateX(-50%); font-size:11px; color:var(--muted); }
.days { display:flex; gap:8px; margin-top:8px; font-size:11px; color:var(--muted); }
.days span { flex:1; text-align:center; }
.mix { display:flex; height:8px; border-radius:99px; overflow:hidden; gap:2px; margin:6px 0 16px; }
.mix i { display:block; }
.leg { display:grid; gap:10px; font-size:13px; }
.leg div { display:flex; align-items:center; justify-content:space-between; color:var(--muted); }
.leg b { color:var(--ink); font-weight:700; font-variant-numeric:tabular-nums; }
.big { display:flex; align-items:baseline; gap:8px; margin:2px 0 14px; }
.big b { font-size:32px; font-weight:750; letter-spacing:-.035em; }
.big span { font-size:12px; color:var(--muted); }
.automation-summary {
  display:grid; grid-template-columns:minmax(180px,.7fr) minmax(0,1.3fr) minmax(0,1.3fr) auto;
  align-items:center; gap:12px 18px; margin:20px 0 0; padding:18px 20px;
  border:1px solid var(--plum-line); border-radius:var(--radius-lg); background:var(--plum-wash);
}
.automation-summary h2 { margin:0; font-size:17px; }
.automation-summary p { margin:0; color:var(--muted); font-size:13px; line-height:1.5; }
.automation-summary .eyebrow { margin-bottom:4px; }
@media (max-width: 1000px) { .cols-v3 { grid-template-columns:1fr; } .automation-summary { grid-template-columns:1fr 1fr; } }
@media (max-width: 720px) {
  .overview-header { grid-template-columns:1fr; gap:16px; padding:20px 18px; }
  .overview-controls { grid-template-columns:1fr; }
  .overview-stats { grid-template-columns:repeat(3,minmax(0,1fr)); }
  .overview-stats dd { font-size:19px; }
  .overview-counts { padding:18px 16px; }
  .overview-count-grid { grid-template-columns:repeat(2,minmax(0,1fr)); }
  .section-heading { align-items:flex-start; flex-direction:column; }
  .sec { padding:18px 16px; }
  .tbl-v3 .r { grid-template-columns:minmax(0,1fr) auto; padding:12px 16px; }
  .tbl-v3 .age { display:none; }
  .automation-summary { grid-template-columns:1fr; align-items:start; }
}
@media (max-width: 420px) {
  .overview-stats { gap:8px; }
  .overview-stats dt { font-size:11px; }
  .overview-stats dd { font-size:17px; }
  .overview-count { padding:12px; min-height:104px; }
  .overview-count strong { font-size:26px; }
  .days { gap:3px; font-size:10px; }
}

/* Semantic form controls & restrained scrollbars */
input[type="checkbox"], input[type="radio"] { accent-color: var(--plum-mid); }
* { scrollbar-width: thin; scrollbar-color: var(--plum-soft) transparent; }
*::-webkit-scrollbar { width: 9px; height: 9px; }
*::-webkit-scrollbar-thumb { background: color-mix(in srgb, var(--plum-soft) 80%, transparent); border-radius: 99px; }
*::-webkit-scrollbar-thumb:hover { background: var(--plum-mid); }
*::-webkit-scrollbar-track { background: transparent; }
::selection { background: color-mix(in srgb, var(--plum-mid) 30%, transparent); }
summary { color: var(--plum-mid); }
input:checked + span, .chk { accent-color: var(--plum-mid); }
.tabs a .cnt { opacity: .7; font-weight: 800; margin-left: 6px; font-variant-numeric: tabular-nums; }

/* ── Round 18: queue tabs, chips, rule builder, evaluation panel ───────── */
.queue-tabs { display: flex; gap: 10px; flex-wrap: wrap; margin: 4px 0 18px; }
.stat-mini { flex: 1; min-width: 150px; border: 1px solid var(--line); border-radius: 10px; padding: 12px 16px; background: var(--card); text-decoration: none; color: inherit; transition: all .15s; }
.stat-mini:hover { border-color: var(--plum-soft); text-decoration: none; }
.stat-mini.sel { border-color: var(--plum-mid); background: var(--plum-wash); box-shadow: 0 2px 8px -3px color-mix(in srgb, var(--plum-mid) 55%, transparent); }
.stat-mini .n { font-family: var(--display); font-size: 26px; line-height: 1.1; font-variant-numeric: tabular-nums; display: block; }
.stat-mini.sel .n { color: var(--plum); }
.stat-mini .l { display: block; color: var(--muted); font-size: 11px; text-transform: uppercase; letter-spacing: .09em; font-weight: 700; margin-top: 3px; }
.chips { display: flex; gap: 8px; flex-wrap: wrap; padding: 14px 20px; border-bottom: 1px solid var(--line2); }
.chip { padding: 5px 13px; border-radius: 999px; border: 1px solid var(--line); background: transparent; color: var(--muted); font-weight: 700; font-size: 12px; text-decoration: none; }
.chip:hover { color: var(--plum); border-color: var(--plum-soft); text-decoration: none; }
.chip.sel { background: var(--plum-fill); border-color: var(--plum-fill); color: #fff; }
.inline { display: flex; gap: 10px; flex-wrap: wrap; align-items: center; margin: 0 0 16px; }
.inline > input, .inline > select { width: auto; }
.row { display: flex; gap: 10px; flex-wrap: wrap; align-items: center; }
.ctr { text-align: center; }
.ruletable { width: 100%; border-collapse: collapse; margin-top: 8px; }
.ruletable th { text-align: left; font-size: 11px; text-transform: uppercase; letter-spacing: .09em; color: var(--muted); font-weight: 800; padding: 6px 10px; border-bottom: 1px solid var(--line); }
.ruletable td { padding: 8px 10px; border-bottom: 1px solid var(--line2); font-size: 13.5px; }
.ruletable tr:last-child td { border-bottom: none; }
.mk { width: 20px; height: 20px; border-radius: 50%; display: inline-flex; align-items: center; justify-content: center; font-size: 12px; font-weight: 800; flex: none; }
.mk.ok { background: var(--green-bg); color: var(--green); }
.mk.no { background: var(--red-bg); color: var(--red); }
.mk.opt { background: var(--card2); color: var(--muted); }
.routing-block { border-radius: 10px; padding: 14px 18px; border: 1px solid var(--line); font-size: 13.5px; }
.routing-block.b-green { background: var(--green-bg); border-color: var(--green-line); color: var(--green); }
.routing-block.b-orange { background: var(--orange-bg); border-color: var(--orange-line); color: var(--orange); }
.routing-block.b-blue { background: var(--blue-bg); border-color: var(--blue-line); color: var(--blue); }
.routing-block.b-red { background: var(--red-bg); border-color: var(--red-line); color: var(--red); }
.routing-block.b-purple { background: var(--plum-wash); border-color: var(--plum-line); color: var(--plum); }
.routing-block .small, .routing-block .muted { color: inherit; opacity: .8; }
.decision-form { margin-top: 14px; border: 1px dashed var(--line); border-radius: 10px; padding: 16px 18px; }
.decision-form .row > select, .decision-form .row > input { width: auto; flex: 1; min-width: 180px; margin: 0; }
.btn.danger { background: var(--red); border-color: var(--red); color: #fff; }
.btn.danger:hover { filter: brightness(.94); color: #fff; }
.node-row { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; padding: 6px 0; border-bottom: 1px dashed var(--line2); }
.node-row select, .node-row input { width: auto; margin: 0; }
.node-add { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; padding: 6px 0; }

/* ── Activity / alert feeds ────────────────────────────────────────────── */
.feed { padding: 6px 0; }
.feed-row { display: flex; gap: 14px; align-items: baseline; padding: 9px 24px; border-bottom: 1px solid var(--line2); font-size: 13px; }
.feed-row:last-child { border-bottom: none; }
.feed-row.read { opacity: .6; }
.feed-when { color: var(--muted); font-size: 12px; min-width: 108px; flex: none; font-variant-numeric: tabular-nums; }
.feed-actor { min-width: 72px; flex: none; font-size: 12px; }
.feed-event { font-weight: 700; flex: none; }
.feed-detail { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.feed-msg { flex: 1; }
.feed-row .badge { align-self: center; flex: none; }

/* ── Empty states ──────────────────────────────────────────────────────── */
.empty { padding: 40px 24px; text-align: center; color: var(--muted); }
.empty p { margin: 0 0 14px; font-size: 14px; }

/* ── Mail window (gmail folders) ─────────────────────────────────────────── */
.mail-wrap { display: flex; gap: 24px; align-items: flex-start; min-width: 0; }
.mail-side { width: 216px; flex: 0 0 216px; position: sticky; top: 84px; }
.mail-content { flex: 1; min-width: 0; max-width: 100%; }
.mail-thread-link:focus-visible { outline: 2px solid var(--plum-mid); outline-offset: 3px; border-radius: 3px; }
.mail-fold { display: flex; align-items: center; gap: 10px; padding: 8px 12px; border-radius: 8px; font-size: 13.5px; color: var(--ink); margin-bottom: 1px; }
.mail-fold .icn { color: var(--muted); }
.mail-fold:hover { background: var(--card2); }
.mail-fold.active { background: var(--plum-wash); color: var(--plum); font-weight: 700; }
.mail-fold.active .icn { color: var(--plum); }
.mail-count { margin-left: auto; font-size: 12px; font-family: var(--font-body); }
.starbtn { border: 0; background: none; padding: 2px; cursor: pointer; color: var(--plum-line); display: inline-flex; }
.starbtn:hover { color: var(--plum-mid); }
.starbtn.on { color: var(--plum); }
@media (max-width: 860px) { .mail-wrap { flex-direction: column; } .mail-side { width: 100%; flex: none; position: static; } .mail-content { width: 100%; } }

/* ── Case file components ──────────────────────────────────────────────── */
.case-grid { display: grid; grid-template-columns: minmax(0, 13fr) minmax(300px, 7fr); gap: 32px; align-items: start; }
.case-main > .card { margin-bottom: 36px; padding: 32px 34px; }
.case-main .card h2 { margin-bottom: 18px; }
.case-main dl.kv { gap: 14px 28px; }
.case-side { position: sticky; top: 84px; max-height: calc(100vh - 104px); overflow-y: auto; padding: 2px 6px 24px 2px; }
.case-side .card { padding: 26px 28px; margin-bottom: 24px; }
.case-side .card h2 { margin-bottom: 16px; }
.actionlist { display: grid; gap: 9px; }
.actionlist .btn { width: 100%; justify-content: flex-start; text-align: left; }
@media (max-width: 1000px) { .case-grid { grid-template-columns: 1fr; } .case-side { position: static; max-height: none; overflow: visible; } }
dl.kv { display: grid; grid-template-columns: max-content 1fr; gap: 10px 26px; font-size: 13.5px; }
dl.kv dt { color: var(--muted); font-weight: 600; }
dl.kv dd { margin: 0; overflow-wrap: anywhere; }
.stepper { display: flex; align-items: center; flex-wrap: wrap; gap: 2px; margin: 4px 0 18px; }
.stepper .step { display: flex; align-items: center; gap: 7px; font-size: 12px; font-weight: 700; color: var(--muted); }
.stepper .step .dot { width: 24px; height: 24px; border-radius: 50%; display: inline-flex; align-items: center; justify-content: center; background: var(--card2); font-size: 11px; font-weight: 800; }
.stepper .step.done { color: var(--green); }
.stepper .step.done .dot { background: var(--green-bg); color: var(--green); }
.stepper .step.current { color: var(--plum); }
.stepper .step.current .dot { background: var(--plum-wash); color: var(--plum); box-shadow: 0 0 0 3px var(--plum-line); }
.stepper .step-line { width: 22px; height: 2px; background: var(--line); margin: 0 6px; border-radius: 2px; }
.checklist { display: grid; gap: 6px; font-size: 14px; }
.checklist .ok { color: var(--green); font-weight: 800; }
.checklist .no { color: var(--red); font-weight: 800; }
.emailcard { border: 1px solid var(--line); border-radius: 10px; padding: 14px 16px; margin-bottom: 12px; background: var(--card2); }
.emailcard.out { background: var(--plum-wash); border-color: var(--plum-line); }
.emailcard pre { white-space: pre-wrap; font-size: 12.5px; color: var(--muted); margin: 8px 0 0; font-family: inherit; }
.note { background: var(--bone-wash); border: 1px solid color-mix(in srgb, var(--bone) 30%, transparent); border-radius: 8px; padding: 10px 14px; margin-bottom: 8px; font-size: 13.5px; }
.note .meta { color: var(--muted); font-size: 12px; margin-top: 3px; }
.timeline .ev { padding: 9px 0; border-bottom: 1px dashed var(--line); font-size: 13px; }
.timeline .ev:last-child { border-bottom: none; }
.timeline .t { color: var(--muted); font-size: 11.5px; }
.excerpt summary { cursor: pointer; color: var(--plum); font-weight: 700; }
.excerpt pre { background: var(--card2); border: 1px solid var(--line); border-radius: 8px; padding: 10px; font-size: 11.5px; overflow-x: auto; max-height: 260px; }
.changed { background: var(--blue-bg); border: 1px solid var(--blue-line); border-radius: 10px; padding: 12px 16px; margin-bottom: 18px; font-size: 13.5px; }
.changed b { color: var(--blue); }
.taskrow { display: flex; gap: 8px; align-items: center; padding: 6px 0; border-bottom: 1px dashed var(--line); font-size: 13.5px; }
.taskrow.done span.t { text-decoration: line-through; color: var(--muted); }
.steps { list-style: none; margin: 0; padding: 0; }
.steps li { position: relative; padding: 0 0 20px 30px; border-left: 2px solid var(--line); margin-left: 10px; }
.steps li::before { content: ""; position: absolute; left: -7px; top: 2px; width: 12px; height: 12px; border-radius: 50%; background: var(--plum-mid); box-shadow: 0 0 0 4px var(--plum-wash); }
.steps li:last-child { border-left-color: transparent; }
.steps .k { font-weight: 800; font-size: 13.5px; }
.steps .d { font-size: 12.5px; color: var(--muted); white-space: pre-wrap; }
.steps li.flag::before { background: var(--orange); box-shadow: 0 0 0 4px var(--orange-bg); }
.steps li.verdict::before { background: var(--green); box-shadow: 0 0 0 4px var(--green-bg); }
.resp-preview { background: var(--card2); border: 1px dashed var(--line); border-radius: 8px; padding: 14px 16px; font-size: 13px; white-space: pre-wrap; max-height: 260px; overflow: auto; margin: 12px 0; }
.heldnote { display: inline-flex; align-items: center; gap: 6px; background: var(--orange-bg); color: var(--orange); border: 1px solid var(--orange-line); border-radius: 6px; padding: 2px 9px; font-size: 11.5px; font-weight: 800; }

/* ── Login ─────────────────────────────────────────────────────────────── */
.loginbox { max-width: 400px; margin: 9vh auto; border-radius: 12px; position: relative; overflow: hidden; }
.loginbox::before { content: ""; position: absolute; top: 0; left: 0; right: 0; height: 4px; background: var(--plum-fill); }
.loginbox .crest { display: flex; justify-content: center; margin: 4px auto 18px; }
.loginbox h1 { font-size: 32px; }
.publicbar { display: flex; align-items: center; gap: 14px; padding: 16px 32px; border-bottom: 1px solid var(--line); }
.publicbar .brand { display: flex; align-items: center; gap: 12px; }
.publicbar nav { margin-left: auto; display: flex; gap: 14px; align-items: center; }

/* ── Premium notification banner ──────────────────────────────────────── */
.flash {
  position: fixed; right: 24px; bottom: 24px; z-index: 320; width: min(390px, calc(100vw - 32px));
  background: color-mix(in srgb, var(--card) 96%, var(--plum-wash)); color: var(--ink);
  border: 1px solid var(--plum-line); border-radius: 14px; padding: 16px 18px 17px;
  font-size: 13.5px; line-height: 1.55; font-weight: 650; box-shadow: var(--shadow-lg);
  animation: noticeIn .52s cubic-bezier(.16,1,.3,1) both; cursor: pointer; overflow: hidden;
  backdrop-filter: blur(18px);
}
.flash::before { content: ""; position: absolute; inset: 0 auto 0 0; width: 3px; background: var(--plum); }
.flash::after { content: ""; position: absolute; left: 0; bottom: 0; height: 2px; width: 100%; background: var(--plum-mid); transform-origin: left; animation: noticeLife 5.2s linear both; opacity: .72; }
.flash.err { border-color: var(--red-line); }
.flash.err::before, .flash.err::after { background: var(--red); }
.flash.bye { opacity: 0; transform: translateY(12px) scale(.98); transition: opacity .24s ease, transform .24s ease; }
@keyframes noticeIn { from { opacity: 0; transform: translateY(20px) scale(.96); } 55% { opacity: 1; transform: translateY(-3px) scale(1.005); } to { opacity: 1; transform: none; } }
@keyframes noticeLife { from { transform: scaleX(1); } to { transform: scaleX(0); } }

/* ── Skeleton utility ─────────────────────────────────────────────────── */
.skeleton { position: relative; overflow: hidden; background: var(--card2); border-radius: 7px; color: transparent !important; }
.skeleton::after { content: ""; position: absolute; inset: 0; transform: translateX(-100%); background: color-mix(in srgb, var(--plum-wash) 80%, transparent); animation: skeletonSweep 1.25s ease-in-out infinite; }
@keyframes skeletonSweep { to { transform: translateX(100%); } }

/* ── Command palette ───────────────────────────────────────────────────── */
.palette { position: fixed; inset: 0; z-index: 200; display: none; align-items: flex-start; justify-content: center; background: rgba(19,17,23,.45); backdrop-filter: blur(4px); padding-top: 12vh; }
.palette.open { display: flex; }
.palette-box { width: min(620px, 92vw); background: var(--card); border: 1px solid var(--line); border-radius: 12px; box-shadow: var(--shadow-lg); overflow: hidden; animation: rise .18s ease both; }
.palette-box input { border: none; border-radius: 0; padding: 16px 18px; font-size: 15px; background: transparent; box-shadow: none; }
.palette-box input:focus { box-shadow: none; }
#palette-res { border-top: 1px solid var(--line); max-height: 330px; overflow-y: auto; }
.pal-item { display: flex; gap: 12px; align-items: center; padding: 11px 16px; cursor: pointer; border-bottom: 1px solid var(--line2); font-size: 13.5px; }
.pal-item:hover, .pal-item.sel { background: var(--plum-wash); }
.pal-item .hint { margin-left: auto; color: var(--muted); font-size: 11.5px; }
.palette-keys { display: flex; gap: 14px; padding: 9px 16px; border-top: 1px solid var(--line); color: var(--muted); font-size: 11.5px; background: var(--card2); }

/* ── Misc ──────────────────────────────────────────────────────────────── */
.mono { font-family: var(--mono); font-size: .95em; }
.muted { color: var(--muted); } .small { font-size: 12.5px; } .right { text-align: right; } .nowrap { white-space: nowrap; }
td, dd { overflow-wrap: break-word; }
.overdue { color: var(--red); font-weight: 700; }
.center { text-align: center; }
.icn { display: inline-flex; } .icn svg { width: 100%; height: 100%; }
details > summary { list-style: none; } details > summary::-webkit-details-marker { display: none; }
::selection { background: color-mix(in srgb, var(--plum-mid) 25%, transparent); }
.crest { display: inline-flex; align-items: center; flex: none; }
.crest img { height: 100%; width: auto; display: block; }
.crest .logo-w { display: none; }
[data-theme="dark"] .crest .logo-c { display: none; }
[data-theme="dark"] .crest .logo-w { display: block; }
/* OR-3: wide content (tables, strips) scrolls INSIDE its own container —
   the page itself never grows horizontal scrollbars. */
section, .card, .loginbox { max-width: 100%; overflow-x: auto; }
table { max-width: 100%; }
select, input[type="text"], input[type="password"], input[type="email"], textarea { max-width: 100%; }
.case-grid > * { min-width: 0; }
@media (max-width: 900px) { .card table { display: block; overflow-x: auto; } }
@media (max-width: 480px) {
  .userchip div { display: none; }
  .kbd { display: none; }
}
/* ── Case file: premium intake operations dashboard ─────────────────── */
/* Identity header | the applicant is unmistakable in two seconds. */
.case-head { display: flex; align-items: flex-start; gap: 20px; flex-wrap: wrap; padding: 28px 32px; margin: 8px 0 20px; border: 1px solid var(--line); border-radius: var(--radius-lg); background: var(--card); box-shadow: var(--shadow); }
.case-head .who { display: flex; gap: 18px; align-items: center; min-width: 0; flex: 1; }
.case-head .ident { min-width: 0; }
.case-head h1 { margin: 0 0 6px; font-size: 28px; font-weight: 700; line-height: 1.12; letter-spacing: -0.025em; }
.case-head .ref-line { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; color: var(--muted); font-size: 13px; margin: 0 0 12px; }
.case-head .ref-line .sep { color: var(--line); }
.case-head .state-row { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
.case-head .head-actions { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; margin-left: auto; }
.case-head .head-actions .btn { white-space: nowrap; }

/* Horizontal lifecycle stepper — clear progress, premium feel */
.stepper-band { background: var(--card); border: 1px solid var(--line); border-radius: var(--radius-lg); padding: 22px 28px 20px; margin-bottom: 24px; box-shadow: var(--shadow); }
.stepper-band .stepper { margin: 0; justify-content: space-between; }
.stepper .step { font-size: 12px; font-weight: 650; color: color-mix(in srgb, var(--muted) 70%, transparent); }
.stepper .step .dot { width: 28px; height: 28px; background: var(--card2); color: var(--muted); border: 1.5px solid var(--line); transition: all .22s ease; font-weight: 700; }
.stepper .step.done { color: var(--muted); }
.stepper .step.done .dot { background: var(--green-bg); color: var(--green); border-color: var(--green-line); }
.stepper .step.current { color: var(--plum-deep); font-weight: 800; }
.stepper .step.current .dot { background: var(--plum-fill); color: #fff; border-color: transparent; box-shadow: 0 0 0 4px var(--plum-wash), 0 3px 10px -2px color-mix(in srgb, var(--plum-mid) 45%, transparent); }
.stepper .step-line { flex: 1; min-width: 14px; height: 2px; background: var(--line); margin: 0 10px; border-radius: 2px; }
@media (max-width: 760px) { .stepper-band .stepper { justify-content: flex-start; } .stepper .step-line { min-width: 8px; margin: 0 5px; } }

/* Section shells — page → section → content, no card-in-card nesting. */
.sec { background: var(--card); border: 1px solid color-mix(in srgb, var(--plum-line) 55%, var(--line)); border-radius: 13px; padding: 26px 30px; margin-bottom: 26px; box-shadow: var(--shadow); }
.sec > .sec-head { display: flex; align-items: baseline; justify-content: space-between; gap: 14px; flex-wrap: wrap; margin-bottom: 18px; }
.sec > .sec-head h2 { margin: 0; }
.sec .sec-sub { color: var(--muted); font-size: 12.5px; margin: -10px 0 16px; }
.case-main .sec.tight { padding: 22px 26px; }

/* Enterprise metadata grid — labels above values, never a form. */
.meta-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(215px, 1fr)); gap: 20px 34px; }
.meta-grid .field .lbl { display: block; font-size: 10.5px; font-weight: 800; text-transform: uppercase; letter-spacing: .13em; color: var(--muted); margin-bottom: 5px; }
.meta-grid .field .val { font-size: 14px; font-weight: 600; line-height: 1.5; overflow-wrap: anywhere; }
.meta-grid .field .val .sub { display: block; color: var(--muted); font-weight: 500; font-size: 12.5px; margin-top: 2px; }
.op-strip { display: flex; gap: 30px; flex-wrap: wrap; margin-top: 22px; padding-top: 20px; border-top: 1px dashed var(--line); }
.op-strip .op .lbl { display: block; font-size: 10.5px; font-weight: 800; text-transform: uppercase; letter-spacing: .13em; color: var(--muted); margin-bottom: 4px; }
.op-strip .op .val { font-size: 13.5px; font-weight: 600; }

/* Case requirements summary. */
.req-cols { display: grid; grid-template-columns: 1fr 1fr; gap: 26px; }
@media (max-width: 700px) { .req-cols { grid-template-columns: 1fr; } }
.req-list { margin: 0; padding: 0; list-style: none; }
.req-list li { display: flex; align-items: center; gap: 10px; padding: 8px 0; border-bottom: 1px solid var(--line2); font-size: 13.5px; font-weight: 600; }
.req-list li:last-child { border-bottom: none; }
.req-list .mk { width: 20px; height: 20px; border-radius: 50%; display: inline-flex; align-items: center; justify-content: center; font-size: 12px; font-weight: 800; flex: none; }
.req-list .mk.ok { background: var(--green-bg); color: var(--green); }
.req-list .mk.no { background: var(--red-bg); color: var(--red); }
.req-list .mk.opt { background: var(--card2); color: var(--muted); }
.req-list .rule { color: var(--muted); font-weight: 500; font-size: 12px; margin-left: auto; text-align: right; }
.req-progress { display: flex; align-items: center; gap: 16px; padding: 16px 20px; border-radius: 10px; background: var(--plum-wash); border: 1px solid var(--plum-line); margin-top: 20px; }
.req-progress .big { font-family: var(--display); font-size: 30px; line-height: 1; color: var(--plum); font-variant-numeric: tabular-nums; }
.req-progress .cap { font-size: 12.5px; font-weight: 600; color: var(--plum); }
.req-progress.full .big { color: var(--green); }
.req-progress.full { background: var(--green-bg); border-color: var(--green-line); }
.req-progress.full .cap { color: var(--green); }

/* Document checklist table — the evidence at the centre of the page. */
.doctable { width: 100%; border-collapse: collapse; font-size: 13.5px; }
.doctable th { text-align: left; font-size: 10.5px; text-transform: uppercase; letter-spacing: .1em; color: var(--muted); font-weight: 800; padding: 10px 14px 12px; border-bottom: 1px solid var(--line); }
.doctable td { padding: 13px 14px; border-bottom: 1px solid var(--line2); vertical-align: middle; }
.doctable tr.doc-main { cursor: pointer; transition: background .12s; }
.doctable tr.doc-main:hover td { background: var(--card2); }
.doctable .doc-name { font-weight: 700; display: flex; align-items: center; gap: 10px; }
.doctable .chev { color: var(--muted); transition: transform .18s; flex: none; }
.doctable tr.open .chev { transform: rotate(90deg); color: var(--plum); }
.doctable tr.doc-detail { display: none; }
.doctable tr.doc-detail.on { display: table-row; }
.doctable tr.doc-detail td { background: var(--card2); padding: 18px 22px; border-bottom: 1px solid var(--line); }
.doc-detail .kv2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 12px 24px; margin-bottom: 14px; }
.doc-detail .kv2 .k { font-size: 10.5px; text-transform: uppercase; letter-spacing: .11em; color: var(--muted); font-weight: 800; margin-bottom: 3px; }
.doc-detail .kv2 .v { font-size: 13px; font-weight: 600; overflow-wrap: anywhere; }
.doc-detail .raw { background: var(--card); border: 1px solid var(--line); border-radius: 8px; padding: 12px 14px; font-size: 11.5px; color: var(--muted); white-space: pre-wrap; max-height: 220px; overflow: auto; margin: 0; font-family: var(--mono); }
@media (max-width: 700px) { .doctable th:nth-child(5), .doctable td:nth-child(5) { display: none; } }

/* Communication timeline. */
.mail-item { border: 1px solid var(--line); border-radius: 10px; margin-bottom: 12px; background: var(--card); overflow: hidden; }
.mail-item.out { background: color-mix(in srgb, var(--plum-wash) 40%, var(--card)); border-color: var(--plum-line); }
.mail-item > summary { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; padding: 13px 16px; cursor: pointer; list-style: none; }
.mail-item > summary::-webkit-details-marker { display: none; }
.mail-item > summary:hover { background: var(--card2); }
.mail-item .m-sub { font-weight: 700; font-size: 13.5px; flex: 1; min-width: 160px; }
.mail-item .m-when { color: var(--muted); font-size: 12px; white-space: nowrap; }
.mail-item .m-body { padding: 4px 16px 16px; }
.mail-item .m-body pre { white-space: pre-wrap; font-size: 12.5px; color: var(--ink); background: var(--card2); border: 1px solid var(--line); border-radius: 8px; padding: 12px 14px; margin: 0; font-family: inherit; line-height: 1.6; max-height: 340px; overflow: auto; }

/* Activity tabs (Activity / Status history / Audit log). */
.mini-tabs { display: flex; gap: 4px; border-bottom: 1px solid var(--line); margin-bottom: 18px; }
.mini-tabs button { background: none; border: none; border-bottom: 2px solid transparent; padding: 9px 14px; font-family: inherit; font-size: 12.5px; font-weight: 700; color: var(--muted); cursor: pointer; letter-spacing: .02em; }
.mini-tabs button:hover { color: var(--ink); }
.mini-tabs button.on { color: var(--plum); border-bottom-color: var(--plum-mid); }
.tabpane { display: none; }
.tabpane.on { display: block; }

/* Right-column operations. */
.ops-card { background: var(--card); border: 1px solid color-mix(in srgb, var(--plum-line) 55%, var(--line)); border-radius: 13px; padding: 22px 24px; margin-bottom: 22px; box-shadow: var(--shadow); }
.ops-card h2 { margin-bottom: 14px; }
.ops-card .ops-sub { color: var(--muted); font-size: 12px; margin: -8px 0 14px; }
.ops-primary .btn { width: 100%; justify-content: flex-start; }
.ops-secondary { display: grid; gap: 8px; margin-top: 10px; }
.ops-secondary .btn { width: 100%; justify-content: flex-start; }
.ops-divider { border: none; border-top: 1px dashed var(--line); margin: 16px 0; }
.ops-inline { display: flex; gap: 8px; align-items: center; }
.ops-inline select { flex: 1; }

/* Flags — visible, not dominating. */
.flag-item { display: flex; gap: 12px; align-items: flex-start; padding: 12px 14px; border-radius: 9px; border: 1px solid var(--orange-line); background: var(--orange-bg); margin-bottom: 10px; }
.flag-item.red { border-color: var(--red-line); background: var(--red-bg); }
.flag-item .fd { font-size: 13px; line-height: 1.5; }
.flag-item .fd .human { display: block; color: var(--muted); font-size: 11.5px; margin-top: 3px; font-weight: 600; }

/* Draft held for approval | obviously unsent. */
.draft-card { border-left: 4px solid var(--orange); }
.draft-card .heldnote { margin-left: 8px; }

/* Internal notes | the boundary with the applicant is unmistakable. */
.note-banner { display: inline-flex; align-items: center; gap: 7px; background: var(--bone-wash); color: var(--bone); border: 1px solid color-mix(in srgb, var(--bone) 35%, transparent); border-radius: 6px; padding: 3px 10px; font-size: 10.5px; font-weight: 800; letter-spacing: .08em; text-transform: uppercase; margin-bottom: 12px; }

@media print {
   .no-print, .flash, .palette { display: none !important; }
  body { background: #fff; }
  .card { box-shadow: none; border-color: #ccc; break-inside: avoid; }
  .sec, .ops-card, .stepper-band, .case-head { box-shadow: none; border-color: #ccc; break-inside: avoid; }
}

body { background:var(--bg); }
.card { border-radius: 16px; padding: 32px 36px; margin-bottom: 32px; }
.card.nopad { padding: 0; }
.card-head { padding: 24px 28px 0; }
.cols { gap: 40px; }
.cols3 { gap: 30px; }
th { padding-top: 15px; padding-bottom: 15px; letter-spacing: .13em; }
td { padding-top: 16px; padding-bottom: 16px; }
.btn { border-radius: 9px; }
.hero { padding: 32px 38px 28px; border-radius: 16px; }
.loginbox { max-width: 440px; margin: 8vh auto; padding: 40px 42px; }
.loginbox::before { height: 3px; }
.loginbox h1 { font-size: 38px; }
.brand-lockup { display:flex; align-items:baseline; justify-content:center; gap:8px; margin:-8px auto 22px; color:var(--muted); font-size:10px; font-weight:800; letter-spacing:.2em; }
.brand-lockup b { color:var(--ink); font:600 16px/1 var(--display); letter-spacing:.08em; }

.gauge { padding: 18px 10px 14px; }
.stat { border-radius: var(--radius-md); padding: 18px 20px; border: 1px solid var(--line); background: var(--card); box-shadow: var(--shadow); }
.grid.stats { gap: 16px; margin-bottom: 24px; }
.triage-dot { display:inline-block; width:12px; height:12px; border-radius:50%; flex:none; background:var(--green); }
.triage-dot.tone-orange { background:var(--orange); } .triage-dot.tone-red { background:var(--red); }
.triage-dot.tiny { width:8px; height:8px; margin-right:4px; }
.staff-performance { display:block; }
/* Clean premium cards — soft shadow, no heavy 3D bevel (avoids AI-slop look) */
.card, .sec, .stepper-band, .ops-card {
  position: relative;
  border: 1px solid var(--line);
  border-radius: var(--radius-lg);
  background: var(--card);
  box-shadow: var(--shadow);
  transition: box-shadow .2s ease, border-color .2s ease, transform .15s ease;
}
.card:hover, .sec:hover, .ops-card:hover {
  box-shadow: var(--shadow-lg);
  border-color: color-mix(in srgb, var(--plum-soft) 40%, var(--line));
}
.stat, .gauge {
  border: 1px solid var(--line);
  border-radius: var(--radius-md);
  background: var(--card);
  box-shadow: var(--shadow);
  transition: box-shadow .2s ease, border-color .2s ease, transform .15s ease;
}
.stat:hover, .gauge:hover {
  box-shadow: var(--shadow-lg);
  border-color: color-mix(in srgb, var(--plum-soft) 45%, var(--line));
  transform: translateY(-2px);
}
.hero {
  border: 1px solid var(--line);
  border-radius: var(--radius-lg);
  background: var(--card);
  box-shadow: var(--shadow);
}
.card.nopad { overflow: hidden; }
.btn { background: var(--plum-fill); }
.btn:hover { background: var(--plum-hover); }
.btn.ghost { border-color: var(--line); }
.btn.ghost:hover { border-color: var(--plum-soft); background: var(--plum-wash); }
.tabs a.on { background: var(--plum-fill); border-color: var(--plum-deep); }
.tabs a:hover, .chips a:hover { border-color: var(--plum-soft); }
input, select, textarea, .searchbtn, .iconbtn { border-color: color-mix(in srgb, var(--plum-outline) 32%, var(--line)); }
input:focus, select:focus, textarea:focus { border-color: var(--plum-light); box-shadow: 0 0 0 3px color-mix(in srgb, var(--plum-light) 24%, transparent); }
.check-item { border-color: color-mix(in srgb, var(--plum-outline) 42%, var(--line)); }
.check-item.required .check-icon { color: var(--plum-deep); background: var(--plum-blush); }
.type-card { border-color: color-mix(in srgb, var(--plum-outline) 48%, var(--line)); }
/* Purpose-built list treatments */
.case-row td:first-child { border-left: 3px solid var(--case-tone, var(--plum-mid)); }
.case-row.b-green { --case-tone:var(--green); } .case-row.b-orange { --case-tone:var(--orange); }
.case-row.b-red { --case-tone:var(--red); } .case-row.b-blue { --case-tone:var(--blue); }
.case-row.b-gray, .case-row.b-purple { --case-tone:var(--plum-mid); }
.case-ref { display: inline-block; font-family: var(--mono); font-weight: 750; font-size: 13px; letter-spacing: .015em; color: var(--ink); }
.case-person { display: flex; align-items: center; gap: 12px; min-width: 190px; }
.case-person b { display: block; font-size: 14px; font-weight: 750; }
.case-person .muted { display: block; margin-top: 2px; }
.queue-state { display: inline-flex; gap: 8px; align-items: center; font-weight: 700; }
.queue-state .state-dot { width: 9px; height: 9px; display: inline-block; border-radius: 50%; background: var(--case-tone, var(--plum-mid)); box-shadow: 0 0 0 4px color-mix(in srgb, var(--case-tone, var(--plum-mid)) 17%, transparent); }
.metric-ribbon { display: grid; grid-template-columns: repeat(auto-fit,minmax(145px,1fr)); gap: 14px; margin: 8px 0 28px; }
.metric-ribbon .stat { min-height: 112px; }
.metric-ribbon .n { font-size: 34px; color: var(--plum-mid); }
.metric-ribbon .context { margin-top: 7px; color: var(--muted); font-size: 11.5px; }
.type-groups { display: grid; gap: 16px; }
.type-group { border: 1px solid color-mix(in srgb, var(--plum-outline) 62%, var(--line)); border-radius: 15px; background: color-mix(in srgb, var(--card) 88%, var(--card2)); overflow: hidden; }
.type-group > summary { cursor: pointer; display: flex; align-items: center; gap: 12px; padding: 19px 22px; list-style: none; }
.type-group > summary::-webkit-details-marker { display: none; }
.type-group > summary::before { content: "⌄"; color: var(--plum-mid); font-size: 17px; transform: rotate(-90deg); transition: transform .18s; }
.type-group[open] > summary::before { transform: none; }
.type-group-name { font: 600 23px/1.1 var(--display); letter-spacing: -.015em; }
.type-card-summary { display:flex; align-items:center; gap:11px; cursor:pointer; list-style:none; font-weight:750; font-size:16px; }
.type-card-summary::-webkit-details-marker { display:none; }
.type-card-summary::before { content:"+"; color:var(--plum-mid); font-size:18px; }
.type-card[open] > .type-card-summary::before { content:"−"; }
.type-card-hint { margin-left:auto; color:var(--muted); font-size:11px; font-weight:600; }
.type-content { margin-top:18px; }
.table-scroll { overflow-x:auto; }
.type-group-count { margin-left: auto; color: var(--muted); font-size: 12px; }
.type-group-body { padding: 0 20px 20px; display: grid; grid-template-columns: repeat(auto-fit,minmax(min(100%,430px),1fr)); gap: 14px; }
.type-card { padding: 22px 24px; margin: 0; }
.checklist { display: grid; gap: 9px; margin: 20px 0 4px; }
.check-item { display: grid; grid-template-columns: 28px minmax(0,1fr) auto; align-items: center; gap: 12px; padding: 14px 16px; border: 1px solid var(--line); border-radius: 11px; background: color-mix(in srgb, var(--card2) 30%, var(--card)); }
.check-item .check-icon { width: 25px; height: 25px; display: grid; place-items: center; border-radius: 50%; color: var(--green); background: var(--green-bg); font-size: 13px; font-weight: 800; }
.check-item.optional .check-icon { color: var(--bone); background: var(--bone-wash); }
.check-item .check-name { font-weight: 700; }
.check-item .check-note { color: var(--muted); font-size: 12px; text-align: right; }
@media (max-width: 760px) {
 .head-nav a { padding: 18px 9px; }
 .card { padding: 24px 22px; }
 .card.nopad { padding: 0; } .metric-ribbon { grid-template-columns: repeat(2,minmax(0,1fr)); }
 .check-item { grid-template-columns: 28px minmax(0,1fr); } .check-item .check-note { grid-column: 2; text-align: left; }
}

/* ── Workflow flowchart editor ─────────────────────────────────────────── */
.flow-editor { display:grid; grid-template-columns:1fr minmax(300px,380px); gap:24px; align-items:start; }
@media (max-width:980px) { .flow-editor { grid-template-columns:1fr; } }
.flow-canvas { display:flex; flex-direction:column; gap:0; align-items:stretch; margin:0; padding:8px 4px 20px; }
.flow-node {
  position:relative; background:var(--card); border:1px solid var(--line); border-radius:14px;
  padding:16px 18px; box-shadow:var(--shadow); max-width:480px; margin:0 auto; width:100%;
  transition:border-color .15s, box-shadow .15s, transform .15s;
}
.flow-node.editable { cursor:pointer; }
.flow-node.editable:hover { border-color:var(--plum-soft); box-shadow:var(--shadow-lg); transform:translateY(-1px); }
.flow-node.selected { border-color:var(--plum-mid); box-shadow:0 0 0 3px var(--plum-wash), var(--shadow-lg); }
.flow-node.start { border-color:color-mix(in srgb, var(--plum-soft) 55%, var(--line)); background:linear-gradient(145deg, var(--plum-wash), var(--card)); cursor:default; }
.flow-node.action { border-left:4px solid var(--plum-mid); }
.flow-node.park { border-left:4px solid #8b8794; }
.flow-node.review { border-left:4px solid var(--orange); }
.flow-node.send { border-left:4px solid var(--green); }
.flow-node .fn-kicker { font-size:10px; font-weight:800; letter-spacing:.12em; text-transform:uppercase; color:var(--plum-mid); margin-bottom:4px; }
.flow-node .fn-title { font-weight:700; font-size:15px; color:var(--ink); margin:0 0 4px; letter-spacing:-.01em; }
.flow-node .fn-meta { font-size:12.5px; color:var(--muted); line-height:1.45; }
.flow-node .fn-if { margin-top:10px; padding:9px 12px; background:var(--card2); border-radius:10px; font-size:12.5px; color:var(--ink); border:1px solid var(--line2); }
.flow-node .fn-then { margin-top:7px; font-size:13px; font-weight:650; color:var(--plum-deep); }
.flow-node .fn-actions { position:absolute; top:10px; right:10px; display:flex; gap:4px; opacity:0; transition:opacity .15s; }
.flow-node.editable:hover .fn-actions, .flow-node.selected .fn-actions { opacity:1; }
.flow-node .fn-actions button, .flow-node .fn-actions .fn-chip {
  border:1px solid var(--line); background:var(--card); border-radius:8px; padding:3px 8px; font-size:11px; font-weight:700; cursor:pointer; color:var(--muted);
}
.flow-node .fn-actions button:hover { color:var(--plum-deep); border-color:var(--plum-soft); }
.flow-connector {
  width:2px; height:20px; background:linear-gradient(var(--plum-line), color-mix(in srgb, var(--plum-mid) 40%, var(--plum-line))); margin:0 auto;
  position:relative;
}
.flow-connector::after {
  content:""; position:absolute; left:50%; bottom:-1px; transform:translateX(-50%);
  border-left:5px solid transparent; border-right:5px solid transparent; border-top:6px solid var(--plum-line);
}
.flow-section-label {
  text-align:center; font-size:10px; font-weight:800; letter-spacing:.16em; text-transform:uppercase;
  color:var(--muted); margin:10px 0 6px;
}
.flow-add {
  display:flex; justify-content:center; margin:6px auto 2px; max-width:480px; width:100%;
}
.flow-add button {
  border:1.5px dashed color-mix(in srgb, var(--plum-mid) 45%, var(--line));
  background:color-mix(in srgb, var(--plum-wash) 50%, transparent);
  color:var(--plum-deep); border-radius:999px; padding:8px 16px; font-size:12.5px; font-weight:750;
  cursor:pointer; transition:background .15s, border-color .15s;
}
.flow-add button:hover { background:var(--plum-wash); border-color:var(--plum-mid); }
.flow-add button[disabled] { opacity:.4; cursor:default; }
/* The always-present add bar: a scope picker plus the button, so the first
   step of a chain is creatable even when no group exists yet. */
.flow-add-bar {
  display:flex; gap:8px; align-items:center; justify-content:center; flex-wrap:wrap;
  max-width:480px; margin:10px auto 2px; padding:10px 14px; width:100%;
  border:1px dashed var(--line); border-radius:12px; background:var(--card2);
}
.flow-add-bar label { margin:0; font-size:11.5px; text-transform:none; letter-spacing:0; font-weight:700; color:var(--muted); }
.flow-add-bar select { width:auto; min-width:170px; padding:5px 8px; font-size:12.5px; }
.flow-empty-hint { text-align:center; padding:18px 14px; color:var(--muted); font-size:13.5px; max-width:480px; margin:0 auto; border:1px dashed var(--line); border-radius:12px; background:var(--card2); }
/* Up/down reordering, always visible on touch — the panel that used to be
   hover-only hid the only control that could reprioritise a rule. */
.flow-node .fn-actions button[disabled] { opacity:.35; cursor:default; }
@media (hover: none), (pointer: coarse) {
  .flow-node.editable .fn-actions { opacity:1; }
}
.flow-panel .fp-check { display:flex; gap:8px; align-items:center; font-size:11.5px; font-weight:700; letter-spacing:.04em; text-transform:uppercase; color:var(--muted); margin:10px 0 4px; }
.flow-panel {
  position:sticky; top:18px; background:var(--card); border:1px solid var(--line); border-radius:16px;
  box-shadow:var(--shadow-lg); padding:20px 20px 18px; min-height:200px;
}
.flow-panel h3 { margin:0 0 4px; font-size:17px; letter-spacing:-.02em; }
.flow-panel .fp-sub { color:var(--muted); font-size:12.5px; margin:0 0 14px; }
.flow-panel label { display:block; font-size:11.5px; font-weight:750; letter-spacing:.04em; text-transform:uppercase; color:var(--muted); margin:10px 0 4px; }
.flow-panel input, .flow-panel select, .flow-panel textarea {
  width:100%; border:1px solid var(--line); border-radius:10px; padding:9px 11px; background:var(--card2); color:var(--ink); font-size:13.5px;
}
.flow-panel .fp-row { display:grid; grid-template-columns:1fr 1fr; gap:10px; }
.flow-panel .fp-actions { display:flex; gap:8px; flex-wrap:wrap; margin-top:16px; }
.flow-panel .fp-placeholder { text-align:center; padding:36px 12px; color:var(--muted); font-size:13.5px; line-height:1.5; }
.flow-panel .fp-placeholder b { color:var(--ink); display:block; margin-bottom:6px; font-size:15px; }
.flow-legend { display:flex; gap:12px; flex-wrap:wrap; justify-content:center; margin:8px 0 4px; font-size:11.5px; color:var(--muted); }
.flow-legend span { display:inline-flex; align-items:center; gap:6px; }
.flow-legend i { width:10px; height:10px; border-radius:3px; display:inline-block; }
.flow-legend .lg-send { background:var(--green); }
.flow-legend .lg-review { background:var(--orange); }
.flow-legend .lg-park { background:#8b8794; }
.flow-legend .lg-action { background:var(--plum-mid); }
.flow-group { border:1px dashed var(--line2); border-radius:16px; padding:12px 10px 10px; margin:10px auto; max-width:560px; width:100%; }
.flow-group-head { display:flex; align-items:baseline; justify-content:space-between; gap:10px; flex-wrap:wrap; margin:0 6px 8px; }
.flow-group-head .fg-name { font-size:12px; font-weight:800; letter-spacing:.02em; color:var(--ink); }
.flow-group-head .fg-note { font-size:10.5px; font-weight:700; letter-spacing:.1em; text-transform:uppercase; color:var(--muted); }
.flow-node.advanced { border-style:dashed; }
.flow-node .fn-extras { margin-top:7px; font-size:11px; font-weight:700; letter-spacing:.02em; color:var(--muted); }
.flow-node .fn-warn { margin-top:8px; padding:8px 10px; border-radius:9px; background:color-mix(in srgb, var(--orange) 12%, var(--card2)); border:1px solid color-mix(in srgb, var(--orange) 35%, var(--line2)); font-size:11.5px; line-height:1.45; color:var(--ink); }
/* BUG-09: the On/Off control was hover-only, which made it unreachable by
   keyboard and on touch; a focused node now reveals it too. */
.flow-node.editable:focus-visible, .flow-node.editable:focus-within { outline:none; border-color:var(--plum-mid); box-shadow:0 0 0 3px var(--plum-wash), var(--shadow-lg); }
.flow-node.editable:focus-visible .fn-actions, .flow-node.editable:focus-within .fn-actions { opacity:1; }
.flow-panel .fp-cond-row { margin-top:0; }
.flow-panel .fp-cond-actions { display:flex; gap:8px; margin-top:6px; }
.flow-panel .fp-cond-actions button {
  border:1px solid var(--line); background:var(--card2); color:var(--plum-deep);
  border-radius:8px; padding:5px 10px; font-size:11.5px; font-weight:750; cursor:pointer;
}
.flow-panel .fp-cond-actions button:hover { border-color:var(--plum-soft); background:var(--plum-wash); }
.flow-panel .fp-preserve p { margin:0; }

/* Case rows reuse the badge colour classes (b-orange…) only to pick a left marker;
   without this the whole row inherited the badge background and text colour. */
tr.case-row[class*="b-"] { background: transparent; color: inherit; border-color: transparent; }
.case-ref { white-space: nowrap; font-size: 12.5px; font-weight: 600; }
/* Remaining tracked all-caps labels inside setup and readiness panels. */
.readiness-card *, .setup-guide *, .note-banner { text-transform: none !important; letter-spacing: 0 !important; }

/* ── Type: sentence case, no tracked all-caps labels ───────────────────── */
h1 { font-size: clamp(26px, 2.6vw, 32px); font-weight: 700; letter-spacing: -.028em; }
h2 { font-size: 18px; font-weight: 650; letter-spacing: -.018em; }
th, .kicker, .eyebrow, .stat .l, .stat-mini .l, .herostat .l, .ruletable th,
.meta-grid .field .lbl, .op-strip .op .lbl,
.doctable th, .doc-detail .kv2 .k, .readiness-progress span, .flow-node .fn-kicker,
.flow-panel .fp-check, .flow-panel label, .flow-group-head .fg-note {
  text-transform: none !important; letter-spacing: 0 !important;
}
th { font-size: 12px; font-weight: 600; }
.kicker, .eyebrow { font-size: 12.5px; font-weight: 600; color: var(--muted); }
.mono, code, .ref { font-family: var(--mono); font-size: .92em; letter-spacing: -.01em; font-variant-numeric: tabular-nums; }
.lede, .sub { max-width: 68ch; }

/* ── Small screens: fields stack full-width instead of clipping ───────── */
@media (max-width: 700px) {
  .formrow > div { min-width: 0; flex-basis: 100% !important; }
  .field { min-width: 0 !important; }
  input, select, textarea { min-width: 0; }
}

/* ── Surfaces: flat, hairline, no lift on hover ───────────────────────── */
.card, .card-v3, .case-head, .stepper-band, .emailcard { border-radius: var(--radius-lg); box-shadow: none; border-color: var(--line); }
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
.card:has(> table), .case-main > .card:has(> table) { padding: 12px 0 4px; }
.card:has(> table) > :not(table) { margin-left: 16px; margin-right: 16px; }
.card:has(> table) table { font-size: 13px; }
.card:has(> table) th, .card:has(> table) td, .card.nopad th, .card.nopad td { padding: 10px 8px; white-space: normal; }
.card:has(> table) th:first-child, .card:has(> table) td:first-child { padding-left: 14px; }
.card:has(> table) th:last-child, .card:has(> table) td:last-child { padding-right: 14px; }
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
@keyframes spin { to { transform: rotate(360deg); } }
@keyframes contentIn { from { opacity: 0; transform: translateY(4px); } to { opacity: 1; transform: none; } }
@supports not (view-transition-name: none) { .wrap { animation: contentIn var(--t-slow) var(--ease-out) both; } }
@view-transition { navigation: auto; }
::view-transition-old(root) { animation: 110ms ease both vtOut; }
::view-transition-new(root) { animation: 200ms var(--ease-out) both vtIn; }
::view-transition-group(rail) { animation-duration: 0s; }
@keyframes vtOut { to { opacity: 0; } }
@keyframes vtIn { from { opacity: 0; transform: translateY(4px); } }

/* Brand mark: the supplied ARS square, tinted by the active appearance. */
.ars-mark svg { display: block; border-radius: 22%; transition: transform var(--t-fast) var(--ease-out); }
.brand:hover .ars-mark svg { transform: translateY(-1px); }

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

/* ── Shell: the reference's floating top bar ────────────────────────────── */
.skip-link { position: fixed; left: 12px; top: -80px; z-index: 1000; min-height: 44px; padding: 10px 14px; border-radius: var(--r-sm); background: var(--acc); color: var(--on); font-weight: 650; }
.skip-link:focus { top: 12px; color: var(--on); }
.arsheader {
  position: sticky; top: 14px; z-index: 40;
  width: min(1260px, calc(100% - 32px));
  margin: 14px auto 0;
  display: flex; align-items: center; gap: 18px; padding: 8px 14px;
  background: color-mix(in srgb, var(--panel) 82%, transparent);
  backdrop-filter: blur(16px); -webkit-backdrop-filter: blur(16px);
  border: 1px solid color-mix(in srgb, var(--line) 90%, transparent);
  border-radius: 16px;
  box-shadow: 0 8px 32px -12px color-mix(in srgb, var(--bg) 70%, transparent);
  animation: floatIn .38s var(--ease) both;
}
@keyframes floatIn { from { opacity: 0; transform: translateY(-8px); } to { opacity: 1; transform: none; } }
.arsheader .brand { display: inline-flex; align-items: center; gap: 10px; flex: none; color: var(--ink); line-height: 0; }
.arsheader .brand:hover { text-decoration: none; }
.brand-copy { line-height: 1.1; }
.brand-copy b { font-size: 14.5px; font-weight: 750; letter-spacing: -.01em; display: block; color: var(--ink); }
.brand-copy small { font-size: 9px; font-weight: 650; letter-spacing: .12em; text-transform: uppercase; color: var(--mut); white-space: nowrap; }
/* Reference nav: a pill strip with a sliding active pill (#pill). */
.head-nav { display: flex; align-items: center; gap: 2px; position: relative; flex: 1 1 auto; min-width: 0; overflow-x: auto; overflow-y: hidden; scrollbar-width: none; padding: 3px; border-radius: 999px; background: color-mix(in srgb, var(--panel2) 55%, transparent); border: 1px solid color-mix(in srgb, var(--line) 70%, transparent); }
.head-nav::-webkit-scrollbar { display: none; }
.head-nav a { position: relative; z-index: 1; display: inline-flex; align-items: center; gap: 8px; padding: 7px 13px; border-radius: 999px; font-size: 12.5px; font-weight: 600; color: var(--mut); white-space: nowrap; transition: color .18s ease; }
.head-nav a:hover { color: var(--ink); text-decoration: none; }
.head-nav a.on { color: var(--ink); }
.head-nav .icn { display: none; }
.head-nav .nav-copy { display: block; min-width: 0; }
.head-nav .nav-label { font-weight: 600; }
.nav-description { display: none; }
#pill { position: absolute; left: 0; top: 3px; bottom: 3px; width: 0; border-radius: 999px; background: var(--panel); box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--line) 80%, transparent); pointer-events: none; transform: translateX(0); transition: width .3s var(--ease), transform .3s var(--ease); }
.head-right { margin-left: auto; display: flex; align-items: center; gap: 8px; flex: none; min-width: 0; }
/* Reference search field: opens the real command palette (/api/search). */
.sw { display: flex; align-items: center; gap: 7px; height: 34px; padding: 0 9px; min-width: 170px; max-width: 240px; flex: 0 1 220px; background: color-mix(in srgb, var(--panel2) 70%, transparent); border: 1px solid color-mix(in srgb, var(--line) 85%, transparent); border-radius: 999px; transition: border-color .2s ease; }
.sw:focus-within { border-color: color-mix(in srgb, var(--acc) 65%, var(--line)); }
.sw svg { width: 13px; height: 13px; flex: none; color: var(--mut); }
/* Same :not-chain as the shared form defaults so this wins the specificity
   tie (the shared sheet loads first): the search field stays a bare input
   inside the 34px pill instead of inheriting the 44px boxed form style. */
.sw input:not([type="checkbox"]):not([type="radio"]):not([type="hidden"]) { flex: 1 1 auto; min-width: 0; min-height: 0; height: 100%; background: transparent; border: 0; outline: none; color: var(--ink); font-family: var(--sans); font-size: 12.5px; padding: 0; box-shadow: none; }
.sw input::placeholder { color: var(--mut); }
.sw .kbd { flex: none; }
.sw:has(input:focus) .kbd { opacity: 0; }
kbd.kbd, .kbd { font-family: var(--mono); font-size: 9.5px; line-height: 1; color: var(--mut); background: color-mix(in srgb, var(--panel) 60%, transparent); border: 1px solid color-mix(in srgb, var(--line) 85%, transparent); border-bottom-width: 2px; border-radius: 6px; padding: 3px 5px; cursor: pointer; }
kbd.kbd:hover, .kbd:hover { color: var(--ink); border-color: color-mix(in srgb, var(--acc) 50%, var(--line)); }
/* Appearance dots (mode switch, reference geometry). */
.mode-dots { display: flex; align-items: center; gap: 2px; padding: 3px; background: color-mix(in srgb, var(--panel2) 60%, transparent); border: 1px solid color-mix(in srgb, var(--line) 80%, transparent); border-radius: 999px; }
.mode-dot { display: inline-grid; place-items: center; width: 24px; height: 24px; border: 0; background: transparent; border-radius: 999px; cursor: pointer; }
.mode-dot svg { width: 13px; height: 13px; color: var(--mut); }
.mode-dot[aria-pressed="true"] { background: color-mix(in srgb, var(--acc) 22%, transparent); box-shadow: inset 0 0 0 1.5px color-mix(in srgb, var(--acc) 80%, transparent); }
.mode-dot[aria-pressed="true"] svg { color: var(--ink); }
/* Identity, org switcher, notices. */
.userchip { display: flex; align-items: center; gap: 8px; min-width: 0; padding: 0 2px 0 4px; }
.userchip b { font-size: 12.5px; display: block; line-height: 1.2; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 120px; }
.userchip small { color: var(--mut); font-size: 10.5px; text-transform: capitalize; }
.org-switcher { display: flex; gap: 5px; align-items: center; }
.org-switcher select { height: 32px; min-height: 0; max-width: 150px; font-size: 12px; padding: 0 8px; }
.org-switcher label { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); margin: 0; }
.org-current { font-size: 12.5px; font-weight: 600; color: var(--ink2); white-space: nowrap; }
.iconbtn { display: inline-flex; align-items: center; justify-content: center; position: relative; width: 44px; min-width: 44px; height: 44px; min-height: 44px; border: 0; background: transparent; color: var(--ink2); border-radius: 999px; cursor: pointer; transition: background-color .18s ease, color .18s ease; }
.iconbtn:hover { background: color-mix(in srgb, var(--acc) 14%, transparent); color: var(--ink); text-decoration: none; }
.iconbtn .icn svg { width: 16px; height: 16px; }
.iconbtn .pip { position: absolute; top: 7px; right: 8px; width: 7px; height: 7px; border-radius: 50%; background: var(--acc); box-shadow: 0 0 0 2px var(--panel); }
@media (pointer: fine) { .iconbtn { width: 36px; min-width: 36px; height: 36px; min-height: 36px; } }
/* Content column — reference width, kept generous enough for wide ledgers. */
.wrap { width: min(1260px, calc(100% - 32px)); margin: 0 auto; padding: 30px 0 80px; min-width: 0; }
@media (max-width: 1100px) {
  .arsheader { flex-wrap: wrap; gap: 8px 12px; padding: 8px 12px; }
  .head-nav { order: 3; flex-basis: 100%; }
  /* The right-hand cluster must shrink and wrap instead of holding its
     max-content width: flex:none on a 360px viewport pushed the bar to
     ~590px and scrolled the whole page sideways. */
  .head-right { flex: 1 1 auto; flex-wrap: wrap; justify-content: flex-end; }
  .sw { flex: 1 1 140px; min-width: 120px; }
}
@media (max-width: 760px) {
  .arsheader { top: 8px; margin-top: 8px; width: calc(100% - 16px); }
  .wrap { width: calc(100% - 24px); padding-top: 20px; }
  .brand-copy small { display: none; }
  .userchip b { max-width: 72px; }
  .org-switcher select { max-width: 110px; }
  .head-nav a { padding: 6px 10px; font-size: 12px; }
}
@media (max-width: 480px) {
  .userchip { display: none; }
  .sw { min-width: 96px; }
}
/* Public pages: same floating bar, without workspace controls. */
.publicbar { position: sticky; top: 14px; z-index: 40; width: min(1260px, calc(100% - 32px)); margin: 14px auto 0; display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 10px 16px; background: color-mix(in srgb, var(--panel) 82%, transparent); backdrop-filter: blur(16px); -webkit-backdrop-filter: blur(16px); border: 1px solid color-mix(in srgb, var(--line) 90%, transparent); border-radius: 16px; animation: floatIn .38s var(--ease) both; }
.publicbar .brand { color: var(--ink); display: inline-flex; align-items: center; gap: 10px; line-height: 1.1; }
.publicbar .brand:hover { text-decoration: none; }
.publicbar .brand b { font-size: 14px; display: block; font-weight: 750; letter-spacing: -.01em; }
.publicbar .brand small { font-size: 9px; font-weight: 650; letter-spacing: .12em; text-transform: uppercase; color: var(--mut); }
.publicbar .loginbtn { margin-left: 10px; font-size: 12px; padding: 7px 14px; }
.publicbar .ars-mark { margin-left: auto; }

/* ── Background: ambient glow + fine noise, mode-aware (reference) ─────── */
body::before { content: ""; position: fixed; inset: -20%; z-index: -1; pointer-events: none; background: radial-gradient(60% 45% at 50% -5%, color-mix(in srgb, var(--fk, var(--k3)) 16%, transparent), transparent 70%); animation: glowShift 18s ease-in-out infinite alternate; }
body::after { content: ""; position: fixed; inset: 0; z-index: 90; pointer-events: none; opacity: .03; background-image: url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='120' height='120'><filter id='n'><feTurbulence type='fractalNoise' baseFrequency='.9' numOctaves='3'/></filter><rect width='120' height='120' filter='url(%23n)'/></svg>"); background-size: 120px; }
@keyframes glowShift { from { transform: translateY(0); } to { transform: translateY(2%); } }

/* ── Overview hero (reference .hero, carried on the restored header) ───── */
.overview-header { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: 18px 28px; margin: 0 0 18px; padding: 4px 0 22px; background: transparent; border: 0; border-bottom: 1px solid var(--line); border-radius: 0; box-shadow: none; }
.overview-header .overview-title { flex: 1 1 420px; min-width: 0; }
.overview-header .overview-controls { display: flex; flex-wrap: wrap; align-content: flex-start; justify-content: flex-end; gap: 8px; min-width: 0; }
.overview-header .overview-controls .btn { width: auto; }
.overview-header .overview-stats { flex: 1 0 100%; }
.overview-header h1 { font-size: clamp(26px, 2.6vw, 32px); font-weight: 700; letter-spacing: -.028em; margin: 6px 0 8px; }
.overview-header .kicker { font-size: 12.5px; font-weight: 600; color: var(--mut); letter-spacing: 0; text-transform: none; }
.overview-header .lede { font-size: 14.5px; max-width: 560px; }
.overview-header .acts { display: flex; gap: 8px; flex: none; align-items: center; flex-wrap: wrap; }
.overview-header .acts .btn { min-height: 38px; }
.overview-stats { border-top: 0; padding-top: 6px; }
.overview-stats dd { font-family: var(--mono); font-size: 20px; font-weight: 600; letter-spacing: -.02em; }
@media (max-width: 900px) {
  .overview-header { flex-direction: column; align-items: stretch; gap: 14px; }
  .overview-header .acts { justify-content: flex-start; }
}
/* Reference word-reveal on the hero heading. */
h1 .w { display: inline-block; overflow: hidden; vertical-align: bottom; margin-right: .3em; }
h1 .w > span { display: inline-block; transform: translateY(110%); animation: wUp .6s var(--ease) forwards; animation-delay: calc(var(--i, 0) * 40ms + 120ms); }
@keyframes wUp { to { transform: none; } }

/* ── The ring gauges (reference geometry: 120px, stroke 10, 377 path) ──── */
.rings, .qrings { display: flex; gap: 20px; justify-content: center; flex-wrap: wrap; margin: 0 0 18px; }
.slot { display: inline-flex; flex-direction: column; align-items: center; gap: 8px; position: relative; min-width: 132px; color: inherit; }
a.slot:hover, a.slot:focus-visible { text-decoration: none; }
.ring { width: 120px; height: 120px; flex: none; transform: scale(.7); opacity: 0; animation: ringIn .45s var(--ease) forwards; animation-delay: calc(var(--i, 0) * 90ms + 150ms); transition: transform .22s var(--ease), filter .22s var(--ease); }
@keyframes ringIn { to { transform: scale(1); opacity: 1; } }
.ring circle.track { fill: none; stroke: color-mix(in srgb, var(--line) 100%, transparent); stroke-width: 8; }
.ring circle.value { fill: none; stroke: var(--k); stroke-width: 10; stroke-linecap: round; stroke-dasharray: 377; stroke-dashoffset: calc(377 - 377 * var(--v, 0)); }
.ring-t { text-anchor: middle; fill: var(--mut); font-size: 9.5px; font-weight: 600; font-family: var(--sans); }
.ring-v { text-anchor: middle; fill: var(--ink); font-size: 17px; font-weight: 700; font-family: var(--mono); }
.slot.f { transform: scale(1.45); z-index: 2; }
.slot.f .ring { transform: scale(1); filter: drop-shadow(0 0 14px color-mix(in srgb, var(--k) 45%, transparent)); }
.slot .nm { font-size: 12.5px; font-weight: 650; color: var(--ink); text-align: center; }
.slot .cnt { font-family: var(--mono); font-size: 10.5px; color: var(--mut); }
.slot::after { content: ""; position: absolute; left: 50%; bottom: -6px; width: 0; height: 2px; background: var(--k); transform: translateX(-50%); transition: width .28s var(--ease); }
.slot.f::after { width: 46px; }
@media (max-width: 760px) { .ring { width: 92px; height: 92px; } .slot.f { transform: scale(1.2); } .rings, .qrings { gap: 12px; } }

/* ── The live queue (reference queue list) ──────────────────────────────── */
.queue-preview { padding: 18px 20px; margin-bottom: 34px; }
.queue-preview .qh { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; margin-bottom: 12px; }
.queue-preview .qh h2 { margin: 0; font-size: 17px; display: flex; align-items: center; gap: 9px; }
.queue-preview .qh h2 i { width: 9px; height: 9px; border-radius: 50%; background: var(--k, var(--acc)); flex: none; }
.queue-preview .qh h2 small { font-size: 12.5px; font-weight: 500; color: var(--mut); }
.queue-preview .qh .btn { margin-left: auto; }
.qbody { display: grid; gap: 9px; }
.qrow { display: grid; grid-template-columns: minmax(200px, 1.2fr) minmax(160px, 1fr) 130px 90px 30px; gap: 12px; align-items: center; min-height: 66px; padding: 10px 14px; background: var(--panel); border: 1px solid var(--line); border-radius: 14px; transition: transform .18s var(--ease), background-color .18s ease, border-color .18s ease; cursor: pointer; }
.qrow:hover { background: var(--panel2); border-color: color-mix(in srgb, var(--acc) 35%, var(--line)); transform: translateY(-1px); }
.qrow.sel { border-color: color-mix(in srgb, var(--acc) 70%, var(--line)); background: var(--panel2); }
.qrow .who { display: flex; align-items: center; gap: 10px; min-width: 0; }
.qrow .who .nmwrap { display: flex; flex-direction: column; min-width: 0; }
.qrow .who .nm { font-size: 13.5px; font-weight: 650; color: var(--ink); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; display: block; }
.qrow .who .nm a { color: inherit; }
.qrow .who .nm a:hover { text-decoration: none; color: var(--acc); }
.qrow .who .rsub { display: block; font-family: var(--mono); font-size: 11px; color: var(--mut); }
.qrow .note { font-size: 12.5px; color: var(--mut); overflow: hidden; text-overflow: ellipsis; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
.qrow .qtrack { display: flex; gap: 3px; height: 8px; }
.qrow .qtrack i { flex: 1; border-radius: 999px; background: color-mix(in srgb, var(--line) 100%, transparent); }
.qrow .qtrack i.f { background: var(--k); opacity: .85; }
.qrow .wait { font-family: var(--mono); font-size: 12px; font-weight: 600; color: var(--mut); text-align: right; }
.qrow .wait.hot { color: var(--k3); }
.qrow .expand { display: grid; place-items: center; width: 26px; height: 26px; border-radius: 8px; color: var(--mut); font-size: 14px; transition: transform .2s var(--ease); }
.qrow.open .expand { transform: rotate(90deg); color: var(--acc); }
.qrow .more { grid-column: 1 / -1; display: none; gap: 8px; flex-wrap: wrap; align-items: center; padding-top: 8px; border-top: 1px dashed color-mix(in srgb, var(--line) 80%, transparent); font-size: 12px; color: var(--mut); }
.qrow.open .more { display: flex; animation: moreIn .3s var(--ease) both; }
.qrow .more a { color: var(--ink); font-weight: 600; margin-right: 4px; }
.qrow .more .rsub-chip { font-size: 11px; font-weight: 650; padding: 2px 9px; border-radius: 999px; background: color-mix(in srgb, var(--k) 16%, transparent); color: var(--ink); border: 1px solid color-mix(in srgb, var(--k) 35%, transparent); }
@keyframes moreIn { from { opacity: 0; transform: translateY(-4px); } to { opacity: 1; transform: none; } }
.queue-preview .qbody > * { opacity: 0; animation: rowIn .32s var(--ease) forwards; animation-delay: calc(var(--i, 0) * 45ms + 180ms); }
@keyframes rowIn { from { opacity: 0; transform: translateY(8px); } to { opacity: 1; transform: none; } }
.queue-preview .keys-hint { display: flex; gap: 14px; flex-wrap: wrap; margin-top: 14px; font-family: var(--mono); font-size: 11px; color: var(--mut); }
.queue-preview .keys-hint b { color: var(--ink); }
.queue-preview .q-empty { padding: 26px 0; text-align: center; color: var(--mut); font-size: 13.5px; }
@media (max-width: 900px) {
  .qrow { grid-template-columns: minmax(0, 1fr) 90px 26px; }
  .qrow .note, .qrow .qtrack { display: none; }
}
/* Reveal, per reference: only the two Overview surfaces animate in. */
.reveal { opacity: 0; animation: revealIn .45s var(--ease) forwards; animation-delay: calc(var(--i, 0) * 110ms + 350ms); }
@keyframes revealIn { from { opacity: 0; transform: translateY(14px); } to { opacity: 1; transform: none; } }

/* ── Component tuning: reference geometry over the migrated components ─── */
/* Buttons: compact reference sizing, tenant plum fill (white-label wins). */
.btn { min-height: 38px; border-radius: 10px; font-size: 13px; font-weight: 650; gap: 7px; padding: 0 16px; }
.btn.pri { background: var(--plum-fill); border-color: var(--plum-deep); }
.btn.pri:hover { background: var(--plum-hover); transform: none; }
.btn.small { min-height: 32px; font-size: 12px; padding: 0 11px; border-radius: 8px; }
.btn.ghost { border-color: var(--line); background: transparent; }
.btn.ghost:hover { background: color-mix(in srgb, var(--acc) 10%, transparent); border-color: color-mix(in srgb, var(--acc) 45%, var(--line)); }
.btn[aria-busy="true"] { position: relative; color: transparent !important; pointer-events: none; }
.btn[aria-busy="true"]::after { content: ""; position: absolute; inset: 0; margin: auto; width: 14px; height: 14px; border-radius: 50%; border: 2px solid color-mix(in srgb, currentColor 25%, transparent); border-top-color: currentColor; animation: spin .7s linear infinite; color: var(--on); }
/* Surfaces: reference radii, flat, hairline. */
.card { border-radius: 18px; }
.card.nopad { border-radius: 18px; }
/* Palette box: reference geometry (top-centre, 640px, 16px radius). */
.palette { align-items: flex-start; padding-top: 10vh; }
.palette .panel { width: min(640px, calc(100% - 32px)); border-radius: 16px; background: var(--panel2); border: 1px solid color-mix(in srgb, var(--line) 90%, transparent); box-shadow: 0 24px 80px -24px color-mix(in srgb, var(--bg) 80%, transparent); overflow: hidden; }
/* Toasts: reference bottom-right notice. */
.flash { position: fixed; right: 18px; bottom: 18px; z-index: 120; max-width: min(420px, calc(100% - 36px)); display: flex; gap: 10px; align-items: flex-start; padding: 13px 16px; background: var(--panel2); border: 1px solid var(--line); border-left: 3px solid var(--acc); border-radius: 14px; box-shadow: 0 18px 50px -18px color-mix(in srgb, var(--bg) 75%, transparent); animation: toastIn .28s var(--ease) both; }
@keyframes toastIn { from { opacity: 0; transform: translateY(8px); } to { opacity: 1; transform: none; } }
.flash .flash-close { border: 0; background: transparent; color: var(--mut); cursor: pointer; font-size: 16px; line-height: 1; padding: 0 2px; }
/* Login / public surfaces follow the reference materials. */
.loginbox { background: var(--panel); border: 1px solid var(--line); border-radius: 18px; box-shadow: 0 24px 80px -32px color-mix(in srgb, var(--bg) 80%, transparent); }
/* Links inside copy. */
.lede a, .sub a { text-decoration: underline; text-underline-offset: 2px; }
/* Tables: sentence-case headers, ledger rhythm (kept from the records-office
   layer; the reference has no table component of its own). */
th { text-transform: none; letter-spacing: 0; }
/* Reduced motion: nothing loops, nothing travels (reference block, extended
   for the word-reveal and card reveals). */
@media (prefers-reduced-motion: reduce) {
  h1 .w > span { transform: none; animation: none; }
  .lede, .reveal, .queue-preview .qbody > * { opacity: 1; transform: none; animation: none; }
}`;

/** Shared behaviour: busy state, appearance modes, nav pill. */
export const DESIGN_JS = `(function () {
  // A submitting form shows progress on its button and ignores a second click.
  document.addEventListener('submit', function (e) {
    var f = e.target; if (!f || f.dataset.noBusy !== undefined) return;
    var b = e.submitter || f.querySelector('button[type=submit], button:not([type])');
    if (!b || b.closest('.iconbtn') || b.closest('.org-switcher')) return;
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
        try { localStorage.setItem('ars-mode4', mode); } catch (err) { /* private mode */ }
        document.querySelectorAll('.mode-dot').forEach(function (d) {
          var on = d.dataset.setMode === mode;
          d.classList.toggle('on', on);
          d.setAttribute('aria-pressed', on ? 'true' : 'false');
        });
      })
      .catch(function () { if (form) form.submit(); });
  });
  // ars-mode4: the last mode this browser chose. If it differs from the
  // server-rendered mode, apply it visually and best-effort reconcile /theme.
  try {
    var saved = localStorage.getItem('ars-mode4');
    var rendered = document.documentElement.dataset.mode;
    if (saved && saved !== rendered && (saved === 'paper' || saved === 'ember' || saved === 'obsidian')) {
      var dot = document.querySelector('.mode-dot[data-set-mode="' + saved + '"]');
      if (dot) dot.click();
    }
  } catch (err) { /* storage unavailable */ }
  // Reference nav pill: follows the hovered link, returns to the active one.
  var nav = document.getElementById('nav');
  if (nav) {
    var pill = document.getElementById('pill');
    var current = nav.querySelector('a.on') || nav.querySelector('a');
    function movePill(a) {
      if (!a || !pill) return;
      pill.style.width = a.offsetWidth + 'px';
      pill.style.transform = 'translateX(' + a.offsetLeft + 'px)';
    }
    nav.addEventListener('mouseover', function (e) {
      var a = e.target && e.target.closest ? e.target.closest('a') : null;
      if (a && nav.contains(a)) movePill(a);
    });
    nav.addEventListener('mouseleave', function () { movePill(current); });
    window.addEventListener('resize', function () { movePill(current); });
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(function () { movePill(current); });
    movePill(current);
  }
})();`;
