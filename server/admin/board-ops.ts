import { createHash, randomUUID } from "node:crypto";
import {
  pmIdeaPromptInputSchema,
  pmLinkInputSchema,
  pmProjectInputSchema,
  pmTaskInputSchema,
  type PmIdeaPromptInput,
  type PmLinkInput,
  type PmProjectInput,
  type PmTaskInput,
} from "../../shared/admin-contract";
import { itemBelongsToPoolCanonical } from "../../shared/display-labels";
import { designRef, isValidLinkEndpoints, parseDesignRef } from "../../shared/links";
import {
  INBOX_PROJECT_ID,
  fieldsSchema,
  taskSnapshotSchema,
  type BoardItem,
  type LockableTaskField,
  type TaskSnapshot,
} from "../../shared/schema";
import { WORKSPACE_META_KEYS } from "../../shared/space-checklist-schema";
import {
  computeDemoteParent,
  computePromoteParent,
  defaultWorkNodeCompare,
  wouldCreateCycle,
} from "../../shared/tree";
import { ensureSpaceProject } from "../auto-project";
import { keyFromDirectory } from "../canvas/paths";
import {
  designLibraryRoot,
  listDesigns,
  readDesignMeta,
  REPORT_LIBRARY_KEY,
  updateDesignKeyMeta,
  updateDesignMeta,
  type DesignMeta,
} from "../design-library";
import type { LinkStore } from "../links";
import type { BoardStore } from "../store";
import { applyTaxonomyOperation } from "../taxonomy";
import { syncWorkspaceMetadataSafe } from "../workspace-sync";
import { createDesign } from "./design-ops";
import {
  AdminError,
  allItems,
  assertWritableActor,
  designsRoot,
  isFullUuid,
  isInboxIdeaNode,
  isShortUuidPrefix,
  resolveDesign,
  resolvePromptId,
  resolveTaskId,
  triggerTaskStatsSync,
  type AdminContext,
  type AdminRuntime,
  type TaskTransitionEvent,
} from "./read-queries";

export { resolvePromptId, resolveTaskId } from "./read-queries";

const MAX_BATCH_TASK_NODES = 30;
const MAX_BATCH_TASK_DEPTH = 5;
const MAX_BOARD_ITEMS = 4000;

function deriveChildRequestId(rootRequestId: string, childPath: string): string {
  const raw = `${rootRequestId}:c:${childPath}`;
  if (raw.length <= 160) return raw;
  return `c-${createHash("sha256").update(raw).digest("hex").slice(0, 32)}`;
}

function buildMergedSnapshot(
  existing: TaskSnapshot | null | undefined,
  incoming: TaskSnapshot | null | undefined,
  nowIso: string,
  defaultSource: "agent" | "user",
): TaskSnapshot | null | undefined {
  if (incoming === undefined) return undefined;
  if (incoming === null) return null;
  const merged: Record<string, unknown> = existing ? { ...existing } : {};
  for (const [key, value] of Object.entries(incoming)) {
    if (value !== undefined) merged[key] = value;
  }
  merged.updatedAt = incoming.updatedAt?.trim() ? incoming.updatedAt : nowIso;
  merged.source = incoming.source ?? defaultSource;
  return taskSnapshotSchema.parse(merged);
}

/** Measures raw nested children[] tree before Zod strips deeper levels, enforcing max 30 nodes and max depth 5. */
function assertRawChildrenBounds(rawChildren: unknown): void {
  if (!Array.isArray(rawChildren) || rawChildren.length === 0) return;
  let totalNodes = 1; // count root
  let maxDepth = 1;
  const walk = (nodes: unknown[], parentDepth: number) => {
    for (const node of nodes) {
      const depth = parentDepth + 1;
      totalNodes += 1;
      if (depth > maxDepth) maxDepth = depth;
      if (maxDepth > MAX_BATCH_TASK_DEPTH) {
        throw new AdminError(
          "VALIDATION_ERROR",
          `Task children[] tree exceeds maximum depth of ${MAX_BATCH_TASK_DEPTH}`,
        );
      }
      if (totalNodes > MAX_BATCH_TASK_NODES) {
        throw new AdminError(
          "VALIDATION_ERROR",
          `Task children[] tree exceeds maximum of ${MAX_BATCH_TASK_NODES} total nodes`,
        );
      }
      if (node && typeof node === "object" && Array.isArray((node as { children?: unknown }).children)) {
        walk((node as { children: unknown[] }).children, depth);
      }
    }
  };
  walk(rawChildren, 1);
}

/**
 * Keeps single-task designs' project ownership aligned when a task moves pools.
 * Multi-task designs shared across several tasks are left untouched.
 */
export async function syncSingleTaskDesignsToPool(
  links: LinkStore,
  taskId: string,
  nextPoolId: string | null,
  env: Record<string, string | undefined> = process.env,
): Promise<string[]> {
  const linkIndex = await links.snapshotIndex().catch(() => null);
  if (!linkIndex) return [];
  const updated: string[] = [];
  for (const link of linkIndex.designsByTask.get(taskId) ?? []) {
    const peerTasks = linkIndex.tasksByDesign.get(link.designId) ?? [];
    if (peerTasks.some(peer => peer.taskId !== taskId)) continue;
    const parsed = parseDesignRef(link.designId);
    if (!parsed) continue;
    await updateDesignMeta(parsed.key, parsed.slug, { poolId: nextPoolId }, env).catch(() => undefined);
    await links.setDesignProject(link.designId, nextPoolId).catch(() => undefined);
    updated.push(link.designId);
  }
  return updated;
}

export interface PoolDeletableCheckInput {
  poolId: string;
  boards: Pick<BoardStore, "readAll">;
  links: Pick<LinkStore, "snapshotIndex">;
  env?: Record<string, string | undefined>;
}

export interface PoolDeletableCheckResult {
  deletable: boolean;
  hasActiveTasks: boolean;
  hasActiveDesigns: boolean;
  activeTaskCount: number;
  activeDesignCount: number;
  affectedSpaces: string[];
}

