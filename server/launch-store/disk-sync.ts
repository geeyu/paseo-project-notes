import { constants, existsSync, type BigIntStats } from "node:fs";
import { open, readdir, readFile, stat, unlink } from "node:fs/promises";
import path from "node:path";
import pLimit from "p-limit";
import { launchInputSchema, type LaunchInput, type LaunchRecord } from "../../shared/launch";
import { t } from "../../shared/text";
import { atomicWriteFile, statKey } from "../atomic-io";
import { unifiedDbPath } from "../unified-db";
import {
  isEnoent,
  JOURNAL_FILE,
  journalSchema,
  LAUNCH_ID_PATTERN,
  MAX_JOURNAL_BYTES,
  type Journal,
  type LaunchSqliteRepo,
} from "./sqlite-repo";

/** Minimum interval before re-checking unchanged directory contents on hot indexed queries. */
const DISK_SYNC_THROTTLE_MS = 2_000;
/** Small-directory fast stat cap for in-place `writeFile` edits when dir mtime is unchanged. */
const SMALL_DIR_INLINE_CHECK_LIMIT = 8;

/**
 * Bidirectional JSON mirror and legacy `launches/*.json` disk-to-SQLite synchronizer.
 * Uses directory mtime + throttle gating so unchanged directories skip `readdir + N×stat`,
 * never overwrites newer SQLite rows with older JSON mirrors, and never batch-deletes
 * SQLite-only rows written by another process.
 */
export class LaunchDiskSync {
  private readonly syncedFiles = new Map<string, { key: string; launchId: string | null }>();
  private syncInFlight: Promise<void> | null = null;
  private initialSyncDone = false;
  private lastDirStatKey: string | null = null;
  private lastSyncAt = 0;

  constructor(
    private readonly root: string,
    private readonly repo: LaunchSqliteRepo,
    private readonly mirrorJson: boolean,
    private readonly hasPendingWrite: (launchId: string) => boolean,
  ) {}

  private async refreshDirStatKey(): Promise<void> {
    try {
      const info = await stat(this.root, { bigint: true });
      if (info.isDirectory()) {
        this.lastDirStatKey = statKey(info);
        this.lastSyncAt = Date.now();
      }
    } catch {
      /* ignore missing root */
    }
  }

  /**
   * Returns true if an existing SQLite row is strictly newer than the disk JSON file `info`,
   * preventing lagging JSON mirrors from overwriting fresher SQLite updates from sibling processes.
   */
  private isSqliteNewerThanFile(launchId: string, info: BigIntStats, fileKey: string): boolean {
    if (!existsSync(unifiedDbPath(this.repo.dbRoot))) return false;
    const mirrorMeta = this.repo.getMirrorMeta(launchId);
    if (!mirrorMeta) return false;
    if (mirrorMeta.lastStatKey === fileKey) return true;
    const sqliteWrittenMs = Date.parse(mirrorMeta.migratedAt);
    const fileMtimeMs = Number(info.mtimeMs);
    if (!Number.isFinite(sqliteWrittenMs)) return false;
    // When SQLite was written via SQLite-only path (`legacyPath === null`), strictly refuse older/equal mtime JSON.
    if (mirrorMeta.legacyPath === null) {
      return fileMtimeMs <= sqliteWrittenMs;
    }
    return fileMtimeMs < sqliteWrittenMs;
  }

  invalidateRecord(name: string): void {
    const fileName = name.endsWith(".json") ? name : `${name}.json`;
    const launchId = fileName.slice(0, -5);
    this.syncedFiles.delete(fileName);
    this.lastDirStatKey = null;
    if (this.mirrorJson && LAUNCH_ID_PATTERN.test(launchId) && !existsSync(path.join(this.root, fileName))) {
      const mirrorMeta = existsSync(unifiedDbPath(this.repo.dbRoot)) ? this.repo.getMirrorMeta(launchId) : null;
      if (!mirrorMeta || mirrorMeta.legacyPath !== null) {
        this.repo.deleteRow(launchId);
      }
    }
  }

  markDeleted(id: string): void {
    this.syncedFiles.delete(`${id}.json`);
  }

