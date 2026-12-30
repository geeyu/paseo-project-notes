import { lstat } from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { AdminErrorCode } from "../../../shared/admin-contract";
import type {
  AttachedReportMeta,
  DesignArchetype,
  DesignLifecycleState,
} from "../../../shared/canvas/design";
import { designRef, parseDesignRef } from "../../../shared/links";
import type { PromptItem } from "../../../shared/prompts-schema";
import type { BoardItem, BoardProject } from "../../../shared/schema";
import type { Taxonomy } from "../../../shared/taxonomy-schema";
import type { WorkTreeRollup } from "../../../shared/tree";
import { keyFromDirectory, resolveInside } from "../../canvas/paths";
import {
  designLibraryRoot,
  listDesigns,
  REPORT_LIBRARY_KEY,
} from "../../design-library";
import { buildLinkIndex, type LinkSnapshotIndex, type LinkStore } from "../../links";
import type { TransactionalOutbox } from "../../outbox";
import { designCatalogProjection } from "../../projections/design-catalog-projection";
import type { PromptStore } from "../../prompt-store";
import type { SpaceStore } from "../../space-store";
import type { WorkspaceStateBus } from "../../state-bus";
import { pluginDataRoot, type BoardStore, type NoteItem } from "../../store";
import type { TaxonomyStore } from "../../taxonomy";
import { openUnifiedDb, withUnifiedTx } from "../../unified-db";
import {
  OUTBOX_KIND_WORKSPACE_SYNC_STATS,
  syncWorkspaceTaskStatsMetadata,
  type PaseoWorkspaceSyncHost,
} from "../../workspace-sync";

export const EMPTY_ROLLUP: WorkTreeRollup = {
  totalDescendants: 0,
  doneDescendants: 0,
  doingDescendants: 0,
  todoDescendants: 0,
  inboxDescendants: 0,
  progressPct: 0,
  hasActiveDescendant: false,
};

export function isInboxIdeaNode(item: Pick<BoardItem, "kind" | "status">): boolean {
  return (item.kind === "task" && item.status === "inbox") || item.kind === "idea";
}

export class AdminError extends Error {
  constructor(readonly code: AdminErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = "AdminError";
  }
}

export interface AdminContext {
  workspaceId?: string | null;
  agentId?: string | null;
  cwd?: string | null;
  parentAgentId?: string | null;
  background?: boolean;
  paseo?: PaseoWorkspaceSyncHost;
}

export interface TaskTransitionEvent {
  itemId: string;
  previousStatus: string;
  nextStatus: string;
  deleted?: boolean;
  restored?: boolean;
  paseo?: PaseoWorkspaceSyncHost;
}

export interface AdminRuntime {
  readonly env: Record<string, string | undefined>;
  readonly boards: BoardStore;
  readonly taxonomy: TaxonomyStore;
  readonly links: LinkStore;
  readonly spaces: SpaceStore;
  readonly prompts: PromptStore;
  readonly stateBus?: WorkspaceStateBus;
  readonly outbox?: Pick<TransactionalOutbox, "enqueue">;
  readonly launches?: {
    taskIdsForWorkspace(wsId: string): Promise<string[]>;
    taskIdsByWorkspaces?(wsIds: readonly string[]): Promise<Map<string, string[]>>;
    records?(options?: { itemId?: string; workspaceId?: string }): Promise<{
      records: ReadonlyArray<{ workspaceId?: string | null; itemId?: string | null; archivedAt?: string | null }>;
    }>;
  };
  readonly designs?: { statusForWorkspace(wsId: string, cwdKey?: string | null): Promise<{ count: number }> };
  readonly onHostObserved?: (paseo: unknown, workspaceId?: string | null) => void;
  readonly onTaskDone?: (itemId: string) => Promise<void>;
  readonly onTaskTransition?: (event: TaskTransitionEvent) => void | Promise<void>;
  readonly onPoolDeleted?: (poolId: string, paseo?: unknown) => Promise<void>;
  readonly onPoolUpdated?: (poolId: string, repoIds: readonly string[], paseo?: unknown) => Promise<void>;
  readonly extraWorkspaceIds?: () => Iterable<string>;
  readonly cliPath: string | null;
  readonly resolveCliPath?: () => Promise<string | null>;
  readonly loadRepos: () => Promise<BoardProject[] | null>;
  readonly loadWorkspaces: () => Promise<Array<{ workspaceId: string; projectId?: string | null; name?: string | null; cwd: string; status?: string | null }>>;
  readonly resolvePluginDirs: () => Promise<string[]>;
  readonly now: () => number;
}

