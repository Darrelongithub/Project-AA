/** Trusted main-process Chromium cookie transport and read-back verification. */
import { BrowserWindow, session as electronSession, type Session } from "electron";
import {
  desktopCookieCommand,
  isDesktopState,
  parseDesktopSessionVerification,
  storedDesktopCookieDeleteCommand,
  storedDesktopCookieMatches,
  storedDesktopCookieRestoreCommand,
  validateStoredDesktopCookie,
  type DesktopCookie,
  type DesktopReturnFlow,
  type DesktopSessionIdentity,
  type StoredDesktopCookie,
} from "./auth-return";

const CDP_TIMEOUT_MS = 10_000;
const NAVIGATION_TIMEOUT_MS = 25_000;

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function hostname(origin: string): string {
  return new URL(origin).hostname.replace(/^\[|\]$/g, "").toLowerCase();
}

function hostSessionCookies(cookies: readonly StoredDesktopCookie[], origin: string): StoredDesktopCookie[] {
  const host = hostname(origin);
  return cookies.filter((cookie) => cookie && cookie.name === "sid" && cookie.path === "/"
    && typeof cookie.domain === "string" && !cookie.domain.startsWith(".")
    && cookie.domain.replace(/^\[|\]$/g, "").toLowerCase() === host);
}

function partitionIdentity(cookie: StoredDesktopCookie): string {
  const key = cookie.partitionKey;
  return JSON.stringify({
    domain: cookie.domain.toLowerCase(), path: cookie.path,
    opaque: cookie.partitionKeyOpaque === true,
    topLevelSite: key?.topLevelSite ?? null,
    hasCrossSiteAncestor: key?.hasCrossSiteAncestor ?? null,
  });
}

function sameCookieIdentity(a: StoredDesktopCookie, b: StoredDesktopCookie): boolean {
  return a.name === b.name && partitionIdentity(a) === partitionIdentity(b);
}

function sameStoredValue(a: StoredDesktopCookie, b: StoredDesktopCookie): boolean {
  return sameCookieIdentity(a, b) && a.value === b.value && a.expires === b.expires
    && a.httpOnly === b.httpOnly && a.secure === b.secure && a.session === b.session
    && a.sameSite === b.sameSite && a.sourceScheme === b.sourceScheme && a.sourcePort === b.sourcePort;
}

async function timeout<T>(promise: Promise<T>, ms: number, onTimeout?: () => void): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => { onTimeout?.(); reject(new Error("timeout")); }, ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * A hidden, sandboxed, same-partition document used only by main. No preload
 * or IPC capability is installed. CDP is attached in the main process; page
 * JavaScript never receives cookies, verifier values or exchange responses.
 */
export class DesktopCookieTransport {
  private readonly win: BrowserWindow;
  private mainFrameId: string | null = null;
  private mainDocumentStatus: number | null = null;
  private closed = false;

  private constructor(private readonly backendOrigin: string, partition: string) {
    this.win = new BrowserWindow({
      show: false,
      width: 800,
      height: 600,
      webPreferences: {
        partition,
        sandbox: true,
        nodeIntegration: false,
        contextIsolation: true,
        webSecurity: true,
        backgroundThrottling: false,
      },
    });
    const contents = this.win.webContents;
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
    const guard = (event: Electron.Event, url: string): void => {
      try {
        if (new URL(url).origin !== this.backendOrigin) event.preventDefault();
      } catch {
        event.preventDefault();
      }
    };
    contents.on("will-navigate", guard);
    contents.on("will-redirect", guard);
    contents.on("certificate-error", (event, _url, _error, _certificate, callback) => {
      event.preventDefault();
      callback(false);
    });
    contents.debugger.on("message", (_event, method, params) => {
      if (method !== "Network.responseReceived") return;
      const value = record(params);
      const response = record(value?.response);
      if (value?.frameId === this.mainFrameId && value?.type === "Document"
        && typeof response?.status === "number") {
        this.mainDocumentStatus = response.status;
      }
    });
  }

  static async open(backendOrigin: string, partition: string): Promise<DesktopCookieTransport> {
    const transport = new DesktopCookieTransport(backendOrigin, partition);
    try {
      // A fresh Chromium window has no renderer until its first document
      // commits. CDP commands sent before then can remain pending until a
      // navigation occurs. Prime a local blank document before attaching;
      // this touches neither the backend nor its cookie state.
      await timeout(transport.win.loadURL("about:blank"), NAVIGATION_TIMEOUT_MS, () => {
        if (!transport.win.webContents.isDestroyed()) transport.win.webContents.stop();
      });
      transport.win.webContents.debugger.attach("1.3");
      await transport.send("Network.enable");
      await transport.send("Page.enable");
      return transport;
    } catch (error) {
      transport.close();
      throw error;
    }
  }

