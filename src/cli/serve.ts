/**
 * `npm run serve` — the staff web console + public status page.
 *
 * In mock mode it runs fully offline (no Gmail/Gemini needed).
 * In live mode with Gmail configured it ALSO polls Gmail All Mail every 60s,
 * so archived and new intake emails flow into the dashboard automatically.
 */
import { loadConfig } from "../config";
import { envInt } from "../util/envnum";
import { openDb } from "../db/db";
import { Repo } from "../db/repo";
import { seedDefaults } from "../db/seed";
import { seedDemoOrganization } from "../db/demoOrg";
import { seedDemoClearingOrganization } from "../db/demoClearing";
import { buildAdapters, MockSender, type EmailSender, type PipelineContext } from "../pipeline/adapters";
import { OrganizationSenderRouter } from "../ingestion/senderRouter";
import { resolveGmailConnection } from "../ingestion/connections";
import { GmailClient } from "../ingestion/gmailClient";
import { GmailSender } from "../ingestion/sender";
import { ingestNewEmails } from "../ingestion";
import { processReleasedHolds } from "../ingestion/holds";
import { resolveLookbackDays } from "../ingestion/sync";
import { createApp, runEscalationSweep } from "../web/server";
import { onceAtATime } from "../util/once";
import { log, logField } from "../util/log";
import { runBillingSweep } from "../billing/service";
import { describeFinding, preflight } from "../util/preflight";

