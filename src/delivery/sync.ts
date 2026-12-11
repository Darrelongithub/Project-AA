/**
 * Durable per-connection sync: each connected organization is synced
 * independently with its own lock, checkpoint and run record. One broken
 * mailbox never blocks the others. Bounded concurrency (default 3).
 * Controlled polling only — Pub/Sub is not a prerequisite.
 */
import type { Repo } from "../db/repo";
import type { PipelineContext } from "../pipeline/adapters";
import type { PipelineOptions } from "../pipeline";
import { ingestNewEmails } from "../ingestion";
import { classifyGmailError } from "../ingestion/gmailClient";
import type { ConnectionRegistry } from "./registry";
import { log, logField } from "../util/log";

export interface SyncOutcome {
  organizationId: number;
  outcome: "succeeded" | "failed" | "skipped";
  seen: number;
  processed: number;
  error?: string;
  errorCode?: string;
}

const inFlight = new Set<number>();

export async function syncConnection(
  repo: Repo,
  registry: ConnectionRegistry,
  ctx: PipelineContext,
  organizationId: number,
  lookbackDays: number,
  opts?: PipelineOptions,
): Promise<SyncOutcome> {
  if (inFlight.has(organizationId)) {
    const runId = repo.startSyncRun(organizationId, repo.getConnection(organizationId)?.id ?? null);
    repo.finishSyncRun(runId, "skipped", { error: "A sync for this mailbox is already running." });
    return { organizationId, outcome: "skipped", seen: 0, processed: 0, error: "already running" };
  }
  const client = registry.clientForOrg(organizationId);
  const connection = repo.getConnection(organizationId);
  const runId = repo.startSyncRun(organizationId, connection?.id ?? null);
  if (!client) {
    repo.finishSyncRun(runId, "skipped", { error: "No connected mailbox for this workspace." });
    return { organizationId, outcome: "skipped", seen: 0, processed: 0, error: "not connected" };
  }
  inFlight.add(organizationId);
  if (connection && connection.status === "connected") {
    repo.setConnectionStatus(organizationId, "syncing");
  }
  try {
    const results = await ingestNewEmails(client, ctx, lookbackDays, opts, { organizationId });
    const processed = results.filter((r) => !r.skipped).length;
    repo.recordConnectionSync(organizationId, { checkpoint: new Date().toISOString() });
    repo.finishSyncRun(runId, "succeeded", { seen: results.length, processed });
    log(`sync: org ${organizationId} (${logField(client.address)}) — ${results.length} seen, ${processed} processed`);
    return { organizationId, outcome: "succeeded", seen: results.length, processed };
  } catch (e) {
    const classified = classifyGmailError(e);
    const message = classified.message.slice(0, 300);
    repo.recordConnectionSync(organizationId, { error: message, errorCode: classified.code });
    repo.finishSyncRun(runId, "failed", { errorCode: classified.code, error: message });
    log(`sync: org ${organizationId} failed (${classified.code}): ${logField(message)}`, "error");
    return { organizationId, outcome: "failed", seen: 0, processed: 0, error: message, errorCode: classified.code };
  } finally {
    inFlight.delete(organizationId);
  }
}

export async function syncAllConnections(
  repo: Repo,
  registry: ConnectionRegistry,
  ctx: PipelineContext,
  lookbackDays: number,
  opts?: PipelineOptions,
  concurrency = 3,
): Promise<SyncOutcome[]> {
  const orgIds = new Set<number>();
  for (const connection of repo.listConnectedConnections()) orgIds.add(connection.organization_id);
  // Legacy owner with a legacy client but no connection row yet.
  const legacyOwner = registry.legacyOwner();
  if (legacyOwner !== null && registry.clientForOrg(legacyOwner)) orgIds.add(legacyOwner);
  const ids = [...orgIds];
  const outcomes: SyncOutcome[] = new Array(ids.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, Math.max(1, ids.length)) }, async () => {
    while (next < ids.length) {
      const index = next++;
      outcomes[index] = await syncConnection(repo, registry, ctx, ids[index], lookbackDays, opts);
    }
  });
  await Promise.all(workers);
  return outcomes;
}
