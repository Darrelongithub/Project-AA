import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import {
  DesktopTransactionStore,
  desktopBrowserStartUrl,
  desktopCookieCommand,
  desktopExchangeUrl,
  desktopOAuthEntry,
  desktopOAuthHandoff,
  desktopReturnFromArgv,
  desktopVerifierChallenge,
  expectedDesktopPartitionSite,
  isSafeDesktopExchangeOrigin,
  parseDesktopBrowserStartResponse,
  parseDesktopExchangeResponse,
  parseDesktopSessionVerification,
  parseDesktopReturn,
  parseDesktopSessionCookie,
  storedDesktopCookieDeleteCommand,
  storedDesktopCookieMatches,
  storedDesktopCookieRestoreCommand,
  validateStoredDesktopCookie,
} from "../dist/auth-return.js";

const verifier = Buffer.alloc(32, 7).toString("base64url");
const wrongVerifier = Buffer.alloc(32, 8).toString("base64url");
const challenge = desktopVerifierChallenge(verifier);
const state = "a1".repeat(32);
const code = "b2".repeat(32);
const token = "c3".repeat(32);
const NOW = Date.parse("2026-12-18T12:00:00.000Z");
const expiresAt = new Date(NOW + 8 * 3600_000).toISOString();
const responseDate = new Date(NOW).toUTCString();
const identity = { staffId: 7, organizationId: 3 };
const ticket = "d4".repeat(32);
const returnUrl = `ars-desktop://auth/return?flow=signin&state=${state}&code=${code}`;

function cookieHeader(origin = "https://console.example.test", partitioned = false) {
  const secure = origin.startsWith("https:");
  const site = secure ? `SameSite=None; Secure;${partitioned ? " Partitioned;" : ""}` : "SameSite=Lax;";
  return `sid=${token}; Path=/; HttpOnly; ${site} Max-Age=28800`;
}

function expectedCookie(origin = "https://console.example.test", partitioned = false) {
  const parsed = parseDesktopSessionCookie(cookieHeader(origin, partitioned), { token, expiresAt }, origin, {
    now: NOW, responseDate, allowInsecureDevelopment: true,
  });
  assert.ok(parsed);
  return parsed;
}

function storedCookie(origin, expected, partitionKey) {
  const url = new URL(origin);
  return {
    name: "sid", value: token, domain: url.hostname, path: "/",
    expires: Math.floor(expected.expirationDate), httpOnly: true, secure: expected.secure,
    session: false, sameSite: expected.sameSite === "lax" ? "Lax" : "None", priority: "Medium",
    sourceScheme: url.protocol === "https:" ? "Secure" : "NonSecure",
    sourcePort: Number(url.port || (url.protocol === "https:" ? 443 : 80)),
    ...(partitionKey === undefined ? {} : { partitionKey }),
  };
}

test("PKCE values are canonical 256-bit values and S256 is independent", () => {
  assert.equal(verifier.length, 43);
  assert.equal(challenge, createHash("sha256").update(verifier).digest("base64url"));
  assert.notEqual(challenge, desktopVerifierChallenge(wrongVerifier));
  assert.equal(desktopVerifierChallenge("A".repeat(42)), null);
  assert.equal(desktopVerifierChallenge("A".repeat(44)), null);
  assert.equal(desktopVerifierChallenge("!".repeat(43)), null);
});

test("only the canonical flow/state/code deep link is accepted", () => {
  assert.deepEqual(parseDesktopReturn(returnUrl), { flow: "signin", state, code });
  assert.deepEqual(parseDesktopReturn(returnUrl.replace("flow=signin", "flow=mailbox")), { flow: "mailbox", state, code });
  for (const bad of [
    returnUrl.replace(`state=${state}&`, ""),
    returnUrl.replace(`&state=${state}`, `&challenge=${challenge}`),
    `ars-desktop://auth/return?state=${state}&code=${code}&flow=signin`,
    `${returnUrl}&flow=mailbox`,
    `${returnUrl}&backend=https://attacker.invalid`,
    `${returnUrl}&redirect=https://attacker.invalid`,
    `${returnUrl}#fragment`,
    returnUrl.replace("ars-desktop", "https"),
    returnUrl.replace("auth/return", "auth/other"),
    returnUrl.replace(state, state.toUpperCase()),
    ` ${returnUrl}`,
    `${returnUrl}\n`,
  ]) assert.equal(parseDesktopReturn(bad), null, bad);
});

