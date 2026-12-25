import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { createElement, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import type { Anchor, Comment, CommentStatus } from "../../shared/canvas/design";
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
import { changeMarkKey, groupArtboardsByStage, pendingChangeOf } from "../../shared/canvas/view";
import { toneColor } from "../kit";
import { FONT } from "./desktop-report";
import { buildSrcdoc } from "./runtime";
import { describeError } from "./types";

type Translate = (key: string, values?: Record<string, string | number>) => string;
type ArtboardItem = DesignView["artboards"][number];

interface PresentSlide {
  artboard: ArtboardItem;
  stageTitle: string | null;
  index: number;
}

interface ScreenBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

type PresentPopover =
  | {
      kind: "new";
      artboardId: string;
      picked: Picked;
      anchorRect: ScreenBox;
      canExpand: boolean;
      canShrink: boolean;
    }
  | {
      kind: "existing";
      artboardId: string;
      commentId: string;
      anchorRect: ScreenBox;
      editing: boolean;
    };

interface SlideFrameBridge {
  post(cmd: RuntimeCommand): void;
}

export interface DesktopPresentProps {
  theme: PluginTheme;
  view: DesignView;
  t: Translate;
  openByArtboard: ReadonlyMap<string, number>;
  /** True when viewing a historical snapshot or archived design (disables in-place annotation). */
  readOnly?: boolean;
  /** Target artboard to smoothly scroll into view (triggered by clicking the left outline). */
  focusArtboardId: string | null;
  focusSeq: number;
  /** Called as the user scrolls so the left outline follows the active slide. */
  onActiveArtboardChange?(artboardId: string): void;
  /** Jumps straight into the 2D canvas focused on this artboard. */
  onAnnotateArtboard(artboardId: string): void;
  /** Creates a comment directly from Presentation Mode without reloading the deck. */
  onAddComment?(artboardId: string, body: string, anchor: Anchor): Promise<Comment>;
  /** Updates a comment's body or status directly from Presentation Mode. */
  onUpdateComment?(id: string, patch: { body?: string; status?: CommentStatus }): Promise<Comment>;
  /** Deletes a comment directly from Presentation Mode. */
  onDeleteComment?(id: string): Promise<void>;
}

function formatTargetChip(
  target: { dcId?: string; tag: string; text: string; rect: { width: number; height: number } },
  t: Translate,
): string {
  const clip = (value: string, max: number): string => {
    const flat = value.replace(/\s+/g, " ").trim();
    return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
  };
  if (target.tag === "region") {
    const snippet = clip(target.text, 18);
    return snippet ? `${t("commentRegion")} · ${snippet}` : t("commentRegion");
  }
  if (target.dcId) {
    const snippet = clip(target.text, 16);
    return snippet ? `${target.dcId} · ${snippet}` : target.dcId;
  }
  const snippet = clip(target.text, 22);
  return snippet ? `<${target.tag}> ${snippet}` : `<${target.tag}>`;
}

function toPin(comment: Comment): Pin {
  return {
    id: comment.id,
    number: comment.number,
    status: comment.status,
    ...(comment.anchor.dcId ? { dcId: comment.anchor.dcId } : {}),
    path: comment.anchor.path,
    rect: comment.anchor.rect,
  };
}

function popoverCoordinates(anchor: ScreenBox): { left: number; top: number } {
  const width = 320;
  const height = 240;
  const margin = 12;
  const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
  const vh = typeof window !== "undefined" ? window.innerHeight : 800;
  let left = anchor.left + anchor.width + 12;
  if (left + width > vw - margin) {
    const onLeft = anchor.left - width - 12;
    left = onLeft >= margin ? onLeft : Math.max(margin, Math.min(vw - width - margin, anchor.left));
  }
  const top = Math.max(margin, Math.min(vh - height - margin, anchor.top));
  return { left: Math.round(left), top: Math.round(top) };
}

function SlideFrame({
  theme,
  artboard,
  mounted,
  zoom,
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
}: {
  theme: PluginTheme;
  artboard: ArtboardItem;
  mounted: boolean;
  zoom: "fit" | "actual";
  readOnly: boolean;
  toolMode: "preview" | "comment";
  modHeld: boolean;
  pins: readonly Pin[];
  selectedPinId: string | null;
  linkTitles: readonly LinkTitle[];
  registerFrame(artboardId: string, bridge: SlideFrameBridge | null): void;
  onPick(payload: { artboardId: string; picked: Picked; anchorRect: ScreenBox; canExpand: boolean; canShrink: boolean }): void;
  onPin(payload: { artboardId: string; id: string; anchorRect: ScreenBox }): void;
  onInteractHold(on: boolean): void;
  onNavigate(dest: { file?: string; artboard?: string }): void;
  onKey(key: string): void;
}) {
  const { colors } = theme;
  const boardWidth = artboard.width && artboard.width > 0 ? artboard.width : 1280;
  const isPhone = boardWidth <= 520;
  const defaultHeight = isPhone ? 844 : 760;
  const [measuredHeight, setMeasuredHeight] = useState<number>(defaultHeight);
  const [containerWidth, setContainerWidth] = useState<number>(0);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const readyRef = useRef(false);

  const hasHtml = Boolean(artboard.html);
  const srcDoc = useMemo(
    () => (mounted && artboard.html ? buildSrcdoc(artboard.html) : null),
    [mounted, artboard.html],
  );

  const availW = containerWidth > 0 ? Math.max(280, containerWidth - (isPhone ? 48 : 0)) : boardWidth;
  // Responsive desktop pages (!height) expand smoothly to fill wide cards at native 1:1 sharpness;
  // narrower viewports scale down cleanly without horizontal overflow; fixed slides & phones stay centered.
  const expandToFill = zoom === "fit" && !isPhone && !artboard.height && availW > boardWidth;
  const renderWidth = expandToFill ? availW : boardWidth;
  const scale = zoom === "actual" ? 1 : Math.min(1, availW / renderWidth);
  const scaledW = Math.round(renderWidth * scale);
  const scaledH = Math.round(measuredHeight * scale);

  const post = useCallback((cmd: RuntimeCommand) => {
    try {
      iframeRef.current?.contentWindow?.postMessage({ mark: PROTOCOL_MARK, ...cmd }, "*");
    } catch { /* ignore opaque frame timing */ }
  }, []);

  const latestRef = useRef({
    artboardId: artboard.id,
    scale,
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
    });
    post({ type: "mode", mode: readOnly ? "preview" : toolMode });
  }, [post, readOnly, toolMode]);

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
    if (Platform.OS !== "web" || typeof window === "undefined") return;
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
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, []);

  // Handle design-canvas/1 messages from this slide's iframe while it is mounted in the active viewport window.
  useEffect(() => {
    if (Platform.OS !== "web" || typeof window === "undefined" || !mounted || !srcDoc) return;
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
          setMeasuredHeight(previous => (Math.abs(previous - next) < 2 ? previous : next));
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
        cur.onKey(message.key);
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [srcDoc, syncRuntime]);

  if (artboard.error) {
    return (
      <View style={{ padding: 24, alignItems: "center", justifyContent: "center" }}>
        <Text style={{ color: colors.statusDanger ?? colors.foregroundMuted, fontSize: FONT.small }}>{artboard.error}</Text>
      </View>
    );
  }

  if (artboard.image && !hasHtml) {
    if (Platform.OS !== "web" || typeof document === "undefined") {
      return <View style={{ padding: 20 }}><Text style={{ color: colors.foregroundMuted, fontSize: FONT.small }}>{artboard.title}</Text></View>;
    }
    return createElement("div", {
      style: { width: "100%", padding: isPhone ? "20px 16px" : "0", display: "flex", justifyContent: "center", backgroundColor: colors.surface0 },
    }, createElement("img", {
      src: artboard.image,
      alt: artboard.title,
      loading: "lazy",
      style: { maxWidth: "100%", height: "auto", display: "block", borderRadius: isPhone ? 20 : 0 },
    }));
  }

  if (!hasHtml || Platform.OS !== "web" || typeof document === "undefined") {
    return (
      <View style={{ padding: 24, alignItems: "center" }}>
        <Text style={{ color: colors.foregroundMuted, fontSize: FONT.small }}>{artboard.title}</Text>
      </View>
    );
  }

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
          ...(isPhone ? {
            borderRadius: "24px",
            border: `6px solid ${colors.surface2}`,
            boxShadow: "0 12px 36px rgba(15, 23, 42, 0.16)",
          } : {}),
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
}

