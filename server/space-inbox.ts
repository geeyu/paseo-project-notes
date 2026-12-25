import path from "node:path";
import pLimit from "p-limit";
import { designRef } from "../shared/links";
import type { BoardItem } from "../shared/schema";
import {
  AGENT_META_KEYS,
  WORKSPACE_META_KEYS,
  spaceInboxRpc,
  spaceSummaryDigestSchema,
  type NeedsYouItem,
  type SpaceInboxEntry,
  type SpaceInboxSnapshot,
  type SpaceSummaryDigest,
} from "../shared/space-checklist";
import { keyFromDirectory } from "./canvas/paths";
import {
  designLibraryRoot,
  listDesigns,
  needsDevSyncFor,
  readDesignMeta,
  readDesignState,
  REPORT_LIBRARY_KEY,
  type DesignMeta,
} from "./design-library";
import type { DesignStatusService } from "./design-status";
import { resolveTaskDevAgentIds } from "./dev-agents";
import type { LaunchService } from "./launch";
import type { LinkIndex, LinkStore } from "./links";
import type { BoardStore } from "./store";
import type { TaxonomyStore } from "./taxonomy";
import { withTimeout } from "./timeout";

export interface SpaceInboxServiceDeps {
  boards: BoardStore;
  taxonomy: TaxonomyStore;
  links: LinkStore;
  launches: LaunchService;
  designs: DesignStatusService;
  env?: Record<string, string | undefined>;
}

interface RawWorkspace {
  id: string;
  name?: string | null;
  title?: string | null;
  projectId?: string | null;
  workspaceDirectory?: string | null;
  projectRootPath?: string | null;
  status?: string | null;
  attention?: string | null;
  attentionReason?: string | null;
  activityAt?: string | null;
  statusEnteredAt?: string | null;
  updatedAt?: string | null;
  archivedAt?: string | null;
  internal?: boolean;
  metadata?: Record<string, unknown> | null;
}

interface RawAgent {
  id: string;
  workspaceId?: string | null;
  title?: string | null;
  status?: string | null;
  attention?: string | null;
  attentionReason?: string | null;
  attentionTimestamp?: string | null;
  pendingPermissions?: unknown[];
  pendingPermissionCount?: number;
  lastError?: unknown;
  archivedAt?: string | null;
  background?: boolean;
  parentAgentId?: string | null;
  labels?: Record<string, string> | null;
  metadata?: Record<string, unknown> | null;
  lastUserMessageAt?: string | null;
  updatedAt?: string | null;
  createdAt?: string | null;
}

interface AggregatedDesign {
  ref: string;
  key: string;
  slug: string;
  title: string;
  lifecycleState: string;
  openDecisions: number;
  needsDevSync: boolean;
  activeBaseline: string | null;
  workingVersion: string | null;
  poolId: string | null;
  workspaceIds: Set<string>;
  taskIds: Set<string>;
  primaryWorkspaceId: string | null;
  primaryTaskId: string | null;
  updatedAt: string;
}

const NEEDS_YOU_SEVERITY: Record<NeedsYouItem["kind"], number> = {
  permission: 0,
  error: 1,
  decision: 2,
  design_review: 3,
  dev_sync: 4,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function parseNeedsYouMeta(
  metadata: Record<string, unknown> | null | undefined,
  key: string,
): { reason?: string; count?: number; at?: string } | null {
  if (!metadata || !isRecord(metadata[key])) return null;
  const raw = metadata[key] as Record<string, unknown>;
  const reason = nonEmptyString(raw.reason) ?? undefined;
  const count = typeof raw.count === "number" && Number.isFinite(raw.count) ? raw.count : undefined;
  const at = nonEmptyString(raw.at) ?? undefined;
  return { reason, count, at };
}

function parseSummaryDigestMeta(metadata: Record<string, unknown> | null | undefined): SpaceSummaryDigest | null {
  if (!metadata) return null;
  const raw = metadata[WORKSPACE_META_KEYS.SUMMARY_DIGEST];
  if (!raw) return null;
  const parsed = spaceSummaryDigestSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

function latestIso(candidates: Array<string | null | undefined>, fallback: string): string {
  let best = "";
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate > best) best = candidate;
  }
  return best || fallback;
}

