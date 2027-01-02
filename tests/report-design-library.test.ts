import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { designRef } from "../shared/links";
import {
  DesignLibrary,
  cleanDesign,
  cleanDesignTrash,
  createLibraryDesign,
  fingerprintDesignDir,
  listDesigns,
  listDesignsForKeys,
  listDesignTrash,
  readDesignFolders,
  readDesignMeta,
  renameLibraryDesign,
  restoreDesignSnapshot,
  setLibraryDesignState,
  snapshotDesign,
  updateDesignFolder,
  updateDesignKeyMeta,
  updateDesignMeta,
} from "../server/design-library";
import { AdminService } from "../server/admin-service";
import { checkPoolDeletable, cleanupDeletedPoolData } from "../server/admin/board-ops";
import { buildDesignLibraryView } from "../server/design-library-view";
import { approveDesign, readWorkflow } from "../server/canvas/workflow-store";
import { LinkStore } from "../server/links";
import { buildExport } from "../server/report";
import { BoardStore } from "../server/store";
import { TaxonomyStore } from "../server/taxonomy";
import { closeUnifiedDb, openUnifiedDb } from "../server/unified-db";

const directories: string[] = [];

afterEach(async () => {
  closeUnifiedDb();
  await Promise.all(directories.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

async function designFixture() {
  const root = await mkdtemp(path.join(tmpdir(), "pn-design-library-"));
  directories.push(root);
  const source = path.join(root, "source", "login-redesign");
  await mkdir(path.join(source, "references"), { recursive: true });
  await mkdir(path.join(source, ".git"), { recursive: true });
  await writeFile(path.join(source, "design.json"), JSON.stringify({
    version: 1,
    title: "登录改造",
    kind: "wireframe",
    artboards: [{ id: "a1", title: "首页", file: "a1.html", width: 1440, group: "入口" }],
  }), "utf8");
  await writeFile(path.join(source, "a1.html"), "<!doctype html><h1>首页</h1><script>window.ready = true;</script>", "utf8");
  await writeFile(path.join(source, "design.css"), "body { margin: 0; }", "utf8");
  await writeFile(path.join(source, "references", "logo.svg"), "<svg></svg>", "utf8");
  await writeFile(path.join(source, ".git", "config"), "[core]\n", "utf8");
  await writeFile(path.join(source, ".secret"), "must not be copied", "utf8");
  let tick = 0;
  const library = new DesignLibrary(path.join(root, "designs"), {
    now: () => new Date(Date.UTC(2026, 0, 2, 3, 4, 5 + tick++)),
  });
  return { root, source, library };
}

describe("DesignLibrary", () => {
  it("keeps one folder per design with its grouped artboards and reads them by design slug", async () => {
    const { root, source, library } = await designFixture();
    await writeFile(path.join(source, "design.json"), JSON.stringify({
      version: 1, title: "投放系统 · 两块结构", kind: "prototype",
      artboards: [
        { id: "overview", title: "0 · 总览", file: "a1.html", width: 1440, group: "00 总览" },
        { id: "rule-list", title: "1 · 投放规则", file: "b2.html", width: 1440, group: "01 规则" },
      ],
    }), "utf8");
    await writeFile(path.join(source, "b2.html"), "<!doctype html><h1>规则</h1>", "utf8");
    await library.snapshotDesign({ key: "note-item-1", slug: "delivery-system", sourceDir: source, title: "投放系统 · 两块结构" });
    const entries = await library.listDesigns();
    expect(entries.map(entry => `${entry.key}/${entry.slug}`)).toEqual(["note-item-1/delivery-system"]);
    const manifest = JSON.parse(await readFile(path.join(root, "designs", "note-item-1", "delivery-system", "design.json"), "utf8"));
    expect(manifest.artboards).toHaveLength(2);
    expect(manifest.artboards[1]).toMatchObject({ file: "b2.html", group: "01 规则" });
  });

  it("copies an external design into the flat library and returns a stable 12-hex content fingerprint", async () => {
    const { source, library } = await designFixture();
    const result = await library.snapshotDesign({ key: "note-item-1", slug: "login", sourceDir: source, title: "登录改造" });
    expect(result.key).toBe("note-item-1");
    expect(result.slug).toBe("login");
    expect(result.dir).toBe("note-item-1/login");
    expect(result.previous).toBeNull();
    expect(result.snapshotCreated).toBe(true);
    expect(result.commit).toMatch(/^[0-9a-f]{12}$/);
    expect(result.files).toEqual(expect.arrayContaining(["design.json", "a1.html", "design.css", "references/logo.svg"]));
    expect(result.files).not.toContain(".git/config");
    expect(result.files).not.toContain(".secret");

    const target = path.join(library.root, "note-item-1", "login");
    expect(await readFile(path.join(target, "a1.html"), "utf8")).toContain("window.ready = true");
    await expect(stat(path.join(target, ".secret"))).rejects.toThrow();
    await expect(stat(path.join(target, ".git"))).rejects.toThrow();
    await expect(stat(path.join(library.root, ".git"))).rejects.toThrow();

    // Same content → same fingerprint, independent of when it is snapshotted.
    const again = await library.snapshotDesign({ key: "note-item-1", slug: "login", sourceDir: source, title: "登录改造" });
    expect(again.commit).toBe(result.commit);
  });

  it("updates the fingerprint and keeps the previous one when the source content changes", async () => {
    const { source, library } = await designFixture();
    const first = await library.snapshotDesign({ key: "note-item-2", slug: "login", sourceDir: source, title: "第一次" });
    await writeFile(path.join(source, "a1.html"), "<!doctype html><h1>第二版</h1>", "utf8");
    const second = await library.snapshotDesign({ key: "note-item-2", slug: "login", sourceDir: source, title: "第二次" });
    expect(second.commit).not.toBe(first.commit);
    expect(second.previous).toBe(first.commit);
    expect(second.commit).toMatch(/^[0-9a-f]{12}$/);
    expect(await readFile(path.join(library.root, "note-item-2", "login", "a1.html"), "utf8")).toContain("第二版");
  });

  it("stores baselines under baselines/<version>/ and restores working files while keeping live metadata", async () => {
    const { source, library } = await designFixture();
    const root = await mkdtemp(path.join(tmpdir(), "pn-baselines-"));
    directories.push(root);
    const env = { PASEO_HOME: root };
    const created = await snapshotDesign({ key: "note-item-5", slug: "login", sourceDir: source, title: "登录改造" }, { env });
    const target = path.join(root, "plugin-data", "paseo-project-notes", "designs", "note-item-5", "login");
    expect(created.commit).toMatch(/^[0-9a-f]{12}$/);

    const baseline = await snapshotDesign({ key: "note-item-5", slug: "login", sourceDir: target, version: "v1.0" }, { env });
    expect(baseline.commit).toBe(created.commit);
    expect(baseline.previous).toBeNull();
    expect(await readFile(path.join(target, "baselines", "v1.0", "a1.html"), "utf8")).toContain("首页");
    await expect(stat(path.join(target, "baselines", "v1.0", "baselines"))).rejects.toThrow();

    await writeFile(path.join(target, "a1.html"), "<!doctype html><h1>改坏了</h1>", "utf8");
    await writeFile(path.join(target, "workflow.json"), JSON.stringify({ version: 1, state: "revising" }));
    await writeFile(path.join(target, "comments.json"), JSON.stringify({ version: 1, nextNumber: 1, comments: [] }));
    await mkdir(path.join(target, "reports"), { recursive: true });
    await writeFile(path.join(target, "reports", "r-keep01.md"), "# 保留");
    await writeFile(path.join(target, "reports.json"), JSON.stringify({ version: 1, reports: [] }));

    const restored = await restoreDesignSnapshot({ key: "note-item-5", slug: "login", version: "v1.0", targetDir: target }, { root: path.join(root, "plugin-data", "paseo-project-notes", "designs") });
    expect(restored.files).toContain("a1.html");
    expect(await readFile(path.join(target, "a1.html"), "utf8")).toContain("首页");
    expect(JSON.parse(await readFile(path.join(target, "workflow.json"), "utf8"))).toMatchObject({ state: "revising" });
    expect(await readFile(path.join(target, "reports", "r-keep01.md"), "utf8")).toBe("# 保留");
    expect(await readFile(path.join(target, "baselines", "v1.0", "a1.html"), "utf8")).toContain("首页");
    void library;
  });

  it("lists designs with their latest fingerprint and survives the source folder being archived or deleted", async () => {
    const { root, source, library } = await designFixture();
    const first = await library.snapshotDesign({ key: "note-item-3", slug: "login", sourceDir: source, title: "登录改造" });
    await rm(path.join(root, "source"), { recursive: true, force: true });
    const list = await library.listDesigns();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      key: "note-item-3",
      slug: "login",
      title: "登录改造",
      dir: "note-item-3/login",
      lastCommit: first.commit,
    });
    expect(list[0]?.lastCommitAt).toBeTruthy();
    expect(list[0]?.updatedAt).toBeTruthy();

    const cleaned = await library.cleanDesign("note-item-3", "login");
    expect(cleaned.removed).toEqual(["note-item-3/login"]);
    expect(cleaned.commit).toBeNull();
    expect(await library.listDesigns()).toEqual([]);
  });

  it("removes a whole key group only when cleanDesign is called explicitly", async () => {
    const { source, library } = await designFixture();
    await library.snapshotDesign({ key: "note-item-4", slug: "one", sourceDir: source, title: "一" });
    await library.snapshotDesign({ key: "note-item-4", slug: "two", sourceDir: source, title: "二" });
    expect((await library.listDesigns()).map(entry => entry.slug).sort()).toEqual(["one", "two"]);
    await library.cleanDesign("note-item-4", "one");
    expect((await library.listDesigns()).map(entry => entry.slug)).toEqual(["two"]);
    const cleaned = await library.cleanDesign("note-item-4");
    expect(cleaned.removed).toContain("note-item-4");
    expect(await library.listDesigns()).toEqual([]);
  });

  it("rejects path traversal in key, slug and baseline version", async () => {
    const { root, source, library } = await designFixture();
    await expect(library.snapshotDesign({ key: "../evil", slug: "login", sourceDir: source })).rejects.toThrow(/非法的设计库 key/);
    await expect(library.snapshotDesign({ key: "note-1", slug: "../../evil", sourceDir: source })).rejects.toThrow(/非法的设计 slug/);
    await expect(library.snapshotDesign({ key: "note-1", slug: "a/b", sourceDir: source })).rejects.toThrow(/非法的设计 slug/);
    await expect(library.cleanDesign("../evil")).rejects.toThrow(/非法的设计库 key/);
    await expect(stat(path.join(root, "evil"))).rejects.toThrow();
    await expect(stat(path.join(root, "designs", "evil"))).rejects.toThrow();
    const target = path.join(root, "designs", "note-1", "login");
    await mkdir(target, { recursive: true });
    await expect(library.snapshotDesign({ key: "note-1", slug: "login", sourceDir: target, version: "../../etc" })).rejects.toThrow();
    await expect(restoreDesignSnapshot({ key: "note-1", slug: "login", version: "../../etc", targetDir: target })).rejects.toThrow();
  });

  it("renames folders and designs, and creates a new design under a unified library folder", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "pn-design-folders-"));
    directories.push(root);
    const env = { PASEO_HOME: root };
    const meta = await updateDesignFolder("ws-622f6d5cd2b0", { title: "项目插件", note: "V3 定稿" }, env);
    expect(meta.title).toBe("项目插件");
    expect((await readDesignFolders(env))["ws-622f6d5cd2b0"]).toMatchObject({ title: "项目插件", note: "V3 定稿" });

    const created = await createLibraryDesign("ws-622f6d5cd2b0", "新设计稿", env);
    const dir = path.join(root, "plugin-data", "paseo-project-notes", "designs", created.key, created.slug);
    const manifest = JSON.parse(await readFile(path.join(dir, "design.json"), "utf8"));
    expect(manifest.title).toBe("新设计稿");
    expect(manifest.stages).toEqual([{ id: "initial", title: "初始", kind: "custom", order: 1 }]);
    expect(manifest.artboards).toEqual([{ id: "starter", title: "空白画板", file: "index.html", width: 390, height: 844, group: "初始", stageId: "initial", layout: "fixed", viewport: "mobile" }]);
    const starterHtml = await readFile(path.join(dir, "index.html"), "utf8");
    expect(starterHtml).toContain('data-dc-starter="true"');
    expect(starterHtml).toContain("已创建空白设计画板");
    expect(starterHtml).not.toContain("Ask the agent to draft the first screen");
    await renameLibraryDesign(created.key, created.slug, "改名后的设计稿", env);
    expect(JSON.parse(await readFile(path.join(dir, "design.json"), "utf8")).title).toBe("改名后的设计稿");
    expect(JSON.parse(await readFile(path.join(dir, "design.json"), "utf8")).artboards).toHaveLength(1);
    expect((await listDesigns({ env })).map(item => `${item.key}/${item.slug}`)).toContain(`${created.key}/${created.slug}`);

    const cleaned = await cleanDesign(created.key, created.slug, { env });
    expect(cleaned.removed).toEqual([`${created.key}/${created.slug}`]);
    expect(await stat(dir).catch(() => null)).toBeNull();
  });

  it("derives one-line summaries in goal/summary/description/stage priority with clean artboard titles", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "pn-design-summary-"));
    directories.push(root);
    const previous = process.env.PASEO_HOME;
    process.env.PASEO_HOME = root;
    try {
      const designs = path.join(root, "plugin-data", "paseo-project-notes", "designs");
      const writeDesign = async (key: string, slug: string, manifest: Record<string, unknown>) => {
        const dir = path.join(designs, key, slug);
        await mkdir(dir, { recursive: true });
        await writeFile(path.join(dir, "design.json"), JSON.stringify(manifest), "utf8");
      };
      await writeDesign("note-1", "goal", { version: 1, title: "目标优先", kind: "prototype", overview: { goal: "目标一句话\n第二行", summary: "备用总结" }, description: "描述", stages: [{ id: "s", title: "阶段", summary: "阶段总结" }], artboards: [{ id: "a", title: "画板一", file: "a.html" }, { id: "b", title: "画板二", file: "b.html" }] });
      await writeDesign("note-2", "summary", { version: 1, title: "总结优先", kind: "prototype", overview: { summary: "总结一句话" }, description: "描述", stages: [{ summary: "阶段总结" }], artboards: [{ id: "a", title: "画板", file: "a.html" }] });
      await writeDesign("note-3", "desc", { version: 1, title: "描述优先", kind: "prototype", description: "描述一句话", stages: [{ summary: "阶段总结" }], artboards: [{ id: "a", title: "画板", file: "a.html" }] });
      await writeDesign("note-4", "stage", { version: 1, title: "阶段优先", kind: "prototype", stages: [{ summary: "阶段总结" }], artboards: [{ id: "a", title: "画板", file: "a.html" }] });
      const view = await buildDesignLibraryView({ readBoards: async () => [], readLaunchRecords: async () => ({ records: [] }) });
      const bySlug = new Map(view.designs.map(design => [design.slug, design]));
      expect(bySlug.get("goal")).toMatchObject({ summary: "目标一句话 第二行", artboards: ["画板一", "画板二"], artboardCount: 2 });
      expect(bySlug.get("summary")?.summary).toBe("总结一句话");
      expect(bySlug.get("desc")?.summary).toBe("描述一句话");
      expect(bySlug.get("stage")?.summary).toBe("阶段总结");
    } finally {
      if (previous === undefined) delete process.env.PASEO_HOME; else process.env.PASEO_HOME = previous;
    }
  });

  it("persists local UI overrides in design_records and canonical ownership edges in entity_links", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "pn-design-meta-"));
    directories.push(root);
    const env = { PASEO_HOME: root };
    const links = new LinkStore({ env });
    const ref = designRef("dsn-meta001", "login");

    expect(await readDesignMeta(env)).toEqual({});
    // `design_records` stores only local UI overrides (`archived`, `dismissedNeedsYouAt`); legacy `poolId`/`noteId` are ignored.
    const saved = await updateDesignMeta("dsn-meta001", "login", {
      poolId: "pool-a",
      noteId: "item-1",
      archived: true,
      dismissedNeedsYouAt: "2026-01-02T00:00:00.000Z",
    }, env);
    expect(saved).toMatchObject({ archived: true, dismissedNeedsYouAt: "2026-01-02T00:00:00.000Z" });
    expect(saved.poolId).toBeUndefined();
    expect(saved.noteId).toBeUndefined();
    expect((await readDesignMeta(env))[ref]).toMatchObject({ archived: true, dismissedNeedsYouAt: "2026-01-02T00:00:00.000Z" });
    await expect(updateDesignMeta("../evil", "login", { archived: true }, env)).rejects.toThrow(/非法的设计库 key/);

    // Canonical ownership (`design_project` / `design_task`) is stored solely in SQLite `entity_links`.
    await links.setDesignProject(ref, "pool-a");
    await links.setDesignTasks(ref, ["item-1"], "primary");
    const boundIdx = await links.snapshotIndex();
    expect(boundIdx.projectByDesign.get(ref)).toBe("pool-a");
    expect(boundIdx.tasksByDesign.get(ref)?.map(t => t.taskId)).toEqual(["item-1"]);

    await links.setDesignProject(ref, null);
    await links.setDesignTasks(ref, [], "primary");
    const unboundIdx = await links.snapshotIndex();
    expect(unboundIdx.projectByDesign.get(ref)).toBeUndefined();
    expect(unboundIdx.tasksByDesign.get(ref)).toBeUndefined();
  });
});

