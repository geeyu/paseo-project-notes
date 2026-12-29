import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, rm, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { WORKSPACE_META_KEYS } from "../shared/space-checklist";
import {
  LEGACY_UNIFIED_DB_FILENAME,
  UNIFIED_DB_FILENAME,
  closeUnifiedDb,
  getStateDocumentMeta,
  migrateJsonDocumentIfNeeded,
  openUnifiedDb,
  readStateDocument,
  unifiedDbPath,
  withUnifiedTx,
  writeStateDocument,
} from "../server/unified-db";
import { BoardStore, pluginDataRoot } from "../server/store";
import { AdminService } from "../server/admin-service";
import { createPluginContainer } from "../server/adapters/container";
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
  it("initializes single unified boards.sqlite in WAL mode with normalized tables and indexes", async () => {
    const dir = await makeTemp("pn-phase4-wal-");
    const db = openUnifiedDb(dir);

    expect(UNIFIED_DB_FILENAME).toBe("boards.sqlite");
    const mode = db.prepare("PRAGMA journal_mode").get() as { journal_mode: string };
    expect(mode.journal_mode.toLowerCase()).toBe("wal");
    const timeout = db.prepare("PRAGMA busy_timeout").get() as { timeout: number };
    expect(timeout.timeout).toBe(5000);

    const tables = (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>
    ).map(row => row.name);
    expect(tables).toEqual(expect.arrayContaining(["state_documents", "state_document_meta", "launch_records", "outbox_events"]));

    // Singleton cache returns the same live handle for normalized paths and cleanly closes on closeUnifiedDb.
    expect(openUnifiedDb(path.join(dir, ".")) === db).toBe(true);
    closeUnifiedDb(dir);
    expect(() => db.prepare("SELECT 1")).toThrow(/not open/i);
    const reopened = openUnifiedDb(dir);
    expect(reopened !== db).toBe(true);
    expect((reopened.prepare("SELECT 1 AS ok").get() as { ok: number }).ok).toBe(1);
  });

  it("shares a single SQLite WAL file between BoardStore and openUnifiedDb, isolates close(), and auto-merges legacy unified-state.sqlite into .merged.bak", async () => {
    const dir = await makeTemp("pn-phase4-single-db-");
    const boardStore = new BoardStore(dir);

    // 1. BoardStore and openUnifiedDb target the exact same physical SQLite file (`boards.sqlite`).
    expect(boardStore.dbPath).toBe(unifiedDbPath(dir));

    // Seed BoardStore first so `boards.sqlite` exists with board tables.
    const created = await boardStore.write({
      projectId: "prj_single",
      requestId: "single-db-create-1",
      operation: {
        type: "create",
        fields: { kind: "task", title: "单库合并任务", body: "验证双库归一", status: "doing", priority: "high", pinned: false },
      },
    });

    // 2. Seed a legacy `unified-state.sqlite` in WAL mode in the same directory containing all 4 tables.
    const legacyPath = path.join(dir, LEGACY_UNIFIED_DB_FILENAME);
    const legacyDb = new DatabaseSync(legacyPath);
    legacyDb.exec("PRAGMA journal_mode = WAL;");
    legacyDb.exec(`
      CREATE TABLE state_documents (
        namespace TEXT PRIMARY KEY,
        payload_json TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE state_document_meta (
        namespace TEXT PRIMARY KEY,
        legacy_path TEXT,
        last_stat_key TEXT,
        migrated_at TEXT NOT NULL
      );
      CREATE TABLE launch_records (
        launch_id TEXT PRIMARY KEY,
        item_id TEXT NOT NULL,
        workspace_id TEXT,
        agent_id TEXT,
        status TEXT,
        updated_at TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );
      CREATE TABLE outbox_events (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        dedupe_key TEXT,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        next_attempt_at INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    legacyDb
      .prepare("INSERT INTO state_documents (namespace, payload_json, version, updated_at) VALUES (?, ?, ?, ?)")
      .run("links", JSON.stringify({ version: 1, revision: 7, edges: [{ id: "edge-legacy-1" }] }), 7, "2026-12-28T09:00:00.000Z");
    legacyDb
      .prepare("INSERT INTO state_document_meta (namespace, legacy_path, last_stat_key, migrated_at) VALUES (?, ?, ?, ?)")
      .run("links", path.join(dir, "links.json"), "stat-legacy-1", "2026-12-28T09:00:00.000Z");
    legacyDb
      .prepare("INSERT INTO launch_records (launch_id, item_id, workspace_id, agent_id, status, updated_at, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run("launch-legacy-merge-1", created.itemId, "wks_legacy_1", "ag_legacy_1", "started", "2026-12-28T09:00:00.000Z", JSON.stringify({ launchId: "launch-legacy-merge-1" }));
    legacyDb
      .prepare("INSERT INTO outbox_events (id, kind, dedupe_key, payload_json, status, attempts, last_error, next_attempt_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run("evt-legacy-1", "workspace.sync_stats", "wks_legacy_1", JSON.stringify({ workspaceId: "wks_legacy_1" }), "completed", 0, null, 1700000000000, "2026-12-28T09:00:00.000Z", "2026-12-28T09:00:00.000Z");
    legacyDb.close();

    // 3. Opening unified DB auto-merges legacy `unified-state.sqlite` losslessly into `boards.sqlite` and creates `.merged.bak`.
    const unified = openUnifiedDb(dir);
    const tables = (
      unified.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>
    ).map(r => r.name);
    expect(tables).toEqual(
      expect.arrayContaining([
        "boards",
        "items",
        "item_history",
        "receipts",
        "state_documents",
        "state_document_meta",
        "launch_records",
        "outbox_events",
      ]),
    );

    expect(readStateDocument<{ revision: number; edges: Array<{ id: string }> }>(unified, "links")?.payload).toEqual({
      version: 1,
      revision: 7,
      edges: [{ id: "edge-legacy-1" }],
    });
    expect(getStateDocumentMeta(unified, "links")?.lastStatKey).toBe("stat-legacy-1");
    expect(
      unified.prepare("SELECT launch_id, workspace_id FROM launch_records WHERE launch_id = ?").get("launch-legacy-merge-1"),
    ).toEqual({ launch_id: "launch-legacy-merge-1", workspace_id: "wks_legacy_1" });
    expect(
      unified.prepare("SELECT id, kind, status FROM outbox_events WHERE id = ?").get("evt-legacy-1"),
    ).toEqual({ id: "evt-legacy-1", kind: "workspace.sync_stats", status: "completed" });

    // Legacy file renamed to `.merged.bak` and companion `-wal`/`-shm` cleaned up.
    await expect(stat(legacyPath)).rejects.toThrow();
    await expect(stat(`${legacyPath}.merged.bak`)).resolves.toBeTruthy();
    await expect(stat(`${legacyPath}-wal`)).rejects.toThrow();
    await expect(stat(`${legacyPath}-shm`)).rejects.toThrow();

    // 4. Handle isolation: closing BoardStore must NOT break openUnifiedDb, and closing unified DB must NOT break BoardStore.
    boardStore.close();
    expect(readStateDocument(unified, "links")?.version).toBe(7);

    const boardStore2 = new BoardStore(dir);
    expect((await boardStore2.read("prj_single")).items[0]?.title).toBe("单库合并任务");
    closeUnifiedDb(dir);
    expect((await boardStore2.read("prj_single")).items[0]?.id).toBe(created.itemId);
    boardStore2.close();
  });

  it("maps default pluginDataRoot() to the same boards/boards.sqlite as default BoardStore()", async () => {
    const prevHome = process.env.PASEO_HOME;
    const home = await makeTemp("pn-phase4-prod-layout-");
    process.env.PASEO_HOME = home;
    try {
      const defaultBoards = new BoardStore();
      const dataRoot = pluginDataRoot();
      expect(unifiedDbPath()).toBe(defaultBoards.dbPath);
      expect(unifiedDbPath(dataRoot)).toBe(defaultBoards.dbPath);

      // Seed legacy `<pluginDataRoot>/unified-state.sqlite` and verify openUnifiedDb(dataRoot) merges it into `boards/boards.sqlite`.
      await mkdir(dataRoot, { recursive: true });
      const legacyProdPath = path.join(dataRoot, LEGACY_UNIFIED_DB_FILENAME);
      const legacyDb = new DatabaseSync(legacyProdPath);
      legacyDb.exec(
        "CREATE TABLE state_documents (namespace TEXT PRIMARY KEY, payload_json TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL);",
      );
      legacyDb
        .prepare("INSERT INTO state_documents (namespace, payload_json, version, updated_at) VALUES (?, ?, ?, ?)")
        .run("prod_ns", JSON.stringify({ migrated: true }), 1, "2026-12-28T10:00:00.000Z");
      legacyDb.close();

      const db = openUnifiedDb(dataRoot);
      expect(readStateDocument<{ migrated: boolean }>(db, "prod_ns")?.payload).toEqual({ migrated: true });
      await expect(stat(`${legacyProdPath}.merged.bak`)).resolves.toBeTruthy();
      defaultBoards.close();
      closeUnifiedDb(dataRoot);
    } finally {
      if (prevHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevHome;
    }
  });

  it("aligns AdminService({ env: { PASEO_HOME: customTmp } }) and all independent stores onto a single boards.sqlite without dual-DB split", async () => {
    const customTmp = await makeTemp("pn-phase4-admin-env-");
    const customEnv = { PASEO_HOME: customTmp };
    const dataRoot = pluginDataRoot(customEnv);
    const service = new AdminService({ env: customEnv });
    const outbox = new TransactionalOutbox({ env: customEnv });
    const titles = new WorkspaceTitleCache({ env: customEnv });

    try {
      const expectedDbPath = service.boards.dbPath;
      expect(expectedDbPath).toBe(path.join(dataRoot, "boards", UNIFIED_DB_FILENAME));
      expect(unifiedDbPath(dataRoot, customEnv)).toBe(expectedDbPath);
      expect(unifiedDbPath(dataRoot)).toBe(expectedDbPath);
      expect(unifiedDbPath(path.dirname(expectedDbPath))).toBe(expectedDbPath);

      await service.boards.write({
        projectId: "__inbox__",
        requestId: "admin-single-db-task-1",
        operation: {
          type: "create",
          fields: { kind: "task", title: "自定义 PASEO_HOME 任务", body: "验证单库无分裂", status: "todo", priority: "normal", pinned: false },
        },
      });
      await service.taxonomy.write(0, current => applyTaxonomyOperation(current, { type: "pool.create", name: "隔离环境池" }));
      await service.links.setSpaceProject("wks_custom_env", "pool:custom");
      await service.spaces.update(file => {
        file.entries["pool:custom"] = {
          key: "pool:custom",
          workspaceId: "wks_custom_env",
          title: "隔离空间",
          projectId: "prj_env",
          poolId: "pool:custom",
          isolation: "local",
          state: "active",
          createdAt: "2026-12-29T00:00:00.000Z",
          updatedAt: "2026-12-29T00:00:00.000Z",
        };
      });
      await service.prompts.write({
        requestId: "admin-single-db-prompt-1",
        operation: { type: "create", fields: { title: "环境模板", body: "内容", tags: [], pinned: false } },
      });
      outbox.enqueue("custom.env.event", { ok: true }, { dedupeKey: "custom-env-1" });
      titles.remember("wks_custom_env", "隔离工作区标题");
      await titles.flush();

      // Must NOT create a split `<pluginDataRoot>/boards.sqlite` file!
      await expect(stat(path.join(dataRoot, UNIFIED_DB_FILENAME))).rejects.toThrow();
      await expect(stat(expectedDbPath)).resolves.toBeTruthy();

      // Verify all tables & namespaces live inside the exact same physical `boards/boards.sqlite`.
      const inspectDb = new DatabaseSync(expectedDbPath);
      try {
        const namespaces = (
          inspectDb.prepare("SELECT namespace FROM state_documents ORDER BY namespace ASC").all() as Array<{ namespace: string }>
        ).map(row => row.namespace);
        expect(namespaces).toEqual(expect.arrayContaining(["links", "prompts", "spaces", "taxonomy", "workspace_titles"]));
        const itemCount = inspectDb.prepare("SELECT COUNT(*) AS cnt FROM items").get() as { cnt: number };
        expect(itemCount.cnt).toBe(1);
        const outboxCount = inspectDb.prepare("SELECT COUNT(*) AS cnt FROM outbox_events WHERE kind = 'custom.env.event'").get() as { cnt: number };
        expect(outboxCount.cnt).toBe(1);
      } finally {
        inspectDb.close();
      }
    } finally {
      titles.dispose();
      await outbox.stop();
      service.boards.close();
      closeUnifiedDb(dataRoot, customEnv);
    }
  });

  it("checkpoints legacy WAL into .merged.bak, preserves -wal/-shm if rename fails, and retries merge on subsequent openUnifiedDb", async () => {
    const dir = await makeTemp("pn-phase4-legacy-rename-guard-");
    const legacyPath = path.join(dir, LEGACY_UNIFIED_DB_FILENAME);
    const legacyDb = new DatabaseSync(legacyPath);
    try {
      legacyDb.exec("PRAGMA journal_mode = WAL;");
      legacyDb.exec("PRAGMA wal_autocheckpoint = 0;");
      legacyDb.exec(
        "CREATE TABLE state_documents (namespace TEXT PRIMARY KEY, payload_json TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL);",
      );
      legacyDb
        .prepare("INSERT INTO state_documents (namespace, payload_json, version, updated_at) VALUES (?, ?, ?, ?)")
        .run("wal_guard", JSON.stringify({ intact: true }), 1, "2026-12-29T00:00:00.000Z");

      // Block renameSync with a directory at `${legacyPath}.merged.bak` while legacyDb stays open in WAL mode
      // (so genuine SQLite -wal and -shm files remain on disk after DETACH).
      await mkdir(`${legacyPath}.merged.bak`);

      const db = openUnifiedDb(dir);
      expect(readStateDocument<{ intact: boolean }>(db, "wal_guard")?.payload).toEqual({ intact: true });
      // Because renameSync failed, legacyPath and its genuine -wal/-shm sidecars MUST remain untouched!
      await expect(stat(legacyPath)).resolves.toBeTruthy();
      await expect(stat(`${legacyPath}-wal`)).resolves.toBeTruthy();
      await expect(stat(`${legacyPath}-shm`)).resolves.toBeTruthy();

      // Write a second row solely into the uncheckpointed WAL while legacyDb stays open, remove the blocker,
      // and call openUnifiedDb(dir) (cache hit!) to prove retry + wal_checkpoint(TRUNCATE) + rename + cleanup.
      legacyDb
        .prepare("INSERT INTO state_documents (namespace, payload_json, version, updated_at) VALUES (?, ?, ?, ?)")
        .run("wal_guard_2", JSON.stringify({ checkpointed: true }), 1, "2026-12-29T00:01:00.000Z");
      await rm(`${legacyPath}.merged.bak`, { recursive: true, force: true });

      expect(openUnifiedDb(dir)).toBe(db);
      expect(readStateDocument<{ checkpointed: boolean }>(db, "wal_guard_2")?.payload).toEqual({ checkpointed: true });
      await expect(stat(legacyPath)).rejects.toThrow();
      await expect(stat(`${legacyPath}-wal`)).rejects.toThrow();
      await expect(stat(`${legacyPath}-shm`)).rejects.toThrow();
    } finally {
      legacyDb.close();
    }

    // Verify `.merged.bak` is a self-contained SQLite file containing both checkpointed WAL rows even after -wal deletion.
    const backupDb = new DatabaseSync(`${legacyPath}.merged.bak`);
    try {
      const row1 = backupDb.prepare("SELECT payload_json FROM state_documents WHERE namespace = 'wal_guard'").get() as { payload_json: string };
      const row2 = backupDb.prepare("SELECT payload_json FROM state_documents WHERE namespace = 'wal_guard_2'").get() as { payload_json: string };
      expect(JSON.parse(row1.payload_json)).toEqual({ intact: true });
      expect(JSON.parse(row2.payload_json)).toEqual({ checkpointed: true });
    } finally {
      backupDb.close();
    }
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

  it("retries workspace.sync_stats automatically via container outbox after first metadata failure and completes on second attempt", async () => {
    const prevHome = process.env.PASEO_HOME;
    const home = await makeTemp("pn-phase4-outbox-sync-stats-");
    process.env.PASEO_HOME = home;

    let nowMs = 1_700_000_000_000;
    const mockServer = {
      handle: vi.fn(),
      addHook: vi.fn(() => () => {}),
      registerSettings: vi.fn(() => ({
        read: async () => ({ status: "ready", values: { archiveOnDone: true, restoreOnReopen: true } }),
        subscribe: () => () => {},
      })),
    } as unknown as PluginServerContext;

    const container = createPluginContainer(mockServer, {
      outbox: {
        maxAttempts: 3,
        baseBackoffMs: 25,
        now: () => nowMs,
      },
    });

    try {
      // Seed one doing task linked to `wks_retry_sync`.
      const created = await container.store.write({
        projectId: "__inbox__",
        requestId: "outbox-sync-stats-task-1",
        operation: {
          type: "create",
          fields: {
            kind: "task",
            title: "Outbox 自动重试任务",
            body: "验证 workspace.sync_stats 失败重试",
            status: "doing",
            priority: "high",
            pinned: false,
          },
        },
      });
      await container.links.link({
        relation: "space_task",
        fromType: "space",
        fromId: "wks_retry_sync",
        toType: "task",
        toId: created.itemId,
      });

      const workspaceMeta: Record<string, unknown> = {};
      let setMetadataAttempts = 0;
      const flakyPaseo = {
        workspaces: {
          ref: vi.fn((id: string) => ({
            id,
            setMetadata: vi.fn(async (patch: Record<string, unknown>) => {
              setMetadataAttempts += 1;
              if (setMetadataAttempts === 1) {
                throw new Error("transient daemon busy");
              }
              Object.assign(workspaceMeta, patch);
            }),
          })),
        },
      };

      // Also verify `state_bus.emit` outbox handler delivers broadcasts cleanly.
      const busEvents: Array<{ workspaceId: string; reason: string }> = [];
      const offBus = container.stateBus.subscribe("wks_retry_sync", ev => {
        busEvents.push({ workspaceId: ev.workspaceId, reason: ev.reason });
      });
      container.outbox.enqueue(
        "state_bus.emit",
        { workspaceIds: ["wks_retry_sync"], kind: "board" },
        { dedupeKey: "test-bus-broadcast-1" },
      );

      // Enqueue `workspace.sync_stats` through the production helper.
      container.syncSpaceTaskStats(flakyPaseo, "wks_retry_sync");

      // Wait for attempt #1 to run and record transient failure + backoff.
      await vi.waitFor(() => {
        const events = container.outbox.listEvents({ kind: "workspace.sync_stats" });
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({
          status: "pending",
          attempts: 1,
          lastError: "transient daemon busy",
          nextAttemptAt: nowMs + 25,
        });
      });
      expect(setMetadataAttempts).toBe(1);
      expect(workspaceMeta[WORKSPACE_META_KEYS.TASK_STATS]).toBeUndefined();
      expect(busEvents).toContainEqual({ workspaceId: "wks_retry_sync", reason: "board" });
      offBus();

      // Advance deterministic clock past backoff window and drain -> attempt #2 succeeds!
      nowMs += 25;
      const retryDrain = await container.outbox.drain();
      expect(retryDrain.succeeded).toBeGreaterThanOrEqual(1);
      expect(setMetadataAttempts).toBe(2);

      const finalEvent = container.outbox.listEvents({ kind: "workspace.sync_stats" })[0]!;
      expect(finalEvent).toMatchObject({
        status: "completed",
        attempts: 1,
        lastError: null,
      });
      expect(workspaceMeta[WORKSPACE_META_KEYS.TASK_STATS]).toMatchObject({
        active: 1,
        doing: 1,
        done: 0,
        inbox: 0,
        designs: 0,
      });
    } finally {
      await container.dispose();
      expect(container.outbox.hasPendingTimer()).toBe(false);
      if (prevHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevHome;
    }
  });

  it("defers workspace.sync_stats on cold start without paseo instead of dropping it, and wakes immediately once paseo arrives", async () => {
    const prevHome = process.env.PASEO_HOME;
    const home = await makeTemp("pn-phase4-outbox-cold-start-");
    process.env.PASEO_HOME = home;

    const nowMs = 1_700_000_000_000;
    const dataRoot = pluginDataRoot();
    // Pre-seed a task + link + pending `workspace.sync_stats` event in SQLite BEFORE container starts (simulating restart).
    const seedBoards = new BoardStore();
    const created = await seedBoards.write({
      projectId: "__inbox__",
      requestId: "cold-start-task-1",
      operation: {
        type: "create",
        fields: { kind: "task", title: "冷启动待同步任务", body: "验证无 paseo 不丢事件", status: "doing", priority: "high", pinned: false },
      },
    });
    seedBoards.close();
    const seedLinks = new LinkStore();
    await seedLinks.link({
      relation: "space_task",
      fromType: "space",
      fromId: "wks_cold_start",
      toType: "task",
      toId: created.itemId,
    });
    const seedOutbox = new TransactionalOutbox({ rootDir: dataRoot, now: () => nowMs });
    const seeded = seedOutbox.enqueue(
      "workspace.sync_stats",
      { workspaceId: "wks_cold_start" },
      { dedupeKey: "workspace.sync_stats:wks_cold_start" },
    );
    await seedOutbox.stop();

    const mockServer = {
      handle: vi.fn(),
      addHook: vi.fn(() => () => {}),
      registerSettings: vi.fn(() => ({
        read: async () => ({ status: "ready", values: { archiveOnDone: true, restoreOnReopen: true } }),
        subscribe: () => () => {},
      })),
    } as unknown as PluginServerContext;

    const container = createPluginContainer(mockServer, {
      outbox: { maxAttempts: 3, baseBackoffMs: 25, now: () => nowMs },
    });

    try {
      // Initial drain while paseo is NOT ready must defer without consuming attempts or marking completed.
      await container.outbox.drain();
      const deferred = container.outbox.getEvent(seeded.id);
      expect(deferred).toMatchObject({
        status: "pending",
        attempts: 0,
      });
      expect(deferred!.nextAttemptAt).toBeGreaterThan(nowMs);

      // First valid paseo arrives (e.g. first RPC/Hook) -> rememberPaseoHost wakes outbox immediately!
      const workspaceMeta: Record<string, unknown> = {};
      let refAttempts = 0;
      const host = {
        workspaces: {
          ref: vi.fn((id: string) => {
            refAttempts += 1;
            if (refAttempts === 1) throw new Error("transient ref error");
            return {
              id,
              setMetadata: vi.fn(async (patch: Record<string, unknown>) => {
                Object.assign(workspaceMeta, patch);
              }),
            };
          }),
        },
      };

      container.rememberPaseoHost(host);

      // First woken attempt hits synchronous workspaces.ref() throw -> retries cleanly (P2-1 verification).
      await vi.waitFor(() => {
        expect(container.outbox.getEvent(seeded.id)).toMatchObject({
          status: "pending",
          attempts: 1,
          lastError: "transient ref error",
        });
      });

      // Wake again (or advance clock) -> second attempt succeeds and writes TASK_STATS!
      container.outbox.wakeNow("workspace.sync_stats");
      await vi.waitFor(() => {
        expect(container.outbox.getEvent(seeded.id)).toMatchObject({
          status: "completed",
          lastError: null,
        });
      });
      expect(workspaceMeta[WORKSPACE_META_KEYS.TASK_STATS]).toMatchObject({
        active: 1,
        doing: 1,
        done: 0,
      });
    } finally {
      await container.dispose();
      expect(container.outbox.hasPendingTimer()).toBe(false);
      if (prevHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevHome;
    }
  });

  it("preserves a new pending event when enqueued with the same dedupeKey while an earlier event is processing", async () => {
    const dir = await makeTemp("pn-phase4-outbox-inflight-dedupe-");
    const outbox = new TransactionalOutbox({ rootDir: dir });

    const seen: string[] = [];
    let releaseFirst!: () => void;
    let enteredFirst!: () => void;
    const firstEntered = new Promise<void>(resolve => { enteredFirst = resolve; });
    const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });

    outbox.registerHandler<{ seq: string }>("sync.state", async payload => {
      seen.push(payload.seq);
      if (payload.seq === "v1") {
        enteredFirst();
        await firstGate;
      }
    });

    const e1 = outbox.enqueue("sync.state", { seq: "v1" }, { dedupeKey: "ws:shared" });
    const drainPromise = outbox.drain();
    await firstEntered;

    // While v1 is `processing`, v2 MUST NOT be swallowed!
    expect(outbox.getEvent(e1.id)?.status).toBe("processing");
    const e2 = outbox.enqueue("sync.state", { seq: "v2" }, { dedupeKey: "ws:shared" });
    expect(e2.enqueued).toBe(true);
    expect(e2.deduplicated).toBe(false);
    expect(e2.id).not.toBe(e1.id);

    // While v2 is `pending`, v3 DOES deduplicate against pending v2.
    const e3 = outbox.enqueue("sync.state", { seq: "v3" }, { dedupeKey: "ws:shared" });
    expect(e3).toEqual({ id: e2.id, enqueued: false, deduplicated: true });

    releaseFirst();
    await drainPromise;

    expect(seen).toEqual(["v1", "v2"]);
    expect(outbox.getEvent(e1.id)?.status).toBe("completed");
    expect(outbox.getEvent(e2.id)?.status).toBe("completed");
    await outbox.stop();
  });

  it("prunes terminal completed/failed rows after drainSerial() to cap outbox_events growth", async () => {
    const dir = await makeTemp("pn-phase4-outbox-gc-");
    let nowMs = 1_700_000_000_000;
    const outbox = new TransactionalOutbox({
      rootDir: dir,
      now: () => nowMs,
    });
    outbox.registerHandler("gc.work", () => undefined);

    // Enqueue and drain 240 events -> default GC cap (200) keeps terminal rows bounded.
    for (let i = 0; i < 240; i += 1) {
      nowMs += 1;
      outbox.enqueue("gc.work", { index: i });
    }
    const drained = await outbox.drain();
    expect(drained.succeeded).toBe(240);

    const remaining = outbox.listEvents({ status: "completed", limit: 500 });
    expect(remaining.length).toBeLessThanOrEqual(200);
    expect(remaining.length).toBe(200);

    // Advance past 24h retention window and complete 1 new event -> older rows (> 24h) are pruned.
    nowMs += 25 * 60 * 60 * 1000;
    const fresh = outbox.enqueue("gc.work", { index: 999 });
    await outbox.drain();
    const afterAgePrune = outbox.listEvents({ status: "completed", limit: 500 });
    expect(afterAgePrune).toHaveLength(1);
    expect(afterAgePrune[0]?.id).toBe(fresh.id);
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

describe("Slice F1: SQLite single-connection self-lock prevention, cross-process cache truth, & outbox resilience", () => {
  it("handles 20-way concurrent BoardStore(prj_a/prj_b) + withUnifiedTx(outbox/links) in <500ms without self-lock or nested-tx error", async () => {
    const dir = await makeTemp("pn-f1-concurrent-");
    const boardStore = new BoardStore(dir);
    const unified = openUnifiedDb(dir);
    const links = new LinkStore({ file: path.join(dir, "links.json") });
    const outbox = new TransactionalOutbox({ db: unified });

    try {
      // Seed once so BoardStore acquires the shared connection, then assert exact handle sharing.
      await boardStore.write({
        projectId: "prj_a",
        requestId: "f1-seed-0",
        operation: {
          type: "create",
          fields: { kind: "task", title: "seed", body: "", status: "todo", priority: "normal", pinned: false },
        },
      });
      expect((boardStore as unknown as { db: DatabaseSync }).db).toBe(unified);

      // Verify expression index `idx_items_parent_id` is chosen by SQLite for parentId descendant lookups.
      const parentPlan = (
        unified
          .prepare("EXPLAIN QUERY PLAN SELECT item_json FROM items WHERE deleted_at IS NULL AND json_extract(item_json, '$.parentId') = ?")
          .all("00000000-0000-4000-8000-000000000001") as Array<{ detail: string }>
      ).map(r => r.detail).join(" ");
      expect(parentPlan).toContain("idx_items_parent_id");

      const startedAt = Date.now();
      const tasks: Promise<unknown>[] = [];
      for (let i = 0; i < 20; i += 1) {
        const projectId = i % 2 === 0 ? "prj_a" : "prj_b";
        tasks.push(
          boardStore.write({
            projectId,
            requestId: `f1-conc-${projectId}-${i}`,
            operation: {
              type: "create",
              fields: { kind: "task", title: `并发任务 ${i}`, body: "", status: "todo", priority: "normal", pinned: false },
            },
          }),
        );
        if (i % 3 === 0) {
          tasks.push(
            links.link({
              relation: "space_project",
              fromType: "space",
              fromId: `wks_conc_${i}`,
              toType: "project",
              toId: `pool:conc-${i}`,
            }),
          );
        }
        if (i % 2 === 0) {
          tasks.push(
            Promise.resolve().then(() =>
              withUnifiedTx(unified, () => {
                outbox.enqueue("f1.concurrent", { index: i }, { dedupeKey: `conc:${i}`, db: unified });
              }),
            ),
          );
        }
      }

      await Promise.all(tasks);
      const elapsedMs = Date.now() - startedAt;
      expect(elapsedMs).toBeLessThan(500);

      expect((await boardStore.read("prj_a")).items).toHaveLength(11);
      expect((await boardStore.read("prj_b")).items).toHaveLength(10);
      expect(outbox.listEvents({ kind: "f1.concurrent" })).toHaveLength(10);
    } finally {
      await outbox.stop();
      boardStore.close();
      closeUnifiedDb(dir);
    }
  });

  it("invalidates TaxonomyStore, SpaceStore, and WorkspaceTitleCache from SQLite version without stale JSON overwriting SQLite", async () => {
    const dir = await makeTemp("pn-f1-xproc-cache-");
    const taxonomy = new TaxonomyStore(dir);
    const spaces = new SpaceStore(dir);
    const titles = new WorkspaceTitleCache({ root: dir });

    try {
      // Seed initial docs via stores (writes both JSON mirror and SQLite).
      const initialTax = await taxonomy.write(0, cur => applyTaxonomyOperation(cur, { type: "pool.create", name: "初始池" }));
      await spaces.update(cur => {
        cur.entries["pool:a"] = {
          key: "pool:a", workspaceId: "wks_v1", title: "空间 V1", projectId: "prj_1", poolId: "pool:a",
          isolation: "local", state: "active", createdAt: "2026-12-28T00:00:00.000Z", updatedAt: "2026-12-28T00:00:00.000Z",
        };
      });
      titles.remember("wks_v1", "初始标题");
      await titles.flush();
      expect(await titles.get("wks_v1")).toBe("初始标题");

      // Simulate another process updating SQLite directly (newer timestamp & version) while leaving older JSON files untouched!
      const db = openUnifiedDb(dir);
      const futureIso = new Date(Date.now() + 10_000).toISOString();
      const updatedTax = {
        ...initialTax,
        revision: initialTax.revision + 1,
        pools: [...initialTax.pools, { id: "pool:remote", name: "跨进程新池", color: "green", order: 1, createdAt: futureIso, repoIds: [] }],
      };
      writeStateDocument(db, "taxonomy", updatedTax, { updatedAt: futureIso });
      writeStateDocument(db, "spaces", {
        version: 1,
        entries: {
          "pool:a": {
            key: "pool:a", workspaceId: "wks_v2", title: "空间 V2", projectId: "prj_1", poolId: "pool:a",
            isolation: "local", state: "active", createdAt: "2026-12-28T00:00:00.000Z", updatedAt: futureIso,
          },
        },
        log: [],
      }, { updatedAt: futureIso });
      writeStateDocument(db, "workspace_titles", {
        version: 1,
        entries: {
          wks_v1: { title: "跨进程更新标题", updatedAt: futureIso },
          wks_v2: { title: "跨进程新增标题", updatedAt: futureIso },
        },
      }, { updatedAt: futureIso });

      // All three stores must immediately read the newer SQLite state (NOT stale cache and NOT overwritten by older JSON!).
      expect((await taxonomy.read()).pools.map(p => p.name)).toEqual(["初始池", "跨进程新池"]);
      expect((await spaces.read()).entries["pool:a"]?.workspaceId).toBe("wks_v2");
      expect(await titles.get("wks_v1")).toBe("跨进程更新标题");
      expect(await titles.get("wks_v2")).toBe("跨进程新增标题");

      // Verify SQLite was NOT overwritten by the older JSON mirror on disk.
      expect(readStateDocument<{ pools: Array<{ name: string }> }>(db, "taxonomy")?.payload.pools.map(p => p.name)).toEqual([
        "初始池",
        "跨进程新池",
      ]);
    } finally {
      titles.dispose();
      closeUnifiedDb(dir);
    }
  });

  it("preserves SQLite-only LaunchStore rows from another process and blocks stale JSON overwrites", async () => {
    const dir = await makeTemp("pn-f1-launch-sync-");
    const launchesDir = path.join(dir, "launches");
    const writerSqliteOnly = new LaunchStore(launchesDir, { mirrorJson: false });
    const readerMirrored = new LaunchStore(launchesDir, { mirrorJson: true });

    await mkdir(launchesDir, { recursive: true });
    // Process A writes a SQLite-only launch record (no JSON file on disk).
    await writerSqliteOnly.upsert({
      inputHash: "h-sql",
      launchId: "launch-sqlite-only-1",
      stage: "started",
      workspaceId: "wks_sql",
      agentId: "ag_sql",
      error: null,
      itemId: "00000000-0000-4000-8000-000000000201",
      sourceProjectId: "prj_1",
      projectId: "prj_1",
      isolation: "local",
      createdAt: "2026-12-28T10:00:00.000Z",
    });

    // Process B (mirrorJson: true) scans disk and queries — MUST NOT batch-delete Process A's SQLite-only row!
    expect((await readerMirrored.listByItemId("00000000-0000-4000-8000-000000000201")).map(r => r.launchId)).toEqual([
      "launch-sqlite-only-1",
    ]);
    expect((await readerMirrored.scanRecords()).map(r => r.launchId)).toContain("launch-sqlite-only-1");
  });

  it("unifies PromptStore writes across different root paths via SQLite transactions without .lock split", async () => {
    const dir = await makeTemp("pn-f1-prompt-tx-");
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
    // No `.lock` files left in either root!
    await expect(stat(path.join(dir, "prompts.json.lock"))).rejects.toThrow();
    await expect(stat(path.join(boardsDir, "prompts.json.lock"))).rejects.toThrow();
  });

  it("recovers stale >60s outbox processing rows without hijacking fresh sibling rows and reschedules after SQLITE_BUSY", async () => {
    const dir = await makeTemp("pn-f1-outbox-lease-");
    const db = openUnifiedDb(dir);
    let nowMs = 1_700_000_100_000;
    const outbox = new TransactionalOutbox({
      db,
      baseBackoffMs: 50,
      processingLeaseMs: 60_000,
      now: () => nowMs,
    });

    try {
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

      const handled: string[] = [];
      outbox.registerHandler<{ who: string }>("lease.work", async payload => {
        handled.push(payload.who);
      });

      // start() reclaims only the stale (>60s) row and leaves the 5s-old sibling row untouched!
      outbox.start();
      await vi.waitFor(() => {
        expect(handled).toEqual(["stale"]);
      });
      expect(outbox.getEvent("evt-stale-lease")?.status).toBe("completed");
      expect(outbox.getEvent("evt-fresh-sibling")?.status).toBe("processing");

      // Advance past the 60s lease and drain -> now the orphaned sibling row is recovered too!
      nowMs += 65_000;
      await outbox.drain();
      expect(handled).toEqual(["stale", "fresh"]);
      expect(outbox.getEvent("evt-fresh-sibling")?.status).toBe("completed");

      // Transient SQLITE_BUSY during drainSerial must reschedule wake timer instead of stalling.
      const busyEvt = outbox.enqueue("lease.work", { who: "after-busy" }, { delayMs: 10 });
      nowMs += 10;
      const origPrepare = db.prepare.bind(db);
      let failOnce = true;
      vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
        if (failOnce && sql.includes("FROM outbox_events") && sql.includes("next_attempt_at <= ?")) {
          failOnce = false;
          throw new Error("SQLITE_BUSY: database is locked");
        }
        return origPrepare(sql);
      });
      await outbox.drain();
      expect(failOnce).toBe(false);
      expect(outbox.getEvent(busyEvt.id)?.status).toBe("pending");
      expect(outbox.hasPendingTimer()).toBe(true);
      await vi.waitFor(() => {
        expect(outbox.getEvent(busyEvt.id)?.status).toBe("completed");
      });
    } finally {
      vi.restoreAllMocks();
      await outbox.stop();
    }
  });
});
