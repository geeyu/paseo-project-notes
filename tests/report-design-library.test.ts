import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { DesignLibrary, cleanDesign, createLibraryDesign, listActiveDesigns, readDesignFolders, renameLibraryDesign, updateDesignFolder } from "../server/design-library";

const run = promisify(execFile);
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

  it("copies a design into the git library and commits it with slug, title and time", async () => {
    const { source, library } = await designFixture();
    const result = await library.snapshotDesign({ key: "note-item-1", slug: "login", sourceDir: source, title: "登录改造" });
    expect(result.key).toBe("note-item-1");
    expect(result.slug).toBe("login");
    expect(result.dir).toBe("note-item-1/login");
    expect(result.previous).toBeNull();
    expect(result.snapshotCreated).toBe(true);
    expect(result.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(result.files).toEqual(expect.arrayContaining(["design.json", "a1.html", "design.css", "references/logo.svg"]));
    expect(result.files).not.toContain(".git/config");
    expect(result.files).not.toContain(".secret");

    const target = path.join(library.root, "note-item-1", "login");
    expect(await readFile(path.join(target, "a1.html"), "utf8")).toContain("window.ready = true");
    await expect(stat(path.join(target, ".secret"))).rejects.toThrow();
    await expect(stat(path.join(target, ".git"))).rejects.toThrow();

    const { stdout } = await run("git", ["-C", library.root, "log", "-1", "--format=%H%n%s"], { timeout: 10_000 });
    const [head, subject] = stdout.trim().split("\n");
    expect(head).toBe(result.commit);
    expect(subject).toContain("note-item-1/login");
    expect(subject).toContain("登录改造");
    expect(subject).toContain("2026-01-02T03:04:05.000Z");
  });

  it("makes a new commit on a second snapshot and keeps the previous commit", async () => {
    const { source, library } = await designFixture();
    const first = await library.snapshotDesign({ key: "note-item-2", slug: "login", sourceDir: source, title: "第一次" });
    await writeFile(path.join(source, "a1.html"), "<!doctype html><h1>第二版</h1>", "utf8");
    const second = await library.snapshotDesign({ key: "note-item-2", slug: "login", sourceDir: source, title: "第二次" });
    expect(second.commit).not.toBe(first.commit);
    expect(second.previous).toBe(first.commit);
    const { stdout } = await run("git", ["-C", library.root, "rev-list", "--count", "HEAD"], { timeout: 10_000 });
    expect(stdout.trim()).toBe("2");
    const { stdout: log } = await run("git", ["-C", library.root, "log", "--format=%s"], { timeout: 10_000 });
    expect(log).toContain("第二次");
    expect(await readFile(path.join(library.root, "note-item-2", "login", "a1.html"), "utf8")).toContain("第二版");
  });

  it("lists designs with their latest commit and survives the source folder being archived or deleted", async () => {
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
    expect(cleaned.commit).toMatch(/^[0-9a-f]{40}$/);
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

  it("rejects path traversal in key and slug", async () => {
    const { root, source, library } = await designFixture();
    await expect(library.snapshotDesign({ key: "../evil", slug: "login", sourceDir: source })).rejects.toThrow(/非法的设计库 key/);
    await expect(library.snapshotDesign({ key: "note-1", slug: "../../evil", sourceDir: source })).rejects.toThrow(/非法的设计 slug/);
    await expect(library.snapshotDesign({ key: "note-1", slug: "a/b", sourceDir: source })).rejects.toThrow(/非法的设计 slug/);
    await expect(library.cleanDesign("../evil")).rejects.toThrow(/非法的设计库 key/);
    await expect(stat(path.join(root, "evil"))).rejects.toThrow();
    await expect(stat(path.join(root, "designs", "evil"))).rejects.toThrow();
  });
  it("renames folders and designs, and creates a new design under a folder", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "pn-design-folders-"));
    directories.push(root);
    const env = { PASEO_HOME: root };
    const meta = await updateDesignFolder("ws-622f6d5cd2b0", { title: "项目插件", note: "V3 定稿" }, env);
    expect(meta.title).toBe("项目插件");
    expect((await readDesignFolders(env))["ws-622f6d5cd2b0"]).toMatchObject({ title: "项目插件", note: "V3 定稿" });

    const created = await createLibraryDesign("ws-622f6d5cd2b0", "新设计稿", env);
    const dir = path.join(root, "plugin-data", "project-notes", "designs", created.key, created.slug);
    expect(JSON.parse(await readFile(path.join(dir, "design.json"), "utf8")).title).toBe("新设计稿");
    await renameLibraryDesign(created.key, created.slug, "改名后的设计稿", env);
    expect(JSON.parse(await readFile(path.join(dir, "design.json"), "utf8")).title).toBe("改名后的设计稿");
    expect(JSON.parse(await readFile(path.join(dir, "design.json"), "utf8")).artboards).toHaveLength(1);
  });
  it("creates a new design in the live design repo when the folder is a live workspace, and cleans it from there", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "pn-live-create-"));
    directories.push(root);
    const repo = path.join(root, "design-repo");
    const home = path.join(root, "home");
    await mkdir(path.join(repo, "designs", "ws-live1", "existing"), { recursive: true });
    await writeFile(path.join(repo, "designs", "ws-live1", "existing", "design.json"), JSON.stringify({ version: 1, title: "已有", artboards: [] }), "utf8");
    await mkdir(path.join(home, "plugin-data", "project-notes"), { recursive: true });
    await writeFile(path.join(home, "plugin-data", "project-notes", "canvas-registry.json"), JSON.stringify({ version: 1, repo, entries: { "ws-live1": { dir: "designs/ws-live1", designKey: "ws-live1" } } }), "utf8");
    const env = { PASEO_HOME: home, PASEO_DESIGN_REPO: repo, HOME: root };
    const created = await createLibraryDesign("ws-live1", "新建设计", env);
    const liveFile = path.join(repo, "designs", "ws-live1", created.slug, "design.json");
    expect(JSON.parse(await readFile(liveFile, "utf8")).title).toBe("新建设计");
    expect((await listActiveDesigns(env)).map(item => item.slug)).toContain(created.slug);
    // Snapshot library has no copy: the design lives in the live repo, so the agent can edit it.
    expect(await stat(path.join(home, "plugin-data", "project-notes", "designs", "ws-live1", created.slug)).catch(() => null)).toBeNull();
    const cleaned = await cleanDesign("ws-live1", created.slug, { env });
    expect(cleaned.removed).toContain(path.join("designs", "ws-live1", created.slug));
    expect(await stat(path.join(repo, "designs", "ws-live1", created.slug)).catch(() => null)).toBeNull();
    expect(await stat(liveFile).catch(() => null)).toBeNull();
  });
  it("creates inside the snapshot library when the folder is not a live registry workspace", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "pn-snapshot-folder-"));
    directories.push(root);
    const repo = path.join(root, "design-repo");
    const home = path.join(root, "home");
    await mkdir(path.join(repo, "designs"), { recursive: true });
    await mkdir(path.join(home, "plugin-data", "project-notes"), { recursive: true });
    await writeFile(path.join(home, "plugin-data", "project-notes", "canvas-registry.json"), JSON.stringify({ version: 1, repo, entries: {} }), "utf8");
    const env = { PASEO_HOME: home, PASEO_DESIGN_REPO: repo, HOME: root };
    const created = await createLibraryDesign("folder-new", "快照库里的新设计", env);
    const snap = path.join(home, "plugin-data", "project-notes", "designs", created.key, created.slug, "design.json");
    expect(JSON.parse(await readFile(snap, "utf8")).title).toBe("快照库里的新设计");
    expect(await stat(path.join(repo, "designs", created.key)).catch(() => null)).toBeNull();
    const library = new DesignLibrary(path.join(home, "plugin-data", "project-notes", "designs"));
    expect((await library.listDesigns()).map(item => `${item.key}/${item.slug}`)).toContain(`${created.key}/${created.slug}`);
  });
});
