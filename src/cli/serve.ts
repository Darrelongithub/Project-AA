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
import { buildAdapters, MockSender, type EmailSender, type PipelineContext } from "../pipeline/adapters";
import { GmailSender } from "../ingestion/sender";
import {
  backfillOrganizationMailbox,
  ConnectionLocks,
  connectionIsConnected,
  missingConnectionParts,
  syncAllMailboxes,
  syncOrganizationMailbox,
  testOrganizationConnection,
  verifyOrganizationMailbox,
  type ConnectionSyncDeps,
  type ConnectionSyncResult,
  type MailboxVerifyResult,
} from "../ingestion/connections";
import { createApp, runEscalationSweep } from "../web/server";
import { onceAtATime } from "../util/once";
import { log, logField } from "../util/log";
import { runCreditSweep } from "../billing/credit-maintenance";
import { runBillingSweep } from "../billing/service";
import { describeFinding, preflight } from "../util/preflight";
import { AiDeferredWorker } from "../ai/deferred";

/** Is this process a restore drill? Then it must never reach the outside. */
const restoreDrill = process.env.RESTORE_DRILL === "1";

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
  // A complete credential tuple is not provider verification (F-05): the row
  // lands in needs_verification, uncounted and unpollable, until Google
  // confirms identity and scopes through the Settings verification action.
  repo.audit(null, "system", "mail_connection_from_environment",
    `organization ${owner}: the environment mailbox (${logField(env.address, 120)}) was adopted as this organization's connection — saved but unverified; it must be verified in Settings → Connections before it polls`);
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

  // BOOT CHECKS: configuration problems that are silent at runtime become log
  // lines here. Only impossible combinations stop the boot.
  const findings = preflight(process.env);
  for (const finding of findings) log(describeFinding(finding), finding.level === "error" ? "error" : "warn");
  if (findings.some((finding) => finding.level === "error")) {
    log("serve: refusing to start with an invalid configuration (see the config_* lines above)", "error");
    process.exit(1);
  }

  // BOOTSTRAP: installations that predate the platform console have no
  // operator. PLATFORM_ADMIN_USERNAME names an existing administrator once;
  // after that the role is managed in the console.
  const bootstrapUsername = (process.env.PLATFORM_ADMIN_USERNAME ?? "").trim();
  if (bootstrapUsername && repo.platformAdminCount() === 0) {
    if (repo.bootstrapPlatformAdmin(bootstrapUsername)) {
      repo.audit(null, "system", "platform_admin_granted", `${bootstrapUsername} (PLATFORM_ADMIN_USERNAME)`);
      log(`serve: "${bootstrapUsername}" promoted to platform administrator (no operator existed)`);
    } else {
      log(`serve: PLATFORM_ADMIN_USERNAME names no account ("${bootstrapUsername}")`, "warn");
    }
  }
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
    if (owned !== null) log(`serve: live mode — environment mailbox attached to organization #${owned} (saved, unverified — verify it in Settings → Connections before it polls)`);
    else if (repo.getMailConnection(repo.listOrganizations()[0]?.id ?? 0)) log("serve: a saved connection exists — the environment mailbox was not adopted");
    else log("serve: no organization exists yet, so the environment mailbox has no owner; connect mail after first-run setup", "warn");
  }

  // ONE sender for every organization: it resolves the tenant's OWN connection
  // per send and refuses when that tenant has none. A restore drill gets the
  // recording sender instead, so a restored copy can never mail a customer.
  const sender: EmailSender = cfg.mode !== "live" || restoreDrill ? new MockSender() : new GmailSender({ repo, envSecret });
  const adapters = buildAdapters(cfg, sender, repo);
  const ctx: PipelineContext = { repo, adapters, jsonlPath: cfg.logToFile ? "./logs/decisions.jsonl" : undefined };

  // Optional in-process deferred worker. It never dispatches live provider work
  // unless an approved policy and trusted platform-managed adapter are present.
  if (adapters.aiRuntime?.config.enabled && adapters.aiRuntime.providers.size > 0) {
    const deferredWorker = new AiDeferredWorker({ db: repo.db, repo, runtime: adapters.aiRuntime });
    const interval = Number(process.env.AI_DEFERRED_WORKER_INTERVAL_MS ?? "30000");
    const delay = Number.isSafeInteger(interval) && interval >= 1_000 && interval <= 900_000 ? interval : 30_000;
    const timer = setInterval(() => {
      void deferredWorker.processOnce().catch((error) => log(`serve: deferred AI pass failed: ${error instanceof Error ? error.name : "unknown"}`, "error"));
    }, delay);
    timer.unref();
    log(`serve: deferred AI worker enabled; interval_ms=${delay}`);
  }

  const locks = new ConnectionLocks();
  const deps: ConnectionSyncDeps = { repo, ctx, envSecret, locks };
  const pipelineOptions = { autoMissingDocsEmails: cfg.autoMissingDocsEmails, autoStatusAnswers: cfg.autoStatusAnswers };

  // One poll across every connected organization. Per-connection locks mean a
  // manual sync for one tenant never waits on another tenant's poll, and a
  // failing mailbox is reported on its own connection without stopping the rest.
  const pollAll = async (): Promise<Error | null> => {
    if (cfg.mode !== "live" || restoreDrill) return null;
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
  const syncOne = async (organizationId: number): Promise<{ ran: boolean; result: Error | null; outcome?: string }> => {
    if (cfg.mode !== "live") return { ran: false, result: new Error("Mock mode: mailbox sync is disabled. Set MODE=live to sync mail.") };
    if (restoreDrill) return { ran: false, result: new Error("Restore drill: live mailbox polling is disabled.") };
    if (!repo.getMailConnection(organizationId)) {
      return { ran: true, result: new Error("No mailbox is connected for this organization yet.") };
    }
    const result: ConnectionSyncResult = await syncOrganizationMailbox(deps, organizationId, { pipelineOptions });
    return { ran: result.ran, result: result.error, ...(result.outcome ? { outcome: result.outcome } : {}) };
  };

  /** Settings → "Pull older mail" for the acting administrator's own organization. */
  const backfillOne = async (organizationId: number, days: number): Promise<{ ran: boolean; result: Error | null }> => {
    if (cfg.mode !== "live") return { ran: false, result: new Error("Mock mode: mailbox backfill is disabled. Set MODE=live to pull older mail.") };
    if (restoreDrill) return { ran: false, result: new Error("Restore drill: live mailbox polling is disabled.") };
    const result = await backfillOrganizationMailbox(deps, organizationId, days, { pipelineOptions });
    return { ran: result.ran, result: result.error };
  };

  const app = createApp({
    repo,
    ctx,
    organizationSync: syncOne,
    organizationBackfill: backfillOne,
    organizationConnectionTest: (organizationId: number) => (cfg.mode !== "live"
      ? Promise.resolve({ ok: false, error: new Error("Mock mode: mailbox connection test is disabled. Set MODE=live to test the connection."), messageCount: 0 })
      : restoreDrill
        ? Promise.resolve({ ok: false, error: new Error("Restore drill: live mailbox polling is disabled."), messageCount: 0 })
        : testOrganizationConnection({ repo, envSecret }, organizationId)),
    // The one path from saved-but-unverified to connected: the full Google
    // identity + scope check. Mock mode and a restore drill refuse before any
    // provider interaction can happen.
    organizationConnectionVerify: (organizationId: number, actor: string): Promise<MailboxVerifyResult> => (cfg.mode !== "live"
      ? Promise.resolve({ ok: false, promoted: false, failure: "not_configured", message: "Mock mode: mailbox verification is disabled. Set MODE=live to verify with Google." })
      : restoreDrill
        ? Promise.resolve({ ok: false, promoted: false, failure: "not_configured", message: "Restore drill: live mailbox verification is disabled." })
        : verifyOrganizationMailbox({ repo, envSecret }, organizationId, { actor })),
    gmailConfigured: cfg.mode === "live",
    gmailAddress: cfg.gmail?.address,
  });

  const port = cfg.port;
  const host = cfg.host;
  const displayHost = host.includes(":") ? `[${host}]` : host;
  const server = app.listen(port, host, () => {
    log(`serve: listening on http://${displayHost}:${port}`);
    if (restoreDrill) {
      log(
        "serve: RESTORE DRILL — outbound mail is recorded only, mailbox polling is disabled and billing is disabled. " +
        "Do not use this process to serve customers.",
        "warn",
      );
    }
    // Truthful boot report: only rows Google has actually verified are
    // polled (`connectionIsConnected`), and a saved-but-unverified row is
    // named as such instead of being listed as pollable (R-47-1).
    const pollable = repo.listMailConnections()
      .filter((connection) => connectionIsConnected(connection, { clientSecret: envSecret }));
    const unverified = repo.listMailConnections()
      .filter((connection) => connection.lifecycle_state === "needs_verification" && connection.address.trim());
    if (cfg.mode !== "live") {
      log("serve: mock mode — outbound mail is recorded only; mailbox polling, sync, backfill and connection tests are disabled.");
    } else if (pollable.length > 0) {
      const connected = pollable.map((connection) => `#${connection.organization_id} (${logField(connection.address, 80)})`);
      log(`serve: ${connected.length} mailbox connection(s) will be polled: ${connected.join(", ")}`);
    } else {
      log(
        "serve: MAIL IS NOT CONNECTED for any organization — automated replies are held as queued drafts and NOT delivered. " +
        "Each organization connects its own mailbox under Settings → Connections.",
        "warn"
      );
    }
    for (const connection of unverified) {
      log(
        `serve: organization #${connection.organization_id} (${logField(connection.address, 80)}) mailbox is SAVED BUT UNVERIFIED — Google must confirm its identity and permissions in Settings → Connections before it polls`,
        "warn"
      );
    }
    log(`serve: staff console → /login — on a fresh install you name your organization and create the administrator account on first visit`);
    log(`serve: a fresh workspace is empty — configure case types, checklists and rules before connecting mail`);
  });

  // GRACEFUL SHUTDOWN: stop accepting work, let in-flight requests finish,
  // then close the database so a deploy cannot leave a write half-applied or
  // a WAL checkpoint pending. A hard timeout guarantees the supervisor can
  // still replace a wedged process.
  let closing = false;
  const shutdown = (signal: string): void => {
    if (closing) return;
    closing = true;
    log(`serve: ${signal} received — draining`);
    const force = setTimeout(() => {
      log("serve: drain timed out — forcing exit", "warn");
      process.exit(1);
    }, 15_000);
    force.unref();
    server.close(() => {
      try {
        repo.db.close();
      } catch (error) {
        log(`serve: database close failed: ${logField((error as Error).message)}`, "warn");
      }
      clearTimeout(force);
      log("serve: stopped cleanly");
      process.exit(0);
    });
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));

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
  const { ArsRepo } = await import("../db/ars-repo");
  const {
    runScheduledEmailSweep, runAutomatedFollowupSweep, runBulkCampaignSweep,
    runStaleMailboxMonitorSweep, runJobQueueSweep,
  } = await import("../sweeps/ars-sweeps");
  const arsRepo = new ArsRepo(repo);
  if (!restoreDrill) {
    setInterval(() => {
      runFollowUpSweep(repo, ctx).catch((e) =>
        log(`followup sweep failed: ${logField((e as Error).message)}`, "error")
      );
    }, 2 * 60_000);

    const arsSendSweep = onceAtATime(async () => {
      await runScheduledEmailSweep(repo, arsRepo, ctx);
      await runBulkCampaignSweep(repo, arsRepo, ctx);
      await runJobQueueSweep(repo, arsRepo);
    });
    setInterval(() => {
      arsSendSweep().catch((e) => log(`ARS send sweep failed: ${logField((e as Error).message)}`, "error"));
    }, 60_000);

    const arsFollowupSweep = onceAtATime(async () => {
      await runAutomatedFollowupSweep(repo, arsRepo, ctx);
    });
    setInterval(() => {
      arsFollowupSweep().catch((e) => log(`ARS followup sweep failed: ${logField((e as Error).message)}`, "error"));
    }, 5 * 60_000);

    setInterval(() => {
      try { runStaleMailboxMonitorSweep(repo, 24 * 60); }
      catch (e) { log(`stale mailbox monitor failed: ${logField((e as Error).message)}`, "error"); }
    }, 15 * 60_000);
  }

  // Paystack renewals and card-verification refunds are reconciled every minute.
  // A single-flight guard prevents duplicate sweeps in this process; provider
  // references/idempotency keys also make process restarts safe.
  const billingSweep = onceAtATime(async () => { await runBillingSweep(repo); });
  const runBilling = (): void => {
    if (restoreDrill) return; // a restored environment must not initiate charges
    void billingSweep().catch(() => log("billing sweep failed; pending items will be retried", "error"));
  };
  if (!restoreDrill) {
    runBilling();
    setInterval(runBilling, 60_000);
    const creditSweep = onceAtATime(async () => { await runCreditSweep(repo.db); });
    const runCredits = () => { void creditSweep().catch(() => log("AI credit sweep failed; inspect open holds", "error")); };
    runCredits();
    setInterval(runCredits, 60_000);
  } else {
    log("serve: restore drill — billing sweep disabled");
  }

  // Live inbox polling, one connection at a time inside the pass. Runs always
  // (apart from a restore drill): a mailbox connected from Settings is picked
  // up by the next tick, no restart needed.
  if (cfg.mode === "live" && !restoreDrill) {
    await guardedPoll();
    setInterval(() => { void guardedPoll(); }, 60_000);
  }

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
