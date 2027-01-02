import { existsSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import {
  isRawInternalId,
  resolveSpaceDisplayTitle,
  sanitizeDisplayTitle,
  shortEntityTag,
} from "../../shared/display-labels";
import {
  exportRecordSchema,
  type ExportRecord,
  type ReportExportRequest,
  type ReportLaunch,
  type ReportSpacePage,
} from "../../shared/report-schema";
import { INBOX_PROJECT_ID, type BoardItem, type BoardSnapshot } from "../../shared/schema";
import { t } from "../../shared/text";
import {
  enqueueUnifiedDbWrite,
  openUnifiedDb,
  unifiedDbPath,
  withUnifiedTx,
} from "../unified-db";
import {
  cleanEntityName,
  exportsDirectory,
  reportRoot,
  type BuildExportDeps,
  type ExportBoardData,
  type ExportRecordOptions,
} from "./types";

const projectRowSchema = z.looseObject({
  projectId: z.string(),
  customName: z.string().nullable().optional(),
  displayName: z.string().nullable().optional(),
});

interface LaunchQueryRow {
  launchId: string;
  projectId?: string;
  itemId?: string;
  workspaceId?: string;
  spaceId?: string;
  agentId?: string;
  pageId?: string;
  defId?: string;
  workflowStage?: string;
  stage?: string;
  status?: string;
  archivedAt?: string;
  title?: string;
  createdAt?: string;
}

interface TaskSqlRow {
  id: string;
  board_id: string;
  kind: string;
  title: string;
  body: string;
  status: string;
  work_type: string;
  priority: string;
  pinned: number;
  due: string | null;
  pool_id: string | null;
  repo_id: string | null;
  parent_id: string | null;
  tags_json: string;
  locked_fields_json: string;
  last_actor: string | null;
  origin: string | null;
  auto_summary: string | null;
  snapshot_json: string | null;
  last_auto_transition_json: string | null;
  reconcile_cursor_json: string | null;
  source_json: string | null;
  history_count: number;
  revision: number;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
  deleted_at: string | null;
}

function safeParseJson<T>(raw: string | null | undefined): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function rowToBoardItem(row: TaskSqlRow): BoardItem {
  const tags = safeParseJson<string[]>(row.tags_json);
  const lockedFields = safeParseJson<BoardItem["lockedFields"]>(row.locked_fields_json);
  const source = safeParseJson<BoardItem["source"]>(row.source_json);
  const snapshot = safeParseJson<BoardItem["snapshot"]>(row.snapshot_json);
  const lastAutoTransition = safeParseJson<BoardItem["lastAutoTransition"]>(row.last_auto_transition_json);
  const reconcileCursor = safeParseJson<BoardItem["reconcileCursor"]>(row.reconcile_cursor_json);
  return {
    id: row.id,
    projectId: row.board_id,
    kind: "task",
    title: row.title,
    body: row.body,
    status: row.status as BoardItem["status"],
    workType: row.work_type as BoardItem["workType"],
    priority: row.priority as BoardItem["priority"],
    pinned: row.pinned === 1,
    due: row.due,
    tags: Array.isArray(tags) ? tags : [],
    parentId: row.parent_id,
    poolId: row.pool_id,
    repoId: row.repo_id,
    completedAt: row.completed_at,
    revision: row.revision,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at,
    ...(source !== null ? { source } : { source: null }),
    ...(Array.isArray(lockedFields) && lockedFields.length > 0 ? { lockedFields } : {}),
    ...(row.last_actor ? { lastActor: row.last_actor as BoardItem["lastActor"] } : {}),
    ...(row.origin ? { origin: row.origin as BoardItem["origin"] } : {}),
    ...(row.auto_summary ? { autoSummary: row.auto_summary } : {}),
    ...(snapshot !== null ? { snapshot } : {}),
    ...(lastAutoTransition !== null ? { lastAutoTransition } : {}),
    ...(reconcileCursor !== null ? { reconcileCursor } : {}),
    ...(row.history_count > 0 ? { historyCount: row.history_count } : {}),
  };
}

function readAllTaskTitlesFromDb(db: DatabaseSync): Map<string, string> {
  const titles = new Map<string, string>();
  const rows = db.prepare("SELECT id, title FROM tasks").all() as Array<{ id: string; title: string }>;
  for (const row of rows) {
    if (row.id && row.title) titles.set(row.id, row.title);
  }
  return titles;
}

export async function loadTaskTitlesByIds(
  root: string,
  ids: ReadonlySet<string>,
  deps: BuildExportDeps,
  request: ReportExportRequest,
): Promise<Map<string, string>> {
  const titles = new Map<string, string>();
  if (ids.size === 0) return titles;
  if (deps.loadBoard) {
    const data = await Promise.resolve(deps.loadBoard(request)).catch(() => null);
    if (data) {
      for (const board of data.boards) {
        for (const item of board.items) {
          if (!ids.has(item.id)) continue;
          const clean = sanitizeDisplayTitle(item.title, { allowPlaceholder: true, maxLength: 200 });
          if (clean) titles.set(item.id, clean);
        }
      }
    }
    return titles;
  }
  const resolved = path.resolve(root);
  if (!existsSync(unifiedDbPath(resolved))) return titles;
  try {
    const db = openUnifiedDb(resolved);
    const idList = [...ids];
    const CHUNK = 500;
    for (let i = 0; i < idList.length; i += CHUNK) {
      const slice = idList.slice(i, i + CHUNK);
      const placeholders = slice.map(() => "?").join(", ");
      const rows = db
        .prepare(`SELECT id, title FROM tasks WHERE id IN (${placeholders})`)
        .all(...slice) as Array<{ id: string; title: string }>;
      for (const row of rows) {
        const clean = sanitizeDisplayTitle(row.title, { allowPlaceholder: true, maxLength: 200 });
        if (clean) titles.set(row.id, clean);
      }
    }
  } catch {
    /* omit task titles if database cannot be queried */
  }
  return titles;
}

/** Reads Paseo daemon's external `projects/projects.json` for repository display names. */
async function loadProjectNames(root: string): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  const paseo = path.resolve(root, "..", "..");
  const raw = await readFile(path.join(paseo, "projects", "projects.json"), "utf8").catch(() => null);
  if (!raw) return names;
  try {
    const parsed: unknown = JSON.parse(raw);
    const rows = z.array(projectRowSchema).safeParse(parsed);
    if (!rows.success) return names;
    for (const row of rows.data) {
      const name = cleanEntityName(row.customName ?? row.displayName);
      if (name) names.set(row.projectId, name);
    }
  } catch { /* a missing or edited project list only omits names */ }
  return names;
}

