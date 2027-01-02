import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// These behavioral suites bind Chinese in setup; locale I/O and settings are covered by i18n.test.ts.
vi.mock("../server/i18n-server", () => ({ createLocaleService: () => ({ dispose() {}, ready: Promise.resolve() }) }));

import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import type { PluginRpcContract, RpcOutput } from "@getpaseo/plugin";
import type { input as ZodInput } from "zod";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import contribute from "../index.server";
import { INBOX_DESCRIPTION, projectsRpc, readDashboardRpc, writeBoardRpc, type NoteFields } from "../shared/board";
import { promptsWriteRpc } from "../shared/prompts";
import { watchWorkspaceStateSub, type WorkspaceStateEvent } from "../shared/workspace-state-sub";
import { bindNewNoteRpc, launchesRpc, launchOptionsRpc, spaceDraftRpc, launchRpc, launchStatusRpc, orchestrateRpc, workspaceNoteRpc, type LaunchInput } from "../shared/launch";
import { workflowsReadRpc } from "../shared/workflows";
import { designLibraryCleanRpc, designLibraryListRpc, designLibraryStartDesignRpc, designLibraryUpdateMetaRpc, reportListRpc, reportShareConfigRpc, reportStopRpc } from "../shared/report-rpc";
import { readTaxonomyRpc, writeTaxonomyRpc } from "../shared/taxonomy";
import { designLibraryRoot } from "../server/design-library";
import { keyFromDirectory } from "../server/canvas/paths";
import { LaunchStore, type Journal } from "../server/launch-store";
import { LinkStore } from "../server/links";
import { upsertExportRecord } from "../server/report/export-store";
import { writeReportServerState } from "../server/report-server/config";
import { SpaceStore } from "../server/space-store";
import { WorkflowStore } from "../server/workflows";
import type { SpaceEntry } from "../shared/spaces";
import type { WorkflowConfigPatch } from "../shared/workflows";

const fields: NoteFields = { kind: "task", title: "上线检查", body: "逐项核对", status: "todo", priority: "high", pinned: false };
const ready = (provider: string) => ({
  provider, label: provider.toUpperCase(), status: "ready", enabled: true, error: null, defaultModeId: "auto",
  modes: [{ id: "auto", label: "Auto" }, { id: "plan", label: "Plan" }],
  models: [
    { id: "m1", label: "Model 1", isDefault: true, thinkingOptions: [{ id: "high", label: "High", isDefault: true }], defaultThinkingOptionId: null },
    { id: "hidden", label: "Hidden", isSelectable: false },
  ],
});

/** A PaseoApi double. Creation is deduplicated by idempotency key, like a 0.9 daemon. */
function fakePaseo() {
  const projectListeners = new Set<() => void>();
  const providerListeners = new Set<() => void>();
  const keys = new Map<string, unknown>();
  const log = { workspaces: [] as Record<string, unknown>[], agents: [] as Record<string, unknown>[], sends: [] as unknown[][] };
  let sequence = 0;
  const once = async <T>(key: unknown, create: () => T): Promise<T> => {
    if (typeof key === "string" && keys.has(key)) return keys.get(key) as T;
    const value = create(); if (typeof key === "string") keys.set(key, value); return value;
  };
  const agentHandle = (id: string) => ({ id, send: vi.fn(async (...args: unknown[]) => { log.sends.push([id, ...args]); }) });
  const workspaceHandles = new Map<string, Record<string, unknown>>();
  let agentSequence = 0;
  const handleFor = (id: string) => {
    let metadata: Record<string, unknown> = {};
    const handle = {
      id, directory: `/repo/git/.worktrees/${id}`, agents: { create: vi.fn(async (agent: Record<string, unknown>) => once(agent.idempotencyKey, () => { log.agents.push({ workspaceId: id, ...agent }); return agentHandle(`agent-${++agentSequence}`); })) },
      metadata, setMetadata: vi.fn(async (patch: Record<string, unknown>) => { for (const [key, value] of Object.entries(patch)) { if (value === null) delete metadata[key]; else metadata[key] = value; } handle.metadata = metadata; }),
      refresh: vi.fn(async () => ({ id, metadata })), current: vi.fn(() => ({ id, metadata })),
      archive: vi.fn(async () => ({ requestId: "r", workspaceId: id, archivedAt: "2026-12-17T00:00:00.000Z", error: null })),
    };
    workspaceHandles.set(id, handle);
    return handle;
  };
  const paseo = {
    log, projectListeners, providerListeners,
    catalog: { entries: [ready("claude"), { ...ready("codex"), enabled: false }, { ...ready("gemini"), status: "unavailable", models: [] }] },
    projects: {
      list: vi.fn(async () => ({ requestId: "r", projects: [
        { projectId: "prj_git", projectDisplayName: "Git 项目", projectRootPath: "/repo/git", projectKind: "git" },
        { projectId: "prj_dir", projectDisplayName: "目录项目", projectRootPath: "/repo/dir", projectKind: "non_git" },
      ] })),
      subscribe: vi.fn((listener: () => void) => { projectListeners.add(listener); return () => projectListeners.delete(listener); }),
    },
    providers: {
      snapshot: vi.fn(async () => paseo.catalog),
      waitForReady: vi.fn(async () => paseo.catalog),
      subscribe: vi.fn((listener: () => void) => { providerListeners.add(listener); return () => providerListeners.delete(listener); }),
    },
    config: { get: vi.fn(async () => ({ requestId: "r", config: {
      plugins: { "paseo-project-notes": { source: "directory" as const, path: "/plugin" } },
      daemon: { agentProfiles: [
        { id: "implementation", name: "实现", provider: "omp", model: "acme/model-fast", modeId: "full", thinkingOptionId: "max", notes: "  用于写代码、改代码、修 bug  " },
        { id: "review", name: "审查", provider: "claude", model: "m1", modeId: "plan", thinkingOptionId: "high", description: "用于代码审查与方案复核", featureValues: { fast: true } },
      ] },
    } })) },
    workspaces: {
      list: vi.fn(async () => ({ requestId: "r", entries: [] as { id: string; worktreeSlug: string }[], pageInfo: { nextCursor: null, prevCursor: null, hasMore: false } })),
      ref: vi.fn((id: string) => workspaceHandles.get(id) ?? handleFor(id)),
      create: vi.fn(async (options: Record<string, unknown>) => once(options.idempotencyKey, () => {
        log.workspaces.push(options);
        const id = `wks_${(++sequence).toString(16).padStart(16, "0")}`;
        return handleFor(id);
      })),
    },
    agents: {
      list: vi.fn(async (_options?: { page?: { cursor?: string } }): Promise<{ requestId: string; entries: unknown[]; pageInfo: { nextCursor: string | null; prevCursor: string | null; hasMore: boolean } }> => ({ requestId: "r", entries: [] as unknown[], pageInfo: { nextCursor: null, prevCursor: null, hasMore: false } })),
      ref: vi.fn((id: string) => ({ id, refresh: vi.fn(async () => null), send: vi.fn(async () => undefined),
        timeline: { refetch: vi.fn(async () => ({ entries: [] as unknown[] })) } })),
    },
  };
  return paseo;
}
type FakePaseo = ReturnType<typeof fakePaseo>;

/** Loads index.server.ts like the daemon and validates every RPC like the host and client do. */
function host(paseo: FakePaseo) {
  const handlers = new Map<string, { contract: PluginRpcContract; handler: (input: unknown, context: { paseo: unknown }) => unknown }>();
  const server = { handle: (contract: PluginRpcContract, handler: never) => { handlers.set(contract.name, { contract, handler }); }, on() {}, before() {}, registerSettings() { return { read: async () => ({ status: "ready", values: { language: "zh-CN" } }), subscribe: () => () => {} }; }, registerProvider() {} };
  const cleanup = contribute(server as unknown as PluginServerContext);
  const invoke = async (method: string, input: unknown) => {
    const entry = handlers.get(method); if (!entry) throw new Error(`no handler ${method}`);
    return entry.contract.output.parse(await entry.handler(entry.contract.input.parse(input), { paseo }));
  };
  // Same steps as the SDK client (callPluginRpc): validate input, invoke, validate output.
  const call = async <C extends PluginRpcContract>(contract: C, input: ZodInput<C["input"]>): Promise<RpcOutput<C>> =>
    contract.output.parseAsync(await invoke(contract.name, await contract.input.parseAsync(input))) as Promise<RpcOutput<C>>;
  return { call, cleanup, handlers };
}

let home = "";
beforeEach(async () => { home = await mkdtemp(join(tmpdir(), "project-notes-rpc-")); process.env.PASEO_HOME = home; await mkdir(join(home, "plugin-data/paseo-project-notes"), { recursive: true }); await writeFile(join(home, "plugin-data/paseo-project-notes/i18n-state.json"), JSON.stringify({ setting: "zh-CN", device: "zh-CN" })); });
afterEach(async () => { await rm(home, { recursive: true, force: true }); });
const pluginRoot = () => join(home, "plugin-data", "paseo-project-notes");
const launchStore = () => new LaunchStore(join(pluginRoot(), "launches"));
async function saveJournal(record: Journal) { await launchStore().save(record); }
async function readJournal(launchId: string) { return launchStore().read(launchId); }
async function writeWorkflows(patch: WorkflowConfigPatch) { await new WorkflowStore(pluginRoot()).write(patch); }

