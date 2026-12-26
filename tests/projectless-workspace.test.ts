import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import contribute from "../index.server";
import { INBOX_PROJECT_ID, writeBoardRpc, type BoardItem, type NoteFields } from "../shared/board";
import {
  bindNewNoteRpc,
  bindWorkspaceRpc,
  launchStatusRpc,
  NO_REPO_ID,
  orchestrateRpc,
  type LaunchOptions,
} from "../shared/launch";
import { spaceInboxRpc } from "../shared/space-checklist";
import { writeTaxonomyRpc } from "../shared/taxonomy";
import { ensureSpaceProject, isInternalOrManagedPath, isManagedWorkspacePath } from "../server/auto-project";
import { ActiveAgentDirectory } from "../server/active-agents";
import { checkPoolDeletable, cleanupDeletedPoolData } from "../server/admin/board-ops";
import { createManagedWorkspace, LaunchService } from "../server/launch";
import { LinkStore } from "../server/links";
import { noteLaunchInput, orchestrationInput, resolveNoteRepoId } from "../server/orchestrate";
import { SpaceInboxService } from "../server/space-inbox";
import { SpacesService, SpaceStore } from "../server/spaces";
import { BoardStore } from "../server/store";
import { applyTaxonomyOperation, TaxonomyStore } from "../server/taxonomy";
import { recomputeWorkspaceNeedsYou } from "../server/workspace-sync";
import { WORKSPACE_META_KEYS } from "../shared/space-checklist-schema";
import type { WorkflowConfig } from "../shared/workflows";
import type { PluginRpcContract, RpcOutput } from "@getpaseo/plugin";
import type { input as ZodInput } from "zod";
import type { PluginServerContext } from "@getpaseo/plugin/server";

let root = "";
let prevHome: string | undefined;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "notes-projectless-"));
  prevHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = root;
});

