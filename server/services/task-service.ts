import { randomUUID } from "node:crypto";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { pmTaskInputSchema, type PmTaskInput } from "../../shared/admin-contract";
import { parseDesignRef } from "../../shared/links";
import {
  INBOX_PROJECT_ID, fieldsSchema, sanitizeUserFacingSummary,
  type BoardItem, type BoardSnapshot, type LockableTaskField, type TaskSnapshot, type WriteBoardInput,
} from "../../shared/schema";
import { computeDemoteParent, computePromoteParent, defaultWorkNodeCompare, wouldCreateCycle } from "../../shared/tree";
import {
  assertRawChildrenBounds, buildMergedSnapshot, deriveChildRequestId, MAX_BOARD_ITEMS,
  normalizeNullableId, notifyTaskTransition,
} from "../admin/board-ops/helpers";
import {
  AdminError, allItems, assertWritableActor, resolveDesign, resolveTaskId, triggerTaskStatsSync,
  type AdminContext, type AdminRuntime, type TaskTransitionEvent,
} from "../admin/read-queries/helpers";
import { ensureSpaceProject } from "../auto-project";
import type { LinkSnapshotIndex, LinkStore } from "../links";
import type { TransactionalOutbox } from "../outbox";
import type { WorkspaceStateBus } from "../state-bus";
import { pluginDataRoot, type BoardStore, type BoardWriteOptions } from "../store";
import { appendTaskSummary } from "../store/summaries";
import type { TaxonomyStore } from "../taxonomy";
import { enqueueUnifiedDbWrite, openUnifiedDb, registerAfterCommit, unifiedDbPath, withUnifiedTx } from "../unified-db";
import { OUTBOX_KIND_WORKSPACE_SYNC_STATS, syncWorkspaceTaskStatsMetadata, type PaseoWorkspaceSyncHost } from "../workspace-sync";
import { forkDesignBranchForTask, prevalidateForkDesignTarget } from "./task-design-synergy";
import type { TaskForkDesignBranchOutput } from "../../shared/entity-graph-schema";

export interface MutateTaskResult {
  task: BoardItem | undefined;
  replayed: boolean;
  linkedDesigns?: string[];
  forkedDesign?: TaskForkDesignBranchOutput;
  createdChildren?: BoardItem[];
  previousParentId?: string | null;
  parentId?: string | null;
  changed?: boolean;
}

export interface TaskServiceDeps {
  boards: BoardStore;
  links: LinkStore;
  taxonomy?: TaxonomyStore;
  launches?: {
    records?(options?: { itemId?: string; workspaceId?: string }): Promise<{
      records: ReadonlyArray<{ workspaceId?: string | null; itemId?: string | null }>;
    }>;
    taskIdsForWorkspace?(wsId: string): Promise<string[]>;
  };
  designs?: { statusForWorkspace(wsId: string, cwdKey?: string | null): Promise<{ count: number }> };
  stateBus?: WorkspaceStateBus;
  outbox?: Pick<TransactionalOutbox, "enqueue">;
  db?: DatabaseSync;
  rootDir?: string;
  env?: Record<string, string | undefined>;
  onHostObserved?: (paseo: unknown, workspaceId?: string | null) => void;
  syncSpaceTaskStats?: (paseo: unknown, workspaceId: string, cwd?: string | null) => void;
  onTaskDone?: (itemId: string) => Promise<void>;
  onTaskTransition?: (event: TaskTransitionEvent) => void | Promise<void>;
}

export interface ExecuteBoardWriteOptions extends BoardWriteOptions {
  paseo?: unknown;
  originRequestId?: string;
  previousItem?: BoardItem | null;
  extraWorkspaceIds?: Iterable<string | null | undefined>;
}

export interface ExecuteBoardWriteResult {
  board: BoardSnapshot;
  itemId: string;
  replayed: boolean;
  item: BoardItem | null;
  previous: BoardItem | null;
  affectedSpaces: string[];
}

interface PendingSummaryRecord {
  summary: string;
  workspaceId?: string | null;
  agentId: string | null;
  branch: string | null;
  headCommit: string | null;
  source: "agent" | "reconciler" | "user";
  createdAt?: string;
}

const SPACE_QUERIES = [
  "SELECT from_id AS ws FROM entity_links WHERE relation = 'space_task' AND to_type = 'task' AND to_id = ?",
  "SELECT DISTINCT workspace_id AS ws FROM execution_runs WHERE item_id = ? AND workspace_id IS NOT NULL",
] as const;

function addCleanSpace(target: Set<string>, raw: string | null | undefined): void {
  const clean = raw?.trim();
  if (clean && clean !== "*") target.add(clean);
}

async function resolveActiveTask(boards: BoardStore, rawId: string, notFoundMsg: string): Promise<BoardItem> {
  const resolved = await resolveTaskId(boards, rawId, { includeDeleted: false });
  if (resolved.item.kind !== "task") throw new AdminError("NOT_FOUND", notFoundMsg);
  return resolved.item;
}

function enqueueWsStats(
  outbox: Pick<TransactionalOutbox, "enqueue"> | undefined,
  observeHost: ((paseo: unknown, wsId?: string | null) => void) | undefined,
  paseo: unknown,
  wsId: string,
  db: DatabaseSync,
  cwd?: string | null,
): boolean {
  const clean = wsId.trim();
  if (!paseo || !outbox || !clean || clean === "*") return false;
  observeHost?.(paseo, clean);
  outbox.enqueue(
    OUTBOX_KIND_WORKSPACE_SYNC_STATS,
    { workspaceId: clean, ...(cwd ? { cwd } : {}) },
    { dedupeKey: `${OUTBOX_KIND_WORKSPACE_SYNC_STATS}:${clean}`, db },
  );
  return true;
}

