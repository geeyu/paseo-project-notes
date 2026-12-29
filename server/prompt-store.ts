import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import {
  promptItemSchema,
  promptsWriteInputSchema,
  type PromptItem,
  type PromptsFile,
  type PromptsWriteInput,
} from "../shared/prompts-schema";
import { t } from "../shared/text";
import type { FileLockOptions } from "./file-lock";
import { pluginDataRoot } from "./store/schema";
import {
  bumpMetaRevision,
  enqueueUnifiedDbWrite,
  getMetaInt,
  openUnifiedDb,
  recordDomainEvent,
  unifiedDbPath,
  withUnifiedTx,
} from "./unified-db";

const MAX_PROMPTS = 4000;
const MAX_RECEIPTS = 100;
const PROMPTS_RECEIPT_SCOPE = "prompts";
const PROMPTS_REVISION_KEY = "prompts_revision";

interface PromptRow {
  id: string;
  title: string;
  body: string;
  tags_json: string;
  pinned: number;
  revision: number;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

function rowToPrompt(row: PromptRow): PromptItem {
  let tags: string[] = [];
  try {
    const parsed = JSON.parse(row.tags_json);
    if (Array.isArray(parsed)) tags = parsed.filter((entry): entry is string => typeof entry === "string");
  } catch {
    tags = [];
  }
  return {
    id: row.id,
    title: row.title,
    body: row.body,
    tags,
    pinned: row.pinned === 1,
    revision: row.revision,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at ?? null,
  };
}

function readPromptsFileFromDb(db: DatabaseSync, includeDeleted: boolean): PromptsFile {
  const revision = getMetaInt(db, PROMPTS_REVISION_KEY, 0);
  const sql = includeDeleted
    ? "SELECT id, title, body, tags_json, pinned, revision, created_at, updated_at, deleted_at FROM prompts ORDER BY pinned DESC, updated_at DESC, id ASC"
    : "SELECT id, title, body, tags_json, pinned, revision, created_at, updated_at, deleted_at FROM prompts WHERE deleted_at IS NULL ORDER BY pinned DESC, updated_at DESC, id ASC";
  const rows = db.prepare(sql).all() as unknown as PromptRow[];
  return {
    version: 1,
    revision,
    migratedLegacyAt: null,
    prompts: rows.map(rowToPrompt),
  };
}

/**
 * Decoupled global Prompt Library backed purely by normalized SQLite WAL v2 tables
 * (`prompts`, `idempotency_receipts(scope='prompts')`, `schema_meta('prompts_revision')`, `domain_events`).
 * Zero JSON files, zero `state_documents`, zero legacy board scans.
 */
export class PromptStore {
  private readonly root: string;

  constructor(
    root?: string,
    _legacyBoards?: unknown,
    _lockOptions: FileLockOptions = {},
  ) {
    this.root = root ?? pluginDataRoot();
  }

  get dbPath(): string {
    return unifiedDbPath(this.root);
  }

  async read(options?: { includeDeleted?: boolean }): Promise<PromptsFile> {
    if (!existsSync(this.dbPath)) {
      return { version: 1, revision: 0, migratedLegacyAt: null, prompts: [] };
    }
    const db = openUnifiedDb(this.root);
    return readPromptsFileFromDb(db, Boolean(options?.includeDeleted));
  }

  async get(id: string): Promise<PromptItem | null> {
    if (!id || typeof id !== "string" || !existsSync(this.dbPath)) return null;
    const db = openUnifiedDb(this.root);
    const row = db
      .prepare(
        "SELECT id, title, body, tags_json, pinned, revision, created_at, updated_at, deleted_at FROM prompts WHERE id = ? LIMIT 1",
      )
      .get(id) as PromptRow | undefined;
    return row ? rowToPrompt(row) : null;
  }

