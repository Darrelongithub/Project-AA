import { createHash } from "node:crypto";
import type Database from "better-sqlite3";

export const MAX_CREDIT_UNITS = Number.MAX_SAFE_INTEGER;
export const CURRENCY_CODE = /^[A-Z]{3}$/;

export type CreditEntryType = "grant" | "purchase" | "reserve" | "settle" | "release" | "refund" | "reversal" | "expiry";
export type CreditSourceType = "included" | "purchased" | "manual" | "refund" | "system";
export type CreditActorKind = "staff" | "workflow" | "system" | "provider";
export type CreditReservationStatus = "active" | "settled" | "released" | "expired" | "uncertain";
export type CreditAllocationOrder = "expiry_then_included_then_purchased" | "expiry_then_purchased_then_included";

export interface CreditPolicy {
  /** False until task prices, rollover, refunds and allocation order are owner-approved. */
  approved: boolean;
  /** Explicit order; there is deliberately no production default. */
  allocationOrder?: CreditAllocationOrder;
  currency: string;
}

export interface CreditActor {
  kind: CreditActorKind;
  staffId?: number | null;
}

export interface CreditBalance {
  organizationId: number;
  currency: string;
  includedGranted: number;
  includedRemaining: number;
  purchasedGranted: number;
  purchasedRemaining: number;
  reserved: number;
  used: number;
  refunded: number;
  reversalDebt: number;
  paymentHold: boolean;
  available: number;
  spendingAllowed: boolean;
  nextExpiryAt: string | null;
}

export interface CreditReservation {
  id: number;
  organization_id: number;
  operation_id: string;
  business_key: string;
  credits_reserved: number;
  credits_settled: number;
  status: CreditReservationStatus;
  expires_at: string;
}

export class CreditPolicyDisabledError extends Error {
  readonly code = "credit_policy_disabled";
  constructor(message = "AI credits are not enabled until the owner approves the pricing and rollover policy.") {
    super(message);
    this.name = "CreditPolicyDisabledError";
  }
}

export class InsufficientCreditsError extends Error {
  readonly code = "insufficient_credits";
  constructor(readonly available: number, readonly required: number) {
    super(`Insufficient AI credits: ${available} available, ${required} required.`);
    this.name = "InsufficientCreditsError";
  }
}

export class CreditLedgerError extends Error {
  constructor(message: string, readonly code = "credit_ledger_error") {
    super(message);
    this.name = "CreditLedgerError";
  }
}

function assertOrganizationId(value: number): void {
  if (!Number.isSafeInteger(value) || value < 1) throw new CreditLedgerError("Invalid organization id", "invalid_organization");
}

function assertPositiveCredits(value: number): void {
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_CREDIT_UNITS) throw new CreditLedgerError("Credits must be a positive safe integer", "invalid_credits");
}

function assertNonNegativeMoney(amountMinor: number, currency: string): void {
  if (!Number.isSafeInteger(amountMinor) || amountMinor < 0 || amountMinor > MAX_CREDIT_UNITS) throw new CreditLedgerError("Money must be a non-negative safe integer in minor units", "invalid_money");
  if (!CURRENCY_CODE.test(currency)) throw new CreditLedgerError("Currency must be an explicit ISO-style three-letter code", "invalid_currency");
}

function isoTime(value: string | Date, name: string): string {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) throw new CreditLedgerError(`Invalid ${name}`, "invalid_timestamp");
  return date.toISOString();
}

function safeBusinessKey(value: string): string {
  const clean = value.trim();
  if (!clean || clean.length > 180 || /[\r\n\0]/.test(clean)) throw new CreditLedgerError("Invalid credit business key", "invalid_business_key");
  return clean;
}

function signedCredits(value: number): void {
  if (!Number.isSafeInteger(value) || Math.abs(value) > MAX_CREDIT_UNITS) throw new CreditLedgerError("Credit delta exceeds the safe integer range", "invalid_credits");
}

interface CreditLot {
  lot_key: string;
  remaining: number;
  source_type: CreditSourceType;
  expires_at: string | null;
  created_at: string;
}

export class AiCreditLedger {
  constructor(
    private readonly db: Database.Database,
    private readonly policy: CreditPolicy,
    private readonly beforeReserve?: (ledger: AiCreditLedger, org: number, credits: number, now: Date) => string | null,
  ) {}

  private requirePolicy(): void {
    if (!this.policy.approved || !this.policy.allocationOrder) throw new CreditPolicyDisabledError();
    if (!CURRENCY_CODE.test(this.policy.currency)) throw new CreditLedgerError("AI credit currency is not configured", "invalid_currency");
  }

  private assertPolicyCurrency(currency: string): void {
    if (currency !== this.policy.currency) throw new CreditLedgerError("Credit transaction currency differs from the configured ledger currency", "currency_mismatch");
  }

  /** Append a grant for included, promotional or operator-corrected credits. */
  grant(input: {
    organizationId: number;
    businessKey: string;
    credits: number;
    currency: string;
    sourceType: "included" | "manual";
    actor: CreditActor;
    expiresAt?: string | Date | null;
    amountMinor?: number;
    memoCode?: string;
  }): void {
    assertOrganizationId(input.organizationId);
    assertPositiveCredits(input.credits);
    assertNonNegativeMoney(input.amountMinor ?? 0, input.currency);
    this.assertPolicyCurrency(input.currency);
    const businessKey = safeBusinessKey(input.businessKey);
    this.requirePolicy();
    const lotKey = safeBusinessKey(`lot:${businessKey}`);
    const expiresAt = input.expiresAt ? isoTime(input.expiresAt, "credit expiry") : null;
    const actor = this.checkedActor(input.actor);
    this.db.transaction(() => {
      this.insertLedger({
        organizationId: input.organizationId,
        businessKey,
        entryType: "grant",
        sourceType: input.sourceType,
        lotKey,
        creditsAmount: input.credits,
        creditsDelta: input.credits,
        amountMinor: input.amountMinor ?? 0,
        currency: input.currency,
        actor,
        expiresAt,
        memoCode: input.memoCode ?? "",
      });
    }).immediate();
  }

