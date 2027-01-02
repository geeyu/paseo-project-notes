import { t } from "../../shared/i18n";
import { getClientChunk } from "../../shared/ui-chunk";
import { CANVAS_CHUNK } from "../../shared/generated/canvas-chunk-manifest";
import { deleteCachedChunkText, evalChunkFactory, fetchChunkText } from "../chunk-runtime";
import { currentTextSource } from "../i18n-client";
import {
  getRuntimeSlots,
  peekRuntimeSlots,
  registerRuntimeCleanup,
  runRuntimeCleanups,
  type CanvasChunkRuntimeSlot,
} from "../runtime-slots";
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

/** Clears the cached desktop canvas chunk module and its fetched source text (called on plugin unload). */
export function disposeCanvasChunkCache(): void {
  runRuntimeCleanups("canvas-chunk:text");
  deleteCachedChunkText(CANVAS_CHUNK.name);
  const slot = peekRuntimeSlots()?.canvasChunkSlot;
  if (!slot) return;
  slot.generation += 1;
  if (slot.textHash) deleteCachedChunkText(slot.textHash);
  slot.loaded = null;
  slot.pending = null;
  slot.textHash = null;
}

function mismatch(): Error {
  return new Error(t("kitLazy.mismatch", { label: CANVAS_CHUNK.name }));
}

function seam(): Seam | undefined {
  return (globalThis as unknown as GlobalWithSeam)[CANVAS_CHUNK_SEAM];
}

async function fetchFromRpc(
  callRpc: CallRpc,
  slot: CanvasChunkRuntimeSlot,
  generation: number,
): Promise<CanvasChunkModule> {
  const fetched = await fetchChunkText(callRpc, getClientChunk, CANVAS_CHUNK, mismatch);
  if (peekRuntimeSlots()?.canvasChunkSlot !== slot || generation !== slot.generation) {
    deleteCachedChunkText(fetched.hash);
    throw mismatch();
  }
  slot.textHash = fetched.hash;
  registerRuntimeCleanup("canvas-chunk:text", () => {
    deleteCachedChunkText(CANVAS_CHUNK.name);
    deleteCachedChunkText(fetched.hash);
  });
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

/** Loads the desktop canvas chunk once across chunks via `runtime-slots.ts`; a failed fetch or hash change can be retried. */
export async function loadCanvasChunk(callRpc: CallRpc): Promise<CanvasChunkModule> {
  const injected = seam();
  if (injected) return typeof injected === "function" ? injected() : injected;
  const slot = getRuntimeSlots().canvasChunkSlot;
  if (slot.loaded && slot.textHash === CANVAS_CHUNK.hash) {
    return slot.loaded as CanvasChunkModule;
  }
  if (slot.loaded && slot.textHash !== CANVAS_CHUNK.hash) {
    if (slot.textHash) deleteCachedChunkText(slot.textHash);
    deleteCachedChunkText(CANVAS_CHUNK.name);
    slot.generation += 1;
    slot.loaded = null;
    slot.pending = null;
    slot.textHash = null;
  }
  if (slot.pending) return slot.pending as Promise<CanvasChunkModule>;
  const generation = slot.generation;
  const request = fetchFromRpc(callRpc, slot, generation).then(module => {
    if (peekRuntimeSlots()?.canvasChunkSlot === slot && generation === slot.generation) {
      slot.loaded = module;
      slot.pending = null;
    }
    return module;
  }).catch(error => {
    if (peekRuntimeSlots()?.canvasChunkSlot === slot && generation === slot.generation) {
      if (slot.textHash) deleteCachedChunkText(slot.textHash);
      slot.textHash = null;
      slot.pending = null;
    }
    throw error;
  });
  slot.pending = request;
  return request;
}
