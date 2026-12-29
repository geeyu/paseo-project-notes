import { usePaseo } from "@getpaseo/plugin/client";
import { useQueryClient } from "@tanstack/react-query";
import { useMemo, useRef } from "react";
import { publishDesign } from "../shared/canvas/rpc";
import { MobileCanvasPanel } from "./canvas/mobile";
import { useCanvasTranslate } from "./canvas/translations";
import type { CallRpc } from "./canvas/types";
import { invalidateDesignReportsForHost, resolveCanvasHostId } from "./canvas/use-design-session";
import {
  canvasWorkspaceId,
  useDesignCanvasHostRpc,
  useStartImplementation,
  type DesignCanvasViewProps,
} from "./design-canvas-api";

/**
 * Mobile / compact design viewer: touch artboard navigation, preview runtime, comments, and workflow
 * actions. Has zero static dependency on DesktopWorkspace, DesktopDemo, or desktop RUNTIME_SOURCE.
 */
export function DesignCanvasMobileView(props: DesignCanvasViewProps) {
  if (props.rpc) return <DesignCanvasMobileBody {...props} callRpc={props.rpc} />;
  return <DesignCanvasMobileHostRpc {...props} />;
}

function DesignCanvasMobileHostRpc(props: DesignCanvasViewProps) {
  const callRpc = useDesignCanvasHostRpc();
  return <DesignCanvasMobileBody {...props} callRpc={callRpc} />;
}

function DesignCanvasMobileBody({
  theme,
  entry,
  hostId,
  currentAgentId,
  openAgent,
  onClose,
  callRpc,
  initialReportId,
  initialArtboardId,
  onSwitchDesign,
  onRenameDesign,
}: DesignCanvasViewProps & { callRpc: CallRpc }) {
  const resolvedHostId = resolveCanvasHostId(hostId);
  const workspaceId = canvasWorkspaceId(entry);
  const translate = useCanvasTranslate();
  const effectiveAgentId = currentAgentId ?? entry.agentId ?? null;
  const paseo = usePaseo();
  const queryClient = useQueryClient();
  const latest = useRef({
    hostId: resolvedHostId,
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
  });
  latest.current = {
    hostId: resolvedHostId,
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
  };

  const startImplementation = useStartImplementation(latest);

  const mobileRpc: CallRpc = useMemo(() => (async (contract, input) => {
    const result = await latest.current.callRpc(contract, input);
    if (contract.name === publishDesign.name) void invalidateDesignReportsForHost(queryClient, resolvedHostId);
    return result;
  }) as CallRpc, [queryClient, resolvedHostId]);

  const readOnly = entry.live !== true || entry.archived === true;
  return (
    <MobileCanvasPanel
      key={`${resolvedHostId}:${workspaceId}:${entry.slug}`}
      hostId={resolvedHostId}
      theme={theme}
      workspaceId={workspaceId}
      initialSlug={entry.slug}
      readOnly={readOnly}
      agentId={effectiveAgentId}
      sendDisabledReason={effectiveAgentId ? null : translate(entry.live ? "noAgent" : "snapshotNoAgent")}
      openAgent={openAgent}
      onClose={onClose}
      t={translate}
      rpc={mobileRpc}
      onStartImplementation={startImplementation}
      onSwitchDesign={onSwitchDesign}
      onRenameDesign={onRenameDesign}
      {...(initialReportId ? { initialReportId } : {})}
      {...(initialArtboardId ? { initialArtboardId } : {})}
    />
  );
}
