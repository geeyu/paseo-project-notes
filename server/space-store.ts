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
  readStateDocumentVersion,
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
 * Space registry backed by unified SQLite WAL (`boards.sqlite`, namespace `spaces`) with
 * `p-queue` (`concurrency: 1`) serialization, cross-process locking, SQLite-versioned memory
 * caching, and compatibility JSON mirroring.
 */
export class SpaceStore {
  private readonly queue = new PQueue({ concurrency: 1 });
  private cache: { key: string; value: SpacesFile } | null = null;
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

  /**
   * Reads from SQLite WAL using `readStateDocumentVersion` as the cache-invalidation truth source.
   * Imports genuinely newer external edits to `spaces.json`, never overwrites newer SQLite data with
   * a lagging JSON mirror, and never renames broken files on lock-free reads.
   */
  private async readFile(quarantine: boolean, owned?: () => Promise<void>): Promise<SpacesFile> {
    const legacyInfo = await this.statLegacy();
    const dbExists = existsSync(unifiedDbPath(this.root));
    const fileKey = legacyInfo ? statKey(legacyInfo) : null;

    if (dbExists) {
      const db = openUnifiedDb(this.root);
      const versionMeta = readStateDocumentVersion(db, NAMESPACE);
      if (versionMeta) {
        const dbKey = `db:v${versionMeta.version}:${versionMeta.updatedAt}`;
        const meta = getStateDocumentMeta(db, NAMESPACE);
        const dbUpdatedMs = Date.parse(versionMeta.updatedAt);
        const fileMtimeMs = legacyInfo ? Number(legacyInfo.mtimeMs) : Number.NaN;
        const jsonChangedAfterDb =
          Boolean(legacyInfo && fileKey)
          && meta?.lastStatKey !== fileKey
          && (!Number.isFinite(dbUpdatedMs) || fileMtimeMs > dbUpdatedMs);

        if (!jsonChangedAfterDb) {
          if (!quarantine && this.cache?.key === dbKey) {
            return structuredClone(this.cache.value);
          }
          const stored = readStateDocument<unknown>(db, NAMESPACE);
          if (stored) {
            try {
              const parsed = spacesFileSchema.parse(stored.payload);
              this.cache = { key: `db:v${stored.version}:${stored.updatedAt}`, value: parsed };
              return structuredClone(parsed);
            } catch {
              this.cache = null;
            }
          }
        } else {
          const currentStored = readStateDocument<unknown>(db, NAMESPACE);
          let currentDbValue: SpacesFile | null = null;
          if (currentStored) {
            try {
              currentDbValue = spacesFileSchema.parse(currentStored.payload);
            } catch {
              currentDbValue = null;
            }
          }
          const raw = await readFile(this.file, "utf8").catch(error => {
            if (missingKey(error)) return null;
            throw error;
          });
          if (raw !== null) {
            try {
              const parsed = spacesFileSchema.parse(JSON.parse(raw));
              const nowIso = new Date(Math.max(Date.now(), Math.ceil(fileMtimeMs))).toISOString();
              const written = withUnifiedTx(db, () => {
                const res = writeStateDocument(db, NAMESPACE, parsed, { updatedAt: nowIso });
                setStateDocumentMeta(db, NAMESPACE, this.file, fileKey, nowIso);
                return res;
              });
              this.cache = { key: `db:v${written.version}:${written.updatedAt}`, value: parsed };
              return structuredClone(parsed);
            } catch {
              if (currentDbValue) {
                this.cache = { key: dbKey, value: currentDbValue };
                return structuredClone(currentDbValue);
              }
            }
          } else if (currentDbValue) {
            this.cache = { key: dbKey, value: currentDbValue };
            return structuredClone(currentDbValue);
          }
        }
      }
    }

    if (!legacyInfo) {
      this.cache = null;
      return structuredClone(EMPTY);
    }

    const raw = await readFile(this.file, "utf8").catch(error => { if (missingKey(error)) return null; throw error; });
    if (raw === null) {
      this.cache = null;
      return structuredClone(EMPTY);
    }
    try {
      const parsed = spacesFileSchema.parse(JSON.parse(raw));
      const db = openUnifiedDb(this.root);
      const nowIso = new Date(Math.max(Date.now(), Math.ceil(Number(legacyInfo.mtimeMs)))).toISOString();
      const written = withUnifiedTx(db, () => {
        const raced = readStateDocument<unknown>(db, NAMESPACE);
        if (raced) {
          try {
            return { value: spacesFileSchema.parse(raced.payload), version: raced.version, updatedAt: raced.updatedAt };
          } catch {
            /* overwrite corrupt row */
          }
        }
        const res = writeStateDocument(db, NAMESPACE, parsed, { updatedAt: nowIso });
        setStateDocumentMeta(db, NAMESPACE, this.file, fileKey, nowIso);
        return { value: parsed, version: res.version, updatedAt: res.updatedAt };
      });
      this.cache = { key: `db:v${written.version}:${written.updatedAt}`, value: written.value };
      return structuredClone(written.value);
    } catch {
      this.cache = null;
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
      const nowIso = new Date(Math.max(Date.now(), info?.isFile() ? Math.ceil(Number(info.mtimeMs)) : 0)).toISOString();
      const written = withUnifiedTx(db, () => {
        const res = writeStateDocument(db, NAMESPACE, value, { updatedAt: nowIso });
        setStateDocumentMeta(db, NAMESPACE, this.file, fileKey, nowIso);
        return res;
      });
      this.cache = { key: `db:v${written.version}:${written.updatedAt}`, value: structuredClone(value) };
      return value;
    }, this.lockOptions));
  }
}
