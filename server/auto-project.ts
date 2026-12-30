import path from "node:path";
import { effectiveItemPoolId } from "../shared/display-labels";
import { t } from "../shared/i18n";
import type { BoardItem } from "../shared/schema";
import {
  WORKSPACE_META_KEYS,
  type ProjectActionTimelineData,
} from "../shared/space-checklist-schema";
import type { Pool } from "../shared/taxonomy-schema";
import { isBotInternalWorkspaceMetadata } from "./paseo-host-gateway";
import { applyTaxonomyOperation } from "./taxonomy";
import {
  enqueueWorkspaceOp,
  syncWorkspaceMetadataSafe,
  syncWorkspaceTaskStatsMetadata,
  writePendingProjectAction,
  type PaseoWorkspaceSyncHost,
  type PendingProjectActionPayload,
} from "./workspace-sync";
import {
  cleanDirBasename,
  findLatestInteractiveAgentId,
  findPoolByName,
  findUniquePoolByRepo,
  inspectPaseoWorkspace,
  isInternalOrManagedPath,
  isManagedWorkspacePath,
  isPaseoWorktreePath,
  isPluginInternalPath,
  isPluginManagedWorkspaceFallbackPath,
  isUserManagedWorkspacePath,
  nonEmptyString,
  resolveGitWorktreeRepoName,
  sanitizePoolName,
  type PaseoWorkspaceContext,
  type PoolColor,
} from "./auto-project/classifier";
import {
  createOrFindPool,
  migrateSpaceEntitiesToPool,
  type AutoProjectDeps,
  type MigrateSpaceEntitiesOptions,
  type MigrateSpaceEntitiesResult,
} from "./auto-project/migration";
import {
  publishProjectActionCard,
  resolveSpaceProjectAction,
} from "./auto-project/timeline-actions";

export {
  isBotInternalWorkspaceMetadata,
  isInternalOrManagedPath,
  isManagedWorkspacePath,
  isPluginInternalPath,
  isPluginManagedWorkspaceFallbackPath,
  isUserManagedWorkspacePath,
  migrateSpaceEntitiesToPool,
  resolveSpaceProjectAction,
  syncWorkspaceMetadataSafe,
  syncWorkspaceTaskStatsMetadata,
  type AutoProjectDeps,
  type MigrateSpaceEntitiesOptions,
  type MigrateSpaceEntitiesResult,
  type PoolColor,
};

export interface EnsureSpaceProjectInput {
  workspaceId: string;
  poolId?: string | null;
  name?: string | null;
  color?: PoolColor;
  repoId?: string | null;
  repoIds?: string[];
  workspaceName?: string | null;
  cwd?: string | null;
  confidence?: "high" | "low";
  reason?: string;
  migrateSpaceTasks?: boolean;
  agentId?: string | null;
  emitCard?: boolean;
  paseo?: unknown;
  /** Optional override guards for testing or custom policy composition. */
  guards?: readonly AutoBindGuard[];
  /** Optional override resolver chain for testing or custom pool routing. */
  resolvers?: readonly PoolTargetResolver[];
}

export interface EnsureSpaceProjectResult {
  status:
    | "already_bound"
    | "bound"
    | "created_and_bound"
    | "switched"
    | "created_and_switched"
    | "proposed"
    | "skipped";
  poolId: string | null;
  poolName: string | null;
  previousPoolId: string | null;
  previousPoolName: string | null;
  createdPool: boolean;
  migratedTasks: number;
  cardAppended: boolean;
}

// ---------------------------------------------------------------------------
// 1. AutoBindGuard[] Specification Pattern
// ---------------------------------------------------------------------------

export type AutoBindGuardResult =
  | { allow: true }
  | {
      allow: false;
      reason: string;
      status?: EnsureSpaceProjectResult["status"];
      syncPoolMetadata?: boolean;
    };

export interface AutoBindGuardContext {
  readonly workspaceId: string;
  readonly hasExplicitTarget: boolean;
  readonly previousPool: Pool | null;
  readonly wsCtx: PaseoWorkspaceContext;
  readonly resolvedRepoId: string | null;
  readonly resolvedCwd: string | null;
  readonly gitRootName: string | null;
  readonly env?: Record<string, string | undefined>;
}