  /**
   * Create a purchase grant only from a provider-verified server result. There
   * is intentionally no browser-facing helper that accepts amount or SKU.
   */
  applyVerifiedPurchase(input: {
    organizationId: number;
    orderId: number;
    businessKey: string;
    lotKey: string;
    credits: number;
    expectedAmountMinor: number;
    expectedCurrency: string;
    verifiedStatus: string;
    verifiedReference: string;
    orderReference: string;
    verifiedAmountMinor: number;
    verifiedCurrency: string;
    provider: string;
    actor?: CreditActor;
    paidAt?: string | Date;
    eventId?: string;
    bodySha256?: string;
  }): { applied: boolean; orderId: number } {
    assertOrganizationId(input.organizationId);
    assertPositiveCredits(input.credits);
    assertNonNegativeMoney(input.expectedAmountMinor, input.expectedCurrency);
    assertNonNegativeMoney(input.verifiedAmountMinor, input.verifiedCurrency);
    this.assertPolicyCurrency(input.expectedCurrency);
    if (input.verifiedStatus !== "success" || input.verifiedAmountMinor !== input.expectedAmountMinor ||
        input.verifiedCurrency !== input.expectedCurrency || input.verifiedReference !== input.orderReference) {
      throw new CreditLedgerError("Provider verification did not match the server-owned top-up order", "payment_mismatch");
    }
    this.requirePolicy();
    if (input.expectedAmountMinor === 0 || input.businessKey !== `topup:${input.provider}:${input.orderReference}` ||
        input.lotKey !== `topup-lot:${input.provider}:${input.orderReference}`) {
      throw new CreditLedgerError("Invalid purchase key or amount", "order_mismatch");
    }
    return this.db.transaction(() => {
      const order = this.db.prepare(`SELECT o.*,p.expiry_days,p.owner_approved,p.paid_enabled FROM ai_topup_orders o
        JOIN ai_credit_products p ON p.id=o.product_id AND p.organization_id=o.organization_id
        WHERE o.id=? AND o.organization_id=? AND o.provider=? AND o.provider_reference=? AND o.amount_minor=?
          AND o.currency=? AND o.credits=? AND o.status IN ('pending','paid')`)
        .get(input.orderId, input.organizationId, input.provider, input.orderReference, input.expectedAmountMinor, input.expectedCurrency, input.credits) as {
          id: number; organization_id: number; status: string; product_id: number; expiry_days: number | null; owner_approved: number; paid_enabled: number;
        } | undefined;
      if (!order || order.owner_approved !== 1 || order.paid_enabled !== 1) throw new CreditLedgerError("Top-up order or product is not owner-approved and enabled", "order_mismatch");
      const businessKey = safeBusinessKey(input.businessKey);
      const eventId = input.eventId ? safeBusinessKey(input.eventId) : `verify:${input.orderReference}`;
      const bodyHash = input.bodySha256 ?? "0".repeat(64);
      if (!/^[a-f0-9]{64}$/i.test(bodyHash)) throw new CreditLedgerError("Invalid payment event digest", "invalid_event_digest");
      const paidAt = isoTime(input.paidAt ?? new Date(), "verified payment time");
      const expiresAt = order.expiry_days === null ? null : new Date(Date.parse(paidAt) + order.expiry_days * 86_400_000).toISOString();
      const actor = this.checkedActor(input.actor ?? { kind: "provider" });
      const priorEvent = this.db.prepare(`SELECT body_sha256,order_id FROM ai_credit_payment_events WHERE provider=? AND provider_event_id=?`)
        .get(input.provider, eventId) as { body_sha256: string; order_id: number | null } | undefined;
      if (priorEvent && (priorEvent.body_sha256 !== bodyHash || priorEvent.order_id !== order.id)) {
        throw new CreditLedgerError("Provider event id was replayed with different payment facts", "payment_event_conflict");
      }
      const eventInsert = this.db.prepare(`INSERT INTO ai_credit_payment_events
        (provider,provider_event_id,body_sha256,order_id,status) VALUES (?,?,?,?,'received')
        ON CONFLICT(provider,provider_event_id) DO NOTHING`).run(input.provider, eventId, bodyHash, order.id);
      const existingPurchase = this.db.prepare(`SELECT id FROM ai_credit_ledger WHERE organization_id=? AND business_key=?`)
        .get(input.organizationId, businessKey) as { id: number } | undefined;
      if (Number(eventInsert.changes) === 0 || existingPurchase) {
        this.db.prepare(`UPDATE ai_credit_payment_events SET status='processed',processed_at=datetime('now')
          WHERE provider=? AND provider_event_id=? AND status='received'`).run(input.provider, eventId);
        this.db.prepare(`UPDATE ai_topup_orders SET status='paid',updated_at=datetime('now') WHERE id=? AND status='pending'`).run(order.id);
        return { applied: false, orderId: order.id };
      }
      this.insertLedger({
        organizationId: input.organizationId,
        businessKey,
        entryType: "purchase",
        sourceType: "purchased",
        lotKey: safeBusinessKey(input.lotKey),
        creditsAmount: input.credits,
        creditsDelta: input.credits,
        amountMinor: input.expectedAmountMinor,
        currency: input.expectedCurrency,
        productId: order.product_id,
        providerReference: input.orderReference,
        actor,
        expiresAt,
        memoCode: "verified_topup",
      });
      this.db.prepare(`UPDATE ai_topup_orders SET status='paid',updated_at=datetime('now') WHERE id=? AND status='pending'`).run(order.id);
      this.db.prepare(`UPDATE ai_credit_payment_events SET status='processed',processed_at=datetime('now')
        WHERE provider=? AND provider_event_id=?`).run(input.provider, eventId);
      return { applied: true, orderId: order.id };
    }).immediate();
  }