describe("board RPCs", () => {
  it("registers every contract and serves dashboard deltas through validated RPCs", async () => {
    const paseo = fakePaseo();
    const { call, handlers, cleanup } = host(paseo);
    expect([...handlers.keys()].sort()).toEqual(["project-notes.bind-new-note", "project-notes.bind-workspace", "project-notes.bindable-workspaces", "project-notes.canvas.add_comment", "project-notes.canvas.add_manual_artboard", "project-notes.canvas.approve_design", "project-notes.canvas.delete_comment", "project-notes.canvas.delete_design", "project-notes.canvas.delete_manual_artboard", "project-notes.canvas.discard_revision", "project-notes.canvas.edit_text", "project-notes.canvas.export_design", "project-notes.canvas.fork_version", "project-notes.canvas.get-artboard-source", "project-notes.canvas.get_design", "project-notes.canvas.get_design_version", "project-notes.canvas.get_report", "project-notes.canvas.handoff_design", "project-notes.canvas.import_design", "project-notes.canvas.list_designs", "project-notes.canvas.mark_comments_sent", "project-notes.canvas.move_artboard", "project-notes.canvas.move_element", "project-notes.canvas.publish_design", "project-notes.canvas.rename_design", "project-notes.canvas.reopen_decision", "project-notes.canvas.resolve_decision", "project-notes.canvas.run_gate", "project-notes.canvas.save_artboard_content", "project-notes.canvas.save_tweaks", "project-notes.canvas.save_version", "project-notes.canvas.set_primary_version", "project-notes.canvas.start_revision", "project-notes.canvas.submit_review", "project-notes.canvas.switch_version", "project-notes.canvas.sync_revision_to_dev", "project-notes.canvas.undo_reconcile", "project-notes.canvas.update_comment", "project-notes.canvas.update_manual_artboard", "project-notes.canvas.watch_design", "project-notes.client-chunk.get", "project-notes.composer.attachments", "project-notes.composer.capabilities", "project-notes.composer.search", "project-notes.dashboard", "project-notes.deferred.cancel", "project-notes.deferred.enqueue", "project-notes.deferred.list", "project-notes.deferred.resume", "project-notes.deferred.send", "project-notes.design-library.clean", "project-notes.design-library.create-blank", "project-notes.design-library.list", "project-notes.design-library.start-design", "project-notes.design-library.update-meta", "project-notes.design-status", "project-notes.design.templates.delete", "project-notes.design.templates.list", "project-notes.design.templates.save", "project-notes.entity.backlinks", "project-notes.entity.graph", "project-notes.entity.link", "project-notes.entity.portfolio", "project-notes.entity.search", "project-notes.entity.timeline", "project-notes.entity.views.delete", "project-notes.entity.views.list", "project-notes.entity.views.query", "project-notes.entity.views.save", "project-notes.history", "project-notes.launch", "project-notes.launch-cancel-queued", "project-notes.launch-options", "project-notes.launch-restore", "project-notes.launch-status", "project-notes.launches", "project-notes.media.read", "project-notes.media.upload", "project-notes.media.upload-path", "project-notes.orchestrate", "project-notes.projects", "project-notes.prompt.environment", "project-notes.prompts.read", "project-notes.prompts.write", "project-notes.quick.note", "project-notes.quick.send", "project-notes.reconcile-now", "project-notes.report.export", "project-notes.report.list", "project-notes.report.share-config", "project-notes.report.stop", "project-notes.search", "project-notes.space-draft", "project-notes.space-totals", "project-notes.space.dismiss-needs-you", "project-notes.space.inbox", "project-notes.space.resolve-project-action", "project-notes.space.set-project", "project-notes.space.unbind-task", "project-notes.task-context", "project-notes.task.fork_design_branch", "project-notes.task.undo-auto-transition", "project-notes.taxonomy.read", "project-notes.taxonomy.write", "project-notes.unbind-workspace", "project-notes.watch-workspace-state", "project-notes.workflows.read", "project-notes.workspace-note", "project-notes.write"]);
    const empty = await call(readDashboardRpc, {});
    if (empty.unchanged) throw new Error("expected data");
    expect(empty.boards).toEqual([]);
    expect(empty.projects!.map(p => p.id)).toEqual(["__inbox__", "prj_git", "prj_dir"]);
    expect(await call(readDashboardRpc, { revision: empty.revision })).toEqual({ unchanged: true, revision: empty.revision });
    const created = await call(writeBoardRpc, { projectId: "prj_git", requestId: "rpc-create-1", operation: { type: "create", fields } });
    expect(created.replayed).toBe(false);
    const delta = await call(readDashboardRpc, { revision: empty.revision });
    if (delta.unchanged) throw new Error("expected a delta");
    expect(delta.projects).toBeUndefined();
    expect(delta.boards.map(b => [b.projectId, b.revision, b.items.length])).toEqual([["prj_git", 1, 1]]);
    const board = await call(readDashboardRpc, {});
    expect(board.unchanged ? [] : board.boards.find(entry => entry.projectId === "prj_git")!.items[0]!.title).toBe("上线检查");
    // One project list for dashboard polls, the projects RPC and launch options.
    // The projects RPC and the dashboard describe the inbox with the same wording.
    expect((await call(projectsRpc, {})).projects[0]).toEqual({ id: "__inbox__", name: "未归属项目", path: INBOX_DESCRIPTION });
    expect(empty.projects![0]).toEqual({ id: "__inbox__", name: "未归属项目", path: INBOX_DESCRIPTION });
    await call(launchOptionsRpc, {});
    expect(paseo.projects.list).toHaveBeenCalledTimes(1);
    // project.update drops the cached list.
    for (const listener of paseo.projectListeners) listener();
    await call(projectsRpc, {});
    expect(paseo.projects.list).toHaveBeenCalledTimes(2);
    await cleanup();
    expect(paseo.projectListeners.size).toBe(0);
  });

  it("keeps write replay, revision conflicts and the recycle bin behavior", async () => {
    const { call } = host(fakePaseo());
    const input = { projectId: "prj_dir", requestId: "rpc-replay-1", operation: { type: "create" as const, fields } };
    const created = await call(writeBoardRpc, input);
    const replay = await call(writeBoardRpc, input);
    expect(replay).toMatchObject({ itemId: created.itemId, replayed: true });
    await expect(call(writeBoardRpc, { ...input, operation: { type: "create", fields: { ...fields, title: "别的" } } })).rejects.toThrow(/请求标识已用于另一项修改/);
    const updated = await call(writeBoardRpc, { projectId: "prj_dir", requestId: "rpc-update-1", operation: { type: "update", id: created.itemId, expectedRevision: 1, fields: { status: "doing" } } });
    expect(updated.board.items[0]).toMatchObject({ status: "doing", revision: 2 });
    await expect(call(writeBoardRpc, { projectId: "prj_dir", requestId: "rpc-update-2", operation: { type: "update", id: created.itemId, expectedRevision: 1, fields: { title: "旧草稿" } } })).rejects.toThrow(/另一台设备/);
    const deleted = await call(writeBoardRpc, { projectId: "prj_dir", requestId: "rpc-delete-1", operation: { type: "delete", id: created.itemId, expectedRevision: 2 } });
    expect(deleted.board.items[0]!.deletedAt).not.toBeNull();
    await expect(call(writeBoardRpc, { projectId: "prj_dir", requestId: "rpc-update-3", operation: { type: "update", id: created.itemId, expectedRevision: 3, fields: { title: "x" } } })).rejects.toThrow(/回收站/);
    const restored = await call(writeBoardRpc, { projectId: "prj_dir", requestId: "rpc-restore-1", operation: { type: "restore", id: created.itemId, expectedRevision: 3 } });
    expect(restored.board.items[0]!.deletedAt).toBeNull();
    await expect(call(writeBoardRpc, { projectId: "prj_dir", requestId: "short", operation: { type: "create", fields } })).rejects.toThrow();
  });

  it("aligns writeBoardRpc compactResponse dashboardRevision VIEW_KEY (summary:0) for delta reads and emits fine-grained state events", async () => {
    const paseo = fakePaseo();
    const { call, handlers, cleanup } = host(paseo);
    const pushed: WorkspaceStateEvent[] = [];
    const ac = new AbortController();
    const subEntry = handlers.get(watchWorkspaceStateSub.name);
    expect(subEntry).toBeDefined();
    const stopSub = (await subEntry!.handler(
      { workspaceId: "*" },
      { paseo, push: (ev: unknown) => pushed.push(watchWorkspaceStateSub.event.parse(ev)), signal: ac.signal } as never,
    )) as (() => void) | undefined;

    try {
      const initial = await call(readDashboardRpc, { projection: "summary", includeTrash: false });
      if (initial.unchanged) throw new Error("expected initial summary dashboard");
      expect(initial.mode).toBe("full");

      // Compact write returns a dashboardRevision aligned with summary:0 (never full:1).
      const created = await call(writeBoardRpc, {
        projectId: "prj_git",
        requestId: "rpc-compact-viewkey-1",
        compactResponse: true,
        operation: { type: "create", fields },
      });
      expect(created.compact).toBe(true);
      expect(created.dashboardRevision).toBeTruthy();

      // Polling immediately with the returned dashboardRevision hits unchanged: true (zero forced full reload!).
      expect(
        await call(readDashboardRpc, {
          revision: created.dashboardRevision,
          projection: "summary",
          includeTrash: false,
        }),
      ).toEqual({ unchanged: true, revision: created.dashboardRevision });

      // A subsequent write advances cleanly to an incremental delta (never degrading to mode: "full").
      const second = await call(writeBoardRpc, {
        projectId: "prj_git",
        requestId: "rpc-compact-viewkey-2",
        compactResponse: true,
        operation: { type: "create", fields: { ...fields, title: "第二项检查" } },
      });
      expect(second.dashboardRevision).not.toBe(created.dashboardRevision);
      const delta = await call(readDashboardRpc, {
        revision: created.dashboardRevision,
        projection: "summary",
        includeTrash: false,
      });
      if (delta.unchanged) throw new Error("expected delta after second write");
      expect(delta.mode).toBe("delta");
      expect(delta.baseRevision).toBe(created.dashboardRevision);

      // Subscription event retains originRequestId on board writes and uses "prompt" (not "board") on prompt writes.
      expect(pushed.some(ev => ev.reason === "board" && ev.originRequestId === "rpc-compact-viewkey-1")).toBe(true);
      pushed.length = 0;
      await call(promptsWriteRpc, {
        requestId: "rpc-prompt-reason-1",
        operation: { type: "create", fields: { title: "模板", body: "内容 {{x}}", pinned: false } },
      });
      expect(pushed.map(ev => ev.reason)).toEqual(["prompt"]);
    } finally {
      ac.abort();
      stopSub?.();
      await cleanup();
    }
  });
});