test("protocol argv refuses ambiguous invocations without treating them as valid", () => {
  assert.deepEqual(desktopReturnFromArgv(["electron", "."]), { sawProtocol: false, link: null });
  assert.deepEqual(desktopReturnFromArgv(["electron", returnUrl]), { sawProtocol: true, link: { flow: "signin", state, code } });
  assert.deepEqual(desktopReturnFromArgv([returnUrl, returnUrl]), { sawProtocol: true, link: null });
  assert.deepEqual(desktopReturnFromArgv(["ars-desktop://auth/return?code=bad"]), { sawProtocol: true, link: null });
});

test("transaction store binds flow and exact origin, expires and consumes once", () => {
  const store = new DesktopTransactionStore(1000, 2);
  const transaction = store.create("signin", "https://console.example.test", NOW, { state, verifier });
  assert.ok(transaction);
  assert.equal(transaction.challenge, challenge);
  assert.equal(store.take(state, "mailbox", "https://console.example.test", NOW), null);
  assert.equal(store.take(state, "signin", "https://other.example.test", NOW), null);
  const taken = store.take(state, "signin", "https://console.example.test", NOW);
  assert.equal(taken.verifier, verifier);
  assert.equal(store.take(state, "signin", "https://console.example.test", NOW), null);

  const expiring = store.create("signin", "https://console.example.test", NOW, {
    state: Buffer.alloc(32, 4).toString("hex"), verifier: wrongVerifier,
  });
  assert.ok(expiring);
  assert.equal(store.take(expiring.state, "signin", "https://console.example.test", NOW + 1000), null);
});

test("handoff is fixed-flow and HTTPS with explicit loopback development opt-in", () => {
  const transaction = { state, challenge };
  const handoff = desktopOAuthHandoff("https://console.example.test/auth/google?ignored=1", "https://console.example.test", transaction);
  assert.ok(handoff);
  assert.equal(handoff.url, `https://console.example.test/auth/google?desktop=1&desktop_state=${state}&desktop_challenge=${challenge}`);
  assert.equal(handoff.url.includes(verifier), false);
  assert.equal(desktopOAuthEntry("https://console.example.test/settings/gmail/connect", "https://console.example.test").flow, "mailbox");
  const mailboxTarget = "https://console.example.test/settings/gmail/connect";
  assert.equal(desktopOAuthHandoff(mailboxTarget, "https://console.example.test", transaction), null);
  const mailbox = desktopOAuthHandoff(mailboxTarget, "https://console.example.test", transaction, false, ticket);
  assert.equal(mailbox.url, `${mailboxTarget}?desktop=1&desktop_state=${state}&desktop_challenge=${challenge}&desktop_ticket=${ticket}`);
  assert.equal(mailbox.url.includes(verifier), false);
  assert.equal(desktopOAuthHandoff("https://console.example.test/auth/google", "https://console.example.test", transaction, false, ticket), null);
  assert.equal(desktopBrowserStartUrl("https://console.example.test"), "https://console.example.test/auth/desktop/browser-start");
  assert.equal(desktopOAuthEntry("https://console.example.test/auth/google/callback", "https://console.example.test"), null);
  assert.equal(desktopOAuthEntry("https://attacker.invalid/auth/google", "https://console.example.test"), null);
  assert.equal(desktopOAuthHandoff("https://accounts.google.com/o/oauth2/v2/auth", "https://console.example.test", transaction), null);

  assert.equal(isSafeDesktopExchangeOrigin("http://localhost:8080"), false);
  assert.equal(isSafeDesktopExchangeOrigin("http://localhost:8080", true), true);
  assert.equal(isSafeDesktopExchangeOrigin("http://127.0.0.1:8080", true), true);
  assert.equal(isSafeDesktopExchangeOrigin("http://[::1]:8080", true), true);
  assert.equal(isSafeDesktopExchangeOrigin("http://192.168.1.20:8080", true), false);
  assert.equal(isSafeDesktopExchangeOrigin("http://example.test", true), false);
  assert.equal(desktopExchangeUrl("http://localhost:8080"), null);
  assert.equal(desktopExchangeUrl("http://localhost:8080", true), "http://localhost:8080/auth/desktop/exchange");
  assert.equal(desktopOAuthHandoff("http://localhost:8080/auth/google", "http://localhost:8080", transaction), null);
  assert.ok(desktopOAuthHandoff("http://localhost:8080/auth/google", "http://localhost:8080", transaction, true));
});

