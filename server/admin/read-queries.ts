import { lstat } from "node:fs/promises";
import path from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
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
import { designRef, parseDesignRef } from "../../shared/links";
import { INBOX_PROJECT_ID, type BoardItem, type BoardProject } from "../../shared/schema";
import { computeChecklistStats } from "../../shared/space-checklist-schema";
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
import { buildLinkIndex, type LinkStore } from "../links";
import { listExportRecords, readDesignComments, readDesignManifest, reportRoot } from "../report";
import type { SpaceChecklistStore } from "../space-checklist";
import type { SpaceStore } from "../space-store";
import type { WorkspaceStateBus } from "../state-bus";
import type { BoardStore } from "../store";
import type { TaxonomyStore } from "../taxonomy";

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
  paseo?: PluginHandlerContext["paseo"];
}

export interface TaskTransitionEvent {
  itemId: string;
  previousStatus: string;
  nextStatus: string;
  deleted?: boolean;
  restored?: boolean;
  paseo?: PluginHandlerContext["paseo"];
}

export interface AdminRuntime {
  readonly env: Record<string, string | undefined>;
  readonly boards: BoardStore;
  readonly taxonomy: TaxonomyStore;
  readonly links: LinkStore;
  readonly spaces: SpaceStore;
  readonly checklists: SpaceChecklistStore;
  readonly stateBus?: WorkspaceStateBus;
  readonly onTaskDone?: (itemId: string) => Promise<void>;
  readonly onTaskTransition?: (event: TaskTransitionEvent) => void;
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

export async function findItem(runtime: AdminRuntime, id: string): Promise<BoardItem | null> {
  const storeWithGetItem = runtime.boards as {
    getItem?: (itemId: string) => Promise<{ projectId: string; item: BoardItem } | null>;
  };
  if (typeof storeWithGetItem.getItem === "function") {
    const hit = await storeWithGetItem.getItem(id).catch(() => null);
    return hit?.item ?? null;
  }
  const items = await allItems(runtime);
  return items.find(item => item.id === id) ?? null;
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
      projectName: projectId ? (poolNames.get(projectId) ?? projectId) : null,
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

  const [items, tax, designs, linkFile, exportsList] = await Promise.all([
    allItems(runtime),
    runtime.taxonomy.read().catch(() => ({ revision: 0, pools: [], filters: [] })),
    listEnrichedDesigns(runtime),
    runtime.links.read().catch(() => ({ version: 1 as const, revision: 0, edges: [], updatedAt: "" })),
    include.has("shares") ? listExportRecords({ root: reportRoot(runtime.env) }).catch(() => []) : Promise.resolve([]),
  ]);
  const index = buildLinkIndex(linkFile);
  const activeItems = items.filter(item => item.deletedAt === null);
  const tasks = activeItems.filter(item => item.kind === "task");
  const ideas = activeItems.filter(item => item.kind === "idea");
  const prompts = activeItems.filter(item => item.kind === "prompt");
  const activeDesigns = designs.filter(d => !d.archived);

  const out: Record<string, unknown> = {
    scope: input.scope,
    timestamp: new Date(runtime.now()).toISOString(),
  };

  if (include.has("currentSpace")) {
    const cwdKey = ctx.cwd ? keyFromDirectory(ctx.cwd) : null;
    const spaceTaskIds = workspaceId ? (index.tasksBySpace.get(workspaceId) ?? []) : [];
    const spaceDesignIds = new Set(workspaceId ? (index.designsBySpace.get(workspaceId) ?? []) : []);
    const spaceDesigns = activeDesigns.filter(d =>
      spaceDesignIds.has(d.designId)
      || (cwdKey && d.key === cwdKey)
      || spaceTaskIds.some(tid => d.taskIds.includes(tid)),
    );
    const spaceTasks = tasks.filter(t => spaceTaskIds.includes(t.id));
    out.currentSpace = {
      workspaceId,
      cwdDesignKey: cwdKey,
      linkedTasks: spaceTasks.map(t => ({
        id: t.id,
        title: t.title,
        status: t.status,
        workType: t.workType ?? "requirement",
        projectId: t.poolId ?? t.projectId,
        revision: t.revision,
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
    out.ideas = ideas.slice(0, 20).map(i => ({ id: i.id, title: i.title, projectId: i.poolId ?? null, updatedAt: i.updatedAt }));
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

export async function query(runtime: AdminRuntime, raw: PmQueryInput) {
  const input = pmQueryInputSchema.parse(raw);
  const needle = input.query?.trim().toLowerCase() ?? "";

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
    if (input.taskId) {
      const taskId = input.taskId;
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
    const [file, live, linkIndex] = await Promise.all([
      runtime.spaces.read().catch(() => ({ version: 1 as const, entries: {}, log: [] })),
      runtime.loadWorkspaces().catch(() => []),
      runtime.links.snapshotIndex().catch(() => null),
    ]);
    const byId = new Map<string, Record<string, unknown>>();
    for (const entry of Object.values(file.entries)) {
      if (!input.includeArchived && entry.state === "archived") continue;
      byId.set(entry.workspaceId, {
        workspaceId: entry.workspaceId,
        key: entry.key,
        title: entry.title,
        projectId: linkIndex?.projectBySpace.get(entry.workspaceId) ?? entry.poolId ?? entry.projectId,
        state: entry.state,
        taskIds: linkIndex?.tasksBySpace.get(entry.workspaceId) ?? [],
        designIds: linkIndex?.designsBySpace.get(entry.workspaceId) ?? [],
        updatedAt: entry.updatedAt,
      });
    }
    for (const ws of live) {
      const existing = byId.get(ws.workspaceId);
      byId.set(ws.workspaceId, {
        ...(existing ?? {}),
        workspaceId: ws.workspaceId,
        title: existing?.title ?? ws.name ?? ws.workspaceId,
        projectId: linkIndex?.projectBySpace.get(ws.workspaceId) ?? existing?.projectId ?? ws.projectId ?? null,
        cwd: ws.cwd,
        cwdDesignKey: keyFromDirectory(ws.cwd),
        status: ws.status ?? "active",
        taskIds: linkIndex?.tasksBySpace.get(ws.workspaceId) ?? [],
        designIds: linkIndex?.designsBySpace.get(ws.workspaceId) ?? [],
      });
    }
    let rows = [...byId.values()];
    if (input.workspaceId) rows = rows.filter(r => r.workspaceId === input.workspaceId);
    if (input.taskId) rows = rows.filter(r => Array.isArray(r.taskIds) && r.taskIds.includes(input.taskId));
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
    if (input.taskId) designs = designs.filter(d => d.taskIds.includes(input.taskId!));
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

  // tasks | ideas | prompts
  const wantKind = input.entity === "tasks" ? "task" : input.entity === "ideas" ? "idea" : "prompt";
  const [all, linkIndex] = await Promise.all([
    allItems(runtime),
    runtime.links.snapshotIndex().catch(() => null),
  ]);
  let rows = all.filter(item => item.kind === wantKind);
  rows = rows.filter(item => (input.includeTrash ? item.deletedAt !== null : item.deletedAt === null));
  if (wantKind === "task") {
    if (input.status) rows = rows.filter(item => item.status === input.status);
    else if (!input.includeDone && !input.includeTrash) rows = rows.filter(item => item.status !== "done");
    if (input.workType) rows = rows.filter(item => (item.workType ?? "requirement") === input.workType);
  }
  if (input.projectId && wantKind !== "prompt") {
    rows = input.projectId === "unassigned"
      ? rows.filter(item => !item.poolId && item.projectId === INBOX_PROJECT_ID)
      : rows.filter(item => (item.poolId ?? item.projectId) === input.projectId);
  }
  if (input.workspaceId && wantKind === "task") {
    const wsTasks = new Set(linkIndex?.tasksBySpace.get(input.workspaceId) ?? []);
    rows = rows.filter(item => wsTasks.has(item.id));
  }
  if (needle) {
    rows = rows.filter(item => `${item.title} ${item.body} ${(item.tags ?? []).join(" ")}`.toLowerCase().includes(needle));
  }
  rows.sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt.localeCompare(a.updatedAt));
  const projected = rows.slice(0, input.limit).map(item => ({
    id: item.id,
    kind: item.kind,
    title: item.title,
    status: item.kind === "task" ? item.status : undefined,
    workType: item.kind === "task" ? (item.workType ?? "requirement") : undefined,
    priority: item.priority,
    pinned: item.pinned,
    projectId: item.kind === "prompt" ? null : (item.poolId ?? (item.projectId === INBOX_PROJECT_ID ? null : item.projectId)),
    repoId: item.repoId ?? null,
    due: item.due ?? null,
    tags: item.tags ?? [],
    revision: item.revision,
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
    const [file, live, linkIndex, initialChecklist] = await Promise.all([
      runtime.spaces.read().catch(() => ({ version: 1 as const, entries: {}, log: [] })),
      runtime.loadWorkspaces().catch(() => []),
      runtime.links.snapshotIndex().catch(() => null),
      runtime.checklists.read(input.id).catch(() => null),
    ]);
    const stored = Object.values(file.entries).find(e => e.workspaceId === input.id || e.key === input.id);
    const ws = live.find(w => w.workspaceId === input.id);
    const workspaceId = ws?.workspaceId ?? stored?.workspaceId ?? input.id;
    const checklistFile = workspaceId === input.id
      ? initialChecklist
      : await runtime.checklists.read(workspaceId).catch(() => null);
    const hasChecklistData = Boolean(
      checklistFile && (checklistFile.revision > 0 || checklistFile.items.length > 0 || checklistFile.summaryDigest),
    );
    const hasSpaceLinks = Boolean(
      linkIndex && (
        (linkIndex.tasksBySpace.get(workspaceId)?.length ?? 0) > 0
        || (linkIndex.designsBySpace.get(workspaceId)?.length ?? 0) > 0
        || linkIndex.projectBySpace.has(workspaceId)
      ),
    );
    if (!stored && !ws && !hasChecklistData && !hasSpaceLinks) {
      throw new AdminError("NOT_FOUND", `Space not found: ${input.id}`);
    }
    const cwdDesignKey = ws?.cwd ? keyFromDirectory(ws.cwd) : null;
    const designIds = new Set(linkIndex?.designsBySpace.get(workspaceId) ?? []);
    if (cwdDesignKey) {
      const legacy = await listDesigns({ root: designsRoot(runtime) }).catch(() => []);
      for (const d of legacy) if (d.key === cwdDesignKey) designIds.add(designRef(d.key, d.slug));
    }
    const checklistStats = checklistFile
      ? computeChecklistStats(checklistFile)
      : { open: 0, done: 0, suggested: 0, updatedAt: "1970-01-01T00:00:00.000Z" };
    return {
      workspaceId,
      title: stored?.title ?? ws?.name ?? workspaceId,
      projectId: linkIndex?.projectBySpace.get(workspaceId) ?? stored?.poolId ?? stored?.projectId ?? null,
      state: stored?.state ?? ws?.status ?? "active",
      cwd: ws?.cwd ?? null,
      cwdDesignKey,
      taskIds: linkIndex?.tasksBySpace.get(workspaceId) ?? [],
      designIds: [...designIds],
      checklistStats,
      summaryDigest: checklistFile?.summaryDigest ?? null,
      ...(include.has("checklist") ? { checklist: checklistFile?.items ?? [] } : {}),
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

  // task | idea | prompt
  const item = await findItem(runtime, input.id);
  if (!item || item.kind !== input.entity) throw new AdminError("NOT_FOUND", `${input.entity} not found: ${input.id}`);
  const [linkIndex, history] = await Promise.all([
    runtime.links.snapshotIndex().catch(() => null),
    include.has("history") ? runtime.boards.readHistory(item.projectId, item.id).catch(() => null) : Promise.resolve(null),
  ]);
  const { parentId: _deprecatedParentId, ...restItem } = item;
  return {
    ...restItem,
    ...(include.has("links") ? {
      links: item.kind === "task"
        ? {
          designIds: (linkIndex?.designsByTask.get(item.id) ?? []).map(d => d.designId),
          workspaceIds: linkIndex?.spacesByTask.get(item.id) ?? [],
          originIdeaIds: linkIndex?.originsByTarget.get(`task:${item.id}`) ?? [],
        }
        : item.kind === "idea"
          ? { promotedTo: linkIndex?.targetsByIdea.get(item.id) ?? [] }
          : {},
    } : {}),
    ...(history ? { history: history.versions } : {}),
  };
}
