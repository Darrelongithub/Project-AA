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
import { GmailClient } from "./gmailClient";
import { ingestNewEmails } from ".";
import type { PipelineContext } from "../pipeline/adapters";
import type { PipelineOptions } from "../pipeline";
import type { ProcessResult } from "../types";
import { log, logField } from "../util/log";
import { BACKFILL_WINDOWS, resolveLookbackDays } from "./sync";

/** How many mailboxes are polled at once. Deliberately small: a mailbox that
 *  hangs costs (concurrency × timeout), not the whole tick. */
export const DEFAULT_SYNC_CONCURRENCY = 3;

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
  if (!connection) return null;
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
  if (!connection || connection.disabled === "1") return false;
  return connectionCredentials(connection, env) !== null;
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
      repo.recordMailSync(organizationId, connection.generation, { at: new Date().toISOString(), error: err.message });
      repo.audit(null, "system", "mail_sync_failed", `organization ${organizationId}: ${err.message.slice(0, 200)}`);
      log(`connections: organization #${organizationId} sync failed — ${logField(err.message)}`, "error");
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
