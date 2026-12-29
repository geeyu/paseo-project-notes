import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { LaunchInput } from "../shared/launch";
import { ProjectDirectory } from "../server/dashboard";
import { LaunchService } from "../server/launch";
import { LaunchStore, type Journal } from "../server/launch-store";
import type { BoardStore } from "../server/store";
import { closeUnifiedDb } from "../server/unified-db";

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
const nextTurn = () => new Promise<void>(resolve => setImmediate(resolve));
const launchId = "launch-terminal-race";
const note = { id: "00000000-0000-4000-8000-000000000001", projectId: "project-one", title: "任务", body: "正文", status: "todo", priority: "normal", deletedAt: null };
const input: LaunchInput = { launchId, sourceProjectId: note.projectId, itemId: note.id, projectId: note.projectId, isolation: "local", provider: "example", model: "default", title: "任务", prompt: "任务正文" };

function fakePaseo() {
  const send = vi.fn(async () => {});
  const createAgent = vi.fn(async () => ({ id: "created-agent", send }));
  const catalogue = { entries: [{ provider: "example", status: "ready", models: [{ id: "default", label: "默认" }] }] };
  const api = {
    agents: { list: vi.fn(async () => ({ entries: [{ agent: { id: "recovered-agent", workspaceId: "workspace-one", labels: { "project-notes.launch-id": launchId } } }] })) },
    workspaces: { create: vi.fn(async () => ({ id: "workspace-one", agents: { create: createAgent } })) },
    projects: { list: async () => ({ projects: [{ projectId: note.projectId, projectDisplayName: "示例项目", projectRootPath: "/example", projectKind: "non_git" }] }), subscribe: () => () => {} },
    providers: { snapshot: vi.fn(async () => catalogue) },
    config: { get: async () => ({ config: { agentProfiles: [] } }) },
  };
  return { api, paseo: api as unknown as PluginHandlerContext["paseo"], createAgent, send, catalogue };
}

let root = "";
let store: LaunchStore;
let service: LaunchService;
let projects: ProjectDirectory;
let release = () => {};

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "notes-launch-race-"));
  store = new LaunchStore(root);
  const gate = latch();
  release = gate.resolve;
  projects = new ProjectDirectory();
});

afterEach(async () => {
  release();
  vi.restoreAllMocks();
  await service?.stop();
  projects.stop();
  closeUnifiedDb();
  await rm(root, { recursive: true, force: true });
});

