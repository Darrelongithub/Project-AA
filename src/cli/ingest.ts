/**
 * `npm run ingest` — pull recent incoming mail for EVERY connected organization
 * and run it through that organization's own pipeline.
 *
 *   npm run ingest            # one pass over recent mail
 *   npm run ingest -- --watch # keep polling every 60s
 *
 * There is no installation-wide mailbox: each organization's own connection is
 * polled with its own credentials, its own lookback window and its own lock, and
 * the mail it fetches is stamped with that organization at the connector
 * boundary. A mailbox that fails is reported and skipped — it never stops
 * another organization's pass.
 *
 * `MODE=live` plus `GMAIL_*` in the environment still works for a single-customer
 * deployment: the environment mailbox is adopted by the organization that owns
 * the installation, as that organization's own connection. It is never a shared
 * credential other tenants can borrow.
 */
import { loadConfig } from "../config";
import { openDb } from "../db/db";
import { Repo } from "../db/repo";
import { seedDefaults } from "../db/seed";
import { ConnectionLocks, connectionIsConnected, syncAllMailboxes, type ConnectionSyncDeps } from "../ingestion/connections";
import { buildAdapters, type PipelineContext } from "../pipeline/adapters";
import { GmailSender } from "../ingestion/sender";
import { log, logField } from "../util/log";

async function main(): Promise<void> {
  const cfg = loadConfig();
  if (cfg.mode !== "live") {
    throw new Error("Mock mode: ingestion is disabled. Set MODE=live to poll connected mailboxes.");
  }
  const repo = new Repo(openDb(cfg.dbPath));
  seedDefaults(repo, { live: cfg.mode === "live" });
  if (!repo.listOrganizations().length) throw new Error("Complete first-run setup and configure an organization before ingestion.");

  const envSecret = process.env.GOOGLE_CLIENT_SECRET?.trim() || process.env.GMAIL_OAUTH_CLIENT_SECRET?.trim() || undefined;

  // A single-customer deployment can still supply the mailbox in the
  // environment. It becomes the first organization's OWN connection, and only
  // when that organization has no connection of its own — it is never handed to
  // a second organization.
  if (cfg.mode === "live" && cfg.gmail) {
    const owner = repo.listOrganizations()[0].id;
    const existing = repo.getMailConnection(owner);
    if (!existing?.refresh_token.trim()) {
      repo.saveMailConnection(owner, {
        address: cfg.gmail.address,
        clientId: cfg.gmail.clientId,
        clientSecret: cfg.gmail.clientSecret,
        refreshToken: cfg.gmail.refreshToken,
      });
      // F-05/PR #47: a complete credential tuple is not provider verification —
      // the row is saved unverified and will not poll until Google confirms it.
      log(`ingest: environment mailbox adopted by organization #${owner} — saved but unverified; it must be verified in Settings → Connections before it polls`);
    }
  }

  const connections = repo.listMailConnections();
  const pollable = connections.filter((c) => connectionIsConnected(c, { clientSecret: envSecret }));
  if (pollable.length === 0) {
    const unverified = connections.filter((c) => c.lifecycle_state === "needs_verification" && c.address.trim());
    console.error(
      [
        "No organization has a connected mailbox.",
        ...(unverified.length
          ? ["", `Mailbox connection(s) ${unverified.map((c) => `#${c.organization_id}`).join(", ")} are saved but UNVERIFIED — Google has not confirmed their identity or permissions, so they will not poll. Verify them in Settings → Connections.`]
          : []),
        "",
        "Connect one through the console (Settings → Connections), or set GMAIL_* in .env",
        "for a single-customer deployment:",
        "  MODE=live",
        "  GMAIL_ADDRESS, GMAIL_OAUTH_CLIENT_ID, GMAIL_OAUTH_CLIENT_SECRET, GMAIL_OAUTH_REFRESH_TOKEN",
      ].join("\n")
    );
    process.exit(1);
  }

  const sender = new GmailSender({ repo, envSecret });
  const ctx: PipelineContext = {
    repo,
    adapters: buildAdapters(cfg, sender, repo),
    jsonlPath: cfg.logToFile ? "./logs/decisions.jsonl" : undefined,
  };
  const deps: ConnectionSyncDeps = {
    repo,
    ctx,
    envSecret,
    // ONE lock registry for the process, so the poll and a manual sync can never
    // run the same organization's mailbox at the same time.
    locks: new ConnectionLocks(),
  };

  const watch = process.argv.includes("--watch");
  do {
    log(`ingest: pass starting across ${pollable.length} connection(s)`);
    const results = await syncAllMailboxes(deps);
    let processed = 0;
    for (const result of results) {
      if (result.error) {
        log(`ingest: organization #${result.organizationId} FAILED — ${logField(result.error.message)} (other organizations are unaffected)`, "error");
        continue;
      }
      processed += result.processed;
      log(`ingest: organization #${result.organizationId} — ${result.processed} email(s) processed`);
    }
    log(`ingest: pass complete — ${processed} email(s) processed across ${results.length} organization(s)`);
    if (watch) {
      log("ingest: sleeping 60s…");
      await new Promise((r) => setTimeout(r, 60_000));
    }
  } while (watch);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
