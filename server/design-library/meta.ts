import { existsSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import pLimit from "p-limit";
import { z } from "zod";
import {
  artboardConnectionSchema,
  commentsFileSchema,
  type DesignWorkflowFile,
  defaultWorkflow,
  designWorkflowFileSchema,
  reportsFileSchema,
  type AttachedReportMeta,
} from "../../shared/canvas/design";
import {
  isSafeRelativeFile,
  type ReportArtboard,
  type ReportComment,
  type ReportOverview,
  type ReportStage,
} from "../../shared/report";
import { t } from "../../shared/text";
import { setDesignStateManual } from "../canvas/workflow-store";
import type { DesignManifestData } from "../report/types";
import { pluginDataRoot } from "../store";
import {
  enqueueUnifiedDbWrite,
  openUnifiedDb,
  unifiedDbPath,
  withUnifiedTx,
} from "../unified-db";
import {
  assertSafeSegment,
  designLibraryRoot,
  fingerprintCache,
  isSafeRelative,
  listCachedDesignRootKeysForRoot,
  readJsonCached,
  REPORT_LIBRARY_KEY,
  SEGMENT,
  sortEntries,
  type DesignLibraryEntry,
} from "./paths";

export interface DesignArtboardMeta {
  id: string;
  title: string;
  file: string;
  width?: number;
  height?: number;
  group?: string;
  stageId?: string;
}

export function parseManifestArtboards(raw: unknown): { title: string; description?: string; kind?: "report"; artboards: DesignArtboardMeta[] } | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  const title = typeof record.title === "string" && record.title.trim() ? record.title : "";
  const description = typeof record.description === "string" && record.description.trim() ? record.description : undefined;
  const list = Array.isArray(record.artboards) ? record.artboards : [];
  const artboards: DesignArtboardMeta[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const entry = item as Record<string, unknown>;
    if (typeof entry.id !== "string" || typeof entry.file !== "string") continue;
    if (!SEGMENT.test(entry.id) || !isSafeRelative(entry.file)) continue;
    artboards.push({
      id: entry.id,
      title: typeof entry.title === "string" && entry.title.trim() ? entry.title : entry.id,
      file: entry.file,
      ...(typeof entry.width === "number" ? { width: Math.trunc(entry.width) } : {}),
      ...(typeof entry.height === "number" ? { height: Math.trunc(entry.height) } : {}),
      ...(typeof entry.group === "string" && entry.group.trim() ? { group: entry.group.trim().slice(0, 200) } : {}),
      ...(typeof entry.stageId === "string" && entry.stageId.trim() ? { stageId: entry.stageId.trim().slice(0, 128) } : {}),
    });
  }
  return { title, ...(description ? { description } : {}), ...(record.kind === "report" ? { kind: "report" as const } : {}), artboards };
}

/** Reads design.json without throwing; missing or malformed manifests return null. */
export async function readDesignFolderManifest(dir: string): Promise<{ title: string; description?: string; kind?: "report"; artboards: DesignArtboardMeta[] } | null> {
  const cached = await readJsonCached(path.join(dir, "design.json"));
  return cached ? parseManifestArtboards(cached.value) : null;
}

/** Resolves a design folder by key + slug inside the single flat library. */
export async function resolveDesignFolder(key: string, slug: string, env: Record<string, string | undefined> = process.env): Promise<{ dir: string; live: boolean; kind?: "report" } | null> {
  const safeKey = assertSafeSegment(key, t("serverDesign.segmentLibraryKey"));
  const safeSlug = assertSafeSegment(slug, t("serverDesign.segmentDesignSlug"));
  const dir = path.join(designLibraryRoot(env), safeKey, safeSlug);
  if (!(await stat(dir).catch(() => null))?.isDirectory()) return null;
  const manifest = await readDesignFolderManifest(dir);
  return { dir, live: true, ...(safeKey === REPORT_LIBRARY_KEY || manifest?.kind === "report" ? { kind: "report" } : {}) };
}

// WeakMap parsed caches keyed by the exact raw JSON object reference returned by `readJsonCached`.
// Automatically invalidate whenever `readJsonCached` reloads or evicts an entry, avoiding repeated Zod runs.
const parsedWorkflowCache = new WeakMap<object, DesignWorkflowFile | null>();
const parsedReportsCache = new WeakMap<object, AttachedReportMeta[] | null>();
const parsedCommentsCache = new WeakMap<object, { openComments: number; comments: ReportComment[] } | null>();
const parsedManifestCache = new WeakMap<object, DesignManifestData | null>();

const cachedArtboardManifestSchema = z.looseObject({
  id: z.string().min(1),
  title: z.string().optional(),
  file: z.string().min(1),
  kind: z.string().optional(),
  width: z.number().optional(),
  height: z.number().optional(),
  group: z.string().optional(),
  stageId: z.string().optional(),
  note: z.string().optional(),
  x: z.number().optional(),
  y: z.number().optional(),
});