  private async send(method: string, params?: Record<string, unknown>): Promise<unknown> {
    if (this.closed || this.win.webContents.isDestroyed()) throw new Error("closed");
    return timeout(this.win.webContents.debugger.sendCommand(method, params), CDP_TIMEOUT_MS);
  }

  async allCookies(): Promise<StoredDesktopCookie[]> {
    const result = record(await this.send("Network.getAllCookies"));
    if (!result || !Array.isArray(result.cookies)) throw new Error("cookie readback unavailable");
    return result.cookies as StoredDesktopCookie[];
  }

  private async frameCookies(url: string): Promise<StoredDesktopCookie[]> {
    const result = record(await this.send("Network.getCookies", { urls: [url] }));
    if (!result || !Array.isArray(result.cookies)) throw new Error("frame cookie readback unavailable");
    return result.cookies as StoredDesktopCookie[];
  }

  private async setCommand(command: Record<string, unknown>): Promise<void> {
    const result = record(await this.send("Network.setCookie", command));
    if (result?.success !== true) throw new Error("cookie write refused");
  }

  async set(cookie: DesktopCookie): Promise<void> {
    const command = desktopCookieCommand(this.backendOrigin, cookie);
    if (!command) throw new Error("invalid cookie");
    await this.setCommand(command);
  }

  async deleteStored(cookie: StoredDesktopCookie): Promise<void> {
    const command = storedDesktopCookieDeleteCommand(this.backendOrigin, cookie);
    if (!command) throw new Error("opaque or invalid cookie key");
    await this.send("Network.deleteCookies", command);
  }

  async restoreStored(cookie: StoredDesktopCookie): Promise<void> {
    const command = storedDesktopCookieRestoreCommand(this.backendOrigin, cookie);
    if (!command) throw new Error("cookie cannot be restored faithfully");
    await this.setCommand(command);
  }

  private async loadDocument(
    pathAndQuery: string,
    expectedPath: string,
    expectedSearch = "",
    readBody = false,
  ): Promise<{ cookies: StoredDesktopCookie[]; body: string } | null> {
    try {
      const tree = record(await this.send("Page.getFrameTree"));
      const frameTree = record(tree?.frameTree);
      const frame = record(frameTree?.frame);
      if (typeof frame?.id !== "string") return null;
      this.mainFrameId = frame.id;
      this.mainDocumentStatus = null;
      await timeout(this.win.loadURL(`${this.backendOrigin}${pathAndQuery}`), NAVIGATION_TIMEOUT_MS, () => {
        if (!this.win.webContents.isDestroyed()) this.win.webContents.stop();
      });
      const finalUrl = new URL(this.win.webContents.getURL());
      if (finalUrl.origin !== this.backendOrigin || finalUrl.pathname !== expectedPath
        || finalUrl.search !== expectedSearch || this.mainDocumentStatus !== 200) return null;
      const cookies = await this.frameCookies(`${finalUrl.origin}${finalUrl.pathname}${finalUrl.search}`);
      let body = "";
      if (readBody) {
        const value = await this.win.webContents.executeJavaScript(
          "document.body ? document.body.innerText : ''",
        ) as unknown;
        if (typeof value !== "string" || value.length > 16_384) return null;
        body = value;
      }
      return { cookies, body };
    } catch {
      return null;
    }
  }

 /** Load only a flow-selected fixed path and require a 200 main document. */
  async loadVerifiedPage(flow: DesktopReturnFlow): Promise<StoredDesktopCookie[] | null> {
    const path = flow === "mailbox" ? "/settings#connections" : "/";
    const expectedPath = flow === "mailbox" ? "/settings" : "/";
    const page = await this.loadDocument(path, expectedPath);
    return page?.cookies ?? null;
  }

