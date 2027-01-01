import path from "node:path";
import pLimit from "p-limit";
import {
  deriveVersionTree,
  effectiveDesignArchetype,
  type AttachedReportMeta,
  type DesignArchetype,
  type DesignDelivery,
  type DesignKind,
  type DesignLifecycleState,
  type DesignWorkflowFile,
} from "../../shared/canvas/design";
import { effectiveItemPoolId, resolvePoolDisplayName } from "../../shared/display-labels";
import type { LaunchRecord } from "../../shared/launch";
import { designRef, parseDesignRef } from "../../shared/links";
import type { AttachedReportSummary, DesignLibraryEntryView, ReportComment } from "../../shared/report";
import { INBOX_PROJECT_ID, type BoardItem, type BoardSnapshot } from "../../shared/schema";
import { t } from "../../shared/text";
import {
  designLibraryRoot,
  needsDevSyncFor,
  readDesignMeta,
  REPORT_LIBRARY_KEY,
  type DesignLibraryEntry,
  type DesignMeta,
  type LaunchRecordLike,
} from "../design-library";
import {
  listDesignsWithMetaForKeysInRoot,
  listDesignsWithMetaForRoot,
  readDesignManifestCached,
  readDesignState,
  readDesignStateWithComments,
  type DesignLibraryBundle,
} from "../design-library/meta";
import { indexLaunchRecordsByItem, resolveTaskDevAgentIdsIndexed } from "../dev-agents";
import { buildLinkIndex, type LinkIndex, type LinkStore } from "../links";
import type { DesignManifestData } from "../report/types";

const EMPTY_LINK_INDEX: LinkIndex = buildLinkIndex({
  version: 1,
  revision: 0,
  edges: [],
  updatedAt: "",
});

export interface DesignOwnershipResolution {
  ref: string;
  noteId: string | undefined;
  primaryTaskId: string | null;
  primaryTask: BoardItem | undefined;
  taskIds: string[];
  linkedTasks: BoardItem[];
  directSpaceIds: string[];
  workspaceIds: string[];
  poolId: string | null;
  archived: boolean;
  isReport: boolean;
}

export interface DesignCatalogItem {
  designId: string;
  key: string;
  slug: string;
  title: string;
  description?: string;
  summary?: string;
  kind?: string;
  archetype: DesignArchetype;
  isReport: boolean;
  directory: string;
  commit: string;
  createdAt: string;
  updatedAt: string | null;
  poolId: string | null;
  poolName: string | null;
  noteId?: string;
  primaryTaskId: string | null;
  primaryTask?: BoardItem;
  taskIds: string[];
  workspaceIds: string[];
  primaryWorkspaceId: string | null;
  agentId: string | null;
  archived: boolean;
  lifecycleState: DesignLifecycleState;
  activeBaseline: string | null;
  workingVersion: string;
  openDecisions: number;
  openComments: number;
  comments: ReportComment[];
  reports: AttachedReportMeta[];
  reportCount: number;
  needsDevSync: boolean;
  lastActor?: DesignWorkflowFile["lastActor"];
  delivery?: DesignDelivery;
  versionCount: number;
  branchCount: number;
  currentVersionId: string | null;
  primaryVersionId: string | null;
  manifest: DesignManifestData | null;
  artboards: string[];
  artboardRefs: NonNullable<DesignLibraryEntryView["artboardRefs"]>;
  stageTitles?: string[];
  coverArtboard?: DesignLibraryEntryView["coverArtboard"];
  dismissedNeedsYouAt?: string | null;
}

export interface DesignCatalogLaunchLike extends LaunchRecordLike {
  workspaceId?: string | null;
  itemId?: string | null;
  at?: string | null;
}

