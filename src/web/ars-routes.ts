/**
 * Express route module for the full ARS feature suite:
 *   /scheduled, /followups, /departments, /routing, /contacts, /campaigns,
 *   /knowledge, /workflows, /analytics (+ CSV & PDF), /compliance (+ DSAR),
 *   /education, /integrations, /status, /notifications, /help, /mail/history,
 *   /mail/views/*, /admin/security/sessions/revoke, /unsubscribe/:token,
 *   /preferences/widgets, /platform/tickets/*, and REST API v1 (/api/v1/*).
 */
import * as crypto from "node:crypto";
import type { Express, NextFunction, Request, Response } from "express";
import PDFDocument from "pdfkit";
import type { Repo } from "../db/repo";
import { ArsRepo } from "../db/ars-repo";
import type { Ctx } from "./pages";
import {
  analyticsPage, campaignsPage, compliancePage, contactDetailPage, contactsPage,
  departmentsPage, educationPage, followupsPage, helpPage, integrationsPage,
  knowledgeDocVersionsPage, knowledgePage, notificationsPage, routingPage,
  scheduledEmailsPage, senderHistoryPage, statusPage, unsubscribePublicPage, workflowsPage,
} from "./ars-pages";
import { csrfCheck, requireLogin, requirePlatformAdmin, requireRole } from "./auth";
import { buildCalendarIcs, localDateTimeToUtcIso, normalizeTimeZone, type RecurrenceKind } from "../scheduling";
import { csvCellSafe, normalizeEmail, parseContactsCsv } from "../contacts/csv";
import { extractKnowledgeFileText, MAX_KB_UPLOAD_BYTES, validateSafeExternalUrl } from "../knowledge";
import { executeWorkflowSteps, parseWorkflowSteps, WORKFLOW_TEMPLATES, type WorkflowTriggerEvent } from "../workflows/engine";
import { activateEducationPack, isEducationPackEnabled } from "../packs/education";
import { generateApiKey, hashApiKey, verifyUnsubscribeToken } from "../integrations/registry";
import { isAutomationPaused, sendLimitsForOrg, sendUsageCounts, setAutomationPaused } from "../ops/automation-controls";
import { secretsEncryptionAvailable } from "../util/secretbox";
import { organizationName } from "../branding";

export interface ArsRouteDeps {
  repo: Repo;
  buildCtx: (req: Request) => Ctx;
  organizationId: (req: Request) => number;
}

/** Minimal safe multipart/form-data parser for KB uploads (zero external deps, 10 MB cap). */
function parseMultipart(req: Request, maxBytes = MAX_KB_UPLOAD_BYTES + 256_000): Promise<{ fields: Record<string, string>; file?: { filename: string; mime: string; buffer: Buffer } }> {
  return new Promise((resolve, reject) => {
    const contentType = String(req.headers["content-type"] ?? "");
    const m = contentType.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
    if (!m) return resolve({ fields: {} });
    const boundary = `--${m[1] || m[2]}`;
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("Upload exceeds maximum allowed size (10 MB)"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("error", reject);
    req.on("end", () => {
      const buf = Buffer.concat(chunks);
      const delim = Buffer.from(boundary);
      const fields: Record<string, string> = {};
      let file: { filename: string; mime: string; buffer: Buffer } | undefined;
      let start = buf.indexOf(delim);
      while (start !== -1) {
        start += delim.length;
        if (buf.subarray(start, start + 2).toString() === "--") break;
        if (buf.subarray(start, start + 2).toString() === "\r\n") start += 2;
        const next = buf.indexOf(delim, start);
        if (next === -1) break;
        let part = buf.subarray(start, next);
        if (part.subarray(part.length - 2).toString() === "\r\n") part = part.subarray(0, part.length - 2);
        const hdrEnd = part.indexOf("\r\n\r\n");
        if (hdrEnd === -1) { start = next; continue; }
        const header = part.subarray(0, hdrEnd).toString("utf8");
        const body = part.subarray(hdrEnd + 4);
        const nameMatch = header.match(/name="([^"]+)"/i);
        const fnMatch = header.match(/filename="([^"]*)"/i);
        if (nameMatch) {
          if (fnMatch && fnMatch[1]) {
            const mimeMatch = header.match(/content-type:\s*([^\r\n;]+)/i);
            file = {
              filename: fnMatch[1].replace(/[^\w.\- ]/g, "_").slice(0, 120),
              mime: (mimeMatch?.[1] ?? "application/octet-stream").trim(),
              buffer: body,
            };
          } else {
            fields[nameMatch[1]] = body.toString("utf8");
          }
        }
        start = next;
      }
      resolve({ fields, file });
    });
  });
}

