import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// These behavioral suites bind Chinese in setup; locale I/O and settings are covered by i18n.test.ts.
vi.mock("../server/i18n-server", () => ({ createLocaleService: () => ({ dispose() {}, ready: Promise.resolve() }) }));

import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginRpcContract, RpcOutput } from "@getpaseo/plugin";
import type { input as ZodInput } from "zod";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import contribute from "../index.server";
import { LaunchStore } from "../server/launch-store";
import { SpaceStore } from "../server/space-store";
import { BoardStore } from "../server/store";
import { closeUnifiedDb } from "../server/unified-db";
import { WorkflowStore } from "../server/workflows";
import { writeBoardRpc, type NoteFields } from "../shared/board";
import { launchRpc, launchStatusRpc, type LaunchInput } from "../shared/launch";

type Paseo = PluginHandlerContext["paseo"];
const POOL_ID = "pool:events-queue";
const fields: NoteFields = { kind: "task", title: "事件唤醒", body: "正文", status: "todo", priority: "normal", pinned: false, poolId: POOL_ID };
const now = "2026-12-17T00:00:00.000Z";

function fakePaseo() {
  const agentListeners = new Set<(update: unknown) => void>();
  const agents: { id: string; workspaceId: string; status: string; archivedAt: string | null; labels: Record<string, string> }[] = [];
  const workspaceHandles = new Map<string, Record<string, unknown>>();
  let sequence = 0, agentSequence = 0;
  const handleFor = (id: string) => {
    let metadata: Record<string, unknown> = {};
    const handle = {
      id, metadata,
      refresh: vi.fn(async () => ({ id, metadata })),
      current: vi.fn(() => ({ id, metadata })),
      setMetadata: vi.fn(async (patch: Record<string, unknown>) => { for (const [key, value] of Object.entries(patch)) { if (value === null) delete metadata[key]; else metadata[key] = value; } handle.metadata = metadata; }),
      archive: vi.fn(async () => ({ requestId: "r", workspaceId: id, archivedAt: now, error: null })),
      agents: {
        create: vi.fn(async (options: Record<string, unknown>) => {
          const agentId = `agent-${++agentSequence}`;
          agents.push({ id: agentId, workspaceId: id, status: "running", archivedAt: null, labels: options.labels as Record<string, string> });
          return { id: agentId, send: vi.fn(async () => {}) };
        }),
      },
    };
    workspaceHandles.set(id, handle);
    return handle;
  };
  const catalog = { entries: [{ provider: "example", status: "ready", models: [{ id: "default", label: "默认", isDefault: true, thinkingOptions: [] }] }] };
  const api = {
    projects: {
      list: vi.fn(async () => ({ projects: [{ projectId: "prj_git", projectDisplayName: "Git 项目", projectRootPath: "/repo/git", projectKind: "git" }] })),
      subscribe: vi.fn(() => () => {}),
    },
    providers: { snapshot: vi.fn(async () => catalog), waitForReady: vi.fn(async () => catalog), subscribe: vi.fn(() => () => {}) },
    config: { get: vi.fn(async () => ({ config: { agentProfiles: [] } })) },
    workspaces: {
      list: vi.fn(async () => ({ entries: [] as { id: string }[], pageInfo: { hasMore: false, nextCursor: null } })),
      ref: vi.fn((id: string) => workspaceHandles.get(id) ?? handleFor(id)),
      create: vi.fn(async () => handleFor(`wks_${(++sequence).toString(16).padStart(16, "0")}`)),
    },
    agents: {
      list: vi.fn(async (options: { filter?: { statuses?: string[]; includeArchived?: boolean } } = {}) => ({
        entries: agents
          .filter(agent => (options.filter?.includeArchived || !agent.archivedAt) && (!options.filter?.statuses || options.filter.statuses.includes(agent.status)))
          .map(agent => ({ agent })),
        pageInfo: { nextCursor: null, prevCursor: null, hasMore: false },
      })),
      ref: vi.fn((id: string) => ({ id, archive: vi.fn(async () => {}), refresh: vi.fn(async () => null), timeline: { refetch: vi.fn(async () => ({ entries: [] })) } })),
      subscribe: vi.fn((handler: (update: unknown) => void) => { agentListeners.add(handler); return () => agentListeners.delete(handler); }),
    },
  };
  return { api, paseo: api as unknown as Paseo, agents, agentListeners };
}

