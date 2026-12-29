import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, rm, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  closeUnifiedDb,
  getStateDocumentMeta,
  migrateJsonDocumentIfNeeded,
  openUnifiedDb,
  readStateDocument,
  unifiedDbPath,
  withUnifiedTx,
  writeStateDocument,
} from "../server/unified-db";
import { LaunchStore, type Journal } from "../server/launch-store";
import { LinkStore } from "../server/links";
import { SpaceStore } from "../server/space-store";
import { TaxonomyStore, applyTaxonomyOperation } from "../server/taxonomy";
import { PromptStore } from "../server/prompt-store";
import { WorkspaceTitleCache } from "../server/workspace-titles";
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

describe("Phase 4.1: Unified SQLite WAL foundation & lossless JSON migration", () => {
  it("initializes unified-state.sqlite in WAL mode with normalized tables and indexes", async () => {
    const dir = await makeTemp("pn-phase4-wal-");
    const db = openUnifiedDb(dir);

    const mode = db.prepare("PRAGMA journal_mode").get() as { journal_mode: string };
    expect(mode.journal_mode.toLowerCase()).toBe("wal");

    const tables = (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>
    ).map(row => row.name);
    expect(tables).toEqual(expect.arrayContaining(["state_documents", "launch_records", "outbox_events"]));

    // Singleton cache returns the same live handle for normalized paths and cleanly closes on closeUnifiedDb.
    expect(openUnifiedDb(path.join(dir, ".")) === db).toBe(true);
    closeUnifiedDb(dir);
    expect(() => db.prepare("SELECT 1")).toThrow(/not open/i);
    const reopened = openUnifiedDb(dir);
    expect(reopened !== db).toBe(true);
    expect((reopened.prepare("SELECT 1 AS ok").get() as { ok: number }).ok).toBe(1);
  });

  it("atomically migrates legacy JSON into state_documents and backs up original as .migrated.bak without data loss", async () => {
    const dir = await makeTemp("pn-phase4-migrate-");
    const legacyPath = path.join(dir, "legacy-links.json");
    const legacyPayload = {
      version: 1,
      revision: 4,
      updatedAt: "2026-12-28T10:00:00.000Z",
      edges: [
        {
          id: "space_task:wks_1->task_1",
          relation: "space_task",
          fromType: "space",
          fromId: "wks_1",
          toType: "task",
          toId: "task_1",
          createdAt: "2026-12-28T10:00:00.000Z",
          updatedAt: "2026-12-28T10:00:00.000Z",
        },
      ],
    };
    await writeFile(legacyPath, JSON.stringify(legacyPayload, null, 2), "utf8");

    const db = openUnifiedDb(dir);
    const first = await migrateJsonDocumentIfNeeded(db, "links", legacyPath, raw => raw as typeof legacyPayload);
    expect(first.migrated).toBe(true);
    expect(first.backupPath).toBe(`${legacyPath}.migrated.bak`);
    expect(first.value).toEqual(legacyPayload);

    // Original file is moved to .migrated.bak cleanly with intact contents.
    await expect(stat(legacyPath)).rejects.toThrow();
    const backup = JSON.parse(await readFile(`${legacyPath}.migrated.bak`, "utf8"));
    expect(backup).toEqual(legacyPayload);

    // SQLite holds authoritative row with recorded lastStatKey (even when backupLegacy=true) and second migration call is a strict no-op.
    const stored = readStateDocument<typeof legacyPayload>(db, "links");
    expect(stored?.payload).toEqual(legacyPayload);
    const meta = getStateDocumentMeta(db, "links");
    expect(meta?.lastStatKey).toBeTruthy();
    const second = await migrateJsonDocumentIfNeeded(db, "links", legacyPath, raw => raw as typeof legacyPayload);
    expect(second.migrated).toBe(false);
    expect(second.value).toEqual(legacyPayload);
  });

  it("persists LinkStore, SpaceStore, TaxonomyStore, PromptStore, and WorkspaceTitleCache into unified-state.sqlite across restarts", async () => {
    const dir = await makeTemp("pn-phase4-stores-");

    // Seed legacy links.json + workspace-titles.json to verify auto-migration through real stores.
    await writeFile(
      path.join(dir, "links.json"),
      JSON.stringify({
        version: 1,
        revision: 1,
        updatedAt: "2026-12-28T00:00:00.000Z",
        edges: [
          {
            id: "space_project:wks_legacy->pool:legacy",
            relation: "space_project",
            fromType: "space",
            fromId: "wks_legacy",
            toType: "project",
            toId: "pool:legacy",
            createdAt: "2026-12-28T00:00:00.000Z",
            updatedAt: "2026-12-28T00:00:00.000Z",
          },
        ],
      }),
    );
    await writeFile(
      path.join(dir, "workspace-titles.json"),
      JSON.stringify({
        version: 1,
        entries: { wks_legacy: { title: "旧空间标题", updatedAt: "2026-12-28T00:00:00.000Z" } },
      }),
    );

    const links = new LinkStore({ file: path.join(dir, "links.json") });
    expect(await links.spaceProjectOf("wks_legacy")).toBe("pool:legacy");
    await expect(stat(path.join(dir, "links.json.migrated.bak"))).resolves.toBeTruthy();
    await links.setSpaceProject("wks_new", "pool:new");

    const spaces = new SpaceStore(dir);
    await spaces.update(file => {
      file.entries["pool:new"] = {
        key: "pool:new",
        workspaceId: "wks_new",
        title: "新空间",
        projectId: "prj_1",
        poolId: "pool:new",
        isolation: "local",
        state: "active",
        createdAt: "2026-12-28T00:00:00.000Z",
        updatedAt: "2026-12-28T00:00:00.000Z",
      };
    });

    const taxonomy = new TaxonomyStore(dir);
    const tax = await taxonomy.write(0, current => applyTaxonomyOperation(current, { type: "pool.create", name: "核心池" }));
    expect(tax.pools).toHaveLength(1);

    const prompts = new PromptStore(dir);
    const createdPrompt = await prompts.write({
      requestId: "prompt-p4-1",
      operation: { type: "create", fields: { title: "审查模板", body: "检查 {{item}}", tags: ["review"], pinned: true } },
    });

    const titles = new WorkspaceTitleCache({ root: dir });
    expect(await titles.get("wks_legacy")).toBe("旧空间标题");
    await expect(stat(path.join(dir, "workspace-titles.json.migrated.bak"))).resolves.toBeTruthy();
    titles.remember("wks_new", "全新工作区标题");
    await titles.flush();
    titles.dispose();

    // Simulate process restart by closing unified DB handles and verifying all namespaces in unified-state.sqlite.
    closeUnifiedDb(dir);
    await expect(stat(unifiedDbPath(dir))).resolves.toBeTruthy();

    const db = openUnifiedDb(dir);
    const namespaces = (
      db.prepare("SELECT namespace FROM state_documents ORDER BY namespace ASC").all() as Array<{ namespace: string }>
    ).map(r => r.namespace);
    expect(namespaces).toEqual(expect.arrayContaining(["links", "prompts", "spaces", "taxonomy", "workspace_titles"]));

    expect(await new LinkStore({ file: path.join(dir, "links.json") }).spaceProjectOf("wks_new")).toBe("pool:new");
    expect((await new SpaceStore(dir).read()).entries["pool:new"]?.workspaceId).toBe("wks_new");
    expect((await new TaxonomyStore(dir).read()).pools[0]?.name).toBe("核心池");
    expect((await new PromptStore(dir).get(createdPrompt.promptId))?.title).toBe("审查模板");
    const titlesReloaded = new WorkspaceTitleCache({ root: dir });
    expect(await titlesReloaded.get("wks_new")).toBe("全新工作区标题");
    titlesReloaded.dispose();
  });
});

