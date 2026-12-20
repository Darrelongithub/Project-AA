import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BACKUP_ALERT_OWNER_EMAIL,
  buildBackupFailureEmail,
  GMAIL_SEND_SCOPE,
  loadBackupAlertGmailCredentials,
  sendBackupFailureEmail,
} from "../src/ops/backupFailureEmail";
import {
  createPkceKeyPair,
  exchangeGmailAlertAuthorizationCode,
  GmailAlertAuthError,
  loadGmailAlertOAuthClientFile,
  parseGmailAlertCallback,
  runGmailAlertAuthorizationFlow,
} from "../src/ops/gmailBackupAlertAuth";

const CLIENT_SECRET = "synthetic-client-secret-DO-NOT-LOG";
const REFRESH_TOKEN = "synthetic-refresh-token-DO-NOT-LOG";
const ACCESS_TOKEN = "synthetic-access-token-DO-NOT-LOG";
const AUTH_CODE = "synthetic-authorization-code-DO-NOT-LOG";
const SECRETS = [CLIENT_SECRET, REFRESH_TOKEN, ACCESS_TOKEN, AUTH_CODE];

function modeOf(file: string): number {
  return fs.statSync(file).mode & 0o777;
}

describe("backup failure Gmail alert sender", () => {
  let dir: string;
  let credentialsFile: string;
  let stateFile: string;
  let logged: string[];
  let savedEnv: Record<string, string | undefined>;

  function writeCredentials(overrides: Record<string, unknown> = {}): string {
    fs.writeFileSync(
      credentialsFile,
      JSON.stringify({
        version: 1,
        client_id: "alert-client-id",
        client_secret: CLIENT_SECRET,
        refresh_token: REFRESH_TOKEN,
        scope: GMAIL_SEND_SCOPE,
        intended_account_email: BACKUP_ALERT_OWNER_EMAIL,
        ...overrides,
      }),
      { mode: 0o600 },
    );
    fs.chmodSync(credentialsFile, 0o600);
    return credentialsFile;
  }

  function decodeRaw(raw: string): string {
    return Buffer.from(raw.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
  }

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "backup-gmail-alert-"));
    credentialsFile = path.join(dir, "backup-alert-gmail.json");
    stateFile = path.join(dir, "state.json");
    logged = [];
    savedEnv = {
      BACKUP_ALERT_GMAIL_DRY_RUN: process.env.BACKUP_ALERT_GMAIL_DRY_RUN,
      BACKUP_ALERT_GMAIL_CREDENTIALS_FILE: process.env.BACKUP_ALERT_GMAIL_CREDENTIALS_FILE,
      BACKUP_ALERT_GMAIL_STATE_FILE: process.env.BACKUP_ALERT_GMAIL_STATE_FILE,
    };
    delete process.env.BACKUP_ALERT_GMAIL_DRY_RUN;
    delete process.env.BACKUP_ALERT_GMAIL_CREDENTIALS_FILE;
    delete process.env.BACKUP_ALERT_GMAIL_STATE_FILE;
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => logged.push(args.map(String).join(" ")));
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => logged.push(args.map(String).join(" ")));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("loads a private credential file only when the scope is exactly gmail.send", () => {
    writeCredentials();
    const credentials = loadBackupAlertGmailCredentials(credentialsFile);
    expect(credentials.scope).toBe(GMAIL_SEND_SCOPE);
    expect(credentials.intendedAccountEmail).toBe(BACKUP_ALERT_OWNER_EMAIL);

    writeCredentials({ scope: `${GMAIL_SEND_SCOPE} https://www.googleapis.com/auth/gmail.readonly` });
    expect(() => loadBackupAlertGmailCredentials(credentialsFile)).toThrow(/configuration is invalid/);
  });

  it("refuses a credential file with insecure permissions", async () => {
    writeCredentials();
    fs.chmodSync(credentialsFile, 0o644);
    const sendRaw = vi.fn(async () => ({ id: "unused" }));
    const result = await sendBackupFailureEmail({}, { credentialsFile, stateFile, sendRaw });
    expect(result).toEqual({ delivered: false, suppressed: false, reason: "insecure_credentials", attempts: 0 });
    expect(sendRaw).not.toHaveBeenCalled();
  });

  it("sends only to/from the fixed owner address with safe alert text", async () => {
    writeCredentials();
    let capturedRaw = "";
    const sendRaw = vi.fn(async (raw: string) => {
      capturedRaw = raw;
      return { id: "provider-message-123" };
    });

    const result = await sendBackupFailureEmail(
      {
        unit: "ars-backup.service",
        result: "exit-code",
        exitStatus: 1,
        invocationId: "12345678-1234-1234-1234-123456789abc",
        hostname: "staging-1",
      },
      { credentialsFile, stateFile, sendRaw, now: () => Date.parse("2026-12-20T00:00:00Z") },
    );

    expect(result).toEqual({ delivered: true, attempts: 1, providerMessageId: "provider-message-123" });
    const text = decodeRaw(capturedRaw);
    expect(text).toContain(`From: ${BACKUP_ALERT_OWNER_EMAIL}`);
    expect(text).toContain(`To: ${BACKUP_ALERT_OWNER_EMAIL}`);
    expect(text).toContain("Subject: [ARS staging] Backup failed — action required");
    expect(text).toContain("Service: ars-backup.service");
    expect(text).toContain("Result: exit-code");
    expect(text).toContain("Exit status: 1");
    expect(text).toContain("Invocation ID: 12345678-1234-1234-1234-123456789abc");
    expect(text).not.toContain(CLIENT_SECRET);
    expect(text).not.toContain(REFRESH_TOKEN);
  });

  it("sanitizes incident fields instead of injecting raw log text", () => {
    const email = buildBackupFailureEmail({
      result: "failed\nINJECTED-SECRET",
      invocationId: "not a systemd id",
      hostname: "bad host\nINJECTED",
      exitStatus: 999,
      occurredAt: new Date("2026-12-20T00:00:00Z"),
    });
    const text = decodeRaw(email.raw);
    expect(text).toContain("Result: unknown");
    expect(text).toContain("Invocation ID: unknown");
    expect(text).toContain("Host: unknown-host");
    expect(text).toContain("Exit status: unknown");
    expect(text).not.toContain("INJECTED");
  });

  it("rejects wrong scope and wrong intended account before any send", async () => {
    const sendRaw = vi.fn(async () => ({ id: "unused" }));
    writeCredentials({ scope: "https://www.googleapis.com/auth/gmail.modify" });
    await expect(sendBackupFailureEmail({}, { credentialsFile, stateFile, sendRaw }))
      .resolves.toEqual({ delivered: false, suppressed: false, reason: "unexpected_scope", attempts: 0 });

    writeCredentials({ intended_account_email: "someone-else@example.test" });
    await expect(sendBackupFailureEmail({}, { credentialsFile, stateFile, sendRaw }))
      .resolves.toEqual({ delivered: false, suppressed: false, reason: "account_mismatch", attempts: 0 });
    expect(sendRaw).not.toHaveBeenCalled();
  });

  it("returns not_configured without provider text when the credential file is absent", async () => {
    const sendRaw = vi.fn(async () => ({ id: "unused" }));
    const result = await sendBackupFailureEmail({}, { credentialsFile, stateFile, sendRaw });
    expect(result).toEqual({ delivered: false, suppressed: false, reason: "not_configured", attempts: 0 });
    expect(sendRaw).not.toHaveBeenCalled();
  });

  it("retries a definitive 429 once, then succeeds, without leaking provider error text", async () => {
    writeCredentials();
    const sleeps: number[] = [];
    const sendRaw = vi.fn()
      .mockRejectedValueOnce({ status: 429, message: `rate limited ${CLIENT_SECRET} ${REFRESH_TOKEN}` })
      .mockResolvedValueOnce({ id: "after-retry" });

    const result = await sendBackupFailureEmail({}, {
      credentialsFile,
      stateFile,
      sendRaw,
      sleep: async (ms) => { sleeps.push(ms); },
      random: () => 0,
      now: () => 1_700_000_000_000,
    });

    expect(result).toEqual({ delivered: true, attempts: 2, providerMessageId: "after-retry" });
    expect(sendRaw).toHaveBeenCalledTimes(2);
    expect(sleeps).toEqual([500]);
    expect(JSON.stringify(result)).not.toContain(CLIENT_SECRET);
    expect(JSON.stringify(result)).not.toContain(REFRESH_TOKEN);
    expect(logged.join("\n")).not.toContain(CLIENT_SECRET);
  });

  it("does not retry ambiguous 5xx or auth failures", async () => {
    writeCredentials();
    const send503 = vi.fn(async () => { throw { status: 503, message: `provider exploded ${CLIENT_SECRET}` }; });
    const result503 = await sendBackupFailureEmail(
      { invocationId: "incident-503" },
      { credentialsFile, stateFile, sendRaw: send503 },
    );
    expect(result503).toMatchObject({ delivered: false, reason: "ambiguous_outcome", attempts: 1, status: 503 });
    expect(send503).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(result503)).not.toContain(CLIENT_SECRET);

    fs.rmSync(stateFile, { force: true });
    const send403 = vi.fn(async () => { throw { status: 403, message: `forbidden ${REFRESH_TOKEN}` }; });
    const result403 = await sendBackupFailureEmail(
      { invocationId: "incident-403" },
      { credentialsFile, stateFile, sendRaw: send403, now: () => Date.parse("2026-12-20T01:00:00Z") },
    );
    expect(result403).toMatchObject({ delivered: false, reason: "auth_rejected", attempts: 1, status: 403 });
    expect(send403).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(result403)).not.toContain(REFRESH_TOKEN);
  });

  it("bounds a hanging provider attempt by timeout and does not retry it", async () => {
    writeCredentials();
    const sendRaw = vi.fn(() => new Promise(() => undefined));
    const result = await sendBackupFailureEmail({}, {
      credentialsFile,
      stateFile,
      sendRaw,
      attemptTimeoutMs: 5,
      overallTimeoutMs: 50,
      now: () => 1_700_000_000_000,
    });
    expect(result).toEqual({ delivered: false, suppressed: false, reason: "ambiguous_outcome", attempts: 1 });
    expect(sendRaw).toHaveBeenCalledTimes(1);
  });

  it("enforces the overall deadline across retries", async () => {
    writeCredentials();
    let current = 1_700_000_000_000;
    const sendRaw = vi.fn(async () => { throw { status: 429 }; });
    const result = await sendBackupFailureEmail({}, {
      credentialsFile,
      stateFile,
      sendRaw,
      now: () => current,
      sleep: async (ms) => { current += ms; },
      random: () => 0,
      attemptTimeoutMs: 1_000,
      overallTimeoutMs: 1_000,
    });
    expect(result).toMatchObject({ delivered: false, reason: "deadline_exceeded", attempts: 2 });
    expect(sendRaw).toHaveBeenCalledTimes(2);
  });

  it("suppresses the same incident and cools down different incidents after success", async () => {
    writeCredentials();
    const sendRaw = vi.fn(async () => ({ id: "sent" }));
    const t0 = Date.parse("2026-12-20T00:00:00Z");
    const base = { credentialsFile, stateFile, sendRaw };

    await expect(sendBackupFailureEmail({ invocationId: "incident-a" }, { ...base, now: () => t0 }))
      .resolves.toMatchObject({ delivered: true, attempts: 1 });
    await expect(sendBackupFailureEmail({ invocationId: "incident-a" }, { ...base, now: () => t0 + 60_000 }))
      .resolves.toEqual({ delivered: false, suppressed: true, reason: "duplicate_suppressed", attempts: 0 });
    await expect(sendBackupFailureEmail({ invocationId: "incident-b" }, { ...base, now: () => t0 + 60_000 }))
      .resolves.toEqual({ delivered: false, suppressed: true, reason: "cooldown_suppressed", attempts: 0 });
    await expect(sendBackupFailureEmail({ invocationId: "incident-b" }, { ...base, now: () => t0 + 16 * 60_000 }))
      .resolves.toMatchObject({ delivered: true, attempts: 1 });
    expect(sendRaw).toHaveBeenCalledTimes(2);

    expect(modeOf(stateFile)).toBe(0o600);
  });

  it("suppresses immediate retries after a failed attempt", async () => {
    writeCredentials();
    let current = Date.parse("2026-12-20T00:00:00Z");
    const sendRaw = vi.fn(async () => { throw { status: 403 }; });
    const deps = { credentialsFile, stateFile, sendRaw, now: () => current };

    await expect(sendBackupFailureEmail({ invocationId: "failed-incident" }, deps))
      .resolves.toMatchObject({ delivered: false, reason: "auth_rejected", attempts: 1 });
    current += 60_000;
    await expect(sendBackupFailureEmail({ invocationId: "failed-incident-2" }, deps))
      .resolves.toEqual({ delivered: false, suppressed: true, reason: "failure_cooldown_suppressed", attempts: 0 });
    expect(sendRaw).toHaveBeenCalledTimes(1);
  });

  it("suppresses while another sender holds the state lock", async () => {
    writeCredentials();
    const lockFile = `${stateFile}.lock`;
    fs.writeFileSync(lockFile, "999999 synthetic\n", { mode: 0o600 });
    const sendRaw = vi.fn(async () => ({ id: "unused" }));
    const result = await sendBackupFailureEmail({}, { credentialsFile, stateFile, sendRaw });
    expect(result).toEqual({ delivered: false, suppressed: true, reason: "in_progress_suppressed", attempts: 0 });
    expect(sendRaw).not.toHaveBeenCalled();
    expect(fs.existsSync(lockFile)).toBe(true);
  });

  it("dry run validates configuration without sending or recording a successful alert", async () => {
    writeCredentials();
    const sendRaw = vi.fn(async () => ({ id: "unused" }));
    const result = await sendBackupFailureEmail({}, { credentialsFile, stateFile, sendRaw, dryRun: true });
    expect(result).toEqual({ delivered: false, suppressed: false, reason: "dry_run", attempts: 0 });
    expect(sendRaw).not.toHaveBeenCalled();
    expect(fs.existsSync(stateFile)).toBe(false);
  });
});

