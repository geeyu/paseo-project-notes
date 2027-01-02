import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { QueryClient } from "@tanstack/react-query";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import {
  invalidateProjectNotesQueries,
  invalidationOptionsForReasons,
  queryKeys,
} from "../client/queries/keys";
import { INBOX_PROJECT_ID, type BoardItem, type BoardSnapshot } from "../shared/schema";
import { buildAdminSchemaPayload, pmTaskInputSchema } from "../shared/admin-contract";
import { WORKSPACE_META_KEYS } from "../shared/space-checklist-schema";
import { workspaceStateEventSchema } from "../shared/workspace-state-sub";
import { createPluginContainer } from "../server/adapters/container";
import { SpaceInboxService } from "../server/space-inbox";
import { AdminService } from "../server/admin-service";
import { mutateIdeaPrompt } from "../server/admin/board-ops/idea-prompt";
import { triggerTaskStatsSync, type AdminRuntime } from "../server/admin/read-queries/helpers";
import * as canvasStore from "../server/canvas/store";
import { createDesignTools } from "../server/canvas/tools";
import { readDesignMeta, updateDesignMeta } from "../server/design-library";
import { buildDesignLibraryView } from "../server/design-library-view";
import { LaunchService, LaunchStore } from "../server/launch";
import { TaskLifecycle, countActiveTasksForSpace } from "../server/lifecycle";
import { LinkStore } from "../server/links";
import { TransactionalOutbox } from "../server/outbox";
import { SpaceContextProjection } from "../server/projections/space-context-projection";
import { PromptStore } from "../server/prompt-store";
import { DesignWorkflowService } from "../server/services/design-workflow-service";
import { PoolService } from "../server/services/pool-service";
import { SpaceBindingService } from "../server/services/space-binding-service";
import { TaskService } from "../server/services/task-service";
import { SpaceStore } from "../server/space-store";
import { spaceKeyFor, spaceKeyForNote } from "../server/spaces";
import { createSqliteWalWatcher, WorkspaceStateBus } from "../server/state-bus";
import { BoardStore } from "../server/store";
import { TaxonomyStore } from "../server/taxonomy";
import { openUnifiedDb, unifiedDbPath } from "../server/unified-db";
import { DEFAULT_WORKFLOW_CONFIG } from "../server/workflows";
import { WorkspaceTitleCache } from "../server/workspace-titles";
import {
  OUTBOX_KIND_PROJECT_ACTION_CARD,
  OUTBOX_KIND_WORKSPACE_SYNC_METADATA,
  OUTBOX_KIND_WORKSPACE_SYNC_STATS,
  flushPendingProjectAction,
  hasPendingProjectAction,
  writePendingProjectAction,
  type PaseoWorkspaceSyncHost,
} from "../server/workspace-sync";

type Paseo = PluginHandlerContext["paseo"];

const cleanupDirs: string[] = [];
const cleanupCallbacks: Array<() => Promise<void> | void> = [];

async function makeTempEnv() {
  const dir = await mkdtemp(path.join(tmpdir(), "pn-wave2-b2a-"));
  cleanupDirs.push(dir);
  const env: Record<string, string | undefined> = { ...process.env, PASEO_HOME: dir };
  const dataRoot = path.join(dir, "plugin-data", "paseo-project-notes");
  await mkdir(dataRoot, { recursive: true });
  const boards = new BoardStore(path.join(dataRoot, "boards"));
  cleanupCallbacks.push(() => boards.close());
  const taxonomy = new TaxonomyStore(dataRoot);
  const links = new LinkStore({ env });
  const stateBus = new WorkspaceStateBus();
  const outbox = new TransactionalOutbox({ rootDir: dataRoot, env });
  cleanupCallbacks.push(() => outbox.stop());
  return { dir, dataRoot, env, boards, taxonomy, links, stateBus, outbox };
}

