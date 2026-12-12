/**
 * DEV-ONLY: create the administrator account used to review the console.
 * Not imported by the server. Run after seeding:
 *
 *   npx tsx scripts/seed-dev-staff.ts
 */
import { loadConfig } from "../src/config";
import { openDb } from "../src/db/db";
import { Repo } from "../src/db/repo";
import { hashPassword } from "../src/util/password";

const cfg = loadConfig();
const repo = new Repo(openDb(cfg.dbPath));
const orgId = repo.primaryOrganizationId();

const PEOPLE = [
  { username: "ulrike", display: "Ulrike Thorne", role: "admin" as const },
  { username: "mwikali", display: "Mwikali Kamau", role: "user" as const },
  { username: "joseph", display: "Joseph Ouma", role: "user" as const },
];

const hash = hashPassword("dev-password-1");
for (const p of PEOPLE) {
  const existing = repo.db.prepare("SELECT id FROM staff_users WHERE username = ?").get(p.username) as { id: number } | undefined;
  if (existing) {
    repo.db.prepare("UPDATE staff_users SET display_name = ?, role = ?, organization_id = ?, active = 1, password_hash = ? WHERE id = ?")
      .run(p.display, p.role, orgId, hash, existing.id);
    console.log(`kept ${p.username}`);
  } else {
    repo.createStaff(p.username, p.display, hash, p.role, false, orgId);
    console.log(`created ${p.username}`);
  }
}

// Pin the reference owners onto the seeded cases now that the staff exist.
const staff = repo.listStaff(orgId);
const byName = new Map(staff.map((s) => [s.display_name, s.id]));
const owners: Array<[string, string]> = [
  ["RU-2026-000318", "Ulrike Thorne"], ["RU-2026-000288", "Ulrike Thorne"], ["RU-2026-000279", "Ulrike Thorne"],
  ["RU-2026-000311", "Mwikali Kamau"], ["RU-2026-000271", "Mwikali Kamau"], ["RU-2026-000257", "Mwikali Kamau"],
  ["RU-2026-000296", "Joseph Ouma"], ["RU-2026-000264", "Joseph Ouma"],
];
for (const [ref, name] of owners) {
  const id = byName.get(name);
  if (!id) continue;
  repo.db.prepare("UPDATE applicants SET assigned_to = ? WHERE ref_number = ?").run(id, ref);
}
console.log(`owners pinned · ${staff.length} staff in organization #${orgId}`);
