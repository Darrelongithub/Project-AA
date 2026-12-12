import type Database from "better-sqlite3";
import { loadAiDeploymentConfig } from "../ai/policy";
import { approvedTerms, sha256, usageMonth } from "./credit-terms";
import { PlanLimitExceededError } from "./plans";

export function processingUsage(db: Database.Database, org: number, now: Date) {
  return db.prepare(`SELECT COUNT(*) AS messages,COALESCE(SUM(attachments),0) AS attachments FROM intake_processing_usage
    WHERE organization_id=? AND month_utc=?`).get(org, usageMonth(now)) as { messages: number; attachments: number };
}

/** Admission, not settlement: includes parked mail, failed attempts and template
 * work. Retrying the same input within a UTC month uses its existing slot. */
export function admitProcessing(db: Database.Database, org: number, messageId: string, attachments: number, now = new Date()): void {
  if (process.env.BILLING_ENFORCEMENT !== "enforce" || !process.env.AI_CREDIT_TERMS_JSON) return;
  const terms = approvedTerms(loadAiDeploymentConfig());
  if (!terms) return; // no new commercial limits in legacy subscription-only mode
  if (!messageId || !Number.isSafeInteger(attachments) || attachments < 0) throw new Error("Invalid processing admission");
  db.transaction(() => {
    const month = usageMonth(now);
    const key = sha256(`${org}:${messageId}`);
    const prior = db.prepare(`SELECT attachments FROM intake_processing_usage WHERE organization_id=? AND month_utc=? AND message_sha256=?`)
      .get(org, month, key) as { attachments: number } | undefined;
    if (prior) {
      if (prior.attachments !== attachments) throw new Error("Attachment count changed under existing message id");
      return;
    }
    const used = processingUsage(db, org, now);
    if (used.messages >= terms.monthlyMessages) throw new PlanLimitExceededError("monthlyMessages", used.messages, terms.monthlyMessages);
    if (attachments > terms.monthlyAttachments - used.attachments) throw new PlanLimitExceededError("monthlyAttachments", used.attachments, terms.monthlyAttachments);
    db.prepare(`INSERT INTO intake_processing_usage(organization_id,month_utc,message_sha256,attachments) VALUES(?,?,?,?)`).run(org, month, key, attachments);
  }).immediate();
}
