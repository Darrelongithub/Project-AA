/**
 * Desktop design layer.
 *
 * The layer is presentation-only: it must not change routes, forms, labels
 * relied on by assistive technology, or brand-token ordering. These tests pin
 * the parts that affect behaviour — CSS order, the busy-state script, nav
 * tooltips, and the case-row colour-collision fix.
 */
import { describe, expect, it } from "vitest";
import { DESIGN_CSS, DESIGN_JS } from "../src/web/design";
import { layout } from "../src/web/views";
import type { StaffUser } from "../src/types";

function loggedInLayout(extra: Partial<Parameters<typeof layout>[0]> = {}, role: "officer" | "admin" = "officer"): string {
  const user = {
    id: 3,
    username: role === "admin" ? "admin" : "officer",
    display_name: role === "admin" ? "Administrator" : "Case Officer",
    role,
    is_platform_admin: false,
    active: true,
    created_at: "2026-12-20T00:00:00Z",
    last_login_at: null,
    failed_logins: 0,
    locked_until: null,
  } as unknown as StaffUser;
  return layout({
    title: "Overview",
    content: "<p>Content</p>",
    user,
    csrf: "test-csrf",
    theme: "light",
    institution: "Example Organization",
    active: "dashboard",
    ...extra,
  });
}

describe("desktop design layer", () => {
  it("loads the single design stylesheet before organization brand overrides", () => {
    const html = loggedInLayout({
      brand: { primary: "#123456", accent: "#654321" },
    });
    const styleBlocks = Array.from(html.matchAll(/<style>([\s\S]*?)<\/style>/g), (match) => match[1]);
    expect(styleBlocks).toHaveLength(2);
    const css = styleBlocks[0];
    // The base and design layers now live in one stylesheet: it must carry the
    // reference appearance modes and the migrated component fixes.
    const modeDefinition = css.indexOf('[data-mode="obsidian"]');
    const designDefinition = css.indexOf("tr.case-row");
    const brandVariableDefinition = styleBlocks[1].indexOf(":root{--plum:");
    const brandLightDefinition = styleBlocks[1].indexOf('[data-theme="light"]{--plum:');
    expect(modeDefinition).toBeGreaterThanOrEqual(0);
    expect(designDefinition).toBeGreaterThanOrEqual(0);
    expect(css.indexOf(":root{--plum:")).toBe(-1);
    expect(brandVariableDefinition).toBeGreaterThanOrEqual(0);
    expect(brandLightDefinition).toBeGreaterThanOrEqual(0);
    // The brand overrides are in a later <style> block, so equal-specificity
    // custom properties there win over the design layer by cascade order.
    expect(html.indexOf("<style>", html.indexOf("</style>"))).toBeGreaterThan(html.indexOf("</style>"));
    expect(styleBlocks[1]).toContain(":root{--plum:");
    expect(styleBlocks[1]).toContain('[data-theme="light"]{--plum:');
  });

  it("keeps organization brand variables available to override the design layer", () => {
    const html = loggedInLayout({
      brand: { primary: "#123456", accent: "#654321" },
    });
    expect(html).toContain(":root{--plum:");
    expect(html).toContain('[data-theme="light"]{--plum:');
    const designPosition = html.indexOf("tr.case-row");
    const brandPosition = html.indexOf(":root{--plum:");
    expect(designPosition).toBeGreaterThanOrEqual(0);
    expect(brandPosition).toBeGreaterThan(designPosition);
  });

  it("includes the case-row colour-collision and overflow fixes", () => {
    expect(DESIGN_CSS).toContain('tr.case-row[class*="b-"] { background: transparent; color: inherit; border-color: transparent; }');
    expect(DESIGN_CSS).toContain(".card { overflow-x: auto; }");
    expect(DESIGN_CSS).toContain(".card.nopad { overflow: hidden; }");
    expect(DESIGN_CSS).toContain(".case-ref { white-space: nowrap;");
  });

  it("does not remove nav descriptions from the DOM when only their visual display is removed", () => {
    const html = loggedInLayout();
    expect(html).toContain('<small class="nav-description">A considered view of your operation</small>');
    expect(html).toContain('title="A considered view of your operation"');
    expect(DESIGN_CSS).toContain(".nav-description { display: none; }");
  });

  it("renders built-in navigation descriptions as safe title attributes", () => {
    const html = loggedInLayout();
    expect(html).toContain('title="Work awaiting your attention"');
    expect(html).toContain('title="Correspondence received"');
    expect(html).toContain('title="Your profile and access"');
  });

  it("uses sentence-case shell labels while preserving the brand descriptor", () => {
    const html = loggedInLayout();
    // The old all-caps workspace eyebrow is gone with the sidebar shell; the
    // floating header keeps the brand descriptor and sentence-case nav labels.
    expect(html).toContain("<small>CASE OPERATIONS WORKSPACE</small>");
    expect(html).toContain('<span class="nav-label">Overview</span>');
    expect(html).not.toContain("<i>/</i> WORKSPACE</span>");
    expect(html).not.toContain(">WORKSPACE</span>");
  });

  it("moves organization switcher layout from inline style to the design layer", () => {
    const html = loggedInLayout({
      organizations: [
        { id: 1, name: "Example Organization" },
        { id: 2, name: "Other Organization" },
      ],
    }, "admin");
    expect(html).toContain('<form method="post" action="/org/switch" class="org-switcher" id="org-switcher">');
    expect(html).not.toContain('id="org-switcher" style="margin:0 0 10px"');
    expect(html).toContain('<label for="org-switch-select" class="small muted" style="display:block;margin-bottom:4px">Organization</label>');
    expect(DESIGN_CSS).toContain(".org-switcher { display: flex; gap: 5px; align-items: center; }");

    const officerHtml = loggedInLayout();
    expect(officerHtml).toContain('<div class="small muted org-current">Example Organization</div>');
    expect(officerHtml).not.toContain('<div class="small muted org-current" style="margin:0 0 10px">');
  });

  it("includes busy-state script and clears it after bfcache restoration", () => {
    const html = loggedInLayout();
    expect(html).toContain("aria-busy");
    expect(html).toContain("pageshow");
    expect(html).toContain("6000");
    expect(DESIGN_JS).toContain("document.addEventListener('submit'");
    expect(DESIGN_JS).toContain("b.closest('.iconbtn')");
    expect(DESIGN_JS).toContain("window.addEventListener('pageshow'");
  });

  it("respects reduced-motion preferences for animations and view transitions", () => {
    expect(DESIGN_CSS).toContain("@media (prefers-reduced-motion: reduce)");
    expect(DESIGN_CSS).toContain("animation-duration: .001ms !important");
    expect(DESIGN_CSS).toContain("::view-transition-group(*), ::view-transition-old(*), ::view-transition-new(*) { animation: none !important; }");
  });

  it("keeps gauge rings inside their tiles at any width (no clipped captions)", () => {
    const html = loggedInLayout();
    // The ring box must match the SVG viewBox ratio and never exceed the tile:
    // a fixed 180x150 box clipped the 153px-tall render and the caption text.
    expect(html).toContain("aspect-ratio: 200 / 170");
    expect(html).toContain("width: min(180px, 100%)");
    expect(html).not.toContain("width: 180px; height: 150px");
  });

  it("collapses the templates editor/preview split on narrow screens", () => {
    const html = loggedInLayout();
    expect(html).toContain(".tpl-split { display: grid; grid-template-columns: minmax(0,1.2fr) minmax(0,1fr); gap: 22px; }");
    expect(html).toContain("@media (max-width: 900px) { .tpl-split { grid-template-columns: 1fr; } }");
  });

  it("stacks form fields full-width on small screens instead of clipping them", () => {
    expect(DESIGN_CSS).toContain("@media (max-width: 700px) {");
    expect(DESIGN_CSS).toContain(".formrow > div { min-width: 0; flex-basis: 100% !important; }");
    expect(DESIGN_CSS).toContain(".field { min-width: 0 !important; }");
    expect(DESIGN_CSS).toContain("input, select, textarea { min-width: 0; }");
  });

  it("does not remove accessible navigation descriptions from screen-reader text", () => {
    const html = loggedInLayout();
    expect(html).toContain("Review matters in progress");
    expect(html).toContain("Correspondence received");
    expect(html).toContain("Your profile and access");
  });
});
