/**
 * ARS desktop shell — main process.
 *
 * The shell is a window, not a second app: it loads the existing ARS web
 * app from the configured backend URL and changes nothing about how the
 * web app signs users in or keeps sessions (DB-backed `sid` cookie,
 * src/web/auth.ts). The cookie lives in a persistent Electron session
 * partition, so sign-in survives restarts exactly like a browser profile.
 * The shell handles no passwords. A short-lived Google return code is
 * exchanged only in this main process; the resulting session cookie is
 * installed directly into Electron's HttpOnly cookie store, never exposed to
 * a renderer, deep-link URL or log.
 *
 * Failure behaviour is part of the product: bad config, unreachable
 * backend and certificate failures all land on plain-words local pages —
 * never a blank window, a crash loop, or a raw stack trace.
 */
import { app, BrowserWindow, ipcMain, Menu, session, shell } from "electron";
import * as fs from "fs";
import * as path from "path";
import { resolveBackendUrl, validateBackendUrl, type BackendConfigResult } from "./config";
import { decideNavigation, isSignInUrl } from "./policy";
import {
  DESKTOP_PROTOCOL,
  DesktopTransactionStore,
  desktopBrowserStartUrl,
  desktopExchangeUrl,
  desktopOAuthEntry,
  desktopOAuthHandoff,
  desktopReturnFromArgv,
  parseDesktopBrowserStartResponse,
  parseDesktopExchangeResponse,
  parseDesktopReturn,
  parseDesktopSessionCookie,
  type DesktopReturnFlow,
  type DesktopReturnLink,
} from "./auth-return";
import {
  DesktopCookieTransport,
  installDesktopSessionCookie,
  readCurrentDesktopSession,
} from "./desktop-cookies";

const PARTITION = "persist:ars-desktop";
const LOAD_TIMEOUT_MS = 25_000;
const EXCHANGE_TIMEOUT_MS = 10_000;

interface DesktopSettings { backendUrl?: string }

function settingsPath(): string {
  return path.join(app.getPath("userData"), "desktop-settings.json");
}
function readSavedBackendUrl(): string | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(settingsPath(), "utf8")) as DesktopSettings;
    return typeof parsed.backendUrl === "string" ? parsed.backendUrl : null;
  } catch {
    return null;
  }
}
function saveBackendUrl(url: string): void {
  fs.mkdirSync(path.dirname(settingsPath()), { recursive: true });
  fs.writeFileSync(settingsPath(), JSON.stringify({ backendUrl: url }, null, 2) + "\n", "utf8");
}
function readBuildDefaultUrl(): string | null {
  try {
    const file = path.join(__dirname, "..", "build-default.json");
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as { backendUrl?: string };
    return typeof parsed.backendUrl === "string" ? parsed.backendUrl : null;
  } catch {
    return null;
  }
}

function currentConfig(): BackendConfigResult {
  return resolveBackendUrl({
    envUrl: process.env.ARS_BACKEND_URL,
    savedUrl: readSavedBackendUrl(),
    buildDefaultUrl: readBuildDefaultUrl(),
    allowInsecureDevelopment: process.env.ARS_ALLOW_INSECURE_DEVELOPMENT === "1",
  });
}

function localPageUrl(page: string, params: Record<string, string>): string {
  const file = path.join(__dirname, "pages", `${page}.html`);
  const query = new URLSearchParams(params).toString();
  return `file://${file.replace(/\\/g, "/")}${query ? `?${query}` : ""}`;
}

function plainLoadError(errorCode: number): string {
  switch (errorCode) {
    case -105: return "The address could not be found. Check the backend address and your internet connection.";
    case -102: case -104: return "The ARS service refused the connection. It may be stopped, or the address may point at the wrong service.";
    case -7: case -118: return "The ARS service took too long to answer. Check your connection and try again.";
    case -106: return "There is no internet connection right now. Reconnect and try again.";
    default: return "The ARS service could not be reached. Check the backend address and your connection, then try again.";
  }
}

