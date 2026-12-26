import { lstat } from "node:fs/promises";
import path from "node:path";
import {
  pmGetInputSchema,
  pmOverviewInputSchema,
  pmQueryInputSchema,
  type AdminErrorCode,
  type PmGetInput,
  type PmOverviewInput,
  type PmQueryInput,
} from "../../shared/admin-contract";
import {
  effectiveDesignArchetype,
  type DesignArchetype,
  type DesignKind,
  type DesignLifecycleState,
} from "../../shared/canvas/design";
import { resolvePoolDisplayName, resolveSpaceDisplayTitle } from "../../shared/display-labels";
import { designRef, parseDesignRef } from "../../shared/links";
import type { PromptItem } from "../../shared/prompts-schema";
import { INBOX_PROJECT_ID, type BoardItem, type BoardProject } from "../../shared/schema";
import { t } from "../../shared/text";
import {
  ancestorChain,
  buildWorkTree,
  flattenWorkTree,
  indexWorkTreeRollups,
  type WorkTreeRollup,
} from "../../shared/tree";
import { computeDesignDiffForDir } from "../canvas/baseline-diff";
import { keyFromDirectory, resolveInside } from "../canvas/paths";
import * as canvasStore from "../canvas/store";
import {
  designLibraryRoot,
  listDesigns,
  listRevisionSnapshots,
  readDesignMeta,
  readDesignState,
  REPORT_LIBRARY_KEY,
  type DesignLibraryEntry,
  type DesignMeta,
} from "../design-library";
import { buildLinkIndex, type LinkSnapshotIndex, type LinkStore } from "../links";
import type { PromptStore } from "../prompt-store";
import { listExportRecords, readDesignComments, readDesignManifest, reportRoot } from "../report";
import type { SpaceStore } from "../space-store";
import type { WorkspaceStateBus } from "../state-bus";
import type { BoardStore, NoteItem } from "../store";
import type { TaxonomyStore } from "../taxonomy";
import { syncWorkspaceTaskStatsMetadata, type PaseoWorkspaceSyncHost } from "../workspace-sync";
import { getDefaultWorkspaceTitleCache } from "../workspace-titles";