  async readJournal(id: string, filePath: string): Promise<Journal | null> {
    const fileName = `${id}.json`;

    if (this.mirrorJson) {
      let info: BigIntStats | null = null;
      try {
        info = await stat(filePath, { bigint: true });
      } catch (error) {
        if (!isEnoent(error)) throw new Error(t("serverLaunch.journalReadFailed"));
      }

      if (info && info.isFile()) {
        const key = statKey(info);
        const synced = this.syncedFiles.get(fileName);
        if (synced?.key === key || this.isSqliteNewerThanFile(id, info, key)) {
          const row = this.repo.getRowById(id);
          if (row) {
            const parsed = this.repo.parseRowToJournal(row);
            if (parsed) {
              this.syncedFiles.set(fileName, { key, launchId: parsed.journal.launchId });
              return parsed.journal;
            }
          }
        }
        let raw: string;
        try {
          raw = await readFile(filePath, "utf8");
        } catch (error) {
          if (isEnoent(error)) return null;
          throw new Error(t("serverLaunch.journalReadFailed"));
        }
        try {
          const journal = journalSchema.parse(JSON.parse(raw));
          const fileIso = info.mtime.toISOString();
          this.repo.upsertRow(journal, fileIso, {
            legacyPath: filePath,
            statKey: key,
            writtenAtIso: fileIso,
          });
          this.syncedFiles.set(fileName, { key, launchId: journal.launchId });
          return journal;
        } catch {
          throw new Error(t("serverLaunch.journalReadFailed"));
        }
      }

      if (this.syncedFiles.has(fileName)) {
        this.syncedFiles.delete(fileName);
        if (!this.hasPendingWrite(id)) {
          this.repo.deleteRow(id);
        }
        return null;
      }
      if (existsSync(this.root) && !this.hasPendingWrite(id) && existsSync(unifiedDbPath(this.repo.dbRoot))) {
        const mirrorMeta = this.repo.getMirrorMeta(id);
        // Only remove rows explicitly known to have been mirrored to this JSON file; preserve SQLite-only rows from other processes.
        if (mirrorMeta && mirrorMeta.legacyPath !== null && path.resolve(mirrorMeta.legacyPath) === path.resolve(filePath)) {
          this.repo.deleteRow(id);
          return null;
        }
      }
    }

    const row = this.repo.getRowById(id);
    if (!row) return null;
    const parsed = this.repo.parseRowToJournal(row);
    if (!parsed) throw new Error(t("serverLaunch.journalReadFailed"));
    return parsed.journal;
  }

  async writeRecordLocked(record: Journal, targetFile: string, owned?: () => Promise<void>): Promise<void> {
    const fileName = `${record.launchId}.json`;
    if (this.mirrorJson) {
      await atomicWriteFile(targetFile, JSON.stringify(record, null, 2) + "\n", {
        fsync: true,
        fsyncDir: true,
        mode: 0o600,
        dirMode: 0o700,
        beforeRename: owned,
      });
      const info = await stat(targetFile, { bigint: true }).catch(() => null);
      const key = info?.isFile() ? statKey(info) : null;
      const writtenAtIso = info?.isFile()
        ? new Date(Math.max(Date.now(), Math.ceil(Number(info.mtimeMs)))).toISOString()
        : new Date().toISOString();
      this.repo.upsertRow(record, info?.mtime.toISOString(), {
        legacyPath: targetFile,
        statKey: key,
        writtenAtIso,
      });
      if (key) {
        this.syncedFiles.set(fileName, { key, launchId: record.launchId });
      } else {
        this.syncedFiles.delete(fileName);
      }
      await this.refreshDirStatKey();
      return;
    }

    await owned?.();
    this.repo.upsertRow(record, undefined, {
      legacyPath: null,
      statKey: null,
      writtenAtIso: new Date().toISOString(),
    });
  }

  async removeMirrorFile(filePath: string): Promise<void> {
    if (!this.mirrorJson) return;
    await unlink(filePath).catch(error => {
      if (!isEnoent(error)) throw error;
    });
    await this.refreshDirStatKey();
  }

  async saveQueuedInput(input: LaunchInput, queuedFilePath: string): Promise<void> {
    const validated = launchInputSchema.parse(input);
    this.repo.writeQueuedDoc(validated);
    if (this.mirrorJson) {
      await atomicWriteFile(queuedFilePath, JSON.stringify(validated), { dirMode: 0o700 });
    }
  }

  async readQueuedInput(id: string, queuedFilePath: string): Promise<LaunchInput | null> {
    if (this.mirrorJson) {
      try {
        const raw = await readFile(queuedFilePath, "utf8");
        const parsed = launchInputSchema.parse(JSON.parse(raw));
        this.repo.writeQueuedDoc(parsed);
        return parsed;
      } catch (error) {
        if (!isEnoent(error)) throw error;
      }
    }
    return this.repo.readQueuedDoc(id);
  }