function normalizeNullableId(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Unified pre-delete safety check shared by `AdminService.mutateProject` and `writeTaxonomyRpc`:
 * - Counts ONLY non-deleted, non-prompt, non-done tasks belonging to `poolId`
 *   (items explicitly moved out via `poolId: null` are excluded even when legacy `projectId === poolId`).
 * - Counts ONLY non-archived designs that physically exist on disk (archived or dangling `design_project`
 *   edges never lock an empty pool from deletion).
 * - Fail-closed: propagates storage/disk read errors from `boards.readAll()`, `links.snapshotIndex()`,
 *   and `listDesigns()` rather than silently returning empty arrays.
 */
export async function checkPoolDeletable(input: PoolDeletableCheckInput): Promise<PoolDeletableCheckResult> {
  const { poolId, boards, links, env = process.env } = input;
  const root = designLibraryRoot(env);
  const [snapshots, linkIndex, diskDesigns, designMeta] = await Promise.all([
    boards.readAll(),
    links.snapshotIndex(),
    listDesigns({ root }),
    readDesignMeta(env).catch((): Record<string, DesignMeta> => ({})),
  ]);

  let activeTaskCount = 0;
  for (const board of snapshots) {
    for (const item of board.items) {
      if (item.deletedAt !== null || item.kind === "prompt" || item.status === "done") continue;
      if (itemBelongsToPoolCanonical(item, poolId)) activeTaskCount += 1;
    }
  }

  const diskDesignRefs = new Set<string>();
  for (const entry of diskDesigns) {
    if (entry.key === REPORT_LIBRARY_KEY) continue;
    diskDesignRefs.add(designRef(entry.key, entry.slug));
  }

  const candidateDesignRefs = new Set<string>(linkIndex.designsByProject.get(poolId) ?? []);
  for (const entry of diskDesigns) {
    if (entry.key === REPORT_LIBRARY_KEY) continue;
    const ref = designRef(entry.key, entry.slug);
    if (linkIndex.projectByDesign.has(ref)) continue;
    const entryMeta = designMeta[ref];
    const folderPool = designMeta[entry.key]?.poolId;
    const effectivePool = entryMeta?.poolId !== undefined ? entryMeta.poolId : folderPool;
    if (effectivePool === poolId) candidateDesignRefs.add(ref);
  }

  let activeDesignCount = 0;
  for (const ref of candidateDesignRefs) {
    if (!diskDesignRefs.has(ref)) continue;
    if (designMeta[ref]?.archived) continue;
    activeDesignCount += 1;
  }

  const hasActiveTasks = activeTaskCount > 0;
  const hasActiveDesigns = activeDesignCount > 0;
  const affectedSpaces = [...(linkIndex.spacesByProject.get(poolId) ?? [])];
  return {
    deletable: !hasActiveTasks && !hasActiveDesigns,
    hasActiveTasks,
    hasActiveDesigns,
    activeTaskCount,
    activeDesignCount,
    affectedSpaces,
  };
}

export interface CleanupDeletedPoolDataInput {
  poolId: string;
  boards: Pick<BoardStore, "readAll" | "write">;
  links: Pick<LinkStore, "snapshotIndex" | "unlink">;
  env?: Record<string, string | undefined>;
}

export interface CleanupDeletedPoolDataResult {
  clearedTasks: number;
  clearedDesigns: number;
  affectedSpaces: string[];
}

/**
 * Cleans up residual references after a pool is deleted from `taxonomy.json`:
 * 1. Clears `poolId: null` on remaining non-deleted (`done`) tasks canonically belonging to `poolId`
 *    (covering legacy items where `poolId === undefined && projectId === poolId`). Soft-deleted items
 *    are left untouched to avoid any risk of resurrecting deleted tasks via multi-step restore/update/delete.
 * 2. Removes residual `design_project` and `space_project` edges and clears `poolId: null` in `design-meta.json`.
 */
export async function cleanupDeletedPoolData(
  input: CleanupDeletedPoolDataInput,
): Promise<CleanupDeletedPoolDataResult> {
  const { poolId, boards, links, env = process.env } = input;
  const [snapshots, linkIndex, designMeta] = await Promise.all([
    boards.readAll().catch(() => []),
    links.snapshotIndex().catch(() => null),
    readDesignMeta(env).catch((): Record<string, DesignMeta> => ({})),
  ]);

  let clearedTasks = 0;
  for (const board of snapshots) {
    for (const item of board.items) {
      if (item.kind === "prompt" || item.deletedAt !== null) continue;
      if (!itemBelongsToPoolCanonical(item, poolId)) continue;
      const written = await boards.write({
        projectId: board.projectId,
        requestId: `pool-del-clear-${randomUUID()}`,
        operation: {
          type: "update",
          id: item.id,
          expectedRevision: item.revision,
          fields: { poolId: null },
        },
      }).catch(() => null);
      if (written) clearedTasks += 1;
    }
  }

  const affectedSpaces = [...(linkIndex?.spacesByProject.get(poolId) ?? [])];
  const designRefsToClear = new Set<string>(linkIndex?.designsByProject.get(poolId) ?? []);
  const folderKeysToClear = new Set<string>();
  for (const [metaKey, entry] of Object.entries(designMeta)) {
    if (entry.poolId !== poolId) continue;
    if (metaKey.includes("/")) designRefsToClear.add(metaKey);
    else folderKeysToClear.add(metaKey);
  }

  await links.unlink({ relation: "design_project", toType: "project", toId: poolId }).catch(() => undefined);
  await links.unlink({ relation: "space_project", toType: "project", toId: poolId }).catch(() => undefined);

  let clearedDesigns = 0;
  for (const ref of designRefsToClear) {
    const parsed = parseDesignRef(ref);
    if (!parsed) continue;
    await updateDesignMeta(parsed.key, parsed.slug, { poolId: null }, env).catch(() => undefined);
    clearedDesigns += 1;
  }
  for (const folderKey of folderKeysToClear) {
    await updateDesignKeyMeta(folderKey, { poolId: null }, env).catch(() => undefined);
    clearedDesigns += 1;
  }

  return { clearedTasks, clearedDesigns, affectedSpaces };
}

function renderTemplateVars(template: string, vars: Record<string, string>): { rendered: string; missing: string[] } {
  const missing = new Set<string>();
  const rendered = template.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (match, rawKey: string) => {
    const key = rawKey.trim();
    if (Object.prototype.hasOwnProperty.call(vars, key)) return vars[key]!;
    missing.add(key);
    return match;
  });
  return { rendered, missing: [...missing] };
}

function notifyTaskTransition(runtime: AdminRuntime, event: TaskTransitionEvent): void {
  if (!runtime.onTaskTransition) return;
  try {
    runtime.onTaskTransition(event);
  } catch {
    // Lifecycle hooks must never fail an already-committed board write.
  }
}

// ---- 4. pm_project -----------------------------------------------------------------

