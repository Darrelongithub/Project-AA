/**
 * Generates Package.appxmanifest from packaging/Package.appxmanifest.template.xml.
 *
 * Identity values come ONLY from identity.config.json (placeholder block
 * while the Step-0 gate is open). The MSIX version is package.json x.y.z
 * plus the Store-reserved fourth part: x.y.z.0.
 *
 * Usage:
 *   node scripts/generate-manifest.mjs [--out <path>] [--publisher <CN=...>]
 *   ARS_MSIX_PUBLISHER="CN=..." node scripts/generate-manifest.mjs
 * The publisher override exists for LOCAL sideload proof, where the
 * publisher must exactly match the ephemeral self-signed certificate.
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

export function buildManifest({ identity, shellVersion, publisherOverride, template }) {
  if (!/^\d+\.\d+\.\d+$/.test(shellVersion)) {
    throw new Error(`shell version must be x.y.z, got ${shellVersion}`);
  }
  const values = {
    __IDENTITY_NAME__: identity.identityName,
    __PUBLISHER__: (publisherOverride ?? "").trim() || identity.publisher,
    __PUBLISHER_DISPLAY_NAME__: identity.publisherDisplayName,
    __DISPLAY_NAME__: identity.displayName,
    __APPLICATION_ID__: identity.applicationId,
    __VERSION__: `${shellVersion}.0`,
  };
  let xml = template;
  for (const [key, value] of Object.entries(values)) {
    if (!value) throw new Error(`identity value missing for ${key}`);
    xml = xml.split(key).join(value);
  }
  // The shipped manifest carries no template comments.
  xml = xml.replace(/<!--[\s\S]*?-->/g, "").replace(/^\s*\n/, "");
  const leftover = xml.match(/__[A-Z_]+__/);
  if (leftover) throw new Error(`unsubstituted placeholder left in manifest: ${leftover[0]}`);
  if (/["<>&]/.test(values.__PUBLISHER_DISPLAY_NAME__.replace(/&amp;/g, "")) && values.__PUBLISHER_DISPLAY_NAME__.includes("<")) {
    throw new Error("publisher display name contains XML markup characters");
  }
  return xml;
}

export function loadIdentity() {
  const file = JSON.parse(readFileSync(join(root, "identity.config.json"), "utf8"));
  if (file.verified) {
    throw new Error("identity.config.json is marked verified — generate-manifest still reads the placeholder block on purpose. Switch it deliberately (own commit) before a Store build.");
  }
  return file;
}

function main() {
  const args = process.argv.slice(2);
  const outIndex = args.indexOf("--out");
  const pubIndex = args.indexOf("--publisher");
  const out = outIndex >= 0 ? resolve(args[outIndex + 1]) : join(root, "build", "Package.appxmanifest");
  const publisherOverride = pubIndex >= 0 ? args[pubIndex + 1] : process.env.ARS_MSIX_PUBLISHER;
  const identityFile = loadIdentity();
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const template = readFileSync(join(root, "packaging", "Package.appxmanifest.template.xml"), "utf8");
  const xml = buildManifest({ identity: identityFile.placeholder, shellVersion: pkg.version, publisherOverride, template });
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, xml, "utf8");
  console.log(`wrote ${out}`);
  console.log(`  Identity Name=${identityFile.placeholder.identityName} Version=${pkg.version}.0 Publisher=${(publisherOverride ?? "").trim() || identityFile.placeholder.publisher}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