/** Loads logical project/pool display names directly from SQLite `projects`. */
export async function loadPoolNames(root: string): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  const resolved = path.resolve(root);
  if (!existsSync(unifiedDbPath(resolved))) return names;
  try {
    const db = openUnifiedDb(resolved);
    const rows = db.prepare("SELECT id, name FROM projects").all() as Array<{ id: string; name: string }>;
    for (const row of rows) {
      const name = cleanEntityName(row.name);
      if (row.id && name) names.set(row.id, name);
    }
  } catch {
    /* a missing or unreadable database only omits pool names */
  }
  return names;
}

/** Queries boards and tasks directly from SQLite WAL v2 (`boards` + `tasks`). */
export async function defaultLoadBoard(root: string): Promise<ExportBoardData> {
  const resolved = path.resolve(root);
  const names = await loadProjectNames(resolved);
  if (!names.has(INBOX_PROJECT_ID)) names.set(INBOX_PROJECT_ID, t("board.inbox"));
  if (!existsSync(unifiedDbPath(resolved))) {
    return {
      boards: [],
      projects: [...names].map(([id, name]) => ({ id, name })),
    };
  }
  const db = openUnifiedDb(resolved);
  const boardRows = db
    .prepare("SELECT project_id, revision FROM boards ORDER BY project_id ASC")
    .all() as Array<{ project_id: string; revision: number }>;
  const taskRows = db
    .prepare(
      `SELECT id, board_id, kind, title, body, status, work_type, priority, pinned,
              due, pool_id, repo_id, parent_id, tags_json, locked_fields_json, last_actor,
              origin, auto_summary, snapshot_json, last_auto_transition_json,
              reconcile_cursor_json, source_json, history_count, revision,
              created_at, updated_at, completed_at, deleted_at
       FROM tasks
       ORDER BY board_id ASC, position ASC`,
    )
    .all() as unknown as TaskSqlRow[];

  const itemsByBoard = new Map<string, BoardItem[]>();
  for (const row of taskRows) {
    let list = itemsByBoard.get(row.board_id);
    if (!list) {
      list = [];
      itemsByBoard.set(row.board_id, list);
    }
    list.push(rowToBoardItem(row));
  }

  const boards: BoardSnapshot[] = boardRows.map(row => ({
    projectId: row.project_id,
    revision: row.revision,
    items: itemsByBoard.get(row.project_id) ?? [],
  }));
  return {
    boards,
    projects: [...names].map(([id, name]) => ({ id, name })),
  };
}

