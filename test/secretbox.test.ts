/**
 * Integration credentials at rest.
 *
 * The failure this pins: a database dump (or a backup, or a support export)
 * must not hand anyone a working mailbox token. Values are AES-256-GCM,
 * versioned, key-identified, and the module refuses to write plaintext or to
 * silently read a legacy value.
 */
import { describe, expect, it } from "vitest";
import {
  SecretBoxError,
  decryptSecret,
  encryptSecret,
  isEncryptedSecret,
  secretsEncryptionAvailable,
} from "../src/util/secretbox";
import { openDb } from "../src/db/db";
import { Repo } from "../src/db/repo";
import { seedDefaults } from "../src/db/seed";

const KEY_A = Buffer.alloc(32, 1).toString("base64");
const KEY_B = Buffer.alloc(32, 2).toString("base64");

describe("versioned secret box", () => {
  it("round-trips a secret and never stores it in plaintext", () => {
    const stored = encryptSecret("1//refresh-token-value", { SECRETS_ENCRYPTION_KEY: KEY_A } as NodeJS.ProcessEnv);
    expect(isEncryptedSecret(stored)).toBe(true);
    expect(stored.startsWith("v1.")).toBe(true);
    expect(stored).not.toContain("refresh-token-value");
    expect(decryptSecret(stored, { SECRETS_ENCRYPTION_KEY: KEY_A } as NodeJS.ProcessEnv)).toBe("1//refresh-token-value");
  });

  it("uses a fresh nonce per write, so equal secrets look different", () => {
    const env = { SECRETS_ENCRYPTION_KEY: KEY_A } as NodeJS.ProcessEnv;
    const a = encryptSecret("same-value", env);
    const b = encryptSecret("same-value", env);
    expect(a).not.toBe(b);
    expect(decryptSecret(a, env)).toBe(decryptSecret(b, env));
  });

  it("refuses to write without a key instead of falling back to plaintext", () => {
    expect(() => encryptSecret("x", {} as NodeJS.ProcessEnv)).toThrow(SecretBoxError);
    expect(secretsEncryptionAvailable({} as NodeJS.ProcessEnv)).toBe(false);
  });

  it("rejects a malformed key", () => {
    expect(() => encryptSecret("x", { SECRETS_ENCRYPTION_KEY: "too-short" } as NodeJS.ProcessEnv)).toThrow(/32 bytes/);
  });

  it("detects the wrong key by its id before attempting to decrypt", () => {
    const stored = encryptSecret("value", { SECRETS_ENCRYPTION_KEY: KEY_A } as NodeJS.ProcessEnv);
    expect(() => decryptSecret(stored, { SECRETS_ENCRYPTION_KEY: KEY_B } as NodeJS.ProcessEnv))
      .toThrow(/different SECRETS_ENCRYPTION_KEY/);
  });

  it("rejects a tampered ciphertext (authentication, not just decryption)", () => {
    const stored = encryptSecret("value", { SECRETS_ENCRYPTION_KEY: KEY_A } as NodeJS.ProcessEnv);
    const parts = stored.split(".");
    const bytes = Buffer.from(parts[2], "base64url");
    bytes[bytes.length - 1] ^= 0xff;
    const tampered = `${parts[0]}.${parts[1]}.${bytes.toString("base64url")}`;
    expect(() => decryptSecret(tampered, { SECRETS_ENCRYPTION_KEY: KEY_A } as NodeJS.ProcessEnv)).toThrow(SecretBoxError);
  });

  it("refuses a legacy plaintext value (migration must be explicit)", () => {
    expect(isEncryptedSecret("GOCSPX-plain")).toBe(false);
    expect(() => decryptSecret("GOCSPX-plain", { SECRETS_ENCRYPTION_KEY: KEY_A } as NodeJS.ProcessEnv))
      .toThrow(/not in the encrypted v1 format/);
  });

  it("truncated payloads are rejected loudly", () => {
    expect(() => decryptSecret("v1.00000000.AAAA", { SECRETS_ENCRYPTION_KEY: KEY_A } as NodeJS.ProcessEnv))
      .toThrow(SecretBoxError);
  });
});

describe("connection storage", () => {
  it("stores client secret and refresh token encrypted, and reads them back", () => {
    const repo = new Repo(openDb(":memory:"));
    seedDefaults(repo);
    repo.createOrganization({ name: "Example", refPrefix: "ORG" });
    repo.saveGmailConnection(1, {
      address: "intake@example.org", clientId: "cid", clientSecret: "GOCSPX-secret", refreshToken: "1//token",
    });
    const raw = repo.db.prepare(
      "SELECT client_secret, refresh_token FROM organization_integrations WHERE organization_id = 1 AND provider = 'gmail'"
    ).get() as { client_secret: string; refresh_token: string };
    expect(raw.client_secret).not.toContain("GOCSPX-secret");
    expect(raw.refresh_token).not.toContain("1//token");
    expect(isEncryptedSecret(raw.client_secret)).toBe(true);
    expect(isEncryptedSecret(raw.refresh_token)).toBe(true);
    // The API decrypts for use…
    expect(repo.getGmailConnection(1)?.refreshToken).toBe("1//token");
    // …and the status surface never carries the value at all.
    expect(JSON.stringify(repo.gmailConnectionStatus(1))).not.toContain("GOCSPX-secret");
    expect(JSON.stringify(repo.gmailConnectionStatus(1))).not.toContain("1//token");
  });

  it("omitting a secret keeps the stored one (write-only UI)", () => {
    const repo = new Repo(openDb(":memory:"));
    seedDefaults(repo);
    repo.createOrganization({ name: "Example", refPrefix: "ORG" });
    repo.saveGmailConnection(1, { address: "a@example.org", clientId: "cid", clientSecret: "s", refreshToken: "r" });
    repo.saveGmailConnection(1, { address: "b@example.org", clientId: "cid2" });
    const stored = repo.getGmailConnection(1)!;
    expect(stored.address).toBe("b@example.org");
    expect(stored.clientSecret).toBe("s");
    expect(stored.refreshToken).toBe("r");
  });

  it("disconnecting destroys the credentials but keeps the address", () => {
    const repo = new Repo(openDb(":memory:"));
    seedDefaults(repo);
    repo.createOrganization({ name: "Example", refPrefix: "ORG" });
    repo.saveGmailConnection(1, { address: "a@example.org", clientId: "cid", clientSecret: "s", refreshToken: "r" });
    repo.clearGmailConnection(1);
    const stored = repo.getGmailConnection(1)!;
    expect(stored.address).toBe("a@example.org");
    expect(stored.clientSecret).toBe("");
    expect(stored.refreshToken).toBe("");
    expect(repo.gmailConnectionStatus(1)?.disabled).toBe(true);
  });
});
