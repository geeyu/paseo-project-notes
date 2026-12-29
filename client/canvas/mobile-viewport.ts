import type { HtmlFrameHandle } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState } from "react";
import { effectiveArtboardLayout, type Anchor } from "../../shared/canvas/design";
import type { ArtboardView } from "../../shared/canvas/rpc";
import { HOST_CAPS, PROTOCOL_MARK, RUNTIME_REV, type RuntimeCommand } from "../../shared/canvas/runtime-protocol";
import type { PageCanvasControl, ViewMode } from "./mobile-page-canvas";
import { fitScale, fitWidthScale, parseRuntimeMessage, previewHtml } from "./preview";

export interface UseMobileCanvasViewportOptions {
  activeSlug: string | null;
  viewingVersion: string | null;
  artboards: readonly ArtboardView[];
  activeBoard: ArtboardView | null;
  annotate: boolean;
  onNavigateIndex(index: number): void;
  onStepArtboard(delta: -1 | 1): void;
  onTapStage(): void;
  onPickElement(payload: { artboardId: string; anchor: Anchor; canExpand?: boolean; canShrink?: boolean }): void;
  onWarn(message: string): void;
  t(key: string, values?: Record<string, string | number>): string;
}

/**
 * Encapsulates mobile artboard viewport measurement, zoom/pan sync, iframe runtime command bridge,
 * HTML document caching, grayscale/motion flags, and overlay comparison cycling.
 */
