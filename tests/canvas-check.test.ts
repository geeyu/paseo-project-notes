import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CHECK_RULES,
  checkPages,
  type CheckContext,
  type CheckRule,
  type FindingCategory,
} from "../server/canvas/check";
import * as cssAst from "../server/canvas/css-ast";
import * as svgGate from "../server/canvas/svg-gate";

afterEach(() => {
  vi.restoreAllMocks();
});

const PAGE_WITH_SVG_AND_CSS = `<!doctype html>
<html>
<head>
  <style>
    .x { font-size: 9px; transition: all 0.2s; color: #ddd; background-color: #fff; }
  </style>
</head>
<body>
  <main data-dc-id="root">
    <button data-dc-id="b"></button>
    <svg width="600" height="300"><text x="10" y="20" font-size="14">NoVB</text></svg>
  </main>
</body>
</html>`;

const CLEAN_PAGE = `<!doctype html>
<html>
<head>
  <meta name="viewport" content="width=device-width, initial-scale=1">
</head>
<body>
  <main data-dc-id="root"><img src="x.png"></main>
</body>
</html>`;

describe("CHECK_RULES pre-filtered registry", () => {
  it("declares typed rules across all 5 categories", () => {
    expect(CHECK_RULES.length).toBeGreaterThanOrEqual(19);
    const categories = new Set<FindingCategory>(CHECK_RULES.map((rule) => rule.category));
    expect(categories).toEqual(new Set(["html", "css", "color", "svg", "a11y"]));
    for (const rule of CHECK_RULES) {
      expect(typeof rule.id).toBe("string");
      expect(rule.id.length).toBeGreaterThan(0);
      expect(typeof rule.run).toBe("function");
    }
  });

  it("filters rules by categories BEFORE executing rules", () => {
    const htmlRun = vi.fn();
    const cssRun = vi.fn();
    const colorRun = vi.fn();
    const svgRun = vi.fn();
    const a11yRun = vi.fn();

    const rules: CheckRule[] = [
      { id: "r-html", category: "html", run: htmlRun },
      { id: "r-css", category: "css", run: cssRun },
      { id: "r-color", category: "color", run: colorRun },
      { id: "r-svg", category: "svg", run: svgRun },
      { id: "r-a11y", category: "a11y", run: a11yRun },
    ];

    checkPages([{ file: "a.html", html: PAGE_WITH_SVG_AND_CSS }], {
      categories: ["html"],
      rules,
    });

    expect(htmlRun).toHaveBeenCalledTimes(1);
    expect(cssRun).not.toHaveBeenCalled();
    expect(colorRun).not.toHaveBeenCalled();
    expect(svgRun).not.toHaveBeenCalled();
    expect(a11yRun).not.toHaveBeenCalled();
  });

  it("skips SVG auditing and CSS parsing entirely when their category is not requested", () => {
    const svgSpy = vi.spyOn(svgGate, "auditSvgElements");
    const cssSpy = vi.spyOn(cssAst, "parseCss");

    const htmlOnly = checkPages([{ file: "a.html", html: PAGE_WITH_SVG_AND_CSS }], {
      categories: ["html"],
    });
    expect(htmlOnly.every((f) => f.category === "html")).toBe(true);
    expect(svgSpy).not.toHaveBeenCalled();
    expect(cssSpy).not.toHaveBeenCalled();

    // SVG category on a page with no <svg> also skips SVG audit and CSS parsing
    const noSvgFindings = checkPages([{ file: "clean.html", html: CLEAN_PAGE }], {
      categories: ["svg"],
    });
    expect(noSvgFindings).toEqual([]);
    expect(svgSpy).not.toHaveBeenCalled();
    expect(cssSpy).not.toHaveBeenCalled();
  });

  it("filters target artboards by artboardFile BEFORE executing rules and skips non-matching artboards", () => {
    const svgSpy = vi.spyOn(svgGate, "auditSvgElements");
    const cssSpy = vi.spyOn(cssAst, "parseCss");
    const spyRuleRun = vi.fn((ctx: CheckContext) => {
      expect(ctx.targetSources.map((s) => s.file)).toEqual(["b.html"]);
    });

    // Matching a single page with no SVG/CSS must not parse or audit the skipped SVG/CSS page `a.html`.
    const a11yOnB = checkPages(
      [
        { file: "a.html", html: PAGE_WITH_SVG_AND_CSS },
        { file: "b.html", html: CLEAN_PAGE },
      ],
      { categories: ["a11y"], artboardFile: "b.html" },
    );
    expect(a11yOnB.map((f) => `${f.file}:${f.rule}`)).toEqual(["b.html:image-alt"]);
    expect(svgSpy).not.toHaveBeenCalled();
    expect(cssSpy).not.toHaveBeenCalled();

    // Custom rule sees pre-filtered targetSources only.
    checkPages(
      [
        { file: "a.html", html: PAGE_WITH_SVG_AND_CSS },
        { file: "b.html", html: CLEAN_PAGE },
      ],
      {
        artboardFile: "b.html",
        rules: [{ id: "probe", category: "html", run: spyRuleRun }],
      },
    );
    expect(spyRuleRun).toHaveBeenCalledTimes(1);

    // Non-matching artboardFile short-circuits before executing any rule at all.
    const neverRun = vi.fn();
    const empty = checkPages(
      [{ file: "a.html", html: PAGE_WITH_SVG_AND_CSS }],
      {
        artboardFile: "missing.html",
        rules: [{ id: "never", category: "html", run: neverRun }],
      },
    );
    expect(empty).toEqual([]);
    expect(neverRun).not.toHaveBeenCalled();
  });

  it("recommends window.__dcState in both message and hint for web-storage violations", () => {
    const html = `<!doctype html>
<html>
<head><meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body>
  <main data-dc-id="root"><script>localStorage.setItem("k", "v");</script></main>
</body>
</html>`;
    const findings = checkPages([{ file: "app.html", html }], { categories: ["html"] });
    const webStorage = findings.find((f) => f.rule === "web-storage");
    expect(webStorage).toBeDefined();
    expect(webStorage!.level).toBe("error");
    expect(webStorage!.message).toContain("window.__dcState");
    expect(webStorage!.message).not.toContain("hand it to the canvas");
    expect(webStorage!.hint).toContain("window.__dcState");
  });
});