export interface EnrichedDesignRecord {
  designId: string;
  key: string;
  slug: string;
  title: string;
  archetype: DesignArchetype;
  kind?: string;
  summary?: string;
  directory: string;
  projectId: string | null;
  projectName: string | null;
  taskIds: string[];
  workspaceIds: string[];
  lifecycleState: DesignLifecycleState;
  activeBaseline: string | null;
  workingVersion: string;
  openDecisions: number;
  openComments: number;
  reportCount: number;
  artboardCount: number;
  archived: boolean;
  versionCount: number;
  branchCount: number;
  currentVersionId: string | null;
  primaryVersionId: string | null;
  updatedAt: string | null;
}

export function designsRoot(runtime: AdminRuntime): string {
  return designLibraryRoot(runtime.env);
}

export async function allItems(runtime: AdminRuntime): Promise<BoardItem[]> {
  const snapshots = await runtime.boards.readAll().catch(() => []);
  return snapshots.flatMap(snapshot => snapshot.items);
}

const FULL_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHORT_UUID_PREFIX_RE = /^[0-9a-f]{8}[0-9a-f-]{0,28}$/i;

export function isFullUuid(value: string): boolean {
  return FULL_UUID_RE.test(value.trim());
}

export function isShortUuidPrefix(value: string): boolean {
  const trimmed = value.trim();
  return !FULL_UUID_RE.test(trimmed) && SHORT_UUID_PREFIX_RE.test(trimmed);
}

/** Resolves a task/idea by full UUID or unique 8+ hex char prefix via BoardStore. */
export async function resolveTaskId(
  boards: BoardStore,
  rawId: string,
  opts?: { includeDeleted?: boolean },
): Promise<{ item: NoteItem; projectId: string }> {
  const id = rawId.trim().toLowerCase();
  const includeDeleted = opts?.includeDeleted ?? false;
  if (!id) throw new AdminError("NOT_FOUND", `Task not found: ${rawId}`);
  if (FULL_UUID_RE.test(id)) {
    const hit = await boards.getItem(id).catch(() => null);
    if (hit && hit.item.kind !== "prompt" && (includeDeleted || hit.item.deletedAt === null)) {
      return { item: hit.item, projectId: hit.projectId };
    }
    throw new AdminError("NOT_FOUND", `Task not found: ${rawId}`);
  }
  if (!SHORT_UUID_PREFIX_RE.test(id)) {
    throw new AdminError("NOT_FOUND", `Task not found: ${rawId}`);
  }
  const matches = (await boards.findItemsByPrefix(id, { includeDeleted, limit: 5 }).catch(() => []))
    .filter(match => match.item.kind !== "prompt");
  if (matches.length === 0) {
    throw new AdminError("NOT_FOUND", `Task not found: ${rawId}`);
  }
  if (matches.length > 1) {
    throw new AdminError(
      "VALIDATION_ERROR",
      `Ambiguous task id prefix "${rawId}" matches ${matches.length} items: ${matches.map(m => m.item.id).join(", ")}`,
    );
  }
  return matches[0]!;
}

/** Resolves a global prompt by full UUID or unique 8+ hex char prefix via PromptStore. */
export async function resolvePromptId(
  prompts: PromptStore,
  rawId: string,
  opts?: { includeDeleted?: boolean },
): Promise<PromptItem> {
  const id = rawId.trim().toLowerCase();
  const includeDeleted = opts?.includeDeleted ?? false;
  if (!id) throw new AdminError("NOT_FOUND", `Prompt not found: ${rawId}`);
  if (FULL_UUID_RE.test(id)) {
    const hit = await prompts.get(id).catch(() => null);
    if (hit && (includeDeleted || hit.deletedAt === null)) return hit;
    throw new AdminError("NOT_FOUND", `Prompt not found: ${rawId}`);
  }
  if (!SHORT_UUID_PREFIX_RE.test(id)) {
    throw new AdminError("NOT_FOUND", `Prompt not found: ${rawId}`);
  }
  const file = await prompts.read({ includeDeleted });
  const prefix = id.toLowerCase();
  const matches = file.prompts.filter(
    item => item.id.toLowerCase().startsWith(prefix) && (includeDeleted || item.deletedAt === null),
  );
  if (matches.length === 0) {
    throw new AdminError("NOT_FOUND", `Prompt not found: ${rawId}`);
  }
  if (matches.length > 1) {
    throw new AdminError(
      "VALIDATION_ERROR",
      `Ambiguous prompt id prefix "${rawId}" matches ${matches.length} prompts: ${matches.map(m => m.id).join(", ")}`,
    );
  }
  return matches[0]!;
}

