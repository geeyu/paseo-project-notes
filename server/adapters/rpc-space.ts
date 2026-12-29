import { reconcileNowRpc, undoTaskTransitionRpc, watchWorkspaceStateSub } from "../../shared/reconcile";
import {
  spaceDismissNeedsYouRpc,
  spaceInboxRpc,
  spaceResolveProjectActionRpc,
  spaceSetProjectRpc,
  spaceTotalsRpc,
} from "../../shared/space-checklist";
import { registerClientChunks } from "../ui-chunk";
import type { PluginContainer } from "./container";

/**
 * Thin Space driving adapter delegating project assignment, action resolution, and blocker dismissal
 * to `SpaceBindingService` while hosting workspace-state subscriptions and reconciliation triggers.
 */
export function registerSpaceRpcs(container: PluginContainer): void {
  const {
    handle,
    stateBus,
    launches,
    spaceInbox,
    spaceBindingService,
    reconciler,
    latestAgentOf,
    trackWorkspace,
    syncSpaceTaskStats,
  } = container;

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

  handle(spaceResolveProjectActionRpc, (input, { paseo }) =>
    spaceBindingService.resolveProjectAction({ ...input, paseo }),
  );

  handle(spaceSetProjectRpc, ({ workspaceId, poolId, migrateSpaceTasks }, { paseo }) =>
    spaceBindingService.setSpaceProject({ workspaceId, poolId, migrateSpaceTasks, paseo }),
  );

  handle(spaceInboxRpc, (input, { paseo }) => {
    if (input.workspaceId) trackWorkspace(input.workspaceId);
    return spaceInbox.read(input, paseo);
  });

  handle(spaceTotalsRpc, (_input, { paseo }) => spaceInbox.readTotals(paseo));

  handle(spaceDismissNeedsYouRpc, ({ designRefs, archive }) =>
    spaceBindingService.dismissNeedsYou({ designRefs, archive }),
  );

  handle(undoTaskTransitionRpc, async (input, { paseo }) => {
    const res = await reconciler.undoTaskTransition({ ...input, paseo });
    const launchRes = await launches.records({ itemId: input.itemId }).catch(() => ({ records: [] as Array<{ workspaceId: string | null }> }));
    const extraSpaces = [...new Set(launchRes.records.map(r => r.workspaceId).filter((id): id is string => Boolean(id)))];
    if (extraSpaces.length > 0) {
      stateBus.emit([...extraSpaces, "*"], "board");
      for (const wsId of extraSpaces) syncSpaceTaskStats(paseo, wsId);
    }
    return res;
  });

  registerClientChunks({ handle });
}
