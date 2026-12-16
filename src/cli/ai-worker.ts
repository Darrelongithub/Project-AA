/**
 * `npm run ai:worker -- --once` — one bounded deferred AI replay pass.
 * Without --once the worker stays alive on a referenced periodic timer and
 * drains an in-flight pass before closing the database on shutdown.
 * No provider call occurs unless the owner-approved runtime policy and a
 * trusted platform-managed provider adapter are both present.
 */
import { loadConfig } from "../config";
import { openDb } from "../db/db";
import { Repo } from "../db/repo";
import { buildAdapters, MockSender } from "../pipeline/adapters";
import { AiDeferredWorker } from "../ai/deferred";
import { log, logField } from "../util/log";

async function main(): Promise<void> {
  const cfg = loadConfig();
  const repo = new Repo(openDb(cfg.dbPath));
  const adapters = buildAdapters(cfg, new MockSender(), repo);
  const runtime = adapters.aiRuntime;
  if (!runtime) {
    log("ai:worker: idle — runtime_not_configured; no provider work");
    if (process.argv.includes("--once")) repo.db.close();
    return;
  }
  if (!runtime.config.enabled) {
    const reason = runtime.config.disabledReason ?? "AI policy disabled";
    if (reason === "policy_not_configured") {
      log("ai:worker: idle — policy_not_configured; no provider work");
    } else {
      const queued = Number((repo.db.prepare("SELECT COUNT(*) AS n FROM ai_task_queue WHERE status='queued'").get() as { n: number }).n);
      log(`ai:worker: paused/blocked — AI is disabled (${logField(reason)}); ${queued} queued job(s) preserved; attempt budgets unchanged; no provider work`);
    }
    if (process.argv.includes("--once")) repo.db.close();
    return;
  }
  if (runtime.providers.size === 0) {
    log("ai:worker: idle — runtime_not_configured; no provider work");
    if (process.argv.includes("--once")) repo.db.close();
    return;
  }
  const worker = new AiDeferredWorker({ db: repo.db, repo, runtime });
  const once = process.argv.includes("--once");
  const displayedStatus = (result: Awaited<ReturnType<AiDeferredWorker["processOnce"]>>): string =>
    result.reason === "ai_disabled" || result.reason === "workspace_ai_paused" ? "paused/blocked" : result.status;
  if (once) {
    const result = await worker.processOnce();
    log(`ai:worker: job=${result.jobId ?? "none"}; status=${displayedStatus(result)}; reason=${logField(result.reason || "idle")}`);
    repo.db.close();
    return;
  }
  const interval = Number(process.env.AI_DEFERRED_WORKER_INTERVAL_MS ?? "30000");
  const delay = Number.isSafeInteger(interval) && interval >= 1_000 && interval <= 900_000 ? interval : 30_000;
  let stopping = false;
  let inFlight: Promise<void> | null = null;
  const pass = async (): Promise<void> => {
    try {
      const result = await worker.processOnce();
      if (result.jobId !== null) log(`ai:worker: job=${result.jobId}; status=${displayedStatus(result)}; reason=${logField(result.reason)}`);
    } catch (error) {
      log(`ai:worker: pass failed: ${error instanceof Error ? error.name : "unknown"}`, "error");
    }
  };
  const timer = setInterval(() => {
    if (stopping || inFlight) return;
    inFlight = pass().finally(() => { inFlight = null; });
  }, delay);
  const shutdown = (signal: string): void => {
    if (stopping) return;
    stopping = true;
    clearInterval(timer);
    log(`ai:worker: ${signal} received — draining`);
    // Wait for the current pass (including output apply); a dispatched operation
    // must not be abandoned mid-apply or blindly replayed after a restart.
    void (inFlight ?? Promise.resolve()).then(() => {
      try { repo.db.close(); }
      catch (error) {
        log(`ai:worker: database close failed: ${error instanceof Error ? error.name : "unknown"}`, "error");
        process.exitCode = 1;
        return;
      }
      log("ai:worker: stopped cleanly");
      process.exitCode = 0;
    });
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  log(`ai:worker: started; interval_ms=${delay}`);
}

void main().catch((error) => {
  log(`ai:worker: fatal: ${error instanceof Error ? error.name : "unknown"}`, "error");
  process.exitCode = 1;
});
