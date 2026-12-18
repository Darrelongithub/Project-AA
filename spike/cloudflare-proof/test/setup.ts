/**
 * Test environment setup for the NON-PRODUCTION spike.
 *
 * Applies the spike migrations to the emulated D1 database and seeds two
 * synthetic organizations with one staff member each. Password hashes are
 * produced by the PRODUCTION hasher (src/util/password.ts, Node scrypt)
 * executed inside the workerd runtime — so a passing sign-in test is also
 * evidence that the production hash format verifies under nodejs_compat.
 */
import { applyD1Migrations, env } from "cloudflare:test";
import { hashPassword } from "../../../src/util/password";

export const ORG_A = 1;
export const ORG_B = 2;
export const STAFF_A = { username: "ada", password: "proof-pass-a-12345" };
export const STAFF_B = { username: "baraka", password: "proof-pass-b-12345" };

await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);

const existing = await env.DB.prepare("SELECT COUNT(*) AS n FROM organizations").first<{ n: number }>();
if ((existing?.n ?? 0) === 0) {
  const hashA = hashPassword(STAFF_A.password);
  const hashB = hashPassword(STAFF_B.password);
  await env.DB.batch([
    env.DB.prepare("INSERT INTO organizations (id, name) VALUES (?, ?)").bind(ORG_A, "Proof Org A"),
    env.DB.prepare("INSERT INTO organizations (id, name) VALUES (?, ?)").bind(ORG_B, "Proof Org B"),
    env.DB.prepare(
      "INSERT INTO staff_users (organization_id, username, display_name, password_hash, role) VALUES (?,?,?,?,?)"
    ).bind(ORG_A, STAFF_A.username, "Ada Admin", hashA, "admin"),
    env.DB.prepare(
      "INSERT INTO staff_users (organization_id, username, display_name, password_hash, role) VALUES (?,?,?,?,?)"
    ).bind(ORG_B, STAFF_B.username, "Baraka User", hashB, "user"),
  ]);
}
