import { build, transform } from "esbuild";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";

/**
 * 1. Compiles the desktop, mobile, and offline-share iframe runtimes from strict TypeScript
 *    into self-contained minified IIFE strings with zero external bundler helpers.
 * 2. Bundles the client chunks the plugin serves over RPC (`client-chunks.json`) as CJS with Paseo host modules left
 *    external and pure-JS plugin helpers (e.g. fuse.js, perfect-freehand) bundled inline.
 * 3. Prunes server/CLI-only and unreferenced translation keys per client chunk at build time so each lazy chunk
 *    ships only the locale sections and messages its own module graph uses.
 */
export const root = join(import.meta.dirname, "..");

/** Modules exposed by the Paseo client host runtime. Any other npm dependency used by a chunk is bundled inline. */
export const HOST_EXTERNALS = [
  "@getpaseo/plugin",
  "@getpaseo/plugin/*",
  "@pn/core/*",
  "@pn/canvas-shared/*",
  "@tanstack/react-query",
  "react",
  "react/*",
  "react-native",
  "zod",
];

/** Canonical virtual `@pn/core/*` module map hosted once in `index.client.tsx` and externalized across all lazy chunks. */
export const PN_CORE_MANIFEST = JSON.parse(
  readFileSync(join(root, "shared", "pn-core-manifest.json"), "utf8"),
);

/** Lazy virtual `@pn/canvas-shared/*` module map hosted once in `canvas-shared-chunk` and externalized across canvas chunks. */
export const PN_CANVAS_SHARED_MANIFEST = JSON.parse(
  readFileSync(join(root, "shared", "pn-canvas-shared-manifest.json"), "utf8"),
);

export const CANVAS_SHARED_CONSUMERS = new Set([
  "canvas",
  "design-desktop",
  "design-desktop-modes",
  "design-mobile",
]);

/**
 * Rewrites relative imports of modules listed in `shared/pn-core-manifest.json` to external `require("@pn/core/<id>")`
 * calls so every lazy chunk reuses the single resident copy hosted by `index.client.tsx`.
 */
export function createPnCoreExternalPlugin(base = root, manifest = PN_CORE_MANIFEST) {
  const absToVirtual = new Map();
  for (const [virtualId, relPath] of Object.entries(manifest)) {
    const absPath = resolve(base, relPath);
    absToVirtual.set(absPath, virtualId);
    const noExt = absPath.replace(/\.(?:tsx?|mts|cts|mjs|cjs|js|jsx)$/, "");
    absToVirtual.set(noExt, virtualId);
  }
  return {
    name: "pn-core-external",
    setup(pluginBuild) {
      pluginBuild.onResolve({ filter: /^\./ }, (args) => {
        if (args.kind === "entry-point" || !args.resolveDir) return null;
        const candidate = resolve(args.resolveDir, args.path);
        const direct = absToVirtual.get(candidate) ?? absToVirtual.get(join(candidate, "index"));
        if (!direct) return null;
        return { path: direct, external: true };
      });
    },
  };
}

/**
 * Top-level locale namespaces proven by source audit to be used exclusively on the server / CLI
 * (never referenced by client UI or client-bundled shared helpers). Always stripped from client chunks.
 */
export const SERVER_ONLY_LOCALE_NAMESPACES = new Set([
  "analyze",
  "cli",
  "kitDeferredServer",
  "media",
  "projectAction",
  "reconciler",
  "serverCanvas",
  "serverComposer",
  "serverDesign",
  "serverEnhance",
  "serverFiles",
  "serverLaunch",
  "serverQuick",
  "serverReport",
  "serverStore",
  "spaces",
  "tree",
]);

/**
 * Client-eligible namespaces that may resolve keys dynamically at runtime: kept whole whenever the chunk references
 * the namespace at all, and stripped completely when the chunk never references it.
 */
export const DYNAMIC_CLIENT_LOCALE_NAMESPACES = new Set(["kitSend"]);

/**
 * Dynamic key prefixes in flat `client/canvas/locales/*.json` catalogs that must always be retained whenever a
 * chunk bundles the canvas locale dictionary, alongside any prefixes discovered via AST template expressions.
 */
export const CANVAS_DYNAMIC_LOCALE_PREFIXES = ["status_", "reportKind_", "reportFormat_", "state_"];

