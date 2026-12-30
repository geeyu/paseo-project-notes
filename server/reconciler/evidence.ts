import path from "node:path";
import { designRef, parseDesignRef } from "../../shared/links";
import type { BoardItem } from "../../shared/schema";
import { AGENT_META_KEYS, WORKSPACE_META_KEYS } from "../../shared/space-checklist-schema";
import { keyFromDirectory } from "../canvas/paths";
import { designLibraryRoot, listDesignsForKeys, readDesignMeta, readDesignState, type DesignMeta } from "../design-library";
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
import { syncWorkspaceMetadataSafe } from "../workspace-sync";
import { READ_ONLY_TOOL_RE, type DeterministicVerificationFacts, type GitProbe, type Paseo, type ReconcilerDeps, type TurnExcerpt, type WorkspaceProbe } from "./types";
import { detectFirstTurnBaselineAhead, gitExecOpts, parseGitStatusPorcelainV2, probeGitVerificationSignals, runGitLimited, type PrecomputedGitStatusEntry } from "./verification";

const gitStatusEntriesByProbe = new WeakMap<GitProbe, PrecomputedGitStatusEntry[]>();
const TOOL_ITEM_TYPES = new Set(["tool_result", "tool_call", "tool", "command_execution", "mcp_tool_call"]);
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

/** Runs a consolidated `git status --porcelain=v2 --branch -unormal` probe (plus recent commits when clean). */
export async function defaultProbeGit(cwd: string): Promise<GitProbe | null> {
  if (!cwd || cwd.startsWith("pn:")) return null;
  try {
    const opts = gitExecOpts(cwd);
    const statusRes = await runGitLimited(["-c", "core.quotepath=false", "-c", "color.ui=false", "status", "--porcelain=v2", "--branch", "-unormal"], opts).catch(() => null);
    if (!statusRes) return null;
    const parsed = parseGitStatusPorcelainV2(statusRes.stdout ?? "");
    let recentCommits: string[] | undefined;
    if (parsed.entries.length === 0) {
      const logRes = await runGitLimited(["log", "-n", "3", "--stat", "--oneline"], opts).catch(() => null);
      const lines = (logRes?.stdout ?? "").split("\n").map(l => l.trim()).filter(Boolean).slice(0, 24);
      if (lines.length > 0) recentCommits = lines;
    }
    const probe: GitProbe = {
      branch: parsed.branch, headCommit: parsed.headCommit, changedFiles: parsed.entries.length,
      changedPaths: parsed.entries.map(e => e.path).filter(Boolean).slice(0, 30),
      ...(recentCommits ? { recentCommits } : {}), repoName: path.basename(cwd) || null,
    };
    gitStatusEntriesByProbe.set(probe, parsed.entries);
    return probe;
  } catch { return null; }
}

interface TimelineScanResult {
  excerpts: TurnExcerpt[]; sawExecToolCall: boolean; lastToolCallFailed: boolean; lastExecFailed: boolean; lastFailureDetail: string | null;
}

function scanTimelineEntries(entries: readonly unknown[]): TimelineScanResult {
  const excerpts: TurnExcerpt[] = [];
  let sawExecToolCall = false, lastToolCallFailed = false, lastExecFailed = false, lastFailureDetail: string | null = null;

  for (const row of entries) {
    const item = (row as { item?: Record<string, unknown> } | null)?.item;
    if (!item) continue;
    if (item.type === "user_message" && str(item.text)) {
      excerpts.push({ role: "user", text: str(item.text)!.slice(0, 800) });
    } else if (item.type === "assistant_message" && str(item.text)) {
      excerpts.push({ role: "assistant", text: str(item.text)!.slice(0, 1600) });
    } else if (typeof item.type === "string" && TOOL_ITEM_TYPES.has(item.type)) {
      const toolName = str(item.name) ?? str(item.toolName) ?? str(item.tool) ?? "";
      const detail = item.detail && typeof item.detail === "object" ? (item.detail as Record<string, unknown>) : null;
      const detailType = (str(detail?.type) ?? "").toLowerCase();
      const isReadOnly = detailType === "read" || detailType === "search" || detailType === "fetch"
        ? true
        : detailType === "shell" || detailType === "edit" || detailType === "write" || detailType === "worktree_setup"
          ? false
          : item.type !== "command_execution" && Boolean(toolName) && READ_ONLY_TOOL_RE.test(toolName);
      const nested = item.result && typeof item.result === "object" ? (item.result as Record<string, unknown>) : null;
      const detailExit = typeof detail?.exitCode === "number" ? detail.exitCode : null;
      const failed = item.isError === true || item.status === "error" || item.status === "failed" || Boolean(item.error)
        || (typeof item.exitCode === "number" && item.exitCode !== 0) || (detailExit !== null && detailExit !== 0) || nested?.isError === true;
      lastToolCallFailed = failed;
      if (!isReadOnly) { sawExecToolCall = true; lastExecFailed = failed; }
      if (failed) {
        const cmd = str(detail?.command), out = str(detail?.output);
        const errMsg = item.error && typeof item.error === "object" ? str((item.error as { message?: unknown }).message) : null;
        const rawErr = str(item.error) ?? errMsg ?? str(item.text) ?? str(nested?.text)
          ?? (detailExit !== null && detailExit !== 0
            ? (out ? `${cmd ? `${cmd} ` : ""}(exit ${detailExit}): ${out}` : `${cmd ?? (toolName || "shell")} exited with code ${detailExit}`)
            : null)
          ?? (toolName ? `tool ${toolName} failed` : "tool call failed");
        lastFailureDetail = rawErr.slice(0, 200);
      } else if (!isReadOnly) {
        lastFailureDetail = null;
      }
    } else if (item.type === "error" || item.type === "turn_error") {
      lastToolCallFailed = true; lastExecFailed = true;
      lastFailureDetail = (str(item.message) ?? str(item.text) ?? "turn execution error").slice(0, 200);
    }
  }
  return { excerpts, sawExecToolCall, lastToolCallFailed, lastExecFailed, lastFailureDetail };
}