function normalizeDesignPoolId(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed && trimmed !== INBOX_PROJECT_ID ? trimmed : null;
}

/**
 * Atomically aligns `entity_links(design_project)` for single-task designs
 * inside one SQLite transaction when a task moves between project pools.
 */
async function syncSingleTaskDesignsToPoolAtomic(
  links: LinkStore,
  taskId: string,
  nextPoolId: string | null,
  env: Record<string, string | undefined>,
  dbOverride?: DatabaseSync,
  rootDir?: string,
): Promise<string[]> {
  const normalizedPoolId = normalizeDesignPoolId(nextPoolId);
  const linkIndex = await links.snapshotIndex().catch(() => null);
  if (!linkIndex) return [];
  const targets: string[] = [];
  for (const link of linkIndex.designsByTask.get(taskId) ?? []) {
    const peerTasks = linkIndex.tasksByDesign.get(link.designId) ?? [];
    if (peerTasks.some(peer => peer.taskId !== taskId)) continue;
    if (parseDesignRef(link.designId)) targets.push(link.designId);
  }
  if (targets.length === 0) return [];
  const supportsInTx = typeof links.linkInTx === "function" && typeof links.unlinkInTx === "function";
  if (supportsInTx) {
    const dataRoot = rootDir ?? (links.file ? path.dirname(links.file) : pluginDataRoot(env));
    const dbPath = unifiedDbPath(dataRoot, env);
    await enqueueUnifiedDbWrite(dbPath, async () => {
      const db = dbOverride ?? openUnifiedDb(dataRoot, env);
      withUnifiedTx(db, () => {
        for (const designId of targets) {
          if (normalizedPoolId) {
            links.linkInTx(
              { relation: "design_project", fromType: "design", fromId: designId, toType: "project", toId: normalizedPoolId },
              db,
            );
          } else {
            links.unlinkInTx({ relation: "design_project", fromType: "design", fromId: designId }, db);
          }
        }
      });
    });
    return targets;
  }
  for (const designId of targets) {
    await links.setDesignProject(designId, normalizedPoolId).catch(() => undefined);
  }
  return targets;
}

/** Unified Task Application Service converging UI RPC, MCP/Agent Admin (`pm_task`), and legacy CLI mutations. */
export class TaskService {
  constructor(private readonly deps: TaskServiceDeps) {}

  private env(): Record<string, string | undefined> { return this.deps.env ?? process.env; }

  private collectTaskSpacesInTx(
    db: DatabaseSync,
    itemId: string,
    extraWorkspaceIds?: Iterable<string | null | undefined>,
  ): string[] {
    const spaces = new Set<string>();
    for (const rawId of extraWorkspaceIds ?? []) addCleanSpace(spaces, rawId);
    if (itemId) {
      for (const sql of SPACE_QUERIES) {
        try {
          for (const row of db.prepare(sql).all(itemId) as Array<{ ws: string | null }>) addCleanSpace(spaces, row.ws);
        } catch { /* ignore when synthetic mock db omits optional tables */ }
      }
    }
    return [...spaces];
  }

  private async runTrackedBoardWrite(params: {
    boards: BoardStore;
    writeInput: WriteBoardInput;
    boardOpts?: BoardWriteOptions;
    itemIdOverride?: string;
    extraWorkspaceIds?: Iterable<string | null | undefined>;
    paseo?: unknown;
    cwdMatchWsId?: string | null;
    cwd?: string | null;
    outbox?: Pick<TransactionalOutbox, "enqueue">;
    stateBus?: WorkspaceStateBus;
    observeHost?: (paseo: unknown, wsId?: string | null) => void;
    emitMeta?: { originRequestId: string };
    summary?: PendingSummaryRecord | null;
    callerInTx?: BoardWriteOptions["inTx"];
  }) {
    const enqueuedInTx = new Set<string>();
    const txSpaces = new Set<string>();
    let emittedInTx = false;

    const written = await params.boards.write(params.writeInput, {
      ...params.boardOpts,
      inTx: (db, txResult) => {
        const cleanSpaces = this.collectTaskSpacesInTx(db, params.itemIdOverride ?? txResult.itemId, params.extraWorkspaceIds);
        for (const wsId of cleanSpaces) txSpaces.add(wsId);
        if (params.summary) {
          appendTaskSummary(db, {
            taskId: txResult.itemId,
            summary: params.summary.summary,
            workspaceId: params.summary.workspaceId ?? cleanSpaces[0] ?? null,
            agentId: params.summary.agentId,
            branch: params.summary.branch,
            headCommit: params.summary.headCommit,
            source: params.summary.source,
            ...(params.summary.createdAt ? { createdAt: params.summary.createdAt } : {}),
          });
        }
        for (const wsId of cleanSpaces) {
          const cwd = params.cwdMatchWsId && params.cwdMatchWsId === wsId ? params.cwd : undefined;
          if (enqueueWsStats(params.outbox, params.observeHost, params.paseo, wsId, db, cwd)) enqueuedInTx.add(wsId);
        }
        if (params.stateBus) {
          registerAfterCommit(db, () => {
            emittedInTx = true;
            params.stateBus!.emit([...cleanSpaces, "*"], "board", params.emitMeta);
          });
        }
        params.callerInTx?.(db, txResult);
      },
    });
    return { written, enqueuedInTx, txSpaces, emittedInTx };
  }

