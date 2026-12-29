import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from "react";
import type { DesignSummary, DesignView } from "../../shared/canvas/rpc";
import { listDesigns } from "../../shared/canvas/rpc";
import { isStarterPlaceholderDesign, needsDevSyncOf } from "../../shared/canvas/view";
import type { MobileCanvasMode } from "./mobile-overview";
import { describeError, type CallRpc } from "./types";
import { useDesignSession } from "./use-design-session";

export interface UseMobileDesignOptions {
  hostId?: string;
  callRpc: CallRpc;
  workspaceId: string;
  initialSlug: string | null;
  initialReportId?: string | null;
  initialArtboardId?: string | null;
  /** Optional historical baseline version or revision snapshot id to preview read-only. */
  baselineVersion?: string | null;
  /** Disables background version polling for read-only / snapshot designs. */
  readOnly?: boolean;
  /** Explicit escape hatch to disable 4s background version polling. */
  disablePolling?: boolean;
  /** Fired when background version polling detects a newer version and refreshes in place. */
  onRemoteUpdate?(): void;
  /** Fired when loading a historical baseline snapshot fails. */
  onBaselineError?(error: string): void;
}

/** Design list, current design, historical snapshot preview, version polling and mode landings for the phone canvas. */
export function useMobileDesign({
  hostId,
  callRpc,
  workspaceId,
  initialSlug,
  initialReportId,
  initialArtboardId,
  baselineVersion = null,
  readOnly,
  disablePolling = false,
  onRemoteUpdate,
  onBaselineError,
}: UseMobileDesignOptions) {
  const [tabState, setTabState] = useState<{ slug: string | null }>({ slug: initialSlug });
  const [loadedDesigns, setLoadedDesigns] = useState<DesignSummary[] | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [mode, setMode] = useState<MobileCanvasMode | null>(null);

  // A task card or detail opened the design page on a specific design.
  useEffect(() => {
    if (initialSlug) setTabState({ slug: initialSlug });
  }, [initialSlug]);

  const activeSlugRef = useRef<string | null>(initialSlug);
  const landedSlug = useRef<string | null>(null);
  const onRemoteUpdateRef = useRef(onRemoteUpdate);
  onRemoteUpdateRef.current = onRemoteUpdate;
  const onBaselineErrorRef = useRef(onBaselineError);
  onBaselineErrorRef.current = onBaselineError;

  const loadDesigns = useCallback(async () => {
    setListError(null);
    try {
      const result = await callRpc(listDesigns, { workspaceId });
      setLoadedDesigns(result.designs);
      return result.designs;
    } catch (failure) {
      setListError(describeError(failure));
      return null;
    }
  }, [callRpc, workspaceId]);

  // Skip the concurrent full-directory `listDesigns` scan when `initialSlug` is already known;
  // callers can invoke `loadDesigns()` on demand when opening the design switcher or refreshing.
  useEffect(() => {
    if (!initialSlug) void loadDesigns();
  }, [initialSlug, loadDesigns]);

  // The design on screen: the one the tab remembers, else the first one there is.
  const activeSlug = useMemo(() => {
    const wanted = tabState.slug;
    if (loadedDesigns === null) return wanted;
    if (wanted && loadedDesigns.some((design) => design.slug === wanted)) return wanted;
    return loadedDesigns[0]?.slug ?? null;
  }, [tabState.slug, loadedDesigns]);
  activeSlugRef.current = activeSlug;

  useEffect(() => {
    if (activeSlug !== tabState.slug) setTabState({ slug: activeSlug });
  }, [activeSlug, tabState.slug]);

  const isSnapshotReadOnly = readOnly ?? workspaceId.startsWith("pn:snap:");
  const session = useDesignSession({
    hostId,
    workspaceId,
    slug: activeSlug,
    callRpc,
    enabled: Boolean(activeSlug),
    version: baselineVersion,
    poll: !isSnapshotReadOnly && !baselineVersion && !disablePolling,
    onRemoteUpdate: () => onRemoteUpdateRef.current?.(),
  });

  const liveView = session.view;
  const designs = useMemo<DesignSummary[] | null>(() => {
    if (loadedDesigns !== null) return loadedDesigns;
    if (!activeSlug) return null;
    const openComments = liveView
      ? liveView.comments.filter((comment) => comment.status !== "resolved").length
      : 0;
    return [
      {
        slug: activeSlug,
        title: liveView?.manifest?.title ?? activeSlug,
        kind: liveView?.manifest?.kind ?? null,
        artboards: liveView?.artboards.length ?? 0,
        openComments,
        error: liveView?.error ?? null,
      },
    ];
  }, [loadedDesigns, activeSlug, liveView]);
  const view = useMemo(
    () => (activeSlug && liveView ? { slug: activeSlug, view: liveView } : null),
    [activeSlug, liveView],
  );
  const designError = session.isError ? describeError(session.error) : null;
  const baselineLoading = session.isVersionPending;
  const baselineError = session.isVersionError ? describeError(session.versionError) : null;

  const lastBaselineErrorRef = useRef<string | null>(null);
  useEffect(() => {
    if (!activeSlug || !baselineVersion || !baselineError) {
      lastBaselineErrorRef.current = null;
      return;
    }
    const token = `${activeSlug}:${baselineVersion}:${baselineError}`;
    if (lastBaselineErrorRef.current === token) return;
    lastBaselineErrorRef.current = token;
    onBaselineErrorRef.current?.(baselineError);
  }, [activeSlug, baselineVersion, baselineError]);

  const setView = useCallback<Dispatch<SetStateAction<{ slug: string; view: DesignView } | null>>>(
    (nextOrUpdater) => {
      const slug = activeSlugRef.current;
      if (typeof nextOrUpdater === "function") {
        session.setLiveData((previous) => {
          const currentEntry = slug && previous ? { slug, view: previous } : null;
          const next = nextOrUpdater(currentEntry);
          return next ? next.view : null;
        }, slug ?? undefined);
      } else if (nextOrUpdater) {
        session.setLiveData(() => nextOrUpdater.view, nextOrUpdater.slug);
      } else if (slug) {
        session.setLiveData(() => null, slug);
      }
    },
    [session.setLiveData],
  );

  const loadDesign = useCallback(
    async (slug: string, options?: { force?: boolean }) => {
      await session.refreshLive({ slug, force: options?.force });
    },
    [session.refreshLive],
  );

  // A different design starts fresh: mode and landing reset before the landing effect runs.
  useEffect(() => {
    landedSlug.current = null;
    setMode(null);
  }, [activeSlug]);

  async function refresh() {
    if (refreshing) return;
    setRefreshing(true);
    try {
      const list = await loadDesigns();
      const kept = tabState.slug && list?.some((design) => design.slug === tabState.slug) ? tabState.slug : null;
      const slug = kept ?? list?.[0]?.slug ?? null;
      // A design the list just revealed loads through the selection effect instead.
      if (slug && slug === activeSlug) await loadDesign(slug);
    } finally {
      setRefreshing(false);
    }
  }

  const current = session.displayedView;
  const artboards = useMemo(() => (current?.manifest ? current.artboards : []), [current?.manifest, current?.artboards]);
  const stages = current?.stages ?? [];
  const reports = current?.reports ?? [];
  const workflow = current?.workflow;
  const starter = isStarterPlaceholderDesign(current);
  const activeBoard = mode?.kind === "artboard" ? artboards.find((artboard) => artboard.id === mode.id) ?? null : null;
  const reportMeta = mode?.kind === "report" ? reports.find((report) => report.id === mode.id) ?? null : null;

  // First load of a design lands on the requested artboard/report, else the overview when review, revisions, decisions or dev sync need attention.
  useEffect(() => {
    if (!current || !activeSlug) return;
    const landing = `${activeSlug}:${initialReportId ?? ""}:${initialArtboardId ?? ""}`;
    if (landedSlug.current === landing) return;
    landedSlug.current = landing;
    if (initialArtboardId && current.artboards.some((artboard) => artboard.id === initialArtboardId)) {
      setMode({ kind: "artboard", id: initialArtboardId });
      return;
    }
    if (initialReportId && current.reports.some((report) => report.id === initialReportId)) {
      setMode({ kind: "report", id: initialReportId });
      return;
    }
    const w = current.workflow;
    const attention =
      w.state === "in_review" ||
      w.state === "revising" ||
      w.decisions.some((decision) => decision.status === "open") ||
      needsDevSyncOf(w, current.devAgents ?? []);
    const first = current.artboards[0];
    if (attention || !first) setMode({ kind: "overview" });
    else setMode({ kind: "artboard", id: first.id });
  }, [current, activeSlug, initialReportId, initialArtboardId]);

  // Keep the mode valid as designs refresh.
  useEffect(() => {
    if (!current || !mode) return;
    if (mode.kind === "artboard" && !artboards.some((artboard) => artboard.id === mode.id)) {
      const first = artboards[0];
      setMode(first ? { kind: "artboard", id: first.id } : { kind: "overview" });
    } else if (mode.kind === "report" && !reports.some((report) => report.id === mode.id)) {
      setMode({ kind: "overview" });
    }
  }, [current, mode, artboards, reports]);

  return {
    designs, loadDesigns, listError, view, setView, designError, refreshing, refresh, loadDesign,
    liveView, baselineLoading, baselineError,
    activeSlug, activeSlugRef, current, artboards, stages, reports, workflow, starter,
    mode, setMode, activeBoard, reportMeta,
  };
}
