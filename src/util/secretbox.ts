/**
 * Versioned, authenticated encryption for small secrets at rest (integration
 * credentials: Gmail client secrets and refresh tokens).
 *
 * Why a new primitive instead of reusing billing/crypto.ts: that module's
 * format has no version marker, so a key or algorithm change could not be
 * rolled out without guessing. Secrets written here always carry an explicit
 * version prefix and a key identifier, and every value is authenticated
 * (AES-256-GCM), so a tampered row is a loud error rather than a garbage token.
 *
 * Format:  v1.<keyId>.<base64url(nonce || ciphertext || tag)>
 *   - v1        format version (algorithm + layout)
 *   - keyId     8 hex chars of SHA-256(key): detects "wrong key" immediately
 *   - nonce     12 random bytes, unique per write
 *   - tag       16-byte GCM authentication tag
 *
 * The key lives OUTSIDE the database: `SECRETS_ENCRYPTION_KEY`, 32 bytes as
 * base64 or 64 hex characters. Losing it loses every stored integration
 * credential (customers reconnect); it never exposes customer documents, which
 * are not encrypted by this module at all.
 */
import * as crypto from "crypto";

const VERSION = "v1";
const ALGORITHM = "aes-256-gcm";
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

export class SecretBoxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SecretBoxError";
  }
}

/** The configured key, or null when the deployment has not set one. */
export function secretsKey(env: NodeJS.ProcessEnv = process.env): Buffer | null {
  const raw = (env.SECRETS_ENCRYPTION_KEY ?? "").trim();
  if (!raw) return null;
  let key: Buffer;
  if (/^[0-9a-fA-F]{64}$/.test(raw)) key = Buffer.from(raw, "hex");
  else {
    try {
      key = Buffer.from(raw, "base64");
    } catch {
      throw new SecretBoxError("SECRETS_ENCRYPTION_KEY is not valid base64 or 64 hex characters");
    }
    if (key.length !== 32) throw new SecretBoxError("SECRETS_ENCRYPTION_KEY must decode to exactly 32 bytes");
  }
  if (key.length !== 32) throw new SecretBoxError("SECRETS_ENCRYPTION_KEY must be 32 bytes");
  return key;
}

/** Has this deployment configured a secrets key at all? */
export function secretsEncryptionAvailable(env: NodeJS.ProcessEnv = process.env): boolean {
  try {
    return secretsKey(env) !== null;
  } catch {
    return false;
  }
}

function keyId(key: Buffer): string {
  return crypto.createHash("sha256").update(key).digest("hex").slice(0, 8);
}

export function isEncryptedSecret(value: string | null | undefined): boolean {
  return typeof value === "string" && /^v1\.[0-9a-f]{8}\.[A-Za-z0-9_-]+$/.test(value);
}

/** Encrypt one secret. Throws when no key is configured: storing a credential
 *  in plaintext because the key is missing is exactly the failure this module
 *  exists to prevent. */
export function encryptSecret(plaintext: string, env: NodeJS.ProcessEnv = process.env): string {
  const key = secretsKey(env);
  if (!key) {
    throw new SecretBoxError(
      "SECRETS_ENCRYPTION_KEY is not set: integration credentials cannot be stored encrypted. " +
      "Set it (openssl rand -base64 32) before connecting a mailbox."
    );
  }
  if (plaintext === "") throw new SecretBoxError("Refusing to encrypt an empty secret");
  const nonce = crypto.randomBytes(NONCE_BYTES);
  const cipher = crypto.createCipheriv(ALGORITHM, key, nonce);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  const payload = Buffer.concat([nonce, ciphertext, tag]).toString("base64url");
  return `${VERSION}.${keyId(key)}.${payload}`;
}

/**
 * Decrypt one secret. A legacy plaintext value (written before encryption
 * existed) is refused here — callers migrate it explicitly with
 * `npm run secrets:encrypt`, so a silent downgrade path cannot survive.
 */
export function decryptSecret(stored: string, env: NodeJS.ProcessEnv = process.env): string {
  if (!isEncryptedSecret(stored)) {
    throw new SecretBoxError("Stored secret is not in the encrypted v1 format — migrate it with `npm run secrets:encrypt`");
  }
  const parts = stored.split(".");
  if (parts.length !== 3 || parts[0] !== VERSION) throw new SecretBoxError("Unsupported secret format version");
  const key = secretsKey(env);
  if (!key) throw new SecretBoxError("SECRETS_ENCRYPTION_KEY is not set: stored credentials cannot be decrypted");
  if (parts[1] !== keyId(key)) {
    throw new SecretBoxError("Stored secret was encrypted with a different SECRETS_ENCRYPTION_KEY");
  }
  let payload: Buffer;
  try {
    payload = Buffer.from(parts[2], "base64url");
  } catch {
    throw new SecretBoxError("Stored secret payload is not valid base64url");
  }
  if (payload.length <= NONCE_BYTES + TAG_BYTES) throw new SecretBoxError("Stored secret payload is truncated");
  const nonce = payload.subarray(0, NONCE_BYTES);
  const tag = payload.subarray(payload.length - TAG_BYTES);
  const ciphertext = payload.subarray(NONCE_BYTES, payload.length - TAG_BYTES);
  const decipher = crypto.createDecipheriv(ALGORITHM, key, nonce);
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  } catch {
    throw new SecretBoxError("Stored secret failed authentication (tampered or wrong key)");
  }
}
