import type { Comment, CommentStatus } from "../../shared/canvas/design";
import type { RuntimeCommand } from "../../shared/canvas/runtime-protocol";
import type { Board, CanvasApi, CanvasDomHelpers, Popover, Translate } from "./canvas-dom";

export type FloatingPopoverPlacement = "bottom" | "top" | "right" | "left";

export interface FloatingPopoverRect {
  /** Left coordinate in viewport space (accepts either `x` or `left`). */
  x?: number;
  /** Top coordinate in viewport space (accepts either `y` or `top`). */
  y?: number;
  left?: number;
  top?: number;
  width: number;
  height: number;
}

export interface FloatingPopoverInput {
  anchor: FloatingPopoverRect;
  popoverSize: { width: number; height: number };
  viewport: { width: number; height: number };
  /** Minimum inset from every viewport edge. Defaults to 8. */
  margin?: number;
  /** Gap between anchor and popover along the placement axis. Defaults to 8. */
  gap?: number;
  /** Preferred placement relative to the anchor. Defaults to "bottom". */
  preferredPlacement?: FloatingPopoverPlacement;
}

export interface FloatingPopoverPosition {
  left: number;
  top: number;
  placement: FloatingPopoverPlacement;
  flipped: boolean;
  shifted: boolean;
  /** Effective maximum width guaranteed to stay inside the viewport safe area. */
  maxWidth: number;
  /** Effective maximum height guaranteed to stay inside the viewport safe area. */
  maxHeight: number;
}

const OPPOSITE_PLACEMENT: Record<FloatingPopoverPlacement, FloatingPopoverPlacement> = {
  bottom: "top",
  top: "bottom",
  right: "left",
  left: "right",
};

const CROSS_AXIS_PLACEMENTS: Record<
  FloatingPopoverPlacement,
  readonly [FloatingPopoverPlacement, FloatingPopoverPlacement]
> = {
  bottom: ["right", "left"],
  top: ["right", "left"],
  right: ["bottom", "top"],
  left: ["bottom", "top"],
};

/**
 * Pure zero-dependency floating popover positioning engine:
 * 1. Auto-flips to the opposite side (or cross axis when both primary sides overflow, e.g. 390px narrow viewports).
 * 2. Smoothly clamps both axes into the viewport safe area and reports bounded `maxWidth` / `maxHeight`
 *    so the popover is 100% inside the visible viewport and never clipped by any screen edge.
 */