export interface DesignCatalogQueryInput {
  root?: string;
  env?: Record<string, string | undefined>;
  /** Optional pre-enumerated single-pass library bundles (skips directory walk & manifest/state re-reads). */
  bundles?: readonly DesignLibraryBundle[];
  /** Optional pre-enumerated library entries (skips directory walk when provided). */
  entries?: readonly DesignLibraryEntry[];
  /** Explicit folder key pushdown (e.g. `["dsn-12345678", "note-<uuid>"]`). */
  keys?: readonly string[];
  /** Optional task/item pushdown filter. */
  itemId?: string;
  /** Optional Space pushdown filter (requires `workspaceId` or `workspaceDesignKey`). */
  onlyWorkspace?: boolean;
  workspaceId?: string;
  workspaceDesignKey?: string | null;
  /** Optional hard restriction keeping only designs owned by `restrictToWorkspaceId`. */
  restrictToWorkspaceId?: string;
  /** Whether to include `reports/*` and `kind === "report"` entries (default `false`). */
  includeReports?: boolean;
  /** Whether to include full comment arrays (default `false`; `openComments` is always populated). */
  includeComments?: boolean;
  /** Whether to read and attach full manifest metadata & artboard refs (default `true`). */
  includeManifest?: boolean;
  /** Whether to exclude effectively archived designs before disk state reads where possible (default `false`). */
  excludeArchived?: boolean;
  /** Optional pre-loaded boards / items / tasks map. */
  boards?: readonly BoardSnapshot[];
  items?: readonly BoardItem[];
  taskById?: ReadonlyMap<string, BoardItem>;
  /** Optional pre-loaded pools for resolving `poolName`. */
  pools?: ReadonlyArray<{ id: string; name: string }>;
  /** Optional pre-loaded LinkIndex or LinkStore. */
  linkIndex?: LinkIndex | null;
  links?: Pick<LinkStore, "snapshotIndex">;
  /** Optional pre-loaded SQLite `design_records` metadata map. */
  designMetas?: Record<string, DesignMeta>;
  /** Optional launch records for workspace / active dev-agent / `needsDevSync` resolution. */
  launchRecords?: readonly DesignCatalogLaunchLike[];
  /** Optional pre-computed task -> workspace set map. */
  launchWsByTask?: ReadonlyMap<string, ReadonlySet<string>>;
  /** Optional pre-verified active Paseo agent IDs (or `null` when unavailable). */
  activeAgentIds?: ReadonlySet<string> | null;
  /** Optional fallback resolver from workspaceId -> active agentId. */
  agentIdForWorkspace?: (workspaceId: string) => string | null | undefined;
  /** Optional directory-key -> workspaceIds mapping for legacy `ws-*` designs with no linked tasks. */
  cwdKeyToWsIds?: ReadonlyMap<string, readonly string[]>;
  /** Optional workspaceId -> poolId fallback mapping. */
  poolIdByWs?: ReadonlyMap<string, string | null>;
  /** Fallback timestamp when a design has neither workflow nor filesystem mtime. */
  nowIso?: string;
}

export interface DesignCatalogResult {
  items: DesignCatalogItem[];
  attachedReports: AttachedReportSummary[];
  designMetas: Record<string, DesignMeta>;
  linkIndex: LinkIndex;
}

function normalizePoolId(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === INBOX_PROJECT_ID) return null;
  return trimmed;
}

function latestIso(candidates: Array<string | null | undefined>): string | null {
  let best = "";
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate > best) best = candidate;
  }
  return best || null;
}

/**
 * Single authoritative effective `archived` derivation shared across UI (`DesignLibraryView`),
 * Agent/MCP (`AdminService`), `SpaceInboxService`, `readTaskContextRpc`, and `agent.open.before`.
 *
 * AC-G1 rule: Designs are independent first-class assets. A design is archived ONLY when a human
 * explicitly sets `archived = true` in SQLite `design_records`. Completing or deleting linked tasks
 * NEVER implicitly archives or hides a design.
 */
export function resolveEffectiveDesignArchived(
  explicitArchived: boolean | undefined,
  _linkedTasks?: ReadonlyArray<Pick<BoardItem, "kind" | "status" | "deletedAt">>,
): boolean {
  return explicitArchived === true;
}

/**
 * Single authoritative design pool (`poolId` / `projectId`) resolution:
 * 1. Explicit `design_project` edge in SQLite `entity_links`
 * 2. Primary linked task's canonical `effectiveItemPoolId(primaryTask)`
 * 3. Optional primary workspace's resolved pool ID (`workspaceFallbackPoolId`)
 */
export function resolveEffectiveDesignPoolId(args: {
  linkedProject: string | undefined;
  primaryTask?: Pick<BoardItem, "poolId" | "projectId"> | null;
  workspaceFallbackPoolId?: string | null;
}): string | null {
  if (args.linkedProject !== undefined) return normalizePoolId(args.linkedProject);
  const taskPool = args.primaryTask ? effectiveItemPoolId(args.primaryTask) : null;
  if (taskPool !== null) return taskPool;
  return normalizePoolId(args.workspaceFallbackPoolId);
}