const cachedStageManifestSchema = z.looseObject({
  id: z.string().optional(),
  title: z.string().optional(),
  kind: z.string().optional(),
  summary: z.string().optional(),
  order: z.number().optional(),
});

const cachedOverviewManifestSchema = z.looseObject({
  goal: z.string().optional(),
  summary: z.string().optional(),
  audience: z.string().optional(),
  inScope: z.array(z.string()).optional(),
  outOfScope: z.array(z.string()).optional(),
  goals: z.array(z.string()).optional(),
  nonGoals: z.array(z.string()).optional(),
});

const cachedManifestSchema = z.looseObject({
  version: z.number().optional(),
  title: z.string().min(1),
  kind: z.string().optional(),
  archetype: z.enum(["diagram", "spec", "ui"]).optional(),
  description: z.string().optional(),
  overview: cachedOverviewManifestSchema.optional(),
  stages: z.array(cachedStageManifestSchema).optional(),
  artboards: z.array(cachedArtboardManifestSchema).default([]),
  connections: z.array(artboardConnectionSchema).optional(),
  storyOrder: z.array(z.string().min(1)).optional(),
});

const cachedRawCommentSchema = z.looseObject({
  id: z.string().optional(),
  number: z.number().optional(),
  body: z.string().optional(),
  status: z.string().optional(),
  createdAt: z.union([z.string(), z.number()]).optional(),
  resolvedAt: z.union([z.string(), z.number()]).optional(),
  resolution: z.string().optional(),
  anchor: z.looseObject({ artboardId: z.string().optional() }).optional(),
});

const cachedRawCommentsFileSchema = z.looseObject({ comments: z.array(cachedRawCommentSchema).default([]) });

function timestampText(value: string | number | undefined): string | undefined {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return new Date(value).toISOString();
  return undefined;
}

function parseWorkflowCached(raw: unknown): DesignWorkflowFile | null {
  if (!raw || typeof raw !== "object") return null;
  if (parsedWorkflowCache.has(raw)) return parsedWorkflowCache.get(raw) ?? null;
  const parsed = designWorkflowFileSchema.safeParse(raw);
  const result = parsed.success ? parsed.data : null;
  parsedWorkflowCache.set(raw, result);
  return result;
}

function parseReportsCached(raw: unknown): AttachedReportMeta[] | null {
  if (!raw || typeof raw !== "object") return null;
  if (parsedReportsCache.has(raw)) return parsedReportsCache.get(raw) ?? null;
  const parsed = reportsFileSchema.safeParse(raw);
  const result = parsed.success ? parsed.data.reports : null;
  parsedReportsCache.set(raw, result);
  return result;
}

function parseCommentsCached(raw: unknown): { openComments: number; comments: ReportComment[] } | null {
  if (!raw || typeof raw !== "object") return null;
  if (parsedCommentsCache.has(raw)) return parsedCommentsCache.get(raw) ?? null;
  let openComments = 0;
  const strict = commentsFileSchema.safeParse(raw);
  if (strict.success) {
    openComments = strict.data.comments.filter(comment => comment.status !== "resolved").length;
  }
  const loose = cachedRawCommentsFileSchema.safeParse(raw);
  const comments: ReportComment[] = [];
  if (loose.success) {
    loose.data.comments.forEach((comment, index) => {
      if (!comment.body) return;
      const createdAt = timestampText(comment.createdAt);
      const resolvedAt = timestampText(comment.resolvedAt);
      comments.push({
        id: comment.id ?? `comment-${index + 1}`,
        ...(typeof comment.number === "number" ? { number: comment.number } : {}),
        body: comment.body,
        ...(comment.status ? { status: comment.status } : {}),
        ...(createdAt ? { createdAt } : {}),
        ...(resolvedAt ? { resolvedAt } : {}),
        ...(comment.resolution ? { resolution: comment.resolution } : {}),
        ...(comment.anchor?.artboardId ? { artboardId: comment.anchor.artboardId } : {}),
      });
    });
  }
  if (!strict.success && loose.success) {
    openComments = comments.filter(comment => comment.status !== "resolved").length;
  }
  const result = strict.success || loose.success ? { openComments, comments } : null;
  parsedCommentsCache.set(raw, result);
  return result;
}

