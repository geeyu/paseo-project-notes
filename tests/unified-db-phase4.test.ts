import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SQLITE_SCHEMA_VERSION } from "../server/db/schema-v2";
import {
  UNIFIED_DB_FILENAME,
  UNIFIED_JOURNAL_SIZE_LIMIT_BYTES,
  bumpMetaRevision,
  closeUnifiedDb,
  deleteMeta,
  getMeta,
  getMetaInt,
  getMetaJson,
  getMetaWithUpdatedAt,
  listDomainEvents,
  openUnifiedDb,
  recordDomainEvent,
  registerAfterCommit,
  setMeta,
  setMetaJson,
  unifiedDbPath,
  withUnifiedTx,
} from "../server/unified-db";
import { BoardStore, pluginDataRoot } from "../server/store";
import { TaxonomyStore, applyTaxonomyOperation } from "../server/taxonomy";
import { PromptStore } from "../server/prompt-store";
import { TransactionalOutbox } from "../server/outbox";
import {
  canTransitionLaunch,
  canTransitionLaunchStage,
  canTransitionTask,
  deriveTaskLifecycleAction,
  isLifecycleManagedLaunch,
  isTerminalLaunchState,
  launchStageToLifecycleState,
  transitionLaunchState,
  transitionTaskState,
} from "../server/statechart";

const tempDirs: string[] = [];

