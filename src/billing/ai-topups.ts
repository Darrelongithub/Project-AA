import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { AiCreditLedger, CreditLedgerError, type CreditActor } from "../ai/credits";

export interface AiTopupFlags {
  /** Must be set by private deployment config AND owner approval before checkout. */
  paidProductsEnabled: boolean;
  ownerApproved: boolean;
}

export interface AiCreditProduct {
  id: number;
  organization_id: number;
  product_key: string;
  pricing_version: number;
  label: string;
  credits: number;
  amount_minor: number;
  currency: string;
  expiry_days: number | null;
  owner_approved: number;
  paid_enabled: number;
  approved_by_staff_id: number | null;
  approved_at: string | null;
  source_url: string;
  created_at: string;
}

export interface AiTopupOrder {
  id: number;
  organization_id: number;
  product_id: number;
  quantity: number;
  credits: number;
  amount_minor: number;
  currency: string;
  provider: string;
  provider_reference: string;
  idempotency_key: string;
  status: "pending" | "paid" | "failed" | "refunded" | "reversed" | "needs_review";
  created_at: string;
  updated_at: string;
}

function assertOrganizationId(id: number): void {
  if (!Number.isSafeInteger(id) || id < 1) throw new CreditLedgerError("Invalid organization id", "invalid_organization");
}
function assertCurrency(currency: string): void {
  if (!/^[A-Z]{3}$/.test(currency)) throw new CreditLedgerError("Currency must be an explicit three-letter code", "invalid_currency");
}
function cleanKey(value: string, name: string): string {
  const result = value.trim();
  if (!result || result.length > 160 || /[\r\n\0]/.test(result)) throw new CreditLedgerError(`Invalid ${name}`, "invalid_idempotency_key");
  return result;
}

/** Server-owned SKU catalogue and idempotent Paystack fulfillment primitives. */
export class AiTopupService {
  constructor(private readonly db: Database.Database, private readonly flags: AiTopupFlags) {}