function readExecutionRunsFromDb(db: DatabaseSync): LaunchQueryRow[] {
  const rows = db
    .prepare(
      `SELECT launch_id, item_id, workspace_id, space_id, agent_id, repo_id, stage,
              workflow_stage, archived_at, payload_json, created_at, updated_at
       FROM execution_runs
       ORDER BY updated_at DESC, launch_id DESC
       LIMIT 200`,
    )
    .all() as Array<{
      launch_id: string;
      item_id: string;
      workspace_id: string | null;
      space_id: string | null;
      agent_id: string | null;
      repo_id: string | null;
      stage: string;
      workflow_stage: string | null;
      archived_at: string | null;
      payload_json: string;
      created_at: string;
      updated_at: string;
    }>;

  // Keep the 200 most recently updated runs, then iterate in stable launchId order.
  rows.sort((a, b) => a.launch_id.localeCompare(b.launch_id));
  const launches: LaunchQueryRow[] = [];
  for (const row of rows) {
    const payload = safeParseJson<Record<string, unknown>>(row.payload_json) ?? {};
    const projectId = asNonEmptyString(row.repo_id) ?? asNonEmptyString(payload.projectId);
    const itemId = asNonEmptyString(row.item_id) ?? asNonEmptyString(payload.itemId);
    const workspaceId = asNonEmptyString(row.workspace_id) ?? asNonEmptyString(payload.workspaceId);
    const spaceId = asNonEmptyString(row.space_id) ?? asNonEmptyString(payload.spaceId);
    const agentId = asNonEmptyString(row.agent_id) ?? asNonEmptyString(payload.agentId);
    const pageId = asNonEmptyString(payload.pageId);
    const defId = asNonEmptyString(payload.defId);
    const workflowStage = asNonEmptyString(row.workflow_stage) ?? asNonEmptyString(payload.workflowStage);
    const stage = asNonEmptyString(row.stage) ?? asNonEmptyString(payload.stage);
    const status = asNonEmptyString(payload.status);
    const archivedAt = asNonEmptyString(row.archived_at) ?? asNonEmptyString(payload.archivedAt);
    const title = asNonEmptyString(payload.title);
    const createdAt = asNonEmptyString(payload.createdAt) ?? asNonEmptyString(payload.at) ?? asNonEmptyString(row.created_at);
    launches.push({
      launchId: row.launch_id,
      ...(projectId ? { projectId } : {}),
      ...(itemId ? { itemId } : {}),
      ...(workspaceId ? { workspaceId } : {}),
      ...(spaceId ? { spaceId } : {}),
      ...(agentId ? { agentId } : {}),
      ...(pageId ? { pageId } : {}),
      ...(defId ? { defId } : {}),
      ...(workflowStage ? { workflowStage } : {}),
      ...(stage ? { stage } : {}),
      ...(status ? { status } : {}),
      ...(archivedAt ? { archivedAt } : {}),
      ...(title ? { title } : {}),
      ...(createdAt ? { createdAt } : {}),
    });
  }
  return launches;
}