export class EvidenceCollector {
  private readonly lastHeadByWorkspace = new Map<string, string>();
  private readonly gateway: PaseoHostGateway;

  constructor(private readonly deps: ReconcilerDeps) {
    this.gateway = deps.hostGateway ?? paseoHostGateway;
  }

  private env(): Record<string, string | undefined> { return this.deps.env ?? process.env; }

  async loadActiveItemsByIds(ids: ReadonlySet<string>): Promise<Map<string, BoardItem>> {
    const out = new Map<string, BoardItem>();
    if (ids.size === 0) return out;
    const boards = this.deps.boards as Partial<Pick<BoardStore, "getItemsByIds" | "getItem" | "readAll">>;
    if (typeof boards.getItemsByIds === "function") {
      for (const [id, e] of await boards.getItemsByIds(ids, { includeDeleted: false }).catch(() => new Map())) if (e.item.deletedAt === null) out.set(id, e.item);
    } else if (typeof boards.getItem === "function") {
      for (const h of await Promise.all([...ids].map(id => boards.getItem!(id).catch(() => null)))) if (h && h.item.deletedAt === null) out.set(h.item.id, h.item);
    } else if (typeof boards.readAll === "function") {
      for (const b of await boards.readAll().catch(() => [])) for (const item of b.items) if (item.deletedAt === null && ids.has(item.id)) out.set(item.id, item);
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
    const fetched = taskIdSet.size > 0
      ? await this.deps.boards.getItemsByIds(taskIdSet, { includeDeleted: false }).catch(() => new Map<string, { item: BoardItem; projectId: string }>())
      : new Map<string, { item: BoardItem; projectId: string }>();
    const linkedTasks = [...fetched.values()].map(e => e.item)
      .filter((t): t is BoardItem => t.deletedAt === null && t.kind === "task")
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

    let cwd: string | null = null, repoId: string | null = null, workspaceMetaHead: string | null = null;
    let workspaceMetadata: Record<string, unknown> | null = null, resolvedAgentId = agentId ?? null;
    let agentLabels: Record<string, string> | null = null, agentStatus: string | null = null, agentMetadata: Record<string, unknown> | null = null;
    let scan: TimelineScanResult = { excerpts: [], sawExecToolCall: false, lastToolCallFailed: false, lastExecFailed: false, lastFailureDetail: null };

    const mergeAgent = (s: { labels?: Record<string, string> | null; status?: string | null; cwd?: string | null; metadata?: Record<string, unknown> | null } | null | undefined) => {
      if (!s) return;
      if (!agentLabels && s.labels) agentLabels = { ...s.labels };
      if (!agentStatus && s.status) agentStatus = s.status;
      if (!cwd && s.cwd) cwd = s.cwd;
      if (!agentMetadata && s.metadata) agentMetadata = s.metadata;
    };
    const isBotIdentity = () => isBotControlIdentity(agentLabels, agentMetadata) || isImSubagentIdentity(agentLabels, agentMetadata);
    const botSkipped = (): WorkspaceProbe => ({
      workspaceId, agentId: resolvedAgentId, agentLabels, agentMetadata, workspaceMetadata,
      skippedBotSession: true, cwd, repoId, git: null, commitChanged: false, excerpts: [], linkedTasks, linkedDesigns: [],
    });

    if (paseo) {
      const wsSnap = await this.gateway.hydrateWorkspace(paseo, workspaceId, { strategy: "list-first", timeoutMs: 2_000, listTimeoutMs: 4_000 });
      cwd = wsSnap.workspaceDirectory ?? wsSnap.projectRootPath ?? null;
      repoId = wsSnap.projectId ?? null;
      workspaceMetadata = wsSnap.metadata;
      workspaceMetaHead = str(workspaceMetadata?.[WORKSPACE_META_KEYS.LAST_HEAD]);
      if (opts.skipIfBotSession && isBotInternalWorkspaceMetadata(workspaceMetadata)) return botSkipped();

      const listed = await this.gateway.listAgents(paseo, { includeArchived: false, pageLimit: 200, timeoutMs: 4_000 });
      if (listed.ok) {
        const cand = resolvedAgentId
          ? listed.agents.find(a => a.id === resolvedAgentId)
          : listed.agents.filter(a => a.workspaceId === workspaceId && !isSubagentLike(a)).sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""))[0];
        if (cand) { resolvedAgentId ??= cand.id; mergeAgent(cand); }
      }
      if (resolvedAgentId) {
        try {
          mergeAgent(this.gateway.readAgentCachedSnapshot(paseo, resolvedAgentId));
          if (!agentLabels || !agentStatus || !cwd) mergeAgent(await this.gateway.inspectAgent(paseo, resolvedAgentId, { timeoutMs: 3_000, fallbackToList: false }));
          if (opts.skipIfBotSession && isBotIdentity()) return botSkipped();
          const page = await this.gateway.refetchAgentTimeline(paseo, resolvedAgentId, { direction: "tail", limit: 24, projection: "projected", wholeTurns: true, timeoutMs: 5_000 });
          if (page) { mergeAgent(page.agent); scan = scanTimelineEntries(page.entries); mergeAgent(page.afterCurrent); }
        } catch { /* ignore */ }
      }
    }
    if (opts.skipIfBotSession && isBotIdentity()) return botSkipped();

