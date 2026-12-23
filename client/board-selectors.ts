import { joinList } from "../shared/i18n";
import { BOARD_FILE_LIMIT_BYTES, INBOX_PROJECT_ID, newFields, OVERVIEW_LIMIT_BYTES, type BoardItem, type BoardProject, type NoteFields, type NoteKind, type TaskStatus, type UnavailableBoard } from "../shared/board";
import { inferFields } from "../shared/infer";
import { workTypeOf } from "../shared/organize";
import type { SpacePanelSpace } from "../shared/spaces";
import { t } from "../shared/text";
import type { Pool, SavedFilter } from "../shared/taxonomy";
import { searchIndexed, searchText } from "./search";
import { matchesFilters, type NotesFilters } from "./store";
import type { ScopeSelection } from "./taxonomy";

const STATUS_RANK: Record<TaskStatus, number> = { doing: 0, todo: 1, done: 2 };

export function errorText(error: unknown) { return error instanceof Error ? error.message : t("board.operationFailed"); }

/** Completed tasks sink by completion time; everything else keeps pins, priority and freshness first. */
export function compareItems(a: BoardItem, b: BoardItem) {
  // Status is the primary key, so the comparator stays transitive across a mixed list (columns are grouped from it).
  if (a.kind === "task" && b.kind === "task") {
    const byStatus = STATUS_RANK[a.status] - STATUS_RANK[b.status];
    if (byStatus) return byStatus;
    if (a.status === "done")
      return (b.completedAt ?? b.updatedAt).localeCompare(a.completedAt ?? a.updatedAt) || b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id);
  }
  return Number(b.pinned) - Number(a.pinned) || Number(b.priority === "high") - Number(a.priority === "high") || b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id);
}

const megabytes = (bytes: number) => t("board.megabytes", { count: Math.round(bytes / (1024 * 1024)) });
/** Why boards were left out of the overview (they exceed the size limits); the other projects still show. */
function unavailableReason(boards: readonly UnavailableBoard[]) {
  if (boards.every(board => board.reason === "file")) return t("board.fileTooLarge", { size: megabytes(BOARD_FILE_LIMIT_BYTES) });
  if (boards.every(board => board.reason === "total")) return t("board.totalTooLarge", { size: megabytes(OVERVIEW_LIMIT_BYTES) });
  return t("board.dataTooLarge");
}
export function unavailableText(boards: readonly UnavailableBoard[], projectName: (projectId: string) => string) {
  const named = boards.flatMap(board => board.projectId ? [t("board.quotedProject", { name: projectName(board.projectId) })] : []), unnamed = boards.length - named.length;
  const names = joinList([...named.slice(0, 3), ...(unnamed ? [t("board.removedProjects", { count: unnamed })] : [])]);
  const who = named.length > 3 ? t("board.projectOverflow", { names, count: boards.length }) : names;
  return t("board.unavailableProjects", { projects: who, reason: unavailableReason(boards) });
}

/** Splits every note by trash state and tallies live notes per kind. */
export function splitItems(allItems: readonly BoardItem[]) {
  const active: BoardItem[] = [], trashed: BoardItem[] = [], tally: Record<NoteKind, number> = { task: 0, prompt: 0, idea: 0 };
  for (const item of allItems) {
    if (item.deletedAt === null) { active.push(item); tally[item.kind]++; } else trashed.push(item);
  }
  return { activeItems: active, trashedItems: trashed, counts: tally };
}

/** Counts for the rail and the mobile pool screens, over live tasks only. */
export function computeStats(activeItems: readonly BoardItem[], poolOf: (item: BoardItem) => string) {
  const pool = new Map<string, number>();
  let doing = 0, bugs = 0;
  for (const item of activeItems) {
    if (item.kind !== "task") continue;
    const poolId = poolOf(item);
    pool.set(poolId, (pool.get(poolId) ?? 0) + 1);
    if (item.status === "doing") doing++;
    if (workTypeOf(item) === "bug") bugs++;
  }
  return { pool, doing, bugs, all: [...pool.values()].reduce((sum, value) => sum + value, 0) };
}

export function countKinds(activeItems: readonly BoardItem[]): Record<NoteKind, number> {
  const result: Record<NoteKind, number> = { task: 0, prompt: 0, idea: 0 };
  for (const item of activeItems) result[item.kind]++;
  return result;
}

