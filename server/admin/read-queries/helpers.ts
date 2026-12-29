import { lstat } from "node:fs/promises";
import path from "node:path";
import pLimit from "p-limit";
import type { AdminErrorCode } from "../../../shared/admin-contract";
import {
  effectiveDesignArchetype,
  type AttachedReportMeta,
  type DesignArchetype,
  type DesignKind,
  type DesignLifecycleState,
} from "../../../shared/canvas/design";
import { resolvePoolDisplayName } from "../../../shared/display-labels";
import { designRef, parseDesignRef } from "../../../shared/links";
import type { PromptItem } from "../../../shared/prompts-schema";
import type { BoardItem, BoardProject } from "../../../shared/schema";
import type { Taxonomy } from "../../../shared/taxonomy-schema";
import type { WorkTreeRollup } from "../../../shared/tree";
import { keyFromDirectory, resolveInside } from "../../canvas/paths";
import {
  designLibraryRoot,
  listDesigns,
  readDesignMeta,
  REPORT_LIBRARY_KEY,
  type DesignMeta,
} from "../../design-library";
import {
  listDesignsWithMetaForKeysInRoot,
  listDesignsWithMetaForRoot,
  readDesignManifestCached,
  type DesignLibraryBundle,
} from "../../design-library/meta";
import { buildLinkIndex, type LinkSnapshotIndex, type LinkStore } from "../../links";
import type { PromptStore } from "../../prompt-store";
import type { SpaceStore } from "../../space-store";
import type { WorkspaceStateBus } from "../../state-bus";
import type { BoardStore, NoteItem } from "../../store";
import type { TaxonomyStore } from "../../taxonomy";
import { syncWorkspaceTaskStatsMetadata, type PaseoWorkspaceSyncHost } from "../../workspace-sync";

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
  readonly launches?: {
    taskIdsForWorkspace(wsId: string): Promise<string[]>;
    taskIdsByWorkspaces?(wsIds: readonly string[]): Promise<Map<string, string[]>>;
    records?(options?: { itemId?: string; workspaceId?: string }): Promise<{
      records: ReadonlyArray<{ workspaceId?: string | null; itemId?: string | null }>;
    }>;
  };
  readonly designs?: { statusForWorkspace(wsId: string, cwdKey?: string | null): Promise<{ count: number }> };
  readonly onTaskDone?: (itemId: string) => Promise<void>;
  readonly onTaskTransition?: (event: TaskTransitionEvent) => void;
  readonly onPoolDeleted?: (poolId: string, paseo?: unknown) => Promise<void>;
  readonly onPoolUpdated?: (poolId: string, repoIds: readonly string[], paseo?: unknown) => Promise<void>;
  readonly extraWorkspaceIds?: () => Iterable<string>;
  readonly cliPath: string | null;
  readonly resolveCliPath?: () => Promise<string | null>;
  readonly loadRepos: () => Promise<BoardProject[]>;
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
): void {
  if (!ctx.paseo) return;
  const seen = new Set<string>();
  for (const wsId of workspaceIds) {
    if (!wsId || wsId === "*" || seen.has(wsId)) continue;
    seen.add(wsId);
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
  const [bundles, tax, meta, linkIndex, items] = await Promise.all([
    prefetched?.keys !== undefined
      ? (prefetched.keys.length > 0
          ? listDesignsWithMetaForKeysInRoot(root, prefetched.keys).catch(() => [] as DesignLibraryBundle[])
          : Promise.resolve([] as DesignLibraryBundle[]))
      : listDesignsWithMetaForRoot(root).catch(() => [] as DesignLibraryBundle[]),
    prefetched?.taxonomy
      ? Promise.resolve(prefetched.taxonomy)
      : runtime.taxonomy.read().catch(() => ({ revision: 0, pools: [], filters: [] })),
    readDesignMeta(runtime.env).catch((): Record<string, DesignMeta> => ({})),
    prefetched?.linkIndex
      ? Promise.resolve(prefetched.linkIndex)
      : runtime.links.snapshotIndex().catch(() => EMPTY_LINK_INDEX),
    prefetched?.items
      ? Promise.resolve(prefetched.items)
      : allItems(runtime),
  ]);
  const poolNames = new Map(tax.pools.map(pool => [pool.id, pool.name]));
  const itemById = new Map(items.map(item => [item.id, item]));

  const limit = pLimit(10);
  const resolved = await Promise.all(bundles.map(bundle => limit(async (): Promise<EnrichedDesignRecord | null> => {
    const { entry, state } = bundle;
    if (entry.key === REPORT_LIBRARY_KEY) return null;
    const dir = path.join(root, entry.key, entry.slug);
    const ref = designRef(entry.key, entry.slug);
    const manifest = bundle.manifest ?? await readDesignManifestCached(dir).catch(() => null);
    if (manifest?.kind === "report") return null;

    const entryMeta = meta[ref];
    const folderPool = meta[entry.key]?.poolId;
    const folderNoteId = /^note-(.+)$/.exec(entry.key)?.[1];
    const linkedTasks = linkIndex.tasksByDesign.get(ref) ?? [];
    const linkedSpaces = linkIndex.spacesByDesign.get(ref) ?? [];
    const linkedProject = linkIndex.projectByDesign.get(ref);

    const fallbackNoteId = entryMeta?.noteId !== undefined ? (entryMeta.noteId ?? undefined) : folderNoteId;
    const taskIds = [...new Set([...linkedTasks.map(t => t.taskId), ...(fallbackNoteId ? [fallbackNoteId] : [])])];
    const primaryTask = taskIds[0] ? itemById.get(taskIds[0]) : undefined;
    const projectId = linkedProject ?? (entryMeta?.poolId !== undefined ? entryMeta.poolId : folderPool !== undefined ? folderPool : (primaryTask?.poolId ?? null));
    const archetype = manifest?.archetype ?? effectiveDesignArchetype(manifest ? {
      kind: (manifest.kind as DesignKind) ?? "prototype",
      stages: manifest.stages?.map((s, i) => ({
        id: s.id,
        title: s.title,
        kind: (s.kind as "concept" | "structure" | "flow" | "screens" | "delivery" | "custom") ?? "custom",
        order: s.order ?? i,
      })),
      artboards: manifest.artboards.map(a => ({ id: a.id, title: a.title, file: a.file, width: a.width ?? 1440 })),
    } : null);

    const record: EnrichedDesignRecord = {
      designId: ref,
      key: entry.key,
      slug: entry.slug,
      title: manifest?.title || entry.title,
      archetype,
      ...(manifest?.kind ? { kind: manifest.kind } : {}),
      ...(manifest?.summary ? { summary: manifest.summary } : {}),
      directory: dir,
      projectId,
      projectName: resolvePoolDisplayName(projectId, { lookup: poolNames, fallback: null }),
      taskIds,
      workspaceIds: linkedSpaces,
      lifecycleState: state.workflow.state,
      activeBaseline: state.workflow.activeBaseline ?? null,
      workingVersion: state.workflow.workingVersion ?? "v1.0",
      openDecisions: state.workflow.decisions.filter(d => d.status === "open").length,
      openComments: state.openComments,
      reportCount: state.reports.length,
      artboardCount: manifest?.artboards.length ?? 0,
      archived: Boolean(entryMeta?.archived),
      updatedAt: entry.updatedAt,
    };
    enrichedDesignReports.set(record, state.reports);
    return record;
  })));
  return resolved.filter((record): record is EnrichedDesignRecord => record !== null);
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
