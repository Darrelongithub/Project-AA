/**
 * Identity + version consistency gate for the ARS desktop shell.
 * Run locally and in CI before packaging. Fails loudly on drift between
 * package.json, identity.config.json and the effective builder identity.
 * Usage: node scripts/check-identity.mjs
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const identity = JSON.parse(readFileSync(join(root, "identity.config.json"), "utf8"));
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

const fail = (msg) => { console.error(`IDENTITY CHECK FAILED: ${msg}`); process.exitCode = 1; };

if (!/^\d+\.\d+\.\d+$/.test(pkg.version)) fail(`package.json version "${pkg.version}" is not x.y.z`);
const msixVersion = `${pkg.version}.0`;

const active = identity.placeholder ?? {};
for (const key of ["identityName", "publisher", "publisherDisplayName", "displayName", "applicationId"]) {
  if (!active[key]) fail(`identity placeholder is missing ${key}`);
}
if (identity.verified !== true) {
  const labelled = `${active.identityName} ${active.publisherDisplayName} ${active.displayName}`.includes("LOCAL")
    || `${active.publisherDisplayName}`.includes("NOT FOR STORE");
  if (!labelled) fail("unverified identity must be obviously labelled as local-proof / NOT FOR STORE SUBMISSION");
  if (identity.ownerTranscribedUnverified?.publisher === active.publisher) {
    fail("active publisher equals the UNVERIFIED owner-transcribed value — Step-0 gate breached");
  }
} else {
  if (!identity.verification?.confirmedAt || !identity.verification?.source) {
    fail("verified=true but verification source/date not recorded");
  }
}

if (process.exitCode) process.exit(1);
console.log(JSON.stringify({
  ok: true,
  verified: identity.verified === true,
  status: identity.status,
  shellVersion: pkg.version,
  msixVersion,
  identityName: active.identityName,
  publisher: process.env.ARS_MSIX_PUBLISHER ?? active.publisher,
  publisherDisplayName: active.publisherDisplayName,
  displayName: active.displayName,
  applicationId: active.applicationId,
}, null, 2));
