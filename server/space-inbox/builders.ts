import path from "node:path";
import pLimit from "p-limit";
import { resolvePoolDisplayName, resolveSpaceDisplayTitle } from "../../shared/display-labels";
import { designRef } from "../../shared/links";
import type { BoardItem } from "../../shared/schema";
import {
  spaceInboxRpc,
  type NeedsYouItem,
  type SpaceInboxEntry,
  type SpaceInboxSnapshot,
} from "../../shared/space-checklist";
import { t } from "../../shared/text";
import { needsDevSyncFor, readDesignState, REPORT_LIBRARY_KEY } from "../design-library";
import { indexLaunchRecordsByItem, resolveTaskDevAgentIdsIndexed } from "../dev-agents";
import { agentAttentionLabel, collectNeedsYouItems, sortNeedsYouItems } from "./blockers";
import {
  latestIso,
  nonEmptyString,
  normalizePoolId,
  parseSummaryDigestMeta,
  type AggregateDesignsArgs,
  type AggregatedDesign,
  type ProjectSpacesArgs,
} from "./types";

export const MAX_SPACE_INBOX_TASK_BODY_CHARS = 1_200;

export function buildLinkedTaskEntry(
  item: BoardItem,
  designRefs: readonly string[],
  options?: { includeBody?: boolean },
): SpaceInboxEntry["linkedTasks"][number] {
  const body = options?.includeBody === false
    ? ""
    : item.body.length > MAX_SPACE_INBOX_TASK_BODY_CHARS
      ? item.body.slice(0, MAX_SPACE_INBOX_TASK_BODY_CHARS)
      : item.body;
  return {
    projectId: item.projectId,
    itemId: item.id,
    parentId: item.parentId ?? null,
    title: item.title,
    body,
    status: item.status,
    workType: item.workType ?? "requirement",
    priority: item.priority,
    pinned: item.pinned,
    poolId: normalizePoolId(item.poolId),
    repoId: item.repoId ?? null,
    revision: item.revision,
    ...(item.autoSummary ? { autoSummary: item.autoSummary } : {}),
    ...(item.snapshot !== undefined ? { snapshot: item.snapshot } : {}),
    ...(item.lastActor ? { lastActor: item.lastActor } : {}),
    ...(item.lastAutoTransition?.at ? { lastAutoTransitionAt: item.lastAutoTransition.at } : {}),
    hasUndo: Boolean(item.lastAutoTransition) && item.lastActor === "reconciler",
    designRefs: [...designRefs],
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  };
}

export async function aggregateDesignsSinglePass(
  args: AggregateDesignsArgs,
): Promise<Map<string, AggregatedDesign>> {
  const designsByRef = new Map<string, AggregatedDesign>();
  const launchByItem = indexLaunchRecordsByItem(args.launchRecords);
  const designLimit = pLimit(10);
  await Promise.all(
    args.entries
      .filter(entry => entry.key !== REPORT_LIBRARY_KEY && !args.designMetas[designRef(entry.key, entry.slug)]?.archived)
      .map(entry =>
        designLimit(async () => {
          const ref = designRef(entry.key, entry.slug);

          const linkedTaskEntries = (args.linkIdx?.tasksByDesign.get(ref) ?? []).filter(t => args.taskById.has(t.taskId));
          const linkedTaskIds = new Set<string>(linkedTaskEntries.map(t => t.taskId));
          const metaNoteId = args.designMetas[ref]?.noteId ?? (/^note-(.+)$/.exec(entry.key)?.[1] ?? null);
          if (metaNoteId && args.taskById.has(metaNoteId)) linkedTaskIds.add(metaNoteId);

          const linkedSpaceIds = new Set<string>(args.linkIdx?.spacesByDesign.get(ref) ?? []);
          for (const taskId of linkedTaskIds) {
            for (const wsId of args.linkIdx?.spacesByTask.get(taskId) ?? []) linkedSpaceIds.add(wsId);
            for (const wsId of args.launchWsByTask.get(taskId) ?? []) linkedSpaceIds.add(wsId);
          }
          // Directory-key fallback only when design is not owned by another unrelated task.
          if (linkedTaskIds.size === 0) {
            for (const wsId of args.cwdKeyToWsIds.get(entry.key) ?? []) linkedSpaceIds.add(wsId);
          }

          if (args.restrictToWorkspaceId && !linkedSpaceIds.has(args.restrictToWorkspaceId)) {
            return;
          }

          const dir = path.join(args.root, entry.key, entry.slug);
          const state = await readDesignState(dir).catch(() => null);
          if (!state) return;

          const primaryTaskId =
            linkedTaskEntries.find(t => t.role === "primary")?.taskId
            ?? [...linkedTaskIds][0]
            ?? null;
          const primaryWorkspaceId = args.restrictToWorkspaceId ?? [...linkedSpaceIds][0] ?? null;

          const implAgentIds = new Set<string>();
          for (const taskId of linkedTaskIds) {
            for (const agentId of resolveTaskDevAgentIdsIndexed(launchByItem, taskId, args.activeAgentIds)) {
              implAgentIds.add(agentId);
            }
          }
          const needsDevSync = state.workflow.activeBaseline
            ? needsDevSyncFor(state.workflow, [...implAgentIds])
            : false;

          const poolId =
            normalizePoolId(args.linkIdx?.projectByDesign.get(ref))
            ?? normalizePoolId(args.designMetas[ref]?.poolId)
            ?? normalizePoolId(args.designMetas[entry.key]?.poolId)
            ?? (primaryTaskId ? normalizePoolId(args.taskById.get(primaryTaskId)?.poolId) : null)
            ?? (primaryWorkspaceId ? args.poolIdByWs.get(primaryWorkspaceId) ?? null : null)
            ?? null;

          const openDecisions = state.workflow.decisions.filter(d => d.status === "open").length;
          designsByRef.set(ref, {
            ref,
            key: entry.key,
            slug: entry.slug,
            title: entry.title,
            lifecycleState: state.workflow.state,
            openDecisions,
            needsDevSync,
            activeBaseline: state.workflow.activeBaseline ?? null,
            workingVersion: state.workflow.workingVersion ?? null,
            poolId,
            workspaceIds: linkedSpaceIds,
            taskIds: linkedTaskIds,
            primaryWorkspaceId,
            primaryTaskId,
            updatedAt: latestIso([state.workflow.updatedAt, entry.updatedAt], args.generatedAt),
          });
        }),
      ),
  );
  return designsByRef;
}