export interface AutoBindGuard {
  readonly id: string;
  evaluate(ctx: AutoBindGuardContext): AutoBindGuardResult;
}

/** Honors explicit user unassign/undo (`POOL_UNASSIGNED_BY_USER`) when no explicit target was supplied. */
export const userUnassignedGuard: AutoBindGuard = {
  id: "user-unassigned",
  evaluate(ctx) {
    if (!ctx.hasExplicitTarget && ctx.wsCtx.metadata?.[WORKSPACE_META_KEYS.POOL_UNASSIGNED_BY_USER] === true) {
      return { allow: false, reason: "user_unassigned", status: "skipped" };
    }
    return { allow: true };
  },
};

/** Keeps Spaces with an existing valid pool binding idempotent when no explicit switch was requested. */
export const alreadyBoundIdempotentGuard: AutoBindGuard = {
  id: "already-bound-idempotent",
  evaluate(ctx) {
    if (!ctx.hasExplicitTarget && ctx.previousPool) {
      return { allow: false, reason: "already_bound", status: "already_bound", syncPoolMetadata: true };
    }
    return { allow: true };
  },
};

/** Keeps internal/projectless managed directories unbound until explicitly assigned (real Git worktrees still proceed). */
export const managedOrInternalPathGuard: AutoBindGuard = {
  id: "managed-or-internal-path",
  evaluate(ctx) {
    if (
      !ctx.hasExplicitTarget
      && !ctx.resolvedRepoId
      && !ctx.gitRootName
      && (isInternalOrManagedPath(ctx.resolvedCwd, ctx.env) || isPaseoWorktreePath(ctx.resolvedCwd, ctx.env))
    ) {
      return { allow: false, reason: "managed_or_internal_path", status: "skipped" };
    }
    return { allow: true };
  },
};

export function createDefaultAutoBindGuards(): AutoBindGuard[] {
  return [userUnassignedGuard, alreadyBoundIdempotentGuard, managedOrInternalPathGuard];
}

export function evaluateAutoBindGuards(
  guards: readonly AutoBindGuard[],
  ctx: AutoBindGuardContext,
): AutoBindGuardResult {
  for (const guard of guards) {
    const verdict = guard.evaluate(ctx);
    if (!verdict.allow) return verdict;
  }
  return { allow: true };
}

// ---------------------------------------------------------------------------
// 2. PoolTargetResolver[] Chain of Responsibility
// ---------------------------------------------------------------------------

export interface PoolTargetResolution {
  matchedPool: Pool | null;
  derivedName: string | null;
  source: string;
}

export interface PoolResolveContext {
  readonly deps: AutoProjectDeps;
  readonly workspaceId: string;
  readonly pools: readonly Pool[];
  readonly explicitPoolId: string | null;
  readonly explicitName: string | null;
  readonly hasExplicitTarget: boolean;
  readonly wsCtx: PaseoWorkspaceContext;
  readonly resolvedRepoId: string | null;
  readonly repoNameFromPaseo: string | null;
  readonly gitRootName: string | null;
  readonly cwdName: string | null;
  readonly resolvedWorkspaceName: string | null;
}

export interface PoolTargetResolver {
  readonly id: string;
  resolve(ctx: PoolResolveContext): Promise<PoolTargetResolution | null> | PoolTargetResolution | null;
}

/** Step 1: Explicit target (`poolId` / `name`) or explicit workspace metadata `POOL_ID` link. */
export const explicitTargetPoolResolver: PoolTargetResolver = {
  id: "explicit-workspace-link",
  resolve(ctx) {
    if (ctx.explicitPoolId) {
      const matched = ctx.pools.find(pool => pool.id === ctx.explicitPoolId) ?? null;
      if (!matched && !ctx.explicitName) {
        throw new Error(t("tree.poolMissing"));
      }
      if (matched) {
        return { matchedPool: matched, derivedName: matched.name, source: "explicit_pool_id" };
      }
    }
    if (ctx.explicitName) {
      const matched = findPoolByName(ctx.pools, ctx.explicitName);
      return {
        matchedPool: matched,
        derivedName: matched?.name ?? ctx.explicitName,
        source: matched ? "explicit_name_match" : "explicit_name_new",
      };
    }
    if (!ctx.hasExplicitTarget) {
      const metaPoolId = nonEmptyString(ctx.wsCtx.metadata?.[WORKSPACE_META_KEYS.POOL_ID]);
      if (metaPoolId) {
        const matched = ctx.pools.find(pool => pool.id === metaPoolId) ?? null;
        if (matched) {
          return { matchedPool: matched, derivedName: matched.name, source: "explicit_workspace_link" };
        }
      }
    }
    return null;
  },
};

