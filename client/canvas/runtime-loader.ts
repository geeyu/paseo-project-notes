import { useEffect, useSyncExternalStore } from "react";
import type { ClientChunkManifest } from "../../shared/client-chunk";
import { IFRAME_DESKTOP_CHUNK } from "../../shared/generated/iframe-desktop-chunk-manifest";
import { IFRAME_PREVIEW_CHUNK } from "../../shared/generated/iframe-preview-chunk-manifest";
import { getClientChunk } from "../../shared/ui-chunk";
import { deleteCachedChunkText, fetchChunkText } from "../chunk-runtime";
import {
  getRuntimeSlots,
  peekRuntimeSlots,
  registerRuntimeCleanup,
  runRuntimeCleanups,
  type IframeRuntimeKind,
  type IframeRuntimeSlot,
} from "../runtime-slots";
import type { CallRpc } from "./types";

export type { IframeRuntimeKind };

/** Exponential backoff retry delays (ms) for transient RPC/network failures in `useIframeRuntime`. */
export const IFRAME_RUNTIME_RETRY_DELAYS_MS = [300, 900, 2400] as const;

function manifestFor(kind: IframeRuntimeKind): ClientChunkManifest {
  return kind === "desktop" ? IFRAME_DESKTOP_CHUNK : IFRAME_PREVIEW_CHUNK;
}

function notify(slot: IframeRuntimeSlot): void {
  for (const listener of [...slot.listeners]) {
    try {
      listener();
    } catch {
      /* ignore subscriber errors */
    }
  }
}

function subscribe(kind: IframeRuntimeKind, listener: () => void): () => void {
  const slot = getRuntimeSlots().iframeRuntimeSlots[kind];
  slot.listeners.add(listener);
  return () => {
    slot.listeners.delete(listener);
    peekRuntimeSlots()?.iframeRuntimeSlots[kind].listeners.delete(listener);
  };
}

const SUBSCRIBERS: Record<IframeRuntimeKind, (listener: () => void) => () => void> = {
  desktop: (listener) => subscribe("desktop", listener),
  preview: (listener) => subscribe("preview", listener),
};

const SNAPSHOTS: Record<IframeRuntimeKind, () => string> = {
  desktop: () => getCachedIframeRuntime("desktop"),
  preview: () => getCachedIframeRuntime("preview"),
};

/**
 * Returns the cached browser IIFE source for the requested iframe runtime when its stored hash
 * strictly matches the active chunk manifest, or `""` before it loads (or after hash drift).
 */
export function getCachedIframeRuntime(kind: IframeRuntimeKind): string {
  const slot = peekRuntimeSlots()?.iframeRuntimeSlots[kind];
  if (!slot || !slot.code) return "";
  const manifest = manifestFor(kind);
  return slot.hash === manifest.hash ? slot.code : "";
}

/** Returns the last fetch error message recorded for `kind`, or `null` when healthy/idle. */
export function getIframeRuntimeError(kind: IframeRuntimeKind): string | null {
  return peekRuntimeSlots()?.iframeRuntimeSlots[kind]?.lastError ?? null;
}

/**
 * Fetches the requested iframe runtime chunk once via `getClientChunk` (reusing `fetchChunkText` hash
 * validation and global text caching), deduplicating concurrent calls across chunks via `runtime-slots.ts`.
 * Stale cached hashes are invalidated automatically; transient failures clear `slot.inflight` and resolve
 * to `""` so callers can safely retry.
 */
