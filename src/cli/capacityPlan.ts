#!/usr/bin/env node
/** Emit planning tables from measured workload evidence; never purchases capacity. */
import { writeFileSync } from "node:fs";
import { capacityMarkdown, computeCapacity, loadScenarios, measuredBasis } from "../bench/capacity";

function arg(name: string, fallback: string): string {
  const hit = process.argv.find(a => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
}
try {
  const scenarios = loadScenarios();
  const measured = measuredBasis(arg("evidence", "docs/workload-results-2026-12-12.json"), arg("run", "current/heldOut"));
  const results = computeCapacity(scenarios, measured);
  const markdown = capacityMarkdown(scenarios, measured, results);
  console.log(markdown);
  const out = arg("out", `docs/capacity-results-${new Date().toISOString().slice(0, 10)}.json`);
  writeFileSync(out, `${JSON.stringify({ version: "capacity-results.v1", generatedAt: new Date().toISOString(),
    scenarios: scenarios.version, measured, commercialApproved: false,
    note: "Planning estimates from published list prices and planning inputs. Not owner-approved, not billed usage, not a capacity purchase.",
    results }, null, 2)}\n`);
  console.log(`\nresults: ${out}`);
} catch (error) {
  console.error(error instanceof Error ? error.message : "capacity plan failed");
  process.exitCode = 1;
}