/** Step 2: Unambiguous canonical pool of active tasks already linked to this Space. */
export const taskPoolTargetResolver: PoolTargetResolver = {
  id: "task-pool",
  async resolve(ctx) {
    if (ctx.hasExplicitTarget) return null;
    const [linkIndex, launchTaskIds] = await Promise.all([
      ctx.deps.links.snapshotIndex().catch(() => null),
      ctx.deps.launches ? ctx.deps.launches.taskIdsForWorkspace(ctx.workspaceId).catch(() => []) : Promise.resolve([]),
    ]);
    const taskIds = [...new Set([
      ...(linkIndex?.tasksBySpace.get(ctx.workspaceId) ?? []),
      ...launchTaskIds,
    ])];
    if (taskIds.length === 0) return null;

    let itemsMap: Map<string, { item: BoardItem; projectId: string }>;
    if (typeof ctx.deps.boards.getItemsByIds === "function") {
      itemsMap = await ctx.deps.boards.getItemsByIds(taskIds, { includeDeleted: false }).catch(() => new Map());
    } else if (typeof ctx.deps.boards.getItem === "function") {
      const found = await Promise.all(taskIds.map(id => ctx.deps.boards.getItem(id).catch(() => null)));
      itemsMap = new Map();
      for (const entry of found) {
        if (entry && entry.item.deletedAt === null) itemsMap.set(entry.item.id, entry);
      }
    } else {
      return null;
    }

    const poolById = new Map(ctx.pools.map(pool => [pool.id, pool]));
    const matchedPoolIds = new Set<string>();
    for (const taskId of taskIds) {
      const entry = itemsMap.get(taskId);
      if (!entry || entry.item.deletedAt !== null || entry.item.kind !== "task") continue;
      const canonicalPoolId = effectiveItemPoolId(entry.item);
      if (canonicalPoolId && poolById.has(canonicalPoolId)) {
        matchedPoolIds.add(canonicalPoolId);
      }
    }
    if (matchedPoolIds.size === 1) {
      const onlyPoolId = [...matchedPoolIds][0]!;
      const matched = poolById.get(onlyPoolId)!;
      return { matchedPool: matched, derivedName: matched.name, source: "task_pool" };
    }
    return null;
  },
};

/** Step 3: Repository-to-pool mapping (`repoId`, Paseo repo name, or Git worktree main repo name). */
export const gitRepoPoolTargetResolver: PoolTargetResolver = {
  id: "git-repo-mapping",
  resolve(ctx) {
    if (ctx.hasExplicitTarget) return null;
    const matched =
      findUniquePoolByRepo(ctx.pools, ctx.resolvedRepoId)
      ?? findPoolByName(ctx.pools, ctx.repoNameFromPaseo)
      ?? findPoolByName(ctx.pools, ctx.gitRootName);
    if (!matched) return null;
    return { matchedPool: matched, derivedName: matched.name, source: "git_repo_mapping" };
  },
};

/**
 * Step 4: Heuristic match against ALREADY-EXISTING pools by non-managed directory name or
 * repo-backed workspace name. Never synthesizes or silently creates a new project pool.
 */
export const heuristicPoolTargetResolver: PoolTargetResolver = {
  id: "heuristic-match",
  resolve(ctx) {
    if (ctx.hasExplicitTarget) return null;
    const matched =
      findPoolByName(ctx.pools, ctx.cwdName)
      ?? (ctx.resolvedRepoId ? findPoolByName(ctx.pools, ctx.resolvedWorkspaceName) : null);
    if (matched) {
      return { matchedPool: matched, derivedName: matched.name, source: "heuristic_pool_match" };
    }
    return null;
  },
};

export function createDefaultPoolTargetResolvers(): PoolTargetResolver[] {
  return [
    explicitTargetPoolResolver,
    taskPoolTargetResolver,
    gitRepoPoolTargetResolver,
    heuristicPoolTargetResolver,
  ];
}

