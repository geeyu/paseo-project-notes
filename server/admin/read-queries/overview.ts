import { pmOverviewInputSchema, type PmOverviewInput } from "../../../shared/admin-contract";
import { resolvePoolDisplayName } from "../../../shared/display-labels";
import { INBOX_PROJECT_ID } from "../../../shared/schema";
import { keyFromDirectory } from "../../canvas/paths";
import { buildLinkIndex } from "../../links";
import { listExportRecords, reportRoot } from "../../report";
import {
  allItems,
  isInboxIdeaNode,
  listEnrichedDesigns,
  unifiedSpaceTaskIds,
  type AdminContext,
  type AdminRuntime,
} from "./helpers";

export async function overview(runtime: AdminRuntime, raw: PmOverviewInput = {}, ctx: AdminContext = {}) {
  const input = pmOverviewInputSchema.parse(raw);
  const workspaceId = input.workspaceId ?? ctx.workspaceId ?? null;
  const include = new Set(input.include ?? (input.scope === "all"
    ? ["currentSpace", "projects", "boardSummary", "designs", "ideas", "prompts", "shares"]
    : ["currentSpace", "projects", "boardSummary", "designs"]));

  const [items, promptsFile, tax, linkFile, exportsList] = await Promise.all([
    allItems(runtime),
    runtime.prompts.read().catch(() => ({ version: 1 as const, revision: 0, prompts: [] })),
    runtime.taxonomy.read().catch(() => ({ revision: 0, pools: [], filters: [] })),
    runtime.links.read().catch(() => ({ version: 1 as const, revision: 0, edges: [], updatedAt: "" })),
    include.has("shares") ? listExportRecords({ root: reportRoot(runtime.env) }).catch(() => []) : Promise.resolve([]),
  ]);
  const index = buildLinkIndex(linkFile);
  const designs = await listEnrichedDesigns(runtime, { items, taxonomy: tax, linkIndex: index });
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
    const spaceDesignIds = new Set(workspaceId ? (index.designsBySpace.get(workspaceId) ?? []) : []);
    const spaceDesigns = activeDesigns.filter(d =>
      spaceDesignIds.has(d.designId)
      || (cwdKey && d.key === cwdKey)
      || spaceTaskIds.some(tid => d.taskIds.includes(tid)),
    );
    const spaceTaskSet = new Set(spaceTaskIds);
    const spaceTasks = tasks.filter(t => spaceTaskSet.has(t.id));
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
    out.projects = tax.pools.map(pool => {
      const poolTasks = tasks.filter(t => (t.poolId ?? t.projectId) === pool.id);
      const poolDesigns = activeDesigns.filter(d => d.projectId === pool.id);
      return {
        id: pool.id,
        name: pool.name,
        color: pool.color,
        repoIds: pool.repoIds,
        counts: {
          inbox: poolTasks.filter(t => t.status === "inbox").length,
          todo: poolTasks.filter(t => t.status === "todo").length,
          doing: poolTasks.filter(t => t.status === "doing").length,
          done: poolTasks.filter(t => t.status === "done").length,
          designs: poolDesigns.length,
        },
      };
    });
  }

  if (include.has("boardSummary")) {
    out.boardSummary = {
      tasks: {
        inbox: tasks.filter(t => t.status === "inbox").length,
        todo: tasks.filter(t => t.status === "todo").length,
        doing: tasks.filter(t => t.status === "doing").length,
        done: tasks.filter(t => t.status === "done").length,
        highPriorityActive: tasks.filter(t => t.status !== "done" && t.priority === "high").length,
      },
      ideas: ideas.length,
      prompts: prompts.length,
      designs: {
        total: activeDesigns.length,
        drafting: activeDesigns.filter(d => d.lifecycleState === "drafting").length,
        in_review: activeDesigns.filter(d => d.lifecycleState === "in_review").length,
        approved: activeDesigns.filter(d => d.lifecycleState === "approved").length,
        implementing: activeDesigns.filter(d => d.lifecycleState === "implementing").length,
        delivered: activeDesigns.filter(d => d.lifecycleState === "delivered").length,
        revising: activeDesigns.filter(d => d.lifecycleState === "revising").length,
        unlinked: activeDesigns.filter(d => d.taskIds.length === 0).length,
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
