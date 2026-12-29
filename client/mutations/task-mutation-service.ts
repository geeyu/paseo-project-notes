import type { QueryClient } from "@tanstack/react-query";
import type { z } from "zod";
import {
  writeBoardRpc,
  type BoardItem,
  type BoardSnapshot,
  type WriteBoardInput,
} from "../../shared/board";

export type WriteBoardOutput = z.output<typeof writeBoardRpc.output>;
import { undoTaskTransitionRpc } from "../../shared/reconcile";
import type { SpaceInboxSnapshot, SpaceInboxTask } from "../../shared/space-checklist";
import type { CallRpc } from "../canvas/types";
import {
  invalidateProjectNotesQueries,
  markOwnMutationRequestId,
  queryKeys,
  type InvalidateProjectNotesOptions,
} from "../queries/keys";
import { patchDashboard, type BoardPatchInput, type DashboardData } from "../sync";

export interface ItemCachePatch {
  /** Target item id (used for dashboard item match, space-inbox match, and task-context key). */
  itemId: string;
  /** Optional project id to narrow dashboard board lookup or insert newly created items. */
  projectId?: string;
  /** Authoritative full item (from server reply or create). */
  item?: BoardItem | null;
  /** Partial field patch applied optimistically when full item is not yet available. */
  fields?: Partial<BoardItem>;
  /** Marks item soft-deleted (`deletedAt`) or permanently removed (`purge`). */
  deleted?: "soft" | "purge";
  /** Server `writeBoardRpc` result or full board snapshot merged via `patchDashboard`. */
  boardPatch?: BoardPatchInput;
  /** Immediately increments `DashboardData.writeEpoch` to fence off stale in-flight polls. */
  bumpWriteEpoch?: boolean;
  /** Explicit ISO timestamp override (defaults to `new Date().toISOString()`). */
  at?: string;
}

export interface DashboardItemSnapshot {
  key: readonly unknown[];
  /** Previous board item entries for the targeted `itemId` only (never captures sibling items). */
  entries: Array<{ projectId: string; item: BoardItem; index: number }>;
  /** `writeEpoch` prior to this mutation's optimistic bump. */
  previousWriteEpoch: number | undefined;
  /** `writeEpoch` expected immediately after this mutation's bump; only rolled back if no sibling advanced it. */
  expectedWriteEpochAfterMutate: number;
}

export interface SpaceInboxItemSnapshot {
  key: readonly unknown[];
  /** Previous linked task records for the targeted `itemId` only across spaces. */
  entries: Array<{ workspaceId: string; task: SpaceInboxTask; index: number }>;
}

export interface CacheSnapshot {
  itemId: string | undefined;
  dashboard: DashboardItemSnapshot[];
  spaceInbox: SpaceInboxItemSnapshot[];
  taskContext: Array<[readonly unknown[], unknown]>;
}

const STATUS_TOTAL_KEYS = {
  inbox: "inboxTasks",
  todo: "todoTasks",
  doing: "doingTasks",
  done: "doneTasks",
} as const;

function applySpaceTaskPatch(
  task: SpaceInboxTask,
  source: Partial<BoardItem>,
  at: string,
): SpaceInboxTask {
  return {
    ...task,
    ...(source.title !== undefined ? { title: source.title } : {}),
    ...(source.body !== undefined ? { body: source.body } : {}),
    ...(source.status !== undefined ? { status: source.status } : {}),
    ...(source.workType !== undefined ? { workType: source.workType } : {}),
    ...(source.priority !== undefined ? { priority: source.priority } : {}),
    ...(source.pinned !== undefined ? { pinned: source.pinned } : {}),
    ...(source.parentId !== undefined ? { parentId: source.parentId } : {}),
    ...(source.poolId !== undefined ? { poolId: source.poolId } : {}),
    ...(source.repoId !== undefined ? { repoId: source.repoId } : {}),
    ...(source.revision !== undefined ? { revision: source.revision } : {}),
    ...(source.autoSummary !== undefined ? { autoSummary: source.autoSummary } : {}),
    ...(source.snapshot !== undefined ? { snapshot: source.snapshot } : {}),
    ...(source.lastActor !== undefined ? { lastActor: source.lastActor } : {}),
    updatedAt: source.updatedAt ?? at,
  };
}