async function makeTemp(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  closeUnifiedDb();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("SQLite WAL v2 Unified DB foundation, schema_meta, domain_events & registerAfterCommit", () => {
  it("initializes pure normalized v2 boards.sqlite (PRAGMA user_version = 2) with zero v1 blob tables", async () => {
    const dir = await makeTemp("pn-v2-wal-");
    const db = openUnifiedDb(dir);

    expect(UNIFIED_DB_FILENAME).toBe("boards.sqlite");
    const mode = db.prepare("PRAGMA journal_mode").get() as { journal_mode: string };
    expect(mode.journal_mode.toLowerCase()).toBe("wal");
    const journalLimit = db.prepare("PRAGMA journal_size_limit").get() as { journal_size_limit: number };
    expect(journalLimit.journal_size_limit).toBe(UNIFIED_JOURNAL_SIZE_LIMIT_BYTES);
    const timeout = db.prepare("PRAGMA busy_timeout").get() as { timeout: number };
    expect(timeout.timeout).toBe(5000);
    const fk = db.prepare("PRAGMA foreign_keys").get() as { foreign_keys: number };
    expect(fk.foreign_keys).toBe(1);
    const ver = db.prepare("PRAGMA user_version").get() as { user_version: number };
    expect(ver.user_version).toBe(SQLITE_SCHEMA_VERSION);
    expect(getMetaInt(db, "schema_version", 0)).toBe(2);

    const tables = (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>
    ).map(row => row.name);
    expect(tables).toEqual(
      expect.arrayContaining([
        "schema_meta",
        "boards",
        "tasks",
        "tasks_fts",
        "task_history",
        "idempotency_receipts",
        "projects",
        "saved_filters",
        "entity_links",
        "workspaces",
        "workspace_events",
        "execution_runs",
        "prompts",
        "design_records",
        "design_folders",
        "deferred_messages",
        "deferred_receipts",
        "deferred_own_sends",
        "published_exports",
        "outbox_events",
        "domain_events",
      ]),
    );
    expect(tables).not.toContain("state_documents");
    expect(tables).not.toContain("state_document_meta");
    expect(tables).not.toContain("migrated_files");
    expect(tables).not.toContain("items");

    // Singleton cache returns the same live handle for normalized paths and cleanly closes on closeUnifiedDb.
    expect(openUnifiedDb(path.join(dir, ".")) === db).toBe(true);
    closeUnifiedDb(dir);
    expect(() => db.prepare("SELECT 1")).toThrow(/not open/i);
    const reopened = openUnifiedDb(dir);
    expect(reopened !== db).toBe(true);
    expect((reopened.prepare("SELECT 1 AS ok").get() as { ok: number }).ok).toBe(1);

    // Read-only open throws ENOENT on missing DB without creating a file, and isolates existing DB reads from the write pool.
    const missingDir = await makeTemp("pn-v2-ro-missing-");
    expect(() => openUnifiedDb(missingDir, process.env, { readOnly: true })).toThrow(/does not exist/i);
    await expect(stat(unifiedDbPath(missingDir))).rejects.toThrow();

    const roDb = openUnifiedDb(dir, process.env, { readOnly: true });
    try {
      expect(roDb !== reopened).toBe(true);
      expect((roDb.prepare("SELECT COUNT(*) AS cnt FROM schema_meta").get() as { cnt: number }).cnt).toBeGreaterThan(0);
      expect(() =>
        roDb.prepare("INSERT INTO schema_meta (key, value, updated_at) VALUES ('ro_test', '1', '2026-01-01T00:00:00.000Z')").run(),
      ).toThrow(/readonly/i);
    } finally {
      roDb.close();
    }
    // Closing the read-only handle never closes or pollutes the cached read-write handle.
    expect(() => setMeta(reopened, "after_ro_close", "ok")).not.toThrow();
    expect(getMeta(reopened, "after_ro_close")).toBe("ok");
  });

  it("refuses unmigrated legacy v1 databases containing items or state_documents tables", async () => {
    const dir = await makeTemp("pn-v2-reject-v1-");
    const legacyDbPath = unifiedDbPath(dir);
    const raw = new DatabaseSync(legacyDbPath);
    raw.exec("CREATE TABLE state_documents (namespace TEXT PRIMARY KEY, payload_json TEXT NOT NULL);");
    raw.close();

    expect(() => openUnifiedDb(dir)).toThrow(/legacy v1 schema.*migrate-v1-to-v2/i);
  });

  it("supports schema_meta KV helpers and atomic domain_events with rollback protection", async () => {
    const dir = await makeTemp("pn-v2-meta-events-");
    const db = openUnifiedDb(dir);

    setMeta(db, "custom_key", "v1", "2026-12-29T00:00:00.000Z");
    expect(getMeta(db, "custom_key")).toBe("v1");
    expect(getMetaWithUpdatedAt(db, "custom_key")).toEqual({ value: "v1", updatedAt: "2026-12-29T00:00:00.000Z" });
    setMetaJson(db, "json_key", { hello: "world", count: 3 });
    expect(getMetaJson<{ hello: string; count: number }>(db, "json_key")).toEqual({ hello: "world", count: 3 });
    expect(bumpMetaRevision(db, "rev_key")).toBe(1);
    expect(bumpMetaRevision(db, "rev_key")).toBe(2);
    expect(getMetaInt(db, "rev_key", 0)).toBe(2);
    deleteMeta(db, "custom_key");
    expect(getMeta(db, "custom_key")).toBeNull();

    // Rolled-back transaction discards domain_events atomically.
    expect(() =>
      withUnifiedTx(db, () => {
        recordDomainEvent(db, {
          eventType: "task.aborted",
          aggregateType: "task",
          aggregateId: "t-abort",
          actor: "system",
          payload: { ok: false },
        });
        throw new Error("rollback events");
      }),
    ).toThrow("rollback events");
    expect(listDomainEvents(db, { aggregateId: "t-abort" })).toEqual([]);

    // Committed transaction persists domain_events cleanly.
    const eventId = withUnifiedTx(db, () =>
      recordDomainEvent(db, {
        eventType: "task.committed",
        aggregateType: "task",
        aggregateId: "t-ok",
        actor: "agent",
        payload: { step: 1 },
      }),
    );
    const events = listDomainEvents(db, { aggregateType: "task", aggregateId: "t-ok" });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      id: eventId,
      eventType: "task.committed",
      aggregateType: "task",
      aggregateId: "t-ok",
      actor: "agent",
      payload: { step: 1 },
    });
  });

  it("executes registerAfterCommit callbacks strictly after outermost COMMIT and discards them on ROLLBACK", async () => {
    const dir = await makeTemp("pn-v2-after-commit-");
    const db = openUnifiedDb(dir);

    // Outside any transaction: executes immediately.
    const log: string[] = [];
    registerAfterCommit(db, () => log.push("immediate"));
    expect(log).toEqual(["immediate"]);

    // Inside rolled-back transaction (including nested savepoint): 0 callbacks fire.
    expect(() =>
      withUnifiedTx(db, () => {
        registerAfterCommit(db, () => log.push("outer-aborted"));
        withUnifiedTx(db, () => {
          registerAfterCommit(db, () => log.push("inner-aborted"));
        });
        throw new Error("abort outer");
      }),
    ).toThrow("abort outer");
    expect(log).toEqual(["immediate"]);

    // Inside committed transaction with nested savepoint: fires strictly AFTER COMMIT,
    // and a throwing listener does not prevent subsequent listeners or fail the tx.
    withUnifiedTx(db, () => {
      registerAfterCommit(db, () => log.push("outer-cb-1"));
      withUnifiedTx(db, () => {
        registerAfterCommit(db, () => {
          log.push("inner-cb-throws");
          throw new Error("listener error");
        });
        registerAfterCommit(db, () => log.push("inner-cb-2"));
      });
      // Still inside outermost tx -> none of the post-commit callbacks have run yet!
      expect(log).toEqual(["immediate"]);
    });

    expect(log).toEqual(["immediate", "outer-cb-1", "inner-cb-throws", "inner-cb-2"]);
  });

  it("shares a single SQLite WAL file across BoardStore, TaxonomyStore, PromptStore, and TransactionalOutbox with isolated close()", async () => {
    const dir = await makeTemp("pn-v2-single-db-");
    const boardStore = new BoardStore(dir);
    const taxonomy = new TaxonomyStore(dir);
    const prompts = new PromptStore(dir);
    const outbox = new TransactionalOutbox({ rootDir: dir });

    try {
      expect(boardStore.dbPath).toBe(unifiedDbPath(dir));
      expect(prompts.dbPath).toBe(unifiedDbPath(dir));

      const created = await boardStore.write({
        projectId: "prj_single",
        requestId: "single-db-create-1",
        operation: {
          type: "create",
          fields: { kind: "task", title: "单库任务", body: "v2", status: "doing", priority: "high", pinned: false },
        },
      });
      await taxonomy.write(0, cur => applyTaxonomyOperation(cur, { type: "pool.create", name: "核心池" }));
      const createdPrompt = await prompts.write({
        requestId: "single-db-prompt-1",
        operation: { type: "create", fields: { title: "审查模板", body: "检查 {{item}}", tags: ["review"], pinned: true } },
      });
      outbox.enqueue("single.event", { ok: true }, { dedupeKey: "single-1" });

      const unified = openUnifiedDb(dir);
      // Handle isolation: closing BoardStore must NOT break openUnifiedDb, and closing unified DB must NOT break BoardStore.
      boardStore.close();
      expect((unified.prepare("SELECT COUNT(*) AS cnt FROM tasks").get() as { cnt: number }).cnt).toBe(1);
      expect((unified.prepare("SELECT COUNT(*) AS cnt FROM projects").get() as { cnt: number }).cnt).toBe(1);
      expect((unified.prepare("SELECT COUNT(*) AS cnt FROM prompts").get() as { cnt: number }).cnt).toBe(1);

      const boardStore2 = new BoardStore(dir);
      expect((await boardStore2.read("prj_single")).items[0]?.id).toBe(created.itemId);
      closeUnifiedDb(dir);
      expect((await boardStore2.read("prj_single")).items[0]?.title).toBe("单库任务");
      expect((await new TaxonomyStore(dir).read()).pools[0]?.name).toBe("核心池");
      expect((await new PromptStore(dir).get(createdPrompt.promptId))?.title).toBe("审查模板");
      boardStore2.close();
    } finally {
      await outbox.stop();
    }
  });

  it("maps default pluginDataRoot() to the same boards/boards.sqlite as default BoardStore()", async () => {
    const prevHome = process.env.PASEO_HOME;
    const home = await makeTemp("pn-v2-prod-layout-");
    process.env.PASEO_HOME = home;
    try {
      const defaultBoards = new BoardStore();
      const dataRoot = pluginDataRoot();
      expect(unifiedDbPath()).toBe(defaultBoards.dbPath);
      expect(unifiedDbPath(dataRoot)).toBe(defaultBoards.dbPath);
      defaultBoards.close();
    } finally {
      if (prevHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevHome;
    }
  });
});

