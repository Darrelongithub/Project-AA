/**
 * Pure parsing/validation for the browser -> desktop Google return.
 *
 * The deep link carries only flow, desktop-generated OAuth state and a
 * short-lived handoff code. The PKCE verifier stays in Electron main. This
 * module has no Electron imports so plain Node tests exercise the same rules.
 */
import { createHash, randomBytes } from "crypto";
import { isIP } from "net";
import { getDomain } from "tldts";

export const DESKTOP_PROTOCOL = "ars-desktop";
export const DESKTOP_EXCHANGE_PATH = "/auth/desktop/exchange";
export const DESKTOP_SESSION_MAX_AGE_SEC = 8 * 3600;

export type DesktopReturnFlow = "signin" | "mailbox";
export type DesktopCookieSameSite = "lax" | "no_restriction";
export interface DesktopReturnLink { flow: DesktopReturnFlow; state: string; code: string }
export interface DesktopTransaction {
  state: string;
  verifier: string;
  challenge: string;
  flow: DesktopReturnFlow;
  backendOrigin: string;
  expiresAt: number;
}
export interface DesktopSession {
  token: string;
  expiresAt: string;
  staffId: number;
  organizationId: number;
}
export interface DesktopSessionIdentity { staffId: number; organizationId: number }
export interface DesktopCookie {
  name: "sid";
  value: string;
  path: "/";
  httpOnly: true;
  secure: boolean;
  sameSite: DesktopCookieSameSite;
  partitioned: boolean;
  /** Seconds since the Unix epoch. */
  expirationDate: number;
}
export interface DesktopPartitionKey { topLevelSite: string; hasCrossSiteAncestor: boolean }
export interface StoredDesktopCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires: number;
  httpOnly: boolean;
  secure: boolean;
  session: boolean;
  sameSite?: string;
  priority?: string;
  sourceScheme?: string;
  sourcePort?: number;
  partitionKey?: Partial<DesktopPartitionKey> | null;
  partitionKeyOpaque?: boolean;
}

const HEX_256_RE = /^[a-f0-9]{64}$/;
const BASE64URL_32_RE = /^[A-Za-z0-9_-]{43}$/;
const MAX_RETURN_LENGTH = 512;
const MAX_COOKIE_HEADER_LENGTH = 4096;
const MAX_SESSION_AGE_MS = DESKTOP_SESSION_MAX_AGE_SEC * 1000 + 60_000;
const COOKIE_CLOCK_TOLERANCE_MS = 15_000;

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function backendUrl(raw: string): URL | null {
  try {
    const url = new URL(raw);
    if ((url.protocol !== "https:" && url.protocol !== "http:")
      || url.username || url.password || url.pathname !== "/" || url.search || url.hash) return null;
    return url;
  } catch {
    return null;
  }
}

function canonical32ByteValue(value: unknown): value is string {
  if (typeof value !== "string" || !BASE64URL_32_RE.test(value)) return false;
  const decoded = Buffer.from(value, "base64url");
  return decoded.length === 32 && decoded.toString("base64url") === value;
}

function normalizedHostname(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
}

function normalizedCookieHostname(domain: string): string {
  return domain.replace(/^\[|\]$/g, "").toLowerCase();
}

function sourcePort(url: URL): number {
  return Number(url.port || (url.protocol === "https:" ? 443 : 80));
}

export function isDesktopChallenge(value: unknown): value is string {
  return canonical32ByteValue(value);
}

export function isDesktopState(value: unknown): value is string {
  return typeof value === "string" && HEX_256_RE.test(value);
}

export function isDesktopVerifier(value: unknown): value is string {
  return canonical32ByteValue(value);
}

export function createDesktopVerifier(): string {
  return randomBytes(32).toString("base64url");
}

export function createDesktopState(): string {
  return randomBytes(32).toString("hex");
}

export function desktopVerifierChallenge(verifier: string): string | null {
  return isDesktopVerifier(verifier) ? createHash("sha256").update(verifier).digest("base64url") : null;
}

