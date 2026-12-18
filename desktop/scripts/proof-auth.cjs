/*
 * CI-only pinned-Electron + real-Edge + real-ARS authentication proof.
 *   electron scripts/proof-auth.cjs --write
 *   electron scripts/proof-auth.cjs --read
 *
 * The write phase clicks the real shell UI, uses a real Edge process for the
 * marked system-browser flow, and activates the canonical deep link in a second
 * Electron process. Google is stubbed by proof-backend.ts. The read phase is a
 * fresh Electron process using the same persistent partition and real ARS admin
 * endpoint. No certificate verification is disabled and no secrets are logged.
 */
const fs = require("node:fs");
const path = require("node:path");
const { app, BrowserWindow, shell } = require("electron");
const { chromium } = require("playwright-core");
const desktopCookies = require("../dist/desktop-cookies.js");
const { DesktopCookieTransport } = desktopCookies;
const authReturn = require("../dist/auth-return.js");
const { desktopReturnFromArgv } = authReturn;

const phase = process.argv.includes("--read") ? "read" : process.argv.includes("--write") ? "write" : null;
const origin = process.env.ARS_PROOF_ORIGIN || "";
const userData = process.env.ARS_PROOF_USER_DATA || "";
const outPath = process.env.ARS_PROOF_OUT || "";
const writeResultPath = process.env.ARS_PROOF_WRITE_RESULT || "";
const controlKey = process.env.ARS_PROOF_CONTROL_KEY || "";
const edgePath = process.env.ARS_PROOF_EDGE || "";
const identity = { staffId: 1, organizationId: 1 };

class ProofError extends Error {}
function proofAssert(condition, message) {
  if (!condition) throw new ProofError(message);
}

const result = {
  ok: false,
  phase,
  stage: "boot",
  platform: process.platform,
  arch: process.arch,
  runtime: {
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
  },
};

const diagnostics = { fetch: {}, cookies: {}, parsers: {}, transactions: {}, cdp: {} };
let diagnosticsInstalled = false;
function diagnosticBucket(group, key) {
  if (!diagnostics[group][key]) diagnostics[group][key] = { calls: 0, resolved: 0, failed: 0 };
  return diagnostics[group][key];
}

function recordDiagnosticError(bucket, error) {
  const name = error instanceof Error && ["Error", "TypeError", "AbortError", "TimeoutError"].includes(error.name)
    ? error.name : "Other";
  const message = error instanceof Error ? error.message.toLowerCase() : "";
  const flags = ["timeout", "attach", "debugger", "navigat", "closed", "permission", "certificate"]
    .filter((flag) => message.includes(flag));
  const key = `${name}:${flags.join(",") || "unspecified"}`;
  bucket.errorClasses ??= {};
  bucket.errorClasses[key] = (bucket.errorClasses[key] ?? 0) + 1;
}

