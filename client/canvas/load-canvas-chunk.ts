import { t } from "../../shared/i18n";
import { getClientChunk } from "../../shared/ui-chunk";
import { CANVAS_CHUNK } from "../../shared/generated/canvas-chunk-manifest";
import type { CallRpc } from "./types";
import type { CanvasOptions, CanvasHandle } from "./canvas";

/** The only surface canvas-chunk.client.tsx exposes; types stay structural so this module never imports the canvas code. */
export interface CanvasChunkModule {
  mountCanvas(options: CanvasOptions): CanvasHandle;
}

/** Test/preview seam: a module or loader registered on globalThis, bypassing the RPC chunk fetch. */
export const CANVAS_CHUNK_SEAM = "__paseoCanvasChunkV1";
type Seam = CanvasChunkModule | (() => Promise<CanvasChunkModule>);
interface GlobalWithSeam { [CANVAS_CHUNK_SEAM]?: Seam }
declare const require: (name: string) => unknown;

let loaded: CanvasChunkModule | null = null;
let pending: Promise<CanvasChunkModule> | null = null;

function mismatch(): Error {
  return new Error(t("kitLazy.mismatch", { label: CANVAS_CHUNK.name }));
}

function seam(): Seam | undefined {
  return (globalThis as unknown as GlobalWithSeam)[CANVAS_CHUNK_SEAM];
}

function hostRequire(): (name: string) => unknown {
  if (typeof require === "function") return require;
  return (name: string) => { throw new Error(`Canvas chunk dependency unavailable: ${name}`); };
}

async function fetchFromRpc(callRpc: CallRpc): Promise<CanvasChunkModule> {
  const first: { api: number; name: string; hash: string; part: number; parts: number; code: string } =
    await callRpc(getClientChunk, { name: CANVAS_CHUNK.name, hash: CANVAS_CHUNK.hash, part: 0 });
  if (first.api !== CANVAS_CHUNK.api) throw mismatch();
  if (first.name !== CANVAS_CHUNK.name || first.part !== 0 || first.parts < 1) throw new Error(t("kitLazy.invalidPart"));
  let code = first.code;
  if (first.parts > 1) {
    const rest = await Promise.all(
      Array.from({ length: first.parts - 1 }, (_, index) => {
        const part = index + 1;
        return callRpc(getClientChunk, { name: first.name, hash: first.hash, part }).then((reply: typeof first) => {
          if (reply.api !== first.api || reply.hash !== first.hash || reply.name !== first.name || reply.part !== part || reply.parts !== first.parts) {
            throw new Error(t("kitLazy.updated"));
          }
          return reply.code;
        });
      }),
    );
    code += rest.join("");
  }
  const factory = (0, eval)(code) as (resolve: (name: string) => unknown) => { default?: () => { api?: number; createSurfaces?: (client: unknown, extras: unknown) => unknown } };
  const chunk = factory(hostRequire()).default?.();
  if (!chunk || chunk.api !== CANVAS_CHUNK.api || typeof chunk.createSurfaces !== "function") throw mismatch();
  const surfaces = chunk.createSurfaces(undefined, {}) as { mountCanvas?: unknown } | null | undefined;
  if (!surfaces || typeof surfaces.mountCanvas !== "function") throw mismatch();
  return { mountCanvas: surfaces.mountCanvas as CanvasChunkModule["mountCanvas"] };
}

/** Loads the desktop canvas chunk once, caching the resolved module; a failed fetch can be retried. */
export async function loadCanvasChunk(callRpc: CallRpc): Promise<CanvasChunkModule> {
  const injected = seam();
  if (injected) return typeof injected === "function" ? injected() : injected;
  if (loaded) return loaded;
  if (pending) return pending;
  pending = fetchFromRpc(callRpc).then(module => {
    loaded = module;
    return module;
  }).catch(error => {
    pending = null;
    throw error;
  });
  return pending;
}

/** For tests that need a clean loader; never called by production code. */
export function resetCanvasChunkCache(): void {
  loaded = null;
  pending = null;
}