async function listPaseoWorkspaces(paseo: unknown): Promise<RawWorkspace[]> {
  if (!isRecord(paseo) || !isRecord(paseo.workspaces) || typeof paseo.workspaces.list !== "function") return [];
  try {
    const result = (await withTimeout(
      Promise.resolve((paseo.workspaces.list as (arg: unknown) => unknown)({ page: { limit: 200 } })),
      4_000,
    )) as { entries?: unknown[] } | null;
    if (!Array.isArray(result?.entries)) return [];
    const list: RawWorkspace[] = [];
    for (const raw of result.entries) {
      if (!isRecord(raw)) continue;
      const id = nonEmptyString(raw.id);
      if (!id || raw.internal === true) continue;
      list.push(raw as unknown as RawWorkspace);
    }
    return list;
  } catch {
    return [];
  }
}

async function listPaseoAgents(paseo: unknown): Promise<RawAgent[]> {
  if (!isRecord(paseo) || !isRecord(paseo.agents) || typeof paseo.agents.list !== "function") return [];
  try {
    const result = (await withTimeout(
      Promise.resolve(
        (paseo.agents.list as (arg: unknown) => unknown)({
          filter: { includeArchived: false },
          page: { limit: 200 },
        }),
      ),
      4_000,
    )) as { entries?: unknown[] } | null;
    if (!Array.isArray(result?.entries)) return [];
    const list: RawAgent[] = [];
    for (const rawEntry of result.entries) {
      if (!isRecord(rawEntry)) continue;
      const candidate = isRecord(rawEntry.agent) ? rawEntry.agent : rawEntry;
      const id = nonEmptyString(candidate.id);
      if (!id) continue;
      list.push(candidate as unknown as RawAgent);
    }
    return list;
  } catch {
    return [];
  }
}

function isInteractiveAgent(agent: RawAgent): boolean {
  if (agent.archivedAt) return false;
  if (agent.background) return false;
  if (agent.parentAgentId) return false;
  if (agent.labels?.["paseo.parent-agent-id"]) return false;
  return true;
}

function detectPermissionBlock(agent: RawAgent): { blocked: boolean; count: number; at?: string } {
  const pendingLen = Array.isArray(agent.pendingPermissions) ? agent.pendingPermissions.length : 0;
  const pendingCount = typeof agent.pendingPermissionCount === "number" ? agent.pendingPermissionCount : 0;
  const meta = parseNeedsYouMeta(agent.metadata, AGENT_META_KEYS.NEEDS_YOU);
  const metaPermission = meta?.reason === "permission" && (meta.count === undefined || meta.count > 0);
  const attention = agent.attentionReason ?? agent.attention;
  const isWaitingPermission =
    pendingLen > 0
    || pendingCount > 0
    || attention === "permission"
    || agent.status === "waiting_permission"
    || metaPermission;
  if (!isWaitingPermission) return { blocked: false, count: 0 };
  const count = Math.max(1, pendingLen, pendingCount, meta?.count ?? 0);
  return { blocked: true, count, at: meta?.at ?? agent.attentionTimestamp ?? undefined };
}

function detectErrorBlock(agent: RawAgent): { blocked: boolean; at?: string } {
  const meta = parseNeedsYouMeta(agent.metadata, AGENT_META_KEYS.NEEDS_YOU);
  const metaError = meta?.reason === "error" && (meta.count === undefined || meta.count > 0);
  const attention = agent.attentionReason ?? agent.attention;
  const isErrored =
    agent.status === "error"
    || agent.status === "failed"
    || attention === "error"
    || metaError;
  if (!isErrored) return { blocked: false };
  return { blocked: true, at: meta?.at ?? agent.attentionTimestamp ?? undefined };
}

function agentAttentionLabel(agent: RawAgent | null, workspace: RawWorkspace | null): string | null {
  if (agent) {
    if (detectPermissionBlock(agent).blocked) return "permission";
    if (detectErrorBlock(agent).blocked) return "error";
    const explicit = nonEmptyString(agent.attentionReason) ?? nonEmptyString(agent.attention);
    if (explicit) return explicit;
  }
  return nonEmptyString(workspace?.attentionReason) ?? nonEmptyString(workspace?.attention) ?? null;
}

