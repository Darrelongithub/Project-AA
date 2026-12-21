/**
 * The Register screen — a faithful implementation of the supplied
 * `register-redesign.html` reference, wired to the real database.
 *
 * Everything visible comes from the repository: the counts in the stage rail,
 * the owners, the assessment letter, the checklist fill and the readability
 * score. Filters and paging are server-side query parameters so the browser's
 * back button, refresh and deep links all behave the way an operator expects.
 */
import type { Repo } from "../db/repo";
import type { ApplicantRow, CaseType, StaffUser } from "../types";
import { LIFECYCLE_LABELS, LIFECYCLE_ORDER } from "../types";
import { organizationName } from "../branding";
import { REGISTER_CSS } from "./register-css";
import { crest, esc, modeForTheme, type Mode } from "./views";

export interface RegisterCtx {
  repo: Repo;
  user: StaffUser;
  institution: string;
  csrf: string;
  theme?: "light" | "dark";
  mode?: Mode;
  /** Does this installation actually deliver mail, or only record drafts? */
  mailDelivers?: boolean;
  gmailConfigured?: boolean;
}

export interface RegisterQuery {
  stage?: string;
  q?: string;
  assess?: string;
  owner?: string;
  page?: number;
  caseType?: string;
}

const PAGE_SIZE = 10;

/** The six lifecycle stages, in the order the rail shows them. */
const STAGES = LIFECYCLE_ORDER;

/**
 * Short stage names, exactly as the reference renders them on the rail and in
 * the Stage column. The full vocabulary stays in LIFECYCLE_LABELS and is still
 * used wherever a sentence is needed.
 */
const STAGE_SHORT: Record<string, string> = {
  application_received: "Received",
  documents_received: "Docs received",
  documents_checked: "Docs checked",
  awaiting_review: "Awaiting review",
  verification: "Verification",
  completed: "Completed",
};

/** Assessment letter for a case. The engine's own triage is the source of truth. */
function assessmentLetter(a: ApplicantRow): "G" | "O" | "R" | null {
  if (a.triage === "Green") return "G";
  if (a.triage === "Orange") return "O";
  if (a.triage === "Red") return "R";
  return null;
}

/** Stage index 1..6 — used for the progress track and the stage filter. */
function stageIndex(a: ApplicantRow): number {
  const i = STAGES.indexOf(a.lifecycle);
  return i < 0 ? 1 : i + 1;
}

/**
 * Is this case overdue?
 *
 * Two signals, both already in the product: an expired service-level target,
 * and an escalation flag. Nothing is invented here.
 */
function isLate(a: ApplicantRow, now: number): boolean {
  if (a.escalated) return true;
  if (a.sla_due_at) {
    const due = new Date(a.sla_due_at).getTime();
    return Number.isFinite(due) && due < now && !a.sla_handled_at;
  }
  return false;
}

/** Initials for the avatar tile: first and last word, the reference's rule. */
function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return "?";
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
  return (words[0][0] + words[words.length - 1][0]).toUpperCase();
}

/** Stable pastel per person, exactly the reference's 5-way hash. */
function toneClass(name: string): string {
  const sum = [...name].reduce((h, c) => h + c.charCodeAt(0), 0);
  return `t${sum % 5}`;
}

/** "4h" / "9d" — compact age, from the same thresholds the reference uses. */
function age(opened: string, now: number): string {
  const hours = (now - new Date(opened).getTime()) / 36e5;
  if (!Number.isFinite(hours)) return "—";
  if (hours < 24) return `${Math.max(1, Math.round(hours))}h`;
  return `${Math.round(hours / 24)}d`;
}

