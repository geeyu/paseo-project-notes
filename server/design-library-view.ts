import pLimit from "p-limit";
import type { LaunchRecord } from "../shared/launch";
import type { AttachedReportSummary, DesignLibraryEntryView } from "../shared/report";
import type { BoardSnapshot } from "../shared/schema";
import {
  designLibraryRoot,
  readDesignFolders,
  readDesignMeta,
  REPORT_LIBRARY_KEY,
} from "./design-library";
import { LinkStore } from "./links";
import {
  designCatalogProjection,
  resolveDesignFolderTitle,
  type DesignCatalogItem,
} from "./projections/design-catalog-projection";

export interface DesignLibraryViewDeps {
  readBoards(): Promise<BoardSnapshot[]>;
  readLaunchRecords(): Promise<{ records: LaunchRecord[] }>;
  /** Agent ids that still exist in Paseo; null when the lookup is unavailable and records are trusted as-is. */
  listActiveAgentIds?(candidateIds?: readonly string[]): Promise<Set<string> | null>;
  /** Pools (需求池) for resolving a design's pool name. */
  readPools?(): Promise<Array<{ id: string; name: string }>>;
  /** First-class relation graph store (`links.json`). */
  links?: LinkStore;
  /** Optional fallback mapping from workspaceId -> active agentId (for standalone/projectless designs without noteId). */
  agentIdForWorkspace?: (workspaceId: string) => string | null | undefined;
  /** Optional alias for `agentIdForWorkspace` matching `SpaceInboxServiceDeps`. */
  extraAgentIdForWorkspace?: (workspaceId: string) => string | null | undefined;
}

export interface DesignLibraryViewOptions {
  /** When false, omits full comment arrays (`comments: []`) while keeping accurate `commentCount` and `openCommentCount`. */
  includeComments?: boolean;
  /** Optional task/item id pushdown filter: scans and builds only matching designs. */
  itemId?: string;
  /** When true (and `workspaceDesignKey` or `workspaceId` is present), scans and builds only Space-matching designs. */
  onlyWorkspace?: boolean;
  /** Optional Paseo workspace id paired with `onlyWorkspace: true` for link-backed Space pushdown. */
  workspaceId?: string;
}

export type DesignLibraryListEntry = DesignLibraryEntryView & { openCommentCount?: number };

export interface DesignLibraryView {
  designs: DesignLibraryListEntry[];
  folders: Array<{ key: string; title?: string; note?: string; updatedAt?: string }>;
  attachedReports: AttachedReportSummary[];
  workspaceDesignKey?: string | null;
}

/**
 * Aggregates the UI Design Library list by delegating to the single authoritative
 * `DesignCatalogProjection` (sharing identical ownership & effective `archived` derivation with Agent/MCP).
 */
