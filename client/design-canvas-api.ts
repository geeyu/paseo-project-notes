import type { PluginTheme } from "@getpaseo/plugin";
import { usePaseo, useRpc } from "@getpaseo/plugin/client";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo, type RefObject } from "react";
import {
  addComment,
  approveDesign,
  deleteComment,
  deleteDesign,
  discardRevision,
  editText,
  exportDesign,
  getDesign,
  getDesignVersion,
  getReport,
  handoffDesign,
  importDesign,
  listDesigns,
  markCommentsSent,
  moveArtboard,
  moveElement,
  publishDesign,
  renameDesign,
  resolveDecision,
  runDesignGate,
  saveTweaks,
  startRevision,
  submitReview,
  syncRevisionToDev,
  updateComment,
} from "../shared/canvas/rpc";
import type { DesignLibraryEntryView } from "../shared/report-schema";
import { reopenDecisionRpc, undoReconcileDesignRpc } from "../shared/reconcile";
import { readDashboardRpc } from "../shared/board";
import { launchOptionsRpc, orchestrateRpc, type LaunchReceipt } from "../shared/launch";
import { workflowsReadRpc } from "../shared/workflows";
import { implementStage } from "./workflow-form";
import type { DashboardData } from "./sync";
import type { CallRpc } from "./canvas/types";
import { invalidateDesignLibraryForHost, resolveCanvasHostId } from "./canvas/use-design-session";
import { queryKeys } from "./queries/keys";

/** The synthetic workspace id the canvas server resolves to this design's folder (live repository or snapshot library). */
export function canvasWorkspaceId(entry: Pick<DesignLibraryEntryView, "key" | "live">): string {
  return `${entry.live ? "pn:key" : "pn:snap"}:${entry.key}`;
}

export type QueuedAgentHost = {
  agents: {
    ref(id: string): {
      send(text: string, options?: { activeTurnBehavior?: "queue" | "interrupt" | "steer" }): Promise<void>;
    };
  };
};

const QUEUE_UNSUPPORTED_RE =
  /activeTurnBehavior|sourceAgentId|nonAgentMessageQueue|queue a message|Update the Paseo host|unrecognized|unknown\s+(?:key|option|field|param)|invalid\s+(?:option|argument|param)|unsupported|too many arguments|expected\s+1\s+argument/i;

/**
 * Sends a prompt to an agent using `activeTurnBehavior: "queue"` so canvas actions never interrupt a running turn.
 * Falls back to a plain `send(text)` only when an older Paseo host rejects the queue option.
 */
export async function sendAgentQueued(paseo: QueuedAgentHost, agentId: string, text: string): Promise<void> {
  const ref = paseo.agents.ref(agentId);
  try {
    await ref.send(text, { activeTurnBehavior: "queue" });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error ?? "");
    if (!QUEUE_UNSUPPORTED_RE.test(message)) throw error;
    await ref.send(text);
  }
}

/** New implementation agents reuse the latest non-internal agent, falling back to the first ready provider/agent from `launchOptionsRpc`. */
async function defaultAgentConfig(
  paseo: ReturnType<typeof usePaseo>,
  callRpc: CallRpc,
): Promise<{ provider: string; modeId?: string }> {
  try {
    const { entries } = await paseo.agents.list({ sort: [{ key: "created_at", direction: "desc" }], page: { limit: 20 } });
    const agent = entries.map(entry => entry.agent).find(candidate => !candidate.internal);
    if (agent) {
      return {
        provider: agent.model ? `${agent.provider}/${agent.model}` : agent.provider,
        ...(agent.currentModeId ? { modeId: agent.currentModeId } : {}),
      };
    }
  } catch {
    // Fall through to launchOptionsRpc discovery.
  }
  const options = await callRpc(launchOptionsRpc, {}).catch(() => null);
  const readyProviders = (options?.providers ?? []).filter(provider => provider.status === "ready");
  const readyIds = new Set(readyProviders.map(provider => provider.id));
  const configuredAgent = (options?.agents ?? []).find(
    candidate => Boolean(candidate.provider?.trim()) && (readyIds.size === 0 || readyIds.has(candidate.provider)),
  );
  if (configuredAgent) {
    return {
      provider: configuredAgent.model ? `${configuredAgent.provider}/${configuredAgent.model}` : configuredAgent.provider,
      ...(configuredAgent.modeId ? { modeId: configuredAgent.modeId } : {}),
    };
  }
  const provider = readyProviders[0] ?? options?.providers?.[0];
  if (provider) {
    const defaultModel = provider.models.find(model => model.isDefault) ?? provider.models[0];
    return {
      provider: defaultModel ? `${provider.id}/${defaultModel.id}` : provider.id,
      ...(provider.defaultModeId ? { modeId: provider.defaultModeId } : {}),
    };
  }
  throw new Error("No ready agent provider available");
}