/** Loads index.server.ts like the daemon and validates every RPC like the host and client do. */
function host(paseo: Paseo) {
  const handlers = new Map<string, { contract: PluginRpcContract; handler: (input: unknown, context: { paseo: unknown }) => unknown }>();
  const hooks = new Map<string, Array<(payload: unknown, context: { paseo: Paseo; signal: AbortSignal }) => unknown>>();
  const server = {
    handle: (contract: PluginRpcContract, handler: never) => { handlers.set(contract.name, { contract, handler }); },
    on() {}, before() {},
    addHook: (name: string, handler: (payload: unknown, context: { paseo: Paseo; signal: AbortSignal }) => unknown) => {
      const list = hooks.get(name) ?? [];
      list.push(handler);
      hooks.set(name, list);
      return () => {
        const current = hooks.get(name) ?? [];
        const index = current.indexOf(handler);
        if (index >= 0) current.splice(index, 1);
        if (!current.length) hooks.delete(name);
      };
    },
    registerSettings() { return { read: async () => ({ status: "ready", values: { language: "zh-CN" } }), subscribe: () => () => {} }; }, registerProvider() {},
  };
  const cleanup = contribute(server as unknown as PluginServerContext);
  const invoke = async (method: string, input: unknown) => {
    const entry = handlers.get(method); if (!entry) throw new Error(`no handler ${method}`);
    return entry.contract.output.parse(await entry.handler(entry.contract.input.parse(input), { paseo }));
  };
  const call = async <C extends PluginRpcContract>(contract: C, input: ZodInput<C["input"]>): Promise<RpcOutput<C>> =>
    contract.output.parseAsync(await invoke(contract.name, await contract.input.parseAsync(input))) as Promise<RpcOutput<C>>;
  const fireHook = async (name: string, payload: unknown = {}) => {
    for (const handler of [...(hooks.get(name) ?? [])]) await handler(payload, { paseo, signal: new AbortController().signal });
  };
  return { call, cleanup, hooks, fireHook };
}

const launchInput = (launchId: string, itemId: string): LaunchInput => ({
  launchId, sourceProjectId: "__inbox__", itemId, projectId: "prj_git", title: "事件唤醒", prompt: "正文",
  isolation: "local", provider: "example", model: "default",
});

let home = "";
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "project-notes-launch-events-"));
  process.env.PASEO_HOME = home;
  const dataRoot = join(home, "plugin-data", "paseo-project-notes");
  await mkdir(dataRoot, { recursive: true });
  await new WorkflowStore(dataRoot).write({ space: { mode: "per-pool", isolation: "local", concurrent: 1 } });
});
afterEach(async () => {
  closeUnifiedDb();
  await rm(home, { recursive: true, force: true });
});

describe("agent event driven queue", () => {
  it("advances a queued page when an agent event reports a non-running state, and disposes the subscription", async () => {
    const h = fakePaseo();
    const { call, cleanup } = host(h.paseo);
    const created = await call(writeBoardRpc, { projectId: "__inbox__", requestId: "events-seed-1", operation: { type: "create", fields } });
    const itemId = created.itemId;

    await call(launchRpc, launchInput("launch-events-0001", itemId));
    await vi.waitFor(async () => {
      const receipt = await call(launchStatusRpc, { launchId: "launch-events-0001" });
      expect(receipt?.stage).toBe("started");
    });
    await call(launchRpc, launchInput("launch-events-0002", itemId));
    await vi.waitFor(async () => {
      const receipt = await call(launchStatusRpc, { launchId: "launch-events-0002" });
      expect(receipt?.stage).toBe("queued");
    });
    expect(h.agents).toHaveLength(1);
    expect(h.agentListeners.size).toBe(1);

    // No RPC is called after this point: only the agent event may advance the queue.
    h.agents[0]!.status = "idle";
    for (const listener of h.agentListeners) listener({ kind: "upsert", agent: { id: h.agents[0]!.id, status: "idle", archivedAt: null } });

    const launchStore = new LaunchStore(join(home, "plugin-data", "paseo-project-notes", "launches"));
    await vi.waitFor(async () => {
      const record = await launchStore.read("launch-events-0002");
      expect(record?.stage).toBe("started");
    });
    expect(h.agents).toHaveLength(2);
    await cleanup();
    expect(h.agentListeners.size).toBe(0);
  });

  it("wakes the queue from an agent lifecycle hook after plugin load without any RPC", async () => {
    const h = fakePaseo();
    const created = await new BoardStore().write({ projectId: "__inbox__", requestId: "events-seed-queued", operation: { type: "create", fields } });
    const itemId = created.itemId;
    const projectNotes = join(home, "plugin-data", "paseo-project-notes");
    await new SpaceStore(projectNotes).update(current => {
      current.entries[`pool:${POOL_ID}`] = {
        key: `pool:${POOL_ID}`,
        workspaceId: "wks_queued",
        title: "随手记",
        projectId: "prj_git",
        poolId: POOL_ID,
        isolation: "local",
        state: "active",
        createdAt: now,
        updatedAt: now,
      };
    });
    const launchStore = new LaunchStore(join(projectNotes, "launches"));
    await launchStore.upsert({
      launchId: "launch-events-queued",
      inputHash: "seed",
      stage: "queued",
      workspaceId: "wks_queued",
      spaceId: "wks_queued",
      agentId: null,
      error: null,
      itemId,
      sourceProjectId: "__inbox__",
      projectId: "prj_git",
      isolation: "local",
      createdAt: now,
    });
    await launchStore.saveQueuedInput(launchInput("launch-events-queued", itemId));

    const { cleanup, hooks, fireHook } = host(h.paseo);
    // Loading the plugin registered the hooks before any RPC ever hands over the daemon context.
    expect(hooks.has("agent.turn.after")).toBe(true);
    expect(h.agentListeners.size).toBe(0);
    await fireHook("agent.turn.after", { agent: { id: "agent-other" }, turnId: null, outcome: { kind: "completed" } });
    await vi.waitFor(async () => {
      const record = await launchStore.read("launch-events-queued");
      expect(record?.stage).toBe("started");
    });
    expect(h.agents).toHaveLength(1);
    expect(h.agentListeners.size).toBe(1);
    await cleanup();
    expect(h.agentListeners.size).toBe(0);
    expect(hooks.size).toBe(0);
  });
});
