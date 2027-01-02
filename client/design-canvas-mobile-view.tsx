import { usePaseo, useRpc } from "@getpaseo/plugin/client";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  addManualArtboard,
  deleteManualArtboard,
  forkDesignVersion,
  getArtboardSource,
  saveArtboardContent,
  saveDesignVersion,
  setPrimaryDesignVersion,
  switchDesignVersion,
  updateManualArtboard,
} from "../shared/canvas/rpc";
import { sanitizeDisplayTitle } from "../shared/display-labels";
import { designLibraryUpdateMetaRpc } from "../shared/report-rpc";
import { readTaxonomyRpc } from "../shared/taxonomy";
import { getClientChunk } from "../shared/ui-chunk";
import { invalidateCanvasMetaQueries, readCachedDashboard } from "./canvas/desktop-meta-rpc";
import type { MobileMetaLinksSavedPayload } from "./canvas/mobile-dialogs";
import { MobileCanvasPanel } from "./canvas/mobile";
import { usePreviewRuntime } from "./canvas/preview";
import { useCanvasTranslate } from "./canvas/translations";
import type { CallRpc } from "./canvas/types";
import {
  invalidateDesignLibraryForHost,
  invalidateDesignReportsForHost,
  invalidateDesignSession,
  resolveCanvasHostId,
} from "./canvas/use-design-session";
import { queryKeys } from "./queries/keys";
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
  const c5 = useRpc(designLibraryUpdateMetaRpc);
  const c6 = useRpc(getClientChunk);
  const c7 = useRpc(saveArtboardContent);
  const c8 = useRpc(getArtboardSource);
  const c9 = useRpc(readTaxonomyRpc);
  const c10 = useRpc(updateManualArtboard);
  const c11 = useRpc(deleteManualArtboard);
  const extra = useMemo<readonly ExtraRpcEntry[]>(
    () => [
      [saveDesignVersion, c0],
      [forkDesignVersion, c1],
      [switchDesignVersion, c2],
      [setPrimaryDesignVersion, c3],
      [addManualArtboard, c4],
      [designLibraryUpdateMetaRpc, c5],
      [getClientChunk, c6],
      [saveArtboardContent, c7],
      [getArtboardSource, c8],
      [readTaxonomyRpc, c9],
      [updateManualArtboard, c10],
      [deleteManualArtboard, c11],
    ],
    [c0, c1, c2, c3, c4, c5, c6, c7, c8, c9, c10, c11],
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
  const [metaOverride, setMetaOverride] = useState<MobileMetaLinksSavedPayload | null>(null);
  useEffect(() => {
    setArchivedOverride(null);
    setMetaOverride(null);
  }, [effectiveDesignKey, entry.slug]);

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
      if (n === designLibraryUpdateMetaRpc.name) void invalidateCanvasMetaQueries(queryClient, resolvedHostId, true);
      else if (!/\.(list_|get_|export_)/.test(n) && MOBILE_WRITE_RE.test(n)) void invalidateDesignLibraryForHost(queryClient, resolvedHostId);
      return result;
    })) as CallRpc, [queryClient, resolvedHostId]);

  usePreviewRuntime(mobileRpc);

  const isArchived = archivedOverride ?? entry.archived === true;
  const readOnly = entry.live !== true || isArchived;
  const mobileMeta = useMemo(() => {
    const resolvedPoolId = metaOverride ? metaOverride.poolId : (entry.poolId ?? null);
    const rawIds = metaOverride
      ? metaOverride.taskIds
      : (entry.taskIds?.length ? entry.taskIds : entry.noteId ? [entry.noteId] : []);
    const taskIds = [...new Set(rawIds.filter(Boolean))];
    const dash = readCachedDashboard(queryClient, resolvedHostId);
    const titleById = new Map<string, string>();
    for (const b of dash?.boards ?? []) {
      for (const it of b?.items ?? []) {
        if (it?.id && it.title) titleById.set(it.id, it.title);
      }
    }
    const tax = queryClient.getQueryData<{ pools?: Array<{ id: string; name: string }> }>(
      queryKeys.taxonomy(resolvedHostId),
    );
    const poolName = metaOverride
      ? sanitizeDisplayTitle(metaOverride.poolName)
      : (sanitizeDisplayTitle(entry.poolName)
        ?? (resolvedPoolId ? sanitizeDisplayTitle(tax?.pools?.find((p) => p.id === resolvedPoolId)?.name) : null));
    const taskLabels = metaOverride
      ? metaOverride.taskLabels.map((l) => sanitizeDisplayTitle(l)).filter((label): label is string => Boolean(label))
      : taskIds
          .map((id, idx) =>
            sanitizeDisplayTitle(titleById.get(id))
            ?? (idx === 0 ? sanitizeDisplayTitle(entry.noteTitle) : null)
            ?? sanitizeDisplayTitle(id),
          )
          .filter((label): label is string => Boolean(label));
    return { poolId: resolvedPoolId, taskIds, poolName, taskLabels, hasLinkedTask: taskIds.length > 0 };
  }, [entry.noteId, entry.noteTitle, entry.poolId, entry.poolName, entry.taskIds, metaOverride, queryClient, resolvedHostId]);
  const onToggleArchive = entry.live === true
    ? () => {
        const next = !isArchived;
        return mobileRpc(designLibraryUpdateMetaRpc, { key: effectiveDesignKey, slug: entry.slug, archived: next }).then(() => {
          setArchivedOverride(next);
          return invalidateDesignSession(queryClient, resolvedHostId, workspaceId, entry.slug, { includeLibrary: true });
        });
      }
    : undefined;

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
      designKey={effectiveDesignKey}
      poolId={mobileMeta.poolId}
      taskIds={mobileMeta.taskIds}
      poolName={mobileMeta.poolName}
      taskLabels={mobileMeta.taskLabels}
      hasLinkedTask={mobileMeta.hasLinkedTask}
      onMetaLinksSaved={setMetaOverride}
      agentId={effectiveAgentId}
      sendDisabledReason={isArchived ? translate("overviewArchived") : effectiveAgentId ? null : translate(entry.live ? "noAgent" : "snapshotNoAgent")}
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
