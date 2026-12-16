import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDb } from "../src/db/db";
import { Repo } from "../src/db/repo";
import { authorizedAiSystemContext, type AiProviderExecutor } from "../src/ai/gateway";
import { createAiRuntime, parseAiDeploymentConfig } from "../src/ai/policy";
import { testDeploymentJson, testTask } from "./agent1-helpers";

const root = resolve(__dirname, "..");
const entry = join(root, "src/cli/ai-worker.ts");
const fakeSecret = "synthetic-worker-key-not-real";
const encryptionKey = Buffer.alloc(32, 7).toString("base64");
const policy = testDeploymentJson({ draft_reply: testTask({ provider: "groq", model: "openai/gpt-oss-20b" }) }, ["groq"]);
const startup = "ai:worker: started; interval_ms=1000";
const stopped = "ai:worker: stopped cleanly";
const providerTraffic = "test:provider-traffic";

// The SDK uses global fetch. Deny it before the worker is imported so an empty
// queue cannot accidentally reach a live provider. Optional observation wraps
// the real pass and close, without substituting a fake worker or DB.
const probe = `data:text/javascript,${encodeURIComponent(`
  import { createRequire } from "node:module";
  const require = createRequire(${JSON.stringify(pathToFileURL(join(root, "package.json")).href)});
  globalThis.fetch = async () => { console.error(${JSON.stringify(providerTraffic)}); throw new Error("provider traffic forbidden"); };
  if (process.env.WORKER_TEST_OBSERVE === "1") {
    const { AiDeferredWorker } = require(${JSON.stringify(join(root, "src/ai/deferred.ts"))});
    const processOnce = AiDeferredWorker.prototype.processOnce;
    AiDeferredWorker.prototype.processOnce = async function (...args) {
      console.log("test:pass:start");
      const hold = Number(process.env.WORKER_TEST_HOLD_MS ?? "0");
      if (hold) await new Promise((resolve) => setTimeout(resolve, hold));
      const result = await processOnce.apply(this, args);
      console.log("test:pass:end");
      return result;
    };
    const Database = require("better-sqlite3");
    const close = Database.prototype.close;
    Database.prototype.close = function (...args) {
      console.log("test:db:close");
      return close.apply(this, args);
    };
  }
`)}`;

interface Exit { code: number | null; signal: NodeJS.Signals | null; error?: Error }
interface WorkerChild {
  child: ChildProcess;
  readonly output: string;
  exited: Promise<Exit>;
}

let dir: string;
let file: string;
let children: WorkerChild[] = [];

function seed(secret = true): void {
  const repo = new Repo(openDb(file));
  try {
    const org = repo.createOrganization({ name: "Worker fixture" });
    expect(org.id).toBe(1);
    if (secret) repo.setSecret("groq_api_key", fakeSecret, org.id);
  } finally { repo.db.close(); }
}

function start(args: string[] = [], env: NodeJS.ProcessEnv = {}): WorkerChild {
  // Direct Node (with the same tsx loader as the CLI) makes the PID receiving
  // signals the worker itself. No IPC channel or extra handle keeps it alive.
  const child = spawn(process.execPath, ["--import", "tsx", "--import", probe, entry, ...args], {
    cwd: root,
    env: {
      ...process.env,
      MODE: "live",
      DB_PATH: file,
      AI_RUNTIME_POLICY_JSON: policy,
      AI_DEFERRED_WORKER_INTERVAL_MS: "1000",
      LOG_TO_FILE: "0",
      LOG_LEVEL: "info",
      SECRETS_ENCRYPTION_KEY: encryptionKey,
      WORKER_TEST_OBSERVE: "0",
      WORKER_TEST_HOLD_MS: "0",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout!.on("data", (data: Buffer) => { output += data.toString(); });
  child.stderr!.on("data", (data: Buffer) => { output += data.toString(); });
  const exited = new Promise<Exit>((done) => {
    child.once("error", (error) => done({ code: null, signal: null, error }));
    child.once("close", (code, signal) => done({ code, signal }));
  });
  const worker = { child, get output() { return output; }, exited };
  children.push(worker);
  return worker;
}

function occurrences(output: string, text: string): number { return output.split(text).length - 1; }

async function waitFor(worker: WorkerChild, condition: () => boolean, description: string, timeout = 15_000): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (worker.child.exitCode !== null || worker.child.signalCode !== null || Date.now() - start >= timeout) {
      throw new Error(`worker did not ${description} (code=${worker.child.exitCode}, signal=${worker.child.signalCode}):\n${worker.output}`);
    }
    await sleep(25);
  }
}

async function within(worker: WorkerChild, timeout: number): Promise<Exit> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      worker.exited,
      new Promise<Exit>((_, reject) => { timer = setTimeout(() => reject(new Error(`worker did not exit within ${timeout}ms:\n${worker.output}`)), timeout); }),
    ]);
  } finally { if (timer) clearTimeout(timer); }
}