describe("configuration RPCs", () => {
  it("reads the user overlay merged over the shipped workflow defaults", async () => {
    const { call } = host(fakePaseo());
    const initial = await call(workflowsReadRpc, {});
    expect(initial.revision).toBe(0);
    expect(initial.config.space).toMatchObject({ mode: "per-task", isolation: "worktree", concurrent: 1 });
    expect(initial.defaults.workflows.items.direct).toBeTruthy();
    await writeWorkflows({ space: { concurrent: 2 }, workflows: { default: "direct", items: { direct: { name: "直接", stages: [{ id: "run", role: "orchestrator", skills: [] }] } } } });
    const written = await call(workflowsReadRpc, {});
    expect(written.revision).toBe(1);
    expect(written.config.space.concurrent).toBe(2);
    expect(written.config.templates.task).toBe(initial.defaults.templates.task);
  });

  it("validates a pool's repository bindings against the current projects", async () => {
    const { call } = host(fakePaseo());
    const base = await call(readTaxonomyRpc, {});
    const withPool = await call(writeTaxonomyRpc, { expectedRevision: base.revision, operation: { type: "pool.create", name: "Web 应用" } });
    const poolId = withPool.pools[0]!.id;
    await expect(call(writeTaxonomyRpc, { expectedRevision: withPool.revision, operation: { type: "pool.update", id: poolId, repoIds: ["prj_missing"] } })).rejects.toThrow(/仓库/);
    const bound = await call(writeTaxonomyRpc, { expectedRevision: withPool.revision, operation: { type: "pool.update", id: poolId, repoIds: ["prj_git"] } });
    expect(bound.pools[0]!.repoIds).toEqual(["prj_git"]);
  });
});

describe("Space cleanup on pool changes", () => {
  const spaceEntry = (key: string, poolId: string, workspaceId = "wks_space") => ({
    key, workspaceId, title: "Space", projectId: "prj_git", poolId, isolation: "local" as const, state: "active" as const,
    createdAt: "2026-12-17T00:00:00.000Z", updatedAt: "2026-12-17T00:00:00.000Z",
  });
  async function writeSpaces(entries: Record<string, SpaceEntry>) {
    const store = new SpaceStore(pluginRoot());
    await store.update(file => {
      file.entries = { ...entries };
      file.log = [];
    });
  }
  async function readSpaces() {
    return new SpaceStore(pluginRoot()).read();
  }

  it("archives and drops the Space of a deleted pool, recording pool-deleted in the Space log", async () => {
    const paseo = fakePaseo();
    const { call } = host(paseo);
    const base = await call(readTaxonomyRpc, {});
    const created = await call(writeTaxonomyRpc, { expectedRevision: base.revision, operation: { type: "pool.create", name: "废弃池" } });
    const poolId = created.pools.find(pool => pool.name === "废弃池")!.id;
    const key = `pool:${poolId}`;
    await writeSpaces({ [key]: spaceEntry(key, poolId) });
    await call(writeTaxonomyRpc, { expectedRevision: created.revision, operation: { type: "pool.delete", id: poolId } });
    const spaces = await readSpaces();
    expect(spaces.entries).toEqual({});
    expect(spaces.log).toEqual([expect.objectContaining({ key, workspaceId: "wks_space", reason: "pool-deleted", archivedPages: 0 })]);
  });

  it("keeps the Space of a deleted pool while an active task is still linked to it", async () => {
    const paseo = fakePaseo();
    const { call } = host(paseo);
    const base = await call(readTaxonomyRpc, {});
    const created = await call(writeTaxonomyRpc, { expectedRevision: base.revision, operation: { type: "pool.create", name: "仍在使用" } });
    const poolId = created.pools.find(pool => pool.name === "仍在使用")!.id;
    const key = `pool:${poolId}`;
    await writeSpaces({ [key]: spaceEntry(key, poolId) });
    const item = await call(writeBoardRpc, { projectId: "__inbox__", requestId: "spaces-active-task", operation: { type: "create", fields } });
    await saveJournal({
      launchId: "launch-linked-0001", inputHash: "h", stage: "started", workspaceId: "wks_space", agentId: "agent-linked",
      itemId: item.itemId, sourceProjectId: "__inbox__", createdAt: "2026-12-17T00:00:00.000Z", error: null,
    });
    await call(writeTaxonomyRpc, { expectedRevision: created.revision, operation: { type: "pool.delete", id: poolId } });
    const spaces = await readSpaces();
    expect(spaces.entries[key]).toBeDefined();
    expect(spaces.log).toEqual([]);
  });

  it("drops a repo Space when its pool unbound that repository, and logs repo-unbound", async () => {
    const paseo = fakePaseo();
    const { call } = host(paseo);
    await writeWorkflows({ space: { mode: "per-repo" } });
    const base = await call(readTaxonomyRpc, {});
    const withPool = await call(writeTaxonomyRpc, { expectedRevision: base.revision, operation: { type: "pool.create", name: "多仓库池" } });
    const poolId = withPool.pools.find(pool => pool.name === "多仓库池")!.id;
    const bound = await call(writeTaxonomyRpc, { expectedRevision: withPool.revision, operation: { type: "pool.update", id: poolId, repoIds: ["prj_git"] } });
    const key = "repo:prj_git";
    await writeSpaces({ [key]: spaceEntry(key, poolId) });
    await call(writeTaxonomyRpc, { expectedRevision: bound.revision, operation: { type: "pool.update", id: poolId, repoIds: [] } });
    const spaces = await readSpaces();
    expect(spaces.entries).toEqual({});
    expect(spaces.log).toEqual([expect.objectContaining({ key, workspaceId: "wks_space", reason: "repo-unbound", archivedPages: 0 })]);
  });

  it("keeps a repo Space while an active task still belongs to that repository", async () => {
    const paseo = fakePaseo();
    const { call } = host(paseo);
    await writeWorkflows({ space: { mode: "per-repo" } });
    const base = await call(readTaxonomyRpc, {});
    const withPool = await call(writeTaxonomyRpc, { expectedRevision: base.revision, operation: { type: "pool.create", name: "多仓库池" } });
    const poolId = withPool.pools.find(pool => pool.name === "多仓库池")!.id;
    const bound = await call(writeTaxonomyRpc, { expectedRevision: withPool.revision, operation: { type: "pool.update", id: poolId, repoIds: ["prj_git"] } });
    const key = "repo:prj_git";
    await writeSpaces({ [key]: spaceEntry(key, poolId) });
    await call(writeBoardRpc, { projectId: "prj_git", requestId: "repo-active-task", operation: { type: "create", fields: { ...fields, repoId: "prj_git" } } });
    await call(writeTaxonomyRpc, { expectedRevision: bound.revision, operation: { type: "pool.update", id: poolId, repoIds: [] } });
    const spaces = await readSpaces();
    expect(spaces.entries[key]).toBeDefined();
    expect(spaces.log).toEqual([]);
  });
});