let mainWindow: BrowserWindow | null = null;
let attemptedUrl = "";
let loadTimer: NodeJS.Timeout | null = null;
let pendingDesktopReturn: DesktopReturnLink | null = null;
let desktopReturnChain: Promise<void> = Promise.resolve();
const desktopTransactions = new DesktopTransactionStore();

function showLocalPage(page: string, params: Record<string, string>): void {
  if (!mainWindow) return;
  if (loadTimer) { clearTimeout(loadTimer); loadTimer = null; }
  void mainWindow.loadURL(localPageUrl(page, params));
}

function showConfigError(config: Extract<BackendConfigResult, { ok: false }>): void {
  showLocalPage("bad-config", { reason: config.reason, current: config.input, source: config.source });
}

function loadBackendPath(pathAndHash: "/" | "/settings#connections" = "/"): void {
  if (!mainWindow) return;
  const config = currentConfig();
  if (!config.ok) { showConfigError(config); return; }
  attemptedUrl = config.url;
  const win = mainWindow;
  if (loadTimer) clearTimeout(loadTimer);
  loadTimer = setTimeout(() => {
    const current = win.webContents.getURL();
    if (current.startsWith(config.origin)) {
      showLocalPage("unreachable", { backend: config.url, reason: plainLoadError(-7), detail: "timed-out" });
    }
  }, LOAD_TIMEOUT_MS);
  void win.loadURL(config.url + pathAndHash).catch(() => {
    showLocalPage("unreachable", { backend: config.url, reason: plainLoadError(-102), detail: "load-rejected" });
  });
}

function loadBackend(): void {
  loadBackendPath("/");
}

function focusMainWindow(): void {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  if (!mainWindow.isVisible()) mainWindow.show();
  mainWindow.focus();
}

function showGoogleHandoff(flow: DesktopReturnFlow, returnEnabled: boolean, failed = false): void {
  const config = currentConfig();
  showLocalPage("google-handoff", {
    backend: config.ok ? config.url : attemptedUrl,
    flow,
    returnEnabled: returnEnabled ? "1" : "0",
    ...(failed ? { error: "1" } : {}),
  });
}

interface DesktopPostResult {
  status: number;
  contentType: string;
  setCookies: string[];
  date: string | null;
  text: string;
}

/** Main-only JSON POST. Renderer code never receives a verifier or session. */
async function postDesktopJson(endpoint: string, body: Record<string, unknown>): Promise<DesktopPostResult> {
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      "cache-control": "no-store",
    },
    body: JSON.stringify(body),
    credentials: "omit",
    redirect: "error",
    signal: AbortSignal.timeout(EXCHANGE_TIMEOUT_MS),
  });
  const text = await response.text();
  if (text.length === 0 || text.length > 16_384) throw new Error("invalid response size");
  return {
    status: response.status,
    contentType: response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() ?? "",
    setCookies: response.headers.getSetCookie(),
    date: response.headers.get("date"),
    text,
  };
}

/** Create a main-only transaction before any external browser navigation. */
async function beginDesktopOAuth(
  target: string,
  config: Extract<BackendConfigResult, { ok: true }>,
): Promise<ReturnType<typeof desktopOAuthHandoff>> {
  const entry = desktopOAuthEntry(target, config.origin);
  if (!entry) return null;
  const transaction = desktopTransactions.create(entry.flow, config.origin);
  if (!transaction) return null;
  let transport: DesktopCookieTransport | null = null;
  try {
    let ticket: string | undefined;
    if (entry.flow === "mailbox") {
      const endpoint = desktopBrowserStartUrl(config.origin, config.allowInsecureDevelopment);
      if (!endpoint) throw new Error("unsafe backend origin");
      transport = await DesktopCookieTransport.open(config.origin, PARTITION);
      const currentSession = await readCurrentDesktopSession(transport, "mailbox");
      if (!currentSession) throw new Error("desktop administrator session unavailable");
      const result = await postDesktopJson(endpoint, {
        currentSession,
        purpose: "mailbox",
        state: transaction.state,
        challenge: transaction.challenge,
      });
      if (result.status !== 200 || result.contentType !== "application/json" || result.setCookies.length !== 0) {
        throw new Error("mailbox start refused");
      }
      const parsed = parseDesktopBrowserStartResponse(JSON.parse(result.text) as unknown);
      if (!parsed) throw new Error("invalid mailbox start response");
      ticket = parsed.ticket;
    }
    const handoff = desktopOAuthHandoff(
      target,
      config.origin,
      transaction,
      config.allowInsecureDevelopment,
      ticket,
    );
    if (!handoff) throw new Error("invalid desktop handoff");
    return handoff;
  } catch {
    // Consume the unused local transaction. No secret or driver detail is logged.
    desktopTransactions.take(transaction.state, entry.flow, config.origin);
    return null;
  } finally {
    transport?.close();
  }
}

