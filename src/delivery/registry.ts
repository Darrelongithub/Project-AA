/**
 * Per-organization Gmail client registry. The authenticated connector
 * determines organization ownership: each organization gets its OWN
 * GmailClient built from its OWN encrypted refresh token and the
 * platform operator's single OAuth client (environment). Changing
 * organization B's mailbox never touches organization A.
 *
 * Legacy fallback: the pre-existing installation-global connection
 * (environment GMAIL_* or Settings secrets) is served ONLY to its
 * explicit owner organization (decided by the migration marker in
 * db.ts). Unknown/conflicting legacy attribution is held for an
 * operator and served to nobody.
 */
import { createHash } from "crypto";
import type { Repo } from "../db/repo";
import { GmailClient } from "../ingestion/gmailClient";
import { GmailSender } from "../ingestion/sender";
import type { EmailSender } from "../pipeline/adapters";
import { decryptConnectionToken } from "./crypto";
import { log, logField } from "../util/log";

export interface PlatformOAuthClient {
  clientId: string;
  clientSecret: string;
}

export class ConnectionRegistry {
  private clientCache = new Map<number, { fingerprint: string; client: GmailClient }>();
  private senderCache = new Map<number, GmailSender>();

  constructor(
    private repo: Repo,
    private platformClient: PlatformOAuthClient | null,
    private legacyClient: GmailClient | null,
    private legacyOwnerOrgId: number | null,
    private fallbackSender: EmailSender | null,
  ) {}

  /** Explicit owner of the legacy global connection, or null (held/none). */
  legacyOwner(): number | null {
    return this.legacyOwnerOrgId;
  }

  /** Gmail client for one organization, or null when not connected. */
  clientForOrg(organizationId: number): GmailClient | null {
    const connection = this.repo.getConnection(organizationId);
    if (connection && (connection.status === "connected" || connection.status === "syncing") && connection.refresh_token_ciphertext) {
      if (!this.platformClient) {
        log(`registry: org ${organizationId} has a connection but no platform OAuth client is configured`, "warn");
        return null;
      }
      let refreshToken: string;
      try {
        refreshToken = decryptConnectionToken(connection.refresh_token_ciphertext);
      } catch (e) {
        log(`registry: org ${organizationId} credential unreadable (${logField((e as Error).message)}) — needs reconnect`, "warn");
        this.repo.setConnectionStatus(organizationId, "needs_reconnect", { lastError: "Stored credential could not be decrypted — reconnect required.", errorCode: "credential_unreadable" });
        return null;
      }
      const fingerprint = createHash("sha256").update(connection.refresh_token_ciphertext).digest("hex");
      const cached = this.clientCache.get(organizationId);
      if (cached && cached.fingerprint === fingerprint) return cached.client;
      const client = new GmailClient({
        address: connection.mailbox_address,
        clientId: this.platformClient.clientId,
        clientSecret: this.platformClient.clientSecret,
        refreshToken,
      });
      this.clientCache.set(organizationId, { fingerprint, client });
      this.senderCache.delete(organizationId);
      return client;
    }
    // An explicit disconnected/error connection must not silently fall back
    // to old credentials, even for the legacy owner.
    if (connection) return null;
    // Legacy global connection: only its explicit owner may use it.
    if (this.legacyClient && this.legacyOwnerOrgId === organizationId) {
      return this.legacyClient;
    }
    return null;
  }

  /** Sender for one organization: its own Gmail sender, else the
   *  fallback (mock/test sender) when no connection exists. */
  senderForOrg(organizationId: number): EmailSender | null {
    const client = this.clientForOrg(organizationId);
    if (client) {
      let sender = this.senderCache.get(organizationId);
      if (!sender) {
        sender = new GmailSender(client);
        this.senderCache.set(organizationId, sender);
      }
      return sender;
    }
    return this.repo.getConnection(organizationId) ? null : this.fallbackSender;
  }

  deliversForOrg(organizationId: number): boolean {
    const sender = this.senderForOrg(organizationId);
    return sender?.delivers === true;
  }

  invalidate(organizationId: number): void {
    this.clientCache.delete(organizationId);
    this.senderCache.delete(organizationId);
  }
}

/** Resolve the explicit legacy owner from the migration marker. */
export function legacyOwnerFromMarker(repo: Repo): number | null {
  const marker = repo.getSetting("legacy_gmail_migration_v1", "");
  if (marker.startsWith("owner:")) {
    const id = Number(marker.slice("owner:".length));
    return Number.isInteger(id) && id > 0 ? id : null;
  }
  return null;
}
