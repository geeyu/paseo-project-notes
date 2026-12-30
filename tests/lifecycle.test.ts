import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { BoardItem, BoardSnapshot } from "../shared/board";
import { mergeWorkflowConfig } from "../shared/workflows";
import { LaunchService, LaunchStore } from "../server/launch";
import type { Journal } from "../server/launch-store";
import { TaskLifecycle, countActiveTasksForSpace } from "../server/lifecycle";
import { LinkStore } from "../server/links";
import { SpaceStore, SpacesService } from "../server/spaces";
import { DEFAULT_WORKFLOW_CONFIG } from "../server/workflows";
import type { BoardStore } from "../server/store";
import type { LifecycleSettings } from "../shared/lifecycle";

type Paseo = PluginHandlerContext["paseo"];
const now = "2026-12-17T00:00:00.000Z";
const ITEM_A = "00000000-0000-4000-8000-0000000000a1";
const ITEM_B = "00000000-0000-4000-8000-0000000000b2";
const note = (id: string, status: BoardItem["status"]): BoardItem => ({
  id, projectId: "prj", revision: 1, kind: "task", title: `任务 ${id.slice(-2)}`, body: "正文", status, priority: "normal", pinned: false,
  createdAt: now, updatedAt: now, deletedAt: null, parentId: null,
});

let dir = "", board: BoardSnapshot, launches: LaunchService, spaces: SpaceStore, lifecycle: TaskLifecycle;
const archivedWorkspaces: string[] = [], archivedAgents: string[] = [], restored: string[] = [], unarchived: string[] = [];
let workspaceArchived = false;

function fakePaseo() {
  const workspace = {
    id: "ws-1",
    refresh: vi.fn(async () => workspaceArchived ? null : { id: "ws-1", metadata: {} }),
    archive: vi.fn(async () => { workspaceArchived = true; archivedWorkspaces.push("ws-1"); return { requestId: "r", workspaceId: "ws-1", archivedAt: now, error: null }; }),
    setMetadata: vi.fn(async () => {}),
    agents: { create: vi.fn(async () => ({ id: "agent-x", send: vi.fn(async () => {}) })) },
  };
  const catalog = { entries: [{ provider: "example", status: "ready", models: [{ id: "default", label: "默认", isDefault: true, thinkingOptions: [] }] }] };
  const api = {
    projects: { list: vi.fn(async () => ({ projects: [{ projectId: "prj", projectDisplayName: "项目", projectRootPath: "/repo/prj", projectKind: "git" }] })) },
    providers: { snapshot: vi.fn(async () => catalog), waitForReady: vi.fn(async () => catalog), subscribe: vi.fn(() => () => {}) },
    config: { get: vi.fn(async () => ({ config: { agentProfiles: [] } })) },
    workspaces: { ref: vi.fn(() => workspace), list: vi.fn(async () => ({ entries: [], pageInfo: { hasMore: false } })), create: vi.fn() },
    agents: {
      list: vi.fn(async () => ({ entries: [], pageInfo: { hasNextPage: false, hasMore: false } })),
      ref: vi.fn((id: string) => ({ id, archive: vi.fn(async () => { archivedAgents.push(id); }) })),
    },
  };
  return api as unknown as Paseo;
}

const config = () => mergeWorkflowConfig(DEFAULT_WORKFLOW_CONFIG, { space: { mode: "per-pool" } });
const settings: LifecycleSettings = { archiveOnDone: true, restoreOnReopen: true };