function installProofDiagnostics() {
  if (diagnosticsInstalled) return;
  diagnosticsInstalled = true;
  const originalFetch = globalThis.fetch;
  const knownPaths = new Set([
    "/auth/desktop/exchange",
    "/auth/desktop/browser-start",
    "/auth/desktop/session",
    "/__proof/state",
  ]);
  globalThis.fetch = async (input, init) => {
    let key = "invalid";
    try {
      const raw = typeof input === "string" || input instanceof URL
        ? String(input)
        : typeof Request !== "undefined" && input instanceof Request ? input.url : "";
      const url = new URL(raw);
      key = url.origin === origin && knownPaths.has(url.pathname) ? url.pathname : "other";
    } catch { /* retain the fixed invalid bucket */ }
    const bucket = diagnosticBucket("fetch", key);
    bucket.calls += 1;
    try {
      const response = await originalFetch.call(globalThis, input, init);
      bucket.resolved += 1;
      const status = String(response.status);
      bucket.statuses ??= {};
      bucket.statuses[status] = (bucket.statuses[status] ?? 0) + 1;
      const contentType = (response.headers.get("content-type") ?? "").split(";", 1)[0].trim().toLowerCase();
      const safeType = ["application/json", "text/html", "text/plain"].includes(contentType) ? contentType : "other";
      bucket.contentTypes ??= {};
      bucket.contentTypes[safeType] = (bucket.contentTypes[safeType] ?? 0) + 1;
      const setCookies = typeof response.headers.getSetCookie === "function" ? response.headers.getSetCookie() : [];
      const cookieCount = String(setCookies.length);
      bucket.setCookieCounts ??= {};
      bucket.setCookieCounts[cookieCount] = (bucket.setCookieCounts[cookieCount] ?? 0) + 1;
      const originalMethod = response.text;
      const originalText = originalMethod.bind(response);
      response.text = async () => {
        bucket.textCalls = (bucket.textCalls ?? 0) + 1;
        try {
          const text = await originalText();
          bucket.textResolved = (bucket.textResolved ?? 0) + 1;
          const size = text.length === 0 ? "empty" : text.length <= 16_384 ? "valid" : "tooLarge";
          bucket.textSizes ??= {};
          bucket.textSizes[size] = (bucket.textSizes[size] ?? 0) + 1;
          return text;
        } catch (error) {
          bucket.textFailed = (bucket.textFailed ?? 0) + 1;
          throw error;
        }
      };
      proofAssert(response.text !== originalMethod, "proof response instrumentation could not be installed");
      return response;
    } catch (error) {
      bucket.failed += 1;
      recordDiagnosticError(bucket, error);
      const name = error instanceof Error && ["TypeError", "AbortError", "TimeoutError"].includes(error.name)
        ? error.name : "Other";
      bucket.errorNames ??= {};
      bucket.errorNames[name] = (bucket.errorNames[name] ?? 0) + 1;
      throw error;
    }
  };

  for (const name of ["readCurrentDesktopSession", "installDesktopSessionCookie"]) {
    const original = desktopCookies[name];
    proofAssert(typeof original === "function", "proof cookie instrumentation is unavailable");
    const wrapped = async function (...args) {
      const bucket = diagnosticBucket("cookies", name);
      bucket.calls += 1;
      try {
        const value = await original.apply(this, args);
        bucket.resolved += 1;
        if (value === null) bucket.null = (bucket.null ?? 0) + 1;
        if (value === true) bucket.true = (bucket.true ?? 0) + 1;
        if (value === false) bucket.false = (bucket.false ?? 0) + 1;
        return value;
      } catch (error) {
        bucket.failed += 1;
        throw error;
      }
    };
    desktopCookies[name] = wrapped;
    proofAssert(desktopCookies[name] === wrapped, "proof cookie wrapper could not be installed");
  }

  for (const name of ["parseDesktopExchangeResponse", "parseDesktopSessionCookie", "parseDesktopBrowserStartResponse"]) {
    const original = authReturn[name];
    proofAssert(typeof original === "function", "proof parser instrumentation is unavailable");
    const wrapped = function (...args) {
      const bucket = diagnosticBucket("parsers", name);
      bucket.calls += 1;
      try {
        const value = original.apply(this, args);
        bucket.resolved += 1;
        const outcome = value === null ? "null" : value === false ? "false" : value === true ? "true" : "value";
        bucket.outcomes ??= {};
        bucket.outcomes[outcome] = (bucket.outcomes[outcome] ?? 0) + 1;
        return value;
      } catch (error) {
        bucket.failed += 1;
        throw error;
      }
    };
    authReturn[name] = wrapped;
    proofAssert(authReturn[name] === wrapped, "proof parser wrapper could not be installed");
  }

  const originalTake = authReturn.DesktopTransactionStore?.prototype?.take;
  proofAssert(typeof originalTake === "function", "proof transaction instrumentation is unavailable");
  const wrappedTake = function (...args) {
    const bucket = diagnosticBucket("transactions", "take");
    bucket.calls += 1;
    try {
      const value = originalTake.apply(this, args);
      bucket.resolved += 1;
      const outcome = value === null ? "null" : "value";
      bucket.outcomes ??= {};
      bucket.outcomes[outcome] = (bucket.outcomes[outcome] ?? 0) + 1;
      return value;
    } catch (error) {
      bucket.failed += 1;
      throw error;
    }
  };
  authReturn.DesktopTransactionStore.prototype.take = wrappedTake;
  proofAssert(authReturn.DesktopTransactionStore.prototype.take === wrappedTake,
    "proof transaction wrapper could not be installed");

  const originalSend = DesktopCookieTransport.prototype.send;
  proofAssert(typeof originalSend === "function", "proof CDP instrumentation is unavailable");
  const safeCdpMethods = new Set([
    "Network.enable", "Page.enable", "Network.getAllCookies", "Network.getCookies",
    "Network.setCookie", "Network.deleteCookies",
  ]);
  const wrappedSend = async function (method, params) {
    const key = safeCdpMethods.has(method) ? method : "other";
    const bucket = diagnosticBucket("cdp", key);
    bucket.calls += 1;
    try {
      const value = await originalSend.call(this, method, params);
      bucket.resolved += 1;
      return value;
    } catch (error) {
      bucket.failed += 1;
      recordDiagnosticError(bucket, error);
      throw error;
    }
  };
  DesktopCookieTransport.prototype.send = wrappedSend;
  proofAssert(DesktopCookieTransport.prototype.send === wrappedSend, "proof CDP wrapper could not be installed");

  const originalClose = DesktopCookieTransport.prototype.close;
  proofAssert(typeof originalClose === "function", "proof close instrumentation is unavailable");
  const wrappedClose = function (...args) {
    const bucket = diagnosticBucket("cdp", "close");
    bucket.calls += 1;
    try {
      const value = originalClose.apply(this, args);
      bucket.resolved += 1;
      return value;
    } catch (error) {
      bucket.failed += 1;
      recordDiagnosticError(bucket, error);
      throw error;
    }
  };
  DesktopCookieTransport.prototype.close = wrappedClose;
  proofAssert(DesktopCookieTransport.prototype.close === wrappedClose, "proof close wrapper could not be installed");

  const originalOpen = DesktopCookieTransport.open;
  proofAssert(typeof originalOpen === "function", "proof transport instrumentation is unavailable");
  const wrappedOpen = async function (...args) {
    const bucket = diagnosticBucket("cdp", "DesktopCookieTransport.open");
    bucket.calls += 1;
    try {
      const value = await originalOpen.apply(DesktopCookieTransport, args);
      bucket.resolved += 1;
      return value;
    } catch (error) {
      bucket.failed += 1;
      recordDiagnosticError(bucket, error);
      throw error;
    }
  };
  DesktopCookieTransport.open = wrappedOpen;
  proofAssert(DesktopCookieTransport.open === wrappedOpen, "proof transport wrapper could not be installed");

  const originalVerify = DesktopCookieTransport.prototype.verifyDesktopSession;
  proofAssert(typeof originalVerify === "function", "proof verification instrumentation is unavailable");
  const wrappedVerify = async function (...args) {
    const bucket = diagnosticBucket("cookies", "verifyDesktopSession");
    bucket.calls += 1;
    try {
      const value = await originalVerify.apply(this, args);
      bucket.resolved += 1;
      if (value === null) bucket.null = (bucket.null ?? 0) + 1;
      return value;
    } catch (error) {
      bucket.failed += 1;
      throw error;
    }
  };
  DesktopCookieTransport.prototype.verifyDesktopSession = wrappedVerify;
  proofAssert(DesktopCookieTransport.prototype.verifyDesktopSession === wrappedVerify,
    "proof verification wrapper could not be installed");
}

