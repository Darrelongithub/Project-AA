/**
 * `npm run platform:grant -- <username>`
 *
 * Bootstrap or repair the installation-operator role without touching SQL.
 * Needed on installations created before the platform console existed: the
 * first-run administrator was never flagged, so nobody can open /platform.
 *
 * Safety: refuses to act on a non-administrator, prints what it did, and is
 * idempotent. Revocation stays in the console (with a last-operator guard),
 * so this CLI cannot be used to lock everyone out.
 */
import { loadConfig } from "../config";
import { openDb } from "../db/db";
import { Repo } from "../db/repo";
import { log } from "../util/log";

function main(): void {
  const username = (process.argv[2] ?? "").trim();
  if (!username) {
    console.error("usage: npm run platform:grant -- <username>");
    process.exit(2);
  }
  const cfg = loadConfig();
  const repo = new Repo(openDb(cfg.dbPath));
  const staff = repo.getStaffByUsername(username);
  if (!staff) {
    console.error(`No account named "${username}" in ${cfg.dbPath}.`);
    process.exit(1);
  }
  if (staff.role !== "admin") {
    console.error(`"${username}" is a ${staff.role}, not an administrator. Platform administration requires the admin role.`);
    process.exit(1);
  }
  if (Boolean(staff.is_platform_admin)) {
    console.log(`"${username}" is already a platform administrator.`);
    return;
  }
  repo.setPlatformAdmin(staff.id, true);
  repo.audit(null, "cli", "platform_admin_granted", `${username} (operator CLI)`);
  log(`platform:grant: "${username}" can now open /platform`, "info");
}

main();