export function poolIdOf(item: BoardItem): string {
  return item.poolId ?? item.projectId;
}

export function poolLabelOf(item: BoardItem, poolById: ReadonlyMap<string, Pool>, labels: (key: string) => string): string {
  const id = poolIdOf(item);
  return poolById.get(id)?.name ?? labels(id);
}

export function matchesSavedFilter(item: BoardItem, filter: SavedFilter, poolOf: (item: BoardItem) => string): boolean {
  return (!filter.poolId || poolOf(item) === filter.poolId) &&
    (!filter.workType || workTypeOf(item) === filter.workType) &&
    (!filter.status || item.status === filter.status);
}

export function inScopeSelection(
  item: BoardItem,
  kind: NoteKind,
  selection: ScopeSelection,
  context: { needsIds: ReadonlySet<string>; filterById: ReadonlyMap<string, SavedFilter>; poolOf: (item: BoardItem) => string },
): boolean {
  if (kind !== "task") return true;
  if (selection.kind === "pool") return context.poolOf(item) === selection.poolId;
  if (selection.kind === "needs") return context.needsIds.has(item.id);
  if (selection.kind === "doing") return item.status === "doing";
  if (selection.kind === "bugs") return workTypeOf(item) === "bug";
  if (selection.kind === "filter") {
    const filter = context.filterById.get(selection.filterId);
    return filter ? matchesSavedFilter(item, filter, context.poolOf) : false;
  }
  return true;
}

export interface ScopedItemsInput {
  activeItems: readonly BoardItem[];
  trashedItems: readonly BoardItem[];
  includeTrash: boolean;
  kind: NoteKind;
  selection: ScopeSelection;
  needsIds: ReadonlySet<string>;
  filterById: ReadonlyMap<string, SavedFilter>;
  poolOf: (item: BoardItem) => string;
}

/** Rows before the filter panel narrows them: designs and Space names join the searchable text later. */
export function selectScopedItems(input: ScopedItemsInput): BoardItem[] {
  const source = input.includeTrash ? [...input.activeItems, ...input.trashedItems] : [...input.activeItems];
  return source
    .filter(item => item.kind === input.kind && inScopeSelection(item, input.kind, input.selection, input))
    .sort(compareItems);
}

export interface SearchIndexInput {
  spaceOf: (item: BoardItem) => SpacePanelSpace | undefined;
  spaceEntries: readonly SpacePanelSpace[];
  poolLabel: (item: BoardItem) => string;
}

export function indexItems(items: readonly BoardItem[], context: SearchIndexInput): Array<{ item: BoardItem; text: string }> {
  return items.map(item => {
    const space = context.spaceOf(item);
    const pages = context.spaceEntries.flatMap(entry => entry.pages).filter(page => page.itemId === item.id)
      .map(page => ({ title: null, stage: page.workflowStage ?? page.defId, status: page.stage, error: page.error }));
    const text = searchText(item, { poolName: context.poolLabel(item), spaces: space ? [space.entry.title, space.entry.key] : null, pages });
    return { item, text };
  });
}

export function filterSearched(indexed: ReadonlyArray<{ item: BoardItem; text: string }>, needle: string): BoardItem[] {
  return searchIndexed(indexed, needle);
}

export function filterVisibleItems(searched: readonly BoardItem[], filters: NotesFilters, poolOf: (item: BoardItem) => string): BoardItem[] {
  return searched.filter(item =>
    matchesFilters(item, { ...filters, kind: "all", ...(item.kind === "prompt" ? { poolId: null } : {}) }, { poolId: poolOf(item) }),
  );
}

export function groupByStatus(visibleItems: readonly BoardItem[]): Record<TaskStatus, BoardItem[]> {
  const columns: Record<TaskStatus, BoardItem[]> = { todo: [], doing: [], done: [] };
  for (const item of visibleItems) columns[item.status].push(item);
  return columns;
}

/** Live task ids whose launch phases are in the given set. */
export function collectLaunchIds(activeItems: readonly BoardItem[], launchPhaseOf: (item: BoardItem) => string | null, phases: ReadonlySet<string>): Set<string> {
  const ids = new Set<string>();
  for (const item of activeItems) {
    if (item.kind !== "task") continue;
    const phase = launchPhaseOf(item);
    if (phase && phases.has(phase)) ids.add(item.id);
  }
  return ids;
}

