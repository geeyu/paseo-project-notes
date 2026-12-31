import type { HtmlFrameHandle } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { effectiveArtboardLayout, type Anchor, type Manifest } from "../../shared/canvas/design";
import type { ArtboardView } from "../../shared/canvas/rpc";
import {
  HOST_CAPS,
  PAGE_ZOOM_MAX,
  PAGE_ZOOM_MIN,
  PROTOCOL_MARK,
  RUNTIME_REV,
  type RuntimeCommand,
} from "../../shared/canvas/runtime-protocol";
import type { PageCanvasControl, ViewMode } from "./mobile-page-canvas";
import { buildPreviewSrcdoc, fitScale, fitWidthScale, parseRuntimeMessage, usePreviewRuntime } from "./preview";

/** User-intent view mode preference: `"auto"` picks per artboard layout; `"phone"`/`"desktop"` persists across HTML artboards. */
export type ViewModePreference = "auto" | "phone" | "desktop";

/** Remembered per-artboard zoom and pan transform for the current reading session. */
export interface SavedBoardTransform {
  scale: number;
  pan: { x: number; y: number };
}

const ZOOM_STOPS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.85, 1, 1.25, 1.5, 2, 2.5, 3, 4] as const;

/**
 * Resolves the effective mobile viewer layout mode synchronously from user preference + artboard metadata.
 * - No board yet -> `"phone"` (prevents initial desktop flash).
 * - Image artboards -> always `"desktop"`.
 * - Manual `"phone"` / `"desktop"` preference -> persists across all HTML artboard switches.
 * - `"auto"` -> `"flow"` resolves to `"phone"`, `"diagram" | "fixed"` resolves to `"desktop"`.
 */
export function resolveEffectiveViewMode(
  preference: ViewModePreference,
  board: ArtboardView | null,
  manifest: Manifest | null = null,
): ViewMode {
  if (!board) return "phone";
  if (board.kind === "image") return "desktop";
  if (preference === "phone" || preference === "desktop") return preference;
  const manifestBoard = manifest?.artboards.find((candidate) => candidate.id === board.id);
  const layout = effectiveArtboardLayout({
    layout: manifestBoard?.layout ?? board.layout,
    kind: manifestBoard?.kind ?? board.kind,
    height: manifestBoard?.height ?? board.height ?? undefined,
  });
  return layout === "flow" ? "phone" : "desktop";
}

/** Lowest zoom reachable by pinch or `−` button for the given view mode and fit scale. */
export function minZoomForBoard(viewMode: ViewMode, fit: number): number {
  if (viewMode === "phone") {
    return Math.max(PAGE_ZOOM_MIN, Math.min(0.5, fit));
  }
  return Math.max(PAGE_ZOOM_MIN, Math.min(0.25, fit * 0.85));
}

/** Steps smoothly through ergonomic zoom stops (always including `minZoom`, `fit`, `100%`, and `maxZoom`). */
export function stepZoomScale(
  current: number,
  direction: 1 | -1,
  minZoom: number,
  maxZoom = PAGE_ZOOM_MAX,
  fit?: number,
): number {
  const candidates = new Set<number>([minZoom, maxZoom]);
  if (typeof fit === "number" && Number.isFinite(fit) && fit >= minZoom && fit <= maxZoom) {
    candidates.add(Number(fit.toFixed(3)));
  }
  for (const stop of ZOOM_STOPS) {
    if (stop >= minZoom - 0.001 && stop <= maxZoom + 0.001) {
      candidates.add(Math.min(maxZoom, Math.max(minZoom, stop)));
    }
  }
  const sorted = [...candidates].sort((a, b) => a - b);
  const eps = 0.015;
  if (direction > 0) {
    const next = sorted.find((stop) => stop > current + eps);
    return next ?? maxZoom;
  }
  for (let i = sorted.length - 1; i >= 0; i -= 1) {
    if (sorted[i]! < current - eps) return sorted[i]!;
  }
  return minZoom;
}

