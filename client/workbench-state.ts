import { createContext, createElement, useCallback, useContext, useMemo, useRef, useSyncExternalStore, type Context, type ReactNode } from "react";
import type { BoardItem, NoteKind } from "../shared/schema";
import { subscribeStorageUnload } from "./platform/storage";
import { readPref, writePref } from "./prefs";
import {
  cancelWorkbenchStorePersist,
  getRuntimeSlots,
  peekRuntimeSlots,
  registerRuntimeCleanup,
  registerWorkbenchStoreCanceler,
} from "./runtime-slots";

export type WorkbenchView = "tree" | "board" | "inbox" | "designs" | "spaces";
export type WorkbenchBoardLayout = "kanban" | "list";
export type WorkbenchWorkType = NonNullable<BoardItem["workType"]>;

/** Single source of truth for per-host workbench state: persistent view/filters plus ephemeral session state. */
export interface WorkbenchState {
  view: WorkbenchView;
  poolId: string | null;
  needsOnly: boolean;
  workType: WorkbenchWorkType | null;
  priority: "high" | null;
  boardLayout: WorkbenchBoardLayout;
  boardFlatMode: boolean;
  treeIncludeInbox: boolean;
  treeGroupByPool: boolean;
  treeCollapsedIds: string[];
  treeCollapsedGroupIds: string[];
  /** `null` follows viewport (`!compact`); explicit `true`/`false` persists the user's toggle across reloads. */
  filterBarOpen: boolean | null;
  /** Session-only search query (never persisted to storage). */
  search: string;
  /** Session-only trash visibility toggle (never persisted to storage). */
  includeTrash: boolean;
  /** Session-only note kind filter (never persisted to storage). */
  kind: NoteKind | "all";
}

type PersistedWorkbenchState = Omit<WorkbenchState, "search" | "includeTrash" | "kind">;

export const WORKBENCH_STORAGE_PREFIX = "paseo-project-notes.workbench.v2.";
export const MAX_COLLAPSED_NODE_IDS = 200;
export const MAX_COLLAPSED_GROUP_IDS = 60;

export const DEFAULT_WORKBENCH_STATE: Readonly<WorkbenchState> = {
  view: "board",
  poolId: null,
  needsOnly: false,
  workType: null,
  priority: null,
  boardLayout: "kanban",
  boardFlatMode: false,
  treeIncludeInbox: false,
  treeGroupByPool: true,
  treeCollapsedIds: [],
  treeCollapsedGroupIds: [],
  filterBarOpen: null,
  search: "",
  includeTrash: false,
  kind: "all",
};

export function defaultWorkbenchState(): WorkbenchState {
  return {
    ...DEFAULT_WORKBENCH_STATE,
    treeCollapsedIds: [],
    treeCollapsedGroupIds: [],
  };
}

export function workbenchStorageKey(hostId: string): string {
  return `${WORKBENCH_STORAGE_PREFIX}${hostId || "default"}`;
}

/** Maps URL/screen params (including legacy `"task"`, `"idea"`, `"design"`, `"global"`, `"cockpit"`) to one of the 5 workbench views. */
export function normalizeWorkbenchView(raw?: string | null): WorkbenchView | null {
  switch (raw) {
    case "tree":
      return "tree";
    case "board":
    case "task":
      return "board";
    case "inbox":
    case "idea":
      return "inbox";
    case "design":
    case "designs":
      return "designs";
    case "spaces":
    case "global":
    case "cockpit":
      return "spaces";
    default:
      return null;
  }
}

function capUniqueIds(ids: readonly unknown[], limit: number): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of ids) {
    if (typeof raw !== "string" || !raw || seen.has(raw)) continue;
    seen.add(raw);
    out.push(raw);
  }
  return out.length > limit ? out.slice(out.length - limit) : out;
}