describe("launch RPCs", () => {
  async function seed(call: ReturnType<typeof host>["call"]) {
    return (await call(writeBoardRpc, { projectId: "__inbox__", requestId: "rpc-seed-1", operation: { type: "create", fields } })).itemId;
  }
  const launchInput = (itemId: string, overrides: Partial<LaunchInput> = {}): LaunchInput => ({
    launchId: "launch-test-0001", sourceProjectId: "__inbox__", itemId, projectId: "prj_git", title: "上线检查", prompt: "上线检查\n\n逐项核对",
    isolation: "worktree", baseBranch: "main", provider: "claude", model: "m1", modeId: "auto", thinkingOptionId: "high", ...overrides,
  });
  async function settle(call: ReturnType<typeof host>["call"], launchId: string) {
    // By time, not by count: a loaded full run (plugins tested in parallel) can take longer than 50 short polls.
    const end = performance.now() + 5_000;
    while (performance.now() < end) {
      const receipt = await call(launchStatusRpc, { launchId });
      if (receipt && ["started", "rejected", "uncertain"].includes(receipt.stage)) return receipt;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    throw new Error("launch did not settle");
  }

  it("reuses one provider catalogue until Paseo reports an update", async () => {
    const paseo = fakePaseo();
    const { call } = host(paseo);
    const none = await call(launchOptionsRpc, {});
    expect(none).toMatchObject({ project: null, providers: [] });
    expect(none.projects.map(p => p.kind)).toEqual(["git", "non_git"]);
    // Agent 配置 are global Paseo settings: the new-note dialog reads them without a project.
    expect(none.agents).toEqual([
      { id: "implementation", name: "实现", provider: "omp", model: "acme/model-fast", modeId: "full", thinkingOptionId: "max", notes: "用于写代码、改代码、修 bug" },
      { id: "review", name: "审查", provider: "claude", model: "m1", modeId: "plan", thinkingOptionId: "high", notes: "用于代码审查与方案复核" },
    ]);
    const options = await call(launchOptionsRpc, { projectId: "prj_git" });
    expect(options.providers.map(p => p.id)).toEqual(["claude", "gemini"]);
    expect(options.providers[0]!.models).toEqual([{ id: "m1", label: "Model 1", isDefault: true, thinkingOptions: [{ id: "high", label: "High" }], defaultThinkingOptionId: "high" }]);
    expect(options.agents).toEqual([
      { id: "implementation", name: "实现", provider: "omp", model: "acme/model-fast", modeId: "full", thinkingOptionId: "max", notes: "用于写代码、改代码、修 bug" },
      { id: "review", name: "审查", provider: "claude", model: "m1", modeId: "plan", thinkingOptionId: "high", notes: "用于代码审查与方案复核" },
    ]);
    expect(paseo.providers.waitForReady).not.toHaveBeenCalled();
    // The dialog's open and the launch's validation share one catalogue instead of querying the daemon twice.
    await call(launchOptionsRpc, { projectId: "prj_git" });
    expect(paseo.providers.snapshot).toHaveBeenCalledTimes(1);
    paseo.catalog = { entries: [{ ...ready("gemini"), status: "unavailable", models: [] }] };
    for (const listener of paseo.providerListeners) listener();
    const reread = await call(launchOptionsRpc, { projectId: "prj_git" });
    expect(reread.providers.map(p => p.id)).toEqual(["gemini"]);
    expect(paseo.providers.snapshot).toHaveBeenCalledTimes(2);
    expect(paseo.providers.waitForReady).toHaveBeenCalledWith(expect.objectContaining({ cwd: "/repo/git" }));
  });

  it("passes Agent notes through, falls back to description and trims blanks to null", async () => {
    const paseo = fakePaseo();
    paseo.config.get = vi.fn(async () => ({ requestId: "r", config: {
      plugins: { "paseo-project-notes": { source: "directory" as const, path: "/plugin" } },
      daemon: { agentProfiles: [
        { id: "a", name: "A", provider: "omp", model: "m", notes: "  写代码  " },
        { id: "b", name: "B", provider: "omp", model: "m", description: "  审查方案  " },
        { id: "c", name: "C", provider: "omp", model: "m", notes: "   ", description: "  " },
      ] },
    } })) as never;
    const { call } = host(paseo);
    const options = await call(launchOptionsRpc, {});
    expect(options.agents.map(agent => agent.notes)).toEqual(["写代码", "审查方案", null]);
  });

  it("reads the catalogue again while a provider is still starting", async () => {
    const paseo = fakePaseo();
    const starting = { entries: [ready("claude"), { ...ready("omp"), status: "loading", models: [] }] };
    const started = { entries: [ready("claude"), ready("omp")] };
    paseo.catalog = starting;
    // The daemon starts providers lazily: the first read catches omp loading, the next one finds it ready.
    paseo.providers.snapshot = vi.fn(async () => { const current = paseo.catalog; paseo.catalog = started; return current; });
    const { call } = host(paseo);
    const options = await call(launchOptionsRpc, { projectId: "prj_git" });
    expect(paseo.providers.snapshot).toHaveBeenCalledTimes(2);
    expect(options.providers.find(provider => provider.id === "omp")).toMatchObject({ status: "ready" });
  });

  it("offers the default model for a ready provider without selectable models", async () => {
    const paseo = fakePaseo();
    paseo.catalog = { entries: [
      { ...ready("example"), models: [] },
      { ...ready("hidden-only"), models: [{ id: "hidden", label: "Hidden", isSelectable: false }] },
      { ...ready("loading"), status: "loading", models: [] },
      { ...ready("unavailable"), status: "unavailable", models: [] },
      { ...ready("disabled"), enabled: false, models: [] },
    ] } as never;
    const { call } = host(paseo);
    const options = await call(launchOptionsRpc, { projectId: "prj_git" });
    const defaultModel = { id: "default", label: "默认", isDefault: true, thinkingOptions: [], defaultThinkingOptionId: null };
    expect(options.providers.map(provider => [provider.id, provider.models])).toEqual([
      ["example", [defaultModel]], ["hidden-only", [defaultModel]], ["loading", []], ["unavailable", []],
    ]);
    expect(paseo.providers.waitForReady).not.toHaveBeenCalled();
  });

  it("launches the provider's default model without a custom profile", async () => {
    const paseo = fakePaseo();
    paseo.catalog = { entries: [{ ...ready("example"), models: [] }] };
    const { call } = host(paseo);
    const options = await call(launchOptionsRpc, { projectId: "prj_git" });
    expect(options.providers[0]!.models[0]).toMatchObject({ id: "default", isDefault: true });
    const itemId = await seed(call), launchId = "launch-default-model";
    await call(launchRpc, launchInput(itemId, { launchId, provider: "example", model: "default", modeId: "plan", thinkingOptionId: null }));
    expect(await settle(call, launchId)).toMatchObject({ stage: "started" });
    expect(paseo.log.agents[0]!.config).toEqual({ provider: "example/default", modeId: "plan" });
    expect(paseo.log.agents[0]!.prompt).toContain("上线检查\n\n逐项核对");
    expect(paseo.log.sends).toEqual([]);
  });

  it("creates one workspace and agent per launch with 0.9 idempotency keys", async () => {
    const paseo = fakePaseo();
    const { call } = host(paseo);
    const itemId = await seed(call);
    const accepted = await call(launchRpc, launchInput(itemId));
    expect(accepted).toMatchObject({ stage: "prepared", replayed: false, workspaceId: null });
    const done = await settle(call, "launch-test-0001");
    expect(done).toMatchObject({ stage: "started", workspaceId: "wks_0000000000000001", agentId: "agent-1", error: null });
    expect(paseo.log.workspaces).toEqual([expect.objectContaining({
      idempotencyKey: "project-notes:launch-test-0001:workspace", title: "上线检查",
      source: expect.objectContaining({ kind: "worktree", projectId: "prj_git", cwd: "/repo/git", action: "branch-off", baseBranch: "main", branchName: expect.stringMatching(/^notes\//) }),
    })]);
    const attachments = [{ type: "text", mimeType: "text/plain", contextKind: "project-notes", title: `记录 #${itemId.slice(0, 8)} · 上线检查`, text: `来源：记录 #${itemId}\n项目：未归属项目\n标题：上线检查\n状态：待办\n重点：是` }];
    // The agent is created with its first task and attachments, so a launch is one daemon request, not create-then-send.
    expect(paseo.log.agents).toEqual([expect.objectContaining({
      idempotencyKey: "project-notes:launch-test-0001:agent", title: "上线检查", autoArchive: false,
      config: { provider: "claude/m1", modeId: "auto", thinkingOptionId: "high" },
      labels: { "project-notes.launch-id": "launch-test-0001", "project-notes.item-id": itemId },
      prompt: expect.stringContaining(`${attachments[0]!.text}`), clientMessageId: "project-notes-launch-test-0001",
    })]);
    expect(paseo.log.sends).toEqual([]);
    expect(paseo.log.workspaces[0]).not.toHaveProperty("firstAgentContext");
    // Double tap / retry: the same intent replays the receipt and creates nothing.
    expect(await call(launchRpc, launchInput(itemId))).toMatchObject({ stage: "started", replayed: true, agentId: "agent-1" });
    await expect(call(launchRpc, launchInput(itemId, { title: "另一件事" }))).rejects.toThrow(/已经用于不同内容/);
    expect(paseo.log.workspaces).toHaveLength(1);
    const journal = await readJournal("launch-test-0001");
    expect(journal).toMatchObject({ stage: "started", agentId: "agent-1" });
  });

  it("deduplicates concurrent taps and overlapping plugin processes", async () => {
    const paseo = fakePaseo();
    const first = host(paseo), second = host(paseo);
    const itemId = await seed(first.call);
    const input = launchInput(itemId, { launchId: "launch-test-0002", isolation: "local", baseBranch: undefined });
    await Promise.all([first.call(launchRpc, input), first.call(launchRpc, input), second.call(launchRpc, input)]);
    await settle(first.call, "launch-test-0002");
    await settle(second.call, "launch-test-0002");
    expect(paseo.log.workspaces).toHaveLength(1);
    expect(paseo.log.workspaces[0]!.source).toEqual({ kind: "directory", projectId: "prj_git", path: "/repo/git" });
    expect(paseo.log.agents).toHaveLength(1);
  });

  it("keeps the edited task as the message and attaches metadata without the original note body", async () => {
    const paseo = fakePaseo();
    const { call } = host(paseo);
    const created = await call(writeBoardRpc, { projectId: "prj_git", requestId: "launch-long-source", operation: { type: "create", fields: { ...fields, body: "中文😀".repeat(4000) } } });
    const itemId = created.board.items[0]!.id;
    await call(launchRpc, launchInput(itemId, { launchId: "launch-source-context", sourceProjectId: "prj_git", prompt: "只执行这个经过修改的任务", title: "新的工作区标题" }));
    expect(await settle(call, "launch-source-context")).toMatchObject({ stage: "started" });
    const launchAgent = paseo.log.agents[0] as { prompt: string };
    expect(launchAgent.prompt.startsWith("只执行这个经过修改的任务")).toBe(true);
    // The source block carries the note's identity, status and priority, never its body.
    expect(launchAgent.prompt).toContain("标题：上线检查");
    expect(launchAgent.prompt).not.toContain("中文😀");
    expect(Buffer.byteLength(launchAgent.prompt, "utf8")).toBeLessThanOrEqual(33000);
    expect(paseo.log.workspaces[0]).not.toHaveProperty("firstAgentContext");
  });

  it("rejects without creating anything when validation fails, and marks later failures uncertain", async () => {
    const paseo = fakePaseo();
    const { call } = host(paseo);
    const itemId = await seed(call);
    await call(launchRpc, launchInput(itemId, { launchId: "launch-bad-provider", provider: "codex" }));
    expect(await settle(call, "launch-bad-provider")).toMatchObject({ stage: "rejected", workspaceId: null, error: expect.stringMatching(/provider 当前不可用.*尚未创建工作区/) });
    await call(launchRpc, launchInput(itemId, { launchId: "launch-bad-worktree", projectId: "prj_dir" }));
    expect(await settle(call, "launch-bad-worktree")).toMatchObject({ stage: "rejected", error: expect.stringMatching(/不支持 Git worktree/) });
    await call(launchRpc, launchInput(itemId, { launchId: "launch-bad-profile", profileId: "review", modeId: "auto" }));
    expect(await settle(call, "launch-bad-profile")).toMatchObject({ stage: "rejected", error: expect.stringMatching(/Agent 配置已变化/) });
    expect(paseo.log.workspaces).toHaveLength(0);
    paseo.workspaces.create.mockImplementationOnce(async () => ({ id: "wks_ffffffffffffffff", agents: { create: vi.fn(async () => { throw new Error("provider 启动失败"); }) } }) as never);
    await call(launchRpc, launchInput(itemId, { launchId: "launch-agent-fails" }));
    expect(await settle(call, "launch-agent-fails")).toMatchObject({ stage: "uncertain", workspaceId: "wks_ffffffffffffffff", agentId: null, error: expect.stringMatching(/provider 启动失败.*可能已经创建/) });
  });

  it("caps provider and launch errors before they reach the app", async () => {
    const paseo = fakePaseo();
    paseo.catalog = { entries: [{ ...ready("claude"), error: "供应商错误".repeat(1_000) }] } as never;
    const { call } = host(paseo);
    const options = await call(launchOptionsRpc, { projectId: "prj_git" });
    expect(Array.from(options.providers[0]!.error!)).toHaveLength(500);
    expect(options.providers[0]!.error).toMatch(/^(供应商错误)+供应商错…$/);
    const itemId = await seed(call);
    paseo.workspaces.create.mockImplementationOnce(async () => { throw new Error("工作区失败".repeat(1_000)); });
    await call(launchRpc, launchInput(itemId, { launchId: "launch-long-error" }));
    const receipt = await settle(call, "launch-long-error");
    expect(receipt.error).toMatch(/^(工作区失败)+工作区失…。工作区或会话可能已经创建，请先检查，不会自动重复启动。$/);
    expect(Array.from(receipt.error!).length).toBeLessThan(560);
    // A journal from an older version with an uncapped error is capped on the way out too.
    await saveJournal({ launchId: "launch-old-error", inputHash: "x", stage: "uncertain", workspaceId: null, agentId: null, error: "旧".repeat(5_000) });
    expect(Array.from((await call(launchStatusRpc, { launchId: "launch-old-error" }))!.error!).length).toBeLessThanOrEqual(600);
  });

  it("launches a Paseo Agent 配置 and passes its options (including legacy featureValues fallback)", async () => {
    const paseo = fakePaseo();
    const { call } = host(paseo);
    const itemId = await seed(call);
    await call(launchRpc, launchInput(itemId, { launchId: "launch-profile-review", profileId: "review", provider: "claude", model: "m1", modeId: "plan", thinkingOptionId: "high" }));
    expect(await settle(call, "launch-profile-review")).toMatchObject({ stage: "started" });
    expect(paseo.log.agents[0]!.config).toEqual({ provider: "claude/m1", modeId: "plan", thinkingOptionId: "high", options: { fast: true } });

    // Paseo 0.22 `profile.options` takes precedence over legacy `featureValues`.
    const paseoV22 = fakePaseo();
    paseoV22.config.get.mockResolvedValue({
      requestId: "r",
      config: {
        plugins: { "paseo-project-notes": { source: "directory" as const, path: "/plugin" } },
        daemon: {
          agentProfiles: [
            { id: "v22", name: "新版", provider: "claude", model: "m1", modeId: "plan", thinkingOptionId: "high", featureValues: { fast: false, legacy: true }, options: { fast: true, effort: "max" } },
          ],
        },
      },
    } as never);
    const { call: callV22 } = host(paseoV22);
    await callV22(launchRpc, launchInput(itemId, { launchId: "launch-profile-v22", profileId: "v22", provider: "claude", model: "m1", modeId: "plan", thinkingOptionId: "high" }));
    expect(await settle(callV22, "launch-profile-v22")).toMatchObject({ stage: "started" });
    expect(paseoV22.log.agents[0]!.config).toEqual({
      provider: "claude/m1",
      modeId: "plan",
      thinkingOptionId: "high",
      options: { fast: true, legacy: true, effort: "max" },
    });
  });

  it("hands a filed task to one omp session that orchestrates with its own subagents", async () => {
    const paseo = fakePaseo();
    paseo.catalog = { entries: [{ ...ready("omp"), label: "Oh My Pi", models: [
      { id: "acme/model-fast", label: "model-fast", isDefault: true, thinkingOptions: [{ id: "max", label: "Max" }], defaultThinkingOptionId: "max" },
    ], modes: [{ id: "full", label: "Full Access" }], defaultModeId: "full" }] } as never;
    const { call } = host(paseo);
    const created = await call(writeBoardRpc, { projectId: "prj_git", requestId: "orchestrate-seed", operation: { type: "create", fields } });
    const itemId = created.itemId;
    const accepted = await call(orchestrateRpc, { launchId: "launch-orchestrate-01", sourceProjectId: "prj_git", itemId, projectId: "prj_git" });
    expect(accepted).toMatchObject({ stage: "prepared", replayed: false });
    expect(await settle(call, "launch-orchestrate-01")).toMatchObject({ stage: "started" });
    expect(paseo.log.workspaces[0]!.source).toMatchObject({ kind: "worktree", projectId: "prj_git", cwd: "/repo/git" });
    expect(paseo.log.agents[0]!.config).toEqual({ provider: "omp/acme/model-fast", modeId: "full", thinkingOptionId: "max" });
    const prompt = String(paseo.log.agents[0]!.prompt);
    expect(prompt).toContain(`node "/plugin/bin/notes.mjs" task status ${itemId} doing`);
    expect(prompt).toContain(`【任务】#${itemId.slice(0, 8)}`);
    expect(prompt).not.toContain("skill://");
    expect(paseo.log.agents[0]!.labels).toEqual({ "project-notes.launch-id": "launch-orchestrate-01", "project-notes.item-id": itemId });
  });

  it("refuses orchestration when a role explicitly maps to a provider that is not ready", async () => {
    const paseo = fakePaseo();
    const { call } = host(paseo);
    await writeWorkflows({ roles: { orchestrator: "implementation", designer: "implementation" } });
    const created = await call(writeBoardRpc, { projectId: "prj_git", requestId: "orchestrate-no-omp", operation: { type: "create", fields } });
    await expect(call(orchestrateRpc, { launchId: "launch-orchestrate-02", sourceProjectId: "prj_git", itemId: created.itemId, projectId: "prj_git" })).rejects.toThrow(/omp/);
    expect(paseo.log.workspaces).toHaveLength(0);
  });

  it("reports an interrupted launch as uncertain and looks up, never creates, what already exists", async () => {
    const paseo = fakePaseo();
    await saveJournal({ launchId: "launch-interrupted", inputHash: "x", stage: "creating_agent", workspaceId: "wks_0000000000000009", agentId: null, error: null });
    paseo.agents.list.mockResolvedValueOnce({ requestId: "r", entries: [{ agent: { id: "agent-9", workspaceId: "wks_0000000000000009", labels: { "project-notes.launch-id": "launch-interrupted" } } }], pageInfo: { nextCursor: null, prevCursor: null, hasMore: false } });
    const { call } = host(paseo); // a fresh plugin process
    const status = await call(launchStatusRpc, { launchId: "launch-interrupted" });
    expect(status).toMatchObject({ stage: "uncertain", workspaceId: "wks_0000000000000009", agentId: "agent-9", replayed: true, error: expect.stringMatching(/启动流程已中断/) });
    expect(paseo.agents.list).toHaveBeenCalledWith(expect.objectContaining({ filter: { labels: { "project-notes.launch-id": "launch-interrupted" }, includeArchived: true } }));
    expect(paseo.workspaces.create).not.toHaveBeenCalled();
    // A failing lookup still answers.
    await saveJournal({ launchId: "launch-interrupted-2", inputHash: "x", stage: "creating_workspace", workspaceId: null, agentId: null, error: null });
    paseo.agents.list.mockRejectedValueOnce(new Error("offline"));
    expect(await call(launchStatusRpc, { launchId: "launch-interrupted-2" })).toMatchObject({ stage: "uncertain", workspaceId: null, agentId: null });
    expect(await call(launchStatusRpc, { launchId: "launch-unknown-1" })).toBeNull();
  });

  it("durably rejects an interrupted prepared launch only after read-only lookups find no resources", async () => {
    const paseo = fakePaseo();
    const launchId = "launch-prepared-empty";
    await saveJournal({ launchId, inputHash: "x", projectId: "prj_git", isolation: "worktree", stage: "prepared", workspaceId: null, agentId: null, error: null });
    const { call } = host(paseo);
    expect(await call(launchStatusRpc, { launchId })).toMatchObject({ stage: "rejected", workspaceId: null, agentId: null, error: expect.stringContaining("尚未创建") });
    expect(await readJournal(launchId)).toMatchObject({ stage: "rejected" });
    expect(await host(paseo).call(launchStatusRpc, { launchId })).toMatchObject({ stage: "rejected" });
    expect(paseo.agents.list).toHaveBeenCalledTimes(1);
    expect(paseo.workspaces.list).toHaveBeenCalledTimes(1);
    expect(paseo.workspaces.create).not.toHaveBeenCalled();
    expect(paseo.log.sends).toEqual([]);
  });

  it.each(["agent", "workspace", "offline", "incomplete"])("keeps prepared recovery uncertain when lookup is %s", async scenario => {
    const paseo = fakePaseo();
    const launchId = `launch-prepared-${scenario}`;
    await saveJournal({ launchId, inputHash: "x", stage: "prepared", workspaceId: null, agentId: null, error: null });
    if (scenario === "agent") paseo.agents.list.mockResolvedValueOnce({ requestId: "r", entries: [{ agent: { id: "found-agent", workspaceId: "wks_found", labels: { "project-notes.launch-id": launchId } } }], pageInfo: { nextCursor: null, prevCursor: null, hasMore: false } });
    if (scenario === "workspace") paseo.workspaces.list.mockResolvedValueOnce({ requestId: "r", entries: [{ id: "wks_found", worktreeSlug: `notes-${createHash("sha256").update(launchId).digest("hex").slice(0, 12)}` }], pageInfo: { nextCursor: null, prevCursor: null, hasMore: false } });
    if (scenario === "offline") paseo.workspaces.list.mockRejectedValueOnce(new Error("offline"));
    if (scenario === "incomplete") paseo.workspaces.list.mockResolvedValueOnce({ requestId: "r", entries: [], pageInfo: { nextCursor: null, prevCursor: null, hasMore: true } });
    const result = await host(paseo).call(launchStatusRpc, { launchId });
    expect(result).toMatchObject({ stage: "uncertain", workspaceId: scenario === "agent" || scenario === "workspace" ? "wks_found" : null, agentId: scenario === "agent" ? "found-agent" : null });
    expect(await readJournal(launchId)).toMatchObject({ stage: scenario === "agent" || scenario === "workspace" ? "uncertain" : "prepared" });
    expect(paseo.workspaces.create).not.toHaveBeenCalled();
    expect(paseo.log.sends).toEqual([]);
  });

  it("recovers an uncertain agent after a lost create reply, persists IDs, and never sends", async () => {
    const paseo = fakePaseo();
    const { call } = host(paseo);
    const itemId = await seed(call);
    const launchId = "launch-lost-agent-reply";
    paseo.workspaces.create.mockImplementationOnce(async () => ({ id: "wks_2222222222222222", agents: { create: vi.fn(async () => { throw new Error("创建响应丢失"); }) } }) as never);
    await call(launchRpc, launchInput(itemId, { launchId }));
    expect(await settle(call, launchId)).toMatchObject({ stage: "uncertain", agentId: null });
    // The daemon's catalogue can lag behind the failed request. A later explicit query retries the read.
    expect(await call(launchStatusRpc, { launchId })).toMatchObject({ stage: "uncertain", agentId: null });
    paseo.agents.list.mockRejectedValueOnce(new Error("暂时离线"));
    expect(await call(launchStatusRpc, { launchId })).toMatchObject({ stage: "uncertain", agentId: null });
    paseo.agents.list.mockResolvedValueOnce({ requestId: "r", entries: [{ agent: { id: "recovered-agent", workspaceId: "wks_2222222222222222", labels: { "project-notes.launch-id": launchId } } }], pageInfo: { nextCursor: null, prevCursor: null, hasMore: false } });
    const found = await call(launchStatusRpc, { launchId });
    expect(found).toMatchObject({ stage: "uncertain", agentId: "recovered-agent", workspaceId: "wks_2222222222222222", error: expect.stringContaining("创建响应丢失") });
    const saved = await readJournal(launchId);
    expect(saved).toMatchObject({ stage: "uncertain", agentId: "recovered-agent" });
    const reads = paseo.agents.list.mock.calls.length;
    expect(await host(paseo).call(launchStatusRpc, { launchId })).toMatchObject({ stage: "uncertain", agentId: "recovered-agent" });
    expect(paseo.agents.list).toHaveBeenCalledTimes(reads);
    expect(paseo.workspaces.create).toHaveBeenCalledTimes(1);
    expect(paseo.log.sends).toEqual([]);
  });

  it("stops an active launch when the plugin unloads", async () => {
    const paseo = fakePaseo();
    let release!: () => void;
    paseo.workspaces.create.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve({ id: "wks_1111111111111111", agents: { create: vi.fn() } } as never); }));
    const { call, cleanup } = host(paseo);
    const itemId = await seed(call);
    await call(launchRpc, launchInput(itemId, { launchId: "launch-unload-1" }));
    await vi.waitFor(() => expect(paseo.workspaces.create).toHaveBeenCalled());
    let stopped = false;
    const stopping = Promise.resolve(cleanup()).then(() => { stopped = true; });
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(stopped).toBe(false);
    release();
    await stopping;
    const receipt = await call(launchStatusRpc, { launchId: "launch-unload-1" });
    expect(receipt).toMatchObject({ stage: "uncertain", workspaceId: "wks_1111111111111111", error: expect.stringMatching(/插件正在重载/) });
    expect(paseo.log.sends).toEqual([]);
  });

  it("finds the note behind a workspace for the chat footer", async () => {
    const { call } = host(fakePaseo());
    const itemId = await seed(call);
    await saveJournal({
      launchId: "launch-note-0001", inputHash: "h", stage: "started", workspaceId: "wks_note", agentId: "agent-note",
      itemId, sourceProjectId: "__inbox__", createdAt: new Date().toISOString(), error: null,
    });
    expect(await call(workspaceNoteRpc, { workspaceId: "wks_note" })).toEqual({
      note: { projectId: "__inbox__", itemId, title: "上线检查", status: "todo", workType: "requirement" },
      notes: [{ projectId: "__inbox__", itemId, title: "上线检查", status: "todo", workType: "requirement" }],
    });
    expect(await call(workspaceNoteRpc, { workspaceId: "wks_other" })).toEqual({ note: null, notes: [] });
  });

  it("drafts a new note from the conversation's user messages", async () => {
    const paseo = fakePaseo();
    paseo.agents.ref = vi.fn((id: string) => ({ id, refresh: vi.fn(async () => null), send: vi.fn(async () => undefined), timeline: { refetch: vi.fn(async () => ({ entries: [
      { item: { type: "assistant_message", text: "好的" } },
      { item: { type: "user_message", text: "登录页点不动了，一直转圈" } },
      { item: { type: "user_message", text: "补一句：只在 Safari 复现" } },
    ] })) } })) as never;
    const { call } = host(paseo);
    expect(await call(spaceDraftRpc, { agentId: "agent-space" })).toEqual({
      title: "登录页点不动了",
      body: "登录页点不动了，一直转圈\n\n补一句：只在 Safari 复现",
      workType: "bug",
      poolId: null,
    });
    expect(await call(spaceDraftRpc, { agentId: "agent-space", refine: false })).toEqual({
      title: "登录页点不动了",
      body: "登录页点不动了，一直转圈\n\n补一句：只在 Safari 复现",
      workType: "bug",
      poolId: null,
    });
  });

  it("types a note in a Space: created in the inbox, linked at once, starting in the Space's repository", async () => {
    const paseo = fakePaseo();
    paseo.workspaces.list = vi.fn(async () => ({
      requestId: "r", entries: [{ id: "wks_space", worktreeSlug: "", name: "上线检查", projectId: "prj_git", projectDisplayName: "repo-git", status: "running", internal: false }],
      pageInfo: { nextCursor: null, prevCursor: null, hasMore: false },
    }));
    const { call } = host(paseo);
    const record = await call(bindNewNoteRpc, { workspaceId: "wks_space", title: "Space 里新建的任务", body: "正文", workType: "chore" });
    expect(record).toMatchObject({ workspaceId: "wks_space", itemId: expect.any(String), error: null });
    expect(await call(workspaceNoteRpc, { workspaceId: "wks_space" })).toEqual({
      note: { projectId: "__inbox__", itemId: record.itemId, title: "Space 里新建的任务", status: "doing", workType: "chore" },
      notes: [{ projectId: "__inbox__", itemId: record.itemId, title: "Space 里新建的任务", status: "doing", workType: "chore" }],
    });
    const board = await call(readDashboardRpc, {});
    const inbox = board.unchanged ? [] : board.boards.find(entry => entry.projectId === "__inbox__")!.items;
    expect(inbox.find(item => item.id === record.itemId)).toMatchObject({ title: "Space 里新建的任务", kind: "task", repoId: "prj_git" });
  });

  it("waits for prepared validation to finish and writes rejected before plugin cleanup resolves", async () => {
    const paseo = fakePaseo();
    let release!: () => void;
    paseo.providers.snapshot.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(paseo.catalog); }));
    const { call, cleanup } = host(paseo), itemId = await seed(call), launchId = "launch-unload-prepared";
    await call(launchRpc, launchInput(itemId, { launchId }));
    await vi.waitFor(() => expect(paseo.providers.snapshot).toHaveBeenCalled());
    let stopped = false;
    const stopping = Promise.resolve(cleanup()).then(() => { stopped = true; });
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(stopped).toBe(false);
    release(); await stopping;
    expect(await call(launchStatusRpc, { launchId })).toMatchObject({ stage: "rejected", error: expect.stringContaining("尚未创建") });
    const stored = await readJournal(launchId);
    expect(stored?.stage).toBe("rejected");
    expect(paseo.workspaces.create).not.toHaveBeenCalled();
  });
});

