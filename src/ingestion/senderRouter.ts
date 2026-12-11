/**
 * Which mailbox sends THIS organization's mail?
 *
 * Before per-tenant connections, one `DelegatingSender` wrapped one Gmail
 * client: every institution's replies left through the same mailbox. A router
 * asks the repository per send, using the organization carried on SendExtras,
 * so tenant A can never send as tenant B and disconnecting B cannot touch A.
 *
 * `delivers` on the router means "routing is possible", not "this message will
 * leave the building" — callers must use `deliversFor(organizationId)` (see
 * `senderDelivers` in pipeline/adapters) for the per-tenant truth.
 */
import type { EmailSender, SendExtras } from "../pipeline/adapters";

export class OrganizationSenderRouter implements EmailSender {
  readonly delivers = true;
  constructor(
    private readonly resolve: (organizationId: number) => EmailSender,
    private readonly fallback: EmailSender,
  ) {}

  deliversFor(organizationId?: number | null): boolean {
    if (organizationId === undefined || organizationId === null) return this.fallback.delivers === true;
    return this.resolve(organizationId).delivers === true;
  }

  async send(to: string, subject: string, body: string, threadId: string, extras?: SendExtras): Promise<void> {
    const organizationId = extras?.organizationId;
    const sender = organizationId === undefined || organizationId === null
      ? this.fallback
      : this.resolve(organizationId);
    await sender.send(to, subject, body, threadId, extras);
  }
}