  private async scheduleStatsAndEmit(
    affectedSpaces: readonly string[],
    paseo: unknown,
    originRequestId?: string,
    options?: { alreadyEnqueued?: ReadonlySet<string>; alreadyEmitted?: boolean },
  ): Promise<void> {
    const cleanSpaces = [...new Set(affectedSpaces.filter(ws => ws && ws !== "*"))];
    const remainingSpaces = cleanSpaces.filter(wsId => !options?.alreadyEnqueued?.has(wsId));
    const shouldEmit = !options?.alreadyEmitted || remainingSpaces.length > 0;
    const meta = originRequestId ? { originRequestId } : undefined;

    if (paseo && this.deps.outbox && remainingSpaces.length > 0) {
      try {
        const env = this.env();
        const dataRoot = this.deps.rootDir ?? pluginDataRoot(env);
        const dbPath = unifiedDbPath(dataRoot, env);
        await enqueueUnifiedDbWrite(dbPath, async () => {
          const db = this.deps.db ?? openUnifiedDb(dataRoot, env);
          withUnifiedTx(db, () => {
            for (const wsId of remainingSpaces) enqueueWsStats(this.deps.outbox, this.deps.onHostObserved, paseo, wsId, db);
            if (shouldEmit && this.deps.stateBus) {
              registerAfterCommit(db, () => this.deps.stateBus!.emit([...cleanSpaces, "*"], "board", meta));
            }
          });
        });
        return;
      } catch { /* fall through to direct emit + fallback stats sync */ }
    }

    if (shouldEmit) this.deps.stateBus?.emit([...cleanSpaces, "*"], "board", meta);
    if (!paseo || remainingSpaces.length === 0) return;
    if (this.deps.syncSpaceTaskStats) {
      for (const wsId of remainingSpaces) this.deps.syncSpaceTaskStats(paseo, wsId);
      return;
    }
    for (const wsId of remainingSpaces) {
      void syncWorkspaceTaskStatsMetadata({
        paseo: paseo as PaseoWorkspaceSyncHost,
        workspaceId: wsId,
        boards: this.deps.boards,
        links: this.deps.links,
        ...(this.deps.launches ? { launches: this.deps.launches } : {}),
        ...(this.deps.designs ? { designs: this.deps.designs } : {}),
      }).catch(() => undefined);
    }
  }

  private async dispatchTaskTransition(event: TaskTransitionEvent): Promise<void> {
    if (this.deps.onTaskTransition) {
      try { await Promise.resolve(this.deps.onTaskTransition(event)); } catch { /* hooks must never fail committed writes */ }
      return;
    }
    if (!event.deleted && !event.restored && event.previousStatus !== event.nextStatus && event.nextStatus === "done") {
      await this.deps.onTaskDone?.(event.itemId).catch(() => undefined);
    }
  }

  private async runTrackedAdminWrite(
    runtime: AdminRuntime,
    ctx: AdminContext,
    itemId: string,
    writeInput: WriteBoardInput,
    options?: {
      boardOpts?: Pick<BoardWriteOptions, "clearAutoTransitionOnStatus" | "force" | "deriveUserLocks">;
      summary?: PendingSummaryRecord | null;
      prefetchedLinkIndex?: LinkSnapshotIndex | null;
    },
  ) {
    const adminStateBus = runtime.stateBus ?? this.deps.stateBus;
    const { written, enqueuedInTx, txSpaces, emittedInTx } = await this.runTrackedBoardWrite({
      boards: runtime.boards,
      writeInput,
      boardOpts: options?.boardOpts,
      itemIdOverride: itemId,
      extraWorkspaceIds: ctx.workspaceId ? [ctx.workspaceId] : undefined,
      paseo: ctx.paseo,
      cwdMatchWsId: ctx.workspaceId,
      cwd: ctx.cwd,
      outbox: runtime.outbox ?? this.deps.outbox,
      stateBus: adminStateBus,
      observeHost: runtime.onHostObserved ?? this.deps.onHostObserved,
      summary: options?.summary,
    });
    if (!written.replayed) {
      const linkIndex = options?.prefetchedLinkIndex !== undefined
        ? options.prefetchedLinkIndex
        : await runtime.links.snapshotIndex().catch(() => null);
      const affected = new Set<string>(txSpaces);
      for (const wsId of linkIndex?.spacesByTask.get(itemId) ?? []) affected.add(wsId);
      addCleanSpace(affected, ctx.workspaceId);
      const remainingSpaces = [...affected].filter(wsId => !enqueuedInTx.has(wsId));
      if (!emittedInTx || remainingSpaces.length > 0) adminStateBus?.emit([...affected, "*"], "board");
      if (remainingSpaces.length > 0) triggerTaskStatsSync(runtime, ctx, remainingSpaces);
    }
    return written;
  }