export function useMobileCanvasViewport({
  activeSlug,
  viewingVersion,
  artboards,
  activeBoard,
  annotate,
  onNavigateIndex,
  onStepArtboard,
  onTapStage,
  onPickElement,
  onWarn,
  t,
}: UseMobileCanvasViewportOptions) {
  const [canvasWidth, setCanvasWidth] = useState(0);
  const [canvasHeight, setCanvasHeight] = useState(0);
  const [heights, setHeights] = useState<Record<string, number>>({});
  const [viewMode, setViewMode] = useState<ViewMode>("desktop");
  const [grayscale, setGrayscale] = useState(false);
  const [motionSlow, setMotionSlow] = useState(false);
  const [motionReduced, setMotionReduced] = useState(false);
  const [compareStep, setCompareStep] = useState(0);
  const [, setPageScaleTick] = useState(0);

  const pendingCenter = useRef<Set<string>>(new Set());
  const canvasControl = useRef<PageCanvasControl | null>(null);
  const pageScales = useRef<Record<string, number>>({});
  const pagePans = useRef<Record<string, { x: number; y: number }>>({});
  const documents = useRef(new Map<string, string>());
  const sharedDemoState = useRef<Record<string, unknown>>({});
  const frames = useRef(new Map<string, HtmlFrameHandle>());
  const measuredHeights = useRef<Record<string, number>>({});

  // Reset cached documents, demo state, and per-artboard transforms when switching designs.
  useEffect(() => {
    documents.current.clear();
    sharedDemoState.current = {};
    setHeights({});
    measuredHeights.current = {};
    setViewMode("desktop");
    pendingCenter.current.clear();
    pageScales.current = {};
    pagePans.current = {};
    setCompareStep(0);
  }, [activeSlug]);

  // Each artboard picks its comfortable initial view mode: flow reflows, diagram/fixed fit the screen.
  useEffect(() => {
    if (!activeBoard) return;
    const layout = effectiveArtboardLayout(activeBoard);
    setViewMode(layout === "flow" ? "phone" : "desktop");
    setCompareStep(0);
    // Only an artboard change resets the mode; layout edits keep the reader's choice until remount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeBoard?.id]);

  const viewWidth = Math.max(1, canvasWidth);
  const viewHeight = Math.max(1, canvasHeight);
  const scaleKey = (artboard: ArtboardView): string => `${artboard.id}:${viewMode}`;
  const heightKey = (artboard: ArtboardView): string => `${artboard.id}:${viewMode}`;

  function frameSize(artboard: ArtboardView): { width: number; height: number } {
    if (artboard.height != null) return { width: Math.max(1, artboard.width), height: Math.max(1, artboard.height) };
    if (viewMode === "desktop") {
      return { width: Math.max(1, artboard.width), height: Math.max(1, measuredHeights.current[heightKey(artboard)] ?? viewHeight) };
    }
    return { width: viewWidth, height: Math.max(1, measuredHeights.current[heightKey(artboard)] ?? viewHeight) };
  }

  function zoomViewport(artboard: ArtboardView): { width: number; height: number } {
    const frame = frameSize(artboard);
    return {
      width: Math.max(1, Math.min(frame.width, viewWidth)),
      height: Math.max(1, Math.min(frame.height, viewHeight)),
    };
  }

  function fitFor(artboard: ArtboardView): number {
    const frame = frameSize(artboard);
    if (artboard.height == null) return fitWidthScale(frame.width, viewWidth);
    return fitScale(frame.width, frame.height, viewWidth, viewHeight);
  }

  function defaultScaleFor(artboard: ArtboardView): number {
    if (viewMode === "phone" && effectiveArtboardLayout(artboard) === "flow") return 1;
    return fitFor(artboard);
  }

  function postCommand(artboard: ArtboardView, command: RuntimeCommand): void {
    frames.current.get(artboard.id)?.postMessage({ mark: PROTOCOL_MARK, ...command });
  }

  function isPhoneFlow(artboard: ArtboardView): boolean {
    return artboard.height == null && viewMode === "phone";
  }

  function sendScale(artboard: ArtboardView, scale: number, center = false): void {
    postCommand(artboard, {
      type: "page-zoom",
      scale,
      viewport: zoomViewport(artboard),
      nativeScroll: isPhoneFlow(artboard),
      ...(center ? { center: true } : {}),
    });
    pageScales.current = { ...pageScales.current, [scaleKey(artboard)]: scale };
    setPageScaleTick((tick) => tick + 1);
  }

  function handleMessage(artboard: ArtboardView, message: unknown): void {
    const parsed = parseRuntimeMessage(message);
    if (!parsed) return;
    if (parsed.type === "hello") {
      postCommand(artboard, { type: "welcome", rev: RUNTIME_REV, caps: HOST_CAPS.filter((cap) => cap === "page-zoom") });
      return;
    }
    if ((parsed.type === "ready" || parsed.type === "size") && artboard.height == null) {
      const height = Math.ceil(parsed.height);
      const key = heightKey(artboard);
      measuredHeights.current[key] = height;
      setHeights((previous) => (previous[key] === height ? previous : { ...previous, [key]: height }));
    }
    if (parsed.type === "ready") {
      const key = scaleKey(artboard);
      const stored = pageScales.current[key];
      const center = pendingCenter.current.has(artboard.id) || stored === undefined;
      pendingCenter.current.delete(artboard.id);
      sendScale(artboard, stored ?? defaultScaleFor(artboard), center);
      postCommand(artboard, { type: "annotate", on: annotate });
      postCommand(artboard, { type: "motion", speed: motionSlow ? 0.25 : 1, reduced: motionReduced });
      if (Object.keys(sharedDemoState.current).length > 0) {
        postCommand(artboard, { type: "dc-state-sync", state: sharedDemoState.current });
      }
      return;
    }
    if (parsed.type === "page-scale") {
      const key = scaleKey(artboard);
      const wasNative = Math.abs((pageScales.current[key] ?? 1) - 1) < 0.02;
      const isNowNative = Math.abs(parsed.scale - 1) < 0.02;
      if (parsed.active === true && wasNative === isNowNative) return;
      const pan = parsed.pan ?? { x: 0, y: 0 };
      const previousPan = pagePans.current[key];
      if (previousPan?.x === pan.x && previousPan?.y === pan.y && pageScales.current[key] === parsed.scale) return;
      pageScales.current = { ...pageScales.current, [key]: parsed.scale };
      pagePans.current = { ...pagePans.current, [key]: pan };
      setPageScaleTick((tick) => tick + 1);
      return;
    }
    if (parsed.type === "dc-state-update") {
      sharedDemoState.current = { ...parsed.state };
      for (const board of artboards) {
        if (board.id !== artboard.id) postCommand(board, { type: "dc-state-sync", state: sharedDemoState.current });
      }
      return;
    }
    if (parsed.type === "tap") {
      onTapStage();
      return;
    }
    if (parsed.type === "swipe") {
      onStepArtboard(parsed.delta);
      return;
    }
    if (parsed.type === "pick") {
      if (!annotate) return;
      const picked = parsed.anchor ?? parsed.picked;
      onPickElement({
        artboardId: artboard.id,
        anchor: { artboardId: artboard.id, ...picked },
        canExpand: parsed.canExpand,
        canShrink: parsed.canShrink,
      });
      return;
    }
    if (parsed.type !== "navigate") return;
    if (parsed.file !== undefined) {
      const index = artboards.findIndex((candidate) => candidate.file === parsed.file);
      if (index >= 0) onNavigateIndex(index);
      else onWarn(t("noSuchPage", { file: parsed.file }));
      return;
    }
    const index = artboards.findIndex((candidate) => candidate.id === parsed.artboard);
    if (index >= 0) onNavigateIndex(index);
    else onWarn(t("noSuchArtboard", { id: parsed.artboard ?? "" }));
  }

  // Update the frame viewport when container dimensions or measured height change without snapping user pan.
  useEffect(() => {
    if (canvasWidth <= 0 || !activeBoard) return;
    const key = scaleKey(activeBoard);
    const hasStored = pageScales.current[key] !== undefined;
    const needsCenter = pendingCenter.current.has(activeBoard.id) || !hasStored;
    postCommand(activeBoard, {
      type: "page-zoom",
      scale: pageScales.current[key] ?? defaultScaleFor(activeBoard),
      viewport: zoomViewport(activeBoard),
      nativeScroll: isPhoneFlow(activeBoard),
      ...(needsCenter ? { center: true } : { preservePan: true }),
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canvasWidth, canvasHeight, heights, activeBoard?.id, viewMode]);

  function switchViewMode(next: ViewMode): void {
    if (!activeBoard || next === viewMode) return;
    setViewMode(next);
    pendingCenter.current.add(activeBoard.id);
    const width = activeBoard.height != null ? activeBoard.width : next === "desktop" ? activeBoard.width : viewWidth;
    const height = activeBoard.height ?? measuredHeights.current[`${activeBoard.id}:${next}`] ?? viewHeight;
    const fit = activeBoard.height == null ? fitWidthScale(width, viewWidth) : fitScale(width, Math.max(1, height), viewWidth, viewHeight);
    const natural = next === "phone" && effectiveArtboardLayout(activeBoard) === "flow" ? 1 : fit;
    pageScales.current = { ...pageScales.current, [`${activeBoard.id}:${next}`]: natural };
    setPageScaleTick((tick) => tick + 1);
  }

  useEffect(() => {
    for (const artboard of artboards) postCommand(artboard, { type: "annotate", on: annotate });
  }, [annotate, artboards]);

  useEffect(() => {
    for (const artboard of artboards) postCommand(artboard, { type: "motion", speed: motionSlow ? 0.25 : 1, reduced: motionReduced });
  }, [motionSlow, motionReduced, artboards]);

  function documentFor(artboard: ArtboardView): string {
    const key = `${activeSlug ?? ""}:${viewingVersion ?? "live"}:${artboard.id}:${artboard.version}:${grayscale ? "gray" : "color"}`;
    const cached = documents.current.get(key);
    if (cached !== undefined) return cached;
    let html = artboard.html === null ? "" : previewHtml(artboard.html);
    if (grayscale && html) {
      const grayStyle = "<style data-dc-grayscale=\"1\">html{filter:grayscale(100%)!important;}</style>";
      html = /<\/head>/i.test(html) ? html.replace(/<\/head>/i, `${grayStyle}</head>`) : `${grayStyle}${html}`;
    }
    if (documents.current.size > 96) documents.current.clear();
    documents.current.set(key, html);
    return html;
  }

  return {
    canvasWidth,
    canvasHeight,
    setCanvasWidth,
    setCanvasHeight,
    viewWidth,
    viewHeight,
    heights,
    viewMode,
    grayscale,
    setGrayscale,
    motionSlow,
    setMotionSlow,
    motionReduced,
    setMotionReduced,
    compareStep,
    setCompareStep,
    canvasControl,
    frames,
    pageScales,
    pagePans,
    scaleKey,
    heightKey,
    fitFor,
    defaultScaleFor,
    postCommand,
    sendScale,
    handleMessage,
    switchViewMode,
    documentFor,
  };
}
