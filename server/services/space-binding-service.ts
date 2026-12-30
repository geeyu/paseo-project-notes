import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { pmLinkInputSchema, type PmLinkInput } from "../../shared/admin-contract";
import { INBOX_PROJECT_ID } from "../../shared/schema";
import { designRef, isValidLinkEndpoints, parseDesignRef } from "../../shared/links";
import { WORKSPACE_META_KEYS } from "../../shared/space-checklist-schema";
import { t } from "../../shared/text";
import {
  AdminError,
  assertWritableActor,
  designsRoot,
  isFullUuid,
  isShortUuidPrefix,
  resolveDesign,
  resolveTaskId,
  triggerTaskStatsSync,
  type AdminContext,
  type AdminRuntime,
} from "../admin/read-queries/helpers";
import {
  ensureSpaceProject,
  migrateSpaceEntitiesToPool,
  resolveSpaceProjectAction,
  type EnsureSpaceProjectInput,
} from "../auto-project";
import { keyFromDirectory } from "../canvas/paths";
import { invalidateDaemonWorkspaceCache } from "../daemon-rpc";
import { listDesigns, updateDesignMeta, updateDesignMetaInTx } from "../design-library";
import type { LinkStore } from "../links";
import type { TransactionalOutbox } from "../outbox";
import type { WorkspaceStateBus } from "../state-bus";
import { pluginDataRoot, type BoardStore } from "../store";
import type { TaxonomyStore } from "../taxonomy";
import { enqueueUnifiedDbWrite, openUnifiedDb, registerAfterCommit, unifiedDbPath, withUnifiedTx } from "../unified-db";
import {
  OUTBOX_KIND_WORKSPACE_SYNC_METADATA,
  OUTBOX_KIND_WORKSPACE_SYNC_STATS,
  enqueueWorkspaceOp,
  syncWorkspaceMetadataSafe,
  writePendingProjectAction,
  type PaseoWorkspaceSyncHost,
} from "../workspace-sync";

export interface SpaceBindingServiceDeps {
  boards: BoardStore;
  taxonomy: TaxonomyStore;
  links: LinkStore;
  launches?: {
    taskIdsForWorkspace(wsId: string): Promise<string[]>;
  };
  stateBus?: WorkspaceStateBus;
  outbox?: Pick<TransactionalOutbox, "enqueue">;
  db?: DatabaseSync;
  rootDir?: string;
  env?: Record<string, string | undefined>;
  onHostObserved?: (paseo: unknown, workspaceId?: string | null) => void;
  syncSpaceTaskStats?: (paseo: unknown, workspaceId: string, cwd?: string | null) => void;
}

/**
 * Unified Space Binding & Entity Link Application Service converging UI (`rpc-space.ts`, `rpc-board.ts`)
 * and MCP/Agent Admin (`pm_project(ensure_space)`, `pm_link`) with Transactional Outbox host sync.
 */
export class SpaceBindingService {
  constructor(private readonly deps: SpaceBindingServiceDeps) {}

  private env(): Record<string, string | undefined> {
    return this.deps.env ?? process.env;
  }

  private async enqueueMetadataAndStats(
    paseo: unknown,
    workspaceId: string,
    metadataPatch: Record<string, unknown> | null,
    stateKind: "link" | "board" | "attention" | null,
  ): Promise<void> {
    const cleanWsId = workspaceId.trim();
    if (!cleanWsId || cleanWsId === "*") {
      if (stateKind) this.deps.stateBus?.emit("*", stateKind);
      return;
    }

    if (paseo && this.deps.outbox) {
      this.deps.onHostObserved?.(paseo, cleanWsId);
      try {
        const env = this.env();
        const dataRoot = this.deps.rootDir ?? pluginDataRoot(env);
        const dbPath = unifiedDbPath(dataRoot, env);
        await enqueueUnifiedDbWrite(dbPath, async () => {
          const db = this.deps.db ?? openUnifiedDb(dataRoot, env);
          withUnifiedTx(db, () => {
            if (metadataPatch) {
              this.deps.outbox!.enqueue(
                OUTBOX_KIND_WORKSPACE_SYNC_METADATA,
                { workspaceId: cleanWsId, patch: metadataPatch },
                { dedupeKey: `${OUTBOX_KIND_WORKSPACE_SYNC_METADATA}:space_project:${cleanWsId}`, db },
              );
            }
            this.deps.outbox!.enqueue(
              OUTBOX_KIND_WORKSPACE_SYNC_STATS,
              { workspaceId: cleanWsId },
              { dedupeKey: `${OUTBOX_KIND_WORKSPACE_SYNC_STATS}:${cleanWsId}`, db },
            );
            if (stateKind && this.deps.stateBus) {
              registerAfterCommit(db, () => {
                this.deps.stateBus!.emit([cleanWsId, "*"], stateKind);
              });
            }
          });
        });
        return;
      } catch {
        // Fall through to direct best-effort sync.
      }
    }

    if (metadataPatch && paseo) {
      await syncWorkspaceMetadataSafe(paseo as PaseoWorkspaceSyncHost, cleanWsId, metadataPatch).catch(() => undefined);
    }
    if (stateKind) this.deps.stateBus?.emit([cleanWsId, "*"], stateKind);
    if (paseo) this.deps.syncSpaceTaskStats?.(paseo, cleanWsId);
  }

