import { readFile, readdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import {
  isRawInternalId,
  resolveSpaceDisplayTitle,
  sanitizeDisplayTitle,
  shortEntityTag,
} from "../../shared/display-labels";
import {
  exportRecordSchema,
  type ExportRecord,
  type ReportExportRequest,
  type ReportLaunch,
  type ReportSpacePage,
} from "../../shared/report";
import { INBOX_PROJECT_ID } from "../../shared/schema";
import { t } from "../../shared/text";
import { atomicWriteJson } from "../atomic-io";
import { withFileLock } from "../file-lock";
import { BoardStore } from "../store";
import {
  cleanEntityName,
  exportRecordsFile,
  exportsDirectory,
  reportRoot,
  type BuildExportDeps,
  type ExportBoardData,
  type ExportRecordOptions,
} from "./types";

const projectRowSchema = z.looseObject({
  projectId: z.string(),
  customName: z.string().nullable().optional(),
  displayName: z.string().nullable().optional(),
});

const taxonomyFileSchema = z.looseObject({
  pools: z.array(z.looseObject({
    id: z.string(),
    name: z.string().optional(),
  })).default([]),
});

const spacesFileSchema = z.looseObject({
  version: z.literal(1).optional(),
  entries: z.record(z.string(), z.looseObject({
    key: z.string().optional(),
    workspaceId: z.string().optional(),
    title: z.string().optional(),
    projectId: z.string().optional(),
    state: z.string().optional(),
    updatedAt: z.string().optional(),
  })),
});

const launchRowSchema = z.looseObject({
  launchId: z.string().optional(),
  projectId: z.string().optional(),
  itemId: z.string().nullable().optional(),
  workspaceId: z.string().nullable().optional(),
  spaceId: z.string().nullable().optional(),
  agentId: z.string().nullable().optional(),
  pageId: z.string().nullable().optional(),
  defId: z.string().nullable().optional(),
  workflowStage: z.string().nullable().optional(),
  stage: z.string().optional(),
  status: z.string().optional(),
  archivedAt: z.string().nullable().optional(),
  title: z.string().optional(),
  createdAt: z.string().optional(),
  at: z.string().optional(),
});

interface LaunchJournalRow {
  launchId: string;
  projectId?: string;
  itemId?: string;
  workspaceId?: string;
  spaceId?: string;
  agentId?: string;
  pageId?: string;
  defId?: string;
  workflowStage?: string;
  stage?: string;
  status?: string;
  archivedAt?: string;
  title?: string;
  createdAt?: string;
}

export async function loadTaskTitlesByIds(
  root: string,
  ids: ReadonlySet<string>,
  deps: BuildExportDeps,
  request: ReportExportRequest,
): Promise<Map<string, string>> {
  const titles = new Map<string, string>();
  if (ids.size === 0) return titles;
  if (deps.loadBoard) {
    const data = await Promise.resolve(deps.loadBoard(request)).catch(() => null);
    if (data) {
      for (const board of data.boards) {
        for (const item of board.items) {
          if (!ids.has(item.id)) continue;
          const clean = sanitizeDisplayTitle(item.title, { allowPlaceholder: true, maxLength: 200 });
          if (clean) titles.set(item.id, clean);
        }
      }
    }
    return titles;
  }
  const store = new BoardStore(path.join(root, "boards"));
  try {
    const found = await store.getItemsByIds(ids, { includeDeleted: true }).catch(() => new Map());
    for (const [id, entry] of found) {
      const clean = sanitizeDisplayTitle(entry.item.title, { allowPlaceholder: true, maxLength: 200 });
      if (clean) titles.set(id, clean);
    }
  } finally {
    store.close();
  }
  return titles;
}

async function loadProjectNames(root: string): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  const paseo = path.resolve(root, "..", "..");
  const raw = await readFile(path.join(paseo, "projects", "projects.json"), "utf8").catch(() => null);
  if (!raw) return names;
  try {
    const parsed: unknown = JSON.parse(raw);
    const rows = z.array(projectRowSchema).safeParse(parsed);
    if (!rows.success) return names;
    for (const row of rows.data) {
      const name = cleanEntityName(row.customName ?? row.displayName);
      if (name) names.set(row.projectId, name);
    }
  } catch { /* a missing or edited project list only omits names */ }
  return names;
}