export async function resolvePoolTargetChain(
  resolvers: readonly PoolTargetResolver[],
  ctx: PoolResolveContext,
): Promise<PoolTargetResolution | null> {
  for (const resolver of resolvers) {
    const resolved = await resolver.resolve(ctx);
    if (resolved) return resolved;
  }
  return null;
}

// ---------------------------------------------------------------------------
// 3. Space Project Binding Orchestrator
// ---------------------------------------------------------------------------

function skippedResult(
  previousPoolId: string | null,
  previousPoolName: string | null,
  status: EnsureSpaceProjectResult["status"] = "skipped",
): EnsureSpaceProjectResult {
  return {
    status,
    poolId: previousPoolId,
    poolName: previousPoolName,
    previousPoolId,
    previousPoolName,
    createdPool: false,
    migratedTasks: 0,
    cardAppended: false,
  };
}

/**
 * Tiered automatic Space -> logical project (pool) creation, binding, and mid-session switching.
 * Uses `AutoBindGuard[]` specifications and an ordered `PoolTargetResolver[]` Chain of Responsibility.
 * `LinkStore.setSpaceProject` atomically updates both `entity_links(space_project)` and `workspaces.pool_id`
 * in SQLite WAL v2 (zero JSON mirrors or split `SpaceStore` drift).
 */
