import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { designRef } from "../shared/links";
import { DesignStatusService } from "../server/design-status";
import { designLibraryRoot, readDesignMeta, updateDesignMeta } from "../server/design-library";
import { LinkStore } from "../server/links";
import { designCatalogProjection } from "../server/projections/design-catalog-projection";
import { closeUnifiedDb, openUnifiedDb } from "../server/unified-db";

const homes: string[] = [];
afterEach(async () => {
  closeUnifiedDb();
  await Promise.all(homes.splice(0).map(home => rm(home, { recursive: true, force: true })));
});

const itemId = "11111111-1111-4111-8111-111111111111";
const otherId = "22222222-2222-4222-8222-222222222222";
const key = `note-${itemId}`;

async function home(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "notes-design-"));
  homes.push(dir);
  return dir;
}

const manifest = {
  version: 1,
  title: "结算页改版",
  kind: "prototype",
  stages: [
    { id: "concept", title: "01 概念", kind: "concept", order: 0 },
    { id: "screens", title: "04 页面", kind: "screens", order: 1 },
  ],
  artboards: [
    { id: "home", title: "首页", file: "home.html", width: 1440, stageId: "concept" },
    { id: "flow", title: "流程", file: "flow.html", width: 1440, stageId: "screens" },
  ],
};

async function seedDesign(root: string): Promise<string> {
  const dir = join(root, key, "checkout");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "design.json"), JSON.stringify(manifest));
  await writeFile(join(dir, "home.html"), "<main>首页</main>");
  await writeFile(join(dir, "flow.html"), "<main>流程</main>");
  await writeFile(join(dir, "workflow.json"), JSON.stringify({
    version: 1,
    state: "revising",
    activeBaseline: "v1.0",
    workingVersion: "v1.1",
    pendingChanges: [{ artboardId: "flow", kind: "modified", summary: "补充异常分支" }],
    baselines: [{ version: "v1.0", commit: "abcdef123456", approvedAt: "2026-12-19T00:00:00.000Z", changes: [], syncedAgentIds: [] }],
    decisions: [{ id: "d-open002", title: "首屏默认落点", blocking: true, options: [], status: "open", createdAt: "2026-12-19T00:00:00.000Z" }],
    updatedAt: "2026-12-19T01:00:00.000Z",
  }));
  await writeFile(join(dir, "reports.json"), JSON.stringify({
    version: 1,
    reports: [{ id: "r-stat01", title: "调研", kind: "research", format: "markdown", file: "reports/r-stat01.md", createdBy: "agent", createdAt: "2026-12-19T00:00:00.000Z", updatedAt: "2026-12-19T00:00:00.000Z" }],
  }));
  await writeFile(join(dir, "comments.json"), JSON.stringify({
    version: 1, nextNumber: 2, comments: [
      { id: "c-aaaa11", number: 1, body: "待处理", anchor: { artboardId: "home", path: "body", tag: "body", text: "", html: "", rect: { x: 0, y: 0, width: 1, height: 1 } }, status: "pending", createdAt: 1 },
    ],
  }));
  return dir;
}