export function boundRepoIds(poolId: string | null | undefined, poolById: ReadonlyMap<string, Pool>, repos: ReadonlyArray<{ id: string }>): string[] {
  const pool = poolId ? poolById.get(poolId) : null;
  const bound = (pool?.repoIds ?? []).filter(id => repos.some(repo => repo.id === id));
  if (bound.length) return bound;
  return repos.some(repo => repo.id === poolId) ? [poolId!] : [];
}

export function reposForPool<T extends { id: string }>(poolId: string | null | undefined, poolById: ReadonlyMap<string, Pool>, repos: readonly T[]): T[] {
  const ids = boundRepoIds(poolId, poolById, repos), found = ids.flatMap(id => repos.filter(repo => repo.id === id));
  return found.length ? found : repos.slice(0, 1);
}

export function defaultRepoId(poolId: string | null | undefined, poolById: ReadonlyMap<string, Pool>, repos: ReadonlyArray<{ id: string }>): string | null {
  return reposForPool(poolId, poolById, repos)[0]?.id ?? null;
}

/** Ancestors from the nearest up to five; `missing` when a parentId points at a purged card. */
export function ancestorTree(item: BoardItem, allItems: readonly BoardItem[]) {
  const chain: BoardItem[] = [], seen = new Set([item.id]);
  let parentId = item.parentId ?? null, missing = false, more = false;
  while (parentId) {
    if (chain.length >= 5) { more = true; break; }
    if (seen.has(parentId)) break;
    const parent = allItems.find(entry => entry.id === parentId);
    if (!parent) { missing = true; break; }
    chain.push(parent); seen.add(parentId);
    if (parent.deletedAt !== null) break;
    parentId = parent.parentId ?? null;
  }
  return { chain, missing, more };
}

export function detailChildrenOf(item: BoardItem, allItems: readonly BoardItem[]): BoardItem[] {
  return allItems.filter(entry => entry.parentId === item.id && entry.deletedAt === null)
    .sort((a, b) => Number(a.status === "done") - Number(b.status === "done") || b.updatedAt.localeCompare(a.updatedAt));
}

export function selectedItemsOf(activeItems: readonly BoardItem[], selectedIds: ReadonlySet<string> | null): BoardItem[] {
  return selectedIds ? activeItems.filter(item => selectedIds.has(item.id)) : [];
}

export function syncStateOf(board: { isError: boolean; data?: unknown }, refreshing: boolean): "stale" | "error" | "syncing" | null {
  return board.isError ? (board.data ? "stale" : "error") : refreshing ? "syncing" : null;
}

/** Designs: the notes on screen (and the open sheet, even beyond the batch), read together. */
export function designIdsOf(scoped: readonly BoardItem[], batch: number, sheetItem: BoardItem | null, paramItem: string | null): string[] {
  const ids = scoped.slice(0, batch).map(item => item.id);
  if (sheetItem && !ids.includes(sheetItem.id)) ids.push(sheetItem.id);
  if (paramItem && !ids.includes(paramItem)) ids.push(paramItem);
  return ids;
}


export type DraftFill = { title: boolean; workType: boolean; priority: boolean; pool: boolean };

/** Local inference for a new card: the title is derived when blank and attributes fill gaps. */
export function inferDraftFields(input: { creating: boolean; fields: NoteFields; pools: readonly Pool[]; knownTags: readonly string[] }): { fields: NoteFields; fill: DraftFill } {
  let fields: NoteFields = { ...input.fields, title: input.fields.title.trim() };
  const fill: DraftFill = { title: false, workType: false, priority: false, pool: false };
  const inferred = input.creating && fields.body.trim()
    ? inferFields({ body: fields.body, kind: fields.kind, pools: input.pools, knownTags: input.knownTags })
    : null;
  if (!inferred) return { fields, fill };
  const task = fields.kind === "task";
  if (!fields.title && inferred.title) { fill.title = true; fields = { ...fields, title: inferred.title }; }
  if (task) {
    // A subtask inherits its parent's type. A root create hides type, so the agent may refine it, but a local
    // "requirement" is only a default: a bug word in the body should show immediately.
    fill.workType = !fields.parentId;
    if (!fields.parentId && (!fields.workType || fields.workType === "requirement") && inferred.workType !== fields.workType) {
      fields = { ...fields, workType: inferred.workType };
    }
  }
  if (fields.priority !== "high" && inferred.priority === "high") { fill.priority = true; fields = { ...fields, priority: "high" }; }
  if (task && !fields.poolId && inferred.poolId) { fill.pool = true; fields = { ...fields, poolId: inferred.poolId }; }
  return { fields, fill };
}

