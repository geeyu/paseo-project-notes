import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire, isBuiltin } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { build } from "esbuild";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import { checkPages, htmlUsesCssVariable } from "../server/canvas/check";
import { UI_TOKEN_PRESET_CSS } from "../server/canvas/color-gate";
import { compressToWebp, dimensionsFromBytes, MAX_REFERENCE_BYTES } from "../server/canvas/compress";
import { inlineHtml } from "../server/canvas/inline";
import { resolvePluginDirs } from "../server/canvas/tools";

describe("AST-backed canvas inlineHtml (parse5 + css-tree + magic-string)", () => {
  let root = "";
  afterEach(async () => {
    if (root) await rm(root, { recursive: true, force: true });
    root = "";
  });

  it("inlines local stylesheets, @import with media queries, url(), scripts, SVG xlink:href and inline styles while ignoring comments", async () => {
    root = await mkdtemp(path.join(tmpdir(), "pn-inline-ast-"));
    await mkdir(path.join(root, "assets"), { recursive: true });
    await writeFile(path.join(root, "assets", "dot.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    await writeFile(path.join(root, "assets", "sub.css"), ".sub { background: url(dot.png); }\n");
    await writeFile(
      path.join(root, "main.css"),
      `/* @import "ignored.css"; .fake { background: url(assets/dot.png); } */\n@import "assets/sub.css" screen and (max-width: 600px);\n.hero { background-image: url("assets/dot.png"); }\n`,
    );
    await writeFile(path.join(root, "app.js"), "window.__ok = '</script>';");

    const htmlFile = path.join(root, "index.html");
    const html = [
      "<!doctype html>",
      "<html>",
      "<head>",
      `<!-- <link rel="stylesheet" href="main.css"><img src="assets/dot.png"> -->`,
      `<link rel="stylesheet" href="main.css">`,
      `<style>/* url(assets/dot.png) */ .box { background: url(assets/dot.png); }</style>`,
      "</head>",
      "<body>",
      `<img src="assets/dot.png" style="background: url('assets/dot.png')">`,
      `<svg><image xlink:href="assets/dot.png"/></svg>`,
      `<script src="app.js" defer></script>`,
      `<script>const fake = '<img src="assets/dot.png">';</script>`,
      "</body>",
      "</html>",
    ].join("\n");

    const result = await inlineHtml(html, htmlFile, root);
    expect(result.html).toContain('<style data-dc-href="main.css">');
    expect(result.html).toContain("@media screen and (max-width: 600px)");
    expect(result.html).toContain('url("data:image/png;base64,iVBORw0KGgo=")');
    expect(result.html).toContain('xlink:href="data:image/png;base64,iVBORw0KGgo="');
    expect(result.html).toContain('<script defer data-dc-src="app.js">');
    expect(result.html).toContain("<\\/script");
    // HTML comment, CSS comment, and JS string stay completely untouched.
    expect(result.html).toContain('<!-- <link rel="stylesheet" href="main.css"><img src="assets/dot.png"> -->');
    expect(result.html).toContain('/* @import "ignored.css"; .fake { background: url(assets/dot.png); } */');
    expect(result.html).toContain("const fake = '<img src=\"assets/dot.png\">';");
    expect(result.files.some((file) => file.endsWith("assets/sub.css"))).toBe(true);
    expect(result.files.some((file) => file.endsWith("ignored.css"))).toBe(false);
  });
});

describe("AST-backed canvas checkPages & htmlUsesCssVariable", () => {
  it("ignores HTML comments, CSS comments, and JS comments instead of firing false positives", () => {
    const html = [
      "<!doctype html>",
      "<html>",
      "<head>",
      `<meta name="viewport" content="width=device-width, initial-scale=1">`,
      "<style>",
      "/* background: url(https://cdn.example.com/a.png); transition: all 0.2s; font-size: 9px; outline: none; */",
      "@media (max-width: 820px) { .card { padding: 12px; } }",
      "@media (prefers-reduced-motion: reduce) { * { animation: none; } }",
      ".btn:focus-visible { outline: 2px solid #2563eb; }",
      ".btn { transition: opacity 0.2s; font-size: 14px; outline: none; color: var(--brand); }",
      "</style>",
      "</head>",
      "<body>",
      `<!-- <img src="https://cdn.example.com/x.png"><button></button> -->`,
      `<main data-dc-id="root"><button data-dc-id="save">Save</button><img src="a.png" alt="preview"></main>`,
      "<script>",
      "// fetch('https://example.com'); localStorage.getItem('k');",
      "/* XMLHttpRequest(); sessionStorage.setItem('a', 'b'); */",
      "const note = 'plain state in memory';",
      "</script>",
      "</body>",
      "</html>",
    ].join("\n");

    expect(checkPages([{ file: "index.html", html, reflow: true }])).toEqual([]);
    expect(htmlUsesCssVariable(html, "--brand")).toBe(true);
    expect(htmlUsesCssVariable("<html><style>/* color: var(--ghost); */</style></html>", "--ghost")).toBe(false);
  });

  it("reports real violations with accurate rule IDs and line numbers", () => {
    const html = [
      "<!doctype html>",
      "<html>",
      "<head>",
      `<link rel="stylesheet" href="https://cdn.example.com/a.css">`,
      "<style>",
      ".a { background: url(https://cdn.example.com/bg.png); transition: all .2s; font-size: 10px; outline: none; }",
      "</style>",
      "</head>",
      "<body>",
      `<img src="local.png">`,
      `<button></button>`,
      `<script>fetch("/api"); localStorage.getItem("k");</script>`,
      "</body>",
      "</html>",
    ].join("\n");

    const findings = checkPages([{ file: "page.html", html, reflow: true }]);
    const rules = new Set(findings.map((f) => f.rule));
    expect(rules).toEqual(
      new Set([
        "network-resource",
        "network-css",
        "network-fetch",
        "web-storage",
        "unlabeled-control",
        "image-alt",
        "missing-dc-id",
        "missing-control-dc-id",
        "transition-all",
        "reduced-motion",
        "outline-none",
        "tiny-text",
        "viewport-meta",
        "phone-layout",
      ]),
    );
    expect(findings.find((f) => f.rule === "network-resource")?.line).toBe(4);
    expect(findings.find((f) => f.rule === "network-css")?.line).toBe(6);
    expect(findings.find((f) => f.rule === "image-alt")?.line).toBe(10);
    expect(findings.find((f) => f.rule === "network-fetch")?.line).toBe(12);
    const unlabeled = findings.find((f) => f.rule === "unlabeled-control");
    expect(unlabeled?.level).toBe("error");
    expect(unlabeled?.category).toBe("a11y");
  });

  it("enforces unlabeled-control on <button> and [role='button'] while accepting all valid accessible name sources", () => {
    const html = [
      "<!doctype html>",
      "<html><head>",
      `<meta name="viewport" content="width=device-width, initial-scale=1">`,
      "<style>@media (max-width: 820px) { body { padding: 8px; } }</style>",
      "</head><body>",
      `<main data-dc-id="root">`,
      `  <button data-dc-id="bad-1"></button>`,
      `  <button data-dc-id="bad-2" aria-label="   "><svg><path d="M0 0 L8 8"/></svg></button>`,
      `  <div role="button" data-dc-id="bad-3"><img src="icon.png" alt=""></div>`,
      `  <button data-dc-id="ok-text">Save</button>`,
      `  <button data-dc-id="ok-aria" aria-label="Close"><svg><path d="M0 0 L8 8"/></svg></button>`,
      `  <button data-dc-id="ok-title" title="Refresh"><svg><path d="M0 0 L8 8"/></svg></button>`,
      `  <button data-dc-id="ok-labelledby" aria-labelledby="lbl-1"></button><span id="lbl-1">Run</span>`,
      `  <button data-dc-id="ok-img"><img src="icon.png" alt="Download"></button>`,
      `  <div role="button" data-dc-id="ok-svg-title"><svg><title>Replay</title><path d="M0 0 L8 8"/></svg></div>`,
      `</main>`,
      "</body></html>",
    ].join("\n");

    const findings = checkPages([{ file: "controls.html", html, reflow: true }]);
    const unlabeled = findings.filter((f) => f.rule === "unlabeled-control");
    expect(unlabeled).toHaveLength(3);
    expect(unlabeled.every((f) => f.level === "error" && f.category === "a11y" && Boolean(f.hint))).toBe(true);
  });

  it("reproduces Red Box 1 (duplicate-page-shell) on diagram/spec without false positives on UI shells or #anchors", () => {
    const redBox1Html = [
      "<!doctype html>",
      "<html><head>",
      `<meta name="viewport" content="width=device-width, initial-scale=1">`,
      "<style>@media (max-width: 820px) { body { padding: 8px; } }</style>",
      "</head><body>",
      `<div class="page-wrap">`,
      `  <header class="topbar" data-dc-id="topbar">`,
      `    <nav class="tabs">`,
      `      <a href="01-overview.html">01 Overview</a>`,
      `      <a href="02-arch.html">02 Arch</a>`,
      `      <a href="03-flow.html">03 Flow</a>`,
      `      <a href="04-er.html">04 ER</a>`,
      `      <a data-dc-link="api-spec">05 API</a>`,
      `      <a href="06-verify.html">06 Verify</a>`,
      `    </nav>`,
      `    <button data-dc-id="replay-btn">重播动效</button>`,
      `    <button data-dc-id="theme-btn">切换主题</button>`,
      `  </header>`,
      `  <main data-dc-id="content"><h1>Spec Body</h1></main>`,
      `</div>`,
      "</body></html>",
    ].join("\n");

    // Multi-page spec: embedded 6-tab bar -> error; replay + theme buttons -> warn.
    const multiSpecFindings = checkPages(
      [{ file: "01-overview.html", html: redBox1Html, reflow: true }],
      { archetype: "spec", artboardCount: 6, artboardTargets: ["01-overview.html", "02-arch.html", "03-flow.html"] },
    );
    const shellMulti = multiSpecFindings.filter((f) => f.rule === "duplicate-page-shell");
    expect(shellMulti).toHaveLength(3);
    expect(shellMulti.filter((f) => f.level === "error" && f.category === "html")).toHaveLength(1);
    expect(shellMulti.filter((f) => f.level === "warn" && f.category === "html")).toHaveLength(2);

    // Single-page diagram: embedded tab bar downgrades to warn.
    const singleDiagFindings = checkPages(
      [{ file: "01-overview.html", html: redBox1Html, reflow: true }],
      { archetype: "diagram", artboardCount: 1 },
    );
    const shellSingle = singleDiagFindings.filter((f) => f.rule === "duplicate-page-shell");
    expect(shellSingle).toHaveLength(3);
    expect(shellSingle.every((f) => f.level === "warn")).toBe(true);

    // Zero false positives on UI prototype with real topbar, tabs, theme & replay buttons.
    const uiFindings = checkPages(
      [{ file: "01-overview.html", html: redBox1Html, reflow: true }],
      { archetype: "ui", artboardCount: 6 },
    );
    expect(uiFindings.some((f) => f.rule === "duplicate-page-shell")).toBe(false);

    // Zero false positives on spec artboard using in-page #anchor TOC links & domain header actions.
    const cleanSpecHtml = [
      "<!doctype html>",
      "<html><head>",
      `<meta name="viewport" content="width=device-width, initial-scale=1">`,
      "<style>@media (max-width: 820px) { body { padding: 8px; } }</style>",
      "</head><body>",
      `<header data-dc-id="hdr">`,
      `  <nav><a href="#s1">Overview</a><a href="#s2">Entities</a><a href="#s3">Endpoints</a><a href="#s4">Errors</a></nav>`,
      `  <button data-dc-id="copy-ddl">复制 DDL</button>`,
      `</header>`,
      `<main data-dc-id="main"><h1>API Spec</h1></main>`,
      "</body></html>",
    ].join("\n");
    expect(checkPages([{ file: "spec.html", html: cleanSpecHtml, reflow: true }], { archetype: "spec", artboardCount: 4 })).toEqual([]);
  });

  it("supports categories and artboardFile filtering in checkPages", () => {
    const pageA = [
      "<!doctype html><html><head>",
      `<meta name="viewport" content="width=device-width, initial-scale=1">`,
      "<style>@media (max-width: 820px) { body { padding: 8px; } } .x { font-size: 9px; }</style>",
      "</head><body>",
      `<main data-dc-id="a"><button data-dc-id="b"></button><svg width="600" height="300"><text x="10" y="20" font-size="14">NoVB</text></svg></main>`,
      "</body></html>",
    ].join("\n");
    const pageB = [
      "<!doctype html><html><head>",
      `<meta name="viewport" content="width=device-width, initial-scale=1">`,
      "<style>@media (max-width: 820px) { body { padding: 8px; } }</style>",
      "</head><body>",
      `<main data-dc-id="b"><img src="x.png"></main>`,
      "</body></html>",
    ].join("\n");

    const svgOnly = checkPages(
      [{ file: "a.html", html: pageA, reflow: true }, { file: "b.html", html: pageB, reflow: true }],
      { archetype: "diagram", categories: ["svg"] },
    );
    expect(svgOnly.map((f) => f.rule)).toEqual(["svg-missing-viewbox"]);

    const a11yOnB = checkPages(
      [{ file: "a.html", html: pageA, reflow: true }, { file: "b.html", html: pageB, reflow: true }],
      { archetype: "diagram", categories: ["a11y"], artboardFile: "b.html" },
    );
    expect(a11yOnB.map((f) => `${f.file}:${f.rule}`)).toEqual(["b.html:image-alt"]);
  });

  it("enforces APCA/WCAG/OKLCH contrast, zoom-disabled, non-semantic click, Tailwind arbitrary, and UI-only hardcoded color", () => {
    const cleanUiHtml = [
      "<!doctype html>",
      "<html><head>",
      `<meta name="viewport" content="width=device-width, initial-scale=1">`,
      "<style>",
      "@media (max-width: 820px) { .card { padding: var(--space-4); } }",
      ".card { background-color: var(--color-bg-surface); color: var(--color-text-primary); border-color: var(--color-border-subtle); }",
      ".cta { background-color: var(--color-accent-primary); color: var(--color-text-on-accent); }",
      "</style></head><body>",
      `<main data-dc-id="root"><div class="card"><button data-dc-id="go" class="cta p-[var(--space-3)]">Go</button></div></main>`,
      "</body></html>",
    ].join("\n");

    for (const theme of ["minimal-tool", "tactile-playful", "obsidian-dark", "editorial-paper", "glass-ios", "high-contrast-pro"] as const) {
      expect(
        checkPages(
          [
            { file: "index.html", html: cleanUiHtml, reflow: true },
            { file: "tokens.css", css: UI_TOKEN_PRESET_CSS[theme] },
          ],
          { archetype: "ui" },
        ),
      ).toEqual([]);
    }

    const badTokensCss = `:root {
      --color-bg-canvas: #ffffff;
      --color-bg-surface: #ffffff;
      --color-text-primary: #cccccc;
      --color-border-strong: #e5e7eb;
    }`;
    const badUiHtml = [
      "<!doctype html>",
      "<html><head>",
      `<meta name="viewport" content="width=device-width, user-scalable=no">`,
      "<style>",
      "@media (max-width: 820px) { .box { padding: 8px; } }",
      ".box { color: #dddddd; background-color: #ffffff; }",
      "</style></head><body>",
      `<main data-dc-id="root"><div class="p-[13px]" onclick="go()">click</div></main>`,
      "</body></html>",
    ].join("\n");

    const uiFindings = checkPages(
      [
        { file: "index.html", html: badUiHtml, reflow: true },
        { file: "tokens.css", css: badTokensCss },
      ],
      { archetype: "ui" },
    );
    const uiRules = new Set(uiFindings.map((f) => f.rule));
    expect(uiRules.has("zoom-disabled")).toBe(true);
    expect(uiRules.has("non-semantic-click")).toBe(true);
    expect(uiRules.has("tailwind-arbitrary")).toBe(true);
    expect(uiRules.has("token-contrast")).toBe(true);
    expect(uiRules.has("surface-separation")).toBe(true);
    expect(uiRules.has("hardcoded-color")).toBe(true);

    // Diagram archetype must NOT emit hardcoded-color warnings for SVG/illustration palettes.
    const diagramFindings = checkPages([{ file: "arch.html", html: badUiHtml, reflow: true }], { archetype: "diagram" });
    expect(diagramFindings.some((f) => f.rule === "hardcoded-color")).toBe(false);
  });

  it("flags direct window/globalThis.__dcState overwrite as dc-state-overwrite error while allowing .set(), .patch(), comparisons, and comments", () => {
    const badHtml = [
      "<!doctype html>",
      "<html><head>",
      `<meta name="viewport" content="width=device-width, initial-scale=1">`,
      "<style>@media (max-width: 820px) { body { padding: 8px; } }</style>",
      "</head><body>",
      `<main data-dc-id="root">`,
      `  <button data-dc-id="reset" onclick="window.__dcState = {}">Reset</button>`,
      "</main>",
      "<script>",
      "window.__dcState = { tab: 'home' };",
      "globalThis.__dcState = Object.assign({}, { tab: 'next' });",
      "</script>",
      "</body></html>",
    ].join("\n");

    const badFindings = checkPages([{ file: "bad-state.html", html: badHtml, reflow: true }]);
    const stateFindings = badFindings.filter((f) => f.rule === "dc-state-overwrite");
    expect(stateFindings).toHaveLength(3);
    expect(stateFindings.every((f) => f.level === "error" && f.category === "html" && Boolean(f.hint))).toBe(true);
    expect(stateFindings.map((f) => f.line).sort((a, b) => a - b)).toEqual([7, 10, 11]);

    const cleanHtml = [
      "<!doctype html>",
      "<html><head>",
      `<meta name="viewport" content="width=device-width, initial-scale=1">`,
      "<style>@media (max-width: 820px) { body { padding: 8px; } }</style>",
      "</head><body>",
      `<main data-dc-id="root">`,
      `  <button data-dc-id="set-btn" onclick="window.__dcState.set('tab', 'detail')">Detail</button>`,
      `  <button data-dc-id="patch-btn" onclick="globalThis.__dcState.patch({ tab: 'list', filter: 'open' })">List</button>`,
      `  <button data-dc-id="info-btn" onclick="console.info('Avoid window.__dcState = {}')">Info</button>`,
      "</main>",
      "<script>",
      "// window.__dcState = { ignored: true };",
      "/* globalThis.__dcState = { alsoIgnored: true }; */",
      `const docDouble = "Never overwrite window.__dcState = {} directly";`,
      `const docSingle = 'Avoid globalThis.__dcState = {}';`,
      "const docTemplate = `Rule: window.__dcState = { forbidden: true }`;",
      "if (window.__dcState == null || globalThis.__dcState === undefined) { /* guard */ }",
      "window.__dcState.set('tab', 'home');",
      "window.__dcState.patch({ tab: 'home', step: 2 });",
      "globalThis.__dcState.set('ready', true);",
      "</script>",
      "</body></html>",
    ].join("\n");

    expect(checkPages([{ file: "clean-state.html", html: cleanHtml, reflow: true }])).toEqual([]);
  });
});

describe("cross-platform image compression (sharp)", () => {
  let root = "";
  afterEach(async () => {
    if (root) await rm(root, { recursive: true, force: true });
    root = "";
  });

  it("compresses oversized PNG screenshots in memory to WebP <= 2048px and <= 500 KB with no temp files", async () => {
    root = await mkdtemp(path.join(tmpdir(), "pn-compress-"));
    const input = path.join(root, "shot.png");
    const output = path.join(root, "out", "ref.webp");
    const png = await sharp({
      create: { width: 2400, height: 1200, channels: 4, background: { r: 34, g: 120, b: 210, alpha: 1 } },
    }).png().toBuffer();
    await writeFile(input, png);

    const compressed = await compressToWebp(input, output);
    expect(compressed.file).toBe(output);
    expect(compressed.width).toBe(2048);
    expect(compressed.height).toBe(1024);
    expect(compressed.bytes).toBeLessThanOrEqual(MAX_REFERENCE_BYTES);
    expect(compressed.quality).toBe(82);

    const outBytes = await readFile(output);
    expect(dimensionsFromBytes(outBytes)).toEqual({ width: 2048, height: 1024 });
    expect(await readdir(path.dirname(output))).toEqual(["ref.webp"]);
  });

  it("loads sharp from pluginDirs when evaluated inside a Paseo-style bundle whose host require lacks sharp", async () => {
    root = await mkdtemp(path.join(tmpdir(), "pn-compress-eval-"));
    const repoRoot = path.resolve(__dirname, "..");
    const input = path.join(root, "shot.png");
    const output = path.join(root, "out", "ref.webp");
    const png = await sharp({
      create: { width: 640, height: 360, channels: 4, background: { r: 16, g: 185, b: 129, alpha: 1 } },
    }).png().toBuffer();
    await writeFile(input, png);

    const built = await build({
      absWorkingDir: repoRoot,
      entryPoints: ["server/canvas/compress.ts"],
      bundle: true,
      format: "cjs",
      platform: "node",
      target: "node20",
      write: false,
      logLevel: "silent",
    });
    const hostRequire = createRequire(__filename);
    const simulatedHostRequire = (specifier: string) => {
      if (isBuiltin(specifier)) return hostRequire(specifier);
      const err = new Error(`Cannot find module '${specifier}'`) as NodeJS.ErrnoException;
      err.code = "MODULE_NOT_FOUND";
      throw err;
    };
    const factory = new Function("require", `const module = { exports: {} }; const exports = module.exports;\n${built.outputFiles[0]!.text}\nreturn module.exports;`);
    const bundled = factory(simulatedHostRequire) as {
      compressToWebp: typeof compressToWebp;
    };

    const previousCwd = process.cwd();
    try {
      // Simulate daemon/plugin process launched outside the plugin directory: first call without pluginDirs fails,
      // and must NOT cache the failure so passing pluginDirs immediately succeeds.
      process.chdir(root);
      await expect(bundled.compressToWebp(input, output)).rejects.toThrow(/Failed to load sharp/);

      const compressed = await bundled.compressToWebp(input, output, { pluginDirs: [repoRoot] });
      expect(compressed.width).toBe(640);
      expect(compressed.height).toBe(360);
      expect(compressed.bytes).toBeGreaterThan(0);
      expect(dimensionsFromBytes(await readFile(output))).toEqual({ width: 640, height: 360 });
    } finally {
      process.chdir(previousCwd);
    }
  });

  it("resolvePluginDirs finds both the default plugin id and custom-id installs via paseo-plugin.json", async () => {
    root = await mkdtemp(path.join(tmpdir(), "pn-plugin-dirs-"));
    const repoRoot = path.resolve(__dirname, "..");
    const unrelatedDir = path.join(root, "other-plugin");
    await mkdir(unrelatedDir, { recursive: true });
    await writeFile(path.join(unrelatedDir, "paseo-plugin.json"), JSON.stringify({ id: "other-plugin" }), "utf8");

    const byDefault = await resolvePluginDirs({
      config: { get: async () => ({ config: { plugins: { "paseo-project-notes": { path: repoRoot } } } }) },
    });
    expect(byDefault).toEqual([repoRoot]);

    const byAlias = await resolvePluginDirs({
      config: {
        get: async () => ({
          config: {
            plugins: {
              "other-plugin": { path: unrelatedDir },
              "my-notes-alias": { path: repoRoot },
            },
          },
        }),
      },
    });
    expect(byAlias).toEqual([repoRoot]);

    const onError = await resolvePluginDirs({
      config: { get: async () => { throw new Error("offline"); } },
    });
    expect(onError).toEqual([]);
  });
});
