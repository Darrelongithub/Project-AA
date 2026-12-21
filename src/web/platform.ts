/**
 * PLATFORM CONSOLE — the installation owner's view of the business.
 *
 * Distinct from an institution's own administration (branding, case types,
 * staff, templates) and reachable only by accounts carrying
 * `is_platform_admin`. It answers the questions a SaaS operator genuinely
 * needs — who are my customers, are they connected, are they paying, are they
 * working, and how do I stop one — without opening the database.
 *
 * Deliberately counts and status, not case content: support investigation of
 * an individual case still happens inside that tenant, through the audited
 * tenant switcher.
 */
import type { Repo } from "../db/repo";
import { ArsRepo } from "../db/ars-repo";
import type { StaffUser } from "../types";
import { layout, fmtDate, type Theme, type Mode } from "./views";
import { platformUsagePanel } from "./platform-usage";
import { billingEnforcementMode } from "../billing/policy";
import { PLAN_PRICE_MONTHLY_LABEL, SUBSCRIPTION_PLAN, minorAmountLabel } from "../billing/plans";

const esc = (value: unknown): string => String(value ?? "").replace(/[&<>"']/g, (ch) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
}[ch]!));

const relative = (iso: string | null): string => {
  if (!iso) return "never";
  const at = new Date(iso).getTime();
  if (!Number.isFinite(at)) return "never";
  const mins = Math.round((Date.now() - at) / 60_000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.round(mins / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.round(hours / 24)} d ago`;
};

export interface PlatformPageOptions {
  repo: Repo;
  user: StaffUser;
  csrf: string;
  theme?: Theme;
  mode?: Mode;
  message?: string;
  /** A reset code is shown exactly once, in the response body — never a URL. */
  issued?: { username: string; code: string };
  /** Outcome of an installation-level key change. */
  geminiMessage?: string;
}

export function platformPage(opts: PlatformPageOptions): string {
  const { repo, user, csrf } = opts;
  const organizations = repo.listPlatformOrganizations();
  const mode = billingEnforcementMode(process.env.BILLING_ENFORCEMENT);
  // ONE ROW PER INSTITUTION. There is no installation-wide mailbox: reading a
  // shared `gmail_*` setting here is exactly the head-office shortcut this
  // console is supposed to make impossible.
  const connections = organizations.map((org) => ({
    org,
    status: repo.gmailConnectionStatus(org.id),
  }));
  const connectionsWithError = connections.filter((row) => row.status?.lastError);
  const staleConnections = connections.filter((row) => {
    if (!row.status?.refreshTokenStored || row.status.disabled) return false;
    if (!row.status.lastSyncAt) return true;
    return Date.now() - Date.parse(row.status.lastSyncAt) > 36 * 60 * 60 * 1000;
  });
  // Open holds only: a released/discarded row is history, not an action item.
  const held = repo.listIntakeHolds(200).filter((row) => row.completedAt === null && row.discardedAt === null).slice(0, 50);
  const heldOpen = repo.countOpenIntakeHolds();
  const geminiStored = repo.hasPlatformSecret("gemini_api_key");
  const geminiUsable = repo.hasUsablePlatformSecret("gemini_api_key");
  const groqStored = repo.hasPlatformSecret("groq_api_key");
  const groqUsable = repo.hasUsablePlatformSecret("groq_api_key");
  const cloudVisionStored = repo.hasPlatformSecret("cloud_vision_api_key");
  const cloudVisionUsable = repo.hasUsablePlatformSecret("cloud_vision_api_key");
  const publicOrigin = repo.getSetting("gmail_public_base_url", "").trim();
  const platformAdmins = repo.listStaff().filter((s) => Boolean(s.is_platform_admin));

  const badge = (text: string, tone: string): string => `<span class="badge ${tone}">${esc(text)}</span>`;

  const rows = organizations.map((org) => {
    const suspended = Boolean(org.suspendedAt);
    const aiPaused = repo.getOrganizationSetting(org.id, "ai_paused", "0") === "1";
    const billingTone = ["active", "trialing"].includes(org.billingStatus) ? "b-green"
      : ["payment_failed", "expired"].includes(org.billingStatus) ? "b-red"
        : org.billingStatus === "cancel_at_period_end" ? "b-orange" : "b-gray";
    const chargeLabel = org.agreedAmountMinor !== null && org.agreedCurrency
      ? `${minorAmountLabel(org.agreedCurrency, org.agreedAmountMinor)} / month`
      : PLAN_PRICE_MONTHLY_LABEL;
    const discountBadge = org.planDiscountPercent
      ? ` <span class="badge b-purple">−${org.planDiscountPercent}% operator discount</span>`
      : "";
    const usageLimit = SUBSCRIPTION_PLAN.limits.monthlyCases;
    const usageBadge = org.processedThisMonth >= usageLimit
      ? ` <span class="badge b-red">limit reached</span>`
      : org.processedThisMonth >= Math.ceil(usageLimit * 0.8)
        ? ` <span class="badge b-orange">80% warning</span>` : "";
    return `<tr${suspended ? ' style="opacity:.72"' : ""}>
      <td>
        <b>${esc(org.name)}</b><br>
        <span class="muted small mono">#${org.id} · ${esc(org.refPrefix)}</span>
        ${suspended ? `<br>${badge("suspended", "b-red")} <span class="small muted">${esc(org.suspendedReason ?? "no reason recorded")}</span>` : ""}
        ${aiPaused ? `<br>${badge("AI paused", "b-orange")} <span class="small muted">new AI dispatch blocked; local processing continues</span>` : ""}
      </td>
      <td class="small">${esc(fmtDate(org.createdAt))}<br><span class="muted">${org.activeStaff}/${org.staffTotal} active</span></td>
      <td class="small">${org.cases}<br><span class="muted">${esc(relative(org.lastCaseAt))}</span></td>
      <td class="small">${esc(relative(org.lastEmailAt))}<br><span class="muted mono">${esc(org.inboundAddress || "no inbound address")}</span></td>
      <td>${badge(org.billingStatus.replaceAll("_", " "), billingTone)}<br>
        <span class="small muted">${org.periodEnd ? `paid to ${esc(fmtDate(org.periodEnd))}` : org.trialEndsAt ? `trial ends ${esc(fmtDate(org.trialEndsAt))}` : "—"}</span>
        <br><span class="small">${esc(chargeLabel)}${discountBadge}</span>
        <br><span class="small muted">Processed this month: ${org.processedThisMonth} / ${usageLimit}${usageBadge}</span>
        ${org.lastFailureCode ? `<br><span class="small" style="color:var(--danger,#b42318)">${esc(org.lastFailureCode)}</span>` : ""}
      </td>
      <td class="small">
        ${suspended
      ? `<form method="post" action="/platform/organizations/reactivate" class="inline">${csrfField(csrf)}<input type="hidden" name="organization_id" value="${org.id}"><button class="btn ghost" type="submit">Reactivate</button></form>`
      : `<form method="post" action="/platform/organizations/suspend" class="inline" onsubmit="return confirm('Suspend ${esc(org.name)}? Its staff will be signed out of the product immediately. Data is kept.')">${csrfField(csrf)}<input type="hidden" name="organization_id" value="${org.id}"><input type="text" name="reason" placeholder="Reason" maxlength="200" style="width:110px"><button class="btn ghost danger" type="submit">Suspend</button></form>`}
        <form method="post" action="/platform/reset-code" class="inline" style="margin-top:6px">${csrfField(csrf)}<input type="hidden" name="organization_id" value="${org.id}"><button class="btn ghost" type="submit">Admin reset code</button></form>
        <form method="post" action="/platform/organizations/discount" class="inline" style="margin-top:6px">${csrfField(csrf)}<input type="hidden" name="organization_id" value="${org.id}"><input type="number" name="discount_percent" placeholder="Discount %" min="1" max="90" step="1" aria-label="Discount percent for ${esc(org.name)}" style="width:92px"><button class="btn ghost" type="submit">Set discount</button></form>
        ${org.planDiscountPercent ? `<form method="post" action="/platform/organizations/discount" class="inline" style="margin-top:6px">${csrfField(csrf)}<input type="hidden" name="organization_id" value="${org.id}"><input type="hidden" name="discount_percent" value=""><button class="btn ghost" type="submit">Remove discount</button></form>` : ""}
        ${aiPaused
      ? `<form method="post" action="/platform/organizations/ai-pause" class="inline" style="margin-top:6px">${csrfField(csrf)}<input type="hidden" name="organization_id" value="${org.id}"><input type="hidden" name="ai_paused" value="0"><button class="btn ghost" type="submit">Resume AI</button></form>`
      : `<form method="post" action="/platform/organizations/ai-pause" class="inline" style="margin-top:6px" onsubmit="return confirm('Pause new AI dispatch for ${esc(org.name)}? Existing reservations are retained and local processing continues.')">${csrfField(csrf)}<input type="hidden" name="organization_id" value="${org.id}"><input type="hidden" name="ai_paused" value="1"><button class="btn ghost" type="submit">Pause AI</button></form>`}
      </td>
    </tr>`;
  }).join("");

  const adminRows = platformAdmins.map((admin) => `<li class="small"><b>${esc(admin.username)}</b> — ${esc(admin.display_name)}${admin.organization_id ? ` · tenant #${admin.organization_id}` : ""}
    ${admin.id === user.id ? `<span class="muted">(you)</span>` : `<form method="post" action="/platform/admins/revoke" class="inline">${csrfField(csrf)}<input type="hidden" name="staff_id" value="${admin.id}"><button class="btn ghost danger" type="submit">Revoke</button></form>`}
  </li>`).join("");

  const content = `<div class="platform-page">
    <div class="platform-heading">
      <div><div class="eyebrow">INSTALLATION</div><h1>Platform console</h1></div>
      <div>${badge(`Billing enforcement: ${mode}`, mode === "enforce" ? "b-green" : mode === "observe" ? "b-orange" : "b-gray")}</div>
    </div>
    ${opts.message ? `<div class="card" role="status" style="padding:14px 18px">${esc(opts.message)}</div>` : ""}
    ${opts.issued ? `<div class="card" role="status" style="padding:14px 18px">
      <b>One-time reset code for @${esc(opts.issued.username)}</b>
      <p class="mono" style="font-size:22px;letter-spacing:.14em;margin:8px 0">${esc(opts.issued.code)}</p>
      <p class="small muted">Valid for 30 minutes, single use. Hand it to the institution's administrator out of band; they redeem it at <span class="mono">/reset-password</span>. It is not shown again.</p>
    </div>` : ""}

    ${platformUsagePanel(repo.db)}
    <section class="card nopad" id="institutions">
      <div class="card-head"><h2>Institutions</h2><span class="muted small">${organizations.length} registered</span></div>
      <div style="overflow-x:auto">
        <table>
          <thead><tr><th>Institution</th><th>Created · staff</th><th>Cases</th><th>Last mail · inbox</th><th>Subscription</th><th>Actions</th></tr></thead>
          <tbody>${rows || `<tr><td colspan="6" class="muted">No institutions yet — create the first one below.</td></tr>`}</tbody>
        </table>
      </div>
    </section>

    <section class="card nopad" id="connections">
      <div class="card-head"><h2>Mailbox connections</h2><span class="muted small">One mailbox per institution, never shared</span></div>
      <div style="overflow-x:auto">
        <table>
          <thead><tr><th>Institution</th><th>Mailbox</th><th>State</th><th>Last poll</th><th>Problem</th></tr></thead>
          <tbody>${connections.map(({ org, status }) => {
            const state = !status?.refreshTokenStored
              ? badge(status?.disabled ? "disconnected" : "not connected", "b-gray")
              : status.disabled
                ? badge("disconnected", "b-orange")
                : status.lastError
                  ? badge("failing", "b-red")
                  : badge("connected", "b-green");
            return `<tr>
              <td><b>${esc(org.name)}</b> <span class="muted small mono">#${org.id}</span></td>
              <td class="small mono">${esc(status?.address || "—")}</td>
              <td>${state}</td>
              <td class="small">${esc(relative(status?.lastSyncAt ?? null))}</td>
              <td class="small" style="max-width:320px">${status?.lastError ? `<span style="color:var(--danger,#b42318)">${esc(status.lastError)}</span>` : `<span class="muted">none</span>`}</td>
            </tr>`;
          }).join("") || `<tr><td colspan="5" class="muted">No institutions yet.</td></tr>`}</tbody>
        </table>
      </div>
      ${connectionsWithError.length || staleConnections.length ? `<div class="card" role="alert" style="margin:12px 16px;border-color:#f0b4ae">
        <b>Attention</b>
        <p class="small" style="margin:6px 0 0">${connectionsWithError.length} connection(s) reporting an error${staleConnections.length ? `; ${staleConnections.length} not polled for over 36 hours` : ""}. The institution's own admin sees the same error under Settings → Connections.</p>
      </div>` : ""}
      <p class="small muted" style="margin:10px 16px 16px">Each institution connects and disconnects its own mailbox from its own Settings page. Nothing here grants one institution access to another's mail.</p>
    </section>

    <section class="card nopad" id="held">
      <div class="card-head"><h2>Held mail ${heldOpen ? badge(`${heldOpen} awaiting review`, "b-orange") : badge("none held", "b-gray")}</h2><span class="muted small">Not visible to any institution</span></div>
      <p class="small muted" style="margin:10px 16px 0">Mail that could not be attributed to exactly one institution (no match, or two claiming the same address) is held here. It creates no case and appears in no institution's inbox until you release it.</p>
      ${held.length ? `<div style="overflow-x:auto;margin-top:10px"><table>
        <thead><tr><th>Received</th><th>From · subject</th><th>Why held</th><th>Release to / discard</th></tr></thead>
        <tbody>${held.map((row) => `<tr>
          <td class="small">${esc(fmtDate(row.heldAt))}<br><span class="muted small">${esc(row.provider)}</span></td>
          <td class="small"><span class="mono">${esc(row.envelopeFrom)}</span><br>${esc(row.subject || "(no subject)")}</td>
          <td class="small">${esc(row.reason)}${row.deliveredTo ? `<br><span class="muted mono">${esc(row.deliveredTo)}</span>` : ""}</td>
          <td class="small">
            <form method="post" action="/platform/held/release" class="inline">
              ${csrfField(csrf)}<input type="hidden" name="hold_id" value="${row.id}">
              <select name="organization_id">${organizations.map((org) => `<option value="${org.id}">${esc(org.name)}</option>`).join("")}</select>
              <button class="btn ghost" type="submit">Release</button>
            </form>
            <form method="post" action="/platform/held/discard" class="inline" onsubmit="return confirm('Discard this held message? It will never be processed.')">
              ${csrfField(csrf)}<input type="hidden" name="hold_id" value="${row.id}">
              <button class="btn ghost danger" type="submit">Discard</button>
            </form>
          </td>
        </tr>`).join("")}</tbody>
      </table></div>` : `<div class="empty"><p>Nothing is held. Every fetched message was attributable to exactly one institution.</p></div>`}
    </section>

    <section class="card" id="installation">
      <div class="card-head"><h2>Installation settings</h2><span class="muted small">Platform capability only</span></div>
      <dl class="kv">
        <div><dt>Document AI (Gemini)</dt><dd>${geminiUsable ? badge("credential saved", "b-gray") : geminiStored ? badge("stored · encryption required — not usable", "b-orange") : badge("OCR only", "b-gray")}
          <div class="small muted">One credential serves every institution. Tenant admins cannot see or change it. Saving a credential never makes a provider probe call; AI traffic requires a separate approved, bounded runtime policy. Active models are pinned per task in server-owned <span class="mono">AI_RUNTIME_POLICY_JSON</span>; this credential form does not select or change them. See <span class="mono">docs/ai-runtime-contract.md</span> in the repository.</div>
          ${repo.getSetting("gemini_last_error", "").trim() ? `<div class="small" style="color:var(--danger,#b42318)">Last recorded provider error: ${esc(repo.getSetting("gemini_last_error", ""))}</div>` : ""}
          ${opts.geminiMessage ? `<div class="small">${esc(opts.geminiMessage)}</div>` : ""}
          <form method="post" action="/platform/gemini" class="inline" style="margin-top:8px">
            ${csrfField(csrf)}
            <input type="password" name="gemini_api_key" placeholder="new key (blank keeps current)" autocomplete="new-password" maxlength="200">
            <button class="btn ghost" type="submit">Save credential</button>
          </form>
        </dd></div>
        <div><dt>Groq API</dt><dd>${groqUsable ? badge("credential saved", "b-gray") : groqStored ? badge("stored · encryption required — not usable", "b-orange") : badge("not set", "b-gray")}
          <div class="small muted">One platform-managed credential. Saving it never probes Groq or authorizes spend. Only the server-owned <span class="mono">AI_RUNTIME_POLICY_JSON</span> can approve exact models, task routes, budgets and dated data-processing terms.</div>
          <form method="post" action="/platform/groq" class="inline" style="margin-top:8px">
            ${csrfField(csrf)}
            <input type="password" name="groq_api_key" placeholder="new key (blank keeps current)" autocomplete="new-password" maxlength="200">
            <button class="btn ghost" type="submit">Save credential</button>
          </form>
        </dd></div>
        <div><dt>Cloud Vision OCR</dt><dd>${cloudVisionUsable ? badge("credential saved", "b-gray") : cloudVisionStored ? badge("stored · encryption required — not usable", "b-orange") : badge("not set", "b-gray")}
          <div class="small muted">Optional OCR fallback for documents local reading cannot read. Off by default; each workspace must separately opt in and acknowledge data sharing under AI usage. Usage is free-allowance only (paid usage disabled until a funding policy is approved), tracked separately from AI credits, with no markup. Saving never probes the provider.</div>
          <form method="post" action="/platform/cloud-vision" class="inline" style="margin-top:8px">
            ${csrfField(csrf)}
            <input type="password" name="cloud_vision_api_key" placeholder="new key (blank keeps current)" autocomplete="new-password" maxlength="200">
            <button class="btn ghost" type="submit">Save credential</button>
          </form>
        </dd></div>
        <div><dt>Public origin (OAuth callbacks)</dt><dd>
          <form method="post" action="/platform/public-origin" class="inline">
            ${csrfField(csrf)}
            <input type="url" name="public_origin" value="${esc(publicOrigin)}" placeholder="https://console.example.org" maxlength="200">
            <button class="btn ghost" type="submit">Save</button>
          </form>
          <div class="small muted mono">${esc(publicOrigin || "currently derived from the request Host header")}</div>
          <div class="small muted">Every institution's OAuth redirect ends at this origin, so it is platform-managed, not tenant-managed.</div>
        </dd></div>
        <div><dt>Platform administrators</dt><dd>
          <ul style="margin:0 0 8px 18px">${adminRows || `<li class="small muted">none</li>`}</ul>
          <form method="post" action="/platform/admins/grant" class="inline">${csrfField(csrf)}
            <input type="text" name="username" placeholder="existing username" maxlength="32">
            <button class="btn ghost" type="submit">Grant platform admin</button>
          </form>
          <div class="small muted">Granted accounts can provision and suspend every institution. Tenant admins cannot grant this.</div>
        </dd></div>
      </dl>
    </section>

    <section class="card nopad" id="support-tickets">
      <div class="card-head"><h2>Support tickets</h2><span class="muted small">Tenant help requests</span></div>
      <div style="overflow-x:auto">
        <table>
          <thead><tr><th>ID</th><th>Org</th><th>Subject</th><th>Priority</th><th>Status</th><th>Action</th></tr></thead>
          <tbody>${new ArsRepo(repo).listSupportTickets(undefined).slice(0, 25).map((t) => `<tr>
            <td class="mono small">#${t.id}</td>
            <td class="small">#${t.organization_id}</td>
            <td><b>${esc(t.subject)}</b><div class="small muted">${esc(t.submitted_by)} · ${esc(t.category)}</div></td>
            <td class="small">${esc(t.priority)}</td>
            <td>${badge(t.status, t.status === "resolved" || t.status === "closed" ? "b-green" : "b-orange")}</td>
            <td><form method="post" action="/platform/tickets/${t.id}/update" class="inline">${csrfField(csrf)}
              <select name="status" style="width:auto"><option value="in_progress"${t.status === "in_progress" ? " selected" : ""}>in_progress</option><option value="resolved"${t.status === "resolved" ? " selected" : ""}>resolved</option><option value="closed"${t.status === "closed" ? " selected" : ""}>closed</option></select>
              <button class="btn ghost small" type="submit">Update</button>
            </form></td>
          </tr>`).join("") || `<tr><td colspan="6" class="muted">No support tickets.</td></tr>`}</tbody>
        </table>
      </div>
    </section>

    <section class="card">
      <div class="card-head"><h2>Provision an institution</h2></div>
      <p class="small muted">Creates the institution, its starter reply templates, an ingest key, and one administrator. The administrator sets their own password with the one-time code shown after creation.</p>
      <form method="post" action="/platform/organizations/create">
        ${csrfField(csrf)}
        <div class="grid2">
          <label>Institution name<input type="text" name="name" required minlength="2" maxlength="120"></label>
          <label>Reference prefix (1–8 letters)<input type="text" name="ref_prefix" required pattern="[A-Za-z]{1,8}" maxlength="8"></label>
          <label>Administrator username<input type="text" name="admin_username" required pattern="[A-Za-z0-9._-]{2,32}" maxlength="32"></label>
          <label>Administrator full name<input type="text" name="admin_display_name" required minlength="2" maxlength="80"></label>
        </div>
        <button class="btn" type="submit">Create institution</button>
      </form>
    </section>
  </div>
  <style>
    .platform-page{max-width:1220px}
    .platform-heading{display:flex;align-items:center;justify-content:space-between;gap:18px;margin-bottom:22px}
    .platform-heading h1{margin:4px 0}
    .platform-heading .eyebrow{font-size:10px;font-weight:800;letter-spacing:.12em;color:var(--muted)}
    .platform-page .grid2{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:14px;margin-bottom:14px}
    .platform-page label{display:flex;flex-direction:column;gap:6px;font-size:12px;font-weight:600}
    .platform-page .inline form{display:inline}
  </style>`;

  return layout({
    title: "Platform console",
    content,
    user,
    csrf,
    theme: opts.theme,
    mode: opts.mode,
    active: "platform",
    institution: "Project AA",
  });
}

function csrfField(csrf: string): string {
  return `<input type="hidden" name="_csrf" value="${esc(csrf)}">`;
}

/**
 * Shown to a signed-in member of a suspended institution. It explains the
 * state without leaking billing detail, and offers the only two things that
 * still work: sign out, or contact the platform operator.
 */
export function suspendedPage(institution: string, reason: string | null, theme?: Theme, csrf = "", mode?: Mode): string {
  return layout({
    title: `Workspace suspended | ${institution}`,
    institution,
    publicPage: true,
    theme,
    mode,
    content: `<div class="loginbox card">
      <div class="brand-lockup"><span>Project</span><b>ARS</b></div>
      <h1>This workspace is suspended</h1>
      <p>Access to <b>${esc(institution)}</b> has been paused by the platform operator. Your data is retained.</p>
      ${reason ? `<p class="small muted">Reason recorded: ${esc(reason)}</p>` : ""}
      <p class="small muted">Contact your platform operator to restore access, or sign out below.</p>
      <form method="post" action="/logout"><input type="hidden" name="_csrf" value="${esc(csrf)}"><button class="btn ghost" type="submit">Sign out</button></form>
    </div>`,
  });
}
