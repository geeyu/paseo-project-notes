import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  fieldsSchema,
  noteVersionSchema,
  type BoardItem,
  type LockableTaskField,
  type NoteVersion,
  type WriteBoardInput,
} from "../../shared/schema";
import { t } from "../../shared/text";
import {
  transitionTaskState,
  type TaskLifecycleEvent,
  type TaskLifecycleState,
  type TaskTransitionActor,
} from "../statechart";
import { recordDomainEvent, type DomainEventInput } from "../unified-db";
import { promoteDirectChildrenIncremental, validateParent } from "./hierarchy";
import {
  BoardTooLarge,
  MAX_RECEIPTS,
  SINGLE,
  TASK_SELECT_COLUMNS,
  baseBoardOverheadBytes,
  boardItemToTaskColumns,
  boardReceiptScope,
  compactBoardBytes,
  deleteFtsByRowid,
  estimateTaskRowBytes,
  fastBoardToken,
  loadHistoryRows,
  loadReceipts,
  loadStoredItems,
  normalizeFields,
  storedItemSchema,
  stripItem,
  syncFtsItem,
  taskRowToBoardItem,
  versionKey,
  type BoardWriteOptions,
  type StoredItem,
  type TaskRow,
} from "./schema";

export interface ApplyBoardOperationParams {
  db: DatabaseSync;
  input: WriteBoardInput;
  hash: string;
  stableHash: string;
  maxFileBytes: number;
  options?: BoardWriteOptions;
}

export interface ApplyBoardOperationResult {
  projectId: string;
  revision: number;
  token: string;
  previousToken: string | null;
  approxBytes: number;
  itemId: string;
  replayed: boolean;
  touchedOtherProjects: string[];
  opType: WriteBoardInput["operation"]["type"];
  mutatedItem: BoardItem | null;
  reparentedItems: BoardItem[];
  purgedIds: string[];
}

/** Safety margin (160 KiB) covering worst-case active-item reserve (`4000 * 32 + 384`) + single-row delta slack. */
const NEAR_LIMIT_RESERVE_MARGIN_BYTES = 163_840;
const PROMPT_REJECTION_MESSAGE = "Prompts must be stored via PromptStore";

const INSERT_TASK_SQL = `
  INSERT INTO tasks (
    id, board_id, position, kind, title, body, status, work_type, priority, pinned,
    due, pool_id, repo_id, parent_id, tags_json, locked_fields_json, last_actor,
    origin, auto_summary, snapshot_json, last_auto_transition_json, reconcile_cursor_json,
    source_json, history_keys_json, history_count, revision, created_at, updated_at,
    completed_at, deleted_at
  ) VALUES (
    ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
    ?, ?, ?, ?, ?, ?, ?,
    ?, ?, ?, ?, ?,
    ?, ?, ?, ?, ?, ?,
    ?, ?
  )
`;

const UPDATE_TASK_SQL = `
  UPDATE tasks SET
    kind = ?, title = ?, body = ?, status = ?, work_type = ?, priority = ?, pinned = ?,
    due = ?, pool_id = ?, repo_id = ?, parent_id = ?, tags_json = ?, locked_fields_json = ?,
    last_actor = ?, origin = ?, auto_summary = ?, snapshot_json = ?, last_auto_transition_json = ?,
    reconcile_cursor_json = ?, source_json = ?, history_keys_json = ?, history_count = ?,
    revision = ?, updated_at = ?, completed_at = ?, deleted_at = ?
  WHERE board_id = ? AND id = ?
`;

function singleItemContentBytes(item: Pick<BoardItem, "deletedAt"> & Record<string, unknown>): number {
  return Buffer.byteLength(JSON.stringify({ ...fieldsSchema.parse(item), deletedAt: item.deletedAt }));
}

function receiptApproxBytes(requestId: string, hash: string, stableHash: string, itemId: string): number {
  return Buffer.byteLength(JSON.stringify({ requestId, hash, stableHash, itemId })) + 1;
}

