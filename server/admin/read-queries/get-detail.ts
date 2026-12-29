import { pmGetInputSchema, type PmGetInput } from "../../../shared/admin-contract";
import { effectiveDesignArchetype } from "../../../shared/canvas/design";
import { resolvePoolDisplayName, resolveSpaceDisplayTitle } from "../../../shared/display-labels";
import { parseDesignRef } from "../../../shared/links";
import { INBOX_PROJECT_ID, type BoardItem } from "../../../shared/schema";
import { t } from "../../../shared/text";
import {
  ancestorChain,
  buildWorkTree,
  flattenWorkTree,
  indexWorkTreeRollups,
} from "../../../shared/tree";
import { computeDesignDiffForDir } from "../../canvas/baseline-diff";
import { keyFromDirectory } from "../../canvas/paths";
import * as canvasStore from "../../canvas/store";
import {
  listRevisionSnapshots,
  readDesignMeta,
  readDesignState,
  type DesignMeta,
} from "../../design-library";
import { readDesignComments } from "../../report";
import { getDefaultWorkspaceTitleCache } from "../../workspace-titles";
import {
  AdminError,
  allItems,
  EMPTY_ROLLUP,
  isInboxIdeaNode,
  listEnrichedDesigns,
  resolveDesign,
  resolvePromptId,
  resolveTaskId,
  unifiedSpaceTaskIds,
  type AdminContext,
  type AdminRuntime,
  type EnrichedDesignRecord,
} from "./helpers";
import { query } from "./query";

