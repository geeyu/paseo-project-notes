import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { BoardItem } from "../shared/board";
import type { LaunchInput } from "../shared/launch";
import { mergeWorkflowConfig } from "../shared/workflows";
import { ProjectDirectory } from "../server/dashboard";
import { LaunchService, LaunchStore } from "../server/launch";
import { SpaceStore, SpacesService, spaceKeyForNote } from "../server/spaces";
import { TaxonomyStore } from "../server/taxonomy";
import { DEFAULT_WORKFLOW_CONFIG } from "../server/workflows";
import type { BoardStore } from "../server/store";

type Paseo = PluginHandlerContext["paseo"];
const now = "2026-12-17T00:00:00.000Z";
const item = (id: string, title = "任务"): BoardItem => ({
  id, projectId: "prj", revision: 1, kind: "task", title, body: "正文", status: "todo", priority: "normal", pinned: false,
  createdAt: now, updatedAt: now, deletedAt: null, parentId: null,
});
const ITEM_A = "00000000-0000-4000-8000-0000000000a1";
const ITEM_B = "00000000-0000-4000-8000-0000000000b2";

function fakePaseo(notes: BoardItem[]) {
  let workspaceSequence = 0, agentSequence = 0;
  const workspaces = new Map<string, { id: string; metadata: Record<string, unknown>; archived: boolean }>();
  const agents: { id: string; workspaceId: string; status: string; archivedAt: string | null; labels?: Record<string, string> }[] = [];
  const log = { created: [] as Record<string, unknown>[], agents: [] as Record<string, unknown>[], archivedWorkspaces: [] as string[], archivedAgents: [] as string[] };
  const handleFor = (id: string) => {
    const entry = workspaces.get(id)!;
    return {
      id,
      get metadata() { return entry.metadata; },
      current: () => entry.archived ? null : { id, metadata: entry.metadata },
      refresh: async () => entry.archived ? null : { id, metadata: entry.metadata },
      setMetadata: async (patch: Record<string, unknown>) => { for (const [key, value] of Object.entries(patch)) { if (value === null) delete entry.metadata[key]; else entry.metadata[key] = value; } },
      archive: async () => { entry.archived = true; log.archivedWorkspaces.push(id); return { requestId: "r", workspaceId: id, archivedAt: now, error: null }; },
      agents: {
        create: async (options: Record<string, unknown>) => {
          const agentId = `agent-${++agentSequence}`;
          const labels = options.labels as Record<string, string> | undefined;
          agents.push({ id: agentId, workspaceId: id, status: "running", archivedAt: null, labels });
          log.agents.push({ workspaceId: id, ...options });
          return { id: agentId, send: vi.fn(async () => {}) };
        },
      },
    };
  };
  const register = (id: string, metadata: Record<string, unknown> = {}) => {
    workspaces.set(id, { id, metadata, archived: false });
    return handleFor(id);
  };
  const paseo = {
    projects: { list: vi.fn(async () => ({ projects: [{ projectId: "prj", projectDisplayName: "示例项目", projectRootPath: "/repo/prj", projectKind: "git" }] })), subscribe: vi.fn(() => () => {}) },
    providers: { snapshot: vi.fn(async () => ({ entries: [{ provider: "example", status: "ready", models: [{ id: "default", label: "默认", isDefault: true, thinkingOptions: [] }] }] })), waitForReady: vi.fn(async () => ({ entries: [{ provider: "example", status: "ready", models: [{ id: "default", label: "默认", isDefault: true, thinkingOptions: [] }] }] })), subscribe: vi.fn(() => () => {}) },
    config: { get: vi.fn(async () => ({ config: { agentProfiles: [{ id: "implementation", name: "实现", provider: "example", model: "default" }] } })) },
    workspaces: {
      list: vi.fn(async () => ({ entries: [...workspaces.values()].filter(workspace => !workspace.archived).map(workspace => ({ id: workspace.id })), pageInfo: { hasMore: false, nextCursor: null } })),
      create: vi.fn(async (options: Record<string, unknown>) => {
        log.created.push(options);
        const id = `ws-${++workspaceSequence}`;
        return register(id);
      }),
      ref: vi.fn((id: string) => workspaces.has(id) ? handleFor(id) : register(id)),
    },
    agents_list_result: undefined as unknown,
  };
  const api = {
    ...paseo,
    agents: {
      list: vi.fn(async (options: { filter?: { statuses?: string[]; includeArchived?: boolean }; page?: { limit?: number; cursor?: string } } = {}) => {
        const wanted = options.filter?.statuses;
        const all = agents.filter(agent => (options.filter?.includeArchived || !agent.archivedAt) && (!wanted || wanted.includes(agent.status)))
          .map(agent => ({ agent: { id: agent.id, workspaceId: agent.workspaceId, status: agent.status, archivedAt: agent.archivedAt, labels: agent.labels ?? {} } }));
        const offset = options.page?.cursor ? Number(options.page.cursor) : 0;
        const limit = options.page?.limit ?? all.length;
        const entries = all.slice(offset, offset + limit);
        const nextOffset = offset + entries.length;
        const hasMore = nextOffset < all.length;
        return { requestId: "r", entries, pageInfo: { nextCursor: hasMore ? String(nextOffset) : null, prevCursor: offset > 0 ? String(Math.max(0, offset - limit)) : null, hasMore } };
      }),
      ref: vi.fn((id: string) => ({ id, archive: vi.fn(async () => { const agent = agents.find(entry => entry.id === id); if (agent) agent.archivedAt = now; log.archivedAgents.push(id); }) })),
    },
  };
  return { api, paseo: api as unknown as Paseo, log, agents, workspaces, register };
}

