import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire, isBuiltin } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { build } from "esbuild";
import { afterEach, describe, expect, it } from "vitest";
import { exportDesign, handoffDesign, importDesign, runDesignGate } from "../shared/canvas/rpc";
import { bindTranslator } from "../shared/i18n";
import { AdminService } from "../server/admin-service";
import { hasInlinedHtmlArtifacts, htmlUsesCssVariable, isBlocksTemplateHtml } from "../server/canvas/css-var-scan";
import { registerHandlers } from "../server/canvas/handlers";
import {
  loadColdCheck,
  loadColdExport,
  resetColdLoaderCache,
  resolveColdSidecarPath,
} from "../server/cold-loader";
import { LinkStore } from "../server/links";
import { BUILTIN_CATALOGS, createI18nextTranslator } from "../server/locales";
import { BoardStore } from "../server/store";
import { TaxonomyStore } from "../server/taxonomy";

const REPO_ROOT = path.resolve(__dirname, "..");
const BIN_DIR = path.join(REPO_ROOT, "bin");

describe("server cold-loader & hot/cold split", () => {
  const temps: string[] = [];

  async function makeTemp(prefix: string): Promise<string> {
    const dir = await mkdtemp(path.join(tmpdir(), prefix));
    temps.push(dir);
    return dir;
  }

  afterEach(async () => {
    resetColdLoaderCache();
    await Promise.all(temps.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
  });

  it("loads live TypeScript source in Vitest with single-flight promise caching", async () => {
    resetColdLoaderCache();
    const [checkA, checkB] = await Promise.all([loadColdCheck(), loadColdCheck()]);
    expect(checkA).toBe(checkB);
    expect(typeof checkA.checkPages).toBe("function");
    expect(typeof checkA.summarizeFindingsByCategory).toBe("function");
    expect(typeof checkA.collectDesignCheckSources).toBe("function");
    expect(typeof checkA.missingFilesToFindings).toBe("function");
    expect(typeof checkA.runDesignQualityGate).toBe("function");
    expect(typeof checkA.computeDesignDiffForDir).toBe("function");
    expect(typeof checkA.linksOfHtml).toBe("function");

    const [exportA, exportB] = await Promise.all([loadColdExport(), loadColdExport()]);
    expect(exportA).toBe(exportB);
    expect(typeof exportA.exportDesign).toBe("function");
    expect(typeof exportA.importDesign).toBe("function");
    expect(typeof exportA.publishToHub).toBe("function");
    expect(typeof exportA.runReportExport).toBe("function");
    expect(typeof exportA.buildExport).toBe("function");
    expect(typeof exportA.publishReport).toBe("function");
    expect(typeof exportA.parseMarkdown).toBe("function");
    expect(typeof exportA.renderDesignShareHtml).toBe("function");
    expect(typeof exportA.inlineHtml).toBe("function");
    expect(typeof exportA.findByDcId).toBe("function");
    expect(typeof exportA.setInlineStyle).toBe("function");
    expect(typeof exportA.replaceText).toBe("function");
    expect(exportA.MAX_EXPORT_BYTES).toBe(20 * 1024 * 1024);
    expect(exportA.MAX_IMPORT_BYTES).toBe(50 * 1024 * 1024);

    // Verify parse5-based link extraction moved into cold-check-entry.
    const links = checkA.linksOfHtml(`
      <!doctype html><html><body>
        <!-- <a href="commented.html">ignored</a> -->
        <a href="./overview.html?tab=1#top">Overview</a>
        <a href="https://example.com">External</a>
        <a href="#section">Hash</a>
        <button data-dc-link="detail.html">Detail</button>
        <a href="overview.html">Duplicate</a>
      </body></html>
    `);
    expect(links).toEqual(["overview.html", "detail.html"]);
  });

  it("loads pre-built production ESM sidecars (bin/cold-check.mjs & bin/cold-export.mjs) via pathToFileURL and executes them in-process", async () => {
    expect(existsSync(path.join(BIN_DIR, "cold-check.mjs")), 'Run "npm run build" before testing production sidecars').toBe(true);
    expect(existsSync(path.join(BIN_DIR, "cold-export.mjs")), 'Run "npm run build" before testing production sidecars').toBe(true);

    const checkPath = await resolveColdSidecarPath("cold-check", { forceBundle: true });
    const exportPath = await resolveColdSidecarPath("cold-export", { forceBundle: true });
    expect(checkPath).toBe(path.join(BIN_DIR, "cold-check.mjs"));
    expect(exportPath).toBe(path.join(BIN_DIR, "cold-export.mjs"));

    const checkBundle = await loadColdCheck({ forceBundle: true, binDirs: [BIN_DIR] });
    const exportBundle = await loadColdExport({ forceBundle: true, binDirs: [BIN_DIR] });

    // Execute real AST checks inside bin/cold-check.mjs (parse5 + css-tree + culori + apca-w3 + svg-gate).
    const findings = checkBundle.checkPages([
      {
        file: "index.html",
        html: '<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><main data-dc-id="root"><img src="shot.png"></main></body></html>',
        reflow: false,
      },
    ]);
    expect(findings.some(f => f.rule === "image-alt")).toBe(true);
    expect(checkBundle.summarizeFindingsByCategory(findings).a11y).toBeGreaterThanOrEqual(1);
    expect(checkBundle.linksOfHtml('<a href="next.html">Next</a><div data-dc-link="./other.html">Other</div>')).toEqual([
      "next.html",
      "other.html",
    ]);

    // Execute real markdown + HTML patch + CSS inlining inside bin/cold-export.mjs (marked + parse5 + css-tree + magic-string).
    const blocks = exportBundle.parseMarkdown("# Title\n\n- Alpha\n- Beta\n");
    expect(blocks.length).toBeGreaterThanOrEqual(2);

    const tag = exportBundle.findByDcId('<div data-dc-id="hero" style="color: red">Hi</div>', "hero");
    expect(tag).toHaveLength(1);
    const styled = exportBundle.setInlineStyle('<div data-dc-id="hero" style="color: red">Hi</div>', tag[0]!, { left: "12px" });
    expect(styled).toContain("left: 12px");

    const inlineRoot = await makeTemp("pn-cold-inline-");
    await writeFile(path.join(inlineRoot, "style.css"), ".a { color: #111; }\n", "utf8");
    const inlined = await exportBundle.inlineHtml(
      '<!doctype html><html><head><link rel="stylesheet" href="style.css"></head><body></body></html>',
      path.join(inlineRoot, "index.html"),
      inlineRoot,
    );
    expect(inlined.html).toContain('data-dc-href="style.css"');
    expect(inlined.html).toContain(".a { color: #111; }");
  });

  it("discovers bin/*.mjs from PASEO_PROJECT_NOTES_DIR, PROJECT_NOTES_CLI, and paseo.config.get() and recovers after transient misses", async () => {
    const emptyHome = await makeTemp("pn-cold-empty-home-");
    const missingBin = path.join(emptyHome, "missing-bin");

    // Missing bin dir rejects cleanly and does NOT permanently poison subsequent resolution.
    await expect(
      loadColdCheck({
        forceBundle: true,
        disableLocalDefaults: true,
        binDirs: [missingBin],
        env: { PASEO_HOME: emptyHome },
      }),
    ).rejects.toThrow(/cold-check\.mjs.*not found/);

    // 1. PASEO_PROJECT_NOTES_DIR env override
    const byPluginDir = await resolveColdSidecarPath("cold-check", {
      disableLocalDefaults: true,
      env: { PASEO_HOME: emptyHome, PASEO_PROJECT_NOTES_DIR: REPO_ROOT },
    });
    expect(byPluginDir).toBe(path.join(BIN_DIR, "cold-check.mjs"));

    // 2. PROJECT_NOTES_CLI env override
    const byCliEnv = await resolveColdSidecarPath("cold-export", {
      disableLocalDefaults: true,
      env: { PASEO_HOME: emptyHome, PROJECT_NOTES_CLI: path.join(BIN_DIR, "notes.mjs") },
    });
    expect(byCliEnv).toBe(path.join(BIN_DIR, "cold-export.mjs"));

    // 3. Paseo daemon plugin config (`paseo.config.get()`)
    const byPaseoConfig = await resolveColdSidecarPath("cold-check", {
      disableLocalDefaults: true,
      env: { PASEO_HOME: emptyHome },
      paseo: {
        config: {
          get: async () => ({ config: { plugins: { "paseo-project-notes": { path: REPO_ROOT } } } }),
        },
      },
    });
    expect(byPaseoConfig).toBe(path.join(BIN_DIR, "cold-check.mjs"));

    // 4. Read-only `<PASEO_HOME>/config.json` fallback
    await writeFile(
      path.join(emptyHome, "config.json"),
      JSON.stringify({ plugins: { "paseo-project-notes": { path: REPO_ROOT } } }),
      "utf8",
    );
    const byConfigFile = await resolveColdSidecarPath("cold-export", {
      disableLocalDefaults: true,
      env: { PASEO_HOME: emptyHome },
    });
    expect(byConfigFile).toBe(path.join(BIN_DIR, "cold-export.mjs"));
  });

  it("loads bin/cold-check.mjs in-process when cold-loader.ts is bundled as CJS (Paseo daemon eval simulation)", async () => {
    const emptyHome = await makeTemp("pn-cold-cjs-eval-");
    const built = await build({
      absWorkingDir: REPO_ROOT,
      entryPoints: ["server/cold-loader.ts"],
      bundle: true,
      platform: "node",
      target: "node22",
      format: "cjs",
      external: ["@getpaseo/plugin", "@getpaseo/plugin/*", "node:*"],
      write: false,
      logLevel: "silent",
    });

    const hostRequire = createRequire(__filename);
    const simulatedRequire = (specifier: string) => {
      if (isBuiltin(specifier)) return hostRequire(specifier);
      const err = new Error(`Unexpected non-builtin require: ${specifier}`) as NodeJS.ErrnoException;
      err.code = "MODULE_NOT_FOUND";
      throw err;
    };
    const factory = new Function(
      "require",
      "__dirname",
      "__filename",
      `const module = { exports: {} }; const exports = module.exports;\n${built.outputFiles[0]!.text}\nreturn module.exports;`,
    );
    const cjsLoader = factory(
      simulatedRequire,
      emptyHome,
      path.join(emptyHome, "eval.cjs"),
    ) as {
      loadColdCheck: typeof loadColdCheck;
      loadColdExport: typeof loadColdExport;
    };

    // 1. Simulated Paseo `new Function(...)` VM eval (no dynamic import callback -> createRequire fallback)
    const mod = await cjsLoader.loadColdCheck({
      forceBundle: true,
      disableLocalDefaults: true,
      env: { PASEO_HOME: emptyHome },
      paseo: {
        config: {
          get: async () => ({ config: { plugins: { "paseo-project-notes": { path: REPO_ROOT } } } }),
        },
      },
    });
    expect(mod.linksOfHtml('<a href="page-2.html">Go</a>')).toEqual(["page-2.html"]);

    // 2. Real on-disk CJS cache file loaded via Node's `require(...)` (native `import(pathToFileURL(...).href)`)
    const cjsFile = path.join(emptyHome, "cached-cold-loader.cjs");
    await writeFile(cjsFile, built.outputFiles[0]!.text, "utf8");
    const diskCjsLoader = hostRequire(cjsFile) as {
      loadColdCheck: typeof loadColdCheck;
      loadColdExport: typeof loadColdExport;
    };
    const diskMod = await diskCjsLoader.loadColdExport({
      forceBundle: true,
      disableLocalDefaults: true,
      env: { PASEO_HOME: emptyHome, PASEO_PROJECT_NOTES_DIR: REPO_ROOT },
    });
    expect(diskMod.parseMarkdown("# Disk CJS")).toHaveLength(1);
  });

  it("executes cold design_check, static report_export, handoff, zip export/import, and quality gate end-to-end", async () => {
    const home = await makeTemp("pn-cold-e2e-");
    const env = { ...process.env, PASEO_HOME: home };
    const pluginData = path.join(home, "plugin-data", "paseo-project-notes");
    const boards = new BoardStore(path.join(pluginData, "boards"));
    const taxonomy = new TaxonomyStore(pluginData);
    const links = new LinkStore({ env });
    const admin = new AdminService({ env, boards, taxonomy, links });

    try {
      const created = await admin.createDesign({
        slug: "cold-flow",
        title: "Cold Flow Design",
        archetype: "ui",
        theme: "minimal-tool",
        bindCurrentSpace: false,
        artboards: [
          { id: "home", title: "Home", width: 1440 },
          { id: "detail", title: "Detail", width: 1440 },
        ],
      });

      const homeHtml = [
        "<!doctype html>",
        '<html lang="en"><head>',
        '<meta charset="utf-8">',
        '<meta name="viewport" content="width=device-width, initial-scale=1">',
        '<link rel="stylesheet" href="tokens.css">',
        "<style>@media (max-width: 820px) { main { padding: 12px; } }</style>",
        "</head><body>",
        '<main data-dc-id="home-root">',
        '  <a href="detail.html" data-dc-id="to-detail">Open Detail</a>',
        '  <button data-dc-id="action-btn">Continue</button>',
        "</main>",
        "</body></html>",
      ].join("\n");
      await writeFile(path.join(created.directory, "home.html"), homeHtml, "utf8");

      // 1. Cold design_check via AdminService -> loadColdCheck()
      const checkRes = await admin.checkDesign({ designId: created.designId });
      expect(checkRes.designId).toBe(created.designId);
      expect(checkRes.pages).toBe(2);
      expect(checkRes.errors).toBe(0);
      expect(checkRes.byCategory).toMatchObject({ html: 0, css: 0, color: 0, svg: 0, a11y: 0 });

      // 2. Cold static report export via loadColdExport().buildExport()
      const { buildExport } = await loadColdExport();
      const built = await buildExport(
        {
          scope: "design",
          designDir: created.directory,
          key: created.key,
          slug: created.slug,
          title: "Cold Flow Snapshot",
        },
        { root: pluginData, env },
      );
      expect(existsSync(path.join(built.dir, "index.html"))).toBe(true);
      expect(existsSync(path.join(built.dir, "player.html"))).toBe(true);
      expect(existsSync(path.join(built.dir, "snapshot.json"))).toBe(true);
      const indexHtml = await readFile(path.join(built.dir, "index.html"), "utf8");
      expect(indexHtml).toContain("Cold Flow Snapshot");

      // 3. Cold handoff, runDesignGate, exportDesign, and importDesign via split canvas handlers
      const registered = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
      const fakeServer = {
        handle: (contract: { name: string }, fn: (input: unknown, ctx: unknown) => Promise<unknown>) => {
          registered.set(contract.name, fn);
        },
      } as unknown as PluginServerContext;
      registerHandlers(fakeServer, () => Date.UTC(2026, 4, 1), { env, links });

      const wsId = `pn:key:${created.key}`;
      const handoff = (await registered.get(handoffDesign.name)!({ workspaceId: wsId, slug: created.slug }, { paseo: {} })) as {
        prompt: string;
      };
      expect(handoff.prompt).toContain("detail.html");
      expect(handoff.prompt).toContain("Cold Flow Design");

      const gate = (await registered.get(runDesignGate.name)!(
        { workspaceId: wsId, slug: created.slug, includeExternalUiGate: false, attachReport: true },
        { paseo: {} },
      )) as { passed: boolean; reportId?: string };
      expect(gate.passed).toBe(true);
      expect(gate.reportId).toBe("r-quality-gate");

      const exported = (await registered.get(exportDesign.name)!({ workspaceId: wsId, slug: created.slug }, { paseo: {} })) as {
        fileName: string;
        base64: string;
      };
      expect(exported.fileName).toBe("cold-flow.zip");
      expect(exported.base64.length).toBeGreaterThan(20);

      const imported = (await registered.get(importDesign.name)!(
        { workspaceId: "pn:key:dsn-coldimport", base64: exported.base64 },
        { paseo: {} },
      )) as { slug: string; title: string };
      expect(imported.slug).toBe("cold-flow");
      expect(imported.title).toBe("Cold Flow Design");
    } finally {
      boards.close();
    }
  });

  it("synchronizes live translator language across pre-built sidecar bundles", async () => {
    const english = createI18nextTranslator("en", BUILTIN_CATALOGS.en ?? [], { fallbackLayers: BUILTIN_CATALOGS["zh-CN"] ?? [] });
    const chinese = createI18nextTranslator("zh-CN", BUILTIN_CATALOGS["zh-CN"] ?? [], { fallbackLayers: BUILTIN_CATALOGS.en ?? [] });
    try {
      bindTranslator(english);
      const exportBundle = await loadColdExport({ forceBundle: true, binDirs: [BIN_DIR] });
      const home = await makeTemp("pn-cold-i18n-");
      const errEn = await exportBundle.stopExport("exp-missing1234", { root: home }).catch((e: Error) => e.message);
      expect(errEn).not.toMatch(/[\u4e00-\u9fff]/);

      bindTranslator(chinese);
      const errZh = await exportBundle.stopExport("exp-missing1234", { root: home }).catch((e: Error) => e.message);
      expect(errZh).toMatch(/[\u4e00-\u9fff]/);
    } finally {
      bindTranslator(chinese);
    }
  });

  it("scans CSS variables, blocks templates, and inlined artifacts accurately without parse5/css-tree", () => {
    expect(htmlUsesCssVariable('<style>.a { color: var(--brand); }</style>', "--brand")).toBe(true);
    expect(htmlUsesCssVariable('<style>.a { color: var(--brand-2); }</style>', "--brand")).toBe(false);
    expect(htmlUsesCssVariable('<style>/* color: var(--ghost); */ .a { content: "var(--ghost)"; }</style>', "--ghost")).toBe(false);
    expect(htmlUsesCssVariable('<div style="border-color: var( --accent , #000 )"></div>', "--accent")).toBe(true);
    expect(htmlUsesCssVariable('<script>const s = "<style>.a{color:var(--fake)}</style>";</script>', "--fake")).toBe(false);

    expect(isBlocksTemplateHtml('<!-- <script>bad()</script> --><html data-dc-template="blocks-v1"><body><main></main></body></html>')).toBe(true);
    expect(isBlocksTemplateHtml('<html data-dc-template="blocks-v1"><body><template><svg></svg></template></body></html>')).toBe(false);
    expect(hasInlinedHtmlArtifacts('<style data-dc-href="tokens.css"></style>')).toBe(true);
    expect(hasInlinedHtmlArtifacts('<script data-dc-src="app.js">1</script>')).toBe(true);
    expect(hasInlinedHtmlArtifacts('<script>const x = "<style data-dc-href=tokens.css>";</script>')).toBe(false);
  });
});
