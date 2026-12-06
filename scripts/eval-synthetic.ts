/**
 * Synthetic classifier evaluation CLI.
 *
 *   npm run eval:synthetic
 *   npm run eval:synthetic -- --allow-send general_enquiry,fee_enquiry --json report.json
 *
 * Generates the deterministic 100-message synthetic corpus, evaluates the
 * product's deterministic classifier on the 30-message holdout, prints a
 * report and exits non-zero unless both bars are met:
 *   - holdout accuracy >= 90%
 *   - auto-send precision >= 95%
 *
 * It writes no database rows and changes no product settings. The 0.70
 * confidence floor is read from `CLASSIFIER_MIN_CONFIDENCE` and is never
 * modified. This is a regression harness, not real-label evidence.
 */
import * as fs from "node:fs";
import {
  evaluateSyntheticCorpus,
  formatSyntheticReport,
  generateSyntheticCorpus,
  SYNTHETIC_AUTO_SEND_ALLOWLIST,
} from "../src/eval/synthetic";

interface CliOptions {
  allowlist: string[];
  json?: string;
}

export function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = { allowlist: [...SYNTHETIC_AUTO_SEND_ALLOWLIST] };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = (): string => {
      const value = argv[index + 1];
      if (value === undefined) throw new Error(`${arg} needs a value`);
      index += 1;
      return value;
    };
    if (arg === "--allow-send") {
      opts.allowlist = next().split(",").map((value) => value.trim().toLowerCase()).filter(Boolean);
    } else if (arg === "--json") {
      opts.json = next();
    } else if (arg === "--help" || arg === "-h") {
      throw new Error("usage: [--allow-send a,b,c] [--json OUT]");
    } else {
      throw new Error(`unknown argument ${arg}`);
    }
  }
  return opts;
}

export function run(argv: string[]): { report: ReturnType<typeof evaluateSyntheticCorpus>; exitCode: number } {
  const opts = parseArgs(argv);
  const corpus = generateSyntheticCorpus();
  const report = evaluateSyntheticCorpus(corpus, { allowlist: opts.allowlist });
  process.stdout.write(`${formatSyntheticReport(report)}\n`);
  if (opts.json) {
    fs.writeFileSync(opts.json, `${JSON.stringify(report, null, 2)}\n`);
    process.stdout.write(`\nwrote ${opts.json}\n`);
  }
  const failed = !report.bars.accuracyMet || !report.bars.autoSendPrecisionMet || report.wrong.length > 0;
  return { report, exitCode: failed ? 1 : 0 };
}

/* istanbul ignore next — CLI entry point */
if (require.main === module) {
  try {
    process.exitCode = run(process.argv.slice(2)).exitCode;
  } catch (error: unknown) {
    process.stderr.write(`${(error as Error).message}\n`);
    process.exitCode = 2;
  }
}
