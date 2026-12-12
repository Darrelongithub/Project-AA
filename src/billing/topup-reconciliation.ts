import type Database from "better-sqlite3";
import { CreditLedgerError } from "../ai/credits";
import type { AiTopupOrder } from "./ai-topups";
import { sha256 } from "./credit-terms";
import { PaystackClient, PaystackError, type PaystackTransaction } from "./paystack";
import { emailDigest, recordCheck, topupContext, type TopupContext } from "./topup-checkout";

type Intent = AiTopupOrder & {
  terms_version: string; pricing_version: number; environment: string; consented_at: string; expires_at: string; email_sha256: string;
};
type Change = { key: string; status: "open" | "closed" | "reversed"; amount: number };
type Notice = { event: string; data: Record<string, unknown>; digest: string; key: string };
const fail = (code: string): never => { throw new PaystackError("Top-up requires payment review", code, true); };
function object(value: unknown): Record<string, unknown> {
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { return {}; }
  }
  return typeof value === "object" && value && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function positive(value: unknown): number {
  if (typeof value === "string" && /^\d+$/.test(value)) value = Number(value);
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) return fail("invalid_provider_integer");
  return value;
}
function intentFor(db: Database.Database, reference: string): Intent {
  return db.prepare(`SELECT o.*,c.terms_version,c.environment,c.consented_at,c.expires_at,c.email_sha256,p.pricing_version
    FROM ai_topup_orders o JOIN ai_topup_consents c ON c.order_id=o.id
    JOIN ai_credit_products p ON p.id=o.product_id AND p.organization_id=o.organization_id
    WHERE o.provider='paystack' AND o.provider_reference=? AND o.quantity=1 AND p.amount_minor=o.amount_minor
    AND p.currency=o.currency AND p.credits=o.credits`).get(reference) as Intent | undefined ?? fail("missing_topup_intent");
}
function checkBinding(order: Intent, tx: PaystackTransaction, notice?: Notice): void {
  const matches = (m: Record<string, unknown>) => m.billing_attempt === "ai_topup" && m.billing_terms === order.terms_version &&
    positive(m.billing_org_id) === order.organization_id && positive(m.topup_order) === order.id &&
    positive(m.topup_product) === order.product_id && positive(m.topup_price) === order.pricing_version;
  if (tx.reference !== order.provider_reference || tx.domain !== order.environment || tx.amount !== order.amount_minor ||
      tx.currency !== order.currency || !matches(object(tx.metadata)) || emailDigest(tx.customer.email) !== order.email_sha256) {
    fail("topup_verification_mismatch");
  }
  if (!notice) return;
  const data = notice.data;
  const charge = notice.event === "charge.success" || notice.event === "charge.failed";
  if ((data.domain != null && data.domain !== tx.domain) || (data.currency != null && data.currency !== tx.currency) ||
      (charge && ((data.id != null && positive(data.id) !== tx.id) || (data.amount != null && positive(data.amount) !== tx.amount) ||
        (data.metadata != null && !matches(object(data.metadata)))))) fail("topup_notice_mismatch");
}

/** Webhook ids and amounts alone cannot safely distinguish two equal partial
 * refunds. Always re-read Paystack's scoped resources. Both the dispute and
 * its resulting refund share one idempotency key when linked. */
