#!/usr/bin/env node
/**
 * Standalone lossless v1 -> v2 SQLite WAL cutover tool.
 *
 * Usage:
 *   node scripts/migrate-v1-to-v2.ts [--root <plugin-data-dir>] [--dry-run]
 *
 * Safety guarantees:
 * 1. Copies `<root>/boards/boards.sqlite*` and every legacy JSON file into `<root>/backup-v1-<timestamp>/`
 *    BEFORE touching any file (skipped cleanly in `--dry-run`).
 * 2. Opens legacy v1 `boards/boards.sqlite` strictly read-only.
 * 3. Builds the pure normalized v2 database at `<root>/boards/boards.sqlite.v2.tmp` (`PRAGMA user_version = 2`),
 *    verifies row counts, `PRAGMA integrity_check`, and `PRAGMA foreign_key_check`, checkpoints WAL, and
 *    atomically swaps it into `<root>/boards/boards.sqlite` after clearing stale `-wal`/`-shm` files.
 * 4. Removes migrated legacy JSON files from `<root>` only AFTER the atomic swap succeeds (their full copies
 *    remain preserved in `<root>/backup-v1-<timestamp>/`).
 */
import { createHash, randomBytes } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

const PLUGIN_ID = "paseo-project-notes";
const DB_FILENAME = "boards.sqlite";
const TMP_DB_FILENAME = "boards.sqlite.v2.tmp";
const SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const VALID_TASK_STATUSES = new Set(["inbox", "todo", "doing", "done"]);
const VALID_WORK_TYPES = new Set(["requirement", "bug", "chore"]);
const VALID_RELATIONS = new Set([
  "design_task",
  "design_space",
  "design_project",
  "space_project",
  "space_task",
  "idea_origin",
]);

const LEGACY_JSON_FILES = [
  "taxonomy.json",
  "prompts.json",
  "links.json",
  "spaces.json",
  "workspace-titles.json",
  "design-meta.json",
  "design-folders.json",
  "deferred-send.json",
  "exports.json",
  "share-config.json",
  "report-server.json",
  "workflows.json",
  "i18n-state.json",
] as const;

export interface MigrateOptions {
  root?: string;
  dryRun?: boolean;
  env?: Record<string, string | undefined>;
  now?: () => Date;
}

export interface MigrateCounts {
  boards: number;
  tasks: number;
  tasksFts: number;
  ideasNormalized: number;
  promptsFromItems: number;
  taskHistory: number;
  idempotencyReceipts: number;
  projects: number;
  savedFilters: number;
  prompts: number;
  entityLinks: number;
  entityLinksDeduplicated: number;
  workspaces: number;
  workspaceEvents: number;
  executionRuns: number;
  outboxEvents: number;
  designRecords: number;
  designFolders: number;
  deferredMessages: number;
  deferredReceipts: number;
  deferredOwnSends: number;
  publishedExports: number;
  schemaMetaKeys: string[];
}

export interface MigrateV1ToV2Report {
  root: string;
  dbPath: string;
  dryRun: boolean;
  alreadyV2: boolean;
  backupDir: string | null;
  migratedJsonFiles: string[];
  counts: MigrateCounts;
  verified: {
    userVersion: number;
    integrityOk: boolean;
    foreignKeyErrors: number;
  };
}

