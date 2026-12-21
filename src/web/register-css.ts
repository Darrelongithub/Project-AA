/**
 * Register redesign stylesheet.
 *
 * Transcribed from the supplied reference HTML (`register-redesign.html`) and
 * scoped under `.regapp` so it cannot leak into — or be diluted by — the shared
 * console stylesheet in views.ts. Every value here (colour, size, spacing,
 * radius, shadow) is taken from the reference; the only additions are the
 * selectors the real application needs (a form-based toolbar, an overdue flag,
 * an assignment button) and they reuse the reference's own tokens.
 */
export const REGISTER_CSS = `
@font-face { font-family:"Geist"; font-style:normal; font-weight:100 900; font-display:swap; src:url("/assets/fonts/geist.woff2") format("woff2"); }
@font-face { font-family:"Geist Mono"; font-style:normal; font-weight:100 900; font-display:swap; src:url("/assets/fonts/geist-mono.woff2") format("woff2"); }

/* ── Tokens ─────────────────────────────────────────────────────────────── */
.regapp{
  --bg:#F5F3EE; --surface:#FFFFFF; --sunken:#EFECE5; --line:#E4E0D7; --line-soft:#EEEBE4;
  --ink:#171714; --ink-2:#45433D; --ink-3:#6B6860;
  --primary:#2D3A8C; --primary-ink:#FFFFFF; --side:#ECE7DC; --accent-bg:#EEEFF6; --accent-line:#D5D8EA;
  --red:#B3261E; --red-bg:#FBEAE8; --amber:#9A5A00; --amber-bg:#FBF0DC; --green:#2C6A3F; --green-bg:#E5F1E8;
  --r:8px; --mono:"Geist Mono",ui-monospace,monospace; --sans:"Geist",system-ui,sans-serif;
}

/* The page owns the whole viewport: the console's own chrome steps aside.
   The reference resets the document itself, so these rules must sit on html
   and body — scoping them inside .regapp would leave the browser's default
   8px body margin in place and shift the entire layout. */
html.reg-shell, body.reg-shell{
  margin:0; padding:0; background:var(--reg-bg,#F5F3EE);
  font-family:"Geist",system-ui,sans-serif; font-size:14px; line-height:1.45;
}
html.reg-shell[data-theme="dark"]{ background:#0B0B10; }
html.reg-shell[data-mode="ember"]{ background:#0E0906; }
.regapp *{ box-sizing:border-box; margin:0; padding:0; }
.regapp{
  font-family:var(--sans); background:var(--bg); color:var(--ink);
  font-size:14px; line-height:1.45; -webkit-font-smoothing:antialiased;
  min-height:100vh;
}
.regapp button,.regapp input,.regapp select{ font:inherit; color:inherit; }
.regapp svg{ width:16px; height:16px; flex:none; stroke:currentColor; fill:none; stroke-width:1.6; stroke-linecap:round; stroke-linejoin:round; }
.regapp :focus-visible{ outline:2px solid var(--primary); outline-offset:2px; border-radius:6px; }
.regapp a{ color:inherit; text-decoration:none; }

/* ── Shell ──────────────────────────────────────────────────────────────── */
.regapp .app{
  display:grid; grid-template-columns:232px 1fr; min-height:100vh;
  background:linear-gradient(90deg,var(--side) 231px,#E0DACD 231px,#E0DACD 232px,var(--bg) 232px);
}

/* ── Sidebar ────────────────────────────────────────────────────────────── */
.regapp .side{
  background:var(--side); color:var(--ink); padding:16px 12px; display:flex;
  flex-direction:column; gap:20px; position:sticky; top:0; height:100vh;
}
.regapp .brand{ display:flex; align-items:center; gap:10px; padding:2px 6px; }
.regapp .mark{
  width:30px; height:30px; border-radius:7px; background:var(--primary); color:#fff;
  display:grid; place-items:center; font-weight:600; font-size:13px; letter-spacing:-.02em;
}
.regapp .brand b{ display:block; font-size:14px; font-weight:600; }
.regapp .brand span{ font-size:12px; color:var(--ink-3); }
.regapp .nav h6{ font-size:11px; font-weight:500; color:var(--ink-3); padding:0 8px 6px; }
.regapp .nav a{
  display:flex; align-items:center; gap:10px; padding:7px 8px; border-radius:6px;
  color:var(--ink-2); font-size:14px; position:relative;
}
.regapp .nav a:hover{ background:rgba(0,0,0,.04); color:var(--ink); }
.regapp .nav a.on{
  background:var(--surface); color:var(--primary); font-weight:600;
  box-shadow:0 1px 2px rgba(30,30,20,.06),0 0 0 1px #E0DACD;
}
.regapp .nav a.on svg{ color:var(--primary); }
.regapp .nav a.on::before{
  content:''; position:absolute; left:-12px; top:8px; bottom:8px; width:3px;
  border-radius:0 3px 3px 0; background:var(--primary);
}
.regapp .nav a .n{ margin-left:auto; font-family:var(--mono); font-size:12px; color:var(--ink-3); }
.regapp .nav a .n.alert{ color:#fff; background:#D0453A; border-radius:10px; padding:0 7px; line-height:18px; }
.regapp .user{
  margin-top:auto; display:flex; align-items:center; gap:10px; padding:12px 8px 4px;
  border-top:1px solid #E0DACD;
}
.regapp .user b{ display:block; font-size:13px; font-weight:500; }
.regapp .user span{ font-size:12px; color:var(--ink-3); }
.regapp .iconbtn{
  margin-left:auto; width:30px; height:30px; border-radius:6px; border:0; background:none;
  display:grid; place-items:center; color:var(--ink-3); cursor:pointer;
}
.regapp .iconbtn:hover{ background:var(--sunken); color:var(--ink); }
.regapp .av{
  width:28px; height:28px; border-radius:50%; background:var(--sunken); display:grid;
  place-items:center; font-size:11px; font-weight:600; color:var(--ink-2); border:1px solid var(--line);
}
.regapp .user .av{ background:var(--surface); }

/* ── Main ───────────────────────────────────────────────────────────────── */
.regapp .main{ min-width:0; }
.regapp .top{
  height:56px; display:flex; align-items:center; gap:16px; padding:0 32px;
  border-bottom:1px solid var(--line);
}
.regapp .crumb{ font-size:13px; color:var(--ink-3); }
.regapp .crumb b{ color:var(--ink); font-weight:500; }
.regapp .search{
  margin-left:auto; display:flex; align-items:center; gap:8px; width:300px; height:34px;
  padding:0 10px; border:1px solid var(--line); border-radius:var(--r);
  background:var(--surface); color:var(--ink-3); font-size:13px; cursor:pointer;
}
.regapp .search kbd{
  margin-left:auto; font-family:var(--mono); font-size:11px; border:1px solid var(--line);
  border-radius:4px; padding:1px 5px;
}

/* ── Mail warning banner ────────────────────────────────────────────────── */
.regapp .banner{
  display:flex; align-items:center; gap:12px; padding:10px 32px; background:var(--amber-bg);
  border-bottom:1px solid #EED9B0; color:#5C3A00; font-size:13px;
}
.regapp .banner b{ font-weight:600; }
.regapp .banner a{
  margin-left:auto; color:#5C3A00; font-weight:600; text-decoration:underline;
  text-underline-offset:3px; white-space:nowrap;
}

/* ── Page head ──────────────────────────────────────────────────────────── */
.regapp .wrap{ padding:36px 40px 56px; max-width:1320px; }
.regapp .head{ display:flex; align-items:flex-end; gap:16px; flex-wrap:wrap; }
.regapp .head h1{ font-size:32px; font-weight:600; letter-spacing:-.025em; line-height:1.1; }
.regapp .head p{ color:var(--ink-3); margin-top:8px; font-size:14px; }
.regapp .eyebrow{
  display:inline-flex; align-items:center; gap:8px; font-size:12px; font-weight:500;
  color:var(--primary); margin-bottom:10px;
}
.regapp .eyebrow i{ width:6px; height:6px; border-radius:50%; background:var(--primary); }
.regapp .actions{ margin-left:auto; display:flex; gap:8px; }
.regapp .btn{
  height:36px; padding:0 14px; border-radius:var(--r); border:1px solid var(--line);
  background:var(--surface); display:inline-flex; align-items:center; gap:8px;
  font-weight:500; font-size:13px; cursor:pointer;
}
.regapp .btn:hover{ border-color:#CFCABF; background:#FBFAF7; }
.regapp .btn.pri{ background:var(--primary); color:var(--primary-ink); border-color:var(--primary); }
.regapp .btn.pri:hover{ background:#243077; }

/* ── Pipeline: a connected stepper on a tinted rail ─────────────────────── */
.regapp .pipe{
  margin-top:28px; display:flex; align-items:stretch; gap:0; background:var(--accent-bg);
  border:1px solid var(--accent-line); border-radius:12px; padding:6px;
}
.regapp .chip{
  border:0; background:none; border-radius:8px; padding:0 18px; cursor:pointer;
  display:flex; flex-direction:column; justify-content:center; gap:2px; text-align:left;
  color:var(--ink-2);
}
.regapp .chip small{ font-size:11px; color:var(--ink-3); font-family:var(--mono); }
.regapp .chip span{ font-size:14px; font-weight:600; white-space:nowrap; }
.regapp .chip:hover{ background:rgba(255,255,255,.55); }
.regapp .chip[aria-pressed=true]{
  background:var(--surface); box-shadow:0 1px 2px rgba(20,25,60,.08),0 0 0 1px var(--accent-line);
  color:var(--ink);
}
.regapp .chip.od{ color:var(--red); }
.regapp .chip.od[aria-pressed=true]{ box-shadow:0 0 0 1px #EBC4BF; background:#FFF8F7; }
.regapp .rail{
  flex:1; display:grid; grid-template-columns:repeat(6,1fr); margin:0 8px;
  border-left:1px solid var(--accent-line); border-right:1px solid var(--accent-line);
}
.regapp .step{
  position:relative; border:0; background:none; cursor:pointer; padding:12px 4px 10px;
  display:flex; flex-direction:column; align-items:center; gap:8px; border-radius:8px;
  color:var(--ink-2);
}
.regapp .step::before{
  content:''; position:absolute; top:23px; left:-50%; width:100%; height:2px;
  background:#C3C8E2; z-index:0;
}
.regapp .step:first-child::before{ display:none; }
.regapp .step b{
  position:relative; z-index:1; width:24px; height:24px; border-radius:50%; display:grid;
  place-items:center; background:var(--bg); border:1.5px solid #9AA2CF;
  font-family:var(--mono); font-size:11px; font-weight:500; color:var(--primary);
}
.regapp .step span{ font-size:12.5px; font-weight:500; white-space:nowrap; }
.regapp .step:hover b{ border-color:var(--primary); }
.regapp .step[aria-pressed=true] b{
  background:var(--primary); border-color:var(--primary); color:#fff;
  box-shadow:0 0 0 4px rgba(45,58,140,.15);
}
.regapp .step[aria-pressed=true] span{ color:var(--ink); font-weight:600; }
.regapp .step:last-child b{ border-color:var(--green); color:var(--green); }
.regapp .step:last-child[aria-pressed=true] b{ background:var(--green); color:#fff; }

/* ── Table card ─────────────────────────────────────────────────────────── */
.regapp .card{
  margin-top:16px; border:1px solid var(--line); border-radius:10px;
  background:var(--surface); overflow:hidden;
}
.regapp .bar{
  display:flex; align-items:center; gap:8px; padding:14px 16px; background:#FBFAF7;
  border-bottom:1px solid var(--line);
}
.regapp .field{
  display:flex; align-items:center; gap:8px; height:34px; padding:0 10px;
  border:1px solid var(--line); border-radius:var(--r); background:var(--surface);
  color:var(--ink-3);
}
.regapp .field input{ border:0; outline:0; background:none; width:100%; color:var(--ink); }
.regapp .field.grow{ flex:1; max-width:360px; }
.regapp .field:focus-within{ border-color:var(--ink-3); }
.regapp select.field{ color:var(--ink-2); padding-right:6px; cursor:pointer; }
.regapp .bar .meta{ margin-left:auto; font-size:12px; color:var(--ink-3); }
.regapp table{ width:100%; border-collapse:collapse; table-layout:fixed; }
.regapp th{
  font-size:12px; font-weight:500; color:var(--ink-3); text-align:left; padding:12px 16px;
  border-bottom:1px solid var(--line); background:var(--surface); white-space:nowrap;
}
.regapp th.sorted{ color:var(--primary); }
.regapp td{ padding:18px 16px; border-bottom:1px solid var(--line-soft); vertical-align:middle; }
.regapp tr:last-child td{ border-bottom:0; }
.regapp tbody tr{ cursor:pointer; position:relative; }
.regapp tbody tr:hover td{ background:#FAFAFC; }
.regapp .go{
  opacity:0; color:var(--primary); transition:opacity .12s,transform .12s; transform:translateX(-4px);
}
.regapp tbody tr:hover .go{ opacity:1; transform:none; }
.regapp .who{ display:flex; align-items:center; gap:14px; min-width:0; }
.regapp .who>div{ min-width:0; }
.regapp .mono{
  width:38px; height:38px; border-radius:10px; flex:none; display:grid; place-items:center;
  font-size:13px; font-weight:600; letter-spacing:.02em;
}
.regapp .t0{ background:#DCEAE0; color:#24563C; }
.regapp .t1{ background:#F4E0D5; color:#86391C; }
.regapp .t2{ background:#F1E7CC; color:#6E5210; }
.regapp .t3{ background:#DDE5EE; color:#2F4660; }
.regapp .t4{ background:#ECE0EA; color:#663A60; }
.regapp tbody tr.late td:first-child{ box-shadow:inset 3px 0 0 var(--red); }
.regapp .name{
  font-weight:600; font-size:15px; letter-spacing:-.01em; white-space:nowrap;
  overflow:hidden; text-overflow:ellipsis;
}
.regapp .case-link{ display:block; color:inherit; text-decoration:none; overflow:hidden; text-overflow:ellipsis; }
.regapp .case-link:hover{ text-decoration:underline; }
.regapp .case-link:focus-visible{ outline:2px solid var(--primary); outline-offset:3px; border-radius:3px; }
.regapp .sub{
  font-family:var(--mono); font-size:11.5px; color:var(--ink-3); white-space:nowrap;
  overflow:hidden; text-overflow:ellipsis; margin-top:2px;
}
.regapp .sub i{ font-style:normal; color:#B5B1A7; margin:0 6px; }
.regapp .sub em{ font-style:normal; font-family:var(--sans); font-size:12px; }
.regapp .as{
  width:26px; height:26px; border-radius:6px; display:grid; place-items:center;
  font-family:var(--mono); font-weight:500; font-size:13px;
}
.regapp .as.R{ background:var(--red-bg); color:var(--red); }
.regapp .as.O{ background:var(--amber-bg); color:var(--amber); }
.regapp .as.G{ background:var(--green-bg); color:var(--green); }
.regapp .track{ display:flex; gap:3px; margin-bottom:6px; }
.regapp .track i{ height:4px; flex:1; max-width:22px; border-radius:2px; background:var(--line); }
.regapp .track i.f{ background:var(--ink-2); }
.regapp .late .track i.f{ background:var(--red); }
.regapp .done .track i.f{ background:var(--green); }
.regapp .stage{
  display:flex; align-items:center; gap:8px; font-size:13.5px; font-weight:500; white-space:nowrap;
}
.regapp .flag{
  font-size:11px; font-weight:600; color:var(--red); background:var(--red-bg);
  padding:1px 7px; border-radius:4px;
}
.regapp .num{ font-family:var(--mono); font-size:13px; color:var(--ink-2); }
.regapp .ev{ display:flex; align-items:center; gap:8px; }
.regapp .ev b{ display:block; width:36px; height:4px; border-radius:2px; background:var(--line); overflow:hidden; }
.regapp .ev b i{ display:block; height:100%; background:var(--ink-2); }
.regapp .dots{ display:flex; gap:3px; align-items:center; }
.regapp .dots i{ width:7px; height:7px; border-radius:50%; background:var(--line); }
.regapp .dots i.f{ background:var(--ink-2); }
.regapp .dots.all i.f{ background:var(--green); }
.regapp .dots em{
  font-style:normal; font-family:var(--mono); font-size:12px; color:var(--ink-3); margin-left:6px;
}
.regapp .age{ font-size:13.5px; font-weight:500; }
.regapp .age.old{ color:var(--red); font-weight:600; }
.regapp .assign{
  height:28px; padding:0 10px; border:1px dashed #BDB8AC; border-radius:14px; background:none;
  font-size:12px; font-weight:500; color:var(--ink-2); cursor:pointer; white-space:nowrap;
}
.regapp .assign:hover{ border-style:solid; border-color:var(--ink-2); color:var(--ink); }
.regapp .foot{
  display:flex; align-items:center; gap:12px; padding:12px 16px; border-top:1px solid var(--line);
  background:#FBFAF7; font-size:12px; color:var(--ink-3);
}
.regapp .pg{ margin-left:auto; display:flex; gap:4px; }
.regapp .pg a,.regapp .pg span{
  min-width:30px; height:30px; border:1px solid var(--line); border-radius:6px;
  background:var(--surface); font-family:var(--mono); font-size:12px; display:grid;
  place-items:center; padding:0 6px;
}
.regapp .pg a:hover{ border-color:#CFCABF; }
.regapp .pg a.on{ background:var(--primary); color:var(--primary-ink); border-color:var(--primary); }
.regapp .pg span.dim{ opacity:.45; }
.regapp .empty{ padding:40px; text-align:center; color:var(--ink-3); }
.regapp .empty a{ color:var(--primary); text-decoration:underline; text-underline-offset:2px; }

/* Inline assignment: styled as the reference's dashed "Assign" pill, but a real
   select so it posts to /case/:id/assign. Width is capped by the 84px owner
   column, so the control must never exceed it. */
.regapp .assignwrap{ position:relative; }
.regapp .assignwrap select{
  height:28px; width:76px; border:1px dashed #BDB8AC; border-radius:14px;
  background:transparent; font-size:12px; font-weight:500; color:var(--ink-2);
  padding:0 4px 0 8px; cursor:pointer; appearance:none; -webkit-appearance:none;
}
.regapp .assignwrap select:hover{ border-style:solid; border-color:var(--ink-2); color:var(--ink); }
.regapp .assignwrap select:focus-visible{ outline:2px solid var(--primary); outline-offset:1px; }

/* ── Responsive (reference breakpoints, kept for completeness) ──────────── */
@media (max-width:1180px){
  .regapp .col-ev{ display:none; }
  .regapp .step span{ font-size:11.5px; }
}
@media (max-width:900px){
  .regapp .app{ grid-template-columns:1fr; background:var(--bg); }
  .regapp .side{ display:none; }
  .regapp .top{ padding:0 16px; }
  .regapp .search{ width:auto; flex:1; max-width:none; }
  .regapp .crumb{ display:none; }
  .regapp .banner{ padding:10px 16px; flex-wrap:wrap; }
  .regapp .banner a{ margin-left:0; }
  .regapp .wrap{ padding:20px 16px 40px; }
  .regapp .actions{ margin-left:0; width:100%; }
  .regapp .actions .btn{ flex:1; justify-content:center; }
  .regapp .pipe{ overflow-x:auto; }
  .regapp .rail{ min-width:560px; }
  .regapp .chip{ padding:0 12px; }
  .regapp .bar{ flex-wrap:wrap; }
  .regapp .field.grow{ max-width:none; flex-basis:100%; }
  .regapp .bar .meta{ display:none; }
  .regapp table,.regapp tbody{ display:block; }
  .regapp thead{ display:none; }
  .regapp tbody tr{
    display:grid; grid-template-columns:minmax(0,1fr) auto; gap:10px 12px; padding:14px;
    border-bottom:1px solid var(--line-soft);
  }
  .regapp td{ display:block; padding:0; border:0; min-width:0; }
  .regapp tbody tr.late{ box-shadow:inset 3px 0 0 var(--red); }
  .regapp tbody tr.late td:first-child{ box-shadow:none; }
  .regapp .c-case{ grid-column:1; grid-row:1; }
  .regapp .c-as{ grid-column:2; grid-row:1; }
  .regapp .c-stage{ grid-column:1/-1; grid-row:2; }
  .regapp .c-chk{ grid-column:1; grid-row:3; }
  .regapp .c-age{ grid-column:2; grid-row:3; text-align:right; }
  .regapp .c-age .sub{ display:none; }
  .regapp .c-own,.regapp .col-ev,.regapp .go{ display:none; }
  .regapp .mono{ width:34px; height:34px; }
  .regapp .foot{ flex-wrap:wrap; }
  .regapp .pg{ margin-left:0; }
}
/* ── Appearance modes ───────────────────────────────────────────────────
   Paper (light) is the reference above. Obsidian and ember map the two dark
   appearances onto the same token names so the register follows the theme
   chosen everywhere else in the console. */
[data-theme="dark"] .regapp{
  --bg:#0B0B10; --surface:#15151D; --sunken:#1C1C25; --line:#2A2A34; --line-soft:#22222B;
  --ink:#F2F2F5; --ink-2:#C6C6CF; --ink-3:#9C9CA8;
  --primary:#9AA7FF; --primary-ink:#0B0B18; --side:#101017; --accent-bg:#1D1F33; --accent-line:#343851;
  --red:#FF8A80; --red-bg:#3A201D; --amber:#FFC46B; --amber-bg:#3A2C14; --green:#7BD99A; --green-bg:#17301F;
}
[data-mode="ember"] .regapp{
  --bg:#0E0906; --surface:#1A120C; --sunken:#241811; --line:#38271A; --line-soft:#2A1D13;
  --ink:#F7EFE6; --ink-2:#DECFC0; --ink-3:#B09B87;
  --primary:#FFAB73; --primary-ink:#241106; --side:#140D08; --accent-bg:#33200F; --accent-line:#59371C;
  --red:#FF9D8A; --red-bg:#3D1E16; --amber:#FFC46B; --amber-bg:#3D2A10; --green:#A8D97A; --green-bg:#22300F;
}
.regapp .brand .crest svg{ width:34px; height:34px; border-radius:8px; display:block; }
.regapp .mode-dots{ display:inline-flex; align-items:center; gap:6px; padding:4px; border-radius:99px; background:var(--sunken); border:1px solid var(--line); margin-left:auto; }
.regapp .mode-dots form{ display:inline; margin:0; }
.regapp .mode-dot{ width:18px; height:18px; min-width:18px; min-height:18px; border-radius:50%; border:0; padding:0; cursor:pointer; transition:transform .15s ease, box-shadow .15s ease; }
.regapp .mode-dot:hover{ transform:scale(1.15); }
.regapp .mode-dot.on{ box-shadow:0 0 0 2px var(--sunken), 0 0 0 3.5px var(--ink); }
.regapp .mode-dot:focus-visible{ outline:2px solid var(--primary); outline-offset:2px; }
@media (prefers-reduced-motion:reduce){
  .regapp *{ transition:none !important; }
}
`;
