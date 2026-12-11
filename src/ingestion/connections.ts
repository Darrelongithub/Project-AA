/**
 * One tenant's mailbox, resolved from ITS OWN connection row.
 *
 * Precedence: what the institution stored wins; the installation's
 * GOOGLE_CLIENT_ID/SECRET may supply a shared OAuth *client* (that is app
 * configuration, not a mailbox). The refresh token is only ever the tenant's
 * own — an environment refresh token is a legacy single-mailbox deployment and
 * is deliberately NOT borrowed by tenants.
 *
 * A row that exists but is disabled, or whose credentials cannot be decrypted,
 * resolves to a problem the tenant can see — never to another tenant's mailbox.
 */
import type { GmailConnectionStatus, Repo } from "../db/repo";
import { SecretBoxError } from "../util/secretbox";

export interface GmailConnectionConfig {
  address: string;
  clientId: string;
  clientSecret: string;
  refreshToken: string;
}

export interface ResolvedGmailConnection {
  organizationId: number;
  status: GmailConnectionStatus;
  config: GmailConnectionConfig | null;
  /** Why the connection cannot be used, in plain words (empty when it can). */
  problem: string;
  missing: string[];
}

export function resolveGmailConnection(
  repo: Repo,
  organizationId: number,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedGmailConnection | null {
  const status = repo.gmailConnectionStatus(organizationId);
  if (!status) return null;
  const envClientId = (env.GOOGLE_CLIENT_ID ?? env.GMAIL_OAUTH_CLIENT_ID ?? "").trim();
  const envClientSecret = (env.GOOGLE_CLIENT_SECRET ?? env.GMAIL_OAUTH_CLIENT_SECRET ?? "").trim();

  let storedClientId = "";
  let clientSecret = "";
  let refreshToken = "";
  let decryptionProblem = "";
  try {
    const stored = repo.getGmailConnection(organizationId);
    storedClientId = stored?.clientId ?? "";
    clientSecret = stored?.clientSecret || envClientSecret;
    refreshToken = stored?.refreshToken || "";
  } catch (error) {
    decryptionProblem = error instanceof SecretBoxError
      ? error.message
      : "stored credentials could not be read";
  }

  const clientId = storedClientId || envClientId;
  const missing: string[] = [];
  if (!status.address) missing.push("mailbox address");
  if (!clientId) missing.push("OAuth client ID");
  if (!clientSecret) missing.push("OAuth client secret");
  if (!refreshToken) missing.push("refresh token (connect with Google)");
  if (status.disabled) missing.push("connection is disconnected");

  const problem = decryptionProblem
    || (status.disabled ? "Gmail is disconnected for this institution." : "")
    || (missing.length ? `Gmail connection incomplete — missing: ${missing.join(", ")}` : "");

  const config = !problem && status.address && clientId && clientSecret && refreshToken
    ? { address: status.address, clientId, clientSecret, refreshToken }
    : null;
  return { organizationId, status, config, problem, missing };
}
