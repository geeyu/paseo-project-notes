import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DesignLibrary, cleanDesign, createLibraryDesign, listDesigns, readDesignFolders, readDesignMeta, renameLibraryDesign, restoreDesignSnapshot, snapshotDesign, updateDesignFolder, updateDesignMeta } from "../server/design-library";
import { buildDesignLibraryView } from "../server/design-library-view";

const directories: string[] = [];

afterEach(async () => {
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
    const target = path.join(root, "plugin-data", "project-notes", "designs", "note-item-5", "login");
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

    const restored = await restoreDesignSnapshot({ key: "note-item-5", slug: "login", version: "v1.0", targetDir: target }, { root: path.join(root, "plugin-data", "project-notes", "designs") });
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
    const dir = path.join(root, "plugin-data", "project-notes", "designs", created.key, created.slug);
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
      const designs = path.join(root, "plugin-data", "project-notes", "designs");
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

  it("persists per-design ownership metadata and keeps explicit null as an unbind", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "pn-design-meta-"));
    directories.push(root);
    const env = { PASEO_HOME: root };
    expect(await readDesignMeta(env)).toEqual({});
    const saved = await updateDesignMeta("note-item-1", "login", { poolId: "pool-a", noteId: "item-1" }, env);
    expect(saved).toMatchObject({ poolId: "pool-a", noteId: "item-1" });
    expect((await readDesignMeta(env))["note-item-1/login"]).toMatchObject({ poolId: "pool-a", noteId: "item-1" });
    const unbound = await updateDesignMeta("note-item-1", "login", { poolId: null, noteId: null }, env);
    expect(unbound).toMatchObject({ poolId: null, noteId: null });
    expect((await readDesignMeta(env))["note-item-1/login"]).toMatchObject({ poolId: null, noteId: null });
    await expect(updateDesignMeta("../evil", "login", { poolId: "pool-a" }, env)).rejects.toThrow(/非法的设计库 key/);
  });
});
