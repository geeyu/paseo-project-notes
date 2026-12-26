import { randomUUID } from "node:crypto";
import pLimit from "p-limit";
import { z } from "zod";
import { t } from "../shared/i18n";
import type { BoardItem } from "../shared/schema";
import {
  AGENT_META_KEYS,
  PROJECT_ACTION_TIMELINE_KIND,
  WORKSPACE_META_KEYS,
  projectActionTimelineSchema,
  spaceNeedsYouMetaSchema,
  spaceTaskStatsSchema,
  type ProjectActionTimelineData,
  type SpaceTaskStats,
} from "../shared/space-checklist-schema";
import { keyFromDirectory } from "./canvas/paths";
import { fetchDaemonWorkspace } from "./daemon-rpc";
import type { LinkStore } from "./links";
import type { BoardStore } from "./store";
import type { TaxonomyStore } from "./taxonomy";
import { withTimeout } from "./timeout";

/**
 * Structural host interface for Paseo workspace metadata, agent listing, and timeline card emission.
 * Intentionally keeps ZERO `@getpaseo/*` imports so CLI bundles (`bin/notes.mjs`) stay prod-dep-only.
 */
export interface PaseoWorkspaceSyncHost {
  workspaces?: {
    get?: (workspaceId: string) => Promise<unknown> | unknown;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    list?: (options?: any) => Promise<unknown> | unknown;
    setMetadata?: (workspaceId: string, patch: Record<string, unknown>) => Promise<unknown> | unknown;
    ref?: (workspaceId: string) => {
      metadata?: unknown;
      current?: () => unknown;
      refresh?: () => Promise<unknown> | unknown;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      setMetadata?: (patch: Record<string, any>) => Promise<unknown> | unknown;
    } | null | undefined;
  };
  agents?: {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    list?: (options?: any) => Promise<unknown> | unknown;
    ref?: (agentId: string) => {
      current?: () => unknown;
      refresh?: () => Promise<unknown> | unknown;
      get?: () => Promise<unknown> | unknown;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      setMetadata?: (patch: Record<string, any>) => Promise<unknown> | unknown;
      timeline?: {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        append?: (item: any) => Promise<unknown> | unknown;
      };
    } | null | undefined;
  };
  timeline?: {
    emit?: (input: { agentId: string; kind: string; id?: string; data: unknown }) => Promise<unknown> | unknown;
  };
}

export interface PendingProjectActionPayload {
  kind: "auto_create_pool" | "auto_switch_pool" | "confirm_switch_pool";
  targetPoolId: string | null;
  targetPoolName: string;
  previousPoolId: string | null;
  previousPoolName: string | null;
  repoId: string | null;
  reason: string;
  createdAt: string;
  /** Optional fields preserving exact timeline card fidelity when flushed on first agent open. */
  actionId?: string;
  mode?: "applied" | "proposal";
  cardKind?: ProjectActionTimelineData["kind"];
  migrateSpaceTasks?: boolean;
  migratedTasks?: number;
}

const PENDING_ACTION_TTL_MS = 24 * 60 * 60 * 1000;

const pendingProjectActionSchema = z.object({
  kind: z.enum(["auto_create_pool", "auto_switch_pool", "confirm_switch_pool"]),
  targetPoolId: z.string().max(512).nullable(),
  targetPoolName: z.string().min(1).max(120),
  previousPoolId: z.string().max(512).nullable(),
  previousPoolName: z.string().max(120).nullable(),
  repoId: z.string().max(512).nullable(),
  reason: z.string().max(400),
  createdAt: z.string().min(1),
  actionId: z.string().min(1).max(160).optional(),
  mode: z.enum(["applied", "proposal"]).optional(),
  cardKind: z.enum(["auto_create_pool", "auto_bind_pool", "switch_pool", "create_and_switch_pool"]).optional(),
  migrateSpaceTasks: z.boolean().optional(),
  migratedTasks: z.number().int().nonnegative().optional(),
});

