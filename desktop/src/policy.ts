/**
 * Navigation policy for the ARS desktop shell.
 *
 * Pure module (no Electron imports) — unit-tested in plain Node and used by
 * main.ts for will-navigate / will-redirect / window-open decisions.
 *
 * Rules:
 *  - Same origin as the configured backend  -> allow inside the window.
 *    This includes the web app's own Google return URLs
 *    (/auth/google/callback, /settings/gmail/callback): they must land in
 *    the same browser context that started the flow, because the backend
 *    binds OAuth state to its `oauth_browser` cookie (src/web/server.ts).
 *  - Google accounts / OAuth authorize hosts -> "google-handoff": open in
 *    the system browser and show the shell's plain-words handoff screen.
 *    Google blocks OAuth inside embedded webviews (disallowed_useragent),
 *    so loading accounts.google.com inside the shell would strand the user
 *    on a Google error page. See docs/windows-desktop.md for the honest
 *    limits of this handoff (no backend change, no token storage).
 *  - Any other http(s) origin               -> system browser.
 *  - mailto: / tel:                         -> system handler.
 *  - Everything else (file:, javascript:, data:, blob:, unknown schemes,
 *    unparseable input)                     -> block.
 */

export type NavigationAction = "allow" | "external" | "google-handoff" | "block";

export interface NavigationDecision {
  action: NavigationAction;
  reason: string;
}

const GOOGLE_AUTH_HOSTS = new Set(["accounts.google.com"]);

function parse(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

export function isGoogleAuthUrl(raw: string): boolean {
  const url = parse(raw);
  if (!url) return false;
  if (GOOGLE_AUTH_HOSTS.has(url.hostname)) return true;
  // The backend redirects to accounts.google.com/o/oauth2/v2/auth today;
  // keep the host check above as the rule and treat the OAuth path on any
  // google.com host as an auth handoff too (defence in depth, still no
  // credential handling in the shell).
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
  if (isGoogleAuthUrl(rawTarget)) {
    return { action: "google-handoff", reason: "google-auth-system-browser" };
  }
  if (target.origin === backend.origin) {
    return { action: "allow", reason: "backend-origin" };
  }
  return { action: "external", reason: "external-origin" };
}

/** True when arriving at this URL means the web session ended and the app's
 * own sign-in page is showing (the backend redirects there itself). The
 * shell does not intercept it — this helper exists for smoke checks. */
export function isSignInUrl(rawTarget: string, backendOrigin: string): boolean {
  const target = parse(rawTarget);
  const backend = parse(backendOrigin);
  if (!target || !backend) return false;
  return target.origin === backend.origin && (target.pathname === "/login" || target.pathname === "/setup");
}
