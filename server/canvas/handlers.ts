import { readdir, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { LRUCache } from "lru-cache";
import pLimit from "p-limit";
import { parse, type DefaultTreeAdapterTypes } from "parse5";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { artboardKind, type Comment, type DesignWorkflowFile } from "../../shared/canvas/design";
import { handoffPrompt } from "../../shared/canvas/prompts";
import {
  addComment,
  approveDesign,
  deleteComment,
  deleteDesign,
  discardRevision,
  editText,
  exportDesign,
  getReport,
  handoffDesign,
  importDesign,
  publishDesign,
  renameDesign,
  resolveDecision,
  runDesignGate,
  startRevision,
  submitReview,
  syncRevisionToDev,
  getDesign,
  getDesignVersion,
  listDesigns,
  markCommentsSent,
  moveArtboard,
  moveElement,
  saveTweaks,
  updateComment,
  watchDesign,
} from "../../shared/canvas/rpc";
import { reopenDecisionRpc, undoReconcileDesignRpc } from "../../shared/reconcile";
import { revisionIdSchema } from "../../shared/canvas/design";
import { sanitizeDisplayTitle } from "../../shared/display-labels";
import { designRef } from "../../shared/links";
import { t } from "../../shared/text";
import { assertSafeSegment, designLibraryRoot, listRevisionSnapshots, readDesignMeta, resolveRevisionSnapshotDir, restoreDesignSnapshot, snapshotDesign, trashLibraryDesign } from "../design-library";
import {
  ITEM_LABEL,
  resolveTaskDevAgents,
  type DevAgentLaunchRecord,
  type TaskAgentEntry,
} from "../dev-agents";
import type { LinkStore } from "../links";
import type { WorkspaceStateBus } from "../state-bus";
import { externalLockFile, withPathLock } from "../path-lock";
import { DeferredSend } from "../deferred-send";
import { pluginDataRoot, type BoardStore } from "../store";
import { readSendCapabilitiesFromPaseo } from "../steerable-providers";
import { withTimeout } from "../timeout";
import { syncWorkspaceTaskStatsMetadata, type PaseoWorkspaceSyncHost } from "../workspace-sync";
import type { WorkflowConfig } from "../../shared/workflows";
import { DEFAULT_WORKFLOW_CONFIG, formatSkillGuidance, resolveHandoffSkills } from "../workflows";
import { designDir, designKeyFor, designRoot } from "./paths";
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
}

