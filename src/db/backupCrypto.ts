/**
 * Encrypted database backups.
 *
 * Encrypting integration credentials (src/util/secretbox.ts) does NOT make a
 * backup harmless: the backup contains every customer document, every case and
 * every audit line. A stolen backup must be useless, so the whole SQLite file
 * is encrypted with a key that never lives in the database.
 *
 * Format (binary):
 *   "PAA-BACKUP-v1" \n "<8-hex keyId>" \n "<base64url nonce>" \n <ciphertext+tag>
 *
 * AES-256-GCM: the tag makes a truncated or tampered backup a loud failure
 * instead of a half-restored database. The key comes from
 * BACKUP_ENCRYPTION_KEY (32 bytes, base64 or 64 hex) and SHOULD be different
 * from SECRETS_ENCRYPTION_KEY so losing one does not lose the other.
 *
 * Note: the key must be stored OUTSIDE the backup destination. An encrypted
 * backup plus its key in the same bucket is a plaintext backup.
 */
import * as crypto from "crypto";
import * as fs from "fs";
import { pipeline } from "stream/promises";
import { createCipheriv, createDecipheriv } from "crypto";

const MAGIC = "PAA-BACKUP-v1";
const NONCE_BYTES = 12;

export class BackupCryptoError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BackupCryptoError";
  }
}

function parseKey(env: NodeJS.ProcessEnv): Buffer {
  const raw = (env.BACKUP_ENCRYPTION_KEY ?? "").trim();
  if (!raw) {
    throw new BackupCryptoError(
      "BACKUP_ENCRYPTION_KEY is not set. Generate one with `openssl rand -base64 32` and store it outside the backup destination.",
    );
  }
  let key: Buffer;
  if (/^[0-9a-fA-F]{64}$/.test(raw)) key = Buffer.from(raw, "hex");
  else {
    key = Buffer.from(raw, "base64");
    if (key.length !== 32) throw new BackupCryptoError("BACKUP_ENCRYPTION_KEY must decode to exactly 32 bytes (base64 or 64 hex)");
  }
  if (key.length !== 32) throw new BackupCryptoError("BACKUP_ENCRYPTION_KEY must be 32 bytes");
  return key;
}

function keyId(key: Buffer): string {
  return crypto.createHash("sha256").update(key).digest("hex").slice(0, 8);
}

export function isEncryptedBackup(file: string): boolean {
  try {
    const fd = fs.openSync(file, "r");
    const buffer = Buffer.alloc(MAGIC.length + 1);
    const read = fs.readSync(fd, buffer, 0, buffer.length, 0);
    fs.closeSync(fd);
    return read >= MAGIC.length && buffer.subarray(0, MAGIC.length).toString("utf8") === MAGIC;
  } catch {
    return false;
  }
}

export async function encryptBackupFile(source: string, destination: string, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const key = parseKey(env);
  const nonce = crypto.randomBytes(NONCE_BYTES);
  const header = `${MAGIC}\n${keyId(key)}\n${nonce.toString("base64url")}\n`;
  const out = fs.createWriteStream(destination, { mode: 0o600 });
  out.write(header);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  await pipeline(fs.createReadStream(source), cipher, out, { end: false });
  // The GCM tag is only available after the stream is finished.
  out.end(cipher.getAuthTag());
  await new Promise<void>((resolve, reject) => {
    out.on("finish", resolve);
    out.on("error", reject);
  });
  fs.chmodSync(destination, 0o600);
}

export async function decryptBackupFile(source: string, destination: string, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const key = parseKey(env);
  const data = fs.readFileSync(source);
  const firstNewline = data.indexOf(0x0a);
  const secondNewline = data.indexOf(0x0a, firstNewline + 1);
  const thirdNewline = data.indexOf(0x0a, secondNewline + 1);
  if (firstNewline < 0 || secondNewline < 0 || thirdNewline < 0) throw new BackupCryptoError("Backup file header is truncated");
  if (data.subarray(0, firstNewline).toString("utf8") !== MAGIC) throw new BackupCryptoError("Not a PAA encrypted backup");
  const storedKeyId = data.subarray(firstNewline + 1, secondNewline).toString("utf8");
  if (storedKeyId !== keyId(key)) throw new BackupCryptoError("Backup was encrypted with a different BACKUP_ENCRYPTION_KEY");
  const nonce = Buffer.from(data.subarray(secondNewline + 1, thirdNewline).toString("utf8"), "base64url");
  if (nonce.length !== NONCE_BYTES) throw new BackupCryptoError("Backup nonce is malformed");
  const payload = data.subarray(thirdNewline + 1);
  if (payload.length <= 16) throw new BackupCryptoError("Backup payload is truncated");
  const ciphertext = payload.subarray(0, payload.length - 16);
  const tag = payload.subarray(payload.length - 16);
  const decipher = createDecipheriv("aes-256-gcm", key, nonce);
  decipher.setAuthTag(tag);
  let plaintext: Buffer;
  try {
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new BackupCryptoError("Backup failed authentication — wrong key or tampered file");
  }
  fs.writeFileSync(destination, plaintext, { mode: 0o600 });
  fs.chmodSync(destination, 0o600);
}
