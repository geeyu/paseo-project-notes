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

/**
 * Bidirectional JSON mirror and legacy `launches/*.json` disk-to-SQLite synchronizer.
 * Uses `statKey` fingerprints so unchanged files skip disk reads completely.
 */
export class LaunchDiskSync {
  private readonly syncedFiles = new Map<string, { key: string; launchId: string | null }>();
  private syncInFlight: Promise<void> | null = null;

  constructor(
    private readonly root: string,
    private readonly repo: LaunchSqliteRepo,
    private readonly mirrorJson: boolean,
    private readonly hasPendingWrite: (launchId: string) => boolean,
  ) {}

  invalidateRecord(name: string): void {
    const fileName = name.endsWith(".json") ? name : `${name}.json`;
    const launchId = fileName.slice(0, -5);
    this.syncedFiles.delete(fileName);
    if (this.mirrorJson && LAUNCH_ID_PATTERN.test(launchId) && !existsSync(path.join(this.root, fileName))) {
      this.repo.deleteRow(launchId);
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
        if (synced?.key === key) {
          const row = this.repo.getRowById(id);
          if (row) {
            const parsed = this.repo.parseRowToJournal(row);
            if (parsed) return parsed.journal;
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
          this.repo.upsertRow(journal, info.mtime.toISOString());
          this.syncedFiles.set(fileName, { key, launchId: journal.launchId });
          return journal;
        } catch {
          throw new Error(t("serverLaunch.journalReadFailed"));
        }
      }

      if (this.syncedFiles.has(fileName)) {
        this.syncedFiles.delete(fileName);
        this.repo.deleteRow(id);
        return null;
      }
      if (existsSync(this.root) && !this.hasPendingWrite(id)) {
        if (existsSync(unifiedDbPath(this.repo.dbRoot)) && this.repo.hasRow(id)) {
          this.repo.deleteRow(id);
        }
        return null;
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
      this.repo.upsertRow(record, info?.mtime.toISOString());
      if (info?.isFile()) {
        this.syncedFiles.set(fileName, { key: statKey(info), launchId: record.launchId });
      } else {
        this.syncedFiles.delete(fileName);
      }
      return;
    }

    await owned?.();
    this.repo.upsertRow(record);
  }

  async removeMirrorFile(filePath: string): Promise<void> {
    if (!this.mirrorJson) return;
    await unlink(filePath).catch(error => {
      if (!isEnoent(error)) throw error;
    });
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
   * Synchronizes any new, modified, or deleted `launches/*.json` files into SQLite `launch_records`.
   * Unchanged files (identical `statKey`) skip disk reads completely; symlinks and corrupt/oversized
   * files are safely ignored.
   */
  async syncDiskToSqlite(): Promise<void> {
    if (!this.mirrorJson) return;
    if (this.syncInFlight) return this.syncInFlight;
    const run = (async () => {
      let names: string[];
      try {
        names = (await readdir(this.root)).filter(name => JOURNAL_FILE.test(name));
      } catch (error) {
        if (isEnoent(error)) {
          if (this.syncedFiles.size > 0) {
            for (const entry of this.syncedFiles.values()) {
              if (entry.launchId) this.repo.deleteRow(entry.launchId);
            }
            this.syncedFiles.clear();
          }
          return;
        }
        throw error;
      }

      const seen = new Set(names);
      for (const [name, entry] of [...this.syncedFiles.entries()]) {
        if (!seen.has(name)) {
          this.syncedFiles.delete(name);
          if (entry.launchId && !this.hasPendingWrite(entry.launchId) && !existsSync(path.join(this.root, name))) {
            this.repo.deleteRow(entry.launchId);
          }
        }
      }

      // Reconcile orphan SQLite rows whose `<launchId>.json` was externally deleted before this process scanned disk.
      if (existsSync(unifiedDbPath(this.repo.dbRoot))) {
        const persistedIds = this.repo.listAllIds();
        const staleIds: string[] = [];
        for (const launchId of persistedIds) {
          if (!LAUNCH_ID_PATTERN.test(launchId)) continue;
          const fileName = `${launchId}.json`;
          if (seen.has(fileName) || this.hasPendingWrite(launchId)) continue;
          if (!existsSync(path.join(this.root, fileName))) {
            staleIds.push(launchId);
          }
        }
        this.repo.deleteRowsBatch(staleIds, launchId => {
          this.syncedFiles.delete(`${launchId}.json`);
        });
      }

      const limit = pLimit(12);
      await Promise.all(names.map(name => limit(() => this.syncOneFile(name))));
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
      if (prior?.launchId) this.repo.deleteRow(prior.launchId);
      return;
    }
    if (!info.isFile() || info.size > BigInt(MAX_JOURNAL_BYTES)) {
      const prior = this.syncedFiles.get(name);
      this.syncedFiles.delete(name);
      if (prior?.launchId) this.repo.deleteRow(prior.launchId);
      return;
    }
    const key = statKey(info);
    const cached = this.syncedFiles.get(name);
    if (cached?.key === key) return;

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
          this.repo.upsertRow(journal, info.mtime.toISOString());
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