/** "11 Dec 07:28" — day, short month, 24-hour clock. */
function stamp(opened: string): string {
  const d = new Date(opened);
  if (Number.isNaN(d.getTime())) return "—";
  const day = String(d.getUTCDate()).padStart(2, "0");
  const month = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][d.getUTCMonth()];
  const time = `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
  return `${day} ${month} ${time}`;
}

/** Icons copied from the reference so the sidebar reads identically. */
const ICONS = {
  desk: `<svg viewBox="0 0 24 24"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/></svg>`,
  register: `<svg viewBox="0 0 24 24"><path d="M12 3 3 8l9 5 9-5-9-5z"/><path d="m3 13 9 5 9-5"/></svg>`,
  mail: `<svg viewBox="0 0 24 24"><path d="M3 13l3-8h12l3 8v6H3z"/><path d="M3 13h5l1 2h6l1-2h5"/></svg>`,
  outbox: `<svg viewBox="0 0 24 24"><path d="M4 20h4L19 9l-4-4L4 16z"/></svg>`,
  caseTypes: `<svg viewBox="0 0 24 24"><path d="M4 6h16M4 12h10M4 18h7"/></svg>`,
  checklists: `<svg viewBox="0 0 24 24"><rect x="4" y="4" width="16" height="16" rx="2"/><path d="m8 12 3 3 5-6"/></svg>`,
  rules: `<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="3"/><path d="M12 3v3M12 18v3M3 12h3M18 12h3"/></svg>`,
  templates: `<svg viewBox="0 0 24 24"><path d="M6 3h9l4 4v14H6z"/><path d="M14 3v5h5"/></svg>`,
  people: `<svg viewBox="0 0 24 24"><circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c.8-3.5 3.4-5.5 6.5-5.5s5.7 2 6.5 5.5"/><path d="M16 4.5a3.5 3.5 0 0 1 0 7M18.5 14.8c1.6.8 2.6 2.6 3 5.2"/></svg>`,
  audit: `<svg viewBox="0 0 24 24"><path d="M12 3 4 6v6c0 5 3.5 8 8 9 4.5-1 8-4 8-9V6z"/></svg>`,
  settings: `<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="3"/><path d="M19 12a7 7 0 0 0-.1-1.2l2-1.5-2-3.4-2.3.9a7 7 0 0 0-2-1.2L14 3h-4l-.6 2.6a7 7 0 0 0-2 1.2l-2.3-.9-2 3.4 2 1.5a7 7 0 0 0 0 2.4l-2 1.5 2 3.4 2.3-.9a7 7 0 0 0 2 1.2L10 21h4l.6-2.6a7 7 0 0 0 2-1.2l2.3.9 2-3.4-2-1.5c.1-.4.1-.8.1-1.2z"/></svg>`,
  search: `<svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="6.5"/><path d="m20 20-4-4"/></svg>`,
  bell: `<svg viewBox="0 0 24 24"><path d="M6 16V11a6 6 0 1 1 12 0v5l2 2H4z"/><path d="M10 20a2 2 0 0 0 4 0"/></svg>`,
  warn: `<svg viewBox="0 0 24 24"><path d="M12 4 2.5 20h19z"/><path d="M12 10v4M12 17v.5"/></svg>`,
  download: `<svg viewBox="0 0 24 24"><path d="M12 4v11M7 10l5 5 5-5M5 20h14"/></svg>`,
  plus: `<svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>`,
  chevron: `<svg viewBox="0 0 24 24"><path d="m9 6 6 6-6 6"/></svg>`,
  signout: `<svg viewBox="0 0 24 24"><path d="M15 4h4v16h-4M10 8l-4 4 4 4M6 12h10"/></svg>`,
};

