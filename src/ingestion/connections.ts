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
import { PlanLimitExceededError, SUBSCRIPTION_PLAN } from "../billing/plans";
import { GmailClient, classifyGmailError } from "./gmailClient";
import { ingestNewEmails } from ".";
import type { PipelineContext } from "../pipeline/adapters";
import type { PipelineOptions } from "../pipeline";
import type { ProcessResult } from "../types";
import { log, logField } from "../util/log";
import { BACKFILL_WINDOWS, clampLookbackDays, resolveLookbackDays } from "./sync";
import { processingExhaustedSince, processingExhaustionOutcome, widenedResumeLookback } from "../billing/processing";
import { usageMonth } from "../billing/credit-terms";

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
    // Provider verification is guarded the same way (F-01/F-09 pattern): when
    // the checks ran against generation N and the row has since changed, the
    // completion is stale news — it is audited and ignored, never written over
    // the newer row.
    if (event !== "revoke_confirmed" && input.expectedGeneration !== undefined
      && (!existing || existing.generation !== input.expectedGeneration)) {
      repo.audit(null, actor, "gmail_stale_verification_ignored",
        `organization ${owner}: verification completed for generation ${input.expectedGeneration}; current generation ${existing?.generation ?? "missing"} was not changed`);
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
      if (process.env.BILLING_ENFORCEMENT === "enforce") {
        // Mirror the route-level allowance using the same lifecycle predicate.
        // A counted row is this organization's existing slot, so reconnect or
        // address replacement reuses it; needs_verification/disconnected rows
        // do not occupy it. Keep this check inside the lifecycle authority so a
        // future direct caller cannot bypass the route preflight.
        const countedRows = repo.db.prepare(`SELECT lifecycle_state,address,client_id,client_secret,refresh_token
          FROM organization_mail_connections WHERE organization_id=?`).all(owner) as Array<
            Pick<MailConnection, "lifecycle_state" | "address" | "client_id" | "client_secret" | "refresh_token">
          >;
        const used = countedRows.filter(mailboxConnectionIsCounted).length;
        const projected = used + (mailboxConnectionIsCounted(existing) ? 0 : 1);
        if (projected > SUBSCRIPTION_PLAN.limits.mailboxConnections) {
          throw new PlanLimitExceededError("mailboxConnections", used, SUBSCRIPTION_PLAN.limits.mailboxConnections);
        }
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
        lifecycleReason: input.reason ?? "authorized",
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
 * The credentials a connection actually holds, or null — regardless of
 * lifecycle state. The `lifecycle_state` gate belongs to `connectionCredentials`
 * below; provider verification needs the same fields for a row that is not yet
 * `connected`, and polling/sending must never use this raw form.
 */
function completeConnectionCredentials(
  connection: MailConnection,
  env: { clientSecret?: string }
): ConnectionCredentials | null {
  const address = connection.address.trim();
  const clientId = connection.client_id.trim();
  const clientSecret = connection.client_secret.trim() || (env.clientSecret ?? "").trim();
  const refreshToken = connection.refresh_token.trim();
  return address && clientId && clientSecret && refreshToken
    ? { address, clientId, clientSecret, refreshToken }
    : null;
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
  return completeConnectionCredentials(connection, env);
}

/** Which pieces of THIS organization's connection are missing, in plain words. */
export function missingConnectionParts(
  connection: MailConnection | null,
  env: { clientSecret?: string } = {}
): string[] {
  const missing: string[] = [];
  if (connection?.lifecycle_state === "needs_reconnect") missing.push("Google authorization — reconnect required");
  else if (connection?.lifecycle_state === "needs_verification") missing.push("Google identity and permissions — press Verify in Settings → Connections");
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
  /** Plain-language no-listing result for an exhausted processing allowance. */
  outcome?: string;
}

export interface ConnectionSyncDeps {
  repo: Repo;
  ctx: PipelineContext;
  /** Environment OAuth client secret, when the installation supplies one. */
  envSecret?: string;
  locks?: ConnectionLocks;
  /** Injectable for the sandbox client used by tests (apiUrl/accessToken). */
  clientFactory?: (credentials: ConnectionCredentials, connection: MailConnection) => GmailClient;
  /** Injectable UTC clock for allowance reset/resume tests. */
  clock?: () => Date;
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
    now?: Date;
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
    const now = opts.now ?? deps.clock?.() ?? new Date();
    const exhausted = processingExhaustionOutcome(repo.db, organizationId, now);
    if (exhausted) {
      return { organizationId, ran: true, error: null, processed: 0, outcome: exhausted };
    }
    const exhaustedSince = processingExhaustedSince(repo.db, organizationId);
    const monthStart = usageMonth(now);
    const resuming = Boolean(exhaustedSince && Date.parse(exhaustedSince) < Date.parse(monthStart));
    const configuredLookback = opts.lookbackDays === undefined
      ? resolveLookbackDays(
        { getOrganizationSetting: (orgId: number, key: string, fallback: string) => repo.getOrganizationSetting(orgId, key, fallback) },
        organizationId,
        undefined
      )
      : clampLookbackDays(opts.lookbackDays);
    const lookback = resuming
      ? widenedResumeLookback(configuredLookback, exhaustedSince, now)
      : configuredLookback;
    // D2 RECONNECT FLOOR. `opts.lookbackDays` is the OPERATOR-EXPLICIT backfill
    // (backfillOrganizationMailbox and the CLI/wizard paths), which is allowed
    // to pull pre-disconnect history on purpose and so ignores the floor.
    // Everything else — the ordinary poll, the allowance-resume widening above
    // — is a normal sync and never processes mail received before the floor.
    const reconnectFloorAt = opts.lookbackDays !== undefined ? null : repo.getReconnectFloorAt(organizationId);
    // A prior process may have exited after claiming but before completing an
    // email. Reconcile abandoned leases before listing this mailbox again.
    repo.reconcileStaleProcessedClaims(organizationId);
    const client = deps.clientFactory ? deps.clientFactory(credentials, connection) : gmailForConnection(credentials);
    let results: ProcessResult[] = [];
    const pipelineOptions: PipelineOptions = {
      autoMissingDocsEmails: opts.pipelineOptions?.autoMissingDocsEmails ?? true,
      autoStatusAnswers: opts.pipelineOptions?.autoStatusAnswers ?? true,
      now,
    };
    try {
      results = await ingestNewEmails(client, ctx, lookback, pipelineOptions, organizationId, resuming, reconnectFloorAt);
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
  const generation = deps.repo.getMailConnection(organizationId)?.generation;
  const result = await syncOrganizationMailbox(deps, organizationId, { lookbackDays: days, pipelineOptions: opts.pipelineOptions });
  if (result.ran && !result.error && generation !== undefined) {
    deps.repo.recordMailBackfill(organizationId, days, generation);
  }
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

// ── Settings verification (R-47-1) ──────────────────────────────────────────

/** The exact scope set the OAuth callback requests and verifies. Kept in lock
 *  step with `src/web/server.ts`; an identifier Google returns that looks like
 *  a Gmail scope but is not one of these stops verification for owner review. */
export const REQUIRED_GMAIL_SCOPES = [
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/gmail.send",
] as const;

/** Why a verification attempt did not promote the mailbox. Plain-words staff
 *  messaging comes from `MailboxVerifyResult.message`; this is for callers and
 *  tests that need the machine-readable reason. */
export type MailboxVerifyFailure =
  | "no_connection"
  | "not_verifiable"
  | "incomplete"
  | "refresh_failed"
  | "tokeninfo_unavailable"
  | "unexpected_scopes"
  | "missing_scopes"
  | "invalid_profile"
  | "identity_mismatch"
  | "invalid_grant"
  | "stale"
  | "not_configured"
  | "error";

export interface MailboxVerifyResult {
  /** The checks passed (or the row was already verified). */
  ok: boolean;
  /** True only when THIS call transitioned the row to `connected`. */
  promoted: boolean;
  failure?: MailboxVerifyFailure;
  /** Staff-safe wording for the settings screen. Never contains secrets. */
  message: string;
}

/**
 * Verify ONE organization's saved-but-unverified mailbox against Google, and
 * promote it to `connected` only when every provider check passes.
 *
 * This is the ONLY path from `needs_verification` to `connected` other than a
 * full OAuth callback re-authorization — no operator attestation promotes a
 * row (owner decision 2026-12-16). The checks mirror the OAuth callback:
 *
 *   1. refresh an access token through the (injected/stubbed) client factory;
 *   2. read the granted scope set from Google's tokeninfo with that token;
 *   3. an unexpected Gmail scope identifier stops for owner review;
 *   4. both required scopes (`gmail.readonly`, `gmail.send`) must be granted;
 *   5. the Gmail profile address must match the saved mailbox address.
 *
 * A tokeninfo outage is a retryable failure: nothing is saved or changed.
 * Only when ALL checks pass does the row transition through
 * `transitionMailboxConnection(..., "connect", …)` with `grantedScopes`,
 * `verifiedAt`, `reason` and the `expectedGeneration` captured before the
 * checks — a row that changed mid-check fails the generation guard, is left
 * untouched and is audited (`gmail_stale_verification_ignored`).
 *
 * A provider-confirmed `invalid_grant` on refresh moves the row to
 * `needs_reconnect` (counted 0): the counting table already counts
 * `needs_verification` at 0, so no billing state changes — the transition
 * only records that Google rejected the grant and reconnect is required.
 *
 * This never runs on an already-`connected` row (idempotent no-op) and a bare
 * connectivity test / message listing can never promote anything: promotion
 * requires this full check.
 */
export async function verifyOrganizationMailbox(
  deps: Pick<ConnectionSyncDeps, "repo" | "envSecret" | "clientFactory">,
  organizationId: number,
  opts: { actor: string }
): Promise<MailboxVerifyResult> {
  const { repo, envSecret } = deps;
  const actor = opts.actor || "system";
  const connection = repo.getMailConnection(organizationId);
  if (!connection) {
    return {
      ok: false, promoted: false, failure: "no_connection",
      message: "There is no mailbox connection for this organization yet — save the mailbox address and credentials first.",
    };
  }
  if (connection.lifecycle_state === "connected") {
    return { ok: true, promoted: false, message: "This mailbox is already verified by Google — no further verification is needed." };
  }
  if (connection.lifecycle_state !== "needs_verification") {
    return {
      ok: false, promoted: false, failure: "not_verifiable",
      message: connection.lifecycle_state === "needs_reconnect"
        ? "Not connected: Google authorization needs reconnecting. Press “Connect with Google…” to restore this mailbox."
        : "This mailbox connection was disconnected — save the mailbox credentials again before verifying.",
    };
  }
  const expectedGeneration = connection.generation;
  const credentials = completeConnectionCredentials(connection, { clientSecret: envSecret });
  if (!credentials) {
    return {
      ok: false, promoted: false, failure: "incomplete",
      message: `This mailbox cannot be verified yet — it is missing: ${missingConnectionParts(connection, { clientSecret: envSecret }).join(", ")}.`,
    };
  }
  const client = deps.clientFactory ? deps.clientFactory(credentials, connection) : gmailForConnection(credentials);

  /** Provider confirmed the grant is dead: needs_reconnect, counted 0. */
  const invalidGrant = (code: string): MailboxVerifyResult => {
    const revoked = transitionMailboxConnection(repo, organizationId, "revoke_confirmed", {
      actor, reason: code, expectedGeneration,
    });
    if (revoked?.lifecycle_state === "needs_reconnect" && revoked.lifecycle_reason === "invalid_grant_confirmed") {
      return {
        ok: false, promoted: false, failure: "invalid_grant",
        message: "Google rejected this mailbox's refresh token (invalid_grant), so it could not be verified. Nothing was verified — reconnect this mailbox with “Connect with Google…” to restore it.",
      };
    }
    return staleResult();
  };

  const staleResult = (): MailboxVerifyResult => ({
    ok: false, promoted: false, failure: "stale",
    message: "This mailbox connection changed while it was being verified; nothing was changed. Verify the current connection again.",
  });

  try {
    // 1. A fresh access token through the same client the mailbox uses — the
    //    refresh itself is the provider's answer about the grant's validity.
    const accessToken = await client.getAccessToken();

    // 2. The actual granted scope set, from tokeninfo — never inferred from
    //    what this deployment asked for. An outage changes nothing (F-13).
    let infoResponse: Response;
    try {
      infoResponse = await fetch(`https://oauth2.googleapis.com/tokeninfo?access_token=${encodeURIComponent(accessToken)}`, {
        method: "GET", signal: AbortSignal.timeout(10_000),
      });
    } catch {
      repo.audit(null, actor, "gmail_verify_tokeninfo_unavailable",
        `organization ${organizationId}: Google permission verification could not be reached; nothing was changed`);
      return {
        ok: false, promoted: false, failure: "tokeninfo_unavailable",
        message: "Google could not verify the Gmail permissions just now. Nothing was changed; try again shortly.",
      };
    }
    if (!infoResponse.ok) {
      repo.audit(null, actor, "gmail_verify_tokeninfo_unavailable",
        `organization ${organizationId}: Google permission verification returned HTTP ${infoResponse.status}; nothing was changed`);
      return {
        ok: false, promoted: false, failure: "tokeninfo_unavailable",
        message: "Google could not verify the Gmail permissions just now. Nothing was changed; try again shortly.",
      };
    }
    const tokenInfo = await infoResponse.json() as { scope?: string };
    const grantedScopes = typeof tokenInfo.scope === "string" ? [...new Set(tokenInfo.scope.trim().split(/\s+/).filter(Boolean))].sort() : [];

    // 3. The callback's unexpected-identifier stop rule, verbatim: an
    //    identifier that LOOKS like a Gmail scope but is not one of the two
    //    expected strings stops for owner review — it is not a scope denial.
    const scopeIdentifiersUnexpected = grantedScopes.some((scope) =>
      (/gmail\.(readonly|send)$/i.test(scope) || /\/auth\/gmail\./i.test(scope)) && !(REQUIRED_GMAIL_SCOPES as readonly string[]).includes(scope));
    if (scopeIdentifiersUnexpected) {
      repo.audit(null, actor, "gmail_verify_scope_strings_unexpected",
        `organization ${organizationId}: Google permission identifiers differed from the expected values; verification stopped for owner review`);
      return {
        ok: false, promoted: false, failure: "unexpected_scopes",
        message: "Google returned an unexpected Gmail permission identifier. Nothing was changed; an owner must review the permission mapping before retrying.",
      };
    }

    // 4. Both required scopes must be present.
    if (REQUIRED_GMAIL_SCOPES.some((scope) => !grantedScopes.includes(scope))) {
      repo.audit(null, actor, "gmail_verify_rejected_scope",
        `organization ${organizationId}: Google did not grant the required Gmail read and send access; nothing was changed`);
      return {
        ok: false, promoted: false, failure: "missing_scopes",
        message: "Google did not grant both required permissions to read and send Gmail. Nothing was changed; reconnect and approve both permissions.",
      };
    }

    // 5. The provider-verified profile address must be the saved mailbox.
    const profile = await client.getProfile();
    const verifiedAddress = String(profile.emailAddress ?? "").trim().toLowerCase();
    if (!verifiedAddress || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(verifiedAddress)) {
      repo.audit(null, actor, "gmail_verify_rejected_profile",
        `organization ${organizationId}: Gmail returned no usable profile address; nothing was changed`);
      return {
        ok: false, promoted: false, failure: "invalid_profile",
        message: "Google could not verify the mailbox address. Nothing was changed; try verifying again shortly.",
      };
    }
    const savedAddress = connection.address.trim().toLowerCase();
    if (verifiedAddress !== savedAddress) {
      repo.audit(null, actor, "gmail_verify_rejected_identity",
        `organization ${organizationId}: Google verified a different mailbox address than the saved one; nothing was changed`);
      return {
        ok: false, promoted: false, failure: "identity_mismatch",
        message: `Google verified a different mailbox (${verifiedAddress}) than the one saved for this organization (${savedAddress}). Nothing was changed; save the correct mailbox address or reconnect with the mailbox you intend to use.`,
      };
    }

    // All checks passed — promote, generation-guarded against a row that
    // changed while the provider checks were running.
    const saved = transitionMailboxConnection(repo, organizationId, "connect", {
      actor,
      address: connection.address.trim(),
      grantedScopes: grantedScopes.join(" "),
      verifiedAt: new Date().toISOString(),
      reason: "google_identity_and_scopes_verified",
      expectedGeneration,
    });
    if (!saved || saved.lifecycle_state !== "connected" || saved.lifecycle_reason !== "google_identity_and_scopes_verified") {
      // The transition already audited gmail_stale_verification_ignored.
      return staleResult();
    }
    repo.audit(null, actor, "gmail_verify_promoted",
      `organization ${organizationId}: Google verified mailbox identity and required read/send scopes; connection promoted to connected`);
    return {
      ok: true, promoted: true,
      message: `Gmail verified for ${saved.address} — Google confirmed the mailbox identity and the required read and send access. This mailbox will now be polled.`,
    };
  } catch (error) {
    const classified = classifyGmailError(error);
    if (classified.outcome === "revoked_token") return invalidGrant(classified.code);
    // A transient refresh/tokeninfo failure: retryable, nothing saved.
    repo.audit(null, actor, "gmail_verify_failed",
      `organization ${organizationId}: ${classified.code}`);
    return {
      ok: false, promoted: false, failure: "refresh_failed",
      message: "Google could not verify this mailbox just now; nothing was changed. Try again shortly.",
    };
  }
}