  /** Assigns or unassigns a Space's logical project (`spaceSetProjectRpc`), migrating tasks & syncing host metadata via Outbox. */
  async setSpaceProject(input: {
    workspaceId: string;
    poolId: string | null;
    migrateSpaceTasks?: boolean;
    paseo?: unknown;
  }): Promise<{ ok: true; workspaceId: string; poolId: string | null; migratedTasks: number }> {
    const { workspaceId, poolId, migrateSpaceTasks, paseo } = input;
    const normalizedPoolId = poolId && poolId.trim() && poolId !== INBOX_PROJECT_ID ? poolId.trim() : null;
    const tax = await this.deps.taxonomy.read();
    const targetPool = normalizedPoolId ? tax.pools.find(p => p.id === normalizedPoolId) ?? null : null;
    if (normalizedPoolId && !targetPool) throw new Error(t("tree.poolMissing"));

    const metadataPatch = {
      [WORKSPACE_META_KEYS.POOL_ID]: normalizedPoolId,
      [WORKSPACE_META_KEYS.POOL_UNASSIGNED_BY_USER]: normalizedPoolId === null ? true : null,
    };
    const cleanWsId = workspaceId.trim();

    const migratedTasks = await enqueueWorkspaceOp(workspaceId, async () => {
      const previousPoolId = await this.deps.links.spaceProjectOf(workspaceId).catch(() => null);
      let enqueuedInTx = false;
      let emittedInTx = false;
      await this.deps.links.setSpaceProject(workspaceId, normalizedPoolId, {
        inTx: db => {
          if (paseo && this.deps.outbox && cleanWsId && cleanWsId !== "*") {
            this.deps.onHostObserved?.(paseo, cleanWsId);
            this.deps.outbox.enqueue(
              OUTBOX_KIND_WORKSPACE_SYNC_METADATA,
              { workspaceId: cleanWsId, patch: metadataPatch },
              { dedupeKey: `${OUTBOX_KIND_WORKSPACE_SYNC_METADATA}:space_project:${cleanWsId}`, db },
            );
            this.deps.outbox.enqueue(
              OUTBOX_KIND_WORKSPACE_SYNC_STATS,
              { workspaceId: cleanWsId },
              { dedupeKey: `${OUTBOX_KIND_WORKSPACE_SYNC_STATS}:${cleanWsId}`, db },
            );
            enqueuedInTx = true;
          }
          registerAfterCommit(db, () => {
            emittedInTx = true;
            invalidateDaemonWorkspaceCache(workspaceId);
            this.deps.stateBus?.emit(cleanWsId && cleanWsId !== "*" ? [cleanWsId, "*"] : "*", "link");
          });
        },
      });
      const { migratedTasks: migrated } = await migrateSpaceEntitiesToPool(
        {
          boards: this.deps.boards,
          links: this.deps.links,
          ...(this.deps.launches ? { launches: this.deps.launches } : {}),
          stateBus: this.deps.stateBus,
          env: this.env(),
        },
        workspaceId,
        targetPool,
        {
          migrateTasks: Boolean(migrateSpaceTasks),
          onlyFromPoolIds: new Set<string | null>([previousPoolId, null]),
          actor: "user",
          deriveUserLocks: true,
          requestIdPrefix: "space-set-project",
        },
      );
      await writePendingProjectAction(paseo as PaseoWorkspaceSyncHost | undefined, workspaceId, null, {
        env: this.env(),
        ...(this.deps.rootDir ? { rootDir: this.deps.rootDir } : {}),
      }).catch(() => undefined);
      if (!enqueuedInTx) {
        await this.enqueueMetadataAndStats(
          paseo,
          workspaceId,
          metadataPatch,
          emittedInTx ? null : "link",
        );
      } else if (!emittedInTx) {
        this.deps.stateBus?.emit(cleanWsId && cleanWsId !== "*" ? [cleanWsId, "*"] : "*", "link");
      }
      invalidateDaemonWorkspaceCache(workspaceId);
      return migrated;
    });
    return { ok: true, workspaceId, poolId: normalizedPoolId, migratedTasks };
  }

