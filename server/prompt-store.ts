import { createHash, randomUUID } from "node:crypto";
import { existsSync, type BigIntStats } from "node:fs";
import { readFile, rename, stat } from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import {
  promptItemSchema,
  promptsFileSchema,
  promptsWriteInputSchema,
  type PromptItem,
  type PromptsFile,
  type PromptsWriteInput,
} from "../shared/prompts-schema";
import { t } from "../shared/text";
import { statKey } from "./atomic-io";
import type { FileLockOptions } from "./file-lock";
import { BoardStore, pluginDataRoot } from "./store";
import {
  enqueueUnifiedDbWrite,
  getStateDocumentMeta,
  migrateJsonDocumentIfNeeded,
  openUnifiedDb,
  readStateDocument,
  readStateDocumentVersion,
  setStateDocumentMeta,
  unifiedDbPath,
  withUnifiedTx,
  writeStateDocument,
} from "./unified-db";

const MAX_PROMPTS = 4000;
const MAX_RECEIPTS = 100;
const NAMESPACE = "prompts";

const receiptSchema = z.object({
  requestId: z.string(),
  hash: z.string(),
  promptId: z.string(),
});

const storedPromptsFileSchema = promptsFileSchema.extend({
  receipts: z.array(receiptSchema).default([]),
});

type StoredPromptsFile = z.infer<typeof storedPromptsFileSchema>;

function emptyStoredFile(): StoredPromptsFile {
  return {
    version: 1,
    revision: 0,
    migratedLegacyAt: null,
    prompts: [],
    receipts: [],
  };
}

function toPublicFile(stored: StoredPromptsFile, includeDeleted: boolean): PromptsFile {
  const prompts = (includeDeleted ? stored.prompts : stored.prompts.filter(item => item.deletedAt === null))
    .map(item => ({ ...item, tags: [...item.tags] }));
  return {
    version: stored.version,
    revision: stored.revision,
    migratedLegacyAt: stored.migratedLegacyAt ?? null,
    prompts,
  };
}

function comparePrompts(a: PromptItem, b: PromptItem): number {
  const pinDiff = Number(b.pinned) - Number(a.pinned);
  if (pinDiff !== 0) return pinDiff;
  const timeDiff = b.updatedAt.localeCompare(a.updatedAt);
  if (timeDiff !== 0) return timeDiff;
  return a.id.localeCompare(b.id);
}

/**
 * Decoupled global Prompt Library backed by unified SQLite WAL (`boards.sqlite`, namespace `prompts`),
 * serialized globally per DB file via `enqueueUnifiedDbWrite` + atomic `withUnifiedTx` transactions
 * (eliminating path-dependent `.lock` splits) and lossless auto-migration from legacy `prompts.json` & `boards.sqlite`.
 * Zero runtime dependency on `@getpaseo/plugin` so the standalone CLI (`bin/notes.mjs`) bundles cleanly.
 */
export class PromptStore {
  private cache: { key: string; value: StoredPromptsFile } | null = null;
  /** Set once `state_document_meta` exists and legacy `prompts.json` was observed absent, skipping hot-path stat(). */
  private legacyMigratedAbsent = false;
  private readonly root: string;

  constructor(
    root?: string,
    private readonly legacyBoards?: BoardStore,
    _lockOptions: FileLockOptions = {},
  ) {
    this.root = root ?? pluginDataRoot();
  }

  get filePath(): string {
    return path.join(this.root, "prompts.json");
  }

  private get dbPath(): string {
    return unifiedDbPath(this.root);
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    return enqueueUnifiedDbWrite(this.dbPath, fn);
  }

