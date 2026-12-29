import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, lstat, mkdir, mkdtemp, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { build } from "esbuild";
import { BoardStore } from "../server/store";
import { acquireFileLock, isFileLockHeld } from "../server/file-lock";
import { DashboardService, ProjectDirectory } from "../server/dashboard";
import { closeUnifiedDb, getMetaInt, openUnifiedDb, unifiedDbPath } from "../server/unified-db";
import type { NoteFields } from "../shared/board";

const run = promisify(execFile);
const fields: NoteFields = { kind: "idea", title: "锁", body: "", status: "todo", priority: "normal", pinned: false };
const directories: string[] = [];
const children: ReturnType<typeof spawn>[] = [];
const stores: BoardStore[] = [];
afterEach(async () => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
  for (const s of stores.splice(0)) s.close();
  closeUnifiedDb();
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })));
});
async function temp(prefix: string) { const path = await mkdtemp(join(tmpdir(), prefix)); directories.push(path); return path; }
const create = (title: string) => ({ type: "create" as const, fields: { ...fields, title } });
const ago = async (file: string, ms: number) => { const when = new Date(Date.now() - ms); await utimes(file, when, when); };

describe("SQLite WAL cross-process locking on BoardStore", () => {
  it("waits for another process's exclusive SQLite transaction and proceeds once committed", async () => {
    const root = await temp("project-notes-wal-lock-");
    const store = new BoardStore(root, { waitMs: 3_000 });
    stores.push(store);
    await store.write({ projectId: "project-a", requestId: "seed-wal-1", operation: { type: "create", fields } });

    const readyFile = join(root, "holder-ready");
    const releaseFile = join(root, "holder-release");
    const holder = spawn(process.execPath, ["-e", `
      const { DatabaseSync } = require("node:sqlite");
      const fs = require("node:fs");
      const db = new DatabaseSync(process.argv[1]);
      db.exec("BEGIN EXCLUSIVE");
      fs.writeFileSync(process.argv[2], "locked");
      const timer = setInterval(() => {
        if (fs.existsSync(process.argv[3])) {
          db.exec("COMMIT");
          db.close();
          clearInterval(timer);
        }
      }, 25);
    `, store.dbPath, readyFile, releaseFile], { stdio: "ignore" });
    children.push(holder);
    await vi.waitFor(async () => { await stat(readyFile); }, { timeout: 5_000 });

    let settled = false;
    const write = store.write({ projectId: "project-a", requestId: "after-release", operation: { type: "create", fields } }).finally(() => { settled = true; });
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(settled).toBe(false);

    const exited = once(holder, "exit");
    await writeFile(releaseFile, "go");
    expect((await write).board.items).toHaveLength(2);
    await exited;
  });

  it("gives up with a clear message when another writer holds a SQLite transaction past waitMs", async () => {
    const root = await temp("project-notes-wal-busy-");
    const store = new BoardStore(root, { waitMs: 180 });
    stores.push(store);
    await store.write({ projectId: "project-a", requestId: "seed-busy", operation: { type: "create", fields } });

    const readyFile = join(root, "holder-ready");
    const holder = spawn(process.execPath, ["-e", `
      const { DatabaseSync } = require("node:sqlite");
      const fs = require("node:fs");
      const db = new DatabaseSync(process.argv[1]);
      db.exec("BEGIN EXCLUSIVE");
      fs.writeFileSync(process.argv[2], "locked");
      setInterval(() => {}, 1000);
    `, store.dbPath, readyFile], { stdio: "ignore" });
    children.push(holder);
    await vi.waitFor(async () => { await stat(readyFile); }, { timeout: 5_000 });

    await expect(store.write({ projectId: "project-a", requestId: "blocked-write", operation: { type: "create", fields } })).rejects.toThrow(/正被另一个进程修改/);
    holder.kill("SIGKILL");
    await once(holder, "exit");
    // OS kernel releases the SQLite lock immediately on process exit; subsequent writes succeed with zero stale lock files.
    const next = await store.write({ projectId: "project-a", requestId: "after-crash", operation: create("持有者崩溃后") });
    expect(next.board.items).toHaveLength(2);
    expect((await readdir(root)).filter(name => name.endsWith(".lock") || name.endsWith(".tmp"))).toEqual([]);
  });
});

