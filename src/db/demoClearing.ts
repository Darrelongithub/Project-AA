/**
 * DEMO CLEARING — an optional, idempotent demo organization that proves the
 * CaseType engine models a freight-forwarding / clearing office. It is seeded
 * only by an explicit CLI or boot flag and never reads, copies or edits
 * another tenant's rows (case types, documents, rules, templates, settings,
 * branding, cases or mail).
 *
 *   npm run seed:demo-clearing
 *   SEED_DEMO_CLEARING=1 npm run serve
 *
 * Everything here is synthetic: `.test` addresses, generated placeholder PDFs,
 * no credentials, no real mailbox and no real customer data. Re-running adds
 * only missing pieces; it never overwrites staff edits.
 *
 * The corpus is a 5-document clearing matrix (bill of lading, commercial
 * invoice, packing list, certificate of origin, customs declaration) shared by
 * four case types (import / export / transit / enquiry), seven reply templates
 * and 40 generated email+PDF pairs.
 */
import { createHash } from "node:crypto";
import type { Repo } from "./repo";
import type { EmailCategory, RuleNode } from "../types";
import { categorizeEmail } from "../categorize";
import { makeTextPdf } from "../simulation/pdfFactory";

export const DEMO_CLEARING_ORG_NAME = "Kilindini Clearing Ltd";
export const DEMO_CLEARING_ORG_PREFIX = "KCL";
export const DEMO_CLEARING_THEME = { primary: "#0b3d5c", accent: "#e0a458" };
export const DEMO_CLEARING_INBOUND_ADDRESS = "clearing@kilindini-clearing.example.test";
export const DEMO_CLEARING_FROM_NAME = "Kilindini Clearing Team";

/** Simple placeholder logo: an amber harbour wheel on a deep-blue rounded tile. */
const DEMO_CLEARING_LOGO_SVG =
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48">` +
  `<rect x="1.5" y="1.5" width="45" height="45" rx="13" fill="#0b3d5c"/>` +
  `<circle cx="24" cy="24" r="12" fill="none" stroke="#e0a458" stroke-width="4"/>` +
  `<path d="M24 11v26M11 24h26" stroke="#e0a458" stroke-width="3"/>` +
  `<circle cx="24" cy="24" r="3.5" fill="#ffffff"/></svg>`;
export const DEMO_CLEARING_LOGO = `data:image/svg+xml;base64,${Buffer.from(DEMO_CLEARING_LOGO_SVG).toString("base64")}`;

const condition = (field: string, comparator: NonNullable<RuleNode["comparator"]>, value: string): RuleNode => ({ kind: "condition", field, comparator, value });
const group = (logic: "AND" | "OR" | "NOT", ...children: RuleNode[]): RuleNode => ({ kind: "group", logic, children });

// ── The 5-document clearing matrix ─────────────────────────────────────────

export interface ClearingDocumentSlot {
  key: string;
  label: string;
}

export const CLEARING_DOCUMENTS: ClearingDocumentSlot[] = [
  { key: "bill_of_lading", label: "Bill of lading / airway bill" },
  { key: "commercial_invoice", label: "Commercial invoice" },
  { key: "packing_list", label: "Packing list" },
  { key: "certificate_of_origin", label: "Certificate of origin" },
  { key: "customs_declaration", label: "Customs declaration / entry summary" },
];

const slot = (key: string, required: boolean, blocking: boolean) => ({
  key,
  label: CLEARING_DOCUMENTS.find((doc) => doc.key === key)!.label,
  required,
  blocking,
});

// ── Case types ──────────────────────────────────────────────────────────────

export interface ClearingCaseTypeSeed {
  code: string;
  name: string;
  category: string;
  ruleSummary: string;
  terminology: Record<string, string>;
  documents: Array<{ key: string; label: string; required: boolean; blocking: boolean }>;
  rules: RuleNode[];
  template: { key: string; name: string; subject: string; body: string };
}

