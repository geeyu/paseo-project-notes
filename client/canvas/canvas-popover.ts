import type { Comment, CommentStatus } from "../../shared/canvas/design";
import type { RuntimeCommand } from "../../shared/canvas/runtime-protocol";
import type { Board, CanvasApi, CanvasDomHelpers, Popover, Translate } from "./canvas-dom";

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
  renderSide(): void;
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
      const snippet = clip(picked.text, 18);
      return snippet ? `${t("commentRegion")} · ${snippet}` : t("commentRegion");
    }
    if (picked.dcId) return picked.dcId;
    const snippet = clip(picked.text, 22);
    return snippet ? `<${picked.tag}> ${snippet}` : `<${picked.tag}>`;
  }

  function close(clearSelection = true): void {
    if (!popover) return;
    popover.node.remove();
    popover = null;
    if (clearSelection) deps.broadcast({ type: "clear-selection" });
    deps.sendPins();
    deps.renderSide();
  }

  function position(): void {
    if (!popover) return;
    const screen = deps.toScreen(popover.state.boardId, popover.state.viewport);
    if (!screen) return;
    const { width, height } = deps.viewportSize();
    const boxWidth = 320;
    const boxHeight = popover.node.offsetHeight || 160;
    const left = Math.min(Math.max(8, screen.x), Math.max(8, width - boxWidth - 8));
    let top = screen.y + screen.height + 8;
    if (top + boxHeight > height - 8) top = Math.max(8, screen.y - boxHeight - 8);
    popover.node.style.left = `${left}px`;
    popover.node.style.top = `${top}px`;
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
      targetSpan.title = state.picked.dcId || state.picked.text || state.picked.path;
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
      const anchorChip = el("div", "dc-popover-anchor", formatPickedTarget(comment.anchor));
      anchorChip.title = comment.anchor.dcId || comment.anchor.text || comment.anchor.path;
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
    position();
  }

  function open(state: Popover): void {
    popover?.node.remove();
    popover = { state, node: el("div", "dc-popover") };
    popover.node.dataset.testid = "design-canvas-popover";
    popover.node.addEventListener("pointerdown", (event) => event.stopPropagation());
    popover.node.addEventListener("wheel", (event) => event.stopPropagation());
    viewport.append(popover.node);
    render();
    deps.sendPins();
    deps.renderSide();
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
