import { randomUUID } from "node:crypto";
import type { z } from "zod";
import type { LaunchRecord } from "../../shared/launch";
import { resolveTaskId } from "../admin-service";
import { keyFromDirectory } from "../canvas/paths";
import { invalidateDaemonWorkspaceCache } from "../daemon-rpc";
import type { DeferredSend } from "../deferred-send";
import { checkWorkspaceArchiveSafety } from "../git-gate";
import { countActiveTasksForSpace } from "../lifecycle";
import { assertWorkspaceArchived } from "../spaces";
import {
  fail,
  inspectLiveAgent,
  LABEL_PARENT_AGENT_ID,
  listLiveAgentsMap,
  ok,
  resolveAndVerifyCaller,
  type CallerAgentContext,
  type CreateOrchestrationToolsOptions,
  type Paseo,
  type pmSpaceActionInputSchema,
} from "./context-injection";

export type PmSpaceActionInput = z.infer<typeof pmSpaceActionInputSchema>;

/** Executes controlled Space lifecycle & follow-up operations (`followup`, `archive`, `restore`, `cancel_queued`). */
export async function executePmSpaceAction(
  input: PmSpaceActionInput,
  agent: CallerAgentContext,
  paseo: Paseo,
  options: CreateOrchestrationToolsOptions,
) {
  try {
    await resolveAndVerifyCaller(agent, paseo, options.callerLabels);

    const resolvedItem = input.itemId
      ? await resolveTaskId(options.boards, input.itemId, { includeDeleted: true }).catch(() => null)
      : null;
    const resolvedItemId = resolvedItem?.item.id ?? input.itemId;

    // Avoid 500-record global truncation when locating the target launch record.
    let matchedRecord: LaunchRecord | undefined;
    if (input.launchId) {
      matchedRecord = typeof options.launches.getRecordByLaunchId === "function"
        ? (await options.launches.getRecordByLaunchId(input.launchId)) ?? undefined
        : (await options.launches.records()).records.find(r => r.launchId === input.launchId);
    } else if (resolvedItemId) {
      const itemRecords = (await options.launches.records({ itemId: resolvedItemId })).records;
      matchedRecord = itemRecords.find(r => !input.workspaceId || r.workspaceId === input.workspaceId);
    } else if (input.workspaceId && typeof options.launches.inspectWorkspaceOwnership === "function") {
      const wsOwn = await options.launches.inspectWorkspaceOwnership(input.workspaceId);
      matchedRecord = wsOwn.records.find(r => !r.archivedAt) ?? wsOwn.records[0];
    } else {
      const { records: allRecords } = await options.launches.records();
      matchedRecord = input.workspaceId
        ? allRecords.find(r => r.workspaceId === input.workspaceId && !r.archivedAt) ?? allRecords.find(r => r.workspaceId === input.workspaceId)
        : input.agentId
          ? allRecords.find(r => r.agentId === input.agentId)
          : undefined;
    }

    const targetLaunchId = input.launchId ?? matchedRecord?.launchId;
    const targetWorkspaceId = input.workspaceId ?? matchedRecord?.workspaceId ?? undefined;
    let targetAgentId = input.agentId ?? matchedRecord?.agentId ?? undefined;

    if (input.action === "followup") {
      const prompt = input.prompt?.trim() ?? "";
      if (!prompt) {
        return fail("VALIDATION_ERROR: followup requires a non-empty prompt");
      }
      if (!targetAgentId && targetWorkspaceId) {
        const liveMap = await listLiveAgentsMap(paseo);
        const candidate = [...liveMap.values()].find(
          a => a.workspaceId === targetWorkspaceId && !a.archivedAt && !a.labels?.[LABEL_PARENT_AGENT_ID],
        );
        targetAgentId = candidate?.id ?? options.extraAgentIdForWorkspace?.(targetWorkspaceId) ?? undefined;
      }
      if (!targetAgentId) {
        return fail("NOT_FOUND: Unable to resolve target agentId for followup");
      }

      // P0-1 & P0-6: Inspect live agent with unwrapped `{ agent, project }` SDK payload; fail closed when unavailable.
      const liveAgent = await inspectLiveAgent(paseo, targetAgentId);
      if (!liveAgent) {
        return fail(
          `INSPECT_FAILED: Unable to verify live status or pending permissions for target agent ${targetAgentId}; refusing blind followup injection.`,
          {
            ok: false,
            action: "followup",
            blocked: true,
            reason: "inspect_failed",
            agentId: targetAgentId,
            workspaceId: targetWorkspaceId ?? null,
          },
        );
      }
      if (liveAgent.archivedAt) {
        return fail(`AGENT_ARCHIVED: Target agent ${targetAgentId} is archived; call restore first`);
      }
      if (liveAgent.pendingPermissionsCount > 0 || liveAgent.hasPermissionNeedsYou) {
        const pendingCount = Math.max(1, liveAgent.pendingPermissionsCount);
        return fail(
          `BLOCKED_PENDING_PERMISSION: Target agent ${targetAgentId} has ${pendingCount} pending permission approval(s). Message injection is blocked; escalate to the human user first.`,
          {
            ok: false,
            action: "followup",
            blocked: true,
            reason: "pending_permission",
            agentId: targetAgentId,
            workspaceId: targetWorkspaceId ?? liveAgent.workspaceId ?? null,
            pendingPermissionsCount: pendingCount,
            requiresHumanApproval: true,
          },
        );
      }

      const behavior = input.activeTurnBehavior ?? "queue";
      const messageId = `orchestrator-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
      const agentRef = (paseo as unknown as {
        agents?: {
          ref?: (id: string) => {
            send?: (text: string, opts?: { activeTurnBehavior?: "queue" | "steer" | "interrupt"; messageId?: string }) => Promise<unknown>;
          } | null | undefined;
        };
      }).agents?.ref?.(targetAgentId);

      let deliveryMode: "direct" | "deferred" = "direct";
      if (typeof agentRef?.send === "function") {
        try {
          await agentRef.send(prompt, { activeTurnBehavior: behavior, messageId });
        } catch (sendError) {
          if (behavior === "queue" && options.deferred) {
            await options.deferred.enqueue(
              { agentId: targetAgentId, text: prompt, messageId, source: "pm_space_action" },
              paseo as unknown as Parameters<DeferredSend["enqueue"]>[1],
            );
            deliveryMode = "deferred";
          } else {
            throw sendError;
          }
        }
      } else if (behavior === "queue" && options.deferred) {
        await options.deferred.enqueue(
          { agentId: targetAgentId, text: prompt, messageId, source: "pm_space_action" },
          paseo as unknown as Parameters<DeferredSend["enqueue"]>[1],
        );
        deliveryMode = "deferred";
      } else {
        throw new Error(`Target agent handle does not support send(): ${targetAgentId}`);
      }

      const receipt = {
        ok: true,
        action: "followup" as const,
        agentId: targetAgentId,
        workspaceId: targetWorkspaceId ?? liveAgent.workspaceId ?? null,
        messageId,
        activeTurnBehavior: behavior,
        deliveryMode,
      };
      return ok(JSON.stringify(receipt, null, 2), receipt);
    }

    if (input.action === "archive") {
      if (!targetWorkspaceId) {
        return fail("VALIDATION_ERROR: archive requires workspaceId (or a launchId/itemId linked to a Space)");
      }

      if (agent.workspaceId && targetWorkspaceId === agent.workspaceId) {
        return fail(
          `FORBIDDEN_ARCHIVE: Refusing to archive caller's own workspace ${targetWorkspaceId}.`,
          {
            ok: false,
            action: "archive" as const,
            blocked: true,
            reason: "self_workspace",
            workspaceId: targetWorkspaceId,
            requiresHumanConfirmation: true,
          },
        );
      }

      const ownership = typeof options.launches.inspectWorkspaceOwnership === "function"
        ? await options.launches.inspectWorkspaceOwnership(targetWorkspaceId)
        : {
            workspaceId: targetWorkspaceId,
            records: (await options.launches.records()).records.filter(r => r.workspaceId === targetWorkspaceId),
            hasBoundRecord: false,
            hasManagedJournal: false,
            isPluginManaged: false,
            spaceEntry: null,
            linkedTaskIds: [],
          };

      if (!ownership.isPluginManaged) {
        return fail(
          `FORBIDDEN_ARCHIVE: Workspace ${targetWorkspaceId} is not a plugin-managed Space; refusing to archive external or unmanaged workspaces.`,
          {
            ok: false,
            action: "archive" as const,
            blocked: true,
            reason: "unmanaged_workspace",
            workspaceId: targetWorkspaceId,
            bound: ownership.hasBoundRecord,
            requiresHumanConfirmation: true,
          },
        );
      }

      if (ownership.hasBoundRecord || matchedRecord?.bound === true) {
        return fail(
          `ARCHIVE_BLOCKED: Workspace ${targetWorkspaceId} has manually bound task/space record(s) (bound=true); automated archiving is forbidden.`,
          {
            ok: false,
            action: "archive" as const,
            blocked: true,
            reason: "bound_workspace",
            workspaceId: targetWorkspaceId,
            bound: true,
            reasons: ["Workspace is manually bound (bound=true); automated archiving is forbidden"],
            requiresHumanConfirmation: true,
          },
        );
      }

      if (ownership.spaceEntry || ownership.linkedTaskIds.length > 1) {
        const activeTasks: Array<{ id: string; title: string; status: string }> = [];
        if (ownership.linkedTaskIds.length > 0 && typeof options.boards?.getItemsByIds === "function") {
          const found = await options.boards.getItemsByIds(ownership.linkedTaskIds, { includeDeleted: false }).catch(() => new Map());
          for (const entry of found.values()) {
            if (entry.item.kind === "task" && entry.item.deletedAt === null && entry.item.status !== "done") {
              activeTasks.push({ id: entry.item.id, title: entry.item.title, status: entry.item.status });
            }
          }
        }
        if (ownership.spaceEntry && activeTasks.length === 0) {
          const wfConfig = options.readWorkflowConfig ? await options.readWorkflowConfig().catch(() => null) : null;
          if (wfConfig && wfConfig.space.mode !== "per-task" && typeof options.boards?.readAll === "function") {
            const allBoards = await options.boards.readAll().catch(() => []);
            const activeCount = countActiveTasksForSpace(
              ownership.spaceEntry,
              allBoards,
              wfConfig.space.mode,
              new Set(ownership.linkedTaskIds),
            );
            if (activeCount > 0) {
              return fail(
                `ARCHIVE_BLOCKED: Shared Space ${targetWorkspaceId} still has ${activeCount} active task(s); complete or reassign them before archiving.`,
                {
                  ok: false,
                  action: "archive" as const,
                  blocked: true,
                  reason: "active_tasks_remain",
                  workspaceId: targetWorkspaceId,
                  activeTaskCount: activeCount,
                  requiresHumanConfirmation: true,
                },
              );
            }
          }
        }
        if (activeTasks.length > 0) {
          const label = ownership.spaceEntry ? "Shared Space" : "Space";
          return fail(
            `ARCHIVE_BLOCKED: ${label} ${targetWorkspaceId} still has ${activeTasks.length} active task(s): ${activeTasks.map(t => `${t.title} (${t.status})`).join(", ")}.`,
            {
              ok: false,
              action: "archive" as const,
              blocked: true,
              reason: "active_tasks_remain",
              workspaceId: targetWorkspaceId,
              activeTasks,
              requiresHumanConfirmation: true,
            },
          );
        }
      }

      const safety = await checkWorkspaceArchiveSafety({
        workspaceId: targetWorkspaceId,
        bound: false,
        paseo: paseo as unknown as Parameters<typeof checkWorkspaceArchiveSafety>[0]["paseo"],
        records: ownership.records,
        ...(options.checkGit ? { checkGit: options.checkGit } : {}),
      });

      if (!safety.safe) {
        const payload = {
          ok: false,
          action: "archive" as const,
          blocked: true,
          workspaceId: targetWorkspaceId,
          cwd: safety.cwd,
          bound: safety.bound,
          reasons: safety.reasons,
          dirtyFiles: safety.git?.dirtyFiles ?? [],
          untrackedFiles: safety.git?.untrackedFiles ?? [],
          unpushedCommits: safety.git?.unpushedCommits ?? [],
          compareRef: safety.git?.compareRef ?? null,
          stashCount: safety.git?.stashCount ?? 0,
          stashes: safety.git?.stashes ?? [],
          activeTurnAgents: safety.activeTurnAgents,
          requiresHumanConfirmation: true,
        };
        return fail(
          `ARCHIVE_BLOCKED: Refused to archive workspace ${targetWorkspaceId} without human confirmation: ${safety.reasons.join("; ")}`,
          payload,
        );
      }

      if (typeof options.designs?.statusForWorkspace === "function") {
        const cwdKey = safety.cwd && !safety.cwd.startsWith("pn:") ? keyFromDirectory(safety.cwd) : null;
        const designStatus = await options.designs
          .statusForWorkspace(targetWorkspaceId, cwdKey)
          .catch(() => null);
        const openDecisions =
          typeof designStatus?.totalOpenDecisions === "number"
            ? designStatus.totalOpenDecisions
            : (typeof designStatus?.design?.openDecisions === "number" ? designStatus.design.openDecisions : 0);
        if (openDecisions > 0) {
          return fail(
            `ARCHIVE_BLOCKED: Workspace ${targetWorkspaceId} has ${openDecisions} open design decision(s) awaiting human resolution; refusing to archive without confirmation.`,
            {
              ok: false,
              action: "archive" as const,
              blocked: true,
              reason: "open_design_decisions",
              workspaceId: targetWorkspaceId,
              openDecisions,
              requiresHumanConfirmation: true,
            },
          );
        }
      }

      let archivedAt = new Date((options.now ?? Date.now)()).toISOString();
      try {
        if (ownership.spaceEntry && options.spaces) {
          const archivedPages = ownership.records.filter(r => r.agentId && !r.bound).length;
          const archivedSpace = await options.spaces.archiveSpace(
            paseo,
            { key: ownership.spaceEntry.key },
            "orchestrator-archive",
            archivedPages,
          );
          archivedAt = archivedSpace?.updatedAt ?? archivedAt;
        } else {
          const archiveResult = await paseo.workspaces.ref(targetWorkspaceId).archive();
          if (!archiveResult.error && !archiveResult.archivedAt) {
            const warningMessages = (archiveResult.warnings ?? [])
              .map(w => w.message.trim())
              .filter(Boolean);
            const detail = warningMessages.join("; ") || "Workspace archive was blocked by warnings";
            return fail(
              `ARCHIVE_BLOCKED: Workspace ${targetWorkspaceId} archive blocked by warnings: ${detail}`,
              {
                ok: false,
                action: "archive" as const,
                blocked: true,
                reason: "archive_warnings",
                workspaceId: targetWorkspaceId,
                warnings: warningMessages.length > 0 ? warningMessages : [detail],
                requiresHumanConfirmation: true,
              },
            );
          }
          assertWorkspaceArchived(archiveResult);
          archivedAt = archiveResult.archivedAt ?? archivedAt;
        }
      } catch (archiveErr) {
        const errMsg = archiveErr instanceof Error ? archiveErr.message : String(archiveErr);
        const errObj = archiveErr && typeof archiveErr === "object"
          ? (archiveErr as { warnings?: unknown })
          : null;
        const hasWarningsField = Array.isArray(errObj?.warnings) && errObj.warnings.length > 0;
        const looksLikeArchiveWarnings =
          hasWarningsField
          || /archive(?:\s+was)?\s+blocked|blocked\s+by\s+warnings?|warnings?|未确认|未提交|设计决策/i.test(errMsg);
        if (looksLikeArchiveWarnings) {
          const warningList = hasWarningsField
            ? (errObj!.warnings as Array<{ message?: unknown } | string>)
                .map(w => (typeof w === "string" ? w : typeof w?.message === "string" ? w.message : ""))
                .map(s => s.trim())
                .filter(Boolean)
            : [errMsg];
          return fail(
            `ARCHIVE_BLOCKED: Workspace ${targetWorkspaceId} archive blocked by warnings: ${errMsg}`,
            {
              ok: false,
              action: "archive" as const,
              blocked: true,
              reason: "archive_warnings",
              workspaceId: targetWorkspaceId,
              warnings: warningList.length > 0 ? warningList : [errMsg],
              requiresHumanConfirmation: true,
            },
          );
        }
        throw archiveErr;
      }
      await options.launches.cancelQueuedInWorkspace(targetWorkspaceId).catch(() => undefined);
      for (const rec of ownership.records) {
        if (!rec.bound && !rec.archivedAt) {
          await options.launches.markArchived(rec.launchId, true).catch(() => undefined);
        }
      }
      invalidateDaemonWorkspaceCache(targetWorkspaceId);
      try {
        options.onWorkspaceArchived?.(targetWorkspaceId);
      } catch { /* lifecycle hook must never fail an already-committed archive */ }
      options.stateBus?.emit?.([targetWorkspaceId, "*"], "launch");
      const receipt = {
        ok: true,
        action: "archive" as const,
        workspaceId: targetWorkspaceId,
        archivedAt,
      };
      return ok(JSON.stringify(receipt, null, 2), receipt);
    }

    if (input.action === "restore") {
      const restored = await options.launches.restoreArchived({
        ...(targetLaunchId ? { launchId: targetLaunchId } : {}),
        ...(targetAgentId ? { agentId: targetAgentId } : {}),
        ...(targetWorkspaceId ? { workspaceId: targetWorkspaceId } : {}),
      });
      const payload = {
        ok: restored.restored,
        action: "restore" as const,
        restored: restored.restored,
        launchId: targetLaunchId ?? null,
        workspaceId: restored.workspaceId,
        agentId: restored.agentId,
      };
      if (!restored.restored) {
        return fail(`RESTORE_FAILED: Unable to restore archived Space or agent (workspaceId=${restored.workspaceId ?? "-"}, agentId=${restored.agentId ?? "-"})`, payload);
      }
      if (restored.workspaceId) {
        invalidateDaemonWorkspaceCache(restored.workspaceId);
        try {
          options.onWorkspaceRestored?.({ workspaceId: restored.workspaceId, agentId: restored.agentId });
        } catch { /* lifecycle hook must never fail an already-committed restore */ }
        options.stateBus?.emit?.([restored.workspaceId, "*"], "launch");
      }
      return ok(JSON.stringify(payload, null, 2), payload);
    }

    // action === "cancel_queued"
    let queuedLaunchId = input.launchId;
    if (!queuedLaunchId) {
      const candidateRecords = targetWorkspaceId && typeof options.launches.inspectWorkspaceOwnership === "function"
        ? (await options.launches.inspectWorkspaceOwnership(targetWorkspaceId)).records
        : (await options.launches.records(resolvedItemId ? { itemId: resolvedItemId } : {})).records;
      queuedLaunchId = candidateRecords.find(r =>
        r.stage === "queued"
        && (!resolvedItemId || r.itemId === resolvedItemId)
        && (!targetWorkspaceId || r.workspaceId === targetWorkspaceId),
      )?.launchId;
    }
    if (!queuedLaunchId) {
      return fail("NOT_FOUND: No queued launch found to cancel");
    }
    await options.launches.cancelQueued(queuedLaunchId);
    const payload = {
      ok: true,
      action: "cancel_queued" as const,
      launchId: queuedLaunchId,
    };
    return ok(JSON.stringify(payload, null, 2), payload);
  } catch (error) {
    return fail(error);
  }
}
