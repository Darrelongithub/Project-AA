#!/usr/bin/env node
/**
 * Run the frozen 1,000-message intake workload. Writes measured evidence; it
 * never sends mail, calls a paid model, charges a customer or deploys anything.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildCorpus, loadWorkloadSpec, materializeAttachments, selectSmoke, type CorpusRow } from "../bench/workload-corpus";
import { runWorkload, type WorkloadConfig } from "../bench/workload";

function arg(name: string, fallback: string): string {
  const hit = process.argv.find(a => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
}
function flag(name: string): boolean { return process.argv.includes(`--${name}`); }
function gitSha(): string {
  try { return execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(); } catch { return "unavailable"; }
}

async function main() {
  process.env.LOG_LEVEL = process.env.LOG_LEVEL ?? "error";
  const splitArg = arg("split", "both");
  const configArg = arg("config", "all");
  if (!["both", "calibration", "heldOut"].includes(splitArg)) throw new Error("Invalid --split");
  if (!["all", "current", "local-no-ocr"].includes(configArg)) throw new Error("Invalid --config");
  const concurrency = Number(arg("concurrency", "6"));
  const restartAt = flag("no-restart") ? undefined : Number(arg("restart", "0.5"));
  const limit = arg("limit", "") ? Number(arg("limit", "")) : null;
  const smoke = flag("smoke") || Boolean(limit);
  const selections: Partial<Record<WorkloadConfig, string>> = configArg === "all"
    ? { current: "current", "local-no-ocr": "local-no-ocr" } : { [configArg as WorkloadConfig]: configArg };
  const splits = splitArg === "both" ? ["calibration", "heldOut"] as const : [splitArg as "calibration" | "heldOut"];

  const corpus = buildCorpus(loadWorkloadSpec());
  const baseRows = smoke ? selectSmoke(corpus) : corpus.rows;
  const selected = (split: string): CorpusRow[] => {
    const rows = baseRows.filter(r => r.split === split);
    return limit ? rows.slice(0, limit) : rows;
  };
  const runs = [];
  let heldOutFailures = 0;
  for (const [config] of Object.entries(selections) as [WorkloadConfig, string][]) {
    for (const split of splits) {
      const rows = selected(split);
      if (rows.length === 0) continue;
      await materializeAttachments(rows);
      const dir = mkdtempSync(join(tmpdir(), "aa-workload-"));
      try {
        const result = await runWorkload(corpus, { dbPath: join(dir, "workload.sqlite"), rows, config, concurrency,
          restartAt, evaluate: split === "heldOut" && config === "current", label: `${config}/${split}` });
        runs.push(result);
        const m = result.metrics;
        console.log(`${config}/${split}: n=${m.messages} cases=${m.cases} parked-errors=${m.falseParking}/${m.falseIntake} ` +
          `thread-links=${m.wrongLinks} routing=${(m.routingMismatchRate * 100).toFixed(1)}% doc-exact=${m.criticalFieldExact}/${m.docRows} ` +
          `p95=${m.p95LatencyMs}ms p99=${m.p99LatencyMs}ms busy=${m.sqliteBusyErrors} errors=${m.errors}`);
        if (split === "heldOut" && config === "current") {
          heldOutFailures = result.objectives.failures.length;
          console.log(result.objectives.failures.length === 0
            ? "held-out: proposed thresholds met (not owner-approved, not a commercial commitment)"
            : `held-out: ${result.objectives.failures.length} proposed threshold(s) missed: ${result.objectives.failures.map(f => f.metric).join(", ")}`);
        }
      } finally { rmSync(dir, { recursive: true, force: true }); }
    }
  }
  const output = {
    version: "workload-evidence.v1", generatedAt: new Date().toISOString(), gitSha: gitSha(),
    specSha256: corpus.specSha256, corpusSha256: corpus.corpusSha256, selectedRows: baseRows.length,
    smoke, limit, objectivesApproved: false,
    note: "Measured on one sandbox host with a fake sender and no paid model. BLOCKED items remain unmeasured. Not a production capacity claim or launch approval.",
    runs,
  };
  const out = arg("out", `docs/workload-results-${new Date().toISOString().slice(0, 10)}.json`);
  writeFileSync(out, `${JSON.stringify(output, null, 2)}\n`);
  console.log(`evidence: ${out}`);
  if (heldOutFailures > 0) process.exitCode = 2;
}
main().catch(error => { console.error(error instanceof Error ? error.message : "workload failed"); process.exitCode = 1; });
