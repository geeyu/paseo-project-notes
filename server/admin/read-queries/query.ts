import pLimit from "p-limit";
import { pmQueryInputSchema, type PmQueryInput } from "../../../shared/admin-contract";
import { resolveSpaceDisplayTitle } from "../../../shared/display-labels";
import { INBOX_PROJECT_ID, type BoardItem } from "../../../shared/schema";
import { t } from "../../../shared/text";
import { keyFromDirectory } from "../../canvas/paths";
import { readDesignState } from "../../design-library";
import { listExportRecords, reportRoot } from "../../report";
import { getDefaultWorkspaceTitleCache } from "../../workspace-titles";
import {
  AdminError,
  allItems,
  getEnrichedDesignReports,
  isFullUuid,
  isInboxIdeaNode,
  isShortUuidPrefix,
  listEnrichedDesigns,
  resolveTaskId,
  unifiedSpaceTaskIds,
  type AdminContext,
  type AdminRuntime,
} from "./helpers";

export async function query(runtime: AdminRuntime, raw: PmQueryInput, ctx: AdminContext = {}) {
  const input = pmQueryInputSchema.parse(raw);
  const needle = input.query?.trim().toLowerCase() ?? "";
  let resolvedTaskIdFilter = input.taskId;
  if (resolvedTaskIdFilter) {
    if (isFullUuid(resolvedTaskIdFilter)) {
      resolvedTaskIdFilter = resolvedTaskIdFilter.trim().toLowerCase();
    } else if (isShortUuidPrefix(resolvedTaskIdFilter)) {
      const hit = await resolveTaskId(runtime.boards, resolvedTaskIdFilter, { includeDeleted: true }).catch(err => {
        if (err instanceof AdminError && err.code === "VALIDATION_ERROR") throw err;
        return null;
      });
      if (hit) resolvedTaskIdFilter = hit.item.id;
    }
  }

  if (input.entity === "projects") {
    const tax = await runtime.taxonomy.read().catch(() => ({ revision: 0, pools: [], filters: [] }));
    let pools = tax.pools;
    if (needle) pools = pools.filter(p => `${p.name} ${p.id}`.toLowerCase().includes(needle));
    return { entity: "projects", total: pools.length, items: pools.slice(0, input.limit) };
  }

  if (input.entity === "repos") {
    let repos = await runtime.loadRepos().catch(() => []);
    if (needle) repos = repos.filter(r => `${r.name} ${r.id} ${r.path}`.toLowerCase().includes(needle));
    return { entity: "repos", total: repos.length, items: repos.slice(0, input.limit) };
  }

  if (input.entity === "links") {
    let edges = await runtime.links.list();
    if (resolvedTaskIdFilter) {
      const taskId = resolvedTaskIdFilter;
      edges = edges.filter(edge => edge.fromId === taskId || edge.toId === taskId);
    }
    if (input.workspaceId) {
      const workspaceId = input.workspaceId;
      edges = edges.filter(edge => edge.fromId === workspaceId || edge.toId === workspaceId);
    }
    if (input.projectId) {
      const projectId = input.projectId;
      edges = edges.filter(edge => edge.fromId === projectId || edge.toId === projectId);
    }
    if (needle) {
      edges = edges.filter(edge => `${edge.relation} ${edge.fromId} ${edge.toId}`.toLowerCase().includes(needle));
    }
    return { entity: "links", total: edges.length, items: edges.slice(0, input.limit) };
  }

  if (input.entity === "shares") {
    let records = await listExportRecords({ root: reportRoot(runtime.env) }).catch(() => []);
    if (!input.includeArchived) records = records.filter(r => r.status === "serving");
    if (needle) records = records.filter(r => `${r.title} ${r.id} ${r.designSlug ?? ""}`.toLowerCase().includes(needle));
    records.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return { entity: "shares", total: records.length, items: records.slice(0, input.limit) };
  }

  if (input.entity === "spaces") {
    const titleCache = getDefaultWorkspaceTitleCache(runtime.env);
    const hasBulkLaunchRecords = typeof runtime.launches?.records === "function";
    const [file, live, linkIndex, cachedTitles, items, launchRes] = await Promise.all([
      runtime.spaces.read().catch(() => ({ version: 1 as const, entries: {}, log: [] })),
      runtime.loadWorkspaces().catch(() => []),
      runtime.links.snapshotIndex().catch(() => null),
      titleCache.snapshot().catch(() => new Map<string, string>()),
      allItems(runtime).catch(() => [] as BoardItem[]),
      hasBulkLaunchRecords
        ? runtime.launches!.records!().catch(() => null)
        : Promise.resolve(null),
    ]);
    const taskTitleById = new Map<string, string>();
    for (const item of items) {
      if (item.deletedAt === null && item.kind === "task") {
        taskTitleById.set(item.id, item.title);
      }
    }
    const storedByWs = new Map(Object.values(file.entries).map(entry => [entry.workspaceId, entry]));

    const extraSpaceIds = new Set<string>();
    if (linkIndex) {
      for (const wsId of linkIndex.projectBySpace.keys()) extraSpaceIds.add(wsId);
      for (const wsId of linkIndex.tasksBySpace.keys()) extraSpaceIds.add(wsId);
      for (const wsId of linkIndex.designsBySpace.keys()) extraSpaceIds.add(wsId);
    }
    if (runtime.extraWorkspaceIds) {
      try {
        for (const wsId of runtime.extraWorkspaceIds()) {
          if (wsId && wsId.trim()) extraSpaceIds.add(wsId.trim());
        }
      } catch { /* ignore */ }
    }
    if (ctx.workspaceId && ctx.workspaceId.trim()) {
      extraSpaceIds.add(ctx.workspaceId.trim());
    }

    // Pre-build `Map<workspaceId, Set<itemId>>` once in O(R) instead of 50-200 serial N+1 `taskIdsForWorkspace` queries.
    const launchTasksByWs = new Map<string, Set<string>>();
    if (launchRes && Array.isArray(launchRes.records)) {
      for (const record of launchRes.records) {
        if (!record.workspaceId || !record.itemId) continue;
        let set = launchTasksByWs.get(record.workspaceId);
        if (!set) {
          set = new Set();
          launchTasksByWs.set(record.workspaceId, set);
        }
        set.add(record.itemId);
      }
    } else if (runtime.launches) {
      const candidateWsIds = new Set<string>();
      for (const entry of Object.values(file.entries)) {
        if (entry.workspaceId) candidateWsIds.add(entry.workspaceId);
      }
      for (const ws of live) {
        if (ws.workspaceId) candidateWsIds.add(ws.workspaceId);
      }
      for (const wsId of extraSpaceIds) candidateWsIds.add(wsId);
      const wsList = [...candidateWsIds];
      if (wsList.length > 0) {
        if (typeof runtime.launches.taskIdsByWorkspaces === "function") {
          const batch = await runtime.launches.taskIdsByWorkspaces(wsList).catch(() => new Map<string, string[]>());
          for (const [wsId, tids] of batch.entries()) {
            if (tids.length > 0) launchTasksByWs.set(wsId, new Set(tids));
          }
        } else {
          const limit = pLimit(8);
          await Promise.all(
            wsList.map(wsId =>
              limit(async () => {
                const tids = await runtime.launches!.taskIdsForWorkspace(wsId).catch(() => []);
                if (tids.length > 0) launchTasksByWs.set(wsId, new Set(tids));
              }),
            ),
          );
        }
      }
    }

    const spaceTaskIdsOf = (wsId: string): string[] => {
      const fromLinks = linkIndex?.tasksBySpace.get(wsId) ?? [];
      const fromLaunches = launchTasksByWs.get(wsId);
      if (!fromLaunches || fromLaunches.size === 0) return fromLinks;
      return [...new Set([...fromLinks, ...fromLaunches])];
    };

    const resolveSpaceTitle = (
      wsId: string,
      wsName: string | null | undefined,
      storedTitle: string | null | undefined,
      taskIds: readonly string[],
      archived: boolean,
    ): string => {
      titleCache.remember(wsId, wsName, storedTitle);
      return resolveSpaceDisplayTitle({
        wsTitle: wsName,
        storedTitle,
        cachedTitle: cachedTitles.get(wsId),
        taskTitles: taskIds.map(id => taskTitleById.get(id)),
        archived,
        formatMultiTask: (first, count) => t("boot.spaceMultiTaskTitle", { title: first, count }) || `${first} (+${count - 1})`,
        untitledFallback: t("boot.spaceUntitled"),
        archivedFallback: t("boot.spaceArchivedUntitled"),
      });
    };

    const normalizeSpaceProjectId = (rawId: unknown): string | null => {
      const value = typeof rawId === "string" ? rawId.trim() : "";
      if (!value || value === INBOX_PROJECT_ID) return null;
      return value;
    };

    const byId = new Map<string, Record<string, unknown>>();
    const rejectedIds = new Set<string>();
    for (const entry of Object.values(file.entries)) {
      if (!input.includeArchived && entry.state === "archived") {
        rejectedIds.add(entry.workspaceId);
        continue;
      }
      const taskIds = spaceTaskIdsOf(entry.workspaceId);
      byId.set(entry.workspaceId, {
        workspaceId: entry.workspaceId,
        key: entry.key,
        title: resolveSpaceTitle(entry.workspaceId, null, entry.title, taskIds, entry.state === "archived"),
        projectId: normalizeSpaceProjectId(linkIndex?.projectBySpace.get(entry.workspaceId) ?? entry.poolId ?? entry.projectId),
        state: entry.state,
        taskIds,
        designIds: linkIndex?.designsBySpace.get(entry.workspaceId) ?? [],
        updatedAt: entry.updatedAt,
      });
    }
    for (const ws of live) {
      if (ws.status === "internal") {
        rejectedIds.add(ws.workspaceId);
        byId.delete(ws.workspaceId);
        continue;
      }
      if (ws.status === "archived" && !input.includeArchived) {
        rejectedIds.add(ws.workspaceId);
        byId.delete(ws.workspaceId);
        continue;
      }
      const existing = byId.get(ws.workspaceId);
      const stored = storedByWs.get(ws.workspaceId);
      const taskIds: string[] = Array.isArray(existing?.taskIds)
        ? (existing.taskIds as string[])
        : spaceTaskIdsOf(ws.workspaceId);
      const effectiveCwd = ws.cwd || (ctx.workspaceId === ws.workspaceId ? (ctx.cwd ?? "") : "");
      const status = ws.status ?? "active";
      const isArchived = status === "archived";
      byId.set(ws.workspaceId, {
        ...(existing ?? {}),
        workspaceId: ws.workspaceId,
        title: resolveSpaceTitle(ws.workspaceId, ws.name, stored?.title, taskIds, isArchived),
        projectId: normalizeSpaceProjectId(linkIndex?.projectBySpace.get(ws.workspaceId) ?? existing?.projectId ?? ws.projectId),
        ...(effectiveCwd ? { cwd: effectiveCwd, cwdDesignKey: keyFromDirectory(effectiveCwd) } : {}),
        ...(isArchived ? { state: "archived" } : {}),
        status,
        taskIds,
        designIds: linkIndex?.designsBySpace.get(ws.workspaceId) ?? [],
      });
    }
    // Aggregate Spaces known from linkIndex, extraWorkspaceIds, and current ctx.workspaceId so projectless Spaces never disappear,
    // while strictly honoring host-rejected (internal/archived) IDs so they can never be revived as active.
    for (const wsId of extraSpaceIds) {
      if (rejectedIds.has(wsId)) continue;
      const existing = byId.get(wsId);
      if (existing) {
        if (!existing.cwd && ctx.workspaceId === wsId && ctx.cwd) {
          existing.cwd = ctx.cwd;
          existing.cwdDesignKey = keyFromDirectory(ctx.cwd);
        }
        continue;
      }
      const storedEntry = storedByWs.get(wsId);
      const archivedEntry = storedEntry?.state === "archived" ? storedEntry : undefined;
      if (archivedEntry && !input.includeArchived) continue;
      const wsCwd = ctx.workspaceId === wsId && ctx.cwd ? ctx.cwd : null;
      const taskIds = spaceTaskIdsOf(wsId);
      byId.set(wsId, {
        workspaceId: wsId,
        title: resolveSpaceTitle(wsId, null, archivedEntry?.title, taskIds, Boolean(archivedEntry)),
        projectId: normalizeSpaceProjectId(linkIndex?.projectBySpace.get(wsId)),
        ...(wsCwd ? { cwd: wsCwd, cwdDesignKey: keyFromDirectory(wsCwd) } : {}),
        status: archivedEntry ? "archived" : "active",
        taskIds,
        designIds: linkIndex?.designsBySpace.get(wsId) ?? [],
      });
    }
    let rows = [...byId.values()];
    if (input.workspaceId) rows = rows.filter(r => r.workspaceId === input.workspaceId);
    if (input.projectId) {
      rows = input.projectId === "unassigned"
        ? rows.filter(r => !r.projectId || r.projectId === INBOX_PROJECT_ID)
        : rows.filter(r => r.projectId === input.projectId);
    }
    if (resolvedTaskIdFilter) rows = rows.filter(r => Array.isArray(r.taskIds) && r.taskIds.includes(resolvedTaskIdFilter));
    if (needle) rows = rows.filter(r => JSON.stringify(r).toLowerCase().includes(needle));
    return { entity: "spaces", total: rows.length, items: rows.slice(0, input.limit) };
  }

  if (input.entity === "designs" || input.entity === "reports") {
    let designs = await listEnrichedDesigns(runtime);
    if (!input.includeArchived) designs = designs.filter(d => !d.archived);
    if (input.projectId) {
      designs = input.projectId === "unassigned"
        ? designs.filter(d => !d.projectId)
        : designs.filter(d => d.projectId === input.projectId);
    }
    if (input.lifecycleState) designs = designs.filter(d => d.lifecycleState === input.lifecycleState);
    if (input.archetype) designs = designs.filter(d => d.archetype === input.archetype);
    if (resolvedTaskIdFilter) designs = designs.filter(d => d.taskIds.includes(resolvedTaskIdFilter!));
    if (input.workspaceId) designs = designs.filter(d => d.workspaceIds.includes(input.workspaceId!));
    if (input.unlinkedOnly) designs = designs.filter(d => d.taskIds.length === 0);
    if (needle) {
      designs = designs.filter(d => `${d.title} ${d.slug} ${d.designId} ${d.summary ?? ""} ${d.projectName ?? ""}`.toLowerCase().includes(needle));
    }
    if (input.entity === "reports") {
      const allReports: Array<Record<string, unknown>> = [];
      for (const d of designs) {
        const reports = getEnrichedDesignReports(d)
          ?? (await readDesignState(d.directory).then(state => state.reports, () => []));
        for (const report of reports) {
          allReports.push({ ...report, designId: d.designId, designTitle: d.title, projectId: d.projectId });
        }
      }
      return { entity: "reports", total: allReports.length, items: allReports.slice(0, input.limit) };
    }
    return { entity: "designs", total: designs.length, items: designs.slice(0, input.limit) };
  }

  if (input.entity === "prompts") {
    const file = await runtime.prompts.read({ includeDeleted: Boolean(input.includeTrash) });
    let rows = file.prompts.filter(item => (input.includeTrash ? item.deletedAt !== null : item.deletedAt === null));
    if (needle) {
      rows = rows.filter(item => `${item.title} ${item.body} ${(item.tags ?? []).join(" ")}`.toLowerCase().includes(needle));
    }
    rows.sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt.localeCompare(a.updatedAt));
    const projected = rows.slice(0, input.limit).map(item => ({
      id: item.id,
      kind: "prompt" as const,
      title: item.title,
      body: item.body,
      pinned: item.pinned,
      projectId: null,
      tags: item.tags ?? [],
      revision: item.revision,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
      deletedAt: item.deletedAt,
    }));
    return { entity: "prompts", total: rows.length, items: projected };
  }

  // tasks | ideas (unified WorkNode model: ideas are WorkNodes with status === "inbox", plus legacy kind === "idea")
  const isIdeasQuery = input.entity === "ideas";
  const [all, linkIndex] = await Promise.all([
    allItems(runtime),
    runtime.links.snapshotIndex().catch(() => null),
  ]);
  let rows = isIdeasQuery
    ? all.filter(isInboxIdeaNode)
    : all.filter(item => item.kind === "task");
  rows = rows.filter(item => (input.includeTrash ? item.deletedAt !== null : item.deletedAt === null));
  if (!isIdeasQuery) {
    if (input.status) rows = rows.filter(item => item.status === input.status);
    else if (!input.includeDone && !input.includeTrash) rows = rows.filter(item => item.status !== "done");
    if (input.workType) rows = rows.filter(item => (item.workType ?? "requirement") === input.workType);
  }
  if (input.projectId) {
    rows = input.projectId === "unassigned"
      ? rows.filter(item => (!item.poolId || item.poolId === INBOX_PROJECT_ID) && item.projectId === INBOX_PROJECT_ID)
      : rows.filter(item => (item.poolId ?? item.projectId) === input.projectId);
  }
  if (input.workspaceId && !isIdeasQuery) {
    const wsTasks = new Set(await unifiedSpaceTaskIds(runtime, linkIndex, input.workspaceId));
    rows = rows.filter(item => wsTasks.has(item.id));
  }
  if (needle) {
    rows = rows.filter(item => `${item.title} ${item.body} ${(item.tags ?? []).join(" ")}`.toLowerCase().includes(needle));
  }
  rows.sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt.localeCompare(a.updatedAt));
  const projected = rows.slice(0, input.limit).map(item => ({
    id: item.id,
    kind: item.kind,
    parentId: item.parentId ?? null,
    title: item.title,
    status: item.status,
    workType: item.kind === "task" ? (item.workType ?? "requirement") : undefined,
    priority: item.priority,
    pinned: item.pinned,
    projectId: (item.poolId && item.poolId !== INBOX_PROJECT_ID ? item.poolId : null)
      ?? (item.projectId === INBOX_PROJECT_ID ? null : item.projectId),
    repoId: item.repoId ?? null,
    due: item.due ?? null,
    tags: item.tags ?? [],
    revision: item.revision,
    ...(item.autoSummary ? { autoSummary: item.autoSummary } : {}),
    ...(item.snapshot ? { snapshot: item.snapshot } : {}),
    ...(item.lastActor ? { lastActor: item.lastActor } : {}),
    ...(item.kind === "task" ? { designIds: (linkIndex?.designsByTask.get(item.id) ?? []).map(d => d.designId) } : {}),
    updatedAt: item.updatedAt,
  }));
  return { entity: input.entity, total: rows.length, items: projected };
}