export async function buildDesignLibraryView(
  deps: DesignLibraryViewDeps,
  filter?: "all" | "designs" | "reports",
  workspaceDesignKey?: string | null,
  options?: DesignLibraryViewOptions,
): Promise<DesignLibraryView> {
  const includeComments = options?.includeComments !== false;
  const metaLimit = pLimit(4);
  const linkStore = deps.links ?? new LinkStore();
  const root = designLibraryRoot();

  const [boards, folderMeta, designMetas, pools, linkIndex, launchRecords] = await Promise.all([
    metaLimit(() => deps.readBoards().catch(() => [])),
    metaLimit(() =>
      readDesignFolders().catch(() => ({} as Record<string, { title?: string; note?: string; updatedAt?: string }>)),
    ),
    metaLimit(() =>
      readDesignMeta().catch(() => ({} as Record<string, { poolId?: string | null; noteId?: string | null; archived?: boolean; updatedAt?: string }>)),
    ),
    metaLimit(() => (deps.readPools ? deps.readPools().catch(() => []) : Promise.resolve([]))),
    metaLimit(() => linkStore.snapshotIndex().catch(() => null)),
    metaLimit(() => deps.readLaunchRecords().then(result => result.records).catch(() => [])),
  ]);

  const extraAgentForWorkspace = (wsId: string): string | null => {
    const raw = deps.agentIdForWorkspace?.(wsId) ?? deps.extraAgentIdForWorkspace?.(wsId) ?? null;
    return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : null;
  };

  const candidateAgentIds = new Set<string>();
  for (const record of launchRecords) {
    if (!record.archivedAt && typeof record.agentId === "string" && record.agentId.trim()) {
      candidateAgentIds.add(record.agentId.trim());
    }
    if (!record.archivedAt && record.workspaceId) {
      const extra = extraAgentForWorkspace(record.workspaceId);
      if (extra) candidateAgentIds.add(extra);
    }
  }
  if (linkIndex) {
    for (const wsIds of linkIndex.spacesByDesign.values()) {
      for (const wsId of wsIds) {
        const extra = extraAgentForWorkspace(wsId);
        if (extra) candidateAgentIds.add(extra);
      }
    }
  }

  const activeAgentIds = deps.listActiveAgentIds
    ? await deps.listActiveAgentIds([...candidateAgentIds]).catch(() => null)
    : null;

  const poolIdByWs = new Map<string, string | null>();
  if (linkIndex) {
    for (const [wsId, pid] of linkIndex.projectBySpace.entries()) {
      poolIdByWs.set(wsId, pid);
    }
  }

  const catalog = await designCatalogProjection.query({
    root,
    boards,
    pools,
    linkIndex,
    designMetas,
    launchRecords,
    activeAgentIds,
    agentIdForWorkspace: extraAgentForWorkspace,
    poolIdByWs,
    includeReports: filter !== "designs",
    includeComments,
    includeManifest: true,
    excludeArchived: false,
    ...(options?.itemId ? { itemId: options.itemId } : {}),
    ...(options?.onlyWorkspace ? { onlyWorkspace: true } : {}),
    ...(options?.workspaceId ? { workspaceId: options.workspaceId } : {}),
    ...(workspaceDesignKey !== undefined ? { workspaceDesignKey } : {}),
  });

  const metaFor = (folderKey: string): { folderTitle?: string; folderNote?: string } => {
    const meta = folderMeta[folderKey];
    return meta
      ? {
          ...(meta.title ? { folderTitle: meta.title } : {}),
          ...(meta.note ? { folderNote: meta.note } : {}),
        }
      : {};
  };

  const toViewEntry = (item: DesignCatalogItem): DesignLibraryListEntry => {
    const note = item.primaryTask;
    return {
      key: item.key,
      slug: item.slug,
      title: item.title,
      ...(item.description ? { description: item.description } : {}),
      ...(item.summary ? { summary: item.summary } : {}),
      ...(item.isReport ? { kind: "report" as const } : {}),
      ...(!item.isReport ? { archetype: item.archetype } : {}),
      commit: item.commit,
      createdAt: item.createdAt,
      ...(item.updatedAt ? { updatedAt: item.updatedAt } : {}),
      live: true,
      archived: item.archived,
      ...(item.noteId ? { noteId: item.noteId } : {}),
      ...(item.agentId !== null ? { agentId: item.agentId } : item.noteId ? { agentId: null } : {}),
      ...(item.primaryWorkspaceId
        ? { workspaceId: item.primaryWorkspaceId }
        : item.noteId
          ? { workspaceId: null }
          : {}),
      ...(item.taskIds.length ? { taskIds: [...item.taskIds] } : {}),
      ...(item.workspaceIds.length ? { workspaceIds: [...item.workspaceIds] } : {}),
      ...(note
        ? {
            noteTitle: note.title,
            noteProjectId: note.projectId,
            ...(note.repoId ? { noteRepoId: note.repoId } : {}),
          }
        : {}),
      poolId: item.poolId,
      ...(note && note.kind === "task" ? { taskStatus: note.status } : {}),
      ...(item.poolName ? { poolName: item.poolName } : {}),
      folderKey: item.key,
      folderTitle: resolveDesignFolderTitle(item, folderMeta),
      ...metaFor(item.key),
      artboards: item.artboards,
      artboardRefs: item.artboardRefs,
      ...(item.stageTitles ? { stageTitles: item.stageTitles } : {}),
      ...(item.coverArtboard ? { coverArtboard: item.coverArtboard } : {}),
      artboardCount: item.artboardRefs.length,
      lifecycleState: item.lifecycleState,
      activeBaseline: item.activeBaseline,
      workingVersion: item.workingVersion,
      openDecisions: item.openDecisions,
      reportCount: item.reportCount,
      needsDevSync: item.needsDevSync,
      ...(item.lastActor ? { lastActor: item.lastActor } : {}),
      ...(item.delivery !== undefined ? { delivery: item.delivery } : {}),
      versionCount: item.versionCount,
      branchCount: item.branchCount,
      currentVersionId: item.currentVersionId,
      primaryVersionId: item.primaryVersionId,
      ...(includeComments ? (item.comments.length ? { comments: item.comments } : {}) : { comments: [] }),
      commentCount: item.comments.length,
      openCommentCount: item.openComments,
    };
  };

  const allDesigns = catalog.items.map(toViewEntry);
  const designs = filter === "designs"
    ? allDesigns.filter(design => design.kind !== "report" && design.key !== REPORT_LIBRARY_KEY)
    : filter === "reports"
      ? allDesigns.filter(design => design.kind === "report" || design.key === REPORT_LIBRARY_KEY)
      : allDesigns;

  const folders = Object.entries(folderMeta).map(([key, meta]) => ({
    key,
    ...(meta.title ? { title: meta.title } : {}),
    ...(meta.note ? { note: meta.note } : {}),
    ...(meta.updatedAt ? { updatedAt: meta.updatedAt } : {}),
  }));

  return {
    designs,
    folders,
    attachedReports: catalog.attachedReports,
    ...(workspaceDesignKey !== undefined ? { workspaceDesignKey } : {}),
  };
}
