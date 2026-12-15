/**
 * The outgoing-mail sender used by BOTH live entry points (`npm run serve`
 * and `npm run ingest`). One implementation, so pack attachments and the
 * banner can never be silently dropped on one path while working on the other.
 *
 * It is also the place the ORGANIZATION is enforced on the way out: a reply for
 * one customer is sent by that customer's own connected mailbox, and when that
 * customer has no connection the send fails loudly instead of quietly going out
 * through somebody else's sender.
 */
import type { Repo } from "../db/repo";
import { connectionCredentials, connectionIsConnected, gmailForConnection, type ConnectionCredentials } from "./connections";
import type { GmailClient, SendResult } from "./gmailClient";
import type { EmailSender, SendExtras } from "../pipeline/adapters";
import { log, logField } from "../util/log";

/** Send through one organization's own mailbox. */
export class GmailSender implements EmailSender {
  constructor(
    private deps: {
      repo: Repo;
      /** Environment-supplied OAuth client secret, when one client serves all tenants. */
      envSecret?: string;
      /** Injectable for the sandbox client used by tests. */
      clientFor?: (credentials: ConnectionCredentials) => { sendReply: (...args: Parameters<GmailClient["sendReply"]>) => Promise<unknown> };
    }
  ) {}

  /** This sender delivers only for organizations that have their OWN complete connection. */
  deliversFor(organizationId: number): boolean {
    return connectionIsConnected(this.deps.repo.getMailConnection(organizationId), { clientSecret: this.deps.envSecret });
  }

  get delivers(): boolean {
    return this.deps.repo.listMailConnections().some((connection) =>
      connectionIsConnected(connection, { clientSecret: this.deps.envSecret })
    );
  }

  async send(to: string, subject: string, body: string, threadId: string, extras: SendExtras | undefined, organizationId: number): Promise<SendResult> {
    const connection = this.deps.repo.getMailConnection(organizationId);
    const credentials = connectionCredentials(connection, { clientSecret: this.deps.envSecret });
    if (!connection || !credentials) {
      throw new Error(
        `Mail is not connected for organization #${organizationId}${
          connection ? ` (paused or incomplete: ${connection.address || "no address"})` : ""
        } — connect this organization's own mailbox under Settings → Connections`
      );
    }
    const client = this.deps.clientFor ? this.deps.clientFor(credentials) : gmailForConnection(credentials);
    log(`sender: organization #${organizationId} via ${logField(credentials.address)} (thread ${logField(threadId, 64)})`);
    // Extras are forwarded verbatim: banner/attachments/signature/from-name
    // and the Message-ID ride on the MIME, and tests pin the exact object.
    const raw = await client.sendReply(to, subject, body, threadId, extras);
    const result = (raw ?? {}) as Partial<SendResult>;
    // Normalize whatever the client returned. A failure still THROWS (the
    // ledger classifies it); a success must always be a SendResult shape.
    return {
      providerMessageId: typeof result.providerMessageId === "string" ? result.providerMessageId : null,
      providerThreadId: typeof result.providerThreadId === "string" ? result.providerThreadId : threadId || null,
    };
  }
}
