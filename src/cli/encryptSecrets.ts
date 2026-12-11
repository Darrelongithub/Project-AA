/**
 * `npm run secrets:encrypt` — bring an existing installation onto the
 * encrypted-at-rest format, safely and explicitly.
 *
 * What it does, in one transaction:
 *   1. Rewrites every plaintext row in `secrets` as a `v1.<keyId>.<payload>`
 *      AES-256-GCM value.
 *   2. Migrates the LEGACY single-mailbox configuration (settings
 *      `gmail_address` / `gmail_client_id`, secrets `gmail_client_secret` /
 *      `gmail_refresh_token`) into organization 1's own connection row, so the
 *      shared-mailbox model is gone rather than merely bypassed.
 *   3. Leaves anything already encrypted untouched (idempotent).
 *
 * It refuses to run without SECRETS_ENCRYPTION_KEY, prints a backup reminder,
 * and never prints a secret value.
 *
 *   npm run backup                       # first
 *   npm run secrets:encrypt -- --dry-run  # see what would change
 *   npm run secrets:encrypt
 */
import * as path from "path";
import { loadConfig } from "../config";
import { openDb } from "../db/db";
import { Repo } from "../db/repo";
import { secretsEncryptionAvailable } from "../util/secretbox";

const dryRun = process.argv.includes("--dry-run");

function main(): void {
  if (!secretsEncryptionAvailable()) {
    console.error(
      "secrets:encrypt: SECRETS_ENCRYPTION_KEY is not set.\n" +
      "  1. openssl rand -base64 32\n" +
      "  2. store it in the service environment (NOT in the database, NOT in the repo)\n" +
      "  3. run this command again",
    );
    process.exit(1);
  }

  const cfg = loadConfig();
  const repo = new Repo(openDb(cfg.dbPath));
  try {
    console.log(`secrets:encrypt: database ${path.resolve(cfg.dbPath)}${dryRun ? " (dry run — nothing will be written)" : ""}`);

    const rows = repo.db.prepare("SELECT organization_id, key, value FROM secrets ORDER BY organization_id, key")
      .all() as Array<{ organization_id: number; key: string; value: string }>;
    const plaintext = rows.filter((row) => row.value !== "" && !repo.secretIsEncrypted(row.key, row.organization_id));
    const already = rows.length - plaintext.length;
    console.log(`  secrets rows: ${rows.length} · encrypted: ${already} · to encrypt: ${plaintext.length}`);
    for (const row of plaintext) console.log(`    - organization ${row.organization_id} · ${row.key}`);

    // The legacy shared mailbox becomes organization 1's own connection.
    const legacyAddress = repo.getSetting("gmail_address", "").trim();
    const legacyClientId = repo.getSetting("gmail_client_id", "").trim();
    const legacySecret = repo.getSecret("gmail_client_secret", 1).trim();
    const legacyToken = repo.getSecret("gmail_refresh_token", 1).trim();
    const legacyExists = Boolean(legacyAddress || legacyClientId || legacySecret || legacyToken);
    const orgOneHasConnection = repo.gmailConnectionStatus(1) !== null;
    const migrateAddress = legacyAddress || orgAddressFallback(repo);
    const migrateLegacy = legacyExists && !orgOneHasConnection && migrateAddress.includes("@");
    if (legacyExists && !migrateLegacy && !orgOneHasConnection) {
      console.log("  legacy mailbox has no address for organization 1 — connect it from Settings → Connections instead; its secrets stay encrypted in place.");
    }
    if (legacyExists) {
      console.log(
        migrateLegacy
          ? `  legacy shared mailbox found → will become organization 1's connection (${legacyAddress || "no address"})`
          : "  legacy shared mailbox found, but organization 1 already has its own connection — it will be left alone",
      );
    }

    if (dryRun) {
      console.log("dry run complete — rerun without --dry-run to apply. Take a backup first.");
      return;
    }
    if (plaintext.length === 0 && !migrateLegacy) {
      console.log("nothing to do — every secret is already encrypted and there is no legacy mailbox to migrate.");
      return;
    }

    repo.db.transaction(() => {
      for (const row of plaintext) {
        // setSecret encrypts with the configured key and is write-only.
        repo.setSecret(row.key, row.value, row.organization_id);
      }
      if (migrateLegacy) {
        repo.saveGmailConnection(1, {
          address: migrateAddress,
          clientId: legacyClientId,
          clientSecret: legacySecret,
          refreshToken: legacyToken,
        });
        repo.setSetting("gmail_address", "");
        repo.setSetting("gmail_client_id", "");
        repo.deleteSecret("gmail_client_secret", 1);
        repo.deleteSecret("gmail_refresh_token", 1);
      }
    })();
    repo.audit(null, "system", "secrets_encrypted", `${plaintext.length} secret row(s) encrypted; legacy mailbox migrated: ${migrateLegacy}`);
    console.log(
      `done — ${plaintext.length} secret row(s) encrypted${migrateLegacy ? "; the legacy mailbox is now organization 1's own connection" : ""}.`,
    );
  } finally {
    repo.db.close();
  }
}

/** A connection needs an address; fall back to organization 1's inbound address. */
function orgAddressFallback(repo: Repo): string {
  return repo.getOrganization(1)?.inbound_address?.trim() || "";
}

try {
  main();
} catch (error) {
  console.error(`secrets:encrypt failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