export const DEMO_CLEARING_CASE_TYPES: ClearingCaseTypeSeed[] = [
  {
    code: "IMPORT",
    name: "Import clearance",
    category: "imports",
    ruleSummary: "shipment_status = ready AND NOT (prohibited_goods = yes)",
    terminology: { case: "Shipment", contact: "Consignee", category: "Category", stage: "Stage", outcome: "Outcome" },
    documents: [
      slot("bill_of_lading", true, true),
      slot("commercial_invoice", true, true),
      slot("packing_list", true, false),
      slot("certificate_of_origin", true, true),
      slot("customs_declaration", true, false),
    ],
    rules: [
      group("AND",
        condition("shipment_status", "=", "ready"),
        group("NOT", condition("prohibited_goods", "=", "yes")),
      ),
    ],
    template: {
      key: "import_clearance_update",
      name: "Import clearance — status update",
      subject: "Import clearance update — {ref}",
      body: `Hi {first_name},

We have your import clearance file {ref} in hand.

{checklist}

Anything still outstanding:

{missing_docs}

A member of the Kilindini Clearing team will confirm once the file is complete. Current stage: {status}.

Regards,
{institution}`,
    },
  },
  {
    code: "EXPORT",
    name: "Export clearance",
    category: "exports",
    ruleSummary: "(certificate_of_origin = present OR waiver_approved = yes) AND NOT (sanctions_match = yes)",
    terminology: { case: "Shipment", contact: "Consignee", category: "Category", stage: "Stage", outcome: "Outcome" },
    documents: [
      slot("bill_of_lading", true, true),
      slot("commercial_invoice", true, true),
      slot("packing_list", true, false),
      slot("certificate_of_origin", true, true),
      slot("customs_declaration", true, false),
    ],
    rules: [
      group("AND",
        group("OR",
          condition("certificate_of_origin", "=", "present"),
          condition("waiver_approved", "=", "yes"),
        ),
        group("NOT", condition("sanctions_match", "=", "yes")),
      ),
    ],
    template: {
      key: "export_clearance_update",
      name: "Export clearance — status update",
      subject: "Export clearance update — {ref}",
      body: `Hi {first_name},

Thanks — your export clearance file {ref} is being prepared.

{checklist}

Still needed:

{missing_docs}

We will confirm on this thread once the export declaration is lodged. Current stage: {status}.

Regards,
{institution}`,
    },
  },
  {
    code: "TRANSIT",
    name: "Transit shipment",
    category: "transit",
    ruleSummary: "route_confirmed = yes AND NOT (route_blocked = yes)",
    terminology: { case: "Transit", contact: "Consignee", category: "Category", stage: "Stage", outcome: "Outcome" },
    documents: [
      slot("bill_of_lading", true, true),
      slot("commercial_invoice", true, true),
      slot("packing_list", true, true),
      slot("certificate_of_origin", false, false),
      slot("customs_declaration", true, false),
    ],
    rules: [
      group("AND",
        condition("route_confirmed", "=", "yes"),
        group("NOT", condition("route_blocked", "=", "yes")),
      ),
    ],
    template: {
      key: "transit_shipment_update",
      name: "Transit shipment — status update",
      subject: "Transit shipment update — {ref}",
      body: `Hi {first_name},

Your transit shipment {ref} is on the board.

{checklist}

Outstanding documents:

{missing_docs}

We will flag any route change on this thread. Current stage: {status}.

Regards,
{institution}`,
    },
  },
  {
    code: "ENQUIRY",
    name: "Enquiry",
    category: "enquiries",
    ruleSummary: "(enquiry_topic = rates OR enquiry_topic = shipment OR enquiry_topic = documentation) AND NOT (expedite = yes)",
    terminology: { case: "Enquiry", contact: "Sender", category: "Category", stage: "Stage", outcome: "Outcome" },
    documents: [
      slot("bill_of_lading", false, false),
      slot("commercial_invoice", false, false),
      slot("packing_list", false, false),
      slot("certificate_of_origin", false, false),
      slot("customs_declaration", false, false),
    ],
    rules: [
      group("AND",
        group("OR",
          condition("enquiry_topic", "=", "rates"),
          condition("enquiry_topic", "=", "shipment"),
          condition("enquiry_topic", "=", "documentation"),
        ),
        group("NOT", condition("expedite", "=", "yes")),
      ),
    ],
    template: {
      key: "enquiry_reply",
      name: "Enquiry — acknowledgement",
      subject: "Re: your enquiry — {ref}",
      body: `Hi {first_name},

Thanks for contacting Kilindini Clearing. We have opened enquiry {ref} and a member of the team will reply shortly.

{checklist}

{missing_docs}

Regards,
{institution}`,
    },
  },
];