  /** Resolves an interactive project-action card button (`confirm` / `undo` / `switch` / `dismiss`). */
  async resolveProjectAction(input: {
    workspaceId: string;
    operation: "confirm" | "undo" | "switch" | "dismiss";
    targetPoolId?: string | null;
    targetPoolName?: string;
    repoId?: string | null;
    previousPoolId?: string | null;
    migrateSpaceTasks?: boolean;
    paseo?: unknown;
  }) {
    const result = await resolveSpaceProjectAction(
      {
        taxonomy: this.deps.taxonomy,
        links: this.deps.links,
        boards: this.deps.boards,
        ...(this.deps.launches ? { launches: this.deps.launches } : {}),
        stateBus: this.deps.stateBus,
        env: this.env(),
        ...(this.deps.rootDir ? { rootDir: this.deps.rootDir } : {}),
      },
      input,
    );
    invalidateDaemonWorkspaceCache(input.workspaceId);
    await this.enqueueMetadataAndStats(input.paseo, input.workspaceId, null, null);
    return result;
  }

  /** Ensures a Space is bound to a logical project (backing `pm_project(action="ensure_space")`). */
  async ensureSpaceProject(input: EnsureSpaceProjectInput) {
    const result = await ensureSpaceProject(
      {
        taxonomy: this.deps.taxonomy,
        links: this.deps.links,
        boards: this.deps.boards,
        ...(this.deps.launches ? { launches: this.deps.launches } : {}),
        stateBus: this.deps.stateBus,
        env: this.env(),
        ...(this.deps.rootDir ? { rootDir: this.deps.rootDir } : {}),
      },
      input,
    );
    if (input.workspaceId) {
      invalidateDaemonWorkspaceCache(input.workspaceId);
      await this.enqueueMetadataAndStats(input.paseo, input.workspaceId, null, null);
    }
    return result;
  }

  /** Dismisses (and optionally archives) Needs You design items (`spaceDismissNeedsYouRpc`). */
  async dismissNeedsYou(input: { designRefs: readonly string[]; archive?: boolean }): Promise<{
    ok: true;
    dismissedCount: number;
  }> {
    const now = new Date().toISOString();
    let dismissedCount = 0;
    for (const ref of input.designRefs) {
      const parsed = parseDesignRef(ref);
      if (!parsed) continue;
      await updateDesignMeta(
        parsed.key,
        parsed.slug,
        input.archive ? { archived: true, dismissedNeedsYouAt: now } : { dismissedNeedsYouAt: now },
        this.env(),
      ).catch(() => undefined);
      dismissedCount += 1;
    }
    this.deps.stateBus?.emit("*", "attention");
    return { ok: true, dismissedCount };
  }

