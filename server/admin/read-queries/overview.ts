import { pmOverviewInputSchema, type PmOverviewInput } from "../../../shared/admin-contract";
import { effectiveItemPoolId } from "../../../shared/display-labels";
import { INBOX_PROJECT_ID, type BoardItem } from "../../../shared/schema";
import { keyFromDirectory } from "../../canvas/paths";
import { buildLinkIndex, type LinkSnapshotIndex } from "../../links";
import { spaceContextProjection } from "../../projections/space-context-projection";
import { listExportRecords, reportRoot } from "../../report";
import {
  allItems,
  designsRoot,
  isInboxIdeaNode,
  listEnrichedDesigns,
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
    if (workspaceId) {
      const spaceCtx = await spaceContextProjection.loadSpaceContext({
        workspaceId,
        cwd: ctx.cwd ?? null,
        boards: runtime.boards,
        linkIndex: index,
        prefetchedTaxonomy: tax,
        launches: runtime.launches,
        ...(needAllItems ? { prefetchedItems: tasks } : {}),
        includeTaskAncestors: false,
        includeArchivedDesigns: false,
        env: runtime.env,
        root: designsRoot(runtime),
      });
      out.currentSpace = {
        workspaceId,
        projectId: spaceCtx.projectId,
        projectName: spaceCtx.projectName,
        cwdDesignKey: spaceCtx.cwdDesignKey,
        linkedTasks: spaceCtx.tasks.map(t => ({
          id: t.id,
          parentId: t.parentId ?? null,
          title: t.title,
          status: t.status,
          workType: t.workType ?? "requirement",
          projectId: effectiveItemPoolId(t),
          revision: t.revision,
          ...(t.autoSummary ? { autoSummary: t.autoSummary } : {}),
          ...(t.lastActor ? { lastActor: t.lastActor } : {}),
          ...(t.origin ? { origin: t.origin } : {}),
          ...(t.lockedFields?.length ? { lockedFields: t.lockedFields } : {}),
          ...(t.snapshot ? { snapshot: t.snapshot } : {}),
        })),
        linkedDesigns: spaceCtx.designs.map(d => ({
          designId: d.designId,
          title: d.title,
          archetype: d.archetype,
          lifecycleState: d.lifecycleState,
          openDecisions: d.openDecisions,
          openComments: d.openComments,
        })),
      };
    } else {
      const cwdDesigns = cwdKey
        ? (needAllDesigns
            ? activeDesigns.filter(d => d.key === cwdKey)
            : (await listEnrichedDesigns(runtime, { keys: [cwdKey], items: [], taxonomy: tax, linkIndex: index })).filter(d => !d.archived && d.key === cwdKey))
        : [];
      out.currentSpace = {
        workspaceId: null,
        projectId: null,
        projectName: null,
        cwdDesignKey: cwdKey,
        linkedTasks: [],
        linkedDesigns: cwdDesigns.map(d => ({
          designId: d.designId,
          title: d.title,
          archetype: d.archetype,
          lifecycleState: d.lifecycleState,
          openDecisions: d.openDecisions,
          openComments: d.openComments,
        })),
      };
    }
  }

  if (include.has("projects")) {
    const taskCountsByPool = new Map<string, { inbox: number; todo: number; doing: number; done: number }>();
    for (const task of tasks) {
      const pid = effectiveItemPoolId(task);
      if (!pid) continue;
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
