import { randomUUID } from "node:crypto";
import path from "node:path";
import { t } from "../../shared/i18n";
import {
  WORKSPACE_META_KEYS,
  type ProjectActionTimelineData,
} from "../../shared/space-checklist-schema";
import type { Pool } from "../../shared/taxonomy-schema";
import {
  buildProjectActionCardTitle,
  emitProjectActionTimelineCard,
  enqueueWorkspaceOp,
  syncWorkspaceMetadataSafe,
  writePendingProjectAction,
  type PaseoWorkspaceSyncHost,
  type PendingProjectActionPayload,
} from "../workspace-sync";
import { nonEmptyString, sanitizePoolName } from "./classifier";
import {
  createOrFindPool,
  migrateSpaceEntitiesToPool,
  type AutoProjectDeps,
} from "./migration";

export interface PublishProjectActionCardInput {
  paseoHost: PaseoWorkspaceSyncHost | undefined;
  agentId: string | null;
  workspaceId: string;
  mode: ProjectActionTimelineData["mode"];
  cardKind: ProjectActionTimelineData["kind"];
  pendingKind: PendingProjectActionPayload["kind"];
  targetPoolId: string | null;
  targetPoolName: string;
  previousPoolId: string | null;
  previousPoolName: string | null;
  repoId: string | null;
  reason?: string;
  migrateSpaceTasks: boolean;
  migratedTasks: number;
  env?: Record<string, string | undefined>;
  rootDir?: string;
}

function resolveActionOutboxOptions(
  source: { env?: Record<string, string | undefined>; rootDir?: string; links?: { file?: string } },
): { env?: Record<string, string | undefined>; rootDir?: string } {
  const rootDir = source.rootDir
    ?? (typeof source.links?.file === "string" && source.links.file.trim() ? path.dirname(source.links.file) : undefined);
  return {
    ...(source.env ? { env: source.env } : {}),
    ...(rootDir ? { rootDir } : {}),
  };
}

/**
 * Emits a `project-action` interactive timeline card directly onto `agentId`, or queues it into
 * the SQLite `outbox_events` table so the Space's first opened agent flushes it cleanly.
 */
export async function publishProjectActionCard(input: PublishProjectActionCardInput): Promise<boolean> {
  const nowIso = new Date().toISOString();
  const actionId = randomUUID();
  const reason = input.reason?.slice(0, 400);
  const outboxOptions = resolveActionOutboxOptions(input);
  let cardAppended = false;
  if (input.agentId) {
    cardAppended = await emitProjectActionTimelineCard(input.paseoHost, input.agentId, {
      actionId,
      mode: input.mode,
      kind: input.cardKind,
      workspaceId: input.workspaceId,
      title: buildProjectActionCardTitle(input.mode, input.cardKind, input.targetPoolName),
      ...(reason ? { reason } : {}),
      targetPoolId: input.targetPoolId,
      targetPoolName: input.targetPoolName,
      previousPoolId: input.previousPoolId,
      previousPoolName: input.previousPoolName,
      repoId: input.repoId,
      migrateSpaceTasks: input.migrateSpaceTasks,
      migratedTasks: input.migratedTasks,
      at: nowIso,
    });
  }
  if (cardAppended) {
    await writePendingProjectAction(input.paseoHost, input.workspaceId, null, outboxOptions);
  } else {
    await writePendingProjectAction(
      input.paseoHost,
      input.workspaceId,
      {
        kind: input.pendingKind,
        targetPoolId: input.targetPoolId,
        targetPoolName: input.targetPoolName,
        previousPoolId: input.previousPoolId,
        previousPoolName: input.previousPoolName,
        repoId: input.repoId,
        reason: reason ?? "",
        createdAt: nowIso,
        actionId,
        mode: input.mode,
        cardKind: input.cardKind,
        migrateSpaceTasks: input.migrateSpaceTasks,
        migratedTasks: input.migratedTasks,
      },
      outboxOptions,
    );
  }
  return cardAppended;
}

