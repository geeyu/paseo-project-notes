import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SpaceStore } from "../server/space-store";
import { closeUnifiedDb, openUnifiedDb } from "../server/unified-db";
import { getDefaultWorkspaceTitleCache, WorkspaceTitleCache } from "../server/workspace-titles";

describe("WorkspaceTitleCache (SQLite WAL v2 workspaces table)", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "project-notes-ws-titles-v2-"));
  });

  afterEach(() => {
    closeUnifiedDb(root);
    rmSync(root, { recursive: true, force: true });
  });

  it("persists real workspace titles directly in workspaces(title, title_updated_at) with zero JSON files", async () => {
    const cache = new WorkspaceTitleCache({ root });
    expect(cache.remember("wks_fca26b16c441465b", "wks_fca26b16c441465b", "新对话")).toBe(false);
    expect(await cache.get("wks_fca26b16c441465b")).toBeNull();

    expect(cache.remember("wks_fca26b16c441465b", "wks_fca26b16c441465b", "SQLite v2 架构演进")).toBe(true);
    expect(cache.remember("wks_fca26b16c441465b", "SQLite v2 架构演进")).toBe(false);
    await cache.flush();
    cache.dispose();

    expect(existsSync(path.join(root, "workspace-titles.json"))).toBe(false);

    const db = openUnifiedDb(root);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'state_documents'").get()).toBeUndefined();
    const row = db
      .prepare("SELECT workspace_id, title, title_updated_at FROM workspaces WHERE workspace_id = ?")
      .get("wks_fca26b16c441465b") as { workspace_id: string; title: string; title_updated_at: string } | undefined;
    expect(row?.title).toBe("SQLite v2 架构演进");
    expect(typeof row?.title_updated_at).toBe("string");

    closeUnifiedDb(root);
    const reloaded = new WorkspaceTitleCache({ root });
    expect(await reloaded.get("wks_fca26b16c441465b")).toBe("SQLite v2 架构演进");
    const snap = await reloaded.snapshot();
    expect(snap.get("wks_fca26b16c441465b")).toBe("SQLite v2 架构演进");
    reloaded.dispose();
  });

  it("prunes excess titles by maxEntries WITHOUT deleting active space_key rows", async () => {
    const spaces = new SpaceStore(root);
    await spaces.update(file => {
      file.entries["pool:core"] = {
        key: "pool:core",
        workspaceId: "wks_managed_1",
        title: "Core Space",
        projectId: "repo_core",
        poolId: "pool:core",
        isolation: "local",
        state: "active",
        createdAt: "2026-12-29T00:00:00.000Z",
        updatedAt: "2026-12-29T00:00:00.000Z",
      };
    });

    const cache = new WorkspaceTitleCache({ root, maxEntries: 2 });
    cache.remember("wks_managed_1", "受管空间旧标题");
    cache.remember("wks_temp_1", "临时会话标题 1");
    await cache.flush();

    // Flush two newer titles so SQLite-level maxEntries pruning evicts both wks_managed_1 (has space_key) and wks_temp_1 (title-only)
    cache.remember("wks_temp_2", "临时会话标题 2");
    cache.remember("wks_temp_3", "临时会话标题 3");
    await cache.flush();
    cache.dispose();

    // Only the newest 2 titles remain in WorkspaceTitleCache
    const reloaded = new WorkspaceTitleCache({ root, maxEntries: 2 });
    const snap = await reloaded.snapshot();
    expect([...snap.keys()].sort()).toEqual(["wks_temp_2", "wks_temp_3"]);
    reloaded.dispose();

    // Active space_key row MUST still exist intact in workspaces and SpaceStore!
    const spaceFile = await spaces.read();
    expect(spaceFile.entries["pool:core"]?.workspaceId).toBe("wks_managed_1");
    expect(spaceFile.entries["pool:core"]?.poolId).toBe("pool:core");

    // Title-only evicted row (wks_temp_1) was cleanly deleted from workspaces
    const db = openUnifiedDb(root);
    expect(db.prepare("SELECT * FROM workspaces WHERE workspace_id = ?").get("wks_temp_1")).toBeUndefined();
    const managedRow = db
      .prepare("SELECT space_key, pool_id, title, title_updated_at FROM workspaces WHERE workspace_id = ?")
      .get("wks_managed_1") as { space_key: string | null; pool_id: string | null; title: string | null; title_updated_at: string | null } | undefined;
    expect(managedRow).toEqual({
      space_key: "pool:core",
      pool_id: "pool:core",
      title: null,
      title_updated_at: null,
    });
  });

  it("propagates updates across sibling cache instances and supports default singleton hot-reload", async () => {
    const cacheA = new WorkspaceTitleCache({ root });
    const cacheB = new WorkspaceTitleCache({ root });

    cacheA.remember("wks_shared", "初版标题");
    await cacheA.flush();
    expect(await cacheB.get("wks_shared")).toBe("初版标题");

    cacheB.remember("wks_shared", "跨实例更新标题");
    await cacheB.flush();
    expect(await cacheA.get("wks_shared")).toBe("跨实例更新标题");
    cacheA.dispose();
    cacheB.dispose();

    const first = getDefaultWorkspaceTitleCache({ PASEO_HOME: root });
    first.remember("wks_singleton_1", "单例标题 1");
    await first.flush();
    first.dispose();
    expect(first.isDisposed()).toBe(true);

    const second = getDefaultWorkspaceTitleCache({ PASEO_HOME: root });
    expect(second).not.toBe(first);
    expect(second.isDisposed()).toBe(false);
    expect(await second.get("wks_singleton_1")).toBe("单例标题 1");
    second.dispose();
  });
});
