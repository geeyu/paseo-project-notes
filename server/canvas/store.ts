import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import pLimit from "p-limit";
import {
  CANVAS_FILE,
  COMMENTS_FILE,
  type Anchor,
  type Artboard,
  type AttachedReportFormat,
  type AttachedReportKind,
  type AttachedReportMeta,
  attachedReportMetaSchema,
  type Comment,
  type CommentsFile,
  type CommentStatus,
  commentsFileSchema,
  compareReportBodySchema,
  type CompareReportBody,
  type DesignRevisionSnapshot,
  defaultWorkflow,
  EMPTY_COMMENTS,
  isOpen,
  MANIFEST_FILE,
  normalizeStages,
  REPORTS_DIR,
  REPORTS_FILE,
  reportsFileSchema,
  type ReportsFile,
  slugSchema,
} from "../../shared/canvas/design";
import { prune } from "../../shared/canvas/tweaks";
import type { DesignSummary, DesignView } from "../../shared/canvas/rpc";
import type { MarkdownBlock } from "../../shared/canvas/markdown-schema";
import { t } from "../../shared/text";
import { loadColdExport, type ColdLoaderOptions } from "../cold-loader";
import { externalLockFile, withPathLock } from "../path-lock";
import {
  captureRevisionSnapshot as captureDesignRevisionSnapshot,
  listRevisionSnapshots,
  type CaptureRevisionInput,
} from "../design-library";
import type { InlineAssetMemo } from "./inline";
import { designDir, designRoot, resolveInside } from "./paths";
import { readTweakValuesFromDir } from "./page-ops";
import type { ImportResult } from "./zip-exchange";
import {
  describe,
  ensureDesignExists,
  formatZodError,
  hash,
  isMissing,
  readManifest,
  readManifestFromDir,
  renderArtboardFromDir,
  statKey,
  walk,
  writeFileAtomic,
  writeManifest,
} from "./store-core";
import {
  DesignWorkflowError,
  enterRevisingIfApprovedUnlocked,
  readWorkflowFromDir,
  transitionAfterCommentsSent,
  withDesignDirLock,
} from "./workflow-store";

// ---- Re-exports (100% backwards-compatible facade) ---------------------------------------

export {
  writeFileAtomic,
  isInitialized,
  initCanvas,
  refreshGuide,
  readManifest,
  readManifestFromDir,
  writeManifest,
  type ManifestRead,
} from "./store-core";

export {
  DesignWorkflowError,
  readWorkflowFromDir,
  readWorkflow,
  updateWorkflow,
  submitReview,
  approveDesign,
  startRevision,
  discardRevision,
  resolveDecision,
  reopenDecision,
  convergeDecision,
  reconcileDesignWorkflow,
  undoLastReconcile,
  addDecision,
  recordRevisionChange,
  markRevisionSynced,
  type ApproveDesignInput,
  type ApproveDesignResult,
  type DiscardRevisionInput,
  type ResolveDecisionInput,
  type ConvergeDecisionInput,
  type ReconcileDesignInput,
  type MarkSyncedInput,
} from "./workflow-store";

export type { ImportResult };

/** An export bigger than this is refused; it travels to the app in one message. */
export const MAX_EXPORT_BYTES = 20 * 1024 * 1024;
/** An import that unpacks to more than this is refused. */
export const MAX_IMPORT_BYTES = 50 * 1024 * 1024;

export async function exportDesign(
  root: string,
  slug: string,
  designKey?: string,
  env?: Record<string, string | undefined>,
): Promise<{ fileName: string; zip: Buffer }> {
  const { exportDesign: run } = await loadColdExport(env ? { env } : undefined);
  return run(root, slug, designKey, env);
}

export async function importDesign(
  root: string,
  zip: Buffer,
  designKey?: string,
  env?: Record<string, string | undefined>,
): Promise<ImportResult> {
  const { importDesign: run } = await loadColdExport(env ? { env } : undefined);
  return run(root, zip, designKey, env);
}