export interface UseMobileCanvasViewportOptions {
  activeSlug: string | null;
  viewingVersion: string | null;
  manifest?: Manifest | null;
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
 * Encapsulates mobile artboard viewport measurement, 3-state view-mode preference, per-board zoom/pan
 * session persistence, pinch gesture lock, iframe runtime command bridge, and HTML document caching.
 */
export function useMobileCanvasViewport({
  activeSlug,
  viewingVersion,
  manifest = null,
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
  const [viewModePreference, setViewModePreference] = useState<ViewModePreference>("auto");
  const [gesturing, setGesturing] = useState(false);
  const [grayscale, setGrayscale] = useState(false);
  const [motionSlow, setMotionSlow] = useState(false);
  const [motionReduced, setMotionReduced] = useState(false);
  const [compareStep, setCompareStep] = useState(0);
  const [, setPageScaleTick] = useState(0);

  const viewMode = useMemo(
    () => resolveEffectiveViewMode(viewModePreference, activeBoard, manifest),
    [viewModePreference, activeBoard, manifest],
  );
  const isViewModeLocked = viewModePreference !== "auto";

  const pendingCenter = useRef<Set<string>>(new Set());
  const lastEffectBoardKey = useRef<string | null>(null);
  const gesturingRef = useRef(false);
  gesturingRef.current = gesturing;
  const deferredViewportSync = useRef(false);
  const lastSyncedInputRef = useRef<{
    canvasWidth: number;
    canvasHeight: number;
    heights: Record<string, number>;
    boardId: string | undefined;
    viewMode: ViewMode;
  } | null>(null);
  const canvasControl = useRef<PageCanvasControl | null>(null);
  const boardTransforms = useRef(new Map<string, SavedBoardTransform>());
  const pageScales = useRef<Record<string, number>>({});
  const pagePans = useRef<Record<string, { x: number; y: number }>>({});
  const documents = useRef(new Map<string, string>());
  const previewRuntime = usePreviewRuntime();
  const lastPreviewRuntime = useRef(previewRuntime);
  if (lastPreviewRuntime.current !== previewRuntime) {
    lastPreviewRuntime.current = previewRuntime;
    documents.current.clear();
  }
  const sharedDemoState = useRef<Record<string, unknown>>({});
  const frames = useRef(new Map<string, HtmlFrameHandle>());
  const measuredHeights = useRef<Record<string, number>>({});

  // Reset cached documents, demo state, view-mode preference, and per-artboard transforms ONLY on design switch.
  useEffect(() => {
    documents.current.clear();
    sharedDemoState.current = {};
    setHeights({});
    measuredHeights.current = {};
    setViewModePreference("auto");
    gesturingRef.current = false;
    setGesturing(false);
    deferredViewportSync.current = false;
    lastSyncedInputRef.current = null;
    pendingCenter.current.clear();
    lastEffectBoardKey.current = null;
    boardTransforms.current.clear();
    pageScales.current = {};
    pagePans.current = {};
    setCompareStep(0);
  }, [activeSlug]);

  // Artboard switches reset per-board overlay comparison and active-gesture flag, never user view-mode preference.
  useEffect(() => {
    setCompareStep(0);
    gesturingRef.current = false;
    setGesturing(false);
  }, [activeBoard?.id]);

  const viewWidth = Math.max(1, canvasWidth);
  const viewHeight = Math.max(1, canvasHeight);
  const scaleKey = (artboard: ArtboardView, mode: ViewMode = viewMode): string => `${artboard.id}:${mode}`;
  const heightKey = (artboard: ArtboardView, mode: ViewMode = viewMode): string => `${artboard.id}:${mode}`;

  function isPhoneFlow(artboard: ArtboardView, mode: ViewMode = viewMode): boolean {
    return artboard.kind !== "image" && mode === "phone";
  }

  function frameSize(artboard: ArtboardView, mode: ViewMode = viewMode): { width: number; height: number } {
    if (artboard.kind === "image") {
      return { width: Math.max(1, artboard.width), height: Math.max(1, artboard.height ?? viewHeight) };
    }
    if (mode === "desktop") {
      return {
        width: Math.max(1, artboard.width),
        height: Math.max(1, artboard.height ?? measuredHeights.current[heightKey(artboard, mode)] ?? viewHeight),
      };
    }
    return {
      width: viewWidth,
      height: Math.max(1, measuredHeights.current[heightKey(artboard, mode)] ?? artboard.height ?? viewHeight),
    };
  }

  function zoomViewport(): { width: number; height: number } {
    return { width: viewWidth, height: viewHeight };
  }

  function fitFor(artboard: ArtboardView, mode: ViewMode = viewMode): number {
    const frame = frameSize(artboard, mode);
    if (artboard.kind === "image" || (mode === "desktop" && artboard.height != null)) {
      return fitScale(frame.width, frame.height, viewWidth, viewHeight);
    }
    return fitWidthScale(frame.width, viewWidth);
  }

  function defaultScaleFor(artboard: ArtboardView, mode: ViewMode = viewMode): number {
    if (isPhoneFlow(artboard, mode)) return 1;
    return fitFor(artboard, mode);
  }

  function minZoomFor(artboard: ArtboardView, mode: ViewMode = viewMode): number {
    return minZoomForBoard(mode, fitFor(artboard, mode));
  }

  function recordTransform(key: string, scale: number, pan: { x: number; y: number }): void {
    boardTransforms.current.set(key, { scale, pan });
    pageScales.current = { ...pageScales.current, [key]: scale };
    pagePans.current = { ...pagePans.current, [key]: pan };
  }

  function postCommand(artboard: ArtboardView, command: RuntimeCommand): void {
    frames.current.get(artboard.id)?.postMessage({ mark: PROTOCOL_MARK, ...command });
  }

  function sendScale(
    artboard: ArtboardView,
    scale: number,
    center = false,
    restorePan?: { x: number; y: number },
    modeOverride?: ViewMode,
  ): void {
    const mode = modeOverride ?? viewMode;
    const key = scaleKey(artboard, mode);
    const nextPan = center ? { x: 0, y: 0 } : (restorePan ?? boardTransforms.current.get(key)?.pan ?? pagePans.current[key] ?? { x: 0, y: 0 });
    postCommand(artboard, {
      type: "page-zoom",
      scale,
      viewport: zoomViewport(),
      viewMode: mode,
      ...(mode === "desktop" ? { designWidth: artboard.width } : {}),
      designHeight: artboard.height ?? undefined,
      fitScale: fitFor(artboard, mode),
      nativeScroll: isPhoneFlow(artboard, mode),
      ...(center ? { center: true } : restorePan ? { pan: restorePan } : {}),
    });
    recordTransform(key, scale, nextPan);
    setPageScaleTick((tick) => tick + 1);
  }

  function zoomIn(artboard: ArtboardView): void {
    const key = scaleKey(artboard);
    const current = boardTransforms.current.get(key)?.scale ?? pageScales.current[key] ?? defaultScaleFor(artboard);
    const next = stepZoomScale(current, 1, minZoomFor(artboard), PAGE_ZOOM_MAX, fitFor(artboard));
    if (artboard.kind === "image") {
      recordTransform(key, next, boardTransforms.current.get(key)?.pan ?? { x: 0, y: 0 });
      setPageScaleTick((tick) => tick + 1);
      return;
    }
    postCommand(artboard, { type: "zoom-in", scale: next });
    recordTransform(key, next, boardTransforms.current.get(key)?.pan ?? { x: 0, y: 0 });
    setPageScaleTick((tick) => tick + 1);
  }

  function zoomOut(artboard: ArtboardView): void {
    const key = scaleKey(artboard);
    const current = boardTransforms.current.get(key)?.scale ?? pageScales.current[key] ?? defaultScaleFor(artboard);
    const next = stepZoomScale(current, -1, minZoomFor(artboard), PAGE_ZOOM_MAX, fitFor(artboard));
    if (artboard.kind === "image") {
      recordTransform(key, next, boardTransforms.current.get(key)?.pan ?? { x: 0, y: 0 });
      setPageScaleTick((tick) => tick + 1);
      return;
    }
    postCommand(artboard, { type: "zoom-out", scale: next });
    recordTransform(key, next, boardTransforms.current.get(key)?.pan ?? { x: 0, y: 0 });
    setPageScaleTick((tick) => tick + 1);
  }

  function zoomReset(artboard: ArtboardView): void {
    const key = scaleKey(artboard);
    const base = defaultScaleFor(artboard);
    gesturingRef.current = false;
    setGesturing(false);
    if (artboard.kind === "image") {
      recordTransform(key, base, { x: 0, y: 0 });
      setPageScaleTick((tick) => tick + 1);
      return;
    }
    postCommand(artboard, { type: "zoom-reset", scale: base });
    recordTransform(key, base, { x: 0, y: 0 });
    setPageScaleTick((tick) => tick + 1);
  }

  function zoomSet(artboard: ArtboardView, scale: number, center = false): void {
    const clamped = Math.max(PAGE_ZOOM_MIN, Math.min(PAGE_ZOOM_MAX, scale));
    const key = scaleKey(artboard);
    const nextPan = center ? { x: 0, y: 0 } : (boardTransforms.current.get(key)?.pan ?? { x: 0, y: 0 });
    postCommand(artboard, { type: "zoom-set", scale: clamped, center });
    recordTransform(key, clamped, nextPan);
    setPageScaleTick((tick) => tick + 1);
  }

  function handleMessage(artboard: ArtboardView, message: unknown): void {
    const parsed = parseRuntimeMessage(message);
    if (!parsed) return;
    if (parsed.type === "hello") {
      postCommand(artboard, { type: "welcome", rev: RUNTIME_REV, caps: HOST_CAPS.filter((cap) => cap === "page-zoom") });
      return;
    }
    if ((parsed.type === "ready" || parsed.type === "size") && artboard.kind !== "image") {
      const height = Math.ceil(parsed.height);
      const key = heightKey(artboard);
      measuredHeights.current[key] = height;
      setHeights((previous) => (previous[key] === height ? previous : { ...previous, [key]: height }));
    }
    if (parsed.type === "ready") {
      const key = scaleKey(artboard);
      const saved = boardTransforms.current.get(key);
      if (canvasWidth > 0) {
        const needsCenter = pendingCenter.current.has(artboard.id) || saved === undefined;
        pendingCenter.current.delete(artboard.id);
        sendScale(artboard, saved?.scale ?? defaultScaleFor(artboard), needsCenter, needsCenter ? undefined : saved?.pan);
      } else {
        pendingCenter.current.add(artboard.id);
      }
      postCommand(artboard, { type: "annotate", on: annotate });
      postCommand(artboard, { type: "grayscale", enabled: grayscale });
      postCommand(artboard, { type: "motion", speed: motionSlow ? 0.25 : 1, reduced: motionReduced });
      if (Object.keys(sharedDemoState.current).length > 0) {
        postCommand(artboard, { type: "dc-state-sync", state: sharedDemoState.current });
      }
      return;
    }
    if (parsed.type === "page-scale") {
      const isGesturing = parsed.active === true || parsed.gesturing === true;
      gesturingRef.current = isGesturing;
      setGesturing(isGesturing);
      const key = scaleKey(artboard);
      const pan = parsed.pan ?? { x: 0, y: 0 };
      const previous = boardTransforms.current.get(key);
      if (previous && previous.scale === parsed.scale && previous.pan.x === pan.x && previous.pan.y === pan.y) {
        return;
      }
      recordTransform(key, parsed.scale, pan);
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

  // Update the frame viewport when container dimensions or measured height change without interrupting active gestures.
  useEffect(() => {
    if (canvasWidth <= 0 || !activeBoard) return;
    const prevInput = lastSyncedInputRef.current;
    const inputsChanged =
      !prevInput ||
      prevInput.canvasWidth !== canvasWidth ||
      prevInput.canvasHeight !== canvasHeight ||
      prevInput.heights !== heights ||
      prevInput.boardId !== activeBoard.id ||
      prevInput.viewMode !== viewMode;
    if (!inputsChanged && !deferredViewportSync.current) return;
    if (gesturing || gesturingRef.current) {
      deferredViewportSync.current = true;
      return;
    }
    deferredViewportSync.current = false;
    lastSyncedInputRef.current = {
      canvasWidth,
      canvasHeight,
      heights,
      boardId: activeBoard.id,
      viewMode,
    };
    const key = scaleKey(activeBoard);
    const switched = lastEffectBoardKey.current !== key;
    lastEffectBoardKey.current = key;
    const saved = boardTransforms.current.get(key);
    const needsCenter = pendingCenter.current.has(activeBoard.id) || saved === undefined;
    pendingCenter.current.delete(activeBoard.id);
    const targetScale = saved?.scale ?? defaultScaleFor(activeBoard);
    if (saved === undefined && activeBoard.kind !== "image") {
      recordTransform(key, targetScale, { x: 0, y: 0 });
    }
    postCommand(activeBoard, {
      type: "page-zoom",
      scale: targetScale,
      viewport: zoomViewport(),
      viewMode,
      ...(viewMode === "desktop" ? { designWidth: activeBoard.width } : {}),
      designHeight: activeBoard.height ?? undefined,
      fitScale: fitFor(activeBoard, viewMode),
      nativeScroll: isPhoneFlow(activeBoard),
      ...(needsCenter ? { center: true } : switched && saved ? { pan: saved.pan } : { preservePan: true }),
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canvasWidth, canvasHeight, heights, activeBoard?.id, viewMode, gesturing]);

  const setViewMode = useCallback(
    (next: ViewMode): void => {
      setViewModePreference(next);
      gesturingRef.current = false;
      setGesturing(false);
      if (!activeBoard || activeBoard.kind === "image") return;
      const natural = defaultScaleFor(activeBoard, next);
      const nextKey = scaleKey(activeBoard, next);
      pendingCenter.current.add(activeBoard.id);
      recordTransform(nextKey, natural, { x: 0, y: 0 });
      if (next === viewMode) {
        postCommand(activeBoard, {
          type: "set-view-mode",
          viewMode: next,
          ...(next === "desktop" ? { designWidth: activeBoard.width } : {}),
          designHeight: activeBoard.height ?? undefined,
          fitScale: fitFor(activeBoard, next),
          viewport: zoomViewport(),
          nativeScroll: isPhoneFlow(activeBoard, next),
          scale: natural,
        });
      }
      setPageScaleTick((tick) => tick + 1);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [activeBoard, viewMode, viewWidth, viewHeight],
  );

  const toggleViewMode = useCallback((): void => {
    if (!activeBoard || activeBoard.kind === "image") return;
    setViewMode(viewMode === "phone" ? "desktop" : "phone");
  }, [activeBoard, setViewMode, viewMode]);

  const resetViewModeAuto = useCallback((): void => {
    setViewModePreference("auto");
    gesturingRef.current = false;
    setGesturing(false);
    if (!activeBoard) return;
    const resolved = resolveEffectiveViewMode("auto", activeBoard, manifest);
    const natural = defaultScaleFor(activeBoard, resolved);
    const nextKey = scaleKey(activeBoard, resolved);
    pendingCenter.current.add(activeBoard.id);
    recordTransform(nextKey, natural, { x: 0, y: 0 });
    if (resolved === viewMode && activeBoard.kind !== "image") {
      postCommand(activeBoard, {
        type: "set-view-mode",
        viewMode: resolved,
        ...(resolved === "desktop" ? { designWidth: activeBoard.width } : {}),
        designHeight: activeBoard.height ?? undefined,
        fitScale: fitFor(activeBoard, resolved),
        viewport: zoomViewport(),
        nativeScroll: isPhoneFlow(activeBoard, resolved),
        scale: natural,
      });
    }
    setPageScaleTick((tick) => tick + 1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeBoard, manifest, viewMode, viewWidth, viewHeight]);

  useEffect(() => {
    for (const artboard of artboards) postCommand(artboard, { type: "annotate", on: annotate });
  }, [annotate, artboards]);

  useEffect(() => {
    for (const artboard of artboards) postCommand(artboard, { type: "motion", speed: motionSlow ? 0.25 : 1, reduced: motionReduced });
  }, [motionSlow, motionReduced, artboards]);

  useEffect(() => {
    for (const artboard of artboards) postCommand(artboard, { type: "grayscale", enabled: grayscale });
  }, [grayscale, artboards]);

  function documentFor(artboard: ArtboardView): string {
    const key = `${activeSlug ?? ""}:${viewingVersion ?? "live"}:${artboard.id}:${artboard.version}:${previewRuntime ? "rt" : "boot"}`;
    const cached = documents.current.get(key);
    if (cached !== undefined) return cached;
    const html = artboard.html === null ? "" : buildPreviewSrcdoc(artboard.html, undefined, previewRuntime);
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
    viewModePreference,
    isViewModeLocked,
    gesturing,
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
    boardTransforms,
    pageScales,
    pagePans,
    scaleKey,
    heightKey,
    fitFor,
    defaultScaleFor,
    minZoomFor,
    postCommand,
    sendScale,
    zoomIn,
    zoomOut,
    zoomReset,
    zoomSet,
    handleMessage,
    setViewMode,
    switchViewMode: setViewMode,
    toggleViewMode,
    resetViewModeAuto,
    documentFor,
  };
}
