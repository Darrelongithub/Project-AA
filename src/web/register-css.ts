/**
 * Register page components, transcribed from the supplied reference HTML
 * (`register-redesign.html`) and scoped under `.regapp` so they cannot leak
 * into — or be diluted by — the shared console stylesheet. The page now rides
 * the shared shell, so its colours are aliases of the global reference tokens
 * (panel, ink, brand, status): one token definition, and the register follows
 * every mode automatically. Only component geometry stays local.
 */
export const REGISTER_CSS = `
/* ── Tokens ─────────────────────────────────────────────────────────────── */
/* Local names the component rules use, each an alias of the shared reference
   token with the same meaning. --bg, --ink, --line, --mono, --sans, --red*,
   --green* and --ink* resolve straight from the global scope (defining them
   here would shadow — or self-reference — the shared values), so Paper,
   Obsidian and Ember all flow through without a second mode table. */
.regapp{
  --surface:var(--panel); --sunken:var(--panel2); --line-soft:var(--line2);
  --ink-2:var(--ink2); --ink-3:var(--ink3);
  --primary:var(--plum-fill); --primary-ink:#FFFFFF;
  --accent-bg:color-mix(in srgb, var(--acc) 8%, var(--panel));
  --accent-line:color-mix(in srgb, var(--acc) 28%, var(--line));
  --amber:var(--k3); --amber-bg:color-mix(in srgb, var(--k3) 16%, transparent);
  --r:8px;
}
.regapp *{ box-sizing:border-box; margin:0; padding:0; }
.regapp{
  font-family:var(--sans); color:var(--ink);
  font-size:14px; line-height:1.45; -webkit-font-smoothing:antialiased;
  background:var(--bg); min-height:100vh;
}
.regapp button,.regapp input,.regapp select{ font:inherit; color:inherit; }
.regapp svg{ width:16px; height:16px; flex:none; stroke:currentColor; fill:none; stroke-width:1.6; stroke-linecap:round; stroke-linejoin:round; }
.regapp :focus-visible{ outline:2px solid var(--primary); outline-offset:2px; border-radius:6px; }
.regapp a{ color:inherit; text-decoration:none; }

/* ── Mail warning banner ────────────────────────────────────────────────── */
.regapp .banner{
  display:flex; align-items:center; gap:12px; padding:10px 16px; background:var(--amber-bg);
  border-bottom:1px solid color-mix(in srgb, var(--k3) 35%, transparent);
  color:var(--amber); font-size:13px;
}
.regapp .banner b{ font-weight:600; }
.regapp .banner a{
  margin-left:auto; color:var(--amber); font-weight:600; text-decoration:underline;
  text-underline-offset:3px; white-space:nowrap;
}

/* ── Page head ──────────────────────────────────────────────────────────── */
.regapp .wrap{ padding:0 0 48px; }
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
.regapp .btn:hover{ border-color:var(--ink3); background:var(--sunken); }
.regapp .btn.pri{ background:var(--primary); color:var(--primary-ink); border-color:var(--primary); }
.regapp .btn.pri:hover{ background:color-mix(in srgb, var(--primary) 86%, #000); }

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
.regapp .chip:hover{ background:var(--sunken); }
.regapp .chip[aria-pressed=true]{
  background:var(--surface); box-shadow:0 1px 2px rgba(20,25,60,.08),0 0 0 1px var(--accent-line);
  color:var(--ink);
}
.regapp .chip.od{ color:var(--red); }
.regapp .chip.od[aria-pressed=true]{ box-shadow:0 0 0 1px color-mix(in srgb, var(--red) 40%, transparent); background:color-mix(in srgb, var(--red) 8%, var(--surface)); }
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
  background:var(--accent-line); z-index:0;
}
.regapp .step:first-child::before{ display:none; }
.regapp .step b{
  position:relative; z-index:1; width:24px; height:24px; border-radius:50%; display:grid;
  place-items:center; background:var(--bg); border:1.5px solid var(--ink3);
  font-family:var(--mono); font-size:11px; font-weight:500; color:var(--primary);
}
.regapp .step span{ font-size:12.5px; font-weight:500; white-space:nowrap; }
.regapp .step:hover b{ border-color:var(--primary); }
.regapp .step[aria-pressed=true] b{
  background:var(--primary); border-color:var(--primary); color:var(--primary-ink);
  box-shadow:0 0 0 4px color-mix(in srgb, var(--primary) 25%, transparent);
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
  display:flex; align-items:center; gap:8px; padding:14px 16px; background:var(--sunken);
  border-bottom:1px solid var(--line);
}
.regapp .field{
  display:flex; align-items:center; gap:8px; height:34px; padding:0 10px;
  border:1px solid var(--line); border-radius:var(--r); background:var(--surface);
  color:var(--ink-3);
}
/* The :not-chain matches the shared form defaults' specificity (and this
   inline stylesheet loads after them), so the toolbar's controls stay bare
   inside their 34px pills instead of becoming 44px boxed form fields. */
.regapp .field input:not([type="checkbox"]):not([type="radio"]):not([type="hidden"]){
  border:0; outline:0; background:none; width:100%; color:var(--ink);
  min-height:0; padding:0; box-shadow:none;
}
.regapp select.field, .regapp .assignwrap select{ min-height:0; box-shadow:none; }
.regapp .field.grow{ flex:1; max-width:360px; }
.regapp .field:focus-within{ border-color:var(--ink-3); }
/* width:auto reclaims the toolbar selects from the shared forms rule
   (input/select { width:100% }), which otherwise gives each one the whole
   bar and squeezes the filter field to nothing. */
.regapp select.field{ width:auto; color:var(--ink-2); padding-right:6px; cursor:pointer; }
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
.regapp tbody tr:hover td{ background:var(--sunken); }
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
  height:28px; padding:0 10px; border:1px dashed color-mix(in srgb, var(--ink3) 60%, transparent); border-radius:14px; background:none;
  font-size:12px; font-weight:500; color:var(--ink-2); cursor:pointer; white-space:nowrap;
}
.regapp .assign:hover{ border-style:solid; border-color:var(--ink-2); color:var(--ink); }
.regapp .foot{
  display:flex; align-items:center; gap:12px; padding:12px 16px; border-top:1px solid var(--line);
  background:var(--sunken); font-size:12px; color:var(--ink-3);
}
.regapp .pg{ margin-left:auto; display:flex; gap:4px; }
.regapp .pg a,.regapp .pg span{
  min-width:30px; height:30px; border:1px solid var(--line); border-radius:6px;
  background:var(--surface); font-family:var(--mono); font-size:12px; display:grid;
  place-items:center; padding:0 6px;
}
.regapp .pg a:hover{ border-color:var(--ink3); }
.regapp .pg a.on{ background:var(--primary); color:var(--primary-ink); border-color:var(--primary); }
.regapp .pg span.dim{ opacity:.45; }
.regapp .empty{ padding:40px; text-align:center; color:var(--ink-3); }
.regapp .empty a{ color:var(--primary); text-decoration:underline; text-underline-offset:2px; }

/* Inline assignment: styled as the reference's dashed "Assign" pill, but a real
   select so it posts to /case/:id/assign. Width is capped by the 84px owner
   column, so the control must never exceed it. */
.regapp .assignwrap{ position:relative; }
.regapp .assignwrap select{
  height:28px; width:76px; border:1px dashed color-mix(in srgb, var(--ink3) 60%, transparent); border-radius:14px;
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
  .regapp .banner{ padding:10px 12px; flex-wrap:wrap; }
  .regapp .banner a{ margin-left:0; }
  .regapp .wrap{ padding:0 0 24px; }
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
@media (prefers-reduced-motion:reduce){
  .regapp *{ transition:none !important; }
}
`;
