/**
 * Server-rendered pages for the full ARS module suite:
 * Scheduled Email Sending, Automated Follow-Ups & Reminders, Departments,
 * Intelligent Routing & Flagged Mail, Contacts & Groups, Bulk Campaigns,
 * Institutional Knowledge Base (with Versioning & Gap Detection),
 * Visual Workflow Builder, Date-Range Analytics, Compliance & ODPC Hub,
 * Optional Education Communication Pack, Integrations & API, System Status,
 * Notification Centre, Help Centre, Sender History, and Public Unsubscribe.
 */
import type { Ctx } from "./pages";
import { head } from "./pages";
import { esc, fmtDate } from "./views";
import { COMMON_TIMEZONES, formatInTimeZone } from "../scheduling";
import { INTEGRATION_REGISTRY, WEBHOOK_EVENTS } from "../integrations/registry";
import { WORKFLOW_TEMPLATES, WORKFLOW_TRIGGERS, parseWorkflowSteps, type WorkflowRunResult } from "../workflows/engine";
import { DEFAULT_DASHBOARD_WIDGETS, type AnalyticsReport, type BulkCampaignRow, type ContactGroupRow, type ContactRow, type DepartmentRow, type EmailAnalysisRow, type ExtraMailboxRow, type FollowupRuleRow, type KnowledgeDocRow, type KnowledgeFaqRow, type OutboundWebhookRow, type PaymentStatusRow, type ScheduledEmailRow, type WorkflowRow } from "../db/ars-repo";
import type { KnowledgeRetrievalResult } from "../knowledge";

const csrf = (c: Ctx) => `<input type="hidden" name="_csrf" value="${esc(c.csrf)}">`;

const badge = (text: string, tone = "b-gray") => `<span class="badge ${tone}">${esc(text)}</span>`;

const statusTone = (status: string): string => {
  if (["sent", "completed", "resolved", "connected", "active", "opted_in", "paid"].includes(status)) return "b-green";
  if (["failed", "dead_letter", "overdue", "critical", "high", "unsubscribed", "revoked", "error"].includes(status)) return "b-red";
  if (["pending", "pending_approval", "scheduled", "sending", "drafted", "awaiting_approval", "partial", "medium", "investigating", "open", "in_progress"].includes(status)) return "b-orange";
  return "b-gray";
};

function flashBar(msg?: string, err?: string): string {
  return [
    err ? `<div class="flash" role="alert" style="border-left:3px solid var(--red,#b42318);margin-bottom:14px">${esc(err)}</div>` : "",
    msg ? `<div class="flash" role="status" style="border-left:3px solid var(--green,#027a48);margin-bottom:14px">${esc(msg)}</div>` : "",
  ].join("");
}

function tzOptions(selected: string): string {
  const list = COMMON_TIMEZONES.includes(selected) ? COMMON_TIMEZONES : [selected, ...COMMON_TIMEZONES];
  return list.map((tz) => `<option value="${esc(tz)}"${tz === selected ? " selected" : ""}>${esc(tz)}</option>`).join("");
}

// ── 1. Scheduled Email Sending (/scheduled) ─────────────────────────────────