function adjustSpaceTotals(
  totals: SpaceInboxSnapshot["totals"],
  prevStatus: SpaceInboxTask["status"] | null,
  nextStatus: SpaceInboxTask["status"] | null,
): SpaceInboxSnapshot["totals"] {
  if (nextStatus === prevStatus) return totals;
  const next = { ...totals };
  if (prevStatus !== null) {
    const prevKey = STATUS_TOTAL_KEYS[prevStatus];
    next[prevKey] = Math.max(0, next[prevKey] - 1);
    if (prevStatus !== "done") {
      next.activeTasks = Math.max(0, next.activeTasks - 1);
    }
  }
  if (nextStatus !== null) {
    const nextKey = STATUS_TOTAL_KEYS[nextStatus];
    next[nextKey] = next[nextKey] + 1;
    if (nextStatus !== "done") {
      next.activeTasks = next.activeTasks + 1;
    }
  }
  return next;
}

/**
 * Pure cache updater that patches `dashboard`, `space-inbox`, AND `task-context` TanStack Query caches in place.
 * Keeps all mounted surfaces (Board, SpaceCockpit, Detail, TaskDialog) synchronously consistent without extra fetches.
 */
export function applyItemPatchToCaches(
  queryClient: QueryClient,
  hostId: string,
  patch: ItemCachePatch,
): void {
  const nowMs = Date.now();
  const at = patch.at ?? new Date(nowMs).toISOString();
  const mergedFields: Partial<BoardItem> | null = patch.item ?? patch.fields ?? null;

  // 1. Patch dashboard caches (`["project-notes", "dashboard", hostId, ...]`)
  queryClient.setQueriesData<DashboardData>(
    { queryKey: queryKeys.dashboard(hostId) },
    current => {
      if (patch.boardPatch) {
        return patchDashboard(current, patch.boardPatch, nowMs);
      }
      if (!current) return current;
      const nextWriteEpoch = patch.bumpWriteEpoch
        ? (current.writeEpoch ?? 0) + 1
        : current.writeEpoch;
      const hasItemChange = Boolean(patch.deleted || patch.item || patch.fields);
      if (!hasItemChange) {
        return nextWriteEpoch !== current.writeEpoch
          ? { ...current, writeEpoch: nextWriteEpoch }
          : current;
      }

      let foundInExisting = false;
      const boards = current.boards.map(board => {
        if (patch.projectId && board.projectId !== patch.projectId) return board;
        const idx = board.items.findIndex(entry => entry.id === patch.itemId);
        if (idx < 0) {
          if (patch.item && patch.projectId === board.projectId) {
            foundInExisting = true;
            const nextTrashCount = board.trashCount !== undefined && patch.item.deletedAt !== null
              ? board.trashCount + 1
              : board.trashCount;
            return {
              ...board,
              items: [patch.item, ...board.items],
              ...(nextTrashCount !== undefined ? { trashCount: nextTrashCount } : {}),
            };
          }
          return board;
        }
        foundInExisting = true;
        const existing = board.items[idx]!;
        if (patch.deleted === "purge") {
          const items = board.items.slice();
          items.splice(idx, 1);
          const nextTrashCount = board.trashCount !== undefined && existing.deletedAt !== null
            ? Math.max(0, board.trashCount - 1)
            : board.trashCount;
          return {
            ...board,
            items,
            ...(nextTrashCount !== undefined ? { trashCount: nextTrashCount } : {}),
          };
        }
        if (patch.deleted === "soft") {
          const items = board.items.slice();
          items[idx] = { ...existing, deletedAt: at, updatedAt: at };
          const nextTrashCount = board.trashCount !== undefined && existing.deletedAt === null
            ? board.trashCount + 1
            : board.trashCount;
          return {
            ...board,
            items,
            ...(nextTrashCount !== undefined ? { trashCount: nextTrashCount } : {}),
          };
        }
        const nextItem: BoardItem = patch.item
          ? patch.item
          : {
              ...existing,
              ...patch.fields,
              updatedAt: patch.fields?.updatedAt ?? at,
              ...(patch.fields?.status !== undefined && patch.fields.completedAt === undefined
                ? { completedAt: patch.fields.status === "done" ? at : null }
                : {}),
            };
        const items = board.items.slice();
        items[idx] = nextItem;
        let nextTrashCount = board.trashCount;
        if (nextTrashCount !== undefined) {
          if (existing.deletedAt === null && nextItem.deletedAt !== null) nextTrashCount += 1;
          else if (existing.deletedAt !== null && nextItem.deletedAt === null) nextTrashCount = Math.max(0, nextTrashCount - 1);
        }
        return {
          ...board,
          items,
          ...(nextTrashCount !== undefined ? { trashCount: nextTrashCount } : {}),
        };
      });

      const finalBoards = !foundInExisting && patch.item && patch.projectId
        ? [...boards, { projectId: patch.projectId, revision: 1, items: [patch.item] } as BoardSnapshot]
        : boards;

      return {
        ...current,
        changedAt: nowMs,
        boards: finalBoards,
        ...(nextWriteEpoch !== undefined ? { writeEpoch: nextWriteEpoch } : {}),
      };
    },
  );

  // 2. Patch space-inbox caches (`["project-notes", "space-inbox", hostId, ...]`)
  if (patch.itemId && (patch.deleted || mergedFields)) {
    queryClient.setQueriesData<SpaceInboxSnapshot | null>(
      { queryKey: ["project-notes", "space-inbox", hostId] },
      current => {
        if (!current) return current;
        let changed = false;
        let totals = current.totals;
        let adjustedTotals = false;

        const spaces = current.spaces.map(space => {
          const idx = space.linkedTasks.findIndex(task => task.itemId === patch.itemId);
          if (idx < 0) return space;
          changed = true;
          const prevTask = space.linkedTasks[idx]!;
          if (patch.deleted || (patch.item && patch.item.deletedAt !== null)) {
            if (!adjustedTotals && !space.archived) {
              totals = adjustSpaceTotals(totals, prevTask.status, null);
              adjustedTotals = true;
            }
            return {
              ...space,
              linkedTasks: space.linkedTasks.filter(task => task.itemId !== patch.itemId),
            };
          }
          const nextTask = applySpaceTaskPatch(prevTask, mergedFields!, at);
          if (!adjustedTotals && !space.archived && nextTask.status !== prevTask.status) {
            totals = adjustSpaceTotals(totals, prevTask.status, nextTask.status);
            adjustedTotals = true;
          }
          const linkedTasks = space.linkedTasks.slice();
          linkedTasks[idx] = nextTask;
          return { ...space, linkedTasks };
        });

        return changed ? { ...current, spaces, totals } : current;
      },
    );
  }

  // 3. Patch task-context cache (`["project-notes", "task-context", hostId, itemId]`)
  // Handles both `{ task: BoardItem | null }` (Detail/Editor) and `{ item: BoardItem | null }` (TaskDialog).
  if (patch.itemId && (patch.deleted || mergedFields)) {
    queryClient.setQueryData<Record<string, unknown> | null | undefined>(
      queryKeys.taskContext(hostId, patch.itemId),
      current => {
        if (!current || typeof current !== "object") return current;
        const mergeInto = (existing: BoardItem | null | undefined): BoardItem | null => {
          if (patch.deleted) return null;
          if (patch.item) return patch.item.deletedAt === null ? patch.item : null;
          if (!existing || !patch.fields) return existing ?? null;
          return {
            ...existing,
            ...patch.fields,
            updatedAt: patch.fields.updatedAt ?? at,
            ...(patch.fields.status !== undefined && patch.fields.completedAt === undefined
              ? { completedAt: patch.fields.status === "done" ? at : null }
              : {}),
          };
        };
        if ("task" in current) {
          return { ...current, task: mergeInto(current.task as BoardItem | null | undefined) };
        }
        if ("item" in current) {
          return { ...current, item: mergeInto(current.item as BoardItem | null | undefined) };
        }
        return current;
      },
    );
  }
}