export async function mutateProject(runtime: AdminRuntime, raw: PmProjectInput, ctx: AdminContext = {}) {
  assertWritableActor(ctx, "projects");
  const input = pmProjectInputSchema.parse(raw);

  if (input.action === "ensure_space") {
    const workspaceId = input.workspaceId ?? ctx.workspaceId ?? null;
    if (!workspaceId) {
      throw new AdminError("VALIDATION_ERROR", "ensure_space requires workspaceId (or an active Paseo Space)");
    }
    let wsRepoId: string | null = input.repoIds?.[0] ?? null;
    let wsName: string | null = null;
    let wsCwd: string | null = workspaceId === ctx.workspaceId ? (ctx.cwd ?? null) : null;
    if (!wsRepoId || !wsName || !wsCwd) {
      const live = await runtime.loadWorkspaces().catch(() => []);
      const hit = live.find(w => w.workspaceId === workspaceId && w.status !== "internal" && w.status !== "archived");
      if (hit) {
        wsRepoId ??= hit.projectId ?? null;
        wsName ??= hit.name ?? null;
        wsCwd ??= hit.cwd ?? null;
      }
    }
    const result = await ensureSpaceProject(
      {
        taxonomy: runtime.taxonomy,
        links: runtime.links,
        boards: runtime.boards,
        ...(runtime.launches ? { launches: runtime.launches } : {}),
        stateBus: runtime.stateBus,
        env: runtime.env,
      },
      {
        workspaceId,
        ...(input.poolId !== undefined ? { poolId: input.poolId } : {}),
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.color !== undefined ? { color: input.color } : {}),
        ...(wsRepoId ? { repoId: wsRepoId } : {}),
        ...(input.repoIds ? { repoIds: input.repoIds } : {}),
        ...(wsName ? { workspaceName: wsName } : {}),
        ...(wsCwd ? { cwd: wsCwd } : {}),
        confidence: input.confidence,
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
        migrateSpaceTasks: input.migrateSpaceTasks,
        agentId: ctx.agentId ?? null,
        emitCard: true,
        paseo: ctx.paseo,
      },
    );
    triggerTaskStatsSync(runtime, ctx, [workspaceId]);
    const latestTax = result.poolId ? await runtime.taxonomy.read().catch(() => null) : null;
    const targetPool = result.poolId ? latestTax?.pools.find(p => p.id === result.poolId) : undefined;
    return { ...result, project: targetPool ?? undefined };
  }

  const current = await runtime.taxonomy.read();
  if (input.action === "create") {
    let createdId = "";
    const next = await runtime.taxonomy.write(current.revision, value => {
      const afterCreate = applyTaxonomyOperation(value, { type: "pool.create", name: input.name, ...(input.color ? { color: input.color } : {}) });
      const created = afterCreate.pools.find(p => !value.pools.some(old => old.id === p.id)) ?? afterCreate.pools.at(-1)!;
      createdId = created.id;
      return input.repoIds?.length
        ? applyTaxonomyOperation(afterCreate, { type: "pool.update", id: created.id, repoIds: input.repoIds })
        : afterCreate;
    });
    const finalPool = next.pools.find(p => p.id === createdId) ?? next.pools.at(-1)!;
    runtime.stateBus?.emit("*", "board");
    return { project: finalPool, revision: next.revision };
  }
  if (input.action === "update") {
    if (!current.pools.some(p => p.id === input.id)) throw new AdminError("NOT_FOUND", `Project not found: ${input.id}`);
    const next = await runtime.taxonomy.write(current.revision, value =>
      applyTaxonomyOperation(value, {
        type: "pool.update",
        id: input.id,
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.color !== undefined ? { color: input.color } : {}),
        ...(input.repoIds !== undefined ? { repoIds: input.repoIds } : {}),
      }),
    );
    if (input.repoIds !== undefined && runtime.onPoolUpdated) {
      await runtime.onPoolUpdated(input.id, input.repoIds, ctx.paseo).catch(() => undefined);
    }
    runtime.stateBus?.emit("*", "board");
    return { project: next.pools.find(p => p.id === input.id), revision: next.revision };
  }
  // delete
  if (!current.pools.some(p => p.id === input.id)) throw new AdminError("NOT_FOUND", `Project not found: ${input.id}`);
  const check = await checkPoolDeletable({
    poolId: input.id,
    boards: runtime.boards,
    links: runtime.links,
    env: runtime.env,
  });
  if (!check.deletable) {
    throw new AdminError("PROJECT_IN_USE", `Project ${input.id} still has active tasks or linked designs`);
  }
  const next = await runtime.taxonomy.write(current.revision, value =>
    applyTaxonomyOperation(value, { type: "pool.delete", id: input.id }),
  );
  const cleanup = await cleanupDeletedPoolData({
    poolId: input.id,
    boards: runtime.boards,
    links: runtime.links,
    env: runtime.env,
  });
  const affectedSpaces = [...new Set([...check.affectedSpaces, ...cleanup.affectedSpaces])];
  if (ctx.paseo && affectedSpaces.length > 0) {
    for (const wsId of affectedSpaces) {
      void syncWorkspaceMetadataSafe(ctx.paseo, wsId, { [WORKSPACE_META_KEYS.POOL_ID]: null }).catch(() => undefined);
    }
  }
  if (runtime.onPoolDeleted) {
    await runtime.onPoolDeleted(input.id, ctx.paseo).catch(() => undefined);
  } else {
    await runtime.spaces.update(file => {
      for (const [key, entry] of Object.entries(file.entries)) {
        if (key === `pool:${input.id}` || entry.poolId === input.id) {
          delete file.entries[key];
        }
      }
    }).catch(() => undefined);
  }
  runtime.stateBus?.emit(affectedSpaces.length > 0 ? [...affectedSpaces, "*"] : "*", "link");
  if (cleanup.clearedTasks > 0) runtime.stateBus?.emit("*", "board");
  if (cleanup.clearedDesigns > 0) runtime.stateBus?.emit("*", "design");
  return { deleted: input.id, revision: next.revision };
}

// ---- 5. pm_task --------------------------------------------------------------------

export interface MutateTaskResult {
  task: BoardItem | undefined;
  replayed: boolean;
  linkedDesigns?: string[];
  createdChildren?: BoardItem[];
  previousParentId?: string | null;
  parentId?: string | null;
  changed?: boolean;
}