function assertNoProvider(worker: WorkerChild): void {
  expect(worker.output).not.toContain(providerTraffic);
  expect(worker.output).not.toContain(fakeSecret);
  expect(worker.output).not.toContain("synthetic gateway wiring test");
  const repo = new Repo(openDb(file));
  try {
    for (const table of ["ai_task_queue", "ai_deferred_inputs", "ai_operations", "ai_provider_attempts"]) {
      expect(repo.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()).toEqual({ n: 0 });
    }
  } finally { repo.db.close(); }
}

beforeEach(() => {
  vi.stubEnv("SECRETS_ENCRYPTION_KEY", encryptionKey);
  dir = mkdtempSync(join(tmpdir(), "aa-ai-worker-"));
  file = join(dir, "worker.sqlite");
  children = [];
});

afterEach(async () => {
  for (const worker of children) {
    if (worker.child.exitCode === null && worker.child.signalCode === null) worker.child.kill("SIGKILL");
    await worker.exited;
  }
  rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

describe("standalone deferred AI worker", () => {
  it("keeps an empty configured queue alive across two intervals and exits cleanly on SIGTERM", async () => {
    seed();
    const worker = start([], { WORKER_TEST_OBSERVE: "1" });
    await waitFor(worker, () => worker.output.includes(startup), "start");
    await sleep(2_100);
    await waitFor(worker, () => occurrences(worker.output, "test:pass:end") >= 2, "complete two empty passes");
    expect(worker.child.exitCode).toBeNull();
    expect(worker.child.signalCode).toBeNull();
    expect(worker.child.kill("SIGTERM")).toBe(true);
    expect(await within(worker, 8_000)).toEqual({ code: 0, signal: null });
    expect(worker.output).toContain("ai:worker: SIGTERM received — draining");
    expect(worker.output).toContain(stopped);
    expect(occurrences(worker.output, "test:db:close")).toBe(1);
    expect(worker.output.indexOf("test:db:close")).toBeLessThan(worker.output.indexOf(stopped));
    expect(worker.output).not.toContain("pass failed");
    assertNoProvider(worker);
  });

  it("waits for an in-flight pass before closing the DB on SIGINT and never overlaps ticks", async () => {
    seed();
    const worker = start([], { WORKER_TEST_OBSERVE: "1", WORKER_TEST_HOLD_MS: "2600" });
    await waitFor(worker, () => worker.output.includes("test:pass:start"), "begin a pass");
    await sleep(1_200); // A second interval fires while the first pass is still held.
    expect(occurrences(worker.output, "test:pass:start")).toBe(1);
    expect(worker.child.kill("SIGINT")).toBe(true);
    await waitFor(worker, () => worker.output.includes("ai:worker: SIGINT received — draining"), "begin draining");
    await sleep(250);
    expect(worker.child.exitCode).toBeNull();
    expect(worker.child.signalCode).toBeNull();
    expect(worker.output).not.toContain("test:pass:end");
    expect(worker.output).not.toContain("test:db:close");
    expect(worker.child.kill("SIGINT")).toBe(true); // Repeated signals must not force-exit mid-pass.
    expect(await within(worker, 8_000)).toEqual({ code: 0, signal: null });
    expect(occurrences(worker.output, "test:pass:start")).toBe(1);
    expect(occurrences(worker.output, "test:pass:end")).toBe(1);
    expect(occurrences(worker.output, "received — draining")).toBe(1);
    expect(occurrences(worker.output, "test:db:close")).toBe(1);
    expect(worker.output.indexOf("test:pass:end")).toBeLessThan(worker.output.indexOf("test:db:close"));
    expect(worker.output.indexOf("test:db:close")).toBeLessThan(worker.output.indexOf(stopped));
    expect(worker.output).not.toContain("pass failed");
    assertNoProvider(worker);
  });

  it("--once still performs one bounded pass and exits promptly without starting a timer", async () => {
    seed();
    const worker = start(["--once"], { AI_DEFERRED_WORKER_INTERVAL_MS: "900000" });
    expect(await within(worker, 10_000)).toEqual({ code: 0, signal: null });
    expect(worker.output).toMatch(/ai:worker: job=none; status=idle; reason=idle/);
    expect(worker.output).not.toContain("ai:worker: started");
    expect(worker.output).not.toContain(stopped);
    assertNoProvider(worker);
  });

  it("worker restart with AI disabled preserves queued ciphertext and the attempt budget", async () => {
    seed();
    const repo = new Repo(openDb(file));
    let providerCalls = 0;
    const provider: AiProviderExecutor = async () => {
      providerCalls += 1;
      throw new Error("synthetic provider must not run in the disabled process");
    };
    const runtime = createAiRuntime({
      db: repo.db,
      config: parseAiDeploymentConfig(policy),
      providers: new Map([["groq", provider]]),
    });
    const enqueued = await runtime.gateway.run({
      context: authorizedAiSystemContext({ organizationId: 1, actor: "system", source: "authorized_system_job", tenantResolved: true }),
      task: "draft_reply",
      idempotencyKey: "liveness-ai-disabled-restart-001",
      input: { template: "synthetic", facts: { source: "liveness test" } },
      validateOutput: (value) => value,
    });
    expect(enqueued.status).toBe("queued");
    const job = repo.db.prepare(`SELECT id,status,reason_code,attempt_count,updated_at FROM ai_task_queue`).get() as {
      id: number; status: string; reason_code: string; attempt_count: number; updated_at: string;
    };
    const ciphertext = repo.db.prepare("SELECT encrypted_input FROM ai_deferred_inputs WHERE job_id=?").get(job.id) as { encrypted_input: string };
    expect(job).toMatchObject({ status: "queued", attempt_count: 0 });
    repo.db.close();

    const raw = JSON.parse(policy) as Record<string, unknown>;
    (raw.policy as Record<string, unknown>).enabled = false;
    const worker = start(["--once"], { AI_RUNTIME_POLICY_JSON: JSON.stringify(raw) });
    expect(await within(worker, 10_000)).toEqual({ code: 0, signal: null });
    expect(worker.output).toContain("ai:worker: paused/blocked — AI is disabled");
    expect(worker.output).toContain("attempt budgets unchanged");
    expect(worker.output).not.toContain(providerTraffic);
    expect(providerCalls).toBe(0);

    const after = new Repo(openDb(file));
    try {
      expect(after.db.prepare(`SELECT id,status,reason_code,attempt_count,updated_at FROM ai_task_queue WHERE id=?`).get(job.id)).toEqual(job);
      expect(after.db.prepare("SELECT encrypted_input FROM ai_deferred_inputs WHERE job_id=?").get(job.id)).toEqual(ciphertext);
      expect(after.db.prepare("SELECT COUNT(*) AS n FROM ai_operations").get()).toEqual({ n: 0 });
      expect(after.db.prepare("SELECT COUNT(*) AS n FROM ai_provider_attempts").get()).toEqual({ n: 0 });
    } finally { after.db.close(); }
  });

  it.each([
    { name: "without a policy", args: [], secret: true, policy: "", reason: "policy_not_configured" },
    { name: "without a policy in --once mode", args: ["--once"], secret: true, policy: "", reason: "policy_not_configured" },
    { name: "without a platform credential", args: [], secret: false, policy, reason: "runtime_not_configured" },
  ])("prints the existing idle line and exits promptly $name", async ({ args, secret, policy, reason }) => {
    seed(secret);
    const worker = start(args, { AI_RUNTIME_POLICY_JSON: policy });
    expect(await within(worker, 10_000)).toEqual({ code: 0, signal: null });
    expect(worker.output).toContain(`ai:worker: idle — ${reason}; no provider work`);
    expect(worker.output).not.toContain("ai:worker: started");
    expect(worker.output).not.toContain(stopped);
    assertNoProvider(worker);
  });

  it("keeps the existing interval clamp for standalone mode", async () => {
    seed();
    const worker = start([], { AI_DEFERRED_WORKER_INTERVAL_MS: "900001" });
    await waitFor(worker, () => worker.output.includes("ai:worker: started; interval_ms=30000"), "start with the default interval");
    expect(worker.child.kill("SIGTERM")).toBe(true);
    expect(await within(worker, 8_000)).toEqual({ code: 0, signal: null });
    assertNoProvider(worker);
  });
});
