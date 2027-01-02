import type { QueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { BoardItem, NoteFields } from "../../shared/board";
import { t } from "../../shared/text";
import { computeDemoteParent, computePromoteParent } from "../../shared/tree";
import type { CallRpc } from "../canvas/types";
import {
  getTaskMutationService,
  undoTransitionExecutorFromCallRpc,
  writeBoardExecutorFromCallRpc,
} from "../mutations/task-mutation-service";
import { nextTaskStatus, type Status } from "../primitives/task-status";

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

/**
 * Only ask for confirmation before marking a task done when a linked agent session is actively running.
 * Idle linked Spaces and normal tasks complete in a single tap without modal friction.
 */
export function shouldConfirmMarkDone(opts: {
  activeSpaceCount?: number;
  hasRunningAgent?: boolean;
}): boolean {
  return opts.hasRunningAgent === true;
}

/**
 * Unified task mutation hook routed through `TaskMutationService`:
 * per-item concurrency tracking (`busyIds`), optimistic cache patching (`applyItemPatchToCaches`) with
 * `writeEpoch` bump & automatic rollback on error, and host-scoped TanStack Query invalidation.
 */
export function useTaskMutations(deps: UseTaskMutationsDeps) {
  const depsRef = useRef(deps);
  depsRef.current = deps;

  const service = useMemo(() => getTaskMutationService(deps.hostId, deps.queryClient), [deps.hostId, deps.queryClient]);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => service.getBusyKeys());
  useEffect(() => {
    setBusyIds(service.getBusyKeys());
    return service.subscribeBusy(() => {
      if (mountedRef.current) setBusyIds(service.getBusyKeys());
    });
  }, [service]);

  const reportError = useCallback((error: unknown) => {
    const msg = error instanceof Error && error.message ? error.message : t("board.operationFailed");
    if (mountedRef.current) depsRef.current.onError?.(msg);
  }, []);

  const updateFields = useCallback(async (
    item: TaskMutationTarget,
    fields: Partial<NoteFields>,
    prefix: string,
    extraInvalidateIds?: readonly string[],
  ): Promise<BoardItem | null> => {
    const { callRpc, queryClient, hostId } = depsRef.current;
    try {
      const result = await service.writeBoard({
        queryClient,
        hostId,
        projectId: item.projectId,
        queueKey: item.id,
        requestPrefix: prefix,
        dedupe: true,
        compactResponse: true,
        execute: writeBoardExecutorFromCallRpc(callRpc),
        operation: {
          type: "update",
          id: item.id,
          expectedRevision: item.revision,
          fields,
        },
        optimisticPatch: {
          itemId: item.id,
          projectId: item.projectId,
          fields,
        },
        invalidate: { itemId: item.id },
        extraInvalidateItemIds: extraInvalidateIds,
      });
      if (!result) return null;
      if (mountedRef.current) depsRef.current.onMutated?.();
      return result.item;
    } catch (error) {
      reportError(error);
      return null;
    }
  }, [service, reportError]);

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

  const deleteTaskWithRevision = useCallback(async (
    item: TaskMutationTarget,
  ): Promise<{ ok: true; revision: number } | { ok: false }> => {
    const { callRpc, queryClient, hostId } = depsRef.current;
    try {
      const result = await service.writeBoard({
        queryClient,
        hostId,
        projectId: item.projectId,
        queueKey: item.id,
        requestPrefix: "delete",
        dedupe: true,
        compactResponse: true,
        execute: writeBoardExecutorFromCallRpc(callRpc),
        operation: {
          type: "delete",
          id: item.id,
          expectedRevision: item.revision,
        },
        optimisticPatch: {
          itemId: item.id,
          projectId: item.projectId,
          deleted: "soft",
        },
        invalidate: { itemId: item.id },
        extraInvalidateItemIds: item.parentId ? [item.parentId] : undefined,
      });
      if (!result) return { ok: false };
      if (mountedRef.current) depsRef.current.onMutated?.();
      const postRevision =
        result.item?.revision
        ?? result.response.board?.items?.find(entry => entry.id === item.id)?.revision
        ?? item.revision + 1;
      return { ok: true, revision: postRevision };
    } catch (error) {
      reportError(error);
      return { ok: false };
    }
  }, [service, reportError]);

  const deleteTask = useCallback(async (item: TaskMutationTarget): Promise<boolean> => {
    const res = await deleteTaskWithRevision(item);
    return res.ok;
  }, [deleteTaskWithRevision]);

  const restoreTask = useCallback(async (
    projectId: string,
    itemId: string,
    expectedRevision: number,
    extra?: { parentId?: string | null },
  ): Promise<BoardItem | null> => {
    const { callRpc, queryClient, hostId } = depsRef.current;
    try {
      const result = await service.writeBoard({
        queryClient,
        hostId,
        projectId,
        queueKey: itemId,
        requestPrefix: "restore",
        dedupe: true,
        compactResponse: true,
        execute: writeBoardExecutorFromCallRpc(callRpc),
        operation: {
          type: "restore",
          id: itemId,
          expectedRevision,
        },
        invalidate: { itemId },
        extraInvalidateItemIds: extra?.parentId ? [extra.parentId] : undefined,
      });
      if (!result) return null;
      if (mountedRef.current) depsRef.current.onMutated?.();
      return result.item ?? result.response.board?.items?.find(entry => entry.id === itemId) ?? null;
    } catch (error) {
      reportError(error);
      return null;
    }
  }, [service, reportError]);

  const undoAutoTransition = useCallback(async (
    item: Pick<TaskMutationTarget, "id" | "projectId">,
  ): Promise<{ ok: true; restoredStatus: Status } | null> => {
    const { callRpc, queryClient, hostId } = depsRef.current;
    try {
      const res = await service.undoAutoTransition({
        queryClient,
        hostId,
        projectId: item.projectId,
        itemId: item.id,
        dedupe: true,
        execute: undoTransitionExecutorFromCallRpc(callRpc),
      });
      if (res && mountedRef.current) depsRef.current.onMutated?.();
      return res;
    } catch (error) {
      reportError(error);
      return null;
    }
  }, [service, reportError]);

  const createSubtask = useCallback(async (
    parent: Pick<TaskMutationTarget, "id" | "projectId"> & { poolId?: string | null; repoId?: string | null },
    fields: CreateSubtaskFields,
  ): Promise<{ itemId: string; projectId: string } | null> => {
    const title = fields.title.trim();
    if (!title) return null;
    const { callRpc, queryClient, hostId } = depsRef.current;
    try {
      const result = await service.writeBoard({
        queryClient,
        hostId,
        projectId: parent.projectId,
        queueKey: parent.id,
        requestPrefix: "subtask",
        dedupe: true,
        compactResponse: true,
        execute: writeBoardExecutorFromCallRpc(callRpc),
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
        invalidate: { itemId: parent.id },
      });
      if (!result) return null;
      if (mountedRef.current) depsRef.current.onMutated?.();
      return { itemId: result.itemId, projectId: parent.projectId };
    } catch (error) {
      reportError(error);
      return null;
    }
  }, [service, reportError]);

  return useMemo(
    () => ({
      setStatus,
      cycleStatus,
      reparent,
      promote,
      demote,
      moveToPool,
      deleteTask,
      deleteTaskWithRevision,
      restoreTask,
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
      deleteTaskWithRevision,
      restoreTask,
      undoAutoTransition,
      createSubtask,
      busyIds,
    ],
  );
}
