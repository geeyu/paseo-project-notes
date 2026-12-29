import path from "node:path";
import { designRef, parseDesignRef } from "../../shared/links";
import type { BoardItem } from "../../shared/schema";
import { AGENT_META_KEYS, WORKSPACE_META_KEYS } from "../../shared/space-checklist-schema";
import { keyFromDirectory } from "../canvas/paths";
import {
  designLibraryRoot,
  listDesignsForKeys,
  readDesignMeta,
  readDesignState,
  type DesignMeta,
} from "../design-library";
import {
  LABEL_EXPECTS_CODE_CHANGE,
  isBotControlIdentity,
  isBotInternalWorkspaceMetadata,
  isImSubagentIdentity,
  isSubagentLike,
  paseoHostGateway,
  type PaseoHostGateway,
} from "../paseo-host-gateway";
import type { BoardStore } from "../store";
import { withTimeout } from "../timeout";
import { syncWorkspaceMetadataSafe } from "../workspace-sync";
import {
  GIT_TIMEOUT_MS,
  READ_ONLY_TOOL_RE,
  type DeterministicVerificationFacts,
  type GitProbe,
  type Paseo,
  type ReconcilerDeps,
  type ReconcilerPaseoRuntime,
  type TurnExcerpt,
  type WorkspaceProbe,
} from "./types";
import {
  detectFirstTurnBaselineAhead,
  parseGitStatusPorcelainV2,
  probeGitVerificationSignals,
  runGitLimited,
  type PrecomputedGitStatusEntry,
} from "./verification";

/** Attaches parsed status entries to `GitProbe` objects produced by `defaultProbeGit` so `probeGitVerificationSignals` skips redundant `git status`. */
const gitStatusEntriesByProbe = new WeakMap<GitProbe, PrecomputedGitStatusEntry[]>();

/** Runs a single consolidated `git status --porcelain=v2 --branch -unormal` probe (plus recent commits when clean); returns null outside a git repo. */
export async function defaultProbeGit(cwd: string): Promise<GitProbe | null> {
  if (!cwd || cwd.startsWith("pn:")) return null;
  try {
    const opts = {
      cwd,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: 512 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
    };
    const statusRes = await runGitLimited(
      ["-c", "core.quotepath=false", "-c", "color.ui=false", "status", "--porcelain=v2", "--branch", "-unormal"],
      opts,
    ).catch(() => null);
    if (!statusRes) return null;
    const parsed = parseGitStatusPorcelainV2(statusRes.stdout ?? "");
    const changedPaths = parsed.entries.map(entry => entry.path).filter(Boolean).slice(0, 30);
    let recentCommits: string[] | undefined;
    if (parsed.entries.length === 0) {
      const logRes = await runGitLimited(["log", "-n", "3", "--stat", "--oneline"], opts).catch(() => null);
      const logLines = (logRes?.stdout ?? "")
        .split("\n")
        .map(line => line.trim())
        .filter(Boolean)
        .slice(0, 24);
      if (logLines.length > 0) recentCommits = logLines;
    }
    const probe: GitProbe = {
      branch: parsed.branch,
      headCommit: parsed.headCommit,
      changedFiles: parsed.entries.length,
      changedPaths,
      ...(recentCommits ? { recentCommits } : {}),
      repoName: path.basename(cwd) || null,
    };
    gitStatusEntriesByProbe.set(probe, parsed.entries);
    return probe;
  } catch {
    return null;
  }
}

/**
 * Collects objective workspace evidence: Workspace metadata/path (via `PaseoHostGateway`),
 * live Agent labels/status/timeline excerpts/tool failures, Git HEAD/diff/test-regression facts,
 * and linked Tasks & Designs.
 */
export class EvidenceCollector {
  private readonly lastHeadByWorkspace = new Map<string, string>();
  private readonly gateway: PaseoHostGateway;

  constructor(private readonly deps: ReconcilerDeps) {
    this.gateway = deps.hostGateway ?? paseoHostGateway;
  }

  private env(): Record<string, string | undefined> {
    return this.deps.env ?? process.env;
  }

