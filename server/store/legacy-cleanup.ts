import { chmodSync, copyFileSync, existsSync, rmSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { extractDesignAuthorityTarget, isDuplicateLinkedDesignRef, sanitizeTaskSnapshot, stripFileLineSuffix, type LinkedDesignIdentity } from "../../shared/authority-refs";
import { parseDesignRef } from "../../shared/links";
import { INBOX_PROJECT_ID } from "../../shared/schema";
import { UNIFIED_BUSY_TIMEOUT_MS, acquireUnifiedDb, enqueueUnifiedDbWrite, isInUnifiedTx, releaseUnifiedDb, unifiedDbPath, withUnifiedTx } from "../unified-db";
import { fastBoardToken, isBusyError } from "./schema";

const NO_REPO_ID = "__no_repo__";
const MAX_PARENT_DEPTH = 16;
const MAX_SAMPLE_CHANGES = 50;
const WEB_OR_KNOWLEDGE_RE = /^(?:https?:\/\/|viking:\/\/|openviking:)[^\s]+$/i;
// Match dot-prefixed temp/cache dirs or explicit scratch/system-tmp paths without catching legit `docs/cache/*.md`.
const SCRATCH_OR_TEMP_PATH_RE =
  /(?:^|\/)(?:scratch|\.scratch|\.tmp|\.temp|__tmp__|\.cache)(?:\/|$)|^(?:\/(?:private\/|var\/)?(?:tmp|temp)|(?:tmp|temp))(?:\/|$)/i;

export type PoolBackfillSource = "parent" | "space" | "repo-unique-single" | "repo-unique";
export interface LegacyCleanupOptions { dryRun?: boolean; backup?: boolean; }
export interface LegacyCleanupChangeSample {
  taskId: string; boardId: string; title: string; strippedRefs?: string[];
  poolIdFrom?: string | null; poolIdTo?: string | null; poolSource?: PoolBackfillSource;
  repoIdFrom?: string | null; repoIdTo?: string | null;
}
export interface LegacyCleanupReport {
  dryRun: boolean; dbPath: string; backupPath: string | null;
  scannedTasks: number; changedTasksCount: number; snapshotCleanedCount: number;
  strippedRefsCount: number; poolBackfilledCount: number; repoBackfilledCount: number;
  affectedBoards: string[]; sampleChanges: LegacyCleanupChangeSample[];
}

interface TaskRow {
  id: string; board_id: string; title: string; pool_id: string | null; repo_id: string | null;
  parent_id: string | null; locked_fields_json: string; snapshot_json: string | null; deleted_at: string | null;
}
interface LinkRow { relation: string; from_type: string; from_id: string; to_type: string; to_id: string; }
interface PlanResult {
  updates: Array<{ id: string; nextSnapshotJson: string | null; nextPoolId: string | null; nextRepoId: string | null }>;
  stats: Omit<LegacyCleanupReport, "dryRun" | "dbPath" | "backupPath">;
}

const cleanStr = (v: string | null | undefined): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
const isValidPoolId = (v: string | null | undefined): v is string => { const c = cleanStr(v); return Boolean(c && c !== INBOX_PROJECT_ID); };
const isConcreteRepoId = (v: string | null | undefined): v is string => { const c = cleanStr(v); return Boolean(c && c !== INBOX_PROJECT_ID && c !== NO_REPO_ID); };

function parseStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? [...new Set(parsed.filter((x): x is string => typeof x === "string").map(x => x.trim()).filter(Boolean))]
      : [];
  } catch { return []; }
}

function toLinkedDesignIdentity(raw: string): LinkedDesignIdentity | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const target = extractDesignAuthorityTarget(trimmed) ?? parseDesignRef(trimmed);
  if (target) return { key: target.key, slug: target.slug };
  const slash = trimmed.indexOf("/");
  if (slash > 0 && slash < trimmed.length - 1) {
    const key = trimmed.slice(0, slash).trim(), slug = trimmed.slice(slash + 1).trim();
    if (key && slug) return { key, slug };
  }
  return { key: null, slug: trimmed };
}

