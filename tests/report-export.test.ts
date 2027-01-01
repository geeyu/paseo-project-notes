import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DesignLibrary } from "../server/design-library";
import { buildExport, isSameDesignShare, listExportRecords, publishReport, upsertExportRecord } from "../server/report";
import { closeUnifiedDb, openUnifiedDb } from "../server/unified-db";
import type { BoardItem, BoardSnapshot } from "../shared/schema";

const directories: string[] = [];

afterEach(async () => {
  closeUnifiedDb();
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
    body: "正文引用了 /Users/alice/secret/app 和 C:\\Users\\dev\\work 以及 file:///Users/alice/private/x",
    status: "doing",
    priority: "high",
    pinned: true,
    due: "2026-01-10",
    tags: ["前端", "登录"],
    parentId: null,
    poolId: "pool:login",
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
      [note.id]: [{ id: "note-comment-1", body: "这条评论应导出 /Users/alice/comment/path", author: "reviewer" }],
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
      { id: "a1", title: "登录首页", file: "a1.html", relPath: "designs/login/a1.html", width: 1440 },
      { id: "a2", title: "注册页", file: "a2.html", relPath: "designs/login/a2.html", width: 390, height: 844 },
    ]);
    expect(snapshot.designs[0].comments).toEqual([expect.objectContaining({ id: "c-1", number: 1, body: "标题再大一点", status: "pending", artboardId: "a1" })]);

    const copied = path.join(built.dir, "designs", "login");
    const copiedPage = await readFile(path.join(copied, "a1.html"), "utf8");
    expect(copiedPage).toContain("<!doctype html><script>window.__interactive = 1;</script><link rel=\"stylesheet\" href=\"design.css\"><h1>登录</h1>");
    expect(copiedPage).toContain("design-share-frame/1");
    expect(await readFile(path.join(source, "a1.html"), "utf8")).toBe("<!doctype html><script>window.__interactive = 1;</script><link rel=\"stylesheet\" href=\"design.css\"><h1>登录</h1>");
    expect(await readFile(path.join(copied, "design.css"), "utf8")).toBe("body { color: #111; }");
    expect(await readFile(path.join(copied, "references", "logo.svg"), "utf8")).toBe("<svg></svg>");
    await expect(stat(path.join(copied, ".secret"))).rejects.toThrow();
    await expect(stat(path.join(copied, ".git"))).rejects.toThrow();

    expect(built.designSnapshot?.commit).toMatch(/^[0-9a-f]{12}$/);
    expect(built.designSnapshot?.snapshotCreated).toBe(true);
    expect(built.designSnapshot?.previous).toBeNull();

    const records = await listExportRecords({ root });
    expect(records).toHaveLength(1);
    expect(records[0]).toEqual(built.record);
    expect(existsSync(path.join(root, "exports.json"))).toBe(false);
  });

  it("board and pool scopes trim notes, sanitize local paths, strip secrets and copy associated designs", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "pn-report-board-"));
    directories.push(root);
    const source = await designFixture(root);
    const env = { PASEO_HOME: path.join(root, "home") };
    const library = new DesignLibrary(path.join(root, "designs"), { now: () => new Date("2026-02-03T04:05:06.000Z") });
    const noteId = "11111111-1111-4111-8111-111111111111";
    await library.snapshotDesign({ key: `note-${noteId}`, slug: "login", sourceDir: source, title: "登录改造设计" });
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
      workType: "requirement",
    });
    expect(note.comments).toHaveLength(1);
    expect(note.comments[0]).toMatchObject({ id: "note-comment-1", body: "这条评论应导出 <local-path>", author: "reviewer" });
    expect(note.body).toContain("<local-path>");
    const raw = JSON.stringify(snapshot);
    expect(raw).not.toContain("/Users/alice");
    expect(raw).not.toContain("C:\\\\Users");
    expect(raw).not.toContain("file:///");
    expect(raw).not.toContain("sk-secret-should-not-leak");
    expect(raw).not.toContain("provider-secret");
    expect(raw).not.toContain("token-secret");
    expect(raw).not.toContain('"apiKey"');
    expect(raw).not.toContain('"providerKey"');
    expect(raw).not.toContain("22222222-2222-4222-8222-222222222222");

    expect(snapshot.designs).toHaveLength(1);
    expect(snapshot.designs[0]).toMatchObject({
      key: `note-${noteId}`,
      slug: "login",
      snapshotPath: `designs/note-${noteId}/login`,
      exportPath: `designs/note-${noteId}/login`,
    });
    expect(await readFile(path.join(built.dir, "designs", `note-${noteId}`, "login", "a1.html"), "utf8")).toContain("window.__interactive = 1");

    const index = await readFile(path.join(built.dir, "index.html"), "utf8");
    expect(index).toContain("player.html?design=");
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

    const otherItem = { ...board.items[0]!, id: "44444444-4444-4444-8444-444444444444", title: "另一个池的任务", poolId: "pool:other" };
    const filtered = await buildExport({
      scope: "pool",
      poolId: "pool:other",
      include: { notes: true, designs: true, comments: false },
    }, {
      root,
      env,
      library,
      loadBoard: () => ({ boards: [{ ...board, items: [...board.items, otherItem] }] }),
    });
    const filteredSnapshot = JSON.parse(await readFile(path.join(filtered.dir, "snapshot.json"), "utf8"));
    expect(filteredSnapshot.notes.map((item: { title: string }) => item.title)).toEqual(["另一个池的任务"]);
    expect(filteredSnapshot.designs).toEqual([]);
    expect(filtered.record).toMatchObject({ scope: "pool", poolId: "pool:other" });
  });

  it("exports real SQLite workspaces entries with their execution_runs launch pages and pool names", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "pn-report-spaces-"));
    directories.push(root);
    const db = openUnifiedDb(root);
    db.prepare(
      `INSERT INTO projects (id, name, color, sort_order, repo_ids_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run("pool:prj_web", "Web 项目池", "blue", 0, "[]", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z");
    db.prepare(
      `INSERT INTO workspaces (workspace_id, space_key, title, title_updated_at, repo_id, pool_id, state, payload_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "wks_space_1",
      "pool:prj_web",
      "前端 Space",
      "2026-01-01T00:00:00.000Z",
      "prj_web",
      "pool:prj_web",
      "active",
      JSON.stringify({ key: "pool:prj_web", workspaceId: "wks_space_1", title: "前端 Space", projectId: "prj_web", isolation: "local", state: "active" }),
      "2026-01-01T00:00:00.000Z",
      "2026-01-01T00:00:00.000Z",
    );
    const insertRun = db.prepare(
      `INSERT INTO execution_runs (launch_id, item_id, workspace_id, space_id, agent_id, repo_id, stage, bound, workflow_stage, archived_at, error, queued_input_json, payload_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, NULL, NULL, ?, ?, ?)`,
    );
    insertRun.run(
      "launch-1", "11111111-1111-4111-8111-111111111111", "wks_space_1", null, "agent-1", "prj_web", "started", "design", null,
      JSON.stringify({ launchId: "launch-1", itemId: "11111111-1111-4111-8111-111111111111", workspaceId: "wks_space_1", agentId: "agent-1", pageId: "agent-1", workflowStage: "design", stage: "started", createdAt: "2026-01-02T00:00:00.000Z" }),
      "2026-01-02T00:00:00.000Z", "2026-01-02T00:00:00.000Z",
    );
    insertRun.run(
      "launch-2", "", "wks_space_1", null, "agent-2", "prj_web", "archived", null, "2026-01-03T00:00:00.000Z",
      JSON.stringify({ launchId: "launch-2", workspaceId: "wks_space_1", agentId: "agent-2", stage: "archived", archivedAt: "2026-01-03T00:00:00.000Z", createdAt: "2026-01-03T00:00:00.000Z" }),
      "2026-01-03T00:00:00.000Z", "2026-01-03T00:00:00.000Z",
    );
    insertRun.run(
      "launch-3", "", null, "wks_space_1", "agent-3", "prj_web", "started", null, null,
      JSON.stringify({ launchId: "launch-3", workspaceId: null, spaceId: "wks_space_1", agentId: "agent-3", stage: "started", createdAt: "2026-01-04T00:00:00.000Z" }),
      "2026-01-04T00:00:00.000Z", "2026-01-04T00:00:00.000Z",
    );
    const built = await buildExport({
      scope: "board",
      include: { notes: false, designs: false, comments: false, spacePages: true, launches: true },
    }, {
      root,
      env: { PASEO_HOME: path.join(root, "home") },
      loadBoard: () => ({ boards: [{ projectId: "prj_web", revision: 1, items: [{ id: "11111111-1111-4111-8111-111111111111", title: "接入新版登录页", projectId: "prj_web" }] }] as never }),
    });
    const snapshot = JSON.parse(await readFile(path.join(built.dir, "snapshot.json"), "utf8"));
    expect(snapshot.spacePages).toEqual([
      expect.objectContaining({ spaceId: "wks_space_1", spaceTitle: "前端 Space", pageId: "agent-1", stage: "design", status: "started" }),
      expect.objectContaining({ spaceId: "wks_space_1", pageId: "agent-2", status: "archived" }),
      expect.objectContaining({ spaceId: "wks_space_1", pageId: "agent-3", status: "started" }),
    ]);
    expect(snapshot.launches.map((item: { launchId: string }) => item.launchId)).toEqual(["launch-1", "launch-2", "launch-3"]);
  });

  it("packs the task's library design under designs/note-<itemId>/", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "pn-report-active-"));
    directories.push(root);
    const source = await designFixture(root);
    const noteId = "77777777-7777-4777-8777-777777777777";
    const activeDir = path.join(root, "designs", `note-${noteId}`, "result-page");
    await mkdir(activeDir, { recursive: true });
    await writeFile(path.join(activeDir, "design.json"), await readFile(path.join(source, "design.json"), "utf8"), "utf8");
    await writeFile(path.join(activeDir, "a1.html"), "<!doctype html><h1>活跃设计</h1>", "utf8");
    const item = {
      id: noteId, projectId: "prj_web", kind: "task", title: "活跃设计任务", body: "", status: "doing", priority: "normal", pinned: false,
      due: null, tags: [], parentId: null, poolId: "prj_web", repoId: null, workType: "requirement", completedAt: null,
      createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", deletedAt: null, revision: 1,
    } satisfies BoardItem;
    const built = await buildExport({
      scope: "board",
      include: { notes: true, designs: true, comments: false },
    }, {
      root,
      library: new DesignLibrary(path.join(root, "designs")),
      loadBoard: () => ({ boards: [{ projectId: "prj_web", revision: 1, items: [item] }] }),
    });
    const snapshot = JSON.parse(await readFile(path.join(built.dir, "snapshot.json"), "utf8"));
    expect(snapshot.designs).toEqual([expect.objectContaining({
      key: `note-${noteId}`, slug: "result-page", exportPath: `designs/note-${noteId}/result-page`,
    })]);
    expect(await readFile(path.join(built.dir, "designs", `note-${noteId}`, "result-page", "a1.html"), "utf8")).toContain("活跃设计");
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

  it("enforces single-live design shares: reuses shareId, consolidates legacy duplicates, cleans old export dirs, and isolates distinct explicit keys", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "pn-report-single-live-"));
    directories.push(root);
    const sourceA = await designFixture(path.join(root, "src-a"));
    const sourceB = await designFixture(path.join(root, "src-b"));
    const library = new DesignLibrary(path.join(root, "designs"));
    const ensureHub = async () => ({ host: "127.0.0.1", bindHost: "127.0.0.1", port: 18788, reused: true });

    // Seed a legacy duplicate serving record without designKey and another with slug-fallback designKey.
    const legacyDir1 = path.join(root, "exports", "exp-legacy-1");
    const legacyDir2 = path.join(root, "exports", "exp-legacy-2");
    await mkdir(legacyDir1, { recursive: true });
    await mkdir(legacyDir2, { recursive: true });
    await upsertExportRecord({
      id: "exp-legacy-1",
      dir: legacyDir1,
      title: "旧版1",
      scope: "design",
      designSlug: "demo",
      createdAt: "2026-12-20T01:00:00.000Z",
      snapshotAt: "2026-12-20T01:00:00.000Z",
      shareId: "1".repeat(32),
      host: "127.0.0.1",
      port: 18788,
      url: `http://127.0.0.1:18788/s/${"1".repeat(32)}/`,
      status: "serving",
    }, { root });
    await upsertExportRecord({
      id: "exp-legacy-2",
      dir: legacyDir2,
      title: "旧版2",
      scope: "design",
      designKey: "demo",
      designSlug: "demo",
      createdAt: "2026-12-21T01:00:00.000Z",
      snapshotAt: "2026-12-21T01:00:00.000Z",
      shareId: "2".repeat(32),
      host: "127.0.0.1",
      port: 18788,
      url: `http://127.0.0.1:18788/s/${"2".repeat(32)}/`,
      status: "serving",
    }, { root });

    // First publish under note-a consolidates both legacy records and reuses the newest shareId ("2".repeat(32)).
    const first = await publishReport({
      root,
      library,
      local: true,
      ensureHub,
      request: { scope: "design", designDir: sourceA, key: "note-a", slug: "demo", title: "A版 v1" },
    });
    expect(first.url).toContain("2".repeat(32));
    let records = await listExportRecords({ root });
    expect(records.filter(r => r.status === "serving")).toHaveLength(1);
    expect(records[0]).toMatchObject({ designKey: "note-a", designSlug: "demo", shareId: "2".repeat(32) });
    const firstDir = records[0]!.dir;
    expect(await stat(legacyDir1).catch(() => null)).toBeNull();
    expect(await stat(legacyDir2).catch(() => null)).toBeNull();

    // Second publish of the same design reuses the same shareId and removes the previous export folder.
    const second = await publishReport({
      root,
      library,
      local: true,
      ensureHub,
      request: { scope: "design", designDir: sourceA, key: "note-a", slug: "demo", title: "A版 v2" },
    });
    expect(second.url).toBe(first.url);
    records = await listExportRecords({ root });
    expect(records.filter(r => r.status === "serving")).toHaveLength(1);
    expect(records[0]).toMatchObject({ title: "A版 v2", designKey: "note-a", designSlug: "demo", shareId: "2".repeat(32) });
    expect(await stat(firstDir).catch(() => null)).toBeNull();

    // Another design with a distinct explicit key (`note-b`) and same slug (`demo`) gets its own live share.
    const other = await publishReport({
      root,
      library,
      local: true,
      ensureHub,
      request: { scope: "design", designDir: sourceB, key: "note-b", slug: "demo", title: "B版" },
    });
    expect(other.url).not.toBe(second.url);
    records = await listExportRecords({ root });
    expect(records.filter(r => r.status === "serving")).toHaveLength(2);
    expect(isSameDesignShare(records[0]!, "note-b", "demo")).toBe(false);
  });

  it("Wave-1A P1-5: enforces global multi-design export size cap and removes orphan exportDir on mid-export failure", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "pn-report-cap-"));
    directories.push(root);
    const sourceA = await designFixture(path.join(root, "cap-a"));
    const sourceB = await designFixture(path.join(root, "cap-b"));
    // Add ~4 KiB payload to each design so two designs exceed a 6 KiB global bundle cap while each fits alone.
    await writeFile(path.join(sourceA, "payload.txt"), "A".repeat(4096), "utf8");
    await writeFile(path.join(sourceB, "payload.txt"), "B".repeat(4096), "utf8");
    const library = new DesignLibrary(path.join(root, "designs"));
    await library.snapshotDesign({ key: "dsn-cap1", slug: "one", sourceDir: sourceA, title: "Design One" });
    await library.snapshotDesign({ key: "dsn-cap2", slug: "two", sourceDir: sourceB, title: "Design Two" });

    // 1. Multi-design export exceeding maxBundleBytes fails with EXPORT_SIZE_LIMIT_EXCEEDED and cleans up exportDir!
    await expect(
      buildExport(
        { scope: "pool", include: { notes: false, designs: true, comments: false } },
        { root, library, maxBundleBytes: 6000 },
      ),
    ).rejects.toThrow(/EXPORT_SIZE_LIMIT_EXCEEDED/);
    const afterCapEntries = await readdir(path.join(root, "exports")).catch(() => []);
    expect(afterCapEntries).toEqual([]);

    // 2. Late failure after exportDir files are written (e.g. upsertExportRecord failing because boards.sqlite is a directory) cleans up orphan exportDir!
    const brokenRoot = await mkdtemp(path.join(tmpdir(), "pn-report-orphan-"));
    directories.push(brokenRoot);
    await mkdir(path.join(brokenRoot, "boards", "boards.sqlite"), { recursive: true });
    await expect(
      buildExport(
        { scope: "design", designDir: sourceA, key: "dsn-fail1", slug: "one", include: { notes: false, designs: true, comments: false } },
        { root: brokenRoot, library: new DesignLibrary(path.join(brokenRoot, "designs")) },
      ),
    ).rejects.toThrow();
    const orphanEntries = await readdir(path.join(brokenRoot, "exports")).catch(() => []);
    expect(orphanEntries).toEqual([]);
  });
});