function parseManifestCached(raw: unknown): DesignManifestData | null {
  if (!raw || typeof raw !== "object") return null;
  if (parsedManifestCache.has(raw)) return parsedManifestCache.get(raw) ?? null;
  const result = cachedManifestSchema.safeParse(raw);
  if (!result.success) {
    parsedManifestCache.set(raw, null);
    return null;
  }
  const artboards: ReportArtboard[] = result.data.artboards
    .filter(artboard => isSafeRelativeFile(artboard.file))
    .map(artboard => ({
      id: artboard.id,
      title: artboard.title?.trim() || artboard.id,
      file: artboard.file,
      ...(artboard.kind ? { kind: artboard.kind } : {}),
      ...(typeof artboard.width === "number" ? { width: Math.trunc(artboard.width) } : {}),
      ...(typeof artboard.height === "number" ? { height: Math.trunc(artboard.height) } : {}),
      ...(artboard.group ? { group: artboard.group } : {}),
      ...(artboard.stageId ? { stageId: artboard.stageId } : {}),
      ...(artboard.note ? { note: artboard.note } : {}),
      ...(typeof artboard.x === "number" ? { x: Math.trunc(artboard.x) } : {}),
      ...(typeof artboard.y === "number" ? { y: Math.trunc(artboard.y) } : {}),
    }));
  const rawOverview = result.data.overview;
  const overview: ReportOverview | undefined = rawOverview ? {
    ...(rawOverview.goal ? { goal: rawOverview.goal } : {}),
    ...(rawOverview.summary ? { summary: rawOverview.summary } : {}),
    ...(rawOverview.audience ? { audience: rawOverview.audience } : {}),
    ...(rawOverview.inScope?.length ? { inScope: rawOverview.inScope } : {}),
    ...(rawOverview.outOfScope?.length ? { outOfScope: rawOverview.outOfScope } : {}),
    ...(rawOverview.goals?.length ? { goals: rawOverview.goals } : {}),
    ...(rawOverview.nonGoals?.length ? { nonGoals: rawOverview.nonGoals } : {}),
  } : undefined;
  let stages: ReportStage[] = (result.data.stages ?? [])
    .filter(stage => Boolean(stage.id || stage.title?.trim()))
    .map((stage, index) => ({
      id: stage.id ?? `stage-${index + 1}`,
      title: stage.title?.trim() || t("serverReport.defaultStageTitle", { index: index + 1 }),
      ...(stage.kind ? { kind: stage.kind } : {}),
      ...(stage.summary?.trim() ? { summary: stage.summary.trim() } : {}),
      order: typeof stage.order === "number" ? stage.order : index,
    }))
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  if (!stages.length && artboards.length) {
    const titles: string[] = [];
    for (const artboard of artboards) {
      const title = artboard.group?.trim() || t("serverReport.defaultArtboardGroup");
      if (!titles.includes(title)) titles.push(title);
    }
    stages = titles.map((title, index) => ({ id: `stage-${index + 1}`, title, order: index }));
  }
  const stageTitles = stages.map(stage => stage.title);
  const rawSummary = result.data.overview?.goal || result.data.overview?.summary || result.data.description || result.data.stages?.[0]?.summary || "";
  const cleanSummary = rawSummary.replace(/\s+/g, " ").trim();
  const summary = cleanSummary
    ? (cleanSummary.length > 240 ? `${cleanSummary.slice(0, 240).trimEnd()}…` : cleanSummary)
    : undefined;
  const parsed: DesignManifestData = {
    title: result.data.title,
    ...(result.data.kind ? { kind: result.data.kind } : {}),
    ...(result.data.archetype ? { archetype: result.data.archetype } : {}),
    ...(result.data.description ? { description: result.data.description } : {}),
    ...(summary ? { summary } : {}),
    ...(overview && Object.keys(overview).length ? { overview } : {}),
    ...(stages.length ? { stages } : {}),
    ...(stageTitles.length ? { stageTitles } : {}),
    artboards,
    ...(result.data.connections?.length ? { connections: result.data.connections } : {}),
    ...(result.data.storyOrder?.length ? { storyOrder: result.data.storyOrder } : {}),
  };
  parsedManifestCache.set(raw, parsed);
  return parsed;
}

/** Reads and caches a validated full design manifest via `readJsonCached` (avoiding duplicate disk reads & Zod parsing). */
export async function readDesignManifestCached(dir: string): Promise<DesignManifestData | null> {
  const cached = await readJsonCached(path.join(dir, "design.json"));
  return cached ? parseManifestCached(cached.value) : null;
}

/** One entry from metadata files only: design.json, workflow.json and reports.json. */
export async function readDesignLibraryEntry(root: string, key: string, slug: string): Promise<{ entry: DesignLibraryEntry; updatedNs: bigint }> {
  const absolute = path.join(root, key, slug);
  const [manifestFile, workflowFile, reportsFile] = await Promise.all([
    readJsonCached(path.join(absolute, "design.json")),
    readJsonCached(path.join(absolute, "workflow.json")),
    readJsonCached(path.join(absolute, "reports.json")),
  ]);
  const manifest = manifestFile ? parseManifestArtboards(manifestFile.value) : null;
  const title = manifest?.title || slug;
  let lastCommit: string | null = null;
  let baselineUpdatedAt: string | null = null;
  if (workflowFile) {
    const parsedWorkflow = parseWorkflowCached(workflowFile.value);
    if (parsedWorkflow) {
      const baseline = parsedWorkflow.baselines.find(candidate => candidate.version === parsedWorkflow.activeBaseline) ?? parsedWorkflow.baselines.at(-1);
      if (baseline) {
        lastCommit = baseline.commit;
        baselineUpdatedAt = baseline.approvedAt ?? null;
      }
    }
  }
  const cachedFingerprint = fingerprintCache.get(absolute);
  if (!lastCommit && cachedFingerprint) lastCommit = cachedFingerprint.commit;
  const timesNs = [manifestFile?.mtimeNs, workflowFile?.mtimeNs, reportsFile?.mtimeNs]
    .filter((value): value is bigint => typeof value === "bigint" && value > 0n);
  const updatedNs = timesNs.length ? timesNs.reduce((max, value) => (value > max ? value : max), 0n) : 0n;
  const updatedAt = updatedNs > 0n
    ? new Date(Number(updatedNs / 1_000_000n)).toISOString()
    : baselineUpdatedAt ?? cachedFingerprint?.updatedAt ?? null;
  return {
    updatedNs,
    entry: {
      key,
      slug,
      title,
      dir: `${key}/${slug}`,
      lastCommit: lastCommit || null,
      lastCommitAt: updatedAt,
      updatedAt,
    },
  };
}