export {
  ConflictError,
  addManualArtboard,
  updateManualArtboard,
  deleteManualArtboard,
  moveElement,
  editText,
  moveArtboard,
  readTweakValues,
  saveTweaks,
  setTweaks,
  unusedVariables,
  renameDesign,
  type AddManualArtboardInput,
  type UpdateManualArtboardInput,
} from "./page-ops";

// ---- Attached reports --------------------------------------------------------------------

export async function readReportsFromDir(dir: string): Promise<ReportsFile> {
  const file = path.join(dir, REPORTS_FILE);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if (isMissing(error)) return { version: 1, reports: [] };
    throw error;
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    throw new Error(`${path.basename(dir)}/${REPORTS_FILE} is not valid JSON: ${describe(error)}`);
  }
  const parsed = reportsFileSchema.safeParse(json);
  if (!parsed.success) throw new Error(`${path.basename(dir)}/${REPORTS_FILE}: ${formatZodError(parsed.error)}`);
  return parsed.data;
}

export function readReports(root: string, slug: string, designKey?: string, env?: Record<string, string | undefined>): Promise<ReportsFile> {
  return readReportsFromDir(designDir(root, slug, designKey, env));
}

export interface AddReportInput {
  id: string;
  title: string;
  kind: AttachedReportKind;
  format: AttachedReportFormat;
  summary?: string;
  baselineVersion?: string | null;
  stageId?: string;
  createdBy?: "agent" | "user";
  /** Base file name inside reports/; defaults to <id>.<extension>. Slashes are refused. */
  fileName?: string;
  content: string;
}

function reportExtension(format: AttachedReportFormat): string {
  return format === "markdown" ? "md" : format === "html" ? "html" : "json";
}

export function addReport(
  root: string,
  slug: string,
  input: AddReportInput,
  nowIso: string,
  designKey?: string,
  env?: Record<string, string | undefined>,
): Promise<AttachedReportMeta> {
  const dir = designDir(root, slug, designKey, env);
  return withPathLock(externalLockFile(dir, "reports", env), async () => {
    await ensureDesignExists(dir, slug);
    const extension = reportExtension(input.format);
    const name = input.fileName ?? `${input.id}.${extension}`;
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\.(?:md|html|json)$/.test(name) || name.includes("..")) {
      throw new DesignWorkflowError("INVALID_REPORT_FILE", t("serverCanvas.reportInvalidFileName", { name }));
    }
    if (!name.endsWith(`.${extension}`)) {
      throw new DesignWorkflowError("INVALID_REPORT_FILE", t("serverCanvas.reportFormatExtensionMismatch", { format: input.format, extension }));
    }
    const meta = attachedReportMetaSchema.parse({
      id: input.id,
      title: input.title,
      kind: input.kind,
      format: input.format,
      file: `${REPORTS_DIR}/${name}`,
      ...(input.summary ? { summary: input.summary } : {}),
      ...(input.baselineVersion !== undefined ? { baselineVersion: input.baselineVersion } : {}),
      ...(input.stageId ? { stageId: input.stageId } : {}),
      createdBy: input.createdBy ?? "agent",
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    const reportsDir = path.join(dir, REPORTS_DIR);
    const target = path.resolve(dir, meta.file);
    const relative = path.relative(reportsDir, target);
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
      throw new DesignWorkflowError("INVALID_REPORT_FILE", t("serverCanvas.reportPathOutOfBounds", { file: meta.file }));
    }
    await mkdir(reportsDir, { recursive: true });
    await writeFileAtomic(target, input.content);
    const current = await readReportsFromDir(dir);
    const reports = [...current.reports];
    const index = reports.findIndex((candidate) => candidate.id === meta.id);
    if (index >= 0) reports[index] = { ...meta, createdAt: reports[index]!.createdAt };
    else reports.push(meta);
    await writeFileAtomic(path.join(dir, REPORTS_FILE), `${JSON.stringify(reportsFileSchema.parse({ version: 1, reports }), null, 2)}\n`);
    return reports.find((candidate) => candidate.id === meta.id) ?? meta;
  });
}

export interface ReportContent {
  meta: AttachedReportMeta;
  markdown?: string;
  blocks?: MarkdownBlock[];
  html?: string;
  compare?: CompareReportBody;
}