export function triggerTaskStatsSync(
  runtime: AdminRuntime,
  ctx: AdminContext,
  workspaceIds: Iterable<string | null | undefined>,
  options?: { db?: DatabaseSync },
): void {
  if (!ctx.paseo) return;
  const cleanSpaces: string[] = [];
  const seen = new Set<string>();
  for (const rawId of workspaceIds) {
    const wsId = typeof rawId === "string" ? rawId.trim() : "";
    if (!wsId || wsId === "*" || seen.has(wsId)) continue;
    seen.add(wsId);
    cleanSpaces.push(wsId);
  }
  if (cleanSpaces.length === 0) return;

  if (runtime.outbox) {
    for (const wsId of cleanSpaces) {
      runtime.onHostObserved?.(ctx.paseo, wsId);
    }
    try {
      const enqueueAll = (db: DatabaseSync) => {
        for (const wsId of cleanSpaces) {
          runtime.outbox!.enqueue(
            OUTBOX_KIND_WORKSPACE_SYNC_STATS,
            { workspaceId: wsId, ...(ctx.workspaceId === wsId && ctx.cwd ? { cwd: ctx.cwd } : {}) },
            { dedupeKey: `${OUTBOX_KIND_WORKSPACE_SYNC_STATS}:${wsId}`, db },
          );
        }
      };
      if (options?.db) {
        enqueueAll(options.db);
      } else {
        const db = openUnifiedDb(pluginDataRoot(runtime.env), runtime.env);
        withUnifiedTx(db, () => {
          enqueueAll(db);
        });
      }
      return;
    } catch {
      // Fall through to direct best-effort sync if outbox is unavailable during teardown.
    }
  }

  for (const wsId of cleanSpaces) {
    void syncWorkspaceTaskStatsMetadata({
      paseo: ctx.paseo,
      workspaceId: wsId,
      boards: runtime.boards,
      links: runtime.links,
      ...(runtime.launches ? { launches: runtime.launches } : {}),
      ...(runtime.designs ? { designs: runtime.designs } : {}),
    }).catch(() => undefined);
  }
}

export async function unifiedSpaceTaskIds(
  runtime: AdminRuntime,
  linkIndex: LinkSnapshotIndex | null,
  workspaceId: string,
): Promise<string[]> {
  const fromLinks = linkIndex?.tasksBySpace.get(workspaceId) ?? [];
  const fromLaunches = runtime.launches
    ? await runtime.launches.taskIdsForWorkspace(workspaceId).catch(() => [])
    : [];
  if (fromLaunches.length === 0) return fromLinks;
  return [...new Set([...fromLinks, ...fromLaunches])];
}

export function assertWritableActor(ctx: AdminContext, domain = "project state"): void {
  if (ctx.background || ctx.parentAgentId) {
    throw new AdminError("FORBIDDEN_AGENT_ACTION", `Subagents and background helpers have read-only access to ${domain}`);
  }
}

export interface ListEnrichedDesignsPrefetched {
  items?: readonly BoardItem[];
  taxonomy?: Taxonomy;
  linkIndex?: LinkSnapshotIndex | null;
  /** Optional key filter (`listDesignsWithMetaForKeysInRoot`) to avoid scanning unrelated library folders. */
  keys?: readonly string[];
}

const EMPTY_LINK_INDEX = buildLinkIndex({ version: 1 as const, revision: 0, edges: [], updatedAt: "" });
const enrichedDesignReports = new WeakMap<EnrichedDesignRecord, AttachedReportMeta[]>();

/** Returns attached reports already read during `listEnrichedDesigns`, avoiding redundant `readDesignState` I/O. */
export function getEnrichedDesignReports(record: EnrichedDesignRecord): AttachedReportMeta[] | undefined {
  return enrichedDesignReports.get(record);
}