  /** A price version is immutable. Unapproved proposals are stored disabled. */
  createProductVersion(input: {
    organizationId: number;
    productKey: string;
    pricingVersion: number;
    label: string;
    credits: number;
    amountMinor: number;
    currency: string;
    expiryDays?: number | null;
    ownerApproved: boolean;
    approvedByStaffId?: number | null;
    approvedAt?: string | null;
    sourceUrl?: string;
  }): AiCreditProduct {
    assertOrganizationId(input.organizationId);
    assertCurrency(input.currency);
    if (!Number.isSafeInteger(input.pricingVersion) || input.pricingVersion < 1) throw new CreditLedgerError("Invalid price version", "invalid_product");
    if (!Number.isSafeInteger(input.credits) || input.credits < 1 || input.credits > Number.MAX_SAFE_INTEGER) throw new CreditLedgerError("Product credits must be a positive safe integer", "invalid_product");
    if (!Number.isSafeInteger(input.amountMinor) || input.amountMinor < 0 || input.amountMinor > Number.MAX_SAFE_INTEGER) throw new CreditLedgerError("Product amount must be a non-negative minor-unit integer", "invalid_product");
    if (input.expiryDays !== undefined && input.expiryDays !== null && (!Number.isSafeInteger(input.expiryDays) || input.expiryDays < 1 || input.expiryDays > 36500)) throw new CreditLedgerError("Invalid product expiry", "invalid_product");
    const approved = input.ownerApproved && this.flags.ownerApproved;
    const paidEnabled = approved && this.flags.paidProductsEnabled;
    const approvedBy = approved && Number.isSafeInteger(input.approvedByStaffId) && (input.approvedByStaffId ?? 0) > 0
      ? input.approvedByStaffId! : null;
    const approvedAt = approved && approvedBy && input.approvedAt ? new Date(input.approvedAt).toISOString() : null;
    if (paidEnabled && (!approvedBy || !approvedAt || Date.parse(approvedAt) > Date.now() || !input.sourceUrl?.trim() ||
        !/^https:\/\//.test(input.sourceUrl) || input.currency !== "KES" || input.amountMinor <= 0 || input.expiryDays === undefined ||
        !this.db.prepare("SELECT 1 FROM staff_users WHERE id=? AND active=1 AND demo=0 AND role='admin'").get(approvedBy))) {
      throw new CreditLedgerError("Paid products require an active approver, timestamp, source URL, KES price and explicit expiry", "approval_incomplete");
    }
    const productKey = cleanKey(input.productKey, "product key");
    const label = input.label.trim().slice(0, 100);
    if (!label) throw new CreditLedgerError("Product label is required", "invalid_product");
    return this.db.transaction(() => {
      this.db.prepare(`INSERT INTO ai_credit_products
        (organization_id,product_key,pricing_version,label,credits,amount_minor,currency,expiry_days,
         owner_approved,paid_enabled,approved_by_staff_id,approved_at,source_url)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
          input.organizationId, productKey, input.pricingVersion, label, input.credits, input.amountMinor,
          input.currency, input.expiryDays ?? null, approved ? 1 : 0, paidEnabled ? 1 : 0,
          approvedBy, approvedAt, (input.sourceUrl ?? "").slice(0, 500),
        );
      return this.db.prepare(`SELECT * FROM ai_credit_products WHERE organization_id=? AND product_key=? AND pricing_version=?`)
        .get(input.organizationId, productKey, input.pricingVersion) as AiCreditProduct;
    }).immediate();
  }

  listProducts(organizationId: number): AiCreditProduct[] {
    assertOrganizationId(organizationId);
    return this.db.prepare(`SELECT * FROM ai_credit_products WHERE organization_id=? ORDER BY product_key,pricing_version DESC`)
      .all(organizationId) as AiCreditProduct[];
  }

  activeProducts(organizationId: number): AiCreditProduct[] {
    if (!this.flags.paidProductsEnabled || !this.flags.ownerApproved) return [];
    assertOrganizationId(organizationId);
    return this.db.prepare(`SELECT * FROM ai_credit_products p WHERE organization_id=? AND paid_enabled=1 AND owner_approved=1
      AND currency='KES' AND amount_minor>0 AND approved_by_staff_id IS NOT NULL AND approved_at IS NOT NULL AND source_url<>''
      AND NOT EXISTS(SELECT 1 FROM ai_credit_products newer WHERE newer.organization_id=p.organization_id
        AND newer.product_key=p.product_key AND newer.pricing_version>p.pricing_version) ORDER BY product_key`)
      .all(organizationId) as AiCreditProduct[];
  }

  /**
   * SKU, credits, currency and amount come from the approved database product.
   * Only quantity and an idempotency key are caller parameters. The handler
   * that invokes a real payment adapter must be separately authorized.
   */
  createOrder(input: {
    organizationId: number;
    productId: number;
    quantity: number;
    idempotencyKey: string;
    provider: "paystack";
    providerReference?: string;
  }): AiTopupOrder {
    assertOrganizationId(input.organizationId);
    if (!Number.isSafeInteger(input.productId) || input.productId < 1) throw new CreditLedgerError("Invalid product", "invalid_product");
    if (!Number.isSafeInteger(input.quantity) || input.quantity < 1 || input.quantity > 1000) throw new CreditLedgerError("Invalid top-up quantity", "invalid_quantity");
    if (!this.flags.paidProductsEnabled || !this.flags.ownerApproved) throw new CreditLedgerError("Prepaid AI top-ups are disabled pending owner-approved commercial terms", "topups_disabled");
    const idempotencyKey = cleanKey(input.idempotencyKey, "idempotency key");
    const providerReference = cleanKey(input.providerReference ?? `ai-${randomUUID().replace(/-/g, "")}`, "provider reference");
    if (!/^[A-Za-z0-9_.-]{1,100}$/.test(providerReference)) throw new CreditLedgerError("Invalid reference", "invalid_reference");
    const product = this.activeProducts(input.organizationId).find(p => p.id === input.productId);
    if (!product) throw new CreditLedgerError("Product is not active for this workspace", "product_not_active");
    const credits = product.credits * input.quantity;
    const amountMinor = product.amount_minor * input.quantity;
    if (!Number.isSafeInteger(credits) || credits > Number.MAX_SAFE_INTEGER || !Number.isSafeInteger(amountMinor) || amountMinor > Number.MAX_SAFE_INTEGER) {
      throw new CreditLedgerError("Top-up exceeds supported safe integer range", "invalid_amount");
    }
    return this.db.transaction(() => {
      const existing = this.db.prepare(`SELECT * FROM ai_topup_orders WHERE organization_id=? AND idempotency_key=?`)
        .get(input.organizationId, idempotencyKey) as AiTopupOrder | undefined;
      if (existing) {
        if (existing.product_id !== product.id || existing.quantity !== input.quantity) throw new CreditLedgerError("Idempotency key reused for a different SKU or quantity", "order_conflict");
        return existing;
      }
      this.db.prepare(`INSERT INTO ai_topup_orders
        (organization_id,product_id,quantity,credits,amount_minor,currency,provider,provider_reference,idempotency_key,status)
        VALUES (?,?,?,?,?,?,?,?,?,'pending')`).run(
          input.organizationId, product.id, input.quantity, credits, amountMinor, product.currency,
          input.provider, providerReference, idempotencyKey,
        );
      return this.db.prepare(`SELECT * FROM ai_topup_orders WHERE provider=? AND provider_reference=?`)
        .get(input.provider, providerReference) as AiTopupOrder;
    }).immediate();
  }

  getOrder(organizationId: number, orderId: number): AiTopupOrder | null {
    assertOrganizationId(organizationId);
    if (!Number.isSafeInteger(orderId) || orderId < 1) return null;
    return (this.db.prepare(`SELECT * FROM ai_topup_orders WHERE id=? AND organization_id=?`).get(orderId, organizationId) as AiTopupOrder | undefined) ?? null;
  }

  /**
   * Fulfill only facts returned by the server-side transaction verification
   * endpoint or a signature-verified webhook. Browser redirects never call this.
   */
  fulfillVerified(input: {
    organizationId: number;
    orderId: number;
    provider: "paystack";
    providerReference: string;
    status: string;
    amountMinor: number;
    currency: string;
    eventId: string;
    bodySha256: string;
    ledger: AiCreditLedger;
    paidAt?: string | Date;
    actor?: CreditActor;
  }): { applied: boolean; orderId: number } {
    assertOrganizationId(input.organizationId);
    assertCurrency(input.currency);
    if (!this.flags.ownerApproved || !this.flags.paidProductsEnabled) throw new CreditLedgerError("Top-up fulfillment is disabled pending owner-approved commercial terms", "topups_disabled");
    const order = this.getOrder(input.organizationId, input.orderId);
    if (!order) throw new CreditLedgerError("Top-up order not found", "order_not_found");
    return input.ledger.applyVerifiedPurchase({
      organizationId: input.organizationId,
      orderId: order.id,
      businessKey: `topup:${input.provider}:${order.provider_reference}`,
      lotKey: `topup-lot:${input.provider}:${order.provider_reference}`,
      credits: order.credits,
      expectedAmountMinor: order.amount_minor,
      expectedCurrency: order.currency,
      verifiedStatus: input.status,
      verifiedReference: input.providerReference,
      orderReference: order.provider_reference,
      verifiedAmountMinor: input.amountMinor,
      verifiedCurrency: input.currency,
      provider: input.provider,
      paidAt: input.paidAt,
      eventId: input.eventId,
      bodySha256: input.bodySha256,
      actor: input.actor ?? { kind: "provider" },
    });
  }
}