  /** Prove the new cookie authenticates this exact staff/tenant in Chromium. */
  async verifyDesktopSession(
    flow: DesktopReturnFlow,
    identity: DesktopSessionIdentity,
  ): Promise<StoredDesktopCookie[] | null> {
    const search = `?purpose=${flow}`;
    const page = await this.loadDocument(`/auth/desktop/session${search}`, "/auth/desktop/session", search, true);
    if (!page) return null;
    try {
      const payload = JSON.parse(page.body) as unknown;
      return parseDesktopSessionVerification(payload, flow, identity) ? page.cookies : null;
    } catch {
      return null;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      if (!this.win.webContents.isDestroyed() && this.win.webContents.debugger.isAttached()) {
        this.win.webContents.debugger.detach();
      }
    } catch { /* already detached */ }
    if (!this.win.isDestroyed()) this.win.destroy();
  }
}

/** Read the existing mailbox session from a real, authenticated top-level frame. */
export async function readCurrentDesktopSession(
  transport: DesktopCookieTransport,
  flow: DesktopReturnFlow,
): Promise<string | null> {
  if (flow !== "mailbox") return null;
  const cookies = await transport.loadVerifiedPage(flow);
  if (!cookies) return null;
  const sessions = cookies.filter((cookie) => cookie?.name === "sid" && cookie.path === "/");
  if (sessions.length !== 1 || !isDesktopState(sessions[0].value)) return null;
  return sessions[0].value;
}

/**
 * Install exactly one host/path sid and prove it in a real top-level frame.
 * Older partition keys are removed so they cannot shadow the new session.
 * Failure triggers best-effort restoration of the prior cookies; success is
 * returned only after storage, flush, HTTP status and frame read-back all pass.
 */
export async function installDesktopSessionCookie(
  transport: DesktopCookieTransport,
  ses: Session,
  backendOrigin: string,
  cookie: DesktopCookie,
  flow: DesktopReturnFlow,
  identity: DesktopSessionIdentity,
): Promise<boolean> {
  let backup: StoredDesktopCookie[] = [];
  let writeAttempted = false;
  try {
    backup = hostSessionCookies(await transport.allCookies(), backendOrigin);
    // Refuse opaque/unknown existing state before changing anything. These
    // cookies cannot be deleted or restored faithfully through this transport.
    for (const old of backup) {
      if (!storedDesktopCookieDeleteCommand(backendOrigin, old)
        || !storedDesktopCookieRestoreCommand(backendOrigin, old)) return false;
    }
    writeAttempted = true;
    await transport.set(cookie);
    const afterSet = hostSessionCookies(await transport.allCookies(), backendOrigin);
    const targets = afterSet.filter((stored) => storedDesktopCookieMatches(stored, backendOrigin, cookie));
    if (targets.length !== 1) throw new Error("write readback mismatch");
    const target = targets[0];
    for (const stored of afterSet) {
      if (!sameCookieIdentity(stored, target)) await transport.deleteStored(stored);
    }
    const afterCleanup = hostSessionCookies(await transport.allCookies(), backendOrigin);
    if (afterCleanup.length !== 1 || !validateStoredDesktopCookie(afterCleanup, backendOrigin, cookie)) {
      throw new Error("cleanup readback mismatch");
    }
    await ses.cookies.flushStore();
    const afterFlush = hostSessionCookies(await transport.allCookies(), backendOrigin);
    if (afterFlush.length !== 1 || !validateStoredDesktopCookie(afterFlush, backendOrigin, cookie)) {
      throw new Error("flush readback mismatch");
    }
    const frameCookies = await transport.verifyDesktopSession(flow, identity);
    if (!frameCookies) throw new Error("authenticated session verification failed");
    const frameSessions = frameCookies.filter((stored) => stored?.name === "sid" && stored.path === "/");
    if (frameSessions.length !== 1 || !validateStoredDesktopCookie(frameSessions, backendOrigin, cookie)) {
      throw new Error("frame partition mismatch");
    }
    return true;
  } catch {
    if (!writeAttempted) return false;
    // Best-effort rollback. Never fall back to an unpartitioned cookie and
    // never report success unless every forward verification above passed.
    try {
      const current = hostSessionCookies(await transport.allCookies(), backendOrigin);
      for (const stored of current) await transport.deleteStored(stored);
      for (const old of backup) await transport.restoreStored(old);
      await ses.cookies.flushStore();
      const restored = hostSessionCookies(await transport.allCookies(), backendOrigin);
      const exact = restored.length === backup.length && backup.every((old) =>
        restored.some((stored) => sameStoredValue(stored, old)));
      if (!exact) return false;
    } catch {
      return false;
    }
    return false;
  }
}

/** Used by the pinned-runtime proof without exposing electronSession in main. */
export function desktopSession(partition: string): Session {
  return electronSession.fromPartition(partition);
}
