import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import type { DesignDecision } from "../../shared/canvas/design";
import { deriveVersionTree, MANIFEST_FILE } from "../../shared/canvas/design";
import type { TaskForkDesignBranchInput, TaskForkDesignBranchOutput } from "../../shared/entity-graph-schema";
import { designRef, linkEdgeId, parseDesignRef } from "../../shared/links";
import type { TaskSnapshot } from "../../shared/schema";
import { designLibraryRoot, forkVersionNode, readDesignState } from "../design-library";
import { MAX_VERSION_NODES } from "../design-library/version-tree";
import type { LinkStore } from "../links";
import type { WorkspaceStateBus } from "../state-bus";
import { pluginDataRoot } from "../store";
import { fastBoardToken } from "../store/schema";
import { bumpMetaRevision, enqueueUnifiedDbWrite, openUnifiedDb, recordDomainEvent, registerAfterCommit, unifiedDbPath, withUnifiedTx } from "../unified-db";

export interface DecisionTaskSyncEntry {
  taskId: string;
  taskTitle: string;
  status: "synced" | "skipped_locked" | "skipped_done" | "skipped_full";
  workspaceId: string | null;
}

export interface DecisionSyncSummary {
  syncedCount: number;
  skippedLockedCount: number;
  tasks: DecisionTaskSyncEntry[];
  handoverPrompt: string | null;
}

export interface TaskDesignSynergyDeps {
  links?: Pick<LinkStore, "linkInTx"> | Pick<LinkStore, "snapshotIndex">;
  stateBus?: WorkspaceStateBus;
  dataRoot?: string;
  designsRoot?: string;
  env?: Record<string, string | undefined>;
  now?: () => Date;
  onEntityDirty?: () => void;
}

const MAX_SNAPSHOT_COMPLETED = 6;
const DECISION_ENTRY_PREFIX_RE = /^\[决策:[^\]]+\]/; // i18n-ignore

function sanitizeBranchSegment(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return cleaned || "branch";
}

