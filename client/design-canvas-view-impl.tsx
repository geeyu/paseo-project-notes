import type { PluginTheme } from "@getpaseo/plugin";
import { useAgent, usePaseo, useRpc } from "@getpaseo/plugin/client";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { Platform, View } from "react-native";
import type { CanvasApi, CanvasHandle } from "./canvas/canvas";
import { loadCanvasChunk } from "./canvas/load-canvas-chunk";
import type { DesignView } from "../shared/canvas/rpc";
import { currentLanguage } from "../shared/i18n";
import { pickZip } from "./canvas/files";
import { useCanvasTranslate } from "./canvas/translations";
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
import type { DesignLibraryEntryView } from "../shared/report";
import { reopenDecisionRpc, undoReconcileDesignRpc } from "../shared/reconcile";
import { getClientChunk } from "../shared/ui-chunk";
import { readDashboardRpc } from "../shared/board";
import { orchestrateRpc, type LaunchReceipt } from "../shared/launch";
import { newDesignPrompt } from "../shared/canvas/prompts";
import { workflowsReadRpc, type WorkflowConfig } from "../shared/workflows";
import { implementStage } from "./workflow-form";
import { MobileCanvasPanel } from "./canvas/mobile";
import { DesktopWorkspace } from "./canvas/desktop-workspace";
import type { DashboardData } from "./sync";
import type { CallRpc } from "./canvas/types";

/** The synthetic workspace id the canvas server resolves to this design's folder (live repository or snapshot library). */
export function canvasWorkspaceId(entry: Pick<DesignLibraryEntryView, "key" | "live">): string {
  return `${entry.live ? "pn:key" : "pn:snap"}:${entry.key}`;
}

type QueuedAgentHost = {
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

/** New implementation agents get the setup of the agent the user started last (same rule as design-canvas). */
async function defaultAgentConfig(paseo: ReturnType<typeof usePaseo>): Promise<{ provider: string; modeId?: string }> {
  const { entries } = await paseo.agents.list({ sort: [{ key: "created_at", direction: "desc" }], page: { limit: 20 } });
  const agent = entries.map(entry => entry.agent).find(candidate => !candidate.internal);
  if (!agent) return { provider: "claude" };
  return { provider: agent.model ? `${agent.provider}/${agent.model}` : agent.provider, ...(agent.currentModeId ? { modeId: agent.currentModeId } : {}) };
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

/**
 * The design canvas embedded in the project plugin's design page: same renderer, comments, run mode and
 * review stream as the design canvas plugin, mounted over the RPCs that live in this plugin now.
 */
export function DesignCanvasView(props: DesignCanvasViewProps) {
  if (props.rpc) return <DesignCanvasViewBody {...props} callRpc={props.rpc} />;
  return <DesignCanvasViewWithHostRpc {...props} />;
}

function DesignCanvasViewWithHostRpc(props: DesignCanvasViewProps) {
  const callList = useRpc(listDesigns), callGet = useRpc(getDesign), callVersion = useRpc(getDesignVersion);
  const callDashboard = useRpc(readDashboardRpc), callWorkflows = useRpc(workflowsReadRpc), callOrchestrate = useRpc(orchestrateRpc);
  const callAddComment = useRpc(addComment), callUpdateComment = useRpc(updateComment), callDeleteComment = useRpc(deleteComment);
  const callMarkSent = useRpc(markCommentsSent), callMoveElement = useRpc(moveElement), callEditText = useRpc(editText);
  const callSaveTweaks = useRpc(saveTweaks), callMoveArtboard = useRpc(moveArtboard), callRename = useRpc(renameDesign);
  const callDelete = useRpc(deleteDesign), callExport = useRpc(exportDesign), callImport = useRpc(importDesign);
  const callPublish = useRpc(publishDesign), callHandoff = useRpc(handoffDesign);
  const callSubmitReview = useRpc(submitReview), callApprove = useRpc(approveDesign), callStartRevision = useRpc(startRevision);
  const callDiscardRevision = useRpc(discardRevision), callResolveDecision = useRpc(resolveDecision);
  const callReopenDecision = useRpc(reopenDecisionRpc), callUndoReconcile = useRpc(undoReconcileDesignRpc);
  const callRunDesignGate = useRpc(runDesignGate);
  const callSyncRevisionToDev = useRpc(syncRevisionToDev), callGetReport = useRpc(getReport), callGetClientChunk = useRpc(getClientChunk);
  const callRpc = useMemo<CallRpc>(() => {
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
      [readDashboardRpc, callDashboard], [workflowsReadRpc, callWorkflows], [orchestrateRpc, callOrchestrate],
      [getClientChunk, callGetClientChunk],
    ]);
    return ((contract: { name: string }, input: unknown) => {
      const handler = calls.get(contract);
      if (!handler) return Promise.reject(new Error(`Unsupported RPC: ${contract.name}`));
      return handler(input as never);
    }) as CallRpc;
  }, [callList, callGet, callVersion, callAddComment, callUpdateComment, callDeleteComment, callMarkSent, callMoveElement, callEditText, callSaveTweaks, callMoveArtboard, callRename, callDelete, callExport, callImport, callPublish, callHandoff, callSubmitReview, callApprove, callStartRevision, callDiscardRevision, callResolveDecision, callReopenDecision, callUndoReconcile, callRunDesignGate, callSyncRevisionToDev, callGetReport, callDashboard, callWorkflows, callOrchestrate, callGetClientChunk]);
  return <DesignCanvasViewBody {...props} callRpc={callRpc} />;
}