export function scheduledEmailsPage(
  c: Ctx,
  opts: {
    items: ScheduledEmailRow[];
    logs: Array<{ id: number; scheduled_email_id: number; subject: string; status: string; recipients: string; provider_message_id: string | null; error: string; at: string }>;
    timezone: string;
    statusFilter: string;
    editItem?: ScheduledEmailRow | null;
    templates: Array<{ key: string; name: string; subject: string; body: string }>;
    flash?: string;
    error?: string;
  },
): string {
  const editing = opts.editItem;
  let editDate = "";
  let editTime = "09:00";
  if (editing?.scheduled_for) {
    const d = new Date(editing.scheduled_for);
    if (!Number.isNaN(d.getTime())) {
      editDate = d.toISOString().slice(0, 10);
      editTime = d.toISOString().slice(11, 16);
    }
  } else {
    editDate = new Date(Date.now() + 24 * 3600_000).toISOString().slice(0, 10);
  }

  const tabs = ["all", "pending", "draft", "sent", "failed", "cancelled"]
    .map((st) => `<a class="btn small ${opts.statusFilter === st ? "" : "ghost"}" href="/scheduled?status=${st}">${esc(st === "all" ? "All" : st)}</a>`)
    .join(" ");

  const rows = opts.items.map((item) => `<tr>
    <td><b>${esc(item.subject)}</b><br><span class="small muted">${esc(item.to_addresses)}</span>${item.recurrence !== "none" ? `<br>${badge(`repeats ${item.recurrence} (×${item.recurrence_interval})`, "b-blue")}` : ""}</td>
    <td class="small">${esc(formatInTimeZone(item.next_run_at || item.scheduled_for, item.timezone))}${item.sent_at ? `<br><span class="muted">Last sent: ${esc(fmtDate(item.sent_at))}</span>` : ""}</td>
    <td>${badge(item.status, statusTone(item.status))}${item.last_error ? `<br><span class="small" style="color:var(--red,#b42318)">${esc(item.last_error.slice(0, 100))}</span>` : ""}</td>
    <td class="small nowrap">
      ${["draft", "pending", "failed"].includes(item.status) ? `<a class="btn small ghost" href="/scheduled?edit=${item.id}">Edit</a> ` : ""}
      ${item.status === "failed" ? `<form method="post" action="/scheduled/${item.id}/retry" class="inline">${csrf(c)}<button class="btn small ghost" type="submit">Retry</button></form> ` : ""}
      ${["draft", "pending", "failed"].includes(item.status) ? `<form method="post" action="/scheduled/${item.id}/cancel" class="inline">${csrf(c)}<button class="btn small ghost danger" type="submit">Cancel</button></form>` : ""}
    </td>
  </tr>`).join("");

  const logRows = opts.logs.slice(0, 25).map((l) => `<tr>
    <td class="small">${esc(fmtDate(l.at))}</td>
    <td class="small"><b>${esc(l.subject)}</b><br><span class="muted">${esc(l.recipients)}</span></td>
    <td>${badge(l.status, statusTone(l.status))}</td>
    <td class="small muted">${esc(l.error || l.provider_message_id || "—")}</td>
  </tr>`).join("");

  return head(c, "Scheduled emails", "scheduled", `
<div class="hero"><div class="row"><div style="flex:1">
  <div class="kicker">Calendar sending</div>
  <h1>Scheduled emails</h1>
  <div class="sub">Schedule one-off or recurring communications in your institution's time zone, prepare drafts in advance, and track delivery reports.</div>
</div><div><a class="btn ghost" href="/scheduled/calendar.ics">Download .ics calendar</a></div></div></div>
${flashBar(opts.flash, opts.error)}
<section class="card">
  <h2>${editing ? `Edit scheduled email #${editing.id}` : "Schedule a new email or draft"}</h2>
  <form method="post" action="${editing ? `/scheduled/${editing.id}/update` : "/scheduled/create"}">
    ${csrf(c)}
    <div class="formrow" style="flex-wrap:wrap;gap:12px">
      <div style="flex:2;min-width:220px"><label>Recipients (comma-separated emails)</label><input type="text" name="to_addresses" required value="${esc(editing?.to_addresses ?? "")}" placeholder="parent@example.org, guardian@example.org"></div>
      <div style="flex:1;min-width:180px"><label>CC (optional)</label><input type="text" name="cc_addresses" value="${esc(editing?.cc_addresses ?? "")}" placeholder="office@example.org"></div>
    </div>
    <div class="formrow" style="flex-wrap:wrap;gap:12px;margin-top:10px">
      <div style="flex:2;min-width:220px"><label>Subject</label><input type="text" name="subject" required value="${esc(editing?.subject ?? "")}" placeholder="Fee reminder for upcoming term"></div>
      <div style="flex:1;min-width:160px"><label>Template (optional reference)</label><select name="template_key"><option value="">Custom message</option>${opts.templates.map((t) => `<option value="${esc(t.key)}"${editing?.template_key === t.key ? " selected" : ""}>${esc(t.name)}</option>`).join("")}</select></div>
    </div>
    <div style="margin-top:10px"><label>Message body</label><textarea name="body" rows="5" required placeholder="Write the email content...">${esc(editing?.body ?? "")}</textarea></div>
    <div class="formrow" style="flex-wrap:wrap;gap:12px;margin-top:10px;align-items:end">
      <div><label>Date</label><input type="date" name="send_date" required value="${esc(editDate)}"></div>
      <div><label>Time</label><input type="time" name="send_time" required value="${esc(editTime)}"></div>
      <div><label>Time zone</label><select name="timezone">${tzOptions(editing?.timezone || opts.timezone)}</select></div>
      <div><label>Recurrence</label><select name="recurrence">${["none","daily","weekly","monthly","quarterly"].map((r) => `<option value="${r}"${(editing?.recurrence ?? "none") === r ? " selected" : ""}>${r === "none" ? "One-time" : `Repeat ${r}`}</option>`).join("")}</select></div>
      <div style="width:90px"><label>Interval</label><input type="number" name="recurrence_interval" min="1" max="365" value="${editing?.recurrence_interval ?? 1}"></div>
      <div><label>End date (optional)</label><input type="date" name="recurrence_end_date" value="${esc(editing?.recurrence_end_at ? editing.recurrence_end_at.slice(0, 10) : "")}"></div>
    </div>
    <div style="margin-top:14px;display:flex;gap:8px;flex-wrap:wrap">
      <button class="btn" type="submit" name="save_as" value="pending">${editing ? "Save & schedule" : "Schedule email"}</button>
      <button class="btn ghost" type="submit" name="save_as" value="draft">Save as draft</button>
      ${editing ? `<a class="btn ghost" href="/scheduled">Cancel edit</a>` : ""}
    </div>
  </form>
</section>
<section class="card nopad">
  <div class="card-head"><h2>Scheduled queue</h2><div>${tabs}</div></div>
  ${rows ? `<div class="table-scroll"><table><thead><tr><th>Message</th><th>Scheduled time</th><th>Status</th><th>Actions</th></tr></thead><tbody>${rows}</tbody></table></div>` : `<div class="empty"><p>No scheduled emails match this filter.</p></div>`}
</section>
<section class="card nopad">
  <div class="card-head"><h2>Delivery reporting log</h2></div>
  ${logRows ? `<div class="table-scroll"><table><thead><tr><th>Time</th><th>Message &amp; recipients</th><th>Status</th><th>Provider / error</th></tr></thead><tbody>${logRows}</tbody></table></div>` : `<div class="empty"><p>No delivery events recorded yet.</p></div>`}
</section>`);
}

// ── 2. Automated Follow-Ups & Reminders (/followups) ────────────────────────

export function followupsPage(
  c: Ctx,
  opts: {
    rules: FollowupRuleRow[];
    history: Array<{ id: number; applicant_id: number | null; recipient: string; trigger_type: string; status: string; subject: string; detail: string; at: string }>;
    payments: PaymentStatusRow[];
    flash?: string;
    error?: string;
  },
): string {
  const ruleRows = opts.rules.map((r) => `<tr>
    <td><b>${esc(r.name)}</b><br><span class="small muted">${esc(r.trigger_type.replace(/_/g, " "))} · after ${r.delay_hours}h · ${esc(r.action_mode)}</span></td>
    <td class="small">${esc(r.subject_template)}<br><span class="muted">Stop on reply: ${r.stop_on_reply ? "yes" : "no"} · Stop on complete: ${r.stop_on_complete ? "yes" : "no"}</span></td>
    <td>${badge(r.enabled ? "enabled" : "disabled", r.enabled ? "b-green" : "b-gray")}</td>
    <td class="nowrap">
      <form method="post" action="/followups/rules/${r.id}/toggle" class="inline">${csrf(c)}<input type="hidden" name="enabled" value="${r.enabled ? "0" : "1"}"><button class="btn small ghost" type="submit">${r.enabled ? "Disable" : "Enable"}</button></form>
      <form method="post" action="/followups/rules/${r.id}/delete" class="inline">${csrf(c)}<button class="btn small ghost danger" type="submit">Delete</button></form>
    </td>
  </tr>`).join("");

  const payRows = opts.payments.map((p) => `<tr>
    <td><b>${esc(p.reference)}</b><br><span class="small muted">${esc(p.label || "Payment item")}</span></td>
    <td class="small">${esc(p.contact_name || "—")}<br><span class="muted">${esc(p.contact_email)}</span></td>
    <td class="small">${esc(p.currency)} ${p.amount_due.toFixed(2)} due · ${p.amount_paid.toFixed(2)} paid${p.due_date ? `<br><span class="muted">Due ${esc(p.due_date)}</span>` : ""}</td>
    <td>${badge(p.status, statusTone(p.status))}</td>
  </tr>`).join("");

  const histRows = opts.history.slice(0, 40).map((h) => `<tr>
    <td class="small">${esc(fmtDate(h.at))}</td>
    <td class="small"><b>${esc(h.recipient)}</b><br><span class="muted">${esc(h.trigger_type.replace(/_/g, " "))}</span></td>
    <td class="small">${esc(h.subject)}${h.detail ? `<br><span class="muted">${esc(h.detail)}</span>` : ""}</td>
    <td>${badge(h.status.replace(/_/g, " "), statusTone(h.status))}</td>
  </tr>`).join("");

  return head(c, "Follow-ups & reminders", "followups", `
<div class="hero">
  <div class="kicker">Event-driven automation</div>
  <h1>Automated follow-ups &amp; reminders</h1>
  <div class="sub">Trigger reminders from unanswered emails, incomplete applications, missing documents, approaching deadlines, or authorized external payment-status records.</div>
</div>
${flashBar(opts.flash, opts.error)}
<section class="card">
  <h2>Create follow-up rule</h2>
  <form method="post" action="/followups/rules/create">
    ${csrf(c)}
    <div class="formrow" style="flex-wrap:wrap;gap:10px">
      <div style="flex:2;min-width:190px"><label>Rule name</label><input type="text" name="name" required placeholder="Unanswered enquiry reminder"></div>
      <div style="flex:1;min-width:180px"><label>Trigger condition</label><select name="trigger_type">
        <option value="unanswered_email">Unanswered email</option>
        <option value="incomplete_application">Incomplete application</option>
        <option value="missing_document">Missing document</option>
        <option value="payment_due">Authorized payment due/overdue</option>
        <option value="approaching_deadline">Approaching deadline</option>
        <option value="custom_condition">Custom trigger condition</option>
      </select></div>
      <div style="width:120px"><label>Delay / window (h)</label><input type="number" name="delay_hours" min="1" max="8760" value="72"></div>
      <div style="min-width:140px"><label>Action mode</label><select name="action_mode"><option value="draft">Save draft (safe)</option><option value="approve">Queue for approval</option><option value="send">Send automatically</option></select></div>
    </div>
    <div style="margin-top:10px"><label>Subject template</label><input type="text" name="subject_template" required value="Follow-up: {{ref}} — {{institution}}"></div>
    <div style="margin-top:10px"><label>Body template (supports {{name}}, {{ref}}, {{institution}}, {{amount}}, {{due_date}})</label><textarea name="body_template" rows="4" required>Dear {{name}},

This is a friendly follow-up from {{institution}} regarding {{ref}}. Please let us know if you need any assistance.

Kind regards,
{{institution}}</textarea></div>
    <div style="margin-top:10px;display:flex;gap:16px;flex-wrap:wrap;align-items:center">
      <label class="small"><input type="checkbox" name="stop_on_reply" value="1" checked> Cancel when recipient responds</label>
      <label class="small"><input type="checkbox" name="stop_on_complete" value="1" checked> Cancel when action/payment completes</label>
      <button class="btn" type="submit" style="margin-left:auto">Add follow-up rule</button>
    </div>
  </form>
</section>
<section class="card nopad">
  <div class="card-head"><h2>Active follow-up rules</h2></div>
  ${ruleRows ? `<div class="table-scroll"><table><thead><tr><th>Rule</th><th>Template &amp; cancellation</th><th>Status</th><th>Actions</th></tr></thead><tbody>${ruleRows}</tbody></table></div>` : `<div class="empty"><p>No custom follow-up rules configured yet.</p></div>`}
</section>
<section class="card">
  <h2>Authorized payment-status feed</h2>
  <p class="small muted">ARS never invents fee amounts or payment obligations. Record or sync authorized payment statuses via this form or <code>POST /api/v1/payments</code>.</p>
  <form method="post" action="/followups/payments/upsert" class="formrow" style="flex-wrap:wrap;gap:8px;align-items:end;margin-bottom:14px">
    ${csrf(c)}
    <div style="min-width:120px"><label>Reference</label><input type="text" name="reference" required placeholder="INV-2026-001"></div>
    <div style="min-width:170px"><label>Contact email</label><input type="email" name="contact_email" required placeholder="parent@example.org"></div>
    <div style="min-width:140px"><label>Contact name</label><input type="text" name="contact_name" placeholder="Name"></div>
    <div style="min-width:120px"><label>Label</label><input type="text" name="label" placeholder="Term balance"></div>
    <div style="width:95px"><label>Due</label><input type="number" name="amount_due" step="0.01" min="0" required></div>
    <div style="width:95px"><label>Paid</label><input type="number" name="amount_paid" step="0.01" min="0" value="0"></div>
    <div style="width:72px"><label>Currency</label><input type="text" name="currency" value="KES"></div>
    <div><label>Due date</label><input type="date" name="due_date"></div>
    <div><label>Status</label><select name="status"><option value="unpaid">Unpaid</option><option value="partial">Partial</option><option value="overdue">Overdue</option><option value="paid">Paid</option><option value="waived">Waived</option></select></div>
    <button class="btn small" type="submit">Save status</button>
  </form>
  ${payRows ? `<div class="table-scroll"><table><thead><tr><th>Reference</th><th>Recipient</th><th>Amounts</th><th>Status</th></tr></thead><tbody>${payRows}</tbody></table></div>` : `<p class="small muted">No payment-status records imported yet.</p>`}
</section>
<section class="card nopad">
  <div class="card-head"><h2>Reminder history</h2></div>
  ${histRows ? `<div class="table-scroll"><table><thead><tr><th>Time</th><th>Recipient &amp; trigger</th><th>Subject &amp; detail</th><th>Status</th></tr></thead><tbody>${histRows}</tbody></table></div>` : `<div class="empty"><p>No reminders recorded yet.</p></div>`}
</section>`);
}

// ── 3. Departments (/departments) ───────────────────────────────────────────

export function departmentsPage(
  c: Ctx,
  opts: {
    departments: DepartmentRow[];
    staff: Array<{ id: number; username: string; display_name: string; role: string; department_id?: number | null; is_supervisor?: number; shared_inbox_access?: number; active: number }>;
    deptStats: Map<number, { open: number; total: number }>;
    flash?: string;
    error?: string;
  },
): string {
  const deptRows = opts.departments.map((d) => {
    const sup = opts.staff.find((s) => s.id === d.supervisor_staff_id);
    const st = opts.deptStats.get(d.id) ?? { open: 0, total: 0 };
    return `<tr>
      <td><b>${esc(d.name)}</b> <span class="mono small muted">${esc(d.code)}</span><br><span class="small muted">${esc(d.description || "—")}</span></td>
      <td class="small">${esc(d.email || "—")}</td>
      <td class="small">${sup ? `${esc(sup.display_name)} (@${esc(sup.username)})` : "None"}</td>
      <td class="small">${st.open} open / ${st.total} total</td>
      <td>${badge(d.active ? "active" : "inactive", d.active ? "b-green" : "b-gray")}</td>
    </tr>`;
  }).join("");

  const staffRows = opts.staff.map((s) => `<tr>
    <td><b>${esc(s.display_name)}</b><br><span class="small muted">@${esc(s.username)} · ${esc(s.role)}</span></td>
    <td>
      <form method="post" action="/departments/assign-staff" class="formrow" style="gap:8px;align-items:center;flex-wrap:wrap;margin:0">
        ${csrf(c)}
        <input type="hidden" name="staff_id" value="${s.id}">
        <select name="department_id" style="min-width:150px"><option value="">Unassigned</option>${opts.departments.map((d) => `<option value="${d.id}"${s.department_id === d.id ? " selected" : ""}>${esc(d.name)}</option>`).join("")}</select>
        <label class="small"><input type="checkbox" name="is_supervisor" value="1"${s.is_supervisor ? " checked" : ""}> Supervisor</label>
        <label class="small"><input type="checkbox" name="shared_inbox_access" value="1"${s.shared_inbox_access !== 0 ? " checked" : ""}> Shared inbox</label>
        <button class="btn small ghost" type="submit">Save</button>
      </form>
    </td>
  </tr>`).join("");

  return head(c, "Departments", "departments", `
<div class="hero">
  <div class="kicker">Workspace structure</div>
  <h1>Departments &amp; supervisors</h1>
  <div class="sub">Organise staff into departments, configure shared inbox access, designate supervisors, and track departmental workloads.</div>
</div>
${flashBar(opts.flash, opts.error)}
${c.user.role === "admin" ? `<section class="card">
  <h2>Create department</h2>
  <form method="post" action="/departments/create" class="formrow" style="flex-wrap:wrap;gap:10px;align-items:end">
    ${csrf(c)}
    <div style="flex:1;min-width:160px"><label>Name</label><input type="text" name="name" required placeholder="Finance Office"></div>
    <div style="width:130px"><label>Code</label><input type="text" name="code" placeholder="finance"></div>
    <div style="flex:1;min-width:170px"><label>Department email</label><input type="email" name="email" placeholder="finance@example.org"></div>
    <div style="flex:1;min-width:160px"><label>Supervisor</label><select name="supervisor_staff_id"><option value="">None</option>${opts.staff.map((s) => `<option value="${s.id}">${esc(s.display_name)}</option>`).join("")}</select></div>
    <div style="flex:2;min-width:200px"><label>Description</label><input type="text" name="description" placeholder="Handles fee reminders and billing enquiries"></div>
    <button class="btn" type="submit">Create</button>
  </form>
</section>` : ""}
<section class="card nopad">
  <div class="card-head"><h2>Departments</h2></div>
  ${deptRows ? `<div class="table-scroll"><table><thead><tr><th>Department</th><th>Email</th><th>Supervisor</th><th>Workload</th><th>Status</th></tr></thead><tbody>${deptRows}</tbody></table></div>` : `<div class="empty"><p>No departments created yet.</p></div>`}
</section>
${c.user.role === "admin" ? `<section class="card nopad">
  <div class="card-head"><h2>Staff department &amp; inbox access</h2></div>
  <div class="table-scroll"><table><thead><tr><th>Staff member</th><th>Department &amp; permissions</th></tr></thead><tbody>${staffRows}</tbody></table></div>
</section>` : ""}`);
}

// ── 4. Intelligent Routing & Flagged Mail (/routing) ────────────────────────

export function routingPage(
  c: Ctx,
  opts: {
    rules: Array<{ id: number; name: string; match_type: string; pattern: string; department_id: number | null; assign_to_staff_id: number | null; priority_override: string | null; category_override: string | null; escalate_after_hours: number | null; position: number; enabled: number }>;
    departments: DepartmentRow[];
    staff: Array<{ id: number; display_name: string }>;
    flagged: EmailAnalysisRow[];
    flash?: string;
    error?: string;
  },
): string {
  const deptName = (id: number | null) => opts.departments.find((d) => d.id === id)?.name ?? "—";
  const staffName = (id: number | null) => opts.staff.find((s) => s.id === id)?.display_name ?? "—";

  const ruleRows = opts.rules.map((r) => `<tr>
    <td><b>${esc(r.name)}</b><br><span class="small muted">Order #${r.position}</span></td>
    <td class="small">${badge(r.match_type, "b-blue")} <span class="mono">${esc(r.pattern)}</span></td>
    <td class="small">Dept: ${esc(deptName(r.department_id))}<br>Staff: ${esc(staffName(r.assign_to_staff_id))}${r.priority_override ? ` · Prio: ${esc(r.priority_override)}` : ""}${r.escalate_after_hours ? ` · Esc: ${r.escalate_after_hours}h` : ""}</td>
    <td>${badge(r.enabled ? "enabled" : "disabled", r.enabled ? "b-green" : "b-gray")}</td>
    <td class="nowrap">
      <form method="post" action="/routing/rules/${r.id}/toggle" class="inline">${csrf(c)}<input type="hidden" name="enabled" value="${r.enabled ? "0" : "1"}"><button class="btn small ghost" type="submit">${r.enabled ? "Disable" : "Enable"}</button></form>
      <form method="post" action="/routing/rules/${r.id}/delete" class="inline">${csrf(c)}<button class="btn small ghost danger" type="submit">Delete</button></form>
    </td>
  </tr>`).join("");

  const flagRows = opts.flagged.map((f) => {
    let sens: Array<{ label: string }> = [];
    let spamReasons: string[] = [];
    try { sens = JSON.parse(f.sensitive_flags_json || "[]"); } catch { sens = []; }
    try { spamReasons = JSON.parse(f.spam_reasons_json || "[]"); } catch { spamReasons = []; }
    return `<tr>
      <td class="small">${f.applicant_id ? `<a href="/case/${f.applicant_id}">Case #${f.applicant_id}</a>` : esc(f.message_id)}<br><span class="muted">${esc(fmtDate(f.analyzed_at))}</span></td>
      <td class="small">${badge(f.language.toUpperCase(), "b-gray")} ${esc(f.intent)} (${Math.round(f.intent_confidence * 100)}%)</td>
      <td class="small">
        ${sens.length ? badge(`sensitive: ${sens.map((s) => s.label).join(", ")}`, "b-red") : ""}
        ${f.is_spam ? badge(`spam ${Math.round(f.spam_score * 100)}%`, "b-orange") : ""}
        ${f.is_duplicate ? badge(`duplicate of #${f.duplicate_of_email_id}`, "b-blue") : ""}
        ${f.missing_info ? badge("KB gap", "b-orange") : ""}
        ${spamReasons.length ? `<div class="muted">${esc(spamReasons.join("; "))}</div>` : ""}
      </td>
    </tr>`;
  }).join("");

  return head(c, "Routing & triage rules", "routing", `
<div class="hero">
  <div class="kicker">Intelligent triage</div>
  <h1>Email routing, spam &amp; duplicate detection</h1>
  <div class="sub">Automatically direct incoming correspondence by keyword, sender, domain, category, or priority — and review flagged spam, duplicates, and sensitive messages.</div>
</div>
${flashBar(opts.flash, opts.error)}
<section class="card">
  <h2>Add routing rule</h2>
  <form method="post" action="/routing/rules/create">
    ${csrf(c)}
    <div class="formrow" style="flex-wrap:wrap;gap:10px;align-items:end">
      <div style="flex:1;min-width:160px"><label>Rule name</label><input type="text" name="name" required placeholder="Invoice & fee routing"></div>
      <div><label>Match type</label><select name="match_type"><option value="keyword">Keyword</option><option value="sender">Sender email</option><option value="domain">Sender domain</option><option value="category">Category</option><option value="priority">Priority</option></select></div>
      <div style="flex:2;min-width:190px"><label>Pattern (comma-separated)</label><input type="text" name="pattern" required placeholder="invoice, fee, payment"></div>
      <div style="min-width:140px"><label>Department</label><select name="department_id"><option value="">Keep current</option>${opts.departments.map((d) => `<option value="${d.id}">${esc(d.name)}</option>`).join("")}</select></div>
      <div style="min-width:130px"><label>Assign to</label><select name="assign_to_staff_id"><option value="">Unassigned</option>${opts.staff.map((s) => `<option value="${s.id}">${esc(s.display_name)}</option>`).join("")}</select></div>
      <div><label>Priority</label><select name="priority_override"><option value="">Keep</option><option value="high">High</option><option value="normal">Normal</option></select></div>
      <div style="width:90px"><label>Esc (h)</label><input type="number" name="escalate_after_hours" min="1" placeholder="24"></div>
      <div style="width:80px"><label>Order</label><input type="number" name="position" value="0"></div>
      <button class="btn" type="submit">Add rule</button>
    </div>
  </form>
</section>
<section class="card nopad">
  <div class="card-head"><h2>Routing rules</h2></div>
  ${ruleRows ? `<div class="table-scroll"><table><thead><tr><th>Rule</th><th>Condition</th><th>Destination</th><th>Status</th><th>Actions</th></tr></thead><tbody>${ruleRows}</tbody></table></div>` : `<div class="empty"><p>No custom routing rules defined yet.</p></div>`}
</section>
<section class="card nopad">
  <div class="card-head"><h2>Intelligence &amp; safety flags</h2></div>
  ${flagRows ? `<div class="table-scroll"><table><thead><tr><th>Message / Case</th><th>Language &amp; intent</th><th>Flags</th></tr></thead><tbody>${flagRows}</tbody></table></div>` : `<div class="empty"><p>No flagged messages recorded yet.</p></div>`}
</section>`);
}

// ── 5. Contacts & Groups (/contacts & /contacts/:id) ────────────────────────

export function contactsPage(
  c: Ctx,
  opts: {
    contacts: ContactRow[];
    groups: ContactGroupRow[];
    duplicates: Array<{ reason: string; key: string; contacts: Array<{ id: number; email: string; full_name: string; phone: string }> }>;
    q: string;
    category: string;
    groupId: number | null;
    flash?: string;
    error?: string;
  },
): string {
  const rows = opts.contacts.map((ct) => `<tr>
    <td><a href="/contacts/${ct.id}"><b>${esc(ct.full_name || ct.email)}</b></a><br><span class="small muted">${esc(ct.email)}</span></td>
    <td class="small">${esc(ct.phone || "—")}<br><span class="muted">${esc(ct.organization_label || "—")}</span></td>
    <td>${badge(ct.category, "b-blue")}</td>
    <td>${badge(ct.consent_status.replace(/_/g, " "), statusTone(ct.consent_status))}</td>
  </tr>`).join("");

  const groupChips = opts.groups.map((g) => `<a class="btn small ${opts.groupId === g.id ? "" : "ghost"}" href="/contacts?group=${g.id}">${esc(g.name)} (${g.member_count ?? 0})</a>`).join(" ");

  const dupRows = opts.duplicates.slice(0, 15).map((d) => `<tr>
    <td class="small">${badge(d.reason, "b-orange")} <span class="mono">${esc(d.key)}</span></td>
    <td class="small">${d.contacts.map((x) => `<a href="/contacts/${x.id}">${esc(x.full_name || x.email)}</a> (${esc(x.email)})`).join(" · ")}</td>
    <td class="nowrap">
      <form method="post" action="/contacts/merge" class="inline">${csrf(c)}
        <input type="hidden" name="keep_id" value="${d.contacts[0].id}">
        <input type="hidden" name="remove_id" value="${d.contacts[1].id}">
        <button class="btn small ghost" type="submit">Merge into #${d.contacts[0].id}</button>
      </form>
    </td>
  </tr>`).join("");

  return head(c, "Contacts", "contacts", `
<div class="hero">
  <div class="kicker">Recipient directory</div>
  <h1>Contacts &amp; groups</h1>
  <div class="sub">Maintain searchable profiles for parents, applicants, students, and external contacts with custom fields, consent tracking, CSV import, and duplicate merging.</div>
</div>
${flashBar(opts.flash, opts.error)}
<section class="card">
  <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:12px">
    <a class="btn small ${!opts.groupId ? "" : "ghost"}" href="/contacts">All contacts</a> ${groupChips}
  </div>
  <form method="get" action="/contacts" class="formrow" style="flex-wrap:wrap;gap:10px;align-items:end">
    <div style="flex:2;min-width:200px"><input type="text" name="q" value="${esc(opts.q)}" placeholder="Search name, email, phone, organisation, or custom field…"></div>
    <div><select name="category"><option value="all">All categories</option>${["parent","guardian","applicant","student","vendor","staff","general"].map((cat) => `<option value="${cat}"${opts.category === cat ? " selected" : ""}>${esc(cat)}</option>`).join("")}</select></div>
    <button class="btn" type="submit">Search</button>
    <a class="btn ghost" href="/contacts/export.csv">Export CSV</a>
  </form>
</section>
<div class="grid2" style="gap:16px">
  <section class="card">
    <h2>Add / update contact</h2>
    <form method="post" action="/contacts/create">
      ${csrf(c)}
      <div class="formrow" style="gap:8px;flex-wrap:wrap">
        <div style="flex:1;min-width:170px"><label>Email</label><input type="email" name="email" required placeholder="contact@example.org"></div>
        <div style="flex:1;min-width:150px"><label>Full name</label><input type="text" name="full_name" placeholder="Jane Mwangi"></div>
      </div>
      <div class="formrow" style="gap:8px;flex-wrap:wrap;margin-top:8px">
        <div style="flex:1"><label>Phone</label><input type="text" name="phone" placeholder="+254700000000"></div>
        <div style="flex:1"><label>Category</label><select name="category"><option value="parent">Parent</option><option value="guardian">Guardian</option><option value="applicant">Applicant</option><option value="student">Student</option><option value="vendor">Vendor</option><option value="general">General</option></select></div>
        <div style="flex:1"><label>Consent</label><select name="consent_status"><option value="opted_in">Opted in</option><option value="neutral">Neutral</option><option value="unsubscribed">Unsubscribed</option></select></div>
      </div>
      <div style="margin-top:8px"><label>Organisation / class / grade note</label><input type="text" name="organization_label" placeholder="e.g. Grade 4 East"></div>
      <div style="margin-top:8px"><label>Assign to group</label><select name="group_id"><option value="">None</option>${opts.groups.map((g) => `<option value="${g.id}">${esc(g.name)}</option>`).join("")}</select></div>
      <button class="btn" type="submit" style="margin-top:10px">Save contact</button>
    </form>
  </section>
  <section class="card">
    <h2>Groups &amp; CSV import</h2>
    <form method="post" action="/contacts/groups/create" class="formrow" style="gap:8px;margin-bottom:14px">
      ${csrf(c)}
      <input type="text" name="name" required placeholder="New group (e.g. Grade 5 Parents)">
      <select name="group_type"><option value="parent">Parent</option><option value="class">Class/Grade</option><option value="applicant">Applicant</option><option value="student">Student</option><option value="custom">Custom</option></select>
      <button class="btn small" type="submit">Add group</button>
    </form>
    <form method="post" action="/contacts/import">
      ${csrf(c)}
      <label class="small muted">Paste CSV (headers: email, full_name, phone, category, consent, plus any custom columns)</label>
      <textarea name="csv_text" rows="4" required placeholder="email,full_name,phone,category,consent,class&#10;jane@example.org,Jane Mwangi,+254700000001,parent,opted_in,Grade 3"></textarea>
      <div class="formrow" style="gap:8px;margin-top:8px;align-items:center">
        <select name="group_id"><option value="">Do not add to a group</option>${opts.groups.map((g) => `<option value="${g.id}">Add to: ${esc(g.name)}</option>`).join("")}</select>
        <button class="btn small" type="submit">Import CSV</button>
      </div>
    </form>
  </section>
</div>
${dupRows ? `<section class="card nopad"><div class="card-head"><h2>Duplicate contacts detected</h2></div><div class="table-scroll"><table><thead><tr><th>Match</th><th>Records</th><th>Action</th></tr></thead><tbody>${dupRows}</tbody></table></div></section>` : ""}
<section class="card nopad">
  <div class="card-head"><h2>Directory (${opts.contacts.length})</h2></div>
  ${rows ? `<div class="table-scroll"><table><thead><tr><th>Contact</th><th>Phone &amp; org</th><th>Category</th><th>Consent</th></tr></thead><tbody>${rows}</tbody></table></div>` : `<div class="empty"><p>No contacts found.</p></div>`}
</section>`);
}

export function contactDetailPage(
  c: Ctx,
  opts: {
    contact: ContactRow;
    groups: ContactGroupRow[];
    allGroups: ContactGroupRow[];
    history: { cases: Array<{ id: number; ref_number: string; lifecycle: string; priority: string; created_at: string }>; emails: Array<{ id: number; direction: string; subject: string; at: string }> };
    flash?: string;
  },
): string {
  const ct = opts.contact;
  let custom: Record<string, string> = {};
  try { custom = JSON.parse(ct.custom_fields_json || "{}"); } catch { custom = {}; }
  const memberIds = new Set(opts.groups.map((g) => g.id));

  return head(c, ct.full_name || ct.email, "contacts", `
<div class="hero"><div class="row"><div style="flex:1">
  <div class="kicker">Contact profile</div>
  <h1>${esc(ct.full_name || ct.email)}</h1>
  <div class="sub">${esc(ct.email)} · ${badge(ct.category, "b-blue")} · ${badge(ct.consent_status.replace(/_/g, " "), statusTone(ct.consent_status))}</div>
</div><div><a class="btn ghost" href="/contacts">← Back to directory</a></div></div></div>
${flashBar(opts.flash)}
<div class="grid2" style="gap:16px">
  <section class="card">
    <h2>Profile &amp; preferences</h2>
    <form method="post" action="/contacts/${ct.id}/update">
      ${csrf(c)}
      <label>Full name</label><input type="text" name="full_name" value="${esc(ct.full_name)}">
      <label style="margin-top:8px">Phone</label><input type="text" name="phone" value="${esc(ct.phone)}">
      <label style="margin-top:8px">Organisation / class</label><input type="text" name="organization_label" value="${esc(ct.organization_label)}">
      <label style="margin-top:8px">Category</label><select name="category">${["parent","guardian","applicant","student","vendor","staff","general"].map((cat) => `<option value="${cat}"${ct.category === cat ? " selected" : ""}>${esc(cat)}</option>`).join("")}</select>
      <label style="margin-top:8px">Communication consent</label><select name="consent_status"><option value="opted_in"${ct.consent_status === "opted_in" ? " selected" : ""}>Opted in</option><option value="neutral"${ct.consent_status === "neutral" ? " selected" : ""}>Neutral</option><option value="unsubscribed"${ct.consent_status === "unsubscribed" ? " selected" : ""}>Unsubscribed</option></select>
      <label style="margin-top:8px">Custom fields (JSON)</label><textarea name="custom_fields_json" rows="3">${esc(JSON.stringify(custom, null, 2))}</textarea>
      <label style="margin-top:8px">Notes</label><textarea name="notes" rows="3">${esc(ct.notes)}</textarea>
      <button class="btn" type="submit" style="margin-top:10px">Update profile</button>
    </form>
  </section>
  <section class="card">
    <h2>Group memberships</h2>
    <div style="display:flex;flex-wrap:wrap;gap:8px;margin-bottom:16px">
      ${opts.allGroups.map((g) => `<form method="post" action="/contacts/${ct.id}/group" class="inline">${csrf(c)}<input type="hidden" name="group_id" value="${g.id}"><input type="hidden" name="action" value="${memberIds.has(g.id) ? "remove" : "add"}"><button class="btn small ${memberIds.has(g.id) ? "" : "ghost"}" type="submit">${memberIds.has(g.id) ? "✓ " : "+ "}${esc(g.name)}</button></form>`).join("") || `<span class="small muted">No groups created yet.</span>`}
    </div>
    <h3>Linked cases (${opts.history.cases.length})</h3>
    ${opts.history.cases.length ? `<ul>${opts.history.cases.map((k) => `<li class="small"><a href="/case/${k.id}"><b>${esc(k.ref_number)}</b></a> — ${esc(k.lifecycle.replace(/_/g, " "))} (${esc(fmtDate(k.created_at))})</li>`).join("")}</ul>` : `<p class="small muted">No linked cases.</p>`}
    <h3>Correspondence (${opts.history.emails.length})</h3>
    ${opts.history.emails.length ? `<ul>${opts.history.emails.slice(0, 20).map((e) => `<li class="small">${badge(e.direction === "out" ? "sent" : "in", e.direction === "out" ? "b-blue" : "b-gray")} ${esc(e.subject || "(no subject)")} <span class="muted">(${esc(fmtDate(e.at))})</span></li>`).join("")}</ul>` : `<p class="small muted">No correspondence recorded yet.</p>`}
  </section>
</div>`);
}

// ── 6. Bulk Communication (/campaigns) ──────────────────────────────────────

export function campaignsPage(
  c: Ctx,
  opts: {
    campaigns: BulkCampaignRow[];
    groups: ContactGroupRow[];
    templates: Array<{ id: number; name: string; category: string; subject: string; body: string }>;
    unsubscribes: Array<{ email: string; reason: string; source: string; unsubscribed_at: string }>;
    timezone: string;
    limits: { hourly: number; daily: number; bulkPerCampaign: number };
    canApprove: boolean;
    flash?: string;
    error?: string;
  },
): string {
  const rows = opts.campaigns.map((cp) => `<tr>
    <td><b>${esc(cp.name)}</b><br><span class="small muted">${esc(cp.subject)}</span></td>
    <td class="small">${cp.total_recipients} recipients<br><span class="muted">Sent ${cp.sent_count} · Failed ${cp.failed_count} · Unsub skipped ${cp.skipped_unsubscribed_count}</span></td>
    <td class="small">${cp.scheduled_for ? esc(formatInTimeZone(cp.scheduled_for, cp.timezone)) : "Unscheduled"}</td>
    <td>${badge(cp.status.replace(/_/g, " "), statusTone(cp.status))}${cp.requires_confirmation && !cp.confirmed_by ? `<br>${badge("confirmation required", "b-orange")}` : ""}</td>
    <td class="nowrap">
      ${["draft", "pending_approval"].includes(cp.status) ? `<form method="post" action="/campaigns/${cp.id}/confirm" class="inline">${csrf(c)}<label class="small"><input type="checkbox" name="confirm_send" value="1" required> Confirm</label> <button class="btn small" type="submit" ${!opts.canApprove && cp.requires_confirmation ? "disabled title='Requires approve_automation permission'" : ""}>Approve &amp; queue</button></form>` : ""}
      ${["draft", "pending_approval", "scheduled"].includes(cp.status) ? `<form method="post" action="/campaigns/${cp.id}/cancel" class="inline">${csrf(c)}<button class="btn small ghost danger" type="submit">Cancel</button></form>` : ""}
    </td>
  </tr>`).join("");

  return head(c, "Bulk campaigns", "campaigns", `
<div class="hero">
  <div class="kicker">Segmented announcements</div>
  <h1>Bulk communication</h1>
  <div class="sub">Send personalised announcements to contact groups with unsubscribe protection, sending limits (${opts.limits.bulkPerCampaign}/campaign, ${opts.limits.daily}/day), and confirmation safeguards.</div>
</div>
${flashBar(opts.flash, opts.error)}
<div class="grid2" style="gap:16px">
  <section class="card">
    <h2>Create bulk campaign</h2>
    <form method="post" action="/campaigns/create">
      ${csrf(c)}
      <label>Campaign name</label><input type="text" name="name" required placeholder="Term Opening Announcement">
      <div class="formrow" style="gap:8px;flex-wrap:wrap;margin-top:8px">
        <div style="flex:1"><label>Recipient group</label><select name="group_id"><option value="">Use category segment below</option>${opts.groups.map((g) => `<option value="${g.id}">${esc(g.name)} (${g.member_count ?? 0})</option>`).join("")}</select></div>
        <div style="flex:1"><label>Or category segment</label><select name="segment_category"><option value="">All contacts</option><option value="parent">Parents</option><option value="guardian">Guardians</option><option value="applicant">Applicants</option><option value="student">Students</option></select></div>
      </div>
      <label style="margin-top:8px">Subject (supports {{name}}, {{first_name}}, {{group}}, {{institution}})</label><input type="text" name="subject" required placeholder="Welcome to the New Term, {{first_name}}">
      <label style="margin-top:8px">Message body</label><textarea name="body" rows="5" required placeholder="Dear {{name}},&#10;&#10;..."></textarea>
      <div class="formrow" style="gap:8px;flex-wrap:wrap;margin-top:8px">
        <div><label>Schedule date (optional)</label><input type="date" name="send_date"></div>
        <div><label>Time</label><input type="time" name="send_time" value="09:00"></div>
        <div><label>Time zone</label><select name="timezone">${tzOptions(opts.timezone)}</select></div>
      </div>
      <button class="btn" type="submit" style="margin-top:10px">Prepare campaign</button>
    </form>
  </section>
  <section class="card">
    <h2>Campaign templates &amp; unsubscribes</h2>
    <form method="post" action="/campaigns/templates/create" style="margin-bottom:14px">
      ${csrf(c)}
      <div class="formrow" style="gap:8px"><input type="text" name="name" required placeholder="Template name"><input type="text" name="subject" required placeholder="Subject"></div>
      <textarea name="body" rows="2" required placeholder="Reusable announcement body..." style="margin-top:6px"></textarea>
      <button class="btn small ghost" type="submit" style="margin-top:6px">Save template</button>
    </form>
    ${opts.templates.length ? `<ul class="small">${opts.templates.map((t) => `<li><b>${esc(t.name)}</b> — ${esc(t.subject)}</li>`).join("")}</ul>` : `<p class="small muted">No templates saved yet.</p>`}
    <h3 style="margin-top:14px">Unsubscribed addresses (${opts.unsubscribes.length})</h3>
    <form method="post" action="/campaigns/unsubscribes/add" class="formrow" style="gap:6px;margin-bottom:8px">
      ${csrf(c)}<input type="email" name="email" required placeholder="email@example.org"><input type="text" name="reason" placeholder="Opt-out reason"><button class="btn small ghost" type="submit">Add opt-out</button>
    </form>
    ${opts.unsubscribes.slice(0, 10).map((u) => `<div class="small" style="display:flex;justify-content:space-between;padding:4px 0;border-bottom:1px solid var(--line)"><span>${esc(u.email)} <span class="muted">(${esc(u.source)})</span></span><form method="post" action="/campaigns/unsubscribes/remove" class="inline">${csrf(c)}<input type="hidden" name="email" value="${esc(u.email)}"><button class="btn small ghost" type="submit">Re-subscribe</button></form></div>`).join("") || `<p class="small muted">No unsubscribed addresses.</p>`}
  </section>
</div>
<section class="card nopad">
  <div class="card-head"><h2>Campaign history &amp; delivery stats</h2></div>
  ${rows ? `<div class="table-scroll"><table><thead><tr><th>Campaign</th><th>Stats</th><th>Scheduled</th><th>Status</th><th>Actions</th></tr></thead><tbody>${rows}</tbody></table></div>` : `<div class="empty"><p>No bulk campaigns created yet.</p></div>`}
</section>`);
}

// ── 7. Institutional Knowledge Base (/knowledge) ────────────────────────────

export function knowledgePage(
  c: Ctx,
  opts: {
    docs: KnowledgeDocRow[];
    faqs: KnowledgeFaqRow[];
    gaps: Array<{ id: number; applicant_id: number | null; query_text: string; category: string; status: string; created_at: string }>;
    departments: DepartmentRow[];
    testQuery?: string;
    testResult?: KnowledgeRetrievalResult | null;
    flash?: string;
    error?: string;
  },
): string {
  const deptName = (id: number | null) => id ? (opts.departments.find((d) => d.id === id)?.name ?? `Dept #${id}`) : "Org-wide";
  const docRows = opts.docs.map((d) => `<tr>
    <td><b>${esc(d.title)}</b> ${badge(`v${d.version}`, "b-blue")}<br><span class="small muted">${esc(d.source_type)}${d.filename ? ` · ${esc(d.filename)}` : ""}${d.source_url ? ` · ${esc(d.source_url)}` : ""}</span></td>
    <td class="small">${esc(d.category)} · ${esc(deptName(d.department_id))}</td>
    <td>${badge(d.active ? "active" : "archived", d.active ? "b-green" : "b-gray")}</td>
    <td class="nowrap">
      <a class="btn small ghost" href="/knowledge/${d.id}/versions">Versions</a>
      <form method="post" action="/knowledge/docs/${d.id}/toggle" class="inline">${csrf(c)}<input type="hidden" name="active" value="${d.active ? "0" : "1"}"><button class="btn small ghost" type="submit">${d.active ? "Archive" : "Restore"}</button></form>
    </td>
  </tr>`).join("");

  const faqRows = opts.faqs.map((f) => `<tr>
    <td class="small"><b>${esc(f.question)}</b><br>${esc(f.answer.slice(0, 220))}${f.answer.length > 220 ? "…" : ""}</td>
    <td class="small">${esc(f.category)} · ${esc(deptName(f.department_id))}</td>
    <td><form method="post" action="/knowledge/faqs/${f.id}/delete" class="inline">${csrf(c)}<button class="btn small ghost danger" type="submit">Delete</button></form></td>
  </tr>`).join("");

  const gapRows = opts.gaps.filter((g) => g.status === "open").map((g) => `<tr>
    <td class="small"><b>${esc(g.query_text)}</b><br><span class="muted">${esc(fmtDate(g.created_at))}${g.category ? ` · ${esc(g.category)}` : ""}</span></td>
    <td class="nowrap">
      <form method="post" action="/knowledge/gaps/${g.id}/resolve" class="inline">${csrf(c)}<input type="hidden" name="status" value="resolved"><button class="btn small ghost" type="submit">Mark resolved</button></form>
      <form method="post" action="/knowledge/gaps/${g.id}/resolve" class="inline">${csrf(c)}<input type="hidden" name="status" value="dismissed"><button class="btn small ghost" type="submit">Dismiss</button></form>
    </td>
  </tr>`).join("");

  const tr = opts.testResult;
  return head(c, "Knowledge base", "knowledge", `
<div class="hero">
  <div class="kicker">Grounded institutional truth</div>
  <h1>Institutional knowledge base</h1>
  <div class="sub">Upload approved documents (PDF, DOCX, TXT, MD), maintain official FAQs, restrict sensitive docs to departments, keep version history, and track unanswered questions so ARS never invents policies, fees, or deadlines.</div>
</div>
${flashBar(opts.flash, opts.error)}
<section class="card">
  <h2>Test knowledge retrieval &amp; source citations</h2>
  <form method="get" action="/knowledge" class="formrow" style="gap:8px;align-items:end">
    <div style="flex:1"><input type="text" name="test_q" value="${esc(opts.testQuery ?? "")}" placeholder="Ask a question (e.g. What documents are required? What is the term calendar?)"></div>
    <button class="btn" type="submit">Search KB</button>
  </form>
  ${tr ? (tr.missingInfo
    ? `<div class="flash" style="margin-top:10px;border-left:3px solid var(--orange)"><b>Missing information detected.</b> No approved knowledge source meets the relevance floor. ARS will refuse to invent an answer and hold for a person.</div>`
    : `<ul style="margin-top:10px">${tr.sources.map((s) => `<li class="small"><b>${esc(s.title)}</b> ${badge(`${s.kind} v${s.version} · ${Math.round(s.score * 100)}%`, "b-green")}<br><span class="muted">${esc(s.snippet)}</span></li>`).join("")}</ul>`) : ""}
</section>
<div class="grid2" style="gap:16px">
  <section class="card">
    <h2>Upload or add document</h2>
    <form method="post" action="/knowledge/docs/upload" enctype="multipart/form-data">
      ${csrf(c)}
      <label>Title</label><input type="text" name="title" required placeholder="Official Fee & Payment Policy 2026">
      <div class="formrow" style="gap:8px;margin-top:8px">
        <div style="flex:1"><label>Category</label><input type="text" name="category" value="policy"></div>
        <div style="flex:1"><label>Visibility</label><select name="department_id"><option value="">Org-wide</option>${opts.departments.map((d) => `<option value="${d.id}">${esc(d.name)} only</option>`).join("")}</select></div>
      </div>
      <label style="margin-top:8px">Upload file (PDF, DOCX, TXT, MD, CSV, HTML — max 10 MB)</label><input type="file" name="file">
      <label style="margin-top:8px">Or paste official text / approved website content</label><textarea name="content_text" rows="4" placeholder="Approved text content..."></textarea>
      <label style="margin-top:8px">Source URL (optional, SSRF-protected)</label><input type="url" name="source_url" placeholder="https://school.example.org/policies">
      <button class="btn" type="submit" style="margin-top:10px">Save document</button>
    </form>
  </section>
  <section class="card">
    <h2>Add official FAQ</h2>
    <form method="post" action="/knowledge/faqs/create">
      ${csrf(c)}
      <label>Question</label><input type="text" name="question" required placeholder="What are office hours?">
      <label style="margin-top:8px">Official answer</label><textarea name="answer" rows="4" required placeholder="Our office is open Monday to Friday, 08:00–17:00 EAT."></textarea>
      <div class="formrow" style="gap:8px;margin-top:8px">
        <div style="flex:1"><label>Category</label><input type="text" name="category" value="general"></div>
        <div style="flex:1"><label>Keywords</label><input type="text" name="keywords" placeholder="hours, open, time"></div>
        <div style="flex:1"><label>Department</label><select name="department_id"><option value="">Org-wide</option>${opts.departments.map((d) => `<option value="${d.id}">${esc(d.name)} only</option>`).join("")}</select></div>
      </div>
      <button class="btn" type="submit" style="margin-top:10px">Add FAQ</button>
    </form>
  </section>
</div>
${gapRows ? `<section class="card nopad"><div class="card-head"><h2>Missing information gaps (${opts.gaps.filter((g) => g.status === "open").length} open)</h2></div><div class="table-scroll"><table><thead><tr><th>Unanswered enquiry</th><th>Action</th></tr></thead><tbody>${gapRows}</tbody></table></div></section>` : ""}
<section class="card nopad">
  <div class="card-head"><h2>Documents (${opts.docs.length})</h2></div>
  ${docRows ? `<div class="table-scroll"><table><thead><tr><th>Document</th><th>Scope</th><th>Status</th><th>Actions</th></tr></thead><tbody>${docRows}</tbody></table></div>` : `<div class="empty"><p>No knowledge documents uploaded yet.</p></div>`}
</section>
<section class="card nopad">
  <div class="card-head"><h2>Official FAQs (${opts.faqs.length})</h2></div>
  ${faqRows ? `<div class="table-scroll"><table><thead><tr><th>Question &amp; answer</th><th>Scope</th><th>Action</th></tr></thead><tbody>${faqRows}</tbody></table></div>` : `<div class="empty"><p>No FAQs added yet.</p></div>`}
</section>`);
}

export function knowledgeDocVersionsPage(
  c: Ctx,
  opts: {
    doc: KnowledgeDocRow;
    versions: Array<{ id: number; version: number; title: string; content_text: string; change_note: string; updated_by: string; created_at: string }>;
    departments: DepartmentRow[];
    flash?: string;
  },
): string {
  return head(c, `${opts.doc.title} — Versions`, "knowledge", `
<div class="hero"><div class="row"><div style="flex:1">
  <div class="kicker">Document versioning</div>
  <h1>${esc(opts.doc.title)} ${badge(`v${opts.doc.version}`, "b-blue")}</h1>
</div><div><a class="btn ghost" href="/knowledge">← Back to knowledge base</a></div></div></div>
${flashBar(opts.flash)}
<section class="card">
  <h2>Publish new version (v${opts.doc.version + 1})</h2>
  <form method="post" action="/knowledge/docs/${opts.doc.id}/update">
    ${csrf(c)}
    <div class="formrow" style="gap:10px">
      <div style="flex:2"><label>Title</label><input type="text" name="title" required value="${esc(opts.doc.title)}"></div>
      <div style="flex:1"><label>Category</label><input type="text" name="category" value="${esc(opts.doc.category)}"></div>
      <div style="flex:1"><label>Visibility</label><select name="department_id"><option value="">Org-wide</option>${opts.departments.map((d) => `<option value="${d.id}"${opts.doc.department_id === d.id ? " selected" : ""}>${esc(d.name)} only</option>`).join("")}</select></div>
    </div>
    <label style="margin-top:8px">Updated official text</label><textarea name="content_text" rows="8" required>${esc(opts.doc.content_text)}</textarea>
    <label style="margin-top:8px">Change note</label><input type="text" name="change_note" placeholder="Updated deadline or policy wording">
    <button class="btn" type="submit" style="margin-top:10px">Save v${opts.doc.version + 1}</button>
  </form>
</section>
<section class="card nopad">
  <div class="card-head"><h2>Version history</h2></div>
  <div class="table-scroll"><table><thead><tr><th>Version</th><th>Updated by</th><th>Change note</th><th>Excerpt</th></tr></thead><tbody>
    ${opts.versions.map((v) => `<tr><td>${badge(`v${v.version}`, "b-blue")}</td><td class="small">${esc(v.updated_by)}<br><span class="muted">${esc(fmtDate(v.created_at))}</span></td><td class="small">${esc(v.change_note)}</td><td class="small muted">${esc(v.content_text.slice(0, 180))}${v.content_text.length > 180 ? "…" : ""}</td></tr>`).join("")}
  </tbody></table></div>
</section>`);
}

// ── 8. Visual Workflow Builder (/workflows) ─────────────────────────────────

export function workflowsPage(
  c: Ctx,
  opts: {
    workflows: WorkflowRow[];
    executions: Array<{ id: number; workflow_name: string; trigger_event: string; status: string; steps_log_json: string; error_message: string; duration_ms: number; executed_at: string }>;
    testResult?: { workflowName: string; result: WorkflowRunResult } | null;
    flash?: string;
    error?: string;
  },
): string {
  const wfCards = opts.workflows.map((w) => {
    const steps = parseWorkflowSteps(w.steps_json);
    return `<div class="card" style="margin-bottom:14px">
      <div class="row" style="justify-content:space-between;gap:12px;flex-wrap:wrap">
        <div>
          <h3 style="margin:0">${esc(w.name)} ${badge(w.enabled ? "active" : "disabled", w.enabled ? "b-green" : "b-gray")} ${badge(w.trigger_event.replace(/_/g, " "), "b-blue")}</h3>
          <p class="small muted" style="margin:4px 0 0">${esc(w.description)}</p>
        </div>
        <div class="nowrap">
          <form method="post" action="/workflows/${w.id}/toggle" class="inline">${csrf(c)}<input type="hidden" name="enabled" value="${w.enabled ? "0" : "1"}"><button class="btn small ghost" type="submit">${w.enabled ? "Disable" : "Enable"}</button></form>
          <form method="post" action="/workflows/${w.id}/delete" class="inline">${csrf(c)}<button class="btn small ghost danger" type="submit">Delete</button></form>
        </div>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:12px">
        ${steps.map((s, idx) => `${idx > 0 ? `<span class="muted">→</span>` : ""}<span class="badge ${s.type === "condition" ? "b-orange" : s.type === "require_approval" || s.type === "escalate" ? "b-red" : "b-gray"}">${idx + 1}. ${esc(s.label)}</span>`).join("")}
      </div>
      <form method="post" action="/workflows/${w.id}/test" class="formrow" style="gap:8px;margin-top:12px;padding-top:10px;border-top:1px solid var(--line);flex-wrap:wrap;align-items:end">
        ${csrf(c)}
        <div style="flex:1;min-width:140px"><input type="text" name="subject" placeholder="Test subject" value="Enquiry about enrolment"></div>
        <div style="flex:2;min-width:180px"><input type="text" name="body" placeholder="Test body" value="Hello, I would like to apply for the upcoming intake."></div>
        <div><select name="category"><option value="general_enquiry">general_enquiry</option><option value="application">application</option><option value="fee_enquiry">fee_enquiry</option><option value="complaint">complaint</option></select></div>
        <label class="small"><input type="checkbox" name="sensitive" value="1"> Sensitive</label>
        <button class="btn small ghost" type="submit">Dry-run test</button>
      </form>
    </div>`;
  }).join("");

  const execRows = opts.executions.slice(0, 30).map((e) => `<tr>
    <td class="small">${esc(fmtDate(e.executed_at))}</td>
    <td class="small"><b>${esc(e.workflow_name)}</b><br><span class="muted">${esc(e.trigger_event)}</span></td>
    <td>${badge(e.status, statusTone(e.status))}</td>
    <td class="small muted">${esc(e.error_message || `${e.duration_ms}ms`)}</td>
  </tr>`).join("");

  return head(c, "Workflow builder", "workflows", `
<div class="hero">
  <div class="kicker">No-code visual automation</div>
  <h1>Workflow builder</h1>
  <div class="sub">Build multi-step IF/THEN workflows visually, start from reusable templates, test safely with zero side effects, and inspect execution history.</div>
</div>
${flashBar(opts.flash, opts.error)}
${opts.testResult ? `<section class="card" style="border-left:4px solid var(--plum)">
  <h2>Dry-run test: ${esc(opts.testResult.workflowName)} — ${badge(opts.testResult.result.status, statusTone(opts.testResult.result.status))}</h2>
  <ol>${opts.testResult.result.stepsLog.map((s) => `<li class="small"><b>${esc(s.label)}</b> ${badge(s.status, statusTone(s.status))} — <span class="muted">${esc(s.detail)}</span></li>`).join("")}</ol>
</section>` : ""}
<section class="card">
  <h2>Quick-start workflow templates</h2>
  <div style="display:flex;gap:8px;flex-wrap:wrap">
    ${WORKFLOW_TEMPLATES.map((t) => `<form method="post" action="/workflows/from-template" class="inline">${csrf(c)}<input type="hidden" name="template_key" value="${esc(t.key)}"><button class="btn small ghost" type="submit">+ ${esc(t.name)}</button></form>`).join("")}
  </div>
</section>
<section class="card">
  <h2>Create custom visual workflow</h2>
  <form method="post" action="/workflows/create" id="wf-form">
    ${csrf(c)}
    <div class="formrow" style="gap:10px;flex-wrap:wrap">
      <div style="flex:2;min-width:200px"><label>Workflow name</label><input type="text" name="name" required placeholder="My custom workflow"></div>
      <div style="flex:1;min-width:180px"><label>Trigger event</label><select name="trigger_event">${WORKFLOW_TRIGGERS.map((t) => `<option value="${t.value}">${esc(t.label)}</option>`).join("")}</select></div>
    </div>
    <label style="margin-top:8px">Description</label><input type="text" name="description" placeholder="What this workflow automates">
    <div id="wf-steps" style="margin-top:12px;display:grid;gap:8px"></div>
    <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px">
      <button type="button" class="btn small ghost" onclick="addWfStep('condition')">+ IF condition</button>
      <button type="button" class="btn small ghost" onclick="addWfStep('categorize')">+ Categorise</button>
      <button type="button" class="btn small ghost" onclick="addWfStep('retrieve_knowledge')">+ Retrieve KB</button>
      <button type="button" class="btn small ghost" onclick="addWfStep('generate_reply')">+ Draft reply</button>
      <button type="button" class="btn small ghost" onclick="addWfStep('schedule_followup')">+ Follow-up</button>
      <button type="button" class="btn small ghost" onclick="addWfStep('require_approval')">+ Require approval</button>
      <button type="button" class="btn small ghost" onclick="addWfStep('escalate')">+ Escalate</button>
    </div>
    <input type="hidden" name="steps_json" id="wf-steps-json" value="[]">
    <button class="btn" type="submit" style="margin-top:12px">Save workflow</button>
  </form>
  <script>
    const wfSteps = [];
    function renderWfSteps() {
      const box = document.getElementById('wf-steps');
      box.innerHTML = wfSteps.map((s, i) =>
        '<div style="display:flex;gap:8px;align-items:center;padding:8px 10px;border:1px solid var(--line);border-radius:8px">'
        + '<span class="badge b-blue">' + (i+1) + '</span>'
        + '<b>' + s.type.replace(/_/g,' ') + '</b>'
        + '<input type="text" value="' + (s.label||'').replace(/"/g,'&quot;') + '" onchange="wfSteps['+i+'].label=this.value;syncWf()" style="flex:1">'
        + (s.type==='condition' ? '<input type="text" placeholder="keyword(s)" value="' + ((s.condition&&s.condition.value)||'').replace(/"/g,'&quot;') + '" onchange="wfSteps['+i+'].condition.value=this.value;syncWf()" style="width:160px">' : '')
        + '<button type="button" class="btn small ghost danger" onclick="wfSteps.splice('+i+',1);renderWfSteps()">Remove</button></div>'
      ).join('');
      syncWf();
    }
    function addWfStep(type) {
      const step = { id: 's' + (Date.now() + wfSteps.length), type, label: type.replace(/_/g, ' '), config: {} };
      if (type === 'condition') { step.condition = { field: 'body', op: 'contains', value: 'enquiry' }; step.onFalse = 'stop'; }
      if (type === 'categorize') step.config.category = 'general_enquiry';
      if (type === 'retrieve_knowledge') step.config.limit = 3;
      if (type === 'generate_reply') step.config.template_key = 'enquiry_reply';
      if (type === 'schedule_followup') step.config.delay_hours = 72;
      wfSteps.push(step);
      renderWfSteps();
    }
    function syncWf() { document.getElementById('wf-steps-json').value = JSON.stringify(wfSteps); }
  </script>
</section>
<section>
  <h2>Configured workflows (${opts.workflows.length})</h2>
  ${wfCards || `<div class="card"><p class="small muted">No workflows yet. Click a quick-start template above or build your own.</p></div>`}
</section>
<section class="card nopad">
  <div class="card-head"><h2>Execution history</h2></div>
  ${execRows ? `<div class="table-scroll"><table><thead><tr><th>Time</th><th>Workflow &amp; trigger</th><th>Result</th><th>Detail</th></tr></thead><tbody>${execRows}</tbody></table></div>` : `<div class="empty"><p>No workflow executions recorded yet.</p></div>`}
</section>`);
}

// ── 9. Analytics & Reporting (/analytics) ───────────────────────────────────

export function analyticsPage(c: Ctx, report: AnalyticsReport): string {
  const kpi = (label: string, val: string | number, sub = "") => `<div class="stat"><div class="n">${esc(val)}</div><div class="l">${esc(label)}</div>${sub ? `<div class="context">${esc(sub)}</div>` : ""}</div>`;
  const qs = `from=${encodeURIComponent(report.from)}&to=${encodeURIComponent(report.to)}`;
  return head(c, "Analytics & reports", "analytics", `
<div class="hero"><div class="row"><div style="flex:1">
  <div class="kicker">Operational performance</div>
  <h1>Analytics &amp; reporting</h1>
  <div class="sub">Measure email volumes, response speed, automation effectiveness, departmental workload, and failed operations across any period.</div>
</div><div class="nowrap">
  <a class="btn small ghost" href="/analytics/export.csv?${qs}">Export CSV</a>
  <a class="btn small" href="/analytics/export.pdf?${qs}">Export PDF</a>
</div></div></div>
<section class="card">
  <form method="get" action="/analytics" class="formrow" style="gap:10px;align-items:end;flex-wrap:wrap">
    <div><label>From date</label><input type="date" name="from" value="${esc(report.from)}"></div>
    <div><label>To date</label><input type="date" name="to" value="${esc(report.to)}"></div>
    <button class="btn" type="submit">Run report</button>
  </form>
</section>
<section class="card">
  <div class="metric-ribbon">
    ${kpi("Emails received", report.emailsReceived)}
    ${kpi("Emails processed", report.emailsProcessed)}
    ${kpi("Automated sent", report.automatedResponsesSent, `${report.automatedDraftsQueued} drafts queued`)}
    ${kpi("Human-handled", report.humanHandledEmails)}
    ${kpi("Avg response time", report.avgResponseMinutes === null ? "—" : `${report.avgResponseMinutes} min`)}
    ${kpi("Unanswered", report.unansweredEnquiries)}
    ${kpi("Automation rate", `${report.automationEffectivenessPct}%`)}
    ${kpi("Failed operations", report.failedOperations.total, `${report.failedOperations.deadLetters} DLQ · ${report.failedOperations.failedScheduled} sched`)}
  </div>
</section>
<div class="grid2" style="gap:16px">
  <section class="card nopad">
    <div class="card-head"><h2>Department performance</h2></div>
    <div class="table-scroll"><table><thead><tr><th>Department</th><th>Total</th><th>Open</th><th>Resolved</th><th>Avg response</th></tr></thead><tbody>
      ${report.byDepartment.map((d) => `<tr><td><b>${esc(d.name)}</b></td><td>${d.totalCases}</td><td>${d.openCases}</td><td>${d.resolvedCases}</td><td>${d.avgResponseMinutes === null ? "—" : `${d.avgResponseMinutes} min`}</td></tr>`).join("") || `<tr><td colspan="5" class="muted">No cases in selected range.</td></tr>`}
    </tbody></table></div>
  </section>
  <section class="card nopad">
    <div class="card-head"><h2>Category analytics</h2></div>
    <div class="table-scroll"><table><thead><tr><th>Category</th><th>Count</th><th>Share</th></tr></thead><tbody>
      ${report.byCategory.map((cat) => `<tr><td>${esc(cat.category.replace(/_/g, " "))}</td><td>${cat.count}</td><td>${cat.pct}%</td></tr>`).join("") || `<tr><td colspan="3" class="muted">No categories in selected range.</td></tr>`}
    </tbody></table></div>
  </section>
</div>
<section class="card nopad">
  <div class="card-head"><h2>Failed operations breakdown</h2></div>
  <div class="kv" style="padding:16px 24px">
    <div><span>Dead-letter messages</span><b>${report.failedOperations.deadLetters}</b></div>
    <div><span>Failed scheduled emails</span><b>${report.failedOperations.failedScheduled}</b></div>
    <div><span>Failed / ambiguous deliveries</span><b>${report.failedOperations.failedDeliveries}</b></div>
    <div><span>Failed workflow executions</span><b>${report.failedOperations.failedWorkflows}</b></div>
    <div><span>Failed background jobs</span><b>${report.failedOperations.failedJobs}</b></div>
  </div>
</section>`);
}

// ── 10. Security, Compliance & ODPC Hub (/compliance) ───────────────────────

export function compliancePage(
  c: Ctx,
  opts: {
    retentionDays: string;
    optedInCount: number;
    unsubscribedCount: number;
    secretsEncrypted: boolean;
    archiveEncrypted: boolean;
    backupEncrypted: boolean;
    incidents: Array<{ id: number; title: string; severity: string; summary: string; affected_subjects_estimate: number; odpc_notification_due_at: string | null; odpc_notified_at: string | null; status: string; reported_by: string; created_at: string }>;
    flash?: string;
    error?: string;
  },
): string {
  const incRows = opts.incidents.map((inc) => `<tr>
    <td><b>${esc(inc.title)}</b><br><span class="small muted">${esc(inc.summary.slice(0, 120))}</span></td>
    <td>${badge(inc.severity, statusTone(inc.severity))}</td>
    <td class="small">${inc.affected_subjects_estimate} subject(s)<br><span class="muted">ODPC due: ${esc(fmtDate(inc.odpc_notification_due_at))}</span></td>
    <td>${badge(inc.status, statusTone(inc.status))}</td>
    <td class="nowrap">
      ${inc.status !== "resolved" ? `<form method="post" action="/compliance/incidents/${inc.id}/status" class="inline">${csrf(c)}<select name="status"><option value="investigating">Investigating</option><option value="reported">ODPC Reported</option><option value="resolved">Resolved</option></select> <button class="btn small ghost" type="submit">Update</button></form>` : "—"}
    </td>
  </tr>`).join("");

  return head(c, "Compliance & ODPC", "compliance", `
<div class="hero">
  <div class="kicker">Kenya Data Protection Act 2019 &amp; ODPC readiness</div>
  <h1>Compliance, retention &amp; privacy</h1>
  <div class="sub">Manage data retention, consent registers, Data Subject Access Requests (DSAR), erasure requests, encryption status, and 72-hour ODPC breach notification tracking.</div>
</div>
${flashBar(opts.flash, opts.error)}
<section class="card">
  <h2>Encryption &amp; consent posture</h2>
  <div class="kv">
    <div><span>Credential encryption (SECRETS_ENCRYPTION_KEY)</span><b>${badge(opts.secretsEncrypted ? "configured" : "not set", opts.secretsEncrypted ? "b-green" : "b-orange")}</b></div>
    <div><span>Archive encryption (ARCHIVE_ENCRYPTION_KEY)</span><b>${badge(opts.archiveEncrypted ? "configured" : "not set", opts.archiveEncrypted ? "b-green" : "b-orange")}</b></div>
    <div><span>Backup encryption (BACKUP_ENCRYPTION_KEY)</span><b>${badge(opts.backupEncrypted ? "configured" : "not set", opts.backupEncrypted ? "b-green" : "b-orange")}</b></div>
    <div><span>Contacts opted in</span><b>${opts.optedInCount}</b></div>
    <div><span>Opt-outs / unsubscribed</span><b>${opts.unsubscribedCount}</b></div>
  </div>
</section>
<div class="grid2" style="gap:16px">
  <section class="card">
    <h2>Data retention policy</h2>
    <form method="post" action="/compliance/retention">
      ${csrf(c)}
      <label>Retention period (days before completed records are eligible for encrypted archive)</label>
      <input type="number" name="retention_days" min="30" max="3650" value="${esc(opts.retentionDays)}">
      <button class="btn" type="submit" style="margin-top:10px">Save retention policy</button>
    </form>
  </section>
  <section class="card">
    <h2>Data subject rights (DSAR &amp; erasure)</h2>
    <form method="get" action="/compliance/dsar" class="formrow" style="gap:8px;margin-bottom:12px">
      <input type="email" name="email" required placeholder="subject@example.org">
      <button class="btn small" type="submit">Export DSAR JSON</button>
    </form>
    <form method="post" action="/compliance/erase" onsubmit="return confirm('Erase/anonymize personal records for this email? Audit records are retained for legal integrity.')">
      ${csrf(c)}
      <div class="formrow" style="gap:8px">
        <input type="email" name="email" required placeholder="subject@example.org">
        <button class="btn small ghost danger" type="submit">Process erasure</button>
      </div>
    </form>
  </section>
</div>
<section class="card">
  <h2>Log privacy / security incident (72-hour ODPC tracker)</h2>
  <form method="post" action="/compliance/incidents/create">
    ${csrf(c)}
    <div class="formrow" style="gap:10px;flex-wrap:wrap">
      <div style="flex:2;min-width:200px"><label>Incident title</label><input type="text" name="title" required placeholder="Misdirected email attachment"></div>
      <div><label>Severity</label><select name="severity"><option value="low">Low</option><option value="medium">Medium</option><option value="high">High</option><option value="critical">Critical</option></select></div>
      <div style="width:140px"><label>Est. affected</label><input type="number" name="affected_subjects_estimate" min="0" value="1"></div>
    </div>
    <label style="margin-top:8px">Summary</label><textarea name="summary" rows="3" required placeholder="Describe what happened, data involved, and containment steps..."></textarea>
    <button class="btn" type="submit" style="margin-top:10px">Record incident</button>
  </form>
</section>
<section class="card nopad">
  <div class="card-head"><h2>Breach &amp; incident register</h2></div>
  ${incRows ? `<div class="table-scroll"><table><thead><tr><th>Incident</th><th>Severity</th><th>ODPC window</th><th>Status</th><th>Action</th></tr></thead><tbody>${incRows}</tbody></table></div>` : `<div class="empty"><p>No compliance incidents recorded.</p></div>`}
</section>`);
}

// ── 11. Optional Education Communication Pack (/education) ──────────────────

export function educationPage(
  c: Ctx,
  opts: {
    enabled: boolean;
    parentGroupCount: number;
    pendingPayments: number;
    enrolmentCases: number;
    flash?: string;
    error?: string;
  },
): string {
  return head(c, "Education pack", "education", `
<div class="hero">
  <div class="kicker">Optional institutional package</div>
  <h1>School &amp; education communication pack</h1>
  <div class="sub">Purpose-built templates, parent/guardian groups, enrolment tracking, fee notifications (from authorized payment statuses), and academic calendar announcements. ARS communicates alongside your existing school system without replacing it.</div>
</div>
${flashBar(opts.flash, opts.error)}
${!opts.enabled ? `<section class="card">
  <h2>Activate optional Education Communication Pack</h2>
  <p class="small muted">New workspaces stay completely generic. Enabling this pack creates editable departments (Enrolment Office, Finance &amp; Fees, School Administration), case types (Enrolment Application, Parent Enquiry, Fee Notice, Document Request), contact groups (Parents &amp; Guardians, Prospective Applicants, Current Students, Grade 1 Parents), announcement templates, and the Enrolment workflow.</p>
  ${c.user.role === "admin" ? `<form method="post" action="/education/activate">${csrf(c)}<button class="btn" type="submit">Activate Education Pack</button></form>` : `<p class="small muted">Ask an administrator to activate this pack.</p>`}
</section>` : `<section class="card">
  <div class="metric-ribbon">
    <div class="stat"><div class="n">${opts.enrolmentCases}</div><div class="l">Enrolment cases</div></div>
    <div class="stat"><div class="n">${opts.parentGroupCount}</div><div class="l">Contact groups</div></div>
    <div class="stat"><div class="n">${opts.pendingPayments}</div><div class="l">Outstanding fee records</div></div>
  </div>
  <div style="display:flex;gap:10px;flex-wrap:wrap;margin-top:16px">
    <a class="btn" href="/campaigns">Send term / event announcement</a>
    <a class="btn ghost" href="/scheduled">Schedule calendar notice</a>
    <a class="btn ghost" href="/followups">Fee reminders &amp; payment statuses</a>
    <a class="btn ghost" href="/contacts">Manage parent &amp; class groups</a>
    <a class="btn ghost" href="/workflows">Enrolment workflow</a>
  </div>
</section>`}`);
}

// ── 12. Integrations & Extensibility (/integrations) ────────────────────────

export function integrationsPage(
  c: Ctx,
  opts: {
    webhooks: OutboundWebhookRow[];
    webhookLogs: Array<{ id: number; webhook_name: string; event_name: string; status_code: number | null; success: number; error: string; at: string }>;
    apiKeys: Array<{ id: number; name: string; key_prefix: string; scopes_json: string; created_by: string; last_used_at: string | null; revoked_at: string | null; created_at: string }>;
    extraMailboxes: ExtraMailboxRow[];
    newRawKey?: string | null;
    flash?: string;
    error?: string;
  },
): string {
  const connectorCards = INTEGRATION_REGISTRY.map((conn) => `<div class="card" style="padding:14px 16px">
    <div style="display:flex;justify-content:space-between;align-items:center"><b>${esc(conn.name)}</b>${badge(conn.status === "active" ? "Available" : conn.status === "ready_export" ? "Ready" : "Roadmap", conn.status === "active" ? "b-green" : conn.status === "ready_export" ? "b-blue" : "b-gray")}</div>
    <p class="small muted" style="margin:6px 0">${esc(conn.description)}</p>
    <div class="small">${conn.capabilities.map((cap) => badge(cap, "b-gray")).join(" ")}</div>
  </div>`).join("");

  return head(c, "Integrations & API", "integrations", `
<div class="hero">
  <div class="kicker">Extensible architecture</div>
  <h1>Integrations, multiple inboxes &amp; API</h1>
  <div class="sub">Connect additional institutional Gmail accounts, subscribe external systems via signed webhooks, and issue scoped REST API keys.</div>
</div>
${flashBar(opts.flash, opts.error)}
${opts.newRawKey ? `<div class="card" role="status" style="border-left:4px solid var(--green,#027a48)"><b>Copy your new API key now — it will not be shown again:</b><p class="mono" style="font-size:16px;margin:8px 0">${esc(opts.newRawKey)}</p></div>` : ""}
<section class="card">
  <h2>Additional institutional Gmail inboxes (${opts.extraMailboxes.length})</h2>
  <p class="small muted">Manage secondary Gmail accounts alongside your primary mailbox configured under <a href="/settings#connections">Settings → Connections</a>.</p>
  <form method="post" action="/integrations/mailboxes/save" class="formrow" style="gap:8px;flex-wrap:wrap;align-items:end;margin-bottom:12px">
    ${csrf(c)}
    <div style="min-width:150px"><label>Label</label><input type="text" name="label" required placeholder="Finance Inbox"></div>
    <div style="min-width:190px"><label>Gmail address</label><input type="email" name="address" required placeholder="finance@institution.org"></div>
    <div style="min-width:160px"><label>OAuth Client ID (optional)</label><input type="text" name="client_id" placeholder="apps.googleusercontent.com"></div>
    <button class="btn small" type="submit">Add inbox</button>
  </form>
  ${opts.extraMailboxes.length ? `<div class="table-scroll"><table><thead><tr><th>Label</th><th>Address</th><th>Status</th><th>Actions</th></tr></thead><tbody>
    ${opts.extraMailboxes.map((m) => `<tr><td><b>${esc(m.label)}</b></td><td class="mono small">${esc(m.address)}</td><td>${badge(m.disabled ? "paused" : m.lifecycle_state, m.disabled ? "b-orange" : statusTone(m.lifecycle_state))}</td><td class="nowrap">
      <form method="post" action="/integrations/mailboxes/${m.id}/toggle" class="inline">${csrf(c)}<input type="hidden" name="disabled" value="${m.disabled ? "0" : "1"}"><button class="btn small ghost" type="submit">${m.disabled ? "Resume" : "Pause"}</button></form>
      <form method="post" action="/integrations/mailboxes/${m.id}/delete" class="inline">${csrf(c)}<button class="btn small ghost danger" type="submit">Disconnect</button></form>
    </td></tr>`).join("")}
  </tbody></table></div>` : `<p class="small muted">No secondary inboxes added yet.</p>`}
</section>
<div class="grid2" style="gap:16px">
  <section class="card">
    <h2>REST API v1 keys</h2>
    <p class="small muted">Endpoints: <code>GET /api/v1/cases</code>, <code>GET/POST /api/v1/contacts</code>, <code>GET/POST /api/v1/scheduled</code>, <code>GET/POST /api/v1/payments</code>, <code>GET /api/v1/analytics</code>, <code>GET /api/v1/status</code>.</p>
    <form method="post" action="/integrations/api-keys/create" class="formrow" style="gap:8px;margin-bottom:12px">
      ${csrf(c)}<input type="text" name="name" required placeholder="School ERP sync key"><select name="scope"><option value="read,write">Read &amp; write</option><option value="read">Read only</option></select><button class="btn small" type="submit">Generate key</button>
    </form>
    ${opts.apiKeys.map((k) => `<div class="small" style="display:flex;justify-content:space-between;align-items:center;padding:6px 0;border-bottom:1px solid var(--line)"><span><b>${esc(k.name)}</b> <code class="muted">${esc(k.key_prefix)}…</code> ${k.revoked_at ? badge("revoked", "b-red") : badge("active", "b-green")}</span>${!k.revoked_at ? `<form method="post" action="/integrations/api-keys/${k.id}/revoke" class="inline">${csrf(c)}<button class="btn small ghost danger" type="submit">Revoke</button></form>` : ""}</div>`).join("") || `<p class="small muted">No API keys created.</p>`}
  </section>
  <section class="card">
    <h2>Outbound webhooks</h2>
    <form method="post" action="/integrations/webhooks/create" style="margin-bottom:12px">
      ${csrf(c)}
      <input type="text" name="name" required placeholder="External CRM hook">
      <input type="url" name="target_url" required placeholder="https://example.org/webhooks/ars" style="margin-top:6px">
      <select name="events" style="margin-top:6px"><option value="*">All events</option>${WEBHOOK_EVENTS.map((ev) => `<option value="${ev}">${ev}</option>`).join("")}</select>
      <button class="btn small" type="submit" style="margin-top:8px">Add webhook</button>
    </form>
    ${opts.webhooks.map((w) => `<div class="small" style="display:flex;justify-content:space-between;align-items:center;padding:6px 0;border-bottom:1px solid var(--line)"><span><b>${esc(w.name)}</b><br><span class="muted mono">${esc(w.target_url)}</span></span><form method="post" action="/integrations/webhooks/${w.id}/delete" class="inline">${csrf(c)}<button class="btn small ghost danger" type="submit">Delete</button></form></div>`).join("") || `<p class="small muted">No outbound webhooks configured.</p>`}
  </section>
</div>
<section class="card">
  <h2>Connector registry</h2>
  <div class="grid2" style="gap:12px">${connectorCards}</div>
</section>`);
}

// ── 13. System Status & Operational Controls (/status) ──────────────────────

export function statusPage(
  c: Ctx,
  opts: {
    paused: boolean;
    mailboxState: string;
    lastSyncAt: string | null;
    lastSyncError: string;
    rateUsage: { lastHour: number; lastDay: number };
    limits: { hourly: number; daily: number; bulkPerCampaign: number };
    jobs: Array<{ id: number; job_type: string; status: string; attempts: number; max_attempts: number; last_error: string; updated_at: string }>;
    pendingScheduled: number;
    deadLetters: number;
    flash?: string;
    error?: string;
  },
): string {
  return head(c, "System status", "status", `
<div class="hero">
  <div class="kicker">Reliability &amp; operational controls</div>
  <h1>System status &amp; safeguards</h1>
  <div class="sub">Monitor synchronization health, rate-limit budgets, background job queues, and pause automated sending instantly without disconnecting Gmail.</div>
</div>
${flashBar(opts.flash, opts.error)}
<section class="card" style="border-left:4px solid ${opts.paused ? "var(--orange)" : "var(--green,#027a48)"}">
  <div class="row" style="justify-content:space-between;align-items:center;flex-wrap:wrap;gap:12px">
    <div>
      <h2 style="margin:0">Automated sending: ${opts.paused ? badge("PAUSED", "b-orange") : badge("ACTIVE", "b-green")}</h2>
      <p class="small muted" style="margin:4px 0 0">Pausing halts all automated sends (pipeline auto-reply, scheduled sends, follow-up rules, bulk campaigns) while keeping Gmail connected and receiving mail.</p>
    </div>
    ${c.user.role === "admin" ? `<form method="post" action="/ops-status/automation-pause">${csrf(c)}<input type="hidden" name="paused" value="${opts.paused ? "0" : "1"}"><button class="btn ${opts.paused ? "" : "ghost danger"}" type="submit">${opts.paused ? "Resume automated sending" : "Pause all automated sending"}</button></form>` : ""}
  </div>
</section>
<section class="card">
  <div class="metric-ribbon">
    <div class="stat"><div class="n">${esc(opts.mailboxState)}</div><div class="l">Primary mailbox</div><div class="context">${opts.lastSyncAt ? esc(fmtDate(opts.lastSyncAt)) : "No sync yet"}</div></div>
    <div class="stat"><div class="n">${opts.rateUsage.lastHour}/${opts.limits.hourly}</div><div class="l">Hourly send quota</div></div>
    <div class="stat"><div class="n">${opts.rateUsage.lastDay}/${opts.limits.daily}</div><div class="l">Daily send quota</div></div>
    <div class="stat"><div class="n">${opts.pendingScheduled}</div><div class="l">Scheduled queue</div></div>
    <div class="stat"><div class="n">${opts.deadLetters}</div><div class="l">Dead-letter mail</div></div>
  </div>
</section>
${c.user.role === "admin" ? `<section class="card">
  <h2>Sending rate limits</h2>
  <form method="post" action="/ops-status/limits" class="formrow" style="gap:10px;align-items:end;flex-wrap:wrap">
    ${csrf(c)}
    <div><label>Hourly limit</label><input type="number" name="hourly_send_limit" min="1" max="5000" value="${opts.limits.hourly}"></div>
    <div><label>Daily limit</label><input type="number" name="daily_send_limit" min="1" max="20000" value="${opts.limits.daily}"></div>
    <div><label>Bulk per campaign</label><input type="number" name="bulk_send_limit" min="1" max="10000" value="${opts.limits.bulkPerCampaign}"></div>
    <button class="btn small" type="submit">Update limits</button>
  </form>
</section>` : ""}
<section class="card nopad">
  <div class="card-head"><h2>Background processing queue &amp; dead-letter jobs</h2></div>
  ${opts.jobs.length ? `<div class="table-scroll"><table><thead><tr><th>Job</th><th>Status</th><th>Attempts</th><th>Last error</th><th>Actions</th></tr></thead><tbody>
    ${opts.jobs.map((j) => `<tr>
      <td class="small"><b>#${j.id} ${esc(j.job_type)}</b><br><span class="muted">${esc(fmtDate(j.updated_at))}</span></td>
      <td>${badge(j.status, statusTone(j.status))}</td>
      <td class="small">${j.attempts}/${j.max_attempts}</td>
      <td class="small muted">${esc(j.last_error || "—")}</td>
      <td class="nowrap">
        ${["failed", "dead_letter"].includes(j.status) ? `<form method="post" action="/ops-status/jobs/${j.id}/retry" class="inline">${csrf(c)}<button class="btn small ghost" type="submit">Retry</button></form> ` : ""}
        ${["failed", "dead_letter", "queued"].includes(j.status) ? `<form method="post" action="/ops-status/jobs/${j.id}/discard" class="inline">${csrf(c)}<button class="btn small ghost danger" type="submit">Discard</button></form>` : ""}
      </td>
    </tr>`).join("")}
  </tbody></table></div>` : `<div class="empty"><p>Queue is empty — no pending or failed jobs.</p></div>`}
</section>`);
}

// ── 14. Notification Centre (/notifications) ────────────────────────────────

export function notificationsPage(
  c: Ctx,
  opts: {
    items: Array<{ id: number; applicant_id: number | null; kind: string; message: string; read: number; at: string }>;
    filter: string;
    widgets: string[];
  },
): string {
  const rows = opts.items.map((n) => `<div class="feed-row ${n.read ? "read" : ""}" style="padding:12px 18px;border-bottom:1px solid var(--line);display:flex;gap:12px;align-items:center">
    ${badge(n.kind.replace(/_/g, " "), statusTone(n.kind === "error" || n.kind === "escalation" || n.kind === "sync_stale" ? "failed" : n.kind === "review_needed" ? "pending" : "active"))}
    <span style="flex:1">${esc(n.message)}</span>
    ${n.applicant_id ? `<a class="small" href="/case/${n.applicant_id}">Open case →</a>` : ""}
    <span class="small muted nowrap">${esc(fmtDate(n.at))}</span>
  </div>`).join("");

  return head(c, "Notifications", "notifications", `
<div class="hero"><div class="row"><div style="flex:1">
  <div class="kicker">Activity &amp; alerts</div>
  <h1>Notification centre</h1>
</div><form method="post" action="/notifications/read-all" style="margin:0">${csrf(c)}<button class="btn ghost" type="submit">Mark all read</button></form></div></div>
<section class="card">
  <div style="display:flex;gap:8px;flex-wrap:wrap">
    ${["all", "unread", "error", "escalation", "review_needed", "sync_stale"].map((f) => `<a class="btn small ${opts.filter === f ? "" : "ghost"}" href="/notifications?f=${f}">${esc(f.replace(/_/g, " "))}</a>`).join("")}
  </div>
</section>
<section class="card nopad">${rows || `<div class="empty"><p>No notifications match this filter.</p></div>`}</section>
<section class="card">
  <h2>Customise dashboard widgets</h2>
  <form method="post" action="/preferences/widgets">
    ${csrf(c)}
    <div style="display:flex;gap:14px;flex-wrap:wrap;margin-bottom:12px">
      ${DEFAULT_DASHBOARD_WIDGETS.map((w) => `<label class="small"><input type="checkbox" name="widgets" value="${w}"${opts.widgets.includes(w) ? " checked" : ""}> ${esc(w.replace(/_/g, " "))}</label>`).join("")}
    </div>
    <button class="btn small" type="submit">Save dashboard layout</button>
  </form>
</section>`);
}

// ── 15. Help Centre & Support Tickets (/help) ───────────────────────────────

export function helpPage(
  c: Ctx,
  opts: {
    tickets: Array<{ id: number; subject: string; category: string; priority: string; status: string; operator_note: string; created_at: string }>;
    flash?: string;
    error?: string;
  },
): string {
  return head(c, "Help centre", "help", `
<div class="hero">
  <div class="kicker">Documentation &amp; support</div>
  <h1>Help centre</h1>
  <div class="sub">Guided setup steps, troubleshooting checklists, and direct platform support requests.</div>
</div>
${flashBar(opts.flash, opts.error)}
<div class="grid2" style="gap:16px">
  <section class="card">
    <h2>Guided configuration checklist</h2>
    <ol class="small" style="line-height:1.9">
      <li><a href="/departments">Create departments</a> and assign supervisors</li>
      <li><a href="/routing">Set up routing rules</a> for keywords, senders, and domains</li>
      <li><a href="/knowledge">Upload institutional documents &amp; FAQs</a> to ground AI drafts</li>
      <li><a href="/templates">Customise reply templates</a> and <a href="/contacts">import contacts</a></li>
      <li><a href="/workflows">Configure visual workflows</a> and dry-run test them</li>
      <li><a href="/settings#connections">Connect Gmail via OAuth</a> and verify sync status</li>
      <li><a href="/ops-status">Check sending limits &amp; automation pause control</a></li>
    </ol>
  </section>
  <section class="card">
    <h2>Submit a support request</h2>
    <form method="post" action="/help/tickets/create">
      ${csrf(c)}
      <label>Subject</label><input type="text" name="subject" required placeholder="Need help connecting a second mailbox">
      <div class="formrow" style="gap:8px;margin-top:8px">
        <div style="flex:1"><label>Category</label><select name="category"><option value="general">General</option><option value="gmail">Gmail sync</option><option value="billing">Billing</option><option value="compliance">Compliance</option><option value="bug">Bug report</option></select></div>
        <div style="flex:1"><label>Priority</label><select name="priority"><option value="normal">Normal</option><option value="high">High</option><option value="urgent">Urgent</option></select></div>
      </div>
      <label style="margin-top:8px">Description</label><textarea name="description" rows="4" required placeholder="Describe the issue and what you already tried..."></textarea>
      <button class="btn" type="submit" style="margin-top:10px">Submit ticket</button>
    </form>
  </section>
</div>
<section class="card nopad">
  <div class="card-head"><h2>Your support tickets</h2></div>
  ${opts.tickets.length ? `<div class="table-scroll"><table><thead><tr><th>Ticket</th><th>Category &amp; priority</th><th>Status</th><th>Operator note</th></tr></thead><tbody>
    ${opts.tickets.map((t) => `<tr><td class="small"><b>#${t.id} ${esc(t.subject)}</b><br><span class="muted">${esc(fmtDate(t.created_at))}</span></td><td class="small">${esc(t.category)} · ${badge(t.priority, statusTone(t.priority))}</td><td>${badge(t.status, statusTone(t.status))}</td><td class="small muted">${esc(t.operator_note || "—")}</td></tr>`).join("")}
  </tbody></table></div>` : `<div class="empty"><p>No support tickets submitted yet.</p></div>`}
</section>`);
}

// ── 16. Sender Conversation History (/mail/history) ─────────────────────────

export function senderHistoryPage(
  c: Ctx,
  opts: {
    email: string;
    cases: Array<{ id: number; ref_number: string; full_name: string | null; lifecycle: string; priority: string; created_at: string }>;
    emails: Array<{ id: number; applicant_id: number | null; thread_id: string | null; direction: string; from_addr: string; to_addr: string; subject: string; body: string; at: string; auto: number }>;
  },
): string {
  return head(c, `History — ${opts.email}`, "mail", `
<div class="hero"><div class="row"><div style="flex:1">
  <div class="kicker">Sender correspondence history</div>
  <h1>${esc(opts.email)}</h1>
  <div class="sub">${opts.cases.length} linked case(s) · ${opts.emails.length} message(s)</div>
</div><div><a class="btn ghost" href="/mail">← Back to Mail</a></div></div></div>
<section class="card">
  <h2>Cases</h2>
  ${opts.cases.length ? `<ul>${opts.cases.map((k) => `<li class="small"><a href="/case/${k.id}"><b>${esc(k.ref_number)}</b></a> — ${esc(k.full_name ?? "—")} · ${esc(k.lifecycle.replace(/_/g, " "))} · ${esc(fmtDate(k.created_at))}</li>`).join("")}</ul>` : `<p class="small muted">No cases found for this sender.</p>`}
</section>
<section class="card">
  <h2>Full correspondence timeline</h2>
  ${opts.emails.map((e) => `<div style="padding:12px 0;border-bottom:1px solid var(--line)">
    <div class="small muted">${badge(e.direction === "out" ? (e.auto ? "Sent · auto" : "Sent") : "Received", e.direction === "out" ? "b-purple" : "b-gray")} ${esc(fmtDate(e.at))}</div>
    <h3 style="margin:6px 0 4px">${esc(e.subject || "(no subject)")}</h3>
    <div class="small" style="white-space:pre-wrap">${esc(e.body)}</div>
  </div>`).join("") || `<p class="small muted">No messages recorded for this sender.</p>`}
</section>`);
}

// ── 17. Public Unsubscribe Page (/unsubscribe/:token) ───────────────────────

export function unsubscribePublicPage(opts: { email?: string; confirmed?: boolean; error?: string; token?: string }): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Communication preferences</title>
<style>body{font-family:system-ui,-apple-system,sans-serif;background:#f8fafc;color:#0f172a;margin:0;padding:48px 16px}.card{max-width:480px;margin:0 auto;background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:28px;box-shadow:0 1px 3px rgba(0,0,0,.05)}button{background:#0f766e;color:#fff;border:0;border-radius:8px;padding:10px 18px;font-weight:600;cursor:pointer}</style>
</head><body><div class="card">
${opts.error ? `<h1>Invalid link</h1><p>${esc(opts.error)}</p>` : opts.confirmed
    ? `<h1>You are unsubscribed</h1><p><b>${esc(opts.email)}</b> has been removed from future bulk announcements.</p>`
    : `<h1>Manage email preferences</h1><p>Confirm that you want to unsubscribe <b>${esc(opts.email)}</b> from future bulk announcements.</p><form method="post" action="/unsubscribe/${esc(opts.token ?? "")}"><button type="submit">Confirm unsubscribe</button></form>`}
</div></body></html>`;
}