function sanitizeWorkbenchState(raw: unknown): Partial<PersistedWorkbenchState> {
  if (typeof raw !== "object" || raw === null) return {};
  const record = raw as Record<string, unknown>;
  const next: Partial<PersistedWorkbenchState> = {};
  const view = typeof record.view === "string" ? normalizeWorkbenchView(record.view) : null;
  if (view) next.view = view;
  if (record.poolId === null || typeof record.poolId === "string") next.poolId = record.poolId;
  if (typeof record.needsOnly === "boolean") next.needsOnly = record.needsOnly;
  if (record.workType === null || record.workType === "requirement" || record.workType === "bug" || record.workType === "chore") {
    next.workType = record.workType;
  }
  if (record.priority === null || record.priority === "high") next.priority = record.priority;
  if (record.boardLayout === "kanban" || record.boardLayout === "list") next.boardLayout = record.boardLayout;
  if (typeof record.boardFlatMode === "boolean") next.boardFlatMode = record.boardFlatMode;
  if (typeof record.treeIncludeInbox === "boolean") next.treeIncludeInbox = record.treeIncludeInbox;
  if (typeof record.treeGroupByPool === "boolean") next.treeGroupByPool = record.treeGroupByPool;
  if (Array.isArray(record.treeCollapsedIds)) next.treeCollapsedIds = capUniqueIds(record.treeCollapsedIds, MAX_COLLAPSED_NODE_IDS);
  if (Array.isArray(record.treeCollapsedGroupIds)) next.treeCollapsedGroupIds = capUniqueIds(record.treeCollapsedGroupIds, MAX_COLLAPSED_GROUP_IDS);
  if (record.filterBarOpen === null || typeof record.filterBarOpen === "boolean") next.filterBarOpen = record.filterBarOpen;
  return next;
}

/** One-time read migration from legacy v1 keys (`project-notes.workbench.<hostId>`, `project-notes.view.<hostId>`). */
function readLegacyFallback(hostId: string): Partial<PersistedWorkbenchState> {
  const out: Partial<PersistedWorkbenchState> = {};
  try {
    const rawView = readPref(`project-notes.view.${hostId}`).value;
    if (rawView) {
      const parsed = JSON.parse(rawView) as { selection?: { kind?: string; poolId?: string }; boardLayout?: unknown; filterBarOpen?: unknown };
      if (typeof parsed.boardLayout === "boolean") out.boardLayout = parsed.boardLayout ? "kanban" : "list";
      if (typeof parsed.filterBarOpen === "boolean") out.filterBarOpen = parsed.filterBarOpen;
      if (parsed.selection?.kind === "pool" && typeof parsed.selection.poolId === "string") out.poolId = parsed.selection.poolId;
      else if (parsed.selection?.kind === "needs") out.needsOnly = true;
      else if (parsed.selection?.kind === "bugs") out.workType = "bug";
    }
  } catch { /* ignore corrupted legacy pref */ }
  try {
    const rawBench = readPref(`project-notes.workbench.${hostId}`).value;
    if (rawBench) {
      const parsed = JSON.parse(rawBench) as { view?: unknown; flatMode?: unknown; treeIncludeInbox?: unknown };
      const view = typeof parsed.view === "string" ? normalizeWorkbenchView(parsed.view) : null;
      if (view) out.view = view;
      if (typeof parsed.flatMode === "boolean") out.boardFlatMode = parsed.flatMode;
      if (typeof parsed.treeIncludeInbox === "boolean") out.treeIncludeInbox = parsed.treeIncludeInbox;
    }
  } catch { /* ignore corrupted legacy pref */ }
  return out;
}

function readPersistedWorkbench(hostId: string): WorkbenchState {
  const base = defaultWorkbenchState();
  try {
    const raw = readPref(workbenchStorageKey(hostId)).value;
    if (raw) return { ...base, ...sanitizeWorkbenchState(JSON.parse(raw)) };
  } catch { /* fallback to legacy/default */ }
  return { ...base, ...readLegacyFallback(hostId) };
}

function toPersistedSnapshot(state: WorkbenchState): PersistedWorkbenchState {
  return {
    view: state.view,
    poolId: state.poolId,
    needsOnly: state.needsOnly,
    workType: state.workType,
    priority: state.priority,
    boardLayout: state.boardLayout,
    boardFlatMode: state.boardFlatMode,
    treeIncludeInbox: state.treeIncludeInbox,
    treeGroupByPool: state.treeGroupByPool,
    treeCollapsedIds: state.treeCollapsedIds,
    treeCollapsedGroupIds: state.treeCollapsedGroupIds,
    filterBarOpen: state.filterBarOpen,
  };
}

const PERSIST_DEBOUNCE_MS = 150;

function flushAllPendingPersists(): void {
  const flushers = peekRuntimeSlots()?.workbenchPendingFlushers;
  if (!flushers) return;
  for (const flush of [...flushers]) flush();
}