let stage = "boot";
let browser = null;
let context = null;
let transport = null;
let finished = false;
let watchdog = null;
let deepLinkActivations = 0;
let protocolInvocations = 0;
let malformedDeepLinkActivations = 0;
let lastActivatedFlow = null;
let externalLaunches = 0;
let passwordResumes = 0;
let lastState = null;
let lastCookie = null;
const pages = [];
const drivers = new Set();

function setStage(value) {
  stage = value;
  result.stage = value;
}

function writeResult() {
  result.ok = Boolean(result.ok);
  result.stage = stage;
  result.deepLinkActivations = deepLinkActivations;
  result.protocolInvocations = protocolInvocations;
  result.malformedDeepLinkActivations = malformedDeepLinkActivations;
  if (lastActivatedFlow) result.lastActivatedFlow = lastActivatedFlow;
  result.externalLaunches = externalLaunches;
  result.passwordResumes = passwordResumes;
  if (lastState) result.arsProofState = lastState;
  if (lastCookie) result.cookie = lastCookie;
  result.diagnostics = diagnostics;
  if (!outPath) return;
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(result, null, 2) + "\n", { mode: 0o600 });
}

function safeLocation(raw) {
  try {
    const url = new URL(raw);
    if (url.protocol === "http:" || url.protocol === "https:") {
      return {
        origin: url.origin,
        pathname: /^\/[A-Za-z0-9/_-]{0,160}$/.test(url.pathname) ? url.pathname : null,
      };
    }
    return { scheme: url.protocol.replace(/:$/, "") };
  } catch {
    return { scheme: "unknown" };
  }
}

