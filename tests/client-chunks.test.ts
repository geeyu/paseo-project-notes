import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { build } from "esbuild";
import * as paseoPlugin from "@getpaseo/plugin";
import * as reactQuery from "@tanstack/react-query";
import * as react from "react";
import * as reactJsxRuntime from "react/jsx-runtime";
import * as ts from "typescript";
import { describe, expect, it } from "vitest";
import * as zod from "zod";
// @ts-expect-error - plain ESM build script, no type declarations.
import { renderChunk, root } from "../scripts/build-client-chunks.mjs";
import { PREVIEW_SOURCE } from "../client/canvas/generated/preview-source";
import { RUNTIME_SOURCE } from "../client/canvas/generated/runtime-source";
import { CANVAS_CHUNK } from "../shared/generated/canvas-chunk-manifest";
import { DESIGN_CHUNK } from "../shared/generated/design-chunk-manifest";
import { PROMPT_CHUNK } from "../shared/generated/prompt-chunk-manifest";
import { QUICK_CHUNK } from "../shared/generated/quick-chunk-manifest";
import { UI_CHUNK } from "../shared/generated/ui-chunk-manifest";
import { getClientChunk } from "../shared/ui-chunk";
import { registerClientChunks } from "../server/ui-chunk";

/**
 * The host serves `server/generated/*-chunk.txt` and caches it by the manifest hash, so a committed product that no
 * longer matches its source would ship stale UI. Re-bundling here fails the suite until `npm run build:client` runs.
 */
const manifests: Record<string, { name: string; hash: string; api: number; bytes: number }> = { ui: UI_CHUNK, design: DESIGN_CHUNK, prompt: PROMPT_CHUNK, quick: QUICK_CHUNK, canvas: CANVAS_CHUNK };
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

describe("client chunks", () => {
  it("iframe runtimes: committed runtime-source.ts and preview-source.ts match live esbuild output", async () => {
    const runtimes = [
      { entry: "client/canvas/iframe-runtime/desktop.ts", committed: RUNTIME_SOURCE, name: "RUNTIME_SOURCE" },
      { entry: "client/canvas/iframe-runtime/mobile.ts", committed: PREVIEW_SOURCE, name: "PREVIEW_SOURCE" },
    ] as const;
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
      expect(committed).not.toMatch(/for\(let (\w+) of [^)]+\)[^;]*get:\(\)=>\w+\[\1\]/);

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
        if (!(name in hostModules)) throw new Error(`Unexpected host module required: ${name}`);
        return hostModules[name];
      });
      const evaluated = exported.default?.();
      expect(evaluated?.api).toBe(chunk.api);
      expect(typeof evaluated?.createSurfaces).toBe("function");
    });
  }

  it("accepts and serves every configured chunk through the getClientChunk RPC schema and server handler", async () => {
    let handler: ((input: unknown) => Promise<unknown>) | undefined;
    registerClientChunks({
      handle: ((_rpc: unknown, fn: (input: unknown) => Promise<unknown>) => {
        handler = fn;
      }) as never,
    });
    expect(handler).toBeTypeOf("function");

    for (const chunk of chunks) {
      const manifest = manifests[chunk.name]!;
      const parsedInput = getClientChunk.input.parse({ name: manifest.name, hash: manifest.hash, part: 0 });
      const rawOutput = await handler!(parsedInput);
      const parsedOutput = getClientChunk.output.parse(rawOutput);
      expect(parsedOutput.name).toBe(chunk.name);
      expect(parsedOutput.hash).toBe(manifest.hash);
      expect(parsedOutput.code.length).toBeGreaterThan(0);
    }
  });
});
