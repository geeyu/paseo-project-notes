import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PromptStore } from "../server/prompt-store";
import { closeUnifiedDb, getMetaInt, listDomainEvents, openUnifiedDb } from "../server/unified-db";

const dirs: string[] = [];

afterEach(async () => {
  closeUnifiedDb();
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

async function makeDir() {
  const dir = await mkdtemp(join(tmpdir(), "project-notes-prompt-v2-"));
  dirs.push(dir);
  return dir;
}

describe("PromptStore (SQLite WAL v2 normalized prompts table)", () => {
  it("performs full CRUD (create, update, delete, restore, purge) purely in SQLite with zero prompts.json", async () => {
    const dir = await makeDir();
    const store = new PromptStore(dir);

    // Cold read returns empty shape without creating JSON files.
    const empty = await store.read();
    expect(empty).toEqual({ version: 1, revision: 0, migratedLegacyAt: null, prompts: [] });

    const created = await store.write({
      requestId: "prompt-create-1",
      operation: {
        type: "create",
        fields: { title: "代码审查", body: "请检查 {{item}}", tags: ["review", "qa"], pinned: true },
      },
    });
    expect(created.replayed).toBe(false);
    expect(created.file.revision).toBe(1);
    expect(created.file.migratedLegacyAt).toBeNull();
    expect(created.file.prompts[0]).toMatchObject({
      id: created.promptId,
      title: "代码审查",
      body: "请检查 {{item}}",
      tags: ["review", "qa"],
      pinned: true,
      revision: 1,
      deletedAt: null,
    });

    const fetched = await store.get(created.promptId);
    expect(fetched?.title).toBe("代码审查");

    // Update with optimistic revision check.
    const updated = await store.write({
      requestId: "prompt-update-1",
      operation: {
        type: "update",
        id: created.promptId,
        expectedRevision: 1,
        fields: { title: "深度代码审查", pinned: false },
      },
    });
    expect(updated.file.revision).toBe(2);
    expect(updated.file.prompts[0]).toMatchObject({ title: "深度代码审查", pinned: false, revision: 2 });

    await expect(
      store.write({
        requestId: "prompt-stale-1",
        operation: {
          type: "update",
          id: created.promptId,
          expectedRevision: 1,
          fields: { title: "stale" },
        },
      }),
    ).rejects.toThrow(/另一台设备/);

    // Soft delete hides from default read, visible with includeDeleted.
    await store.write({
      requestId: "prompt-delete-1",
      operation: { type: "delete", id: created.promptId, expectedRevision: 2 },
    });
    expect((await store.read()).prompts).toHaveLength(0);
    expect((await store.read({ includeDeleted: true })).prompts).toHaveLength(1);

    // Cannot update while trashed.
    await expect(
      store.write({
        requestId: "prompt-update-trashed",
        operation: { type: "update", id: created.promptId, expectedRevision: 3, fields: { title: "nope" } },
      }),
    ).rejects.toThrow(/回收站/);

    // Restore then delete & purge.
    const restored = await store.write({
      requestId: "prompt-restore-1",
      operation: { type: "restore", id: created.promptId, expectedRevision: 3 },
    });
    expect(restored.file.prompts[0]?.deletedAt).toBeNull();

    // Cannot purge active prompt.
    await expect(
      store.write({
        requestId: "prompt-purge-active",
        operation: { type: "purge", id: created.promptId, expectedRevision: 4 },
      }),
    ).rejects.toThrow(/回收站/);

    await store.write({
      requestId: "prompt-delete-2",
      operation: { type: "delete", id: created.promptId, expectedRevision: 4 },
    });
    await store.write({
      requestId: "prompt-purge-1",
      operation: { type: "purge", id: created.promptId, expectedRevision: 5 },
    });
    expect(await store.get(created.promptId)).toBeNull();
    expect((await store.read({ includeDeleted: true })).prompts).toHaveLength(0);

    // Zero JSON or lock files created on disk.
    const files = await readdir(dir);
    expect(files.some(name => name.includes("prompts.json") || name.endsWith(".lock"))).toBe(false);

    // Verify schema_meta('prompts_revision') and domain_events in SQLite.
    const db = openUnifiedDb(dir);
    expect(getMetaInt(db, "prompts_revision", 0)).toBe(6);
    const events = listDomainEvents(db, { aggregateType: "prompt", limit: 20 }).reverse();
    expect(events.map(e => e.eventType)).toEqual([
      "prompt.created",
      "prompt.updated",
      "prompt.deleted",
      "prompt.restored",
      "prompt.deleted",
      "prompt.purged",
    ]);
  });

  it("enforces idempotency via idempotency_receipts(scope='prompts') and orders active prompts by pinned DESC, updated_at DESC", async () => {
    const dir = await makeDir();
    const store = new PromptStore(dir);

    const first = await store.write({
      requestId: "prompt-idem-001",
      operation: { type: "create", fields: { title: "普通指令", body: "a", tags: [], pinned: false } },
    });
    const replay = await store.write({
      requestId: "prompt-idem-001",
      operation: { type: "create", fields: { title: "普通指令", body: "a", tags: [], pinned: false } },
    });
    expect(replay.replayed).toBe(true);
    expect(replay.promptId).toBe(first.promptId);

    // Reusing same requestId with different payload fails.
    await expect(
      store.write({
        requestId: "prompt-idem-001",
        operation: { type: "create", fields: { title: "篡改指令", body: "b", tags: [], pinned: false } },
      }),
    ).rejects.toThrow();

    await store.write({
      requestId: "prompt-idem-002",
      operation: { type: "create", fields: { title: "置顶指令", body: "p", tags: [], pinned: true } },
    });

    const active = await store.read();
    expect(active.prompts.map(p => p.title)).toEqual(["置顶指令", "普通指令"]);

    const db = openUnifiedDb(dir);
    const receipts = db
      .prepare("SELECT scope, request_id, entity_id FROM idempotency_receipts WHERE scope = 'prompts' ORDER BY seq ASC")
      .all();
    expect(receipts).toHaveLength(2);
  });
});
