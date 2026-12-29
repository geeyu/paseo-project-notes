import { createHash, randomUUID } from "node:crypto";
import { existsSync, type BigIntStats } from "node:fs";
import { readFile, rename, stat } from "node:fs/promises";
import path from "node:path";
import PQueue from "p-queue";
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
import { withFileLock, type FileLockOptions } from "./file-lock";
import { BoardStore, pluginDataRoot } from "./store";
import {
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
 * serialized with `p-queue` (`concurrency: 1`) and lossless auto-migration from legacy `prompts.json` & `boards.sqlite`.
 * Zero runtime dependency on `@getpaseo/plugin` so the standalone CLI (`bin/notes.mjs`) bundles cleanly.
 */
export class PromptStore {
  private readonly queue = new PQueue({ concurrency: 1 });
  private cache: { key: string; value: StoredPromptsFile } | null = null;
  private readonly root: string;

  constructor(
    root?: string,
    private readonly legacyBoards?: BoardStore,
    private readonly lockOptions: FileLockOptions = {},
  ) {
    this.root = root ?? pluginDataRoot();
  }

  get filePath(): string {
    return path.join(this.root, "prompts.json");
  }

  private get lockPath(): string {
    return `${this.filePath}.lock`;
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    return this.queue.add(fn);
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

  private async loadRaw(
    quarantine: boolean,
    owned?: () => Promise<void>,
  ): Promise<{ value: StoredPromptsFile; exists: boolean; corrupt?: boolean }> {
    const legacyInfo = await this.statLegacy();
    const dbExists = existsSync(unifiedDbPath(this.root));

    if (legacyInfo) {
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
            const cacheKey = ver ? `v${ver.version}:${ver.updatedAt}` : "migrated";
            this.cache = { key: cacheKey, value: res.value };
            return { value: res.value, exists: true };
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
            this.cache = null;
            if (!quarantine) return { value: emptyStoredFile(), exists: false, corrupt: true };
            await owned?.();
            await rename(this.filePath, `${this.filePath}.broken-${Date.now()}-${randomUUID().slice(0, 8)}`).catch(() => undefined);
            return { value: emptyStoredFile(), exists: false };
          }
        }
      } else {
        const key = statKey(legacyInfo);
        const meta = getStateDocumentMeta(db, NAMESPACE);
        if (meta?.lastStatKey !== key) {
          const raw = await readFile(this.filePath, "utf8").catch(error => {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
            throw error;
          });
          if (raw !== null) {
            try {
              const parsed = storedPromptsFileSchema.parse(JSON.parse(raw));
              const nowIso = new Date().toISOString();
              const written = withUnifiedTx(db, () => {
                if (getStateDocumentMeta(db, NAMESPACE)?.lastStatKey === key) return null;
                const w = writeStateDocument(db, NAMESPACE, parsed, { updatedAt: nowIso });
                setStateDocumentMeta(db, NAMESPACE, this.filePath, key, nowIso);
                return w;
              });
              if (written) {
                this.cache = { key: `v${written.version}:${written.updatedAt}`, value: parsed };
                return { value: parsed, exists: true };
              }
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
                this.cache = null;
                if (!quarantine) return { value: emptyStoredFile(), exists: false, corrupt: true };
                await owned?.();
                await rename(this.filePath, `${this.filePath}.broken-${Date.now()}-${randomUUID().slice(0, 8)}`).catch(() => undefined);
              }
            }
          }
        }
      }
    }

    if (!dbExists && !existsSync(unifiedDbPath(this.root))) {
      this.cache = null;
      return { value: emptyStoredFile(), exists: false };
    }

    const db = openUnifiedDb(this.root);
    const versionMeta = readStateDocumentVersion(db, NAMESPACE);
    if (!versionMeta) {
      this.cache = null;
      return { value: emptyStoredFile(), exists: false };
    }

    const cacheKey = `v${versionMeta.version}:${versionMeta.updatedAt}`;
    if (!quarantine && this.cache?.key === cacheKey) {
      return { value: this.cache.value, exists: true };
    }

    const stored = readStateDocument<unknown>(db, NAMESPACE);
    if (!stored) {
      this.cache = null;
      return { value: emptyStoredFile(), exists: false };
    }
    try {
      const parsed = storedPromptsFileSchema.parse(stored.payload);
      this.cache = { key: `v${stored.version}:${stored.updatedAt}`, value: parsed };
      return { value: parsed, exists: true };
    } catch {
      this.cache = null;
      return { value: emptyStoredFile(), exists: false, corrupt: true };
    }
  }

  private async persist(stored: StoredPromptsFile, owned?: () => Promise<void>): Promise<StoredPromptsFile> {
    const validated = storedPromptsFileSchema.parse(stored);
    await owned?.();
    const db = openUnifiedDb(this.root);
    const written = writeStateDocument(db, NAMESPACE, validated);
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

  /** Performs one-time idempotent migration from legacy `boards.sqlite` inside the active file lock. */
  private async migrateLegacyLocked(
    current: StoredPromptsFile,
    owned?: () => Promise<void>,
  ): Promise<StoredPromptsFile> {
    if (current.migratedLegacyAt) return current;
    let legacyPrompts: PromptItem[];
    try {
      legacyPrompts = await this.collectLegacyPrompts();
    } catch {
      // Never stamp `migratedLegacyAt` if legacy board reads transiently fail.
      return current;
    }
    const existingIds = new Set(current.prompts.map(item => item.id));
    const added = legacyPrompts.filter(item => !existingIds.has(item.id));
    const nowIso = new Date().toISOString();
    const next: StoredPromptsFile = {
      ...current,
      revision: added.length > 0 ? current.revision + 1 : current.revision,
      migratedLegacyAt: nowIso,
      prompts: [...current.prompts, ...added],
    };
    return this.persist(next, owned);
  }

  private async ensureMigrated(): Promise<StoredPromptsFile> {
    const fast = await this.loadRaw(false);
    if (fast.exists && fast.value.migratedLegacyAt) return fast.value;
    return this.enqueue(() =>
      withFileLock(this.lockPath, async owned => {
        const loaded = await this.loadRaw(true, owned);
        if (loaded.exists && loaded.value.migratedLegacyAt) return loaded.value;
        return this.migrateLegacyLocked(loaded.value, owned);
      }, this.lockOptions),
    );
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

    return this.enqueue(() =>
      withFileLock(this.lockPath, async owned => {
        const loaded = await this.loadRaw(true, owned);
        const current = loaded.value.migratedLegacyAt
          ? loaded.value
          : await this.migrateLegacyLocked(loaded.value, owned);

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

        const next = await this.persist(
          {
            ...current,
            revision: current.revision + 1,
            prompts,
            receipts: nextReceipts,
          },
          owned,
        );
        return { file: toPublicFile(next, true), promptId, replayed: false };
      }, this.lockOptions),
    );
  }
}