/** Is this process a restore drill? Then it must never reach the outside. */
const restoreDrill = process.env.RESTORE_DRILL === "1";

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

  /**
   * One tenant's mailbox, built from ITS OWN connection row. A tenant with no
   * connection (or a drill) falls back to a recording sender: mail is never
   * sent as another institution, and a restore drill never sends at all.
   */
  const senderForOrganization = (organizationId: number): EmailSender => {
    if (restoreDrill) return new MockSender();
    try {
      const resolved = resolveGmailConnection(repo, organizationId);
      if (!resolved?.config) return new MockSender();
      return new GmailSender(new GmailClient(resolved.config));
    } catch (error) {
      log(`serve: mailbox for organization #${organizationId} unavailable: ${logField((error as Error).message)}`, "error");
      return new MockSender();
    }
  };
  const sender = new OrganizationSenderRouter(senderForOrganization, new MockSender());

  const adapters = buildAdapters(cfg, sender, repo);
  const ctx: PipelineContext = { repo, adapters, jsonlPath: cfg.logToFile ? "./logs/decisions.jsonl" : undefined };

  /** Released held mail is processed on this institution's next pass. */
  const drainReleasedHolds = async (organizationId: number, client: GmailClient): Promise<void> => {
    await processReleasedHolds(repo, ctx, client, organizationId, {
      autoMissingDocsEmails: cfg.autoMissingDocsEmails,
      autoStatusAnswers: cfg.autoStatusAnswers,
    });
  };

  /**
   * One ingest pass. `onlyOrganizationId` scopes it to a tenant's own
   * connection (manual "Sync now" / backfill); otherwise every tenant with a
   * connection is polled, each strictly inside its own mailbox.
   *
   * A suspended institution is skipped entirely: intake, and with it case
   * creation and auto-replies, is paused until the operator reactivates.
   */
  const runSyncOnce = async (backfillDays?: number, onlyOrganizationId?: number): Promise<Error | null> => {
    if (restoreDrill) return new Error("Restore drill: live mailbox polling is disabled.");
    const opts = { autoMissingDocsEmails: cfg.autoMissingDocsEmails, autoStatusAnswers: cfg.autoStatusAnswers };
    const lookback = backfillDays ?? resolveLookbackDays(repo, cfg.ingestLookbackDays);

    let organizations: number[];
    if (onlyOrganizationId !== undefined) {
      organizations = [onlyOrganizationId];
    } else {
      organizations = (repo.db.prepare("SELECT organization_id FROM organization_integrations WHERE provider = 'gmail' ORDER BY organization_id")
        .all() as Array<{ organization_id: number }>).map((row) => row.organization_id);
    }

    let firstError: Error | null = null;
    for (const organizationId of organizations) {
      if (repo.isOrganizationSuspended(organizationId)) {
        log(`serve: organization #${organizationId} is suspended — mailbox polling skipped`, "warn");
        continue;
      }
      let client: GmailClient;
      try {
        const resolved = resolveGmailConnection(repo, organizationId);
        if (!resolved?.config) {
          const problem = resolved?.problem ?? "no mailbox connection";
          if (onlyOrganizationId !== undefined) firstError = new Error(problem);
          else repo.recordGmailError(organizationId, problem);
          continue;
        }
        client = new GmailClient(resolved.config);
      } catch (error) {
        const message = (error as Error).message;
        repo.recordGmailError(organizationId, message);
        if (onlyOrganizationId !== undefined) firstError = new Error(message);
        log(`serve: organization #${organizationId} mailbox unavailable: ${logField(message)}`, "error");
        continue;
      }
      try {
        await ingestNewEmails(client, ctx, lookback, opts, organizationId);
        await drainReleasedHolds(organizationId, client);
        repo.recordGmailSync(organizationId, new Date().toISOString());
        if (backfillDays !== undefined) {
          repo.db.prepare("UPDATE organization_integrations SET last_backfill_at = datetime('now') WHERE organization_id = ? AND provider = 'gmail'").run(organizationId);
        }
      } catch (error) {
        const message = (error as Error).message;
        repo.recordGmailError(organizationId, message);
        log(`serve: ingest failed for organization #${organizationId}: ${logField(message)}`, "error");
        if (onlyOrganizationId !== undefined) firstError = error as Error;
      }
    }
    if (onlyOrganizationId !== undefined && firstError) return firstError;
    return null;
  };

  const testGmail = async (organizationId?: number): Promise<Error | null> => {
    try {
      if (organizationId === undefined) return new Error("A mailbox test needs an institution.");
      const resolved = resolveGmailConnection(repo, organizationId);
      if (!resolved?.config) return new Error(resolved?.problem ?? "This institution has no mailbox connection.");
      await new GmailClient(resolved.config).listRecentMessageIds(1, { perPage: 1, maxPages: 1 });
      return null;
    } catch (error) {
      return error as Error;
    }
  };

  // Overlap guard: a slow pass (OCR / vision latency) must never let the
  // next 60 s tick stack a second pass on top — both would process the same
  // message ids. Overlapped ticks are skipped, not queued.
  const guardedSync = onceAtATime(runSyncOnce);
  const app = createApp({
    repo,
    ctx,
    gmailSync: guardedSync,
    gmailBackfill: guardedSync,
    gmailConfigured: false,
    gmailTest: testGmail,
  });

  const port = cfg.port;
  const server = app.listen(port, "0.0.0.0", () => {
    log(`serve: listening on http://0.0.0.0:${port}`);
    if (restoreDrill) {
      log("serve: RESTORE DRILL — outbound mail is recorded only and billing is disabled. Do not use this process to serve customers.", "warn");
    }
    const connected = repo.listGmailConnections().filter((connection) => connection.address && connection.refreshToken && !connection.disabledAt);
    if (connected.length === 0) {
      log(
        "serve: no institution has a mailbox connection — replies are held as drafts and nothing is fetched. " +
        "Each institution connects its own mailbox under Settings → Connections.",
        "warn"
      );
    } else {
      log(`serve: mailbox polling for organization(s) ${connected.map((connection) => `#${connection.organizationId}`).join(", ")}`);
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
  // each sweep so Settings changes apply without a restart.
  setInterval(() => {
    try {
      // A corrupt setting must not poison the sweep's audit trail (NaN window).
      const escalationHours = envInt(repo.getSetting("escalation_hours", "8"), 8);
      runEscalationSweep(repo, escalationHours);
    } catch (e) {
      log(`escalation sweep failed: ${logField((e as Error).message)}`, "error");
    }
  }, 5 * 60_000);

  // Follow-up ladder sweep every 2 minutes (v3 feature 13).
  const { runFollowUpSweep } = await import("../followups");
  if (!restoreDrill) {
    setInterval(() => {
      runFollowUpSweep(repo, ctx).catch((e) =>
        log(`followup sweep failed: ${logField((e as Error).message)}`, "error")
      );
    }, 2 * 60_000);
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
  } else {
    log("serve: restore drill — billing sweep disabled");
  }

  // Live inbox polling per tenant connection. Runs always (apart from a
  // restore drill): a mailbox connected in Settings is picked up on the next
  // tick, no restart needed.
  if (!restoreDrill) {
    await guardedSync();
    setInterval(() => { void guardedSync(); }, 60_000);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