function sidebar(c: RegisterCtx, active: "desk" | "register", counts: {
  overdue: number; total: number; mail: number; outbox: number;
}): string {
  const name = c.user.display_name;
  const role = c.user.role === "admin" ? "Administrator" : "Case officer";
  const isAdmin = c.user.role === "admin";
  const currentMode = modeForTheme(c.theme ?? "light", c.mode);
  const modeDots = `<span class="mode-dots" role="group" aria-label="Appearance">${([
    { mode: "obsidian" as Mode, label: "Obsidian", bg: "linear-gradient(135deg,#43435c,#0f0f17)" },
    { mode: "ember" as Mode, label: "Ember", bg: "linear-gradient(135deg,#ff8a4c,#3a1c0d)" },
    { mode: "paper" as Mode, label: "Paper", bg: "linear-gradient(135deg,#ffffff,#dfe3ea)" },
  ]).map((d) => `<form method="post" action="/theme"><input type="hidden" name="_csrf" value="${esc(c.csrf)}"><input type="hidden" name="theme" value="${d.mode}"><button class="mode-dot${d.mode === currentMode ? " on" : ""}" type="submit" data-set-mode="${d.mode}" aria-pressed="${d.mode === currentMode}" aria-label="${d.label} appearance" title="${d.label} appearance" style="background:${d.bg}"></button></form>`).join("")}</span>`;
  return `
<aside class="side">
  <div class="brand">${crest(34)}<div><b>Project ARS</b><span>Case operations</span></div></div>
  <nav class="nav">
    <h6>Work</h6>
    <a href="/">${ICONS.desk}The desk${counts.overdue ? `<span class="n alert">${counts.overdue}</span>` : ""}</a>
    <a href="/cases" class="${active === "register" ? "on" : ""}"${active === "register" ? ' aria-current="page"' : ""}>${ICONS.register}Register<span class="n">${counts.total}</span></a>
    <a href="/mail">${ICONS.mail}Correspondence<span class="n">${counts.mail}</span></a>
    <a href="/compose">${ICONS.outbox}Outbox<span class="n">${counts.outbox}</span></a>
  </nav>
  ${isAdmin ? `<nav class="nav">
    <h6>Configuration</h6>
    <a href="/config?tab=case-types">${ICONS.caseTypes}Case types</a>
    <a href="/config?tab=requirements">${ICONS.checklists}Checklists</a>
    <a href="/config?tab=rules">${ICONS.rules}Rules</a>
    <a href="/config?tab=replies">${ICONS.templates}Templates</a>
  </nav>` : ""}
  ${isAdmin ? `<nav class="nav">
    <h6>Institution</h6>
    <a href="/staff">${ICONS.people}People &amp; access</a>
    <a href="/admin/security">${ICONS.audit}Audit trail</a>
    <a href="/settings">${ICONS.settings}Settings</a>
  </nav>` : ""}
  <div class="user">
    <div class="av">${esc(initials(name))}</div>
    <div><b>${esc(name)}</b><span>${esc(role)}</span></div>
    ${modeDots}
    <form method="post" action="/logout" style="margin:0">
      <input type="hidden" name="_csrf" value="${esc(c.csrf)}">
      <button class="iconbtn" aria-label="Sign out" title="Sign out">${ICONS.signout}</button>
    </form>
  </div>
</aside>`;
}

/** The stage rail + all-cases + overdue chips. Each is a real filter link. */
function pipeline(total: number, active: string, lateHref: string, lateOn: boolean): string {
  const chip = (key: string, small: string, label: string, cls = "") => {
    const on = active === key;
    return `<a class="chip ${cls}" href="${key === "late" ? lateHref : `/cases${key === "all" ? "" : `?stage=${key}`}`}"${on ? ' aria-pressed="true"' : ' aria-pressed="false"'}><small>${small}</small><span>${label}</span></a>`;
  };
  return `
<div class="pipe" role="group" aria-label="Filter by stage">
  ${chip("all", String(total), "All cases")}
  <div class="rail">
    ${STAGES.map((st, i) => {
      const n = i + 1;
      const on = active === st;
      return `<a class="step" href="/cases?stage=${st}"${on ? ' aria-pressed="true"' : ' aria-pressed="false"'}><b>${n}</b><span>${esc(STAGE_SHORT[st] ?? LIFECYCLE_LABELS[st])}</span></a>`;
    }).join("")}
  </div>
  ${chip("late", lateOn ? "shown" : "flag", "Overdue", "od")}
</div>`;
}

