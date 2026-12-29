import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BoardStore } from "../server/store";
import { AutoOrganizer, type OrganizeScope } from "../server/auto-organize";
import type { NoteFields } from "../shared/schema";
import type { AnalyzeResult } from "../shared/analyze";

const now = "2026-10-12T00:00:00.000Z";
let root = "", store: BoardStore, organizer: AutoOrganizer;
const projectId = "__inbox__";
const fields: NoteFields = { kind: "task", title: "修复登录页", body: "修复登录页崩溃并补日志", status: "todo", priority: "normal", pinned: false, parentId: null, poolId: null, workType: "requirement" };
const scope: OrganizeScope = { title: true, workType: true, priority: true, pool: true };
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "notes-organize-")); store = new BoardStore(root); organizer = new AutoOrganizer(store); vi.useFakeTimers(); });
afterEach(async () => { organizer.stop(); vi.useRealTimers(); await rm(root, { recursive: true, force: true }); });

async function create() {
  return store.write({ projectId, requestId: "create-1", operation: { type: "create", fields } });
}

describe("background auto organize", () => {
  it("replaces only the fields local inference filled, after a short delay", async () => {
    const result = await create();
    organizer.schedule({ projectId, itemId: result.itemId, scope, analyze: async () => ({ source: "ai", suggestion: { title: "登录页崩溃修复", workType: "bug", priority: "high", tags: ["稳定性"], poolId: null }, error: undefined }) });
    expect((await store.read(projectId)).items[0]!.title).toBe("修复登录页");
    await vi.advanceTimersByTimeAsync(1_600);
    await vi.waitFor(async () => expect((await store.read(projectId)).items[0]!.title).toBe("登录页崩溃修复"));
    const item = (await store.read(projectId)).items[0]!;
    expect(item).toMatchObject({ workType: "bug", priority: "high", revision: 2 });
    expect(item.tags ?? []).toEqual([]);
    expect(item.updatedAt).not.toBe(now);
  });

  it("keeps a card the person edited while the agent ran", async () => {
    const result = await create();
    let finish!: (value: AnalyzeResult) => void;
    const pending = new Promise<AnalyzeResult>(resolve => { finish = resolve; });
    organizer.schedule({ projectId, itemId: result.itemId, scope, analyze: () => pending });
    await vi.advanceTimersByTimeAsync(1_600);
    await store.write({ projectId, requestId: "edit-0001", operation: { type: "update", id: result.itemId, expectedRevision: 1, fields: { title: "我自己写的" } } });
    finish({ source: "ai", suggestion: { title: "AI 标题", workType: "bug", priority: "high", tags: [], poolId: null } });
    await vi.waitFor(async () => expect((await store.read(projectId)).items[0]!.title).toBe("我自己写的"));
    expect((await store.read(projectId)).items[0]!.workType).toBe("requirement");
  });

  it("never overwrites fields listed in lockedFields (title, workType, priority, poolId) after the 1.5s delay", async () => {
    const created = await store.write({
      projectId,
      requestId: "create-locked-1",
      operation: {
        type: "create",
        fields: {
          ...fields,
          title: "人工锁定标题",
          workType: "chore",
          priority: "normal",
          poolId: "pool:locked-orig",
          lockedFields: ["title", "priority", "poolId"],
        },
      },
    });
    organizer.schedule({
      projectId,
      itemId: created.itemId,
      scope,
      analyze: async () => ({
        source: "ai",
        suggestion: {
          title: "AI 尝试覆盖标题",
          workType: "bug",
          priority: "high",
          tags: [],
          poolId: "pool:ai-other",
        },
      }),
    });

    await vi.advanceTimersByTimeAsync(1_600);
    await vi.waitFor(async () => expect((await store.read(projectId)).items[0]!.workType).toBe("bug"));

    const item = (await store.read(projectId)).items[0]!;
    expect(item.title).toBe("人工锁定标题");
    expect(item.priority).toBe("normal");
    expect(item.poolId).toBe("pool:locked-orig");
    expect(item.workType).toBe("bug");
    expect(item.revision).toBe(2);
  });

  it("skips writing completely when all scoped fields are locked in lockedFields", async () => {
    const created = await store.write({
      projectId,
      requestId: "create-all-locked",
      operation: {
        type: "create",
        fields: {
          ...fields,
          lockedFields: ["title", "workType", "priority", "poolId"],
        },
      },
    });
    organizer.schedule({
      projectId,
      itemId: created.itemId,
      scope,
      analyze: async () => ({
        source: "ai",
        suggestion: {
          title: "新标题",
          workType: "bug",
          priority: "high",
          tags: [],
          poolId: "pool:suggested",
        },
      }),
    });

    await vi.advanceTimersByTimeAsync(1_600);
    await organizer.stop();

    const item = (await store.read(projectId)).items[0]!;
    expect(item.revision).toBe(1);
    expect(item.title).toBe("修复登录页");
    expect(item.workType).toBe("requirement");
    expect(item.priority).toBe("normal");
    expect(item.poolId).toBeNull();
  });
});

