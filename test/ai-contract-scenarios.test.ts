import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

type ScenarioFixture = {
  format: string;
  version: string;
  scenarios: Array<{
    id: string;
    area: string;
    precondition: string;
    action: string;
    expected: Record<string, unknown>;
    covered_by: string[];
  }>;
};

const scenarios = JSON.parse(readFileSync("docs/ai-runtime-scenarios.v1.json", "utf8")) as ScenarioFixture;

describe("machine-readable AI runtime contract scenarios", () => {
  it("has a versioned, unique, content-free scenario matrix with a verification reference per row", () => {
    expect(scenarios.format).toBe("project-aa-ai-runtime-scenarios");
    expect(scenarios.version).toBe("v1");
    expect(scenarios.scenarios.length).toBeGreaterThanOrEqual(8);
    const ids = scenarios.scenarios.map((scenario) => scenario.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const scenario of scenarios.scenarios) {
      expect(scenario.id).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
      expect(scenario.area).toBeTruthy();
      expect(scenario.precondition).toBeTruthy();
      expect(scenario.action).toBeTruthy();
      expect(Object.keys(scenario.expected).length).toBeGreaterThan(0);
      expect(scenario.covered_by.length).toBeGreaterThan(0);
      for (const reference of scenario.covered_by) {
        const relativePath = reference.split(":", 1)[0];
        expect(existsSync(resolve(process.cwd(), relativePath)), reference).toBe(true);
      }
      expect(JSON.stringify(scenario.expected)).not.toMatch(/customer (?:text|body|subject)|personal data/i);
    }
    expect(ids).toContain("workspace-concurrency-cap-queues-overflow");
    expect(ids).toContain("paid-ai-top-ups-unavailable");
  });
});
