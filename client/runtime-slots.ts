import type { Context } from "react";

/**
 * Single cross-chunk runtime state registry hosted on `globalThis`.
 *
 * Lazy client chunks (`ui`, `cockpit`, `dialogs`, `prompt`, `quick`, `design-*`) are evaluated
 * independently and may bundle duplicate copies of shared client modules. Centralizing mutable
 * cross-chunk slots here prevents Split-Brain singletons (detached React Contexts, duplicate
 * host invalidation coordinators, or competing Space dialog owners).
 */
export const RUNTIME_SLOTS_KEY = "__paseoProjectNotesRuntimeV1" as const;

const CLEANUPS_SYM = Symbol.for("paseo.projectNotes.runtimeCleanups.v1");
const WORKBENCH_CANCELERS_SYM = Symbol.for("paseo.projectNotes.workbenchCancelers.v1");

export interface SpaceDialogOwner {
  seq: number;
  token: symbol;
}

export type IframeRuntimeKind = "desktop" | "preview";

export interface IframeRuntimeSlot {
  code: string | null;
  hash: string | null;
  inflight: Promise<string> | null;
  listeners: Set<() => void>;
  generation: number;
  lastError: string | null;
}

export interface CanvasChunkRuntimeSlot {
  loaded: unknown | null;
  pending: Promise<unknown> | null;
  textHash: string | null;
  generation: number;
}

export interface PaseoProjectNotesRuntimeSlots {
  ownMutationRequestsByHost: Map<string, Map<string, number>>;
  sharedImperativeSubs: WeakMap<object, Map<string, unknown>>;
  hostCoordinators: WeakMap<object, Map<string, unknown>>;
  workbenchStoresByHost: Map<string, unknown>;
  workbenchContext: Context<unknown> | null;
  workbenchPendingFlushers: Set<() => void>;
  workbenchUnloadAttached: boolean;
  workspaceFooters: Map<string, symbol[]>;
  spaceDialogOwner: SpaceDialogOwner | null;
  ownerVersion: number;
  ownerListeners: Set<() => void>;
  iframeRuntimeSlots: Record<IframeRuntimeKind, IframeRuntimeSlot>;
  canvasChunkSlot: CanvasChunkRuntimeSlot;
  desktopModesChunkSlot: CanvasChunkRuntimeSlot;
  sharedModules: Map<string, unknown>;
}

interface RuntimeCleanupEntry {
  scope: string;
  fn: () => void;
}

interface RuntimeSlotsContainer extends PaseoProjectNotesRuntimeSlots {
  [CLEANUPS_SYM]: Map<symbol, RuntimeCleanupEntry>;
  [WORKBENCH_CANCELERS_SYM]: WeakMap<object, () => void>;
}

type GlobalWithRuntimeSlots = typeof globalThis & {
  [RUNTIME_SLOTS_KEY]?: RuntimeSlotsContainer;
};

function isValidIframeRuntimeSlot(candidate: unknown): candidate is IframeRuntimeSlot {
  if (!candidate || typeof candidate !== "object") return false;
  const slot = candidate as Partial<IframeRuntimeSlot>;
  return (slot.code === null || typeof slot.code === "string")
    && (slot.hash === null || typeof slot.hash === "string")
    && slot.listeners instanceof Set
    && typeof slot.generation === "number"
    && (slot.lastError === null || typeof slot.lastError === "string");
}

function isValidIframeRuntimeSlots(candidate: unknown): candidate is Record<IframeRuntimeKind, IframeRuntimeSlot> {
  if (!candidate || typeof candidate !== "object") return false;
  const slots = candidate as Partial<Record<IframeRuntimeKind, unknown>>;
  return isValidIframeRuntimeSlot(slots.desktop) && isValidIframeRuntimeSlot(slots.preview);
}

