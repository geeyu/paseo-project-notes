import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DesignSummary, DesignView } from "../../shared/canvas/rpc";
import { getDesign, getDesignVersion, listDesigns } from "../../shared/canvas/rpc";
import { isStarterPlaceholderDesign, needsDevSyncOf } from "../../shared/canvas/view";
import type { MobileCanvasMode } from "./mobile-overview";
import { describeError, type CallRpc } from "./types";

const VERSION_POLL_INTERVAL_MS = 4000;

export interface UseMobileDesignOptions {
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
  const [designs, setDesigns] = useState<DesignSummary[] | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [view, setView] = useState<{ slug: string; view: DesignView } | null>(null);
  const [designError, setDesignError] = useState<string | null>(null);
  const [baselineView, setBaselineView] = useState<{ slug: string; version: string; view: DesignView } | null>(null);
  const [baselineLoading, setBaselineLoading] = useState(false);
  const [baselineError, setBaselineError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [mode, setMode] = useState<MobileCanvasMode | null>(null);

  // A task card or detail opened the design page on a specific design.
  useEffect(() => {
    if (initialSlug) setTabState({ slug: initialSlug });
  }, [initialSlug]);

  // What is on screen, for the cheap version check a refresh or poll starts with.
  const loaded = useRef(view);
  loaded.current = view;
  const request = useRef(0);
  const baselineRequest = useRef(0);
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
      setDesigns(result.designs);
      return result.designs;
    } catch (failure) {
      setListError(describeError(failure));
      return null;
    }
  }, [callRpc, workspaceId]);

  const loadDesign = useCallback(
    async (slug: string, options?: { force?: boolean }) => {
      const token = ++request.current;
      setDesignError(null);
      try {
        const current = loaded.current;
        if (!options?.force && current?.slug === slug) {
          const { version } = await callRpc(getDesignVersion, { workspaceId, slug });
          if (token !== request.current || activeSlugRef.current !== slug) return;
          if (version === current.view.version) return;
        }
        const next = await callRpc(getDesign, { workspaceId, slug });
        if (token !== request.current || activeSlugRef.current !== slug) return;
        setView({ slug, view: next });
      } catch (failure) {
        if (token === request.current && activeSlugRef.current === slug) setDesignError(describeError(failure));
      }
    },
    [callRpc, workspaceId],
  );

  useEffect(() => {
    void loadDesigns();
  }, [loadDesigns]);

  // The design on screen: the one the tab remembers, else the first one there is.
  const activeSlug = useMemo(() => {
    const wanted = tabState.slug;
    if (designs === null) return wanted;
    if (wanted && designs.some((design) => design.slug === wanted)) return wanted;
    return designs[0]?.slug ?? null;
  }, [tabState.slug, designs]);
  activeSlugRef.current = activeSlug;

  useEffect(() => {
    if (activeSlug !== tabState.slug) setTabState({ slug: activeSlug });
  }, [activeSlug, tabState.slug]);

  useEffect(() => {
    if (!activeSlug) {
      request.current++;
      setView(null);
      setDesignError(null);
      return;
    }
    void loadDesign(activeSlug);
  }, [activeSlug, loadDesign]);

  // Historical baseline / revision snapshot read-only preview loader.
  useEffect(() => {
    const token = ++baselineRequest.current;
    if (!activeSlug || !baselineVersion) {
      setBaselineView(null);
      setBaselineLoading(false);
      setBaselineError(null);
      return;
    }
    setBaselineLoading(true);
    setBaselineError(null);
    void (async () => {
      try {
        const snapshot = await callRpc(getDesign, { workspaceId, slug: activeSlug, baselineVersion });
        if (token !== baselineRequest.current || activeSlugRef.current !== activeSlug) return;
        setBaselineView({ slug: activeSlug, version: baselineVersion, view: snapshot });
      } catch (failure) {
        if (token !== baselineRequest.current || activeSlugRef.current !== activeSlug) return;
        const message = describeError(failure);
        setBaselineError(message);
        onBaselineErrorRef.current?.(message);
      } finally {
        if (token === baselineRequest.current) setBaselineLoading(false);
      }
    })();
  }, [activeSlug, baselineVersion, callRpc, workspaceId]);

  // Lightweight 4s version poll for live (non-read-only, non-historical) designs.
  const isSnapshotReadOnly = readOnly ?? workspaceId.startsWith("pn:snap:");
  useEffect(() => {
    if (!activeSlug || isSnapshotReadOnly || baselineVersion || disablePolling) return;
    if (!getDesignVersion) return;
    let cancelled = false;
    let inFlight = false;
    const slug = activeSlug;
    const timer = setInterval(() => {
      if (cancelled || inFlight || activeSlugRef.current !== slug) return;
      const existing = loaded.current;
      if (!existing || existing.slug !== slug) return;
      inFlight = true;
      void (async () => {
        try {
          const versionRes = await callRpc(getDesignVersion, { workspaceId, slug });
          if (cancelled || activeSlugRef.current !== slug) return;
          const remoteVersion = versionRes?.version;
          if (!remoteVersion || remoteVersion === loaded.current?.view.version) return;
          const token = ++request.current;
          const next = await callRpc(getDesign, { workspaceId, slug });
          if (cancelled || token !== request.current || activeSlugRef.current !== slug) return;
          setView({ slug, view: next });
          onRemoteUpdateRef.current?.();
        } catch {
          // Silent background poll: transient errors or unmocked handlers never disrupt reading.
        } finally {
          inFlight = false;
        }
      })();
    }, VERSION_POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [activeSlug, baselineVersion, callRpc, disablePolling, isSnapshotReadOnly, workspaceId]);

  // A different design starts fresh: mode and landing reset before the landing effect runs.
  useEffect(() => {
    landedSlug.current = null;
    setMode(null);
    setBaselineView(null);
    setBaselineError(null);
    setBaselineLoading(false);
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

  const liveView = view && view.slug === activeSlug ? view.view : null;
  const activeBaselineSnapshot =
    baselineVersion && baselineView && baselineView.slug === activeSlug && baselineView.version === baselineVersion
      ? baselineView.view
      : null;
  const current = activeBaselineSnapshot ?? liveView;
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
    designs, listError, view, setView, designError, refreshing, refresh, loadDesign,
    liveView, baselineLoading, baselineError,
    activeSlug, activeSlugRef, current, artboards, stages, reports, workflow, starter,
    mode, setMode, activeBoard, reportMeta,
  };
}
