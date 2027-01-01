import { randomUUID } from "node:crypto";
import { LRUCache } from "lru-cache";
import type { PluginArchiveWarning, PluginServerContext } from "@getpaseo/plugin/server";
import { sanitizeUserFacingSummary } from "../../shared/schema";
import { AGENT_META_KEYS, WORKSPACE_META_KEYS } from "../../shared/space-checklist";
import { t } from "../../shared/text";
import {
  ensureSpaceProject,
  isBotInternalWorkspaceMetadata,
  isInternalOrManagedPath,
  isPluginInternalPath,
  isUserManagedWorkspacePath,
} from "../auto-project";
import { keyFromDirectory } from "../canvas/paths";
import { invalidateDaemonWorkspaceCache } from "../daemon-rpc";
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
  hasPendingProjectAction,
  recomputeWorkspaceNeedsYou,
  syncWorkspaceMetadataSafe,
} from "../workspace-sync";
import type { HookAgentIdentityInput, Paseo, PluginContainer } from "./container";

const ARCHIVE_CHECK_TIMEOUT_MS = 800;
const ARCHIVE_GIT_TIMEOUT_MS = 2_500;
const SPACE_CONTEXT_LOAD_TIMEOUT_MS = 1_500;
const MAX_DOING_AND_ANCESTOR_TASKS = 12;
const MAX_SHOWN_TASKS = 8;
const MAX_PROMPT_TITLE_CHARS = 80;
const MAX_PROMPT_SUMMARY_CHARS = 80;
const MAX_PROJECT_LABEL_CHARS = 120;
const MAX_SYSTEM_PROMPT_CHARS = 3_500;

