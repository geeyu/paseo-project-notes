import { afterEach, describe, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import { once } from "node:events";
import type * as FsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Deterministic interleavings of two file-lock writers (server/file-lock.ts + server/atomic-io.ts).
const hook = vi.hoisted(() => ({
  reclaim: null as null | (() => Promise<void>),
  commit: null as null | (() => Promise<void>),
}));
vi.mock("node:fs/promises", async importOriginal => {
  const actual = await importOriginal<typeof FsPromises>();
  const fire = async (key: keyof typeof hook) => { const run = hook[key]; hook[key] = null; await run?.(); };
  const open = async (...args: Parameters<typeof actual.open>) => {
    const file = String(args[0]);
    if (file.endsWith(".lock.reclaim")) await fire("reclaim");
    else if (file.endsWith(".tmp")) await fire("commit");
    return actual.open(...args);
  };
  const unlink = async (...args: Parameters<typeof actual.unlink>) => {
    if (String(args[0]).endsWith(".lock")) await fire("reclaim");
    return actual.unlink(...args);
  };
  return { ...actual, open, unlink, default: { ...actual, open, unlink } };
});
const { mkdtemp, readFile, readdir, rm, utimes, writeFile } = await import("node:fs/promises");
const { atomicWriteJson } = await import("../server/atomic-io");
const { withFileLock } = await import("../server/file-lock");

const directories: string[] = [];
afterEach(async () => { hook.reclaim = hook.commit = null; await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true }))); });

async function seeded() {
  const root = await mkdtemp(join(tmpdir(), "project-notes-race-")); directories.push(root);
  const file = join(root, "state.json");
  await writeFile(file, JSON.stringify(["种子"]) + "\n");
  return { root, file, lock: `${file}.lock` };
}
const appendItem = (file: string, lock: string, title: string) =>
  withFileLock(lock, async owned => {
    const items = JSON.parse(await readFile(file, "utf8")) as string[];
    await atomicWriteJson(file, [...items, title], { mode: 0o600, beforeRename: owned });
  });
const titles = async (file: string) => (JSON.parse(await readFile(file, "utf8")) as string[]).sort();
const leftovers = async (root: string) => (await readdir(root)).filter(name => name !== "state.json");

describe("lock interleavings", () => {
  it("lets only one of two writers that found the same dead holder's lock take it over", async () => {
    const { root, file, lock } = await seeded();
    const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" }); await once(child, "exit");
    await writeFile(lock, `${child.pid} 2026-01-01T00:00:00.000Z\n`);
    const old = new Date(Date.now() - 120_000); await utimes(lock, old, old);
    let writeA: Promise<unknown> = Promise.resolve(), holding!: () => void, release!: () => void;
    const aHolds = new Promise<void>(resolve => { holding = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
    hook.reclaim = async () => {
      hook.commit = async () => { holding(); await gate; };
      writeA = appendItem(file, lock, "A");
      await aHolds;
    };
    const writeB = appendItem(file, lock, "B");
    await Promise.race([writeB.catch(() => {}), new Promise(resolve => setTimeout(resolve, 300))]);
    release();
    await Promise.all([writeA, writeB]);
    expect(await titles(file)).toEqual(["A", "B", "种子"]);
    expect(await leftovers(root)).toEqual([]);
  });

  it("refuses to commit, and leaves the lock alone, when its lock was taken over mid-write", async () => {
    const { file, lock } = await seeded();
    const foreign = JSON.stringify({ pid: process.pid, token: "another-writer", host: "elsewhere", ns: null, start: null, at: new Date().toISOString() }) + "\n";
    hook.commit = async () => { await writeFile(lock, foreign); };
    await expect(appendItem(file, lock, "不该保存")).rejects.toThrow(/锁被其他进程接管/);
    expect(await titles(file)).toEqual(["种子"]);
    expect(await readFile(lock, "utf8")).toBe(foreign);
  });
});
