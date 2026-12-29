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
import { promoteDirectChildrenIncremental, validateParent } from "./hierarchy";
import {
  BoardTooLarge,
  MAX_RECEIPTS,
  SINGLE,
  baseBoardOverheadBytes,
  compactBoardBytes,
  deleteFtsByRowid,
  fastBoardToken,
  loadHistoryRows,
  loadReceipts,
  loadStoredItems,
  normalizeFields,
  parseItem,
  storedItemSchema,
  stripItem,
  syncFtsItem,
  versionKey,
  type BoardWriteOptions,
  type StoredItem,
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

function singleItemContentBytes(item: Pick<BoardItem, "deletedAt"> & Record<string, unknown>): number {
  return Buffer.byteLength(JSON.stringify({ ...fieldsSchema.parse(item), deletedAt: item.deletedAt }));
}

function receiptApproxBytes(requestId: string, hash: string, stableHash: string, itemId: string): number {
  return Buffer.byteLength(JSON.stringify({ requestId, hash, stableHash, itemId })) + 1;
}

/**
 * Executes a single validated board mutation (create/update/delete/restore/purge/emptyTrash/restoreVersion/repairHistory)
 * inside an active SQLite `BEGIN IMMEDIATE` transaction using O(1) single-row incremental reads & writes,
 * enforcing idempotency receipts, optimistic revisions, O(depth) parent/child hierarchy invariants,
 * conditional O(log N) FTS5 sync, and byte storage limits.
 */
export function applyBoardOperation(params: ApplyBoardOperationParams): ApplyBoardOperationResult {
  const { db, input, hash, stableHash, maxFileBytes, options } = params;

  const boardRow = db
    .prepare("SELECT revision, token, approx_bytes FROM boards WHERE project_id = ?")
    .get(input.projectId) as { revision: number; token: string; approx_bytes: number } | undefined;
  if (boardRow && boardRow.approx_bytes > maxFileBytes) {
    throw new BoardTooLarge(SINGLE.tooLarge, boardRow.approx_bytes);
  }

  const existingReceipt = db
    .prepare("SELECT hash, stable_hash, item_id FROM receipts WHERE project_id = ? AND request_id = ?")
    .get(input.projectId, input.requestId) as { hash: string; stable_hash: string | null; item_id: string } | undefined;
  if (existingReceipt) {
    if (existingReceipt.stable_hash ? existingReceipt.stable_hash !== stableHash : existingReceipt.hash !== hash) {
      throw new Error(t("serverStore.requestReused"));
    }
    const revision = boardRow?.revision ?? 0;
    const token = boardRow?.token ?? fastBoardToken(input.projectId, revision, existingReceipt.item_id, "", "replay");
    const approxBytes = boardRow?.approx_bytes ?? 0;
    let replayedItem: BoardItem | null = null;
    if (existingReceipt.item_id) {
      const row = db
        .prepare("SELECT item_json FROM items WHERE project_id = ? AND item_id = ?")
        .get(input.projectId, existingReceipt.item_id) as { item_json: string } | undefined;
      if (row) replayedItem = parseItem(row.item_json);
    }
    return {
      projectId: input.projectId,
      revision,
      token,
      previousToken: boardRow?.token ?? null,
      approxBytes,
      itemId: existingReceipt.item_id,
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
    const countRow = db
      .prepare("SELECT COUNT(*) AS cnt, MIN(position) AS min_pos FROM items WHERE project_id = ?")
      .get(input.projectId) as { cnt: number; min_pos: number | null };
    if (countRow.cnt >= 4000) throw new Error(t("serverStore.noteLimit"));
    const rawParentId = op.fields.parentId ?? null;
    const normalized = normalizeFields({ ...op.fields });
    if (options?.deriveUserLocks && normalized.kind === "task" && normalized.lastActor === undefined) {
      normalized.lastActor = "user";
    }
    if (rawParentId !== null) {
      validateParent(db, input.projectId, null, null, rawParentId, normalized.kind);
    }
    itemId = randomUUID();
    const created = storedItemSchema.parse({
      ...normalized,
      parentId: normalized.kind === "prompt" ? null : rawParentId,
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
    const afterItemJson = JSON.stringify(cleanCreated);
    const afterHistoryKeysJson = "[]";
    itemBytesDelta = Buffer.byteLength(afterItemJson) + Buffer.byteLength(afterHistoryKeysJson) + 20;

    // Upsert `boards` first so `items.project_id` FK is satisfied for newly created boards.
    token = ensureBoardRow(itemId, Math.max(baseOverhead, prevApproxBytes + itemBytesDelta));
    const pos = countRow.min_pos !== null && countRow.min_pos !== undefined ? countRow.min_pos - 1 : 0;
    const inserted = db
      .prepare(
        "INSERT INTO items (project_id, item_id, position, item_json, history_keys_json, deleted_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(input.projectId, created.id, pos, afterItemJson, afterHistoryKeysJson, created.deletedAt, created.updatedAt);
    syncFtsItem(db, input.projectId, cleanCreated, {
      rowid: inserted.lastInsertRowid,
      skipDelete: true,
      wasActive: false,
    });
    mutatedItem = cleanCreated;
  } else if (op.type === "emptyTrash") {
    if (previousRevision !== op.expectedRevision) throw new Error(t("serverStore.trashChanged"));
    const trashedRows = db
      .prepare("SELECT rowid, item_id, item_json, history_keys_json FROM items WHERE project_id = ? AND deleted_at IS NOT NULL")
      .all(input.projectId) as Array<{
      rowid: number | bigint;
      item_id: string;
      item_json: string;
      history_keys_json: string;
    }>;
    const removedTargets: Array<{ id: string; parentId: string | null; rowid: number | bigint }> = [];
    for (const row of trashedRows) {
      const parsed = parseItem(row.item_json);
      purgedIds.push(row.item_id);
      removedTargets.push({ id: row.item_id, parentId: parsed.parentId ?? null, rowid: row.rowid });
      itemBytesDelta -= Buffer.byteLength(row.item_json) + Buffer.byteLength(row.history_keys_json) + 20;
    }
    const reparented = promoteDirectChildrenIncremental(db, input.projectId, removedTargets, now, touchedOtherProjects);
    reparentedPairs = reparented.reparentedCurrent;
    itemBytesDelta += reparented.currentBytesDelta;

    const delItem = db.prepare("DELETE FROM items WHERE project_id = ? AND item_id = ?");
    const delHist = db.prepare("DELETE FROM item_history WHERE project_id = ? AND item_id = ?");
    for (const target of removedTargets) {
      delItem.run(input.projectId, target.id);
      delHist.run(input.projectId, target.id);
      deleteFtsByRowid(db, input.projectId, target.id, target.rowid, false);
    }
    token = ensureBoardRow("", Math.max(baseOverhead, prevApproxBytes + itemBytesDelta));
  } else {
    itemId = op.id;
    const row = db
      .prepare("SELECT rowid, position, item_json, history_keys_json FROM items WHERE project_id = ? AND item_id = ?")
      .get(input.projectId, op.id) as
      | { rowid: number | bigint; position: number; item_json: string; history_keys_json: string }
      | undefined;
    if (!row) throw new Error(t("serverStore.missingNote"));
    const beforeClean = parseItem(row.item_json);
    const existingKeys = JSON.parse(row.history_keys_json) as string[];
    const existing: StoredItem = { ...beforeClean, historyKeys: existingKeys };
    if (existing.revision !== op.expectedRevision) throw new Error(t("serverStore.noteChanged"));
    if (op.type !== "restore" && op.type !== "purge" && op.type !== "repairHistory" && existing.deletedAt) {
      throw new Error(t("serverStore.noteTrashed"));
    }
    if (op.type === "restore" && !existing.deletedAt) throw new Error(t("serverStore.alreadyRestored"));

    const beforeRowBytes = Buffer.byteLength(row.item_json) + Buffer.byteLength(row.history_keys_json);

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
      db.prepare("DELETE FROM items WHERE project_id = ? AND item_id = ?").run(input.projectId, itemId);
      db.prepare("DELETE FROM item_history WHERE project_id = ? AND item_id = ?").run(input.projectId, itemId);
      deleteFtsByRowid(db, input.projectId, itemId, row.rowid, false);
      itemBytesDelta = -(beforeRowBytes + 20) + reparented.currentBytesDelta;
      token = ensureBoardRow(itemId, Math.max(baseOverhead, prevApproxBytes + itemBytesDelta));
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
      const afterItemJson = JSON.stringify(cleanRepaired);
      const afterHistoryKeysJson = JSON.stringify(repairedKeys);
      db.prepare(
        "UPDATE items SET item_json = ?, history_keys_json = ?, deleted_at = ?, updated_at = ? WHERE project_id = ? AND item_id = ?",
      ).run(afterItemJson, afterHistoryKeysJson, cleanRepaired.deletedAt, cleanRepaired.updatedAt, input.projectId, itemId);
      itemBytesDelta = Buffer.byteLength(afterItemJson) + Buffer.byteLength(afterHistoryKeysJson) - beforeRowBytes;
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
        const patch = { ...op.fields };
        if (patch.kind === "idea") {
          patch.kind = "task";
          patch.status = "inbox";
        }
        if (existing.kind === "task") {
          if (options?.deriveUserLocks) {
            const nextLocked = new Set<LockableTaskField>(existing.lockedFields ?? []);
            if (patch.title !== undefined && patch.title !== existing.title) nextLocked.add("title");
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
          if (
            options?.clearAutoTransitionOnStatus
            && patch.status !== undefined
            && patch.status !== existing.status
            && patch.lastAutoTransition === undefined
          ) {
            patch.lastAutoTransition = null;
          }
        }
        const nextKind = patch.kind ?? existing.kind;
        const nextStatus = patch.status ?? existing.status;
        if (patch.parentId !== undefined && patch.parentId !== null) {
          validateParent(db, input.projectId, null, existing.id, patch.parentId, nextKind);
        } else if (nextKind === "prompt" && (existing.parentId ?? null) !== null && patch.parentId === undefined) {
          patch.parentId = null;
        }
        if (existing.kind !== "prompt" && nextKind === "prompt") {
          const reparented = promoteDirectChildrenIncremental(
            db,
            input.projectId,
            [{ id: existing.id, parentId: existing.parentId ?? null }],
            now,
            touchedOtherProjects,
          );
          reparentedPairs = reparented.reparentedCurrent;
          itemBytesDelta += reparented.currentBytesDelta;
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
        changes = { ...patch, completedAt };
      } else if (version) {
        const rawRestored = fieldsSchema.parse(version);
        const rawRestoredParent = rawRestored.parentId ?? null;
        const restored = normalizeFields({ ...rawRestored });
        // Gracefully degrade missing/deleted/prompt/cyclic parentId to null instead of blocking version recovery.
        let nextParentId = restored.kind === "prompt" ? null : rawRestoredParent;
        if (nextParentId !== null) {
          try {
            validateParent(db, input.projectId, null, existing.id, nextParentId, restored.kind);
          } catch {
            nextParentId = null;
          }
        }
        if (existing.kind !== "prompt" && restored.kind === "prompt") {
          const reparented = promoteDirectChildrenIncremental(
            db,
            input.projectId,
            [{ id: existing.id, parentId: existing.parentId ?? null }],
            now,
            touchedOtherProjects,
          );
          reparentedPairs = reparented.reparentedCurrent;
          itemBytesDelta += reparented.currentBytesDelta;
        }
        const completedAt = restored.status === "done" ? restored.completedAt ?? now : null;
        changes = { ...restored, parentId: nextParentId, completedAt };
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
            validateParent(db, input.projectId, null, existing.id, nextParentId, existing.kind);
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
      let nextHistoryCount = existing.historyCount;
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
        historyKeys: nextKeys,
        ...(nextHistoryCount !== undefined ? { historyCount: nextHistoryCount } : {}),
        revision: existing.revision + 1,
        updatedAt: now,
      });
      normalizeFields(updated);
      const cleanUpdated = stripItem(updated);
      const afterItemJson = JSON.stringify(cleanUpdated);
      const afterHistoryKeysJson = JSON.stringify(nextKeys);
      itemBytesDelta += Buffer.byteLength(afterItemJson) + Buffer.byteLength(afterHistoryKeysJson) - beforeRowBytes;

      db.prepare(
        "UPDATE items SET item_json = ?, history_keys_json = ?, deleted_at = ?, updated_at = ? WHERE project_id = ? AND item_id = ?",
      ).run(afterItemJson, afterHistoryKeysJson, cleanUpdated.deletedAt, cleanUpdated.updatedAt, input.projectId, itemId);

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
    }
  }

  if (historyCandidate) {
    const key = versionKey(historyCandidate.version);
    db.prepare(
      "INSERT OR IGNORE INTO item_history (project_id, item_id, version_key, version_json, protected) VALUES (?, ?, ?, ?, 0)",
    ).run(input.projectId, historyCandidate.itemId, key, JSON.stringify(historyCandidate.version));
    const retainSet = new Set(historyCandidate.retainKeys);
    const existingHist = db
      .prepare("SELECT seq, version_key, protected FROM item_history WHERE project_id = ? AND item_id = ?")
      .all(input.projectId, historyCandidate.itemId) as Array<{
      seq: number;
      version_key: string;
      protected: number;
    }>;
    const delSeq = db.prepare("DELETE FROM item_history WHERE seq = ?");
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
      db.prepare("DELETE FROM receipts WHERE project_id = ?").run(input.projectId);
      const insReceipt = db.prepare(
        "INSERT INTO receipts (project_id, request_id, hash, stable_hash, item_id) VALUES (?, ?, ?, ?, ?)",
      );
      for (const r of nextReceipts) insReceipt.run(input.projectId, r.requestId, r.hash, r.stableHash ?? null, r.itemId);
    } else {
      db.prepare("INSERT INTO receipts (project_id, request_id, hash, stable_hash, item_id) VALUES (?, ?, ?, ?, ?)").run(
        input.projectId,
        input.requestId,
        hash,
        stableHash,
        itemId,
      );
      db.prepare(
        "DELETE FROM receipts WHERE project_id = ? AND seq NOT IN (SELECT seq FROM receipts WHERE project_id = ? ORDER BY seq DESC LIMIT ?)",
      ).run(input.projectId, input.projectId, MAX_RECEIPTS);
    }
  } else {
    db.prepare("INSERT INTO receipts (project_id, request_id, hash, stable_hash, item_id) VALUES (?, ?, ?, ?, ?)").run(
      input.projectId,
      input.requestId,
      hash,
      stableHash,
      itemId,
    );
    const trimRes = db
      .prepare(
        "DELETE FROM receipts WHERE project_id = ? AND seq NOT IN (SELECT seq FROM receipts WHERE project_id = ? ORDER BY seq DESC LIMIT ?)",
      )
      .run(input.projectId, input.projectId, MAX_RECEIPTS);
    const receiptDelta = Number(trimRes.changes) > 0 ? 0 : addedReceiptBytes;
    approxBytes = Math.max(baseOverhead, prevApproxBytes + itemBytesDelta + receiptDelta);
    if (approxBytes > maxFileBytes) {
      throw new Error(op.type === "restore" ? t("serverStore.restoreLimit") : t("serverStore.storageLimit"));
    }
  }

  db.prepare("UPDATE boards SET approx_bytes = ? WHERE project_id = ?").run(approxBytes, input.projectId);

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
