import path from "node:path";
import pLimit from "p-limit";
import {
  resolvePoolDisplayName,
  resolveSpaceDisplayTitle,
  sanitizeDesignLabel,
  sanitizeDisplayTitle,
} from "../shared/display-labels";
import { designRef, parseDesignRef } from "../shared/links";
import { INBOX_PROJECT_ID, type BoardItem } from "../shared/schema";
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
import type { SpaceEntry } from "../shared/spaces";
import { t } from "../shared/text";
import { keyFromDirectory } from "./canvas/paths";
import { fetchDaemonWorkspacesByIds, type DaemonWorkspaceSnapshot } from "./daemon-rpc";
import {
  designLibraryRoot,
  listDesigns,
  listDesignsForKeys,
  needsDevSyncFor,
  readDesignMeta,
  readDesignState,
  REPORT_LIBRARY_KEY,
  type DesignLibraryEntry,
  type DesignMeta,
} from "./design-library";
import type { DesignStatusService } from "./design-status";
import { resolveTaskDevAgentIds } from "./dev-agents";
import type { LaunchService } from "./launch";
import type { LinkIndex, LinkStore } from "./links";
import { SpaceStore } from "./space-store";
import { pluginDataRoot, type BoardStore } from "./store";
import type { TaxonomyStore } from "./taxonomy";
import { withTimeout } from "./timeout";
import { getDefaultWorkspaceTitleCache, type WorkspaceTitleCache } from "./workspace-titles";