export async function mutateTask(runtime: AdminRuntime, raw: PmTaskInput, ctx: AdminContext = {}): Promise<MutateTaskResult> {
  if (raw && typeof raw === "object" && (raw as { action?: unknown }).action === "create") {
    assertRawChildrenBounds((raw as { children?: unknown }).children);
  }
  const input = pmTaskInputSchema.parse(raw);
  const requestId = input.requestId ?? `admin-${randomUUID()}`;
  const actor = ctx.agentId ? ("agent" as const) : ("user" as const);
  const nowIso = new Date(runtime.now()).toISOString();
  assertWritableActor(ctx, "project tasks");

  if (input.action === "create") {
    let parentTask: BoardItem | null = null;
    if (input.parentId) {
      const resolvedParent = await resolveTaskId(runtime.boards, input.parentId, { includeDeleted: false });
      if (resolvedParent.item.kind !== "task") {
        throw new AdminError("NOT_FOUND", `Parent task not found: ${input.parentId}`);
      }
      parentTask = resolvedParent.item;
    }

    let tax = await runtime.taxonomy.read().catch(() => null);
    let poolId: string | null = null;
    if (input.projectId !== undefined) {
      const normalized = normalizeNullableId(input.projectId);
      poolId = !normalized || normalized === "unassigned" ? null : normalized;
      if (poolId && tax && !tax.pools.some(p => p.id === poolId)) {
        throw new AdminError("VALIDATION_ERROR", `Unknown project/pool id: ${poolId}. Valid ids: ${tax.pools.map(p => p.id).join(", ")}`);
      }
    } else if (parentTask?.poolId) {
      poolId = parentTask.poolId;
    } else if (ctx.workspaceId) {
      poolId = await runtime.links.spaceProjectOf(ctx.workspaceId).catch(() => null);
      if (!poolId) {
        const live = await runtime.loadWorkspaces().catch(() => []);
        const hit = live.find(w => w.workspaceId === ctx.workspaceId && w.status !== "internal" && w.status !== "archived");
        const ensured = await ensureSpaceProject(
          {
            taxonomy: runtime.taxonomy,
            links: runtime.links,
            boards: runtime.boards,
            ...(runtime.launches ? { launches: runtime.launches } : {}),
            stateBus: runtime.stateBus,
            env: runtime.env,
          },
          {
            workspaceId: ctx.workspaceId,
            repoId: hit?.projectId ?? input.repoId ?? null,
            workspaceName: hit?.name ?? null,
            cwd: ctx.cwd ?? hit?.cwd ?? null,
            confidence: "high",
            migrateSpaceTasks: false,
            agentId: ctx.agentId ?? null,
            emitCard: Boolean(ctx.paseo),
            paseo: ctx.paseo,
          },
        ).catch(() => null);
        if (ensured?.poolId) {
          poolId = ensured.poolId;
          tax = await runtime.taxonomy.read().catch(() => tax);
        }
      }
    }

    let repoId = (input.repoId !== undefined ? normalizeNullableId(input.repoId) : null) ?? parentTask?.repoId ?? null;
    if (!repoId && poolId) {
      const pool = tax?.pools.find(p => p.id === poolId);
      repoId = pool?.repoIds[0] ?? null;
    }

    const rootSnapshot = buildMergedSnapshot(null, input.snapshot, nowIso, actor);
    const boardProjectId = parentTask ? parentTask.projectId : INBOX_PROJECT_ID;
    const fields = fieldsSchema.parse({
      kind: "task",
      title: input.title,
      body: input.body,
      status: input.status,
      priority: input.priority,
      pinned: input.pinned,
      due: input.due ?? null,
      tags: input.tags ?? [],
      parentId: parentTask ? parentTask.id : null,
      poolId,
      repoId,
      workType: input.workType,
      lastActor: actor,
      ...(input.autoSummary !== undefined ? { autoSummary: input.autoSummary } : {}),
      ...(input.origin ? { origin: input.origin } : {}),
      ...(rootSnapshot !== undefined ? { snapshot: rootSnapshot } : {}),
    });

    type ParsedChildNode = NonNullable<typeof input.children>[number] & { children?: ParsedChildNode[] };
    const countParsedNodes = (nodes: readonly ParsedChildNode[] | undefined): number => {
      if (!nodes?.length) return 0;
      let count = 0;
      for (const node of nodes) count += 1 + countParsedNodes(node.children);
      return count;
    };
    const totalNodes = 1 + countParsedNodes(input.children as readonly ParsedChildNode[] | undefined);
    const isReplayedRoot = typeof runtime.boards.hasReceipt === "function"
      ? await runtime.boards.hasReceipt(boardProjectId, requestId).catch(() => false)
      : false;
    if (!isReplayedRoot) {
      const currentBoard = await runtime.boards.read(boardProjectId);
      if (currentBoard.items.length + totalNodes > MAX_BOARD_ITEMS) {
        throw new AdminError(
          "VALIDATION_ERROR",
          `Board "${boardProjectId}" has ${currentBoard.items.length} items; creating ${totalNodes} task(s) would exceed the ${MAX_BOARD_ITEMS}-item board limit`,
        );
      }
    }

    // Pre-resolve every design ref across root + entire children[] tree so an invalid ref never leaves orphan tasks.
    const uniqueDesignRefs = new Set<string>(input.linkDesignIds ?? []);
    const collectChildDesignRefs = (nodes: readonly ParsedChildNode[] | undefined) => {
      if (!nodes?.length) return;
      for (const node of nodes) {
        for (const ref of node.linkDesignIds ?? []) uniqueDesignRefs.add(ref);
        collectChildDesignRefs(node.children);
      }
    };
    collectChildDesignRefs(input.children as readonly ParsedChildNode[] | undefined);
    const resolvedDesignMap = new Map<string, Awaited<ReturnType<typeof resolveDesign>>>();
    await Promise.all(
      [...uniqueDesignRefs].map(async arg => {
        resolvedDesignMap.set(arg, await resolveDesign(runtime, arg, ctx));
      }),
    );

    const written = await runtime.boards.write({
      projectId: boardProjectId,
      requestId,
      operation: { type: "create", fields },
    });
    const linkedDesigns: string[] = [];
    for (const arg of input.linkDesignIds ?? []) {
      const resolved = resolvedDesignMap.get(arg)!;
      await runtime.links.link({ relation: "design_task", fromType: "design", fromId: resolved.designId, toType: "task", toId: written.itemId, role: "primary" });
      await updateDesignMeta(resolved.key, resolved.slug, { noteId: written.itemId, ...(poolId ? { poolId } : {}) }, runtime.env).catch(() => undefined);
      linkedDesigns.push(resolved.designId);
    }

    const shouldBindSpace = Boolean(ctx.workspaceId) && (input.bindCurrentSpace ?? true);
    if (shouldBindSpace && ctx.workspaceId) {
      const indexBefore = await runtime.links.snapshotIndex().catch(() => null);
      const existingSpaceTaskIds = (indexBefore?.tasksBySpace.get(ctx.workspaceId) ?? []).filter(id => id !== written.itemId);
      // Prevent cross-task design contamination when a second task is created inside an already-bound Space.
      const shouldSyncDesigns = input.syncDesigns !== undefined ? input.syncDesigns : existingSpaceTaskIds.length === 0;
      if (shouldSyncDesigns) {
        const synced = await runtime.links.syncSpaceToTask(ctx.workspaceId, written.itemId);
        for (const id of synced.syncedDesignIds) if (!linkedDesigns.includes(id)) linkedDesigns.push(id);
      } else {
        await runtime.links.link({
          relation: "space_task",
          fromType: "space",
          fromId: ctx.workspaceId,
          toType: "task",
          toId: written.itemId,
        });
      }
    }

    const item = written.board.items.find(i => i.id === written.itemId)!;
    const createdChildren: BoardItem[] = [];
    const createSubtree = async (nodes: readonly ParsedChildNode[] | undefined, parentId: string, pathPrefix: string) => {
      if (!nodes?.length) return;
      for (let idx = 0; idx < nodes.length; idx += 1) {
        const child = nodes[idx]!;
        const childPath = pathPrefix ? `${pathPrefix}.${idx}` : `${idx}`;
        const childSnapshot = buildMergedSnapshot(null, child.snapshot, nowIso, actor);
        const childFields = fieldsSchema.parse({
          kind: "task",
          title: child.title,
          body: child.body,
          status: child.status,
          priority: child.priority,
          pinned: child.pinned,
          due: child.due ?? null,
          tags: child.tags ?? [],
          parentId,
          poolId,
          repoId,
          workType: child.workType,
          lastActor: actor,
          ...(child.autoSummary !== undefined ? { autoSummary: child.autoSummary } : {}),
          ...(input.origin ? { origin: input.origin } : {}),
          ...(childSnapshot !== undefined ? { snapshot: childSnapshot } : {}),
        });
        const childWritten = await runtime.boards.write({
          projectId: boardProjectId,
          requestId: deriveChildRequestId(requestId, childPath),
          operation: { type: "create", fields: childFields },
        });
        for (const arg of child.linkDesignIds ?? []) {
          const resolved = resolvedDesignMap.get(arg)!;
          await runtime.links.link({ relation: "design_task", fromType: "design", fromId: resolved.designId, toType: "task", toId: childWritten.itemId, role: "primary" });
          await updateDesignMeta(resolved.key, resolved.slug, { noteId: childWritten.itemId, ...(poolId ? { poolId } : {}) }, runtime.env).catch(() => undefined);
        }
        if (shouldBindSpace && ctx.workspaceId) {
          await runtime.links.link({
            relation: "space_task",
            fromType: "space",
            fromId: ctx.workspaceId,
            toType: "task",
            toId: childWritten.itemId,
          });
        }
        const createdChild = childWritten.board.items.find(i => i.id === childWritten.itemId)!;
        createdChildren.push(createdChild);
        await createSubtree(child.children, createdChild.id, childPath);
      }
    };
    if (input.children?.length) {
      await createSubtree(input.children as readonly ParsedChildNode[], item.id, "");
    }

    runtime.stateBus?.emit(ctx.workspaceId ? [ctx.workspaceId, "*"] : "*", "board");
    if (shouldBindSpace && ctx.workspaceId) {
      triggerTaskStatsSync(runtime, ctx, [ctx.workspaceId]);
    }
    return {
      task: item,
      replayed: written.replayed,
      linkedDesigns,
      ...(input.children !== undefined ? { createdChildren } : {}),
    };
  }

  const resolvedExisting = await resolveTaskId(runtime.boards, input.id, { includeDeleted: input.action === "restore" });
  const existing = resolvedExisting.item;
  if (existing.kind !== "task") throw new AdminError("NOT_FOUND", `Task not found: ${input.id}`);
  const expectedRevision = input.expectedRevision ?? existing.revision;
  if (input.expectedRevision !== undefined && input.expectedRevision !== existing.revision) {
    throw new AdminError("CONFLICT_REVISION", `Task ${existing.id} revision is ${existing.revision}, expected ${input.expectedRevision}`);
  }

  if (input.action === "delete" || input.action === "restore") {
    const written = await runtime.boards.write({
      projectId: existing.projectId,
      requestId,
      operation: { type: input.action, id: existing.id, expectedRevision },
    });
    const updatedTask = written.board.items.find(i => i.id === existing.id);
    const linkIndexAfter = await runtime.links.snapshotIndex().catch(() => null);
    const affectedSpaces = [...(linkIndexAfter?.spacesByTask.get(existing.id) ?? [])];
    if (ctx.workspaceId && !affectedSpaces.includes(ctx.workspaceId)) affectedSpaces.push(ctx.workspaceId);
    runtime.stateBus?.emit([...affectedSpaces, "*"], "board");
    triggerTaskStatsSync(runtime, ctx, affectedSpaces);
    if (!written.replayed && input.action === "delete" && existing.deletedAt === null && updatedTask?.deletedAt) {
      notifyTaskTransition(runtime, {
        itemId: existing.id,
        previousStatus: existing.status,
        nextStatus: updatedTask.status,
        deleted: true,
        ...(ctx.paseo ? { paseo: ctx.paseo } : {}),
      });
    } else if (!written.replayed && input.action === "restore" && existing.deletedAt !== null && updatedTask && updatedTask.deletedAt === null) {
      notifyTaskTransition(runtime, {
        itemId: existing.id,
        previousStatus: existing.status,
        nextStatus: updatedTask.status,
        restored: true,
        ...(ctx.paseo ? { paseo: ctx.paseo } : {}),
      });
    }
    return { task: updatedTask, replayed: written.replayed };
  }

  if (input.action === "reparent") {
    if (existing.deletedAt !== null) {
      throw new AdminError("NOT_FOUND", `Active task not found: ${input.id}`);
    }
    const [all, linkIndex] = await Promise.all([
      allItems(runtime),
      runtime.links.snapshotIndex().catch(() => null),
    ]);
    const activeTasks = all.filter(item => item.deletedAt === null && item.kind === "task");
    const previousParentId = existing.parentId ?? null;
    let nextParentId: string | null = previousParentId;

    if (input.mode === "set_parent") {
      let target: string | null = null;
      if (input.parentId) {
        const resolvedParent = await resolveTaskId(runtime.boards, input.parentId, { includeDeleted: false });
        if (resolvedParent.item.kind !== "task") {
          throw new AdminError("NOT_FOUND", `Parent task not found: ${input.parentId}`);
        }
        target = resolvedParent.item.id;
        if (wouldCreateCycle(activeTasks, existing.id, target)) {
          throw new AdminError("VALIDATION_ERROR", `Cannot reparent task ${existing.id} under ${target}: cycle detected`);
        }
      }
      nextParentId = target;
    } else if (input.mode === "promote") {
      const promoted = computePromoteParent(activeTasks, existing.id);
      if (promoted === undefined) {
        return { task: existing, previousParentId, parentId: previousParentId, changed: false, replayed: false };
      }
      nextParentId = promoted;
    } else {
      // mode === "demote"
      if (input.targetSiblingId) {
        const resolvedTarget = await resolveTaskId(runtime.boards, input.targetSiblingId, { includeDeleted: false });
        const target = resolvedTarget.item;
        if (target.kind !== "task") throw new AdminError("NOT_FOUND", `Target sibling task not found: ${input.targetSiblingId}`);
        if (target.id === existing.id || wouldCreateCycle(activeTasks, existing.id, target.id)) {
          throw new AdminError("VALIDATION_ERROR", `Cannot demote task ${existing.id} under ${target.id}: cycle or self-reference`);
        }
        nextParentId = target.id;
      } else {
        const taskSpaces = linkIndex?.spacesByTask.get(existing.id) ?? [];
        const scopeSpaceId = ctx.workspaceId && taskSpaces.includes(ctx.workspaceId)
          ? ctx.workspaceId
          : (taskSpaces[0] ?? null);
        const scopedTasks = scopeSpaceId
          ? (() => {
              const wsSet = new Set(linkIndex?.tasksBySpace.get(scopeSpaceId) ?? []);
              return activeTasks.filter(item => wsSet.has(item.id));
            })()
          : activeTasks.filter(item => (item.poolId ?? null) === (existing.poolId ?? null));
        const orderedSiblingIds = [...scopedTasks]
          .filter(item => (item.parentId ?? null) === previousParentId)
          .sort(defaultWorkNodeCompare)
          .map(item => item.id);
        const demoted = computeDemoteParent(activeTasks, existing.id, { orderedSiblingIds });
        if (!demoted) {
          return { task: existing, previousParentId, parentId: previousParentId, changed: false, replayed: false };
        }
        nextParentId = demoted;
      }
    }

    if (nextParentId === previousParentId) {
      return { task: existing, previousParentId, parentId: nextParentId, changed: false, replayed: false };
    }

    const written = await runtime.boards.write({
      projectId: existing.projectId,
      requestId,
      operation: {
        type: "update",
        id: existing.id,
        expectedRevision,
        fields: fieldsSchema.partial().parse({ parentId: nextParentId, lastActor: actor }),
      },
    });
    const updatedTask = written.board.items.find(i => i.id === existing.id);
    const affectedSpaces = [...(linkIndex?.spacesByTask.get(existing.id) ?? [])];
    if (ctx.workspaceId && !affectedSpaces.includes(ctx.workspaceId)) affectedSpaces.push(ctx.workspaceId);
    runtime.stateBus?.emit([...affectedSpaces, "*"], "board");
    triggerTaskStatsSync(runtime, ctx, affectedSpaces);
    return { task: updatedTask, previousParentId, parentId: nextParentId, changed: true, replayed: written.replayed };
  }

  const patch: Record<string, unknown> = {};
  const locked = new Set<LockableTaskField>(existing.lockedFields ?? []);
  if (input.action === "transition") {
    if (input.status !== existing.status && locked.has("status") && !input.force) {
      throw new AdminError("FORBIDDEN_AGENT_ACTION", "Task field 'status' was explicitly locked by the user; pass force=true only on explicit user instruction");
    }
    patch.status = input.status;
    patch.lastAutoTransition = null;
    if (input.autoSummary !== undefined) patch.autoSummary = input.autoSummary;
    if (input.snapshot !== undefined) {
      patch.snapshot = buildMergedSnapshot(existing.snapshot, input.snapshot, nowIso, actor);
    }
    patch.lastActor = actor;
  } else {
    const checkLock = (field: LockableTaskField, changed: boolean) => {
      if (changed && locked.has(field) && !input.force) {
        throw new AdminError("FORBIDDEN_AGENT_ACTION", `Task field '${field}' was explicitly locked by the user; pass force=true only on explicit user instruction`);
      }
    };
    if (input.title !== undefined) { checkLock("title", input.title !== existing.title); patch.title = input.title; }
    if (input.body !== undefined) patch.body = input.body;
    if (input.parentId !== undefined) {
      let nextParent: string | null = null;
      if (input.parentId !== null) {
        const resolvedParent = await resolveTaskId(runtime.boards, input.parentId, { includeDeleted: false });
        if (resolvedParent.item.kind !== "task") {
          throw new AdminError("NOT_FOUND", `Parent task not found: ${input.parentId}`);
        }
        nextParent = resolvedParent.item.id;
        const activeTasks = (await allItems(runtime)).filter(item => item.deletedAt === null && item.kind === "task");
        if (wouldCreateCycle(activeTasks, existing.id, nextParent)) {
          throw new AdminError("VALIDATION_ERROR", `Cannot set parentId=${nextParent} on task ${existing.id}: cycle detected`);
        }
      }
      patch.parentId = nextParent;
    }
    if (input.projectId !== undefined) {
      const normalized = normalizeNullableId(input.projectId);
      const nextPoolId = !normalized || normalized === "unassigned" ? null : normalized;
      checkLock("poolId", nextPoolId !== (existing.poolId ?? null));
      const tax = await runtime.taxonomy.read().catch(() => null);
      if (nextPoolId && tax && !tax.pools.some(p => p.id === nextPoolId)) {
        throw new AdminError("VALIDATION_ERROR", `Unknown project/pool id: ${nextPoolId}`);
      }
      patch.poolId = nextPoolId;
      if (input.repoId === undefined && nextPoolId && tax) {
        const nextPool = tax.pools.find(p => p.id === nextPoolId);
        if (nextPool && (!existing.repoId || !nextPool.repoIds.includes(existing.repoId))) {
          patch.repoId = nextPool.repoIds[0] ?? null;
        }
      }
    }
    if (input.repoId !== undefined) {
      const nextRepoId = normalizeNullableId(input.repoId);
      checkLock("repoId", nextRepoId !== (existing.repoId ?? null));
      patch.repoId = nextRepoId;
    }
    if (input.status !== undefined) {
      checkLock("status", input.status !== existing.status);
      patch.status = input.status;
      patch.lastAutoTransition = null;
    }
    if (input.workType !== undefined) { checkLock("workType", input.workType !== existing.workType); patch.workType = input.workType; }
    if (input.priority !== undefined) { checkLock("priority", input.priority !== existing.priority); patch.priority = input.priority; }
    if (input.pinned !== undefined) patch.pinned = input.pinned;
    if (input.due !== undefined) patch.due = input.due;
    if (input.tags !== undefined) patch.tags = input.tags;
    if (input.autoSummary !== undefined) patch.autoSummary = input.autoSummary;
    if (input.snapshot !== undefined) {
      patch.snapshot = buildMergedSnapshot(existing.snapshot, input.snapshot, nowIso, actor);
    }
    if (Object.keys(patch).length > 0) patch.lastActor = actor;
  }

  const written = await runtime.boards.write(
    {
      projectId: existing.projectId,
      requestId,
      operation: { type: "update", id: existing.id, expectedRevision, fields: fieldsSchema.partial().parse(patch) },
    },
    { clearAutoTransitionOnStatus: true },
  );
  const updatedTask = written.board.items.find(i => i.id === existing.id);
  // Keep single-task designs' project ownership aligned when a task moves pools.
  if (patch.poolId !== undefined && patch.poolId !== existing.poolId) {
    await syncSingleTaskDesignsToPool(runtime.links, existing.id, patch.poolId as string | null, runtime.env);
  }
  const linkIndexAfter = await runtime.links.snapshotIndex().catch(() => null);
  const affectedSpaces = [...(linkIndexAfter?.spacesByTask.get(existing.id) ?? [])];
  if (ctx.workspaceId && !affectedSpaces.includes(ctx.workspaceId)) affectedSpaces.push(ctx.workspaceId);
  runtime.stateBus?.emit([...affectedSpaces, "*"], "board");
  triggerTaskStatsSync(runtime, ctx, affectedSpaces);
  if (updatedTask && !written.replayed && existing.status !== updatedTask.status) {
    if (updatedTask.status === "done" && (!ctx.paseo || !runtime.onTaskTransition)) {
      await runtime.onTaskDone?.(existing.id).catch(() => undefined);
    }
    notifyTaskTransition(runtime, {
      itemId: existing.id,
      previousStatus: existing.status,
      nextStatus: updatedTask.status,
      ...(ctx.paseo ? { paseo: ctx.paseo } : {}),
    });
  }
  return { task: updatedTask, replayed: written.replayed };
}