export function projectSpacesAndNeedsYou(args: ProjectSpacesArgs & { includeBody?: boolean }): {
  allSpaceEntries: SpaceInboxEntry[];
  spaceById: Map<string, SpaceInboxEntry>;
  allNeedsYou: NeedsYouItem[];
} {
  // Index designs by workspace and bidirectionally by task for fast lookup.
  const designsByWs = new Map<string, AggregatedDesign[]>();
  const designRefsByTask = new Map<string, Set<string>>();
  const addTaskDesignRef = (taskId: string, ref: string) => {
    let set = designRefsByTask.get(taskId);
    if (!set) {
      set = new Set();
      designRefsByTask.set(taskId, set);
    }
    set.add(ref);
  };
  if (args.linkIdx) {
    for (const [taskId, linked] of args.linkIdx.designsByTask.entries()) {
      for (const item of linked) addTaskDesignRef(taskId, item.designId);
    }
  }
  for (const design of args.designsByRef.values()) {
    for (const wsId of design.workspaceIds) {
      const list = designsByWs.get(wsId) ?? [];
      list.push(design);
      designsByWs.set(wsId, list);
    }
    for (const taskId of design.taskIds) {
      addTaskDesignRef(taskId, design.ref);
    }
  }

  const allSpaceEntries: SpaceInboxEntry[] = [];
  const spaceById = new Map<string, SpaceInboxEntry>();
  for (const wsId of args.candidateWsIds) {
    const ws = args.workspaceById.get(wsId) ?? null;
    const agent = args.primaryAgentByWs.get(wsId) ?? null;
    const linkedTaskItems = [...(args.taskIdsByWs.get(wsId) ?? [])]
      .map(id => args.taskById.get(id))
      .filter((item): item is BoardItem => Boolean(item))
      .sort((a, b) => {
        const aRank = a.status === "done" ? 0 : 1;
        const bRank = b.status === "done" ? 0 : 1;
        return bRank - aRank || b.updatedAt.localeCompare(a.updatedAt);
      });
    const linkedTasks: SpaceInboxEntry["linkedTasks"] = linkedTaskItems.map(item =>
      buildLinkedTaskEntry(item, [...(designRefsByTask.get(item.id) ?? [])].sort(), { includeBody: args.includeBody }),
    );
    const linkedDesigns: SpaceInboxEntry["linkedDesigns"] = (designsByWs.get(wsId) ?? [])
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map(design => ({
        key: design.key,
        slug: design.slug,
        title: design.title,
        lifecycleState: design.lifecycleState,
        openDecisions: design.openDecisions,
        ...(design.needsDevSync ? { needsDevSync: true } : {}),
        activeBaseline: design.activeBaseline,
        workingVersion: design.workingVersion,
        taskIds: [...design.taskIds].sort(),
      }));

    const poolId = args.poolIdByWs.get(wsId) ?? null;
    const poolName = resolvePoolDisplayName(poolId, {
      poolName: poolId ? args.poolById.get(poolId)?.name : null,
      fallback: null,
    });
    const stored = args.storedByWs.get(wsId) ?? null;
    const cachedTitle = args.cachedTitleByWs.get(wsId) ?? null;
    const archivedAgent = args.archivedAgentByWs.get(wsId) ?? null;
    const projectId = nonEmptyString(ws?.projectId) ?? linkedTaskItems[0]?.projectId ?? null;
    const wsLaunches = args.launchRecordsByWs.get(wsId) ?? [];
    const archived = Boolean(
      ws?.archivedAt
      || ws?.archivingAt
      || ws?.status === "archived"
      || (!ws
        && !agent
        && (stored?.state === "archived"
          || Boolean(archivedAgent)
          || (wsLaunches.length > 0 && wsLaunches.every(r => Boolean(r.archivedAt))))),
    );
    const title = resolveSpaceDisplayTitle({
      wsTitle: ws?.title,
      wsName: ws?.name,
      storedTitle: stored?.title,
      cachedTitle,
      agentTitle: agent?.title ?? archivedAgent?.title,
      taskTitles: linkedTaskItems.map(i => i.title),
      archived,
      formatMultiTask: (first, count) =>
        t("boot.spaceMultiTaskTitle", { title: first, count }) || `${first} (+${count - 1})`,
      untitledFallback: t("boot.spaceUntitled"),
      archivedFallback: t("boot.spaceArchivedUntitled"),
    });
    args.titleCache.remember(wsId, ws?.title, ws?.name, agent?.title, archivedAgent?.title);
    const summaryDigest = parseSummaryDigestMeta(ws?.metadata) ?? null;
    const updatedAt = latestIso(
      [
        ws?.activityAt,
        ws?.statusEnteredAt,
        ws?.updatedAt,
        agent?.lastUserMessageAt,
        agent?.updatedAt,
        archivedAgent?.lastUserMessageAt,
        archivedAgent?.updatedAt,
        summaryDigest?.at,
        linkedTaskItems[0]?.updatedAt,
      ],
      args.generatedAt,
    );

    const entry: SpaceInboxEntry = {
      workspaceId: wsId,
      title,
      projectId,
      poolId,
      poolName,
      agentId: archived ? null : (agent?.id ?? null),
      agentStatus: archived ? null : nonEmptyString(agent?.status),
      attention: archived ? null : agentAttentionLabel(agent, ws),
      archived,
      summaryDigest,
      linkedTasks,
      linkedDesigns,
      updatedAt,
    };
    allSpaceEntries.push(entry);
    spaceById.set(wsId, entry);
  }

  const allNeedsYou = collectNeedsYouItems({
    interactiveAgents: args.interactiveAgents,
    spaceById,
    designsByRef: args.designsByRef,
    designMetas: args.designMetas,
    taskById: args.taskById,
    generatedAt: args.generatedAt,
  });

  return { allSpaceEntries, spaceById, allNeedsYou };
}