// ── Organization-wide templates (the other three of the seven) ─────────────

export const DEMO_CLEARING_ORG_TEMPLATES: Array<{ key: string; name: string; subject: string; body: string }> = [
  {
    key: "ack_received",
    name: "Clearing paperwork received",
    subject: "Paperwork received — {ref}",
    body: `Hi {first_name},

Thanks — we have received paperwork for {ref}:

{checklist}

A member of the Kilindini Clearing team will review the file and confirm what is still needed. Current stage: {status}.

Regards,
{institution}`,
  },
  {
    key: "missing_documents",
    name: "Clearing paperwork missing",
    subject: "A few documents still needed — {ref}",
    body: `Hi {first_name},

We have part of the paperwork for {ref}:

{checklist}

Still missing:

{missing_docs}

{document_issues}

Please reply to this thread with the outstanding documents attached (PDF is best).

Regards,
{institution}`,
  },
  {
    key: "status_answer",
    name: "Clearing status answer",
    subject: "Status of your clearance {ref}",
    body: `Hi {first_name},

Here is the current status of {ref}: {status}.

{checklist}

{missing_docs}

Regards,
{institution}`,
  },
];

// ── Inbound aliases ─────────────────────────────────────────────────────────

export const DEMO_CLEARING_ALIASES: Array<{ caseTypeCode: string; address: string }> = [
  { caseTypeCode: "IMPORT", address: "imports@kilindini-clearing.example.test" },
  { caseTypeCode: "EXPORT", address: "exports@kilindini-clearing.example.test" },
  { caseTypeCode: "TRANSIT", address: "transit@kilindini-clearing.example.test" },
  { caseTypeCode: "ENQUIRY", address: "enquiries@kilindini-clearing.example.test" },
];

// ── Synthetic email + PDF corpus ────────────────────────────────────────────

export interface ClearingFakeDocument {
  key: string;
  label: string;
  filename: string;
  fields: Record<string, string>;
}

export interface ClearingFakeEmail {
  message_id: string;
  thread_id: string;
  case_type_code: string;
  from_name: string;
  from_addr: string;
  to_addr: string;
  subject: string;
  body: string;
  at: string;
  document: ClearingFakeDocument;
}

const FAKE_FIRST = [
  "Amina", "Brian", "Charity", "David", "Esther", "Frank", "Grace", "Hassan", "Irene", "John",
  "Kennedy", "Lilian", "Mohamed", "Naomi", "Oscar", "Prisca", "Quincy", "Ruth", "Samuel", "Teddy",
];
const FAKE_LAST = [
  "Juma", "Otieno", "Muthoni", "Kariuki", "Wanjiru", "Ochieng", "Njeri", "Ali", "Muthoni", "Kamau",
  "Odeo", "Kiptoo", "Adhiambo", "Wambui", "Omondi", "Kipchumba", "Mwangi", "Mwangangi", "Mugo", "Koech",
];
const FAKE_CASE_TYPES = ["IMPORT", "EXPORT", "TRANSIT", "ENQUIRY"] as const;
const FAKE_PER_TYPE = 10;

function clearingFields(key: string, reference: string): Record<string, string> {
  const base: Record<string, string> = { reference, document_key: key };
  switch (key) {
    case "bill_of_lading":
      return { ...base, shipment_status: "ready", prohibited_goods: "no", route_confirmed: "yes", route_blocked: "no" };
    case "commercial_invoice":
      return { ...base, goods_value: "2500", incoterm: "CIF" };
    case "packing_list":
      return { ...base, packages: "12" };
    case "certificate_of_origin":
      return { ...base, certificate_of_origin: "present" };
    case "customs_declaration":
      return { ...base, customs_entry: "declared" };
    default:
      return base;
  }
}

