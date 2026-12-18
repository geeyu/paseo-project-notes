import { afterEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { DesignStatusService, designRegistryFile } from "../server/design-status";
import type { LaunchRecord } from "../shared/launch";

const run = promisify(execFile);
const homes: string[] = [];
afterEach(async () => { await Promise.all(homes.splice(0).map(home => rm(home, { recursive: true, force: true }))); });

const itemId = "11111111-1111-4111-8111-111111111111";
const otherId = "22222222-2222-4222-8222-222222222222";

/** A throwaway PASEO_HOME, with a registry written only when the case wants one. */
async function home(registry?: unknown): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), "notes-design-"));
  homes.push(home);
  if (registry !== undefined) {
    const file = designRegistryFile(home);
    await mkdir(join(file, ".."), { recursive: true });
    await writeFile(file, JSON.stringify(registry));
  }
  return home;
}

const service = (home: string, repo: string | null = null) => new DesignStatusService({
  registryFile: () => designRegistryFile(home), defaultRepo: () => repo ?? join(home, "missing-repo"),
});

describe("design status", () => {
  it("answers null for every note when the design canvas has no registry", async () => {
    expect(await service(await home()).status([itemId, otherId])).toEqual({ [itemId]: null, [otherId]: null });
  });

  it("reports the branch and the last commit of the note's design, null for a note without one", async () => {
    const repo = await mkdtemp(join(tmpdir(), "notes-designs-"));
    await run("git", ["init", "-q", "--initial-branch=works", repo]);
    await run("git", ["-C", repo, "-c", "user.name=notes", "-c", "user.email=notes@example.com", "commit", "--allow-empty", "-qm", "init"]);
    const root = await home({ repo, entries: {
      [`note-${itemId}`]: { designKey: `note-${itemId}`, noteId: itemId, state: "active", lastCommit: "0123456789abcdef", updatedAt: "2026-12-01T00:00:00.000Z" },
      [`note-${otherId}`]: { designKey: `note-${otherId}`, noteId: otherId, state: "purged", lastCommit: "fedcba9876543210", updatedAt: "2026-11-01T00:00:00.000Z" },
    } });
    expect(await service(root).status([itemId, otherId])).toEqual({
      [itemId]: { branch: "works", commit: "0123456789abcdef", updatedAt: "2026-12-01T00:00:00.000Z" },
      [otherId]: null,
    });
  });

  it("keeps the commit when the repository cannot be read, and never reports an unknown note", async () => {
    const root = await home({ repo: join(tmpdir(), "no-such-design-repo"), entries: {
      [`note-${itemId}`]: { designKey: `note-${itemId}`, noteId: itemId, state: "active", lastCommit: null, updatedAt: "2026-12-01T00:00:00.000Z" },
    } });
    expect(await service(root).status([itemId, otherId, itemId])).toEqual({
      [itemId]: { branch: null, commit: null, updatedAt: "2026-12-01T00:00:00.000Z" },
      [otherId]: null,
    });
  });
});