    const git = cwd ? await (this.deps.probeGit ?? defaultProbeGit)(cwd) : null;
    const cursorHead = [...linkedTasks].filter(t => Boolean(t.reconcileCursor?.headCommit))
      .sort((a, b) => (b.reconcileCursor?.at ?? "").localeCompare(a.reconcileCursor?.at ?? ""))[0]?.reconcileCursor?.headCommit ?? null;
    const prevHead = this.lastHeadByWorkspace.get(workspaceId) ?? workspaceMetaHead ?? cursorHead ?? undefined;
    let commitChanged = Boolean(git?.headCommit && prevHead && git.headCommit !== prevHead);
    let effectivePrevHead: string | null = prevHead ?? null;
    if (!commitChanged && !prevHead && git?.headCommit && cwd) {
      const earliest = linkedTasks.length > 0 ? [...linkedTasks].map(t => t.createdAt).sort()[0] ?? null : null;
      const ft = await detectFirstTurnBaselineAhead(cwd, earliest, git.branch).catch(() => ({ ahead: false, baseRef: null }));
      if (ft.ahead) { commitChanged = true; effectivePrevHead = ft.baseRef; }
    }
    if (!opts.dryRun && git?.headCommit) {
      if (this.lastHeadByWorkspace.size >= 256 && !this.lastHeadByWorkspace.has(workspaceId)) {
        const oldest = this.lastHeadByWorkspace.keys().next().value;
        if (oldest) this.lastHeadByWorkspace.delete(oldest);
      }
      this.lastHeadByWorkspace.set(workspaceId, git.headCommit);
      if (paseo && workspaceMetaHead !== git.headCommit) {
        await syncWorkspaceMetadataSafe(paseo, workspaceId, { [WORKSPACE_META_KEYS.LAST_HEAD]: git.headCommit }).catch(() => undefined);
      }
    }