  /** Authoritative low-level board write entry point backing UI `writeBoardRpc` and legacy CLI commands. */
  async writeBoard(input: WriteBoardInput, options: ExecuteBoardWriteOptions = {}): Promise<ExecuteBoardWriteResult> {
    const targetId = "id" in input.operation ? input.operation.id : null;
    const needsBeforeDiff = options.previousItem === undefined && targetId !== null
      && input.operation.type !== "purge" && input.operation.type !== "repairHistory";
    const previous = options.previousItem !== undefined
      ? options.previousItem
      : needsBeforeDiff ? ((await this.deps.boards.getItem(targetId).catch(() => null))?.item ?? null) : null;

    let sanitizedInput = input;
    let pendingSummary: PendingSummaryRecord | null = null;
    if ((input.operation.type === "create" || input.operation.type === "update") && input.operation.fields.autoSummary !== undefined) {
      const opFields = input.operation.fields;
      const cleaned = sanitizeUserFacingSummary(opFields.autoSummary);
      const nextFields = { ...opFields };
      if (cleaned) {
        nextFields.autoSummary = cleaned.slice(0, 300);
        const snap = (opFields.snapshot !== undefined ? opFields.snapshot : input.operation.type === "update" ? previous?.snapshot : null) as TaskSnapshot | null | undefined;
        pendingSummary = {
          summary: cleaned,
          agentId: null,
          branch: snap?.branch ?? null,
          headCommit: snap?.headCommit ?? null,
          source: opFields.lastActor ?? (options.deriveUserLocks ? "user" : "agent"),
        };
      } else {
        delete nextFields.autoSummary;
      }
      sanitizedInput = { ...input, operation: { ...input.operation, fields: nextFields } as WriteBoardInput["operation"] };
    }

    const originRequestId = options.originRequestId ?? input.requestId;
    const { paseo, originRequestId: _o, previousItem: _p, extraWorkspaceIds, inTx: callerInTx, ...boardOpts } = options;
    const { written: result, enqueuedInTx, txSpaces, emittedInTx } = await this.runTrackedBoardWrite({
      boards: this.deps.boards,
      writeInput: sanitizedInput,
      boardOpts,
      extraWorkspaceIds,
      paseo,
      outbox: this.deps.outbox,
      stateBus: this.deps.stateBus,
      observeHost: this.deps.onHostObserved,
      emitMeta: originRequestId ? { originRequestId } : undefined,
      summary: pendingSummary,
      callerInTx,
    });

    const current = result.item ?? result.board.items.find(item => item.id === result.itemId) ?? null;

    if (!result.replayed && current?.kind === "task") {
      const paseoOpt = paseo ? { paseo: paseo as PaseoWorkspaceSyncHost } : {};
      if (previous) {
        if ((previous.poolId ?? null) !== (current.poolId ?? null)) {
          await syncSingleTaskDesignsToPoolAtomic(
            this.deps.links,
            current.id,
            current.poolId ?? null,
            this.env(),
            this.deps.db,
            this.deps.rootDir,
          ).catch(() => undefined);
        }
        const transitionFlags = !previous.deletedAt && current.deletedAt ? { deleted: true }
          : previous.deletedAt && !current.deletedAt ? { restored: true }
            : (!current.deletedAt && previous.status !== current.status) ? {} : null;
        if (transitionFlags) {
          await this.dispatchTaskTransition({ itemId: current.id, previousStatus: previous.status, nextStatus: current.status, ...transitionFlags, ...paseoOpt });
        }
      } else if (input.operation.type === "create" && current.status === "done") {
        await this.dispatchTaskTransition({ itemId: current.id, previousStatus: "todo", nextStatus: "done", ...paseoOpt });
      }
    }

    const [linkIdx, launchRes] = await Promise.all([
      this.deps.links.snapshotIndex().catch(() => null),
      this.deps.launches?.records ? this.deps.launches.records({ itemId: result.itemId }).catch(() => ({ records: [] })) : Promise.resolve({ records: [] }),
    ]);
    const affected = new Set<string>(txSpaces);
    for (const wsId of linkIdx?.spacesByTask.get(result.itemId) ?? []) affected.add(wsId);
    for (const rec of launchRes.records) addCleanSpace(affected, rec.workspaceId);
    for (const wsId of extraWorkspaceIds ?? []) addCleanSpace(affected, wsId);
    const affectedSpaces = [...affected];

    if (!result.replayed) {
      await this.scheduleStatsAndEmit(affectedSpaces, paseo, originRequestId, { alreadyEnqueued: enqueuedInTx, alreadyEmitted: emittedInTx });
    }
    return { board: result.board, itemId: result.itemId, replayed: result.replayed, item: current, previous, affectedSpaces };
  }

  /** Authoritative high-level WorkNode mutation entry point backing `pm_task` (MCP / Agent / Admin CLI). */
  async mutateAdminTask(runtime: AdminRuntime, raw: PmTaskInput, ctx: AdminContext = {}): Promise<MutateTaskResult> {
    if (raw && typeof raw === "object" && (raw as { action?: unknown }).action === "create") {
      assertRawChildrenBounds((raw as { children?: unknown }).children);
    }
    const input = pmTaskInputSchema.parse(raw);
    const requestId = input.requestId ?? `admin-${randomUUID()}`;
    const actor = ctx.agentId ? ("agent" as const) : ("user" as const);
    const nowIso = new Date(runtime.now()).toISOString();
    assertWritableActor(ctx, "project tasks");

    const adminOutbox = runtime.outbox ?? this.deps.outbox;
    const adminStateBus = runtime.stateBus ?? this.deps.stateBus;
    const observeHost = runtime.onHostObserved ?? this.deps.onHostObserved;

    if (input.action === "create") {
      const parentTask = input.parentId
        ? await resolveActiveTask(runtime.boards, input.parentId, `Parent task not found: ${input.parentId}`)
        : null;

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
          const hit = (await runtime.loadWorkspaces().catch(() => []))
            .find(w => w.workspaceId === ctx.workspaceId && w.status !== "internal" && w.status !== "archived");
          const ensured = await ensureSpaceProject(
            { taxonomy: runtime.taxonomy, links: runtime.links, boards: runtime.boards, ...(runtime.launches ? { launches: runtime.launches } : {}), stateBus: runtime.stateBus, env: runtime.env },
            {
              workspaceId: ctx.workspaceId, repoId: hit?.projectId ?? input.repoId ?? null, workspaceName: hit?.name ?? null,
              cwd: ctx.cwd ?? hit?.cwd ?? null, confidence: "high", migrateSpaceTasks: false,
              agentId: ctx.agentId ?? null, emitCard: Boolean(ctx.paseo), paseo: ctx.paseo,
            },
          ).catch(() => null);
          if (ensured?.poolId) { poolId = ensured.poolId; tax = await runtime.taxonomy.read().catch(() => tax); }
        }
      }