function isValidCanvasChunkSlot(candidate: unknown): candidate is CanvasChunkRuntimeSlot {
  if (!candidate || typeof candidate !== "object") return false;
  const slot = candidate as Partial<CanvasChunkRuntimeSlot>;
  return (slot.textHash === null || typeof slot.textHash === "string")
    && typeof slot.generation === "number"
    && "loaded" in slot
    && "pending" in slot;
}

function createIframeRuntimeSlot(): IframeRuntimeSlot {
  return {
    code: null,
    hash: null,
    inflight: null,
    listeners: new Set(),
    generation: 0,
    lastError: null,
  };
}

function createCanvasChunkSlot(): CanvasChunkRuntimeSlot {
  return {
    loaded: null,
    pending: null,
    textHash: null,
    generation: 0,
  };
}

function isValidContainer(candidate: unknown): candidate is RuntimeSlotsContainer {
  if (!candidate || typeof candidate !== "object") return false;
  const record = candidate as Partial<RuntimeSlotsContainer>;
  return record.ownMutationRequestsByHost instanceof Map
    && record.sharedImperativeSubs instanceof WeakMap
    && record.hostCoordinators instanceof WeakMap
    && record.workbenchStoresByHost instanceof Map
    && record.workbenchPendingFlushers instanceof Set
    && typeof record.workbenchUnloadAttached === "boolean"
    && record.workspaceFooters instanceof Map
    && record.ownerListeners instanceof Set
    && isValidIframeRuntimeSlots(record.iframeRuntimeSlots)
    && isValidCanvasChunkSlot(record.canvasChunkSlot)
    && isValidCanvasChunkSlot(record.desktopModesChunkSlot)
    && record.sharedModules instanceof Map
    && record[CLEANUPS_SYM] instanceof Map
    && record[WORKBENCH_CANCELERS_SYM] instanceof WeakMap;
}

function createRuntimeSlotsContainer(): RuntimeSlotsContainer {
  return {
    ownMutationRequestsByHost: new Map(),
    sharedImperativeSubs: new WeakMap(),
    hostCoordinators: new WeakMap(),
    workbenchStoresByHost: new Map(),
    workbenchContext: null,
    workbenchPendingFlushers: new Set(),
    workbenchUnloadAttached: false,
    workspaceFooters: new Map(),
    spaceDialogOwner: null,
    ownerVersion: 0,
    ownerListeners: new Set(),
    iframeRuntimeSlots: {
      desktop: createIframeRuntimeSlot(),
      preview: createIframeRuntimeSlot(),
    },
    canvasChunkSlot: createCanvasChunkSlot(),
    desktopModesChunkSlot: createCanvasChunkSlot(),
    sharedModules: new Map(),
    [CLEANUPS_SYM]: new Map(),
    [WORKBENCH_CANCELERS_SYM]: new WeakMap(),
  };
}

function peekContainer(): RuntimeSlotsContainer | null {
  const g = globalThis as GlobalWithRuntimeSlots;
  const existing = g[RUNTIME_SLOTS_KEY];
  return isValidContainer(existing) ? existing : null;
}

function getContainer(): RuntimeSlotsContainer {
  const g = globalThis as GlobalWithRuntimeSlots;
  const existing = g[RUNTIME_SLOTS_KEY];
  if (isValidContainer(existing)) return existing;
  const created = createRuntimeSlotsContainer();
  g[RUNTIME_SLOTS_KEY] = created;
  return created;
}

/** Returns the existing cross-chunk runtime slots without creating a new container (safe for teardown paths). */
export function peekRuntimeSlots(): PaseoProjectNotesRuntimeSlots | null {
  return peekContainer();
}

/** Returns (or lazily initializes) the single cross-chunk runtime slots container on `globalThis`. */
export function getRuntimeSlots(): PaseoProjectNotesRuntimeSlots {
  return getContainer();
}

/**
 * Registers a cross-chunk teardown hook (timer cancellation, imperative subscription unsubscribe, etc.)
 * inside the shared container. Returns an idempotent unregister callback that should be invoked on
 * normal unmount/release so active entries never accumulate.
 */
