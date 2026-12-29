import { afterEach, describe, expect, it } from "vitest";
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { atomicWriteJson } from "../server/atomic-io";
import { withFileLock } from "../server/file-lock";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

async function seeded() {
  const root = await mkdtemp(join(tmpdir(), "project-notes-race-"));
  directories.push(root);
  const file = join(root, "state.json");
  await writeFile(file, JSON.stringify(["种子"]) + "\n");
  return { root, file, lock: `${file}.lock` };
}

const appendItem = (file: string, lock: string, title: string, onBeforeCommit?: () => Promise<void>) =>
  withFileLock(
    lock,
    async owned => {
      const items = JSON.parse(await readFile(file, "utf8")) as string[];
      await atomicWriteJson(file, [...items, title], {
        mode: 0o600,
        beforeRename: async () => {
          await onBeforeCommit?.();
          await owned();
        },
      });
    },
    { waitMs: 10_000, staleMs: 5_000 },
  );

const titles = async (file: string) => (JSON.parse(await readFile(file, "utf8")) as string[]).sort();
const leftovers = async (root: string) => (await readdir(root)).filter(name => name !== "state.json");

describe("proper-lockfile lock interleavings", () => {
  it("serializes concurrent writers reclaiming the same stale lock without losing writes", async () => {
    const { root, file, lock } = await seeded();
    await mkdir(lock);
    const old = new Date(Date.now() - 15_000);
    await utimes(lock, old, old);

    await Promise.all([
      appendItem(file, lock, "A"),
      appendItem(file, lock, "B"),
      appendItem(file, lock, "C"),
    ]);

    expect(await titles(file)).toEqual(["A", "B", "C", "种子"]);
    expect(await leftovers(root)).toEqual([]);
  });

  it("refuses to commit, and leaves the lock alone, when its lock was taken over mid-write", async () => {
    const { file, lock } = await seeded();
    let foreignIno = 0n;
    await expect(
      appendItem(file, lock, "不该保存", async () => {
        await rm(lock, { recursive: true, force: true });
        await mkdir(lock);
        foreignIno = (await lstat(lock, { bigint: true })).ino;
      }),
    ).rejects.toThrow(/锁被其他进程接管/);
    expect(await titles(file)).toEqual(["种子"]);
    expect((await lstat(lock, { bigint: true })).ino).toBe(foreignIno);
  });
});
