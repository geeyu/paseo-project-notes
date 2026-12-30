import { chmodSync, copyFileSync, existsSync, rmSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import {
  extractDesignAuthorityTarget,
  isDuplicateLinkedDesignRef,
  sanitizeTaskSnapshot,
  stripFileLineSuffix,
  type LinkedDesignIdentity,
} from "../../shared/authority-refs";
import { parseDesignRef } from "../../shared/links";
import { INBOX_PROJECT_ID } from "../../shared/schema";
import {
  UNIFIED_BUSY_TIMEOUT_MS,
  acquireUnifiedDb,
  enqueueUnifiedDbWrite,
  isInUnifiedTx,
  releaseUnifiedDb,
  unifiedDbPath,
  withUnifiedTx,
} from "../unified-db";
import { fastBoardToken, isBusyError } from "./schema";

const NO_REPO_ID = "__no_repo__";
const MAX_PARENT_DEPTH = 16;
const MAX_SAMPLE_CHANGES = 50;

const WEB_URL_RE = /^https?:\/\/[^\s]+$/i;
const KNOWLEDGE_URI_RE = /^(?:viking:\/\/|openviking:)[^\s]+$/i;
// Match dot-prefixed temp/cache dirs or explicit scratch/system-tmp paths without catching legit `docs/cache/*.md`.
const SCRATCH_OR_TEMP_PATH_RE =
  /(?:^|\/)(?:scratch|\.scratch|\.tmp|\.temp|__tmp__|\.cache)(?:\/|$)|^(?:\/(?:private\/|var\/)?(?:tmp|temp)|(?:tmp|temp))(?:\/|$)/i;

export type PoolBackfillSource =
  | "parent"
  | "space"
  | "repo-unique-single"
  | "repo-unique";

export interface LegacyCleanupOptions {
  /** Preview planned changes without mutating SQLite or writing backups (default `false`; CLI defaults to `true`). */
  dryRun?: boolean;
  /** Create a WAL-safe `boards.sqlite.bak-<timestamp>` snapshot before mutating (default `true`). */
  backup?: boolean;
}

export interface LegacyCleanupChangeSample {
  taskId: string;
  boardId: string;
  title: string;
  strippedRefs?: string[];
  poolIdFrom?: string | null;
  poolIdTo?: string | null;
  poolSource?: PoolBackfillSource;
  repoIdFrom?: string | null;
  repoIdTo?: string | null;
}

export interface LegacyCleanupReport {
  dryRun: boolean;
  dbPath: string;
  backupPath: string | null;
  scannedTasks: number;
  changedTasksCount: number;
  snapshotCleanedCount: number;
  strippedRefsCount: number;
  poolBackfilledCount: number;
  repoBackfilledCount: number;
  affectedBoards: string[];
  sampleChanges: LegacyCleanupChangeSample[];
}

interface CleanupTaskRow {
  id: string;
  board_id: string;
  title: string;
  pool_id: string | null;
  repo_id: string | null;
  parent_id: string | null;
  locked_fields_json: string;
  snapshot_json: string | null;
  deleted_at: string | null;
}

interface EntityLinkEdgeRow {
  relation: string;
  from_type: string;
  from_id: string;
  to_type: string;
  to_id: string;
}

interface DesignRecordNoteRow {
  design_key: string;
  slug: string;
  note_id: string;
}

interface WorkspacePoolRow {
  workspace_id: string;
  pool_id: string | null;
}

interface ProjectRepoRow {
  id: string;
  repo_ids_json: string;
}

interface PlannedTaskUpdate {
  id: string;
  boardId: string;
  title: string;
  nextSnapshotJson: string | null;
  nextPoolId: string | null;
  nextRepoId: string | null;
  snapshotChanged: boolean;
  strippedRefs: string[];
  strippedCount: number;
  poolChanged: boolean;
  poolIdFrom: string | null;
  poolSource?: PoolBackfillSource;
  repoChanged: boolean;
  repoIdFrom: string | null;
}

interface CleanupPlan {
  scannedTasks: number;
  updates: PlannedTaskUpdate[];
  snapshotCleanedCount: number;
  strippedRefsCount: number;
  poolBackfilledCount: number;
  repoBackfilledCount: number;
  affectedBoards: string[];
  sampleChanges: LegacyCleanupChangeSample[];
}

function cleanNonEmpty(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isValidPoolId(value: string | null | undefined): value is string {
  const cleaned = cleanNonEmpty(value);
  return Boolean(cleaned && cleaned !== INBOX_PROJECT_ID);
}

function isConcreteRepoId(value: string | null | undefined): value is string {
  const cleaned = cleanNonEmpty(value);
  return Boolean(cleaned && cleaned !== INBOX_PROJECT_ID && cleaned !== NO_REPO_ID);
}

function parseStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const unique: string[] = [];
    const seen = new Set<string>();
    for (const item of parsed) {
      if (typeof item !== "string") continue;
      const trimmed = item.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      unique.push(trimmed);
    }
    return unique;
  } catch {
    return [];
  }
}

