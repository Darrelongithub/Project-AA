/**
 * Boot-time configuration checks.
 *
 * Every variable here is read where it is used, which is fine for behaviour
 * but silent for operations: a deployment could run for months with an
 * insecure session cookie, a wildcard CORS-equivalent proxy setting, or
 * billing "enforced" without a provider key — and nothing said so.
 *
 * `preflight()` is pure (takes an env bag) so it can be tested without
 * touching the process environment. It returns findings; the caller decides
 * what to do. Only combinations that CANNOT work are errors.
 */
export type PreflightLevel = "error" | "warn";

export interface PreflightFinding {
  level: PreflightLevel;
  code: string;
  message: string;
}

export function preflight(env: NodeJS.ProcessEnv): PreflightFinding[] {
  const findings: PreflightFinding[] = [];
  const flag = (name: string): boolean => env[name] === "1";
  const value = (name: string): string => (env[name] ?? "").trim();
  const mode = value("MODE") === "live" ? "live" : "mock";
  const enforcement = value("BILLING_ENFORCEMENT");

  if (mode === "mock") {
    findings.push({
      level: "warn",
      code: "mock_mode",
      message: "MODE is not 'live': outbound mail is recorded, not delivered, and no mailbox is polled. Set MODE=live for a customer-facing deployment.",
    });
  }

  if (!flag("COOKIE_SECURE")) {
    findings.push({
      level: "warn",
      code: "cookie_insecure",
      message: "COOKIE_SECURE is not 1: session cookies will be sent without the Secure flag. Required behind HTTPS.",
    });
  }

  if (!flag("TRUST_PROXY")) {
    findings.push({
      level: "warn",
      code: "trust_proxy_off",
      message: "TRUST_PROXY is not 1: behind a reverse proxy every request appears to come from the proxy, so per-IP login throttling becomes one global bucket.",
    });
  }

  if (!value("PUBLIC_APP_URL")) {
    findings.push({
      level: "warn",
      code: "public_app_url_missing",
      message: "PUBLIC_APP_URL is not set: hosted billing checkout cannot start. Set it to the HTTPS origin customers use.",
    });
  } else {
    try {
      const url = new URL(value("PUBLIC_APP_URL"));
      if (url.protocol !== "https:" && env.NODE_ENV !== "test") {
        findings.push({ level: "error", code: "public_app_url_insecure", message: "PUBLIC_APP_URL must use HTTPS." });
      }
      if (url.username || url.password || url.search || url.hash) {
        findings.push({ level: "error", code: "public_app_url_dirty", message: "PUBLIC_APP_URL must be a clean origin (no credentials, query or fragment)." });
      }
    } catch {
      findings.push({ level: "error", code: "public_app_url_invalid", message: "PUBLIC_APP_URL is not a valid URL." });
    }
  }

  // Integration credentials are stored encrypted; without a key a connected
  // mailbox cannot be saved at all, and an existing row cannot be read.
  if (!value("SECRETS_ENCRYPTION_KEY")) {
    findings.push({
      level: mode === "live" ? "error" : "warn",
      code: "secrets_key_missing",
      message: "SECRETS_ENCRYPTION_KEY is not set: mailbox credentials cannot be stored encrypted (and stored ones cannot be read). Generate one with `openssl rand -base64 32` and keep it outside the database.",
    });
  }

  // A backup of customer documents is data at rest; encrypt it or say so.
  if (!value("BACKUP_ENCRYPTION_KEY") && !flag("ALLOW_UNENCRYPTED_BACKUPS")) {
    findings.push({
      level: "warn",
      code: "backup_key_missing",
      message: "BACKUP_ENCRYPTION_KEY is not set: `npm run backup` will refuse to write an unencrypted backup of customer documents.",
    });
  }

  if (enforcement === "enforce" || enforcement === "observe") {
    if (!value("PAYSTACK_SECRET_KEY")) {
      findings.push({
        level: enforcement === "enforce" ? "error" : "warn",
        code: "paystack_missing",
        message: `BILLING_ENFORCEMENT=${enforcement} but PAYSTACK_SECRET_KEY is not set: checkout and renewals cannot run.`,
      });
    }
    if (!value("BILLING_ENCRYPTION_KEY")) {
      findings.push({
        level: enforcement === "enforce" ? "error" : "warn",
        code: "billing_key_missing",
        message: "BILLING_ENCRYPTION_KEY is not set: reusable card authorizations cannot be stored, so renewals will fail.",
      });
    }
    if (enforcement === "enforce" && !flag("COOKIE_SECURE")) {
      findings.push({
        level: "error",
        code: "enforce_without_https",
        message: "BILLING_ENFORCEMENT=enforce requires COOKIE_SECURE=1: payment and session cookies must not travel over plain HTTP.",
      });
    }
  }

  if (!value("ARCHIVE_ENCRYPTION_KEY")) {
    findings.push({
      level: "warn",
      code: "archive_key_missing",
      message: "ARCHIVE_ENCRYPTION_KEY is not set: retention archiving of completed cases (npm run retain) will refuse to run.",
    });
  }

  if (!value("GOOGLE_CLIENT_ID") && !value("GMAIL_OAUTH_CLIENT_ID")) {
    findings.push({
      level: "warn",
      code: "google_oauth_missing",
      message: "No GOOGLE_CLIENT_ID: customers would have to create their own Google Cloud OAuth client before connecting a mailbox. Provision one for the installation.",
    });
  }

  return findings;
}

/** One-line, framed-friendly rendering. */
export function describeFinding(finding: PreflightFinding): string {
  return `config_${finding.code} [${finding.level}] ${finding.message}`;
}
