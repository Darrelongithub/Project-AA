/**
 * Organization-specific mailbox connections.
 *
 * The server used to keep ONE active Gmail connection for the whole
 * installation: every poll asked a single set of shared settings who to talk
 * to, and every case it opened was filed under whichever organization the
 * recipient address happened to name. That model cannot express two customers
 * with two mailboxes, and it made one customer's credentials the whole
 * service's credentials.
 *
 * The model now is:
 *
 *   for each connected organization:
 *     load THAT organization's connection
 *     poll its mailbox
 *     attach the organization id at the connector boundary
 *     process using that organization's configuration
 *     send through that organization's sender
 *
 * Everything below exists to make the first two steps safe:
 *
 *   - a separate sync lock per connection (one busy mailbox does not block the
 *     others, and one organization syncing twice at once is still refused);
 *   - a bounded number of connections in flight, so a slow mailbox cannot
 *     starve the tick for everyone else;
 *   - each organization's last-sync time, error and disconnect state is its
 *     own — recorded on its own connection row, guarded by a generation that a
 *     superseded poll cannot overwrite;
 *   - ownership is BOUND at the connector (`organizationId` on the fetched
 *     message), never inferred afterwards from the recipient address. The
 *     address may still choose a case type WITHIN that organization, but it can
 *     never move a message to a different one.
 *
 * Nothing here writes a tenant's settings, and no function takes an optional
 * organization: forgetting the tenant is a compile error, not a silent
 * fall-through to organization 1.
 */
import type { MailConnection, Repo } from "../db/repo";
import { SUBSCRIPTION_PLAN } from "../billing/plans";
import { GmailClient, classifyGmailError } from "./gmailClient";
import { ingestNewEmails } from ".";
import type { PipelineContext } from "../pipeline/adapters";
import type { PipelineOptions } from "../pipeline";
import type { ProcessResult } from "../types";
import { log, logField } from "../util/log";
import { BACKFILL_WINDOWS, resolveLookbackDays } from "./sync";

/** How many mailboxes are polled at once. Deliberately small: a mailbox that
 *  hangs costs (concurrency × timeout), not the whole tick. */
export const DEFAULT_SYNC_CONCURRENCY = 3;

/** Owner-approved count contract. Pause, outages and organization suspension
 * retain a connected slot; a confirmed revoke/disconnect does not. */
export const MAILBOX_COUNTING_CONTRACT = [
  { condition: "usable authorized connection", counts: 1 },
  { condition: "admin-disabled pause", counts: 1 },
  { condition: "transient outage or sync failure", counts: 1 },
  { condition: "organization suspension", counts: 1 },
  { condition: "revoked/invalid grant before confirmation", counts: 1 },
  { condition: "invalid_grant observed or explicit revoke confirmed", counts: 0 },
  { condition: "same-organization address replacement", counts: 1 },
  { condition: "disconnect or revoke-confirmed", counts: 0 },
  { condition: "incomplete connection or no refresh token", counts: 0 },
] as const;

export function mailboxConnectionIsCounted(connection: Pick<MailConnection, "lifecycle_state" | "address" | "client_id" | "client_secret" | "refresh_token"> | null): boolean {
  const envSecret = process.env.GOOGLE_CLIENT_SECRET?.trim() || process.env.GMAIL_OAUTH_CLIENT_SECRET?.trim() || "";
  return Boolean(connection && connection.lifecycle_state === "connected" && connection.address.trim()
    && connection.client_id.trim() && (connection.client_secret.trim() || envSecret) && connection.refresh_token.trim());
}

export type MailboxLifecycleEvent = "connect" | "reconnect" | "replace_address" | "pause" | "resume" | "disable" | "revoke_confirmed" | "disconnect" | "manual_save";

export interface MailboxLifecycleInput {
  actor: string;
  address?: string;
  clientId?: string;
  clientSecret?: string;
  refreshToken?: string;
  publicBaseUrl?: string;
  grantedScopes?: string;
  verifiedAt?: string;
  reason?: string;
  /** Guard a stale provider observation against a newer authorization row. */
  expectedGeneration?: number;
}