test("exchange JSON is strict about purpose, identity, shape, token and expiry", () => {
  const valid = { ok: true, purpose: "signin", ...identity, session: { token, expiresAt } };
  assert.deepEqual(parseDesktopExchangeResponse(valid, "signin", NOW), { token, expiresAt, ...identity });
  for (const bad of [
    null, {}, { ...valid, purpose: "mailbox" }, { ...valid, extra: true },
    { ok: true, purpose: "signin", session: { token, expiresAt } },
    { ...valid, staffId: 0 }, { ...valid, organizationId: "3" },
    { ...valid, session: { token, expiresAt, csrf: "no" } },
    { ...valid, session: { token: "bad", expiresAt } },
    { ...valid, session: { token, expiresAt: new Date(NOW - 1).toISOString() } },
    { ...valid, session: { token, expiresAt: new Date(NOW + 9 * 3600_000).toISOString() } },
    { ...valid, session: { token, expiresAt: "2026-12-18T20:00:00Z" } },
  ]) assert.equal(parseDesktopExchangeResponse(bad, "signin", NOW), null);
});

test("mailbox ticket and authenticated-frame identity parsers are exact", () => {
  assert.deepEqual(parseDesktopBrowserStartResponse({ ok: true, purpose: "mailbox", ticket }), { ticket });
  for (const bad of [
    null, { ok: true, purpose: "signin", ticket },
    { ok: true, purpose: "mailbox", ticket, session: token },
    { ok: true, purpose: "mailbox", ticket, verifier },
    { ok: true, purpose: "mailbox", ticket: "bad" },
  ]) assert.equal(parseDesktopBrowserStartResponse(bad), null);
  const verified = { ok: true, purpose: "mailbox", ...identity };
  assert.equal(parseDesktopSessionVerification(verified, "mailbox", identity), true);
  assert.equal(parseDesktopSessionVerification(verified, "signin", identity), false);
  assert.equal(parseDesktopSessionVerification(verified, "mailbox", { staffId: 8, organizationId: 3 }), false);
  assert.equal(parseDesktopSessionVerification({ ...verified, token }, "mailbox", identity), false);
  assert.equal(parseDesktopSessionVerification({ ...verified, ok: false }, "mailbox", identity), false);
});

test("session Set-Cookie parsing preserves attributes and rejects downgrade or ambiguity", () => {
  const local = parseDesktopSessionCookie(cookieHeader("http://localhost:8080"), { token, expiresAt }, "http://localhost:8080", {
    now: NOW, responseDate, allowInsecureDevelopment: true,
  });
  assert.equal(local.sameSite, "lax");
  assert.equal(local.secure, false);
  assert.equal(local.partitioned, false);
  assert.equal(parseDesktopSessionCookie(cookieHeader("http://localhost:8080"), { token, expiresAt }, "http://localhost:8080", {
    now: NOW, responseDate,
  }), null);
  for (const bad of [
    cookieHeader("https://localhost:8080"),
    cookieHeader("http://localhost:8080", true).replace("SameSite=Lax;", "SameSite=None; Secure; Partitioned;"),
  ]) {
    assert.equal(parseDesktopSessionCookie(bad, { token, expiresAt }, "http://localhost:8080", {
      now: NOW, responseDate, allowInsecureDevelopment: true,
    }), null);
  }

  const secure = expectedCookie();
  assert.equal(secure.sameSite, "no_restriction");
  assert.equal(secure.secure, true);
  assert.equal(secure.partitioned, false);
  const partitioned = expectedCookie("https://console.example.test", true);
  assert.equal(partitioned.partitioned, true);

  for (const bad of [
    cookieHeader().replace(token, Buffer.alloc(32, 9).toString("hex")),
    `${cookieHeader()}; Domain=console.example.test`,
    `${cookieHeader()}; Expires=Wed, 18 Dec 2026 20:00:00 GMT`,
    `${cookieHeader()}; HttpOnly`,
    `${cookieHeader()}; SameSite=Lax`,
    cookieHeader().replace("Max-Age=28800", "Max-Age=3600"),
    cookieHeader().replace("SameSite=None; Secure;", "SameSite=None;"),
    cookieHeader().replace("SameSite=None; Secure;", "SameSite=Lax;"),
    cookieHeader("https://console.example.test", true).replace("SameSite=None", "SameSite=Lax"),
    `${cookieHeader()}; Unknown=x`,
  ]) {
    assert.equal(parseDesktopSessionCookie(bad, { token, expiresAt }, "https://console.example.test", {
      now: NOW, responseDate,
    }), null, bad);
  }
});

