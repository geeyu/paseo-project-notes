import { existsSync } from "node:fs";
import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { LRUCache } from "lru-cache";
import pLimit from "p-limit";
import { parse, type DefaultTreeAdapterTypes } from "parse5";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { artboardKind, deriveVersionTree, type Comment, type DesignWorkflowFile } from "../../shared/canvas/design";
import { handoffPrompt } from "../../shared/canvas/prompts";
import {
  addComment,
  addManualArtboard,
  approveDesign,
  deleteComment,
  deleteDesign,
  deleteManualArtboard,
  discardRevision,
  editText,
  exportDesign,
  forkDesignVersion,
  getArtboardSource,
  getReport,
  handoffDesign,
  importDesign,
  publishDesign,
  renameDesign,
  resolveDecision,
  runDesignGate,
  saveArtboardContent,
  saveDesignVersion,
  setPrimaryDesignVersion,
  startRevision,
  submitReview,
  switchDesignVersion,
  syncRevisionToDev,
  getDesign,
  getDesignVersion,
  listDesigns,
  markCommentsSent,
  moveArtboard,
  moveElement,
  saveTweaks,
  updateComment,
  updateManualArtboard,
  watchDesign,
} from "../../shared/canvas/rpc";
import { reopenDecisionRpc, undoReconcileDesignRpc } from "../../shared/reconcile";
import { revisionIdSchema } from "../../shared/canvas/design";
import { sanitizeDisplayTitle } from "../../shared/display-labels";
import { designRef } from "../../shared/links";
import { t } from "../../shared/text";
import {
  assertSafeSegment,
  designLibraryRoot,
  forkVersionNode,
  listRevisionSnapshots,
  readDesignMeta,
  resolveRevisionSnapshotDir,
  resolveVersionSnapshotDir,
  restoreDesignSnapshot,
  saveVersionNode,
  setPrimaryVersionNode,
  switchVersionNode,
  trashLibraryDesign,
  updateDesignMetaInTx,
} from "../design-library";
import { deleteDesignMeta } from "../design-library/meta";
import {
  fingerprintDesignWorkingTreeCached,
  resolveSafeSubdir,
  resolveVersionNodeContentFingerprint,
  withVersionSnapshotCheckoutUnlocked,
} from "../design-library/version-tree";
import {
  ITEM_LABEL,
  resolveTaskDevAgents,
  type DevAgentLaunchRecord,
  type TaskAgentEntry,
} from "../dev-agents";
import { LaunchSqliteRepo } from "../launch-store/sqlite-repo";
import type { LinkStore } from "../links";
import { paseoHostGateway } from "../paseo-host-gateway";
import type { StateReason, WorkspaceStateBus } from "../state-bus";
import { externalLockFile, withPathLock } from "../path-lock";
import { DeferredSend } from "../deferred-send";
import { pluginDataRoot, type BoardStore } from "../store";
import { readSendCapabilitiesFromPaseo } from "../steerable-providers";
import { enqueueUnifiedDbWrite, openUnifiedDb, unifiedDbPath, withUnifiedTx } from "../unified-db";
import { syncWorkspaceTaskStatsMetadata, type PaseoWorkspaceSyncHost } from "../workspace-sync";
import type { WorkflowConfig } from "../../shared/workflows";
import { DEFAULT_WORKFLOW_CONFIG, formatSkillGuidance, resolveHandoffSkills } from "../workflows";
import { designDir, designKeyFor, designRoot } from "./paths";
import {
  getArtboardSource as getArtboardSourcePage,
  saveArtboardContent as saveArtboardContentPage,
} from "./page-ops";
import * as store from "./store";
import { watchVersions } from "./watcher";
import { workspaceRoot } from "./workspace";
import { runDesignQualityGate } from "./gate-runner";
import { publishToHub } from "./publish";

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

