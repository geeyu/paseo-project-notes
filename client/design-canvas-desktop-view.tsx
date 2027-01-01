import { useAgent, usePaseo, useRpc } from "@getpaseo/plugin/client";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { View } from "react-native";
import type { AgentStatus, CanvasApi, CanvasHandle } from "./canvas/canvas";
import { DesktopWorkspace } from "./canvas/desktop-workspace";
import { pickZip } from "./canvas/files";
import { loadCanvasChunk } from "./canvas/load-canvas-chunk";
import { buildSrcdoc, useDesktopRuntime, type BuildSrcdoc } from "./canvas/runtime";
import { useCanvasTranslate } from "./canvas/translations";
import type { CallRpc } from "./canvas/types";
import {
  invalidateDesignLibraryForHost,
  invalidateDesignReportsForHost,
  resolveCanvasHostId,
  updateDesignCommentsCache,
} from "./canvas/use-design-session";
import { isWeb } from "./platform/capabilities";
import { queryKeys } from "./queries/keys";
import { newDesignPrompt } from "../shared/canvas/prompts";
import {
  addComment,
  addManualArtboard,
  deleteComment,
  deleteDesign,
  deleteManualArtboard,
  editText,
  exportDesign,
  forkDesignVersion,
  getArtboardSource,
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
  saveArtboardContent,
  saveDesignVersion,
  saveTweaks,
  setPrimaryDesignVersion,
  switchDesignVersion,
  updateComment,
  updateManualArtboard,
  type DesignView,
} from "../shared/canvas/rpc";
import { currentLanguage } from "../shared/i18n";
import { designLibraryUpdateMetaRpc } from "../shared/report-rpc";
import { readTaxonomyRpc } from "../shared/taxonomy";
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
  const callMoveElement = useRpc(moveElement), callEditText = useRpc(editText), callSaveTweaks = useRpc(saveTweaks);
  const callMoveArtboard = useRpc(moveArtboard), callRename = useRpc(renameDesign), callDelete = useRpc(deleteDesign);
  const callExport = useRpc(exportDesign), callImport = useRpc(importDesign);
  const callSaveVersion = useRpc(saveDesignVersion);
  const callForkVersion = useRpc(forkDesignVersion);
  const callSwitchVersion = useRpc(switchDesignVersion);
  const callSetPrimaryVersion = useRpc(setPrimaryDesignVersion);
  const callAddManualArtboard = useRpc(addManualArtboard);
  const callUpdateManualArtboard = useRpc(updateManualArtboard);
  const callDeleteManualArtboard = useRpc(deleteManualArtboard);
  const callSaveArtboardContent = useRpc(saveArtboardContent);
  const callGetArtboardSource = useRpc(getArtboardSource);
  const callUpdateMeta = useRpc(designLibraryUpdateMetaRpc);
  const callReadPools = useRpc(readTaxonomyRpc);
  const extra = useMemo<readonly ExtraRpcEntry[]>(
    () => [
      [getClientChunk, callGetClientChunk],
      [moveElement, callMoveElement], [editText, callEditText], [saveTweaks, callSaveTweaks],
      [moveArtboard, callMoveArtboard], [renameDesign, callRename], [deleteDesign, callDelete],
      [exportDesign, callExport], [importDesign, callImport],
      [saveDesignVersion, callSaveVersion],
      [forkDesignVersion, callForkVersion],
      [switchDesignVersion, callSwitchVersion],
      [setPrimaryDesignVersion, callSetPrimaryVersion],
      [addManualArtboard, callAddManualArtboard],
      [updateManualArtboard, callUpdateManualArtboard],
      [deleteManualArtboard, callDeleteManualArtboard],
      [saveArtboardContent, callSaveArtboardContent],
      [getArtboardSource, callGetArtboardSource],
      [designLibraryUpdateMetaRpc, callUpdateMeta],
      [readTaxonomyRpc, callReadPools],
    ],
    [callGetClientChunk, callMoveElement, callEditText, callSaveTweaks, callMoveArtboard, callRename, callDelete, callExport, callImport, callSaveVersion, callForkVersion, callSwitchVersion, callSetPrimaryVersion, callAddManualArtboard, callUpdateManualArtboard, callDeleteManualArtboard, callSaveArtboardContent, callGetArtboardSource, callUpdateMeta, callReadPools],
  );
  const callRpc = useDesignCanvasHostRpc(extra);
  return <DesignCanvasDesktopBody {...props} callRpc={callRpc} />;
}

