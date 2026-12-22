/**
 * Theme coverage for the shared server-rendered design system.
 *
 * These assertions pin the token contract and the responsive dashboard
 * components, so later UI migrations cannot accidentally bring back selectors
 * for retired screens or leave the overview without light/dark states.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// The stylesheet moved into design.ts (single authoritative stylesheet).
const source = readFileSync(path.join(__dirname, "..", "src", "web", "design.ts"), "utf8");
const css = source.match(/export const DESIGN_CSS = `([\s\S]*?)`;/)?.[1] ?? "";

describe("dashboard theme coverage", () => {
  it("no hard near-black inset shadows remain in the design system", () => {
    expect(css).not.toMatch(/inset 0 -2px 0 rgba\(0,0,0/);
  });

  it("defines separate dark and light surface tokens", () => {
    expect(css).toMatch(/\[data-theme="dark"\]\s*\{[^}]*--bg: #0a0810/);
    expect(css).toMatch(/\[data-theme="dark"\]\s*\{[^}]*--shell-bg: #100c16/);
    expect(css).toMatch(/\[data-theme="light"\]\s*\{[^}]*--bg: #f6f3f9/);
    expect(css).toMatch(/\[data-theme="light"\]\s*\{[^}]*--card: #ffffff/);
    expect(css).toMatch(/\[data-theme="light"\]\s*\{[^}]*--shell-bg: #fbf9fd/);
  });

  it("dashboard cards and copy use semantic theme tokens", () => {
    expect(css).toMatch(/\.overview-header\s*\{[^}]*background:\s*var\(--card\)/);
    expect(css).toMatch(/\.overview-count\s*\{[^}]*background:\s*var\(--card2\)[^}]*color:\s*var\(--ink\)/);
    expect(css).toMatch(/\.overview-count strong\s*\{[^}]*color:\s*var\(--plum-mid\)/);
    expect(css).toMatch(/\.automation-summary\s*\{[^}]*background:\s*var\(--plum-wash\)/);
  });

  it("the new overview stacks cleanly at tablet and phone breakpoints", () => {
    expect(css).toMatch(/@media \(max-width: 1000px\)[\s\S]*?\.cols-v3\s*\{\s*grid-template-columns:1fr/);
    expect(css).toMatch(/@media \(max-width: 720px\)[\s\S]*?\.overview-header\s*\{\s*grid-template-columns:1fr/);
    expect(css).toMatch(/@media \(max-width: 720px\)[\s\S]*?\.overview-count-grid\s*\{\s*grid-template-columns:repeat\(2,minmax\(0,1fr\)\)/);
    expect(css).toMatch(/@media \(max-width: 720px\)[\s\S]*?\.automation-summary\s*\{\s*grid-template-columns:1fr/);
  });

  it("provides visible keyboard focus and generous control targets", () => {
    expect(css).toContain(".skip-link:focus { top: 12px; color: var(--on); }");
    expect(css).toMatch(/outline:\s*2px solid var\(--plum-mid\)/);
    expect(css).toMatch(/\.iconbtn\s*\{[^}]*min-width:\s*44px[^}]*min-height:\s*44px/);
    expect(css).toMatch(/\.btn\s*\{[^}]*min-height:\s*44px/);
    expect(css).toMatch(/input:not\(\[type="checkbox"\]\)[^}]*min-height:\s*44px/);
  });

  it("keeps the Geist display and body font stack", () => {
    expect(css).not.toMatch(/font-family:\s*"Instrument Serif"/);
    expect(css).toMatch(/--font-display:\s*"Geist"/);
    expect(css).toMatch(/--font-body:\s*"Geist"/);
  });
});