  /** Loads only the requested active (non-deleted) task IDs via indexed lookup, with safe fallbacks for minimal mocks. */
  async loadActiveItemsByIds(ids: ReadonlySet<string>): Promise<Map<string, BoardItem>> {
    const out = new Map<string, BoardItem>();
    if (ids.size === 0) return out;
    const boards = this.deps.boards as Partial<Pick<BoardStore, "getItemsByIds" | "getItem" | "readAll">>;
    if (typeof boards.getItemsByIds === "function") {
      const hits = await boards.getItemsByIds(ids, { includeDeleted: false }).catch(() => new Map());
      for (const [id, entry] of hits) {
        if (entry.item.deletedAt === null) out.set(id, entry.item);
      }
      return out;
    }
    if (typeof boards.getItem === "function") {
      const hits = await Promise.all([...ids].map(id => boards.getItem!(id).catch(() => null)));
      for (const hit of hits) {
        if (hit && hit.item.deletedAt === null) out.set(hit.item.id, hit.item);
      }
      return out;
    }
    if (typeof boards.readAll === "function") {
      const snapshots = await boards.readAll().catch(() => []);
      for (const board of snapshots) {
        for (const item of board.items) {
          if (item.deletedAt === null && ids.has(item.id)) out.set(item.id, item);
        }
      }
    }
    return out;
  }

  async probeWorkspace(
    workspaceId: string,
    agentId: string | undefined,
    paseo: Paseo | undefined,
    opts: { dryRun?: boolean; skipIfBotSession?: boolean } = {},
  ): Promise<WorkspaceProbe> {
    const [linkIndex, legacyTaskIds] = await Promise.all([
      this.deps.links.snapshotIndex(),
      this.deps.launchTaskIdsForWorkspace ? this.deps.launchTaskIdsForWorkspace(workspaceId).catch(() => []) : Promise.resolve([]),
    ]);

    const taskIdSet = new Set<string>([...(linkIndex.tasksBySpace.get(workspaceId) ?? []), ...legacyTaskIds]);
    const fetchedItems = taskIdSet.size > 0
      ? await this.deps.boards.getItemsByIds(taskIdSet, { includeDeleted: false }).catch(() => new Map<string, { item: BoardItem; projectId: string }>())
      : new Map<string, { item: BoardItem; projectId: string }>();
    const linkedTasks = [...fetchedItems.values()]
      .map(entry => entry.item)
      .filter((t): t is BoardItem => t.deletedAt === null && t.kind === "task")
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

    let cwd: string | null = null;
    let repoId: string | null = null;
    let workspaceMetaHead: string | null = null;
    let workspaceMetadata: Record<string, unknown> | null = null;
    let resolvedAgentId = agentId ?? null;
    let agentLabels: Record<string, string> | null = null;
    let agentStatus: string | null = null;
    let agentMetadata: Record<string, unknown> | null = null;
    let sawExecToolCall = false;
    let lastToolCallFailed = false;
    let lastExecFailed = false;
    let lastFailureDetail: string | null = null;
    const excerpts: TurnExcerpt[] = [];
    const runtimePaseo = paseo as unknown as ReconcilerPaseoRuntime | undefined;

    if (runtimePaseo) {
      // Multi-tier workspace hydration (cached ref -> list -> ref.refresh -> get -> loopback daemon).
      const wsSnap = await this.gateway.hydrateWorkspace(paseo, workspaceId, {
        strategy: "list-first",
        timeoutMs: 2_000,
        listTimeoutMs: 4_000,
      });
      cwd = wsSnap.workspaceDirectory ?? wsSnap.projectRootPath ?? null;
      repoId = wsSnap.projectId ?? null;
      workspaceMetadata = wsSnap.metadata;
      const rawHead = workspaceMetadata?.[WORKSPACE_META_KEYS.LAST_HEAD];
      if (typeof rawHead === "string" && rawHead.trim()) {
        workspaceMetaHead = rawHead.trim();
      }

      // Early zero-side-effect exit for bot-owned workspaces (`paseo-bot.kind`) before any agent/timeline/git/design probes.
      if (opts.skipIfBotSession && isBotInternalWorkspaceMetadata(workspaceMetadata)) {
        return {
          workspaceId,
          agentId: resolvedAgentId,
          agentLabels,
          agentMetadata,
          workspaceMetadata,
          skippedBotSession: true,
          cwd,
          repoId,
          git: null,
          commitChanged: false,
          excerpts: [],
          linkedTasks,
          linkedDesigns: [],
        };
      }

      if (runtimePaseo.agents?.list) {
        const listed = await this.gateway.listAgents(paseo, {
          includeArchived: false,
          pageLimit: 200,
          timeoutMs: 4_000,
        });
        if (listed.ok) {
          const candidate = resolvedAgentId
            ? listed.agents.find(a => a.id === resolvedAgentId)
            : listed.agents
                .filter(a => a.workspaceId === workspaceId && !isSubagentLike(a))
                .sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""))[0];
          if (candidate) {
            resolvedAgentId ??= candidate.id;
            if (!cwd && candidate.cwd) cwd = candidate.cwd;
            if (candidate.status) agentStatus = candidate.status;
            if (candidate.labels) agentLabels = { ...candidate.labels };
            if (candidate.metadata) agentMetadata = candidate.metadata;
          }
        }
      }