  /** Reserve credits across lots in explicit expiry/source priority order. */
  reserve(input: {
    organizationId: number;
    operationId: string;
    businessKey: string;
    credits: number;
    currency: string;
    expiresAt: string | Date;
    now?: string | Date;
  }): CreditReservation {
    assertOrganizationId(input.organizationId);
    assertPositiveCredits(input.credits);
    assertNonNegativeMoney(0, input.currency);
    this.assertPolicyCurrency(input.currency);
    this.requirePolicy();
    const businessKey = safeBusinessKey(input.businessKey);
    const expiresAt = isoTime(input.expiresAt, "reservation expiry");
    const now = isoTime(input.now ?? new Date(), "reservation time");
    if (Date.parse(expiresAt) <= Date.parse(now)) throw new CreditLedgerError("Reservation expiry must be in the future", "invalid_timestamp");
    const operationId = safeBusinessKey(input.operationId);

    return this.db.transaction(() => {
      const operation = this.db.prepare("SELECT organization_id,status,customer_credit_currency,actor_kind,actor_staff_id FROM ai_operations WHERE operation_id=?")
        .get(operationId) as { organization_id: number; status: string; customer_credit_currency: string; actor_kind: CreditActorKind; actor_staff_id: number | null } | undefined;
      if (!operation || operation.organization_id !== input.organizationId) throw new CreditLedgerError("AI operation is not owned by the authorized organization", "operation_scope_mismatch");
      if (operation.status !== "reserved") throw new CreditLedgerError("Credits can only be reserved before provider dispatch", "operation_not_reservable");
      this.expireReservationsInside(input.organizationId, now);
      const existing = this.db.prepare("SELECT * FROM ai_credit_reservations WHERE organization_id=? AND operation_id=?")
        .get(input.organizationId, operationId) as CreditReservation | undefined;
      if (existing) {
        if (existing.credits_reserved !== input.credits || existing.business_key !== businessKey || existing.status !== "active") {
          throw new CreditLedgerError("The logical operation already has a different or completed reservation", "reservation_conflict");
        }
        return existing;
      }

      if (operation.customer_credit_currency !== input.currency) throw new CreditLedgerError("Operation currency mismatch", "currency_mismatch");
      const priceVersion = this.beforeReserve?.(this, input.organizationId, input.credits, new Date(now));
      const lots = this.lots(input.organizationId, now);
      const activeAllocations = this.activeAllocations(input.organizationId, now);
      for (const lot of lots) lot.remaining -= activeAllocations.get(lot.lot_key) ?? 0;
      // Never net a disputed/negative lot against another purchase or a later allowance.
      if (lots.some(lot => lot.remaining < 0) || this.globalReversalCredits(input.organizationId) < 0 || this.paymentHold(input.organizationId)) {
        throw new InsufficientCreditsError(0, input.credits);
      }
      const available = lots.reduce((sum, lot) => sum + lot.remaining, 0);
      if (!Number.isSafeInteger(available) || available < input.credits) throw new InsufficientCreditsError(Math.max(0, available), input.credits);

      const ordered = this.orderedLots(lots.filter((lot) => lot.remaining > 0));
      const allocations: Array<{ lot: CreditLot; credits: number }> = [];
      let remaining = input.credits;
      for (const lot of ordered) {
        if (!remaining) break;
        const amount = Math.min(lot.remaining, remaining);
        if (amount > 0) allocations.push({ lot, credits: amount });
        remaining -= amount;
      }
      if (remaining > 0) throw new InsufficientCreditsError(input.credits - remaining, input.credits);

      const result = this.db.prepare(`INSERT INTO ai_credit_reservations
        (organization_id,operation_id,business_key,credits_reserved,status,expires_at)
        VALUES (?,?,?,?,'active',?)`).run(input.organizationId, operationId, businessKey, input.credits, expiresAt);
      const reservationId = Number(result.lastInsertRowid);
      const insertAllocation = this.db.prepare(`INSERT INTO ai_credit_reservation_allocations
        (reservation_id,lot_key,credits,allocation_order) VALUES (?,?,?,?)`);
      allocations.forEach(({ lot, credits }, allocationOrder) => insertAllocation.run(reservationId, lot.lot_key, credits, allocationOrder));
      this.insertLedger({
        organizationId: input.organizationId,
        businessKey: `reserve:${businessKey}`,
        entryType: "reserve",
        sourceType: "system",
        lotKey: null,
        creditsAmount: input.credits,
        creditsDelta: 0,
        amountMinor: 0,
        currency: input.currency,
        operationId,
        reservationId,
        actor: { kind: operation.actor_kind, staffId: operation.actor_staff_id },
        expiresAt,
        memoCode: priceVersion ? `terms:${priceVersion}` : "reservation_opened",
      });
      this.db.prepare("UPDATE ai_operations SET customer_credits_reserved=? WHERE operation_id=? AND organization_id=?")
        .run(input.credits, operationId, input.organizationId);
      return this.getReservation(input.organizationId, operationId)!;
    }).immediate();
  }