export function finalizeSpaceInboxSnapshot(
  generatedAt: string,
  scopedSpaces: SpaceInboxEntry[],
  scopedNeedsYou: NeedsYouItem[],
  scopedTasks: readonly BoardItem[],
): SpaceInboxSnapshot {
  scopedSpaces.sort((a, b) => {
    if (a.archived !== b.archived) return a.archived ? 1 : -1;
    return b.updatedAt.localeCompare(a.updatedAt) || a.workspaceId.localeCompare(b.workspaceId);
  });

  sortNeedsYouItems(scopedNeedsYou);

  let inboxTasks = 0;
  let todoTasks = 0;
  let doingTasks = 0;
  let doneTasks = 0;
  for (const task of scopedTasks) {
    if (task.status === "inbox") inboxTasks += 1;
    else if (task.status === "todo") todoTasks += 1;
    else if (task.status === "doing") doingTasks += 1;
    else if (task.status === "done") doneTasks += 1;
  }

  const activeSpaces = scopedSpaces.filter(space => !space.archived).length;
  const activeTasksCount = inboxTasks + todoTasks + doingTasks;

  return spaceInboxRpc.output.parse({
    generatedAt,
    needsYou: scopedNeedsYou,
    spaces: scopedSpaces,
    totals: {
      needsYouCount: scopedNeedsYou.length,
      activeSpaces,
      activeTasks: activeTasksCount,
      inboxTasks,
      todoTasks,
      doingTasks,
      doneTasks,
    },
  });
}
