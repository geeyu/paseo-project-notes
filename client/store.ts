import { createContext, createElement, useCallback, useContext, useMemo, useSyncExternalStore, type ReactNode } from "react";
import { workTypeOf } from "../shared/organize";
import type { BoardItem, NoteKind } from "../shared/schema";
import type { WorkflowConfig } from "../shared/workflows";
import {
  createWorkbenchStore,
  type WorkbenchState,
  type WorkbenchStateStore,
} from "./workbench-state";

/** The one shared filter state of the board, list and search results. */
export interface NotesFilters {
  kind: NoteKind | "all";
  poolId: string | null;
  workType: WorkType | "all";
  priority: "all" | "high";
  includeTrash: boolean;
}

export const DEFAULT_NOTES_FILTERS: Readonly<NotesFilters> = {
  kind: "all", poolId: null, workType: "all", priority: "all", includeTrash: false,
};

/** A task's work type; kept here so pure filter helpers need no React Native imports. */
export type WorkType = NonNullable<BoardItem["workType"]>;
export const defaultNotesFilters = (): NotesFilters => ({ ...DEFAULT_NOTES_FILTERS });

/** Legacy key constant retained for compatibility; persistent filter state now lives solely in `workbench-state.ts`. */
export const NOTES_FILTERS_STORAGE_KEY = "project-notes.filters";

/** Page states a task card and the page list show: launch phases and the server's live workspace states. */
export type PagePillState = "running" | "queued" | "waiting" | "check" | "failed" | "rejected" | "idle" | "done" | "archived" | "other";
export type PagePillTone = "info" | "warning" | "danger" | "success" | "neutral";

export const PAGE_PILL_TONES: Readonly<Record<PagePillState, PagePillTone>> = {
  running: "info", queued: "warning", waiting: "warning", check: "warning",
  failed: "danger", rejected: "danger", idle: "neutral", done: "success", archived: "neutral", other: "neutral",
};

/** Maps a launch phase or a live workspace status onto the pill's visual state. */
export function pagePillState(status: string): PagePillState {
  switch (status) {
    case "running":
    case "starting":
    case "launching":
    case "initializing":
      return "running";
    case "queued":
      return "queued";
    case "waiting":
    case "needs":
    case "needs_input":
      return "waiting";
    case "check":
    case "uncertain":
    case "attention":
      return "check";
    case "failed":
    case "error":
      return "failed";
    case "rejected":
      return "rejected";
    case "idle":
      return "idle";
    case "done":
    case "unread":
    case "completed":
      return "done";
    case "ended":
    case "archived":
    case "closed":
      return "archived";
    default:
      return "other";
  }
}

export interface FilterMatchOptions {
  /** The note's pool on the board; defaults to its pool or the board it lives in. */
  poolId?: string | null;
}

/** Pure filter match shared by the board, list and search results. */
export function matchesFilters(item: BoardItem, filters: NotesFilters, options: FilterMatchOptions = {}): boolean {
  if (!filters.includeTrash && item.deletedAt !== null) return false;
  if (filters.kind !== "all" && item.kind !== filters.kind) return false;
  if (filters.workType !== "all" && (item.kind !== "task" || workTypeOf(item) !== filters.workType)) return false;
  if (filters.priority === "high" && item.priority !== "high") return false;
  if (filters.poolId !== null) {
    const pool = options.poolId !== undefined ? options.poolId : item.poolId ?? item.projectId;
    if (pool !== filters.poolId) return false;
  }
  return true;
}

export function hasActiveFilters(filters: NotesFilters): boolean {
  return filters.kind !== "all" || filters.poolId !== null || filters.workType !== "all"
    || filters.priority !== "all" || filters.includeTrash;
}

interface NotesUiState { filters: NotesFilters; search: string }
export interface NotesUiStore {
  getState(): NotesUiState;
  subscribe(listener: () => void): () => void;
  setFilters(patch: Partial<NotesFilters>): void;
  clearFilters(): void;
  setSearch(value: string): void;
}

function projectNotesUiState(wb: WorkbenchState): NotesUiState {
  return {
    filters: {
      kind: wb.kind,
      poolId: wb.poolId,
      workType: wb.workType ?? "all",
      priority: wb.priority ?? "all",
      includeTrash: wb.includeTrash,
    },
    search: wb.search,
  };
}

