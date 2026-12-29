import path from "node:path";
import pLimit from "p-limit";
import { t } from "../shared/text";
import { effectiveDesignArchetype, type DesignArchetype } from "../shared/canvas/design";
import { designRef, parseDesignRef } from "../shared/links";
import type { AttachedReportSummary, DesignLibraryEntryView } from "../shared/report";
import type { BoardSnapshot } from "../shared/schema";
import type { LaunchRecord } from "../shared/launch";
import {
  designLibraryRoot,
  listDesigns,
  listDesignsForKeys,
  needsDevSyncFor,
  readDesignFolders,
  readDesignMeta,
  REPORT_LIBRARY_KEY,
  type DesignLibraryEntry,
  type DesignStateSnapshot,
} from "./design-library";
import { readDesignManifestCached, readDesignStateWithComments } from "./design-library/meta";
import { listCachedDesignRootKeysForRoot } from "./design-library/paths";
import { indexLaunchRecordsByItem, resolveTaskDevAgentIdsIndexed } from "./dev-agents";
import { LinkStore } from "./links";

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

/** Aggregates the design library list: manifests, note bindings, workflow state, comments and attached reports. */
export async function buildDesignLibraryView(
  deps: DesignLibraryViewDeps,
  filter?: "all" | "designs" | "reports",
  workspaceDesignKey?: string | null,
  options?: DesignLibraryViewOptions,
): Promise<DesignLibraryView> {
  const includeComments = options?.includeComments !== false;
  const targetItemId = options?.itemId?.trim() || undefined;
  const targetWorkspaceId = options?.workspaceId?.trim() || undefined;
  const onlyWorkspace = options?.onlyWorkspace === true && (Boolean(workspaceDesignKey) || Boolean(targetWorkspaceId));
  const pushdownActive = Boolean(targetItemId) || onlyWorkspace;

  const metaLimit = pLimit(4);
  const linkStore = deps.links ?? new LinkStore();
  const root = designLibraryRoot();

  const [boards, folderMeta, designMetas, pools, linkIndex, launchRecords, existingRootKeys] = await Promise.all([
    metaLimit(() => deps.readBoards().catch(() => [])),
    metaLimit(() => readDesignFolders().catch(() => ({} as Record<string, { title?: string; note?: string; updatedAt?: string }>))),
    metaLimit(() => readDesignMeta().catch(() => ({} as Record<string, { poolId?: string | null; noteId?: string | null; archived?: boolean; updatedAt?: string }>))),
    metaLimit(() => (deps.readPools ? deps.readPools().catch(() => []) : Promise.resolve([]))),
    metaLimit(() => linkStore.snapshotIndex().catch(() => null)),
    metaLimit(() => deps.readLaunchRecords().then(result => result.records).catch(() => [])),
    metaLimit(() => (pushdownActive ? listCachedDesignRootKeysForRoot(root).catch(() => null) : Promise.resolve(null))),
  ]);

  let entries: DesignLibraryEntry[];
  if (pushdownActive) {
    const candidateKeys = new Set<string>();
    const candidateTaskIds = new Set<string>();
    if (targetItemId) {
      candidateTaskIds.add(targetItemId);
      candidateKeys.add(targetItemId);
    }
    if (onlyWorkspace) {
      if (workspaceDesignKey) candidateKeys.add(workspaceDesignKey);
      if (targetWorkspaceId) {
        for (const ref of linkIndex?.designsBySpace.get(targetWorkspaceId) ?? []) {
          const parsed = parseDesignRef(ref);
          if (parsed) candidateKeys.add(parsed.key);
        }
        for (const tid of linkIndex?.tasksBySpace.get(targetWorkspaceId) ?? []) {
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
      for (const linked of linkIndex?.designsByTask.get(tid) ?? []) {
        const parsed = parseDesignRef(linked.designId);
        if (parsed) candidateKeys.add(parsed.key);
      }
    }
    if (candidateTaskIds.size > 0) {
      for (const [metaKey, metaEntry] of Object.entries(designMetas)) {
        if (metaEntry.noteId && candidateTaskIds.has(metaEntry.noteId)) {
          const key = metaKey.split("/")[0];
          if (key) candidateKeys.add(key);
        }
      }
    }
    const keysToScan = existingRootKeys
      ? [...candidateKeys].filter(key => existingRootKeys.has(key))
      : [...candidateKeys];
    entries = keysToScan.length > 0
      ? await listDesignsForKeys(keysToScan, { root }).catch(() => [])
      : [];
  } else {
    entries = await listDesigns({ root }).catch(() => []);
  }

  const poolNames = new Map(pools.map(pool => [pool.id, pool.name]));
  const metaFor = (folderKey: string): { folderTitle?: string; folderNote?: string } => {
    const meta = folderMeta[folderKey];
    return meta ? { ...(meta.title ? { folderTitle: meta.title } : {}), ...(meta.note ? { folderNote: meta.note } : {}) } : {};
  };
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
  const agentByNote = new Map<string, string>();
  const agentByWorkspace = new Map<string, string>();
  const workspaceByNote = new Map<string, string>();
  const workspaceIdsByNote = new Map<string, Set<string>>();
  const implAgentsByNote = new Map<string, Set<string>>();
  for (const record of [...launchRecords].sort((a, b) => a.at.localeCompare(b.at))) {
    const liveAgent = Boolean(record.agentId) && !record.archivedAt && (!activeAgentIds || activeAgentIds.has(record.agentId!));
    if (record.itemId && liveAgent) agentByNote.set(record.itemId, record.agentId!);
    if (record.workspaceId && liveAgent) agentByWorkspace.set(record.workspaceId, record.agentId!);
    if (record.itemId && record.workspaceId && !record.archivedAt) {
      workspaceByNote.set(record.itemId, record.workspaceId);
      let set = workspaceIdsByNote.get(record.itemId);
      if (!set) { set = new Set<string>(); workspaceIdsByNote.set(record.itemId, set); }
      set.add(record.workspaceId);
    }
  }
  const resolveWorkspaceAgentId = (wsId: string | null): string | null => {
    if (!wsId) return null;
    const fromLaunch = agentByWorkspace.get(wsId);
    if (fromLaunch) return fromLaunch;
    const fromExtra = extraAgentForWorkspace(wsId);
    if (fromExtra && (!activeAgentIds || activeAgentIds.has(fromExtra))) return fromExtra;
    return null;
  };
  const launchRecordsByItem = indexLaunchRecordsByItem(launchRecords);
  for (const itemId of launchRecordsByItem.keys()) {
    const ids = resolveTaskDevAgentIdsIndexed(launchRecordsByItem, itemId, activeAgentIds);
    if (ids.length) implAgentsByNote.set(itemId, new Set(ids));
  }
  const notes = new Map<string, BoardSnapshot["items"][number]>();
  for (const board of boards) {
    for (const item of board.items) {
      const previous = notes.get(item.id);
      if (!previous || (previous.deletedAt !== null && item.deletedAt === null)) notes.set(item.id, item);
    }
  }
  const viewForNote = (
    noteId: string | undefined,
    taskIds: readonly string[],
    directSpaceIds: readonly string[],
    note: BoardSnapshot["items"][number] | undefined,
    poolId: string | null,
    archivedOverride?: boolean,
  ) => {
    const mergedSpaces = [...new Set([...directSpaceIds, ...(noteId ? [...(workspaceIdsByNote.get(noteId) ?? [])] : [])])];
    const derivedArchived = note ? note.deletedAt !== null || (note.kind === "task" && note.status === "done") : false;
    const primaryWorkspace = (noteId ? workspaceByNote.get(noteId) : null) ?? mergedSpaces[0] ?? null;
    const resolvedAgentId =
      (noteId ? agentByNote.get(noteId) ?? null : null)
      ?? resolveWorkspaceAgentId(primaryWorkspace)
      ?? mergedSpaces.map(wsId => resolveWorkspaceAgentId(wsId)).find((id): id is string => Boolean(id))
      ?? null;
    return {
      archived: archivedOverride !== undefined ? archivedOverride : derivedArchived,
      ...(noteId ? { noteId } : {}),
      ...(resolvedAgentId !== null ? { agentId: resolvedAgentId } : noteId ? { agentId: null } : {}),
      ...(primaryWorkspace ? { workspaceId: primaryWorkspace } : noteId ? { workspaceId: null } : {}),
      ...(taskIds.length ? { taskIds: [...taskIds] } : {}),
      ...(mergedSpaces.length ? { workspaceIds: mergedSpaces } : {}),
      ...(note ? { noteTitle: note.title, noteProjectId: note.projectId, ...(note.repoId ? { noteRepoId: note.repoId } : {}) } : {}),
      poolId,
      ...(note && note.kind === "task" ? { taskStatus: note.status } : {}),
    };
  };
  const refsOf = (artboards: Array<{ id: string; title: string; file: string; width?: number; height?: number; group?: string }>) =>
    artboards.map(artboard => ({ id: artboard.id, title: artboard.title, file: artboard.file,
      ...(artboard.width ? { width: artboard.width } : {}), ...(artboard.height ? { height: artboard.height } : {}),
      ...(artboard.group ? { group: artboard.group } : {}) }));
  const stateOf = async (dir: string) => readDesignStateWithComments(dir).catch(() => null);
  const stateFields = (state: DesignStateSnapshot | null, noteId: string | undefined) => {
    if (!state) return {};
    return {
      lifecycleState: state.workflow.state,
      activeBaseline: state.workflow.activeBaseline,
      workingVersion: state.workflow.workingVersion,
      openDecisions: state.workflow.decisions.filter(decision => decision.status === "open").length,
      reportCount: state.reports.length,
      needsDevSync: needsDevSyncFor(state.workflow, [...(noteId ? implAgentsByNote.get(noteId) ?? [] : [])]),
      ...(state.workflow.lastActor ? { lastActor: state.workflow.lastActor } : {}),
      ...(state.workflow.delivery !== undefined ? { delivery: state.workflow.delivery } : {}),
    };
  };
  const attachedReports: AttachedReportSummary[] = [];
  const collectReports = (state: DesignStateSnapshot | null, base: { key: string; slug: string; title: string; noteId?: string; poolId?: string | null }) => {
    if (!state) return;
    for (const report of state.reports) {
      attachedReports.push({
        ...report,
        designKey: base.key,
        designSlug: base.slug,
        designTitle: base.title,
        ...(base.noteId ? { noteId: base.noteId } : {}),
        ...(base.poolId !== undefined ? { poolId: base.poolId } : {}),
      });
    }
  };

  // Pre-filter entries BEFORE disk reads when pushdown (`itemId` / `onlyWorkspace`) or `filter === "designs"` is active.
  const prefilteredEntries = entries.filter(entry => {
    if (filter === "designs" && entry.key === REPORT_LIBRARY_KEY) return false;
    if (!pushdownActive) return true;
    const ref = designRef(entry.key, entry.slug);
    const entryMeta = designMetas[ref];
    const folderNoteId = /^note-(.+)$/.exec(entry.key)?.[1];
    const linkedTasks = linkIndex?.tasksByDesign.get(ref) ?? [];
    const linkedSpaces = linkIndex?.spacesByDesign.get(ref) ?? [];
    const primaryLinkTask = linkedTasks.find(t => t.role === "primary")?.taskId ?? linkedTasks[0]?.taskId;
    const fallbackNoteId = entryMeta?.noteId !== undefined ? (entryMeta.noteId ?? undefined) : folderNoteId;
    const noteId = primaryLinkTask ?? fallbackNoteId;
    const taskIds = [...new Set([...linkedTasks.map(t => t.taskId), ...(noteId ? [noteId] : [])])];
    const mergedSpaces = [...new Set([...linkedSpaces, ...(noteId ? [...(workspaceIdsByNote.get(noteId) ?? [])] : [])])];
    const matchesTask = Boolean(targetItemId) && (
      noteId === targetItemId
      || taskIds.includes(targetItemId!)
      || entry.key === targetItemId
      || entry.key === `note-${targetItemId}`
    );
    const matchesSpace = onlyWorkspace && (
      (Boolean(workspaceDesignKey) && entry.key === workspaceDesignKey)
      || (Boolean(targetWorkspaceId) && mergedSpaces.includes(targetWorkspaceId!))
    );
    if (targetItemId && onlyWorkspace) return matchesTask || matchesSpace;
    if (targetItemId) return matchesTask;
    return matchesSpace;
  });

  const entryLimit = pLimit(10);
  const allDesigns = await Promise.all(prefilteredEntries.map(entry => entryLimit(async () => {
    const designDir = path.join(root, entry.key, entry.slug);
    let description: string | undefined;
    let summary: string | undefined;
    let artboards: string[] = [];
    let artboardRefs: DesignLibraryEntryView["artboardRefs"] = [];
    let stageTitles: string[] | undefined;
    let coverArtboard: DesignLibraryEntryView["coverArtboard"] | undefined;
    let manifestKind: string | undefined;
    let archetype: DesignArchetype | undefined;
    const [manifest, state] = await Promise.all([
      readDesignManifestCached(designDir).catch(() => null),
      stateOf(designDir),
    ]);
    if (manifest) {
      if (manifest.description) description = manifest.description;
      if (manifest.summary) summary = manifest.summary;
      if (manifest.kind) manifestKind = manifest.kind;
      archetype = manifest.archetype ?? effectiveDesignArchetype({
        kind: (manifest.kind as "prototype" | "wireframe" | "one-pager" | "slides" | "other" | "report") ?? "prototype",
        stages: manifest.stages?.map((stage, idx) => ({
          id: stage.id,
          title: stage.title,
          kind: (stage.kind as "concept" | "structure" | "flow" | "screens" | "delivery" | "custom") ?? "custom",
          order: stage.order ?? idx,
        })),
        artboards: manifest.artboards.map(artboard => ({
          id: artboard.id,
          title: artboard.title,
          file: artboard.file,
          width: artboard.width ?? 1440,
        })),
      });
      if (manifest.stageTitles?.length) stageTitles = manifest.stageTitles;
      artboards = manifest.artboards.map(artboard => artboard.title);
      artboardRefs = refsOf(manifest.artboards);
      const first = manifest.artboards[0];
      if (first) coverArtboard = {
        id: first.id,
        title: first.title,
        file: first.file,
        kind: first.kind === "image" ? "image" : "html",
        ...(typeof first.width === "number" && first.width > 0 ? { width: first.width } : {}),
        ...(typeof first.height === "number" && first.height > 0 ? { height: first.height } : {}),
      };
    }
    const ref = designRef(entry.key, entry.slug);
    const entryMeta = designMetas[ref];
    const folderPool = designMetas[entry.key]?.poolId;
    const folderNoteId = /^note-(.+)$/.exec(entry.key)?.[1];
    const linkedTasks = linkIndex?.tasksByDesign.get(ref) ?? [];
    const linkedSpaces = linkIndex?.spacesByDesign.get(ref) ?? [];
    const linkedProject = linkIndex?.projectByDesign.get(ref);
    const primaryLinkTask = linkedTasks.find(t => t.role === "primary")?.taskId ?? linkedTasks[0]?.taskId;
    const fallbackNoteId = entryMeta?.noteId !== undefined ? (entryMeta.noteId ?? undefined) : folderNoteId;
    const noteId = primaryLinkTask ?? fallbackNoteId;
    const taskIds = [...new Set([...linkedTasks.map(t => t.taskId), ...(noteId ? [noteId] : [])])];
    const note = noteId ? notes.get(noteId) : undefined;
    const poolId = linkedProject !== undefined
      ? linkedProject
      : entryMeta?.poolId !== undefined
        ? entryMeta.poolId
        : folderPool !== undefined
          ? folderPool
          : (note?.poolId ?? null);
    const poolName = poolId ? poolNames.get(poolId) : undefined;
    const isReport = entry.key === REPORT_LIBRARY_KEY || manifestKind === "report";
    collectReports(state, { key: entry.key, slug: entry.slug, title: entry.title, ...(noteId ? { noteId } : {}), poolId });
    const folderTitle = isReport
      ? t("designLibrary.reportsFolder")
      : note?.title?.trim() || folderMeta[entry.key]?.title || entry.title;
    const comments = state?.comments ?? [];
    const openCommentCount = state?.openComments ?? 0;
    return {
      key: entry.key,
      slug: entry.slug,
      title: entry.title,
      ...(description ? { description } : {}),
      ...(summary ? { summary } : {}),
      ...(isReport ? { kind: "report" as const } : {}),
      ...(!isReport && archetype ? { archetype } : {}),
      commit: entry.lastCommit ?? "",
      createdAt: entry.lastCommitAt ?? entry.updatedAt ?? "",
      ...(entry.updatedAt ? { updatedAt: entry.updatedAt } : {}),
      live: true,
      ...viewForNote(noteId, taskIds, linkedSpaces, note, poolId, entryMeta?.archived),
      ...(poolName ? { poolName } : {}),
      folderKey: entry.key,
      folderTitle,
      ...metaFor(entry.key),
      artboards,
      artboardRefs,
      ...(stageTitles ? { stageTitles } : {}),
      ...(coverArtboard ? { coverArtboard } : {}),
      artboardCount: artboardRefs.length,
      ...stateFields(state, noteId),
      ...(includeComments ? (comments.length ? { comments } : {}) : { comments: [] }),
      commentCount: comments.length,
      openCommentCount,
    };
  }))).then(list => list.sort((a, b) => (b.updatedAt ?? b.createdAt).localeCompare(a.updatedAt ?? a.createdAt)));
  const designs = filter === "designs"
    ? allDesigns.filter(design => design.kind !== "report" && design.key !== REPORT_LIBRARY_KEY)
    : filter === "reports"
      ? allDesigns.filter(design => design.kind === "report" || design.key === REPORT_LIBRARY_KEY)
      : allDesigns;
  attachedReports.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
  const folders = Object.entries(folderMeta).map(([key, meta]) => ({ key, ...(meta.title ? { title: meta.title } : {}), ...(meta.note ? { note: meta.note } : {}), ...(meta.updatedAt ? { updatedAt: meta.updatedAt } : {}) }));
  return { designs, folders, attachedReports, ...(workspaceDesignKey !== undefined ? { workspaceDesignKey } : {}) };
}