describe("file-lock primitives (proper-lockfile)", () => {
  it("blocks on fresh locks, reports isFileLockHeld accurately, and reclaims stale locks after staleMs", async () => {
    const root = await temp("project-notes-lock-");
    const lock = join(root, "probe.lock");

    // Pre-existing fresh legacy file blocks acquisition until stale.
    await writeFile(lock, "garbage\n");
    expect(await isFileLockHeld(lock, { staleMs: 5_000 })).toBe(true);
    await expect(acquireFileLock(lock, { waitMs: 80, staleMs: 5_000 })).rejects.toThrow(/正被另一个进程修改/);
    await ago(lock, 6_000);
    expect(await isFileLockHeld(lock, { staleMs: 5_000 })).toBe(false);
    const reclaimed = await acquireFileLock(lock, { waitMs: 500, staleMs: 5_000 });
    expect(await isFileLockHeld(lock, { staleMs: 5_000 })).toBe(true);
    await reclaimed.release();
    expect(await isFileLockHeld(lock, { staleMs: 5_000 })).toBe(false);
    await expect(stat(lock)).rejects.toThrow();

    // Stale lock directory is also reclaimed atomically.
    await mkdir(lock);
    await ago(lock, 6_000);
    const taken = await acquireFileLock(lock, { waitMs: 500, staleMs: 5_000 });
    await taken.release();
    await expect(stat(lock)).rejects.toThrow();
  });

  it("checks owned() before commit and leaves a taken-over lock alone on release", async () => {
    const root = await temp("project-notes-lock-");
    const lock = join(root, "probe.lock");
    const handle = await acquireFileLock(lock, { waitMs: 500, staleMs: 60_000 });
    await handle.owned();
    // Simulate another writer taking over the lock directory (new inode).
    await rm(lock, { recursive: true, force: true });
    await mkdir(lock);
    const foreignIno = (await lstat(lock, { bigint: true })).ino;
    await expect(handle.owned()).rejects.toThrow(/锁被其他进程接管/);
    await handle.release();
    expect((await lstat(lock, { bigint: true })).ino).toBe(foreignIno);
    await rm(lock, { recursive: true, force: true });
  });
});

