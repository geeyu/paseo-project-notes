import { randomUUID } from "node:crypto";
import { INBOX_PROJECT_ID } from "../../shared/board";
import { NO_REPO_ID } from "../../shared/launch";
import { parseDesignRef } from "../../shared/links";
import { reconcileNowRpc, undoTaskTransitionRpc, watchWorkspaceStateSub } from "../../shared/reconcile";
import type { BoardItem } from "../../shared/schema";
import {
  WORKSPACE_META_KEYS,
  spaceDismissNeedsYouRpc,
  spaceInboxRpc,
  spaceResolveProjectActionRpc,
  spaceSetProjectRpc,
} from "../../shared/space-checklist";
import { t } from "../../shared/text";
import { syncSingleTaskDesignsToPool } from "../admin/board-ops";
import { resolveSpaceProjectAction } from "../auto-project";
import { invalidateDaemonWorkspaceCache } from "../daemon-rpc";
import { updateDesignMeta } from "../design-library";
import { registerClientChunks } from "../ui-chunk";
import { enqueueWorkspaceOp, syncWorkspaceMetadataSafe } from "../workspace-sync";
import type { PluginContainer } from "./container";

/**
 * Registers Space Inbox, project assignment, reconciliation, workspace-state subscription,
 * and client chunk distribution RPCs.
 */
