import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { createElement, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import {
  fromRuntimeSchema,
  HOST_CAPS,
  PROTOCOL_MARK,
  RUNTIME_REV,
  type RuntimeCommand,
} from "../../shared/canvas/runtime-protocol";
import { toneColor } from "../kit";
import { FONT } from "./desktop-report";
import type { ArtboardItem, PresentTranslate } from "./present-slide";
import { buildSrcdoc } from "./runtime";

export interface DiagramLightboxSlide {
  artboard: ArtboardItem;
  stageTitle: string | null;
}

export interface DiagramLightboxProps {
  theme: PluginTheme;
  t: PresentTranslate;
  slides: readonly DiagramLightboxSlide[];
  activeIndex: number;
  hideProtoNav?: boolean;
  onChangeIndex(nextIndex: number): void;
  onClose(): void;
}

const MIN_ZOOM = 0.5;
const MAX_ZOOM = 4;
const ZOOM_STEPS = [0.5, 0.75, 1, 1.25, 1.5, 2, 2.5, 3, 4] as const;

function clampZoom(value: number): number {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, value));
}

/**
 * Full-screen zoom & pan inspection lightbox (50%–400%) for dense SVG/HTML diagrams and images.
 * Uses a transparent interactive glass overlay over iframes so wheel zoom and click-drag panning
 * stay silky smooth without being hijacked by embedded document scrollbars.
 */
