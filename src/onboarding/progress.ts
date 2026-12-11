import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import type { Repo } from "../db/repo";
import { queueOf, type QueueKey } from "../rules/queues";

export interface OnboardingProgress {
  organization_id: number;
  templates_reviewed_at: string | null;
  templates_reviewed_hash: string | null;
  web_form_enabled: number;
  sample_case_id: number | null;
  sample_expected_queue: string | null;
  sample_verified_queue: string | null;
  ready_at: string | null;
  updated_at: string;
}

export interface OnboardingStep {
  key: string;
  title: string;
  complete: boolean;
  completionSource: "computed" | "saved";
  missing: string;
  action: string;
  href: string;
}

export interface OnboardingChecklist {
  organizationId: number;
  steps: OnboardingStep[];
  complete: boolean;
  readyAt: string | null;
  templatesReviewed: boolean;
  hasTemplates: boolean;
  webFormEnabled: boolean;
  sample: null | { caseId: number; reference: string; expectedQueue: string | null; actualQueue: string };
}

export function ensureOnboardingProgress(db: Database.Database, organizationId: number): void {
  db.prepare("INSERT OR IGNORE INTO onboarding_progress (organization_id) VALUES (?)").run(organizationId);
}

export function readOnboardingProgress(db: Database.Database, organizationId: number): OnboardingProgress {
  ensureOnboardingProgress(db, organizationId);
  return db.prepare("SELECT * FROM onboarding_progress WHERE organization_id=?")
    .get(organizationId) as OnboardingProgress;
}

export function templateReviewDigest(repo: Repo, organizationId: number): string {
  const templates = repo.listTemplates(organizationId)
    .map((template) => ({
      key: template.key,
      name: template.name,
      subject: template.subject,
      body: template.body,
      include_banner: template.include_banner,
      attach_pack: template.attach_pack,
      case_type_id: template.case_type_id,
    }))
    .sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  return createHash("sha256").update(JSON.stringify(templates)).digest("hex");
}

export function markTemplatesReviewed(db: Database.Database, organizationId: number, digest: string): void {
  if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error("Invalid template review digest");
  ensureOnboardingProgress(db, organizationId);
  db.prepare(`UPDATE onboarding_progress SET templates_reviewed_at=?, templates_reviewed_hash=?, updated_at=datetime('now')
    WHERE organization_id=?`).run(new Date().toISOString(), digest, organizationId);
}

export function chooseWebForm(db: Database.Database, organizationId: number, enabled: boolean): void {
  ensureOnboardingProgress(db, organizationId);
  db.prepare(`UPDATE onboarding_progress SET web_form_enabled=?, updated_at=datetime('now')
    WHERE organization_id=?`).run(enabled ? 1 : 0, organizationId);
}

export function recordSampleQueue(db: Database.Database, input: {
  organizationId: number;
  applicantId: number;
  expectedQueue: QueueKey;
  actualQueue: QueueKey;
}): void {
  ensureOnboardingProgress(db, input.organizationId);
  db.prepare(`UPDATE onboarding_progress SET sample_case_id=?, sample_expected_queue=?, sample_verified_queue=?,
    updated_at=datetime('now') WHERE organization_id=?`)
    .run(input.applicantId, input.expectedQueue, input.actualQueue, input.organizationId);
}

/**
 * Compute every setup step against the acting tenant's saved configuration.
 * The only non-computed items are explicit acknowledgements (template review,
 * web-form choice, and intended sample queue); a "ready" marker is persisted
 * only after the recorded sample still exists in the intended computed queue.
 */