function defaultPluginDataRoot(env: Record<string, string | undefined> = process.env): string {
  let home = env.PASEO_HOME?.trim() || path.join(homedir(), ".paseo");
  if (home === "~") home = homedir();
  else if (home.startsWith("~/")) home = path.join(homedir(), home.slice(2));
  return path.join(path.resolve(home), "plugin-data", PLUGIN_ID);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function safeJsonParse(raw: string | null | undefined): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function readJsonFile(filePath: string): unknown {
  if (!existsSync(filePath)) return null;
  try {
    const info = statSync(filePath);
    if (!info.isFile()) return null;
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function tableExists(db: DatabaseSync | null, tableName: string): boolean {
  if (!db) return false;
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
    .get(tableName) as { name?: string } | undefined;
  return row?.name === tableName;
}

function readStateDoc(v1Db: DatabaseSync | null, namespace: string): unknown {
  if (!v1Db || !tableExists(v1Db, "state_documents")) return null;
  const row = v1Db
    .prepare("SELECT payload_json FROM state_documents WHERE namespace = ?")
    .get(namespace) as { payload_json?: string } | undefined;
  return safeJsonParse(row?.payload_json);
}

function isNewerIso(candidate: string, current: string): boolean {
  const cMs = Date.parse(candidate);
  const curMs = Date.parse(current);
  if (Number.isFinite(cMs) && Number.isFinite(curMs) && cMs !== curMs) {
    return cMs > curMs;
  }
  return candidate >= current;
}

function formatBackupStamp(date: Date): string {
  const iso = date.toISOString().replace(/[-:.]/g, "").replace("T", "-").replace("Z", "");
  return `${iso}-${randomBytes(2).toString("hex")}`;
}

function inferWorkType(rawWorkType: unknown, tags: readonly string[]): "requirement" | "bug" | "chore" {
  if (typeof rawWorkType === "string" && VALID_WORK_TYPES.has(rawWorkType)) {
    return rawWorkType as "requirement" | "bug" | "chore";
  }
  if (tags.some((tag) => /缺陷|bug/i.test(tag))) return "bug";
  if (tags.some((tag) => /杂项|chore/i.test(tag))) return "chore";
  return "requirement";
}

function normalizeStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}

function setMetaRow(db: DatabaseSync, key: string, value: string, updatedAt: string, keysOut: Set<string>): void {
  db.prepare(
    `INSERT INTO schema_meta (key, value, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(key, value, updatedAt);
  keysOut.add(key);
}

function copyIfExists(src: string, dest: string): boolean {
  if (!existsSync(src)) return false;
  mkdirSync(path.dirname(dest), { recursive: true });
  copyFileSync(src, dest);
  return true;
}

function emptyCounts(): MigrateCounts {
  return {
    boards: 0,
    tasks: 0,
    tasksFts: 0,
    ideasNormalized: 0,
    promptsFromItems: 0,
    taskHistory: 0,
    idempotencyReceipts: 0,
    projects: 0,
    savedFilters: 0,
    prompts: 0,
    entityLinks: 0,
    entityLinksDeduplicated: 0,
    workspaces: 0,
    workspaceEvents: 0,
    executionRuns: 0,
    outboxEvents: 0,
    designRecords: 0,
    designFolders: 0,
    deferredMessages: 0,
    deferredReceipts: 0,
    deferredOwnSends: 0,
    publishedExports: 0,
    schemaMetaKeys: [],
  };
}

/**
 * Executes a lossless v1 -> v2 SQLite cutover for `root`.
 * Dynamically imports `server/db/schema-v2.ts` so the script runs directly via Node 22+/26 TypeScript stripping.
 */
export async function migrateV1ToV2(options: MigrateOptions = {}): Promise<MigrateV1ToV2Report> {
  const schemaModuleUrl = new URL("../server/db/schema-v2.ts", import.meta.url).href;
  const schemaMod = (await import(schemaModuleUrl)) as typeof import("../server/db/schema-v2");
  const { SCHEMA_V2_SQL, SQLITE_SCHEMA_VERSION } = schemaMod;

  const env = options.env ?? process.env;
  const root = path.resolve(options.root ?? defaultPluginDataRoot(env));
  const dryRun = options.dryRun === true;
  const nowDate = (options.now ?? (() => new Date()))();
  const nowIso = nowDate.toISOString();

  const boardsDir = path.join(root, "boards");
  const dbPath = path.join(boardsDir, DB_FILENAME);
  const tmpDbPath = path.join(boardsDir, TMP_DB_FILENAME);

  const counts = emptyCounts();
  const existingJsonFiles = LEGACY_JSON_FILES.filter((name) => existsSync(path.join(root, name)));
  const launchesDir = path.join(root, "launches");
  const existingLaunchJsonFiles = existsSync(launchesDir)
    ? readdirSync(launchesDir).filter((name) => name.endsWith(".json")).sort()
    : [];

  // Check if already v2 with nothing left to migrate.
  // When `!dryRun` and `-wal` exists without `-shm`, defer probing until after copying into `backupDir`
  // so SQLite WAL recovery runs safely on the backup copy instead of hitting `SQLITE_READONLY`.
  let probeNeedsBackupRecovery = false;
  if (existsSync(dbPath)) {
    if (!dryRun && existsSync(`${dbPath}-wal`) && !existsSync(`${dbPath}-shm`)) {
      probeNeedsBackupRecovery = true;
    } else {
      let probe: DatabaseSync | null = null;
      try {
        probe = new DatabaseSync(dbPath, { readOnly: true });
        const ver = probe.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined;
        const userVersion = Number(ver?.user_version ?? 0);
        const hasLegacyTables = tableExists(probe, "items") || tableExists(probe, "state_documents");
        if (userVersion >= SQLITE_SCHEMA_VERSION && !hasLegacyTables) {
          return {
            root,
            dbPath,
            dryRun,
            alreadyV2: true,
            backupDir: null,
            migratedJsonFiles: [],
            counts,
            verified: {
              userVersion,
              integrityOk: true,
              foreignKeyErrors: 0,
            },
          };
        }
      } catch (error) {
        const msg = `${(error as { errstr?: string } | null)?.errstr ?? ""} ${error instanceof Error ? error.message : String(error ?? "")}`;
        if (!dryRun && /readonly|unable to open|cantopen/i.test(msg)) {
          probeNeedsBackupRecovery = true;
        } else {
          throw error;
        }
      } finally {
        try {
          probe?.close();
        } catch {
          /* ignore */
        }
      }
    }
  }

  // Step 1: Full timestamped backup BEFORE touching anything (skipped in dry-run).
  let backupDir: string | null = null;
  if (!dryRun) {
    backupDir = path.join(root, `backup-v1-${formatBackupStamp(nowDate)}`);
    mkdirSync(backupDir, { recursive: true });
    for (const suffix of ["", "-wal", "-shm"]) {
      copyIfExists(`${dbPath}${suffix}`, path.join(backupDir, "boards", `${DB_FILENAME}${suffix}`));
    }
    for (const fileName of existingJsonFiles) {
      copyIfExists(path.join(root, fileName), path.join(backupDir, fileName));
    }
    for (const launchFile of existingLaunchJsonFiles) {
      copyIfExists(path.join(launchesDir, launchFile), path.join(backupDir, "launches", launchFile));
    }
  }

  // Step 2: Open legacy v1 DB (from the backup copy when `!dryRun` so WAL recovery never fails
  // with `SQLITE_READONLY` if `-shm` was missing, or strictly read-only in `--dry-run`) and create new v2 DB.
  const backupDbPath = backupDir ? path.join(backupDir, "boards", DB_FILENAME) : null;
  const v1Db = existsSync(dbPath)
    ? (!dryRun && backupDbPath && existsSync(backupDbPath)
        ? new DatabaseSync(backupDbPath)
        : new DatabaseSync(dbPath, { readOnly: true }))
    : null;

  if (probeNeedsBackupRecovery && v1Db) {
    const ver = v1Db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined;
    const userVersion = Number(ver?.user_version ?? 0);
    const hasLegacyTables = tableExists(v1Db, "items") || tableExists(v1Db, "state_documents");
    if (userVersion >= SQLITE_SCHEMA_VERSION && !hasLegacyTables) {
      v1Db.close();
      if (backupDir) rmSync(backupDir, { recursive: true, force: true });
      return {
        root,
        dbPath,
        dryRun,
        alreadyV2: true,
        backupDir: null,
        migratedJsonFiles: [],
        counts,
        verified: {
          userVersion,
          integrityOk: true,
          foreignKeyErrors: 0,
        },
      };
    }
  }
  if (!dryRun) {
    mkdirSync(boardsDir, { recursive: true, mode: 0o700 });
    for (const suffix of ["", "-wal", "-shm"]) {
      rmSync(`${tmpDbPath}${suffix}`, { force: true });
    }
  }
  const v2Db = new DatabaseSync(dryRun ? ":memory:" : tmpDbPath);
  const schemaMetaKeys = new Set<string>();
  const migratedJsonFiles: string[] = [];

  try {
    v2Db.exec("PRAGMA journal_mode = WAL;");
    v2Db.exec("PRAGMA synchronous = NORMAL;");
    v2Db.exec("PRAGMA foreign_keys = ON;");
    v2Db.exec(SCHEMA_V2_SQL);

    v2Db.exec("BEGIN IMMEDIATE");
    try {
      setMetaRow(v2Db, "schema_version", String(SQLITE_SCHEMA_VERSION), nowIso, schemaMetaKeys);
      setMetaRow(v2Db, "migrated_from_v1_at", nowIso, nowIso, schemaMetaKeys);

      // ---- 1. boards -> boards ----------------------------------------------------
      const boardIds = new Set<string>();
      const insertBoard = v2Db.prepare(
        `INSERT OR REPLACE INTO boards (project_id, revision, token, approx_bytes, updated_at)
         VALUES (?, ?, ?, ?, ?)`,
      );
      if (v1Db && tableExists(v1Db, "boards")) {
        const rows = v1Db
          .prepare("SELECT project_id, revision, token, approx_bytes, updated_at FROM boards")
          .all() as Array<{
            project_id: string;
            revision: number;
            token: string;
            approx_bytes: number;
            updated_at: string;
          }>;
        for (const row of rows) {
          insertBoard.run(
            row.project_id,
            Number.isFinite(row.revision) ? Math.trunc(row.revision) : 0,
            row.token || "migrated",
            Number.isFinite(row.approx_bytes) ? Math.trunc(row.approx_bytes) : 0,
            row.updated_at || nowIso,
          );
          boardIds.add(row.project_id);
          counts.boards += 1;
        }
      }

      // ---- 2. items -> tasks + tasks_fts (and kind === 'prompt' -> prompts) -------
      const migratedTaskIds = new Set<string>();
      const upsertPrompt = v2Db.prepare(
        `INSERT INTO prompts (id, title, body, tags_json, pinned, revision, created_at, updated_at, deleted_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           title = excluded.title,
           body = excluded.body,
           tags_json = excluded.tags_json,
           pinned = excluded.pinned,
           revision = excluded.revision,
           created_at = excluded.created_at,
           updated_at = excluded.updated_at,
           deleted_at = excluded.deleted_at
         WHERE excluded.updated_at >= prompts.updated_at`,
      );
      const insertTask = v2Db.prepare(
        `INSERT INTO tasks (
           id, board_id, position, kind, title, body, status, work_type, priority, pinned,
           due, pool_id, repo_id, parent_id, tags_json, locked_fields_json, last_actor,
           origin, auto_summary, snapshot_json, last_auto_transition_json, reconcile_cursor_json,
           source_json, history_keys_json, history_count, revision, created_at, updated_at,
           completed_at, deleted_at
         ) VALUES (?, ?, ?, 'task', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insertFts = v2Db.prepare(
        "INSERT INTO tasks_fts (rowid, board_id, item_id, title, body) VALUES (?, ?, ?, ?, ?)",
      );

      if (v1Db && tableExists(v1Db, "items")) {
        const rows = v1Db
          .prepare(
            `SELECT project_id, item_id, position, item_json, history_keys_json, deleted_at, updated_at
             FROM items
             ORDER BY (deleted_at IS NOT NULL) ASC, updated_at DESC, project_id ASC, position ASC`,
          )
          .all() as Array<{
            project_id: string;
            item_id: string;
            position: number;
            item_json: string;
            history_keys_json: string;
            deleted_at: string | null;
            updated_at: string;
          }>;

        for (const row of rows) {
          const parsed = safeJsonParse(row.item_json);
          if (!isRecord(parsed)) continue;
          const id = typeof parsed.id === "string" && parsed.id ? parsed.id : row.item_id;
          const title = typeof parsed.title === "string" && parsed.title.trim() ? parsed.title : "Untitled";
          const body = typeof parsed.body === "string" ? parsed.body : "";
          const tags = normalizeStringArray(parsed.tags);
          const pinned = parsed.pinned === true ? 1 : 0;
          const revision = typeof parsed.revision === "number" && Number.isInteger(parsed.revision) && parsed.revision > 0
            ? parsed.revision
            : 1;
          const createdAt = typeof parsed.createdAt === "string" && parsed.createdAt ? parsed.createdAt : (row.updated_at || nowIso);
          const updatedAt = typeof parsed.updatedAt === "string" && parsed.updatedAt ? parsed.updatedAt : (row.updated_at || nowIso);
          const deletedAt = typeof parsed.deletedAt === "string" ? parsed.deletedAt : (row.deleted_at ?? null);

          // Prompt items stored in legacy `items` table migrate cleanly into `prompts`.
          if (parsed.kind === "prompt") {
            upsertPrompt.run(id, title, body, JSON.stringify(tags), pinned, revision, createdAt, updatedAt, deletedAt);
            counts.promptsFromItems += 1;
            continue;
          }

          const boardId = row.project_id;
          if (!boardIds.has(boardId)) {
            const fallbackToken = createHash("sha256").update(`${boardId}:${nowIso}`).digest("hex").slice(0, 16);
            insertBoard.run(boardId, 0, fallbackToken, 0, nowIso);
            boardIds.add(boardId);
            counts.boards += 1;
          }

          let status: string;
          let completedAt: string | null;
          if (parsed.kind === "idea") {
            status = "inbox";
            completedAt = null;
            counts.ideasNormalized += 1;
          } else {
            status = typeof parsed.status === "string" && VALID_TASK_STATUSES.has(parsed.status)
              ? parsed.status
              : "todo";
            completedAt = status === "done" && typeof parsed.completedAt === "string" ? parsed.completedAt : null;
          }

          const workType = inferWorkType(parsed.workType, tags);
          const priority = parsed.priority === "high" ? "high" : "normal";
          const due = typeof parsed.due === "string" && parsed.due ? parsed.due : null;
          const poolId = typeof parsed.poolId === "string" && parsed.poolId ? parsed.poolId : null;
          const repoId = typeof parsed.repoId === "string" && parsed.repoId ? parsed.repoId : null;
          const parentId = typeof parsed.parentId === "string" && parsed.parentId ? parsed.parentId : null;
          const lockedFields = normalizeStringArray(parsed.lockedFields);
          const lastActor = typeof parsed.lastActor === "string" ? parsed.lastActor : null;
          const origin = typeof parsed.origin === "string" ? parsed.origin : null;
          const autoSummary = typeof parsed.autoSummary === "string" ? parsed.autoSummary : null;
          const snapshotJson = parsed.snapshot !== undefined && parsed.snapshot !== null ? JSON.stringify(parsed.snapshot) : null;
          const lastAutoTransitionJson = parsed.lastAutoTransition !== undefined && parsed.lastAutoTransition !== null
            ? JSON.stringify(parsed.lastAutoTransition)
            : null;
          const reconcileCursorJson = parsed.reconcileCursor !== undefined && parsed.reconcileCursor !== null
            ? JSON.stringify(parsed.reconcileCursor)
            : null;
          const sourceJson = parsed.source !== undefined && parsed.source !== null ? JSON.stringify(parsed.source) : null;
          const parsedHistoryKeys = normalizeStringArray(safeJsonParse(row.history_keys_json));
          const historyKeysJson = JSON.stringify(parsedHistoryKeys);
          const historyCount = typeof parsed.historyCount === "number" && Number.isInteger(parsed.historyCount) && parsed.historyCount >= 0
            ? parsed.historyCount
            : parsedHistoryKeys.length;

          // Handle rare cross-board duplicate item IDs cleanly (prefer first non-deleted or skip duplicate PK).
          if (migratedTaskIds.has(id)) continue;

          const res = insertTask.run(
            id,
            boardId,
            Number.isFinite(row.position) ? Math.trunc(row.position) : 0,
            title,
            body,
            status,
            workType,
            priority,
            pinned,
            due,
            poolId,
            repoId,
            parentId,
            JSON.stringify(tags),
            JSON.stringify(lockedFields),
            lastActor,
            origin,
            autoSummary,
            snapshotJson,
            lastAutoTransitionJson,
            reconcileCursorJson,
            sourceJson,
            historyKeysJson,
            historyCount,
            revision,
            createdAt,
            updatedAt,
            completedAt,
            deletedAt,
          );
          migratedTaskIds.add(id);
          counts.tasks += 1;

          if (deletedAt === null) {
            insertFts.run(res.lastInsertRowid, boardId, id, title, body);
            counts.tasksFts += 1;
          }
        }
      }

      // ---- 3. item_history -> task_history ----------------------------------------
      if (v1Db && tableExists(v1Db, "item_history")) {
        const rows = v1Db
          .prepare("SELECT project_id, item_id, version_key, version_json, protected FROM item_history ORDER BY seq ASC")
          .all() as Array<{
            project_id: string;
            item_id: string;
            version_key: string;
            version_json: string;
            protected: number;
          }>;
        const insertHistory = v2Db.prepare(
          `INSERT OR IGNORE INTO task_history (board_id, task_id, version_key, version_json, protected)
           VALUES (?, ?, ?, ?, ?)`,
        );
        for (const row of rows) {
          if (!migratedTaskIds.has(row.item_id)) continue;
          let versionJson = row.version_json;
          const parsedVersion = safeJsonParse(row.version_json);
          if (isRecord(parsedVersion) && parsedVersion.kind === "idea") {
            versionJson = JSON.stringify({
              ...parsedVersion,
              kind: "task",
              status: "inbox",
              completedAt: null,
            });
          }
          const r = insertHistory.run(
            row.project_id,
            row.item_id,
            row.version_key,
            versionJson,
            row.protected === 1 ? 1 : 0,
          );
          if (Number(r.changes) > 0) counts.taskHistory += 1;
        }
      }

      // ---- 4. receipts -> idempotency_receipts (scope = 'board:' || project_id) ---
      const insertReceipt = v2Db.prepare(
        `INSERT OR IGNORE INTO idempotency_receipts (scope, request_id, hash, stable_hash, entity_id)
         VALUES (?, ?, ?, ?, ?)`,
      );
      if (v1Db && tableExists(v1Db, "receipts")) {
        const rows = v1Db
          .prepare("SELECT project_id, request_id, hash, stable_hash, item_id FROM receipts ORDER BY seq ASC")
          .all() as Array<{
            project_id: string;
            request_id: string;
            hash: string;
            stable_hash: string | null;
            item_id: string;
          }>;
        for (const row of rows) {
          const r = insertReceipt.run(
            `board:${row.project_id}`,
            row.request_id,
            row.hash,
            row.stable_hash ?? null,
            row.item_id,
          );
          if (Number(r.changes) > 0) counts.idempotencyReceipts += 1;
        }
      }

      // ---- 5. taxonomy -> projects, saved_filters, schema_meta('taxonomy_revision')
      const taxonomyDoc = readStateDoc(v1Db, "taxonomy") ?? readJsonFile(path.join(root, "taxonomy.json"));
      if (existsSync(path.join(root, "taxonomy.json"))) migratedJsonFiles.push("taxonomy.json");
      const migratedProjectIds = new Set<string>();
      const migratedFilterIds = new Set<string>();
      if (isRecord(taxonomyDoc)) {
        const pools = Array.isArray(taxonomyDoc.pools) ? taxonomyDoc.pools : [];
        const insertProject = v2Db.prepare(
          `INSERT OR REPLACE INTO projects (id, name, color, sort_order, repo_ids_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        );
        pools.forEach((pool, idx) => {
          if (!isRecord(pool) || typeof pool.id !== "string" || !pool.id) return;
          const name = typeof pool.name === "string" && pool.name.trim() ? pool.name.trim() : pool.id;
          const color = typeof pool.color === "string" && pool.color ? pool.color : "blue";
          const sortOrder = typeof pool.order === "number" && Number.isInteger(pool.order) ? pool.order : idx;
          const repoIds = normalizeStringArray(pool.repoIds);
          const createdAt = typeof pool.createdAt === "string" && pool.createdAt ? pool.createdAt : nowIso;
          const updatedAt = typeof pool.updatedAt === "string" && pool.updatedAt ? pool.updatedAt : createdAt;
          insertProject.run(pool.id, name, color, sortOrder, JSON.stringify(repoIds), createdAt, updatedAt);
          migratedProjectIds.add(pool.id);
        });
        counts.projects = migratedProjectIds.size;

        const filters = Array.isArray(taxonomyDoc.filters) ? taxonomyDoc.filters : [];
        const insertFilter = v2Db.prepare(
          `INSERT OR REPLACE INTO saved_filters (id, name, sort_order, project_id, payload_json)
           VALUES (?, ?, ?, ?, ?)`,
        );
        filters.forEach((filter, idx) => {
          if (!isRecord(filter) || typeof filter.id !== "string" || !filter.id) return;
          const name = typeof filter.name === "string" && filter.name.trim() ? filter.name.trim() : filter.id;
          const rawPoolId = typeof filter.poolId === "string" && filter.poolId ? filter.poolId : null;
          const projectId = rawPoolId && migratedProjectIds.has(rawPoolId) ? rawPoolId : null;
          insertFilter.run(filter.id, name, idx, projectId, JSON.stringify(filter));
          migratedFilterIds.add(filter.id);
        });
        counts.savedFilters = migratedFilterIds.size;

        const taxRevision = typeof taxonomyDoc.revision === "number" && Number.isInteger(taxonomyDoc.revision) && taxonomyDoc.revision >= 0
          ? taxonomyDoc.revision
          : 0;
        setMetaRow(v2Db, "taxonomy_revision", String(taxRevision), nowIso, schemaMetaKeys);
      }

      // ---- 6. prompts -> prompts, idempotency_receipts('prompts'), schema_meta('prompts_revision')
      const promptsDoc = readStateDoc(v1Db, "prompts") ?? readJsonFile(path.join(root, "prompts.json"));
      if (existsSync(path.join(root, "prompts.json"))) migratedJsonFiles.push("prompts.json");
      if (isRecord(promptsDoc)) {
        const promptList = Array.isArray(promptsDoc.prompts) ? promptsDoc.prompts : [];
        for (const p of promptList) {
          if (!isRecord(p) || typeof p.id !== "string" || !p.id) continue;
          const title = typeof p.title === "string" && p.title.trim() ? p.title : "Untitled";
          const body = typeof p.body === "string" ? p.body : "";
          const tags = normalizeStringArray(p.tags);
          const pinned = p.pinned === true ? 1 : 0;
          const revision = typeof p.revision === "number" && Number.isInteger(p.revision) && p.revision > 0 ? p.revision : 1;
          const createdAt = typeof p.createdAt === "string" && p.createdAt ? p.createdAt : nowIso;
          const updatedAt = typeof p.updatedAt === "string" && p.updatedAt ? p.updatedAt : createdAt;
          const deletedAt = typeof p.deletedAt === "string" ? p.deletedAt : null;
          upsertPrompt.run(p.id, title, body, JSON.stringify(tags), pinned, revision, createdAt, updatedAt, deletedAt);
        }
        const promptReceipts = Array.isArray(promptsDoc.receipts) ? promptsDoc.receipts : [];
        for (const r of promptReceipts) {
          if (!isRecord(r) || typeof r.requestId !== "string" || typeof r.hash !== "string" || typeof r.promptId !== "string") continue;
          const res = insertReceipt.run("prompts", r.requestId, r.hash, null, r.promptId);
          if (Number(res.changes) > 0) counts.idempotencyReceipts += 1;
        }
        const promptsRevision = typeof promptsDoc.revision === "number" && Number.isInteger(promptsDoc.revision) && promptsDoc.revision >= 0
          ? promptsDoc.revision
          : 0;
        setMetaRow(v2Db, "prompts_revision", String(promptsRevision), nowIso, schemaMetaKeys);
        if (typeof promptsDoc.migratedLegacyAt === "string" && promptsDoc.migratedLegacyAt) {
          setMetaRow(v2Db, "prompts_migrated_legacy_at", promptsDoc.migratedLegacyAt, nowIso, schemaMetaKeys);
        }
      }
      counts.prompts = Number((v2Db.prepare("SELECT COUNT(*) AS c FROM prompts").get() as { c: number }).c);

      // ---- 7. links -> entity_links (dedupe space_project & design_project keeping newest updated_at)
      const linksDoc = readStateDoc(v1Db, "links") ?? readJsonFile(path.join(root, "links.json"));
      if (existsSync(path.join(root, "links.json"))) migratedJsonFiles.push("links.json");
      const spaceProjectMap = new Map<string, { poolId: string; createdAt: string; updatedAt: string }>();
      if (isRecord(linksDoc)) {
        const rawEdges = Array.isArray(linksDoc.edges) ? linksDoc.edges : [];
        interface CleanEdge {
          id: string;
          relation: string;
          fromType: string;
          fromId: string;
          toType: string;
          toId: string;
          role: string | null;
          agentId: string | null;
          createdAt: string;
          updatedAt: string;
        }
        const byId = new Map<string, CleanEdge>();
        const spaceProjectWinner = new Map<string, CleanEdge>();
        const designProjectWinner = new Map<string, CleanEdge>();
        let validEdgeCount = 0;

        for (const raw of rawEdges) {
          if (!isRecord(raw)) continue;
          if (
            typeof raw.id !== "string" || !raw.id
            || typeof raw.relation !== "string" || !VALID_RELATIONS.has(raw.relation)
            || typeof raw.fromType !== "string" || !raw.fromType
            || typeof raw.fromId !== "string" || !raw.fromId
            || typeof raw.toType !== "string" || !raw.toType
            || typeof raw.toId !== "string" || !raw.toId
          ) continue;
          validEdgeCount += 1;
          const createdAt = typeof raw.createdAt === "string" && raw.createdAt ? raw.createdAt : nowIso;
          const updatedAt = typeof raw.updatedAt === "string" && raw.updatedAt ? raw.updatedAt : createdAt;
          const edge: CleanEdge = {
            id: raw.id,
            relation: raw.relation,
            fromType: raw.fromType,
            fromId: raw.fromId,
            toType: raw.toType,
            toId: raw.toId,
            role: typeof raw.role === "string" ? raw.role : null,
            agentId: typeof raw.agentId === "string" ? raw.agentId : null,
            createdAt,
            updatedAt,
          };

          if (edge.relation === "space_project") {
            const existing = spaceProjectWinner.get(edge.fromId);
            if (!existing || isNewerIso(edge.updatedAt, existing.updatedAt)) {
              spaceProjectWinner.set(edge.fromId, edge);
            }
          } else if (edge.relation === "design_project") {
            const existing = designProjectWinner.get(edge.fromId);
            if (!existing || isNewerIso(edge.updatedAt, existing.updatedAt)) {
              designProjectWinner.set(edge.fromId, edge);
            }
          } else {
            const existing = byId.get(edge.id);
            if (!existing || isNewerIso(edge.updatedAt, existing.updatedAt)) {
              byId.set(edge.id, edge);
            }
          }
        }

        const finalEdges: CleanEdge[] = [
          ...byId.values(),
          ...spaceProjectWinner.values(),
          ...designProjectWinner.values(),
        ];
        counts.entityLinksDeduplicated = Math.max(0, validEdgeCount - finalEdges.length);

        const insertLink = v2Db.prepare(
          `INSERT INTO entity_links (id, relation, from_type, from_id, to_type, to_id, role, agent_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const edge of finalEdges) {
          insertLink.run(
            edge.id,
            edge.relation,
            edge.fromType,
            edge.fromId,
            edge.toType,
            edge.toId,
            edge.role,
            edge.agentId,
            edge.createdAt,
            edge.updatedAt,
          );
          counts.entityLinks += 1;
          if (edge.relation === "space_project") {
            spaceProjectMap.set(edge.fromId, {
              poolId: edge.toId,
              createdAt: edge.createdAt,
              updatedAt: edge.updatedAt,
            });
          }
        }

        const linksRevision = typeof linksDoc.revision === "number" && Number.isInteger(linksDoc.revision) && linksDoc.revision >= 0
          ? linksDoc.revision
          : 0;
        setMetaRow(v2Db, "links_revision", String(linksRevision), nowIso, schemaMetaKeys);
      }

      // ---- 8. spaces + workspace_titles -> workspaces + workspace_events ----------
      const spacesDoc = readStateDoc(v1Db, "spaces") ?? readJsonFile(path.join(root, "spaces.json"));
      if (existsSync(path.join(root, "spaces.json"))) migratedJsonFiles.push("spaces.json");
      const titlesDoc = readStateDoc(v1Db, "workspace_titles") ?? readJsonFile(path.join(root, "workspace-titles.json"));
      if (existsSync(path.join(root, "workspace-titles.json"))) migratedJsonFiles.push("workspace-titles.json");

      interface WorkspaceRowDraft {
        workspaceId: string;
        spaceKey: string | null;
        title: string | null;
        titleUpdatedAt: string | null;
        repoId: string | null;
        poolId: string | null;
        state: string;
        payloadJson: string | null;
        createdAt: string;
        updatedAt: string;
      }
      const workspacesMap = new Map<string, WorkspaceRowDraft>();

      if (isRecord(spacesDoc) && isRecord(spacesDoc.entries)) {
        for (const [entryKey, rawEntry] of Object.entries(spacesDoc.entries)) {
          if (!isRecord(rawEntry)) continue;
          const wsId = typeof rawEntry.workspaceId === "string" && rawEntry.workspaceId.trim()
            ? rawEntry.workspaceId.trim()
            : "";
          if (!wsId) continue;
          const spaceKey = typeof rawEntry.key === "string" && rawEntry.key ? rawEntry.key : entryKey;
          const title = typeof rawEntry.title === "string" && rawEntry.title.trim() ? rawEntry.title.trim() : null;
          const repoId = typeof rawEntry.projectId === "string" && rawEntry.projectId ? rawEntry.projectId : null;
          const linkedPool = spaceProjectMap.get(wsId)?.poolId ?? null;
          const entryPool = typeof rawEntry.poolId === "string" && rawEntry.poolId ? rawEntry.poolId : null;
          const derivedPool = spaceKey.startsWith("pool:") ? spaceKey.slice("pool:".length) : null;
          const poolId = linkedPool ?? entryPool ?? derivedPool;
          const state = typeof rawEntry.state === "string" && rawEntry.state ? rawEntry.state : "active";
          const createdAt = typeof rawEntry.createdAt === "string" && rawEntry.createdAt ? rawEntry.createdAt : nowIso;
          const updatedAt = typeof rawEntry.updatedAt === "string" && rawEntry.updatedAt ? rawEntry.updatedAt : createdAt;

          const existing = workspacesMap.get(wsId);
          if (!existing || isNewerIso(updatedAt, existing.updatedAt)) {
            workspacesMap.set(wsId, {
              workspaceId: wsId,
              spaceKey,
              title,
              titleUpdatedAt: title ? updatedAt : null,
              repoId,
              poolId,
              state,
              payloadJson: JSON.stringify(rawEntry),
              createdAt,
              updatedAt,
            });
          }
        }
      }

      if (isRecord(titlesDoc) && isRecord(titlesDoc.entries)) {
        for (const [rawWsId, rawTitle] of Object.entries(titlesDoc.entries)) {
          const wsId = rawWsId.trim();
          if (!wsId || !isRecord(rawTitle)) continue;
          const title = typeof rawTitle.title === "string" && rawTitle.title.trim() ? rawTitle.title.trim() : null;
          if (!title) continue;
          const titleUpdatedAt = typeof rawTitle.updatedAt === "string" && rawTitle.updatedAt ? rawTitle.updatedAt : nowIso;
          const existing = workspacesMap.get(wsId);
          if (existing) {
            if (!existing.title || !existing.titleUpdatedAt || isNewerIso(titleUpdatedAt, existing.titleUpdatedAt)) {
              existing.title = title;
              existing.titleUpdatedAt = titleUpdatedAt;
            }
          } else {
            workspacesMap.set(wsId, {
              workspaceId: wsId,
              spaceKey: null,
              title,
              titleUpdatedAt,
              repoId: null,
              poolId: spaceProjectMap.get(wsId)?.poolId ?? null,
              state: "active",
              payloadJson: null,
              createdAt: titleUpdatedAt,
              updatedAt: titleUpdatedAt,
            });
          }
        }
      }

      // Sync pool_id from space_project links onto every workspace row, upserting rows for
      // space_project-only workspaces absent from spaces.json / workspace-titles.json.
      for (const [wsId, edge] of spaceProjectMap) {
        const ws = workspacesMap.get(wsId);
        if (ws) {
          ws.poolId = edge.poolId;
        } else {
          workspacesMap.set(wsId, {
            workspaceId: wsId,
            spaceKey: null,
            title: null,
            titleUpdatedAt: null,
            repoId: null,
            poolId: edge.poolId,
            state: "active",
            payloadJson: null,
            createdAt: edge.createdAt,
            updatedAt: edge.updatedAt,
          });
        }
      }

      const insertWorkspace = v2Db.prepare(
        `INSERT OR REPLACE INTO workspaces
           (workspace_id, space_key, title, title_updated_at, repo_id, pool_id, state, payload_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const ws of workspacesMap.values()) {
        insertWorkspace.run(
          ws.workspaceId,
          ws.spaceKey,
          ws.title,
          ws.titleUpdatedAt,
          ws.repoId,
          ws.poolId,
          ws.state,
          ws.payloadJson,
          ws.createdAt,
          ws.updatedAt,
        );
        counts.workspaces += 1;
      }

      if (isRecord(spacesDoc) && Array.isArray(spacesDoc.log)) {
        const insertWsEvent = v2Db.prepare(
          `INSERT INTO workspace_events (space_key, workspace_id, event_type, payload_json, created_at)
           VALUES (?, ?, ?, ?, ?)`,
        );
        for (const entry of spacesDoc.log) {
          if (!isRecord(entry)) continue;
          const spaceKey = typeof entry.key === "string" ? entry.key : null;
          const workspaceId = typeof entry.workspaceId === "string" ? entry.workspaceId : null;
          const eventType = typeof entry.reason === "string" && entry.reason ? entry.reason : "space_event";
          const createdAt = typeof entry.at === "string" && entry.at ? entry.at : nowIso;
          insertWsEvent.run(spaceKey, workspaceId, eventType, JSON.stringify(entry), createdAt);
          counts.workspaceEvents += 1;
        }
      }

      if (isRecord(spacesDoc)) {
        setMetaRow(v2Db, "spaces_revision", "1", nowIso, schemaMetaKeys);
      }
      if (isRecord(titlesDoc)) {
        setMetaRow(v2Db, "workspace_titles_revision", "1", nowIso, schemaMetaKeys);
      }

      // ---- 9. launch_records (+ launch_queued:* + fallback launches/*.json) -> execution_runs
      const queuedInputByLaunch = new Map<string, string>();
      if (v1Db && tableExists(v1Db, "state_documents")) {
        const queuedRows = v1Db
          .prepare("SELECT namespace, payload_json FROM state_documents WHERE namespace LIKE 'launch_queued:%'")
          .all() as Array<{ namespace: string; payload_json: string }>;
        for (const q of queuedRows) {
          const launchId = q.namespace.slice("launch_queued:".length);
          if (launchId) queuedInputByLaunch.set(launchId, q.payload_json);
        }
      }

      const seenLaunchIds = new Set<string>();
      const insertRun = v2Db.prepare(
        `INSERT OR REPLACE INTO execution_runs
           (launch_id, item_id, workspace_id, space_id, agent_id, repo_id, stage, bound,
            workflow_stage, archived_at, error, queued_input_json, payload_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );

      const writeRun = (
        launchId: string,
        payloadJson: string,
        rowDefaults: { itemId?: string; workspaceId?: string | null; agentId?: string | null; status?: string | null; updatedAt?: string },
      ) => {
        if (!launchId || seenLaunchIds.has(launchId)) return;
        const parsed = safeJsonParse(payloadJson);
        const obj = isRecord(parsed) ? parsed : {};
        const itemId = (typeof rowDefaults.itemId === "string" && rowDefaults.itemId)
          || (typeof obj.itemId === "string" ? obj.itemId : "");
        const workspaceId = rowDefaults.workspaceId ?? (typeof obj.workspaceId === "string" ? obj.workspaceId : null);
        const spaceId = typeof obj.spaceId === "string" ? obj.spaceId : null;
        const agentId = rowDefaults.agentId ?? (typeof obj.agentId === "string" ? obj.agentId : null);
        const repoId = typeof obj.projectId === "string" ? obj.projectId : null;
        const stage = (typeof obj.stage === "string" && obj.stage)
          || (typeof rowDefaults.status === "string" && rowDefaults.status)
          || "prepared";
        const bound = obj.bound === true ? 1 : 0;
        const workflowStage = typeof obj.workflowStage === "string" ? obj.workflowStage : null;
        const archivedAt = typeof obj.archivedAt === "string" ? obj.archivedAt : null;
        const error = typeof obj.error === "string" ? obj.error : null;
        const createdAt = (typeof obj.createdAt === "string" && obj.createdAt)
          || (typeof obj.at === "string" && obj.at)
          || rowDefaults.updatedAt
          || nowIso;
        const updatedAt = rowDefaults.updatedAt || createdAt;
        const queuedJson = queuedInputByLaunch.get(launchId) ?? null;

        insertRun.run(
          launchId,
          itemId,
          workspaceId,
          spaceId,
          agentId,
          repoId,
          stage,
          bound,
          workflowStage,
          archivedAt,
          error,
          queuedJson,
          payloadJson,
          createdAt,
          updatedAt,
        );
        seenLaunchIds.add(launchId);
        counts.executionRuns += 1;
      };

      if (v1Db && tableExists(v1Db, "launch_records")) {
        const rows = v1Db
          .prepare("SELECT launch_id, item_id, workspace_id, agent_id, status, updated_at, payload_json FROM launch_records")
          .all() as Array<{
            launch_id: string;
            item_id: string;
            workspace_id: string | null;
            agent_id: string | null;
            status: string | null;
            updated_at: string;
            payload_json: string;
          }>;
        for (const row of rows) {
          writeRun(row.launch_id, row.payload_json, {
            itemId: row.item_id,
            workspaceId: row.workspace_id,
            agentId: row.agent_id,
            status: row.status,
            updatedAt: row.updated_at,
          });
        }
      }

      for (const fileName of existingLaunchJsonFiles) {
        migratedJsonFiles.push(`launches/${fileName}`);
        const filePath = path.join(launchesDir, fileName);
        const raw = readJsonFile(filePath);
        if (!isRecord(raw)) continue;
        const launchId = typeof raw.launchId === "string" && raw.launchId
          ? raw.launchId
          : fileName.replace(/\.json$/, "");
        writeRun(launchId, JSON.stringify(raw), {});
      }

      // Preserve any orphan `launch_queued:<id>` entries whose run row wasn't yet created.
      for (const [launchId, payloadJson] of queuedInputByLaunch) {
        if (!seenLaunchIds.has(launchId)) {
          setMetaRow(v2Db, `launch_queued:${launchId}`, payloadJson, nowIso, schemaMetaKeys);
        }
      }

      // ---- 10. outbox_events -> outbox_events (filter out legacy state_bus rows) ---
      if (v1Db && tableExists(v1Db, "outbox_events")) {
        const rows = v1Db
          .prepare(
            `SELECT id, kind, dedupe_key, payload_json, status, attempts, last_error, next_attempt_at, created_at, updated_at
             FROM outbox_events
             WHERE kind != 'state_bus'`,
          )
          .all() as Array<{
            id: string;
            kind: string;
            dedupe_key: string | null;
            payload_json: string;
            status: string;
            attempts: number;
            last_error: string | null;
            next_attempt_at: number;
            created_at: string;
            updated_at: string;
          }>;
        const insertOutbox = v2Db.prepare(
          `INSERT OR REPLACE INTO outbox_events
             (id, kind, dedupe_key, payload_json, status, attempts, last_error, next_attempt_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const row of rows) {
          insertOutbox.run(
            row.id,
            row.kind,
            row.dedupe_key ?? null,
            row.payload_json,
            row.status || "pending",
            Number.isFinite(row.attempts) ? Math.trunc(row.attempts) : 0,
            row.last_error ?? null,
            Number.isFinite(row.next_attempt_at) ? Math.trunc(row.next_attempt_at) : 0,
            row.created_at || nowIso,
            row.updated_at || nowIso,
          );
          counts.outboxEvents += 1;
        }
      }

      // ---- 11. design-meta.json -> design_records (+ canonical entity_links) -------
      const designMetaPath = path.join(root, "design-meta.json");
      const designMetaRaw = readJsonFile(designMetaPath);
      if (existsSync(designMetaPath)) migratedJsonFiles.push("design-meta.json");
      if (isRecord(designMetaRaw)) {
        const insertDesign = v2Db.prepare(
          `INSERT OR REPLACE INTO design_records
             (id, design_key, slug, archived, dismissed_needs_you_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        );
        const hasProject = v2Db.prepare("SELECT 1 FROM projects WHERE id = ? LIMIT 1");
        const hasTask = v2Db.prepare("SELECT 1 FROM tasks WHERE id = ? LIMIT 1");
        const hasDesignProject = v2Db.prepare(
          "SELECT 1 FROM entity_links WHERE relation = 'design_project' AND from_id = ? LIMIT 1",
        );
        const hasDesignTask = v2Db.prepare(
          "SELECT 1 FROM entity_links WHERE relation = 'design_task' AND from_id = ? AND to_id = ? LIMIT 1",
        );
        const insertMetaLink = v2Db.prepare(
          `INSERT OR IGNORE INTO entity_links
             (id, relation, from_type, from_id, to_type, to_id, role, agent_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
        );
        for (const [id, value] of Object.entries(designMetaRaw)) {
          if (!isRecord(value)) continue;
          const parts = id.split("/");
          const valid = (parts.length === 1 && SEGMENT_RE.test(parts[0]!))
            || (parts.length === 2 && SEGMENT_RE.test(parts[0]!) && SEGMENT_RE.test(parts[1]!));
          if (!valid) continue;
          const designKey = parts[0]!;
          const slug = parts.length === 2 ? parts[1]! : null;
          const archived = typeof value.archived === "boolean" ? (value.archived ? 1 : 0) : null;
          const dismissedAt = typeof value.dismissedNeedsYouAt === "string" && value.dismissedNeedsYouAt.trim()
            ? value.dismissedNeedsYouAt.trim()
            : null;
          const updatedAt = typeof value.updatedAt === "string" && value.updatedAt ? value.updatedAt : nowIso;
          insertDesign.run(id, designKey, slug, archived, dismissedAt, updatedAt);
          counts.designRecords += 1;

          if (slug) {
            const designId = `${designKey}/${slug}`;
            const rawPoolId = typeof value.poolId === "string" ? value.poolId.trim().slice(0, 512) : "";
            if (rawPoolId && rawPoolId !== "__inbox__" && !hasDesignProject.get(designId) && hasProject.get(rawPoolId)) {
              const linkId = createHash("sha256").update(`design_project:${designId}:${rawPoolId}`).digest("hex").slice(0, 20);
              const res = insertMetaLink.run(
                `lnk-${linkId}`,
                "design_project",
                "design",
                designId,
                "project",
                rawPoolId,
                null,
                updatedAt,
                updatedAt,
              );
              if (Number(res.changes) > 0) counts.entityLinks += 1;
            }
            const rawNoteId = typeof value.noteId === "string" ? value.noteId.trim().slice(0, 160) : "";
            if (rawNoteId && !hasDesignTask.get(designId, rawNoteId) && hasTask.get(rawNoteId)) {
              const linkId = createHash("sha256").update(`design_task:${designId}:${rawNoteId}`).digest("hex").slice(0, 20);
              const res = insertMetaLink.run(
                `lnk-${linkId}`,
                "design_task",
                "design",
                designId,
                "task",
                rawNoteId,
                "primary",
                updatedAt,
                updatedAt,
              );
              if (Number(res.changes) > 0) counts.entityLinks += 1;
            }
          }
        }
      }

      // ---- 12. design-folders.json -> design_folders ------------------------------
      const designFoldersPath = path.join(root, "design-folders.json");
      const designFoldersRaw = readJsonFile(designFoldersPath);
      if (existsSync(designFoldersPath)) migratedJsonFiles.push("design-folders.json");
      if (isRecord(designFoldersRaw)) {
        const insertFolder = v2Db.prepare(
          `INSERT OR REPLACE INTO design_folders (folder_key, title, note, updated_at)
           VALUES (?, ?, ?, ?)`,
        );
        for (const [folderKey, value] of Object.entries(designFoldersRaw)) {
          if (!SEGMENT_RE.test(folderKey) || !isRecord(value)) continue;
          const title = typeof value.title === "string" && value.title.trim() ? value.title.trim().slice(0, 120) : null;
          const note = typeof value.note === "string" && value.note.trim() ? value.note.trim().slice(0, 2000) : null;
          const updatedAt = typeof value.updatedAt === "string" && value.updatedAt ? value.updatedAt : nowIso;
          insertFolder.run(folderKey, title, note, updatedAt);
          counts.designFolders += 1;
        }
      }

      // ---- 13. deferred-send.json (or state_documents('deferred_send')) -----------
      const deferredPath = path.join(root, "deferred-send.json");
      const deferredRaw = readJsonFile(deferredPath) ?? readStateDoc(v1Db, "deferred_send");
      if (existsSync(deferredPath)) migratedJsonFiles.push("deferred-send.json");
      if (isRecord(deferredRaw)) {
        const messages = Array.isArray(deferredRaw.messages) ? deferredRaw.messages : [];
        const migratedDeferredMsgIds = new Set<string>();
        const insertMsg = v2Db.prepare(
          `INSERT OR REPLACE INTO deferred_messages
             (ledger_key, message_id, agent_id, msg_key, group_key, state, not_before, created_at, payload_json)
           VALUES ('default', ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const msg of messages) {
          if (!isRecord(msg) || typeof msg.messageId !== "string" || typeof msg.agentId !== "string" || typeof msg.text !== "string" || typeof msg.createdAt !== "number") {
            continue;
          }
          const msgKey = typeof msg.key === "string" && msg.key ? msg.key : msg.messageId;
          const groupKey = typeof msg.group === "string" && msg.group ? msg.group : null;
          const state = typeof msg.held === "string" && msg.held
            ? "held"
            : typeof msg.sendingAt === "number"
              ? "sending"
              : "queued";
          const notBefore = typeof msg.notBefore === "number" && Number.isFinite(msg.notBefore)
            ? Math.trunc(msg.notBefore)
            : null;
          insertMsg.run(
            msg.messageId,
            msg.agentId,
            msgKey,
            groupKey,
            state,
            notBefore,
            Math.trunc(msg.createdAt),
            JSON.stringify(msg),
          );
          migratedDeferredMsgIds.add(msg.messageId);
        }
        counts.deferredMessages = migratedDeferredMsgIds.size;

        const receipts = Array.isArray(deferredRaw.receipts) ? deferredRaw.receipts : [];
        const insertDefReceipt = v2Db.prepare(
          `INSERT INTO deferred_receipts
             (ledger_key, message_id, agent_id, msg_key, group_key, state, at, payload_json)
           VALUES ('default', ?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const rec of receipts) {
          if (!isRecord(rec) || typeof rec.messageId !== "string" || typeof rec.agentId !== "string" || typeof rec.state !== "string" || typeof rec.at !== "number") {
            continue;
          }
          const msgKey = typeof rec.key === "string" ? rec.key : "";
          const groupKey = typeof rec.group === "string" && rec.group ? rec.group : null;
          insertDefReceipt.run(
            rec.messageId,
            rec.agentId,
            msgKey,
            groupKey,
            rec.state,
            Math.trunc(rec.at),
            JSON.stringify(rec),
          );
          counts.deferredReceipts += 1;
        }

        const sends = Array.isArray(deferredRaw.sends) ? deferredRaw.sends : [];
        const migratedOwnSendKeys = new Set<string>();
        const insertOwnSend = v2Db.prepare(
          `INSERT OR REPLACE INTO deferred_own_sends (ledger_key, agent_id, message_id, recorded_at)
           VALUES ('default', ?, ?, ?)`,
        );
        for (const send of sends) {
          if (!isRecord(send) || typeof send.agentId !== "string" || typeof send.messageId !== "string" || typeof send.recordedAt !== "number") {
            continue;
          }
          insertOwnSend.run(send.agentId, send.messageId, Math.trunc(send.recordedAt));
          migratedOwnSendKeys.add(`${send.agentId}\0${send.messageId}`);
        }
        counts.deferredOwnSends = migratedOwnSendKeys.size;
      }

      // ---- 14. exports.json -> published_exports ----------------------------------
      const exportsPath = path.join(root, "exports.json");
      const exportsRaw = readJsonFile(exportsPath);
      if (existsSync(exportsPath)) migratedJsonFiles.push("exports.json");
      const exportRows = Array.isArray(exportsRaw)
        ? exportsRaw
        : isRecord(exportsRaw) && Array.isArray(exportsRaw.exports)
          ? exportsRaw.exports
          : [];
      if (exportRows.length > 0) {
        const migratedExportIds = new Set<string>();
        const insertExport = v2Db.prepare(
          `INSERT OR REPLACE INTO published_exports
             (id, share_id, scope, status, design_key, design_slug, dir, created_at, updated_at, payload_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const rec of exportRows) {
          if (
            !isRecord(rec)
            || typeof rec.id !== "string" || !rec.id
            || typeof rec.shareId !== "string" || !rec.shareId
            || typeof rec.scope !== "string" || !rec.scope
            || typeof rec.status !== "string" || !rec.status
            || typeof rec.dir !== "string" || !rec.dir
          ) continue;
          const designKey = typeof rec.designKey === "string" && rec.designKey ? rec.designKey : null;
          const designSlug = typeof rec.designSlug === "string" && rec.designSlug ? rec.designSlug : null;
          const createdAt = typeof rec.createdAt === "string" && rec.createdAt ? rec.createdAt : nowIso;
          const updatedAt = typeof rec.snapshotAt === "string" && rec.snapshotAt ? rec.snapshotAt : createdAt;
          insertExport.run(
            rec.id,
            rec.shareId,
            rec.scope,
            rec.status,
            designKey,
            designSlug,
            rec.dir,
            createdAt,
            updatedAt,
            JSON.stringify(rec),
          );
          migratedExportIds.add(rec.id);
        }
        counts.publishedExports = migratedExportIds.size;
      }

      // ---- 15. Scalar configs -> schema_meta --------------------------------------
      const shareConfigPath = path.join(root, "share-config.json");
      const shareConfigRaw = readJsonFile(shareConfigPath);
      if (existsSync(shareConfigPath)) migratedJsonFiles.push("share-config.json");
      if (isRecord(shareConfigRaw)) {
        setMetaRow(v2Db, "share_config", JSON.stringify(shareConfigRaw), nowIso, schemaMetaKeys);
      }

      const reportServerPath = path.join(root, "report-server.json");
      const reportServerRaw = readJsonFile(reportServerPath);
      if (existsSync(reportServerPath)) migratedJsonFiles.push("report-server.json");
      if (isRecord(reportServerRaw)) {
        setMetaRow(v2Db, "report_server_state", JSON.stringify(reportServerRaw), nowIso, schemaMetaKeys);
      }

      const workflowsPath = path.join(root, "workflows.json");
      const workflowsRaw = readJsonFile(workflowsPath);
      if (existsSync(workflowsPath)) migratedJsonFiles.push("workflows.json");
      if (isRecord(workflowsRaw)) {
        const { revision, ...patch } = workflowsRaw;
        const wfRevision = typeof revision === "number" && Number.isInteger(revision) && revision >= 0 ? revision : 0;
        setMetaRow(v2Db, "workflow_config_patch", JSON.stringify(patch), nowIso, schemaMetaKeys);
        setMetaRow(v2Db, "workflows_revision", String(wfRevision), nowIso, schemaMetaKeys);
      }

      const i18nPath = path.join(root, "i18n-state.json");
      const i18nRaw = readJsonFile(i18nPath);
      if (existsSync(i18nPath)) migratedJsonFiles.push("i18n-state.json");
      if (isRecord(i18nRaw)) {
        setMetaRow(v2Db, "i18n_state", JSON.stringify(i18nRaw), nowIso, schemaMetaKeys);
      }

      v2Db.exec("COMMIT");
    } catch (error) {
      try {
        v2Db.exec("ROLLBACK");
      } catch {
        /* ignore rollback failure */
      }
      throw error;
    }

    // Set PRAGMA user_version = 2 outside transaction.
    v2Db.exec(`PRAGMA user_version = ${SQLITE_SCHEMA_VERSION};`);

    // ---- Step 3: Verify counts, user_version, integrity_check, foreign_key_check
    const countOf = (table: string): number =>
      Number((v2Db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number }).c);

    const assertions: Array<[string, number, number]> = [
      ["boards", countOf("boards"), counts.boards],
      ["tasks", countOf("tasks"), counts.tasks],
      ["tasks_fts", countOf("tasks_fts"), counts.tasksFts],
      ["task_history", countOf("task_history"), counts.taskHistory],
      ["idempotency_receipts", countOf("idempotency_receipts"), counts.idempotencyReceipts],
      ["projects", countOf("projects"), counts.projects],
      ["saved_filters", countOf("saved_filters"), counts.savedFilters],
      ["prompts", countOf("prompts"), counts.prompts],
      ["entity_links", countOf("entity_links"), counts.entityLinks],
      ["workspaces", countOf("workspaces"), counts.workspaces],
      ["workspace_events", countOf("workspace_events"), counts.workspaceEvents],
      ["execution_runs", countOf("execution_runs"), counts.executionRuns],
      ["outbox_events", countOf("outbox_events"), counts.outboxEvents],
      ["design_records", countOf("design_records"), counts.designRecords],
      ["design_folders", countOf("design_folders"), counts.designFolders],
      ["deferred_messages", countOf("deferred_messages"), counts.deferredMessages],
      ["deferred_receipts", countOf("deferred_receipts"), counts.deferredReceipts],
      ["deferred_own_sends", countOf("deferred_own_sends"), counts.deferredOwnSends],
      ["published_exports", countOf("published_exports"), counts.publishedExports],
    ];
    for (const [table, actual, expected] of assertions) {
      if (actual !== expected) {
        throw new Error(`Migration verification failed for table "${table}": actual=${actual}, expected=${expected}`);
      }
    }

    const userVersion = Number((v2Db.prepare("PRAGMA user_version").get() as { user_version?: number })?.user_version ?? 0);
    if (userVersion !== SQLITE_SCHEMA_VERSION) {
      throw new Error(`Migration verification failed: user_version=${userVersion}, expected=${SQLITE_SCHEMA_VERSION}`);
    }
    const integrityRow = v2Db.prepare("PRAGMA integrity_check").get() as { integrity_check?: string } | undefined;
    const integrityOk = integrityRow?.integrity_check === "ok";
    if (!integrityOk) {
      throw new Error(`Migration integrity_check failed: ${JSON.stringify(integrityRow)}`);
    }
    const fkRows = v2Db.prepare("PRAGMA foreign_key_check").all();
    if (fkRows.length > 0) {
      throw new Error(`Migration foreign_key_check failed with ${fkRows.length} violation(s): ${JSON.stringify(fkRows.slice(0, 5))}`);
    }

    if (!dryRun) {
      v2Db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    }

    counts.schemaMetaKeys = [...schemaMetaKeys].sort();

    // Close DB handles before atomic swap.
    v1Db?.close();
    v2Db.close();

    // ---- Step 4: Atomic replace + move legacy JSON files into backupDir ---------
    if (!dryRun) {
      // Remove stale WAL/SHM sidecars for both tmp and target DB before renaming.
      for (const sidecar of [`${tmpDbPath}-wal`, `${tmpDbPath}-shm`, `${dbPath}-wal`, `${dbPath}-shm`]) {
        rmSync(sidecar, { force: true });
      }
      renameSync(tmpDbPath, dbPath);

      // Move migrated legacy JSON files (including launches/*.json and companion .lock files) out of root;
      // backupDir already holds full copies.
      for (const fileName of migratedJsonFiles) {
        const src = path.join(root, fileName);
        if (existsSync(src)) {
          const dest = path.join(backupDir!, fileName);
          if (!existsSync(dest)) {
            mkdirSync(path.dirname(dest), { recursive: true });
            renameSync(src, dest);
          } else {
            rmSync(src, { force: true });
          }
        }
        rmSync(`${src}.lock`, { force: true });
      }
    }

    return {
      root,
      dbPath,
      dryRun,
      alreadyV2: false,
      backupDir,
      migratedJsonFiles,
      counts,
      verified: {
        userVersion,
        integrityOk,
        foreignKeyErrors: fkRows.length,
      },
    };
  } catch (error) {
    try {
      v1Db?.close();
    } catch {
      /* ignore */
    }
    try {
      v2Db.close();
    } catch {
      /* ignore */
    }
    if (!dryRun) {
      for (const suffix of ["", "-wal", "-shm"]) {
        rmSync(`${tmpDbPath}${suffix}`, { force: true });
      }
    }
    throw error;
  }
}

function parseCliArgs(argv: readonly string[]): { root?: string; dryRun: boolean; help: boolean } {
  let root: string | undefined;
  let dryRun = false;
  let help = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--root") {
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        throw new Error("--root requires a directory path");
      }
      root = next;
      i += 1;
    } else if (arg?.startsWith("--root=")) {
      root = arg.slice("--root=".length);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { root, dryRun, help };
}

async function main(): Promise<void> {
  const parsed = parseCliArgs(process.argv.slice(2));
  if (parsed.help) {
    console.log("Usage: node scripts/migrate-v1-to-v2.ts [--root <dir>] [--dry-run]");
    return;
  }
  const report = await migrateV1ToV2({ root: parsed.root, dryRun: parsed.dryRun });
  console.log(JSON.stringify(report, null, 2));
}

const isEntrypoint = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1]!)).href;
if (isEntrypoint) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
