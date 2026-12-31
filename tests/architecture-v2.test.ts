import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("react-native", () => ({
  View: "View", Text: "Text", Pressable: "Pressable", TextInput: "TextInput", Platform: { OS: "web" },
  StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 },
  useWindowDimensions: () => ({ width: 1024, height: 768, scale: 1, fontScale: 1 }),
}));
vi.mock("@getpaseo/plugin/client", () => ({
  useRpc: () => async () => ({}),
}));
vi.mock("@getpaseo/plugin/client/ui", () => ({
  Icon: "Icon", Modal: Object.assign("Modal", { Content: "Content" }), ScrollView: "ScrollView", TextInput: "TextInput",
  copyText: async () => undefined, useToast: () => ({ show: () => {} }),
}));

import { AdminService } from "../server/admin-service";
import { ensureSpaceProject } from "../server/auto-project";
import { LinkStore } from "../server/links";
import { PromptStore } from "../server/prompt-store";
import { BoardStore } from "../server/store";
import { TaxonomyStore, applyTaxonomyOperation } from "../server/taxonomy";
import {
  OUTBOX_KIND_PROJECT_ACTION_CARD,
  flushPendingProjectAction,
  hasPendingProjectAction,
  recomputeWorkspaceNeedsYou,
} from "../server/workspace-sync";
import { closeUnifiedDb, openUnifiedDb } from "../server/unified-db";
import { INBOX_PROJECT_ID, type BoardItem } from "../shared/board";
import { WORKSPACE_META_KEYS, spaceNeedsYouMetaSchema } from "../shared/space-checklist-schema";
import {
  MAX_COLLAPSED_NODE_IDS,
  clearWorkbenchStoreCache,
  createWorkbenchStore,
  getWorkbenchStore,
} from "../client/workbench-state";

const { collectReparentCandidates } = await import("../client/primitives/reparent-picker");
const { TASK_STATUS_CYCLE, nextTaskStatus } = await import("../client/primitives/task-status");
const { shouldConfirmMarkDone } = await import("../client/queries/use-task-mutations");

const tempDirs: string[] = [];
async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "paseo-arch-v2-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.unstubAllEnvs();
  closeUnifiedDb();
  clearWorkbenchStoreCache();
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