function isInside(parent: string, target: string): boolean {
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
async function resolveLinkedTaskIds(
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

async function resolveDevAgentsForTasks(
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
function libraryKeyFor(root: string, _workspaceId?: string): string | null {
  try {
    return designKeyFor(root);
  } catch {
    return null;
  }
}

function syncedVersionOf(workflow: DesignWorkflowFile, agentId: string): string | null {
  for (let index = workflow.baselines.length - 1; index >= 0; index -= 1) {
    const baseline = workflow.baselines[index]!;
    if (baseline.syncedAgentIds.includes(agentId)) return baseline.version;
  }
  return null;
}

function buildSyncMessage(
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

type VersionEvent = { type: "changed"; version: string } | { type: "error"; message: string };

/** Turns watcher callbacks into subscription events; a released subscription drops them. */
function changeFeed(push: (event: VersionEvent) => Promise<void>) {
  return {
    onVersion: (version: string) => {
      void push({ type: "changed", version }).catch(() => {});
    },
    onError: (message: string) => {
      void push({ type: "error", message: oneLine(message, 500) }).catch(() => {});
    },
  };
}

/** The hub's own words for a failure, short enough to show in a toast. */
function oneLine(text: string, max = 300): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** Where a page links onward: `<a href>` and `data-dc-link`, extracted via `parse5` AST without external or fragment targets. */
function linksOf(html: string): string[] {
  const found: string[] = [];
  const pushTarget = (rawValue: string | undefined): boolean => {
    const raw = (rawValue ?? "").trim();
    if (!raw || /^(?:[a-z][a-z0-9+.-]*:|#)/i.test(raw)) return false;
    const target = raw.replace(/^\.\//, "").replace(/[?#].*$/, "").trim();
    if (!target || found.includes(target)) return false;
    found.push(target);
    return found.length >= 24;
  };
  const doc = parse(html);
  const stack: DefaultTreeAdapterTypes.Node[] = [doc];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if ("tagName" in node && "attrs" in node) {
      const isAnchor = node.tagName.toLowerCase() === "a";
      for (const attr of node.attrs) {
        const name = attr.name.toLowerCase();
        if ((isAnchor && name === "href") || name === "data-dc-link") {
          if (pushTarget(attr.value)) return found;
        }
      }
    }
    if ("childNodes" in node && Array.isArray(node.childNodes)) {
      for (let i = node.childNodes.length - 1; i >= 0; i -= 1) {
        stack.push(node.childNodes[i]!);
      }
    }
    if ("content" in node && node.content) {
      stack.push(node.content as DefaultTreeAdapterTypes.Node);
    }
  }
  return found;
}

export function registerHandlers(server: PluginServerContext, now: () => number = Date.now, options: CanvasHandlerOptions = {}): () => void {
  /** Bounded cache of workspaces whose guide has been brought up to date during this plugin run. */
  const guided = new LRUCache<string, true>({ max: 256 });
  const resetGuided = () => {
    guided.clear();
  };
  if (options.signal) {
    if (options.signal.aborted) resetGuided();
    else options.signal.addEventListener("abort", resetGuided, { once: true });
  }
  const launchRecords = (): Promise<DevAgentLaunchRecord[]> => (options.launchRecords ? options.launchRecords() : scanLaunchRecords(options.env)).catch(() => []);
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

  server.handle(listDesigns, async ({ workspaceId }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    const [initialized, slugs, version] = await Promise.all([
      store.isInitialized(root, undefined, options.env),
      store.listSlugs(root, undefined, options.env),
      store.listVersion(root, undefined, options.env),
    ]);
    const limit = pLimit(10);
    const designs = await Promise.all(slugs.map((slug) => limit(() => store.summarize(root, slug, undefined, options.env))));
    return { initialized, designs, version };
  });

  server.handle(getDesign, async ({ workspaceId, slug, baselineVersion, versionId }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    // Agents read the guide; keep it current when the plugin is updated, once per workspace that has one.
    if (!guided.has(root) && (await store.isInitialized(root, undefined, options.env))) {
      guided.set(root, true);
      await store.refreshGuide(root, undefined, options.env).catch(() => {});
    }
    if (versionId && !baselineVersion) {
      const liveDir = designDir(root, slug, undefined, options.env);
      const [liveWorkflow, liveRevisions] = await Promise.all([
        store.readWorkflow(root, slug, undefined, options.env),
        listRevisionSnapshots(liveDir).catch(() => []),
      ]);
      let snapshotDir = await resolveVersionSnapshotDir(liveDir, versionId);
      if (!snapshotDir && revisionIdSchema.safeParse(versionId).success) {
        snapshotDir = await resolveRevisionSnapshotDir(liveDir, versionId);
      }
      if (!snapshotDir && liveWorkflow.baselines.some((candidate) => candidate.version === versionId)) {
        const key = libraryKeyFor(root, workspaceId);
        if (key) {
          const safeVer = assertSafeSegment(versionId, t("serverDesign.segmentBaselineVersion"));
          const libDesignDir = path.join(designLibraryRoot(options.env), key, slug);
          snapshotDir = await resolveSafeSubdir(libDesignDir, "baselines", safeVer);
        }
      }
      if (!snapshotDir) {
        throw new Error(`Version snapshot not found: ${versionId}`);
      }
      const snapshot = await store.viewDesignFromDir(snapshotDir, slug, liveDir);
      return {
        ...snapshot,
        directory: liveDir,
        devAgents: [],
        revisions: liveRevisions,
        workflow: liveWorkflow,
        isDirty: false,
      };
    }
    if (baselineVersion) {
      const liveDir = designDir(root, slug, undefined, options.env);
      const [liveWorkflow, liveRevisions] = await Promise.all([
        store.readWorkflow(root, slug, undefined, options.env),
        listRevisionSnapshots(liveDir).catch(() => []),
      ]);
      if (revisionIdSchema.safeParse(baselineVersion).success) {
        const revisionDir =
          (await resolveRevisionSnapshotDir(liveDir, baselineVersion))
          ?? (await resolveVersionSnapshotDir(liveDir, baselineVersion));
        if (!revisionDir) throw new Error(t("serverCanvas.revisionNotFound", { version: baselineVersion }));
        const snapshot = await store.viewDesignFromDir(revisionDir, slug, liveDir);
        return {
          ...snapshot,
          directory: liveDir,
          devAgents: [],
          revisions: liveRevisions,
          workflow: liveWorkflow,
          isDirty: false,
        };
      }
      const baseline = liveWorkflow.baselines.find((candidate) => candidate.version === baselineVersion);
      if (baseline) {
        const key = libraryKeyFor(root, workspaceId);
        let baselineDir: string | null = null;
        if (key) {
          const version = assertSafeSegment(baselineVersion, t("serverDesign.segmentBaselineVersion"));
          const libDesignDir = path.join(designLibraryRoot(options.env), key, slug);
          baselineDir = await resolveSafeSubdir(libDesignDir, "baselines", version);
        }
        if (!baselineDir) {
          baselineDir = await resolveVersionSnapshotDir(liveDir, baselineVersion);
        }
        if (!baselineDir && liveWorkflow.versions?.length) {
          const matchingVersion = liveWorkflow.versions.find(
            (node) => node.fingerprint === baseline.commit || node.label === baseline.version,
          );
          if (matchingVersion) {
            baselineDir = await resolveVersionSnapshotDir(liveDir, matchingVersion.snapshotRef);
          }
        }
        if (!baselineDir) {
          if (!key) throw new Error(t("serverCanvas.baselineLibraryMissing", { version: baselineVersion }));
          throw new Error(t("serverCanvas.baselineSnapshotMissing", { version: baselineVersion }));
        }
        const snapshot = await store.viewDesignFromDir(baselineDir, slug, liveDir);
        const idx = liveWorkflow.baselines.findIndex((candidate) => candidate.version === baseline.version);
        const historyBaselines = idx >= 0 ? liveWorkflow.baselines.slice(0, idx + 1) : [baseline];
        return {
          ...snapshot,
          directory: liveDir,
          devAgents: [],
          revisions: liveRevisions,
          isDirty: false,
          workflow: {
            ...snapshot.workflow,
            state: "approved" as const,
            activeBaseline: baseline.version,
            workingVersion: baseline.version,
            pendingChanges: [],
            baselines: historyBaselines,
          },
        };
      }
      // Fallback for DesktopCompare / version-tree callers that pass a versionId via baselineVersion.
      const fallbackSnapshotDir = await resolveVersionSnapshotDir(liveDir, baselineVersion);
      if (!fallbackSnapshotDir) {
        throw new Error(t("serverCanvas.baselineNotFound", { version: baselineVersion }));
      }
      const snapshot = await store.viewDesignFromDir(fallbackSnapshotDir, slug, liveDir);
      return {
        ...snapshot,
        directory: liveDir,
        devAgents: [],
        revisions: liveRevisions,
        workflow: liveWorkflow,
        isDirty: false,
      };
    }
    const view = await store.viewDesign(root, slug, undefined, options.env);
    const liveDir = designDir(root, slug, undefined, options.env);
    const versionTree = deriveVersionTree(view.workflow);
    const currentVersionNode = versionTree.currentVersionId
      ? versionTree.versions.find((node) => node.id === versionTree.currentVersionId)
      : undefined;
    let isDirty = false;
    if (currentVersionNode) {
      const [liveFp, nodeFp] = await Promise.all([
        fingerprintDesignWorkingTreeCached(liveDir).catch(() => null),
        resolveVersionNodeContentFingerprint(liveDir, currentVersionNode, view.workflow).catch(
          () => currentVersionNode.fingerprint,
        ),
      ]);
      if (liveFp !== null && liveFp !== nodeFp) {
        isDirty = true;
      }
    }
    const itemIds = await resolveLinkedTaskIds(libraryKeyFor(root, workspaceId), slug, options.links);
    const devAgents = (await resolveDevAgentsForTasks(itemIds, paseo, launchRecords, options.listActiveAgentIds)).map((agent) => ({
      agentId: agent.agentId,
      title: sanitizeDisplayTitle(agent.title) ?? (t("boot.unnamedAgent") || "Session agent"),
      status: agent.status ?? "unknown",
      syncedVersion: syncedVersionOf(view.workflow, agent.agentId),
    }));
    return { ...view, devAgents, isDirty };
  });

  server.handle(watchDesign, async ({ workspaceId, slug }, { paseo, push, signal }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    const dirs = slug ? [designDir(root, slug, undefined, options.env)] : [designRoot(root, undefined, options.env)];
    const version = slug
      ? () => store.designVersion(root, slug, undefined, options.env)
      : () => store.workspacesVersion([root], undefined, options.env);
    const feed = changeFeed(push);
    const stop = watchVersions(
      { dirs, version },
      {
        onVersion: feed.onVersion,
        onError: feed.onError,
      },
    );
    // The subscriber left while the workspace was being looked up.
    if (signal.aborted) {
      stop();
      return;
    }
    // Keep abort listener for hosts predating cleanup-return, and return `stop` so Paseo 0.22+ keeps the stream open.
    signal.addEventListener("abort", () => stop(), { once: true });
    return stop;
  });

  server.handle(getDesignVersion, async ({ workspaceId, slug }, { paseo }) => ({
    version: await store.designVersion(await workspaceRoot(paseo, workspaceId), slug, undefined, options.env),
  }));

  server.handle(getArtboardSource, async ({ workspaceId, slug, artboardId }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    const dir = designDir(root, slug, undefined, options.env);
    return getArtboardSourcePage(dir, artboardId);
  });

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

  type DesignEmitReason = "design" | "design:comment" | "design:tweak";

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

  server.handle(addComment, async ({ workspaceId, slug, body, anchor }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    await assertDesignNotArchived(root, workspaceId, slug);
    const comment = await store.addComment(root, slug, body, anchor, now(), undefined, options.env);
    await emitDesignChanged(root, workspaceId, slug, undefined, "design:comment");

    return { comment };
  });

  server.handle(updateComment, async ({ workspaceId, slug, id, body, status }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    await assertDesignNotArchived(root, workspaceId, slug);
    const comment = await store.editComment(root, slug, id, { body, status }, now(), undefined, options.env);
    await emitDesignChanged(root, workspaceId, slug, undefined, "design:comment");

    return { comment };
  });

  server.handle(deleteComment, async ({ workspaceId, slug, id }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    await assertDesignNotArchived(root, workspaceId, slug);
    await store.deleteComment(root, slug, id, undefined, options.env);
    await emitDesignChanged(root, workspaceId, slug, undefined, "design:comment");

    return {};
  });

  server.handle(markCommentsSent, async ({ workspaceId, slug, ids }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    await assertDesignNotArchived(root, workspaceId, slug);
    await store.markSent(root, slug, ids, now(), undefined, options.env);
    await emitDesignChanged(root, workspaceId, slug, paseo);

    return {};
  });

  server.handle(moveElement, async ({ workspaceId, slug, artboardId, dcId, style, expected }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    await assertDesignNotArchived(root, workspaceId, slug);
    const { workflowChanged, ...result } = await store.moveElement(root, slug, artboardId, dcId, style, expected, undefined, options.env);
    await emitDesignChanged(root, workspaceId, slug, paseo, workflowChanged ? "design" : "design:tweak");

    return result;
  });

  server.handle(moveArtboard, async ({ workspaceId, slug, artboardId, position }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    await assertDesignNotArchived(root, workspaceId, slug);
    await store.moveArtboard(root, slug, artboardId, position, undefined, options.env);
    await emitDesignChanged(root, workspaceId, slug, paseo, "design:tweak");

    return {};
  });

  server.handle(renameDesign, async ({ workspaceId, slug, title }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    await assertDesignNotArchived(root, workspaceId, slug);
    const result = await store.renameDesign(root, slug, title, undefined, options.env);
    await emitDesignChanged(root, workspaceId, slug);

    return result;
  });

  server.handle(deleteDesign, async ({ workspaceId, slug }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    const key = libraryKeyFor(root, workspaceId);
    if (!key) throw new Error(t("serverCanvas.missingLibraryKeyDelete"));
    const affectedTargets = await collectDesignWorkspaces(root, workspaceId, slug);
    const result = await trashLibraryDesign(key, slug, now(), options.env ? { env: options.env } : undefined);
    guided.delete(root);
    await deleteDesignMeta(key, slug, options.env).catch(() => undefined);
    const ref = designRef(key, slug);
    if (typeof options.links?.unlinkAllForEntity === "function") {
      await options.links.unlinkAllForEntity("design", ref).catch(() => undefined);
    } else if (typeof options.links?.removeDesignLinks === "function") {
      await options.links.removeDesignLinks(ref).catch(() => undefined);
    } else if (typeof options.links?.unlink === "function") {
      await options.links.unlink({ fromType: "design", fromId: ref }).catch(() => undefined);
      await options.links.unlink({ toType: "design", toId: ref }).catch(() => undefined);
    }
    options.stateBus?.emit([...affectedTargets], "design");
    syncDesignWorkspacesTaskStats(affectedTargets, paseo);
    return result;
  });

  server.handle(exportDesign, async ({ workspaceId, slug }, { paseo }) => {
    const { fileName, zip } = await store.exportDesign(await workspaceRoot(paseo, workspaceId), slug, undefined, options.env);
    return { fileName, base64: zip.toString("base64") };
  });

  server.handle(importDesign, async ({ workspaceId, base64 }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    // The imported design belongs to this workspace's own folder in the repository.
    // A synthetic workspace id is already resolved to its folder; no workspace metadata is involved.
    if (!workspaceId.startsWith("pn:")) await store.initCanvas(root, { paseo, workspaceId, ...(options.env ? { env: options.env } : {}) });
    const result = await store.importDesign(root, Buffer.from(base64, "base64"), undefined, options.env);
    const key = libraryKeyFor(root, workspaceId);
    if (key) {
      const dataRoot = pluginDataRoot(options.env);
      const dbPath = unifiedDbPath(dataRoot, options.env);
      await enqueueUnifiedDbWrite(dbPath, async () => {
        const db = openUnifiedDb(dataRoot, options.env);
        withUnifiedTx(db, () => {
          updateDesignMetaInTx(db, key, result.slug, { archived: false });
        });
      }).catch(() => undefined);
    }
    await emitDesignChanged(root, workspaceId, result.slug, paseo);

    return result;
  });

  server.handle(editText, async ({ workspaceId, slug, artboardId, target, before, after, expected }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    await assertDesignNotArchived(root, workspaceId, slug);
    const { workflowChanged, ...result } = await store.editText(root, slug, artboardId, target, before, after, expected, undefined, options.env);
    await emitDesignChanged(root, workspaceId, slug, paseo, workflowChanged ? "design" : "design:tweak");

    return result;
  });

  server.handle(saveTweaks, async ({ workspaceId, slug, values }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    await assertDesignNotArchived(root, workspaceId, slug);
    const { workflowChanged, ...result } = await store.saveTweaks(root, slug, values, undefined, options.env);
    await emitDesignChanged(root, workspaceId, slug, paseo, workflowChanged ? "design" : "design:tweak");

    return result;
  });

  server.handle(publishDesign, async ({ workspaceId, slug, title }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    const key = libraryKeyFor(root, workspaceId) ?? undefined;
    return publishToHub(root, slug, title, () => paseo.config.get(), {
      ...(key ? { key } : {}),
      ...(options.env ? { env: options.env } : {}),
    });
  });

  server.handle(runDesignGate, async ({ workspaceId, slug, includeExternalUiGate, attachReport }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    if (attachReport) {
      await assertDesignNotArchived(root, workspaceId, slug);
    }
    return runDesignQualityGate({
      root,
      slug,
      store,
      includeExternalUiGate: includeExternalUiGate ?? true,
      attachReport: attachReport ?? false,
      now,
      ...(options.env ? { env: options.env } : {}),
    });
  });

  server.handle(handoffDesign, async ({ workspaceId, slug, reportUrl }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    const read = await store.readManifest(root, slug, undefined, options.env);
    const workflow = await store.readWorkflow(root, slug, undefined, options.env).catch(() => null);
    const comments: Comment[] = await store
      .readComments(root, slug, undefined, options.env)
      .then((file) => file.comments)
      .catch(() => []);
    const directory = designDir(root, slug, undefined, options.env);
    const realDesignDir = await realpath(directory).catch(() => null);
    const linkLimit = pLimit(10);
    const links = await Promise.all(
      (read.manifest?.artboards ?? []).filter((artboard) => artboardKind(artboard) === "html").map((artboard) => linkLimit(async () => {
        if (!realDesignDir || path.isAbsolute(artboard.file)) {
          return { file: artboard.file, targets: [] };
        }
        const candidate = path.resolve(realDesignDir, artboard.file);
        if (!isInside(realDesignDir, candidate)) {
          return { file: artboard.file, targets: [] };
        }
        const realFile = await realpath(candidate).catch(() => null);
        if (!realFile || !isInside(realDesignDir, realFile)) {
          return { file: artboard.file, targets: [] };
        }
        const html = await readFile(realFile, "utf8").catch(() => "");
        return { file: artboard.file, targets: linksOf(html) };
      })),
    );
    const workflowConfig = options.readWorkflowConfig
      ? await options.readWorkflowConfig().catch(() => DEFAULT_WORKFLOW_CONFIG)
      : DEFAULT_WORKFLOW_CONFIG;
    const skillGuidance = formatSkillGuidance(resolveHandoffSkills(workflowConfig), workflowConfig.skills.mode);
    return {
      prompt: handoffPrompt({
        slug, directory: designRoot(root, undefined, options.env), manifest: read.manifest, manifestError: read.error,
        links, comments, reportUrl, workflow, ...(skillGuidance ? { skillGuidance } : {}),
      }),
    };
  });

  server.handle(submitReview, async ({ workspaceId, slug }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    await assertDesignNotArchived(root, workspaceId, slug);
    const ts = now();
    const workflow = await store.submitReview(root, slug, new Date(ts).toISOString(), undefined, options.env);
    await store.captureRevisionSnapshot(root, slug, { trigger: "review", now: ts }, undefined, options.env).catch(() => null);
    await emitDesignChanged(root, workspaceId, slug, paseo);
    return { workflow };
  });

  server.handle(approveDesign, async ({ workspaceId, slug, note, acceptRecommendedDefaults, requestId, syncedAgentId }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    await assertDesignNotArchived(root, workspaceId, slug);
    const read = await store.readManifest(root, slug, undefined, options.env);
    if (!read.manifest) throw new Error(read.error);
    const key = libraryKeyFor(root, workspaceId);
    if (!key) throw new Error(t("serverCanvas.missingLibraryKeyApprove"));
    const result = await store.approveDesign(
      root,
      slug,
      { ...(note ? { note } : {}), ...(acceptRecommendedDefaults !== undefined ? { acceptRecommendedDefaults } : {}), requestId, ...(syncedAgentId ? { syncedAgentId } : {}) },
      new Date(now()).toISOString(),
      undefined,
      undefined,
      options.env,
    );
    await emitDesignChanged(root, workspaceId, slug, paseo);
    return result;
  });

  server.handle(startRevision, async ({ workspaceId, slug, reason }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    await assertDesignNotArchived(root, workspaceId, slug);
    const workflow = await store.startRevision(root, slug, reason, new Date(now()).toISOString(), undefined, options.env);
    await emitDesignChanged(root, workspaceId, slug, paseo);
    return { workflow };
  });

  server.handle(discardRevision, async ({ workspaceId, slug, requestId }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    await assertDesignNotArchived(root, workspaceId, slug);
    const key = libraryKeyFor(root, workspaceId);
    if (!key) throw new Error(t("serverCanvas.missingLibraryKeyDiscard"));
    const dir = designDir(root, slug, undefined, options.env);
    const workflow = await store.discardRevision(
      root,
      slug,
      { ...(requestId ? { requestId } : {}) },
      new Date(now()).toISOString(),
      async (version, commit) => {
        const snapshotDir = await resolveVersionSnapshotDir(dir, version);
        if (snapshotDir) {
          await withVersionSnapshotCheckoutUnlocked(dir, version, commit);
        } else {
          await restoreDesignSnapshot({ key, slug, version, targetDir: dir }, { env: options.env });
          await commit();
        }
      },
      undefined,
      options.env,
    );
    await emitDesignChanged(root, workspaceId, slug, paseo);
    return { workflow };
  });

  server.handle(resolveDecision, async ({ workspaceId, slug, decisionId, chosenOptionId, resolutionNote }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    await assertDesignNotArchived(root, workspaceId, slug);
    const result = await store.resolveDecision(
      root,
      slug,
      {
        decisionId,
        ...(chosenOptionId !== undefined ? { chosenOptionId } : {}),
        ...(resolutionNote !== undefined ? { resolutionNote } : {}),
      },
      new Date(now()).toISOString(),
      undefined,
      options.env,
    );
    await emitDesignChanged(root, workspaceId, slug, paseo);
    return result;
  });

  server.handle(reopenDecisionRpc, async ({ workspaceId, slug, decisionId }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    await assertDesignNotArchived(root, workspaceId, slug);
    const result = await store.reopenDecision(root, slug, decisionId, new Date(now()).toISOString(), undefined, options.env);
    await emitDesignChanged(root, workspaceId, slug, paseo);
    return { decisionId: result.decision.id, status: "open" as const };
  });

  server.handle(undoReconcileDesignRpc, async ({ workspaceId, slug, reopenDecisions }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    await assertDesignNotArchived(root, workspaceId, slug);
    const result = await store.undoLastReconcile(
      root,
      slug,
      { reopenDecisions },
      new Date(now()).toISOString(),
      undefined,
      options.env,
    );
    await emitDesignChanged(root, workspaceId, slug, paseo);
    return { restoredState: result.restoredState, reopenedDecisions: result.reopenedDecisions };
  });

  server.handle(syncRevisionToDev, async ({ workspaceId, slug, baselineVersion, targetAgentId, requestId }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    await assertDesignNotArchived(root, workspaceId, slug);
    const key = libraryKeyFor(root, workspaceId);
    const itemIds = await resolveLinkedTaskIds(key, slug, options.links);
    const lockFile = externalLockFile(designDir(root, slug, key ?? undefined, options.env), "revision-sync", options.env);
    const result = await withPathLock(lockFile, async () => {
      const [workflow, read] = await Promise.all([
        store.readWorkflow(root, slug, undefined, options.env),
        store.readManifest(root, slug, undefined, options.env),
      ]);
      if (!workflow.baselines.some((baseline) => baseline.version === baselineVersion)) {
        throw new store.DesignWorkflowError("BASELINE_NOT_FOUND", t("serverCanvas.baselineNotFound", { version: baselineVersion }));
      }
      const message = buildSyncMessage(slug, read.manifest?.title ?? slug, baselineVersion, workflow, read.manifest);
      if ((workflow.processedRequestIds ?? []).includes(requestId)) {
        const baseline = workflow.baselines.find((candidate) => candidate.version === baselineVersion);
        return {
          syncedAgentId: targetAgentId ?? baseline?.syncedAgentIds[0] ?? "",
          sentMessagePreview: message,
          workflow,
          changed: false as const,
        };
      }
      // An explicit target is authoritative: send only to that conversation, never to a historical dev agent.
      let targetId = targetAgentId;
      if (!targetId) {
        const agents = await resolveDevAgentsForTasks(itemIds, paseo, launchRecords, options.listActiveAgentIds);
        targetId = agents[0]?.agentId;
      }
      if (!targetId) {
        throw new store.DesignWorkflowError("NO_DEV_AGENT", t("serverCanvas.noDevAgent"));
      }
      const view = await deferredSend.enqueue({
        agentId: targetId,
        text: message,
        messageId: requestId,
        source: t("serverCanvas.syncSource"),
      }, paseo);
      if (view.state === "discarded" || view.state === "held") {
        throw new store.DesignWorkflowError("SYNC_NOT_SENT", view.note || t("serverCanvas.syncNotSent"));
      }
      const next = await store.markRevisionSynced(
        root,
        slug,
        { baselineVersion, agentId: targetId, requestId },
        new Date(now()).toISOString(),
        undefined,
        options.env,
      );
      return { syncedAgentId: targetId, sentMessagePreview: message, workflow: next, changed: true as const };
    });
    if (result.changed) {
      await emitDesignChanged(root, workspaceId, slug, paseo);
    }
    return {
      syncedAgentId: result.syncedAgentId,
      sentMessagePreview: result.sentMessagePreview,
      workflow: result.workflow,
    };
  });

  server.handle(getReport, async ({ workspaceId, slug, reportId }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    return store.readReportContent(root, slug, reportId, undefined, options.env);
  });

  server.handle(saveDesignVersion, async ({ workspaceId, slug, label, note, approved, branch }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    await assertDesignNotArchived(root, workspaceId, slug);
    const dir = designDir(root, slug, undefined, options.env);
    const result = await saveVersionNode(dir, {
      ...(label !== undefined ? { label } : {}),
      ...(note !== undefined ? { note } : {}),
      ...(approved !== undefined ? { approved } : {}),
      ...(branch !== undefined ? { branch } : {}),
      createdBy: "user",
      nowIso: new Date(now()).toISOString(),
      env: options.env,
      designKey: libraryKeyFor(root, workspaceId),
      slug,
    });
    await emitDesignChanged(root, workspaceId, slug, paseo);
    return result;
  });

  server.handle(forkDesignVersion, async ({ workspaceId, slug, fromVersionId, branch, label, note }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    await assertDesignNotArchived(root, workspaceId, slug);
    const dir = designDir(root, slug, undefined, options.env);
    const result = await forkVersionNode(dir, {
      ...(fromVersionId !== undefined ? { fromVersionId } : {}),
      branch,
      ...(label !== undefined ? { label } : {}),
      ...(note !== undefined ? { note } : {}),
      createdBy: "user",
      nowIso: new Date(now()).toISOString(),
      env: options.env,
      designKey: libraryKeyFor(root, workspaceId),
      slug,
    });
    await emitDesignChanged(root, workspaceId, slug, paseo);
    return { versionNode: result.versionNode, workflow: result.workflow };
  });

  server.handle(switchDesignVersion, async ({ workspaceId, slug, versionId }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    await assertDesignNotArchived(root, workspaceId, slug);
    const dir = designDir(root, slug, undefined, options.env);
    const result = await switchVersionNode(dir, versionId, {
      createdBy: "user",
      nowIso: new Date(now()).toISOString(),
      env: options.env,
      designKey: libraryKeyFor(root, workspaceId),
      slug,
    });
    await emitDesignChanged(root, workspaceId, slug, paseo);
    return result;
  });

  server.handle(setPrimaryDesignVersion, async ({ workspaceId, slug, versionId }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    await assertDesignNotArchived(root, workspaceId, slug);
    const dir = designDir(root, slug, undefined, options.env);
    const result = await setPrimaryVersionNode(dir, versionId, {
      createdBy: "user",
      nowIso: new Date(now()).toISOString(),
      env: options.env,
    });
    await emitDesignChanged(root, workspaceId, slug, paseo);
    return result;
  });

  server.handle(addManualArtboard, async ({ workspaceId, slug, title, description, layout, stageId }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    await assertDesignNotArchived(root, workspaceId, slug);
    const { artboard } = await store.addManualArtboard(
      root,
      slug,
      {
        title,
        ...(description !== undefined ? { description } : {}),
        ...(layout !== undefined ? { layout } : {}),
        ...(stageId !== undefined ? { stageId } : {}),
      },
      undefined,
      options.env,
    );
    const version = await store.designVersion(root, slug, undefined, options.env);
    await emitDesignChanged(root, workspaceId, slug, paseo);
    return { artboard, version };
  });

  server.handle(updateManualArtboard, async ({ workspaceId, slug, artboardId, title, width, group }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    await assertDesignNotArchived(root, workspaceId, slug);
    const { artboard } = await store.updateManualArtboard(
      root,
      slug,
      {
        artboardId,
        ...(title !== undefined ? { title } : {}),
        ...(width !== undefined ? { width } : {}),
        ...(group !== undefined ? { group } : {}),
      },
      undefined,
      options.env,
    );
    const version = await store.designVersion(root, slug, undefined, options.env);
    await emitDesignChanged(root, workspaceId, slug, paseo);
    return { artboard, version };
  });

  server.handle(deleteManualArtboard, async ({ workspaceId, slug, artboardId }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    await assertDesignNotArchived(root, workspaceId, slug);
    const { removedId, remainingCount } = await store.deleteManualArtboard(
      root,
      slug,
      artboardId,
      undefined,
      options.env,
    );
    const version = await store.designVersion(root, slug, undefined, options.env);
    await emitDesignChanged(root, workspaceId, slug, paseo);
    return { removedId, remainingCount, version };
  });

  server.handle(
    saveArtboardContent,
    async (
      { workspaceId, slug, artboardId, mode, title, subtitle, blocks, html, expectedSource, allowDestructiveOverwrite },
      { paseo },
    ) => {
      const root = await workspaceRoot(paseo, workspaceId);
      await assertDesignNotArchived(root, workspaceId, slug);
      const result = await saveArtboardContentPage(
        root,
        slug,
        {
          artboardId,
          mode,
          ...(title !== undefined ? { title } : {}),
          ...(subtitle !== undefined ? { subtitle } : {}),
          ...(blocks !== undefined ? { blocks } : {}),
          ...(html !== undefined ? { html } : {}),
          ...(expectedSource !== undefined ? { expectedSource } : {}),
          ...(allowDestructiveOverwrite !== undefined ? { allowDestructiveOverwrite } : {}),
        },
        undefined,
        options.env,
      );
      await emitDesignChanged(root, workspaceId, slug, paseo);
      return result;
    },
  );

  return resetGuided;
}
