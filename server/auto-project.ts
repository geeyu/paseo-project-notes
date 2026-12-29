import { t } from "../shared/i18n";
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

/**
 * Tiered automatic Space -> logical project (pool) creation, binding, and mid-session switching.
 * - Unbound Space or `confidence === "high"`: applies immediately, syncs metadata, migrates unlocked Space tasks,
 *   and emits a 1-click undoable `mode: "applied"` timeline card when an agent is available (or persists
 *   `PENDING_PROJECT_ACTION` in workspace metadata so the first agent open flushes it).
 * - Already bound to a different project with `confidence === "low"`: makes zero mutations and emits a 1-click
 *   `mode: "proposal"` confirmation card (or queues `PENDING_PROJECT_ACTION` when no agent exists yet).
 */
export async function ensureSpaceProject(
  deps: AutoProjectDeps,
  input: EnsureSpaceProjectInput,
): Promise<EnsureSpaceProjectResult> {
  const workspaceId = input.workspaceId.trim();
  if (!workspaceId) {
    return {
      status: "skipped",
      poolId: null,
      poolName: null,
      previousPoolId: null,
      previousPoolName: null,
      createdPool: false,
      migratedTasks: 0,
      cardAppended: false,
    };
  }

  const paseoHost = input.paseo as PaseoWorkspaceSyncHost | undefined;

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

    // Explicit unbind (`poolId: null`): clear space_project and record POOL_UNASSIGNED_BY_USER so auto-binding stays silent.
    if (explicitUnassign) {
      const migrateTasks = input.migrateSpaceTasks !== false;
      await deps.links.setSpaceProject(workspaceId, null);
      await syncWorkspaceMetadataSafe(paseoHost, workspaceId, {
        [WORKSPACE_META_KEYS.POOL_ID]: null,
        [WORKSPACE_META_KEYS.POOL_UNASSIGNED_BY_USER]: true,
        [WORKSPACE_META_KEYS.PENDING_PROJECT_ACTION]: null,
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

    // Honor explicit user unassign/undo: never silently rebind when no explicit target was supplied.
    if (!hasExplicitTarget && wsCtx.metadata?.[WORKSPACE_META_KEYS.POOL_UNASSIGNED_BY_USER] === true) {
      return {
        status: "skipped",
        poolId: previousPoolId,
        poolName: previousPoolName,
        previousPoolId,
        previousPoolName,
        createdPool: false,
        migratedTasks: 0,
        cardAppended: false,
      };
    }

    const resolvedRepoId = nonEmptyString(input.repoId) ?? wsCtx.repoId;
    const resolvedCwd = nonEmptyString(input.cwd) ?? wsCtx.workspaceDirectory;
    const resolvedWorkspaceName = sanitizePoolName(input.workspaceName) ?? sanitizePoolName(wsCtx.workspaceName);
    const repoNameFromPaseo = sanitizePoolName(wsCtx.repoName) ?? cleanDirBasename(wsCtx.repoRootPath, deps.env);
    const gitRootName = await resolveGitWorktreeRepoName(resolvedCwd, deps.env);
    const cwdName = cleanDirBasename(resolvedCwd, deps.env);

    // When no explicit switch target was requested and the Space already has a valid pool binding, stay idempotent.
    if (!hasExplicitTarget && previousPool) {
      await syncWorkspaceMetadataSafe(paseoHost, workspaceId, {
        [WORKSPACE_META_KEYS.POOL_ID]: previousPool.id,
      });
      return {
        status: "already_bound",
        poolId: previousPool.id,
        poolName: previousPool.name,
        previousPoolId,
        previousPoolName,
        createdPool: false,
        migratedTasks: 0,
        cardAppended: false,
      };
    }

    // Internal / projectless managed directories stay unbound until explicitly assigned (real Git worktrees resolved via `.git` still proceed).
    if (
      !hasExplicitTarget
      && !resolvedRepoId
      && !gitRootName
      && (isInternalOrManagedPath(resolvedCwd, deps.env) || isPaseoWorktreePath(resolvedCwd, deps.env))
    ) {
      return {
        status: "skipped",
        poolId: previousPoolId,
        poolName: previousPoolName,
        previousPoolId,
        previousPoolName,
        createdPool: false,
        migratedTasks: 0,
        cardAppended: false,
      };
    }

    // 1. Target pool resolution priority: explicit poolId -> explicit name -> repoId -> cwd match.
    let matchedPool: Pool | null = null;
    if (explicitPoolId) {
      matchedPool = pools.find(pool => pool.id === explicitPoolId) ?? null;
      if (!matchedPool && !explicitName) {
        throw new Error(t("tree.poolMissing"));
      }
    }
    if (!matchedPool && explicitName) {
      matchedPool = findPoolByName(pools, explicitName);
    }
    if (!matchedPool && !hasExplicitTarget) {
      matchedPool =
        findUniquePoolByRepo(pools, resolvedRepoId)
        ?? findPoolByName(pools, repoNameFromPaseo)
        ?? findPoolByName(pools, gitRootName)
        ?? findPoolByName(pools, cwdName)
        ?? (resolvedRepoId ? findPoolByName(pools, resolvedWorkspaceName) : null);
    }

    // Explicit target resolves to the pool already bound to this Space.
    if (matchedPool && previousPool && matchedPool.id === previousPool.id) {
      await syncWorkspaceMetadataSafe(paseoHost, workspaceId, {
        [WORKSPACE_META_KEYS.POOL_ID]: previousPool.id,
        ...(hasExplicitTarget ? { [WORKSPACE_META_KEYS.POOL_UNASSIGNED_BY_USER]: null } : {}),
      });
      return {
        status: "already_bound",
        poolId: previousPool.id,
        poolName: previousPool.name,
        previousPoolId,
        previousPoolName,
        createdPool: false,
        migratedTasks: 0,
        cardAppended: false,
      };
    }

    // 2. Clean project name derivation when no existing pool matched.
    // Never synthesize a new project pool from an ad-hoc projectless chat title (`resolvedWorkspaceName`);
    // auto-creation requires an explicit target or a verified repository / non-managed directory name.
    const derivedName =
      matchedPool?.name
      ?? explicitName
      ?? repoNameFromPaseo
      ?? gitRootName
      ?? cwdName;

    if (!matchedPool && !derivedName) {
      return {
        status: "skipped",
        poolId: previousPoolId,
        poolName: previousPoolName,
        previousPoolId,
        previousPoolName,
        createdPool: false,
        migratedTasks: 0,
        cardAppended: false,
      };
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

    // 3. Low-confidence mid-session project switch -> emit proposal card without mutating persisted state.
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

    // 4. High-confidence or unbound Space -> create/bind pool immediately, sync metadata, migrate unlocked tasks.
    const repoIdsToBind = [...new Set([...(input.repoIds ?? []), ...(resolvedRepoId ? [resolvedRepoId] : [])].map(s => s.trim()).filter(Boolean))];
    let targetPool: Pool;
    let createdPool = false;

    if (matchedPool) {
      targetPool = matchedPool;
      // Bind explicit extra repoIds onto an existing matched pool when caller supplied `input.repoIds`.
      if (input.repoIds && input.repoIds.length > 0 && input.repoIds.some(id => !matchedPool!.repoIds.includes(id))) {
        const latest = await deps.taxonomy.read();
        const fresh = latest.pools.find(p => p.id === matchedPool!.id);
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