describe("design status", () => {
  it("answers null for every note when no design folder exists", async () => {
    const root = await home();
    expect(await new DesignStatusService({ root: () => root }).status([itemId, otherId])).toEqual({ [itemId]: null, [otherId]: null });
  });

  it("reads business state, stage artboards and reports straight from designs/note-<id>/", async () => {
    const root = await home();
    await seedDesign(root);
    const service = new DesignStatusService({
      root: () => root,
      noteLaunchRecords: async () => [{ itemId, agentId: "agent-dev", workflowStage: "implement", stage: "started", archivedAt: null }],
    });
    const status = await service.status([itemId, "tel-unknown"]);
    expect(status[itemId]).toMatchObject({
      branch: null,
      commit: expect.stringMatching(/^[0-9a-f]{12}$/),
      updatedAt: expect.any(String),
      key,
      slug: "checkout",
      title: "结算页改版",
      lifecycleState: "revising",
      activeBaseline: "v1.0",
      workingVersion: "v1.1",
      openDecisions: 1,
      openComments: 1,
      reportCount: 1,
      needsDevSync: true,
      stageArtboards: [
        { stageId: "concept", stageTitle: "01 概念", artboards: [{ id: "home", title: "首页" }] },
        { stageId: "screens", stageTitle: "04 页面", artboards: [{ id: "flow", title: "流程", changed: true }] },
      ],
      reports: [{ id: "r-stat01", title: "调研", kind: "research" }],
    });
    expect(status["tel-unknown"]).toBeNull();
  });

  it("lists every design under one note newest first while keeping top-level fields for the newest", async () => {
    const root = await home();
    const first = await seedDesign(root);
    const second = join(root, key, "second-design");
    await mkdir(second, { recursive: true });
    await writeFile(join(second, "design.json"), JSON.stringify({ ...manifest, title: "第二份设计" }));
    await writeFile(join(second, "home.html"), "<main>第二份</main>");
    const newer = new Date(Date.now() + 2_000);
    await utimes(join(second, "design.json"), newer, newer);
    const status = await new DesignStatusService({ root: () => root }).status([itemId]);
    const designs = status[itemId]!.designs ?? [];
    expect(designs.map(design => design.slug)).toEqual(["second-design", "checkout"]);
    expect(status[itemId]).toMatchObject({ slug: "second-design", title: "第二份设计" });
    expect(designs[1]).toMatchObject({ slug: "checkout", title: "结算页改版", stageArtboards: [{ stageId: "concept", artboards: [{ id: "home", title: "首页" }] }, { stageId: "screens", artboards: [{ id: "flow", title: "流程", changed: true }] }] });
    expect(first).toContain("checkout");
  });

  it("clears needsDevSync once the active implementation agent has synced the baseline", async () => {
    const root = await home();
    await seedDesign(root);
    const service = new DesignStatusService({
      root: () => root,
      noteLaunchRecords: async () => [{ itemId, agentId: "agent-dev", workflowStage: "implement", stage: "started", archivedAt: null }],
    });
    const dir = join(root, key, "checkout");
    await writeFile(join(dir, "workflow.json"), JSON.stringify({
      version: 1,
      state: "approved",
      activeBaseline: "v1.0",
      workingVersion: "v1.0",
      pendingChanges: [],
      baselines: [{ version: "v1.0", commit: "abcdef123456", approvedAt: "2026-12-19T00:00:00.000Z", changes: [], syncedAgentIds: ["agent-dev"] }],
      decisions: [],
      updatedAt: "2026-12-19T00:00:00.000Z",
    }));
    expect((await service.status([itemId]))[itemId]!.needsDevSync).toBe(false);
  });

  it("ignores implementation records whose agent no longer exists", async () => {
    const root = await home();
    await seedDesign(root);
    const service = new DesignStatusService({
      root: () => root,
      noteLaunchRecords: async () => [{ itemId, agentId: "agent-zombie", workflowStage: "implement", stage: "started", archivedAt: null }],
    });
    expect((await service.status([itemId], { activeAgentIds: new Set(["agent-other"]) }))[itemId]!.needsDevSync).toBe(false);
    expect((await service.status([itemId], { activeAgentIds: new Set(["agent-zombie"]) }))[itemId]!.needsDevSync).toBe(true);
  });

  it("follows entity_links (design_task) binding, rebinding, and unbinding as the single source of truth", async () => {
    const root = await home();
    const dsnKey = "dsn-rebind01";
    const dir = join(root, dsnKey, "checkout");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "design.json"), JSON.stringify(manifest));
    await writeFile(join(dir, "home.html"), "<main>首页</main>");
    await writeFile(join(dir, "flow.html"), "<main>流程</main>");
    const previous = process.env.PASEO_HOME;
    process.env.PASEO_HOME = root;
    try {
      const env = { PASEO_HOME: root };
      const links = new LinkStore({ env });
      const service = new DesignStatusService({ root: () => root, links });
      const ref = designRef(dsnKey, "checkout");

      // Legacy updateDesignMeta ignores noteId and never writes design_records.note_id.
      await updateDesignMeta(dsnKey, "checkout", { noteId: itemId }, env);
      expect((await readDesignMeta(env))[ref]?.noteId).toBeUndefined();
      expect(await service.status([itemId, otherId])).toEqual({ [itemId]: null, [otherId]: null });

      // Even if a raw legacy design_records.note_id column is populated directly in SQLite, both readDesignMeta and DesignStatusService ignore it.
      const db = openUnifiedDb(join(root, "plugin-data", "paseo-project-notes"), env);
      db.prepare("UPDATE design_records SET note_id = ? WHERE id = ?").run(itemId, ref);
      expect((await readDesignMeta(env))[ref]?.noteId).toBeUndefined();
      expect(await service.status([itemId, otherId])).toEqual({ [itemId]: null, [otherId]: null });

      // Binding via entity_links (`design_task`) attaches the design to itemId.
      await links.setDesignTasks(ref, [itemId], "primary");
      const bound = await service.status([itemId, otherId]);
      expect(bound[itemId]).toMatchObject({ key: dsnKey, slug: "checkout" });
      expect(bound[otherId]).toBeNull();

      // Rebinding via entity_links moves ownership cleanly to otherId.
      await links.setDesignTasks(ref, [otherId], "primary");
      const rebound = await service.status([itemId, otherId]);
      expect(rebound[itemId]).toBeNull();
      expect(rebound[otherId]).toMatchObject({ key: dsnKey, slug: "checkout" });

      // Unbinding via entity_links detaches from all tasks.
      await links.setDesignTasks(ref, [], "primary");
      const unbound = await service.status([itemId, otherId]);
      expect(unbound[itemId]).toBeNull();
      expect(unbound[otherId]).toBeNull();
    } finally {
      closeUnifiedDb();
      if (previous === undefined) delete process.env.PASEO_HOME; else process.env.PASEO_HOME = previous;
    }
  });

  it("does not count a manually bound conversation as a development page needing sync", async () => {
    const root = await home();
    await seedDesign(root);
    const service = new DesignStatusService({
      root: () => root,
      noteLaunchRecords: async () => [
        { itemId, agentId: "agent-bound", workflowStage: "implement", stage: "started", archivedAt: null, bound: true },
        { itemId, agentId: "agent-design", workflowStage: "design", stage: "started", archivedAt: null },
      ],
    });
    expect((await service.status([itemId]))[itemId]!.needsDevSync).toBe(false);
  });

  it("resolves the default library from PASEO_HOME", async () => {
    const root = await home();
    const designsRoot = designLibraryRoot({ PASEO_HOME: root });
    await mkdir(join(designsRoot, key, "checkout"), { recursive: true });
    await writeFile(join(designsRoot, key, "checkout", "design.json"), JSON.stringify(manifest));
    const previous = process.env.PASEO_HOME;
    process.env.PASEO_HOME = root;
    try {
      const status = await new DesignStatusService().status([itemId]);
      expect(status[itemId]).toMatchObject({ key, slug: "checkout", title: "结算页改版" });
    } finally {
      if (previous === undefined) delete process.env.PASEO_HOME; else process.env.PASEO_HOME = previous;
    }
  });

  it("[Perf #2] shares single-pass manifest/state cache across DesignStatusService and DesignCatalogProjection and refreshes on disk updates", async () => {
    const root = await home();
    const dir = await seedDesign(root);
    const service = new DesignStatusService({ root: () => root });

    const beforeStatus = await service.status([itemId]);
    expect(beforeStatus[itemId]).toMatchObject({
      title: "结算页改版",
      stageArtboards: [
        { stageId: "concept", stageTitle: "01 概念", artboards: [{ id: "home", title: "首页" }] },
        { stageId: "screens", stageTitle: "04 页面", artboards: [{ id: "flow", title: "流程", changed: true }] },
      ],
    });
    const beforeCatalog = await designCatalogProjection.query({ root, keys: [key] });
    expect(beforeCatalog.items[0]).toMatchObject({
      title: "结算页改版",
      openDecisions: 1,
      openComments: 1,
      reportCount: 1,
    });

    // Mutate design.json on disk and advance mtime: both DesignStatusService and DesignCatalogProjection reflect updates immediately.
    const updatedManifest = {
      ...manifest,
      title: "结算页改版 v2",
      stages: [
        { id: "concept", title: "01 新概念", kind: "concept", order: 0 },
        { id: "screens", title: "04 核心页面", kind: "screens", order: 1 },
      ],
    };
    const manifestPath = join(dir, "design.json");
    await writeFile(manifestPath, JSON.stringify(updatedManifest));
    const future = new Date(Date.now() + 5_000);
    await utimes(manifestPath, future, future);

    const afterStatus = await service.status([itemId]);
    expect(afterStatus[itemId]).toMatchObject({
      title: "结算页改版 v2",
      stageArtboards: [
        { stageId: "concept", stageTitle: "01 新概念", artboards: [{ id: "home", title: "首页" }] },
        { stageId: "screens", stageTitle: "04 核心页面", artboards: [{ id: "flow", title: "流程", changed: true }] },
      ],
    });
    const afterCatalog = await designCatalogProjection.query({ root, keys: [key] });
    expect(afterCatalog.items[0]?.title).toBe("结算页改版 v2");

    // statusForWorkspace also operates via the single-pass bundle loader cleanly.
    const wsStatus = await service.statusForWorkspace("wks_unused", key);
    expect(wsStatus).toMatchObject({
      count: 1,
      totalOpenDecisions: 1,
      design: { key, slug: "checkout", title: "结算页改版 v2", openDecisions: 1, openComments: 1 },
    });
  });
});