export async function readReportContent(
  root: string,
  slug: string,
  reportId: string,
  designKey?: string,
  env?: Record<string, string | undefined>,
): Promise<ReportContent> {
  const dir = designDir(root, slug, designKey, env);
  const file = await readReportsFromDir(dir);
  const meta = file.reports.find((candidate) => candidate.id === reportId);
  if (!meta) throw new DesignWorkflowError("REPORT_NOT_FOUND", t("serverCanvas.reportNotFound", { id: reportId }));
  if (!meta.file.startsWith(`${REPORTS_DIR}/`) || meta.file.includes("..") || meta.file.includes("\\")) {
    throw new DesignWorkflowError("INVALID_REPORT_FILE", t("serverCanvas.reportInvalidPath", { file: meta.file }));
  }
  const reportsDir = path.join(dir, REPORTS_DIR);
  let target: string;
  try {
    target = await resolveInside(reportsDir, dir, meta.file);
  } catch (error) {
    if (isMissing(error)) throw new DesignWorkflowError("REPORT_FILE_MISSING", t("serverCanvas.reportFileMissing", { file: meta.file }));
    throw new DesignWorkflowError("INVALID_REPORT_FILE", t("serverCanvas.reportPathOutOfBounds", { file: meta.file }));
  }
  let text: string;
  try {
    text = await readFile(target, "utf8");
  } catch (error) {
    throw isMissing(error) ? new DesignWorkflowError("REPORT_FILE_MISSING", t("serverCanvas.reportFileMissing", { file: meta.file })) : error;
  }
  if (meta.format === "markdown") {
    const { parseMarkdown } = await loadColdExport(env ? { env } : undefined);
    return { meta, markdown: text, blocks: parseMarkdown(text) };
  }
  if (meta.format === "html") return { meta, html: text };
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new DesignWorkflowError("INVALID_REPORT_CONTENT", t("serverCanvas.reportInvalidJson", { id: meta.id }));
  }
  const parsed = compareReportBodySchema.safeParse(json);
  if (!parsed.success) {
    throw new DesignWorkflowError("INVALID_REPORT_CONTENT", t("serverCanvas.reportValidationFailed", { id: meta.id, detail: formatZodError(parsed.error) }));
  }
  return { meta, compare: parsed.data };
}

// ---- Artboards & directory enumeration ---------------------------------------------------

/**
 * Adds one artboard to a design. When it pairs with another artboard that has no group yet, both
 * join that artboard's new group, so the image sits beside the screen it belongs to.
 */
export function addArtboard(
  root: string,
  slug: string,
  artboard: Artboard,
  paired?: string,
  designKey?: string,
  env?: Record<string, string | undefined>,
): Promise<void> {
  const dir = designDir(root, slug, designKey, env);
  return withDesignDirLock(dir, async () => {
    const read = await readManifest(root, slug, designKey, env);
    if (!read.manifest) throw new Error(read.error);
    if (read.manifest.artboards.some((candidate) => candidate.id === artboard.id)) {
      throw new Error(`Artboard ${artboard.id} already exists`);
    }
    const artboards = read.manifest.artboards.map((candidate) =>
      candidate.id === paired && candidate.group === undefined && artboard.group !== undefined
        ? { ...candidate, group: artboard.group }
        : candidate,
    );
    artboards.push(artboard);
    await writeManifest(root, slug, { ...read.manifest, artboards }, designKey, env);
    await enterRevisingIfApprovedUnlocked(dir, slug).catch(() => undefined);
  }, env);
}

/** The design folders: every direct child of design/ that has a design.json. */
export async function listSlugs(root: string, designKey?: string, env?: Record<string, string | undefined>): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(designRoot(root, designKey, env), { withFileTypes: true });
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
  const slugs: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !slugSchema.safeParse(entry.name).success) continue;
    try {
      await stat(path.join(designRoot(root, designKey, env), entry.name, MANIFEST_FILE));
      slugs.push(entry.name);
    } catch {
      // A folder without design.json is not a design.
    }
  }
  return slugs.sort();
}

// ---- Comments ----------------------------------------------------------------------------

