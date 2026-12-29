import { randomBytes } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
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
import { atomicWriteJson } from "../atomic-io";
import { externalLockFile, withPathLock } from "../path-lock";
import type { DesignManifestData } from "../report/types";
import { pluginDataRoot } from "../store";
import {
  assertSafeSegment,
  clearJsonCache,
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

/** Editable folder metadata (name + note) kept beside the libraries, so folders can be renamed and annotated. */
export interface DesignFolderMeta {
  title?: string;
  note?: string;
  updatedAt?: string;
}

export function designFoldersFile(env: Record<string, string | undefined> = process.env): string {
  return path.join(pluginDataRoot(env), "design-folders.json");
}

export async function readDesignFolders(env: Record<string, string | undefined> = process.env): Promise<Record<string, DesignFolderMeta>> {
  try {
    const cached = await readJsonCached(designFoldersFile(env));
    const raw: unknown = cached?.value ?? null;
    if (!raw || typeof raw !== "object") return {};
    const out: Record<string, DesignFolderMeta> = {};
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (!SEGMENT.test(key) || !value || typeof value !== "object") continue;
      const record = value as Record<string, unknown>;
      out[key] = {
        ...(typeof record.title === "string" && record.title.trim() ? { title: record.title.trim().slice(0, 120) } : {}),
        ...(typeof record.note === "string" && record.note.trim() ? { note: record.note.trim().slice(0, 2000) } : {}),
        ...(typeof record.updatedAt === "string" ? { updatedAt: record.updatedAt } : {}),
      };
    }
    return out;
  } catch { return {}; }
}

export async function updateDesignFolder(folderKey: string, patch: { title?: string; note?: string }, env: Record<string, string | undefined> = process.env): Promise<DesignFolderMeta> {
  assertSafeSegment(folderKey, t("serverDesign.segmentFolderKey"));
  const file = designFoldersFile(env);
  return withPathLock(`${file}.lock`, async (owned) => {
    const all = await readDesignFolders(env);
    const previous = all[folderKey] ?? {};
    const next: DesignFolderMeta = {
      ...(patch.title !== undefined ? (patch.title.trim() ? { title: patch.title.trim().slice(0, 120) } : {}) : previous.title ? { title: previous.title } : {}),
      ...(patch.note !== undefined ? (patch.note.trim() ? { note: patch.note.trim().slice(0, 2000) } : {}) : previous.note ? { note: previous.note } : {}),
      updatedAt: new Date().toISOString(),
    };
    all[folderKey] = next;
    await atomicWriteJson(file, all, { beforeRename: owned });
    clearJsonCache(file);
    return next;
  });
}

/** Per-design ownership & manual archive metadata (project pool, task binding, archive override), keyed `${key}/${slug}`. */
export interface DesignMeta {
  poolId?: string | null;
  noteId?: string | null;
  archived?: boolean;
  dismissedNeedsYouAt?: string | null;
  updatedAt?: string;
}

export function designMetaFile(env: Record<string, string | undefined> = process.env): string {
  return path.join(pluginDataRoot(env), "design-meta.json");
}

export async function readDesignMeta(env: Record<string, string | undefined> = process.env): Promise<Record<string, DesignMeta>> {
  try {
    const cached = await readJsonCached(designMetaFile(env));
    const raw: unknown = cached?.value ?? null;
    if (!raw || typeof raw !== "object") return {};
    const out: Record<string, DesignMeta> = {};
    for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
      const parts = id.split("/");
      const valid = (parts.length === 1 && SEGMENT.test(parts[0]!)) || (parts.length === 2 && SEGMENT.test(parts[0]!) && SEGMENT.test(parts[1]!));
      if (!valid || !value || typeof value !== "object") continue;
      const record = value as Record<string, unknown>;
      const poolId = record.poolId === null ? null : typeof record.poolId === "string" && record.poolId.trim() ? record.poolId.trim().slice(0, 512) : undefined;
      const noteId = record.noteId === null ? null : typeof record.noteId === "string" && record.noteId.trim() ? record.noteId.trim().slice(0, 160) : undefined;
      const archived = typeof record.archived === "boolean" ? record.archived : undefined;
      const dismissedNeedsYouAt = typeof record.dismissedNeedsYouAt === "string" && record.dismissedNeedsYouAt.trim()
        ? record.dismissedNeedsYouAt.trim()
        : undefined;
      out[id] = {
        ...(poolId !== undefined ? { poolId } : {}),
        ...(noteId !== undefined ? { noteId } : {}),
        ...(archived !== undefined ? { archived } : {}),
        ...(dismissedNeedsYouAt !== undefined ? { dismissedNeedsYouAt } : {}),
        ...(typeof record.updatedAt === "string" ? { updatedAt: record.updatedAt } : {}),
      };
    }
    return out;
  } catch { return {}; }
}

function normalizeMetaValue(value: string | null | undefined, max: number): string | null | undefined {
  return value === undefined ? undefined : (value?.trim() ? value.trim().slice(0, max) : null);
}

async function writeDesignMetaAll(all: Record<string, DesignMeta>, env: Record<string, string | undefined>, beforeRename?: () => Promise<void>): Promise<void> {
  const file = designMetaFile(env);
  await atomicWriteJson(file, all, { beforeRename });
  clearJsonCache(file);
}