  /** Settle the single successful logical operation; unused reservation is released. */
  settle(input: { organizationId: number; operationId: string; credits?: number; currency: string }): { settled: number; released: number; status: CreditReservationStatus } {
    assertOrganizationId(input.organizationId);
    assertNonNegativeMoney(0, input.currency);
    this.assertPolicyCurrency(input.currency);
    return this.db.transaction(() => {
      const reservation = this.getReservation(input.organizationId, input.operationId);
      if (!reservation) throw new CreditLedgerError("Credit reservation not found", "reservation_not_found");
      const requested = input.credits ?? reservation.credits_reserved;
      if (!Number.isSafeInteger(requested) || requested < 0 || requested > reservation.credits_reserved) throw new CreditLedgerError("Settlement is outside the reserved credit amount", "invalid_settlement");
      if (reservation.status === "settled") {
        if (reservation.credits_settled !== requested) throw new CreditLedgerError("A replay attempted to change an existing settlement", "settlement_conflict");
        return { settled: reservation.credits_settled, released: reservation.credits_reserved - reservation.credits_settled, status: "settled" as const };
      }
      if (reservation.status !== "active") throw new CreditLedgerError(`Cannot settle a ${reservation.status} reservation`, "reservation_not_active");

      const origin = this.db.prepare(`SELECT actor_kind,actor_staff_id FROM ai_credit_ledger WHERE organization_id=?
        AND reservation_id=? AND entry_type='reserve'`).get(input.organizationId, reservation.id) as { actor_kind: CreditActorKind; actor_staff_id: number | null };
      const allocations = this.db.prepare(`SELECT lot_key,credits FROM ai_credit_reservation_allocations
        WHERE reservation_id=? ORDER BY allocation_order,id`).all(reservation.id) as Array<{ lot_key: string; credits: number }>;
      let remaining = requested;
      for (const allocation of allocations) {
        if (!remaining) break;
        const amount = Math.min(allocation.credits, remaining);
        if (amount > 0) {
          this.insertLedger({
            organizationId: input.organizationId,
            businessKey: `settle:${reservation.business_key}:${allocation.lot_key}`,
            entryType: "settle",
            sourceType: this.sourceTypeForLot(input.organizationId, allocation.lot_key),
            lotKey: allocation.lot_key,
            creditsAmount: amount,
            creditsDelta: -amount,
            amountMinor: 0,
            currency: input.currency,
            operationId: reservation.operation_id,
            reservationId: reservation.id,
            actor: { kind: origin.actor_kind, staffId: origin.actor_staff_id },
            memoCode: "successful_task",
          });
          remaining -= amount;
        }
      }
      if (remaining !== 0) throw new CreditLedgerError("Reservation allocation did not cover settlement", "allocation_corrupt");
      const released = reservation.credits_reserved - requested;
      if (released > 0) {
        this.insertLedger({
          organizationId: input.organizationId,
          businessKey: `release:${reservation.business_key}`,
          entryType: "release",
          sourceType: "system",
          lotKey: null,
          creditsAmount: released,
          creditsDelta: 0,
          amountMinor: 0,
          currency: input.currency,
          operationId: reservation.operation_id,
          reservationId: reservation.id,
          actor: { kind: "system", staffId: null },
          memoCode: "unused_partial_reservation",
        });
      }
      this.db.prepare(`UPDATE ai_credit_reservations SET status='settled',credits_settled=?,updated_at=datetime('now') WHERE id=? AND status='active'`)
        .run(requested, reservation.id);
      this.db.prepare("UPDATE ai_operations SET customer_credits_settled=?,completed_at=datetime('now') WHERE operation_id=? AND organization_id=?")
        .run(requested, reservation.operation_id, input.organizationId);
      return { settled: requested, released, status: "settled" as const };
    }).immediate();
  }

  /** Mark a dispatched timeout as uncertain; reservations remain held for reconciliation. */
  markUncertain(organizationId: number, operationId: string): boolean {
    assertOrganizationId(organizationId);
    return this.db.transaction(() => {
      const reservation = this.getReservation(organizationId, operationId);
      if (!reservation || reservation.status === "uncertain") return false;
      if (reservation.status !== "active") return false;
      this.db.prepare(`UPDATE ai_credit_reservations SET status='uncertain',updated_at=datetime('now') WHERE id=? AND status='active'`)
        .run(reservation.id);
      this.db.prepare(`UPDATE ai_operations SET status='uncertain' WHERE operation_id=? AND organization_id=? AND status IN ('reserved','running')`)
        .run(operationId, organizationId);
      return true;
    }).immediate();
  }

  /** Release a failed/no-result reservation; no AI customer credits are charged. */
  release(input: { organizationId: number; operationId: string; currency: string; reasonCode: string; reconciled?: boolean }): boolean {
    assertOrganizationId(input.organizationId);
    assertNonNegativeMoney(0, input.currency);
    this.assertPolicyCurrency(input.currency);
    const reasonCode = safeBusinessKey(input.reasonCode).slice(0, 80);
    return this.db.transaction(() => {
      const reservation = this.getReservation(input.organizationId, input.operationId);
      if (!reservation) return false;
      if (["released", "expired"].includes(reservation.status)) return false;
      if (reservation.status === "settled") throw new CreditLedgerError("Settled credits require a journaled refund, not release", "reservation_settled");
      if (reservation.status === "uncertain" && !input.reconciled) throw new CreditLedgerError("Uncertain provider operations must be reconciled before release", "reservation_uncertain");
      this.insertLedger({
        organizationId: input.organizationId,
        businessKey: `release:${reservation.business_key}`,
        entryType: "release",
        sourceType: "system",
        lotKey: null,
        creditsAmount: reservation.credits_reserved,
        creditsDelta: 0,
        amountMinor: 0,
        currency: input.currency,
        operationId: reservation.operation_id,
        reservationId: reservation.id,
        actor: { kind: "system", staffId: null },
        memoCode: reasonCode,
      });
      this.db.prepare(`UPDATE ai_credit_reservations SET status='released',updated_at=datetime('now') WHERE id=? AND status IN ('active','uncertain')`)
        .run(reservation.id);
      this.db.prepare(`UPDATE ai_operations SET customer_credits_settled=0,completed_at=datetime('now') WHERE operation_id=? AND organization_id=?`)
        .run(reservation.operation_id, input.organizationId);
      return true;
    }).immediate();
  }

