/**
 * Fedora-side authorization helper for the standalone backup-alert sender.
 *
 * The owner creates a NEW Google Desktop OAuth client for this one purpose
 * (separate from rclone and from any mailbox client). This helper runs a
 * PKCE authorization-code flow on the workstation, receives the callback on
 * an ephemeral loopback port, exchanges the code with the maintained
 * googleapis OAuth2 client, verifies that Google granted exactly
 * gmail.send, and writes a private credential file. It never stores an
 * access token; the VM sender refreshes short-lived access tokens itself.
 *
 * Authorization codes, client secrets and tokens are never accepted as CLI
 * arguments and are never logged or returned by these functions. The client
 * configuration is read from a private downloaded-client JSON file (default)
 * or from environment variables for local experiments.
 */
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { createHash, randomBytes as nodeRandomBytes, timingSafeEqual } from "node:crypto";
import { BACKUP_ALERT_OWNER_EMAIL, GMAIL_SEND_SCOPE, hasExactGmailSendScope } from "./backupFailureEmail";
import { readPrivateJsonFile, SecureJsonFileError, writePrivateJsonFileAtomically } from "./secureJsonFile";

export interface GmailAlertOAuthClientConfig {
  clientId: string;
  clientSecret: string;
}

export interface GmailAlertOAuthTokenClient {
  generateAuthUrl(options: {
    access_type: string;
    prompt: string;
    scope: string[];
    state: string;
    code_challenge: string;
    code_challenge_method: string;
    login_hint?: string;
  }): string;
  getToken(options: { code: string; codeVerifier: string }): Promise<{ tokens: Record<string, unknown> }>;
}

export class GmailAlertAuthError extends Error {
  readonly code: "invalid_client_config" | "provider_denied" | "state_mismatch" | "invalid_callback" | "token_exchange_failed" | "unexpected_scope" | "flow_timeout" | "unavailable";

  constructor(code: GmailAlertAuthError["code"]) {
    super("Gmail backup-alert authorization could not be completed safely.");
    this.name = "GmailAlertAuthError";
    this.code = code;
  }
}

interface DownloadedClientShape {
  installed?: { client_id?: unknown; client_secret?: unknown };
  web?: unknown;
  client_id?: unknown;
  client_secret?: unknown;
}

function cleanString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function loadGmailAlertOAuthClientFile(file: string): GmailAlertOAuthClientConfig {
  let raw: DownloadedClientShape;
  try {
    raw = readPrivateJsonFile<DownloadedClientShape>(file);
  } catch (error) {
    if (error instanceof SecureJsonFileError && error.code === "missing") {
      throw new GmailAlertAuthError("invalid_client_config");
    }
    throw new GmailAlertAuthError("invalid_client_config");
  }
  const source = raw.installed ?? raw;
  const clientId = cleanString(source.client_id);
  const clientSecret = cleanString(source.client_secret);
  if (!clientId || !clientSecret) throw new GmailAlertAuthError("invalid_client_config");
  return { clientId, clientSecret };
}

export function gmailAlertConfigDirectory(env: NodeJS.ProcessEnv = process.env): string {
  const xdg = env.XDG_CONFIG_HOME?.trim();
  if (xdg) return path.join(xdg, "project-aa");
  const home = env.HOME?.trim();
  if (!home) throw new GmailAlertAuthError("invalid_client_config");
  return path.join(home, ".config", "project-aa");
}

export function defaultGmailAlertOAuthClientFile(env: NodeJS.ProcessEnv = process.env): string {
  return env.GMAIL_ALERT_OAUTH_CLIENT_FILE?.trim() || path.join(gmailAlertConfigDirectory(env), "gmail-alert-oauth-client.json");
}

export function defaultGmailAlertCredentialsFile(env: NodeJS.ProcessEnv = process.env): string {
  return env.GMAIL_ALERT_CREDENTIALS_FILE?.trim() || path.join(gmailAlertConfigDirectory(env), "backup-alert-gmail.json");
}

/**
 * Prefer the private downloaded Desktop-client JSON. Environment client
 * values are a fallback only; they are never accepted from command-line
 * arguments by the CLI.
 */
export function resolveGmailAlertOAuthClientConfig(env: NodeJS.ProcessEnv = process.env): GmailAlertOAuthClientConfig {
  const file = defaultGmailAlertOAuthClientFile(env);
  if (fs.existsSync(file)) return loadGmailAlertOAuthClientFile(file);
  if (env.GMAIL_ALERT_OAUTH_CLIENT_FILE?.trim()) throw new GmailAlertAuthError("invalid_client_config");
  const clientId = env.GMAIL_ALERT_CLIENT_ID?.trim() ?? "";
  const clientSecret = env.GMAIL_ALERT_CLIENT_SECRET?.trim() ?? "";
  if (clientId && clientSecret) return { clientId, clientSecret };
  throw new GmailAlertAuthError("invalid_client_config");
}

