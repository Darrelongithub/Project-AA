/**
 * `npm run ai:worker -- --once` — one bounded deferred AI replay pass.
 * Without --once the worker stays alive on a periodic, unref'd timer.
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
  if (!runtime || !runtime.config.enabled || runtime.providers.size === 0) {
    log(`ai:worker: idle — ${runtime?.config.disabledReason ?? "runtime_not_configured"}; no provider work`);
    if (process.argv.includes("--once")) repo.db.close();
    return;
  }
  const worker = new AiDeferredWorker({ db: repo.db, repo, runtime });
  const once = process.argv.includes("--once");
  if (once) {
    const result = await worker.processOnce();
    log(`ai:worker: job=${result.jobId ?? "none"}; status=${result.status}; reason=${logField(result.reason || "idle")}`);
    repo.db.close();
    return;
  }
  const interval = Number(process.env.AI_DEFERRED_WORKER_INTERVAL_MS ?? "30000");
  const delay = Number.isSafeInteger(interval) && interval >= 1_000 && interval <= 900_000 ? interval : 30_000;
  const timer = setInterval(() => {
    void worker.processOnce().then((result) => {
      if (result.jobId !== null) log(`ai:worker: job=${result.jobId}; status=${result.status}; reason=${logField(result.reason)}`);
    }).catch((error) => log(`ai:worker: pass failed: ${error instanceof Error ? error.name : "unknown"}`, "error"));
  }, delay);
  timer.unref();
  log(`ai:worker: started; interval_ms=${delay}`);
}

void main().catch((error) => {
  log(`ai:worker: fatal: ${error instanceof Error ? error.name : "unknown"}`, "error");
  process.exitCode = 1;
});
