/**
 * DEMO CLEARING — Kilindini Clearing Ltd. Proves the optional clearing demo is
 * complete, idempotent, isolated from Organization #1, synthetic (no
 * credentials, no real data) and draft-first with an empty auto-send allowlist.
 */
import { describe, expect, it } from "vitest";
import { openDb } from "../src/db/db";
import { Repo } from "../src/db/repo";
import { seedDefaults } from "../src/db/seed";
import { configureTestOrganization } from "./helpers";
import {
  CLEARING_DOCUMENTS,
  DEMO_CLEARING_ALIASES,
  DEMO_CLEARING_CASE_TYPES,
  DEMO_CLEARING_FROM_NAME,
  DEMO_CLEARING_INBOUND_ADDRESS,
  DEMO_CLEARING_ORG_NAME,
  DEMO_CLEARING_ORG_PREFIX,
  DEMO_CLEARING_THEME,
  buildClearingFakeCorpus,
  seedDemoClearingOrganization,
} from "../src/db/demoClearing";

function fresh(): Repo {
  const repo = new Repo(openDb(":memory:"));
  seedDefaults(repo);
  configureTestOrganization(repo);
  return repo;
}

/** Organization #1's configuration and content, serialized for an exact diff. */
function organizationOneSnapshot(repo: Repo): string {
  return JSON.stringify({
    org: repo.getOrganization(1),
    types: repo.db.prepare("SELECT * FROM case_types WHERE organization_id = 1 ORDER BY id").all(),
    docs: repo.db.prepare("SELECT d.* FROM document_definitions d JOIN case_types c ON c.id = d.case_type_id WHERE c.organization_id = 1 ORDER BY d.id").all(),
    templates: repo.db.prepare("SELECT * FROM organization_templates WHERE organization_id = 1 ORDER BY key").all(),
    legacyTemplates: repo.db.prepare("SELECT * FROM templates WHERE COALESCE(organization_id, 1) = 1 ORDER BY key").all(),
    rules: repo.db.prepare("SELECT * FROM workflow_rules WHERE organization_id = 1 ORDER BY id").all(),
    settings: repo.db.prepare("SELECT * FROM settings ORDER BY key").all(),
    secrets: repo.db.prepare("SELECT key, organization_id FROM secrets WHERE organization_id = 1 ORDER BY key").all(),
  });
}

