import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SpaceEntry } from "../shared/spaces-schema";
import { SpaceStore } from "../server/space-store";
import { closeUnifiedDb, getMetaInt, openUnifiedDb, unifiedDbPath } from "../server/unified-db";

describe("SpaceStore (SQLite WAL v2 workspaces + workspace_events)", () => {
  let root: string;
  let store: SpaceStore;

  const sampleEntry = (patch: Partial<SpaceEntry> = {}): SpaceEntry => ({
    key: "pool:alpha",
    workspaceId: "wks_alpha",
    title: "Alpha Space",
    projectId: "repo_1",
    poolId: "pool:alpha",
    isolation: "local",
    state: "active",
    createdAt: "2026-12-29T08:00:00.000Z",
    updatedAt: "2026-12-29T08:00:00.000Z",
    ...patch,
  });

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "project-notes-space-store-v2-"));
    store = new SpaceStore(root);
  });

  afterEach(() => {
    closeUnifiedDb(root);
    rmSync(root, { recursive: true, force: true });
  });

  it("returns empty SpacesFile without creating boards.sqlite or spaces.json on cold read", async () => {
    const empty = await store.read();
    expect(empty).toEqual({ version: 1, entries: {}, log: [] });
    expect(existsSync(path.join(root, "spaces.json"))).toBe(false);
    expect(existsSync(path.join(root, "spaces.json.lock"))).toBe(false);
    expect(existsSync(unifiedDbPath(root))).toBe(false);
  });

  it("persists entries and log into normalized workspaces + workspace_events tables with zero JSON or lock files", async () => {
    await store.update(file => {
      file.entries["pool:alpha"] = sampleEntry();
      file.log.push({
        at: "2026-12-29T08:30:00.000Z",
        workspaceId: "wks_alpha",
        key: "pool:alpha",
        reason: "manual-close",
        archivedPages: 2,
      });
    });

    expect(existsSync(path.join(root, "spaces.json"))).toBe(false);
    expect(existsSync(path.join(root, "spaces.json.lock"))).toBe(false);

    const db = openUnifiedDb(root);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'state_documents'").get()).toBeUndefined();
    expect(getMetaInt(db, "spaces_revision", 0)).toBe(1);

    const wsRow = db
      .prepare("SELECT workspace_id, space_key, repo_id, pool_id, state FROM workspaces WHERE workspace_id = ?")
      .get("wks_alpha") as { workspace_id: string; space_key: string; repo_id: string; pool_id: string; state: string };
    expect(wsRow).toEqual({
      workspace_id: "wks_alpha",
      space_key: "pool:alpha",
      repo_id: "repo_1",
      pool_id: "pool:alpha",
      state: "active",
    });

    const eventRows = db.prepare("SELECT space_key, workspace_id, event_type FROM workspace_events").all();
    expect(eventRows).toEqual([
      { space_key: "pool:alpha", workspace_id: "wks_alpha", event_type: "manual-close" },
    ]);

    // Survives simulated process restart
    closeUnifiedDb(root);
    const reloaded = new SpaceStore(root);
    const file = await reloaded.read();
    expect(file.entries["pool:alpha"]).toEqual(sampleEntry());
    expect(file.log).toEqual([
      {
        at: "2026-12-29T08:30:00.000Z",
        workspaceId: "wks_alpha",
        key: "pool:alpha",
        reason: "manual-close",
        archivedPages: 2,
      },
    ]);
  });

  it("handles entry removal, workspace replacement, and concurrent updates cleanly across sibling instances", async () => {
    const storeA = new SpaceStore(root);
    const storeB = new SpaceStore(root);

    await Promise.all([
      storeA.update(file => {
        file.entries["pool:a"] = sampleEntry({ key: "pool:a", workspaceId: "wks_a", poolId: "pool:a" });
      }),
      storeB.update(file => {
        file.entries["pool:b"] = sampleEntry({ key: "pool:b", workspaceId: "wks_b", poolId: "pool:b" });
      }),
    ]);

    const afterConcurrent = await storeA.read();
    expect(Object.keys(afterConcurrent.entries).sort()).toEqual(["pool:a", "pool:b"]);

    // Replace workspaceId for pool:a and purge pool:b
    await storeB.update(file => {
      file.entries["pool:a"] = sampleEntry({ key: "pool:a", workspaceId: "wks_a_v2", poolId: "pool:a" });
      delete file.entries["pool:b"];
      file.log.push({
        at: "2026-12-29T09:00:00.000Z",
        workspaceId: "wks_b",
        key: "pool:b",
        reason: "pool-deleted",
        archivedPages: 0,
      });
    });

    // Sibling instance invalidates cache via spaces_revision automatically
    const latest = await storeA.read();
    expect(Object.keys(latest.entries)).toEqual(["pool:a"]);
    expect(latest.entries["pool:a"]?.workspaceId).toBe("wks_a_v2");
    expect(latest.log).toHaveLength(1);
  });
});