function base64Url(buffer: Buffer): string {
  return buffer.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function createPkceKeyPair(randomBytes: (size: number) => Buffer = nodeRandomBytes): { verifier: string; challenge: string } {
  const verifier = base64Url(randomBytes(64));
  const challenge = base64Url(createHash("sha256").update(verifier).digest());
  return { verifier, challenge };
}

export function createGmailAlertState(randomBytes: (size: number) => Buffer = nodeRandomBytes): string {
  return base64Url(randomBytes(32));
}

function equalSecret(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Parse a full loopback callback URL (or query string copied from it) pasted
 * in the manual fallback. The state must match; error details from Google are
 * deliberately collapsed to a generic failure and the pasted value is never
 * included in an error message.
 */
export function parseGmailAlertCallback(input: string, expectedState: string): { code: string } {
  const text = input.trim();
  if (!text || text.length > 8192 || /[\u0000-\u001f\u007f]/.test(text)) {
    throw new GmailAlertAuthError("invalid_callback");
  }
  let params: URLSearchParams;
  try {
    if (/^https?:\/\//i.test(text)) params = new URL(text).searchParams;
    else if (text.startsWith("?")) params = new URLSearchParams(text.slice(1));
    else if (text.includes("code=")) params = new URLSearchParams(text.replace(/^[^\?]*\?/, ""));
    else throw new GmailAlertAuthError("invalid_callback");
  } catch (error) {
    if (error instanceof GmailAlertAuthError) throw error;
    throw new GmailAlertAuthError("invalid_callback");
  }
  if (params.has("error")) throw new GmailAlertAuthError("provider_denied");
  const states = params.getAll("state");
  const codes = params.getAll("code");
  const state = states[0] ?? "";
  const code = codes[0] ?? "";
  if (states.length !== 1 || !equalSecret(state, expectedState)) {
    throw new GmailAlertAuthError("state_mismatch");
  }
  if (codes.length !== 1 || !code || code.length > 4096 || /\s/.test(code)) {
    throw new GmailAlertAuthError("invalid_callback");
  }
  return { code };
}

async function defaultFetchGrantedScope(accessToken: string): Promise<string> {
  let response: Response;
  try {
    response = await fetch("https://oauth2.googleapis.com/tokeninfo", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ access_token: accessToken }).toString(),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new GmailAlertAuthError("token_exchange_failed");
  }
  if (!response.ok) throw new GmailAlertAuthError("token_exchange_failed");
  const body = await response.json() as { scope?: unknown };
  return typeof body.scope === "string" ? body.scope : "";
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, code: GmailAlertAuthError["code"]): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new GmailAlertAuthError(code)), timeoutMs);
    void Promise.resolve(promise).then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error: unknown) => { clearTimeout(timer); reject(error instanceof GmailAlertAuthError ? error : new GmailAlertAuthError(code)); },
    );
  });
}

export async function exchangeGmailAlertAuthorizationCode(deps: {
  client: GmailAlertOAuthTokenClient;
  code: string;
  codeVerifier: string;
  fetchGrantedScope?: (accessToken: string) => Promise<string>;
}): Promise<{ refreshToken: string; scope: string }> {
  let tokens: Record<string, unknown>;
  try {
    const response = await withTimeout(
      deps.client.getToken({ code: deps.code, codeVerifier: deps.codeVerifier }),
      15_000,
      "token_exchange_failed",
    );
    tokens = response.tokens;
  } catch (error) {
    if (error instanceof GmailAlertAuthError) throw error;
    throw new GmailAlertAuthError("token_exchange_failed");
  }
  const refreshToken = cleanString(tokens.refresh_token);
  const accessToken = cleanString(tokens.access_token);
  if (!refreshToken || !accessToken) throw new GmailAlertAuthError("token_exchange_failed");

  let scope = typeof tokens.scope === "string" ? tokens.scope : "";
  if (!scope) {
    scope = await (deps.fetchGrantedScope ?? defaultFetchGrantedScope)(accessToken);
  }
  if (!hasExactGmailSendScope(scope)) throw new GmailAlertAuthError("unexpected_scope");
  return { refreshToken, scope: GMAIL_SEND_SCOPE };
}

export interface GmailAlertAuthorizationFlowDeps {
  clientConfig: GmailAlertOAuthClientConfig;
  credentialsFile: string;
  clientFactory: (config: GmailAlertOAuthClientConfig, redirectUri: string) => GmailAlertOAuthTokenClient;
  openBrowser: (url: string) => Promise<boolean>;
  readManualCallback?: () => Promise<string>;
  manual?: boolean;
  timeoutMs?: number;
  fetchGrantedScope?: (accessToken: string) => Promise<string>;
  randomBytes?: (size: number) => Buffer;
}

const MANUAL_REDIRECT_URI = "http://127.0.0.1:53682/oauth2callback";