  /** Return a task correction to its original lots (and expiries), in allocation
   * order. This is not a cash refund. Retries cannot extend an allowance. */
  refundSettled(input: { organizationId: number; businessKey: string; operationId: string; credits: number; currency: string; actor?: CreditActor }): void {
    const { organizationId, operationId, credits, currency } = input;
    assertOrganizationId(organizationId);
    assertPositiveCredits(credits);
    this.assertPolicyCurrency(currency);
    const actor = this.checkedActor(input.actor ?? { kind: "system" });
    const prefix = `task-refund:${createHash("sha256").update(safeBusinessKey(input.businessKey)).digest("hex")}:`;
    this.db.transaction(() => {
      const replay = this.db.prepare(`SELECT operation_id,currency,SUM(credits_amount) AS n FROM ai_credit_ledger
        WHERE organization_id=? AND entry_type='refund' AND substr(business_key,1,?)=? GROUP BY operation_id,currency`)
        .get(organizationId, prefix.length, prefix) as { operation_id: string; currency: string; n: number } | undefined;
      if (replay) {
        if (replay.operation_id !== operationId || replay.n !== credits || replay.currency !== currency) {
          throw new CreditLedgerError("Task refund key was reused", "refund_conflict");
        }
        return;
      }
      const rows = this.db.prepare(`SELECT l.id,l.lot_key,l.credits_amount,l.source_type,g.expires_at FROM ai_credit_ledger l
        JOIN ai_credit_ledger g ON g.organization_id=l.organization_id AND g.lot_key=l.lot_key
          AND (g.entry_type IN ('grant','purchase') OR (g.entry_type='refund' AND g.source_type='refund' AND g.memo_code='task_credit_refund'))
        WHERE l.organization_id=? AND l.operation_id=? AND l.entry_type='settle' AND l.currency=? ORDER BY l.id`)
        .all(organizationId, operationId, currency) as Array<{ id: number; lot_key: string; credits_amount: number; source_type: CreditSourceType; expires_at: string | null }>;
      let skip = (this.db.prepare(`SELECT COALESCE(SUM(credits_amount),0) AS n FROM ai_credit_ledger
        WHERE organization_id=? AND operation_id=? AND entry_type='refund'`).get(organizationId, operationId) as { n: number }).n;
      let remaining = credits;
      for (const row of rows) {
        const take = Math.min(remaining, Math.max(0, row.credits_amount - skip));
        skip = Math.max(0, skip - row.credits_amount);
        if (take) this.insertLedger({ organizationId, operationId, currency, actor, businessKey: `${prefix}${row.id}`,
          entryType: "refund", sourceType: row.source_type, lotKey: row.lot_key, creditsAmount: take, creditsDelta: take,
          amountMinor: 0, expiresAt: row.expires_at, memoCode: "task_correction" });
        remaining -= take;
      }
      if (remaining) throw new CreditLedgerError("Refund exceeds net settled credits", "refund_exceeds_settlement");
    }).immediate();
  }

  /** One reversal per verified external adjustment, applied ONLY to that
   * purchase lot. Cumulative integer rounding is independent of event order.
   * A negative lot never expires, even when a reserved task settles later. */
  reversePurchase(input: {
    organizationId: number; purchaseBusinessKey: string; businessKey: string; currency: string;
    providerReference: string; reasonCode: string; amountMinor?: number;
  }): { reversed: number; debt: number } {
    const { organizationId, currency, providerReference } = input;
    assertOrganizationId(organizationId);
    this.assertPolicyCurrency(currency);
    const businessKey = safeBusinessKey(input.businessKey);
    const reason = safeBusinessKey(input.reasonCode).slice(0, 80);
    return this.db.transaction(() => {
      const purchase = this.db.prepare(`SELECT lot_key,credits_amount,amount_minor FROM ai_credit_ledger
        WHERE organization_id=? AND business_key=? AND provider_reference=? AND currency=? AND entry_type='purchase'`)
        .get(organizationId, input.purchaseBusinessKey, providerReference, currency) as {
          lot_key: string; credits_amount: number; amount_minor: number;
        } | undefined;
      if (!purchase) throw new CreditLedgerError("Purchased credit grant not found", "purchase_not_found");
      const amountMinor = input.amountMinor ?? purchase.amount_minor;
      assertNonNegativeMoney(amountMinor, currency);
      if (amountMinor < 1) throw new CreditLedgerError("Invalid reversal amount", "invalid_money");
      const prior = this.db.prepare(`SELECT provider_reference,amount_minor,memo_code,credits_delta FROM ai_credit_ledger
        WHERE organization_id=? AND business_key=? AND entry_type='reversal'`).get(organizationId, businessKey) as {
          provider_reference: string; amount_minor: number; memo_code: string; credits_delta: number;
        } | undefined;
      if (prior && (prior.provider_reference !== providerReference || prior.amount_minor !== amountMinor || prior.memo_code !== reason)) {
        throw new CreditLedgerError("Reversal key was reused", "reversal_conflict");
      }
      const totals = this.db.prepare(`SELECT
          COALESCE(SUM(CASE WHEN entry_type='reversal' THEN amount_minor END),0) AS money,
          COALESCE(SUM(CASE WHEN entry_type='reversal' THEN credits_amount END),0) AS units,
          COALESCE(SUM(CASE WHEN entry_type='reversal' THEN credits_amount+credits_delta END),0) AS retired,
          COALESCE(SUM(CASE WHEN entry_type='expiry' THEN credits_amount END),0) AS expired,
          SUM(credits_delta) AS remaining
        FROM ai_credit_ledger WHERE organization_id=? AND lot_key=?`)
        .get(organizationId, purchase.lot_key) as { money: number; units: number; retired: number; expired: number; remaining: number };
      if (prior) return { reversed: Math.abs(prior.credits_delta), debt: Math.max(0, -totals.remaining) };
      if (amountMinor > purchase.amount_minor - totals.money) throw new CreditLedgerError("Excess reversal", "refund_exceeds_purchase");
      const units = Number(BigInt(purchase.credits_amount) * BigInt(totals.money + amountMinor) / BigInt(purchase.amount_minor)) - totals.units;
      // Expiry removed these units already. Never turn unused expired units into debt.
      const reversed = units - Math.min(units, Math.max(0, totals.expired - totals.retired));
      this.insertLedger({ organizationId, businessKey, entryType: "reversal", sourceType: "purchased", lotKey: purchase.lot_key,
        creditsAmount: units, creditsDelta: -reversed, amountMinor, currency, providerReference, actor: { kind: "provider" }, memoCode: reason });
      return { reversed, debt: Math.max(0, reversed - totals.remaining) };
    }).immediate();
  }