export function ensureIframeRuntime(kind: IframeRuntimeKind, callRpc: CallRpc): Promise<string> {
  const slot = getRuntimeSlots().iframeRuntimeSlots[kind];
  const manifest = manifestFor(kind);

  if (slot.code && slot.hash === manifest.hash) {
    return Promise.resolve(slot.code);
  }

  // Hash drifted (hot reload / manifest upgrade): invalidate stale cached source before refetching.
  if (slot.code && slot.hash !== manifest.hash) {
    if (slot.hash) deleteCachedChunkText(slot.hash);
    deleteCachedChunkText(manifest.name);
    slot.generation += 1;
    slot.code = null;
    slot.hash = null;
    slot.inflight = null;
    slot.lastError = null;
    notify(slot);
  }

  if (slot.inflight) return slot.inflight;

  const generation = slot.generation;
  const request = fetchChunkText(
    callRpc,
    getClientChunk,
    manifest,
    () => new Error(`Iframe runtime chunk mismatch: ${manifest.name}`),
  )
    .then((fetched) => {
      if (peekRuntimeSlots()?.iframeRuntimeSlots[kind] !== slot || generation !== slot.generation) {
        return "";
      }
      slot.inflight = null;
      if (typeof fetched?.code === "string" && fetched.code.length > 0 && fetched.hash === manifest.hash) {
        const changed = slot.code !== fetched.code || slot.hash !== fetched.hash;
        slot.code = fetched.code;
        slot.hash = fetched.hash;
        slot.lastError = null;
        registerRuntimeCleanup(`iframe-runtime:text:${kind}`, () => {
          deleteCachedChunkText(manifest.name);
          deleteCachedChunkText(fetched.hash);
        });
        if (changed) notify(slot);
        return slot.code;
      }
      deleteCachedChunkText(manifest.name);
      if (fetched?.hash) deleteCachedChunkText(fetched.hash);
      slot.lastError = `Iframe runtime chunk mismatch: ${manifest.name}`;
      return "";
    })
    .catch((error: unknown) => {
      if (peekRuntimeSlots()?.iframeRuntimeSlots[kind] === slot && generation === slot.generation) {
        slot.inflight = null;
        slot.lastError = error instanceof Error ? error.message : String(error);
      }
      return "";
    });

  slot.inflight = request;
  return request;
}

/** Clears any prior error state and re-triggers `ensureIframeRuntime` for `kind`. */
export function retryIframeRuntime(kind: IframeRuntimeKind, callRpc: CallRpc): Promise<string> {
  const slot = peekRuntimeSlots()?.iframeRuntimeSlots[kind];
  if (slot && !slot.inflight) {
    slot.lastError = null;
  }
  return ensureIframeRuntime(kind, callRpc);
}

/**
 * Subscribes to the lazily fetched iframe runtime via `useSyncExternalStore`, kicking off the RPC
 * fetch when `callRpc` is supplied, automatically retrying transient failures with bounded exponential
 * backoff (`300ms / 900ms / 2400ms`), and cancelling any pending retry timer on unmount or unload.
 */
export function useIframeRuntime(kind: IframeRuntimeKind, callRpc?: CallRpc): string {
  const runtime = useSyncExternalStore(SUBSCRIBERS[kind], SNAPSHOTS[kind], SNAPSHOTS[kind]);
  useEffect(() => {
    if (!callRpc || runtime) return;
    let cancelled = false;
    let attempt = 0;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let unregisterRetryCleanup: (() => void) | null = null;

    const clearPendingRetry = () => {
      if (retryTimer !== null) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      if (unregisterRetryCleanup) {
        const unregister = unregisterRetryCleanup;
        unregisterRetryCleanup = null;
        unregister();
      }
    };

    const run = () => {
      void ensureIframeRuntime(kind, callRpc).then((code) => {
        if (cancelled || code) return;
        if (attempt >= IFRAME_RUNTIME_RETRY_DELAYS_MS.length) return;
        const delay = IFRAME_RUNTIME_RETRY_DELAYS_MS[attempt]!;
        attempt += 1;
        clearPendingRetry();
        retryTimer = setTimeout(() => {
          retryTimer = null;
          if (unregisterRetryCleanup) {
            const unregister = unregisterRetryCleanup;
            unregisterRetryCleanup = null;
            unregister();
          }
          if (!cancelled) run();
        }, delay);
        unregisterRetryCleanup = registerRuntimeCleanup(`iframe-runtime:retry:${kind}`, () => {
          cancelled = true;
          if (retryTimer !== null) {
            clearTimeout(retryTimer);
            retryTimer = null;
          }
          unregisterRetryCleanup = null;
        });
      });
    };

    run();
    return () => {
      cancelled = true;
      clearPendingRetry();
    };
  }, [kind, callRpc, runtime]);
  return runtime;
}

/** Clears shared `runtime-slots` iframe runtime caches and global chunk-text caches (used on unload and in tests). */
export function disposeIframeRuntimeCache(): void {
  const slots = peekRuntimeSlots()?.iframeRuntimeSlots ?? null;
  for (const kind of ["desktop", "preview"] as const) {
    const manifest = manifestFor(kind);
    runRuntimeCleanups(`iframe-runtime:retry:${kind}`);
    runRuntimeCleanups(`iframe-runtime:text:${kind}`);
    deleteCachedChunkText(manifest.name);
    if (!slots) continue;
    const slot = slots[kind];
    slot.generation += 1;
    if (slot.hash) deleteCachedChunkText(slot.hash);
    const hadCode = typeof slot.code === "string" && slot.code.length > 0;
    slot.code = null;
    slot.hash = null;
    slot.inflight = null;
    slot.lastError = null;
    if (hadCode) notify(slot);
  }
}
