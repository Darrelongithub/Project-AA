import assert from "node:assert/strict";
import test from "node:test";
import { resolveBackendUrl, validateBackendUrl, LOCAL_PROOF_DEFAULT_BACKEND } from "../dist/config.js";

test("accepts http localhost with port and normalises to origin", () => {
  const r = validateBackendUrl("http://localhost:8080/");
  assert.equal(r.ok, true);
  assert.equal(r.origin, "http://localhost:8080");
});

test("accepts https hosted origin", () => {
  const r = validateBackendUrl("https://ars.example.test");
  assert.equal(r.ok, true);
  assert.equal(r.origin, "https://ars.example.test");
});

test("rejects malformed, credential-bearing, bind and path URLs in plain words", () => {
  for (const bad of ["not a url", "ftp://localhost:8080", "http://user:pass@localhost:8080", "http://0.0.0.0:8080", "http://localhost:8080/login", ""]) {
    const r = validateBackendUrl(bad);
    assert.equal(r.ok, false, bad);
    assert.equal(typeof r.reason, "string");
    assert.ok(r.reason.length > 10, bad);
  }
});

test("precedence: env beats saved beats build-default beats local-proof default", () => {
  assert.equal(resolveBackendUrl({ envUrl: "http://127.0.0.1:9000", savedUrl: "http://localhost:8080" }).source, "env");
  assert.equal(resolveBackendUrl({ savedUrl: "http://localhost:8080", buildDefaultUrl: "http://127.0.0.1:9000" }).source, "saved");
  assert.equal(resolveBackendUrl({ buildDefaultUrl: "http://127.0.0.1:9000" }).source, "build-default");
  const fallback = resolveBackendUrl({});
  assert.equal(fallback.ok, true);
  assert.equal(fallback.url, LOCAL_PROOF_DEFAULT_BACKEND);
  assert.equal(fallback.source, "local-proof-default");
});

test("loopback development opt-in is explicit config, not a URL validation bypass", () => {
  const off = resolveBackendUrl({ envUrl: "http://localhost:8080" });
  const on = resolveBackendUrl({ envUrl: "http://localhost:8080", allowInsecureDevelopment: true });
  assert.equal(off.ok && off.allowInsecureDevelopment, false);
  assert.equal(on.ok && on.allowInsecureDevelopment, true);
  assert.equal(resolveBackendUrl({ envUrl: "http://192.168.1.20:8080", allowInsecureDevelopment: true }).ok, true);
});

test("an invalid high-precedence value fails instead of silently falling through", () => {
  const r = resolveBackendUrl({ envUrl: "ht!tp://bad", savedUrl: "http://localhost:8080" });
  assert.equal(r.ok, false);
  assert.equal(r.source, "env");
});