  /** Idempotent scheduled expiry; append an expiry entry for each remaining lot balance. */
  expireCredits(organizationId: number, now = new Date()): number {
    assertOrganizationId(organizationId);
    const at = isoTime(now, "expiry time");
    return this.db.transaction(() => {
      let expired = 0;
      this.expireReservationsInside(organizationId, at);
      const reservedByLot = this.activeAllocations(organizationId, at);
      for (const lot of this.lots(organizationId, at, true)) {
        if (!lot.expires_at || Date.parse(lot.expires_at) > Date.parse(at) || lot.remaining <= 0) continue;
        const amount = Math.max(0, lot.remaining - (reservedByLot.get(lot.lot_key) ?? 0));
        if (amount === 0) continue; // keep unexpired reservations held until their operation is reconciled
        const lotDigest = createHash("sha256").update(lot.lot_key).digest("hex").slice(0, 24);
        const sequence = Number((this.db.prepare(`SELECT COUNT(*) AS n FROM ai_credit_ledger
          WHERE organization_id=? AND entry_type='expiry' AND lot_key=?`).get(organizationId, lot.lot_key) as { n: number }).n) + 1;
        const key = `expiry:${lotDigest}:${sequence}`;
        this.insertLedger({
          organizationId,
          businessKey: key,
          entryType: "expiry",
          sourceType: lot.source_type,
          lotKey: lot.lot_key,
          creditsAmount: amount,
          creditsDelta: -amount,
          amountMinor: 0,
          currency: this.policy.currency,
          actor: { kind: "system", staffId: null },
          expiresAt: lot.expires_at,
          memoCode: "credit_expired",
        });
        expired += amount;
      }
      return expired;
    }).immediate();
  }

  /** Restart-safe lease cleanup. Uncertain provider requests are never released here. */
  reconcileExpiredReservations(organizationId: number, now = new Date()): number {
    assertOrganizationId(organizationId);
    const at = isoTime(now, "reconciliation time");
    return this.db.transaction(() => this.expireReservationsInside(organizationId, at)).immediate();
  }

  getReservation(organizationId: number, operationId: string): CreditReservation | null {
    assertOrganizationId(organizationId);
    return (this.db.prepare(`SELECT * FROM ai_credit_reservations WHERE organization_id=? AND operation_id=?`)
      .get(organizationId, operationId) as CreditReservation | undefined) ?? null;
  }

  /** Read-only summary; negative available is shown as a debt/spending block, never clamped in the ledger. */
  balance(organizationId: number, now = new Date()): CreditBalance {
    assertOrganizationId(organizationId);
    const at = isoTime(now, "balance timestamp");
    const lots = this.lots(organizationId, at);
    const activeAllocations = this.activeAllocations(organizationId, at);
    const remainingByLot = new Map(lots.map((lot) => [lot.lot_key, Math.max(0, lot.remaining - (activeAllocations.get(lot.lot_key) ?? 0))]));
    const lotMetadata = this.db.prepare(`SELECT lot_key,source_type,expires_at,credits_amount FROM ai_credit_ledger
      WHERE organization_id=? AND lot_key IS NOT NULL AND (entry_type IN ('grant','purchase') OR (entry_type='refund' AND memo_code='task_credit_refund')) ORDER BY id`).all(organizationId) as Array<{
        lot_key: string; source_type: CreditSourceType; expires_at: string | null; credits_amount: number;
      }>;
    let includedGranted = 0;
    let purchasedGranted = 0;
    let includedRemaining = 0;
    let purchasedRemaining = 0;
    let nextExpiryAt: string | null = null;
    for (const lot of lotMetadata) {
      if (lot.source_type === "included") includedGranted += lot.credits_amount;
      if (lot.source_type === "purchased") purchasedGranted += lot.credits_amount;
      const remaining = remainingByLot.get(lot.lot_key) ?? 0;
      if (lot.source_type === "included") includedRemaining += remaining;
      if (lot.source_type === "purchased") purchasedRemaining += remaining;
      if (remaining > 0 && lot.expires_at && Date.parse(lot.expires_at) > Date.parse(at) &&
          (!nextExpiryAt || Date.parse(lot.expires_at) < Date.parse(nextExpiryAt))) nextExpiryAt = lot.expires_at;
    }
    const reserved = this.activeReservationCredits(organizationId, at);
    const settled = this.sumLedger(organizationId, "settle");
    const refunded = this.sumLedger(organizationId, "refund");
    const reversalDebt = Math.max(0, -this.globalReversalCredits(organizationId)) +
      lots.reduce((sum, lot) => sum + Math.max(0, -lot.remaining), 0);
    const paymentHold = this.paymentHold(organizationId) || lots.some(lot =>
      (activeAllocations.get(lot.lot_key) ?? 0) > Math.max(0, lot.remaining));
    const unreservedLots = [...remainingByLot.values()].reduce((sum, amount) => sum + amount, 0);
    const available = reversalDebt ? -reversalDebt : paymentHold ? 0 : unreservedLots;
    if (![includedGranted, purchasedGranted, reserved, settled, refunded, available].every(Number.isSafeInteger)) {
      throw new CreditLedgerError("Balance exceeds supported range", "invalid_credits");
    }
    return {
      organizationId,
      currency: this.policy.currency,
      includedGranted,
      includedRemaining,
      purchasedGranted,
      purchasedRemaining,
      reserved,
      used: Math.max(0, settled - refunded),
      refunded,
      reversalDebt,
      paymentHold,
      available,
      spendingAllowed: this.policy.approved && Boolean(this.policy.allocationOrder) && available > 0,
      nextExpiryAt,
    };
  }