/**
 * The single runtime-to-billing lifecycle authority. Each transition and its
 * assignment reconciliation share one SQLite IMMEDIATE transaction; every
 * transition advances the generation and records a secret-free audit event.
 */
export function transitionMailboxConnection(repo: Repo, organizationId: number, event: MailboxLifecycleEvent, input: MailboxLifecycleInput): MailConnection | null {
  const owner = Number(organizationId);
  if (!Number.isSafeInteger(owner) || owner < 1 || !repo.getOrganization(owner)) throw new Error("A valid organization id is required");
  return repo.db.transaction(() => {
    const existing = repo.getMailConnection(owner);
    let result: MailConnection | null = existing;
    const actor = input.actor || "system";
    if (event === "revoke_confirmed" && input.expectedGeneration !== undefined
      && (!existing || existing.generation !== input.expectedGeneration)) {
      repo.audit(null, actor, "gmail_stale_revoke_observed",
        `organization ${owner}: invalid_grant observed for generation ${input.expectedGeneration}; current generation ${existing?.generation ?? "missing"} was not changed`);
      return existing;
    }
    const currentAddress = existing?.address.trim().toLowerCase() ?? "";
    if (["connect", "reconnect", "replace_address"].includes(event)) {
      const address = (input.address ?? existing?.address ?? "").trim();
      const refreshToken = (input.refreshToken ?? existing?.refresh_token ?? "").trim();
      if (!address || !refreshToken || !(input.clientId ?? existing?.client_id ?? "").trim()) {
        throw new Error("A mailbox address, OAuth client ID and refresh token are required");
      }
      const replacing = Boolean(existing && currentAddress && currentAddress !== address.toLowerCase());
      if (process.env.BILLING_ENFORCEMENT === "enforce" && !mailboxConnectionIsCounted(existing)
        && SUBSCRIPTION_PLAN.limits.mailboxConnections < 1) {
        throw new Error("Mailbox allowance reached. Disconnect another mailbox before connecting.");
      }
      result = repo.saveMailConnection(owner, {
        address,
        clientId: input.clientId,
        clientSecret: input.clientSecret,
        refreshToken,
        publicBaseUrl: input.publicBaseUrl,
        disabled: "",
        lifecycleState: "connected",
        grantedScopes: input.grantedScopes ?? existing?.granted_scopes ?? "",
        verifiedAt: input.verifiedAt ?? existing?.verified_at ?? null,
        lifecycleReason: "authorized",
      });
      repo.audit(null, actor, `gmail_${event}`, `organization ${owner}: ${replacing ? "verified mailbox address replaced" : "mailbox authorization verified"}`);
    } else if (event === "manual_save") {
      result = repo.saveMailConnection(owner, {
        address: input.address,
        clientId: input.clientId,
        clientSecret: input.clientSecret,
        refreshToken: input.refreshToken,
        publicBaseUrl: input.publicBaseUrl,
        disabled: "",
        lifecycleState: "needs_verification",
        grantedScopes: "",
        verifiedAt: null,
        lifecycleReason: "manual_credentials_require_google_verification",
      });
      repo.audit(null, actor, "gmail_credentials_saved", `organization ${owner}: credentials saved; provider identity and scopes require verification`);
    } else if (event === "pause" || event === "disable" || event === "resume") {
      if (!existing) throw new Error(`Cannot ${event} a mailbox connection that does not exist`);
      repo.setMailConnectionDisabled(owner, event !== "resume");
      result = repo.getMailConnection(owner);
      repo.audit(null, actor, `gmail_${event === "resume" ? "resumed" : "paused"}`, `organization ${owner}: mailbox slot retained`);
    } else if (event === "revoke_confirmed") {
      if (!existing) return null;
      repo.saveMailConnection(owner, { disabled: "1", lifecycleState: "needs_reconnect", lifecycleReason: "invalid_grant_confirmed" });
      result = repo.getMailConnection(owner);
      repo.audit(null, actor, "gmail_revoked_confirmed", `organization ${owner}: reconnect required; mailbox slot released`);
    } else if (event === "disconnect") {
      repo.disconnectMailConnection(owner);
      result = repo.getMailConnection(owner);
      repo.audit(null, actor, "gmail_disconnected", `organization ${owner}: local credentials cleared; mailbox slot released`);
    }
    return result;
  }).immediate();
}

