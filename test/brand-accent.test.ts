/**
 * Brand accent — the default accent is refined purple (#9a78c7), not red/gold.
 *
 * History: older organization themes used red/pink/gold defaults. Those legacy
 * pairs still migrate, while the current presentation palette resolves to purple
 * and lavender for both dark and light modes.
 */
import { describe, expect, it } from "vitest";
import type { Server } from "http";
import { openDb } from "../src/db/db";
import { Repo } from "../src/db/repo";
import { seedDefaults } from "../src/db/seed";
import { createApp } from "../src/web/server";
import { organizationTheme } from "../src/branding";
import { layout } from "../src/web/views";
import { hashPassword } from "../src/util/password";
import { webLogin } from "./helpers";
import { MockSender, MockVisionAdapter, type PipelineContext } from "../src/pipeline/adapters";
import { makeHeuristicWatcher } from "../src/watcher";

function luminance(hex: string): number {
  const value = parseInt(hex.slice(1), 16);
  const channels = [(value >> 16) & 255, (value >> 8) & 255, value & 255].map((channel) => {
    const srgb = channel / 255;
    return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function contrastRatio(foreground: string, background: string): number {
  const fg = luminance(foreground);
  const bg = luminance(background);
  return (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
}

function themeTokens(html: string, selector: string): Record<string, string> {
  const styles = Array.from(html.matchAll(/<style>([\s\S]*?)<\/style>/g), (match) => match[1]);
  const custom = styles.at(-1) ?? "";
  const rule = selector === "light"
    ? /\[data-theme="light"\]\{([^}]*)\}/.exec(custom)?.[1] ?? ""
    : new RegExp(`${selector}\\{([^}]*)\\}`).exec(custom)?.[1] ?? "";
  return Object.fromEntries(Array.from(rule.matchAll(/(--[a-z-]+):([^;]+)/g), (match) => [match[1], match[2]]));
}

describe("brand accent: purple, not red/gold", () => {
  it("organizations still on the pink default migrate to the purple accent", () => {
    const repo = new Repo(openDb(":memory:"));
    seedDefaults(repo);
    repo.createOrganization({ name: "Example Service Cooperative", refPrefix: "ORG" });
    // A database created before the change stores the pink default pair.
    repo.db.prepare("UPDATE organizations SET theme = ? WHERE id = 1")
      .run(JSON.stringify({ primary: "#650019", accent: "#e18b9a" }));
    const theme = organizationTheme(repo, 1);
    expect(theme.primary.toLowerCase()).toBe("#3b1d5f");
    expect(theme.accent.toLowerCase()).toBe("#9a78c7");
  });

  it("a deliberately customized theme is never overwritten", () => {
    const repo = new Repo(openDb(":memory:"));
    seedDefaults(repo);
    repo.createOrganization({ name: "Example Service Cooperative", refPrefix: "ORG" });
    repo.db.prepare("UPDATE organizations SET theme = ? WHERE id = 1")
      .run(JSON.stringify({ primary: "#123456", accent: "#654321" }));
    const theme = organizationTheme(repo, 1);
    expect(theme.primary.toLowerCase()).toBe("#123456");
    expect(theme.accent.toLowerCase()).toBe("#654321");
  });

  it("extreme customized colours retain readable light/dark text and button fills", () => {
    const lightHtml = layout({
      title: "Brand contrast",
      content: "",
      theme: "light",
      brand: { primary: "#ffffff", accent: "#ffff00" },
    });
    const light = themeTokens(lightHtml, "light");
    for (const background of ["#f0edf4", "#f6f3f9", "#f7f4fa", "#ffffff"]) {
      expect(contrastRatio(light["--plum"], background)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(light["--plum-mid"], background)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(light["--plum-deep"], background)).toBeGreaterThanOrEqual(4.5);
    }
    expect(contrastRatio(light["--plum-fill"], "#ffffff")).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(light["--plum-hover"], "#ffffff")).toBeGreaterThanOrEqual(4.5);

    const darkHtml = layout({
      title: "Brand contrast",
      content: "",
      theme: "dark",
      brand: { primary: "#123456", accent: "#123456" },
    });
    const dark = themeTokens(darkHtml, ":root");
    for (const background of ["#0a0810", "#130f19", "#1b1623", "#211a2b"]) {
      expect(contrastRatio(dark["--plum"], background)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(dark["--plum-mid"], background)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(dark["--plum-light"], background)).toBeGreaterThanOrEqual(4.5);
    }
    expect(contrastRatio(dark["--plum-fill"], "#ffffff")).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(dark["--plum-hover"], "#ffffff")).toBeGreaterThanOrEqual(4.5);
  });

  it("new organizations default to purple, and the light theme deepens it for paper", async () => {
    const repo = new Repo(openDb(":memory:"));
    seedDefaults(repo);
    repo.createOrganization({ name: "Example Service Cooperative", refPrefix: "ORG" });
    expect(organizationTheme(repo, 1).accent.toLowerCase()).toBe("#9a78c7");

    repo.createStaff("admin", "Administrator", hashPassword("admin123"), "admin");
    const sender = new MockSender();
    const ctx: PipelineContext = { repo, adapters: { vision: new MockVisionAdapter(), watcher: makeHeuristicWatcher(), sender } };
    const app = createApp({ repo, ctx });
    let server: Server | undefined;
    await new Promise<void>((resolve) => { server = app.listen(0, "127.0.0.1", () => resolve()); });
    try {
      const base = `http://127.0.0.1:${(server!.address() as { port: number }).port}`;
      const login = await webLogin(base, "admin", "admin123");
      expect(login.status).toBe(302);
      const home = await (await fetch(`${base}/`, { headers: { cookie: `${login.cookie}; theme=dark` } })).text();
      // The dark shell carries the accent as-is…
      expect(home).toContain("--plum-mid:#9a78c7");
      // …and the light theme gets the deepened plum (#4d3c64 = purple × 0.5).
      expect(home).toContain('[data-theme="light"]{--plum:#3b1d5f;--plum-mid:#4d3c64');
      // No trace of the pink default anywhere in the page's brand overrides.
      expect(home).not.toContain("#e18b9a");
    } finally {
      server?.close();
    }
  });
});