/** Loads Space pages directly from SQLite `workspaces`, `execution_runs`, and `tasks`. */
export async function defaultLoadSpacePages(root: string, knownItemTitles?: ReadonlyMap<string, string>): Promise<ReportSpacePage[]> {
  const resolved = path.resolve(root);
  if (!existsSync(unifiedDbPath(resolved))) return [];
  let db: DatabaseSync;
  try {
    db = openUnifiedDb(resolved);
  } catch {
    return [];
  }

  const workspaceRows = db
    .prepare(
      `SELECT workspace_id, space_key, title, state, payload_json, updated_at
       FROM workspaces
       ORDER BY updated_at ASC, COALESCE(space_key, workspace_id) ASC`,
    )
    .all() as Array<{
      workspace_id: string;
      space_key: string | null;
      title: string | null;
      state: string;
      payload_json: string | null;
      updated_at: string;
    }>;
  if (workspaceRows.length === 0) return [];

  const launches = readExecutionRunsFromDb(db);
  const itemTitles = knownItemTitles ? new Map<string, string>(knownItemTitles) : readAllTaskTitlesFromDb(db);

  const pages: ReportSpacePage[] = [];
  for (const row of workspaceRows) {
    const payload = safeParseJson<Record<string, unknown>>(row.payload_json) ?? {};
    const spaceId = asNonEmptyString(row.workspace_id) ?? asNonEmptyString(row.space_key);
    if (!spaceId) continue;
    const spacePages = launches
      .filter(launch => launch.workspaceId === spaceId || launch.spaceId === spaceId)
      .sort((a, b) => (a.createdAt ?? "").localeCompare(b.createdAt ?? "") || a.launchId.localeCompare(b.launchId));
    if (spacePages.length === 0) continue;

    const linkedTaskTitles = spacePages
      .map(launch => (launch.itemId ? itemTitles.get(launch.itemId) : undefined))
      .filter((value): value is string => Boolean(value));
    const wsTitle = asNonEmptyString(row.title) ?? asNonEmptyString(payload.title);
    const storedKey = asNonEmptyString(row.space_key) ?? asNonEmptyString(payload.key);
    const state = asNonEmptyString(row.state) ?? asNonEmptyString(payload.state) ?? "active";
    const spaceTitle = resolveSpaceDisplayTitle({
      wsTitle,
      storedTitle: storedKey,
      taskTitles: linkedTaskTitles,
      archived: state === "archived" || state === "closed",
      formatMultiTask: (firstTitle, count) => t("boot.spaceMultiTaskTitle", { title: firstTitle, count }),
      untitledFallback: t("boot.spaceUntitled"),
      archivedFallback: t("boot.spaceArchivedUntitled"),
    });
    for (const launch of spacePages) {
      const pageId = launch.pageId ?? launch.agentId ?? launch.launchId;
      const title =
        sanitizeDisplayTitle(launch.itemId ? itemTitles.get(launch.itemId) : undefined, { allowPlaceholder: true })
        ?? sanitizeDisplayTitle(launch.title, { allowPlaceholder: true })
        ?? sanitizeDisplayTitle(launch.workflowStage, { allowPlaceholder: true })
        ?? sanitizeDisplayTitle(launch.defId, { allowPlaceholder: true })
        ?? (isRawInternalId(launch.launchId)
          ? `${t("launchStatus.sessionFallback")} ${shortEntityTag(launch.launchId)}`
          : sanitizeDisplayTitle(launch.launchId, { allowPlaceholder: true }) ?? t("launchStatus.sessionFallback"));
      const stage = launch.workflowStage ?? launch.stage;
      const status = launch.archivedAt ? "archived" : launch.stage;
      pages.push({
        spaceId,
        spaceTitle,
        pageId,
        title,
        ...(stage ? { stage } : {}),
        ...(status ? { status } : {}),
      });
    }
  }
  return pages;
}