/** Accept only the canonical URL emitted by the backend — nothing similar. */
export function parseDesktopReturn(raw: string): DesktopReturnLink | null {
  if (typeof raw !== "string" || raw.length > MAX_RETURN_LENGTH || raw !== raw.trim()
    || /[\u0000-\u0020\u007f]/.test(raw) || !raw.startsWith("ars-desktop://auth/return?")) return null;
  let url: URL;
  try { url = new URL(raw); } catch { return null; }
  if (url.protocol !== "ars-desktop:" || url.host !== "auth" || url.pathname !== "/return"
    || url.username || url.password || url.port || url.hash) return null;
  const flow = url.searchParams.get("flow");
  const state = url.searchParams.get("state");
  const code = url.searchParams.get("code");
  if ((flow !== "signin" && flow !== "mailbox") || !isDesktopState(state) || !isDesktopState(code)) return null;
  if (url.searchParams.getAll("flow").length !== 1 || url.searchParams.getAll("state").length !== 1
    || url.searchParams.getAll("code").length !== 1 || [...url.searchParams.keys()].length !== 3) return null;
  if (raw !== `ars-desktop://auth/return?flow=${flow}&state=${state}&code=${code}`) return null;
  return { flow, state, code };
}

export function desktopReturnFromArgv(argv: readonly string[]): { sawProtocol: boolean; link: DesktopReturnLink | null } {
  const candidates = argv.filter((arg) => /^ars-desktop:/i.test(arg));
  if (candidates.length === 0) return { sawProtocol: false, link: null };
  if (candidates.length !== 1) return { sawProtocol: true, link: null };
  return { sawProtocol: true, link: parseDesktopReturn(candidates[0]) };
}

export interface DesktopOAuthEntry { flow: DesktopReturnFlow; path: "/auth/google" | "/settings/gmail/connect" }
export interface DesktopOAuthHandoff { flow: DesktopReturnFlow; url: string; state: string; challenge: string }

/** Recognise only the two fixed backend GET entry points. */
export function desktopOAuthEntry(rawTarget: string, backendOrigin: string): DesktopOAuthEntry | null {
  const backend = backendUrl(backendOrigin);
  if (!backend) return null;
  let target: URL;
  try { target = new URL(rawTarget); } catch { return null; }
  if (target.origin !== backend.origin || target.username || target.password) return null;
  const lowerPath = target.pathname.toLowerCase();
  const path = lowerPath.endsWith("/") ? lowerPath.slice(0, -1) : lowerPath;
  if (path === "/auth/google") return { flow: "signin", path: "/auth/google" };
  if (path === "/settings/gmail/connect") return { flow: "mailbox", path: "/settings/gmail/connect" };
  return null;
}

/** Build a marked start URL solely from fixed main-process values. */
export function desktopOAuthHandoff(
  rawTarget: string,
  backendOrigin: string,
  transaction: Pick<DesktopTransaction, "state" | "challenge">,
  allowInsecureDevelopment = false,
  ticket?: string,
): DesktopOAuthHandoff | null {
  const entry = desktopOAuthEntry(rawTarget, backendOrigin);
  const backend = backendUrl(backendOrigin);
  if (!entry || !backend || !isDesktopState(transaction.state) || !isDesktopChallenge(transaction.challenge)
    || !isSafeDesktopExchangeOrigin(backend.origin, allowInsecureDevelopment)
    || (entry.flow === "mailbox" ? !isDesktopState(ticket) : ticket !== undefined)) return null;
  return {
    flow: entry.flow,
    state: transaction.state,
    challenge: transaction.challenge,
    url: `${backend.origin}${entry.path}?desktop=1&desktop_state=${transaction.state}&desktop_challenge=${transaction.challenge}`
      + (entry.flow === "mailbox" ? `&desktop_ticket=${ticket}` : ""),
  };
}