/** Per-workspace in-process serialization queue preventing races across concurrent hooks. */
const workspaceOpQueues = new Map<string, Promise<unknown>>();
/** Bounded in-memory cache of workspaces whose pending project action outbox was confirmed empty or flushed. */
const MAX_FLUSHED_PENDING_CACHE = 512;
const flushedPendingActionWorkspaces = new Set<string>();
/** Bounded in-memory set of consumed pending action IDs preventing replay across concurrent hooks. */
const MAX_CONSUMED_ACTION_IDS = 512;
const consumedPendingActionIds = new Set<string>();

function markPendingActionFlushed(workspaceId: string): void {
  const key = workspaceId.trim();
  if (!key) return;
  flushedPendingActionWorkspaces.delete(key);
  flushedPendingActionWorkspaces.add(key);
  if (flushedPendingActionWorkspaces.size > MAX_FLUSHED_PENDING_CACHE) {
    const oldest = flushedPendingActionWorkspaces.values().next().value;
    if (oldest !== undefined) flushedPendingActionWorkspaces.delete(oldest);
  }
}

function rememberConsumedActionId(actionId: string): void {
  const key = actionId.trim();
  if (!key) return;
  consumedPendingActionIds.delete(key);
  consumedPendingActionIds.add(key);
  if (consumedPendingActionIds.size > MAX_CONSUMED_ACTION_IDS) {
    const oldest = consumedPendingActionIds.values().next().value;
    if (oldest !== undefined) consumedPendingActionIds.delete(oldest);
  }
}

export function invalidatePendingActionFlushed(workspaceId: string): void {
  const key = workspaceId.trim();
  if (!key) return;
  flushedPendingActionWorkspaces.delete(key);
}

export function isPendingActionFlushed(workspaceId: string): boolean {
  const key = workspaceId.trim();
  return Boolean(key) && flushedPendingActionWorkspaces.has(key);
}

export function clearPendingActionFlushCache(): void {
  flushedPendingActionWorkspaces.clear();
  consumedPendingActionIds.clear();
}