  async write(raw: PromptsWriteInput): Promise<{ file: PromptsFile; promptId: string; replayed: boolean }> {
    const input = promptsWriteInputSchema.parse(raw);
    const op = input.operation;
    const { expectedRevision: _expectedRev, ...stableOp } = op as typeof op & { expectedRevision?: number };
    const opHash = createHash("sha256").update(JSON.stringify(stableOp)).digest("hex");

    return enqueueUnifiedDbWrite(this.dbPath, async () => {
      const db = openUnifiedDb(this.root);
      return withUnifiedTx(db, () => {
        if (input.requestId) {
          const receipt = db
            .prepare("SELECT hash, entity_id FROM idempotency_receipts WHERE scope = ? AND request_id = ?")
            .get(PROMPTS_RECEIPT_SCOPE, input.requestId) as { hash: string; entity_id: string } | undefined;
          if (receipt) {
            if (receipt.hash !== opHash) throw new Error(t("serverStore.requestReused"));
            return { file: readPromptsFileFromDb(db, true), promptId: receipt.entity_id, replayed: true };
          }
        }

        const now = new Date().toISOString();
        let promptId: string;

        if (op.type === "create") {
          const countRow = db.prepare("SELECT COUNT(*) AS cnt FROM prompts").get() as { cnt: number };
          if (countRow.cnt >= MAX_PROMPTS) throw new Error(t("serverStore.noteLimit"));
          promptId = randomUUID();
          const created = promptItemSchema.parse({
            ...op.fields,
            id: promptId,
            revision: 1,
            createdAt: now,
            updatedAt: now,
            deletedAt: null,
          });
          db.prepare(
            `INSERT INTO prompts (id, title, body, tags_json, pinned, revision, created_at, updated_at, deleted_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ).run(
            created.id,
            created.title,
            created.body,
            JSON.stringify(created.tags),
            created.pinned ? 1 : 0,
            created.revision,
            created.createdAt,
            created.updatedAt,
            created.deletedAt,
          );
          recordDomainEvent(db, {
            eventType: "prompt.created",
            aggregateType: "prompt",
            aggregateId: promptId,
            actor: "user",
            payload: { title: created.title, pinned: created.pinned, revision: created.revision },
            createdAt: now,
          });
        } else {
          promptId = op.id;
          const existingRow = db
            .prepare(
              "SELECT id, title, body, tags_json, pinned, revision, created_at, updated_at, deleted_at FROM prompts WHERE id = ?",
            )
            .get(op.id) as PromptRow | undefined;
          if (!existingRow) throw new Error(t("serverStore.missingNote"));
          const existing = rowToPrompt(existingRow);
          if (op.expectedRevision !== undefined && existing.revision !== op.expectedRevision) {
            throw new Error(t("serverStore.noteChanged"));
          }

          if (op.type === "update") {
            if (existing.deletedAt !== null) throw new Error(t("serverStore.noteTrashed"));
            const updated = promptItemSchema.parse({
              ...existing,
              ...op.fields,
              revision: existing.revision + 1,
              updatedAt: now,
            });
            db.prepare(
              `UPDATE prompts
               SET title = ?, body = ?, tags_json = ?, pinned = ?, revision = ?, updated_at = ?
               WHERE id = ?`,
            ).run(
              updated.title,
              updated.body,
              JSON.stringify(updated.tags),
              updated.pinned ? 1 : 0,
              updated.revision,
              updated.updatedAt,
              promptId,
            );
            recordDomainEvent(db, {
              eventType: "prompt.updated",
              aggregateType: "prompt",
              aggregateId: promptId,
              actor: "user",
              payload: { title: updated.title, pinned: updated.pinned, revision: updated.revision },
              createdAt: now,
            });
          } else if (op.type === "delete") {
            if (existing.deletedAt !== null) throw new Error(t("serverStore.noteTrashed"));
            const nextRevision = existing.revision + 1;
            db.prepare("UPDATE prompts SET deleted_at = ?, revision = ?, updated_at = ? WHERE id = ?").run(
              now,
              nextRevision,
              now,
              promptId,
            );
            recordDomainEvent(db, {
              eventType: "prompt.deleted",
              aggregateType: "prompt",
              aggregateId: promptId,
              actor: "user",
              payload: { deletedAt: now, revision: nextRevision },
              createdAt: now,
            });
          } else if (op.type === "restore") {
            if (existing.deletedAt === null) throw new Error(t("serverStore.alreadyRestored"));
            const nextRevision = existing.revision + 1;
            db.prepare("UPDATE prompts SET deleted_at = NULL, revision = ?, updated_at = ? WHERE id = ?").run(
              nextRevision,
              now,
              promptId,
            );
            recordDomainEvent(db, {
              eventType: "prompt.restored",
              aggregateType: "prompt",
              aggregateId: promptId,
              actor: "user",
              payload: { revision: nextRevision },
              createdAt: now,
            });
          } else {
            // purge
            if (existing.deletedAt === null) throw new Error(t("serverStore.trashFirst"));
            db.prepare("DELETE FROM prompts WHERE id = ?").run(promptId);
            recordDomainEvent(db, {
              eventType: "prompt.purged",
              aggregateType: "prompt",
              aggregateId: promptId,
              actor: "user",
              payload: {},
              createdAt: now,
            });
          }
        }

        if (input.requestId) {
          db.prepare(
            "INSERT INTO idempotency_receipts (scope, request_id, hash, stable_hash, entity_id) VALUES (?, ?, ?, ?, ?)",
          ).run(PROMPTS_RECEIPT_SCOPE, input.requestId, opHash, opHash, promptId);
          db.prepare(
            "DELETE FROM idempotency_receipts WHERE scope = ? AND seq NOT IN (SELECT seq FROM idempotency_receipts WHERE scope = ? ORDER BY seq DESC LIMIT ?)",
          ).run(PROMPTS_RECEIPT_SCOPE, PROMPTS_RECEIPT_SCOPE, MAX_RECEIPTS);
        }

        bumpMetaRevision(db, PROMPTS_REVISION_KEY, now);
        return { file: readPromptsFileFromDb(db, true), promptId, replayed: false };
      });
    });
  }
}