function isInsideRoot(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return Boolean(rel) && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function resolveContainedDesignDir(designsRoot: string, key: string, slug: string): string {
  const absRoot = path.resolve(designsRoot);
  const candidate = path.resolve(absRoot, key, slug);
  if (!isInsideRoot(absRoot, candidate)) {
    throw new Error(`Invalid design path: ${key}/${slug}`);
  }
  const manifestPath = path.join(candidate, MANIFEST_FILE);
  if (!existsSync(manifestPath)) {
    throw new Error(`Design "${designRef(key, slug)}" does not exist`);
  }
  const realRoot = realpathSync(absRoot);
  const realCandidate = realpathSync(candidate);
  if (!isInsideRoot(realRoot, realCandidate)) {
    throw new Error(`Design path escapes designs root: ${key}/${slug}`);
  }
  return realCandidate;
}

function parseJsonSafe<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function isDesignArchivedInDb(db: ReturnType<typeof openUnifiedDb>, ref: string): boolean {
  const row = db
    .prepare("SELECT archived FROM design_records WHERE id = ? LIMIT 1")
    .get(ref) as { archived?: number } | undefined;
  return row?.archived === 1;
}

function resolveDesignRefByIdOrSlug(
  db: ReturnType<typeof openUnifiedDb>,
  rawDesignId: string,
): { key: string; slug: string } {
  const trimmed = rawDesignId.trim();
  const parsed = parseDesignRef(trimmed);
  if (parsed) return parsed;
  const recRows = db
    .prepare("SELECT design_key, slug FROM design_records WHERE slug = ? AND COALESCE(archived, 0) = 0 LIMIT 2")
    .all(trimmed) as Array<{ design_key: string; slug: string }>;
  if (recRows.length === 1) {
    return { key: recRows[0]!.design_key, slug: recRows[0]!.slug };
  }
  const allRows = db
    .prepare("SELECT design_key, slug FROM design_records WHERE slug = ? LIMIT 2")
    .all(trimmed) as Array<{ design_key: string; slug: string }>;
  if (allRows.length === 1) {
    return { key: allRows[0]!.design_key, slug: allRows[0]!.slug };
  }
  throw new Error(`Design "${rawDesignId}" not found or ambiguous; pass "<key>/<slug>"`);
}

function findAncestorLinkedDesignRef(
  db: ReturnType<typeof openUnifiedDb>,
  startTaskId: string | null,
): { key: string; slug: string } | null {
  const visited = new Set<string>();
  let cursorId: string | null = startTaskId;
  while (cursorId && !visited.has(cursorId) && visited.size < 16) {
    visited.add(cursorId);
    const linkRow = db
      .prepare(
        `SELECT from_id FROM entity_links
         WHERE relation = 'design_task' AND to_type = 'task' AND to_id = ?
         ORDER BY CASE WHEN role = 'primary' THEN 0 ELSE 1 END, updated_at DESC
         LIMIT 1`,
      )
      .get(cursorId) as { from_id: string } | undefined;
    if (linkRow?.from_id) {
      const parsed = parseDesignRef(linkRow.from_id);
      if (parsed) return parsed;
    }
    const parentRow = db
      .prepare("SELECT parent_id FROM tasks WHERE id = ? AND deleted_at IS NULL")
      .get(cursorId) as { parent_id: string | null } | undefined;
    cursorId = parentRow?.parent_id ?? null;
  }
  return null;
}

/**
 * Pre-validates a `forkDesign` request BEFORE creating a task so invalid/archived/missing targets
 * fail fast without leaving orphan tasks behind.
 */
export async function prevalidateForkDesignTarget(
  deps: Pick<TaskDesignSynergyDeps, "dataRoot" | "designsRoot" | "env">,
  input: {
    designId?: string;
    fromVersionId?: string;
    parentTaskId?: string | null;
    fallbackDesignRefs?: readonly string[];
    actor?: "user" | "agent";
  },
): Promise<{ key: string; slug: string; designId: string; designDir: string }> {
  const env = deps.env ?? process.env;
  const dataRoot = deps.dataRoot ?? pluginDataRoot(env);
  const designsRoot = deps.designsRoot ?? designLibraryRoot(env);
  const db = openUnifiedDb(dataRoot, env);

  let resolved: { key: string; slug: string } | null = null;
  if (input.designId?.trim()) {
    resolved = resolveDesignRefByIdOrSlug(db, input.designId);
  } else {
    for (const candidate of input.fallbackDesignRefs ?? []) {
      const parsed = parseDesignRef(candidate);
      if (parsed) {
        resolved = parsed;
        break;
      }
    }
    if (!resolved && input.parentTaskId) {
      resolved = findAncestorLinkedDesignRef(db, input.parentTaskId);
    }
  }
  if (!resolved) {
    throw new Error("Task and its ancestors have no linked design; pass forkDesign.designId explicitly");
  }
  const ref = designRef(resolved.key, resolved.slug);
  if (isDesignArchivedInDb(db, ref)) {
    throw new Error(`DESIGN_ARCHIVED: Design "${ref}" is archived and read-only`);
  }
  const designDir = resolveContainedDesignDir(designsRoot, resolved.key, resolved.slug);
  const state = await readDesignState(designDir);
  if (
    input.actor === "agent"
    && (state.workflow?.state === "approved" || state.workflow?.userLockedState === true)
  ) {
    throw new Error("FORBIDDEN_AGENT_ACTION: Agents cannot fork an approved or user-locked design version");
  }
  const tree = deriveVersionTree(state.workflow);
  if (tree.versions.length >= MAX_VERSION_NODES) {
    throw new Error(`VERSION_LIMIT_EXCEEDED: Design "${ref}" reached the ${MAX_VERSION_NODES}-version limit`);
  }
  if (input.fromVersionId && !tree.versions.some(v => v.id === input.fromVersionId)) {
    throw new Error(`Version "${input.fromVersionId}" not found in design "${ref}"`);
  }
  return { key: resolved.key, slug: resolved.slug, designId: ref, designDir };
}

/**
 * Forks a design version branch directly from a task or subtask, automatically inheriting the nearest
 * ancestor task's linked design when `designId` is omitted, and linking the subtask to that design.
 */
export async function forkDesignBranchForTask(
  deps: TaskDesignSynergyDeps,
  input: TaskForkDesignBranchInput,
  actor: "user" | "agent" = "user",
): Promise<TaskForkDesignBranchOutput> {
  const env = deps.env ?? process.env;
  const dataRoot = deps.dataRoot ?? pluginDataRoot(env);
  const designsRoot = deps.designsRoot ?? designLibraryRoot(env);
  const nowIso = (deps.now ? deps.now() : new Date()).toISOString();
  const db = openUnifiedDb(dataRoot, env);

  // Resolve exact task or unique 8+ hex prefix.
  const rawTaskId = input.taskId.trim();
  const taskRow = (
    db.prepare("SELECT id, title, parent_id, status FROM tasks WHERE id = ? AND deleted_at IS NULL").get(rawTaskId)
    ?? (/^[0-9a-fA-F]{8,36}$/.test(rawTaskId)
      ? (() => {
          const matches = db
            .prepare("SELECT id, title, parent_id, status FROM tasks WHERE id LIKE ? AND deleted_at IS NULL LIMIT 2")
            .all(`${rawTaskId}%`) as Array<{ id: string; title: string; parent_id: string | null; status: string }>;
          return matches.length === 1 ? matches[0] : undefined;
        })()
      : undefined)
  ) as { id: string; title: string; parent_id: string | null; status: string } | undefined;

  if (!taskRow) {
    throw new Error(`Task "${rawTaskId}" not found or deleted`);
  }

  // Resolve target design: explicit designId OR walk task -> parent chain to inherit linked design.
  const resolvedRef = input.designId?.trim()
    ? resolveDesignRefByIdOrSlug(db, input.designId)
    : findAncestorLinkedDesignRef(db, taskRow.id);

  if (!resolvedRef) {
    throw new Error(`Task "${taskRow.title}" and its ancestors have no linked design; pass designId explicitly`);
  }

  const ref = designRef(resolvedRef.key, resolvedRef.slug);
  if (isDesignArchivedInDb(db, ref)) {
    throw new Error(`DESIGN_ARCHIVED: Design "${ref}" is archived and read-only`);
  }

  const designDir = resolveContainedDesignDir(designsRoot, resolvedRef.key, resolvedRef.slug);
  const branch = sanitizeBranchSegment(input.branch ?? `task-${taskRow.id.slice(0, 8)}`);
  const label = input.label?.trim() || `${branch} (${taskRow.title.slice(0, 28)})`;
  const note = input.note?.trim() || `Forked from task ${taskRow.id.slice(0, 8)}: ${taskRow.title}`;

  const forked = await forkVersionNode(designDir, {
    ...(input.fromVersionId ? { fromVersionId: input.fromVersionId } : {}),
    branch,
    label,
    note,
    createdBy: actor,
    nowIso,
    env,
    designKey: resolvedRef.key,
    slug: resolvedRef.slug,
    upsertDbState: true,
  });

  const dbPath = unifiedDbPath(dataRoot, env);
  const linkCreated = await enqueueUnifiedDbWrite(dbPath, async () => {
    const writeDb = openUnifiedDb(dataRoot, env);
    return withUnifiedTx(writeDb, () => {
      const existing = writeDb
        .prepare("SELECT 1 FROM entity_links WHERE relation = 'design_task' AND from_id = ? AND to_id = ? LIMIT 1")
        .get(ref, taskRow.id);
      let didCreateLink = false;
      if (!existing) {
        if (deps.links && "linkInTx" in deps.links && typeof deps.links.linkInTx === "function") {
          deps.links.linkInTx(
            {
              relation: "design_task",
              fromType: "design",
              fromId: ref,
              toType: "task",
              toId: taskRow.id,
              role: "reference",
            },
            writeDb,
          );
          didCreateLink = true;
        } else {
          const edgeId = linkEdgeId("design_task", ref, taskRow.id);
          const ins = writeDb
            .prepare(
              `INSERT OR IGNORE INTO entity_links (id, relation, from_type, from_id, to_type, to_id, role, created_at, updated_at)
               VALUES (?, 'design_task', 'design', ?, 'task', ?, 'reference', ?, ?)`,
            )
            .run(edgeId, ref, taskRow.id, nowIso, nowIso);
          didCreateLink = Number(ins.changes ?? 0) > 0;
          if (didCreateLink) {
            bumpMetaRevision(writeDb, "links_revision", nowIso);
          }
        }
      }
      recordDomainEvent(writeDb, {
        eventType: "task.design_branch_forked",
        aggregateType: "task",
        aggregateId: taskRow.id,
        actor,
        payload: {
          taskId: taskRow.id,
          taskTitle: taskRow.title,
          designId: ref,
          branch: forked.versionNode.branch,
          versionId: forked.versionNode.id,
          versionLabel: forked.versionNode.label,
        },
        createdAt: nowIso,
      });
      registerAfterCommit(writeDb, () => {
        deps.onEntityDirty?.();
        deps.stateBus?.emit("*", "design");
        deps.stateBus?.emit("*", "board");
      });
      return didCreateLink;
    });
  });

  return {
    taskId: taskRow.id,
    designId: ref,
    designKey: resolvedRef.key,
    designSlug: resolvedRef.slug,
    branch: forked.versionNode.branch,
    versionId: forked.versionNode.id,
    versionLabel: forked.versionNode.label,
    linkCreated,
  };
}

/**
 * Synchronizes a human-resolved design decision into every unlocked active linked task's handover
 * snapshot (`snapshot.completed`), strictly respecting `lockedFields` (Guardrail 2: never overwrite
 * user-locked snapshots), preserving human completed items, bumping `boards.revision/token` atomically,
 * and returning a structured handover summary for queued agent notification.
 */
export async function syncResolvedDecisionToLinkedTasks(
  deps: TaskDesignSynergyDeps,
  input: {
    designKey: string;
    slug: string;
    designTitle: string;
    decision: DesignDecision;
    nowIso?: string;
  },
): Promise<DecisionSyncSummary> {
  const env = deps.env ?? process.env;
  const dataRoot = deps.dataRoot ?? pluginDataRoot(env);
  const nowIso = input.nowIso ?? (deps.now ? deps.now() : new Date()).toISOString();
  const ref = designRef(input.designKey, input.slug);

  if (input.decision.status !== "resolved") {
    return { syncedCount: 0, skippedLockedCount: 0, tasks: [], handoverPrompt: null };
  }

  const chosenOption = input.decision.options.find(opt => opt.id === input.decision.chosenOptionId);
  const chosenLabel = chosenOption?.label ?? input.decision.chosenOptionId ?? "已拍板"; // i18n-ignore
  const notePart = input.decision.resolutionNote?.trim() ? `（${input.decision.resolutionNote.trim().slice(0, 80)}）` : "";
  const entryPrefix = `[决策:${input.decision.id}]`; // i18n-ignore
  const completedLine = `${entryPrefix} ${input.decision.title} → ${chosenLabel}${notePart}`.slice(0, 236);

  const dbPath = unifiedDbPath(dataRoot, env);
  const summary = await enqueueUnifiedDbWrite(dbPath, async () => {
    const db = openUnifiedDb(dataRoot, env);
    return withUnifiedTx(db, () => {
      const linkedRows = db
        .prepare(
          `SELECT t.id, t.board_id, t.title, t.status, t.locked_fields_json, t.snapshot_json, t.revision
           FROM entity_links el
           JOIN tasks t ON t.id = el.to_id
           WHERE el.relation = 'design_task' AND el.from_type = 'design' AND el.from_id = ? AND t.deleted_at IS NULL`,
        )
        .all(ref) as Array<{
          id: string;
          board_id: string;
          title: string;
          status: string;
          locked_fields_json: string;
          snapshot_json: string | null;
          revision: number;
        }>;

      const results: DecisionTaskSyncEntry[] = [];
      let syncedCount = 0;
      let skippedLockedCount = 0;
      const affectedSpaces = new Set<string>();
      const affectedBoards = new Map<string, string>();

      for (const task of linkedRows) {
        const wsRow = db
          .prepare(
            "SELECT from_id FROM entity_links WHERE relation = 'space_task' AND to_type = 'task' AND to_id = ? ORDER BY updated_at DESC LIMIT 1",
          )
          .get(task.id) as { from_id: string } | undefined;
        const workspaceId = wsRow?.from_id ?? null;

        if (task.status === "done") {
          results.push({ taskId: task.id, taskTitle: task.title, status: "skipped_done", workspaceId });
          continue;
        }

        const locked = parseJsonSafe<string[]>(task.locked_fields_json, []);
        if (Array.isArray(locked) && locked.includes("snapshot")) {
          skippedLockedCount += 1;
          results.push({ taskId: task.id, taskTitle: task.title, status: "skipped_locked", workspaceId });
          continue;
        }

        const prevSnap = parseJsonSafe<TaskSnapshot | null>(task.snapshot_json, null);
        const existingCompleted = Array.isArray(prevSnap?.completed) ? prevSnap!.completed : [];
        const humanEntries = existingCompleted.filter(line => !DECISION_ENTRY_PREFIX_RE.test(line));
        const otherDecisionEntries = existingCompleted.filter(
          line => DECISION_ENTRY_PREFIX_RE.test(line) && !line.startsWith(entryPrefix),
        );

        // Never silently evict human/existing non-decision completed entries when the 6-item cap is full.
        if (humanEntries.length >= MAX_SNAPSHOT_COMPLETED) {
          recordDomainEvent(db, {
            eventType: "design.decision_synced_to_task",
            aggregateType: "task",
            aggregateId: task.id,
            actor: "user",
            payload: {
              id: randomUUID(),
              designId: ref,
              designTitle: input.designTitle,
              decisionId: input.decision.id,
              decisionTitle: input.decision.title,
              chosenOptionId: input.decision.chosenOptionId ?? null,
              chosenLabel,
              resolutionNote: input.decision.resolutionNote ?? null,
              snapshotSkipped: "completed_full",
            },
            createdAt: nowIso,
          });
          results.push({ taskId: task.id, taskTitle: task.title, status: "skipped_full", workspaceId });
          continue;
        }

        const decisionBudget = Math.max(0, MAX_SNAPSHOT_COMPLETED - 1 - humanEntries.length);
        const keptDecisions = decisionBudget > 0 ? otherDecisionEntries.slice(-decisionBudget) : [];
        const nextCompleted = [...humanEntries, ...keptDecisions, completedLine];

        const nextSnapshot: TaskSnapshot = {
          ...(prevSnap ?? {}),
          updatedAt: nowIso,
          completed: nextCompleted,
          source: prevSnap?.source ?? "user",
        };

        db.prepare(
          "UPDATE tasks SET snapshot_json = ?, updated_at = ?, revision = revision + 1, last_actor = 'user' WHERE id = ?",
        ).run(JSON.stringify(nextSnapshot), nowIso, task.id);

        affectedBoards.set(task.board_id, task.id);

        recordDomainEvent(db, {
          eventType: "design.decision_synced_to_task",
          aggregateType: "task",
          aggregateId: task.id,
          actor: "user",
          payload: {
            id: randomUUID(),
            designId: ref,
            designTitle: input.designTitle,
            decisionId: input.decision.id,
            decisionTitle: input.decision.title,
            chosenOptionId: input.decision.chosenOptionId ?? null,
            chosenLabel,
            resolutionNote: input.decision.resolutionNote ?? null,
          },
          createdAt: nowIso,
        });

        syncedCount += 1;
        if (workspaceId) affectedSpaces.add(workspaceId);
        results.push({ taskId: task.id, taskTitle: task.title, status: "synced", workspaceId });
      }

      // Atomically bump `boards.revision`, `boards.token`, and `boards.updated_at` so DashboardService
      // and BoardStore caches invalidate immediately and UI clients never hit CONFLICT_REVISION.
      for (const [boardId, lastTaskId] of affectedBoards.entries()) {
        const bRow = db.prepare("SELECT revision FROM boards WHERE project_id = ?").get(boardId) as { revision?: number } | undefined;
        const nextRev = (bRow?.revision ?? 0) + 1;
        const nextToken = fastBoardToken(boardId, nextRev, lastTaskId, nowIso, "decision_sync");
        db.prepare("UPDATE boards SET revision = ?, token = ?, updated_at = ? WHERE project_id = ?").run(
          nextRev,
          nextToken,
          nowIso,
          boardId,
        );
      }

      if (syncedCount > 0) {
        registerAfterCommit(db, () => {
          deps.onEntityDirty?.();
          deps.stateBus?.emit([...affectedSpaces, "*"], "board");
          deps.stateBus?.emit([...affectedSpaces, "*"], "design");
        });
      }

      const handoverPrompt =
        results.length > 0
          ? [
              `设计稿「${input.designTitle}」（${ref}）已由用户拍板决策：`, // i18n-ignore
              `- 决策：${input.decision.title}（${input.decision.id}）`, // i18n-ignore
              `- 已选方案：${chosenLabel}${notePart}`, // i18n-ignore
              syncedCount > 0 ? `- 已自动同步至 ${syncedCount} 个关联任务快照。请按已拍板决策继续推进实施，严禁覆盖人类确认结果。` : "- 请按已拍板决策继续推进实施。", // i18n-ignore
            ].join("\n")
          : null;

      return { syncedCount, skippedLockedCount, tasks: results, handoverPrompt };
    });
  });

  return summary;
}