// ---- 6. pm_idea_prompt -------------------------------------------------------------

export async function mutateIdeaPrompt(runtime: AdminRuntime, raw: PmIdeaPromptInput, ctx: AdminContext = {}) {
  assertWritableActor(ctx, "ideas and prompts");
  const input = pmIdeaPromptInputSchema.parse(raw);
  const actor = ctx.agentId ? ("agent" as const) : ("user" as const);

  if (input.action === "idea_create") {
    const requestId = input.requestId ?? `admin-${randomUUID()}`;
    const fields = fieldsSchema.parse({
      kind: "task",
      title: input.title,
      body: input.body,
      status: "inbox",
      priority: input.priority,
      pinned: input.pinned,
      tags: input.tags ?? [],
      parentId: null,
      poolId: (() => {
        const normalized = normalizeNullableId(input.projectId);
        return !normalized || normalized === "unassigned" ? null : normalized;
      })(),
      lastActor: actor,
    });
    const written = await runtime.boards.write({ projectId: INBOX_PROJECT_ID, requestId, operation: { type: "create", fields } });
    runtime.stateBus?.emit("*", "board");
    return { idea: written.board.items.find(i => i.id === written.itemId), replayed: written.replayed };
  }

  if (input.action === "idea_archive") {
    const { item: idea } = await resolveTaskId(runtime.boards, input.id, { includeDeleted: false });
    if (!isInboxIdeaNode(idea)) throw new AdminError("NOT_FOUND", `Idea not found: ${input.id}`);
    const written = await runtime.boards.write({
      projectId: idea.projectId,
      requestId: input.requestId ?? `admin-${randomUUID()}`,
      operation: { type: "delete", id: idea.id, expectedRevision: idea.revision },
    });
    runtime.stateBus?.emit("*", "board");
    return { archived: idea.id, replayed: written.replayed };
  }

  if (input.action === "idea_to_task") {
    const { item: idea } = await resolveTaskId(runtime.boards, input.id, { includeDeleted: false });
    if (!isInboxIdeaNode(idea)) {
      throw new AdminError("NOT_FOUND", `Active idea not found: ${input.id}`);
    }
    const normalizedTarget = input.projectId !== undefined ? normalizeNullableId(input.projectId) : undefined;
    const targetProjectId = normalizedTarget !== undefined
      ? (!normalizedTarget || normalizedTarget === "unassigned" ? null : normalizedTarget)
      : (idea.poolId ?? null);

    if (!input.keepIdea) {
      // Unified Notion WorkNode model: in-place transition inbox -> todo preserving the exact same UUID.
      const tax = await runtime.taxonomy.read().catch(() => null);
      if (targetProjectId && tax && !tax.pools.some(p => p.id === targetProjectId)) {
        throw new AdminError("VALIDATION_ERROR", `Unknown project/pool id: ${targetProjectId}`);
      }
      const nextPool = targetProjectId ? tax?.pools.find(p => p.id === targetProjectId) : undefined;
      const nextRepoId = nextPool
        ? (idea.repoId && nextPool.repoIds.includes(idea.repoId) ? idea.repoId : (nextPool.repoIds[0] ?? null))
        : (idea.repoId ?? null);
      const written = await runtime.boards.write({
        projectId: idea.projectId,
        requestId: input.requestId ?? `admin-${randomUUID()}`,
        operation: {
          type: "update",
          id: idea.id,
          expectedRevision: idea.revision,
          fields: fieldsSchema.partial().parse({
            kind: "task",
            status: "todo",
            workType: input.workType,
            poolId: targetProjectId,
            repoId: nextRepoId,
            lastActor: actor,
          }),
        },
      });
      const updatedTask = written.board.items.find(i => i.id === idea.id)!;
      const linkIndexAfter = await runtime.links.snapshotIndex().catch(() => null);
      const affectedSpaces = [...(linkIndexAfter?.spacesByTask.get(idea.id) ?? [])];
      if (ctx.workspaceId && !affectedSpaces.includes(ctx.workspaceId)) affectedSpaces.push(ctx.workspaceId);
      runtime.stateBus?.emit([...affectedSpaces, "*"], "board");
      triggerTaskStatsSync(runtime, ctx, affectedSpaces);
      return { sourceIdeaId: idea.id, task: updatedTask, inPlace: true, replayed: written.replayed };
    }

    // Only duplicate when caller explicitly requests keepIdea=true.
    const created = await mutateTask(runtime, {
      action: "create",
      title: idea.title,
      body: idea.body,
      projectId: targetProjectId,
      workType: input.workType,
      priority: idea.priority,
      tags: idea.tags,
      bindCurrentSpace: false,
      requestId: input.requestId,
    }, ctx);
    const createdTask = created.task!;
    await runtime.links.link({ relation: "idea_origin", fromType: "idea", fromId: idea.id, toType: "task", toId: createdTask.id });
    return { sourceIdeaId: idea.id, task: createdTask, inPlace: false, linkCreated: "idea_origin", replayed: created.replayed };
  }

  if (input.action === "idea_to_design") {
    const { item: idea } = await resolveTaskId(runtime.boards, input.id, { includeDeleted: false });
    if (!isInboxIdeaNode(idea)) {
      throw new AdminError("NOT_FOUND", `Active idea not found: ${input.id}`);
    }
    const slug = input.slug ?? `idea-${idea.id.slice(0, 8)}`;
    const created = await createDesign(runtime, {
      slug,
      title: idea.title,
      archetype: input.archetype,
      description: idea.body.slice(0, 3900) || undefined,
      projectId: input.projectId ?? idea.poolId ?? null,
      taskIds: input.keepIdea && idea.kind === "task" ? [idea.id] : [],
      bindCurrentSpace: input.bindCurrentSpace,
      artboards: [{ id: "overview", title: idea.title, width: 1440, layout: input.archetype === "diagram" ? "diagram" : "flow" }],
    }, ctx);
    await runtime.links.link({ relation: "idea_origin", fromType: "idea", fromId: idea.id, toType: "design", toId: created.designId });
    if (!input.keepIdea) {
      await runtime.boards.write({
        projectId: idea.projectId,
        requestId: `promote-design-${idea.id}`,
        operation: { type: "delete", id: idea.id, expectedRevision: idea.revision },
      }).catch(() => undefined);
    }
    runtime.stateBus?.emit(ctx.workspaceId ? [ctx.workspaceId, "*"] : "*", "design");
    return { sourceIdeaId: idea.id, design: created, linkCreated: "idea_origin" };
  }

  if (input.action === "prompt_create") {
    const written = await runtime.prompts.write({
      ...(input.requestId ? { requestId: input.requestId } : {}),
      operation: {
        type: "create",
        fields: {
          title: input.title,
          body: input.body,
          tags: input.tags ?? [],
          pinned: input.pinned,
        },
      },
    });
    const prompt = written.file.prompts.find(p => p.id === written.promptId);
    runtime.stateBus?.emit("*", "board");
    return { prompt, replayed: written.replayed };
  }

  const prompt = await resolvePromptId(runtime.prompts, input.id, { includeDeleted: false });

  if (input.action === "prompt_render") {
    const template = prompt.body || prompt.title;
    const { rendered, missing } = renderTemplateVars(template, input.vars);
    return { id: prompt.id, title: prompt.title, rendered, missingVariables: missing };
  }

  if (input.action === "prompt_delete") {
    const written = await runtime.prompts.write({
      ...(input.requestId ? { requestId: input.requestId } : {}),
      operation: { type: "delete", id: prompt.id, expectedRevision: prompt.revision },
    });
    runtime.stateBus?.emit("*", "board");
    return { deleted: prompt.id, replayed: written.replayed };
  }

  const patch: { title?: string; body?: string; tags?: string[]; pinned?: boolean } = {};
  if (input.title !== undefined) patch.title = input.title;
  if (input.body !== undefined) patch.body = input.body;
  if (input.tags !== undefined) patch.tags = input.tags;
  if (input.pinned !== undefined) patch.pinned = input.pinned;
  const written = await runtime.prompts.write({
    ...(input.requestId ? { requestId: input.requestId } : {}),
    operation: { type: "update", id: prompt.id, expectedRevision: prompt.revision, fields: patch },
  });
  runtime.stateBus?.emit("*", "board");
  return { prompt: written.file.prompts.find(p => p.id === prompt.id), replayed: written.replayed };
}

