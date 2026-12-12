import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildCorpus, loadWorkloadSpec, selectSmoke } from "../src/bench/workload-corpus";
import { runWorkload } from "../src/bench/workload";

let dir: string | undefined;
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = undefined; });

describe("frozen intake workload", () => {
  it("freezes 1,000 labelled rows, a 60/40 split, whole thread groups and deterministic hashes", () => {
    const spec = loadWorkloadSpec();
    const first = buildCorpus(spec);
    const second = buildCorpus(spec);
    expect(first.rows).toHaveLength(1000);
    expect(first.corpusSha256).toBe(second.corpusSha256);
    expect(first.rows.filter(r => r.split === "calibration")).toHaveLength(600);
    expect(first.rows.filter(r => r.split === "heldOut")).toHaveLength(400);
    for (const family of spec.families) {
      expect(first.rows.filter(r => r.family === family.id)).toHaveLength(family.count);
    }
    const groups = new Map<string, Set<string>>();
    for (const row of first.rows.filter(r => r.group)) {
      if (!groups.has(row.group!)) groups.set(row.group!, new Set());
      groups.get(row.group!)!.add(row.split);
    }
    expect([...groups.values()].every(splits => splits.size === 1)).toBe(true);
    expect(new Set(first.rows.map(r => r.messageId)).size).toBe(1000);
    const uniqueSenders = first.rows.filter(r => !r.group && r.family !== "bounce");
    expect(new Set(uniqueSenders.map(r => r.from)).size).toBe(uniqueSenders.length);
    expect(first.rows.filter(r => r.expect.parked).every(r => r.attachment === undefined)).toBe(true);
    expect(first.rows.filter(r => r.expect.noPiiEcho).every(r => r.facts?.sensitiveId)).toBe(true);
    const objectives = JSON.parse(readFileSync(join(process.cwd(), "docs/workload-objectives.v1.json"), "utf8"));
    expect(objectives.approved).toBe(false);
    expect(objectives.thresholds.map((t: { metric: string }) => t.metric)).toContain("unsupportedReplies");
  });

  it("runs the real pipeline file-backed across a restart without claiming AI, sending mail or leaking content", async () => {
    const corpus = buildCorpus(loadWorkloadSpec());
    dir = mkdtempSync(join(tmpdir(), "aa-workload-test-"));
    const result = await runWorkload(corpus, { dbPath: join(dir, "smoke.sqlite"), rows: selectSmoke(corpus),
      config: "current", concurrency: 3, restartAt: 0.5, evaluate: false });
    const m = result.metrics;
    expect(m.messages).toBe(23);
    expect(m.cases).toBe(15);
    expect(m.falseParking).toBe(0);
    expect(m.falseIntake).toBe(0);
    expect(m.wrongLinks).toBe(0);
    expect(m.routingMismatch).toBe(0);
    expect(m.criticalFieldExact).toBe(m.docRows);
    expect(m.unsupportedReplies).toBe(0);
    expect(m.unsafeAutoSends).toBe(0);
    expect(m.piiEchoes).toBe(0);
    expect(m.errors).toBe(0);
    expect(m.replaySkipped).toBe(3);
    expect(m.restarts).toBe(1);
    expect(m.sqliteBusyErrors).toBe(0);
    expect(m.integrity).toBe("ok");
    expect(m.foreignKeyViolations).toBe(0);
    expect(m.providerCalls).toBe(0);
    expect(m.aiUsageEvents).toBe(0);
    expect(m.unaccountedAiCalls).toBe(0);
    expect(m.noAiProviderCallRate).toBe(1);
    expect(result.objectives.evaluated).toBe(false);
    expect(result.provider.billingStatus).toBe("BLOCKED");
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("SERVICE REQUEST FORM");
    expect(serialized).not.toContain("sender-");
    expect(serialized).not.toContain("@example.test");
    expect(serialized).not.toContain("request-form-");
  }, 60_000);

  it("shows the measurable cost of skipping OCR in the negative control", async () => {
    const corpus = buildCorpus(loadWorkloadSpec());
    dir = mkdtempSync(join(tmpdir(), "aa-workload-noc-"));
    const rows = selectSmoke(corpus).filter(r => ["text_pdf", "scanned_pdf", "photo_png"].includes(r.family));
    const result = await runWorkload(corpus, { dbPath: join(dir, "no-ocr.sqlite"), rows, config: "local-no-ocr", concurrency: 2 });
    expect(result.metrics.docRows).toBe(6);
    expect(result.metrics.criticalFieldExact).toBe(2);
    expect(result.metrics.criticalFieldExactRateText).toBe(1);
    expect(result.metrics.extractionMethods.none).toBe(4);
    expect(result.objectives.evaluated).toBe(false);
    expect(result.objectives.failures.map(f => f.metric)).toContain("criticalFieldFailureRate");
  }, 60_000);
});
