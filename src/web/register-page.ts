/**
 * The Register screen — a faithful implementation of the supplied
 * `register-redesign.html` reference, wired to the real database, on the
 * shared console shell: `head()` wraps it in the floating top bar, mode dots,
 * search/palette and footer every other page uses. Everything visible comes
 * from the repository — the counts in the stage rail, the owners, the
 * assessment letter, the checklist fill and the readability score. Filters
 * and paging stay server-side query parameters so the browser's back button,
 * refresh and deep links all behave the way an operator expects. The page's
 * own components render inside a `.regapp` scope with an inline <style>, the
 * same pattern `/platform` uses.
 */
import type { ApplicantRow, CaseType } from "../types";
import { LIFECYCLE_LABELS, LIFECYCLE_ORDER } from "../types";
import { organizationName } from "../branding";
import { REGISTER_CSS } from "./register-css";
import { esc } from "./views";
import { head, type Ctx } from "./pages";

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

/** Icons from the reference: page chrome lives in the shared shell now. */
const ICONS = {
  warn: `<svg viewBox="0 0 24 24"><path d="M12 4 2.5 20h19z"/><path d="M12 10v4M12 17v.5"/></svg>`,
  search: `<svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="6.5"/><path d="m20 20-4-4"/></svg>`,
  download: `<svg viewBox="0 0 24 24"><path d="M12 4v11M7 10l5 5 5-5M5 20h14"/></svg>`,
  plus: `<svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>`,
  chevron: `<svg viewBox="0 0 24 24"><path d="m9 6 6 6-6 6"/></svg>`,
};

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

export function registerPage(c: Ctx, query: RegisterQuery): string {
  const { repo } = c;
  const realm = c.user.demo;
  const scope = repo.caseScopeFor(c.user);
  const all = repo.allApplicants(realm, scope);
  const now = Date.now();

  const stageCounts = repo.stageCounts(realm, scope);
  const queued = repo.queuedDraftStats(realm, scope);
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
  ${banner}

      <div class="wrap">
        <div class="head">
          <div>
            <div class="eyebrow"><i></i>Every case, one line</div>
            <h1>Register</h1>
            <p>${stageCounts.total} case${stageCounts.total === 1 ? "" : "s"} · every case on one line, ordered by what needs you first · ${messagesReceived} messages received · ${queued.total} drafts in the outbox.</p>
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
              <input id="reg-q" name="q" value="${esc(q)}" placeholder="Filter by name, reference or email" autocomplete="off">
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
</div>`;

  // Shared shell (top bar, palette, mode dots) + this page's own stylesheet
  // and behaviour. The filter input is `reg-q` so it never collides with the
  // shell's global `#q` search.
  const script = `
  <style>${REGISTER_CSS}</style>
  <script>${REGISTER_JS}</script>`;
  return head(c, `Register — ${org}`, "cases", body + script);
}

/**
 * Row navigation and filter debounce. Deliberately small: the table already
 * works without JavaScript (each row's link is a real URL), this only makes
 * the whole row clickable the way the reference does. Search, notifications
 * and the appearance dots belong to the shared shell now.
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
  var q = document.getElementById('reg-q');
  if (q) {
    var t;
    q.addEventListener('input', function(){
      clearTimeout(t);
      t = setTimeout(function(){ document.getElementById('filterbar').submit(); }, 380);
    });
  }
})();
`;