/**
 * Pure ownership resolver combining `LinkStore` edges (`entity_links`), SQLite `design_records`
 * local UI overrides (`archived`), `note-<id>` convention, launch workspace bindings, and
 * canonical `archived` / `poolId` derivation.
 */
export function resolveDesignOwnership(args: {
  key: string;
  slug: string;
  manifestKind?: string | null;
  designMetas: Readonly<Record<string, DesignMeta>>;
  linkIndex: LinkIndex | null;
  taskById: ReadonlyMap<string, BoardItem>;
  workspaceIdsByTask?: ReadonlyMap<string, ReadonlySet<string>>;
  cwdKeyToWsIds?: ReadonlyMap<string, readonly string[]>;
  poolIdByWs?: ReadonlyMap<string, string | null>;
}): DesignOwnershipResolution {
  const ref = designRef(args.key, args.slug);
  const entryMeta = args.designMetas[ref];
  const folderNoteId = /^note-(.+)$/.exec(args.key)?.[1];
  const linkedTaskEdges = args.linkIndex?.tasksByDesign.get(ref) ?? [];
  const directSpaceIds = [...(args.linkIndex?.spacesByDesign.get(ref) ?? [])];
  const linkedProject = args.linkIndex?.projectByDesign.get(ref);

  const primaryLinkTask =
    linkedTaskEdges.find(edge => edge.role === "primary")?.taskId ?? linkedTaskEdges[0]?.taskId;
  const noteId = primaryLinkTask ?? folderNoteId;
  const taskIds = [...new Set([...linkedTaskEdges.map(edge => edge.taskId), ...(noteId ? [noteId] : [])])];

  const linkedTasks: BoardItem[] = [];
  for (const tid of taskIds) {
    const task = args.taskById.get(tid);
    if (task) linkedTasks.push(task);
  }
  const primaryTaskId = noteId ?? taskIds[0] ?? null;
  const primaryTask = primaryTaskId ? args.taskById.get(primaryTaskId) : linkedTasks[0];

  const spaceSet = new Set<string>(directSpaceIds);
  for (const tid of taskIds) {
    for (const wsId of args.linkIndex?.spacesByTask.get(tid) ?? []) spaceSet.add(wsId);
    for (const wsId of args.workspaceIdsByTask?.get(tid) ?? []) spaceSet.add(wsId);
  }
  // Legacy directory-key fallback applies only when no task explicitly owns the design.
  if (taskIds.length === 0 && args.cwdKeyToWsIds) {
    for (const wsId of args.cwdKeyToWsIds.get(args.key) ?? []) spaceSet.add(wsId);
  }
  const workspaceIds = [...spaceSet];
  const firstWsPool = args.poolIdByWs
    ? (workspaceIds.map(wsId => args.poolIdByWs!.get(wsId) ?? null).find(pid => Boolean(pid)) ?? null)
    : null;

  const poolId = resolveEffectiveDesignPoolId({
    linkedProject,
    primaryTask,
    workspaceFallbackPoolId: firstWsPool,
  });

  const archived = resolveEffectiveDesignArchived(entryMeta?.archived, linkedTasks);
  const isReport = args.key === REPORT_LIBRARY_KEY || args.manifestKind === "report";

  return {
    ref,
    noteId,
    primaryTaskId,
    primaryTask,
    taskIds,
    linkedTasks,
    directSpaceIds,
    workspaceIds,
    poolId,
    archived,
    isReport,
  };
}

function buildTaskIndex(
  boards?: readonly BoardSnapshot[],
  items?: readonly BoardItem[],
  taskById?: ReadonlyMap<string, BoardItem>,
): Map<string, BoardItem> {
  const map = new Map<string, BoardItem>();
  if (taskById) {
    for (const [id, item] of taskById.entries()) map.set(id, item);
  }
  const addItem = (item: BoardItem) => {
    const prev = map.get(item.id);
    if (!prev || (prev.deletedAt !== null && item.deletedAt === null)) {
      map.set(item.id, item);
    }
  };
  if (items) {
    for (const item of items) addItem(item);
  }
  if (boards) {
    for (const board of boards) {
      for (const item of board.items) addItem(item);
    }
  }
  return map;
}

