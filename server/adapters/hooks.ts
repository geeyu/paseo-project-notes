import { randomUUID } from "node:crypto";
import path from "node:path";
import { LRUCache } from "lru-cache";
import type { PluginArchiveWarning, PluginServerContext } from "@getpaseo/plugin/server";
import { ENABLED_LABEL } from "../../shared/canvas/prompts";
import { resolvePoolDisplayName } from "../../shared/display-labels";
import { designRef, parseDesignRef } from "../../shared/links";
import type { BoardItem } from "../../shared/schema";
import { AGENT_META_KEYS, WORKSPACE_META_KEYS } from "../../shared/space-checklist";
import { t } from "../../shared/text";
import { buildWorkTree, flattenWorkTree } from "../../shared/tree";
import {
  ensureSpaceProject,
  isBotInternalWorkspaceMetadata,
  isInternalOrManagedPath,
  isPluginInternalPath,
  isUserManagedWorkspacePath,
} from "../auto-project";
import { designKeyFor, isInitializedForWorkspace, keyFromDirectory } from "../canvas/paths";
import { designKeyFromLabels } from "../canvas/repo";
import { invalidateDaemonWorkspaceCache } from "../daemon-rpc";
import { designLibraryRoot, listDesignsForKeys, readDesignMeta, readDesignState } from "../design-library";
import { checkGitWorkspaceClean } from "../git-gate";
import { notesCliPath } from "../orchestrate";
import {
  createOrchestrationTools,
  isAuthorizedOrchestrator,
  isBotControlSession,
  isBotManagedWorker,
  isImSubagent,
  isRestrictedImSession,
} from "../orchestration-tools";
import { LABEL_PARENT_AGENT_ID } from "../paseo-host-gateway";
import { withTimeout } from "../timeout";
import {
  enqueueWorkspaceOp,
  flushPendingProjectAction,
  isPendingActionFlushed,
  recomputeWorkspaceNeedsYou,
  syncWorkspaceMetadataSafe,
} from "../workspace-sync";
import type { HookAgentIdentityInput, Paseo, PluginContainer } from "./container";

const ARCHIVE_CHECK_TIMEOUT_MS = 800;
const ARCHIVE_GIT_TIMEOUT_MS = 2_500;

function readMetaPoolId(metadata: Record<string, unknown> | null | undefined): string | null {
  const raw = metadata?.[WORKSPACE_META_KEYS.POOL_ID];
  return typeof raw === "string" && raw.trim() ? raw.trim() : null;
}

function projectIdFromCreateRequest(request: unknown): string | null {
  if (!request || typeof request !== "object") return null;
  const req = request as { projectId?: unknown; source?: { projectId?: unknown } };
  if (typeof req.source?.projectId === "string" && req.source.projectId.trim()) return req.source.projectId.trim();
  if (typeof req.projectId === "string" && req.projectId.trim()) return req.projectId.trim();
  return null;
}

/**
 * Registers Paseo workspace / agent lifecycle hooks, Agent Tool injection (`createAdminTools` +
 * `createOrchestrationTools` + legacy `createDesignTools`), Live Space Context prompt injection,
 * attention tracking, and background reconciliation triggers.
 */
