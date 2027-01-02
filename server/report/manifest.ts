import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { artboardConnectionSchema, deriveVersionTree } from "../../shared/canvas/design";
import {
  isSafeRelativeFile,
  reportNoteSchema,
  sanitizeLocalPaths,
  type ReportArtboard,
  type ReportAttachedReport,
  type ReportComment,
  type ReportNote,
  type ReportOverview,
  type ReportStage,
  type ReportWorkflow,
} from "../../shared/report-schema";
import type { BoardItem } from "../../shared/schema";
import { t } from "../../shared/text";
import { readDesignState } from "../design-library";
import type { DesignManifestData } from "./types";

const artboardManifestSchema = z.looseObject({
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

const stageManifestSchema = z.looseObject({
  id: z.string().optional(),
  title: z.string().optional(),
  kind: z.string().optional(),
  summary: z.string().optional(),
  order: z.number().optional(),
});

const overviewManifestSchema = z.looseObject({
  goal: z.string().optional(),
  summary: z.string().optional(),
  audience: z.string().optional(),
  inScope: z.array(z.string()).optional(),
  outOfScope: z.array(z.string()).optional(),
  goals: z.array(z.string()).optional(),
  nonGoals: z.array(z.string()).optional(),
});

const manifestSchema = z.looseObject({
  version: z.number().optional(),
  title: z.string().min(1),
  kind: z.string().optional(),
  archetype: z.enum(["diagram", "spec", "ui"]).optional(),
  description: z.string().optional(),
  overview: overviewManifestSchema.optional(),
  stages: z.array(stageManifestSchema).optional(),
  artboards: z.array(artboardManifestSchema).default([]),
  connections: z.array(artboardConnectionSchema).optional(),
  storyOrder: z.array(z.string().min(1)).optional(),
});

const SUMMARY_MAX_CHARS = 240;

function isInside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

/** The first readable one-line summary of a design: goal, overview summary, description, then its first stage. */
function manifestSummary(manifest: z.infer<typeof manifestSchema>): string | undefined {
  const raw = manifest.overview?.goal || manifest.overview?.summary || manifest.description || manifest.stages?.[0]?.summary || "";
  const text = raw.replace(/\s+/g, " ").trim();
  if (!text) return undefined;
  return text.length > SUMMARY_MAX_CHARS ? `${text.slice(0, SUMMARY_MAX_CHARS).trimEnd()}…` : text;
}

/** Reads design.json; artboards with a path that could climb out of the design folder are dropped. */
export async function readDesignManifest(designDir: string): Promise<DesignManifestData> {
  let raw: string;
  try { raw = await readFile(path.join(designDir, "design.json"), "utf8"); }
  catch { throw new Error(t("serverReport.missingManifest", { dir: designDir })); }
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new Error(t("serverReport.invalidManifestJson", { dir: designDir })); }
  const result = manifestSchema.safeParse(parsed);
  if (!result.success) throw new Error(t("serverReport.invalidManifestFormat", { message: result.error.issues[0]?.message ?? "unknown" }));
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
  const summary = manifestSummary(result.data);
  return {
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
}

/** Reads a design's workflow decisions, delivery proof and attached report bodies for the single-design share workbench. */
export async function readDesignShareExtras(designDir: string): Promise<{ workflow: ReportWorkflow; reports: ReportAttachedReport[] }> {
  const state = await readDesignState(designDir);
  const rawDelivery = state.workflow.delivery;
  const delivery = rawDelivery
    ? sanitizeLocalPaths({
        deliveredAt: rawDelivery.deliveredAt,
        ...(rawDelivery.commit ? { commit: rawDelivery.commit } : {}),
        ...(rawDelivery.branch ? { branch: rawDelivery.branch } : {}),
        ...(rawDelivery.taskId ? { taskId: rawDelivery.taskId } : {}),
        ...(rawDelivery.summary ? { summary: rawDelivery.summary } : {}),
        actor: rawDelivery.actor ?? "reconciler",
      })
    : rawDelivery === null
      ? null
      : undefined;
  const versionTree = deriveVersionTree(state.workflow);
  const currentNode = versionTree.currentVersionId
    ? versionTree.versions.find(node => node.id === versionTree.currentVersionId)
    : undefined;
  const currentVersionLabel =
    currentNode?.label?.trim()
    || state.workflow.activeBaseline?.trim()
    || state.workflow.workingVersion?.trim()
    || undefined;
  const currentBranch = currentNode?.branch?.trim() || undefined;
  const isPrimaryVersion = currentNode
    ? Boolean(versionTree.primaryVersionId && currentNode.id === versionTree.primaryVersionId)
    : undefined;
  const workflow: ReportWorkflow = {
    state: state.workflow.state,
    ...(state.workflow.activeBaseline !== undefined ? { activeBaseline: state.workflow.activeBaseline } : {}),
    ...(state.workflow.workingVersion ? { workingVersion: state.workflow.workingVersion } : {}),
    ...(currentVersionLabel ? { currentVersionLabel } : {}),
    ...(currentBranch ? { currentBranch } : {}),
    ...(isPrimaryVersion !== undefined ? { isPrimaryVersion } : {}),
    ...(state.workflow.lastActor ? { lastActor: state.workflow.lastActor } : {}),
    ...(delivery !== undefined ? { delivery } : {}),
    decisions: state.workflow.decisions.map(decision => {
      const rawEv = decision.evidence;
      const safeEvidence = rawEv
        ? sanitizeLocalPaths({
            ...(rawEv.turnId ? { turnId: rawEv.turnId } : {}),
            ...(rawEv.quote ? { quote: rawEv.quote } : {}),
            ...(rawEv.commit ? { commit: rawEv.commit } : {}),
            ...(rawEv.taskId ? { taskId: rawEv.taskId } : {}),
            ...(typeof rawEv.filesChanged === "number" ? { filesChanged: rawEv.filesChanged } : {}),
            ...(rawEv.note ? { note: rawEv.note } : {}),
          })
        : undefined;
      return {
        id: decision.id,
        title: decision.title,
        ...(decision.context ? { context: decision.context } : {}),
        ...(decision.stageId ? { stageId: decision.stageId } : {}),
        ...(decision.artboardId ? { artboardId: decision.artboardId } : {}),
        blocking: decision.blocking,
        options: decision.options.map(option => ({
          id: option.id,
          label: option.label,
          ...(option.description ? { description: option.description } : {}),
          ...(option.recommended !== undefined ? { recommended: option.recommended } : {}),
        })),
        status: decision.status,
        ...(decision.chosenOptionId !== undefined ? { chosenOptionId: decision.chosenOptionId } : {}),
        ...(decision.resolutionNote ? { resolutionNote: decision.resolutionNote } : {}),
        ...(decision.actor ? { actor: decision.actor } : {}),
        ...(safeEvidence && Object.keys(safeEvidence).length ? { evidence: safeEvidence } : {}),
      };
    }),
  };
  const realDesignDir = await realpath(designDir).catch(() => null);
  const reports: ReportAttachedReport[] = [];
  if (realDesignDir) {
    const realReportsRoot = path.join(realDesignDir, "reports");
    for (const report of state.reports) {
      if (!isSafeRelativeFile(report.file) || !report.file.startsWith("reports/")) continue;
      const candidate = path.resolve(realDesignDir, ...report.file.split("/"));
      if (!isInside(realDesignDir, candidate)) continue;
      const realReportFile = await realpath(candidate).catch(() => null);
      if (!realReportFile || !isInside(realDesignDir, realReportFile) || !isInside(realReportsRoot, realReportFile)) continue;
      const info = await stat(realReportFile).catch(() => null);
      if (!info?.isFile()) continue;
      const content = await readFile(realReportFile, "utf8").catch(() => null);
      if (content === null) continue;
      reports.push({
        id: report.id,
        title: report.title,
        kind: report.kind,
        format: report.format,
        file: report.file,
        ...(report.summary ? { summary: report.summary } : {}),
        content,
      });
    }
  }
  return { workflow, reports };
}

const designCommentSchema = z.looseObject({
  id: z.string().optional(),
  number: z.number().optional(),
  body: z.string().optional(),
  status: z.string().optional(),
  createdAt: z.union([z.string(), z.number()]).optional(),
  resolvedAt: z.union([z.string(), z.number()]).optional(),
  resolution: z.string().optional(),
  anchor: z.looseObject({ artboardId: z.string().optional() }).optional(),
});

const commentsFileSchema = z.looseObject({ comments: z.array(designCommentSchema).default([]) });

function timestampText(value: string | number | undefined): string | undefined {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return new Date(value).toISOString();
  return undefined;
}

export async function readDesignComments(designDir: string): Promise<ReportComment[]> {
  const raw = await readFile(path.join(designDir, "comments.json"), "utf8").catch(() => null);
  if (!raw) return [];
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return []; }
  const file = commentsFileSchema.safeParse(parsed);
  if (!file.success) return [];
  const comments: ReportComment[] = [];
  file.data.comments.forEach((comment, index) => {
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
  return comments;
}

export function trimComments(comments: ReportComment[] | undefined): ReportComment[] | undefined {
  if (!comments?.length) return undefined;
  const parsed = z.array(z.looseObject({
    id: z.union([z.string(), z.number()]).optional(),
    number: z.number().optional(),
    body: z.string(),
    author: z.string().optional(),
    status: z.string().optional(),
    createdAt: z.string().optional(),
    resolvedAt: z.string().nullable().optional(),
    resolution: z.string().optional(),
    artboardId: z.string().optional(),
  })).safeParse(comments.map(comment => ({
    id: comment.id,
    number: comment.number,
    body: comment.body,
    author: comment.author,
    status: comment.status,
    createdAt: comment.createdAt,
    resolvedAt: comment.resolvedAt,
    resolution: comment.resolution,
    artboardId: comment.artboardId,
  })));
  if (!parsed.success) return undefined;
  return parsed.data.flatMap((comment, index) => comment.body ? [{
    id: String(comment.id ?? `comment-${index + 1}`),
    ...(typeof comment.number === "number" ? { number: comment.number } : {}),
    body: comment.body,
    ...(comment.author ? { author: comment.author } : {}),
    ...(comment.status ? { status: comment.status } : {}),
    ...(comment.createdAt ? { createdAt: comment.createdAt } : {}),
    ...(comment.resolvedAt !== undefined ? { resolvedAt: comment.resolvedAt } : {}),
    ...(comment.resolution ? { resolution: comment.resolution } : {}),
    ...(comment.artboardId ? { artboardId: comment.artboardId } : {}),
  }] : []);
}

export function trimNote(
  item: BoardItem,
  projectName: string | null,
  poolName: string | null,
  comments: ReportComment[] | undefined,
): ReportNote {
  return reportNoteSchema.parse({
    id: item.id,
    projectId: item.projectId,
    ...(projectName ? { projectName } : {}),
    kind: item.kind,
    title: item.title,
    body: item.body,
    status: item.status,
    priority: item.priority,
    pinned: item.pinned,
    due: item.due ?? null,
    tags: item.tags ?? [],
    parentId: item.parentId ?? null,
    poolId: item.poolId ?? null,
    ...(poolName ? { poolName } : {}),
    ...(item.repoId ? { repoId: item.repoId } : {}),
    ...(item.workType ? { workType: item.workType } : {}),
    completedAt: item.completedAt ?? null,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    deletedAt: item.deletedAt,
    revision: item.revision,
    ...(comments?.length ? { comments } : {}),
  });
}