async function readChanges(provider: PaystackClient, tx: PaystackTransaction, notice?: Notice): Promise<Change[]> {
  const [refunds, disputes] = await Promise.all([provider.listAdjustments("refund", tx.id), provider.listAdjustments("dispute", tx.id)]);
  const changes = new Map<string, Change>();
  function add(change: Change): void {
    const prior = changes.get(change.key);
    if (prior?.status === "reversed" && change.status === "reversed" && prior.amount !== change.amount) fail("adjustment_conflict");
    if (!prior || change.status === "reversed" || prior.status !== "reversed" && change.status === "open") changes.set(change.key, change);
  }
  for (const row of disputes) {
    const transaction = object(row.transaction);
    if (positive(transaction.id) !== tx.id || transaction.reference !== tx.reference || transaction.currency !== tx.currency ||
        transaction.amount !== tx.amount || row.domain !== tx.domain || (row.currency != null && row.currency !== tx.currency)) fail("dispute_mismatch");
    const resolved = row.status === "resolved";
    const lost = resolved && row.resolution === "merchant-accepted";
    add({ key: `dispute:${positive(row.id)}`, status: lost ? "reversed" : resolved && row.resolution === "declined" ? "closed" : "open",
      amount: lost ? positive(row.refund_amount) : 0 });
  }
  for (const row of refunds) {
    if (positive(row.transaction) !== tx.id || row.domain !== tx.domain || row.currency !== tx.currency) fail("refund_mismatch");
    const key = row.dispute == null ? `refund:${positive(row.id)}` : `dispute:${positive(row.dispute)}`;
    add({ key, status: row.status === "processed" ? "reversed" : row.status === "failed" ? "closed" : "open", amount: positive(row.amount) });
  }
  // Don't acknowledge a notification ahead of the provider read model. A
  // failed verification is retried and blocks spending, not treated as zero.
  if (notice?.event.startsWith("refund.")) {
    const matches = refunds.some(r => (notice.data.id == null || positive(r.id) === positive(notice.data.id)) &&
      (notice.data.amount == null || positive(r.amount) === positive(notice.data.amount)) &&
      (notice.event !== "refund.processed" || r.status === "processed"));
    if (!matches) fail("refund_not_visible");
  }
  if (notice?.event.startsWith("charge.dispute.") && !disputes.some(d =>
    (notice.data.id == null || positive(d.id) === positive(notice.data.id)) &&
    (notice.event !== "charge.dispute.resolve" || d.status === "resolved"))) fail("dispute_not_visible");
  return [...changes.values()];
}

function applyChanges(db: Database.Database, context: TopupContext, order: Intent, changes: Change[], now: Date): number {
  for (const change of changes) {
    const prior = db.prepare("SELECT order_id,status FROM ai_topup_cases WHERE case_key=?").get(change.key) as { order_id: number; status: string } | undefined;
    if (prior && prior.order_id !== order.id) fail("adjustment_reference_reused");
    if (prior?.status === "reversed" && change.status !== "reversed" || prior?.status === "closed" && change.status === "open") continue;
    if (change.status === "reversed") {
      context.ledger.reversePurchase({ organizationId: order.organization_id, purchaseBusinessKey: `topup:paystack:${order.provider_reference}`,
        businessKey: `reverse:paystack:${change.key}`, amountMinor: change.amount, currency: order.currency,
        providerReference: order.provider_reference, reasonCode: change.key.startsWith("dispute:") ? "chargeback" : "cash_refund" });
    }
    db.prepare(`INSERT INTO ai_topup_cases(case_key,order_id,status,updated_at) VALUES(?,?,?,?)
      ON CONFLICT(case_key) DO UPDATE SET status=excluded.status,updated_at=excluded.updated_at WHERE status<>excluded.status`)
      .run(change.key, order.id, change.status, now.toISOString());
  }
  return (db.prepare(`SELECT COALESCE(SUM(amount_minor),0) AS amount FROM ai_credit_ledger WHERE organization_id=?
    AND provider_reference=? AND entry_type='reversal'`).get(order.organization_id, order.provider_reference) as { amount: number }).amount;
}

