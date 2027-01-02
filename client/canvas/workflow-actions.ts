import {
  addManualArtboard,
  approveDesign,
  discardRevision,
  forkDesignVersion,
  handoffDesign,
  publishDesign,
  resolveDecision,
  saveDesignVersion,
  setPrimaryDesignVersion,
  startRevision,
  switchDesignVersion,
  syncRevisionToDev,
} from "../../shared/canvas/rpc";
import type { Artboard, ArtboardLayout, DesignBaseline, DesignVersionNode, DesignWorkflowFile } from "../../shared/canvas/design";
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

export async function resolveDecisionRpc(
  callRpc: CallRpc,
  input: WorkflowTarget & { decisionId: string; chosenOptionId: string | null; resolutionNote?: string },
): Promise<DesignWorkflowFile> {
  const result = await callRpc(resolveDecision, {
    workspaceId: input.workspaceId,
    slug: input.slug,
    decisionId: input.decisionId,
    chosenOptionId: input.chosenOptionId,
    ...(input.resolutionNote ? { resolutionNote: input.resolutionNote } : {}),
  });
  return result.workflow;
}

export async function resolveDecisionWithSyncRpc(
  callRpc: CallRpc,
  input: WorkflowTarget & { decisionId: string; chosenOptionId: string | null; resolutionNote?: string },
): Promise<{ workflow: DesignWorkflowFile; decisionSync?: { syncedCount: number; skippedLockedCount: number; handoverPrompt: string | null } }> {
  const result = await callRpc(resolveDecision, {
    workspaceId: input.workspaceId,
    slug: input.slug,
    decisionId: input.decisionId,
    chosenOptionId: input.chosenOptionId,
    ...(input.resolutionNote ? { resolutionNote: input.resolutionNote } : {}),
  });
  return {
    workflow: result.workflow,
    ...(result.decisionSync ? { decisionSync: result.decisionSync } : {}),
  };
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

export async function saveDesignVersionRpc(
  callRpc: CallRpc,
  input: WorkflowTarget & { label?: string; note?: string; approved?: boolean; branch?: string },
): Promise<{ versionNode: DesignVersionNode; workflow: DesignWorkflowFile }> {
  return callRpc(saveDesignVersion, {
    workspaceId: input.workspaceId,
    slug: input.slug,
    ...(input.label ? { label: input.label } : {}),
    ...(input.note ? { note: input.note } : {}),
    ...(input.approved !== undefined ? { approved: input.approved } : {}),
    ...(input.branch ? { branch: input.branch } : {}),
  });
}

export async function forkDesignVersionRpc(
  callRpc: CallRpc,
  input: WorkflowTarget & { fromVersionId?: string; branch: string; label?: string; note?: string },
): Promise<{ versionNode: DesignVersionNode; workflow: DesignWorkflowFile }> {
  return callRpc(forkDesignVersion, {
    workspaceId: input.workspaceId,
    slug: input.slug,
    ...(input.fromVersionId ? { fromVersionId: input.fromVersionId } : {}),
    branch: input.branch,
    ...(input.label ? { label: input.label } : {}),
    ...(input.note ? { note: input.note } : {}),
  });
}

export async function switchDesignVersionRpc(
  callRpc: CallRpc,
  input: WorkflowTarget & { versionId: string },
): Promise<{ activeVersion: DesignVersionNode; autoSavedVersion?: DesignVersionNode | null; workflow: DesignWorkflowFile }> {
  return callRpc(switchDesignVersion, {
    workspaceId: input.workspaceId,
    slug: input.slug,
    versionId: input.versionId,
  });
}

export async function setPrimaryDesignVersionRpc(
  callRpc: CallRpc,
  input: WorkflowTarget & { versionId: string },
): Promise<{ primaryVersionId: string; workflow: DesignWorkflowFile }> {
  return callRpc(setPrimaryDesignVersion, {
    workspaceId: input.workspaceId,
    slug: input.slug,
    versionId: input.versionId,
  });
}

export async function addManualArtboardRpc(
  callRpc: CallRpc,
  input: WorkflowTarget & { title: string; description?: string; layout?: ArtboardLayout; stageId?: string },
): Promise<{ artboard: Artboard; version: string }> {
  return callRpc(addManualArtboard, {
    workspaceId: input.workspaceId,
    slug: input.slug,
    title: input.title,
    ...(input.description ? { description: input.description } : {}),
    ...(input.layout ? { layout: input.layout } : {}),
    ...(input.stageId ? { stageId: input.stageId } : {}),
  });
}
