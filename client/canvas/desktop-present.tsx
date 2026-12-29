import type { PluginTheme } from "@getpaseo/plugin";
import { createElement, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Platform, Text, View } from "react-native";
import { effectiveDesignArchetype, type Anchor, type Comment, type CommentStatus } from "../../shared/canvas/design";
import type { DesignView } from "../../shared/canvas/rpc";
import type { LinkTitle, Picked, Pin } from "../../shared/canvas/runtime-protocol";
import { groupArtboardsByStage, pendingChangeOf } from "../../shared/canvas/view";
import {
  DesktopPresentHeader,
  PresentBackToTopButton,
  PresentSlideCard,
  PresentStatusPill,
  usePresentKeyboard,
  VIEWPORT_PRESETS,
  type PresentSlide,
  type ViewportPreset,
} from "./desktop-present-chrome";
import { FONT } from "./desktop-report";
import { DiagramLightbox } from "./diagram-lightbox";
import { PresentCommentPopover, type PresentPopover } from "./present-popover";
import { type PresentTranslate, type ScreenBox, type SlideFrameBridge } from "./present-slide";
import { WEB_SCROLL_Y } from "./shared-views";
import { describeError } from "./types";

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
const EMPTY_PINS: readonly Pin[] = [];

/**
 * Isolates comment composer `draftText` state inside the floating popover subtree so typing
 * triggers zero re-renders of `DesktopPresent` or any `PresentSlideCard` / `SlideFrame`.
 */