describe("Phase 4.2: LaunchStore SQLite WAL indexed queries & restart durability", () => {
  const sampleJournal = (patch: Partial<Journal> & { launchId: string }): Journal => ({
    inputHash: "hash-1",
    stage: "started",
    workspaceId: "wks_alpha",
    agentId: "ag_alpha",
    error: null,
    itemId: "00000000-0000-4000-8000-000000000101",
    sourceProjectId: "prj_1",
    projectId: "prj_1",
    isolation: "local",
    createdAt: "2026-12-28T08:00:00.000Z",
    ...patch,
  });

  it("persists launch records in SQLite with B-tree index queries on item_id, workspace_id, and status", async () => {
    const dir = await makeTemp("pn-phase4-launch-");
    const launchesDir = path.join(dir, "launches");
    const store = new LaunchStore(launchesDir, { mirrorJson: false });

    await store.upsert(sampleJournal({
      launchId: "launch-idx-001",
      itemId: "00000000-0000-4000-8000-000000000101",
      workspaceId: "wks_alpha",
      stage: "started",
      createdAt: "2026-12-28T08:00:00.000Z",
    }));
    await store.upsert(sampleJournal({
      launchId: "launch-idx-002",
      itemId: "00000000-0000-4000-8000-000000000102",
      workspaceId: "wks_beta",
      agentId: null,
      stage: "queued",
      createdAt: "2026-12-28T09:00:00.000Z",
    }));
    await store.upsert(sampleJournal({
      launchId: "launch-idx-003",
      itemId: "00000000-0000-4000-8000-000000000101",
      workspaceId: "wks_beta",
      agentId: "ag_beta",
      stage: "started",
      createdAt: "2026-12-28T10:00:00.000Z",
    }));

    // Verify SQLite uses indexes rather than full table scans.
    const db = openUnifiedDb(dir);
    const itemPlan = (
      db.prepare("EXPLAIN QUERY PLAN SELECT * FROM launch_records WHERE item_id = ?").all("00000000-0000-4000-8000-000000000101") as Array<{ detail: string }>
    ).map(r => r.detail).join(" ");
    const wsPlan = (
      db.prepare("EXPLAIN QUERY PLAN SELECT * FROM launch_records WHERE workspace_id = ?").all("wks_beta") as Array<{ detail: string }>
    ).map(r => r.detail).join(" ");
    const statusPlan = (
      db.prepare("EXPLAIN QUERY PLAN SELECT * FROM launch_records WHERE status = ?").all("queued") as Array<{ detail: string }>
    ).map(r => r.detail).join(" ");
    expect(itemPlan).toContain("idx_launch_records_item_id");
    expect(wsPlan).toContain("idx_launch_records_workspace_id");
    expect(statusPlan).toContain("idx_launch_records_status");

    // Simulate restart and verify indexed queries & ordering.
    closeUnifiedDb(dir);
    const restarted = new LaunchStore(launchesDir, { mirrorJson: false });
    expect((await restarted.listByItemId("00000000-0000-4000-8000-000000000101")).map(r => r.launchId)).toEqual([
      "launch-idx-003",
      "launch-idx-001",
    ]);
    expect((await restarted.listByWorkspaceId("wks_beta")).map(r => r.launchId)).toEqual([
      "launch-idx-003",
      "launch-idx-002",
    ]);
    expect((await restarted.listByStatus("queued")).map(r => r.launchId)).toEqual(["launch-idx-002"]);
    expect((await restarted.getRecordByLaunchId("launch-idx-001"))?.agentId).toBe("ag_alpha");
  });

  it("imports legacy launches/*.json files on demand without scanning unchanged files repeatedly", async () => {
    const dir = await makeTemp("pn-phase4-launch-legacy-");
    const launchesDir = path.join(dir, "launches");
    await mkdir(launchesDir, { recursive: true });
    await writeFile(
      path.join(launchesDir, "launch-legacy-01.json"),
      JSON.stringify(sampleJournal({ launchId: "launch-legacy-01", workspaceId: "wks_old" })),
    );

    const store = new LaunchStore(launchesDir);
    const byWs = await store.listByWorkspaceId("wks_old");
    expect(byWs).toHaveLength(1);
    expect(byWs[0]?.launchId).toBe("launch-legacy-01");

    // External deletion of the JSON file across a restart is reconciled out of SQLite launch_records.
    closeUnifiedDb(dir);
    await unlink(path.join(launchesDir, "launch-legacy-01.json"));
    const restarted = new LaunchStore(launchesDir);
    expect(await restarted.listByWorkspaceId("wks_old")).toEqual([]);
    expect(await restarted.getRecordByLaunchId("launch-legacy-01")).toBeNull();
  });
});