const EMPTY_ROLLUP: WorkTreeRollup = {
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
  readonly launches?: { taskIdsForWorkspace(wsId: string): Promise<string[]> };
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

async function unifiedSpaceTaskIds(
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

export async function findItem(runtime: AdminRuntime, id: string): Promise<BoardItem | null> {
  const resolved = await resolveTaskId(runtime.boards, id, { includeDeleted: true }).catch(err => {
    if (err instanceof AdminError && err.code === "VALIDATION_ERROR") throw err;
    return null;
  });
  return resolved?.item ?? null;
}

export function assertWritableActor(ctx: AdminContext, domain = "project state"): void {
  if (ctx.background || ctx.parentAgentId) {
    throw new AdminError("FORBIDDEN_AGENT_ACTION", `Subagents and background helpers have read-only access to ${domain}`);
  }
}

export async function listEnrichedDesigns(runtime: AdminRuntime): Promise<EnrichedDesignRecord[]> {
  const root = designsRoot(runtime);
  const [entries, tax, meta, linkFile] = await Promise.all([
    listDesigns({ root }).catch(() => [] as DesignLibraryEntry[]),
    runtime.taxonomy.read().catch(() => ({ revision: 0, pools: [], filters: [] })),
    readDesignMeta(runtime.env).catch((): Record<string, DesignMeta> => ({})),
    runtime.links.read().catch(() => ({ version: 1 as const, revision: 0, edges: [], updatedAt: "" })),
  ]);
  const poolNames = new Map(tax.pools.map(pool => [pool.id, pool.name]));
  const index = buildLinkIndex(linkFile);
  const items = await allItems(runtime);
  const itemById = new Map(items.map(item => [item.id, item]));

  const records: EnrichedDesignRecord[] = [];
  for (const entry of entries) {
    if (entry.key === REPORT_LIBRARY_KEY) continue;
    const dir = path.join(root, entry.key, entry.slug);
    const ref = designRef(entry.key, entry.slug);
    const [manifest, state] = await Promise.all([
      readDesignManifest(dir).catch(() => null),
      readDesignState(dir).catch(() => null),
    ]);
    if (manifest?.kind === "report") continue;

    const entryMeta = meta[ref];
    const folderPool = meta[entry.key]?.poolId;
    const folderNoteId = /^note-(.+)$/.exec(entry.key)?.[1];
    const linkedTasks = index.tasksByDesign.get(ref) ?? [];
    const linkedSpaces = index.spacesByDesign.get(ref) ?? [];
    const linkedProject = index.projectByDesign.get(ref);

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

    records.push({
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
      lifecycleState: state?.workflow.state ?? "drafting",
      activeBaseline: state?.workflow.activeBaseline ?? null,
      workingVersion: state?.workflow.workingVersion ?? "v1.0",
      openDecisions: state ? state.workflow.decisions.filter(d => d.status === "open").length : 0,
      openComments: state?.openComments ?? 0,
      reportCount: state?.reports.length ?? 0,
      artboardCount: manifest?.artboards.length ?? 0,
      archived: Boolean(entryMeta?.archived),
      updatedAt: entry.updatedAt,
    });
  }
  return records;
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
    // Prefer a match attached to the caller's current Space or cwd key.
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

// ---- 1. pm_overview ----------------------------------------------------------------

export async function overview(runtime: AdminRuntime, raw: PmOverviewInput = {}, ctx: AdminContext = {}) {
  const input = pmOverviewInputSchema.parse(raw);
  const workspaceId = input.workspaceId ?? ctx.workspaceId ?? null;
  const include = new Set(input.include ?? (input.scope === "all"
    ? ["currentSpace", "projects", "boardSummary", "designs", "ideas", "prompts", "shares"]
    : ["currentSpace", "projects", "boardSummary", "designs"]));

  const [items, promptsFile, tax, designs, linkFile, exportsList] = await Promise.all([
    allItems(runtime),
    runtime.prompts.read().catch(() => ({ version: 1 as const, revision: 0, prompts: [] })),
    runtime.taxonomy.read().catch(() => ({ revision: 0, pools: [], filters: [] })),
    listEnrichedDesigns(runtime),
    runtime.links.read().catch(() => ({ version: 1 as const, revision: 0, edges: [], updatedAt: "" })),
    include.has("shares") ? listExportRecords({ root: reportRoot(runtime.env) }).catch(() => []) : Promise.resolve([]),
  ]);
  const index = buildLinkIndex(linkFile);
  const activeItems = items.filter(item => item.deletedAt === null);
  const tasks = activeItems.filter(item => item.kind === "task");
  const ideas = activeItems.filter(isInboxIdeaNode);
  const prompts = promptsFile.prompts.filter(p => p.deletedAt === null);
  const activeDesigns = designs.filter(d => !d.archived);

  const out: Record<string, unknown> = {
    scope: input.scope,
    timestamp: new Date(runtime.now()).toISOString(),
  };

  if (include.has("currentSpace")) {
    const cwdKey = ctx.cwd ? keyFromDirectory(ctx.cwd) : null;
    const spaceTaskIds = workspaceId ? await unifiedSpaceTaskIds(runtime, index, workspaceId) : [];
    const spaceDesignIds = new Set(workspaceId ? (index.designsBySpace.get(workspaceId) ?? []) : []);
    const spaceDesigns = activeDesigns.filter(d =>
      spaceDesignIds.has(d.designId)
      || (cwdKey && d.key === cwdKey)
      || spaceTaskIds.some(tid => d.taskIds.includes(tid)),
    );
    const spaceTaskSet = new Set(spaceTaskIds);
    const spaceTasks = tasks.filter(t => spaceTaskSet.has(t.id));
    const poolNames = new Map(tax.pools.map(p => [p.id, p.name]));
    const spacePoolId = workspaceId ? (index.projectBySpace.get(workspaceId) ?? null) : null;
    const spacePoolName = resolvePoolDisplayName(spacePoolId, { lookup: poolNames, fallback: null });
    out.currentSpace = {
      workspaceId,
      projectId: spacePoolId,
      projectName: spacePoolName,
      cwdDesignKey: cwdKey,
      linkedTasks: spaceTasks.map(t => ({
        id: t.id,
        parentId: t.parentId ?? null,
        title: t.title,
        status: t.status,
        workType: t.workType ?? "requirement",
        projectId: t.poolId ?? t.projectId,
        revision: t.revision,
        ...(t.autoSummary ? { autoSummary: t.autoSummary } : {}),
        ...(t.lastActor ? { lastActor: t.lastActor } : {}),
        ...(t.origin ? { origin: t.origin } : {}),
        ...(t.lockedFields?.length ? { lockedFields: t.lockedFields } : {}),
        ...(t.snapshot ? { snapshot: t.snapshot } : {}),
      })),
      linkedDesigns: spaceDesigns.map(d => ({
        designId: d.designId, title: d.title, archetype: d.archetype, lifecycleState: d.lifecycleState,
        openDecisions: d.openDecisions, openComments: d.openComments,
      })),
    };
  }

  if (include.has("projects")) {
    out.projects = tax.pools.map(pool => {
      const poolTasks = tasks.filter(t => (t.poolId ?? t.projectId) === pool.id);
      const poolDesigns = activeDesigns.filter(d => d.projectId === pool.id);
      return {
        id: pool.id,
        name: pool.name,
        color: pool.color,
        repoIds: pool.repoIds,
        counts: {
          inbox: poolTasks.filter(t => t.status === "inbox").length,
          todo: poolTasks.filter(t => t.status === "todo").length,
          doing: poolTasks.filter(t => t.status === "doing").length,
          done: poolTasks.filter(t => t.status === "done").length,
          designs: poolDesigns.length,
        },
      };
    });
  }

  if (include.has("boardSummary")) {
    out.boardSummary = {
      tasks: {
        inbox: tasks.filter(t => t.status === "inbox").length,
        todo: tasks.filter(t => t.status === "todo").length,
        doing: tasks.filter(t => t.status === "doing").length,
        done: tasks.filter(t => t.status === "done").length,
        highPriorityActive: tasks.filter(t => t.status !== "done" && t.priority === "high").length,
      },
      ideas: ideas.length,
      prompts: prompts.length,
      designs: {
        total: activeDesigns.length,
        drafting: activeDesigns.filter(d => d.lifecycleState === "drafting").length,
        in_review: activeDesigns.filter(d => d.lifecycleState === "in_review").length,
        approved: activeDesigns.filter(d => d.lifecycleState === "approved").length,
        implementing: activeDesigns.filter(d => d.lifecycleState === "implementing").length,
        delivered: activeDesigns.filter(d => d.lifecycleState === "delivered").length,
        revising: activeDesigns.filter(d => d.lifecycleState === "revising").length,
        unlinked: activeDesigns.filter(d => d.taskIds.length === 0).length,
      },
    };
  }

  if (include.has("designs")) {
    const cap = input.scope === "all" ? 50 : 12;
    out.designs = activeDesigns.slice(0, cap).map(d => ({
      designId: d.designId,
      title: d.title,
      archetype: d.archetype,
      projectId: d.projectId,
      projectName: d.projectName,
      taskIds: d.taskIds,
      workspaceIds: d.workspaceIds,
      lifecycleState: d.lifecycleState,
      activeBaseline: d.activeBaseline,
      openDecisions: d.openDecisions,
      openComments: d.openComments,
      updatedAt: d.updatedAt,
    }));
  }

  if (include.has("ideas")) {
    out.ideas = ideas.slice(0, 20).map(i => ({
      id: i.id,
      title: i.title,
      projectId: i.poolId && i.poolId !== INBOX_PROJECT_ID ? i.poolId : null,
      updatedAt: i.updatedAt,
    }));
  }

  if (include.has("prompts")) {
    out.prompts = prompts.slice(0, 20).map(p => ({ id: p.id, title: p.title, tags: p.tags ?? [], pinned: p.pinned, updatedAt: p.updatedAt }));
  }

  if (include.has("shares")) {
    out.shares = exportsList.filter(e => e.status === "serving").map(e => ({ id: e.id, title: e.title, url: e.url, scope: e.scope, designKey: e.designKey, designSlug: e.designSlug }));
  }

  return out;
}

// ---- 2. pm_query -------------------------------------------------------------------

export async function query(runtime: AdminRuntime, raw: PmQueryInput, ctx: AdminContext = {}) {
  const input = pmQueryInputSchema.parse(raw);
  const needle = input.query?.trim().toLowerCase() ?? "";
  let resolvedTaskIdFilter = input.taskId;
  if (resolvedTaskIdFilter) {
    if (isFullUuid(resolvedTaskIdFilter)) {
      resolvedTaskIdFilter = resolvedTaskIdFilter.trim().toLowerCase();
    } else if (isShortUuidPrefix(resolvedTaskIdFilter)) {
      const hit = await resolveTaskId(runtime.boards, resolvedTaskIdFilter, { includeDeleted: true }).catch(err => {
        if (err instanceof AdminError && err.code === "VALIDATION_ERROR") throw err;
        return null;
      });
      if (hit) resolvedTaskIdFilter = hit.item.id;
    }
  }

  if (input.entity === "projects") {
    const tax = await runtime.taxonomy.read().catch(() => ({ revision: 0, pools: [], filters: [] }));
    let pools = tax.pools;
    if (needle) pools = pools.filter(p => `${p.name} ${p.id}`.toLowerCase().includes(needle));
    return { entity: "projects", total: pools.length, items: pools.slice(0, input.limit) };
  }

  if (input.entity === "repos") {
    let repos = await runtime.loadRepos().catch(() => []);
    if (needle) repos = repos.filter(r => `${r.name} ${r.id} ${r.path}`.toLowerCase().includes(needle));
    return { entity: "repos", total: repos.length, items: repos.slice(0, input.limit) };
  }

  if (input.entity === "links") {
    let edges = await runtime.links.list();
    if (resolvedTaskIdFilter) {
      const taskId = resolvedTaskIdFilter;
      edges = edges.filter(edge => edge.fromId === taskId || edge.toId === taskId);
    }
    if (input.workspaceId) {
      const workspaceId = input.workspaceId;
      edges = edges.filter(edge => edge.fromId === workspaceId || edge.toId === workspaceId);
    }
    if (input.projectId) {
      const projectId = input.projectId;
      edges = edges.filter(edge => edge.fromId === projectId || edge.toId === projectId);
    }
    if (needle) {
      edges = edges.filter(edge => `${edge.relation} ${edge.fromId} ${edge.toId}`.toLowerCase().includes(needle));
    }
    return { entity: "links", total: edges.length, items: edges.slice(0, input.limit) };
  }

  if (input.entity === "shares") {
    let records = await listExportRecords({ root: reportRoot(runtime.env) }).catch(() => []);
    if (!input.includeArchived) records = records.filter(r => r.status === "serving");
    if (needle) records = records.filter(r => `${r.title} ${r.id} ${r.designSlug ?? ""}`.toLowerCase().includes(needle));
    records.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return { entity: "shares", total: records.length, items: records.slice(0, input.limit) };
  }

  if (input.entity === "spaces") {
    const titleCache = getDefaultWorkspaceTitleCache(runtime.env);
    const [file, live, linkIndex, cachedTitles, items] = await Promise.all([
      runtime.spaces.read().catch(() => ({ version: 1 as const, entries: {}, log: [] })),
      runtime.loadWorkspaces().catch(() => []),
      runtime.links.snapshotIndex().catch(() => null),
      titleCache.snapshot().catch(() => new Map<string, string>()),
      allItems(runtime).catch(() => [] as BoardItem[]),
    ]);
    const taskTitleById = new Map<string, string>();
    for (const item of items) {
      if (item.deletedAt === null && item.kind === "task") {
        taskTitleById.set(item.id, item.title);
      }
    }
    const storedByWs = new Map(Object.values(file.entries).map(entry => [entry.workspaceId, entry]));
    const resolveSpaceTitle = (
      wsId: string,
      wsName: string | null | undefined,
      storedTitle: string | null | undefined,
      taskIds: readonly string[],
      archived: boolean,
    ): string => {
      titleCache.remember(wsId, wsName, storedTitle);
      return resolveSpaceDisplayTitle({
        wsTitle: wsName,
        storedTitle,
        cachedTitle: cachedTitles.get(wsId),
        taskTitles: taskIds.map(id => taskTitleById.get(id)),
        archived,
        formatMultiTask: (first, count) => t("boot.spaceMultiTaskTitle", { title: first, count }) || `${first} (+${count - 1})`,
        untitledFallback: t("boot.spaceUntitled"),
        archivedFallback: t("boot.spaceArchivedUntitled"),
      });
    };

    const normalizeSpaceProjectId = (rawId: unknown): string | null => {
      const value = typeof rawId === "string" ? rawId.trim() : "";
      if (!value || value === INBOX_PROJECT_ID) return null;
      return value;
    };

    const byId = new Map<string, Record<string, unknown>>();
    const rejectedIds = new Set<string>();
    for (const entry of Object.values(file.entries)) {
      if (!input.includeArchived && entry.state === "archived") {
        rejectedIds.add(entry.workspaceId);
        continue;
      }
      const taskIds = await unifiedSpaceTaskIds(runtime, linkIndex, entry.workspaceId);
      byId.set(entry.workspaceId, {
        workspaceId: entry.workspaceId,
        key: entry.key,
        title: resolveSpaceTitle(entry.workspaceId, null, entry.title, taskIds, entry.state === "archived"),
        projectId: normalizeSpaceProjectId(linkIndex?.projectBySpace.get(entry.workspaceId) ?? entry.poolId ?? entry.projectId),
        state: entry.state,
        taskIds,
        designIds: linkIndex?.designsBySpace.get(entry.workspaceId) ?? [],
        updatedAt: entry.updatedAt,
      });
    }
    for (const ws of live) {
      if (ws.status === "internal") {
        rejectedIds.add(ws.workspaceId);
        byId.delete(ws.workspaceId);
        continue;
      }
      if (ws.status === "archived" && !input.includeArchived) {
        rejectedIds.add(ws.workspaceId);
        byId.delete(ws.workspaceId);
        continue;
      }
      const existing = byId.get(ws.workspaceId);
      const stored = storedByWs.get(ws.workspaceId);
      const taskIds: string[] = Array.isArray(existing?.taskIds)
        ? (existing.taskIds as string[])
        : await unifiedSpaceTaskIds(runtime, linkIndex, ws.workspaceId);
      const effectiveCwd = ws.cwd || (ctx.workspaceId === ws.workspaceId ? (ctx.cwd ?? "") : "");
      const status = ws.status ?? "active";
      const isArchived = status === "archived";
      byId.set(ws.workspaceId, {
        ...(existing ?? {}),
        workspaceId: ws.workspaceId,
        title: resolveSpaceTitle(ws.workspaceId, ws.name, stored?.title, taskIds, isArchived),
        projectId: normalizeSpaceProjectId(linkIndex?.projectBySpace.get(ws.workspaceId) ?? existing?.projectId ?? ws.projectId),
        ...(effectiveCwd ? { cwd: effectiveCwd, cwdDesignKey: keyFromDirectory(effectiveCwd) } : {}),
        ...(isArchived ? { state: "archived" } : {}),
        status,
        taskIds,
        designIds: linkIndex?.designsBySpace.get(ws.workspaceId) ?? [],
      });
    }
    // Aggregate Spaces known from linkIndex, extraWorkspaceIds, and current ctx.workspaceId so projectless Spaces never disappear,
    // while strictly honoring host-rejected (internal/archived) IDs so they can never be revived as active.
    const extraSpaceIds = new Set<string>();
    if (linkIndex) {
      for (const wsId of linkIndex.projectBySpace.keys()) extraSpaceIds.add(wsId);
      for (const wsId of linkIndex.tasksBySpace.keys()) extraSpaceIds.add(wsId);
      for (const wsId of linkIndex.designsBySpace.keys()) extraSpaceIds.add(wsId);
    }
    if (runtime.extraWorkspaceIds) {
      try {
        for (const wsId of runtime.extraWorkspaceIds()) {
          if (wsId && wsId.trim()) extraSpaceIds.add(wsId.trim());
        }
      } catch { /* ignore */ }
    }
    if (ctx.workspaceId && ctx.workspaceId.trim()) {
      extraSpaceIds.add(ctx.workspaceId.trim());
    }
    for (const wsId of extraSpaceIds) {
      if (rejectedIds.has(wsId)) continue;
      const existing = byId.get(wsId);
      if (existing) {
        if (!existing.cwd && ctx.workspaceId === wsId && ctx.cwd) {
          existing.cwd = ctx.cwd;
          existing.cwdDesignKey = keyFromDirectory(ctx.cwd);
        }
        continue;
      }
      const archivedEntry = Object.values(file.entries).find(entry => entry.workspaceId === wsId && entry.state === "archived");
      if (archivedEntry && !input.includeArchived) continue;
      const wsCwd = ctx.workspaceId === wsId && ctx.cwd ? ctx.cwd : null;
      const taskIds = await unifiedSpaceTaskIds(runtime, linkIndex, wsId);
      byId.set(wsId, {
        workspaceId: wsId,
        title: resolveSpaceTitle(wsId, null, archivedEntry?.title, taskIds, Boolean(archivedEntry)),
        projectId: normalizeSpaceProjectId(linkIndex?.projectBySpace.get(wsId)),
        ...(wsCwd ? { cwd: wsCwd, cwdDesignKey: keyFromDirectory(wsCwd) } : {}),
        status: archivedEntry ? "archived" : "active",
        taskIds,
        designIds: linkIndex?.designsBySpace.get(wsId) ?? [],
      });
    }
    let rows = [...byId.values()];
    if (input.workspaceId) rows = rows.filter(r => r.workspaceId === input.workspaceId);
    if (input.projectId) {
      rows = input.projectId === "unassigned"
        ? rows.filter(r => !r.projectId || r.projectId === INBOX_PROJECT_ID)
        : rows.filter(r => r.projectId === input.projectId);
    }
    if (resolvedTaskIdFilter) rows = rows.filter(r => Array.isArray(r.taskIds) && r.taskIds.includes(resolvedTaskIdFilter));
    if (needle) rows = rows.filter(r => JSON.stringify(r).toLowerCase().includes(needle));
    return { entity: "spaces", total: rows.length, items: rows.slice(0, input.limit) };
  }

  if (input.entity === "designs" || input.entity === "reports") {
    let designs = await listEnrichedDesigns(runtime);
    if (!input.includeArchived) designs = designs.filter(d => !d.archived);
    if (input.projectId) {
      designs = input.projectId === "unassigned"
        ? designs.filter(d => !d.projectId)
        : designs.filter(d => d.projectId === input.projectId);
    }
    if (input.lifecycleState) designs = designs.filter(d => d.lifecycleState === input.lifecycleState);
    if (input.archetype) designs = designs.filter(d => d.archetype === input.archetype);
    if (resolvedTaskIdFilter) designs = designs.filter(d => d.taskIds.includes(resolvedTaskIdFilter!));
    if (input.workspaceId) designs = designs.filter(d => d.workspaceIds.includes(input.workspaceId!));
    if (input.unlinkedOnly) designs = designs.filter(d => d.taskIds.length === 0);
    if (needle) {
      designs = designs.filter(d => `${d.title} ${d.slug} ${d.designId} ${d.summary ?? ""} ${d.projectName ?? ""}`.toLowerCase().includes(needle));
    }
    if (input.entity === "reports") {
      const allReports: Array<Record<string, unknown>> = [];
      for (const d of designs) {
        const state = await readDesignState(d.directory).catch(() => null);
        for (const report of state?.reports ?? []) {
          allReports.push({ ...report, designId: d.designId, designTitle: d.title, projectId: d.projectId });
        }
      }
      return { entity: "reports", total: allReports.length, items: allReports.slice(0, input.limit) };
    }
    return { entity: "designs", total: designs.length, items: designs.slice(0, input.limit) };
  }

  if (input.entity === "prompts") {
    const file = await runtime.prompts.read({ includeDeleted: Boolean(input.includeTrash) });
    let rows = file.prompts.filter(item => (input.includeTrash ? item.deletedAt !== null : item.deletedAt === null));
    if (needle) {
      rows = rows.filter(item => `${item.title} ${item.body} ${(item.tags ?? []).join(" ")}`.toLowerCase().includes(needle));
    }
    rows.sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt.localeCompare(a.updatedAt));
    const projected = rows.slice(0, input.limit).map(item => ({
      id: item.id,
      kind: "prompt" as const,
      title: item.title,
      body: item.body,
      pinned: item.pinned,
      projectId: null,
      tags: item.tags ?? [],
      revision: item.revision,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
      deletedAt: item.deletedAt,
    }));
    return { entity: "prompts", total: rows.length, items: projected };
  }

  // tasks | ideas (unified WorkNode model: ideas are WorkNodes with status === "inbox", plus legacy kind === "idea")
  const isIdeasQuery = input.entity === "ideas";
  const [all, linkIndex] = await Promise.all([
    allItems(runtime),
    runtime.links.snapshotIndex().catch(() => null),
  ]);
  let rows = isIdeasQuery
    ? all.filter(isInboxIdeaNode)
    : all.filter(item => item.kind === "task");
  rows = rows.filter(item => (input.includeTrash ? item.deletedAt !== null : item.deletedAt === null));
  if (!isIdeasQuery) {
    if (input.status) rows = rows.filter(item => item.status === input.status);
    else if (!input.includeDone && !input.includeTrash) rows = rows.filter(item => item.status !== "done");
    if (input.workType) rows = rows.filter(item => (item.workType ?? "requirement") === input.workType);
  }
  if (input.projectId) {
    rows = input.projectId === "unassigned"
      ? rows.filter(item => (!item.poolId || item.poolId === INBOX_PROJECT_ID) && item.projectId === INBOX_PROJECT_ID)
      : rows.filter(item => (item.poolId ?? item.projectId) === input.projectId);
  }
  if (input.workspaceId && !isIdeasQuery) {
    const wsTasks = new Set(await unifiedSpaceTaskIds(runtime, linkIndex, input.workspaceId));
    rows = rows.filter(item => wsTasks.has(item.id));
  }
  if (needle) {
    rows = rows.filter(item => `${item.title} ${item.body} ${(item.tags ?? []).join(" ")}`.toLowerCase().includes(needle));
  }
  rows.sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt.localeCompare(a.updatedAt));
  const projected = rows.slice(0, input.limit).map(item => ({
    id: item.id,
    kind: item.kind,
    parentId: item.parentId ?? null,
    title: item.title,
    status: item.status,
    workType: item.kind === "task" ? (item.workType ?? "requirement") : undefined,
    priority: item.priority,
    pinned: item.pinned,
    projectId: (item.poolId && item.poolId !== INBOX_PROJECT_ID ? item.poolId : null)
      ?? (item.projectId === INBOX_PROJECT_ID ? null : item.projectId),
    repoId: item.repoId ?? null,
    due: item.due ?? null,
    tags: item.tags ?? [],
    revision: item.revision,
    ...(item.autoSummary ? { autoSummary: item.autoSummary } : {}),
    ...(item.snapshot ? { snapshot: item.snapshot } : {}),
    ...(item.lastActor ? { lastActor: item.lastActor } : {}),
    ...(item.kind === "task" ? { designIds: (linkIndex?.designsByTask.get(item.id) ?? []).map(d => d.designId) } : {}),
    updatedAt: item.updatedAt,
  }));
  return { entity: input.entity, total: rows.length, items: projected };
}

// ---- 3. pm_get ---------------------------------------------------------------------

export async function get(runtime: AdminRuntime, raw: PmGetInput, ctx: AdminContext = {}) {
  const input = pmGetInputSchema.parse(raw);
  const include = new Set(input.include ?? ["links", "manifest", "workflow", "comments", "reports"]);

  if (input.entity === "project") {
    const tax = await runtime.taxonomy.read().catch(() => ({ revision: 0, pools: [], filters: [] }));
    const pool = tax.pools.find(p => p.id === input.id);
    if (!pool) throw new AdminError("NOT_FOUND", `Project not found: ${input.id}`);
    const [tasks, designs] = await Promise.all([
      query(runtime, { entity: "tasks", projectId: pool.id, includeDone: false, limit: 100 }),
      query(runtime, { entity: "designs", projectId: pool.id, limit: 100 }),
    ]);
    return { project: pool, activeTasks: tasks.items, designs: designs.items };
  }

  if (input.entity === "space") {
    const [file, live, linkIndex, tax, items, enrichedDesigns] = await Promise.all([
      runtime.spaces.read().catch(() => ({ version: 1 as const, entries: {}, log: [] })),
      runtime.loadWorkspaces().catch(() => []),
      runtime.links.snapshotIndex().catch(() => null),
      runtime.taxonomy.read().catch(() => ({ revision: 0, pools: [], filters: [] })),
      allItems(runtime),
      listEnrichedDesigns(runtime).catch(() => [] as EnrichedDesignRecord[]),
    ]);
    const stored = Object.values(file.entries).find(e => e.workspaceId === input.id || e.key === input.id);
    const ws = live.find(w => w.workspaceId === input.id);
    if (ws?.status === "internal") {
      throw new AdminError("NOT_FOUND", `Space not found: ${input.id}`);
    }
    const workspaceId = ws?.workspaceId ?? stored?.workspaceId ?? input.id;
    const isCurrentCtxSpace = Boolean(ctx.workspaceId && (ctx.workspaceId === input.id || ctx.workspaceId === workspaceId));
    let isExtraKnownSpace = false;
    if (runtime.extraWorkspaceIds) {
      try {
        for (const id of runtime.extraWorkspaceIds()) {
          if (id === input.id || id === workspaceId) {
            isExtraKnownSpace = true;
            break;
          }
        }
      } catch { /* ignore */ }
    }
    const unifiedTaskIds = await unifiedSpaceTaskIds(runtime, linkIndex, workspaceId);
    const hasSpaceLinks = Boolean(
      unifiedTaskIds.length > 0
      || (linkIndex && (
        (linkIndex.designsBySpace.get(workspaceId)?.length ?? 0) > 0
        || linkIndex.projectBySpace.has(workspaceId)
      )),
    );
    if (!stored && !ws && !hasSpaceLinks && !isCurrentCtxSpace && !isExtraKnownSpace) {
      throw new AdminError("NOT_FOUND", `Space not found: ${input.id}`);
    }
    const effectiveCwd = (ws?.cwd || null) ?? (isCurrentCtxSpace ? (ctx.cwd ?? null) : null);
    const cwdDesignKey = effectiveCwd ? keyFromDirectory(effectiveCwd) : null;
    const designIds = new Set(linkIndex?.designsBySpace.get(workspaceId) ?? []);
    if (cwdDesignKey) {
      const legacy = await listDesigns({ root: designsRoot(runtime) }).catch(() => []);
      for (const d of legacy) if (d.key === cwdDesignKey) designIds.add(designRef(d.key, d.slug));
    }
    const taskIdSet = new Set(unifiedTaskIds);
    const spaceTasks = items.filter(item => item.deletedAt === null && item.kind === "task" && taskIdSet.has(item.id));
    for (const task of spaceTasks) {
      for (const d of linkIndex?.designsByTask.get(task.id) ?? []) designIds.add(d.designId);
    }
    const taskTreeNodes = flattenWorkTree(buildWorkTree(spaceTasks));
    const tasks = taskTreeNodes.map(node => ({
      id: node.item.id,
      parentId: node.item.parentId ?? null,
      depth: node.depth,
      title: node.item.title,
      status: node.item.status,
      workType: node.item.workType ?? "requirement",
      priority: node.item.priority,
      projectId: (node.item.poolId && node.item.poolId !== INBOX_PROJECT_ID ? node.item.poolId : null)
        ?? (node.item.projectId === INBOX_PROJECT_ID ? null : node.item.projectId),
      revision: node.item.revision,
      ...(node.item.autoSummary ? { autoSummary: node.item.autoSummary } : {}),
      ...(node.item.snapshot ? { snapshot: node.item.snapshot } : {}),
      ...(node.item.lastActor ? { lastActor: node.item.lastActor } : {}),
      rollup: node.rollup,
      designIds: (linkIndex?.designsByTask.get(node.item.id) ?? []).map(d => d.designId),
      updatedAt: node.item.updatedAt,
    }));
    const designs = enrichedDesigns
      .filter(d => !d.archived && designIds.has(d.designId))
      .map(d => ({
        designId: d.designId,
        key: d.key,
        slug: d.slug,
        title: d.title,
        archetype: d.archetype,
        lifecycleState: d.lifecycleState,
        activeBaseline: d.activeBaseline,
        workingVersion: d.workingVersion,
        openDecisions: d.openDecisions,
        openComments: d.openComments,
        taskIds: d.taskIds,
      }));
    const poolNames = new Map(tax.pools.map(p => [p.id, p.name]));
    const projectId = linkIndex?.projectBySpace.get(workspaceId) ?? stored?.poolId ?? stored?.projectId ?? null;
    const projectName = resolvePoolDisplayName(projectId, { lookup: poolNames, fallback: null });
    const state = ws?.status === "archived" ? "archived" : (stored?.state ?? ws?.status ?? "active");
    const titleCache = getDefaultWorkspaceTitleCache(runtime.env);
    const cachedTitle = await titleCache.get(workspaceId).catch(() => null);
    titleCache.remember(workspaceId, ws?.name, stored?.title);
    const title = resolveSpaceDisplayTitle({
      wsTitle: ws?.name,
      storedTitle: stored?.title,
      cachedTitle,
      taskTitles: spaceTasks.map(task => task.title),
      archived: state === "archived",
      formatMultiTask: (first, count) => t("boot.spaceMultiTaskTitle", { title: first, count }) || `${first} (+${count - 1})`,
      untitledFallback: t("boot.spaceUntitled"),
      archivedFallback: t("boot.spaceArchivedUntitled"),
    });
    const links = include.has("links")
      ? await runtime.links.list().then(edges => edges.filter(e => e.fromId === workspaceId || e.toId === workspaceId)).catch(() => [])
      : undefined;
    return {
      workspaceId,
      title,
      projectId,
      projectName,
      state,
      cwd: effectiveCwd,
      cwdDesignKey,
      taskIds: [...taskIdSet],
      tasks,
      designIds: [...designIds],
      designs,
      ...(links !== undefined ? { links } : {}),
    };
  }

  if (input.entity === "design") {
    const resolved = await resolveDesign(runtime, input.id, ctx);
    const wantDiff = include.has("diff") || input.diffFrom !== undefined || input.diffTo !== undefined;
    const [manifestRead, state, comments, tweaks, linkIndex, meta, revisions] = await Promise.all([
      canvasStore.readManifest(resolved.dir, resolved.slug, resolved.key, runtime.env),
      readDesignState(resolved.dir),
      readDesignComments(resolved.dir).catch(() => []),
      canvasStore.readTweakValues(resolved.dir, resolved.slug, resolved.key, runtime.env).catch(() => ({})),
      runtime.links.snapshotIndex().catch(() => null),
      readDesignMeta(runtime.env).catch((): Record<string, DesignMeta> => ({})),
      wantDiff ? listRevisionSnapshots(resolved.dir).catch(() => []) : Promise.resolve([]),
    ]);
    const manifest = manifestRead.manifest;
    const openComments = comments.filter(c => c.status !== "resolved");
    const entryMeta = meta[resolved.designId];
    const folderNoteId = /^note-(.+)$/.exec(resolved.key)?.[1];
    const linkedTasks = linkIndex?.tasksByDesign.get(resolved.designId) ?? [];
    const taskIds = [...new Set([...linkedTasks.map(t => t.taskId), ...(entryMeta?.noteId ? [entryMeta.noteId] : folderNoteId ? [folderNoteId] : [])])];
    const diff = wantDiff
      ? await computeDesignDiffForDir(resolved.dir, {
          activeBaseline: state.workflow.activeBaseline,
          availableBaselines: state.workflow.baselines.map(b => b.version),
          availableRevisions: revisions.map(r => r.id),
          ...(input.diffFrom !== undefined ? { diffFrom: input.diffFrom } : {}),
          ...(input.diffTo !== undefined ? { diffTo: input.diffTo } : {}),
          includeGateDelta: true,
        })
      : undefined;
    return {
      designId: resolved.designId,
      key: resolved.key,
      slug: resolved.slug,
      directory: resolved.dir,
      archetype: effectiveDesignArchetype(manifest),
      archived: Boolean(entryMeta?.archived),
      ...(include.has("manifest") ? { manifest } : {}),
      ...(include.has("workflow") ? { workflow: state.workflow } : {}),
      ...(include.has("comments") ? { comments: include.has("resolvedComments") ? comments : openComments } : {}),
      ...(include.has("reports") ? { reports: state.reports } : {}),
      ...(include.has("tweaks") ? { tweakValues: tweaks } : {}),
      ...(diff !== undefined ? { diff } : {}),
      ...(include.has("links") ? {
        links: {
          projectId: linkIndex?.projectByDesign.get(resolved.designId) ?? entryMeta?.poolId ?? null,
          taskIds,
          workspaceIds: linkIndex?.spacesByDesign.get(resolved.designId) ?? [],
        },
      } : {}),
    };
  }

  if (input.entity === "prompt") {
    const prompt = await resolvePromptId(runtime.prompts, input.id, { includeDeleted: false });
    return {
      ...prompt,
      kind: "prompt" as const,
      projectId: null,
      ...(include.has("links") ? { links: {} } : {}),
    };
  }

  // task | idea
  const { item } = await resolveTaskId(runtime.boards, input.id, { includeDeleted: true });
  const matchesEntity = input.entity === "task" ? item.kind === "task" : isInboxIdeaNode(item);
  if (!matchesEntity) throw new AdminError("NOT_FOUND", `${input.entity} not found: ${input.id}`);

  const [linkIndex, history, activeTasks] = await Promise.all([
    runtime.links.snapshotIndex().catch(() => null),
    include.has("history") ? runtime.boards.readHistory(item.projectId, item.id).catch(() => null) : Promise.resolve(null),
    input.entity === "task"
      ? allItems(runtime).then(all => all.filter(candidate => candidate.deletedAt === null && candidate.kind === "task"))
      : Promise.resolve([] as BoardItem[]),
  ]);

  const hierarchy = input.entity === "task"
    ? {
        ancestors: ancestorChain(activeTasks, item.id).map(a => ({
          id: a.id,
          parentId: a.parentId ?? null,
          title: a.title,
          status: a.status,
        })),
        children: activeTasks
          .filter(c => c.parentId === item.id)
          .map(c => ({
            id: c.id,
            parentId: c.parentId ?? null,
            title: c.title,
            status: c.status,
            workType: c.workType ?? "requirement",
            priority: c.priority,
            revision: c.revision,
            ...(c.autoSummary ? { autoSummary: c.autoSummary } : {}),
          })),
        rollup: indexWorkTreeRollups(activeTasks).get(item.id) ?? EMPTY_ROLLUP,
      }
    : undefined;

  return {
    ...item,
    parentId: item.parentId ?? null,
    ...(hierarchy ?? {}),
    ...(include.has("links") ? {
      links: input.entity === "task"
        ? {
          designIds: (linkIndex?.designsByTask.get(item.id) ?? []).map(d => d.designId),
          workspaceIds: linkIndex?.spacesByTask.get(item.id) ?? [],
          originIdeaIds: linkIndex?.originsByTarget.get(`task:${item.id}`) ?? [],
        }
        : {
          promotedTo: linkIndex?.targetsByIdea.get(item.id) ?? [],
          designIds: (linkIndex?.designsByTask.get(item.id) ?? []).map(d => d.designId),
        },
    } : {}),
    ...(history ? { history: history.versions } : {}),
  };
}
