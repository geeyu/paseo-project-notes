import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { designRef, isIndependentDesignKey, parseDesignRef } from "../shared/links";
import { generateDesignKey, LinkStore } from "../server/links";

describe("LinkStore and links.json graph", () => {
  let root: string;
  let store: LinkStore;

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "project-notes-links-"));
    store = new LinkStore({ file: path.join(root, "links.json") });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("generates independent dsn-* keys and parses design references", () => {
    const key = generateDesignKey();
    expect(isIndependentDesignKey(key)).toBe(true);
    expect(isIndependentDesignKey("note-123")).toBe(false);
    expect(isIndependentDesignKey("ws-abcdef123456")).toBe(false);
    const ref = designRef(key, "arch-v1");
    expect(parseDesignRef(ref)).toEqual({ key, slug: "arch-v1" });
    expect(parseDesignRef("no-slash")).toBeNull();
    expect(parseDesignRef("note-1/.trash")).toBeNull();
    expect(parseDesignRef("..\\..\\x/slug")).toBeNull();
  });

  it("refuses empty-filter unlink so the graph cannot be accidentally wiped", async () => {
    await store.link({ relation: "design_task", fromType: "design", fromId: "dsn-11223344/a", toType: "task", toId: "t1" });
    await expect(store.unlink({})).rejects.toThrow(/at least one filter/);
    expect(await store.list()).toHaveLength(1);
  });

  it("supports idempotent link/unlink, single-project replacement, and M:N tasks", async () => {
    const d1 = "dsn-11223344/arch";
    const first = await store.link({ relation: "design_task", fromType: "design", fromId: d1, toType: "task", toId: "t1", role: "primary" });
    expect(first.created).toBe(true);
    const dup = await store.link({ relation: "design_task", fromType: "design", fromId: d1, toType: "task", toId: "t1", role: "primary" });
    expect(dup.created).toBe(false);

    // Single-project semantics: switching project replaces old project edge
    await store.setDesignProject(d1, "pool-a");
    await store.setDesignProject(d1, "pool-b");
    let idx = await store.snapshotIndex();
    expect(idx.projectByDesign.get(d1)).toBe("pool-b");
    expect(idx.designsByProject.get("pool-a")).toBeUndefined();

    // M:N tasks replacement
    await store.setDesignTasks(d1, ["t1", "t2", "t3"], "reference");
    idx = await store.snapshotIndex();
    expect((idx.tasksByDesign.get(d1) ?? []).map(x => x.taskId).sort()).toEqual(["t1", "t2", "t3"]);
    expect(idx.designsByTask.get("t2")?.map(x => x.designId)).toEqual([d1]);

    // Remove all links for a design
    const removed = await store.removeDesignLinks(d1);
    expect(removed).toBe(4); // 1 project + 3 tasks
    expect(await store.list()).toHaveLength(0);
  });

  it("propagates both graph-linked and legacy ws-* designs from a Space to a Task", async () => {
    const dNew = "dsn-aabbccdd/flow";
    const dLegacy = "ws-001122334455/legacy-diagram";
    await store.bindDesignToSpace(dNew, "wks_1", "agent-1");

    const synced = await store.syncSpaceToTask("wks_1", "task-99", { extraDesignRefs: [dLegacy], role: "primary" });
    expect(synced.syncedDesignIds).toEqual([dNew, dLegacy].sort());

    const idx = await store.snapshotIndex();
    expect(idx.tasksBySpace.get("wks_1")).toEqual(["task-99"]);
    expect(idx.designsBySpace.get("wks_1")?.sort()).toEqual([dNew, dLegacy].sort());
    expect(idx.designsByTask.get("task-99")?.map(x => x.designId).sort()).toEqual([dNew, dLegacy].sort());
  });

  it("rejects invalid endpoint type pairs and preserves all concurrent writes", async () => {
    await expect(
      store.link({ relation: "design_project", fromType: "design", fromId: "dsn-1/a", toType: "task", toId: "t1" }),
    ).rejects.toThrow(/Invalid link endpoints/);

    await Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        store.link({ relation: "design_task", fromType: "design", fromId: `dsn-1/a`, toType: "task", toId: `t-${idx}` }),
      ),
    );
    const edges = await store.list({ relation: "design_task" });
    expect(edges).toHaveLength(10);
  });
});