export interface SpaceInboxServiceDeps {
  boards: BoardStore;
  taxonomy: TaxonomyStore;
  links: LinkStore;
  launches: LaunchService;
  designs?: DesignStatusService;
  spaces?: SpaceStore;
  workspaceTitles?: WorkspaceTitleCache;
  /** Optional override for loopback daemon batch workspace hydration (defaults to `fetchDaemonWorkspacesByIds`). */
  fetchDaemonWorkspace?: (ids: readonly string[]) => Promise<Map<string, DaemonWorkspaceSnapshot>>;
  /** Optional provider of active workspace IDs observed via hooks/RPCs (includes projectless Spaces omitted by plugin workspaces.list). */
  extraWorkspaceIds?: () => Iterable<string>;
  /** Optional provider of last-seen active agent ID for a workspace (e.g. projectless Spaces without launch records). */
  extraAgentIdForWorkspace?: (workspaceId: string) => string | null | undefined;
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
  archivingAt?: string | null;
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

const STALE_ORPHAN_DESIGN_MS = 72 * 60 * 60 * 1000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function normalizePoolId(value: unknown): string | null {
  const raw = nonEmptyString(value);
  return raw && raw !== INBOX_PROJECT_ID ? raw : null;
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

async function fetchPaseoWorkspaceById(paseo: unknown, workspaceId: string): Promise<RawWorkspace | "internal" | null> {
  if (!isRecord(paseo) || !isRecord(paseo.workspaces) || typeof paseo.workspaces.ref !== "function") return null;
  try {
    const ref = (paseo.workspaces.ref as (id: string) => unknown)(workspaceId);
    if (!isRecord(ref) || typeof ref.refresh !== "function") return null;
    const refreshed = await withTimeout(Promise.resolve((ref.refresh as () => unknown)()), 1_500);
    const raw = isRecord(refreshed)
      ? refreshed
      : (typeof ref.current === "function" ? (ref.current as () => unknown)() : null);
    if (!isRecord(raw)) return null;
    if (raw.internal === true) return "internal";
    const id = nonEmptyString(raw.id) ?? workspaceId;
    const dir = nonEmptyString(raw.workspaceDirectory)
      ?? nonEmptyString(raw.directory)
      ?? (typeof ref.directory === "string" && ref.directory.trim() ? ref.directory.trim() : null);
    return {
      ...(raw as unknown as RawWorkspace),
      id,
      ...(dir ? { workspaceDirectory: dir } : {}),
    };
  } catch {
    return null;
  }
}

function fromDaemonSnapshot(snap: DaemonWorkspaceSnapshot): RawWorkspace | null {
  if (snap.internal === true) return null;
  return {
    id: snap.id,
    name: snap.name ?? null,
    title: snap.title ?? null,
    projectId: snap.projectId ?? null,
    workspaceDirectory: snap.workspaceDirectory ?? null,
    status: snap.status ?? null,
    activityAt: snap.activityAt ?? null,
    archivedAt: snap.archivedAt ?? null,
    archivingAt: snap.archivingAt ?? null,
    internal: snap.internal,
    metadata: snap.metadata ?? null,
  };
}

async function fetchPaseoAgentById(paseo: unknown, agentId: string): Promise<RawAgent | null> {
  if (!isRecord(paseo) || !isRecord(paseo.agents) || typeof paseo.agents.ref !== "function") return null;
  try {
    const ref = (paseo.agents.ref as (id: string) => unknown)(agentId);
    if (!isRecord(ref)) return null;
    const read = typeof ref.refresh === "function" ? ref.refresh : typeof ref.get === "function" ? ref.get : null;
    if (!read) return null;
    const raw = await withTimeout(Promise.resolve((read as () => unknown).call(ref)), 1_500);
    if (!isRecord(raw)) return null;
    const candidate = isRecord(raw.agent) ? raw.agent : raw;
    const id = nonEmptyString(candidate.id) ?? agentId;
    return { ...(candidate as unknown as RawAgent), id };
  } catch {
    return null;
  }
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

async function listPaseoAgentsWithStatus(
  paseo: unknown,
  workspaceId?: string,
): Promise<{ ok: boolean; agents: RawAgent[] }> {
  if (!isRecord(paseo) || !isRecord(paseo.agents) || typeof paseo.agents.list !== "function") {
    return { ok: false, agents: [] };
  }
  try {
    const result = (await withTimeout(
      Promise.resolve(
        (paseo.agents.list as (arg: unknown) => unknown)({
          filter: {
            includeArchived: false,
            ...(workspaceId ? { workspaceId } : {}),
          },
          page: { limit: 200 },
        }),
      ),
      4_000,
    )) as { entries?: unknown[] } | null;
    if (!Array.isArray(result?.entries)) return { ok: false, agents: [] };
    const list: RawAgent[] = [];
    for (const rawEntry of result.entries) {
      if (!isRecord(rawEntry)) continue;
      const candidate = isRecord(rawEntry.agent) ? rawEntry.agent : rawEntry;
      const id = nonEmptyString(candidate.id);
      if (!id) continue;
      list.push(candidate as unknown as RawAgent);
    }
    return { ok: true, agents: list };
  } catch {
    return { ok: false, agents: [] };
  }
}

async function listPaseoAgents(paseo: unknown, workspaceId?: string): Promise<RawAgent[]> {
  return (await listPaseoAgentsWithStatus(paseo, workspaceId)).agents;
}

function isTopLevelAgent(agent: RawAgent): boolean {
  if (agent.background) return false;
  if (agent.parentAgentId) return false;
  if (agent.labels?.["paseo.parent-agent-id"]) return false;
  return true;
}

function isInteractiveAgent(agent: RawAgent): boolean {
  if (agent.archivedAt) return false;
  return isTopLevelAgent(agent);
}

function detectPermissionBlock(agent: RawAgent): { blocked: boolean; count: number; at?: string } {
  const hasPendingList = Array.isArray(agent.pendingPermissions);
  const hasPendingCount =
    typeof agent.pendingPermissionCount === "number" && Number.isFinite(agent.pendingPermissionCount);
  const hasExplicitPending = hasPendingList || hasPendingCount;
  const pendingLen = hasPendingList ? agent.pendingPermissions!.length : 0;
  const pendingCount = hasPendingCount ? agent.pendingPermissionCount! : 0;
  const meta = parseNeedsYouMeta(agent.metadata, AGENT_META_KEYS.NEEDS_YOU);
  const metaPermission = meta?.reason === "permission" && (meta.count === undefined || meta.count > 0);
  const attention = agent.attentionReason ?? agent.attention;
  const liveWaitingPermission =
    pendingLen > 0
    || pendingCount > 0
    || attention === "permission"
    || agent.status === "waiting_permission"
    || agent.status === "waiting";
  const explicitZeroLive = hasExplicitPending && !liveWaitingPermission;
  const isWaitingPermission = liveWaitingPermission || (!explicitZeroLive && metaPermission);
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

function buildLinkedTaskEntry(
  item: BoardItem,
  designRefs: readonly string[],
): SpaceInboxEntry["linkedTasks"][number] {
  return {
    projectId: item.projectId,
    itemId: item.id,
    parentId: item.parentId ?? null,
    title: item.title,
    body: item.body,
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

/**
 * Single-pass Space Inbox aggregator: combines linked flat tasks, active designs,
 * and strictly blocking `needsYou` signals with zero redundant design scans and early `workspaceId` pushdown.
 */
export class SpaceInboxService {
  private lazySpacesStore: SpaceStore | null = null;

  constructor(private readonly deps: SpaceInboxServiceDeps) {}

  private env(): Record<string, string | undefined> {
    return this.deps.env ?? process.env;
  }

  private spacesStore(): SpaceStore {
    if (this.deps.spaces) return this.deps.spaces;
    if (!this.lazySpacesStore) {
      this.lazySpacesStore = new SpaceStore(pluginDataRoot(this.env()));
    }
    return this.lazySpacesStore;
  }

  private titleCache(): WorkspaceTitleCache {
    return this.deps.workspaceTitles ?? getDefaultWorkspaceTitleCache(this.env());
  }

  private fetchDaemonWorkspaces(ids: readonly string[]): Promise<Map<string, DaemonWorkspaceSnapshot>> {
    const fn = this.deps.fetchDaemonWorkspace ?? fetchDaemonWorkspacesByIds;
    return fn(ids);
  }

  async read(
    input: { poolId?: string | null; workspaceId?: string },
    paseo: unknown,
  ): Promise<SpaceInboxSnapshot> {
    const generatedAt = new Date().toISOString();
    const env = this.env();
    const root = designLibraryRoot(env);
    const wsFilter = nonEmptyString(input.workspaceId);
    const poolFilter = wsFilter ? null : nonEmptyString(input.poolId);

    if (wsFilter) {
      return this.readSingleWorkspace(wsFilter, paseo, env, root, generatedAt);
    }

    const [
      boards,
      taxonomy,
      linkIdx,
      launchResult,
      paseoWorkspaces,
      paseoAgents,
      libraryEntries,
      designMetas,
      spacesFile,
      cachedTitleByWs,
    ] = await Promise.all([
      this.deps.boards.readAll().catch(() => []),
      this.deps.taxonomy.read().catch(() => ({ revision: 0, pools: [], filters: [] })),
      this.deps.links.snapshotIndex().catch(() => null as LinkIndex | null),
      this.deps.launches.records().catch(() => ({ revision: "", records: [] })),
      listPaseoWorkspaces(paseo),
      listPaseoAgents(paseo),
      listDesigns({ root }).catch(() => []),
      readDesignMeta(env).catch(() => ({} as Record<string, DesignMeta>)),
      this.spacesStore().read().catch(() => ({ version: 1 as const, entries: {}, log: [] })),
      this.titleCache().snapshot().catch(() => new Map<string, string>()),
    ]);

    const launchRecords = launchResult.records ?? [];
    const poolById = new Map(taxonomy.pools.map(pool => [pool.id, pool]));
    const storedByWs = new Map<string, SpaceEntry>();
    for (const entry of Object.values(spacesFile.entries)) {
      if (entry.workspaceId) storedByWs.set(entry.workspaceId, entry);
    }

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
    const seenInteractiveIds = new Set(interactiveAgents.map(a => a.id));

    // Preserve archived top-level agents strictly for display title recovery (never active / NeedsYou).
    const archivedAgentByWs = new Map<string, RawAgent>();
    const registerArchivedAgent = (wsId: string, agent: RawAgent): void => {
      const existing = archivedAgentByWs.get(wsId);
      if (!existing || agentRecency(agent) > agentRecency(existing)) {
        archivedAgentByWs.set(wsId, agent);
      }
    };
    for (const agent of paseoAgents) {
      if (!agent.archivedAt || !isTopLevelAgent(agent)) continue;
      const wsId = nonEmptyString(agent.workspaceId);
      if (wsId) registerArchivedAgent(wsId, agent);
    }

    // Pick primary interactive agent per workspace (blocking/running prioritized, then most recent).
    const primaryAgentByWs = new Map<string, RawAgent>();
    const registerPrimaryAgent = (wsId: string, agent: RawAgent): void => {
      const existing = primaryAgentByWs.get(wsId);
      if (!existing) {
        primaryAgentByWs.set(wsId, agent);
        return;
      }
      const nextScore = agentPriorityScore(agent);
      const prevScore = agentPriorityScore(existing);
      if (nextScore > prevScore || (nextScore === prevScore && agentRecency(agent) > agentRecency(existing))) {
        primaryAgentByWs.set(wsId, agent);
      }
    };
    for (const agent of interactiveAgents) {
      const wsId = nonEmptyString(agent.workspaceId);
      if (!wsId) continue;
      registerPrimaryAgent(wsId, agent);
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

    // Gather all candidate Space IDs.
    const candidateWsIds = new Set<string>();
    for (const ws of paseoWorkspaces) candidateWsIds.add(ws.id);
    if (this.deps.extraWorkspaceIds) {
      for (const wsId of this.deps.extraWorkspaceIds()) {
        const clean = nonEmptyString(wsId);
        if (clean) candidateWsIds.add(clean);
      }
    }
    for (const wsId of primaryAgentByWs.keys()) candidateWsIds.add(wsId);
    for (const wsId of taskIdsByWs.keys()) candidateWsIds.add(wsId);
    if (linkIdx) {
      for (const wsId of linkIdx.designsBySpace.keys()) candidateWsIds.add(wsId);
      for (const wsId of linkIdx.projectBySpace.keys()) candidateWsIds.add(wsId);
    }
    for (const record of launchRecords) {
      if (record.workspaceId && !record.archivedAt) candidateWsIds.add(record.workspaceId);
    }

    // Hydrate candidate workspaces absent from `workspaces.list()` (e.g. projectless/managed Spaces in Paseo 0.22.x plugins).
    const internalWsIds = new Set<string>();
    const missingWsIds = [...candidateWsIds].filter(id => !workspaceById.has(id)).slice(0, 30);
    if (missingWsIds.length > 0) {
      const wsLimit = pLimit(6);
      await Promise.all(missingWsIds.map(id => wsLimit(async () => {
        const fetched = await fetchPaseoWorkspaceById(paseo, id);
        if (fetched === "internal") {
          internalWsIds.add(id);
        } else if (fetched) {
          workspaceById.set(fetched.id, fetched);
        }
      })));

      // Fallback to loopback daemon WS for projectless Spaces omitted by plugin `ref().refresh()`.
      const stillMissingWsIds = missingWsIds.filter(id => !workspaceById.has(id) && !internalWsIds.has(id));
      if (stillMissingWsIds.length > 0) {
        const daemonMap = await this.fetchDaemonWorkspaces(stillMissingWsIds).catch(() => new Map<string, DaemonWorkspaceSnapshot>());
        for (const [id, snap] of daemonMap.entries()) {
          const normalized = fromDaemonSnapshot(snap);
          if (normalized) workspaceById.set(normalized.id, normalized);
          else if (snap.internal === true) internalWsIds.add(id);
        }
      }

      for (const id of internalWsIds) {
        candidateWsIds.delete(id);
      }
    }

    // Hydrate agents absent from `agents.list()` (projectless Spaces) using both `extraAgentIdForWorkspace`
    // and `launchRecords`, pushing live interactive agents into `interactiveAgents` while preserving archived
    // agent titles strictly for Space display title resolution.
    const missingAgents: Array<{ wsId: string | null; agentId: string }> = [];
    const queuedAgentIds = new Set<string>(seenInteractiveIds);
    const queueCandidateAgent = (wsId: string | null, rawAgentId: string | null | undefined): void => {
      const agentId = nonEmptyString(rawAgentId);
      if (!agentId || queuedAgentIds.has(agentId)) return;
      queuedAgentIds.add(agentId);
      missingAgents.push({ wsId, agentId });
    };
    for (const wsId of candidateWsIds) {
      if (primaryAgentByWs.has(wsId)) continue;
      queueCandidateAgent(wsId, this.deps.extraAgentIdForWorkspace?.(wsId));
      const wsActiveLaunches = launchRecords
        .filter(r => r.workspaceId === wsId && r.agentId && !r.archivedAt)
        .sort((a, b) => (b.at ?? "").localeCompare(a.at ?? ""));
      for (const rec of wsActiveLaunches) {
        queueCandidateAgent(wsId, rec.agentId);
      }
      if (wsActiveLaunches.length === 0) {
        const latestArchived = launchRecords
          .filter(r => r.workspaceId === wsId && r.agentId && r.archivedAt)
          .sort((a, b) => (b.at ?? "").localeCompare(a.at ?? ""))[0];
        if (latestArchived?.agentId) {
          queueCandidateAgent(wsId, latestArchived.agentId);
        }
      }
    }
    for (const rec of launchRecords) {
      if (!rec.archivedAt && rec.agentId) {
        queueCandidateAgent(rec.workspaceId ?? null, rec.agentId);
      }
    }
    if (missingAgents.length > 0) {
      const agLimit = pLimit(6);
      await Promise.all(missingAgents.slice(0, 20).map(({ wsId, agentId }) => agLimit(async () => {
        const agent = await fetchPaseoAgentById(paseo, agentId);
        if (!agent) return;
        const resolvedWsId = nonEmptyString(agent.workspaceId) ?? wsId;
        if (isInteractiveAgent(agent)) {
          const normalized: RawAgent = { ...agent, workspaceId: resolvedWsId };
          if (!seenInteractiveIds.has(normalized.id)) {
            seenInteractiveIds.add(normalized.id);
            interactiveAgents.push(normalized);
          }
          if (resolvedWsId) {
            registerPrimaryAgent(resolvedWsId, normalized);
          }
        } else if (isTopLevelAgent(agent) && agent.archivedAt && resolvedWsId) {
          registerArchivedAgent(resolvedWsId, { ...agent, workspaceId: resolvedWsId });
        }
      })));
    }

    const visibleInteractiveAgents = internalWsIds.size > 0
      ? interactiveAgents.filter(agent => {
          const wsId = nonEmptyString(agent.workspaceId);
          return !wsId || !internalWsIds.has(wsId);
        })
      : interactiveAgents;

    const activeAgentIds = visibleInteractiveAgents.length > 0 ? new Set(visibleInteractiveAgents.map(a => a.id)) : null;

    // Precompute poolId per workspace: 1. linkIdx.projectBySpace  2. valid workspace.metadata[POOL_ID]  3. linked task poolId (unless user explicitly unassigned)
    const poolIdByWs = new Map<string, string | null>();
    for (const wsId of candidateWsIds) {
      const ws = workspaceById.get(wsId);
      const fromLink = normalizePoolId(linkIdx?.projectBySpace.get(wsId));
      const rawFromMeta = normalizePoolId(ws?.metadata?.[WORKSPACE_META_KEYS.POOL_ID]);
      const validFromMeta = rawFromMeta && poolById.has(rawFromMeta) ? rawFromMeta : null;
      const unassignedByUser = ws?.metadata?.[WORKSPACE_META_KEYS.POOL_UNASSIGNED_BY_USER] === true;
      let fromTask: string | null = null;
      if (!fromLink && !validFromMeta && !unassignedByUser) {
        for (const taskId of taskIdsByWs.get(wsId) ?? []) {
          const candidatePool = normalizePoolId(taskById.get(taskId)?.poolId);
          if (candidatePool) { fromTask = candidatePool; break; }
        }
      }
      poolIdByWs.set(wsId, fromLink ?? validFromMeta ?? (unassignedByUser ? null : fromTask));
    }

    // Map directory-derived design keys back to workspaces (including hydrated projectless Spaces).
    const cwdKeyToWsIds = new Map<string, string[]>();
    for (const ws of workspaceById.values()) {
      const dir = ws.workspaceDirectory ?? ws.projectRootPath;
      if (!dir || dir.startsWith("pn:")) continue;
      const key = keyFromDirectory(dir);
      const list = cwdKeyToWsIds.get(key) ?? [];
      list.push(ws.id);
      cwdKeyToWsIds.set(key, list);
    }

    // Index launch workspace IDs by taskId once so design aggregation stays O(1) per task.
    const launchWsByTask = new Map<string, Set<string>>();
    const launchRecordsByWs = new Map<string, Array<{ archivedAt?: string | null }>>();
    for (const record of launchRecords) {
      if (record.workspaceId) {
        const list = launchRecordsByWs.get(record.workspaceId) ?? [];
        list.push(record);
        launchRecordsByWs.set(record.workspaceId, list);
        if (record.itemId) {
          let wsSet = launchWsByTask.get(record.itemId);
          if (!wsSet) { wsSet = new Set(); launchWsByTask.set(record.itemId, wsSet); }
          wsSet.add(record.workspaceId);
        }
      }
    }

    // SINGLE PASS over active designs: read each design's state exactly ONCE.
    const designsByRef = await this.aggregateDesignsSinglePass({
      entries: libraryEntries,
      root,
      designMetas,
      linkIdx,
      taskById,
      launchRecords,
      launchWsByTask,
      cwdKeyToWsIds,
      poolIdByWs,
      activeAgentIds,
      generatedAt,
    });

    const { allSpaceEntries, allNeedsYou } = this.projectSpacesAndNeedsYou({
      candidateWsIds,
      workspaceById,
      storedByWs,
      cachedTitleByWs,
      primaryAgentByWs,
      archivedAgentByWs,
      interactiveAgents: visibleInteractiveAgents,
      taskIdsByWs,
      taskById,
      poolIdByWs,
      poolById,
      linkIdx,
      designsByRef,
      designMetas,
      launchRecordsByWs,
      generatedAt,
    });

    let scopedSpaces = allSpaceEntries;
    let scopedNeedsYou = allNeedsYou;
    let scopedTasks = activeTasks;

    if (poolFilter) {
      scopedSpaces = scopedSpaces.filter(space => space.poolId === poolFilter);
      const scopedWsIds = new Set(scopedSpaces.map(space => space.workspaceId));
      scopedNeedsYou = scopedNeedsYou.filter(
        item => item.poolId === poolFilter || (Boolean(item.workspaceId) && scopedWsIds.has(item.workspaceId!)),
      );
      scopedTasks = activeTasks.filter(task => task.poolId === poolFilter);
    }

    return this.finalizeSnapshot(generatedAt, scopedSpaces, scopedNeedsYou, scopedTasks);
  }

  /**
   * Pushed-down single-workspace fast path: avoids `boards.readAll()`, unrelated workspace scans,
   * and full design library directory walks when `input.workspaceId` is specified.
   */
  private async readSingleWorkspace(
    wsFilter: string,
    paseo: unknown,
    env: Record<string, string | undefined>,
    root: string,
    generatedAt: string,
  ): Promise<SpaceInboxSnapshot> {
    const [
      taxonomy,
      linkIdx,
      launchResult,
      paseoWorkspaces,
      paseoAgentsResult,
      designMetas,
      spacesFile,
      cachedTitleByWs,
    ] = await Promise.all([
      this.deps.taxonomy.read().catch(() => ({ revision: 0, pools: [], filters: [] })),
      this.deps.links.snapshotIndex().catch(() => null as LinkIndex | null),
      this.deps.launches.records().catch(() => ({ revision: "", records: [] })),
      listPaseoWorkspaces(paseo),
      listPaseoAgentsWithStatus(paseo, wsFilter),
      readDesignMeta(env).catch(() => ({} as Record<string, DesignMeta>)),
      this.spacesStore().read().catch(() => ({ version: 1 as const, entries: {}, log: [] })),
      this.titleCache().snapshot().catch(() => new Map<string, string>()),
    ]);
    const paseoAgents = paseoAgentsResult.agents;

    const launchRecords = launchResult.records ?? [];
    const poolById = new Map(taxonomy.pools.map(pool => [pool.id, pool]));
    const storedByWs = new Map<string, SpaceEntry>();
    for (const entry of Object.values(spacesFile.entries)) {
      if (entry.workspaceId) storedByWs.set(entry.workspaceId, entry);
    }

    let ws = paseoWorkspaces.find(entry => entry.id === wsFilter) ?? null;
    if (!ws) {
      const fetched = await fetchPaseoWorkspaceById(paseo, wsFilter);
      if (fetched === "internal") {
        return this.finalizeSnapshot(generatedAt, [], [], []);
      }
      if (fetched) {
        ws = fetched;
      } else {
        const daemonMap = await this.fetchDaemonWorkspaces([wsFilter]).catch(() => new Map<string, DaemonWorkspaceSnapshot>());
        const snap = daemonMap.get(wsFilter);
        if (snap?.internal === true) {
          return this.finalizeSnapshot(generatedAt, [], [], []);
        }
        if (snap) ws = fromDaemonSnapshot(snap);
      }
    }
    const workspaceById = new Map<string, RawWorkspace>();
    if (ws) workspaceById.set(ws.id, ws);

    const allInteractive = paseoAgents.filter(isInteractiveAgent);
    const wsAgents = allInteractive.filter(agent => nonEmptyString(agent.workspaceId) === wsFilter);
    const activeAgentIdSet = new Set<string>();
    const inspectedAgentIds = new Set<string>();
    for (const agent of paseoAgents) {
      inspectedAgentIds.add(agent.id);
      if (!agent.archivedAt) activeAgentIdSet.add(agent.id);
    }
    for (const agent of wsAgents) {
      activeAgentIdSet.add(agent.id);
    }

    const archivedAgentByWs = new Map<string, RawAgent>();
    const registerArchivedAgent = (wsId: string, agent: RawAgent): void => {
      const existing = archivedAgentByWs.get(wsId);
      if (!existing || agentRecency(agent) > agentRecency(existing)) {
        archivedAgentByWs.set(wsId, agent);
      }
    };
    for (const agent of paseoAgents) {
      if (!agent.archivedAt || !isTopLevelAgent(agent)) continue;
      if (nonEmptyString(agent.workspaceId) === wsFilter) {
        registerArchivedAgent(wsFilter, agent);
      }
    }

    const primaryAgentByWs = new Map<string, RawAgent>();
    const registerPrimaryWsAgent = (agent: RawAgent): void => {
      const existing = primaryAgentByWs.get(wsFilter);
      if (!existing) {
        primaryAgentByWs.set(wsFilter, agent);
        return;
      }
      const nextScore = agentPriorityScore(agent);
      const prevScore = agentPriorityScore(existing);
      if (nextScore > prevScore || (nextScore === prevScore && agentRecency(agent) > agentRecency(existing))) {
        primaryAgentByWs.set(wsFilter, agent);
      }
    };
    for (const agent of wsAgents) {
      registerPrimaryWsAgent(agent);
    }

    let hydratedAnyAgent = false;
    const wsLaunches = launchRecords.filter(r => r.workspaceId === wsFilter);
    if (!primaryAgentByWs.has(wsFilter)) {
      const launchAgentId = wsLaunches
        .filter(r => r.agentId && !r.archivedAt)
        .sort((a, b) => (b.at ?? "").localeCompare(a.at ?? ""))[0]?.agentId;
      const archivedLaunchAgentId = wsLaunches
        .filter(r => r.agentId && r.archivedAt)
        .sort((a, b) => (b.at ?? "").localeCompare(a.at ?? ""))[0]?.agentId;
      const fallbackAgentIds = [
        ...new Set(
          [launchAgentId, this.deps.extraAgentIdForWorkspace?.(wsFilter), archivedLaunchAgentId]
            .map(id => nonEmptyString(id))
            .filter((id): id is string => Boolean(id)),
        ),
      ];
      for (const fallbackAgentId of fallbackAgentIds) {
        if (inspectedAgentIds.has(fallbackAgentId)) continue;
        const fetchedAgent = await fetchPaseoAgentById(paseo, fallbackAgentId);
        if (!fetchedAgent) continue;
        hydratedAnyAgent = true;
        inspectedAgentIds.add(fetchedAgent.id);
        if (!fetchedAgent.archivedAt) {
          activeAgentIdSet.add(fetchedAgent.id);
        }
        if (isInteractiveAgent(fetchedAgent)) {
          const normalized = { ...fetchedAgent, workspaceId: fetchedAgent.workspaceId ?? wsFilter };
          registerPrimaryWsAgent(normalized);
          if (!wsAgents.some(a => a.id === normalized.id)) {
            wsAgents.push(normalized);
          }
          break;
        } else if (isTopLevelAgent(fetchedAgent) && fetchedAgent.archivedAt) {
          registerArchivedAgent(wsFilter, { ...fetchedAgent, workspaceId: fetchedAgent.workspaceId ?? wsFilter });
        }
      }
    }
    const rawWsTaskIds = new Set<string>(linkIdx?.tasksBySpace.get(wsFilter) ?? []);
    for (const record of wsLaunches) {
      if (record.itemId) rawWsTaskIds.add(record.itemId);
    }

    // Collect ONLY design library keys that can belong to this Space.
    const candidateDesignKeys = new Set<string>();
    for (const ref of linkIdx?.designsBySpace.get(wsFilter) ?? []) {
      const parsed = parseDesignRef(ref);
      if (parsed) candidateDesignKeys.add(parsed.key);
    }
    for (const taskId of rawWsTaskIds) {
      candidateDesignKeys.add(`note-${taskId}`);
      for (const linked of linkIdx?.designsByTask.get(taskId) ?? []) {
        const parsed = parseDesignRef(linked.designId);
        if (parsed) candidateDesignKeys.add(parsed.key);
      }
    }
    for (const [metaKey, meta] of Object.entries(designMetas)) {
      if (meta.noteId && rawWsTaskIds.has(meta.noteId)) {
        const key = metaKey.split("/")[0];
        if (key) candidateDesignKeys.add(key);
      }
    }
    const wsDir = ws?.workspaceDirectory ?? ws?.projectRootPath;
    const cwdKey = wsDir && !wsDir.startsWith("pn:") ? keyFromDirectory(wsDir) : null;
    if (cwdKey) candidateDesignKeys.add(cwdKey);

    // Fetch ONLY this Space's tasks (via indexed SQLite batch query) and ONLY its candidate design keys.
    const [taskMap, scopedLibraryEntries] = await Promise.all([
      this.fetchActiveTasksByIds(rawWsTaskIds),
      candidateDesignKeys.size > 0
        ? listDesignsForKeys([...candidateDesignKeys], { root }).catch(() => [])
        : Promise.resolve([] as DesignLibraryEntry[]),
    ]);

    const taskById = new Map<string, BoardItem>();
    for (const [id, item] of taskMap.entries()) taskById.set(id, item);

    // Discover any extra tasks referenced by these designs (so active-task checks stay accurate).
    const extraTaskIds = new Set<string>();
    for (const entry of scopedLibraryEntries) {
      if (entry.key === REPORT_LIBRARY_KEY) continue;
      const ref = designRef(entry.key, entry.slug);
      if (designMetas[ref]?.archived) continue;
      for (const linked of linkIdx?.tasksByDesign.get(ref) ?? []) {
        if (!taskById.has(linked.taskId)) extraTaskIds.add(linked.taskId);
      }
      const metaNoteId = designMetas[ref]?.noteId ?? (/^note-(.+)$/.exec(entry.key)?.[1] ?? null);
      if (metaNoteId && !taskById.has(metaNoteId)) extraTaskIds.add(metaNoteId);
    }
    if (extraTaskIds.size > 0) {
      const extraTasks = await this.fetchActiveTasksByIds(extraTaskIds);
      for (const [id, item] of extraTasks.entries()) taskById.set(id, item);
    }

    const wsTaskIds = new Set<string>();
    for (const id of rawWsTaskIds) {
      if (taskById.has(id)) wsTaskIds.add(id);
    }
    const taskIdsByWs = new Map<string, Set<string>>();
    if (wsTaskIds.size > 0) taskIdsByWs.set(wsFilter, wsTaskIds);

    const hasWorkspacePresence = Boolean(
      ws
      || wsAgents.length > 0
      || archivedAgentByWs.has(wsFilter)
      || storedByWs.has(wsFilter)
      || wsTaskIds.size > 0
      || (linkIdx?.designsBySpace.get(wsFilter)?.length ?? 0) > 0
      || linkIdx?.projectBySpace.has(wsFilter)
      || wsLaunches.some(record => !record.archivedAt),
    );
    const candidateWsIds = new Set<string>(hasWorkspacePresence ? [wsFilter] : []);

    const fromLink = normalizePoolId(linkIdx?.projectBySpace.get(wsFilter));
    const rawFromMeta = normalizePoolId(ws?.metadata?.[WORKSPACE_META_KEYS.POOL_ID]);
    const validFromMeta = rawFromMeta && poolById.has(rawFromMeta) ? rawFromMeta : null;
    const unassignedByUser = ws?.metadata?.[WORKSPACE_META_KEYS.POOL_UNASSIGNED_BY_USER] === true;
    let fromTask: string | null = null;
    if (!fromLink && !validFromMeta && !unassignedByUser) {
      for (const taskId of wsTaskIds) {
        const candidatePool = normalizePoolId(taskById.get(taskId)?.poolId);
        if (candidatePool) { fromTask = candidatePool; break; }
      }
    }
    const poolIdByWs = new Map<string, string | null>([
      [wsFilter, fromLink ?? validFromMeta ?? (unassignedByUser ? null : fromTask)],
    ]);

    // Hydrate any unarchived dev-agent launches tied to this Space's tasks that were absent from `agents.list()`
    // so `activeAgentIds` accurately distinguishes live projectless dev agents from archived ones.
    const launchDevAgentIdsToProbe: string[] = [];
    for (const record of launchRecords) {
      if (record.archivedAt || !record.agentId) continue;
      if (record.workspaceId !== wsFilter && (!record.itemId || !wsTaskIds.has(record.itemId))) continue;
      const agId = nonEmptyString(record.agentId);
      if (!agId || inspectedAgentIds.has(agId) || launchDevAgentIdsToProbe.includes(agId)) continue;
      launchDevAgentIdsToProbe.push(agId);
      if (launchDevAgentIdsToProbe.length >= 12) break;
    }
    if (launchDevAgentIdsToProbe.length > 0) {
      const devLimit = pLimit(6);
      await Promise.all(
        launchDevAgentIdsToProbe.map(agentId =>
          devLimit(async () => {
            const fetched = await fetchPaseoAgentById(paseo, agentId);
            if (!fetched) return;
            hydratedAnyAgent = true;
            inspectedAgentIds.add(fetched.id);
            if (!fetched.archivedAt) {
              activeAgentIdSet.add(fetched.id);
              const resolvedWsId = nonEmptyString(fetched.workspaceId);
              if (resolvedWsId === wsFilter && isInteractiveAgent(fetched)) {
                registerPrimaryWsAgent({ ...fetched, workspaceId: wsFilter });
                if (!wsAgents.some(a => a.id === fetched.id)) {
                  wsAgents.push({ ...fetched, workspaceId: wsFilter });
                }
              }
            } else if (isTopLevelAgent(fetched) && nonEmptyString(fetched.workspaceId) === wsFilter) {
              registerArchivedAgent(wsFilter, { ...fetched, workspaceId: wsFilter });
            }
          }),
        ),
      );
    }

    const canDetermineActiveAgents =
      activeAgentIdSet.size > 0
      || archivedAgentByWs.size > 0
      || hydratedAnyAgent
      || paseoAgentsResult.ok;
    const activeAgentIds = canDetermineActiveAgents ? activeAgentIdSet : null;

    const cwdKeyToWsIds = new Map<string, string[]>();
    if (cwdKey) cwdKeyToWsIds.set(cwdKey, [wsFilter]);

    const launchWsByTask = new Map<string, Set<string>>();
    for (const record of launchRecords) {
      if (record.workspaceId && record.itemId) {
        let wsSet = launchWsByTask.get(record.itemId);
        if (!wsSet) { wsSet = new Set(); launchWsByTask.set(record.itemId, wsSet); }
        wsSet.add(record.workspaceId);
      }
    }
    const launchRecordsByWs = new Map<string, Array<{ archivedAt?: string | null }>>([[wsFilter, wsLaunches]]);

    const designsByRef = await this.aggregateDesignsSinglePass({
      entries: scopedLibraryEntries,
      root,
      designMetas,
      linkIdx,
      taskById,
      launchRecords,
      launchWsByTask,
      cwdKeyToWsIds,
      poolIdByWs,
      activeAgentIds,
      generatedAt,
      restrictToWorkspaceId: wsFilter,
    });

    const { allSpaceEntries, allNeedsYou } = this.projectSpacesAndNeedsYou({
      candidateWsIds,
      workspaceById,
      storedByWs,
      cachedTitleByWs,
      primaryAgentByWs,
      archivedAgentByWs,
      interactiveAgents: wsAgents,
      taskIdsByWs,
      taskById,
      poolIdByWs,
      poolById,
      linkIdx,
      designsByRef,
      designMetas,
      launchRecordsByWs,
      generatedAt,
    });

    const wsDesignRefs = new Set<string>();
    for (const design of designsByRef.values()) {
      if (design.workspaceIds.has(wsFilter)) wsDesignRefs.add(design.ref);
    }
    const scopedNeedsYou = allNeedsYou.filter(item => {
      if (item.workspaceId === wsFilter) return true;
      if (item.designKey && item.designSlug && wsDesignRefs.has(designRef(item.designKey, item.designSlug))) {
        return true;
      }
      if (item.itemId && wsTaskIds.has(item.itemId)) return true;
      return false;
    });

    const scopedTasks = [...wsTaskIds]
      .map(id => taskById.get(id))
      .filter((item): item is BoardItem => Boolean(item));

    return this.finalizeSnapshot(generatedAt, allSpaceEntries, scopedNeedsYou, scopedTasks);
  }

  private async fetchActiveTasksByIds(ids: ReadonlySet<string>): Promise<Map<string, BoardItem>> {
    const result = new Map<string, BoardItem>();
    if (ids.size === 0) return result;
    if (typeof this.deps.boards.getItemsByIds === "function") {
      const map = await this.deps.boards.getItemsByIds(ids).catch(() => new Map<string, { item: BoardItem; projectId: string }>());
      for (const [id, entry] of map.entries()) {
        if (entry.item.deletedAt === null && entry.item.kind === "task") {
          result.set(id, entry.item);
        }
      }
      return result;
    }
    const boards = await this.deps.boards.readAll().catch(() => []);
    for (const board of boards) {
      for (const item of board.items) {
        if (item.deletedAt === null && item.kind === "task" && ids.has(item.id)) {
          result.set(item.id, item);
        }
      }
    }
    return result;
  }

  private async aggregateDesignsSinglePass(args: {
    entries: readonly DesignLibraryEntry[];
    root: string;
    designMetas: Record<string, DesignMeta>;
    linkIdx: LinkIndex | null;
    taskById: ReadonlyMap<string, BoardItem>;
    launchRecords: ReadonlyArray<{ workspaceId?: string | null; itemId?: string | null; agentId?: string | null; workflowStage?: string | null; archivedAt?: string | null; stage?: string | null; bound?: boolean | null }>;
    launchWsByTask: ReadonlyMap<string, ReadonlySet<string>>;
    cwdKeyToWsIds: ReadonlyMap<string, readonly string[]>;
    poolIdByWs: ReadonlyMap<string, string | null>;
    activeAgentIds: ReadonlySet<string> | null;
    generatedAt: string;
    restrictToWorkspaceId?: string;
  }): Promise<Map<string, AggregatedDesign>> {
    const designsByRef = new Map<string, AggregatedDesign>();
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
              for (const agentId of resolveTaskDevAgentIds(args.launchRecords, taskId, args.activeAgentIds)) {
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

  private projectSpacesAndNeedsYou(args: {
    candidateWsIds: ReadonlySet<string>;
    workspaceById: ReadonlyMap<string, RawWorkspace>;
    storedByWs: ReadonlyMap<string, SpaceEntry>;
    cachedTitleByWs: ReadonlyMap<string, string>;
    primaryAgentByWs: ReadonlyMap<string, RawAgent>;
    archivedAgentByWs: ReadonlyMap<string, RawAgent>;
    interactiveAgents: readonly RawAgent[];
    taskIdsByWs: ReadonlyMap<string, ReadonlySet<string>>;
    taskById: ReadonlyMap<string, BoardItem>;
    poolIdByWs: ReadonlyMap<string, string | null>;
    poolById: ReadonlyMap<string, { id: string; name: string }>;
    linkIdx: LinkIndex | null;
    designsByRef: ReadonlyMap<string, AggregatedDesign>;
    designMetas: Record<string, DesignMeta>;
    launchRecordsByWs: ReadonlyMap<string, ReadonlyArray<{ archivedAt?: string | null }>>;
    generatedAt: string;
  }): {
    allSpaceEntries: SpaceInboxEntry[];
    spaceById: Map<string, SpaceInboxEntry>;
    allNeedsYou: NeedsYouItem[];
  } {
    // Index designs by workspace and bidirectionally by task for fast lookup.
    const designsByWs = new Map<string, AggregatedDesign[]>();
    const designRefsByTask = new Map<string, Set<string>>();
    const addTaskDesignRef = (taskId: string, ref: string) => {
      let set = designRefsByTask.get(taskId);
      if (!set) { set = new Set(); designRefsByTask.set(taskId, set); }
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
        buildLinkedTaskEntry(item, [...(designRefsByTask.get(item.id) ?? [])].sort()),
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
        || (!ws && !agent && (
          stored?.state === "archived"
          || Boolean(archivedAgent)
          || (wsLaunches.length > 0 && wsLaunches.every(r => Boolean(r.archivedAt)))
        )),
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
      this.titleCache().remember(wsId, ws?.title, ws?.name, agent?.title, archivedAgent?.title);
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

    // Build strictly blocking `needsYou` list (never includes idle or unread agents).
    const allNeedsYou: NeedsYouItem[] = [];
    for (const agent of args.interactiveAgents) {
      const wsId = nonEmptyString(agent.workspaceId);
      const space = wsId ? spaceById.get(wsId) : undefined;
      if (space?.archived === true) continue;
      const agentTitle = (
        sanitizeDisplayTitle(agent.title, { allowPlaceholder: false })
        ?? sanitizeDisplayTitle(space?.title, { allowPlaceholder: false })
        ?? sanitizeDisplayTitle(agent.title, { allowPlaceholder: true })
        ?? (t("boot.unnamedAgent") || "Session agent")
      ).slice(0, 240);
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
          at: latestIso([perm.at, agent.attentionTimestamp, agent.updatedAt], args.generatedAt),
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
          at: latestIso([err.at, agent.attentionTimestamp, agent.updatedAt], args.generatedAt),
        });
      }
    }

    const nowMs = Date.parse(args.generatedAt);
    for (const design of args.designsByRef.values()) {
      // Skip already-delivered designs and designs explicitly dismissed by the user (until updated again).
      if (design.lifecycleState === "delivered") continue;
      const dismissedAt = args.designMetas[design.ref]?.dismissedNeedsYouAt;
      if (dismissedAt && dismissedAt >= design.updatedAt) continue;

      // Skip historical designs whose linked tasks are all done, or whose linked Spaces are all archived.
      const linkedTaskList = [...design.taskIds].map(id => args.taskById.get(id)).filter((item): item is BoardItem => Boolean(item));
      const hasActiveTask = linkedTaskList.some(item => item.status !== "done");
      if (design.taskIds.size > 0 && !hasActiveTask) continue;

      const linkedSpacesList = [...design.workspaceIds].map(wsId => spaceById.get(wsId)).filter((s): s is SpaceInboxEntry => Boolean(s));
      const hasActiveSpace = linkedSpacesList.some(s => !s.archived);
      if (design.workspaceIds.size > 0 && !hasActiveSpace && !hasActiveTask) continue;

      // Orphan designs with neither an active Space nor an active task expire from `Needs You` after 72h.
      const designAgeMs = Number.isFinite(Date.parse(design.updatedAt)) ? nowMs - Date.parse(design.updatedAt) : 0;
      if (!hasActiveSpace && !hasActiveTask && designAgeMs > STALE_ORPHAN_DESIGN_MS) continue;

      // Strictly emit AT MOST ONE blocker chip per design (decision > design_review > dev_sync) to prevent duplicates.
      const designTitle = sanitizeDesignLabel({
        title: design.title,
        slug: design.slug,
        key: design.key,
      }).slice(0, 240);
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

    return { allSpaceEntries, spaceById, allNeedsYou };
  }

  private finalizeSnapshot(
    generatedAt: string,
    scopedSpaces: SpaceInboxEntry[],
    scopedNeedsYou: NeedsYouItem[],
    scopedTasks: readonly BoardItem[],
  ): SpaceInboxSnapshot {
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
        inboxTasks,
        todoTasks,
        doingTasks,
        doneTasks,
      },
    });
  }
}
