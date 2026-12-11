/**
 * Local development seed — mirrors the register redesign reference data so the
 * screen can be compared against the mockup one row at a time.
 *
 * DEV-ONLY: never imported by the server, never run on boot. It exists so a
 * reviewer can reproduce the reference table exactly:
 *
 *   npx tsx scripts/seed-register-demo.ts
 */
import { loadConfig } from "../src/config";
import { openDb } from "../src/db/db";
import { Repo } from "../src/db/repo";
import { seedDefaults, seedStarterTemplates } from "../src/db/seed";
import { seedDemoOrganization } from "../src/db/demoOrg";
import type { LifecycleStage, DocType } from "../src/types";

const cfg = loadConfig();
const repo = new Repo(openDb(cfg.dbPath));
seedDefaults(repo, { live: false });

const orgSeed = seedDemoOrganization(repo);
const orgId = orgSeed.organizationId;
repo.updateOrganization(orgId, { name: "Riara University", refPrefix: "RU" });
seedStarterTemplates(repo, orgId);

const ct = repo.listCaseTypes(orgId)[0];
const definitions = repo.listDocumentDefinitions(ct.id);
const docTypes = definitions.map((d) => d.key) as DocType[];

type Row = {
  name: string; ref: string; email: string; triage: "Green" | "Orange" | "Red";
  stage: LifecycleStage; evidence: number | null; checklist: number; late: boolean; opened: string; owner: string | null;
};

/** The ten reference cases, in reference order. */
const CASES: Row[] = [
  { name: "Amina Yusuf", ref: "RU-2026-000318", email: "amina.yusuf@example.org", triage: "Red", stage: "documents_received", evidence: 61, checklist: 3, late: true, opened: "2026-12-11T07:28:00.000Z", owner: "Ulrike Thorne" },
  { name: "Samuel Kariuki", ref: "RU-2026-000305", email: "samuel.kariuki@example.org", triage: "Red", stage: "documents_received", evidence: 88, checklist: 5, late: true, opened: "2026-12-11T06:51:00.000Z", owner: null },
  { name: "Peter Transfer Mwangi", ref: "RU-2026-000026", email: "peter.transfer@student.example.org", triage: "Orange", stage: "documents_received", evidence: 91, checklist: 4, late: false, opened: "2026-09-19T09:44:00.000Z", owner: null },
  { name: "Fatuma Ali", ref: "RU-2026-000288", email: "fatuma.ali@example.org", triage: "Orange", stage: "application_received", evidence: null, checklist: 2, late: false, opened: "2026-12-10T14:20:00.000Z", owner: "Ulrike Thorne" },
  { name: "Daniel Otieno", ref: "RU-2026-000311", email: "daniel.otieno@example.org", triage: "Orange", stage: "documents_checked", evidence: 94, checklist: 5, late: false, opened: "2026-12-11T08:15:00.000Z", owner: "Mwikali Kamau" },
  { name: "Grace Wanjiku", ref: "RU-2026-000296", email: "grace.wanjiku@example.org", triage: "Orange", stage: "documents_checked", evidence: 97, checklist: 5, late: false, opened: "2026-12-10T16:02:00.000Z", owner: "Joseph Ouma" },
  { name: "Joseph Mbugua", ref: "RU-2026-000271", email: "joseph.mbugua@example.org", triage: "Orange", stage: "awaiting_review", evidence: 72, checklist: 4, late: false, opened: "2026-12-09T10:05:00.000Z", owner: "Mwikali Kamau" },
  { name: "Brian Ochieng", ref: "RU-2026-000257", email: "brian.ochieng@example.org", triage: "Green", stage: "verification", evidence: 93, checklist: 5, late: false, opened: "2026-12-08T09:33:00.000Z", owner: "Mwikali Kamau" },
  { name: "Halima Noor", ref: "RU-2026-000279", email: "halima.noor@example.org", triage: "Green", stage: "completed", evidence: 99, checklist: 5, late: false, opened: "2026-12-09T11:40:00.000Z", owner: "Ulrike Thorne" },
  { name: "Wanjiru Kamau", ref: "RU-2026-000264", email: "wanjiru.kamau@example.org", triage: "Green", stage: "completed", evidence: 96, checklist: 5, late: false, opened: "2026-12-08T15:12:00.000Z", owner: "Joseph Ouma" },
];

const staff = repo.listStaff(orgId);
const byName = new Map(staff.map((s) => [s.display_name, s.id]));

let created = 0;
let skipped = 0;
for (const cs of CASES) {
  const existing = repo.db.prepare("SELECT id FROM applicants WHERE ref_number = ?").get(cs.ref) as { id: number } | undefined;
  if (existing) { skipped += 1; continue; }

  const row = repo.getOrCreateApplicant(cs.email, `thread-${cs.ref}`, {
    fullName: cs.name, organizationId: orgId, caseTypeCode: ct.code,
  });
  repo.db.prepare("UPDATE applicants SET ref_number = ? WHERE id = ?").run(cs.ref, row.id);
  repo.updateApplicant(row.id, {
    lifecycle: cs.stage,
    triage: cs.triage,
    assigned_to: cs.owner ? (byName.get(cs.owner) ?? null) : null,
  });
  // Opened date drives the "age" column: pin it after the fact. An overdue
  // reference row carries a service-level target that has genuinely passed.
  repo.db.prepare("UPDATE applicants SET created_at = ?, updated_at = ? WHERE id = ?").run(cs.opened, cs.opened, row.id);
  if (cs.late) {
    // A live overdue case: the service-level target expired two hours ago.
    const due = new Date(Date.now() - 2 * 3600_000).toISOString();
    repo.db.prepare("UPDATE applicants SET sla_due_at = ?, sla_handled_at = NULL WHERE id = ?").run(due, row.id);
  }

  docTypes.slice(0, cs.checklist).forEach((type, i) => {
    // Every document in a reference case carries that case's readability
    // figure, so the case-level average is exactly the reference number. A case
    // the reference shows as unscored gets documents with no numeric score.
    const score = cs.evidence;
    repo.insertDocument({
      applicant_id: row.id,
      document_type: type,
      source_email_id: `seed-${cs.ref}-${i}`,
      extraction_method: score == null ? "ocr" : score >= 75 ? "pdf_text" : "ocr",
      extracted_text: `${cs.name} — ${type} (seeded sample text)`,
      extracted_fields: { full_name: cs.name },
      confidence: score == null ? "medium" : score >= 75 ? "high" : "medium",
      ...(score == null ? {} : { confidence_score: score }),
      received_at: cs.opened,
    });
  });
  created += 1;
}

const org = repo.getOrganization(orgId)!;
console.log(`seed-register-demo: ${created} created, ${skipped} already present — #${orgId} ${org.name} (${org.ref_prefix})`);
console.log(`  case type ${ct.code} · ${definitions.length} document slots · ${staff.length} staff`);

// Keep the mirrored institution name (read by the sidebar/title on org #1) in step.
repo.setOrganizationSetting(orgId, "institution_name", "Riara University");