describe("Architecture v2 — Backend Core, Admin Protocol & Sync", () => {
  it("supports incremental snapshot merge with optional updatedAt/source, recursive children[], and 8-char prefix resolution", async () => {
    const root = await makeTempDir();
    const boards = new BoardStore(join(root, "boards"));
    const taxonomy = new TaxonomyStore(root);
    const links = new LinkStore({ file: join(root, "links.json") });
    const prompts = new PromptStore(root);
    try {
      const pool = await taxonomy.write(0, current => applyTaxonomyOperation(current, { type: "pool.create", name: "Core Engine" }));
      const poolId = pool.pools[0]!.id;
      const service = new AdminService({ boards, taxonomy, links, prompts });

      // 1. Recursive children[] creation + optional snapshot.updatedAt
      const created = await service.mutateTask({
        action: "create",
        title: "Architecture v2 Root",
        projectId: poolId,
        status: "doing",
        bindCurrentSpace: true,
        snapshot: {
          goal: "Ship v2 cleanly",
          completed: ["Stage 0 contracts locked"],
        },
        children: [
          {
            title: "Child A",
            status: "todo",
            children: [
              { title: "Grandchild A1", status: "todo" },
            ],
          },
          { title: "Child B", status: "doing" },
        ],
      }, { workspaceId: "wks_v2", agentId: "ag_v2", cwd: root });

      expect(created.task?.id).toBeTruthy();
      expect(created.createdChildren).toHaveLength(3);
      expect(created.task?.snapshot?.updatedAt).toBeTruthy();
      expect(created.task?.snapshot?.source).toBe("agent");
      expect(created.task?.snapshot?.completed).toEqual(["Stage 0 contracts locked"]);
      const idxAfterCreate = await links.snapshotIndex();
      expect(idxAfterCreate.tasksBySpace.get("wks_v2")?.length).toBe(4);

      // 2. Short 8-char UUID prefix resolution + incremental snapshot merge
      const shortPrefix = created.task!.id.slice(0, 8);
      const updated = await service.mutateTask({
        action: "transition",
        id: shortPrefix,
        status: "done",
        autoSummary: "All 4 nodes delivered",
        snapshot: {
          verified: "100% unit tests passing",
        },
      }, { workspaceId: "wks_v2", agentId: "ag_v2", cwd: root });

      expect(updated.task?.id).toBe(created.task!.id);
      expect(updated.task?.status).toBe("done");
      expect(updated.task?.snapshot?.goal).toBe("Ship v2 cleanly");
      expect(updated.task?.snapshot?.completed).toEqual(["Stage 0 contracts locked"]);
      expect(updated.task?.snapshot?.verified).toBe("100% unit tests passing");

      // 3. Passing snapshot: null clears the snapshot cleanly
      const cleared = await service.mutateTask({
        action: "update",
        id: shortPrefix,
        snapshot: null,
        force: true,
      }, { workspaceId: "wks_v2", agentId: "ag_v2", cwd: root });
      expect(cleared.task?.snapshot).toBeNull();

      // 4. Rejects > 30 total nodes in children[]
      const tooMany = Array.from({ length: 30 }, (_, idx) => ({ title: `Node ${idx}` }));
      await expect(service.mutateTask({
        action: "create",
        title: "Too large tree",
        children: tooMany,
      }, { workspaceId: "wks_v2", agentId: "ag_v2", cwd: root })).rejects.toThrow(/30/);
    } finally {
      boards.close();
    }
  });

  it("queues workspace.project_action_card in SQLite outbox when agentId is null and delivers once on flushPendingProjectAction with staleness guard", async () => {
    const root = await makeTempDir();
    vi.stubEnv("PASEO_HOME", root);
    const env = { ...process.env, PASEO_HOME: root };
    const dataRoot = join(root, "plugin-data", "paseo-project-notes");
    const boards = new BoardStore(join(dataRoot, "boards"));
    const taxonomy = new TaxonomyStore(dataRoot);
    const links = new LinkStore({ file: join(dataRoot, "links.json") });
    const metadataStore = new Map<string, Record<string, unknown>>();
    const emitted: Array<{ agentId: string; kind: string; data: unknown }> = [];

    const paseo = {
      workspaces: {
        get: async (id: string) => ({ id, metadata: metadataStore.get(id) ?? {} }),
        setMetadata: async (id: string, patch: Record<string, unknown>) => {
          const cur = { ...(metadataStore.get(id) ?? {}) };
          for (const [k, v] of Object.entries(patch)) {
            if (v === null) delete cur[k];
            else cur[k] = v;
          }
          metadataStore.set(id, cur);
        },
      },
      timeline: {
        emit: async (payload: { agentId: string; kind: string; data: unknown }) => {
          emitted.push(payload);
        },
      },
    };

    try {
      // Auto-create pool during workspace.create.after (agentId is null, emitCard is true)
      const res = await ensureSpaceProject(
        { boards, taxonomy, links, env },
        {
          workspaceId: "wks_fresh",
          agentId: null,
          name: "Auto Project",
          confidence: "high",
          reason: "Detected from repo",
          emitCard: true,
          paseo,
        },
      );

      expect(res.status).toBe("created_and_bound");
      expect(res.createdPool).toBe(true);
      expect(emitted).toHaveLength(0);
      // Persisted purely in SQLite outbox_events (never ad-hoc workspace metadata).
      expect(hasPendingProjectAction("wks_fresh", { rootDir: dataRoot, env })).toBe(true);
      const db = openUnifiedDb(dataRoot, env);
      const queuedRows = db
        .prepare("SELECT kind, status FROM outbox_events WHERE kind = ? AND status = 'pending'")
        .all(OUTBOX_KIND_PROJECT_ACTION_CARD) as Array<{ kind: string; status: string }>;
      expect(queuedRows).toEqual([{ kind: OUTBOX_KIND_PROJECT_ACTION_CARD, status: "pending" }]);
      expect(metadataStore.get("wks_fresh")?.["project-notes.pendingProjectAction"]).toBeUndefined();

      // First flush delivers the timeline card once and completes the outbox row
      const delivered = await flushPendingProjectAction({
        paseo,
        workspaceId: "wks_fresh",
        agentId: "ag_first",
        links,
        taxonomy,
        rootDir: dataRoot,
        env,
      });
      expect(delivered).toBe(true);
      expect(emitted).toHaveLength(1);
      expect(emitted[0]!.kind).toBe("project-action");
      expect(hasPendingProjectAction("wks_fresh", { rootDir: dataRoot, env })).toBe(false);

      // Second flush is a no-op
      const deliveredAgain = await flushPendingProjectAction({
        paseo,
        workspaceId: "wks_fresh",
        agentId: "ag_first",
        links,
        taxonomy,
        rootDir: dataRoot,
        env,
      });
      expect(deliveredAgain).toBe(false);
      expect(emitted).toHaveLength(1);

      // Staleness guard: if user switches pool before flush, pending card is dropped without emitting
      const currentTax = await taxonomy.read();
      const otherPool = await taxonomy.write(currentTax.revision, current => applyTaxonomyOperation(current, { type: "pool.create", name: "Manual Pool" }));
      const manualPoolId = otherPool.pools.find(p => p.name === "Manual Pool")!.id;
      await ensureSpaceProject(
        { boards, taxonomy, links, env },
        {
          workspaceId: "wks_stale",
          agentId: null,
          name: "Auto Stale",
          confidence: "high",
          emitCard: true,
          paseo,
        },
      );
      expect(hasPendingProjectAction("wks_stale", { rootDir: dataRoot, env })).toBe(true);
      await links.setSpaceProject("wks_stale", manualPoolId);
      const staleDelivered = await flushPendingProjectAction({
        paseo,
        workspaceId: "wks_stale",
        agentId: "ag_stale",
        links,
        taxonomy,
        rootDir: dataRoot,
        env,
      });
      expect(staleDelivered).toBe(false);
      expect(hasPendingProjectAction("wks_stale", { rootDir: dataRoot, env })).toBe(false);
    } finally {
      boards.close();
      closeUnifiedDb(dataRoot, env);
    }
  });

  it("migrates space_task, space_project, and design_space links cleanly without duplicates", async () => {
    const root = await makeTempDir();
    const links = new LinkStore({ file: join(root, "links.json") });
    await links.setSpaceProject("wks_old", "pool_1");
    await links.link({ relation: "space_task", fromType: "space", fromId: "wks_old", toType: "task", toId: "t-1", role: "primary" });
    await links.link({ relation: "design_space", fromType: "design", fromId: "dsn-1/spec", toType: "space", toId: "wks_old", role: "primary" });

    const moved = await links.migrateWorkspaceLinks("wks_old", "wks_new");
    expect(moved).toBe(3);
    expect(await links.spaceProjectOf("wks_old")).toBeNull();
    expect(await links.spaceProjectOf("wks_new")).toBe("pool_1");
    const idx = await links.snapshotIndex();
    expect([...(idx.tasksBySpace.get("wks_new") ?? [])]).toEqual(["t-1"]);
    expect([...(idx.designsBySpace.get("wks_new") ?? [])]).toEqual(["dsn-1/spec"]);
  });

  it("recomputes workspace NEEDS_YOU authoritatively across multiple agents", async () => {
    const written: Record<string, unknown>[] = [];
    const paseo = {
      agents: {
        list: async () => ({
          entries: [
            { agent: { id: "ag_1", workspaceId: "wks_multi", status: "running", pendingPermissions: [{ id: "p1" }] } },
            { agent: { id: "ag_2", workspaceId: "wks_multi", status: "error", pendingPermissions: [] } },
            { agent: { id: "ag_bg", workspaceId: "wks_multi", status: "error", background: true } },
          ],
        }),
      },
      workspaces: {
        setMetadata: async (_id: string, patch: Record<string, unknown>) => { written.push(patch); },
      },
    };
    const res = await recomputeWorkspaceNeedsYou(paseo, "wks_multi");
    expect(res).toEqual({ count: 2, needsYou: true });
    const needsMeta = written[0]?.[WORKSPACE_META_KEYS.NEEDS_YOU] as Record<string, unknown>;
    expect(needsMeta).toMatchObject({ count: 2, reason: "permission" });
    expect(spaceNeedsYouMetaSchema.strict().safeParse(needsMeta).success).toBe(true);
    expect(Object.keys(needsMeta).sort()).toEqual(["at", "count", "reason"]);
    expect("updatedAt" in needsMeta).toBe(false);
  });

  it("persists pool reorder via taxonomy pool.move", async () => {
    const root = await makeTempDir();
    const taxonomy = new TaxonomyStore(root);
    const t1 = await taxonomy.write(0, current => applyTaxonomyOperation(current, { type: "pool.create", name: "First" }));
    const t2 = await taxonomy.write(t1.revision, current => applyTaxonomyOperation(current, { type: "pool.create", name: "Second" }));
    const secondId = t2.pools.find(p => p.name === "Second")!.id;
    const t3 = await taxonomy.write(t2.revision, current => applyTaxonomyOperation(current, { type: "pool.move", id: secondId, delta: -1 }));
    expect(t3.pools.map(p => p.name)).toEqual(["Second", "First"]);
    expect(t3.pools.map(p => p.order)).toEqual([0, 1]);
  });
});