export function registerLifecycleHooks(server: PluginServerContext, container: PluginContainer): void {
  if (typeof server.addHook !== "function") return;

  const {
    hostGateway,
    store,
    taxonomy,
    workflows,
    spaces,
    links,
    promptStore,
    stateBus,
    launches,
    designs,
    workspaceTitles,
    reconciler,
    lifecycle,
    deferred,
    stopHooks,
    pendingPermissionRequestsByAgent,
    pendingPermissionAgentsByWorkspace,
    adminTools,
    readOnlyAdminTools,
    legacyDesignAliases,
    isUnloading,
    trackBackground,
    latestAgentOf,
    trackWorkspace,
    untrackAgent,
    untrackWorkspace,
    knownAgentsForWorkspace,
    rememberAgentIdentity,
    resolveAgentIdentity,
    clearAgentIdentity,
    countWorkspacePendingPermissions,
    clearWorkspacePendingPermissions,
    rememberPaseoHost,
    syncSpaceTaskStats,
    resolveUniquePoolForRepo,
    orchestrateNote,
    onTaskDone,
    onTaskTransition,
  } = container;

  const registerHook = ((name: string, fn: (payload: any, context: any) => any) =>
    server.addHook(name as never, ((payload: any, context: any) => {
      if (context?.paseo) {
        const wsId =
          payload?.workspace?.id
          ?? payload?.agent?.workspaceId
          ?? payload?.request?.workspaceId
          ?? null;
        rememberPaseoHost(context.paseo, typeof wsId === "string" ? wsId : null);
      }
      return fn(payload, context);
    }) as never)) as typeof server.addHook;

  const reconcileWorkspaceAttention = async (
    paseo: Paseo,
    workspaceId: string,
    fallbackReason: "permission" | "error",
    at: string,
    fallbackCount = 0,
    allowClearWhenEmpty = false,
  ): Promise<void> => {
    const knownAgentIds = knownAgentsForWorkspace(workspaceId);
    const recomputed = await recomputeWorkspaceNeedsYou(paseo, workspaceId, {
      knownAgentIds,
      allowClearWhenEmpty: allowClearWhenEmpty && fallbackCount === 0,
    }).catch(() => ({ count: 0, needsYou: false }));
    if (recomputed.count === 0 && fallbackCount > 0) {
      await syncWorkspaceMetadataSafe(paseo, workspaceId, {
        [WORKSPACE_META_KEYS.NEEDS_YOU]: { count: fallbackCount, reason: fallbackReason, at },
      }).catch(() => undefined);
    }
  };

  /** Bounded tracker of agents known to have active `NEEDS_YOU` metadata (permission or error), avoiding 2-4 redundant Host RPCs on every normal turn. */
  const agentNeedsAttention = new LRUCache<string, true>({ max: 512 });
  stopHooks.push(() => { agentNeedsAttention.clear(); });

  const clearAgentAttention = async (
    agent: HookAgentIdentityInput & { id: string; workspaceId?: string | null },
    paseo: Paseo,
    options?: { dropFromWorkspace?: boolean },
  ) => {
    const ident = resolveAgentIdentity(agent);
    if (ident.isSubagentLike || ident.isBotControl) return;
    const hadPendingFast = pendingPermissionRequestsByAgent.has(agent.id);
    const hadAttentionFast = agentNeedsAttention.has(agent.id);
    const hasMetaNeedsYou = Boolean(agent.metadata?.[AGENT_META_KEYS.NEEDS_YOU]);
    if (!hadPendingFast && !hadAttentionFast && !hasMetaNeedsYou) {
      if (agent.workspaceId && options?.dropFromWorkspace) {
        untrackAgent(agent.workspaceId, agent.id);
      }
      return;
    }
    const run = async () => {
      const hadPending = pendingPermissionRequestsByAgent.delete(agent.id);
      const hadAttention = agentNeedsAttention.delete(agent.id);
      if (agent.workspaceId) {
        const wsAgents = pendingPermissionAgentsByWorkspace.get(agent.workspaceId);
        wsAgents?.delete(agent.id);
        if (wsAgents && wsAgents.size === 0) pendingPermissionAgentsByWorkspace.delete(agent.workspaceId);
        if (options?.dropFromWorkspace) untrackAgent(agent.workspaceId, agent.id);
      }
      if (!hadPending && !hadAttention && !hasMetaNeedsYou) return;
      await hostGateway.setAgentMetadata(paseo, agent.id, { [AGENT_META_KEYS.NEEDS_YOU]: null });
      if (agent.workspaceId) {
        const remainingWsCount = countWorkspacePendingPermissions(agent.workspaceId);
        await reconcileWorkspaceAttention(
          paseo,
          agent.workspaceId,
          "permission",
          new Date().toISOString(),
          remainingWsCount,
          remainingWsCount === 0,
        );
      }
      if (hadPending || hadAttention || agent.workspaceId) {
        stateBus.emit(agent.workspaceId ? [agent.workspaceId, "*"] : "*", "attention");
      }
    };
    if (agent.workspaceId) await enqueueWorkspaceOp(agent.workspaceId, run);
    else await run();
  };

  try {
    stopHooks.push(registerHook("agent.open.before", async ({ request }, { paseo }) => {
      if (request.purpose !== "interactive") return;
      rememberAgentIdentity(request.agentId, request.labels);
      // IM bot subagents (e.g. Gemini image-generator) must never receive project-notes tools, tracking, or prompts.
      if (isImSubagent(request.labels)) return;
      const isSubagent = request.background || Boolean(request.labels[LABEL_PARENT_AGENT_ID]);
      const restrictedIm = isRestrictedImSession(request.labels);
      const allowWriteTools = !isSubagent && !restrictedIm;
      const designKey = designKeyFromLabels(request.labels) ?? designKeyFor(request.cwd) ?? undefined;
      const wantLegacyAliases = allowWriteTools && (request.labels[ENABLED_LABEL] === "true" || await isInitializedForWorkspace(request.cwd, designKey));
      const allowOrchestration = allowWriteTools && isAuthorizedOrchestrator(request.labels);
      const orchestrationTools = allowOrchestration
        ? createOrchestrationTools({
            callerLabels: { ...request.labels },
            boards: store,
            taxonomy,
            links,
            prompts: promptStore,
            stateBus,
            launches,
            spaces,
            readWorkflowConfig: () => workflows.read().then(read => read.config),
            designs,
            deferred,
            onTaskDone,
            onTaskTransition,
            resolveCliPath: p => notesCliPath(p as never),
            orchestrateNote,
            extraAgentIdForWorkspace: latestAgentOf,
            onDispatched: ({ workspaceId, agentId, title }) => {
              if (!workspaceId) return;
              trackWorkspace(workspaceId, agentId);
              if (title) workspaceTitles.remember(workspaceId, title);
              syncSpaceTaskStats(paseo, workspaceId);
              stateBus.emit([workspaceId, "*"], "launch");
            },
            onWorkspaceArchived: wsId => {
              clearWorkspacePendingPermissions(wsId);
              untrackWorkspace(wsId);
            },
            onWorkspaceRestored: ({ workspaceId, agentId }) => {
              if (!workspaceId) return;
              trackWorkspace(workspaceId, agentId);
              syncSpaceTaskStats(paseo, workspaceId);
            },
          })
        : [];
      const existingNames = new Set(request.tools.map(tool => tool.name));
      const injected = [
        ...(allowWriteTools ? adminTools : readOnlyAdminTools),
        ...orchestrationTools,
        ...(wantLegacyAliases ? legacyDesignAliases : []),
      ].filter(tool => !existingNames.has(tool.name));

      // Inject either the Orchestrator Dispatch Protocol (for IM bot / orchestrator control sessions,
      // without polluting trackedWorkspaces or auto-creating project pools for bot directories) or the
      // Live Space Context & Self-Tracking Protocol for interactive developer / dispatched worker sessions.
      let appendSystemPrompt = request.appendSystemPrompt;
      if (allowWriteTools && request.capabilities?.appendSystemPrompt) {
        try {
          if (allowOrchestration || isBotControlSession(request.labels)) {
            const orchestratorProtocol = [
              "[Project Notes · Orchestrator Dispatch Protocol]",
              "You are an authorized orchestrator control session. Manage tasks and Spaces via the orchestration and query tools:",
              '1. Inspect state with pm_overview / pm_query / pm_get; delegate execution via pm_dispatch (never call pm_task(bindCurrentSpace=true) or pm_project(action="ensure_space") on this control Space).',
              "2. Monitor dispatched workers via pm_launch_status; use pm_space_action for follow-ups, safe archiving, restoring, or canceling queued launches.",
              "3. Never force-archive a Space with dirty Git state, active turns, open design decisions, or unfinished tasks; escalate pending permission approvals to the human user.",
            ];
            appendSystemPrompt = [...(request.appendSystemPrompt ?? []), orchestratorProtocol.join("\n")];
          } else {
            const wsId = request.workspaceId ?? null;
            const cwd = request.cwd && !request.cwd.startsWith("pn:") ? request.cwd : null;
            const cwdKey = cwd ? keyFromDirectory(cwd) : null;
            let projectLabel = "(auto-binding)";
            const taskLines: string[] = [];
            const designLines: string[] = [];

            if (wsId) {
              trackWorkspace(wsId, request.agentId ?? null);
              if (request.title) workspaceTitles.remember(wsId, request.title);
              const [linkIdx, launchTaskIds, tax] = await Promise.all([
                links.snapshotIndex().catch(() => null),
                launches.taskIdsForWorkspace(wsId).catch(() => []),
                taxonomy.read().catch(() => ({ revision: 0, pools: [], filters: [] })),
              ]);

              const poolId = linkIdx?.projectBySpace.get(wsId) ?? null;
              if (poolId) {
                const poolName = resolvePoolDisplayName(poolId, {
                  lookup: new Map(tax.pools.map(p => [p.id, p.name])),
                }) ?? "(unnamed project)";
                projectLabel = `${poolName} (${poolId})`;
              } else if (cwd && isInternalOrManagedPath(cwd)) {
                projectLabel = "(unassigned / projectless)";
              } else if (!isUnloading()) {
                // Fire-and-forget project binding/creation; never await setMetadata inside agent.open.before.
                trackBackground(
                  ensureSpaceProject(
                    { taxonomy, links, boards: store, launches, stateBus },
                    {
                      workspaceId: wsId,
                      cwd,
                      workspaceName: request.title ?? null,
                      confidence: "high",
                      migrateSpaceTasks: false,
                      agentId: request.agentId ?? null,
                      emitCard: true,
                      paseo,
                    },
                  ),
                );
              }

              const spaceTaskIds = new Set<string>([
                ...(linkIdx?.tasksBySpace.get(wsId) ?? []),
                ...launchTaskIds,
              ]);
              if (spaceTaskIds.size > 0) {
                const fetched = await store.getItemsByIds(spaceTaskIds, { includeDeleted: false }).catch(() => new Map<string, { item: BoardItem; projectId: string }>());
                const byId = new Map<string, BoardItem>();
                for (const { item } of fetched.values()) {
                  if (item.deletedAt === null && item.kind === "task") byId.set(item.id, item);
                }
                // Walk missing ancestor chains in bounded O(depth) batches without scanning unrelated boards.
                let frontier = [...byId.values()]
                  .map(item => item.parentId)
                  .filter((pid): pid is string => Boolean(pid && !byId.has(pid)));
                let depthGuard = 0;
                while (frontier.length > 0 && depthGuard < 8) {
                  depthGuard += 1;
                  const parents = await store.getItemsByIds(frontier, { includeDeleted: false }).catch(() => new Map<string, { item: BoardItem; projectId: string }>());
                  const nextFrontier: string[] = [];
                  for (const { item } of parents.values()) {
                    if (item.deletedAt !== null || item.kind !== "task" || byId.has(item.id)) continue;
                    byId.set(item.id, item);
                    if (item.parentId && !byId.has(item.parentId)) nextFrontier.push(item.parentId);
                  }
                  frontier = nextFrontier;
                }

                const spaceTasks = [...byId.values()];
                const fullFlat = flattenWorkTree(buildWorkTree(spaceTasks));
                const activeFlat = fullFlat.filter(node => node.item.status !== "done");
                const selectedIds = new Set<string>();

                if (activeFlat.length > 0) {
                  // 1. Always preserve ALL `doing` tasks AND their complete ancestor paths first.
                  for (const node of fullFlat) {
                    if (node.item.status === "doing") {
                      for (const ancId of node.ancestorIds) selectedIds.add(ancId);
                      selectedIds.add(node.item.id);
                    }
                  }
                  // 2. Fill remaining slots (up to 8) with `todo` / `inbox` tasks (preserving ancestors).
                  const MAX_SHOWN_TASKS = 8;
                  for (const node of activeFlat) {
                    if (selectedIds.size >= MAX_SHOWN_TASKS) break;
                    if (selectedIds.has(node.item.id)) continue;
                    for (const ancId of node.ancestorIds) {
                      if (!selectedIds.has(ancId)) selectedIds.add(ancId);
                    }
                    selectedIds.add(node.item.id);
                  }
                } else {
                  for (const node of fullFlat.slice(0, 3)) {
                    selectedIds.add(node.item.id);
                  }
                }

                const shownNodes = fullFlat.filter(node => selectedIds.has(node.item.id));
                for (const node of shownNodes) {
                  const indent = "  ".repeat(Math.min(node.depth, 4));
                  const summaryHint = node.item.autoSummary ? ` — ${node.item.autoSummary.slice(0, 80)}` : "";
                  const rollupHint = node.rollup.totalDescendants > 0
                    ? ` [${node.rollup.doneDescendants}/${node.rollup.totalDescendants}]`
                    : "";
                  taskLines.push(`${indent}- [${node.item.status}] ${node.item.title} (id=${node.item.id})${summaryHint}${rollupHint}`);
                }
                const remainingActive = activeFlat.filter(node => !selectedIds.has(node.item.id)).length;
                if (remainingActive > 0) {
                  taskLines.push(`- (+${remainingActive} more tasks; use pm_get(entity="space", id="${wsId}"))`);
                }
              }

              // Collect up to 4 active or open-decision designs attached to this Space or its tasks.
              const spaceDesignRefs = new Set<string>(linkIdx?.designsBySpace.get(wsId) ?? []);
              for (const tid of spaceTaskIds) {
                for (const dl of linkIdx?.designsByTask.get(tid) ?? []) spaceDesignRefs.add(dl.designId);
              }
              const designKeys = new Set<string>();
              for (const ref of spaceDesignRefs) {
                const parsed = parseDesignRef(ref);
                if (parsed) designKeys.add(parsed.key);
              }
              if (cwdKey) designKeys.add(cwdKey);
              if (designKeys.size > 0) {
                const rootDir = designLibraryRoot();
                const [entries, designMeta] = await Promise.all([
                  listDesignsForKeys([...designKeys], { root: rootDir }).catch(() => []),
                  readDesignMeta().catch(() => ({} as Record<string, { archived?: boolean; noteId?: string | null }>)),
                ]);
                const matched = entries.filter(entry => {
                  if (entry.key === "reports") return false;
                  const ref = designRef(entry.key, entry.slug);
                  if (designMeta[ref]?.archived) return false;
                  return spaceDesignRefs.has(ref) || (Boolean(cwdKey) && entry.key === cwdKey);
                });
                const states = await Promise.all(
                  matched.map(entry => readDesignState(path.join(rootDir, entry.key, entry.slug)).catch(() => null)),
                );
                const activeDesigns: Array<{ key: string; slug: string; title: string; state: string; openDecisions: number }> = [];
                for (let i = 0; i < matched.length; i += 1) {
                  const entry = matched[i]!;
                  const st = states[i];
                  const lifecycleState = st?.workflow.state ?? "drafting";
                  const openDecisions = st ? st.workflow.decisions.filter(d => d.status === "open").length : 0;
                  if (lifecycleState !== "delivered" || openDecisions > 0) {
                    activeDesigns.push({ key: entry.key, slug: entry.slug, title: entry.title, state: lifecycleState, openDecisions });
                  }
                }
                for (const d of activeDesigns.slice(0, 4)) {
                  designLines.push(`- ${d.key}/${d.slug} "${d.title}" state=${d.state}${d.openDecisions > 0 ? ` openDecisions=${d.openDecisions}` : ""}`);
                }
                if (activeDesigns.length > 4) {
                  designLines.push(`- (+${activeDesigns.length - 4} more active designs; use pm_get(entity="space", id="${wsId}"))`);
                }
              }
            } else {
              projectLabel = "(none)";
            }

            const protocolLines: string[] = [
              "[Project Notes · Live Space Context & Self-Tracking Protocol]",
              `Space: workspaceId=${wsId ?? "(none)"} | project=${projectLabel}`,
              taskLines.length > 0 ? `Tasks:\n${taskLines.join("\n")}` : "Tasks: (none yet)",
              ...(designLines.length > 0 ? [`Designs:\n${designLines.join("\n")}`] : []),
              "Protocol:",
              '1. Before starting substantive work in this Space (skip pure greetings/simple Q&A), proactively call pm_task(action="create", status="doing", bindCurrentSpace=true) to register or attach to the task; break complex work into subtasks using parentId or nested children[] (infinite hierarchy).',
              '2. As scope evolves, adjust the hierarchy freely with pm_task(action="reparent", mode="set_parent"|"promote"|"demote") and link designs via linkDesignIds or pm_link.',
              '3. When completing a task or subtask, call pm_task(action="transition", id, status="done", autoSummary="<1 concise factual sentence of what you did & verified>", snapshot={ completed, verified, authorityRefs, nextSteps }).',
              '4. If this Space belongs to a different project or a new product/repo without a project pool yet, call pm_project(action="ensure_space", name/poolId, confidence="high"|"low", reason) (high auto-applies with 1-click undo card; low emits a 1-click confirmation card when already bound elsewhere).',
              "5. Never fabricate verification results and never overwrite user-locked fields or user-resolved design decisions.",
            ];
            if (isBotManagedWorker(request.labels)) {
              protocolLines.push(
                "Bot-Dispatched Worker Signal:",
                '- When your assigned task is genuinely verified and complete, end your final response with `[PASEO_DONE]` on its own line after updating the task via pm_task(action="transition", status="done", ...).',
                "- If human input/approval is required, end with `[PASEO_NEED_HUMAN]`; if blocked by an unresolvable failure, end with `[PASEO_BLOCKED]`.",
              );
            }
            appendSystemPrompt = [...(request.appendSystemPrompt ?? []), protocolLines.join("\n")];
          }
        } catch { /* never block agent open */ }
      }
      return {
        ...request,
        tools: [...request.tools, ...injected],
        ...(appendSystemPrompt !== undefined ? { appendSystemPrompt } : {}),
      };
    }));
  } catch { /* older host without agent.open.before */ }

  try {
    stopHooks.push(registerHook("workspace.create.before", async ({ request }) => {
      try {
        if (readMetaPoolId(request.metadata)) return undefined;
        const repoId = projectIdFromCreateRequest(request);
        const matchedPool = await resolveUniquePoolForRepo(repoId);
        if (!matchedPool) return undefined;
        return {
          ...request,
          metadata: {
            ...(request.metadata ?? {}),
            [WORKSPACE_META_KEYS.POOL_ID]: matchedPool.id,
          },
        };
      } catch {
        return undefined;
      }
    }));
  } catch { /* older host without workspace.create.before */ }

  try {
    stopHooks.push(registerHook("workspace.create.after", async ({ workspace }, { paseo }) => {
      try {
        const ws = workspace as { id: string; internal?: boolean; projectId?: string | null; title?: string | null; name?: string | null; cwd?: string | null; workspaceDirectory?: string | null; metadata?: Record<string, unknown> | null };
        if (ws.internal === true) return;
        if (isBotInternalWorkspaceMetadata(ws.metadata)) return;
        const explicitPoolId = readMetaPoolId(workspace.metadata);
        const cwd = ws.cwd ?? ws.workspaceDirectory ?? null;
        // Internal plugin scratch directories (e.g. plugin-data/paseo-project-notes/{reconcile,analyze}) must never
        // pollute trackedWorkspaces or auto-create project pools; user managed Spaces (`~/.paseo/workspaces/wks_*`)
        // are tracked for discovery while remaining unassigned until explicitly bound.
        const isPluginInternal = Boolean(cwd && isPluginInternalPath(cwd));
        const isUserManaged = Boolean(cwd && isUserManagedWorkspacePath(cwd));
        if (isPluginInternal) return;
        hostGateway.invalidateWorkspacesCache(paseo);
        trackWorkspace(ws.id);
        workspaceTitles.remember(ws.id, ws.title, ws.name);
        if (explicitPoolId || ws.projectId || (cwd && !isUserManaged)) {
          await ensureSpaceProject(
            { taxonomy, links, boards: store, launches, stateBus },
            {
              workspaceId: ws.id,
              ...(explicitPoolId ? { poolId: explicitPoolId } : {}),
              repoId: ws.projectId ?? null,
              workspaceName: ws.title ?? ws.name ?? null,
              cwd,
              confidence: "high",
              migrateSpaceTasks: false,
              agentId: null,
              emitCard: true,
              paseo,
            },
          );
        }
        syncSpaceTaskStats(paseo, ws.id);
      } catch { /* never block workspace creation */ }
    }));
  } catch { /* older host without workspace.create.after */ }

  try {
    stopHooks.push(registerHook("agent.create.after", async ({ agent }, { paseo }) => {
      try {
        const hookAgent = agent as HookAgentIdentityInput & { id: string; workspaceId?: string | null; title?: string | null };
        const ident = resolveAgentIdentity(hookAgent);
        if (isUnloading() || ident.isSubagentLike || ident.isBotControl || !hookAgent.workspaceId) return;
        hostGateway.invalidateAgentsCache(paseo);
        trackWorkspace(hookAgent.workspaceId, hookAgent.id);
        if (hookAgent.title) workspaceTitles.remember(hookAgent.workspaceId, hookAgent.title);
        await flushPendingProjectAction({
          paseo,
          workspaceId: hookAgent.workspaceId,
          agentId: hookAgent.id,
          links,
          taxonomy,
        }).catch(() => undefined);
      } catch { /* never block agent creation */ }
    }));
  } catch { /* older host without agent.create.after */ }

  try {
    stopHooks.push(registerHook("workspace.archive.before", async ({ workspace }) => {
      try {
        const cwdKey = workspace.cwd && !workspace.cwd.startsWith("pn:") ? keyFromDirectory(workspace.cwd) : null;
        const checkSharedActiveTasks = async (): Promise<number> => {
          const spacesFile = await spaces.read().catch(() => ({ entries: {} as Record<string, { workspaceId: string; state: string }> }));
          const sharedEntry = Object.values(spacesFile.entries).find(
            entry => entry.workspaceId === workspace.id && entry.state === "active",
          );
          if (!sharedEntry) return 0;
          const [linkIdx, launchTaskIds] = await Promise.all([
            links.snapshotIndex().catch(() => null),
            launches.taskIdsForWorkspace(workspace.id).catch(() => []),
          ]);
          const taskIds = new Set<string>([
            ...(linkIdx?.tasksBySpace.get(workspace.id) ?? []),
            ...launchTaskIds,
          ]);
          if (taskIds.size === 0) return 0;
          const found = await store.getItemsByIds(taskIds, { includeDeleted: false }).catch(() => new Map());
          let activeCount = 0;
          for (const entry of found.values()) {
            if (entry.item.kind === "task" && entry.item.deletedAt === null && entry.item.status !== "done") {
              activeCount += 1;
            }
          }
          return activeCount;
        };
        const [spaceDesign, activeSharedTaskCount, gitCheck] = await Promise.all([
          withTimeout(
            designs.statusForWorkspace(workspace.id, cwdKey).catch(() => ({ design: null, count: 0, totalOpenDecisions: 0 })),
            ARCHIVE_CHECK_TIMEOUT_MS,
          ).catch(() => ({ design: null, count: 0, totalOpenDecisions: 0 })),
          withTimeout(checkSharedActiveTasks().catch(() => 0), ARCHIVE_CHECK_TIMEOUT_MS).catch(() => 0),
          workspace.cwd && !workspace.cwd.startsWith("pn:")
            ? withTimeout(
                checkGitWorkspaceClean(workspace.cwd, { timeoutMs: ARCHIVE_GIT_TIMEOUT_MS }),
                ARCHIVE_GIT_TIMEOUT_MS,
              ).catch(() => ({
                isGitRepo: true,
                isLinkedWorktree: false,
                clean: false,
                timedOut: true,
                cwd: workspace.cwd,
                branch: null,
                dirtyFiles: [],
                untrackedFiles: [],
                unpushedCommits: [],
                compareRef: null,
                stashCount: 0,
                stashes: [],
                reasons: [],
              }))
            : Promise.resolve(null),
        ]);
        const warnings: PluginArchiveWarning[] = [];
        const openDecisions = spaceDesign.totalOpenDecisions ?? spaceDesign.design?.openDecisions ?? 0;
        if (openDecisions > 0) {
          warnings.push({
            code: "project-notes.open-decisions",
            message: t("boot.archiveWarnDecisions", { count: openDecisions }),
          });
        }
        if (activeSharedTaskCount > 0) {
          warnings.push({
            code: "project-notes.active-tasks-remain",
            message: t("boot.archiveWarnActiveTasks", { count: activeSharedTaskCount }),
          });
        }
        if (gitCheck && !gitCheck.clean) {
          warnings.push({
            code: "project_notes_dirty_git_workspace",
            message: gitCheck.timedOut
              ? t("boot.archiveWarnGitTimeout")
              : t("boot.archiveWarnDirtyGit", { detail: gitCheck.reasons.join("; ") }),
          });
        }
        return warnings.length > 0 ? { warnings } : undefined;
      } catch {
        return undefined;
      }
    }));
  } catch { /* older host without workspace.archive.before */ }

  try {
    stopHooks.push(registerHook("agent.turn.before", async ({ agent }, { paseo }) => {
      const topAgent = agent as HookAgentIdentityInput & { id: string; workspaceId?: string | null };
      const ident = resolveAgentIdentity(topAgent);
      const skipControlOrSubagent = ident.isSubagentLike || ident.isBotControl;
      if (topAgent.workspaceId && !skipControlOrSubagent) {
        trackWorkspace(topAgent.workspaceId, topAgent.id);
      }
      if (!ident.isBotControl) {
        await clearAgentAttention(topAgent, paseo);
      }
      if (!isUnloading() && topAgent.workspaceId && !skipControlOrSubagent) {
        const wsRef = (paseo as { workspaces?: { ref?: (id: string) => { current?: () => { metadata?: Record<string, unknown> } | null } } })?.workspaces?.ref?.(topAgent.workspaceId);
        const cachedMeta = wsRef?.current?.()?.metadata;
        const hasCachedPending = Boolean(cachedMeta?.[WORKSPACE_META_KEYS.PENDING_PROJECT_ACTION]);
        if (hasCachedPending || !isPendingActionFlushed(topAgent.workspaceId)) {
          trackBackground(
            flushPendingProjectAction({
              paseo,
              workspaceId: topAgent.workspaceId,
              agentId: topAgent.id,
              links,
              taxonomy,
            }),
          );
        }
      }
    }));
  } catch { /* older host without agent.turn.before */ }

  try {
    stopHooks.push(registerHook("agent.close.after", async ({ agent }, { paseo }) => {
      hostGateway.invalidateAgentsCache(paseo);
      lifecycle.clearDeferredForAgent(agent.id);
      await clearAgentAttention(agent as HookAgentIdentityInput & { id: string; workspaceId?: string | null }, paseo);
    }));
  } catch { /* older host */ }

  try {
    stopHooks.push(registerHook("agent.archive.after", async ({ agent }, { paseo }) => {
      hostGateway.invalidateAgentsCache(paseo);
      lifecycle.clearDeferredForAgent(agent.id);
      await clearAgentAttention(agent as HookAgentIdentityInput & { id: string; workspaceId?: string | null }, paseo, { dropFromWorkspace: true });
      clearAgentIdentity(agent.id);
    }));
  } catch { /* older host */ }

  try {
    stopHooks.push(registerHook("agent.permission.before", async ({ agent, request }, { paseo }) => {
      const ident = resolveAgentIdentity(agent as HookAgentIdentityInput);
      if (ident.isSubagentLike || ident.isBotControl) return;
      const run = async () => {
        let reqSet = pendingPermissionRequestsByAgent.get(agent.id);
        if (!reqSet) {
          reqSet = new Set();
          pendingPermissionRequestsByAgent.set(agent.id, reqSet);
        }
        const rawReq = request as { id?: unknown; requestId?: unknown } | undefined;
        const reqId =
          (typeof rawReq?.id === "string" && rawReq.id.trim())
          || (typeof rawReq?.requestId === "string" && rawReq.requestId.trim())
          || `perm-${Date.now()}-${randomUUID().slice(0, 8)}`;
        reqSet.add(reqId);
        if (agent.workspaceId) {
          trackWorkspace(agent.workspaceId, agent.id);
          let wsAgents = pendingPermissionAgentsByWorkspace.get(agent.workspaceId);
          if (!wsAgents) {
            wsAgents = new Set();
            pendingPermissionAgentsByWorkspace.set(agent.workspaceId, wsAgents);
          }
          wsAgents.add(agent.id);
        }
        const at = new Date().toISOString();
        agentNeedsAttention.set(agent.id, true);
        await hostGateway.setAgentMetadata(paseo, agent.id, {
          [AGENT_META_KEYS.NEEDS_YOU]: { count: reqSet.size, reason: "permission", at },
        });
        if (agent.workspaceId) {
          const wsCount = Math.max(1, countWorkspacePendingPermissions(agent.workspaceId));
          await reconcileWorkspaceAttention(paseo, agent.workspaceId, "permission", at, wsCount);
        }
        stateBus.emit(agent.workspaceId ? [agent.workspaceId, "*"] : "*", "attention");
      };
      if (agent.workspaceId) await enqueueWorkspaceOp(agent.workspaceId, run);
      else await run();
    }));
  } catch { /* older host without agent.permission.before */ }

  try {
    stopHooks.push(registerHook("agent.permission.after", async (payload, { paseo }) => {
      const { agent, requestId } = payload;
      const ident = resolveAgentIdentity(agent as HookAgentIdentityInput);
      if (ident.isSubagentLike || ident.isBotControl) return;
      const run = async () => {
        const rawReq = (payload as { request?: { id?: unknown; requestId?: unknown } }).request;
        const resolvedReqId =
          (typeof requestId === "string" && requestId.trim())
          || (typeof rawReq?.id === "string" && rawReq.id.trim())
          || (typeof rawReq?.requestId === "string" && rawReq.requestId.trim())
          || "";
        const reqSet = pendingPermissionRequestsByAgent.get(agent.id);
        if (reqSet) {
          const removedExact = resolvedReqId ? reqSet.delete(resolvedReqId) : false;
          if (!removedExact) {
            let removedFallback = false;
            for (const key of reqSet) {
              if (key.startsWith("perm-")) {
                reqSet.delete(key);
                removedFallback = true;
                break;
              }
            }
            if (!removedFallback && !resolvedReqId) {
              const oldestKey = reqSet.values().next().value;
              if (oldestKey !== undefined) reqSet.delete(oldestKey);
            }
          }
          if (reqSet.size === 0) pendingPermissionRequestsByAgent.delete(agent.id);
        }
        let remainingAgentCount = pendingPermissionRequestsByAgent.get(agent.id)?.size ?? 0;
        const at = new Date().toISOString();
        const clearLocalAgentTracking = () => {
          pendingPermissionRequestsByAgent.delete(agent.id);
          if (agent.workspaceId) {
            const wsAgents = pendingPermissionAgentsByWorkspace.get(agent.workspaceId);
            wsAgents?.delete(agent.id);
            if (wsAgents && wsAgents.size === 0) pendingPermissionAgentsByWorkspace.delete(agent.workspaceId);
          }
          remainingAgentCount = 0;
        };
        if (remainingAgentCount === 0) {
          clearLocalAgentTracking();
          agentNeedsAttention.delete(agent.id);
          await hostGateway.setAgentMetadata(paseo, agent.id, { [AGENT_META_KEYS.NEEDS_YOU]: null });
        } else {
          agentNeedsAttention.set(agent.id, true);
          await hostGateway.setAgentMetadata(paseo, agent.id, {
            [AGENT_META_KEYS.NEEDS_YOU]: { count: remainingAgentCount, reason: "permission", at },
          });
        }
        if (agent.workspaceId) {
          trackWorkspace(agent.workspaceId, agent.id);
          let sawAgentZeroLivePerms = false;
          const knownIds = knownAgentsForWorkspace(agent.workspaceId);
          const remainingBefore = countWorkspacePendingPermissions(agent.workspaceId);
          const recomputed = await recomputeWorkspaceNeedsYou(paseo, agent.workspaceId, {
            knownAgentIds: knownIds,
            allowClearWhenEmpty: remainingBefore === 0,
            onAgentInspected: info => {
              if (info.agentId === agent.id && info.livePermissionCount === 0) {
                sawAgentZeroLivePerms = true;
              }
            },
          }).catch(() => ({ count: 0, needsYou: false }));
          if (sawAgentZeroLivePerms && remainingAgentCount > 0) {
            clearLocalAgentTracking();
            agentNeedsAttention.delete(agent.id);
            await hostGateway.setAgentMetadata(paseo, agent.id, { [AGENT_META_KEYS.NEEDS_YOU]: null });
            const remainingWsCount = countWorkspacePendingPermissions(agent.workspaceId);
            const refreshed = await recomputeWorkspaceNeedsYou(paseo, agent.workspaceId, {
              knownAgentIds: knownAgentsForWorkspace(agent.workspaceId),
              allowClearWhenEmpty: remainingWsCount === 0,
            }).catch(() => ({ count: 0, needsYou: false }));
            if (refreshed.count === 0 && remainingWsCount > 0) {
              await syncWorkspaceMetadataSafe(paseo, agent.workspaceId, {
                [WORKSPACE_META_KEYS.NEEDS_YOU]: { count: remainingWsCount, reason: "permission", at },
              }).catch(() => undefined);
            }
          } else {
            const remainingWsCount = countWorkspacePendingPermissions(agent.workspaceId);
            if (recomputed.count === 0 && remainingWsCount > 0) {
              await syncWorkspaceMetadataSafe(paseo, agent.workspaceId, {
                [WORKSPACE_META_KEYS.NEEDS_YOU]: { count: remainingWsCount, reason: "permission", at },
              }).catch(() => undefined);
            }
          }
        }
        stateBus.emit(agent.workspaceId ? [agent.workspaceId, "*"] : "*", "attention");
      };
      if (agent.workspaceId) await enqueueWorkspaceOp(agent.workspaceId, run);
      else await run();
    }));
  } catch { /* older host without agent.permission.after */ }

  // Event-driven background reconciliation: only top-level interactive dev/worker sessions trigger it
  // (never background/subagents, IM image subagents, or IM bot control sessions).
  try {
    stopHooks.push(registerHook("agent.turn.after", async ({ agent, turnId, outcome }, { paseo }) => {
      const ident = resolveAgentIdentity(agent as HookAgentIdentityInput);
      if (ident.isSubagentLike || ident.isBotControl || !agent.workspaceId) return;
      trackWorkspace(agent.workspaceId, agent.id);
      if (outcome.kind === "failed") {
        lifecycle.clearDeferredForAgent(agent.id);
        const at = new Date().toISOString();
        agentNeedsAttention.set(agent.id, true);
        await enqueueWorkspaceOp(agent.workspaceId, async () => {
          await hostGateway.setAgentMetadata(paseo, agent.id, { [AGENT_META_KEYS.NEEDS_YOU]: { count: 1, reason: "error", at } });
          await reconcileWorkspaceAttention(paseo, agent.workspaceId!, "error", at, 1);
        });
        stateBus.emit([agent.workspaceId, "*"], "attention");
        return;
      }
      if (outcome.kind !== "completed") {
        lifecycle.clearDeferredForAgent(agent.id);
        return;
      }
      lifecycle.onAgentTurnAfter(agent.id, paseo);
      reconciler.scheduleWorkspace({ workspaceId: agent.workspaceId, agentId: agent.id, turnId, trigger: "agent.turn.after", paseo });
    }));
  } catch { /* older host without agent.turn.after */ }

  try {
    stopHooks.push(registerHook("workspace.archive.after", async ({ workspace }, { paseo }) => {
      hostGateway.invalidateWorkspacesCache(paseo);
      hostGateway.invalidateAgentsCache(paseo);
      clearWorkspacePendingPermissions(workspace.id);
      untrackWorkspace(workspace.id);
      invalidateDaemonWorkspaceCache(workspace.id);
      await Promise.allSettled([
        spaces.markArchivedByWorkspaceId(workspace.id, "external-archive"),
        launches.cancelQueuedInWorkspace(workspace.id),
        launches.markArchivedByWorkspaceId(workspace.id, true),
      ]);
      stateBus.emit([workspace.id, "*"], "launch");
      syncSpaceTaskStats(paseo, workspace.id);
      if (!isBotInternalWorkspaceMetadata(workspace.metadata)) {
        reconciler.scheduleWorkspace({ workspaceId: workspace.id, trigger: "workspace.archive.after", paseo });
      }
    }));
  } catch { /* older host */ }
}
