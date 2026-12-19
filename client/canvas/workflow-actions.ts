import { approveDesign, discardRevision, handoffDesign, publishDesign, resolveDecision, startRevision, syncRevisionToDev } from "../../shared/canvas/rpc";
import type { DesignBaseline, DesignWorkflowFile } from "../../shared/canvas/design";
import type { CallRpc } from "./types";

/** Stateless RPC wrappers shared by the phone and desktop design workbenches. */

export interface WorkflowTarget {
  workspaceId: string;
  slug: string;
}

export function createRequestId(kind: string): string {
  return `${kind}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export async function approveDesignRpc(callRpc: CallRpc, input: WorkflowTarget & { acceptRecommendedDefaults?: boolean; syncedAgentId?: string }): Promise<{ workflow: DesignWorkflowFile; baseline: DesignBaseline }> {
  return callRpc(approveDesign, {
    workspaceId: input.workspaceId,
    slug: input.slug,
    requestId: createRequestId("approve"),
    ...(input.acceptRecommendedDefaults ? { acceptRecommendedDefaults: true } : {}),
    ...(input.syncedAgentId ? { syncedAgentId: input.syncedAgentId } : {}),
  });
}

export async function startRevisionRpc(callRpc: CallRpc, input: WorkflowTarget & { reason?: string }): Promise<DesignWorkflowFile> {
  const result = await callRpc(startRevision, {
    workspaceId: input.workspaceId,
    slug: input.slug,
    ...(input.reason ? { reason: input.reason } : {}),
  });
  return result.workflow;
}

export async function discardRevisionRpc(callRpc: CallRpc, input: WorkflowTarget): Promise<DesignWorkflowFile> {
  const result = await callRpc(discardRevision, {
    workspaceId: input.workspaceId,
    slug: input.slug,
    confirm: true,
    requestId: createRequestId("discard"),
  });
  return result.workflow;
}

export async function syncRevisionToDevRpc(callRpc: CallRpc, input: WorkflowTarget & { baselineVersion: string; targetAgentId?: string }): Promise<{ workflow: DesignWorkflowFile; syncedAgentId: string; sentMessagePreview: string }> {
  return callRpc(syncRevisionToDev, {
    workspaceId: input.workspaceId,
    slug: input.slug,
    baselineVersion: input.baselineVersion,
    requestId: createRequestId("sync"),
    ...(input.targetAgentId ? { targetAgentId: input.targetAgentId } : {}),
  });
}

export async function resolveDecisionRpc(callRpc: CallRpc, input: WorkflowTarget & { decisionId: string; chosenOptionId: string | null; resolutionNote?: string }): Promise<DesignWorkflowFile> {
  const result = await callRpc(resolveDecision, {
    workspaceId: input.workspaceId,
    slug: input.slug,
    decisionId: input.decisionId,
    chosenOptionId: input.chosenOptionId,
    ...(input.resolutionNote ? { resolutionNote: input.resolutionNote } : {}),
  });
  return result.workflow;
}

export async function publishDesignRpc(callRpc: CallRpc, input: WorkflowTarget & { title?: string }) {
  return callRpc(publishDesign, {
    workspaceId: input.workspaceId,
    slug: input.slug,
    ...(input.title ? { title: input.title } : {}),
  });
}

export async function handoffDesignRpc(callRpc: CallRpc, input: WorkflowTarget & { reportUrl?: string }): Promise<string> {
  const result = await callRpc(handoffDesign, {
    workspaceId: input.workspaceId,
    slug: input.slug,
    ...(input.reportUrl ? { reportUrl: input.reportUrl } : {}),
  });
  return result.prompt;
}