describe("single-design share workbench", () => {
  it("renders the panel-level interactive workbench with chapter navigation, iframe preview and reports without legacy noise", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "pn-design-workbench-"));
    directories.push(root);
    const source = path.join(root, "workspace", "cashier");
    await mkdir(path.join(source, "reports"), { recursive: true });
    await writeFile(path.join(source, "design.json"), JSON.stringify({
      version: 1,
      title: "收银台改版",
      kind: "prototype",
      overview: { goal: "让门店收银更顺畅", summary: "统一扫码与收款入口", audience: "门店店员", inScope: ["扫码收款"], outOfScope: ["退款流程"] },
      stages: [
        { id: "concept", title: "01 概念与边界", kind: "concept", summary: "界定收银场景", order: 0 },
        { id: "screens", title: "02 关键页面", kind: "screens", summary: "核心界面", order: 1 },
      ],
      artboards: [
        { id: "home", title: "首页", file: "home.html", width: 390, height: 844, stageId: "concept", note: "收银主界面" },
        { id: "pay", title: "支付页", file: "pay.html", width: 1440, height: 900, stageId: "screens" },
      ],
    }), "utf8");
    await writeFile(path.join(source, "home.html"), "<!doctype html><h1>首页</h1>", "utf8");
    await writeFile(path.join(source, "pay.html"), "<!doctype html><h1>支付</h1>", "utf8");
    await writeFile(path.join(source, "workflow.json"), JSON.stringify({
      version: 1, state: "approved", activeBaseline: "v1.0", workingVersion: "v1.0",
      pendingChanges: [], baselines: [], updatedAt: "2026-01-02T00:00:00.000Z",
      decisions: [{
        id: "d-abc123", title: "主按钮配色", context: "收银场景需要高辨识度", blocking: true, status: "resolved",
        chosenOptionId: "green", resolutionNote: "选森林绿",
        options: [{ id: "green", label: "森林绿", recommended: true }, { id: "blue", label: "品牌蓝" }],
        createdAt: "2026-01-01T00:00:00.000Z", resolvedAt: "2026-01-02T00:00:00.000Z",
      }],
    }), "utf8");
    await writeFile(path.join(source, "reports.json"), JSON.stringify({
      version: 1,
      reports: [{
        id: "r-review01", title: "可用性评审", kind: "review", format: "markdown", file: "reports/r-review01.md",
        summary: "整体可用", createdBy: "agent", createdAt: "2026-01-02T00:00:00.000Z", updatedAt: "2026-01-02T00:00:00.000Z",
      }],
    }), "utf8");
    await writeFile(path.join(source, "reports", "r-review01.md"), "# 评审\n\n- 结论正确\n", "utf8");
    await writeFile(path.join(source, "comments.json"), JSON.stringify({
      version: 1, nextNumber: 2,
      comments: [{ id: "c-1", number: 1, body: "按钮再大一点", status: "pending", createdAt: 1_700_000_000_000, anchor: { artboardId: "home", path: "body > h1", tag: "h1", text: "首页", html: "<h1>首页</h1>", rect: { x: 0, y: 0, width: 10, height: 10 } } }],
    }), "utf8");

    const library = new DesignLibrary(path.join(root, "designs"));
    const built = await buildExport({
      scope: "design", designDir: source, key: "note-1", slug: "cashier",
      include: { notes: false, designs: true, comments: true },
    }, { root, library, env: { PASEO_HOME: path.join(root, "home") } });

    const snapshot = JSON.parse(await readFile(path.join(built.dir, "snapshot.json"), "utf8"));
    const design = snapshot.designs[0];
    expect(design).toMatchObject({
      title: "收银台改版",
      overview: { goal: "让门店收银更顺畅", audience: "门店店员" },
      workflow: { state: "approved", activeBaseline: "v1.0", decisions: [expect.objectContaining({ title: "主按钮配色", chosenOptionId: "green" })] },
    });
    expect(design.stages.map((stage: { title: string }) => stage.title)).toEqual(["01 概念与边界", "02 关键页面"]);
    expect(design.artboards[0]).toMatchObject({ id: "home", relPath: "designs/cashier/home.html", stageId: "concept", note: "收银主界面" });
    expect(design.reports[0]).toMatchObject({ id: "r-review01", title: "可用性评审", format: "markdown", content: expect.stringContaining("结论正确") });

    const html = await readFile(path.join(built.dir, "index.html"), "utf8");
    expect(html).toContain("总览与决策");
    expect(html).toContain('id="mode-deck"');
    expect(html).toContain('id="mode-single"');
    expect(html).toContain('id="view-deck"');
    expect(html).toMatch(/<iframe class="deck-frame"[^>]*sandbox="allow-scripts"/);
    expect(html).toContain("01 概念与边界");
    expect(html).toContain("02 关键页面");
    expect(html).toContain("首页");
    expect(html).toContain("支付页");
    expect(html).toContain("让门店收银更顺畅");
    expect(html).toContain("主按钮配色");
    expect(html).toContain("森林绿");
    expect(html).toContain("可用性评审");
    expect(html).toMatch(/<iframe id="stage-frame"[^>]*sandbox="allow-scripts"/);
    expect(html).not.toContain("allow-same-origin");
    expect(html).toContain("handleMeasuredHeight");
    expect(html).toContain("design-share/1");
    expect(html).not.toContain("else if (board.height) scale = Math.min(scale, availH / height)");
    const copiedPay = await readFile(path.join(built.dir, "designs", "cashier", "pay.html"), "utf8");
    expect(copiedPay).toContain("design-share-frame/1");
    expect(copiedPay).toContain("hideProtoRibbon");
    expect(copiedPay).toContain("neutralizeVh");
    expect(copiedPay).toContain("nav-board");
    const frameScripts = [...copiedPay.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)].map(match => match[1]!);
    expect(frameScripts.length).toBeGreaterThan(0);
    for (const scriptBody of frameScripts) {
      expect(() => new Function(scriptBody)).not.toThrow();
    }
    expect(await readFile(path.join(source, "pay.html"), "utf8")).not.toContain("design-share-frame/1");
    expect(html).not.toContain("${L.emptyOverview}");
    expect(html).toContain("<iframe");
    expect(html).toContain('id="stage-frame"');
    expect(html).toContain("./designs/cashier/home.html");
    expect(html).toContain("目录");
    expect(html).toContain("ArrowLeft");
    expect(html).toContain("ArrowRight");
    expect(html).toContain("上一页");
    expect(html).toContain("下一页");
    expect(html).not.toContain("手记 (0)");
    expect(html).not.toContain("筛选手记标题");
    expect(html).not.toContain("没有导出的手记");
    expect(html).not.toContain("note-1");
    expect(html).not.toContain("d-abc123");
    expect(html).not.toContain("导出 ID");
    expect(html).not.toContain("由 Project Notes 导出");
    expect(html).not.toMatch(/<link\b/i);
    expect(html).not.toMatch(/<script[^>]+src=/i);
    // Every inline <script> block must parse cleanly as valid JavaScript (guards template-literal escapes).
    const inlineScripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)].map(match => match[1]!);
    expect(inlineScripts.length).toBeGreaterThan(0);
    for (const scriptBody of inlineScripts) {
      expect(() => new Function(scriptBody)).not.toThrow();
    }
  });

  it("forwards sanitized delivery proof, lastActor and decision evidence into snapshot.json and bilingual overview HTML", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "pn-design-delivery-"));
    directories.push(root);
    const source = path.join(root, "workspace", "checkout");
    await mkdir(source, { recursive: true });
    await writeFile(path.join(source, "design.json"), JSON.stringify({
      version: 1,
      title: "结账流程",
      kind: "prototype",
      archetype: "ui",
      overview: { goal: "缩短支付链路" },
      artboards: [{ id: "home", title: "01 结账页", file: "home.html", width: 1440 }],
    }), "utf8");
    await writeFile(path.join(source, "home.html"), "<!doctype html><h1>结账页</h1>", "utf8");
    await writeFile(path.join(source, "workflow.json"), JSON.stringify({
      version: 1,
      state: "delivered",
      activeBaseline: "v1.2",
      workingVersion: "v1.2",
      lastActor: "reconciler",
      delivery: {
        deliveredAt: "2026-12-25T05:30:00.000Z",
        commit: "abcdef1234567890",
        branch: "feat/checkout-v2",
        taskId: "task-7788",
        summary: "已完成主干合并，本地目录 /Users/alice/secret/repo <script>alert(1)</script>",
        actor: "reconciler",
      },
      pendingChanges: [],
      baselines: [],
      updatedAt: "2026-12-25T05:30:00.000Z",
      decisions: [{
        id: "d-ev001",
        title: "扫码入口位置",
        blocking: true,
        status: "converged",
        chosenOptionId: "top",
        resolutionNote: "顶部固定入口",
        actor: "reconciler",
        evidence: {
          quote: "就按顶部固定扫码来，<b>不要折叠</b>",
          commit: "9876543210fedcba",
          taskId: "task-7788",
          filesChanged: 5,
          note: "在 /home/dev/private/checkout 核验通过",
        },
        options: [{ id: "top", label: "顶部入口", recommended: true }],
        createdAt: "2026-12-24T00:00:00.000Z",
        resolvedAt: "2026-12-25T05:30:00.000Z",
      }],
    }), "utf8");

    const library = new DesignLibrary(path.join(root, "designs"));
    const built = await buildExport({
      scope: "design", designDir: source, key: "note-77", slug: "checkout",
      include: { notes: false, designs: true, comments: true },
    }, { root, library, env: { PASEO_HOME: path.join(root, "home") } });

    const snapshot = JSON.parse(await readFile(path.join(built.dir, "snapshot.json"), "utf8"));
    const workflow = snapshot.designs[0].workflow;
    expect(workflow.state).toBe("approved");
    expect(workflow.lastActor).toBe("reconciler");
    expect(workflow.delivery).toMatchObject({
      deliveredAt: "2026-12-25T05:30:00.000Z",
      commit: "abcdef1234567890",
      branch: "feat/checkout-v2",
      taskId: "task-7788",
      actor: "reconciler",
    });
    expect(workflow.delivery.summary).toContain("<local-path>");
    expect(workflow.delivery.summary).not.toContain("/Users/alice/secret/repo");
    expect(workflow.decisions[0]).toMatchObject({
      actor: "reconciler",
      evidence: {
        commit: "9876543210fedcba",
        taskId: "task-7788",
        filesChanged: 5,
      },
    });
    expect(workflow.decisions[0].evidence.note).toContain("<local-path>");
    expect(workflow.decisions[0].evidence.note).not.toContain("/home/dev/private/checkout");

    const html = await readFile(path.join(built.dir, "index.html"), "utf8");
    expect(html).toContain("data-delivery-record");
    expect(html).toContain('data-i18n="deliveryRecord"');
    expect(html).toContain("abcdef123456");
    expect(html).toContain("feat/checkout-v2");
    expect(html).toContain("task-7788");
    expect(html).toContain('data-i18n="actorReconciler"');
    expect(html).toContain("data-decision-evidence");
    expect(html).toContain('data-i18n="decisionEvidence"');
    expect(html).toContain("9876543210fe");
    expect(html).toContain("5 ");
    // HTML special chars in summary & quote must be escaped cleanly.
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("<b>不要折叠</b>");
    expect(html).toContain("&lt;b&gt;不要折叠&lt;/b&gt;");
    expect(html).not.toContain("/Users/alice/secret/repo");
    expect(html).not.toContain("/home/dev/private/checkout");
    expect(html).not.toContain("allow-same-origin");

    const exportedHome = await readFile(path.join(built.dir, "designs", "checkout", "home.html"), "utf8");
    expect(exportedHome).toContain('window.__DC_SHARE_ARCHETYPE__="ui";');
    const exportedScripts = [...exportedHome.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)].map(match => match[1]!);
    expect(exportedScripts.length).toBeGreaterThan(0);
    for (const scriptBody of exportedScripts) {
      expect(() => new Function(scriptBody)).not.toThrow();
    }
  });
});