export function clearingDocumentLines(
  doc: ClearingDocumentSlot,
  reference: string,
  name: string,
  fields: Record<string, string>
): string[] {
  return [
    doc.label.toUpperCase(),
    `Document key: ${doc.key}`,
    `Shipment reference: ${reference}`,
    `Consignee: ${name}`,
    "Issue date: 2026-10-15",
    ...Object.entries(fields).map(([key, value]) => `${key.replace(/_/g, " ")}: ${value}`),
    "Synthetic demo document generated by seed:demo-clearing.",
    "It contains no real personal or commercial data.",
  ];
}

/** Deterministic 40-message corpus: 10 per case type, one generated PDF each. */
export function buildClearingFakeCorpus(): ClearingFakeEmail[] {
  const rows: ClearingFakeEmail[] = [];
  const base = Date.parse("2026-10-01T09:00:00Z");
  let index = 0;
  for (const code of FAKE_CASE_TYPES) {
    for (let n = 0; n < FAKE_PER_TYPE; n += 1, index += 1) {
      const name = `${FAKE_FIRST[index % FAKE_FIRST.length]} ${FAKE_LAST[(index * 7) % FAKE_LAST.length]}`;
      const fromAddr = `contact${String(index + 1).padStart(2, "0")}@example.test`;
      const reference = `KCL-2026-${100000 + index}`;
      const doc = CLEARING_DOCUMENTS[index % CLEARING_DOCUMENTS.length];
      const at = new Date(base + index * 24 * 3600_000).toISOString();
      const subject = code === "ENQUIRY"
        ? `Question about shipment ${reference}`
        : `${code.charAt(0)}${code.slice(1).toLowerCase()} documents for ${reference}`;
      const body = code === "ENQUIRY"
        ? `Could you advise on the status of shipment ${reference}?`
        : `Please find attached the documents for ${code.toLowerCase()} shipment ${reference}.`;
      rows.push({
        message_id: `kcl-demo-${code}-${n}`,
        thread_id: `kcl-thread-${code}-${n}`,
        case_type_code: code,
        from_name: name,
        from_addr: fromAddr,
        to_addr: DEMO_CLEARING_INBOUND_ADDRESS,
        subject,
        body,
        at,
        document: {
          key: doc.key,
          label: doc.label,
          filename: `${doc.key}-${reference}.pdf`,
          fields: clearingFields(doc.key, reference),
        },
      });
    }
  }
  return rows;
}

// ── Seed ────────────────────────────────────────────────────────────────────

export interface DemoClearingSeedResult {
  organizationId: number;
  created: boolean;
  caseTypes: string[];
  templates: string[];
  aliases: string[];
  emailsSeeded: number;
  documentsSeeded: number;
  skippedEmails: number;
}

/**
 * Idempotently seed the Kilindini Clearing demo organization. Touches ONLY
 * rows it owns. Existing case types, templates, aliases and messages are left
 * exactly as a staff member edited them; only missing pieces are added.
 */
