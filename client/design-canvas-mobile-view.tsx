import { usePaseo, useRpc } from "@getpaseo/plugin/client";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ArtboardLayout } from "../shared/canvas/design";
import {
  addManualArtboard,
  deleteManualArtboard,
  forkDesignVersion,
  saveDesignVersion,
  setPrimaryDesignVersion,
  switchDesignVersion,
  updateManualArtboard,
} from "../shared/canvas/rpc";
import { canvasUpdateDesignMetaRpc } from "./canvas/desktop-meta-rpc";
import { MobileCanvasPanel } from "./canvas/mobile";
import { useCanvasTranslate } from "./canvas/translations";
import type { CallRpc } from "./canvas/types";
import {
  invalidateDesignLibraryForHost,
  invalidateDesignReportsForHost,
  invalidateDesignSession,
  resolveCanvasHostId,
} from "./canvas/use-design-session";
import {
  canvasWorkspaceId,
  useDesignCanvasHostRpc,
  useStartImplementation,
  type DesignCanvasViewProps,
  type ExtraRpcEntry,
} from "./design-canvas-api";

const MOBILE_WRITE_RE = /publish|version|artboard|meta|approve|revision|decision|review/;

/**
 * Mobile / compact design viewer: touch artboard navigation, preview runtime, comments, version tree,
 * manual artboards, and workflow actions. Has zero static dependency on DesktopWorkspace or DesktopDemo.
 */
export function DesignCanvasMobileView(props: DesignCanvasViewProps) {
  return props.rpc ? <DesignCanvasMobileBody {...props} callRpc={props.rpc} /> : <DesignCanvasMobileHostRpc {...props} />;
}

function DesignCanvasMobileHostRpc(props: DesignCanvasViewProps) {
  const c0 = useRpc(saveDesignVersion);
  const c1 = useRpc(forkDesignVersion);
  const c2 = useRpc(switchDesignVersion);
  const c3 = useRpc(setPrimaryDesignVersion);
  const c4 = useRpc(addManualArtboard);
  const c5 = useRpc(updateManualArtboard);
  const c6 = useRpc(deleteManualArtboard);
  const c7 = useRpc(canvasUpdateDesignMetaRpc);
  const extra = useMemo<readonly ExtraRpcEntry[]>(
    () => [
      [saveDesignVersion, c0],
      [forkDesignVersion, c1],
      [switchDesignVersion, c2],
      [setPrimaryDesignVersion, c3],
      [addManualArtboard, c4],
      [updateManualArtboard, c5],
      [deleteManualArtboard, c6],
      [canvasUpdateDesignMetaRpc, c7],
    ],
    [c0, c1, c2, c3, c4, c5, c6, c7],
  );
  return <DesignCanvasMobileBody {...props} callRpc={useDesignCanvasHostRpc(extra)} />;
}

function DesignCanvasMobileBody({
  theme,
  entry,
  designKey,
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
  const effectiveDesignKey = designKey ?? entry.key;
  const resolvedHostId = resolveCanvasHostId(hostId);
  const workspaceId = canvasWorkspaceId({ key: effectiveDesignKey, live: entry.live });
  const translate = useCanvasTranslate();
  const effectiveAgentId = currentAgentId ?? entry.agentId ?? null;
  const paseo = usePaseo();
  const queryClient = useQueryClient();
  const [archivedOverride, setArchivedOverride] = useState<boolean | null>(null);
  useEffect(() => { setArchivedOverride(null); }, [effectiveDesignKey, entry.slug]);

  const snap = {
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
  const latest = useRef(snap);
  latest.current = snap;

  const startImplementation = useStartImplementation(latest);

  const mobileRpc = useMemo<CallRpc>(() => ((contract, input) =>
    latest.current.callRpc(contract, input).then((result) => {
      const n = contract.name;
      if (n.endsWith("publish_design")) void invalidateDesignReportsForHost(queryClient, resolvedHostId);
      if (!/\.(list_|get_|export_)/.test(n) && MOBILE_WRITE_RE.test(n)) void invalidateDesignLibraryForHost(queryClient, resolvedHostId);
      return result;
    })) as CallRpc, [queryClient, resolvedHostId]);

  const isArchived = archivedOverride ?? entry.archived === true;
  const readOnly = entry.live !== true || isArchived;
  const onToggleArchive = entry.live === true
    ? () => {
        const next = !isArchived;
        return mobileRpc(canvasUpdateDesignMetaRpc, { key: effectiveDesignKey, slug: entry.slug, archived: next }).then(() => {
          setArchivedOverride(next);
          return invalidateDesignSession(queryClient, resolvedHostId, workspaceId, entry.slug, { includeLibrary: true });
        });
      }
    : undefined;
  const base = { workspaceId, slug: entry.slug };

  return (
    <MobileCanvasPanel
      key={`${resolvedHostId}:${workspaceId}:${entry.slug}`}
      hostId={resolvedHostId}
      theme={theme}
      workspaceId={workspaceId}
      initialSlug={entry.slug}
      readOnly={readOnly}
      isArchived={isArchived}
      onToggleArchive={onToggleArchive}
      onSaveVersion={(note) => mobileRpc(saveDesignVersion, { ...base, ...(note?.trim() ? { note: note.trim() } : {}) })}
      onForkVersion={(fromVersionId, branch) => mobileRpc(forkDesignVersion, { ...base, ...(fromVersionId ? { fromVersionId } : {}), branch: branch.trim() })}
      onSwitchVersion={(versionId) => mobileRpc(switchDesignVersion, { ...base, versionId })}
      onSetPrimaryVersion={(versionId) => mobileRpc(setPrimaryDesignVersion, { ...base, versionId })}
      onAddArtboard={(input: { title: string; layout?: ArtboardLayout }) =>
        mobileRpc(addManualArtboard, { ...base, title: input.title.trim(), ...(input.layout ? { layout: input.layout } : {}) })
      }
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
