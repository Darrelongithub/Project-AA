/**
 * Navigation policy for the ARS desktop shell.
 *
 * Pure module (no Electron imports) — unit-tested in plain Node and used by
 * main.ts for will-navigate / will-redirect / window-open decisions.
 *
 * Only the exact backend Google sign-in and mailbox-connect entry points are
 * marked for a desktop transaction. main.ts creates the state/verifier and
 * constructs the marked URL; this module never accepts a return destination.
 * Other same-origin pages, including OAuth callbacks and password sign-in,
 * stay in-window. Google auth hosts and other external web origins go to the
 * system browser; dangerous/unknown schemes are blocked.
 */
import { desktopOAuthEntry } from "./auth-return";

export type NavigationAction = "allow" | "external" | "google-handoff" | "block";
export interface NavigationDecision { action: NavigationAction; reason: string }

const GOOGLE_AUTH_HOSTS = new Set(["accounts.google.com"]);

function parse(value: string): URL | null {
  try { return new URL(value); } catch { return null; }
}

export function isGoogleAuthUrl(raw: string): boolean {
  const url = parse(raw);
  if (!url) return false;
  if (GOOGLE_AUTH_HOSTS.has(url.hostname)) return true;
  return url.hostname.endsWith(".google.com") && url.pathname.startsWith("/o/oauth2/");
}

export function decideNavigation(rawTarget: string, backendOrigin: string): NavigationDecision {
  const target = parse(rawTarget);
  if (!target) return { action: "block", reason: "unparseable-url" };
  const backend = parse(backendOrigin);
  if (!backend) return { action: "block", reason: "backend-origin-invalid" };
  if (target.protocol === "mailto:" || target.protocol === "tel:") {
    return { action: "external", reason: "external-handler-scheme" };
  }
  if (target.protocol !== "http:" && target.protocol !== "https:") {
    return { action: "block", reason: `scheme-not-allowed:${target.protocol}` };
  }
  if (desktopOAuthEntry(rawTarget, backend.origin)) {
    return { action: "google-handoff", reason: "desktop-oauth-start-system-browser" };
  }
  if (isGoogleAuthUrl(rawTarget)) {
    return { action: "google-handoff", reason: "google-auth-system-browser" };
  }
  if (target.origin === backend.origin) return { action: "allow", reason: "backend-origin" };
  return { action: "external", reason: "external-origin" };
}

/** True when arriving at this URL means the web session ended and the app's
 * own sign-in page is showing (the backend redirects there itself). */
export function isSignInUrl(rawTarget: string, backendOrigin: string): boolean {
  const target = parse(rawTarget);
  const backend = parse(backendOrigin);
  if (!target || !backend) return false;
  return target.origin === backend.origin && (target.pathname === "/login" || target.pathname === "/setup");
}
