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
import { buildAdapters, MockSender, type EmailSender, type PipelineContext, type SendExtras } from "../pipeline/adapters";
import { GmailClient } from "../ingestion/gmailClient";
import { GmailSender } from "../ingestion/sender";
import { missingGmailCredentials, resolveLookbackDays } from "../ingestion/sync";
import { createApp, runEscalationSweep } from "../web/server";
import { onceAtATime } from "../util/once";
import { log, logField } from "../util/log";
import { runBillingSweep } from "../billing/service";
import { ConnectionRegistry, legacyOwnerFromMarker } from "../delivery/registry";
import { syncAllConnections, syncConnection } from "../delivery/sync";

/** Forwards to a swappable inner sender so Gmail can connect without a restart. */
class DelegatingSender implements EmailSender {
  constructor(public inner: EmailSender) {}
  async send(to: string, subject: string, body: string, threadId: string, extras?: SendExtras): Promise<void> {
    await this.inner.send(to, subject, body, threadId, extras);
  }
  /** Follows the inner sender: connecting Gmail from Settings flips this. */
  get delivers(): boolean { return this.inner.delivers === true; }
}

/** Credentials entered in Settings, when a complete DB-managed connection exists. */
type GmailConnectionConfig = { address: string; clientId: string; clientSecret: string; refreshToken: string };

