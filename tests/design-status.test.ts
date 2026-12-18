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

  it("finds the design bound to a task's Space when the registry key is the workspace", async () => {
    const repo = await mkdtemp(join(tmpdir(), "notes-designs-"));
    await run("git", ["init", "-q", "--initial-branch=designs", repo]);
    await run("git", ["-C", repo, "-c", "user.name=notes", "-c", "user.email=notes@example.com", "commit", "--allow-empty", "-qm", "init"]);
    const root = await home({ repo, entries: {
      "ws-622f6d5cd2b0": { designKey: "ws-622f6d5cd2b0", noteId: null, state: "active", lastCommit: "da56a70", updatedAt: "2026-12-18T00:00:00.000Z", workspaceIds: ["wks_ba205f1fa624c15f"] },
    } });
    const linked = new DesignStatusService({
      registryFile: () => designRegistryFile(root), defaultRepo: () => repo,
      noteWorkspaces: async () => new Map([[itemId, new Set(["wks_ba205f1fa624c15f"])]]),
    });
    expect(await linked.status([itemId, otherId])).toEqual({
      [itemId]: { branch: "designs", commit: "da56a70", updatedAt: "2026-12-18T06:00:00.000Z".slice(0, 10) + "T00:00:00.000Z" },
      [otherId]: null,
    });
  });

  it("reads launch records for the task's Space when no explicit link is given", async () => {
    const repo = await mkdtemp(join(tmpdir(), "notes-designs-"));
    const root = await home({ repo, entries: {
      "ws-aaaaaaaabbbb": { designKey: "ws-aaaaaaaabbbb", noteId: null, state: "active", lastCommit: "abc1234", updatedAt: "2026-12-18T00:00:00.000Z", workspaceIds: ["wks_1"] },
    } });
    await mkdir(join(root, "plugin-data", "project-notes", "launches"), { recursive: true });
    await writeFile(join(root, "plugin-data", "project-notes", "launches", "launch-1.json"), JSON.stringify({ itemId, workspaceId: "wks_1", stage: "started", archivedAt: null }));
    const previous = process.env.PASEO_HOME;
    process.env.PASEO_HOME = root;
    try {
      const status = await new DesignStatusService({ registryFile: () => designRegistryFile(root), defaultRepo: () => repo }).status([itemId]);
      expect(status[itemId]).toMatchObject({ commit: "abc1234" });
    } finally {
      if (previous === undefined) delete process.env.PASEO_HOME; else process.env.PASEO_HOME = previous;
    }
  });

  it("falls back to the legacy design-canvas registry when the new registry file is absent", async () => {
    const repo = await mkdtemp(join(tmpdir(), "notes-designs-"));
    const root = await home();
    const legacyFile = join(root, "plugin-data", "design-canvas", "registry.json");
    await mkdir(join(legacyFile, ".."), { recursive: true });
    await writeFile(legacyFile, JSON.stringify({ repo, entries: {
      [`note-${itemId}`]: { designKey: `note-${itemId}`, noteId: itemId, state: "active", lastCommit: "abc1234", updatedAt: "2026-12-18T00:00:00.000Z" },
    } }));
    const previous = process.env.PASEO_HOME;
    process.env.PASEO_HOME = root;
    try {
      const status = await new DesignStatusService({ defaultRepo: () => join(root, "missing-repo") }).status([itemId]);
      expect(status[itemId]).toMatchObject({ commit: "abc1234", updatedAt: "2026-12-18T00:00:00.000Z" });
    } finally {
      if (previous === undefined) delete process.env.PASEO_HOME; else process.env.PASEO_HOME = previous;
    }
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