/**
 * Captures per-`itemId` prior records across `dashboard`, `space-inbox`, and `task-context` caches so
 * a failed optimistic mutation rolls back ONLY the targeted `itemId` without reverting concurrent sibling writes.
 */
export function snapshotCaches(
  queryClient: QueryClient,
  hostId: string,
  itemId?: string,
): CacheSnapshot {
  const targetId = itemId?.trim() || undefined;
  const dashboard: DashboardItemSnapshot[] = [];
  for (const [key, data] of queryClient.getQueriesData<DashboardData>({ queryKey: queryKeys.dashboard(hostId) })) {
    if (!data) continue;
    const entries: DashboardItemSnapshot["entries"] = [];
    if (targetId) {
      for (const board of data.boards) {
        const index = board.items.findIndex(entry => entry.id === targetId);
        if (index >= 0) {
          entries.push({ projectId: board.projectId, item: board.items[index]!, index });
        }
      }
    }
    dashboard.push({
      key,
      entries,
      previousWriteEpoch: data.writeEpoch,
      expectedWriteEpochAfterMutate: (data.writeEpoch ?? 0) + 1,
    });
  }

  const spaceInbox: SpaceInboxItemSnapshot[] = [];
  if (targetId) {
    for (const [key, data] of queryClient.getQueriesData<SpaceInboxSnapshot | null>({
      queryKey: ["project-notes", "space-inbox", hostId],
    })) {
      if (!data) continue;
      const entries: SpaceInboxItemSnapshot["entries"] = [];
      for (const space of data.spaces) {
        const index = space.linkedTasks.findIndex(task => task.itemId === targetId);
        if (index >= 0) {
          entries.push({ workspaceId: space.workspaceId, task: space.linkedTasks[index]!, index });
        }
      }
      spaceInbox.push({ key, entries });
    }
  }

  return {
    itemId: targetId,
    dashboard,
    spaceInbox,
    taskContext: targetId
      ? [[queryKeys.taskContext(hostId, targetId), queryClient.getQueryData(queryKeys.taskContext(hostId, targetId))]]
      : [],
  };
}