/** Every design folder currently in `root`, newest updated first. */
export async function listDesignsForRoot(root: string): Promise<DesignLibraryEntry[]> {
  const keyNames = [...(await listCachedDesignRootKeysForRoot(root))];
  if (keyNames.length === 0) return [];
  return listDesignsForKeysInRoot(root, keyNames);
}

/** Only the named key folders under `root`, used by status polling to avoid walking the whole library. */
export async function listDesignsForKeysInRoot(root: string, keys: readonly string[]): Promise<DesignLibraryEntry[]> {
  const validKeys = [...new Set(keys)].filter(key => SEGMENT.test(key) && key !== "." && key !== "..");
  if (validKeys.length === 0) return [];
  const keyLimit = pLimit(8);
  const entryLimit = pLimit(12);
  const nested = await Promise.all(validKeys.map(key => keyLimit(async () => {
    const keyPath = path.join(root, key);
    const slugEntries = await readdir(keyPath, { withFileTypes: true }).catch(() => []);
    const slugs = slugEntries.filter(entry => entry.isDirectory() && !entry.name.startsWith("."));
    return Promise.all(slugs.map(slugEntry => entryLimit(() => readDesignLibraryEntry(root, key, slugEntry.name))));
  })));
  return sortEntries(nested.flat());
}

export interface DesignLibraryBundle {
  entry: DesignLibraryEntry;
  manifest: DesignManifestData | null;
  state: DesignStateSnapshot;
}

/** Reads entry metadata, full manifest, and workflow/reports/open-comment state in one pass without duplicate stat() calls. */
export async function readDesignLibraryBundle(
  root: string,
  key: string,
  slug: string,
): Promise<{ bundle: DesignLibraryBundle; updatedNs: bigint }> {
  const absolute = path.join(root, key, slug);
  const [manifestFile, workflowFile, reportsFile, commentsFile] = await Promise.all([
    readJsonCached(path.join(absolute, "design.json")),
    readJsonCached(path.join(absolute, "workflow.json")),
    readJsonCached(path.join(absolute, "reports.json")),
    readJsonCached(path.join(absolute, "comments.json")),
  ]);
  const manifest = manifestFile ? parseManifestCached(manifestFile.value) : null;
  const fallbackManifest = manifest ? null : (manifestFile ? parseManifestArtboards(manifestFile.value) : null);
  const title = manifest?.title || fallbackManifest?.title || slug;
  const parsedWorkflow = workflowFile ? parseWorkflowCached(workflowFile.value) : null;
  let lastCommit: string | null = null;
  let baselineUpdatedAt: string | null = null;
  if (parsedWorkflow) {
    const baseline = parsedWorkflow.baselines.find(candidate => candidate.version === parsedWorkflow.activeBaseline)
      ?? parsedWorkflow.baselines.at(-1);
    if (baseline) {
      lastCommit = baseline.commit;
      baselineUpdatedAt = baseline.approvedAt ?? null;
    }
  }
  const cachedFingerprint = fingerprintCache.get(absolute);
  if (!lastCommit && cachedFingerprint) lastCommit = cachedFingerprint.commit;
  const timesNs = [manifestFile?.mtimeNs, workflowFile?.mtimeNs, reportsFile?.mtimeNs]
    .filter((value): value is bigint => typeof value === "bigint" && value > 0n);
  const updatedNs = timesNs.length ? timesNs.reduce((max, value) => (value > max ? value : max), 0n) : 0n;
  const updatedAt = updatedNs > 0n
    ? new Date(Number(updatedNs / 1_000_000n)).toISOString()
    : baselineUpdatedAt ?? cachedFingerprint?.updatedAt ?? null;
  const workflow = parsedWorkflow ?? defaultWorkflow();
  const reports = (reportsFile ? parseReportsCached(reportsFile.value) : null) ?? [];
  const parsedComments = commentsFile ? parseCommentsCached(commentsFile.value) : null;
  return {
    updatedNs,
    bundle: {
      entry: {
        key,
        slug,
        title,
        dir: `${key}/${slug}`,
        lastCommit: lastCommit || null,
        lastCommitAt: updatedAt,
        updatedAt,
      },
      manifest,
      state: {
        workflow,
        reports,
        openComments: parsedComments?.openComments ?? 0,
      },
    },
  };
}