export async function loadPoolNames(root: string): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  const raw = await readFile(path.join(root, "taxonomy.json"), "utf8").catch(() => null);
  if (!raw) return names;
  try {
    const parsed: unknown = JSON.parse(raw);
    const file = taxonomyFileSchema.safeParse(parsed);
    if (!file.success) return names;
    for (const pool of file.data.pools) {
      const name = cleanEntityName(pool.name);
      if (pool.id && name) names.set(pool.id, name);
    }
  } catch { /* a missing or edited taxonomy file only omits pool names */ }
  return names;
}

export async function defaultLoadBoard(root: string): Promise<ExportBoardData> {
  const store = new BoardStore(path.join(root, "boards"));
  try {
    const [{ entries }, names] = await Promise.all([store.readEntries(), loadProjectNames(root)]);
    if (!names.has(INBOX_PROJECT_ID)) names.set(INBOX_PROJECT_ID, t("board.inbox"));
    return {
      boards: entries.map(entry => entry.snapshot),
      projects: [...names].map(([id, name]) => ({ id, name })),
    };
  } finally {
    store.close();
  }
}

async function readLaunchJournals(root: string): Promise<LaunchJournalRow[]> {
  const folder = path.join(root, "launches");
  const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
  const jsonEntries = entries.filter(item => item.isFile() && item.name.endsWith(".json"));
  const withMtime = await Promise.all(
    jsonEntries.map(async entry => {
      const info = await stat(path.join(folder, entry.name)).catch(() => null);
      return { name: entry.name, mtimeMs: info?.mtimeMs ?? 0 };
    }),
  );
  // Keep the 200 most recently updated launch files, then iterate in stable name order.
  withMtime.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
  const selected = withMtime.slice(0, 200).sort((a, b) => a.name.localeCompare(b.name));
  const launches: LaunchJournalRow[] = [];
  for (const entry of selected) {
    const raw = await readFile(path.join(folder, entry.name), "utf8").catch(() => null);
    if (!raw) continue;
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { continue; }
    const row = launchRowSchema.safeParse(parsed);
    if (!row.success) continue;
    const launchId = row.data.launchId ?? entry.name.replace(/\.json$/, "");
    launches.push({
      launchId,
      ...(row.data.projectId ? { projectId: row.data.projectId } : {}),
      ...(row.data.itemId ? { itemId: row.data.itemId } : {}),
      ...(row.data.workspaceId ? { workspaceId: row.data.workspaceId } : {}),
      ...(row.data.spaceId ? { spaceId: row.data.spaceId } : {}),
      ...(row.data.agentId ? { agentId: row.data.agentId } : {}),
      ...(row.data.pageId ? { pageId: row.data.pageId } : {}),
      ...(row.data.defId ? { defId: row.data.defId } : {}),
      ...(row.data.workflowStage ? { workflowStage: row.data.workflowStage } : {}),
      ...(row.data.stage ? { stage: row.data.stage } : {}),
      ...(row.data.status ? { status: row.data.status } : {}),
      ...(row.data.archivedAt ? { archivedAt: row.data.archivedAt } : {}),
      ...(row.data.title ? { title: row.data.title } : {}),
      ...(row.data.createdAt ?? row.data.at ? { createdAt: row.data.createdAt ?? row.data.at } : {}),
    });
  }
  return launches;
}