/** Main-process-only verifier exchange and verified Chromium cookie storage. */
async function completeDesktopReturn(link: DesktopReturnLink): Promise<void> {
  const config = currentConfig();
  if (!config.ok) { showConfigError(config); return; }
  if (!mainWindow) { pendingDesktopReturn = link; return; }

  // Registry lookup and exact flow/origin binding precede focus and network.
  const transaction = desktopTransactions.take(link.state, link.flow, config.origin);
  focusMainWindow();
  if (!transaction) { showGoogleHandoff(link.flow, true, true); return; }

  let installed = false;
  let transport: DesktopCookieTransport | null = null;
  try {
    const endpoint = desktopExchangeUrl(config.origin, config.allowInsecureDevelopment);
    if (!endpoint) throw new Error("unsafe backend origin");
    transport = await DesktopCookieTransport.open(config.origin, PARTITION);
    const currentSession = await readCurrentDesktopSession(transport, link.flow);
    const body: Record<string, unknown> = {
      code: link.code,
      purpose: link.flow,
      state: transaction.state,
      verifier: transaction.verifier,
    };
    if (link.flow === "mailbox") {
      // The system browser and desktop must authorize the same staff/tenant.
      if (!currentSession) throw new Error("desktop mailbox session unavailable");
      body.currentSession = currentSession;
    }
    const result = await postDesktopJson(endpoint, body);
    if (result.status !== 200 || result.contentType !== "application/json" || result.setCookies.length !== 1) {
      throw new Error("exchange refused");
    }
    const desktopSession = parseDesktopExchangeResponse(JSON.parse(result.text) as unknown, link.flow);
    if (!desktopSession) throw new Error("invalid session response");
    const cookie = parseDesktopSessionCookie(result.setCookies[0], desktopSession, config.origin, {
      responseDate: result.date,
      allowInsecureDevelopment: config.allowInsecureDevelopment,
    });
    if (!cookie) throw new Error("invalid session cookie");
    installed = await installDesktopSessionCookie(
      transport,
      session.fromPartition(PARTITION),
      config.origin,
      cookie,
      link.flow,
      desktopSession,
    );
  } catch {
    // No URL, response body, code, state, verifier, token or error detail is
    // logged. The local page offers a fresh flow; success is never assumed.
    installed = false;
  } finally {
    transport?.close();
  }
  if (!installed) { showGoogleHandoff(link.flow, true, true); return; }
  if (!mainWindow) return;
  loadBackendPath(link.flow === "mailbox" ? "/settings#connections" : "/");
  focusMainWindow();
}

function queueDesktopReturn(link: DesktopReturnLink): void {
  if (!mainWindow) { pendingDesktopReturn = link; return; }
  desktopReturnChain = desktopReturnChain
    .then(() => completeDesktopReturn(link))
    .catch(() => { showGoogleHandoff(link.flow, true, true); });
}