/** One stable project per id (memoized rows compare it by reference); unlisted boards get a stand-in. */
export function createProjectLookup(projects: readonly BoardProject[], labels: { inbox: string; unnamed: string }): (projectId: string) => BoardProject {
  const known = new Map(projects.map(project => [project.id, project])), standIns = new Map<string, BoardProject>();
  return (projectId: string): BoardProject => {
    const project = known.get(projectId) ?? standIns.get(projectId);
    if (project) return project;
    const standIn = { id: projectId, name: projectId === "__inbox__" ? labels.inbox : labels.unnamed, path: "" };
    standIns.set(projectId, standIn);
    return standIn;
  };
}

export function repoOptionsOf(projects: readonly BoardProject[]): Array<{ id: string; name: string; path: string }> {
  return projects.filter(project => project.id !== INBOX_PROJECT_ID && !project.retired && project.path.trim()).map(project => ({ id: project.id, name: project.name, path: project.path }));
}

export const BOARD_MIN_WIDTH = 620;

export interface BoardViewFlags {
  boardView: boolean;
  mobileBoard: boolean;
  showPool: boolean;
  activePoolId: string | null;
}

export function boardViewFlags(input: {
  kind: NoteKind;
  filters: NotesFilters;
  compact: boolean;
  boardLayout: boolean;
  width: number;
  selection: ScopeSelection;
  activeFilter: SavedFilter | null;
}): BoardViewFlags {
  const boardView = input.kind === "task" && !input.filters.includeTrash && !input.compact && input.boardLayout && input.width >= BOARD_MIN_WIDTH;
  // The phone keeps the same three statuses: tabs, swipeable pages, a tinted page per status.
  const mobileBoard = input.kind === "task" && !input.filters.includeTrash && input.compact && input.boardLayout;
  // Cross-cutting views say which pool a task came from; a pool view already says it.
  const showPool = input.kind === "task" && (input.selection.kind === "all" || input.selection.kind === "needs" || input.selection.kind === "doing" || input.selection.kind === "bugs" || (input.selection.kind === "filter" && !input.activeFilter?.poolId));
  const activePoolId = input.selection.kind === "pool" ? input.selection.poolId : input.activeFilter?.poolId ?? null;
  return { boardView, mobileBoard, showPool, activePoolId };
}

/** A new subtask lives in the parent's board, pool and work type; its status starts at 待办. */
export function subtaskDraft(parent: BoardItem, defaultRepoFor: (poolId: string | null | undefined) => string | null): { projectId: string; fields: NoteFields } {
  const poolId = poolIdOf(parent);
  return {
    projectId: parent.projectId,
    fields: { ...newFields("task", "todo", { poolId, workType: parent.workType }), parentId: parent.id, repoId: parent.repoId ?? defaultRepoFor(poolId) },
  };
}

/** A new root note starts in the visible pool or the suggested project, with that pool's default repository. */
export function rootDraft(input: {
  kind: NoteKind;
  status: TaskStatus;
  filedPool: string | null;
  defaultProjectId?: string;
  projects: readonly BoardProject[];
  defaultRepoFor: (poolId: string | null | undefined) => string | null;
}): { projectId: string; fields: NoteFields } {
  const suggested = input.defaultProjectId && input.projects.some(project => project.id === input.defaultProjectId) ? input.defaultProjectId : INBOX_PROJECT_ID;
  const poolId = input.filedPool ?? (input.projects.some(project => project.id === suggested) ? suggested : INBOX_PROJECT_ID);
  return { projectId: suggested, fields: { ...newFields(input.kind, input.status, { poolId }), repoId: input.defaultRepoFor(poolId) } };
}
