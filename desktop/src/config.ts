/**
 * Backend-URL configuration for the ARS desktop shell.
 *
 * This module is pure (no Electron imports) so it can be unit-tested in
 * plain Node. The shell never hardcodes a production host: there is no
 * production deployment yet, so the build-time fallback is the documented
 * local backend (http://localhost:8080, see README.md / .env.example).
 *
 * Precedence (highest first):
 *   1. ARS_BACKEND_URL environment variable
 *   2. URL saved by the user via the shell's "Change backend" screen
 *      (stored by main.ts in the OS user-data folder, never in the repo)
 *   3. Build-time default baked at package time from ARS_BACKEND_URL, or
 *      the local-proof default below.
 */
export const LOCAL_PROOF_DEFAULT_BACKEND = "http://localhost:8080";

export type BackendConfigResult =
  | { ok: true; url: string; origin: string; source: "env" | "saved" | "build-default" | "local-proof-default"; allowInsecureDevelopment: boolean }
  | { ok: false; source: "env" | "saved" | "build-default" | "local-proof-default"; input: string; reason: string };

/** Plain-words reasons, safe to show on the shell's error screens. */
export function validateBackendUrl(raw: string): { ok: true; url: string; origin: string } | { ok: false; reason: string } {
  const input = (raw ?? "").trim();
  if (!input) return { ok: false, reason: "No backend address is set." };
  if (/\s/.test(input)) return { ok: false, reason: "The backend address contains spaces. Check for a copying mistake and try again." };
  let parsed: URL;
  try {
    parsed = new URL(input);
  } catch {
    return { ok: false, reason: "That does not look like a complete web address. It should look like https://example.com or http://localhost:8080." };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, reason: "The backend address must start with http:// or https://." };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: "The backend address must not contain a username or password. Sign-in happens on the ARS sign-in page, not in the address." };
  }
  if (!parsed.hostname) return { ok: false, reason: "The backend address is missing its host name." };
  // 0.0.0.0 / [::] are bind addresses, not addresses a browser can visit
  // (the web app itself documents the same rule in src/web/oauth.ts).
  if (parsed.hostname === "0.0.0.0" || parsed.hostname === "::" || parsed.hostname === "[::]") {
    return { ok: false, reason: "That address is a server bind address and cannot be opened. Use the address staff actually visit, for example http://localhost:8080." };
  }
  if (parsed.pathname !== "" && parsed.pathname !== "/") {
    return { ok: false, reason: "Use only the main address of the ARS service, without a page path at the end." };
  }
  if (parsed.search || parsed.hash) {
    return { ok: false, reason: "Use only the main address of the ARS service, without anything after the host and port." };
  }
  return { ok: true, url: parsed.origin, origin: parsed.origin };
}

export function resolveBackendUrl(input: {
  envUrl?: string | null;
  savedUrl?: string | null;
  buildDefaultUrl?: string | null;
  /** Explicit local-proof opt-in; loopback is still enforced by auth-return. */
  allowInsecureDevelopment?: boolean;
}): BackendConfigResult {
  const allowInsecureDevelopment = input.allowInsecureDevelopment === true;
  const candidates: Array<{ source: BackendConfigResult["source"]; value: string | null | undefined }> = [
    { source: "env", value: input.envUrl },
    { source: "saved", value: input.savedUrl },
    { source: "build-default", value: input.buildDefaultUrl },
  ];
  for (const candidate of candidates) {
    const value = (candidate.value ?? "").trim();
    if (!value) continue;
    const checked = validateBackendUrl(value);
    if (checked.ok) return { ok: true, url: checked.url, origin: checked.origin, source: candidate.source, allowInsecureDevelopment };
    return { ok: false, source: candidate.source, input: value, reason: checked.reason };
  }
  const fallback = validateBackendUrl(LOCAL_PROOF_DEFAULT_BACKEND);
  // The constant above is valid by construction; the branch exists so a bad
  // future edit fails as a plain-words error instead of a thrown exception.
  if (fallback.ok) return { ok: true, url: fallback.url, origin: fallback.origin, source: "local-proof-default", allowInsecureDevelopment };
  return { ok: false, source: "local-proof-default", input: LOCAL_PROOF_DEFAULT_BACKEND, reason: fallback.reason };
}
