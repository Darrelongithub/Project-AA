/**
 * Versioned authenticated encryption for organization-owned Gmail refresh
 * tokens. AES-256-GCM with a key held OUTSIDE the database
 * (CONNECTION_ENCRYPTION_KEY, base64 32 bytes or 64 hex chars) and a key
 * id (`kid`) stored beside the ciphertext so rotation never needs a
 * schema change. Fail closed: without a valid key, tokens cannot be
 * stored or read — connections surface as `needs_reconnect`, never as
 * plaintext fallback.
 *
 * Rotation: set the new key, re-encrypt every row (decrypt with old,
 * encrypt with new), then retire the old key. Recovery: restore the key
 * from the secret manager; without it, affected connections must be
 * reconnected by their owners.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "crypto";

const AAD = Buffer.from("project-aa:gmail-connection:v1", "utf8");
const ENV_KEY = "CONNECTION_ENCRYPTION_KEY";

function keyFromEnvironment(): { key: Buffer; kid: string } {
  const value = process.env[ENV_KEY]?.trim();
  if (!value) {
    throw new Error(`${ENV_KEY} is not configured — Gmail connections cannot be stored securely. Set it to 32 random bytes (base64) or 64 hex characters, external to the database.`);
  }
  let key: Buffer;
  if (/^[0-9a-fA-F]{64}$/.test(value)) {
    key = Buffer.from(value, "hex");
  } else {
    key = Buffer.from(value, "base64");
    if (key.toString("base64") !== value) {
      throw new Error(`${ENV_KEY} must be canonical base64 for exactly 32 bytes, or 64 hex characters.`);
    }
  }
  if (key.length !== 32) {
    throw new Error(`${ENV_KEY} must decode to exactly 32 bytes.`);
  }
  const kid = createHash("sha256").update(key).digest("hex").slice(0, 16);
  return { key, kid };
}

export function connectionKeyId(): string {
  return keyFromEnvironment().kid;
}

export function encryptConnectionToken(plaintext: string): { ciphertext: string; kid: string } {
  const { key, kid } = keyFromEnvironment();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(AAD);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const envelope = JSON.stringify({
    v: 1, kid, iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"),
    ciphertext: ciphertext.toString("base64"),
  });
  return { ciphertext: envelope, kid };
}

export function decryptConnectionToken(envelopeText: string): string {
  const { key, kid } = keyFromEnvironment();
  let envelope: unknown;
  try { envelope = JSON.parse(envelopeText); } catch { throw new Error("Stored Gmail credential is malformed"); }
  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) throw new Error("Stored Gmail credential is malformed");
  const e = envelope as { v?: unknown; kid?: unknown; iv?: unknown; tag?: unknown; ciphertext?: unknown };
  if (e.v !== 1) throw new Error("Stored Gmail credential version is unsupported");
  if (typeof e.iv !== "string" || !e.iv || typeof e.tag !== "string" || !e.tag || typeof e.ciphertext !== "string" || !e.ciphertext) {
    throw new Error("Stored Gmail credential is malformed");
  }
  const iv = Buffer.from(e.iv, "base64");
  const tag = Buffer.from(e.tag, "base64");
  const ciphertext = Buffer.from(e.ciphertext, "base64");
  if (iv.length !== 12 || tag.length !== 16 || iv.toString("base64") !== e.iv || tag.toString("base64") !== e.tag || ciphertext.toString("base64") !== e.ciphertext) {
    throw new Error("Stored Gmail credential encoding is invalid");
  }
  // Key rotation: rows encrypted under a retired key fail closed here and
  // the connection surfaces as needs_reconnect (owner reconnects).
  if (typeof e.kid === "string" && e.kid !== kid) {
    throw new Error("Stored Gmail credential was encrypted under a different key — reconnect required");
  }
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(AAD);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  } catch {
    throw new Error("Stored Gmail credential failed authentication");
  }
}
