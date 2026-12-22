import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DesignSummary, DesignView } from "../../shared/canvas/rpc";
import { getDesign, getDesignVersion, listDesigns } from "../../shared/canvas/rpc";
import { isStarterPlaceholderDesign, needsDevSyncOf } from "../../shared/canvas/view";
import type { MobileCanvasMode } from "./mobile-overview";
import { describeError, type CallRpc } from "./types";

export interface UseMobileDesignOptions {
  callRpc: CallRpc;
  workspaceId: string;
  initialSlug: string | null;
  initialReportId?: string | null;
  initialArtboardId?: string | null;
}

/** Design list, current design, version refresh and mode landings for the phone canvas. */
export function useMobileDesign({ callRpc, workspaceId, initialSlug, initialReportId, initialArtboardId }: UseMobileDesignOptions) {
  const [tabState, setTabState] = useState<{ slug: string | null }>({ slug: initialSlug });
  const [designs, setDesigns] = useState<DesignSummary[] | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [view, setView] = useState<{ slug: string; view: DesignView } | null>(null);
  const [designError, setDesignError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [mode, setMode] = useState<MobileCanvasMode | null>(null);

  // A task card or detail opened the design page on a specific design.
  useEffect(() => {
    if (initialSlug) setTabState({ slug: initialSlug });
  }, [initialSlug]);

  // What is on screen, for the cheap version check a refresh starts with.
  const loaded = useRef(view);
  loaded.current = view;
  const request = useRef(0);
  const activeSlugRef = useRef<string | null>(initialSlug);
  const landedSlug = useRef<string | null>(null);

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
    async (slug: string) => {
      const token = ++request.current;
      setDesignError(null);
      try {
        const current = loaded.current;
        if (current?.slug === slug) {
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

  const current = view && view.slug === activeSlug ? view.view : null;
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
    activeSlug, activeSlugRef, current, artboards, stages, reports, workflow, starter,
    mode, setMode, activeBoard, reportMeta,
  };
}