interface NoteOrigin {
  projectId: string;
  repoId?: string;
}

/** Finds the note's board project and repository without trusting the shape of a dashboard reply. */
function findNoteOrigin(noteId: string, dashboard: unknown): NoteOrigin | null {
  if (!dashboard || typeof dashboard !== "object" || !("boards" in dashboard) || !Array.isArray(dashboard.boards)) return null;
  if ("unchanged" in dashboard && dashboard.unchanged === true) return null;
  for (const board of dashboard.boards) {
    if (!board || typeof board !== "object" || !("items" in board) || !Array.isArray(board.items)) continue;
    for (const item of board.items) {
      if (!item || typeof item !== "object") continue;
      if (!("id" in item) || item.id !== noteId || !("deletedAt" in item) || item.deletedAt !== null) continue;
      if (!("projectId" in item) || typeof item.projectId !== "string" || !item.projectId) continue;
      const repoId = "repoId" in item && typeof item.repoId === "string" && item.repoId ? item.repoId : undefined;
      return { projectId: item.projectId, ...(repoId ? { repoId } : {}) };
    }
  }
  return null;
}

export interface DesignCanvasViewProps {
  theme: PluginTheme;
  entry: DesignLibraryEntryView;
  /** Host identifier for TanStack Query cache isolation across multiple Paseo hosts (defaults to `"default"`). */
  hostId?: string;
  /** The conversation currently open in front of the canvas; takes precedence over a stale library agentId. */
  currentAgentId?: string | null;
  /** Narrow phone layout: use the mobile viewer (artboard tabs and controls sized for touch). */
  compact?: boolean;
  /** Close button shown in the mobile viewer toolbar when embedding as a dialog. */
  onClose?(): void;
  /** Rendered inside a dialog (native Modal already provides a header). */
  dialog?: boolean;
  /** Opens the chat of a newly started implementation agent. */
  openAgent?(agentId: string): void;
  onConnectionError?(message: string | null): void;
  /** Escape with nothing left for the canvas itself to cancel (e.g. closes the design dialog). */
  onEscape?(): void;
  /** RPC caller supplied by surfaces outside a contributed plugin surface (e.g. the chat footer). */
  rpc?: CallRpc;
  /** Opens this design directly on one attached report. */
  initialReportId?: string | null;
  /** Opens this design directly on one artboard (from a task detail's stage pill). */
  initialArtboardId?: string | null;
  /** Opens the design switcher (mobile overflow menu) when the host offers other designs. */
  onSwitchDesign?(): void;
  /** Renames the open design from the canvas top bar or overflow menu. */
  onRenameDesign?(): void;
  /** Whether the surrounding desktop modal is currently expanded fullscreen. */
  fullscreen?: boolean;
  /** Toggles fullscreen mode on the surrounding desktop design modal. */
  onToggleFullscreen?(): void;
}

export interface StartImplementationContext {
  hostId?: string | null;
  callRpc: CallRpc;
  paseo: ReturnType<typeof usePaseo>;
  translate(key: string, values?: Record<string, string>): string;
  agentId: string | null;
  workspaceId: string | null;
  live: boolean;
  noteId: string | null;
  noteProjectId: string | null;
  noteRepoId: string | null;
  openAgent?: (agentId: string) => void;
}

