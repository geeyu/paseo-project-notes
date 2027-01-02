import { existsSync } from "node:fs";
import path from "node:path";
import { LRUCache } from "lru-cache";
import pLimit from "p-limit";
import type { DesignWorkflowFile } from "../../shared/canvas/design";
import { sanitizeDisplayTitle } from "../../shared/display-labels";
import { designRef } from "../../shared/links";
import { t } from "../../shared/text";
import type { WorkflowConfig } from "../../shared/workflows";
import { readDesignMeta } from "../design-library";
import {
  ITEM_LABEL,
  resolveTaskDevAgents,
  type DevAgentLaunchRecord,
  type TaskAgentEntry,
} from "../dev-agents";
import { DeferredSend } from "../deferred-send";
import { LaunchSqliteRepo } from "../launch-store/sqlite-repo";
import type { LinkStore } from "../links";
import { paseoHostGateway } from "../paseo-host-gateway";
import type { StateReason, WorkspaceStateBus } from "../state-bus";
import { readSendCapabilitiesFromPaseo } from "../steerable-providers";
import { pluginDataRoot, type BoardStore } from "../store";
import { unifiedDbPath } from "../unified-db";
import { syncWorkspaceTaskStatsMetadata, type PaseoWorkspaceSyncHost } from "../workspace-sync";
import { designKeyFor } from "./paths";

export interface CanvasHandlerOptions {
  /** Cached launch records (LaunchService), so bound/implementation lookups never scan launches/ per call. */
  launchRecords?: () => Promise<DevAgentLaunchRecord[]>;
  /** Live agent ids in Paseo; null when lookup is unavailable and records are trusted as-is. */
  listActiveAgentIds?: (paseo: unknown, candidateIds?: readonly string[]) => Promise<Set<string> | null>;
  /** Real-time workspace state bus to notify chat footers & galleries on workflow changes. */
  stateBus?: WorkspaceStateBus;
  /** First-class links.json store so independent dsn-* designs resolve linked tasks for dev-agent sync, clean up on delete, and notify bound Spaces. */
  links?: Pick<LinkStore, "snapshotIndex"> & Partial<Pick<LinkStore, "removeDesignLinks" | "unlink">> & {
    unlinkAllForEntity?: (entityType: string, entityId: string) => Promise<unknown>;
  };
  /** Optional stores for zero-polling TASK_STATS metadata sync when designs are mutated or deleted. */
  boards?: BoardStore;
  launches?: { taskIdsForWorkspace(wsId: string): Promise<string[]> };
  designs?: { statusForWorkspace(wsId: string, cwdKey?: string | null): Promise<{ count: number }> };
  /** Shared anti-interrupt send ledger; revision syncs go through it. */
  deferredSend?: Pick<DeferredSend, "enqueue">;
  /** Reads the active workflow config so design handoff carries configured implement-stage skill pointers. */
  readWorkflowConfig?: () => Promise<WorkflowConfig>;
  /** Optional abort signal to reset handler-scoped caches on plugin shutdown/cleanup. */
  signal?: AbortSignal;
  /** Optional environment override for SQLite metadata cleanup & library paths. */
  env?: Record<string, string | undefined>;
}

export type DesignEmitReason = "design" | "design:comment" | "design:tweak";

export interface CanvasHandlerRuntime {
  readonly now: () => number;
  readonly options: CanvasHandlerOptions;
  readonly guided: LRUCache<string, true>;
  readonly launchRecords: () => Promise<DevAgentLaunchRecord[]>;
  readonly deferredSend: Pick<DeferredSend, "enqueue">;
  readonly assertDesignNotArchived: (root: string, workspaceId: string, slug: string) => Promise<void>;
  readonly collectDesignWorkspaces: (root: string, workspaceId: string, slug: string) => Promise<Set<string>>;
  readonly syncDesignWorkspacesTaskStats: (targets: Iterable<string>, paseo: unknown) => void;
  readonly emitDesignChanged: (
    root: string,
    workspaceId: string,
    slug: string,
    paseo?: unknown,
    reason?: DesignEmitReason,
  ) => Promise<void>;
}

