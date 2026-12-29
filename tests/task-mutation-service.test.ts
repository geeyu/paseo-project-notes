import { afterEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { create } from "react-test-renderer";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { BoardItem, WriteBoardInput } from "../shared/board";
import type { SpaceInboxSnapshot } from "../shared/space-checklist";
import {
  TaskMutationService,
  applyItemPatchToCaches,
  resetTaskMutationServices,
  type WriteBoardOutput,
} from "../client/mutations/task-mutation-service";
import {
  disposePluginQueryClient,
  getPluginQueryClient,
  isOwnMutationRequestId,
  queryKeys,
  usePluginQueryClient,
} from "../client/queries/keys";
import { mergeDashboard, type DashboardData } from "../client/sync";

function makeItem(id: string, patch: Partial<BoardItem> = {}): BoardItem {
  return {
    id,
    projectId: "prj_1",
    kind: "task",
    title: `Task ${id}`,
    body: "Body",
    status: "todo",
    priority: "normal",
    pinned: false,
    tags: [],
    due: null,
    source: null,
    parentId: null,
    poolId: "pool_1",
    repoId: "repo_1",
    workType: "requirement",
    completedAt: null,
    revision: 1,
    createdAt: "2026-12-29T00:00:00.000Z",
    updatedAt: "2026-12-29T00:00:00.000Z",
    deletedAt: null,
    ...patch,
  };
}

function makeDashboard(items: BoardItem[], writeEpoch = 0): DashboardData {
  return {
    revision: "rev-1",
    changedAt: 1_000,
    projects: [{ id: "prj_1", name: "Core", path: "/core" }],
    boards: [{ projectId: "prj_1", revision: 1, items, trashCount: 0 }],
    writeEpoch,
  };
}

function makeSpaceInbox(items: BoardItem[]): SpaceInboxSnapshot {
  return {
    generatedAt: "2026-12-29T00:00:00.000Z",
    needsYou: [],
    spaces: [
      {
        workspaceId: "wks_1",
        title: "Space 1",
        archived: false,
        linkedDesigns: [],
        updatedAt: "2026-12-29T00:00:00.000Z",
        linkedTasks: items.map(item => ({
          projectId: item.projectId,
          itemId: item.id,
          parentId: item.parentId ?? null,
          title: item.title,
          body: item.body,
          status: item.status,
          workType: item.workType ?? "requirement",
          priority: item.priority,
          pinned: item.pinned,
          poolId: item.poolId ?? null,
          repoId: item.repoId ?? null,
          revision: item.revision,
          designRefs: [],
          createdAt: item.createdAt,
          updatedAt: item.updatedAt,
        })),
      },
    ],
    totals: {
      needsYouCount: 0,
      activeSpaces: 1,
      activeTasks: items.filter(i => i.status !== "done").length,
      inboxTasks: items.filter(i => i.status === "inbox").length,
      todoTasks: items.filter(i => i.status === "todo").length,
      doingTasks: items.filter(i => i.status === "doing").length,
      doneTasks: items.filter(i => i.status === "done").length,
    },
  };
}

const clients: QueryClient[] = [];
function createClient(): QueryClient {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.push(qc);
  return qc;
}

afterEach(() => {
  while (clients.length > 0) clients.pop()!.clear();
  resetTaskMutationServices();
  disposePluginQueryClient();
});

describe("applyItemPatchToCaches", () => {
  it("patches dashboard, space-inbox (with totals deltas), and task-context (both task & item shapes) in place", () => {
    const qc = createClient();
    const hostId = "host-1";
    const taskA = makeItem("task-a", { status: "todo", priority: "normal" });
    const taskB = makeItem("task-b", { status: "doing", priority: "normal" });

    const dashKey = [...queryKeys.dashboard(hostId), "zh-CN"] as const;
    const inboxKey = queryKeys.spaceInbox(hostId, "wks_1");
    const ctxKeyA = queryKeys.taskContext(hostId, "task-a");
    const ctxKeyB = queryKeys.taskContext(hostId, "task-b");

    qc.setQueryData(dashKey, makeDashboard([taskA, taskB], 2));
    qc.setQueryData(inboxKey, makeSpaceInbox([taskA, taskB]));
    // Detail/Editor shape `{ task }`
    qc.setQueryData(ctxKeyA, { task: taskA, ancestors: [], linkedSpaces: [], linkedDesigns: [] });
    // TaskDialog shape `{ item }`
    qc.setQueryData(ctxKeyB, { item: taskB, ancestors: [], linkedSpaces: [], linkedDesigns: [], fromFallback: false });

    applyItemPatchToCaches(qc, hostId, {
      itemId: "task-a",
      projectId: "prj_1",
      fields: { status: "done", priority: "high" },
      bumpWriteEpoch: true,
      at: "2026-12-29T12:00:00.000Z",
    });

    const dash = qc.getQueryData<DashboardData>(dashKey)!;
    expect(dash.writeEpoch).toBe(3);
    expect(dash.boards[0]!.items.find(i => i.id === "task-a")).toMatchObject({
      status: "done",
      priority: "high",
      completedAt: "2026-12-29T12:00:00.000Z",
    });

    const inbox = qc.getQueryData<SpaceInboxSnapshot>(inboxKey)!;
    expect(inbox.spaces[0]!.linkedTasks.find(t => t.itemId === "task-a")).toMatchObject({
      status: "done",
      priority: "high",
    });
    expect(inbox.totals).toMatchObject({
      todoTasks: 0,
      doingTasks: 1,
      doneTasks: 1,
      activeTasks: 1,
    });

    const ctxA = qc.getQueryData<{ task: BoardItem | null }>(ctxKeyA)!;
    expect(ctxA.task).toMatchObject({ status: "done", priority: "high" });

    // Soft-delete task-b patches TaskDialog `{ item }` shape and removes from space-inbox.
    applyItemPatchToCaches(qc, hostId, {
      itemId: "task-b",
      projectId: "prj_1",
      deleted: "soft",
      at: "2026-12-29T12:05:00.000Z",
    });
    const ctxB = qc.getQueryData<{ item: BoardItem | null }>(ctxKeyB)!;
    expect(ctxB.item).toBeNull();
    const inboxAfterDelete = qc.getQueryData<SpaceInboxSnapshot>(inboxKey)!;
    expect(inboxAfterDelete.spaces[0]!.linkedTasks.map(t => t.itemId)).toEqual(["task-a"]);
    expect(inboxAfterDelete.totals.doingTasks).toBe(0);
    expect(inboxAfterDelete.totals.activeTasks).toBe(0);
  });
});

describe("TaskMutationService per-item serial queue, writeEpoch fence, and rollback", () => {
  it("runs Task B concurrently while Task A is saving (never drops Task B) and serializes same-item writes in FIFO order", async () => {
    const qc = createClient();
    const hostId = "host-queue";
    const service = new TaskMutationService();
    const taskA = makeItem("task-a", { status: "todo", revision: 1 });
    const taskB = makeItem("task-b", { status: "todo", revision: 1 });

    const dashKey = [...queryKeys.dashboard(hostId), "zh-CN"] as const;
    qc.setQueryData(dashKey, makeDashboard([taskA, taskB], 0));

    const started: string[] = [];
    const resolvers = new Map<string, (out: WriteBoardOutput) => void>();

    const execute = vi.fn((input: WriteBoardInput) => {
      const op = input.operation as { id: string; fields: { status: BoardItem["status"] } };
      const tag = `${op.id}:${op.fields.status}`;
      started.push(tag);
      expect(input.compactResponse).toBe(true);
      expect(isOwnMutationRequestId(hostId, input.requestId)).toBe(true);
      return new Promise<WriteBoardOutput>(resolve => {
        resolvers.set(tag, resolve);
      });
    });

    // Fire Task A -> doing, Task A -> done (same item, must queue!), AND Task B -> doing (different item, must run immediately!).
    const pA1 = service.writeBoard({
      queryClient: qc,
      hostId,
      projectId: "prj_1",
      execute,
      operation: { type: "update", id: "task-a", expectedRevision: 1, fields: { status: "doing" } },
      optimisticPatch: { itemId: "task-a", projectId: "prj_1", fields: { status: "doing" } },
    });
    const pA2 = service.writeBoard({
      queryClient: qc,
      hostId,
      projectId: "prj_1",
      execute,
      operation: { type: "update", id: "task-a", expectedRevision: 2, fields: { status: "done" } },
      optimisticPatch: { itemId: "task-a", projectId: "prj_1", fields: { status: "done" } },
    });
    const pB = service.writeBoard({
      queryClient: qc,
      hostId,
      projectId: "prj_1",
      execute,
      operation: { type: "update", id: "task-b", expectedRevision: 1, fields: { status: "doing" } },
      optimisticPatch: { itemId: "task-b", projectId: "prj_1", fields: { status: "doing" } },
    });

    // Wait a microtask for queue starters to execute.
    await Promise.resolve();
    // Task A1 and Task B both started concurrently; Task A2 waits behind Task A1!
    expect(started).toEqual(["task-a:doing", "task-b:doing"]);
    expect(service.isBusy("task-a")).toBe(true);
    expect(service.isBusy("task-b")).toBe(true);

    // onMutate bumped writeEpoch immediately so a stale poll captured at epoch 0 is fenced off!
    const currentDash = qc.getQueryData<DashboardData>(dashKey)!;
    expect(currentDash.writeEpoch).toBeGreaterThanOrEqual(2);
    const mergedStale = mergeDashboard(
      currentDash,
      { revision: "rev-0", boards: [{ projectId: "prj_1", revision: 1, items: [taskA, taskB] }] },
      Date.now(),
      0,
    );
    expect(mergedStale).toBe(currentDash);

    // Resolve Task B while Task A1 is still pending -> Task B completes independently!
    const updatedB = { ...taskB, status: "doing" as const, revision: 2 };
    resolvers.get("task-b:doing")!({
      board: { projectId: "prj_1", revision: 2, items: [updatedB] },
      compact: true,
      item: updatedB,
      itemId: "task-b",
      replayed: false,
      boardRevision: 2,
      dashboardRevision: "rev-2",
    });
    const resB = await pB;
    expect(resB?.item?.status).toBe("doing");
    expect(service.isBusy("task-b")).toBe(false);
    expect(service.isBusy("task-a")).toBe(true);

    // Resolve Task A1 -> Task A2 immediately starts next in serial order!
    const updatedA1 = { ...taskA, status: "doing" as const, revision: 2 };
    resolvers.get("task-a:doing")!({
      board: { projectId: "prj_1", revision: 3, items: [updatedA1] },
      compact: true,
      item: updatedA1,
      itemId: "task-a",
      replayed: false,
      boardRevision: 3,
      dashboardRevision: "rev-3",
    });
    await pA1;
    await Promise.resolve();
    expect(started).toEqual(["task-a:doing", "task-b:doing", "task-a:done"]);

    const updatedA2 = { ...updatedA1, status: "done" as const, revision: 3 };
    resolvers.get("task-a:done")!({
      board: { projectId: "prj_1", revision: 4, items: [updatedA2] },
      compact: true,
      item: updatedA2,
      itemId: "task-a",
      replayed: false,
      boardRevision: 4,
      dashboardRevision: "rev-4",
    });
    const resA2 = await pA2;
    expect(resA2?.item?.status).toBe("done");
    expect(service.isBusy("task-a")).toBe(false);
  });

  it("rolls back dashboard, space-inbox, and task-context caches cleanly when RPC rejects", async () => {
    const qc = createClient();
    const hostId = "host-rollback";
    const service = new TaskMutationService();
    const taskA = makeItem("task-a", { status: "todo", revision: 1 });

    const dashKey = [...queryKeys.dashboard(hostId), "zh-CN"] as const;
    const inboxKey = queryKeys.spaceInbox(hostId, "wks_1");
    const ctxKey = queryKeys.taskContext(hostId, "task-a");

    qc.setQueryData(dashKey, makeDashboard([taskA], 1));
    qc.setQueryData(inboxKey, makeSpaceInbox([taskA]));
    qc.setQueryData(ctxKey, { item: taskA, ancestors: [], linkedSpaces: [], linkedDesigns: [], fromFallback: false });

    let rejectRpc!: (err: Error) => void;
    const promise = service.writeBoard({
      queryClient: qc,
      hostId,
      projectId: "prj_1",
      execute: () => new Promise<WriteBoardOutput>((_, reject) => { rejectRpc = reject; }),
      operation: { type: "update", id: "task-a", expectedRevision: 1, fields: { status: "done" } },
      optimisticPatch: { itemId: "task-a", projectId: "prj_1", fields: { status: "done" } },
    });

    await Promise.resolve();
    // Optimistically patched across all 3 caches while in flight.
    expect(qc.getQueryData<DashboardData>(dashKey)!.boards[0]!.items[0]!.status).toBe("done");
    expect(qc.getQueryData<DashboardData>(dashKey)!.writeEpoch).toBe(2);
    expect(qc.getQueryData<SpaceInboxSnapshot>(inboxKey)!.spaces[0]!.linkedTasks[0]!.status).toBe("done");
    expect(qc.getQueryData<{ item: BoardItem }>(ctxKey)!.item.status).toBe("done");

    // Server rejects -> all 3 caches roll back to pre-mutation snapshot!
    rejectRpc(new Error("revision conflict"));
    await expect(promise).rejects.toThrow("revision conflict");

    expect(qc.getQueryData<DashboardData>(dashKey)!.boards[0]!.items[0]!.status).toBe("todo");
    expect(qc.getQueryData<DashboardData>(dashKey)!.writeEpoch).toBe(1);
    expect(qc.getQueryData<SpaceInboxSnapshot>(inboxKey)!.spaces[0]!.linkedTasks[0]!.status).toBe("todo");
    expect(qc.getQueryData<{ item: BoardItem }>(ctxKey)!.item.status).toBe("todo");
    expect(service.isBusy("task-a")).toBe(false);
  });

  it("rolls back ONLY failed itemA while preserving concurrent sibling itemB's committed server state", async () => {
    const qc = createClient();
    const hostId = "host-concurrent-rollback";
    const service = new TaskMutationService();
    const taskA = makeItem("task-a", { status: "todo", title: "Task A original", revision: 1 });
    const taskB = makeItem("task-b", { status: "todo", title: "Task B original", revision: 1 });

    const dashKey = [...queryKeys.dashboard(hostId), "zh-CN"] as const;
    const inboxKey = queryKeys.spaceInbox(hostId, "wks_1");
    const ctxKeyA = queryKeys.taskContext(hostId, "task-a");
    const ctxKeyB = queryKeys.taskContext(hostId, "task-b");

    qc.setQueryData(dashKey, makeDashboard([taskA, taskB], 1));
    qc.setQueryData(inboxKey, makeSpaceInbox([taskA, taskB]));
    qc.setQueryData(ctxKeyA, { task: taskA, ancestors: [], linkedSpaces: [], linkedDesigns: [] });
    qc.setQueryData(ctxKeyB, { item: taskB, ancestors: [], linkedSpaces: [], linkedDesigns: [], fromFallback: false });

    let rejectA!: (err: Error) => void;
    let resolveB!: (out: WriteBoardOutput) => void;

    // Start itemA (will fail later) and itemB (will succeed first) concurrently.
    const pA = service.writeBoard({
      queryClient: qc,
      hostId,
      projectId: "prj_1",
      execute: () => new Promise<WriteBoardOutput>((_, reject) => { rejectA = reject; }),
      operation: { type: "update", id: "task-a", expectedRevision: 1, fields: { status: "done" } },
      optimisticPatch: { itemId: "task-a", projectId: "prj_1", fields: { status: "done" } },
    });
    const pB = service.writeBoard({
      queryClient: qc,
      hostId,
      projectId: "prj_1",
      execute: () => new Promise<WriteBoardOutput>(resolve => { resolveB = resolve; }),
      operation: { type: "update", id: "task-b", expectedRevision: 1, fields: { status: "doing" } },
      optimisticPatch: { itemId: "task-b", projectId: "prj_1", fields: { status: "doing" } },
    });

    await Promise.resolve();
    expect(qc.getQueryData<DashboardData>(dashKey)!.writeEpoch).toBe(3);

    // Sibling itemB succeeds first with authoritative server state.
    const committedB = { ...taskB, status: "doing" as const, title: "Task B committed", revision: 2 };
    resolveB({
      board: { projectId: "prj_1", revision: 2, items: [committedB] },
      compact: true,
      item: committedB,
      itemId: "task-b",
      replayed: false,
      boardRevision: 2,
      dashboardRevision: "rev-2",
    });
    const resB = await pB;
    expect(resB?.item).toEqual(committedB);
    const epochAfterB = qc.getQueryData<DashboardData>(dashKey)!.writeEpoch!;
    expect(epochAfterB).toBeGreaterThanOrEqual(4);

    // Now itemA fails -> rollback must restore ONLY itemA, leaving itemB 100% untouched!
    rejectA(new Error("itemA revision conflict"));
    await expect(pA).rejects.toThrow("itemA revision conflict");

    const dash = qc.getQueryData<DashboardData>(dashKey)!;
    expect(dash.writeEpoch).toBe(epochAfterB);
    expect(dash.boards[0]!.items.find(i => i.id === "task-a")).toMatchObject({
      status: "todo",
      title: "Task A original",
      revision: 1,
    });
    expect(dash.boards[0]!.items.find(i => i.id === "task-b")).toEqual(committedB);

    const inbox = qc.getQueryData<SpaceInboxSnapshot>(inboxKey)!;
    expect(inbox.spaces[0]!.linkedTasks.find(t => t.itemId === "task-a")).toMatchObject({
      status: "todo",
      title: "Task A original",
    });
    expect(inbox.spaces[0]!.linkedTasks.find(t => t.itemId === "task-b")).toMatchObject({
      status: "doing",
      title: "Task B committed",
      revision: 2,
    });
    expect(inbox.totals).toMatchObject({
      todoTasks: 1,
      doingTasks: 1,
      doneTasks: 0,
      activeTasks: 2,
    });

    expect(qc.getQueryData<{ task: BoardItem }>(ctxKeyA)!.task).toMatchObject({
      status: "todo",
      title: "Task A original",
    });
    expect(qc.getQueryData<{ item: BoardItem }>(ctxKeyB)!.item).toEqual(committedB);
    expect(service.isBusy("task-a")).toBe(false);
    expect(service.isBusy("task-b")).toBe(false);
  });

  it("re-inserts soft-deleted itemA on failure without reverting sibling itemB's committed update", async () => {
    const qc = createClient();
    const hostId = "host-soft-delete-rollback";
    const service = new TaskMutationService();
    const taskA = makeItem("task-a", { status: "todo", revision: 1 });
    const taskB = makeItem("task-b", { status: "todo", revision: 1 });

    const dashKey = [...queryKeys.dashboard(hostId), "zh-CN"] as const;
    const inboxKey = queryKeys.spaceInbox(hostId, "wks_1");
    qc.setQueryData(dashKey, makeDashboard([taskA, taskB], 1));
    qc.setQueryData(inboxKey, makeSpaceInbox([taskA, taskB]));

    let rejectA!: (err: Error) => void;
    let resolveB!: (out: WriteBoardOutput) => void;

    const pA = service.writeBoard({
      queryClient: qc,
      hostId,
      projectId: "prj_1",
      execute: () => new Promise<WriteBoardOutput>((_, reject) => { rejectA = reject; }),
      operation: { type: "delete", id: "task-a", expectedRevision: 1 },
      optimisticPatch: { itemId: "task-a", projectId: "prj_1", deleted: "soft" },
    });
    const pB = service.writeBoard({
      queryClient: qc,
      hostId,
      projectId: "prj_1",
      execute: () => new Promise<WriteBoardOutput>(resolve => { resolveB = resolve; }),
      operation: { type: "update", id: "task-b", expectedRevision: 1, fields: { status: "done" } },
      optimisticPatch: { itemId: "task-b", projectId: "prj_1", fields: { status: "done" } },
    });

    await Promise.resolve();
    const committedB = { ...taskB, status: "done" as const, revision: 2 };
    resolveB({
      board: { projectId: "prj_1", revision: 2, items: [committedB] },
      compact: true,
      item: committedB,
      itemId: "task-b",
      replayed: false,
      boardRevision: 2,
      dashboardRevision: "rev-2",
    });
    await pB;

    rejectA(new Error("delete denied"));
    await expect(pA).rejects.toThrow("delete denied");

    const dash = qc.getQueryData<DashboardData>(dashKey)!;
    expect(dash.boards[0]!.trashCount).toBe(0);
    expect(dash.boards[0]!.items.find(i => i.id === "task-a")?.deletedAt).toBeNull();
    expect(dash.boards[0]!.items.find(i => i.id === "task-b")).toEqual(committedB);

    const inbox = qc.getQueryData<SpaceInboxSnapshot>(inboxKey)!;
    expect(inbox.spaces[0]!.linkedTasks.map(t => t.itemId)).toEqual(["task-a", "task-b"]);
    expect(inbox.totals).toMatchObject({
      todoTasks: 1,
      doneTasks: 1,
      activeTasks: 1,
    });
  });
});

describe("getPluginQueryClient & usePluginQueryClient shared singleton", () => {
  it("returns one singleton outside QueryClientProvider and prefers ancestor provider when mounted inside one", async () => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    const singletonA = getPluginQueryClient();
    const singletonB = getPluginQueryClient();
    expect(singletonA).toBe(singletonB);

    let capturedOutside: QueryClient | null = null;
    let capturedInside: QueryClient | null = null;
    function Probe({ onClient }: { onClient: (c: QueryClient) => void }) {
      onClient(usePluginQueryClient());
      return null;
    }

    let r1!: ReturnType<typeof create>;
    await act(async () => {
      r1 = create(createElement(Probe, { onClient: c => { capturedOutside = c; } }));
    });
    expect(capturedOutside).toBe(singletonA);
    await act(async () => { r1.unmount(); });

    const hostClient = createClient();
    let r2!: ReturnType<typeof create>;
    await act(async () => {
      r2 = create(createElement(QueryClientProvider, { client: hostClient }, createElement(Probe, { onClient: c => { capturedInside = c; } })));
    });
    expect(capturedInside).toBe(hostClient);
    await act(async () => { r2.unmount(); });
  });
});