describe("Gmail backup-alert authorization helper", () => {
  let dir: string;
  let logged: string[];

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "backup-gmail-auth-"));
    logged = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => logged.push(args.map(String).join(" ")));
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => logged.push(args.map(String).join(" ")));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("creates a standards-based PKCE pair", () => {
    const pair = createPkceKeyPair((size) => Buffer.alloc(size, 7));
    const expected = createHash("sha256").update(pair.verifier).digest("base64")
      .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    expect(pair.challenge).toBe(expected);
    expect(pair.verifier).toMatch(/^[A-Za-z0-9_-]{86}$/);
  });

  it("parses a callback only with matching state and never echoes the code in errors", () => {
    expect(parseGmailAlertCallback(`http://127.0.0.1:1234/oauth2callback?code=${AUTH_CODE}&state=state-1`, "state-1"))
      .toEqual({ code: AUTH_CODE });

    let caught: unknown;
    try {
      parseGmailAlertCallback(`http://127.0.0.1:1234/oauth2callback?code=${AUTH_CODE}&state=wrong`, "state-1");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(GmailAlertAuthError);
    expect((caught as Error).message).not.toContain(AUTH_CODE);
    expect((caught as GmailAlertAuthError).code).toBe("state_mismatch");
  });

  it("loads only an installed Desktop client JSON with private permissions", () => {
    const file = path.join(dir, "client.json");
    fs.writeFileSync(file, JSON.stringify({ installed: { client_id: "id", client_secret: CLIENT_SECRET } }), { mode: 0o600 });
    fs.chmodSync(file, 0o600);
    expect(loadGmailAlertOAuthClientFile(file)).toEqual({ clientId: "id", clientSecret: CLIENT_SECRET });

    fs.chmodSync(file, 0o644);
    expect(() => loadGmailAlertOAuthClientFile(file)).toThrow(GmailAlertAuthError);
  });

  it("requires the exchanged grant scope to be exactly gmail.send", async () => {
    const client = {
      generateAuthUrl: () => "https://example.invalid/auth",
      getToken: vi.fn(async () => ({
        tokens: { access_token: ACCESS_TOKEN, refresh_token: REFRESH_TOKEN, scope: GMAIL_SEND_SCOPE },
      })),
    };
    await expect(exchangeGmailAlertAuthorizationCode({
      client,
      code: AUTH_CODE,
      codeVerifier: "verifier",
    })).resolves.toEqual({ refreshToken: REFRESH_TOKEN, scope: GMAIL_SEND_SCOPE });

    const badClient = {
      generateAuthUrl: () => "https://example.invalid/auth",
      getToken: vi.fn(async () => ({
        tokens: {
          access_token: ACCESS_TOKEN,
          refresh_token: REFRESH_TOKEN,
          scope: `${GMAIL_SEND_SCOPE} https://www.googleapis.com/auth/gmail.readonly`,
        },
      })),
    };
    await expect(exchangeGmailAlertAuthorizationCode({
      client: badClient,
      code: AUTH_CODE,
      codeVerifier: "verifier",
    })).rejects.toMatchObject({ code: "unexpected_scope" });
  });

  it("runs the loopback flow with PKCE, fixed owner hint, and a 0600 credential file", async () => {
    const credentialsFile = path.join(dir, "backup-alert-gmail.json");
    let authParams: URLSearchParams | undefined;
    let exchangedCode = "";
    let exchangedVerifier = "";
    const flow = runGmailAlertAuthorizationFlow({
      clientConfig: { clientId: "alert-client-id", clientSecret: CLIENT_SECRET },
      credentialsFile,
      timeoutMs: 5_000,
      clientFactory: (_config, redirectUri) => ({
        generateAuthUrl: (options) => {
          const params = new URLSearchParams({
            client_id: "alert-client-id",
            redirect_uri: redirectUri,
            response_type: "code",
            access_type: options.access_type,
            prompt: options.prompt,
            scope: options.scope.join(" "),
            state: options.state,
            code_challenge: options.code_challenge,
            code_challenge_method: options.code_challenge_method,
            login_hint: options.login_hint ?? "",
          });
          authParams = params;
          return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
        },
        getToken: async ({ code, codeVerifier }) => {
          exchangedCode = code;
          exchangedVerifier = codeVerifier;
          return {
            tokens: {
              access_token: ACCESS_TOKEN,
              refresh_token: REFRESH_TOKEN,
              scope: GMAIL_SEND_SCOPE,
            },
          };
        },
      }),
      openBrowser: async (url) => {
        const parsed = new URL(url);
        const redirectUri = parsed.searchParams.get("redirect_uri") ?? "";
        const state = parsed.searchParams.get("state") ?? "";
        const response = await fetch(`${redirectUri}?code=${encodeURIComponent(AUTH_CODE)}&state=${encodeURIComponent(state)}`);
        expect(response.status).toBe(200);
        return true;
      },
    });

    await expect(flow).resolves.toEqual({ credentialsFile, scope: GMAIL_SEND_SCOPE });
    expect(authParams?.get("scope")).toBe(GMAIL_SEND_SCOPE);
    expect(authParams?.get("access_type")).toBe("offline");
    expect(authParams?.get("prompt")).toBe("consent");
    expect(authParams?.get("login_hint")).toBe(BACKUP_ALERT_OWNER_EMAIL);
    expect(authParams?.get("code_challenge_method")).toBe("S256");
    expect(authParams?.get("code_challenge")).toBeTruthy();
    expect(exchangedCode).toBe(AUTH_CODE);
    expect(exchangedVerifier).toMatch(/^[A-Za-z0-9_-]{86}$/);
    expect(authParams?.get("code_challenge")).not.toBe(exchangedVerifier);

    expect(modeOf(credentialsFile)).toBe(0o600);
    const saved = JSON.parse(fs.readFileSync(credentialsFile, "utf8")) as Record<string, unknown>;
    expect(saved.scope).toBe(GMAIL_SEND_SCOPE);
    expect(saved.intended_account_email).toBe(BACKUP_ALERT_OWNER_EMAIL);
    expect(saved.access_token).toBeUndefined();
    expect(loadBackupAlertGmailCredentials(credentialsFile).refreshToken).toBe(REFRESH_TOKEN);
    for (const secret of SECRETS) {
      expect(logged.join("\n")).not.toContain(secret);
      expect(authParams?.toString() ?? "").not.toContain(secret);
    }
  });
});