/** Lists designs for specific keys along with cached manifest & state in a single disk pass (newest first). */
export async function listDesignsWithMetaForKeysInRoot(
  root: string,
  keys: readonly string[],
): Promise<DesignLibraryBundle[]> {
  const existingKeys = await listCachedDesignRootKeysForRoot(root);
  const validKeys = [...new Set(keys)].filter(
    key => SEGMENT.test(key) && key !== "." && key !== ".." && existingKeys.has(key),
  );
  if (validKeys.length === 0) return [];
  const keyLimit = pLimit(8);
  const entryLimit = pLimit(12);
  const nested = await Promise.all(validKeys.map(key => keyLimit(async () => {
    const keyPath = path.join(root, key);
    const slugEntries = await readdir(keyPath, { withFileTypes: true }).catch(() => []);
    const slugs = slugEntries.filter(entry => entry.isDirectory() && !entry.name.startsWith("."));
    return Promise.all(slugs.map(slugEntry => entryLimit(() => readDesignLibraryBundle(root, key, slugEntry.name))));
  })));
  return nested
    .flat()
    .sort((a, b) => (a.updatedNs < b.updatedNs ? 1 : a.updatedNs > b.updatedNs ? -1 : 0) || a.bundle.entry.dir.localeCompare(b.bundle.entry.dir))
    .map(item => item.bundle);
}

/** Lists every design under `root` along with cached manifest & state in a single disk pass (newest first). */
export async function listDesignsWithMetaForRoot(root: string): Promise<DesignLibraryBundle[]> {
  const existingKeys = await listCachedDesignRootKeysForRoot(root);
  if (existingKeys.size === 0) return [];
  return listDesignsWithMetaForKeysInRoot(root, [...existingKeys]);
}

export interface DesignStateSnapshot {
  workflow: DesignWorkflowFile;
  reports: AttachedReportMeta[];
  openComments: number;
}

export interface DesignStateWithComments extends DesignStateSnapshot {
  comments: ReportComment[];
}

/**
 * Reads workflow.json, reports.json, and comments.json from a design folder using cached parsed
 * objects (zero redundant Zod validation on unchanged files); missing files fall back cleanly.
 */
export async function readDesignStateWithComments(dir: string): Promise<DesignStateWithComments> {
  const [workflowFile, reportsFile, commentsFile] = await Promise.all([
    readJsonCached(path.join(dir, "workflow.json")),
    readJsonCached(path.join(dir, "reports.json")),
    readJsonCached(path.join(dir, "comments.json")),
  ]);
  const workflow = (workflowFile ? parseWorkflowCached(workflowFile.value) : null) ?? defaultWorkflow();
  const reports = (reportsFile ? parseReportsCached(reportsFile.value) : null) ?? [];
  const parsedComments = commentsFile ? parseCommentsCached(commentsFile.value) : null;
  return {
    workflow,
    reports,
    openComments: parsedComments?.openComments ?? 0,
    comments: parsedComments?.comments ?? [],
  };
}

/** Reads workflow.json, reports.json and open comment count from a design folder; missing files fall back. */
export async function readDesignState(dir: string): Promise<DesignStateSnapshot> {
  const { workflow, reports, openComments } = await readDesignStateWithComments(dir);
  return { workflow, reports, openComments };
}

/** A workflow stage is an implementation stage unless its id says design. */
export function isImplementationStage(workflowStage: string | null | undefined): boolean {
  if (!workflowStage) return true;
  return !/(?:^|[-_])(?:design|designer)(?:$|[-_])/i.test(workflowStage);
}

export interface LaunchRecordLike {
  stage?: string | null;
  archivedAt?: string | null;
  agentId?: string | null;
  bound?: boolean | null;
  workflowStage?: string | null;
}

/** A started, unarchived implementation launch owned by the plugin; manually bound workspaces are not development pages. */
export function isImplementationLaunch(record: LaunchRecordLike): boolean {
  return record.stage === "started" && record.archivedAt === null && Boolean(record.agentId) && record.bound !== true && isImplementationStage(record.workflowStage);
}

/** True when a confirmed baseline exists and an active implementation agent has not synced it. */
export function needsDevSyncFor(workflow: DesignWorkflowFile, activeImplementationAgentIds: readonly string[]): boolean {
  if (!workflow.activeBaseline || activeImplementationAgentIds.length === 0) return false;
  const baseline = workflow.baselines.find((candidate) => candidate.version === workflow.activeBaseline);
  if (!baseline) return false;
  return activeImplementationAgentIds.some((agentId) => !baseline.syncedAgentIds.includes(agentId));
}