/** Merges a patch into one design's metadata; `null` explicitly unbinds the pool/task or clears manual archive override. */
export async function updateDesignMeta(
  key: string,
  slug: string,
  patch: { poolId?: string | null; noteId?: string | null; archived?: boolean | null; dismissedNeedsYouAt?: string | null },
  env: Record<string, string | undefined> = process.env,
): Promise<DesignMeta> {
  assertSafeSegment(key, t("serverDesign.segmentLibraryKey"));
  assertSafeSegment(slug, t("serverDesign.segmentDesignSlug"));
  const file = designMetaFile(env);
  return withPathLock(`${file}.lock`, async (owned) => {
    const all = await readDesignMeta(env);
    const id = `${key}/${slug}`;
    const previous = all[id] ?? {};
    const poolId = normalizeMetaValue(patch.poolId, 512);
    const noteId = normalizeMetaValue(patch.noteId, 160);
    const next: DesignMeta = {
      ...previous,
      ...(poolId !== undefined ? { poolId } : {}),
      ...(noteId !== undefined ? { noteId } : {}),
      updatedAt: new Date().toISOString(),
    };
    if (patch.archived === null) delete next.archived;
    else if (typeof patch.archived === "boolean") next.archived = patch.archived;
    if (patch.dismissedNeedsYouAt === null) delete next.dismissedNeedsYouAt;
    else if (typeof patch.dismissedNeedsYouAt === "string" && patch.dismissedNeedsYouAt.trim()) {
      next.dismissedNeedsYouAt = patch.dismissedNeedsYouAt.trim();
    }
    all[id] = next;
    await writeDesignMetaAll(all, env, owned);
    return next;
  });
}

/**
 * Manually sets a design's lifecycle state in `workflow.json` without triggering implementation,
 * agent launches, blocking decision checks, or baseline snapshot copies.
 */
export async function setLibraryDesignState(
  key: string,
  slug: string,
  state: DesignWorkflowFile["state"],
  env: Record<string, string | undefined> = process.env,
): Promise<{ state: DesignWorkflowFile["state"]; updatedAt: string }> {
  assertSafeSegment(key, t("serverDesign.segmentLibraryKey"));
  assertSafeSegment(slug, t("serverDesign.segmentDesignSlug"));
  const dir = path.join(designLibraryRoot(env), key, slug);
  const info = await stat(dir).catch(() => null);
  if (!info?.isDirectory()) throw new Error(t("serverDesign.designNotFound", { design: `${key}/${slug}` }));
  const workflowFile = path.join(dir, "workflow.json");
  return withPathLock(externalLockFile(dir, "workflow", env), async (owned) => {
    let current = defaultWorkflow();
    const raw = await readFile(workflowFile, "utf8").catch(() => null);
    if (raw !== null) {
      try {
        const parsed = designWorkflowFileSchema.safeParse(JSON.parse(raw));
        if (parsed.success) current = parsed.data;
      } catch { /* fall back to default workflow */ }
    }
    if (state === "approved") {
      if (current.state === "approved") {
        return { state: current.state, updatedAt: current.updatedAt };
      }
      throw new Error("VALIDATION_ERROR: Cannot set design state directly to approved without locking a baseline snapshot; use approveDesign instead");
    }
    const nowIso = new Date().toISOString();
    const order: Record<DesignWorkflowFile["state"], number> = {
      drafting: 0,
      in_review: 1,
      approved: 2,
      implementing: 3,
      delivered: 4,
      revising: 2,
    };
    const isManualRollback = order[state] < order[current.state];
    const delivery = state === "delivered"
      ? (current.delivery ?? { deliveredAt: nowIso, summary: t("serverDesign.manualDeliveredSummary"), actor: "user" as const })
      : state === "drafting" || state === "in_review" || isManualRollback ? null : current.delivery;
    const next = designWorkflowFileSchema.parse({
      ...current,
      state,
      ...(delivery !== undefined ? { delivery } : {}),
      lastActor: "user",
      userLockedState: state === "drafting" || state === "in_review" || isManualRollback,
      stateHistory: [
        ...(current.stateHistory ?? []),
        {
          id: `t-${randomBytes(4).toString("hex")}`,
          from: current.state,
          to: state,
          actor: "user" as const,
          reason: t("serverDesign.manualStateReason", { state }),
          at: nowIso,
        },
      ].slice(-40),
      updatedAt: nowIso,
    });
    await atomicWriteJson(workflowFile, next, { beforeRename: owned });
    clearJsonCache(workflowFile);
    return { state: next.state, updatedAt: next.updatedAt };
  });
}

/** Default ownership for every design under one workspace/library key, e.g. a newly started independent design. */
export async function updateDesignKeyMeta(
  key: string,
  patch: { poolId?: string | null },
  env: Record<string, string | undefined> = process.env,
): Promise<DesignMeta> {
  assertSafeSegment(key, t("serverDesign.segmentLibraryKey"));
  const file = designMetaFile(env);
  return withPathLock(`${file}.lock`, async (owned) => {
    const all = await readDesignMeta(env);
    const previous = all[key] ?? {};
    const poolId = normalizeMetaValue(patch.poolId, 512);
    const next: DesignMeta = {
      ...previous,
      ...(poolId !== undefined ? { poolId } : {}),
      updatedAt: new Date().toISOString(),
    };
    all[key] = next;
    await writeDesignMetaAll(all, env, owned);
    return next;
  });
}
