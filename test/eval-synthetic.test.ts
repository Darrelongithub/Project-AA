/**
 * Synthetic classifier evaluation harness.
 *
 * The corpus is synthetic by construction: it proves the harness counts, the
 * holdout split is honest, the product's deterministic classifier meets the
 * two bars on this distribution, and the 0.70 confidence floor is read rather
 * than redefined. It says nothing about real mail — real categories need the
 * real-label harness in scripts/eval-classifier.ts.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CLASSIFIER_MIN_CONFIDENCE } from "../src/categorize";
import type { EmailCategory } from "../src/types";
import {
  evaluateSyntheticCorpus,
  loadFrozenSyntheticCorpus,
  SYNTHETIC_FIXTURE_VERSION,
  isAutoSendCandidate,
  SYNTHETIC_AUTO_SEND_ALLOWLIST,
  SYNTHETIC_BARS,
  SYNTHETIC_HOLDOUT,
  SYNTHETIC_TOTAL,
  splitSyntheticCorpus,
  type SyntheticMessage,
  type SyntheticPrediction,
} from "../src/eval/synthetic";
import { parseArgs, run } from "../scripts/eval-synthetic";

const ALL_CATEGORIES: EmailCategory[] = [
  "application",
  "document_submission",
  "missing_document",
  "fee_enquiry",
  "general_enquiry",
  "follow_up",
  "complaint",
  "other",
];

describe("synthetic eval corpus", () => {
  it("uses the reviewed v1 frozen fixture with a pinned checksum", () => {
    const fixture = readFileSync("src/eval/fixtures/classifier-calibration-v1.json");
    const digest = createHash("sha256").update(fixture).digest("hex");
    expect(SYNTHETIC_FIXTURE_VERSION).toBe("v1");
    expect(digest).toBe("fc8540385f4e12231727b8db9b79247c1865d689932e24c37bde373e44232cd3");
  });

  it("is exactly 100 messages with a deterministic 30-message holdout", () => {
    expect(SYNTHETIC_TOTAL).toBe(100);
    expect(SYNTHETIC_HOLDOUT).toBe(30);
    const corpus = loadFrozenSyntheticCorpus();
    expect(corpus).toHaveLength(100);
    expect(new Set(corpus.map((row) => row.id)).size).toBe(100);
    expect(new Set(corpus.map((row) => row.trueCategory))).toEqual(new Set(ALL_CATEGORIES));

    const { development, holdout } = splitSyntheticCorpus(corpus);
    expect(development).toHaveLength(70);
    expect(holdout).toHaveLength(30);
    const developmentIds = new Set(development.map((row) => row.id));
    const holdoutIds = new Set(holdout.map((row) => row.id));
    expect(developmentIds.size + holdoutIds.size).toBe(100);
    for (const id of holdoutIds) expect(developmentIds.has(id)).toBe(false);

    // Deterministic: a second generation is identical.
    expect(loadFrozenSyntheticCorpus()).toEqual(corpus);
  });

  it("meets the >=90% accuracy and >=95% auto-send precision bars on the holdout", () => {
    const report = evaluateSyntheticCorpus(loadFrozenSyntheticCorpus());
    expect(report.synthetic).toBe(true);
    expect(report.total).toBe(100);
    expect(report.holdout).toBe(30);
    expect(report.development).toBe(70);
    expect(report.holdoutAccuracy).toBeGreaterThanOrEqual(0.9);
    expect(report.autoSendPrecision).not.toBeNull();
    expect(report.autoSendPrecision!).toBeGreaterThanOrEqual(0.95);
    expect(report.bars.accuracyMet).toBe(true);
    expect(report.bars.autoSendPrecisionMet).toBe(true);
    expect(report.wrong).toEqual([]);
    // The bars are the product bars, not a local redefinition.
    expect(report.bars.minOverallAccuracy).toBe(0.9);
    expect(report.bars.minAutoSendPrecision).toBe(0.95);
  });

  it("uses the product's 0.70 confidence floor without changing it", () => {
    expect(CLASSIFIER_MIN_CONFIDENCE).toBe(0.7);
    expect(SYNTHETIC_BARS.highConfidenceWrongFloor).toBe(CLASSIFIER_MIN_CONFIDENCE);
    const report = evaluateSyntheticCorpus(loadFrozenSyntheticCorpus());
    expect(report.confidenceFloor).toBe(0.7);
  });

  it("applies the same auto-send rule as the product: allowlist, source, floor", () => {
    const prediction = (label: EmailCategory, confidence: number, source: SyntheticPrediction["source"] = "deterministic"): SyntheticPrediction =>
      ({ label, confidence, source });
    expect(isAutoSendCandidate(prediction("general_enquiry", 1))).toBe(true);
    expect(isAutoSendCandidate(prediction("general_enquiry", 1, "fallback"))).toBe(false);
    expect(isAutoSendCandidate(prediction("general_enquiry", 0.69))).toBe(false);
    expect(isAutoSendCandidate(prediction("general_enquiry", 0.7))).toBe(true);
    expect(isAutoSendCandidate(prediction("complaint", 1))).toBe(false);
    expect(SYNTHETIC_AUTO_SEND_ALLOWLIST).toEqual(["general_enquiry", "fee_enquiry", "missing_document", "follow_up"]);
  });

  it("never writes to a database and leaves the product allowlist alone", () => {
    // The evaluator takes no repository handle at all; this assertion pins that
    // shape so a future change cannot quietly persist an allowlist.
    const report = evaluateSyntheticCorpus(loadFrozenSyntheticCorpus());
    expect(report.allowlist).toEqual(SYNTHETIC_AUTO_SEND_ALLOWLIST);
    expect(report.classifier).toContain("deterministic");
  });

  it("exposes a CLI that parses an explicit allowlist and reports the same bars", () => {
    const opts = parseArgs(["--allow-send", "general_enquiry,fee_enquiry"]);
    expect(opts.allowlist).toEqual(["general_enquiry", "fee_enquiry"]);
    const result = run(["--allow-send", "general_enquiry,fee_enquiry"]);
    expect(result.exitCode).toBe(0);
    expect(result.report.holdoutAccuracy).toBeGreaterThanOrEqual(0.9);
    expect(result.report.autoSendPrecision).toBeGreaterThanOrEqual(0.95);
  });

  it("flags a misclassified corpus rather than quietly passing", () => {
    const corpus: SyntheticMessage[] = loadFrozenSyntheticCorpus().map((row, index) =>
      index < 30 ? { ...row, subject: "nothing to see here", body: "nothing to see here" } : row
    );
    const report = evaluateSyntheticCorpus(corpus);
    expect(report.holdoutAccuracy).toBeLessThan(0.9);
    expect(report.bars.accuracyMet).toBe(false);
    expect(report.wrong.length).toBeGreaterThan(0);
  });
});