/** Editable folder metadata (name + note) persisted in SQLite `design_folders`. */
export interface DesignFolderMeta {
  title?: string;
  note?: string;
  updatedAt?: string;
}

/** Legacy path helper kept for migration/compatibility only; live folder metadata is stored in SQLite `design_folders`. */
export function designFoldersFile(env: Record<string, string | undefined> = process.env): string {
  return path.join(pluginDataRoot(env), "design-folders.json");
}

export async function readDesignFolders(env: Record<string, string | undefined> = process.env): Promise<Record<string, DesignFolderMeta>> {
  try {
    const root = pluginDataRoot(env);
    if (!existsSync(unifiedDbPath(root, env))) return {};
    const db = openUnifiedDb(root, env);
    const rows = db
      .prepare("SELECT folder_key, title, note, updated_at FROM design_folders")
      .all() as Array<{ folder_key: string; title: string | null; note: string | null; updated_at: string }>;
    const out: Record<string, DesignFolderMeta> = {};
    for (const row of rows) {
      if (!SEGMENT.test(row.folder_key)) continue;
      out[row.folder_key] = {
        ...(typeof row.title === "string" && row.title.trim() ? { title: row.title.trim().slice(0, 120) } : {}),
        ...(typeof row.note === "string" && row.note.trim() ? { note: row.note.trim().slice(0, 2000) } : {}),
        ...(typeof row.updated_at === "string" && row.updated_at ? { updatedAt: row.updated_at } : {}),
      };
    }
    return out;
  } catch {
    return {};
  }
}

export async function updateDesignFolder(
  folderKey: string,
  patch: { title?: string; note?: string },
  env: Record<string, string | undefined> = process.env,
): Promise<DesignFolderMeta> {
  assertSafeSegment(folderKey, t("serverDesign.segmentFolderKey"));
  const root = pluginDataRoot(env);
  const dbPath = unifiedDbPath(root, env);
  return enqueueUnifiedDbWrite(dbPath, async () => {
    const db = openUnifiedDb(root, env);
    return withUnifiedTx(db, () => {
      const existing = db
        .prepare("SELECT title, note FROM design_folders WHERE folder_key = ?")
        .get(folderKey) as { title: string | null; note: string | null } | undefined;
      const title = patch.title !== undefined
        ? (patch.title.trim() ? patch.title.trim().slice(0, 120) : null)
        : (existing?.title?.trim() ? existing.title.trim().slice(0, 120) : null);
      const note = patch.note !== undefined
        ? (patch.note.trim() ? patch.note.trim().slice(0, 2000) : null)
        : (existing?.note?.trim() ? existing.note.trim().slice(0, 2000) : null);
      const updatedAt = new Date().toISOString();
      db.prepare(
        `INSERT INTO design_folders (folder_key, title, note, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(folder_key) DO UPDATE SET
           title = excluded.title,
           note = excluded.note,
           updated_at = excluded.updated_at`,
      ).run(folderKey, title, note, updatedAt);
      return {
        ...(title ? { title } : {}),
        ...(note ? { note } : {}),
        updatedAt,
      };
    });
  });
}

/** Per-design ownership & manual archive metadata (project pool, task binding, archive override), keyed `${key}/${slug}`. */
export interface DesignMeta {
  poolId?: string | null;
  noteId?: string | null;
  archived?: boolean;
  dismissedNeedsYouAt?: string | null;
  workflowState?: DesignWorkflowFile["state"];
  updatedAt?: string;
}

/** Legacy path helper kept for migration/compatibility only; live metadata is stored in SQLite `design_records`. */
export function designMetaFile(env: Record<string, string | undefined> = process.env): string {
  return path.join(pluginDataRoot(env), "design-meta.json");
}

interface DesignRecordRow {
  id: string;
  design_key: string;
  slug: string | null;
  pool_id: string | null;
  note_id: string | null;
  archived: number | null;
  dismissed_needs_you_at: string | null;
  workflow_state: string | null;
  updated_at: string;
}

const VALID_WORKFLOW_STATES = new Set<DesignWorkflowFile["state"]>([
  "drafting",
  "in_review",
  "approved",
  "implementing",
  "delivered",
  "revising",
]);

/**
 * Encoding for nullable ownership columns (`pool_id`, `note_id`) in `design_records`:
 * - `NULL` => unset (`undefined`), so callers fall back to folder/note inheritance
 * - `""`   => explicitly unbound (`null`), preventing inherited fallbacks
 * - non-empty string => explicit binding
 */
