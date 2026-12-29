import { randomUUID } from "node:crypto";
import type { z } from "zod";
import { INBOX_PROJECT_ID } from "../../shared/board";
import { effectiveItemPoolId, sanitizeDisplayTitle } from "../../shared/display-labels";
import { NO_REPO_ID, type LaunchRecord } from "../../shared/launch";
import { resolveTaskId, type AdminContext } from "../admin-service";
import { paseoHostGateway } from "../paseo-host-gateway";
import { getRuntimeConfig } from "../runtime-config";
import {
  buildManagedDispatchLabels,
  createAdminServiceForPaseo,
  fail,
  inspectLiveAgent,
  listLiveAgentsMap,
  ok,
  resolveAndVerifyCaller,
  resolveOptionalItemId,
  waitForDispatchReceipt,
  type CallerAgentContext,
  type CreateOrchestrationToolsOptions,
  type Paseo,
  type pmDispatchInputSchema,
  type pmLaunchStatusInputSchema,
} from "./context-injection";

export type PmDispatchInput = z.infer<typeof pmDispatchInputSchema>;
export type PmLaunchStatusInput = z.infer<typeof pmLaunchStatusInputSchema>;

/** Executes controlled orchestrator task dispatch (task creation, label synthesis, and Space launch). */
export async function executePmDispatch(
  input: PmDispatchInput,
  agent: CallerAgentContext,
  paseo: Paseo,
  options: CreateOrchestrationToolsOptions,
) {
  try {
    const callerLabels = await resolveAndVerifyCaller(agent, paseo, options.callerLabels);

    let itemId: string;
    let sourceProjectId: string;
    let noteRepoId: string | null = null;
    let targetProjectId: string | null = null;
    let rawTaskTitle: string | null = null;
    let taskPoolId: string | null | undefined = undefined;

    const taxonomyData = await options.taxonomy?.read?.().catch(() => null);

    if (!input.itemId && input.createTask) {
      // P1-9: Fail early before creating an orphan task when expectsCodeChange=true targets a projectless Space.
      if (input.expectsCodeChange === true) {
        const preEffectiveRepoId = input.repoId ?? input.createTask.repoId ?? undefined;
        if (preEffectiveRepoId === NO_REPO_ID) {
          return fail(
            "VALIDATION_ERROR: expectsCodeChange=true cannot be dispatched to a projectless non-git workspace; specify a repoId or set expectsCodeChange=false.",
          );
        }
        if (!preEffectiveRepoId && !input.createTask.parentId) {
          const preProjectId = input.createTask.projectId ?? null;
          const prePool = preProjectId && preProjectId !== INBOX_PROJECT_ID && taxonomyData?.pools
            ? (taxonomyData.pools.find(p => p.id === preProjectId) ?? null)
            : null;
          const preIsProjectless =
            (Boolean(prePool) && prePool!.repoIds.length === 0)
            || (!prePool && (preProjectId === INBOX_PROJECT_ID || !preProjectId));
          if (preIsProjectless) {
            return fail(
              "VALIDATION_ERROR: expectsCodeChange=true cannot be dispatched to a projectless non-git workspace; specify a repoId or set expectsCodeChange=false.",
            );
          }
        }
      }

      const adminCtx: AdminContext = {
        agentId: agent.id,
        workspaceId: null,
        parentAgentId: null,
        background: false,
        paseo: paseo as AdminContext["paseo"],
      };
      const created = await createAdminServiceForPaseo(paseo, options).mutateTask({
        action: "create",
        title: input.createTask.title,
        body: input.createTask.body ?? "",
        ...(input.createTask.projectId !== undefined ? { projectId: input.createTask.projectId } : {}),
        ...(input.createTask.repoId !== undefined ? { repoId: input.createTask.repoId } : {}),
        ...(input.createTask.parentId !== undefined ? { parentId: input.createTask.parentId } : {}),
        ...(input.createTask.workType !== undefined ? { workType: input.createTask.workType } : {}),
        ...(input.createTask.priority !== undefined ? { priority: input.createTask.priority } : {}),
        bindCurrentSpace: false,
      }, adminCtx);
      if (!created.task) {
        throw new Error("Failed to create task before dispatch");
      }
      itemId = created.task.id;
      sourceProjectId = input.sourceProjectId ?? created.task.projectId;
      noteRepoId = created.task.repoId ?? null;
      targetProjectId = created.task.projectId;
      rawTaskTitle = created.task.title ?? input.createTask.title ?? null;
      taskPoolId = created.task.poolId;
    } else {
      const resolved = await resolveOptionalItemId(options.boards, input.itemId);
      if (!resolved) {
        throw new Error("Either itemId or createTask must be provided");
      }
      itemId = resolved.itemId;
      sourceProjectId = input.sourceProjectId ?? resolved.projectId;
      noteRepoId = resolved.item.repoId ?? null;
      targetProjectId = resolved.projectId;
      rawTaskTitle = resolved.item.title ?? null;
      taskPoolId = resolved.item.poolId;
    }

    const effectivePoolId = effectiveItemPoolId({ poolId: taskPoolId, projectId: targetProjectId });
    const pool = effectivePoolId && taxonomyData?.pools
      ? (taxonomyData.pools.find(value => value.id === effectivePoolId) ?? null)
      : null;
    const poolName = pool
      ? sanitizeDisplayTitle(pool.name, { allowPlaceholder: true })
      : null;
    const cleanTaskTitle = sanitizeDisplayTitle(rawTaskTitle, { allowPlaceholder: false, maxLength: 48 });
    const receiptTitle = sanitizeDisplayTitle(rawTaskTitle, { allowPlaceholder: false, maxLength: 160 }) ?? cleanTaskTitle;
    const effectiveRepoId = input.repoId ?? noteRepoId ?? undefined;
    const isProjectlessTarget =
      effectiveRepoId === NO_REPO_ID
      || (
        !effectiveRepoId
        && (
          (Boolean(pool) && pool!.repoIds.length === 0)
          || (!pool && (targetProjectId === INBOX_PROJECT_ID || !targetProjectId))
        )
      );

    // P1-9: Reject code-change dispatch into projectless non-git workspaces.
    if (input.expectsCodeChange === true && isProjectlessTarget) {
      return fail(
        "VALIDATION_ERROR: expectsCodeChange=true cannot be dispatched to a projectless non-git workspace; specify a repoId or set expectsCodeChange=false.",
      );
    }

    // P1-3: Default projectless / design-stage dispatches to expectsCodeChange=false so StateReconciler never holds them back for missing git commits.
    const resolvedExpectsCodeChange =
      input.expectsCodeChange !== undefined
        ? input.expectsCodeChange
        : (isProjectlessTarget || input.stage === "design" ? false : undefined);

    const managedLabels = buildManagedDispatchLabels({
      callerLabels,
      itemId,
      taskTitle: rawTaskTitle,
      ...(resolvedExpectsCodeChange !== undefined ? { expectsCodeChange: resolvedExpectsCodeChange } : {}),
    });
    const launchId = `dispatch-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;

    const accepted = await options.orchestrateNote(
      {
        launchId,
        sourceProjectId,
        itemId,
        projectId: targetProjectId ?? INBOX_PROJECT_ID,
        ...(effectiveRepoId ? { repoId: effectiveRepoId } : {}),
        ...(input.profileId ? { profileId: input.profileId } : {}),
        ...(input.workflow ? { workflow: input.workflow } : {}),
        ...(input.stage ? { stage: input.stage } : {}),
        ...(input.brief ? { brief: input.brief } : {}),
      },
      paseo,
      {
        extraLabels: managedLabels,
        ...(!input.profileId ? { preferredProvider: "antigravity" } : {}),
      },
    );

    const settled = await waitForDispatchReceipt(options.launches, launchId, paseo, accepted);
    const workspaceId = settled.workspaceId ?? accepted.workspaceId ?? null;
    const agentId = settled.agentId ?? accepted.agentId ?? null;

    const queued = settled.stage === "queued";
    const workflowStage = settled.workflowStage ?? input.stage ?? settled.stage;
    const status = settled.stage;
    if (status === "started" || status === "queued") {
      try {
        options.onDispatched?.({ workspaceId, agentId, itemId, title: cleanTaskTitle });
      } catch { /* lifecycle hook must never break dispatch receipt */ }
    }
    const message =
      status === "started"
        ? `Dispatched task ${itemId} into workspace ${workspaceId ?? "(pending)"} (agent ${agentId ?? "(pending)"}).`
        : status === "queued"
          ? `Task ${itemId} queued in workspace ${workspaceId ?? "(pending)"} waiting for a free concurrent slot.`
          : settled.error
            ? `Dispatch ${status}: ${settled.error}`
            : `Dispatch status for task ${itemId}: ${status}`;

    const receipt = {
      launchId,
      itemId,
      title: receiptTitle,
      poolName,
      stage: workflowStage,
      workspaceId,
      agentId,
      queued,
      status,
      message,
    };
    if (status === "rejected") {
      return fail(message, receipt);
    }
    return ok(JSON.stringify(receipt, null, 2), receipt);
  } catch (error) {
    return fail(error);
  }
}

/** Queries launch records and enriches them with live agent status, permissions, and archived state. */
export async function executePmLaunchStatus(
  input: PmLaunchStatusInput,
  agent: CallerAgentContext,
  paseo: Paseo,
  options: CreateOrchestrationToolsOptions,
) {
  try {
    await resolveAndVerifyCaller(agent, paseo, options.callerLabels);

    await options.launches.reclaimQueued(paseo).catch(() => undefined);
    const resolvedItem = input.itemId
      ? await resolveTaskId(options.boards, input.itemId, { includeDeleted: true }).catch(() => null)
      : null;
    const filterItemId = resolvedItem?.item.id ?? input.itemId;

    let records: LaunchRecord[];
    if (input.launchId) {
      const [directReceipt, directRecord] = await Promise.all([
        options.launches.status(input.launchId, paseo),
        typeof options.launches.getRecordByLaunchId === "function"
          ? options.launches.getRecordByLaunchId(input.launchId)
          : options.launches.records().then(res => res.records.find(r => r.launchId === input.launchId) ?? null),
      ]);
      if (directRecord) {
        records = [{
          ...directRecord,
          ...(directReceipt ? {
            stage: directReceipt.stage,
            workspaceId: directReceipt.workspaceId ?? directRecord.workspaceId,
            agentId: directReceipt.agentId ?? directRecord.agentId,
            error: directReceipt.error,
          } : {}),
        }];
      } else if (directReceipt) {
        records = [{
          launchId: directReceipt.launchId,
          itemId: filterItemId ?? null,
          stage: directReceipt.stage,
          workspaceId: directReceipt.workspaceId,
          agentId: directReceipt.agentId,
          error: directReceipt.error,
          at: new Date((options.now ?? Date.now)()).toISOString(),
          archivedAt: null,
          ...(directReceipt.workflowStage ? { workflowStage: directReceipt.workflowStage } : {}),
        }];
      } else {
        records = [];
      }
    } else if (input.workspaceId && !filterItemId && typeof options.launches.inspectWorkspaceOwnership === "function") {
      const ownership = await options.launches.inspectWorkspaceOwnership(input.workspaceId);
      records = ownership.records;
    } else {
      const listed = await options.launches.records(filterItemId ? { itemId: filterItemId, paseo } : {});
      records = listed.records;
    }

    if (filterItemId) {
      records = records.filter(r => r.itemId === filterItemId);
    }
    if (input.workspaceId) {
      records = records.filter(r => r.workspaceId === input.workspaceId);
    }
    records = records.slice(0, 50);

    const liveAgents = await listLiveAgentsMap(paseo);
    const isTestEnv = getRuntimeConfig().isTest;
    const enriched = await Promise.all(records.map(async record => {
      let live = record.agentId ? (liveAgents.get(record.agentId) ?? null) : null;
      if (!live && record.agentId) {
        live = await inspectLiveAgent(paseo, record.agentId);
      }
      let daemonArchivedAt: string | null = null;
      if (!live && !record.archivedAt && record.workspaceId && !isTestEnv) {
        const daemonWs = await paseoHostGateway
          .hydrateWorkspace(undefined, record.workspaceId, { includeDaemonFallback: true })
          .catch(() => null);
        if (daemonWs?.archivedAt) {
          daemonArchivedAt = daemonWs.archivedAt;
        }
      }
      const queued = record.stage === "queued";
      const archivedAt = live?.archivedAt ?? record.archivedAt ?? daemonArchivedAt ?? null;
      const status = live?.status ?? (queued ? "queued" : archivedAt ? "archived" : record.stage);
      const pendingPermissionsCount = live?.pendingPermissionsCount ?? 0;
      return {
        launchId: record.launchId,
        itemId: record.itemId,
        workspaceId: record.workspaceId,
        agentId: record.agentId,
        launchStage: record.stage,
        workflowStage: record.workflowStage ?? null,
        bound: Boolean(record.bound),
        error: record.error,
        at: record.at,
        status,
        pendingPermissionsCount,
        archivedAt,
        queued,
      };
    }));

    const data = {
      total: enriched.length,
      launches: enriched,
      ...(input.launchId ? { launch: enriched[0] ?? null } : {}),
    };
    return ok(JSON.stringify(data, null, 2), data);
  } catch (error) {
    return fail(error);
  }
}