export async function readCommentsFromDir(dir: string, slug: string): Promise<CommentsFile> {
  const file = path.join(dir, COMMENTS_FILE);
  let text: string;
  try {
    // Reject symlinks escaping the design directory (P2-5 defense-in-depth).
    const [dirReal, fileReal] = await Promise.all([realpath(dir), realpath(file)]);
    const rel = path.relative(dirReal, fileReal);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error(`${slug}/${COMMENTS_FILE}: symlink escapes design directory`);
    }
    text = await readFile(fileReal, "utf8");
  } catch (error) {
    if (isMissing(error)) return EMPTY_COMMENTS;
    throw error;
  }
  const parsed = commentsFileSchema.safeParse(JSON.parse(text));
  if (!parsed.success) throw new Error(`${slug}/${COMMENTS_FILE}: ${formatZodError(parsed.error)}`);
  return parsed.data;
}

export async function readComments(root: string, slug: string, designKey?: string, env?: Record<string, string | undefined>): Promise<CommentsFile> {
  return readCommentsFromDir(designDir(root, slug, designKey, env), slug);
}

/** Reads, changes and writes comments.json directly inside a resolved design folder, serialized per design. */
export function updateCommentsInDir<T>(
  dir: string,
  slug: string,
  change: (file: CommentsFile) => { file: CommentsFile; result: T },
  env?: Record<string, string | undefined>,
  lockDataRoot?: string,
): Promise<T> {
  return withPathLock(externalLockFile(dir, "comments", env, lockDataRoot), async () => {
    try {
      await stat(path.join(dir, MANIFEST_FILE));
    } catch (error) {
      throw isMissing(error) ? new Error(`No design ${slug}`) : error;
    }
    const { file, result } = change(await readCommentsFromDir(dir, slug));
    await writeFileAtomic(path.join(dir, COMMENTS_FILE), `${JSON.stringify(commentsFileSchema.parse(file), null, 2)}\n`);
    return result;
  });
}

/** Reads, changes and writes comments.json, one change at a time per design. */
export function updateComments<T>(
  root: string,
  slug: string,
  change: (file: CommentsFile) => { file: CommentsFile; result: T },
  designKey?: string,
  env?: Record<string, string | undefined>,
): Promise<T> {
  return updateCommentsInDir(designDir(root, slug, designKey, env), slug, change, env);
}

function newCommentId(): string {
  return `c-${randomBytes(6).toString("hex")}`;
}

export function addCommentInDir(
  dir: string,
  slug: string,
  body: string,
  anchor: Anchor,
  now: number,
  env?: Record<string, string | undefined>,
  lockDataRoot?: string,
  maxComments?: number,
): Promise<Comment> {
  return updateCommentsInDir(dir, slug, (file) => {
    if (typeof maxComments === "number" && file.comments.length >= maxComments) {
      const err = new Error(`Maximum comment limit (${maxComments}) reached for this design.`) as Error & { code?: string };
      err.code = "COMMENTS_LIMIT_REACHED";
      throw err;
    }
    const comment: Comment = { id: newCommentId(), number: file.nextNumber, body, anchor, status: "pending", createdAt: now };
    return {
      file: { ...file, nextNumber: file.nextNumber + 1, comments: [...file.comments, comment] },
      result: comment,
    };
  }, env, lockDataRoot);
}

export function addComment(
  root: string,
  slug: string,
  body: string,
  anchor: Anchor,
  now: number,
  designKey?: string,
  env?: Record<string, string | undefined>,
): Promise<Comment> {
  return addCommentInDir(designDir(root, slug, designKey, env), slug, body, anchor, now, env);
}

function replaceComment(
  file: CommentsFile,
  id: string,
  change: (comment: Comment) => Comment,
): { file: CommentsFile; result: Comment } {
  const index = file.comments.findIndex((comment) => comment.id === id);
  const current = file.comments[index];
  if (!current) throw new Error(`No comment ${id}`);
  const updated = change(current);
  const comments = [...file.comments];
  comments[index] = updated;
  return { file: { ...file, comments }, result: updated };
}

