import { createHmac, timingSafeEqual } from "node:crypto";

export interface PaystackCustomer {
  customer_code: string;
  email: string;
}
export interface PaystackAuthorization {
  authorization_code: string;
  reusable: boolean;
  last4?: string;
  brand?: string;
  card_type?: string;
  exp_month?: string;
  exp_year?: string;
}
export interface PaystackTransaction {
  domain?: string;
  id: number;
  reference: string;
  status: string;
  amount: number;
  currency: string;
  paid_at: string | null;
  channel: string;
  customer: PaystackCustomer;
  authorization: PaystackAuthorization;
  metadata: Record<string, unknown> | string | null;
}

export interface PaystackCheckout {
  authorizationUrl: string;
  accessCode: string;
  reference: string;
}

export class PaystackError extends Error {
  constructor(message: string, readonly code: string, readonly retryable = false) {
    super(message);
    this.name = "PaystackError";
  }
}

type FetchLike = typeof fetch;

/** ISO 4217 alpha-3 currency code. Provider payloads must never be hardcoded to KES. */
function assertCurrency(currency: string): string {
  if (!/^[A-Z]{3}$/.test(currency)) throw new PaystackError("Invalid payment currency code", "invalid_currency");
  return currency;
}

export class PaystackClient {
  private readonly secret: string;
  private readonly fetcher: FetchLike;
  private readonly apiBase: string;

  constructor(options: { secret?: string; fetcher?: FetchLike; apiBase?: string } = {}) {
    const secret = options.secret ?? process.env.PAYSTACK_SECRET_KEY;
    if (!secret?.trim()) throw new PaystackError("PAYSTACK_SECRET_KEY is not configured", "provider_not_configured");
    this.secret = secret.trim();
    this.fetcher = options.fetcher ?? fetch;
    this.apiBase = (options.apiBase ?? "https://api.paystack.co").replace(/\/$/, "");
  }

  async initializeCardCheckout(input: {
    email: string;
    amountMinor: number;
    currency: string;
    reference: string;
    callbackUrl: string;
    metadata: Record<string, string | number>;
  }): Promise<PaystackCheckout> {
    const json = await this.request("POST", "/transaction/initialize", {
      email: input.email,
      amount: input.amountMinor,
      currency: assertCurrency(input.currency),
      reference: input.reference,
      callback_url: input.callbackUrl,
      channels: ["card"],
      metadata: input.metadata,
    });
    const data = asRecord(json.data);
    const authorizationUrl = asString(data.authorization_url);
    const accessCode = asString(data.access_code);
    const reference = asString(data.reference);
    if (!authorizationUrl || !accessCode || reference !== input.reference || !authorizationUrl.startsWith("https://checkout.paystack.com/")) {
      throw new PaystackError("Paystack returned an invalid checkout response", "invalid_provider_response");
    }
    return { authorizationUrl, accessCode, reference };
  }

  async verifyTransaction(reference: string): Promise<PaystackTransaction> {
    if (!/^[A-Za-z0-9_\-.]{1,100}$/.test(reference)) throw new PaystackError("Invalid payment reference", "invalid_reference");
    const json = await this.request("GET", `/transaction/verify/${encodeURIComponent(reference)}`);
    const data = asRecord(json.data);
    const customer = asRecord(data.customer);
    const authorization = asRecord(data.authorization);
    const rawId = data.id;
    const id = typeof rawId === "number"
      ? rawId
      : typeof rawId === "string" && /^\d+$/.test(rawId)
        ? Number(rawId)
        : Number.NaN;
    const transaction: PaystackTransaction = {
      id,
      ...(asString(data.domain) ? { domain: String(data.domain) } : {}),
      reference: asString(data.reference) ?? "",
      status: asString(data.status) ?? "",
      amount: typeof data.amount === "number" ? data.amount : Number.NaN,
      currency: asString(data.currency) ?? "",
      paid_at: asString(data.paid_at),
      channel: asString(data.channel) ?? "",
      customer: {
        customer_code: asString(customer.customer_code) ?? "",
        email: asString(customer.email) ?? "",
      },
      authorization: {
        authorization_code: asString(authorization.authorization_code) ?? "",
        reusable: authorization.reusable === true,
        last4: asString(authorization.last4) ?? undefined,
        brand: asString(authorization.brand) ?? undefined,
        card_type: asString(authorization.card_type) ?? undefined,
        exp_month: asString(authorization.exp_month) ?? undefined,
        exp_year: asString(authorization.exp_year) ?? undefined,
      },
      metadata: typeof data.metadata === "string" || (data.metadata && typeof data.metadata === "object" && !Array.isArray(data.metadata))
        ? data.metadata as Record<string, unknown> | string
        : null,
    };
    if (transaction.reference !== reference || !Number.isSafeInteger(transaction.id) || transaction.id <= 0 || !transaction.customer.customer_code) {
      throw new PaystackError("Paystack verification response did not match the reference", "verification_mismatch");
    }
    return transaction;
  }