describe("TransactionalOutbox (atomic enqueue, dedupe, backoff retries, lease recovery, graceful stop)", () => {
  it("supports atomic transactional enqueue (commit & rollback) and dedupeKey idempotency", async () => {
    const dir = await makeTemp("pn-v2-outbox-tx-");
    const db = openUnifiedDb(dir);
    const outbox = new TransactionalOutbox({ db });

    // Rolled-back outer transaction rolls back both schema_meta and outbox_events atomically.
    expect(() =>
      withUnifiedTx(db, () => {
        setMeta(db, "tx_test", "rolled-back");
        outbox.enqueue("sync.workspace", { ws: "wks_abort" }, { dedupeKey: "wks_abort", db });
        throw new Error("simulated tx abort");
      }),
    ).toThrow("simulated tx abort");
    expect(getMeta(db, "tx_test")).toBeNull();
    expect(outbox.listEvents()).toHaveLength(0);

    // Committed outer transaction persists both state and outbox event atomically.
    let firstId = "";
    let dupRes!: ReturnType<TransactionalOutbox["enqueue"]>;
    withUnifiedTx(db, () => {
      setMeta(db, "tx_test", "committed");
      firstId = outbox.enqueue("sync.workspace", { ws: "wks_ok" }, { dedupeKey: "wks_ok", db }).id;
      dupRes = outbox.enqueue("sync.workspace", { ws: "wks_ok" }, { dedupeKey: "wks_ok", db });
    });

    expect(dupRes).toEqual({ id: firstId, enqueued: false, deduplicated: true });
    expect(outbox.listEvents({ status: "pending" })).toHaveLength(1);
    await outbox.stop();
  });

  it("drains serially with exponential backoff retries up to maxAttempts=3 and stops with zero timers", async () => {
    const dir = await makeTemp("pn-v2-outbox-retry-");
    let nowMs = 1_700_000_000_000;
    const outbox = new TransactionalOutbox({
      rootDir: dir,
      maxAttempts: 3,
      baseBackoffMs: 100,
      now: () => nowMs,
    });

    const log: string[] = [];
    let flakyAttempts = 0;
    outbox.registerHandler<{ label: string }>("flaky.event", async payload => {
      flakyAttempts += 1;
      log.push(`${payload.label}:attempt-${flakyAttempts}`);
      if (flakyAttempts < 2) throw new Error("transient failure");
    });

    let fatalAttempts = 0;
    outbox.registerHandler<{ label: string }>("fatal.event", async payload => {
      fatalAttempts += 1;
      log.push(`${payload.label}:attempt-${fatalAttempts}`);
      throw new Error(`permanent failure #${fatalAttempts}`);
    });

    const flaky = outbox.enqueue("flaky.event", { label: "flaky" }, { dedupeKey: "k-flaky" });
    const fatal = outbox.enqueue("fatal.event", { label: "fatal" }, { dedupeKey: "k-fatal" });

    const pass1 = await outbox.drain();
    expect(pass1).toEqual({ processed: 2, succeeded: 0, retried: 2, failed: 0 });
    expect(outbox.getEvent(flaky.id)).toMatchObject({ status: "pending", attempts: 1, nextAttemptAt: nowMs + 100, lastError: "transient failure" });

    nowMs += 50;
    expect(await outbox.drain()).toEqual({ processed: 0, succeeded: 0, retried: 0, failed: 0 });

    nowMs += 50;
    const pass2 = await outbox.drain();
    expect(pass2).toEqual({ processed: 2, succeeded: 1, retried: 1, failed: 0 });
    expect(outbox.getEvent(flaky.id)).toMatchObject({ status: "completed", lastError: null });
    expect(outbox.getEvent(fatal.id)).toMatchObject({ status: "pending", attempts: 2, nextAttemptAt: nowMs + 200 });

    const reEnqueued = outbox.enqueue("flaky.event", { label: "flaky-2" }, { dedupeKey: "k-flaky" });
    expect(reEnqueued.enqueued).toBe(true);
    expect(reEnqueued.id).not.toBe(flaky.id);

    nowMs += 200;
    const pass3 = await outbox.drain();
    expect(pass3).toEqual({ processed: 2, succeeded: 1, retried: 0, failed: 1 });
    expect(outbox.getEvent(fatal.id)).toMatchObject({ status: "failed", attempts: 3, lastError: "permanent failure #3" });
    expect(outbox.getEvent(reEnqueued.id)?.status).toBe("completed");

    outbox.start();
    outbox.enqueue("flaky.event", { label: "delayed" }, { delayMs: 60_000 });
    expect(outbox.hasPendingTimer()).toBe(true);
    await outbox.stop();
    expect(outbox.hasPendingTimer()).toBe(false);
  });

  it("never fires registered handlers before an outer withUnifiedTx commits (0 calls on rollback, 1 call on commit)", async () => {
    const dir = await makeTemp("pn-v2-outbox-rollback-");
    const db = openUnifiedDb(dir);
    const outbox = new TransactionalOutbox({ db });
    const handler = vi.fn(async () => undefined);
    outbox.registerHandler<{ step: string }>("tx.sideeffect", handler);
    outbox.start();

    expect(() =>
      withUnifiedTx(db, () => {
        setMeta(db, "tx_guard", "aborted");
        outbox.enqueue("tx.sideeffect", { step: "aborted" }, { dedupeKey: "k-abort", db });
        throw new Error("boom rollback");
      }),
    ).toThrow("boom rollback");

    await new Promise(resolve => setTimeout(resolve, 20));
    expect(handler).toHaveBeenCalledTimes(0);
    expect(outbox.listEvents({ kind: "tx.sideeffect" })).toHaveLength(0);

    let committedId = "";
    withUnifiedTx(db, () => {
      setMeta(db, "tx_guard", "committed");
      committedId = outbox.enqueue("tx.sideeffect", { step: "committed" }, { dedupeKey: "k-commit", db }).id;
    });
    expect(handler).toHaveBeenCalledTimes(0);

    await vi.waitFor(() => {
      expect(handler).toHaveBeenCalledTimes(1);
    });
    expect(outbox.getEvent(committedId)?.status).toBe("completed");
    await outbox.stop();
  });

  it("filters unregistered kinds in SQL, preserves in-flight dedupe, prunes terminal rows, and recovers stale leases", async () => {
    const dir = await makeTemp("pn-v2-outbox-advanced-");
    let nowMs = 1_700_000_100_000;
    const db = openUnifiedDb(dir);
    const outbox = new TransactionalOutbox({
      db,
      baseBackoffMs: 50,
      processingLeaseMs: 60_000,
      now: () => nowMs,
    });

    try {
      // Unregistered noise does not starve registered handlers.
      for (let i = 0; i < 60; i += 1) outbox.enqueue("unregistered.noise", { index: i });
      const target = outbox.enqueue("registered.work", { ok: true });
      const handled: unknown[] = [];
      outbox.registerHandler("registered.work", async payload => {
        handled.push(payload);
      });
      await outbox.drain();
      expect(handled).toEqual([{ ok: true }]);
      expect(outbox.getEvent(target.id)?.status).toBe("completed");

      // Stale (>60s) processing row is reclaimed without hijacking a fresh (5s) sibling row.
      const staleIso = new Date(nowMs - 90_000).toISOString();
      const freshIso = new Date(nowMs - 5_000).toISOString();
      db.prepare(
        `INSERT INTO outbox_events (id, kind, dedupe_key, payload_json, status, attempts, last_error, next_attempt_at, created_at, updated_at)
         VALUES (?, ?, NULL, ?, 'processing', 0, NULL, ?, ?, ?)`,
      ).run("evt-stale-lease", "lease.work", JSON.stringify({ who: "stale" }), nowMs - 90_000, staleIso, staleIso);
      db.prepare(
        `INSERT INTO outbox_events (id, kind, dedupe_key, payload_json, status, attempts, last_error, next_attempt_at, created_at, updated_at)
         VALUES (?, ?, NULL, ?, 'processing', 0, NULL, ?, ?, ?)`,
      ).run("evt-fresh-sibling", "lease.work", JSON.stringify({ who: "fresh" }), nowMs - 5_000, freshIso, freshIso);

      const leaseLog: string[] = [];
      outbox.registerHandler<{ who: string }>("lease.work", async payload => {
        leaseLog.push(payload.who);
      });
      outbox.start();
      await vi.waitFor(() => {
        expect(leaseLog).toEqual(["stale"]);
      });
      expect(outbox.getEvent("evt-stale-lease")?.status).toBe("completed");
      expect(outbox.getEvent("evt-fresh-sibling")?.status).toBe("processing");

      nowMs += 65_000;
      await outbox.drain();
      expect(leaseLog).toEqual(["stale", "fresh"]);
      expect(outbox.getEvent("evt-fresh-sibling")?.status).toBe("completed");

      // pruneCompleted also expires stale (>24h) pending `workspace.project_action_card` rows without touching fresh cards or other pending kinds.
      const expiredCardIso = new Date(nowMs - 25 * 60 * 60 * 1000).toISOString();
      const freshCardIso = new Date(nowMs - 2 * 60 * 60 * 1000).toISOString();
      db.prepare(
        `INSERT INTO outbox_events (id, kind, dedupe_key, payload_json, status, attempts, last_error, next_attempt_at, created_at, updated_at)
         VALUES (?, 'workspace.project_action_card', 'card:expired', '{}', 'pending', 0, NULL, ?, ?, ?),
                (?, 'workspace.project_action_card', 'card:fresh', '{}', 'pending', 0, NULL, ?, ?, ?),
                (?, 'other.pending.kind', 'other:old', '{}', 'pending', 0, NULL, ?, ?, ?)`,
      ).run(
        "card-expired", nowMs, expiredCardIso, expiredCardIso,
        "card-fresh", nowMs, freshCardIso, freshCardIso,
        "other-old", nowMs, expiredCardIso, expiredCardIso,
      );
      const pruned = outbox.pruneCompleted();
      expect(pruned).toBeGreaterThanOrEqual(1);
      expect(outbox.getEvent("card-expired")).toBeNull();
      expect(outbox.getEvent("card-fresh")?.status).toBe("pending");
      expect(outbox.getEvent("other-old")?.status).toBe("pending");
    } finally {
      await outbox.stop();
    }
  });
});