async function captureFailureEvidence() {
  try { await readControlState(); } catch { /* backend may not be available */ }
  const win = visibleMainWindow();
  if (win) {
    try {
      const value = await win.webContents.executeJavaScript(`(() => ({
        loginForm: Boolean(document.querySelector('#login-username')),
        proofAdmin: document.body ? document.body.innerText.includes('Proof Admin') : false,
        handoff: Boolean(document.querySelector('#return-copy')),
        returnError: Boolean(document.querySelector('#error') && !document.querySelector('#error').hidden),
        unreachable: document.title.includes('service unreachable'),
        certificateError: document.body ? document.body.innerText.includes('secure connection') : false,
        localPage: location.protocol === 'file:' ? location.pathname.split('/').pop() : ''
      }))()`);
      if (value && typeof value === "object") {
        result.mainStatus = {
          ...safeLocation(win.webContents.getURL()),
          loginForm: value.loginForm === true,
          proofAdmin: value.proofAdmin === true,
          handoff: value.handoff === true,
          returnError: value.returnError === true,
          unreachable: value.unreachable === true,
          certificateError: value.certificateError === true,
          localPage: typeof value.localPage === "string" && /^[a-z-]+\.html$/.test(value.localPage)
            ? value.localPage : null,
        };
      }
    } catch { /* the main window may be navigating or destroyed */ }
  }
  result.externalPageLocations = pages.map((page) => {
    try { return safeLocation(page.url()); } catch { return { scheme: "unknown" }; }
  });
}

async function finish(ok, error) {
  if (finished) return;
  finished = true;
  if (watchdog) clearTimeout(watchdog);
  result.ok = ok;
  if (error) {
    result.error = error instanceof ProofError
      ? error.message
      : error instanceof Error ? error.name : "Error";
  }
  if (!ok) {
    try { await captureFailureEvidence(); } catch { /* best-effort non-secret diagnostics */ }
  }
  for (const page of pages.splice(0)) {
    try { await page.close(); } catch { /* already closed */ }
  }
  if (transport) {
    transport.close();
    transport = null;
  }
  if (browser) {
    try { await browser.close(); } catch { /* best-effort proof cleanup */ }
    browser = null;
    context = null;
  }
  await Promise.allSettled([...drivers]);
  drivers.clear();
  try { writeResult(); } catch { app.exit(1); return; }
  app.exit(ok ? 0 : 1);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(probe, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { if (await probe()) return; } catch { /* navigation in progress */ }
    await sleep(250);
  }
  throw new ProofError(`timeout during ${stage}`);
}

function visibleMainWindow() {
  const windows = BrowserWindow.getAllWindows().filter((win) => !win.webContents.isDestroyed());
  return windows.find((win) => win.isVisible()) ?? windows[0] ?? null;
}

async function mainEvaluates(expression) {
  const win = visibleMainWindow();
  if (!win) return false;
  try { return await win.webContents.executeJavaScript(expression) === true; } catch { return false; }
}

function originAt(pathname) {
  return `location.origin === ${JSON.stringify(origin)} && location.pathname === ${JSON.stringify(pathname)}`;
}

async function clickMain(selector) {
  const clicked = await mainEvaluates(`(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    if (!element) return false;
    element.click();
    return true;
  })()`);
  proofAssert(clicked, `control not found during ${stage}`);
}