export function enqueueWorkspaceOp<T>(workspaceId: string, fn: () => Promise<T>): Promise<T> {
  const key = workspaceId.trim();
  if (!key) return fn();
  const prev = workspaceOpQueues.get(key) ?? Promise.resolve();
  const run = prev.then(fn);
  const settled = run.then(() => undefined, () => undefined);
  workspaceOpQueues.set(key, settled);
  return run.finally(() => {
    if (workspaceOpQueues.get(key) === settled) workspaceOpQueues.delete(key);
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

/** Builds the localized title for a `project-action` interactive timeline card. */
export function buildProjectActionCardTitle(
  mode: ProjectActionTimelineData["mode"],
  kind: ProjectActionTimelineData["kind"],
  targetPoolName: string,
): string {
  if (mode === "proposal") {
    if (kind === "create_and_switch_pool") return t("projectAction.proposalCreateSwitch", { name: targetPoolName }) || targetPoolName;
    return t("projectAction.proposalSwitch", { name: targetPoolName }) || targetPoolName;
  }
  if (kind === "auto_create_pool") return t("projectAction.appliedAutoCreate", { name: targetPoolName }) || targetPoolName;
  if (kind === "auto_bind_pool") return t("projectAction.appliedAutoBind", { name: targetPoolName }) || targetPoolName;
  if (kind === "create_and_switch_pool") return t("projectAction.appliedCreateSwitch", { name: targetPoolName }) || targetPoolName;
  return t("projectAction.appliedSwitch", { name: targetPoolName }) || targetPoolName;
}

/** Emits a validated `project-action` timeline card via Paseo SDK (`agents.ref(id).timeline.append`) or structural `timeline.emit`. */
export async function emitProjectActionTimelineCard(
  paseo: PaseoWorkspaceSyncHost | undefined,
  agentId: string | null,
  data: ProjectActionTimelineData,
): Promise<boolean> {
  if (!agentId || !isRecord(paseo)) return false;
  let validated: ProjectActionTimelineData;
  try {
    validated = projectActionTimelineSchema.parse(data);
  } catch {
    return false;
  }
  const cardId = `project-action:${validated.actionId}`;

  try {
    const agents = isRecord(paseo.agents) ? paseo.agents : null;
    if (agents && typeof agents.ref === "function") {
      const handle = agents.ref(agentId);
      if (isRecord(handle) && isRecord(handle.timeline) && typeof handle.timeline.append === "function") {
        await handle.timeline.append({
          type: "plugin",
          id: cardId,
          kind: PROJECT_ACTION_TIMELINE_KIND,
          version: 1,
          data: validated,
        });
        return true;
      }
    }
    const timeline = isRecord(paseo.timeline) ? paseo.timeline : null;
    if (timeline && typeof timeline.emit === "function") {
      await timeline.emit({
        agentId,
        kind: PROJECT_ACTION_TIMELINE_KIND,
        id: cardId,
        data: validated,
      });
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

/** Safely writes metadata keys to a Paseo workspace; swallows unsupported-host or transient errors. */
export async function syncWorkspaceMetadataSafe(
  paseo: PaseoWorkspaceSyncHost | undefined,
  workspaceId: string,
  patch: Record<string, unknown>,
): Promise<boolean> {
  const wsId = workspaceId.trim();
  if (!wsId) return false;
  if (WORKSPACE_META_KEYS.PENDING_PROJECT_ACTION in patch && patch[WORKSPACE_META_KEYS.PENDING_PROJECT_ACTION] != null) {
    invalidatePendingActionFlushed(wsId);
  }
  if (!isRecord(paseo)) return false;
  const workspaces = isRecord(paseo.workspaces) ? paseo.workspaces : null;
  if (!workspaces) return false;
  try {
    if (typeof workspaces.ref === "function") {
      const handle = workspaces.ref(wsId);
      if (isRecord(handle) && typeof handle.setMetadata === "function") {
        await handle.setMetadata(patch);
        return true;
      }
    }
    if (typeof workspaces.setMetadata === "function") {
      await workspaces.setMetadata(wsId, patch);
      return true;
    }
    return false;
  } catch {
    /* Hosts without entityMetadata or transient errors must never break core persistence */
    return false;
  }
}

export interface WorkspaceTaskStatsDesignsProvider {
  statusForWorkspace?: (
    wsId: string,
    cwdKey?: string | null,
  ) => Promise<
    | { count: number; totalOpenDecisions?: number; design?: { lifecycleState?: string; openDecisions?: number } | null }
    | Array<{ lifecycleState?: string; openDecisionCount?: number; openDecisions?: number; archived?: boolean }>
    | null
    | undefined
  >;
}

export interface SyncWorkspaceTaskStatsDeps {
  paseo?: PaseoWorkspaceSyncHost;
  workspaceId: string;
  cwd?: string | null;
  boards: BoardStore;
  links: LinkStore;
  designs?: WorkspaceTaskStatsDesignsProvider;
  launches?: { taskIdsForWorkspace?: (wsId: string) => Promise<string[]> };
}

export interface LegacySyncWorkspaceTaskStatsDeps {
  boards: BoardStore;
  links: LinkStore;
  designs?: WorkspaceTaskStatsDesignsProvider;
  launches?: { taskIdsForWorkspace?: (wsId: string) => Promise<string[]> };
}

/**
 * Computes zero-polling Space task & design counts using `boards.getItemsByIds(taskIds)` (never `readAll`)
 * and syncs them into `workspace.metadata[WORKSPACE_META_KEYS.TASK_STATS]`.
 */
export async function syncWorkspaceTaskStatsMetadata(
  deps: SyncWorkspaceTaskStatsDeps,
): Promise<SpaceTaskStats>;
export async function syncWorkspaceTaskStatsMetadata(
  deps: LegacySyncWorkspaceTaskStatsDeps,
  paseo: PaseoWorkspaceSyncHost | unknown | undefined,
  workspaceId: string,
  cwd?: string | null,
): Promise<SpaceTaskStats>;
export async function syncWorkspaceTaskStatsMetadata(
  deps: SyncWorkspaceTaskStatsDeps | LegacySyncWorkspaceTaskStatsDeps,
  paseoArg?: PaseoWorkspaceSyncHost | unknown | undefined,
  workspaceIdArg?: string,
  cwdArg?: string | null,
): Promise<SpaceTaskStats> {
  const isObjectCall = "workspaceId" in deps && typeof deps.workspaceId === "string";
  const paseo = (isObjectCall ? deps.paseo : paseoArg) as PaseoWorkspaceSyncHost | undefined;
  const wsId = (isObjectCall ? deps.workspaceId : (workspaceIdArg ?? "")).trim();
  const cwd = isObjectCall ? deps.cwd : cwdArg;
  const cwdKey = cwd && !cwd.startsWith("pn:") ? keyFromDirectory(cwd) : null;

  const [linkIndex, launchTaskIds, designStatus] = await Promise.all([
    deps.links.snapshotIndex().catch(() => null),
    deps.launches?.taskIdsForWorkspace ? deps.launches.taskIdsForWorkspace(wsId).catch(() => []) : Promise.resolve([]),
    deps.designs?.statusForWorkspace ? deps.designs.statusForWorkspace(wsId, cwdKey).catch(() => null) : Promise.resolve(null),
  ]);

  const taskIds = new Set<string>([
    ...(linkIndex?.tasksBySpace.get(wsId) ?? []),
    ...launchTaskIds,
  ]);

  let active = 0;
  let doing = 0;
  let done = 0;
  let inbox = 0;

  if (taskIds.size > 0) {
    let itemsMap: Map<string, { item: BoardItem; projectId: string }>;
    if (typeof deps.boards.getItemsByIds === "function") {
      itemsMap = await deps.boards.getItemsByIds(taskIds).catch(() => new Map());
    } else {
      const foundList = await Promise.all([...taskIds].map(id => deps.boards.getItem(id).catch(() => null)));
      itemsMap = new Map();
      for (const found of foundList) {
        if (found) itemsMap.set(found.item.id, found);
      }
    }
    for (const { item } of itemsMap.values()) {
      if (item.deletedAt !== null || item.kind === "prompt") continue;
      if (item.status === "doing") {
        doing += 1;
        active += 1;
      } else if (item.status === "todo") {
        active += 1;
      } else if (item.status === "done") {
        done += 1;
      } else if (item.status === "inbox") {
        inbox += 1;
      }
    }
  }

  let designCount: number;
  if (Array.isArray(designStatus)) {
    designCount = designStatus.filter(entry => !entry.archived).length;
  } else if (isRecord(designStatus) && typeof designStatus.count === "number") {
    designCount = Math.max(0, Math.floor(designStatus.count));
  } else {
    designCount = linkIndex?.designsBySpace.get(wsId)?.length ?? 0;
  }

  const stats = spaceTaskStatsSchema.parse({
    active,
    doing,
    done,
    inbox,
    designs: designCount,
    updatedAt: new Date().toISOString(),
  });

  if (wsId) {
    await syncWorkspaceMetadataSafe(paseo, wsId, {
      [WORKSPACE_META_KEYS.TASK_STATS]: stats,
    });
  }

  return stats;
}

const MAX_NEEDS_YOU_COUNT = 100_000;

function clampNeedsCount(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(MAX_NEEDS_YOU_COUNT, Math.trunc(value)));
}

function parseAgentNeedsMeta(metadata: unknown): { reason?: string; count?: number } | null {
  if (!isRecord(metadata)) return null;
  const raw = metadata[AGENT_META_KEYS.NEEDS_YOU];
  if (!isRecord(raw)) return null;
  const reason = nonEmptyString(raw.reason) ?? undefined;
  const count = typeof raw.count === "number" && Number.isFinite(raw.count) ? clampNeedsCount(raw.count) : undefined;
  return { reason, count };
}

export interface RecomputeWorkspaceNeedsYouOptions {
  onAgentInspected?: (info: { agentId: string; livePermissionCount: number }) => void;
  /** Additional candidate agent IDs for this Space (e.g. projectless agents omitted from plugin `agents.list()`). */
  knownAgentIds?: Iterable<string>;
  /**
   * When true, allows clearing `WORKSPACE_META_KEYS.NEEDS_YOU` to `null` even when `agents.list()` and
   * `knownAgentIds` yield zero verified active agents (e.g. explicit clear after resolving the last known blocker).
   */
  allowClearWhenEmpty?: boolean;
}

/**
 * Recomputes a Space's aggregate `needsYou` pending count from live non-archived top-level agents
 * and writes `WORKSPACE_META_KEYS.NEEDS_YOU` (`null` when 0 and at least one active agent was verified
 * or `allowClearWhenEmpty === true`).
 */
export async function recomputeWorkspaceNeedsYou(
  paseo: PaseoWorkspaceSyncHost | undefined,
  workspaceId: string,
  options?: RecomputeWorkspaceNeedsYouOptions,
): Promise<{ count: number; needsYou: boolean }> {
  const wsId = workspaceId.trim();
  const agents = isRecord(paseo) && isRecord(paseo.agents)
    ? (paseo.agents as NonNullable<PaseoWorkspaceSyncHost["agents"]>)
    : null;
  if (!wsId) {
    return { count: 0, needsYou: false };
  }
  const listFn = agents && typeof agents.list === "function" ? agents.list : null;
  const refFn = agents && typeof agents.ref === "function" ? agents.ref : null;
  if (!listFn && !refFn) {
    if (options?.allowClearWhenEmpty === true) {
      await syncWorkspaceMetadataSafe(paseo, wsId, {
        [WORKSPACE_META_KEYS.NEEDS_YOU]: null,
      });
    }
    return { count: 0, needsYou: false };
  }

  let rawList: unknown[] | null = null;
  if (listFn) {
    try {
      const listed = await withTimeout(
        Promise.resolve(
          listFn.call(agents, {
            workspaceId: wsId,
            filter: { workspaceId: wsId, includeArchived: false },
            page: { limit: 200 },
          }),
        ),
        2_500,
      );
      rawList = isRecord(listed)
        ? (Array.isArray(listed.entries) ? listed.entries : Array.isArray(listed.agents) ? listed.agents : null)
        : Array.isArray(listed)
          ? listed
          : null;
    } catch {
      rawList = null;
    }
  }

  if (!rawList && (!refFn || !options?.knownAgentIds)) {
    if (options?.allowClearWhenEmpty === true) {
      await syncWorkspaceMetadataSafe(paseo, wsId, {
        [WORKSPACE_META_KEYS.NEEDS_YOU]: null,
      });
    }
    return { count: 0, needsYou: false };
  }

  const seenAgentIds = new Set<string>();
  let permissionCount = 0;
  let errorCount = 0;
  let verifiedActiveAgents = 0;

  const inspectAgent = (rawEntry: unknown, fallbackId?: string): void => {
    if (!isRecord(rawEntry)) return;
    const agent = isRecord(rawEntry.agent) ? rawEntry.agent : rawEntry;
    const inspectedAgentId = nonEmptyString(agent.id) ?? (fallbackId ? nonEmptyString(fallbackId) : null);
    if (inspectedAgentId) {
      if (seenAgentIds.has(inspectedAgentId)) return;
      seenAgentIds.add(inspectedAgentId);
    }
    const agentWsId = nonEmptyString(agent.workspaceId);
    if (agentWsId && agentWsId !== wsId) return;
    if (agent.archivedAt || agent.background || agent.parentAgentId) return;
    const labels = isRecord(agent.labels) ? agent.labels : null;
    if (labels?.["paseo.parent-agent-id"]) return;

    verifiedActiveAgents += 1;

    const pendingList = Array.isArray(agent.pendingPermissions) ? agent.pendingPermissions : null;
    const pendingNumRaw =
      typeof agent.pendingPermissionCount === "number" && Number.isFinite(agent.pendingPermissionCount)
        ? clampNeedsCount(agent.pendingPermissionCount)
        : null;
    const hasExplicitPending = pendingList !== null || pendingNumRaw !== null;
    const pendingLen = pendingList ? pendingList.length : 0;
    const pendingNum = pendingNumRaw ?? 0;
    const status = nonEmptyString(agent.status);
    const attention = nonEmptyString(agent.attentionReason) ?? nonEmptyString(agent.attention);
    const meta = parseAgentNeedsMeta(agent.metadata);
    const metaPerm = meta?.reason === "permission" && (meta.count === undefined || meta.count > 0);
    const metaErr = meta?.reason === "error" && (meta.count === undefined || meta.count > 0);

    const liveWaitingPermission =
      pendingLen > 0
      || pendingNum > 0
      || status === "waiting_permission"
      || status === "waiting"
      || attention === "permission";
    const livePermissionCount = liveWaitingPermission ? Math.max(1, pendingLen, pendingNum) : 0;
    // Distinguish "host omitted pendingPermissions" (e.g. agents.list summary) from explicit `pendingPermissions: []`:
    // only report `livePermissionCount === 0` when the host explicitly provided a pending-permissions field.
    if (inspectedAgentId && options?.onAgentInspected && (liveWaitingPermission || hasExplicitPending)) {
      options.onAgentInspected({ agentId: inspectedAgentId, livePermissionCount });
    }

    const explicitZeroLivePermissions = hasExplicitPending && !liveWaitingPermission;
    const waitingPermission = liveWaitingPermission || (!explicitZeroLivePermissions && metaPerm);
    if (waitingPermission) {
      permissionCount += Math.max(1, pendingLen, pendingNum, metaPerm ? (meta?.count ?? 0) : 0);
    }

    const errored =
      status === "error"
      || status === "failed"
      || attention === "error"
      || metaErr;
    if (errored) {
      errorCount += 1;
    }
  };

  for (const rawEntry of rawList ?? []) {
    inspectAgent(rawEntry);
  }

  // Hydrate known agent IDs absent from `agents.list()` (e.g. projectless agents on Paseo 0.22.4 plugin connections).
  if (refFn && options?.knownAgentIds) {
    const missingIds: string[] = [];
    const queued = new Set<string>();
    for (const rawId of options.knownAgentIds) {
      const id = nonEmptyString(rawId);
      if (!id || seenAgentIds.has(id) || queued.has(id)) continue;
      queued.add(id);
      missingIds.push(id);
      if (missingIds.length >= 20) break;
    }
    if (missingIds.length > 0) {
      const limit = pLimit(6);
      const hydrated = await Promise.all(
        missingIds.map(id =>
          limit(async () => {
            try {
              const handle = refFn.call(agents, id);
              if (!isRecord(handle)) return null;
              const read =
                typeof handle.refresh === "function"
                  ? handle.refresh
                  : typeof handle.get === "function"
                    ? handle.get
                    : null;
              if (!read) return null;
              const raw = await withTimeout(Promise.resolve(read.call(handle)), 1_500);
              if (!isRecord(raw)) return null;
              return { id, raw };
            } catch {
              return null;
            }
          }),
        ),
      );
      for (const entry of hydrated) {
        if (entry) inspectAgent(entry.raw, entry.id);
      }
    }
  }

  if (!rawList && verifiedActiveAgents === 0 && options?.allowClearWhenEmpty !== true) {
    return { count: 0, needsYou: false };
  }

  const count = clampNeedsCount(permissionCount + errorCount);
  if (count > 0) {
    const nowIso = new Date().toISOString();
    await syncWorkspaceMetadataSafe(paseo, wsId, {
      [WORKSPACE_META_KEYS.NEEDS_YOU]: spaceNeedsYouMetaSchema.parse({
        count,
        reason: permissionCount > 0 ? "permission" : "error",
        at: nowIso,
      }),
    });
    return { count, needsYou: true };
  }

  // Never blindly wipe existing NEEDS_YOU when `agents.list()` returned 0 entries and no knownAgentId was verified.
  if (verifiedActiveAgents > 0 || options?.allowClearWhenEmpty === true) {
    await syncWorkspaceMetadataSafe(paseo, wsId, {
      [WORKSPACE_META_KEYS.NEEDS_YOU]: null,
    });
  }

  return { count: 0, needsYou: false };
}

/** Persists or clears `WORKSPACE_META_KEYS.PENDING_PROJECT_ACTION` on a workspace. */
export async function writePendingProjectAction(
  paseo: PaseoWorkspaceSyncHost | undefined,
  workspaceId: string,
  payload: PendingProjectActionPayload | null,
): Promise<void> {
  const wsId = workspaceId.trim();
  if (!wsId) return;
  if (payload !== null) {
    invalidatePendingActionFlushed(wsId);
  }
  await syncWorkspaceMetadataSafe(paseo, wsId, {
    [WORKSPACE_META_KEYS.PENDING_PROJECT_ACTION]: payload,
  });
}

async function readWorkspaceMetadata(
  paseo: PaseoWorkspaceSyncHost | undefined,
  workspaceId: string,
): Promise<Record<string, unknown> | null> {
  if (!isRecord(paseo) || !isRecord(paseo.workspaces)) return null;
  const workspaces = paseo.workspaces;
  const extractMeta = (raw: unknown): Record<string, unknown> | null => {
    if (!isRecord(raw)) return null;
    return isRecord(raw.metadata) ? raw.metadata : null;
  };

  let directMeta: Record<string, unknown> | null = null;
  try {
    if (typeof workspaces.ref === "function") {
      const handle = workspaces.ref(workspaceId);
      if (isRecord(handle)) {
        directMeta =
          (typeof handle.current === "function" ? extractMeta(handle.current()) : null)
          ?? (isRecord(handle.metadata) ? handle.metadata : null);
        if (directMeta && directMeta[WORKSPACE_META_KEYS.PENDING_PROJECT_ACTION] != null) {
          return directMeta;
        }
        if (typeof handle.refresh === "function") {
          const refreshed = await withTimeout(Promise.resolve(handle.refresh()), 1_500).catch(() => null);
          const refreshedMeta = extractMeta(refreshed);
          if (refreshedMeta && refreshedMeta[WORKSPACE_META_KEYS.PENDING_PROJECT_ACTION] != null) {
            return refreshedMeta;
          }
          if (refreshedMeta) return refreshedMeta;
          if (isRecord(refreshed) && refreshed.metadata === undefined) {
            return directMeta ?? {};
          }
        }
      }
    }

    if (typeof workspaces.get === "function") {
      const got = await withTimeout(Promise.resolve(workspaces.get(workspaceId)), 1_500).catch(() => null);
      const gotMeta = extractMeta(got);
      if (gotMeta) return gotMeta;
      if (isRecord(got) && got.metadata === undefined) return {};
    }

    if (typeof workspaces.list === "function") {
      const listed = await withTimeout(Promise.resolve(workspaces.list({ page: { limit: 200 } })), 1_500).catch(() => null);
      const entries = isRecord(listed) && Array.isArray(listed.entries) ? listed.entries : [];
      const found = entries.find(entry => isRecord(entry) && nonEmptyString(entry.id) === workspaceId);
      const foundMeta = extractMeta(found);
      if (foundMeta) return foundMeta;
    }

    // Fallback to loopback daemon WS when plugin `ref().refresh()` returned null (projectless Spaces on Paseo 0.22.x).
    const daemonSnap = await fetchDaemonWorkspace(workspaceId).catch(() => null);
    const daemonMeta = extractMeta(daemonSnap);
    if (daemonMeta) return daemonMeta;
    if (daemonSnap && daemonSnap.metadata === undefined) return directMeta ?? {};
  } catch {
    return directMeta;
  }
  return directMeta;
}

/**
 * Flushes a queued `project-action` timeline card onto the Space's newly opened agent after checking TTL (< 24h)
 * and verifying the pending action has not gone stale. Clears `PENDING_PROJECT_ACTION: null` only after successful
 * delivery or when the payload is invalid, expired, or stale — preserving the outbox on transient emit failure.
 */
export async function flushPendingProjectAction(deps: {
  paseo?: PaseoWorkspaceSyncHost;
  workspaceId: string;
  agentId: string;
  links: LinkStore;
  taxonomy: TaxonomyStore;
  now?: () => number;
}): Promise<boolean> {
  const wsId = deps.workspaceId.trim();
  const agentId = deps.agentId.trim();
  if (!wsId || !agentId || !deps.paseo) return false;

  return enqueueWorkspaceOp(wsId, async () => {
    const metadata = await readWorkspaceMetadata(deps.paseo, wsId);
    if (!metadata) return false;
    const raw = metadata[WORKSPACE_META_KEYS.PENDING_PROJECT_ACTION];
    if (raw === undefined || raw === null) {
      markPendingActionFlushed(wsId);
      return false;
    }

    let shouldClear = false;
    try {
      const parsed = pendingProjectActionSchema.safeParse(raw);
      if (!parsed.success) {
        shouldClear = true;
        return false;
      }
      const payload = parsed.data;
      const actionKey =
        payload.actionId
        ?? `${wsId}:${payload.createdAt}:${payload.kind}:${payload.targetPoolId ?? ""}:${payload.targetPoolName}`;
      if (consumedPendingActionIds.has(actionKey)) {
        shouldClear = true;
        return false;
      }

      const nowMs = (deps.now ?? Date.now)();
      const createdMs = Date.parse(payload.createdAt);
      if (!Number.isFinite(createdMs) || nowMs - createdMs >= PENDING_ACTION_TTL_MS) {
        shouldClear = true;
        return false;
      }

      const [currentPoolId, taxonomy] = await Promise.all([
        deps.links.spaceProjectOf(wsId).catch(() => null),
        deps.taxonomy.read().catch(() => ({ revision: 0, pools: [], filters: [] })),
      ]);

      if (payload.kind === "auto_create_pool" || payload.kind === "auto_switch_pool") {
        if (!payload.targetPoolId || currentPoolId !== payload.targetPoolId) {
          shouldClear = true;
          return false;
        }
      } else {
        // confirm_switch_pool
        if (payload.targetPoolId !== null && currentPoolId === payload.targetPoolId) {
          shouldClear = true;
          return false;
        }
        if (payload.targetPoolId === null && currentPoolId) {
          const currentPool = taxonomy.pools.find(pool => pool.id === currentPoolId);
          if (currentPool && currentPool.name.trim().toLowerCase() === payload.targetPoolName.trim().toLowerCase()) {
            shouldClear = true;
            return false;
          }
        }
      }

      const mode: ProjectActionTimelineData["mode"] =
        payload.mode ?? (payload.kind === "confirm_switch_pool" ? "proposal" : "applied");
      const cardKind: ProjectActionTimelineData["kind"] =
        payload.cardKind ??
        (payload.kind === "auto_create_pool"
          ? "auto_create_pool"
          : payload.kind === "auto_switch_pool"
            ? "switch_pool"
            : payload.targetPoolId
              ? "switch_pool"
              : "create_and_switch_pool");

      const targetPoolName =
        (payload.targetPoolId ? taxonomy.pools.find(pool => pool.id === payload.targetPoolId)?.name : null)
        ?? payload.targetPoolName;
      const previousPoolName =
        (payload.previousPoolId ? taxonomy.pools.find(pool => pool.id === payload.previousPoolId)?.name : null)
        ?? payload.previousPoolName;

      const cardData: ProjectActionTimelineData = {
        actionId: payload.actionId ?? randomUUID(),
        mode,
        kind: cardKind,
        workspaceId: wsId,
        title: buildProjectActionCardTitle(mode, cardKind, targetPoolName),
        ...(payload.reason ? { reason: payload.reason.slice(0, 400) } : {}),
        targetPoolId: payload.targetPoolId,
        targetPoolName,
        previousPoolId: payload.previousPoolId,
        previousPoolName,
        repoId: payload.repoId,
        migrateSpaceTasks: payload.migrateSpaceTasks ?? (payload.kind !== "auto_create_pool"),
        migratedTasks: payload.migratedTasks ?? 0,
        at: payload.createdAt,
      };

      const emitted = await emitProjectActionTimelineCard(deps.paseo, agentId, cardData);
      if (emitted) {
        rememberConsumedActionId(actionKey);
        shouldClear = true;
      }
      return emitted;
    } finally {
      if (shouldClear) {
        await writePendingProjectAction(deps.paseo, wsId, null);
        markPendingActionFlushed(wsId);
      } else {
        invalidatePendingActionFlushed(wsId);
      }
    }
  });
}