      if (resolvedAgentId && runtimePaseo.agents?.ref) {
        try {
          const handle = runtimePaseo.agents.ref(resolvedAgentId);
          const currentSnap = handle?.current?.() ?? null;
          if (!agentMetadata) {
            const currentMeta = currentSnap?.metadata ?? handle?.metadata ?? null;
            if (currentMeta && typeof currentMeta === "object") agentMetadata = currentMeta;
          }
          if (!agentLabels && currentSnap?.labels && typeof currentSnap.labels === "object") {
            agentLabels = { ...currentSnap.labels };
          }
          if (!agentStatus && typeof currentSnap?.status === "string") {
            agentStatus = currentSnap.status;
          }
          if (!cwd && typeof currentSnap?.cwd === "string" && currentSnap.cwd.trim()) {
            cwd = currentSnap.cwd.trim();
          }
          // P0-6: Hydrate agent labels/status/cwd/metadata for projectless Spaces omitted from `agents.list()`.
          if ((!agentLabels || !agentStatus || !cwd) && handle) {
            const hydrated = await this.gateway.inspectAgent(paseo, resolvedAgentId, {
              timeoutMs: 3_000,
              fallbackToList: false,
            });
            if (hydrated) {
              if (!agentLabels && hydrated.labels) agentLabels = { ...hydrated.labels };
              if (!agentStatus && hydrated.status) agentStatus = hydrated.status;
              if (!cwd && hydrated.cwd) cwd = hydrated.cwd;
              if (!agentMetadata && hydrated.metadata) agentMetadata = hydrated.metadata;
            }
          }
          // Early zero-side-effect exit once bot control or IM subagent identity is known, BEFORE timeline/git/LAST_HEAD/design scans.
          if (
            opts.skipIfBotSession
            && (isBotControlIdentity(agentLabels, agentMetadata) || isImSubagentIdentity(agentLabels, agentMetadata))
          ) {
            return {
              workspaceId,
              agentId: resolvedAgentId,
              agentLabels,
              agentMetadata,
              workspaceMetadata,
              skippedBotSession: true,
              cwd,
              repoId,
              git: null,
              commitChanged: false,
              excerpts: [],
              linkedTasks,
              linkedDesigns: [],
            };
          }
          if (typeof handle?.timeline?.refetch === "function") {
            const page = await withTimeout(
              Promise.resolve(handle.timeline.refetch({ direction: "tail", limit: 24, projection: "projected", wholeTurns: true })),
              5_000,
            ) as { entries?: unknown[]; rows?: unknown[]; agent?: unknown } | null;
            if (page?.agent && typeof page.agent === "object") {
              const pageAgent = page.agent as {
                labels?: Record<string, string> | null;
                status?: string | null;
                metadata?: Record<string, unknown> | null;
                cwd?: string | null;
              };
              if (!agentLabels && pageAgent.labels && typeof pageAgent.labels === "object") {
                agentLabels = { ...pageAgent.labels };
              }
              if (!agentStatus && typeof pageAgent.status === "string" && pageAgent.status.trim()) {
                agentStatus = pageAgent.status;
              }
              if (!agentMetadata && pageAgent.metadata && typeof pageAgent.metadata === "object") {
                agentMetadata = pageAgent.metadata;
              }
              if (!cwd && typeof pageAgent.cwd === "string" && pageAgent.cwd.trim()) {
                cwd = pageAgent.cwd.trim();
              }
            }
            for (const row of page?.entries ?? page?.rows ?? []) {
              const item = (row as { item?: Record<string, unknown> } | null)?.item;
              if (!item) continue;
              if (item.type === "user_message" && typeof item.text === "string" && item.text.trim()) {
                excerpts.push({ role: "user", text: item.text.trim().slice(0, 800) });
              } else if (item.type === "assistant_message" && typeof item.text === "string" && item.text.trim()) {
                excerpts.push({ role: "assistant", text: item.text.trim().slice(0, 1600) });
              } else if (
                item.type === "tool_result"
                || item.type === "tool_call"
                || item.type === "tool"
                || item.type === "command_execution"
                || item.type === "mcp_tool_call"
              ) {
                const toolName =
                  (typeof item.name === "string" ? item.name : null)
                  ?? (typeof item.toolName === "string" ? item.toolName : null)
                  ?? (typeof item.tool === "string" ? item.tool : null)
                  ?? "";
                const detail = item.detail && typeof item.detail === "object" ? (item.detail as Record<string, unknown>) : null;
                const detailType = typeof detail?.type === "string" ? detail.type.toLowerCase() : "";
                // P1-B: Real Paseo projected `ToolCallTimelineItem` carries structured `detail.type` (`read|search|fetch` vs `shell|edit|write`).
                const isReadOnlyTool =
                  detailType === "read" || detailType === "search" || detailType === "fetch"
                    ? true
                    : detailType === "shell" || detailType === "edit" || detailType === "write" || detailType === "worktree_setup"
                      ? false
                      : item.type !== "command_execution" && Boolean(toolName) && READ_ONLY_TOOL_RE.test(toolName);
                const nestedResult = item.result && typeof item.result === "object" ? (item.result as Record<string, unknown>) : null;
                const detailExitCode = typeof detail?.exitCode === "number" ? detail.exitCode : null;
                const failed =
                  item.isError === true
                  || item.status === "error"
                  || item.status === "failed"
                  || Boolean(item.error)
                  || (typeof item.exitCode === "number" && item.exitCode !== 0)
                  || (detailExitCode !== null && detailExitCode !== 0)
                  || nestedResult?.isError === true;
                lastToolCallFailed = failed;
                if (!isReadOnlyTool) {
                  sawExecToolCall = true;
                  lastExecFailed = failed;
                }
                if (failed) {
                  const detailCommand = typeof detail?.command === "string" && detail.command.trim() ? detail.command.trim() : null;
                  const detailOutput = typeof detail?.output === "string" && detail.output.trim() ? detail.output.trim() : null;
                  const rawErr =
                    (typeof item.error === "string" ? item.error : null)
                    ?? (item.error && typeof item.error === "object" && typeof (item.error as { message?: unknown }).message === "string"
                      ? (item.error as { message: string }).message
                      : null)
                    ?? (typeof item.text === "string" ? item.text : null)
                    ?? (typeof nestedResult?.text === "string" ? nestedResult.text : null)
                    ?? (detailExitCode !== null && detailExitCode !== 0
                      ? (detailOutput
                          ? `${detailCommand ? `${detailCommand} ` : ""}(exit ${detailExitCode}): ${detailOutput}`
                          : `${detailCommand ?? (toolName || "shell")} exited with code ${detailExitCode}`)
                      : null)
                    ?? (toolName ? `tool ${toolName} failed` : "tool call failed");
                  lastFailureDetail = rawErr.trim().slice(0, 200);
                } else if (!isReadOnlyTool) {
                  // Only a subsequent successful execution/verification tool call clears a prior execution failure.
                  lastFailureDetail = null;
                }
              } else if (item.type === "error" || item.type === "turn_error") {
                lastToolCallFailed = true;
                lastExecFailed = true;
                const rawErr =
                  (typeof item.message === "string" ? item.message : null)
                  ?? (typeof item.text === "string" ? item.text : null)
                  ?? "turn execution error";
                lastFailureDetail = rawErr.trim().slice(0, 200);
              }
            }
            // P2: `PaseoAgentHandle.current()` is populated after `timeline.refetch()`; re-read to backfill labels/status/metadata.
            const afterTimelineSnap = handle?.current?.() ?? null;
            if (afterTimelineSnap) {
              if (!agentLabels && afterTimelineSnap.labels && typeof afterTimelineSnap.labels === "object") {
                agentLabels = { ...afterTimelineSnap.labels };
              }
              if (!agentStatus && typeof afterTimelineSnap.status === "string") {
                agentStatus = afterTimelineSnap.status;
              }
              if (!cwd && typeof afterTimelineSnap.cwd === "string" && afterTimelineSnap.cwd.trim()) {
                cwd = afterTimelineSnap.cwd.trim();
              }
              if (!agentMetadata && afterTimelineSnap.metadata && typeof afterTimelineSnap.metadata === "object") {
                agentMetadata = afterTimelineSnap.metadata;
              }
            }
          }
        } catch { /* ignore timeline fetch error */ }
      }
    }

    // Re-check after timeline refetch backfill before running git / LAST_HEAD / design scans.
    if (
      opts.skipIfBotSession
      && (isBotControlIdentity(agentLabels, agentMetadata) || isImSubagentIdentity(agentLabels, agentMetadata))
    ) {
      return {
        workspaceId,
        agentId: resolvedAgentId,
        agentLabels,
        agentMetadata,
        workspaceMetadata,
        skippedBotSession: true,
        cwd,
        repoId,
        git: null,
        commitChanged: false,
        excerpts: [],
        linkedTasks,
        linkedDesigns: [],
      };
    }

    const git = cwd ? await (this.deps.probeGit ?? defaultProbeGit)(cwd) : null;
    const cursorHead = [...linkedTasks]
      .filter(task => Boolean(task.reconcileCursor?.headCommit))
      .sort((a, b) => (b.reconcileCursor?.at ?? "").localeCompare(a.reconcileCursor?.at ?? ""))[0]
      ?.reconcileCursor?.headCommit ?? null;
    const prevHead = this.lastHeadByWorkspace.get(workspaceId) ?? workspaceMetaHead ?? cursorHead ?? undefined;
    let commitChanged = Boolean(git?.headCommit && prevHead && git.headCommit !== prevHead);
    let effectivePrevHead: string | null = prevHead ?? null;
    if (!commitChanged && !prevHead && git?.headCommit && cwd) {
      // P0-5 first-turn fallback: if no LAST_HEAD existed yet, check whether HEAD is ahead of default baseline with a recent commit.
      const earliestTaskCreatedAt = linkedTasks.length > 0
        ? [...linkedTasks].map(t => t.createdAt).sort()[0] ?? null
        : null;
      const firstTurn = await detectFirstTurnBaselineAhead(cwd, earliestTaskCreatedAt, git.branch).catch(() => ({ ahead: false, baseRef: null }));
      if (firstTurn.ahead) {
        commitChanged = true;
        effectivePrevHead = firstTurn.baseRef;
      }
    }
    if (!opts.dryRun && git?.headCommit) {
      if (this.lastHeadByWorkspace.size >= 256 && !this.lastHeadByWorkspace.has(workspaceId)) {
        const oldest = this.lastHeadByWorkspace.keys().next().value;
        if (oldest) this.lastHeadByWorkspace.delete(oldest);
      }
      this.lastHeadByWorkspace.set(workspaceId, git.headCommit);
      if (paseo && workspaceMetaHead !== git.headCommit) {
        await syncWorkspaceMetadataSafe(paseo, workspaceId, {
          [WORKSPACE_META_KEYS.LAST_HEAD]: git.headCommit,
        }).catch(() => undefined);
      }
    }

    // Collect designs attached to this Space or its linked tasks. Directory-key matches (`cwdKey`) are only
    // included when they are NOT already owned by another unrelated task, preventing cross-task hijacking in shared repos.
    const designRefSet = new Set<string>(linkIndex.designsBySpace.get(workspaceId) ?? []);
    for (const task of linkedTasks) {
      for (const link of linkIndex.designsByTask.get(task.id) ?? []) designRefSet.add(link.designId);
    }
    const root = designLibraryRoot(this.env());
    const cwdKey = cwd && !cwd.startsWith("pn:") ? keyFromDirectory(cwd) : null;
    const targetKeys = new Set<string>();
    for (const ref of designRefSet) {
      const parsed = parseDesignRef(ref);
      if (parsed && parsed.key !== "reports") targetKeys.add(parsed.key);
    }
    if (cwdKey && cwdKey !== "reports") targetKeys.add(cwdKey);
    const [allDesigns, meta] = targetKeys.size > 0
      ? await Promise.all([
          listDesignsForKeys([...targetKeys], { root }).catch(() => []),
          readDesignMeta(this.env()).catch(() => ({} as Record<string, DesignMeta>)),
        ])
      : [[], {} as Record<string, DesignMeta>];
    const linkedDesigns: WorkspaceProbe["linkedDesigns"] = [];
    for (const entry of allDesigns) {
      if (entry.key === "reports") continue;
      const ref = designRef(entry.key, entry.slug);
      if (meta[ref]?.archived) continue;
      const directMatch = designRefSet.has(ref);
      const cwdMatch = Boolean(cwdKey) && entry.key === cwdKey;
      if (!directMatch && !cwdMatch) continue;
      if (!directMatch && cwdMatch) {
        const ownerTaskIds = new Set<string>((linkIndex.tasksByDesign.get(ref) ?? []).map(t => t.taskId));
        if (meta[ref]?.noteId) ownerTaskIds.add(meta[ref]!.noteId!);
        const ownedElsewhere = [...ownerTaskIds].some(id => !taskIdSet.has(id));
        if (ownedElsewhere) continue;
      }
      const dir = path.join(root, entry.key, entry.slug);
      const state = await readDesignState(dir).catch(() => null);
      if (!state) continue;
      linkedDesigns.push({ designId: ref, key: entry.key, slug: entry.slug, dir, title: entry.title, workflow: state.workflow });
    }

    if (!sawExecToolCall && !lastExecFailed) {
      const needsMeta = agentMetadata?.[AGENT_META_KEYS.NEEDS_YOU];
      const needsError = Boolean(needsMeta && typeof needsMeta === "object" && (needsMeta as { reason?: unknown }).reason === "error");
      if (agentStatus === "error" || agentStatus === "failed" || needsError) {
        lastToolCallFailed = true;
        lastExecFailed = true;
        lastFailureDetail = "Latest agent execution ended with error";
      }
    }
    if (lastExecFailed) lastToolCallFailed = true;

    const precomputedStatus = git ? gitStatusEntriesByProbe.get(git) : undefined;
    const gitSignals = cwd
      ? await probeGitVerificationSignals(cwd, {
          commitChanged,
          prevHead: effectivePrevHead,
          ...(precomputedStatus !== undefined ? { precomputedStatus } : {}),
        }).catch(() => ({ deletedTestFiles: [], addedTestSkips: [] }))
      : { deletedTestFiles: [], addedTestSkips: [] };
    const rawExpects = agentLabels?.[LABEL_EXPECTS_CODE_CHANGE];
    const expectsCodeChangeLabel = rawExpects === "true" ? true : rawExpects === "false" ? false : null;
    const hasNewCommit = commitChanged;
    const hasGitDiff = Boolean(git && git.changedFiles > 0);
    const deterministicFacts: DeterministicVerificationFacts = {
      hasEffectiveCodeChange: hasNewCommit || hasGitDiff,
      hasNewCommit,
      hasGitDiff,
      lastToolCallFailed,
      lastExecFailed,
      lastFailureDetail,
      deletedTestFiles: gitSignals.deletedTestFiles,
      addedTestSkips: gitSignals.addedTestSkips,
      expectsCodeChangeLabel,
    };

    const probe: WorkspaceProbe = {
      workspaceId,
      agentId: resolvedAgentId,
      agentLabels,
      agentMetadata,
      workspaceMetadata,
      cwd,
      repoId,
      git,
      commitChanged,
      deterministicFacts,
      excerpts: excerpts.slice(-8),
      linkedTasks,
      linkedDesigns,
    };

    if (this.deps.probeDeterministicFacts) {
      const override = await this.deps.probeDeterministicFacts(probe).catch(() => null);
      if (override) {
        const merged: DeterministicVerificationFacts = {
          ...deterministicFacts,
          ...override,
        };
        if (override.lastExecFailed === undefined && override.lastToolCallFailed !== undefined) {
          merged.lastExecFailed = override.lastToolCallFailed;
        }
        if (override.lastToolCallFailed === undefined && override.lastExecFailed !== undefined) {
          merged.lastToolCallFailed = override.lastExecFailed;
        }
        if (override.hasEffectiveCodeChange === undefined) {
          merged.hasEffectiveCodeChange = merged.hasNewCommit || merged.hasGitDiff;
        }
        probe.deterministicFacts = merged;
      }
    }

    return probe;
  }

  clear(): void {
    this.lastHeadByWorkspace.clear();
  }
}