export async function seedDemoClearingOrganization(repo: Repo): Promise<DemoClearingSeedResult> {
  const existing = repo.listOrganizations().find((org) => org.ref_prefix === DEMO_CLEARING_ORG_PREFIX);
  const org = existing ?? repo.createOrganization({
    name: DEMO_CLEARING_ORG_NAME,
    refPrefix: DEMO_CLEARING_ORG_PREFIX,
    theme: DEMO_CLEARING_THEME,
    logo: DEMO_CLEARING_LOGO,
  });
  if (!existing) {
    repo.updateOrganization(org.id, {
      fromName: DEMO_CLEARING_FROM_NAME,
      locale: "en",
      timezone: "Africa/Nairobi",
      inboundAddress: DEMO_CLEARING_INBOUND_ADDRESS,
    });
  }

  const seededTypes: string[] = [];
  for (const def of DEMO_CLEARING_CASE_TYPES) {
    let ct = repo.getCaseType(def.code, org.id);
    const isNew = !ct;
    if (!ct) {
      ct = repo.createCaseType(org.id, {
        code: def.code,
        name: def.name,
        category: def.category,
        config: { rules: [] },
        defaultReplyAction: "draft",
        evidenceGate: true,
      });
      repo.replaceDocumentDefinitions(ct.id, def.documents);
      repo.updateCaseTypeRules(ct.id, def.rules);
      repo.updateCaseTypeVocabulary(ct.id, { terminology: def.terminology });
      seededTypes.push(def.code);
    }
    if (isNew) {
      // Draft-first is the demo's posture: the response rule renders a draft,
      // never a send. The global switch and the empty allowlist still apply.
      repo.saveWorkflowRule({
        organizationId: org.id, caseTypeId: ct.id, kind: "intake", name: "Open or continue a clearing file", position: 1,
        conditions: [{ field: "always", value: true }],
        action: { decision: "create", audit_code: "kcl_opened" },
      });
      repo.saveWorkflowRule({
        organizationId: org.id, caseTypeId: ct.id, kind: "response", name: "Draft a reply for staff", position: 0,
        conditions: [{ field: "always", value: true }],
        action: { reply_action: "draft", template_key: def.template.key, audit_code: "kcl_drafted" },
      });
    }
    if (!repo.getTemplate(def.template.key, org.id, ct.id)) {
      repo.upsertTemplate(def.template.key, def.template.name, def.template.subject, def.template.body, true, "none", org.id, ct.id);
    }
  }

  const seededTemplates: string[] = [];
  for (const template of DEMO_CLEARING_ORG_TEMPLATES) {
    if (!repo.getTemplate(template.key, org.id)) {
      repo.upsertTemplate(template.key, template.name, template.subject, template.body, true, "none", org.id, 0);
      seededTemplates.push(template.key);
    }
  }

  // Include retired aliases: re-running the seed must not reactivate an
  // address a staff member deliberately retired.
  const knownAliases = new Set(repo.listCaseTypeAliases(org.id, { includeRetired: true }).map((alias) => alias.address));
  const seededAliases: string[] = [];
  for (const alias of DEMO_CLEARING_ALIASES) {
    if (knownAliases.has(alias.address)) continue;
    const ct = repo.getCaseType(alias.caseTypeCode, org.id);
    if (!ct) continue;
    const result = repo.addCaseTypeAlias(org.id, ct.id, alias.address);
    if (result.ok) seededAliases.push(result.address);
  }

  let emailsSeeded = 0;
  let documentsSeeded = 0;
  let skippedEmails = 0;
  for (const message of buildClearingFakeCorpus()) {
    const alreadySeeded = repo.db
      .prepare("SELECT 1 FROM emails WHERE organization_id = ? AND message_id = ?")
      .get(org.id, message.message_id);
    if (alreadySeeded) {
      skippedEmails += 1;
      continue;
    }
    const caseRow = repo.getOrCreateApplicant(message.from_addr, message.thread_id, {
      fullName: message.from_name,
      organizationId: org.id,
      caseTypeCode: message.case_type_code,
    });
    const lines = clearingDocumentLines(
      { key: message.document.key, label: message.document.label },
      message.document.fields.reference,
      message.from_name,
      message.document.fields
    );
    const content = await makeTextPdf(lines);
    repo.insertDocument({
      applicant_id: caseRow.id,
      document_type: message.document.key,
      source_email_id: message.message_id,
      extraction_method: "pdf_text",
      extracted_text: lines.join("\n"),
      extracted_fields: message.document.fields,
      confidence: "high",
      confidence_score: 100,
      received_at: message.at,
      sha256: createHash("sha256").update(content).digest("hex"),
    });
    const category: EmailCategory = categorizeEmail(message.subject, message.body, true);
    repo.insertEmail({
      applicant_id: caseRow.id,
      message_id: message.message_id,
      thread_id: message.thread_id,
      direction: "in",
      from_addr: message.from_addr,
      to_addr: message.to_addr,
      subject: message.subject,
      body: message.body,
      category,
      auto: 0,
      channel: "email",
      at: message.at,
      attachments: [message.document.filename],
    });
    emailsSeeded += 1;
    documentsSeeded += 1;
  }

  return {
    organizationId: org.id,
    created: !existing,
    caseTypes: seededTypes,
    templates: [...seededTypes.map((code) => DEMO_CLEARING_CASE_TYPES.find((def) => def.code === code)!.template.key), ...seededTemplates],
    aliases: seededAliases,
    emailsSeeded,
    documentsSeeded,
    skippedEmails,
  };
}
