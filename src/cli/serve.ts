/**
 * `npm run serve` — the staff web console + public status page.
 *
 * In mock mode it runs fully offline (no Gmail/Gemini needed).
 * In live mode every organization with its own connected mailbox is polled
 * every 60 s, each through that organization's OWN credentials, and each with
 * its own lock and its own last-sync state.
 *
 * There is no installation-wide mailbox any more. `MODE=live` with `GMAIL_*`
 * in the environment is still supported for a single-customer deployment: the
 * environment mailbox is attached to the organization that owns the install
 * (the first organization) as that organization's connection — it is never a
 * shared credential other tenants can borrow.
 */
import { loadConfig } from "../config";
import { envInt } from "../util/envnum";
import { openDb } from "../db/db";
import { Repo } from "../db/repo";
import { seedDefaults } from "../db/seed";
import { seedDemoOrganization } from "../db/demoOrg";
import { seedDemoClearingOrganization } from "../db/demoClearing";
import { buildAdapters, type PipelineContext } from "../pipeline/adapters";
import { GmailSender } from "../ingestion/sender";
import {
  backfillOrganizationMailbox,
  ConnectionLocks,
  missingConnectionParts,
  syncAllMailboxes,
  syncOrganizationMailbox,
  testOrganizationConnection,
  type ConnectionSyncDeps,
  type ConnectionSyncResult,
} from "../ingestion/connections";
import { createApp, runEscalationSweep } from "../web/server";
import { onceAtATime } from "../util/once";
import { log, logField } from "../util/log";
import { runBillingSweep } from "../billing/service";

/**
 * Environment credentials, when the deployment supplies one mailbox there.
 *
 * These are NOT a shared installation sender: they are adopted as the FIRST
 * organization's own connection on boot, and only when that organization has
 * none of its own. A customer's saved connection always wins.
 */
type EnvMailbox = { address: string; clientId: string; clientSecret: string; refreshToken: string };

function adoptEnvironmentMailbox(repo: Repo, env: EnvMailbox): number | null {
  const owner = repo.listOrganizations()[0]?.id;
  if (!owner) return null;
  const existing = repo.getMailConnection(owner);
  if (existing?.refresh_token.trim() && existing.client_id.trim()) return null; // never overwrite a saved connection
  repo.saveMailConnection(owner, {
    address: env.address,
    clientId: env.clientId,
    clientSecret: env.clientSecret,
    refreshToken: env.refreshToken,
  });
  repo.audit(null, "system", "mail_connection_from_environment",
    `organization ${owner}: the environment mailbox (${logField(env.address, 120)}) was adopted as this organization's connection`);
  return owner;
}

