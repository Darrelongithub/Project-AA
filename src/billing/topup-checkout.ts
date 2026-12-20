import type Database from "better-sqlite3";
import type { Repo } from "../db/repo";
import { BillingRepository } from "../db/billing";
import { loadAiDeploymentConfig } from "../ai/policy";
import { AiCreditLedger, CreditLedgerError } from "../ai/credits";
import { AiTopupService, type AiCreditProduct } from "./ai-topups";
import { approvedTerms, hasCreditAccess, pinCreditTerms, sha256, type CreditTerms } from "./credit-terms";
import { PaystackClient, PaystackError } from "./paystack";
import { workspaceAiDispatchBlocked } from "../ai/workspace-ai";

export type TopupContext = {
  terms: CreditTerms;
  environment: "test" | "live";
  sales: boolean;
  ledger: AiCreditLedger;
  service: AiTopupService;
};

/** Sales can be stopped independently of reconciliation for existing intents. */
export function topupContext(db: Database.Database): TopupContext | null {
  const sales = process.env.AI_TOPUPS_ENABLED === "1";
  if (!sales && process.env.AI_TOPUPS_RECONCILE_ONLY !== "1") return null;
  const config = loadAiDeploymentConfig();
  const terms = approvedTerms(config);
  const secret = process.env.PAYSTACK_SECRET_KEY;
  if (!terms || !secret) return null;
  const test = secret.startsWith("sk_test_");
  if (test ? process.env.MODE === "live" : (!secret.startsWith("sk_live_") || process.env.MODE !== "live" ||
      process.env.AI_TOPUPS_LIVE_APPROVAL !== terms.version)) return null;
  return { terms, sales, environment: test ? "test" : "live", ledger: new AiCreditLedger(db, config.creditPolicy),
    service: new AiTopupService(db, { paidProductsEnabled: true, ownerApproved: true }) };
}

export function isBillingOwner(db: Database.Database, terms: CreditTerms, org: number, staff: number): boolean {
  // A platform operator viewing another tenant, a demo login, or a second
  // administrator does not inherit the designated owner's spending authority.
  return terms.billingOwners.some(o => o.organizationId === org && o.staffId === staff) &&
    !!db.prepare(`SELECT 1 FROM staff_users WHERE id=? AND organization_id=? AND role='admin' AND demo=0 AND active=1`).get(staff, org);
}

export function eligibleForCheckout(repo: Repo, org: number, staff: number, context: TopupContext, now: Date): boolean {
  if (!context.sales || !isBillingOwner(repo.db, context.terms, org, staff) || !hasCreditAccess(repo.db, org, context.terms, now)) return false;
  const balance = context.ledger.balance(org, now);
  // Buying credits must not outrun the workspace gate: a customer-disabled
  // workspace (or one without current extra-cost acceptance) cannot check
  // out. This subsumes the operator-pause check inside the gate.
  if (balance.paymentHold || balance.reversalDebt || workspaceAiDispatchBlocked(repo, org)) return false;
  if (context.environment === "live") {
    const tasks = Object.values(loadAiDeploymentConfig().policy.tasks);
    if (!repo.hasUsablePlatformSecret("gemini_api_key") || !tasks.some(t => t?.provider === "gemini" && !t.fallback)) return false;
  }
  return true;
}

export function kes(minor: number): string {
  return `KES ${Math.trunc(minor / 100).toLocaleString("en-KE")}.${String(minor % 100).padStart(2, "0")}`;
}

export function oneTimeConsent(product: AiCreditProduct, terms: CreditTerms): string {
  const expiry = product.expiry_days === null ? "No expiry" : `Expires ${product.expiry_days} days after payment`;
  return `I authorize one ${kes(product.amount_minor)} payment for ${product.credits} credits (${product.product_key} v${product.pricing_version}). ${expiry}. This does not authorize renewal or automatic overage. Refunds reverse credits proportionally, rounded down cumulatively. Reversed credits already used block AI spending until resolved. Subscription access and usage caps still apply. Terms ${terms.version}.`;
}