describe("design library and report record RPCs", () => {
  it("lists design snapshots with their task state, cleans explicitly confirmed snapshots and stops exports", async () => {
    const paseo = fakePaseo();
    const { call, cleanup } = host(paseo);
    const created = await call(writeBoardRpc, { projectId: "prj_git", requestId: "rpc-design-list-1", operation: { type: "create", fields: { ...fields, status: "done" } } });
    const key = `note-${created.itemId}`;
    const designDir = join(home, "plugin-data", "paseo-project-notes", "designs", key, "login");
    await mkdir(designDir, { recursive: true });
    await writeFile(join(designDir, "design.json"), JSON.stringify({ version: 1, title: "登录改造", description: "登录页", artboards: [{ id: "a1", title: "首页", file: "a1.html" }] }), "utf8");
    await writeFile(join(designDir, "a1.html"), "<!doctype html><h1>首页</h1>", "utf8");

    const listed = await call(designLibraryListRpc, {});
    expect(listed.designs).toHaveLength(1);
    // AC-G1: Done linked tasks never implicitly archive standalone designs.
    expect(listed.designs[0]).toMatchObject({ key, slug: "login", title: "登录改造", description: "登录页", archived: false, noteTitle: "上线检查", taskStatus: "done", artboards: ["首页"] });

    const shareId = "0123456789abcdef0123456789abcdef";
    await upsertExportRecord({
      id: "exp-1", url: `http://192.168.1.2:18788/s/${shareId}/`, dir: join(home, "exports", "exp-1"), title: "看板导出", scope: "board",
      createdAt: "2026-01-01T00:00:00.000Z", snapshotAt: "2026-01-01T00:00:00.000Z", shareId, host: "192.168.1.2", port: 18788, status: "serving",
    });
    const listedReports = await call(reportListRpc, {});
    expect(listedReports.exports.map(record => [record.id, record.status])).toEqual([["exp-1", "serving"]]);
    expect(listedReports.shareConfig).toEqual({ mode: "lan" });
    expect(listedReports.hubBindHost).toBeNull();
    expect(listedReports.hostCandidates.at(-1)).toEqual({ address: "127.0.0.1", kind: "local", label: "本机" });
    await writeReportServerState(pluginRoot(), { pid: 4242, host: "192.168.1.2", bindHost: "192.168.1.2", port: 18788, startedAt: "2026-01-01T00:00:00.000Z" });
    expect((await call(reportListRpc, {})).hubBindHost).toBe("192.168.1.2");
    expect(await call(reportShareConfigRpc, { mode: "custom", customOrigin: "https://share.example.com" })).toEqual({ mode: "custom", customOrigin: "https://share.example.com" });
    expect((await call(reportListRpc, {})).shareConfig).toEqual({ mode: "custom", customOrigin: "https://share.example.com" });
    const stopped = await call(reportStopRpc, { id: "exp-1" });
    expect(stopped).toMatchObject({ id: "exp-1", status: "stopped" });
    expect((await call(reportListRpc, {})).exports[0]?.status).toBe("stopped");

    const cleaned = await call(designLibraryCleanRpc, { key, slug: "login", confirm: true });
    expect(cleaned.removed).toEqual([`${key}/login`]);
    expect((await call(designLibraryListRpc, {})).designs).toEqual([]);
  });

  it("returns card metadata, inherits the note pool, and lets update-meta rebind pool/task and rename", async () => {
    const paseo = fakePaseo();
    const { call, cleanup } = host(paseo);
    const base = await call(readTaxonomyRpc, {});
    const withPools = await call(writeTaxonomyRpc, { expectedRevision: base.revision, operation: { type: "pool.create", name: "增长池" } });
    const poolId = withPools.pools.find(pool => pool.name === "增长池")!.id;
    const withSecond = await call(writeTaxonomyRpc, { expectedRevision: withPools.revision, operation: { type: "pool.create", name: "效率池" } });
    const secondPoolId = withSecond.pools.find(pool => pool.name === "效率池")!.id;
    const created = await call(writeBoardRpc, { projectId: "prj_git", requestId: "rpc-design-meta-1", operation: { type: "create", fields: { ...fields, poolId } } });
    // Decoupled `dsn-*` key whose ownership lives solely in SQLite `entity_links` (`design_task` / `design_project`).
    const key = "dsn-rpcmeta1";
    const designDir = join(home, "plugin-data", "paseo-project-notes", "designs", key, "login");
    await mkdir(designDir, { recursive: true });
    await writeFile(join(designDir, "design.json"), JSON.stringify({
      version: 1, title: "登录改造", kind: "prototype",
      stages: [{ id: "concept", title: "01 概念", kind: "concept", order: 0 }, { id: "screens", title: "02 页面", kind: "screens", order: 1 }],
      artboards: [
        { id: "a1", title: "首页", file: "a1.html", width: 390, height: 844 },
        { id: "a2", title: "流程", file: "a2.html", width: 390 },
      ],
    }), "utf8");
    await writeFile(join(designDir, "a1.html"), "<!doctype html><h1>首页</h1>", "utf8");
    await writeFile(join(designDir, "a2.html"), "<!doctype html><h1>流程</h1>", "utf8");
    const links = new LinkStore();
    await links.setDesignTasks(`${key}/login`, [created.itemId], "primary");

    const listed = (await call(designLibraryListRpc, {})).designs[0]!;
    expect(listed).toMatchObject({
      key, slug: "login", title: "登录改造", noteId: created.itemId, poolId, poolName: "增长池",
      stageTitles: ["01 概念", "02 页面"],
      coverArtboard: { id: "a1", title: "首页", file: "a1.html", kind: "html", width: 390, height: 844 },
      artboardCount: 2,
    });

    const updated = await call(designLibraryUpdateMetaRpc, { key, slug: "login", poolId: secondPoolId, title: "登录改造 V2" });
    expect(updated).toMatchObject({ key, slug: "login", title: "登录改造 V2", poolId: secondPoolId });
    const rebound = (await call(designLibraryListRpc, {})).designs[0]!;
    expect(rebound).toMatchObject({ title: "登录改造 V2", poolId: secondPoolId, poolName: "效率池", noteId: created.itemId });

    await call(designLibraryUpdateMetaRpc, { key, slug: "login", poolId: null, noteId: null });
    const unbound = (await call(designLibraryListRpc, {})).designs[0]!;
    expect(unbound.poolId).toBeNull();
    expect(unbound.poolName).toBeUndefined();
    expect(unbound.noteId).toBeUndefined();
    const afterUnbind = await links.snapshotIndex();
    expect(afterUnbind.projectByDesign.get(`${key}/login`)).toBeUndefined();
    expect(afterUnbind.tasksByDesign.get(`${key}/login`)).toBeUndefined();
    await cleanup();
  });

  it("pages through active agents so a live agent on a later page is not treated as a zombie", async () => {
    const paseo = fakePaseo();
    const { call, cleanup } = host(paseo);
    const created = await call(writeBoardRpc, { projectId: "__inbox__", requestId: "rpc-design-page-1", operation: { type: "create", fields } });
    const itemId = created.itemId;
    const designDir = join(home, "plugin-data", "paseo-project-notes", "designs", `note-${itemId}`, "login");
    await mkdir(designDir, { recursive: true });
    await writeFile(join(designDir, "design.json"), JSON.stringify({ version: 1, title: "登录改造", artboards: [{ id: "a1", title: "首页", file: "a1.html", width: 390 }] }), "utf8");
    await writeFile(join(designDir, "a1.html"), "<!doctype html><h1>首页</h1>", "utf8");
    await saveJournal({
      launchId: "launch-design-page2", inputHash: "h", stage: "started", workspaceId: "wks_page2", agentId: "agent-page2",
      itemId, sourceProjectId: "__inbox__", createdAt: "2026-02-01T00:00:00.000Z", error: null,
    });
    paseo.agents.list.mockImplementation(async (options: { page?: { cursor?: string } } = {}) => options.page?.cursor === "cursor-2"
      ? { requestId: "r", entries: [{ agent: { id: "agent-page2", archivedAt: null } }], pageInfo: { nextCursor: null, prevCursor: null, hasMore: false } }
      : { requestId: "r", entries: [{ agent: { id: "agent-page1", archivedAt: null } }], pageInfo: { nextCursor: "cursor-2", prevCursor: null, hasMore: true } });
    const listed = (await call(designLibraryListRpc, {})).designs[0]!;
    expect(listed.agentId).toBe("agent-page2");
    expect(listed.workspaceId).toBe("wks_page2");
    expect((paseo.agents.list as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThanOrEqual(2);
    await cleanup();
  });

  it("skips a zombie agent in launch records when Paseo no longer knows it", async () => {
    const paseo = fakePaseo();
    const { call, cleanup } = host(paseo);
    const created = await call(writeBoardRpc, { projectId: "__inbox__", requestId: "rpc-design-zombie-1", operation: { type: "create", fields } });
    const itemId = created.itemId;
    const designDir = join(home, "plugin-data", "paseo-project-notes", "designs", `note-${itemId}`, "login");
    await mkdir(designDir, { recursive: true });
    await writeFile(join(designDir, "design.json"), JSON.stringify({ version: 1, title: "登录改造", artboards: [{ id: "a1", title: "首页", file: "a1.html" }] }), "utf8");
    await writeFile(join(designDir, "a1.html"), "<!doctype html><h1>首页</h1>", "utf8");
    await saveJournal({
      launchId: "launch-design-live01", inputHash: "h", stage: "started", workspaceId: "wks_live", agentId: "agent-live",
      itemId, sourceProjectId: "__inbox__", createdAt: "2026-01-01T00:00:00.000Z", error: null,
    });
    await saveJournal({
      launchId: "launch-design-zombie1", inputHash: "h", stage: "started", workspaceId: "wks_zombie", agentId: "agent-zombie",
      itemId, sourceProjectId: "__inbox__", createdAt: "2026-02-01T00:00:00.000Z", error: null,
    });
    paseo.agents.list.mockResolvedValue({
      requestId: "r", entries: [{ agent: { id: "agent-live", archivedAt: null } }],
      pageInfo: { nextCursor: null, prevCursor: null, hasMore: false },
    });
    const listed = (await call(designLibraryListRpc, {})).designs[0]!;
    expect(listed.agentId).toBe("agent-live");
    expect(listed.workspaceId).toBe("wks_zombie");
    await cleanup();
  });

  it("starts a note-owned design through the design-first workflow and returns the agent", async () => {
    const paseo = fakePaseo();
    const { call, cleanup } = host(paseo);
    const created = await call(writeBoardRpc, { projectId: "prj_git", requestId: "rpc-design-start-note", operation: { type: "create", fields } });
    const result = await call(designLibraryStartDesignRpc, { brief: "做一个登录页", noteId: created.itemId, profileId: "review" });
    expect(result.noteId).toBe(created.itemId);
    expect(result.agentId).toMatch(/^agent-/);
    expect(result.workspaceId).toBeTruthy();
    expect(paseo.log.agents[0]!.prompt).toContain("做一个登录页");
    expect(paseo.log.agents[0]!.labels).toMatchObject({
      "design-canvas/enabled": "true", "project-notes.item-id": created.itemId, "project-notes.launch-id": expect.any(String),
    });
    await cleanup();
  });

  it("starts an independent design in the pool's default repository with a design-canvas agent", async () => {
    const paseo = fakePaseo();
    const { call, cleanup } = host(paseo);
    const base = await call(readTaxonomyRpc, {});
    const withPool = await call(writeTaxonomyRpc, { expectedRevision: base.revision, operation: { type: "pool.create", name: "设计池" } });
    const poolId = withPool.pools.find(pool => pool.name === "设计池")!.id;
    await call(writeTaxonomyRpc, { expectedRevision: withPool.revision, operation: { type: "pool.update", id: poolId, repoIds: ["prj_git"] } });
    const result = await call(designLibraryStartDesignRpc, { brief: "做一个看板首页", poolId });
    expect(result.agentId).toMatch(/^agent-/);
    expect(result.workspaceId).toBeTruthy();
    expect(paseo.log.workspaces[0]!.source).toMatchObject({ kind: "worktree", projectId: "prj_git", cwd: "/repo/git" });
    expect(paseo.log.agents[0]!.labels).toEqual({ "design-canvas/enabled": "true" });
    expect(paseo.log.agents[0]!.prompt).toContain("做一个看板首页");
    expect(paseo.log.agents[0]!.prompt).toContain(`projectId: "${poolId}"`);
    const links = new LinkStore();
    expect((await links.snapshotIndex()).projectBySpace.get(result.workspaceId!)).toBe(poolId);
    const workspaceDirectory = `/repo/git/.worktrees/${result.workspaceId}`;
    const designKey = keyFromDirectory(workspaceDirectory);
    const createdDir = join(designLibraryRoot(), designKey, "fresh-design");
    await mkdir(createdDir, { recursive: true });
    await writeFile(join(createdDir, "design.json"), JSON.stringify({ version: 1, title: "看板首页", kind: "prototype", artboards: [{ id: "a1", title: "首页", file: "a1.html", width: 1440 }] }), "utf8");
    await writeFile(join(createdDir, "a1.html"), "<!doctype html><h1>首页</h1>", "utf8");
    // Linking the new design to its Space inherits the Space's `space_project` edge in `entity_links`.
    await links.bindDesignToSpace(`${designKey}/fresh-design`, result.workspaceId!);
    const fresh = (await call(designLibraryListRpc, {})).designs.find(item => item.key === designKey && item.slug === "fresh-design");
    expect(fresh).toMatchObject({ poolId, poolName: "设计池" });
    await expect(call(designLibraryStartDesignRpc, { brief: "换一个设计", poolId, profileId: "implementation" })).rejects.toThrow(/Agent 配置不可用或未就绪/);
    await cleanup();
  });
});