describe("taxonomy seeding across processes via SQLite WAL", () => {
  it("serializes the first pool seeding in SQLite WAL so two processes never write twice and leave zero lock/JSON files", async () => {
    const home = await temp("project-notes-taxonomy-");
    const out = await temp("project-notes-taxonomy-build-");
    const bundle = join(out, "taxonomy.mjs");
    const script = join(out, "seed.mjs");
    const esmCjsBanner = "import { createRequire as __paseoCreateRequire } from 'node:module'; const require = __paseoCreateRequire(import.meta.url);";
    await build({
      entryPoints: [join(__dirname, "..", "server", "taxonomy.ts")],
      bundle: true,
      platform: "node",
      target: "node22",
      format: "esm",
      outfile: bundle,
      banner: { js: esmCjsBanner },
      logLevel: "silent",
    });
    await writeFile(script, `import { writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
const { TaxonomyStore } = await import(pathToFileURL(process.argv[2]).href);
const store = new TaxonomyStore(process.argv[3]);
await writeFile(process.argv[4], "ready");
const result = await store.read([{ id: "__inbox__", name: "收集箱" }, { id: "prj_web", name: "Web 应用" }]);
console.log(JSON.stringify({ revision: result.revision, pools: result.pools.map(pool => [pool.id, pool.name]) }));
`);

    // Initialize the v2 SQLite database, then hold an exclusive write lock in a separate process
    // while both seeding children race to acquire `BEGIN IMMEDIATE`.
    openUnifiedDb(home);
    closeUnifiedDb(home);
    const dbPath = unifiedDbPath(home);
    const holderReady = join(home, "holder-ready");
    const holderRelease = join(home, "holder-release");
    const holder = spawn(process.execPath, ["-e", `
      const { DatabaseSync } = require("node:sqlite");
      const fs = require("node:fs");
      const db = new DatabaseSync(process.argv[1]);
      db.exec("BEGIN IMMEDIATE");
      fs.writeFileSync(process.argv[2], "locked");
      const timer = setInterval(() => {
        if (fs.existsSync(process.argv[3])) {
          db.exec("COMMIT");
          db.close();
          clearInterval(timer);
        }
      }, 25);
    `, dbPath, holderReady, holderRelease], { stdio: "ignore" });
    children.push(holder);
    await vi.waitFor(async () => { await stat(holderReady); }, { timeout: 5_000 });

    const child = (ready: string) => {
      const proc = spawn(process.execPath, [script, bundle, home, ready], { stdio: ["ignore", "pipe", "inherit"] });
      children.push(proc);
      let output = "";
      proc.stdout.on("data", chunk => { output += chunk; });
      return { proc, closed: once(proc, "close"), output: () => output };
    };
    const readyA = join(home, "ready-a");
    const readyB = join(home, "ready-b");
    const a = child(readyA);
    const b = child(readyB);
    await vi.waitFor(async () => { await stat(readyA); await stat(readyB); }, { timeout: 5_000 });
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(a.proc.exitCode).toBeNull();
    expect(b.proc.exitCode).toBeNull();

    const holderExited = once(holder, "exit");
    await writeFile(holderRelease, "go");
    await Promise.all([holderExited, a.closed, b.closed]);

    const expected = { revision: 1, pools: [["__inbox__", "收集箱"], ["prj_web", "Web 应用"]] };
    expect(JSON.parse(a.output().trim())).toEqual(expected);
    expect(JSON.parse(b.output().trim())).toEqual(expected);

    const db = openUnifiedDb(home);
    expect(getMetaInt(db, "taxonomy_revision", 0)).toBe(1);
    const rows = db.prepare("SELECT id, name FROM projects ORDER BY sort_order ASC").all();
    expect(rows).toEqual([
      { id: "__inbox__", name: "收集箱" },
      { id: "prj_web", name: "Web 应用" },
    ]);
    const files = await readdir(home);
    expect(files.filter(name => name.endsWith(".lock") || name === "taxonomy.json")).toEqual([]);
  });
});

