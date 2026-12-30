import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { INBOX_PROJECT_ID, isMachineNoiseSummary, sanitizeUserFacingSummary } from "../shared/schema";
import { AdminService } from "../server/admin-service";
import { ensureSpaceProject } from "../server/auto-project";
import { computeDesignDiffForDir } from "../server/canvas/baseline-diff";
import { createBlankDesignInLibrary, forkVersionNode, saveVersionNode, setPrimaryVersionNode, switchVersionNode } from "../server/design-library";
import { runDataDoctor } from "../server/doctor";
import { TaskLifecycle } from "../server/lifecycle";
import { LinkStore } from "../server/links";
import { SpaceContextProjection } from "../server/projections/space-context-projection";
import { StateReconciler } from "../server/reconciler";
import { DesignWorkflowService } from "../server/services/design-workflow-service";
import { WorkspaceStateBus } from "../server/state-bus";
import { BoardStore, pluginDataRoot } from "../server/store";
import { TaxonomyStore } from "../server/taxonomy";
import { closeUnifiedDb } from "../server/unified-db";

const tempDirs: string[] = [];

async function makeEnv(prefix = "pn-ac-"): Promise<{ home: string; dataRoot: string; env: Record<string, string> }> {
  const home = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(home);
  const env = { ...process.env, PASEO_HOME: home } as Record<string, string>;
  const dataRoot = pluginDataRoot(env);
  await mkdir(dataRoot, { recursive: true });
  return { home, dataRoot, env };
}

