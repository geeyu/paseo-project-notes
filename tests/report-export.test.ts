import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { DesignLibrary } from "../server/design-library";
import { buildExport, listExportRecords } from "../server/report";
import type { BoardItem, BoardSnapshot } from "../shared/schema";

const run = promisify(execFile);
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

async function designFixture(root: string) {
  const source = path.join(root, "source", "login-redesign");
  await mkdir(path.join(source, "references"), { recursive: true });
  await mkdir(path.join(source, ".git"), { recursive: true });
  await writeFile(path.join(source, "design.json"), JSON.stringify({
    version: 1,
    title: "登录改造设计",
    kind: "prototype",
    description: "登录页与注册页重设计",
    artboards: [
      { id: "a1", title: "登录首页", file: "a1.html", width: 1440 },
      { id: "a2", title: "注册页", file: "a2.html", width: 390, height: 844 },
    ],
  }), "utf8");
  await writeFile(path.join(source, "a1.html"), "<!doctype html><script>window.__interactive = 1;</script><link rel=\"stylesheet\" href=\"design.css\"><h1>登录</h1>", "utf8");
  await writeFile(path.join(source, "a2.html"), "<!doctype html><h1>注册</h1>", "utf8");
  await writeFile(path.join(source, "design.css"), "body { color: #111; }", "utf8");
  await writeFile(path.join(source, "references", "logo.svg"), "<svg></svg>", "utf8");
  await writeFile(path.join(source, "comments.json"), JSON.stringify({
    version: 1,
    nextNumber: 2,
    comments: [{
      id: "c-1",
      number: 1,
      body: "标题再大一点",
      status: "pending",
      createdAt: 1_700_000_000_000,
      anchor: { artboardId: "a1", path: "body > h1", tag: "h1", text: "登录", html: "<h1>登录</h1>", rect: { x: 0, y: 0, width: 100, height: 20 } },
    }],
  }), "utf8");
  await writeFile(path.join(source, ".git", "config"), "[core]\n", "utf8");
  await writeFile(path.join(source, ".secret"), "hidden", "utf8");
  return source;
}

function makeBoard(): { board: BoardSnapshot; comments: Record<string, Array<{ id: string; body: string; author?: string }>> } {
  const note: BoardItem = {
    id: "11111111-1111-4111-8111-111111111111",
    projectId: "prj_web",
    kind: "task",
    title: "接入新版登录页",
    body: "正文引用了 /Users/geeyu/secret/app 和 C:\\Users\\dev\\work 以及 file:///Users/geeyu/private/x",
    status: "doing",
    priority: "high",
    pinned: true,
    due: "2026-01-10",
    tags: ["前端", "登录"],
    parentId: null,
    poolId: "pool:login",
    moduleId: "mod:web",
    repoId: null,
    workType: "requirement",
    completedAt: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-02T00:00:00.000Z",
    deletedAt: null,
    revision: 3,
  };
  const risky = {
    ...note,
    apiKey: "sk-secret-should-not-leak",
    agent: { providerKey: "provider-secret", model: "x" },
    config: { token: "token-secret" },
  };
  const deletedNote = {
    ...note,
    id: "22222222-2222-4222-8222-222222222222",
    title: "已删除任务",
    deletedAt: "2026-01-03T00:00:00.000Z",
  };
  const board = { projectId: "prj_web", revision: 4, items: [risky, deletedNote] } as unknown as BoardSnapshot;
  return {
    board,
    comments: {
      [note.id]: [{ id: "note-comment-1", body: "这条评论应导出 /Users/geeyu/comment/path", author: "reviewer" }],
    },
  };
}