    const designRefSet = new Set<string>(linkIndex.designsBySpace.get(workspaceId) ?? []);
    for (const task of linkedTasks) for (const l of linkIndex.designsByTask.get(task.id) ?? []) designRefSet.add(l.designId);
    const root = designLibraryRoot(this.env()), cwdKey = cwd && !cwd.startsWith("pn:") ? keyFromDirectory(cwd) : null;
    const targetKeys = new Set<string>();
    for (const ref of designRefSet) { const p = parseDesignRef(ref); if (p && p.key !== "reports") targetKeys.add(p.key); }
    if (cwdKey && cwdKey !== "reports") targetKeys.add(cwdKey);
    const [allDesigns, meta] = targetKeys.size > 0
      ? await Promise.all([listDesignsForKeys([...targetKeys], { root }).catch(() => []), readDesignMeta(this.env()).catch(() => ({} as Record<string, DesignMeta>))])
      : [[], {} as Record<string, DesignMeta>];

    const linkedDesigns: WorkspaceProbe["linkedDesigns"] = [];
    for (const entry of allDesigns) {
      if (entry.key === "reports") continue;
      const ref = designRef(entry.key, entry.slug);
      if (meta[ref]?.archived) continue;
      const direct = designRefSet.has(ref), cwdMatch = Boolean(cwdKey) && entry.key === cwdKey;
      if (!direct && !cwdMatch) continue;
      if (!direct && cwdMatch) {
        const owners = new Set<string>((linkIndex.tasksByDesign.get(ref) ?? []).map(t => t.taskId));
        if (meta[ref]?.noteId) owners.add(meta[ref]!.noteId!);
        if ([...owners].some(id => !taskIdSet.has(id))) continue;
      }
      const dir = path.join(root, entry.key, entry.slug), state = await readDesignState(dir).catch(() => null);
      if (state) linkedDesigns.push({ designId: ref, key: entry.key, slug: entry.slug, dir, title: entry.title, workflow: state.workflow });
    }

    let { lastToolCallFailed, lastExecFailed, lastFailureDetail } = scan;
    if (!scan.sawExecToolCall && !lastExecFailed) {
      const needs = agentMetadata?.[AGENT_META_KEYS.NEEDS_YOU];
      const needsErr = Boolean(needs && typeof needs === "object" && (needs as { reason?: unknown }).reason === "error");
      if (agentStatus === "error" || agentStatus === "failed" || needsErr) {
        lastToolCallFailed = true; lastExecFailed = true; lastFailureDetail = "Latest agent execution ended with error";
      }
    }
    if (lastExecFailed) lastToolCallFailed = true;

    const precomputedStatus = git ? gitStatusEntriesByProbe.get(git) : undefined;
    const gitSignals = cwd
      ? await probeGitVerificationSignals(cwd, { commitChanged, prevHead: effectivePrevHead, ...(precomputedStatus !== undefined ? { precomputedStatus } : {}) })
          .catch(() => ({ deletedTestFiles: [], addedTestSkips: [] }))
      : { deletedTestFiles: [], addedTestSkips: [] };
    const rawExpects = agentLabels?.[LABEL_EXPECTS_CODE_CHANGE];
    const hasNewCommit = commitChanged, hasGitDiff = Boolean(git && git.changedFiles > 0);
    const deterministicFacts: DeterministicVerificationFacts = {
      hasEffectiveCodeChange: hasNewCommit || hasGitDiff, hasNewCommit, hasGitDiff,
      lastToolCallFailed, lastExecFailed, lastFailureDetail,
      deletedTestFiles: gitSignals.deletedTestFiles, addedTestSkips: gitSignals.addedTestSkips,
      expectsCodeChangeLabel: rawExpects === "true" ? true : rawExpects === "false" ? false : null,
    };

    const probe: WorkspaceProbe = {
      workspaceId, agentId: resolvedAgentId, agentLabels, agentMetadata, workspaceMetadata,
      cwd, repoId, git, commitChanged, deterministicFacts, excerpts: scan.excerpts.slice(-8), linkedTasks, linkedDesigns,
    };
    if (this.deps.probeDeterministicFacts) {
      const ov = await this.deps.probeDeterministicFacts(probe).catch(() => null);
      if (ov) {
        const merged: DeterministicVerificationFacts = { ...deterministicFacts, ...ov };
        if (ov.lastExecFailed === undefined && ov.lastToolCallFailed !== undefined) merged.lastExecFailed = ov.lastToolCallFailed;
        if (ov.lastToolCallFailed === undefined && ov.lastExecFailed !== undefined) merged.lastToolCallFailed = ov.lastExecFailed;
        if (ov.hasEffectiveCodeChange === undefined) merged.hasEffectiveCodeChange = merged.hasNewCommit || merged.hasGitDiff;
        probe.deterministicFacts = merged;
      }
    }
    return probe;
  }

  clear(): void { this.lastHeadByWorkspace.clear(); }
}