async function journal(launchId: string, patch: Partial<Journal>) {
  const store = new LaunchStore(join(dir, "launches"));
  await store.save({
    launchId, inputHash: "h", stage: "started", workspaceId: "ws-1", agentId: "agent-a", error: null,
    itemId: ITEM_A, sourceProjectId: "prj", projectId: "prj", createdAt: now, spaceId: "ws-1", pageId: "agent-a", ...patch,
  });
}
const readJournal = async (launchId: string) => {
  const rec = await new LaunchStore(join(dir, "launches")).read(launchId);
  if (!rec) throw new Error(`Missing journal ${launchId}`);
  return rec;
};

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "notes-lifecycle-"));
  archivedWorkspaces.length = 0; archivedAgents.length = 0; restored.length = 0; unarchived.length = 0; workspaceArchived = false;
  board = { projectId: "prj", revision: 1, items: [note(ITEM_A, "todo"), note(ITEM_B, "todo")] };
  const boards = {
    read: async () => board,
    readAll: async () => [board],
  } as unknown as BoardStore;
  spaces = new SpaceStore(dir);
  await spaces.update(file => {
    file.entries["pool:prj"] = { key: "pool:prj", workspaceId: "ws-1", title: "示例项目", projectId: "prj", poolId: "prj", isolation: "local", state: "active", createdAt: now, updatedAt: now };
  });
  launches = new LaunchService(boards, undefined, join(dir, "launches"));
  lifecycle = new TaskLifecycle(launches, async () => settings, {
    spaces: new SpacesService(spaces, { restoreWorkspace: async id => { restored.push(id); workspaceArchived = false; } }),
    boards, workflows: async () => config(),
    restoreWorkspace: async id => { restored.push(id); workspaceArchived = false; },
    unarchiveAgent: async id => { unarchived.push(id); },
  });
});
afterEach(async () => { await lifecycle.stop(); await launches.stop(); await rm(dir, { recursive: true, force: true }); });