export function DiagramLightbox({
  theme,
  t,
  slides,
  activeIndex,
  hideProtoNav = false,
  onChangeIndex,
  onClose,
}: DiagramLightboxProps) {
  const { colors } = theme;
  const accentText = toneColor(theme, "accent", "text");
  const slide = slides[activeIndex] ?? null;
  const artboard = slide?.artboard ?? null;
  const boardW = artboard?.width && artboard.width > 0 ? artboard.width : 1280;
  const defaultH = artboard?.height && artboard.height > 0 ? artboard.height : boardW <= 520 ? 844 : 820;

  const [zoom, setZoom] = useState(1);
  const [dragging, setDragging] = useState(false);
  const [measuredH, setMeasuredH] = useState(defaultH);
  const [stageSize, setStageSize] = useState({ width: 1200, height: 760 });

  const stageRef = useRef<HTMLDivElement | null>(null);
  const stageRectRef = useRef<{ left: number; top: number; width: number; height: number }>({
    left: 0,
    top: 0,
    width: 1200,
    height: 760,
  });
  const transformRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<{ x: number; y: number; zoom: number }>({ x: 0, y: 0, zoom: 1 });
  const rafRef = useRef(0);
  const syncZoomTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const dragRef = useRef<{ startX: number; startY: number; panX: number; panY: number; pointerId: number } | null>(null);
  const initializedForRef = useRef<string | null>(null);

  const flushTransformDom = useCallback(() => {
    rafRef.current = 0;
    const node = transformRef.current;
    if (!node) return;
    const cur = viewRef.current;
    node.style.transform = `translate3d(${cur.x}px, ${cur.y}px, 0) scale(${cur.zoom})`;
  }, []);

  const scheduleTransformDom = useCallback(() => {
    if (rafRef.current) return;
    if (typeof requestAnimationFrame === "function") {
      rafRef.current = requestAnimationFrame(flushTransformDom);
    } else {
      flushTransformDom();
    }
  }, [flushTransformDom]);

  const scheduleZoomStateSync = useCallback(() => {
    if (syncZoomTimerRef.current) clearTimeout(syncZoomTimerRef.current);
    syncZoomTimerRef.current = setTimeout(() => {
      syncZoomTimerRef.current = null;
      const next = viewRef.current.zoom;
      setZoom((prev) => (Math.abs(prev - next) < 0.001 ? prev : next));
    }, 100);
  }, []);

  const applyViewImmediate = useCallback(
    (nextZoom: number, nextX: number, nextY: number) => {
      viewRef.current = { x: nextX, y: nextY, zoom: nextZoom };
      if (syncZoomTimerRef.current) {
        clearTimeout(syncZoomTimerRef.current);
        syncZoomTimerRef.current = null;
      }
      flushTransformDom();
      setZoom(nextZoom);
    },
    [flushTransformDom],
  );

  useEffect(
    () => () => {
      if (rafRef.current && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = 0;
      }
      if (syncZoomTimerRef.current) {
        clearTimeout(syncZoomTimerRef.current);
        syncZoomTimerRef.current = null;
      }
    },
    [],
  );

  const srcDoc = useMemo(
    () => (artboard?.html ? buildSrcdoc(artboard.html) : null),
    [artboard?.html],
  );

  const computeFitZoom = useCallback(
    (w: number, h: number, stageW: number, stageH: number) => {
      if (stageW <= 0 || stageH <= 0) return 1;
      const pad = 48;
      const ratio = Math.min((stageW - pad * 2) / Math.max(w, 1), (stageH - pad * 2) / Math.max(h, 1));
      return clampZoom(Math.min(1.25, ratio));
    },
    [],
  );

  const resetView = useCallback(() => {
    const nextZoom = computeFitZoom(boardW, measuredH, stageSize.width, stageSize.height);
    applyViewImmediate(nextZoom, 0, 0);
  }, [applyViewImmediate, boardW, computeFitZoom, measuredH, stageSize.height, stageSize.width]);

  // Reset height & view whenever switching slide.
  useEffect(() => {
    setMeasuredH(defaultH);
    viewRef.current = { x: 0, y: 0, zoom: viewRef.current.zoom };
    flushTransformDom();
    initializedForRef.current = null;
  }, [artboard?.id, defaultH, flushTransformDom]);

  useEffect(() => {
    if (!artboard) return;
    if (initializedForRef.current === artboard.id) return;
    initializedForRef.current = artboard.id;
    applyViewImmediate(computeFitZoom(boardW, measuredH, stageSize.width, stageSize.height), 0, 0);
  }, [applyViewImmediate, artboard, boardW, computeFitZoom, measuredH, stageSize.height, stageSize.width]);

  const stepZoom = useCallback(
    (dir: 1 | -1) => {
      const current = viewRef.current.zoom;
      const next =
        dir > 0
          ? (ZOOM_STEPS.find((s) => s > current + 0.01) ?? MAX_ZOOM)
          : ([...ZOOM_STEPS].reverse().find((s) => s < current - 0.01) ?? MIN_ZOOM);
      applyViewImmediate(next, viewRef.current.x, viewRef.current.y);
    },
    [applyViewImmediate],
  );

  const canPrev = activeIndex > 0;
  const canNext = activeIndex < slides.length - 1;

  const postToFrame = useCallback((cmd: RuntimeCommand) => {
    try {
      iframeRef.current?.contentWindow?.postMessage({ mark: PROTOCOL_MARK, ...cmd }, "*");
    } catch {
      /* ignore */
    }
  }, []);

  const syncRuntime = useCallback(() => {
    postToFrame({ type: "welcome", rev: RUNTIME_REV, caps: [...HOST_CAPS] });
    postToFrame({
      type: "host-options",
      nativeScroll: true,
      metaAnnotate: false,
      showPinsInPreview: false,
      hideProtoNav,
    });
    postToFrame({ type: "mode", mode: "preview" });
    postToFrame({ type: "pins", pins: [], selectedId: null });
  }, [hideProtoNav, postToFrame]);

  useEffect(() => {
    if (Platform.OS !== "web" || typeof window === "undefined") return;
    const node = stageRef.current;
    if (!node) return;
    const update = () => {
      const rect = node.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        stageRectRef.current = { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
        setStageSize((prev) => {
          const w = Math.floor(rect.width);
          const h = Math.floor(rect.height);
          return prev.width === w && prev.height === h ? prev : { width: w, height: h };
        });
      }
    };
    update();
    if (typeof ResizeObserver === "function") {
      const observer = new ResizeObserver(update);
      observer.observe(node);
      return () => observer.disconnect();
    }
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, []);

  useEffect(() => {
    if (Platform.OS !== "web" || typeof window === "undefined" || !srcDoc) return;
    const onMessage = (event: MessageEvent) => {
      const frame = iframeRef.current;
      if (!frame || event.source !== frame.contentWindow) return;
      const parsed = fromRuntimeSchema.safeParse(event.data);
      if (!parsed.success) return;
      const msg = parsed.data;
      if (msg.type === "hello") {
        syncRuntime();
      } else if (msg.type === "ready" || msg.type === "size") {
        if (msg.type === "ready") syncRuntime();
        if (Number.isFinite(msg.height) && msg.height > 0) {
          const next = Math.min(24000, Math.max(240, Math.ceil(msg.height)));
          setMeasuredH((prev) => (Math.abs(prev - next) < 2 ? prev : next));
        }
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [srcDoc, syncRuntime]);

  // Wheel zoom around cursor inside lightbox stage (rAF direct DOM transform + debounced React sync).
  useEffect(() => {
    if (Platform.OS !== "web") return;
    const node = stageRef.current;
    if (!node) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const rect = stageRectRef.current;
      const cx = event.clientX - (rect.left + rect.width / 2);
      const cy = event.clientY - (rect.top + rect.height / 2);
      const step = Math.max(-80, Math.min(80, event.deltaY));
      const factor = Math.exp(-step * 0.0032);
      const cur = viewRef.current;
      const nextZoom = clampZoom(cur.zoom * factor);
      if (Math.abs(nextZoom - cur.zoom) < 0.0005) return;
      const ratio = nextZoom / cur.zoom;
      viewRef.current = {
        zoom: nextZoom,
        x: cx - (cx - cur.x) * ratio,
        y: cy - (cy - cur.y) * ratio,
      };
      scheduleTransformDom();
      scheduleZoomStateSync();
    };
    node.addEventListener("wheel", onWheel, { passive: false });
    return () => node.removeEventListener("wheel", onWheel);
  }, [scheduleTransformDom, scheduleZoomStateSync]);

  // Keyboard shortcuts: Esc closes (respecting higher-priority overlays), +/- zooms, 0 resets, ←/→ pages.
  useEffect(() => {
    if (Platform.OS !== "web" || typeof document === "undefined") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (event.key === "Escape") {
        if (
          document.querySelector?.(
            '[data-testid="confirm-backdrop"], [data-testid="command-palette"], [data-testid="topbar-menu-backdrop"]',
          )
        ) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation?.();
        onClose();
        return;
      }
      if (event.key === "+" || event.key === "=") {
        event.preventDefault();
        stepZoom(1);
      } else if (event.key === "-") {
        event.preventDefault();
        stepZoom(-1);
      } else if (event.key === "0") {
        event.preventDefault();
        resetView();
      } else if (event.key === "ArrowLeft" && canPrev) {
        event.preventDefault();
        onChangeIndex(activeIndex - 1);
      } else if (event.key === "ArrowRight" && canNext) {
        event.preventDefault();
        onChangeIndex(activeIndex + 1);
      }
    };
    document.addEventListener("keydown", onKeyDown, false);
    return () => document.removeEventListener("keydown", onKeyDown, false);
  }, [activeIndex, canNext, canPrev, onChangeIndex, onClose, resetView, stepZoom]);

  if (!artboard) return null;

  const pageLabel = `${String(activeIndex + 1).padStart(2, "0")} / ${String(slides.length).padStart(2, "0")}`;
  const zoomPct = `${Math.round(zoom * 100)}%`;

  const topBarBtn = (
    key: string,
    label: string,
    onPress: () => void,
    options?: { icon?: string; disabled?: boolean; text?: string; highlight?: boolean },
  ) => (
    <Pressable
      key={key}
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={options?.disabled}
      onPress={onPress}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 5,
        minHeight: 30,
        minWidth: 30,
        paddingHorizontal: options?.text ? 9 : 6,
        justifyContent: "center",
        borderRadius: 7,
        borderWidth: 1,
        borderColor: options?.highlight ? colors.accent : colors.border,
        backgroundColor: pressed ? colors.surface2 : colors.surface0,
        opacity: options?.disabled ? 0.4 : 1,
      })}
    >
      {options?.icon ? <Icon name={options.icon} size={14} color={options.highlight ? accentText : colors.foreground} /> : null}
      {options?.text ? (
        <Text style={{ color: options.highlight ? accentText : colors.foreground, fontSize: FONT.meta, fontWeight: "600" }}>
          {options.text}
        </Text>
      ) : null}
    </Pressable>
  );

  return (
    <View
      testID="diagram-lightbox"
      style={
        {
          position: (Platform.OS === "web" ? "fixed" : "absolute") as never,
          top: 0,
          right: 0,
          bottom: 0,
          left: 0,
          zIndex: 120,
          backgroundColor: "rgba(10, 14, 23, 0.88)",
        } as object
      }
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          minHeight: 50,
          paddingHorizontal: 14,
          borderBottomWidth: 1,
          borderBottomColor: colors.border,
          backgroundColor: colors.surface1,
        }}
      >
        <View
          style={{
            paddingHorizontal: 8,
            paddingVertical: 2,
            borderRadius: 6,
            backgroundColor: colors.surface2,
          }}
        >
          <Text style={{ color: colors.foreground, fontSize: FONT.meta, fontWeight: "700", fontVariant: ["tabular-nums"] }}>
            {pageLabel}
          </Text>
        </View>
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: FONT.body, fontWeight: "600" }}>
            {artboard.title}
          </Text>
          {slide?.stageTitle ? (
            <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: FONT.meta }}>
              {slide.stageTitle}
            </Text>
          ) : null}
        </View>
        {slides.length > 1 ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
            {topBarBtn("prev", t("artboardPrev"), () => onChangeIndex(activeIndex - 1), {
              icon: "ChevronLeft",
              disabled: !canPrev,
            })}
            {topBarBtn("next", t("artboardNext"), () => onChangeIndex(activeIndex + 1), {
              icon: "ChevronRight",
              disabled: !canNext,
            })}
          </View>
        ) : null}
        <View style={{ width: 1, height: 18, backgroundColor: colors.border }} />
        <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
          {topBarBtn("zoom-out", t("zoomOut"), () => stepZoom(-1), {
            icon: "Minus",
            disabled: zoom <= MIN_ZOOM + 0.001,
          })}
          <Text
            testID="lightbox-zoom-label"
            style={{
              minWidth: 46,
              textAlign: "center",
              color: colors.foreground,
              fontSize: FONT.meta,
              fontWeight: "600",
              fontVariant: ["tabular-nums"],
            }}
          >
            {zoomPct}
          </Text>
          {topBarBtn("zoom-in", t("zoomIn"), () => stepZoom(1), {
            icon: "Plus",
            disabled: zoom >= MAX_ZOOM - 0.001,
          })}
          {topBarBtn("reset", t("lightboxReset"), resetView, {
            icon: "RotateCcw",
            text: t("lightboxReset"),
          })}
        </View>
        <View style={{ width: 1, height: 18, backgroundColor: colors.border }} />
        {topBarBtn("close", t("lightboxClose"), onClose, {
          icon: "X",
          text: t("lightboxClose"),
        })}
      </View>

      {Platform.OS === "web" && typeof document !== "undefined" ? (
        createElement(
          "div",
          {
            ref: stageRef,
            onPointerDown: (event: PointerEvent) => {
              if (event.button !== 0) return;
              event.preventDefault();
              (event.currentTarget as HTMLDivElement).setPointerCapture?.(event.pointerId);
              dragRef.current = {
                startX: event.clientX,
                startY: event.clientY,
                panX: viewRef.current.x,
                panY: viewRef.current.y,
                pointerId: event.pointerId,
              };
              setDragging(true);
            },
            onPointerMove: (event: PointerEvent) => {
              const cur = dragRef.current;
              if (!cur || cur.pointerId !== event.pointerId) return;
              viewRef.current = {
                ...viewRef.current,
                x: cur.panX + (event.clientX - cur.startX),
                y: cur.panY + (event.clientY - cur.startY),
              };
              scheduleTransformDom();
            },
            onPointerUp: (event: PointerEvent) => {
              if (dragRef.current?.pointerId !== event.pointerId) return;
              dragRef.current = null;
              flushTransformDom();
              setDragging(false);
            },
            onPointerCancel: () => {
              dragRef.current = null;
              flushTransformDom();
              setDragging(false);
            },
            onDoubleClick: () => {
              if (Math.abs(viewRef.current.zoom - 1) < 0.08) applyViewImmediate(2, viewRef.current.x, viewRef.current.y);
              else resetView();
            },
            style: {
              position: "relative",
              flex: 1,
              minHeight: 0,
              width: "100%",
              height: "calc(100% - 50px)",
              overflow: "hidden",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              cursor: dragging ? "grabbing" : "grab",
              userSelect: "none",
              touchAction: "none",
            },
          },
          createElement(
            "div",
            {
              ref: transformRef,
              style: {
                position: "relative",
                transform: `translate3d(${viewRef.current.x}px, ${viewRef.current.y}px, 0) scale(${viewRef.current.zoom})`,
                transformOrigin: "center center",
                borderRadius: "8px",
                overflow: "hidden",
                boxShadow: "0 24px 64px rgba(0, 0, 0, 0.45)",
                background: "#ffffff",
                pointerEvents: "none",
              },
            },
            artboard.image && !artboard.html
              ? createElement("img", {
                  src: artboard.image,
                  alt: artboard.title,
                  draggable: false,
                  style: {
                    display: "block",
                    maxWidth: `${boardW}px`,
                    height: "auto",
                  },
                })
              : srcDoc
                ? createElement("iframe", {
                    ref: iframeRef,
                    title: artboard.title,
                    sandbox: "allow-scripts",
                    srcDoc,
                    onLoad: syncRuntime,
                    style: {
                      width: `${boardW}px`,
                      height: `${measuredH}px`,
                      border: 0,
                      display: "block",
                      background: "#ffffff",
                      pointerEvents: "none",
                    },
                  })
                : createElement(
                    "div",
                    { style: { padding: "32px", color: colors.foregroundMuted } },
                    artboard.error ?? artboard.title,
                  ),
          ),
        )
      ) : (
        <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 24 }}>
          <Text style={{ color: "#ffffff", fontSize: FONT.body }}>{artboard.title}</Text>
        </View>
      )}
    </View>
  );
}