const PRESENT_WINDOW_RADIUS = 2;

function isNearDuplicateStage(stageTitle: string, boardTitle: string): boolean {
  const a = stageTitle.replace(/^\d{2}[\s.、·:-]+/, "").trim();
  const b = boardTitle.replace(/^\d{2}[\s.、·:-]+/, "").trim();
  if (!a || !b) return true;
  if (a === b || a.includes(b) || b.includes(a)) return true;
  const prefix = Math.min(a.length, b.length, 6);
  return prefix >= 4 && a.slice(0, prefix) === b.slice(0, prefix);
}

/**
 * Continuous top-to-bottom presentation deck: renders every artboard sequentially as full-height
 * interactive cards with responsive width scaling, ScrollSpy outline sync, and direct Cmd/Ctrl
 * or toggle-based precise element/region annotation using the shared desktop iframe runtime.
 */
export function DesktopPresent({
  theme,
  view,
  t,
  openByArtboard,
  readOnly = false,
  focusArtboardId,
  focusSeq,
  onActiveArtboardChange,
  onAnnotateArtboard,
  onAddComment,
  onUpdateComment,
  onDeleteComment,
}: DesktopPresentProps) {
  const { colors } = theme;
  const muted = colors.foregroundMuted;
  const accentText = toneColor(theme, "accent", "text");
  const accentSoft = toneColor(theme, "accent", "soft");
  const accentLine = toneColor(theme, "accent", "line");
  const warningText = toneColor(theme, "warning", "text");
  const warningSoft = toneColor(theme, "warning", "soft");
  const warningLine = toneColor(theme, "warning", "line");
  const successText = toneColor(theme, "success", "text");
  const successSoft = toneColor(theme, "success", "soft");
  const successLine = toneColor(theme, "success", "line");
  const danger = colors.statusDanger ?? accentText;
  const canAnnotate = !readOnly && Boolean(onAddComment);

  const [zoom, setZoom] = useState<"fit" | "actual">("fit");
  const [presentTool, setPresentTool] = useState<"preview" | "comment">("preview");
  const [modHeld, setModHeld] = useState(false);
  const [spaceHeld, setSpaceHeld] = useState(false);
  const [showBackTop, setShowBackTop] = useState(false);
  const [popover, setPopover] = useState<PresentPopover | null>(null);
  const [draftText, setDraftText] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [popoverError, setPopoverError] = useState<string | null>(null);
  const [anchorIndex, setAnchorIndex] = useState(0);
  const [visibleIndices, setVisibleIndices] = useState<ReadonlySet<number>>(() => new Set());

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const cardRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const frameRefs = useRef<Map<string, SlideFrameBridge>>(new Map());
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const spaceDragRef = useRef<{ startY: number; startTop: number } | null>(null);
  const activeRef = useRef<string | null>(null);
  const suppressSpyUntil = useRef<number>(0);

  const registerFrame = useCallback((artboardId: string, bridge: SlideFrameBridge | null) => {
    if (bridge) frameRefs.current.set(artboardId, bridge);
    else frameRefs.current.delete(artboardId);
  }, []);

  const clearSelectionInFrames = useCallback((exceptArtboardId?: string) => {
    for (const [id, bridge] of frameRefs.current.entries()) {
      if (id !== exceptArtboardId) bridge.post({ type: "clear-selection" });
    }
  }, []);

  const closePopover = useCallback(() => {
    setPopover(previous => {
      if (previous) frameRefs.current.get(previous.artboardId)?.post({ type: "clear-selection" });
      return null;
    });
    setDraftText("");
    setPopoverError(null);
    setSubmitting(false);
  }, []);

  useEffect(() => {
    if (readOnly) {
      setPresentTool("preview");
      setModHeld(false);
      closePopover();
    }
  }, [closePopover, readOnly]);

  const slides = useMemo<PresentSlide[]>(() => {
    const { groups, other } = groupArtboardsByStage(view.stages, view.artboards);
    const ordered: PresentSlide[] = [];
    for (const group of groups) {
      for (const artboard of group.artboards) {
        ordered.push({
          artboard,
          stageTitle: !isNearDuplicateStage(group.stage.title, artboard.title) ? group.stage.title : null,
          index: ordered.length,
        });
      }
    }
    for (const artboard of other) {
      ordered.push({ artboard, stageTitle: null, index: ordered.length });
    }
    return ordered;
  }, [view.stages, view.artboards]);

  const pinsByArtboard = useMemo(() => {
    const map = new Map<string, Pin[]>();
    if (readOnly) return map;
    for (const comment of view.comments) {
      if (comment.status === "resolved") continue;
      const list = map.get(comment.anchor.artboardId);
      const pin = toPin(comment);
      if (list) list.push(pin);
      else map.set(comment.anchor.artboardId, [pin]);
    }
    return map;
  }, [readOnly, view.comments]);

  const linkTitles = useMemo<LinkTitle[]>(
    () => view.artboards.map(board => ({ file: board.file, artboard: board.id, title: board.title.slice(0, 120) })),
    [view.artboards],
  );

  const slideIndexById = useMemo(
    () => new Map(slides.map(slide => [slide.artboard.id, slide.index])),
    [slides],
  );
  const slidesKey = useMemo(
    () => slides.map(slide => slide.artboard.id).join("\0"),
    [slides],
  );

  // Windowed viewport lazy-mounting: keep iframes mounted only for visible slides plus ±2 neighbors,
  // collapsing off-screen slides to equal-height placeholders so scrolling never jumps.
  useEffect(() => {
    if (Platform.OS !== "web" || typeof IntersectionObserver !== "function" || slides.length === 0) {
      setVisibleIndices(new Set());
      return;
    }
    const container = scrollRef.current;
    if (!container) return;
    const intersecting = new Set<number>();
    const observer = new IntersectionObserver(
      (entries) => {
        let changed = false;
        for (const entry of entries) {
          const raw = (entry.target as HTMLElement).dataset.presentIndex;
          const idx = raw !== undefined ? Number(raw) : NaN;
          if (!Number.isInteger(idx)) continue;
          if (entry.isIntersecting) {
            if (!intersecting.has(idx)) { intersecting.add(idx); changed = true; }
          } else if (intersecting.delete(idx)) {
            changed = true;
          }
        }
        if (changed) {
          setVisibleIndices(new Set(intersecting));
          if (intersecting.size > 0) {
            setAnchorIndex(Math.min(...intersecting));
          }
        }
      },
      { root: container, rootMargin: "200px 0px", threshold: 0 },
    );
    for (const node of cardRefs.current.values()) {
      observer.observe(node);
    }
    return () => observer.disconnect();
  }, [slidesKey]);

  const isSlideMounted = useCallback((index: number, artboardId: string): boolean => {
    if (popover?.artboardId === artboardId) return true;
    if (visibleIndices.size > 0) {
      for (const visible of visibleIndices) {
        if (Math.abs(index - visible) <= PRESENT_WINDOW_RADIUS) return true;
      }
      return false;
    }
    return Math.abs(index - anchorIndex) <= PRESENT_WINDOW_RADIUS;
  }, [anchorIndex, popover?.artboardId, visibleIndices]);

  const scrollToSlide = useCallback((artboardId: string) => {
    const idx = slideIndexById.get(artboardId);
    if (idx !== undefined) setAnchorIndex(idx);
    if (Platform.OS !== "web") return;
    const node = cardRefs.current.get(artboardId);
    if (!node || typeof node.scrollIntoView !== "function") return;
    suppressSpyUntil.current = Date.now() + 650;
    activeRef.current = artboardId;
    node.scrollIntoView({ behavior: "smooth", block: "start" });
  }, [slideIndexById]);

  // Keep the initial anchor aligned with focusArtboardId when entering presentation mode on a deep slide.
  useEffect(() => {
    if (!focusArtboardId) return;
    const idx = slideIndexById.get(focusArtboardId);
    if (idx !== undefined) setAnchorIndex(idx);
  }, [focusArtboardId, slideIndexById]);

  // Scroll cleanly to the requested slide whenever the user picks a chapter from the sidebar.
  useEffect(() => {
    if (!focusArtboardId || focusSeq <= 0) return;
    scrollToSlide(focusArtboardId);
  }, [focusArtboardId, focusSeq, scrollToSlide]);

  // Keep the left outline highlighted with whichever card is currently at the top of the reading viewport.
  useEffect(() => {
    if (Platform.OS !== "web" || !onActiveArtboardChange || slides.length === 0) return;
    const container = scrollRef.current;
    if (!container) return;
    let raf = 0;
    const updateActive = () => {
      raf = 0;
      const shouldShowTop = container.scrollTop > 480;
      setShowBackTop(prev => (prev === shouldShowTop ? prev : shouldShowTop));
      if (Date.now() < suppressSpyUntil.current) return;
      const topLine = container.getBoundingClientRect().top + 88;
      let current = slides[0]!.artboard.id;
      for (const slide of slides) {
        const el = cardRefs.current.get(slide.artboard.id);
        if (!el) continue;
        if (el.getBoundingClientRect().top <= topLine) current = slide.artboard.id;
        else break;
      }
      if (activeRef.current !== current) {
        activeRef.current = current;
        onActiveArtboardChange(current);
      }
    };
    const onScroll = () => { if (!raf) raf = requestAnimationFrame(updateActive); };
    container.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      container.removeEventListener("scroll", onScroll);
      if (raf) cancelAnimationFrame(raf);
    };
  }, [onActiveArtboardChange, slides]);

  const stepSlide = useCallback((delta: -1 | 1) => {
    if (slides.length === 0) return;
    const currentId = activeRef.current ?? focusArtboardId ?? slides[0]!.artboard.id;
    const currentIndex = Math.max(0, slides.findIndex(slide => slide.artboard.id === currentId));
    const next = slides[Math.max(0, Math.min(slides.length - 1, currentIndex + delta))];
    if (!next || next.artboard.id === currentId) return;
    scrollToSlide(next.artboard.id);
    onActiveArtboardChange?.(next.artboard.id);
  }, [focusArtboardId, onActiveArtboardChange, scrollToSlide, slides]);

  // Keyboard: Cmd/Ctrl hold flips browse <-> annotate, Space enables drag-scroll, Esc closes popover/annotate, ←/→ steps slides.
  useEffect(() => {
    if (Platform.OS !== "web" || typeof window === "undefined") return;
    const isInputTarget = (target: EventTarget | null) => {
      const el = target as HTMLElement | null;
      const tag = el?.tagName ?? "";
      return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || Boolean(el?.isContentEditable);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      const key = event.key;
      if (key === "Escape") {
        if (typeof document !== "undefined" && document.querySelector?.('[data-testid="confirm-backdrop"], #overlay-root [role="dialog"], #overlay-root [aria-modal="true"], #overlay-root [role="menu"], #overlay-root [role="listbox"]')) {
          return;
        }
        if (popover) {
          event.preventDefault();
          event.stopPropagation();
          event.stopImmediatePropagation?.();
          closePopover();
          return;
        }
        if (presentTool === "comment") {
          event.preventDefault();
          event.stopPropagation();
          event.stopImmediatePropagation?.();
          setPresentTool("preview");
          return;
        }
        return;
      }
      if ((key === "Meta" || key === "Control") && canAnnotate && !popover && !isInputTarget(event.target)) {
        setModHeld(true);
        return;
      }
      if (key === " " && !popover && !isInputTarget(event.target)) {
        event.preventDefault();
        setSpaceHeld(true);
        return;
      }
      if ((key === "ArrowLeft" || key === "ArrowRight") && !event.metaKey && !event.ctrlKey && !event.altKey && !popover && !isInputTarget(event.target)) {
        event.preventDefault();
        stepSlide(key === "ArrowRight" ? 1 : -1);
      }
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if ((event.key === "Meta" || event.key === "Control") && !event.metaKey && !event.ctrlKey) {
        setModHeld(false);
      }
      if (event.key === " ") {
        setSpaceHeld(false);
        spaceDragRef.current = null;
      }
    };
    const onBlur = () => {
      setModHeld(false);
      setSpaceHeld(false);
      spaceDragRef.current = null;
    };
    const keyTarget = typeof document !== "undefined" && typeof document.addEventListener === "function" ? document : window;
    keyTarget.addEventListener("keydown", onKeyDown as EventListener, false);
    window.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("blur", onBlur);
    return () => {
      keyTarget.removeEventListener("keydown", onKeyDown as EventListener, false);
      window.removeEventListener("keyup", onKeyUp, true);
      window.removeEventListener("blur", onBlur);
    };
  }, [canAnnotate, closePopover, popover, presentTool, stepSlide]);

  // Focus textarea cleanly when opening a new-comment or edit popover.
  useEffect(() => {
    if (Platform.OS !== "web") return;
    if (popover && (popover.kind === "new" || popover.editing)) {
      const id = window.setTimeout(() => textareaRef.current?.focus(), 0);
      return () => window.clearTimeout(id);
    }
  }, [popover]);

  const handleSlidePick = useCallback((payload: { artboardId: string; picked: Picked; anchorRect: ScreenBox; canExpand: boolean; canShrink: boolean }) => {
    clearSelectionInFrames(payload.artboardId);
    setPopoverError(null);
    setPopover(previous => {
      // Preserve in-progress draft text when stepping granularity (↑/↓) on the same artboard.
      const keepDraft = previous?.kind === "new" && previous.artboardId === payload.artboardId;
      if (!keepDraft) setDraftText("");
      return {
        kind: "new",
        artboardId: payload.artboardId,
        picked: payload.picked,
        anchorRect: payload.anchorRect,
        canExpand: payload.canExpand,
        canShrink: payload.canShrink,
      };
    });
  }, [clearSelectionInFrames]);

  const handleSlidePin = useCallback((payload: { artboardId: string; id: string; anchorRect: ScreenBox }) => {
    clearSelectionInFrames(payload.artboardId);
    setPopoverError(null);
    setDraftText("");
    setPopover({
      kind: "existing",
      artboardId: payload.artboardId,
      commentId: payload.id,
      anchorRect: payload.anchorRect,
      editing: false,
    });
  }, [clearSelectionInFrames]);

  const handleSlideNavigate = useCallback((dest: { file?: string; artboard?: string }) => {
    const target = dest.file
      ? view.artboards.find(board => board.file === dest.file)
      : view.artboards.find(board => board.id === dest.artboard);
    if (target) {
      scrollToSlide(target.id);
      onActiveArtboardChange?.(target.id);
    }
  }, [onActiveArtboardChange, scrollToSlide, view.artboards]);

  const handleSlideKey = useCallback((key: string) => {
    if (key === "Escape") {
      if (popover) closePopover();
      else if (presentTool === "comment") setPresentTool("preview");
    } else if (key === "ArrowLeft") {
      stepSlide(-1);
    } else if (key === "ArrowRight") {
      stepSlide(1);
    }
  }, [closePopover, popover, presentTool, stepSlide]);

  const handleStepPick = useCallback((delta: 1 | -1) => {
    if (!popover || popover.kind !== "new") return;
    frameRefs.current.get(popover.artboardId)?.post({ type: "pick-step", delta });
  }, [popover]);

  const submitNewComment = useCallback(async () => {
    if (!popover || popover.kind !== "new" || !onAddComment || submitting) return;
    const text = draftText.trim();
    if (!text) return;
    setSubmitting(true);
    setPopoverError(null);
    try {
      await onAddComment(popover.artboardId, text, { artboardId: popover.artboardId, ...popover.picked });
      closePopover();
    } catch (error) {
      setPopoverError(t("commentFailed", { error: describeError(error) }));
      setSubmitting(false);
    }
  }, [closePopover, draftText, onAddComment, popover, submitting, t]);

  const submitEditComment = useCallback(async (comment: Comment) => {
    if (!onUpdateComment || submitting) return;
    const text = draftText.trim();
    if (!text) return;
    setSubmitting(true);
    setPopoverError(null);
    try {
      const patch = comment.status === "sent" ? { body: text, status: "pending" as const } : { body: text };
      await onUpdateComment(comment.id, patch);
      setPopover(previous => (previous && previous.kind === "existing" ? { ...previous, editing: false } : previous));
      setSubmitting(false);
    } catch (error) {
      setPopoverError(t("actionFailed", { error: describeError(error) }));
      setSubmitting(false);
    }
  }, [draftText, onUpdateComment, submitting, t]);

  const toggleCommentStatus = useCallback(async (comment: Comment) => {
    if (!onUpdateComment || submitting) return;
    setSubmitting(true);
    setPopoverError(null);
    try {
      const nextStatus: CommentStatus = comment.status === "resolved" ? "pending" : "resolved";
      await onUpdateComment(comment.id, { status: nextStatus });
      if (nextStatus === "resolved") closePopover();
      else setSubmitting(false);
    } catch (error) {
      setPopoverError(t("actionFailed", { error: describeError(error) }));
      setSubmitting(false);
    }
  }, [closePopover, onUpdateComment, submitting, t]);

  const removeComment = useCallback(async (comment: Comment) => {
    if (!onDeleteComment || submitting) return;
    setSubmitting(true);
    setPopoverError(null);
    try {
      await onDeleteComment(comment.id);
      closePopover();
    } catch (error) {
      setPopoverError(t("actionFailed", { error: describeError(error) }));
      setSubmitting(false);
    }
  }, [closePopover, onDeleteComment, submitting, t]);

  const markBadge = (kind: "added" | "modified" | "deprecated") => {
    const tone = kind === "added" ? "success" : kind === "deprecated" ? "danger" : "info";
    return (
      <View style={{ height: 20, paddingHorizontal: 6, borderRadius: 5, alignItems: "center", justifyContent: "center", backgroundColor: toneColor(theme, tone, "soft"), borderWidth: 1, borderColor: toneColor(theme, tone, "line") }}>
        <Text style={{ color: toneColor(theme, tone, "text"), fontSize: FONT.meta, fontWeight: "600" }}>{t(changeMarkKey(kind))}</Text>
      </View>
    );
  };

  const goal = view.manifest?.overview?.goal ?? view.manifest?.overview?.summary ?? view.manifest?.description ?? "";
  const activeExistingComment = popover?.kind === "existing"
    ? view.comments.find(comment => comment.id === popover.commentId) ?? null
    : null;
  const selectedPinId = popover?.kind === "existing" ? popover.commentId : null;

  const content = (
    <View style={{ width: "100%", paddingHorizontal: 24, paddingTop: 20, paddingBottom: 64, gap: 24 }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 12, paddingHorizontal: 18, paddingVertical: 14, borderRadius: 12, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1 }}>
        <View style={{ flex: 1, minWidth: 220, gap: 4 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <Text style={{ color: colors.foreground, fontSize: FONT.title, fontWeight: "700" }}>{view.manifest?.title ?? view.slug}</Text>
            <View style={{ paddingHorizontal: 8, paddingVertical: 2, borderRadius: 999, backgroundColor: accentSoft, borderWidth: 1, borderColor: accentLine }}>
              <Text style={{ color: accentText, fontSize: FONT.meta, fontWeight: "600", fontVariant: ["tabular-nums"] }}>{t("desktopPresentCount", { count: slides.length })}</Text>
            </View>
          </View>
          {goal ? <Text numberOfLines={2} style={{ color: muted, fontSize: FONT.small, lineHeight: 19 }}>{goal}</Text> : null}
          <Text style={{ color: muted, fontSize: FONT.meta }}>{t("desktopPresentHint")}</Text>
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          {canAnnotate ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 4, padding: 3, borderRadius: 8, borderWidth: 1, borderColor: presentTool === "comment" ? warningLine : colors.border, backgroundColor: colors.surface0 }}>
              {([
                { key: "preview" as const, label: t("desktopPresentInteract") },
                { key: "comment" as const, label: t("desktopPresentAnnotateToggle") },
              ]).map(option => {
                const selected = presentTool === option.key;
                const activeBg = option.key === "comment" ? warningSoft : accentSoft;
                const activeFg = option.key === "comment" ? warningText : accentText;
                return (
                  <Pressable key={option.key} accessibilityRole="button" accessibilityLabel={option.label} accessibilityState={{ selected }}
                    onPress={() => { setPresentTool(option.key); if (option.key === "preview") closePopover(); }}
                    style={{ minHeight: 26, paddingHorizontal: 10, borderRadius: 6, alignItems: "center", justifyContent: "center", backgroundColor: selected ? activeBg : "transparent" }}>
                    <Text style={{ color: selected ? activeFg : muted, fontSize: FONT.meta, fontWeight: selected ? "600" : "500" }}>{option.label}</Text>
                  </Pressable>
                );
              })}
            </View>
          ) : null}
          <View style={{ flexDirection: "row", alignItems: "center", gap: 4, padding: 3, borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface0 }}>
            {(["fit", "actual"] as const).map(option => {
              const selected = zoom === option;
              const label = option === "fit" ? t("desktopPresentFit") : t("desktopPresentActual");
              return (
                <Pressable key={option} accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ selected }}
                  onPress={() => setZoom(option)}
                  style={{ minHeight: 26, paddingHorizontal: 10, borderRadius: 6, alignItems: "center", justifyContent: "center", backgroundColor: selected ? accentSoft : "transparent" }}>
                  <Text style={{ color: selected ? accentText : muted, fontSize: FONT.meta, fontWeight: selected ? "600" : "500" }}>{label}</Text>
                </Pressable>
              );
            })}
          </View>
        </View>
      </View>

      {slides.length === 0 ? (
        <View style={{ padding: 40, alignItems: "center", borderRadius: 12, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1 }}>
          <Text style={{ color: muted, fontSize: FONT.small }}>{t("overviewNoStages")}</Text>
        </View>
      ) : slides.map(({ artboard, stageTitle, index }) => {
        const change = view.workflow ? pendingChangeOf(artboard.id, view.workflow.pendingChanges) : undefined;
        const comments = openByArtboard.get(artboard.id) ?? 0;
        const pageNum = `${String(index + 1).padStart(2, "0")} / ${String(slides.length).padStart(2, "0")}`;
        const boardPins = pinsByArtboard.get(artboard.id) ?? [];
        const card = (
          <View
            testID={`present-card-${artboard.id}`}
            style={{
              borderRadius: 14,
              borderWidth: 1,
              borderColor: colors.border,
              backgroundColor: colors.surface1,
              overflow: Platform.OS === "web" ? ("visible" as never) : "hidden",
              ...(Platform.OS === "web" ? { boxShadow: "0px 8px 28px rgba(15, 23, 42, 0.08)" } : {}),
            } as object}
          >
            <View style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 8,
              minHeight: 46,
              paddingHorizontal: 16,
              paddingVertical: 8,
              borderBottomWidth: 1,
              borderBottomColor: colors.border,
              borderTopLeftRadius: 13,
              borderTopRightRadius: 13,
              backgroundColor: colors.surface1,
              ...(Platform.OS === "web" ? { position: "sticky", top: 0, zIndex: 8 } : {}),
            } as object}>
              <View style={{ paddingHorizontal: 8, paddingVertical: 2, borderRadius: 6, backgroundColor: accentSoft, borderWidth: 1, borderColor: accentLine }}>
                <Text style={{ color: accentText, fontSize: FONT.meta, fontWeight: "700", fontVariant: ["tabular-nums"] }}>{pageNum}</Text>
              </View>
              <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
                <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: FONT.body, fontWeight: "600" }}>{artboard.title}</Text>
                {stageTitle ? <Text numberOfLines={1} style={{ color: muted, fontSize: FONT.meta }}>{stageTitle}</Text> : null}
              </View>
              {change ? markBadge(change.kind) : null}
              {comments > 0 ? (
                <View style={{ height: 20, paddingHorizontal: 6, borderRadius: 5, alignItems: "center", justifyContent: "center", backgroundColor: warningSoft }}>
                  <Text style={{ color: warningText, fontSize: FONT.meta, fontWeight: "600" }}>{t("desktopCommentBadge", { count: comments })}</Text>
                </View>
              ) : null}
              {canAnnotate ? (
                <Pressable accessibilityRole="button" accessibilityLabel={`${artboard.title} · ${t("desktopPresentAnnotateToggle")}`}
                  accessibilityState={{ selected: presentTool === "comment" }}
                  onPress={() => setPresentTool(current => {
                    const next = current === "comment" ? "preview" : "comment";
                    if (next === "preview") closePopover();
                    return next;
                  })}
                  style={({ pressed }) => ({
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 4,
                    minHeight: 28,
                    paddingHorizontal: 9,
                    borderRadius: 7,
                    borderWidth: 1,
                    borderColor: presentTool === "comment" ? warningLine : colors.border,
                    backgroundColor: presentTool === "comment" ? warningSoft : pressed ? colors.surface2 : colors.surface0,
                  })}>
                  <Icon name="MessageSquarePlus" size={13} color={presentTool === "comment" ? warningText : colors.foregroundMuted} />
                  <Text style={{ color: presentTool === "comment" ? warningText : colors.foreground, fontSize: FONT.meta, fontWeight: "600" }}>{t("desktopPresentAnnotateToggle")}</Text>
                </Pressable>
              ) : null}
              <Pressable accessibilityRole="button" accessibilityLabel={t("desktopPresentAnnotateFor", { title: artboard.title })}
                onPress={() => onAnnotateArtboard(artboard.id)}
                style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 5, minHeight: 28, paddingHorizontal: 9, borderRadius: 7, borderWidth: 1, borderColor: colors.border, backgroundColor: pressed ? colors.surface2 : colors.surface0 })}>
                <Icon name="LayoutGrid" size={13} color={colors.foregroundMuted} />
                <Text style={{ color: colors.foreground, fontSize: FONT.meta, fontWeight: "600" }}>{t("desktopPresentAnnotate")}</Text>
              </Pressable>
            </View>
            <SlideFrame
              theme={theme}
              artboard={artboard}
              mounted={isSlideMounted(index, artboard.id)}
              zoom={zoom}
              readOnly={!canAnnotate}
              toolMode={presentTool}
              modHeld={modHeld}
              pins={boardPins}
              selectedPinId={popover?.artboardId === artboard.id ? selectedPinId : null}
              linkTitles={linkTitles}
              registerFrame={registerFrame}
              onPick={handleSlidePick}
              onPin={handleSlidePin}
              onInteractHold={setModHeld}
              onNavigate={handleSlideNavigate}
              onKey={handleSlideKey}
            />
          </View>
        );
        if (Platform.OS === "web" && typeof document !== "undefined") {
          return createElement("div", {
            key: artboard.id,
            "data-present-board": artboard.id,
            "data-present-index": String(index),
            style: { scrollMarginTop: "20px" },
            ref: (node: HTMLDivElement | null) => {
              if (node) cardRefs.current.set(artboard.id, node);
              else cardRefs.current.delete(artboard.id);
            },
          }, card);
        }
        return <View key={artboard.id}>{card}</View>;
      })}
    </View>
  );

  // Floating status pill whenever Cmd/Ctrl is held or locked Annotate mode is active.
  const statusPill = (() => {
    if (!canAnnotate || Platform.OS !== "web" || typeof document === "undefined") return null;
    const isTempAnnotate = presentTool === "preview" && modHeld;
    const isTempInteract = presentTool === "comment" && modHeld;
    const isLockedAnnotate = presentTool === "comment" && !modHeld;
    if (!isTempAnnotate && !isTempInteract && !isLockedAnnotate) return null;
    const isInteractTone = isTempInteract;
    const text = isTempAnnotate
      ? t("presentAnnotatePill")
      : isTempInteract
        ? t("interactPill")
        : t("presentAnnotateLockedPill");
    return createElement(
      "div",
      {
        "data-testid": "present-mode-pill",
        style: {
          position: "absolute",
          left: "50%",
          bottom: "20px",
          transform: "translateX(-50%)",
          zIndex: 35,
          display: "flex",
          alignItems: "center",
          gap: "10px",
          padding: "7px 14px",
          borderRadius: "999px",
          border: `1.5px solid ${isInteractTone ? accentLine : warningLine}`,
          backgroundColor: colors.surface1,
          color: isInteractTone ? accentText : warningText,
          fontSize: "12.5px",
          fontWeight: 600,
          boxShadow: "0 10px 28px rgba(15, 23, 42, 0.18)",
          whiteSpace: "nowrap",
          pointerEvents: isLockedAnnotate ? "auto" : "none",
        },
      },
      createElement("span", null, text),
      isLockedAnnotate
        ? createElement(
          "button",
          {
            type: "button",
            onClick: () => { setPresentTool("preview"); closePopover(); },
            style: {
              padding: "2px 8px",
              borderRadius: "999px",
              border: `1px solid ${colors.border}`,
              backgroundColor: colors.surface0,
              color: colors.foreground,
              fontSize: "11.5px",
              fontWeight: 600,
              cursor: "pointer",
            },
          },
          t("presentExitAnnotate"),
        )
        : null,
    );
  })();

  // Floating comment popover positioned cleanly beside the picked element or clicked pin.
  const popoverOverlay = (() => {
    if (!popover || Platform.OS !== "web" || typeof document === "undefined") return null;
    if (popover.kind === "existing" && !activeExistingComment) return null;
    const pos = popoverCoordinates(popover.anchorRect);
    const btnStyle = (primary = false, dangerBtn = false): Record<string, string | number> => ({
      height: "28px",
      padding: "0 10px",
      borderRadius: "7px",
      border: primary ? "none" : `1px solid ${colors.border}`,
      backgroundColor: primary ? colors.accent : colors.surface0,
      color: primary ? colors.accentForeground : dangerBtn ? danger : colors.foreground,
      fontSize: "12px",
      fontWeight: 600,
      cursor: submitting ? "default" : "pointer",
      opacity: submitting ? 0.6 : 1,
    });

    const cardChildren = popover.kind === "new"
      ? [
          createElement(
            "div",
            {
              key: "head",
              style: { display: "flex", alignItems: "center", gap: "6px", fontSize: "12px" },
            },
            createElement("strong", { style: { color: colors.foreground, flexShrink: 0 } }, t("newComment")),
            createElement(
              "span",
              {
                title: popover.picked.dcId || popover.picked.text || popover.picked.path,
                style: {
                  flex: 1,
                  minWidth: 0,
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                  color: muted,
                  fontSize: "11.5px",
                },
              },
              formatTargetChip(popover.picked, t),
            ),
            createElement(
              "span",
              { style: { color: muted, fontSize: "11px", fontVariantNumeric: "tabular-nums", flexShrink: 0 } },
              `${Math.round(popover.picked.rect.width)}×${Math.round(popover.picked.rect.height)}`,
            ),
            (popover.canExpand || popover.canShrink)
              ? createElement(
                "span",
                { style: { display: "inline-flex", gap: "3px", flexShrink: 0 } },
                createElement(
                  "button",
                  {
                    type: "button",
                    "data-testid": "present-pick-expand",
                    "aria-label": t("commentExpandTarget"),
                    title: t("commentExpandTarget"),
                    disabled: !popover.canExpand,
                    onClick: () => handleStepPick(1),
                    style: {
                      width: "22px",
                      height: "22px",
                      borderRadius: "5px",
                      border: `1px solid ${colors.border}`,
                      backgroundColor: colors.surface0,
                      color: colors.foreground,
                      fontSize: "11px",
                      fontWeight: 700,
                      cursor: popover.canExpand ? "pointer" : "default",
                      opacity: popover.canExpand ? 1 : 0.35,
                    },
                  },
                  "↑",
                ),
                createElement(
                  "button",
                  {
                    type: "button",
                    "data-testid": "present-pick-shrink",
                    "aria-label": t("commentShrinkTarget"),
                    title: t("commentShrinkTarget"),
                    disabled: !popover.canShrink,
                    onClick: () => handleStepPick(-1),
                    style: {
                      width: "22px",
                      height: "22px",
                      borderRadius: "5px",
                      border: `1px solid ${colors.border}`,
                      backgroundColor: colors.surface0,
                      color: colors.foreground,
                      fontSize: "11px",
                      fontWeight: 700,
                      cursor: popover.canShrink ? "pointer" : "default",
                      opacity: popover.canShrink ? 1 : 0.35,
                    },
                  },
                  "↓",
                ),
              )
              : null,
          ),
          createElement("textarea", {
            key: "input",
            ref: textareaRef,
            value: draftText,
            placeholder: t("commentPlaceholder"),
            rows: 3,
            disabled: submitting,
            onChange: (event: { target: { value: string } }) => setDraftText(event.target.value),
            onKeyDown: (event: KeyboardEvent) => {
              event.stopPropagation();
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                void submitNewComment();
              } else if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                closePopover();
              }
            },
            style: {
              width: "100%",
              boxSizing: "border-box",
              resize: "vertical",
              minHeight: "72px",
              padding: "8px 10px",
              borderRadius: "8px",
              border: `1px solid ${colors.border}`,
              backgroundColor: colors.surface0,
              color: colors.foreground,
              fontFamily: "inherit",
              fontSize: "13px",
              lineHeight: 1.45,
              outline: "none",
            },
          }),
          popoverError
            ? createElement("div", { key: "err", style: { color: danger, fontSize: "11.5px" } }, popoverError)
            : null,
          createElement(
            "div",
            { key: "foot", style: { display: "flex", alignItems: "center", gap: "6px" } },
            createElement("span", { style: { flex: 1, color: muted, fontSize: "11px" } }, t("submitHint")),
            createElement("button", { type: "button", disabled: submitting, onClick: closePopover, style: btnStyle() }, t("cancel")),
            createElement(
              "button",
              {
                type: "button",
                disabled: submitting || !draftText.trim(),
                onClick: () => void submitNewComment(),
                style: { ...btnStyle(true), opacity: submitting || !draftText.trim() ? 0.5 : 1 },
              },
              submitting ? t("savingComment") : t("addComment"),
            ),
          ),
        ]
      : (() => {
          const comment = activeExistingComment!;
          const badgeBg = comment.status === "resolved" ? successSoft : comment.status === "sent" ? accentSoft : warningSoft;
          const badgeFg = comment.status === "resolved" ? successText : comment.status === "sent" ? accentText : warningText;
          return [
            createElement(
              "div",
              { key: "head", style: { display: "flex", alignItems: "center", gap: "6px", fontSize: "12px" } },
              createElement(
                "span",
                { style: { padding: "1px 7px", borderRadius: "999px", backgroundColor: badgeBg, color: badgeFg, fontWeight: 700, fontSize: "11.5px" } },
                `#${comment.number}`,
              ),
              createElement("strong", { style: { color: colors.foreground, flex: 1 } }, t(`status_${comment.status}`)),
              createElement(
                "button",
                {
                  type: "button",
                  "aria-label": t("close"),
                  onClick: closePopover,
                  style: { border: "none", background: "transparent", color: muted, fontSize: "16px", cursor: "pointer", padding: "0 4px" },
                },
                "×",
              ),
            ),
            createElement(
              "div",
              {
                key: "anchor",
                style: {
                  padding: "3px 7px",
                  borderRadius: "6px",
                  border: `1px solid ${colors.border}`,
                  backgroundColor: colors.surface0,
                  color: muted,
                  fontSize: "11px",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                },
              },
              formatTargetChip(comment.anchor, t),
            ),
            popover.editing
              ? createElement("textarea", {
                  key: "edit-input",
                  ref: textareaRef,
                  value: draftText,
                  rows: 3,
                  disabled: submitting,
                  onChange: (event: { target: { value: string } }) => setDraftText(event.target.value),
                  onKeyDown: (event: KeyboardEvent) => {
                    event.stopPropagation();
                    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                      event.preventDefault();
                      void submitEditComment(comment);
                    } else if (event.key === "Escape") {
                      event.preventDefault();
                      event.stopPropagation();
                      setPopover(previous => (previous && previous.kind === "existing" ? { ...previous, editing: false } : previous));
                    }
                  },
                  style: {
                    width: "100%",
                    boxSizing: "border-box",
                    resize: "vertical",
                    minHeight: "68px",
                    padding: "8px 10px",
                    borderRadius: "8px",
                    border: `1px solid ${colors.border}`,
                    backgroundColor: colors.surface0,
                    color: colors.foreground,
                    fontFamily: "inherit",
                    fontSize: "13px",
                    lineHeight: 1.45,
                    outline: "none",
                  },
                })
              : createElement(
                  "div",
                  { key: "body", style: { color: colors.foreground, fontSize: "13px", lineHeight: 1.5, whiteSpace: "pre-wrap", wordBreak: "break-word" } },
                  comment.body,
                ),
            comment.resolution && !popover.editing
              ? createElement(
                  "div",
                  {
                    key: "resolution",
                    style: {
                      padding: "6px 8px",
                      borderRadius: "6px",
                      border: `1px solid ${successLine}`,
                      backgroundColor: successSoft,
                      color: colors.foreground,
                      fontSize: "12px",
                      lineHeight: 1.45,
                    },
                  },
                  `✓ ${comment.resolution}`,
                )
              : null,
            popoverError
              ? createElement("div", { key: "err", style: { color: danger, fontSize: "11.5px" } }, popoverError)
              : null,
            popover.editing
              ? createElement(
                  "div",
                  { key: "edit-foot", style: { display: "flex", justifyContent: "flex-end", gap: "6px" } },
                  createElement(
                    "button",
                    {
                      type: "button",
                      disabled: submitting,
                      onClick: () => setPopover(previous => (previous && previous.kind === "existing" ? { ...previous, editing: false } : previous)),
                      style: btnStyle(),
                    },
                    t("cancel"),
                  ),
                  createElement(
                    "button",
                    {
                      type: "button",
                      disabled: submitting || !draftText.trim(),
                      onClick: () => void submitEditComment(comment),
                      style: btnStyle(true),
                    },
                    t("save"),
                  ),
                )
              : createElement(
                  "div",
                  { key: "actions", style: { display: "flex", alignItems: "center", gap: "6px" } },
                  onDeleteComment
                    ? createElement("button", { type: "button", disabled: submitting, onClick: () => void removeComment(comment), style: btnStyle(false, true) }, t("delete"))
                    : null,
                  createElement("span", { style: { flex: 1 } }),
                  onUpdateComment && comment.status !== "resolved"
                    ? createElement(
                        "button",
                        {
                          type: "button",
                          disabled: submitting,
                          onClick: () => {
                            setDraftText(comment.body);
                            setPopover(previous => (previous && previous.kind === "existing" ? { ...previous, editing: true } : previous));
                          },
                          style: btnStyle(),
                        },
                        t("edit"),
                      )
                    : null,
                  onUpdateComment
                    ? createElement(
                        "button",
                        { type: "button", disabled: submitting, onClick: () => void toggleCommentStatus(comment), style: btnStyle() },
                        comment.status === "resolved" ? t("reopen") : t("resolve"),
                      )
                    : null,
                ),
          ];
        })();

    return createElement(
      "div",
      {
        key: "popover-root",
        style: { position: "fixed", inset: 0, zIndex: 80, pointerEvents: "none" },
      },
      createElement("div", {
        onClick: closePopover,
        style: { position: "fixed", inset: 0, pointerEvents: "auto" },
      }),
      createElement(
        "div",
        {
          "data-testid": "present-comment-popover",
          onClick: (event: MouseEvent) => event.stopPropagation(),
          style: {
            position: "fixed",
            left: `${pos.left}px`,
            top: `${pos.top}px`,
            width: "320px",
            maxWidth: "calc(100vw - 24px)",
            padding: "12px",
            display: "flex",
            flexDirection: "column",
            gap: "8px",
            borderRadius: "11px",
            border: `1px solid ${colors.border}`,
            backgroundColor: colors.surface1,
            boxShadow: "0 16px 40px rgba(15, 23, 42, 0.24)",
            pointerEvents: "auto",
            fontFamily: "inherit",
          },
        },
        ...cardChildren,
      ),
    );
  })();

  if (Platform.OS === "web" && typeof document !== "undefined") {
    return createElement(
      "div",
      {
        style: { position: "relative", flex: 1, minHeight: 0, width: "100%", height: "100%", display: "flex", flexDirection: "column" },
      },
      createElement(
        "div",
        {
          ref: scrollRef,
          style: {
            flex: 1,
            minHeight: 0,
            width: "100%",
            height: "100%",
            overflowY: "auto",
            overflowX: "hidden",
            backgroundColor: colors.surface0,
            cursor: spaceHeld ? "grab" : undefined,
          },
        },
        createElement(
          "div",
          {
            style: { width: "100%", maxWidth: "1680px", margin: "0 auto", boxSizing: "border-box" },
          },
          content,
        ),
      ),
      spaceHeld
        ? createElement("div", {
            onPointerDown: (event: PointerEvent) => {
              const container = scrollRef.current;
              if (!container) return;
              event.preventDefault();
              (event.currentTarget as HTMLDivElement).setPointerCapture?.(event.pointerId);
              spaceDragRef.current = { startY: event.clientY, startTop: container.scrollTop };
            },
            onPointerMove: (event: PointerEvent) => {
              const container = scrollRef.current;
              const drag = spaceDragRef.current;
              if (!container || !drag) return;
              container.scrollTop = drag.startTop - (event.clientY - drag.startY);
            },
            onPointerUp: () => { spaceDragRef.current = null; },
            onPointerCancel: () => { spaceDragRef.current = null; },
            style: {
              position: "absolute",
              inset: 0,
              zIndex: 30,
              cursor: spaceDragRef.current ? "grabbing" : "grab",
            },
          })
        : null,
      statusPill,
      showBackTop
        ? createElement(
          "button",
          {
            type: "button",
            "aria-label": t("desktopPresentBackTop"),
            onClick: () => scrollRef.current?.scrollTo({ top: 0, behavior: "smooth" }),
            style: {
              position: "absolute",
              right: "22px",
              bottom: "22px",
              zIndex: 20,
              height: "34px",
              padding: "0 13px",
              borderRadius: "999px",
              border: `1px solid ${colors.border}`,
              backgroundColor: colors.surface1,
              color: colors.foreground,
              fontSize: "12.5px",
              fontWeight: 600,
              cursor: "pointer",
              boxShadow: "0 8px 24px rgba(15, 23, 42, 0.14)",
            },
          },
          t("desktopPresentBackTop"),
        )
        : null,
      popoverOverlay,
    );
  }
  return <View style={{ flex: 1, minHeight: 0, alignItems: "center", backgroundColor: colors.surface0, ...({ overflowY: "auto", overflowX: "hidden" } as object) }}><View style={{ width: "100%", maxWidth: 1680 }}>{content}</View></View>;
}
