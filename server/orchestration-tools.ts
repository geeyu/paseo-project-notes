import { defineAgentTool, type AgentToolDefinition } from "@getpaseo/plugin/server";
import { executePmSpaceAction } from "./orchestration/agent-tools";
import {
  pmDispatchInputSchema,
  pmLaunchStatusInputSchema,
  pmSpaceActionInputSchema,
  type CallerAgentContext,
  type CreateOrchestrationToolsOptions,
} from "./orchestration/context-injection";
import { executePmDispatch, executePmLaunchStatus } from "./orchestration/prompt-builder";

export {
  LABEL_DISPATCH_DEPTH,
  LABEL_EXPECTS_CODE_CHANGE,
  LABEL_IM_CONNECTION,
  LABEL_IM_POLICY_PROFILE,
  LABEL_IM_SUBAGENT,
  LABEL_MANAGED_BY,
  LABEL_NOTIFY_OWNER,
  LABEL_ORCHESTRATOR_BOT_ID,
  LABEL_PASEO_ROLE,
  LABEL_TASK_REF,
  LABEL_TASK_TITLE,
  LABEL_WAKE_OWNER,
  ORCHESTRATION_TOOL_NAMES,
  RESTRICTED_IM_POLICY_PROFILES,
  buildManagedDispatchLabels,
  isAuthorizedOrchestrator,
  isBotControlSession,
  isBotManagedWorker,
  isImSubagent,
  isRestrictedImSession,
  pmDispatchInputSchema,
  pmLaunchStatusInputSchema,
  pmSpaceActionInputSchema,
  type CreateOrchestrationToolsOptions,
  type OrchestrateNoteServerOptions,
} from "./orchestration/context-injection";

/**
 * Controlled orchestration toolset injected ONLY into authorized top-level orchestrator sessions
 * (`im/connection` or `paseo.role === "orchestrator"`, with strict `paseo.dispatch-depth` unset or `"0"`).
 * Deliberately side-car to `AdminService` so offline CLI, MCP, and regular 12-tool dev agents remain untouched.
 */
export function createOrchestrationTools(options: CreateOrchestrationToolsOptions): AgentToolDefinition[] {
  const pmDispatch = defineAgentTool({
    name: "pm_dispatch",
    title: "Dispatch a task into a managed Space",
    description:
      "Controlled orchestrator dispatch: optionally creates a task via AdminService, synthesizes server-enforced managed labels (dispatch-depth=1, wake/notify ownership), defaults to a ready antigravity (Gemini) profile when profileId is omitted, and launches or queues a Space session.",
    input: pmDispatchInputSchema,
    execute(input, { agent, paseo }) {
      return executePmDispatch(input, agent as CallerAgentContext, paseo, options);
    },
  });

  const pmLaunchStatus = defineAgentTool({
    name: "pm_launch_status",
    title: "Inspect launch & live agent status",
    description:
      "Inspect launch records by launchId, itemId, or workspaceId, enriched with each target agent's live runtime status, pendingPermissionsCount, archivedAt, and queued flag.",
    input: pmLaunchStatusInputSchema,
    execute(input, { agent, paseo }) {
      return executePmLaunchStatus(input, agent as CallerAgentContext, paseo, options);
    },
  });

  const pmSpaceAction = defineAgentTool({
    name: "pm_space_action",
    title: "Follow up, safely archive, restore, or cancel queued Space sessions",
    description:
      "Perform controlled Space operations: followup (Fail-Closed when live agent status cannot be inspected or target has pendingPermissions; defaults to activeTurnBehavior='queue'), archive (verifies plugin ownership, forbids self/bound/external Spaces, checks active tasks and read-only Git/turn safety gate, never forces), restore, or cancel_queued.",
    input: pmSpaceActionInputSchema,
    execute(input, { agent, paseo }) {
      return executePmSpaceAction(input, agent as CallerAgentContext, paseo, options);
    },
  });

  return [pmDispatch, pmLaunchStatus, pmSpaceAction];
}