export async function get(runtime: AdminRuntime, raw: PmGetInput, ctx: AdminContext = {}) {
  const input = pmGetInputSchema.parse(raw);
  const include = new Set(input.include ?? ["links", "manifest", "workflow", "comments", "reports"]);

  if (input.entity === "project") {
    const tax = await runtime.taxonomy.read().catch(() => ({ revision: 0, pools: [], filters: [] }));
    const pool = tax.pools.find(p => p.id === input.id);
    if (!pool) throw new AdminError("NOT_FOUND", `Project not found: ${input.id}`);
    const [tasks, designs] = await Promise.all([
      query(runtime, { entity: "tasks", projectId: pool.id, includeDone: false, limit: 100 }),
      query(runtime, { entity: "designs", projectId: pool.id, limit: 100 }),
    ]);
    return { project: pool, activeTasks: tasks.items, designs: designs.items };
  }

  if (input.entity === "space") {
    const [file, live, linkIndex, tax] = await Promise.all([
      runtime.spaces.read().catch(() => ({ version: 1 as const, entries: {}, log: [] })),
      runtime.loadWorkspaces().catch(() => []),
      runtime.links.snapshotIndex().catch(() => null),
      runtime.taxonomy.read().catch(() => ({ revision: 0, pools: [], filters: [] })),
    ]);
    const stored = Object.values(file.entries).find(e => e.workspaceId === input.id || e.key === input.id);
    const ws = live.find(w => w.workspaceId === input.id);
    if (ws?.status === "internal") {
      throw new AdminError("NOT_FOUND", `Space not found: ${input.id}`);
    }
    const workspaceId = ws?.workspaceId ?? stored?.workspaceId ?? input.id;
    const isCurrentCtxSpace = Boolean(ctx.workspaceId && (ctx.workspaceId === input.id || ctx.workspaceId === workspaceId));
    let isExtraKnownSpace = false;
    if (runtime.extraWorkspaceIds) {
      try {
        for (const id of runtime.extraWorkspaceIds()) {
          if (id === input.id || id === workspaceId) {
            isExtraKnownSpace = true;
            break;
          }
        }
      } catch { /* ignore */ }
    }
    const unifiedTaskIds = await unifiedSpaceTaskIds(runtime, linkIndex, workspaceId);
    const hasSpaceLinks = Boolean(
      unifiedTaskIds.length > 0
      || (linkIndex && (
        (linkIndex.designsBySpace.get(workspaceId)?.length ?? 0) > 0
        || linkIndex.projectBySpace.has(workspaceId)
      )),
    );
    if (!stored && !ws && !hasSpaceLinks && !isCurrentCtxSpace && !isExtraKnownSpace) {
      throw new AdminError("NOT_FOUND", `Space not found: ${input.id}`);
    }
    const effectiveCwd = (ws?.cwd || null) ?? (isCurrentCtxSpace ? (ctx.cwd ?? null) : null);
    const cwdDesignKey = effectiveCwd ? keyFromDirectory(effectiveCwd) : null;
    const taskIdSet = new Set(unifiedTaskIds);

    let spaceTasks: BoardItem[];
    if (taskIdSet.size === 0) {
      spaceTasks = [];
    } else if (typeof runtime.boards.getItemsByIds === "function") {
      const fetched = await runtime.boards.getItemsByIds(taskIdSet, { includeDeleted: false }).catch(() => new Map());
      spaceTasks = [...fetched.values()]
        .map(entry => entry.item)
        .filter((item: BoardItem) => item.deletedAt === null && item.kind === "task");
    } else {
      const fallbackItems = await allItems(runtime);
      spaceTasks = fallbackItems.filter(item => item.deletedAt === null && item.kind === "task" && taskIdSet.has(item.id));
    }

    const designIds = new Set(linkIndex?.designsBySpace.get(workspaceId) ?? []);
    for (const task of spaceTasks) {
      for (const d of linkIndex?.designsByTask.get(task.id) ?? []) designIds.add(d.designId);
    }
    const candidateDesignKeys = new Set<string>();
    for (const ref of designIds) {
      const parsed = parseDesignRef(ref);
      if (parsed) candidateDesignKeys.add(parsed.key);
    }
    if (cwdDesignKey) candidateDesignKeys.add(cwdDesignKey);

    const enrichedDesigns = candidateDesignKeys.size > 0
      ? await listEnrichedDesigns(runtime, {
          keys: [...candidateDesignKeys],
          items: spaceTasks,
          taxonomy: tax,
          linkIndex,
        }).catch(() => [] as EnrichedDesignRecord[])
      : ([] as EnrichedDesignRecord[]);
    if (cwdDesignKey) {
      for (const d of enrichedDesigns) {
        if (d.key === cwdDesignKey) designIds.add(d.designId);
      }
    }
    const taskTreeNodes = flattenWorkTree(buildWorkTree(spaceTasks));
    const tasks = taskTreeNodes.map(node => ({
      id: node.item.id,
      parentId: node.item.parentId ?? null,
      depth: node.depth,
      title: node.item.title,
      status: node.item.status,
      workType: node.item.workType ?? "requirement",
      priority: node.item.priority,
      projectId: (node.item.poolId && node.item.poolId !== INBOX_PROJECT_ID ? node.item.poolId : null)
        ?? (node.item.projectId === INBOX_PROJECT_ID ? null : node.item.projectId),
      revision: node.item.revision,
      ...(node.item.autoSummary ? { autoSummary: node.item.autoSummary } : {}),
      ...(node.item.snapshot ? { snapshot: node.item.snapshot } : {}),
      ...(node.item.lastActor ? { lastActor: node.item.lastActor } : {}),
      rollup: node.rollup,
      designIds: (linkIndex?.designsByTask.get(node.item.id) ?? []).map(d => d.designId),
      updatedAt: node.item.updatedAt,
    }));
    const designs = enrichedDesigns
      .filter(d => !d.archived && designIds.has(d.designId))
      .map(d => ({
        designId: d.designId,
        key: d.key,
        slug: d.slug,
        title: d.title,
        archetype: d.archetype,
        lifecycleState: d.lifecycleState,
        activeBaseline: d.activeBaseline,
        workingVersion: d.workingVersion,
        openDecisions: d.openDecisions,
        openComments: d.openComments,
        taskIds: d.taskIds,
      }));
    const poolNames = new Map(tax.pools.map(p => [p.id, p.name]));
    const projectId = linkIndex?.projectBySpace.get(workspaceId) ?? stored?.poolId ?? stored?.projectId ?? null;
    const projectName = resolvePoolDisplayName(projectId, { lookup: poolNames, fallback: null });
    const state = ws?.status === "archived" ? "archived" : (stored?.state ?? ws?.status ?? "active");
    const titleCache = getDefaultWorkspaceTitleCache(runtime.env);
    const cachedTitle = await titleCache.get(workspaceId).catch(() => null);
    titleCache.remember(workspaceId, ws?.name, stored?.title);
    const title = resolveSpaceDisplayTitle({
      wsTitle: ws?.name,
      storedTitle: stored?.title,
      cachedTitle,
      taskTitles: spaceTasks.map(task => task.title),
      archived: state === "archived",
      formatMultiTask: (first, count) => t("boot.spaceMultiTaskTitle", { title: first, count }) || `${first} (+${count - 1})`,
      untitledFallback: t("boot.spaceUntitled"),
      archivedFallback: t("boot.spaceArchivedUntitled"),
    });
    const links = include.has("links")
      ? await runtime.links.list().then(edges => edges.filter(e => e.fromId === workspaceId || e.toId === workspaceId)).catch(() => [])
      : undefined;
    return {
      workspaceId,
      title,
      projectId,
      projectName,
      state,
      cwd: effectiveCwd,
      cwdDesignKey,
      taskIds: [...taskIdSet],
      tasks,
      designIds: [...designIds],
      designs,
      ...(links !== undefined ? { links } : {}),
    };
  }

  if (input.entity === "design") {
    const resolved = await resolveDesign(runtime, input.id, ctx);
    const wantDiff = include.has("diff") || input.diffFrom !== undefined || input.diffTo !== undefined;
    const [manifestRead, state, comments, tweaks, linkIndex, meta, revisions] = await Promise.all([
      canvasStore.readManifest(resolved.dir, resolved.slug, resolved.key, runtime.env),
      readDesignState(resolved.dir),
      readDesignComments(resolved.dir).catch(() => []),
      canvasStore.readTweakValues(resolved.dir, resolved.slug, resolved.key, runtime.env).catch(() => ({})),
      runtime.links.snapshotIndex().catch(() => null),
      readDesignMeta(runtime.env).catch((): Record<string, DesignMeta> => ({})),
      wantDiff ? listRevisionSnapshots(resolved.dir).catch(() => []) : Promise.resolve([]),
    ]);
    const manifest = manifestRead.manifest;
    const openComments = comments.filter(c => c.status !== "resolved");
    const entryMeta = meta[resolved.designId];
    const folderNoteId = /^note-(.+)$/.exec(resolved.key)?.[1];
    const linkedTasks = linkIndex?.tasksByDesign.get(resolved.designId) ?? [];
    const taskIds = [...new Set([...linkedTasks.map(t => t.taskId), ...(entryMeta?.noteId ? [entryMeta.noteId] : folderNoteId ? [folderNoteId] : [])])];
    const diff = wantDiff
      ? await computeDesignDiffForDir(resolved.dir, {
          activeBaseline: state.workflow.activeBaseline,
          availableBaselines: state.workflow.baselines.map(b => b.version),
          availableRevisions: revisions.map(r => r.id),
          ...(input.diffFrom !== undefined ? { diffFrom: input.diffFrom } : {}),
          ...(input.diffTo !== undefined ? { diffTo: input.diffTo } : {}),
          includeGateDelta: true,
        })
      : undefined;
    return {
      designId: resolved.designId,
      key: resolved.key,
      slug: resolved.slug,
      directory: resolved.dir,
      archetype: effectiveDesignArchetype(manifest),
      archived: Boolean(entryMeta?.archived),
      ...(include.has("manifest") ? { manifest } : {}),
      ...(include.has("workflow") ? { workflow: state.workflow } : {}),
      ...(include.has("comments") ? { comments: include.has("resolvedComments") ? comments : openComments } : {}),
      ...(include.has("reports") ? { reports: state.reports } : {}),
      ...(include.has("tweaks") ? { tweakValues: tweaks } : {}),
      ...(diff !== undefined ? { diff } : {}),
      ...(include.has("links") ? {
        links: {
          projectId: linkIndex?.projectByDesign.get(resolved.designId) ?? entryMeta?.poolId ?? null,
          taskIds,
          workspaceIds: linkIndex?.spacesByDesign.get(resolved.designId) ?? [],
        },
      } : {}),
    };
  }

  if (input.entity === "prompt") {
    const prompt = await resolvePromptId(runtime.prompts, input.id, { includeDeleted: false });
    return {
      ...prompt,
      kind: "prompt" as const,
      projectId: null,
      ...(include.has("links") ? { links: {} } : {}),
    };
  }

  // task | idea
  const { item } = await resolveTaskId(runtime.boards, input.id, { includeDeleted: true });
  const matchesEntity = input.entity === "task" ? item.kind === "task" : isInboxIdeaNode(item);
  if (!matchesEntity) throw new AdminError("NOT_FOUND", `${input.entity} not found: ${input.id}`);

  const loadTaskHierarchy = async () => {
    if (typeof runtime.boards.getDescendants === "function" && typeof runtime.boards.getItem === "function") {
      const [rawDescendants, ancestors] = await Promise.all([
        runtime.boards.getDescendants(item.id).catch(() => [] as BoardItem[]),
        (async () => {
          if (item.deletedAt !== null) return [] as BoardItem[];
          const chain: BoardItem[] = [];
          const visited = new Set<string>([item.id]);
          let cursor = item.parentId ?? null;
          while (cursor && !visited.has(cursor) && chain.length < 64) {
            visited.add(cursor);
            const hit = await runtime.boards.getItem(cursor).catch(() => null);
            if (!hit || hit.item.deletedAt !== null || hit.item.kind !== "task") break;
            chain.unshift(hit.item);
            cursor = hit.item.parentId ?? null;
          }
          return chain;
        })(),
      ]);
      const descendantTasks = rawDescendants.filter(candidate => candidate.deletedAt === null && candidate.kind === "task");
      const rollup = item.deletedAt === null
        ? (indexWorkTreeRollups([item, ...descendantTasks]).get(item.id) ?? EMPTY_ROLLUP)
        : EMPTY_ROLLUP;
      return {
        ancestors: ancestors.map(a => ({
          id: a.id,
          parentId: a.parentId ?? null,
          title: a.title,
          status: a.status,
        })),
        children: descendantTasks
          .filter(c => c.parentId === item.id)
          .map(c => ({
            id: c.id,
            parentId: c.parentId ?? null,
            title: c.title,
            status: c.status,
            workType: c.workType ?? "requirement",
            priority: c.priority,
            revision: c.revision,
            ...(c.autoSummary ? { autoSummary: c.autoSummary } : {}),
          })),
        rollup,
      };
    }
    const activeTasks = (await allItems(runtime)).filter(candidate => candidate.deletedAt === null && candidate.kind === "task");
    return {
      ancestors: ancestorChain(activeTasks, item.id).map(a => ({
        id: a.id,
        parentId: a.parentId ?? null,
        title: a.title,
        status: a.status,
      })),
      children: activeTasks
        .filter(c => c.parentId === item.id)
        .map(c => ({
          id: c.id,
          parentId: c.parentId ?? null,
          title: c.title,
          status: c.status,
          workType: c.workType ?? "requirement",
          priority: c.priority,
          revision: c.revision,
          ...(c.autoSummary ? { autoSummary: c.autoSummary } : {}),
        })),
      rollup: indexWorkTreeRollups(activeTasks).get(item.id) ?? EMPTY_ROLLUP,
    };
  };

  const [linkIndex, history, hierarchy] = await Promise.all([
    runtime.links.snapshotIndex().catch(() => null),
    include.has("history") ? runtime.boards.readHistory(item.projectId, item.id).catch(() => null) : Promise.resolve(null),
    input.entity === "task" ? loadTaskHierarchy() : Promise.resolve(undefined),
  ]);

  return {
    ...item,
    parentId: item.parentId ?? null,
    ...(hierarchy ?? {}),
    ...(include.has("links") ? {
      links: input.entity === "task"
        ? {
          designIds: (linkIndex?.designsByTask.get(item.id) ?? []).map(d => d.designId),
          workspaceIds: linkIndex?.spacesByTask.get(item.id) ?? [],
          originIdeaIds: linkIndex?.originsByTarget.get(`task:${item.id}`) ?? [],
        }
        : {
          promotedTo: linkIndex?.targetsByIdea.get(item.id) ?? [],
          designIds: (linkIndex?.designsByTask.get(item.id) ?? []).map(d => d.designId),
        },
    } : {}),
    ...(history ? { history: history.versions } : {}),
  };
}
