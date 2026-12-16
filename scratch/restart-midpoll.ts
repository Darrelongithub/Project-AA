process.env.SECRETS_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
import * as fs from "node:fs";
import { spawnSync } from "node:child_process";
import { openDb } from "../src/db/db";
import { Repo } from "../src/db/repo";
import { seedDefaults } from "../src/db/seed";
import { configureTestOrganization } from "../test/helpers";
import { ConnectionLocks, syncOrganizationMailbox, transitionMailboxConnection, type ConnectionSyncDeps } from "../src/ingestion/connections";
import { MockSender, MockVisionAdapter, type PipelineContext } from "../src/pipeline/adapters";
import { makeHeuristicWatcher } from "../src/watcher";
import type { GmailClient } from "../src/ingestion/gmailClient";

const file = "scratch/restart-midpoll.sqlite";
for (const p of [file, `${file}-wal`, `${file}-shm`]) if (fs.existsSync(p)) fs.rmSync(p);
let db = openDb(file);
let repo = new Repo(db);
seedDefaults(repo);
configureTestOrganization(repo, { name: "Restart tenant" });
repo.setOrganizationInboundAddress(1, "intake@example.test");
transitionMailboxConnection(repo, 1, "connect", {
  actor: "scratch", address: "intake@example.test", clientId: "client", clientSecret: "secret", refreshToken: "token",
  grantedScopes: "https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send", verifiedAt: "2026-12-16T00:00:00.000Z",
});
db.close();

const child = spawnSync("npx", ["tsx", "scratch/crash-claim-child.ts", file], { encoding: "utf8", env: process.env });
console.log("CHILD", child.stdout.trim(), child.stderr.trim());

db = openDb(file);
repo = new Repo(db);
// The claim lease is 30 minutes. Advance the synthetic abandoned claim by
// 31 minutes to model a process that crashed and remained down past the lease.
db.prepare("UPDATE processed_emails SET claimed_at=datetime('now','-1861 seconds') WHERE organization_id=1 AND email_id='m-crash'").run();
const before = {
  isProcessedAfterRestart: repo.isProcessed("m-crash", 1),
  applicants: (db.prepare("SELECT COUNT(*) AS n FROM applicants WHERE organization_id=1").get() as {n:number}).n,
  deadLetters: (db.prepare("SELECT COUNT(*) AS n FROM dead_letters WHERE organization_id=1 AND message_id='m-crash'").get() as {n:number}).n,
};
const client = {
  watchTarget: () => "sandbox inbox",
  listRecentMessageIds: async () => ["m-crash"],
  fetchEmail: async (id: string) => ({
    id, threadId: "thread-crash", from: "sender@example.test", subject: "Lost after crash",
    body: "Please open a case for this synthetic message.", receivedAt: "2026-12-16T00:00:00.000Z",
    attachments: [], to: "intake@example.test",
  }),
} as unknown as GmailClient;
const deps: ConnectionSyncDeps = {
  repo,
  ctx: { repo, adapters: { vision: new MockVisionAdapter(), watcher: makeHeuristicWatcher(), sender: new MockSender() } } as PipelineContext,
  locks: new ConnectionLocks(), clientFactory: () => client,
};
async function main(): Promise<void> {
const result = await syncOrganizationMailbox(deps, 1);
console.log("RESTART_MID_POLL", JSON.stringify({
  before,
  sync: { ran: result.ran, error: result.error?.message ?? null, reportedProcessed: result.processed },
  after: {
    applicants: (db.prepare("SELECT COUNT(*) AS n FROM applicants WHERE organization_id=1").get() as {n:number}).n,
    emails: (db.prepare("SELECT COUNT(*) AS n FROM emails WHERE message_id='m-crash'").get() as {n:number}).n,
    processedRows: (db.prepare("SELECT COUNT(*) AS n FROM processed_emails WHERE organization_id=1 AND email_id='m-crash'").get() as {n:number}).n,
  },
}));
}
void main().finally(() => db.close());