function isScratchOrTempLocalRef(ref: string): boolean {
  const trimmed = ref.trim();
  if (!trimmed || WEB_OR_KNOWLEDGE_RE.test(trimmed) || extractDesignAuthorityTarget(trimmed)) return false;
  let local = trimmed;
  if (/^file:\/\//i.test(local)) {
    local = local.replace(/^file:\/\/(?:localhost)?/i, "");
    try { local = decodeURIComponent(local); } catch { /* keep raw */ }
  } else if (/^file:/i.test(local)) {
    local = local.slice(5).trim();
  }
  return SCRATCH_OR_TEMP_PATH_RE.test(stripFileLineSuffix(local).replace(/\\/g, "/").replace(/^\.\//, ""));
}

function cleanSnapshotJson(rawJson: string | null, linkedDesigns: readonly LinkedDesignIdentity[]) {
  const unchanged = { nextJson: rawJson, changed: false, strippedRefs: [] as string[], strippedCount: 0 };
  if (!rawJson) return unchanged;
  let parsed: unknown;
  try { parsed = JSON.parse(rawJson); } catch { return unchanged; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return unchanged;

  const obj = parsed as Record<string, unknown> & { authorityRefs?: unknown };
  if (!Array.isArray(obj.authorityRefs)) return unchanged;

  // Strip scratch/temp & duplicate linked design refs BEFORE `sanitizeTaskSnapshot` so valid refs aren't pushed past the 8-entry cap.
  const origRefs = obj.authorityRefs;
  const preFiltered = origRefs.filter((e): e is string => {
    const t = typeof e === "string" ? e.trim() : "";
    return Boolean(t) && !isScratchOrTempLocalRef(t) && !isDuplicateLinkedDesignRef(t, linkedDesigns);
  });
  const sanitized = sanitizeTaskSnapshot({ ...obj, authorityRefs: preFiltered });
  const finalRefs = Array.isArray(sanitized.authorityRefs) ? sanitized.authorityRefs : [];
  const cleaned: Record<string, unknown> = { ...sanitized };
  if (finalRefs.length > 0) cleaned.authorityRefs = finalRefs;
  else delete cleaned.authorityRefs;

  const afterCanonical = JSON.stringify(cleaned);
  if (JSON.stringify(obj) === afterCanonical) return unchanged;

  const finalSet = new Set(finalRefs);
  const strippedRefs: string[] = [];
  for (const entry of origRefs) {
    if (typeof entry !== "string") strippedRefs.push(String(entry));
    else if (!entry.trim() || !finalSet.has(entry.trim())) strippedRefs.push(entry.trim() || entry);
  }
  return { nextJson: afterCanonical, changed: true, strippedRefs, strippedCount: Math.max(strippedRefs.length, Math.max(0, origRefs.length - finalRefs.length)) };
}

function edgePair(row: LinkRow, a: string, b: string): [string, string] | null {
  if (row.from_type === a && row.to_type === b) return [row.from_id, row.to_id];
  if (row.from_type === b && row.to_type === a) return [row.to_id, row.from_id];
  return null;
}

function computeCleanupPlan(db: DatabaseSync): PlanResult {
  const tasks = db.prepare("SELECT id, board_id, title, pool_id, repo_id, parent_id, locked_fields_json, snapshot_json, deleted_at FROM tasks ORDER BY board_id ASC, position ASC, id ASC").all() as unknown as TaskRow[];
  const linkRows = db.prepare("SELECT relation, from_type, from_id, to_type, to_id FROM entity_links WHERE relation IN ('design_task', 'task_design', 'space_task', 'space_project')").all() as unknown as LinkRow[];
  const designRows = db.prepare("SELECT design_key, slug, note_id FROM design_records WHERE note_id IS NOT NULL AND slug IS NOT NULL AND (archived IS NULL OR archived = 0)").all() as unknown as Array<{ design_key: string; slug: string; note_id: string }>;
  const workspaceRows = db.prepare("SELECT workspace_id, pool_id FROM workspaces WHERE pool_id IS NOT NULL").all() as unknown as Array<{ workspace_id: string; pool_id: string | null }>;
  const projectRows = db.prepare("SELECT id, repo_ids_json FROM projects").all() as unknown as Array<{ id: string; repo_ids_json: string }>;

  const linkedDesignsByTask = new Map<string, LinkedDesignIdentity[]>();
  const spacesByTask = new Map<string, Set<string>>();
  const spacePool = new Map<string, string>();
  const addDesign = (taskId: string, id: LinkedDesignIdentity | null) => {
    if (!taskId || !id) return;
    const list = linkedDesignsByTask.get(taskId) ?? [];
    list.push(id);
    linkedDesignsByTask.set(taskId, list);
  };

  for (const row of workspaceRows) if (isValidPoolId(row.pool_id)) spacePool.set(row.workspace_id, row.pool_id.trim());
  for (const row of linkRows) {
    if (row.relation === "design_task" || row.relation === "task_design") {
      const p = edgePair(row, "design", "task");
      if (p) addDesign(p[1], toLinkedDesignIdentity(p[0]));
    } else if (row.relation === "space_task") {
      const p = edgePair(row, "space", "task");
      if (p) spacesByTask.set(p[1], (spacesByTask.get(p[1]) ?? new Set<string>()).add(p[0]));
    } else if (row.relation === "space_project") {
      const p = edgePair(row, "space", "project");
      if (p && isValidPoolId(p[1])) spacePool.set(p[0], p[1].trim());
    }
  }
  for (const row of designRows) {
    const key = cleanStr(row.design_key), slug = cleanStr(row.slug), noteId = cleanStr(row.note_id);
    if (key && slug && noteId) addDesign(noteId, { key, slug });
  }

  const hasExplicitInbox = projectRows.some(r => cleanStr(r.id) === INBOX_PROJECT_ID);
  const isAssignedPool = (v: string | null | undefined): v is string => {
    const c = cleanStr(v);
    return Boolean(c) && (c !== INBOX_PROJECT_ID || hasExplicitInbox);
  };
  const projects = projectRows.filter(r => isValidPoolId(r.id)).map(r => ({ id: r.id.trim(), repoIds: parseStringArray(r.repo_ids_json) }));

  const activeById = new Map<string, TaskRow>();
  const lockedById = new Map<string, Set<string>>();
  const effectivePool = new Map<string, string>();
  const unlockable: TaskRow[] = [];
  for (const row of tasks) {
    const locked = new Set(parseStringArray(row.locked_fields_json));
    lockedById.set(row.id, locked);
    if (row.deleted_at !== null) continue;
    activeById.set(row.id, row);
    if (isAssignedPool(row.pool_id)) effectivePool.set(row.id, row.pool_id.trim());
    else if (!locked.has("poolId")) unlockable.push(row);
  }

  const inferredPool = new Map<string, { poolId: string; source: PoolBackfillSource }>();
  const assignPool = (id: string, poolId: string, source: PoolBackfillSource) => {
    effectivePool.set(id, poolId);
    inferredPool.set(id, { poolId, source });
  };
  const propagateFromParents = () => {
    for (let pass = 0; pass < MAX_PARENT_DEPTH; pass += 1) {
      let progressed = false;
      for (const row of unlockable) {
        if (effectivePool.has(row.id)) continue;
        let cursor = cleanStr(row.parent_id);
        const visited = new Set<string>([row.id]);
        for (let depth = 0; cursor && depth < MAX_PARENT_DEPTH && !visited.has(cursor); depth += 1) {
          visited.add(cursor);
          const parent = activeById.get(cursor);
          if (!parent) break;
          const pPool = effectivePool.get(parent.id);
          if (pPool && isValidPoolId(pPool)) { assignPool(row.id, pPool, "parent"); progressed = true; break; }
          cursor = cleanStr(parent.parent_id);
        }
      }
      if (!progressed) break;
    }
  };

  // Priority 1: ancestor chain; Priority 2: bound Space; Priority 3: unique repo pool (re-propagating after each).
  propagateFromParents();
  for (const row of unlockable) {
    if (effectivePool.has(row.id)) continue;
    const candidates = new Set<string>();
    for (const wsId of spacesByTask.get(row.id) ?? []) { const p = spacePool.get(wsId); if (p) candidates.add(p); }
    if (candidates.size === 1) assignPool(row.id, [...candidates][0]!, "space");
  }
  propagateFromParents();
  for (const row of unlockable) {
    if (effectivePool.has(row.id)) continue;
    const repo = isConcreteRepoId(row.repo_id) ? row.repo_id.trim() : isConcreteRepoId(row.board_id) ? row.board_id.trim() : null;
    if (!repo) continue;
    const matched = projects.filter(p => p.repoIds.includes(repo));
    const single = matched.filter(p => p.repoIds.length === 1);
    if (single.length === 1) assignPool(row.id, single[0]!.id, "repo-unique-single");
    else if (matched.length === 1) assignPool(row.id, matched[0]!.id, "repo-unique");
  }
  propagateFromParents();

  const updates: PlanResult["updates"] = [];
  const affectedBoards = new Set<string>();
  const sampleChanges: LegacyCleanupChangeSample[] = [];
  let snapshotCleanedCount = 0, strippedRefsCount = 0, poolBackfilledCount = 0, repoBackfilledCount = 0;

  for (const row of tasks) {
    const snap = cleanSnapshotJson(row.snapshot_json, linkedDesignsByTask.get(row.id) ?? []);
    const poolHit = inferredPool.get(row.id);
    const poolChanged = Boolean(poolHit && poolHit.poolId !== row.pool_id);
    const nextPoolId = poolChanged ? poolHit!.poolId : row.pool_id;
    const backfillRepo = row.deleted_at === null && !isAssignedPool(row.pool_id)
      && isConcreteRepoId(row.board_id) && !cleanStr(row.repo_id) && !(lockedById.get(row.id)?.has("repoId"));
    const nextRepoId = backfillRepo ? row.board_id.trim() : row.repo_id;
    const repoChanged = backfillRepo && nextRepoId !== row.repo_id;

    if (!snap.changed && !poolChanged && !repoChanged) continue;
    if (snap.changed) { snapshotCleanedCount += 1; strippedRefsCount += snap.strippedCount; }
    if (poolChanged) poolBackfilledCount += 1;
    if (repoChanged) repoBackfilledCount += 1;
    affectedBoards.add(row.board_id);
    updates.push({ id: row.id, nextSnapshotJson: snap.nextJson, nextPoolId, nextRepoId });
    if (sampleChanges.length < MAX_SAMPLE_CHANGES) {
      sampleChanges.push({
        taskId: row.id, boardId: row.board_id, title: row.title,
        ...(snap.changed ? { strippedRefs: snap.strippedRefs } : {}),
        ...(poolChanged ? { poolIdFrom: row.pool_id, poolIdTo: nextPoolId, poolSource: poolHit!.source } : {}),
        ...(repoChanged ? { repoIdFrom: row.repo_id, repoIdTo: nextRepoId } : {}),
      });
    }
  }

  return {
    updates,
    stats: {
      scannedTasks: tasks.length, changedTasksCount: updates.length,
      snapshotCleanedCount, strippedRefsCount, poolBackfilledCount, repoBackfilledCount,
      affectedBoards: [...affectedBoards].sort(), sampleChanges,
    },
  };
}

function createSafeSqliteBackup(db: DatabaseSync, dbPath: string): string {
  const dir = path.dirname(dbPath), base = path.basename(dbPath);
  const stamp = new Date().toISOString().replace(/:/g, "").replace(/\./g, "-");
  let backupPath = path.join(dir, `${base}.bak-${stamp}`);
  for (let suffix = 1; existsSync(backupPath); suffix += 1) backupPath = path.join(dir, `${base}.bak-${stamp}-${suffix}`);
  try {
    db.exec(`VACUUM INTO '${backupPath.replace(/'/g, "''")}';`);
  } catch (err) {
    try { rmSync(backupPath, { force: true }); } catch { /* ignore */ }
    if (isBusyError(err)) throw err;
    const cp = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy?: number; log?: number; checkpointed?: number } | undefined;
    if (!cp || cp.busy !== 0 || (typeof cp.log === "number" && typeof cp.checkpointed === "number" && cp.log !== cp.checkpointed)) {
      throw new Error(`SQLITE_BUSY: WAL checkpoint incomplete before backup (busy=${cp?.busy ?? "unknown"}, log=${cp?.log ?? "unknown"}, checkpointed=${cp?.checkpointed ?? "unknown"})`);
    }
    copyFileSync(dbPath, backupPath);
  }
  try { chmodSync(backupPath, 0o600); } catch { /* best-effort */ }
  return backupPath;
}

async function runWithBusyRetry<T>(db: DatabaseSync, fn: () => T, waitMs = UNIFIED_BUSY_TIMEOUT_MS): Promise<T> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    let lowered = false;
    try {
      if (!isInUnifiedTx(db)) { try { db.exec("PRAGMA busy_timeout = 0;"); lowered = true; } catch { /* closed */ } }
      return fn();
    } catch (error) {
      if (!isBusyError(error) || Date.now() >= deadline) throw error;
    } finally {
      if (lowered) { try { db.exec(`PRAGMA busy_timeout = ${UNIFIED_BUSY_TIMEOUT_MS};`); } catch { /* closed */ } }
    }
    await sleep(10 + Math.floor(Math.random() * 35));
  }
}

