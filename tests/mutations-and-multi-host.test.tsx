import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, type ReactElement } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { QueryClient } from "@tanstack/react-query";
import type { PluginRpcContract } from "@getpaseo/plugin";
import type { BoardItem } from "../shared/board";
import type { ComposerNote } from "../shared/composer";
import type { WorkspaceStateEvent } from "../shared/reconcile";
import type { CallRpc } from "../client/canvas/types";
import type { TaskMutationTarget } from "../client/queries/use-task-mutations";

const hostMock = vi.hoisted(() => ({
  subscriptions: [] as Array<{
    contract: { name: string };
    input: { workspaceId: string };
    onEvent: (ev: WorkspaceStateEvent) => void;
  }>,
}));

vi.mock("react-native", () => ({
  View: "View",
  Text: "Text",
  Pressable: "Pressable",
  Platform: { OS: "web" },
  StyleSheet: { create: <T,>(value: T) => value, hairlineWidth: 1 },
}));

vi.mock("@getpaseo/plugin/client/ui", () => ({
  Icon: "Icon",
}));

vi.mock("@getpaseo/plugin/client", () => ({
  useSubscription: (
    contract: { name: string },
    input: { workspaceId: string },
    onEvent: (ev: WorkspaceStateEvent) => void,
  ) => {
    const existing = hostMock.subscriptions.find(
      entry => entry.contract === contract && entry.input.workspaceId === input.workspaceId,
    );
    if (existing) {
      existing.onEvent = onEvent;
      return;
    }
    hostMock.subscriptions.push({ contract, input, onEvent });
  },
}));

const {
  queryKeys,
  useHostWorkspaceStateInvalidation,
  useWorkspaceStateInvalidation,
} = await import("../client/queries/keys");
const {
  shouldConfirmMarkDone,
  useTaskMutations,
} = await import("../client/queries/use-task-mutations");
const {
  clearWorkbenchStoreCache,
  getWorkbenchStore,
  useWorkbenchState,
} = await import("../client/workbench-state");
const {
  filterCachedPrompts,
  readPromptCache,
  resetPromptCache,
  writePromptCache,
} = await import("../client/composer-cache");

const trackedRenderers = new Set<ReactTestRenderer>();
const trackedQueryClients: QueryClient[] = [];

function createTrackedQueryClient(): QueryClient {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  trackedQueryClients.push(client);
  return client;
}

async function mountNode(element: ReactElement): Promise<ReactTestRenderer> {
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(element);
  });
  trackedRenderers.add(renderer);
  return renderer;
}

function makeBoardItem(overrides: Partial<BoardItem> & { id: string }): BoardItem {
  return {
    projectId: "prj_alpha",
    kind: "task",
    title: `Task ${overrides.id}`,
    body: "",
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
    createdAt: "2026-12-20T00:00:00.000Z",
    updatedAt: "2026-12-20T00:00:00.000Z",
    deletedAt: null,
    ...overrides,
  };
}

function makeComposerNote(overrides: Partial<ComposerNote> & { id: string; title: string }): ComposerNote {
  return {
    projectId: "prj_alpha",
    projectName: "Alpha",
    revision: 1,
    kind: "prompt",
    body: `Body of ${overrides.title}`,
    status: "todo",
    priority: "normal",
    pinned: false,
    createdAt: "2026-12-20T00:00:00.000Z",
    updatedAt: "2026-12-20T00:00:00.000Z",
    deletedAt: null,
    ...overrides,
  };
}

function makeWorkspaceEvent(reason: WorkspaceStateEvent["reason"], version = 1): WorkspaceStateEvent {
  return {
    version,
    workspaceId: "wks_1",
    reason,
    at: "2026-12-29T08:00:00.000Z",
  };
}

beforeEach(() => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  hostMock.subscriptions.length = 0;
  clearWorkbenchStoreCache();
  resetPromptCache();
});