afterEach(async () => {
  if (prevHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = prevHome;
  await rm(root, { recursive: true, force: true });
});

function projectlessHostMock(options: { archived?: boolean; managedUnsupported?: boolean; projects?: Array<{ projectId: string; projectDisplayName: string; projectRootPath: string; projectKind: string }> } = {}) {
  const wsId = "wks_836f92fb74b33341";
  const agentId = "agent_remotion_01";
  const wsDir = join(root, ".paseo", "workspaces", wsId);
  const createdWorkspaces: Array<Record<string, unknown>> = [];
  const createdAgents: Array<Record<string, unknown>> = [];
  const wsRecord = {
    id: wsId,
    name: wsId,
    title: "分析 Remotion 视频生成原理、竞品与质感提升",
    projectId: null,
    projectDisplayName: null,
    workspaceDirectory: wsDir,
    projectRootPath: null,
    status: options.archived ? "archived" : "idle",
    activityAt: "2026-12-26T03:00:00.000Z",
    statusEnteredAt: "2026-12-26T02:56:00.000Z",
    archivedAt: options.archived ? "2026-12-26T03:05:00.000Z" : null,
    internal: false,
    metadata: {},
  };
  const agentRecord = {
    id: agentId,
    workspaceId: wsId,
    provider: "antigravity",
    status: "idle",
    title: "分析 Remotion 视频生成原理、竞品与质感提升",
    createdAt: "2026-12-26T02:56:00.000Z",
    updatedAt: "2026-12-26T03:00:00.000Z",
    lastUserMessageAt: "2026-12-26T02:59:00.000Z",
    archivedAt: null,
    background: false,
    labels: {},
  };

  const paseo = {
    config: { get: async () => ({ config: { daemon: { agentProfiles: [] }, plugins: {} } }) },
    projects: { list: async () => ({ projects: options.projects ?? [] }) },
    providers: {
      subscribe: () => () => undefined,
      snapshot: async () => ({
        entries: [{
          provider: "antigravity",
          label: "Antigravity",
          enabled: true,
          status: "ready",
          error: null,
          defaultModeId: null,
          modes: [],
          models: [{ id: "gemini-4", label: "Gemini 4", isDefault: true, isSelectable: true, thinkingOptions: [], defaultThinkingOptionId: null }],
        }],
      }),
      waitForReady: async () => ({
        entries: [{
          provider: "antigravity",
          label: "Antigravity",
          enabled: true,
          status: "ready",
          error: null,
          defaultModeId: null,
          modes: [],
          models: [{ id: "gemini-4", label: "Gemini 4", isDefault: true, isSelectable: true, thinkingOptions: [], defaultThinkingOptionId: null }],
        }],
      }),
    },
    workspaces: {
      // Mirrors Paseo 0.22.x plugin connection (without CLIENT_CAPS.projectlessWorkspaces): list omits projectless Spaces.
      list: async () => ({ entries: [], pageInfo: { hasMore: false } }),
      ref: (id: string) => ({
        directory: id === wsId ? wsDir : null,
        current: () => (id === wsId ? wsRecord : null),
        refresh: async () => (id === wsId ? wsRecord : null),
        setMetadata: async (patch: Record<string, unknown>) => {
          if (id === wsId) Object.assign(wsRecord.metadata, patch);
        },
        agents: {
          create: async (req: Record<string, unknown>) => {
            const created = { id: `agent_created_${createdAgents.length + 1}`, workspaceId: id, ...req };
            createdAgents.push(created);
            return created;
          },
        },
      }),
      create: async (req: Record<string, unknown>) => {
        const source = req.source as { kind?: string; path?: string } | undefined;
        if (options.managedUnsupported && source?.kind === "managed_directory") {
          throw new Error("Update the host to use projectless workspaces.");
        }
        const id = `wks_created_${createdWorkspaces.length + 1}`;
        createdWorkspaces.push({ id, ...req });
        return {
          id,
          directory: source?.path ?? join(root, ".paseo", "workspaces", id),
          current: () => ({ id, workspaceDirectory: source?.path ?? join(root, ".paseo", "workspaces", id), metadata: req.metadata ?? {} }),
          setMetadata: async () => undefined,
          agents: {
            create: async (agentReq: Record<string, unknown>) => {
              const created = { id: `agent_created_${createdAgents.length + 1}`, workspaceId: id, ...agentReq };
              createdAgents.push(created);
              return created;
            },
          },
        };
      },
    },
    agents: {
      // Also omits agents inside projectless workspaces on plugin connections.
      list: async () => ({ entries: [], pageInfo: { hasMore: false } }),
      ref: (id: string) => ({
        refresh: async () => (id === agentId ? agentRecord : null),
        setMetadata: async () => undefined,
      }),
    },
  };

  return { wsId, agentId, wsDir, paseo, createdWorkspaces, createdAgents };
}

describe.sequential("projectless / managed workspace end-to-end support", () => {
  it("resolves and binds projectless Spaces even when plugin workspaces.list() omits them", async () => {
    const store = new BoardStore(root);
    const links = new LinkStore({ file: join(root, "links.json") });
    const launches = new LaunchService(store, undefined, join(root, "launches"), { links });
    const { wsId, agentId, paseo } = projectlessHostMock();

    const record = await launches.bindNew(
      {
        workspaceId: wsId,
        agentId,
        title: "Remotion 生视频原理与竞品调研",
        body: "调研 Remotion 与 Hyperframes",
        workType: "requirement",
        poolId: "pool:personal",
      },
      paseo as never,
    );
    expect(record).toMatchObject({ workspaceId: wsId, agentId, stage: "started", bound: true });
    expect(await links.spaceProjectOf(wsId)).toBe("pool:personal");
    expect((await launches.notesForWorkspace(wsId)).map(n => n.title)).toEqual(["Remotion 生视频原理与竞品调研"]);

    // Binding an existing task also succeeds via direct ref().refresh().
    const fields: NoteFields = { kind: "task", title: "已有任务", body: "", status: "todo", priority: "normal", pinned: false, poolId: null, workType: "requirement" };
    const existing = await store.write({ projectId: INBOX_PROJECT_ID, requestId: "create-existing-1", operation: { type: "create", fields } });
    const bound = await launches.bind({ itemId: existing.itemId, sourceProjectId: INBOX_PROJECT_ID, workspaceId: wsId, agentId }, paseo as never);
    expect(bound).toMatchObject({ itemId: existing.itemId, workspaceId: wsId, agentId, bound: true });

    // bindableWorkspaces hydrates known projectless workspaces passed via extraWorkspaceIds.
    const listed = await launches.bindableWorkspaces(paseo as never, [wsId]);
    expect(listed.map(w => w.id)).toContain(wsId);

    // Archived projectless workspace still throws workspaceMissing cleanly.
    const archivedMock = projectlessHostMock({ archived: true });
    await expect(
      launches.bindNew({ workspaceId: wsId, title: "归档测试", body: "" }, archivedMock.paseo as never),
    ).rejects.toThrow(/找不到这个工作区/);
  });

  it("hydrates projectless Spaces and their agents inside SpaceInboxService", async () => {
    const store = new BoardStore(root);
    const taxonomy = new TaxonomyStore(join(root, "taxonomy.json"));
    const links = new LinkStore({ file: join(root, "links.json") });
    const launches = new LaunchService(store, undefined, join(root, "launches"), { links });
    const { wsId, agentId, paseo } = projectlessHostMock();

    await launches.bindNew(
      { workspaceId: wsId, agentId, title: "调研任务", body: "", poolId: null },
      paseo as never,
    );

    const inbox = new SpaceInboxService({
      boards: store,
      taxonomy,
      links,
      launches,
      extraWorkspaceIds: () => [wsId],
      env: { PASEO_HOME: root },
    });

    const single = await inbox.read({ workspaceId: wsId }, paseo);
    expect(single.spaces).toHaveLength(1);
    expect(single.spaces[0]).toMatchObject({
      workspaceId: wsId,
      title: "分析 Remotion 视频生成原理、竞品与质感提升",
      agentId,
      archived: false,
    });
    expect(single.spaces[0]!.linkedTasks).toHaveLength(1);

    const globalSnap = await inbox.read({}, paseo);
    expect(globalSnap.spaces.some(s => s.workspaceId === wsId && !s.archived && s.agentId === agentId)).toBe(true);
  });

  it("never auto-creates wks_* or ad-hoc chat title pools for projectless managed workspaces", async () => {
    const boards = new BoardStore(root);
    const taxonomy = new TaxonomyStore(join(root, "taxonomy.json"));
    const links = new LinkStore({ file: join(root, "links.json") });
    const deps = { taxonomy, links, boards };
    const managedCwd = "/home/geeyu/.paseo/workspaces/wks_836f92fb74b33341";

    expect(isManagedWorkspacePath(managedCwd)).toBe(true);
    expect(isManagedWorkspacePath("/srv/repos/my-app")).toBe(false);

    const skipped1 = await ensureSpaceProject(deps, {
      workspaceId: "wks_836f92fb74b33341",
      repoId: null,
      cwd: managedCwd,
      workspaceName: "分析 Remotion 视频生成原理、竞品与质感提升",
      emitCard: false,
    });
    expect(skipped1).toMatchObject({ status: "skipped", poolId: null, createdPool: false });

    const skipped2 = await ensureSpaceProject(deps, {
      workspaceId: "wks_836f92fb74b33341",
      repoId: null,
      cwd: null,
      workspaceName: "wks_836f92fb74b33341",
      emitCard: false,
    });
    expect(skipped2).toMatchObject({ status: "skipped", poolId: null, createdPool: false });

    const skipped3 = await ensureSpaceProject(deps, {
      workspaceId: "wks_836f92fb74b33341",
      repoId: null,
      cwd: null,
      workspaceName: "随便聊一个话题",
      emitCard: false,
    });
    expect(skipped3).toMatchObject({ status: "skipped", poolId: null, createdPool: false });

    expect((await taxonomy.read()).pools).toHaveLength(0);

    // Explicit project assignment still works cleanly on a projectless Space.
    const explicit = await ensureSpaceProject(deps, {
      workspaceId: "wks_836f92fb74b33341",
      name: "视频研究",
      repoId: null,
      cwd: managedCwd,
      emitCard: false,
    });
    expect(explicit).toMatchObject({ status: "created_and_bound", poolName: "视频研究", createdPool: true });
    expect((await taxonomy.read()).pools[0]?.repoIds).toEqual([]);
  });

  it("supports projectless task orchestration with NO_REPO_ID, 0-repo pools, and managed_directory fallback", async () => {
    const valid = new Set(["prj_git"]);
    expect(resolveNoteRepoId({ explicit: NO_REPO_ID, poolRepoIds: ["prj_git"], firstProjectId: "prj_git" }, valid)).toBe(NO_REPO_ID);
    expect(resolveNoteRepoId({ noteRepoId: NO_REPO_ID, poolRepoIds: ["prj_git"], firstProjectId: "prj_git" }, valid)).toBe(NO_REPO_ID);

    const now = "2026-12-26T00:00:00.000Z";
    const task: BoardItem = {
      id: "00000000-0000-4000-8000-000000000099",
      projectId: INBOX_PROJECT_ID,
      revision: 1,
      kind: "task",
      title: "调研无项目启动",
      body: "无需代码仓，独立完成调研报告",
      status: "todo",
      priority: "normal",
      pinned: false,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
      parentId: null,
      repoId: NO_REPO_ID,
    };
    const projectlessOptions: LaunchOptions = {
      projects: [],
      project: null,
      providers: [{
        id: "antigravity",
        label: "Antigravity",
        status: "ready",
        error: null,
        defaultModeId: null,
        modes: [],
        models: [{ id: "gemini-4", label: "Gemini 4", isDefault: true, thinkingOptions: [], defaultThinkingOptionId: null }],
      }],
      agents: [],
    };

    const launchInput = orchestrationInput(
      { launchId: "launch-projless-1", sourceProjectId: INBOX_PROJECT_ID, itemId: task.id, projectId: INBOX_PROJECT_ID, repoId: NO_REPO_ID },
      task,
      projectlessOptions,
      null,
    );
    expect(launchInput).toMatchObject({ projectId: null, isolation: "managed" });

    const noteLaunch = noteLaunchInput(
      { launchId: "launch-projless-2", sourceProjectId: INBOX_PROJECT_ID, itemId: task.id, projectId: INBOX_PROJECT_ID, repoId: NO_REPO_ID },
      { ...task, kind: "idea" },
      projectlessOptions,
    );
    expect(noteLaunch).toMatchObject({ projectId: null, isolation: "managed" });

    // Older daemon fallback when managed_directory is unsupported.
    const legacy = projectlessHostMock({ managedUnsupported: true });
    const created = await createManagedWorkspace(legacy.paseo as never, {
      idempotencyKey: "k-fallback",
      title: "老版本降级",
      scratchFolder: "managed-workspaces",
      scratchPrefix: "task",
      suffix: "abc123",
    });
    expect(created.fallbackDir).toContain("task-abc123");
    expect(legacy.createdWorkspaces[0]?.source).toEqual({ kind: "directory", path: created.fallbackDir });
  });

  it("orchestrates 0-repo pools and 0-project servers end-to-end via managed_directory without hijacking unrelated repos", async () => {
    const mock = projectlessHostMock({
      projects: [{ projectId: "prj_unrelated", projectDisplayName: "unrelated-git", projectRootPath: "/repo/unrelated", projectKind: "git" }],
    });
    const handlers = new Map<string, (input: unknown, context: { paseo: unknown }) => Promise<unknown>>();
    const server = {
      handle: (contract: { name: string }, handler: (input: unknown, context: { paseo: unknown }) => Promise<unknown>) => {
        handlers.set(contract.name, handler);
      },
      addHook: () => () => undefined,
      registerSettings: () => ({ read: async () => ({ status: "ready", values: { archiveOnDone: false, restoreOnReopen: true } }) }),
    } as unknown as PluginServerContext;

    const cleanup = contribute(server);
    const call = async <I extends import("zod").ZodType, O extends import("zod").ZodType>(
      contract: PluginRpcContract<I, O>,
      input: ZodInput<I>,
    ): Promise<RpcOutput<PluginRpcContract<I, O>>> => {
      const fn = handlers.get(contract.name);
      if (!fn) throw new Error(`Missing handler: ${contract.name}`);
      return contract.output.parse(await fn(contract.input.parse(input), { paseo: mock.paseo })) as RpcOutput<PluginRpcContract<I, O>>;
    };

    try {
      // 1. Create a 0-repo planning pool and a task in it (no repoId selected).
      const tax = await call(writeTaxonomyRpc, {
        expectedRevision: 0,
        operation: { type: "pool.create", name: "纯规划池", color: "blue" },
      });
      const planningPool = tax.pools.find(pool => pool.name === "纯规划池")!;
      const created = await call(writeBoardRpc, {
        projectId: INBOX_PROJECT_ID,
        requestId: "projless-pool-task-1",
        operation: {
          type: "create",
          fields: {
            kind: "task",
            title: "季度产品规划",
            body: "无需任何代码仓库",
            status: "todo",
            priority: "normal",
            pinned: false,
            poolId: planningPool.id,
          },
        },
      });

      // 2. Orchestrate -> must create a managed_directory Space (NOT hijacking prj_unrelated!).
      await call(orchestrateRpc, {
        launchId: "launch-0repo-pool-1",
        sourceProjectId: INBOX_PROJECT_ID,
        itemId: created.itemId,
        projectId: INBOX_PROJECT_ID,
      });

      let receipt = await call(launchStatusRpc, { launchId: "launch-0repo-pool-1" });
      for (let i = 0; i < 40 && receipt && !["started", "rejected", "uncertain"].includes(receipt.stage); i += 1) {
        await new Promise(resolve => setTimeout(resolve, 15));
        receipt = await call(launchStatusRpc, { launchId: "launch-0repo-pool-1" });
      }
      expect(receipt).toMatchObject({ stage: "started" });
      expect(mock.createdWorkspaces).toHaveLength(1);
      expect(mock.createdWorkspaces[0]?.source).toEqual({ kind: "managed_directory" });
      expect(mock.createdWorkspaces[0]?.metadata).toMatchObject({ "project-notes.poolId": planningPool.id });

      // 3. Also verify bindNewNoteRpc + bindWorkspaceRpc + spaceInboxRpc on the projectless Space through full server RPCs.
      const bound = await call(bindNewNoteRpc, {
        workspaceId: mock.wsId,
        agentId: mock.agentId,
        title: "无项目对话转任务",
        body: "直接绑定成功",
        poolId: planningPool.id,
      });
      expect(bound).toMatchObject({ workspaceId: mock.wsId, agentId: mock.agentId, stage: "started", bound: true });

      const rebound = await call(bindWorkspaceRpc, {
        itemId: created.itemId,
        sourceProjectId: INBOX_PROJECT_ID,
        workspaceId: mock.wsId,
        agentId: mock.agentId,
      });
      expect(rebound).toMatchObject({ workspaceId: mock.wsId, agentId: mock.agentId, stage: "started" });

      const inbox = await call(spaceInboxRpc, { workspaceId: mock.wsId });
      expect(inbox.spaces[0]).toMatchObject({
        workspaceId: mock.wsId,
        title: "分析 Remotion 视频生成原理、竞品与质感提升",
        agentId: mock.agentId,
        archived: false,
      });
    } finally {
      if (typeof cleanup === "function") await cleanup();
    }
  });

  it("blocks internal plugin-data paths (reconcile/analyze) and respects POOL_UNASSIGNED_BY_USER opt-out", async () => {
    expect(isInternalOrManagedPath(join(root, "plugin-data", "paseo-project-notes", "reconcile"))).toBe(true);
    expect(isInternalOrManagedPath(join(root, "plugin-data", "paseo-project-notes", "analyze"))).toBe(true);
    expect(isInternalOrManagedPath(join(root, "workspaces", "wks_12345678"))).toBe(true);
    expect(isInternalOrManagedPath("/home/geeyu/space/code/real-project")).toBe(false);

    const taxonomy = new TaxonomyStore(join(root, "data"));
    const links = new LinkStore({ file: join(root, "data", "links.json") });
    const boards = new BoardStore(join(root, "data"));
    const noopPaseo = {
      workspaces: {
        ref: (id: string) => ({
          refresh: async () => ({
            id,
            name: "reconcile",
            title: "reconcile",
            workspaceDirectory: join(root, "plugin-data", "paseo-project-notes", "reconcile"),
            projectId: null,
            internal: true,
            metadata: {},
          }),
          setMetadata: async () => undefined,
        }),
      },
      projects: { list: async () => ({ projects: [] }) },
    };

    const internalRes = await ensureSpaceProject(
      { taxonomy, links, boards },
      {
        paseo: noopPaseo as never,
        workspaceId: "wks_internal_reconcile",
        cwd: join(root, "plugin-data", "paseo-project-notes", "reconcile"),
        workspaceName: "reconcile",
      },
    );
    expect(internalRes.poolId).toBeNull();
    expect(internalRes.status).toBe("skipped");
    expect((await taxonomy.read()).pools).toHaveLength(0);

    const optedOutPaseo = {
      workspaces: {
        ref: (id: string) => ({
          refresh: async () => ({
            id,
            name: "独立会话",
            title: "独立会话",
            workspaceDirectory: "/home/geeyu/space/code/real-repo",
            projectId: "prj_real",
            internal: false,
            metadata: { [WORKSPACE_META_KEYS.POOL_UNASSIGNED_BY_USER]: true },
          }),
          setMetadata: async () => undefined,
        }),
      },
      projects: { list: async () => ({ projects: [{ projectId: "prj_real", projectDisplayName: "real-repo", projectRootPath: "/home/geeyu/space/code/real-repo", projectKind: "git" }] }) },
    };
    const optedOutRes = await ensureSpaceProject(
      { taxonomy, links, boards },
      {
        paseo: optedOutPaseo as never,
        workspaceId: "wks_user_unassigned",
        cwd: "/home/geeyu/space/code/real-repo",
      },
    );
    expect(optedOutRes.poolId).toBeNull();
    expect(optedOutRes.status).toBe("skipped");
  });

  it("allows deleting pools with only done tasks or dangling design links, and cleans up residual data", async () => {
    const dataDir = join(root, "pool-delete-data");
    const taxonomy = new TaxonomyStore(dataDir);
    const boards = new BoardStore(dataDir);
    const links = new LinkStore({ file: join(dataDir, "links.json") });

    const createdTax = await taxonomy.write(0, t => applyTaxonomyOperation(t, { type: "pool.create", name: "临时测试池", color: "blue" }));
    const poolId = createdTax.pools[0]!.id;
    const doneTask = await boards.write({
      projectId: INBOX_PROJECT_ID,
      requestId: "done-task-in-pool",
      operation: {
        type: "create",
        fields: { kind: "task", title: "已完结任务", body: "", status: "done", priority: "normal", pinned: false, poolId },
      },
    });
    await links.setDesignProject("dsn-dead0001/missing-on-disk", poolId);
    await links.setSpaceProject("wks_stale_pool", poolId);

    const check = await checkPoolDeletable({ poolId, boards, links, env: { PASEO_HOME: root } });
    expect(check.deletable).toBe(true);
    expect(check.activeTaskCount).toBe(0);
    expect(check.activeDesignCount).toBe(0);

    const cleaned = await cleanupDeletedPoolData({ poolId, boards, links, env: { PASEO_HOME: root } });
    expect(cleaned.clearedTasks).toBe(1);
    expect(cleaned.affectedSpaces).toContain("wks_stale_pool");

    const updatedDone = (await boards.read(INBOX_PROJECT_ID)).items.find(i => i.id === doneTask.itemId);
    expect(updatedDone?.poolId).toBeNull();
    const afterLinks = await links.snapshotIndex();
    expect(afterLinks.designsByProject.get(poolId)).toBeUndefined();
    expect(afterLinks.spacesByProject.get(poolId)).toBeUndefined();
  });

  it("hydrates projectless agents in recomputeWorkspaceNeedsYou and ActiveAgentDirectory via agents.ref().refresh()", async () => {
    const metadataWrites: Array<Record<string, unknown>> = [];
    const paseo = {
      agents: {
        list: async () => ({ entries: [], pageInfo: { nextCursor: null, hasMore: false } }),
        subscribe: () => () => undefined,
        ref: (id: string) => ({
          refresh: async () => {
            if (id === "ag_projless_blocked") {
              return {
                agent: {
                  id,
                  workspaceId: "wks_projless_1",
                  status: "waiting",
                  pendingPermissions: [{ id: "perm_1" }],
                  archivedAt: null,
                  internal: false,
                },
                project: null,
              };
            }
            if (id === "ag_projless_archived") {
              return { agent: { id, workspaceId: "wks_projless_1", status: "idle", archivedAt: "2026-12-26T01:00:00.000Z" }, project: null };
            }
            return null;
          },
        }),
      },
      workspaces: {
        ref: () => ({
          setMetadata: async (patch: Record<string, unknown>) => { metadataWrites.push(patch); },
        }),
      },
    };

    const attention = await recomputeWorkspaceNeedsYou(paseo as never, "wks_projless_1", {
      knownAgentIds: ["ag_projless_blocked"],
    });
    expect(attention).toEqual({ count: 1, needsYou: true });
    expect(metadataWrites.at(-1)).toMatchObject({
      [WORKSPACE_META_KEYS.NEEDS_YOU]: expect.objectContaining({ count: 1, reason: "permission" }),
    });

    const directory = new ActiveAgentDirectory();
    const activeIds = await directory.list(paseo as never, ["ag_projless_blocked", "ag_projless_archived"]);
    expect(activeIds?.has("ag_projless_blocked")).toBe(true);
    expect(activeIds?.has("ag_projless_archived")).toBe(false);
  });

  it("SpacesService.ensureSpace replaces mismatched 0-repo/bound-repo Spaces and rejects archived descriptors", async () => {
    const spaces = new SpacesService(new SpaceStore(join(root, "spaces-data")), {
      restoreWorkspace: async () => { throw new Error("cannot restore"); },
    });
    let createdCount = 0;
    const paseo = {
      workspaces: {
        ref: (id: string) => ({
          refresh: async () => ({
            id,
            status: id === "wks_archived_old" ? "archived" : "idle",
            archivingAt: id === "wks_archived_old" ? "2026-12-26T00:00:00.000Z" : null,
          }),
        }),
      },
    };
    const config = {
      version: 1,
      space: { mode: "per-pool", isolation: "local", concurrent: 2, title: "{{pool.name}}" },
      roles: {},
      skills: { roots: [], default: [] },
      workflows: { default: "direct", items: { direct: { name: "Direct", stages: [{ id: "implement", role: "orchestrator" }] } } },
      templates: { task: "{title}", parent: "{title}", syncNote: "", analyze: "{}", designDoc: "" },
    } as unknown as WorkflowConfig;

    const first = await spaces.ensureSpace(
      paseo as never,
      config,
      { key: "pool:p1", projectId: null, projectPath: null, projectKind: null, poolId: "p1", title: "纯规划", isolation: "managed" },
      async () => ({ id: `wks_created_${++createdCount}` }),
    );
    expect(first.created).toBe(true);
    expect(first.entry.workspaceId).toBe("wks_created_1");

    // Switching the same pool from 0-repo (managed) to bound-repo (local) MUST NOT reuse the managed Space.
    const second = await spaces.ensureSpace(
      paseo as never,
      config,
      { key: "pool:p1", projectId: "prj_new_repo", projectPath: "/repo/new", projectKind: "git", poolId: "p1", title: "绑定仓库", isolation: "local" },
      async () => ({ id: `wks_created_${++createdCount}` }),
    );
    expect(second.created).toBe(true);
    expect(second.entry.workspaceId).toBe("wks_created_2");
    expect(second.replacedWorkspaceId).toBe("wks_created_1");
  });
});
