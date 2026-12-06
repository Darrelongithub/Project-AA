/**
 * `npm run seed:demo-clearing` — one-off, idempotent seed of the optional
 * Kilindini Clearing Ltd demo organization (prefix KCL): four case types, the
 * shared 5-document clearing matrix, seven templates, four inbound aliases and
 * 40 synthetic email+PDF pairs. Adds rows alongside the other tenants and
 * never modifies their data. Everything seeded is synthetic; no credentials,
 * no real mailbox and no real customer data are involved.
 */
import { loadConfig } from "../config";
import { openDb } from "../db/db";
import { Repo } from "../db/repo";
import { seedDefaults } from "../db/seed";
import {
  DEMO_CLEARING_CASE_TYPES,
  seedDemoClearingOrganization,
} from "../db/demoClearing";

async function main(): Promise<void> {
  const cfg = loadConfig();
  const repo = new Repo(openDb(cfg.dbPath));
  try {
    seedDefaults(repo, { live: cfg.mode === "live" });
    const result = await seedDemoClearingOrganization(repo);
    const org = repo.getOrganization(result.organizationId)!;
    console.log(
      `seed:demo-clearing: ${result.created ? "created" : "already present"} — #${org.id} ${org.name} ` +
      `(prefix ${org.ref_prefix}) in ${cfg.dbPath}`
    );
    for (const def of DEMO_CLEARING_CASE_TYPES) {
      const ct = repo.getCaseType(def.code, org.id)!;
      const docs = repo.listDocumentDefinitions(ct.id);
      console.log(`  ${ct.code}: ${docs.length} document slots; default_reply_action=${ct.default_reply_action}; evidence_gate=${ct.evidence_gate}; rules: ${def.ruleSummary}`);
    }
    console.log(`  templates: ${repo.listTemplates(org.id).length} (4 case-type + 3 organization-wide)`);
    console.log(`  aliases: ${repo.listCaseTypeAliases(org.id).map((alias) => alias.address).join(", ") || "(none)"}`);
    console.log(
      `  synthetic corpus: ${result.emailsSeeded} email(s) + ${result.documentsSeeded} PDF(s) seeded this run; ` +
      `${result.skippedEmails} already present`
    );
    console.log("seed:demo-clearing: other organizations were not touched. Switch organizations from the sidebar switcher.");
  } finally {
    repo.db.close();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