/**
 * Thin `NotesUiStore` adapter backed by the unified `WorkbenchStateStore` engine in `client/workbench-state.ts`.
 * When called without an explicit backing store, creates a pure in-memory session workbench store (`persist: false`)
 * so legacy callers and `preview/index.jsx` share one state engine without touching persisted per-host preferences.
 */
export function createNotesUiStore(backing?: WorkbenchStateStore): NotesUiStore {
  const workbench = backing ?? createWorkbenchStore("__notes-ui__", undefined, { persist: false });
  let cachedWb = workbench.getState();
  let cachedSnapshot = projectNotesUiState(cachedWb);

  const getState = (): NotesUiState => {
    const nextWb = workbench.getState();
    if (nextWb !== cachedWb) {
      cachedWb = nextWb;
      cachedSnapshot = projectNotesUiState(nextWb);
    }
    return cachedSnapshot;
  };

  return {
    getState,
    subscribe: workbench.subscribe,
    setFilters(patch) {
      const next: Partial<WorkbenchState> = {};
      if (patch.kind !== undefined) next.kind = patch.kind;
      if (patch.poolId !== undefined) next.poolId = patch.poolId;
      if (patch.workType !== undefined) next.workType = patch.workType === "all" ? null : patch.workType;
      if (patch.priority !== undefined) next.priority = patch.priority === "all" ? null : patch.priority;
      if (patch.includeTrash !== undefined) next.includeTrash = patch.includeTrash;
      workbench.patch(next);
    },
    clearFilters() {
      workbench.resetFilters();
    },
    setSearch(value) {
      workbench.setSearch(value);
    },
  };
}

let defaultStoreInstance: NotesUiStore | null = null;
function getDefaultStore(): NotesUiStore {
  return defaultStoreInstance ?? (defaultStoreInstance = createNotesUiStore());
}
const NotesUiContext = createContext<NotesUiStore | null>(null);

/** Wraps the board so every child shares one session filter/search state. Optional: hooks fall back to the lazy module store. */
export function NotesUiProvider({ children, store }: { children: ReactNode; store?: NotesUiStore }) {
  const value = useMemo(() => store ?? getDefaultStore(), [store]);
  return createElement(NotesUiContext.Provider, { value }, children);
}

export function useNotesUi(): {
  filters: NotesFilters;
  setFilters(patch: Partial<NotesFilters>): void;
  clearFilters(): void;
  search: string;
  setSearch(value: string): void;
} {
  const store = useContext(NotesUiContext) ?? getDefaultStore();
  const state = useSyncExternalStore(store.subscribe, store.getState, store.getState);
  const setFilters = useCallback((patch: Partial<NotesFilters>) => store.setFilters(patch), [store]);
  const clearFilters = useCallback(() => store.clearFilters(), [store]);
  const setSearch = useCallback((value: string) => store.setSearch(value), [store]);
  return { filters: state.filters, setFilters, clearFilters, search: state.search, setSearch };
}

export {
  DEFAULT_WORKBENCH_STATE,
  MAX_COLLAPSED_GROUP_IDS,
  MAX_COLLAPSED_NODE_IDS,
  WORKBENCH_STORAGE_PREFIX,
  WorkbenchStateProvider,
  clearWorkbenchStoreCache,
  createWorkbenchStore,
  defaultWorkbenchState,
  getWorkbenchStore,
  normalizeWorkbenchView,
  useOptionalWorkbenchStore,
  useWorkbenchActions,
  useWorkbenchSelector,
  useWorkbenchState,
  useWorkbenchStore,
  workbenchStorageKey,
  type CreateWorkbenchStoreOptions,
  type WorkbenchBoardLayout,
  type WorkbenchState,
  type WorkbenchStateStore,
  type WorkbenchView,
  type WorkbenchWorkType,
} from "./workbench-state";

export interface AgentRole { profileId: string | null; label: string }

/** Role → Agent profile mapping from the workflow config; a role without a profile keeps its name as label. */
export function agentRoles(config: WorkflowConfig | null): Record<string, AgentRole> {
  if (!config) return {};
  const names = new Set<string>(Object.keys(config.roles));
  for (const workflow of Object.values(config.workflows.items)) {
    for (const stage of workflow.stages) if (stage.role) names.add(stage.role);
  }
  const roles: Record<string, AgentRole> = {};
  for (const name of names) {
    const profileId = config.roles[name] ?? null;
    roles[name] = { profileId, label: profileId ?? name };
  }
  return roles;
}
