import { existsSync } from "node:fs";
import path from "node:path";
import { reconcileNowRpc, undoTaskTransitionRpc, watchWorkspaceStateSub } from "../../shared/reconcile";
import {
  spaceDismissNeedsYouRpc,
  spaceInboxRpc,
  spaceResolveProjectActionRpc,
  spaceSetProjectRpc,
  spaceTotalsRpc,
  spaceUnbindTaskRpc,
} from "../../shared/space-checklist";
import { registerClientChunks } from "../ui-chunk";
import { enqueueUnifiedDbWrite, openUnifiedDb, recordDomainEvent, unifiedDbPath, withUnifiedTx } from "../unified-db";
import type { PluginContainer } from "./container";

/**
 * Thin Space driving adapter delegating project assignment, action resolution, and blocker dismissal
 * to `SpaceBindingService` while hosting workspace-state subscriptions and reconciliation triggers.
 */
export function registerSpaceRpcs(container: PluginContainer): void {
  const {
    handle,
    stateBus,
    links,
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

  handle(spaceUnbindTaskRpc, async ({ workspaceId, itemId }, { paseo }) => {
    const cleanWsId = workspaceId.trim();
    const cleanItemId = itemId.trim();

    // 1. Remove matching `space_task` edge(s) from LinkStore.
    const { removed: unlinkedEdges } = await links.unlink({
      relation: "space_task",
      fromType: "space",
      fromId: cleanWsId,
      toType: "task",
      toId: cleanItemId,
    });

    // 2. Detach/unbind any LaunchRecord(s) matching (workspaceId, itemId) so `resolveSpaceTaskIds`
    //    no longer surfaces the task in this Space.
    let unboundLaunches = 0;
    const { records } = await launches.records({ itemId: cleanItemId }).catch(() => ({ records: [] }));
    const matching = records.filter(r => r.workspaceId === cleanWsId);
    const nonBoundIds: string[] = [];
    for (const record of matching) {
      if (record.bound === true) {
        try {
          await launches.unbind(record.launchId);
          unboundLaunches += 1;
        } catch {
          nonBoundIds.push(record.launchId);
        }
      } else {
        nonBoundIds.push(record.launchId);
      }
    }
    if (nonBoundIds.length > 0) {
      const dataRoot = path.dirname(links.file);
      const dbPath = unifiedDbPath(dataRoot);
      if (existsSync(dbPath)) {
        await enqueueUnifiedDbWrite(dbPath, async () => {
          const db = openUnifiedDb(dataRoot);
          const nowIso = new Date().toISOString();
          withUnifiedTx(db, () => {
            for (const launchId of nonBoundIds) {
              const row = db
                .prepare("SELECT payload_json FROM execution_runs WHERE launch_id = ? AND workspace_id = ? AND item_id = ?")
                .get(launchId, cleanWsId, cleanItemId) as { payload_json: string } | undefined;
              if (!row) continue;
              let nextPayloadJson = row.payload_json;
              try {
                const parsed = JSON.parse(row.payload_json) as Record<string, unknown>;
                if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                  parsed.workspaceId = null;
                  if ("spaceId" in parsed) parsed.spaceId = null;
                  nextPayloadJson = JSON.stringify(parsed);
                }
              } catch {
                /* keep existing payload_json if malformed */
              }
              const res = db
                .prepare(
                  "UPDATE execution_runs SET workspace_id = NULL, space_id = NULL, payload_json = ?, updated_at = ? WHERE launch_id = ?",
                )
                .run(nextPayloadJson, nowIso, launchId);
              if (Number(res.changes) > 0) {
                unboundLaunches += 1;
                recordDomainEvent(db, {
                  eventType: "execution_run.workspace_unbound",
                  aggregateType: "execution_run",
                  aggregateId: launchId,
                  actor: "user",
                  payload: { launchId, workspaceId: cleanWsId, itemId: cleanItemId },
                  createdAt: nowIso,
                });
              }
            }
          });
        });
      }
    }

    // 3. Emit launch state update and refresh Space task stats metadata.
    stateBus.emit([cleanWsId, "*"], "launch");
    syncSpaceTaskStats(paseo, cleanWsId);

    return { ok: true as const, unlinkedEdges, unboundLaunches };
  });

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
