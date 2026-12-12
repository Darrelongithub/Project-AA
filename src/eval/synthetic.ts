/**
 * Synthetic classifier evaluation harness.
 *
 * Loads a frozen, synthetic 100-message corpus with known labels, holds out
 * 30 of those messages for evaluation, and runs the product's
 * deterministic keyword classifier over them and reports:
 *
 *   - overall accuracy on the holdout (bar: >= 90%),
 *   - auto-send precision on the holdout (bar: >= 95%) — of the messages the
 *     harness would allow to send unattended, how many were labelled right.
 *
 * This is a REGRESSION harness, not evidence about real mail. It never reads
 * or writes a database, never contacts Gmail or Gemini, and never changes the
 * product allow-list. The 0.70 confidence floor is the product's own
 * `CLASSIFIER_MIN_CONFIDENCE`; this harness reports against it and does not
 * modify it. Real categories may only be allow-listed after real labelled mail
 * clears the bars in `scripts/eval-classifier.ts`.
 */
import { categorizeEmail, CLASSIFIER_MIN_CONFIDENCE } from "../categorize";
import syntheticFixture from "./fixtures/classifier-calibration-v1.json";
import type { EmailCategory } from "../types";

export const SYNTHETIC_TOTAL = 100;
export const SYNTHETIC_HOLDOUT = 30;
/** Every 10th message, starting at index 0, 1 and 2, is held out: 30 of 100. */
export const SYNTHETIC_HOLDOUT_MODULUS = 10;
export const SYNTHETIC_HOLDOUT_REMAINDER = 3;

export const SYNTHETIC_BARS = {
  minOverallAccuracy: 0.9,
  minAutoSendPrecision: 0.95,
  /** The product floor, imported — never redefined here. */
  highConfidenceWrongFloor: CLASSIFIER_MIN_CONFIDENCE,
} as const;

/**
 * The candidate auto-send set for this harness. These are factual, non-decision
 * categories; the product's real allow-list starts empty and is unchanged by
 * this evaluation.
 */
export const SYNTHETIC_AUTO_SEND_ALLOWLIST: string[] = [
  "general_enquiry",
  "fee_enquiry",
  "missing_document",
  "follow_up",
];

export interface SyntheticMessage {
  id: string;
  subject: string;
  body: string;
  trueCategory: EmailCategory;
  hasAttachments: boolean;
}

export interface SyntheticPrediction {
  label: EmailCategory;
  confidence: number;
  /** The product treats a fallback label as human-bound even at high confidence. */
  source: "deterministic" | "fallback";
}

export const SYNTHETIC_FIXTURE_VERSION = "v1";

/** Load a committed, frozen synthetic corpus; never regenerate examples at run time. */
export function loadFrozenSyntheticCorpus(): SyntheticMessage[] {
  if (syntheticFixture.format !== "project-aa-synthetic-classifier" || syntheticFixture.version !== SYNTHETIC_FIXTURE_VERSION ||
      !Array.isArray(syntheticFixture.rows) || syntheticFixture.rows.length !== SYNTHETIC_TOTAL) {
    throw new Error("Frozen synthetic classifier fixture has an unsupported version or shape.");
  }
  return syntheticFixture.rows.map((row) => ({
    id: row.id,
    subject: row.subject,
    body: row.body,
    trueCategory: row.trueCategory as EmailCategory,
    hasAttachments: row.hasAttachments,
  }));
}

export interface SyntheticSplit {
  development: SyntheticMessage[];
  holdout: SyntheticMessage[];
}

export function splitSyntheticCorpus(rows: SyntheticMessage[]): SyntheticSplit {
  const holdout = rows.filter((_, index) => index % SYNTHETIC_HOLDOUT_MODULUS < SYNTHETIC_HOLDOUT_REMAINDER);
  const development = rows.filter((_, index) => index % SYNTHETIC_HOLDOUT_MODULUS >= SYNTHETIC_HOLDOUT_REMAINDER);
  return { development, holdout };
}

export function predictSynthetic(row: SyntheticMessage): SyntheticPrediction {
  return {
    label: categorizeEmail(row.subject, row.body, row.hasAttachments),
    confidence: 1,
    source: "deterministic",
  };
}

/** Same rule the product applies: allow-listed category, not a fallback, and
 *  at or above the 0.70 confidence floor. */
export function isAutoSendCandidate(prediction: SyntheticPrediction, allowlist: string[] = SYNTHETIC_AUTO_SEND_ALLOWLIST): boolean {
  return allowlist.includes(prediction.label)
    && prediction.source !== "fallback"
    && prediction.confidence >= SYNTHETIC_BARS.highConfidenceWrongFloor;
}

export interface SyntheticCategoryStats {
  category: string;
  support: number;
  predicted: number;
  correct: number;
  precision: number | null;
}

export interface SyntheticEvalReport {
  classifier: string;
  synthetic: true;
  total: number;
  development: number;
  holdout: number;
  holdoutCorrect: number;
  holdoutAccuracy: number;
  fullCorrect: number;
  fullAccuracy: number;
  allowlist: string[];
  autoSendPredicted: number;
  autoSendCorrect: number;
  autoSendPrecision: number | null;
  perCategory: SyntheticCategoryStats[];
  wrong: Array<{ id: string; trueCategory: string; predicted: string }>;
  bars: {
    accuracyMet: boolean;
    autoSendPrecisionMet: boolean;
    minOverallAccuracy: number;
    minAutoSendPrecision: number;
  };
  confidenceFloor: number;
}