      const repoId = (input.repoId !== undefined ? normalizeNullableId(input.repoId) : null)
        ?? parentTask?.repoId ?? (poolId ? (tax?.pools.find(p => p.id === poolId)?.repoIds[0] ?? null) : null);

      type ParsedChildNode = NonNullable<typeof input.children>[number] & { children?: ParsedChildNode[] };
      const boardProjectId = parentTask ? parentTask.projectId : INBOX_PROJECT_ID;
      const childrenNodes = input.children as readonly ParsedChildNode[] | undefined;

      let totalNodes = 1;
      const uniqueDesignRefs = new Set<string>(input.linkDesignIds ?? []);
      const walkChildren = (nodes: readonly ParsedChildNode[] | undefined) => {
        for (const node of nodes ?? []) {
          totalNodes += 1;
          for (const ref of node.linkDesignIds ?? []) uniqueDesignRefs.add(ref);
          walkChildren(node.children);
        }
      };
      walkChildren(childrenNodes);

      const isReplayedRoot = typeof runtime.boards.hasReceipt === "function"
        ? await runtime.boards.hasReceipt(boardProjectId, requestId).catch(() => false) : false;
      if (!isReplayedRoot) {
        const currentBoard = await runtime.boards.read(boardProjectId);
        if (currentBoard.items.length + totalNodes > MAX_BOARD_ITEMS) {
          throw new AdminError("VALIDATION_ERROR", `Board "${boardProjectId}" has ${currentBoard.items.length} items; creating ${totalNodes} task(s) would exceed the ${MAX_BOARD_ITEMS}-item board limit`);
        }
      }

      const resolvedDesignMap = new Map<string, Awaited<ReturnType<typeof resolveDesign>>>();
      await Promise.all([...uniqueDesignRefs].map(async arg => resolvedDesignMap.set(arg, await resolveDesign(runtime, arg, ctx))));

