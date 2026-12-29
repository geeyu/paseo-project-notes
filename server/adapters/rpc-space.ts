import { INBOX_PROJECT_ID } from "../../shared/board";
import { parseDesignRef } from "../../shared/links";
import { reconcileNowRpc, undoTaskTransitionRpc, watchWorkspaceStateSub } from "../../shared/reconcile";
import {
  WORKSPACE_META_KEYS,
  spaceDismissNeedsYouRpc,
  spaceInboxRpc,
  spaceResolveProjectActionRpc,
  spaceSetProjectRpc,
  spaceTotalsRpc,
} from "../../shared/space-checklist";
import { t } from "../../shared/text";
import { migrateSpaceEntitiesToPool, resolveSpaceProjectAction } from "../auto-project";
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
      const { migratedTasks: migrated } = await migrateSpaceEntitiesToPool(
        { boards: store, links, launches, stateBus },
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
      await syncWorkspaceMetadataSafe(paseo, workspaceId, {
        [WORKSPACE_META_KEYS.POOL_ID]: normalizedPoolId,
        [WORKSPACE_META_KEYS.POOL_UNASSIGNED_BY_USER]: normalizedPoolId === null ? true : null,
        [WORKSPACE_META_KEYS.PENDING_PROJECT_ACTION]: null,
      }).catch(() => undefined);
      invalidateDaemonWorkspaceCache(workspaceId);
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

  handle(spaceTotalsRpc, (_input, { paseo }) => spaceInbox.readTotals(paseo));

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
