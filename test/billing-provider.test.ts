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

  it("builds server-side hosted card checkout with fixed KES currency and card-only channels", async () => {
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
      email: "owner@example.test", amountMinor: 300, reference: "ref_1",
      callbackUrl: "https://app.example.test/billing/paystack/callback",
      metadata: { billing_org_id: 1, billing_attempt: "card_setup" },
    });
    expect(checkout.authorizationUrl).toBe("https://checkout.paystack.com/access-code");
    expect(requestBody).toMatchObject({ amount: 300, currency: "KES", channels: ["card"], reference: "ref_1" });
  });

  it("verifies a transaction response against its requested reference and preserves authorization metadata", async () => {
    const client = new PaystackClient({
      secret: "sk_test_example", apiBase: "https://paystack.test",
      fetcher: async () => new Response(JSON.stringify({ status: true, data: {
        id: 123, reference: "charge_123", status: "success", amount: SUBSCRIPTION_PLAN.monthlyPriceMinor, currency: "KES",
        paid_at: "2026-12-13T12:01:00.000Z", channel: "card",
        customer: { customer_code: "CUS_1", email: "owner@example.test" },
        authorization: { authorization_code: "AUTH_1", reusable: true, last4: "4242", brand: "Visa" },
        metadata: { billing_org_id: 1 },
      } }), { status: 200, headers: { "content-type": "application/json" } }),
    });
    const tx = await client.verifyTransaction("charge_123");
    expect(tx).toMatchObject({ reference: "charge_123", amount: SUBSCRIPTION_PLAN.monthlyPriceMinor, currency: "KES", authorization: { reusable: true, last4: "4242" } });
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
