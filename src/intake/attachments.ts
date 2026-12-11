import * as crypto from "node:crypto";
import type Database from "better-sqlite3";
import type { Attachment } from "../types";
import { PlanLimitExceededError, SUBSCRIPTION_PLAN } from "../billing/plans";
import { enforcePlanLimits } from "../billing/usage";

export interface InboundAttachmentMetadata {
  id: number;
  organization_id: number;
  applicant_id: number | null;
  message_id: string;
  attachment_index: number;
  filename: string;
  mime: string;
  byte_size: number;
  sha256: string;
  received_at: string;
}

/**
 * Persist the original inbound bytes before acknowledging or classifying them.
 * The transaction serializes quota reservations, makes retries idempotent, and
 * refuses a changed payload under the same provider message id. A storage-limit
 * refusal happens before the attachment row is written.
 */
export function storeInboundAttachments(input: {
  db: Database.Database;
  organizationId: number;
  messageId: string;
  attachments: Attachment[];
  receivedAt: string;
}): void {
  if (!input.attachments.length) return;
  const digest = (content: Buffer) => crypto.createHash("sha256").update(content).digest("hex");
  const transaction = input.db.transaction(() => {
    const existing = input.db.prepare(`SELECT attachment_index, sha256 FROM inbound_attachments
      WHERE organization_id=? AND message_id=?`).all(input.organizationId, input.messageId) as Array<{ attachment_index: number; sha256: string }>;
    const byIndex = new Map(existing.map((row) => [row.attachment_index, row.sha256]));
    const pending = input.attachments.map((attachment, attachmentIndex) => ({ attachment, attachmentIndex, sha256: digest(attachment.content) }))
      .filter((item) => {
        const prior = byIndex.get(item.attachmentIndex);
        if (prior && prior !== item.sha256) throw new Error("Inbound attachment changed for an existing message id; refusing replacement");
        return !prior;
      });
    const additional = pending.reduce((total, item) => total + item.attachment.content.byteLength, 0);
    if (!additional) return;
    const stored = input.db.prepare("SELECT COALESCE(SUM(byte_size),0) AS n FROM inbound_attachments WHERE organization_id=?")
      .get(input.organizationId) as { n: number };
    if (enforcePlanLimits() && stored.n + additional > SUBSCRIPTION_PLAN.limits.storageBytes) {
      throw new PlanLimitExceededError("storageBytes", stored.n + additional, SUBSCRIPTION_PLAN.limits.storageBytes);
    }
    const insert = input.db.prepare(`INSERT INTO inbound_attachments
      (organization_id, applicant_id, message_id, attachment_index, filename, mime, byte_size, sha256, content, received_at)
      VALUES (?,NULL,?,?,?,?,?,?,?,?)`);
    for (const { attachment, attachmentIndex, sha256 } of pending) {
      insert.run(input.organizationId, input.messageId, attachmentIndex,
        String(attachment.filename || `attachment-${attachmentIndex + 1}`).slice(0, 240),
        String(attachment.mimeType || "application/octet-stream").slice(0, 160),
        attachment.content.byteLength, sha256, attachment.content, new Date(input.receivedAt).toISOString());
    }
  });
  transaction.immediate();
}

export function associateInboundAttachments(db: Database.Database, organizationId: number, messageId: string, applicantId: number): void {
  db.prepare(`UPDATE inbound_attachments SET applicant_id=?
    WHERE organization_id=? AND message_id=? AND (applicant_id IS NULL OR applicant_id=?)`)
    .run(applicantId, organizationId, messageId, applicantId);
}

export function listInboundAttachments(db: Database.Database, organizationId: number, applicantId: number): InboundAttachmentMetadata[] {
  return db.prepare(`SELECT id, organization_id, applicant_id, message_id, attachment_index, filename, mime, byte_size, sha256, received_at
    FROM inbound_attachments WHERE organization_id=? AND applicant_id=? ORDER BY id`)
    .all(organizationId, applicantId) as InboundAttachmentMetadata[];
}

export function getInboundAttachment(db: Database.Database, organizationId: number, attachmentId: number): (InboundAttachmentMetadata & { content: Buffer }) | null {
  return (db.prepare(`SELECT id, organization_id, applicant_id, message_id, attachment_index, filename, mime, byte_size, sha256, received_at, content
    FROM inbound_attachments WHERE organization_id=? AND id=?`)
    .get(organizationId, attachmentId) as (InboundAttachmentMetadata & { content: Buffer }) | undefined) ?? null;
}
