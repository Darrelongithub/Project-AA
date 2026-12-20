/**
 * Optional, opt-in Education Communication Pack (for private primary and
 * secondary schools). Never auto-seeded on new organizations; activated
 * explicitly by an administrator from /education.
 *
 * ARS remains a communication workspace — not a school management system —
 * and connects with external systems via CSV/REST payment & roster feeds.
 */
import type { Repo } from "../db/repo";
import type { ArsRepo } from "../db/ars-repo";
import { WORKFLOW_TEMPLATES } from "../workflows/engine";

export interface EducationPackResult {
  activated: boolean;
  departmentsCreated: number;
  caseTypesCreated: number;
  groupsCreated: number;
  templatesCreated: number;
  workflowsCreated: number;
}

export function isEducationPackEnabled(repo: Repo, organizationId: number): boolean {
  return repo.getOrganizationSetting(organizationId, "education_pack_enabled", "0") === "1";
}

export function activateEducationPack(repo: Repo, ars: ArsRepo, organizationId: number, actor: string): EducationPackResult {
  let departmentsCreated = 0;
  let caseTypesCreated = 0;
  let groupsCreated = 0;
  let templatesCreated = 0;
  let workflowsCreated = 0;

  const deptDefs = [
    { code: "enrolment", name: "Enrolment Office", description: "Prospective parent enquiries and application tracking." },
    { code: "finance", name: "Finance & Fees", description: "Authorized fee reminders and payment enquiries." },
    { code: "academics", name: "School Administration", description: "Parent correspondence, term notices, and calendar events." },
  ];
  for (const d of deptDefs) {
    if (!ars.getDepartmentByCode(organizationId, d.code)) {
      ars.createDepartment(organizationId, d);
      departmentsCreated++;
    }
  }

  const existingCodes = new Set(repo.listCaseTypes(organizationId).map((t) => t.code.toUpperCase()));
  const caseTypeDefs = [
    { code: "ENROLMENT", name: "Enrolment Application", category: "enrolment" },
    { code: "PARENT_ENQUIRY", name: "Parent & Guardian Enquiry", category: "general" },
    { code: "FEE_NOTIFICATION", name: "Fee & Payment Notice", category: "finance" },
    { code: "DOC_REQUEST", name: "Document Request", category: "enrolment" },
  ];
  for (const ct of caseTypeDefs) {
    if (!existingCodes.has(ct.code)) {
      const created = repo.createCaseType(organizationId, { code: ct.code, name: ct.name, category: ct.category });
      caseTypesCreated++;
      if (ct.code === "ENROLMENT") {
        repo.upsertDocumentDefinition(created.id, { key: "birth_certificate", label: "Birth Certificate", required: true, blocking: true, position: 1 });
        repo.upsertDocumentDefinition(created.id, { key: "previous_report", label: "Previous School Report", required: true, blocking: true, position: 2 });
        repo.upsertDocumentDefinition(created.id, { key: "guardian_id", label: "Parent / Guardian ID", required: true, blocking: false, position: 3 });
        repo.upsertDocumentDefinition(created.id, { key: "immunization_record", label: "Health / Immunization Record", required: false, blocking: false, position: 4 });
      }
    }
  }

  const groupDefs = [
    { name: "Parents & Guardians", group_type: "parent", description: "Primary communication group for enrolled families." },
    { name: "Prospective Applicants", group_type: "applicant", description: "Families enquiring about upcoming intakes." },
    { name: "Current Students", group_type: "student", description: "Student distribution list." },
    { name: "Grade 1 Parents", group_type: "class", description: "Editable class/grade parent group template." },
  ];
  const existingGroups = new Set(ars.listContactGroups(organizationId).map((g) => g.name.toLowerCase()));
  for (const g of groupDefs) {
    if (!existingGroups.has(g.name.toLowerCase())) {
      ars.createContactGroup(organizationId, g);
      groupsCreated++;
    }
  }

  const tplDefs = [
    {
      name: "Term Opening Announcement",
      category: "term_announcement",
      subject: "Welcome to the New Term — {{institution}}",
      body: "Dear {{name}},\n\nWe look forward to welcoming learners back for the new term. Please review your official school calendar for opening times and transport schedules.\n\nWarm regards,\n{{institution}}",
    },
    {
      name: "Term Closing Notice",
      category: "term_announcement",
      subject: "End-of-Term Notice — {{institution}}",
      body: "Dear {{name}},\n\nThank you for your partnership this term. Closing details and next-term dates are available in the official calendar notice.\n\nWarm regards,\n{{institution}}",
    },
    {
      name: "Academic Calendar Notification",
      category: "academic_calendar",
      subject: "Important Academic Calendar Dates — {{institution}}",
      body: "Dear {{name}},\n\nPlease take note of the upcoming dates from the {{institution}} academic calendar. Contact the office if you have questions.\n\nKind regards,\n{{institution}}",
    },
    {
      name: "School Event Announcement",
      category: "event",
      subject: "Invitation: School Event — {{institution}}",
      body: "Dear {{name}},\n\nWe warmly invite you to our upcoming school event. Please reply to this email if you need any accessibility or scheduling assistance.\n\nWarm regards,\n{{institution}}",
    },
    {
      name: "Fee Payment Reminder (Authorized Status)",
      category: "fee_notification",
      subject: "Fee Balance Reminder — {{institution}}",
      body: "Dear {{name}},\n\nAccording to our authorized payment records, there is an outstanding fee item linked to your reference. If payment has already been made, please share your receipt so our Finance team can reconcile it.\n\nKind regards,\n{{institution}} Finance Office",
    },
    {
      name: "Missing Enrolment Document Request",
      category: "document_request",
      subject: "Outstanding Enrolment Documents — {{institution}}",
      body: "Dear {{name}},\n\nThank you for your enrolment enquiry. Please submit the remaining required documents listed in your application checklist so our team can complete its review.\n\nKind regards,\n{{institution}} Enrolment Office",
    },
  ];
  const existingTpls = new Set(ars.listCampaignTemplates(organizationId).map((t) => t.name.toLowerCase()));
  for (const t of tplDefs) {
    if (!existingTpls.has(t.name.toLowerCase())) {
      ars.createCampaignTemplate(organizationId, t);
      templatesCreated++;
    }
  }

  const existingWorkflows = new Set(ars.listWorkflows(organizationId).map((w) => w.name.toLowerCase()));
  const enrolmentTpl = WORKFLOW_TEMPLATES.find((w) => w.key === "enrolment_enquiry");
  if (enrolmentTpl && !existingWorkflows.has(enrolmentTpl.name.toLowerCase())) {
    ars.createWorkflow(organizationId, {
      name: enrolmentTpl.name,
      description: enrolmentTpl.description,
      trigger_event: enrolmentTpl.trigger_event,
      steps: enrolmentTpl.steps,
      enabled: true,
      template_key: enrolmentTpl.key,
      created_by: actor,
    });
    workflowsCreated++;
  }

  repo.setOrganizationSetting(organizationId, "education_pack_enabled", "1");
  repo.audit(null, actor, "education_pack_activated", `depts=${departmentsCreated} caseTypes=${caseTypesCreated} groups=${groupsCreated} templates=${templatesCreated} workflows=${workflowsCreated}`);

  return {
    activated: true,
    departmentsCreated,
    caseTypesCreated,
    groupsCreated,
    templatesCreated,
    workflowsCreated,
  };
}