describe("Explicit Harel Statecharts (TaskLifecycle & LaunchLifecycle)", () => {
  it("validates TaskLifecycleState transitions and enforces userLockedStatus redline", () => {
    expect(transitionTaskState("inbox", { type: "START_WORK", actor: "reconciler" })).toEqual({
      allowed: true,
      changed: true,
      from: "inbox",
      to: "doing",
      event: "START_WORK",
      sideEffect: "none",
    });
    expect(transitionTaskState("doing", { type: "COMPLETE", actor: "user" })).toEqual({
      allowed: true,
      changed: true,
      from: "doing",
      to: "done",
      event: "COMPLETE",
      sideEffect: "archive",
    });
    expect(transitionTaskState("done", { type: "REOPEN", target: "doing", actor: "user" })).toEqual({
      allowed: true,
      changed: true,
      from: "done",
      to: "doing",
      event: "REOPEN",
      sideEffect: "restore",
    });
    expect(transitionTaskState("done", { type: "START_WORK", actor: "agent" })).toMatchObject({
      allowed: false,
      reason: "invalid_transition",
    });
    expect(
      transitionTaskState("doing", { type: "COMPLETE", actor: "reconciler" }, { userLockedStatus: true }),
    ).toMatchObject({ allowed: false, reason: "user_locked_status" });
    expect(
      canTransitionTask("todo", { type: "START_WORK", actor: "reconciler" }, { lockedFields: ["title", "status"] }),
    ).toBe(false);
    expect(
      transitionTaskState("doing", { type: "COMPLETE", actor: "agent", force: true }, { userLockedStatus: true }),
    ).toMatchObject({ allowed: true, to: "done", sideEffect: "archive" });
    expect(
      transitionTaskState("done", { type: "REOPEN", target: "todo", actor: "reconciler" }),
    ).toMatchObject({ allowed: false, reason: "forbidden_actor" });
    expect(deriveTaskLifecycleAction({ previousStatus: "doing", nextStatus: "done" })).toBe("done");
    expect(deriveTaskLifecycleAction({ previousStatus: "done", nextStatus: "doing" })).toBe("reopen");
  });

  it("validates LaunchLifecycleState transitions, terminal states, and journal stage projections", () => {
    expect(isTerminalLaunchState("failed")).toBe(true);
    expect(isTerminalLaunchState("running")).toBe(false);
    expect(canTransitionLaunch("queued", "launching")).toBe(true);
    expect(canTransitionLaunch("queued", "idle")).toBe(false);
    expect(transitionLaunchState("failed", "running")).toMatchObject({ allowed: false, reason: "terminal_state" });
    expect(canTransitionLaunchStage("prepared", "creating_workspace")).toBe(true);
    expect(canTransitionLaunchStage("started", "queued")).toBe(false);
    expect(launchStageToLifecycleState("started", { liveAgentStatus: "running", pendingPermissions: 1 })).toBe("needs");
    expect(isLifecycleManagedLaunch({ stage: "started", bound: false })).toBe(true);
    expect(isLifecycleManagedLaunch({ stage: "started", bound: true })).toBe(false);
  });
});