function toTaskLifecycleEvent(
  from: TaskLifecycleState,
  to: TaskLifecycleState,
  actor: TaskTransitionActor,
  force: boolean,
): TaskLifecycleEvent {
  if (actor === "user" || force) {
    return { type: "MANUAL_OVERRIDE", target: to, actor, force };
  }
  if (to === "done") return { type: "COMPLETE", actor };
  if (to === "inbox") return { type: "MOVE_INBOX", actor };
  if (to === "todo") return { type: "REOPEN", target: "todo", actor };
  if (from === "done" && actor === "agent") {
    return { type: "REOPEN", target: "doing", actor };
  }
  return { type: "START_WORK", actor };
}

/**
 * Executes a single validated board mutation (create/update/delete/restore/purge/emptyTrash/restoreVersion/repairHistory)
 * inside an active SQLite `BEGIN IMMEDIATE` transaction onto normalized v2 relational tables (`boards`, `tasks`,
 * `tasks_fts`, `task_history`, `idempotency_receipts`, `domain_events`).
 */
export function applyBoardOperation(params: ApplyBoardOperationParams): ApplyBoardOperationResult {
  const { db, input, hash, stableHash, maxFileBytes, options } = params;
  const scope = boardReceiptScope(input.projectId);

  const boardRow = db
    .prepare("SELECT revision, token, approx_bytes FROM boards WHERE project_id = ?")
    .get(input.projectId) as { revision: number; token: string; approx_bytes: number } | undefined;
  if (boardRow && boardRow.approx_bytes > maxFileBytes) {
    throw new BoardTooLarge(SINGLE.tooLarge, boardRow.approx_bytes);
  }

  const existingReceipt = db
    .prepare("SELECT hash, stable_hash, entity_id FROM idempotency_receipts WHERE scope = ? AND request_id = ?")
    .get(scope, input.requestId) as { hash: string; stable_hash: string | null; entity_id: string } | undefined;
  if (existingReceipt) {
    if (existingReceipt.stable_hash ? existingReceipt.stable_hash !== stableHash : existingReceipt.hash !== hash) {
      throw new Error(t("serverStore.requestReused"));
    }
    const revision = boardRow?.revision ?? 0;
    const token = boardRow?.token ?? fastBoardToken(input.projectId, revision, existingReceipt.entity_id, "", "replay");
    const approxBytes = boardRow?.approx_bytes ?? 0;
    let replayedItem: BoardItem | null = null;
    if (existingReceipt.entity_id) {
      const row = db
        .prepare(`SELECT ${TASK_SELECT_COLUMNS} FROM tasks WHERE board_id = ? AND id = ?`)
        .get(input.projectId, existingReceipt.entity_id) as TaskRow | undefined;
      if (row) replayedItem = taskRowToBoardItem(row);
    }
    return {
      projectId: input.projectId,
      revision,
      token,
      previousToken: boardRow?.token ?? null,
      approxBytes,
      itemId: existingReceipt.entity_id,
      replayed: true,
      touchedOtherProjects: [],
      opType: input.operation.type,
      mutatedItem: replayedItem,
      reparentedItems: [],
      purgedIds: [],
    };
  }

  const previousRevision = boardRow?.revision ?? 0;
  const previousToken = boardRow?.token ?? null;
  const baseOverhead = baseBoardOverheadBytes(input.projectId);
  const prevApproxBytes = boardRow?.approx_bytes ?? baseOverhead;
  const now = new Date().toISOString();
  const op = input.operation;
  const touchedOtherProjects = new Set<string>();
  const purgedIds: string[] = [];
  let reparentedPairs: Array<{ before: BoardItem; after: BoardItem }> = [];
  let itemId = "";
  let mutatedItem: BoardItem | null = null;
  let beforeItemForContentCheck: BoardItem | null = null;
  let itemBytesDelta = 0;
  let historyCandidate: { itemId: string; version: NoteVersion; retainKeys: string[] } | null = null;
  let pendingDomainEvent: DomainEventInput | null = null;

  const nextRevision = previousRevision + 1;
  const ensureBoardRow = (seedItemId: string, seedApproxBytes: number): string => {
    const token = fastBoardToken(input.projectId, nextRevision, seedItemId, now, op.type);
    db.prepare(
      "INSERT INTO boards (project_id, revision, token, approx_bytes, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(project_id) DO UPDATE SET revision = excluded.revision, token = excluded.token, approx_bytes = excluded.approx_bytes, updated_at = excluded.updated_at",
    ).run(input.projectId, nextRevision, token, seedApproxBytes, now);
    return token;
  };

  let token: string;

  if (op.type === "create") {
    if (op.fields.kind === "prompt") {
      throw new Error(PROMPT_REJECTION_MESSAGE);
    }
    const countRow = db
      .prepare("SELECT COUNT(*) AS cnt, MIN(position) AS min_pos FROM tasks WHERE board_id = ?")
      .get(input.projectId) as { cnt: number; min_pos: number | null };
    if (countRow.cnt >= 4000) throw new Error(t("serverStore.noteLimit"));
    const rawParentId = op.fields.parentId ?? null;
    const normalized = normalizeFields({ ...op.fields });
    if (options?.deriveUserLocks) {
      if (normalized.lastActor === undefined) normalized.lastActor = "user";
      if (normalized.body.trim().length > 0) {
        normalized.lockedFields = [...new Set<LockableTaskField>([...(normalized.lockedFields ?? []), "body"])];
      }
    }
    if (rawParentId !== null) {
      validateParent(db, input.projectId, null, null, rawParentId, "task");
    }
    itemId = randomUUID();
    const created = storedItemSchema.parse({
      ...normalized,
      kind: "task",
      parentId: rawParentId,
      completedAt: normalized.status === "done" ? now : null,
      id: itemId,
      projectId: input.projectId,
      revision: 1,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
      historyCount: 0,
      historyKeys: [],
    });
    const cleanCreated = stripItem(created);
    itemBytesDelta = estimateTaskRowBytes(cleanCreated, []);

    // Upsert `boards` first so `tasks.board_id` FK is satisfied for newly created boards.
    token = ensureBoardRow(itemId, Math.max(baseOverhead, prevApproxBytes + itemBytesDelta));
    const pos = countRow.min_pos !== null && countRow.min_pos !== undefined ? countRow.min_pos - 1 : 0;
    const cols = boardItemToTaskColumns(cleanCreated, pos, []);
    const inserted = db.prepare(INSERT_TASK_SQL).run(
      cols.id,
      cols.board_id,
      cols.position,
      cols.kind,
      cols.title,
      cols.body,
      cols.status,
      cols.work_type,
      cols.priority,
      cols.pinned,
      cols.due,
      cols.pool_id,
      cols.repo_id,
      cols.parent_id,
      cols.tags_json,
      cols.locked_fields_json,
      cols.last_actor,
      cols.origin,
      cols.auto_summary,
      cols.snapshot_json,
      cols.last_auto_transition_json,
      cols.reconcile_cursor_json,
      cols.source_json,
      cols.history_keys_json,
      cols.history_count,
      cols.revision,
      cols.created_at,
      cols.updated_at,
      cols.completed_at,
      cols.deleted_at,
    );
    syncFtsItem(db, input.projectId, cleanCreated, {
      rowid: inserted.lastInsertRowid,
      skipDelete: true,
      wasActive: false,
    });
    mutatedItem = cleanCreated;
    pendingDomainEvent = {
      eventType: "task.created",
      aggregateType: "task",
      aggregateId: itemId,
      actor: cleanCreated.lastActor ?? "user",
      payload: {
        boardId: input.projectId,
        title: cleanCreated.title,
        status: cleanCreated.status,
        poolId: cleanCreated.poolId ?? null,
        parentId: cleanCreated.parentId ?? null,
        revision: cleanCreated.revision,
      },
      createdAt: now,
    };
  } else if (op.type === "emptyTrash") {
    if (previousRevision !== op.expectedRevision) throw new Error(t("serverStore.trashChanged"));
    const trashedRows = db
      .prepare(`SELECT rowid, ${TASK_SELECT_COLUMNS} FROM tasks WHERE board_id = ? AND deleted_at IS NOT NULL`)
      .all(input.projectId) as unknown as Array<TaskRow & { rowid: number | bigint }>;
    const removedTargets: Array<{ id: string; parentId: string | null; rowid: number | bigint }> = [];
    for (const row of trashedRows) {
      const parsed = taskRowToBoardItem(row);
      const keys = JSON.parse(row.history_keys_json) as string[];
      purgedIds.push(row.id);
      removedTargets.push({ id: row.id, parentId: parsed.parentId ?? null, rowid: row.rowid });
      itemBytesDelta -= estimateTaskRowBytes(parsed, keys);
    }
    const reparented = promoteDirectChildrenIncremental(db, input.projectId, removedTargets, now, touchedOtherProjects);
    reparentedPairs = reparented.reparentedCurrent;
    itemBytesDelta += reparented.currentBytesDelta;

    const delTask = db.prepare("DELETE FROM tasks WHERE board_id = ? AND id = ?");
    for (const target of removedTargets) {
      delTask.run(input.projectId, target.id);
      deleteFtsByRowid(db, input.projectId, target.id, target.rowid, false);
    }
    token = ensureBoardRow("", Math.max(baseOverhead, prevApproxBytes + itemBytesDelta));
    pendingDomainEvent = {
      eventType: "task.trash_emptied",
      aggregateType: "task",
      aggregateId: input.projectId,
      actor: "user",
      payload: {
        boardId: input.projectId,
        purgedIds,
        reparentedCount: reparentedPairs.length,
      },
      createdAt: now,
    };
  } else {
    itemId = op.id;
    const row = db
      .prepare(`SELECT rowid, ${TASK_SELECT_COLUMNS} FROM tasks WHERE board_id = ? AND id = ?`)
      .get(input.projectId, op.id) as (TaskRow & { rowid: number | bigint }) | undefined;
    if (!row) throw new Error(t("serverStore.missingNote"));
    const beforeClean = taskRowToBoardItem(row);
    const existingKeys = JSON.parse(row.history_keys_json) as string[];
    const existing: StoredItem = { ...beforeClean, historyKeys: existingKeys };
    if (existing.revision !== op.expectedRevision) throw new Error(t("serverStore.noteChanged"));
    if (op.type !== "restore" && op.type !== "purge" && op.type !== "repairHistory" && existing.deletedAt) {
      throw new Error(t("serverStore.noteTrashed"));
    }
    if (op.type === "restore" && !existing.deletedAt) throw new Error(t("serverStore.alreadyRestored"));

    const beforeRowBytes = estimateTaskRowBytes(beforeClean, existingKeys);

    if (op.type === "purge") {
      if (!existing.deletedAt) throw new Error(t("serverStore.trashFirst"));
      const reparented = promoteDirectChildrenIncremental(
        db,
        input.projectId,
        [{ id: existing.id, parentId: existing.parentId ?? null }],
        now,
        touchedOtherProjects,
      );
      reparentedPairs = reparented.reparentedCurrent;
      purgedIds.push(itemId);
      db.prepare("DELETE FROM tasks WHERE board_id = ? AND id = ?").run(input.projectId, itemId);
      deleteFtsByRowid(db, input.projectId, itemId, row.rowid, false);
      itemBytesDelta = -beforeRowBytes + reparented.currentBytesDelta;
      token = ensureBoardRow(itemId, Math.max(baseOverhead, prevApproxBytes + itemBytesDelta));
      pendingDomainEvent = {
        eventType: "task.purged",
        aggregateType: "task",
        aggregateId: itemId,
        actor: "user",
        payload: {
          boardId: input.projectId,
          reparentedCount: reparentedPairs.length,
        },
        createdAt: now,
      };
    } else if (op.type === "repairHistory") {
      const histRows = loadHistoryRows(db, input.projectId, itemId);
      const present = new Set(histRows.map(r => r.key));
      const repairedKeys = existingKeys.filter(key => present.has(key));
      const repaired: StoredItem = {
        ...existing,
        historyKeys: repairedKeys,
        historyCount: Math.min(10, repairedKeys.length),
        revision: existing.revision + 1,
        updatedAt: now,
      };
      const cleanRepaired = stripItem(repaired);
      db.prepare(
        "UPDATE tasks SET history_keys_json = ?, history_count = ?, revision = ?, updated_at = ? WHERE board_id = ? AND id = ?",
      ).run(
        JSON.stringify(repairedKeys),
        cleanRepaired.historyCount ?? 0,
        cleanRepaired.revision,
        cleanRepaired.updatedAt,
        input.projectId,
        itemId,
      );
      itemBytesDelta = estimateTaskRowBytes(cleanRepaired, repairedKeys) - beforeRowBytes;
      mutatedItem = cleanRepaired;
      token = ensureBoardRow(itemId, Math.max(baseOverhead, prevApproxBytes + itemBytesDelta));
    } else {
      beforeItemForContentCheck = beforeClean;
      let histRowsCache: Array<{ version: NoteVersion; key: string; protected: boolean }> | null = null;
      const getHistRows = () => (histRowsCache ??= loadHistoryRows(db, input.projectId, itemId));

      let version: NoteVersion | undefined;
      if (op.type === "restoreVersion") {
        const histRows = getHistRows();
        const present = new Set(histRows.map(r => r.key));
        if (existingKeys.some(key => !present.has(key))) throw new Error(t("serverStore.incompleteHistory"));
        const committedSet = new Set(existingKeys.slice(-10));
        const committedVersions = histRows
          .filter(r => committedSet.has(r.key))
          .map(r => r.version)
          .slice(-10);
        version = committedVersions.find(entry => entry.revision === op.revision);
        if (!version) throw new Error(t("serverStore.versionMissing"));
      }

      let changes: Record<string, unknown>;
      if (op.type === "update") {
        if (op.fields.kind === "prompt") {
          throw new Error(PROMPT_REJECTION_MESSAGE);
        }
        const patch = { ...op.fields };
        if (patch.kind === "idea") {
          patch.kind = "task";
          patch.status = "inbox";
          patch.completedAt = null;
        }

        const isNonUserActor = patch.lastActor === "reconciler" || patch.lastActor === "agent";
        const forced = options?.force === true;

        // Enforce human-owned `lockedFields` and protect human-authored `body` inside the atomic write boundary.
        if (isNonUserActor && !forced) {
          if (existing.lockedFields && existing.lockedFields.length > 0) {
            const lockedSet = new Set<LockableTaskField>(existing.lockedFields);
            if (lockedSet.has("title")) delete patch.title;
            if (lockedSet.has("body")) delete patch.body;
            if (lockedSet.has("poolId")) delete patch.poolId;
            if (lockedSet.has("repoId")) delete patch.repoId;
            if (lockedSet.has("workType")) delete patch.workType;
            if (lockedSet.has("priority")) delete patch.priority;
            if (lockedSet.has("status")) {
              delete patch.status;
              if (patch.lastAutoTransition && patch.lastAutoTransition.to !== existing.status) {
                delete patch.lastAutoTransition;
              }
            }
            if (patch.lockedFields !== undefined) {
              patch.lockedFields = [...new Set<LockableTaskField>([...existing.lockedFields, ...patch.lockedFields])];
            }
          }
          if (
            patch.body !== undefined
            && patch.body !== existing.body
            && existing.body.trim().length > 0
            && (existing.lastActor === "user" || existing.origin === "user")
          ) {
            delete patch.body;
          }
        }

        if (options?.deriveUserLocks && !isNonUserActor) {
          const nextLocked = new Set<LockableTaskField>(existing.lockedFields ?? []);
          if (patch.title !== undefined && patch.title !== existing.title) nextLocked.add("title");
          if (patch.body !== undefined && patch.body !== existing.body && patch.body.trim().length > 0) nextLocked.add("body");
          if (patch.poolId !== undefined && patch.poolId !== (existing.poolId ?? null)) nextLocked.add("poolId");
          if (patch.repoId !== undefined && patch.repoId !== (existing.repoId ?? null)) nextLocked.add("repoId");
          if (patch.workType !== undefined && patch.workType !== existing.workType) nextLocked.add("workType");
          if (patch.priority !== undefined && patch.priority !== existing.priority) nextLocked.add("priority");
          if (patch.status !== undefined && patch.status !== existing.status) nextLocked.add("status");
          if (patch.lockedFields === undefined && nextLocked.size > new Set(existing.lockedFields ?? []).size) {
            patch.lockedFields = [...nextLocked];
          }
          if (patch.lastActor === undefined) {
            patch.lastActor = "user";
          }
        }

        // Enforce Harel TaskLifecycle statechart (`TASK_TRANSITION_TABLE` + actor guards) on status transitions.
        if (patch.status !== undefined && patch.status !== existing.status) {
          const transitionActor: TaskTransitionActor = patch.lastActor ?? "user";
          const lifecycleEvent = toTaskLifecycleEvent(existing.status, patch.status, transitionActor, forced);
          const transition = transitionTaskState(existing.status, lifecycleEvent, {
            lockedFields: existing.lockedFields,
            force: forced,
          });
          if (!transition.allowed) {
            throw new Error(
              `Invalid task status transition from "${existing.status}" to "${patch.status}" for actor "${transitionActor}" (${transition.reason})`,
            );
          }
        }

        if (
          options?.clearAutoTransitionOnStatus
          && patch.status !== undefined
          && patch.status !== existing.status
          && patch.lastAutoTransition === undefined
        ) {
          patch.lastAutoTransition = null;
        }

        const nextStatus = patch.status ?? existing.status;
        if (patch.parentId !== undefined && patch.parentId !== null) {
          validateParent(db, input.projectId, null, existing.id, patch.parentId, "task");
        }
        const completedAt =
          patch.status === undefined
            ? nextStatus === "done"
              ? existing.completedAt ?? null
              : null
            : existing.status !== "done" && nextStatus === "done"
              ? now
              : existing.status === "done" && nextStatus !== "done"
                ? null
                : existing.completedAt ?? null;
        changes = { ...patch, kind: "task", completedAt };
      } else if (version) {
        if (version.kind === "prompt") {
          throw new Error(PROMPT_REJECTION_MESSAGE);
        }
        const rawRestored = fieldsSchema.parse(version);
        const rawRestoredParent = rawRestored.parentId ?? null;
        const restored = normalizeFields({ ...rawRestored });
        // Gracefully degrade missing/deleted/cyclic parentId to null instead of blocking version recovery.
        let nextParentId = rawRestoredParent;
        if (nextParentId !== null) {
          try {
            validateParent(db, input.projectId, null, existing.id, nextParentId, "task");
          } catch {
            nextParentId = null;
          }
        }
        const completedAt = restored.status === "done" ? restored.completedAt ?? now : null;
        changes = { ...restored, kind: "task", parentId: nextParentId, completedAt };
      } else if (op.type === "delete") {
        const reparented = promoteDirectChildrenIncremental(
          db,
          input.projectId,
          [{ id: existing.id, parentId: existing.parentId ?? null }],
          now,
          touchedOtherProjects,
        );
        reparentedPairs = reparented.reparentedCurrent;
        itemBytesDelta += reparented.currentBytesDelta;
        changes = { deletedAt: now };
      } else {
        // restore from trash: clear dangling/cyclic parentId safely instead of failing recovery.
        let nextParentId = existing.parentId ?? null;
        if (nextParentId !== null) {
          try {
            validateParent(db, input.projectId, null, existing.id, nextParentId, "task");
          } catch {
            nextParentId = null;
          }
        }
        changes = { deletedAt: null, parentId: nextParentId };
      }

      const contentChanged =
        ("title" in changes && changes.title !== existing.title)
        || ("body" in changes && changes.body !== existing.body)
        || ("kind" in changes && changes.kind !== existing.kind);
      let nextKeys = existingKeys;
      let nextHistoryCount = existing.historyCount ?? existingKeys.length;
      if (contentChanged) {
        const histRows = getHistRows();
        const present = new Set(histRows.map(r => r.key));
        if (existingKeys.some(key => !present.has(key))) throw new Error(t("serverStore.incompleteHistory"));
        const candidate = noteVersionSchema.parse(existing);
        const candidateKey = versionKey(candidate);
        nextKeys = [...new Set([...existingKeys, candidateKey])].slice(-10);
        nextHistoryCount = nextKeys.length;
        historyCandidate = { itemId, version: candidate, retainKeys: nextKeys };
      }

      const updated = storedItemSchema.parse({
        ...existing,
        ...changes,
        kind: "task",
        historyKeys: nextKeys,
        historyCount: nextHistoryCount,
        revision: existing.revision + 1,
        updatedAt: now,
      });
      normalizeFields(updated);
      const cleanUpdated = stripItem(updated);
      itemBytesDelta += estimateTaskRowBytes(cleanUpdated, nextKeys) - beforeRowBytes;

      const cols = boardItemToTaskColumns(cleanUpdated, row.position, nextKeys);
      db.prepare(UPDATE_TASK_SQL).run(
        cols.kind,
        cols.title,
        cols.body,
        cols.status,
        cols.work_type,
        cols.priority,
        cols.pinned,
        cols.due,
        cols.pool_id,
        cols.repo_id,
        cols.parent_id,
        cols.tags_json,
        cols.locked_fields_json,
        cols.last_actor,
        cols.origin,
        cols.auto_summary,
        cols.snapshot_json,
        cols.last_auto_transition_json,
        cols.reconcile_cursor_json,
        cols.source_json,
        cols.history_keys_json,
        cols.history_count,
        cols.revision,
        cols.updated_at,
        cols.completed_at,
        cols.deleted_at,
        input.projectId,
        itemId,
      );

      // Conditional O(log N) FTS5 sync: skip completely when title, body, and deletedAt are unchanged.
      const ftsChanged =
        beforeClean.title !== cleanUpdated.title
        || beforeClean.body !== cleanUpdated.body
        || beforeClean.deletedAt !== cleanUpdated.deletedAt;
      if (ftsChanged) {
        syncFtsItem(db, input.projectId, cleanUpdated, {
          rowid: row.rowid,
          wasActive: beforeClean.deletedAt === null,
        });
      }

      mutatedItem = cleanUpdated;
      token = ensureBoardRow(itemId, Math.max(baseOverhead, prevApproxBytes + itemBytesDelta));

      if (op.type === "update") {
        pendingDomainEvent = {
          eventType: "task.updated",
          aggregateType: "task",
          aggregateId: itemId,
          actor: cleanUpdated.lastActor ?? "user",
          payload: {
            boardId: input.projectId,
            revision: cleanUpdated.revision,
            statusFrom: beforeClean.status,
            statusTo: cleanUpdated.status,
            changedFields: Object.keys(changes).filter(k => k !== "kind"),
          },
          createdAt: now,
        };
      } else if (op.type === "restoreVersion") {
        pendingDomainEvent = {
          eventType: "task.version_restored",
          aggregateType: "task",
          aggregateId: itemId,
          actor: "user",
          payload: {
            boardId: input.projectId,
            fromRevision: op.revision,
            revision: cleanUpdated.revision,
          },
          createdAt: now,
        };
      } else if (op.type === "delete") {
        pendingDomainEvent = {
          eventType: "task.deleted",
          aggregateType: "task",
          aggregateId: itemId,
          actor: "user",
          payload: {
            boardId: input.projectId,
            revision: cleanUpdated.revision,
            deletedAt: cleanUpdated.deletedAt,
            reparentedCount: reparentedPairs.length,
          },
          createdAt: now,
        };
      } else if (op.type === "restore") {
        pendingDomainEvent = {
          eventType: "task.restored",
          aggregateType: "task",
          aggregateId: itemId,
          actor: "user",
          payload: {
            boardId: input.projectId,
            revision: cleanUpdated.revision,
            parentId: cleanUpdated.parentId ?? null,
          },
          createdAt: now,
        };
      }
    }
  }

  if (historyCandidate) {
    const key = versionKey(historyCandidate.version);
    db.prepare(
      "INSERT OR IGNORE INTO task_history (board_id, task_id, version_key, version_json, protected) VALUES (?, ?, ?, ?, 0)",
    ).run(input.projectId, historyCandidate.itemId, key, JSON.stringify(historyCandidate.version));
    const retainSet = new Set(historyCandidate.retainKeys);
    const existingHist = db
      .prepare("SELECT seq, version_key, protected FROM task_history WHERE task_id = ?")
      .all(historyCandidate.itemId) as Array<{
      seq: number;
      version_key: string;
      protected: number;
    }>;
    const delSeq = db.prepare("DELETE FROM task_history WHERE seq = ?");
    for (const histRow of existingHist) {
      if (histRow.protected === 0 && !retainSet.has(histRow.version_key)) delSeq.run(histRow.seq);
    }
  }

  const addedReceiptBytes = receiptApproxBytes(input.requestId, hash, stableHash, itemId);
  const optimisticApprox = Math.max(baseOverhead, prevApproxBytes + itemBytesDelta + addedReceiptBytes);
  const nearLimit =
    optimisticApprox >= Math.floor(maxFileBytes * 0.85)
    || optimisticApprox + NEAR_LIMIT_RESERVE_MARGIN_BYTES >= maxFileBytes;

  let approxBytes: number;
  if (nearLimit) {
    const allItems = loadStoredItems(db, input.projectId);
    const existingReceipts = loadReceipts(db, input.projectId);
    const nextReceipts = [...existingReceipts, { requestId: input.requestId, hash, stableHash, itemId }].slice(
      -MAX_RECEIPTS,
    );
    let contentDelta = 0;
    if (op.type !== "create" && beforeItemForContentCheck && mutatedItem) {
      contentDelta =
        singleItemContentBytes(mutatedItem) - singleItemContentBytes(beforeItemForContentCheck);
      for (const pair of reparentedPairs) {
        contentDelta += singleItemContentBytes(pair.after) - singleItemContentBytes(pair.before);
      }
    }
    const cleanup =
      op.type === "delete"
      || op.type === "purge"
      || op.type === "emptyTrash"
      || op.type === "restore"
      || op.type === "repairHistory"
      || (op.type !== "create" && contentDelta <= 0);
    const reserve = cleanup ? 0 : allItems.filter(item => item.deletedAt === null).length * 32 + 384;
    approxBytes = compactBoardBytes(input.projectId, nextRevision, allItems, nextReceipts);
    while (cleanup && approxBytes > maxFileBytes && nextReceipts.length > 1) {
      nextReceipts.shift();
      approxBytes = compactBoardBytes(input.projectId, nextRevision, allItems, nextReceipts);
    }
    if (approxBytes + reserve > maxFileBytes) {
      throw new Error(op.type === "restore" ? t("serverStore.restoreLimit") : t("serverStore.storageLimit"));
    }
    if (nextReceipts.length < existingReceipts.length + 1) {
      db.prepare("DELETE FROM idempotency_receipts WHERE scope = ?").run(scope);
      const insReceipt = db.prepare(
        "INSERT INTO idempotency_receipts (scope, request_id, hash, stable_hash, entity_id) VALUES (?, ?, ?, ?, ?)",
      );
      for (const r of nextReceipts) {
        insReceipt.run(scope, r.requestId, r.hash, r.stableHash ?? null, r.itemId);
      }
    } else {
      db.prepare(
        "INSERT INTO idempotency_receipts (scope, request_id, hash, stable_hash, entity_id) VALUES (?, ?, ?, ?, ?)",
      ).run(scope, input.requestId, hash, stableHash, itemId);
      db.prepare(
        "DELETE FROM idempotency_receipts WHERE scope = ? AND seq NOT IN (SELECT seq FROM idempotency_receipts WHERE scope = ? ORDER BY seq DESC LIMIT ?)",
      ).run(scope, scope, MAX_RECEIPTS);
    }
  } else {
    db.prepare(
      "INSERT INTO idempotency_receipts (scope, request_id, hash, stable_hash, entity_id) VALUES (?, ?, ?, ?, ?)",
    ).run(scope, input.requestId, hash, stableHash, itemId);
    const trimRes = db
      .prepare(
        "DELETE FROM idempotency_receipts WHERE scope = ? AND seq NOT IN (SELECT seq FROM idempotency_receipts WHERE scope = ? ORDER BY seq DESC LIMIT ?)",
      )
      .run(scope, scope, MAX_RECEIPTS);
    const receiptDelta = Number(trimRes.changes) > 0 ? 0 : addedReceiptBytes;
    approxBytes = Math.max(baseOverhead, prevApproxBytes + itemBytesDelta + receiptDelta);
    if (approxBytes > maxFileBytes) {
      throw new Error(op.type === "restore" ? t("serverStore.restoreLimit") : t("serverStore.storageLimit"));
    }
  }

  db.prepare("UPDATE boards SET approx_bytes = ? WHERE project_id = ?").run(approxBytes, input.projectId);

  if (pendingDomainEvent) {
    recordDomainEvent(db, pendingDomainEvent);
  }

  return {
    projectId: input.projectId,
    revision: nextRevision,
    token,
    previousToken,
    approxBytes,
    itemId,
    replayed: false,
    touchedOtherProjects: [...touchedOtherProjects],
    opType: op.type,
    mutatedItem,
    reparentedItems: reparentedPairs.map(pair => pair.after),
    purgedIds,
  };
}
