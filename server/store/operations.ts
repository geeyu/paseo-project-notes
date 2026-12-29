import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  fieldsSchema,
  noteVersionSchema,
  type BoardSnapshot,
  type LockableTaskField,
  type NoteVersion,
  type WriteBoardInput,
} from "../../shared/schema";
import { t } from "../../shared/text";
import { promoteDirectChildren, validateParent } from "./hierarchy";
import {
  BoardTooLarge,
  MAX_RECEIPTS,
  SINGLE,
  boardToken,
  compactBoardBytes,
  loadHistoryRows,
  loadReceipts,
  loadStoredItems,
  normalizeFields,
  storedItemSchema,
  stripItem,
  syncFtsItem,
  versionKey,
  type BoardWriteOptions,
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
  board: BoardSnapshot;
  token: string;
  itemId: string;
  replayed: boolean;
  touchedOtherProjects: string[];
}

/**
 * Executes a single validated board mutation (create/update/delete/restore/purge/emptyTrash/restoreVersion/repairHistory)
 * inside an active SQLite `BEGIN IMMEDIATE` transaction, enforcing idempotency receipts, optimistic revisions,
 * parent/child hierarchy invariants, FTS5 sync, and byte storage limits.
 */
export function applyBoardOperation(params: ApplyBoardOperationParams): ApplyBoardOperationResult {
  const { db, input, hash, stableHash, maxFileBytes, options } = params;

  const boardRow = db
    .prepare("SELECT revision, approx_bytes FROM boards WHERE project_id = ?")
    .get(input.projectId) as { revision: number; approx_bytes: number } | undefined;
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
    const items = loadStoredItems(db, input.projectId).map(stripItem);
    const revision = boardRow?.revision ?? 0;
    const snapshot: BoardSnapshot = { projectId: input.projectId, revision, items };
    return {
      board: snapshot,
      token: boardToken(input.projectId, revision, items),
      itemId: existingReceipt.item_id,
      replayed: true,
      touchedOtherProjects: [],
    };
  }

  let items = loadStoredItems(db, input.projectId);
  let revision = boardRow?.revision ?? 0;
  const receipts = loadReceipts(db, input.projectId);
  const contentSize = (list: readonly { deletedAt: string | null }[]) =>
    Buffer.byteLength(JSON.stringify(list.map(item => ({ ...fieldsSchema.parse(item), deletedAt: item.deletedAt }))));
  const beforeContentBytes = contentSize(items);
  const now = new Date().toISOString();
  const op = input.operation;
  let itemId: string;
  const purgedIds: string[] = [];
  const reparentedIds: string[] = [];
  const touchedOtherProjects = new Set<string>();
  let historyCandidate: { itemId: string; version: NoteVersion; retainKeys: string[] } | null = null;

  if (op.type === "create") {
    if (items.length >= 4000) throw new Error(t("serverStore.noteLimit"));
    const rawParentId = op.fields.parentId ?? null;
    const normalized = normalizeFields({ ...op.fields });
    if (options?.deriveUserLocks && normalized.kind === "task" && normalized.lastActor === undefined) {
      normalized.lastActor = "user";
    }
    if (rawParentId !== null) {
      validateParent(db, input.projectId, items, null, rawParentId, normalized.kind);
    }
    const created = {
      ...normalized,
      parentId: normalized.kind === "prompt" ? null : rawParentId,
      completedAt: normalized.status === "done" ? now : null,
    };
    itemId = randomUUID();
    items.unshift(
      storedItemSchema.parse({
        ...created,
        id: itemId,
        projectId: input.projectId,
        revision: 1,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
        historyCount: 0,
        historyKeys: [],
      }),
    );
  } else if (op.type === "emptyTrash") {
    if (revision !== op.expectedRevision) throw new Error(t("serverStore.trashChanged"));
    const removedItems = items.filter(item => item.deletedAt !== null);
    purgedIds.push(...removedItems.map(item => item.id));
    itemId = "";
    promoteDirectChildren(db, input.projectId, items, removedItems, now, reparentedIds, touchedOtherProjects);
    items = items.filter(item => item.deletedAt === null);
  } else {
    itemId = op.id;
    const index = items.findIndex(x => x.id === op.id);
    if (index < 0) throw new Error(t("serverStore.missingNote"));
    const existing = items[index]!;
    if (existing.revision !== op.expectedRevision) throw new Error(t("serverStore.noteChanged"));
    if (op.type !== "restore" && op.type !== "purge" && op.type !== "repairHistory" && existing.deletedAt) {
      throw new Error(t("serverStore.noteTrashed"));
    }
    if (op.type === "restore" && !existing.deletedAt) throw new Error(t("serverStore.alreadyRestored"));

    if (op.type === "purge") {
      if (!existing.deletedAt) throw new Error(t("serverStore.trashFirst"));
      promoteDirectChildren(db, input.projectId, items, [existing], now, reparentedIds, touchedOtherProjects);
      purgedIds.push(itemId);
      items.splice(index, 1);
    } else if (op.type === "repairHistory") {
      const histRows = loadHistoryRows(db, input.projectId, itemId);
      const present = new Set(histRows.map(r => r.key));
      existing.historyKeys = (existing.historyKeys ?? []).filter(key => present.has(key));
      existing.historyCount = Math.min(10, existing.historyKeys.length);
      existing.revision++;
      existing.updatedAt = now;
    } else {
      const histRows = loadHistoryRows(db, input.projectId, itemId);
      const present = new Set(histRows.map(r => r.key));
      const expectedKeys = existing.historyKeys ?? [];
      let version: NoteVersion | undefined;
      if (op.type === "restoreVersion") {
        if (expectedKeys.some(key => !present.has(key))) throw new Error(t("serverStore.incompleteHistory"));
        const committedSet = new Set(expectedKeys.slice(-10));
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
          validateParent(db, input.projectId, items, existing.id, patch.parentId, nextKind);
        } else if (nextKind === "prompt" && (existing.parentId ?? null) !== null && patch.parentId === undefined) {
          patch.parentId = null;
        }
        if (existing.kind !== "prompt" && nextKind === "prompt") {
          promoteDirectChildren(db, input.projectId, items, [existing], now, reparentedIds, touchedOtherProjects);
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
            validateParent(db, input.projectId, items, existing.id, nextParentId, restored.kind);
          } catch {
            nextParentId = null;
          }
        }
        if (existing.kind !== "prompt" && restored.kind === "prompt") {
          promoteDirectChildren(db, input.projectId, items, [existing], now, reparentedIds, touchedOtherProjects);
        }
        const completedAt = restored.status === "done" ? restored.completedAt ?? now : null;
        changes = { ...restored, parentId: nextParentId, completedAt };
      } else if (op.type === "delete") {
        promoteDirectChildren(db, input.projectId, items, [existing], now, reparentedIds, touchedOtherProjects);
        changes = { deletedAt: now };
      } else {
        // restore from trash: clear dangling/cyclic parentId safely instead of failing recovery.
        let nextParentId = existing.parentId ?? null;
        if (nextParentId !== null) {
          try {
            validateParent(db, input.projectId, items, existing.id, nextParentId, existing.kind);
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
      if (contentChanged) {
        if (expectedKeys.some(key => !present.has(key))) throw new Error(t("serverStore.incompleteHistory"));
        const candidate = noteVersionSchema.parse(existing);
        const candidateKey = versionKey(candidate);
        const nextKeys = [...new Set([...expectedKeys, candidateKey])].slice(-10);
        existing.historyKeys = nextKeys;
        existing.historyCount = nextKeys.length;
        historyCandidate = { itemId, version: candidate, retainKeys: nextKeys };
      }
      items[index] = storedItemSchema.parse({ ...existing, ...changes, revision: existing.revision + 1, updatedAt: now });
      normalizeFields(items[index]!);
    }
  }

  revision++;
  const nextReceipts = [...receipts, { requestId: input.requestId, hash, stableHash, itemId }].slice(-MAX_RECEIPTS);
  const cleanup =
    ["delete", "purge", "emptyTrash", "restore", "repairHistory"].includes(op.type)
    || (op.type !== "create" && contentSize(items) <= beforeContentBytes);
  const reserve = cleanup ? 0 : items.filter(item => item.deletedAt === null).length * 32 + 384;
  let approxBytes = compactBoardBytes(input.projectId, revision, items, nextReceipts);
  while (cleanup && approxBytes > maxFileBytes && nextReceipts.length > 1) {
    nextReceipts.shift();
    approxBytes = compactBoardBytes(input.projectId, revision, items, nextReceipts);
  }
  if (approxBytes + reserve > maxFileBytes) {
    throw new Error(op.type === "restore" ? t("serverStore.restoreLimit") : t("serverStore.storageLimit"));
  }

  const cleanItems = items.map(stripItem);
  const token = boardToken(input.projectId, revision, cleanItems);

  // Persist board metadata + items + history + receipts in one atomic SQLite transaction.
  db.prepare(
    "INSERT INTO boards (project_id, revision, token, approx_bytes, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(project_id) DO UPDATE SET revision = excluded.revision, token = excluded.token, approx_bytes = excluded.approx_bytes, updated_at = excluded.updated_at",
  ).run(input.projectId, revision, token, approxBytes, now);

  const updateItemStmt = db.prepare(
    "UPDATE items SET item_json = ?, history_keys_json = ?, deleted_at = ?, updated_at = ? WHERE project_id = ? AND item_id = ?",
  );

  if (op.type === "create") {
    const created = items[0]!;
    const minRow = db
      .prepare("SELECT MIN(position) AS min_pos FROM items WHERE project_id = ?")
      .get(input.projectId) as { min_pos: number | null } | undefined;
    const pos = minRow?.min_pos !== null && minRow?.min_pos !== undefined ? minRow.min_pos - 1 : 0;
    db.prepare(
      "INSERT INTO items (project_id, item_id, position, item_json, history_keys_json, deleted_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(
      input.projectId,
      created.id,
      pos,
      JSON.stringify(stripItem(created)),
      JSON.stringify(created.historyKeys ?? []),
      created.deletedAt,
      created.updatedAt,
    );
    syncFtsItem(db, input.projectId, created);
  } else if (op.type === "purge" || op.type === "emptyTrash") {
    const delItem = db.prepare("DELETE FROM items WHERE project_id = ? AND item_id = ?");
    const delHist = db.prepare("DELETE FROM item_history WHERE project_id = ? AND item_id = ?");
    const delFts = db.prepare("DELETE FROM items_fts WHERE project_id = ? AND item_id = ?");
    for (const id of purgedIds) {
      delItem.run(input.projectId, id);
      delHist.run(input.projectId, id);
      delFts.run(input.projectId, id);
    }
  } else {
    const updated = items.find(x => x.id === itemId)!;
    updateItemStmt.run(
      JSON.stringify(stripItem(updated)),
      JSON.stringify(updated.historyKeys ?? []),
      updated.deletedAt,
      updated.updatedAt,
      input.projectId,
      updated.id,
    );
    syncFtsItem(db, input.projectId, updated);
  }

  for (const reparentedId of reparentedIds) {
    const child = items.find(x => x.id === reparentedId);
    if (!child) continue;
    updateItemStmt.run(
      JSON.stringify(stripItem(child)),
      JSON.stringify(child.historyKeys ?? []),
      child.deletedAt,
      child.updatedAt,
      input.projectId,
      child.id,
    );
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
    for (const row of existingHist) {
      if (row.protected === 0 && !retainSet.has(row.version_key)) delSeq.run(row.seq);
    }
  }

  if (nextReceipts.length < receipts.length + 1) {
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

  return {
    board: { projectId: input.projectId, revision, items: cleanItems },
    token,
    itemId,
    replayed: false,
    touchedOtherProjects: [...touchedOtherProjects],
  };
}