export function computeFloatingPopoverPosition(input: FloatingPopoverInput): FloatingPopoverPosition {
  const margin = Math.max(0, typeof input.margin === "number" && Number.isFinite(input.margin) ? input.margin : 8);
  const gap = Math.max(0, typeof input.gap === "number" && Number.isFinite(input.gap) ? input.gap : 8);
  const preferred = input.preferredPlacement ?? "bottom";

  const vw = Math.max(0, Number.isFinite(input.viewport.width) ? input.viewport.width : 0);
  const vh = Math.max(0, Number.isFinite(input.viewport.height) ? input.viewport.height : 0);
  const safeLeft = Math.min(margin, Math.floor(vw / 2));
  const safeTop = Math.min(margin, Math.floor(vh / 2));
  const maxWidth = Math.max(0, Math.floor(vw - safeLeft * 2));
  const maxHeight = Math.max(0, Math.floor(vh - safeTop * 2));

  const rawW = Number.isFinite(input.popoverSize.width) ? Math.max(0, Math.ceil(input.popoverSize.width)) : 0;
  const rawH = Number.isFinite(input.popoverSize.height) ? Math.max(0, Math.ceil(input.popoverSize.height)) : 0;
  const effWidth = Math.min(rawW, maxWidth);
  const effHeight = Math.min(rawH, maxHeight);

  const rawAx = input.anchor.x ?? input.anchor.left ?? 0;
  const rawAy = input.anchor.y ?? input.anchor.top ?? 0;
  const ax = Number.isFinite(rawAx) ? rawAx : 0;
  const ay = Number.isFinite(rawAy) ? rawAy : 0;
  const aw = Math.max(0, Number.isFinite(input.anchor.width) ? input.anchor.width : 0);
  const ah = Math.max(0, Number.isFinite(input.anchor.height) ? input.anchor.height : 0);

  const spaceBySide: Record<FloatingPopoverPlacement, number> = {
    bottom: vh - safeTop - (ay + ah + gap),
    top: ay - gap - safeTop,
    right: vw - safeLeft - (ax + aw + gap),
    left: ax - gap - safeLeft,
  };

  const fits = (side: FloatingPopoverPlacement): boolean =>
    side === "bottom" || side === "top"
      ? spaceBySide[side] >= effHeight
      : spaceBySide[side] >= effWidth;

  const opposite = OPPOSITE_PLACEMENT[preferred];
  let placement: FloatingPopoverPlacement = preferred;

  if (!fits(preferred)) {
    if (fits(opposite)) {
      placement = opposite;
    } else {
      const [crossA, crossB] = CROSS_AXIS_PLACEMENTS[preferred];
      const fitA = fits(crossA);
      const fitB = fits(crossB);
      if (fitA && fitB) {
        placement = spaceBySide[crossB] > spaceBySide[crossA] ? crossB : crossA;
      } else if (fitA) {
        placement = crossA;
      } else if (fitB) {
        placement = crossB;
      } else if (spaceBySide[opposite] > spaceBySide[preferred]) {
        placement = opposite;
      }
    }
  }

  let rawLeft = ax;
  let rawTop = ay;
  if (placement === "bottom") {
    rawLeft = ax;
    rawTop = ay + ah + gap;
  } else if (placement === "top") {
    rawLeft = ax;
    rawTop = ay - gap - effHeight;
  } else if (placement === "right") {
    rawLeft = ax + aw + gap;
    rawTop = ay;
  } else {
    rawLeft = ax - gap - effWidth;
    rawTop = ay;
  }

  const minLeft = safeLeft;
  const maxLeft = Math.max(safeLeft, Math.floor(vw - safeLeft - effWidth));
  const minTop = safeTop;
  const maxTop = Math.max(safeTop, Math.floor(vh - safeTop - effHeight));

  const roundedRawLeft = Math.round(rawLeft);
  const roundedRawTop = Math.round(rawTop);
  const left = Math.min(Math.max(roundedRawLeft, minLeft), maxLeft);
  const top = Math.min(Math.max(roundedRawTop, minTop), maxTop);

  return {
    left,
    top,
    placement,
    flipped: placement !== preferred,
    shifted: left !== roundedRawLeft || top !== roundedRawTop,
    maxWidth,
    maxHeight,
  };
}

export interface CanvasPopoverDeps {
  viewport: HTMLElement;
  dom: CanvasDomHelpers;
  t: Translate;
  api: CanvasApi;
  boards: Map<string, Board>;
  getSlug(): string | null;
  getComments(): Comment[];
  setComments(next: Comment[]): void;
  viewportSize(): { width: number; height: number };
  toScreen(
    boardId: string,
    rect: { x: number; y: number; width: number; height: number },
  ): { x: number; y: number; width: number; height: number } | null;
  post(board: Board, message: RuntimeCommand): void;
  broadcast(message: RuntimeCommand): void;
  sendPins(): void;
  refreshComments(): void;
  fail(error: unknown): void;
}

export interface CanvasPopoverController {
  open(state: Popover): void;
  close(clearSelection?: boolean): void;
  position(): void;
  render(): void;
  isOpen(): boolean;
  isNew(): boolean;
  isEditing(): boolean;
  getSelectedId(): string | null;
  syncAfterCommentsChange(): void;
}