export function registerSpaceRpcs(container: PluginContainer): void {
  const {
    handle,
    store,
    taxonomy,
    links,
    stateBus,
    launches,
    spaceInbox,
    reconciler,
    latestAgentOf,
    trackWorkspace,
    syncSpaceTaskStats,
  } = container;

  const emitSpaceState = (
    targets: string | readonly string[],
    kind: "board" | "link" | "attention",
  ): void => {
    const workspaceIds = Array.isArray(targets) ? [...targets] : [targets];
    stateBus.emit(workspaceIds, kind);
  };

  handle(watchWorkspaceStateSub, ({ workspaceId }, { push, signal }) => {
    const off = stateBus.subscribe(workspaceId, event => { push(event); });
    if (signal.aborted) { off(); return; }
    signal.addEventListener("abort", () => off(), { once: true });
    return off;
  });

  handle(reconcileNowRpc, async (input, { paseo }) => {
    if (input.scope === "workspace" && input.workspaceId) {
      trackWorkspace(input.workspaceId, input.agentId);
      let resolvedAgentId = input.agentId ?? latestAgentOf(input.workspaceId) ?? undefined;
      if (!resolvedAgentId) {
        const launchRes = await launches.records().catch(() => ({ records: [] as Array<{ workspaceId: string | null; agentId: string | null; archivedAt?: string | null }> }));
        resolvedAgentId = launchRes.records.find(r => r.workspaceId === input.workspaceId && r.agentId && !r.archivedAt)?.agentId ?? undefined;
      }
      return reconciler.reconcileWorkspace({
        workspaceId: input.workspaceId,
        ...(resolvedAgentId ? { agentId: resolvedAgentId } : {}),
        trigger: "manual",
        paseo,
        dryRun: input.dryRun,
      });
    }
    return reconciler.reconcileAll({ dryRun: input.dryRun, paseo });
  });

  handle(spaceResolveProjectActionRpc, async (input, { paseo }) => {
    const result = await resolveSpaceProjectAction(
      { taxonomy, links, boards: store, launches, stateBus },
      { ...input, paseo },
    );
    invalidateDaemonWorkspaceCache(input.workspaceId);
    syncSpaceTaskStats(paseo, input.workspaceId);
    return result;
  });

  handle(spaceSetProjectRpc, async ({ workspaceId, poolId, migrateSpaceTasks }, { paseo }) => {
    const normalizedPoolId = poolId && poolId.trim() && poolId !== INBOX_PROJECT_ID ? poolId.trim() : null;
    const tax = await taxonomy.read();
    const targetPool = normalizedPoolId ? tax.pools.find(p => p.id === normalizedPoolId) ?? null : null;
    if (normalizedPoolId && !targetPool) throw new Error(t("tree.poolMissing"));
    const migratedTasks = await enqueueWorkspaceOp(workspaceId, async () => {
      const previousPoolId = await links.spaceProjectOf(workspaceId).catch(() => null);
      await links.setSpaceProject(workspaceId, normalizedPoolId);
      let migrated = 0;
      const [linkIdx, launchTaskIds] = await Promise.all([
        links.snapshotIndex().catch(() => null),
        launches.taskIdsForWorkspace(workspaceId).catch(() => []),
      ]);
      if (migrateSpaceTasks) {
        const allowedSources = new Set<string | null>([previousPoolId, null]);
        const taskIds = new Set<string>([...(linkIdx?.tasksBySpace.get(workspaceId) ?? []), ...launchTaskIds]);
        if (taskIds.size > 0) {
          const fetched = await store.getItemsByIds(taskIds, { includeDeleted: false }).catch(() => new Map<string, { item: BoardItem; projectId: string }>());
          for (const found of fetched.values()) {
            if (found.item.deletedAt !== null || found.item.kind !== "task") continue;
            if ((found.item.lockedFields ?? []).includes("poolId")) continue;
            const currentItemPool = found.item.poolId ?? null;
            if (currentItemPool === normalizedPoolId || !allowedSources.has(currentItemPool)) continue;
            const repoLocked = (found.item.lockedFields ?? []).includes("repoId");
            const nextRepoPatch: { repoId?: string | null } = {};
            if (!repoLocked && targetPool) {
              const targetRepos = targetPool.repoIds ?? [];
              if (targetRepos.length > 0 && (!found.item.repoId || !targetRepos.includes(found.item.repoId))) {
                nextRepoPatch.repoId = targetRepos[0]!;
              } else if (targetRepos.length === 0 && found.item.repoId && found.item.repoId !== NO_REPO_ID) {
                nextRepoPatch.repoId = null;
              }
            }
            const written = await store.write({
              projectId: found.projectId,
              requestId: `space-set-project-${randomUUID()}`,
              operation: {
                type: "update",
                id: found.item.id,
                expectedRevision: found.item.revision,
                fields: { poolId: normalizedPoolId, ...nextRepoPatch, lastActor: "user" },
              },
            }, { deriveUserLocks: true }).catch(() => null);
            if (written) {
              migrated += 1;
              await syncSingleTaskDesignsToPool(links, found.item.id, normalizedPoolId).catch(() => undefined);
            }
          }
        }
      }
      // Also update Space-owned standalone designs (no tasks linked, belonging solely to this Space).
      for (const ref of linkIdx?.designsBySpace.get(workspaceId) ?? []) {
        const linkedTasks = linkIdx?.tasksByDesign.get(ref) ?? [];
        const linkedSpaces = linkIdx?.spacesByDesign.get(ref) ?? [];
        if (linkedTasks.length > 0 || linkedSpaces.some(ws => ws !== workspaceId)) continue;
        const parsed = parseDesignRef(ref);
        if (!parsed) continue;
        await updateDesignMeta(parsed.key, parsed.slug, { poolId: normalizedPoolId }).catch(() => undefined);
        await links.setDesignProject(ref, normalizedPoolId).catch(() => undefined);
      }
      await syncWorkspaceMetadataSafe(paseo, workspaceId, {
        [WORKSPACE_META_KEYS.POOL_ID]: normalizedPoolId,
        [WORKSPACE_META_KEYS.POOL_UNASSIGNED_BY_USER]: normalizedPoolId === null ? true : null,
        [WORKSPACE_META_KEYS.PENDING_PROJECT_ACTION]: null,
      }).catch(() => undefined);
      invalidateDaemonWorkspaceCache(workspaceId);
      if (migrated > 0) emitSpaceState([workspaceId, "*"], "board");
      emitSpaceState([workspaceId, "*"], "link");
      return migrated;
    });
    syncSpaceTaskStats(paseo, workspaceId);
    return { ok: true as const, workspaceId, poolId: normalizedPoolId, migratedTasks };
  });

  handle(spaceInboxRpc, (input, { paseo }) => {
    if (input.workspaceId) trackWorkspace(input.workspaceId);
    return spaceInbox.read(input, paseo);
  });

  handle(spaceDismissNeedsYouRpc, async ({ designRefs, archive }) => {
    const now = new Date().toISOString();
    let dismissedCount = 0;
    for (const ref of designRefs) {
      const parsed = parseDesignRef(ref);
      if (!parsed) continue;
      await updateDesignMeta(
        parsed.key,
        parsed.slug,
        archive ? { archived: true, dismissedNeedsYouAt: now } : { dismissedNeedsYouAt: now },
      ).catch(() => undefined);
      dismissedCount += 1;
    }
    emitSpaceState("*", "attention");
    return { ok: true as const, dismissedCount };
  });

  handle(undoTaskTransitionRpc, async (input, { paseo }) => {
    const res = await reconciler.undoTaskTransition({ ...input, paseo });
    const launchRes = await launches.records({ itemId: input.itemId }).catch(() => ({ records: [] as Array<{ workspaceId: string | null }> }));
    const extraSpaces = [...new Set(launchRes.records.map(r => r.workspaceId).filter((id): id is string => Boolean(id)))];
    if (extraSpaces.length > 0) {
      emitSpaceState([...extraSpaces, "*"], "board");
      for (const wsId of extraSpaces) syncSpaceTaskStats(paseo, wsId);
    }
    return res;
  });

  registerClientChunks({ handle });
}