describe("bin/notes.mjs processes and the plugin store", () => {
  let cli = "", bin = "";
  beforeAll(async () => {
    const out = await mkdtemp(join(tmpdir(), "project-notes-cli-build-"));
    cli = join(out, "notes.mjs"); bin = join(out, "bin");
    await build({ entryPoints: [join(__dirname, "..", "server", "cli.ts")], bundle: true, platform: "node", target: "node22", format: "esm", outfile: cli, banner: { js: "#!/usr/bin/env node\nimport { createRequire as __paseoCreateRequire } from 'node:module'; const require = __paseoCreateRequire(import.meta.url);" }, logLevel: "silent" });
    await mkdir(bin);
    await writeFile(join(bin, "paseo"), "#!/bin/sh\necho '[{\"projectId\":\"prj_cli\",\"name\":\"CLI 项目\",\"path\":\"/nonexistent/cli\"}]'\n");
    await chmod(join(bin, "paseo"), 0o755);
  });
  afterAll(async () => { if (cli) await rm(join(cli, ".."), { recursive: true, force: true }); });

  it("keeps history out of default CLI JSON and fetches it only for show --history", async () => {
    const home = await temp("project-notes-cli-history-");
    await mkdir(join(home, "plugin-data/paseo-project-notes"), { recursive: true });
    await writeFile(join(home, "plugin-data/paseo-project-notes/i18n-state.json"), JSON.stringify({ setting: "zh-CN", device: "zh-CN" }));
    const env = { ...process.env, PASEO_HOME: home, PATH: `${bin}:${process.env.PATH}` };
    const json = async (...args: string[]) => JSON.parse((await run(process.execPath, [cli, ...args, "--json"], { env })).stdout);
    const created = await json("add", "--project", "inbox", "--title", "命令行历史", "--body", "原来的完整正文");
    await json("update", created.itemId, "--body", "现在的正文");
    const listed = await json("list", "--project", "inbox");
    expect(listed.items[0]).toMatchObject({ body: "现在的正文", historyCount: 1 });
    expect(listed.items[0]).not.toHaveProperty("history"); expect(listed.items[0]).not.toHaveProperty("historyKeys");
    const shown = await json("show", created.itemId);
    expect(shown).not.toHaveProperty("history"); expect(JSON.stringify(shown)).not.toContain("原来的完整正文");
    expect((await json("show", created.itemId, "--history")).history).toEqual([expect.objectContaining({ body: "原来的完整正文", revision: 1 })]);
    const human = (await run(process.execPath, [cli, "show", created.itemId, "--history"], { env })).stdout;
    expect(human).toContain("第 1 版"); expect(human).toContain("原来的完整正文");

    // Simulate missing history row directly in SQLite (`task_history`) and verify CLI warns clearly.
    const db = new DatabaseSync(join(home, "plugin-data", "paseo-project-notes", "boards", "boards.sqlite"));
    db.prepare("DELETE FROM task_history WHERE task_id = ?").run(created.itemId);
    db.close();
    expect(await json("show", created.itemId, "--history")).toMatchObject({ body: "现在的正文", history: [], historyMissing: true, historyMissingCount: 1 });
    const missing = (await run(process.execPath, [cli, "show", created.itemId, "--history"], { env })).stdout;
    expect(missing).toContain("放弃缺失的快照并继续"); expect(missing).toContain("当前正文仍保留");
  }, 20_000);

  it("serializes concurrent CLI processes and in-process writes, and the dashboard sees every CLI write", async () => {
    const home = await temp("project-notes-cli-home-");
    await mkdir(join(home, "plugin-data/paseo-project-notes"), { recursive: true });
    await writeFile(join(home, "plugin-data/paseo-project-notes/i18n-state.json"), JSON.stringify({ setting: "zh-CN", device: "zh-CN" }));
    const env = { ...process.env, PASEO_HOME: home, PATH: `${bin}:${process.env.PATH}` };
    const store = new BoardStore(join(home, "plugin-data", "paseo-project-notes", "boards"));
    stores.push(store);
    const projects = { projects: { list: async () => ({ projects: [] }), subscribe: () => () => {} } };
    const dashboard = new DashboardService(store, new ProjectDirectory());
    const first = await dashboard.read(projects as never);
    const cliWrites = Array.from({ length: 5 }, (_, index) => run(process.execPath, [cli, "add", "--project", "inbox", "--kind", "idea", "--title", `命令行 ${index}`, "--json"], { env }));
    const pluginWrites = Array.from({ length: 5 }, (_, index) => store.write({ projectId: "__inbox__", requestId: `plugin-${index}`, operation: { type: "create", fields: { ...fields, title: `插件 ${index}` } } }));
    const results = await Promise.all([...cliWrites, ...pluginWrites]);
    expect(results.slice(0, 5).map(result => JSON.parse((result as { stdout: string }).stdout).projectId)).toEqual(Array(5).fill("__inbox__"));
    const board = await store.read("__inbox__");
    expect(board.items).toHaveLength(10);
    expect(board.revision).toBe(10);
    expect(new Set(board.items.map(item => item.title)).size).toBe(10);
    const boardsDir = join(home, "plugin-data", "paseo-project-notes", "boards");
    expect((await readdir(boardsDir)).filter(name => name.endsWith(".lock") || name.endsWith(".tmp"))).toEqual([]);
    const next = await dashboard.read(projects as never, first.revision);
    expect(next.unchanged).toBeFalsy();
    expect(next.revision).not.toBe(first.revision);
    await run(process.execPath, [cli, "add", "--project", "inbox", "--title", "最后一条", "--json"], { env });
    const last = await dashboard.read(projects as never, next.revision);
    expect(last.unchanged).toBeFalsy();
    if (last.unchanged) return;
    expect(last.boards.map(b => b.items.length)).toEqual([11]);
    const { stdout } = await run(process.execPath, [cli, "list", "--project", "inbox", "--json"], { env });
    expect(JSON.parse(stdout).total).toBe(11);
  }, 30_000);
});
