import type { ComponentType } from "react";
import { t } from "../../shared/i18n";
import { getClientChunk } from "../../shared/ui-chunk";
import { DESIGN_DESKTOP_MODES_CHUNK } from "../../shared/generated/design-desktop-modes-chunk-manifest";
import { deleteCachedChunkText, evalChunkFactory, fetchChunkText } from "../chunk-runtime";
import { currentTextSource } from "../i18n-client";
import {
  getRuntimeSlots,
  peekRuntimeSlots,
  registerRuntimeCleanup,
  runRuntimeCleanups,
  type CanvasChunkRuntimeSlot,
} from "../runtime-slots";
import type { DesktopCompareProps } from "./desktop-compare";
import type { DesktopDemoProps } from "./desktop-demo";
import type { DesktopPresentProps } from "./desktop-present";
import type { CallRpc } from "./types";

/** Surfaces exposed by `design-desktop-modes-chunk.client.tsx` (types stay structural so callers never import the implementations). */
export interface DesktopModesChunkModule {
  DesktopPresent: ComponentType<DesktopPresentProps>;
  DesktopDemo: ComponentType<DesktopDemoProps>;
  DesktopCompare: ComponentType<DesktopCompareProps>;
}

/** Test/preview seam: a module or loader registered on globalThis, bypassing the RPC chunk fetch. */
export const DESKTOP_MODES_CHUNK_SEAM = "__paseoDesktopModesChunkV1";
type Seam = DesktopModesChunkModule | (() => Promise<DesktopModesChunkModule>);
interface GlobalWithSeam { [DESKTOP_MODES_CHUNK_SEAM]?: Seam }

/** Clears the cached desktop modes chunk module and its fetched source text (called on plugin unload). */
export function disposeDesktopModesChunkCache(): void {
  runRuntimeCleanups("desktop-modes-chunk:text");
  deleteCachedChunkText(DESIGN_DESKTOP_MODES_CHUNK.name);
  const slot = peekRuntimeSlots()?.desktopModesChunkSlot;
  if (!slot) return;
  slot.generation += 1;
  if (slot.textHash) deleteCachedChunkText(slot.textHash);
  slot.loaded = null;
  slot.pending = null;
  slot.textHash = null;
}

function mismatch(): Error {
  return new Error(t("kitLazy.mismatch", { label: DESIGN_DESKTOP_MODES_CHUNK.name }));
}

function seam(): Seam | undefined {
  return (globalThis as unknown as GlobalWithSeam)[DESKTOP_MODES_CHUNK_SEAM];
}

/** Synchronously returns the desktop modes module when already loaded or injected by a synchronous test seam. */
export function peekDesktopModesChunk(): DesktopModesChunkModule | null {
  const injected = seam();
  if (injected && typeof injected !== "function") return injected;
  const slot = peekRuntimeSlots()?.desktopModesChunkSlot;
  if (slot?.loaded && slot.textHash === DESIGN_DESKTOP_MODES_CHUNK.hash) {
    return slot.loaded as DesktopModesChunkModule;
  }
  return null;
}

async function fetchFromRpc(
  callRpc: CallRpc,
  slot: CanvasChunkRuntimeSlot,
  generation: number,
): Promise<DesktopModesChunkModule> {
  const fetched = await fetchChunkText(callRpc, getClientChunk, DESIGN_DESKTOP_MODES_CHUNK, mismatch);
  if (peekRuntimeSlots()?.desktopModesChunkSlot !== slot || generation !== slot.generation) {
    deleteCachedChunkText(fetched.hash);
    throw mismatch();
  }
  slot.textHash = fetched.hash;
  registerRuntimeCleanup("desktop-modes-chunk:text", () => {
    deleteCachedChunkText(DESIGN_DESKTOP_MODES_CHUNK.name);
    deleteCachedChunkText(fetched.hash);
  });
  const chunk = evalChunkFactory(
    fetched.code,
    DESIGN_DESKTOP_MODES_CHUNK,
    mismatch,
    name => `Desktop modes chunk dependency unavailable: ${name}`,
  );
  const surfaces = chunk.createSurfaces(undefined, { text: currentTextSource() }) as Record<string, unknown> | null | undefined;
  if (
    !surfaces
    || typeof surfaces.DesktopPresent !== "function"
    || typeof surfaces.DesktopDemo !== "function"
    || typeof surfaces.DesktopCompare !== "function"
  ) {
    throw mismatch();
  }
  return {
    DesktopPresent: surfaces.DesktopPresent as ComponentType<DesktopPresentProps>,
    DesktopDemo: surfaces.DesktopDemo as ComponentType<DesktopDemoProps>,
    DesktopCompare: surfaces.DesktopCompare as ComponentType<DesktopCompareProps>,
  };
}

/** Loads the desktop modes chunk (`DesktopPresent`, `DesktopDemo`, `DesktopCompare`) once via `runtime-slots.ts`. */
export async function loadDesktopModesChunk(callRpc: CallRpc): Promise<DesktopModesChunkModule> {
  const injected = seam();
  if (injected) return typeof injected === "function" ? injected() : injected;
  const slot = getRuntimeSlots().desktopModesChunkSlot;
  if (slot.loaded && slot.textHash === DESIGN_DESKTOP_MODES_CHUNK.hash) {
    return slot.loaded as DesktopModesChunkModule;
  }
  if (slot.loaded && slot.textHash !== DESIGN_DESKTOP_MODES_CHUNK.hash) {
    if (slot.textHash) deleteCachedChunkText(slot.textHash);
    deleteCachedChunkText(DESIGN_DESKTOP_MODES_CHUNK.name);
    slot.generation += 1;
    slot.loaded = null;
    slot.pending = null;
    slot.textHash = null;
  }
  if (slot.pending) return slot.pending as Promise<DesktopModesChunkModule>;
  const generation = slot.generation;
  const request = fetchFromRpc(callRpc, slot, generation).then(module => {
    if (peekRuntimeSlots()?.desktopModesChunkSlot === slot && generation === slot.generation) {
      slot.loaded = module;
      slot.pending = null;
    }
    return module;
  }).catch(error => {
    if (peekRuntimeSlots()?.desktopModesChunkSlot === slot && generation === slot.generation) {
      if (slot.textHash) deleteCachedChunkText(slot.textHash);
      slot.textHash = null;
      slot.pending = null;
    }
    throw error;
  });
  slot.pending = request;
  return request;
}