function toLinkedDesignIdentity(raw: string): LinkedDesignIdentity | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const target = extractDesignAuthorityTarget(trimmed);
  if (target) return { key: target.key, slug: target.slug };
  const parsed = parseDesignRef(trimmed);
  if (parsed) return { key: parsed.key, slug: parsed.slug };
  const slashIdx = trimmed.indexOf("/");
  if (slashIdx > 0 && slashIdx < trimmed.length - 1) {
    const key = trimmed.slice(0, slashIdx).trim();
    const slug = trimmed.slice(slashIdx + 1).trim();
    if (key && slug) return { key, slug };
  }
  return { key: null, slug: trimmed };
}

function isScratchOrTempLocalRef(ref: string): boolean {
  const trimmed = ref.trim();
  if (!trimmed) return false;
  if (WEB_URL_RE.test(trimmed) || KNOWLEDGE_URI_RE.test(trimmed)) return false;
  if (extractDesignAuthorityTarget(trimmed)) return false;

  let local = trimmed;
  if (/^file:\/\//i.test(local)) {
    local = local.replace(/^file:\/\/(?:localhost)?/i, "");
    try {
      local = decodeURIComponent(local);
    } catch {
      /* keep raw */
    }
  } else if (/^file:/i.test(local)) {
    local = local.slice("file:".length).trim();
  }
  local = stripFileLineSuffix(local).replace(/\\/g, "/").replace(/^\.\//, "");
  return SCRATCH_OR_TEMP_PATH_RE.test(local);
}

function cleanSnapshotJson(
  rawJson: string | null,
  linkedDesigns: readonly LinkedDesignIdentity[],
): { nextJson: string | null; changed: boolean; strippedRefs: string[]; strippedCount: number } {
  if (!rawJson) {
    return { nextJson: rawJson, changed: false, strippedRefs: [], strippedCount: 0 };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { nextJson: rawJson, changed: false, strippedRefs: [], strippedCount: 0 };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { nextJson: rawJson, changed: false, strippedRefs: [], strippedCount: 0 };
  }
  const snapshotObj = parsed as Record<string, unknown> & { authorityRefs?: unknown };
  if (!Object.prototype.hasOwnProperty.call(snapshotObj, "authorityRefs")) {
    return { nextJson: rawJson, changed: false, strippedRefs: [], strippedCount: 0 };
  }
  if (!Array.isArray(snapshotObj.authorityRefs)) {
    return { nextJson: rawJson, changed: false, strippedRefs: [], strippedCount: 0 };
  }

  const origRefs = snapshotObj.authorityRefs;
  // Filter out scratch/temp paths and duplicate linked design refs BEFORE calling `sanitizeTaskSnapshot`
  // so valid docs/links after them are never pushed past the 8-entry cap by noise that gets stripped.
  const preFilteredRefs = origRefs.filter(entry => {
    if (typeof entry !== "string") return false;
    const trimmed = entry.trim();
    if (!trimmed) return false;
    if (isScratchOrTempLocalRef(trimmed)) return false;
    if (isDuplicateLinkedDesignRef(trimmed, linkedDesigns)) return false;
    return true;
  }) as string[];

  const sanitized = sanitizeTaskSnapshot({ ...snapshotObj, authorityRefs: preFilteredRefs });
  const finalRefs = Array.isArray(sanitized.authorityRefs) ? sanitized.authorityRefs : [];

  const cleaned: Record<string, unknown> = { ...sanitized };
  if (finalRefs.length > 0) {
    cleaned.authorityRefs = finalRefs;
  } else {
    delete cleaned.authorityRefs;
  }

  const beforeCanonical = JSON.stringify(snapshotObj);
  const afterCanonical = JSON.stringify(cleaned);
  if (beforeCanonical === afterCanonical) {
    return { nextJson: rawJson, changed: false, strippedRefs: [], strippedCount: 0 };
  }

  const finalSet = new Set(finalRefs);
  const strippedRefs: string[] = [];
  for (const entry of origRefs) {
    if (typeof entry !== "string") {
      strippedRefs.push(String(entry));
      continue;
    }
    const trimmed = entry.trim();
    if (!trimmed || !finalSet.has(trimmed)) {
      strippedRefs.push(trimmed || entry);
    }
  }
  const strippedCount = Math.max(strippedRefs.length, Math.max(0, origRefs.length - finalRefs.length));
  return {
    nextJson: afterCanonical,
    changed: true,
    strippedRefs,
    strippedCount,
  };
}

function computeCleanupPlan(db: DatabaseSync): CleanupPlan {
  const tasks = db
    .prepare(
      `SELECT id, board_id, title, pool_id, repo_id, parent_id, locked_fields_json, snapshot_json, deleted_at
       FROM tasks
       ORDER BY board_id ASC, position ASC, id ASC`,
    )
    .all() as unknown as CleanupTaskRow[];

  const linkRows = db
    .prepare(
      `SELECT relation, from_type, from_id, to_type, to_id
       FROM entity_links
       WHERE relation IN ('design_task', 'task_design', 'space_task', 'space_project')`,
    )
    .all() as unknown as EntityLinkEdgeRow[];

  const designRecordRows = db
    .prepare(
      `SELECT design_key, slug, note_id
       FROM design_records
       WHERE note_id IS NOT NULL AND slug IS NOT NULL AND (archived IS NULL OR archived = 0)`,
    )
    .all() as unknown as DesignRecordNoteRow[];

  const workspaceRows = db
    .prepare("SELECT workspace_id, pool_id FROM workspaces WHERE pool_id IS NOT NULL")
    .all() as unknown as WorkspacePoolRow[];

  const projectRows = db
    .prepare("SELECT id, repo_ids_json FROM projects")
    .all() as unknown as ProjectRepoRow[];

  // Build linked design index per task (`entity_links` + active `design_records.note_id`).
  const linkedDesignsByTask = new Map<string, LinkedDesignIdentity[]>();
  const addLinkedDesign = (taskId: string, identity: LinkedDesignIdentity | null) => {
    if (!taskId || !identity) return;
    let list = linkedDesignsByTask.get(taskId);
    if (!list) {
      list = [];
      linkedDesignsByTask.set(taskId, list);
    }
    list.push(identity);
  };

  // Build Space -> pool & task -> Space indexes.
  const spacesByTask = new Map<string, Set<string>>();
  const addTaskSpace = (taskId: string, wsId: string) => {
    if (!taskId || !wsId) return;
    let set = spacesByTask.get(taskId);
    if (!set) {
      set = new Set<string>();
      spacesByTask.set(taskId, set);
    }
    set.add(wsId);
  };

  const spaceProjectLinkPool = new Map<string, string>();
  for (const row of linkRows) {
    if (row.relation === "design_task" || row.relation === "task_design") {
      if (row.from_type === "design" && row.to_type === "task") {
        addLinkedDesign(row.to_id, toLinkedDesignIdentity(row.from_id));
      } else if (row.from_type === "task" && row.to_type === "design") {
        addLinkedDesign(row.from_id, toLinkedDesignIdentity(row.to_id));
      }
    } else if (row.relation === "space_task") {
      if (row.from_type === "space" && row.to_type === "task") {
        addTaskSpace(row.to_id, row.from_id);
      } else if (row.from_type === "task" && row.to_type === "space") {
        addTaskSpace(row.from_id, row.to_id);
      }
    } else if (row.relation === "space_project") {
      if (row.from_type === "space" && row.to_type === "project" && isValidPoolId(row.to_id)) {
        spaceProjectLinkPool.set(row.from_id, row.to_id.trim());
      } else if (row.from_type === "project" && row.to_type === "space" && isValidPoolId(row.from_id)) {
        spaceProjectLinkPool.set(row.to_id, row.from_id.trim());
      }
    }
  }

  for (const row of designRecordRows) {
    const key = cleanNonEmpty(row.design_key);
    const slug = cleanNonEmpty(row.slug);
    const noteId = cleanNonEmpty(row.note_id);
    if (key && slug && noteId) {
      addLinkedDesign(noteId, { key, slug });
    }
  }

  const workspacePoolByWs = new Map<string, string>();
  for (const row of workspaceRows) {
    if (isValidPoolId(row.pool_id)) {
      workspacePoolByWs.set(row.workspace_id, row.pool_id.trim());
    }
  }

  const resolveSpacePool = (wsId: string): string | null =>
    spaceProjectLinkPool.get(wsId) ?? workspacePoolByWs.get(wsId) ?? null;

  const hasExplicitInboxProject = projectRows.some(row => cleanNonEmpty(row.id) === INBOX_PROJECT_ID);
  const isAssignedPoolId = (value: string | null | undefined): value is string => {
    const cleaned = cleanNonEmpty(value);
    if (!cleaned) return false;
    return cleaned !== INBOX_PROJECT_ID || hasExplicitInboxProject;
  };

  const projects = projectRows
    .filter(row => isValidPoolId(row.id))
    .map(row => ({
      id: row.id.trim(),
      repoIds: parseStringArray(row.repo_ids_json),
    }));

  const activeTaskById = new Map<string, CleanupTaskRow>();
  const lockedByTaskId = new Map<string, Set<string>>();
  const effectivePool = new Map<string, string>();
  const unassignedActiveTasks: CleanupTaskRow[] = [];

  for (const row of tasks) {
    const locked = new Set(parseStringArray(row.locked_fields_json));
    lockedByTaskId.set(row.id, locked);
    if (row.deleted_at !== null) continue;
    activeTaskById.set(row.id, row);
    if (isAssignedPoolId(row.pool_id)) {
      effectivePool.set(row.id, row.pool_id.trim());
    } else {
      unassignedActiveTasks.push(row);
    }
  }

  const inferredPool = new Map<string, { poolId: string; source: PoolBackfillSource }>();

  const propagateFromParents = (): void => {
    for (let pass = 0; pass < MAX_PARENT_DEPTH; pass += 1) {
      let progressed = false;
      for (const row of unassignedActiveTasks) {
        if (effectivePool.has(row.id)) continue;
        if (lockedByTaskId.get(row.id)?.has("poolId")) continue;

        let cursorId = cleanNonEmpty(row.parent_id);
        const visited = new Set<string>([row.id]);
        let depth = 0;
        while (cursorId && depth < MAX_PARENT_DEPTH && !visited.has(cursorId)) {
          visited.add(cursorId);
          depth += 1;
          const parent = activeTaskById.get(cursorId);
          if (!parent) break;
          const parentPool = effectivePool.get(parent.id);
          if (parentPool && isValidPoolId(parentPool)) {
            effectivePool.set(row.id, parentPool);
            inferredPool.set(row.id, { poolId: parentPool, source: "parent" });
            progressed = true;
            break;
          }
          cursorId = cleanNonEmpty(parent.parent_id);
        }
      }
      if (!progressed) break;
    }
  };

  // Priority 1: inherit from active ancestor chain (up to 16 levels).
  propagateFromParents();

  // Priority 2: infer from bound Space (`entity_links(space_task)` -> `space_project` / `workspaces.pool_id`).
  for (const row of unassignedActiveTasks) {
    if (effectivePool.has(row.id)) continue;
    if (lockedByTaskId.get(row.id)?.has("poolId")) continue;
    const wsIds = spacesByTask.get(row.id);
    if (!wsIds || wsIds.size === 0) continue;
    const candidatePools = new Set<string>();
    for (const wsId of wsIds) {
      const poolId = resolveSpacePool(wsId);
      if (poolId) candidatePools.add(poolId);
    }
    if (candidatePools.size === 1) {
      const [onlyPool] = candidatePools;
      effectivePool.set(row.id, onlyPool!);
      inferredPool.set(row.id, { poolId: onlyPool!, source: "space" });
    }
  }

  // Re-propagate parent pools newly resolved via Space before falling back to Priority 3.
  propagateFromParents();

  // Priority 3: infer from concrete repository identifier against `projects.repo_ids_json`.
  for (const row of unassignedActiveTasks) {
    if (effectivePool.has(row.id)) continue;
    if (lockedByTaskId.get(row.id)?.has("poolId")) continue;
    const repoCandidate = isConcreteRepoId(row.repo_id)
      ? row.repo_id.trim()
      : isConcreteRepoId(row.board_id)
        ? row.board_id.trim()
        : null;
    if (!repoCandidate) continue;

    const matched = projects.filter(project => project.repoIds.includes(repoCandidate));
    const singleRepo = matched.filter(project => project.repoIds.length === 1);
    if (singleRepo.length === 1) {
      const poolId = singleRepo[0]!.id;
      effectivePool.set(row.id, poolId);
      inferredPool.set(row.id, { poolId, source: "repo-unique-single" });
    } else if (matched.length === 1) {
      const poolId = matched[0]!.id;
      effectivePool.set(row.id, poolId);
      inferredPool.set(row.id, { poolId, source: "repo-unique" });
    }
  }

  // Final propagation so descendants of Priority-3 parents converge in a single pass.
  propagateFromParents();

  const updates: PlannedTaskUpdate[] = [];
  const affectedBoardSet = new Set<string>();
  const sampleChanges: LegacyCleanupChangeSample[] = [];
  let snapshotCleanedCount = 0;
  let strippedRefsCount = 0;
  let poolBackfilledCount = 0;
  let repoBackfilledCount = 0;

  for (const row of tasks) {
    const linkedDesigns = linkedDesignsByTask.get(row.id) ?? [];
    const snapRes = cleanSnapshotJson(row.snapshot_json, linkedDesigns);

    const locked = lockedByTaskId.get(row.id) ?? new Set<string>();
    const poolHit = inferredPool.get(row.id);
    const poolChanged = Boolean(poolHit && poolHit.poolId !== row.pool_id);
    const nextPoolId = poolChanged ? poolHit!.poolId : row.pool_id;

    const isUnassignedActive = row.deleted_at === null && !isAssignedPoolId(row.pool_id);
    const shouldBackfillRepo =
      isUnassignedActive
      && isConcreteRepoId(row.board_id)
      && !cleanNonEmpty(row.repo_id)
      && !locked.has("repoId");
    const nextRepoId = shouldBackfillRepo ? row.board_id.trim() : row.repo_id;
    const repoChanged = shouldBackfillRepo && nextRepoId !== row.repo_id;

    if (!snapRes.changed && !poolChanged && !repoChanged) continue;

    if (snapRes.changed) {
      snapshotCleanedCount += 1;
      strippedRefsCount += snapRes.strippedCount;
    }
    if (poolChanged) poolBackfilledCount += 1;
    if (repoChanged) repoBackfilledCount += 1;
    affectedBoardSet.add(row.board_id);

    updates.push({
      id: row.id,
      boardId: row.board_id,
      title: row.title,
      nextSnapshotJson: snapRes.nextJson,
      nextPoolId,
      nextRepoId,
      snapshotChanged: snapRes.changed,
      strippedRefs: snapRes.strippedRefs,
      strippedCount: snapRes.strippedCount,
      poolChanged,
      poolIdFrom: row.pool_id,
      poolSource: poolHit?.source,
      repoChanged,
      repoIdFrom: row.repo_id,
    });

    if (sampleChanges.length < MAX_SAMPLE_CHANGES) {
      sampleChanges.push({
        taskId: row.id,
        boardId: row.board_id,
        title: row.title,
        ...(snapRes.changed ? { strippedRefs: snapRes.strippedRefs } : {}),
        ...(poolChanged
          ? { poolIdFrom: row.pool_id, poolIdTo: nextPoolId, poolSource: poolHit!.source }
          : {}),
        ...(repoChanged ? { repoIdFrom: row.repo_id, repoIdTo: nextRepoId } : {}),
      });
    }
  }

  return {
    scannedTasks: tasks.length,
    updates,
    snapshotCleanedCount,
    strippedRefsCount,
    poolBackfilledCount,
    repoBackfilledCount,
    affectedBoards: [...affectedBoardSet].sort(),
    sampleChanges,
  };
}

function formatBackupStamp(date = new Date()): string {
  return date.toISOString().replace(/:/g, "").replace(/\./g, "-");
}

function createSafeSqliteBackup(db: DatabaseSync, dbPath: string): string {
  const dir = path.dirname(dbPath);
  const baseName = path.basename(dbPath);
  const stamp = formatBackupStamp();
  let backupPath = path.join(dir, `${baseName}.bak-${stamp}`);
  let suffix = 1;
  while (existsSync(backupPath)) {
    backupPath = path.join(dir, `${baseName}.bak-${stamp}-${suffix}`);
    suffix += 1;
  }

  const escapedPath = backupPath.replace(/'/g, "''");
  try {
    db.exec(`VACUUM INTO '${escapedPath}';`);
  } catch (err) {
    try {
      rmSync(backupPath, { force: true });
    } catch {
      /* ignore cleanup error */
    }
    // Propagate SQLITE_BUSY so the outer retry loop retries cleanly rather than producing a partial backup.
    if (isBusyError(err)) throw err;
    const cp = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as
      | { busy?: number; log?: number; checkpointed?: number }
      | undefined;
    if (!cp || cp.busy !== 0 || (typeof cp.log === "number" && typeof cp.checkpointed === "number" && cp.log !== cp.checkpointed)) {
      throw new Error(
        `SQLITE_BUSY: WAL checkpoint incomplete before backup (busy=${cp?.busy ?? "unknown"}, log=${cp?.log ?? "unknown"}, checkpointed=${cp?.checkpointed ?? "unknown"})`,
      );
    }
    copyFileSync(dbPath, backupPath);
  }
  try {
    chmodSync(backupPath, 0o600);
  } catch {
    /* best-effort restrictive permissions */
  }
  return backupPath;
}

async function runWithBusyRetry<T>(db: DatabaseSync, fn: () => T, waitMs = UNIFIED_BUSY_TIMEOUT_MS): Promise<T> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    let lowered = false;
    try {
      if (!isInUnifiedTx(db)) {
        try {
          db.exec("PRAGMA busy_timeout = 0;");
          lowered = true;
        } catch {
          /* handle closed */
        }
      }
      return fn();
    } catch (error) {
      if (!isBusyError(error) || Date.now() >= deadline) throw error;
    } finally {
      if (lowered) {
        try {
          db.exec(`PRAGMA busy_timeout = ${UNIFIED_BUSY_TIMEOUT_MS};`);
        } catch {
          /* handle closed */
        }
      }
    }
    await sleep(10 + Math.floor(Math.random() * 35));
  }
}