/** Handles interactive 1-click action buttons (`confirm`, `undo`, `switch`, `dismiss`) on a project-action timeline card. */
export async function resolveSpaceProjectAction(
  deps: AutoProjectDeps,
  input: {
    workspaceId: string;
    operation: "confirm" | "undo" | "switch" | "dismiss";
    targetPoolId?: string | null;
    targetPoolName?: string;
    repoId?: string | null;
    previousPoolId?: string | null;
    migrateSpaceTasks?: boolean;
    paseo?: unknown;
  },
): Promise<{
  ok: true;
  workspaceId: string;
  poolId: string | null;
  poolName: string | null;
  createdPool: boolean;
  migratedTasks: number;
}> {
  const workspaceId = input.workspaceId.trim();
  if (!workspaceId) throw new Error(t("spaces.keyMissing"));

  const paseoHost = input.paseo as PaseoWorkspaceSyncHost | undefined;
  const outboxOptions = resolveActionOutboxOptions(deps);

  return enqueueWorkspaceOp(workspaceId, async () => {
    const migrateTasks = input.migrateSpaceTasks !== false;
    const currentTaxonomy = await deps.taxonomy.read();

    if (input.operation === "dismiss") {
      const currentPoolId = await deps.links.spaceProjectOf(workspaceId).catch(() => null);
      const currentPool = currentPoolId ? currentTaxonomy.pools.find(p => p.id === currentPoolId) ?? null : null;
      await writePendingProjectAction(paseoHost, workspaceId, null, outboxOptions);
      return {
        ok: true,
        workspaceId,
        poolId: currentPool?.id ?? null,
        poolName: currentPool?.name ?? null,
        createdPool: false,
        migratedTasks: 0,
      };
    }

    if (input.operation === "undo") {
      const currentPoolId = await deps.links.spaceProjectOf(workspaceId).catch(() => null);
      const requestedPrev = nonEmptyString(input.previousPoolId);
      const prevPool = requestedPrev ? currentTaxonomy.pools.find(p => p.id === requestedPrev) ?? null : null;
      const restoredPoolId = prevPool?.id ?? null;
      const restoredPoolName = prevPool?.name ?? null;
      await deps.links.setSpaceProject(workspaceId, restoredPoolId);
      await writePendingProjectAction(paseoHost, workspaceId, null, outboxOptions).catch(() => undefined);
      await syncWorkspaceMetadataSafe(paseoHost, workspaceId, {
        [WORKSPACE_META_KEYS.POOL_ID]: restoredPoolId,
        [WORKSPACE_META_KEYS.POOL_UNASSIGNED_BY_USER]: restoredPoolId === null ? true : null,
      });
      const migrated = input.migrateSpaceTasks === true && currentPoolId !== null && currentPoolId !== restoredPoolId
        ? await migrateSpaceEntitiesToPool(deps, workspaceId, prevPool, {
            onlyFromPoolIds: new Set<string | null>([currentPoolId]),
          })
        : { migratedTasks: 0, migratedDesigns: 0 };
      deps.stateBus?.emit([workspaceId, "*"], "link");
      return {
        ok: true,
        workspaceId,
        poolId: restoredPoolId,
        poolName: restoredPoolName,
        createdPool: false,
        migratedTasks: migrated.migratedTasks,
      };
    }

    // confirm or switch
    const previousPoolId = await deps.links.spaceProjectOf(workspaceId).catch(() => null);
    const requestedPoolId = nonEmptyString(input.targetPoolId);
    const requestedName = sanitizePoolName(input.targetPoolName);
    const repoIds = nonEmptyString(input.repoId) ? [input.repoId!.trim()] : [];

    let targetPool: Pool | null = null;
    let createdPool = false;

    if (requestedPoolId) {
      targetPool = currentTaxonomy.pools.find(p => p.id === requestedPoolId) ?? null;
      if (!targetPool && input.operation === "switch") {
        throw new Error(t("tree.poolMissing"));
      }
    }

    if (!targetPool && requestedName) {
      const ensured = await createOrFindPool(deps.taxonomy, { name: requestedName, repoIds });
      targetPool = ensured.pool;
      createdPool = ensured.created;
    }

    if (!targetPool && input.operation === "confirm") {
      throw new Error(t("tree.poolMissing"));
    }

    const nextPoolId = targetPool?.id ?? null;
    const nextPoolName = targetPool?.name ?? null;

    await deps.links.setSpaceProject(workspaceId, nextPoolId);
    await writePendingProjectAction(paseoHost, workspaceId, null, outboxOptions).catch(() => undefined);
    await syncWorkspaceMetadataSafe(paseoHost, workspaceId, {
      [WORKSPACE_META_KEYS.POOL_ID]: nextPoolId,
      [WORKSPACE_META_KEYS.POOL_UNASSIGNED_BY_USER]: nextPoolId === null ? true : null,
    });
    const migrated = migrateTasks
      ? await migrateSpaceEntitiesToPool(deps, workspaceId, targetPool, {
          onlyFromPoolIds: new Set<string | null>([previousPoolId, null]),
        })
      : { migratedTasks: 0, migratedDesigns: 0 };
    deps.stateBus?.emit([workspaceId, "*"], "link");

    return {
      ok: true,
      workspaceId,
      poolId: nextPoolId,
      poolName: nextPoolName,
      createdPool,
      migratedTasks: migrated.migratedTasks,
    };
  });
}