  ledger(organizationId: number, limit = 100): Array<Record<string, unknown>> {
    assertOrganizationId(organizationId);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new CreditLedgerError("Ledger page limit is invalid", "invalid_limit");
    return this.db.prepare(`SELECT id,business_key,entry_type,source_type,lot_key,credits_amount,credits_delta,
      amount_minor,currency,product_id,operation_id,reservation_id,provider_reference,actor_kind,actor_staff_id,
      expires_at,memo_code,created_at FROM ai_credit_ledger WHERE organization_id=? ORDER BY id DESC LIMIT ?`)
      .all(organizationId, limit) as Array<Record<string, unknown>>;
  }

  private checkedActor(actor: CreditActor): CreditActor {
    if (!(["staff", "workflow", "system", "provider"] as CreditActorKind[]).includes(actor.kind)) throw new CreditLedgerError("Invalid credit actor", "invalid_actor");
    if (actor.kind === "staff" && (!Number.isSafeInteger(actor.staffId) || (actor.staffId ?? 0) < 1)) throw new CreditLedgerError("Staff credit actions require an attributed staff id", "invalid_actor");
    if (actor.kind !== "staff" && actor.staffId != null) throw new CreditLedgerError("Automatic actions cannot be attributed to staff", "invalid_actor");
    return actor;
  }