  private async statLegacy(): Promise<BigIntStats | null> {
    try {
      const info = await stat(this.filePath, { bigint: true });
      return info.isFile() ? info : null;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  private readDbSync(db: DatabaseSync): { value: StoredPromptsFile; exists: boolean; key: string | null } {
    const versionMeta = readStateDocumentVersion(db, NAMESPACE);
    if (!versionMeta) {
      this.cache = null;
      return { value: emptyStoredFile(), exists: false, key: null };
    }
    const versionKey = `v${versionMeta.version}:${versionMeta.updatedAt}`;
    if (this.cache?.key === versionKey) {
      return { value: this.cache.value, exists: true, key: versionKey };
    }
    const stored = readStateDocument<unknown>(db, NAMESPACE);
    if (!stored) return { value: emptyStoredFile(), exists: false, key: null };
    try {
      const parsed = storedPromptsFileSchema.parse(stored.payload);
      const key = `v${stored.version}:${stored.updatedAt}`;
      this.cache = { key, value: parsed };
      return { value: parsed, exists: true, key };
    } catch {
      this.cache = null;
      return { value: emptyStoredFile(), exists: false, key: null };
    }
  }

  private async importExternalJsonIfNeeded(quarantine: boolean): Promise<void> {
    if (this.legacyMigratedAbsent) return;
    const legacyInfo = await this.statLegacy();
    if (!legacyInfo) {
      if (existsSync(this.dbPath)) {
        const db = openUnifiedDb(this.root);
        if (getStateDocumentMeta(db, NAMESPACE)) {
          this.legacyMigratedAbsent = true;
        }
      }
      return;
    }

    const db = openUnifiedDb(this.root);
    const existingVersion = readStateDocumentVersion(db, NAMESPACE);
    if (!existingVersion) {
      try {
        const res = await migrateJsonDocumentIfNeeded(
          db,
          NAMESPACE,
          this.filePath,
          raw => storedPromptsFileSchema.parse(raw),
          { backupLegacy: true },
        );
        if (res.value) {
          const ver = readStateDocumentVersion(db, NAMESPACE);
          this.cache = { key: ver ? `v${ver.version}:${ver.updatedAt}` : "migrated", value: res.value };
        }
        if (res.migrated && res.backupPath) {
          this.legacyMigratedAbsent = true;
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          this.cache = null;
          if (quarantine) {
            await rename(this.filePath, `${this.filePath}.broken-${Date.now()}-${randomUUID().slice(0, 8)}`).catch(() => undefined);
          }
        }
      }
      return;
    }

    const key = statKey(legacyInfo);
    const meta = getStateDocumentMeta(db, NAMESPACE);
    const dbUpdatedMs = Date.parse(existingVersion.updatedAt);
    const fileMtimeMs = Number(legacyInfo.mtimeMs);
    if (meta?.lastStatKey === key || (Number.isFinite(dbUpdatedMs) && fileMtimeMs <= dbUpdatedMs)) {
      return;
    }

    const raw = await readFile(this.filePath, "utf8").catch(error => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    });
    if (raw === null) return;
    try {
      const parsed = storedPromptsFileSchema.parse(JSON.parse(raw));
      const nowIso = new Date(Math.max(Date.now(), Math.ceil(fileMtimeMs))).toISOString();
      const written = withUnifiedTx(db, () => {
        if (getStateDocumentMeta(db, NAMESPACE)?.lastStatKey === key) return null;
        const latest = this.readDbSync(db);
        if (latest.exists && parsed.revision < latest.value.revision) return null;
        const w = writeStateDocument(db, NAMESPACE, parsed, { updatedAt: nowIso });
        setStateDocumentMeta(db, NAMESPACE, this.filePath, key, nowIso);
        return w;
      });
      if (written) {
        this.cache = { key: `v${written.version}:${written.updatedAt}`, value: parsed };
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" && quarantine) {
        await rename(this.filePath, `${this.filePath}.broken-${Date.now()}-${randomUUID().slice(0, 8)}`).catch(() => undefined);
      }
    }
  }

  private async loadFast(): Promise<{ value: StoredPromptsFile; exists: boolean }> {
    if (!this.legacyMigratedAbsent) {
      const legacyInfo = await this.statLegacy();
      if (legacyInfo) {
        await this.importExternalJsonIfNeeded(false);
      }
      if (!existsSync(this.dbPath)) {
        this.cache = null;
        return { value: emptyStoredFile(), exists: false };
      }
      if (!legacyInfo) {
        const db = openUnifiedDb(this.root);
        if (getStateDocumentMeta(db, NAMESPACE)) {
          this.legacyMigratedAbsent = true;
        }
      }
    }
    const db = openUnifiedDb(this.root);
    const loaded = this.readDbSync(db);
    return { value: loaded.value, exists: loaded.exists };
  }

  private persistInTx(
    db: DatabaseSync,
    stored: StoredPromptsFile,
    options?: { skipFullValidation?: boolean },
  ): StoredPromptsFile {
    const validated = options?.skipFullValidation ? stored : storedPromptsFileSchema.parse(stored);
    const written = writeStateDocument(db, NAMESPACE, validated);
    if (!this.legacyMigratedAbsent && !getStateDocumentMeta(db, NAMESPACE)) {
      setStateDocumentMeta(db, NAMESPACE, null, null, written.updatedAt);
      this.legacyMigratedAbsent = true;
    }
    this.cache = { key: `v${written.version}:${written.updatedAt}`, value: validated };
    return validated;
  }

  private async collectLegacyPrompts(): Promise<PromptItem[]> {
    const ownsStore = !this.legacyBoards;
    const legacyBoardsDir = path.basename(path.resolve(this.root)) === "boards"
      ? this.root
      : path.join(this.root, "boards");
    const boards = this.legacyBoards ?? new BoardStore(legacyBoardsDir);
    try {
      const snapshots = await boards.readAll();
      const byId = new Map<string, PromptItem>();
      for (const board of snapshots) {
        for (const item of board.items) {
          if (item.kind !== "prompt") continue;
          let candidate: PromptItem;
          try {
            candidate = promptItemSchema.parse({
              id: item.id,
              title: item.title,
              body: item.body,
              tags: item.tags ?? [],
              pinned: Boolean(item.pinned),
              revision: item.revision,
              createdAt: item.createdAt,
              updatedAt: item.updatedAt,
              deletedAt: item.deletedAt ?? null,
            });
          } catch {
            continue;
          }
          const prior = byId.get(candidate.id);
          if (!prior || candidate.updatedAt > prior.updatedAt) {
            byId.set(candidate.id, candidate);
          }
        }
      }
      return [...byId.values()].sort(comparePrompts);
    } finally {
      if (ownsStore) boards.close();
    }
  }

  private mergeLegacyInTx(db: DatabaseSync, current: StoredPromptsFile, legacyPrompts: readonly PromptItem[] | null): StoredPromptsFile {
    if (current.migratedLegacyAt || legacyPrompts === null) return current;
    const existingIds = new Set(current.prompts.map(item => item.id));
    const added = legacyPrompts.filter(item => !existingIds.has(item.id));
    const nowIso = new Date().toISOString();
    const next: StoredPromptsFile = {
      ...current,
      revision: added.length > 0 ? current.revision + 1 : current.revision,
      migratedLegacyAt: nowIso,
      prompts: [...current.prompts, ...added],
    };
    return this.persistInTx(db, next);
  }

  private async ensureMigrated(): Promise<StoredPromptsFile> {
    const fast = await this.loadFast();
    if (fast.exists && fast.value.migratedLegacyAt) return fast.value;
    // Collect legacy prompts before entering the unified DB write queue so BoardStore.readAll() never deadlocks with our queue.
    let legacyPrompts: PromptItem[] | null = null;
    try {
      legacyPrompts = await this.collectLegacyPrompts();
    } catch {
      legacyPrompts = null;
    }
    return this.enqueue(async () => {
      await this.importExternalJsonIfNeeded(true);
      const db = openUnifiedDb(this.root);
      return withUnifiedTx(db, () => {
        const loaded = this.readDbSync(db);
        if (loaded.exists && loaded.value.migratedLegacyAt) return loaded.value;
        return this.mergeLegacyInTx(db, loaded.value, legacyPrompts);
      });
    });
  }

  async read(options?: { includeDeleted?: boolean }): Promise<PromptsFile> {
    const stored = await this.ensureMigrated();
    return toPublicFile(stored, Boolean(options?.includeDeleted));
  }

  async get(id: string): Promise<PromptItem | null> {
    if (!id || typeof id !== "string") return null;
    const stored = await this.ensureMigrated();
    const found = stored.prompts.find(item => item.id === id);
    return found ? { ...found, tags: [...found.tags] } : null;
  }

  async write(raw: PromptsWriteInput): Promise<{ file: PromptsFile; promptId: string; replayed: boolean }> {
    const input = promptsWriteInputSchema.parse(raw);
    const op = input.operation;
    const { expectedRevision: _expectedRev, ...stableOp } = op as typeof op & { expectedRevision?: number };
    const opHash = createHash("sha256").update(JSON.stringify(stableOp)).digest("hex");

    const fast = await this.loadFast();
    let legacyPrompts: PromptItem[] | null = null;
    if (!fast.exists || !fast.value.migratedLegacyAt) {
      try {
        legacyPrompts = await this.collectLegacyPrompts();
      } catch {
        legacyPrompts = null;
      }
    }

    return this.enqueue(async () => {
      await this.importExternalJsonIfNeeded(true);
      const db = openUnifiedDb(this.root);
      return withUnifiedTx(db, () => {
        const loaded = this.readDbSync(db);
        const current = loaded.value.migratedLegacyAt
          ? loaded.value
          : this.mergeLegacyInTx(db, loaded.value, legacyPrompts);

        if (input.requestId) {
          const receipt = current.receipts.find(entry => entry.requestId === input.requestId);
          if (receipt) {
            if (receipt.hash !== opHash) throw new Error(t("serverStore.requestReused"));
            return { file: toPublicFile(current, true), promptId: receipt.promptId, replayed: true };
          }
        }

        const now = new Date().toISOString();
        const prompts = [...current.prompts];
        let promptId: string;

        if (op.type === "create") {
          if (prompts.length >= MAX_PROMPTS) throw new Error(t("serverStore.noteLimit"));
          promptId = randomUUID();
          const created = promptItemSchema.parse({
            ...op.fields,
            id: promptId,
            revision: 1,
            createdAt: now,
            updatedAt: now,
            deletedAt: null,
          });
          prompts.unshift(created);
        } else {
          promptId = op.id;
          const index = prompts.findIndex(item => item.id === op.id);
          if (index < 0) throw new Error(t("serverStore.missingNote"));
          const existing = prompts[index]!;
          if (op.expectedRevision !== undefined && existing.revision !== op.expectedRevision) {
            throw new Error(t("serverStore.noteChanged"));
          }

          if (op.type === "update") {
            if (existing.deletedAt !== null) throw new Error(t("serverStore.noteTrashed"));
            prompts[index] = promptItemSchema.parse({
              ...existing,
              ...op.fields,
              revision: existing.revision + 1,
              updatedAt: now,
            });
          } else if (op.type === "delete") {
            if (existing.deletedAt !== null) throw new Error(t("serverStore.noteTrashed"));
            prompts[index] = promptItemSchema.parse({
              ...existing,
              deletedAt: now,
              revision: existing.revision + 1,
              updatedAt: now,
            });
          } else if (op.type === "restore") {
            if (existing.deletedAt === null) throw new Error(t("serverStore.alreadyRestored"));
            prompts[index] = promptItemSchema.parse({
              ...existing,
              deletedAt: null,
              revision: existing.revision + 1,
              updatedAt: now,
            });
          } else {
            // purge
            if (existing.deletedAt === null) throw new Error(t("serverStore.trashFirst"));
            prompts.splice(index, 1);
          }
        }

        const nextReceipts = input.requestId
          ? [...current.receipts, { requestId: input.requestId, hash: opHash, promptId }].slice(-MAX_RECEIPTS)
          : current.receipts;

        const next = this.persistInTx(
          db,
          {
            ...current,
            revision: current.revision + 1,
            prompts,
            receipts: nextReceipts,
          },
          { skipFullValidation: true },
        );
        return { file: toPublicFile(next, true), promptId, replayed: false };
      });
    });
  }
}