function agentPriorityScore(agent: RawAgent): number {
  if (detectPermissionBlock(agent).blocked) return 3;
  if (detectErrorBlock(agent).blocked) return 2;
  if (agent.status === "running" || agent.status === "waiting" || agent.status === "initializing") return 1;
  return 0;
}

function agentRecency(agent: RawAgent): string {
  return agent.lastUserMessageAt ?? agent.updatedAt ?? agent.createdAt ?? "";
}

/**
 * Global Space Inbox aggregator: combines per-Space live checklists, linked flat tasks,
 * active designs, and strictly blocking `needsYou` signals with zero idle/unread noise.
 */
export class SpaceInboxService {
  constructor(private readonly deps: SpaceInboxServiceDeps) {}

  private env(): Record<string, string | undefined> {
    return this.deps.env ?? process.env;
  }

  async read(
    input: { poolId?: string | null; workspaceId?: string },
    paseo: unknown,
  ): Promise<SpaceInboxSnapshot> {
    const generatedAt = new Date().toISOString();
    const env = this.env();

    const [
      boards,
      taxonomy,
      linkIdx,
      launchResult,
      paseoWorkspaces,
      paseoAgents,
      libraryEntries,
      designMetas,
    ] = await Promise.all([
      this.deps.boards.readAll().catch(() => []),
      this.deps.taxonomy.read().catch(() => ({ revision: 0, pools: [], filters: [] })),
      this.deps.links.snapshotIndex().catch(() => null as LinkIndex | null),
      this.deps.launches.records().catch(() => ({ revision: "", records: [] })),
      listPaseoWorkspaces(paseo),
      listPaseoAgents(paseo),
      listDesigns({ root: designLibraryRoot(env) }).catch(() => []),
      readDesignMeta(env).catch(() => ({} as Record<string, DesignMeta>)),
    ]);

    const launchRecords = launchResult.records ?? [];
    const poolById = new Map(taxonomy.pools.map(pool => [pool.id, pool]));

    // Active non-deleted tasks indexed by id.
    const activeTasks: BoardItem[] = [];
    const taskById = new Map<string, BoardItem>();
    for (const board of boards) {
      for (const item of board.items) {
        if (item.deletedAt !== null || item.kind !== "task") continue;
        activeTasks.push(item);
        taskById.set(item.id, item);
      }
    }

    const workspaceById = new Map<string, RawWorkspace>();
    for (const ws of paseoWorkspaces) workspaceById.set(ws.id, ws);

    const interactiveAgents = paseoAgents.filter(isInteractiveAgent);
    const activeAgentIds = interactiveAgents.length > 0 ? new Set(interactiveAgents.map(a => a.id)) : null;

    // Pick primary interactive agent per workspace (blocking/running prioritized, then most recent).
    const primaryAgentByWs = new Map<string, RawAgent>();
    for (const agent of interactiveAgents) {
      const wsId = nonEmptyString(agent.workspaceId);
      if (!wsId) continue;
      const existing = primaryAgentByWs.get(wsId);
      if (!existing) {
        primaryAgentByWs.set(wsId, agent);
        continue;
      }
      const nextScore = agentPriorityScore(agent);
      const prevScore = agentPriorityScore(existing);
      if (nextScore > prevScore || (nextScore === prevScore && agentRecency(agent) > agentRecency(existing))) {
        primaryAgentByWs.set(wsId, agent);
      }
    }

    // Collect task IDs per workspace from both links.json and launch records.
    const taskIdsByWs = new Map<string, Set<string>>();
    const addWsTask = (wsId: string, taskId: string) => {
      if (!taskById.has(taskId)) return;
      let set = taskIdsByWs.get(wsId);
      if (!set) { set = new Set(); taskIdsByWs.set(wsId, set); }
      set.add(taskId);
    };
    if (linkIdx) {
      for (const [wsId, taskIds] of linkIdx.tasksBySpace.entries()) {
        for (const taskId of taskIds) addWsTask(wsId, taskId);
      }
    }
    for (const record of launchRecords) {
      if (record.workspaceId && record.itemId) addWsTask(record.workspaceId, record.itemId);
    }

    // Gather all candidate Space IDs (no legacy checklist pollution).
    const candidateWsIds = new Set<string>();
    for (const ws of paseoWorkspaces) candidateWsIds.add(ws.id);
    for (const wsId of primaryAgentByWs.keys()) candidateWsIds.add(wsId);
    for (const wsId of taskIdsByWs.keys()) candidateWsIds.add(wsId);
    if (linkIdx) {
      for (const wsId of linkIdx.designsBySpace.keys()) candidateWsIds.add(wsId);
      for (const wsId of linkIdx.projectBySpace.keys()) candidateWsIds.add(wsId);
    }
    for (const record of launchRecords) {
      if (record.workspaceId && !record.archivedAt) candidateWsIds.add(record.workspaceId);
    }

    // Precompute poolId per workspace using the strict priority order:
    // 1. workspace.metadata[POOL_ID]  2. linkIdx.projectBySpace  3. linked task poolId
    const poolIdByWs = new Map<string, string | null>();
    for (const wsId of candidateWsIds) {
      const ws = workspaceById.get(wsId);
      const fromMeta = nonEmptyString(ws?.metadata?.[WORKSPACE_META_KEYS.POOL_ID]);
      const fromLink = linkIdx?.projectBySpace.get(wsId) ?? null;
      let fromTask: string | null = null;
      for (const taskId of taskIdsByWs.get(wsId) ?? []) {
        const candidatePool = nonEmptyString(taskById.get(taskId)?.poolId);
        if (candidatePool) { fromTask = candidatePool; break; }
      }
      poolIdByWs.set(wsId, fromMeta ?? fromLink ?? fromTask ?? null);
    }

    // Map directory-derived design keys back to workspaces (excluding keys owned elsewhere).
    const cwdKeyToWsIds = new Map<string, string[]>();
    for (const ws of paseoWorkspaces) {
      const dir = ws.workspaceDirectory ?? ws.projectRootPath;
      if (!dir || dir.startsWith("pn:")) continue;
      const key = keyFromDirectory(dir);
      const list = cwdKeyToWsIds.get(key) ?? [];
      list.push(ws.id);
      cwdKeyToWsIds.set(key, list);
    }

    // Load active designs from the design library and merge with DesignStatusService results.
    const designsByRef = new Map<string, AggregatedDesign>();
    const root = designLibraryRoot(env);
    const designLimit = pLimit(10);
    await Promise.all(
      libraryEntries
        .filter(entry => entry.key !== REPORT_LIBRARY_KEY && !designMetas[designRef(entry.key, entry.slug)]?.archived)
        .map(entry =>
          designLimit(async () => {
            const ref = designRef(entry.key, entry.slug);
            const dir = path.join(root, entry.key, entry.slug);
            const state = await readDesignState(dir).catch(() => null);
            if (!state) return;

            const linkedTaskIds = new Set<string>((linkIdx?.tasksByDesign.get(ref) ?? []).map(t => t.taskId));
            const metaNoteId = designMetas[ref]?.noteId ?? (/^note-(.+)$/.exec(entry.key)?.[1] ?? null);
            if (metaNoteId && taskById.has(metaNoteId)) linkedTaskIds.add(metaNoteId);

            const linkedSpaceIds = new Set<string>(linkIdx?.spacesByDesign.get(ref) ?? []);
            for (const taskId of linkedTaskIds) {
              for (const wsId of linkIdx?.spacesByTask.get(taskId) ?? []) linkedSpaceIds.add(wsId);
            }
            for (const record of launchRecords) {
              if (record.workspaceId && record.itemId && linkedTaskIds.has(record.itemId)) {
                linkedSpaceIds.add(record.workspaceId);
              }
            }
            // Directory-key fallback only when design is not owned by another unrelated task.
            if (linkedTaskIds.size === 0) {
              for (const wsId of cwdKeyToWsIds.get(entry.key) ?? []) linkedSpaceIds.add(wsId);
            }

            const primaryTaskId =
              (linkIdx?.tasksByDesign.get(ref) ?? []).find(t => t.role === "primary")?.taskId
              ?? [...linkedTaskIds][0]
              ?? null;
            const primaryWorkspaceId = [...linkedSpaceIds][0] ?? null;

            const implAgentIds = new Set<string>();
            for (const taskId of linkedTaskIds) {
              for (const agentId of resolveTaskDevAgentIds(launchRecords, taskId, activeAgentIds)) {
                implAgentIds.add(agentId);
              }
            }
            const needsDevSync = state.workflow.activeBaseline
              ? needsDevSyncFor(state.workflow, [...implAgentIds])
              : false;

            const poolId =
              linkIdx?.projectByDesign.get(ref)
              ?? nonEmptyString(designMetas[ref]?.poolId)
              ?? nonEmptyString(designMetas[entry.key]?.poolId)
              ?? (primaryTaskId ? nonEmptyString(taskById.get(primaryTaskId)?.poolId) : null)
              ?? (primaryWorkspaceId ? poolIdByWs.get(primaryWorkspaceId) ?? null : null)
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
              updatedAt: latestIso([state.workflow.updatedAt, entry.updatedAt], generatedAt),
            });
          }),
        ),
    );

    // Also consult injected DesignStatusService (covers custom roots or mocked DesignStatusService in tests).
    const allTaskIds = activeTasks.map(task => task.id);
    if (allTaskIds.length > 0) {
      const taskStatuses = await this.deps.designs.status(allTaskIds, { activeAgentIds }).catch(() => ({}));
      for (const [taskId, status] of Object.entries(taskStatuses)) {
        if (!status) continue;
        const task = taskById.get(taskId);
        const spaceIds = new Set<string>(linkIdx?.spacesByTask.get(taskId) ?? []);
        for (const record of launchRecords) {
          if (record.workspaceId && record.itemId === taskId) spaceIds.add(record.workspaceId);
        }
        const details = status.designs?.length
          ? status.designs
          : status.slug
            ? [{
                slug: status.slug,
                title: status.title ?? status.slug,
                lifecycleState: status.lifecycleState,
                openDecisions: status.openDecisions,
                needsDevSync: status.needsDevSync,
              }]
            : [];
        const key = status.key ?? `note-${taskId}`;
        for (const detail of details) {
          const slug = nonEmptyString(detail.slug);
          if (!slug) continue;
          const title = nonEmptyString(detail.title) ?? slug;
          const ref = designRef(key, slug);
          const existing = designsByRef.get(ref);
          if (existing) {
            existing.taskIds.add(taskId);
            for (const wsId of spaceIds) existing.workspaceIds.add(wsId);
            if (!existing.primaryTaskId) existing.primaryTaskId = taskId;
            if (!existing.primaryWorkspaceId) existing.primaryWorkspaceId = [...spaceIds][0] ?? null;
            if (detail.needsDevSync) existing.needsDevSync = true;
            continue;
          }
          designsByRef.set(ref, {
            ref,
            key,
            slug,
            title,
            lifecycleState: detail.lifecycleState ?? "drafting",
            openDecisions: detail.openDecisions ?? 0,
            needsDevSync: Boolean(detail.needsDevSync),
            activeBaseline: (detail as { activeBaseline?: string | null }).activeBaseline ?? status.activeBaseline ?? null,
            workingVersion: (detail as { workingVersion?: string | null }).workingVersion ?? status.workingVersion ?? null,
            poolId: nonEmptyString(task?.poolId) ?? (spaceIds.size > 0 ? poolIdByWs.get([...spaceIds][0]!) ?? null : null),
            workspaceIds: spaceIds,
            taskIds: new Set([taskId]),
            primaryWorkspaceId: [...spaceIds][0] ?? null,
            primaryTaskId: taskId,
            updatedAt: status.updatedAt ?? generatedAt,
          });
        }
      }
    }

    // Consult statusForWorkspace for any workspace that doesn't yet have designs discovered above.
    const wsDesignLimit = pLimit(8);
    await Promise.all(
      [...candidateWsIds].map(wsId =>
        wsDesignLimit(async () => {
          const ws = workspaceById.get(wsId);
          const dir = ws?.workspaceDirectory ?? ws?.projectRootPath;
          const cwdKey = dir && !dir.startsWith("pn:") ? keyFromDirectory(dir) : null;
          const wsStatus = await this.deps.designs.statusForWorkspace(wsId, cwdKey).catch(() => null);
          const summary = wsStatus?.design;
          if (!summary) return;
          const ref = designRef(summary.key, summary.slug);
          const existing = designsByRef.get(ref);
          if (existing) {
            existing.workspaceIds.add(wsId);
            if (!existing.primaryWorkspaceId) existing.primaryWorkspaceId = wsId;
            if (summary.needsDevSync) existing.needsDevSync = true;
            return;
          }
          designsByRef.set(ref, {
            ref,
            key: summary.key,
            slug: summary.slug,
            title: summary.title,
            lifecycleState: summary.lifecycleState ?? "drafting",
            openDecisions: summary.openDecisions ?? 0,
            needsDevSync: Boolean(summary.needsDevSync),
            activeBaseline: (summary as { activeBaseline?: string | null }).activeBaseline ?? null,
            workingVersion: (summary as { workingVersion?: string | null }).workingVersion ?? null,
            poolId: linkIdx?.projectByDesign.get(ref) ?? poolIdByWs.get(wsId) ?? null,
            workspaceIds: new Set([wsId]),
            taskIds: new Set(),
            primaryWorkspaceId: wsId,
            primaryTaskId: null,
            updatedAt: generatedAt,
          });
        }),
      ),
    );

    // Index designs by workspace and bidirectionally by task for fast lookup.
    const designsByWs = new Map<string, AggregatedDesign[]>();
    const designRefsByTask = new Map<string, Set<string>>();
    const addTaskDesignRef = (taskId: string, ref: string) => {
      let set = designRefsByTask.get(taskId);
      if (!set) { set = new Set(); designRefsByTask.set(taskId, set); }
      set.add(ref);
    };
    if (linkIdx) {
      for (const [taskId, linked] of linkIdx.designsByTask.entries()) {
        for (const item of linked) addTaskDesignRef(taskId, item.designId);
      }
    }
    for (const design of designsByRef.values()) {
      for (const wsId of design.workspaceIds) {
        const list = designsByWs.get(wsId) ?? [];
        list.push(design);
        designsByWs.set(wsId, list);
      }
      for (const taskId of design.taskIds) {
        addTaskDesignRef(taskId, design.ref);
      }
    }

    // Track workspace-level launch archival when live workspace handle is no longer listed.
    const launchRecordsByWs = new Map<string, Array<{ archivedAt?: string | null }>>();
    for (const record of launchRecords) {
      if (!record.workspaceId) continue;
      const list = launchRecordsByWs.get(record.workspaceId) ?? [];
      list.push(record);
      launchRecordsByWs.set(record.workspaceId, list);
    }

    // Build SpaceInboxEntry for every candidate workspace (strictly zero legacy checklist items).
    const allSpaceEntries: SpaceInboxEntry[] = [];
    const spaceById = new Map<string, SpaceInboxEntry>();
    for (const wsId of candidateWsIds) {
      const ws = workspaceById.get(wsId) ?? null;
      const agent = primaryAgentByWs.get(wsId) ?? null;
      const linkedTaskItems = [...(taskIdsByWs.get(wsId) ?? [])]
        .map(id => taskById.get(id))
        .filter((item): item is BoardItem => Boolean(item))
        .sort((a, b) => {
          const aRank = a.status === "done" ? 0 : 1;
          const bRank = b.status === "done" ? 0 : 1;
          return bRank - aRank || b.updatedAt.localeCompare(a.updatedAt);
        });
      const linkedTasks: SpaceInboxEntry["linkedTasks"] = linkedTaskItems.map(item => ({
        projectId: item.projectId,
        itemId: item.id,
        parentId: item.parentId ?? null,
        title: item.title,
        body: item.body,
        status: item.status,
        workType: item.workType ?? "requirement",
        priority: item.priority,
        pinned: item.pinned,
        poolId: item.poolId ?? null,
        repoId: item.repoId ?? null,
        revision: item.revision,
        ...(item.autoSummary ? { autoSummary: item.autoSummary } : {}),
        ...(item.snapshot !== undefined ? { snapshot: item.snapshot } : {}),
        ...(item.lastActor ? { lastActor: item.lastActor } : {}),
        hasUndo: Boolean(item.lastAutoTransition),
        designRefs: [...(designRefsByTask.get(item.id) ?? [])].sort(),
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
      }));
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

      const poolId = poolIdByWs.get(wsId) ?? null;
      const poolName = poolId ? poolById.get(poolId)?.name ?? null : null;
      const title =
        nonEmptyString(ws?.title)
        ?? nonEmptyString(ws?.name)
        ?? nonEmptyString(agent?.title)
        ?? nonEmptyString(linkedTaskItems[0]?.title)
        ?? wsId;
      const projectId = nonEmptyString(ws?.projectId) ?? linkedTaskItems[0]?.projectId ?? null;
      const wsLaunches = launchRecordsByWs.get(wsId) ?? [];
      const archived = Boolean(
        ws?.archivedAt
        || ws?.status === "archived"
        || (!ws && !agent && wsLaunches.length > 0 && wsLaunches.every(r => Boolean(r.archivedAt))),
      );
      const summaryDigest = parseSummaryDigestMeta(ws?.metadata) ?? null;
      const updatedAt = latestIso(
        [
          ws?.activityAt,
          ws?.statusEnteredAt,
          ws?.updatedAt,
          agent?.lastUserMessageAt,
          agent?.updatedAt,
          summaryDigest?.at,
          linkedTaskItems[0]?.updatedAt,
        ],
        generatedAt,
      );

      const entry: SpaceInboxEntry = {
        workspaceId: wsId,
        title,
        projectId,
        poolId,
        poolName,
        agentId: agent?.id ?? null,
        agentStatus: nonEmptyString(agent?.status),
        attention: agentAttentionLabel(agent, ws),
        archived,
        checklistOpen: 0,
        checklistDone: 0,
        checklistSuggested: 0,
        summaryDigest,
        items: [],
        linkedTasks,
        linkedDesigns,
        updatedAt,
      };
      allSpaceEntries.push(entry);
      spaceById.set(wsId, entry);
    }

    // Build strictly blocking `needsYou` list (never includes idle or unread agents).
    const allNeedsYou: NeedsYouItem[] = [];
    for (const agent of interactiveAgents) {
      const wsId = nonEmptyString(agent.workspaceId);
      const space = wsId ? spaceById.get(wsId) : undefined;
      const agentTitle = (nonEmptyString(agent.title) ?? space?.title ?? agent.id).slice(0, 240);
      const subtitle = space?.title && space.title !== agentTitle ? space.title.slice(0, 300) : undefined;
      const poolId = space?.poolId ?? null;

      const perm = detectPermissionBlock(agent);
      if (perm.blocked) {
        allNeedsYou.push({
          id: `permission:${agent.id}`,
          kind: "permission",
          title: agentTitle,
          ...(subtitle ? { subtitle } : {}),
          workspaceId: wsId,
          agentId: agent.id,
          poolId,
          count: perm.count,
          at: latestIso([perm.at, agent.attentionTimestamp, agent.updatedAt], generatedAt),
        });
      }

      const err = detectErrorBlock(agent);
      if (err.blocked) {
        allNeedsYou.push({
          id: `error:${agent.id}`,
          kind: "error",
          title: agentTitle,
          ...(subtitle ? { subtitle } : {}),
          workspaceId: wsId,
          agentId: agent.id,
          poolId,
          at: latestIso([err.at, agent.attentionTimestamp, agent.updatedAt], generatedAt),
        });
      }
    }

    const STALE_ORPHAN_DESIGN_MS = 72 * 60 * 60 * 1000;
    const nowMs = Date.parse(generatedAt);

    for (const design of designsByRef.values()) {
      // Skip already-delivered designs and designs explicitly dismissed by the user (until updated again).
      if (design.lifecycleState === "delivered") continue;
      const dismissedAt = designMetas[design.ref]?.dismissedNeedsYouAt;
      if (dismissedAt && dismissedAt >= design.updatedAt) continue;

      // Skip historical designs whose linked tasks are all done, or whose linked Spaces are all archived.
      const linkedTaskList = [...design.taskIds].map(id => taskById.get(id)).filter((item): item is BoardItem => Boolean(item));
      const hasActiveTask = linkedTaskList.some(item => item.status !== "done");
      if (design.taskIds.size > 0 && !hasActiveTask) continue;

      const linkedSpacesList = [...design.workspaceIds].map(wsId => spaceById.get(wsId)).filter((s): s is SpaceInboxEntry => Boolean(s));
      const hasActiveSpace = linkedSpacesList.some(s => !s.archived);
      if (design.workspaceIds.size > 0 && !hasActiveSpace && !hasActiveTask) continue;

      // Orphan designs with neither an active Space nor an active task expire from `Needs You` after 72h.
      const designAgeMs = Number.isFinite(Date.parse(design.updatedAt)) ? nowMs - Date.parse(design.updatedAt) : 0;
      if (!hasActiveSpace && !hasActiveTask && designAgeMs > STALE_ORPHAN_DESIGN_MS) continue;

      // Strictly emit AT MOST ONE blocker chip per design (decision > design_review > dev_sync) to prevent duplicates.
      const designTitle = design.title.slice(0, 240);
      if (design.openDecisions > 0) {
        allNeedsYou.push({
          id: `decision:${design.ref}`,
          kind: "decision",
          title: designTitle,
          workspaceId: design.primaryWorkspaceId,
          designKey: design.key,
          designSlug: design.slug,
          itemId: design.primaryTaskId,
          poolId: design.poolId,
          count: design.openDecisions,
          at: design.updatedAt,
        });
      } else if (design.lifecycleState === "in_review") {
        allNeedsYou.push({
          id: `design_review:${design.ref}`,
          kind: "design_review",
          title: designTitle,
          workspaceId: design.primaryWorkspaceId,
          designKey: design.key,
          designSlug: design.slug,
          itemId: design.primaryTaskId,
          poolId: design.poolId,
          at: design.updatedAt,
        });
      } else if (design.needsDevSync) {
        allNeedsYou.push({
          id: `dev_sync:${design.ref}`,
          kind: "dev_sync",
          title: designTitle,
          workspaceId: design.primaryWorkspaceId,
          designKey: design.key,
          designSlug: design.slug,
          itemId: design.primaryTaskId,
          poolId: design.poolId,
          at: design.updatedAt,
        });
      }
    }

    // Apply optional workspaceId / poolId scope filters.
    const wsFilter = nonEmptyString(input.workspaceId);
    const poolFilter = nonEmptyString(input.poolId);

    let scopedSpaces = allSpaceEntries;
    let scopedNeedsYou = allNeedsYou;
    let scopedTasks = activeTasks;

    if (wsFilter) {
      scopedSpaces = scopedSpaces.filter(space => space.workspaceId === wsFilter);
      const wsDesignRefs = new Set((designsByWs.get(wsFilter) ?? []).map(d => d.ref));
      const wsTaskIds = taskIdsByWs.get(wsFilter) ?? new Set<string>();
      scopedNeedsYou = scopedNeedsYou.filter(item => {
        if (item.workspaceId === wsFilter) return true;
        if (item.designKey && item.designSlug && wsDesignRefs.has(designRef(item.designKey, item.designSlug))) {
          return true;
        }
        if (item.itemId && wsTaskIds.has(item.itemId)) return true;
        return false;
      });
      scopedTasks = activeTasks.filter(task => wsTaskIds.has(task.id));
    } else if (poolFilter) {
      scopedSpaces = scopedSpaces.filter(space => space.poolId === poolFilter);
      const scopedWsIds = new Set(scopedSpaces.map(space => space.workspaceId));
      scopedNeedsYou = scopedNeedsYou.filter(
        item => item.poolId === poolFilter || (Boolean(item.workspaceId) && scopedWsIds.has(item.workspaceId!)),
      );
      scopedTasks = activeTasks.filter(task => task.poolId === poolFilter);
    }

    scopedSpaces.sort((a, b) => {
      if (a.archived !== b.archived) return a.archived ? 1 : -1;
      return b.updatedAt.localeCompare(a.updatedAt) || a.workspaceId.localeCompare(b.workspaceId);
    });

    scopedNeedsYou.sort((a, b) => {
      const sevDiff = NEEDS_YOU_SEVERITY[a.kind] - NEEDS_YOU_SEVERITY[b.kind];
      if (sevDiff !== 0) return sevDiff;
      return b.at.localeCompare(a.at) || a.id.localeCompare(b.id);
    });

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
        activeSpacesWithChecklist: 0,
        openChecklistItems: 0,
        inboxTasks,
        todoTasks,
        doingTasks,
        doneTasks,
      },
    });
  }
}