describe("launch journal completion races", () => {
  it.each(["uncertain", "started", "rejected"] as const)("waits for its own %s SQLite commit before returning or recovering", async stage => {
    const h = fakePaseo(), entered = latch(), observed = latch(), gate = latch();
    release = gate.resolve;
    let blocked = false;
    const origSave = LaunchStore.prototype.save;
    const origRead = LaunchStore.prototype.read;

    vi.spyOn(LaunchStore.prototype, "save").mockImplementation(async function (this: LaunchStore, record: Journal) {
      await origSave.call(this, record);
      if (record.launchId === launchId && !blocked && record.stage === stage) {
        blocked = true;
        entered.resolve();
        await gate.promise;
      }
    });
    vi.spyOn(LaunchStore.prototype, "read").mockImplementation(async function (this: LaunchStore, id: string) {
      const result = await origRead.call(this, id);
      if (id === launchId && blocked) observed.resolve();
      return result;
    });

    if (stage === "uncertain") h.createAgent.mockRejectedValueOnce(new Error("创建响应丢失"));
    service = new LaunchService({ read: async () => {
      if (stage === "rejected") throw new Error("手记读取失败");
      return { items: [note] };
    } } as unknown as BoardStore, projects, root);

    await service.start(input, h.paseo);
    await entered.promise;
    expect((await origRead.call(store, launchId))?.stage).toBe(stage);

    let settled = false;
    const status = service.status(launchId, h.paseo).finally(() => { settled = true; });
    try {
      await observed.promise;
      await nextTurn();
      expect(settled).toBe(false);
      expect(h.api.agents.list).not.toHaveBeenCalled();
    } finally {
      release();
      await status;
    }
    const result = await status;
    expect(result).toMatchObject({ stage, agentId: stage === "uncertain" ? "recovered-agent" : stage === "started" ? "created-agent" : null });
    expect((await origRead.call(store, launchId))?.agentId).toBe(result!.agentId);
    expect(h.api.agents.list).toHaveBeenCalledTimes(stage === "uncertain" ? 1 : 0);
    expect(h.api.workspaces.create).toHaveBeenCalledTimes(stage === "rejected" ? 0 : 1);
    expect(h.createAgent).toHaveBeenCalledTimes(stage === "rejected" ? 0 : 1);
    expect(h.send).not.toHaveBeenCalled();
  });

  it("rereads a started journal when its persistence commit fails and run downgrades to uncertain via force", async () => {
    const h = fakePaseo(), entered = latch(), observed = latch(), gate = latch();
    release = gate.resolve;
    let blocked = false;
    const origSave = LaunchStore.prototype.save;
    const origRead = LaunchStore.prototype.read;

    vi.spyOn(LaunchStore.prototype, "save").mockImplementation(async function (this: LaunchStore, record: Journal) {
      await origSave.call(this, record);
      if (record.launchId === launchId && !blocked && record.stage === "started") {
        blocked = true;
        entered.resolve();
        await gate.promise;
        throw new Error("模拟目录同步失败");
      }
    });
    vi.spyOn(LaunchStore.prototype, "read").mockImplementation(async function (this: LaunchStore, id: string) {
      const result = await origRead.call(this, id);
      if (id === launchId && blocked) observed.resolve();
      return result;
    });

    service = new LaunchService({ read: async () => ({ items: [note] }) } as unknown as BoardStore, projects, root);
    await service.start(input, h.paseo);
    await entered.promise;
    const status = service.status(launchId, h.paseo);
    await observed.promise;
    await nextTurn();
    release();
    expect(await status).toMatchObject({ stage: "uncertain", agentId: "created-agent", error: expect.stringContaining("目录同步失败") });
    expect((await origRead.call(store, launchId))?.stage).toBe("uncertain");
    expect(h.createAgent).toHaveBeenCalledTimes(1);
    expect(h.send).not.toHaveBeenCalled();
  });

  it("still reports an intermediate phase without waiting for the run", async () => {
    const h = fakePaseo(), entered = latch(), observed = latch(), gate = latch();
    release = gate.resolve;
    let blocked = false;
    const origSave = LaunchStore.prototype.save;
    const origRead = LaunchStore.prototype.read;

    vi.spyOn(LaunchStore.prototype, "save").mockImplementation(async function (this: LaunchStore, record: Journal) {
      await origSave.call(this, record);
      if (record.launchId === launchId && !blocked && record.stage === "creating_workspace") {
        blocked = true;
        entered.resolve();
        await gate.promise;
      }
    });
    vi.spyOn(LaunchStore.prototype, "read").mockImplementation(async function (this: LaunchStore, id: string) {
      const result = await origRead.call(this, id);
      if (id === launchId && blocked) observed.resolve();
      return result;
    });

    service = new LaunchService({ read: async () => ({ items: [note] }) } as unknown as BoardStore, projects, root);
    await service.start(input, h.paseo);
    await entered.promise;
    let settled = false;
    const status = service.status(launchId, h.paseo).finally(() => { settled = true; });
    try {
      await observed.promise;
      await nextTurn();
      expect(settled).toBe(true);
      expect(await status).toMatchObject({ stage: "creating_workspace" });
      expect(h.api.workspaces.create).not.toHaveBeenCalled();
    } finally {
      release();
      await status;
    }
  });

  it("does not await this process's provider request when another process wrote a terminal journal", async () => {
    const h = fakePaseo(), validating = latch(), provider = latch(), observed = latch();
    const origRead = LaunchStore.prototype.read;
    let watchReads = false;
    vi.spyOn(LaunchStore.prototype, "read").mockImplementation(async function (this: LaunchStore, id: string) {
      const result = await origRead.call(this, id);
      if (id === launchId && watchReads) observed.resolve();
      return result;
    });

    h.api.providers.snapshot.mockImplementation(async () => { validating.resolve(); await provider.promise; return h.catalogue; });
    service = new LaunchService({ read: async () => ({ items: [note] }) } as unknown as BoardStore, projects, root);
    await service.start(input, h.paseo);
    await validating.promise;

    const record = (await origRead.call(store, launchId))!;
    await store.upsert({ ...record, stage: "started", workspaceId: "other-workspace", agentId: "other-agent" });

    watchReads = true;
    let settled = false;
    const status = service.status(launchId, h.paseo).finally(() => { settled = true; });
    try {
      await observed.promise;
      await nextTurn();
      expect(settled).toBe(true);
      expect(await status).toMatchObject({ stage: "started", agentId: "other-agent" });
    } finally {
      provider.resolve();
      await status;
    }
  });
});