/** Idempotent, transaction-safe cleanup for legacy tasks in unified SQLite (`boards.sqlite`). */
export async function runLegacyTaskCleanup(storageRoot: string, options: LegacyCleanupOptions = {}): Promise<LegacyCleanupReport> {
  const dryRun = options.dryRun === true;
  const shouldBackup = options.backup !== false;
  const dbPath = unifiedDbPath(storageRoot);
  const toReport = (backupPath: string | null, stats: PlanResult["stats"]): LegacyCleanupReport => ({ dryRun, dbPath, backupPath, ...stats });

  if (!existsSync(dbPath)) {
    return toReport(null, {
      scannedTasks: 0, changedTasksCount: 0, snapshotCleanedCount: 0, strippedRefsCount: 0,
      poolBackfilledCount: 0, repoBackfilledCount: 0, affectedBoards: [], sampleChanges: [],
    });
  }

  return enqueueUnifiedDbWrite(dbPath, async () => {
    const { db } = acquireUnifiedDb(dbPath, { timeout: UNIFIED_BUSY_TIMEOUT_MS });
    try {
      const preview = await runWithBusyRetry(db, () => computeCleanupPlan(db));
      if (dryRun || preview.updates.length === 0) return toReport(null, preview.stats);

      const backupPath = shouldBackup ? await runWithBusyRetry(db, () => createSafeSqliteBackup(db, dbPath)) : null;
      const applied = await runWithBusyRetry(db, () =>
        withUnifiedTx(db, () => {
          const plan = computeCleanupPlan(db);
          if (plan.updates.length === 0) return plan;
          const nowIso = new Date().toISOString();
          const updateTask = db.prepare("UPDATE tasks SET snapshot_json = ?, pool_id = ?, repo_id = ?, revision = revision + 1, updated_at = ? WHERE id = ?");
          for (const u of plan.updates) updateTask.run(u.nextSnapshotJson, u.nextPoolId, u.nextRepoId, nowIso, u.id);
          const selectBoard = db.prepare("SELECT revision FROM boards WHERE project_id = ?");
          const updateBoard = db.prepare("UPDATE boards SET revision = ?, token = ?, updated_at = ? WHERE project_id = ?");
          for (const boardId of plan.stats.affectedBoards) {
            const row = selectBoard.get(boardId) as { revision: number } | undefined;
            if (!row) continue;
            const nextRev = row.revision + 1;
            updateBoard.run(nextRev, fastBoardToken(boardId, nextRev, "legacy-cleanup", nowIso, "cleanup"), nowIso, boardId);
          }
          return plan;
        }),
      );
      return toReport(backupPath, applied.stats);
    } finally {
      releaseUnifiedDb(db);
    }
  });
}