describe("Space lifecycle linked to tasks", () => {
  it("counts only active tasks (not done, not deleted) belonging to a Space", () => {
    const entry = { key: "pool:prj", workspaceId: "ws-1", title: "示例项目", projectId: "prj", poolId: "prj", isolation: "local" as const, state: "active" as const, createdAt: now, updatedAt: now };
    const boards: BoardSnapshot[] = [{ projectId: "prj", revision: 1, items: [note(ITEM_A, "todo"), { ...note(ITEM_B, "doing"), deletedAt: now }] }];
    expect(countActiveTasksForSpace(entry, boards, "per-pool", new Set())).toBe(1);
    expect(countActiveTasksForSpace(entry, [{ ...boards[0]!, items: [{ ...boards[0]!.items[0]!, status: "done" }] }], "per-pool", new Set())).toBe(0);
  });

  it("never silently archives task pages or Spaces on done (AC-U4), while explicit archiveTaskSessions archives cleanly", async () => {
    await journal("launch-task-0001", {});
    const paseo = fakePaseo();
    board.items[0]!.status = "done";
    lifecycle.schedule(ITEM_A, "done", paseo);
    await lifecycle.stop();
    expect(archivedAgents).toEqual([]);
    expect(archivedWorkspaces).toEqual([]);
    expect((await readJournal("launch-task-0001")).archivedAt ?? null).toBeNull();
    expect((await spaces.read()).entries["pool:prj"]!.state).toBe("active");

    board.items[1]!.status = "done";
    lifecycle.schedule(ITEM_B, "done", paseo);
    await lifecycle.stop();
    // Even when every task in the Space is done, active user sessions stay open!
    expect(archivedAgents).toEqual([]);
    expect(archivedWorkspaces).toEqual([]);
    expect((await spaces.read()).entries["pool:prj"]!.state).toBe("active");

    // Explicit user-initiated archive still archives the page and empty Space cleanly.
    await lifecycle.archiveTaskSessions(ITEM_A, paseo);
    expect(archivedAgents).toEqual(["agent-a"]);
    expect(archivedWorkspaces).toEqual(["ws-1"]);
    const file = await spaces.read();
    expect(file.entries["pool:prj"]!.state).toBe("archived");
    expect(file.log).toEqual([expect.objectContaining({ workspaceId: "ws-1", key: "pool:prj", reason: "tasks-finished", archivedPages: 1 })]);
  });

  it("soft-deleting the last active task also archives the Space", async () => {
    await journal("launch-delete-0001", {});
    board.items[0]!.deletedAt = now;
    board.items[1]!.status = "done";
    const paseo = fakePaseo();
    lifecycle.scheduleDelete(ITEM_A, paseo);
    await lifecycle.stop();
    expect(archivedAgents).toEqual(["agent-a"]);
    expect(archivedWorkspaces).toEqual(["ws-1"]);
    expect((await spaces.read()).entries["pool:prj"]!.state).toBe("archived");
  });

  it("reopens a task on an archived Space by restoring the same Space instead of creating a second one", async () => {
    await journal("launch-autoreopen", { itemId: ITEM_B, agentId: "agent-b", pageId: "agent-b", archivedAt: null });
    await spaces.update(file => { file.entries["pool:prj"]!.state = "archived"; });
    workspaceArchived = true;
    const paseo = fakePaseo();
    const restart = new LaunchService({ read: async () => board } as unknown as BoardStore, undefined, join(dir, "launches"), {
      config: config(),
      spaces: new SpacesService(spaces, { restoreWorkspace: async () => { restored.push("ws-1"); workspaceArchived = false; } }),
    });
    try {
      // recentRestored: the restore call above keeps ws-1 usable, so the Space is un-archived and reused.
      await restart.start({ launchId: "launch-autoreopen-2", sourceProjectId: "prj", itemId: ITEM_A, projectId: "prj", title: "任务", prompt: "正文", isolation: "local", provider: "example", model: "default" }, paseo);
      await vi.waitFor(async () => { expect((await restart.status("launch-autoreopen-2", paseo))?.stage).toBe("started"); });
      expect((await restart.status("launch-autoreopen-2", paseo))?.workspaceId).toBe("ws-1");
      expect((await spaces.read()).entries["pool:prj"]!.state).toBe("active");
      expect(paseo.workspaces.create).not.toHaveBeenCalled();
    } finally { await restart.stop(); }
  });

  it("moves launch records to the rebuilt workspace when an archived Space cannot be restored", async () => {
    await journal("launch-rebuilt-0001", { archivedAt: now });
    await journal("launch-rebuilt-0002", { itemId: ITEM_B, agentId: "agent-b", pageId: "agent-b", archivedAt: now });
    await spaces.update(file => { file.entries["pool:prj"]!.state = "archived"; });
    board.items[0]!.status = "doing";
    workspaceArchived = true;
    const paseo = fakePaseo();
    vi.mocked(paseo.workspaces.create).mockResolvedValueOnce({ id: "ws-2" } as never);
    const fresh = new TaskLifecycle(launches, async () => settings, {
      spaces: new SpacesService(spaces, { restoreWorkspace: async () => { throw new Error("旧工作区已不存在"); } }),
      boards: { read: async () => board, readAll: async () => [board] } as unknown as BoardStore,
      workflows: async () => config(),
      restoreWorkspace: async () => { throw new Error("旧工作区已不存在"); },
      unarchiveAgent: async id => { unarchived.push(id); },
    });
    fresh.schedule(ITEM_A, "doing", paseo);
    await fresh.stop();
    expect((await spaces.read()).entries["pool:prj"]).toMatchObject({ workspaceId: "ws-2", state: "active" });
    expect(await readJournal("launch-rebuilt-0001")).toMatchObject({ workspaceId: "ws-2", spaceId: "ws-2", agentId: "agent-a", archivedAt: now });
    // A page of another task follows its Space to the rebuilt workspace; dead agents from the destroyed workspace are not unarchived.
    expect(await readJournal("launch-rebuilt-0002")).toMatchObject({ workspaceId: "ws-2", spaceId: "ws-2", agentId: "agent-b", archivedAt: now });
    expect(unarchived).toEqual([]);
  });

  it("restores the Space before reopening its task pages", async () => {
    await journal("launch-restore-0001", { archivedAt: now });
    await spaces.update(file => { file.entries["pool:prj"]!.state = "archived"; });
    workspaceArchived = true;
    board.items[0]!.status = "doing";
    const paseo = fakePaseo();
    lifecycle.schedule(ITEM_A, "doing", paseo);
    await lifecycle.stop();
    expect(restored).toEqual(["ws-1"]);
    expect(unarchived).toEqual(["agent-a"]);
    expect((await spaces.read()).entries["pool:prj"]!.state).toBe("active");
    expect((await readJournal("launch-restore-0001")).archivedAt).toBeNull();
  });

  it("ignores synthetic bound=true link records in taskSpaces so finishing an external linked task never archives a shared Space, while keeping active bound tasks as archive protection", async () => {
    const ITEM_EXT = "00000000-0000-4000-8000-0000000000c3";
    const externalNote: BoardItem = {
      ...note(ITEM_EXT, "doing"),
      projectId: "other-prj",
      poolId: "other-prj",
    };
    const otherBoard: BoardSnapshot = { projectId: "other-prj", revision: 1, items: [externalNote] };
    // Mark all tasks in `pool:prj` as done already, while external task `ITEM_EXT` is linked to `ws-1` via links.json (synthesizing a `bound: true` record).
    board.items[0]!.status = "done";
    board.items[1]!.status = "done";

    const links = new LinkStore({ file: join(dir, "links.json") });
    await links.link({ relation: "space_task", fromType: "space", fromId: "ws-1", toType: "task", toId: ITEM_EXT });

    const multiBoards = {
      read: async (id: string) => (id === "other-prj" ? otherBoard : board),
      readAll: async () => [board, otherBoard],
    } as unknown as BoardStore;
    const linkedLaunches = new LaunchService(multiBoards, undefined, join(dir, "launches"), { links });
    const linkedLifecycle = new TaskLifecycle(linkedLaunches, async () => settings, {
      spaces: new SpacesService(spaces, { restoreWorkspace: async id => { restored.push(id); workspaceArchived = false; } }),
      boards: multiBoards,
      links,
      workflows: async () => config(),
      restoreWorkspace: async id => { restored.push(id); workspaceArchived = false; },
      unarchiveAgent: async id => { unarchived.push(id); },
    });

    try {
      const paseo = fakePaseo();
      // 1. Finishing `ITEM_A` (owned by `pool:prj`) MUST NOT archive `ws-1` while `ITEM_EXT` is still active & linked via links.json!
      linkedLifecycle.schedule(ITEM_A, "done", paseo);
      await linkedLifecycle.stop();
      expect(archivedWorkspaces).toEqual([]);
      expect((await spaces.read()).entries["pool:prj"]!.state).toBe("active");

      // 2. Finishing `ITEM_EXT` itself (whose only link to `ws-1` is a synthetic `bound: true` record) MUST NOT trigger archiving `ws-1`!
      externalNote.status = "done";
      linkedLifecycle.schedule(ITEM_EXT, "done", paseo);
      await linkedLifecycle.stop();
      expect(archivedWorkspaces).toEqual([]);
      expect((await spaces.read()).entries["pool:prj"]!.state).toBe("active");
    } finally {
      await linkedLifecycle.stop();
      await linkedLaunches.stop();
    }
  });

  it("loads only minimal workspace candidate task IDs via getItemsByIds / getItem fallback without calling boards.readAll in settle hot path", async () => {
    const ITEM_PEER = "00000000-0000-4000-8000-0000000000d4";
    const ITEM_UNRELATED = "00000000-0000-4000-8000-0000000000e5";
    const itemsById = new Map<string, BoardItem>([
      [ITEM_A, note(ITEM_A, "done")],
      [ITEM_PEER, note(ITEM_PEER, "doing")],
      [ITEM_UNRELATED, note(ITEM_UNRELATED, "doing")],
    ]);
    await journal("launch-indexed-0001", { itemId: ITEM_A, workspaceId: "ws-per-task", spaceId: null, agentId: "agent-idx" });
    const links = new LinkStore({ file: join(dir, "links-indexed.json") });
    await links.link({ relation: "space_task", fromType: "space", fromId: "ws-per-task", toType: "task", toId: ITEM_PEER });

    const readAllSpy = vi.fn(async () => { throw new Error("readAll must not be called"); });
    const getItemsByIdsSpy = vi.fn(async (ids: Iterable<string>) => {
      const map = new Map<string, { item: BoardItem; projectId: string }>();
      for (const id of ids) {
        const hit = itemsById.get(id);
        if (hit) map.set(id, { item: hit, projectId: hit.projectId });
      }
      return map;
    });

    const indexedBoards = { readAll: readAllSpy, getItemsByIds: getItemsByIdsSpy } as unknown as BoardStore;
    const indexedLaunches = new LaunchService(indexedBoards, undefined, join(dir, "launches"), { links });
    const indexedLifecycle = new TaskLifecycle(indexedLaunches, async () => settings, {
      boards: indexedBoards,
      links,
      workflows: async () => DEFAULT_WORKFLOW_CONFIG,
    });
    try {
      const paseo = fakePaseo();
      indexedLifecycle.scheduleDelete(ITEM_A, paseo);
      await indexedLifecycle.stop();

      expect(readAllSpy).not.toHaveBeenCalled();
      expect(getItemsByIdsSpy).toHaveBeenCalledTimes(1);
      const queried = new Set(getItemsByIdsSpy.mock.calls[0]![0]);
      expect(queried).toEqual(new Set([ITEM_A, ITEM_PEER]));
      expect(queried.has(ITEM_UNRELATED)).toBe(false);
      // Shared workspace is protected because ITEM_PEER is still active; only the deleted task's page is archived.
      expect(archivedAgents).toEqual(["agent-idx"]);
      expect(archivedWorkspaces).toEqual([]);
    } finally {
      await indexedLifecycle.stop();
      await indexedLaunches.stop();
    }

    // Fallback when mock only exposes `getItem`: still avoids `readAll`.
    archivedAgents.length = 0;
    const getItemSpy = vi.fn(async (id: string) => {
      const hit = itemsById.get(id);
      return hit ? { item: hit, projectId: hit.projectId } : null;
    });
    const fallbackBoards = { readAll: readAllSpy, getItem: getItemSpy } as unknown as BoardStore;
    const fallbackLaunches = new LaunchService(fallbackBoards, undefined, join(dir, "launches"), { links });
    const fallbackLifecycle = new TaskLifecycle(fallbackLaunches, async () => settings, {
      boards: fallbackBoards,
      links,
      workflows: async () => DEFAULT_WORKFLOW_CONFIG,
      restoreWorkspace: async id => { restored.push(id); },
      unarchiveAgent: async id => { unarchived.push(id); },
    });
    try {
      const paseo = fakePaseo();
      itemsById.set(ITEM_A, note(ITEM_A, "doing"));
      fallbackLifecycle.schedule(ITEM_A, "doing", paseo);
      await fallbackLifecycle.stop();
      expect(readAllSpy).not.toHaveBeenCalled();
      expect(getItemSpy).toHaveBeenCalledWith(ITEM_A);
      expect(getItemSpy).toHaveBeenCalledWith(ITEM_PEER);
      expect(getItemSpy).not.toHaveBeenCalledWith(ITEM_UNRELATED);
      expect(unarchived).toEqual(["agent-idx"]);
    } finally {
      await fallbackLifecycle.stop();
      await fallbackLaunches.stop();
    }
  });

  it("refuses auto-archiving both per-task and shared Spaces when their real Git workspace is dirty or has unpushed commits (Layer 1 Fail-Closed)", async () => {
    const execFileAsync = promisify(execFile);
    const runGit = (cwd: string, args: string[]) => execFileAsync("git", args, {
      cwd,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
        GIT_TERMINAL_PROMPT: "0",
      },
    });
    const repo = join(dir, "dirty-repo");
    const origin = join(dir, "dirty-origin.git");
    await mkdir(repo, { recursive: true });
    await mkdir(origin, { recursive: true });
    await runGit(origin, ["init", "--bare", "--initial-branch=main"]);
    await runGit(repo, ["init", "--initial-branch=main"]);
    await writeFile(join(repo, "app.ts"), "export const a = 1;\n", "utf8");
    await runGit(repo, ["add", "app.ts"]);
    await runGit(repo, ["commit", "-m", "init"]);
    await runGit(repo, ["remote", "add", "origin", origin]);
    await runGit(repo, ["push", "-u", "origin", "main"]);

    // Make working tree dirty
    await writeFile(join(repo, "app.ts"), "export const a = 2;\n", "utf8");

    const dirtyWsArchive = vi.fn(async () => ({ requestId: "r", workspaceId: "ws-dirty-1", archivedAt: now, error: null }));
    const dirtyAgentArchive = vi.fn(async () => undefined);
    const dirtyPaseo = {
      projects: { list: vi.fn(async () => ({ projects: [{ projectId: "prj", projectDisplayName: "项目", projectRootPath: repo, projectKind: "git" }] })) },
      workspaces: {
        ref: vi.fn((id: string) => ({
          id,
          directory: repo,
          current: () => ({ id, projectId: "prj", workspaceDirectory: repo, metadata: {} }),
          refresh: vi.fn(async () => ({ id, projectId: "prj", workspaceDirectory: repo, metadata: {} })),
          archive: dirtyWsArchive,
        })),
        list: vi.fn(async () => ({ entries: [{ id: "ws-dirty-1", projectId: "prj", workspaceDirectory: repo }], pageInfo: { hasMore: false } })),
      },
      agents: {
        list: vi.fn(async () => ({ entries: [], pageInfo: { hasMore: false } })),
        ref: vi.fn(() => ({ archive: dirtyAgentArchive })),
      },
    } as unknown as Paseo;

    // 1. Per-task workspace auto-archive blocked on dirty git repo
    await journal("launch-dirty-pertask", { itemId: ITEM_A, workspaceId: "ws-dirty-1", spaceId: null, agentId: "agent-dirty" });
    const perTaskLifecycle = new TaskLifecycle(launches, async () => settings, {
      boards: { read: async () => board, readAll: async () => [board] } as unknown as BoardStore,
      workflows: async () => DEFAULT_WORKFLOW_CONFIG,
    });
    try {
      board.items[0]!.status = "done";
      perTaskLifecycle.schedule(ITEM_A, "done", dirtyPaseo);
      await perTaskLifecycle.stop();
      expect(dirtyWsArchive).not.toHaveBeenCalled();
      expect(dirtyAgentArchive).not.toHaveBeenCalled();
      expect((await readJournal("launch-dirty-pertask")).archivedAt ?? null).toBeNull();
    } finally {
      await perTaskLifecycle.stop();
    }

    // 2. Shared Space auto-archive blocked when last task finishes on dirty git repo
    await spaces.update(file => {
      file.entries["pool:prj"] = { key: "pool:prj", workspaceId: "ws-dirty-1", title: "Dirty Shared", projectId: "prj", poolId: "prj", isolation: "worktree", state: "active", createdAt: now, updatedAt: now };
    });
    board.items[0]!.status = "done";
    board.items[1]!.status = "done";
    lifecycle.schedule(ITEM_B, "done", dirtyPaseo);
    await lifecycle.stop();
    expect(dirtyWsArchive).not.toHaveBeenCalled();
    expect((await spaces.read()).entries["pool:prj"]!.state).toBe("active");

    // 3. P1-2 Fail-Closed: when host exposes lookup APIs but lookup throws/times out, TaskLifecycle refuses auto-archive!
    const failingLookupWsArchive = vi.fn(async () => ({ requestId: "r", workspaceId: "ws-fail", archivedAt: now, error: null }));
    const failingLookupPaseo = {
      workspaces: {
        ref: vi.fn(() => ({
          current: () => null,
          refresh: vi.fn(async () => { throw new Error("timeout"); }),
          archive: failingLookupWsArchive,
        })),
        list: vi.fn(async () => { throw new Error("timeout"); }),
      },
      agents: {
        list: vi.fn(async () => ({ entries: [], pageInfo: { hasMore: false } })),
        ref: vi.fn(() => ({ archive: vi.fn(async () => undefined) })),
      },
    } as unknown as Paseo;
    await journal("launch-lookup-fail", { itemId: ITEM_A, workspaceId: "ws-fail", spaceId: null, agentId: "ag-fail" });
    const failClosedLifecycle = new TaskLifecycle(launches, async () => settings, {
      boards: { read: async () => board, readAll: async () => [board] } as unknown as BoardStore,
      workflows: async () => DEFAULT_WORKFLOW_CONFIG,
    });
    try {
      failClosedLifecycle.schedule(ITEM_A, "done", failingLookupPaseo);
      await failClosedLifecycle.stop();
      expect(failingLookupWsArchive).not.toHaveBeenCalled();
      expect((await readJournal("launch-lookup-fail")).archivedAt ?? null).toBeNull();
    } finally {
      await failClosedLifecycle.stop();
    }
  });

  it("never archives externally managed (paseo-bot / dispatch-*) or active running launches on done or delete, while still archiving normal idle launches on explicit delete", async () => {
    await journal("dispatch-butler-0001", { itemId: ITEM_A, workspaceId: "ws-1", spaceId: null, agentId: "agent-bot-1" });
    const paseo = fakePaseo();
    board.items[0]!.status = "done";
    lifecycle.schedule(ITEM_A, "done", paseo);
    await lifecycle.stop();
    expect(archivedWorkspaces).toEqual([]);
    expect(archivedAgents).toEqual([]);
    expect((await readJournal("dispatch-butler-0001")).archivedAt ?? null).toBeNull();

    // Also skip auto-archive when a non-dispatch launch carries paseo.managed-by=paseo-bot on its live agent snapshot
    await journal("launch-labeled-bot", { itemId: ITEM_B, workspaceId: "ws-1", spaceId: null, agentId: "agent-bot-2" });
    const labeledPaseo = fakePaseo();
    (labeledPaseo.agents as unknown as { ref: ReturnType<typeof vi.fn> }).ref = vi.fn((id: string) => ({
      id,
      refresh: vi.fn(async () => ({ agent: { id, status: "idle", labels: { "paseo.managed-by": "paseo-bot" } } })),
      archive: vi.fn(async () => { archivedAgents.push(id); }),
    }));
    board.items[1]!.status = "done";
    lifecycle.schedule(ITEM_B, "done", labeledPaseo);
    await lifecycle.stop();
    expect(archivedWorkspaces).toEqual([]);
    expect(archivedAgents).toEqual([]);

    // Explicit delete MUST still protect externally managed (`dispatch-*` and `paseo-bot`) launches in archivePage (A-P1-7).
    board.items[0]!.deletedAt = now;
    lifecycle.scheduleDelete(ITEM_A, paseo);
    await lifecycle.stop();
    expect(archivedAgents).toEqual([]);
    expect((await readJournal("dispatch-butler-0001")).archivedAt ?? null).toBeNull();

    board.items[1]!.deletedAt = now;
    lifecycle.scheduleDelete(ITEM_B, labeledPaseo);
    await lifecycle.stop();
    expect(archivedAgents).toEqual([]);

    // Active running non-bot agent is also protected on explicit delete via ActiveAgentsGuard,
    // while a normal idle non-bot launch on the same task IS archived cleanly.
    await journal("launch-running-del", { itemId: ITEM_A, workspaceId: "ws-1", spaceId: "ws-1", agentId: "agent-running-del" });
    await journal("launch-idle-del", { itemId: ITEM_A, workspaceId: "ws-1", spaceId: "ws-1", agentId: "agent-idle-del" });
    const mixedDelPaseo = fakePaseo();
    (mixedDelPaseo.agents as unknown as { ref: ReturnType<typeof vi.fn> }).ref = vi.fn((id: string) => ({
      id,
      refresh: vi.fn(async () => ({
        agent: { id, workspaceId: "ws-1", status: id === "agent-running-del" ? "running" : "idle", labels: {} },
      })),
      archive: vi.fn(async () => { archivedAgents.push(id); }),
    }));
    lifecycle.scheduleDelete(ITEM_A, mixedDelPaseo);
    await lifecycle.stop();
    expect(archivedAgents).toEqual(["agent-idle-del"]);
    expect((await readJournal("launch-running-del")).archivedAt ?? null).toBeNull();
    expect((await readJournal("launch-idle-del")).archivedAt).not.toBeNull();
  });

  it("never silently archives running or idle non-bot sessions on done or agent.turn.after (AC-U4)", async () => {
    await journal("launch-running-0001", { itemId: ITEM_A, workspaceId: "ws-1", spaceId: null, agentId: "agent-running" });
    let liveStatus: "running" | "idle" = "running";
    const runningPaseo = fakePaseo();
    (runningPaseo.agents as unknown as { ref: ReturnType<typeof vi.fn> }).ref = vi.fn((id: string) => ({
      id,
      refresh: vi.fn(async () => ({ agent: { id, status: liveStatus, labels: {} } })),
      archive: vi.fn(async () => { archivedAgents.push(id); }),
    }));

    board.items[0]!.status = "done";
    lifecycle.schedule(ITEM_A, "done", runningPaseo);
    await lifecycle.stop();
    expect(archivedAgents).toEqual([]);
    expect(archivedWorkspaces).toEqual([]);
    expect((await readJournal("launch-running-0001")).archivedAt ?? null).toBeNull();

    // Even after the turn finishes and status becomes idle, onAgentTurnAfter does NOT silently archive the session.
    liveStatus = "idle";
    lifecycle.onAgentTurnAfter("agent-running", runningPaseo);
    await lifecycle.stop();
    expect(archivedAgents).toEqual([]);
    expect(archivedWorkspaces).toEqual([]);
    expect((await readJournal("launch-running-0001")).archivedAt ?? null).toBeNull();
  });
});