/** Restores ONLY the targeted `itemId`'s prior records after a failed optimistic mutation, preserving concurrent sibling writes. */
export function restoreCacheSnapshot(queryClient: QueryClient, snapshot: CacheSnapshot): void {
  const targetId = snapshot.itemId;

  for (const snap of snapshot.dashboard) {
    queryClient.setQueryData<DashboardData>(snap.key, current => {
      if (!current) return current;
      const canRollbackEpoch = current.writeEpoch === snap.expectedWriteEpochAfterMutate;
      const nextWriteEpoch = canRollbackEpoch ? snap.previousWriteEpoch : current.writeEpoch;
      const epochChanged = nextWriteEpoch !== current.writeEpoch;

      if (!targetId) {
        if (!epochChanged) return current;
        if (nextWriteEpoch === undefined) {
          const { writeEpoch: _dropped, ...rest } = current;
          return rest;
        }
        return { ...current, writeEpoch: nextWriteEpoch };
      }

      const savedByProject = new Map(snap.entries.map(entry => [entry.projectId, entry]));
      const restoredProjects = new Set<string>();
      let boardsChanged = false;

      const boards = current.boards.map(board => {
        const saved = savedByProject.get(board.projectId);
        const curIdx = board.items.findIndex(entry => entry.id === targetId);
        if (saved && curIdx >= 0) {
          restoredProjects.add(board.projectId);
          const curItem = board.items[curIdx]!;
          if (curItem === saved.item) return board;
          boardsChanged = true;
          const items = board.items.slice();
          items[curIdx] = saved.item;
          let nextTrashCount = board.trashCount;
          if (nextTrashCount !== undefined) {
            if (curItem.deletedAt === null && saved.item.deletedAt !== null) nextTrashCount += 1;
            else if (curItem.deletedAt !== null && saved.item.deletedAt === null) nextTrashCount = Math.max(0, nextTrashCount - 1);
          }
          return {
            ...board,
            items,
            ...(nextTrashCount !== undefined ? { trashCount: nextTrashCount } : {}),
          };
        }
        if (saved && curIdx < 0) {
          restoredProjects.add(board.projectId);
          boardsChanged = true;
          const items = board.items.slice();
          const insertAt = Math.min(saved.index, items.length);
          items.splice(insertAt, 0, saved.item);
          const nextTrashCount = board.trashCount !== undefined && saved.item.deletedAt !== null
            ? board.trashCount + 1
            : board.trashCount;
          return {
            ...board,
            items,
            ...(nextTrashCount !== undefined ? { trashCount: nextTrashCount } : {}),
          };
        }
        if (!saved && curIdx >= 0) {
          boardsChanged = true;
          const curItem = board.items[curIdx]!;
          const items = board.items.slice();
          items.splice(curIdx, 1);
          const nextTrashCount = board.trashCount !== undefined && curItem.deletedAt !== null
            ? Math.max(0, board.trashCount - 1)
            : board.trashCount;
          return {
            ...board,
            items,
            ...(nextTrashCount !== undefined ? { trashCount: nextTrashCount } : {}),
          };
        }
        return board;
      });

      const missingBoards: BoardSnapshot[] = [];
      for (const saved of snap.entries) {
        if (!restoredProjects.has(saved.projectId)) {
          boardsChanged = true;
          missingBoards.push({ projectId: saved.projectId, revision: 1, items: [saved.item] });
        }
      }

      if (!boardsChanged && !epochChanged) return current;
      const finalBoards = missingBoards.length > 0 ? [...boards, ...missingBoards] : boards;
      if (canRollbackEpoch && nextWriteEpoch === undefined) {
        const { writeEpoch: _dropped, ...rest } = current;
        return { ...rest, boards: finalBoards };
      }
      return {
        ...current,
        boards: finalBoards,
        ...(nextWriteEpoch !== undefined ? { writeEpoch: nextWriteEpoch } : {}),
      };
    });
  }

  if (targetId) {
    for (const snap of snapshot.spaceInbox) {
      queryClient.setQueryData<SpaceInboxSnapshot | null>(snap.key, current => {
        if (!current) return current;
        const savedByWorkspace = new Map(snap.entries.map(entry => [entry.workspaceId, entry]));
        let changed = false;
        let totals = current.totals;
        let adjustedTotals = false;

        const spaces = current.spaces.map(space => {
          const saved = savedByWorkspace.get(space.workspaceId);
          const curIdx = space.linkedTasks.findIndex(task => task.itemId === targetId);
          if (saved && curIdx >= 0) {
            const curTask = space.linkedTasks[curIdx]!;
            if (curTask === saved.task) return space;
            changed = true;
            if (!adjustedTotals && !space.archived && curTask.status !== saved.task.status) {
              totals = adjustSpaceTotals(totals, curTask.status, saved.task.status);
              adjustedTotals = true;
            }
            const linkedTasks = space.linkedTasks.slice();
            linkedTasks[curIdx] = saved.task;
            return { ...space, linkedTasks };
          }
          if (saved && curIdx < 0) {
            changed = true;
            if (!adjustedTotals && !space.archived) {
              totals = adjustSpaceTotals(totals, null, saved.task.status);
              adjustedTotals = true;
            }
            const linkedTasks = space.linkedTasks.slice();
            const insertAt = Math.min(saved.index, linkedTasks.length);
            linkedTasks.splice(insertAt, 0, saved.task);
            return { ...space, linkedTasks };
          }
          if (!saved && curIdx >= 0) {
            changed = true;
            const curTask = space.linkedTasks[curIdx]!;
            if (!adjustedTotals && !space.archived) {
              totals = adjustSpaceTotals(totals, curTask.status, null);
              adjustedTotals = true;
            }
            return {
              ...space,
              linkedTasks: space.linkedTasks.filter(task => task.itemId !== targetId),
            };
          }
          return space;
        });

        return changed ? { ...current, spaces, totals } : current;
      });
    }
  }

  for (const [key, data] of snapshot.taskContext) {
    queryClient.setQueryData(key, data);
  }
}