function ensureUnloadListeners(): void {
  const slots = getRuntimeSlots();
  if (slots.workbenchUnloadAttached) return;
  slots.workbenchUnloadAttached = true;
  const unsub = subscribeStorageUnload(flushAllPendingPersists);
  registerRuntimeCleanup("workbench:unload", () => {
    unsub();
    const current = peekRuntimeSlots();
    if (current) {
      current.workbenchUnloadAttached = false;
      current.workbenchPendingFlushers.clear();
    }
  });
}

function persistWorkbench(hostId: string, state: WorkbenchState): string | null {
  try {
    const serialized = JSON.stringify(toPersistedSnapshot(state));
    writePref(workbenchStorageKey(hostId), serialized);
    return serialized;
  } catch {
    /* storage unavailable: in-memory copy remains authoritative for this session */
    return null;
  }
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function samePersistedState(a: WorkbenchState, b: WorkbenchState): boolean {
  return a.view === b.view
    && a.poolId === b.poolId
    && a.needsOnly === b.needsOnly
    && a.workType === b.workType
    && a.priority === b.priority
    && a.boardLayout === b.boardLayout
    && a.boardFlatMode === b.boardFlatMode
    && a.treeIncludeInbox === b.treeIncludeInbox
    && a.treeGroupByPool === b.treeGroupByPool
    && a.filterBarOpen === b.filterBarOpen
    && sameStringArray(a.treeCollapsedIds, b.treeCollapsedIds)
    && sameStringArray(a.treeCollapsedGroupIds, b.treeCollapsedGroupIds);
}

function sameWorkbenchState(a: WorkbenchState, b: WorkbenchState): boolean {
  return samePersistedState(a, b)
    && a.search === b.search
    && a.includeTrash === b.includeTrash
    && a.kind === b.kind;
}

export interface WorkbenchStateStore {
  readonly hostId: string;
  readonly lastPersistedRaw: () => string | null;
  getState(): WorkbenchState;
  subscribe(listener: () => void): () => void;
  patch(partial: Partial<WorkbenchState>): void;
  switchView(view: WorkbenchView): void;
  setSearch(value: string): void;
  resetFilters(): void;
  toggleCollapsedNode(id: string): void;
  setCollapsedNodes(ids: readonly string[]): void;
  toggleCollapsedGroup(groupId: string): void;
  setCollapsedGroups(ids: readonly string[]): void;
  reset(): void;
}

export interface CreateWorkbenchStoreOptions {
  /** Set false for pure in-memory session stores. Defaults to true. */
  persist?: boolean;
}

export function createWorkbenchStore(
  hostId: string,
  initial?: Partial<WorkbenchState>,
  options?: CreateWorkbenchStoreOptions,
): WorkbenchStateStore {
  const persist = options?.persist !== false;
  const key = hostId || "default";
  let lastRaw: string | null = persist ? readPref(workbenchStorageKey(key)).value : null;
  let state: WorkbenchState = initial
    ? {
        ...defaultWorkbenchState(),
        ...initial,
        treeCollapsedIds: capUniqueIds(initial.treeCollapsedIds ?? [], MAX_COLLAPSED_NODE_IDS),
        treeCollapsedGroupIds: capUniqueIds(initial.treeCollapsedGroupIds ?? [], MAX_COLLAPSED_GROUP_IDS),
      }
    : persist
      ? readPersistedWorkbench(key)
      : defaultWorkbenchState();
  const listeners = new Set<() => void>();
  let persistTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingPersist = false;
  let unregisterPersistCleanup: (() => void) | null = null;

  const clearPersistCleanup = () => {
    if (unregisterPersistCleanup) {
      const unregister = unregisterPersistCleanup;
      unregisterPersistCleanup = null;
      unregister();
    }
  };

  const flushPersist = () => {
    if (persistTimer !== null) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
    peekRuntimeSlots()?.workbenchPendingFlushers.delete(flushPersist);
    clearPersistCleanup();
    if (!pendingPersist) return;
    pendingPersist = false;
    const serialized = persistWorkbench(key, state);
    if (serialized !== null) lastRaw = serialized;
  };

  const cancelPersist = () => {
    if (persistTimer !== null) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
    pendingPersist = false;
    peekRuntimeSlots()?.workbenchPendingFlushers.delete(flushPersist);
    clearPersistCleanup();
  };

  const schedulePersist = () => {
    pendingPersist = true;
    ensureUnloadListeners();
    getRuntimeSlots().workbenchPendingFlushers.add(flushPersist);
    if (!unregisterPersistCleanup) {
      unregisterPersistCleanup = registerRuntimeCleanup("workbench:persist", cancelPersist);
    }
    if (persistTimer !== null) clearTimeout(persistTimer);
    persistTimer = setTimeout(flushPersist, PERSIST_DEBOUNCE_MS);
  };

  const commit = (next: WorkbenchState) => {
    const normalized: WorkbenchState = {
      ...next,
      treeCollapsedIds: capUniqueIds(next.treeCollapsedIds, MAX_COLLAPSED_NODE_IDS),
      treeCollapsedGroupIds: capUniqueIds(next.treeCollapsedGroupIds, MAX_COLLAPSED_GROUP_IDS),
    };
    if (sameWorkbenchState(state, normalized)) return;
    const persistedChanged = persist && !samePersistedState(state, normalized);
    state = normalized;
    if (persistedChanged) schedulePersist();
    for (const listener of listeners) listener();
  };

  const store: WorkbenchStateStore = {
    hostId: key,
    lastPersistedRaw: () => lastRaw,
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    patch(partial) {
      commit({ ...state, ...partial });
    },
    switchView(view) {
      // Strictly preserves poolId, needsOnly, workType, priority, layout, and tree collapsed state.
      commit({ ...state, view });
    },
    setSearch(value) {
      commit({ ...state, search: value });
    },
    resetFilters() {
      commit({ ...state, poolId: null, needsOnly: false, workType: null, priority: null, includeTrash: false, kind: "all" });
    },
    toggleCollapsedNode(id) {
      if (!id) return;
      const exists = state.treeCollapsedIds.includes(id);
      const next = exists
        ? state.treeCollapsedIds.filter(entry => entry !== id)
        : [...state.treeCollapsedIds, id];
      commit({ ...state, treeCollapsedIds: next });
    },
    setCollapsedNodes(ids) {
      commit({ ...state, treeCollapsedIds: [...ids] });
    },
    toggleCollapsedGroup(groupId) {
      if (!groupId) return;
      const exists = state.treeCollapsedGroupIds.includes(groupId);
      const next = exists
        ? state.treeCollapsedGroupIds.filter(entry => entry !== groupId)
        : [...state.treeCollapsedGroupIds, groupId];
      commit({ ...state, treeCollapsedGroupIds: next });
    },
    setCollapsedGroups(ids) {
      commit({ ...state, treeCollapsedGroupIds: [...ids] });
    },
    reset() {
      commit(defaultWorkbenchState());
    },
  };
  registerWorkbenchStoreCanceler(store, cancelPersist);
  return store;
}

function getWorkbenchStoresByHost(): Map<string, WorkbenchStateStore> {
  return getRuntimeSlots().workbenchStoresByHost as unknown as Map<string, WorkbenchStateStore>;
}

/** Returns the singleton persisted `WorkbenchStateStore` for `hostId` (re-reads storage if cleared/replaced externally). */
export function getWorkbenchStore(hostId: string): WorkbenchStateStore {
  const key = hostId || "default";
  const storesByHost = getWorkbenchStoresByHost();
  let store = storesByHost.get(key);
  const currentRaw = readPref(workbenchStorageKey(key)).value;
  if (!store || store.lastPersistedRaw() !== currentRaw) {
    if (store) cancelWorkbenchStorePersist(store);
    store = createWorkbenchStore(key);
    storesByHost.set(key, store);
  }
  return store;
}

/** Clears cached host stores (useful for test isolation). */
export function clearWorkbenchStoreCache(hostId?: string): void {
  const slots = peekRuntimeSlots();
  const storesByHost = slots
    ? (slots.workbenchStoresByHost as unknown as Map<string, WorkbenchStateStore>)
    : null;
  if (hostId !== undefined) {
    const key = hostId || "default";
    const existing = storesByHost?.get(key);
    if (existing) cancelWorkbenchStorePersist(existing);
    storesByHost?.delete(key);
    writePref(workbenchStorageKey(key), "");
    return;
  }
  if (storesByHost) {
    for (const [key, existing] of storesByHost.entries()) {
      cancelWorkbenchStorePersist(existing);
      writePref(workbenchStorageKey(key), "");
    }
    storesByHost.clear();
  }
}

function getWorkbenchContext(): Context<WorkbenchStateStore | null> {
  const slots = getRuntimeSlots();
  if (!slots.workbenchContext) {
    slots.workbenchContext = createContext<WorkbenchStateStore | null>(null) as unknown as Context<unknown>;
  }
  return slots.workbenchContext as unknown as Context<WorkbenchStateStore | null>;
}

/** Reads the nearest `WorkbenchStateProvider` store when present, without creating a singleton store. */
export function useOptionalWorkbenchStore(): WorkbenchStateStore | null {
  return useContext(getWorkbenchContext());
}

export function WorkbenchStateProvider({ hostId, store, children }: { hostId?: string; store?: WorkbenchStateStore; children: ReactNode }) {
  const value = useMemo(() => store ?? getWorkbenchStore(hostId ?? "default"), [store, hostId]);
  const WorkbenchContext = getWorkbenchContext();
  return createElement(WorkbenchContext.Provider, { value }, children);
}

/** Resolves the active `WorkbenchStateStore` for `hostId` without subscribing to state changes. */
export function useWorkbenchStore(hostId: string): WorkbenchStateStore {
  const provided = useContext(getWorkbenchContext());
  return useMemo(
    () => (provided && (!hostId || provided.hostId === hostId) ? provided : getWorkbenchStore(hostId)),
    [provided, hostId],
  );
}

/** Returns referentially stable workbench store actions without subscribing to state updates. */
export function useWorkbenchActions(hostId: string) {
  const store = useWorkbenchStore(hostId);
  const patch = useCallback((partial: Partial<WorkbenchState>) => store.patch(partial), [store]);
  const switchView = useCallback((view: WorkbenchView) => store.switchView(view), [store]);
  const setSearch = useCallback((value: string) => store.setSearch(value), [store]);
  const resetFilters = useCallback(() => store.resetFilters(), [store]);
  const toggleCollapsedNode = useCallback((id: string) => store.toggleCollapsedNode(id), [store]);
  const setCollapsedNodes = useCallback((ids: readonly string[]) => store.setCollapsedNodes(ids), [store]);
  const toggleCollapsedGroup = useCallback((groupId: string) => store.toggleCollapsedGroup(groupId), [store]);
  const setCollapsedGroups = useCallback((ids: readonly string[]) => store.setCollapsedGroups(ids), [store]);
  return useMemo(() => ({
    store,
    patch,
    switchView,
    setSearch,
    resetFilters,
    toggleCollapsedNode,
    setCollapsedNodes,
    toggleCollapsedGroup,
    setCollapsedGroups,
  }), [store, patch, switchView, setSearch, resetFilters, toggleCollapsedNode, setCollapsedNodes, toggleCollapsedGroup, setCollapsedGroups]);
}

/** Subscribes to a fine-grained slice of `WorkbenchState`, preventing unrelated fields (like `search`) from causing re-renders. */
export function useWorkbenchSelector<T>(
  hostId: string,
  selector: (state: WorkbenchState) => T,
  equalityFn: (a: T, b: T) => boolean = Object.is,
): T {
  const store = useWorkbenchStore(hostId);
  const selectorRef = useRef(selector);
  selectorRef.current = selector;
  const equalityRef = useRef(equalityFn);
  equalityRef.current = equalityFn;
  const cacheRef = useRef<{ has: boolean; state: WorkbenchState | null; value: T }>({
    has: false,
    state: null,
    value: undefined as T,
  });
  const getSnapshot = useCallback(() => {
    const nextState = store.getState();
    const cache = cacheRef.current;
    if (cache.has && cache.state === nextState) return cache.value;
    const nextValue = selectorRef.current(nextState);
    if (cache.has && equalityRef.current(cache.value, nextValue)) {
      cache.state = nextState;
      return cache.value;
    }
    cache.has = true;
    cache.state = nextState;
    cache.value = nextValue;
    return nextValue;
  }, [store]);
  return useSyncExternalStore(store.subscribe, getSnapshot, getSnapshot);
}

export function useWorkbenchState(hostId: string) {
  const actions = useWorkbenchActions(hostId);
  const state = useSyncExternalStore(actions.store.subscribe, actions.store.getState, actions.store.getState);
  return useMemo(() => ({
    state,
    ...actions,
  }), [state, actions]);
}