  async clearQueuedInput(id: string, queuedFilePath: string): Promise<void> {
    this.repo.deleteQueuedDoc(id);
    await unlink(queuedFilePath).catch(() => undefined);
  }

  async migrateWorkspaceJournals(
    fromWorkspaceId: string,
    toWorkspaceId: string,
    listByWorkspaceId: (wsId: string) => Promise<LaunchRecord[]>,
    updateJournal: (id: string, change: (record: Journal) => Journal | null) => Promise<Journal | null>,
  ): Promise<number> {
    if (fromWorkspaceId === toWorkspaceId) return 0;
    let moved = 0;
    for (const record of await listByWorkspaceId(fromWorkspaceId)) {
      if (record.bound) continue;
      const updated = await updateJournal(record.launchId, journal => {
        if (journal.workspaceId !== fromWorkspaceId || journal.bound) return null;
        return { ...journal, workspaceId: toWorkspaceId, spaceId: toWorkspaceId };
      }).catch(() => null);
      if (updated && updated.workspaceId === toWorkspaceId) moved++;
    }
    return moved;
  }

  async markWorkspaceArchivedJournals(
    workspaceId: string,
    archived: boolean,
    listByWorkspaceId: (wsId: string) => Promise<LaunchRecord[]>,
    updateJournal: (id: string, change: (record: Journal) => Journal | null) => Promise<Journal | null>,
  ): Promise<number> {
    const wsId = workspaceId.trim();
    if (!wsId) return 0;
    const at = archived ? new Date().toISOString() : null;
    let updatedCount = 0;
    for (const record of await listByWorkspaceId(wsId)) {
      if (record.bound) continue;
      const alreadyMatches = archived ? Boolean(record.archivedAt) : !record.archivedAt;
      if (alreadyMatches) continue;
      let changed = false;
      await updateJournal(record.launchId, journal => {
        if (journal.workspaceId !== wsId || journal.bound) return null;
        const currentMatches = archived ? Boolean(journal.archivedAt) : !journal.archivedAt;
        if (currentMatches) return null;
        changed = true;
        return { ...journal, archivedAt: at };
      }).catch(() => null);
      if (changed) updatedCount++;
    }
    return updatedCount;
  }

