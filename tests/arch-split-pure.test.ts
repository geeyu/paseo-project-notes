import { describe, expect, it } from "vitest";
import type { BoardItem, BoardProject } from "../shared/board";
import {
  boardViewFlags, compareItems, computeStats, createProjectLookup, inferDraftFields, rootDraft, selectScopedItems, subtaskDraft,
} from "../client/board-selectors";
import { approveDesignRpc, createRequestId, handoffDesignRpc, resolveDecisionRpc, syncRevisionToDevRpc } from "../client/canvas/workflow-actions";
import type { CallRpc } from "../client/canvas/types";

const task = (patch: Partial<BoardItem> & { id: string }): BoardItem => ({
  projectId: "p1", kind: "task", title: patch.id, body: "", status: "todo", priority: "normal", pinned: false,
  tags: [], parentId: null, poolId: null, createdAt: "2026-12-19T00:00:00.000Z", updatedAt: "2026-12-19T00:00:00.000Z",
  deletedAt: null, revision: 1, ...patch,
} as BoardItem);

describe("board selectors", () => {
  it("gives completed tasks their own completion-ordered tail", () => {
    const doing = task({ id: "doing", status: "doing" });
    const doneOld = task({ id: "old", status: "done", completedAt: "2026-12-18T00:00:00.000Z" });
    const doneNew = task({ id: "new", status: "done", completedAt: "2026-12-19T00:00:00.000Z" });
    expect([doneOld, doing, doneNew].sort(compareItems).map(item => item.id)).toEqual(["doing", "new", "old"]);
  });

  it("scopes by pool and saved filter before sorting", () => {
    const a = task({ id: "a", poolId: "pool-1", workType: "bug", status: "doing" });
    const b = task({ id: "b", poolId: "pool-2", workType: "bug", status: "doing" });
    const trashed = task({ id: "t", poolId: "pool-1", deletedAt: "2026-12-19T01:00:00.000Z" });
    const scoped = selectScopedItems({
      activeItems: [a, b], trashedItems: [trashed], includeTrash: false, kind: "task",
      selection: { kind: "pool", poolId: "pool-1" }, needsIds: new Set(), filterById: new Map(), poolOf: item => item.poolId ?? item.projectId,
    });
    expect(scoped.map(item => item.id)).toEqual(["a"]);
  });

  it("computes stats and view flags from the same inputs as the controller", () => {
    const items = [task({ id: "a", poolId: "p1", status: "doing" }), task({ id: "b", poolId: "p1", workType: "bug" }), task({ id: "c", poolId: "p2" })];
    expect(computeStats(items, item => item.poolId ?? item.projectId)).toMatchObject({ doing: 1, bugs: 1, all: 3 });
    const flags = boardViewFlags({
      kind: "task", filters: { kind: "all", poolId: null, workType: "all", priority: "all", includeTrash: false },
      compact: false, boardLayout: true, width: 900, selection: { kind: "all" }, activeFilter: null,
    });
    expect(flags).toEqual({ boardView: true, mobileBoard: false, showPool: true, activePoolId: null });
  });

  it("infers local fields only for new cards and keeps subtask type inheritance", () => {
    const inferred = inferDraftFields({
      creating: true, pools: [{ id: "p1", name: "产品", color: "blue", repoIds: [] }] as never, knownTags: [],
      fields: { kind: "task", status: "todo", title: "", body: "修一个线上 bug：登录按钮错位", priority: "normal", pinned: false, parentId: null, poolId: null, workType: "requirement" },
    });
    expect(inferred.fill.title).toBe(true);
    expect(inferred.fill.workType).toBe(true);
    expect(inferred.fields.workType).toBe("bug");
    const subtask = subtaskDraft(task({ id: "parent", projectId: "proj", poolId: "pool", workType: "requirement", repoId: "repo" }), () => null);
    expect(subtask.fields).toMatchObject({ parentId: "parent", poolId: "pool", workType: "requirement", repoId: "repo", status: "todo" });
    const root = rootDraft({ kind: "idea", status: "todo", filedPool: null, defaultProjectId: "__inbox__", projects: [], defaultRepoFor: () => null });
    expect(root.projectId).toBe("__inbox__");
    expect(root.fields.repoId).toBeNull();
  });

  it("keeps one stand-in object per unlisted project", () => {
    const projects: BoardProject[] = [{ id: "p1", name: "项目", path: "/p1" }];
    const lookup = createProjectLookup(projects, { inbox: "随手记", unnamed: "未命名" });
    expect(lookup("p1")).toBe(projects[0]);
    expect(lookup("missing")).toBe(lookup("missing"));
    expect(lookup("__inbox__").name).toBe("随手记");
  });
});

describe("canvas workflow action wrappers", () => {
  it("creates kind-prefixed request ids", () => {
    expect(createRequestId("approve")).toMatch(/^approve-[a-z0-9]+-[a-z0-9]+$/);
  });

  it("maps approve/discard/sync/resolve/handoff inputs to the shared RPC contracts", async () => {
    const calls: Array<{ name: string; input: unknown }> = [];
    const fake = (async (contract: { name: string }, input: unknown) => {
      calls.push({ name: contract.name, input });
      if (contract.name.endsWith("approve_design")) return { workflow: { state: "approved" }, baseline: { version: "v1.0" }, snapshotCommit: "abc" };
      if (contract.name.endsWith("sync_revision_to_dev")) return { workflow: { state: "approved" }, syncedAgentId: "agent-1", sentMessagePreview: "hi" };
      if (contract.name.endsWith("resolve_decision")) return { decision: {}, workflow: { state: "approved" } };
      return { prompt: "实现提示" };
    }) as unknown as CallRpc;
    await approveDesignRpc(fake, { workspaceId: "w", slug: "s", acceptRecommendedDefaults: true });
    await syncRevisionToDevRpc(fake, { workspaceId: "w", slug: "s", baselineVersion: "v1.0" });
    await expect(resolveDecisionRpc(fake, { workspaceId: "w", slug: "s", decisionId: "d1", chosenOptionId: null })).resolves.toEqual({ state: "approved" });
    await expect(handoffDesignRpc(fake, { workspaceId: "w", slug: "s" })).resolves.toBe("实现提示");
    expect(calls.map(call => call.name)).toEqual([
      "project-notes.canvas.approve_design", "project-notes.canvas.sync_revision_to_dev",
      "project-notes.canvas.resolve_decision", "project-notes.canvas.handoff_design",
    ]);
    expect(calls[0]!.input).toMatchObject({ workspaceId: "w", slug: "s", acceptRecommendedDefaults: true });
    expect(String((calls[0]!.input as { requestId: string }).requestId)).toMatch(/^approve-/);
    expect(calls[1]!.input).toMatchObject({ baselineVersion: "v1.0" });
    expect(String((calls[1]!.input as { requestId: string }).requestId)).toMatch(/^sync-/);
  });
});
