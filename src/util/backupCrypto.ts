import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

const FORMAT = "project-aa-sqlite-backup";
const VERSION = 1;
const AAD = Buffer.from(`${FORMAT}:v${VERSION}`, "utf8");
const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

export interface BackupFileManifest {
  format: typeof FORMAT;
  version: typeof VERSION;
  algorithm: "aes-256-gcm";
  nonce: string;
  tag: string;
  plaintext_sha256: string;
  ciphertext_sha256: string;
  plaintext_bytes: number;
  ciphertext_bytes: number;
}

export function parseBackupEncryptionKey(value: string | undefined): Buffer {
  const input = value?.trim();
  if (!input) throw new Error("BACKUP_ENCRYPTION_KEY is required; refusing plaintext database backups.");
  let key: Buffer;
  if (/^[0-9a-fA-F]{64}$/.test(input)) key = Buffer.from(input, "hex");
  else {
    key = Buffer.from(input, "base64");
    if (key.toString("base64") !== input) throw new Error("BACKUP_ENCRYPTION_KEY must be canonical base64 or 64 hex characters.");
  }
  if (key.length !== KEY_BYTES) throw new Error("BACKUP_ENCRYPTION_KEY must contain exactly 32 bytes.");
  return key;
}

function meter(onChunk: (chunk: Buffer) => void): Transform {
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      onChunk(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      callback(null, chunk);
    },
  });
}

function base64(value: string, length: number, label: string): Buffer {
  const decoded = Buffer.from(value, "base64");
  if (decoded.length !== length || decoded.toString("base64") !== value) throw new Error(`Backup manifest has an invalid ${label}.`);
  return decoded;
}

export async function encryptBackupFile(source: string, destination: string, key: Buffer): Promise<BackupFileManifest> {
  if (!Buffer.isBuffer(key) || key.length !== KEY_BYTES) throw new Error("Backup encryption requires a 32-byte key.");
  if (!fs.statSync(source).isFile()) throw new Error("Backup source is not a regular file.");
  if (fs.existsSync(destination)) throw new Error("Backup destination already exists; refusing to overwrite it.");
  fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
  const temporary = path.join(path.dirname(destination), `.${path.basename(destination)}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`);
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(AAD);
  const plainHash = createHash("sha256");
  const cipherHash = createHash("sha256");
  let plainBytes = 0;
  let cipherBytes = 0;
  try {
    await pipeline(
      fs.createReadStream(source),
      meter((chunk) => { plainHash.update(chunk); plainBytes += chunk.length; }),
      cipher,
      meter((chunk) => { cipherHash.update(chunk); cipherBytes += chunk.length; }),
      fs.createWriteStream(temporary, { flags: "wx", mode: 0o600 }),
    );
    const tag = cipher.getAuthTag();
    fs.renameSync(temporary, destination);
    return {
      format: FORMAT,
      version: VERSION,
      algorithm: "aes-256-gcm",
      nonce: nonce.toString("base64"),
      tag: tag.toString("base64"),
      plaintext_sha256: plainHash.digest("hex"),
      ciphertext_sha256: cipherHash.digest("hex"),
      plaintext_bytes: plainBytes,
      ciphertext_bytes: cipherBytes,
    };
  } catch (error) {
    try { fs.unlinkSync(temporary); } catch { /* best effort */ }
    throw error;
  }
}

export async function decryptBackupFile(source: string, destination: string, manifest: BackupFileManifest, key: Buffer): Promise<void> {
  if (!Buffer.isBuffer(key) || key.length !== KEY_BYTES) throw new Error("Backup decryption requires a 32-byte key.");
  if (!manifest || manifest.format !== FORMAT || manifest.version !== VERSION || manifest.algorithm !== "aes-256-gcm") {
    throw new Error("Backup manifest format or version is unsupported.");
  }
  if (!/^[0-9a-f]{64}$/.test(manifest.plaintext_sha256) || !/^[0-9a-f]{64}$/.test(manifest.ciphertext_sha256) ||
      !Number.isSafeInteger(manifest.plaintext_bytes) || manifest.plaintext_bytes < 0 ||
      !Number.isSafeInteger(manifest.ciphertext_bytes) || manifest.ciphertext_bytes < 0) {
    throw new Error("Backup manifest integrity fields are invalid.");
  }
  const nonce = base64(manifest.nonce, NONCE_BYTES, "nonce");
  const tag = base64(manifest.tag, TAG_BYTES, "authentication tag");
  if (!fs.statSync(source).isFile()) throw new Error("Encrypted backup is not a regular file.");
  if (fs.existsSync(destination)) throw new Error("Restore destination already exists; refusing to overwrite it.");
  fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
  const temporary = path.join(path.dirname(destination), `.${path.basename(destination)}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`);
  const decipher = createDecipheriv("aes-256-gcm", key, nonce);
  decipher.setAAD(AAD);
  decipher.setAuthTag(tag);
  const cipherHash = createHash("sha256");
  const plainHash = createHash("sha256");
  let cipherBytes = 0;
  let plainBytes = 0;
  try {
    await pipeline(
      fs.createReadStream(source),
      meter((chunk) => { cipherHash.update(chunk); cipherBytes += chunk.length; }),
      decipher,
      meter((chunk) => { plainHash.update(chunk); plainBytes += chunk.length; }),
      fs.createWriteStream(temporary, { flags: "wx", mode: 0o600 }),
    );
    if (cipherHash.digest("hex") !== manifest.ciphertext_sha256 || plainHash.digest("hex") !== manifest.plaintext_sha256 ||
        cipherBytes !== manifest.ciphertext_bytes || plainBytes !== manifest.plaintext_bytes) {
      throw new Error("Encrypted backup integrity check failed.");
    }
    fs.renameSync(temporary, destination);
  } catch (error) {
    try { fs.unlinkSync(temporary); } catch { /* best effort */ }
    throw error;
  }
}
