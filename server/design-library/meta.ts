import { randomBytes } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import pLimit from "p-limit";
import {
  commentsFileSchema,
  type DesignWorkflowFile,
  defaultWorkflow,
  designWorkflowFileSchema,
  reportsFileSchema,
  type AttachedReportMeta,
} from "../../shared/canvas/design";
import { t } from "../../shared/text";
import { atomicWriteJson } from "../atomic-io";
import { externalLockFile, withPathLock } from "../path-lock";
import { pluginDataRoot } from "../store";
import {
  assertSafeSegment,
  clearJsonCache,
  designLibraryRoot,
  fingerprintCache,
  isSafeRelative,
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

/** One entry from metadata files only: design.json, workflow.json and reports.json. */
export async function readDesignLibraryEntry(root: string, key: string, slug: string): Promise<{ entry: DesignLibraryEntry; updatedNs: bigint }> {
  const absolute = path.join(root, key, slug);
  const manifestFile = await readJsonCached(path.join(absolute, "design.json"));
  const manifest = manifestFile ? parseManifestArtboards(manifestFile.value) : null;
  const title = manifest?.title || slug;
  const workflowFile = await readJsonCached(path.join(absolute, "workflow.json"));
  let lastCommit: string | null = null;
  let baselineUpdatedAt: string | null = null;
  if (workflowFile) {
    const parsed = designWorkflowFileSchema.safeParse(workflowFile.value);
    if (parsed.success) {
      const baseline = parsed.data.baselines.find(candidate => candidate.version === parsed.data.activeBaseline) ?? parsed.data.baselines.at(-1);
      if (baseline) {
        lastCommit = baseline.commit;
        baselineUpdatedAt = baseline.approvedAt ?? null;
      }
    }
  }
  const reportsFile = await readJsonCached(path.join(absolute, "reports.json"));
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
  const rootEntries = await readdir(root, { withFileTypes: true }).catch(error => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  });
  const keyNames = rootEntries
    .filter(entry => entry.isDirectory() && !entry.name.startsWith("."))
    .map(entry => entry.name);
  return listDesignsForKeysInRoot(root, keyNames);
}

/** Only the named key folders under `root`, used by status polling to avoid walking the whole library. */
export async function listDesignsForKeysInRoot(root: string, keys: readonly string[]): Promise<DesignLibraryEntry[]> {
  const validKeys = [...new Set(keys)].filter(key => SEGMENT.test(key) && key !== "." && key !== "..");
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

export interface DesignStateSnapshot {
  workflow: DesignWorkflowFile;
  reports: AttachedReportMeta[];
  openComments: number;
}

/** Reads workflow.json, reports.json and open comment count from a design folder; missing files fall back. */
export async function readDesignState(dir: string): Promise<DesignStateSnapshot> {
  let workflow = defaultWorkflow();
  let reports: AttachedReportMeta[] = [];
  let openComments = 0;
  const workflowFile = await readJsonCached(path.join(dir, "workflow.json"));
  if (workflowFile) {
    const parsed = designWorkflowFileSchema.safeParse(workflowFile.value);
    if (parsed.success) workflow = parsed.data;
  }
  const reportsFile = await readJsonCached(path.join(dir, "reports.json"));
  if (reportsFile) {
    const parsed = reportsFileSchema.safeParse(reportsFile.value);
    if (parsed.success) reports = parsed.data.reports;
  }
  const commentsFile = await readJsonCached(path.join(dir, "comments.json"));
  if (commentsFile) {
    const parsed = commentsFileSchema.safeParse(commentsFile.value);
    if (parsed.success) openComments = parsed.data.comments.filter((comment) => comment.status !== "resolved").length;
  }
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