/**
 * Idempotent, transaction-safe cleanup for legacy tasks in unified SQLite (`boards.sqlite`):
 * 1) Sanitizes `tasks.snapshot_json` (`authorityRefs`), stripping source files, build configs,
 *    bare commit fragments, scratch/temp paths, and design refs already linked to the task.
 * 2) Backfills missing `pool_id` (and `repo_id` when backed by a concrete repository board) on
 *    unassigned active tasks while strictly honoring `locked_fields_json`.
 * 3) Optionally creates a WAL-safe `boards.sqlite.bak-<timestamp>` backup before applying, and
 *    bumps `boards.revision` + `boards.token` for every affected board inside `BEGIN IMMEDIATE`.
 */
export async function runLegacyTaskCleanup(
  storageRoot: string,
  options: LegacyCleanupOptions = {},
): Promise<LegacyCleanupReport> {
  const dryRun = options.dryRun === true;
  const shouldBackup = options.backup !== false;
  const dbPath = unifiedDbPath(storageRoot);

  if (!existsSync(dbPath)) {
    return {
      dryRun,
      dbPath,
      backupPath: null,
      scannedTasks: 0,
      changedTasksCount: 0,
      snapshotCleanedCount: 0,
      strippedRefsCount: 0,
      poolBackfilledCount: 0,
      repoBackfilledCount: 0,
      affectedBoards: [],
      sampleChanges: [],
    };
  }

  return enqueueUnifiedDbWrite(dbPath, async () => {
    const entry = acquireUnifiedDb(dbPath, { timeout: UNIFIED_BUSY_TIMEOUT_MS });
    const { db } = entry;
    try {
      const preview = await runWithBusyRetry(db, () => computeCleanupPlan(db));
      if (dryRun || preview.updates.length === 0) {
        return {
          dryRun,
          dbPath,
          backupPath: null,
          scannedTasks: preview.scannedTasks,
          changedTasksCount: preview.updates.length,
          snapshotCleanedCount: preview.snapshotCleanedCount,
          strippedRefsCount: preview.strippedRefsCount,
          poolBackfilledCount: preview.poolBackfilledCount,
          repoBackfilledCount: preview.repoBackfilledCount,
          affectedBoards: preview.affectedBoards,
          sampleChanges: preview.sampleChanges,
        };
      }

      const backupPath = shouldBackup
        ? await runWithBusyRetry(db, () => createSafeSqliteBackup(db, dbPath))
        : null;

      const appliedPlan = await runWithBusyRetry(db, () =>
        withUnifiedTx(db, () => {
          const plan = computeCleanupPlan(db);
          if (plan.updates.length === 0) return plan;

          const nowIso = new Date().toISOString();
          const updateTaskStmt = db.prepare(
            `UPDATE tasks
             SET snapshot_json = ?,
                 pool_id = ?,
                 repo_id = ?,
                 revision = revision + 1,
                 updated_at = ?
             WHERE id = ?`,
          );

          for (const upd of plan.updates) {
            updateTaskStmt.run(
              upd.nextSnapshotJson,
              upd.nextPoolId,
              upd.nextRepoId,
              nowIso,
              upd.id,
            );
          }

          const selectBoardStmt = db.prepare(
            "SELECT revision FROM boards WHERE project_id = ?",
          );
          const updateBoardStmt = db.prepare(
            `UPDATE boards
             SET revision = ?,
                 token = ?,
                 updated_at = ?
             WHERE project_id = ?`,
          );

          for (const boardId of plan.affectedBoards) {
            const boardRow = selectBoardStmt.get(boardId) as { revision: number } | undefined;
            if (!boardRow) continue;
            const nextRevision = boardRow.revision + 1;
            const nextToken = fastBoardToken(
              boardId,
              nextRevision,
              "legacy-cleanup",
              nowIso,
              "cleanup",
            );
            updateBoardStmt.run(nextRevision, nextToken, nowIso, boardId);
          }

          return plan;
        }),
      );

      return {
        dryRun: false,
        dbPath,
        backupPath,
        scannedTasks: appliedPlan.scannedTasks,
        changedTasksCount: appliedPlan.updates.length,
        snapshotCleanedCount: appliedPlan.snapshotCleanedCount,
        strippedRefsCount: appliedPlan.strippedRefsCount,
        poolBackfilledCount: appliedPlan.poolBackfilledCount,
        repoBackfilledCount: appliedPlan.repoBackfilledCount,
        affectedBoards: appliedPlan.affectedBoards,
        sampleChanges: appliedPlan.sampleChanges,
      };
    } finally {
      releaseUnifiedDb(db);
    }
  });
}