export type ExtraRpcEntry = readonly [unknown, (input: never) => Promise<unknown>];

/** Binds the design canvas RPC contracts against the host surface via `useRpc`. */
export function useDesignCanvasHostRpc(extra?: readonly ExtraRpcEntry[]): CallRpc {
  const callList = useRpc(listDesigns), callGet = useRpc(getDesign), callVersion = useRpc(getDesignVersion);
  const callDashboard = useRpc(readDashboardRpc), callWorkflows = useRpc(workflowsReadRpc), callOrchestrate = useRpc(orchestrateRpc), callLaunchOptions = useRpc(launchOptionsRpc);
  const callAddComment = useRpc(addComment), callUpdateComment = useRpc(updateComment), callDeleteComment = useRpc(deleteComment);
  const callMarkSent = useRpc(markCommentsSent), callMoveElement = useRpc(moveElement), callEditText = useRpc(editText);
  const callSaveTweaks = useRpc(saveTweaks), callMoveArtboard = useRpc(moveArtboard), callRename = useRpc(renameDesign);
  const callDelete = useRpc(deleteDesign), callExport = useRpc(exportDesign), callImport = useRpc(importDesign);
  const callPublish = useRpc(publishDesign), callHandoff = useRpc(handoffDesign);
  const callSubmitReview = useRpc(submitReview), callApprove = useRpc(approveDesign), callStartRevision = useRpc(startRevision);
  const callDiscardRevision = useRpc(discardRevision), callResolveDecision = useRpc(resolveDecision);
  const callReopenDecision = useRpc(reopenDecisionRpc), callUndoReconcile = useRpc(undoReconcileDesignRpc);
  const callRunDesignGate = useRpc(runDesignGate);
  const callSyncRevisionToDev = useRpc(syncRevisionToDev), callGetReport = useRpc(getReport);
  return useMemo<CallRpc>(() => {
    const calls = new Map<unknown, (input: never) => Promise<unknown>>([
      [listDesigns, callList], [getDesign, callGet], [getDesignVersion, callVersion],
      [addComment, callAddComment], [updateComment, callUpdateComment], [deleteComment, callDeleteComment],
      [markCommentsSent, callMarkSent], [moveElement, callMoveElement], [editText, callEditText],
      [saveTweaks, callSaveTweaks], [moveArtboard, callMoveArtboard], [renameDesign, callRename],
      [deleteDesign, callDelete], [exportDesign, callExport], [importDesign, callImport],
      [publishDesign, callPublish], [handoffDesign, callHandoff],
      [submitReview, callSubmitReview], [approveDesign, callApprove], [startRevision, callStartRevision],
      [discardRevision, callDiscardRevision], [resolveDecision, callResolveDecision],
      [reopenDecisionRpc, callReopenDecision], [undoReconcileDesignRpc, callUndoReconcile],
      [runDesignGate, callRunDesignGate],
      [syncRevisionToDev, callSyncRevisionToDev], [getReport, callGetReport],
      [readDashboardRpc, callDashboard], [workflowsReadRpc, callWorkflows], [orchestrateRpc, callOrchestrate], [launchOptionsRpc, callLaunchOptions],
      ...(extra ?? []),
    ]);
    return ((contract: { name: string }, input: unknown) => {
      const handler = calls.get(contract);
      if (!handler) return Promise.reject(new Error(`Unsupported RPC: ${contract.name}`));
      return handler(input as never);
    }) as CallRpc;
  }, [callList, callGet, callVersion, callAddComment, callUpdateComment, callDeleteComment, callMarkSent, callMoveElement, callEditText, callSaveTweaks, callMoveArtboard, callRename, callDelete, callExport, callImport, callPublish, callHandoff, callSubmitReview, callApprove, callStartRevision, callDiscardRevision, callResolveDecision, callReopenDecision, callUndoReconcile, callRunDesignGate, callSyncRevisionToDev, callGetReport, callDashboard, callWorkflows, callOrchestrate, callLaunchOptions, extra]);
}