  /** Read-only, transaction-scoped provider truth. Signed webhooks are wakeups,
   * not balance deltas (refund_reference can be null). Never accept a partial page. */
  async listAdjustments(kind: "refund" | "dispute", transactionId: number): Promise<Record<string, unknown>[]> {
    if (!Number.isSafeInteger(transactionId) || transactionId < 1) throw new PaystackError("Invalid payment id", "invalid_reference");
    const json = await this.request("GET", `/${kind}?transaction=${transactionId}&perPage=100`);
    const meta = asRecord(json.meta);
    if (!Array.isArray(json.data) || json.data.length >= 100 || Number(meta.pageCount) > 1 ||
        (meta.total != null && Number(meta.total) !== json.data.length)) {
      throw new PaystackError("Adjustment list incomplete; needs review", "adjustment_list_incomplete");
    }
    return json.data.map(asRecord);
  }

  async chargeAuthorization(input: { email: string; authorizationCode: string; amountMinor: number; currency: string; reference: string }): Promise<void> {
    const json = await this.request("POST", "/transaction/charge_authorization", {
      email: input.email,
      authorization_code: input.authorizationCode,
      amount: input.amountMinor,
      currency: assertCurrency(input.currency),
      reference: input.reference,
    });
    const data = asRecord(json.data);
    const responseReference = asString(data.reference);
    if (responseReference !== input.reference) throw new PaystackError("Paystack charge response reference mismatch", "verification_mismatch");
  }

  async refundTransaction(reference: string, amountMinor: number): Promise<"pending" | "processed"> {
    const json = await this.request("POST", "/refund", { transaction: reference, amount: amountMinor });
    const data = asRecord(json.data);
    const status = asString(data.status);
    if (status === "processed" || status === "success") return "processed";
    if (status === "pending" || status === "ongoing" || status === "processing") return "pending";
    const retryable = status !== "failed" && status !== "needs-attention";
    throw new PaystackError("Paystack did not accept the card verification refund", "refund_not_accepted", retryable);
  }

  verifyWebhookSignature(rawBody: Buffer, signature: string | undefined): boolean {
    if (!signature || !/^[a-fA-F0-9]{128}$/.test(signature)) return false;
    const expected = createHmac("sha512", this.secret).update(rawBody).digest();
    const supplied = Buffer.from(signature, "hex");
    return supplied.length === expected.length && timingSafeEqual(supplied, expected);
  }

  private async request(method: "GET" | "POST", path: string, body?: Record<string, unknown>): Promise<Record<string, unknown>> {
    let response: Response;
    try {
      response = await this.fetcher(`${this.apiBase}${path}`, {
        method,
        headers: { Authorization: `Bearer ${this.secret}`, "Content-Type": "application/json", Accept: "application/json" },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(12_000),
      });
    } catch (error) {
      throw new PaystackError(error instanceof Error && error.name === "TimeoutError" ? "Payment provider request timed out" : "Payment provider is unavailable", "provider_unavailable", true);
    }
    let parsed: unknown;
    try { parsed = await response.json(); } catch { throw new PaystackError("Payment provider returned invalid JSON", "invalid_provider_response", true); }
    const envelope = asRecord(parsed);
    if (!response.ok || envelope.status !== true) {
      const message = typeof envelope.message === "string" ? envelope.message.slice(0, 160) : "Payment provider request failed";
      const retryable = response.status === 429 || response.status >= 500;
      throw new PaystackError(message, `http_${response.status}`, retryable);
    }
    return envelope;
  }
}

export function parsePaystackWebhook(rawBody: Buffer): { event: string; data: Record<string, unknown> } {
  let parsed: unknown;
  try { parsed = JSON.parse(rawBody.toString("utf8")); } catch { throw new PaystackError("Malformed Paystack webhook", "invalid_webhook"); }
  const event = asRecord(parsed);
  if (typeof event.event !== "string" || !event.event.trim() || !event.data || typeof event.data !== "object" || Array.isArray(event.data)) {
    throw new PaystackError("Malformed Paystack webhook", "invalid_webhook");
  }
  return { event: event.event, data: asRecord(event.data) };
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function asString(value: unknown): string | null {
  return typeof value === "string" && value.length ? value : null;
}