describe("Architecture v2 — Frontend Primitives & Workbench State", () => {
  const mkItem = (id: string, title: string, parentId: string | null = null, extra: Partial<BoardItem> = {}): BoardItem => ({
    id,
    projectId: INBOX_PROJECT_ID,
    kind: "task",
    title,
    body: "",
    status: "todo",
    priority: "normal",
    pinned: false,
    tags: [],
    due: null,
    parentId,
    poolId: "pool_1",
    workType: "requirement",
    revision: 1,
    createdAt: "2026-12-25T00:00:00.000Z",
    updatedAt: "2026-12-25T00:00:00.000Z",
    deletedAt: null,
    ...extra,
  });

  it("excludes self, descendants, deleted items, and prompts in collectReparentCandidates", () => {
    const items = [
      mkItem("11111111-1111-4111-8111-111111111111", "Root A"),
      mkItem("22222222-2222-4222-8222-222222222222", "Child A1", "11111111-1111-4111-8111-111111111111"),
      mkItem("33333333-3333-4333-8333-333333333333", "Grandchild A1a", "22222222-2222-4222-8222-222222222222"),
      mkItem("44444444-4444-4444-8444-444444444444", "Root B"),
      mkItem("55555555-5555-4555-8555-555555555555", "Trashed", null, { deletedAt: "2026-12-25T01:00:00.000Z" }),
      mkItem("66666666-6666-4666-8666-666666666666", "Prompt", null, { kind: "prompt" }),
    ];

    const candidates = collectReparentCandidates("11111111-1111-4111-8111-111111111111", items);
    expect(candidates.map(c => c.item.title)).toEqual(["Root B"]);

    const forChild = collectReparentCandidates("22222222-2222-4222-8222-222222222222", items);
    expect(forChild.map(c => c.item.title)).toEqual(["Root A", "Root B"]);
  });

  it("cycles task statuses canonically (done -> todo, never done -> inbox) and gates done confirmation strictly on a running agent", () => {
    expect(TASK_STATUS_CYCLE).toEqual({ inbox: "todo", todo: "doing", doing: "done", done: "todo" });
    expect(nextTaskStatus("done")).toBe("todo");
    expect(shouldConfirmMarkDone({ activeSpaceCount: 0, hasRunningAgent: false })).toBe(false);
    expect(shouldConfirmMarkDone({ activeSpaceCount: 1, hasRunningAgent: false })).toBe(false);
    expect(shouldConfirmMarkDone({ activeSpaceCount: 0, hasRunningAgent: true })).toBe(true);
    expect(shouldConfirmMarkDone({ activeSpaceCount: 1, hasRunningAgent: true })).toBe(true);
  });

  it("preserves filters and tree collapse state across view switches and caps collapsed IDs at 200", () => {
    const store = createWorkbenchStore("host-arch-v2");
    store.patch({ poolId: "pool_x", needsOnly: true, treeGroupByPool: false });
    store.setCollapsedNodes(Array.from({ length: 240 }, (_, i) => `node-${i}`));
    expect(store.getState().treeCollapsedIds).toHaveLength(MAX_COLLAPSED_NODE_IDS);

    store.switchView("tree");
    store.switchView("inbox");
    store.switchView("board");
    expect(store.getState()).toMatchObject({
      view: "board",
      poolId: "pool_x",
      needsOnly: true,
      treeGroupByPool: false,
    });
    expect(store.getState().treeCollapsedIds).toHaveLength(MAX_COLLAPSED_NODE_IDS);

    const hostStore = getWorkbenchStore("host-iso-1");
    hostStore.switchView("tree");
    expect(getWorkbenchStore("host-iso-2").getState().view).toBe("board");
    expect(getWorkbenchStore("host-iso-1").getState().view).toBe("tree");
    vi.restoreAllMocks();
  });
});
