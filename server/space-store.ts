import { randomUUID } from "node:crypto";
import { existsSync, type BigIntStats } from "node:fs";
import { readFile, rename, stat } from "node:fs/promises";
import { join } from "node:path";
import PQueue from "p-queue";
import { spacesFileSchema, type SpacesFile } from "../shared/spaces-schema";
import { atomicWriteJson, statKey } from "./atomic-io";
import { withFileLock, type FileLockOptions } from "./file-lock";
import { pluginDataRoot } from "./store";
import {
  getStateDocumentMeta,
  openUnifiedDb,
  readStateDocument,
  setStateDocumentMeta,
  unifiedDbPath,
  withUnifiedTx,
  writeStateDocument,
} from "./unified-db";

const EMPTY: SpacesFile = { version: 1, entries: {}, log: [] };
const missingKey = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
const JSON_EXT = ".json";
const NAMESPACE = "spaces";

/**
 * Space registry backed by unified SQLite WAL (`unified-state.sqlite`, namespace `spaces`) with
 * `p-queue` (`concurrency: 1`) serialization, cross-process locking, and compatibility JSON mirroring.
 */
export class SpaceStore {
  private readonly queue = new PQueue({ concurrency: 1 });
  constructor(private readonly root = pluginDataRoot(), private readonly lockOptions: FileLockOptions = {}) {}

  get file() { return join(this.root, "spaces" + JSON_EXT); }
  private get lock() { return this.file + ".lock"; }

  async read(): Promise<SpacesFile> {
    return this.readFile(false);
  }

  private async statLegacy(): Promise<BigIntStats | null> {
    try {
      const info = await stat(this.file, { bigint: true });
      return info.isFile() ? info : null;
    } catch (error) {
      if (missingKey(error)) return null;
      throw error;
    }
  }

  /** Reads from SQLite WAL while auto-importing external edits to `spaces.json`; lock-free reads never rename broken files. */
  private async readFile(quarantine: boolean, owned?: () => Promise<void>): Promise<SpacesFile> {
    const legacyInfo = await this.statLegacy();
    const dbExists = existsSync(unifiedDbPath(this.root));

    if (!legacyInfo) {
      if (!dbExists) return structuredClone(EMPTY);
      const db = openUnifiedDb(this.root);
      const stored = readStateDocument<unknown>(db, NAMESPACE);
      if (!stored) return structuredClone(EMPTY);
      try {
        return spacesFileSchema.parse(stored.payload);
      } catch {
        return structuredClone(EMPTY);
      }
    }

    const key = statKey(legacyInfo);
    if (dbExists) {
      const db = openUnifiedDb(this.root);
      const meta = getStateDocumentMeta(db, NAMESPACE);
      if (meta?.lastStatKey === key) {
        const stored = readStateDocument<unknown>(db, NAMESPACE);
        if (stored) {
          try {
            return spacesFileSchema.parse(stored.payload);
          } catch {
            /* fall through to re-parse JSON mirror */
          }
        }
      }
    }

    const raw = await readFile(this.file, "utf8").catch(error => { if (missingKey(error)) return null; throw error; });
    if (raw === null) return structuredClone(EMPTY);
    try {
      const parsed = spacesFileSchema.parse(JSON.parse(raw));
      const db = openUnifiedDb(this.root);
      const nowIso = new Date().toISOString();
      withUnifiedTx(db, () => {
        writeStateDocument(db, NAMESPACE, parsed, { updatedAt: nowIso });
        setStateDocumentMeta(db, NAMESPACE, this.file, key, nowIso);
      });
      return parsed;
    } catch {
      if (quarantine) {
        await owned?.();
        await rename(this.file, `${this.file}.broken-${Date.now()}-${randomUUID().slice(0, 8)}`).catch(() => undefined);
      }
      return structuredClone(EMPTY);
    }
  }

  update(change: (current: SpacesFile) => SpacesFile | void): Promise<SpacesFile> {
    return this.queue.add(() => withFileLock(this.lock, async owned => {
      const current = await this.readFile(true, owned);
      const draft = structuredClone(current);
      const next = change(draft) ?? draft;
      const value = spacesFileSchema.parse(next);
      await atomicWriteJson(this.file, value, { beforeRename: owned });
      const info = await stat(this.file, { bigint: true }).catch(() => null);
      const fileKey = info?.isFile() ? statKey(info) : null;
      const db = openUnifiedDb(this.root);
      const nowIso = new Date().toISOString();
      withUnifiedTx(db, () => {
        writeStateDocument(db, NAMESPACE, value, { updatedAt: nowIso });
        setStateDocumentMeta(db, NAMESPACE, this.file, fileKey, nowIso);
      });
      return value;
    }, this.lockOptions));
  }
}