function IsolatedPresentPopover({
  theme,
  t,
  popover,
  activeExistingComment,
  submitting,
  popoverError,
  canUpdate,
  canDelete,
  onClose,
  onStepPick,
  onSubmitNew,
  onSubmitEdit,
  onToggleStatus,
  onDelete,
  onSetEditing,
}: {
  theme: PluginTheme;
  t: PresentTranslate;
  popover: PresentPopover | null;
  activeExistingComment: Comment | null;
  submitting: boolean;
  popoverError: string | null;
  canUpdate: boolean;
  canDelete: boolean;
  onClose(): void;
  onStepPick(delta: 1 | -1): void;
  onSubmitNew(draftText: string): void;
  onSubmitEdit(comment: Comment, draftText: string): void;
  onToggleStatus(comment: Comment): void;
  onDelete(comment: Comment): void;
  onSetEditing(editing: boolean): void;
}) {
  const [draftText, setDraftText] = useState("");
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const prevTargetRef = useRef<{ kind: "new" | "existing"; artboardId: string; commentId?: string } | null>(null);

  useEffect(() => {
    if (!popover) {
      prevTargetRef.current = null;
      setDraftText("");
      return;
    }
    const prev = prevTargetRef.current;
    if (popover.kind === "new") {
      const keepDraft = prev?.kind === "new" && prev.artboardId === popover.artboardId;
      if (!keepDraft) setDraftText("");
      prevTargetRef.current = { kind: "new", artboardId: popover.artboardId };
    } else {
      const sameComment = prev?.kind === "existing" && prev.commentId === popover.commentId;
      if (!sameComment && !popover.editing) setDraftText("");
      prevTargetRef.current = { kind: "existing", artboardId: popover.artboardId, commentId: popover.commentId };
    }
  }, [popover]);

  useEffect(() => {
    if (Platform?.OS !== "web") return;
    if (popover && (popover.kind === "new" || popover.editing)) {
      const id = window.setTimeout(() => textareaRef.current?.focus(), 0);
      return () => window.clearTimeout(id);
    }
  }, [popover]);

  return (
    <PresentCommentPopover
      theme={theme}
      t={t}
      popover={popover}
      activeExistingComment={activeExistingComment}
      draftText={draftText}
      submitting={submitting}
      popoverError={popoverError}
      textareaRef={textareaRef}
      canUpdate={canUpdate}
      canDelete={canDelete}
      onChangeDraft={setDraftText}
      onClose={onClose}
      onStepPick={onStepPick}
      onSubmitNew={() => onSubmitNew(draftText)}
      onSubmitEdit={(comment) => onSubmitEdit(comment, draftText)}
      onToggleStatus={onToggleStatus}
      onDelete={onDelete}
      onSetEditing={(editing, initialBody) => {
        if (initialBody !== undefined) setDraftText(initialBody);
        onSetEditing(editing);
      }}
    />
  );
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
  const canAnnotate = !readOnly && Boolean(onAddComment);

  const [zoom, setZoom] = useState<"fit" | "actual">("fit");
  const [viewportPreset, setViewportPreset] = useState<ViewportPreset>("native");
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);
  const [presentTool, setPresentTool] = useState<"preview" | "comment">("preview");
  const [modHeld, setModHeld] = useState(false);
  const [spaceHeld, setSpaceHeld] = useState(false);
  const [showBackTop, setShowBackTop] = useState(false);
  const [popover, setPopover] = useState<PresentPopover | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [popoverError, setPopoverError] = useState<string | null>(null);
  const [anchorIndex, setAnchorIndex] = useState(0);
  const [visibleIndices, setVisibleIndices] = useState<ReadonlySet<number>>(() => new Set());

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const cardRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const frameRefs = useRef<Map<string, SlideFrameBridge>>(new Map());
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

  // Windowed viewport lazy-mounting: keep iframes mounted only for visible slides plus +/-2 neighbors.
  useEffect(() => {
    if (Platform?.OS !== "web" || typeof IntersectionObserver !== "function" || slides.length === 0) {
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
      if (Platform?.OS !== "web") return;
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
    if (Platform?.OS !== "web" || !onActiveArtboardChange || slides.length === 0) return;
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

  usePresentKeyboard({
    canAnnotate,
    lightboxOpen: lightboxIndex !== null,
    popoverOpen: popover !== null,
    presentTool,
    hasHostEscape: Boolean(registerStageEscape),
    spaceDragRef,
    onClosePopover: closePopover,
    onExitAnnotate: () => setPresentTool("preview"),
    onSetModHeld: setModHeld,
    onSetSpaceHeld: setSpaceHeld,
    onStepSlide: stepSlide,
  });

  const handleOpenLightbox = useCallback(
    (index: number) => {
      closePopover();
      setLightboxIndex(index);
    },
    [closePopover],
  );

  const handleSlidePick = useCallback(
    (payload: { artboardId: string; picked: Picked; anchorRect: ScreenBox; canExpand: boolean; canShrink: boolean }) => {
      clearSelectionInFrames(payload.artboardId);
      setPopoverError(null);
      setPopover({
        kind: "new",
        artboardId: payload.artboardId,
        picked: payload.picked,
        anchorRect: payload.anchorRect,
        canExpand: payload.canExpand,
        canShrink: payload.canShrink,
      });
    },
    [clearSelectionInFrames],
  );

  const handleSlidePin = useCallback(
    (payload: { artboardId: string; id: string; anchorRect: ScreenBox }) => {
      clearSelectionInFrames(payload.artboardId);
      setPopoverError(null);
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

  const submitNewComment = useCallback(
    async (rawText: string) => {
      if (!popover || popover.kind !== "new" || !onAddComment || submitting) return;
      const text = rawText.trim();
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
    },
    [closePopover, onAddComment, popover, submitting, t],
  );

  const submitEditComment = useCallback(
    async (comment: Comment, rawText: string) => {
      if (!onUpdateComment || submitting) return;
      const text = rawText.trim();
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
    [onUpdateComment, submitting, t],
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

  const goal = view.manifest?.overview?.goal ?? view.manifest?.overview?.summary ?? view.manifest?.description ?? "";
  const activeExistingComment =
    popover?.kind === "existing" ? view.comments.find((comment) => comment.id === popover.commentId) ?? null : null;
  const selectedPinId = popover?.kind === "existing" ? popover.commentId : null;

  const content = (
    <View style={{ width: "100%", paddingHorizontal: 24, paddingTop: 20, paddingBottom: 64, gap: 24 }}>
      <DesktopPresentHeader
        theme={theme}
        t={t}
        title={view.manifest?.title ?? view.slug}
        slideCount={slides.length}
        goal={goal}
        viewportPreset={viewportPreset}
        canAnnotate={canAnnotate}
        presentTool={presentTool}
        zoom={zoom}
        onSelectViewport={setViewportPreset}
        onSelectTool={(nextTool) => {
          setPresentTool(nextTool);
          if (nextTool === "preview") closePopover();
        }}
        onSelectZoom={setZoom}
      />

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
        slides.map((slide) => {
          const { artboard, index } = slide;
          const change = view.workflow ? pendingChangeOf(artboard.id, view.workflow.pendingChanges) : undefined;
          const card = (
            <PresentSlideCard
              theme={theme}
              t={t}
              slide={slide}
              totalSlides={slides.length}
              changeKind={change?.kind}
              openCommentCount={openByArtboard.get(artboard.id) ?? 0}
              mounted={isSlideMounted(index, artboard.id)}
              zoom={zoom}
              viewportOverride={viewportOverride}
              hideProtoNav={hideProtoNav}
              canAnnotate={canAnnotate}
              presentTool={presentTool}
              modHeld={modHeld}
              pins={pinsByArtboard.get(artboard.id) ?? EMPTY_PINS}
              selectedPinId={popover?.artboardId === artboard.id ? selectedPinId : null}
              linkTitles={linkTitles}
              registerFrame={registerFrame}
              onOpenLightbox={handleOpenLightbox}
              onAnnotateArtboard={onAnnotateArtboard}
              onPick={handleSlidePick}
              onPin={handleSlidePin}
              onInteractHold={setModHeld}
              onNavigate={handleSlideNavigate}
              onKey={handleSlideKey}
            />
          );
          if (Platform?.OS === "web" && typeof document !== "undefined") {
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

  const popoverOverlay = (
    <IsolatedPresentPopover
      theme={theme}
      t={t}
      popover={popover}
      activeExistingComment={activeExistingComment}
      submitting={submitting}
      popoverError={popoverError}
      canUpdate={Boolean(onUpdateComment)}
      canDelete={Boolean(onDeleteComment)}
      onClose={closePopover}
      onStepPick={handleStepPick}
      onSubmitNew={(text) => void submitNewComment(text)}
      onSubmitEdit={(comment, text) => void submitEditComment(comment, text)}
      onToggleStatus={(comment) => void toggleCommentStatus(comment)}
      onDelete={(comment) => void removeComment(comment)}
      onSetEditing={(editing) => {
        setPopover((previous) => (previous && previous.kind === "existing" ? { ...previous, editing } : previous));
      }}
    />
  );

  const lightboxNode =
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
    ) : null;

  if (Platform?.OS === "web" && typeof document !== "undefined") {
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
      <PresentStatusPill
        theme={theme}
        t={t}
        canAnnotate={canAnnotate}
        presentTool={presentTool}
        modHeld={modHeld}
        onExitAnnotate={() => {
          setPresentTool("preview");
          closePopover();
        }}
      />,
      showBackTop ? (
        <PresentBackToTopButton
          theme={theme}
          label={t("desktopPresentBackTop")}
          onPress={() => scrollRef.current?.scrollTo({ top: 0, behavior: "smooth" })}
        />
      ) : null,
      popoverOverlay,
      lightboxNode,
    );
  }

  return (
    <View
      style={{
        flex: 1,
        minHeight: 0,
        alignItems: "center",
        backgroundColor: colors.surface0,
        ...WEB_SCROLL_Y,
      }}
    >
      <View style={{ width: "100%", maxWidth: 1680 }}>{content}</View>
      {lightboxNode}
    </View>
  );
}
