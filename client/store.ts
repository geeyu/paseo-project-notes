import { createContext, createElement, useCallback, useContext, useMemo, useSyncExternalStore, type ReactNode } from "react";
import type { BoardItem, NoteKind, TaskStatus } from "../shared/schema";
import type { WorkflowConfig } from "../shared/workflows";
import { matchesDue, tagMatches } from "../shared/organize";

/** A task's work type; kept here so pure filter helpers need no React Native imports. */
export type WorkType = NonNullable<BoardItem["workType"]>;

/** The one shared filter state of the board, list, search results and archive. */
export interface NotesFilters {
  status: TaskStatus | "all";
  spaceKey: string | null;
  kind: NoteKind | "all";
  workType: WorkType | "all";
  priority: "all" | "high";
  includeTrash: boolean;
  hasDesign: boolean;
  waiting: boolean;
  tag: string | null;
  due: "all" | "today" | "overdue" | "week";
}

export const DEFAULT_NOTES_FILTERS: Readonly<NotesFilters> = {
  status: "all", spaceKey: null, kind: "all", workType: "all", priority: "all",
  includeTrash: false, hasDesign: false, waiting: false, tag: null, due: "all",
};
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

/** The Space key a note belongs to when it only knows its pool or repository. */
export function spaceKeyOfItem(item: Pick<BoardItem, "poolId" | "repoId">): string | null {
  if (item.poolId) return `pool:${item.poolId}`;
  if (item.repoId) return `repo:${item.repoId}`;
  return null;
}

/** Mirrors `workTypeOf` in ui.tsx without pulling React Native into pure helpers. */
function workTypeFor(item: Pick<BoardItem, "workType" | "tags">): WorkType {
  if (item.workType) return item.workType;
  if (item.tags?.some(tag => /缺陷|bug/i.test(tag))) return "bug";
  if (item.tags?.some(tag => /杂项|chore/i.test(tag))) return "chore";
  return "requirement";
}

const DAY = 24 * 60 * 60 * 1000;
function dayNumber(day: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!match) return null;
  return Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])) / DAY;
}

export interface FilterMatchOptions {
  /** Today as `YYYY-MM-DD`; defaults to the local day. */
  today?: string;
  /** Whether the note has a design (read from design status). */
  hasDesign?: boolean;
  /** Whether a page of the note is waiting for the user (idle or needs input). */
  waiting?: boolean;
  /** The note's Space key when the board knows it; defaults to pool/repo derivation. */
  spaceKey?: string | null;
}

function localDayString(): string {
  const now = new Date();
  const month = String(now.getMonth() + 1).padStart(2, "0"), day = String(now.getDate()).padStart(2, "0");
  return `${now.getFullYear()}-${month}-${day}`;
}

/** Pure filter match shared by the board, list and search results. */
export function matchesFilters(item: BoardItem, filters: NotesFilters, options: FilterMatchOptions = {}): boolean {
  if (!filters.includeTrash && item.deletedAt !== null) return false;
  if (filters.kind !== "all" && item.kind !== filters.kind) return false;
  if (filters.status !== "all" && (item.kind !== "task" || item.status !== filters.status)) return false;
  if (filters.workType !== "all" && (item.kind !== "task" || workTypeFor(item) !== filters.workType)) return false;
  if (filters.priority === "high" && item.priority !== "high") return false;
  if (filters.tag !== null && !(item.tags ?? []).some(tag => tagMatches(tag, filters.tag))) return false;
  if (filters.hasDesign && !options.hasDesign) return false;
  if (filters.waiting && !options.waiting) return false;
  if (filters.spaceKey !== null) {
    const key = options.spaceKey !== undefined ? options.spaceKey : spaceKeyOfItem(item);
    if (key !== filters.spaceKey) return false;
  }
  if (filters.due !== "all") {
    if (item.kind !== "task" || !item.due) return false;
    const due = dayNumber(item.due), today = dayNumber(options.today ?? localDayString());
    if (due === null || today === null) return false;
    if (filters.due === "today" && due !== today) return false;
    if (filters.due === "overdue" && !(due < today && item.status !== "done")) return false;
    if (filters.due === "week" && !(due >= today && due <= today + 6)) return false;
  }
  return true;
}

export function hasActiveFilters(filters: NotesFilters): boolean {
  return filters.status !== "all" || filters.spaceKey !== null || filters.kind !== "all" || filters.workType !== "all"
    || filters.priority !== "all" || filters.includeTrash || filters.hasDesign || filters.waiting || filters.tag !== null || filters.due !== "all";
}

function validFilters(value: unknown): Partial<NotesFilters> {
  if (typeof value !== "object" || value === null) return {};
  const record = value as Record<string, unknown>, next: Partial<NotesFilters> = {};
  if (record.status === "all" || record.status === "todo" || record.status === "doing" || record.status === "done") next.status = record.status;
  if (record.spaceKey === null || typeof record.spaceKey === "string") next.spaceKey = record.spaceKey;
  if (record.kind === "all" || record.kind === "task" || record.kind === "prompt" || record.kind === "idea") next.kind = record.kind;
  if (record.workType === "all" || record.workType === "requirement" || record.workType === "bug" || record.workType === "chore") next.workType = record.workType;
  if (record.priority === "all" || record.priority === "high") next.priority = record.priority;
  if (typeof record.includeTrash === "boolean") next.includeTrash = record.includeTrash;
  if (typeof record.hasDesign === "boolean") next.hasDesign = record.hasDesign;
  if (typeof record.waiting === "boolean") next.waiting = record.waiting;
  if (record.tag === null || typeof record.tag === "string") next.tag = record.tag;
  if (record.due === "all" || record.due === "today" || record.due === "overdue" || record.due === "week") next.due = record.due;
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
    const raw = globalThis.localStorage?.getItem(NOTES_FILTERS_STORAGE_KEY);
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
  try { globalThis.localStorage?.setItem(NOTES_FILTERS_STORAGE_KEY, JSON.stringify(state)); } catch { /* storage unavailable: keep in memory */ }
}

/** One in-memory filter/search state per provider (or per module when none wraps the board). */
export function createNotesUiStore(): NotesUiStore {
  let state = readPersisted();
  const listeners = new Set<() => void>();
  const emit = (next: NotesUiState) => { state = next; persist(state); for (const listener of listeners) listener(); };
  return {
    getState: () => state,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    setFilters(patch) { emit({ ...state, filters: { ...state.filters, ...patch } }); },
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

export function useAgentRoles(config: WorkflowConfig | null): Record<string, AgentRole> {
  return useMemo(() => agentRoles(config), [config]);
}