// ---- 7. pm_link --------------------------------------------------------------------

export async function mutateLink(runtime: AdminRuntime, raw: PmLinkInput, ctx: AdminContext = {}) {
  const input = pmLinkInputSchema.parse(raw);
  if (input.action !== "list") assertWritableActor(ctx, "project links");
  if (input.action === "list") {
    const edges = await runtime.links.list({
      ...(input.relation ? { relation: input.relation } : {}),
      ...(input.fromType ? { fromType: input.fromType } : {}),
      ...(input.fromId ? { fromId: input.fromId } : {}),
      ...(input.toType ? { toType: input.toType } : {}),
      ...(input.toId ? { toId: input.toId } : {}),
    });
    return { total: edges.length, edges };
  }

  if (input.action === "sync_space_to_task") {
    const { item: task } = await resolveTaskId(runtime.boards, input.taskId, { includeDeleted: false });
    if (task.kind !== "task") {
      throw new AdminError("NOT_FOUND", `Task not found: ${input.taskId}`);
    }
    const extraDesignRefs: string[] = [];
    const workspaces = await runtime.loadWorkspaces().catch(() => []);
    const ws = workspaces.find(w => w.workspaceId === input.workspaceId && w.status !== "internal");
    const cwd = ws?.cwd ?? (ctx.workspaceId === input.workspaceId ? ctx.cwd : null);
    if (cwd) {
      const wsKey = keyFromDirectory(cwd);
      const legacy = await listDesigns({ root: designsRoot(runtime) }).catch(() => []);
      for (const entry of legacy) if (entry.key === wsKey) extraDesignRefs.push(designRef(entry.key, entry.slug));
    }
    const synced = await runtime.links.syncSpaceToTask(input.workspaceId, task.id, { extraDesignRefs, role: input.role });
    for (const ref of synced.syncedDesignIds) {
      const parsed = parseDesignRef(ref);
      if (parsed) {
        await updateDesignMeta(parsed.key, parsed.slug, { noteId: task.id, ...(task.poolId ? { poolId: task.poolId } : {}) }, runtime.env).catch(() => undefined);
      }
    }
    runtime.stateBus?.emit([input.workspaceId, "*"], "link");
    triggerTaskStatsSync(runtime, ctx, [input.workspaceId]);
    return { workspaceId: input.workspaceId, taskId: task.id, ...synced };
  }

  if (input.action === "link") {
    let fromId = input.fromId;
    let toId = input.toId;
    if (!isValidLinkEndpoints(input.relation, input.fromType, input.toType)) {
      throw new AdminError("VALIDATION_ERROR", `Invalid link endpoints for ${input.relation}: ${input.fromType} -> ${input.toType}`);
    }
    if (input.fromType === "task" || input.fromType === "idea") {
      if (isShortUuidPrefix(fromId)) {
        fromId = (await resolveTaskId(runtime.boards, fromId, { includeDeleted: false })).item.id;
      } else if (isFullUuid(fromId)) {
        fromId = fromId.trim().toLowerCase();
      }
    }
    if (input.toType === "task" || input.toType === "idea") {
      if (isShortUuidPrefix(toId)) {
        toId = (await resolveTaskId(runtime.boards, toId, { includeDeleted: false })).item.id;
      } else if (isFullUuid(toId)) {
        toId = toId.trim().toLowerCase();
      }
    }
    if (input.relation === "space_project") {
      const existingEdges = await runtime.links.list({ relation: "space_project", fromType: "space", fromId });
      const alreadyLinked = existingEdges.some(edge => edge.toId === toId);
      await runtime.links.setSpaceProject(fromId, toId);
      if (ctx.paseo) {
        void syncWorkspaceMetadataSafe(ctx.paseo, fromId, {
          [WORKSPACE_META_KEYS.POOL_ID]: toId,
        }).catch(() => undefined);
      }
      runtime.stateBus?.emit([fromId, "*"], "link");
      triggerTaskStatsSync(runtime, ctx, [fromId]);
      const [edge] = await runtime.links.list({ relation: "space_project", fromType: "space", fromId, toType: "project", toId });
      return { edge, created: !alreadyLinked };
    }
    if (input.fromType === "design") fromId = (await resolveDesign(runtime, fromId, ctx)).designId;
    if (input.toType === "design") toId = (await resolveDesign(runtime, toId, ctx)).designId;
    const result = await runtime.links.link({
      relation: input.relation,
      fromType: input.fromType,
      fromId,
      toType: input.toType,
      toId,
      ...(input.role ? { role: input.role } : {}),
    });
    // Keep design-meta.json aligned for legacy readers.
    if (input.relation === "design_project" || input.relation === "design_task") {
      const parsed = parseDesignRef(fromId);
      if (parsed) {
        await updateDesignMeta(
          parsed.key,
          parsed.slug,
          input.relation === "design_project" ? { poolId: toId } : { noteId: toId },
          runtime.env,
        ).catch(() => undefined);
      }
    }
    const touchedSpaces: string[] = [];
    if (input.fromType === "space") touchedSpaces.push(fromId);
    else if (input.toType === "space") touchedSpaces.push(toId);
    else if (ctx.workspaceId) touchedSpaces.push(ctx.workspaceId);
    if (touchedSpaces.length) runtime.stateBus?.emit([...touchedSpaces, "*"], "link");
    else runtime.stateBus?.emitAll("link");
    triggerTaskStatsSync(runtime, ctx, touchedSpaces);
    return result;
  }

  // unlink
  let fromId = input.fromId;
  let toId = input.toId;
  const fromIsTaskOrIdea = input.fromType === "task" || input.fromType === "idea" || (!input.fromType && input.relation === "idea_origin");
  const toIsTaskOrIdea = input.toType === "task" || input.toType === "idea" || (!input.toType && (input.relation === "design_task" || input.relation === "space_task"));
  if (fromIsTaskOrIdea && fromId) {
    if (isFullUuid(fromId)) {
      fromId = fromId.trim().toLowerCase();
    } else if (isShortUuidPrefix(fromId)) {
      fromId = (await resolveTaskId(runtime.boards, fromId, { includeDeleted: true }).catch(err => {
        if (err instanceof AdminError && err.code === "VALIDATION_ERROR") throw err;
        return { item: { id: fromId! } };
      })).item.id;
    }
  }
  if (toIsTaskOrIdea && toId) {
    if (isFullUuid(toId)) {
      toId = toId.trim().toLowerCase();
    } else if (isShortUuidPrefix(toId)) {
      toId = (await resolveTaskId(runtime.boards, toId, { includeDeleted: true }).catch(err => {
        if (err instanceof AdminError && err.code === "VALIDATION_ERROR") throw err;
        return { item: { id: toId! } };
      })).item.id;
    }
  }
  if (input.fromType === "design" && fromId) fromId = (await resolveDesign(runtime, fromId, ctx).catch(() => ({ designId: fromId! }))).designId;
  if (input.toType === "design" && toId) toId = (await resolveDesign(runtime, toId, ctx).catch(() => ({ designId: toId! }))).designId;
  const removed = await runtime.links.unlink({
    ...(input.relation ? { relation: input.relation } : {}),
    ...(input.fromType ? { fromType: input.fromType } : {}),
    ...(fromId ? { fromId } : {}),
    ...(input.toType ? { toType: input.toType } : {}),
    ...(toId ? { toId } : {}),
  });
  const touchedDesigns = new Set<string>();
  const touchedSpaces = new Set<string>(["*"]);
  const unlinkedSpaceProjects = new Set<string>();
  if (ctx.workspaceId) touchedSpaces.add(ctx.workspaceId);
  for (const edge of removed.removedEdges) {
    if (edge.fromType === "space") touchedSpaces.add(edge.fromId);
    if (edge.toType === "space") touchedSpaces.add(edge.toId);
    if (edge.relation === "space_project" && edge.fromType === "space") {
      unlinkedSpaceProjects.add(edge.fromId);
    }
    if (edge.fromType === "design" && (edge.relation === "design_project" || edge.relation === "design_task")) {
      touchedDesigns.add(edge.fromId);
    }
  }
  if (ctx.paseo && unlinkedSpaceProjects.size > 0) {
    for (const wsId of unlinkedSpaceProjects) {
      void syncWorkspaceMetadataSafe(ctx.paseo, wsId, {
        [WORKSPACE_META_KEYS.POOL_ID]: null,
      }).catch(() => undefined);
    }
  }
  if (touchedDesigns.size > 0) {
    const index = await runtime.links.snapshotIndex();
    for (const ref of touchedDesigns) {
      const parsed = parseDesignRef(ref);
      if (!parsed) continue;
      const remainingTasks = index.tasksByDesign.get(ref) ?? [];
      await updateDesignMeta(parsed.key, parsed.slug, {
        poolId: index.projectByDesign.get(ref) ?? null,
        noteId: remainingTasks[0]?.taskId ?? null,
      }, runtime.env).catch(() => undefined);
    }
  }
  if (touchedSpaces.size > 1) runtime.stateBus?.emit([...touchedSpaces], "link");
  else runtime.stateBus?.emitAll("link");
  triggerTaskStatsSync(runtime, ctx, touchedSpaces);
  return { removed: removed.removed };
}