describe("Phase 4.3: TransactionalOutbox (atomic enqueue, dedupe, backoff retries, graceful stop)", () => {
  it("supports atomic transactional enqueue (commit & rollback) and dedupeKey idempotency", async () => {
    const dir = await makeTemp("pn-phase4-outbox-tx-");
    const db = openUnifiedDb(dir);
    const outbox = new TransactionalOutbox({ db });

    // Rolled-back outer transaction rolls back both state_documents and outbox_events atomically.
    expect(() =>
      withUnifiedTx(db, () => {
        writeStateDocument(db, "tx_test", { step: "rolled-back" });
        outbox.enqueue("sync.workspace", { ws: "wks_abort" }, { dedupeKey: "wks_abort", db });
        throw new Error("simulated tx abort");
      }),
    ).toThrow("simulated tx abort");
    expect(readStateDocument(db, "tx_test")).toBeNull();
    expect(outbox.listEvents()).toHaveLength(0);

    // Committed outer transaction persists both state and outbox event atomically.
    let firstId = "";
    let dupRes!: ReturnType<TransactionalOutbox["enqueue"]>;
    withUnifiedTx(db, () => {
      writeStateDocument(db, "tx_test", { step: "committed" });
      firstId = outbox.enqueue("sync.workspace", { ws: "wks_ok" }, { dedupeKey: "wks_ok", db }).id;
      dupRes = outbox.enqueue("sync.workspace", { ws: "wks_ok" }, { dedupeKey: "wks_ok", db });
    });

    expect(dupRes).toEqual({ id: firstId, enqueued: false, deduplicated: true });
    expect(outbox.listEvents({ status: "pending" })).toHaveLength(1);
    await outbox.stop();
  });

  it("drains serially with exponential backoff retries up to maxAttempts=3 and stops with zero timers", async () => {
    const dir = await makeTemp("pn-phase4-outbox-retry-");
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

    // Attempt 1: both fail and schedule exponential backoff (+100ms).
    const pass1 = await outbox.drain();
    expect(pass1).toEqual({ processed: 2, succeeded: 0, retried: 2, failed: 0 });
    expect(outbox.getEvent(flaky.id)).toMatchObject({ status: "pending", attempts: 1, nextAttemptAt: nowMs + 100, lastError: "transient failure" });
    expect(outbox.getEvent(fatal.id)).toMatchObject({ status: "pending", attempts: 1, nextAttemptAt: nowMs + 100 });

    // Before backoff expires, drain processes nothing.
    nowMs += 50;
    expect(await outbox.drain()).toEqual({ processed: 0, succeeded: 0, retried: 0, failed: 0 });

    // Attempt 2 (+100ms): flaky succeeds, fatal fails again and schedules +200ms backoff.
    nowMs += 50;
    const pass2 = await outbox.drain();
    expect(pass2).toEqual({ processed: 2, succeeded: 1, retried: 1, failed: 0 });
    expect(outbox.getEvent(flaky.id)).toMatchObject({ status: "completed", lastError: null });
    expect(outbox.getEvent(fatal.id)).toMatchObject({ status: "pending", attempts: 2, nextAttemptAt: nowMs + 200 });

    // Once completed, the same dedupeKey can be enqueued fresh again.
    const reEnqueued = outbox.enqueue("flaky.event", { label: "flaky-2" }, { dedupeKey: "k-flaky" });
    expect(reEnqueued.enqueued).toBe(true);
    expect(reEnqueued.id).not.toBe(flaky.id);

    // Attempt 3 (+200ms): fatal hits maxAttempts=3 -> terminal `failed`; flaky-2 succeeds.
    nowMs += 200;
    const pass3 = await outbox.drain();
    expect(pass3).toEqual({ processed: 2, succeeded: 1, retried: 0, failed: 1 });
    expect(outbox.getEvent(fatal.id)).toMatchObject({ status: "failed", attempts: 3, lastError: "permanent failure #3" });
    expect(outbox.getEvent(reEnqueued.id)?.status).toBe("completed");

    // Start + delayed event arms a timer; stop() clears all timers cleanly.
    outbox.start();
    outbox.enqueue("flaky.event", { label: "delayed" }, { delayMs: 60_000 });
    expect(outbox.hasPendingTimer()).toBe(true);
    await outbox.stop();
    expect(outbox.hasPendingTimer()).toBe(false);
  });

  it("never fires registered handlers before an outer withUnifiedTx commits (0 calls on rollback, 1 call on commit)", async () => {
    const dir = await makeTemp("pn-phase4-outbox-rollback-");
    const db = openUnifiedDb(dir);
    const outbox = new TransactionalOutbox({ db });
    const handler = vi.fn(async () => undefined);
    outbox.registerHandler<{ step: string }>("tx.sideeffect", handler);
    outbox.start();

    // Outer transaction rolls back after enqueuing -> handler MUST be invoked 0 times.
    expect(() =>
      withUnifiedTx(db, () => {
        writeStateDocument(db, "tx_guard", { step: "aborted" });
        outbox.enqueue("tx.sideeffect", { step: "aborted" }, { dedupeKey: "k-abort", db });
        throw new Error("boom rollback");
      }),
    ).toThrow("boom rollback");

    await new Promise(resolve => setTimeout(resolve, 20));
    expect(handler).toHaveBeenCalledTimes(0);
    expect(outbox.listEvents({ kind: "tx.sideeffect" })).toHaveLength(0);

    // Outer transaction commits -> handler is invoked exactly once asynchronously after COMMIT.
    let committedId = "";
    withUnifiedTx(db, () => {
      writeStateDocument(db, "tx_guard", { step: "committed" });
      committedId = outbox.enqueue("tx.sideeffect", { step: "committed" }, { dedupeKey: "k-commit", db }).id;
    });
    expect(handler).toHaveBeenCalledTimes(0); // Still async after synchronous tx commit.

    await vi.waitFor(() => {
      expect(handler).toHaveBeenCalledTimes(1);
    });
    expect(outbox.getEvent(committedId)?.status).toBe("completed");
    await outbox.stop();
  });

  it("filters unregistered kinds in SQL so >50 unregistered pending events never starve registered handlers or spin", async () => {
    const dir = await makeTemp("pn-phase4-outbox-starve-");
    const db = openUnifiedDb(dir);
    const outbox = new TransactionalOutbox({ db });

    // Seed 60 unregistered pending events ahead of 1 registered event.
    for (let i = 0; i < 60; i += 1) {
      outbox.enqueue("unregistered.noise", { index: i });
    }
    const target = outbox.enqueue("registered.work", { ok: true });

    const handled: unknown[] = [];
    outbox.registerHandler("registered.work", async payload => {
      handled.push(payload);
    });
    outbox.start();

    await vi.waitFor(() => {
      expect(handled).toEqual([{ ok: true }]);
    });
    expect(outbox.getEvent(target.id)?.status).toBe("completed");
    expect(outbox.listEvents({ kind: "unregistered.noise", status: "pending" })).toHaveLength(60);
    expect(outbox.hasPendingTimer()).toBe(false);
    await outbox.stop();
  });
});