test("CDP commands include source scheme/port and explicit CHIPS identity", () => {
  const origin = "https://console.example.test:8443";
  const partitioned = expectedCookie(origin, true);
  const command = desktopCookieCommand(origin, partitioned);
  assert.equal(command.url, `${origin}/`);
  assert.equal(command.sourceScheme, "Secure");
  assert.equal(command.sourcePort, 8443);
  assert.equal(command.sameSite, "None");
  assert.deepEqual(command.partitionKey, { topLevelSite: "https://example.test", hasCrossSiteAncestor: false });
  assert.equal("domain" in command, false);
  const ordinary = desktopCookieCommand(origin, expectedCookie(origin));
  assert.equal("partitionKey" in ordinary, false);
  assert.equal(desktopCookieCommand("http://localhost:8080", { ...partitioned, secure: false }), null);
});

test("read-back accepts Chromium-normalized site keys but refuses wrong or opaque identity", () => {
  assert.equal(expectedDesktopPartitionSite("https://console.example.com:8443"), "https://example.com");
  assert.equal(expectedDesktopPartitionSite("https://console.github.io:8443"), "https://console.github.io");
  assert.equal(expectedDesktopPartitionSite("https://[::1]:8443"), "https://[::1]");
  assert.equal(expectedDesktopPartitionSite("https://localhost:8443"), "https://localhost");
  assert.equal(expectedDesktopPartitionSite("http://localhost:8080"), null);
  const origin = "https://console.example.test:8443";
  const expected = expectedCookie(origin, true);
  // Chromium schemeful-site serialization uses eTLD+1 and default port, not
  // the backend origin string. Frame-specific getCookies proves usability.
  const stored = storedCookie(origin, expected, { topLevelSite: "https://example.test", hasCrossSiteAncestor: false });
  assert.equal(storedDesktopCookieMatches(stored, origin, expected, NOW), true);
  assert.equal(validateStoredDesktopCookie([stored], origin, expected, NOW), true);
  for (const bad of [
    { ...stored, partitionKey: { topLevelSite: "https://other.test", hasCrossSiteAncestor: false } },
    { ...stored, partitionKey: { topLevelSite: "https://example.test:8443", hasCrossSiteAncestor: false } },
    { ...stored, partitionKey: { topLevelSite: "https://example.test", hasCrossSiteAncestor: true } },
    { ...stored, partitionKeyOpaque: true },
    { ...stored, partitionKey: undefined },
    { ...stored, domain: ".console.example.test" },
    { ...stored, sourcePort: 443 },
    { ...stored, sourceScheme: "NonSecure" },
    { ...stored, session: true },
    { ...stored, expires: expected.expirationDate + 10 },
    { ...stored, sameSite: "Lax" },
  ]) assert.equal(storedDesktopCookieMatches(bad, origin, expected, NOW), false);

  const ordinary = expectedCookie(origin);
  const unpartitioned = storedCookie(origin, ordinary);
  assert.equal(storedDesktopCookieMatches(unpartitioned, origin, ordinary, NOW), true);
  assert.equal(storedDesktopCookieMatches({ ...unpartitioned, partitionKey: { topLevelSite: "https://example.test", hasCrossSiteAncestor: false } }, origin, ordinary, NOW), false);

  const ipv6Origin = "http://[::1]:8080";
  const ipv6Expected = expectedCookie(ipv6Origin);
  assert.equal(storedDesktopCookieMatches(storedCookie(ipv6Origin, ipv6Expected), ipv6Origin, ipv6Expected, NOW), true);
});

test("delete and rollback commands retain the actual partition key and refuse opaque keys", () => {
  const origin = "https://console.example.test:8443";
  const expected = expectedCookie(origin, true);
  const stored = storedCookie(origin, expected, { topLevelSite: "https://example.test", hasCrossSiteAncestor: false });
  const deleted = storedDesktopCookieDeleteCommand(origin, stored);
  const restored = storedDesktopCookieRestoreCommand(origin, stored);
  assert.deepEqual(deleted.partitionKey, stored.partitionKey);
  assert.deepEqual(restored.partitionKey, stored.partitionKey);
  assert.equal(restored.sourcePort, 8443);
  assert.equal(restored.expires, stored.expires);
  assert.equal(storedDesktopCookieDeleteCommand(origin, { ...stored, partitionKeyOpaque: true }), null);
  assert.equal(storedDesktopCookieRestoreCommand(origin, { ...stored, partitionKeyOpaque: true }), null);
  assert.equal(storedDesktopCookieDeleteCommand(origin, { ...stored, partitionKey: { topLevelSite: origin, hasCrossSiteAncestor: false } }), null);
  assert.equal(storedDesktopCookieRestoreCommand(origin, { ...stored, partitionKey: { topLevelSite: origin, hasCrossSiteAncestor: false } }), null);
});
