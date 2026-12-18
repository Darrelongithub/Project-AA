#!/usr/bin/env node
/**
 * Seed the LOCAL (emulated) D1 database with two synthetic organizations and
 * one staff member each. Uses the PRODUCTION password hasher (Node scrypt).
 * Local emulator only — never run against --remote.
 *
 * Usage: node scripts/seed-local.mjs
 */
import { scryptSync, randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

function hashPassword(password) {
  const salt = randomBytes(16).toString("hex");
  const hash = scryptSync(password, salt, 64).toString("hex");
  return `scrypt:${salt}:${hash}`;
}

const sql = `
INSERT OR IGNORE INTO organizations (id, name) VALUES (1, 'Proof Org A'), (2, 'Proof Org B');
INSERT OR IGNORE INTO staff_users (organization_id, username, display_name, password_hash, role)
  VALUES (1, 'ada', 'Ada Admin', '${hashPassword("proof-pass-a-12345")}', 'admin');
INSERT OR IGNORE INTO staff_users (organization_id, username, display_name, password_hash, role)
  VALUES (2, 'baraka', 'Baraka User', '${hashPassword("proof-pass-b-12345")}', 'user');
`;

const file = join(root, ".seed.local.sql");
writeFileSync(file, sql);
try {
  const out = execFileSync(
    "npx",
    ["wrangler", "d1", "execute", "ars-proof-db", "--local", `--file=${file}`],
    { cwd: root, encoding: "utf8" }
  );
  console.log(out);
  console.log("Seeded. Synthetic credentials: ada / proof-pass-a-12345 (org A), baraka / proof-pass-b-12345 (org B)");
} finally {
  // The seed file contains password hashes; remove it after use.
  execFileSync("rm", ["-f", file]);
}
