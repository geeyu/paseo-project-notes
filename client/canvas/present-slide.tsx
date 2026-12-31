import type { PluginTheme } from "@getpaseo/plugin";
import { createElement, memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Text, View } from "react-native";
import type { DesignView } from "../../shared/canvas/rpc";
import {
  fromRuntimeSchema,
  HOST_CAPS,
  PROTOCOL_MARK,
  RUNTIME_REV,
  type LinkTitle,
  type Picked,
  type Pin,
  type RuntimeCommand,
} from "../../shared/canvas/runtime-protocol";
import { elevationStyle, fontSize } from "../kit";
import { hasWebDocument, hasWebWindow, subscribeWebWindowEvent } from "../platform/capabilities";
import { buildSrcdoc, useDesktopRuntime } from "./runtime";

export type PresentTranslate = (key: string, values?: Record<string, string | number>) => string;
export type ArtboardItem = DesignView["artboards"][number];

export interface ScreenBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface SlideFrameBridge {
  post(cmd: RuntimeCommand): void;
}

export interface SlideFrameProps {
  theme: PluginTheme;
  artboard: ArtboardItem;
  mounted: boolean;
  zoom: "fit" | "actual";
  viewportOverride?: number | null;
  hideProtoNav?: boolean;
  readOnly: boolean;
  toolMode: "preview" | "comment";
  modHeld: boolean;
  pins: readonly Pin[];
  selectedPinId: string | null;
  linkTitles: readonly LinkTitle[];
  registerFrame(artboardId: string, bridge: SlideFrameBridge | null): void;
  onPick(payload: {
    artboardId: string;
    picked: Picked;
    anchorRect: ScreenBox;
    canExpand: boolean;
    canShrink: boolean;
  }): void;
  onPin(payload: { artboardId: string; id: string; anchorRect: ScreenBox }): void;
  onInteractHold(on: boolean): void;
  onNavigate(dest: { file?: string; artboard?: string }): void;
  onKey(key: string, meta?: boolean): void;
}

