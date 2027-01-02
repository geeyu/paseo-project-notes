import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import * as paseoPlugin from "@getpaseo/plugin";
import * as reactQuery from "@tanstack/react-query";
import * as react from "react";
import * as reactJsxRuntime from "react/jsx-runtime";
import { create } from "react-test-renderer";
import * as ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import * as zod from "zod";
// @ts-expect-error - plain ESM build script, no type declarations.
import { CANVAS_DYNAMIC_LOCALE_PREFIXES, CANVAS_SHARED_CONSUMERS, HOST_EXTERNALS, PN_CANVAS_SHARED_MANIFEST, PN_CORE_MANIFEST, SERVER_ONLY_LOCALE_NAMESPACES, buildIframeRuntimeManifest, collectCanvasLocaleUsage, collectChunkLocaleUsage, createPnCoreExternalPlugin, pruneCanvasLocaleCatalogForChunk, pruneLocaleCatalogForChunk, renderChunk, root } from "../scripts/build-client-chunks.mjs";
import { BOOT_RESOURCES } from "../client/boot-translations";
import { followFullText, FULL_RESOURCES } from "../client/full-translations";
import canvasEn from "../client/canvas/locales/en.json";
import canvasZh from "../client/canvas/locales/zh-CN.json";
import { bindTranslator, clearTranslatorLayers, createTranslator, followText, lookup, mergeCatalogs, readyText, refreshText, registerTranslatorLayer, t as sharedI18nT, translator as sharedI18nTranslator, type Catalog, type TextSource } from "../shared/i18n";
import { PREVIEW_SOURCE } from "../client/canvas/generated/preview-source";
import { RUNTIME_SOURCE } from "../client/canvas/generated/runtime-source";
import { buildPreviewSrcdoc, previewHtml } from "../client/canvas/preview";
import { buildSrcdoc } from "../client/canvas/runtime";
import { disposeCanvasChunkCache } from "../client/canvas/load-canvas-chunk";
import { disposeDesktopModesChunkCache } from "../client/canvas/load-desktop-modes-chunk";
import {
  disposeIframeRuntimeCache,
  ensureIframeRuntime,
  getCachedIframeRuntime,
  getIframeRuntimeError,
  IFRAME_RUNTIME_RETRY_DELAYS_MS,
  retryIframeRuntime,
  useIframeRuntime,
} from "../client/canvas/runtime-loader";
import { disposeRuntimeSlots, getRuntimeSlots, peekRuntimeSlots } from "../client/runtime-slots";
import { createWorkbenchStore } from "../client/workbench-state";
import { BOARD_TOOLS_CHUNK } from "../shared/generated/board-tools-chunk-manifest";
import { CANVAS_CHUNK } from "../shared/generated/canvas-chunk-manifest";
import { CANVAS_SHARED_CHUNK } from "../shared/generated/canvas-shared-chunk-manifest";
import { COCKPIT_CHUNK } from "../shared/generated/cockpit-chunk-manifest";
import { DESIGN_DESKTOP_CHUNK } from "../shared/generated/design-desktop-chunk-manifest";
import { DESIGN_DESKTOP_MODES_CHUNK } from "../shared/generated/design-desktop-modes-chunk-manifest";
import { DESIGN_MOBILE_CHUNK } from "../shared/generated/design-mobile-chunk-manifest";
import { DIALOGS_CHUNK } from "../shared/generated/dialogs-chunk-manifest";
import { ENTITY_GRAPH_CHUNK } from "../shared/generated/entity-graph-chunk-manifest";
import { GALLERY_CHUNK } from "../shared/generated/gallery-chunk-manifest";
import { IFRAME_DESKTOP_CHUNK } from "../shared/generated/iframe-desktop-chunk-manifest";
import { IFRAME_PREVIEW_CHUNK } from "../shared/generated/iframe-preview-chunk-manifest";
import { PROMPT_CHUNK } from "../shared/generated/prompt-chunk-manifest";
import { QUICK_CHUNK } from "../shared/generated/quick-chunk-manifest";
import { SPACES_CHUNK } from "../shared/generated/spaces-chunk-manifest";
import { UI_CHUNK } from "../shared/generated/ui-chunk-manifest";
import { getClientChunk } from "../shared/ui-chunk";
import { CLIENT_CHUNK_REPLY_BYTES, createClientChunkHandler, splitReply } from "../server/client-chunks";
import { registerClientChunks } from "../server/ui-chunk";
import en from "../shared/locales/en.json";
import zh from "../shared/locales/zh-CN.json";
import kitEn from "../shared/locales/kit/en.json";
import kitZh from "../shared/locales/kit/zh-CN.json";

/**
 * The host serves `server/generated/*-chunk.txt` and caches it by the manifest hash, so a committed product that no
 * longer matches its source would ship stale UI. Re-bundling here fails the suite until `npm run build:client` runs.
 */
const manifests: Record<string, { name: string; hash: string; api: number; bytes: number; parts?: number }> = {
  ui: UI_CHUNK,
  gallery: GALLERY_CHUNK,
  spaces: SPACES_CHUNK,
  "board-tools": BOARD_TOOLS_CHUNK,
  "entity-graph": ENTITY_GRAPH_CHUNK,
  cockpit: COCKPIT_CHUNK,
  dialogs: DIALOGS_CHUNK,
  "canvas-shared": CANVAS_SHARED_CHUNK,
  "design-desktop": DESIGN_DESKTOP_CHUNK,
  "design-desktop-modes": DESIGN_DESKTOP_MODES_CHUNK,
  "design-mobile": DESIGN_MOBILE_CHUNK,
  prompt: PROMPT_CHUNK,
  quick: QUICK_CHUNK,
  canvas: CANVAS_CHUNK,
  "iframe-desktop": IFRAME_DESKTOP_CHUNK,
  "iframe-preview": IFRAME_PREVIEW_CHUNK,
};
const iframeRuntimeChunks = [
  { name: "iframe-desktop", entry: "client/canvas/iframe-runtime/desktop.ts", exportName: "RUNTIME_SOURCE", committed: RUNTIME_SOURCE, manifest: IFRAME_DESKTOP_CHUNK },
  { name: "iframe-preview", entry: "client/canvas/iframe-runtime/mobile.ts", exportName: "PREVIEW_SOURCE", committed: PREVIEW_SOURCE, manifest: IFRAME_PREVIEW_CHUNK },
] as const;
/** Per-chunk byte budgets enforcing v0.25 Pillar A hard gates (ui <= 280 KB, design-desktop <= 280 KB, design-mobile <= 240 KB). */
const CHUNK_BYTE_BUDGETS: Record<string, number> = {
  ui: 280_000,
  gallery: 135_000,
  spaces: 60_000,
  "board-tools": 115_000,
  "entity-graph": 120_000,
  cockpit: 110_000,
  dialogs: 300_000,
  "canvas-shared": 175_000,
  "design-desktop": 280_000,
  "design-desktop-modes": 115_000,
  "design-mobile": 240_000,
  canvas: 120_000,
  prompt: 85_000,
  quick: 10_000,
  "iframe-desktop": 55_000,
  "iframe-preview": 50_000,
};

const chunks: { name: string; entry: string; manifest: string; api: number }[] = JSON.parse(await readFile(join(root, "client-chunks.json"), "utf8"));