/** One organization's credentials, complete. Null when anything is missing. */
export interface ConnectionCredentials {
  address: string;
  clientId: string;
  clientSecret: string;
  refreshToken: string;
}

/**
 * The credentials a connection actually holds, or null.
 *
 * `clientSecret` is a property of the OAuth client, and an installation may
 * supply ONE client through the environment for every tenant (the client id is
 * public; the secret is the provider's, not the customer's). A customer's own
 * value always wins. The refresh token is never inherited from anywhere.
 */
export function connectionCredentials(
  connection: MailConnection | null,
  env: { clientSecret?: string } = { clientSecret: process.env.GOOGLE_CLIENT_SECRET?.trim() || process.env.GMAIL_OAUTH_CLIENT_SECRET?.trim() }
): ConnectionCredentials | null {
  if (!connection || connection.lifecycle_state !== "connected") return null;
  const address = connection.address.trim();
  const clientId = connection.client_id.trim();
  const clientSecret = connection.client_secret.trim() || (env.clientSecret ?? "").trim();
  const refreshToken = connection.refresh_token.trim();
  return address && clientId && clientSecret && refreshToken
    ? { address, clientId, clientSecret, refreshToken }
    : null;
}

/** Which pieces of THIS organization's connection are missing, in plain words. */
export function missingConnectionParts(
  connection: MailConnection | null,
  env: { clientSecret?: string } = {}
): string[] {
  const missing: string[] = [];
  if (connection?.lifecycle_state === "needs_reconnect") missing.push("Google authorization — reconnect required");
  else if (connection?.lifecycle_state === "needs_verification") missing.push("Google identity and permissions — verify with Connect with Google");
  if (!connection?.address.trim()) missing.push("mailbox address");
  if (!connection?.client_id.trim()) missing.push("client id");
  if (!(connection?.client_secret.trim() || (env.clientSecret ?? "").trim())) missing.push("client secret");
  if (!connection?.refresh_token.trim()) missing.push("refresh token");
  return missing;
}

/** Is this organization's connection connected (complete and not paused)? */
export function connectionIsConnected(
  connection: MailConnection | null,
  env: { clientSecret?: string } = {}
): boolean {
  if (!connection || connection.disabled === "1" || connection.disabled === "true") return false;
  return mailboxConnectionIsCounted(connection) && connectionCredentials(connection, env) !== null;
}

/**
 * Per-connection sync lock.
 *
 * A Map, not one boolean: two organizations syncing at the same time is the
 * point. `onceAtATime` — the old single-flight guard — serialised the whole
 * installation, so one slow mailbox held every other customer's mail until it
 * finished. A lock here is per organization, and it is released in a `finally`
 * so a thrown error cannot wedge the mailbox forever.
 */
export class ConnectionLocks {
  private readonly inFlight = new Set<number>();

  /** Take the lock for ONE organization. False = that mailbox is already syncing. */
  take(organizationId: number): boolean {
    if (this.inFlight.has(organizationId)) return false;
    this.inFlight.add(organizationId);
    return true;
  }

  release(organizationId: number): void {
    this.inFlight.delete(organizationId);
  }

  isHeld(organizationId: number): boolean {
    return this.inFlight.has(organizationId);
  }

  /** Test/diagnostic view: which organizations hold their lock right now. */
  held(): number[] {
    return [...this.inFlight].sort((a, b) => a - b);
  }
}