  private insertLedger(input: {
    organizationId: number; businessKey: string; entryType: CreditEntryType; sourceType: CreditSourceType;
    lotKey: string | null; creditsAmount: number; creditsDelta: number; amountMinor: number; currency: string;
    productId?: number; operationId?: string; reservationId?: number; providerReference?: string;
    actor: CreditActor; expiresAt?: string | null; memoCode?: string;
  }): void {
    signedCredits(input.creditsDelta);
    assertNonNegativeMoney(input.amountMinor, input.currency);
    const validSign = (input.entryType === "grant" || input.entryType === "purchase" || input.entryType === "refund")
      ? input.creditsDelta >= 0
      : input.entryType === "settle" || input.entryType === "expiry"
        ? input.creditsDelta <= 0
        : input.entryType === "reversal"
          ? input.creditsDelta <= 0
          : input.creditsDelta === 0;
    if (!validSign || input.creditsAmount < 0 || !Number.isSafeInteger(input.creditsAmount)) throw new CreditLedgerError("Ledger entry does not match its declared semantics", "invalid_ledger_semantics");
    const actor = this.checkedActor(input.actor);
    if (actor.kind === "staff") {
      const staff = this.db.prepare(
        `SELECT organization_id, role, active, demo, is_platform_admin FROM staff_users WHERE id=?`,
      ).get(actor.staffId) as {
        organization_id: number | null; role: string; active: number; demo: number; is_platform_admin: number;
      } | undefined;
      const sameWorkspace = staff?.organization_id === input.organizationId;
      // A platform operator (active, non-demo platform admin) may attribute a
      // cross-workspace operator action — e.g. a pilot grant — to themselves.
      // Ordinary staff can never write into another workspace's ledger.
      const platformOperator = staff?.is_platform_admin === 1 && staff.role === "admin"
        && staff.active === 1 && staff.demo === 0;
      if (!staff || (!sameWorkspace && !platformOperator)) {
        throw new CreditLedgerError("Credit actor belongs to another workspace", "invalid_actor");
      }
    }
    if (this.db.prepare("SELECT 1 FROM ai_credit_ledger WHERE organization_id=? AND currency<>? LIMIT 1").get(input.organizationId, input.currency)) {
      throw new CreditLedgerError("Workspace ledger currency cannot change", "currency_mismatch");
    }
    const businessKey = safeBusinessKey(input.businessKey);
    if (input.lotKey !== null) safeBusinessKey(input.lotKey);
    this.db.prepare(`INSERT INTO ai_credit_ledger
      (organization_id,business_key,entry_type,source_type,lot_key,credits_amount,credits_delta,amount_minor,currency,
       product_id,operation_id,reservation_id,provider_reference,actor_kind,actor_staff_id,expires_at,memo_code)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      input.organizationId, businessKey, input.entryType, input.sourceType, input.lotKey,
      input.creditsAmount, input.creditsDelta, input.amountMinor, input.currency,
      input.productId ?? null, input.operationId ?? null, input.reservationId ?? null,
      input.providerReference ?? null, actor.kind, actor.staffId ?? null, input.expiresAt ?? null,
      (input.memoCode ?? "").slice(0, 120),
    );
  }

  private lots(organizationId: number, at: string, includeExpired = false): CreditLot[] {
    const rows = this.db.prepare(`SELECT lot_key,SUM(credits_delta) AS remaining,
      MAX(CASE WHEN entry_type IN ('grant','purchase','refund') THEN source_type END) AS source_type,
      MAX(CASE WHEN entry_type IN ('grant','purchase','refund') THEN expires_at END) AS expires_at,
      MIN(created_at) AS created_at
      FROM ai_credit_ledger WHERE organization_id=? AND lot_key IS NOT NULL GROUP BY lot_key`).all(organizationId) as Array<{
        lot_key: string; remaining: number; source_type: CreditSourceType; expires_at: string | null; created_at: string;
      }>;
    return rows.filter((row) => includeExpired || !row.expires_at || Date.parse(row.expires_at) > Date.parse(at) || row.remaining < 0)
      .map((row) => ({ ...row, remaining: Number(row.remaining) }));
  }

  private activeAllocations(organizationId: number, _at: string): Map<string, number> {
    // Uncertain reservations never expire automatically. Active reservations
    // remain held until the lease-expiry transaction either releases a truly
    // undispatched operation or converts in-flight work to uncertain.
    const rows = this.db.prepare(`SELECT a.lot_key,SUM(a.credits) AS n FROM ai_credit_reservation_allocations a
      JOIN ai_credit_reservations r ON r.id=a.reservation_id
      WHERE r.organization_id=? AND r.status IN ('active','uncertain') GROUP BY a.lot_key`).all(organizationId) as Array<{ lot_key: string; n: number }>;
    return new Map(rows.map((row) => [row.lot_key, Number(row.n)]));
  }

  private activeReservationCredits(organizationId: number, _at: string): number {
    const row = this.db.prepare(`SELECT COALESCE(SUM(credits_reserved-credits_settled),0) AS n FROM ai_credit_reservations
      WHERE organization_id=? AND status IN ('active','uncertain')`).get(organizationId) as { n: number };
    return Number(row.n);
  }

  private paymentHold(organizationId: number): boolean {
    return !!this.db.prepare(`SELECT 1 FROM ai_topup_orders o WHERE organization_id=? AND
      (o.status='needs_review' OR EXISTS(SELECT 1 FROM ai_topup_cases c WHERE c.order_id=o.id AND c.status='open')
        OR EXISTS(SELECT 1 FROM ai_credit_payment_events e WHERE e.order_id=o.id AND e.status IN ('received','failed')
          AND (e.provider_event_id LIKE 'notice:refund.%' OR e.provider_event_id LIKE 'notice:charge.dispute.%'))) LIMIT 1`).get(organizationId);
  }

  private globalReversalCredits(organizationId: number): number {
    const row = this.db.prepare(`SELECT COALESCE(SUM(credits_delta),0) AS n FROM ai_credit_ledger
      WHERE organization_id=? AND entry_type='reversal' AND lot_key IS NULL`).get(organizationId) as { n: number };
    return Number(row.n);
  }

  private sumLedger(organizationId: number, type: CreditEntryType): number {
    const row = this.db.prepare("SELECT COALESCE(SUM(credits_amount),0) AS n FROM ai_credit_ledger WHERE organization_id=? AND entry_type=?")
      .get(organizationId, type) as { n: number };
    return Number(row.n);
  }

  private sourceTypeForLot(organizationId: number, lotKey: string): CreditSourceType {
    const row = this.db.prepare(`SELECT source_type FROM ai_credit_ledger WHERE organization_id=? AND lot_key=?
      AND entry_type IN ('grant','purchase','refund') ORDER BY id LIMIT 1`).get(organizationId, lotKey) as { source_type: CreditSourceType } | undefined;
    if (!row) throw new CreditLedgerError("Reservation refers to an unknown credit lot", "lot_not_found");
    return row.source_type;
  }

  private orderedLots(lots: CreditLot[]): CreditLot[] {
    const sourceRank = (source: CreditSourceType): number => {
      const includedFirst = this.policy.allocationOrder === "expiry_then_included_then_purchased";
      if (source === "included") return includedFirst ? 0 : 1;
      if (source === "purchased") return includedFirst ? 1 : 0;
      return 2;
    };
    return [...lots].sort((a, b) => {
      const ae = a.expires_at ? Date.parse(a.expires_at) : Number.POSITIVE_INFINITY;
      const be = b.expires_at ? Date.parse(b.expires_at) : Number.POSITIVE_INFINITY;
      return ae - be || sourceRank(a.source_type) - sourceRank(b.source_type) || a.created_at.localeCompare(b.created_at) || a.lot_key.localeCompare(b.lot_key);
    });
  }

  private expireReservationsInside(organizationId: number, at: string): number {
    const expired = this.db.prepare(`SELECT * FROM ai_credit_reservations WHERE organization_id=? AND status='active' AND expires_at<=?`)
      .all(organizationId, at) as CreditReservation[];
    for (const reservation of expired) {
      const operation = this.db.prepare(`SELECT status FROM ai_operations WHERE operation_id=? AND organization_id=?`)
        .get(reservation.operation_id, organizationId) as { status: string } | undefined;
      if (operation?.status !== "reserved") {
        // Once marked running, the provider may have received the request even
        // if the process died before saving its response. Never free those
        // credits or replay it solely because a lease elapsed.
        this.db.prepare(`UPDATE ai_credit_reservations SET status='uncertain',updated_at=? WHERE id=? AND status='active'`)
          .run(at, reservation.id);
        this.db.prepare(`UPDATE ai_operations SET status='uncertain',error_code='reservation_lease_expired'
          WHERE operation_id=? AND organization_id=?`).run(reservation.operation_id, organizationId);
        this.db.prepare(`UPDATE ai_provider_budget_reservations SET status='unknown',settled_at=COALESCE(settled_at,?)
          WHERE operation_id=? AND status='active'`).run(at, reservation.operation_id);
        this.db.prepare(`UPDATE ai_task_queue SET status='needs_review',reason_code='reservation_lease_expired',updated_at=?
          WHERE operation_id=?`).run(at, reservation.operation_id);
        continue;
      }
      this.insertLedger({
        organizationId,
        businessKey: `release:${reservation.business_key}`,
        entryType: "release",
        sourceType: "system",
        lotKey: null,
        creditsAmount: reservation.credits_reserved - reservation.credits_settled,
        creditsDelta: 0,
        amountMinor: 0,
        currency: this.policy.currency,
        operationId: reservation.operation_id,
        reservationId: reservation.id,
        actor: { kind: "system", staffId: null },
        memoCode: "reservation_expired_before_dispatch",
      });
      this.db.prepare(`UPDATE ai_credit_reservations SET status='expired',updated_at=? WHERE id=? AND status='active'`)
        .run(at, reservation.id);
      this.db.prepare(`UPDATE ai_operations SET status='held',error_code='reservation_expired',completed_at=? WHERE operation_id=? AND status='reserved'`)
        .run(at, reservation.operation_id);
      this.db.prepare(`UPDATE ai_provider_budget_reservations SET status='released',request_units=0,reserved_output_tokens=0,settled_at=?
        WHERE operation_id=? AND status='active'`).run(at, reservation.operation_id);
    }
    return expired.length;
  }
}