function hasAsyncKeyword(source: string): boolean {
  const sf = ts.createSourceFile("chunk.js", source, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
  let found = false;
  const visit = (node: ts.Node) => {
    if (found) return;
    if (node.kind === ts.SyntaxKind.AsyncKeyword) {
      found = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

async function bundleInputs(entry: string, chunkName?: string): Promise<string[]> {
  const plugins = entry === "index.client.tsx" || entry.startsWith("shared/")
    ? []
    : [
        createPnCoreExternalPlugin(root, PN_CORE_MANIFEST),
        ...(chunkName && (CANVAS_SHARED_CONSUMERS as Set<string>).has(chunkName)
          ? [createPnCoreExternalPlugin(root, PN_CANVAS_SHARED_MANIFEST)]
          : []),
      ];
  const result = await build({
    absWorkingDir: root,
    entryPoints: [entry],
    bundle: true,
    write: false,
    format: "cjs",
    platform: "neutral",
    mainFields: ["module", "main"],
    target: ["es2020"],
    supported: { "async-await": false },
    jsx: "automatic",
    charset: "utf8",
    external: HOST_EXTERNALS,
    plugins,
    metafile: true,
    logLevel: "silent",
  });
  return Object.keys(result.metafile.inputs);
}

const VIRTUAL_MODULE_FALLBACK = new Proxy(
  {
    __esModule: true,
    t: (k: string) => k,
    addDefaults: () => undefined,
    followText: () => () => undefined,
    bindTranslator: () => undefined,
    registerTranslatorLayer: () => () => undefined,
    clearTranslatorLayers: () => undefined,
    setTextSource: () => undefined,
    currentLanguage: () => "zh-CN",
    onTextChange: () => () => undefined,
    createTranslator: () => ({ language: "zh-CN", hash: "stub", t: (k: string) => k, has: () => true }),
    createSdkTranslator: () => ({ language: "zh-CN", hash: "stub", t: (k: string) => k, has: () => true }),
    currentTextSource: () => ({ ready: () => Promise.resolve(), translator: () => ({ language: "zh-CN", hash: "stub", t: (k: string) => k }), subscribe: () => () => undefined }),
    getRuntimeSlots: () => ({ sharedModules: new Map(), desktopModesChunkSlot: { loaded: null, pending: null, textHash: null, generation: 0 }, canvasChunkSlot: { loaded: null, pending: null, textHash: null, generation: 0 } }),
    peekRuntimeSlots: () => null,
    registerRuntimeCleanup: () => () => undefined,
    runRuntimeCleanups: () => undefined,
    KEY_SCOPE_PRIORITY: { BASE: 0, PANEL: 10, DRAWER: 20, MODAL: 30, PRESENT: 40, POPOVER: 50, CONFIRM: 60 },
    Z_INDEX: { STICKY: 10, DRAWER: 40, MODAL: 50, PRESENT: 60, POPOVER: 65, CONFIRM: 70, TOAST: 80 },
    radius: { xs: 4, sm: 6, md: 8, lg: 12, xl: 16, full: 999 },
    space: { xxs: 2, xs: 4, sm: 8, md: 12, lg: 16, xl: 20, xxl: 28 },
    fontSize: { meta: 11, small: 13, body: 14, heading: 16, title: 18 },
    iconSize: { xs: 12, sm: 14, md: 16, lg: 18 },
    control: { sm: 28, md: 34, lg: 40, compactSm: 32, compactMd: 38, compactLg: 44 },
    hairline: 1,
    NO_WRAP_LABEL: {},
    WEB_SCROLL_Y: {},
    canvasTouch: { through: {}, ignore: {} },
    defaultShareHostConfig: { mode: "lan" },
    isWeb: () => true,
    isIos: () => false,
    hasWebDocument: () => false,
    hasWebWindow: () => false,
  } as Record<string, unknown>,
  {
    get(target, prop) {
      if (typeof prop === "symbol") return undefined;
      if (prop in target) return target[prop];
      return () => undefined;
    },
  },
);

const REAL_SHARED_VIRTUAL_MODULES: Record<string, Record<string, unknown>> = {};
for (const manifest of [PN_CORE_MANIFEST, PN_CANVAS_SHARED_MANIFEST] as Array<Record<string, string>>) {
  for (const [virtualId, relPath] of Object.entries(manifest)) {
    if (!relPath.startsWith("shared/")) continue;
    const imported = (await import(/* @vite-ignore */ `../${relPath}`)) as Record<string, unknown>;
    REAL_SHARED_VIRTUAL_MODULES[virtualId] = { __esModule: true, ...imported };
  }
}

function resolveVirtualModule(name: string): unknown | undefined {
  if (name in REAL_SHARED_VIRTUAL_MODULES) {
    return REAL_SHARED_VIRTUAL_MODULES[name];
  }
  if (name.startsWith("@pn/core/") && name in (PN_CORE_MANIFEST as Record<string, string>)) {
    return VIRTUAL_MODULE_FALLBACK;
  }
  if (name.startsWith("@pn/canvas-shared/") && name in (PN_CANVAS_SHARED_MANIFEST as Record<string, string>)) {
    return VIRTUAL_MODULE_FALLBACK;
  }
  return undefined;
}

describe("client chunks", () => {
  it("iframe runtimes: committed runtime-source.ts, preview-source.ts, and share-runtime-source.ts (when present) match live esbuild output", async () => {
    const runtimes: Array<{ entry: string; committed: string | undefined; name: string }> = [
      { entry: "client/canvas/iframe-runtime/desktop.ts", committed: RUNTIME_SOURCE, name: "RUNTIME_SOURCE" },
      { entry: "client/canvas/iframe-runtime/mobile.ts", committed: PREVIEW_SOURCE, name: "PREVIEW_SOURCE" },
    ];
    const shareEntry = "client/canvas/share-runtime/index.ts";
    if (existsSync(join(root, shareEntry))) {
      const shareOut = join(root, "shared", "canvas", "generated", "share-runtime-source.ts");
      expect(existsSync(shareOut), "shared/canvas/generated/share-runtime-source.ts missing; run npm run build:client").toBe(true);
      const shareMod = (await import(/* @vite-ignore */ pathToFileURL(shareOut).href)) as { SHARE_RUNTIME_SOURCE?: string };
      runtimes.push({ entry: shareEntry, committed: shareMod.SHARE_RUNTIME_SOURCE, name: "SHARE_RUNTIME_SOURCE" });
    }
    for (const rt of runtimes) {
      const result = await build({
        absWorkingDir: root,
        entryPoints: [rt.entry],
        bundle: true,
        write: false,
        format: "iife",
        platform: "browser",
        target: ["es2020"],
        minify: true,
        keepNames: false,
        logLevel: "warning",
      });
      const expected = result.outputFiles[0]!.text.trimEnd();
      expect(rt.committed, `${rt.name} drifted from ${rt.entry}; run npm run build:client`).toBe(expected);
    }

    // Raw iframe runtime RPC chunks match the compiled IIFE sources verbatim (no CJS factory wrapper) and fit in 1 part.
    for (const rt of iframeRuntimeChunks) {
      const committedChunk = await readFile(join(root, "server", "generated", `${rt.name}-chunk.txt`), "utf8");
      expect(committedChunk).toBe(rt.committed);
      expect(committedChunk).not.toContain("__PASEO_CHUNK_FACTORY__");
      expect(rt.manifest).toEqual(buildIframeRuntimeManifest({ name: rt.name, api: 1 }, rt.committed));
      expect(rt.manifest.parts).toBe(1);
    }
  });

  for (const chunk of chunks) {
    it(`${chunk.name}: committed bundle matches the source and its manifest`, async () => {
      const committed = await readFile(join(root, "server", "generated", `${chunk.name}-chunk.txt`), "utf8");
      const { code, manifest } = await renderChunk(chunk);
      expect(committed).toBe(code);
      expect(manifests[chunk.name]).toEqual(manifest);
    });

    it(`${chunk.name}: lowers async-await and binds __copyProps loop getters safely for Hermes eval`, async () => {
      const committed = await readFile(join(root, "server", "generated", `${chunk.name}-chunk.txt`), "utf8");
      expect(hasAsyncKeyword(committed)).toBe(false);
      expect(committed).not.toMatch(/for\((?:let|var) (\w+) of [^)]+\)[^;]*get:\(\)=>\w+\[\1\]/);

      // Simulate Hermes's eval loop-scoping bug where `for (let k of ...)` shares a single function-scoped binding.
      const hermesSimulated = committed.replace(/for\(let /g, "for(var ");
      const factory = (0, eval)(hermesSimulated) as (resolve: (name: string) => unknown) => { default?: () => { api: number; createSurfaces: unknown } };
      const hostModules: Record<string, unknown> = {
        "@getpaseo/plugin": paseoPlugin,
        "@getpaseo/plugin/client": {
          defineTranslations: (def: { resources: unknown }) => ({ resources: def.resources, message: () => ({}) }),
          useTranslation: () => ({ locale: "zh-CN", t: (key: string) => key }),
          useRpc: () => () => Promise.resolve(null),
          useWorkspace: () => null,
          useAgent: () => null,
          usePaseo: () => null,
          openExternalUrl: () => Promise.resolve(),
          // Placed last intentionally: an unfixed `__copyProps` loop resolves `defineTranslations` to this hook.
          useWorkspaceLayout: () => {
            throw new Error("Invalid hook call. Hooks can only be called inside of the body of a function component.");
          },
        },
        "@getpaseo/plugin/client/react-native": {},
        "@getpaseo/plugin/client/ui": {},
        "@tanstack/react-query": reactQuery,
        react,
        "react/jsx-runtime": reactJsxRuntime,
        "react-native": {
          Platform: { OS: "ios" },
          StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 0.5 },
          AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) },
          Dimensions: { get: () => ({ width: 390, height: 844 }) },
          Linking: { openURL: () => Promise.resolve() },
          Easing: { linear: (v: number) => v, quad: (v: number) => v, cubic: (v: number) => v, bezier: () => (v: number) => v, in: (fn: unknown) => fn, out: (fn: unknown) => fn, inOut: (fn: unknown) => fn },
          Animated: { Value: class { constructor(public v: number) {} }, timing: () => ({ start() {}, stop() {} }), loop: () => ({ start() {}, stop() {} }) },
          // Placed last intentionally so broken namespace getters would read this instead of AppState / Modal.
          __sentinelLastExport: () => {
            throw new Error("Hermes loop-binding regression on react-native namespace");
          },
        },
        zod,
      };
      const exported = factory(name => {
        const virtual = resolveVirtualModule(name);
        if (virtual !== undefined) return virtual;
        if (!(name in hostModules)) throw new Error(`Unexpected host module required: ${name}`);
        return hostModules[name];
      });
      const evaluated = exported.default?.();
      expect(evaluated?.api).toBe(chunk.api);
      expect(typeof evaluated?.createSurfaces).toBe("function");
    });
  }

  it("isolates design-mobile from desktop workbench / DesktopDemo / RUNTIME_SOURCE and keeps both lean under v0.25 gates", async () => {
    const mobileCode = await readFile(join(root, "server", "generated", "design-mobile-chunk.txt"), "utf8");
    const desktopCode = await readFile(join(root, "server", "generated", "design-desktop-chunk.txt"), "utf8");
    const mobileInputs = await bundleInputs("design-mobile-chunk.client.tsx", "design-mobile");
    const desktopInputs = await bundleInputs("design-desktop-chunk.client.tsx", "design-desktop");

    expect(mobileInputs).not.toContain("client/canvas/desktop-workspace.tsx");
    expect(mobileInputs).not.toContain("client/canvas/desktop-demo.tsx");
    expect(mobileInputs).not.toContain("client/canvas/desktop-present.tsx");
    expect(mobileInputs).not.toContain("client/canvas/generated/runtime-source.ts");
    expect(mobileInputs).not.toContain("client/canvas/generated/preview-source.ts");
    expect(mobileInputs).not.toContain("client/canvas/load-canvas-chunk.ts");
    expect(mobileCode).not.toContain("DesktopWorkspace");
    expect(mobileCode).not.toContain("DesktopDemo");
    expect(mobileCode).not.toContain("RUNTIME_SOURCE");
    expect(mobileCode).not.toContain(RUNTIME_SOURCE.slice(0, 120));
    const previewProbe = PREVIEW_SOURCE.slice(0, 120);
    expect(mobileCode).not.toContain(previewProbe);
    expect(mobileCode).not.toContain(JSON.stringify(previewProbe).slice(1, -1));

    expect(desktopInputs).not.toContain("client/canvas/mobile.tsx");
    expect(desktopInputs).not.toContain("client/canvas/desktop-demo.tsx");
    expect(desktopInputs).not.toContain("client/canvas/desktop-present.tsx");
    expect(desktopInputs).not.toContain("client/canvas/desktop-compare.tsx");
    expect(desktopInputs).not.toContain("client/canvas/generated/preview-source.ts");
    expect(desktopInputs).not.toContain("client/canvas/generated/runtime-source.ts");
    expect(desktopCode).not.toContain("MobileCanvasPanel");
    const desktopRuntimeProbe = RUNTIME_SOURCE.slice(0, 120);
    expect(desktopCode).not.toContain(desktopRuntimeProbe);
    expect(desktopCode).not.toContain(JSON.stringify(desktopRuntimeProbe).slice(1, -1));

    // Both design chunks stay free of `marked` and static iframe runtimes, and stay under v0.25 tight byte budgets.
    expect(mobileInputs).not.toContain("shared/canvas/markdown.ts");
    expect(mobileInputs.some(input => input.includes("node_modules/marked/"))).toBe(false);
    expect(desktopInputs).not.toContain("shared/canvas/markdown.ts");
    expect(desktopInputs.some(input => input.includes("node_modules/marked/"))).toBe(false);
    expect(DESIGN_MOBILE_CHUNK.bytes).toBeLessThanOrEqual(240_000);
    expect(DESIGN_DESKTOP_CHUNK.bytes).toBeLessThanOrEqual(280_000);
    expect(UI_CHUNK.bytes).toBeLessThanOrEqual(280_000);
    expect(DESIGN_MOBILE_CHUNK.bytes).toBeLessThan(DESIGN_DESKTOP_CHUNK.bytes + DESIGN_DESKTOP_MODES_CHUNK.bytes);
  });

  it("keeps RUNTIME_SOURCE out of the lazy canvas chunk and keeps shared/workspace-state-sub.ts canvas-free", async () => {
    const canvasCode = await readFile(join(root, "server", "generated", "canvas-chunk.txt"), "utf8");
    const canvasInputs = await bundleInputs("canvas-chunk.client.tsx");
    expect(canvasInputs).not.toContain("client/canvas/runtime.ts");
    expect(canvasInputs).not.toContain("client/canvas/generated/runtime-source.ts");
    const runtimeProbe = RUNTIME_SOURCE.slice(0, 48);
    const escapedRuntimeProbe = JSON.stringify(runtimeProbe).slice(1, -1);
    expect(canvasCode).not.toContain(runtimeProbe);
    expect(canvasCode).not.toContain(escapedRuntimeProbe);

    const subInputs = await bundleInputs("shared/workspace-state-sub.ts");
    expect(subInputs.some(input => input.startsWith("shared/canvas/"))).toBe(false);
  });

  it("enforces per-chunk byte budgets across all client and iframe runtime chunks", () => {
    for (const name of [...chunks.map(c => c.name), ...iframeRuntimeChunks.map(c => c.name)]) {
      const manifest = manifests[name]!;
      const budget = CHUNK_BYTE_BUDGETS[name];
      expect(budget, `Missing byte budget for chunk "${name}"`).toBeTypeOf("number");
      expect(
        manifest.bytes,
        `Chunk "${name}" (${manifest.bytes} bytes) exceeded budget (${budget} bytes)`,
      ).toBeLessThan(budget!);
    }
  });

  it("prunes cross-platform canvas locale keys while retaining dynamic prefixes and lazy canvas-chunk keys", async () => {
    const prunedCanvas = pruneCanvasLocaleCatalogForChunk(
      canvasEn,
      new Set(["panelTitle", "zoomIn"]),
      new Set(["change"]),
    ) as Record<string, string>;
    expect(prunedCanvas.panelTitle).toBe(canvasEn.panelTitle);
    expect(prunedCanvas.zoomIn).toBe(canvasEn.zoomIn);
    expect(prunedCanvas.changeAdded).toBe(canvasEn.changeAdded);
    for (const prefix of CANVAS_DYNAMIC_LOCALE_PREFIXES as string[]) {
      for (const [key, value] of Object.entries(canvasEn)) {
        if (key.startsWith(prefix)) expect(prunedCanvas[key]).toBe(value);
      }
    }
    expect(prunedCanvas.mobileStartReading).toBeUndefined();
    expect(prunedCanvas.desktopAllArtboards).toBeUndefined();

    const canvasSharedChunk = chunks.find(c => c.name === "canvas-shared")!;
    const desktopChunk = chunks.find(c => c.name === "design-desktop")!;
    const mobileChunk = chunks.find(c => c.name === "design-mobile")!;
    const [{ code: sharedCanvasCode }, { code: desktopCode }, { code: mobileCode }] = await Promise.all([
      renderChunk(canvasSharedChunk),
      renderChunk(desktopChunk),
      renderChunk(mobileChunk),
    ]);

    // Canvas translations live once in canvas-shared (0 duplication in design-desktop / design-mobile).
    expect(desktopCode).not.toContain(canvasEn.mobileStartReading);
    expect(desktopCode).not.toContain(canvasEn.desktopAllArtboards);
    expect(mobileCode).not.toContain(canvasEn.mobileStartReading);
    expect(mobileCode).not.toContain(canvasEn.desktopAllArtboards);
    expect(sharedCanvasCode).toContain(canvasEn.mobileStartReading);
    expect(sharedCanvasCode).toContain(canvasEn.desktopAllArtboards);
    expect(sharedCanvasCode).toContain(canvasEn.shortcutSnapNamed);
    expect(sharedCanvasCode).toContain(canvasEn.status_pending);
    expect(sharedCanvasCode).toContain(canvasEn.reportKind_review);
    expect(sharedCanvasCode).toContain(canvasEn.reportFormat_compare);
  });

  it("keeps cockpit-chunk free of ui.tsx, launch-ui.tsx, design-popover.tsx, task-create-sheet.tsx, and keeps design-canvas-view out of index.client.tsx", async () => {
    const [cockpitInputs, bootInputs] = await Promise.all([
      bundleInputs("cockpit-chunk.client.tsx"),
      bundleInputs("index.client.tsx"),
    ]);

    expect(cockpitInputs).not.toContain("client/ui.tsx");
    expect(cockpitInputs).not.toContain("client/launch-ui.tsx");
    expect(cockpitInputs).not.toContain("client/design-popover.tsx");
    expect(cockpitInputs).not.toContain("client/task-create-sheet.tsx");
    expect(cockpitInputs).not.toContain("client/editor.tsx");
    expect(cockpitInputs).not.toContain("client/design-canvas-view.tsx");

    expect(bootInputs).not.toContain("client/design-canvas-view.tsx");
  });

  it("keeps design-share-html.ts and HTML report renderers out of ui-chunk and index.client.tsx", async () => {
    const uiInputs = await bundleInputs("ui-chunk.client.tsx");
    const bootInputs = await bundleInputs("index.client.tsx");
    const uiCode = await readFile(join(root, "server", "generated", "ui-chunk.txt"), "utf8");

    expect(uiInputs).not.toContain("shared/design-share-html.ts");
    expect(uiInputs).not.toContain("shared/report.ts");
    expect(bootInputs).not.toContain("shared/design-share-html.ts");
    expect(bootInputs).not.toContain("shared/report.ts");
    expect(uiCode).not.toContain("design-share-frame/1");
    expect(uiCode).not.toContain("design-share-boot/1");
  });

  it("prunes server/CLI and cross-chunk unused translation namespaces from ui and prompt chunks", async () => {
    const prunedSample = pruneLocaleCatalogForChunk(
      en,
      new Set(["board.cancel", "composer.noteContext"]),
      new Set(["board", "composer", "cli", "spaces"]),
    ) as Record<string, Record<string, string>>;
    expect(prunedSample.cli).toEqual({});
    expect(prunedSample.spaces).toEqual({});
    expect(prunedSample.board).toEqual({ cancel: en.board.cancel });
    expect(prunedSample.composer).toEqual({ noteContext: en.composer.noteContext });
    expect(prunedSample.deferred).toEqual({});

    const uiChunk = chunks.find(c => c.name === "ui")!;
    const promptChunk = chunks.find(c => c.name === "prompt")!;
    const [{ code: uiCode }, { code: promptCode }] = await Promise.all([
      renderChunk(uiChunk),
      renderChunk(promptChunk),
    ]);

    const allEn = { ...en, ...kitEn } as Record<string, Record<string, string>>;
    for (const serverNs of SERVER_ONLY_LOCALE_NAMESPACES as Set<string>) {
      const sample = Object.values(allEn[serverNs] ?? {}).find(v => typeof v === "string" && v.length > 22);
      if (!sample) continue;
      expect(uiCode, `ui-chunk leaked server namespace ${serverNs}`).not.toContain(sample);
      expect(promptCode, `prompt-chunk leaked server namespace ${serverNs}`).not.toContain(sample);
    }

    // Prompt-only namespaces stay out of ui-chunk; UI-only namespaces stay out of prompt-chunk.
    expect(uiCode).not.toContain(kitEn.kitSend.slashBlockedNote);
    expect(uiCode).not.toContain(en.deferred.heldState);
    expect(promptCode).not.toContain(en.designGallery.searchPlaceholder);
    expect(promptCode).not.toContain(en.cockpit.needsYouTitle);
    expect(promptCode).toContain(en.composer.sendAgent);
    expect(promptCode).toContain(kitEn.kitSend.slashBlockedNote);
  });

  it("keeps compact BOOT_RESOURCES strictly synchronized with canonical en and zh-CN catalogs", () => {
    const canonical = {
      en: { ...en, ...kitEn } as Record<string, Record<string, string>>,
      "zh-CN": { ...zh, ...kitZh } as Record<string, Record<string, string>>,
    };
    for (const locale of ["en", "zh-CN"] as const) {
      const bootSections = BOOT_RESOURCES[locale] as Record<string, Record<string, string>>;
      for (const [section, entries] of Object.entries(bootSections)) {
        for (const [key, value] of Object.entries(entries)) {
          expect(value, `BOOT_RESOURCES[${locale}].${section}.${key} drifted from canonical locale`).toBe(canonical[locale][section]?.[key]);
        }
      }
    }
  });

  it("accepts and serves every configured chunk through the getClientChunk RPC schema and lazy disk server handler", async () => {
    let handler: ((input: unknown, context?: unknown) => Promise<unknown>) | undefined;
    const readCounts = new Map<string, number>();
    registerClientChunks(
      {
        handle: ((_rpc: unknown, fn: (input: unknown, context?: unknown) => Promise<unknown>) => {
          handler = fn;
        }) as never,
      },
      {
        readFileText: async filePath => {
          readCounts.set(filePath, (readCounts.get(filePath) ?? 0) + 1);
          return readFile(filePath, "utf8");
        },
      },
    );
    expect(handler).toBeTypeOf("function");
    // Registration must not read any chunk file from disk until the first RPC arrives.
    expect(readCounts.size).toBe(0);

    for (const name of [...chunks.map(c => c.name), ...iframeRuntimeChunks.map(c => c.name)]) {
      const manifest = manifests[name]!;
      const parsedInput = getClientChunk.input.parse({ name: manifest.name, hash: manifest.hash, part: 0 });
      const rawOutput = await handler!(parsedInput);
      const parsedOutput = getClientChunk.output.parse(rawOutput);
      expect(parsedOutput.name).toBe(name);
      expect(parsedOutput.hash).toBe(manifest.hash);
      expect(parsedOutput.code.length).toBeGreaterThan(0);

      // Subsequent part/repeat reads reuse in-memory slices without re-reading disk.
      const repeatOutput = getClientChunk.output.parse(await handler!(parsedInput));
      expect(repeatOutput.code).toBe(parsedOutput.code);
    }

    for (const [filePath, count] of readCounts.entries()) {
      expect(count, `chunk file ${filePath} was read more than once`).toBe(1);
    }

    // Simulated CJS cache eval: skips local anchors, skips stale hash-mismatched dir, and resolves via context.paseo.config.get().
    let fallbackHandler: ((input: unknown, context?: unknown) => Promise<unknown>) | undefined;
    const staleDir = join(root, "__stale-generated__");
    const realFile = join(root, "server", "generated", "quick-chunk.txt");
    const realCode = await readFile(realFile, "utf8");
    const fallbackReads: string[] = [];
    registerClientChunks(
      {
        handle: ((_rpc: unknown, fn: (input: unknown, context?: unknown) => Promise<unknown>) => {
          fallbackHandler = fn;
        }) as never,
      },
      {
        generatedDirs: [staleDir],
        disableLocalDefaults: true,
        readFileText: async filePath => {
          fallbackReads.push(filePath);
          if (filePath.startsWith(staleDir)) return "/* stale chunk with wrong hash */";
          if (filePath === realFile) return realCode;
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        },
      },
    );
    const quickInput = getClientChunk.input.parse({ name: QUICK_CHUNK.name, hash: QUICK_CHUNK.hash, part: 0 });
    const resolvedFromPaseo = getClientChunk.output.parse(await fallbackHandler!(quickInput, {
      paseo: {
        config: {
          get: async () => ({ config: { plugins: { "paseo-project-notes": { path: root } } } }),
        },
      },
    }));
    expect(resolvedFromPaseo.hash).toBe(QUICK_CHUNK.hash);
    expect(resolvedFromPaseo.code).toBe(realCode);
    expect(fallbackReads).toContain(realFile);

    // Wave 3 P2 #4: When `paseo.config.get()` fails or returns empty, falls back to read-only `<paseoHome>/config.json` with `~/` expansion.
    const prevHome = process.env.PASEO_HOME;
    const prevDirEnv = process.env.PASEO_PROJECT_NOTES_DIR;
    const virtualHome = join(root, "__virtual-paseo-home__");
    const virtualConfigPath = join(virtualHome, "config.json");
    const expandedDirectDir = join(homedir(), ".paseo-test-direct-plugin");
    const expandedDirectChunk = join(expandedDirectDir, "server", "generated", "quick-chunk.txt");
    const expandedAliasDir = join(homedir(), ".paseo-test-aliased-plugin");
    const expandedAliasManifest = join(expandedAliasDir, "paseo-plugin.json");
    const expandedAliasChunk = join(expandedAliasDir, "server", "generated", "quick-chunk.txt");

    try {
      process.env.PASEO_HOME = virtualHome;
      delete process.env.PASEO_PROJECT_NOTES_DIR;

      // Case A: `paseo.config.get()` rejects -> matches direct `paseo-project-notes` key with `~/` expansion.
      let directHandler: ((input: unknown, context?: unknown) => Promise<unknown>) | undefined;
      const directReads: string[] = [];
      registerClientChunks(
        {
          handle: ((_rpc: unknown, fn: (input: unknown, context?: unknown) => Promise<unknown>) => {
            directHandler = fn;
          }) as never,
        },
        {
          disableLocalDefaults: true,
          readFileText: async filePath => {
            directReads.push(filePath);
            if (filePath === virtualConfigPath) {
              return JSON.stringify({
                plugins: {
                  "paseo-project-notes": { path: "~/.paseo-test-direct-plugin" },
                },
              });
            }
            if (filePath === expandedDirectChunk) return realCode;
            throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
          },
        },
      );
      const fromDirectConfig = getClientChunk.output.parse(await directHandler!(quickInput, {
        paseo: {
          config: {
            get: async () => { throw new Error("daemon config RPC unavailable"); },
          },
        },
      }));
      expect(fromDirectConfig.hash).toBe(QUICK_CHUNK.hash);
      expect(fromDirectConfig.code).toBe(realCode);
      expect(directReads).toContain(virtualConfigPath);
      expect(directReads).toContain(expandedDirectChunk);

      // Case B: `paseo.config.get()` returns empty plugins -> matches custom alias via `paseo-plugin.json` + `~/` expansion.
      let aliasHandler: ((input: unknown, context?: unknown) => Promise<unknown>) | undefined;
      const aliasReads: string[] = [];
      registerClientChunks(
        {
          handle: ((_rpc: unknown, fn: (input: unknown, context?: unknown) => Promise<unknown>) => {
            aliasHandler = fn;
          }) as never,
        },
        {
          disableLocalDefaults: true,
          readFileText: async filePath => {
            aliasReads.push(filePath);
            if (filePath === virtualConfigPath) {
              return JSON.stringify({
                plugins: {
                  "custom-notes-alias": { path: "~/.paseo-test-aliased-plugin" },
                },
              });
            }
            if (filePath === expandedAliasManifest) {
              return JSON.stringify({ id: "paseo-project-notes" });
            }
            if (filePath === expandedAliasChunk) return realCode;
            throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
          },
        },
      );
      const fromAliasConfig = getClientChunk.output.parse(await aliasHandler!(quickInput, {
        paseo: {
          config: {
            get: async () => ({ config: { plugins: {} } }),
          },
        },
      }));
      expect(fromAliasConfig.hash).toBe(QUICK_CHUNK.hash);
      expect(fromAliasConfig.code).toBe(realCode);
      expect(aliasReads).toContain(virtualConfigPath);
      expect(aliasReads).toContain(expandedAliasManifest);
      expect(aliasReads).toContain(expandedAliasChunk);
    } finally {
      if (prevHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevHome;
      if (prevDirEnv === undefined) delete process.env.PASEO_PROJECT_NOTES_DIR;
      else process.env.PASEO_PROJECT_NOTES_DIR = prevDirEnv;
    }
  });

  it("lazily fetches, deduplicates, caches, and injects iframe runtimes while failing silently on unsupported RPCs", async () => {
    disposeIframeRuntimeCache();
    try {
      expect(getCachedIframeRuntime("desktop")).toBe("");
      expect(getCachedIframeRuntime("preview")).toBe("");

      // Failing RPC (e.g. test harnesses that do not register getClientChunk) resolves silently to "".
      const failingRpc = (async () => { throw new Error("unexpected project-notes.client-chunk.get"); }) as never;
      await expect(ensureIframeRuntime("desktop", failingRpc)).resolves.toBe("");
      expect(getCachedIframeRuntime("desktop")).toBe("");

      const loaded = await Promise.all(iframeRuntimeChunks.map(async chunk => ({
        ...manifests[chunk.name]!,
        code: await readFile(join(root, "server", "generated", `${chunk.name}-chunk.txt`), "utf8"),
      })));
      const realHandler = createClientChunkHandler(loaded);
      let rpcCalls = 0;
      const rpc = (async (_contract: unknown, input: unknown) => {
        rpcCalls += 1;
        return realHandler(getClientChunk.input.parse(input));
      }) as never;

      // Concurrent calls coalesce into 1 RPC fetch.
      const [d1, d2] = await Promise.all([
        ensureIframeRuntime("desktop", rpc),
        ensureIframeRuntime("desktop", rpc),
      ]);
      expect(d1).toBe(RUNTIME_SOURCE);
      expect(d2).toBe(RUNTIME_SOURCE);
      expect(rpcCalls).toBe(1);
      expect(buildSrcdoc("<html><head></head><body>ok</body></html>")).toContain(RUNTIME_SOURCE.slice(0, 80));

      const p1 = await ensureIframeRuntime("preview", rpc);
      expect(p1).toBe(PREVIEW_SOURCE);
      expect(rpcCalls).toBe(2);
      expect(buildPreviewSrcdoc("<html><head></head><body>ok</body></html>")).toContain(PREVIEW_SOURCE.slice(0, 80));
      expect(previewHtml("<html><head></head><body>ok</body></html>")).toContain(PREVIEW_SOURCE.slice(0, 80));
    } finally {
      disposeIframeRuntimeCache();
    }
  });

  it("invalidates stale iframe runtime hash, retries transient failures with bounded backoff, and cancels timers on unmount", async () => {
    disposeRuntimeSlots();
    const prevAct = (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    const loaded = await Promise.all(iframeRuntimeChunks.map(async chunk => ({
      ...manifests[chunk.name]!,
      code: await readFile(join(root, "server", "generated", `${chunk.name}-chunk.txt`), "utf8"),
    })));
    const realHandler = createClientChunkHandler(loaded);

    try {
      // 1. Hash drift invalidation: stale cached hash must return "" and trigger refetch.
      const desktopSlot = getRuntimeSlots().iframeRuntimeSlots.desktop;
      desktopSlot.code = "/* stale-runtime */";
      desktopSlot.hash = "stale-hash-v0";
      expect(getCachedIframeRuntime("desktop")).toBe("");

      let calls = 0;
      const validRpc = (async (_contract: unknown, input: unknown) => {
        calls += 1;
        return realHandler(getClientChunk.input.parse(input));
      }) as never;

      const fresh = await ensureIframeRuntime("desktop", validRpc);
      expect(fresh).toBe(RUNTIME_SOURCE);
      expect(calls).toBe(1);
      expect(getRuntimeSlots().iframeRuntimeSlots.desktop.hash).toBe(IFRAME_DESKTOP_CHUNK.hash);
      expect(getCachedIframeRuntime("desktop")).toBe(RUNTIME_SOURCE);

      // 2. Bounded exponential backoff retry in useIframeRuntime: transient failures recover cleanly.
      disposeRuntimeSlots();
      vi.useFakeTimers();
      let transientAttempts = 0;
      const flakyRpc = (async (_contract: unknown, input: unknown) => {
        transientAttempts += 1;
        if (transientAttempts <= 2) throw new Error(`transient-${transientAttempts}`);
        return realHandler(getClientChunk.input.parse(input));
      }) as never;

      const observed: string[] = [];
      function Probe({ rpc }: { rpc: never }) {
        const code = useIframeRuntime("desktop", rpc);
        observed.push(code);
        return null;
      }

      const renderer = await react.act(async () => create(react.createElement(Probe, { rpc: flakyRpc })));
      await react.act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(transientAttempts).toBe(1);
      expect(getIframeRuntimeError("desktop")).toContain("transient-1");
      expect(getRuntimeSlots().iframeRuntimeSlots.desktop.inflight).toBeNull();

      await react.act(async () => { await vi.advanceTimersByTimeAsync(IFRAME_RUNTIME_RETRY_DELAYS_MS[0]); });
      expect(transientAttempts).toBe(2);
      expect(getIframeRuntimeError("desktop")).toContain("transient-2");

      await react.act(async () => { await vi.advanceTimersByTimeAsync(IFRAME_RUNTIME_RETRY_DELAYS_MS[1]); });
      expect(transientAttempts).toBe(3);
      expect(getCachedIframeRuntime("desktop")).toBe(RUNTIME_SOURCE);
      expect(getIframeRuntimeError("desktop")).toBeNull();
      expect(observed[observed.length - 1]).toBe(RUNTIME_SOURCE);

      await react.act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
      expect(transientAttempts).toBe(3);
      await react.act(async () => renderer.unmount());

      // 3. Persistent failure caps at 3 retries (4 total attempts) and unmount cancels pending timer.
      disposeRuntimeSlots();
      let alwaysFailCount = 0;
      const alwaysFailRpc = (async () => {
        alwaysFailCount += 1;
        throw new Error("offline");
      }) as never;

      const cappedRenderer = await react.act(async () => create(react.createElement(Probe, { rpc: alwaysFailRpc })));
      await react.act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(alwaysFailCount).toBe(1);
      for (const delay of IFRAME_RUNTIME_RETRY_DELAYS_MS) {
        await react.act(async () => { await vi.advanceTimersByTimeAsync(delay); });
      }
      expect(alwaysFailCount).toBe(1 + IFRAME_RUNTIME_RETRY_DELAYS_MS.length);
      await react.act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
      expect(alwaysFailCount).toBe(1 + IFRAME_RUNTIME_RETRY_DELAYS_MS.length);
      await react.act(async () => cappedRenderer.unmount());

      // Unmount cancels scheduled retry timer before it fires.
      disposeRuntimeSlots();
      let unmountCount = 0;
      const unmountRpc = (async () => {
        unmountCount += 1;
        throw new Error("offline");
      }) as never;
      const unmountRenderer = await react.act(async () => create(react.createElement(Probe, { rpc: unmountRpc })));
      await react.act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(unmountCount).toBe(1);
      await react.act(async () => unmountRenderer.unmount());
      await react.act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
      expect(unmountCount).toBe(1);

      // Manual retryIframeRuntime works after failure.
      await expect(retryIframeRuntime("desktop", validRpc)).resolves.toBe(RUNTIME_SOURCE);
    } finally {
      vi.useRealTimers();
      disposeRuntimeSlots();
      if (prevAct === undefined) delete (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;
      else (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = prevAct;
    }
  });

  it("disposeRuntimeSlots clears iframeRuntimeSlots, canvasChunkSlot, and workbench unload listeners across reloads", async () => {
    disposeRuntimeSlots();
    const prevWin = (globalThis as Record<string, unknown>).window;
    const activeListeners = new Map<string, Set<(...args: unknown[]) => void>>();
    const storageMap = new Map<string, string>();
    (globalThis as Record<string, unknown>).window = {
      addEventListener(type: string, fn: (...args: unknown[]) => void) {
        let set = activeListeners.get(type);
        if (!set) {
          set = new Set();
          activeListeners.set(type, set);
        }
        set.add(fn);
      },
      removeEventListener(type: string, fn: (...args: unknown[]) => void) {
        activeListeners.get(type)?.delete(fn);
      },
      localStorage: {
        getItem: (k: string) => storageMap.get(k) ?? null,
        setItem: (k: string, v: string) => { storageMap.set(k, v); },
        removeItem: (k: string) => { storageMap.delete(k); },
      },
    };

    try {
      const loaded = await Promise.all(iframeRuntimeChunks.map(async chunk => ({
        ...manifests[chunk.name]!,
        code: await readFile(join(root, "server", "generated", `${chunk.name}-chunk.txt`), "utf8"),
      })));
      const realHandler = createClientChunkHandler(loaded);
      let rpcCalls = 0;
      const rpc = (async (_contract: unknown, input: unknown) => {
        rpcCalls += 1;
        return realHandler(getClientChunk.input.parse(input));
      }) as never;

      await ensureIframeRuntime("desktop", rpc);
      expect(rpcCalls).toBe(1);
      expect(getCachedIframeRuntime("desktop")).toBe(RUNTIME_SOURCE);

      const slots = getRuntimeSlots();
      slots.canvasChunkSlot.loaded = { mountCanvas: () => ({}) };
      slots.canvasChunkSlot.textHash = CANVAS_CHUNK.hash;

      disposeRuntimeSlots();
      expect(peekRuntimeSlots()).toBeNull();
      expect(getCachedIframeRuntime("desktop")).toBe("");
      expect(getRuntimeSlots().canvasChunkSlot.loaded).toBeNull();
      expect(getRuntimeSlots().canvasChunkSlot.pending).toBeNull();
      expect(getRuntimeSlots().canvasChunkSlot.textHash).toBeNull();

      // Chunk text cache for iframe-desktop was also evicted by disposeRuntimeSlots().
      await ensureIframeRuntime("desktop", rpc);
      expect(rpcCalls).toBe(2);

      // Workbench unload listeners attach once per lifecycle and detach cleanly on every disposeRuntimeSlots().
      disposeRuntimeSlots();
      for (let cycle = 0; cycle < 3; cycle += 1) {
        const store = createWorkbenchStore(`host-${cycle}`);
        store.patch({ view: "tree" });
        expect(activeListeners.get("pagehide")?.size ?? 0).toBe(1);
        expect(activeListeners.get("beforeunload")?.size ?? 0).toBe(1);
        disposeRuntimeSlots();
        expect(activeListeners.get("pagehide")?.size ?? 0).toBe(0);
        expect(activeListeners.get("beforeunload")?.size ?? 0).toBe(0);
      }
    } finally {
      disposeCanvasChunkCache();
      disposeRuntimeSlots();
      if (prevWin === undefined) delete (globalThis as Record<string, unknown>).window;
      else (globalThis as Record<string, unknown>).window = prevWin;
    }
  });

  it("partitions and reassembles every real UTF-8 chunk through createClientChunkHandler within reply byte budgets", async () => {
    const allNames = [...chunks.map(c => c.name), ...iframeRuntimeChunks.map(c => c.name)];
    const loaded = await Promise.all(allNames.map(async name => ({
      ...manifests[name]!,
      code: await readFile(join(root, "server", "generated", `${name}-chunk.txt`), "utf8"),
    })));
    const realHandler = createClientChunkHandler(loaded);

    for (const item of loaded) {
      const firstInput = getClientChunk.input.parse({ name: item.name, hash: item.hash, part: 0 });
      const firstOutput = getClientChunk.output.parse(realHandler(firstInput));
      expect(Buffer.byteLength(JSON.stringify(firstOutput))).toBeLessThanOrEqual(CLIENT_CHUNK_REPLY_BYTES);
      expect(item.parts).toBe(firstOutput.parts);
      const parts = [firstOutput.code];
      for (let part = 1; part < firstOutput.parts; part += 1) {
        const nextInput = getClientChunk.input.parse({ name: item.name, hash: item.hash, part });
        const nextOutput = getClientChunk.output.parse(realHandler(nextInput));
        expect(nextOutput.part).toBe(part);
        expect(nextOutput.parts).toBe(firstOutput.parts);
        expect(Buffer.byteLength(JSON.stringify(nextOutput))).toBeLessThanOrEqual(CLIENT_CHUNK_REPLY_BYTES);
        parts.push(nextOutput.code);
      }
      expect(parts.join("")).toBe(item.code);
    }

    // Explicit UTF-8 Chinese + emoji surrogate-pair boundary check for splitReply.
    const utf8Sample = "设计稿看板中文测试🎨🚀\"\\".repeat(200);
    const sliced = splitReply(utf8Sample, 128);
    expect(sliced.length).toBeGreaterThan(10);
    expect(sliced.join("")).toBe(utf8Sample);
    for (const part of sliced) {
      expect(Buffer.byteLength(JSON.stringify(part)) - 2).toBeLessThanOrEqual(128);
    }
  });

  it("hard gate 1: FULL_RESOURCES covers 100% of non-server top-level namespaces in shared/locales/{en,zh-CN}.json and kit", () => {
    const serverOnly = SERVER_ONLY_LOCALE_NAMESPACES as Set<string>;
    const expectedMainEn = Object.keys(en).filter(ns => ns !== "$meta" && !serverOnly.has(ns)).sort();
    const expectedMainZh = Object.keys(zh).filter(ns => ns !== "$meta" && !serverOnly.has(ns)).sort();
    const expectedKitEn = Object.keys(kitEn).filter(ns => ns !== "$meta" && !serverOnly.has(ns)).sort();
    const expectedKitZh = Object.keys(kitZh).filter(ns => ns !== "$meta" && !serverOnly.has(ns)).sort();
    expect(expectedMainEn).toEqual(expectedMainZh);
    expect(expectedKitEn).toEqual(expectedKitZh);

    const expectedAll = [...new Set([...expectedMainEn, ...expectedKitEn])].sort();
    const actualEn = Object.keys(FULL_RESOURCES.en).sort();
    const actualZh = Object.keys(FULL_RESOURCES["zh-CN"]).sort();
    expect(actualEn, "FULL_RESOURCES.en is missing client namespaces from shared/locales").toEqual(expectedAll);
    expect(actualZh, "FULL_RESOURCES[\"zh-CN\"] is missing client namespaces from shared/locales").toEqual(expectedAll);
    expect(actualEn).toContain("vNext");
    expect(actualZh).toContain("vNext");
  });

  it("hard gate 2: every ns.key and canvas key referenced by ui/cockpit/dialogs/prompt/design-desktop/design-mobile/quick/index.client resolves to real bundled translations (including plural variants)", async () => {
    type CapturedCatalog = { en?: Record<string, unknown>; "zh-CN"?: Record<string, unknown> };
    const evalChunkCatalogs = (code: string): CapturedCatalog[] => {
      const captured: CapturedCatalog[] = [];
      const factory = (0, eval)(code) as (resolve: (name: string) => unknown) => { default?: () => { api: number; createSurfaces: unknown } };
      const hostModules: Record<string, unknown> = {
        "@getpaseo/plugin": paseoPlugin,
        "@getpaseo/plugin/client": {
          defineTranslations: (def: { resources: CapturedCatalog }) => {
            captured.push(def.resources);
            return { resources: def.resources, message: () => ({}) };
          },
          useTranslation: () => ({ locale: "zh-CN", t: (key: string) => key }),
          useRpc: () => () => Promise.resolve(null),
          useWorkspace: () => null,
          useAgent: () => null,
          usePaseo: () => null,
          openExternalUrl: () => Promise.resolve(),
        },
        "@getpaseo/plugin/client/react-native": {},
        "@getpaseo/plugin/client/ui": {},
        "@tanstack/react-query": reactQuery,
        react,
        "react/jsx-runtime": reactJsxRuntime,
        "react-native": {
          Platform: { OS: "ios" },
          StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 0.5 },
          AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) },
          Dimensions: { get: () => ({ width: 390, height: 844 }) },
          Linking: { openURL: () => Promise.resolve() },
          Easing: { linear: (v: number) => v, quad: (v: number) => v, cubic: (v: number) => v, bezier: () => (v: number) => v, in: (fn: unknown) => fn, out: (fn: unknown) => fn, inOut: (fn: unknown) => fn },
          Animated: { Value: class { constructor(public v: number) {} }, timing: () => ({ start() {}, stop() {} }), loop: () => ({ start() {}, stop() {} }) },
        },
        zod,
      };
      factory(name => {
        const virtual = resolveVirtualModule(name);
        if (virtual !== undefined) return virtual;
        if (!(name in hostModules)) throw new Error(`Unexpected host module required: ${name}`);
        return hostModules[name];
      });
      return captured;
    };

    const canonicalEn = mergeCatalogs([en as unknown as Catalog, kitEn as unknown as Catalog]);
    const canonicalZh = mergeCatalogs([zh as unknown as Catalog, kitZh as unknown as Catalog]);
    const knownSharedSections = new Set(Object.keys(canonicalEn));
    const knownCanvasKeys = new Set(Object.keys(canvasEn));
    const serverOnly = SERVER_ONLY_LOCALE_NAMESPACES as Set<string>;
    const pluralSuffixes = ["_zero", "_one", "_two", "_few", "_many", "_other"] as const;

    const checkSharedIdWithPlurals = (
      prefix: string,
      targetEn: Catalog,
      targetZh: Catalog,
      id: string,
      missing: string[],
    ) => {
      const expectedEn = lookup(canonicalEn, id);
      const expectedZh = lookup(canonicalZh, id);
      if (expectedEn === undefined && expectedZh === undefined) return;
      if (lookup(targetEn, id) !== expectedEn) missing.push(`${prefix}:en:${id}`);
      if (lookup(targetZh, id) !== expectedZh) missing.push(`${prefix}:zh-CN:${id}`);
      const dot = id.indexOf(".");
      if (dot <= 0) return;
      const section = id.slice(0, dot);
      const key = id.slice(dot + 1);
      const canonEnSec = canonicalEn[section] as Record<string, string> | undefined;
      const targetEnSec = targetEn[section] as Record<string, string> | undefined;
      const canonZhSec = canonicalZh[section] as Record<string, string> | undefined;
      const targetZhSec = targetZh[section] as Record<string, string> | undefined;
      for (const suffix of pluralSuffixes) {
        const variantKey = `${key}${suffix}`;
        if (canonEnSec && Object.prototype.hasOwnProperty.call(canonEnSec, variantKey)) {
          if (targetEnSec?.[variantKey] !== canonEnSec[variantKey]) {
            missing.push(`${prefix}:en:${section}.${variantKey}`);
          }
        }
        if (canonZhSec && Object.prototype.hasOwnProperty.call(canonZhSec, variantKey)) {
          if (targetZhSec?.[variantKey] !== canonZhSec[variantKey]) {
            missing.push(`${prefix}:zh-CN:${section}.${variantKey}`);
          }
        }
      }
    };

    const [canvasSharedInputs, desktopInputs, desktopModesInputs, mobileInputs, canvasInputs] = await Promise.all([
      bundleInputs("canvas-shared-chunk.client.tsx", "canvas-shared"),
      bundleInputs("design-desktop-chunk.client.tsx", "design-desktop"),
      bundleInputs("design-desktop-modes-chunk.client.tsx", "design-desktop-modes"),
      bundleInputs("design-mobile-chunk.client.tsx", "design-mobile"),
      bundleInputs("canvas-chunk.client.tsx", "canvas"),
    ]);

    // 1. Verify full-locale host chunks (`ui`, `gallery`, `spaces`, `board-tools`, `cockpit`, `dialogs`, `prompt`)
    //    bundle 100% of their own referenced keys (including `_one` / `_other` plural variants) AND (for design hosts)
    //    100% of canvas-shared / design-desktop / design-desktop-modes / design-mobile / canvas shared keys.
    const hostChunkCatalogs = new Map<string, { en: Catalog; "zh-CN": Catalog }>();
    for (const chunkName of ["ui", "gallery", "spaces", "board-tools", "entity-graph", "cockpit", "dialogs", "prompt"] as const) {
      const chunk = chunks.find(c => c.name === chunkName)!;
      const [{ code }, ownInputs] = await Promise.all([renderChunk(chunk), bundleInputs(chunk.entry, chunk.name)]);
      const captured = evalChunkCatalogs(code);
      const bundled = captured.find(res => res.en && res["zh-CN"] && typeof (res.en as Record<string, unknown>).board === "object");
      expect(bundled, `${chunkName}: failed to capture bundled FULL_RESOURCES`).toBeDefined();
      const bundledEn = bundled!.en as unknown as Catalog;
      const bundledZh = bundled!["zh-CN"] as unknown as Catalog;
      hostChunkCatalogs.set(chunkName, { en: bundledEn, "zh-CN": bundledZh });

      const loadsDesign = ownInputs.includes("client/design-canvas-view.tsx");
      const effectiveInputs = loadsDesign
        ? [...new Set([...ownInputs, ...canvasSharedInputs, ...desktopInputs, ...desktopModesInputs, ...mobileInputs, ...canvasInputs])]
        : ownInputs;
      const usage = await collectChunkLocaleUsage(root, effectiveInputs, knownSharedSections) as {
        usedIds: Set<string>;
        usedSections: Set<string>;
        dynamicSections: Set<string>;
      };

      const missing: string[] = [];
      for (const id of usage.usedIds) {
        checkSharedIdWithPlurals(chunkName, bundledEn, bundledZh, id, missing);
      }
      for (const section of usage.dynamicSections) {
        if (!usage.usedSections.has(section) || serverOnly.has(section)) continue;
        const secEn = canonicalEn[section] ?? {};
        const secZh = canonicalZh[section] ?? {};
        for (const [k, val] of Object.entries(secEn)) {
          if ((bundledEn[section] as Record<string, string> | undefined)?.[k] !== val) {
            missing.push(`${chunkName}:en:${section}.${k}`);
          }
        }
        for (const [k, val] of Object.entries(secZh)) {
          if ((bundledZh[section] as Record<string, string> | undefined)?.[k] !== val) {
            missing.push(`${chunkName}:zh-CN:${section}.${k}`);
          }
        }
      }
      expect(missing, `${chunkName} is missing bundled translations`).toEqual([]);
    }

    // 2. Verify canvas-shared bundles 100% of canvas locale keys across all 5 canvas chunks (canvas-shared,
    //    design-desktop, design-desktop-modes, design-mobile, canvas), and every shared/locales key they
    //    reference is covered by every design host chunk (gallery, dialogs).
    const allCanvasInputs = [...new Set([...canvasSharedInputs, ...desktopInputs, ...desktopModesInputs, ...mobileInputs, ...canvasInputs])];
    {
      const chunk = chunks.find(c => c.name === "canvas-shared")!;
      const { code } = await renderChunk(chunk);
      const captured = evalChunkCatalogs(code);
      const bundledCanvas = captured.find(res => res.en && res["zh-CN"] && typeof (res.en as Record<string, unknown>).panelTitle === "string");
      expect(bundledCanvas, "canvas-shared: failed to capture bundled CANVAS_RESOURCES").toBeDefined();
      const canvasBundleEn = bundledCanvas!.en as Record<string, string>;
      const canvasBundleZh = bundledCanvas!["zh-CN"] as Record<string, string>;

      const canvasUsage = await collectCanvasLocaleUsage(root, allCanvasInputs, knownCanvasKeys) as { usedKeys: Set<string> };
      const missingCanvas: string[] = [];
      for (const key of canvasUsage.usedKeys) {
        if (canvasBundleEn[key] !== (canvasEn as Record<string, string>)[key]) missingCanvas.push(`canvas-shared:en:${key}`);
        if (canvasBundleZh[key] !== (canvasZh as Record<string, string>)[key]) missingCanvas.push(`canvas-shared:zh-CN:${key}`);
      }
      expect(missingCanvas, "canvas-shared is missing bundled canvas translations").toEqual([]);

      const sharedUsage = await collectChunkLocaleUsage(root, allCanvasInputs, knownSharedSections) as { usedIds: Set<string> };
      const missingInherited: string[] = [];
      for (const hostName of ["gallery", "dialogs"] as const) {
        const hostCat = hostChunkCatalogs.get(hostName)!;
        for (const id of sharedUsage.usedIds) {
          checkSharedIdWithPlurals(`${hostName}->canvas`, hostCat.en, hostCat["zh-CN"], id, missingInherited);
        }
      }
      expect(missingInherited, "Design host chunks missing shared translations required by canvas chunks").toEqual([]);
    }

    // 3. Verify `quick` chunk's referenced shared/locales keys (including `_one` plurals) are 100% covered by BOOT_RESOURCES.
    const bootEnCat = BOOT_RESOURCES.en as unknown as Catalog;
    const bootZhCat = BOOT_RESOURCES["zh-CN"] as unknown as Catalog;
    const quickInputs = await bundleInputs("quick-chunk.client.tsx");
    const quickUsage = await collectChunkLocaleUsage(root, quickInputs, knownSharedSections) as { usedIds: Set<string> };
    const missingQuick: string[] = [];
    for (const id of quickUsage.usedIds) {
      checkSharedIdWithPlurals("quick", bootEnCat, bootZhCat, id, missingQuick);
    }
    expect(missingQuick, "BOOT_RESOURCES missing translations required by quick chunk").toEqual([]);

    // 4. Verify resident entrypoint `index.client.tsx` is 100% covered by BOOT_RESOURCES (including dynamic sections and English `_one` plurals).
    const bootEntryInputs = await bundleInputs("index.client.tsx");
    const bootEntryUsage = await collectChunkLocaleUsage(root, bootEntryInputs, knownSharedSections) as {
      usedIds: Set<string>;
      usedSections: Set<string>;
      dynamicSections: Set<string>;
    };
    const missingBootEntry: string[] = [];
    for (const id of bootEntryUsage.usedIds) {
      checkSharedIdWithPlurals("index.client", bootEnCat, bootZhCat, id, missingBootEntry);
    }
    for (const section of bootEntryUsage.dynamicSections) {
      if (!bootEntryUsage.usedSections.has(section) || serverOnly.has(section)) continue;
      const secEn = canonicalEn[section] ?? {};
      const secZh = canonicalZh[section] ?? {};
      for (const [k, val] of Object.entries(secEn)) {
        if ((bootEnCat[section] as Record<string, string> | undefined)?.[k] !== val) {
          missingBootEntry.push(`index.client:en:${section}.${k}`);
        }
      }
      for (const [k, val] of Object.entries(secZh)) {
        if ((bootZhCat[section] as Record<string, string> | undefined)?.[k] !== val) {
          missingBootEntry.push(`index.client:zh-CN:${section}.${k}`);
        }
      }
    }
    expect(missingBootEntry, "BOOT_RESOURCES missing translations required by index.client.tsx").toEqual([]);
  }, 30_000);

  it("followFullText registers the passed TextSource so readyText/refreshText synchronize inside lazy chunks", async () => {
    let readyCalls = 0;
    let refreshCalls = 0;
    const source: TextSource = {
      ready: async () => { readyCalls += 1; },
      refresh: async () => { refreshCalls += 1; },
      translator: () => ({ language: "en", hash: "t", t: (id) => id }),
      subscribe: () => () => {},
    };
    const stop = followFullText(undefined, source);
    try {
      await readyText();
      await refreshText();
      expect(readyCalls).toBe(1);
      expect(refreshCalls).toBe(1);
    } finally {
      stop();
    }
  });

  it("@pn/core/i18n layers multiple chunk translators additively without clobbering or self-binding recursion", () => {
    const bootTr = createTranslator("en", [{ boot: { name: "BootName" } }]);
    const chunkATr = createTranslator("en", [{ alpha: { title: "AlphaTitle" } }]);
    const chunkBTr = createTranslator("en", [{ beta: { title: "BetaTitle" } }]);
    const symA = Symbol("chunkA");
    const symB = Symbol("chunkB");
    bindTranslator(bootTr);
    const unregA = registerTranslatorLayer(symA, chunkATr);
    const unregB = registerTranslatorLayer(symB, chunkBTr);
    try {
      expect(sharedI18nT("boot.name")).toBe("BootName");
      expect(sharedI18nT("alpha.title")).toBe("AlphaTitle");
      expect(sharedI18nT("beta.title")).toBe("BetaTitle");

      // Self-binding composite translator or same-singleton TextSource must be a safe no-op (no stack overflow).
      bindTranslator(sharedI18nTranslator());
      const stopFollow = followText({
        ready: () => Promise.resolve(),
        translator: sharedI18nTranslator,
        subscribe: () => () => {},
      });
      expect(sharedI18nT("alpha.title")).toBe("AlphaTitle");
      expect(sharedI18nT("beta.title")).toBe("BetaTitle");
      stopFollow();
    } finally {
      unregA();
      unregB();
      clearTranslatorLayers();
      disposeDesktopModesChunkCache();
    }
  });
});