function handleNavigation(target: string): void {
  const config = currentConfig();
  if (!config.ok) return;
  const decision = decideNavigation(target, config.origin);
  if (decision.action === "allow") return;
  if (decision.action === "google-handoff") {
    const entry = desktopOAuthEntry(target, config.origin);
    if (!entry) {
      // A renderer-supplied Google URL is not a desktop OAuth start. Offer the
      // fixed local flow instead of opening an arbitrary authorization request.
      showGoogleHandoff("signin", false);
      return;
    }
    void beginDesktopOAuth(target, config).then((handoff) => {
      if (!handoff) { showGoogleHandoff(entry.flow, false, true); return; }
      void shell.openExternal(handoff.url).catch(() => showGoogleHandoff(entry.flow, true, true));
      showGoogleHandoff(entry.flow, true);
    }).catch(() => showGoogleHandoff(entry.flow, false, true));
    return;
  }
  if (decision.action === "external") {
    void shell.openExternal(target);
    return;
  }
  // block: silently refuse non-web schemes and unparseable targets.
}

function createWindow(smoke: boolean, visible = true): BrowserWindow {
  const win = new BrowserWindow({
    width: 1366,
    height: 768,
    minWidth: 900,
    minHeight: 600,
    show: visible && !smoke,
    autoHideMenuBar: true,
    backgroundColor: "#100c18",
    webPreferences: {
      partition: PARTITION,
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });

  const ses = session.fromPartition(PARTITION);
  ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));

  win.webContents.setWindowOpenHandler(({ url }) => {
    const config = currentConfig();
    if (config.ok) {
      const decision = decideNavigation(url, config.origin);
      if (decision.action === "allow") void win.loadURL(url);
      else handleNavigation(url);
    }
    return { action: "deny" };
  });
  const guard = (event: Electron.Event, url: string): void => {
    const config = currentConfig();
    if (!config.ok) return;
    if (decideNavigation(url, config.origin).action !== "allow") {
      event.preventDefault();
      handleNavigation(url);
    }
  };
  win.webContents.on("will-navigate", guard);
  win.webContents.on("will-redirect", guard);

  win.webContents.on("did-finish-load", () => {
    if (loadTimer && win.webContents.getURL().startsWith("http")) { clearTimeout(loadTimer); loadTimer = null; }
  });
  win.webContents.on("did-fail-load", (_event, errorCode, _description, validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === -3) return; // -3: our own redirect interception
    if (validatedURL.startsWith("file://")) return;
    const config = currentConfig();
    showLocalPage("unreachable", {
      backend: config.ok ? config.url : attemptedUrl,
      reason: plainLoadError(errorCode),
      detail: `error-${errorCode}`,
    });
  });
  win.webContents.on("certificate-error", (event, url, _error, _cert, callback) => {
    event.preventDefault();
    callback(false);
    const config = currentConfig();
    showLocalPage("unreachable", {
      backend: config.ok ? config.url : url,
      reason: "The secure connection to the ARS service could not be verified, so the page was not loaded. Check the backend address, or ask whoever runs the service to check its certificate.",
      detail: "certificate-error",
    });
  });

  win.on("closed", () => { mainWindow = null; });
  return win;
}

function isLocalPageSender(event: Electron.IpcMainInvokeEvent): boolean {
  return (event.senderFrame?.url ?? event.sender.getURL()).startsWith("file://");
}

