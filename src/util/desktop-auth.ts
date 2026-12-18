/** Canonical values shared by the browser OAuth routes and desktop exchange. */
import { createHash } from "crypto";

export type DesktopPurpose = "signin" | "mailbox";
export interface DesktopStartBinding { state: string; challenge: string; ticket?: string }

export function isDesktopState(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

export function isDesktopVerifier(value: unknown): value is string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(value)) return false;
  const decoded = Buffer.from(value, "base64url");
  return decoded.length === 32 && decoded.toString("base64url") === value;
}

export function isDesktopChallenge(value: unknown): value is string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(value)) return false;
  const decoded = Buffer.from(value, "base64url");
  return decoded.length === 32 && decoded.toString("base64url") === value;
}

export function desktopVerifierChallenge(verifier: string): string | null {
  return isDesktopVerifier(verifier)
    ? createHash("sha256").update(verifier).digest("base64url")
    : null;
}

/** A canonical HTTP(S) origin, with no path, credentials, query or fragment. */
export function canonicalDesktopOrigin(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 2048 || value !== value.trim()) return null;
  try {
    const url = new URL(value);
    if ((url.protocol !== "https:" && url.protocol !== "http:")
      || url.username || url.password || url.pathname !== "/" || url.search || url.hash
      || value !== url.origin) return null;
    return url.origin;
  } catch {
    return null;
  }
}

/** HTTPS always; plain HTTP is only an explicit loopback development choice. */
export function isSafeDesktopOrigin(value: unknown, allowInsecureDevelopment = false): value is string {
  const origin = canonicalDesktopOrigin(value);
  if (!origin) return false;
  const url = new URL(origin);
  if (url.protocol === "https:") return true;
  const hostname = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return allowInsecureDevelopment && url.protocol === "http:"
    && (hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1");
}

function queryRecord(params: URLSearchParams): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const key of new Set(params.keys())) {
    const values = params.getAll(key);
    result[key] = values.length === 1 ? values[0] : values;
  }
  return result;
}

/**
 * The main process emits this marked start query. Mailbox starts additionally
 * carry a single-use reference to a server-side staff/tenant binding. That
 * ticket cannot create a session; the verifier and session id never appear.
 */
export function parseDesktopStartQuery(query: unknown, purpose: DesktopPurpose): DesktopStartBinding | null {
  if (typeof query !== "object" || query === null || Array.isArray(query)) return null;
  const value = query as Record<string, unknown>;
  const keys = Object.keys(value).sort();
  const baseKeys = "desktop,desktop_challenge,desktop_state";
  const mailboxKeys = "desktop,desktop_challenge,desktop_state,desktop_ticket";
  if (keys.join(",") !== (purpose === "mailbox" ? mailboxKeys : baseKeys)) return null;
  if (value.desktop !== "1" || !isDesktopState(value.desktop_state)
    || !isDesktopChallenge(value.desktop_challenge)) return null;
  if (purpose === "mailbox" && !isDesktopState(value.desktop_ticket)) return null;
  return {
    state: value.desktop_state,
    challenge: value.desktop_challenge,
    ...(purpose === "mailbox" ? { ticket: value.desktop_ticket as string } : {}),
  };
}

export function hasDesktopStartMarker(query: unknown): boolean {
  return typeof query === "object" && query !== null
    && Object.prototype.hasOwnProperty.call(query, "desktop");
}

export function desktopMailboxStartPath(binding: DesktopStartBinding): string | null {
  if (!isDesktopState(binding.state) || !isDesktopChallenge(binding.challenge)
    || !isDesktopState(binding.ticket)) return null;
  return `/settings/gmail/connect?desktop=1&desktop_state=${binding.state}&desktop_challenge=${binding.challenge}&desktop_ticket=${binding.ticket}`;
}

/** Only the canonical marked mailbox path may be resumed after browser login. */
export function parseDesktopMailboxStartPath(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 1024 || !value.startsWith("/settings/gmail/connect?")) return null;
  try {
    const url = new URL(value, "https://desktop-login.invalid");
    if (url.origin !== "https://desktop-login.invalid" || url.pathname !== "/settings/gmail/connect"
      || url.hash || url.username || url.password) return null;
    const binding = parseDesktopStartQuery(queryRecord(url.searchParams), "mailbox");
    const canonical = binding ? desktopMailboxStartPath(binding) : null;
    return canonical === value ? canonical : null;
  } catch {
    return null;
  }
}