export function editComment(
  root: string,
  slug: string,
  id: string,
  edit: { body?: string; status?: CommentStatus },
  now: number,
  designKey?: string,
  env?: Record<string, string | undefined>,
): Promise<Comment> {
  return updateComments(root, slug, (file) =>
    replaceComment(file, id, (comment) => {
      const next: Comment = { ...comment };
      if (edit.body !== undefined) next.body = edit.body;
      if (edit.status !== undefined && edit.status !== comment.status) {
        next.status = edit.status;
        if (edit.status === "resolved") next.resolvedAt = now;
        else {
          delete next.resolvedAt;
          delete next.resolution;
        }
        if (edit.status === "pending") delete next.sentAt;
      }
      return next;
    }), designKey, env);
}

export function deleteComment(root: string, slug: string, id: string, designKey?: string, env?: Record<string, string | undefined>): Promise<void> {
  return updateComments(root, slug, (file) => {
    if (!file.comments.some((comment) => comment.id === id)) throw new Error(`No comment ${id}`);
    return { file: { ...file, comments: file.comments.filter((comment) => comment.id !== id) }, result: undefined };
  }, designKey, env);
}

export async function markSent(
  root: string,
  slug: string,
  ids: readonly string[],
  now: number,
  designKey?: string,
  env?: Record<string, string | undefined>,
): Promise<void> {
  const wanted = new Set(ids);
  await updateComments(root, slug, (file) => ({
    file: {
      ...file,
      comments: file.comments.map((comment) =>
        wanted.has(comment.id) && comment.status === "pending" ? { ...comment, status: "sent" as const, sentAt: now } : comment,
      ),
    },
    result: undefined,
  }), designKey, env);
  await transitionAfterCommentsSent(root, slug, designKey, env);
}

export interface Resolution {
  resolved: number[];
  unknown: string[];
}

export interface ResolveRequest {
  /** The pin number (3, "#3") or the comment id. */
  comment: string | number;
  /** What changed for this comment; the canvas shows it on the comment. */
  note?: string;
}

/** Marks comments resolved, each with its own note. */
export function resolveComments(
  root: string,
  slug: string,
  requests: readonly ResolveRequest[],
  now: number,
  designKey?: string,
  env?: Record<string, string | undefined>,
): Promise<Resolution> {
  return updateComments(root, slug, (file) => {
    const resolved: number[] = [];
    const unknown: string[] = [];
    const comments = [...file.comments];
    for (const { comment: ref, note } of requests) {
      const index = comments.findIndex((comment) =>
        typeof ref === "number" ? comment.number === ref : comment.id === ref || `#${comment.number}` === ref,
      );
      const current = comments[index];
      if (!current) {
        unknown.push(String(ref));
        continue;
      }
      comments[index] = { ...current, status: "resolved", resolvedAt: now, ...(note ? { resolution: note } : {}) };
      resolved.push(current.number);
    }
    return { file: { ...file, comments }, result: { resolved, unknown } };
  }, designKey, env);
}

// ---- Versioning, summary & view rendering ------------------------------------------------

async function designVersionFromDir(dir: string): Promise<string> {
  const files: string[] = [];
  await walk(dir, files);
  files.sort();
  const limit = pLimit(16);
  return hash(await Promise.all(files.map((file) => limit(() => statKey(file)))));
}

/** Changes when any file of the design changes. */
export async function designVersion(root: string, slug: string, designKey?: string, env?: Record<string, string | undefined>): Promise<string> {
  return designVersionFromDir(designDir(root, slug, designKey, env));
}

async function listVersionForSlugs(
  root: string,
  slugs: readonly string[],
  designKey?: string,
  env?: Record<string, string | undefined>,
): Promise<string> {
  const limit = pLimit(12);
  const keys = await Promise.all(
    slugs.map((slug) => limit(() => statKey(path.join(designDir(root, slug, designKey, env), MANIFEST_FILE)))),
  );
  keys.push(await statKey(path.join(designRoot(root, designKey, env), CANVAS_FILE)));
  return hash(keys);
}

export async function listVersion(root: string, designKey?: string, env?: Record<string, string | undefined>): Promise<string> {
  const slugs = await listSlugs(root, designKey, env);
  return listVersionForSlugs(root, slugs, designKey, env);
}