export async function defaultLoadSpacePages(root: string, knownItemTitles?: ReadonlyMap<string, string>): Promise<ReportSpacePage[]> {
  const raw = await readFile(path.join(root, "spaces" + ".json"), "utf8").catch(() => null);
  if (!raw) return [];
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return []; }
  const known = spacesFileSchema.safeParse(parsed);
  if (!known.success) return [];
  const [launches, board] = await Promise.all([
    readLaunchJournals(root),
    knownItemTitles ? Promise.resolve(null) : defaultLoadBoard(root).catch(() => ({ boards: [] })),
  ]);
  const itemTitles = new Map<string, string>(knownItemTitles);
  if (board) {
    for (const snapshot of board.boards) {
      for (const item of snapshot.items) {
        if (!itemTitles.has(item.id)) itemTitles.set(item.id, item.title);
      }
    }
  }
  const pages: ReportSpacePage[] = [];
  const spaces = Object.values(known.data.entries).sort((a, b) => (a.updatedAt ?? "").localeCompare(b.updatedAt ?? "") || (a.key ?? "").localeCompare(b.key ?? ""));
  for (const space of spaces) {
    const spaceId = space.workspaceId ?? space.key;
    if (!spaceId) continue;
    const spacePages = launches
      .filter(launch => launch.workspaceId === spaceId || launch.spaceId === spaceId)
      .sort((a, b) => (a.createdAt ?? "").localeCompare(b.createdAt ?? "") || a.launchId.localeCompare(b.launchId));
    const linkedTaskTitles = spacePages
      .map(launch => (launch.itemId ? itemTitles.get(launch.itemId) : undefined))
      .filter((value): value is string => Boolean(value));
    const spaceTitle = resolveSpaceDisplayTitle({
      wsTitle: space.title,
      storedTitle: space.key,
      taskTitles: linkedTaskTitles,
      archived: space.state === "archived" || space.state === "closed",
      formatMultiTask: (firstTitle, count) => t("boot.spaceMultiTaskTitle", { title: firstTitle, count }),
      untitledFallback: t("boot.spaceUntitled"),
      archivedFallback: t("boot.spaceArchivedUntitled"),
    });
    for (const launch of spacePages) {
      const pageId = launch.pageId ?? launch.agentId ?? launch.launchId;
      const title =
        sanitizeDisplayTitle(launch.itemId ? itemTitles.get(launch.itemId) : undefined, { allowPlaceholder: true })
        ?? sanitizeDisplayTitle(launch.title, { allowPlaceholder: true })
        ?? sanitizeDisplayTitle(launch.workflowStage, { allowPlaceholder: true })
        ?? sanitizeDisplayTitle(launch.defId, { allowPlaceholder: true })
        ?? (isRawInternalId(launch.launchId)
          ? `${t("launchStatus.sessionFallback")} ${shortEntityTag(launch.launchId)}`
          : sanitizeDisplayTitle(launch.launchId, { allowPlaceholder: true }) ?? t("launchStatus.sessionFallback"));
      const stage = launch.workflowStage ?? launch.stage;
      const status = launch.archivedAt ? "archived" : launch.stage;
      pages.push({
        spaceId,
        spaceTitle,
        pageId,
        title,
        ...(stage ? { stage } : {}),
        ...(status ? { status } : {}),
      });
    }
  }
  return pages;
}

export async function defaultLoadLaunches(root: string, knownItemTitles?: ReadonlyMap<string, string>): Promise<ReportLaunch[]> {
  const [journals, board] = await Promise.all([
    readLaunchJournals(root),
    knownItemTitles ? Promise.resolve(null) : defaultLoadBoard(root).catch(() => ({ boards: [] })),
  ]);
  const itemTitles = new Map<string, string>(knownItemTitles);
  if (board) {
    for (const snapshot of board.boards) {
      for (const item of snapshot.items) {
        if (!itemTitles.has(item.id)) itemTitles.set(item.id, item.title);
      }
    }
  }
  return journals.map(journal => {
    const status = journal.archivedAt ? "archived" : (journal.status ?? journal.stage);
    const linkedTitle = journal.itemId ? sanitizeDisplayTitle(itemTitles.get(journal.itemId), { allowPlaceholder: true, maxLength: 120 }) : null;
    const journalTitle = sanitizeDisplayTitle(journal.title, { allowPlaceholder: true, maxLength: 120 });
    const workflowStage = sanitizeDisplayTitle(journal.workflowStage, { allowPlaceholder: true, maxLength: 120 })
      ?? sanitizeDisplayTitle(journal.defId, { allowPlaceholder: true, maxLength: 120 });
    const stage = linkedTitle ?? journalTitle ?? workflowStage ?? (journal.stage && journal.stage !== status ? sanitizeDisplayTitle(journal.stage, { allowPlaceholder: true, maxLength: 120 }) : null);
    return {
      launchId: journal.launchId,
      ...(journal.projectId ? { projectId: journal.projectId } : {}),
      ...(journal.itemId ? { itemId: journal.itemId } : {}),
      ...(stage ? { stage } : {}),
      ...(status ? { status } : {}),
      ...(journal.createdAt ? { createdAt: journal.createdAt } : {}),
    };
  });
}

// ---- Export record ledger (`exports.json`) -----------------------------------------

const recordQueues = new Map<string, Promise<unknown>>();

function withRecordsLock<T>(root: string, work: () => Promise<T>): Promise<T> {
  const key = path.resolve(root);
  const previous = recordQueues.get(key) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(() =>
    withFileLock(`${exportRecordsFile(key)}.lock`, () => work()),
  );
  const tail = run.then(() => undefined, () => undefined);
  recordQueues.set(key, tail);
  tail.then(() => { if (recordQueues.get(key) === tail) recordQueues.delete(key); });
  return run;
}