function DesktopAgentStatusObserver({
  agentId,
  onStatus,
}: {
  agentId: string;
  onStatus(status: AgentStatus): void;
}) {
  const status = (useAgent(agentId, agent => ({ status: agent.status }))?.status ?? null) as AgentStatus;
  useEffect(() => {
    onStatus(status);
  }, [onStatus, status]);
  return null;
}

function DesignCanvasDesktopBody({
  theme,
  entry,
  designKey,
  hostId,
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
  const effectiveDesignKey = designKey ?? entry.key;
  const resolvedHostId = resolveCanvasHostId(hostId);
  const workspaceId = canvasWorkspaceId({ key: effectiveDesignKey, live: entry.live });
  const translate = useCanvasTranslate();
  const effectiveAgentId = (currentAgentId ?? entry.agentId ?? null)?.trim() || null;
  const paseo = usePaseo();
  const [agentStatus, setAgentStatus] = useState<AgentStatus>(null);
  useEffect(() => {
    if (!effectiveAgentId) setAgentStatus(null);
  }, [effectiveAgentId]);
  const queryClient = useQueryClient();
  const hostRef = useRef<View>(null);
  const handleRef = useRef<CanvasHandle | null>(null);
  const workspaceBridgeRef = useRef<{
    handleTopEscape(): boolean;
    toggleCommandPalette(): void;
    onActiveArtboardChange?(artboardId: string): void;
  } | null>(null);
  const baseReadOnly = entry.live !== true || entry.archived === true;
  const [effectiveReadOnly, setEffectiveReadOnly] = useState(baseReadOnly);
  useEffect(() => { setEffectiveReadOnly(baseReadOnly); }, [baseReadOnly, entry.key, entry.slug]);
  const latestVal = {
    hostId: resolvedHostId,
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
    readOnly: effectiveReadOnly,
  };
  const latest = useRef(latestVal);
  latest.current = latestVal;

  const startImplementation = useStartImplementation(latest);

  const api = useMemo<CanvasApi>(() => ({
    listDesigns: () => latest.current.callRpc(listDesigns, { workspaceId }),
    getDesign: (slug) => latest.current.callRpc(getDesign, { workspaceId, slug }),
    getDesignVersion: async (slug) => (await latest.current.callRpc(getDesignVersion, { workspaceId, slug })).version,
    addComment: async (slug, body, anchor) => {
      const { comment } = await latest.current.callRpc(addComment, { workspaceId, slug, body, anchor });
      updateDesignCommentsCache(queryClient, resolvedHostId, workspaceId, slug, comments => [...comments, comment]);
      return comment;
    },
    updateComment: async (slug, id, patch) => {
      const { comment } = await latest.current.callRpc(updateComment, { workspaceId, slug, id, ...patch });
      updateDesignCommentsCache(queryClient, resolvedHostId, workspaceId, slug, comments =>
        comments.map(item => (item.id === comment.id ? comment : item)),
      );
      return comment;
    },
    deleteComment: async (slug, id) => {
      await latest.current.callRpc(deleteComment, { workspaceId, slug, id });
      updateDesignCommentsCache(queryClient, resolvedHostId, workspaceId, slug, comments =>
        comments.filter(item => item.id !== id),
      );
    },
    markSent: async (slug, ids) => {
      await latest.current.callRpc(markCommentsSent, { workspaceId, slug, ids });
      const sentSet = new Set(ids);
      updateDesignCommentsCache(queryClient, resolvedHostId, workspaceId, slug, comments =>
        comments.map(item => (sentSet.has(item.id) ? { ...item, status: "sent" as const } : item)),
      );
    },
    moveElement: (slug, artboardId, dcId, style, expected) => latest.current.callRpc(moveElement, { workspaceId, slug, artboardId, dcId, style, expected }),
    editText: (slug, artboardId, target, before, after, expected) => latest.current.callRpc(editText, { workspaceId, slug, artboardId, target, before, after, expected }),
    saveTweaks: (slug, values) => latest.current.callRpc(saveTweaks, { workspaceId, slug, values }),
    moveArtboard: async (slug, artboardId, position) => { await latest.current.callRpc(moveArtboard, { workspaceId, slug, artboardId, position }); },
    renameDesign: async (slug, title) => {
      await latest.current.callRpc(renameDesign, { workspaceId, slug, title });
      void invalidateDesignLibraryForHost(queryClient, resolvedHostId);
    },
    deleteDesign: async (slug) => {
      const result = await latest.current.callRpc(deleteDesign, { workspaceId, slug });
      void invalidateDesignLibraryForHost(queryClient, resolvedHostId);
      return result.trashedTo;
    },
    exportDesign: (slug) => latest.current.callRpc(exportDesign, { workspaceId, slug }),
    importDesign: async (base64) => {
      const result = await latest.current.callRpc(importDesign, { workspaceId, base64 });
      void invalidateDesignLibraryForHost(queryClient, resolvedHostId);
      return result;
    },
    pickZip,
    publishDesign: async (slug, title) => {
      const result = await latest.current.callRpc(publishDesign, { workspaceId, slug, ...(title ? { title } : {}) });
      void invalidateDesignReportsForHost(queryClient, resolvedHostId);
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
  }), [resolvedHostId, workspaceId, queryClient, startImplementation]);

  const desktopRuntime = useDesktopRuntime(callRpc);
  const buildDesktopSrcdoc = useCallback<BuildSrcdoc>(
    (html, opts, runtimeOverride) => buildSrcdoc(html, opts, runtimeOverride ?? desktopRuntime),
    [desktopRuntime],
  );

  const canvasLang = currentLanguage();
  const [canvasActive, setCanvasActive] = useState(false);
  const currentCanvasKey = `${resolvedHostId}:${entry.key}:${entry.slug}:${compact ? "1" : "0"}`;
  const [mountedCanvasKey, setMountedCanvasKey] = useState<string | null>(null);
  useEffect(() => {
    if (canvasActive) setMountedCanvasKey(currentCanvasKey);
  }, [canvasActive, currentCanvasKey]);
  const keepCanvasMounted = mountedCanvasKey === currentCanvasKey;
  const [canvasChunkState, setCanvasChunkState] = useState<{ state: "idle" | "loading" | "ready" | "error"; error?: string }>({ state: "idle" });
  const [canvasAttempt, setCanvasAttempt] = useState(0);
  useEffect(() => {
    if (!isWeb() || compact || !keepCanvasMounted) {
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
      const initialDesign = queryClient.getQueryData<DesignView>(queryKeys.canvasDesign(resolvedHostId, workspaceId, entry.slug)) ?? null;
      handle = module.mountCanvas({
        host,
        t: (key, values) => latest.current.translate(key, values),
        api,
        buildSrcdoc: buildDesktopSrcdoc,
        theme: theme.colors as never,
        fontSizes: theme.fontSize,
        embedded: true,
        embeddedWorkspace: true,
        readOnly: latest.current.readOnly,
        pollMs: 0,
        initialDesign,
        initialSlug: entry.slug,
        onSlugChange: () => undefined,
        sendDisabledReason: effectiveAgentId ? null : latest.current.translate(entry.live ? "noAgent" : "snapshotNoAgent"),
        onTopEscape: () => workspaceBridgeRef.current?.handleTopEscape() ?? false,
        onCommandPalette: () => workspaceBridgeRef.current?.toggleCommandPalette(),
        onActiveArtboardChange: (artboardId) => workspaceBridgeRef.current?.onActiveArtboardChange?.(artboardId),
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
    // Keep the whiteboard alive across view-mode switches; destroy only on design/lang/layout/runtime change or modal close.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, buildDesktopSrcdoc, resolvedHostId, entry.key, entry.slug, canvasLang, canvasAttempt, compact, keepCanvasMounted]);

  useEffect(() => { handleRef.current?.setTheme(theme.colors as never, theme.fontSize); }, [theme]);
  // The review stream queues a send while the agent is working.
  useEffect(() => { handleRef.current?.setAgentStatus(agentStatus as never); }, [agentStatus, api, canvasChunkState.state]);
  useEffect(() => { handleRef.current?.setReadOnly?.(effectiveReadOnly); }, [effectiveReadOnly, canvasChunkState.state]);

  return (
    <>
      {effectiveAgentId ? <DesktopAgentStatusObserver agentId={effectiveAgentId} onStatus={setAgentStatus} /> : null}
      <DesktopWorkspace
        key={`${resolvedHostId}:${workspaceId}:${entry.slug}`}
        hostId={resolvedHostId}
        theme={theme}
        workspaceId={workspaceId}
        designKey={effectiveDesignKey}
        entry={entry}
        callRpc={callRpc}
        translate={translate}
        hostRef={hostRef}
        canvasHandleRef={handleRef}
        workspaceBridgeRef={workspaceBridgeRef}
        onCanvasActiveChange={setCanvasActive}
        onReadOnlyChange={setEffectiveReadOnly}
        readOnly={baseReadOnly}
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
    </>
  );
}
