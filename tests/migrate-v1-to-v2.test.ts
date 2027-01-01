import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { migrateV1ToV2 } from "../scripts/migrate-v1-to-v2";
import { DeferredLedger } from "../server/deferred-ledger";
import { deleteDesignMeta, readDesignFolders, readDesignMeta, updateDesignMeta } from "../server/design-library/meta";
import { loadLocaleFromDisk } from "../server/i18n-server";
import { LaunchStore } from "../server/launch-store";
import { LinkStore } from "../server/links";
import { PromptStore } from "../server/prompt-store";
import { defaultLoadBoard, defaultLoadLaunches, defaultLoadSpacePages, listExportRecords, loadPoolNames } from "../server/report/export-store";
import { readReportServerState, readServingRecordsCached, readShareConfig, resolveServingDirCached } from "../server/report-server/config";
import { SpaceStore } from "../server/space-store";
import { BoardStore } from "../server/store";
import { TaxonomyStore } from "../server/taxonomy";
import { closeUnifiedDb, openUnifiedDb, unifiedDbPath } from "../server/unified-db";
import { WorkflowStore } from "../server/workflows";
import { WorkspaceTitleCache } from "../server/workspace-titles";

const dirs: string[] = [];

afterEach(async () => {
  closeUnifiedDb();
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

const V1_SCHEMA_SQL = `
CREATE TABLE boards (
  project_id TEXT PRIMARY KEY,
  revision INTEGER NOT NULL DEFAULT 0,
  token TEXT NOT NULL,
  approx_bytes INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
CREATE TABLE items (
  project_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  item_json TEXT NOT NULL,
  history_keys_json TEXT NOT NULL DEFAULT '[]',
  deleted_at TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (project_id, item_id),
  FOREIGN KEY (project_id) REFERENCES boards(project_id) ON DELETE CASCADE
);
CREATE TABLE item_history (
  project_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  version_key TEXT NOT NULL,
  version_json TEXT NOT NULL,
  protected INTEGER NOT NULL DEFAULT 0,
  UNIQUE(project_id, item_id, version_key)
);
CREATE TABLE receipts (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  hash TEXT NOT NULL,
  stable_hash TEXT,
  item_id TEXT NOT NULL,
  UNIQUE(project_id, request_id)
);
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
`;

async function seedSyntheticV1Root(paseoHome: string): Promise<string> {
  const root = path.join(paseoHome, "plugin-data", "paseo-project-notes");
  const boardsDir = path.join(root, "boards");
  await mkdir(boardsDir, { recursive: true });
  const dbPath = path.join(boardsDir, "boards.sqlite");

  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA foreign_keys = ON;");
    db.exec(V1_SCHEMA_SQL);

    // 1. boards
    db.prepare("INSERT INTO boards VALUES (?, ?, ?, ?, ?)").run("prj_web", 7, "tok_web", 1024, "2026-06-01T10:00:00.000Z");
    db.prepare("INSERT INTO boards VALUES (?, ?, ?, ?, ?)").run("__inbox__", 2, "tok_inbox", 256, "2026-06-01T09:00:00.000Z");

    // 2. items: active task, deleted task, legacy idea (with done+completedAt), legacy prompt
    const insertItem = db.prepare("INSERT INTO items VALUES (?, ?, ?, ?, ?, ?, ?)");
    insertItem.run(
      "prj_web",
      "11111111-1111-4111-8111-111111111111",
      0,
      JSON.stringify({
        id: "11111111-1111-4111-8111-111111111111",
        projectId: "prj_web",
        kind: "task",
        title: "实现 SQLite v2 迁移器",
        body: "支持无损迁移与 FTS5 检索",
        status: "doing",
        workType: "requirement",
        priority: "high",
        pinned: true,
        due: "2026-06-15",
        poolId: "pool:core",
        repoId: "prj_web",
        parentId: null,
        tags: ["架构", "db"],
        lockedFields: ["status"],
        lastActor: "user",
        origin: "user",
        autoSummary: "正在推进迁移",
        snapshot: { goal: "零数据丢失", branch: "feat/sqlite-v2" },
        revision: 3,
        createdAt: "2026-06-01T01:00:00.000Z",
        updatedAt: "2026-06-01T10:00:00.000Z",
        completedAt: null,
        deletedAt: null,
      }),
      JSON.stringify(["vk-1"]),
      null,
      "2026-06-01T10:00:00.000Z",
    );
    insertItem.run(
      "prj_web",
      "22222222-2222-4222-8222-222222222222",
      1,
      JSON.stringify({
        id: "22222222-2222-4222-8222-222222222222",
        projectId: "prj_web",
        kind: "task",
        title: "已删除旧任务",
        body: "不应进入 FTS",
        status: "done",
        priority: "normal",
        pinned: false,
        tags: ["bug"],
        revision: 2,
        createdAt: "2026-05-01T01:00:00.000Z",
        updatedAt: "2026-05-02T01:00:00.000Z",
        completedAt: "2026-05-02T00:00:00.000Z",
        deletedAt: "2026-05-03T00:00:00.000Z",
      }),
      "[]",
      "2026-05-03T00:00:00.000Z",
      "2026-05-03T00:00:00.000Z",
    );
    insertItem.run(
      "__inbox__",
      "33333333-3333-4333-8333-333333333333",
      0,
      JSON.stringify({
        id: "33333333-3333-4333-8333-333333333333",
        projectId: "__inbox__",
        kind: "idea",
        title: "灵感卡片：暗色主题对比度优化",
        body: "灵感内容应转为 inbox task",
        status: "done",
        priority: "normal",
        pinned: false,
        tags: ["chore"],
        revision: 1,
        createdAt: "2026-06-01T02:00:00.000Z",
        updatedAt: "2026-06-01T02:00:00.000Z",
        completedAt: "2026-06-01T02:00:00.000Z",
        deletedAt: null,
      }),
      "[]",
      null,
      "2026-06-01T02:00:00.000Z",
    );
    insertItem.run(
      "prj_web",
      "44444444-4444-4444-8444-444444444444",
      2,
      JSON.stringify({
        id: "44444444-4444-4444-8444-444444444444",
        projectId: "prj_web",
        kind: "prompt",
        title: "旧看板里的提示词",
        body: "请帮我做代码审查",
        status: "todo",
        priority: "normal",
        pinned: true,
        tags: ["review"],
        revision: 2,
        createdAt: "2026-05-10T00:00:00.000Z",
        updatedAt: "2026-05-11T00:00:00.000Z",
        deletedAt: null,
      }),
      "[]",
      null,
      "2026-05-11T00:00:00.000Z",
    );

    // 3. item_history (one for active task, one idea version, one for migrated prompt that should be skipped cleanly)
    const insertHistory = db.prepare("INSERT INTO item_history (project_id, item_id, version_key, version_json, protected) VALUES (?, ?, ?, ?, ?)");
    insertHistory.run(
      "prj_web",
      "11111111-1111-4111-8111-111111111111",
      "vk-1",
      JSON.stringify({ kind: "task", title: "旧标题", body: "", status: "todo", priority: "normal", pinned: false, revision: 1, updatedAt: "2026-06-01T01:00:00.000Z", deletedAt: null }),
      1,
    );
    insertHistory.run(
      "__inbox__",
      "33333333-3333-4333-8333-333333333333",
      "vk-idea",
      JSON.stringify({ kind: "idea", title: "灵感 v1", body: "", status: "todo", priority: "normal", pinned: false, revision: 1, updatedAt: "2026-06-01T02:00:00.000Z", deletedAt: null }),
      0,
    );
    insertHistory.run(
      "prj_web",
      "44444444-4444-4444-8444-444444444444",
      "vk-prompt",
      JSON.stringify({ kind: "prompt", title: "prompt v1", body: "", status: "todo", priority: "normal", pinned: false, revision: 1, updatedAt: "2026-05-10T00:00:00.000Z", deletedAt: null }),
      0,
    );

    // 4. receipts
    db.prepare("INSERT INTO receipts (project_id, request_id, hash, stable_hash, item_id) VALUES (?, ?, ?, ?, ?)").run(
      "prj_web",
      "req-board-1",
      "hash-1",
      "stable-1",
      "11111111-1111-4111-8111-111111111111",
    );

    // 5. state_documents
    const insertDoc = db.prepare("INSERT INTO state_documents (namespace, payload_json, version, updated_at) VALUES (?, ?, ?, ?)");
    insertDoc.run(
      "taxonomy",
      JSON.stringify({
        revision: 5,
        pools: [
          { id: "pool:core", name: "核心平台", color: "blue", order: 0, createdAt: "2026-01-01T00:00:00.000Z", repoIds: ["prj_web"] },
          { id: "pool:design", name: "设计系统", color: "violet", order: 1, createdAt: "2026-01-02T00:00:00.000Z", repoIds: [] },
        ],
        filters: [
          { id: "flt-1", name: "核心进行中", poolId: "pool:core", workType: null, status: "doing" },
          { id: "flt-orphan", name: "已删项目筛选", poolId: "pool:deleted", workType: "bug", status: null },
        ],
      }),
      5,
      "2026-06-01T00:00:00.000Z",
    );
    insertDoc.run(
      "prompts",
      JSON.stringify({
        version: 1,
        revision: 4,
        migratedLegacyAt: "2026-05-20T00:00:00.000Z",
        prompts: [
          { id: "prompt-1", title: "周报总结", body: "汇总本周提交", tags: ["周报"], pinned: true, revision: 2, createdAt: "2026-05-01T00:00:00.000Z", updatedAt: "2026-05-25T00:00:00.000Z", deletedAt: null },
        ],
        receipts: [
          { requestId: "req-prompt-1", hash: "phash-1", promptId: "prompt-1" },
        ],
      }),
      4,
      "2026-06-01T00:00:00.000Z",
    );
    insertDoc.run(
      "links",
      JSON.stringify({
        version: 1,
        revision: 9,
        updatedAt: "2026-06-01T10:00:00.000Z",
        edges: [
          // Duplicate space_project for wks_1: newer pool:core MUST win over older pool:old
          { id: "space_project:wks_1->pool:old", relation: "space_project", fromType: "space", fromId: "wks_1", toType: "project", toId: "pool:old", createdAt: "2026-05-01T00:00:00.000Z", updatedAt: "2026-05-01T00:00:00.000Z" },
          { id: "space_project:wks_1->pool:core", relation: "space_project", fromType: "space", fromId: "wks_1", toType: "project", toId: "pool:core", createdAt: "2026-06-01T00:00:00.000Z", updatedAt: "2026-06-01T05:00:00.000Z" },
          // Duplicate design_project for dsn-1/home: newer pool:design MUST win
          { id: "design_project:dsn-1/home->pool:core", relation: "design_project", fromType: "design", fromId: "dsn-1/home", toType: "project", toId: "pool:core", createdAt: "2026-05-01T00:00:00.000Z", updatedAt: "2026-05-01T00:00:00.000Z" },
          { id: "design_project:dsn-1/home->pool:design", relation: "design_project", fromType: "design", fromId: "dsn-1/home", toType: "project", toId: "pool:design", createdAt: "2026-06-01T00:00:00.000Z", updatedAt: "2026-06-01T06:00:00.000Z" },
          // Normal design_task edge
          { id: "design_task:dsn-1/home->11111111-1111-4111-8111-111111111111", relation: "design_task", fromType: "design", fromId: "dsn-1/home", toType: "task", toId: "11111111-1111-4111-8111-111111111111", role: "primary", createdAt: "2026-06-01T00:00:00.000Z", updatedAt: "2026-06-01T00:00:00.000Z" },
        ],
      }),
      9,
      "2026-06-01T10:00:00.000Z",
    );
    insertDoc.run(
      "spaces",
      JSON.stringify({
        version: 1,
        entries: {
          "repo:prj_web": {
            key: "repo:prj_web",
            workspaceId: "wks_1",
            title: "旧空间名",
            projectId: "prj_web",
            isolation: "worktree",
            state: "active",
            createdAt: "2026-05-01T00:00:00.000Z",
            updatedAt: "2026-05-10T00:00:00.000Z",
          },
        },
        log: [
          { at: "2026-05-15T00:00:00.000Z", workspaceId: "wks_1", key: "repo:prj_web", reason: "tasks-finished", archivedPages: 2 },
        ],
      }),
      1,
      "2026-05-15T00:00:00.000Z",
    );
    insertDoc.run(
      "workspace_titles",
      JSON.stringify({
        version: 1,
        entries: {
          wks_1: { title: "新版核心 Space", updatedAt: "2026-06-01T08:00:00.000Z" },
          wks_title_only: { title: "独立缓存空间", updatedAt: "2026-06-01T07:00:00.000Z" },
        },
      }),
      1,
      "2026-06-01T08:00:00.000Z",
    );
    insertDoc.run(
      "launch_queued:launch-queued-1",
      JSON.stringify({ launchId: "launch-queued-1", prompt: "等待槽位启动", itemId: "11111111-1111-4111-8111-111111111111" }),
      1,
      "2026-06-01T09:00:00.000Z",
    );

    // 6. launch_records
    const insertLaunch = db.prepare("INSERT INTO launch_records VALUES (?, ?, ?, ?, ?, ?, ?)");
    insertLaunch.run(
      "launch-run-1",
      "11111111-1111-4111-8111-111111111111",
      "wks_1",
      "agent-1",
      "started",
      "2026-06-01T09:30:00.000Z",
      JSON.stringify({
        launchId: "launch-run-1",
        inputHash: "hash-run-1",
        itemId: "11111111-1111-4111-8111-111111111111",
        projectId: "prj_web",
        workspaceId: "wks_1",
        spaceId: "wks_1",
        agentId: "agent-1",
        pageId: "agent-1",
        stage: "started",
        workflowStage: "implement",
        bound: false,
        archivedAt: null,
        error: null,
        createdAt: "2026-06-01T09:30:00.000Z",
      }),
    );
    insertLaunch.run(
      "launch-queued-1",
      "11111111-1111-4111-8111-111111111111",
      "wks_1",
      null,
      "queued",
      "2026-06-01T09:40:00.000Z",
      JSON.stringify({
        launchId: "launch-queued-1",
        inputHash: "hash-queued-1",
        itemId: "11111111-1111-4111-8111-111111111111",
        projectId: "prj_web",
        workspaceId: "wks_1",
        agentId: null,
        stage: "queued",
        bound: true,
        archivedAt: null,
        error: null,
        createdAt: "2026-06-01T09:40:00.000Z",
      }),
    );

    // 7. outbox_events
    db.prepare("INSERT INTO outbox_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
      "ob-1",
      "workspace.rename",
      "wks_1",
      JSON.stringify({ workspaceId: "wks_1", title: "新版核心 Space" }),
      "pending",
      1,
      null,
      1_780_000_000_000,
      "2026-06-01T08:00:00.000Z",
      "2026-06-01T08:05:00.000Z",
    );
  } finally {
    db.close();
  }

  // Legacy JSON files alongside boards/boards.sqlite
  await writeFile(path.join(root, "taxonomy.json"), JSON.stringify({ revision: 1, pools: [], filters: [] }), "utf8");
  await writeFile(path.join(root, "design-meta.json"), JSON.stringify({
    "dsn-1/home": { poolId: "pool:design", noteId: "11111111-1111-4111-8111-111111111111", archived: false, updatedAt: "2026-06-01T06:00:00.000Z" },
    "dsn-2/unbound": { poolId: null, noteId: null, dismissedNeedsYouAt: "2026-06-01T06:30:00.000Z", updatedAt: "2026-06-01T06:30:00.000Z" },
    "dsn-3/only-archived": { archived: true, updatedAt: "2026-06-01T06:45:00.000Z" },
    "ws-key": { poolId: "pool:core", updatedAt: "2026-06-01T07:00:00.000Z" },
  }), "utf8");
  await writeFile(path.join(root, "design-folders.json"), JSON.stringify({
    "dsn-1": { title: "首页设计", note: "主流程原型", updatedAt: "2026-06-01T06:00:00.000Z" },
  }), "utf8");
  await writeFile(path.join(root, "deferred-send.json"), JSON.stringify({
    version: 1,
    messages: [
      {
        messageId: "def-1",
        agentId: "agent-1",
        key: "k-def-1",
        source: "指令「复核」",
        text: "等这轮完帮我检查测试",
        createdAt: 1_780_000_000_000,
        baseline: "2026-06-01T09:00:00.000Z",
        held: null,
        heldAt: null,
        attempts: 0,
        nextAt: 0,
        sendingAt: null,
        direct: false,
        behavior: "steer",
        outcome: null,
        sendId: "def-1",
        priorIds: [],
        firstAttemptAt: null,
        lastAttemptAt: null,
        group: null,
        guard: null,
        notBefore: 1_780_000_060_000,
      },
    ],
    receipts: [
      {
        messageId: "def-0",
        agentId: "agent-1",
        key: "k-def-0",
        group: null,
        source: "指令「初始化」",
        preview: "初始化",
        createdAt: 1_779_999_000_000,
        state: "sent",
        at: 1_779_999_500_000,
        note: "已送达",
      },
    ],
    sends: [
      { agentId: "agent-1", messageId: "def-0", recordedAt: 1_779_999_400_000 },
    ],
  }), "utf8");
  const shareId = "a".repeat(32);
  await writeFile(path.join(root, "exports.json"), JSON.stringify({
    version: 1,
    exports: [
      {
        id: "exp-serving-1",
        dir: path.join(root, "exports", "exp-serving-1"),
        title: "首页分享",
        scope: "design",
        designKey: "dsn-1",
        designSlug: "home",
        createdAt: "2026-06-01T08:00:00.000Z",
        snapshotAt: "2026-06-01T08:00:00.000Z",
        shareId,
        host: "127.0.0.1",
        port: 18788,
        url: `http://127.0.0.1:18788/s/${shareId}/`,
        status: "serving",
      },
      {
        id: "exp-stopped-2",
        dir: path.join(root, "exports", "exp-stopped-2"),
        title: "旧分享",
        scope: "board",
        createdAt: "2026-05-01T08:00:00.000Z",
        snapshotAt: "2026-05-01T08:00:00.000Z",
        shareId: "b".repeat(32),
        host: "127.0.0.1",
        port: 18788,
        status: "stopped",
      },
    ],
  }), "utf8");
  await writeFile(path.join(root, "share-config.json"), JSON.stringify({ mode: "custom", customOrigin: "https://share.demo.local", allowAllInterfaces: true }), "utf8");
  await writeFile(path.join(root, "report-server.json"), JSON.stringify({ pid: 42424, host: "127.0.0.1", bindHost: "127.0.0.1", port: 18788, startedAt: "2026-06-01T08:00:00.000Z" }), "utf8");
  await writeFile(path.join(root, "workflows.json"), JSON.stringify({ revision: 6, space: { concurrent: 3 } }), "utf8");
  await writeFile(path.join(root, "i18n-state.json"), JSON.stringify({ setting: "en", device: "zh-CN" }), "utf8");

  return root;
}

describe("scripts/migrate-v1-to-v2", () => {
  it("supports --dry-run without modifying any files on disk", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "pn-migrate-dry-"));
    dirs.push(home);
    const root = await seedSyntheticV1Root(home);

    const report = await migrateV1ToV2({ root, dryRun: true });
    expect(report.dryRun).toBe(true);
    expect(report.alreadyV2).toBe(false);
    expect(report.backupDir).toBeNull();
    expect(report.verified).toEqual({ userVersion: 2, integrityOk: true, foreignKeyErrors: 0 });
    expect(report.counts).toMatchObject({
      boards: 2,
      tasks: 3,
      tasksFts: 2,
      ideasNormalized: 1,
      promptsFromItems: 1,
      taskHistory: 2,
      idempotencyReceipts: 2,
      projects: 2,
      savedFilters: 2,
      prompts: 2,
      entityLinks: 3,
      entityLinksDeduplicated: 2,
      workspaces: 2,
      workspaceEvents: 1,
      executionRuns: 2,
      outboxEvents: 1,
      designRecords: 4,
      designFolders: 1,
      deferredMessages: 1,
      deferredReceipts: 1,
      deferredOwnSends: 1,
      publishedExports: 2,
    });

    // Legacy files and v1 DB remain completely untouched after dry-run
    expect(existsSync(path.join(root, "design-meta.json"))).toBe(true);
    expect(existsSync(path.join(root, "deferred-send.json"))).toBe(true);
    expect(existsSync(path.join(root, "exports.json"))).toBe(true);
    const v1Probe = new DatabaseSync(path.join(root, "boards", "boards.sqlite"), { readOnly: true });
    try {
      const ver = v1Probe.prepare("PRAGMA user_version").get() as { user_version: number };
      expect(ver.user_version).toBe(0);
    } finally {
      v1Probe.close();
    }
  });

  it("performs a 100% lossless cutover, backs up v1 assets, removes legacy JSONs, and opens cleanly in every v2 store", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "pn-migrate-full-"));
    dirs.push(home);
    const root = await seedSyntheticV1Root(home);
    const env = { PASEO_HOME: home };

    const report = await migrateV1ToV2({ root });
    expect(report.dryRun).toBe(false);
    expect(report.alreadyV2).toBe(false);
    expect(report.verified).toEqual({ userVersion: 2, integrityOk: true, foreignKeyErrors: 0 });
    expect(report.backupDir).toBeTruthy();

    // Backup contains original v1 DB and every legacy JSON
    expect(existsSync(path.join(report.backupDir!, "boards", "boards.sqlite"))).toBe(true);
    for (const fileName of [
      "taxonomy.json",
      "design-meta.json",
      "design-folders.json",
      "deferred-send.json",
      "exports.json",
      "share-config.json",
      "report-server.json",
      "workflows.json",
      "i18n-state.json",
    ]) {
      expect(existsSync(path.join(report.backupDir!, fileName)), `backup:${fileName}`).toBe(true);
      expect(existsSync(path.join(root, fileName)), `removed:${fileName}`).toBe(false);
    }

    // Open migrated DB via v2 openUnifiedDb (proves user_version = 2 and no legacy v1 rejection)
    const db = openUnifiedDb(root, env);
    expect((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(2);

    // Verify normalized idea -> inbox task & legacy prompt -> prompts
    const ideaTask = db.prepare("SELECT kind, status, work_type, completed_at FROM tasks WHERE id = ?").get("33333333-3333-4333-8333-333333333333") as Record<string, unknown>;
    expect(ideaTask).toEqual({ kind: "task", status: "inbox", work_type: "chore", completed_at: null });
    const promptFromItems = db.prepare("SELECT title, pinned FROM prompts WHERE id = ?").get("44444444-4444-4444-8444-444444444444") as Record<string, unknown>;
    expect(promptFromItems).toEqual({ title: "旧看板里的提示词", pinned: 1 });
    expect(db.prepare("SELECT COUNT(*) AS c FROM tasks WHERE id = ?").get("44444444-4444-4444-8444-444444444444")).toEqual({ c: 0 });

    // Verify FTS5 trigram search hits active tasks and excludes deleted tasks
    const ftsHit = db.prepare("SELECT item_id FROM tasks_fts WHERE tasks_fts MATCH '\"迁移器\"'").all() as Array<{ item_id: string }>;
    expect(ftsHit.map(r => r.item_id)).toEqual(["11111111-1111-4111-8111-111111111111"]);

    // Verify deduplicated entity_links kept newest space_project & design_project and synced workspaces.pool_id
    const spLinks = db.prepare("SELECT from_id, to_id FROM entity_links WHERE relation = 'space_project'").all();
    expect(spLinks).toEqual([{ from_id: "wks_1", to_id: "pool:core" }]);
    const dpLinks = db.prepare("SELECT from_id, to_id FROM entity_links WHERE relation = 'design_project'").all();
    expect(dpLinks).toEqual([{ from_id: "dsn-1/home", to_id: "pool:design" }]);
    const ws1 = db.prepare("SELECT title, pool_id FROM workspaces WHERE workspace_id = 'wks_1'").get();
    expect(ws1).toEqual({ title: "新版核心 Space", pool_id: "pool:core" });

    // Verify execution_runs merged launch_queued:*
    const queuedRun = db.prepare("SELECT stage, bound, queued_input_json FROM execution_runs WHERE launch_id = 'launch-queued-1'").get() as { stage: string; bound: number; queued_input_json: string };
    expect(queuedRun.stage).toBe("queued");
    expect(queuedRun.bound).toBe(1);
    expect(JSON.parse(queuedRun.queued_input_json)).toMatchObject({ prompt: "等待槽位启动" });

    // Verify initSchemaV2 cleared retired design_records.{pool_id, note_id} while preserving local UI overrides
    const rawDesignRows = db
      .prepare("SELECT id, pool_id, note_id, archived, dismissed_needs_you_at FROM design_records ORDER BY id ASC")
      .all() as Array<{
        id: string;
        pool_id: string | null;
        note_id: string | null;
        archived: number | null;
        dismissed_needs_you_at: string | null;
      }>;
    expect(rawDesignRows.every(r => r.pool_id === null && r.note_id === null)).toBe(true);

    // Verify every v2 store reads migrated data cleanly (entity_links is sole ownership SSOT; design_records holds local UI overrides only)
    const designMeta = await readDesignMeta(env);
    expect(designMeta["dsn-1/home"]).toMatchObject({ archived: false });
    expect(designMeta["dsn-1/home"]?.poolId).toBeUndefined();
    expect(designMeta["dsn-1/home"]?.noteId).toBeUndefined();
    expect(designMeta["dsn-2/unbound"]).toMatchObject({ dismissedNeedsYouAt: "2026-06-01T06:30:00.000Z" });
    expect(designMeta["dsn-2/unbound"]?.poolId).toBeUndefined();
    expect(designMeta["dsn-2/unbound"]?.noteId).toBeUndefined();
    expect(designMeta["dsn-3/only-archived"]).toMatchObject({ archived: true });
    expect(designMeta["dsn-3/only-archived"]?.poolId).toBeUndefined();
    expect(designMeta["dsn-3/only-archived"]?.noteId).toBeUndefined();
    expect(designMeta["ws-key"]?.poolId).toBeUndefined();
    expect(designMeta["ws-key"]?.noteId).toBeUndefined();

    // Verify deleteDesignMeta + updateDesignMeta round-trip on v2 DB
    expect(await deleteDesignMeta("dsn-3", "only-archived", env)).toBe(true);
    expect((await readDesignMeta(env))["dsn-3/only-archived"]).toBeUndefined();
    await updateDesignMeta("dsn-1", "home", { archived: true }, env);
    expect((await readDesignMeta(env))["dsn-1/home"]).toMatchObject({ archived: true });
    expect((await readDesignMeta(env))["dsn-1/home"]?.poolId).toBeUndefined();

    const folders = await readDesignFolders(env);
    expect(folders["dsn-1"]).toMatchObject({ title: "首页设计", note: "主流程原型" });

    const ledger = new DeferredLedger(path.join(root, "deferred-send.json"), Date.now, () => undefined, () => "too many");
    const defStore = await ledger.read();
    expect(defStore.messages).toHaveLength(1);
    expect(defStore.messages[0]).toMatchObject({ messageId: "def-1", notBefore: 1_780_000_060_000 });
    expect(defStore.receipts).toHaveLength(1);
    expect(defStore.sends).toHaveLength(1);

    const exportRecords = await listExportRecords({ root });
    expect(exportRecords).toHaveLength(2);
    expect(await readServingRecordsCached(root)).toHaveLength(1);
    expect(await resolveServingDirCached(root, "a".repeat(32))).toBe(path.join(root, "exports", "exp-serving-1"));
    expect(await resolveServingDirCached(root, "b".repeat(32))).toBeNull();

    expect(await readShareConfig(root)).toEqual({ mode: "custom", customOrigin: "https://share.demo.local", allowAllInterfaces: true });
    expect(await readReportServerState(root)).toMatchObject({ pid: 42424, host: "127.0.0.1", port: 18788 });

    const wf = await new WorkflowStore(root).read();
    expect(wf.revision).toBe(6);
    expect(wf.config.space.concurrent).toBe(3);

    expect(await loadLocaleFromDisk({ home, env })).toBe("en");

    // Verify report export SQLite loaders (boards, pools, spaces, launches)
    const poolNames = await loadPoolNames(root);
    expect(poolNames.get("pool:core")).toBe("核心平台");
    const boardData = await defaultLoadBoard(root);
    expect(boardData.boards).toHaveLength(2);
    const spacePages = await defaultLoadSpacePages(root);
    expect(spacePages.length).toBeGreaterThanOrEqual(2);
    expect(spacePages[0]?.spaceTitle).toBe("新版核心 Space");
    const launches = await defaultLoadLaunches(root);
    expect(launches.map(l => l.launchId)).toEqual(["launch-queued-1", "launch-run-1"]);

    // End-to-end read-back across ALL v2 domain stores (BoardStore, TaxonomyStore, PromptStore, LinkStore, SpaceStore, WorkspaceTitleCache, LaunchStore)
    const boardStore = new BoardStore(path.join(root, "boards"));
    try {
      const boards = await boardStore.readAll();
      expect(boards).toHaveLength(2);
      const webBoard = boards.find(b => b.projectId === "prj_web");
      expect(webBoard?.items.map(i => i.id)).toEqual([
        "11111111-1111-4111-8111-111111111111",
        "22222222-2222-4222-8222-222222222222",
      ]);
    } finally {
      boardStore.close();
    }
    const tax = await new TaxonomyStore(root).read();
    expect(tax.revision).toBe(5);
    expect(tax.pools.map(p => p.id)).toEqual(["pool:core", "pool:design"]);
    expect(tax.filters).toHaveLength(2);

    const promptFile = await new PromptStore(root).read();
    expect(promptFile.revision).toBe(4);
    expect(promptFile.prompts.map(p => p.id).sort()).toEqual([
      "44444444-4444-4444-8444-444444444444",
      "prompt-1",
    ]);

    const linkIdx = await new LinkStore({ file: path.join(root, "links.json") }).snapshotIndex();
    expect(linkIdx.projectBySpace.get("wks_1")).toBe("pool:core");
    expect(linkIdx.projectByDesign.get("dsn-1/home")).toBe("pool:design");

    const spaceFile = await new SpaceStore(root).read();
    expect(spaceFile.entries["repo:prj_web"]?.workspaceId).toBe("wks_1");
    expect(spaceFile.entries["repo:prj_web"]?.poolId).toBe("pool:core");
    expect(spaceFile.log).toHaveLength(1);

    const titleCache = new WorkspaceTitleCache(root);
    expect(await titleCache.get("wks_1")).toBe("新版核心 Space");
    expect(await titleCache.get("wks_title_only")).toBe("独立缓存空间");

    const launchStore = new LaunchStore(path.join(root, "launches"), { dbRoot: root });
    const launchRecs = await launchStore.listAll();
    expect(launchRecs).toHaveLength(2);

    // Second run is idempotent (`alreadyV2: true`)
    const rerun = await migrateV1ToV2({ root });
    expect(rerun.alreadyV2).toBe(true);
    expect(rerun.backupDir).toBeNull();
  });

  it("reads locale gracefully when SQLite DB is absent without creating an empty database file", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "pn-i18n-readonly-"));
    dirs.push(home);
    const dataRoot = path.join(home, "plugin-data", "paseo-project-notes");
    const lang = await loadLocaleFromDisk({ home, env: { PASEO_HOME: home, LANG: "en_US.UTF-8" } });
    expect(lang).toBe("en");
    expect(existsSync(unifiedDbPath(dataRoot, { PASEO_HOME: home }))).toBe(false);
  });

  it("executes directly via `node scripts/migrate-v1-to-v2.ts --root <dir>` with zero compilation", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "pn-migrate-cli-"));
    dirs.push(home);
    const root = await seedSyntheticV1Root(home);
    const scriptPath = path.resolve(import.meta.dirname, "..", "scripts", "migrate-v1-to-v2.ts");

    const stdout = execFileSync(process.execPath, [scriptPath, "--root", root], {
      encoding: "utf8",
      env: { ...process.env, PASEO_HOME: home },
    });
    const parsed = JSON.parse(stdout) as { alreadyV2: boolean; verified: { userVersion: number; integrityOk: boolean; foreignKeyErrors: number } };
    expect(parsed.alreadyV2).toBe(false);
    expect(parsed.verified).toEqual({ userVersion: 2, integrityOk: true, foreignKeyErrors: 0 });
  });

  it("handles duplicate JSON PKs, cross-board trashed-vs-active UUID conflicts, space_project-only workspaces, state_bus filtering, and launches/*.json cleanup", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "pn-migrate-harden-"));
    dirs.push(home);
    const root = path.join(home, "plugin-data", "paseo-project-notes");
    const boardsDir = path.join(root, "boards");
    const launchesDir = path.join(root, "launches");
    await mkdir(boardsDir, { recursive: true });
    await mkdir(launchesDir, { recursive: true });

    const dbPath = path.join(boardsDir, "boards.sqlite");
    const conflictId = "99999999-9999-4999-8999-999999999999";

    const db = new DatabaseSync(dbPath);
    try {
      db.exec("PRAGMA journal_mode = WAL;");
      db.exec("PRAGMA foreign_keys = ON;");
      db.exec(V1_SCHEMA_SQL);

      db.prepare("INSERT INTO boards VALUES (?, ?, ?, ?, ?)").run("__inbox__", 1, "tok_in", 128, "2026-06-01T00:00:00.000Z");
      db.prepare("INSERT INTO boards VALUES (?, ?, ?, ?, ?)").run("prj_web", 2, "tok_web", 256, "2026-06-02T00:00:00.000Z");

      const insertItem = db.prepare("INSERT INTO items VALUES (?, ?, ?, ?, ?, ?, ?)");
      // Trashed duplicate sits in `__inbox__` (lexicographically BEFORE `prj_web`!) with newer timestamp.
      insertItem.run(
        "__inbox__",
        conflictId,
        0,
        JSON.stringify({
          id: conflictId,
          projectId: "__inbox__",
          kind: "task",
          title: "已删除的旧副本",
          body: "应被活跃任务覆盖",
          status: "todo",
          priority: "normal",
          pinned: false,
          revision: 2,
          createdAt: "2026-05-01T00:00:00.000Z",
          updatedAt: "2026-06-05T00:00:00.000Z",
          deletedAt: "2026-06-05T00:00:00.000Z",
        }),
        "[]",
        "2026-06-05T00:00:00.000Z",
        "2026-06-05T00:00:00.000Z",
      );
      // Active copy sits in `prj_web` — MUST win over trashed duplicate!
      insertItem.run(
        "prj_web",
        conflictId,
        0,
        JSON.stringify({
          id: conflictId,
          projectId: "prj_web",
          kind: "task",
          title: "活跃主任务胜出",
          body: "FTS 可检索内容",
          status: "doing",
          priority: "high",
          pinned: false,
          revision: 3,
          createdAt: "2026-05-01T00:00:00.000Z",
          updatedAt: "2026-06-02T00:00:00.000Z",
          deletedAt: null,
        }),
        "[]",
        null,
        "2026-06-02T00:00:00.000Z",
      );

      // Outbox rows: legacy `state_bus` MUST be filtered out while real events migrate.
      const insertOutbox = db.prepare("INSERT INTO outbox_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
      insertOutbox.run("ob-bus", "state_bus", "k1", "{}", "pending", 0, null, 0, "2026-06-01T00:00:00.000Z", "2026-06-01T00:00:00.000Z");
      insertOutbox.run("ob-keep", "workspace.rename", "k2", "{}", "pending", 0, null, 0, "2026-06-01T00:00:00.000Z", "2026-06-01T00:00:00.000Z");
    } finally {
      db.close();
    }

    // Legacy JSONs containing duplicate PKs in arrays + space_project-only workspace + launches/*.json
    await writeFile(path.join(root, "taxonomy.json"), JSON.stringify({
      revision: 2,
      pools: [
        { id: "pool:dup", name: "Old Name", color: "blue", order: 0, createdAt: "2026-01-01T00:00:00.000Z", repoIds: [] },
        { id: "pool:dup", name: "Latest Name", color: "emerald", order: 0, createdAt: "2026-01-01T00:00:00.000Z", repoIds: ["prj_web"] },
      ],
      filters: [
        { id: "flt:dup", name: "F1", poolId: "pool:dup", workType: null, status: "todo" },
        { id: "flt:dup", name: "F2", poolId: "pool:dup", workType: "bug", status: "doing" },
      ],
    }), "utf8");

    await writeFile(path.join(root, "links.json"), JSON.stringify({
      version: 1,
      revision: 3,
      updatedAt: "2026-06-02T10:00:00.000Z",
      edges: [
        {
          id: "space_project:wks_sp_only->pool:dup",
          relation: "space_project",
          fromType: "space",
          fromId: "wks_sp_only",
          toType: "project",
          toId: "pool:dup",
          createdAt: "2026-06-01T08:00:00.000Z",
          updatedAt: "2026-06-02T09:00:00.000Z",
        },
      ],
    }), "utf8");

    await writeFile(path.join(root, "deferred-send.json"), JSON.stringify({
      version: 1,
      messages: [
        { messageId: "dup-msg", agentId: "ag-1", key: "k", text: "v1", createdAt: 1000 },
        { messageId: "dup-msg", agentId: "ag-1", key: "k", text: "v2", createdAt: 2000 },
      ],
      receipts: [],
      sends: [
        { agentId: "ag-1", messageId: "dup-send", recordedAt: 1000 },
        { agentId: "ag-1", messageId: "dup-send", recordedAt: 2000 },
      ],
    }), "utf8");

    await writeFile(path.join(root, "exports.json"), JSON.stringify({
      version: 1,
      exports: [
        { id: "exp-dup", shareId: "a".repeat(32), scope: "board", status: "stopped", dir: "/tmp/exp1" },
        { id: "exp-dup", shareId: "a".repeat(32), scope: "board", status: "serving", dir: "/tmp/exp1" },
      ],
    }), "utf8");

    await writeFile(path.join(launchesDir, "launch-legacy-1.json"), JSON.stringify({
      launchId: "launch-legacy-1",
      inputHash: "h1",
      itemId: conflictId,
      workspaceId: "wks_sp_only",
      agentId: "ag-1",
      stage: "started",
      error: null,
      createdAt: "2026-06-02T01:00:00.000Z",
    }), "utf8");

    const report = await migrateV1ToV2({ root });
    expect(report.verified).toEqual({ userVersion: 2, integrityOk: true, foreignKeyErrors: 0 });
    expect(report.counts).toMatchObject({
      tasks: 1,
      tasksFts: 1,
      projects: 1,
      savedFilters: 1,
      deferredMessages: 1,
      deferredOwnSends: 1,
      publishedExports: 1,
      outboxEvents: 1,
      workspaces: 1,
      executionRuns: 1,
    });

    // Legacy launches/*.json was backed up AND removed from `<root>/launches/`.
    expect(existsSync(path.join(launchesDir, "launch-legacy-1.json"))).toBe(false);
    expect(existsSync(path.join(report.backupDir!, "launches", "launch-legacy-1.json"))).toBe(true);

    const v2 = openUnifiedDb(root, { PASEO_HOME: home });
    // Active task won over trashed duplicate and is searchable in FTS5.
    const winner = v2.prepare("SELECT board_id, title, deleted_at FROM tasks WHERE id = ?").get(conflictId);
    expect(winner).toEqual({ board_id: "prj_web", title: "活跃主任务胜出", deleted_at: null });
    const fts = v2.prepare("SELECT item_id FROM tasks_fts WHERE tasks_fts MATCH '\"活跃主任务\"'").all();
    expect(fts).toEqual([{ item_id: conflictId }]);

    // space_project-only workspace row created with edge timestamps and active state.
    const spOnlyWs = v2.prepare("SELECT workspace_id, pool_id, state, created_at, updated_at FROM workspaces WHERE workspace_id = 'wks_sp_only'").get();
    expect(spOnlyWs).toEqual({
      workspace_id: "wks_sp_only",
      pool_id: "pool:dup",
      state: "active",
      created_at: "2026-06-01T08:00:00.000Z",
      updated_at: "2026-06-02T09:00:00.000Z",
    });

    // state_bus outbox event was filtered out; workspace.rename survived.
    const outboxKinds = (v2.prepare("SELECT kind FROM outbox_events").all() as Array<{ kind: string }>).map(r => r.kind);
    expect(outboxKinds).toEqual(["workspace.rename"]);
  });

  it("safely recovers WAL-mode v1 databases when -shm sidecar is missing without hitting SQLITE_READONLY", async () => {
    const srcHome = await mkdtemp(path.join(tmpdir(), "pn-migrate-wal-src-"));
    const dstHome = await mkdtemp(path.join(tmpdir(), "pn-migrate-wal-dst-"));
    dirs.push(srcHome, dstHome);

    const srcBoards = path.join(srcHome, "plugin-data", "paseo-project-notes", "boards");
    const dstRoot = path.join(dstHome, "plugin-data", "paseo-project-notes");
    const dstBoards = path.join(dstRoot, "boards");
    await mkdir(srcBoards, { recursive: true });
    await mkdir(dstBoards, { recursive: true });

    const srcDbPath = path.join(srcBoards, "boards.sqlite");
    const walTaskId = "77777777-7777-4777-8777-777777777777";
    const db = new DatabaseSync(srcDbPath);
    try {
      db.exec("PRAGMA journal_mode = WAL;");
      db.exec("PRAGMA wal_autocheckpoint = 0;");
      db.exec(V1_SCHEMA_SQL);
      db.prepare("INSERT INTO boards VALUES (?, ?, ?, ?, ?)").run("prj_wal", 1, "tok_wal", 64, "2026-06-01T00:00:00.000Z");
      db.prepare("INSERT INTO items VALUES (?, ?, ?, ?, ?, ?, ?)").run(
        "prj_wal",
        walTaskId,
        0,
        JSON.stringify({
          id: walTaskId,
          projectId: "prj_wal",
          kind: "task",
          title: "WAL 未刷盘任务",
          body: "仅存在于 -wal 中",
          status: "todo",
          priority: "normal",
          pinned: false,
          revision: 1,
          createdAt: "2026-06-01T00:00:00.000Z",
          updatedAt: "2026-06-01T00:00:00.000Z",
          deletedAt: null,
        }),
        "[]",
        null,
        "2026-06-01T00:00:00.000Z",
      );
      // Copy ONLY boards.sqlite + boards.sqlite-wal (omit -shm!) while WAL is still uncheckpointed.
      copyFileSync(srcDbPath, path.join(dstBoards, "boards.sqlite"));
      copyFileSync(`${srcDbPath}-wal`, path.join(dstBoards, "boards.sqlite-wal"));
    } finally {
      db.close();
    }

    expect(existsSync(path.join(dstBoards, "boards.sqlite-wal"))).toBe(true);
    expect(existsSync(path.join(dstBoards, "boards.sqlite-shm"))).toBe(false);

    const report = await migrateV1ToV2({ root: dstRoot });
    expect(report.verified).toEqual({ userVersion: 2, integrityOk: true, foreignKeyErrors: 0 });
    expect(report.counts.tasks).toBe(1);

    const v2 = openUnifiedDb(dstRoot, { PASEO_HOME: dstHome });
    expect(v2.prepare("SELECT title FROM tasks WHERE id = ?").get(walTaskId)).toEqual({ title: "WAL 未刷盘任务" });
  });

  it("initSchemaV2 idempotently backfills legacy design_records.{pool_id, note_id} into entity_links for existing targets and NULLs retired columns", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "pn-migrate-design-ssot-"));
    dirs.push(home);
    const root = path.join(home, "plugin-data", "paseo-project-notes");
    const env = { PASEO_HOME: home };
    const now = "2026-06-01T10:00:00.000Z";
    const taskId = "88888888-8888-4888-8888-888888888888";

    // Seed an existing v2 DB with valid project & task, one existing design_project edge, and legacy design_records rows.
    const db = openUnifiedDb(root, env);
    db.prepare("INSERT INTO boards (project_id, revision, token, approx_bytes, updated_at) VALUES (?, 1, 'tok', 64, ?)").run("__inbox__", now);
    db.prepare(
      `INSERT INTO projects (id, name, color, sort_order, repo_ids_json, created_at, updated_at)
       VALUES (?, ?, 'blue', 0, '[]', ?, ?), (?, ?, 'green', 1, '[]', ?, ?)`,
    ).run("pool:valid", "Valid Pool", now, now, "pool:existing", "Existing Pool", now, now);
    db.prepare(
      `INSERT INTO tasks (id, board_id, position, kind, title, body, status, work_type, priority, pinned, revision, created_at, updated_at)
       VALUES (?, '__inbox__', 0, 'task', 'Valid Task', '', 'doing', 'requirement', 'normal', 0, 1, ?, ?)`,
    ).run(taskId, now, now);
    db.prepare(
      `INSERT INTO entity_links (id, relation, from_type, from_id, to_type, to_id, created_at, updated_at)
       VALUES (?, 'design_project', 'design', 'dsn-existing/a', 'project', 'pool:existing', ?, ?)`,
    ).run("design_project:dsn-existing/a->pool:existing", now, now);

    const insertRec = db.prepare(
      `INSERT INTO design_records (id, design_key, slug, pool_id, note_id, archived, dismissed_needs_you_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insertRec.run("dsn-legacy/a", "dsn-legacy", "a", "pool:valid", taskId, 1, "2026-06-01T09:00:00.000Z", now);
    insertRec.run("dsn-existing/a", "dsn-existing", "a", "pool:valid", null, 0, null, now);
    insertRec.run("dsn-dangling/a", "dsn-dangling", "a", "pool:missing", "99999999-9999-4999-8999-999999999999", 0, null, now);
    insertRec.run("ws-folder-only", "ws-folder-only", null, "pool:valid", null, null, null, now);

    // Close and reopen via openUnifiedDb so initSchemaV2 executes the one-shot backfill & NULL-out.
    closeUnifiedDb(root, env);
    const reopened = openUnifiedDb(root, env);

    const linkIdx = await new LinkStore({ file: path.join(root, "links.json"), env }).snapshotIndex();
    // Missing edges for existing targets were backfilled into entity_links.
    expect(linkIdx.projectByDesign.get("dsn-legacy/a")).toBe("pool:valid");
    expect(linkIdx.tasksByDesign.get("dsn-legacy/a")?.map(t => t.taskId)).toEqual([taskId]);
    // Pre-existing design_project edge was NOT overwritten.
    expect(linkIdx.projectByDesign.get("dsn-existing/a")).toBe("pool:existing");
    // Missing targets & folder-only keys created zero dangling edges.
    expect(linkIdx.projectByDesign.get("dsn-dangling/a")).toBeUndefined();
    expect(linkIdx.tasksByDesign.get("dsn-dangling/a")).toBeUndefined();
    expect(linkIdx.projectByDesign.get("ws-folder-only")).toBeUndefined();

    // Handled rows have pool_id = NULL and note_id = NULL while preserving local UI overrides,
    // whereas rows skipped due to temporarily missing targets retain their legacy columns safely!
    const handledRows = reopened
      .prepare("SELECT id, pool_id, note_id FROM design_records WHERE id IN ('dsn-legacy/a', 'dsn-existing/a', 'ws-folder-only')")
      .all() as Array<{ id: string; pool_id: string | null; note_id: string | null }>;
    expect(handledRows).toHaveLength(3);
    expect(handledRows.every(r => r.pool_id === null && r.note_id === null)).toBe(true);

    const skippedRow = reopened
      .prepare("SELECT pool_id, note_id FROM design_records WHERE id = 'dsn-dangling/a'")
      .get() as { pool_id: string | null; note_id: string | null };
    expect(skippedRow).toEqual({
      pool_id: "pool:missing",
      note_id: "99999999-9999-4999-8999-999999999999",
    });

    const meta = await readDesignMeta(env);
    expect(meta["dsn-legacy/a"]).toMatchObject({ archived: true, dismissedNeedsYouAt: "2026-06-01T09:00:00.000Z" });
    expect(meta["dsn-legacy/a"]?.poolId).toBeUndefined();
    expect(meta["dsn-legacy/a"]?.noteId).toBeUndefined();

    // Second reopen while targets remain missing is strictly idempotent (does not bump links_revision or wipe skipped rows).
    const revBefore = reopened.prepare("SELECT value FROM schema_meta WHERE key = 'links_revision'").get() as { value: string };
    closeUnifiedDb(root, env);
    const reopenedAgain = openUnifiedDb(root, env);
    const revAfter = reopenedAgain.prepare("SELECT value FROM schema_meta WHERE key = 'links_revision'").get() as { value: string };
    expect(revAfter.value).toBe(revBefore.value);

    // Once the missing project & task appear, reopening backfills `dsn-dangling/a` cleanly and clears its legacy columns!
    const missingTaskId = "99999999-9999-4999-8999-999999999999";
    reopenedAgain.prepare(
      `INSERT INTO projects (id, name, color, sort_order, repo_ids_json, created_at, updated_at)
       VALUES ('pool:missing', 'Recovered Pool', 'amber', 2, '[]', ?, ?)`,
    ).run(now, now);
    reopenedAgain.prepare(
      `INSERT INTO tasks (id, board_id, position, kind, title, body, status, work_type, priority, pinned, revision, created_at, updated_at)
       VALUES (?, '__inbox__', 1, 'task', 'Recovered Task', '', 'todo', 'requirement', 'normal', 0, 1, ?, ?)`,
    ).run(missingTaskId, now, now);
    closeUnifiedDb(root, env);
    const reopenedAfterTargets = openUnifiedDb(root, env);
    const linkIdxAfter = await new LinkStore({ file: path.join(root, "links.json"), env }).snapshotIndex();
    expect(linkIdxAfter.projectByDesign.get("dsn-dangling/a")).toBe("pool:missing");
    expect(linkIdxAfter.tasksByDesign.get("dsn-dangling/a")?.map(t => t.taskId)).toEqual([missingTaskId]);
    const leftNonNull = reopenedAfterTargets
      .prepare("SELECT COUNT(*) AS cnt FROM design_records WHERE pool_id IS NOT NULL OR note_id IS NOT NULL")
      .get() as { cnt: number };
    expect(leftNonNull.cnt).toBe(0);
  });
});