function truncatePromptText(text: string, maxChars: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(0, maxChars - 1))}…`;
}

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
 * `createOrchestrationTools`), Live Space Context prompt injection,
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
    spaceContextProjection,
    lifecycle,
    deferred,
    stopHooks,
    pendingPermissionRequestsByAgent,
    pendingPermissionAgentsByWorkspace,
    adminTools,
    readOnlyAdminTools,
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
            let projectLabel = "(auto-binding)";
            const rawTaskLines: string[] = [];
            let initialRemainingTasks = 0;
            const rawDesignLines: string[] = [];
            let totalActiveDesigns = 0;

            if (wsId) {
              trackWorkspace(wsId, request.agentId ?? null);
              if (request.title) workspaceTitles.remember(wsId, request.title);

              const spaceCtx = await withTimeout(
                spaceContextProjection.loadSpaceContext({
                  workspaceId: wsId,
                  cwd,
                  wsTitle: request.title ?? null,
                  boards: store,
                  links,
                  taxonomy,
                  launches,
                  includeTaskAncestors: true,
                  includeArchivedDesigns: false,
                  includeManifest: false,
                }),
                SPACE_CONTEXT_LOAD_TIMEOUT_MS,
              ).catch(() => null);

              if (!spaceCtx) {
                projectLabel = cwd && isInternalOrManagedPath(cwd) ? "(unassigned / projectless)" : "(auto-binding)";
              } else {
                if (spaceCtx.projectId) {
                  projectLabel = truncatePromptText(
                    `${spaceCtx.projectName ?? "(unnamed project)"} (${spaceCtx.projectId})`,
                    MAX_PROJECT_LABEL_CHARS,
                  );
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

                const fullFlat = spaceCtx.taskTree;
                if (fullFlat.length > 0) {
                  const activeFlat = fullFlat.filter(node => node.item.status !== "done");
                  const selectedIds = new Set<string>();

                  if (activeFlat.length > 0) {
                    // 1. Preserve `doing` tasks AND their ancestor paths first, hard-capped at 12 total nodes.
                    for (const node of fullFlat) {
                      if (node.item.status !== "doing") continue;
                      const needed: string[] = [];
                      for (const ancId of node.ancestorIds) {
                        if (!selectedIds.has(ancId)) needed.push(ancId);
                      }
                      if (!selectedIds.has(node.item.id)) needed.push(node.item.id);
                      if (selectedIds.size + needed.length > MAX_DOING_AND_ANCESTOR_TASKS) {
                        if (selectedIds.size === 0) {
                          for (const id of needed.slice(-MAX_DOING_AND_ANCESTOR_TASKS)) selectedIds.add(id);
                        }
                        break;
                      }
                      for (const id of needed) selectedIds.add(id);
                    }
                    // 2. Fill remaining slots (up to 8) with `todo` / `inbox` tasks (preserving ancestors within the 12-node cap).
                    for (const node of activeFlat) {
                      if (selectedIds.size >= MAX_SHOWN_TASKS) break;
                      if (selectedIds.has(node.item.id)) continue;
                      const needed: string[] = [];
                      for (const ancId of node.ancestorIds) {
                        if (!selectedIds.has(ancId)) needed.push(ancId);
                      }
                      needed.push(node.item.id);
                      if (selectedIds.size + needed.length > MAX_DOING_AND_ANCESTOR_TASKS) continue;
                      for (const id of needed) selectedIds.add(id);
                    }
                  } else {
                    for (const node of fullFlat.slice(0, 3)) {
                      selectedIds.add(node.item.id);
                    }
                  }

                  const shownNodes = fullFlat.filter(node => selectedIds.has(node.item.id));
                  for (const node of shownNodes) {
                    const indent = "  ".repeat(Math.min(node.depth, 4));
                    const safeTitle = truncatePromptText(node.item.title, MAX_PROMPT_TITLE_CHARS);
                    const cleanSummary = sanitizeUserFacingSummary(node.item.autoSummary);
                    const summaryHint = cleanSummary
                      ? ` — ${truncatePromptText(cleanSummary, MAX_PROMPT_SUMMARY_CHARS)}`
                      : "";
                    const rollupHint = node.rollup.totalDescendants > 0
                      ? ` [${node.rollup.doneDescendants}/${node.rollup.totalDescendants}]`
                      : "";
                    rawTaskLines.push(`${indent}- [${node.item.status}] ${safeTitle} (id=${node.item.id})${summaryHint}${rollupHint}`);
                  }
                  initialRemainingTasks = activeFlat.filter(node => !selectedIds.has(node.item.id)).length;
                }

                // Collect up to 4 active or open-decision designs attached to this Space or its tasks.
                const activeDesigns = spaceCtx.designs.filter(
                  d => d.lifecycleState !== "delivered" || d.openDecisions > 0,
                );
                totalActiveDesigns = activeDesigns.length;
                for (const d of activeDesigns.slice(0, 4)) {
                  const safeDesignTitle = truncatePromptText(d.title, MAX_PROMPT_TITLE_CHARS);
                  rawDesignLines.push(`- ${d.key}/${d.slug} "${safeDesignTitle}" state=${d.lifecycleState}${d.openDecisions > 0 ? ` openDecisions=${d.openDecisions}` : ""}`);
                }
              }
            } else {
              projectLabel = "(none)";
            }

            const headerLines = [
              "[Project Notes · Live Space Context & Self-Tracking Protocol]",
              `Space: workspaceId=${wsId ?? "(none)"} | project=${projectLabel}`,
            ];
            const footerLines = [
              "Protocol:",
              '1. Before starting substantive work (skip pure greetings/simple Q&A), call pm_task(action="create", status="doing", bindCurrentSpace=true). When the conversation pivots to a new subtopic, immediately call pm_task(action="create", parentId=<current-task-id>, status="doing", bindCurrentSpace=true) to open a subtask — never overwrite or pollute the old task.',
              '2. Only on substantive progress or completion, record one concise human-readable `autoSummary` via pm_task(action="update"|"transition", id, status="done", autoSummary="..."). NEVER fill `snapshot.authorityRefs` and NEVER dump source code paths or Markdown path lists into summaries.',
              '3. Calling design_create(archetype="diagram"|"spec"|"ui", bindCurrentSpace=true) automatically links the design to the current active task; follow its returned authoringGuide and run design_check to 0 errors before design_transition(action="submit_review").',
              "4. Never fabricate verification results and never overwrite user-locked fields or user-resolved design decisions.",
            ];
            if (isBotManagedWorker(request.labels)) {
              footerLines.push(
                "Bot-Dispatched Worker Signal:",
                '- When your assigned task is genuinely verified and complete, end your final response with `[PASEO_DONE]` on its own line after updating the task via pm_task(action="transition", status="done", ...).',
                "- If human input/approval is required, end with `[PASEO_NEED_HUMAN]`; if blocked by an unresolvable failure, end with `[PASEO_BLOCKED]`.",
              );
            }

            const formatMoreTasks = (count: number) =>
              `- (+${count} more tasks; use pm_get(entity="space", id="${wsId}"))`;
            const formatMoreDesigns = (count: number) =>
              `- (+${count} more active designs; use pm_get(entity="space", id="${wsId}"))`;
            const buildPrompt = (tLines: readonly string[], dLines: readonly string[]): string => [
              ...headerLines,
              tLines.length > 0 ? `Tasks:\n${tLines.join("\n")}` : "Tasks: (none yet)",
              ...(dLines.length > 0 ? [`Designs:\n${dLines.join("\n")}`] : []),
              ...footerLines,
            ].join("\n");

            const keptTaskLines: string[] = [];
            for (let i = 0; i < rawTaskLines.length; i += 1) {
              const candidateTasks = [...keptTaskLines, rawTaskLines[i]!];
              const omittedAfter = initialRemainingTasks + (rawTaskLines.length - candidateTasks.length);
              const withTail = omittedAfter > 0 ? [...candidateTasks, formatMoreTasks(omittedAfter)] : candidateTasks;
              const reserveDesignTail = totalActiveDesigns > 0 ? [formatMoreDesigns(totalActiveDesigns)] : [];
              if (buildPrompt(withTail, reserveDesignTail).length > MAX_SYSTEM_PROMPT_CHARS) break;
              keptTaskLines.push(rawTaskLines[i]!);
            }
            const finalOmittedTasks = initialRemainingTasks + (rawTaskLines.length - keptTaskLines.length);
            const finalTaskLines = finalOmittedTasks > 0
              ? [...keptTaskLines, formatMoreTasks(finalOmittedTasks)]
              : keptTaskLines;

            const keptDesignLines: string[] = [];
            for (let i = 0; i < rawDesignLines.length; i += 1) {
              const candidateDesigns = [...keptDesignLines, rawDesignLines[i]!];
              const omittedDesigns = Math.max(0, totalActiveDesigns - candidateDesigns.length);
              const withTail = omittedDesigns > 0 ? [...candidateDesigns, formatMoreDesigns(omittedDesigns)] : candidateDesigns;
              if (buildPrompt(finalTaskLines, withTail).length > MAX_SYSTEM_PROMPT_CHARS) break;
              keptDesignLines.push(rawDesignLines[i]!);
            }
            const finalOmittedDesigns = Math.max(0, totalActiveDesigns - keptDesignLines.length);
            const finalDesignLines = finalOmittedDesigns > 0
              ? [...keptDesignLines, formatMoreDesigns(finalOmittedDesigns)]
              : keptDesignLines;

            let promptText = buildPrompt(finalTaskLines, finalDesignLines);
            if (promptText.length > MAX_SYSTEM_PROMPT_CHARS) {
              const suffix = "\n(+more)";
              promptText = `${promptText.slice(0, Math.max(0, MAX_SYSTEM_PROMPT_CHARS - suffix.length))}${suffix}`;
            }
            appendSystemPrompt = [...(request.appendSystemPrompt ?? []), promptText];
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
      try {
        const topAgent = agent as HookAgentIdentityInput & { id: string; workspaceId?: string | null };
        const ident = resolveAgentIdentity(topAgent);
        const skipControlOrSubagent = ident.isSubagentLike || ident.isBotControl;
        if (topAgent.workspaceId && !skipControlOrSubagent) {
          trackWorkspace(topAgent.workspaceId, topAgent.id);
        }
        if (!isUnloading() && !ident.isBotControl) {
          trackBackground(
            clearAgentAttention(topAgent, paseo).catch(error => {
              console.error("[project-notes] hook agent.turn.before clearAgentAttention failed:", error);
            }),
          );
        }
        if (!isUnloading() && topAgent.workspaceId && !skipControlOrSubagent) {
          if (hasPendingProjectAction(topAgent.workspaceId)) {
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
      } catch (error) {
        console.error("[project-notes] hook agent.turn.before failed:", error);
      }
    }));
  } catch { /* older host without agent.turn.before */ }

  try {
    stopHooks.push(registerHook("agent.close.after", async ({ agent }, { paseo }) => {
      try {
        hostGateway.invalidateAgentsCache(paseo);
        lifecycle.clearDeferredForAgent(agent.id);
        await clearAgentAttention(agent as HookAgentIdentityInput & { id: string; workspaceId?: string | null }, paseo);
      } catch (error) {
        console.error("[project-notes] hook agent.close.after failed:", error);
      }
    }));
  } catch { /* older host */ }

  try {
    stopHooks.push(registerHook("agent.archive.after", async ({ agent }, { paseo }) => {
      try {
        hostGateway.invalidateAgentsCache(paseo);
        lifecycle.clearDeferredForAgent(agent.id);
        await clearAgentAttention(agent as HookAgentIdentityInput & { id: string; workspaceId?: string | null }, paseo, { dropFromWorkspace: true });
        clearAgentIdentity(agent.id);
      } catch (error) {
        console.error("[project-notes] hook agent.archive.after failed:", error);
      }
    }));
  } catch { /* older host */ }

  try {
    stopHooks.push(registerHook("agent.permission.before", async ({ agent, request }, { paseo }) => {
      try {
        const ident = resolveAgentIdentity(agent as HookAgentIdentityInput);
        if (ident.isSubagentLike || ident.isBotControl) return;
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
        if (isUnloading()) return;
        const run = async () => {
          const currentCount = pendingPermissionRequestsByAgent.get(agent.id)?.size ?? 0;
          if (currentCount === 0) return;
          await hostGateway.setAgentMetadata(paseo, agent.id, {
            [AGENT_META_KEYS.NEEDS_YOU]: { count: currentCount, reason: "permission", at },
          });
          if (agent.workspaceId) {
            const wsCount = Math.max(1, countWorkspacePendingPermissions(agent.workspaceId));
            await reconcileWorkspaceAttention(paseo, agent.workspaceId, "permission", at, wsCount);
          }
          stateBus.emit(agent.workspaceId ? [agent.workspaceId, "*"] : "*", "attention");
        };
        const bgOp = agent.workspaceId ? enqueueWorkspaceOp(agent.workspaceId, run) : run();
        trackBackground(
          bgOp.catch(error => {
            console.error("[project-notes] hook agent.permission.before sync failed:", error);
          }),
        );
      } catch (error) {
        console.error("[project-notes] hook agent.permission.before failed:", error);
      }
    }));
  } catch { /* older host without agent.permission.before */ }

  try {
    stopHooks.push(registerHook("agent.permission.after", async (payload, { paseo }) => {
      try {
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
      } catch (error) {
        console.error("[project-notes] hook agent.permission.after failed:", error);
      }
    }));
  } catch { /* older host without agent.permission.after */ }

  // Track top-level interactive session turn errors for attention badges without triggering per-turn background LLM or turn-digest spam.
  try {
    stopHooks.push(registerHook("agent.turn.after", async ({ agent, outcome }, { paseo }) => {
      try {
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
      } catch (error) {
        console.error("[project-notes] hook agent.turn.after failed:", error);
      }
    }));
  } catch { /* older host without agent.turn.after */ }

  try {
    stopHooks.push(registerHook("workspace.archive.after", async ({ workspace }, { paseo }) => {
      try {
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
      } catch (error) {
        console.error("[project-notes] hook workspace.archive.after failed:", error);
      }
    }));
  } catch { /* older host */ }
}
