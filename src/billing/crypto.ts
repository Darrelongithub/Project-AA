import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const AAD = Buffer.from("project-aa:billing-authorization:v1", "utf8");

function keyFromEnvironment(): Buffer {
  const value = process.env.BILLING_ENCRYPTION_KEY?.trim();
  if (!value) throw new Error("BILLING_ENCRYPTION_KEY is required to store reusable card authorizations");
  const key = /^[0-9a-fA-F]{64}$/.test(value) ? Buffer.from(value, "hex") : Buffer.from(value, "base64");
  if (key.length !== 32 || (!/^[0-9a-fA-F]{64}$/.test(value) && key.toString("base64") !== value)) {
    throw new Error("BILLING_ENCRYPTION_KEY must be 32 bytes (base64) or 64 hexadecimal characters");
  }
  return key;
}

export function encryptBillingSecret(secret: string): string {
  const key = keyFromEnvironment();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(AAD);
  const ciphertext = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
  return JSON.stringify({ v: 1, iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), ciphertext: ciphertext.toString("base64") });
}

export function decryptBillingSecret(envelopeText: string): string {
  const key = keyFromEnvironment();
  let envelope: unknown;
  try { envelope = JSON.parse(envelopeText); } catch { throw new Error("Stored billing authorization is malformed"); }
  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) throw new Error("Stored billing authorization is malformed");
  const e = envelope as { v?: unknown; iv?: unknown; tag?: unknown; ciphertext?: unknown };
  if (e.v !== 1) throw new Error("Stored billing authorization version is unsupported");
  if (typeof e.iv !== "string" || !e.iv || typeof e.tag !== "string" || !e.tag || typeof e.ciphertext !== "string" || !e.ciphertext) {
    throw new Error("Stored billing authorization is malformed");
  }
  const iv = Buffer.from(e.iv, "base64");
  const tag = Buffer.from(e.tag, "base64");
  const ciphertext = Buffer.from(e.ciphertext, "base64");
  if (iv.length !== 12 || tag.length !== 16 || iv.toString("base64") !== e.iv || tag.toString("base64") !== e.tag || ciphertext.toString("base64") !== e.ciphertext) {
    throw new Error("Stored billing authorization encoding is invalid");
  }
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(AAD);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  } catch {
    throw new Error("Stored billing authorization failed authentication");
  }
}