function registerIpc(): void {
  ipcMain.handle("ars:retry", (event) => { if (isLocalPageSender(event)) loadBackend(); });
  ipcMain.handle("ars:back-to-signin", (event) => {
    if (!isLocalPageSender(event) || !mainWindow) return;
    const config = currentConfig();
    if (!config.ok) { showConfigError(config); return; }
    attemptedUrl = config.url;
    void mainWindow.loadURL(config.url + "/login").catch(() => loadBackend());
  });
  ipcMain.handle("ars:open-in-browser", (event) => {
    if (!isLocalPageSender(event)) return;
    const config = currentConfig();
    if (config.ok) void shell.openExternal(config.url + "/login");
  });
  ipcMain.handle("ars:open-google-flow", async (event, flow: unknown) => {
    if (!isLocalPageSender(event) || (flow !== "signin" && flow !== "mailbox")) {
      return { ok: false, reason: "Not allowed here." };
    }
    const config = currentConfig();
    if (!config.ok) return { ok: false, reason: "Backend address is not configured." };
    const entry = flow === "mailbox" ? "/settings/gmail/connect" : "/auth/google";
    const handoff = await beginDesktopOAuth(config.url + entry, config);
    if (!handoff) return { ok: false, reason: "Desktop sign-in could not be started. Check the backend HTTPS configuration, your desktop session, and try again." };
    try {
      await shell.openExternal(handoff.url);
      showGoogleHandoff(flow, true);
      return { ok: true };
    } catch {
      showGoogleHandoff(flow, true, true);
      return { ok: false, reason: "The system browser could not be opened. Try again." };
    }
  });
  ipcMain.handle("ars:save-backend", (event, url: string) => {
    if (!isLocalPageSender(event)) return { ok: false, reason: "Not allowed here." };
    const checked = validateBackendUrl(String(url ?? ""));
    if (!checked.ok) return { ok: false, reason: checked.reason };
    saveBackendUrl(checked.url);
    loadBackend();
    return { ok: true };
  });
}

/* ── Headless smoke / proof mode ──────────────────────────────────────────
 * --validate-config  prints the resolved backend config as JSON and exits.
 * --ars-smoke=<scenario> drives the real window without a display server:
 *   bad-config | unreachable | login-page | signin | signin-isolation
 * It always writes a JSON result to ARS_SMOKE_OUT (when set) and saves a
 * screenshot to ARS_SMOKE_SHOT (when set). Credentials, when needed, come
 * from ARS_SMOKE_USER / ARS_SMOKE_PASS (+ _USER2 / _PASS2 for isolation)
 * and are only ever typed into the web app's own sign-in form.
 */
interface SmokeResult { scenario: string; ok: boolean; detail: string; finalUrl: string; appVersion: string; platform: string }

function sleep(ms: number): Promise<void> { return new Promise((resolve) => setTimeout(resolve, ms)); }

async function waitFor(win: BrowserWindow, probe: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const value = await win.webContents.executeJavaScript(probe) as boolean;
      if (value) return true;
    } catch { /* page still loading */ }
    await sleep(500);
  }
  return false;
}

