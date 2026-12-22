import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error - plain ESM build script, no type declarations.
import { renderChunk, root } from "../scripts/build-client-chunks.mjs";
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

describe("client chunks", () => {
  for (const chunk of chunks) {
    it(`${chunk.name}: committed bundle matches the source and its manifest`, async () => {
      const committed = await readFile(join(root, "server", "generated", `${chunk.name}-chunk.txt`), "utf8");
      const { code, manifest } = await renderChunk(chunk);
      expect(committed).toBe(code);
      expect(manifests[chunk.name]).toEqual(manifest);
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