export async function ensureSpaceProject(
  deps: AutoProjectDeps,
  input: EnsureSpaceProjectInput,
): Promise<EnsureSpaceProjectResult> {
  const workspaceId = input.workspaceId.trim();
  if (!workspaceId) return skippedResult(null, null, "skipped");

  const paseoHost = input.paseo as PaseoWorkspaceSyncHost | undefined;
  const guards = input.guards ?? createDefaultAutoBindGuards();
  const resolvers = input.resolvers ?? createDefaultPoolTargetResolvers();
  const outboxRootDir = deps.rootDir
    ?? (typeof deps.links?.file === "string" && deps.links.file.trim() ? path.dirname(deps.links.file) : undefined);
  const outboxOptions = {
    ...(deps.env ? { env: deps.env } : {}),
    ...(outboxRootDir ? { rootDir: outboxRootDir } : {}),
  };

  return enqueueWorkspaceOp(workspaceId, async () => {
    const [taxonomy, currentLinkedPoolId, wsCtx] = await Promise.all([
      deps.taxonomy.read(),
      deps.links.spaceProjectOf(workspaceId).catch(() => null),
      inspectPaseoWorkspace(input.paseo, workspaceId, input.repoId),
    ]);
    const pools = taxonomy.pools;
    const previousPool = currentLinkedPoolId ? pools.find(pool => pool.id === currentLinkedPoolId) ?? null : null;
    const previousPoolId = previousPool?.id ?? null;
    const previousPoolName = previousPool?.name ?? null;

    const explicitPoolId = nonEmptyString(input.poolId);
    const explicitName = sanitizePoolName(input.name);
    const explicitUnassign = input.poolId === null && !explicitName;
    const hasExplicitTarget = Boolean(explicitPoolId || explicitName || explicitUnassign);

    // Explicit unbind (`poolId: null`): clear space_project (atomically clearing workspaces.pool_id)
    // and mark POOL_UNASSIGNED_BY_USER so auto-binding stays silent.
    if (explicitUnassign) {
      const migrateTasks = input.migrateSpaceTasks !== false;
      await deps.links.setSpaceProject(workspaceId, null);
      await writePendingProjectAction(paseoHost, workspaceId, null, outboxOptions).catch(() => undefined);
      await syncWorkspaceMetadataSafe(paseoHost, workspaceId, {
        [WORKSPACE_META_KEYS.POOL_ID]: null,
        [WORKSPACE_META_KEYS.POOL_UNASSIGNED_BY_USER]: true,
      });
      const migrated = previousPoolId !== null && migrateTasks
        ? await migrateSpaceEntitiesToPool(deps, workspaceId, null, {
            onlyFromPoolIds: new Set<string | null>([previousPoolId]),
          })
        : { migratedTasks: 0, migratedDesigns: 0 };
      deps.stateBus?.emit([workspaceId, "*"], "link");
      return {
        status: previousPool ? "switched" : "already_bound",
        poolId: null,
        poolName: null,
        previousPoolId,
        previousPoolName,
        createdPool: false,
        migratedTasks: migrated.migratedTasks,
        cardAppended: false,
      };
    }

    const resolvedRepoId = nonEmptyString(input.repoId) ?? wsCtx.repoId;
    const resolvedCwd = nonEmptyString(input.cwd) ?? wsCtx.workspaceDirectory;
    const resolvedWorkspaceName = sanitizePoolName(input.workspaceName) ?? sanitizePoolName(wsCtx.workspaceName);
    const repoNameFromPaseo = sanitizePoolName(wsCtx.repoName) ?? cleanDirBasename(wsCtx.repoRootPath, deps.env);
    const gitRootName = await resolveGitWorktreeRepoName(resolvedCwd, deps.env);
    const cwdName = cleanDirBasename(resolvedCwd, deps.env);

    // Stage 1: Evaluate AutoBindGuard[] specifications.
    const guardVerdict = evaluateAutoBindGuards(guards, {
      workspaceId,
      hasExplicitTarget,
      previousPool,
      wsCtx,
      resolvedRepoId,
      resolvedCwd,
      gitRootName,
      env: deps.env,
    });
    if (!guardVerdict.allow) {
      if (guardVerdict.syncPoolMetadata && previousPool) {
        await syncWorkspaceMetadataSafe(paseoHost, workspaceId, {
          [WORKSPACE_META_KEYS.POOL_ID]: previousPool.id,
        });
      }
      return skippedResult(previousPoolId, previousPoolName, guardVerdict.status ?? "skipped");
    }

    // Stage 2: Resolve target pool via ordered PoolTargetResolver[] Chain of Responsibility.
    const resolved = await resolvePoolTargetChain(resolvers, {
      deps,
      workspaceId,
      pools,
      explicitPoolId,
      explicitName,
      hasExplicitTarget,
      wsCtx,
      resolvedRepoId,
      repoNameFromPaseo,
      gitRootName,
      cwdName,
      resolvedWorkspaceName,
    });
    const matchedPool = resolved?.matchedPool ?? null;
    const derivedName = resolved?.derivedName ?? null;

    // Target resolves to the pool already bound to this Space.
    if (matchedPool && previousPool && matchedPool.id === previousPool.id) {
      await syncWorkspaceMetadataSafe(paseoHost, workspaceId, {
        [WORKSPACE_META_KEYS.POOL_ID]: previousPool.id,
        ...(hasExplicitTarget ? { [WORKSPACE_META_KEYS.POOL_UNASSIGNED_BY_USER]: null } : {}),
      });
      return skippedResult(previousPool.id, previousPool.name, "already_bound");
    }

    // Automatic classification (`!hasExplicitTarget`) MUST ONLY bind to an existing project pool;
    // when no existing pool matches with high confidence, leave the Space unassigned (`poolId: null`).
    if (!matchedPool && (!hasExplicitTarget || !derivedName)) {
      return skippedResult(previousPoolId, previousPoolName, "skipped");
    }

    const confidence = input.confidence ?? "high";
    const migrateTasks = input.migrateSpaceTasks !== false;
    const isSwitch = Boolean(previousPool && (!matchedPool || matchedPool.id !== previousPool.id));
    const shouldEmitCard = input.emitCard !== false && Boolean(input.paseo);
    const resolveAgent = async (): Promise<string | null> => {
      if (!shouldEmitCard) return null;
      const direct = nonEmptyString(input.agentId);
      if (direct) return direct;
      return findLatestInteractiveAgentId(input.paseo, workspaceId);
    };

    // Stage 3: Low-confidence mid-session switch -> emit proposal card without mutating persisted state.
    if (isSwitch && confidence === "low") {
      const cardKind: ProjectActionTimelineData["kind"] = matchedPool ? "switch_pool" : "create_and_switch_pool";
      const targetName = matchedPool?.name ?? derivedName!;
      const agentId = await resolveAgent();
      const cardAppended = shouldEmitCard
        ? await publishProjectActionCard({
            paseoHost,
            agentId,
            workspaceId,
            mode: "proposal",
            cardKind,
            pendingKind: "confirm_switch_pool",
            targetPoolId: matchedPool?.id ?? null,
            targetPoolName: targetName,
            previousPoolId,
            previousPoolName,
            repoId: resolvedRepoId,
            reason: input.reason,
            migrateSpaceTasks: migrateTasks,
            migratedTasks: 0,
            ...outboxOptions,
          })
        : false;
      return {
        status: "proposed",
        poolId: previousPoolId,
        poolName: previousPoolName,
        previousPoolId,
        previousPoolName,
        createdPool: false,
        migratedTasks: 0,
        cardAppended,
      };
    }

    // Stage 4: High-confidence or unbound Space -> create/bind pool atomically in SQLite, sync metadata, migrate unlocked tasks.
    const repoIdsToBind = [...new Set([...(input.repoIds ?? []), ...(resolvedRepoId ? [resolvedRepoId] : [])].map(s => s.trim()).filter(Boolean))];
    let targetPool: Pool;
    let createdPool = false;

    if (matchedPool) {
      targetPool = matchedPool;
      if (input.repoIds && input.repoIds.length > 0 && input.repoIds.some(id => !matchedPool.repoIds.includes(id))) {
        const latest = await deps.taxonomy.read();
        const fresh = latest.pools.find(p => p.id === matchedPool.id);
        if (fresh) {
          const merged = [...new Set([...fresh.repoIds, ...input.repoIds])].slice(0, 20);
          const updated = await deps.taxonomy.write(latest.revision, value =>
            applyTaxonomyOperation(value, { type: "pool.update", id: fresh.id, repoIds: merged }),
          ).catch(() => null);
          if (updated) targetPool = updated.pools.find(p => p.id === fresh.id) ?? targetPool;
        }
      }
    } else {
      const ensured = await createOrFindPool(deps.taxonomy, {
        name: derivedName!,
        ...(input.color ? { color: input.color } : {}),
        repoIds: repoIdsToBind,
      });
      targetPool = ensured.pool;
      createdPool = ensured.created;
    }

    await deps.links.setSpaceProject(workspaceId, targetPool.id);
    await syncWorkspaceMetadataSafe(paseoHost, workspaceId, {
      [WORKSPACE_META_KEYS.POOL_ID]: targetPool.id,
      ...(hasExplicitTarget ? { [WORKSPACE_META_KEYS.POOL_UNASSIGNED_BY_USER]: null } : {}),
    });

    const migrated = migrateTasks
      ? await migrateSpaceEntitiesToPool(deps, workspaceId, targetPool, {
          onlyFromPoolIds: isSwitch ? new Set<string | null>([previousPoolId, null]) : new Set<string | null>([null]),
        })
      : { migratedTasks: 0, migratedDesigns: 0 };

    deps.stateBus?.emit([workspaceId, "*"], "link");

    const cardKind: ProjectActionTimelineData["kind"] = isSwitch
      ? (createdPool ? "create_and_switch_pool" : "switch_pool")
      : (createdPool ? "auto_create_pool" : "auto_bind_pool");
    const pendingKind: PendingProjectActionPayload["kind"] = isSwitch
      ? "auto_switch_pool"
      : "auto_create_pool";
    const cardMigrateTasks = isSwitch ? migrateTasks : (migrateTasks && migrated.migratedTasks > 0);
    const agentId = await resolveAgent();
    const cardAppended = shouldEmitCard
      ? await publishProjectActionCard({
          paseoHost,
          agentId,
          workspaceId,
          mode: "applied",
          cardKind,
          pendingKind,
          targetPoolId: targetPool.id,
          targetPoolName: targetPool.name,
          previousPoolId,
          previousPoolName,
          repoId: resolvedRepoId,
          reason: input.reason,
          migrateSpaceTasks: cardMigrateTasks,
          migratedTasks: migrated.migratedTasks,
          ...outboxOptions,
        })
      : false;

    const status: EnsureSpaceProjectResult["status"] = isSwitch
      ? (createdPool ? "created_and_switched" : "switched")
      : (createdPool ? "created_and_bound" : "bound");

    return {
      status,
      poolId: targetPool.id,
      poolName: targetPool.name,
      previousPoolId,
      previousPoolName,
      createdPool,
      migratedTasks: migrated.migratedTasks,
      cardAppended,
    };
  });
}