export async function runGmailAlertAuthorizationFlow(
  deps: GmailAlertAuthorizationFlowDeps,
): Promise<{ credentialsFile: string; scope: typeof GMAIL_SEND_SCOPE }> {
  const randomBytes = deps.randomBytes ?? nodeRandomBytes;
  const pkce = createPkceKeyPair(randomBytes);
  const state = createGmailAlertState(randomBytes);
  const timeoutMs = Math.min(15 * 60 * 1000, Math.max(30 * 1000, Math.floor(deps.timeoutMs ?? 10 * 60 * 1000)));

  let server: http.Server | undefined;
  let callbackPromise: Promise<string> | undefined;
  let rejectCallback: ((error: GmailAlertAuthError) => void) | undefined;
  let client: GmailAlertOAuthTokenClient;
  let redirectUri: string;

  if (deps.manual) {
    redirectUri = MANUAL_REDIRECT_URI;
    client = deps.clientFactory(deps.clientConfig, redirectUri);
  } else {
    let resolveCallback: ((code: string) => void) | undefined;
    callbackPromise = new Promise<string>((resolve, reject) => {
      resolveCallback = resolve;
      rejectCallback = reject;
    });
    let settled = false;
    server = http.createServer((req, res) => {
      if (settled) {
        res.writeHead(409, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
        res.end("This authorization attempt has already completed.\n");
        return;
      }
      let callback: { code: string };
      try {
        if (req.method !== "GET") throw new GmailAlertAuthError("invalid_callback");
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        if (url.pathname !== "/oauth2callback") throw new GmailAlertAuthError("invalid_callback");
        callback = parseGmailAlertCallback(url.searchParams.toString(), state);
      } catch (error) {
        settled = true;
        res.writeHead(400, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
        res.end("Authorization could not be completed. Return to the terminal and run the helper again.\n");
        rejectCallback?.(error instanceof GmailAlertAuthError ? error : new GmailAlertAuthError("invalid_callback"));
        return;
      }
      settled = true;
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
      res.end("Authorization received. You can close this tab and return to the terminal.\n");
      resolveCallback?.(callback.code);
    });
    try {
      await new Promise<void>((resolve, reject) => {
        server?.once("error", () => reject(new GmailAlertAuthError("unavailable")));
        server?.listen(0, "127.0.0.1", resolve);
      });
    } catch {
      throw new GmailAlertAuthError("unavailable");
    }
    const address = server.address();
    if (!address || typeof address === "string") {
      server.close();
      throw new GmailAlertAuthError("unavailable");
    }
    redirectUri = `http://127.0.0.1:${address.port}/oauth2callback`;
    client = deps.clientFactory(deps.clientConfig, redirectUri);
  }

  try {
    const authUrl = client.generateAuthUrl({
      access_type: "offline",
      prompt: "consent",
      scope: [GMAIL_SEND_SCOPE],
      state,
      code_challenge: pkce.challenge,
      code_challenge_method: "S256",
      login_hint: BACKUP_ALERT_OWNER_EMAIL,
    });

    let opened = false;
    try {
      opened = await deps.openBrowser(authUrl);
    } catch {
      opened = false;
    }

    let code: string;
    if (deps.manual) {
      if (!deps.readManualCallback) throw new GmailAlertAuthError("unavailable");
      const pasted = await withTimeout(deps.readManualCallback(), timeoutMs, "flow_timeout");
      code = parseGmailAlertCallback(pasted, state).code;
    } else if (opened) {
      code = await withTimeout(callbackPromise!, timeoutMs, "flow_timeout");
    } else if (deps.readManualCallback) {
      const pasted = await withTimeout(deps.readManualCallback(), timeoutMs, "flow_timeout");
      code = parseGmailAlertCallback(pasted, state).code;
    } else {
      code = await withTimeout(callbackPromise!, timeoutMs, "flow_timeout");
    }

    const exchanged = await exchangeGmailAlertAuthorizationCode({
      client,
      code,
      codeVerifier: pkce.verifier,
      ...(deps.fetchGrantedScope ? { fetchGrantedScope: deps.fetchGrantedScope } : {}),
    });

    const credentials = {
      version: 1,
      type: "authorized_user",
      client_id: deps.clientConfig.clientId,
      client_secret: deps.clientConfig.clientSecret,
      refresh_token: exchanged.refreshToken,
      scope: exchanged.scope,
      intended_account_email: BACKUP_ALERT_OWNER_EMAIL,
    };
    try {
      writePrivateJsonFileAtomically(deps.credentialsFile, credentials);
    } catch {
      throw new GmailAlertAuthError("unavailable");
    }
    return { credentialsFile: deps.credentialsFile, scope: GMAIL_SEND_SCOPE };
  } finally {
    if (server) {
      await new Promise<void>((resolve) => {
        server?.close(() => resolve());
        server?.closeAllConnections?.();
      });
    }
  }
}
