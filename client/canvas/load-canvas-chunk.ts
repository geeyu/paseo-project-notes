import { t } from "../../shared/i18n";
import { getClientChunk } from "../../shared/ui-chunk";
import { CANVAS_CHUNK } from "../../shared/generated/canvas-chunk-manifest";
import { deleteCachedChunkText, evalChunkFactory, fetchChunkText } from "../chunk-runtime";
import { currentTextSource } from "../i18n-client";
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

let loaded: CanvasChunkModule | null = null;
let pending: Promise<CanvasChunkModule> | null = null;
let textHash: string | null = null;
let cacheGeneration = 0;

/** Clears the cached desktop canvas chunk module and its fetched source text (called on plugin unload). */
export function disposeCanvasChunkCache(): void {
  cacheGeneration += 1;
  if (textHash) deleteCachedChunkText(textHash);
  loaded = null;
  pending = null;
  textHash = null;
}

function mismatch(): Error {
  return new Error(t("kitLazy.mismatch", { label: CANVAS_CHUNK.name }));
}

function seam(): Seam | undefined {
  return (globalThis as unknown as GlobalWithSeam)[CANVAS_CHUNK_SEAM];
}

async function fetchFromRpc(callRpc: CallRpc, generation: number): Promise<CanvasChunkModule> {
  const fetched = await fetchChunkText(callRpc, getClientChunk, CANVAS_CHUNK, mismatch);
  if (generation === cacheGeneration) textHash = fetched.hash;
  const chunk = evalChunkFactory(
    fetched.code,
    CANVAS_CHUNK,
    mismatch,
    name => `Canvas chunk dependency unavailable: ${name}`,
  );
  const surfaces = chunk.createSurfaces(undefined, { text: currentTextSource() }) as { mountCanvas?: unknown } | null | undefined;
  if (!surfaces || typeof surfaces.mountCanvas !== "function") throw mismatch();
  return { mountCanvas: surfaces.mountCanvas as CanvasChunkModule["mountCanvas"] };
}

/** Loads the desktop canvas chunk once, caching the resolved module; a failed fetch can be retried. */
export async function loadCanvasChunk(callRpc: CallRpc): Promise<CanvasChunkModule> {
  const injected = seam();
  if (injected) return typeof injected === "function" ? injected() : injected;
  if (loaded) return loaded;
  if (pending) return pending;
  const generation = cacheGeneration;
  pending = fetchFromRpc(callRpc, generation).then(module => {
    if (generation === cacheGeneration) loaded = module;
    return module;
  }).catch(error => {
    if (generation === cacheGeneration) {
      if (textHash) deleteCachedChunkText(textHash);
      textHash = null;
      pending = null;
    }
    throw error;
  });
  return pending;
}