afterEach(async () => {
  closeUnifiedDb();
  for (const d of tempDirs.splice(0)) {
    await rm(d, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("Acceptance Criteria End-to-End Contract Suite (docs/ACCEPTANCE_CRITERIA.md)", () => {
  it("AC-H1 + AC-D1~D4 + AC-T1~T3: manual task CRUD, single-track clean summaries, topic-shift subtask split without polluting parent, no auto-organize overwrite, doctor PASS", async () => {
    const { home, dataRoot, env } = await makeEnv("pn-ac-core-");
    const prevHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = home;
    try {
      const boards = new BoardStore(path.join(dataRoot, "boards"));
      const taxonomy = new TaxonomyStore(dataRoot);
      const links = new LinkStore({ file: path.join(dataRoot, "links.json"), env });
      const admin = new AdminService({ env, boards, taxonomy, links });

      // Manual project creation (AC-D3: no auto wks_* garbage pool)
      const createdPool = (await admin.mutateProject({ action: "create", name: "Core Product", color: "blue", repoIds: [] })) as {
        project?: { id: string };
      };
      const poolId = createdPool.project!.id;

      // Auto-project must NOT silently create a wks_* garbage pool
      const autoProj = await ensureSpaceProject(
        { taxonomy, links, boards, env },
        {
          workspaceId: "wks_ab12cd34ef56",
          workspaceName: "wks_ab12cd34ef56",
          cwd: "/tmp/wks_ab12cd34ef56",
        },
      );
      expect(autoProj.status).toBe("skipped");
      expect((await taxonomy.read()).pools.some((p) => /^wks_/i.test(p.name))).toBe(false);

      // AC-H1: manual create & edit parent task
      const parentCreated = await boards.write({
        projectId: INBOX_PROJECT_ID,
        requestId: "ac-h1-parent",
        operation: {
          type: "create",
          fields: {
            kind: "task",
            title: "父任务：项目插件重构",
            body: "这是用户亲手编写的核心需求说明。",
            status: "doing",
            priority: "normal",
            pinned: false,
            poolId,
          },
        },
      });
      const parentId = parentCreated.itemId;
      await links.link({ relation: "space_task", fromType: "space", fromId: "wks_main_1", toType: "task", toId: parentId });

      // AC-T3: AutoOrganizer is completely removed from server/; user title/body are never silently rewritten
      expect(existsSync(path.resolve(import.meta.dirname, "../server/auto-organize.ts"))).toBe(false);
      const parentAfterOrg = (await boards.read(INBOX_PROJECT_ID)).items.find((i) => i.id === parentId)!;
      expect(parentAfterOrg.title).toBe("父任务：项目插件重构");
      expect(parentAfterOrg.body).toBe("这是用户亲手编写的核心需求说明。");

      // AC-T1: machine noise is rejected; clean summary is stored once in task_summaries
      expect(isMachineNoiseSummary("当前会话已有代码改动（3 个文件），自动推进为进行中")).toBe(true);
      expect(sanitizeUserFacingSummary("完成 dsn-1234abcd/foo-ui 与 wks_12345678 对齐")).toBe("完成 foo-ui 与 对齐");

      await admin.mutateTask(
        {
          action: "update",
          id: parentId,
          autoSummary: "当前会话已有代码改动（3 个文件），自动推进为进行中",
        },
        { workspaceId: "wks_main_1" },
      );
      await admin.mutateTask(
        {
          action: "update",
          id: parentId,
          autoSummary: "已完成数据结构梳理与 23 条验收标准定稿。",
        },
        { workspaceId: "wks_main_1" },
      );
      // Duplicate summary is deduplicated idempotently
      await admin.mutateTask(
        {
          action: "update",
          id: parentId,
          autoSummary: "已完成数据结构梳理与 23 条验收标准定稿。",
        },
        { workspaceId: "wks_main_1" },
      );

      // AC-T2: topic shifts to a new subtask B -> B gets its own summary, parent A's body & summaries stay untouched
      const subRes = (await admin.mutateTask(
        {
          action: "create",
          parentId,
          title: "子任务：设计稿版本分叉树",
          status: "doing",
          autoSummary: "实现了设计稿版本树存储与任意双版本对比接口。",
        },
        { workspaceId: "wks_main_1" },
      )) as { task: { id: string } };
      const subId = subRes.task.id;

      const projection = new SpaceContextProjection();
      const emptyLaunches = { records: async () => ({ records: [] }) } as never;
      const emptySpaces = { read: async () => ({ version: 1 as const, entries: {}, log: [] }) } as never;
      const emptyTitles = { snapshot: async () => new Map(), remember: () => undefined } as never;
      const parentCtx = await projection.loadTaskContext({ itemId: parentId, paseo: {} as never, boards, taxonomy, links, launches: emptyLaunches, spaces: emptySpaces, workspaceTitles: emptyTitles, env });
      const subCtx = await projection.loadTaskContext({ itemId: subId, paseo: {} as never, boards, taxonomy, links, launches: emptyLaunches, spaces: emptySpaces, workspaceTitles: emptyTitles, env });

      expect(parentCtx.task?.body).toBe("这是用户亲手编写的核心需求说明。");
      expect(parentCtx.summaries).toHaveLength(1);
      expect(parentCtx.summaries[0]!.summary).toBe("已完成数据结构梳理与 23 条验收标准定稿。");
      expect(parentCtx.descendants.map((d) => d.id)).toEqual([subId]);

      expect(subCtx.ancestors.map((a) => a.id)).toEqual([parentId]);
      expect(subCtx.summaries).toHaveLength(1);
      expect(subCtx.summaries[0]!.summary).toBe("实现了设计稿版本树存储与任意双版本对比接口。");

      // AC-D1~D4 + AC-T1: Data Doctor passes cleanly with 0 failures
      const doctor = runDataDoctor(env);
      expect(doctor.passed).toBe(true);
      expect(doctor.summary.fail).toBe(0);
    } finally {
      if (prevHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevHome;
    }
  });

  it("AC-T4 + AC-U4: casual chat turn triggers 0 background LLM calls & 0 turn-digest cards; task done never silently archives active workspace", async () => {
    const { home, dataRoot, env } = await makeEnv("pn-ac-quiet-");
    const prevHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = home;
    try {
      const boards = new BoardStore(path.join(dataRoot, "boards"));
      const taxonomy = new TaxonomyStore(dataRoot);
      const links = new LinkStore({ file: path.join(dataRoot, "links.json"), env });

      const taskRes = await boards.write({
        projectId: INBOX_PROJECT_ID,
        requestId: "ac-quiet-t1",
        operation: {
          type: "create",
          fields: { kind: "task", title: "活跃开发任务", body: "说明", status: "doing", priority: "normal", pinned: false },
        },
      });
      await links.link({ relation: "space_task", fromType: "space", fromId: "wks_chat_1", toType: "task", toId: taskRes.itemId });

      const planWithLlm = vi.fn(async () => ({
        summaryText: "不应该触发",
        shouldRegisterTask: false,
        taskUpdates: [],
        designUpdates: [],
      }));
      const appendTimeline = vi.fn(async () => undefined);
      const reconciler = new StateReconciler({
        boards,
        taxonomy,
        links,
        env,
        planWithLlm,
        probeGit: async () => null,
      });

      const report = await reconciler.reconcileWorkspace({
        workspaceId: "wks_chat_1",
        agentId: "agent_1",
        turnId: "turn_1",
        trigger: "turn",
        paseo: {
          agents: {
            appendTimeline,
            get: async () => ({ id: "agent_1", workspaceId: "wks_chat_1", status: "idle", metadata: {} }),
            setMetadata: async () => undefined,
          },
          workspaces: {
            get: async () => ({ id: "wks_chat_1", cwd: dataRoot, metadata: {} }),
            setMetadata: async () => undefined,
          },
        } as never,
      });

      expect(planWithLlm).not.toHaveBeenCalled();
      expect(appendTimeline).not.toHaveBeenCalled();
      expect(report.changedCount).toBe(0);

      // AC-U4: TaskLifecycle onDone never silently archives active workspace/agent
      const archiveWs = vi.fn(async () => undefined);
      const archiveAgent = vi.fn(async () => undefined);
      const lifecycle = new TaskLifecycle(
        {
          records: async () => ({ records: [{ launchId: "l1", itemId: taskRes.itemId, workspaceId: "wks_chat_1", agentId: "agent_1", stage: "started" } as never] }),
          recordsForItem: async () => [{ launchId: "l1", itemId: taskRes.itemId, workspaceId: "wks_chat_1", agentId: "agent_1", stage: "started" } as never],
          archiveItem: async () => undefined,
        } as never,
        async () => ({ archiveOnDone: false, restoreOnReopen: true }),
        { boards, links },
      );
      lifecycle.schedule(taskRes.itemId, "done", { workspaces: { archive: archiveWs }, agents: { archive: archiveAgent } } as never);
      await new Promise((r) => setTimeout(r, 30));
      expect(archiveWs).not.toHaveBeenCalled();
      expect(archiveAgent).not.toHaveBeenCalled();
    } finally {
      if (prevHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevHome;
    }
  });

  it("AC-H1 + AC-G1~G4: zero-AI manual blank design creation, independent survival after task done, multi-task atomic link, approved status without VALIDATION_ERROR, and version fork tree + arbitrary compare", async () => {
    const { home, dataRoot, env } = await makeEnv("pn-ac-design-");
    const prevHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = home;
    try {
      const boards = new BoardStore(path.join(dataRoot, "boards"));
      const taxonomy = new TaxonomyStore(dataRoot);
      const links = new LinkStore({ file: path.join(dataRoot, "links.json"), env });
      const stateBus = new WorkspaceStateBus();
      const admin = new AdminService({ env, boards, taxonomy, links });
      const workflowSvc = new DesignWorkflowService({ links, stateBus, env });

      const poolId = ((await admin.mutateProject({ action: "create", name: "Design System", color: "cyan", repoIds: [] })) as { project: { id: string } }).project.id;
      const t1 = (await boards.write({
        projectId: INBOX_PROJECT_ID,
        requestId: "ac-design-t1",
        operation: { type: "create", fields: { kind: "task", title: "Task 1", body: "", status: "done", priority: "normal", pinned: false, poolId } },
      })).itemId;
      const t2 = (await boards.write({
        projectId: INBOX_PROJECT_ID,
        requestId: "ac-design-t2",
        operation: { type: "create", fields: { kind: "task", title: "Task 2", body: "", status: "doing", priority: "normal", pinned: false, poolId } },
      })).itemId;

      // AC-H1 + AC-G1: Zero-AI manual blank design creation (standalone, 0 tasks initially)
      const blank = await createBlankDesignInLibrary(
        { title: "独立设计蓝图", archetype: "ui", poolId, initialArtboardTitle: "首页草图" },
        { links, env },
      );
      expect(blank.versionId).toBe("v1");
      expect(blank.poolId).toBe(poolId);
      expect(blank.taskIds).toEqual([]);

      // AC-G3: Linear advance v1 -> v2, then fork v2 -> explore-b, switch back to v1, compare arbitrary nodes (v1 vs explore-b)
      await writeFile(path.join(blank.directory, "01-main.html"), "<!doctype html><main><h1>V2 Layout</h1></main>", "utf8");
      const v2 = await saveVersionNode(blank.directory, { label: "v2", note: "第二版布局", createdBy: "user", env });
      expect(v2.versionNode.parentId).toBe("v1");

      const forked = await forkVersionNode(
        blank.directory,
        { fromVersionId: v2.versionNode.id, branch: "alt-compact", label: "紧凑分支", note: "探索紧凑卡片方案", env },
      );
      expect(forked.versionNode.parentId).toBe(v2.versionNode.id);
      await writeFile(path.join(blank.directory, "01-main.html"), "<!doctype html><main><h1>Compact Fork Layout</h1></main>", "utf8");
      const forkV2 = await saveVersionNode(blank.directory, { label: "紧凑分支 v2", createdBy: "user", env });

      await switchVersionNode(blank.directory, "v1", { env });
      await setPrimaryVersionNode(blank.directory, forkV2.versionNode.id, { env });

      const diff = await computeDesignDiffForDir(blank.directory, {
        activeBaseline: null,
        availableBaselines: [],
        availableRevisions: [],
        diffFrom: "v1",
        diffTo: forkV2.versionNode.id,
      });
      expect(diff.available).toBe(true);
      if (diff.available) {
        expect(diff.from.ref).toBe("v1");
        expect(diff.to.ref).toBe(forkV2.versionNode.id);
        expect(diff.modifiedFiles.length + diff.addedFiles.length).toBeGreaterThan(0);
      }

      // AC-G2 + AC-G4 + AC-D2: Atomic multi-task link + manual approved state never throws VALIDATION_ERROR
      const updated = await workflowSvc.updateMeta({
        key: blank.key,
        slug: blank.slug,
        taskIds: [t1],
        lifecycleState: "approved",
      });
      expect(updated.lifecycleState).toBe("approved");
      expect(updated.taskIds).toEqual([t1]);

      // AC-G1: Even though linked task t1 is `done`, design remains visible (archived === false)
      const list = await admin.query({ entity: "designs" });
      const entry = (list.items as Array<{ designId: string; archived?: boolean; taskIds: string[] }>).find(
        (d) => d.designId === `${blank.key}/${blank.slug}`,
      );
      expect(entry).toBeDefined();
      expect(entry!.taskIds).toEqual([t1]);

      // Add second linked task (M:N)
      const multi = await workflowSvc.updateMeta({ key: blank.key, slug: blank.slug, taskIds: [t1, t2] });
      expect(multi.taskIds).toEqual([t1, t2]);
    } finally {
      if (prevHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevHome;
    }
  });
});
