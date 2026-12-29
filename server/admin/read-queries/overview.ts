import { pmOverviewInputSchema, type PmOverviewInput } from "../../../shared/admin-contract";
import { resolvePoolDisplayName } from "../../../shared/display-labels";
import { parseDesignRef } from "../../../shared/links";
import { INBOX_PROJECT_ID, type BoardItem } from "../../../shared/schema";
import { keyFromDirectory } from "../../canvas/paths";
import { readDesignMeta, type DesignMeta } from "../../design-library";
import { buildLinkIndex, type LinkSnapshotIndex } from "../../links";
import { listExportRecords, reportRoot } from "../../report";
import {
  allItems,
  isInboxIdeaNode,
  listEnrichedDesigns,
  unifiedSpaceTaskIds,
  type AdminContext,
  type AdminRuntime,
  type EnrichedDesignRecord,
} from "./helpers";

const EMPTY_INDEX: LinkSnapshotIndex = buildLinkIndex({ version: 1 as const, revision: 0, edges: [], updatedAt: "" });

export async function overview(runtime: AdminRuntime, raw: PmOverviewInput = {}, ctx: AdminContext = {}) {
  const input = pmOverviewInputSchema.parse(raw);
  const workspaceId = input.workspaceId ?? ctx.workspaceId ?? null;
  const include = new Set(input.include ?? (input.scope === "all"
    ? ["currentSpace", "projects", "boardSummary", "designs", "ideas", "prompts", "shares"]
    : ["currentSpace", "projects", "boardSummary", "designs"]));

  const needAllItems = include.has("projects") || include.has("boardSummary") || include.has("ideas") || include.has("designs");
  const needPrompts = include.has("boardSummary") || include.has("prompts");
  const needTaxonomy = include.has("currentSpace") || include.has("projects") || include.has("designs") || include.has("boardSummary");
  const needLinks = include.has("currentSpace") || include.has("projects") || include.has("boardSummary") || include.has("designs");
  const needAllDesigns = include.has("projects") || include.has("boardSummary") || include.has("designs");
  const needShares = include.has("shares");

  const [items, promptsFile, tax, index, exportsList] = await Promise.all([
    needAllItems ? allItems(runtime) : Promise.resolve([] as BoardItem[]),
    needPrompts
      ? runtime.prompts.read().catch(() => ({ version: 1 as const, revision: 0, prompts: [] }))
      : Promise.resolve({ version: 1 as const, revision: 0, prompts: [] }),
    needTaxonomy
      ? runtime.taxonomy.read().catch(() => ({ revision: 0, pools: [], filters: [] }))
      : Promise.resolve({ revision: 0, pools: [], filters: [] }),
    needLinks
      ? runtime.links.snapshotIndex().catch(() => EMPTY_INDEX)
      : Promise.resolve(EMPTY_INDEX),
    needShares
      ? listExportRecords({ root: reportRoot(runtime.env) }).catch(() => [])
      : Promise.resolve([]),
  ]);

  const designs = needAllDesigns
    ? await listEnrichedDesigns(runtime, { items, taxonomy: tax, linkIndex: index })
    : ([] as EnrichedDesignRecord[]);
  const activeItems = items.filter(item => item.deletedAt === null);
  const tasks = activeItems.filter(item => item.kind === "task");
  const ideas = activeItems.filter(isInboxIdeaNode);
  const prompts = promptsFile.prompts.filter(p => p.deletedAt === null);
  const activeDesigns = designs.filter(d => !d.archived);

  const out: Record<string, unknown> = {
    scope: input.scope,
    timestamp: new Date(runtime.now()).toISOString(),
  };

  if (include.has("currentSpace")) {
    const cwdKey = ctx.cwd ? keyFromDirectory(ctx.cwd) : null;
    const spaceTaskIds = workspaceId ? await unifiedSpaceTaskIds(runtime, index, workspaceId) : [];
    const spaceTaskSet = new Set(spaceTaskIds);
    const spaceDesignIds = new Set(workspaceId ? (index.designsBySpace.get(workspaceId) ?? []) : []);

    let spaceTasks: BoardItem[];
    if (needAllItems) {
      spaceTasks = tasks.filter(t => spaceTaskSet.has(t.id));
    } else if (spaceTaskSet.size === 0) {
      spaceTasks = [];
    } else if (typeof runtime.boards.getItemsByIds === "function") {
      const fetched = await runtime.boards.getItemsByIds(spaceTaskSet, { includeDeleted: false }).catch(() => new Map());
      spaceTasks = [...fetched.values()]
        .map(entry => entry.item)
        .filter((t: BoardItem) => t.deletedAt === null && t.kind === "task");
    } else {
      const fallbackAll = await allItems(runtime);
      spaceTasks = fallbackAll.filter(t => t.deletedAt === null && t.kind === "task" && spaceTaskSet.has(t.id));
    }

    let spaceDesigns: EnrichedDesignRecord[];
    if (needAllDesigns) {
      spaceDesigns = activeDesigns.filter(d =>
        spaceDesignIds.has(d.designId)
        || (cwdKey && d.key === cwdKey)
        || d.taskIds.some(tid => spaceTaskSet.has(tid)),
      );
    } else {
      const candidateKeys = new Set<string>();
      for (const ref of spaceDesignIds) {
        const parsed = parseDesignRef(ref);
        if (parsed) candidateKeys.add(parsed.key);
      }
      if (cwdKey) candidateKeys.add(cwdKey);
      for (const tid of spaceTaskIds) {
        candidateKeys.add(`note-${tid}`);
        for (const dl of index.designsByTask.get(tid) ?? []) {
          const parsed = parseDesignRef(dl.designId);
          if (parsed) candidateKeys.add(parsed.key);
        }
      }
      if (spaceTaskSet.size > 0) {
        const meta = await readDesignMeta(runtime.env).catch((): Record<string, DesignMeta> => ({}));
        for (const [metaKey, entry] of Object.entries(meta)) {
          if (entry.noteId && spaceTaskSet.has(entry.noteId)) {
            const key = metaKey.split("/")[0];
            if (key) candidateKeys.add(key);
          }
        }
      }
      const scoped = candidateKeys.size > 0
        ? await listEnrichedDesigns(runtime, { keys: [...candidateKeys], items: spaceTasks, taxonomy: tax, linkIndex: index })
        : [];
      spaceDesigns = scoped.filter(d =>
        !d.archived && (
          spaceDesignIds.has(d.designId)
          || (cwdKey && d.key === cwdKey)
          || d.taskIds.some(tid => spaceTaskSet.has(tid))
        ),
      );
    }

    const poolNames = new Map(tax.pools.map(p => [p.id, p.name]));
    const spacePoolId = workspaceId ? (index.projectBySpace.get(workspaceId) ?? null) : null;
    const spacePoolName = resolvePoolDisplayName(spacePoolId, { lookup: poolNames, fallback: null });
    out.currentSpace = {
      workspaceId,
      projectId: spacePoolId,
      projectName: spacePoolName,
      cwdDesignKey: cwdKey,
      linkedTasks: spaceTasks.map(t => ({
        id: t.id,
        parentId: t.parentId ?? null,
        title: t.title,
        status: t.status,
        workType: t.workType ?? "requirement",
        projectId: t.poolId ?? t.projectId,
        revision: t.revision,
        ...(t.autoSummary ? { autoSummary: t.autoSummary } : {}),
        ...(t.lastActor ? { lastActor: t.lastActor } : {}),
        ...(t.origin ? { origin: t.origin } : {}),
        ...(t.lockedFields?.length ? { lockedFields: t.lockedFields } : {}),
        ...(t.snapshot ? { snapshot: t.snapshot } : {}),
      })),
      linkedDesigns: spaceDesigns.map(d => ({
        designId: d.designId, title: d.title, archetype: d.archetype, lifecycleState: d.lifecycleState,
        openDecisions: d.openDecisions, openComments: d.openComments,
      })),
    };
  }

  if (include.has("projects")) {
    const taskCountsByPool = new Map<string, { inbox: number; todo: number; doing: number; done: number }>();
    for (const task of tasks) {
      const pid = task.poolId ?? task.projectId;
      let counts = taskCountsByPool.get(pid);
      if (!counts) {
        counts = { inbox: 0, todo: 0, doing: 0, done: 0 };
        taskCountsByPool.set(pid, counts);
      }
      if (task.status === "inbox") counts.inbox += 1;
      else if (task.status === "todo") counts.todo += 1;
      else if (task.status === "doing") counts.doing += 1;
      else if (task.status === "done") counts.done += 1;
    }
    const designCountByPool = new Map<string, number>();
    for (const d of activeDesigns) {
      if (d.projectId) designCountByPool.set(d.projectId, (designCountByPool.get(d.projectId) ?? 0) + 1);
    }
    out.projects = tax.pools.map(pool => {
      const counts = taskCountsByPool.get(pool.id);
      return {
        id: pool.id,
        name: pool.name,
        color: pool.color,
        repoIds: pool.repoIds,
        counts: {
          inbox: counts?.inbox ?? 0,
          todo: counts?.todo ?? 0,
          doing: counts?.doing ?? 0,
          done: counts?.done ?? 0,
          designs: designCountByPool.get(pool.id) ?? 0,
        },
      };
    });
  }

  if (include.has("boardSummary")) {
    let inbox = 0, todo = 0, doing = 0, done = 0, highPriorityActive = 0;
    for (const t of tasks) {
      if (t.status === "inbox") inbox += 1;
      else if (t.status === "todo") todo += 1;
      else if (t.status === "doing") doing += 1;
      else if (t.status === "done") done += 1;
      if (t.status !== "done" && t.priority === "high") highPriorityActive += 1;
    }
    let drafting = 0, in_review = 0, approved = 0, implementing = 0, delivered = 0, revising = 0, unlinked = 0;
    for (const d of activeDesigns) {
      if (d.lifecycleState === "drafting") drafting += 1;
      else if (d.lifecycleState === "in_review") in_review += 1;
      else if (d.lifecycleState === "approved") approved += 1;
      else if (d.lifecycleState === "implementing") implementing += 1;
      else if (d.lifecycleState === "delivered") delivered += 1;
      else if (d.lifecycleState === "revising") revising += 1;
      if (d.taskIds.length === 0) unlinked += 1;
    }
    out.boardSummary = {
      tasks: { inbox, todo, doing, done, highPriorityActive },
      ideas: ideas.length,
      prompts: prompts.length,
      designs: {
        total: activeDesigns.length,
        drafting,
        in_review,
        approved,
        implementing,
        delivered,
        revising,
        unlinked,
      },
    };
  }

  if (include.has("designs")) {
    const cap = input.scope === "all" ? 50 : 12;
    out.designs = activeDesigns.slice(0, cap).map(d => ({
      designId: d.designId,
      title: d.title,
      archetype: d.archetype,
      projectId: d.projectId,
      projectName: d.projectName,
      taskIds: d.taskIds,
      workspaceIds: d.workspaceIds,
      lifecycleState: d.lifecycleState,
      activeBaseline: d.activeBaseline,
      openDecisions: d.openDecisions,
      openComments: d.openComments,
      updatedAt: d.updatedAt,
    }));
  }

  if (include.has("ideas")) {
    out.ideas = ideas.slice(0, 20).map(i => ({
      id: i.id,
      title: i.title,
      projectId: i.poolId && i.poolId !== INBOX_PROJECT_ID ? i.poolId : null,
      updatedAt: i.updatedAt,
    }));
  }

  if (include.has("prompts")) {
    out.prompts = prompts.slice(0, 20).map(p => ({ id: p.id, title: p.title, tags: p.tags ?? [], pinned: p.pinned, updatedAt: p.updatedAt }));
  }

  if (include.has("shares")) {
    out.shares = exportsList.filter(e => e.status === "serving").map(e => ({ id: e.id, title: e.title, url: e.url, scope: e.scope, designKey: e.designKey, designSlug: e.designSlug }));
  }

  return out;
}