async function readControlState() {
  const response = await fetch(`${origin}/__proof/state`, {
    headers: { "x-ars-proof": controlKey, accept: "application/json" },
    cache: "no-store",
    signal: AbortSignal.timeout(5000),
  });
  proofAssert(response.status === 200, "proof state endpoint refused the request");
  const value = await response.json();
  proofAssert(value && typeof value === "object", "invalid proof state");
  const counters = {};
  for (const key of ["providerAuthorizations", "identityCallbacks", "mailboxCallbacks", "passwordResumes", "identityProofs"]) {
    proofAssert(Number.isInteger(value[key]) && value[key] >= 0, "invalid proof state counter");
    counters[key] = value[key];
  }
  lastState = counters;
  return counters;
}

async function getBrowserContext() {
  if (context) return context;
  proofAssert(fs.existsSync(edgePath), "Microsoft Edge was not found");
  browser = await chromium.launch({
    executablePath: edgePath,
    headless: false,
    args: [
      "--no-first-run",
      "--no-proxy-server",
      "--host-resolver-rules=MAP accounts.google.com 127.0.0.1",
    ],
  });
  result.browser = {
    name: "Microsoft Edge",
    version: browser.version(),
    headless: false,
    certificateVerification: "enabled",
    providerMapping: "accounts.google.com to loopback (CI only)",
  };
  context = await browser.newContext({ ignoreHTTPSErrors: false });
  return context;
}

async function driveExternalPage(page, target, expectedActivation) {
  let submittedLogin = false;
  // Do not await this navigation before polling: an external-protocol redirect
  // may intentionally abort the page's navigation after activating Electron.
  void page.goto(target, { waitUntil: "domcontentloaded", timeout: 20_000 }).catch(() => {});
  const deadline = Date.now() + 60_000;
  while (!finished && Date.now() < deadline && deepLinkActivations < expectedActivation) {
    try {
      const current = new URL(page.url());
      if (current.origin === origin && current.pathname === "/login" && !submittedLogin
        && await page.locator("#login-username").count() === 1) {
        await page.locator("#login-username").fill("proof.admin");
        await page.locator("#login-password").fill("Proof-A1-pass");
        passwordResumes += 1;
        submittedLogin = true;
        await page.locator('form[action="/login"] button[type="submit"]').click({ noWaitAfter: true });
      }
    } catch { /* the deep-link navigation may have closed the document */ }
    await sleep(250);
  }
  proofAssert(deepLinkActivations >= expectedActivation, "Edge did not activate the canonical deep link");
}

async function closeExternalPages() {
  for (const page of pages.splice(0)) {
    try { await page.close(); } catch { /* already closed */ }
  }
  await Promise.allSettled([...drivers]);
  drivers.clear();
}

function validateMarkedTarget(target) {
  const url = new URL(target);
  proofAssert(url.origin === origin, "unexpected external origin");
  const flow = url.pathname === "/auth/google" ? "signin"
    : url.pathname === "/settings/gmail/connect" ? "mailbox" : null;
  proofAssert(flow !== null, "unexpected external path");
  const expectedKeys = flow === "mailbox"
    ? "desktop,desktop_challenge,desktop_state,desktop_ticket"
    : "desktop,desktop_challenge,desktop_state";
  proofAssert([...url.searchParams.keys()].sort().join(",") === expectedKeys, "non-canonical marked start");
  proofAssert(url.searchParams.get("desktop") === "1", "missing desktop marker");
  proofAssert(/^[a-f0-9]{64}$/.test(url.searchParams.get("desktop_state") || ""), "invalid desktop state");
  proofAssert(/^[A-Za-z0-9_-]{43}$/.test(url.searchParams.get("desktop_challenge") || ""), "invalid desktop challenge");
  if (flow === "mailbox") {
    proofAssert(/^[a-f0-9]{64}$/.test(url.searchParams.get("desktop_ticket") || ""), "invalid mailbox ticket");
  }
}

function sessionCookies(cookies) {
  const host = new URL(origin).hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return cookies.filter((cookie) => cookie && cookie.name === "sid" && cookie.path === "/"
    && typeof cookie.domain === "string" && !cookie.domain.startsWith(".")
    && cookie.domain.replace(/^\[|\]$/g, "").toLowerCase() === host);
}