afterEach(async () => {
  for (const renderer of [...trackedRenderers]) {
    trackedRenderers.delete(renderer);
    await act(async () => { renderer.unmount(); });
  }
  while (trackedQueryClients.length > 0) {
    trackedQueryClients.pop()!.clear();
  }
  clearWorkbenchStoreCache();
  resetPromptCache();
  vi.useRealTimers();
});

describe("useTaskMutations", () => {
  async function mountMutations(opts: {
    callRpc: CallRpc;
    hostId?: string;
    onMutated?: () => void;
    onError?: (msg: string) => void;
  }) {
    const queryClient = createTrackedQueryClient();
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
    let latest!: ReturnType<typeof useTaskMutations>;

    function Harness() {
      latest = useTaskMutations({
        callRpc: opts.callRpc,
        queryClient,
        hostId: opts.hostId ?? "host-a",
        onMutated: opts.onMutated,
        onError: opts.onError,
      });
      return null;
    }

    const renderer = await mountNode(createElement(Harness));
    return {
      get current() { return latest; },
      queryClient,
      invalidateSpy,
      renderer,
    };
  }

  it("checks shouldConfirmMarkDone thresholds", () => {
    expect(shouldConfirmMarkDone({})).toBe(false);
    expect(shouldConfirmMarkDone({ activeSpaceCount: 0, hasRunningAgent: false })).toBe(false);
    expect(shouldConfirmMarkDone({ activeSpaceCount: 1 })).toBe(false);
    expect(shouldConfirmMarkDone({ activeSpaceCount: 1, hasRunningAgent: false })).toBe(false);
    expect(shouldConfirmMarkDone({ hasRunningAgent: true })).toBe(true);
    expect(shouldConfirmMarkDone({ activeSpaceCount: 1, hasRunningAgent: true })).toBe(true);
  });

  it("creates subtasks with trimmed/capped titles, inherits pool/repo, and invalidates host queries", async () => {
    const calls: Array<{ name: string; input: any }> = [];
    const onMutated = vi.fn();
    const callRpc = (async (contract: PluginRpcContract, input: unknown) => {
      calls.push({ name: contract.name, input });
      return { itemId: "sub-001", board: { projectId: "prj_alpha", revision: 2, items: [] } };
    }) as CallRpc;

    const harness = await mountMutations({ callRpc, hostId: "host-a", onMutated });

    // Blank title is a clean no-op without hitting RPC.
    let blankResult: unknown;
    await act(async () => {
      blankResult = await harness.current.createSubtask(
        { id: "parent-1", projectId: "prj_alpha", poolId: "pool_1", repoId: "repo_1" },
        { title: "   " },
      );
    });
    expect(blankResult).toBeNull();
    expect(calls).toHaveLength(0);

    const longTitle = `  ${"A".repeat(200)}  `;
    let created: { itemId: string; projectId: string } | null = null;
    await act(async () => {
      created = await harness.current.createSubtask(
        { id: "parent-1", projectId: "prj_alpha", poolId: "pool_1", repoId: "repo_1" },
        { title: longTitle, body: "details", priority: "high", workType: "bug" },
      );
    });

    expect(created).toEqual({ itemId: "sub-001", projectId: "prj_alpha" });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.name).toBe("project-notes.write");
    expect(calls[0]!.input.projectId).toBe("prj_alpha");
    expect(calls[0]!.input.operation).toMatchObject({
      type: "create",
      fields: {
        kind: "task",
        title: "A".repeat(160),
        body: "details",
        status: "todo",
        priority: "high",
        pinned: false,
        parentId: "parent-1",
        poolId: "pool_1",
        repoId: "repo_1",
        workType: "bug",
      },
    });
    expect(onMutated).toHaveBeenCalledTimes(1);

    const invalidatedKeys = harness.invalidateSpy.mock.calls.map(args => args[0]?.queryKey);
    expect(invalidatedKeys).toEqual(expect.arrayContaining([
      ["project-notes", "space-inbox", "host-a"],
      queryKeys.taskContext("host-a", "parent-1"),
      queryKeys.dashboard("host-a"),
    ]));
    expect(invalidatedKeys.every(key => Array.isArray(key) && !key.includes("host-b"))).toBe(true);
  });

  it("reparents a task and invalidates self, old parent, and new parent without touching other hosts", async () => {
    const calls: Array<{ name: string; input: any }> = [];
    const updatedItem = makeBoardItem({ id: "task-child", parentId: "parent-new", revision: 3 });
    const callRpc = (async (contract: PluginRpcContract, input: unknown) => {
      calls.push({ name: contract.name, input });
      return { itemId: updatedItem.id, board: { projectId: "prj_alpha", revision: 3, items: [updatedItem] } };
    }) as CallRpc;

    const harness = await mountMutations({ callRpc, hostId: "host-a" });
    const target: TaskMutationTarget = {
      id: "task-child",
      projectId: "prj_alpha",
      revision: 2,
      parentId: "parent-old",
    };

    let result: BoardItem | null = null;
    await act(async () => {
      result = await harness.current.reparent(target, "parent-new");
    });

    expect(result).toEqual(updatedItem);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.input.operation).toEqual({
      type: "update",
      id: "task-child",
      expectedRevision: 2,
      fields: { parentId: "parent-new" },
    });

    const invalidatedKeys = harness.invalidateSpy.mock.calls.map(args => args[0]?.queryKey);
    expect(invalidatedKeys).toEqual(expect.arrayContaining([
      queryKeys.taskContext("host-a", "task-child"),
      queryKeys.taskContext("host-a", "parent-old"),
      queryKeys.taskContext("host-a", "parent-new"),
      queryKeys.dashboard("host-a"),
      ["project-notes", "space-inbox", "host-a"],
    ]));
  });

  it("promotes and demotes tasks using hierarchy rules and skips invalid no-ops", async () => {
    const calls: Array<{ name: string; input: any }> = [];
    const callRpc = (async (contract: PluginRpcContract, input: unknown) => {
      calls.push({ name: contract.name, input });
      const op = (input as { operation: { id: string; fields?: { parentId?: string | null } } }).operation;
      return {
        itemId: op.id,
        board: {
          projectId: "prj_alpha",
          revision: 4,
          items: [makeBoardItem({ id: op.id, parentId: op.fields?.parentId ?? null, revision: 4 })],
        },
      };
    }) as CallRpc;

    const harness = await mountMutations({ callRpc, hostId: "host-a" });
    const tree = [
      { id: "grand", parentId: null },
      { id: "parent", parentId: "grand" },
      { id: "child", parentId: "parent" },
      { id: "sibling-1", parentId: "grand" },
      { id: "sibling-2", parentId: "grand" },
    ];

    // Root promote is a no-op.
    let noopPromote: unknown;
    await act(async () => {
      noopPromote = await harness.current.promote({ id: "grand", projectId: "prj_alpha", revision: 1, parentId: null }, tree);
    });
    expect(noopPromote).toBeNull();
    expect(calls).toHaveLength(0);

    // Promote 3rd-level child moves it directly under grandparent.
    await act(async () => {
      await harness.current.promote({ id: "child", projectId: "prj_alpha", revision: 1, parentId: "parent" }, tree);
    });
    expect(calls[0]!.input.operation).toMatchObject({
      type: "update",
      id: "child",
      fields: { parentId: "grand" },
    });

    // Promote without tree falls back to lifting to root (null).
    await act(async () => {
      await harness.current.promote({ id: "parent", projectId: "prj_alpha", revision: 1, parentId: "grand" });
    });
    expect(calls[1]!.input.operation).toMatchObject({
      type: "update",
      id: "parent",
      fields: { parentId: null },
    });

    // Demote with explicit targetId.
    await act(async () => {
      await harness.current.demote({ id: "sibling-2", projectId: "prj_alpha", revision: 1, parentId: "grand" }, "sibling-1");
    });
    expect(calls[2]!.input.operation).toMatchObject({
      type: "update",
      id: "sibling-2",
      fields: { parentId: "sibling-1" },
    });

    // Demote via items + orderedSiblingIds picks the preceding sibling; first sibling is no-op.
    let firstSiblingDemote: unknown;
    await act(async () => {
      firstSiblingDemote = await harness.current.demote(
        { id: "parent", projectId: "prj_alpha", revision: 1, parentId: "grand" },
        tree,
        ["parent", "sibling-1", "sibling-2"],
      );
    });
    expect(firstSiblingDemote).toBeNull();
    expect(calls).toHaveLength(3);

    await act(async () => {
      await harness.current.demote(
        { id: "sibling-2", projectId: "prj_alpha", revision: 1, parentId: "grand" },
        tree,
        ["parent", "sibling-1", "sibling-2"],
      );
    });
    expect(calls[3]!.input.operation).toMatchObject({
      type: "update",
      id: "sibling-2",
      fields: { parentId: "sibling-1" },
    });
  });

  it("deletes a task, invalidates its parent context, and surfaces errors via onError", async () => {
    const calls: Array<{ name: string; input: any }> = [];
    const onError = vi.fn();
    let shouldFail = false;
    const callRpc = (async (contract: PluginRpcContract, input: unknown) => {
      calls.push({ name: contract.name, input });
      if (shouldFail) throw new Error("revision mismatch");
      return { itemId: "task-del", board: { projectId: "prj_alpha", revision: 5, items: [] } };
    }) as CallRpc;

    const harness = await mountMutations({ callRpc, hostId: "host-a", onError });
    const target: TaskMutationTarget = {
      id: "task-del",
      projectId: "prj_alpha",
      revision: 4,
      parentId: "parent-1",
    };

    let deleted = false;
    await act(async () => {
      deleted = await harness.current.deleteTask(target);
    });
    expect(deleted).toBe(true);
    expect(calls[0]!.input.operation).toEqual({
      type: "delete",
      id: "task-del",
      expectedRevision: 4,
    });
    const invalidatedKeys = harness.invalidateSpy.mock.calls.map(args => args[0]?.queryKey);
    expect(invalidatedKeys).toEqual(expect.arrayContaining([
      queryKeys.taskContext("host-a", "task-del"),
      queryKeys.taskContext("host-a", "parent-1"),
    ]));

    shouldFail = true;
    let failedDelete = true;
    await act(async () => {
      failedDelete = await harness.current.deleteTask(target);
    });
    expect(failedDelete).toBe(false);
    expect(onError).toHaveBeenCalledWith("revision mismatch");
  });

  it("deduplicates concurrent writes on the same task via busyIds while allowing parallel writes on different tasks", async () => {
    const pending = new Map<string, { resolve: (value: unknown) => void; reject: (reason?: unknown) => void }>();
    const startedIds: string[] = [];
    const onMutated = vi.fn();
    const callRpc = ((contract: PluginRpcContract, input: unknown) => {
      const op = (input as { operation: { id: string } }).operation;
      startedIds.push(`${contract.name}:${op.id}`);
      return new Promise((resolve, reject) => {
        pending.set(op.id, { resolve, reject });
      });
    }) as unknown as CallRpc;

    const harness = await mountMutations({ callRpc, hostId: "host-a", onMutated });
    const taskA: TaskMutationTarget = { id: "task-A", projectId: "prj_alpha", revision: 1 };
    const taskB: TaskMutationTarget = { id: "task-B", projectId: "prj_alpha", revision: 1 };

    let firstA!: Promise<unknown>;
    let duplicateDeleteA!: Promise<boolean>;
    let duplicateStatusA!: Promise<unknown>;
    let firstB!: Promise<unknown>;

    await act(async () => {
      firstA = harness.current.setStatus(taskA, "doing");
      duplicateDeleteA = harness.current.deleteTask(taskA);
      duplicateStatusA = harness.current.setStatus(taskA, "done");
      firstB = harness.current.setStatus(taskB, "done");
    });

    // Duplicate mutations on task-A are blocked immediately without invoking RPC; task-B runs concurrently.
    expect(await duplicateDeleteA).toBe(false);
    expect(await duplicateStatusA).toBeNull();
    expect(startedIds).toEqual([
      "project-notes.write:task-A",
      "project-notes.write:task-B",
    ]);
    expect(harness.current.busyIds.has("task-A")).toBe(true);
    expect(harness.current.busyIds.has("task-B")).toBe(true);

    // Resolve task-A: busyIds releases task-A while keeping task-B busy.
    await act(async () => {
      pending.get("task-A")!.resolve({
        itemId: "task-A",
        board: { projectId: "prj_alpha", revision: 2, items: [makeBoardItem({ id: "task-A", status: "doing", revision: 2 })] },
      });
      await firstA;
    });
    expect(harness.current.busyIds.has("task-A")).toBe(false);
    expect(harness.current.busyIds.has("task-B")).toBe(true);

    // Unmount before task-B settles: settling after unmount must not fire onMutated or throw.
    await act(async () => { harness.renderer.unmount(); });
    trackedRenderers.delete(harness.renderer);
    await act(async () => {
      pending.get("task-B")!.resolve({
        itemId: "task-B",
        board: { projectId: "prj_alpha", revision: 2, items: [makeBoardItem({ id: "task-B", status: "done", revision: 2 })] },
      });
      await firstB;
    });
    expect(onMutated).toHaveBeenCalledTimes(1);
  });
});

