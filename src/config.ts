/**
 * Configuration. Everything external (Gemini, Gmail) is optional: without
 * credentials the system runs in mock mode (tests, simulation, demo).
 */
import { isIP } from "node:net";
import { DEFAULT_INTAKE_HOTWORDS } from "./intake";
import type { Repo } from "./db/repo";
import { envInt } from "./util/envnum";
import * as dotenv from "dotenv";

dotenv.config();

export interface AppConfig {
  mode: "mock" | "live";
  dbPath: string;
  /**
   * Bind address for the HTTP listener (`HOST` env). Defaults to `0.0.0.0`
   * (all interfaces) when unset; set `127.0.0.1` when an on-host reverse
   * proxy is the only intended path to the app. See `parseHost`.
   */
  host: string;
  port: number;
  gmail?: {
    address: string;
    clientId: string;
    clientSecret: string;
    refreshToken: string;
    /** Gmail label to watch instead of the inbox (optional). */
    label?: string;
  };
  ingestLookbackDays: number;
  disableOcr: boolean;
  logToFile: boolean;
  /** Factual auto-replies (receipt/missing-docs/status). Never decisions. */
  autoMissingDocsEmails: boolean;
  autoStatusAnswers: boolean;
}

/**
 * Bind address for the HTTP listener (`HOST` env). Unset keeps the historic
 * `0.0.0.0` (all interfaces) default. An explicitly set but empty or invalid
 * value is a startup error: silently falling back to all interfaces would
 * widen exposure exactly when an operator meant to restrict it (for example
 * `HOST=127.0.0.1` behind an on-host reverse proxy). Accepts an IPv4/IPv6
 * literal or `localhost`.
 */
export function parseHost(raw: string | undefined): string {
  if (raw === undefined) return "0.0.0.0";
  const host = raw.trim();
  if (!host) {
    throw new Error(
      "HOST is set but empty: set HOST to 0.0.0.0 (all interfaces), 127.0.0.1 (loopback only), another IP literal, or unset HOST entirely.",
    );
  }
  if (host === "localhost" || isIP(host)) return host;
  throw new Error(
    `HOST "${raw}" is not a valid bind address: use an IPv4/IPv6 literal (for example 0.0.0.0 or 127.0.0.1) or "localhost", or unset HOST entirely.`,
  );
}

export function loadConfig(): AppConfig {
  const env = process.env;
  const mode = env.MODE === "live" ? "live" : "mock";
  const gmailConfigured =
    !!env.GMAIL_ADDRESS &&
    !!env.GMAIL_OAUTH_CLIENT_ID &&
    !!env.GMAIL_OAUTH_CLIENT_SECRET &&
    !!env.GMAIL_OAUTH_REFRESH_TOKEN;

  return {
    mode,
    dbPath: env.DB_PATH || "./data/email-sorter.sqlite",
    host: parseHost(env.HOST),
    port: envInt(env.PORT, 8080),
    gmail: gmailConfigured
      ? {
          address: env.GMAIL_ADDRESS!,
          clientId: env.GMAIL_OAUTH_CLIENT_ID!,
          clientSecret: env.GMAIL_OAUTH_CLIENT_SECRET!,
          refreshToken: env.GMAIL_OAUTH_REFRESH_TOKEN!,
          label: env.GMAIL_LABEL || undefined,
        }
      : undefined,
    // A two-day default silently hid older applications. Settings can still
    // override this per deployment, but a fresh server starts with a useful
    // two-week history window (the web UI can backfill 30/90/365 days).
    ingestLookbackDays: envInt(env.INGEST_LOOKBACK_DAYS, 14),
    disableOcr: env.DISABLE_OCR === "1",
    logToFile: env.LOG_TO_FILE !== "0",
    autoMissingDocsEmails: env.AUTO_MISSING_DOCS_EMAILS !== "0",
    autoStatusAnswers: env.AUTO_STATUS_ANSWERS !== "0",
  };
}

/**
 * INSTALLATION-wide operational defaults (platform-owned). Nothing that a
 * customer owns belongs here — see `ORGANIZATION_SETTING_DEFAULTS` in db/repo.
 *
 * `intake_hotwords` seeds each organization's own starting list; it is not a
 * shared value that tenants read from each other.
 */
export const DEFAULT_SETTINGS: Record<string, string> = {
  webhook_rate_limit_per_minute: "30", // installation-wide fallback for per-organization limits
  intake_hotwords: DEFAULT_INTAKE_HOTWORDS, // starting word list copied into each organization
};

/**
 * Intake hotwords for ONE organization.
 *
 * The value is CUSTOMER-owned: it selects which of that customer's mail becomes
 * a case, so a word list one tenant adds can never widen another tenant's
 * intake (BUG-11 followed by every tenant reading the same global key). An
 * organization that has never set one gets the documented starter list.
 */
export function intakeHotwordsFor(
  repo: Pick<Repo, "getOrganizationSetting">,
  organizationId: number
): string {
  return repo.getOrganizationSetting(organizationId, "intake_hotwords", DEFAULT_INTAKE_HOTWORDS).trim();
}

/** Add hotwords to ONE organization; no other organization's list is touched. */
export function addIntakeHotwords(
  repo: Pick<Repo, "getOrganizationSetting" | "setOrganizationSetting">,
  organizationId: number,
  words: string[]
): void {
  const set = new Set<string>(
    repo.getOrganizationSetting(organizationId, "intake_hotwords", DEFAULT_INTAKE_HOTWORDS)
      .split(",").map((w: string) => w.trim().toLowerCase()).filter(Boolean)
  );
  for (const w of words) set.add(w.toLowerCase());
  repo.setOrganizationSetting(organizationId, "intake_hotwords", [...set].join(", "));
}
// NOTE: the sender display name is NOT a setting — it lives on the
// organization row (`organizations.from_name`) and is applied to the MIME
// of every outgoing message (PPR P1-5). The old dead `from_name` setting
// is migrated there and then removed.