async function main(): Promise<void> {
  const cfg = loadConfig();
  const repo = new Repo(openDb(cfg.dbPath));
  // Preserve a minimal fatal-runtime marker in the existing audit table. The
  // monitor observes the exception without suppressing Node's normal exit;
  // stack/message details remain in process logs, not tenant-visible data.
  process.on("uncaughtExceptionMonitor", (error, origin) => {
    try { repo.audit(null, "system", "process_crash", `${origin}: ${error.name}`); }
    catch { /* best effort when the database itself is part of the failure */ }
  });
  seedDefaults(repo, { live: cfg.mode === "live" });
  // DEMO: opt-in second organization, seeded alongside Organization #1.
  if (process.env.SEED_DEMO_ORG === "1") {
    const demo = seedDemoOrganization(repo);
    log(`serve: demo organization #${demo.organizationId} ${demo.created ? "seeded" : "present"}`);
  }
  // DEMO CLEARING: opt-in Kilindini Clearing demo, seeded alongside the others.
  if (process.env.SEED_DEMO_CLEARING === "1") {
    const clearing = await seedDemoClearingOrganization(repo);
    log(`serve: demo clearing organization #${clearing.organizationId} ${clearing.created ? "seeded" : "present"}`);
  }

  const envSecret = process.env.GOOGLE_CLIENT_SECRET?.trim() || process.env.GMAIL_OAUTH_CLIENT_SECRET?.trim() || undefined;
  if (cfg.mode === "live" && cfg.gmail) {
    const owned = adoptEnvironmentMailbox(repo, cfg.gmail);
    if (owned !== null) log(`serve: live mode — environment mailbox attached to organization #${owned}`);
    else if (repo.getMailConnection(repo.listOrganizations()[0]?.id ?? 0)) log("serve: a saved connection exists — the environment mailbox was not adopted");
    else log("serve: no organization exists yet, so the environment mailbox has no owner; connect mail after first-run setup", "warn");
  }

  // ONE sender for every organization: it resolves the tenant's OWN connection
  // per send and refuses when that tenant has none.
  const sender = new GmailSender({ repo, envSecret });
  const adapters = buildAdapters(cfg, sender, repo);
  const ctx: PipelineContext = { repo, adapters, jsonlPath: cfg.logToFile ? "./logs/decisions.jsonl" : undefined };

  const locks = new ConnectionLocks();
  const deps: ConnectionSyncDeps = { repo, ctx, envSecret, locks };
  const pipelineOptions = { autoMissingDocsEmails: cfg.autoMissingDocsEmails, autoStatusAnswers: cfg.autoStatusAnswers };

  // One poll across every connected organization. Per-connection locks mean a
  // manual sync for one tenant never waits on another tenant's poll, and a
  // failing mailbox is reported on its own connection without stopping the rest.
  const pollAll = async (): Promise<Error | null> => {
    const results = await syncAllMailboxes(deps);
    const failed = results.filter((result) => result.error);
    if (failed.length) {
      log(`serve: ${failed.length} mailbox connection(s) failed this pass`, "error");
      return failed[0].error;
    }
    return null;
  };

  // Overlap guard for the WHOLE tick (per-connection locks are inside it): a
  // slow pass must never let the next 60 s tick stack a second pass on top.
  const guardedPoll = onceAtATime(pollAll);

  /** Settings → "Sync now" for the acting administrator's own organization. */
  const syncOne = async (organizationId: number): Promise<{ ran: boolean; result: Error | null }> => {
    if (!repo.getMailConnection(organizationId)) {
      return { ran: true, result: new Error("No mailbox is connected for this organization yet.") };
    }
    const result: ConnectionSyncResult = await syncOrganizationMailbox(deps, organizationId, { pipelineOptions });
    return { ran: result.ran, result: result.error };
  };

  /** Settings → "Pull older mail" for the acting administrator's own organization. */
  const backfillOne = async (organizationId: number, days: number): Promise<{ ran: boolean; result: Error | null }> => {
    const result = await backfillOrganizationMailbox(deps, organizationId, days, { pipelineOptions });
    return { ran: result.ran, result: result.error };
  };

  const app = createApp({
    repo,
    ctx,
    organizationSync: syncOne,
    organizationBackfill: backfillOne,
    organizationConnectionTest: (organizationId: number) => testOrganizationConnection({ repo, envSecret }, organizationId),
    gmailConfigured: cfg.mode === "live",
    gmailAddress: cfg.gmail?.address,
  });

  const port = cfg.port;
  app.listen(port, "0.0.0.0", () => {
    log(`serve: listening on http://0.0.0.0:${port}`);
    const anyConnection = repo.listMailConnections().some((connection) => connection.refresh_token.trim() && connection.address.trim());
    if (!anyConnection) {
      log(
        "serve: MAIL IS NOT CONNECTED for any organization — automated replies are held as queued drafts and NOT delivered. " +
        "Each organization connects its own mailbox under Settings → Connections.",
        "warn"
      );
    } else {
      const connected = repo.listMailConnections()
        .filter((connection) => connection.refresh_token.trim() && connection.address.trim())
        .map((connection) => `#${connection.organization_id} (${logField(connection.address, 80)})`);
      log(`serve: ${connected.length} mailbox connection(s) will be polled: ${connected.join(", ")}`);
    }
    log(`serve: staff console → /login — on a fresh install you name your organization and create the administrator account on first visit`);
    log(`serve: a fresh workspace is empty — configure case types, checklists and rules before connecting mail`);
  });

  // Escalation sweep every 5 minutes (feature 29). The window is re-read
  // each sweep per organization, so one customer's target hours never move
  // another customer's clock.
  setInterval(() => {
    try {
      // A corrupt setting must not poison the sweep's audit trail (NaN window).
      const fallback = envInt(process.env.ESCALATION_HOURS, 8);
      runEscalationSweep(repo, fallback);
    } catch (e) {
      log(`escalation sweep failed: ${logField((e as Error).message)}`, "error");
    }
  }, 5 * 60_000);

  // Follow-up ladder sweep every 2 minutes (v3 feature 13).
  const { runFollowUpSweep } = await import("../followups");
  setInterval(() => {
    runFollowUpSweep(repo, ctx).catch((e) =>
      log(`followup sweep failed: ${logField((e as Error).message)}`, "error")
    );
  }, 2 * 60_000);

  // Paystack renewals and card-verification refunds are reconciled every minute.
  // A single-flight guard prevents duplicate sweeps in this process; provider
  // references/idempotency keys also make process restarts safe.
  const billingSweep = onceAtATime(async () => { await runBillingSweep(repo); });
  const runBilling = (): void => {
    void billingSweep().catch(() => log("billing sweep failed; pending items will be retried", "error"));
  };
  runBilling();
  setInterval(runBilling, 60_000);

  // Live inbox polling, one connection at a time inside the pass. Runs always:
  // a mailbox connected from Settings is picked up by the next tick.
  await guardedPoll();
  setInterval(() => { void guardedPoll(); }, 60_000);

  // Report which organizations are still missing part of their connection, so
  // an operator can see a half-configured tenant without opening the console.
  for (const connection of repo.listMailConnections()) {
    const missing = missingConnectionParts(connection, { clientSecret: envSecret });
    if (missing.length && connection.address.trim()) {
      log(`serve: organization #${connection.organization_id} mailbox is incomplete — missing: ${missing.join(", ")}`, "warn");
    }
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
