/**
 * Server-rendered views + embedded design system. Zero external assets: the
 * whole UI is one self-contained HTML document per page (portable, preview-safe).
 *
 * v5 design: premium light-first purple system, pure Manrope typography,
 * clean cards (no heavy bevel), refined spacing & hierarchy. Dark mode still available.
 */
import { EMAIL_CATEGORY_LABELS, LIFECYCLE_LABELS, LIFECYCLE_ORDER, type EmailCategory, type LifecycleStage, type Priority, type StaffUser } from "../types";
import { DESIGN_CSS, DESIGN_JS } from "./design";

export type Theme = "light" | "dark";

/** Appearance modes mapped onto the theme system: paper = light, obsidian and
 * ember are the two dark appearances. data-theme stays light/dark for the
 * existing token contract; data-mode selects the finer appearance. */
export type Mode = "obsidian" | "ember" | "paper";

export function modeForTheme(theme: Theme, mode?: Mode | null): Mode {
  if (mode === "obsidian" || mode === "ember" || mode === "paper") return mode;
  return theme === "dark" ? "obsidian" : "paper";
}


export function esc(s: unknown): string {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function fmtDate(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (isNaN(d.getTime())) return iso;
  return d.toLocaleString("en-KE", { hour12: false, day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
}


/** SLA countdown text (feature 28). */
export function slaText(dueAt: string | null, handledAt: string | null): string {
  if (!dueAt) return "";
  if (handledAt) return "handled";
  const ms = new Date(dueAt).getTime() - Date.now();
  if (ms <= 0) {
    const over = Math.round(-ms / 60000);
    return over >= 60 ? `overdue ${Math.floor(over / 60)}h ${over % 60}m` : `overdue ${over}m`;
  }
  const mins = Math.round(ms / 60000);
  return mins >= 60 ? `${Math.floor(mins / 60)}h ${mins % 60}m left` : `${mins}m left`;
}


/** Numeric PDF readability (0-100) with a thin bar; >=75 is the auto-pass gate. */
export function readabilityScore(score: number | undefined, threshold = 75): string {
  const s = Math.max(0, Math.min(100, Math.round(score ?? 0)));
  const ok = s >= threshold;
  const cls = ok ? "b-green" : s >= 40 ? "b-orange" : "b-red";
  return `<span class="scorewrap"><span class="badge ${cls}">${s}% readable</span>
    <span class="scorebar" title="PDF readability ${s}% — automatic pass needs ${threshold}%"><span class="scorebar-fill ${ok ? "good" : "low"}" style="width:${s}%"></span></span></span>`;
}

export function triageBadge(t: string | null): string {
  if (!t) return `<span class="badge b-gray">—</span>`;
  const cls = t === "Green" ? "b-green" : t === "Orange" ? "b-orange" : "b-red";
  return `<span class="badge ${cls}"><span class="bdot">●</span>${esc(t)}</span>`;
}

export function priorityBadge(p: Priority): string {
  const cls = p === "urgent" ? "b-red" : p === "high" ? "b-orange" : "b-gray";
  return `<span class="badge ${cls}">${esc(p)}</span>`;
}

export function lifecycleBadge(l: LifecycleStage, labels?: Record<string, string>): string {
  const cls =
    l === "completed" ? "b-green" : l === "awaiting_review" ? "b-orange" : l === "verification" ? "b-blue" : "b-purple";
  return `<span class="badge ${cls}">${esc(labels?.[l] ?? LIFECYCLE_LABELS[l])}</span>`;
}

export function categoryBadge(c: EmailCategory | null): string {
  if (!c) return "";
  return `<span class="badge b-gray">${esc(EMAIL_CATEGORY_LABELS[c])}</span>`;
}

export function lifecycleStepper(current: LifecycleStage, labels?: Record<string, string>): string {
  const idx = LIFECYCLE_ORDER.indexOf(current);
  const steps = LIFECYCLE_ORDER.map((s, i) => {
    const cls = i < idx ? "step done" : i === idx ? "step current" : "step";
    return `<div class="${cls}"><span class="dot">${i < idx ? "✓" : i === idx ? "●" : ""}</span>${esc(labels?.[s] ?? LIFECYCLE_LABELS[s])}</div>`;
  });
  return `<div class="stepper">${steps.join('<div class="step-line"></div>')}</div>`;
}

/** v3 gauge: 240° sweep, thin track, gradient arc, knob, threshold ticks.
 * Still server-rendered as link to live queue. No fake capacity or threshold zones.
 * When `total` is supplied the arc is the actual proportion n/total of all
 * cases (the honest share); without it the ring falls back to a soft ceiling
 * so a lone count still reads at a glance. The number is always the truth. */
export function gauge(opts: { n: number; label: string; href: string; tone?: "purple" | "green" | "orange" | "blue" | "red"; caption?: string; total?: number }): string {
  const tone = opts.tone ?? "blue";
  const mappedTone = tone === "red" ? "orange" : tone;
  const toneColor: Record<string, string> = {
    purple: "var(--plum-mid)",
    blue: "var(--blue)",
    green: "var(--green)",
    orange: "var(--orange)",
    yellow: "var(--yellow)",
  };
  const n = Math.max(0, opts.n);
  const total = opts.total ?? 0;
  const frac = total > 0
    ? Math.min(n / total, 1)
    : n === 0 ? 0 : Math.max(0.06, Math.min(n / Math.max(10, Math.ceil(n * 1.35)), 1));
  // 240° sweep geometry from concept: S=150, SW=240, C=100, R=82
  const S = 150, SW = 240, C = 100, R = 82;
  const pt = (a: number, r: number): [number, number] => [C + r * Math.cos(a * Math.PI / 180), C + r * Math.sin(a * Math.PI / 180)];
  const arcPath = (a0: number, a1: number, r = R): string => {
    const [x0, y0] = pt(a0, r);
    const [x1, y1] = pt(a1, r);
    return `M${x0.toFixed(2)} ${y0.toFixed(2)}A${r} ${r} 0 ${a1 - a0 > 180 ? 1 : 0} 1 ${x1.toFixed(2)} ${y1.toFixed(2)}`;
  };
  const endA = S + SW * frac;
  const [kx, ky] = pt(endA, R);
  const color = toneColor[mappedTone] ?? toneColor.blue;
  const gradId = `g-${Math.random().toString(36).slice(2,9)}`;
  // thin track + gradient arc + knob + threshold ticks (only where real ticks exist — none for homepage)
  return `<a class="gauge g-${mappedTone}" href="${esc(opts.href)}" title="Open ${esc(opts.label)}">
    <span class="g-ring">
      <svg viewBox="0 0 200 170" width="200" height="170" aria-hidden="true" class="gsvg">
        <defs><linearGradient id="${gradId}" x1="25" y1="140" x2="175" y2="140"><stop offset="0" stop-color="var(--plum-mid)"/><stop offset="1" stop-color="${color}"/></linearGradient></defs>
        <path class="g-track" d="${arcPath(S, S + SW)}" fill="none" stroke="var(--line2)" stroke-width="9" stroke-linecap="round"/>
        <path class="g-arc" d="${arcPath(S, S + SW - 0.01)}" fill="none" stroke="url(#${gradId})" stroke-width="9" stroke-linecap="round" stroke-dasharray="${(frac * 100).toFixed(1)} 100" pathLength="100"/>
        ${n > 0 ? `<circle cx="${kx.toFixed(2)}" cy="${ky.toFixed(2)}" r="7.5" fill="var(--card)" stroke="${color}" stroke-width="2.5"/>` : ""}
        <text class="g-num" x="100" y="104" text-anchor="middle" style="font:600 40px/1 var(--font-body);letter-spacing:-.04em;fill:var(--ink)">${n}</text>
        <text class="g-sub" x="100" y="122" text-anchor="middle" style="font:500 9.5px var(--font-body);fill:var(--muted)">${esc(opts.caption ?? "")}</text>
      </svg>
    </span>
    <span class="g-l">${esc(opts.label)}</span>
  </a>`;
}


/** Deterministic, solid-tone initials avatar. */
export function avatar(name: string | null | undefined, size = 34): string {
  const n = String(name ?? "").trim() || "?";
  const initials =
    n
      .split(/\s+/)
      .slice(0, 2)
      .map((w) => (w[0] ?? "").toUpperCase())
      .join("") || "?";
  const palette: Array<[string, string]> = [
    ["#26113f", "#26113f"],
    ["#3a1b5e", "#3a1b5e"],
    ["#45265f", "#45265f"],
    ["#33203f", "#33203f"],
    ["#4a2a68", "#4a2a68"],
    ["#3b2255", "#3b2255"],
    ["#6a4098", "#6a4098"],
  ];
  let h = 0;
  for (const ch of n) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  const c1 = palette[h % palette.length][0];
  return `<span class="avatar" style="width:${size}px;height:${size}px;font-size:${Math.round(size * 0.38)}px;background:${c1}">${esc(initials)}</span>`;
}

/** Render the organization-owned logo, or the Project ARS product mark when
 * none is configured: accent rounded square, chevron "A" with arrowhead.
 * Square/glyph colors follow the active appearance mode via --logo-acc /
 * --logo-on (design layer), defaulting to the obsidian values. */
export function crest(size = 40, variant: "auto" | "white" = "auto", logo?: string | null, alt = "Organization"): string {
  if (logo) return `<span class="crest" style="height:${size}px"><img src="${esc(logo)}" alt="${esc(alt)}" style="max-height:${size}px;max-width:${size * 3}px;object-fit:contain"></span>`;
  return `<span class="crest ars-mark ${variant === "white" ? "ars-mark-white" : ""}" style="height:${size}px" role="img" aria-label="${esc(alt)} | Project ARS"><svg viewBox="0 0 48 48" width="${size}" height="${size}" aria-hidden="true"><rect width="48" height="48" rx="13.2" style="fill:var(--logo-acc,#8b8dff)"/><path d="M13.2 36 24 12l10.8 24" fill="none" style="stroke:var(--logo-on,#0a0b1c)" stroke-width="4.1" stroke-linecap="round" stroke-linejoin="round"/><path d="M18.6 29.4h12m-3.8-3.8 3.8 3.8-3.8 3.8" fill="none" style="stroke:var(--logo-on,#0a0b1c)" stroke-width="3.6" stroke-linecap="round" stroke-linejoin="round"/></svg></span>`;
}

export function flagLabel(t: string): string {
  const special: Record<string, string> = {
    name_mismatch: "Name mismatch",
    grade_below_requirement: "Grade below requirement",
    low_confidence: "Low confidence",
    watcher_flag: "Watcher flag",
    duplicate_submission: "Duplicate submission",
    identity_check: "Identity check",
    late_submission: "Late submission",
    anomaly: "Anomaly",
    wrong_document: "Wrong document",
  };
  if (special[t]) return special[t];
  return t.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

const ICONS: Record<string, string> = {
  grid: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1.8"/><rect x="14" y="3" width="7" height="7" rx="1.8"/><rect x="3" y="14" width="7" height="7" rx="1.8"/><rect x="14" y="14" width="7" height="7" rx="1.8"/></svg>`,
  inbox: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M22 12h-6l-2 3h-4l-2-3H2"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11Z"/></svg>`,
  users: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>`,
  gear: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z"/></svg>`,
  shield: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/></svg>`,
  bell: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/></svg>`,
  search: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>`,
  moon: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg>`,
  sun: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M4.93 4.93l1.41 1.41m11.32 11.32 1.41 1.41M2 12h2m16 0h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>`,
  chart: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 3v18h18"/><path d="M7 15v3M12 10v8M17 6v12"/></svg>`,
  clip: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg>`,
  star: `<svg viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2.5 14.9 8.6 21.5 9.5 16.7 14.1 17.9 20.7 12 17.5 6.1 20.7 7.3 14.1 2.5 9.5 9.1 8.6 12 2.5z"/></svg>`,
  "star-o": `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2.5 14.9 8.6 21.5 9.5 16.7 14.1 17.9 20.7 12 17.5 6.1 20.7 7.3 14.1 2.5 9.5 9.1 8.6 12 2.5z"/></svg>`,
  send: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m22 2-7 20-4-9-9-4 20-7z"/><path d="M22 2 11 13"/></svg>`,
  flag: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z"/><path d="M4 22v-7"/></svg>`,
  trash: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>`,
  alert: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>`,
  archive: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="5" rx="1"/><path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8"/><path d="M10 12h4"/></svg>`,
  card: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="4" width="20" height="16" rx="2"/><path d="M2 10h20"/><path d="M6 15h3"/></svg>`,
};

export function icon(name: keyof typeof ICONS, size = 17): string {
  return `<span class="icn" style="width:${size}px;height:${size}px">${ICONS[name]}</span>`;
}

/** WCAG relative luminance for a six-digit sRGB colour. */
function relativeLuminance(hex: string): number | null {
  const match = /^#([0-9a-f]{6})$/i.exec(hex.trim());
  if (!match) return null;
  const value = parseInt(match[1], 16);
  const channels = [(value >> 16) & 255, (value >> 8) & 255, value & 255].map((channel) => {
    const srgb = channel / 255;
    return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function contrastRatio(foreground: string, background: string): number {
  const fg = relativeLuminance(foreground);
  const bg = relativeLuminance(background);
  if (fg === null || bg === null) return 1;
  return (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
}

function mixHex(hex: string, target: string, amount: number): string {
  const sourceMatch = /^#([0-9a-f]{6})$/i.exec(hex.trim());
  const targetMatch = /^#([0-9a-f]{6})$/i.exec(target.trim());
  if (!sourceMatch || !targetMatch) return hex;
  const source = parseInt(sourceMatch[1], 16);
  const destination = parseInt(targetMatch[1], 16);
  const channel = (shift: number) => {
    const from = (source >> shift) & 255;
    const to = (destination >> shift) & 255;
    return Math.round(from + (to - from) * amount).toString(16).padStart(2, "0");
  };
  return `#${channel(16)}${channel(8)}${channel(0)}`;
}

/** Move a brand colour only as far as needed to meet normal-text contrast. */
function mixUntilReadable(hex: string, background: string, target: string): string {
  if (contrastRatio(hex, background) >= 4.5) return hex;
  let low = 0;
  let high = 1;
  for (let step = 0; step < 24; step++) {
    const mid = (low + high) / 2;
    if (contrastRatio(mixHex(hex, target, mid), background) >= 4.5) high = mid;
    else low = mid;
  }
  return mixHex(hex, target, high);
}

/** Ensure branded text accents remain readable against the light paper surface. */
function accentOnPaper(hex: string): string {
  const match = /^#([0-9a-f]{6})$/i.exec(hex.trim());
  if (!match) return hex;
  const value = parseInt(match[1], 16);
  const channels = [(value >> 16) & 255, (value >> 8) & 255, value & 255];
  const average = channels.reduce((sum, channel) => sum + channel, 0) / (3 * 255);
  // Keep the existing half-strength plum treatment for brighter accents, then
  // verify it rather than assuming every hue darkens at the same rate.
  const preferred = average > 0.32 ? mixHex(hex, "#000000", 0.5) : hex;
  // #f0edf4 is the darkest light-theme surface; it is the limiting case for
  // dark text, while pure white is the limiting case for its white button label.
  return mixUntilReadable(preferred, "#f0edf4", "#000000");
}

/** Brighten a tenant accent only when it lacks contrast on the dark canvas. */
function accentOnDark(hex: string): string {
  return mixUntilReadable(hex, "#211a2b", "#ffffff");
}

/** A modestly brighter button hover that keeps its white label readable. */
function hoverOnPaper(hex: string): string {
  const base = accentOnPaper(hex);
  const hover = mixHex(base, "#ffffff", 0.08);
  return contrastRatio(hover, "#ffffff") >= 4.5 ? hover : base;
}

const PALETTE_JS = `
(function () {
  var pal = document.getElementById('palette');
  if (!pal) return;
  var q = document.getElementById('palette-q');
  var res = document.getElementById('palette-res');
  var sel = 0; var items = []; var timer = null;

  var LINKS = __PALETTE_LINKS__;

  function close() { pal.classList.remove('open'); q.value = ''; render([]); }
  function open() { pal.classList.add('open'); sel = 0; setTimeout(function(){ q.focus(); }, 10); run(); }
  function esc(s){ return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }

  function render(list) {
    items = list;
    res.innerHTML = list.length ? list.map(function (it, i) {
      return '<div class="pal-item' + (i === sel ? ' sel' : '') + '" data-i="' + i + '">' +
        (it.avatar || '') + '<span>' + esc(it.label) + (it.sub ? ' <span class="muted small">' + esc(it.sub) + '</span>' : '') + '</span>' +
        '<span class="hint">' + esc(it.hint || '') + '</span></div>';
    }).join('') : '<div class="pal-item muted">No matching records.</div>';
    Array.prototype.forEach.call(res.querySelectorAll('.pal-item[data-i]'), function (el) {
      el.addEventListener('click', function () { go(Number(el.dataset.i)); });
    });
  }
  function go(i) { if (items[i]) location.href = items[i].href; }

  function run() {
    var term = q.value.trim();
    if (!term) { sel = 0; render(LINKS); return; }
    var links = LINKS.filter(function (l) { return (l.label + ' ' + l.keys).toLowerCase().indexOf(term.toLowerCase()) >= 0; });
    res.innerHTML = '<div class="pal-item muted">Searching the workspace…</div>';
    clearTimeout(timer);
    timer = setTimeout(function () {
      fetch('/api/search?q=' + encodeURIComponent(term), { headers: { 'Accept': 'application/json' } })
        .then(function (r) { return r.json(); })
        .then(function (j) {
          var out = (j.applicants || []).map(function (a) {
            return { label: a.ref_number, sub: a.name + ' · ' + a.email, hint: a.lifecycle.replace(/_/g,' '), href: '/case/' + a.id, avatar: a.avatar };
          });
          sel = 0; render(out.concat(links));
        })
        .catch(function () { sel = 0; render(links); });
    }, 140);
  }

  document.addEventListener('keydown', function (e) {
    var tag = (e.target && e.target.tagName) || '';
    var typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (e.target && e.target.isContentEditable);
    if (e.key === '/' && !typing && !pal.classList.contains('open')) {
      var oq = document.getElementById('q');
      if (oq && document.getElementById('queue')) { e.preventDefault(); oq.focus(); return; }
      e.preventDefault(); open(); return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); pal.classList.contains('open') ? close() : open(); }
    if (!pal.classList.contains('open')) return;
    if (e.key === 'Escape') close();
    if (e.key === 'ArrowDown') { e.preventDefault(); sel = Math.min(sel + 1, items.length - 1); render(items); }
    if (e.key === 'ArrowUp') { e.preventDefault(); sel = Math.max(sel - 1, 0); render(items); }
    if (e.key === 'Enter') { e.preventDefault(); go(sel); }
  });
  var cmd = document.getElementById('cmd');
  if (cmd) cmd.addEventListener('click', function (e) { e.preventDefault(); open(); });
  var headerQ = document.getElementById('q');
  if (headerQ) headerQ.addEventListener('input', function () {
    if (document.getElementById('queue')) return; // the Overview filters its queue instead
    q.value = headerQ.value;
    open();
  });
  pal.addEventListener('click', function (e) { if (e.target === pal) close(); });
  q.addEventListener('input', function () { sel = 0; run(); });
})();
`;

const TOAST_JS = `
(function () {
  var t = document.querySelector('.flash');
  if (t) {
    t.setAttribute('role', t.classList.contains('err') ? 'alert' : 'status');
    t.addEventListener('click', function () { t.classList.add('bye'); setTimeout(function () { t.remove(); }, 260); });
    setTimeout(function () { t.classList.add('bye'); setTimeout(function () { if (t.parentNode) t.remove(); }, 280); }, 5200);
  }

  document.querySelectorAll('[data-rel]').forEach(function (el) {
    var ts = new Date(el.getAttribute('data-rel')).getTime();
    if (isNaN(ts)) return;
    var diff = Date.now() - ts;
    var txt;
    if (diff < 90e3) txt = 'just now';
    else if (diff < 3600e3) txt = Math.round(diff / 60e3) + 'm ago';
    else if (diff < 86400e3) txt = Math.round(diff / 3600e3) + 'h ago';
    else if (diff < 7 * 86400e3) txt = Math.round(diff / 86400e3) + 'd ago';
    else return;
    el.textContent = txt;
  });
})();
`;



export function layout(opts: {
  title: string;
  content: string;
  user?: StaffUser;
  unread?: number;
  active?: string;
  publicPage?: boolean;
  csrf?: string;
  theme?: Theme;
  mode?: Mode;
  /** Organization-owned identity and colors. */
  institution?: string;
  brand?: { primary: string; accent: string; logo?: string | null; tagline?: string };
  /** DEMO: organizations the signed-in admin can switch between. */
  organizations?: Array<{ id: number; name: string }>;
  activeOrganizationId?: number;
  /** False while viewing another organization: AI usage is scoped to the
   *  account's own organization, so nav and the command palette omit it. */
  aiUsageAvailable?: boolean;
  /** Persistent, non-dismissable operating warning shown above every page. */
  notice?: string;
}): string {
  const brand = opts.brand;
  const brandStyle = brand && /^#[0-9a-f]{6}$/i.test(brand.primary) && /^#[0-9a-f]{6}$/i.test(brand.accent)
    ? `<style>:root{--plum:${accentOnDark(brand.primary)};--plum-mid:${accentOnDark(brand.accent)};--plum-hover:${hoverOnPaper(brand.primary)};--plum-soft:${accentOnDark(brand.accent)};--plum-light:${accentOnDark(brand.accent)};--plum-deep:${accentOnDark(brand.primary)};--plum-fill:${accentOnPaper(brand.primary)};--plum-outline:${brand.primary};}[data-theme="light"]{--plum:${accentOnPaper(brand.primary)};--plum-mid:${accentOnPaper(brand.accent)};--plum-soft:${accentOnPaper(brand.accent)};--plum-light:${accentOnPaper(brand.accent)};--plum-hover:${hoverOnPaper(brand.primary)};--plum-deep:${accentOnPaper(brand.primary)};--plum-fill:${accentOnPaper(brand.primary)};--plum-outline:${accentOnPaper(brand.primary)};}</style>`
    : "";
  const theme: Theme = opts.theme === "dark" ? "dark" : "light"; // default light for now
  const currentMode = modeForTheme(theme, opts.mode);
  const inst = opts.institution ?? "Organization";
  const themeCsrf = opts.user ? `<input type="hidden" name="_csrf" value="${esc(opts.csrf)}">` : "";

  // Three-appearance switcher (obsidian / ember / paper). Each dot posts to
  // /theme; the design-layer script upgrades this to an instant swap with no
  // reload, and the form still works with scripting disabled.
  const modeDots: Array<{ mode: Mode; label: string; bg: string }> = [
    { mode: "obsidian", label: "Obsidian", bg: "linear-gradient(135deg,#43435c,#0f0f17)" },
    { mode: "ember", label: "Ember", bg: "linear-gradient(135deg,#ff8a4c,#3a1c0d)" },
    { mode: "paper", label: "Paper", bg: "linear-gradient(135deg,#ffffff,#dfe3ea)" },
  ];
  const themeBtn = `<span class="mode-dots" role="group" aria-label="Appearance">${modeDots.map((d) => `<form method="post" action="/theme" style="display:inline">${themeCsrf}<input type="hidden" name="theme" value="${d.mode}"><button class="mode-dot${d.mode === currentMode ? " on" : ""}" type="submit" data-set-mode="${d.mode}" aria-pressed="${d.mode === currentMode}" aria-label="${d.label} appearance" title="${d.label} appearance" style="background:${d.bg}"></button></form>`).join("")}</span>`;

  // Ctrl+K palette links follow the same role separation as the navigation.
  const paletteLinks: Array<{ label: string; hint: string; href: string; keys: string }> = [];
  if (opts.user) {
    paletteLinks.push({ label: "Overview", hint: "home", href: "/", keys: "dashboard home overview" });
    paletteLinks.push({ label: "Cases", hint: "case progression", href: "/cases", keys: "intake applications pipeline levels received checked review completed" });
    paletteLinks.push({ label: "Queues", hint: "case queues", href: "/applicants", keys: "case queues cases review waiting documents human decision enquiries applicants" });
    paletteLinks.push(
      { label: "Completed & verified queue", hint: "queue", href: "/applicants?queue=completed", keys: "completed verified done finished queue" },
      { label: "Waiting for documents queue", hint: "queue", href: "/applicants?queue=waiting_documents", keys: "waiting documents missing info needed queue" },
      { label: "Human review queue", hint: "queue", href: "/applicants?queue=human_review", keys: "human review verification escalated needs check queue" },
      { label: "Decision queue", hint: "queue", href: "/applicants?queue=decision", keys: "decision outcomes admitted approved not approved queue" },
      { label: "Enquiries queue", hint: "queue", href: "/applicants?queue=enquiries", keys: "enquiries messages reply inbox queue" },
    );
    paletteLinks.push(
      { label: "Scheduled Mail", hint: "scheduled & recurring sends", href: "/scheduled", keys: "scheduled recurring queue calendar ics drafts" },
      { label: "Follow-ups", hint: "automated reminders", href: "/followups", keys: "followups reminders payment deadlines sequences" },
      { label: "Contacts", hint: "directory & groups", href: "/contacts", keys: "contacts recipients groups csv import duplicates consent" },
      { label: "Campaigns", hint: "bulk email", href: "/campaigns", keys: "bulk campaigns newsletters unsubscribe segment" },
      { label: "Knowledge Base", hint: "docs, FAQs & gaps", href: "/knowledge", keys: "knowledge base documents faq upload versions gaps" },
      { label: "Analytics", hint: "metrics & exports", href: "/analytics", keys: "analytics reports csv pdf response time performance" },
      { label: "Departments", hint: "teams & shared inbox", href: "/departments", keys: "departments teams supervisor shared inbox" },
      { label: "Routing Rules", hint: "categorisation & spam", href: "/routing", keys: "routing rules spam duplicate priority escalation" },
      { label: "Workflows", hint: "visual automation builder", href: "/workflows", keys: "workflow builder automation trigger conditions" },
      { label: "Optional Packs", hint: "opt-in comms module", href: "/education", keys: "optional pack extension communication module" },
      { label: "System Status", hint: "pause, queue & rate limits", href: "/ops-status", keys: "status pause automation rate limits queue dead letter" },
      { label: "Notifications", hint: "centre & widgets", href: "/notifications/centre", keys: "notifications alerts widgets dashboard preferences" },
      { label: "Help & Support", hint: "guides & tickets", href: "/help", keys: "help guide support tickets" },
    );
    if (opts.user.role === "admin") {
      paletteLinks.push(
        { label: "Compliance & ODPC", hint: "retention, DSAR & incidents", href: "/compliance", keys: "compliance odpc dpa retention dsar erasure breach" },
        { label: "Integrations & API", hint: "webhooks, keys & connectors", href: "/integrations", keys: "integrations webhooks api keys outlook drive whatsapp" },
        { label: "Getting Started", hint: "workspace onboarding checklist", href: "/onboarding", keys: "onboarding readiness setup checklist sample queue" },
        { label: "Staff Configuration", hint: "team", href: "/staff", keys: "staff team accounts performance courses ownership" },
        { label: "Configuration", hint: "workspace setup", href: "/config", keys: "courses requirements gmail templates intakes" },
        { label: "Security Console", hint: "security", href: "/admin/security", keys: "security audit logins sessions errors pipeline provenance tampering gmail gemini health" },
        { label: "Settings", hint: "workspace preferences", href: "/settings", keys: "settings automation targets retention" },
        ...(opts.aiUsageAvailable === false ? [] : [{ label: "AI usage", hint: "credits, provider budgets and task history", href: "/ai-usage", keys: "AI usage credits tokens provider budgets metering costs queue" }]),
        { label: "AI workflow drafts", hint: "versioned proposals and local preview", href: "/ai-workflows", keys: "AI workflows draft proposal rules preview versioning" }
      );
    }
    if (opts.user.role === "admin") {
      paletteLinks.push({ label: "Billing", hint: "subscription and payment recovery", href: "/billing", keys: "billing subscription payment card renewal trial invoice recovery" });
    }
    paletteLinks.push({ label: "Notices", hint: "alerts", href: "/#alerts", keys: "alerts notifications bell" });
    paletteLinks.push({ label: "Account", hint: "your profile", href: "/account", keys: "account your profile username password theme dark light appearance" });
    if (opts.user?.role === "admin") paletteLinks.push({ label: "Templates", hint: "Correspondence templates", href: "/templates", keys: "templates emails replies placeholders pack reset" });
    if (opts.user?.is_platform_admin === true) paletteLinks.push({ label: "Platform console", hint: "installation", href: "/platform", keys: "platform installation customers organizations suspend provision integrations billing" });
  }
  const paletteJs = PALETTE_JS.replace("__PALETTE_LINKS__", JSON.stringify(paletteLinks));

  let shell: string;
  if (opts.user) {
    const role = opts.user.role;
    // Role-separated navigation: admins administer, officers/IT work cases.
    // Round 3: Mail and Compose open in the SAME tab | the workspace never opens
    // a new browser window (owner requirement).
    const nav: Array<{ href: string; label: string; active: string; description: string }> = [
      { href: "/", label: "Overview", active: "dashboard", description: "A considered view of your operation" },
      { href: "/cases", label: "Cases", active: "cases", description: "Review matters in progress" },
      { href: "/applicants", label: "Queues", active: "applicants", description: "Work awaiting your attention" },
      { href: "/mail", label: "Mail", active: "mail", description: "Correspondence received" },
      { href: "/compose", label: "Compose", active: "compose", description: "Prepare a considered response" },
      { href: "/scheduled", label: "Scheduled", active: "scheduled", description: "Queued and recurring emails" },
      { href: "/followups", label: "Follow-ups", active: "followups", description: "Reminders and sequences" },
      { href: "/contacts", label: "Contacts", active: "contacts", description: "Directory, groups and consent" },
      { href: "/campaigns", label: "Campaigns", active: "campaigns", description: "Bulk communication and opt-outs" },
      { href: "/knowledge", label: "Knowledge Base", active: "knowledge", description: "Policies, FAQs and gap log" },
      { href: "/analytics", label: "Analytics", active: "analytics", description: "Reports, CSV and PDF exports" },
      { href: "/departments", label: "Departments", active: "departments", description: "Teams and inbox routing" },
      { href: "/routing", label: "Routing", active: "routing", description: "Rules, spam and duplicates" },
      { href: "/workflows", label: "Workflows", active: "workflows", description: "No-code automation builder" },
      { href: "/education", label: "Optional Packs", active: "education", description: "Opt-in communication pack" },
      { href: "/ops-status", label: "System Status", active: "status", description: "Pause, limits and job queue" },
      { href: "/notifications/centre", label: "Notifications", active: "notifications", description: "Alerts and dashboard widgets" },
      { href: "/help", label: "Help", active: "help", description: "Guides and support tickets" },
      ...(role === "admin"
        ? [
            { href: "/compliance", label: "Compliance", active: "compliance", description: "DPA, ODPC, DSAR and retention" },
            { href: "/integrations", label: "Integrations", active: "integrations", description: "Webhooks, API keys and connectors" },
            { href: "/billing", label: "Billing", active: "billing", description: "Subscription and payment recovery" },
            ...(opts.aiUsageAvailable === false ? [] : [{ href: "/ai-usage", label: "AI usage", active: "ai-usage", description: "Credits, provider budgets and task history" }]),
            { href: "/ai-workflows", label: "AI workflow drafts", active: "ai-workflows", description: "Versioned proposals with local preview" },
            { href: "/onboarding", label: "Getting Started", active: "onboarding", description: "Seven-step setup and readiness" },
          ]
        : []),
      ...(role === "admin"
        ? [
            { href: "/staff", label: "Staff Configuration", active: "staff", description: "People and access" },
            { href: "/config", label: "Configuration", active: "config", description: "Rules governing the workspace" },
            { href: "/templates", label: "Templates", active: "templates", description: "Reusable correspondence" },
            { href: "/admin/security", label: "Security Console", active: "security", description: "Audit and protection" },
            { href: "/settings", label: "Settings", active: "settings", description: "Workspace preferences" },
          ]
        : []),
      ...(opts.user.is_platform_admin === true
        ? [{ href: "/platform", label: "Platform", active: "platform", description: "Customers and installation health" }]
        : []),
      { href: "/account", label: "Account", active: "account", description: "Your profile and access" },
    ];
    // DEMO: a visible organization switcher next to the account chip, so an
    // admin can move between tenants without knowing any URL.
    const orgs = opts.organizations ?? [];
    const activeOrg = opts.activeOrganizationId ?? 1;
    const orgSwitcher = orgs.length > 1 && role === "admin"
      ? `<form method="post" action="/org/switch" class="org-switcher" id="org-switcher">
          <input type="hidden" name="_csrf" value="${esc(opts.csrf)}">
          <label for="org-switch-select" class="small muted" style="display:block;margin-bottom:4px">Organization</label>
          <div style="display:flex;gap:6px">
            <select id="org-switch-select" name="organization_id" aria-label="Choose organization" onchange="this.form.submit()" style="flex:1;min-width:0">
              ${orgs.map((o) => `<option value="${o.id}"${o.id === activeOrg ? " selected" : ""}>${esc(o.name)}</option>`).join("")}
            </select>
            <noscript><button class="btn small">Go</button></noscript>
          </div>
        </form>`
      : `<div class="small muted org-current">${esc(inst)}</div>`;
    // The workspace wrapper class is part of the shipped contract: page-level
    // density styles and the billing shell assertions key off it.
    shell = `
<div class="workspace preferences">
<header class="arsheader">
  <a class="brand" href="/">${crest(34, "auto", brand?.logo, inst)}<span class="brand-copy"><b>Project ARS</b><small>CASE OPERATIONS WORKSPACE</small></span><span class="sr-only">${esc(inst)} | case intake</span></a>
  <nav class="head-nav" id="nav" aria-label="Main navigation">
    <div id="pill" aria-hidden="true"></div>
    ${nav.map((n) => `<a href="${n.href}" title="${esc(n.description)}" class="${opts.active === n.active ? "on" : ""}"${opts.active === n.active ? ' aria-current="page"' : ""}><span class="nav-copy"><span class="nav-label">${n.label}</span><small class="nav-description">${n.description}</small></span></a>`).join("")}
  </nav>
  <div class="head-right">
    <div class="sw">
      ${icon("search", 14)}
      <input id="q" type="search" placeholder="Search cases&#8230;" autocomplete="off" aria-label="Search cases">
      <button type="button" class="kbd" id="cmd" title="Command palette">\u2318K</button>
    </div>
    ${themeBtn}
    ${orgSwitcher}
    <a class="iconbtn" href="/#alerts" aria-label="Notices${opts.unread ? `, ${opts.unread} unread` : ""}" title="Notices">${icon("bell", 16)}${opts.unread ? `<span class="pip"></span>` : ""}</a>
    <div class="userchip">
      ${avatar(opts.user.display_name, 30)}
      <div><b>${esc(opts.user.display_name)}</b><small>${esc(opts.user.role)}</small></div>
    </div>
    <form method="post" action="/logout" style="margin:0"><input type="hidden" name="_csrf" value="${esc(opts.csrf)}"><button class="iconbtn" type="submit" aria-label="Sign out" title="Sign out"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="m16 17 5-5-5-5"/><path d="M21 12H9"/></svg></button></form>
  </div>
</header>
<main id="main-content" class="wrap">
${opts.notice ? `<div class="flash" role="status" id="mail-notice" style="border-left:3px solid var(--orange);margin:0 0 14px">${opts.notice}</div>` : ""}
${opts.content}
  </main>
</div>
<div class="palette" id="palette">
  <div class="palette-box">
    <input id="palette-q" type="text" placeholder="Find a case, applicant, or page" autocomplete="off" spellcheck="false">
    <div id="palette-res"></div>
    <div class="palette-keys"><span><span class="kbd">↑↓</span> navigate</span><span><span class="kbd">↵</span> open</span><span><span class="kbd">esc</span> close</span><span style="margin-left:auto">${esc(inst)} | intake workspace</span></div>
  </div>
</div>`;
  } else {
    shell = `
<div class="publicbar">
  <div class="brand">${crest(30)}<span class="sr-only">${esc(inst)} — automated intake</span></div>
  <nav>
    ${themeBtn}
  </nav>
</div>
<main id="main-content" class="wrap public-content" style="max-width:960px">
${opts.content}
</main>`;
  }

  return `<!doctype html>
<html lang="en" data-theme="${theme}" data-mode="${currentMode}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="icon" type="image/svg+xml" href="/assets/favicon?v=6">
${opts.user ? `<meta name="csrf" content="${esc(opts.csrf ?? "")}">` : ""}
<title>${esc(opts.title)}</title>
<style>${DESIGN_CSS}</style>
${brandStyle}
</head>
<body>
<a class="skip-link" href="#main-content">Skip to main content</a>
${shell}
<script>${paletteJs}${TOAST_JS}${DESIGN_JS}</script>
</body>
</html>`;
}