export function registerPage(c: RegisterCtx, query: RegisterQuery): string {
  const { repo } = c;
  const realm = c.user.demo;
  const scope = repo.caseScopeFor(c.user);
  const all = repo.allApplicants(realm, scope);
  const now = Date.now();

  const stageCounts = repo.stageCounts(realm, scope);
  const queued = repo.queuedDraftStats(realm, scope);
  const unread = repo.unreadCount(c.user.id, realm, scope);
  const caseTypes = repo.listCaseTypes(c.user.organization_id ?? 1);
  const messagesReceived = repo.inboundMessageCount(realm, scope);

  // ── Filter state, all from the query string ──────────────────────────────
  const validStages = new Set<string>(STAGES);
  const stage = query.stage && validStages.has(query.stage) ? query.stage : "all";
  const q = (query.q ?? "").trim();
  const assess = ["G", "O", "R"].includes(query.assess ?? "") ? query.assess! : "";
  const owner = ["unassigned", "me"].includes(query.owner ?? "") ? query.owner! : "anyone";
  const caseTypeCode = caseTypes.some((t: CaseType) => t.code === query.caseType) ? query.caseType! : "";
  const lateOnly = query.owner === "late";

  // ── Apply the filters ───────────────────────────────────────────────────
  let rows = all.slice();
  if (stage !== "all") rows = rows.filter((a) => a.lifecycle === stage);
  if (lateOnly) rows = rows.filter((a) => isLate(a, now));
  if (assess) rows = rows.filter((a) => assessmentLetter(a) === assess);
  if (owner === "unassigned") rows = rows.filter((a) => a.assigned_to == null);
  if (owner === "me") rows = rows.filter((a) => a.assigned_to === c.user.id);
  if (caseTypeCode) rows = rows.filter((a) => a.case_type_code === caseTypeCode);
  if (q) {
    const needle = q.toLowerCase();
    rows = rows.filter((a) =>
      `${a.full_name ?? ""} ${a.ref_number} ${a.email_address}`.toLowerCase().includes(needle)
    );
  }

  // Ordered by what needs attention first: overdue, then Red, Orange, Green,
  // then longest-waiting. This is the reference's "Sorted by needs attention".
  const rank = (a: ApplicantRow): number => (assessmentLetter(a) === "R" ? 0 : assessmentLetter(a) === "O" ? 1 : 2);
  rows.sort((x, y) => {
    const late = Number(isLate(y, now)) - Number(isLate(x, now));
    if (late !== 0) return late;
    const r = rank(x) - rank(y);
    if (r !== 0) return r;
    return String(x.created_at).localeCompare(String(y.created_at));
  });

  const total = rows.length;
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const page = Math.min(Math.max(1, query.page ?? 1), pages);
  const pageRows = rows.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
  const from = total === 0 ? 0 : (page - 1) * PAGE_SIZE + 1;
  const to = Math.min(page * PAGE_SIZE, total);

  // ── Per-row facts: readability + checklist fill (one query each, batched) ─
  const ids = pageRows.map((a) => a.id);
  const docCounts = repo.docCounts(ids);
  const readScores = new Map<number, number>();
  for (const id of ids) {
    const docs = repo.listDocuments(id, { activeOnly: true });
    // `insertDocument` defaults a missing score to 0, so 0 means "no reading
    // was recorded" — not a measured zero. Only positive scores count.
    const scored = docs.filter((d) => typeof d.confidence_score === "number" && d.confidence_score > 0);
    // A case shows an evidence figure only when extraction actually recorded
    // one. "not scored" is a real state, not a zero.
    if (scored.length) {
      readScores.set(id, Math.round(scored.reduce((s, d) => s + (d.confidence_score ?? 0), 0) / scored.length));
    }
  }

  const staff = repo.listStaff(c.user.organization_id ?? 1);
  const staffById = new Map(staff.map((m) => [m.id, m.display_name]));
  const assignTargets = staff.filter((m) => m.active !== 0);

  /** Requirement slots for the case's own frozen configuration. */
  const checklistTotal = (a: ApplicantRow): number => {
    if (!a.case_type_id) return 5;
    const slots = repo.documentRequirementsForCase(a.case_type_id, repo.axisSelections(a));
    return Math.max(1, slots.length);
  };

  const lateCount = all.filter((a) => isLate(a, now)).length;
  const lateHref = "/cases?owner=late";

  const queryBase = new URLSearchParams();
  if (q) queryBase.set("q", q);
  if (assess) queryBase.set("assess", assess);
  if (owner !== "anyone" && owner !== "late") queryBase.set("owner", owner);
  if (caseTypeCode) queryBase.set("caseType", caseTypeCode);
  if (stage !== "all") queryBase.set("stage", stage);
  const pageHref = (n: number): string => {
    const p = new URLSearchParams(queryBase);
    if (n > 1) p.set("page", String(n));
    const s = p.toString();
    return `/cases${s ? `?${s}` : ""}`;
  };

  const org = organizationName(repo, c.user.organization_id ?? 1);

  /** Where an inline assignment returns to: this exact filtered view. */
  const returnQs = (() => {
    const p = new URLSearchParams(queryBase);
    if (page > 1) p.set("page", String(page));
    const s = p.toString();
    return s ? `?${s}` : "";
  })();

  const tableRows = pageRows.map((a) => {
    const letter = assessmentLetter(a);
    const idx = stageIndex(a);
    const late = isLate(a, now);
    const done = a.lifecycle === "completed";
    const score = readScores.get(a.id);
    const filled = docCounts.get(a.id) ?? 0;
    const needed = checklistTotal(a);
    const capped = Math.min(filled, needed);
    // Five pips is the reference's fixed scale; the count keeps the true total.
    const filledPips = Math.min(5, capped);
    const ownerName = a.assigned_to ? staffById.get(a.assigned_to) : null;
    const days = (now - new Date(a.created_at).getTime()) / 864e5;

    return `<tr class="${late ? "late " : ""}${done ? "done" : ""}" data-href="/case/${a.id}">
      <td class="c-case">
        <div class="who">
          <div class="mono ${toneClass(a.full_name ?? a.ref_number)}">${esc(initials(a.full_name ?? a.ref_number))}</div>
          <div>
            <div class="name"><a class="case-link" href="/case/${a.id}">${esc(a.full_name ?? "Not recorded")}</a></div>
            <div class="sub">${esc(a.ref_number)}<i>·</i><em>${esc(a.email_address)}</em></div>
          </div>
        </div>
      </td>
      <td class="c-as">${letter ? `<div class="as ${letter}" title="Assessment ${letter === "G" ? "Green" : letter === "O" ? "Orange" : "Red"}">${letter}</div>` : `<span class="sub">—</span>`}</td>
      <td class="c-stage">
        <div class="track">${STAGES.map((_, i) => `<i class="${i < idx ? "f" : ""}"></i>`).join("")}</div>
        <div class="stage">${esc(STAGE_SHORT[a.lifecycle] ?? LIFECYCLE_LABELS[a.lifecycle] ?? a.lifecycle)}${late ? '<span class="flag">Overdue</span>' : ""}</div>
      </td>
      <td class="col-ev">${
        typeof score === "number"
          ? `<div class="ev"><span class="num">${score}</span><b><i style="width:${Math.max(0, Math.min(100, score))}%"></i></b></div>`
          : `<span class="sub">not scored</span>`
      }</td>
      <td class="c-chk">
        <div class="dots ${capped >= 5 && needed >= 5 ? "all" : ""}">${[1, 2, 3, 4, 5].map((i) => `<i class="${i <= filledPips ? "f" : ""}"></i>`).join("")}<em>${capped}/${needed}</em></div>
      </td>
      <td class="c-age">
        <div class="age ${days > 14 && !done ? "old" : ""}">${age(a.created_at, now)} ago</div>
        <div class="sub">${stamp(a.created_at)}</div>
      </td>
      <td class="c-own">${
        ownerName
          ? `<div class="av" title="Owner ${esc(ownerName)}">${esc(initials(ownerName))}</div>`
          : `<div class="assignwrap"><form method="post" action="/case/${a.id}/assign" class="assign-form">
               <input type="hidden" name="_csrf" value="${esc(c.csrf)}">
               <input type="hidden" name="from" value="register">
               <input type="hidden" name="return_qs" value="${esc(returnQs)}">
               <select name="staff_id" aria-label="Assign ${esc(a.full_name ?? a.ref_number)}" onchange="this.form.submit()">
                 <option value="">Assign</option>
                 ${assignTargets.map((m) => `<option value="${m.id}">${esc(m.display_name)}</option>`).join("")}
               </select>
             </form></div>`
      }</td>
      <td class="go">${ICONS.chevron.replace("<svg", '<svg style="width:16px;height:16px"')}</td>
    </tr>`;
  }).join("");

  const pager = pages > 1
    ? `<div class="pg">
         ${page > 1 ? `<a href="${pageHref(page - 1)}" aria-label="Previous">‹</a>` : `<span class="dim">‹</span>`}
         ${Array.from({ length: pages }, (_, i) => i + 1)
           .filter((n) => n === 1 || n === pages || Math.abs(n - page) <= 1)
           .map((n, i, arr) => `${i > 0 && n - arr[i - 1] > 1 ? `<span class="dim">…</span>` : ""}${n === page ? `<a class="on" href="${pageHref(n)}">${n}</a>` : `<a href="${pageHref(n)}">${n}</a>`}`)
           .join("")}
         ${page < pages ? `<a href="${pageHref(page + 1)}" aria-label="Next">›</a>` : `<span class="dim">›</span>`}
       </div>`
    : "";

  const activeFilters = [stage !== "all", Boolean(q), Boolean(assess), owner !== "anyone", Boolean(caseTypeCode)].filter(Boolean).length;

  const banner = c.mailDelivers
    ? ""
    : `<div class="banner" role="status">
        ${ICONS.warn}
        <span><b>Mail isn't connected.</b> Replies are saved as drafts in the Outbox — nothing is being sent.</span>
        ${c.user.role === "admin"
          ? `<a href="/settings/gmail/connect">Connect Gmail</a>`
          : `<span class="small">Ask your workspace administrator to connect Gmail.</span>`}
      </div>`;

  const body = `
<div class="regapp">
  <div class="app">
    ${sidebar(c, "register", {
      overdue: lateCount,
      total: stageCounts.total,
      mail: messagesReceived,
      outbox: queued.total,
    })}

    <main class="main">
      <header class="top">
        <div class="crumb">${esc(org)} / <b>Register</b></div>
        <button class="search" id="searchbtn" type="button">${ICONS.search}Search cases, people, references<kbd>⌘K</kbd></button>
        <button class="iconbtn" id="notifbtn" aria-label="Notifications" style="margin-left:0">${ICONS.bell}${unread ? '<span class="pip" style="position:absolute;width:6px;height:6px;border-radius:50%;background:#D0453A;margin:-10px 0 0 10px"></span>' : ""}</button>
      </header>

      ${banner}

      <div class="wrap">
        <div class="head">
          <div>
            <div class="eyebrow"><i></i>Every case, one line</div>
            <h1>Register</h1>
            <p>${stageCounts.total} case${stageCounts.total === 1 ? "" : "s"} · every case on one line, ordered by what needs you first.</p>
          </div>
          <div class="actions">
            ${c.user.role === "admin" ? `<a class="btn" href="/export/applicants.csv">${ICONS.download}Export CSV</a>
            <a class="btn pri" href="/intake/test">${ICONS.plus}New case</a>` : ""}
          </div>
        </div>

        ${pipeline(stageCounts.total, lateOnly ? "late" : stage, lateHref, lateOnly)}

        <section class="card">
          <form class="bar" method="get" action="/cases" id="filterbar">
            ${stage !== "all" ? `<input type="hidden" name="stage" value="${esc(stage)}">` : ""}
            ${lateOnly ? `<input type="hidden" name="owner" value="late">` : ""}
            <label class="field grow">${ICONS.search}
              <input id="q" name="q" value="${esc(q)}" placeholder="Filter by name, reference or email" autocomplete="off">
            </label>
            <select class="field" name="caseType" aria-label="Case type" onchange="this.form.submit()">
              <option value="">All case types</option>
              ${caseTypes.map((t: CaseType) => `<option value="${esc(t.code)}"${caseTypeCode === t.code ? " selected" : ""}>${esc(t.name)}</option>`).join("")}
            </select>
            <select class="field" name="assess" aria-label="Assessment" onchange="this.form.submit()">
              <option value="">Any assessment</option>
              <option value="R"${assess === "R" ? " selected" : ""}>R</option>
              <option value="O"${assess === "O" ? " selected" : ""}>O</option>
              <option value="G"${assess === "G" ? " selected" : ""}>G</option>
            </select>
            <select class="field" name="owner" aria-label="Owner" onchange="this.form.submit()">
              <option value="anyone"${owner === "anyone" ? " selected" : ""}>Anyone</option>
              <option value="unassigned"${owner === "unassigned" ? " selected" : ""}>Unassigned</option>
              <option value="me"${owner === "me" ? " selected" : ""}>Me</option>
            </select>
            <span class="meta">Sorted by <b style="color:var(--ink);font-weight:500">needs attention</b></span>
            ${activeFilters ? `<a class="btn" href="/cases" style="height:30px;padding:0 10px;font-size:12px">Clear</a>` : ""}
          </form>

          <table>
            <colgroup>
              <col style="width:31%"><col style="width:76px"><col style="width:22%"><col class="col-ev" style="width:104px">
              <col style="width:128px"><col style="width:120px"><col style="width:84px"><col style="width:40px">
            </colgroup>
            <thead><tr>
              <th>Case</th><th title="Assessment">Assess.</th><th class="sorted">Stage ↓</th>
              <th class="col-ev">Evidence</th><th>Checklist</th><th>Opened</th><th>Owner</th><th></th>
            </tr></thead>
            <tbody>
              ${total === 0
                ? `<tr><td colspan="8" class="empty">No cases match. <a href="/cases">Clear filters</a></td></tr>`
                : tableRows}
            </tbody>
          </table>

          <div class="foot">
            <span>${total === 0 ? "No cases" : `Showing ${from}–${to} of ${total}`}${lateCount && !lateOnly ? ` · ${lateCount} overdue` : ""}</span>
            ${pager}
          </div>
        </section>
      </div>
    </main>
  </div>
</div>`;

  return shell({
    title: `Register — ${org}`,
    csrf: c.csrf,
    body,
    pageScript: REGISTER_JS,
    theme: c.theme,
    mode: c.mode,
  });
}