function isInside(parent: string, target: string): boolean {
  const relative = path.relative(parent, target);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

async function hydrateAgentById(paseo: unknown, agentId: string): Promise<TaskAgentEntry["agent"] | null> {
  const agents = (paseo as {
    agents?: {
      ref?: (id: string) => {
        refresh?: () => Promise<unknown> | unknown;
        get?: () => Promise<unknown> | unknown;
      } | null | undefined;
    };
  } | null)?.agents;
  if (!agents || typeof agents.ref !== "function") return null;
  try {
    const handle = agents.ref(agentId);
    if (!handle || typeof handle !== "object") return null;
    const read = typeof handle.refresh === "function"
      ? handle.refresh
      : typeof handle.get === "function"
        ? handle.get
        : null;
    if (!read) return null;
    const raw = await withTimeout(Promise.resolve(read.call(handle)), 1_500);
    if (!raw || typeof raw !== "object") return null;
    const rec = raw as Record<string, unknown>;
    const candidate = (rec.agent && typeof rec.agent === "object" ? rec.agent : rec) as TaskAgentEntry["agent"];
    if (!candidate || typeof candidate !== "object") return null;
    const id = typeof candidate.id === "string" && candidate.id.trim() ? candidate.id.trim() : agentId;
    return { ...candidate, id };
  } catch {
    return null;
  }
}

/** Agents labelled with a task, read from the daemon directory; an unavailable directory yields none. */
async function taskAgents(paseo: unknown, itemId: string): Promise<TaskAgentEntry[]> {
  const agents = (paseo as { agents?: { list?: (options: unknown) => Promise<{ entries?: TaskAgentEntry[] }> } } | null)?.agents;
  if (!agents || typeof agents.list !== "function") return [];
  try {
    const result = await agents.list({
      filter: { labels: { [ITEM_LABEL]: itemId }, includeArchived: false },
      page: { limit: 50 },
    });
    return (result.entries ?? []).filter((entry) => entry.agent.labels?.[ITEM_LABEL] === itemId && !entry.agent.archivedAt);
  } catch {
    return [];
  }
}

/** Test/standalone fallback when no LaunchService cache was injected. */
async function scanLaunchRecords(): Promise<DevAgentLaunchRecord[]> {
  const dir = path.join(pluginDataRoot(), "launches");
  const files = await readdir(dir).catch(() => [] as string[]);
  const records: DevAgentLaunchRecord[] = [];
  const limit = pLimit(12);
  await Promise.all(files.filter(name => name.endsWith(".json")).map(name => limit(async () => {
    try {
      const raw = JSON.parse(await readFile(path.join(dir, name), "utf8")) as Record<string, unknown> | null;
      if (!raw || typeof raw !== "object") return;
      records.push({
        itemId: typeof raw.itemId === "string" ? raw.itemId : null,
        agentId: typeof raw.agentId === "string" ? raw.agentId : null,
        workflowStage: typeof raw.workflowStage === "string" ? raw.workflowStage : null,
        archivedAt: typeof raw.archivedAt === "string" ? raw.archivedAt : null,
        stage: typeof raw.stage === "string" ? raw.stage : null,
        bound: raw.bound === true,
        workspaceId: typeof raw.workspaceId === "string" ? raw.workspaceId : null,
      });
    } catch { /* one unreadable record must not hide the rest */ }
  })));
  return records;
}

function noteIdFromDesignKey(key: string | null): string | null {
  return key?.startsWith("note-") ? key.slice("note-".length) : null;
}

/** Resolves task ids linked to a design: links.json -> design-meta.json -> legacy note-<itemId> key. */
async function resolveLinkedTaskIds(key: string | null, slug: string, links?: Pick<LinkStore, "snapshotIndex">): Promise<string[]> {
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
  const meta = await readDesignMeta().catch(() => ({} as Record<string, { noteId?: string | null }>));
  const metaNoteId = meta[ref]?.noteId?.trim();
  if (metaNoteId) return [metaNoteId];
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
  const launchRecords = (): Promise<DevAgentLaunchRecord[]> => (options.launchRecords ? options.launchRecords() : scanLaunchRecords()).catch(() => []);
  const deferredSend: Pick<DeferredSend, "enqueue"> = options.deferredSend ?? new DeferredSend({
    file: path.join(pluginDataRoot(), "deferred-send.json"),
    capabilities: (paseo) => readSendCapabilitiesFromPaseo(paseo),
  });

  server.handle(listDesigns, async ({ workspaceId }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    const [initialized, slugs, version] = await Promise.all([
      store.isInitialized(root),
      store.listSlugs(root),
      store.listVersion(root),
    ]);
    const limit = pLimit(10);
    const designs = await Promise.all(slugs.map((slug) => limit(() => store.summarize(root, slug))));
    return { initialized, designs, version };
  });

  server.handle(getDesign, async ({ workspaceId, slug, baselineVersion }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    // Agents read the guide; keep it current when the plugin is updated, once per workspace that has one.
    if (!guided.has(root) && (await store.isInitialized(root))) {
      guided.set(root, true);
      await store.refreshGuide(root).catch(() => {});
    }
    if (baselineVersion) {
      const liveDir = designDir(root, slug);
      const [liveWorkflow, liveRevisions] = await Promise.all([
        store.readWorkflow(root, slug),
        listRevisionSnapshots(liveDir).catch(() => []),
      ]);
      if (revisionIdSchema.safeParse(baselineVersion).success) {
        const revisionDir = await resolveRevisionSnapshotDir(liveDir, baselineVersion);
        if (!revisionDir) throw new Error(t("serverCanvas.revisionNotFound", { version: baselineVersion }));
        const snapshot = await store.viewDesignFromDir(revisionDir, slug, liveDir);
        return {
          ...snapshot,
          directory: liveDir,
          devAgents: [],
          revisions: liveRevisions,
          workflow: liveWorkflow,
        };
      }
      const baseline = liveWorkflow.baselines.find((candidate) => candidate.version === baselineVersion);
      if (!baseline) throw new Error(t("serverCanvas.baselineNotFound", { version: baselineVersion }));
      const key = libraryKeyFor(root, workspaceId);
      if (!key) throw new Error(t("serverCanvas.baselineLibraryMissing", { version: baselineVersion }));
      const version = assertSafeSegment(baselineVersion, t("serverDesign.segmentBaselineVersion"));
      const baselineDir = path.join(designLibraryRoot(), key, slug, "baselines", version);
      if (!(await stat(baselineDir).catch(() => null))?.isDirectory()) {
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
    const view = await store.viewDesign(root, slug);
    const itemIds = await resolveLinkedTaskIds(libraryKeyFor(root, workspaceId), slug, options.links);
    const devAgents = (await resolveDevAgentsForTasks(itemIds, paseo, launchRecords, options.listActiveAgentIds)).map((agent) => ({
      agentId: agent.agentId,
      title: sanitizeDisplayTitle(agent.title) ?? (t("boot.unnamedAgent") || "Session agent"),
      status: agent.status ?? "unknown",
      syncedVersion: syncedVersionOf(view.workflow, agent.agentId),
    }));
    return { ...view, devAgents };
  });

  server.handle(watchDesign, async ({ workspaceId, slug }, { paseo, push, signal }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    const dirs = slug ? [designDir(root, slug)] : [designRoot(root)];
    const version = slug ? () => store.designVersion(root, slug) : () => store.workspacesVersion([root]);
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
    version: await store.designVersion(await workspaceRoot(paseo, workspaceId), slug),
  }));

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

  const emitDesignChanged = async (root: string, workspaceId: string, slug: string, paseo?: unknown) => {
    const targets = await collectDesignWorkspaces(root, workspaceId, slug);
    options.stateBus?.emit([...targets], "design");
    if (paseo) syncDesignWorkspacesTaskStats(targets, paseo);
  };

  server.handle(addComment, async ({ workspaceId, slug, body, anchor }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    const comment = await store.addComment(root, slug, body, anchor, now());
    await emitDesignChanged(root, workspaceId, slug);

    return { comment };
  });

  server.handle(updateComment, async ({ workspaceId, slug, id, body, status }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    const comment = await store.editComment(root, slug, id, { body, status }, now());
    await emitDesignChanged(root, workspaceId, slug);

    return { comment };
  });

  server.handle(deleteComment, async ({ workspaceId, slug, id }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    await store.deleteComment(root, slug, id);
    await emitDesignChanged(root, workspaceId, slug);

    return {};
  });

  server.handle(markCommentsSent, async ({ workspaceId, slug, ids }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    await store.markSent(root, slug, ids, now());

    return {};
  });

  server.handle(moveElement, async ({ workspaceId, slug, artboardId, dcId, style, expected }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    const result = await store.moveElement(root, slug, artboardId, dcId, style, expected);

    return result;
  });

  server.handle(moveArtboard, async ({ workspaceId, slug, artboardId, position }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    await store.moveArtboard(root, slug, artboardId, position);

    return {};
  });

  server.handle(renameDesign, async ({ workspaceId, slug, title }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    const result = await store.renameDesign(root, slug, title);
    await emitDesignChanged(root, workspaceId, slug);

    return result;
  });

  server.handle(deleteDesign, async ({ workspaceId, slug }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    const key = libraryKeyFor(root, workspaceId);
    if (!key) throw new Error(t("serverCanvas.missingLibraryKeyDelete"));
    const affectedTargets = await collectDesignWorkspaces(root, workspaceId, slug);
    const result = await trashLibraryDesign(key, slug, now());
    guided.delete(root);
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
    const { fileName, zip } = await store.exportDesign(await workspaceRoot(paseo, workspaceId), slug);
    return { fileName, base64: zip.toString("base64") };
  });

  server.handle(importDesign, async ({ workspaceId, base64 }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    // The imported design belongs to this workspace's own folder in the repository.
    // A synthetic workspace id is already resolved to its folder; no workspace metadata is involved.
    if (!workspaceId.startsWith("pn:")) await store.initCanvas(root, { paseo, workspaceId });
    const result = await store.importDesign(root, Buffer.from(base64, "base64"));

    return result;
  });

  server.handle(editText, async ({ workspaceId, slug, artboardId, target, before, after, expected }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    const result = await store.editText(root, slug, artboardId, target, before, after, expected);

    return result;
  });

  server.handle(saveTweaks, async ({ workspaceId, slug, values }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    const result = await store.saveTweaks(root, slug, values);

    return result;
  });

  server.handle(publishDesign, async ({ workspaceId, slug, title }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    const key = libraryKeyFor(root, workspaceId) ?? undefined;
    return publishToHub(root, slug, title, () => paseo.config.get(), { ...(key ? { key } : {}) });
  });

  server.handle(runDesignGate, async ({ workspaceId, slug, includeExternalUiGate, attachReport }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    return runDesignQualityGate({
      root,
      slug,
      store,
      includeExternalUiGate: includeExternalUiGate ?? true,
      attachReport: attachReport ?? false,
      now,
    });
  });

  server.handle(handoffDesign, async ({ workspaceId, slug, reportUrl }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    const read = await store.readManifest(root, slug);
    const workflow = await store.readWorkflow(root, slug).catch(() => null);
    const comments: Comment[] = await store
      .readComments(root, slug)
      .then((file) => file.comments)
      .catch(() => []);
    const directory = designDir(root, slug);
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
        slug, directory: designRoot(root), manifest: read.manifest, manifestError: read.error,
        links, comments, reportUrl, workflow, ...(skillGuidance ? { skillGuidance } : {}),
      }),
    };
  });

  server.handle(submitReview, async ({ workspaceId, slug }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    const ts = now();
    const workflow = await store.submitReview(root, slug, new Date(ts).toISOString());
    await store.captureRevisionSnapshot(root, slug, { trigger: "review", now: ts }).catch(() => null);
    await emitDesignChanged(root, workspaceId, slug, paseo);
    return { workflow };
  });

  server.handle(approveDesign, async ({ workspaceId, slug, note, acceptRecommendedDefaults, requestId, syncedAgentId }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    const read = await store.readManifest(root, slug);
    if (!read.manifest) throw new Error(read.error);
    const key = libraryKeyFor(root, workspaceId);
    if (!key) throw new Error(t("serverCanvas.missingLibraryKeyApprove"));
    const result = await store.approveDesign(
      root,
      slug,
      { ...(note ? { note } : {}), ...(acceptRecommendedDefaults !== undefined ? { acceptRecommendedDefaults } : {}), requestId, ...(syncedAgentId ? { syncedAgentId } : {}) },
      new Date(now()).toISOString(),
      async (version) => {
        const snapshot = await snapshotDesign({
          key,
          slug,
          sourceDir: designDir(root, slug),
          title: read.manifest!.title,
          version,
        });
        return { commit: snapshot.commit };
      },
    );
    await emitDesignChanged(root, workspaceId, slug, paseo);
    return result;
  });

  server.handle(startRevision, async ({ workspaceId, slug, reason }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    const workflow = await store.startRevision(root, slug, reason, new Date(now()).toISOString());
    await emitDesignChanged(root, workspaceId, slug, paseo);
    return { workflow };
  });

  server.handle(discardRevision, async ({ workspaceId, slug, requestId }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    const key = libraryKeyFor(root, workspaceId);
    if (!key) throw new Error(t("serverCanvas.missingLibraryKeyDiscard"));
    const workflow = await store.discardRevision(
      root,
      slug,
      { ...(requestId ? { requestId } : {}) },
      new Date(now()).toISOString(),
      async (version) => {
        await restoreDesignSnapshot({ key, slug, version, targetDir: designDir(root, slug) });
      },
    );
    await emitDesignChanged(root, workspaceId, slug, paseo);
    return { workflow };
  });

  server.handle(resolveDecision, async ({ workspaceId, slug, decisionId, chosenOptionId, resolutionNote }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    const result = await store.resolveDecision(
      root,
      slug,
      {
        decisionId,
        ...(chosenOptionId !== undefined ? { chosenOptionId } : {}),
        ...(resolutionNote !== undefined ? { resolutionNote } : {}),
      },
      new Date(now()).toISOString(),
    );
    await emitDesignChanged(root, workspaceId, slug, paseo);
    return result;
  });

  server.handle(reopenDecisionRpc, async ({ workspaceId, slug, decisionId }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    const result = await store.reopenDecision(root, slug, decisionId, new Date(now()).toISOString());
    await emitDesignChanged(root, workspaceId, slug, paseo);
    return { decisionId: result.decision.id, status: "open" as const };
  });

  server.handle(undoReconcileDesignRpc, async ({ workspaceId, slug, reopenDecisions }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    const result = await store.undoLastReconcile(
      root,
      slug,
      { reopenDecisions },
      new Date(now()).toISOString(),
    );
    await emitDesignChanged(root, workspaceId, slug, paseo);
    return { restoredState: result.restoredState, reopenedDecisions: result.reopenedDecisions };
  });

  server.handle(syncRevisionToDev, async ({ workspaceId, slug, baselineVersion, targetAgentId, requestId }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    const key = libraryKeyFor(root, workspaceId);
    const itemIds = await resolveLinkedTaskIds(key, slug, options.links);
    const lockFile = externalLockFile(designDir(root, slug, key ?? undefined), "revision-sync");
    const result = await withPathLock(lockFile, async () => {
      const [workflow, read] = await Promise.all([store.readWorkflow(root, slug), store.readManifest(root, slug)]);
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
    return store.readReportContent(root, slug, reportId);
  });

  return resetGuided;
}
