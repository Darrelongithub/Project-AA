/**
 * CI-only real-ARS backend for the pinned Windows Electron proof.
 * Run with the repository's tsx, never as part of the packaged desktop app.
 * Google responses are synthetic; ARS routes, SQLite and cookies are real.
 */
import fs from "node:fs";
import https from "node:https";
import { randomBytes } from "node:crypto";
import { openDb } from "../../src/db/db.ts";
import { Repo } from "../../src/db/repo.ts";
import { seedDefaults } from "../../src/db/seed.ts";
import { hashPassword } from "../../src/util/password.ts";
import { createApp } from "../../src/web/server.ts";
import type { PipelineContext } from "../../src/pipeline/adapters.ts";
import { configureTestOrganization } from "../../test/helpers.ts";

const origin = process.env.ARS_PROOF_ORIGIN ?? "";
const keyPath = process.env.ARS_PROOF_HTTPS_KEY ?? "";
const certPath = process.env.ARS_PROOF_HTTPS_CERT ?? "";
const databasePath = process.env.ARS_PROOF_DB ?? "";
const controlKey = process.env.ARS_PROOF_CONTROL_KEY ?? "";
const parsedOrigin = new URL(origin);
if (parsedOrigin.protocol !== "https:" || parsedOrigin.hostname !== "localhost"
  || parsedOrigin.pathname !== "/" || parsedOrigin.search || parsedOrigin.hash
  || !keyPath || !certPath || !databasePath || !/^[a-f0-9]{64}$/.test(controlKey)) {
  throw new Error("Invalid proof backend configuration");
}
const appPort = Number(parsedOrigin.port || 443);
if (!Number.isInteger(appPort) || appPort < 1 || appPort > 65535 || appPort === 443) {
  throw new Error("The proof app port must be non-default so the provider can use 443");
}

process.env.GOOGLE_CLIENT_ID = "ars-proof-client";
process.env.GOOGLE_CLIENT_SECRET = "ars-proof-client-secret";
// Process-local and proof-only: never reuse an inherited deployment key, print
// this value, or write it to GITHUB_ENV/artifacts. One backend serves both phases.
process.env.SECRETS_ENCRYPTION_KEY = randomBytes(32).toString("hex");
process.env.COOKIE_SECURE = "1";
process.env.COOKIE_PARTITIONED = "1";
delete process.env.ARS_ALLOW_INSECURE_DEVELOPMENT;

const repo = new Repo(openDb(databasePath));
seedDefaults(repo);
configureTestOrganization(repo, { name: "Electron Runtime Proof", refPrefix: "PROOF" });
repo.createStaff("proof.admin", "Proof Admin", hashPassword("Proof-A1-pass"), "admin");
const admin = repo.getStaffByUsername("proof.admin");
if (!admin || admin.id !== 1 || admin.organization_id !== 1 || admin.role !== "admin" || admin.active !== 1) {
  throw new Error("Proof administrator identity is not the expected fresh-database administrator");
}
repo.linkGoogleAccount(admin.id, "admin@example.test", "proof-google-sub-admin");
repo.saveMailConnection(admin.organization_id ?? 1, {
  address: "mailbox@example.test",
  clientId: "ars-proof-client",
  clientSecret: "ars-proof-client-secret",
});

const ctx = {
  repo,
  adapters: { vision: null, watcher: null, sender: null },
} as unknown as PipelineContext;
const app = createApp({
  repo,
  ctx,
  gmailProfileVerifier: async (input) => ({ emailAddress: input.address, messagesTotal: 0 }),
});

const proofState = {
  providerAuthorizations: 0,
  identityCallbacks: 0,
  mailboxCallbacks: 0,
  passwordResumes: 0,
  identityProofs: 0,
};