export function gmailFromSettings(repo: Repo): GmailConnectionConfig | null {
  const address = repo.getSetting("gmail_address", "").trim();
  const clientId = repo.getSetting("gmail_client_id", "").trim();
  const clientSecret = repo.getSecret("gmail_client_secret").trim();
  const refreshToken = repo.getSecret("gmail_refresh_token").trim();
  return address && clientId && clientSecret && refreshToken
    ? { address, clientId, clientSecret, refreshToken }
    : null;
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

  // Keep track of where the active client came from. An environment-only
  // deployment deliberately has no Gmail rows in SQLite; that must not look
  // like a Settings disconnect on the first poll.
  let gmail: GmailClient | null = null;
  let gmailSource: "env" | "settings" | null = null;
  if (cfg.mode === "live" && cfg.gmail && repo.getSetting("gmail_disabled", "") !== "1") {
    gmail = new GmailClient(cfg.gmail);
    gmailSource = "env";
    log("serve: live mode — Gmail ingestion enabled from environment");
  } else {
    // Gmail can still be connected later from Settings → Connections.
    log("serve: no Gmail/Gemini connected yet — set them up under Settings → Connections.");
  }
  const sender = new DelegatingSender(gmail ? new GmailSender(gmail) : new MockSender());

  const adapters = buildAdapters(cfg, sender, repo);
  const ctx: PipelineContext = { repo, adapters, jsonlPath: cfg.logToFile ? "./logs/decisions.jsonl" : undefined };
  const registry = (): ConnectionRegistry => {
    const clientId = process.env.GOOGLE_CLIENT_ID?.trim() || process.env.GMAIL_OAUTH_CLIENT_ID?.trim() || repo.getSetting("gmail_client_id", "").trim();
    const clientSecret = process.env.GOOGLE_CLIENT_SECRET?.trim() || process.env.GMAIL_OAUTH_CLIENT_SECRET?.trim() || repo.getSecret("gmail_client_secret").trim();
    return new ConnectionRegistry(repo, clientId && clientSecret ? { clientId, clientSecret } : null,
      gmail, legacyOwnerFromMarker(repo), null);
  };
  ctx.senderForOrg = (orgId) => registry().senderForOrg(orgId);
  // One ingest pass, usable by BOTH the 60s poll and Configuration → "Sync now".
  const runSyncOnce = async (backfillDays?: number): Promise<Error | null> => {
    try {
      const fromSettings = gmailFromSettings(repo);
      const settingsDisabled = repo.getSetting("gmail_disabled", "") === "1";

      // Settings credentials take precedence when present. If they are absent,
      // preserve a valid environment client: MODE=live + GMAIL_* is a fully
      // supported infrastructure-as-code deployment and normally has no DB
      // rows at all. The old `gmail && !fromSettings` branch tore that client
      // down on the first poll and silently replaced it with MockSender.
      if (fromSettings && !settingsDisabled && (!gmail || gmailSource !== "settings")) {
        gmail = new GmailClient(fromSettings);
        gmailSource = "settings";
        sender.inner = new GmailSender(gmail);
        log(`serve: Gmail connected via Settings (${logField(fromSettings.address)}) — live sorting enabled`);
      } else if ((!fromSettings || settingsDisabled) && gmailSource === "settings") {
        log(`serve: Gmail disconnected via Settings — live fetching stopped`);
        gmail = null;
        gmailSource = null;
        sender.inner = new MockSender();
      } else if (settingsDisabled && gmailSource === "env") {
        // An explicit Settings disconnect can pause an env-configured client
        // for the lifetime of this process without deleting its env secret.
        gmail = null;
        gmailSource = null;
        sender.inner = new MockSender();
        log("serve: Gmail paused by Settings — live fetching stopped");
      }
      const opts = { autoMissingDocsEmails: cfg.autoMissingDocsEmails, autoStatusAnswers: cfg.autoStatusAnswers };
      // Never guess an owner for a legacy shared mailbox. Only a verified
      // explicit owner or an organization connection is eligible to sync.
      const lookback = backfillDays ?? resolveLookbackDays(repo, cfg.ingestLookbackDays);
      const outcomes = await syncAllConnections(repo, registry(), ctx, lookback, opts);
      if (!outcomes.length) {
        const missing = missingGmailCredentials(repo);
        return new Error(missing.length ? `Gmail is not connected — missing: ${missing.join(", ")}` : "No mailbox has an explicit workspace owner.");
      }
      const failed = outcomes.find((outcome) => outcome.outcome === "failed");
      if (failed) return new Error(failed.error ?? "Mailbox sync failed.");
      repo.setSetting("gmail_last_sync_at", new Date().toISOString());
      repo.setSetting("gmail_last_error", "");
      return null;
    } catch (e) {
      const err = e as Error;
      log(`ingest poll failed: ${logField(err.message)}`, "error");
      try { repo.setSetting("gmail_last_error", err.message.slice(0, 300)); } catch { /* best-effort */ }
      return err;
    }
  };
  const testGmail = async (): Promise<Error | null> => {
    try {
      const active = gmail ?? (() => {
        const fromSettings = gmailFromSettings(repo);
        return fromSettings ? new GmailClient(fromSettings) : cfg.gmail ? new GmailClient(cfg.gmail) : null;
      })();
      if (!active) return new Error("Gmail is not configured in the environment or Settings.");
      await active.listRecentMessageIds(1, { perPage: 1, maxPages: 1 });
      return null;
    } catch (e) {
      return e as Error;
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
    gmailConfigured: cfg.mode === "live" && Boolean(cfg.gmail),
    gmailAddress: cfg.gmail?.address,
    gmailTest: testGmail,
    senderForOrg: ctx.senderForOrg,
    syncForOrg: async (orgId, days) => {
      const outcome = await syncConnection(repo, registry(), ctx, orgId,
        days ?? resolveLookbackDays(repo, cfg.ingestLookbackDays),
        { autoMissingDocsEmails: cfg.autoMissingDocsEmails, autoStatusAnswers: cfg.autoStatusAnswers });
      return outcome.outcome === "succeeded" ? null : new Error(outcome.error ?? "Sync failed.");
    },
    testForOrg: async (orgId) => {
      try {
        const client = registry().clientForOrg(orgId);
        if (!client) return new Error("Mailbox is not connected.");
        await client.getProfile();
        return null;
      } catch (error) { return error instanceof Error ? error : new Error("Mailbox test failed."); }
    },
  });

  const port = cfg.port;
  app.listen(port, "0.0.0.0", () => {
    log(`serve: listening on http://0.0.0.0:${port}`);
    if (sender.delivers !== true) {
      log(
        "serve: MAIL IS NOT CONNECTED — automated replies are held as queued drafts and NOT delivered. " +
        "Connect Gmail under Settings → Connections (or set MODE=live with GMAIL_* credentials).",
        "warn"
      );
    }
    log(`serve: staff console → /login — on a fresh install you name your organization and create the administrator account on first visit`);
    log(`serve: a fresh workspace is empty — configure case types, checklists and rules before connecting mail`);
  });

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

  // Live inbox polling. Runs always: if Gmail gets connected from Settings
  // while the server is up, the next tick picks it up — no restart needed.
  await guardedSync();
  setInterval(() => { void guardedSync(); }, 60_000);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