export function registerRuntimeCleanup(scope: string, fn: () => void): () => void {
  const container = getContainer();
  const id = Symbol(scope);
  container[CLEANUPS_SYM].set(id, { scope, fn });
  return () => {
    peekContainer()?.[CLEANUPS_SYM].delete(id);
  };
}

/** Runs and removes all registered runtime cleanups matching `scope` (or all scopes when omitted). */
export function runRuntimeCleanups(scope?: string): void {
  const container = peekContainer();
  if (!container) return;
  const cleanups = container[CLEANUPS_SYM];
  const entries = [...cleanups.entries()];
  for (const [id, entry] of entries) {
    if (scope !== undefined && entry.scope !== scope) continue;
    cleanups.delete(id);
    try {
      entry.fn();
    } catch {
      // Teardown errors must not prevent sibling timers/subscriptions from releasing.
    }
  }
}

/** Associates a workbench store instance with its persist-timer canceler across chunk boundaries. */
export function registerWorkbenchStoreCanceler(store: object, cancel: () => void): void {
  getContainer()[WORKBENCH_CANCELERS_SYM].set(store, cancel);
}

/** Cancels any pending debounced persistence timer for a workbench store across chunk boundaries. */
export function cancelWorkbenchStorePersist(store: object): void {
  const cancel = peekContainer()?.[WORKBENCH_CANCELERS_SYM].get(store);
  if (!cancel) return;
  try {
    cancel();
  } catch {
    // Ignore persist-canceler errors during cache reset or unload.
  }
}

/**
 * Releases all cross-chunk runtime slots, clears Maps/Sets, runs any unreleased timers/subscriptions,
 * resets `spaceDialogOwner` and `workbenchContext`, and removes the global container on plugin unload.
 */
export function disposeRuntimeSlots(): void {
  const container = peekContainer();
  if (!container) return;

  runRuntimeCleanups();

  for (const store of container.workbenchStoresByHost.values()) {
    if (store && typeof store === "object") {
      cancelWorkbenchStorePersist(store);
    }
  }

  container.ownMutationRequestsByHost.clear();
  container.sharedImperativeSubs = new WeakMap();
  container.hostCoordinators = new WeakMap();
  container.workbenchStoresByHost.clear();
  container.workbenchContext = null;
  container.workbenchPendingFlushers.clear();
  container.workbenchUnloadAttached = false;
  container.workspaceFooters.clear();
  container.spaceDialogOwner = null;
  container.ownerVersion = 0;
  container.ownerListeners.clear();

  for (const kind of ["desktop", "preview"] as const) {
    const slot = container.iframeRuntimeSlots[kind];
    slot.generation += 1;
    const hadCode = typeof slot.code === "string" && slot.code.length > 0;
    slot.code = null;
    slot.hash = null;
    slot.inflight = null;
    slot.lastError = null;
    const listeners = [...slot.listeners];
    slot.listeners.clear();
    if (hadCode) {
      for (const listener of listeners) {
        try {
          listener();
        } catch {
          // Ignore subscriber errors during unload.
        }
      }
    }
  }

  container.canvasChunkSlot.generation += 1;
  container.canvasChunkSlot.loaded = null;
  container.canvasChunkSlot.pending = null;
  container.canvasChunkSlot.textHash = null;

  container.desktopModesChunkSlot.generation += 1;
  container.desktopModesChunkSlot.loaded = null;
  container.desktopModesChunkSlot.pending = null;
  container.desktopModesChunkSlot.textHash = null;

  container.sharedModules.clear();

  container[CLEANUPS_SYM].clear();
  container[WORKBENCH_CANCELERS_SYM] = new WeakMap();

  const g = globalThis as GlobalWithRuntimeSlots;
  delete g[RUNTIME_SLOTS_KEY];
}