  /** Authoritative `pm_link` mutation handler (`list`, `sync_space_to_task`, `link`, `unlink`). */
  async mutateLink(runtime: AdminRuntime, raw: PmLinkInput, ctx: AdminContext = {}) {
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
      const synced = await runtime.links.syncSpaceToTask(input.workspaceId, task.id, {
        extraDesignRefs,
        role: input.role,
      });
      const taskPoolId = task.poolId && task.poolId.trim() && task.poolId.trim() !== INBOX_PROJECT_ID
        ? task.poolId.trim()
        : null;
      const syncedParsed = synced.syncedDesignIds
        .map(ref => ({ ref, parsed: parseDesignRef(ref) }))
        .filter((entry): entry is { ref: string; parsed: { key: string; slug: string } } => Boolean(entry.parsed));
      if (syncedParsed.length > 0) {
        if (typeof runtime.links.linkInTx === "function") {
          const dataRoot = this.deps.rootDir ?? (runtime.links.file ? path.dirname(runtime.links.file) : pluginDataRoot(runtime.env));
          const dbPath = unifiedDbPath(dataRoot, runtime.env);
          await enqueueUnifiedDbWrite(dbPath, async () => {
            const db = this.deps.db ?? openUnifiedDb(dataRoot, runtime.env);
            withUnifiedTx(db, () => {
              for (const { ref, parsed } of syncedParsed) {
                if (taskPoolId) {
                  runtime.links.linkInTx(
                    { relation: "design_project", fromType: "design", fromId: ref, toType: "project", toId: taskPoolId },
                    db,
                  );
                }
                updateDesignMetaInTx(db, parsed.key, parsed.slug, {
                  noteId: task.id,
                  ...(taskPoolId ? { poolId: taskPoolId } : {}),
                });
              }
            });
          }).catch(() => undefined);
        } else {
          for (const { ref, parsed } of syncedParsed) {
            if (taskPoolId) {
              await runtime.links.setDesignProject(ref, taskPoolId).catch(() => undefined);
            }
            await updateDesignMeta(
              parsed.key,
              parsed.slug,
              { noteId: task.id, ...(taskPoolId ? { poolId: taskPoolId } : {}) },
              runtime.env,
            ).catch(() => undefined);
          }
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
        throw new AdminError(
          "VALIDATION_ERROR",
          `Invalid link endpoints for ${input.relation}: ${input.fromType} -> ${input.toType}`,
        );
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
      const adminOutbox = runtime.outbox ?? this.deps.outbox;
      const adminStateBus = runtime.stateBus ?? this.deps.stateBus;
      const observeHost = runtime.onHostObserved ?? this.deps.onHostObserved;

      if (input.relation === "space_project") {
        const existingEdges = await runtime.links.list({
          relation: "space_project",
          fromType: "space",
          fromId,
        });
        const alreadyLinked = existingEdges.some(edge => edge.toId === toId);
        const cleanFromId = fromId.trim();
        let enqueuedInTx = false;
        let emittedInTx = false;
        await runtime.links.setSpaceProject(fromId, toId, {
          inTx: db => {
            if (ctx.paseo && adminOutbox && cleanFromId && cleanFromId !== "*") {
              observeHost?.(ctx.paseo, cleanFromId);
              adminOutbox.enqueue(
                OUTBOX_KIND_WORKSPACE_SYNC_METADATA,
                { workspaceId: cleanFromId, patch: { [WORKSPACE_META_KEYS.POOL_ID]: toId } },
                { dedupeKey: `${OUTBOX_KIND_WORKSPACE_SYNC_METADATA}:space_project:${cleanFromId}`, db },
              );
              adminOutbox.enqueue(
                OUTBOX_KIND_WORKSPACE_SYNC_STATS,
                { workspaceId: cleanFromId, ...(ctx.workspaceId === cleanFromId && ctx.cwd ? { cwd: ctx.cwd } : {}) },
                { dedupeKey: `${OUTBOX_KIND_WORKSPACE_SYNC_STATS}:${cleanFromId}`, db },
              );
              enqueuedInTx = true;
            }
            registerAfterCommit(db, () => {
              emittedInTx = true;
              invalidateDaemonWorkspaceCache(cleanFromId);
              adminStateBus?.emit([cleanFromId, "*"], "link");
            });
          },
        });
        if (!enqueuedInTx) {
          if (ctx.paseo) {
            void syncWorkspaceMetadataSafe(ctx.paseo, fromId, {
              [WORKSPACE_META_KEYS.POOL_ID]: toId,
            }).catch(() => undefined);
          }
          if (!emittedInTx) {
            invalidateDaemonWorkspaceCache(cleanFromId);
            adminStateBus?.emit([fromId, "*"], "link");
          }
          triggerTaskStatsSync(runtime, ctx, [fromId]);
        } else if (!emittedInTx) {
          invalidateDaemonWorkspaceCache(cleanFromId);
          adminStateBus?.emit([fromId, "*"], "link");
        }
        const [edge] = await runtime.links.list({
          relation: "space_project",
          fromType: "space",
          fromId,
          toType: "project",
          toId,
        });
        return { edge, created: !alreadyLinked };
      }
      if (input.fromType === "design") fromId = (await resolveDesign(runtime, fromId, ctx)).designId;
      if (input.toType === "design") toId = (await resolveDesign(runtime, toId, ctx)).designId;
      const touchedSpaces: string[] = [];
      if (input.fromType === "space") touchedSpaces.push(fromId);
      else if (input.toType === "space") touchedSpaces.push(toId);
      else if (ctx.workspaceId) touchedSpaces.push(ctx.workspaceId);
      const cleanSpaces = [...new Set(touchedSpaces.map(ws => ws.trim()).filter(ws => ws && ws !== "*"))];
      let enqueuedInTx = false;
      let emittedInTx = false;
      let syncedDesignMetaInTx = false;
      const normalizedDesignPoolId =
        input.relation === "design_project"
          ? (toId.trim() && toId.trim() !== INBOX_PROJECT_ID ? toId.trim() : null)
          : undefined;
      if (input.relation === "design_project" && normalizedDesignPoolId === null) {
        const parsed = parseDesignRef(fromId);
        const existingProjectLinks = await runtime.links.list({
          relation: "design_project",
          fromType: "design",
          fromId,
        });
        for (const oldLink of existingProjectLinks) {
          await runtime.links.unlink({
            relation: "design_project",
            fromType: "design",
            fromId,
            toType: "project",
            toId: oldLink.toId,
          });
        }
        if (parsed) {
          await updateDesignMeta(parsed.key, parsed.slug, { poolId: null }, runtime.env).catch(() => undefined);
        }
        if (cleanSpaces.length) adminStateBus?.emit([...cleanSpaces, "*"], "link");
        else adminStateBus?.emitAll("link");
        triggerTaskStatsSync(runtime, ctx, cleanSpaces);
        return { link: null, created: false };
      }
      const result = await runtime.links.link(
        {
          relation: input.relation,
          fromType: input.fromType,
          fromId,
          toType: input.toType,
          toId,
          ...(input.role ? { role: input.role } : {}),
        },
        {
          inTx: db => {
            if (input.relation === "design_project" || input.relation === "design_task") {
              const parsed = parseDesignRef(fromId);
              if (parsed) {
                updateDesignMetaInTx(
                  db,
                  parsed.key,
                  parsed.slug,
                  input.relation === "design_project"
                    ? { poolId: normalizedDesignPoolId ?? null }
                    : { noteId: toId },
                );
                syncedDesignMetaInTx = true;
              }
            }
            if (ctx.paseo && adminOutbox && cleanSpaces.length > 0) {
              for (const wsId of cleanSpaces) {
                observeHost?.(ctx.paseo, wsId);
                adminOutbox.enqueue(
                  OUTBOX_KIND_WORKSPACE_SYNC_STATS,
                  { workspaceId: wsId, ...(ctx.workspaceId === wsId && ctx.cwd ? { cwd: ctx.cwd } : {}) },
                  { dedupeKey: `${OUTBOX_KIND_WORKSPACE_SYNC_STATS}:${wsId}`, db },
                );
              }
              enqueuedInTx = true;
            }
            registerAfterCommit(db, () => {
              emittedInTx = true;
              if (cleanSpaces.length) adminStateBus?.emit([...cleanSpaces, "*"], "link");
              else adminStateBus?.emitAll("link");
            });
          },
        },
      );
      if (!syncedDesignMetaInTx && (input.relation === "design_project" || input.relation === "design_task")) {
        const parsed = parseDesignRef(fromId);
        if (parsed) {
          await updateDesignMeta(
            parsed.key,
            parsed.slug,
            input.relation === "design_project" ? { poolId: normalizedDesignPoolId ?? null } : { noteId: toId },
            runtime.env,
          ).catch(() => undefined);
        }
      }
      if (!emittedInTx) {
        if (cleanSpaces.length) adminStateBus?.emit([...cleanSpaces, "*"], "link");
        else adminStateBus?.emitAll("link");
      }
      if (!enqueuedInTx) {
        triggerTaskStatsSync(runtime, ctx, cleanSpaces);
      }
      return result;
    }

    // unlink
    let fromId = input.fromId;
    let toId = input.toId;
    const fromIsTaskOrIdea =
      input.fromType === "task"
      || input.fromType === "idea"
      || (!input.fromType && input.relation === "idea_origin");
    const toIsTaskOrIdea =
      input.toType === "task"
      || input.toType === "idea"
      || (!input.toType && (input.relation === "design_task" || input.relation === "space_task"));
    if (fromIsTaskOrIdea && fromId) {
      if (isFullUuid(fromId)) {
        fromId = fromId.trim().toLowerCase();
      } else if (isShortUuidPrefix(fromId)) {
        fromId = (
          await resolveTaskId(runtime.boards, fromId, { includeDeleted: true }).catch(err => {
            if (err instanceof AdminError && err.code === "VALIDATION_ERROR") throw err;
            return { item: { id: fromId! } };
          })
        ).item.id;
      }
    }
    if (toIsTaskOrIdea && toId) {
      if (isFullUuid(toId)) {
        toId = toId.trim().toLowerCase();
      } else if (isShortUuidPrefix(toId)) {
        toId = (
          await resolveTaskId(runtime.boards, toId, { includeDeleted: true }).catch(err => {
            if (err instanceof AdminError && err.code === "VALIDATION_ERROR") throw err;
            return { item: { id: toId! } };
          })
        ).item.id;
      }
    }
    if (input.fromType === "design" && fromId) {
      fromId = (await resolveDesign(runtime, fromId, ctx).catch(() => ({ designId: fromId! }))).designId;
    }
    if (input.toType === "design" && toId) {
      toId = (await resolveDesign(runtime, toId, ctx).catch(() => ({ designId: toId! }))).designId;
    }
    const unlinkFilter = {
      ...(input.relation ? { relation: input.relation } : {}),
      ...(input.fromType ? { fromType: input.fromType } : {}),
      ...(fromId ? { fromId } : {}),
      ...(input.toType ? { toType: input.toType } : {}),
      ...(toId ? { toId } : {}),
    };
    const adminOutbox = runtime.outbox ?? this.deps.outbox;
    const adminStateBus = runtime.stateBus ?? this.deps.stateBus;
    const observeHost = runtime.onHostObserved ?? this.deps.onHostObserved;

    const preMatchedEdges = await runtime.links.list(unlinkFilter).catch(() => []);
    const preTouchedSpaces = new Set<string>();
    const preUnlinkedSpaceProjects = new Set<string>();
    const preTouchedDesigns = new Set<string>();
    if (ctx.workspaceId && ctx.workspaceId !== "*") preTouchedSpaces.add(ctx.workspaceId);
    for (const edge of preMatchedEdges) {
      if (edge.fromType === "space" && edge.fromId !== "*") preTouchedSpaces.add(edge.fromId);
      if (edge.toType === "space" && edge.toId !== "*") preTouchedSpaces.add(edge.toId);
      if (edge.relation === "space_project" && edge.fromType === "space" && edge.fromId !== "*") {
        preUnlinkedSpaceProjects.add(edge.fromId);
      }
      if (edge.fromType === "design" && (edge.relation === "design_project" || edge.relation === "design_task")) {
        preTouchedDesigns.add(edge.fromId);
      }
    }

    const enqueuedMetaInTx = new Set<string>();
    const enqueuedStatsInTx = new Set<string>();
    const syncedDesignsInTx = new Set<string>();
    let emittedInTx = false;
    const removed = await runtime.links.unlink(unlinkFilter, {
      inTx: db => {
        for (const ref of preTouchedDesigns) {
          const parsed = parseDesignRef(ref);
          if (!parsed) continue;
          const projRow = db
            .prepare("SELECT to_id FROM entity_links WHERE relation = 'design_project' AND from_type = 'design' AND from_id = ? LIMIT 1")
            .get(ref) as { to_id: string } | undefined;
          const taskRow = db
            .prepare("SELECT to_id FROM entity_links WHERE relation = 'design_task' AND from_type = 'design' AND from_id = ? ORDER BY rowid ASC LIMIT 1")
            .get(ref) as { to_id: string } | undefined;
          const nextPool = projRow?.to_id?.trim() && projRow.to_id.trim() !== INBOX_PROJECT_ID ? projRow.to_id.trim() : null;
          updateDesignMetaInTx(db, parsed.key, parsed.slug, {
            poolId: nextPool,
            noteId: taskRow?.to_id ?? null,
          });
          syncedDesignsInTx.add(ref);
        }
        if (ctx.paseo && adminOutbox) {
          for (const wsId of preUnlinkedSpaceProjects) {
            observeHost?.(ctx.paseo, wsId);
            adminOutbox.enqueue(
              OUTBOX_KIND_WORKSPACE_SYNC_METADATA,
              { workspaceId: wsId, patch: { [WORKSPACE_META_KEYS.POOL_ID]: null } },
              { dedupeKey: `${OUTBOX_KIND_WORKSPACE_SYNC_METADATA}:pool_clear:${wsId}`, db },
            );
            enqueuedMetaInTx.add(wsId);
          }
          for (const wsId of preTouchedSpaces) {
            observeHost?.(ctx.paseo, wsId);
            adminOutbox.enqueue(
              OUTBOX_KIND_WORKSPACE_SYNC_STATS,
              { workspaceId: wsId, ...(ctx.workspaceId === wsId && ctx.cwd ? { cwd: ctx.cwd } : {}) },
              { dedupeKey: `${OUTBOX_KIND_WORKSPACE_SYNC_STATS}:${wsId}`, db },
            );
            enqueuedStatsInTx.add(wsId);
          }
        }
        registerAfterCommit(db, () => {
          emittedInTx = true;
          for (const wsId of preUnlinkedSpaceProjects) invalidateDaemonWorkspaceCache(wsId);
          if (preTouchedSpaces.size > 0) adminStateBus?.emit([...preTouchedSpaces, "*"], "link");
          else adminStateBus?.emitAll("link");
        });
      },
    });
    const touchedDesigns = new Set<string>();
    const touchedSpaces = new Set<string>(["*", ...preTouchedSpaces]);
    const unlinkedSpaceProjects = new Set<string>(preUnlinkedSpaceProjects);
    if (ctx.workspaceId) touchedSpaces.add(ctx.workspaceId);
    for (const edge of removed.removedEdges) {
      if (edge.fromType === "space") touchedSpaces.add(edge.fromId);
      if (edge.toType === "space") touchedSpaces.add(edge.toId);
      if (edge.relation === "space_project" && edge.fromType === "space") {
        unlinkedSpaceProjects.add(edge.fromId);
      }
      if (edge.fromType === "design" && (edge.relation === "design_project" || edge.relation === "design_task")) {
        if (!syncedDesignsInTx.has(edge.fromId)) touchedDesigns.add(edge.fromId);
      }
    }
    const remainingUnlinkedSpaceProjects = [...unlinkedSpaceProjects].filter(wsId => wsId !== "*" && !enqueuedMetaInTx.has(wsId));
    if (ctx.paseo && remainingUnlinkedSpaceProjects.length > 0) {
      for (const wsId of remainingUnlinkedSpaceProjects) {
        invalidateDaemonWorkspaceCache(wsId);
        if (adminOutbox) {
          observeHost?.(ctx.paseo, wsId);
          try {
            const dataRoot = this.deps.rootDir ?? pluginDataRoot(runtime.env);
            const dbPath = unifiedDbPath(dataRoot, runtime.env);
            await enqueueUnifiedDbWrite(dbPath, async () => {
              const db = this.deps.db ?? openUnifiedDb(dataRoot, runtime.env);
              withUnifiedTx(db, () => {
                adminOutbox.enqueue(
                  OUTBOX_KIND_WORKSPACE_SYNC_METADATA,
                  { workspaceId: wsId, patch: { [WORKSPACE_META_KEYS.POOL_ID]: null } },
                  { dedupeKey: `${OUTBOX_KIND_WORKSPACE_SYNC_METADATA}:pool_clear:${wsId}`, db },
                );
              });
            });
            continue;
          } catch {
            // Fall through to best-effort metadata clear.
          }
        }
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
        await updateDesignMeta(
          parsed.key,
          parsed.slug,
          {
            poolId: index.projectByDesign.get(ref) ?? null,
            noteId: remainingTasks[0]?.taskId ?? null,
          },
          runtime.env,
        ).catch(() => undefined);
      }
    }
    const remainingStatsSpaces = [...touchedSpaces].filter(wsId => wsId !== "*" && !enqueuedStatsInTx.has(wsId));
    if (!emittedInTx || remainingStatsSpaces.length > 0) {
      if (touchedSpaces.size > 1) adminStateBus?.emit([...touchedSpaces], "link");
      else adminStateBus?.emitAll("link");
    }
    if (remainingStatsSpaces.length > 0) {
      triggerTaskStatsSync(runtime, ctx, remainingStatsSpaces);
    }
    return { removed: removed.removed };
  }
}