async function readVerifiedCookie() {
  transport = await DesktopCookieTransport.open(origin, "persist:ars-desktop");
  try {
    const stored = sessionCookies(await transport.allCookies());
    proofAssert(stored.length === 1, "expected exactly one persisted host/session cookie");
    const cookie = stored[0];
    proofAssert(/^[a-f0-9]{64}$/.test(cookie.value), "invalid session cookie shape");
    proofAssert(cookie.httpOnly === true && cookie.secure === true && cookie.sameSite === "None",
      "session cookie attributes changed");
    proofAssert(cookie.session === false && Number.isFinite(cookie.expires)
      && cookie.expires > Date.now() / 1000, "session cookie is not persistent");
    proofAssert(cookie.sourceScheme === "Secure"
      && cookie.sourcePort === Number(new URL(origin).port || 443), "cookie source identity changed");
    proofAssert(cookie.partitionKeyOpaque !== true
      && cookie.partitionKey?.topLevelSite === "https://localhost"
      && cookie.partitionKey?.hasCrossSiteAncestor === false, "CHIPS partition identity changed");

    const verified = await transport.verifyDesktopSession("mailbox", identity);
    proofAssert(verified !== null, "real ARS administrator identity proof failed");
    const sent = sessionCookies(verified);
    proofAssert(sent.length === 1 && sent[0].value === cookie.value,
      "ARS did not receive the persisted partition cookie");
    return {
      httpOnly: true,
      secure: true,
      sameSite: cookie.sameSite,
      persistent: true,
      partitioned: true,
      topLevelSite: cookie.partitionKey.topLevelSite,
      hasCrossSiteAncestor: cookie.partitionKey.hasCrossSiteAncestor,
      sourceScheme: cookie.sourceScheme,
      sourcePort: cookie.sourcePort,
      authenticatedAs: identity,
      administratorEndpointAccepted: true,
    };
  } finally {
    transport.close();
    transport = null;
  }
}

async function runWritePhase() {
  setStage("initial sign-in page");
  await waitFor(() => mainEvaluates(`${originAt("/login")} && Boolean(document.querySelector('a[href="/auth/google"]'))`));
  await clickMain('a[href="/auth/google"]');

  setStage("Google sign-in return");
  await waitFor(() => mainEvaluates(`${originAt("/")} && document.body && document.body.innerText.includes("Proof Admin") && !document.querySelector("#login-username")`));
  proofAssert(deepLinkActivations === 1 && externalLaunches === 1, "sign-in did not use one external flow and deep link");
  let state = await readControlState();
  proofAssert(state.providerAuthorizations === 1 && state.identityCallbacks === 1,
    "real Edge/ARS sign-in callbacks were not observed");
  await closeExternalPages();

  // Force the system browser to be signed out while the desktop remains signed
  // in. The real marked login path must resume as the same administrator.
  proofAssert(context !== null, "Edge context unavailable");
  await context.clearCookies();
  setStage("authenticated settings page");
  await mainEvaluates("location.href = '/settings#connections'; true");
  await waitFor(() => mainEvaluates(`${originAt("/settings")} && Boolean(document.querySelector('a[href="/settings/gmail/connect"]'))`));
  await clickMain('a[href="/settings/gmail/connect"]');

  setStage("signed-out browser resume and Gmail return");
  await waitFor(() => mainEvaluates(`${originAt("/settings")} && document.body && document.body.innerText.includes("mailbox@example.test") && document.body.innerText.includes("live sorting on")`));
  proofAssert(deepLinkActivations === 2 && externalLaunches === 2 && passwordResumes === 1,
    "mailbox did not use one resumed browser login and one deep link");
  state = await readControlState();
  proofAssert(state.providerAuthorizations === 2 && state.identityCallbacks === 1
    && state.mailboxCallbacks === 1 && state.passwordResumes === 1,
  "real Edge/ARS mailbox callbacks or login resume were not observed");
  await closeExternalPages();

  setStage("write-phase cookie and administrator verification");
  lastCookie = await readVerifiedCookie();
  state = await readControlState();
  proofAssert(state.identityProofs >= 1, "write-phase identity endpoint was not called");
  result.writePhaseAuthenticated = true;
  result.mailboxConnected = true;
}