/** Loads recent execution runs directly from SQLite `execution_runs` and `tasks`. */
export async function defaultLoadLaunches(root: string, knownItemTitles?: ReadonlyMap<string, string>): Promise<ReportLaunch[]> {
  const resolved = path.resolve(root);
  if (!existsSync(unifiedDbPath(resolved))) return [];
  let db: DatabaseSync;
  try {
    db = openUnifiedDb(resolved);
  } catch {
    return [];
  }
  const runs = readExecutionRunsFromDb(db);
  const itemTitles = knownItemTitles ? new Map<string, string>(knownItemTitles) : readAllTaskTitlesFromDb(db);

  return runs.map(run => {
    const status = run.archivedAt ? "archived" : (run.status ?? run.stage);
    const linkedTitle = run.itemId ? sanitizeDisplayTitle(itemTitles.get(run.itemId), { allowPlaceholder: true, maxLength: 120 }) : null;
    const runTitle = sanitizeDisplayTitle(run.title, { allowPlaceholder: true, maxLength: 120 });
    const workflowStage = sanitizeDisplayTitle(run.workflowStage, { allowPlaceholder: true, maxLength: 120 })
      ?? sanitizeDisplayTitle(run.defId, { allowPlaceholder: true, maxLength: 120 });
    const stage = linkedTitle ?? runTitle ?? workflowStage ?? (run.stage && run.stage !== status ? sanitizeDisplayTitle(run.stage, { allowPlaceholder: true, maxLength: 120 }) : null);
    return {
      launchId: run.launchId,
      ...(run.projectId ? { projectId: run.projectId } : {}),
      ...(run.itemId ? { itemId: run.itemId } : {}),
      ...(stage ? { stage } : {}),
      ...(status ? { status } : {}),
      ...(run.createdAt ? { createdAt: run.createdAt } : {}),
    };
  });
}

// ---- Export record ledger (SQLite `published_exports`) ----------------------------

export function recordRoot(options: ExportRecordOptions = {}): string {
  return path.resolve(options.root ?? reportRoot(options.env));
}

function parseStoredExportRecord(payloadJson: string): ExportRecord | null {
  try {
    const checked = exportRecordSchema.safeParse(JSON.parse(payloadJson));
    return checked.success ? checked.data : null;
  } catch {
    return null;
  }
}

function upsertExportRow(db: DatabaseSync, record: ExportRecord, updatedAt: string): void {
  db.prepare(
    `INSERT INTO published_exports
       (id, share_id, scope, status, design_key, design_slug, dir, created_at, updated_at, payload_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       share_id = excluded.share_id,
       scope = excluded.scope,
       status = excluded.status,
       design_key = excluded.design_key,
       design_slug = excluded.design_slug,
       dir = excluded.dir,
       created_at = excluded.created_at,
       updated_at = excluded.updated_at,
       payload_json = excluded.payload_json`,
  ).run(
    record.id,
    record.shareId,
    record.scope,
    record.status,
    record.designKey ?? null,
    record.designSlug ?? null,
    record.dir,
    record.createdAt,
    updatedAt,
    JSON.stringify(record),
  );
}

export async function listExportRecords(options: ExportRecordOptions = {}): Promise<ExportRecord[]> {
  const root = recordRoot(options);
  if (!existsSync(unifiedDbPath(root))) return [];
  const db = openUnifiedDb(root);
  const rows = db
    .prepare("SELECT payload_json FROM published_exports ORDER BY created_at ASC, rowid ASC")
    .all() as Array<{ payload_json: string }>;
  const out: ExportRecord[] = [];
  for (const row of rows) {
    const parsed = parseStoredExportRecord(row.payload_json);
    if (parsed) out.push(parsed);
  }
  return out;
}

export async function getExportRecord(id: string, options: ExportRecordOptions = {}): Promise<ExportRecord | null> {
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(id)) return null;
  const root = recordRoot(options);
  if (!existsSync(unifiedDbPath(root))) return null;
  const db = openUnifiedDb(root);
  const row = db
    .prepare("SELECT payload_json FROM published_exports WHERE id = ?")
    .get(id) as { payload_json: string } | undefined;
  return row ? parseStoredExportRecord(row.payload_json) : null;
}

export async function upsertExportRecord(record: ExportRecord, options: ExportRecordOptions = {}): Promise<ExportRecord> {
  const root = recordRoot(options);
  const checked = exportRecordSchema.parse(record);
  const dbPath = unifiedDbPath(root);
  return enqueueUnifiedDbWrite(dbPath, async () => {
    const db = openUnifiedDb(root);
    return withUnifiedTx(db, () => {
      upsertExportRow(db, checked, new Date().toISOString());
      return checked;
    });
  });
}

