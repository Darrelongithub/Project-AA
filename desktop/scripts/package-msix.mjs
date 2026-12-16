/**
 * Builds the ARS desktop MSIX (Windows only for the packing step).
 *
 * Pipeline (stable tools only — see docs/windows-desktop.md):
 *   1. identity + version gate   (scripts/check-identity.mjs)
 *   2. shell build               (tsc + local pages)
 *   3. unpacked layout           (electron-builder --win dir)
 *   4. stage Assets + manifest   (build/appx -> win-unpacked/Assets,
 *                                 scripts/generate-manifest.mjs)
 *   5. MSIX pack                 (Microsoft winapp CLI: npx winapp pack)
 *
 * Signing:
 *   - Default: UNSIGNED package. That is the Store-submission shape (the
 *     Store re-signs) and it is labelled NOT FOR STORE SUBMISSION while
 *     the Step-0 identity gate is open. It cannot be installed as-is.
 *   - Local sideload proof: set ARS_CERT_FILE (+ ARS_CERT_PASSWORD) to an
 *     EPHEMERAL self-signed .pfx whose Subject equals ARS_MSIX_PUBLISHER.
 *     scripts/windows/sideload-smoke.ps1 creates one on the fly. Never
 *     commit a certificate; never buy one for this workstream (KES 0).
 *
 * Usage: node scripts/package-msix.mjs [--output-dir <dir>]
 * Prints a JSON summary (artefact, bytes, sha256) on success.
 */
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const outIndex = args.indexOf("--output-dir");
const outputDir = outIndex >= 0 ? resolve(args[outIndex + 1]) : join(root, "release", "msix");

function run(command, commandArgs, options = {}) {
  console.log(`> ${command} ${commandArgs.join(" ")}`);
  const result = spawnSync(command, commandArgs, { cwd: root, stdio: "inherit", shell: process.platform === "win32", ...options });
  if (result.status !== 0) {
    console.error(`FAILED (${result.status}): ${command} ${commandArgs.join(" ")}`);
    process.exit(result.status ?? 1);
  }
}

run(process.execPath, ["scripts/check-identity.mjs"]);
run(process.platform === "win32" ? "npm.cmd" : "npm", ["run", "build"]);
run(process.platform === "win32" ? "npm.cmd" : "npm", ["run", "pack:dir"]);

const unpacked = join(root, "release", "win-unpacked");
if (!existsSync(join(unpacked, "ars-desktop.exe"))) {
  console.error(`unpacked layout missing ars-desktop.exe at ${unpacked}`);
  process.exit(1);
}

// Stage MSIX assets + generated manifest inside the layout.
cpSync(join(root, "build", "appx"), join(unpacked, "Assets"), { recursive: true });
run(process.execPath, ["scripts/generate-manifest.mjs", "--out", join(root, "build", "Package.appxmanifest")]);

if (process.platform !== "win32") {
  console.log(JSON.stringify({
    ok: false, stage: "staged-layout-only",
    detail: "MSIX packing (winapp/makeappx) requires Windows. The unpacked layout, Assets and Package.appxmanifest are staged; run this script on Windows or in the windows-desktop CI workflow to produce the .msix.",
    unpacked,
    manifest: join(root, "build", "Package.appxmanifest"),
  }, null, 2));
  process.exit(2);
}

mkdirSync(outputDir, { recursive: true });
for (const file of readdirSync(outputDir)) if (file.endsWith(".msix")) rmSync(join(outputDir, file));

const packArgs = ["winapp", "package", unpacked, "--output", outputDir, "--manifest", join(root, "build", "Package.appxmanifest")];
if (process.env.ARS_CERT_FILE) {
  packArgs.push("--cert", process.env.ARS_CERT_FILE);
  if (process.env.ARS_CERT_PASSWORD) packArgs.push("--cert-password", process.env.ARS_CERT_PASSWORD);
} else if (process.env.ARS_MSIX_NO_SIGN === "1") {
  packArgs.push("--no-sign");
}
run("npx.cmd", packArgs);

const produced = readdirSync(outputDir).filter((f) => f.endsWith(".msix")).map((f) => join(outputDir, f));
if (produced.length !== 1) {
  console.error(`expected exactly one .msix in ${outputDir}, found: ${produced.join(", ") || "none"}`);
  process.exit(1);
}
const bytes = readFileSync(produced[0]);
console.log(JSON.stringify({
  ok: true,
  artefact: produced[0],
  bytes: bytes.length,
  sha256: createHash("sha256").update(bytes).digest("hex"),
  signed: Boolean(process.env.ARS_CERT_FILE),
  note: process.env.ARS_CERT_FILE
    ? "Signed with an ephemeral self-signed LOCAL PROOF certificate. NOT FOR STORE SUBMISSION."
    : "Unsigned Store-shaped package (Store re-signs on submission). NOT FOR STORE SUBMISSION while the identity gate is open.",
}, null, 2));