const LOCALE_JSON_PATH = /(?:^|[\\/])shared[\\/]locales[\\/](?:kit[\\/])?(?:en|zh-CN)\.json$/;
const CANVAS_LOCALE_JSON_PATH = /(?:^|[\\/])client[\\/]canvas[\\/]locales[\\/](?:en|zh-CN)\.json$/;
const PLURAL_SUFFIX = /_(zero|one|two|few|many|other)$/;
const IDENTIFIER = /^[A-Za-z][A-Za-z0-9_]*$/;

const UNFIXED_COPY_PROPS_GETTER = /^([ \t]+__defProp\d*\(to\d*, (key\d*), \{ get: )\(\) => (from\d*)\[\2\](?=, enumerable:)/gm;
const MINIFIED_UNFIXED_COPY_PROPS_GETTER = /for\((?:let|var) (\w+) of [^)]+\)[^;]*get:\(\)=>\w+\[\1\]/;
const FACTORY_SENTINEL = "__PASEO_CHUNK_FACTORY__";
const WRAPPED_FACTORY_PREFIX = `${FACTORY_SENTINEL}=function(){`;

/** Must stay byte-for-byte identical to `CLIENT_CHUNK_REPLY_BYTES` & `countChunkParts` in `shared/client-chunk.ts`. */
export const CLIENT_CHUNK_REPLY_BYTES = 120 * 1024;

export function countChunkParts(name, code) {
  const budget = CLIENT_CHUNK_REPLY_BYTES - 1024 - Buffer.byteLength(JSON.stringify(name));
  let parts = 1;
  let bytes = 0;
  for (let index = 0; index < code.length;) {
    const character = code.charCodeAt(index);
    let size;
    let units = 1;
    if (character < 0x80) {
      size = character === 0x22 || character === 0x5c ? 2
        : character >= 0x20 ? 1
        : character === 8 || character === 9 || character === 10 || character === 12 || character === 13 ? 2 : 6;
    } else if (character < 0x800) size = 2;
    else if (character >= 0xd800 && character <= 0xdfff) {
      const next = code.charCodeAt(index + 1);
      if (character <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) { size = 4; units = 2; }
      else size = 6;
    } else size = 3;
    if (bytes + size > budget) {
      parts += 1;
      if (parts > 4096) throw new Error("Client chunk exceeds the part limit");
      bytes = 0;
    }
    bytes += size;
    index += units;
  }
  return parts;
}

/**
 * Rewrites esbuild's CommonJS interop getter loop so each key binds in its own closure on Hermes.
 *
 * Hermes evaluates `eval()`d bundles without per-iteration `let` bindings in `for-of` loops, causing every
 * getter on `__toESM(require(...))` to resolve to the last export (for example `@getpaseo/plugin/client`
 * resolving `defineTranslations` to a hook and crashing at eval time with "Invalid hook call").
 * Mirrors Paseo's own client plugin compiler (`compiler-build.js`).
 */
export function fixHermesInteropLoopBinding(code) {
  const fixed = code.replace(UNFIXED_COPY_PROPS_GETTER, "$1((k) => () => $3[k])($2)");
  if (UNFIXED_COPY_PROPS_GETTER.test(fixed)) {
    throw new Error("Failed to rewrite esbuild __copyProps loop getter for Hermes compatibility");
  }
  return fixed;
}

/**
 * Filters a raw locale JSON catalog down to only the namespaces and message keys actually referenced by a chunk.
 * Preserves empty object shells `{}` for pruned sections so static named JSON imports keep compiling cleanly while
 * stripping all unused copy from the bundle.
 */
export function pruneLocaleCatalogForChunk(rawCatalog, usedIds, usedSections, dynamicSections = DYNAMIC_CLIENT_LOCALE_NAMESPACES) {
  const pruned = {};
  for (const [section, entries] of Object.entries(rawCatalog)) {
    if (section === "$meta") continue;
    if (!entries || typeof entries !== "object" || Array.isArray(entries)) continue;
    if (SERVER_ONLY_LOCALE_NAMESPACES.has(section) || !usedSections.has(section)) {
      pruned[section] = {};
      continue;
    }
    if (DYNAMIC_CLIENT_LOCALE_NAMESPACES.has(section) || dynamicSections.has(section)) {
      pruned[section] = entries;
      continue;
    }
    const kept = {};
    for (const [key, value] of Object.entries(entries)) {
      if (typeof value !== "string") continue;
      const base = key.replace(PLURAL_SUFFIX, "");
      if (usedIds.has(`${section}.${base}`) || usedIds.has(`${section}.${key}`)) {
        kept[key] = value;
      }
    }
    pruned[section] = kept;
  }
  return pruned;
}

/** Collects every `"section.key"` string literal and dynamic `` `section.${...}` `` template namespace referenced across a chunk's bundled non-JSON source inputs. */
export async function collectChunkLocaleUsage(base, inputFiles, knownSections) {
  const usedIds = new Set();
  const usedSections = new Set();
  const dynamicSections = new Set(DYNAMIC_CLIENT_LOCALE_NAMESPACES);
  const skipFile = (rel) =>
    rel.startsWith("node_modules/")
    || rel.endsWith(".json")
    || rel === "client/full-translations.ts"
    || rel === "client/boot-translations.ts";

  const sourceInputs = inputFiles.filter((rel) => !skipFile(rel));
  await Promise.all(sourceInputs.map(async (rel) => {
    const abs = resolve(base, rel);
    let text;
    try {
      text = await readFile(abs, "utf8");
    } catch {
      return;
    }
    const kind = rel.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    const sf = ts.createSourceFile(abs, text, ts.ScriptTarget.Latest, false, kind);
    const visit = (node) => {
      if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
        const value = node.text;
        const at = value.indexOf(".");
        if (at > 0) {
          const section = value.slice(0, at);
          const name = value.slice(at + 1);
          if (knownSections.has(section) && IDENTIFIER.test(name)) {
            usedSections.add(section);
            usedIds.add(`${section}.${name.replace(PLURAL_SUFFIX, "")}`);
          }
        }
      } else if (ts.isTemplateExpression(node)) {
        const head = node.head.text;
        const at = head.indexOf(".");
        if (at > 0) {
          const section = head.slice(0, at);
          const rest = head.slice(at + 1);
          if (knownSections.has(section) && (rest === "" || IDENTIFIER.test(rest))) {
            usedSections.add(section);
            dynamicSections.add(section);
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }));
  return { usedIds, usedSections, dynamicSections };
}

/** Filters a flat `client/canvas/locales/*.json` catalog down to only the keys and dynamic prefixes referenced by a chunk. */
export function pruneCanvasLocaleCatalogForChunk(
  rawCatalog,
  usedKeys,
  dynamicPrefixes = CANVAS_DYNAMIC_LOCALE_PREFIXES,
) {
  const prefixes = [...new Set([...CANVAS_DYNAMIC_LOCALE_PREFIXES, ...dynamicPrefixes])];
  const pruned = {};
  for (const [key, value] of Object.entries(rawCatalog)) {
    if (typeof value !== "string") continue;
    const base = key.replace(PLURAL_SUFFIX, "");
    if (
      usedKeys.has(key)
      || usedKeys.has(base)
      || prefixes.some((prefix) => key.startsWith(prefix))
    ) {
      pruned[key] = value;
    }
  }
  return pruned;
}

/** Collects every flat canvas locale key literal and dynamic prefix (template expression or string concatenation) referenced by a chunk's sources. */
export async function collectCanvasLocaleUsage(base, inputFiles, knownKeys) {
  const usedKeys = new Set();
  const dynamicPrefixes = new Set(CANVAS_DYNAMIC_LOCALE_PREFIXES);
  const baseToKeys = new Map();
  for (const key of knownKeys) {
    const baseKey = key.replace(PLURAL_SUFFIX, "");
    const group = baseToKeys.get(baseKey);
    if (group) group.push(key);
    else baseToKeys.set(baseKey, [key]);
  }
  const skipFile = (rel) =>
    rel.startsWith("node_modules/")
    || rel.endsWith(".json")
    || rel === "client/canvas/translations.ts"
    || rel.includes("/generated/");

  const sourceInputs = inputFiles.filter((rel) => !skipFile(rel));
  await Promise.all(sourceInputs.map(async (rel) => {
    const abs = resolve(base, rel);
    let text;
    try {
      text = await readFile(abs, "utf8");
    } catch {
      return;
    }
    const kind = rel.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    const sf = ts.createSourceFile(abs, text, ts.ScriptTarget.Latest, false, kind);
    const recordPrefix = (prefix) => {
      if (prefix.length >= 2 && IDENTIFIER.test(prefix)) {
        for (const key of knownKeys) {
          if (key.startsWith(prefix)) {
            dynamicPrefixes.add(prefix);
            usedKeys.add(key);
          }
        }
      }
    };
    const visit = (node) => {
      if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
        const value = node.text;
        if (knownKeys.has(value)) usedKeys.add(value);
        const pluralGroup = baseToKeys.get(value);
        if (pluralGroup) for (const key of pluralGroup) usedKeys.add(key);
      } else if (ts.isTemplateExpression(node)) {
        recordPrefix(node.head.text);
      } else if (
        ts.isBinaryExpression(node)
        && node.operatorToken.kind === ts.SyntaxKind.PlusToken
        && (ts.isStringLiteral(node.left) || ts.isNoSubstitutionTemplateLiteral(node.left))
      ) {
        recordPrefix(node.left.text);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }));
  return { usedKeys, dynamicPrefixes };
}

function createLocalePrunePlugin({ shared, canvas }) {
  return {
    name: "prune-chunk-locales",
    setup(pluginBuild) {
      if (shared) {
        pluginBuild.onLoad({ filter: LOCALE_JSON_PATH }, async (args) => {
          const raw = JSON.parse(await readFile(args.path, "utf8"));
          const pruned = pruneLocaleCatalogForChunk(raw, shared.usedIds, shared.usedSections, shared.dynamicSections);
          return { contents: JSON.stringify(pruned), loader: "json" };
        });
      }
      if (canvas) {
        pluginBuild.onLoad({ filter: CANVAS_LOCALE_JSON_PATH }, async (args) => {
          const raw = JSON.parse(await readFile(args.path, "utf8"));
          const pruned = pruneCanvasLocaleCatalogForChunk(raw, canvas.usedKeys, canvas.dynamicPrefixes);
          return { contents: JSON.stringify(pruned), loader: "json" };
        });
      }
    },
  };
}

export const IFRAME_RUNTIMES = [
  {
    entry: "client/canvas/iframe-runtime/desktop.ts",
    out: "client/canvas/generated/runtime-source.ts",
    exportName: "RUNTIME_SOURCE",
    chunk: { name: "iframe-desktop", manifest: "IFRAME_DESKTOP_CHUNK", api: 1 },
  },
  {
    entry: "client/canvas/iframe-runtime/mobile.ts",
    out: "client/canvas/generated/preview-source.ts",
    exportName: "PREVIEW_SOURCE",
    chunk: { name: "iframe-preview", manifest: "IFRAME_PREVIEW_CHUNK", api: 1 },
  },
  { entry: "client/canvas/share-runtime/index.ts", out: "shared/canvas/generated/share-runtime-source.ts", exportName: "SHARE_RUNTIME_SOURCE", optional: true },
];

/** Computes the RPC chunk manifest for a compiled raw iframe runtime IIFE string. */
export function buildIframeRuntimeManifest(chunk, code) {
  const hash = createHash("sha256").update(code).digest("hex").slice(0, 16);
  const bytes = Buffer.byteLength(code);
  const parts = countChunkParts(chunk.name, code);
  return { name: chunk.name, hash, api: chunk.api, bytes, parts };
}

/** Compiles each iframe runtime TypeScript entry into a self-contained minified ES2020 IIFE string module and optional RPC chunk. */
export async function buildIframeRuntimes(base = root) {
  for (const rt of IFRAME_RUNTIMES) {
    if (rt.optional && !existsSync(join(base, rt.entry))) continue;
    const result = await build({
      absWorkingDir: base,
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
    const code = result.outputFiles[0].text.trimEnd();
    const outFile = join(base, rt.out);
    await mkdir(dirname(outFile), { recursive: true });
    await writeFile(
      outFile,
      `// Generated by scripts/build-client-chunks.mjs from ${rt.entry}; do not edit.\nexport const ${rt.exportName} = ${JSON.stringify(code)};\n`,
    );
    if (rt.chunk) {
      const manifest = buildIframeRuntimeManifest(rt.chunk, code);
      const textFile = join(base, "server", "generated", `${rt.chunk.name}-chunk.txt`);
      const manifestFile = join(base, "shared", "generated", `${rt.chunk.name}-chunk-manifest.ts`);
      await mkdir(dirname(textFile), { recursive: true });
      await mkdir(dirname(manifestFile), { recursive: true });
      await writeFile(textFile, code);
      await writeFile(
        manifestFile,
        `// Generated by scripts/build-client-chunks.mjs from ${rt.entry}; do not edit.\nexport const ${rt.chunk.manifest} = ${JSON.stringify(manifest)} as const;\n`,
      );
      console.log(`iframe-runtime ${rt.exportName} (${rt.chunk.name}): ${manifest.bytes} bytes (${manifest.parts} ${manifest.parts === 1 ? "part" : "parts"}), ${manifest.hash}`);
    } else {
      console.log(`iframe-runtime ${rt.exportName}: ${Buffer.byteLength(code)} bytes`);
    }
  }
}

/** Bundles one manifest entry and returns the exact text the host serves plus its manifest. */
export async function renderChunk(chunk, base = root) {
  const basePlugins = [createPnCoreExternalPlugin(base, PN_CORE_MANIFEST)];
  if (CANVAS_SHARED_CONSUMERS.has(chunk.name)) {
    basePlugins.push(createPnCoreExternalPlugin(base, PN_CANVAS_SHARED_MANIFEST));
  }
  const buildOptions = {
    absWorkingDir: base,
    entryPoints: [chunk.entry],
    bundle: true,
    write: false,
    format: "cjs",
    // Mirror Paseo's client compiler: neutral platform + ["module", "main"] + lowered async-await for Hermes.
    platform: "neutral",
    mainFields: ["module", "main"],
    target: ["es2020"],
    supported: { "async-await": false },
    jsx: "automatic",
    charset: "utf8",
    external: HOST_EXTERNALS,
    plugins: basePlugins,
    metafile: true,
    logLevel: "warning",
  };

  let result = await build(buildOptions);
  const inputFiles = Object.keys(result.metafile.inputs);
  const localeInputs = inputFiles.filter((rel) => LOCALE_JSON_PATH.test(rel));
  const canvasLocaleInputs = inputFiles.filter((rel) => CANVAS_LOCALE_JSON_PATH.test(rel));

  let sharedLocaleUsage = null;
  if (localeInputs.length > 0) {
    const knownSections = new Set();
    for (const rel of localeInputs) {
      const parsed = JSON.parse(await readFile(resolve(base, rel), "utf8"));
      for (const section of Object.keys(parsed)) {
        if (section !== "$meta") knownSections.add(section);
      }
    }
    // Host chunks that lazily mount design-desktop / design-mobile share their pruned translator with those child chunks at runtime.
    let sharedSourceInputs = inputFiles;
    const loadsDesignChunks =
      inputFiles.includes("client/design-canvas-view.tsx")
      || inputFiles.some((rel) =>
        /^client\/canvas\/.*load.*\.tsx?$/i.test(rel)
        && rel !== "client/canvas/load-canvas-chunk.ts"
        && rel !== "client/canvas/load-desktop-modes-chunk.ts"
        && rel !== "client/canvas/runtime-loader.ts",
      );
    const loadsCanvasChunk = inputFiles.includes("client/canvas/load-canvas-chunk.ts");
    const loadsDesktopModesChunk = inputFiles.includes("client/canvas/load-desktop-modes-chunk.ts");
    const childEntries = [];
    if (loadsDesignChunks) {
      childEntries.push(
        "canvas-shared-chunk.client.tsx",
        "design-desktop-chunk.client.tsx",
        "design-desktop-modes-chunk.client.tsx",
        "design-mobile-chunk.client.tsx",
        "canvas-chunk.client.tsx",
      );
    } else {
      if (loadsCanvasChunk) childEntries.push("canvas-chunk.client.tsx");
      if (loadsDesktopModesChunk) childEntries.push("design-desktop-modes-chunk.client.tsx");
    }
    if (childEntries.length > 0) {
      const mergedInputs = new Set(inputFiles);
      for (const childEntry of childEntries) {
        if (childEntry === chunk.entry || !existsSync(resolve(base, childEntry))) continue;
        const childBuild = await build({ ...buildOptions, entryPoints: [childEntry], metafile: true });
        for (const rel of Object.keys(childBuild.metafile.inputs)) mergedInputs.add(rel);
      }
      sharedSourceInputs = [...mergedInputs];
    }
    sharedLocaleUsage = await collectChunkLocaleUsage(base, sharedSourceInputs, knownSections);
  }

  let canvasLocaleUsage = null;
  if (canvasLocaleInputs.length > 0) {
    const knownKeys = new Set();
    for (const rel of canvasLocaleInputs) {
      const parsed = JSON.parse(await readFile(resolve(base, rel), "utf8"));
      for (const key of Object.keys(parsed)) knownKeys.add(key);
    }
    // Canvas shared chunk (or desktop chunk) passes its canvas translator into all canvas consumer chunks at runtime.
    const canvasChildEntries = [];
    if (chunk.name === "canvas-shared") {
      canvasChildEntries.push(
        "canvas-chunk.client.tsx",
        "design-desktop-chunk.client.tsx",
        "design-desktop-modes-chunk.client.tsx",
        "design-mobile-chunk.client.tsx",
      );
    } else {
      if (inputFiles.includes("client/canvas/load-canvas-chunk.ts")) {
        canvasChildEntries.push("canvas-chunk.client.tsx");
      }
      if (inputFiles.includes("client/canvas/load-desktop-modes-chunk.ts")) {
        canvasChildEntries.push("design-desktop-modes-chunk.client.tsx");
      }
      if (CANVAS_SHARED_CONSUMERS.has(chunk.name)) {
        canvasChildEntries.push("canvas-shared-chunk.client.tsx");
      }
    }
    let canvasSourceInputs = inputFiles;
    if (canvasChildEntries.length > 0) {
      const merged = new Set(inputFiles);
      for (const childEntry of canvasChildEntries) {
        if (childEntry === chunk.entry || !existsSync(resolve(base, childEntry))) continue;
        const childPlugins = childEntry === "canvas-shared-chunk.client.tsx"
          ? [createPnCoreExternalPlugin(base, PN_CORE_MANIFEST)]
          : [createPnCoreExternalPlugin(base, PN_CORE_MANIFEST), createPnCoreExternalPlugin(base, PN_CANVAS_SHARED_MANIFEST)];
        const lazyChild = await build({ ...buildOptions, plugins: childPlugins, entryPoints: [childEntry], metafile: true });
        for (const rel of Object.keys(lazyChild.metafile.inputs)) merged.add(rel);
      }
      canvasSourceInputs = [...merged];
    }
    canvasLocaleUsage = await collectCanvasLocaleUsage(base, canvasSourceInputs, knownKeys);
  }

  if (sharedLocaleUsage || canvasLocaleUsage) {
    result = await build({
      ...buildOptions,
      metafile: false,
      plugins: [...basePlugins, createLocalePrunePlugin({ shared: sharedLocaleUsage, canvas: canvasLocaleUsage })],
    });
  }

  // Rewrite __copyProps loop getters for Hermes first, then wrap in a function scope so esbuild can mangle
  // top-level declarations while keeping `require` as a free variable (preserving `require("...")` literals).
  const hermesSafe = fixHermesInteropLoopBinding(result.outputFiles[0].text);
  const wrapped = `${FACTORY_SENTINEL} = function() {\nconst module = { exports: {} };\nconst exports = module.exports;\n${hermesSafe}\nreturn module.exports;\n};`;
  const minified = await transform(wrapped, {
    minify: true,
    target: "es2020",
    supported: { "async-await": false },
    charset: "utf8",
  });
  const minifiedText = minified.code.trimEnd();
  if (!minifiedText.startsWith(WRAPPED_FACTORY_PREFIX)) {
    throw new Error(`Unexpected minified factory wrapper in chunk "${chunk.name}"`);
  }
  const code = `(function(require){${minifiedText.slice(WRAPPED_FACTORY_PREFIX.length).replace(/;$/, "")})`;
  if (MINIFIED_UNFIXED_COPY_PROPS_GETTER.test(code)) {
    throw new Error(`Minifier reintroduced Hermes-unsafe __copyProps loop getter in chunk "${chunk.name}"`);
  }
  const hash = createHash("sha256").update(code).digest("hex").slice(0, 16);
  const bytes = Buffer.byteLength(code);
  const parts = countChunkParts(chunk.name, code);
  const manifest = { name: chunk.name, hash, api: chunk.api, bytes, parts };

  return { code, manifest };
}

async function main() {
  await buildIframeRuntimes();
  const chunks = JSON.parse(await readFile(join(root, "client-chunks.json"), "utf8"));
  for (const chunk of chunks) {
    const { code, manifest } = await renderChunk(chunk);
    const textFile = join(root, "server", "generated", `${chunk.name}-chunk.txt`);
    const manifestFile = join(root, "shared", "generated", `${chunk.name}-chunk-manifest.ts`);
    await mkdir(dirname(textFile), { recursive: true });
    await mkdir(dirname(manifestFile), { recursive: true });
    await writeFile(textFile, code);
    await writeFile(manifestFile, `// Generated by scripts/build-client-chunks.mjs; do not edit.\nexport const ${chunk.manifest} = ${JSON.stringify(manifest)} as const;\n`);
    console.log(`${chunk.name}: ${manifest.bytes} bytes (${manifest.parts} ${manifest.parts === 1 ? "part" : "parts"}), ${manifest.hash}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
