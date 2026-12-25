import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { createElement, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import { effectiveDesignArchetype, type Anchor, type Comment, type CommentStatus } from "../../shared/canvas/design";
import type { DesignView } from "../../shared/canvas/rpc";
import type { LinkTitle, Picked, Pin } from "../../shared/canvas/runtime-protocol";
import { changeMarkKey, groupArtboardsByStage, pendingChangeOf } from "../../shared/canvas/view";
import { toneColor } from "../kit";
import { FONT } from "./desktop-report";
import { DiagramLightbox } from "./diagram-lightbox";
import { PresentCommentPopover, type PresentPopover } from "./present-popover";
import {
  SlideFrame,
  type ArtboardItem,
  type PresentTranslate,
  type ScreenBox,
  type SlideFrameBridge,
} from "./present-slide";
import { describeError } from "./types";

interface PresentSlide {
  artboard: ArtboardItem;
  stageTitle: string | null;
  index: number;
}

export interface DesktopPresentProps {
  theme: PluginTheme;
  view: DesignView;
  t: PresentTranslate;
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
  /** Registers an Escape-layer closer while the inspection lightbox is open. */
  registerLightboxClose?(close: (() => void) | null): void;
  /** Registers a foreground Escape handler (comment popover / annotate tool) above compare & drawer layers. */
  registerStageEscape?(handler: (() => boolean) | null): void;
  /** Opens the workspace command palette when triggered from inside a slide iframe. */
  onOpenCommandPalette?(): void;
}

const PRESENT_WINDOW_RADIUS = 2;

type ViewportPreset = "native" | "desktop" | "tablet" | "mobile";
const VIEWPORT_PRESETS: ReadonlyArray<{ key: ViewportPreset; width: number | null; labelKey: string }> = [
  { key: "native", width: null, labelKey: "viewportNative" },
  { key: "desktop", width: 1440, labelKey: "viewportDesktop" },
  { key: "tablet", width: 768, labelKey: "viewportTablet" },
  { key: "mobile", width: 390, labelKey: "viewportMobile" },
];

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
  registerLightboxClose,
  registerStageEscape,
  onOpenCommandPalette,
}: DesktopPresentProps) {
  const { colors } = theme;
  const muted = colors.foregroundMuted;
  const accentText = toneColor(theme, "accent", "text");
  const accentSoft = toneColor(theme, "accent", "soft");
  const accentLine = toneColor(theme, "accent", "line");
  const warningText = toneColor(theme, "warning", "text");
  const warningSoft = toneColor(theme, "warning", "soft");
  const warningLine = toneColor(theme, "warning", "line");
  const canAnnotate = !readOnly && Boolean(onAddComment);

  const [zoom, setZoom] = useState<"fit" | "actual">("fit");
  const [viewportPreset, setViewportPreset] = useState<ViewportPreset>("native");
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);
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
    setPopover((previous) => {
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
    () => view.artboards.map((board) => ({ file: board.file, artboard: board.id, title: board.title.slice(0, 120) })),
    [view.artboards],
  );

  const viewportOverride = useMemo(
    () => VIEWPORT_PRESETS.find((preset) => preset.key === viewportPreset)?.width ?? null,
    [viewportPreset],
  );
  const hideProtoNav = useMemo(() => effectiveDesignArchetype(view.manifest) !== "ui", [view.manifest]);

  useEffect(() => {
    if (!registerLightboxClose) return;
    registerLightboxClose(lightboxIndex !== null ? () => setLightboxIndex(null) : null);
    return () => registerLightboxClose(null);
  }, [lightboxIndex, registerLightboxClose]);

  useEffect(() => {
    if (!registerStageEscape) return;
    if (!popover && presentTool !== "comment") {
      registerStageEscape(null);
      return;
    }
    registerStageEscape(() => {
      if (popover) {
        closePopover();
        return true;
      }
      if (presentTool === "comment") {
        setPresentTool("preview");
        return true;
      }
      return false;
    });
    return () => registerStageEscape(null);
  }, [closePopover, popover, presentTool, registerStageEscape]);

  useEffect(() => {
    if (lightboxIndex !== null && lightboxIndex >= slides.length) {
      setLightboxIndex(null);
    }
  }, [lightboxIndex, slides.length]);

  const slideIndexById = useMemo(
    () => new Map(slides.map((slide) => [slide.artboard.id, slide.index])),
    [slides],
  );
  const slidesKey = useMemo(() => slides.map((slide) => slide.artboard.id).join("\0"), [slides]);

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
            if (!intersecting.has(idx)) {
              intersecting.add(idx);
              changed = true;
            }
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

  const isSlideMounted = useCallback(
    (index: number, artboardId: string): boolean => {
      if (popover?.artboardId === artboardId) return true;
      if (visibleIndices.size > 0) {
        for (const visible of visibleIndices) {
          if (Math.abs(index - visible) <= PRESENT_WINDOW_RADIUS) return true;
        }
        return false;
      }
      return Math.abs(index - anchorIndex) <= PRESENT_WINDOW_RADIUS;
    },
    [anchorIndex, popover?.artboardId, visibleIndices],
  );

  const scrollToSlide = useCallback(
    (artboardId: string) => {
      const idx = slideIndexById.get(artboardId);
      if (idx !== undefined) setAnchorIndex(idx);
      if (Platform.OS !== "web") return;
      const node = cardRefs.current.get(artboardId);
      if (!node || typeof node.scrollIntoView !== "function") return;
      suppressSpyUntil.current = Date.now() + 650;
      activeRef.current = artboardId;
      node.scrollIntoView({ behavior: "smooth", block: "start" });
    },
    [slideIndexById],
  );

  useEffect(() => {
    if (!focusArtboardId) return;
    const idx = slideIndexById.get(focusArtboardId);
    if (idx !== undefined) setAnchorIndex(idx);
  }, [focusArtboardId, slideIndexById]);

  useEffect(() => {
    if (!focusArtboardId || focusSeq <= 0) return;
    scrollToSlide(focusArtboardId);
  }, [focusArtboardId, focusSeq, scrollToSlide]);

  useEffect(() => {
    if (Platform.OS !== "web" || !onActiveArtboardChange || slides.length === 0) return;
    const container = scrollRef.current;
    if (!container) return;
    let raf = 0;
    const updateActive = () => {
      raf = 0;
      const shouldShowTop = container.scrollTop > 480;
      setShowBackTop((prev) => (prev === shouldShowTop ? prev : shouldShowTop));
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
    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(updateActive);
    };
    container.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      container.removeEventListener("scroll", onScroll);
      if (raf) cancelAnimationFrame(raf);
    };
  }, [onActiveArtboardChange, slides]);

  const stepSlide = useCallback(
    (delta: -1 | 1) => {
      if (slides.length === 0) return;
      const currentId = activeRef.current ?? focusArtboardId ?? slides[0]!.artboard.id;
      const currentIndex = Math.max(0, slides.findIndex((slide) => slide.artboard.id === currentId));
      const next = slides[Math.max(0, Math.min(slides.length - 1, currentIndex + delta))];
      if (!next || next.artboard.id === currentId) return;
      scrollToSlide(next.artboard.id);
      onActiveArtboardChange?.(next.artboard.id);
    },
    [focusArtboardId, onActiveArtboardChange, scrollToSlide, slides],
  );

  // Keyboard: Cmd/Ctrl hold flips browse <-> annotate, Space enables drag-scroll, Esc closes popover/annotate, ←/→ steps slides.
  useEffect(() => {
    if (Platform.OS !== "web" || typeof window === "undefined") return;
    const isInputTarget = (target: EventTarget | null) => {
      const el = target as HTMLElement | null;
      const tag = el?.tagName ?? "";
      return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || Boolean(el?.isContentEditable);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || lightboxIndex !== null) return;
      const key = event.key;
      if (key === "Escape") {
        // When hosted inside DesktopWorkspace, unified Escape ordering runs via registerStageEscape.
        if (registerStageEscape) return;
        if (
          typeof document !== "undefined" &&
          document.querySelector?.(
            '[data-testid="confirm-backdrop"], [data-testid="command-palette"], [data-testid="topbar-menu-backdrop"], #overlay-root [role="dialog"], #overlay-root [aria-modal="true"], #overlay-root [role="menu"], #overlay-root [role="listbox"]',
          )
        ) {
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
      if (
        (key === "ArrowLeft" || key === "ArrowRight") &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !popover &&
        !isInputTarget(event.target)
      ) {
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
    const keyTarget =
      typeof document !== "undefined" && typeof document.addEventListener === "function" ? document : window;
    keyTarget.addEventListener("keydown", onKeyDown as EventListener, false);
    window.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("blur", onBlur);
    return () => {
      keyTarget.removeEventListener("keydown", onKeyDown as EventListener, false);
      window.removeEventListener("keyup", onKeyUp, true);
      window.removeEventListener("blur", onBlur);
    };
  }, [canAnnotate, closePopover, lightboxIndex, popover, presentTool, registerStageEscape, stepSlide]);

  useEffect(() => {
    if (Platform.OS !== "web") return;
    if (popover && (popover.kind === "new" || popover.editing)) {
      const id = window.setTimeout(() => textareaRef.current?.focus(), 0);
      return () => window.clearTimeout(id);
    }
  }, [popover]);

  const handleSlidePick = useCallback(
    (payload: { artboardId: string; picked: Picked; anchorRect: ScreenBox; canExpand: boolean; canShrink: boolean }) => {
      clearSelectionInFrames(payload.artboardId);
      setPopoverError(null);
      setPopover((previous) => {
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
    },
    [clearSelectionInFrames],
  );

  const handleSlidePin = useCallback(
    (payload: { artboardId: string; id: string; anchorRect: ScreenBox }) => {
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
    },
    [clearSelectionInFrames],
  );

  const handleSlideNavigate = useCallback(
    (dest: { file?: string; artboard?: string }) => {
      const target = dest.file
        ? view.artboards.find((board) => board.file === dest.file)
        : view.artboards.find((board) => board.id === dest.artboard);
      if (target) {
        scrollToSlide(target.id);
        onActiveArtboardChange?.(target.id);
      }
    },
    [onActiveArtboardChange, scrollToSlide, view.artboards],
  );

  const handleSlideKey = useCallback(
    (key: string, meta = false) => {
      if (meta && key.toLowerCase() === "k") {
        onOpenCommandPalette?.();
        return;
      }
      if (key === "Escape") {
        if (
          typeof document !== "undefined" &&
          typeof KeyboardEvent === "function" &&
          document.querySelector?.('[data-testid="topbar-menu-backdrop"], [data-testid="command-palette"], [data-testid="confirm-backdrop"]')
        ) {
          document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
          return;
        }
        if (lightboxIndex !== null) setLightboxIndex(null);
        else if (popover) closePopover();
        else if (presentTool === "comment") setPresentTool("preview");
      } else if (key === "ArrowLeft") {
        stepSlide(-1);
      } else if (key === "ArrowRight") {
        stepSlide(1);
      }
    },
    [closePopover, lightboxIndex, onOpenCommandPalette, popover, presentTool, stepSlide],
  );

  const handleStepPick = useCallback(
    (delta: 1 | -1) => {
      if (!popover || popover.kind !== "new") return;
      frameRefs.current.get(popover.artboardId)?.post({ type: "pick-step", delta });
    },
    [popover],
  );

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

  const submitEditComment = useCallback(
    async (comment: Comment) => {
      if (!onUpdateComment || submitting) return;
      const text = draftText.trim();
      if (!text) return;
      setSubmitting(true);
      setPopoverError(null);
      try {
        const patch = comment.status === "sent" ? { body: text, status: "pending" as const } : { body: text };
        await onUpdateComment(comment.id, patch);
        setPopover((previous) => (previous && previous.kind === "existing" ? { ...previous, editing: false } : previous));
        setSubmitting(false);
      } catch (error) {
        setPopoverError(t("actionFailed", { error: describeError(error) }));
        setSubmitting(false);
      }
    },
    [draftText, onUpdateComment, submitting, t],
  );

  const toggleCommentStatus = useCallback(
    async (comment: Comment) => {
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
    },
    [closePopover, onUpdateComment, submitting, t],
  );

  const removeComment = useCallback(
    async (comment: Comment) => {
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
    },
    [closePopover, onDeleteComment, submitting, t],
  );

  const markBadge = (kind: "added" | "modified" | "deprecated") => {
    const tone = kind === "added" ? "success" : kind === "deprecated" ? "danger" : "info";
    return (
      <View
        style={{
          height: 20,
          paddingHorizontal: 6,
          borderRadius: 5,
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: toneColor(theme, tone, "soft"),
          borderWidth: 1,
          borderColor: toneColor(theme, tone, "line"),
        }}
      >
        <Text style={{ color: toneColor(theme, tone, "text"), fontSize: FONT.meta, fontWeight: "600" }}>
          {t(changeMarkKey(kind))}
        </Text>
      </View>
    );
  };

  const goal = view.manifest?.overview?.goal ?? view.manifest?.overview?.summary ?? view.manifest?.description ?? "";
  const activeExistingComment =
    popover?.kind === "existing" ? view.comments.find((comment) => comment.id === popover.commentId) ?? null : null;
  const selectedPinId = popover?.kind === "existing" ? popover.commentId : null;

  const content = (
    <View style={{ width: "100%", paddingHorizontal: 24, paddingTop: 20, paddingBottom: 64, gap: 24 }}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: 12,
          paddingHorizontal: 18,
          paddingVertical: 14,
          borderRadius: 12,
          borderWidth: 1,
          borderColor: colors.border,
          backgroundColor: colors.surface1,
        }}
      >
        <View style={{ flex: 1, minWidth: 220, gap: 4 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <Text style={{ color: colors.foreground, fontSize: FONT.title, fontWeight: "700" }}>
              {view.manifest?.title ?? view.slug}
            </Text>
            <View
              style={{
                paddingHorizontal: 8,
                paddingVertical: 2,
                borderRadius: 999,
                backgroundColor: accentSoft,
                borderWidth: 1,
                borderColor: accentLine,
              }}
            >
              <Text style={{ color: accentText, fontSize: FONT.meta, fontWeight: "600", fontVariant: ["tabular-nums"] }}>
                {t("desktopPresentCount", { count: slides.length })}
              </Text>
            </View>
          </View>
          {goal ? (
            <Text numberOfLines={2} style={{ color: muted, fontSize: FONT.small, lineHeight: 19 }}>
              {goal}
            </Text>
          ) : null}
          <Text style={{ color: muted, fontSize: FONT.meta }}>{t("desktopPresentHint")}</Text>
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <View
            testID="present-viewport-switcher"
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 2,
              padding: 3,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: colors.border,
              backgroundColor: colors.surface0,
            }}
          >
            {VIEWPORT_PRESETS.map((preset) => {
              const selected = viewportPreset === preset.key;
              const label = t(preset.labelKey);
              return (
                <Pressable
                  key={preset.key}
                  accessibilityRole="button"
                  accessibilityLabel={label}
                  accessibilityState={{ selected }}
                  onPress={() => setViewportPreset(preset.key)}
                  style={{
                    minHeight: 26,
                    paddingHorizontal: 8,
                    borderRadius: 6,
                    alignItems: "center",
                    justifyContent: "center",
                    backgroundColor: selected ? accentSoft : "transparent",
                  }}
                >
                  <Text
                    style={{
                      color: selected ? accentText : muted,
                      fontSize: FONT.meta,
                      fontWeight: selected ? "600" : "500",
                      fontVariant: ["tabular-nums"],
                    }}
                  >
                    {label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
          {canAnnotate ? (
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                padding: 3,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: presentTool === "comment" ? warningLine : colors.border,
                backgroundColor: colors.surface0,
              }}
            >
              {(
                [
                  { key: "preview" as const, label: t("desktopPresentInteract") },
                  { key: "comment" as const, label: t("desktopPresentAnnotateToggle") },
                ]
              ).map((option) => {
                const selected = presentTool === option.key;
                const activeBg = option.key === "comment" ? warningSoft : accentSoft;
                const activeFg = option.key === "comment" ? warningText : accentText;
                return (
                  <Pressable
                    key={option.key}
                    accessibilityRole="button"
                    accessibilityLabel={option.label}
                    accessibilityState={{ selected }}
                    onPress={() => {
                      setPresentTool(option.key);
                      if (option.key === "preview") closePopover();
                    }}
                    style={{
                      minHeight: 26,
                      paddingHorizontal: 10,
                      borderRadius: 6,
                      alignItems: "center",
                      justifyContent: "center",
                      backgroundColor: selected ? activeBg : "transparent",
                    }}
                  >
                    <Text style={{ color: selected ? activeFg : muted, fontSize: FONT.meta, fontWeight: selected ? "600" : "500" }}>
                      {option.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          ) : null}
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 4,
              padding: 3,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: colors.border,
              backgroundColor: colors.surface0,
            }}
          >
            {(["fit", "actual"] as const).map((option) => {
              const selected = zoom === option;
              const label = option === "fit" ? t("desktopPresentFit") : t("desktopPresentActual");
              return (
                <Pressable
                  key={option}
                  accessibilityRole="button"
                  accessibilityLabel={label}
                  accessibilityState={{ selected }}
                  onPress={() => setZoom(option)}
                  style={{
                    minHeight: 26,
                    paddingHorizontal: 10,
                    borderRadius: 6,
                    alignItems: "center",
                    justifyContent: "center",
                    backgroundColor: selected ? accentSoft : "transparent",
                  }}
                >
                  <Text style={{ color: selected ? accentText : muted, fontSize: FONT.meta, fontWeight: selected ? "600" : "500" }}>
                    {label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>
      </View>

      {slides.length === 0 ? (
        <View
          style={{
            padding: 40,
            alignItems: "center",
            borderRadius: 12,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: colors.surface1,
          }}
        >
          <Text style={{ color: muted, fontSize: FONT.small }}>{t("overviewNoStages")}</Text>
        </View>
      ) : (
        slides.map(({ artboard, stageTitle, index }) => {
          const change = view.workflow ? pendingChangeOf(artboard.id, view.workflow.pendingChanges) : undefined;
          const comments = openByArtboard.get(artboard.id) ?? 0;
          const pageNum = `${String(index + 1).padStart(2, "0")} / ${String(slides.length).padStart(2, "0")}`;
          const boardPins = pinsByArtboard.get(artboard.id) ?? [];
          const card = (
            <View
              testID={`present-card-${artboard.id}`}
              style={
                {
                  borderRadius: 14,
                  borderWidth: 1,
                  borderColor: colors.border,
                  backgroundColor: colors.surface1,
                  overflow: Platform.OS === "web" ? ("visible" as never) : "hidden",
                  ...(Platform.OS === "web" ? { boxShadow: "0px 8px 28px rgba(15, 23, 42, 0.08)" } : {}),
                } as object
              }
            >
              <View
                style={
                  {
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 8,
                    minHeight: 40,
                    paddingHorizontal: 14,
                    paddingVertical: 6,
                    borderBottomWidth: 1,
                    borderBottomColor: colors.border,
                    borderTopLeftRadius: 13,
                    borderTopRightRadius: 13,
                    backgroundColor: colors.surface1,
                    ...(Platform.OS === "web" ? { position: "sticky", top: 0, zIndex: 8 } : {}),
                  } as object
                }
              >
                <View
                  style={{
                    paddingHorizontal: 7,
                    paddingVertical: 2,
                    borderRadius: 6,
                    backgroundColor: accentSoft,
                    borderWidth: 1,
                    borderColor: accentLine,
                  }}
                >
                  <Text style={{ color: accentText, fontSize: FONT.meta, fontWeight: "700", fontVariant: ["tabular-nums"] }}>
                    {pageNum}
                  </Text>
                </View>
                <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "baseline", gap: 8 }}>
                  <Text numberOfLines={1} style={{ flexShrink: 1, color: colors.foreground, fontSize: FONT.small, fontWeight: "600" }}>
                    {artboard.title}
                  </Text>
                  {stageTitle ? (
                    <Text numberOfLines={1} style={{ color: muted, fontSize: FONT.meta }}>
                      {stageTitle}
                    </Text>
                  ) : null}
                </View>
                {change ? markBadge(change.kind) : null}
                {comments > 0 ? (
                  <View
                    style={{
                      height: 20,
                      paddingHorizontal: 6,
                      borderRadius: 5,
                      alignItems: "center",
                      justifyContent: "center",
                      backgroundColor: warningSoft,
                    }}
                  >
                    <Text style={{ color: warningText, fontSize: FONT.meta, fontWeight: "600" }}>
                      {t("desktopCommentBadge", { count: comments })}
                    </Text>
                  </View>
                ) : null}
                <Pressable
                  testID={`present-lightbox-${artboard.id}`}
                  accessibilityRole="button"
                  accessibilityLabel={`${t("lightboxOpen")} · ${artboard.title}`}
                  onPress={() => {
                    closePopover();
                    setLightboxIndex(index);
                  }}
                  style={({ pressed }) => ({
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 4,
                    minHeight: 26,
                    paddingHorizontal: 8,
                    borderRadius: 7,
                    borderWidth: 1,
                    borderColor: colors.border,
                    backgroundColor: pressed ? colors.surface2 : colors.surface0,
                  })}
                >
                  <Icon name="ZoomIn" size={13} color={colors.foregroundMuted} />
                  <Text style={{ color: colors.foreground, fontSize: FONT.meta, fontWeight: "600" }}>
                    {t("lightboxOpen")}
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t("desktopPresentAnnotateFor", { title: artboard.title })}
                  onPress={() => onAnnotateArtboard(artboard.id)}
                  style={({ pressed }) => ({
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 5,
                    minHeight: 26,
                    paddingHorizontal: 8,
                    borderRadius: 7,
                    borderWidth: 1,
                    borderColor: colors.border,
                    backgroundColor: pressed ? colors.surface2 : colors.surface0,
                  })}
                >
                  <Icon name="LayoutGrid" size={13} color={colors.foregroundMuted} />
                  <Text style={{ color: colors.foreground, fontSize: FONT.meta, fontWeight: "600" }}>
                    {t("desktopPresentAnnotate")}
                  </Text>
                </Pressable>
              </View>
              <SlideFrame
                theme={theme}
                artboard={artboard}
                mounted={isSlideMounted(index, artboard.id)}
                zoom={zoom}
                viewportOverride={viewportOverride}
                hideProtoNav={hideProtoNav}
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
            return createElement(
              "div",
              {
                key: artboard.id,
                "data-present-board": artboard.id,
                "data-present-index": String(index),
                style: { scrollMarginTop: "20px" },
                ref: (node: HTMLDivElement | null) => {
                  if (node) cardRefs.current.set(artboard.id, node);
                  else cardRefs.current.delete(artboard.id);
                },
              },
              card,
            );
          }
          return <View key={artboard.id}>{card}</View>;
        })
      )}
    </View>
  );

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
              onClick: () => {
                setPresentTool("preview");
                closePopover();
              },
              style: {
                padding: "2px 8px",
                borderRadius: "999px",
                border: `1px solid ${colors.border}`,
                backgroundColor: colors.surface0,
                color: colors.foreground,
                fontSize: "12px",
                fontWeight: 600,
                cursor: "pointer",
              },
            },
            t("presentExitAnnotate"),
          )
        : null,
    );
  })();

  const popoverOverlay = (
    <PresentCommentPopover
      theme={theme}
      t={t}
      popover={popover}
      activeExistingComment={activeExistingComment}
      draftText={draftText}
      submitting={submitting}
      popoverError={popoverError}
      textareaRef={textareaRef}
      canUpdate={Boolean(onUpdateComment)}
      canDelete={Boolean(onDeleteComment)}
      onChangeDraft={setDraftText}
      onClose={closePopover}
      onStepPick={handleStepPick}
      onSubmitNew={() => void submitNewComment()}
      onSubmitEdit={(comment) => void submitEditComment(comment)}
      onToggleStatus={(comment) => void toggleCommentStatus(comment)}
      onDelete={(comment) => void removeComment(comment)}
      onSetEditing={(editing, initialBody) => {
        if (initialBody !== undefined) setDraftText(initialBody);
        setPopover((previous) => (previous && previous.kind === "existing" ? { ...previous, editing } : previous));
      }}
    />
  );

  if (Platform.OS === "web" && typeof document !== "undefined") {
    return createElement(
      "div",
      {
        style: {
          position: "relative",
          flex: 1,
          minHeight: 0,
          width: "100%",
          height: "100%",
          display: "flex",
          flexDirection: "column",
        },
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
            onPointerUp: () => {
              spaceDragRef.current = null;
            },
            onPointerCancel: () => {
              spaceDragRef.current = null;
            },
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
      lightboxIndex !== null ? (
        <DiagramLightbox
          theme={theme}
          t={t}
          slides={slides}
          activeIndex={lightboxIndex}
          hideProtoNav={hideProtoNav}
          onChangeIndex={(next) => {
            setLightboxIndex(next);
            const target = slides[next];
            if (target) onActiveArtboardChange?.(target.artboard.id);
          }}
          onClose={() => setLightboxIndex(null)}
        />
      ) : null,
    );
  }
  return (
    <View
      style={{
        flex: 1,
        minHeight: 0,
        alignItems: "center",
        backgroundColor: colors.surface0,
        ...({ overflowY: "auto", overflowX: "hidden" } as object),
      }}
    >
      <View style={{ width: "100%", maxWidth: 1680 }}>{content}</View>
      {lightboxIndex !== null ? (
        <DiagramLightbox
          theme={theme}
          t={t}
          slides={slides}
          activeIndex={lightboxIndex}
          hideProtoNav={hideProtoNav}
          onChangeIndex={(next) => {
            setLightboxIndex(next);
            const target = slides[next];
            if (target) onActiveArtboardChange?.(target.artboard.id);
          }}
          onClose={() => setLightboxIndex(null)}
        />
      ) : null}
    </View>
  );
}