/** Minimal page wrapper: the register owns the viewport, so no console chrome. */
function shell(opts: { title: string; csrf: string; body: string; pageScript: string; theme?: "light" | "dark"; mode?: Mode }): string {
  const mode = modeForTheme(opts.theme === "light" ? "light" : "dark", opts.mode);
  const regBg = mode === "paper" ? "#F5F3EE" : mode === "ember" ? "#0E0906" : "#0B0B10";
  return `<!doctype html>
<html lang="en" class="reg-shell" data-theme="${mode === "paper" ? "light" : "dark"}" data-mode="${mode}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="icon" type="image/svg+xml" href="/assets/favicon?v=6">
<title>${esc(opts.title)}</title>
<style>${REGISTER_CSS}</style>
</head>
<body class="reg-shell" style="--reg-bg:${regBg}">
${opts.body}
<script>${opts.pageScript}</script>
</body>
</html>`;
}

/**
 * Row navigation, filter debounce and the Cmd-K hook. Deliberately small: the
 * table already works without JavaScript (each row's link is a real URL), this
 * only makes the whole row clickable the way the reference does.
 */
const REGISTER_JS = `
(function(){
  var rows = document.querySelectorAll('tbody tr[data-href]');
  rows.forEach(function(tr){
    var go = function(e){
      if (e.target.closest('a,button,select,input,option,form')) return;
      window.location.href = tr.getAttribute('data-href');
    };
    tr.addEventListener('click', go);
  });
  var q = document.getElementById('q');
  if (q) {
    var t;
    q.addEventListener('input', function(){
      clearTimeout(t);
      t = setTimeout(function(){ document.getElementById('filterbar').submit(); }, 380);
    });
  }
  var sb = document.getElementById('searchbtn');
  if (sb) sb.addEventListener('click', function(){
    // The console-wide palette lives on other pages; here focus the filter.
    if (q) { q.focus(); q.select(); }
  });
  var nb = document.getElementById('notifbtn');
  if (nb) nb.addEventListener('click', function(){ window.location.href = '/notifications'; });
  // Appearance dots: swap data-mode/data-theme in place and persist via /theme.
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