describe("Phase 4.4: Explicit Harel Statecharts (TaskLifecycle & LaunchLifecycle)", () => {
  it("validates TaskLifecycleState transitions and enforces userLockedStatus redline against reconciler", () => {
    // Legal standard transitions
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

    // Illegal transition: raw START_WORK directly from `done` without REOPEN is rejected.
    expect(transitionTaskState("done", { type: "START_WORK", actor: "agent" })).toEqual({
      allowed: false,
      changed: false,
      from: "done",
      to: "done",
      event: "START_WORK",
      sideEffect: "none",
      reason: "invalid_transition",
    });

    // Human-rights redline: reconciler MUST NEVER override a userLockedStatus task!
    expect(
      transitionTaskState("doing", { type: "COMPLETE", actor: "reconciler" }, { userLockedStatus: true }),
    ).toEqual({
      allowed: false,
      changed: false,
      from: "doing",
      to: "doing",
      event: "COMPLETE",
      sideEffect: "none",
      reason: "user_locked_status",
    });
    expect(
      canTransitionTask("todo", { type: "START_WORK", actor: "reconciler" }, { lockedFields: ["title", "status"] }),
    ).toBe(false);

    // Agent MUST ALSO be blocked from overriding `userLockedStatus` or invoking `MANUAL_OVERRIDE` without `force: true`.
    expect(
      transitionTaskState("doing", { type: "COMPLETE", actor: "agent" }, { userLockedStatus: true }),
    ).toEqual({
      allowed: false,
      changed: false,
      from: "doing",
      to: "doing",
      event: "COMPLETE",
      sideEffect: "none",
      reason: "user_locked_status",
    });
    expect(
      canTransitionTask("todo", { type: "START_WORK", actor: "agent" }, { lockedFields: ["status"] }),
    ).toBe(false);
    expect(
      transitionTaskState("todo", { type: "MANUAL_OVERRIDE", target: "done", actor: "agent" }),
    ).toMatchObject({ allowed: false, reason: "forbidden_actor" });
    expect(
      transitionTaskState("doing", { type: "COMPLETE", actor: "agent", force: true }, { userLockedStatus: true }),
    ).toMatchObject({ allowed: true, to: "done", sideEffect: "archive" });
    expect(
      transitionTaskState("todo", { type: "MANUAL_OVERRIDE", target: "done", actor: "agent", force: true }, { userLockedStatus: true }),
    ).toMatchObject({ allowed: true, to: "done", sideEffect: "archive" });

    // Reconciler cannot invoke MANUAL_OVERRIDE or regress a `done` task back to `doing` / `todo` / `inbox`.
    expect(
      transitionTaskState("todo", { type: "MANUAL_OVERRIDE", target: "done", actor: "reconciler" }),
    ).toMatchObject({ allowed: false, reason: "forbidden_actor" });
    expect(
      transitionTaskState("done", { type: "START_WORK", actor: "reconciler" }),
    ).toMatchObject({ allowed: false, reason: "invalid_transition" });
    expect(
      transitionTaskState("done", { type: "REOPEN", target: "todo", actor: "reconciler" }),
    ).toMatchObject({ allowed: false, reason: "forbidden_actor" });
    expect(
      transitionTaskState("done", { type: "MOVE_INBOX", actor: "reconciler" }),
    ).toMatchObject({ allowed: false, reason: "forbidden_actor" });

    // Human user CAN always override / transition even when userLockedStatus is true.
    expect(
      transitionTaskState("doing", { type: "COMPLETE", actor: "user" }, { userLockedStatus: true }),
    ).toMatchObject({ allowed: true, to: "done", sideEffect: "archive" });
    expect(
      transitionTaskState("done", { type: "MANUAL_OVERRIDE", target: "inbox", actor: "user" }, { userLockedStatus: true }),
    ).toMatchObject({ allowed: true, to: "inbox", sideEffect: "restore" });

    // Lifecycle action projection
    expect(deriveTaskLifecycleAction({ previousStatus: "doing", nextStatus: "done" })).toBe("done");
    expect(deriveTaskLifecycleAction({ previousStatus: "done", nextStatus: "doing" })).toBe("reopen");
    expect(deriveTaskLifecycleAction({ previousStatus: "todo", nextStatus: "doing" })).toBeNull();
    expect(deriveTaskLifecycleAction({ deleted: true })).toBe("delete");
    expect(deriveTaskLifecycleAction({ restored: true })).toBe("restore");
  });

  it("validates LaunchLifecycleState transitions, terminal states, and journal stage projections", () => {
    expect(isTerminalLaunchState("failed")).toBe(true);
    expect(isTerminalLaunchState("rejected")).toBe(true);
    expect(isTerminalLaunchState("ended")).toBe(true);
    expect(isTerminalLaunchState("running")).toBe(false);
    expect(isTerminalLaunchState("queued")).toBe(false);

    // Legal non-terminal transitions
    expect(canTransitionLaunch("queued", "launching")).toBe(true);
    expect(canTransitionLaunch("launching", "starting")).toBe(true);
    expect(canTransitionLaunch("starting", "running")).toBe(true);
    expect(canTransitionLaunch("running", "needs")).toBe(true);
    expect(canTransitionLaunch("needs", "running")).toBe(true);
    expect(canTransitionLaunch("running", "idle")).toBe(true);
    expect(canTransitionLaunch("idle", "ended")).toBe(true);

    // Illegal transitions & terminal state guards
    expect(canTransitionLaunch("queued", "idle")).toBe(false);
    expect(transitionLaunchState("failed", "running")).toEqual({
      allowed: false,
      from: "failed",
      to: "running",
      reason: "terminal_state",
    });
    expect(transitionLaunchState("rejected", "launching")).toMatchObject({ allowed: false, reason: "terminal_state" });
    expect(transitionLaunchState("ended", "idle")).toMatchObject({ allowed: false, reason: "terminal_state" });
    expect(transitionLaunchState("queued", "waiting")).toMatchObject({ allowed: false, reason: "invalid_transition" });

    // Journal stage table & projection
    expect(canTransitionLaunchStage("prepared", "creating_workspace")).toBe(true);
    expect(canTransitionLaunchStage("workspace_ready", "queued")).toBe(true);
    expect(canTransitionLaunchStage("started", "queued")).toBe(false);
    expect(launchStageToLifecycleState("queued")).toBe("queued");
    expect(launchStageToLifecycleState("creating_workspace")).toBe("launching");
    expect(launchStageToLifecycleState("agent_ready")).toBe("starting");
    expect(launchStageToLifecycleState("uncertain")).toBe("check");
    expect(launchStageToLifecycleState("started", { liveAgentStatus: "running" })).toBe("running");
    expect(launchStageToLifecycleState("started", { liveAgentStatus: "running", pendingPermissions: 1 })).toBe("needs");
    expect(launchStageToLifecycleState("started", { archivedAt: "2026-12-28T00:00:00.000Z" })).toBe("ended");

    expect(isLifecycleManagedLaunch({ stage: "started", bound: false })).toBe(true);
    expect(isLifecycleManagedLaunch({ stage: "started", bound: true })).toBe(false);
    expect(isLifecycleManagedLaunch({ stage: "queued", bound: false })).toBe(false);
  });
});