export async function updateExportRecord(
  id: string,
  patch: Partial<Omit<ExportRecord, "id">>,
  options: ExportRecordOptions = {},
): Promise<ExportRecord | null> {
  const root = recordRoot(options);
  const dbPath = unifiedDbPath(root);
  if (!existsSync(dbPath)) return null;
  return enqueueUnifiedDbWrite(dbPath, async () => {
    const db = openUnifiedDb(root);
    return withUnifiedTx(db, () => {
      const row = db
        .prepare("SELECT payload_json FROM published_exports WHERE id = ?")
        .get(id) as { payload_json: string } | undefined;
      if (!row) return null;
      const existing = parseStoredExportRecord(row.payload_json);
      if (!existing) return null;
      const updated = exportRecordSchema.parse({ ...existing, ...patch, id });
      upsertExportRow(db, updated, new Date().toISOString());
      return updated;
    });
  });
}

/**
 * Whether an existing export record represents the same design as `(designKey, designSlug)`.
 * Exact keys always match; when either side lacks an explicit library key (legacy records or
 * slug-fallback keys), same slug matches so duplicates consolidate cleanly without colliding
 * two distinct explicit `note-*` / `ws-*` libraries that share a slug.
 */
export function isSameDesignShare(record: ExportRecord, designKey: string, designSlug: string): boolean {
  if (record.scope !== "design") return false;
  if (record.designSlug !== designSlug) return false;
  const recKey = record.designKey?.trim();
  if (!recKey || recKey === designSlug || designKey === designSlug) return true;
  return recKey === designKey;
}

function isInsideExportsDir(root: string, targetDir: string): boolean {
  const base = path.resolve(exportsDirectory(root));
  const resolved = path.resolve(targetDir);
  const rel = path.relative(base, resolved);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

export async function removeObsoleteExportDirs(root: string, dirs: readonly string[], keepDir?: string): Promise<void> {
  const keep = keepDir ? path.resolve(keepDir) : null;
  for (const dir of new Set(dirs.map(item => path.resolve(item)))) {
    if (keep && dir === keep) continue;
    if (!isInsideExportsDir(root, dir)) continue;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function activateExportRecord(
  root: string,
  id: string,
  patch: Partial<Omit<ExportRecord, "id">>,
  supersede?: { designKey: string; designSlug: string },
): Promise<{ record: ExportRecord | null; replacedDirs: string[] }> {
  const resolved = path.resolve(root);
  const dbPath = unifiedDbPath(resolved);
  if (!existsSync(dbPath)) return { record: null, replacedDirs: [] };
  return enqueueUnifiedDbWrite(dbPath, async () => {
    const db = openUnifiedDb(resolved);
    return withUnifiedTx(db, () => {
      const row = db
        .prepare("SELECT payload_json FROM published_exports WHERE id = ?")
        .get(id) as { payload_json: string } | undefined;
      if (!row) return { record: null, replacedDirs: [] };
      const existing = parseStoredExportRecord(row.payload_json);
      if (!existing) return { record: null, replacedDirs: [] };
      const updated = exportRecordSchema.parse({ ...existing, ...patch, id });
      upsertExportRow(db, updated, new Date().toISOString());

      const replacedDirs: string[] = [];
      if (supersede) {
        const candidates = db
          .prepare(
            `SELECT id, dir, payload_json
             FROM published_exports
             WHERE status = 'serving' AND scope = 'design' AND design_slug = ? AND id != ?`,
          )
          .all(supersede.designSlug, id) as Array<{ id: string; dir: string; payload_json: string }>;
        const del = db.prepare("DELETE FROM published_exports WHERE id = ?");
        for (const candidate of candidates) {
          const parsed = parseStoredExportRecord(candidate.payload_json);
          if (parsed && isSameDesignShare(parsed, supersede.designKey, supersede.designSlug)) {
            replacedDirs.push(parsed.dir);
            del.run(candidate.id);
          }
        }
      }
      return { record: updated, replacedDirs };
    });
  });
}
