import { z } from "zod";
import {
  artboardConnectionSchema,
  attachedReportKindSchema,
  attachedReportMetaSchema,
  decisionStatusSchema,
  designArchetypeSchema,
  designDeliverySchema,
  designLifecycleStateSchema,
  stateActorSchema,
  stateEvidenceSchema,
} from "./canvas/design";
import { designIntentFocusSchema } from "./canvas/intent";
import { uiTokenThemeSchema } from "./canvas/themes";
import { statusSchema } from "./schema";

/**
 * Pure report & design library Zod schemas, types, share-URL formatters, path sanitizers, and export precheck helpers.
 * Zero HTML rendering or Node dependencies so client chunks and hot server paths stay decoupled from `design-share-html.ts`.
 */

/** Replacement written wherever a machine-local absolute path is found. */
export const LOCAL_PATH_PLACEHOLDER = "<local-path>";

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const PATH_TAIL = `[^\\s"'<>\`()\\[\\]{}]*`;
const STRIP_ABSOLUTE = /(?<![\w.:/-])(?:\/(?:Users|home|private|var|tmp|opt|Volumes|mnt|srv)\/[^\s"'`<>()[\]{}]+|[A-Za-z]:\\[^\s"'`<>()[\]{}]+)/g;
const STRIP_FILE_URL = /file:\/\/\/[^\s"'`<>()[\]{}]+/gi;
const STRIP_HOME = /(?<![\w])~\/[^\s"'`<>()[\]{}]+/g;

/**
 * Replaces machine-local absolute paths with `<local-path>`. Known roots are matched whole (so a path under the
 * home folder becomes one placeholder); the generic pass covers other Unix/macOS and Windows paths.
 */
export function sanitizeLocalPaths<T>(value: T, roots: readonly string[] = []): T {
  const known = [...new Set(roots.map(root => root.trim()).filter(root => root.length > 1 && root !== "/"))]
    .sort((a, b) => b.length - a.length);
  const patterns = known.map(root => new RegExp(`${escapeRegExp(root)}(?![A-Za-z0-9._-])(?:[/\\\\]${PATH_TAIL})?`, "g"));
  const clean = (text: string): string => {
    let result = text;
    for (const pattern of patterns) result = result.replace(pattern, LOCAL_PATH_PLACEHOLDER);
    return result
      .replace(STRIP_FILE_URL, LOCAL_PATH_PLACEHOLDER)
      .replace(STRIP_HOME, LOCAL_PATH_PLACEHOLDER)
      .replace(STRIP_ABSOLUTE, LOCAL_PATH_PLACEHOLDER);
  };
  const walk = (input: unknown): unknown => {
    if (typeof input === "string") return clean(input);
    if (Array.isArray(input)) return input.map(walk);
    if (input && typeof input === "object") {
      const output: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(input as Record<string, unknown>)) output[key] = walk(item);
      return output;
    }
    return input;
  };
  return walk(value) as T;
}

/** An artboard file is a relative path inside its design folder; refuse anything that could climb out. */
export function isSafeRelativeFile(file: string): boolean {
  if (!file || file.startsWith("/") || file.includes("\\") || file.includes("\0")) return false;
  const segments = file.split("/");
  return segments.every(segment => segment.length > 0 && segment !== "." && segment !== "..");
}

export const reportScopeSchema = /* @__PURE__ */ (() => z.enum(["board", "design", "pool", "tasks"]))();
export type ReportScope = z.infer<typeof reportScopeSchema>;

export const reportIncludeSchema = /* @__PURE__ */ (() => z.object({
  notes: z.boolean().default(true),
  designs: z.boolean().default(true),
  comments: z.boolean().default(true),
  spacePages: z.boolean().default(false),
  launches: z.boolean().default(false),
}))();
export type ReportInclude = z.infer<typeof reportIncludeSchema>;

export const reportExportRequestSchema = /* @__PURE__ */ (() => z.object({
  scope: reportScopeSchema,
  /** Project id or name when exporting one board; omitted for every board. */
  boardPath: z.string().min(1).max(1024).optional(),
  /** Pool id when exporting one pool (`item.poolId ?? item.projectId`); omitted for every pool. */
  poolId: z.string().min(1).max(512).optional(),
  /** The design folder holding design.json, for scope "design". */
  designDir: z.string().min(1).max(4096).optional(),
  /** Design library key, e.g. note-<itemId>; defaults to the slug. */
  key: z.string().min(1).max(128).optional(),
  /** Folder name in the design library and export bundle. */
  slug: z.string().min(1).max(128).optional(),
  /** Selected note ids, for scope "tasks". */
  itemIds: z.array(z.string().min(1).max(200)).max(2000).optional(),
  title: z.string().trim().min(1).max(200).optional(),
  include: reportIncludeSchema.default({ notes: true, designs: true, comments: true, spacePages: false, launches: false }),
}))();
export type ReportExportRequest = z.output<typeof reportExportRequestSchema>;
export type ReportExportRequestInput = z.input<typeof reportExportRequestSchema>;

export const reportStatusSchema = /* @__PURE__ */ (() => z.enum(["exported", "serving", "stopped"]))();
export type ReportStatus = z.infer<typeof reportStatusSchema>;

export const exportRecordSchema = /* @__PURE__ */ (() => z.object({
  id: z.string().min(1).max(128),
  url: z.string().min(1).max(2048).optional(),
  dir: z.string().min(1).max(4096),
  title: z.string().min(1).max(200),
  scope: reportScopeSchema,
  createdAt: z.string(),
  snapshotAt: z.string(),
  shareId: z.string().regex(/^[a-f0-9]{32}$/, "shareId must be 32 lowercase hex characters"),
  host: z.string(),
  port: z.number().int().min(0).max(65535),
  status: reportStatusSchema,
  /** What the export covered, kept so a record can be re-exported with the same scope and contents. */
  designKey: z.string().max(128).optional(),
  designSlug: z.string().max(128).optional(),
  poolId: z.string().min(1).max(512).optional(),
  poolName: z.string().max(200).optional(),
  itemIds: z.array(z.string().max(200)).max(2000).optional(),
  include: reportIncludeSchema.optional(),
}))();
export type ExportRecord = z.infer<typeof exportRecordSchema>;

export const reportCommentSchema = /* @__PURE__ */ (() => z.object({
  id: z.string().min(1).max(160),
  number: z.number().int().optional(),
  body: z.string().max(32_000),
  author: z.string().max(160).optional(),
  status: z.string().max(40).optional(),
  createdAt: z.string().optional(),
  resolvedAt: z.string().nullable().optional(),
  resolution: z.string().max(8000).optional(),
  artboardId: z.string().max(128).optional(),
}))();
export type ReportComment = z.infer<typeof reportCommentSchema>;

export const reportNoteSchema = /* @__PURE__ */ (() => z.object({
  id: z.string().min(1).max(160),
  projectId: z.string().max(512),
  projectName: z.string().max(200).nullable().optional(),
  kind: z.string().max(40),
  title: z.string().max(160),
  body: z.string().max(32_000),
  status: z.string().max(40),
  priority: z.string().max(40),
  pinned: z.boolean(),
  due: z.string().nullable().optional(),
  tags: z.array(z.string().max(60)),
  parentId: z.string().nullable().optional(),
  poolId: z.string().nullable().optional(),
  poolName: z.string().max(200).nullable().optional(),
  repoId: z.string().nullable().optional(),
  workType: z.string().max(40).optional(),
  completedAt: z.string().nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  deletedAt: z.string().nullable().optional(),
  revision: z.number().int().optional(),
  comments: z.array(reportCommentSchema).optional(),
}))();
export type ReportNote = z.infer<typeof reportNoteSchema>;

export const reportArtboardSchema = /* @__PURE__ */ (() => z.object({
  id: z.string().min(1).max(128),
  title: z.string().min(1).max(200),
  file: z.string().min(1).max(512),
  /** Path relative to the export bundle, e.g. `designs/login/a1.html`. */
  relPath: z.string().min(1).max(2048).optional(),
  kind: z.string().max(40).optional(),
  width: z.number().int().optional(),
  height: z.number().int().optional(),
  group: z.string().max(200).optional(),
  stageId: z.string().max(128).optional(),
  note: z.string().max(4000).optional(),
  x: z.number().int().optional(),
  y: z.number().int().optional(),
}))();
export type ReportArtboard = z.infer<typeof reportArtboardSchema>;

export const reportStageSchema = /* @__PURE__ */ (() => z.object({
  id: z.string().min(1).max(128),
  title: z.string().min(1).max(200),
  kind: z.string().max(40).optional(),
  summary: z.string().max(1000).optional(),
  order: z.number().int().optional(),
}))();
export type ReportStage = z.infer<typeof reportStageSchema>;

export const reportOverviewSchema = /* @__PURE__ */ (() => z.object({
  goal: z.string().max(1000).optional(),
  summary: z.string().max(1000).optional(),
  audience: z.string().max(400).optional(),
  inScope: z.array(z.string().max(240)).max(20).optional(),
  outOfScope: z.array(z.string().max(240)).max(20).optional(),
  goals: z.array(z.string().max(240)).max(20).optional(),
  nonGoals: z.array(z.string().max(240)).max(20).optional(),
}))();
export type ReportOverview = z.infer<typeof reportOverviewSchema>;

export const reportDecisionOptionSchema = /* @__PURE__ */ (() => z.object({
  id: z.string().min(1).max(128),
  label: z.string().min(1).max(120),
  description: z.string().max(600).optional(),
  recommended: z.boolean().optional(),
}))();
export type ReportDecisionOption = z.infer<typeof reportDecisionOptionSchema>;

export const reportDecisionSchema = /* @__PURE__ */ (() => z.object({
  id: z.string().min(1).max(128),
  title: z.string().min(1).max(200),
  context: z.string().max(2000).optional(),
  stageId: z.string().max(128).optional(),
  artboardId: z.string().max(128).optional(),
  blocking: z.boolean().optional(),
  options: z.array(reportDecisionOptionSchema).max(6).default([]),
  status: decisionStatusSchema,
  chosenOptionId: z.string().max(128).nullable().optional(),
  resolutionNote: z.string().max(2000).optional(),
  actor: stateActorSchema.optional(),
  evidence: stateEvidenceSchema.optional(),
}))();
export type ReportDecision = z.infer<typeof reportDecisionSchema>;

export const reportWorkflowSchema = /* @__PURE__ */ (() => z.object({
  state: designLifecycleStateSchema,
  activeBaseline: z.string().nullable().optional(),
  workingVersion: z.string().max(40).optional(),
  currentVersionLabel: z.string().max(80).optional(),
  currentBranch: z.string().max(64).optional(),
  isPrimaryVersion: z.boolean().optional(),
  lastActor: stateActorSchema.optional(),
  delivery: designDeliverySchema.nullable().optional(),
  decisions: z.array(reportDecisionSchema).default([]),
}))();
export type ReportWorkflow = z.infer<typeof reportWorkflowSchema>;

export const reportAttachedReportSchema = /* @__PURE__ */ (() => z.object({
  id: z.string().min(1).max(128),
  title: z.string().min(1).max(200),
  kind: attachedReportKindSchema,
  format: z.enum(["markdown", "html", "compare"]),
  file: z.string().min(1).max(512),
  summary: z.string().max(500).optional(),
  content: z.string(),
}))();
export type ReportAttachedReport = z.infer<typeof reportAttachedReportSchema>;

export const reportDesignSchema = /* @__PURE__ */ (() => z.object({
  key: z.string().min(1).max(128),
  slug: z.string().min(1).max(128),
  title: z.string().min(1).max(200),
  description: z.string().max(8000).optional(),
  kind: z.string().max(40).optional(),
  overview: reportOverviewSchema.optional(),
  stages: z.array(reportStageSchema).optional(),
  workflow: reportWorkflowSchema.optional(),
  reports: z.array(reportAttachedReportSchema).optional(),
  artboards: z.array(reportArtboardSchema),
  connections: z.array(artboardConnectionSchema).optional(),
  storyOrder: z.array(z.string().max(128)).optional(),
  /** Relative to the design library root: `<key>/<slug>`. */
  snapshotPath: z.string().min(1).max(1024),
  /** Relative to the export bundle when the design files were copied; null for metadata-only entries. */
  exportPath: z.string().max(1024).nullable().optional(),
  lastCommit: z.string().nullable().optional(),
  comments: z.array(reportCommentSchema).optional(),
}))();
export type ReportDesign = z.infer<typeof reportDesignSchema>;

export const reportSpacePageSchema = /* @__PURE__ */ (() => z.object({
  spaceId: z.string().max(200),
  spaceTitle: z.string().max(300).optional(),
  pageId: z.string().max(200),
  title: z.string().max(300),
  stage: z.string().max(120).optional(),
  status: z.string().max(120).optional(),
}))();
export type ReportSpacePage = z.infer<typeof reportSpacePageSchema>;

export const reportLaunchSchema = /* @__PURE__ */ (() => z.object({
  launchId: z.string().max(200),
  projectId: z.string().max(512).optional(),
  itemId: z.string().max(200).optional(),
  stage: z.string().max(120).optional(),
  status: z.string().max(120).optional(),
  createdAt: z.string().max(60).optional(),
}))();
export type ReportLaunch = z.infer<typeof reportLaunchSchema>;

export const exportSnapshotSchema = /* @__PURE__ */ (() => z.object({
  version: z.literal(1),
  id: z.string(),
  title: z.string(),
  scope: reportScopeSchema,
  generatedAt: z.string(),
  snapshotAt: z.string(),
  include: reportIncludeSchema,
  notes: z.array(reportNoteSchema),
  designs: z.array(reportDesignSchema),
  spacePages: z.array(reportSpacePageSchema).optional(),
  launches: z.array(reportLaunchSchema).optional(),
}))();
export type ExportSnapshot = z.infer<typeof exportSnapshotSchema>;

/** One design snapshot in the library, enriched with the task it belongs to when a board still knows that note. */
export const designArtboardRefSchema = /* @__PURE__ */ (() => z.object({
  id: z.string().min(1).max(128),
  title: z.string().min(1).max(200),
  file: z.string().min(1).max(512),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  /** Variants of one screen share a group and sit side by side in one row. */
  group: z.string().max(200).optional(),
}))();
export type DesignArtboardRef = z.infer<typeof designArtboardRefSchema>;

export const designCoverArtboardSchema = /* @__PURE__ */ (() => z.object({
  id: z.string().min(1).max(128),
  title: z.string().min(1).max(200),
  file: z.string().min(1).max(512),
  kind: z.enum(["html", "image"]).optional(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
}))();
export type DesignCoverArtboard = z.infer<typeof designCoverArtboardSchema>;

export const designLibraryEntrySchema = /* @__PURE__ */ (() => z.object({
  key: z.string().min(1).max(128),
  /** "report" for a report in the separate report library; absent for a design. */
  kind: z.enum(["design", "report"]).optional(),
  /** Design archetype (`diagram` | `spec` | `ui`) from manifest or inferred. */
  archetype: designArchetypeSchema.optional(),
  slug: z.string().min(1).max(128),
  title: z.string().min(1).max(200),
  description: z.string().max(8000).optional(),
  /** One-line real summary from the manifest for library cards; absent when the manifest has none. */
  summary: z.string().max(400).optional(),
  /** Full commit hash of the design snapshot; empty when the library folder was never committed. */
  commit: z.string().max(64),
  createdAt: z.string(),
  updatedAt: z.string().optional(),
  /** True when the owning task is done or in the trash; archiving never removes the snapshot. */
  archived: z.boolean(),
  noteId: z.string().max(160).optional(),
  /** All task ids linked to this design via `links.json` (M:N); `noteId` mirrors the primary one. */
  taskIds: z.array(z.string().max(160)).optional(),
  noteTitle: z.string().max(200).nullable().optional(),
  poolId: z.string().max(512).nullable().optional(),
  poolName: z.string().max(200).optional(),
  taskStatus: statusSchema.optional(),
  /** Artboard titles from design.json; empty when the manifest is missing or unreadable. */
  artboards: z.array(z.string().max(200)),
  /** Artboard references for the design slideshow; live designs not yet snapshotted have `live: true`. */
  artboardRefs: z.array(designArtboardRefSchema).default([]),
  /** Chapter titles from design.json, in manifest order. */
  stageTitles: z.array(z.string().max(200)).optional(),
  /** First artboard of the design, for library cards. */
  coverArtboard: designCoverArtboardSchema.optional(),
  artboardCount: z.number().int().nonnegative().optional(),
  live: z.boolean().optional(),
  /** The agent that generated this design (the note's newest launch), when one still exists; null otherwise. */
  agentId: z.string().max(160).nullable().optional(),
  /** The Paseo workspace of the note's newest launch, where a separate implementation agent starts; null when archived. */
  workspaceId: z.string().max(160).nullable().optional(),
  /** All active Paseo workspaces bound to or launched for this note, so older Spaces keep matching the task's designs. */
  workspaceIds: z.array(z.string().max(160)).optional(),
  /** The board project of the note this design belongs to, so starting implementation needs no dashboard read. */
  noteProjectId: z.string().max(512).optional(),
  /** The repository chosen on the note, when one is set. */
  noteRepoId: z.string().max(512).nullable().optional(),
  /** Folder grouping on the library home: one workspace/task folder holds all its designs. */
  folderKey: z.string().max(200).optional(),
  folderTitle: z.string().max(200).optional(),
  folderNote: z.string().max(2000).optional(),
  /** Comments saved beside the design, so the library can show them without another round trip. */
  comments: z.array(reportCommentSchema).optional(),
  commentCount: z.number().int().nonnegative().optional(),
  lifecycleState: designLifecycleStateSchema.optional(),
  activeBaseline: z.string().nullable().optional(),
  workingVersion: z.string().optional(),
  openDecisions: z.number().int().nonnegative().optional(),
  reportCount: z.number().int().nonnegative().optional(),
  /** A confirmed baseline an active implementation page of the task has not synced yet. */
  needsDevSync: z.boolean().optional(),
  lastActor: stateActorSchema.optional(),
  delivery: designDeliverySchema.nullable().optional(),
  /** Number of saved version nodes in the design's version/fork tree. */
  versionCount: z.number().int().nonnegative().optional(),
  /** Number of distinct branches in the design's version/fork tree. */
  branchCount: z.number().int().nonnegative().optional(),
  currentVersionId: z.string().max(64).nullable().optional(),
  primaryVersionId: z.string().max(64).nullable().optional(),
}))();
export type DesignLibraryEntryView = z.infer<typeof designLibraryEntrySchema>;

/** One attached report from any design, for the library's "报告与导出" tab. */
export const attachedReportSummarySchema = /* @__PURE__ */ (() => attachedReportMetaSchema.extend({
  designKey: z.string().min(1).max(128),
  designSlug: z.string().min(1).max(128),
  designTitle: z.string().min(1).max(200),
  noteId: z.string().max(160).optional(),
  poolId: z.string().max(512).nullable().optional(),
}))();
export type AttachedReportSummary = z.infer<typeof attachedReportSummarySchema>;

export const designLibraryFolderEntrySchema = /* @__PURE__ */ (() => z.object({
  key: z.string().min(1).max(200),
  title: z.string().max(120).optional(),
  note: z.string().max(2000).optional(),
  updatedAt: z.string().optional(),
}))();
export type DesignLibraryFolderEntry = z.infer<typeof designLibraryFolderEntrySchema>;

/** The export scope the panel picks from: one board, one design snapshot, or the whole pool including archived notes. */
export const reportExportScopeInputSchema = /* @__PURE__ */ (() => z.object({
  kind: reportScopeSchema,
  boardPath: z.string().min(1).max(1024).optional(),
  /** Pool id when kind is "pool". */
  poolId: z.string().min(1).max(512).optional(),
  key: z.string().min(1).max(128).optional(),
  slug: z.string().min(1).max(128).optional(),
  /** Note ids when kind is "tasks". */
  itemIds: z.array(z.string().min(1).max(200)).max(2000).optional(),
}))();
export type ReportExportScopeInput = z.infer<typeof reportExportScopeInputSchema>;

/** Inclusion checklist as the panel sends it; omitted flags take the export defaults. */
export const reportIncludeInputSchema = /* @__PURE__ */ (() => z.object({
  notes: z.boolean().optional(),
  designs: z.boolean().optional(),
  comments: z.boolean().optional(),
  spacePages: z.boolean().optional(),
  launches: z.boolean().optional(),
}))();
export type ReportIncludeInput = z.infer<typeof reportIncludeInputSchema>;

/** How the bundle is shared: the built-in LAN server, an offline folder, or a configured remote server. */
export const reportShareModeSchema = /* @__PURE__ */ (() => z.enum(["lan", "static", "remote"]))();
export type ReportShareMode = z.infer<typeof reportShareModeSchema>;

/** Which address share links point at: physical LAN, loopback, or a person-configured origin. */
export const shareHostModeSchema = /* @__PURE__ */ (() => z.enum(["lan", "local", "custom"]))();
export type ShareHostMode = z.infer<typeof shareHostModeSchema>;

export const shareHostConfigSchema = /* @__PURE__ */ (() => z.object({
  mode: shareHostModeSchema,
  /** Bare IP/host (`100.64.0.10`, `100.64.0.10:18788`) or origin (`https://share.example.com`). */
  customOrigin: z.string().trim().max(500).refine(value => value === "" || !/[\s\u0000-\u001f]/.test(value), "customOrigin 不能包含空白字符").optional(), // i18n-ignore
  /** Listen on every interface instead of only the selected LAN address; opt-in, default false. */
  allowAllInterfaces: z.boolean().optional(),
}))();
export type ShareHostConfig = z.infer<typeof shareHostConfigSchema>;

export function defaultShareHostConfig(): ShareHostConfig {
  return { mode: "lan" };
}

export const shareHostCandidateSchema = /* @__PURE__ */ (() => z.object({
  address: z.string().min(1).max(64),
  kind: z.enum(["lan", "virtual", "local"]),
  label: z.string().min(1).max(120),
}))();
export type ShareHostCandidate = z.infer<typeof shareHostCandidateSchema>;

const FORBIDDEN_SHARE_HOSTS = /* @__PURE__ */ new Set(["", "0.0.0.0", "::", "::0", "::1", "localhost", "app", "file", "null", "undefined"]);

export function isShareHostUsable(host: string): boolean {
  const value = host.trim().toLowerCase();
  if (FORBIDDEN_SHARE_HOSTS.has(value)) return false;
  if (value.startsWith(".") || value.endsWith(".")) return false;
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(value);
  if (ipv4) return ipv4.slice(1).every(part => Number(part) <= 255);
  return value.includes(".");
}

function sharePath(url: URL): string {
  const pathname = url.pathname.endsWith("/") ? url.pathname : `${url.pathname}/`;
  return `${pathname}${url.search}`;
}

function formatCustomShareUrl(url: URL, origin: string, port: string): string | null {
  const pathPart = sharePath(url);
  const joinPrefix = (prefix: string) =>
    prefix && (pathPart === prefix || pathPart.startsWith(`${prefix}/`)) ? pathPart : `${prefix}${pathPart}`;
  const withScheme = /^https?:\/\//i.test(origin);
  if (withScheme) {
    let parsed: URL;
    try { parsed = new URL(origin); } catch { return null; }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (!isShareHostUsable(parsed.hostname)) return null;
    const parsedPort = parsed.port || (parsed.protocol === "http:" && /^\d+\.\d+\.\d+\.\d+$/.test(parsed.hostname) ? port : "");
    const prefix = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.protocol}//${parsed.hostname}${parsedPort ? `:${parsedPort}` : ""}${joinPrefix(prefix)}`;
  }
  const trimmed = origin.replace(/^\/+/, "").replace(/\/+$/, "");
  const slash = trimmed.indexOf("/");
  const hostPart = slash === -1 ? trimmed : trimmed.slice(0, slash);
  const prefix = slash === -1 ? "" : trimmed.slice(slash).replace(/\/+$/, "");
  const match = /^([^:]+)(?::(\d{1,5}))?$/.exec(hostPart);
  if (!match) return null;
  const host = match[1]!;
  if (!isShareHostUsable(host)) return null;
  const chosenPort = match[2] ?? port;
  return `http://${host}${chosenPort ? `:${chosenPort}` : ""}${joinPrefix(prefix)}`;
}

/**
 * Formats a share link for a configured address mode. Pure and shared by the server and the panel:
 * the result never carries an internal hostname such as `app` or `file`.
 */
export function formatShareUrl(rawUrl: string, config: ShareHostConfig | undefined, candidates: readonly ShareHostCandidate[] = []): string {
  let url: URL;
  try { url = new URL(rawUrl); } catch { return rawUrl; }
  if (url.protocol !== "http:" && url.protocol !== "https:") return rawUrl;
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  const mode = config?.mode ?? "lan";
  if (mode === "custom") {
    const origin = config?.customOrigin?.trim();
    if (origin) {
      const custom = formatCustomShareUrl(url, origin, port);
      if (custom) return custom;
    }
  }
  if (mode === "local") {
    return `http://127.0.0.1${url.port ? `:${url.port}` : ""}${sharePath(url)}`;
  }
  const lan = candidates.find(candidate => candidate.kind === "lan") ?? candidates.find(candidate => candidate.kind !== "local");
  let host = lan?.address;
  if (!host) host = isShareHostUsable(url.hostname) ? url.hostname : candidates.find(candidate => candidate.kind === "local")?.address ?? "127.0.0.1";
  return `${url.protocol}//${host}${url.port ? `:${url.port}` : ""}${sharePath(url)}`;
}

export const reportExportRpcInputSchema = /* @__PURE__ */ (() => z.object({
  scope: reportExportScopeInputSchema,
  title: z.string().trim().min(1).max(200).optional(),
  include: reportIncludeInputSchema.optional(),
  /** Absent means the built-in LAN server (same as `lan`). */
  mode: reportShareModeSchema.optional(),
  /** Bind 127.0.0.1 only, for people who do not want the bundle reachable on the LAN. */
  local: z.boolean().optional(),
}))();
export type ReportExportRpcInput = z.infer<typeof reportExportRpcInputSchema>;

export const reportExportRpcOutputSchema = /* @__PURE__ */ (() => z.object({
  id: z.string().min(1).max(128),
  url: z.string().min(1).max(2048),
  title: z.string().min(1).max(200),
  dir: z.string().min(1).max(4096),
  createdAt: z.string(),
  snapshotAt: z.string(),
  shareId: z.string().regex(/^[a-f0-9]{32}$/),
  host: z.string(),
  port: z.number().int().min(0).max(65535),
  status: reportStatusSchema,
}))();
export type ReportExportResult = z.infer<typeof reportExportRpcOutputSchema>;

export function defaultReportInclude(): ReportInclude {
  return reportIncludeSchema.parse({});
}

export function normalizeReportInclude(input: ReportIncludeInput | undefined): ReportInclude {
  const base = defaultReportInclude();
  return {
    notes: input?.notes ?? base.notes,
    designs: input?.designs ?? base.designs,
    comments: input?.comments ?? base.comments,
    spacePages: input?.spacePages ?? base.spacePages,
    launches: input?.launches ?? base.launches,
  };
}

/** Maps the panel's draft to the wire RPC input (scope object kept as-is, include normalised). */
export function toReportExportRpcInput(draft: {
  scope: ReportExportScopeInput;
  title?: string;
  include?: ReportIncludeInput;
  mode?: ReportShareMode;
  local?: boolean;
}): ReportExportRpcInput {
  const { scope } = draft;
  const title = draft.title?.trim() || undefined;
  const normalizedScope: ReportExportScopeInput = scope.kind === "design"
    ? {
      kind: "design",
      ...(scope.key?.trim() ? { key: scope.key.trim() } : {}),
      ...(scope.slug?.trim() ? { slug: scope.slug.trim() } : {}),
    }
    : scope.kind === "board"
      ? { kind: "board", ...(scope.boardPath?.trim() ? { boardPath: scope.boardPath.trim() } : {}) }
      : scope.kind === "tasks"
        ? { kind: "tasks", itemIds: [...new Set((scope.itemIds ?? []).map(id => id.trim()).filter(Boolean))] }
        : { kind: "pool", ...(scope.poolId?.trim() ? { poolId: scope.poolId.trim() } : {}) };
  return {
    scope: normalizedScope,
    ...(title ? { title } : {}),
    include: normalizeReportInclude(draft.include),
    ...(draft.mode ? { mode: draft.mode } : {}),
    ...(draft.local !== undefined ? { local: draft.local } : {}),
  };
}

export type ReportExportBlocker = "unconfirmed" | "no-content" | "missing-design" | "missing-tasks";
export type ReportExportPrecheck =
  | { ok: true; request: ReportExportRequestInput }
  | { ok: false; code: ReportExportBlocker };

/**
 * Pure gate shared by the export panel and its tests: the person must confirm the checklist, the scope must be
 * resolvable, and a board/pool export must include at least one content section. Design exports always contain the
 * design itself, so only comments are optional there.
 */
export function precheckReportExport(draft: {
  scope: ReportExportScopeInput;
  title?: string;
  include?: ReportIncludeInput;
  confirmed: boolean;
}): ReportExportPrecheck {
  if (!draft.confirmed) return { ok: false, code: "unconfirmed" };
  const include = normalizeReportInclude(draft.include);
  const title = draft.title?.trim() || undefined;
  const { scope } = draft;
  if (scope.kind === "design") {
    const slug = scope.slug?.trim();
    if (!slug) return { ok: false, code: "missing-design" };
    return {
      ok: true,
      request: {
        scope: "design",
        ...(scope.key?.trim() ? { key: scope.key.trim() } : {}),
        slug,
        ...(title ? { title } : {}),
        include: { ...include, notes: false, designs: true, spacePages: false, launches: false },
      },
    };
  }
  if (!include.notes && !include.designs && !include.comments && !include.spacePages && !include.launches) {
    return { ok: false, code: "no-content" };
  }
  if (scope.kind === "board") {
    return {
      ok: true,
      request: {
        scope: "board",
        ...(scope.boardPath?.trim() ? { boardPath: scope.boardPath.trim() } : {}),
        ...(title ? { title } : {}),
        include,
      },
    };
  }
  if (scope.kind === "tasks") {
    const itemIds = [...new Set((scope.itemIds ?? []).map(id => id.trim()).filter(Boolean))];
    if (!itemIds.length) return { ok: false, code: "missing-tasks" };
    return { ok: true, request: { scope: "tasks", itemIds, ...(title ? { title } : {}), include } };
  }
  return {
    ok: true,
    request: {
      scope: "pool",
      ...(scope.poolId?.trim() ? { poolId: scope.poolId.trim() } : {}),
      ...(title ? { title } : {}),
      include,
    },
  };
}

const DESIGN_PATH_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export const designLibraryUpdateMetaInputSchema = /* @__PURE__ */ (() => z.object({
  key: z.string().min(1).max(128).regex(DESIGN_PATH_SEGMENT_RE, "Invalid design library key"),
  slug: z.string().min(1).max(128).regex(DESIGN_PATH_SEGMENT_RE, "Invalid design slug"),
  poolId: z.string().max(512).nullable().optional(),
  noteId: z.string().max(160).nullable().optional(),
  taskIds: z.array(z.string().max(160)).max(50).optional(),
  title: z.string().trim().min(1).max(200).optional(),
  lifecycleState: designLifecycleStateSchema.optional(),
  archived: z.boolean().nullable().optional(),
}))();
export const designLibraryUpdateMetaOutputSchema = /* @__PURE__ */ (() => z.object({
  key: z.string(),
  slug: z.string(),
  title: z.string().optional(),
  poolId: z.string().max(512).nullable().optional(),
  noteId: z.string().max(160).nullable().optional(),
  taskIds: z.array(z.string().max(160)).optional(),
  lifecycleState: designLifecycleStateSchema.optional(),
  archived: z.boolean().optional(),
  updatedAt: z.string().optional(),
}))();
export const designLibraryStartDesignInputSchema = /* @__PURE__ */ (() => z.object({
  brief: z.string().trim().min(1).max(4000),
  poolId: z.string().max(512).nullable().optional(),
  noteId: z.string().max(160).nullable().optional(),
  profileId: z.string().max(512).nullable().optional(),
  archetype: designArchetypeSchema.optional(),
  /** Optional fine-grained intent focus (`single-api`, `motion-lab`, `app-demo`, `spatial-flow`, etc.); auto-inferred when omitted. */
  focus: designIntentFocusSchema.optional(),
  /** Optional verified preset UI token skin (`minimal-tool`, `tactile-playful`, `obsidian-dark`, `editorial-paper`, `glass-ios`, `high-contrast-pro`). */
  theme: uiTokenThemeSchema.optional(),
  /** `"none"` creates a repo-less pure-drawing workspace without requiring a Git repository. */
  repoMode: z.enum(["auto", "none"]).optional(),
}))();
export const designLibraryStartDesignOutputSchema = /* @__PURE__ */ (() => z.object({
  agentId: z.string().nullable(),
  workspaceId: z.string().nullable(),
  noteId: z.string().optional(),
}))();

/** Zero-AI manual creation of a standalone or task-linked editable design canvas with initial v1 version node. */
export const designLibraryCreateBlankInputSchema = /* @__PURE__ */ (() => z.object({
  title: z.string().trim().min(1).max(200),
  description: z.string().max(4000).optional(),
  archetype: designArchetypeSchema.default("ui"),
  templateId: z.string().regex(/^[a-z0-9][a-z0-9-]{1,47}$/).optional(),
  poolId: z.string().max(512).nullable().optional(),
  taskIds: z.array(z.string().max(160)).max(50).optional(),
  initialArtboardTitle: z.string().trim().min(1).max(120).optional(),
}))();
export type DesignLibraryCreateBlankInput = z.infer<typeof designLibraryCreateBlankInputSchema>;

export const designLibraryCreateBlankOutputSchema = /* @__PURE__ */ (() => z.object({
  key: z.string(),
  slug: z.string(),
  title: z.string(),
  directory: z.string(),
  poolId: z.string().max(512).nullable(),
  taskIds: z.array(z.string().max(160)),
  versionId: z.string(),
  templateId: z.string().optional(),
  initialArtboardId: z.string().optional(),
  artboards: z.array(z.object({
    id: z.string(),
    title: z.string(),
    file: z.string(),
    width: z.number().optional(),
    height: z.number().optional(),
  })).optional(),
}))();
export type DesignLibraryCreateBlankOutput = z.infer<typeof designLibraryCreateBlankOutputSchema>;

export const designTemplateIdSchema = /* @__PURE__ */ (() => z.string().regex(/^[a-z0-9][a-z0-9-]{1,47}$/))();

export const designTemplateCategorySchema = /* @__PURE__ */ (() => z.enum([
  "architecture",
  "api",
  "mobile",
  "dashboard",
  "custom",
]))();
export type DesignTemplateCategory = z.infer<typeof designTemplateCategorySchema>;

export const designTemplateMetaSchema = /* @__PURE__ */ (() => z.object({
  id: designTemplateIdSchema,
  name: z.string().trim().min(1).max(80),
  description: z.string().max(300),
  archetype: designArchetypeSchema,
  category: designTemplateCategorySchema,
  theme: uiTokenThemeSchema.optional(),
  artboardCount: z.number().int().min(1).max(24),
  tags: z.array(z.string().max(32)).max(12).default([]),
  source: z.enum(["builtin", "local"]),
  updatedAt: z.string().optional(),
}))();
export type DesignTemplateMeta = z.infer<typeof designTemplateMetaSchema>;

export const designTemplateSaveInputSchema = /* @__PURE__ */ (() => z.object({
  designId: z.string().min(1).max(260),
  templateId: designTemplateIdSchema,
  name: z.string().trim().min(1).max(80),
  description: z.string().max(300).optional(),
  category: designTemplateCategorySchema.default("custom"),
  tags: z.array(z.string().trim().min(1).max(32)).max(12).optional(),
}))();
export type DesignTemplateSaveInput = z.infer<typeof designTemplateSaveInputSchema>;