export function desktopExchangeUrl(backendOrigin: string, allowInsecureDevelopment = false): string | null {
  const backend = backendUrl(backendOrigin);
  return backend && isSafeDesktopExchangeOrigin(backend.origin, allowInsecureDevelopment)
    ? `${backend.origin}${DESKTOP_EXCHANGE_PATH}`
    : null;
}

export function desktopBrowserStartUrl(backendOrigin: string, allowInsecureDevelopment = false): string | null {
  const backend = backendUrl(backendOrigin);
  return backend && isSafeDesktopExchangeOrigin(backend.origin, allowInsecureDevelopment)
    ? `${backend.origin}/auth/desktop/browser-start`
    : null;
}

/** HTTPS always; loopback HTTP only with an explicit development opt-in. */
export function isSafeDesktopExchangeOrigin(backendOrigin: string, allowInsecureDevelopment = false): boolean {
  const backend = backendUrl(backendOrigin);
  if (!backend) return false;
  if (backend.protocol === "https:") return true;
  const hostname = normalizedHostname(backend);
  return allowInsecureDevelopment && backend.protocol === "http:"
    && (hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1");
}

/** Main-only, single-use pending transactions keyed by OAuth state. */
export class DesktopTransactionStore {
  private readonly entries = new Map<string, DesktopTransaction>();
  constructor(private readonly ttlMs = 10 * 60_000, private readonly maxEntries = 16) {}

  create(
    flow: DesktopReturnFlow,
    backendOrigin: string,
    now = Date.now(),
    secrets: { state?: string; verifier?: string } = {},
  ): DesktopTransaction | null {
    const backend = backendUrl(backendOrigin);
    const state = secrets.state ?? createDesktopState();
    const verifier = secrets.verifier ?? createDesktopVerifier();
    const challenge = desktopVerifierChallenge(verifier);
    if (!backend || !isDesktopState(state) || !challenge || !Number.isFinite(now)
      || this.ttlMs < 1 || this.maxEntries < 1 || (flow !== "signin" && flow !== "mailbox")) return null;
    for (const [key, entry] of this.entries) if (entry.expiresAt <= now) this.entries.delete(key);
    if (this.entries.has(state)) return null;
    while (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.entries.delete(oldest.value);
    }
    const transaction = { state, verifier, challenge, flow, backendOrigin: backend.origin, expiresAt: now + this.ttlMs };
    this.entries.set(state, transaction);
    return { ...transaction };
  }

  take(state: string, flow: DesktopReturnFlow, backendOrigin: string, now = Date.now()): DesktopTransaction | null {
    const entry = this.entries.get(state);
    if (!entry) return null;
    if (entry.expiresAt <= now) { this.entries.delete(state); return null; }
    const backend = backendUrl(backendOrigin);
    if (!backend || entry.flow !== flow || entry.backendOrigin !== backend.origin) return null;
    this.entries.delete(state);
    return { ...entry };
  }
}

/** Validate the dedicated exchange JSON before accepting its cookie. */
export function parseDesktopExchangeResponse(
  payload: unknown,
  expectedFlow: DesktopReturnFlow,
  now = Date.now(),
): DesktopSession | null {
  const body = record(payload);
  if (!body || body.ok !== true || body.purpose !== expectedFlow
    || Object.keys(body).some((key) => !["ok", "purpose", "staffId", "organizationId", "session"].includes(key))
    || !Number.isSafeInteger(body.staffId) || Number(body.staffId) <= 0
    || !Number.isSafeInteger(body.organizationId) || Number(body.organizationId) <= 0) return null;
  const session = record(body.session);
  if (!session || Object.keys(session).some((key) => !["token", "expiresAt"].includes(key))
    || typeof session.token !== "string" || !HEX_256_RE.test(session.token)
    || typeof session.expiresAt !== "string") return null;
  const expiry = new Date(session.expiresAt).getTime();
  if (!Number.isFinite(expiry) || new Date(expiry).toISOString() !== session.expiresAt
    || expiry <= now || expiry > now + MAX_SESSION_AGE_MS) return null;
  return {
    token: session.token,
    expiresAt: session.expiresAt,
    staffId: Number(body.staffId),
    organizationId: Number(body.organizationId),
  };
}

/** The mailbox ticket is a reference, never a browser session or verifier. */
export function parseDesktopBrowserStartResponse(payload: unknown): { ticket: string } | null {
  const body = record(payload);
  if (!body || body.ok !== true || body.purpose !== "mailbox"
    || Object.keys(body).some((key) => !["ok", "purpose", "ticket"].includes(key))
    || !isDesktopState(body.ticket)) return null;
  return { ticket: body.ticket };
}

export function parseDesktopSessionVerification(
  payload: unknown,
  expectedFlow: DesktopReturnFlow,
  expected: DesktopSessionIdentity,
): boolean {
  const body = record(payload);
  return Boolean(body && body.ok === true && body.purpose === expectedFlow
    && Object.keys(body).length === 4
    && Object.keys(body).every((key) => ["ok", "purpose", "staffId", "organizationId"].includes(key))
    && body.staffId === expected.staffId && body.organizationId === expected.organizationId);
}

export interface DesktopCookieParseOptions {
  now?: number;
  responseDate?: string | null;
  allowInsecureDevelopment?: boolean;
}

/** Parse the exact existing session Set-Cookie shape; unknowns are refused. */
export function parseDesktopSessionCookie(
  header: string | null | undefined,
  session: DesktopSession,
  backendOrigin: string,
  options: DesktopCookieParseOptions = {},
): DesktopCookie | null {
  const now = options.now ?? Date.now();
  if (!header || header.length > MAX_COOKIE_HEADER_LENGTH || /[\r\n\u0000]/.test(header)
    || !isSafeDesktopExchangeOrigin(backendOrigin, options.allowInsecureDevelopment === true)) return null;
  const parts = header.split(";");
  if (parts.some((part) => !part.trim())) return null;
  const first = parts.shift()!.trim();
  const match = /^sid=([a-f0-9]{64})$/.exec(first);
  if (!match || match[1] !== session.token) return null;
  const attributes = new Map<string, string | null>();
  for (const part of parts) {
    const trimmed = part.trim();
    const equals = trimmed.indexOf("=");
    const name = (equals < 0 ? trimmed : trimmed.slice(0, equals)).toLowerCase();
    const value = equals < 0 ? null : trimmed.slice(equals + 1).trim();
    if (!name || attributes.has(name)) return null;
    attributes.set(name, value);
  }
  const allowed = new Set(["path", "httponly", "secure", "samesite", "partitioned", "max-age"]);
  if ([...attributes.keys()].some((name) => !allowed.has(name))) return null;
  if (attributes.get("path") !== "/" || !attributes.has("httponly") || attributes.get("httponly") !== null
    || (attributes.has("partitioned") && attributes.get("partitioned") !== null)
    || (attributes.has("secure") && attributes.get("secure") !== null)) return null;
  const sameSiteRaw = attributes.get("samesite")?.toLowerCase();
  const sameSite = sameSiteRaw === "lax" ? "lax" : sameSiteRaw === "none" ? "no_restriction" : null;
  const maxAgeRaw = attributes.get("max-age");
  if (!sameSite || maxAgeRaw !== String(DESKTOP_SESSION_MAX_AGE_SEC)) return null;
  const secure = attributes.has("secure");
  const partitioned = attributes.has("partitioned");
  if ((sameSite === "no_restriction" && !secure) || (partitioned && (!secure || sameSite !== "no_restriction"))) return null;
  const backend = new URL(backendOrigin);
  // Match src/web/auth.ts exactly: HTTPS is Secure + SameSite=None (CHIPS is
  // optional); opted-in plain loopback HTTP is non-Secure Lax without CHIPS.
  if (backend.protocol === "https:"
    ? !secure || sameSite !== "no_restriction"
    : secure || sameSite !== "lax" || partitioned) return null;
  const expiry = new Date(session.expiresAt).getTime();
  const dateMs = options.responseDate ? Date.parse(options.responseDate) : now;
  if (!Number.isFinite(expiry) || !Number.isFinite(dateMs) || expiry <= now
    || Math.abs(expiry - (dateMs + DESKTOP_SESSION_MAX_AGE_SEC * 1000)) > COOKIE_CLOCK_TOLERANCE_MS) return null;
  return {
    name: "sid", value: session.token, path: "/", httpOnly: true, secure,
    sameSite, partitioned, expirationDate: expiry / 1000,
  };
}

/**
 * CDP Network.setCookie parameters. PartitionKey implies CHIPS storage in the
 * pinned Chromium; source scheme/port are explicit because CDP otherwise
 * derives them from a URL with the port removed.
 */
export function desktopCookieCommand(backendOrigin: string, cookie: DesktopCookie): Record<string, unknown> | null {
  const backend = backendUrl(backendOrigin);
  const partitionSite = cookie.partitioned ? expectedDesktopPartitionSite(backendOrigin) : null;
  if (!backend || cookie.name !== "sid" || !isDesktopState(cookie.value) || cookie.path !== "/"
    || !cookie.httpOnly || !Number.isFinite(cookie.expirationDate) || cookie.expirationDate <= 0
    || (cookie.partitioned && (!cookie.secure || cookie.sameSite !== "no_restriction" || !partitionSite))) return null;
  return {
    name: cookie.name,
    value: cookie.value,
    url: `${backend.origin}/`,
    path: cookie.path,
    httpOnly: true,
    secure: cookie.secure,
    sameSite: cookie.sameSite === "lax" ? "Lax" : "None",
    expires: cookie.expirationDate,
    sourceScheme: backend.protocol === "https:" ? "Secure" : "NonSecure",
    sourcePort: sourcePort(backend),
    ...(cookie.partitioned && partitionSite ? {
      partitionKey: { topLevelSite: partitionSite, hasCrossSiteAncestor: false } satisfies DesktopPartitionKey,
    } : {}),
  };
}

function sameSiteMatches(actual: string | undefined, expected: DesktopCookieSameSite): boolean {
  if (expected === "lax") return actual === "Lax";
  return actual === "None";
}

/** Chromium SchemefulSite: registrable domain (private registries included),
 * IP/single-label host unchanged, and the scheme's default port. */
export function expectedDesktopPartitionSite(backendOrigin: string): string | null {
  const backend = backendUrl(backendOrigin);
  if (!backend || backend.protocol !== "https:") return null;
  const host = normalizedHostname(backend);
  const domain = isIP(host) ? host : (getDomain(host, { allowPrivateDomains: true }) ?? host);
  const serializedHost = isIP(domain) === 6 ? `[${domain}]` : domain;
  return `https://${serializedHost}`;
}

function validSerializedPartitionKey(key: Partial<DesktopPartitionKey> | null | undefined): key is DesktopPartitionKey {
  if (!key || typeof key.topLevelSite !== "string" || key.hasCrossSiteAncestor !== false) return false;
  try {
    const site = new URL(key.topLevelSite);
    return site.protocol === "https:" && !site.username && !site.password
      && site.pathname === "/" && !site.search && !site.hash && !site.port
      && site.origin === key.topLevelSite;
  } catch {
    return false;
  }
}

export function storedDesktopCookieMatches(
  cookie: StoredDesktopCookie,
  backendOrigin: string,
  expected: DesktopCookie,
  now = Date.now(),
): boolean {
  const backend = backendUrl(backendOrigin);
  if (!backend || expected.expirationDate * 1000 <= now || cookie.partitionKeyOpaque === true) return false;
  const expectedPartitionSite = expectedDesktopPartitionSite(backendOrigin);
  const partitionMatches = expected.partitioned
    ? validSerializedPartitionKey(cookie.partitionKey)
      && cookie.partitionKey.topLevelSite === expectedPartitionSite
    : (cookie.partitionKey === undefined || cookie.partitionKey === null);
  return cookie.name === expected.name && cookie.value === expected.value
    && normalizedHostname(backend) === normalizedCookieHostname(cookie.domain)
    && !cookie.domain.startsWith(".") && cookie.path === expected.path
    && cookie.httpOnly === expected.httpOnly && cookie.secure === expected.secure
    && cookie.session === false && sameSiteMatches(cookie.sameSite, expected.sameSite)
    && cookie.sourceScheme === (backend.protocol === "https:" ? "Secure" : "NonSecure")
    && cookie.sourcePort === sourcePort(backend)
    && Number.isFinite(cookie.expires) && Math.abs(cookie.expires - expected.expirationDate) <= 2
    && partitionMatches;
}

/** Read-back validation. Frame-specific Network.getCookies additionally proves
 * that a partitioned cookie is usable in that real top-level site context. */
export function validateStoredDesktopCookie(
  cookies: readonly StoredDesktopCookie[],
  backendOrigin: string,
  expected: DesktopCookie,
  now = Date.now(),
): boolean {
  return cookies.some((cookie) => storedDesktopCookieMatches(cookie, backendOrigin, expected, now));
}

/** Delete one exactly identified host/path cookie, including its CHIPS key. */
export function storedDesktopCookieDeleteCommand(backendOrigin: string, cookie: StoredDesktopCookie): Record<string, unknown> | null {
  const backend = backendUrl(backendOrigin);
  if (!backend || cookie.name !== "sid" || cookie.path !== "/" || cookie.partitionKeyOpaque === true
    || cookie.domain.startsWith(".") || normalizedCookieHostname(cookie.domain) !== normalizedHostname(backend)) return null;
  if (cookie.partitionKey && !validSerializedPartitionKey(cookie.partitionKey)) return null;
  return {
    name: "sid",
    url: `${backend.origin}/`,
    path: "/",
    ...(cookie.partitionKey ? { partitionKey: {
      topLevelSite: cookie.partitionKey.topLevelSite,
      hasCrossSiteAncestor: cookie.partitionKey.hasCrossSiteAncestor,
    } } : {}),
  };
}

/** Rebuild a known CDP cookie only for rollback after a failed installation. */
export function storedDesktopCookieRestoreCommand(backendOrigin: string, cookie: StoredDesktopCookie): Record<string, unknown> | null {
  const backend = backendUrl(backendOrigin);
  const sameSite = cookie.sameSite === "Lax" || cookie.sameSite === "Strict" || cookie.sameSite === "None"
    ? cookie.sameSite : null;
  if (!backend || cookie.name !== "sid" || cookie.path !== "/" || cookie.partitionKeyOpaque === true
    || cookie.domain.startsWith(".") || normalizedCookieHostname(cookie.domain) !== normalizedHostname(backend)
    || !sameSite || (cookie.priority !== undefined && cookie.priority !== "Medium")
    || (cookie.sourceScheme !== "Secure" && cookie.sourceScheme !== "NonSecure")
    || !Number.isInteger(cookie.sourcePort) || !Number.isFinite(cookie.expires)) return null;
  if (cookie.partitionKey && !validSerializedPartitionKey(cookie.partitionKey)) return null;
  return {
    name: cookie.name,
    value: cookie.value,
    url: `${backend.origin}/`,
    path: cookie.path,
    httpOnly: cookie.httpOnly,
    secure: cookie.secure,
    sameSite,
    expires: cookie.session ? -1 : cookie.expires,
    sourceScheme: cookie.sourceScheme,
    sourcePort: cookie.sourcePort,
    ...(cookie.partitionKey ? { partitionKey: {
      topLevelSite: cookie.partitionKey.topLevelSite,
      hasCrossSiteAncestor: cookie.partitionKey.hasCrossSiteAncestor,
    } } : {}),
  };
}