export function evaluateSyntheticCorpus(
  rows: SyntheticMessage[],
  opts: { allowlist?: string[] } = {}
): SyntheticEvalReport {
  const allowlist = opts.allowlist ?? SYNTHETIC_AUTO_SEND_ALLOWLIST;
  const { development, holdout } = splitSyntheticCorpus(rows);
  const predictions = rows.map(predictSynthetic);

  const holdoutIndexes = new Set<number>();
  rows.forEach((_, index) => {
    if (index % SYNTHETIC_HOLDOUT_MODULUS < SYNTHETIC_HOLDOUT_REMAINDER) holdoutIndexes.add(index);
  });

  let fullCorrect = 0;
  let holdoutCorrect = 0;
  let autoSendPredicted = 0;
  let autoSendCorrect = 0;
  const wrong: SyntheticEvalReport["wrong"] = [];
  const perCategory = new Map<string, SyntheticCategoryStats>();
  const categories = [...new Set([...rows.map((row) => row.trueCategory), ...predictions.map((prediction) => prediction.label)])].sort();
  for (const category of categories) {
    perCategory.set(category, { category, support: 0, predicted: 0, correct: 0, precision: null });
  }

  rows.forEach((row, index) => {
    const prediction = predictions[index];
    const isCorrect = prediction.label === row.trueCategory;
    if (isCorrect) fullCorrect += 1;
    const stats = perCategory.get(row.trueCategory);
    if (stats) stats.support += 1;
    const predictedStats = perCategory.get(prediction.label);
    if (predictedStats) predictedStats.predicted += 1;
    if (isCorrect && stats) stats.correct += 1;
    if (!isCorrect) wrong.push({ id: row.id, trueCategory: row.trueCategory, predicted: prediction.label });
    if (holdoutIndexes.has(index)) {
      if (isCorrect) holdoutCorrect += 1;
      if (isAutoSendCandidate(prediction, allowlist)) {
        autoSendPredicted += 1;
        if (isCorrect) autoSendCorrect += 1;
      }
    }
  });

  for (const stats of perCategory.values()) {
    stats.precision = stats.predicted === 0 ? null : stats.correct / stats.predicted;
  }

  const holdoutAccuracy = holdout.length === 0 ? 0 : holdoutCorrect / holdout.length;
  const fullAccuracy = rows.length === 0 ? 0 : fullCorrect / rows.length;
  const autoSendPrecision = autoSendPredicted === 0 ? null : autoSendCorrect / autoSendPredicted;

  return {
    classifier: "deterministic keyword matcher (synthetic corpus)",
    synthetic: true,
    total: rows.length,
    development: development.length,
    holdout: holdout.length,
    holdoutCorrect,
    holdoutAccuracy: Number(holdoutAccuracy.toFixed(4)),
    fullCorrect,
    fullAccuracy: Number(fullAccuracy.toFixed(4)),
    allowlist: [...allowlist],
    autoSendPredicted,
    autoSendCorrect,
    autoSendPrecision: autoSendPrecision === null ? null : Number(autoSendPrecision.toFixed(4)),
    perCategory: [...perCategory.values()],
    wrong,
    bars: {
      accuracyMet: holdoutAccuracy >= SYNTHETIC_BARS.minOverallAccuracy,
      autoSendPrecisionMet: autoSendPrecision !== null && autoSendPrecision >= SYNTHETIC_BARS.minAutoSendPrecision,
      minOverallAccuracy: SYNTHETIC_BARS.minOverallAccuracy,
      minAutoSendPrecision: SYNTHETIC_BARS.minAutoSendPrecision,
    },
    confidenceFloor: CLASSIFIER_MIN_CONFIDENCE,
  };
}

export function formatSyntheticReport(report: SyntheticEvalReport): string {
  const pct = (value: number | null): string => (value === null ? "  n/a" : `${(value * 100).toFixed(1)}%`);
  const lines: string[] = [];
  lines.push(`Synthetic classifier evaluation — ${report.classifier}`);
  lines.push(`Corpus: ${report.total} synthetic messages · development ${report.development} · holdout ${report.holdout}`);
  lines.push(`Holdout accuracy: ${report.holdoutCorrect}/${report.holdout} (${pct(report.holdoutAccuracy)})`);
  lines.push(`Full-corpus accuracy: ${report.fullCorrect}/${report.total} (${pct(report.fullAccuracy)})`);
  lines.push(`Auto-send precision (holdout, allowlist ${report.allowlist.join(", ") || "(empty)"}): ${report.autoSendCorrect}/${report.autoSendPredicted} (${pct(report.autoSendPrecision)})`);
  lines.push("");
  lines.push("Per category (holdout support / predicted / correct / precision):");
  for (const stats of report.perCategory) {
    lines.push(`  ${stats.category.padEnd(22)} ${String(stats.support).padStart(4)} ${String(stats.predicted).padStart(9)} ${String(stats.correct).padStart(8)} ${pct(stats.precision).padStart(9)}`);
  }
  lines.push("");
  lines.push(`Bars: accuracy >= ${report.bars.minOverallAccuracy * 100}% → ${report.bars.accuracyMet ? "MET" : "NOT MET"}`);
  lines.push(`      auto-send precision >= ${report.bars.minAutoSendPrecision * 100}% → ${report.bars.autoSendPrecisionMet ? "MET" : "NOT MET"}`);
  lines.push(`      confidence floor used: ${report.confidenceFloor} (CLASSIFIER_MIN_CONFIDENCE, unchanged)`);
  if (report.wrong.length) {
    lines.push("");
    lines.push(`Misclassified (${report.wrong.length}) — ids only:`);
    for (const item of report.wrong) lines.push(`  ${item.id}  true=${item.trueCategory}  predicted=${item.predicted}`);
  } else {
    lines.push("");
    lines.push("No misclassified messages in the synthetic corpus.");
  }
  lines.push("");
  lines.push("Synthetic regression harness only — not evidence about real mail. The product allow-list is unchanged.");
  return lines.join("\n");
}
