import { mkdtempSync, rmSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AdminService } from "../server/admin-service";
import { LinkStore } from "../server/links";
import { EntityNodeProjection } from "../server/projections/entity-node-projection";
import { PortfolioViewsService } from "../server/projections/portfolio-views";
import { BoardStore } from "../server/store";
import { TaxonomyStore } from "../server/taxonomy";
import { closeUnifiedDb, openUnifiedDb } from "../server/unified-db";

const dirs: string[] = [];

function makeSandbox() {
  const dir = mkdtempSync(path.join(tmpdir(), "pn-v1-portfolio-"));
  dirs.push(dir);
  const env = { ...process.env, PASEO_HOME: dir };
  const dataRoot = path.join(dir, "plugin-data", "paseo-project-notes");
  const boardsDir = path.join(dataRoot, "boards");
  const designsRoot = path.join(dataRoot, "designs");
  const boards = new BoardStore(boardsDir);
  const taxonomy = new TaxonomyStore(dataRoot);
  const links = new LinkStore({ env });
  const service = new AdminService({ env, boards, taxonomy, links });
  const projection = new EntityNodeProjection({ dataRoot, designsRoot, env });
  const portfolioViews = new PortfolioViewsService({ entityNodeProjection: projection, dataRoot, designsRoot, env });
  return { dir, env, dataRoot, designsRoot, boards, taxonomy, links, service, projection, portfolioViews };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    const dbFile = path.join(dir, "plugin-data", "paseo-project-notes", "boards", "boards.sqlite");
    closeUnifiedDb(dbFile);
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("v1.0 Saved Views & Portfolio Rollup", () => {
  it("supports custom Saved Views CRUD and enforces built-in immutability", async () => {
    const { portfolioViews } = makeSandbox();
    const initial = portfolioViews.listViews();
    expect(initial.some(v => v.id === "builtin-blocking-decisions" && v.builtin)).toBe(true);

    const saved = await portfolioViews.saveView({
      name: "后端核心任务看板",
      layout: "board",
      filters: { kinds: ["task", "design"], statuses: ["doing", "in_review"] },
      pinned: true,
    });
    expect(saved.id).toMatch(/^view-/);
    expect(saved.layout).toBe("board");
    expect(saved.pinned).toBe(true);

    const updated = await portfolioViews.saveView({
      id: saved.id,
      name: "后端任务与架构树",
      layout: "tree",
      filters: { kinds: ["task"], tags: ["backend"] },
      pinned: false,
    });
    expect(updated.id).toBe(saved.id);
    expect(updated.name).toBe("后端任务与架构树");
    expect(updated.layout).toBe("tree");

    await expect(
      portfolioViews.saveView({ id: "builtin-blocking-decisions", name: "Hack", layout: "list", filters: {} }),
    ).rejects.toThrow(/Built-in views/);
    await expect(portfolioViews.deleteView("builtin-blocking-decisions")).rejects.toThrow(/Built-in views/);

    const deleted = await portfolioViews.deleteView(saved.id);
    expect(deleted).toBe(true);
    expect(portfolioViews.listViews().some(v => v.id === saved.id)).toBe(false);
  });

  it("queries isomorphic nodes across list, tree, board, and canvas layouts", async () => {
    const { service, portfolioViews } = makeSandbox();
    const proj = await service.mutateProject({ action: "create", name: "Core Platform", color: "blue" }) as { project: { id: string } };
    const poolId = proj.project.id;

    const parent = await service.mutateTask({
      action: "create",
      title: "v1.0 统一工作台",
      projectId: poolId,
      status: "doing",
      tags: ["v1"],
      children: [{ title: "子任务：视图查询", status: "todo", tags: ["v1"] }],
    });
    const design = await service.createDesign({
      slug: "workbench-spec",
      title: "工作台技术规格",
      archetype: "spec",
      projectId: poolId,
      taskIds: [parent.task!.id],
      artboards: [{ id: "spec", title: "规格页", width: 1440 }],
    });
    expect(design.designId).toBeTruthy();

    const treeRes = await portfolioViews.queryView({
      layout: "tree",
      filters: { kinds: ["task"], poolIds: [poolId] },
    });
    expect(treeRes.layout).toBe("tree");
    expect(treeRes.total).toBe(2);
    expect(treeRes.tree.some(t => t.depth === 0 && t.node.id === parent.task!.id)).toBe(true);
    expect(treeRes.tree.some(t => t.depth === 1 && t.parentUid === `task:${parent.task!.id}`)).toBe(true);

    const canvasRes = await portfolioViews.queryView({
      layout: "canvas",
      filters: { kinds: ["task", "design"], poolIds: [poolId] },
    });
    expect(canvasRes.edges.some(e => e.relation === "design_task")).toBe(true);
    expect(canvasRes.lanes.length).toBeGreaterThan(0);

    const tagFiltered = await portfolioViews.queryView({
      layout: "list",
      filters: { tags: ["v1"], query: "工作台" },
    });
    expect(tagFiltered.items.some(n => n.id === parent.task!.id)).toBe(true);
  });

  it("aggregates multi-project Portfolio Rollup health, blocking decisions, and verifiable evidence accurately", async () => {
    const { service, portfolioViews, dataRoot, env } = makeSandbox();
    const blockedPool = (await service.mutateProject({ action: "create", name: "Checkout", color: "rose" }) as { project: { id: string } }).project.id;
    const healthyPool = (await service.mutateProject({ action: "create", name: "Docs", color: "green" }) as { project: { id: string } }).project.id;

    // Blocked project: 1 done task with verified snapshot, 1 overdue doing task, 1 design with blocking open decision & attached report
    await service.mutateTask({
      action: "create",
      title: "完成支付网关验收",
      projectId: blockedPool,
      status: "done",
      snapshot: { headCommit: "abc1234", verified: "120 tests green" },
    });
    await service.mutateTask({
      action: "create",
      title: "修复幂等锁超时",
      projectId: blockedPool,
      status: "doing",
      due: "2020-01-01",
    });

    const d1 = await service.createDesign({
      slug: "checkout-v1",
      title: "支付链路方案",
      archetype: "spec",
      projectId: blockedPool,
      artboards: [{ id: "overview", title: "总览", width: 1440 }],
    });
    await service.mutateDesign({
      op: "add_decision",
      designId: d1.designId,
      id: "d-lockmode",
      title: "分布式锁选型",
      blocking: true,
      options: [{ id: "redis", label: "Redis Redlock", recommended: true }, { id: "db", label: "SQLite WAL" }],
    });
    await service.mutateDesign({
      op: "add_report",
      designId: d1.designId,
      id: "r-bench-01",
      title: "压测验收报告",
      kind: "verify",
      format: "markdown",
      content: "# OK\nPassed",
    });

    // Healthy project: 1 done task
    await service.mutateTask({
      action: "create",
      title: "文档目录整理",
      projectId: healthyPool,
      status: "done",
    });

    // Ensure workspace table exists cleanly for activeSpaceCount scan
    const db = openUnifiedDb(dataRoot, env);
    db.prepare(
      "INSERT OR REPLACE INTO workspaces (workspace_id, title, pool_id, state, created_at, updated_at) VALUES (?, ?, ?, 'active', ?, ?)",
    ).run("wks_checkout_1", "Checkout Space", blockedPool, "2027-01-01T00:00:00.000Z", "2027-01-01T00:00:00.000Z");

    // Create a harmless extra folder to ensure non-design dirs are ignored
    await mkdir(path.join(dataRoot, "designs", "empty-dir"), { recursive: true });
    await writeFile(path.join(dataRoot, "designs", "empty-dir", "note.txt"), "x", "utf8");

    const rollup = await portfolioViews.buildPortfolioRollup();
    expect(rollup.summary.totalProjects).toBe(2);
    expect(rollup.summary.blockedProjects).toBe(1);
    expect(rollup.summary.healthyProjects).toBe(1);
    expect(rollup.summary.totalBlockingDecisions).toBe(1);
    expect(rollup.summary.totalEvidence).toBeGreaterThanOrEqual(2);

    const checkout = rollup.projects.find(p => p.poolId === blockedPool)!;
    expect(checkout.health).toBe("blocked");
    expect(checkout.activeSpaceCount).toBe(1);
    expect(checkout.taskCounts.done).toBe(1);
    expect(checkout.taskCounts.doing).toBe(1);
    expect(checkout.taskCounts.overdue).toBe(1);
    expect(checkout.taskCounts.completionRate).toBe(50);
    expect(checkout.blockingDecisions).toHaveLength(1);
    expect(checkout.blockingDecisions[0]!.decisionId).toBe("d-lockmode");
    expect(checkout.latestEvidence.some(e => e.kind === "report")).toBe(true);
    expect(checkout.latestEvidence.some(e => e.kind === "snapshot" && e.ref === "abc1234")).toBe(true);

    const docs = rollup.projects.find(p => p.poolId === healthyPool)!;
    expect(docs.health).toBe("healthy");
    expect(docs.taskCounts.completionRate).toBe(100);

    // P2-3 Red-Team regression: updating a pinned saved view without passing `pinned` must keep `pinned: true`.
    const pinnedView = await portfolioViews.saveView({
      name: "置顶阻塞视图",
      layout: "board",
      filters: { kinds: ["task"] },
      pinned: true,
    });
    expect(pinnedView.pinned).toBe(true);
    const updatedPinned = await portfolioViews.saveView({
      id: pinnedView.id,
      name: "置顶阻塞视图-已改名",
      layout: "list",
      filters: { kinds: ["task", "decision"] },
    });
    expect(updatedPinned.pinned).toBe(true);
  });
});