const notes = [item(ITEM_A, "任务 A"), item(ITEM_B, "任务 B")];
const config = () => mergeWorkflowConfig(DEFAULT_WORKFLOW_CONFIG, { space: { mode: "per-pool", isolation: "local", concurrent: 1 } });
const inputFor = (launchId: string, itemId: string, overrides: Partial<LaunchInput> = {}): LaunchInput => ({
  launchId, sourceProjectId: "prj", itemId, projectId: "prj", title: "任务", prompt: "任务正文", isolation: "local",
  provider: "example", model: "default", ...overrides,
});

let dir = "", service: LaunchService, projects: ProjectDirectory, store: SpaceStore, restored: string[];
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "notes-spaces-"));
  projects = new ProjectDirectory();
  store = new SpaceStore(dir);
  restored = [];
  service = new LaunchService({ read: async () => ({ projectId: "prj", revision: 1, items: notes }) } as unknown as BoardStore, projects, join(dir, "launches"), {
    config: config(),
    spaces: new SpacesService(store, { restoreWorkspace: async id => { restored.push(id); } }),
  });
});
afterEach(async () => { await service.stop(); projects.stop(); await rm(dir, { recursive: true, force: true }); });

async function settle(launchId: string, paseo: Paseo) {
  let receipt = null;
  await vi.waitFor(async () => {
    receipt = await service.status(launchId, paseo);
    expect(["started", "queued", "rejected", "uncertain"]).toContain(receipt?.stage);
  });
  return receipt!;
}