function decodeOptionalNullableText(raw: string | null, max: number): string | null | undefined {
  if (raw === null) return undefined;
  if (raw === "") return null;
  const trimmed = raw.trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

function encodeOptionalNullableText(
  patchValue: string | null | undefined,
  existingRaw: string | null,
  max: number,
): string | null {
  if (patchValue === undefined) return existingRaw;
  if (patchValue === null) return "";
  const trimmed = patchValue.trim();
  return trimmed ? trimmed.slice(0, max) : "";
}

function rowToDesignMeta(row: DesignRecordRow): DesignMeta {
  const poolId = decodeOptionalNullableText(row.pool_id, 512);
  const noteId = decodeOptionalNullableText(row.note_id, 160);
  const archived = row.archived === 1 ? true : row.archived === 0 ? false : undefined;
  const dismissedNeedsYouAt = typeof row.dismissed_needs_you_at === "string" && row.dismissed_needs_you_at.trim()
    ? row.dismissed_needs_you_at.trim()
    : undefined;
  const workflowState = typeof row.workflow_state === "string" && VALID_WORKFLOW_STATES.has(row.workflow_state as DesignWorkflowFile["state"])
    ? (row.workflow_state as DesignWorkflowFile["state"])
    : undefined;
  return {
    ...(poolId !== undefined ? { poolId } : {}),
    ...(noteId !== undefined ? { noteId } : {}),
    ...(archived !== undefined ? { archived } : {}),
    ...(dismissedNeedsYouAt !== undefined ? { dismissedNeedsYouAt } : {}),
    ...(workflowState !== undefined ? { workflowState } : {}),
    ...(typeof row.updated_at === "string" && row.updated_at ? { updatedAt: row.updated_at } : {}),
  };
}

export async function readDesignMeta(env: Record<string, string | undefined> = process.env): Promise<Record<string, DesignMeta>> {
  try {
    const root = pluginDataRoot(env);
    if (!existsSync(unifiedDbPath(root, env))) return {};
    const db = openUnifiedDb(root, env);
    const rows = db
      .prepare(
        `SELECT id, design_key, slug, pool_id, note_id, archived, dismissed_needs_you_at, workflow_state, updated_at
         FROM design_records`,
      )
      .all() as unknown as DesignRecordRow[];
    const out: Record<string, DesignMeta> = {};
    for (const row of rows) {
      const parts = row.id.split("/");
      const valid = (parts.length === 1 && SEGMENT.test(parts[0]!)) || (parts.length === 2 && SEGMENT.test(parts[0]!) && SEGMENT.test(parts[1]!));
      if (!valid) continue;
      out[row.id] = rowToDesignMeta(row);
    }
    return out;
  } catch {
    return {};
  }
}

/** Synchronously merges a patch into one design's row in SQLite `design_records` inside an active or new transaction. */
export function updateDesignMetaInTx(
  db: DatabaseSync,
  key: string,
  slug: string,
  patch: {
    poolId?: string | null;
    noteId?: string | null;
    archived?: boolean | null;
    dismissedNeedsYouAt?: string | null;
    workflowState?: DesignWorkflowFile["state"] | null;
  },
): DesignMeta {
  assertSafeSegment(key, t("serverDesign.segmentLibraryKey"));
  assertSafeSegment(slug, t("serverDesign.segmentDesignSlug"));
  const id = `${key}/${slug}`;
  return withUnifiedTx(db, () => {
    const existing = db
      .prepare(
        `SELECT id, design_key, slug, pool_id, note_id, archived, dismissed_needs_you_at, workflow_state, updated_at
         FROM design_records WHERE id = ?`,
      )
      .get(id) as DesignRecordRow | undefined;
    const poolId = encodeOptionalNullableText(patch.poolId, existing?.pool_id ?? null, 512);
    const noteId = encodeOptionalNullableText(patch.noteId, existing?.note_id ?? null, 160);
    const archived = patch.archived === null
      ? null
      : typeof patch.archived === "boolean"
        ? (patch.archived ? 1 : 0)
        : (existing?.archived ?? null);
    const dismissedNeedsYouAt = patch.dismissedNeedsYouAt === null
      ? null
      : typeof patch.dismissedNeedsYouAt === "string" && patch.dismissedNeedsYouAt.trim()
        ? patch.dismissedNeedsYouAt.trim()
        : (existing?.dismissed_needs_you_at ?? null);
    const workflowState = patch.workflowState === undefined
      ? (existing?.workflow_state ?? null)
      : (patch.workflowState ?? null);
    const updatedAt = new Date().toISOString();
    db.prepare(
      `INSERT INTO design_records
         (id, design_key, slug, pool_id, note_id, archived, dismissed_needs_you_at, workflow_state, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         design_key = excluded.design_key,
         slug = excluded.slug,
         pool_id = excluded.pool_id,
         note_id = excluded.note_id,
         archived = excluded.archived,
         dismissed_needs_you_at = excluded.dismissed_needs_you_at,
         workflow_state = excluded.workflow_state,
         updated_at = excluded.updated_at`,
    ).run(id, key, slug, poolId, noteId, archived, dismissedNeedsYouAt, workflowState, updatedAt);
    return rowToDesignMeta({
      id,
      design_key: key,
      slug,
      pool_id: poolId,
      note_id: noteId,
      archived,
      dismissed_needs_you_at: dismissedNeedsYouAt,
      workflow_state: workflowState,
      updated_at: updatedAt,
    });
  });
}

/** Merges a patch into one design's metadata in SQLite `design_records`; `null` explicitly unbinds the pool/task or clears manual archive override. */
export async function updateDesignMeta(
  key: string,
  slug: string,
  patch: { poolId?: string | null; noteId?: string | null; archived?: boolean | null; dismissedNeedsYouAt?: string | null },
  env: Record<string, string | undefined> = process.env,
): Promise<DesignMeta> {
  assertSafeSegment(key, t("serverDesign.segmentLibraryKey"));
  assertSafeSegment(slug, t("serverDesign.segmentDesignSlug"));
  const root = pluginDataRoot(env);
  const dbPath = unifiedDbPath(root, env);
  return enqueueUnifiedDbWrite(dbPath, async () => {
    const db = openUnifiedDb(root, env);
    return updateDesignMetaInTx(db, key, slug, patch);
  });
}

/** Deletes one design's metadata row (or all rows for `key` when `slug` is omitted) inside an existing SQLite transaction. */
export function deleteDesignMetaInTx(db: DatabaseSync, key: string, slug?: string): boolean {
  assertSafeSegment(key, t("serverDesign.segmentLibraryKey"));
  if (slug !== undefined) {
    assertSafeSegment(slug, t("serverDesign.segmentDesignSlug"));
  }
  const result = slug !== undefined
    ? db.prepare("DELETE FROM design_records WHERE id = ?").run(`${key}/${slug}`)
    : db.prepare("DELETE FROM design_records WHERE design_key = ?").run(key);
  return Number(result.changes) > 0;
}

/** Deletes one design's metadata row (or all rows for `key` when `slug` is omitted) from SQLite `design_records`. */
export async function deleteDesignMeta(
  key: string,
  slug?: string,
  env: Record<string, string | undefined> = process.env,
): Promise<boolean> {
  assertSafeSegment(key, t("serverDesign.segmentLibraryKey"));
  if (slug !== undefined) {
    assertSafeSegment(slug, t("serverDesign.segmentDesignSlug"));
  }
  const root = pluginDataRoot(env);
  const dbPath = unifiedDbPath(root, env);
  if (!existsSync(dbPath)) return false;
  return enqueueUnifiedDbWrite(dbPath, async () => {
    const db = openUnifiedDb(root, env);
    return withUnifiedTx(db, () => deleteDesignMetaInTx(db, key, slug));
  });
}

/**
 * Manually sets a design's lifecycle state by delegating to the single authoritative statechart
 * writer (`setDesignStateManual` in `server/canvas/workflow-store.ts`), eliminating dual writes.
 */
export async function setLibraryDesignState(
  key: string,
  slug: string,
  state: DesignWorkflowFile["state"],
  env: Record<string, string | undefined> = process.env,
): Promise<{ state: DesignWorkflowFile["state"]; updatedAt: string }> {
  assertSafeSegment(key, t("serverDesign.segmentLibraryKey"));
  assertSafeSegment(slug, t("serverDesign.segmentDesignSlug"));
  return setDesignStateManual(`pn:key:${key}`, slug, state, new Date().toISOString(), key, env);
}

/** Default ownership for every design under one workspace/library key, e.g. a newly started independent design. */
export async function updateDesignKeyMeta(
  key: string,
  patch: { poolId?: string | null },
  env: Record<string, string | undefined> = process.env,
): Promise<DesignMeta> {
  assertSafeSegment(key, t("serverDesign.segmentLibraryKey"));
  const root = pluginDataRoot(env);
  const dbPath = unifiedDbPath(root, env);
  return enqueueUnifiedDbWrite(dbPath, async () => {
    const db = openUnifiedDb(root, env);
    return withUnifiedTx(db, () => {
      const existing = db
        .prepare(
          `SELECT id, design_key, slug, pool_id, note_id, archived, dismissed_needs_you_at, workflow_state, updated_at
           FROM design_records WHERE id = ?`,
        )
        .get(key) as DesignRecordRow | undefined;
      const poolId = encodeOptionalNullableText(patch.poolId, existing?.pool_id ?? null, 512);
      const updatedAt = new Date().toISOString();
      db.prepare(
        `INSERT INTO design_records
           (id, design_key, slug, pool_id, note_id, archived, dismissed_needs_you_at, workflow_state, updated_at)
         VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           pool_id = excluded.pool_id,
           updated_at = excluded.updated_at`,
      ).run(
        key,
        key,
        poolId,
        existing?.note_id ?? null,
        existing?.archived ?? null,
        existing?.dismissed_needs_you_at ?? null,
        existing?.workflow_state ?? null,
        updatedAt,
      );
      return rowToDesignMeta({
        id: key,
        design_key: key,
        slug: null,
        pool_id: poolId,
        note_id: existing?.note_id ?? null,
        archived: existing?.archived ?? null,
        dismissed_needs_you_at: existing?.dismissed_needs_you_at ?? null,
        workflow_state: existing?.workflow_state ?? null,
        updated_at: updatedAt,
      });
    });
  });
}