export function isInside(parent: string, target: string): boolean {
  const relative = path.relative(parent, target);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

async function hydrateAgentById(paseo: unknown, agentId: string): Promise<TaskAgentEntry["agent"] | null> {
  const snapshot = await paseoHostGateway.inspectAgent(paseo, agentId, {
    timeoutMs: 1_500,
    fallbackToList: false,
  });
  if (!snapshot) return null;
  return {
    id: snapshot.id,
    title: snapshot.title,
    ...(snapshot.status ? { status: snapshot.status } : {}),
    archivedAt: snapshot.archivedAt,
    workspaceId: snapshot.workspaceId,
    ...(snapshot.labels ? { labels: snapshot.labels } : {}),
  };
}

/** Agents labelled with a task, read through `PaseoHostGateway`; an unavailable directory yields none. */
async function taskAgents(paseo: unknown, itemId: string): Promise<TaskAgentEntry[]> {
  const snapshots = await paseoHostGateway.listAgentsByLabels(
    paseo,
    { [ITEM_LABEL]: itemId },
    { includeArchived: false, pageLimit: 50 },
  );
  return snapshots.map((snapshot) => ({
    agent: {
      id: snapshot.id,
      title: snapshot.title,
      ...(snapshot.status ? { status: snapshot.status } : {}),
      archivedAt: snapshot.archivedAt,
      workspaceId: snapshot.workspaceId,
      ...(snapshot.labels ? { labels: snapshot.labels } : {}),
    },
  }));
}

/** Test/standalone fallback when no LaunchService cache was injected; reads SQLite `execution_runs`. */
async function scanLaunchRecords(env?: Record<string, string | undefined>): Promise<DevAgentLaunchRecord[]> {
  const rootDir = pluginDataRoot(env);
  if (!existsSync(unifiedDbPath(rootDir, env))) return [];
  try {
    const repo = new LaunchSqliteRepo(rootDir);
    if (!repo.hasDbFile()) return [];
    const rows = repo.db()
      .prepare(
        `SELECT item_id, agent_id, workflow_stage, archived_at, stage, bound, workspace_id
         FROM execution_runs
         ORDER BY updated_at DESC, launch_id ASC`,
      )
      .all() as Array<{
        item_id: string;
        agent_id: string | null;
        workflow_stage: string | null;
        archived_at: string | null;
        stage: string;
        bound: number;
        workspace_id: string | null;
      }>;
    return rows.map(row => ({
      itemId: row.item_id || null,
      agentId: row.agent_id ?? null,
      workflowStage: row.workflow_stage ?? null,
      archivedAt: row.archived_at ?? null,
      stage: row.stage ?? null,
      bound: row.bound === 1,
      workspaceId: row.workspace_id ?? null,
    }));
  } catch {
    return [];
  }
}

function noteIdFromDesignKey(key: string | null): string | null {
  return key?.startsWith("note-") ? key.slice("note-".length) : null;
}

/** Resolves task ids linked to a design: entity_links (`design_task`) -> legacy `note-<itemId>` key. */
export async function resolveLinkedTaskIds(
  key: string | null,
  slug: string,
  links?: Pick<LinkStore, "snapshotIndex">,
): Promise<string[]> {
  if (!key) return [];
  const ref = designRef(key, slug);
  if (links) {
    const index = await links.snapshotIndex().catch(() => null);
    const linked = index?.tasksByDesign.get(ref) ?? [];
    if (linked.length > 0) {
      const ordered = [...linked.filter((entry) => entry.role === "primary"), ...linked.filter((entry) => entry.role !== "primary")];
      return [...new Set(ordered.map((entry) => entry.taskId))];
    }
  }
  const fallback = noteIdFromDesignKey(key);
  return fallback ? [fallback] : [];
}

export async function resolveDevAgentsForTasks(
  itemIds: readonly string[],
  paseo: unknown,
  readLaunches: () => Promise<DevAgentLaunchRecord[]>,
  listActive?: (paseo: unknown, candidateIds?: readonly string[]) => Promise<Set<string> | null>,
) {
  if (itemIds.length === 0) return [];
  const itemIdSet = new Set(itemIds);
  const records = await readLaunches();
  const candidateAgentIds = [
    ...new Set(
      records
        .filter(
          r =>
            r.itemId
            && itemIdSet.has(r.itemId)
            && !r.archivedAt
            && typeof r.agentId === "string"
            && r.agentId.trim().length > 0,
        )
        .map(r => r.agentId!.trim()),
    ),
  ];

  const [activeAgentIds, listedByTask] = await Promise.all([
    listActive ? listActive(paseo, candidateAgentIds).catch(() => null) : Promise.resolve(null),
    Promise.all(itemIds.map(async itemId => ({ itemId, entries: await taskAgents(paseo, itemId) }))),
  ]);

  const listedIds = new Set<string>();
  for (const { entries } of listedByTask) {
    for (const entry of entries) listedIds.add(entry.agent.id);
  }

  // Hydrate launch-record agents absent from `agents.list()` (e.g. projectless Spaces in Paseo 0.22.4 plugins)
  // so live dev agents are surfaced in `getDesign` and `syncRevisionToDev` never falsely throws NO_DEV_AGENT.
  const missingIds = candidateAgentIds.filter(id => !listedIds.has(id)).slice(0, 20);
  const hydratedLiveById = new Map<string, TaskAgentEntry["agent"]>();
  if (missingIds.length > 0) {
    const limit = pLimit(6);
    await Promise.all(
      missingIds.map(id =>
        limit(async () => {
          const agent = await hydrateAgentById(paseo, id);
          if (agent && !agent.archivedAt) {
            hydratedLiveById.set(agent.id, agent);
          }
        }),
      ),
    );
  }

  let effectiveActiveAgentIds: ReadonlySet<string> | null = activeAgentIds;
  if (activeAgentIds && hydratedLiveById.size > 0) {
    const merged = new Set(activeAgentIds);
    for (const id of hydratedLiveById.keys()) merged.add(id);
    effectiveActiveAgentIds = merged;
  }

  const seen = new Set<string>();
  const resolved: ReturnType<typeof resolveTaskDevAgents> = [];
  for (const { itemId, entries } of listedByTask) {
    const combinedEntries = [...entries];
    const entryIds = new Set(entries.map(e => e.agent.id));
    for (const agent of hydratedLiveById.values()) {
      if (entryIds.has(agent.id)) continue;
      if (agent.labels?.[ITEM_LABEL] === itemId) {
        combinedEntries.push({ agent });
        entryIds.add(agent.id);
      }
    }
    const agents = resolveTaskDevAgents({
      itemId,
      launchRecords: records,
      taskAgents: combinedEntries,
      activeAgentIds: effectiveActiveAgentIds,
    });
    const fallbackTitle = t("boot.unnamedAgent") || "Session agent";
    for (const agent of agents) {
      if (seen.has(agent.agentId)) continue;
      seen.add(agent.agentId);
      const hydrated = hydratedLiveById.get(agent.agentId);
      const cleanExisting = agent.title && agent.title !== fallbackTitle
        ? sanitizeDisplayTitle(agent.title)
        : null;
      const cleanHydrated = hydrated ? sanitizeDisplayTitle(hydrated.title) : null;
      resolved.push({
        ...agent,
        title: cleanExisting ?? cleanHydrated ?? fallbackTitle,
        status: agent.status && agent.status !== "unknown" ? agent.status : (hydrated?.status ?? "unknown"),
      });
    }
  }
  return resolved;
}

/** The library key for a workspace's design folder. */
export function libraryKeyFor(root: string, _workspaceId?: string): string | null {
  try {
    return designKeyFor(root);
  } catch {
    return null;
  }
}

export function syncedVersionOf(workflow: DesignWorkflowFile, agentId: string): string | null {
  for (let index = workflow.baselines.length - 1; index >= 0; index -= 1) {
    const baseline = workflow.baselines[index]!;
    if (baseline.syncedAgentIds.includes(agentId)) return baseline.version;
  }
  return null;
}

export function buildSyncMessage(
  slug: string,
  title: string,
  baselineVersion: string,
  workflow: DesignWorkflowFile,
  manifest: { artboards: Array<{ id: string; title: string; file: string }> } | null,
): string {
  const baseline = workflow.baselines.find((candidate) => candidate.version === baselineVersion);
  const changes = baseline?.changes ?? [];
  const lines = [t("serverCanvas.syncHeader", { title, version: baselineVersion, slug })];
  if (changes.length > 0) {
    lines.push("", t("serverCanvas.syncChangesHeading"));
    for (const change of changes) {
      const artboard = change.artboardId ? manifest?.artboards.find((candidate) => candidate.id === change.artboardId) : undefined;
      const target = change.artboardId ?? change.stageId ?? t("serverCanvas.syncTargetOverall");
      lines.push(artboard
        ? t("serverCanvas.syncChangeItemWithArtboard", { kind: change.kind, target, artboard: artboard.title, summary: change.summary })
        : t("serverCanvas.syncChangeItem", { kind: change.kind, target, summary: change.summary }));
    }
    const files = [
      ...new Set(
        changes
          .map((change) => (change.artboardId ? manifest?.artboards.find((candidate) => candidate.id === change.artboardId)?.file : undefined))
          .filter((file): file is string => Boolean(file)),
      ),
    ];
    if (files.length > 0) {
      lines.push("", t("serverCanvas.syncAffectedFilesHeading"));
      for (const file of files) lines.push(`- ${file}`);
    }
  }
  return lines.join("\n");
}

export type VersionEvent = { type: "changed"; version: string } | { type: "error"; message: string };

/** The hub's own words for a failure, short enough to show in a toast. */
export function oneLine(text: string, max = 300): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** Turns watcher callbacks into subscription events; a released subscription drops them. */
export function changeFeed(push: (event: VersionEvent) => Promise<void>) {
  return {
    onVersion: (version: string) => {
      void push({ type: "changed", version }).catch(() => {});
    },
    onError: (message: string) => {
      void push({ type: "error", message: oneLine(message, 500) }).catch(() => {});
    },
  };
}

export function createCanvasHandlerRuntime(
  now: () => number,
  options: CanvasHandlerOptions,
): { runtime: CanvasHandlerRuntime; resetGuided: () => void } {
  /** Bounded cache of workspaces whose guide has been brought up to date during this plugin run. */
  const guided = new LRUCache<string, true>({ max: 256 });
  const resetGuided = () => {
    guided.clear();
  };
  if (options.signal) {
    if (options.signal.aborted) resetGuided();
    else options.signal.addEventListener("abort", resetGuided, { once: true });
  }

  const launchRecords = (): Promise<DevAgentLaunchRecord[]> =>
    (options.launchRecords ? options.launchRecords() : scanLaunchRecords(options.env)).catch(() => []);

  const deferredSend: Pick<DeferredSend, "enqueue"> = options.deferredSend ?? new DeferredSend({
    file: path.join(pluginDataRoot(options.env), "deferred-send.json"),
    capabilities: (paseo) => readSendCapabilitiesFromPaseo(paseo),
  });

  const assertDesignNotArchived = async (root: string, workspaceId: string, slug: string): Promise<void> => {
    const key = libraryKeyFor(root, workspaceId);
    if (!key) return;
    const ref = designRef(key, slug);
    const meta = await readDesignMeta(options.env).catch(() => ({} as Record<string, { archived?: boolean }>));
    if (meta[ref]?.archived === true) {
      throw new Error(`DESIGN_ARCHIVED: Design ${ref} is archived and read-only; unarchive it before editing`);
    }
  };

  const collectDesignWorkspaces = async (root: string, workspaceId: string, slug: string): Promise<Set<string>> => {
    const targets = new Set<string>(["*"]);
    if (workspaceId && !workspaceId.startsWith("pn:")) targets.add(workspaceId);
    const key = libraryKeyFor(root, workspaceId);
    if (key && options.links) {
      const idx = await options.links.snapshotIndex().catch(() => null);
      const ref = designRef(key, slug);
      for (const wsId of idx?.spacesByDesign.get(ref) ?? []) targets.add(wsId);
      for (const task of idx?.tasksByDesign.get(ref) ?? []) {
        for (const wsId of idx?.spacesByTask.get(task.taskId) ?? []) targets.add(wsId);
      }
    }
    return targets;
  };

  const syncDesignWorkspacesTaskStats = (targets: Iterable<string>, paseo: unknown): void => {
    if (!paseo || !options.boards || !options.links) return;
    const links = options.links as LinkStore;
    for (const wsId of targets) {
      if (!wsId || wsId === "*" || wsId.startsWith("pn:")) continue;
      void syncWorkspaceTaskStatsMetadata({
        paseo: paseo as PaseoWorkspaceSyncHost,
        workspaceId: wsId,
        boards: options.boards,
        links,
        ...(options.designs ? { designs: options.designs } : {}),
        ...(options.launches ? { launches: options.launches } : {}),
      }).catch(() => undefined);
    }
  };

  const emitDesignChanged = async (
    root: string,
    workspaceId: string,
    slug: string,
    paseo?: unknown,
    reason: DesignEmitReason = "design",
  ) => {
    const targets = await collectDesignWorkspaces(root, workspaceId, slug);
    options.stateBus?.emit([...targets], reason as StateReason);
    if (paseo) syncDesignWorkspacesTaskStats(targets, paseo);
  };

  return {
    runtime: {
      now,
      options,
      guided,
      launchRecords,
      deferredSend,
      assertDesignNotArchived,
      collectDesignWorkspaces,
      syncDesignWorkspacesTaskStats,
      emitDesignChanged,
    },
    resetGuided,
  };
}
