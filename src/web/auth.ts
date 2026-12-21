/**
 * Auth: DB-backed sessions, scrypt password verification, CSRF tokens,
 * role guards (feature 31, 32). No external auth services — portable.
 *
 * Roles (round 18 onward there are exactly TWO):
 *   admin — everything incl. staff management, settings, templates, exports
 *   user  — case work within their assigned case types (OR-8 scoping)
 */
import type { NextFunction, Request, Response } from "express";
import type { Repo } from "../db/repo";
import type { StaffUser } from "../types";
import { verifyPassword } from "../util/password";

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      staff?: StaffUser;
      csrfToken?: string;
      sessionId?: string;
      theme?: "light" | "dark";
      mode?: "obsidian" | "ember" | "paper";
    }
  }
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (!k) continue;
    // decodeURIComponent THROWS on malformed percent-escapes ("sid=%zz").
    // This runs in middleware on every request — an unguarded throw there
    // turns one poisoned cookie into a 500 on every page.
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

/**
 * HTTPS reverse proxies can embed the app in a cross-site preview frame. Use
 * SameSite=None + Secure for HTTPS deployments, and optionally CHIPS
 * partitioning where third party cookies are blocked. Plain local HTTP keeps
 * the safer Lax default.
 */
function cookieSite(secure: boolean, partitioned: boolean): string {
  return secure
    ? `SameSite=None; Secure;${partitioned ? " Partitioned;" : ""}`
    : "SameSite=Lax;";
}

export function sessionCookie(token: string, maxAgeSec: number, secure = false, partitioned = false): string {
  return `sid=${token}; Path=/; HttpOnly; ${cookieSite(secure, partitioned)} Max-Age=${maxAgeSec}`;
}

export function clearSessionCookie(secure = false, partitioned = false): string {
  return `sid=; Path=/; HttpOnly; ${cookieSite(secure, partitioned)} Max-Age=0`;
}

export function authMiddleware(repo: Repo) {
  return (req: Request, _res: Response, next: NextFunction) => {
    const cookies = parseCookies(req.headers.cookie);
    // Paper (light) is the current visual default; a saved dark appearance is
    // explicit. The cookie may hold a mode name (obsidian/ember/paper) or a
    // legacy theme name (dark/light) from before modes existed.
    const savedTheme = cookies["theme"];
    req.theme = savedTheme === "dark" || savedTheme === "obsidian" || savedTheme === "ember" ? "dark" : "light";
    req.mode = savedTheme === "ember" ? "ember" : savedTheme === "obsidian" || savedTheme === "dark" ? "obsidian" : "paper";
    const sid = cookies["sid"];
    if (sid) {
      const session = repo.getSession(sid);
      if (session) {
        // Re-read the operator grant on EVERY request: revoking it must take
        // effect immediately, and granting it must not require a new sign-in.
        const granted = repo.isPlatformAdmin(session.staff.id);
        req.staff = {
          ...session.staff,
          is_platform_admin: granted,
          can_switch_org: granted || session.staff.is_platform_owner === true,
        };
        req.csrfToken = session.csrf;
        req.sessionId = sid;
      }
    }
    next();
  };
}

export function requireLogin(req: Request, res: Response, next: NextFunction): void {
  if (!req.staff) {
    res.redirect("/login");
    return;
  }
  next();
}

export function requireRole(...roles: Array<StaffUser["role"]>) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!req.staff) {
      res.redirect("/login");
      return;
    }
    if (!roles.includes(req.staff.role)) {
      res.status(403).send("403 — your role does not permit this action.");
      return;
    }
    next();
  };
}

/**
 * PLATFORM-OWNER guard — service administration, not workspace administration.
 *
 * Distinct from `requireRole("admin")` on purpose. Creating organizations,
 * switching between customer workspaces, managing the installation-wide AI
 * key, configuring payment credentials and seeing platform-wide operational
 * data belong to whoever runs the service. A customer's administrator holds an
 * `admin` role over THEIR workspace and must not acquire any of those merely by
 * having that role, nor by holding a subscription.
 *
 * The capability comes from the EXPLICIT operator grant, not from holding the
 * `admin` role in whichever institution happens to be first. On a fresh install
 * the first institution is the platform-owner tenant, so a role-based rule
 * would hand every early customer's administrator the whole installation —
 * exactly the organization-1 shortcut the tenant model exists to remove.
 *
 * Fails closed: no grant on the request means a plain refusal.
 */
/**
 * Either an explicitly granted operator (`staff_users.is_platform_admin`, see
 * `npm run platform:grant`) or an administrator of the NAMED head-office tenant.
 * Merely being the administrator of organization 1 is not either of those.
 */
export function isPlatformOperator(staff: { is_platform_owner?: boolean; is_platform_admin?: boolean } | null | undefined): boolean {
  return staff?.is_platform_admin === true || staff?.is_platform_owner === true;
}

export function requirePlatformOwner(req: Request, res: Response, next: NextFunction): void {
  if (!req.staff) {
    res.redirect("/login");
    return;
  }
  if (!isPlatformOperator(req.staff)) {
    res.status(403).send("403 — this is a platform-level operation, not a workspace setting.");
    return;
  }
  next();
}

/**
 * PLATFORM-ADMIN guard — the installation console itself.
 *
 * Stricter than `requirePlatformOwner`, and deliberately so: being the
 * administrator of the FIRST institution (the platform-owner tenant on a fresh
 * install) is not an appointment to run the service. Provisioning institutions,
 * reading other institutions' connections and releasing held mail all require
 * the explicit operator grant (`npm run platform:grant`, or the console's own
 * grant route). That grant is what makes organization #1 stop being a shortcut.
 *
 * Absent the grant the answer is a plain 403: the caller is a real workspace
 * administrator (otherwise the session would not exist), so refusing them
 * honestly — rather than pretending the console is not there — is both truer
 * and easier to support.
 */
export function requirePlatformAdmin(req: Request, res: Response, next: NextFunction): void {
  if (!req.staff) {
    res.redirect("/login");
    return;
  }
  if (!isPlatformOperator(req.staff)) {
    res.status(403).send("403 — this is a platform-level operation, not a workspace setting.");
    return;
  }
  next();
}

/** CSRF check for all state-changing POSTs from authenticated staff. */
export function csrfCheck(req: Request, res: Response, next: NextFunction): void {
  if (req.method !== "POST") return next();
  const provided = (req.body && req.body._csrf) || req.headers["x-csrf-token"];
  if (!req.staff || !req.csrfToken || provided !== req.csrfToken) {
    res.status(403).send("403 — CSRF validation failed.");
    return;
  }
  next();
}

export function loginAttempt(repo: Repo, username: string, password: string): StaffUser | null {
  const row = repo.getStaffByUsername(username.trim());
  if (!row || row.active !== 1) return null;
  if (!verifyPassword(password, row.password_hash)) return null;
  return { id: row.id, username: row.username, display_name: row.display_name, role: row.role as StaffUser["role"], active: row.active, demo: row.demo };
}