function sendCsv(res: Response, filename: string, headers: string[], rows: unknown[][]): void {
  const escCell = (v: unknown) => {
    const s = csvCellSafe(v);
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const body = [headers.map(escCell).join(","), ...rows.map((r) => r.map(escCell).join(","))].join("\r\n") + "\r\n";
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  res.send(body);
}

export function mountArsRoutes(app: Express, deps: ArsRouteDeps): ArsRepo {
  const { repo, buildCtx, organizationId } = deps;
  const ars = new ArsRepo(repo);

  const orgTimezone = (orgId: number) =>
    normalizeTimeZone((repo.db.prepare("SELECT timezone FROM organizations WHERE id = ?").get(orgId) as { timezone?: string | null } | undefined)?.timezone, "Africa/Nairobi");

  const redir = (res: Response, path: string, msg?: string, err?: string) => {
    const sp = new URLSearchParams();
    if (msg) sp.set("msg", msg);
    if (err) sp.set("err", err);
    const qs = sp.toString();
    res.redirect(`${path}${qs ? `?${qs}` : ""}`);
  };

  // ── Saved mail views & sender conversation history (Modules 1 & 17) ───────

  app.post("/mail/views/save", requireLogin, csrfCheck, (req, res) => {
    const orgId = organizationId(req);
    const name = String(req.body.name ?? "").trim();
    if (!name) return redir(res, "/mail", undefined, "View name is required.");
    const query: Record<string, string> = {};
    for (const key of ["f", "q", "category", "status", "priority", "department_id", "assigned_to", "sender", "date_from", "date_to"]) {
      const val = String(req.body[key] ?? "").trim();
      if (val) query[key] = val;
    }
    ars.createSavedView(orgId, req.staff!.id, name, query, req.staff!.role === "admin");
    res.redirect("/mail");
  });

  app.post("/mail/views/delete", requireLogin, csrfCheck, (req, res) => {
    const orgId = organizationId(req);
    ars.deleteSavedView(orgId, req.staff!.id, req.staff!.role === "admin", Number(req.body.id));
    res.redirect("/mail");
  });

  app.get("/mail/history", requireLogin, (req, res) => {
    const orgId = organizationId(req);
    const email = normalizeEmail(String(req.query.email ?? ""));
    if (!email) return res.redirect("/mail");
    const history = ars.contactHistory(orgId, email);
    res.send(senderHistoryPage(buildCtx(req), { email, ...history }));
  });

  // ── Session revocation on Security Console (Module 11) ────────────────────

  app.post("/admin/security/sessions/revoke", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    const orgId = organizationId(req);
    const username = String(req.body.username ?? "").trim();
    if (username) {
      const count = repo.revokeSessionsByUsername(username, orgId);
      repo.audit(null, req.staff!.username, "sessions_revoked", `@${username}: ${count} session(s) terminated`);
    }
    res.redirect("/admin/security");
  });

  // ── Dashboard widget preferences (Module 17) ──────────────────────────────

  app.post("/preferences/widgets", requireLogin, csrfCheck, (req, res) => {
    const raw = req.body.widgets;
    const widgets = Array.isArray(raw) ? raw.map(String) : raw ? [String(raw)] : [];
    ars.saveDashboardWidgets(req.staff!.id, widgets);
    redir(res, "/notifications", "Dashboard widgets updated.");
  });

  // ── Scheduled Email Sending (Module 3) ────────────────────────────────────

  app.get("/scheduled", requireLogin, (req, res) => {
    const orgId = organizationId(req);
    const statusFilter = String(req.query.status ?? "all");
    const editId = Number(req.query.edit ?? 0);
    res.send(scheduledEmailsPage(buildCtx(req), {
      items: ars.listScheduledEmails(orgId, { status: statusFilter, demo: req.staff!.demo }),
      logs: ars.listScheduledLogs(orgId, 40),
      timezone: orgTimezone(orgId),
      statusFilter,
      editItem: editId > 0 ? ars.getScheduledEmail(orgId, editId) ?? null : null,
      templates: repo.listTemplates(orgId),
      flash: req.query.msg ? String(req.query.msg) : undefined,
      error: req.query.err ? String(req.query.err) : undefined,
    }));
  });

  app.post("/scheduled/create", requireLogin, csrfCheck, (req, res) => {
    const orgId = organizationId(req);
    const tz = normalizeTimeZone(String(req.body.timezone ?? ""), orgTimezone(orgId));
    const scheduledFor = localDateTimeToUtcIso(String(req.body.send_date ?? ""), String(req.body.send_time ?? ""), tz);
    if (!scheduledFor) return redir(res, "/scheduled", undefined, "Invalid date or time.");
    const endRaw = String(req.body.recurrence_end_date ?? "").trim();
    const endAt = endRaw ? localDateTimeToUtcIso(endRaw, "23:59", tz) : null;
    const recurrence = (["none","daily","weekly","monthly","quarterly"].includes(String(req.body.recurrence)) ? String(req.body.recurrence) : "none") as RecurrenceKind;
    const saveAs = String(req.body.save_as) === "draft" ? "draft" : "pending";
    const row = ars.createScheduledEmail(orgId, {
      demo: req.staff!.demo,
      created_by: req.staff!.id,
      to_addresses: String(req.body.to_addresses ?? ""),
      cc_addresses: String(req.body.cc_addresses ?? ""),
      subject: String(req.body.subject ?? ""),
      body: String(req.body.body ?? ""),
      template_key: String(req.body.template_key ?? ""),
      timezone: tz,
      scheduled_for: scheduledFor,
      recurrence,
      recurrence_interval: Number(req.body.recurrence_interval ?? 1),
      recurrence_end_at: endAt,
      status: saveAs,
    });
    repo.audit(null, req.staff!.username, "scheduled_email_created", `#${row.id} (${saveAs}) ${row.subject}`);
    redir(res, "/scheduled", saveAs === "draft" ? "Draft saved." : "Email scheduled.");
  });

  app.post("/scheduled/:id/update", requireLogin, csrfCheck, (req, res) => {
    const orgId = organizationId(req);
    const id = Number(req.params.id);
    const tz = normalizeTimeZone(String(req.body.timezone ?? ""), orgTimezone(orgId));
    const scheduledFor = localDateTimeToUtcIso(String(req.body.send_date ?? ""), String(req.body.send_time ?? ""), tz);
    if (!scheduledFor) return redir(res, `/scheduled?edit=${id}`, undefined, "Invalid date or time.");
    const endRaw = String(req.body.recurrence_end_date ?? "").trim();
    const endAt = endRaw ? localDateTimeToUtcIso(endRaw, "23:59", tz) : null;
    const recurrence = (["none","daily","weekly","monthly","quarterly"].includes(String(req.body.recurrence)) ? String(req.body.recurrence) : "none") as RecurrenceKind;
    const saveAs = String(req.body.save_as) === "draft" ? "draft" : "pending";
    ars.updateScheduledEmail(orgId, id, {
      to_addresses: String(req.body.to_addresses ?? ""),
      cc_addresses: String(req.body.cc_addresses ?? ""),
      subject: String(req.body.subject ?? ""),
      body: String(req.body.body ?? ""),
      timezone: tz,
      scheduled_for: scheduledFor,
      recurrence,
      recurrence_interval: Number(req.body.recurrence_interval ?? 1),
      recurrence_end_at: endAt,
      status: saveAs,
    });
    redir(res, "/scheduled", "Scheduled email updated.");
  });

  app.post("/scheduled/:id/cancel", requireLogin, csrfCheck, (req, res) => {
    const orgId = organizationId(req);
    ars.cancelScheduledEmail(orgId, Number(req.params.id));
    redir(res, "/scheduled", "Scheduled email cancelled.");
  });

  app.post("/scheduled/:id/retry", requireLogin, csrfCheck, (req, res) => {
    const orgId = organizationId(req);
    ars.retryScheduledEmail(orgId, Number(req.params.id));
    redir(res, "/scheduled", "Scheduled email requeued for sending.");
  });

  app.get("/scheduled/calendar.ics", requireLogin, (req, res) => {
    const orgId = organizationId(req);
    const scheduled = ars.listScheduledEmails(orgId, { status: "pending" });
    const intakes = repo.db.prepare("SELECT name, deadline FROM intakes WHERE organization_id = ? AND deadline IS NOT NULL AND deadline <> ''").all(orgId) as Array<{ name: string; deadline: string }>;
    const events = [
      ...scheduled.map((s) => ({
        uid: `ars-sched-${orgId}-${s.id}@ars.local`,
        title: `Email: ${s.subject}`,
        description: `Recipients: ${s.to_addresses}`,
        startIso: s.next_run_at || s.scheduled_for,
      })),
      ...intakes.map((i) => ({
        uid: `ars-deadline-${orgId}-${i.name}@ars.local`,
        title: `Deadline: ${i.name}`,
        startIso: `${i.deadline.slice(0, 10)}T09:00:00Z`,
      })),
    ];
    res.setHeader("Content-Type", "text/calendar; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="ars-schedule.ics"');
    res.send(buildCalendarIcs(`${organizationName(repo, orgId)} Schedule`, events));
  });

  // ── Automated Follow-Ups & Reminders (Module 4) ───────────────────────────

  app.get("/followups", requireLogin, (req, res) => {
    const orgId = organizationId(req);
    res.send(followupsPage(buildCtx(req), {
      rules: ars.listFollowupRules(orgId),
      history: ars.listReminderHistory(orgId, 100),
      payments: ars.listPaymentStatuses(orgId),
      flash: req.query.msg ? String(req.query.msg) : undefined,
      error: req.query.err ? String(req.query.err) : undefined,
    }));
  });

  app.post("/followups/rules/create", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    const orgId = organizationId(req);
    const triggerType = String(req.body.trigger_type ?? "unanswered_email");
    const allowedTriggers = ["unanswered_email","incomplete_application","missing_document","payment_due","approaching_deadline","custom_condition"];
    if (!allowedTriggers.includes(triggerType)) return redir(res, "/followups", undefined, "Invalid trigger type.");
    const mode = ["draft","approve","send"].includes(String(req.body.action_mode)) ? String(req.body.action_mode) as "draft" | "approve" | "send" : "draft";
    ars.createFollowupRule(orgId, {
      name: String(req.body.name ?? ""),
      trigger_type: triggerType as "unanswered_email",
      delay_hours: Number(req.body.delay_hours ?? 72),
      subject_template: String(req.body.subject_template ?? ""),
      body_template: String(req.body.body_template ?? ""),
      action_mode: mode,
      stop_on_reply: req.body.stop_on_reply === "1",
      stop_on_complete: req.body.stop_on_complete === "1",
      created_by: req.staff!.id,
    });
    redir(res, "/followups", "Follow-up rule created.");
  });

  app.post("/followups/rules/:id/toggle", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    ars.toggleFollowupRule(organizationId(req), Number(req.params.id), req.body.enabled === "1");
    redir(res, "/followups", "Rule updated.");
  });

  app.post("/followups/rules/:id/delete", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    ars.deleteFollowupRule(organizationId(req), Number(req.params.id));
    redir(res, "/followups", "Rule deleted.");
  });

  app.post("/followups/payments/upsert", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    const orgId = organizationId(req);
    const status = ["unpaid","partial","overdue","paid","waived"].includes(String(req.body.status)) ? String(req.body.status) as "unpaid" : "unpaid";
    ars.upsertPaymentStatus(orgId, {
      reference: String(req.body.reference ?? ""),
      contact_email: String(req.body.contact_email ?? ""),
      contact_name: String(req.body.contact_name ?? ""),
      label: String(req.body.label ?? ""),
      amount_due: Number(req.body.amount_due ?? 0),
      amount_paid: Number(req.body.amount_paid ?? 0),
      currency: String(req.body.currency ?? "KES"),
      due_date: String(req.body.due_date ?? "") || null,
      status,
      source: "manual_authorized",
    });
    redir(res, "/followups", "Payment status recorded.");
  });

  // ── Departments (Modules 5 & 7) ───────────────────────────────────────────

  app.get("/departments", requireLogin, (req, res) => {
    const orgId = organizationId(req);
    const departments = ars.listDepartments(orgId, true);
    const staff = repo.listStaff(orgId) as Array<{ id: number; username: string; display_name: string; role: string; department_id?: number | null; is_supervisor?: number; shared_inbox_access?: number; active: number }>;
    const rawStats = repo.db.prepare(
      `SELECT department_id, COUNT(*) AS total, SUM(CASE WHEN lifecycle <> 'completed' THEN 1 ELSE 0 END) AS open FROM applicants WHERE organization_id = ? AND department_id IS NOT NULL GROUP BY department_id`
    ).all(orgId) as Array<{ department_id: number; total: number; open: number }>;
    const deptStats = new Map(rawStats.map((r) => [r.department_id, { open: r.open, total: r.total }]));
    res.send(departmentsPage(buildCtx(req), {
      departments, staff, deptStats,
      flash: req.query.msg ? String(req.query.msg) : undefined,
      error: req.query.err ? String(req.query.err) : undefined,
    }));
  });

  app.post("/departments/create", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    const orgId = organizationId(req);
    const name = String(req.body.name ?? "").trim();
    if (!name) return redir(res, "/departments", undefined, "Department name is required.");
    ars.createDepartment(orgId, {
      name,
      code: String(req.body.code ?? ""),
      description: String(req.body.description ?? ""),
      email: String(req.body.email ?? ""),
      supervisor_staff_id: Number(req.body.supervisor_staff_id) || null,
    });
    repo.audit(null, req.staff!.username, "department_created", name);
    redir(res, "/departments", "Department created.");
  });

  app.post("/departments/assign-staff", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    const orgId = organizationId(req);
    const deptId = req.body.department_id ? Number(req.body.department_id) : null;
    ars.assignStaffDepartment(orgId, Number(req.body.staff_id), deptId, req.body.is_supervisor === "1", req.body.shared_inbox_access === "1");
    redir(res, "/departments", "Staff department settings updated.");
  });

  app.post("/case/:id/department", requireLogin, csrfCheck, (req, res) => {
    const orgId = organizationId(req);
    const id = Number(req.params.id);
    const deptId = req.body.department_id ? Number(req.body.department_id) : null;
    if (ars.assignCaseDepartment(orgId, id, deptId)) {
      repo.audit(id, req.staff!.username, "department_reassigned", deptId ? `department #${deptId}` : "unassigned");
    }
    res.redirect(`/case/${id}`);
  });

  // ── Intelligent Routing (Module 5) ────────────────────────────────────────

  app.get("/routing", requireLogin, (req, res) => {
    const orgId = organizationId(req);
    res.send(routingPage(buildCtx(req), {
      rules: ars.listRoutingRules(orgId),
      departments: ars.listDepartments(orgId),
      staff: repo.listStaff(orgId),
      flagged: ars.listFlaggedAnalyses(orgId, 40),
      flash: req.query.msg ? String(req.query.msg) : undefined,
      error: req.query.err ? String(req.query.err) : undefined,
    }));
  });

  app.post("/routing/rules/create", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    const orgId = organizationId(req);
    const matchType = String(req.body.match_type ?? "keyword");
    if (!["keyword","sender","domain","category","priority"].includes(matchType)) return redir(res, "/routing", undefined, "Invalid match type.");
    ars.createRoutingRule(orgId, {
      name: String(req.body.name ?? ""),
      match_type: matchType,
      pattern: String(req.body.pattern ?? ""),
      department_id: Number(req.body.department_id) || null,
      assign_to_staff_id: Number(req.body.assign_to_staff_id) || null,
      priority_override: String(req.body.priority_override ?? "") || null,
      escalate_after_hours: Number(req.body.escalate_after_hours) || null,
      position: Number(req.body.position ?? 0),
    });
    redir(res, "/routing", "Routing rule added.");
  });

  app.post("/routing/rules/:id/toggle", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    ars.toggleRoutingRule(organizationId(req), Number(req.params.id), req.body.enabled === "1");
    redir(res, "/routing", "Routing rule updated.");
  });

  app.post("/routing/rules/:id/delete", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    ars.deleteRoutingRule(organizationId(req), Number(req.params.id));
    redir(res, "/routing", "Routing rule deleted.");
  });

  // ── Contacts & Groups (Module 9) ──────────────────────────────────────────

  app.get("/contacts", requireLogin, (req, res) => {
    const orgId = organizationId(req);
    const q = String(req.query.q ?? "").trim();
    const category = String(req.query.category ?? "all");
    const groupId = Number(req.query.group ?? 0) || null;
    res.send(contactsPage(buildCtx(req), {
      contacts: ars.listContacts(orgId, { q: q || undefined, category, groupId: groupId ?? undefined }),
      groups: ars.listContactGroups(orgId),
      duplicates: ars.findDuplicateContactsForOrg(orgId),
      q, category, groupId,
      flash: req.query.msg ? String(req.query.msg) : undefined,
      error: req.query.err ? String(req.query.err) : undefined,
    }));
  });

  app.post("/contacts/create", requireLogin, csrfCheck, (req, res) => {
    const orgId = organizationId(req);
    const email = normalizeEmail(String(req.body.email ?? ""));
    if (!email.includes("@")) return redir(res, "/contacts", undefined, "Valid email address is required.");
    const consent = ["opted_in","neutral","unsubscribed"].includes(String(req.body.consent_status)) ? String(req.body.consent_status) as "neutral" : "neutral";
    const contact = ars.upsertContact(orgId, {
      email,
      full_name: String(req.body.full_name ?? ""),
      phone: String(req.body.phone ?? ""),
      organization_label: String(req.body.organization_label ?? ""),
      category: String(req.body.category ?? "general"),
      consent_status: consent,
    });
    const gid = Number(req.body.group_id);
    if (gid > 0) ars.setContactGroupMember(orgId, gid, contact.id, true);
    redir(res, "/contacts", "Contact saved.");
  });

  app.post("/contacts/groups/create", requireLogin, csrfCheck, (req, res) => {
    const orgId = organizationId(req);
    ars.createContactGroup(orgId, { name: String(req.body.name ?? ""), group_type: String(req.body.group_type ?? "custom") });
    redir(res, "/contacts", "Group created.");
  });

  app.post("/contacts/import", requireLogin, csrfCheck, (req, res) => {
    const orgId = organizationId(req);
    const parsed = parseContactsCsv(String(req.body.csv_text ?? ""));
    if (parsed.rows.length === 0) {
      return redir(res, "/contacts", undefined, parsed.skipped[0]?.reason || "No valid contacts found in CSV.");
    }
    const gid = Number(req.body.group_id) || null;
    const stats = ars.importContacts(orgId, parsed.rows, gid);
    redir(res, "/contacts", `Imported ${stats.imported} new, updated ${stats.updated}, skipped ${parsed.skipped.length}.`);
  });

  app.post("/contacts/merge", requireLogin, csrfCheck, (req, res) => {
    const orgId = organizationId(req);
    ars.mergeContacts(orgId, Number(req.body.keep_id), Number(req.body.remove_id));
    redir(res, "/contacts", "Duplicate contacts merged.");
  });

  app.get("/contacts/export.csv", requireLogin, (req, res) => {
    const orgId = organizationId(req);
    const contacts = ars.listContacts(orgId, { limit: 1000 });
    sendCsv(res, "contacts.csv", ["email","full_name","phone","organization","category","consent_status","custom_fields"],
      contacts.map((ct) => [ct.email, ct.full_name, ct.phone, ct.organization_label, ct.category, ct.consent_status, ct.custom_fields_json]));
  });

  app.get("/contacts/:id", requireLogin, (req, res) => {
    const orgId = organizationId(req);
    const contact = ars.getContact(orgId, Number(req.params.id));
    if (!contact) return res.status(404).send("Contact not found.");
    res.send(contactDetailPage(buildCtx(req), {
      contact,
      groups: ars.contactGroupsForContact(orgId, contact.id),
      allGroups: ars.listContactGroups(orgId),
      history: ars.contactHistory(orgId, contact.email),
      flash: req.query.msg ? String(req.query.msg) : undefined,
    }));
  });

  app.post("/contacts/:id/update", requireLogin, csrfCheck, (req, res) => {
    const orgId = organizationId(req);
    const contact = ars.getContact(orgId, Number(req.params.id));
    if (!contact) return res.status(404).send("Contact not found.");
    let customFields: Record<string, string> = {};
    try { customFields = JSON.parse(String(req.body.custom_fields_json ?? "{}")); } catch { customFields = {}; }
    const consent = ["opted_in","neutral","unsubscribed"].includes(String(req.body.consent_status)) ? String(req.body.consent_status) as "neutral" : "neutral";
    ars.upsertContact(orgId, {
      email: contact.email,
      full_name: String(req.body.full_name ?? ""),
      phone: String(req.body.phone ?? ""),
      organization_label: String(req.body.organization_label ?? ""),
      category: String(req.body.category ?? "general"),
      consent_status: consent,
      custom_fields: customFields,
      notes: String(req.body.notes ?? ""),
    });
    redir(res, `/contacts/${contact.id}`, "Profile updated.");
  });

  app.post("/contacts/:id/group", requireLogin, csrfCheck, (req, res) => {
    const orgId = organizationId(req);
    const id = Number(req.params.id);
    ars.setContactGroupMember(orgId, Number(req.body.group_id), id, req.body.action === "add");
    res.redirect(`/contacts/${id}`);
  });

  // ── Bulk Communication (Module 6) ─────────────────────────────────────────

  app.get("/campaigns", requireLogin, (req, res) => {
    const orgId = organizationId(req);
    const canApprove = req.staff!.role === "admin" || repo.hasPermission(req.staff!.id, "approve_automation");
    res.send(campaignsPage(buildCtx(req), {
      campaigns: ars.listBulkCampaigns(orgId),
      groups: ars.listContactGroups(orgId),
      templates: ars.listCampaignTemplates(orgId),
      unsubscribes: ars.listUnsubscribes(orgId),
      timezone: orgTimezone(orgId),
      limits: sendLimitsForOrg(repo, orgId),
      canApprove,
      flash: req.query.msg ? String(req.query.msg) : undefined,
      error: req.query.err ? String(req.query.err) : undefined,
    }));
  });

  app.post("/campaigns/create", requireLogin, csrfCheck, (req, res) => {
    const orgId = organizationId(req);
    const limits = sendLimitsForOrg(repo, orgId);
    const tz = normalizeTimeZone(String(req.body.timezone ?? ""), orgTimezone(orgId));
    const dateStr = String(req.body.send_date ?? "").trim();
    const scheduledFor = dateStr ? localDateTimeToUtcIso(dateStr, String(req.body.send_time ?? "09:00"), tz) : null;
    const camp = ars.createBulkCampaign(orgId, {
      name: String(req.body.name ?? ""),
      subject: String(req.body.subject ?? ""),
      body: String(req.body.body ?? ""),
      group_id: Number(req.body.group_id) || null,
      segment_category: String(req.body.segment_category ?? ""),
      timezone: tz,
      scheduled_for: scheduledFor,
      send_limit: limits.bulkPerCampaign,
      created_by: req.staff!.id,
      institutionName: organizationName(repo, orgId),
      demo: req.staff!.demo,
    });
    repo.audit(null, req.staff!.username, "bulk_campaign_created", `${camp.name} (${camp.total_recipients} recipients)`);
    redir(res, "/campaigns", `Campaign prepared for ${camp.total_recipients} recipient(s) (${camp.skipped_unsubscribed_count} unsubscribed skipped).`);
  });

  app.post("/campaigns/:id/confirm", requireLogin, csrfCheck, (req, res) => {
    const orgId = organizationId(req);
    const id = Number(req.params.id);
    const camp = ars.getBulkCampaign(orgId, id);
    if (!camp) return redir(res, "/campaigns", undefined, "Campaign not found.");
    if (req.body.confirm_send !== "1") return redir(res, "/campaigns", undefined, "Confirmation checkbox is required.");
    const canApprove = req.staff!.role === "admin" || repo.hasPermission(req.staff!.id, "approve_automation");
    if (camp.requires_confirmation && !canApprove) {
      return res.status(403).send("Approval permission (approve_automation) is required for large bulk campaigns.");
    }
    ars.approveAndConfirmCampaign(orgId, id, req.staff!.username);
    repo.audit(null, req.staff!.username, "bulk_campaign_confirmed", `${camp.name} (#${id})`);
    redir(res, "/campaigns", "Campaign confirmed and queued.");
  });

  app.post("/campaigns/:id/cancel", requireLogin, csrfCheck, (req, res) => {
    ars.cancelBulkCampaign(organizationId(req), Number(req.params.id));
    redir(res, "/campaigns", "Campaign cancelled.");
  });

  app.post("/campaigns/templates/create", requireLogin, csrfCheck, (req, res) => {
    ars.createCampaignTemplate(organizationId(req), {
      name: String(req.body.name ?? ""),
      subject: String(req.body.subject ?? ""),
      body: String(req.body.body ?? ""),
    });
    redir(res, "/campaigns", "Campaign template saved.");
  });

  app.post("/campaigns/unsubscribes/add", requireLogin, csrfCheck, (req, res) => {
    ars.addUnsubscribe(organizationId(req), String(req.body.email ?? ""), String(req.body.reason ?? ""), "staff");
    redir(res, "/campaigns", "Address added to unsubscribe list.");
  });

  app.post("/campaigns/unsubscribes/remove", requireLogin, csrfCheck, (req, res) => {
    ars.removeUnsubscribe(organizationId(req), String(req.body.email ?? ""));
    redir(res, "/campaigns", "Address re-subscribed.");
  });

  // Public signed unsubscribe endpoints
  app.get("/unsubscribe/:token", (req, res) => {
    const parsed = verifyUnsubscribeToken(String(req.params.token));
    if (!parsed) return res.status(400).send(unsubscribePublicPage({ error: "This unsubscribe link is invalid or expired." }));
    res.send(unsubscribePublicPage({ email: parsed.email, token: String(req.params.token) }));
  });

  app.post("/unsubscribe/:token", (req, res) => {
    const parsed = verifyUnsubscribeToken(String(req.params.token));
    if (!parsed) return res.status(400).send(unsubscribePublicPage({ error: "This unsubscribe link is invalid or expired." }));
    ars.addUnsubscribe(parsed.organizationId, parsed.email, "Recipient opted out via link", "link");
    res.send(unsubscribePublicPage({ email: parsed.email, confirmed: true }));
  });

  // ── Knowledge Base (Module 8) ─────────────────────────────────────────────

  app.get("/knowledge", requireLogin, (req, res) => {
    const orgId = organizationId(req);
    const staffDept = req.staff!.role === "admin" ? null : ((req.staff as unknown as { department_id?: number | null }).department_id ?? null);
    const testQuery = String(req.query.test_q ?? "").trim();
    const testResult = testQuery ? ars.retrieveKnowledge(orgId, testQuery, { departmentId: staffDept, limit: 5 }) : null;
    res.send(knowledgePage(buildCtx(req), {
      docs: ars.listKnowledgeDocs(orgId, req.staff!.role === "admin" ? undefined : staffDept),
      faqs: ars.listKnowledgeFaqs(orgId, req.staff!.role === "admin" ? undefined : staffDept),
      gaps: ars.listKnowledgeGaps(orgId),
      departments: ars.listDepartments(orgId),
      testQuery,
      testResult,
      flash: req.query.msg ? String(req.query.msg) : undefined,
      error: req.query.err ? String(req.query.err) : undefined,
    }));
  });

  app.post("/knowledge/docs/upload", requireLogin, requireRole("admin"), async (req, res) => {
    // Parse multipart first if applicable, else standard urlencoded body
    const isMultipart = String(req.headers["content-type"] ?? "").includes("multipart/form-data");
    let fields: Record<string, string> = {};
    let file: { filename: string; mime: string; buffer: Buffer } | undefined;
    if (isMultipart) {
      try {
        const parsed = await parseMultipart(req);
        fields = parsed.fields;
        file = parsed.file;
      } catch (err) {
        return redir(res, "/knowledge", undefined, err instanceof Error ? err.message : "Upload failed");
      }
      // Manual CSRF check after parsing multipart fields
      if (!fields._csrf || fields._csrf !== req.csrfToken) return res.status(403).send("Invalid CSRF token.");
    } else {
      fields = req.body as Record<string, string>;
      if (!fields._csrf || fields._csrf !== req.csrfToken) return res.status(403).send("Invalid CSRF token.");
    }
    const orgId = organizationId(req);
    const title = String(fields.title ?? "").trim();
    const sourceUrl = String(fields.source_url ?? "").trim();
    if (sourceUrl) {
      const urlCheck = validateSafeExternalUrl(sourceUrl);
      if (!urlCheck.ok) return redir(res, "/knowledge", undefined, urlCheck.error || "Unsafe source URL.");
    }
    let contentText = String(fields.content_text ?? "").trim();
    let sourceType: "upload" | "website" | "manual" = sourceUrl ? "website" : "manual";
    let filename = "";
    let mime = "text/plain";
    if (file && file.buffer.length > 0) {
      try {
        contentText = await extractKnowledgeFileText(file.buffer, file.filename, file.mime);
        sourceType = "upload";
        filename = file.filename;
        mime = file.mime;
      } catch (err) {
        return redir(res, "/knowledge", undefined, err instanceof Error ? err.message : "Could not extract document text.");
      }
    }
    if (!title || !contentText) return redir(res, "/knowledge", undefined, "Title and document content (file or pasted text) are required.");
    ars.createKnowledgeDoc(orgId, {
      title,
      category: String(fields.category ?? "general"),
      department_id: Number(fields.department_id) || null,
      source_type: sourceType,
      source_url: sourceUrl,
      filename,
      mime,
      content_text: contentText,
      created_by: req.staff!.username,
    });
    repo.audit(null, req.staff!.username, "kb_doc_created", title);
    redir(res, "/knowledge", "Knowledge document saved (v1).");
  });

  app.get("/knowledge/:id/versions", requireLogin, (req, res) => {
    const orgId = organizationId(req);
    const doc = ars.getKnowledgeDoc(orgId, Number(req.params.id));
    if (!doc) return res.status(404).send("Document not found.");
    res.send(knowledgeDocVersionsPage(buildCtx(req), {
      doc,
      versions: ars.listKnowledgeVersions(orgId, doc.id),
      departments: ars.listDepartments(orgId),
      flash: req.query.msg ? String(req.query.msg) : undefined,
    }));
  });

  app.post("/knowledge/docs/:id/update", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    const orgId = organizationId(req);
    const id = Number(req.params.id);
    const updated = ars.updateKnowledgeDoc(orgId, id, {
      title: String(req.body.title ?? ""),
      category: String(req.body.category ?? "general"),
      department_id: Number(req.body.department_id) || null,
      content_text: String(req.body.content_text ?? ""),
      change_note: String(req.body.change_note ?? ""),
      updated_by: req.staff!.username,
    });
    if (!updated) return res.status(404).send("Document not found.");
    redir(res, `/knowledge/${id}/versions`, `Published version v${updated.version}.`);
  });

  app.post("/knowledge/docs/:id/toggle", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    ars.toggleKnowledgeDoc(organizationId(req), Number(req.params.id), req.body.active === "1");
    redir(res, "/knowledge", "Document status updated.");
  });

  app.post("/knowledge/faqs/create", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    ars.createKnowledgeFaq(organizationId(req), {
      question: String(req.body.question ?? ""),
      answer: String(req.body.answer ?? ""),
      category: String(req.body.category ?? "general"),
      department_id: Number(req.body.department_id) || null,
      keywords: String(req.body.keywords ?? ""),
      updated_by: req.staff!.username,
    });
    redir(res, "/knowledge", "FAQ added.");
  });

  app.post("/knowledge/faqs/:id/delete", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    ars.deleteKnowledgeFaq(organizationId(req), Number(req.params.id));
    redir(res, "/knowledge", "FAQ deleted.");
  });

  app.post("/knowledge/gaps/:id/resolve", requireLogin, csrfCheck, (req, res) => {
    const status = req.body.status === "dismissed" ? "dismissed" : "resolved";
    ars.resolveKnowledgeGap(organizationId(req), Number(req.params.id), status, "", req.staff!.username);
    redir(res, "/knowledge", `Gap marked ${status}.`);
  });

  // ── Visual Workflow Builder (Module 12) ───────────────────────────────────

  app.get("/workflows", requireLogin, (req, res) => {
    const orgId = organizationId(req);
    res.send(workflowsPage(buildCtx(req), {
      workflows: ars.listWorkflows(orgId),
      executions: ars.listWorkflowExecutions(orgId, 40),
      flash: req.query.msg ? String(req.query.msg) : undefined,
      error: req.query.err ? String(req.query.err) : undefined,
    }));
  });

  app.post("/workflows/create", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    const orgId = organizationId(req);
    const steps = parseWorkflowSteps(String(req.body.steps_json ?? "[]"));
    const trigger = String(req.body.trigger_event ?? "email_received") as WorkflowTriggerEvent;
    ars.createWorkflow(orgId, {
      name: String(req.body.name ?? ""),
      description: String(req.body.description ?? ""),
      trigger_event: trigger,
      steps,
      enabled: true,
      created_by: req.staff!.username,
    });
    redir(res, "/workflows", "Workflow created.");
  });

  app.post("/workflows/from-template", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    const orgId = organizationId(req);
    const tpl = WORKFLOW_TEMPLATES.find((t) => t.key === String(req.body.template_key));
    if (!tpl) return redir(res, "/workflows", undefined, "Template not found.");
    ars.createWorkflow(orgId, {
      name: tpl.name,
      description: tpl.description,
      trigger_event: tpl.trigger_event,
      steps: tpl.steps,
      enabled: true,
      template_key: tpl.key,
      created_by: req.staff!.username,
    });
    redir(res, "/workflows", `Workflow "${tpl.name}" created from template.`);
  });

  app.post("/workflows/:id/toggle", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    ars.toggleWorkflow(organizationId(req), Number(req.params.id), req.body.enabled === "1");
    redir(res, "/workflows", "Workflow status updated.");
  });

  app.post("/workflows/:id/delete", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    ars.deleteWorkflow(organizationId(req), Number(req.params.id));
    redir(res, "/workflows", "Workflow deleted.");
  });

  app.post("/workflows/:id/test", requireLogin, csrfCheck, (req, res) => {
    const orgId = organizationId(req);
    const wf = ars.getWorkflow(orgId, Number(req.params.id));
    if (!wf) return redir(res, "/workflows", undefined, "Workflow not found.");
    const steps = parseWorkflowSteps(wf.steps_json);
    const result = executeWorkflowSteps(steps, {
      sender: String(req.body.sender ?? "test@example.org"),
      subject: String(req.body.subject ?? ""),
      body: String(req.body.body ?? ""),
      category: String(req.body.category ?? "general_enquiry"),
      priority: "normal",
      hasAttachments: false,
      language: "en",
      sensitive: req.body.sensitive === "1",
      spam: false,
      confidence: 0.65,
    });
    res.send(workflowsPage(buildCtx(req), {
      workflows: ars.listWorkflows(orgId),
      executions: ars.listWorkflowExecutions(orgId, 40),
      testResult: { workflowName: wf.name, result },
    }));
  });

  // ── Analytics & Reporting (Module 10) ─────────────────────────────────────

  const resolveDateRange = (req: Request) => {
    const to = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.to ?? "")) ? String(req.query.to) : new Date().toISOString().slice(0, 10);
    const from = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.from ?? ""))
      ? String(req.query.from)
      : new Date(Date.now() - 30 * 24 * 3600_000).toISOString().slice(0, 10);
    return { from, to };
  };

  app.get("/analytics", requireLogin, (req, res) => {
    const orgId = organizationId(req);
    const { from, to } = resolveDateRange(req);
    const report = ars.analyticsReport(orgId, from, to, req.staff!.demo);
    res.send(analyticsPage(buildCtx(req), report));
  });

  app.get("/analytics/export.csv", requireLogin, (req, res) => {
    const orgId = organizationId(req);
    const { from, to } = resolveDateRange(req);
    const r = ars.analyticsReport(orgId, from, to, req.staff!.demo);
    sendCsv(res, `analytics-${r.from}-to-${r.to}.csv`, ["metric", "value"], [
      ["from", r.from], ["to", r.to], ["emails_received", r.emailsReceived], ["emails_sent", r.emailsSent],
      ["emails_processed", r.emailsProcessed], ["automated_responses_sent", r.automatedResponsesSent],
      ["automated_drafts_queued", r.automatedDraftsQueued], ["human_handled_emails", r.humanHandledEmails],
      ["avg_response_minutes", r.avgResponseMinutes ?? ""], ["unanswered_enquiries", r.unansweredEnquiries],
      ["automation_effectiveness_pct", r.automationEffectivenessPct],
      ["failed_operations_total", r.failedOperations.total],
      ...r.byDepartment.map((d) => [`dept:${d.name}`, `${d.totalCases} total (${d.openCases} open, ${d.resolvedCases} resolved)`]),
      ...r.byCategory.map((c) => [`category:${c.category}`, `${c.count} (${c.pct}%)`]),
    ]);
  });

  app.get("/analytics/export.pdf", requireLogin, (req, res) => {
    const orgId = organizationId(req);
    const { from, to } = resolveDateRange(req);
    const r = ars.analyticsReport(orgId, from, to, req.staff!.demo);
    const inst = organizationName(repo, orgId);
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="analytics-${r.from}-to-${r.to}.pdf"`);
    const doc = new PDFDocument({ margin: 48 });
    doc.pipe(res);
    doc.fontSize(18).text(`${inst} — Analytics Report`);
    doc.fontSize(10).fillColor("#555").text(`Period: ${r.from} to ${r.to} · Generated: ${new Date().toISOString()}`).moveDown();
    doc.fillColor("#000").fontSize(12).text("Summary Metrics", { underline: true }).moveDown(0.3);
    doc.fontSize(10)
      .text(`Emails received: ${r.emailsReceived}`)
      .text(`Emails sent: ${r.emailsSent}`)
      .text(`Emails processed: ${r.emailsProcessed}`)
      .text(`Automated responses sent: ${r.automatedResponsesSent}`)
      .text(`Automated drafts queued: ${r.automatedDraftsQueued}`)
      .text(`Human-handled emails: ${r.humanHandledEmails}`)
      .text(`Average response time: ${r.avgResponseMinutes === null ? "N/A" : `${r.avgResponseMinutes} min`}`)
      .text(`Unanswered enquiries: ${r.unansweredEnquiries}`)
      .text(`Automation effectiveness: ${r.automationEffectivenessPct}%`)
      .text(`Failed operations: ${r.failedOperations.total}`)
      .moveDown();
    doc.fontSize(12).text("Department Performance", { underline: true }).moveDown(0.3).fontSize(10);
    for (const d of r.byDepartment) doc.text(`${d.name}: ${d.totalCases} total, ${d.openCases} open, ${d.resolvedCases} resolved`);
    doc.moveDown().fontSize(12).text("Category Analytics", { underline: true }).moveDown(0.3).fontSize(10);
    for (const c of r.byCategory) doc.text(`${c.category}: ${c.count} (${c.pct}%)`);
    doc.end();
  });

  // ── Compliance & ODPC Hub (Module 11) ─────────────────────────────────────

  app.get("/compliance", requireLogin, requireRole("admin"), (req, res) => {
    const orgId = organizationId(req);
    const optedInCount = (repo.db.prepare("SELECT COUNT(*) AS n FROM contacts WHERE organization_id = ? AND consent_status = 'opted_in'").get(orgId) as { n: number }).n;
    const unsubscribedCount = ars.listUnsubscribes(orgId).length;
    res.send(compliancePage(buildCtx(req), {
      retentionDays: repo.getOrganizationSetting(orgId, "retention_days", "365"),
      optedInCount,
      unsubscribedCount,
      secretsEncrypted: secretsEncryptionAvailable(),
      archiveEncrypted: Boolean(process.env.ARCHIVE_ENCRYPTION_KEY?.trim()),
      backupEncrypted: Boolean(process.env.BACKUP_ENCRYPTION_KEY?.trim()),
      incidents: ars.listComplianceIncidents(orgId),
      flash: req.query.msg ? String(req.query.msg) : undefined,
      error: req.query.err ? String(req.query.err) : undefined,
    }));
  });

  app.post("/compliance/retention", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    const orgId = organizationId(req);
    const days = Math.min(3650, Math.max(30, Math.floor(Number(req.body.retention_days) || 365)));
    repo.setOrganizationSetting(orgId, "retention_days", String(days));
    repo.audit(null, req.staff!.username, "retention_policy_updated", `${days} days`);
    redir(res, "/compliance", `Retention policy updated to ${days} days.`);
  });

  app.get("/compliance/dsar", requireLogin, requireRole("admin"), (req, res) => {
    const orgId = organizationId(req);
    const email = normalizeEmail(String(req.query.email ?? ""));
    if (!email.includes("@")) return redir(res, "/compliance", undefined, "Enter a valid email for DSAR export.");
    const data = ars.exportDsar(orgId, email);
    repo.audit(null, req.staff!.username, "dsar_exported", `Data subject export for ${email}`);
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="dsar-export.json"`);
    res.send(JSON.stringify(data, null, 2));
  });

  app.post("/compliance/erase", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    const orgId = organizationId(req);
    const email = normalizeEmail(String(req.body.email ?? ""));
    if (!email.includes("@")) return redir(res, "/compliance", undefined, "Enter a valid email address.");
    const result = ars.eraseDataSubject(orgId, email, req.staff!.username);
    redir(res, "/compliance", `Erasure processed: ${result.contactsRemoved} contact(s) removed, ${result.casesAnonymized} case(s) anonymized.`);
  });

  app.post("/compliance/incidents/create", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    const orgId = organizationId(req);
    const sev = ["low","medium","high","critical"].includes(String(req.body.severity)) ? String(req.body.severity) : "medium";
    const id = ars.createComplianceIncident(orgId, {
      title: String(req.body.title ?? ""),
      severity: sev,
      summary: String(req.body.summary ?? ""),
      affected_subjects_estimate: Number(req.body.affected_subjects_estimate ?? 0),
      reported_by: req.staff!.username,
    });
    repo.audit(null, req.staff!.username, "compliance_incident_logged", `#${id} (${sev})`);
    redir(res, "/compliance", "Compliance incident logged with 72-hour ODPC deadline.");
  });

  app.post("/compliance/incidents/:id/status", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    const status = ["open","investigating","reported","resolved"].includes(String(req.body.status)) ? String(req.body.status) : "investigating";
    ars.updateComplianceIncidentStatus(organizationId(req), Number(req.params.id), status, "");
    redir(res, "/compliance", "Incident status updated.");
  });

  // ── Optional Education Communication Pack (Module 13) ─────────────────────

  app.get("/education", requireLogin, (req, res) => {
    const orgId = organizationId(req);
    const enabled = isEducationPackEnabled(repo, orgId);
    const parentGroupCount = ars.listContactGroups(orgId).length;
    const pendingPayments = ars.listPaymentStatuses(orgId).filter((p) => ["unpaid","partial","overdue"].includes(p.status)).length;
    const enrolmentCases = (repo.db.prepare("SELECT COUNT(*) AS n FROM applicants WHERE organization_id = ? AND case_type_code = 'ENROLMENT'").get(orgId) as { n: number }).n;
    res.send(educationPage(buildCtx(req), {
      enabled, parentGroupCount, pendingPayments, enrolmentCases,
      flash: req.query.msg ? String(req.query.msg) : undefined,
      error: req.query.err ? String(req.query.err) : undefined,
    }));
  });

  app.post("/education/activate", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    const orgId = organizationId(req);
    const result = activateEducationPack(repo, ars, orgId, req.staff!.username);
    redir(res, "/education", `Education pack activated (${result.departmentsCreated} depts, ${result.caseTypesCreated} case types, ${result.groupsCreated} groups, ${result.templatesCreated} templates).`);
  });

  // ── Integrations & API Keys (Module 15) ───────────────────────────────────

  const renderIntegrations = (req: Request, res: Response, extra?: { newRawKey?: string | null; flash?: string; error?: string }) => {
    const orgId = organizationId(req);
    res.send(integrationsPage(buildCtx(req), {
      webhooks: ars.listOutboundWebhooks(orgId),
      webhookLogs: ars.listWebhookLogs(orgId, 30),
      apiKeys: ars.listApiKeys(orgId),
      extraMailboxes: ars.listExtraMailboxes(orgId),
      ...extra,
    }));
  };

  app.get("/integrations", requireLogin, requireRole("admin"), (req, res) => {
    renderIntegrations(req, res, {
      flash: req.query.msg ? String(req.query.msg) : undefined,
      error: req.query.err ? String(req.query.err) : undefined,
    });
  });

  app.post("/integrations/mailboxes/save", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    const orgId = organizationId(req);
    ars.saveExtraMailbox(orgId, {
      label: String(req.body.label ?? ""),
      address: String(req.body.address ?? ""),
      client_id: String(req.body.client_id ?? ""),
    });
    repo.audit(null, req.staff!.username, "extra_mailbox_saved", String(req.body.address ?? ""));
    redir(res, "/integrations", "Secondary inbox added.");
  });

  app.post("/integrations/mailboxes/:id/toggle", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    ars.toggleExtraMailbox(organizationId(req), Number(req.params.id), req.body.disabled === "1");
    redir(res, "/integrations", "Mailbox state updated.");
  });

  app.post("/integrations/mailboxes/:id/delete", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    ars.removeExtraMailbox(organizationId(req), Number(req.params.id));
    redir(res, "/integrations", "Secondary inbox removed.");
  });

  app.post("/integrations/api-keys/create", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    const orgId = organizationId(req);
    const { rawKey, prefix, hash } = generateApiKey();
    const scopes = String(req.body.scope) === "read" ? ["read"] : ["read", "write"];
    ars.createApiKey(orgId, String(req.body.name ?? "API Key"), prefix, hash, scopes, req.staff!.username);
    repo.audit(null, req.staff!.username, "api_key_created", `${prefix}…`);
    renderIntegrations(req, res, { newRawKey: rawKey });
  });

  app.post("/integrations/api-keys/:id/revoke", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    ars.revokeApiKey(organizationId(req), Number(req.params.id));
    repo.audit(null, req.staff!.username, "api_key_revoked", `#${req.params.id}`);
    redir(res, "/integrations", "API key revoked.");
  });

  app.post("/integrations/webhooks/create", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    const orgId = organizationId(req);
    const urlCheck = validateSafeExternalUrl(String(req.body.target_url ?? ""));
    if (!urlCheck.ok) return redir(res, "/integrations", undefined, urlCheck.error || "Invalid webhook URL.");
    const secret = crypto.randomBytes(24).toString("hex");
    ars.createOutboundWebhook(orgId, {
      name: String(req.body.name ?? ""),
      target_url: urlCheck.url!.toString(),
      events: [String(req.body.events ?? "*")],
      secret,
    });
    redir(res, "/integrations", "Outbound webhook created.");
  });

  app.post("/integrations/webhooks/:id/delete", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    ars.deleteOutboundWebhook(organizationId(req), Number(req.params.id));
    redir(res, "/integrations", "Outbound webhook deleted.");
  });

  // ── System Status & Operational Controls (Module 16) ──────────────────────

  app.get("/ops-status", requireLogin, (req, res) => {
    const orgId = organizationId(req);
    const conn = repo.getMailConnection(orgId);
    const deadLetters = (repo.db.prepare("SELECT COUNT(*) AS n FROM dead_letters WHERE organization_id = ? AND resolved_at IS NULL").get(orgId) as { n: number }).n;
    const pendingScheduled = ars.listScheduledEmails(orgId, { status: "pending" }).length;
    res.send(statusPage(buildCtx(req), {
      paused: isAutomationPaused(repo, orgId),
      mailboxState: conn?.lifecycle_state ?? "not_configured",
      lastSyncAt: conn?.last_sync_success_at ?? conn?.last_sync_at ?? null,
      lastSyncError: conn?.last_sync_error ?? "",
      rateUsage: sendUsageCounts(repo, orgId),
      limits: sendLimitsForOrg(repo, orgId),
      jobs: ars.listJobs(orgId),
      pendingScheduled,
      deadLetters,
      flash: req.query.msg ? String(req.query.msg) : undefined,
      error: req.query.err ? String(req.query.err) : undefined,
    }));
  });

  app.post("/ops-status/automation-pause", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    const paused = req.body.paused === "1";
    setAutomationPaused(repo, organizationId(req), paused, req.staff!.username);
    redir(res, "/ops-status", paused ? "All automated sending paused." : "Automated sending resumed.");
  });

  app.post("/ops-status/limits", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    const orgId = organizationId(req);
    for (const [key, min, max] of [["hourly_send_limit", 1, 5000], ["daily_send_limit", 1, 20000], ["bulk_send_limit", 1, 10000]] as const) {
      const val = Math.min(max, Math.max(min, Math.floor(Number(req.body[key]) || min)));
      repo.setOrganizationSetting(orgId, key, String(val));
    }
    redir(res, "/ops-status", "Sending rate limits updated.");
  });

  app.post("/ops-status/jobs/:id/retry", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    ars.retryJob(organizationId(req), Number(req.params.id));
    redir(res, "/ops-status", "Job requeued.");
  });

  app.post("/ops-status/jobs/:id/discard", requireLogin, requireRole("admin"), csrfCheck, (req, res) => {
    ars.discardJob(organizationId(req), Number(req.params.id));
    redir(res, "/ops-status", "Job discarded.");
  });

  // ── Notification Centre (Module 17) ───────────────────────────────────────

  app.get("/notifications/centre", requireLogin, (req, res) => {
    const filter = String(req.query.f ?? "all");
    const all = repo.notificationsFor(req.staff!.id, 100, req.staff!.demo, repo.caseScopeFor(req.staff!));
    const items = filter === "unread" ? all.filter((n) => !n.read)
      : filter !== "all" ? all.filter((n) => n.kind === filter) : all;
    res.send(notificationsPage(buildCtx(req), {
      items,
      filter,
      widgets: ars.getDashboardWidgets(req.staff!.id),
    }));
  });

  // ── Help Centre & Support Tickets (Modules 14 & 17) ───────────────────────

  app.get("/help", requireLogin, (req, res) => {
    const orgId = organizationId(req);
    res.send(helpPage(buildCtx(req), {
      tickets: ars.listSupportTickets(orgId),
      flash: req.query.msg ? String(req.query.msg) : undefined,
      error: req.query.err ? String(req.query.err) : undefined,
    }));
  });

  app.post("/help/tickets/create", requireLogin, csrfCheck, (req, res) => {
    const orgId = organizationId(req);
    const prio = ["low","normal","high","urgent"].includes(String(req.body.priority)) ? String(req.body.priority) : "normal";
    ars.createSupportTicket(orgId, {
      submitted_by: req.staff!.username,
      subject: String(req.body.subject ?? ""),
      category: String(req.body.category ?? "general"),
      priority: prio,
      description: String(req.body.description ?? ""),
    });
    redir(res, "/help", "Support ticket submitted.");
  });

  app.post("/platform/tickets/:id/update", requireLogin, requirePlatformAdmin, csrfCheck, (req, res) => {
    const status = ["open","in_progress","resolved","closed"].includes(String(req.body.status)) ? String(req.body.status) : "in_progress";
    ars.updateSupportTicket(Number(req.params.id), status, String(req.body.operator_note ?? ""));
    res.redirect("/platform?msg=" + encodeURIComponent("Support ticket updated."));
  });

  // ── REST API v1 (Bearer API Key Auth — Module 15) ─────────────────────────

  const requireApiKey = (scope: "read" | "write") => (req: Request, res: Response, next: NextFunction): void => {
    const auth = String(req.headers.authorization ?? "");
    if (!auth.startsWith("Bearer ")) {
      res.status(401).json({ ok: false, error: "missing bearer api key" });
      return;
    }
    const rawKey = auth.slice(7).trim();
    const record = ars.findActiveApiKeyByHash(hashApiKey(rawKey));
    if (!record) {
      res.status(401).json({ ok: false, error: "invalid or revoked api key" });
      return;
    }
    if (scope === "write" && !record.scopes.includes("write")) {
      res.status(403).json({ ok: false, error: "write scope required" });
      return;
    }
    (req as Request & { apiOrgId?: number }).apiOrgId = record.organization_id;
    next();
  };

  const apiOrg = (req: Request): number => (req as Request & { apiOrgId?: number }).apiOrgId!;

  app.get("/api/v1/status", requireApiKey("read"), (req, res) => {
    const orgId = apiOrg(req);
    res.json({
      ok: true,
      automationPaused: isAutomationPaused(repo, orgId),
      rateUsage: sendUsageCounts(repo, orgId),
      limits: sendLimitsForOrg(repo, orgId),
      mailboxState: repo.getMailConnection(orgId)?.lifecycle_state ?? "not_configured",
    });
  });

  app.get("/api/v1/cases", requireApiKey("read"), (req, res) => {
    const orgId = apiOrg(req);
    const rows = repo.db.prepare(
      `SELECT id, ref_number, email_address, full_name, case_type_code, lifecycle, triage, priority, department_id, created_at FROM applicants WHERE organization_id = ? ORDER BY id DESC LIMIT 100`
    ).all(orgId);
    res.json({ ok: true, cases: rows });
  });

  app.get("/api/v1/contacts", requireApiKey("read"), (req, res) => {
    res.json({ ok: true, contacts: ars.listContacts(apiOrg(req), { q: String(req.query.q ?? "") || undefined, limit: 200 }) });
  });

  app.post("/api/v1/contacts", requireApiKey("write"), (req, res) => {
    const body = req.body ?? {};
    const email = normalizeEmail(String(body.email ?? ""));
    if (!email.includes("@")) return res.status(400).json({ ok: false, error: "valid email required" });
    const contact = ars.upsertContact(apiOrg(req), {
      email,
      full_name: String(body.full_name ?? ""),
      phone: String(body.phone ?? ""),
      category: String(body.category ?? "general"),
      organization_label: String(body.organization_label ?? ""),
      consent_status: ["opted_in","neutral","unsubscribed"].includes(String(body.consent_status)) ? body.consent_status : "neutral",
      custom_fields: typeof body.custom_fields === "object" && body.custom_fields ? body.custom_fields : {},
    });
    res.status(201).json({ ok: true, contact });
  });

  app.get("/api/v1/scheduled", requireApiKey("read"), (req, res) => {
    res.json({ ok: true, scheduled: ars.listScheduledEmails(apiOrg(req), { status: String(req.query.status ?? "all") }) });
  });

  app.post("/api/v1/scheduled", requireApiKey("write"), (req, res) => {
    const orgId = apiOrg(req);
    const body = req.body ?? {};
    const tz = normalizeTimeZone(String(body.timezone ?? ""), orgTimezone(orgId));
    const scheduledFor = typeof body.scheduled_for === "string" && !Number.isNaN(Date.parse(body.scheduled_for))
      ? new Date(body.scheduled_for).toISOString()
      : localDateTimeToUtcIso(String(body.send_date ?? ""), String(body.send_time ?? ""), tz);
    if (!scheduledFor || !body.to_addresses || !body.subject || !body.body) {
      return res.status(400).json({ ok: false, error: "to_addresses, subject, body, and scheduled_for are required" });
    }
    const created = ars.createScheduledEmail(orgId, {
      created_by: null,
      to_addresses: String(body.to_addresses),
      subject: String(body.subject),
      body: String(body.body),
      timezone: tz,
      scheduled_for: scheduledFor,
      recurrence: (["none","daily","weekly","monthly","quarterly"].includes(String(body.recurrence)) ? String(body.recurrence) : "none") as RecurrenceKind,
      status: body.status === "draft" ? "draft" : "pending",
    });
    res.status(201).json({ ok: true, scheduled: created });
  });

  app.get("/api/v1/payments", requireApiKey("read"), (req, res) => {
    res.json({ ok: true, payments: ars.listPaymentStatuses(apiOrg(req)) });
  });

  app.post("/api/v1/payments", requireApiKey("write"), (req, res) => {
    const body = req.body ?? {};
    if (!body.reference || !body.contact_email) {
      return res.status(400).json({ ok: false, error: "reference and contact_email required" });
    }
    const payment = ars.upsertPaymentStatus(apiOrg(req), {
      reference: String(body.reference),
      contact_email: String(body.contact_email),
      contact_name: String(body.contact_name ?? ""),
      label: String(body.label ?? ""),
      amount_due: Number(body.amount_due ?? 0),
      amount_paid: Number(body.amount_paid ?? 0),
      currency: String(body.currency ?? "KES"),
      due_date: body.due_date ? String(body.due_date) : null,
      status: ["unpaid","partial","overdue","paid","waived"].includes(String(body.status)) ? body.status : "unpaid",
      source: "rest_api",
    });
    res.status(201).json({ ok: true, payment });
  });

  app.get("/api/v1/analytics", requireApiKey("read"), (req, res) => {
    const orgId = apiOrg(req);
    const to = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.to ?? "")) ? String(req.query.to) : new Date().toISOString().slice(0, 10);
    const from = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.from ?? "")) ? String(req.query.from) : new Date(Date.now() - 30 * 24 * 3600_000).toISOString().slice(0, 10);
    res.json({ ok: true, report: ars.analyticsReport(orgId, from, to) });
  });

  return ars;
}
