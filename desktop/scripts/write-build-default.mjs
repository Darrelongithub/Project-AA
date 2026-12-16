/**
 * Bakes a build-time default backend URL into build-default.json.
 * Usage: ARS_BACKEND_URL=http://localhost:8080 node scripts/write-build-default.mjs
 * Without ARS_BACKEND_URL there is nothing to bake and no file is written:
 * the shell then falls back to the documented local-proof default.
 * Never bake a production host that does not exist.
 */
import { writeFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const target = join(root, "build-default.json");
const url = (process.env.ARS_BACKEND_URL ?? "").trim();

if (!url) {
  rmSync(target, { force: true });
  console.log("ARS_BACKEND_URL not set — no build-default.json baked (local-proof default applies)");
  process.exit(0);
}
let parsed;
try { parsed = new URL(url); } catch { console.error(`ARS_BACKEND_URL is not a valid URL: ${url}`); process.exit(1); }
if (parsed.protocol !== "http:" && parsed.protocol !== "https:") { console.error("ARS_BACKEND_URL must be http(s)"); process.exit(1); }
if (parsed.username || parsed.password) { console.error("ARS_BACKEND_URL must not contain credentials"); process.exit(1); }
writeFileSync(target, JSON.stringify({ backendUrl: parsed.origin }, null, 2) + "\n", "utf8");
console.log(`baked build-default backend: ${parsed.origin}`);