  /**
   * Incrementally synchronizes `launches/*.json` files into SQLite `launch_records`:
   * - First call performs one initial directory sync.
   * - Subsequent calls check `stat(root)` (1 syscall): when directory mtime is unchanged, hot indexed
   *   queries skip `readdir + N×stat` completely within `DISK_SYNC_THROTTLE_MS`.
   * - Never overwrites newer SQLite rows with older JSON mirrors and never batch-deletes SQLite-only rows
   *   written by sibling processes.
   */
  async syncDiskToSqlite(options: { mode?: "indexed" | "scan"; force?: boolean } = {}): Promise<void> {
    if (!this.mirrorJson) return;
    if (this.syncInFlight) return this.syncInFlight;
    const mode = options.mode ?? "scan";
    const force = options.force === true;

    const run = (async () => {
      let dirInfo: BigIntStats | null = null;
      try {
        dirInfo = await stat(this.root, { bigint: true });
      } catch (error) {
        if (isEnoent(error)) {
          if (this.syncedFiles.size > 0) {
            for (const entry of this.syncedFiles.values()) {
              if (entry.launchId && !this.hasPendingWrite(entry.launchId)) {
                this.repo.deleteRow(entry.launchId);
              }
            }
            this.syncedFiles.clear();
          }
          this.lastDirStatKey = null;
          this.initialSyncDone = true;
          this.lastSyncAt = Date.now();
          return;
        }
        throw error;
      }

      if (!dirInfo.isDirectory()) return;
      const dirKey = statKey(dirInfo);
      const nowMs = Date.now();

      if (this.initialSyncDone && !force && this.lastDirStatKey === dirKey) {
        const withinThrottle = nowMs - this.lastSyncAt < DISK_SYNC_THROTTLE_MS;
        if (mode === "indexed" || (withinThrottle && this.syncedFiles.size > SMALL_DIR_INLINE_CHECK_LIMIT)) {
          return;
        }
        if (this.syncedFiles.size > 0 && this.syncedFiles.size <= SMALL_DIR_INLINE_CHECK_LIMIT) {
          // Small directory fast-path: zero `readdir`, only check existing known files for in-place overwrites.
          const limit = pLimit(8);
          await Promise.all([...this.syncedFiles.keys()].map(name => limit(() => this.syncOneFile(name))));
          this.lastSyncAt = Date.now();
          return;
        }
        if (withinThrottle) return;
      }

      let names: string[];
      try {
        names = (await readdir(this.root)).filter(name => JOURNAL_FILE.test(name));
      } catch (error) {
        if (isEnoent(error)) {
          this.lastDirStatKey = null;
          return;
        }
        throw error;
      }

      const seen = new Set(names);
      // Clean up files previously observed by this process whose JSON was explicitly deleted.
      for (const [name, entry] of [...this.syncedFiles.entries()]) {
        if (!seen.has(name)) {
          this.syncedFiles.delete(name);
          if (entry.launchId && !this.hasPendingWrite(entry.launchId) && !existsSync(path.join(this.root, name))) {
            this.repo.deleteRow(entry.launchId);
          }
        }
      }

      // On initial sync after restart, only reconcile rows explicitly recorded as mirrored to a file in `this.root`
      // (never delete SQLite-only rows written by another process with `mirrorJson: false` or unmirrored writes).
      if (!this.initialSyncDone && existsSync(unifiedDbPath(this.repo.dbRoot))) {
        const mirroredEntries = this.repo.listMirroredEntries();
        const staleIds: string[] = [];
        for (const entry of mirroredEntries) {
          if (!LAUNCH_ID_PATTERN.test(entry.launchId)) continue;
          if (path.dirname(path.resolve(entry.legacyPath)) !== path.resolve(this.root)) continue;
          const fileName = `${entry.launchId}.json`;
          if (seen.has(fileName) || this.hasPendingWrite(entry.launchId)) continue;
          if (!existsSync(path.join(this.root, fileName))) {
            staleIds.push(entry.launchId);
          }
        }
        this.repo.deleteRowsBatch(staleIds, launchId => {
          this.syncedFiles.delete(`${launchId}.json`);
        });
      }

      const limit = pLimit(12);
      await Promise.all(names.map(name => limit(() => this.syncOneFile(name))));
      this.initialSyncDone = true;
      this.lastDirStatKey = dirKey;
      this.lastSyncAt = Date.now();
    })();
    this.syncInFlight = run;
    try {
      await run;
    } finally {
      if (this.syncInFlight === run) this.syncInFlight = null;
    }
  }

  private async syncOneFile(name: string): Promise<void> {
    const full = path.join(this.root, name);
    let info: BigIntStats;
    try {
      info = await stat(full, { bigint: true });
    } catch {
      const prior = this.syncedFiles.get(name);
      this.syncedFiles.delete(name);
      if (prior?.launchId && !this.hasPendingWrite(prior.launchId)) this.repo.deleteRow(prior.launchId);
      return;
    }
    if (!info.isFile() || info.size > BigInt(MAX_JOURNAL_BYTES)) {
      const prior = this.syncedFiles.get(name);
      this.syncedFiles.delete(name);
      if (prior?.launchId && !this.hasPendingWrite(prior.launchId)) this.repo.deleteRow(prior.launchId);
      return;
    }
    const key = statKey(info);
    const cached = this.syncedFiles.get(name);
    if (cached?.key === key) return;

    const inferredId = name.slice(0, -5);
    if (LAUNCH_ID_PATTERN.test(inferredId) && this.isSqliteNewerThanFile(inferredId, info, key)) {
      this.syncedFiles.set(name, { key, launchId: inferredId });
      return;
    }

    let handle;
    try {
      handle = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch {
      this.syncedFiles.delete(name);
      return;
    }
    try {
      const opened = await handle.stat({ bigint: true });
      if (!opened.isFile() || statKey(opened) !== key) {
        this.syncedFiles.delete(name);
        return;
      }
      let launchId: string | null = null;
      try {
        const journal = journalSchema.parse(JSON.parse(await handle.readFile("utf8")));
        if (`${journal.launchId}.json` === name) {
          if (!this.isSqliteNewerThanFile(journal.launchId, opened, key)) {
            const fileIso = opened.mtime.toISOString();
            this.repo.upsertRow(journal, fileIso, {
              legacyPath: full,
              statKey: key,
              writtenAtIso: fileIso,
            });
          }
          launchId = journal.launchId;
        }
      } catch {
        /* Not a launch record (or half-written by an older version): leave it out. */
      }
      this.syncedFiles.set(name, { key, launchId });
    } finally {
      await handle.close();
    }
  }
}