describe("buildExport", () => {
  it("design scope snapshots to the library and copies a self-contained offline bundle", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "pn-report-export-"));
    directories.push(root);
    const source = await designFixture(root);
    const env = { PASEO_HOME: path.join(root, "home") };
    const library = new DesignLibrary(path.join(root, "designs"), { now: () => new Date("2026-02-03T04:05:06.000Z") });
    const built = await buildExport({
      scope: "design",
      designDir: source,
      slug: "login",
      key: "note-abc",
      title: "登录设计导出",
      include: { notes: false, designs: true, comments: true },
    }, { root, env, library, now: () => new Date("2026-02-03T04:05:06.000Z") });

    expect(built.record).toMatchObject({ scope: "design", title: "登录设计导出", status: "exported", host: "", port: 0 });
    expect(built.record.id).toMatch(/^exp-/);
    expect(built.record.shareId).toMatch(/^[a-f0-9]{32}$/);
    expect(built.dir).toBe(path.join(root, "exports", built.record.id));

    expect(await readFile(path.join(built.dir, "index.html"), "utf8")).toContain("登录设计导出");
    expect(await readFile(path.join(built.dir, "player.html"), "utf8")).toContain("登录首页");
    const snapshot = JSON.parse(await readFile(path.join(built.dir, "snapshot.json"), "utf8"));
    expect(snapshot.version).toBe(1);
    expect(snapshot.scope).toBe("design");
    expect(snapshot.notes).toEqual([]);
    expect(snapshot.designs).toHaveLength(1);
    expect(snapshot.designs[0]).toMatchObject({
      key: "note-abc",
      slug: "login",
      title: "登录改造设计",
      snapshotPath: "designs/note-abc/login",
      exportPath: "designs/login",
      lastCommit: built.designSnapshot?.commit,
    });
    expect(snapshot.designs[0].artboards).toEqual([
      { id: "a1", title: "登录首页", file: "a1.html", width: 1440 },
      { id: "a2", title: "注册页", file: "a2.html", width: 390, height: 844 },
    ]);
    expect(snapshot.designs[0].comments).toEqual([expect.objectContaining({ id: "c-1", number: 1, body: "标题再大一点", status: "pending", artboardId: "a1" })]);

    const copied = path.join(built.dir, "designs", "login");
    expect(await readFile(path.join(copied, "a1.html"), "utf8")).toBe("<!doctype html><script>window.__interactive = 1;</script><link rel=\"stylesheet\" href=\"design.css\"><h1>登录</h1>");
    expect(await readFile(path.join(copied, "design.css"), "utf8")).toBe("body { color: #111; }");
    expect(await readFile(path.join(copied, "references", "logo.svg"), "utf8")).toBe("<svg></svg>");
    await expect(stat(path.join(copied, ".secret"))).rejects.toThrow();
    await expect(stat(path.join(copied, ".git"))).rejects.toThrow();

    expect(built.designSnapshot?.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(built.designSnapshot?.snapshotCreated).toBe(true);
    expect(built.designSnapshot?.previous).toBeNull();
    const { stdout } = await run("git", ["-C", path.join(root, "designs"), "rev-list", "--count", "HEAD"], { timeout: 10_000 });
    expect(stdout.trim()).toBe("1");

    const records = await listExportRecords({ root });
    expect(records).toHaveLength(1);
    expect(records[0]).toEqual(built.record);
  });

  it("board and pool scopes trim notes, sanitize local paths, strip secrets and do not copy library designs", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "pn-report-board-"));
    directories.push(root);
    const source = await designFixture(root);
    const env = { PASEO_HOME: path.join(root, "home") };
    const library = new DesignLibrary(path.join(root, "designs"), { now: () => new Date("2026-02-03T04:05:06.000Z") });
    await library.snapshotDesign({ key: "note-abc", slug: "login", sourceDir: source, title: "登录改造设计" });
    const { board, comments } = makeBoard();

    const built = await buildExport({
      scope: "board",
      title: "看板导出",
      include: { notes: true, designs: true, comments: true },
    }, {
      root,
      env,
      library,
      loadBoard: () => ({ title: "Storefront 看板", projects: [{ id: "prj_web", name: "Storefront" }], boards: [board], comments }),
    });
    const snapshot = JSON.parse(await readFile(path.join(built.dir, "snapshot.json"), "utf8"));
    expect(snapshot.title).toBe("看板导出");
    expect(snapshot.notes).toHaveLength(1);
    const note = snapshot.notes[0];
    expect(note).toMatchObject({
      id: "11111111-1111-4111-8111-111111111111",
      projectId: "prj_web",
      projectName: "Storefront",
      title: "接入新版登录页",
      status: "doing",
      priority: "high",
      tags: ["前端", "登录"],
      poolId: "pool:login",
      moduleId: "mod:web",
      workType: "requirement",
    });
    expect(note.comments).toHaveLength(1);
    expect(note.comments[0]).toMatchObject({ id: "note-comment-1", body: "这条评论应导出 <local-path>", author: "reviewer" });
    expect(note.body).toContain("<local-path>");
    const raw = JSON.stringify(snapshot);
    expect(raw).not.toContain("/Users/geeyu");
    expect(raw).not.toContain("C:\\\\Users");
    expect(raw).not.toContain("file:///");
    expect(raw).not.toContain("sk-secret-should-not-leak");
    expect(raw).not.toContain("provider-secret");
    expect(raw).not.toContain("token-secret");
    expect(raw).not.toContain('"apiKey"');
    expect(raw).not.toContain('"providerKey"');
    expect(raw).not.toContain("22222222-2222-4222-8222-222222222222");

    expect(snapshot.designs).toHaveLength(1);
    expect(snapshot.designs[0]).toMatchObject({ key: "note-abc", slug: "login", snapshotPath: "designs/note-abc/login", exportPath: null });
    await expect(stat(path.join(built.dir, "designs"))).rejects.toThrow();

    const index = await readFile(path.join(built.dir, "index.html"), "utf8");
    expect(index).toContain("接入新版登录页");
    expect(index).toContain("登录改造设计");
    expect(index).toContain("<style>");
    expect(index).toContain("<script>");
    expect(index).not.toMatch(/https?:\/\//);
    expect(index).not.toMatch(/<link\b/i);
    expect(index).not.toMatch(/<script[^>]+src=/i);
    const player = await readFile(path.join(built.dir, "player.html"), "utf8");
    expect(player).not.toMatch(/https?:\/\//);
    expect(player).not.toMatch(/<script[^>]+src=/i);

    const pool = await buildExport({
      scope: "pool",
      include: { notes: true, designs: false, comments: false },
    }, {
      root,
      env,
      library,
      loadBoard: () => ({ boards: [board] }),
    });
    const poolSnapshot = JSON.parse(await readFile(path.join(pool.dir, "snapshot.json"), "utf8"));
    expect(poolSnapshot.notes.map((item: { title: string }) => item.title).sort()).toEqual(["已删除任务", "接入新版登录页"].sort());
    expect(poolSnapshot.notes.flatMap((item: { comments?: unknown[] }) => item.comments ?? [])).toEqual([]);
    expect(poolSnapshot.designs).toEqual([]);
  });

  it("escapes HTML in notes and rejects traversal-shaped design slugs", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "pn-report-escape-"));
    directories.push(root);
    const source = await designFixture(root);
    const library = new DesignLibrary(path.join(root, "designs"));
    const item = {
      id: "33333333-3333-4333-8333-333333333333",
      projectId: "prj_web",
      kind: "task",
      title: "<img src=x onerror=alert(1)>",
      body: "<script>alert('x')</script>",
      status: "todo",
      priority: "normal",
      pinned: false,
      due: null,
      tags: [],
      parentId: null,
      poolId: null,
      moduleId: null,
      repoId: null,
      workType: "requirement",
      completedAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      deletedAt: null,
      revision: 1,
    } satisfies BoardItem;
    const built = await buildExport({
      scope: "board",
      include: { notes: true, designs: false, comments: false },
    }, { root, library, loadBoard: () => ({ boards: [{ projectId: "prj_web", revision: 1, items: [item] }] }) });
    const index = await readFile(path.join(built.dir, "index.html"), "utf8");
    expect(index).not.toContain("<img src=x onerror=alert(1)>");
    expect(index).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(index).not.toContain("<script>alert('x')</script>");
    expect(index).toContain("&lt;script&gt;alert(&#39;x&#39;)&lt;/script&gt;");

    await expect(buildExport({
      scope: "design",
      designDir: source,
      slug: "../evil",
      include: { notes: false, designs: true, comments: false },
    }, { root, library })).rejects.toThrow(/非法的设计 slug/);
  });
});
