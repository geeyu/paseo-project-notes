import { createHash, randomUUID } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { readFile, rename, stat } from "node:fs/promises";
import path from "node:path";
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
import { atomicWriteFile, statKey } from "./atomic-io";
import { withFileLock, type FileLockOptions } from "./file-lock";
import { BoardStore, pluginDataRoot } from "./store";

const MAX_PROMPTS = 4000;
const MAX_RECEIPTS = 100;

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
 * Decoupled global Prompt Library (`prompts.json`) backed by cross-process file locking and atomic renames.
 * Zero runtime dependency on `@getpaseo/plugin` so the standalone CLI (`bin/notes.mjs`) bundles cleanly.
 */
export class PromptStore {
  private queue: Promise<unknown> = Promise.resolve();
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
    const run = this.queue.catch(() => undefined).then(fn);
    this.queue = run;
    return run;
  }

  private async loadRaw(
    quarantine: boolean,
    owned?: () => Promise<void>,
  ): Promise<{ value: StoredPromptsFile; exists: boolean; corrupt?: boolean }> {
    let info: BigIntStats | null = null;
    try {
      info = await stat(this.filePath, { bigint: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.cache = null;
        return { value: emptyStoredFile(), exists: false };
      }
      throw error;
    }
    if (!info.isFile()) {
      this.cache = null;
      return { value: emptyStoredFile(), exists: false };
    }
    const key = statKey(info);
    if (!quarantine && this.cache?.key === key) {
      return { value: this.cache.value, exists: true };
    }

    const raw = await readFile(this.filePath, "utf8").catch(error => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    });
    if (raw === null) {
      this.cache = null;
      return { value: emptyStoredFile(), exists: false };
    }
    try {
      const parsed = storedPromptsFileSchema.parse(JSON.parse(raw));
      this.cache = { key, value: parsed };
      return { value: parsed, exists: true };
    } catch {
      this.cache = null;
      if (!quarantine) return { value: emptyStoredFile(), exists: false, corrupt: true };
      await owned?.();
      await rename(this.filePath, `${this.filePath}.broken-${Date.now()}-${randomUUID().slice(0, 8)}`).catch(() => undefined);
      return { value: emptyStoredFile(), exists: false };
    }
  }

  private async persist(stored: StoredPromptsFile, owned?: () => Promise<void>): Promise<StoredPromptsFile> {
    const validated = storedPromptsFileSchema.parse(stored);
    await atomicWriteFile(this.filePath, `${JSON.stringify(validated, null, 2)}\n`, {
      fsync: true,
      fsyncDir: true,
      mode: 0o600,
      dirMode: 0o700,
      beforeRename: owned,
    });
    const info = await stat(this.filePath, { bigint: true }).catch(() => null);
    this.cache = info?.isFile() ? { key: statKey(info), value: validated } : null;
    return validated;
  }

  private async collectLegacyPrompts(): Promise<PromptItem[]> {
    const ownsStore = !this.legacyBoards;
    const boards = this.legacyBoards ?? new BoardStore(path.join(this.root, "boards"));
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