export function recordRoot(options: ExportRecordOptions = {}): string {
  return path.resolve(options.root ?? reportRoot(options.env));
}

async function readRecords(root: string): Promise<ExportRecord[]> {
  const raw = await readFile(exportRecordsFile(root), "utf8").catch(error => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  });
  if (raw === null) return [];
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new Error(t("serverReport.recordsCorrupted")); }
  let rows: unknown[] | null = null;
  if (Array.isArray(parsed)) rows = parsed;
  else if (parsed && typeof parsed === "object" && "exports" in parsed && Array.isArray(parsed.exports)) rows = parsed.exports;
  if (!rows) throw new Error(t("serverReport.recordsInvalidFormat"));
  return rows.flatMap(row => {
    const checked = exportRecordSchema.safeParse(row);
    return checked.success ? [checked.data] : [];
  });
}

export async function listExportRecords(options: ExportRecordOptions = {}): Promise<ExportRecord[]> {
  return readRecords(recordRoot(options));
}

export async function getExportRecord(id: string, options: ExportRecordOptions = {}): Promise<ExportRecord | null> {
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(id)) return null;
  const records = await listExportRecords(options);
  return records.find(record => record.id === id) ?? null;
}

export async function upsertExportRecord(record: ExportRecord, options: ExportRecordOptions = {}): Promise<ExportRecord> {
  const root = recordRoot(options);
  const checked = exportRecordSchema.parse(record);
  return withRecordsLock(root, async () => {
    const records = await readRecords(root);
    const index = records.findIndex(item => item.id === checked.id);
    if (index >= 0) records[index] = checked;
    else records.push(checked);
    await atomicWriteJson(exportRecordsFile(root), { version: 1, exports: records });
    return checked;
  });
}

export async function updateExportRecord(id: string, patch: Partial<Omit<ExportRecord, "id">>, options: ExportRecordOptions = {}): Promise<ExportRecord | null> {
  const root = recordRoot(options);
  return withRecordsLock(root, async () => {
    const records = await readRecords(root);
    const index = records.findIndex(item => item.id === id);
    if (index < 0) return null;
    const updated = exportRecordSchema.parse({ ...records[index], ...patch, id });
    records[index] = updated;
    await atomicWriteJson(exportRecordsFile(root), { version: 1, exports: records });
    return updated;
  });
}

/**
 * Whether an existing export record represents the same design as `(designKey, designSlug)`.
 * Exact keys always match; when either side lacks an explicit library key (legacy records or
 * slug-fallback keys), same slug matches so duplicates consolidate cleanly without colliding
 * two distinct explicit `note-*` / `ws-*` libraries that share a slug.
 */
export function isSameDesignShare(record: ExportRecord, designKey: string, designSlug: string): boolean {
  if (record.scope !== "design") return false;
  if (record.designSlug !== designSlug) return false;
  const recKey = record.designKey?.trim();
  if (!recKey || recKey === designSlug || designKey === designSlug) return true;
  return recKey === designKey;
}

function isInsideExportsDir(root: string, targetDir: string): boolean {
  const base = path.resolve(exportsDirectory(root));
  const resolved = path.resolve(targetDir);
  const rel = path.relative(base, resolved);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

export async function removeObsoleteExportDirs(root: string, dirs: readonly string[], keepDir?: string): Promise<void> {
  const keep = keepDir ? path.resolve(keepDir) : null;
  for (const dir of new Set(dirs.map(item => path.resolve(item)))) {
    if (keep && dir === keep) continue;
    if (!isInsideExportsDir(root, dir)) continue;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function activateExportRecord(
  root: string,
  id: string,
  patch: Partial<Omit<ExportRecord, "id">>,
  supersede?: { designKey: string; designSlug: string },
): Promise<{ record: ExportRecord | null; replacedDirs: string[] }> {
  return withRecordsLock(root, async () => {
    const records = await readRecords(root);
    const index = records.findIndex(item => item.id === id);
    if (index < 0) return { record: null, replacedDirs: [] };
    const updated = exportRecordSchema.parse({ ...records[index], ...patch, id });
    records[index] = updated;
    const replacedDirs: string[] = [];
    const next = supersede
      ? records.filter(item => {
        if (item.id === id) return true;
        if (item.status === "serving" && isSameDesignShare(item, supersede.designKey, supersede.designSlug)) {
          replacedDirs.push(item.dir);
          return false;
        }
        return true;
      })
      : records;
    await atomicWriteJson(exportRecordsFile(root), { version: 1, exports: next });
    return { record: updated, replacedDirs };
  });
}
