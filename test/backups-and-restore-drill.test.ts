/**
 * Items 7–8: backups protect customer documents, not just credentials; and a
 * restored environment must not send mail or start a charge.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { openDb } from "../src/db/db";
import { Repo } from "../src/db/repo";
import { seedDefaults } from "../src/db/seed";
import {
  BackupCryptoError,
  decryptBackupFile,
  encryptBackupFile,
  isEncryptedBackup,
} from "../src/db/backupCrypto";
import { alertBackupFailure } from "../src/db/backupAlerts";
import { beginBillingCheckout, runBillingSweep } from "../src/billing/service";
import { BillingRepository } from "../src/db/billing";
import { createApp } from "../src/web/server";
import { MockSender, MockVisionAdapter, type PipelineContext } from "../src/pipeline/adapters";
import { makeHeuristicWatcher } from "../src/watcher";
import type { Server } from "http";

const KEY = Buffer.alloc(32, 9).toString("base64");
let dir = "";

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "paa-backup-"));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  delete process.env.RESTORE_DRILL;
  vi.unstubAllGlobals();
});

describe("encrypted backups", () => {
  it("round-trips the whole database file and never leaves plaintext", async () => {
    const source = path.join(dir, "db.sqlite");
    const body = Buffer.from("SQLite format 3\0" + "customer documents".repeat(1000));
    fs.writeFileSync(source, body);
    const encrypted = path.join(dir, "db.sqlite.enc");

    await encryptBackupFile(source, encrypted, { BACKUP_ENCRYPTION_KEY: KEY } as NodeJS.ProcessEnv);
    expect(isEncryptedBackup(encrypted)).toBe(true);
    const ciphertext = fs.readFileSync(encrypted);
    expect(ciphertext.includes(Buffer.from("customer documents"))).toBe(false);
    // Ciphertext carries no plaintext header beyond our own marker.
    expect(ciphertext.subarray(0, 13).toString("utf8")).toBe("PAA-BACKUP-v1");

    const restored = path.join(dir, "restored.sqlite");
    await decryptBackupFile(encrypted, restored, { BACKUP_ENCRYPTION_KEY: KEY } as NodeJS.ProcessEnv);
    expect(fs.readFileSync(restored).equals(body)).toBe(true);
    expect(fs.statSync(restored).mode & 0o077).toBe(0);
  });

  it("refuses to write without a key rather than defaulting to plaintext", async () => {
    const source = path.join(dir, "db.sqlite");
    fs.writeFileSync(source, "data");
    await expect(encryptBackupFile(source, path.join(dir, "x.enc"), {} as NodeJS.ProcessEnv))
      .rejects.toBeInstanceOf(BackupCryptoError);
  });

  it("a wrong key and a tampered file both fail loudly", async () => {
    const source = path.join(dir, "db.sqlite");
    fs.writeFileSync(source, "data".repeat(100));
    const encrypted = path.join(dir, "db.sqlite.enc");
    await encryptBackupFile(source, encrypted, { BACKUP_ENCRYPTION_KEY: KEY } as NodeJS.ProcessEnv);

    await expect(decryptBackupFile(encrypted, path.join(dir, "a"), {
      BACKUP_ENCRYPTION_KEY: Buffer.alloc(32, 4).toString("base64"),
    } as NodeJS.ProcessEnv)).rejects.toThrow(/different BACKUP_ENCRYPTION_KEY/);

    const bytes = fs.readFileSync(encrypted);
    bytes[bytes.length - 1] ^= 0xff;
    const tampered = path.join(dir, "tampered.enc");
    fs.writeFileSync(tampered, bytes);
    await expect(decryptBackupFile(tampered, path.join(dir, "b"), {
      BACKUP_ENCRYPTION_KEY: KEY,
    } as NodeJS.ProcessEnv)).rejects.toThrow(/failed authentication/);
  });

  it("a failed backup writes an alert line", () => {
    const log = path.join(dir, "backup-alerts.log");
    alertBackupFailure("disk full", log);
    expect(fs.readFileSync(log, "utf8")).toContain("disk full");
  });
});

describe("a restored environment cannot send or charge", () => {
  let repo: Repo;
  let server: Server | undefined;

  beforeEach(() => {
    process.env.RESTORE_DRILL = "1";
    repo = new Repo(openDb(":memory:"));
    seedDefaults(repo);
    repo.createOrganization({ name: "Restored Cooperative", refPrefix: "RES" });
  });

  afterEach(() => {
    server?.close();
    server = undefined;
  });

  it("billing checkout refuses to start", async () => {
    await expect(beginBillingCheckout({
      repo, organizationId: 1, purpose: "card_setup", email: "billing@example.test", consented: true,
    })).rejects.toThrow(/restore drill/i);
  });

  it("the billing sweep makes no provider call", async () => {
    process.env.PAYSTACK_SECRET_KEY = "sk_test_fake";
    process.env.BILLING_ENCRYPTION_KEY = Buffer.alloc(32, 3).toString("base64");
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const billing = new BillingRepository(repo.db);
    expect(billing.get(1)).toBeTruthy();
    await runBillingSweep(repo);
    expect(fetchSpy).not.toHaveBeenCalled();
    delete process.env.PAYSTACK_SECRET_KEY;
    delete process.env.BILLING_ENCRYPTION_KEY;
  });

  it("the Paystack webhook answers 503 instead of settling anything", async () => {
    const ctx: PipelineContext = { repo, adapters: { vision: new MockVisionAdapter(), watcher: makeHeuristicWatcher(), sender: new MockSender() } };
    const app = createApp({ repo, ctx });
    await new Promise<void>((resolve) => { server = app.listen(0, "127.0.0.1", () => resolve()); });
    const base = `http://127.0.0.1:${(server!.address() as { port: number }).port}`;
    const res = await fetch(`${base}/billing/paystack/webhook`, {
      method: "POST", headers: { "content-type": "application/json" }, body: "{}", redirect: "manual",
    });
    expect(res.status).toBe(503);
  });
});