describe("reusable Spaces", () => {
  it("reuses one Space for two tasks in the same pool, opens new pages and updates design.key without dead design.keys", async () => {
    const h = fakePaseo(notes);
    await service.start(inputFor("launch-space-0001", ITEM_A), h.paseo);
    expect(await settle("launch-space-0001", h.paseo)).toMatchObject({ stage: "started", workspaceId: "ws-1", spaceId: "ws-1", agentId: "agent-1", pageId: "agent-1" });
    expect(h.api.workspaces.create).toHaveBeenCalledTimes(1);
    expect(Object.keys((await store.read()).entries)).toEqual(["pool:prj"]);
    expect(h.workspaces.get("ws-1")!.metadata).toMatchObject({ "design.key": `note-${ITEM_A}` });
    expect(h.workspaces.get("ws-1")!.metadata["design.keys"]).toBeUndefined();
    // A key another plugin wrote stays untouched when the next task binds its own design key.
    h.workspaces.get("ws-1")!.metadata["keep.me"] = "yes";
    h.agents[0]!.status = "idle";

    await service.start(inputFor("launch-space-0002", ITEM_B), h.paseo);
    expect(await settle("launch-space-0002", h.paseo)).toMatchObject({ stage: "started", workspaceId: "ws-1", spaceId: "ws-1", agentId: "agent-2" });
    expect(h.api.workspaces.create).toHaveBeenCalledTimes(1);
    expect(h.log.agents.map(agent => agent.workspaceId)).toEqual(["ws-1", "ws-1"]);
    expect(h.log.agents[1]!.labels).toMatchObject({ "project-notes.item-id": ITEM_B });
    expect(h.workspaces.get("ws-1")!.metadata).toMatchObject({
      "keep.me": "yes", "design.key": `note-${ITEM_B}`,
    });
    expect(h.workspaces.get("ws-1")!.metadata["design.keys"]).toBeUndefined();
    const spaces = await store.read();
    expect(Object.keys(spaces.entries)).toEqual(["pool:prj"]);
    expect(spaces.entries["pool:prj"]).toMatchObject({ workspaceId: "ws-1", state: "active" });
  });

  it("serializes concurrent starts in one Space so concurrent=1 is never exceeded", async () => {
    const h = fakePaseo(notes);
    const [first, second] = await Promise.all([
      service.start(inputFor("launch-race-0001", ITEM_A), h.paseo),
      service.start(inputFor("launch-race-0002", ITEM_B), h.paseo),
    ]);
    expect(first.stage).toBe("prepared");
    expect(second.stage).toBe("prepared");
    const receipts = [await settle("launch-race-0001", h.paseo), await settle("launch-race-0002", h.paseo)];
    expect(receipts.map(receipt => receipt.stage).sort()).toEqual(["queued", "started"]);
    expect(h.api.workspaces.create).toHaveBeenCalledTimes(1);
    expect(h.log.agents).toHaveLength(1);
    expect((await store.read()).entries["pool:prj"]).toMatchObject({ workspaceId: "ws-1", state: "active" });
  });

  it("serializes two plugin instances creating and filling the same Space", async () => {
    const h = fakePaseo(notes);
    const storeA = new SpaceStore(dir), storeB = new SpaceStore(dir);
    const other = new LaunchService({ read: async () => ({ projectId: "prj", revision: 1, items: notes }) } as unknown as BoardStore, projects, join(dir, "launches"), {
      config: config(), spaces: new SpacesService(storeB, { restoreWorkspace: async () => {} }),
    });
    try {
      await Promise.all([
        service.start(inputFor("launch-two-proc-1", ITEM_A), h.paseo),
        other.start(inputFor("launch-two-proc-2", ITEM_B), h.paseo),
      ]);
      const receipts = [await settle("launch-two-proc-1", h.paseo), await settle("launch-two-proc-2", h.paseo)];
      expect(receipts.map(receipt => receipt.stage).sort()).toEqual(["queued", "started"]);
      expect(h.api.workspaces.create).toHaveBeenCalledTimes(1);
      expect(h.log.agents).toHaveLength(1);
      expect(Object.keys((await storeA.read()).entries)).toEqual(["pool:prj"]);
      expect((await storeB.read()).entries["pool:prj"]).toMatchObject({ workspaceId: "ws-1", state: "active" });
    } finally { await other.stop(); }
  });

  it("counts pages this process is creating before the daemon directory lists them, without double counting", async () => {
    const h = fakePaseo(notes);
    const internal = service as unknown as {
      active: Map<string, { record: Record<string, unknown>; done: Promise<void> }>;
      reclaimer: { runningInSpace: (paseo: Paseo, workspaceId: string) => Promise<number> };
    };
    internal.active.set("launch-local-0001", {
      record: { launchId: "launch-local-0001", workspaceId: "ws-1", agentId: "agent-local", stage: "started" },
      done: Promise.resolve(),
    });
    expect(await internal.reclaimer.runningInSpace(h.paseo, "ws-1")).toBe(1);
    h.agents.push({ id: "agent-local", workspaceId: "ws-1", status: "running", archivedAt: null, labels: { "project-notes.launch-id": "launch-local-0001" } });
    expect(await internal.reclaimer.runningInSpace(h.paseo, "ws-1")).toBe(1);
    h.agents[0]!.status = "idle";
    expect(await internal.reclaimer.runningInSpace(h.paseo, "ws-1")).toBe(0);
  });

  it("does not double count when a later agent page fails and falls back to launch records", async () => {
    const h = fakePaseo(notes);
    const internal = service as unknown as {
      reclaimer: { runningInSpace: (paseo: Paseo, workspaceId: string) => Promise<number> };
    };
    let calls = 0;
    h.api.agents.list = vi.fn(async () => {
      calls++;
      if (calls === 1) return {
        requestId: "r", entries: [{ agent: { id: "agent-dir-1", workspaceId: "ws-1", status: "running", archivedAt: null, labels: {} } }],
        pageInfo: { nextCursor: "200", prevCursor: null, hasMore: true },
      };
      throw new Error("page 2 failed");
    }) as never;
    await new LaunchStore(join(dir, "launches")).save({
      launchId: "launch-rec-0001", stage: "started", workspaceId: "ws-1", agentId: "agent-rec-1", error: null,
      inputHash: "hash", projectId: "prj", isolation: "local", createdAt: now,
    });
    expect(await internal.reclaimer.runningInSpace(h.paseo, "ws-1")).toBe(1);
  });

  it("falls back to launch records when the agent directory cursor is missing or repeats", async () => {
    const internal = service as unknown as {
      reclaimer: { runningInSpace: (paseo: Paseo, workspaceId: string) => Promise<number> };
    };
    const page = (nextCursor: string | null) => ({
      requestId: "r", entries: [{ agent: { id: "agent-dir-1", workspaceId: "ws-1", status: "running", archivedAt: null, labels: {} } }],
      pageInfo: { nextCursor, prevCursor: null, hasMore: true },
    });
    const broken = fakePaseo(notes);
    broken.api.agents.list = vi.fn(async () => page(null)) as never;
    expect(await internal.reclaimer.runningInSpace(broken.paseo, "ws-1")).toBe(0);
    const repeated = fakePaseo(notes);
    repeated.api.agents.list = vi.fn(async () => page("200")) as never;
    expect(await internal.reclaimer.runningInSpace(repeated.paseo, "ws-1")).toBe(0);
    expect(repeated.api.agents.list).toHaveBeenCalledTimes(2);
  });

  it("keeps archive state and a migrated Space when a stale save writes a journal", async () => {
    const h = fakePaseo(notes);
    await service.start(inputFor("launch-stale-0001", ITEM_A), h.paseo);
    expect(await settle("launch-stale-0001", h.paseo)).toMatchObject({ stage: "started", workspaceId: "ws-1" });
    const launchStore = new LaunchStore(join(dir, "launches"));
    const stale = await launchStore.read("launch-stale-0001");
    await service.markArchived("launch-stale-0001", true);
    expect(await service.migrateWorkspace("ws-1", "ws-2")).toBe(1);
    await launchStore.save({ ...stale!, stage: "agent_ready" });
    expect(await launchStore.read("launch-stale-0001")).toMatchObject({
      archivedAt: expect.any(String), workspaceId: "ws-2", spaceId: "ws-2", stage: "agent_ready",
    });
    // Zero legacy JSON journal sidecars written in SQLite v2.
    await expect(stat(join(dir, "launches", "launch-stale-0001.json"))).rejects.toThrow();
  });

  it("pages past the first agent directory page when enforcing concurrent", async () => {
    const h = fakePaseo(notes);
    await service.start(inputFor("launch-page-0001", ITEM_A), h.paseo);
    expect(await settle("launch-page-0001", h.paseo)).toMatchObject({ stage: "started" });
    h.agents[0]!.status = "idle";
    // Push the running agent of this Space onto the second directory page.
    h.agents.unshift(...Array.from({ length: 200 }, (_, index) => ({
      id: `agent-other-${index}`, workspaceId: "ws-other", status: "idle", archivedAt: null,
    })));
    h.agents[h.agents.length - 1]!.status = "running";

    await service.start(inputFor("launch-page-0002", ITEM_B), h.paseo);
    expect(await settle("launch-page-0002", h.paseo)).toMatchObject({ stage: "queued", workspaceId: "ws-1", agentId: null });
    expect(h.log.agents).toHaveLength(1);
    expect(h.api.agents.list).toHaveBeenCalledWith(expect.objectContaining({ page: { limit: 200, cursor: "200" } }));
  });

  it("runs another pass when a queue wake arrives after the pass's last pending check", async () => {
    const h = fakePaseo(notes);
    const internal = service as unknown as { reclaimer: { doReclaim: (paseo: Paseo) => Promise<void> } };
    let passes = 0, wake: Promise<void> | undefined;
    internal.reclaimer.doReclaim = () => {
      passes += 1;
      if (passes > 1) return Promise.resolve();
      // Resolve the pass, then queue the wake one microtask later: after the pass made its last pending check but
      // before the old implementation's outer `.finally` cleared `reclaiming`.
      return {
        then(resolve: (value: undefined) => void) {
          queueMicrotask(() => { resolve(undefined); queueMicrotask(() => { wake = service.reclaimQueued(h.paseo); }); });
        },
      } as unknown as Promise<void>;
    };
    await service.reclaimQueued(h.paseo);
    await vi.waitFor(() => expect(wake).toBeTruthy());
    await wake;
    expect(passes).toBe(2);
  });

  it("keys a per-repo Space by repository", () => {
    expect(spaceKeyForNote("per-repo", item(ITEM_A), "repo-a")).toBe("repo:repo-a");
    expect(spaceKeyForNote("per-pool", item(ITEM_A))).toBe("pool:prj");
    expect(spaceKeyForNote("per-task", item(ITEM_A))).toBeNull();
  });

  it("does not create a page when the Space metadata write fails", async () => {
    const h = fakePaseo(notes);
    h.api.workspaces.ref = vi.fn((id: string) => {
      const handle = h.register(id);
      handle.setMetadata = async () => { throw new Error("metadata write failed"); };
      return handle;
    }) as never;
    await service.start(inputFor("launch-meta-fail", ITEM_A), h.paseo);
    const receipt = await settle("launch-meta-fail", h.paseo);
    expect(receipt).toMatchObject({ stage: "uncertain", workspaceId: "ws-1", error: expect.stringContaining("metadata write failed") });
    expect(h.log.agents).toEqual([]);
  });

  it("queues beyond the concurrent limit and resumes on a read path once a page is idle", async () => {
    const h = fakePaseo(notes);
    const launchStore = new LaunchStore(join(dir, "launches"));
    await service.start(inputFor("launch-queue-0001", ITEM_A), h.paseo);
    expect(await settle("launch-queue-0001", h.paseo)).toMatchObject({ stage: "started" });
    await service.start(inputFor("launch-queue-0002", ITEM_B), h.paseo);
    expect(await settle("launch-queue-0002", h.paseo)).toMatchObject({ stage: "queued", workspaceId: "ws-1", agentId: null });
    expect(h.log.agents).toHaveLength(1);
    expect(await launchStore.readQueuedInput("launch-queue-0002")).toMatchObject({ launchId: "launch-queue-0002", itemId: ITEM_B });
    await expect(stat(join(dir, "launches", "launch-queue-0002.queued.json"))).rejects.toThrow();

    // Still running: reclaim leaves it queued.
    await service.reclaimQueued(h.paseo);
    expect((await service.status("launch-queue-0002", h.paseo))?.stage).toBe("queued");
    expect(h.log.agents).toHaveLength(1);

    h.agents[0]!.status = "idle";
    await service.reclaimQueued(h.paseo);
    await vi.waitFor(async () => { expect((await service.status("launch-queue-0002", h.paseo))?.stage).toBe("started"); });
    expect(await service.status("launch-queue-0002", h.paseo)).toMatchObject({ stage: "started", workspaceId: "ws-1", agentId: "agent-2" });
    expect(h.api.workspaces.create).toHaveBeenCalledTimes(1);
    expect(h.log.agents.map(agent => agent.workspaceId)).toEqual(["ws-1", "ws-1"]);
    expect(await launchStore.readQueuedInput("launch-queue-0002")).toBeNull();
  });

  it("persists SpaceStore and TaxonomyStore strictly in SQLite v2 without legacy .json or .lock sidecars", async () => {
    const root = await mkdtemp(join(tmpdir(), "notes-sqlite-store-"));
    try {
      const spaceStore = new SpaceStore(root);
      await spaceStore.update(file => {
        file.entries["pool:prj"] = {
          key: "pool:prj", workspaceId: "ws-sqlite", title: "SQLite Space", projectId: "prj",
          poolId: "prj", isolation: "local", state: "active", createdAt: now, updatedAt: now,
        };
      });
      expect((await spaceStore.read()).entries["pool:prj"]?.workspaceId).toBe("ws-sqlite");
      await expect(stat(join(root, "spaces.json"))).rejects.toThrow();
      await expect(stat(join(root, "spaces.json.lock"))).rejects.toThrow();

      const tree = new TaxonomyStore(root);
      const written = await tree.write(0, value => value);
      expect(written.revision).toBe(1);
      await expect(stat(join(root, "taxonomy.json"))).rejects.toThrow();
      await expect(stat(join(root, "taxonomy.json.lock"))).rejects.toThrow();
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("cancels a queued launch and marks it rejected", async () => {
    const h = fakePaseo(notes);
    const launchStore = new LaunchStore(join(dir, "launches"));
    await service.start(inputFor("launch-cancel-0001", ITEM_A), h.paseo);
    expect(await settle("launch-cancel-0001", h.paseo)).toMatchObject({ stage: "started" });
    await service.start(inputFor("launch-cancel-0002", ITEM_B), h.paseo);
    expect(await settle("launch-cancel-0002", h.paseo)).toMatchObject({ stage: "queued" });
    await service.cancelQueued("launch-cancel-0002");
    expect(await service.status("launch-cancel-0002", h.paseo)).toMatchObject({ stage: "rejected", error: expect.stringContaining("取消排队") });
    expect(await launchStore.readQueuedInput("launch-cancel-0002")).toBeNull();
  });
});