describe("design library hardening", () => {
  it("lists from metadata caches without hashing page bytes, and only reads targeted keys when asked", async () => {
    const { source, library } = await designFixture();
    const first = await library.snapshotDesign({ key: "note-cache", slug: "login", sourceDir: source, title: "登录改造" });
    await library.snapshotDesign({ key: "note-other", slug: "other", sourceDir: source, title: "其他" });
    const target = path.join(library.root, "note-cache", "login", "a1.html");
    await writeFile(target, "<!doctype html><h1>不再被列表读取的大页面</h1>", "utf8");
    expect((await fingerprintDesignDir(path.join(library.root, "note-cache", "login"))).commit).not.toBe(first.commit);

    const list = await library.listDesigns();
    expect(list.find(entry => entry.dir === "note-cache/login")?.lastCommit).toBe(first.commit);
    const targeted = await listDesignsForKeys(["note-other"], { root: library.root });
    expect(targeted.map(entry => entry.dir)).toEqual(["note-other/other"]);
    expect(await listDesignsForKeys(["note-missing"], { root: library.root })).toEqual([]);
  });

  it("serializes concurrent metadata and entity_links writes across callers sharing one library root", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "pn-design-meta-race-"));
    directories.push(root);
    const env = { PASEO_HOME: root };
    const links = new LinkStore({ env });
    await Promise.all([
      updateDesignMeta("note-a", "one", { archived: true }, env),
      updateDesignMeta("note-b", "two", { archived: false, dismissedNeedsYouAt: "2026-01-02T00:00:00.000Z" }, env),
      links.setDesignProject("note-a/one", "pool-a"),
      links.setDesignProject("note-b/two", "pool-b"),
      updateDesignFolder("note-a", { title: "甲" }, env),
      updateDesignFolder("note-b", { note: "乙" }, env),
    ]);
    expect(await readDesignMeta(env)).toMatchObject({
      "note-a/one": { archived: true },
      "note-b/two": { archived: false, dismissedNeedsYouAt: "2026-01-02T00:00:00.000Z" },
    });
    const idx = await links.snapshotIndex();
    expect(idx.projectByDesign.get("note-a/one")).toBe("pool-a");
    expect(idx.projectByDesign.get("note-b/two")).toBe("pool-b");
    expect(await readDesignFolders(env)).toMatchObject({
      "note-a": { title: "甲" },
      "note-b": { note: "乙" },
    });
  });

  it("serializes concurrent module-level snapshots on the shared per-root library", async () => {
    const { source } = await designFixture();
    const root = await mkdtemp(path.join(tmpdir(), "pn-design-race-"));
    directories.push(root);
    const env = { PASEO_HOME: root };
    const second = path.join(root, "second-source");
    await mkdir(second, { recursive: true });
    await writeFile(path.join(second, "design.json"), JSON.stringify({ version: 1, title: "第二版", kind: "prototype", artboards: [{ id: "a1", title: "首页", file: "a1.html", width: 1440 }] }), "utf8");
    await writeFile(path.join(second, "a1.html"), "<!doctype html><h1>第二版</h1>", "utf8");
    const results = await Promise.all([
      snapshotDesign({ key: "note-race", slug: "same", sourceDir: source, title: "第一版" }, { env }),
      snapshotDesign({ key: "note-race", slug: "same", sourceDir: second, title: "第二版" }, { env }),
    ]);
    expect(results.every(result => /^[0-9a-f]{12}$/.test(result.commit))).toBe(true);
    const target = path.join(root, "plugin-data", "paseo-project-notes", "designs", "note-race", "same");
    const manifest = JSON.parse(await readFile(path.join(target, "design.json"), "utf8"));
    const page = await readFile(path.join(target, "a1.html"), "utf8");
    if (manifest.title === "第二版") expect(page).toContain("第二版");
    else expect(page).toContain("首页");
  });

  it("validates manifests when renaming and keeps the design readable afterwards", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "pn-design-rename-"));
    directories.push(root);
    const env = { PASEO_HOME: root };
    const created = await createLibraryDesign("ws-rename", "原名", env);
    const dir = path.join(root, "plugin-data", "paseo-project-notes", "designs", created.key, created.slug);
    await writeFile(path.join(dir, "design.json"), JSON.stringify({ version: 1, title: "坏数据" }), "utf8");
    await expect(renameLibraryDesign(created.key, created.slug, "新名", env)).rejects.toThrow(/校验失败/);
    expect(JSON.parse(await readFile(path.join(dir, "design.json"), "utf8")).title).toBe("坏数据");
  });

  it("moves trashed designs under .trash and removes them when cleaning, leaving no orphan trash", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "pn-design-trash-"));
    directories.push(root);
    const env = { PASEO_HOME: root };
    const created = await createLibraryDesign("ws-trash", "待删设计", env);
    const library = new DesignLibrary(path.join(root, "plugin-data", "paseo-project-notes", "designs"));
    const trashed = await library.trashDesign(created.key, created.slug, Date.UTC(2026, 0, 2, 3, 4, 5));
    expect(trashed.trashedTo).toMatch(/^\.trash\//);
    expect((await library.listDesigns()).filter(entry => entry.key === created.key)).toEqual([]);
    const trash = await listDesignTrash(created.key, { root: library.root });
    expect(trash).toHaveLength(1);
    const cleaned = await library.cleanDesign(created.key, created.slug);
    expect(cleaned.removed.some(pathName => pathName.includes("/.trash/"))).toBe(true);
    expect(await listDesignTrash(created.key, { root: library.root })).toEqual([]);
    expect(await cleanDesignTrash(created.key, created.slug, { root: library.root })).toEqual({ removed: [] });
  });

  it("resolves project ownership for independent designs strictly from entity_links (design_project) rather than legacy design_records folder rows", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "pn-design-key-pool-"));
    directories.push(root);
    const previous = process.env.PASEO_HOME;
    process.env.PASEO_HOME = root;
    try {
      const env = { PASEO_HOME: root };
      const links = new LinkStore({ env });
      // Deprecated `updateDesignKeyMeta` is a validated no-op and never writes legacy folder rows into `design_records`.
      await updateDesignKeyMeta("dsn-poolkey", { poolId: "pool-design" }, env);
      expect((await readDesignMeta(env))["dsn-poolkey"]).toBeUndefined();

      const designDir = path.join(root, "plugin-data", "paseo-project-notes", "designs", "dsn-poolkey", "fresh");
      await mkdir(designDir, { recursive: true });
      await writeFile(path.join(designDir, "design.json"), JSON.stringify({ version: 1, title: "新设计", kind: "prototype", artboards: [{ id: "a", title: "页", file: "a.html", width: 390 }] }), "utf8");
      await writeFile(path.join(designDir, "a.html"), "<!doctype html><h1>页</h1>", "utf8");

      await links.setDesignProject(designRef("dsn-poolkey", "fresh"), "pool-design");
      const view = await buildDesignLibraryView({
        readBoards: async () => [],
        readLaunchRecords: async () => ({ records: [] }),
        readPools: async () => [{ id: "pool-design", name: "设计池" }],
        links,
      });
      expect(view.designs.find(item => item.slug === "fresh")).toMatchObject({ key: "dsn-poolkey", poolId: "pool-design", poolName: "设计池" });

      // Even if legacy design_records.{pool_id, note_id} columns are forcibly populated in SQLite on an open DB,
      // readDesignMeta, DesignCatalogProjection, AdminService.get, checkPoolDeletable, and cleanupDeletedPoolData all ignore them.
      const dataRoot = path.join(root, "plugin-data", "paseo-project-notes");
      const boards = new BoardStore(path.join(dataRoot, "boards"));
      const taxonomy = new TaxonomyStore(dataRoot);
      const admin = new AdminService({ env, boards, taxonomy, links });
      try {
        const ghostRef = designRef("dsn-ghostcol", "solo");
        const ghostDir = path.join(root, "plugin-data", "paseo-project-notes", "designs", "dsn-ghostcol", "solo");
        await mkdir(ghostDir, { recursive: true });
        await writeFile(path.join(ghostDir, "design.json"), JSON.stringify({ version: 1, title: "僵尸列隔离", kind: "prototype", artboards: [{ id: "a", title: "页", file: "a.html", width: 390 }] }), "utf8");
        await writeFile(path.join(ghostDir, "a.html"), "<!doctype html><h1>页</h1>", "utf8");

        const db = openUnifiedDb(dataRoot, env);
        db.prepare(
          `INSERT OR REPLACE INTO design_records (id, design_key, slug, archived, updated_at)
           VALUES (?, 'dsn-ghostcol', 'solo', 0, ?)`,
        ).run(ghostRef, "2026-12-30T00:00:00.000Z");
        const cols = (db.prepare("PRAGMA table_info(design_records)").all() as Array<{ name: string }>).map(c => c.name);
        expect(cols).not.toContain("pool_id");
        expect(cols).not.toContain("note_id");
        expect(cols).not.toContain("workflow_state");

        expect((await readDesignMeta(env))[ghostRef]?.poolId).toBeUndefined();
        expect((await readDesignMeta(env))[ghostRef]?.noteId).toBeUndefined();

        const viewWithGhost = await buildDesignLibraryView({
          readBoards: async () => [],
          readLaunchRecords: async () => ({ records: [] }),
          readPools: async () => [{ id: "pool-ghost", name: "僵尸池" }],
          links,
        });
        const ghostEntry = viewWithGhost.designs.find(item => item.slug === "solo");
        expect(ghostEntry?.poolId).toBeNull();
        expect(ghostEntry?.noteId).toBeUndefined();

        const detail = (await admin.get({ entity: "design", id: ghostRef })) as {
          links?: { projectId: string | null; taskIds: string[] };
        };
        expect(detail.links?.projectId).toBeNull();
        expect(detail.links?.taskIds).toEqual([]);

        const deletable = await checkPoolDeletable({ poolId: "pool-ghost", boards, links, env });
        expect(deletable.deletable).toBe(true);
        expect(deletable.activeDesignCount).toBe(0);

        const cleaned = await cleanupDeletedPoolData({ poolId: "pool-ghost", boards, links, env });
        expect(cleaned.clearedDesigns).toBe(0);
      } finally {
        boards.close();
      }
    } finally {
      if (previous === undefined) delete process.env.PASEO_HOME; else process.env.PASEO_HOME = previous;
    }
  });

  it("collects all non-archived workspaceIds for a task and forwards workspaceDesignKey", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "pn-design-workspaces-"));
    directories.push(root);
    const previous = process.env.PASEO_HOME;
    process.env.PASEO_HOME = root;
    try {
      const designDir = path.join(root, "plugin-data", "paseo-project-notes", "designs", "note-task-9", "v6");
      await mkdir(designDir, { recursive: true });
      await writeFile(path.join(designDir, "design.json"), JSON.stringify({ version: 1, title: "V6", kind: "prototype", artboards: [{ id: "a", title: "页", file: "a.html", width: 390 }] }), "utf8");
      await writeFile(path.join(designDir, "a.html"), "<!doctype html><h1>页</h1>", "utf8");
      const view = await buildDesignLibraryView({
        readBoards: async () => [],
        readLaunchRecords: async () => ({
          records: [
            { launchId: "b1", stage: "started", itemId: "task-9", workspaceId: "wks_bound", agentId: "a1", error: null, at: "2026-12-18T18:00:00.000Z", archivedAt: null, bound: true },
            { launchId: "l1", stage: "started", itemId: "task-9", workspaceId: "wks_child", agentId: "a2", error: null, at: "2026-12-19T02:00:00.000Z", archivedAt: null },
            { launchId: "l2", stage: "started", itemId: "task-9", workspaceId: "wks_archived", agentId: "a3", error: null, at: "2026-12-19T03:00:00.000Z", archivedAt: "2026-12-19T04:00:00.000Z" },
          ],
        }),
      }, "designs", "ws-abcdef012345");
      expect(view.workspaceDesignKey).toBe("ws-abcdef012345");
      expect(view.designs.find(item => item.slug === "v6")).toMatchObject({
        workspaceId: "wks_child",
        workspaceIds: ["wks_bound", "wks_child"],
      });
    } finally {
      if (previous === undefined) delete process.env.PASEO_HOME; else process.env.PASEO_HOME = previous;
    }
  });

  it("sets lifecycle state and manual archive override without creating baseline snapshots or mutating tasks, while rejecting unapproved -> approved bypass", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "pn-design-manual-state-"));
    directories.push(root);
    const previous = process.env.PASEO_HOME;
    process.env.PASEO_HOME = root;
    try {
      const designDir = path.join(root, "plugin-data", "paseo-project-notes", "designs", "ws-manual", "legacy-ui");
      await mkdir(designDir, { recursive: true });
      await writeFile(path.join(designDir, "design.json"), JSON.stringify({ version: 1, title: "旧已实现稿", kind: "prototype", artboards: [{ id: "a", title: "页", file: "a.html", width: 1440 }] }), "utf8");
      await writeFile(path.join(designDir, "a.html"), "<!doctype html><h1>页</h1>", "utf8");

      // Direct jump from drafting -> approved without a baseline snapshot is forbidden.
      await expect(setLibraryDesignState("ws-manual", "legacy-ui", "approved")).rejects.toThrow(/approveDesign/);
      expect((await readWorkflow(designDir, "legacy-ui", "ws-manual")).state).toBe("drafting");
      expect(await stat(path.join(designDir, "baselines")).catch(() => null)).toBeNull();

      // Non-approved manual states (e.g. in_review) work without creating baseline snapshots or mutating tasks.
      const updated = await setLibraryDesignState("ws-manual", "legacy-ui", "in_review");
      expect(updated.state).toBe("in_review");
      expect(await stat(path.join(designDir, "baselines")).catch(() => null)).toBeNull();

      await updateDesignMeta("ws-manual", "legacy-ui", { archived: true });
      let view = await buildDesignLibraryView({ readBoards: async () => [], readLaunchRecords: async () => ({ records: [] }) });
      expect(view.designs.find(item => item.slug === "legacy-ui")).toMatchObject({ lifecycleState: "in_review", archived: true });

      await updateDesignMeta("ws-manual", "legacy-ui", { archived: false });
      view = await buildDesignLibraryView({ readBoards: async () => [], readLaunchRecords: async () => ({ records: [] }) });
      expect(view.designs.find(item => item.slug === "legacy-ui")).toMatchObject({ lifecycleState: "in_review", archived: false });

      // Once legitimately approved via approveDesign, calling setLibraryDesignState(..., "approved") stays idempotent.
      const approved = await approveDesign(
        designDir,
        "legacy-ui",
        { requestId: "req-approve-manual-1" },
        "2026-12-25T10:00:00.000Z",
        async () => ({ commit: "abcdef123456" }),
        "ws-manual",
      );
      const idempotent = await setLibraryDesignState("ws-manual", "legacy-ui", "approved");
      expect(idempotent).toEqual({ state: "approved", updatedAt: approved.workflow.updatedAt });
    } finally {
      if (previous === undefined) delete process.env.PASEO_HOME; else process.env.PASEO_HOME = previous;
    }
  });

  it("Wave-1A P1-5: snapshotDesignInRoot resolves symlinks via realpath and preserves versions/baselines/revisions when overwriting", async () => {
    const { root, source, library } = await designFixture();
    await library.snapshotDesign({ key: "note-safe", slug: "keep-history", sourceDir: source, title: "原版" });
    const target = path.join(library.root, "note-safe", "keep-history");

    // Seed versions/, baselines/, and revisions/ inside the existing library design folder.
    await mkdir(path.join(target, "versions", "v1"), { recursive: true });
    await writeFile(path.join(target, "versions", "v1", "a1.html"), "<!doctype html><h1>V1</h1>", "utf8");
    await mkdir(path.join(target, "baselines", "v1.0"), { recursive: true });
    await writeFile(path.join(target, "baselines", "v1.0", "a1.html"), "<!doctype html><h1>B1</h1>", "utf8");
    await mkdir(path.join(target, "revisions", "r-20260101-000000-abcd"), { recursive: true });
    await writeFile(path.join(target, "revisions", "r-20260101-000000-abcd", "a1.html"), "<!doctype html><h1>R1</h1>", "utf8");

    // 1. Snapshotting via a symlink pointing to the same physical library folder MUST take the in-place path and keep all history intact.
    const symlinkAlias = path.join(root, "symlink-to-target");
    await symlink(target, symlinkAlias);
    const inPlace = await library.snapshotDesign({
      key: "note-safe",
      slug: "keep-history",
      sourceDir: symlinkAlias,
      version: "v1.1",
    });
    expect(inPlace.commit).toMatch(/^[0-9a-f]{12}$/);
    expect(await readFile(path.join(target, "versions", "v1", "a1.html"), "utf8")).toContain("V1");
    expect(await readFile(path.join(target, "baselines", "v1.0", "a1.html"), "utf8")).toContain("B1");
    expect(await readFile(path.join(target, "baselines", "v1.1", "a1.html"), "utf8")).toContain("首页");
    expect(await readFile(path.join(target, "revisions", "r-20260101-000000-abcd", "a1.html"), "utf8")).toContain("R1");

    // 2. Overwriting from a distinct external source updates working files while preserving existing versions/, baselines/, and revisions/.
    const externalSource = path.join(root, "external-v2");
    await mkdir(externalSource, { recursive: true });
    await writeFile(
      path.join(externalSource, "design.json"),
      JSON.stringify({ version: 1, title: "外部新版", kind: "prototype", artboards: [{ id: "a1", title: "新版首页", file: "a1.html", width: 1440 }] }),
      "utf8",
    );
    await writeFile(path.join(externalSource, "a1.html"), "<!doctype html><h1>外部新版内容</h1>", "utf8");

    const overwritten = await library.snapshotDesign({
      key: "note-safe",
      slug: "keep-history",
      sourceDir: externalSource,
      title: "外部新版",
    });
    expect(overwritten.previous).toBe(inPlace.commit);
    expect(await readFile(path.join(target, "a1.html"), "utf8")).toContain("外部新版内容");
    expect(await readFile(path.join(target, "versions", "v1", "a1.html"), "utf8")).toContain("V1");
    expect(await readFile(path.join(target, "baselines", "v1.0", "a1.html"), "utf8")).toContain("B1");
    expect(await readFile(path.join(target, "baselines", "v1.1", "a1.html"), "utf8")).toContain("首页");
    expect(await readFile(path.join(target, "revisions", "r-20260101-000000-abcd", "a1.html"), "utf8")).toContain("R1");
  });
});
