import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { decryptBillingSecret, encryptBillingSecret } from "../src/billing/crypto";
import { PaystackClient, PaystackError, parsePaystackWebhook } from "../src/billing/paystack";
import { SUBSCRIPTION_PLAN } from "../src/billing/plans";

const priorKey = process.env.BILLING_ENCRYPTION_KEY;
afterEach(() => {
  if (priorKey === undefined) delete process.env.BILLING_ENCRYPTION_KEY;
  else process.env.BILLING_ENCRYPTION_KEY = priorKey;
});

describe("billing provider security", () => {
  it("encrypts reusable authorization codes with authenticated encryption", () => {
    process.env.BILLING_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
    const envelope = encryptBillingSecret("AUTH_SECRET_DO_NOT_STORE_PLAINTEXT");
    expect(envelope).not.toContain("AUTH_SECRET_DO_NOT_STORE_PLAINTEXT");
    expect(decryptBillingSecret(envelope)).toBe("AUTH_SECRET_DO_NOT_STORE_PLAINTEXT");
    process.env.BILLING_ENCRYPTION_KEY = Buffer.alloc(32, 8).toString("base64");
    expect(() => decryptBillingSecret(envelope)).toThrow("failed authentication");
  });

  it("rejects missing or malformed encryption keys", () => {
    delete process.env.BILLING_ENCRYPTION_KEY;
    expect(() => encryptBillingSecret("auth")).toThrow("BILLING_ENCRYPTION_KEY is required");
    process.env.BILLING_ENCRYPTION_KEY = "not-a-key";
    expect(() => encryptBillingSecret("auth")).toThrow("32 bytes");
  });

  it("builds server-side hosted card checkout with a validated currency and card-only channels", async () => {
    let requestBody: Record<string, unknown> | undefined;
    const client = new PaystackClient({
      secret: "sk_test_example",
      apiBase: "https://paystack.test",
      fetcher: async (_url, init) => {
        requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(JSON.stringify({ status: true, data: {
          authorization_url: "https://checkout.paystack.com/access-code",
          access_code: "access-code", reference: "ref_1",
        } }), { status: 200, headers: { "content-type": "application/json" } });
      },
    });
    const checkout = await client.initializeCardCheckout({
      email: "owner@example.test", amountMinor: 15_500, currency: "USD", reference: "ref_1",
      callbackUrl: "https://app.example.test/billing/paystack/callback",
      metadata: { billing_org_id: 1, billing_attempt: "card_setup" },
    });
    expect(checkout.authorizationUrl).toBe("https://checkout.paystack.com/access-code");
    expect(requestBody).toMatchObject({ amount: 15_500, currency: "USD", channels: ["card"], reference: "ref_1" });

    // Currency must be an uppercase ISO 4217 alpha-3 code — never a bare "$" or lowercase.
    await expect(client.initializeCardCheckout({
      email: "owner@example.test", amountMinor: 15_500, currency: "usd", reference: "ref_2",
      callbackUrl: "https://app.example.test/billing/paystack/callback",
      metadata: {},
    })).rejects.toMatchObject({ code: "invalid_currency" });
    await expect(client.initializeCardCheckout({
      email: "owner@example.test", amountMinor: 15_500, currency: "KES1", reference: "ref_3",
      callbackUrl: "https://app.example.test/billing/paystack/callback",
      metadata: {},
    })).rejects.toMatchObject({ code: "invalid_currency" });
  });

  it("charges stored authorizations in the caller's validated currency", async () => {
    let requestBody: Record<string, unknown> | undefined;
    const client = new PaystackClient({
      secret: "sk_test_example",
      apiBase: "https://paystack.test",
      fetcher: async (_url, init) => {
        requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(JSON.stringify({ status: true, data: { reference: "ren_1", status: "success" } }),
          { status: 200, headers: { "content-type": "application/json" } });
      },
    });
    await client.chargeAuthorization({
      email: "owner@example.test", authorizationCode: "AUTH_1", amountMinor: 15_500, currency: "USD", reference: "ren_1",
    });
    expect(requestBody).toMatchObject({ amount: 15_500, currency: "USD", authorization_code: "AUTH_1" });
    await expect(client.chargeAuthorization({
      email: "owner@example.test", authorizationCode: "AUTH_1", amountMinor: 15_500, currency: "usd", reference: "ren_2",
    })).rejects.toMatchObject({ code: "invalid_currency" });
  });

  it("verifies a transaction response against its requested reference and preserves authorization metadata", async () => {
    const client = new PaystackClient({
      secret: "sk_test_example", apiBase: "https://paystack.test",
      fetcher: async () => new Response(JSON.stringify({ status: true, data: {
        id: 123, reference: "charge_123", status: "success", amount: SUBSCRIPTION_PLAN.monthlyPriceMinor, currency: "USD",
        paid_at: "2026-12-13T12:01:00.000Z", channel: "card",
        customer: { customer_code: "CUS_1", email: "owner@example.test" },
        authorization: { authorization_code: "AUTH_1", reusable: true, last4: "4242", brand: "Visa" },
        metadata: { billing_org_id: 1 },
      } }), { status: 200, headers: { "content-type": "application/json" } }),
    });
    const tx = await client.verifyTransaction("charge_123");
    expect(tx).toMatchObject({ reference: "charge_123", amount: SUBSCRIPTION_PLAN.monthlyPriceMinor, currency: "USD", authorization: { reusable: true, last4: "4242" } });
  });

  it("uses constant-time Paystack SHA-512 webhook signature comparison", () => {
    const secret = "sk_test_webhook";
    const client = new PaystackClient({ secret, fetcher: fetch });
    const raw = Buffer.from('{"event":"charge.success","data":{"reference":"r1"}}');
    const signature = createHmac("sha512", secret).update(raw).digest("hex");
    expect(client.verifyWebhookSignature(raw, signature)).toBe(true);
    expect(client.verifyWebhookSignature(raw, `${signature.slice(0, -2)}00`)).toBe(false);
    expect(client.verifyWebhookSignature(raw, undefined)).toBe(false);
    expect(parsePaystackWebhook(raw).event).toBe("charge.success");
    expect(() => parsePaystackWebhook(Buffer.from("not-json"))).toThrow(PaystackError);
  });
});