function applyVerification(db: Database.Database, context: TopupContext, tx: PaystackTransaction, changes: Change[], now: Date): string {
  // Re-read after network I/O, under the same IMMEDIATE lock as the purchase,
  // all reversals, projection and event acknowledgement.
  const order = intentFor(db, tx.reference);
  const update = (status: AiTopupOrder["status"]) => db.prepare("UPDATE ai_topup_orders SET status=?,updated_at=? WHERE id=? AND status<>?")
    .run(status, now.toISOString(), order.id, status);
  if (["refunded", "reversed"].includes(order.status)) return "already_reversed";
  const verification = db.prepare("SELECT transaction_id,paid_at FROM ai_topup_verifications WHERE order_id=?").get(order.id) as
    { transaction_id: number; paid_at: string } | undefined;
  if (!["success", "reversed"].includes(tx.status)) {
    if (verification) return "already_processed"; // a delayed failure cannot undo success
    const expired = Date.parse(order.expires_at) <= now.getTime();
    const failed = ["failed", "abandoned"].includes(tx.status);
    if (expired || failed) update("failed");
    recordCheck(db, order.id, now, expired ? "checkout_expired" : failed ? "checkout_failed" : null, expired || failed ? null : 2);
    return expired || failed ? "failed" : "pending";
  }
  const paid = Date.parse(tx.paid_at ?? "");
  if (!Number.isFinite(paid) || tx.channel !== "card" || paid < Date.parse(order.consented_at) - 1000 || paid > now.getTime() + 60_000 ||
      paid >= Date.parse(order.expires_at)) fail("invalid_payment_time_or_channel");
  const paidAt = new Date(paid).toISOString();
  if (verification && (verification.transaction_id !== tx.id || verification.paid_at !== paidAt)) fail("transaction_conflict");
  let outcome = "already_processed";
  if (!verification) {
    // A reversal before a successful verification must never mint credits.
    if (tx.status !== "success") {
      const reversed = changes.filter(c => c.status === "reversed");
      if (reversed.reduce((sum, c) => sum + c.amount, 0) !== order.amount_minor) fail("reversal_before_charge");
      update(reversed.some(c => c.key.startsWith("dispute:")) ? "reversed" : "refunded");
      recordCheck(db, order.id, now, null, null);
      return "reversed_without_purchase";
    }
    if (order.status === "failed" || order.status === "needs_review") update("pending"); // paid in time, reported late
    db.prepare("INSERT INTO ai_topup_verifications(order_id,transaction_id,paid_at) VALUES(?,?,?)").run(order.id, tx.id, paidAt);
    const result = context.service.fulfillVerified({ organizationId: order.organization_id, orderId: order.id, provider: "paystack",
      providerReference: tx.reference, status: tx.status, currency: tx.currency, amountMinor: tx.amount, paidAt,
      eventId: `verified:${tx.id}`, bodySha256: sha256(JSON.stringify([tx.id, tx.reference, tx.amount, tx.currency, paidAt, order.id])),
      ledger: context.ledger });
    if (!result.applied) fail("purchase_conflict");
    outcome = "credits_applied";
  }
  const reversed = applyChanges(db, context, order, changes, now);
  if (tx.status === "reversed" && !reversed) fail("reversal_unexplained");
  const full = reversed === order.amount_minor;
  const dispute = db.prepare(`SELECT 1 FROM ai_topup_cases WHERE order_id=? AND status='reversed' AND case_key LIKE 'dispute:%'`).get(order.id);
  update(full ? dispute ? "reversed" : "refunded" : "paid");
  const open = db.prepare("SELECT 1 FROM ai_topup_cases WHERE order_id=? AND status='open'").get(order.id);
  recordCheck(db, order.id, now, open ? "adjustment_pending" : null, open ? 10 : full ? null : 24 * 60);
  return reversed ? full ? "reversed" : "partially_refunded" : outcome;
}