async function runReadPhase() {
  proofAssert(writeResultPath, "write-phase evidence is required");
  const previous = JSON.parse(fs.readFileSync(writeResultPath, "utf8"));
  proofAssert(previous.ok === true && previous.phase === "write"
    && previous.deepLinkActivations === 2 && previous.mailboxConnected === true
    && previous.cookie?.partitioned === true && Number.isInteger(previous.arsProofState?.identityProofs),
  "valid write-phase evidence is required");

  setStage("fresh-process persisted session");
  await waitFor(() => mainEvaluates(`${originAt("/")} && document.body && document.body.innerText.includes("Proof Admin") && !document.querySelector("#login-username")`));
  result.restartAuthenticated = true;

  setStage("fresh-process mailbox authorization");
  await mainEvaluates("location.href = '/settings#connections'; true");
  await waitFor(() => mainEvaluates(`${originAt("/settings")} && document.body && document.body.innerText.includes("mailbox@example.test") && document.body.innerText.includes("live sorting on")`));
  result.restartMailboxAuthorized = true;

  setStage("fresh-process real identity endpoint");
  lastCookie = await readVerifiedCookie();
  const state = await readControlState();
  proofAssert(state.identityProofs > previous.arsProofState.identityProofs,
    "restart did not make a new real identity-endpoint request");
  result.identityProofsAfterRestart = state.identityProofs;
  proofAssert(deepLinkActivations === 0 && externalLaunches === 0,
    "restart unexpectedly started another OAuth flow");
}

async function run() {
  proofAssert(phase !== null && /^https:\/\/localhost:\d+$/.test(origin)
    && userData && outPath && /^[a-f0-9]{64}$/.test(controlKey), "invalid proof configuration");
  const parsed = new URL(origin);
  proofAssert(parsed.hostname === "localhost" && parsed.pathname === "/" && !parsed.search && !parsed.hash,
    "invalid proof origin");
  proofAssert(process.env.ARS_BACKEND_URL === origin,
    "ARS_BACKEND_URL must exactly match the proof origin");
  app.setPath("userData", userData);
  app.disableHardwareAcceleration();
  app.on("second-instance", (_event, argv) => {
    const incoming = desktopReturnFromArgv(argv);
    if (!incoming.sawProtocol) return;
    protocolInvocations += 1;
    if (incoming.link) {
      deepLinkActivations += 1;
      lastActivatedFlow = incoming.link.flow;
    } else {
      malformedDeepLinkActivations += 1;
    }
  });

  if (phase === "write") {
    shell.openExternal = async (target) => {
      validateMarkedTarget(target);
      const browserContext = await getBrowserContext();
      externalLaunches += 1;
      const expectedActivation = externalLaunches;
      const page = await browserContext.newPage();
      pages.push(page);
      const driver = driveExternalPage(page, target, expectedActivation).catch((error) => {
        // ProofError messages are fixed assertions; other errors retain only their name.
        result.driverError = error instanceof ProofError
          ? error.message
          : error instanceof Error ? error.name : "Error";
      });
      drivers.add(driver);
      void driver.finally(() => drivers.delete(driver));
    };
  } else {
    shell.openExternal = async () => { throw new ProofError("unexpected external navigation during restart"); };
  }

  installProofDiagnostics();
  proofAssert(diagnosticsInstalled, "proof diagnostics were not installed");
  require("../dist/main.js");
  await app.whenReady();
  if (phase === "write") {
    // Register a minimal second-process entry point so Edge's real protocol
    // activation exercises Electron's single-instance/deep-link handler.
    app.setAsDefaultProtocolClient("ars-desktop", process.execPath, [path.join(__dirname, "proof-activate.cjs")]);
    await runWritePhase();
  } else {
    await runReadPhase();
  }
  setStage("complete");
}

watchdog = setTimeout(() => {
  setStage("watchdog");
  void finish(false, new ProofError("proof watchdog expired"));
}, 180_000);

void run().then(
  () => finish(true),
  (error) => finish(false, error),
);
