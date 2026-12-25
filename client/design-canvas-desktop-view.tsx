import { useAgent, usePaseo, useRpc } from "@getpaseo/plugin/client";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { Platform, View } from "react-native";
import type { CanvasApi, CanvasHandle } from "./canvas/canvas";
import { DesktopWorkspace } from "./canvas/desktop-workspace";
import { pickZip } from "./canvas/files";
import { loadCanvasChunk } from "./canvas/load-canvas-chunk";
import { useCanvasTranslate } from "./canvas/translations";
import type { CallRpc } from "./canvas/types";
import { newDesignPrompt } from "../shared/canvas/prompts";
import {
  addComment,
  deleteComment,
  deleteDesign,
  editText,
  exportDesign,
  getDesign,
  getDesignVersion,
  handoffDesign,
  importDesign,
  listDesigns,
  markCommentsSent,
  moveArtboard,
  moveElement,
  publishDesign,
  renameDesign,
  saveTweaks,
  updateComment,
  type DesignView,
} from "../shared/canvas/rpc";
import { currentLanguage } from "../shared/i18n";
import { getClientChunk } from "../shared/ui-chunk";
import {
  canvasWorkspaceId,
  sendAgentQueued,
  useDesignCanvasHostRpc,
  useStartImplementation,
  type DesignCanvasViewProps,
  type ExtraRpcEntry,
} from "./design-canvas-api";

/**
 * Desktop design canvas workspace: three-column workbench, presentation deck, interactive demo, and
 * lazily mounted 2D whiteboard. Completely independent of the mobile viewer bundle.
 */
export function DesignCanvasDesktopView(props: DesignCanvasViewProps) {
  if (props.rpc) return <DesignCanvasDesktopBody {...props} callRpc={props.rpc} />;
  return <DesignCanvasDesktopHostRpc {...props} />;
}

function DesignCanvasDesktopHostRpc(props: DesignCanvasViewProps) {
  const callGetClientChunk = useRpc(getClientChunk);
  const extra = useMemo<readonly ExtraRpcEntry[]>(() => [[getClientChunk, callGetClientChunk]], [callGetClientChunk]);
  const callRpc = useDesignCanvasHostRpc(extra);
  return <DesignCanvasDesktopBody {...props} callRpc={callRpc} />;
}

function DesignCanvasDesktopBody({
  theme,
  entry,
  currentAgentId,
  openAgent,
  onConnectionError,
  onEscape,
  compact = false,
  onClose,
  callRpc,
  initialReportId,
  initialArtboardId,
  onRenameDesign,
  fullscreen,
  onToggleFullscreen,
}: DesignCanvasViewProps & { callRpc: CallRpc }) {
  const workspaceId = canvasWorkspaceId(entry);
  const translate = useCanvasTranslate();
  const effectiveAgentId = currentAgentId ?? entry.agentId ?? null;
  const paseo = usePaseo();
  const agentStatus = useAgent(effectiveAgentId ?? "", agent => ({ status: agent.status }))?.status ?? null;
  const queryClient = useQueryClient();
  const hostRef = useRef<View>(null);
  const handleRef = useRef<CanvasHandle | null>(null);
  const latest = useRef({
    onEscape,
    callRpc,
    paseo,
    translate,
    agentId: effectiveAgentId,
    workspaceId: entry.workspaceId ?? null,
    live: entry.live === true,
    noteId: entry.noteId ?? null,
    noteProjectId: entry.noteProjectId ?? null,
    noteRepoId: entry.noteRepoId ?? null,
    openAgent,
    onConnectionError,
  });
  latest.current = {
    onEscape,
    callRpc,
    paseo,
    translate,
    agentId: effectiveAgentId,
    workspaceId: entry.workspaceId ?? null,
    live: entry.live === true,
    noteId: entry.noteId ?? null,
    noteProjectId: entry.noteProjectId ?? null,
    noteRepoId: entry.noteRepoId ?? null,
    openAgent,
    onConnectionError,
  };

  const startImplementation = useStartImplementation(latest);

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
    startImplementation,
  }), [workspaceId, queryClient, startImplementation]);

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

  const readOnly = entry.live !== true || entry.archived === true;
  return (
    <DesktopWorkspace
      key={`${workspaceId}:${entry.slug}`}
      theme={theme}
      workspaceId={workspaceId}
      entry={entry}
      callRpc={callRpc}
      translate={translate}
      hostRef={hostRef}
      canvasHandleRef={handleRef}
      onCanvasActiveChange={setCanvasActive}
      readOnly={readOnly}
      agentId={effectiveAgentId}
      sendDisabledReason={effectiveAgentId ? null : translate(entry.live ? "noAgent" : "snapshotNoAgent")}
      openAgent={openAgent}
      onClose={onClose}
      onStartImplementation={api.startImplementation}
      onRenameDesign={onRenameDesign}
      fullscreen={fullscreen}
      onToggleFullscreen={onToggleFullscreen}
      sendToAgent={(text) => api.sendToAgent(text)}
      canvasStatus={canvasChunkState}
      onRetryCanvas={() => setCanvasAttempt(value => value + 1)}
      {...(initialReportId ? { initialReportId } : {})}
      {...(initialArtboardId ? { initialArtboardId } : {})}
    />
  );
}
