/**
 * electron-builder configuration for the ARS desktop shell.
 *
 * electron-builder only produces the unpacked Windows layout
 * (release/win-unpacked). The MSIX itself is packed by Microsoft's winapp
 * CLI from packaging/Package.appxmanifest.template.xml — the published
 * electron-builder 26.x line has no MSIX target (only legacy AppX), and
 * this project does not pin an alpha builder for a Store-gated artefact.
 * See docs/windows-desktop.md (§ Tooling choice) for the full comparison.
 *
 * Identity comes from ONE place — identity.config.json (Step-0 gate).
 * Never copy identity values into this file, CI YAML, or docs.
 *
 * Environment:
 *   ARS_BACKEND_URL  at RUNTIME selects the backend (never baked in unless
 *                    scripts/write-build-default.mjs ran before packaging).
 */
const fs = require("fs");
const path = require("path");

const root = __dirname;
const identityFile = JSON.parse(fs.readFileSync(path.join(root, "identity.config.json"), "utf8"));
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));

if (!/^\d+\.\d+\.\d+$/.test(pkg.version)) {
  throw new Error(`desktop package.json version must be x.y.z (got ${pkg.version}); the MSIX version is x.y.z.0 — see docs/windows-desktop.md bump policy`);
}
if (identityFile.verified) {
  throw new Error("identity.config.json says verified=true but packaging still reads the placeholder block — switch generate-manifest.mjs to the verified values deliberately, in its own commit, before a Store build.");
}
const identity = identityFile.placeholder;

const files = ["dist/**", "assets/**", "package.json"];
if (fs.existsSync(path.join(root, "build-default.json"))) {
  files.push("build-default.json");
}

module.exports = {
  appId: "com.ars.localproof.desktop",
  productName: identity.displayName,
  executableName: "ars-desktop",
  directories: { output: "release", buildResources: "build" },
  files,
  // Browser -> desktop Google return. The MSIX manifest declares the same
  // scheme for packaged Windows activation; main.ts strictly requires the
  // ars-desktop://auth/return authority and path. No identity value changes.
  protocols: [{ name: "ARS Desktop Google return", schemes: ["ars-desktop"] }],
  win: {
    target: [{ target: "dir", arch: ["x64"] }],
  },
  publish: null,
};
