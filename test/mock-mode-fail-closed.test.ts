/**
 * Regression test for PR #38 (72a2413): mock mode must fail closed in
 * `src/cli/serve.ts` and `src/cli/ingest.ts`.
 *
 * Pre-PR#38 behavior when a complete saved mailbox connection existed in the DB
 * and `MODE` was unset (mock):
 *   - `src/cli/serve.ts` constructed `GmailSender`, left `pollAll` unguarded,
 *     logged `"serve: 1 mailbox connection(s) will be polled: #1 (...)"` on
 *     listen, and immediately executed `await guardedPoll()` after listen —
 *     attempting an OAuth token exchange / Gmail sync and recording
 *     `last_sync_attempt_at` (and `mail_sync_failed` in `audit_log`).
 *   - `src/cli/ingest.ts` had no `cfg.mode !== "live"` check, opened the DB,
 *     found the complete saved connection, and invoked `syncAllMailboxes`.
 *
 * This test spawns the real CLI entry points as child processes against a
 * throwaway SQLite DB seeded with one organization and a complete, encrypted
 * synthetic connection, with outbound `fetch`/`http`/`https` denied before
 * entry-point import. No real mailbox, provider, or network is touched.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDb } from "../src/db/db";
import { Repo } from "../src/db/repo";
import {
  connectionCredentials,
  connectionIsConnected,
  missingConnectionParts,
} from "../src/ingestion/connections";

const root = resolve(__dirname, "..");
const serveEntry = join(root, "src/cli/serve.ts");
const ingestEntry = join(root, "src/cli/ingest.ts");

const encryptionKey = Buffer.alloc(32, 7).toString("base64");
const fakeAddress = "intake@example.test";
const fakeClientId = "synthetic-client-id.apps.googleusercontent.invalid";
const fakeClientSecret = "synthetic-client-secret-not-real";
const fakeRefreshToken = "1//synthetic-refresh-token-not-real";

const mockModeDisabledLine =
  "serve: mock mode — outbound mail is recorded only; mailbox polling, sync, backfill and connection tests are disabled.";
const ingestDisabledError = "Mock mode: ingestion is disabled";
const outboundAttemptMarker = "test:outbound-network-attempt";
const oauthOrSyncFailurePattern =
  /oauth2|token|sync failed|mail_sync_failed|authorization revoked|invalid_grant|invalid_client|mailbox connection\(s\) failed/i;

// Deny outbound fetch and http/https client requests before importing the CLI
// so any regression attempting OAuth token exchange or Gmail API polling fails
// loudly and deterministically without reaching the network. `http.createServer`
// (used by `app.listen`) is unaffected.
const networkGuardProbe = `data:text/javascript,${encodeURIComponent(`
  import http from "node:http";
  import https from "node:https";
  import { syncBuiltinESMExports } from "node:module";
  const marker = ${JSON.stringify(outboundAttemptMarker)};
  const deny = (kind, target) => {
    const message = marker + " " + kind + " " + String(target ?? "");
    console.error(message);
    throw new Error(message);
  };
  globalThis.fetch = async (input) => deny("fetch", typeof input === "string" ? input : input?.url);
  const describe = (args) => {
    const first = args[0];
    if (typeof first === "string" || first instanceof URL) return String(first);
    if (first && typeof first === "object") {
      return (first.protocol ?? "") + "//" + (first.hostname ?? first.host ?? "") + (first.path ?? "");
    }
    return "";
  };
  http.request = (...args) => deny("http.request", describe(args));
  http.get = (...args) => deny("http.get", describe(args));
  https.request = (...args) => deny("https.request", describe(args));
  https.get = (...args) => deny("https.get", describe(args));
  syncBuiltinESMExports();
`)}`;

const strippedEnvKeys = [
  "MODE",
  "GMAIL_ADDRESS",
  "GMAIL_OAUTH_CLIENT_ID",
  "GMAIL_OAUTH_CLIENT_SECRET",
  "GMAIL_OAUTH_REFRESH_TOKEN",
  "GMAIL_LABEL",
  "GOOGLE_CLIENT_ID",
  "GOOGLE_CLIENT_SECRET",
  "RESTORE_DRILL",
  "BILLING_ENFORCEMENT",
  "PAYSTACK_SECRET_KEY",
  "AI_RUNTIME_POLICY_JSON",
  "SEED_DEMO_ORG",
  "SEED_DEMO_CLEARING",
] as const;

interface Exit {
  code: number | null;
  signal: NodeJS.Signals | null;
  error?: Error;
}

interface CliChild {
  child: ChildProcess;
  readonly output: string;
  exited: Promise<Exit>;
}

let dir: string;
let dbPath: string;
let children: CliChild[];

function freePort(): Promise<number> {
  return new Promise((done, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as net.AddressInfo).port;
      srv.close(() => done(port));
    });
  });
}

function seedCompleteConnection(): number {
  const repo = new Repo(openDb(dbPath));
  try {
    const org = repo.createOrganization({ name: "Mock fail-closed fixture" });
    expect(org.id).toBe(1);
    repo.saveMailConnection(org.id, {
      address: fakeAddress,
      clientId: fakeClientId,
      clientSecret: fakeClientSecret,
      refreshToken: fakeRefreshToken,
      lifecycleState: "connected",
      grantedScopes: "https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send",
      verifiedAt: "2026-12-16T00:00:00.000Z",
    });
    return org.id;
  } finally {
    repo.db.close();
  }
}

function inspectConnection(organizationId: number) {
  const repo = new Repo(openDb(dbPath));
  try {
    const connection = repo.getMailConnection(organizationId);
    const raw = repo.db
      .prepare("SELECT client_secret, refresh_token FROM organization_mail_connections WHERE organization_id = ?")
      .get(organizationId) as { client_secret: string; refresh_token: string } | undefined;
    const pollableCount = repo
      .listMailConnections()
      .filter((c) => c.refresh_token.trim() && c.address.trim()).length;
    const syncFailedAudits = repo.db
      .prepare("SELECT COUNT(*) AS n FROM audit_log WHERE event = 'mail_sync_failed'")
      .get() as { n: number };
    return { connection, raw, pollableCount, syncFailedAudits: syncFailedAudits.n };
  } finally {
    repo.db.close();
  }
}

// Negative control proving the fixture really is complete, sealed, and would
// satisfy the live-mode polling predicates in both `serve.ts` and `ingest.ts`.
// This guarantees the assertions below fail on pre-PR#38 code rather than
// passing trivially on an empty or incomplete connection row.
function assertSeededConnectionComplete(organizationId: number): void {
  const { connection, raw, pollableCount, syncFailedAudits } = inspectConnection(organizationId);
  expect(connection).not.toBeNull();
  expect(connection!.lifecycle_state).toBe("connected");
  expect(connection!.disabled).toBe("");
  expect(missingConnectionParts(connection)).toEqual([]);
  expect(connectionCredentials(connection)).toEqual({
    address: fakeAddress,
    clientId: fakeClientId,
    clientSecret: fakeClientSecret,
    refreshToken: fakeRefreshToken,
  });
  expect(connectionIsConnected(connection)).toBe(true);
  expect(pollableCount).toBe(1);
  // Secrets were genuinely sealed at rest with the throwaway key.
  expect(raw?.client_secret).not.toBe(fakeClientSecret);
  expect(raw?.refresh_token).not.toBe(fakeRefreshToken);
  expect(connection!.last_sync_attempt_at).toBeNull();
  expect(connection!.last_sync_at).toBeNull();
  expect(connection!.last_sync_success_at).toBeNull();
  expect(connection!.last_sync_error).toBe("");
  expect(connection!.last_sync_error_at).toBeNull();
  expect(syncFailedAudits).toBe(0);
}

function assertNoSyncAttemptRecorded(organizationId: number): void {
  const { connection, syncFailedAudits } = inspectConnection(organizationId);
  expect(connection).not.toBeNull();
  expect(connection!.lifecycle_state).toBe("connected");
  // Pre-PR#38 `serve.ts` ran `guardedPoll()` at boot and pre-PR#38 `ingest.ts`
  // ran `syncAllMailboxes()`, both calling `recordMailSync()` on OAuth/network
  // failure and populating `last_sync_attempt_at`, `last_sync_error`, and
  // `audit_log` (`mail_sync_failed`).
  expect(connection!.last_sync_attempt_at).toBeNull();
  expect(connection!.last_sync_at).toBeNull();
  expect(connection!.last_sync_success_at).toBeNull();
  expect(connection!.last_sync_error).toBe("");
  expect(connection!.last_sync_error_at).toBeNull();
  expect(syncFailedAudits).toBe(0);
}

function buildChildEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of strippedEnvKeys) delete env[key];
  Object.assign(env, {
    DB_PATH: dbPath,
    LOG_TO_FILE: "0",
    LOG_LEVEL: "info",
    SECRETS_ENCRYPTION_KEY: encryptionKey,
    ...extra,
  });
  return env;
}

function spawnCli(entry: string, extraEnv: NodeJS.ProcessEnv = {}): CliChild {
  // Direct Node with `--import tsx` matches test/ai-worker-liveness.test.ts so
  // SIGTERM goes straight to the CLI process with no wrapper shell in between.
  const child = spawn(process.execPath, ["--import", "tsx", "--import", networkGuardProbe, entry], {
    cwd: root,
    env: buildChildEnv(extraEnv),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout!.on("data", (chunk: Buffer) => { output += chunk.toString(); });
  child.stderr!.on("data", (chunk: Buffer) => { output += chunk.toString(); });
  const exited = new Promise<Exit>((done) => {
    child.once("error", (error) => done({ code: null, signal: null, error }));
    child.once("close", (code, signal) => done({ code, signal }));
  });
  const handle: CliChild = { child, get output() { return output; }, exited };
  children.push(handle);
  return handle;
}

async function waitFor(proc: CliChild, condition: () => boolean, description: string, timeoutMs = 30_000): Promise<void> {
  const started = Date.now();
  while (!condition()) {
    if (proc.child.exitCode !== null || proc.child.signalCode !== null || Date.now() - started >= timeoutMs) {
      throw new Error(`process did not ${description} (code=${proc.child.exitCode}, signal=${proc.child.signalCode}):\n${proc.output}`);
    }
    await sleep(25);
  }
}

async function waitForExit(proc: CliChild, timeoutMs = 10_000): Promise<Exit> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      proc.exited,
      new Promise<Exit>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`process did not exit within ${timeoutMs}ms:\n${proc.output}`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

beforeEach(() => {
  vi.stubEnv("SECRETS_ENCRYPTION_KEY", encryptionKey);
  dir = mkdtempSync(join(tmpdir(), "aa-mock-fail-closed-"));
  dbPath = join(dir, "email-sorter.sqlite");
  children = [];
});

afterEach(async () => {
  for (const proc of children) {
    if (proc.child.exitCode === null && proc.child.signalCode === null) proc.child.kill("SIGKILL");
    await proc.exited;
  }
  rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

describe("mock mode fails closed with a complete saved mailbox connection", () => {
  it("negative control: seeded saved connection is complete, sealed, and pollable", () => {
    const orgId = seedCompleteConnection();
    assertSeededConnectionComplete(orgId);
  });

  it("serve with MODE unset logs mock-mode disabled, skips polling/OAuth, leaves last_sync_attempt_at NULL, and exits cleanly on SIGTERM", async () => {
    const orgId = seedCompleteConnection();
    assertSeededConnectionComplete(orgId);
    const port = await freePort();

    const serveEnv = buildChildEnv({ PORT: String(port) });
    expect("MODE" in serveEnv).toBe(false);
    const server = spawnCli(serveEntry, { PORT: String(port) });

    // Pre-PR#38 `serve.ts` ran `await guardedPoll()` immediately after listen().
    await waitFor(server, () => server.output.includes("listening on"), "reach listening");
    await sleep(1_500);

    // Guards `serve.ts` listen banner: pre-PR#38 logged
    // `serve: 1 mailbox connection(s) will be polled: #1 (...)` whenever a
    // complete saved connection existed, even with MODE unset.
    expect(server.output).toContain(mockModeDisabledLine);
    expect(server.output).not.toContain("will be polled");

    // Guards `serve.ts` startup `guardedPoll()` and `pollAll`: pre-PR#38
    // invoked `syncAllMailboxes()` immediately on boot, triggering an OAuth
    // token request and logging sync failure.
    expect(server.output).not.toContain(outboundAttemptMarker);
    expect(server.output).not.toMatch(oauthOrSyncFailurePattern);
    expect(server.output).not.toContain(fakeClientSecret);
    expect(server.output).not.toContain(fakeRefreshToken);

    // Guards `organization_mail_connections.last_sync_attempt_at` remaining NULL
    // after the post-listen grace period (pre-PR#38 called `recordMailSync()`).
    assertNoSyncAttemptRecorded(orgId);

    expect(server.child.exitCode).toBeNull();
    expect(server.child.signalCode).toBeNull();
    expect(server.child.kill("SIGTERM")).toBe(true);
    expect(await waitForExit(server, 10_000)).toEqual({ code: 0, signal: null });
    expect(server.output).toContain("serve: SIGTERM received — draining");
    expect(server.output).toContain("serve: stopped cleanly");

    // Confirm nothing fired during graceful shutdown either.
    assertNoSyncAttemptRecorded(orgId);
  });

  it.each([
    { label: "with MODE unset", extraEnv: {} as NodeJS.ProcessEnv },
    { label: "with MODE=mock", extraEnv: { MODE: "mock" } as NodeJS.ProcessEnv },
  ])("ingest CLI $label exits non-zero promptly with disabled error and records no sync attempt", async ({ extraEnv }) => {
    const orgId = seedCompleteConnection();
    assertSeededConnectionComplete(orgId);

    // Pre-PR#38 `ingest.ts` had no `cfg.mode !== "live"` guard: it opened the
    // DB, saw the complete saved connection, and invoked `syncAllMailboxes()`.
    const ingest = spawnCli(ingestEntry, extraEnv);
    const exit = await waitForExit(ingest, 10_000);

    expect(exit.signal).toBeNull();
    expect(exit.code).not.toBe(0);
    expect(ingest.output).toContain(ingestDisabledError);
    expect(ingest.output).not.toContain("pass starting");
    expect(ingest.output).not.toContain("will be polled");
    expect(ingest.output).not.toContain(outboundAttemptMarker);
    expect(ingest.output).not.toMatch(oauthOrSyncFailurePattern);
    expect(ingest.output).not.toContain(fakeClientSecret);
    expect(ingest.output).not.toContain(fakeRefreshToken);

    assertNoSyncAttemptRecorded(orgId);
  });
});