async function smokeMain(scenario: string): Promise<number> {
  const outPath = process.env.ARS_SMOKE_OUT ?? "";
  const shotPath = process.env.ARS_SMOKE_SHOT ?? "";
  const result: SmokeResult = { scenario, ok: false, detail: "", finalUrl: "", appVersion: app.getVersion(), platform: process.platform };
  const writeResult = (): void => {
    result.finalUrl = mainWindow?.webContents.getURL() ?? "";
    if (outPath) { try { fs.writeFileSync(outPath, JSON.stringify(result, null, 2) + "\n", "utf8"); } catch { /* best effort */ } }
    // eslint-disable-next-line no-console
    console.log(`ARS_SMOKE ${JSON.stringify(result)}`);
  };
  const screenshot = async (file: string): Promise<void> => {
    if (!file || !mainWindow) return;
    try {
      const image = await mainWindow.webContents.capturePage();
      fs.writeFileSync(file, image.toPNG());
    } catch { /* screenshot is evidence, not the test */ }
  };

  // Upgrade-retention probes: v1 writes a marker into the shell profile
  // (userData); after an MSIX upgrade the v2 run must still find it.
  if (scenario === "retention-write" || scenario === "retention-check") {
    const marker = path.join(app.getPath("userData"), "retention-probe.txt");
    try {
      if (scenario === "retention-write") {
        fs.mkdirSync(path.dirname(marker), { recursive: true });
        fs.writeFileSync(marker, "ars-retention-probe-v1\n", "utf8");
        result.ok = true;
        result.detail = `marker written; userData=${app.getPath("userData")}`;
      } else {
        const content = fs.readFileSync(marker, "utf8").trim();
        result.ok = content === "ars-retention-probe-v1";
        result.detail = result.ok ? `marker retained after upgrade; userData=${app.getPath("userData")}` : `marker content unexpected: ${content}`;
      }
    } catch (error) {
      result.detail = `retention probe failed: ${error instanceof Error ? error.name : "unknown"}; userData=${app.getPath("userData")}`;
    }
    writeResult();
    return result.ok ? 0 : 1;
  }

  mainWindow = createWindow(true);
  registerIpcSmokeSafe();
  loadBackend();

  try {
    if (scenario === "bad-config") {
      result.ok = await waitFor(mainWindow, `location.href.includes('bad-config.html')`, 20_000);
      result.detail = result.ok ? "bad-config page shown for malformed backend URL" : "bad-config page not shown";
    } else if (scenario === "unreachable") {
      result.ok = await waitFor(mainWindow, `location.href.includes('unreachable.html')`, 45_000);
      result.detail = result.ok ? "unreachable page shown for dead backend" : "unreachable page not shown";
    } else if (scenario === "login-page") {
      result.ok = await waitFor(mainWindow, `Boolean(document.querySelector('#login-username') || document.querySelector('#setup-organization'))`, 45_000);
      result.detail = result.ok ? "real sign-in (or first-run setup) page loaded from backend" : "sign-in page not reached";
    } else if (scenario === "signin" || scenario === "signin-isolation") {
      const signIn = async (user: string, pass: string, expect: string): Promise<boolean> => {
        const formReady = await waitFor(mainWindow!, `Boolean(document.querySelector('#login-username'))`, 45_000);
        if (!formReady) return false;
        await mainWindow!.webContents.executeJavaScript(`(() => {
          document.querySelector('#login-username').value = ${JSON.stringify(user)};
          document.querySelector('#login-password').value = ${JSON.stringify(pass)};
          document.querySelector('form[action="/login"]').submit();
          return true;
        })()`);
        const landed = await waitFor(mainWindow!, `location.pathname === '/' && !document.querySelector('#login-username')`, 45_000);
        if (!landed) return false;
        if (!expect) return true;
        return waitFor(mainWindow!, `document.body.textContent.includes(${JSON.stringify(expect)})`, 15_000);
      };
      const probeInfo = async (): Promise<string> => {
        try {
          const info = await mainWindow!.webContents.executeJavaScript(
            `JSON.stringify({ url: location.href, title: document.title, text: document.body.textContent.replace(/\\s+/g, " ").slice(0, 300) })`,
          ) as string;
          return ` probe=${info}`;
        } catch { return " probe=unavailable"; }
      };
      const user = process.env.ARS_SMOKE_USER ?? "";
      const pass = process.env.ARS_SMOKE_PASS ?? "";
      result.ok = await signIn(user, pass, process.env.ARS_SMOKE_EXPECT ?? "");
      result.detail = result.ok ? "signed in; dashboard loaded" : "sign-in did not reach the dashboard" + (await probeInfo());
      if (result.ok) await screenshot(shotPath);
      if (result.ok && scenario === "signin-isolation") {
        await mainWindow.webContents.executeJavaScript(`(() => {
          const form = document.querySelector('form[action="/logout"]');
          if (form) { form.submit(); return 'form'; }
          return 'none';
        })()`);
        const backAtLogin = await waitFor(mainWindow, `Boolean(document.querySelector('#login-username'))`, 45_000);
        if (!backAtLogin) { result.ok = false; result.detail = "sign-out did not return to the sign-in page"; }
        else {
          const user2 = process.env.ARS_SMOKE_USER2 ?? "";
          const pass2 = process.env.ARS_SMOKE_PASS2 ?? "";
          const expectA = process.env.ARS_SMOKE_EXPECT ?? "";
          const second = await signIn(user2, pass2, process.env.ARS_SMOKE_EXPECT2 ?? "");
          if (!second) { result.ok = false; result.detail = "second sign-in did not reach the dashboard"; }
          else if (expectA) {
            const bleed = await mainWindow.webContents.executeJavaScript(`document.body.textContent.includes(${JSON.stringify(expectA)})`) as boolean;
            if (bleed) { result.ok = false; result.detail = "first account marker still visible after second sign-in"; }
            else result.detail = "second account signed in; no first-account marker visible";
          }
          if (shotPath) await screenshot(shotPath.replace(/\.png$/i, "-second.png"));
        }
      }
    } else {
      result.detail = `unknown scenario: ${scenario}`;
    }
  } catch (error) {
    result.detail = `smoke error: ${error instanceof Error ? error.name : "unknown"}`;
  }
  if (scenario !== "signin" && scenario !== "signin-isolation") await screenshot(shotPath);
  // A loaded sign-in/dashboard URL is itself asserted above; record it here.
  const config = currentConfig();
  if (config.ok && result.ok && (scenario === "login-page")) {
    const liveUrl = mainWindow?.webContents.getURL() ?? "";
    result.detail += `; backend=${config.url}; signInUrl=${isSignInUrl(result.finalUrl || liveUrl, config.origin)}`;
  }
  writeResult();
  return result.ok ? 0 : 1;
}