export function createCanvasPopover(deps: CanvasPopoverDeps): CanvasPopoverController {
  const { viewport, dom, t, api, boards } = deps;
  const { el, button } = dom;

  let popover: { state: Popover; node: HTMLDivElement } | null = null;
  let cachedSize: { width: number; height: number } | null = null;
  /** Unsent text of new comments, by artboard and element, so switching targets keeps the draft. */
  const commentDrafts = new Map<string, string>();
  let carryDraft: string | null = null;

  function formatPickedTarget(picked: {
    dcId?: string;
    tag: string;
    text: string;
    rect: { width: number; height: number };
  }): string {
    const clip = (value: string, max: number): string => {
      const flat = value.replace(/\s+/g, " ").trim();
      return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
    };
    if (picked.tag === "region") {
      const snippet = clip(picked.text, 20);
      return snippet ? `${t("commentRegion")} · ${snippet}` : t("commentRegion");
    }
    const snippet = clip(picked.text, 24);
    if (snippet) return snippet;
    return t("selectedArea");
  }

  function measureBox(): { width: number; height: number } {
    if (!popover) return { width: 320, height: 180 };
    const size = {
      width: popover.node.offsetWidth || 320,
      height: popover.node.offsetHeight || 180,
    };
    cachedSize = size;
    return size;
  }

  function close(clearSelection = true): void {
    if (!popover) return;
    popover.node.remove();
    popover = null;
    cachedSize = null;
    if (clearSelection) deps.broadcast({ type: "clear-selection" });
    deps.sendPins();
  }

  function position(): void {
    if (!popover) return;
    const screen = deps.toScreen(popover.state.boardId, popover.state.viewport);
    if (!screen) return;
    const viewportRect = deps.viewportSize();
    const boxSize = cachedSize ?? measureBox();
    const pos = computeFloatingPopoverPosition({
      anchor: screen,
      popoverSize: boxSize,
      viewport: viewportRect,
      margin: 8,
      gap: 8,
      preferredPlacement: "bottom",
    });
    popover.node.style.left = `${pos.left}px`;
    popover.node.style.top = `${pos.top}px`;
    popover.node.style.maxWidth = `${pos.maxWidth}px`;
    popover.node.style.maxHeight = `${pos.maxHeight}px`;
    popover.node.style.overflowY = "auto";
    popover.node.dataset.placement = pos.placement;
  }

  function composer(
    initial: string,
    submitLabel: string,
    onSubmit: (text: string) => Promise<void>,
    onCancel: () => void,
    options: { focus?: boolean; onInput?: (value: string) => void } = {},
  ): HTMLElement {
    const wrap = el("div");
    const area = el("textarea", "dc-textarea");
    area.value = initial;
    area.placeholder = t("commentPlaceholder");
    area.addEventListener("input", () => options.onInput?.(area.value));
    const row = el("div", "dc-row");
    const hint = el("span", "dc-hint", t("submitHint"));
    const cancel = button(t("cancel"), null, onCancel);
    const submit = button(submitLabel, null, () => void go(), "dc-btn dc-primary");
    async function go(): Promise<void> {
      const text = area.value.trim();
      if (!text || submit.disabled) return;
      submit.disabled = true;
      try {
        await onSubmit(text);
      } catch (error) {
        submit.disabled = false;
        deps.fail(error);
      }
    }
    area.addEventListener("keydown", (event) => {
      event.stopPropagation();
      if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        void go();
      } else if (event.key === "Escape") {
        event.preventDefault();
        onCancel();
      }
    });
    row.append(hint, cancel, submit);
    wrap.append(area, row);
    if (options.focus) setTimeout(() => area.focus(), 0);
    return wrap;
  }

  function stepPick(boardId: string, delta: 1 | -1): void {
    const board = boards.get(boardId);
    if (!board) return;
    const area = popover?.node.querySelector<HTMLTextAreaElement>(".dc-textarea");
    carryDraft = area?.value ?? null;
    deps.post(board, { type: "pick-step", delta });
  }

  function render(): void {
    if (!popover) return;
    const { state, node } = popover;
    node.innerHTML = "";
    if (state.kind === "new") {
      const head = el("div", "dc-popover-head");
      const targetText = formatPickedTarget(state.picked);
      const targetSpan = el("span", "dc-popover-target", targetText);
      targetSpan.title = state.picked.text.replace(/\s+/g, " ").trim() || targetText;
      const sizeSpan = el(
        "span",
        "dc-popover-size",
        `${Math.round(state.picked.rect.width)}×${Math.round(state.picked.rect.height)}`,
      );
      head.append(el("b", "", t("newComment")), targetSpan, sizeSpan);
      if (state.canExpand || state.canShrink) {
        const stepper = el("span", "dc-popover-step");
        const up = el("button", "dc-step-btn", "↑");
        up.type = "button";
        up.title = t("commentExpandTarget");
        up.setAttribute("aria-label", t("commentExpandTarget"));
        up.dataset.testid = "design-canvas-pick-expand";
        up.disabled = !state.canExpand;
        up.addEventListener("click", () => stepPick(state.boardId, 1));
        const down = el("button", "dc-step-btn", "↓");
        down.type = "button";
        down.title = t("commentShrinkTarget");
        down.setAttribute("aria-label", t("commentShrinkTarget"));
        down.dataset.testid = "design-canvas-pick-shrink";
        down.disabled = !state.canShrink;
        down.addEventListener("click", () => stepPick(state.boardId, -1));
        stepper.append(up, down);
        head.append(stepper);
      }
      const draftKey = `${state.boardId}:${state.picked.dcId ?? state.picked.path}`;
      const initialDraft = carryDraft !== null ? carryDraft : (commentDrafts.get(draftKey) ?? "");
      if (carryDraft !== null) {
        if (carryDraft) commentDrafts.set(draftKey, carryDraft);
        carryDraft = null;
      }
      node.append(
        head,
        composer(
          initialDraft,
          t("addComment"),
          async (text) => {
            const slug = deps.getSlug();
            if (!slug) return;
            const comment = await api.addComment(slug, text, { artboardId: state.boardId, ...state.picked });
            commentDrafts.delete(draftKey);
            deps.setComments([...deps.getComments(), comment]);
            close();
            deps.refreshComments();
          },
          close,
          {
            focus: true,
            onInput: (value) => {
              if (value) commentDrafts.set(draftKey, value);
              else commentDrafts.delete(draftKey);
            },
          },
        ),
      );
    } else {
      const comment = deps.getComments().find((candidate) => candidate.id === state.id);
      if (!comment) return;
      const head = el("div", "dc-popover-head");
      head.append(
        el("span", `dc-num ${comment.status}`, String(comment.number)),
        el("b", "", t(`status_${comment.status}`)),
      );
      head.append(el("span", "dc-spacer"), button(t("close"), "close", close, "dc-btn dc-icon"));
      node.append(head);
      const anchorText = formatPickedTarget(comment.anchor);
      const anchorChip = el("div", "dc-popover-anchor", anchorText);
      anchorChip.title = comment.anchor.text.replace(/\s+/g, " ").trim() || anchorText;
      node.append(anchorChip);
      if (state.editing) {
        node.append(
          composer(
            comment.body,
            t("save"),
            async (text) => {
              const slug = deps.getSlug();
              if (!slug) return;
              // An edited comment the agent already saw goes out again with the next batch.
              const patch = comment.status === "sent" ? { body: text, status: "pending" as const } : { body: text };
              const updated = await api.updateComment(slug, comment.id, patch);
              deps.setComments(deps.getComments().map((candidate) => (candidate.id === updated.id ? updated : candidate)));
              state.editing = false;
              deps.refreshComments();
            },
            () => {
              state.editing = false;
              render();
            },
            { focus: true },
          ),
        );
      } else {
        node.append(el("div", "dc-popover-body", comment.body));
        if (comment.resolution) node.append(el("div", "dc-resolution", `✓ ${comment.resolution}`));
        const row = el("div", "dc-row");
        const change = async (patch: { status: CommentStatus }) => {
          const slug = deps.getSlug();
          if (!slug) return;
          try {
            const updated = await api.updateComment(slug, comment.id, patch);
            deps.setComments(deps.getComments().map((candidate) => (candidate.id === updated.id ? updated : candidate)));
            deps.refreshComments();
          } catch (error) {
            deps.fail(error);
          }
        };
        row.append(
          button(
            t("delete"),
            "trash",
            () => {
              const slug = deps.getSlug();
              if (!slug) return;
              api.deleteComment(slug, comment.id).then(() => {
                deps.setComments(deps.getComments().filter((candidate) => candidate.id !== comment.id));
                close();
                deps.refreshComments();
              }, deps.fail);
            },
            "dc-btn dc-icon",
          ),
          el("span", "dc-spacer"),
        );
        if (comment.status !== "resolved") {
          row.append(
            button(t("edit"), "edit", () => {
              state.editing = true;
              render();
            }),
            button(t("resolve"), "check", () => void change({ status: "resolved" })),
          );
        } else {
          row.append(button(t("reopen"), "reopen", () => void change({ status: "pending" })));
        }
        node.append(row);
      }
    }
    measureBox();
    position();
  }

  function open(state: Popover): void {
    popover?.node.remove();
    cachedSize = null;
    popover = { state, node: el("div", "dc-popover") };
    popover.node.dataset.testid = "design-canvas-popover";
    popover.node.addEventListener("pointerdown", (event) => event.stopPropagation());
    popover.node.addEventListener("wheel", (event) => event.stopPropagation());
    viewport.append(popover.node);
    render();
    deps.sendPins();
  }

  return {
    open,
    close,
    position,
    render,
    isOpen: () => popover !== null,
    isNew: () => popover?.state.kind === "new",
    isEditing: () => popover?.state.kind === "new" || (popover?.state.kind === "existing" && popover.state.editing),
    getSelectedId: () => (popover?.state.kind === "existing" ? popover.state.id : null),
    syncAfterCommentsChange() {
      if (
        popover?.state.kind === "existing" &&
        !deps.getComments().some((comment) => popover?.state.kind === "existing" && comment.id === popover.state.id)
      ) {
        close();
      } else if (popover?.state.kind === "existing") {
        render();
      }
    },
  };
}
