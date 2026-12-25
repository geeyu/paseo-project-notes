import { createContext, createElement, useCallback, useContext, useMemo, useSyncExternalStore, type ReactNode } from "react";
import { workTypeOf } from "../shared/organize";
import type { BoardItem, NoteKind } from "../shared/schema";
import type { WorkflowConfig } from "../shared/workflows";
import { readPref, writePref } from "./prefs";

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

function validFilters(value: unknown): Partial<NotesFilters> {
  if (typeof value !== "object" || value === null) return {};
  const record = value as Record<string, unknown>, next: Partial<NotesFilters> = {};
  if (record.kind === "all" || record.kind === "task" || record.kind === "prompt" || record.kind === "idea") next.kind = record.kind;
  if (record.poolId === null || typeof record.poolId === "string") next.poolId = record.poolId;
  if (record.workType === "all" || record.workType === "requirement" || record.workType === "bug" || record.workType === "chore") next.workType = record.workType;
  if (record.priority === "all" || record.priority === "high") next.priority = record.priority;
  if (typeof record.includeTrash === "boolean") next.includeTrash = record.includeTrash;
  return next;
}

interface NotesUiState { filters: NotesFilters; search: string }
export interface NotesUiStore {
  getState(): NotesUiState;
  subscribe(listener: () => void): () => void;
  setFilters(patch: Partial<NotesFilters>): void;
  clearFilters(): void;
  setSearch(value: string): void;
}

function readPersisted(): NotesUiState {
  const fallback: NotesUiState = { filters: defaultNotesFilters(), search: "" };
  try {
    const raw = readPref(NOTES_FILTERS_STORAGE_KEY).value;
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as { filters?: unknown; search?: unknown };
    return {
      filters: { ...DEFAULT_NOTES_FILTERS, ...validFilters(parsed.filters) },
      search: typeof parsed.search === "string" ? parsed.search : "",
    };
  } catch {
    return fallback;
  }
}

function persist(state: NotesUiState) {
  try { writePref(NOTES_FILTERS_STORAGE_KEY, JSON.stringify(state)); } catch { /* storage unavailable: keep in memory */ }
}

/** One in-memory filter/search state per provider (or per module when none wraps the board). */
export function createNotesUiStore(): NotesUiStore {
  let state = readPersisted();
  const listeners = new Set<() => void>();
  const emit = (next: NotesUiState) => { state = next; persist(state); for (const listener of listeners) listener(); };
  return {
    getState: () => state,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    setFilters(patch) {
      const next = { ...state.filters, ...patch };
      if (
        next.kind === state.filters.kind
        && next.poolId === state.filters.poolId
        && next.workType === state.filters.workType
        && next.priority === state.filters.priority
        && next.includeTrash === state.filters.includeTrash
      ) return;
      emit({ ...state, filters: next });
    },
    clearFilters() { emit({ ...state, filters: defaultNotesFilters() }); },
    setSearch(value) { emit({ ...state, search: value }); },
  };
}

const defaultStore = createNotesUiStore();
const NotesUiContext = createContext<NotesUiStore | null>(null);

/** Wraps the board so every child shares one filter/search state. Optional: hooks fall back to the module store. */
export function NotesUiProvider({ children, store }: { children: ReactNode; store?: NotesUiStore }) {
  const value = useMemo(() => store ?? defaultStore, [store]);
  return createElement(NotesUiContext.Provider, { value }, children);
}

export function useNotesUi(): {
  filters: NotesFilters;
  setFilters(patch: Partial<NotesFilters>): void;
  clearFilters(): void;
  search: string;
  setSearch(value: string): void;
} {
  const store = useContext(NotesUiContext) ?? defaultStore;
  const state = useSyncExternalStore(store.subscribe, store.getState, store.getState);
  const setFilters = useCallback((patch: Partial<NotesFilters>) => store.setFilters(patch), [store]);
  const clearFilters = useCallback(() => store.clearFilters(), [store]);
  const setSearch = useCallback((value: string) => store.setSearch(value), [store]);
  return { filters: state.filters, setFilters, clearFilters, search: state.search, setSearch };
}

export function useNotesFilters() { return useNotesUi(); }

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
  useWorkbenchState,
  workbenchStorageKey,
  type WorkbenchBoardLayout,
  type WorkbenchState,
  type WorkbenchStateStore,
  type WorkbenchView,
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