/**
 * Run `task` for every item with at most `limit` in flight, preserving nothing
 * about completion order. A rejected task is reported through `onError` and
 * never aborts the rest — that is the whole property this exists for: one
 * failing mailbox must not stop another organization syncing.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  task: (item: T) => Promise<R>,
  onError?: (item: T, error: unknown) => void
): Promise<Array<R | undefined>> {
  const results: Array<R | undefined> = new Array(items.length).fill(undefined);
  const width = Math.max(1, Math.min(Math.floor(limit) || 1, items.length || 1));
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (true) {
      const index = cursor++;
      if (index >= items.length) return;
      try {
        results[index] = await task(items[index]);
      } catch (error) {
        onError?.(items[index], error);
        results[index] = undefined;
      }
    }
  };
  await Promise.all(Array.from({ length: width }, () => worker()));
  return results;
}

/** One poll's verdict, per organization. */
export interface ConnectionSyncResult {
  organizationId: number;
  /** Did this invocation actually run the poll? False = lock held elsewhere. */
  ran: boolean;
  error: Error | null;
  processed: number;
}

export interface ConnectionSyncDeps {
  repo: Repo;
  ctx: PipelineContext;
  /** Environment OAuth client secret, when the installation supplies one. */
  envSecret?: string;
  locks?: ConnectionLocks;
  /** Injectable for the sandbox client used by tests (apiUrl/accessToken). */
  clientFactory?: (credentials: ConnectionCredentials, connection: MailConnection) => GmailClient;
}

/** The mailbox client for ONE connection — always the organization's own. */
export function gmailForConnection(credentials: ConnectionCredentials): GmailClient {
  return new GmailClient(credentials);
}

/**
 * Poll ONE organization's mailbox exactly once.
 *
 * Ownership is bound HERE, before the pipeline sees the message: every fetched
 * email carries `organizationId` = this connection's organization. The pipeline
 * then only chooses a case type within that organization; it never re-derives
 * the tenant from a recipient header.
 */
export async function syncOrganizationMailbox(
  deps: ConnectionSyncDeps,
  organizationId: number,
  opts: {
    lookbackDays?: number;
    pipelineOptions?: PipelineOptions;
  } = {}
): Promise<ConnectionSyncResult> {
  const { repo, ctx, envSecret } = deps;
  const locks = deps.locks ?? new ConnectionLocks();
  if (!locks.take(organizationId)) return { organizationId, ran: false, error: null, processed: 0 };
  try {
    const connection = repo.getMailConnection(organizationId);
    if (!connection) {
      return { organizationId, ran: true, error: new Error("This organization has no mailbox connection."), processed: 0 };
    }
    if (connection.disabled === "1") {
      return { organizationId, ran: true, error: new Error("This organization's mailbox connection is paused."), processed: 0 };
    }
    const credentials = connectionCredentials(connection, { clientSecret: envSecret });
    if (!credentials) {
      return {
        organizationId, ran: true, processed: 0,
        error: new Error(`Mailbox connection incomplete — missing: ${missingConnectionParts(connection, { clientSecret: envSecret }).join(", ")}`),
      };
    }
    // A prior process may have exited after claiming but before completing an
    // email. Reconcile abandoned leases before listing this mailbox again.
    repo.reconcileStaleProcessedClaims(organizationId);
    const client = deps.clientFactory ? deps.clientFactory(credentials, connection) : gmailForConnection(credentials);
    const lookback = opts.lookbackDays ?? resolveLookbackDays(
      { getOrganizationSetting: (orgId: number, key: string, fallback: string) => repo.getOrganizationSetting(orgId, key, fallback) },
      organizationId,
      undefined
    );
    let results: ProcessResult[] = [];
    try {
      results = await ingestNewEmails(client, ctx, lookback, opts.pipelineOptions, organizationId);
    } catch (error) {
      const err = error as Error;
      const classified = classifyGmailError(error);
      const at = new Date().toISOString();
      const safeMessage = classified.outcome === "revoked_token"
        ? "Google authorization is no longer valid; reconnect required."
        : err.message.slice(0, 300);
      repo.recordMailSync(organizationId, connection.generation, { at, error: safeMessage });
      if (classified.outcome === "revoked_token") {
        const transitioned = transitionMailboxConnection(repo, organizationId, "revoke_confirmed", {
          actor: "system", reason: classified.code, expectedGeneration: connection.generation,
        });
        if (transitioned?.lifecycle_state === "needs_reconnect" && transitioned.generation !== connection.generation) {
          log(`connections: organization #${organizationId} authorization revoked; reconnect required`, "warn");
        } else {
          log(`connections: organization #${organizationId} stale invalid_grant observation ignored`, "warn");
        }
      } else {
        repo.audit(null, "system", "mail_sync_failed", `organization ${organizationId}: ${classified.code}`);
        log(`connections: organization #${organizationId} sync failed — ${logField(err.message)}`, "error");
      }
      return { organizationId, ran: true, error: err, processed: 0 };
    }
    repo.recordMailSync(organizationId, connection.generation, { at: new Date().toISOString(), clearError: true });
    log(`connections: organization #${organizationId} synced ${results.length} message(s) from ${logField(connection.address)}`);
    return { organizationId, ran: true, error: null, processed: results.length };
  } finally {
    locks.release(organizationId);
  }
}