function toArtboardRefs(
  artboards: ReadonlyArray<{ id: string; title: string; file: string; width?: number; height?: number; group?: string }>,
): NonNullable<DesignLibraryEntryView["artboardRefs"]> {
  return artboards.map(artboard => ({
    id: artboard.id,
    title: artboard.title,
    file: artboard.file,
    ...(artboard.width ? { width: artboard.width } : {}),
    ...(artboard.height ? { height: artboard.height } : {}),
    ...(artboard.group ? { group: artboard.group } : {}),
  }));
}

/**
 * Single authoritative CQRS Read Projection for the Design Catalog.
 * Consolidates design ownership (`LinkStore` + SQLite `design_records`), effective `archived` derivation,
 * workflow state, open decisions/comments, attached reports, and `needsDevSync` calculation for UI,
 * Agent/MCP, Space Inbox, Task Context, and Live Space Context prompt hooks.
 */
export class DesignCatalogProjection {
  async query(input: DesignCatalogQueryInput = {}): Promise<DesignCatalogResult> {
    const env = input.env ?? process.env;
    const root = input.root ?? designLibraryRoot(env);
    const includeReports = input.includeReports === true;
    const includeComments = input.includeComments === true;
    const includeManifest = input.includeManifest !== false;
    const excludeArchived = input.excludeArchived === true;
    const targetItemId = input.itemId?.trim() || undefined;
    const targetWorkspaceId = input.workspaceId?.trim() || undefined;
    const onlyWorkspace =
      input.onlyWorkspace === true && (Boolean(input.workspaceDesignKey) || Boolean(targetWorkspaceId));
    const hasExplicitKeys = input.keys !== undefined;
    const pushdownActive = hasExplicitKeys || Boolean(targetItemId) || onlyWorkspace;

    const [designMetas, linkIndex] = await Promise.all([
      input.designMetas !== undefined
        ? Promise.resolve(input.designMetas)
        : readDesignMeta(env).catch((): Record<string, DesignMeta> => ({})),
      input.linkIndex !== undefined
        ? Promise.resolve(input.linkIndex ?? EMPTY_LINK_INDEX)
        : input.links
          ? input.links.snapshotIndex().catch(() => EMPTY_LINK_INDEX)
          : Promise.resolve(EMPTY_LINK_INDEX),
    ]);

    const taskById = buildTaskIndex(input.boards, input.items, input.taskById);
    const poolNames = new Map((input.pools ?? []).map(pool => [pool.id, pool.name]));
    const launchRecords = input.launchRecords ?? [];

    const agentByNote = new Map<string, string>();
    const agentByWorkspace = new Map<string, string>();
    const workspaceByNote = new Map<string, string>();
    const workspaceIdsByTask = new Map<string, Set<string>>();
    if (input.launchWsByTask) {
      for (const [taskId, wsSet] of input.launchWsByTask.entries()) {
        workspaceIdsByTask.set(taskId, new Set(wsSet));
      }
    }
    const sortedLaunches = [...launchRecords].sort((a, b) => (a.at ?? "").localeCompare(b.at ?? ""));
    const activeAgentIds = input.activeAgentIds ?? null;
    for (const record of sortedLaunches) {
      const liveAgent =
        Boolean(record.agentId)
        && !record.archivedAt
        && (!activeAgentIds || activeAgentIds.has(record.agentId!));
      if (record.itemId && liveAgent) agentByNote.set(record.itemId, record.agentId!);
      if (record.workspaceId && liveAgent) agentByWorkspace.set(record.workspaceId, record.agentId!);
      if (record.itemId && record.workspaceId && !record.archivedAt) {
        workspaceByNote.set(record.itemId, record.workspaceId);
        let set = workspaceIdsByTask.get(record.itemId);
        if (!set) {
          set = new Set<string>();
          workspaceIdsByTask.set(record.itemId, set);
        }
        set.add(record.workspaceId);
      }
    }

    const resolveWorkspaceAgentId = (wsId: string | null): string | null => {
      if (!wsId) return null;
      const fromLaunch = agentByWorkspace.get(wsId);
      if (fromLaunch) return fromLaunch;
      const rawExtra = input.agentIdForWorkspace?.(wsId) ?? null;
      const cleanExtra = typeof rawExtra === "string" && rawExtra.trim().length > 0 ? rawExtra.trim() : null;
      if (cleanExtra && (!activeAgentIds || activeAgentIds.has(cleanExtra))) return cleanExtra;
      return null;
    };

    const launchRecordsByItem = indexLaunchRecordsByItem(launchRecords);
    const implAgentsByTask = new Map<string, readonly string[]>();
    for (const taskId of launchRecordsByItem.keys()) {
      const ids = resolveTaskDevAgentIdsIndexed(launchRecordsByItem, taskId, activeAgentIds);
      if (ids.length > 0) implAgentsByTask.set(taskId, ids);
    }

    // Enumerate candidate library entries in a single disk pass (`listDesignsWithMeta*`) with key pushdown whenever possible.
    const bundleByDir = new Map<string, DesignLibraryBundle>();
    let entries: DesignLibraryEntry[];
    if (input.bundles !== undefined) {
      entries = input.bundles.map(bundle => {
        bundleByDir.set(bundle.entry.dir, bundle);
        return bundle.entry;
      });
    } else if (input.entries !== undefined) {
      entries = [...input.entries];
    } else if (hasExplicitKeys) {
      const uniqueKeys = [...new Set(input.keys ?? [])];
      const bundles = uniqueKeys.length > 0
        ? await listDesignsWithMetaForKeysInRoot(root, uniqueKeys).catch(() => [])
        : [];
      entries = bundles.map(bundle => {
        bundleByDir.set(bundle.entry.dir, bundle);
        return bundle.entry;
      });
    } else if (pushdownActive) {
      const candidateKeys = new Set<string>();
      const candidateTaskIds = new Set<string>();
      if (targetItemId) {
        candidateTaskIds.add(targetItemId);
        candidateKeys.add(targetItemId);
      }
      if (onlyWorkspace) {
        if (input.workspaceDesignKey) candidateKeys.add(input.workspaceDesignKey);
        if (targetWorkspaceId) {
          for (const ref of linkIndex.designsBySpace.get(targetWorkspaceId) ?? []) {
            const parsed = parseDesignRef(ref);
            if (parsed) candidateKeys.add(parsed.key);
          }
          for (const tid of linkIndex.tasksBySpace.get(targetWorkspaceId) ?? []) {
            candidateTaskIds.add(tid);
          }
          for (const rec of launchRecords) {
            if (rec.workspaceId === targetWorkspaceId && rec.itemId && !rec.archivedAt) {
              candidateTaskIds.add(rec.itemId);
            }
          }
        }
      }
      for (const tid of candidateTaskIds) {
        candidateKeys.add(`note-${tid}`);
        for (const linked of linkIndex.designsByTask.get(tid) ?? []) {
          const parsed = parseDesignRef(linked.designId);
          if (parsed) candidateKeys.add(parsed.key);
        }
      }
      const bundles = candidateKeys.size > 0
        ? await listDesignsWithMetaForKeysInRoot(root, [...candidateKeys]).catch(() => [])
        : [];
      entries = bundles.map(bundle => {
        bundleByDir.set(bundle.entry.dir, bundle);
        return bundle.entry;
      });
    } else {
      const bundles = await listDesignsWithMetaForRoot(root).catch(() => []);
      entries = bundles.map(bundle => {
        bundleByDir.set(bundle.entry.dir, bundle);
        return bundle.entry;
      });
    }

    // Pre-filter entries BEFORE disk reads using authoritative ownership rules.
    const candidates: Array<{ entry: DesignLibraryEntry; ownership: DesignOwnershipResolution }> = [];
    for (const entry of entries) {
      if (!includeReports && entry.key === REPORT_LIBRARY_KEY) continue;
      const ownership = resolveDesignOwnership({
        key: entry.key,
        slug: entry.slug,
        designMetas,
        linkIndex,
        taskById,
        workspaceIdsByTask,
        cwdKeyToWsIds: input.cwdKeyToWsIds,
        poolIdByWs: input.poolIdByWs,
      });
      if (excludeArchived && ownership.archived) continue;
      if (input.restrictToWorkspaceId && !ownership.workspaceIds.includes(input.restrictToWorkspaceId)) {
        continue;
      }
      if (targetItemId || onlyWorkspace) {
        const matchesTask = Boolean(targetItemId) && (
          ownership.noteId === targetItemId
          || ownership.taskIds.includes(targetItemId!)
          || entry.key === targetItemId
          || entry.key === `note-${targetItemId}`
        );
        const matchesSpace = onlyWorkspace && (
          (Boolean(input.workspaceDesignKey) && entry.key === input.workspaceDesignKey)
          || (Boolean(targetWorkspaceId) && ownership.workspaceIds.includes(targetWorkspaceId!))
        );
        if (targetItemId && onlyWorkspace) {
          if (!matchesTask && !matchesSpace) continue;
        } else if (targetItemId) {
          if (!matchesTask) continue;
        } else if (!matchesSpace) {
          continue;
        }
      }
      candidates.push({ entry, ownership });
    }

    const attachedReports: AttachedReportSummary[] = [];
    const entryLimit = pLimit(10);
    const projected = await Promise.all(
      candidates.map(({ entry, ownership }) =>
        entryLimit(async (): Promise<DesignCatalogItem | null> => {
          const dir = path.join(root, entry.key, entry.slug);
          const preloaded = bundleByDir.get(entry.dir);
          let manifest: DesignManifestData | null;
          let stateWithComments: {
            workflow: DesignWorkflowFile;
            reports: AttachedReportMeta[];
            openComments: number;
            comments: ReportComment[];
          } | null;
          if (preloaded) {
            manifest = includeManifest ? preloaded.manifest : null;
            stateWithComments = includeComments
              ? await readDesignStateWithComments(dir).catch(() => ({ ...preloaded.state, comments: [] as ReportComment[] }))
              : { ...preloaded.state, comments: [] as ReportComment[] };
          } else {
            [manifest, stateWithComments] = await Promise.all([
              includeManifest ? readDesignManifestCached(dir).catch(() => null) : Promise.resolve(null),
              includeComments
                ? readDesignStateWithComments(dir).catch(() => null)
                : readDesignState(dir).then(
                    state => ({ ...state, comments: [] as ReportComment[] }),
                    () => null,
                  ),
            ]);
          }
          const isReport = ownership.isReport || manifest?.kind === "report";
          if (!includeReports && isReport) return null;

          const archetype: DesignArchetype = manifest?.archetype ?? effectiveDesignArchetype(
            manifest
              ? {
                  kind: (manifest.kind as DesignKind) ?? "prototype",
                  stages: manifest.stages?.map((stage, idx) => ({
                    id: stage.id,
                    title: stage.title,
                    kind:
                      (stage.kind as "concept" | "structure" | "flow" | "screens" | "delivery" | "custom")
                      ?? "custom",
                    order: stage.order ?? idx,
                  })),
                  artboards: manifest.artboards.map(artboard => ({
                    id: artboard.id,
                    title: artboard.title,
                    file: artboard.file,
                    width: artboard.width ?? 1440,
                  })),
                }
              : null,
          );

          const artboardRefs = manifest ? toArtboardRefs(manifest.artboards) : [];
          const artboards = manifest ? manifest.artboards.map(artboard => artboard.title) : [];
          const firstArtboard = manifest?.artboards[0];
          const coverArtboard = firstArtboard
            ? {
                id: firstArtboard.id,
                title: firstArtboard.title,
                file: firstArtboard.file,
                kind: (firstArtboard.kind === "image" ? "image" : "html") as "image" | "html",
                ...(typeof firstArtboard.width === "number" && firstArtboard.width > 0
                  ? { width: firstArtboard.width }
                  : {}),
                ...(typeof firstArtboard.height === "number" && firstArtboard.height > 0
                  ? { height: firstArtboard.height }
                  : {}),
              }
            : undefined;

          const primaryWorkspaceId =
            input.restrictToWorkspaceId
            ?? (ownership.noteId ? workspaceByNote.get(ownership.noteId) ?? null : null)
            ?? ownership.workspaceIds[0]
            ?? null;
          const agentId =
            (ownership.noteId ? agentByNote.get(ownership.noteId) ?? null : null)
            ?? resolveWorkspaceAgentId(primaryWorkspaceId)
            ?? ownership.workspaceIds.map(wsId => resolveWorkspaceAgentId(wsId)).find((id): id is string => Boolean(id))
            ?? null;

          const implAgentSet = new Set<string>();
          for (const taskId of ownership.taskIds) {
            for (const devAgentId of implAgentsByTask.get(taskId) ?? []) {
              implAgentSet.add(devAgentId);
            }
          }
          const workflow = stateWithComments?.workflow ?? null;
          const reports = stateWithComments?.reports ?? [];
          const comments = stateWithComments?.comments ?? [];
          const openComments = stateWithComments?.openComments ?? 0;
          const openDecisions = workflow
            ? workflow.decisions.filter(decision => decision.status === "open").length
            : 0;
          const needsDevSync = workflow?.activeBaseline
            ? needsDevSyncFor(workflow, [...implAgentSet])
            : false;
          const versionTree = deriveVersionTree(workflow);

          const title = manifest?.title || entry.title;
          for (const report of reports) {
            attachedReports.push({
              ...report,
              designKey: entry.key,
              designSlug: entry.slug,
              designTitle: title,
              ...(ownership.noteId ? { noteId: ownership.noteId } : {}),
              ...(ownership.poolId !== undefined ? { poolId: ownership.poolId } : {}),
            });
          }

          const updatedAt = latestIso([workflow?.updatedAt, entry.updatedAt, input.nowIso ?? null]);
          const poolName = resolvePoolDisplayName(ownership.poolId, { lookup: poolNames, fallback: null });
          const entryMeta = designMetas[ownership.ref];

          return {
            designId: ownership.ref,
            key: entry.key,
            slug: entry.slug,
            title,
            ...(manifest?.description ? { description: manifest.description } : {}),
            ...(manifest?.summary ? { summary: manifest.summary } : {}),
            ...(isReport ? { kind: "report" } : manifest?.kind ? { kind: manifest.kind } : {}),
            archetype,
            isReport,
            directory: dir,
            commit: entry.lastCommit ?? "",
            createdAt: entry.lastCommitAt ?? entry.updatedAt ?? "",
            updatedAt,
            poolId: ownership.poolId,
            poolName,
            ...(ownership.noteId ? { noteId: ownership.noteId } : {}),
            primaryTaskId: ownership.primaryTaskId,
            ...(ownership.primaryTask ? { primaryTask: ownership.primaryTask } : {}),
            taskIds: ownership.taskIds,
            workspaceIds: ownership.workspaceIds,
            primaryWorkspaceId,
            agentId,
            archived: ownership.archived,
            lifecycleState: workflow?.state ?? "drafting",
            activeBaseline: workflow?.activeBaseline ?? null,
            workingVersion: workflow?.workingVersion ?? "v1.0",
            openDecisions,
            openComments,
            comments,
            reports,
            reportCount: reports.length,
            needsDevSync,
            ...(workflow?.lastActor ? { lastActor: workflow.lastActor } : {}),
            ...(workflow?.delivery ? { delivery: workflow.delivery } : {}),
            versionCount: versionTree.versions.length,
            branchCount: versionTree.branchCount,
            currentVersionId: versionTree.currentVersionId,
            primaryVersionId: versionTree.primaryVersionId,
            manifest,
            artboards,
            artboardRefs,
            ...(manifest?.stageTitles?.length ? { stageTitles: manifest.stageTitles } : {}),
            ...(coverArtboard ? { coverArtboard } : {}),
            ...(entryMeta?.dismissedNeedsYouAt !== undefined
              ? { dismissedNeedsYouAt: entryMeta.dismissedNeedsYouAt }
              : {}),
          };
        }),
      ),
    );

    const items = projected
      .filter((item): item is DesignCatalogItem => item !== null)
      .sort((a, b) => (b.updatedAt ?? b.createdAt).localeCompare(a.updatedAt ?? a.createdAt));

    attachedReports.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));

    return { items, attachedReports, designMetas, linkIndex };
  }
}

export const designCatalogProjection = new DesignCatalogProjection();

export function projectDesignCatalog(input: DesignCatalogQueryInput = {}): Promise<DesignCatalogResult> {
  return designCatalogProjection.query(input);
}

/** Helper producing localized default folder title for a design catalog item. */
export function resolveDesignFolderTitle(
  item: Pick<DesignCatalogItem, "isReport" | "primaryTask" | "key" | "title">,
  folderMeta: Readonly<Record<string, { title?: string; note?: string; updatedAt?: string }>>,
): string {
  if (item.isReport) return t("designLibrary.reportsFolder");
  return item.primaryTask?.title?.trim() || folderMeta[item.key]?.title || item.title;
}
