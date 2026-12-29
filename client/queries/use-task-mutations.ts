import type { QueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { writeBoardRpc, type BoardItem, type NoteFields } from "../../shared/board";
import { undoTaskTransitionRpc } from "../../shared/reconcile";
import { t } from "../../shared/text";
import { computeDemoteParent, computePromoteParent } from "../../shared/tree";
import type { CallRpc } from "../canvas/types";
import { nextTaskStatus, type Status } from "../primitives/task-status";
import { invalidateProjectNotesQueries, markOwnMutationRequestId, queryKeys } from "./keys";

export interface TaskMutationTarget {
  id: string;
  projectId: string;
  revision: number;
  status?: Status;
  parentId?: string | null;
  poolId?: string | null;
  repoId?: string | null;
}

export interface CreateSubtaskFields {
  title: string;
  body?: string;
  status?: Status;
  workType?: NoteFields["workType"];
  priority?: NoteFields["priority"];
  poolId?: string | null;
  repoId?: string | null;
}

export interface UseTaskMutationsDeps {
  callRpc: CallRpc;
  queryClient: QueryClient;
  hostId: string;
  onMutated?: () => void;
  onError?: (msg: string) => void;
}

let mutationReqSeq = 0;
function nextRequestId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${(++mutationReqSeq).toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Only ask for confirmation before marking a task done when it has active linked Spaces or a running agent.
 * Normal tasks can be toggled with a single tap and zero modal friction.
 */
export function shouldConfirmMarkDone(opts: {
  activeSpaceCount?: number;
  hasRunningAgent?: boolean;
}): boolean {
  return (opts.activeSpaceCount ?? 0) > 0 || opts.hasRunningAgent === true;
}

/**
 * Unified task mutation hook backed by `writeBoardRpc` / `undoTaskTransitionRpc`,
 * per-item `busyIds` tracking, and automatic TanStack Query invalidation.
 */
export function useTaskMutations(deps: UseTaskMutationsDeps) {
  const depsRef = useRef(deps);
  depsRef.current = deps;

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const busyRef = useRef<Set<string>>(new Set());
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set());

  const runForItem = useCallback(async <T,>(
    itemId: string,
    fn: () => Promise<T>,
    opts?: { invalidateItemIds?: readonly string[] },
  ): Promise<T | null> => {
    if (busyRef.current.has(itemId)) return null;
    busyRef.current.add(itemId);
    if (mountedRef.current) setBusyIds(new Set(busyRef.current));
    try {
      const value = await fn();
      const { queryClient, hostId, onMutated } = depsRef.current;
      await invalidateProjectNotesQueries(queryClient, hostId, { itemId });
      if (opts?.invalidateItemIds?.length) {
        await Promise.all(
          opts.invalidateItemIds.map(extraId =>
            queryClient.invalidateQueries({ queryKey: queryKeys.taskContext(hostId, extraId) }),
          ),
        );
      }
      if (mountedRef.current) onMutated?.();
      return value;
    } catch (error) {
      const msg = error instanceof Error && error.message ? error.message : t("board.operationFailed");
      if (mountedRef.current) depsRef.current.onError?.(msg);
      return null;
    } finally {
      busyRef.current.delete(itemId);
      if (mountedRef.current) setBusyIds(new Set(busyRef.current));
    }
  }, []);

  const updateFields = useCallback(async (
    item: TaskMutationTarget,
    fields: Partial<NoteFields>,
    prefix: string,
    extraInvalidateIds?: readonly string[],
  ): Promise<BoardItem | null> => {
    return runForItem(
      item.id,
      async () => {
        const reqId = nextRequestId(prefix);
        markOwnMutationRequestId(depsRef.current.hostId, reqId);
        const res = await depsRef.current.callRpc(writeBoardRpc, {
          projectId: item.projectId,
          requestId: reqId,
          compactResponse: true,
          operation: {
            type: "update",
            id: item.id,
            expectedRevision: item.revision,
            fields,
          },
        });
        return res.item ?? res.board.items.find(candidate => candidate.id === item.id) ?? null;
      },
      extraInvalidateIds ? { invalidateItemIds: extraInvalidateIds } : undefined,
    );
  }, [runForItem]);

  const setStatus = useCallback(
    (item: TaskMutationTarget, status: Status) => updateFields(item, { status }, "status"),
    [updateFields],
  );

  const cycleStatus = useCallback(
    (item: TaskMutationTarget & { status: Status }) => setStatus(item, nextTaskStatus(item.status)),
    [setStatus],
  );

  const reparent = useCallback(
    (item: TaskMutationTarget, nextParentId: string | null) => {
      const extra: string[] = [];
      if (item.parentId) extra.push(item.parentId);
      if (nextParentId) extra.push(nextParentId);
      return updateFields(item, { parentId: nextParentId }, "reparent", extra);
    },
    [updateFields],
  );

  const promote = useCallback(
    (item: TaskMutationTarget, items?: readonly { id: string; parentId?: string | null }[]) => {
      if (items) {
        const nextParent = computePromoteParent(items, item.id);
        if (nextParent === undefined) return Promise.resolve(null);
        return reparent(item, nextParent);
      }
      if (!item.parentId) return Promise.resolve(null);
      return reparent(item, null);
    },
    [reparent],
  );

  const demote = useCallback(
    (
      item: TaskMutationTarget,
      targetOrItems: string | readonly { id: string; parentId?: string | null }[],
      orderedSiblingIds?: readonly string[],
    ) => {
      const nextParent = typeof targetOrItems === "string"
        ? targetOrItems
        : computeDemoteParent(
            targetOrItems,
            item.id,
            orderedSiblingIds ? { orderedSiblingIds } : {},
          );
      if (!nextParent) return Promise.resolve(null);
      return reparent(item, nextParent);
    },
    [reparent],
  );

  const moveToPool = useCallback(
    (item: TaskMutationTarget, poolId: string | null) => updateFields(item, { poolId }, "pool"),
    [updateFields],
  );

  const deleteTask = useCallback(async (item: TaskMutationTarget): Promise<boolean> => {
    const res = await runForItem(
      item.id,
      async () => {
        const reqId = nextRequestId("delete");
        markOwnMutationRequestId(depsRef.current.hostId, reqId);
        await depsRef.current.callRpc(writeBoardRpc, {
          projectId: item.projectId,
          requestId: reqId,
          compactResponse: true,
          operation: {
            type: "delete",
            id: item.id,
            expectedRevision: item.revision,
          },
        });
        return true;
      },
      item.parentId ? { invalidateItemIds: [item.parentId] } : undefined,
    );
    return res === true;
  }, [runForItem]);

  const undoAutoTransition = useCallback(async (
    item: Pick<TaskMutationTarget, "id" | "projectId">,
  ): Promise<{ ok: true; restoredStatus: Status } | null> => {
    return runForItem(item.id, () =>
      depsRef.current.callRpc(undoTaskTransitionRpc, {
        projectId: item.projectId,
        itemId: item.id,
      }),
    );
  }, [runForItem]);

  const createSubtask = useCallback(async (
    parent: Pick<TaskMutationTarget, "id" | "projectId"> & { poolId?: string | null; repoId?: string | null },
    fields: CreateSubtaskFields,
  ): Promise<{ itemId: string; projectId: string } | null> => {
    const title = fields.title.trim();
    if (!title) return null;
    return runForItem(
      parent.id,
      async () => {
        const reqId = nextRequestId("subtask");
        markOwnMutationRequestId(depsRef.current.hostId, reqId);
        const res = await depsRef.current.callRpc(writeBoardRpc, {
          projectId: parent.projectId,
          requestId: reqId,
          compactResponse: true,
          operation: {
            type: "create",
            fields: {
              kind: "task",
              title: title.slice(0, 160),
              body: fields.body ?? "",
              status: fields.status ?? "todo",
              priority: fields.priority ?? "normal",
              pinned: false,
              parentId: parent.id,
              poolId: fields.poolId !== undefined ? fields.poolId : (parent.poolId ?? null),
              repoId: fields.repoId !== undefined ? fields.repoId : (parent.repoId ?? null),
              workType: fields.workType ?? "requirement",
            },
          },
        });
        return { itemId: res.itemId, projectId: parent.projectId };
      },
    );
  }, [runForItem]);

  return useMemo(
    () => ({
      setStatus,
      cycleStatus,
      reparent,
      promote,
      demote,
      moveToPool,
      deleteTask,
      undoAutoTransition,
      createSubtask,
      busyIds,
    }),
    [
      setStatus,
      cycleStatus,
      reparent,
      promote,
      demote,
      moveToPool,
      deleteTask,
      undoAutoTransition,
      createSubtask,
      busyIds,
    ],
  );
}
