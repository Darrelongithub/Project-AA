/**
 * `npm run followups` — one-shot run of the automatic follow-up ladder
 * (Day 0 notice → Day 3 reminder → Day 7 final → Day 10 staff review).
 * The web server also runs this automatically every 2 minutes.
 */
import { loadConfig } from "../config";
import { openDb } from "../db/db";
import { Repo } from "../db/repo";
import { seedDefaults } from "../db/seed";
import { buildAdapters, MockSender, type EmailSender, type PipelineContext } from "../pipeline/adapters";
import { GmailSender } from "../ingestion/sender";
import { runFollowUpSweep } from "../followups";

async function main(): Promise<void> {
  const cfg = loadConfig();
  const repo = new Repo(openDb(cfg.dbPath));
  seedDefaults(repo, { live: cfg.mode === "live" });

  // One sender for the whole installation, but every reminder leaves through
  // the receiving case's OWN organization's mailbox. A customer without a
  // connection gets its reminder held as a draft, not sent as somebody else.
  let sender: EmailSender = new MockSender();
  if (cfg.mode === "live") {
    sender = new GmailSender({
      repo,
      envSecret: process.env.GOOGLE_CLIENT_SECRET?.trim() || process.env.GMAIL_OAUTH_CLIENT_SECRET?.trim() || undefined,
    });
  }
  const ctx: PipelineContext = { repo, adapters: buildAdapters(cfg, sender, repo) };
  const sent = await runFollowUpSweep(repo, ctx);
  console.log(`followups: ${sent} reminder(s) sent this sweep.`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
