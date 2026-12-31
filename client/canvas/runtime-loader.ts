import { useEffect, useSyncExternalStore } from "react";
import type { ClientChunkManifest } from "../../shared/client-chunk";
import { IFRAME_DESKTOP_CHUNK } from "../../shared/generated/iframe-desktop-chunk-manifest";
import { IFRAME_PREVIEW_CHUNK } from "../../shared/generated/iframe-preview-chunk-manifest";
import { getClientChunk } from "../../shared/ui-chunk";
import { deleteCachedChunkText, fetchChunkText } from "../chunk-runtime";
import type { CallRpc } from "./types";

export type IframeRuntimeKind = "desktop" | "preview";

interface RuntimeSlot {
  code: string;
  hash: string | null;
  pending: Promise<string> | null;
  listeners: Set<() => void>;
}

const slots: Record<IframeRuntimeKind, RuntimeSlot> = {
  desktop: { code: "", hash: null, pending: null, listeners: new Set() },
  preview: { code: "", hash: null, pending: null, listeners: new Set() },
};

let cacheGeneration = 0;

function manifestFor(kind: IframeRuntimeKind): ClientChunkManifest {
  return kind === "desktop" ? IFRAME_DESKTOP_CHUNK : IFRAME_PREVIEW_CHUNK;
}

function notify(slot: RuntimeSlot): void {
  for (const listener of [...slot.listeners]) {
    try {
      listener();
    } catch {
      /* ignore subscriber errors */
    }
  }
}

function subscribe(kind: IframeRuntimeKind, listener: () => void): () => void {
  const slot = slots[kind];
  slot.listeners.add(listener);
  return () => {
    slot.listeners.delete(listener);
  };
}

const SUBSCRIBERS: Record<IframeRuntimeKind, (listener: () => void) => () => void> = {
  desktop: (listener) => subscribe("desktop", listener),
  preview: (listener) => subscribe("preview", listener),
};

const SNAPSHOTS: Record<IframeRuntimeKind, () => string> = {
  desktop: () => slots.desktop.code,
  preview: () => slots.preview.code,
};

/** Returns the cached browser IIFE source for the requested iframe runtime, or `""` before it loads. */
export function getCachedIframeRuntime(kind: IframeRuntimeKind): string {
  return slots[kind].code;
}

/**
 * Fetches the requested iframe runtime chunk once via `getClientChunk` (reusing `fetchChunkText` hash
 * validation and global text caching), deduplicating concurrent calls and failing silently when the
 * host/test environment does not expose `getClientChunk`.
 */
export function ensureIframeRuntime(kind: IframeRuntimeKind, callRpc: CallRpc): Promise<string> {
  const slot = slots[kind];
  if (slot.code) return Promise.resolve(slot.code);
  if (slot.pending) return slot.pending;

  const manifest = manifestFor(kind);
  const generation = cacheGeneration;
  const request = fetchChunkText(
    callRpc,
    getClientChunk,
    manifest,
    () => new Error(`Iframe runtime chunk mismatch: ${manifest.name}`),
  )
    .then((fetched) => {
      if (generation !== cacheGeneration) return "";
      slot.pending = null;
      if (typeof fetched?.code === "string" && fetched.code.length > 0) {
        const changed = slot.code !== fetched.code;
        slot.code = fetched.code;
        slot.hash = fetched.hash;
        if (changed) notify(slot);
      }
      return slot.code;
    })
    .catch(() => {
      if (generation === cacheGeneration) {
        slot.pending = null;
      }
      return slot.code;
    });

  slot.pending = request;
  return request;
}

/**
 * Subscribes to the lazily fetched iframe runtime via `useSyncExternalStore`, kicking off the RPC
 * fetch when `callRpc` is supplied and triggering a single clean re-render once ready.
 */
export function useIframeRuntime(kind: IframeRuntimeKind, callRpc?: CallRpc): string {
  const runtime = useSyncExternalStore(SUBSCRIBERS[kind], SNAPSHOTS[kind], SNAPSHOTS[kind]);
  useEffect(() => {
    if (!callRpc || runtime) return;
    void ensureIframeRuntime(kind, callRpc);
  }, [kind, callRpc, runtime]);
  return runtime;
}

/** Clears in-memory and global chunk-text caches for both iframe runtimes (used on unload and in tests). */
export function disposeIframeRuntimeCache(): void {
  cacheGeneration += 1;
  for (const kind of ["desktop", "preview"] as const) {
    const slot = slots[kind];
    const manifest = manifestFor(kind);
    deleteCachedChunkText(manifest.name);
    if (slot.hash) deleteCachedChunkText(slot.hash);
    const hadCode = slot.code.length > 0;
    slot.code = "";
    slot.hash = null;
    slot.pending = null;
    if (hadCode) notify(slot);
  }
}