describe("systemd backup alert templates", () => {
  const read = (relative: string) => fs.readFileSync(path.resolve(process.cwd(), relative), "utf8");

  it("wires the backup failure to a separate bounded sender outside the app tree", () => {
    const backup = read("infra/hosting-proof/oracle/ars-backup.service");
    const alert = read("infra/hosting-proof/oracle/ars-backup-failure-email.service");
    const installer = read("infra/hosting-proof/oracle/install-host.sh");

    expect(backup).toContain("OnFailure=ars-backup-failure-email.service");
    expect(alert).toContain("User=ars");
    expect(alert).toContain("Environment=BACKUP_ALERT_GMAIL_CREDENTIALS_FILE=/etc/ars/backup-alert-gmail.json");
    expect(alert).toContain("Environment=BACKUP_ALERT_GMAIL_STATE_FILE=/opt/ars/runtime/backup-alert-email-state.json");
    expect(alert).toContain("ExecStart=/opt/ars/node/bin/node /opt/ars/app/dist/src/cli/backupFailureEmail.js");
    expect(alert).toContain("TimeoutStartSec=45s");
    expect(alert).toContain("ReadWritePaths=/opt/ars/runtime");
    expect(alert).not.toContain("/opt/ars/app/backup-alert-gmail.json");
    expect(installer).toContain("ars-backup-failure-email.service");
  });

  it("documents permissions, separation from rclone, and revocation", () => {
    const doc = read("docs/backup-failure-gmail-alerts.md");
    expect(doc).toContain("exactly `https://www.googleapis.com/auth/gmail.send`");
    expect(doc).toContain("/etc/ars/backup-alert-gmail.json");
    expect(doc).toContain("root:ars");
    expect(doc).toContain("0640");
    expect(doc).toContain("Do not reuse the rclone OAuth client");
    expect(doc).toContain("Revocation and rotation");
    expect(doc).toContain("darrelochimi@gmail.com");
  });
});