describe("DEMO CLEARING — Kilindini Clearing Ltd", () => {
  it("seeds a complete, idempotent demo org without touching Organization #1", async () => {
    const repo = fresh();
    const before = organizationOneSnapshot(repo);

    const first = await seedDemoClearingOrganization(repo);
    const second = await seedDemoClearingOrganization(repo);

    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.organizationId).toBe(first.organizationId);
    expect(repo.listOrganizations().filter((org) => org.ref_prefix === DEMO_CLEARING_ORG_PREFIX)).toHaveLength(1);
    expect(organizationOneSnapshot(repo)).toBe(before);

    const org = repo.getOrganization(first.organizationId)!;
    expect(org.name).toBe(DEMO_CLEARING_ORG_NAME);
    expect(org.ref_prefix).toBe(DEMO_CLEARING_ORG_PREFIX);
    expect(org.from_name).toBe(DEMO_CLEARING_FROM_NAME);
    expect(org.inbound_address).toBe(DEMO_CLEARING_INBOUND_ADDRESS);
    expect(org.timezone).toBe("Africa/Nairobi");
    expect(org.theme.primary).toBe(DEMO_CLEARING_THEME.primary);
    expect(org.theme.accent).toBe(DEMO_CLEARING_THEME.accent);
    expect(org.logo).toMatch(/^data:image\/svg\+xml;base64,/);
    expect(org.theme.primary).not.toBe(repo.getOrganization(1)!.theme.primary);

    const types = repo.listCaseTypes(org.id);
    expect(types.map((type) => type.code).sort()).toEqual(DEMO_CLEARING_CASE_TYPES.map((def) => def.code).sort());
    for (const ct of types) {
      expect(ct.default_reply_action).toBe("draft");
      expect(ct.evidence_gate).toBe(1);
      const docs = repo.listDocumentDefinitions(ct.id);
      expect(docs).toHaveLength(5);
      expect(docs.map((doc) => doc.key).sort()).toEqual(CLEARING_DOCUMENTS.map((doc) => doc.key).sort());
      expect(repo.caseTypeRules(ct).length).toBeGreaterThan(0);
      const own = repo.db.prepare("SELECT key FROM organization_templates WHERE organization_id = ? AND case_type_id = ?").all(org.id, ct.id);
      expect(own.length).toBe(1);
    }

    // 7 templates: one per case type + three organization-wide.
    expect(repo.listTemplates(org.id)).toHaveLength(7);
    // Four inbound aliases.
    expect(repo.listCaseTypeAliases(org.id).map((alias) => alias.address).sort())
      .toEqual(DEMO_CLEARING_ALIASES.map((alias) => alias.address).sort());

    // 40 synthetic email+PDF pairs, all in the clearing org.
    expect(repo.listCases(org.id)).toHaveLength(40);
    const inbound = repo.db.prepare("SELECT * FROM emails WHERE organization_id = ? AND direction = 'in'").all(org.id) as Array<Record<string, unknown>>;
    expect(inbound).toHaveLength(40);
    expect(new Set(inbound.map((row) => row.message_id)).size).toBe(40);
    expect(inbound.every((row) => String(row.message_id).startsWith("kcl-demo-"))).toBe(true);
    expect(inbound.every((row) => String(row.from_addr).endsWith("@example.test"))).toBe(true);
    const documents = repo.db.prepare(
      "SELECT d.* FROM documents d JOIN applicants a ON a.id = d.applicant_id WHERE a.organization_id = ?"
    ).all(org.id) as Array<Record<string, unknown>>;
    expect(documents).toHaveLength(40);
    expect(documents.every((doc) => doc.extraction_method === "pdf_text")).toBe(true);
    expect(documents.every((doc) => doc.confidence === "high" && doc.confidence_score === 100)).toBe(true);
    expect(documents.every((doc) => String(doc.sha256).length === 64)).toBe(true);
    expect(documents.every((doc) => String(doc.extracted_text).includes("Synthetic demo document"))).toBe(true);

    // Idempotent: the second run added nothing.
    expect(second.emailsSeeded).toBe(0);
    expect(second.documentsSeeded).toBe(0);
    expect(second.skippedEmails).toBe(40);
    expect(first.emailsSeeded).toBe(40);
    expect(first.documentsSeeded).toBe(40);
  });

  it("does not overwrite staff edits when re-run", async () => {
    const repo = fresh();
    await seedDemoClearingOrganization(repo);
    const org = repo.listOrganizations().find((row) => row.ref_prefix === DEMO_CLEARING_ORG_PREFIX)!;
    const importType = repo.getCaseType("IMPORT", org.id)!;
    repo.upsertTemplate("import_clearance_update", "Edited name", "Edited subject", "EDITED BODY", true, "none", org.id, importType.id);
    repo.retireCaseTypeAlias(org.id, "imports@kilindini-clearing.example.test");
    const exportType = repo.getCaseType("EXPORT", org.id)!;
    repo.updateCaseTypeRules(exportType.id, [{ kind: "condition", field: "custom", comparator: "=", value: "yes" }]);

    const second = await seedDemoClearingOrganization(repo);
    expect(second.created).toBe(false);
    expect(second.emailsSeeded).toBe(0);
    expect(second.skippedEmails).toBe(40);
    expect(second.aliases).toEqual([]);

    const template = repo.getTemplate("import_clearance_update", org.id, importType.id)!;
    expect(template.name).toBe("Edited name");
    expect(template.body).toBe("EDITED BODY");
    const retired = repo.listCaseTypeAliases(org.id, { includeRetired: true })
      .find((alias) => alias.address === "imports@kilindini-clearing.example.test");
    expect(retired?.active).toBe(0);
    expect(repo.caseTypeRules(repo.getCaseType("EXPORT", org.id)!)).toEqual([{ kind: "condition", field: "custom", comparator: "=", value: "yes" }]);
  });

  it("builds a deterministic 40-message corpus with 10 per case type", () => {
    const corpus = buildClearingFakeCorpus();
    expect(corpus).toHaveLength(40);
    const byType = new Map<string, number>();
    for (const message of corpus) byType.set(message.case_type_code, (byType.get(message.case_type_code) ?? 0) + 1);
    expect([...byType.entries()].sort()).toEqual([["ENQUIRY", 10], ["EXPORT", 10], ["IMPORT", 10], ["TRANSIT", 10]]);
    expect(new Set(corpus.map((message) => message.message_id)).size).toBe(40);
    expect(new Set(corpus.map((message) => message.from_addr)).size).toBe(40);
    expect(corpus.every((message) => message.from_addr.endsWith("@example.test"))).toBe(true);
    expect(corpus.every((message) => message.to_addr === DEMO_CLEARING_INBOUND_ADDRESS)).toBe(true);
    expect(corpus.every((message) => message.document.filename.endsWith(".pdf"))).toBe(true);
    expect(buildClearingFakeCorpus()).toEqual(corpus);
  });

  it("leaves draft-first intact and the auto-send allowlist empty", async () => {
    const repo = fresh();
    await seedDemoClearingOrganization(repo);
    const org = repo.listOrganizations().find((row) => row.ref_prefix === DEMO_CLEARING_ORG_PREFIX)!;
    // Every gate is the DEMO ORGANIZATION's own, not an installation default.
    expect(repo.globalAutomationMode(org.id)).toBe("draft");
    expect(repo.automationAllowedGlobally(org.id)).toBe(false);
    expect(repo.allAutomationConfig(org.id)).toEqual([]);
    for (const ct of repo.listCaseTypes(org.id)) {
      expect(repo.automationMode("general_enquiry", org.id)).toBe("draft");
      expect(ct.default_reply_action).toBe("draft");
      expect(ct.evidence_gate).toBe(1);
      const responseRules = repo.listWorkflowRules(org.id, { caseTypeId: ct.id, kind: "response" });
      expect(responseRules.length).toBe(1);
      expect(responseRules[0].action.reply_action).toBe("draft");
    }
  });

  it("stores no Gmail or Gemini credentials and no real-data markers", async () => {
    const repo = fresh();
    const { organizationId } = await seedDemoClearingOrganization(repo);
    const gmailSettings = repo.db.prepare("SELECT key FROM settings WHERE key LIKE 'gmail%'").all() as Array<{ key: string }>;
    expect(gmailSettings).toEqual([]);
    const secrets = repo.db.prepare("SELECT key FROM secrets WHERE organization_id = ?").all(organizationId) as Array<{ key: string }>;
    expect(secrets.map((row) => row.key)).toEqual(["webhook_ingest_key"]);
    const org = repo.getOrganization(organizationId)!;
    expect(org.inbound_address).toBe(DEMO_CLEARING_INBOUND_ADDRESS);
    // Every seeded address is a reserved .test domain.
    const addresses = [
      org.inbound_address ?? "",
      ...repo.listCaseTypeAliases(organizationId).map((alias) => alias.address),
      ...repo.listCases(organizationId).map((row) => row.email_address),
    ];
    // Every seeded address is on a reserved .test domain — no real mailbox.
    expect(addresses.every((address) => address.endsWith(".test"))).toBe(true);
    expect(addresses.every((address) => /^[^@\s]+@[^@\s]+\.test$/.test(address))).toBe(true);
  });
});