/** Changes when any file of any design in these workspaces changes, or one starts using the canvas. */
export async function workspacesVersion(roots: readonly string[], designKey?: string, env?: Record<string, string | undefined>): Promise<string> {
  const rootLimit = pLimit(8);
  const designLimit = pLimit(12);
  const keys = await Promise.all(
    roots.map((root) => rootLimit(async () => {
      const slugs = await listSlugs(root, designKey, env);
      const [designs, version] = await Promise.all([
        Promise.all(
          slugs.map((slug) => designLimit(async () => `${slug}:${await designVersion(root, slug, designKey, env)}`)),
        ),
        listVersionForSlugs(root, slugs, designKey, env),
      ]);
      designs.sort();
      return `${root}\n${version}\n${designs.join("\n")}`;
    })),
  );
  keys.sort();
  return hash(keys);
}

export async function summarize(root: string, slug: string, designKey?: string, env?: Record<string, string | undefined>): Promise<DesignSummary> {
  const [read, comments] = await Promise.all([
    readManifest(root, slug, designKey, env),
    readComments(root, slug, designKey, env).catch(() => EMPTY_COMMENTS),
  ]);
  const openComments = comments.comments.filter(isOpen).length;
  if (!read.manifest) return { slug, title: slug, kind: null, artboards: 0, openComments, error: read.error };
  return {
    slug,
    title: read.manifest.title,
    kind: read.manifest.kind,
    artboards: read.manifest.artboards.length,
    openComments,
    error: null,
  };
}

export function viewDesign(
  root: string,
  slug: string,
  designKey?: string,
  env?: Record<string, string | undefined>,
  coldLoader?: ColdLoaderOptions,
): Promise<DesignView> {
  const effectiveColdLoader = coldLoader ?? (env ? { env } : undefined);
  return viewDesignFromDir(designDir(root, slug, designKey, env), slug, designRoot(root, designKey, env), effectiveColdLoader);
}

export function captureRevisionSnapshot(
  root: string,
  slug: string,
  input: CaptureRevisionInput = {},
  designKey?: string,
  env?: Record<string, string | undefined>,
): Promise<DesignRevisionSnapshot | null> {
  return captureDesignRevisionSnapshot(designDir(root, slug, designKey, env), input, env);
}

/** Renders one design directly from a folder (live working dir or `baselines/<version>/`). */
export async function viewDesignFromDir(
  dir: string,
  slug: string,
  directory: string,
  coldLoader?: ColdLoaderOptions,
): Promise<DesignView> {
  const [read, version, workflow, reports, revisions] = await Promise.all([
    readManifestFromDir(dir, slug),
    designVersionFromDir(dir),
    readWorkflowFromDir(dir).catch(() => defaultWorkflow()),
    readReportsFromDir(dir).catch(() => ({ version: 1 as const, reports: [] })),
    listRevisionSnapshots(dir).catch(() => []),
  ]);
  let comments: Comment[] = [];
  let commentsError: string | null = null;
  try {
    comments = (await readCommentsFromDir(dir, slug)).comments;
  } catch (error) {
    commentsError = describe(error);
  }
  const stages = normalizeStages(read.manifest);
  if (!read.manifest) {
    return {
      slug, directory, manifest: null, error: read.error, commentsError,
      artboards: [], comments, tweakValues: {}, version, stages, workflow, reports: reports.reports, devAgents: [], revisions,
    };
  }
  const artboardLimit = pLimit(8);
  const assetMemo: InlineAssetMemo = { files: new Map(), dataUrls: new Map(), stylesheets: new Map() };
  const artboards = await Promise.all(
    read.manifest.artboards.map((artboard) =>
      artboardLimit(() => renderArtboardFromDir(dir, artboard, { assetMemo, ...(coldLoader ? { coldLoader } : {}) })),
    ),
  );
  const tweakValues = prune(
    read.manifest.tweaks ?? [],
    await readTweakValuesFromDir(dir, slug).catch(() => ({})),
  );
  return {
    slug, directory, manifest: read.manifest, error: null, commentsError,
    artboards, comments, tweakValues, version, stages, workflow, reports: reports.reports, devAgents: [], revisions,
  };
}