export const SlideFrame = memo(function SlideFrame({
  theme,
  artboard,
  mounted,
  zoom,
  viewportOverride = null,
  hideProtoNav = false,
  readOnly,
  toolMode,
  modHeld,
  pins,
  selectedPinId,
  linkTitles,
  registerFrame,
  onPick,
  onPin,
  onInteractHold,
  onNavigate,
  onKey,
}: SlideFrameProps) {
  const { colors } = theme;
  const boardWidth =
    viewportOverride && viewportOverride > 0
      ? viewportOverride
      : artboard.width && artboard.width > 0
        ? artboard.width
        : 1280;
  const isPhone = boardWidth <= 520;
  const defaultHeight = isPhone ? 844 : 760;
  const [measuredHeight, setMeasuredHeight] = useState<number>(defaultHeight);
  const [containerWidth, setContainerWidth] = useState<number>(0);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const readyRef = useRef(false);

  const hasHtml = Boolean(artboard.html);
  const desktopRuntime = useDesktopRuntime();
  const srcDoc = useMemo(
    () => (mounted && artboard.html ? buildSrcdoc(artboard.html, undefined, desktopRuntime) : null),
    [mounted, artboard.html, desktopRuntime],
  );

  const availW = containerWidth > 0 ? Math.max(280, containerWidth - (isPhone ? 48 : 0)) : boardWidth;
  // Responsive desktop pages (!height) expand smoothly to fill wide cards at native 1:1 sharpness;
  // narrower viewports scale down cleanly without horizontal overflow; fixed slides & phones stay centered.
  const expandToFill = zoom === "fit" && !viewportOverride && !isPhone && !artboard.height && availW > boardWidth;
  const renderWidth = expandToFill ? availW : boardWidth;
  const scale = zoom === "actual" ? 1 : Math.min(1, availW / renderWidth);
  const scaledW = Math.round(renderWidth * scale);
  const scaledH = Math.round(measuredHeight * scale);

  const post = useCallback((cmd: RuntimeCommand) => {
    try {
      iframeRef.current?.contentWindow?.postMessage({ mark: PROTOCOL_MARK, ...cmd }, "*");
    } catch {
      /* ignore opaque frame timing */
    }
  }, []);

  const latestRef = useRef({
    artboardId: artboard.id,
    scale,
    hideProtoNav,
    readOnly,
    toolMode,
    modHeld,
    pins,
    selectedPinId,
    linkTitles,
    onPick,
    onPin,
    onInteractHold,
    onNavigate,
    onKey,
  });
  latestRef.current = {
    artboardId: artboard.id,
    scale,
    hideProtoNav,
    readOnly,
    toolMode,
    modHeld,
    pins,
    selectedPinId,
    linkTitles,
    onPick,
    onPin,
    onInteractHold,
    onNavigate,
    onKey,
  };

  const syncRuntime = useCallback(() => {
    const cur = latestRef.current;
    post({ type: "welcome", rev: RUNTIME_REV, caps: [...HOST_CAPS] });
    post({
      type: "host-options",
      nativeScroll: true,
      metaAnnotate: !cur.readOnly,
      showPinsInPreview: !cur.readOnly,
      hideProtoNav: cur.hideProtoNav,
    });
    post({ type: "mode", mode: cur.readOnly ? "preview" : cur.toolMode });
    post({ type: "zoom", zoom: cur.scale });
    post({ type: "pins", pins: cur.readOnly ? [] : [...cur.pins], selectedId: cur.selectedPinId });
    post({ type: "interact-hold", on: !cur.readOnly && cur.modHeld });
    if (cur.linkTitles.length > 0) post({ type: "link-titles", entries: [...cur.linkTitles] });
  }, [post]);

  useEffect(() => {
    if (!mounted || !srcDoc) {
      readyRef.current = false;
      registerFrame(artboard.id, null);
      return;
    }
    registerFrame(artboard.id, { post });
    return () => {
      readyRef.current = false;
      registerFrame(artboard.id, null);
    };
  }, [artboard.id, mounted, post, registerFrame, srcDoc]);

  // Push live state updates (mode, pins, zoom, modifier hold) into the slide iframe without reloading it.
  useEffect(() => {
    if (!readyRef.current) return;
    post({
      type: "host-options",
      nativeScroll: true,
      metaAnnotate: !readOnly,
      showPinsInPreview: !readOnly,
      hideProtoNav,
    });
    post({ type: "mode", mode: readOnly ? "preview" : toolMode });
  }, [hideProtoNav, post, readOnly, toolMode]);

  useEffect(() => {
    if (!readyRef.current) return;
    post({ type: "pins", pins: readOnly ? [] : [...pins], selectedId: selectedPinId });
  }, [pins, post, readOnly, selectedPinId]);

  useEffect(() => {
    if (!readyRef.current) return;
    post({ type: "zoom", zoom: scale });
  }, [post, scale]);

  useEffect(() => {
    if (!readyRef.current) return;
    post({ type: "interact-hold", on: !readOnly && modHeld });
  }, [modHeld, post, readOnly]);

  // Track available card width so every artboard scales cleanly without horizontal overflow.
  useEffect(() => {
    if (!hasWebWindow()) return;
    const node = wrapRef.current;
    if (!node) return;
    const update = () => {
      const next = Math.floor(node.getBoundingClientRect().width);
      if (next > 0) setContainerWidth(next);
    };
    update();
    if (typeof ResizeObserver === "function") {
      const observer = new ResizeObserver(update);
      observer.observe(node);
      return () => observer.disconnect();
    }
    return subscribeWebWindowEvent("resize", update);
  }, [artboard.kind, artboard.error, Boolean(srcDoc)]);

  // Handle design-canvas/1 messages from this slide's iframe while it is mounted in the active viewport window.
  useEffect(() => {
    if (!hasWebWindow() || !mounted || !srcDoc) return;
    readyRef.current = false;
    const onMessage = (event: MessageEvent) => {
      const frame = iframeRef.current;
      if (!frame || event.source !== frame.contentWindow) return;
      const parsed = fromRuntimeSchema.safeParse(event.data);
      if (!parsed.success) return;
      const message = parsed.data;
      const cur = latestRef.current;
      const toScreenBox = (viewport: { x: number; y: number; width: number; height: number }): ScreenBox => {
        const rect = frame.getBoundingClientRect();
        return {
          left: rect.left + viewport.x * cur.scale,
          top: rect.top + viewport.y * cur.scale,
          width: viewport.width * cur.scale,
          height: viewport.height * cur.scale,
        };
      };
      if (message.type === "hello") {
        syncRuntime();
      } else if (message.type === "ready" || message.type === "size") {
        if (message.type === "ready") {
          readyRef.current = true;
          syncRuntime();
        }
        if (Number.isFinite(message.height) && message.height > 0) {
          const next = Math.min(24000, Math.max(240, Math.ceil(message.height)));
          setMeasuredHeight((previous) => (Math.abs(previous - next) < 2 ? previous : next));
        }
      } else if (message.type === "pick" && !cur.readOnly) {
        cur.onPick({
          artboardId: cur.artboardId,
          picked: message.picked,
          anchorRect: toScreenBox(message.viewport),
          canExpand: message.canExpand === true,
          canShrink: message.canShrink === true,
        });
      } else if (message.type === "pin" && !cur.readOnly) {
        cur.onPin({
          artboardId: cur.artboardId,
          id: message.id,
          anchorRect: toScreenBox(message.viewport),
        });
      } else if (message.type === "interact-hold" && !cur.readOnly) {
        cur.onInteractHold(message.on);
      } else if (message.type === "navigate") {
        cur.onNavigate({
          ...(message.file ? { file: message.file } : {}),
          ...(message.artboard ? { artboard: message.artboard } : {}),
        });
      } else if (message.type === "key") {
        cur.onKey(message.key, message.meta);
      }
    };
    return subscribeWebWindowEvent("message", onMessage);
  }, [srcDoc, syncRuntime]);

  if (artboard.error) {
    return (
      <View style={{ padding: 24, alignItems: "center", justifyContent: "center" }}>
        <Text style={{ color: colors.statusDanger ?? colors.foregroundMuted, fontSize: fontSize.small }}>{artboard.error}</Text>
      </View>
    );
  }

  if (artboard.image && !hasHtml) {
    if (!hasWebDocument()) {
      return (
        <View style={{ padding: 20 }}>
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{artboard.title}</Text>
        </View>
      );
    }
    return createElement(
      "div",
      {
        style: {
          width: "100%",
          padding: isPhone ? "20px 16px" : "0",
          display: "flex",
          justifyContent: "center",
          backgroundColor: colors.surface0,
        },
      },
      createElement("img", {
        src: artboard.image,
        alt: artboard.title,
        loading: "lazy",
        style: { maxWidth: "100%", height: "auto", display: "block", borderRadius: isPhone ? 20 : 0 },
      }),
    );
  }

  if (!hasHtml || !hasWebDocument()) {
    return (
      <View style={{ padding: 24, alignItems: "center" }}>
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{artboard.title}</Text>
      </View>
    );
  }

  const phoneShadow = (elevationStyle("md", theme) as { boxShadow?: string }).boxShadow;

  return createElement(
    "div",
    {
      ref: wrapRef,
      style: {
        width: "100%",
        overflowX: zoom === "actual" ? "auto" : "hidden",
        display: "flex",
        justifyContent: zoom === "actual" && renderWidth > availW ? "flex-start" : "center",
        padding: isPhone ? "24px 16px" : "0",
        backgroundColor: isPhone ? colors.surface0 : "#ffffff",
        borderRadius: "0 0 13px 13px",
      },
    },
    createElement(
      "div",
      {
        style: {
          position: "relative",
          width: `${scaledW}px`,
          height: `${scaledH}px`,
          flexShrink: 0,
          overflow: "hidden",
          ...(isPhone
            ? {
                borderRadius: "24px",
                border: `6px solid ${colors.surface2}`,
                ...(phoneShadow ? { boxShadow: phoneShadow } : {}),
              }
            : {}),
        },
      },
      mounted && srcDoc
        ? createElement("iframe", {
            ref: iframeRef,
            title: artboard.title,
            sandbox: "allow-scripts",
            srcDoc,
            onLoad: syncRuntime,
            style: {
              position: "absolute",
              top: 0,
              left: 0,
              width: `${renderWidth}px`,
              height: `${measuredHeight}px`,
              border: 0,
              display: "block",
              background: "#ffffff",
              transformOrigin: "top left",
              transform: scale === 1 ? "none" : `scale(${scale})`,
            },
          })
        : createElement("div", {
            "data-present-placeholder": artboard.id,
            "aria-hidden": true,
            style: {
              width: "100%",
              height: "100%",
              backgroundColor: isPhone ? colors.surface1 : colors.surface0,
            },
          }),
    ),
  );
});