let mutationSeq = 0;

/** Generates a globally unique client mutation requestId. */
export function nextMutationRequestId(prefix = "mut"): string {
  return `${prefix}-${Date.now().toString(36)}-${(++mutationSeq).toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function itemIdFromOperation(operation: WriteBoardInput["operation"]): string | undefined {
  if ("id" in operation && typeof operation.id === "string") return operation.id;
  return undefined;
}

export interface WriteBoardMutationOptions {
  queryClient: QueryClient;
  hostId: string;
  projectId: string;
  operation: WriteBoardInput["operation"];
  /** RPC executor (either `useRpc(writeBoardRpc)` or `(input) => callRpc(writeBoardRpc, input)`). */
  execute: (input: WriteBoardInput) => Promise<WriteBoardOutput>;
  /** Optional explicit queue key (defaults to `operation.id` or `projectId`). */
  queueKey?: string;
  /** Optional requestId override (otherwise generated automatically). */
  requestId?: string;
  /** Optional requestId prefix when auto-generating. */
  requestPrefix?: string;
  /** When true, skips concurrent duplicate writes on the exact same `queueKey` while allowing other items in parallel. */
  dedupe?: boolean;
  /** Whether to request compact server responses (defaults to `operation.type !== "emptyTrash"`). */
  compactResponse?: boolean;
  /** Optional optimistic cache patch applied immediately in `onMutate` alongside `writeEpoch` bump. */
  optimisticPatch?: Omit<ItemCachePatch, "bumpWriteEpoch">;
  /** Optional follow-up query invalidation options on success. */
  invalidate?: InvalidateProjectNotesOptions | false;
  /** Additional task-context IDs to invalidate (e.g. old/new parent on reparent). */
  extraInvalidateItemIds?: readonly string[];
}

export interface WriteBoardMutationResult {
  response: WriteBoardOutput;
  item: BoardItem | null;
  itemId: string;
}

export interface UndoTransitionMutationOptions {
  queryClient: QueryClient;
  hostId: string;
  projectId: string;
  itemId: string;
  execute: (input: { projectId: string; itemId: string }) => Promise<{ ok: true; restoredStatus: BoardItem["status"] }>;
  dedupe?: boolean;
}

/**
 * Single authoritative task mutation coordinator with a **per-item serial queue** (`Map<string, Promise<unknown>>`).
 *
 * - Writes to different items execute concurrently (clicking Task B while Task A saves NEVER drops Task B).
 * - Writes to the same item serialize in FIFO order (or deduplicate when `dedupe: true`).
 * - Immediately bumps `writeEpoch` in `onMutate`, snapshots caches for automatic rollback on failure,
 *   marks own `requestId` for push echo deduplication, and patches `dashboard`, `space-inbox`, and `task-context` in place.
 */
export class TaskMutationService {
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly activeKeys = new Set<string>();
  private readonly pendingFingerprints = new Map<string, Set<string>>();
  private readonly listeners = new Set<() => void>();

  private emitBusyChange(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch {
        // Isolate subscriber exceptions.
      }
    }
  }

  /** Subscribes to per-item busy-set changes. */
  subscribeBusy(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Returns true when a mutation is currently queued or running for `queueKey`. */
  isBusy(queueKey: string): boolean {
    return this.activeKeys.has(queueKey);
  }

  /** Returns a fresh snapshot of currently active queue keys. */
  getBusyKeys(): Set<string> {
    return new Set(this.activeKeys);
  }

  /**
   * Enqueues work on a per-key serial queue.
   * - Different keys run concurrently immediately (never blocks Task B while Task A saves).
   * - An idle queue starts synchronously (zero extra microtask delay for optimistic UI & RPC start).
   * - Same key executes strictly sequentially (or skips when `dedupe: true` or identical `fingerprint` is already pending).
   */
  enqueue<T>(
    queueKey: string,
    task: () => Promise<T>,
    options?: { dedupe?: boolean; fingerprint?: string },
  ): Promise<T | null> {
    if (options?.dedupe && this.activeKeys.has(queueKey)) {
      return Promise.resolve(null);
    }
    const fp = options?.fingerprint;
    if (fp) {
      let fps = this.pendingFingerprints.get(queueKey);
      if (fps?.has(fp)) {
        return Promise.resolve(null);
      }
      if (!fps) {
        fps = new Set();
        this.pendingFingerprints.set(queueKey, fps);
      }
      fps.add(fp);
    }

    const previous = this.queues.get(queueKey);
    let releaseQueued!: () => void;
    const gate = new Promise<void>(resolve => {
      releaseQueued = resolve;
    });

    const tail = previous
      ? previous.catch(() => undefined).then(() => gate)
      : gate;
    this.queues.set(queueKey, tail);

    this.activeKeys.add(queueKey);
    this.emitBusyChange();

    const run = async (): Promise<T> => {
      try {
        return await task();
      } finally {
        if (fp) {
          const fps = this.pendingFingerprints.get(queueKey);
          fps?.delete(fp);
          if (fps && fps.size === 0) this.pendingFingerprints.delete(queueKey);
        }
        releaseQueued();
        if (this.queues.get(queueKey) === tail) {
          this.queues.delete(queueKey);
          this.activeKeys.delete(queueKey);
          this.emitBusyChange();
        }
      }
    };

    return previous ? previous.catch(() => undefined).then(run) : run();
  }

  /** Executes a `writeBoardRpc` mutation with per-item queueing, optimistic cache patch, `writeEpoch` bump, and rollback. */
  async writeBoard(options: WriteBoardMutationOptions): Promise<WriteBoardMutationResult | null> {
    const targetItemId = itemIdFromOperation(options.operation);
    const queueKey = options.queueKey ?? targetItemId ?? options.projectId;
    const fingerprint = options.operation.type === "create"
      ? undefined
      : JSON.stringify({ projectId: options.projectId, operation: options.operation });

    return this.enqueue<WriteBoardMutationResult>(
      queueKey,
      async () => {
        const { queryClient, hostId, projectId, operation } = options;
        const snapshot = snapshotCaches(queryClient, hostId, targetItemId ?? options.optimisticPatch?.itemId);

        // onMutate: immediately bump writeEpoch and apply any optimistic field patch across all 3 caches.
        applyItemPatchToCaches(queryClient, hostId, {
          ...(options.optimisticPatch ?? { itemId: targetItemId ?? "", projectId }),
          bumpWriteEpoch: true,
        });

        const reqId = options.requestId ?? nextMutationRequestId(options.requestPrefix ?? operation.type);
        markOwnMutationRequestId(hostId, reqId);

        try {
          const compactResponse = options.compactResponse ?? (operation.type !== "emptyTrash");
          const response = await options.execute({
            projectId,
            requestId: reqId,
            operation,
            ...(compactResponse ? { compactResponse: true } : {}),
          });

          const resolvedItemId = targetItemId ?? response.itemId ?? "";
          const resolvedItem = response.item
            ?? response.board?.items?.find(candidate => candidate.id === resolvedItemId)
            ?? null;

          applyItemPatchToCaches(queryClient, hostId, {
            itemId: resolvedItemId,
            projectId,
            item: resolvedItem,
            boardPatch: response,
            ...(operation.type === "delete" ? { deleted: "soft" as const } : {}),
            ...(operation.type === "purge" ? { deleted: "purge" as const } : {}),
          });

          if (options.invalidate !== false && options.invalidate !== undefined) {
            await invalidateProjectNotesQueries(queryClient, hostId, {
              ...(resolvedItemId ? { itemId: resolvedItemId } : {}),
              ...options.invalidate,
            });
          }

          if (options.extraInvalidateItemIds?.length) {
            await Promise.all(
              options.extraInvalidateItemIds.map(extraId =>
                queryClient.invalidateQueries({ queryKey: queryKeys.taskContext(hostId, extraId) }),
              ),
            );
          }

          return {
            response,
            item: resolvedItem,
            itemId: resolvedItemId,
          };
        } catch (error) {
          restoreCacheSnapshot(queryClient, snapshot);
          throw error;
        }
      },
      { dedupe: options.dedupe, fingerprint },
    );
  }

  /** Executes `undoTaskTransitionRpc` on the item's serial queue with rollback protection and cache invalidation. */
  async undoAutoTransition(
    options: UndoTransitionMutationOptions,
  ): Promise<{ ok: true; restoredStatus: BoardItem["status"] } | null> {
    return this.enqueue(
      options.itemId,
      async () => {
        const { queryClient, hostId, projectId, itemId } = options;
        const snapshot = snapshotCaches(queryClient, hostId, itemId);
        applyItemPatchToCaches(queryClient, hostId, { itemId, projectId, bumpWriteEpoch: true });
        try {
          const res = await options.execute({ projectId, itemId });
          applyItemPatchToCaches(queryClient, hostId, {
            itemId,
            projectId,
            fields: { status: res.restoredStatus },
          });
          await invalidateProjectNotesQueries(queryClient, hostId, { itemId });
          return res;
        } catch (error) {
          restoreCacheSnapshot(queryClient, snapshot);
          throw error;
        }
      },
      { dedupe: options.dedupe },
    );
  }
}

/** Helper creating a `writeBoard` executor from a generic `CallRpc` dispatcher. */
export function writeBoardExecutorFromCallRpc(callRpc: CallRpc) {
  return (input: WriteBoardInput) => callRpc(writeBoardRpc, input);
}

/** Helper creating an `undoTaskTransition` executor from a generic `CallRpc` dispatcher. */
export function undoTransitionExecutorFromCallRpc(callRpc: CallRpc) {
  return (input: { projectId: string; itemId: string }) => callRpc(undoTaskTransitionRpc, input);
}

const SERVICES_SLOT = "__paseoProjectNotesMutationServicesV1";
const servicesByQueryClient = new WeakMap<QueryClient, Map<string, TaskMutationService>>();

/**
 * Returns the shared per-host `TaskMutationService`.
 * When `queryClient` is supplied, scopes the service to `(queryClient, hostId)` so all surfaces sharing
 * the host/plugin `QueryClient` share one queue while isolated test `QueryClient`s never bleed state.
 */
export function getTaskMutationService(hostId: string, queryClient?: QueryClient): TaskMutationService {
  const key = hostId || "default";
  if (queryClient) {
    let byHost = servicesByQueryClient.get(queryClient);
    if (!byHost) {
      byHost = new Map();
      servicesByQueryClient.set(queryClient, byHost);
    }
    let service = byHost.get(key);
    if (!service) {
      service = new TaskMutationService();
      byHost.set(key, service);
    }
    return service;
  }
  const g = globalThis as typeof globalThis & { [SERVICES_SLOT]?: Map<string, TaskMutationService> };
  if (!g[SERVICES_SLOT]) {
    g[SERVICES_SLOT] = new Map<string, TaskMutationService>();
  }
  let service = g[SERVICES_SLOT]!.get(key);
  if (!service) {
    service = new TaskMutationService();
    g[SERVICES_SLOT]!.set(key, service);
  }
  return service;
}

/** Clears cached per-host mutation services (primarily for test isolation). */
export function resetTaskMutationServices(): void {
  const g = globalThis as typeof globalThis & { [SERVICES_SLOT]?: Map<string, TaskMutationService> };
  g[SERVICES_SLOT]?.clear();
}