let ipcRegistered = false;
function registerIpcSmokeSafe(): void {
  if (ipcRegistered) return;
  ipcRegistered = true;
  registerIpc();
}

/* ── Boot ──────────────────────────────────────────────────────────────── */
const smokeArg = process.argv.find((arg) => arg.startsWith("--ars-smoke="));
const validateOnly = process.argv.includes("--validate-config");

const initialDesktopProtocol: { sawProtocol: boolean; link: DesktopReturnLink | null } =
  !smokeArg && !validateOnly
    ? desktopReturnFromArgv(process.argv)
    : { sawProtocol: false, link: null };

const hasSingleInstanceLock = smokeArg || validateOnly ? true : app.requestSingleInstanceLock();
if (!smokeArg && !validateOnly) {
  if (!hasSingleInstanceLock) {
    app.quit();
  } else {
    if (process.defaultApp && process.argv.length > 1) {
      app.setAsDefaultProtocolClient(DESKTOP_PROTOCOL, process.execPath, [path.resolve(process.argv[1])]);
    } else {
      app.setAsDefaultProtocolClient(DESKTOP_PROTOCOL);
    }
    pendingDesktopReturn = initialDesktopProtocol.link;
    app.on("second-instance", (_event, argv) => {
      const incoming = desktopReturnFromArgv(argv);
      if (incoming.sawProtocol) {
        // A malformed or ambiguous protocol invocation is ignored completely:
        // no focus, navigation, exchange or logging of its contents.
        if (incoming.link) queueDesktopReturn(incoming.link);
        return;
      }
      focusMainWindow(); // ordinary second launch
    });
    app.on("open-url", (event, url) => {
      event.preventDefault();
      const link = parseDesktopReturn(url);
      if (link) queueDesktopReturn(link);
    });
  }
}

void app.whenReady().then(async () => {
  if (!hasSingleInstanceLock) return;
  Menu.setApplicationMenu(null);
  if (validateOnly) {
    const config = currentConfig();
    // eslint-disable-next-line no-console
    console.log(JSON.stringify({ appVersion: app.getVersion(), config }, null, 2));
    app.exit(config.ok ? 0 : 2);
    return;
  }
  if (smokeArg) {
    const code = await smokeMain(smokeArg.split("=")[1] ?? "");
    app.exit(code);
    return;
  }
  registerIpcSmokeSafe();
  const showInitialWindow = (): void => {
    const hasPendingReturn = pendingDesktopReturn !== null;
    mainWindow = createWindow(false, !hasPendingReturn);
    if (pendingDesktopReturn) {
      const link = pendingDesktopReturn;
      pendingDesktopReturn = null;
      queueDesktopReturn(link);
    } else {
      loadBackend();
    }
  };
  showInitialWindow();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) showInitialWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