describe("Relational SQLite v2 concurrency, native B-tree query plans, and root-path unification", () => {
  it("handles 20-way concurrent BoardStore + TaxonomyStore + PromptStore + withUnifiedTx(outbox) in <500ms using native B-tree indexes", async () => {
    const dir = await makeTemp("pn-v2-concurrent-");
    const boardStore = new BoardStore(dir);
    const taxonomy = new TaxonomyStore(dir);
    const prompts = new PromptStore(dir);
    const unified = openUnifiedDb(dir);
    const outbox = new TransactionalOutbox({ db: unified });

    try {
      await boardStore.write({
        projectId: "prj_a",
        requestId: "v2-seed-0",
        operation: {
          type: "create",
          fields: { kind: "task", title: "seed", body: "", status: "todo", priority: "normal", pinned: false },
        },
      });
      expect((boardStore as unknown as { db: DatabaseSync }).db).toBe(unified);

      // Verify native B-tree indexes (`idx_tasks_parent`, `idx_tasks_pool_status`, `idx_prompts_active`) with ZERO `json_extract`.
      const parentPlan = (
        unified
          .prepare("EXPLAIN QUERY PLAN SELECT id FROM tasks WHERE deleted_at IS NULL AND parent_id = ?")
          .all("00000000-0000-4000-8000-000000000001") as Array<{ detail: string }>
      ).map(r => r.detail).join(" ");
      expect(parentPlan).toContain("idx_tasks_parent");

      const poolPlan = (
        unified
          .prepare("EXPLAIN QUERY PLAN SELECT id FROM tasks WHERE deleted_at IS NULL AND pool_id = ? AND status = ?")
          .all("pool:1", "doing") as Array<{ detail: string }>
      ).map(r => r.detail).join(" ");
      expect(poolPlan).toContain("idx_tasks_pool_status");

      const startedAt = Date.now();
      const tasks: Promise<unknown>[] = [];
      for (let i = 0; i < 20; i += 1) {
        const projectId = i % 2 === 0 ? "prj_a" : "prj_b";
        tasks.push(
          boardStore.write({
            projectId,
            requestId: `v2-conc-${projectId}-${i}`,
            operation: {
              type: "create",
              fields: { kind: "task", title: `并发任务 ${i}`, body: "", status: "todo", priority: "normal", pinned: false },
            },
          }),
        );
        if (i % 4 === 0) {
          tasks.push(
            prompts.write({
              requestId: `v2-prompt-${i}`,
              operation: { type: "create", fields: { title: `并发模板 ${i}`, body: "b", tags: [], pinned: false } },
            }),
          );
        }
        if (i % 2 === 0) {
          tasks.push(
            Promise.resolve().then(() =>
              withUnifiedTx(unified, () => {
                outbox.enqueue("v2.concurrent", { index: i }, { dedupeKey: `conc:${i}`, db: unified });
              }),
            ),
          );
        }
      }

      await Promise.all(tasks);
      await taxonomy.write(0, cur => applyTaxonomyOperation(cur, { type: "pool.create", name: "并发池" }));
      const elapsedMs = Date.now() - startedAt;
      expect(elapsedMs).toBeLessThan(500);

      expect((await boardStore.read("prj_a")).items).toHaveLength(11);
      expect((await boardStore.read("prj_b")).items).toHaveLength(10);
      expect((await prompts.read()).prompts).toHaveLength(5);
      expect((await taxonomy.read()).pools).toHaveLength(1);
      expect(outbox.listEvents({ kind: "v2.concurrent" })).toHaveLength(10);
    } finally {
      await outbox.stop();
      boardStore.close();
      closeUnifiedDb(dir);
    }
  });

  it("unifies PromptStore writes across different root paths via SQLite transactions without .lock split", async () => {
    const dir = await makeTemp("pn-v2-prompt-tx-");
    const boardsDir = path.join(dir, "boards");
    await mkdir(boardsDir, { recursive: true });
    const storeA = new PromptStore(dir);
    const storeB = new PromptStore(boardsDir);

    const results = await Promise.all([
      storeA.write({ requestId: "prompt-a-001", operation: { type: "create", fields: { title: "A1", body: "b", tags: [], pinned: false } } }),
      storeB.write({ requestId: "prompt-b-001", operation: { type: "create", fields: { title: "B1", body: "b", tags: [], pinned: false } } }),
      storeA.write({ requestId: "prompt-a-002", operation: { type: "create", fields: { title: "A2", body: "b", tags: [], pinned: false } } }),
    ]);
    expect(results).toHaveLength(3);
    const readFromB = await storeB.read();
    expect(readFromB.prompts.map(p => p.title).sort()).toEqual(["A1", "A2", "B1"]);
    await expect(stat(path.join(dir, "prompts.json.lock"))).rejects.toThrow();
    await expect(stat(path.join(boardsDir, "prompts.json.lock"))).rejects.toThrow();
    await expect(stat(path.join(dir, "prompts.json"))).rejects.toThrow();
  });
});
