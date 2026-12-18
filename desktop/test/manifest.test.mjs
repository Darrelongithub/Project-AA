import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { buildManifest } from "../scripts/generate-manifest.mjs";

const identity = JSON.parse(readFileSync(new URL("../identity.config.json", import.meta.url), "utf8"));
const template = readFileSync(new URL("../packaging/Package.appxmanifest.template.xml", import.meta.url), "utf8");

test("manifest carries placeholder identity, x.y.z.0 version and full-trust entry point", () => {
  const xml = buildManifest({ identity: identity.placeholder, shellVersion: "0.1.0", template });
  assert.ok(xml.includes(`Name="${identity.placeholder.identityName}"`));
  assert.ok(xml.includes(`Publisher="${identity.placeholder.publisher}"`));
  assert.ok(xml.includes('Version="0.1.0.0"'));
  assert.ok(xml.includes('EntryPoint="Windows.FullTrustApplication"'));
  assert.ok(xml.includes('Executable="ars-desktop.exe"'));
  assert.ok(xml.includes("runFullTrust"));
  assert.equal((xml.match(/<uap:Protocol Name="ars-desktop">/g) ?? []).length, 1);
  assert.ok(xml.includes('<uap:DisplayName>ARS Desktop Google return</uap:DisplayName>'));
  assert.ok(!/__[A-Z_]+__/.test(xml), "no placeholder survives");
});

test("sideload publisher override wins and bad versions are refused", () => {
  const xml = buildManifest({ identity: identity.placeholder, shellVersion: "1.2.3", publisherOverride: "CN=Test Cert", template });
  assert.ok(xml.includes('Publisher="CN=Test Cert"'));
  assert.ok(xml.includes('Version="1.2.3.0"'));
  assert.throws(() => buildManifest({ identity: identity.placeholder, shellVersion: "1.2", template }), /x\.y\.z/);
  assert.throws(() => buildManifest({ identity: { ...identity.placeholder, publisher: "" }, shellVersion: "1.2.3", template }), /missing/);
});

test("active identity stays placeholder-labelled while the gate is open", () => {
  if (identity.verified !== true) {
    const text = `${identity.placeholder.identityName} ${identity.placeholder.publisherDisplayName} ${identity.placeholder.displayName}`;
    assert.ok(text.includes("LOCAL"), text);
    assert.notEqual(identity.placeholder.publisher, identity.ownerTranscribedUnverified.publisher);
  }
});