afterEach(async () => {
  for (const fn of cleanupCallbacks.splice(0).reverse()) {
    await Promise.resolve(fn()).catch(() => undefined);
  }
  await Promise.all(cleanupDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

describe("Wave 2 B2a domain invariants, CQRS projections, services, and Transactional Outbox", () => {
  it("respects explicit poolId: null via effectiveItemPoolId() across spaces.ts and lifecycle.ts", () => {
    const now = "2026-12-29T00:00:00.000Z";
    const unfiledTask: BoardItem = {
      id: "00000000-0000-4000-8000-0000000000a1",
      projectId: "prj_git",
      poolId: null,
      revision: 1,
      kind: "task",
      title: "Explicitly unfiled task",
      body: "",
      status: "todo",
      priority: "normal",
      pinned: false,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
      parentId: null,
    };

    // Must NOT fall back to projectId ("prj_git") when poolId is explicitly null!
    expect(spaceKeyForNote("per-pool", unfiledTask)).toBeNull();
    expect(spaceKeyFor("per-pool", { projectId: "prj_git", poolId: null })).toBeNull();

    // When poolId is undefined (legacy item), falls back to projectId when non-inbox.
    expect(spaceKeyFor("per-pool", { projectId: "prj_git", poolId: undefined })).toBe("pool:prj_git");

    // `countActiveTasksForSpace` in lifecycle.ts must NOT count an explicitly unfiled task in pool:prj_git.
    const entry = {
      key: "pool:prj_git",
      workspaceId: "ws-pool-git",
      title: "Git Pool",
      projectId: "prj_git",
      poolId: "prj_git",
      isolation: "local" as const,
      state: "active" as const,
      createdAt: now,
      updatedAt: now,
    };
    const snapshots: BoardSnapshot[] = [{ projectId: "prj_git", revision: 1, items: [unfiledTask] }];
    expect(countActiveTasksForSpace(entry, snapshots, "per-pool", new Set())).toBe(0);
  });

  it("derives identical effective archived state across UI (DesignLibraryView) and Agent (AdminService) via DesignCatalogProjection", async () => {
    const prevHome = process.env.PASEO_HOME;
    const { dir, dataRoot, env, boards, taxonomy, links, stateBus } = await makeTempEnv();
    process.env.PASEO_HOME = dir;
    try {
      const admin = new AdminService({ env, boards, taxonomy, links, stateBus });

      const doneDefault = await boards.write({
        projectId: INBOX_PROJECT_ID,
        requestId: "arch-task-1",
        operation: {
          type: "create",
          fields: { kind: "task", title: "Done Task Default", body: "", status: "done", priority: "normal", pinned: false },
        },
      });
      const doneUnarchived = await boards.write({
        projectId: INBOX_PROJECT_ID,
        requestId: "arch-task-2",
        operation: {
          type: "create",
          fields: { kind: "task", title: "Done Task Override", body: "", status: "done", priority: "normal", pinned: false },
        },
      });
      const deletedTask = await boards.write({
        projectId: INBOX_PROJECT_ID,
        requestId: "arch-task-3",
        operation: {
          type: "create",
          fields: { kind: "task", title: "Deleted Task", body: "", status: "todo", priority: "normal", pinned: false },
        },
      });

      await admin.createDesign({
        slug: "d-done-default",
        title: "Done Default Design",
        artboards: [{ id: "a1", title: "A1" }],
        taskIds: [doneDefault.itemId],
      });
      const d2 = await admin.createDesign({
        slug: "d-done-override",
        title: "Done Unarchived Override Design",
        artboards: [{ id: "a1", title: "A1" }],
        taskIds: [doneUnarchived.itemId],
      });
      await admin.createDesign({
        slug: "d-deleted-task",
        title: "Deleted Task Design",
        artboards: [{ id: "a1", title: "A1" }],
        taskIds: [deletedTask.itemId],
      });

      // Soft-delete `deletedTask` AFTER linking d3 to it.
      await boards.write({
        projectId: INBOX_PROJECT_ID,
        requestId: "arch-task-3-del",
        operation: { type: "delete", id: deletedTask.itemId, expectedRevision: 1 },
      });

      // AC-G1: Only explicit human archive (`archived: true`) archives a design; done/deleted tasks never implicitly archive it.
      await updateDesignMeta(d2.key, d2.slug, { archived: true }, env);

      const launches = new LaunchService(boards, undefined, path.join(dataRoot, "launches"), { links });
      cleanupCallbacks.push(() => launches.stop());

      const uiView = await buildDesignLibraryView({
        readBoards: () => boards.readAll(),
        readLaunchRecords: () => launches.records(),
        readPools: async () => (await taxonomy.read()).pools,
        links,
      });
      const agentQuery = await admin.query({ entity: "designs", includeArchived: true, limit: 50 });

      const uiBySlug = new Map(uiView.designs.map(d => [d.slug, d.archived]));
      const agentBySlug = new Map(
        (agentQuery.items as Array<{ slug: string; archived?: boolean }>).map(d => [d.slug, Boolean(d.archived)]),
      );

      expect(uiBySlug.get("d-done-default")).toBe(false);
      expect(agentBySlug.get("d-done-default")).toBe(false);

      // Crucial parity invariant: explicit `archived: true` applies identically in BOTH UI and Agent!
      expect(uiBySlug.get("d-done-override")).toBe(true);
      expect(agentBySlug.get("d-done-override")).toBe(true);

      expect(uiBySlug.get("d-deleted-task")).toBe(false);
      expect(agentBySlug.get("d-deleted-task")).toBe(false);

      const uiActiveSlugs = uiView.designs.filter(d => !d.archived).map(d => d.slug).sort();
      const agentActive = await admin.query({ entity: "designs", includeArchived: false, limit: 50 });
      expect(uiActiveSlugs).toEqual(["d-deleted-task", "d-done-default"]);
      expect((agentActive.items as Array<{ slug: string }>).map(d => d.slug).sort()).toEqual(["d-deleted-task", "d-done-default"]);
    } finally {
      if (prevHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevHome;
    }
  });

  it("runs host-independent Design `delivered` convergence in container.onTaskTransition even when paseo is absent", async () => {
    const prevHome = process.env.PASEO_HOME;
    const { dir, env } = await makeTempEnv();
    process.env.PASEO_HOME = dir;
    try {
      const fakeServer = {
        handle() {},
        on() {},
        before() {},
        registerSettings() {
          return {
            read: async () => ({ status: "ready", values: { archiveOnDone: true, restoreOnReopen: true } }),
            subscribe: () => () => {},
          };
        },
        registerProvider() {},
      } as unknown as PluginServerContext;

      const container = createPluginContainer(fakeServer);
      cleanupCallbacks.push(() => container.dispose());

      const admin = new AdminService({
        env,
        boards: container.store,
        taxonomy: container.taxonomy,
        links: container.links,
        stateBus: container.stateBus,
        outbox: container.outbox,
        onTaskTransition: container.onTaskTransition,
      });

      const createdTask = await admin.mutateTask({
        action: "create",
        title: "Implement checkout screen",
        status: "doing",
      });
      const taskId = (createdTask as { task: { id: string } }).task.id;

      const createdDesign = await admin.createDesign({
        slug: "checkout-flow",
        title: "Checkout Flow",
        artboards: [{ id: "screen1", title: "Checkout" }],
        taskIds: [taskId],
      });
      await admin.transitionDesign({ designId: createdDesign.designId, action: "submit_review" });
      await canvasStore.approveDesign(
        createdDesign.directory,
        createdDesign.slug,
        { requestId: "approve-checkout-01", note: "LGTM" },
        "2026-12-29T10:00:00.000Z",
        async () => ({ commit: "deadbeef" }),
        createdDesign.key,
        env,
      );

      // Transition task to `done` with NO `paseo` context (CLI / MCP standalone mode).
      // Per AC-G1 / AC-G4, completing a task never silently rewrites an approved design to `delivered`.
      await admin.mutateTask({ action: "transition", id: taskId, status: "done" }, {});

      const wf = await canvasStore.readWorkflow(createdDesign.directory, createdDesign.slug, createdDesign.key, env);
      expect(wf.state).toBe("approved");
      expect(wf.activeBaseline).toBe("v1.0");
    } finally {
      if (prevHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevHome;
    }
  });

  it("persists host sync mutations in TransactionalOutbox inside withUnifiedTx and NEVER persists state_bus events in outbox_events", async () => {
    const { dataRoot, env, boards, taxonomy, links, stateBus, outbox } = await makeTempEnv();
    const launchesRoot = path.join(dataRoot, "launches");
    const launches = new LaunchService(boards, undefined, launchesRoot, { links });
    cleanupCallbacks.push(() => launches.stop());

    const observedStateBusEvents: Array<{ ws: string; reason: string }> = [];
    const unsubscribe = stateBus.subscribe("ws-outbox-1", event => {
      observedStateBusEvents.push({ ws: event.workspaceId, reason: event.reason });
    });
    cleanupCallbacks.push(unsubscribe);

    const mockPaseo = {
      workspaces: {
        ref: vi.fn((id: string) => ({
          id,
          refresh: vi.fn(async () => ({ id, metadata: {} })),
          archive: vi.fn(async () => ({ requestId: "r", workspaceId: id, archivedAt: "2026-12-29T00:00:00.000Z", error: null })),
          setMetadata: vi.fn(async () => undefined),
        })),
        list: vi.fn(async () => ({ entries: [], pageInfo: { hasMore: false } })),
      },
      agents: {
        list: vi.fn(async () => ({ entries: [], pageInfo: { hasMore: false } })),
        ref: vi.fn((id: string) => ({ id, archive: vi.fn(async () => undefined) })),
      },
    } as unknown as Paseo;

    // Seed a task + launch so TaskLifecycle settles a done transition and invokes notifyWorkspaceMutation via TransactionalOutbox.
    const created = await boards.write({
      projectId: INBOX_PROJECT_ID,
      requestId: "outbox-task-1",
      operation: {
        type: "create",
        fields: { kind: "task", title: "Outbox Task", body: "", status: "done", priority: "normal", pinned: false },
      },
    });
    await new LaunchStore(launchesRoot).save({
      launchId: "launch-outbox-0001",
      inputHash: "h",
      stage: "started",
      workspaceId: "ws-outbox-1",
      agentId: "agent-outbox-1",
      error: null,
      itemId: created.itemId,
      sourceProjectId: INBOX_PROJECT_ID,
      createdAt: "2026-12-29T00:00:00.000Z",
    });

    const lifecycle = new TaskLifecycle(launches, async () => ({ archiveOnDone: true, restoreOnReopen: true }), {
      boards,
      links,
      outbox,
      stateBus,
      rootDir: dataRoot,
      workflows: async () => DEFAULT_WORKFLOW_CONFIG,
    });
    cleanupCallbacks.push(() => lifecycle.stop());

    lifecycle.schedule(created.itemId, "done", mockPaseo);
    await lifecycle.stop();

    // 2. SpaceBindingService.setSpaceProject enqueues `workspace.sync_metadata` + `workspace.sync_stats` in SQLite outbox
    const poolService = new PoolService({ boards, taxonomy, links, stateBus, outbox, rootDir: dataRoot, env });
    const { project } = await poolService.createPool({ name: "Outbox Pool" });

    const spaceService = new SpaceBindingService({
      boards,
      taxonomy,
      links,
      launches,
      stateBus,
      outbox,
      rootDir: dataRoot,
      env,
    });
    await spaceService.setSpaceProject({ workspaceId: "ws-outbox-1", poolId: project.id, paseo: mockPaseo });

    const db = openUnifiedDb(dataRoot, env);
    const rows = db
      .prepare("SELECT kind, payload_json FROM outbox_events ORDER BY id ASC")
      .all() as Array<{ kind: string; payload_json: string }>;

    const kinds = rows.map(r => r.kind);
    expect(kinds).toContain(OUTBOX_KIND_WORKSPACE_SYNC_STATS);
    expect(kinds).toContain(OUTBOX_KIND_WORKSPACE_SYNC_METADATA);
    // ZERO in-memory state_bus events persisted into SQLite `outbox_events`!
    expect(kinds.some(k => k.includes("state_bus"))).toBe(false);

    // In-memory stateBus subscribers still fired via registerAfterCommit!
    expect(observedStateBusEvents.some(e => e.reason === "launch")).toBe(true);
    expect(observedStateBusEvents.some(e => e.reason === "link")).toBe(true);
  });

  it("stores and flushes pending project action cards via SQLite outbox_events without writing PENDING_PROJECT_ACTION to workspace.metadata", async () => {
    const { dataRoot, env, links, taxonomy } = await makeTempEnv();
    const setMetadata = vi.fn(async () => undefined);
    const appendTimeline = vi.fn(async () => undefined);
    const paseo: PaseoWorkspaceSyncHost = {
      workspaces: {
        ref: vi.fn((id: string) => ({ id, setMetadata })),
      },
      agents: {
        ref: vi.fn((id: string) => ({
          id,
          timeline: { append: appendTimeline },
        })),
      },
    };

    const card = {
      actionId: "pa-sqlite-01",
      kind: "confirm_switch_pool" as const,
      targetPoolId: "pool:abc",
      targetPoolName: "Alpha",
      previousPoolId: "pool:old",
      previousPoolName: "Old",
      repoId: "prj_alpha",
      reason: "Moved to alpha repo",
      createdAt: "2026-12-29T12:00:00.000Z",
    };

    await writePendingProjectAction(paseo, "ws-card-1", card, { rootDir: dataRoot, env });
    // ZERO metadata writes for pending project actions!
    expect(setMetadata).not.toHaveBeenCalled();
    expect(hasPendingProjectAction("ws-card-1", { rootDir: dataRoot, env })).toBe(true);

    const db = openUnifiedDb(dataRoot, env);
    const pendingRows = db
      .prepare("SELECT kind, status FROM outbox_events WHERE kind = ?")
      .all(OUTBOX_KIND_PROJECT_ACTION_CARD) as Array<{ kind: string; status: string }>;
    expect(pendingRows).toEqual([{ kind: OUTBOX_KIND_PROJECT_ACTION_CARD, status: "pending" }]);

    // Flushing posts the timeline card and marks the outbox event completed (still zero workspace.metadata writes).
    const flushed = await flushPendingProjectAction({
      paseo,
      workspaceId: "ws-card-1",
      agentId: "agent-card-1",
      links,
      taxonomy,
      rootDir: dataRoot,
      env,
      now: () => Date.parse("2026-12-29T12:05:00.000Z"),
    });
    expect(flushed).toBe(true);
    expect(appendTimeline).toHaveBeenCalledTimes(1);
    expect(setMetadata).not.toHaveBeenCalled();
    expect(hasPendingProjectAction("ws-card-1", { rootDir: dataRoot, env })).toBe(false);
  });

  it("enforces agent force=true lock override, PoolService repo validation, idea_to_task design pool sync, and cleanDesign SQLite + bus cleanup", async () => {
    const { env, boards, taxonomy, links, stateBus, outbox } = await makeTempEnv();
    const loadRepos = async () => [{ id: "prj_valid", name: "Valid Repo", path: "/repo/valid" }];
    const admin = new AdminService({ env, boards, taxonomy, links, stateBus, outbox, loadRepos });

    // 1. PoolService repo validation rejects nonexistent repoIds identically to rpc-board.ts
    await expect(
      admin.mutateProject({ action: "create", name: "Bad Pool", repoIds: ["prj_missing"] }),
    ).rejects.toThrow();

    const createdPool = await admin.mutateProject({ action: "create", name: "Good Pool", repoIds: ["prj_valid"] });
    const poolId = createdPool.project!.id;
    await expect(
      admin.mutateProject({ action: "update", id: poolId, repoIds: ["prj_missing"] }),
    ).rejects.toThrow();

    // 2. Agent `force=true` overrides user-locked fields on `pm_task(action="update")`
    const userCreated = await boards.write(
      {
        projectId: INBOX_PROJECT_ID,
        requestId: "lock-seed-1",
        operation: {
          type: "create",
          fields: {
            kind: "task",
            title: "Human Locked Title",
            body: "",
            status: "todo",
            priority: "high",
            pinned: false,
            lockedFields: ["title"],
            lastActor: "user",
          },
        },
      },
      { deriveUserLocks: true },
    );
    // Without force=true, agent cannot overwrite locked title
    await expect(
      admin.mutateTask({
        action: "update",
        id: userCreated.itemId,
        title: "Agent Blocked Title",
        force: false,
      }),
    ).rejects.toThrow(/locked/);
    expect((await boards.getItem(userCreated.itemId))?.item.title).toBe("Human Locked Title");
    // With force=true, agent overrides locked title
    await admin.mutateTask({
      action: "update",
      id: userCreated.itemId,
      title: "Agent Forced Title",
      force: true,
    });
    expect((await boards.getItem(userCreated.itemId))?.item.title).toBe("Agent Forced Title");

    // 3. `idea_to_task` syncs linked task designs to the target pool via `syncSingleTaskDesignsToPool`
    const idea = await boards.write({
      projectId: INBOX_PROJECT_ID,
      requestId: "idea-seed-1",
      operation: {
        type: "create",
        fields: { kind: "task", title: "Idea With Design", body: "", status: "inbox", priority: "normal", pinned: false },
      },
    });
    const ideaDesign = await admin.createDesign({
      slug: "idea-design",
      title: "Idea Design",
      artboards: [{ id: "a1", title: "A1" }],
      taskIds: [idea.itemId],
    });
    await admin.mutateIdeaPrompt({ action: "idea_to_task", id: idea.itemId, projectId: poolId });
    const linkIndexAfterConvert = await links.snapshotIndex();
    expect(linkIndexAfterConvert.projectByDesign.get(ideaDesign.designId)).toBe(poolId);
    const metaAfterConvert = await readDesignMeta(env);
    expect(metaAfterConvert[`${ideaDesign.key}/${ideaDesign.slug}`]?.poolId).toBeUndefined();

    // 4. `DesignWorkflowService.cleanDesign` deletes SQLite `design_records`, emits `stateBus` "design", and refreshes TASK_STATS
    const designEvents: string[] = [];
    const unsub = stateBus.subscribe("*", e => designEvents.push(e.reason));
    cleanupCallbacks.push(unsub);
    const refreshedWorkspaces: string[] = [];
    const designWorkflow = new DesignWorkflowService({
      links,
      stateBus,
      env,
      syncSpaceTaskStats: (_paseo, wsId) => {
        if (wsId) refreshedWorkspaces.push(wsId);
      },
    });
    await links.link({
      relation: "design_space",
      fromType: "design",
      fromId: ideaDesign.designId,
      toType: "space",
      toId: "ws-clean-1",
    });
    const cleaned = await designWorkflow.cleanDesign({
      key: ideaDesign.key,
      slug: ideaDesign.slug,
      paseo: {},
    });
    expect(cleaned.removed).toEqual([`${ideaDesign.key}/${ideaDesign.slug}`]);
    const metaAfterClean = await readDesignMeta(env);
    expect(metaAfterClean[`${ideaDesign.key}/${ideaDesign.slug}`]).toBeUndefined();
    expect(designEvents).toContain("design");
    expect(refreshedWorkspaces).toContain("ws-clean-1");
  });

  it("[BE-P0-2][BE-P1-8] PoolService.applyTaxonomyWrite(pool.delete) enqueues OUTBOX_KIND_WORKSPACE_SYNC_METADATA atomically for every previously bound Space", async () => {
    const { dataRoot, env, boards, taxonomy, links, stateBus, outbox } = await makeTempEnv();
    const observedHosts: string[] = [];
    const linkEvents: string[] = [];
    const unsub = stateBus.subscribe("*", event => {
      if (event.reason === "link") linkEvents.push(event.workspaceId);
    });
    cleanupCallbacks.push(unsub);

    const poolService = new PoolService({
      boards,
      taxonomy,
      links,
      stateBus,
      outbox,
      rootDir: dataRoot,
      env,
      onHostObserved: (_paseo, wsId) => {
        if (wsId) observedHosts.push(wsId);
      },
    });

    const created = await poolService.applyTaxonomyWrite({
      expectedRevision: 0,
      operation: { type: "pool.create", name: "Ephemeral Pool" },
    });
    const poolId = created.pools.find(p => p.name === "Ephemeral Pool")!.id;

    // Bind two Spaces to the pool before deletion.
    await links.setSpaceProject("ws-pool-del-1", poolId);
    await links.setSpaceProject("ws-pool-del-2", poolId);

    const fakePaseo = {};
    // Revision conflict MUST roll back cleanly with zero outbox rows.
    await expect(
      poolService.applyTaxonomyWrite({
        expectedRevision: 999,
        operation: { type: "pool.delete", id: poolId },
        paseo: fakePaseo,
      }),
    ).rejects.toThrow();

    const db = openUnifiedDb(dataRoot, env);
    expect(
      db.prepare("SELECT COUNT(*) AS cnt FROM outbox_events WHERE kind = ?").get(OUTBOX_KIND_WORKSPACE_SYNC_METADATA),
    ).toEqual({ cnt: 0 });

    // Valid pool.delete via applyTaxonomyWrite enqueues OUTBOX_KIND_WORKSPACE_SYNC_METADATA for BOTH Spaces!
    await poolService.applyTaxonomyWrite({
      expectedRevision: created.revision,
      operation: { type: "pool.delete", id: poolId },
      paseo: fakePaseo,
    });

    const outboxRows = db
      .prepare("SELECT kind, payload_json FROM outbox_events WHERE kind = ? ORDER BY created_at ASC, id ASC")
      .all(OUTBOX_KIND_WORKSPACE_SYNC_METADATA) as Array<{ kind: string; payload_json: string }>;

    const payloads = outboxRows.map(row => JSON.parse(row.payload_json) as { workspaceId: string; patch: Record<string, unknown> });
    expect(payloads.map(p => p.workspaceId).sort()).toEqual(["ws-pool-del-1", "ws-pool-del-2"]);
    for (const payload of payloads) {
      expect(payload.patch).toEqual({ [WORKSPACE_META_KEYS.POOL_ID]: null });
    }
    expect(observedHosts.sort()).toEqual(["ws-pool-del-1", "ws-pool-del-2"]);
    expect(linkEvents).toContain("*");
  });

  it("[BE-P1-6][BE-P1-8] rejects nonexistent repoIds when loadRepos returns empty [], skips when null/omitted, routes idea_to_task through TaskService single-tx outbox, and routes triggerTaskStatsSync through runtime.outbox", async () => {
    const { dataRoot, env, boards, taxonomy, links, stateBus, outbox } = await makeTempEnv();
    const poolService = new PoolService({ boards, taxonomy, links, stateBus, outbox, rootDir: dataRoot, env });

    // Online host with empty repo list `[]` MUST reject nonexistent repoIds!
    await expect(
      poolService.createPool({ name: "Empty Host Pool", repoIds: ["prj_missing"], loadRepos: async () => [] }),
    ).rejects.toThrow(/VALIDATION_ERROR/);

    // Explicit `null` (offline/unavailable host) or omitted loadRepos skips repo existence validation.
    const offlinePool = await poolService.createPool({
      name: "Offline Pool",
      repoIds: ["prj_offline"],
      loadRepos: async () => null,
    });
    expect(offlinePool.project.repoIds).toEqual(["prj_offline"]);

    const noProviderPool = await poolService.createPool({
      name: "No Provider Pool",
      repoIds: ["prj_any"],
    });
    expect(noProviderPool.project.repoIds).toEqual(["prj_any"]);

    // `applyTaxonomyWrite(pool.update)` also rejects nonexistent repoIds when loadRepos returns `[]`.
    await expect(
      poolService.applyTaxonomyWrite({
        expectedRevision: noProviderPool.revision,
        operation: { type: "pool.update", id: noProviderPool.project.id, repoIds: ["prj_missing"] },
        loadRepos: async () => [],
      }),
    ).rejects.toThrow();

    // `idea_to_task` routes through TaskService with single-tx outbox + onHostObserved!
    const observedHosts: string[] = [];
    const idea = await boards.write({
      projectId: INBOX_PROJECT_ID,
      requestId: "idea-to-task-tx-1",
      operation: {
        type: "create",
        fields: { kind: "task", title: "Idea for Tx", body: "", status: "inbox", priority: "normal", pinned: false },
      },
    });
    await links.link({ relation: "space_task", fromType: "space", fromId: "ws-idea-tx", toType: "task", toId: idea.itemId });

    const runtime: AdminRuntime = {
      env,
      boards,
      taxonomy,
      links,
      spaces: new SpaceStore(dataRoot),
      prompts: new PromptStore(dataRoot, boards),
      stateBus,
      outbox,
      onHostObserved: (_paseo, wsId) => {
        if (wsId) observedHosts.push(wsId);
      },
      cliPath: null,
      loadRepos: async () => null,
      loadWorkspaces: async () => [],
      resolvePluginDirs: async () => [],
      now: Date.now,
    };

    const fakePaseo = { workspaces: { ref: vi.fn(() => ({ setMetadata: vi.fn() })) } } as unknown as PaseoWorkspaceSyncHost;
    const promoted = await mutateIdeaPrompt(
      runtime,
      { action: "idea_to_task", id: idea.itemId, projectId: offlinePool.project.id },
      { paseo: fakePaseo },
    );
    expect(promoted).toMatchObject({ inPlace: true, task: { id: idea.itemId, status: "todo", poolId: offlinePool.project.id } });
    expect(observedHosts).toContain("ws-idea-tx");

    const db = openUnifiedDb(dataRoot, env);
    const ideaStatsRows = db
      .prepare("SELECT kind, payload_json FROM outbox_events WHERE kind = ?")
      .all(OUTBOX_KIND_WORKSPACE_SYNC_STATS) as Array<{ kind: string; payload_json: string }>;
    expect(ideaStatsRows.some(r => JSON.parse(r.payload_json).workspaceId === "ws-idea-tx")).toBe(true);

    // `triggerTaskStatsSync` enqueues into `runtime.outbox` instead of direct fire-and-forget metadata sync.
    const setMetadata = vi.fn(async () => undefined);
    const directHost = { workspaces: { ref: vi.fn(() => ({ setMetadata })) } } as unknown as PaseoWorkspaceSyncHost;
    triggerTaskStatsSync(runtime, { paseo: directHost, workspaceId: "ws-trigger-1", cwd: "/tmp/repo" }, ["ws-trigger-1"]);
    expect(setMetadata).not.toHaveBeenCalled();
    expect(observedHosts).toContain("ws-trigger-1");
    const triggerRows = db
      .prepare("SELECT payload_json FROM outbox_events WHERE kind = ?")
      .all(OUTBOX_KIND_WORKSPACE_SYNC_STATS) as Array<{ payload_json: string }>;
    expect(triggerRows.some(r => JSON.parse(r.payload_json).workspaceId === "ws-trigger-1")).toBe(true);

    // Single-tx rollback atomicity in TaskService.writeBoard: failing inside `inTx` rolls back BOTH task write & outbox row.
    const taskService = new TaskService({ boards, links, taxonomy, stateBus, outbox, rootDir: dataRoot, env });
    const countBeforeFail = (db.prepare("SELECT COUNT(*) AS cnt FROM outbox_events").get() as { cnt: number }).cnt;
    await expect(
      taskService.writeBoard(
        {
          projectId: INBOX_PROJECT_ID,
          requestId: "tx-rollback-probe-1",
          operation: {
            type: "update",
            id: idea.itemId,
            expectedRevision: 2,
            fields: { title: "Should Roll Back" },
          },
        },
        {
          paseo: fakePaseo,
          extraWorkspaceIds: ["ws-rollback-probe"],
          inTx: () => {
            throw new Error("simulated crash inside single tx");
          },
        },
      ),
    ).rejects.toThrow(/simulated crash/);
    expect((await boards.getItem(idea.itemId))?.item.title).toBe("Idea for Tx");
    expect((db.prepare("SELECT COUNT(*) AS cnt FROM outbox_events").get() as { cnt: number }).cnt).toBe(countBeforeFail);
  });

  it("[BE-P1-7] maintains 100% Space archive parity across SpaceContextProjection.loadTaskContext and pm_query(entity='spaces'), nulling agentId/agentStatus when archived", async () => {
    const { dataRoot, env, boards, taxonomy, links } = await makeTempEnv();
    const launchesRoot = path.join(dataRoot, "launches");
    const launches = new LaunchService(boards, undefined, launchesRoot, { links });
    cleanupCallbacks.push(() => launches.stop());
    const spaces = new SpaceStore(dataRoot);
    const workspaceTitles = new WorkspaceTitleCache({ root: dataRoot, env });
    cleanupCallbacks.push(() => workspaceTitles.dispose());

    const created = await boards.write({
      projectId: INBOX_PROJECT_ID,
      requestId: "arch-parity-task-1",
      operation: {
        type: "create",
        fields: { kind: "task", title: "Archive Parity Task", body: "", status: "doing", priority: "normal", pinned: false },
      },
    });
    const launchStore = new LaunchStore(launchesRoot);
    // Space 1: no live workspace, ALL launches archived -> archived = true in BOTH loadTaskContext & pm_query(spaces).
    await launchStore.save({
      launchId: "launch-arch-all-1",
      inputHash: "h1",
      stage: "started",
      workspaceId: "ws-archived-launches",
      agentId: "ag-old-1",
      error: null,
      itemId: created.itemId,
      sourceProjectId: INBOX_PROJECT_ID,
      createdAt: "2026-12-29T00:00:00.000Z",
      archivedAt: "2026-12-29T01:00:00.000Z",
    });
    // Space 2: no live workspace, launch not marked archived, but inspectAgent returns archivedAt -> archived = true + null agent!
    await launchStore.save({
      launchId: "launch-arch-agent-2",
      inputHash: "h2",
      stage: "started",
      workspaceId: "ws-archived-agent",
      agentId: "ag-archived-2",
      error: null,
      itemId: created.itemId,
      sourceProjectId: INBOX_PROJECT_ID,
      createdAt: "2026-12-29T00:00:00.000Z",
      archivedAt: null,
    });
    // Space 3: active live workspace -> archived = false + live agent kept.
    await launchStore.save({
      launchId: "launch-live-3",
      inputHash: "h3",
      stage: "started",
      workspaceId: "ws-live-active",
      agentId: "ag-live-3",
      error: null,
      itemId: created.itemId,
      sourceProjectId: INBOX_PROJECT_ID,
      createdAt: "2026-12-29T00:00:00.000Z",
      archivedAt: null,
    });

    const mockPaseo = {
      workspaces: {
        list: vi.fn(async () => ({
          entries: [{ id: "ws-live-active", title: "Live Space", status: "active" }],
          pageInfo: { hasMore: false },
        })),
        ref: vi.fn((id: string) => ({
          id,
          refresh: vi.fn(async () => (id === "ws-live-active" ? { id, title: "Live Space", status: "active" } : null)),
        })),
      },
      agents: {
        list: vi.fn(async () => ({
          entries: [{ agent: { id: "ag-live-3", workspaceId: "ws-live-active", title: "Live Agent", status: "running", archivedAt: null } }],
          pageInfo: { hasMore: false },
        })),
        ref: vi.fn((id: string) => ({
          id,
          refresh: vi.fn(async () => {
            if (id === "ag-archived-2") {
              return { agent: { id, workspaceId: "ws-archived-agent", title: null, status: "idle", archivedAt: "2026-12-29T02:00:00.000Z" } };
            }
            return null;
          }),
        })),
      },
    };

    const projection = new SpaceContextProjection();
    const taskCtx = await projection.loadTaskContext({
      itemId: created.itemId,
      paseo: mockPaseo,
      boards,
      links,
      launches,
      taxonomy,
      spaces,
      workspaceTitles,
      latestAgentOf: wsId => (wsId === "ws-archived-agent" ? "ag-archived-2" : null),
      env,
    });

    const byWs = new Map(taskCtx.linkedSpaces.map(s => [s.workspaceId, s]));
    expect(byWs.get("ws-archived-launches")).toMatchObject({ archived: true, agentId: null, agentStatus: null });
    expect(byWs.get("ws-archived-agent")).toMatchObject({ archived: true, agentId: null, agentStatus: null });
    expect(byWs.get("ws-live-active")).toMatchObject({ archived: false, agentId: "ag-live-3", agentStatus: "running" });

    // `pm_query(entity="spaces")` reuses `resolveSpaceArchivedState` identically!
    const admin = new AdminService({
      env,
      boards,
      taxonomy,
      links,
      spaces,
      launches,
      loadWorkspaces: async () => [{ workspaceId: "ws-live-active", name: "Live Space", cwd: "/tmp/live", status: "active" }],
      extraWorkspaceIds: () => ["ws-archived-launches", "ws-live-active"],
    });
    const activeOnly = await admin.query({ entity: "spaces", includeArchived: false });
    expect((activeOnly.items as Array<{ workspaceId: string }>).map(s => s.workspaceId)).toEqual(["ws-live-active"]);

    const withArchived = await admin.query({ entity: "spaces", includeArchived: true });
    const queriedByWs = new Map(
      (withArchived.items as Array<{ workspaceId: string; archived?: boolean; status?: string }>).map(s => [s.workspaceId, s]),
    );
    expect(queriedByWs.get("ws-archived-launches")).toMatchObject({ archived: true, status: "archived" });
    expect(queriedByWs.get("ws-live-active")).toMatchObject({ archived: false, status: "active" });
  });

  it("[BE-P0-4] createPluginContainer retires legacy design aliases and wires modern design_transition to stateBus", async () => {
    const prevHome = process.env.PASEO_HOME;
    const { dir, env } = await makeTempEnv();
    process.env.PASEO_HOME = dir;
    try {
      const fakeServer = {
        handle() {},
        on() {},
        before() {},
        registerSettings() {
          return {
            read: async () => ({ status: "ready", values: { archiveOnDone: true, restoreOnReopen: true } }),
            subscribe: () => () => {},
          };
        },
        registerProvider() {},
      } as unknown as PluginServerContext;

      const container = createPluginContainer(fakeServer);
      cleanupCallbacks.push(() => container.dispose());

      // Legacy 9 alias tools are retired and never injected.
      expect(createDesignTools({ stateBus: container.stateBus, links: container.links })).toEqual([]);
      expect("legacyDesignAliases" in container).toBe(false);

      const admin = new AdminService({
        env,
        boards: container.store,
        taxonomy: container.taxonomy,
        links: container.links,
        stateBus: container.stateBus,
      });
      const createdDesign = await admin.createDesign({
        slug: "modern-bus-check",
        title: "Modern Bus Check",
        artboards: [{ id: "main", title: "Main" }],
        bindCurrentSpace: true,
      }, { workspaceId: "ws-legacy-design-1" });

      const observed: Array<{ workspaceId: string; reason: string }> = [];
      const unsub = container.stateBus.subscribe("ws-legacy-design-1", ev => {
        observed.push({ workspaceId: ev.workspaceId, reason: ev.reason });
      });
      cleanupCallbacks.push(unsub);

      const transitionTool = container.adminTools.find(t => t.name === "design_transition");
      expect(transitionTool).toBeDefined();
      const res = await transitionTool!.execute(
        { designId: createdDesign.designId, action: "submit_review" } as never,
        {
          agent: { id: "ag-modern", workspaceId: null, cwd: dir },
          paseo: {},
        } as never,
      );
      expect(res.isError).toBeFalsy();
      expect(observed).toContainEqual({ workspaceId: "ws-legacy-design-1", reason: "design" });
    } finally {
      if (prevHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevHome;
    }
  });

  it("broadcasts cross-process WAL commits to ALL stateBus partitions via emitAll and walks ancestor directories on fresh installs", async () => {
    const prevHome = process.env.PASEO_HOME;
    const { dir, dataRoot, env } = await makeTempEnv();
    process.env.PASEO_HOME = dir;
    try {
      // Part 1: Container WAL watcher broadcasts to both "*" and concrete workspaceId subscribers via emitAll().
      const fakeServer = {
        handle() {},
        on() {},
        before() {},
        registerSettings() {
          return {
            read: async () => ({ status: "ready", values: { archiveOnDone: true, restoreOnReopen: true } }),
            subscribe: () => () => {},
          };
        },
        registerProvider() {},
      } as unknown as PluginServerContext;

      // Ensure DB exists before creating container so walWatcher attaches to dbDir directly.
      openUnifiedDb(dataRoot, env);
      const container = createPluginContainer(fakeServer);
      cleanupCallbacks.push(() => container.dispose());

      const wildcardEvents: string[] = [];
      const scopedEvents: string[] = [];
      cleanupCallbacks.push(container.stateBus.subscribe("*", ev => wildcardEvents.push(`${ev.workspaceId}:${ev.reason}`)));
      cleanupCallbacks.push(container.stateBus.subscribe("ws-concrete-wal", ev => scopedEvents.push(`${ev.workspaceId}:${ev.reason}`)));

      const dbPath = unifiedDbPath(dataRoot, env);
      const extDb = new DatabaseSync(dbPath, { timeout: 5000 });
      try {
        extDb.prepare("INSERT OR REPLACE INTO schema_meta (key, value, updated_at) VALUES (?, ?, ?)").run(
          "wal_emit_all_probe",
          "1",
          new Date().toISOString(),
        );
        const deadline = Date.now() + 2500;
        while ((wildcardEvents.length < 2 || scopedEvents.length < 2) && Date.now() < deadline) {
          await new Promise<void>(resolve => setTimeout(resolve, 25));
        }
        expect(wildcardEvents).toEqual(expect.arrayContaining(["*:board", "*:design"]));
        expect(scopedEvents).toEqual(expect.arrayContaining(["ws-concrete-wal:board", "ws-concrete-wal:design"]));
      } finally {
        extDb.close();
      }
    } finally {
      if (prevHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevHome;
    }

    // Part 2: Fresh install where NEITHER dbDir NOR its immediate parent directory exists yet.
    const freshHome = await mkdtemp(path.join(tmpdir(), "pn-wal-fresh-install-"));
    cleanupDirs.push(freshHome);
    const freshDbPath = path.join(freshHome, "plugin-data", "paseo-project-notes", "boards", "boards.sqlite");
    let readerDb: DatabaseSync | null = null;
    const notifications: Array<{ next: number; prev: number | null }> = [];
    const watcher = createSqliteWalWatcher(
      freshDbPath,
      () => {
        if (!existsSync(freshDbPath)) return null;
        if (!readerDb) {
          try {
            readerDb = new DatabaseSync(freshDbPath, { timeout: 2000 });
          } catch {
            return null;
          }
        }
        const row = readerDb.prepare("PRAGMA data_version").get() as { data_version?: number } | undefined;
        return typeof row?.data_version === "number" ? row.data_version : null;
      },
      (next, prev) => {
        notifications.push({ next, prev });
      },
      { debounceMs: 40 },
    );

    let externalWriter: DatabaseSync | null = null;
    try {
      // Create nested directories incrementally (neither parent nor dbDir existed at watcher creation).
      await mkdir(path.join(freshHome, "plugin-data"), { recursive: true });
      await new Promise<void>(resolve => setTimeout(resolve, 60));
      await mkdir(path.join(freshHome, "plugin-data", "paseo-project-notes", "boards"), { recursive: true });
      externalWriter = new DatabaseSync(freshDbPath, { timeout: 5000 });
      externalWriter.exec("PRAGMA journal_mode = WAL; CREATE TABLE IF NOT EXISTS probe (k TEXT PRIMARY KEY, v TEXT);");
      externalWriter.prepare("INSERT OR REPLACE INTO probe (k, v) VALUES ('a', '1')").run();

      const firstDeadline = Date.now() + 2500;
      while (notifications.length < 1 && Date.now() < firstDeadline) {
        await new Promise<void>(resolve => setTimeout(resolve, 25));
      }
      expect(notifications.length).toBeGreaterThanOrEqual(1);

      // Subsequent external commit is observed via the attached dbDir watcher.
      const countAfterFirst = notifications.length;
      externalWriter.prepare("INSERT OR REPLACE INTO probe (k, v) VALUES ('b', '2')").run();
      const secondDeadline = Date.now() + 2500;
      while (notifications.length <= countAfterFirst && Date.now() < secondDeadline) {
        await new Promise<void>(resolve => setTimeout(resolve, 25));
      }
      expect(notifications.length).toBeGreaterThan(countAfterFirst);

      // After stop(), no further events fire and all watchers are closed cleanly.
      watcher.stop();
      const countAfterStop = notifications.length;
      externalWriter.prepare("INSERT OR REPLACE INTO probe (k, v) VALUES ('c', '3')").run();
      await new Promise<void>(resolve => setTimeout(resolve, 120));
      expect(notifications.length).toBe(countAfterStop);
    } finally {
      watcher.stop();
      externalWriter?.close();
      (readerDb as DatabaseSync | null)?.close();
    }
  });

  it("[P0-5a + Wave 3 P1 #3] keeps pm_task JSON Schema acyclic (zero cyclic $ref, no nested maxItems) and <= 7_200 B while preserving 5-level nested children[] validation", () => {
    const payload = buildAdminSchemaPayload("paseo-project-notes", "0.24.0");
    const pmTaskSpec = payload.agentTools.find(tool => tool.name === "pm_task")!;
    const pmTaskSchema = pmTaskSpec.inputJsonSchema;
    const pmTaskJson = JSON.stringify(pmTaskSchema);
    const pmTaskBytes = Buffer.byteLength(pmTaskJson, "utf8");
    const allToolsBytes = Buffer.byteLength(JSON.stringify(payload.agentTools.map(t => t.inputJsonSchema)), "utf8");

    expect(pmTaskBytes).toBeLessThanOrEqual(7_200);
    expect(allToolsBytes).toBeLessThan(35_000);

    // Zero cyclic `$ref` across ALL 12 tool JSON schemas (direct or mutual) and no `#/$defs/PmTaskChild` self-ref.
    const hasCyclicRef = (root: Record<string, unknown>): boolean => {
      const defs = (root.$defs ?? root.definitions ?? {}) as Record<string, unknown>;
      const walk = (node: unknown, activeDefs: Set<string>, activePtrs: Set<string>, ptr: string): boolean => {
        if (Array.isArray(node)) {
          return node.some((item, idx) => walk(item, activeDefs, activePtrs, `${ptr}/${idx}`));
        }
        if (!node || typeof node !== "object") return false;
        const obj = node as Record<string, unknown>;
        if (typeof obj.$ref === "string") {
          const ref = obj.$ref;
          if (ref === "#" || activePtrs.has(ref)) return true;
          const defName = ref.startsWith("#/$defs/")
            ? ref.slice("#/$defs/".length)
            : ref.startsWith("#/definitions/")
              ? ref.slice("#/definitions/".length)
              : null;
          if (defName) {
            if (activeDefs.has(defName)) return true;
            if (defName in defs) {
              const nextDefs = new Set(activeDefs);
              nextDefs.add(defName);
              if (walk(defs[defName], nextDefs, activePtrs, `#/$defs/${defName}`)) return true;
            }
          }
          return false;
        }
        const nextPtrs = new Set(activePtrs);
        nextPtrs.add(ptr);
        for (const [k, v] of Object.entries(obj)) {
          if (ptr === "#" && (k === "$defs" || k === "definitions")) continue;
          if (walk(v, activeDefs, nextPtrs, `${ptr}/${k}`)) return true;
        }
        return false;
      };
      return walk(root, new Set(), new Set(["#"]), "#");
    };

    for (const tool of payload.agentTools) {
      expect(hasCyclicRef(tool.inputJsonSchema), `${tool.name} JSON Schema must be acyclic`).toBe(false);
    }
    expect(pmTaskJson).not.toContain("#/$defs/PmTaskChild");

    // Non-cyclic shared `$defs` (TaskSnapshot, TaskIdRef) are preserved, and nested child `children` is acyclic without `maxItems`.
    const defs = (pmTaskSchema.$defs ?? {}) as Record<string, unknown>;
    expect(defs.TaskSnapshot).toBeDefined();
    expect(defs.TaskIdRef).toBeDefined();
    expect(defs.PmTaskChild).toBeUndefined();

    const branches = (pmTaskSchema.oneOf ?? pmTaskSchema.anyOf ?? []) as Array<Record<string, unknown>>;
    const createBranch = branches.find(
      branch => ((branch.properties as Record<string, Record<string, unknown>> | undefined)?.action?.const) === "create",
    );
    expect(createBranch).toBeDefined();
    const createChildren = (createBranch!.properties as Record<string, Record<string, unknown>>).children!;
    const childItem = createChildren.items as Record<string, unknown>;
    const nestedChildren = (childItem.properties as Record<string, Record<string, unknown>>).children!;
    expect(nestedChildren).toMatchObject({
      type: "array",
      items: { type: "object" },
    });
    expect(nestedChildren.maxItems).toBeUndefined();
    expect(JSON.stringify(nestedChildren)).not.toContain("$ref");

    // Full 5-level nested children[] (root -> L1 -> L2 -> L3 -> L4) with all fields & defaults stays 100% valid at runtime.
    const parsed = pmTaskInputSchema.parse({
      action: "create",
      title: "Root",
      children: [
        {
          title: "L1",
          status: "doing",
          workType: "bug",
          priority: "high",
          pinned: true,
          due: "2027-02-01",
          tags: ["perf"],
          autoSummary: "L1 summary",
          linkDesignIds: ["dsn-12345678/spec"],
          snapshot: { goal: "L1 goal", branch: "feat/perf", headCommit: "abc1234" },
          children: [
            {
              title: "L2",
              children: [
                {
                  title: "L3",
                  children: [
                    {
                      title: "L4",
                      body: "Deep leaf",
                      snapshot: { verified: "ok", completed: ["leaf done"] },
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });
    expect(parsed.action).toBe("create");
    if (parsed.action !== "create") throw new Error("expected create");
    const l1 = parsed.children?.[0];
    const l4 = l1?.children?.[0]?.children?.[0]?.children?.[0];
    expect(l1).toMatchObject({ title: "L1", status: "doing", workType: "bug", priority: "high", pinned: true, body: "" });
    expect(l4).toMatchObject({ title: "L4", body: "Deep leaf", status: "todo", workType: "requirement", priority: "normal", pinned: false });
    expect(l4?.snapshot).toMatchObject({ verified: "ok", completed: ["leaf done"] });
  });

  it("[Wave 3 P1 #2] invalidates designs, design, and canvas-design on design:comment while keeping design:tweak canvas-only", async () => {
    const qc = new QueryClient();
    const invalidateSpy = vi.spyOn(qc, "invalidateQueries");
    try {
      const commentOpts = invalidationOptionsForReasons(new Set(["design:comment"]));
      expect(commentOpts).toMatchObject({
        includeDesignComments: true,
        includeDesigns: false,
        includeDashboard: false,
        includeSpaceInbox: false,
        includeSpaceTotals: false,
        includeTaskContext: false,
      });

      await invalidateProjectNotesQueries(qc, "host-c", commentOpts);
      const commentKeys = invalidateSpy.mock.calls.map(call => call[0]?.queryKey);
      expect(commentKeys).toEqual([
        ["project-notes", "designs", "host-c"],
        ["project-notes", "design", "host-c"],
        ["project-notes", "canvas-design", "host-c"],
        ["project-notes", "entity-search", "host-c"],
        ["project-notes", "entity-backlinks", "host-c"],
        ["project-notes", "entity-graph", "host-c"],
        ["project-notes", "entity-timeline", "host-c"],
      ]);
      // Confirm prefix keys match gallery (`designs`), task design card (`design`), and canvas (`canvas-design`)
      expect(queryKeys.designs("host-c").slice(0, 3)).toEqual(["project-notes", "designs", "host-c"]);
      expect(queryKeys.designStatus("host-c", "t1").slice(0, 3)).toEqual(["project-notes", "design", "host-c"]);
      expect(queryKeys.canvasDesign("host-c", "ws1", "slug").slice(0, 3)).toEqual(["project-notes", "canvas-design", "host-c"]);

      // `design:tweak` remains strictly scoped to `canvas-design` only.
      invalidateSpy.mockClear();
      const tweakOpts = invalidationOptionsForReasons(new Set(["design:tweak"]));
      expect(tweakOpts).toMatchObject({
        includeCanvasDesignsOnly: true,
        includeDesignComments: false,
        includeDesigns: false,
      });
      await invalidateProjectNotesQueries(qc, "host-c", tweakOpts);
      expect(invalidateSpy.mock.calls.map(call => call[0]?.queryKey)).toEqual([
        ["project-notes", "canvas-design", "host-c"],
      ]);
    } finally {
      qc.clear();
    }
  });

  it("[Perf #1] preserves originRequestId, totals, and fine-grained reasons in workspaceStateEventSchema and emits taxonomy on PoolService mutations", async () => {
    for (const reason of ["design:comment", "design:tweak", "prompt", "taxonomy"] as const) {
      const parsed = workspaceStateEventSchema.parse({
        version: 7,
        workspaceId: "*",
        reason,
        at: "2027-01-01T00:00:00.000Z",
        originRequestId: "mut-req-12345678",
        totals: { activeTasks: 3, needsYouCount: 1 },
      });
      expect(parsed).toEqual({
        version: 7,
        workspaceId: "*",
        reason,
        at: "2027-01-01T00:00:00.000Z",
        originRequestId: "mut-req-12345678",
        totals: { activeTasks: 3, needsYouCount: 1 },
      });
    }

    const { dataRoot, env, boards, taxonomy, links, stateBus, outbox } = await makeTempEnv();
    const reasons: string[] = [];
    cleanupCallbacks.push(stateBus.subscribe("*", ev => reasons.push(ev.reason)));
    const poolService = new PoolService({ boards, taxonomy, links, stateBus, outbox, rootDir: dataRoot, env });

    const created = await poolService.createPool({ name: "Taxonomy Reason Pool" });
    await poolService.updatePool({ id: created.project.id, name: "Taxonomy Renamed" });
    expect(reasons).toEqual(["taxonomy", "taxonomy"]);
  });

  it("[Perf #2] coalesces concurrent SpaceInboxService reads via 1.5s TTL + singleflight, invalidates on writes/stateBus, and serves lightweight readTotals", async () => {
    const { dataRoot, env, boards, taxonomy, links, stateBus } = await makeTempEnv();
    const launches = new LaunchService(boards, undefined, path.join(dataRoot, "launches"), { links });
    cleanupCallbacks.push(() => launches.stop());

    let nowMs = 1_700_000_000_000;
    const inbox = new SpaceInboxService({
      boards,
      taxonomy,
      links,
      launches,
      stateBus,
      env,
      ttlMs: 1_500,
      now: () => nowMs,
    });

    const listWorkspaces = vi.fn(async () => ({
      entries: [{ id: "wks_cache_1", title: "Cached Space", activityAt: "2027-01-01T00:00:00.000Z" }],
    }));
    const listAgents = vi.fn(async () => ({ entries: [] }));
    const mockPaseo = {
      workspaces: { list: listWorkspaces },
      agents: { list: listAgents },
    };

    const readGraphSpy = vi.spyOn(taxonomy, "read");

    // 1. Concurrent read({}) + readTotals share one in-flight pass via singleflight.
    const [snap1, totals1] = await Promise.all([
      inbox.read({}, mockPaseo),
      inbox.readTotals(mockPaseo),
    ]);
    expect(listWorkspaces).toHaveBeenCalledTimes(1);
    expect(readGraphSpy).toHaveBeenCalledTimes(1);
    expect(totals1).toMatchObject({
      activeSpaces: snap1.totals.activeSpaces,
      activeTasks: snap1.totals.activeTasks,
      needsYouCount: snap1.totals.needsYouCount,
    });

    // 2. Repeated read within 1.5s TTL hits cache with zero extra scans.
    nowMs += 500;
    await inbox.read({}, mockPaseo);
    await inbox.readTotals(mockPaseo);
    expect(readGraphSpy).toHaveBeenCalledTimes(1);

    // 3. SQLite board write invalidates cache immediately even within the 1.5s TTL window.
    const created = await boards.write({
      projectId: INBOX_PROJECT_ID,
      requestId: "inbox-cache-invalidate-1",
      operation: {
        type: "create",
        fields: { kind: "task", title: "Fresh Task", body: "body", status: "doing", priority: "normal", pinned: false },
      },
    });
    expect(created.itemId).toBeTruthy();
    const totalsAfterWrite = await inbox.readTotals(mockPaseo);
    expect(totalsAfterWrite.activeTasks).toBe(1);
    expect(readGraphSpy).toHaveBeenCalledTimes(2);

    // 4. stateBus emit also invalidates immediately within TTL.
    stateBus.emit("*", "design");
    await inbox.readTotals(mockPaseo);
    expect(readGraphSpy).toHaveBeenCalledTimes(3);

    // 5. Advancing past 1.5s TTL triggers a fresh read.
    nowMs += 2_000;
    await inbox.readTotals(mockPaseo);
    expect(readGraphSpy).toHaveBeenCalledTimes(4);
  });

  it("[Perf #3 + P1-1] defers outbox.start() until rememberPaseoHost() and checkpoints WAL cleanly on dispose()", async () => {
    const prevHome = process.env.PASEO_HOME;
    const { dir, dataRoot, env } = await makeTempEnv();
    process.env.PASEO_HOME = dir;
    try {
      // Seed a pending outbox row BEFORE container startup.
      const preOutbox = new TransactionalOutbox({ rootDir: dataRoot, env });
      preOutbox.enqueue(OUTBOX_KIND_WORKSPACE_SYNC_STATS, { workspaceId: "ws-defer-1" });
      await preOutbox.stop();

      const fakeServer = {
        handle() {},
        on() {},
        before() {},
        registerSettings() {
          return {
            read: async () => ({ status: "ready", values: { archiveOnDone: true, restoreOnReopen: true } }),
            subscribe: () => () => {},
          };
        },
        registerProvider() {},
      } as unknown as PluginServerContext;

      const container = createPluginContainer(fakeServer, { outbox: { baseBackoffMs: 10, maxBackoffMs: 50 } });
      let containerDisposed = false;
      cleanupCallbacks.push(() => (containerDisposed ? undefined : container.dispose()));

      // Before rememberPaseoHost(), outbox has NOT started or wasted an OutboxDeferError attempt.
      await new Promise<void>(resolve => setTimeout(resolve, 60));
      const db = openUnifiedDb(dataRoot, env);
      const beforeHost = db
        .prepare("SELECT status, attempts FROM outbox_events WHERE kind = ?")
        .get(OUTBOX_KIND_WORKSPACE_SYNC_STATS) as { status: string; attempts: number };
      expect(beforeHost).toEqual({ status: "pending", attempts: 0 });

      // Providing a Paseo host via rememberPaseoHost starts the outbox and drains the event.
      const setMetadata = vi.fn(async () => undefined);
      container.rememberPaseoHost(
        {
          workspaces: { ref: vi.fn((id: string) => ({ id, setMetadata })) },
          agents: { list: vi.fn(async () => ({ entries: [], pageInfo: { hasMore: false } })) },
        },
        "ws-defer-1",
      );
      const deadline = Date.now() + 2_000;
      while (setMetadata.mock.calls.length === 0 && Date.now() < deadline) {
        await new Promise<void>(resolve => setTimeout(resolve, 20));
      }
      expect(setMetadata).toHaveBeenCalled();

      // dispose() runs best-effort PRAGMA wal_checkpoint(TRUNCATE) cleanly without throwing.
      containerDisposed = true;
      await expect(container.dispose()).resolves.toBeUndefined();
    } finally {
      if (prevHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevHome;
    }
  });
});