describe("useHostWorkspaceStateInvalidation & useWorkspaceStateInvalidation", () => {
  it("debounces bursts within 250ms into a single invalidation pass scoped strictly to hostId", async () => {
    vi.useFakeTimers();
    const queryClient = createTrackedQueryClient();
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
    const onEvent = vi.fn();

    function HostSubscriber() {
      useHostWorkspaceStateInvalidation({
        queryClient,
        hostId: "host-a",
        workspaceId: "wks_1",
        onEvent,
      });
      return null;
    }

    await mountNode(createElement(HostSubscriber));
    expect(hostMock.subscriptions).toHaveLength(1);
    expect(hostMock.subscriptions[0]!.input).toEqual({ workspaceId: "wks_1" });

    const emit = hostMock.subscriptions[0]!.onEvent;
    await act(async () => {
      emit(makeWorkspaceEvent("board", 1));
      vi.advanceTimersByTime(100);
      emit(makeWorkspaceEvent("board", 2));
      vi.advanceTimersByTime(100);
      emit(makeWorkspaceEvent("board", 3));
      vi.advanceTimersByTime(249);
    });

    expect(onEvent).toHaveBeenCalledTimes(3);
    expect(invalidateSpy).not.toHaveBeenCalled();

    await act(async () => {
      vi.advanceTimersByTime(1);
    });

    expect(invalidateSpy).toHaveBeenCalled();
    const keys = invalidateSpy.mock.calls.map(args => args[0]?.queryKey);
    expect(keys).toEqual(expect.arrayContaining([
      ["project-notes", "space-inbox", "host-a"],
      ["project-notes", "task-context", "host-a"],
      queryKeys.dashboard("host-a"),
    ]));
    expect(keys.every(key => Array.isArray(key) && key.includes("host-a") && !key.includes("host-b"))).toBe(true);
  });

  it("cancels pending debounce timers on unmount so no leaked invalidation fires later", async () => {
    vi.useFakeTimers();
    const queryClient = createTrackedQueryClient();
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");

    function HostSubscriber() {
      useHostWorkspaceStateInvalidation({
        queryClient,
        hostId: "host-a",
        workspaceId: "wks_1",
      });
      return null;
    }

    const renderer = await mountNode(createElement(HostSubscriber));
    const emit = hostMock.subscriptions[0]!.onEvent;

    await act(async () => {
      emit(makeWorkspaceEvent("reconciled", 1));
      vi.advanceTimersByTime(120);
    });
    expect(invalidateSpy).not.toHaveBeenCalled();

    await act(async () => { renderer.unmount(); });
    trackedRenderers.delete(renderer);

    await act(async () => {
      vi.advanceTimersByTime(1_000);
    });
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it("invalidates design queries on design and reconciled events", async () => {
    vi.useFakeTimers();
    const queryClient = createTrackedQueryClient();
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");

    function HostSubscriber() {
      useHostWorkspaceStateInvalidation({
        queryClient,
        hostId: "host-a",
        workspaceId: "*",
      });
      return null;
    }

    await mountNode(createElement(HostSubscriber));
    const emit = hostMock.subscriptions[0]!.onEvent;

    await act(async () => {
      emit(makeWorkspaceEvent("design", 1));
      vi.advanceTimersByTime(250);
    });
    const designKeys = invalidateSpy.mock.calls.map(args => args[0]?.queryKey);
    expect(designKeys).toEqual(expect.arrayContaining([
      ["project-notes", "designs", "host-a"],
      ["project-notes", "design", "host-a"],
      ["project-notes", "canvas-design", "host-a"],
    ]));

    invalidateSpy.mockClear();
    await act(async () => {
      emit(makeWorkspaceEvent("reconciled", 2));
      vi.advanceTimersByTime(250);
    });
    const reconciledKeys = invalidateSpy.mock.calls.map(args => args[0]?.queryKey);
    expect(reconciledKeys).toEqual(expect.arrayContaining([
      ["project-notes", "space-inbox", "host-a"],
      queryKeys.dashboard("host-a"),
      ["project-notes", "designs", "host-a"],
    ]));
  });

  it("unsubscribes imperative workspace state listener on unmount and ignores late events", async () => {
    vi.useFakeTimers();
    const queryClient = createTrackedQueryClient();
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
    const unsubscribe = vi.fn();
    let capturedOnEvent: ((ev: WorkspaceStateEvent) => void) | null = null;
    const subscribe = vi.fn((_contract, _input, onEvent: (ev: WorkspaceStateEvent) => void) => {
      capturedOnEvent = onEvent;
      return { unsubscribe };
    });

    function ImperativeSubscriber() {
      useWorkspaceStateInvalidation({
        queryClient,
        hostId: "host-a",
        workspaceId: "wks_2",
        subscribe,
      });
      return null;
    }

    const renderer = await mountNode(createElement(ImperativeSubscriber));
    expect(subscribe).toHaveBeenCalledTimes(1);

    await act(async () => { renderer.unmount(); });
    trackedRenderers.delete(renderer);
    expect(unsubscribe).toHaveBeenCalledTimes(1);

    await act(async () => {
      capturedOnEvent?.(makeWorkspaceEvent("board", 9));
      vi.advanceTimersByTime(500);
    });
    expect(invalidateSpy).not.toHaveBeenCalled();
  });
});

describe("multi-host cache isolation", () => {
  it("isolates WorkbenchStateStore view, filters, collapsed state, and search between host-a and host-b", async () => {
    const storeA = getWorkbenchStore("host-a");
    const storeB = getWorkbenchStore("host-b");

    const listenerA = vi.fn();
    const listenerB = vi.fn();
    const unsubA = storeA.subscribe(listenerA);
    const unsubB = storeB.subscribe(listenerB);

    try {
      storeA.switchView("tree");
      storeA.patch({
        poolId: "pool-a",
        needsOnly: true,
        workType: "bug",
        priority: "high",
        boardLayout: "list",
        includeTrash: true,
        kind: "idea",
      });
      storeA.setSearch("alpha-query");
      storeA.toggleCollapsedNode("node-a");
      storeA.toggleCollapsedGroup("group-a");

      expect(listenerA).toHaveBeenCalled();
      expect(listenerB).not.toHaveBeenCalled();

      // host-b remains completely untouched at defaults.
      expect(storeB.getState()).toMatchObject({
        view: "board",
        poolId: null,
        needsOnly: false,
        workType: null,
        priority: null,
        boardLayout: "kanban",
        search: "",
        includeTrash: false,
        kind: "all",
        treeCollapsedIds: [],
        treeCollapsedGroupIds: [],
      });

      // Mutating host-b does not perturb host-a.
      storeB.switchView("designs");
      storeB.patch({ poolId: "pool-b", workType: "chore" });
      storeB.setSearch("beta-query");

      expect(storeA.getState()).toMatchObject({
        view: "tree",
        poolId: "pool-a",
        needsOnly: true,
        workType: "bug",
        priority: "high",
        boardLayout: "list",
        search: "alpha-query",
        includeTrash: true,
        kind: "idea",
        treeCollapsedIds: ["node-a"],
        treeCollapsedGroupIds: ["group-a"],
      });

      // React hook consumers on different hosts remain isolated.
      let stateFromHookA: ReturnType<typeof useWorkbenchState>["state"] | null = null;
      let stateFromHookB: ReturnType<typeof useWorkbenchState>["state"] | null = null;
      function DualHostView() {
        stateFromHookA = useWorkbenchState("host-a").state;
        stateFromHookB = useWorkbenchState("host-b").state;
        return null;
      }
      await mountNode(createElement(DualHostView));
      expect(stateFromHookA!.view).toBe("tree");
      expect(stateFromHookA!.search).toBe("alpha-query");
      expect(stateFromHookB!.view).toBe("designs");
      expect(stateFromHookB!.search).toBe("beta-query");

      // Resetting filters on host-a leaves host-b intact.
      await act(async () => { storeA.resetFilters(); });
      expect(stateFromHookA!.poolId).toBeNull();
      expect(stateFromHookA!.workType).toBeNull();
      expect(stateFromHookB!.poolId).toBe("pool-b");
      expect(stateFromHookB!.workType).toBe("chore");
    } finally {
      unsubA();
      unsubB();
    }
  });

  it("isolates composer-cache entries across hosts and languages without cross-host bleed", () => {
    const noteA = makeComposerNote({ id: "note-a", title: "Host A 指令", body: "仅限主机 A" });
    const noteB = makeComposerNote({ id: "note-b", title: "Host B 指令", body: "仅限主机 B" });
    const noteEn = makeComposerNote({ id: "note-en", title: "Host A English", body: "English prompt" });

    // Writing host-a must NOT leak into an unprimed host-b.
    writePromptCache("zh-CN", { items: [noteA], truncated: false, unavailable: 0 }, "host-a", 1_000);
    expect(readPromptCache("host-a", "zh-CN")?.items).toEqual([noteA]);
    expect(readPromptCache("host-b", "zh-CN")).toBeUndefined();

    // Independent host-b write stays isolated from host-a.
    writePromptCache("zh-CN", { items: [noteB], truncated: false, unavailable: 0 }, "host-b", 2_000);
    expect(readPromptCache("host-a", "zh-CN")?.items).toEqual([noteA]);
    expect(readPromptCache("host-b", "zh-CN")?.items).toEqual([noteB]);

    // Language isolation on the same host.
    writePromptCache("en", { items: [noteEn], truncated: false, unavailable: 0 }, "host-a", 3_000);
    expect(readPromptCache("host-a", "en")?.items).toEqual([noteEn]);
    expect(readPromptCache("host-a", "zh-CN")?.items).toEqual([noteA]);
  });

  it("never falls back across hosts and filters locally when non-truncated", () => {
    const note1 = makeComposerNote({ id: "note-1", title: "上线检查", body: "核对迁移脚本", projectName: "Core" });
    const note2 = makeComposerNote({ id: "note-2", title: "周报汇总", body: "整理提交记录", projectName: "Ops" });

    writePromptCache("zh-CN", { items: [note1, note2], truncated: false, unavailable: 0 }, undefined, 1_000);
    // Strict multi-host isolation: an unprimed host never reads the default/other host's cached prompts.
    expect(readPromptCache("host-fresh", "zh-CN")).toBeUndefined();

    writePromptCache("zh-CN", { items: [note1, note2], truncated: false, unavailable: 0 }, "host-fresh", 1_000);
    const snapshot = readPromptCache("host-fresh", "zh-CN");
    expect(snapshot?.items).toHaveLength(2);

    const filtered = filterCachedPrompts(snapshot!, "迁移");
    expect(filtered?.items.map(item => item.id)).toEqual(["note-1"]);

    const truncated = filterCachedPrompts({ ...snapshot!, truncated: true }, "迁移");
    expect(truncated).toBeUndefined();
  });
});