export function buildOnboardingChecklist(repo: Repo, organizationId: number, options: { gmailConfigured?: boolean } = {}): OnboardingChecklist {
  const progress = readOnboardingProgress(repo.db, organizationId);
  const organization = repo.getOrganization(organizationId);
  const caseTypes = repo.listCaseTypes(organizationId).filter((caseType) => caseType.active !== 0);
  const requiredDocumentCount = caseTypes.reduce((count, caseType) =>
    count + repo.listDocumentDefinitions(caseType.id).filter((definition) => definition.required).length, 0);
  const templates = repo.listTemplates(organizationId);
  const digest = templateReviewDigest(repo, organizationId);
  const hasTemplates = templates.length > 0;
  const templatesReviewed = hasTemplates && Boolean(progress.templates_reviewed_at && progress.templates_reviewed_hash === digest);
  const reviewIsStale = hasTemplates && Boolean(progress.templates_reviewed_at) && !templatesReviewed;
  const staffCount = repo.listStaff(organizationId).filter((staff) => staff.active === 1).length;
  const mailboxCount = (repo.db.prepare(`SELECT COUNT(*) AS n FROM organization_mailbox_connections
    WHERE organization_id=? AND active=1`).get(organizationId) as { n: number }).n;
  const mailboxConnected = mailboxCount > 0 || options.gmailConfigured === true;
  const sampleCase = progress.sample_case_id ? repo.getApplicant(progress.sample_case_id) : undefined;
  const sampleBelongsToOrganization = Boolean(sampleCase && (sampleCase.organization_id ?? 1) === organizationId);
  const sampleActual = sampleBelongsToOrganization && sampleCase
    ? queueOf(sampleCase, { hasDocuments: repo.listDocuments(sampleCase.id, { activeOnly: true }).length > 0 }).queue
    : null;
  const sampleExpected = progress.sample_expected_queue as QueueKey | null;
  const sampleMatches = Boolean(sampleExpected && sampleActual && sampleActual === sampleExpected);
  if (progress.sample_case_id && sampleBelongsToOrganization && sampleActual) {
    repo.db.prepare(`UPDATE onboarding_progress SET sample_verified_queue=?, updated_at=datetime('now') WHERE organization_id=?`)
      .run(sampleActual, organizationId);
  }
  const steps: OnboardingStep[] = [
    {
      key: "workspace_name", title: "Name your workspace", complete: Boolean(organization?.name.trim()), completionSource: "computed",
      missing: organization?.name.trim() ? "" : "A workspace name is missing.", action: "Set workspace name", href: "/settings#letters",
    },
    {
      key: "case_type", title: "Create your first case type", complete: caseTypes.length > 0, completionSource: "computed",
      missing: caseTypes.length ? "" : "No case type is configured yet.", action: "Create a case type", href: "/config?tab=case-types",
    },
    {
      key: "required_documents", title: "Define required documents", complete: requiredDocumentCount > 0, completionSource: "computed",
      missing: requiredDocumentCount ? "" : "Add at least one required document to a case type.", action: "Define document requirements", href: "/config?tab=case-types",
    },
    {
      key: "review_templates", title: "Review reply templates", complete: templatesReviewed, completionSource: "saved",
      missing: templatesReviewed ? "" : !hasTemplates
        ? "Create or save a reply template, then review it."
        : reviewIsStale ? "Templates changed since the last review. Confirm the current wording and attachments."
        : "Confirm the saved templates are suitable for this workspace.",
      action: hasTemplates ? "Review reply templates" : "Create a reply template", href: "/templates",
    },
    {
      key: "intake_channel", title: "Connect a mailbox or choose the web-form API", complete: mailboxConnected || progress.web_form_enabled === 1, completionSource: "saved",
      missing: mailboxConnected || progress.web_form_enabled === 1 ? "" : "Choose an inbound path so real submissions can reach this workspace.",
      action: mailboxConnected ? "Manage mailbox" : "Connect mailbox or enable API intake", href: "/settings#connections",
    },
    {
      key: "invite_staff", title: "Invite staff", complete: staffCount > 1, completionSource: "computed",
      missing: staffCount > 1 ? "" : "Only one active staff account is present. Add a teammate or operator.", action: "Invite staff", href: "/staff",
    },
    {
      key: "sample_submission", title: "Process a sample and verify its queue", complete: sampleMatches, completionSource: "saved",
      missing: sampleMatches ? "" : progress.sample_case_id
        ? `The sample currently lands in ${sampleActual ?? "no queue"}; expected ${sampleExpected ?? "a queue you choose"}. Submit a corrected sample and confirm its destination.`
        : "No sample has been recorded in its intended queue yet.",
      action: "Run a test submission", href: "/intake/test",
    },
  ];
  const complete = steps.every((step) => step.complete);
  const readyAt = complete ? (progress.ready_at ?? new Date().toISOString()) : null;
  repo.db.prepare(`UPDATE onboarding_progress SET ready_at=?, updated_at=datetime('now') WHERE organization_id=?`)
    .run(readyAt, organizationId);
  return {
    organizationId,
    steps,
    complete,
    readyAt,
    templatesReviewed,
    hasTemplates,
    webFormEnabled: progress.web_form_enabled === 1,
    sample: sampleCase && sampleBelongsToOrganization && sampleActual
      ? { caseId: sampleCase.id, reference: sampleCase.ref_number, expectedQueue: sampleExpected, actualQueue: sampleActual }
      : null,
  };
}