/** One poll across every CONNECTED organization, bounded concurrency. */
export async function syncAllMailboxes(
  deps: ConnectionSyncDeps,
  opts: { concurrency?: number } = {}
): Promise<ConnectionSyncResult[]> {
  const { repo } = deps;
  const connected = repo.listMailConnections().filter((connection) => connectionIsConnected(connection, { clientSecret: deps.envSecret }));
  const results = await mapWithConcurrency(
    connected,
    opts.concurrency ?? DEFAULT_SYNC_CONCURRENCY,
    (connection) => syncOrganizationMailbox(deps, connection.organization_id),
    (connection, error) => {
      // A lock held elsewhere is normal; anything else means this connection's
      // poll threw outside its own try/finally and is worth a log line.
      log(`connections: organization #${connection.organization_id} poll aborted — ${logField((error as Error)?.message ?? String(error))}`, "error");
    }
  );
  return results.filter((result): result is ConnectionSyncResult => result !== undefined);
}

/**
 * One-off deep backfill for ONE organization's own mailbox.
 *
 * The window is remembered on that connection so repeating the button is
 * idempotent, and the audit detail names the organization whose mail was pulled
 * — never a shared "history" that could read as someone else's data.
 */
export async function backfillOrganizationMailbox(
  deps: ConnectionSyncDeps,
  organizationId: number,
  days: number,
  opts: { pipelineOptions?: PipelineOptions } = {}
): Promise<ConnectionSyncResult> {
  if (!BACKFILL_WINDOWS.includes(days)) {
    return { organizationId, ran: false, error: new Error("Backfill windows are 30, 90 or 365 days."), processed: 0 };
  }
  const result = await syncOrganizationMailbox(deps, organizationId, { lookbackDays: days, pipelineOptions: opts.pipelineOptions });
  if (result.ran && !result.error) deps.repo.recordMailBackfill(organizationId, days);
  return result;
}

/**
 * Test ONE organization's connection with a real, minimal call. Returns the
 * error in plain words, or null on success — the route shows whichever it got.
 */
export async function testOrganizationConnection(
  deps: Pick<ConnectionSyncDeps, "repo" | "envSecret" | "clientFactory">,
  organizationId: number
): Promise<{ ok: boolean; error: Error | null; messageCount: number }> {
  const { repo, envSecret } = deps;
  const connection = repo.getMailConnection(organizationId);
  if (!connection) {
    return { ok: false, error: new Error("This organization has no mailbox connection yet."), messageCount: 0 };
  }
  const credentials = connectionCredentials(connection, { clientSecret: envSecret });
  if (!credentials) {
    return {
      ok: false, messageCount: 0,
      error: new Error(`Mailbox connection incomplete — missing: ${missingConnectionParts(connection, { clientSecret: envSecret }).join(", ")}`),
    };
  }
  try {
    const client = deps.clientFactory ? deps.clientFactory(credentials, connection) : gmailForConnection(credentials);
    const ids = await client.listRecentMessageIds(1, { perPage: 1, maxPages: 1 });
    return { ok: true, error: null, messageCount: ids.length };
  } catch (error) {
    const err = error as Error;
    // The failure is recorded against THIS connection, not a shared row, so
    // one tenant's broken mailbox never shows as another tenant's error.
    repo.recordMailSync(organizationId, connection.generation, { at: new Date().toISOString(), error: err.message });
    return { ok: false, error: err, messageCount: 0 };
  }
}