// Only Google's provider boundary is stubbed. No ARS route or repository
// method is replaced, and no request is allowed to reach the real provider.
globalThis.fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const url = String(input instanceof Request ? input.url : input);
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
  if (url === "https://oauth2.googleapis.com/token") {
    const body = new URLSearchParams(String(init?.body ?? ""));
    if (body.get("code") === "identity-provider-code") {
      return json({ access_token: "proof-identity-access", expires_in: 3600 });
    }
    if (body.get("code") === "mailbox-provider-code") {
      return json({
        refresh_token: "proof-mailbox-refresh",
        access_token: "proof-mailbox-access",
        expires_in: 3600,
      });
    }
    return json({ error: "invalid_grant" }, 400);
  }
  if (url === "https://openidconnect.googleapis.com/v1/userinfo") {
    return json({
      sub: "proof-google-sub-admin",
      email: "admin@example.test",
      email_verified: true,
      name: "Proof Admin",
    });
  }
  if (url.startsWith("https://oauth2.googleapis.com/tokeninfo?")) {
    return json({
      scope: "https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send",
    });
  }
  return json({ error: "unexpected_provider_url" }, 404);
};

const tls = {
  key: fs.readFileSync(keyPath),
  cert: fs.readFileSync(certPath),
};

const appServer = https.createServer(tls, (request, response) => {
  const url = new URL(request.url ?? "/", origin);
  if (url.pathname === "/__proof/state") {
    if (request.headers.host !== parsedOrigin.host
      || request.headers["x-ars-proof"] !== controlKey) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    response.end(JSON.stringify(proofState));
    return;
  }
  if (request.method === "GET" && url.pathname === "/auth/google/callback") proofState.identityCallbacks += 1;
  if (request.method === "GET" && url.pathname === "/settings/gmail/callback") proofState.mailboxCallbacks += 1;
  if (request.method === "POST" && url.pathname === "/login") proofState.passwordResumes += 1;
  if (request.method === "GET" && url.pathname === "/auth/desktop/session") proofState.identityProofs += 1;
  app(request, response);
});

const providerServer = https.createServer(tls, (request, response) => {
  const host = (request.headers.host ?? "").split(":", 1)[0].toLowerCase();
  const url = new URL(request.url ?? "/", "https://accounts.google.com");
  if (host !== "accounts.google.com" || url.pathname !== "/o/oauth2/v2/auth") {
    response.writeHead(404).end();
    return;
  }
  proofState.providerAuthorizations += 1;
  const scope = url.searchParams.get("scope") ?? "";
  const mailbox = scope.includes("https://www.googleapis.com/auth/gmail.readonly");
  const state = url.searchParams.get("state") ?? "";
  const redirectUri = url.searchParams.get("redirect_uri") ?? "";
  const expectedRedirect = `${origin}${mailbox ? "/settings/gmail/callback" : "/auth/google/callback"}`;
  if (url.searchParams.get("client_id") !== "ars-proof-client"
    || !/^[a-f0-9]{64}$/.test(state) || redirectUri !== expectedRedirect
    || (mailbox
      ? !scope.includes("https://www.googleapis.com/auth/gmail.send")
      : scope !== "openid email profile")) {
    response.writeHead(400, { "content-type": "text/plain" }).end("invalid proof authorization");
    return;
  }
  const callback = new URL(redirectUri);
  callback.searchParams.set("state", state);
  callback.searchParams.set("code", mailbox ? "mailbox-provider-code" : "identity-provider-code");
  response.writeHead(302, { location: callback.toString(), "cache-control": "no-store" }).end();
});

function listen(server: https.Server, port: number, hostname: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, hostname, () => resolve());
  });
}

async function start(): Promise<void> {
  try {
    await Promise.all([
      listen(appServer, appPort, "localhost"),
      listen(providerServer, 443, "127.0.0.1"),
    ]);
    console.log("ARS proof backend ready; provider boundary is synthetic");
  } catch (error) {
    console.error(`ARS proof backend listen failed: ${error instanceof Error ? error.message : "unknown"}`);
    repo.db.close();
    process.exit(1);
  }
}
void start();

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    appServer.close();
    providerServer.close();
    repo.db.close();
    process.exit(0);
  });
}