export async function listEnrichedDesigns(
  runtime: AdminRuntime,
  prefetched?: ListEnrichedDesignsPrefetched,
): Promise<EnrichedDesignRecord[]> {
  const root = designsRoot(runtime);
  const [tax, linkIndex, items] = await Promise.all([
    prefetched?.taxonomy
      ? Promise.resolve(prefetched.taxonomy)
      : runtime.taxonomy.read().catch(() => ({ revision: 0, pools: [], filters: [] })),
    prefetched?.linkIndex
      ? Promise.resolve(prefetched.linkIndex)
      : runtime.links.snapshotIndex().catch(() => EMPTY_LINK_INDEX),
    prefetched?.items
      ? Promise.resolve(prefetched.items)
      : allItems(runtime),
  ]);

  const poolIdByWs = new Map<string, string | null>();
  for (const [wsId, pid] of linkIndex.projectBySpace.entries()) {
    poolIdByWs.set(wsId, pid);
  }

  const catalog = await designCatalogProjection.query({
    root,
    env: runtime.env,
    ...(prefetched?.keys !== undefined ? { keys: prefetched.keys } : {}),
    items,
    pools: tax.pools,
    linkIndex,
    poolIdByWs,
    includeReports: false,
    includeComments: false,
    includeManifest: true,
    excludeArchived: false,
  });

  return catalog.items.map(item => {
    const record: EnrichedDesignRecord = {
      designId: item.designId,
      key: item.key,
      slug: item.slug,
      title: item.title,
      archetype: item.archetype,
      ...(item.kind ? { kind: item.kind } : {}),
      ...(item.summary ? { summary: item.summary } : {}),
      directory: item.directory,
      projectId: item.poolId,
      projectName: item.poolName,
      taskIds: item.taskIds,
      workspaceIds: item.workspaceIds,
      lifecycleState: item.lifecycleState,
      activeBaseline: item.activeBaseline,
      workingVersion: item.workingVersion,
      openDecisions: item.openDecisions,
      openComments: item.openComments,
      reportCount: item.reportCount,
      artboardCount: item.artboardRefs.length,
      archived: item.archived,
      versionCount: item.versionCount,
      branchCount: item.branchCount,
      currentVersionId: item.currentVersionId,
      primaryVersionId: item.primaryVersionId,
      updatedAt: item.updatedAt,
    };
    enrichedDesignReports.set(record, item.reports);
    return record;
  });
}

/** Resolves `<key>/<slug>` or unique `<slug>` against the design library with symlink/traversal guards. */
export async function resolveDesign(
  runtime: AdminRuntime,
  designIdOrSlug: string,
  ctx: AdminContext = {},
): Promise<{ key: string; slug: string; designId: string; dir: string }> {
  const raw = designIdOrSlug.trim();
  const root = designsRoot(runtime);
  const parsed = parseDesignRef(raw);
  if (parsed) {
    if (parsed.key === REPORT_LIBRARY_KEY) throw new AdminError("NOT_FOUND", `Design not found: ${raw}`);
    const candidate = path.join(root, parsed.key, parsed.slug);
    const keyStat = await lstat(path.join(root, parsed.key)).catch(() => null);
    const dirStat = await lstat(candidate).catch(() => null);
    if (!keyStat || keyStat.isSymbolicLink() || !dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw new AdminError("NOT_FOUND", `Design not found: ${raw}`);
    }
    const safeDir = await resolveInside(root, root, path.join(parsed.key, parsed.slug)).catch(() => null);
    if (!safeDir) throw new AdminError("NOT_FOUND", `Design not found: ${raw}`);
    return { key: parsed.key, slug: parsed.slug, designId: designRef(parsed.key, parsed.slug), dir: safeDir };
  }
  const all = await listDesigns({ root }).catch(() => []);
  const matches = all.filter(entry => entry.slug === raw && entry.key !== REPORT_LIBRARY_KEY);
  if (matches.length === 1) {
    const hit = matches[0]!;
    return { key: hit.key, slug: hit.slug, designId: designRef(hit.key, hit.slug), dir: path.join(root, hit.key, hit.slug) };
  }
  if (matches.length > 1) {
    const index = await runtime.links.snapshotIndex().catch(() => null);
    const spaceDesigns = ctx.workspaceId ? new Set(index?.designsBySpace.get(ctx.workspaceId) ?? []) : null;
    const cwdKey = ctx.cwd ? keyFromDirectory(ctx.cwd) : null;
    const scoped = matches.filter(entry =>
      (spaceDesigns?.has(designRef(entry.key, entry.slug))) || (cwdKey && entry.key === cwdKey),
    );
    if (scoped.length === 1) {
      const hit = scoped[0]!;
      return { key: hit.key, slug: hit.slug, designId: designRef(hit.key, hit.slug), dir: path.join(root, hit.key, hit.slug) };
    }
    throw new AdminError("VALIDATION_ERROR", `Ambiguous design slug "${raw}". Specify full designId: ${matches.map(m => designRef(m.key, m.slug)).join(", ")}`);
  }
  throw new AdminError("NOT_FOUND", `Design not found: ${raw}`);
}