async function verify(db: Database.Database, provider: PaystackClient, order: Intent, now: Date, notice?: Notice): Promise<string> {
  try {
    const context = topupContext(db);
    if (!context || context.environment !== order.environment) return fail("topup_reconciliation_disabled");
    const tx = await provider.verifyTransaction(order.provider_reference);
    checkBinding(order, tx, notice);
    const paid = ["success", "reversed"].includes(tx.status);
    if (!paid && notice && notice.event !== "charge.failed") fail("payment_status_mismatch");
    const changes = paid ? await readChanges(provider, tx, notice) : [];
    return db.transaction(() => {
      const outcome = applyVerification(db, context, tx, changes, now);
      if (notice) db.prepare(`UPDATE ai_credit_payment_events SET status='processed',error_code=NULL,processed_at=?
        WHERE order_id=? AND provider='paystack' AND provider_event_id=?`).run(now.toISOString(), order.id, notice.key);
      return outcome;
    }).immediate();
  } catch (error) {
    const code = error instanceof PaystackError || error instanceof CreditLedgerError ? error.code : "topup_reconcile_failed";
    db.transaction(() => {
      if (notice) db.prepare(`UPDATE ai_credit_payment_events SET status='failed',error_code=?
        WHERE order_id=? AND provider='paystack' AND provider_event_id=? AND status<>'processed'`).run(code, order.id, notice.key);
      if (code === "invalid_payment_time_or_channel" || code === "reversal_before_charge" || code === "reversal_unexplained") {
        db.prepare("UPDATE ai_topup_orders SET status='needs_review',updated_at=? WHERE id=? AND status NOT IN ('refunded','reversed')").run(now.toISOString(), order.id);
      }
      recordCheck(db, order.id, now, code, 5);
    }).immediate();
    throw error;
  }
}

/** Called ONLY after Paystack's raw-body HMAC has been verified by service.ts. */
export async function routeSignedTopup(db: Database.Database, provider: PaystackClient, webhook: {
  event: string; data: Record<string, unknown>;
}, digest: string): Promise<{ duplicate: boolean; outcome: string } | null> {
  const { event, data } = webhook;
  if (!["charge.success", "charge.failed"].includes(event) && !event.startsWith("refund.") && !event.startsWith("charge.dispute.")) return null;
  const ref = data.transaction_reference ?? object(data.transaction).reference ?? data.reference;
  if (typeof ref !== "string" || !ref.startsWith("ai-")) return null; // subscriptions use their own namespace
  const order = intentFor(db, ref);
  const id = data.id ?? data.refund_reference ?? digest;
  const key = `notice:${event}:${sha256(`${ref}:${String(id)}`)}`;
  const duplicate = db.transaction(() => {
    const prior = db.prepare(`SELECT body_sha256,order_id,status FROM ai_credit_payment_events WHERE provider='paystack' AND provider_event_id=?`)
      .get(key) as { body_sha256: string; order_id: number; status: string } | undefined;
    if (prior && (prior.body_sha256 !== digest || prior.order_id !== order.id)) fail("payment_event_conflict");
    if (prior?.status === "processed") return true;
    if (!prior) db.prepare(`INSERT INTO ai_credit_payment_events(provider,provider_event_id,body_sha256,order_id,status)
      VALUES('paystack',?,?,?,'received')`).run(key, digest, order.id);
    return false;
  }).immediate();
  if (duplicate) return { duplicate, outcome: "already_processed" };
  const outcome = await verify(db, provider, order, new Date(), { event, data, digest, key });
  return { duplicate, outcome };
}

/** Bounded restart catch-up. Only GETs. Does not run the subscription sweep. */
export async function reconcileTopups(db: Database.Database, now = new Date()): Promise<{ checked: number; failed: number }> {
  const result = { checked: 0, failed: 0 };
  const context = topupContext(db);
  if (!context) return result;
  const provider = new PaystackClient();
  const due = db.prepare(`SELECT o.provider_reference FROM ai_topup_checks c JOIN ai_topup_orders o ON c.order_id=o.id
    JOIN ai_topup_consents a ON a.order_id=o.id WHERE c.next_check_at<=? AND a.environment=? ORDER BY c.next_check_at,o.id LIMIT 10`)
    .all(now.toISOString(), context.environment) as { provider_reference: string }[];
  for (const row of due) {
    result.checked++;
    try { await verify(db, provider, intentFor(db, row.provider_reference), now); }
    catch { result.failed++; }
  }
  return result;
}