function DesignCanvasViewBody({ theme, entry, currentAgentId, openAgent, onConnectionError, onEscape, compact = false, onClose, dialog = false, callRpc, initialReportId, initialArtboardId, onSwitchDesign, onRenameDesign, fullscreen, onToggleFullscreen }: DesignCanvasViewProps & { callRpc: CallRpc }) {
  const workspaceId = canvasWorkspaceId(entry);
  const translate = useCanvasTranslate();
  const effectiveAgentId = currentAgentId ?? entry.agentId ?? null;
  const paseo = usePaseo();
  const agentStatus = useAgent(effectiveAgentId ?? "", agent => ({ status: agent.status }))?.status ?? null;
  const queryClient = useQueryClient();
  const hostRef = useRef<View>(null);
  const handleRef = useRef<CanvasHandle | null>(null);
  const latest = useRef({ onEscape, callRpc, paseo, translate, agentId: effectiveAgentId, workspaceId: entry.workspaceId ?? null, live: entry.live === true, noteId: entry.noteId ?? null, noteProjectId: entry.noteProjectId ?? null, noteRepoId: entry.noteRepoId ?? null, openAgent, onConnectionError });
  latest.current = { onEscape, callRpc, paseo, translate, agentId: effectiveAgentId, workspaceId: entry.workspaceId ?? null, live: entry.live === true, noteId: entry.noteId ?? null, noteProjectId: entry.noteProjectId ?? null, noteRepoId: entry.noteRepoId ?? null, openAgent, onConnectionError };

  const api = useMemo<CanvasApi>(() => ({
    listDesigns: () => latest.current.callRpc(listDesigns, { workspaceId }),
    getDesign: (slug) => latest.current.callRpc(getDesign, { workspaceId, slug }),
    getDesignVersion: async (slug) => (await latest.current.callRpc(getDesignVersion, { workspaceId, slug })).version,
    addComment: async (slug, body, anchor) => {
      const { comment } = await latest.current.callRpc(addComment, { workspaceId, slug, body, anchor });
      queryClient.setQueryData<DesignView>(["project-notes", "canvas-design", workspaceId, slug], previous =>
        previous ? { ...previous, comments: [...previous.comments, comment] } : previous,
      );
      return comment;
    },
    updateComment: async (slug, id, patch) => {
      const { comment } = await latest.current.callRpc(updateComment, { workspaceId, slug, id, ...patch });
      queryClient.setQueryData<DesignView>(["project-notes", "canvas-design", workspaceId, slug], previous =>
        previous ? { ...previous, comments: previous.comments.map(item => (item.id === comment.id ? comment : item)) } : previous,
      );
      return comment;
    },
    deleteComment: async (slug, id) => {
      await latest.current.callRpc(deleteComment, { workspaceId, slug, id });
      queryClient.setQueryData<DesignView>(["project-notes", "canvas-design", workspaceId, slug], previous =>
        previous ? { ...previous, comments: previous.comments.filter(item => item.id !== id) } : previous,
      );
    },
    markSent: async (slug, ids) => {
      await latest.current.callRpc(markCommentsSent, { workspaceId, slug, ids });
      const sentSet = new Set(ids);
      queryClient.setQueryData<DesignView>(["project-notes", "canvas-design", workspaceId, slug], previous =>
        previous ? { ...previous, comments: previous.comments.map(item => (sentSet.has(item.id) ? { ...item, status: "sent" as const } : item)) } : previous,
      );
    },
    moveElement: (slug, artboardId, dcId, style, expected) => latest.current.callRpc(moveElement, { workspaceId, slug, artboardId, dcId, style, expected }),
    editText: (slug, artboardId, target, before, after, expected) => latest.current.callRpc(editText, { workspaceId, slug, artboardId, target, before, after, expected }),
    saveTweaks: (slug, values) => latest.current.callRpc(saveTweaks, { workspaceId, slug, values }),
    moveArtboard: async (slug, artboardId, position) => { await latest.current.callRpc(moveArtboard, { workspaceId, slug, artboardId, position }); },
    renameDesign: async (slug, title) => { await latest.current.callRpc(renameDesign, { workspaceId, slug, title }); },
    deleteDesign: async (slug) => {
      const result = await latest.current.callRpc(deleteDesign, { workspaceId, slug });
      void queryClient.invalidateQueries({ queryKey: ["project-notes", "design-library", "list"] });
      return result.trashedTo;
    },
    exportDesign: (slug) => latest.current.callRpc(exportDesign, { workspaceId, slug }),
    importDesign: async (base64) => {
      const result = await latest.current.callRpc(importDesign, { workspaceId, base64 });
      void queryClient.invalidateQueries({ queryKey: ["project-notes", "design-library", "list"] });
      return result;
    },
    pickZip,
    publishDesign: async (slug, title) => {
      const result = await latest.current.callRpc(publishDesign, { workspaceId, slug, ...(title ? { title } : {}) });
      void queryClient.invalidateQueries({ queryKey: ["project-notes", "report", "exports"] });
      return result;
    },
    handoffDesign: async (slug, reportUrl) => (await latest.current.callRpc(handoffDesign, { workspaceId, slug, ...(reportUrl ? { reportUrl } : {}) })).prompt,
    sendToAgent: async (text) => {
      const { agentId, live, translate: tr } = latest.current;
      if (!agentId) throw new Error(tr(live ? "noAgent" : "snapshotNoAgent"));
      await sendAgentQueued(latest.current.paseo, agentId, text);
    },
    startDesign: async (brief) => {
      const { agentId, live, paseo: current, translate: tr } = latest.current;
      if (!agentId) throw new Error(tr(live ? "noAgent" : "snapshotNoAgent"));
      await sendAgentQueued(current, agentId, newDesignPrompt(brief, ""));
    },
    startImplementation: async ({ title, prompt }) => {
      const { workspaceId, agentId, noteId, noteProjectId, noteRepoId, paseo: current, callRpc: rpc } = latest.current;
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
          for (const [, cached] of queryClient.getQueriesData<DashboardData>({ queryKey: ["project-notes", "dashboard"] })) {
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
          void queryClient.invalidateQueries({ queryKey: ["project-notes", "design-library", "list"] });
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
          const config = await defaultAgentConfig(current);
          const agent = await current.workspaces.ref(workspaceId).agents.create({
            config,
            title: translate("implementationTitle", { title }),
            // The label attaches the design tools, so the implementation agent can read the design and its comments.
            labels: { "design-canvas/enabled": "true" },
            prompt,
          });
          latest.current.openAgent?.(agent.id);
          void queryClient.invalidateQueries({ queryKey: ["project-notes", "design-library", "list"] });
          return "agent";
        } catch {
          throw new Error(translate(latest.current.live ? "noAgent" : "snapshotNoAgent"));
        }
      }
      throw new Error(translate(latest.current.live ? "noAgent" : "snapshotNoAgent"));
    },
  }), [workspaceId, queryClient]);

  const canvasLang = currentLanguage();
  const [canvasActive, setCanvasActive] = useState(false);
  const [canvasChunkState, setCanvasChunkState] = useState<{ state: "idle" | "loading" | "ready" | "error"; error?: string }>({ state: "idle" });
  const [canvasAttempt, setCanvasAttempt] = useState(0);
  useEffect(() => {
    if (Platform.OS !== "web" || compact || !canvasActive) {
      setCanvasChunkState({ state: "idle" });
      return;
    }
    const host = hostRef.current as unknown as HTMLElement | null;
    if (!host) return;
    let live = true;
    let handle: CanvasHandle | null = null;
    setCanvasChunkState({ state: "loading" });
    loadCanvasChunk(latest.current.callRpc).then(module => {
      if (!live) return;
      const initialDesign = queryClient.getQueryData<DesignView>(["project-notes", "canvas-design", workspaceId, entry.slug]) ?? null;
      handle = module.mountCanvas({
        host,
        t: (key, values) => latest.current.translate(key, values),
        api,
        theme: theme.colors as never,
        fontSizes: theme.fontSize,
        embedded: true,
        embeddedWorkspace: true,
        pollMs: 0,
        initialDesign,
        initialSlug: entry.slug,
        onSlugChange: () => undefined,
        sendDisabledReason: effectiveAgentId ? null : latest.current.translate(entry.live ? "noAgent" : "snapshotNoAgent"),
        ...(onEscape ? { onEscape: () => latest.current.onEscape?.() } : {}),
      });
      handleRef.current = handle;
      setCanvasChunkState({ state: "ready" });
    }, error => {
      if (live) setCanvasChunkState({ state: "error", error: error instanceof Error ? error.message : String(error) });
    });
    return () => {
      live = false;
      handle?.destroy();
      handleRef.current = null;
    };
    // Remount only when the design, language, active stage, or layout mode actually changes; never on transient callback identity churn.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, entry.key, entry.slug, canvasLang, canvasAttempt, compact, canvasActive]);

  useEffect(() => { handleRef.current?.setTheme(theme.colors as never, theme.fontSize); }, [theme]);
  // The review stream queues a send while the agent is working.
  useEffect(() => { handleRef.current?.setAgentStatus(agentStatus as never); }, [agentStatus, api]);

  const mobileRpc: CallRpc = useMemo(() => (async (contract, input) => {
    const result = await latest.current.callRpc(contract, input);
    if (contract.name === publishDesign.name) void queryClient.invalidateQueries({ queryKey: ["project-notes", "report", "exports"] });
    return result;
  }) as CallRpc, [queryClient]);

  const readOnly = entry.live !== true || entry.archived === true;
  if (Platform.OS !== "web" || compact) {
    return <MobileCanvasPanel key={`${workspaceId}:${entry.slug}`} theme={theme} workspaceId={workspaceId} initialSlug={entry.slug}
      readOnly={readOnly}
      agentId={effectiveAgentId}
      sendDisabledReason={effectiveAgentId ? null : translate(entry.live ? "noAgent" : "snapshotNoAgent")}
      openAgent={openAgent} onClose={onClose} t={translate} rpc={mobileRpc} onStartImplementation={api.startImplementation}
      onSwitchDesign={onSwitchDesign} onRenameDesign={onRenameDesign}
      {...(initialReportId ? { initialReportId } : {})}
      {...(initialArtboardId ? { initialArtboardId } : {})} />;
  }
  return <DesktopWorkspace key={`${workspaceId}:${entry.slug}`} theme={theme} workspaceId={workspaceId} entry={entry} callRpc={callRpc} translate={translate} hostRef={hostRef}
    canvasHandleRef={handleRef}
    onCanvasActiveChange={setCanvasActive}
    readOnly={readOnly}
    agentId={effectiveAgentId} sendDisabledReason={effectiveAgentId ? null : translate(entry.live ? "noAgent" : "snapshotNoAgent")}
    openAgent={openAgent} onClose={onClose} onStartImplementation={api.startImplementation}
    onRenameDesign={onRenameDesign}
    fullscreen={fullscreen} onToggleFullscreen={onToggleFullscreen}
    sendToAgent={(text) => api.sendToAgent(text)}
    canvasStatus={canvasChunkState} onRetryCanvas={() => setCanvasAttempt(value => value + 1)}
    {...(initialReportId ? { initialReportId } : {})}
    {...(initialArtboardId ? { initialArtboardId } : {})} />;
}