export const emailDigest = (value: string) => sha256(value.normalize("NFC").trim().toLowerCase());

export function recordCheck(db: Database.Database, id: number, now: Date, code: string | null, delayMinutes: number | null): void {
  db.prepare(`INSERT INTO ai_topup_checks(order_id,next_check_at,last_checked_at,error_code,attempts) VALUES(?,?,?,?,1)
    ON CONFLICT(order_id) DO UPDATE SET next_check_at=excluded.next_check_at,last_checked_at=excluded.last_checked_at,
      error_code=excluded.error_code,attempts=attempts+1`).run(id,
    delayMinutes === null ? null : new Date(now.getTime() + delayMinutes * 60_000).toISOString(), now.toISOString(), code);
}

export async function beginTopup(repo: Repo, input: {
  organizationId: number; staffId: number; productId: number; intent: string; termsVersion: string; consent: boolean;
  publicUrl: string;
}, now = new Date()): Promise<string | null> {
  const { db } = repo;
  const org = input.organizationId;
  const context = topupContext(db);
  if (!context?.sales) throw new CreditLedgerError("Top-ups disabled", "topups_disabled");
  const { terms, service, environment } = context;
  if (!input.consent || !/^[a-f0-9]{32}$/.test(input.intent) || terms.version !== input.termsVersion) {
    throw new CreditLedgerError("New one-time consent required", "missing_consent");
  }
  const intent = db.transaction(() => {
    if (!eligibleForCheckout(repo, org, input.staffId, context, now)) throw new CreditLedgerError("Not eligible to buy credits", "owner_required");
    pinCreditTerms(db, terms);
    const email = new BillingRepository(db).get(org)?.billing_email?.trim();
    if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new CreditLedgerError("Billing contact required", "missing_contact");
    const product = service.activeProducts(org).find(p => p.id === input.productId);
    if (!product) throw new CreditLedgerError("Invalid price version", "product_not_active");
    const order = service.createOrder({ organizationId: org, provider: "paystack", productId: product.id,
      idempotencyKey: input.intent, quantity: 1 });
    const consent = db.prepare(`INSERT INTO ai_topup_consents
      (order_id,actor_staff_id,terms_version,consent_sha256,email_sha256,consented_at,expires_at,environment)
      VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(order_id) DO NOTHING`).run(order.id, input.staffId, terms.version,
      sha256(oneTimeConsent(product, terms)), emailDigest(email), now.toISOString(),
      new Date(now.getTime() + terms.checkoutMinutes * 60_000).toISOString(), environment);
    if (!consent.changes) return null; // another POST owns initialization; never send twice
    recordCheck(db, order.id, now, null, 1);
    return { order, email, product };
  }).immediate();
  if (!intent) return null;
  const { order, product, email } = intent;
  try {
    // AI credit top-ups stay on the existing KES policy — currency is explicit.
    const checkout = await new PaystackClient().initializeCardCheckout({ email, amountMinor: order.amount_minor, currency: "KES",
      reference: order.provider_reference, callbackUrl: `${input.publicUrl}/billing/ai-topups/return`,
      metadata: { billing_attempt: "ai_topup", billing_org_id: org, topup_order: order.id,
        topup_product: product.id, topup_price: product.pricing_version, billing_terms: terms.version } });
    return checkout.authorizationUrl;
  } catch (error) {
    const rejected = error instanceof PaystackError && !error.retryable && /^http_4/.test(error.code);
    db.transaction(() => {
      if (service.getOrder(org, order.id)?.status !== "pending") return;
      if (rejected) db.prepare("UPDATE ai_topup_orders SET status='failed',updated_at=? WHERE id=?").run(now.toISOString(), order.id);
      // Timeout or crash is not proof the provider didn't create a checkout.
      recordCheck(db, order.id, now, rejected ? "init_rejected" : "init_uncertain", rejected ? null : 1);
    }).immediate();
    throw error;
  }
}