/** Shared implementation-handoff action used by both the desktop workbench and mobile viewer. */
export function useStartImplementation(
  latest: RefObject<StartImplementationContext>,
): (input: { title: string; prompt: string }) => Promise<"agent" | "chat"> {
  const queryClient = useQueryClient();
  return useCallback(async ({ title, prompt }: { title: string; prompt: string }) => {
    const { workspaceId, agentId, noteId, noteProjectId, noteRepoId, paseo: current, callRpc: rpc, translate } = latest.current;
    const resolvedHostId = resolveCanvasHostId(latest.current.hostId);
    // An active conversation already has the design context: send the confirmed handoff to it, never open another Space/agent.
    if (agentId) {
      await sendAgentQueued(current, agentId, prompt);
      return "chat";
    }
    // A design that belongs to a note starts through the shared launch path: workflow stage, role preset, Space
    // concurrency queue and the note/launch labels all come from the same orchestration the board uses.
    if (noteId) {
      let origin: NoteOrigin | null = noteProjectId ? { projectId: noteProjectId, ...(noteRepoId ? { repoId: noteRepoId } : {}) } : null;
      if (!origin) {
        const dashKey = queryKeys.dashboard(resolvedHostId);
        for (const [, cached] of queryClient.getQueriesData<DashboardData>({ queryKey: dashKey })) {
          origin = findNoteOrigin(noteId, cached);
          if (origin) break;
        }
      }
      if (!origin) {
        try {
          origin = findNoteOrigin(noteId, await rpc(readDashboardRpc, {}));
        } catch {
          origin = null;
        }
      }
      if (origin) {
        const config = await rpc(workflowsReadRpc, {}).then(result => result.config).catch(() => null);
        const picked = config ? implementStage(config) : null;
        let result: LaunchReceipt | undefined;
        try {
          result = await rpc(orchestrateRpc, {
            launchId: `launch-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 11)}`,
            sourceProjectId: origin.projectId,
            itemId: noteId,
            projectId: origin.projectId,
            ...(origin.repoId ? { repoId: origin.repoId } : {}),
            ...(picked ? { workflow: picked.workflow, stage: picked.stage } : {}),
          });
        } catch (error) {
          const message = error instanceof Error ? error.message.trim() : String(error ?? "").trim();
          throw new Error(translate("handoffFailed", { error: message || translate("handoffEmptyResult") }));
        }
        if (!result || typeof result !== "object") throw new Error(translate("handoffFailed", { error: translate("handoffEmptyResult") }));
        if (result.error) throw new Error(result.error);
        void invalidateDesignLibraryForHost(queryClient, resolvedHostId);
        if (result.stage === "queued") return "agent";
        if (result.agentId) {
          latest.current.openAgent?.(result.agentId);
          return "agent";
        }
        if (result.stage === "rejected" || result.stage === "uncertain") throw new Error(translate("handoffFailed", { error: result.stage }));
        return "agent";
      }
    }
    // Designs not owned by a note (or a note that no longer exists) keep the unowned-canvas fallback.
    // Same Space as the design task: a separate implementation page opens, the design stays here to look back at.
    if (workspaceId) {
      try {
        const config = await defaultAgentConfig(current, rpc);
        const agent = await current.workspaces.ref(workspaceId).agents.create({
          config,
          title: translate("implementationTitle", { title }),
          // The label attaches the design tools, so the implementation agent can read the design and its comments.
          labels: { "design-canvas/enabled": "true" },
          prompt,
        });
        latest.current.openAgent?.(agent.id);
        void invalidateDesignLibraryForHost(queryClient, resolvedHostId);
        return "agent";
      } catch {
        throw new Error(translate(latest.current.live ? "noAgent" : "snapshotNoAgent"));
      }
    }
    throw new Error(translate(latest.current.live ? "noAgent" : "snapshotNoAgent"));
  }, [latest, queryClient]);
}