      const synergyDataRoot = this.deps.rootDir ?? (runtime.links.file ? path.dirname(runtime.links.file) : pluginDataRoot(runtime.env));
      if (input.forkDesign && !isReplayedRoot) {
        try {
          await prevalidateForkDesignTarget(
            { dataRoot: synergyDataRoot, env: runtime.env },
            {
              ...(input.forkDesign.designId ? { designId: input.forkDesign.designId } : {}),
              ...(input.forkDesign.fromVersionId ? { fromVersionId: input.forkDesign.fromVersionId } : {}),
              parentTaskId: parentTask ? parentTask.id : null,
              fallbackDesignRefs: (input.linkDesignIds ?? []).map(arg => resolvedDesignMap.get(arg)?.designId).filter((v): v is string => Boolean(v)),
              actor,
            },
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (/DESIGN_ARCHIVED|FORBIDDEN_AGENT_ACTION/i.test(msg)) throw new AdminError("FORBIDDEN_AGENT_ACTION", msg);
          if (/not found|does not exist|no linked design/i.test(msg)) throw new AdminError("NOT_FOUND", msg);
          throw new AdminError("VALIDATION_ERROR", msg);
        }
      }

      const shouldBindSpace = Boolean(ctx.workspaceId) && (input.bindCurrentSpace ?? true);
      const hasChildren = Boolean(childrenNodes?.length);
      let emittedRootInTx = false;
      let enqueuedSpaceStatsInTx = false;

      const linkTaskDesigns = async (taskId: string, refs: readonly string[] | undefined, collect?: string[]) => {
        if (!refs?.length) return;
        const normalizedPoolId = normalizeDesignPoolId(poolId);
        const supportsInTx = typeof runtime.links.linkInTx === "function";
        if (supportsInTx) {
          const dataRoot = this.deps.rootDir ?? (runtime.links.file ? path.dirname(runtime.links.file) : pluginDataRoot(runtime.env));
          const dbPath = unifiedDbPath(dataRoot, runtime.env);
          await enqueueUnifiedDbWrite(dbPath, async () => {
            const db = this.deps.db ?? openUnifiedDb(dataRoot, runtime.env);
            withUnifiedTx(db, () => {
              for (const arg of refs) {
                const resolved = resolvedDesignMap.get(arg)!;
                runtime.links.linkInTx(
                  { relation: "design_task", fromType: "design", fromId: resolved.designId, toType: "task", toId: taskId, role: "primary" },
                  db,
                );
                if (normalizedPoolId) {
                  runtime.links.linkInTx(
                    { relation: "design_project", fromType: "design", fromId: resolved.designId, toType: "project", toId: normalizedPoolId },
                    db,
                  );
                }
                collect?.push(resolved.designId);
              }
            });
          });
          return;
        }
        for (const arg of refs) {
          const resolved = resolvedDesignMap.get(arg)!;
          await runtime.links.link({ relation: "design_task", fromType: "design", fromId: resolved.designId, toType: "task", toId: taskId, role: "primary" });
          if (normalizedPoolId) {
            await runtime.links.setDesignProject(resolved.designId, normalizedPoolId).catch(() => undefined);
          }
          collect?.push(resolved.designId);
        }
      };

      const linkSpaceTask = async (taskId: string, emitAfterCommit: boolean) => {
        if (!ctx.workspaceId) return;
        const cleanWsId = ctx.workspaceId.trim();
        const needsInTx = Boolean((ctx.paseo && adminOutbox && cleanWsId && cleanWsId !== "*") || (emitAfterCommit && adminStateBus));
        await runtime.links.link(
          { relation: "space_task", fromType: "space", fromId: ctx.workspaceId, toType: "task", toId: taskId },
          needsInTx
            ? {
                inTx: db => {
                  if (enqueueWsStats(adminOutbox, observeHost, ctx.paseo, cleanWsId, db, ctx.cwd)) enqueuedSpaceStatsInTx = true;
                  if (emitAfterCommit && adminStateBus) {
                    registerAfterCommit(db, () => { emittedRootInTx = true; adminStateBus.emit([cleanWsId, "*"], "board"); });
                  }
                },
              }
            : undefined,
        );
      };

      const writeNode = async (
        node: Pick<typeof input, "title" | "body" | "status" | "priority" | "pinned" | "due" | "tags" | "workType" | "autoSummary" | "snapshot">,
        parentId: string | null,
        nodeRequestId: string,
        emitBoardAfterCommit: boolean,
      ) => {
        const snapshot = buildMergedSnapshot(null, node.snapshot, nowIso, actor);
        const cleanedSummary = node.autoSummary !== undefined ? sanitizeUserFacingSummary(node.autoSummary) : null;
        const fields = fieldsSchema.parse({
          kind: "task", title: node.title, body: node.body, status: node.status, priority: node.priority, pinned: node.pinned,
          due: node.due ?? null, tags: node.tags ?? [], parentId, poolId, repoId, workType: node.workType, lastActor: actor,
          ...(cleanedSummary ? { autoSummary: cleanedSummary.slice(0, 300) } : {}),
          ...(input.origin ? { origin: input.origin } : {}),
          ...(snapshot !== undefined ? { snapshot } : {}),
        });
        const needsInTx = Boolean(cleanedSummary) || (emitBoardAfterCommit && Boolean(adminStateBus));
        const deriveUserLocks = actor === "user";
        return runtime.boards.write(
          { projectId: boardProjectId, requestId: nodeRequestId, operation: { type: "create", fields } },
          needsInTx || deriveUserLocks
            ? {
                ...(deriveUserLocks ? { deriveUserLocks: true } : {}),
                ...(needsInTx
                  ? {
                      inTx: (db, txResult) => {
                        if (cleanedSummary) {
                          appendTaskSummary(db, {
                            taskId: txResult.itemId, summary: cleanedSummary, workspaceId: ctx.workspaceId ?? null,
                            agentId: ctx.agentId ?? null, branch: snapshot?.branch ?? null, headCommit: snapshot?.headCommit ?? null,
                            source: actor, createdAt: nowIso,
                          });
                        }
                        if (emitBoardAfterCommit && adminStateBus) {
                          registerAfterCommit(db, () => {
                            emittedRootInTx = true;
                            adminStateBus.emit(ctx.workspaceId ? [ctx.workspaceId, "*"] : "*", "board");
                          });
                        }
                      },
                    }
                  : {}),
              }
            : undefined,
        );
      };

      const written = await writeNode(input, parentTask ? parentTask.id : null, requestId, !shouldBindSpace && !hasChildren);
      const linkedDesigns: string[] = [];
      await linkTaskDesigns(written.itemId, input.linkDesignIds, linkedDesigns);

      if (shouldBindSpace && ctx.workspaceId) {
        const indexBefore = await runtime.links.snapshotIndex().catch(() => null);
        const existingSpaceTaskIds = (indexBefore?.tasksBySpace.get(ctx.workspaceId) ?? []).filter(id => id !== written.itemId);
        const shouldSyncDesigns = input.syncDesigns !== undefined ? input.syncDesigns : existingSpaceTaskIds.length === 0;
        if (shouldSyncDesigns) {
          const synced = await runtime.links.syncSpaceToTask(ctx.workspaceId, written.itemId);
          for (const id of synced.syncedDesignIds) if (!linkedDesigns.includes(id)) linkedDesigns.push(id);
        } else {
          await linkSpaceTask(written.itemId, !hasChildren);
        }
      }

      const item = written.board.items.find(i => i.id === written.itemId)!;
      const createdChildren: BoardItem[] = [];
      const createSubtree = async (nodes: readonly ParsedChildNode[] | undefined, parentId: string, pathPrefix: string) => {
        for (let idx = 0; idx < (nodes?.length ?? 0); idx += 1) {
          const child = nodes![idx]!;
          const childPath = pathPrefix ? `${pathPrefix}.${idx}` : `${idx}`;
          const childWritten = await writeNode(child, parentId, deriveChildRequestId(requestId, childPath), false);
          await linkTaskDesigns(childWritten.itemId, child.linkDesignIds);
          if (shouldBindSpace && ctx.workspaceId) await linkSpaceTask(childWritten.itemId, false);
          const createdChild = childWritten.board.items.find(i => i.id === childWritten.itemId)!;
          createdChildren.push(createdChild);
          await createSubtree(child.children, createdChild.id, childPath);
        }
      };
      if (childrenNodes?.length) await createSubtree(childrenNodes, item.id, "");

      let forkedDesign: TaskForkDesignBranchOutput | undefined;
      if (input.forkDesign && !written.replayed) {
        try {
          forkedDesign = await forkDesignBranchForTask(
            { links: runtime.links, stateBus: adminStateBus, dataRoot: synergyDataRoot, env: runtime.env },
            {
              taskId: item.id,
              ...(input.forkDesign.designId ? { designId: input.forkDesign.designId } : {}),
              ...(input.forkDesign.branch ? { branch: input.forkDesign.branch } : {}),
              ...(input.forkDesign.fromVersionId ? { fromVersionId: input.forkDesign.fromVersionId } : {}),
              ...(input.forkDesign.label ? { label: input.forkDesign.label } : {}),
            },
            actor,
          );
          if (!linkedDesigns.includes(forkedDesign.designId)) {
            linkedDesigns.push(forkedDesign.designId);
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (/DESIGN_ARCHIVED|FORBIDDEN_AGENT_ACTION/i.test(msg)) throw new AdminError("FORBIDDEN_AGENT_ACTION", msg);
          if (/not found|does not exist/i.test(msg)) throw new AdminError("NOT_FOUND", msg);
          throw new AdminError("VALIDATION_ERROR", msg);
        }
      }

      if (!emittedRootInTx) adminStateBus?.emit(ctx.workspaceId ? [ctx.workspaceId, "*"] : "*", "board");
      if (shouldBindSpace && ctx.workspaceId && !enqueuedSpaceStatsInTx) triggerTaskStatsSync(runtime, ctx, [ctx.workspaceId]);
      return {
        task: item,
        replayed: written.replayed,
        linkedDesigns,
        ...(forkedDesign ? { forkedDesign } : {}),
        ...(input.children !== undefined ? { createdChildren } : {}),
      };
    }

    const existing = (await resolveTaskId(runtime.boards, input.id, { includeDeleted: input.action === "restore" })).item;
    if (existing.kind !== "task") throw new AdminError("NOT_FOUND", `Task not found: ${input.id}`);
    const expectedRevision = input.expectedRevision ?? existing.revision;
    if (input.expectedRevision !== undefined && input.expectedRevision !== existing.revision) {
      throw new AdminError("CONFLICT_REVISION", `Task ${existing.id} revision is ${existing.revision}, expected ${input.expectedRevision}`);
    }

    if (input.action === "delete" || input.action === "restore") {
      const written = await this.runTrackedAdminWrite(runtime, ctx, existing.id, {
        projectId: existing.projectId, requestId, operation: { type: input.action, id: existing.id, expectedRevision },
      });
      const updatedTask = written.board.items.find(i => i.id === existing.id);
      if (!written.replayed && updatedTask) {
        const flag = input.action === "delete" && existing.deletedAt === null && updatedTask.deletedAt ? { deleted: true }
          : input.action === "restore" && existing.deletedAt !== null && updatedTask.deletedAt === null ? { restored: true } : null;
        if (flag) {
          notifyTaskTransition(runtime, {
            itemId: existing.id, previousStatus: existing.status, nextStatus: updatedTask.status,
            ...flag, ...(ctx.paseo ? { paseo: ctx.paseo } : {}),
          });
        }
      }
      return { task: updatedTask, replayed: written.replayed };
    }

    if (input.action === "reparent") {
      if (existing.deletedAt !== null) throw new AdminError("NOT_FOUND", `Active task not found: ${input.id}`);
      const [all, linkIndex] = await Promise.all([allItems(runtime), runtime.links.snapshotIndex().catch(() => null)]);
      const activeTasks = all.filter(item => item.deletedAt === null && item.kind === "task");
      const previousParentId = existing.parentId ?? null;
      let nextParentId: string | null = previousParentId;

      if (input.mode === "set_parent") {
        let target: string | null = null;
        if (input.parentId) {
          target = (await resolveActiveTask(runtime.boards, input.parentId, `Parent task not found: ${input.parentId}`)).id;
          if (wouldCreateCycle(activeTasks, existing.id, target)) {
            throw new AdminError("VALIDATION_ERROR", `Cannot reparent task ${existing.id} under ${target}: cycle detected`);
          }
        }
        nextParentId = target;
      } else if (input.mode === "promote") {
        const promoted = computePromoteParent(activeTasks, existing.id);
        if (promoted !== undefined) nextParentId = promoted;
      } else if (input.targetSiblingId) {
        const target = await resolveActiveTask(runtime.boards, input.targetSiblingId, `Target sibling task not found: ${input.targetSiblingId}`);
        if (target.id === existing.id || wouldCreateCycle(activeTasks, existing.id, target.id)) {
          throw new AdminError("VALIDATION_ERROR", `Cannot demote task ${existing.id} under ${target.id}: cycle or self-reference`);
        }
        nextParentId = target.id;
      } else {
        const taskSpaces = linkIndex?.spacesByTask.get(existing.id) ?? [];
        const scopeSpaceId = ctx.workspaceId && taskSpaces.includes(ctx.workspaceId) ? ctx.workspaceId : (taskSpaces[0] ?? null);
        const wsSet = scopeSpaceId ? new Set(linkIndex?.tasksBySpace.get(scopeSpaceId) ?? []) : null;
        const orderedSiblingIds = activeTasks
          .filter(item => (wsSet ? wsSet.has(item.id) : (item.poolId ?? null) === (existing.poolId ?? null)) && (item.parentId ?? null) === previousParentId)
          .sort(defaultWorkNodeCompare)
          .map(item => item.id);
        const demoted = computeDemoteParent(activeTasks, existing.id, { orderedSiblingIds });
        if (demoted) nextParentId = demoted;
      }

      if (nextParentId === previousParentId) {
        return { task: existing, previousParentId, parentId: nextParentId, changed: false, replayed: false };
      }

      const written = await this.runTrackedAdminWrite(
        runtime, ctx, existing.id,
        {
          projectId: existing.projectId, requestId,
          operation: { type: "update", id: existing.id, expectedRevision, fields: fieldsSchema.partial().parse({ parentId: nextParentId, lastActor: actor }) },
        },
        { prefetchedLinkIndex: linkIndex },
      );
      return { task: written.board.items.find(i => i.id === existing.id), previousParentId, parentId: nextParentId, changed: true, replayed: written.replayed };
    }

    const patch: Record<string, unknown> = {};
    const locked = new Set<LockableTaskField>(existing.lockedFields ?? []);
    const checkLock = (field: LockableTaskField, changed: boolean) => {
      if (changed && locked.has(field) && !input.force) {
        throw new AdminError("FORBIDDEN_AGENT_ACTION", `Task field '${field}' was explicitly locked by the user; pass force=true only on explicit user instruction`);
      }
    };
    const cleanedAutoSummary = input.autoSummary !== undefined ? sanitizeUserFacingSummary(input.autoSummary) : null;

    if (input.action === "transition") {
      checkLock("status", input.status !== existing.status);
      patch.status = input.status;
      patch.lastAutoTransition = null;
    } else {
      for (const field of ["title", "workType", "priority"] as const) {
        if (input[field] !== undefined) { checkLock(field, input[field] !== existing[field]); patch[field] = input[field]; }
      }
      if (input.body !== undefined) {
        const bodyLockedByUser =
          (existing.lockedFields ?? []).includes("body")
          || (existing.body.trim().length > 0 && (
            existing.origin === "user"
            || (existing.lastActor !== "agent" && existing.origin !== "auto")
          ));
        if (
          actor === "agent"
          && !input.force
          && input.body !== existing.body
          && bodyLockedByUser
        ) {
          throw new AdminError(
            "FORBIDDEN_AGENT_ACTION",
            "Task body contains user-authored content and cannot be overwritten silently by an agent; use autoSummary or pass force=true only on explicit user instruction",
          );
        }
        patch.body = input.body;
      }
      for (const field of ["pinned", "due", "tags"] as const) {
        if (input[field] !== undefined) patch[field] = input[field];
      }
      if (input.parentId !== undefined) {
        let nextParent: string | null = null;
        if (input.parentId !== null) {
          nextParent = (await resolveActiveTask(runtime.boards, input.parentId, `Parent task not found: ${input.parentId}`)).id;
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
          if (nextPool && (!existing.repoId || !nextPool.repoIds.includes(existing.repoId))) patch.repoId = nextPool.repoIds[0] ?? null;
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
    }

    if (cleanedAutoSummary) patch.autoSummary = cleanedAutoSummary.slice(0, 300);
    if (input.snapshot !== undefined) patch.snapshot = buildMergedSnapshot(existing.snapshot, input.snapshot, nowIso, actor);
    if (Object.keys(patch).length > 0) patch.lastActor = actor;

    if (input.action === "update" && Object.keys(patch).length === 0) return { task: existing, replayed: false };

    const effectiveSnapshot = (patch.snapshot !== undefined ? patch.snapshot : existing.snapshot) as TaskSnapshot | null | undefined;
    const written = await this.runTrackedAdminWrite(
      runtime, ctx, existing.id,
      { projectId: existing.projectId, requestId, operation: { type: "update", id: existing.id, expectedRevision, fields: fieldsSchema.partial().parse(patch) } },
      {
        boardOpts: { clearAutoTransitionOnStatus: true, force: Boolean(input.force), ...(actor === "user" ? { deriveUserLocks: true } : {}) },
        summary: cleanedAutoSummary
          ? { summary: cleanedAutoSummary, workspaceId: ctx.workspaceId ?? null, agentId: ctx.agentId ?? null, branch: effectiveSnapshot?.branch ?? null, headCommit: effectiveSnapshot?.headCommit ?? null, source: actor, createdAt: nowIso }
          : null,
      },
    );
    const updatedTask = written.board.items.find(i => i.id === existing.id);
    if (patch.poolId !== undefined && patch.poolId !== existing.poolId) {
      await syncSingleTaskDesignsToPoolAtomic(
        runtime.links,
        existing.id,
        patch.poolId as string | null,
        runtime.env,
        this.deps.db,
        this.deps.rootDir,
      );
    }
    if (updatedTask && !written.replayed && existing.status !== updatedTask.status) {
      if (runtime.onTaskTransition) {
        notifyTaskTransition(runtime, { itemId: existing.id, previousStatus: existing.status, nextStatus: updatedTask.status, ...(ctx.paseo ? { paseo: ctx.paseo } : {}) });
      } else if (updatedTask.status === "done") {
        await runtime.onTaskDone?.(existing.id).catch(() => undefined);
      }
    }
    return { task: updatedTask, replayed: written.replayed };
  }
}
