import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { decisionEntityId, formatEntityUid } from "../shared/entity-graph-schema";
import { INBOX_PROJECT_ID } from "../shared/schema";
import { runDataDoctor } from "../server/doctor";
import { LinkStore } from "../server/links";
import { EntityNodeProjection } from "../server/projections/entity-node-projection";
import { PromptStore } from "../server/prompt-store";
import { WorkspaceStateBus } from "../server/state-bus";
import { BoardStore, pluginDataRoot } from "../server/store";
import { TaxonomyStore } from "../server/taxonomy";
import { closeUnifiedDb, openUnifiedDb, recordDomainEvent } from "../server/unified-db";

const cleanupDirs: string[] = [];

afterEach(async () => {
  closeUnifiedDb();
  await Promise.all(cleanupDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

async function createTempEnv() {
  const home = await mkdtemp(path.join(tmpdir(), "pn-v26-entity-"));
  cleanupDirs.push(home);
  const env = { ...process.env, PASEO_HOME: home };
  const dataRoot = pluginDataRoot(env);
  const designsRoot = path.join(dataRoot, "designs");
  await mkdir(designsRoot, { recursive: true });
  return { home, env, dataRoot, designsRoot };
}

async function seedDiskDesign(
  designsRoot: string,
  key: string,
  slug: string,
  opts: {
    title: string;
    description?: string;
    state?: "drafting" | "in_review" | "approved";
    decisions?: Array<{
      id: string;
      title: string;
      status: "open" | "resolved" | "converged" | "dropped";
      chosenOptionId?: string | null;
      actor?: "user" | "agent" | "reconciler";
      resolutionNote?: string;
      taskId?: string;
    }>;
  },
) {
  const dir = path.join(designsRoot, key, slug);
  await mkdir(dir, { recursive: true });
  await writeFile(
    path.join(dir, "design.json"),
    JSON.stringify({
      title: opts.title,
      description: opts.description ?? "Unified entity graph architecture blueprint",
      kind: "prototype",
      archetype: "spec",
      artboards: [{ id: "overview", title: "01 架构拓扑", file: "overview.html", width: 1440 }],
    }),
    "utf8",
  );
  await writeFile(path.join(dir, "overview.html"), "<!doctype html><title>Board</title><main>ok</main>", "utf8");
  const now = new Date().toISOString();
  await writeFile(
    path.join(dir, "workflow.json"),
    JSON.stringify({
      version: 1,
      state: opts.state ?? "approved",
      activeBaseline: "v1.0",
      workingVersion: "v1.1",
      userLockedState: opts.state === "approved",
      updatedAt: now,
      decisions: (opts.decisions ?? []).map(d => ({
        id: d.id,
        title: d.title,
        status: d.status,
        options: [
          { id: "opt-a", label: "保留物理分库 + EntityNode 投影", recommended: true },
          { id: "opt-b", label: "物理合表" },
        ],
        chosenOptionId: d.chosenOptionId ?? null,
        actor: d.actor ?? "user",
        resolutionNote: d.resolutionNote,
        createdAt: now,
        ...(d.status !== "open" ? { resolvedAt: now } : {}),
        ...(d.taskId ? { evidence: { taskId: d.taskId, note: "Verified in v0.26" } } : {}),
      })),
      baselines: [
        { version: "v1.0", approvedAt: now, commit: "28aeb1b", artboardIds: ["overview"] },
      ],
      versions: [
        { id: "ver-root", label: "v1.0", branch: "main", parentId: null, snapshotRef: "baselines/v1.0", fingerprint: "28aeb1b", approved: true, createdAt: now, createdBy: "user" },
        { id: "ver-branch", label: "v1.1-graph", branch: "graph-exp", parentId: "ver-root", snapshotRef: "versions/v1.1-graph", fingerprint: "abcdef1", approved: false, createdAt: now, createdBy: "agent" },
      ],
      currentVersionId: "ver-branch",
      primaryVersionId: "ver-root",
      pendingChanges: [],
    }),
    "utf8",
  );
  await writeFile(
    path.join(dir, "comments.json"),
    JSON.stringify({
      version: 1,
      nextNumber: 2,
      comments: [
        {
          id: "c-1001",
          number: 1,
          body: "移动端卡片触控热区需保持 >= 44px",
          anchor: {
            artboardId: "overview",
            path: "body > main:nth-of-type(1)",
            tag: "main",
            text: "ok",
            html: "<main>ok</main>",
            rect: { x: 0, y: 0, width: 390, height: 44 },
          },
          status: "pending",
          createdAt: Date.now(),
        },
      ],
    }),
    "utf8",
  );
}

describe("v0.26 EntityNodeProjection, FTS5 Search, Bidirectional Backlinks & Timeline", () => {
  it("indexes all 5 node kinds without merging physical storage, guarantees 100% backlink symmetry, and builds cross-tree graph & unified timeline", async () => {
    const { env, dataRoot, designsRoot } = await createTempEnv();
    const stateBus = new WorkspaceStateBus();
    const boards = new BoardStore(path.join(dataRoot, "boards"));
    const taxonomy = new TaxonomyStore(dataRoot);
    const links = new LinkStore({ env });
    const prompts = new PromptStore(dataRoot, boards);

    const nowIso = new Date().toISOString();
    const tax = await taxonomy.write(0, current => ({
      ...current,
      pools: [
        ...current.pools,
        { id: "pool:v26-core", name: "核心底座", color: "blue", order: 0, repoIds: [], createdAt: nowIso, updatedAt: nowIso },
      ],
    }));
    const poolId = tax.pools[0]!.id;

    // 1. Seed parent task + child subtask
    const parentWrite = await boards.write({
      projectId: INBOX_PROJECT_ID,
      requestId: "req-v26-parent-1",
      operation: {
        type: "create",
        fields: {
          kind: "task",
          title: "v0.26 统一实体投影与全局检索",
          body: "在不物理合表的前提下，通过 FTS5 构建 5 类节点统一投影",
          status: "doing",
          workType: "requirement",
          priority: "high",
          pinned: true,
          poolId,
          tags: ["v0.26", "fts5"],
          autoSummary: "完成 EntityNode 投影与双端图谱设计",
        },
      },
    });
    const parentId = parentWrite.itemId;

    const childWrite = await boards.write({
      projectId: INBOX_PROJECT_ID,
      requestId: "req-v26-child-1",
      operation: {
        type: "create",
        fields: {
          kind: "task",
          title: "子任务：跨树关系图谱与双向反链校验",
          body: "任务树、会话树与设计稿版本树三栏穿透联动",
          status: "todo",
          workType: "requirement",
          priority: "normal",
          pinned: false,
          parentId,
          poolId,
          tags: ["graph"],
        },
      },
    });
    const childId = childWrite.itemId;

    // 2. Seed PromptNode
    const promptWrite = await prompts.write({
      operation: {
        type: "create",
        fields: {
          title: "红蓝对抗独立审查剧本",
          body: "以零容忍标准审视 P0/P1 边界条件与包体预算",
          tags: ["audit", "red-team"],
          pinned: true,
        },
      },
    });
    const promptId = promptWrite.promptId;

    // 3. Seed SpaceNode + execution_runs + links
    const wsId = "wks_v26_demo_001";
    const db = openUnifiedDb(dataRoot, env);
    const now = new Date().toISOString();
    db.prepare(
      "INSERT INTO workspaces (workspace_id, space_key, title, pool_id, state, created_at, updated_at) VALUES (?, ?, ?, ?, 'active', ?, ?)",
    ).run(wsId, "space:v26", "v0.26 实时研发会话空间", poolId, now, now);
    db.prepare(
      "INSERT INTO task_summaries (id, task_id, workspace_id, agent_id, summary, branch, head_commit, source, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'agent', ?)",
    ).run("sum-1", parentId, wsId, "ag-01", "落地 EntityNode FTS5 索引并通过对账校验", "feat/v026", "abc1234", now);
    db.prepare(
      "INSERT INTO task_summaries (id, task_id, workspace_id, agent_id, summary, branch, head_commit, source, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'agent', ?)",
    ).run("sum-noise", parentId, wsId, "ag-01", "未见客观代码变更，已拦截自动完成", "feat/v026", "abc1234", now);
    recordDomainEvent(db, {
      eventType: "task.status.changed",
      aggregateType: "task",
      aggregateId: parentId,
      actor: "user",
      payload: { title: "用户手动锁定状态为进行中", previousStatus: "todo", nextStatus: "doing" },
      createdAt: now,
    });

    // 4. Seed Disk DesignNode + DecisionNode
    const designKey = "dsn-v26core";
    const designSlug = "unified-entity-roadmap";
    const designId = `${designKey}/${designSlug}`;
    await seedDiskDesign(designsRoot, designKey, designSlug, {
      title: "统一节点与图谱架构蓝图",
      state: "approved",
      decisions: [
        {
          id: "d-v1model1",
          title: "统一节点模型存储演进：投影视图 vs 物理合表",
          status: "resolved",
          chosenOptionId: "opt-a",
          actor: "user",
          resolutionNote: "保留 SQLite + 磁盘 designs/ 物理隔离，上层构建 EntityNode 投影",
          taskId: parentId,
        },
      ],
    });
    await links.link({ relation: "design_task", fromType: "design", fromId: designId, toType: "task", toId: parentId, role: "primary" });
    await links.bindDesignToSpace(designId, wsId);
    await links.link({ relation: "space_task", fromType: "space", fromId: wsId, toType: "task", toId: parentId });
    await links.link({ relation: "design_project", fromType: "design", fromId: designId, toType: "project", toId: poolId });

    const projection = new EntityNodeProjection({ env, dataRoot, designsRoot, stateBus });
    const synced = await projection.syncIndex({ force: true });
    expect(synced.indexed).toBe(6); // 2 tasks + 1 prompt + 1 space + 1 design + 1 decision

    // Search across all 5 kinds (FTS5 trigram + 2-char CJK + kind filter)
    const hitTask = await projection.search({ query: "统一实体投影" });
    expect(hitTask.items.some(n => n.uid === formatEntityUid("task", parentId))).toBe(true);
    expect(hitTask.tookMs).toBeLessThan(30);

    const hitDecision = await projection.search({ query: "物理合表", kinds: ["decision"] });
    const decUid = formatEntityUid("decision", decisionEntityId(designKey, designSlug, "d-v1model1"));
    expect(hitDecision.items.map(n => n.uid)).toContain(decUid);
    expect(hitDecision.items[0]?.meta.userLockedState).toBe(true);

    const hitPrompt = await projection.search({ query: "红蓝", kinds: ["prompt"] });
    expect(hitPrompt.items.map(n => n.uid)).toContain(formatEntityUid("prompt", promptId));

    const hitSpace = await projection.search({ query: "实时研发会话", kinds: ["space"] });
    expect(hitSpace.items.map(n => n.uid)).toContain(formatEntityUid("space", wsId));

    const hitDesign = await projection.search({ query: "图谱架构蓝图", kinds: ["design"] });
    expect(hitDesign.items.map(n => n.uid)).toContain(formatEntityUid("design", designId));

    // Bidirectional backlinks symmetry check (100% reconciliation)
    const reconcile = await projection.reconcileConsistency();
    expect(reconcile.ok).toBe(true);
    expect(reconcile.issues).toEqual([]);
    expect(reconcile.ftsCount).toBe(reconcile.metaCount);

    const taskUid = formatEntityUid("task", parentId);
    const designUid = formatEntityUid("design", designId);
    const spaceUid = formatEntityUid("space", wsId);
    const taskBacklinks = await projection.getBacklinks(taskUid);
    const designBacklinks = await projection.getBacklinks(designUid);
    expect(taskBacklinks.incoming.some(e => e.node.uid === designUid)).toBe(true);
    expect(taskBacklinks.incoming.some(e => e.node.uid === spaceUid)).toBe(true);
    expect(taskBacklinks.outgoing.some(e => e.node.uid === formatEntityUid("task", childId))).toBe(true);
    expect(designBacklinks.outgoing.some(e => e.node.uid === taskUid)).toBe(true);
    expect(designBacklinks.outgoing.some(e => e.node.uid === decUid)).toBe(true);

    // Cross-Tree Graph (Task Tree <-> Space Branches <-> Design Version Tree)
    const graph = await projection.getGraph({ focusUid: taskUid });
    expect(graph.trees.tasks.length).toBe(2);
    expect(graph.trees.tasks.find(t => t.node.uid === formatEntityUid("task", childId))?.depth).toBe(1);
    expect(graph.trees.spaces.some(s => s.node.uid === spaceUid && s.linkedTaskUids.includes(taskUid))).toBe(true);
    const gDesign = graph.trees.designs.find(d => d.node.uid === designUid);
    expect(gDesign?.versionCount).toBe(2);
    expect(gDesign?.branchCount).toBe(2);
    expect(gDesign?.decisions.some(d => d.uid === decUid)).toBe(true);

    // Unified Activity Timeline (noise filtered, locked decisions preserved)
    const timeline = await projection.getTimeline({ uid: taskUid });
    expect(timeline.items.some(ev => ev.source === "task_summary" && ev.title.includes("EntityNode FTS5"))).toBe(true);
    expect(timeline.items.some(ev => ev.title.includes("已拦截自动完成"))).toBe(false);
    expect(timeline.items.some(ev => ev.source === "design_decision" && ev.locked === true)).toBe(true);
    expect(timeline.items.some(ev => ev.source === "design_comment" && ev.title.includes("44px"))).toBe(true);

    // Data Doctor verifies entity-fts-index-parity passes cleanly
    const doctor = runDataDoctor(env);
    const ftsCheck = doctor.checks.find(c => c.id === "entity-fts-index-parity");
    expect(ftsCheck?.status).toBe("pass");
    expect(ftsCheck?.count).toBe(0);
  });

  it("meets the v0.26 FTS5 global search P95 < 30ms exit gate across 150+ multi-kind entities", async () => {
    const { env, dataRoot, designsRoot } = await createTempEnv();
    const boards = new BoardStore(path.join(dataRoot, "boards"));
    const prompts = new PromptStore(dataRoot, boards);

    for (let i = 0; i < 100; i += 1) {
      await boards.write({
        projectId: INBOX_PROJECT_ID,
        requestId: `bench-task-${i}`,
        operation: {
          type: "create",
          fields: {
            kind: "task",
            title: `任务 #${i}：${i % 2 === 0 ? "统一实体检索优化" : "跨树图谱联动渲染"} module-${i}`,
            body: `详细架构说明与性能验收指标 batch-${i % 10} sqlite fts5 trigram benchmark`,
            status: i % 3 === 0 ? "doing" : "todo",
            workType: "requirement",
            priority: i % 5 === 0 ? "high" : "normal",
            pinned: false,
            tags: [`batch-${i % 10}`, i % 2 === 0 ? "search" : "graph"],
          },
        },
      });
    }
    for (let i = 0; i < 30; i += 1) {
      await prompts.write({
        operation: {
          type: "create",
          fields: {
            title: `提示词模板 #${i}：架构与视觉评审清单`,
            body: `检查 390px 触控热区、FTS5 检索延迟与离线分享安全性 prompt-${i}`,
            tags: ["review", `tpl-${i % 5}`],
            pinned: false,
          },
        },
      });
    }
    for (let i = 0; i < 10; i += 1) {
      await seedDiskDesign(designsRoot, `dsn-bench${i}`, `roadmap-${i}`, {
        title: `设计方案 #${i}：图谱工作台交互原型`,
        decisions: [
          { id: `d-bench${String(i).padStart(3, "0")}`, title: `关键架构决策 #${i}：缓存与投影策略`, status: i % 2 === 0 ? "resolved" : "open" },
        ],
      });
    }

    const projection = new EntityNodeProjection({ env, dataRoot, designsRoot });
    const synced = await projection.syncIndex({ force: true });
    expect(synced.indexed).toBeGreaterThanOrEqual(150);

    const queries = [
      "统一实体检索",
      "跨树图谱",
      "trigram",
      "提示词",
      "关键架构决策",
      "module-42",
      "batch-2 search",
      "390px",
      "图谱",
      "roadmap",
    ];
    const latencies: number[] = [];
    for (let round = 0; round < 6; round += 1) {
      for (const q of queries) {
        const res = await projection.search({ query: q, limit: 30 });
        expect(res.items.length).toBeGreaterThan(0);
        latencies.push(res.tookMs);
      }
    }
    latencies.sort((a, b) => a - b);
    const p95 = latencies[Math.floor(latencies.length * 0.95)]!;
    expect(p95).toBeLessThan(30);
  });

  it("defends against NUL-byte FTS5 crashes, decision path traversal, timeline pool/space gaps, idea_origin->design links, and focus truncation (Red-Team P0/P1 regressions)", async () => {
    const { env, dataRoot, designsRoot } = await createTempEnv();
    const boards = new BoardStore(path.join(dataRoot, "boards"));
    const taxonomy = new TaxonomyStore(dataRoot);
    const links = new LinkStore({ env });

    const poolA = "pool:rt-a";
    const poolB = "pool:rt-b";
    await taxonomy.write(0, current => ({
      ...current,
      pools: [
        ...current.pools,
        { id: poolA, name: "Pool A", color: "blue", repoIds: [], order: 0, createdAt: "2026-06-01T00:00:00.000Z" },
        { id: poolB, name: "Pool B", color: "green", repoIds: [], order: 1, createdAt: "2026-06-01T00:00:00.000Z" },
      ],
    }));

    // Seed 130 tasks so task #128 lies beyond default maxNodes*0.5 (120) truncation window
    let focusedTaskId = "";
    for (let i = 0; i < 130; i += 1) {
      const created = await boards.write({
        projectId: i === 128 ? poolB : poolA,
        requestId: `rt-task-${i}`,
        operation: {
          type: "create",
          fields: {
            kind: "task",
            title: i === 128 ? "Focused Tail Task Élan" : `Bulk Task ${i}`,
            body: `Task body ${i}`,
            status: "todo",
            workType: "requirement",
            priority: "normal",
            pinned: false,
            poolId: i === 128 ? poolB : poolA,
            tags: [],
          },
        },
      });
      if (i === 128) focusedTaskId = created.item!.id;
    }

    const designKey = "dsn-rt0001";
    const designSlug = "rt-design";
    const designId = `${designKey}/${designSlug}`;
    await seedDiskDesign(designsRoot, designKey, designSlug, {
      title: "Red-Team Design",
      decisions: [{ id: "d-rt0001", title: "RT Decision", status: "resolved", actor: "user", chosenOptionId: "opt-a" }],
    });
    await links.link({ relation: "idea_origin", fromType: "idea", fromId: focusedTaskId, toType: "design", toId: designId });
    await links.link({ relation: "design_project", fromType: "design", fromId: designId, toType: "project", toId: poolB });
    await links.bindDesignToSpace(designId, "wks_rt_space");

    const db = openUnifiedDb(dataRoot, env);
    db.prepare("INSERT INTO workspaces (workspace_id, title, pool_id, state, created_at, updated_at) VALUES (?, ?, ?, 'active', ?, ?)").run(
      "wks_rt_space",
      "RT Space",
      poolB,
      "2026-06-01T00:00:00.000Z",
      "2026-06-01T00:00:00.000Z",
    );
    // Insert non-node domain event + task domain events in both pools
    db.prepare(
      "INSERT INTO domain_events (id, event_type, aggregate_type, aggregate_id, actor, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run("de-non-node", "project.updated", "project", poolA, "user", JSON.stringify({ title: "Should not appear as task" }), "2026-06-02T00:00:00.000Z");
    db.prepare(
      "INSERT INTO domain_events (id, event_type, aggregate_type, aggregate_id, actor, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run("de-pool-b", "task.updated", "task", focusedTaskId, "user", JSON.stringify({ title: "Pool B Event" }), "2026-06-02T01:00:00.000Z");

    const projection = new EntityNodeProjection({ env, dataRoot, designsRoot });
    await projection.syncIndex({ force: true });

    // P0-1: NUL byte & malformed FTS5 syntax must NOT crash
    const nulRes = await projection.search({ query: "Focused\u0000Tail" });
    expect(nulRes.items.some(n => n.id === focusedTaskId)).toBe(true);
    const quoteRes = await projection.search({ query: '"unterminated\u0000' });
    expect(Array.isArray(quoteRes.items)).toBe(true);

    // P2-1: Non-ASCII uppercase 2-char fallback matches "Élan"
    const accentRes = await projection.search({ query: "él" });
    expect(accentRes.items.some(n => n.id === focusedTaskId)).toBe(true);

    // P0-2: Path traversal in decision entity ID is rejected cleanly
    const traversalTimeline = await projection.getTimeline({ uid: "decision:../other/../../target#d-rt0001" });
    expect(traversalTimeline.items).toEqual([]);

    // P1-2: Timeline filters by poolId, omits non-node aggregateType rows, and includes space-linked designs
    const poolBTimeline = await projection.getTimeline({ poolId: poolB });
    expect(poolBTimeline.items.some(ev => ev.title === "Pool B Event")).toBe(true);
    expect(poolBTimeline.items.some(ev => ev.title === "Should not appear as task")).toBe(false);

    const spaceTimeline = await projection.getTimeline({ uid: formatEntityUid("space", "wks_rt_space") });
    expect(spaceTimeline.items.some(ev => ev.source === "design_decision" && ev.title === "RT Decision")).toBe(true);

    // P1-3: idea_origin -> design link is preserved in backlinks
    const designBacklinks = await projection.getBacklinks(formatEntityUid("design", designId));
    expect(designBacklinks.incoming.some(e => e.edge.relation === "idea_origin" && e.node.id === focusedTaskId)).toBe(true);

    // P1-4: Focused tail task #128 is prioritized and NOT truncated out of getGraph
    const focusedUid = formatEntityUid("task", focusedTaskId);
    const graph = await projection.getGraph({ focusUid: focusedUid, maxNodes: 80 });
    expect(graph.trees.tasks.some(t => t.node.uid === focusedUid)).toBe(true);
  });
});
