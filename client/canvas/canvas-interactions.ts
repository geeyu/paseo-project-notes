import { effectiveDesignArchetype } from "../../shared/canvas/design";
import type { DesignView } from "../../shared/canvas/rpc";
import {
  type FromRuntime,
  fromRuntimeSchema,
  HOST_CAPS,
  type LinkTitle,
  RUNTIME_REV,
  type RuntimeCommand,
} from "../../shared/canvas/runtime-protocol";
import type { Board, CanvasDomHelpers, Translate } from "./canvas-dom";
import type { CanvasHistoryController } from "./canvas-history";
import type { CanvasMenuController } from "./canvas-menu";
import { MINIMAP_ICON_SVG, type CanvasMinimapController } from "./canvas-minimap";
import type { CanvasPopoverController } from "./canvas-popover";
import type { CanvasStoryController } from "./canvas-story";
import type { CanvasViewportController } from "./canvas-viewport";
import { INK_PALETTE, type PresentationInkController, type PresentationInkTool } from "./presentation-ink";

export type ActiveCanvasMode = "move" | "comment" | "preview";

export interface CanvasFloatingControls {
  tools: Array<[ActiveCanvasMode, HTMLButtonElement]>;
  zoomLabel: HTMLSpanElement;
  readableButton: HTMLButtonElement;
  overviewButton: HTMLButtonElement;
  guidesButton: HTMLButtonElement;
  grayscaleButton: HTMLButtonElement;
  storyButton: HTMLButtonElement;
  laserButton: HTMLButtonElement;
  penButton: HTMLButtonElement;
  minimapButton: HTMLButtonElement;
  status: HTMLSpanElement;
  dockInk: HTMLSpanElement;
  floatDock: HTMLDivElement;
  floatCamera: HTMLDivElement;
  floatInspect: HTMLDivElement;
  previewPill: HTMLDivElement;
  interactPill: HTMLDivElement;
  storyBar: HTMLDivElement;
}

export interface CanvasControlsActions {
  onSetMode(mode: ActiveCanvasMode): void;
  onZoomStep(delta: 1 | -1): void;
  onFit(): void;
  onReadableView(): void;
  onRestoreOverview(): void;
  onToggleGuides(): void;
  onToggleGrayscale(): void;
  onToggleStory(): void;
  onToggleInk(tool: PresentationInkTool): void;
  onOpenShortcuts(): void;
}

/** Builds the floating dock/camera/inspect capsules and overlay pills mounted inside the canvas viewport. */
export function createCanvasFloatingControls(
  dom: CanvasDomHelpers,
  t: Translate,
  actions: CanvasControlsActions,
): CanvasFloatingControls {
  const { el, button } = dom;
  const tools: Array<[ActiveCanvasMode, HTMLButtonElement]> = [
    ["move", button(`${t("edit")} (V)`, "edit", () => actions.onSetMode("move"), "dc-btn dc-mode-btn")],
    ["comment", button(`${t("toolComment")} (C)`, "comment", () => actions.onSetMode("comment"), "dc-btn dc-mode-btn")],
    ["preview", button(`${t("toolRun")} (P)`, "play", () => actions.onSetMode("preview"), "dc-btn dc-mode-btn")],
  ];
  const modeSeg = el("div", "dc-mode-seg");
  for (const [name, node] of tools) {
    node.dataset.tool = name;
    node.dataset.testid = `design-canvas-mode-${name}`;
    node.setAttribute("aria-pressed", "false");
    modeSeg.append(node);
  }
  const zoomOut = button(t("zoomOut"), "minus", () => actions.onZoomStep(-1), "dc-btn dc-icon");
  const zoomLabel = el("span", "dc-zoom", "100%");
  const zoomIn = button(t("zoomIn"), "plus", () => actions.onZoomStep(1), "dc-btn dc-icon");
  const fitButton = button(t("fit"), "fit", () => actions.onFit(), "dc-btn dc-icon");
  const readableButton = button(t("readable"), null, () => actions.onReadableView(), "dc-btn");
  const overviewButton = button(t("overview"), null, () => actions.onRestoreOverview(), "dc-btn");
  const guidesButton = button(t("guides"), "grid", () => actions.onToggleGuides(), "dc-btn dc-icon");
  const grayscaleButton = button(t("grayscale"), "contrast", () => actions.onToggleGrayscale(), "dc-btn dc-icon");
  grayscaleButton.dataset.testid = "design-canvas-grayscale";
  grayscaleButton.setAttribute("aria-pressed", "false");
  const storyButton = button(t("storyToggle"), "story", () => actions.onToggleStory(), "dc-btn");
  storyButton.dataset.testid = "design-canvas-story";
  storyButton.setAttribute("aria-pressed", "false");
  const laserButton = button(t("inkLaser"), "laser", () => actions.onToggleInk("laser"), "dc-btn dc-icon");
  laserButton.dataset.testid = "design-canvas-laser";
  laserButton.setAttribute("aria-pressed", "false");
  const penButton = button(t("inkPen"), "pen", () => actions.onToggleInk("pen"), "dc-btn dc-icon");
  penButton.dataset.testid = "design-canvas-pen";
  penButton.setAttribute("aria-pressed", "false");
  const shortcutsButton = button(`${t("shortcutsTitle")} (?)`, "help", () => actions.onOpenShortcuts(), "dc-btn dc-icon");
  const minimapButton = el("button", "dc-btn dc-icon");
  minimapButton.type = "button";
  minimapButton.innerHTML = MINIMAP_ICON_SVG;
  minimapButton.dataset.tip = t("minimapToggle");
  minimapButton.setAttribute("aria-label", t("minimapToggle"));
  minimapButton.dataset.testid = "design-canvas-minimap-toggle";
  const status = el("span", "dc-status");

  const dockInk = el("span", "dc-dock-ink");
  dockInk.hidden = true;
  const floatDock = el("div", "dc-float-capsule dc-float-dock");
  floatDock.dataset.testid = "design-canvas-dock";
  const floatCamera = el("div", "dc-float-capsule dc-float-camera");
  floatCamera.dataset.testid = "design-canvas-camera";
  const floatInspect = el("div", "dc-float-capsule dc-float-inspect");
  floatInspect.dataset.testid = "design-canvas-inspect";

  floatDock.append(modeSeg, el("span", "dc-sep"), storyButton, laserButton, penButton, dockInk);
  floatCamera.append(
    zoomOut, zoomLabel, zoomIn, el("span", "dc-sep"),
    fitButton, readableButton, overviewButton, el("span", "dc-sep"), minimapButton,
  );
  floatInspect.append(status, guidesButton, grayscaleButton, shortcutsButton);

  const previewPill = el("div", "dc-preview-pill", t("runPill"));
  const interactPill = el("div", "dc-interact-pill", t("interactPill"));
  const storyBar = el("div", "dc-story-bar");
  storyBar.hidden = true;

  return {
    tools, zoomLabel, readableButton, overviewButton, guidesButton, grayscaleButton,
    storyButton, laserButton, penButton, minimapButton, status, dockInk,
    floatDock, floatCamera, floatInspect, previewPill, interactPill, storyBar,
  };
}

export interface CanvasInteractionsDeps {
  win: Window & typeof globalThis;
  doc: Document;
  root: HTMLElement;
  dom: CanvasDomHelpers;
  t: Translate;
  boards: Map<string, Board>;
  controls: Pick<
    CanvasFloatingControls,
    "floatDock" | "floatCamera" | "floatInspect" | "minimapButton" | "laserButton" | "penButton" | "dockInk"
  > & Partial<Pick<CanvasFloatingControls, "tools">>;
  viewportCtrl: CanvasViewportController;
  minimapCtrl: CanvasMinimapController | null;
  storyCtrl: CanvasStoryController;
  popoverCtrl: CanvasPopoverController;
  menuCtrl: CanvasMenuController;
  history: CanvasHistoryController;
  ink: PresentationInkController;
  getDesign(): DesignView | null;
  isReadOnly(): boolean;
  getMode(): ActiveCanvasMode;
  setMode(next: ActiveCanvasMode): void;
  togglePreview(): void;
  getGuides(): boolean;
  setGuides(on: boolean): void;
  getGrayscale(): boolean;
  setGrayscale(on: boolean): void;
  getInteractHeld(): boolean;
  setInteractHeld(next: boolean, notifyFrames?: boolean): void;
  post(board: Board, message: RuntimeCommand): void;
  broadcast(message: RuntimeCommand): void;
  linkTitles(): LinkTitle[];
  sendTweaks(board?: Board): void;
  sendPins(): void;
  onBoardReady?(board: Board): void;
  onActiveArtboardChange?(artboardId: string): void;
  toast(message: string): void;
  onTopEscape?(): boolean;
  onEscape?(): void;
  onCommandPalette?(): void;
}

export interface CanvasInteractionsController {
  renderInkBar(): void;
  toggleInkTool(next: PresentationInkTool): void;
  destroy(): void;
}

/**
 * Binds all canvas mouse/wheel/pan/keyboard/shortcut, floating-capsule, presentation-ink,
 * and iframe runtime postMessage interactions with clean teardown on `destroy()`.
 */
export function bindCanvasInteractions(deps: CanvasInteractionsDeps): CanvasInteractionsController {
  const {
    win, doc, root, dom, t, boards, controls,
    viewportCtrl, minimapCtrl, storyCtrl, popoverCtrl, menuCtrl, history, ink,
  } = deps;
  const { floatDock, floatCamera, floatInspect, minimapButton, laserButton, penButton, dockInk } = controls;
  const floatCapsules = [floatDock, floatCamera, floatInspect] as const;
  const { el, button } = dom;

  let unmovableToastAt = 0;
  let hoverClearedAt = 0;
  let lastEditMode: "move" | "comment" = "comment";
  let lastNotifiedMode: ActiveCanvasMode | null = null;

  const hostEl = (root as { parentElement?: HTMLElement | null }).parentElement ?? null;

  function syncModeChrome(): void {
    const curMode = deps.getMode();
    const ro = deps.isReadOnly();
    if (curMode === "move" || curMode === "comment") lastEditMode = curMode;
    for (const [name, node] of controls.tools ?? []) {
      node.setAttribute("aria-pressed", String(name === curMode));
      if (name === "move" || name === "comment") {
        node.disabled = ro;
        if (node.style) node.style.display = ro ? "none" : "";
      }
    }
    if (curMode !== lastNotifiedMode) {
      lastNotifiedMode = curMode;
      const CustomEventCtor = (win as { CustomEvent?: typeof CustomEvent }).CustomEvent;
      if (hostEl && typeof hostEl.dispatchEvent === "function" && typeof CustomEventCtor === "function") {
        hostEl.dispatchEvent(new CustomEventCtor("dc:mode-change", { detail: { mode: curMode } }));
      }
    }
  }

  function applyHostMode(requested: unknown): void {
    if (deps.isReadOnly()) return;
    if (requested === "move" || requested === "comment" || requested === "preview") {
      deps.setMode(requested);
      syncModeChrome();
    }
  }

  const onHostSetMode = (event: Event) => {
    const detail = (event as CustomEvent<{ mode?: ActiveCanvasMode }>).detail;
    applyHostMode(detail?.mode);
  };
  root.addEventListener("dc:set-mode", onHostSetMode);
  if (hostEl && typeof hostEl.addEventListener === "function") {
    hostEl.addEventListener("dc:set-mode", onHostSetMode);
  }

  const MutationObserverCtor = (win as { MutationObserver?: typeof MutationObserver }).MutationObserver;
  let modeObserver: MutationObserver | null = null;
  if (typeof MutationObserverCtor === "function") {
    modeObserver = new MutationObserverCtor(() => syncModeChrome());
    try {
      modeObserver.observe(root, { attributes: true, attributeFilter: ["data-mode", "data-readonly"] });
    } catch {
      modeObserver = null;
    }
  }

  const initialDefaultMode = hostEl?.dataset?.defaultCanvasMode;
  if (initialDefaultMode) {
    applyHostMode(initialDefaultMode);
  } else {
    syncModeChrome();
  }

  // ---- Capsule pointer isolation & minimap toggle -----------------------------------------

  const stopCapsulePointer = (event: PointerEvent) => event.stopPropagation();
  for (const capsule of floatCapsules) capsule.addEventListener("pointerdown", stopCapsulePointer);

  const onMinimapClick = (event: MouseEvent) => {
    event.stopPropagation();
    if (!minimapCtrl) return;
    const nextOpen = minimapCtrl.toggle();
    minimapButton.classList.toggle("dc-on", nextOpen);
    minimapButton.setAttribute("aria-pressed", String(nextOpen));
  };
  minimapButton.addEventListener("click", onMinimapClick);

  // ---- Presentation ink toolbar interactions ----------------------------------------------

  function toggleInkTool(next: PresentationInkTool): void {
    ink.setTool(ink.getTool() === next ? "off" : next);
  }

  function renderInkBar(): void {
    const activeTool = ink.getTool();
    laserButton.classList.toggle("dc-on", activeTool === "laser");
    laserButton.setAttribute("aria-pressed", String(activeTool === "laser"));
    penButton.classList.toggle("dc-on", activeTool === "pen" || activeTool === "highlighter");
    penButton.setAttribute("aria-pressed", String(activeTool === "pen" || activeTool === "highlighter"));
    const showControls = activeTool !== "off" || ink.hasStrokes();
    dockInk.hidden = !showControls;
    dockInk.replaceChildren();
    if (!showControls) return;
    if (activeTool === "pen" || activeTool === "highlighter") {
      dockInk.append(
        button(t("inkHighlighter"), null, () => toggleInkTool("highlighter"), `dc-btn${activeTool === "highlighter" ? " dc-on" : ""}`),
      );
      for (const hex of INK_PALETTE) {
        const sw = el("button", `dc-ink-swatch${ink.getColor() === hex ? " dc-on" : ""}`);
        sw.type = "button";
        sw.style.backgroundColor = hex;
        sw.setAttribute("aria-label", t("inkColorLabel", { color: hex }));
        sw.addEventListener("click", () => ink.setColor(hex));
        dockInk.append(sw);
      }
    }
    if (ink.hasStrokes()) {
      dockInk.append(
        button(t("inkUndo"), "reopen", () => ink.undo(), "dc-btn dc-icon"),
        button(t("inkClear"), "trash", () => ink.clear(), "dc-btn dc-icon"),
      );
    }
    if (activeTool !== "off") {
      dockInk.append(button(t("inkDone"), "close", () => ink.setTool("off"), "dc-btn dc-icon"));
    }
  }

  // ---- Keyboard shortcuts -----------------------------------------------------------------

  function handleKey(key: string, meta: boolean, shift: boolean): boolean {
    if (meta && (key === "=" || key === "+")) viewportCtrl.zoomStep(1);
    else if (meta && key === "-") viewportCtrl.zoomStep(-1);
    else if (meta && key === "0") viewportCtrl.fit();
    else if (shift && (key === "G" || key === "g")) deps.setGuides(!deps.getGuides());
    else if (shift && (key === "M" || key === "m")) deps.setGrayscale(!deps.getGrayscale());
    else if (meta && (key === "z" || key === "Z")) { if (!deps.isReadOnly()) void (shift ? history.redo() : history.undo()); }
    else if (!meta && !shift && key.toLowerCase() === "v") { if (!deps.isReadOnly()) { deps.setMode("move"); syncModeChrome(); } }
    else if (!meta && !shift && key.toLowerCase() === "p") { if (!deps.isReadOnly()) { deps.togglePreview(); syncModeChrome(); } }
    else if (!meta && !shift && key.toLowerCase() === "s") storyCtrl.toggle();
    else if (!meta && !shift && key.toLowerCase() === "l") toggleInkTool("laser");
    else if (!meta && !shift && key.toLowerCase() === "d") toggleInkTool("pen");
    else if (!meta && shift && key.toLowerCase() === "c") {
      if (ink.getTool() !== "off" || ink.hasStrokes()) ink.clear();
    }
    else if (!meta && !shift && key.toLowerCase() === "c") {
      if (!deps.isReadOnly()) { deps.setMode("comment"); syncModeChrome(); }
    }
    else if (!meta && storyCtrl.isActive() && key === "ArrowRight") storyCtrl.step(1);
    else if (!meta && storyCtrl.isActive() && key === "ArrowLeft") storyCtrl.step(-1);
    else if (!meta && !shift && key === "0" && storyCtrl.isActive()) storyCtrl.fitOverview();
    else if (!meta && key === "?") menuCtrl.openShortcuts();
    else if (key === "Escape") {
      if (ink.getTool() !== "off") ink.setTool("off");
      else if (storyCtrl.isActive()) storyCtrl.toggle(false);
      else if (menuCtrl.isModalOpen()) menuCtrl.closeModal();
      else if (popoverCtrl.isOpen()) popoverCtrl.close();
      else if (!deps.isReadOnly() && deps.getMode() === "preview") { deps.setMode(lastEditMode); syncModeChrome(); }
      else return false;
    } else return false;
    return true;
  }

  // ---- Iframe runtime message dispatch ----------------------------------------------------

  function boardFor(source: unknown): Board | null {
    for (const board of boards.values()) if (board.frame && board.frame.contentWindow === source) return board;
    return null;
  }

  function handleRuntimeMessage(board: Board, message: FromRuntime): void {
    const design = deps.getDesign();
    switch (message.type) {
      case "hello":
        deps.post(board, { type: "welcome", rev: RUNTIME_REV, caps: [...HOST_CAPS] });
        break;
      case "ready": {
        board.ready = true;
        const ro = deps.isReadOnly();
        deps.post(board, { type: "host-options", metaAnnotate: !ro, hideProtoNav: effectiveDesignArchetype(design?.manifest) !== "ui" });
        deps.post(board, { type: "mode", mode: ro ? "preview" : deps.getMode() });
        if (!ro && deps.getInteractHeld()) deps.post(board, { type: "interact-hold", on: true });
        deps.post(board, { type: "guides", on: deps.getGuides() });
        deps.post(board, { type: "zoom", zoom: viewportCtrl.getView().zoom });
        deps.post(board, { type: "link-titles", entries: deps.linkTitles() });
        deps.sendTweaks(board);
        deps.sendPins();
        viewportCtrl.resizeBoard(board, message.height);
        deps.onBoardReady?.(board);
        break;
      }
      case "size":
        viewportCtrl.resizeBoard(board, message.height);
        break;
      case "pick":
        deps.onActiveArtboardChange?.(board.view.id);
        if (!deps.isReadOnly() && !board.editing) {
          popoverCtrl.open({
            kind: "new", boardId: board.view.id, picked: message.picked,
            viewport: message.viewport, canExpand: message.canExpand, canShrink: message.canShrink,
          });
        }
        break;
      case "pin":
        deps.onActiveArtboardChange?.(board.view.id);
        if (!deps.isReadOnly()) {
          popoverCtrl.open({ kind: "existing", id: message.id, boardId: board.view.id, viewport: message.viewport, editing: false });
        }
        break;
      case "wheel": {
        const screen = viewportCtrl.toScreen(board.view.id, { x: message.x, y: message.y, width: 0, height: 0 });
        if (screen) viewportCtrl.wheel(message.deltaX, message.deltaY, message.zoom, screen.x, screen.y);
        break;
      }
      case "pan":
        if (message.phase === "start") viewportCtrl.panFrom(board, message.x, message.y);
        else viewportCtrl.stopMiddlePanIfActive();
        break;
      case "key":
        if (message.meta && (message.key === "k" || message.key === "K")) {
          deps.onCommandPalette?.();
          break;
        }
        if (message.key === "Escape" && deps.onTopEscape?.()) {
          break;
        }
        if (!handleKey(message.key, message.meta, message.shift) && message.key === "Escape") {
          deps.onEscape?.();
        }
        break;
      case "moved":
        deps.onActiveArtboardChange?.(board.view.id);
        if (!deps.isReadOnly() && (deps.getMode() === "move" || deps.getMode() === "comment")) history.queueMove(board, message.dcId, message.before, message.after);
        break;
      case "text-edited":
        deps.onActiveArtboardChange?.(board.view.id);
        if (!deps.isReadOnly() && (deps.getMode() === "move" || deps.getMode() === "comment")) void history.textEdited(board, message.target, message.before, message.after);
        break;
      case "editing":
        if (message.on) deps.onActiveArtboardChange?.(board.view.id);
        if (deps.isReadOnly()) break;
        board.editing = message.on;
        if (message.on && popoverCtrl.isNew()) popoverCtrl.close(false);
        break;
      case "selection":
        if (message.node) deps.onActiveArtboardChange?.(board.view.id);
        break;
      case "uneditable": {
        deps.onActiveArtboardChange?.(board.view.id);
        if (deps.isReadOnly()) break;
        const now = Date.now();
        if (now - unmovableToastAt > 3000) deps.toast(t(message.reason === "svg" ? "notEditableSvg" : "notEditable"));
        unmovableToastAt = now;
        break;
      }
      case "interact-hold":
        if (deps.isReadOnly()) break;
        deps.setInteractHeld(message.on, false);
        for (const other of boards.values()) {
          if (other !== board) deps.post(other, { type: "interact-hold", on: message.on });
        }
        break;
      case "unmovable": {
        deps.onActiveArtboardChange?.(board.view.id);
        const now = Date.now();
        if (now - unmovableToastAt > 3000) deps.toast(t(message.reason === "unit" ? "notMovableUnit" : "notMovable"));
        unmovableToastAt = now;
        break;
      }
      case "navigate": {
        const target = message.file
          ? design?.artboards.find((artboard) => artboard.file === message.file)
          : design?.artboards.find((artboard) => artboard.id === message.artboard);
        if (target) {
          deps.onActiveArtboardChange?.(target.id);
          viewportCtrl.focusBoard(target.id);
        }
        else if (message.file) deps.toast(t("noSuchPage", { file: message.file }));
        else deps.toast(t("noSuchArtboard", { id: message.artboard ?? "" }));
        break;
      }
    }
  }

  // ---- DOM / Window event bindings --------------------------------------------------------

  const onMessage = (event: MessageEvent) => {
    const board = boardFor(event.source);
    if (!board) return;
    const parsed = fromRuntimeSchema.safeParse(event.data);
    if (parsed.success) handleRuntimeMessage(board, parsed.data);
  };

  const onRootPointerMove = (event: PointerEvent) => {
    if (deps.getInteractHeld() && !event.metaKey && !event.ctrlKey) deps.setInteractHeld(false);
    if (deps.getMode() !== "comment" && deps.getMode() !== "move") return;
    const now = Date.now();
    if (now - hoverClearedAt < 200) return;
    hoverClearedAt = now;
    deps.broadcast({ type: "clear-hover" });
  };

  const typing = (target: EventTarget | null): boolean =>
    target instanceof win.HTMLElement && !!target.closest("textarea, input, select, [contenteditable]");

  const onRootKeyDown = (event: KeyboardEvent) => {
    if (typing(event.target)) return;
    if (event.key === " " && !event.repeat) {
      viewportCtrl.setSpaceHeld(true);
      event.preventDefault();
      return;
    }
    if (event.key === "Escape") {
      if (deps.onTopEscape?.() || handleKey(event.key, event.metaKey || event.ctrlKey, event.shiftKey)) {
        event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation();
      }
      return;
    }
    if (handleKey(event.key, event.metaKey || event.ctrlKey, event.shiftKey)) event.preventDefault();
  };

  const onRootKeyUp = (event: KeyboardEvent) => {
    if (event.key === " ") viewportCtrl.setSpaceHeld(false);
  };

  const onWinKeyDown = (event: KeyboardEvent) => {
    if (!deps.isReadOnly() && !typing(event.target) && (event.key === "Meta" || event.key === "Control") && !event.repeat) deps.setInteractHeld(true);
  };

  const onWinKeyUp = (event: KeyboardEvent) => {
    if ((event.key === "Meta" || event.key === "Control") && !event.metaKey && !event.ctrlKey) deps.setInteractHeld(false);
  };

  const onWinBlur = () => {
    const focusedArtboard = doc.activeElement instanceof win.HTMLIFrameElement && root.contains(doc.activeElement);
    if (focusedArtboard) {
      for (const board of boards.values()) {
        if (board.frame === doc.activeElement) {
          deps.onActiveArtboardChange?.(board.view.id);
          break;
        }
      }
    } else {
      deps.setInteractHeld(false);
    }
    if (viewportCtrl.isSpaceHeld()) viewportCtrl.setSpaceHeld(false);
  };

  const onDocKeyDown = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || event.defaultPrevented || typing(event.target)) return;
    if (event.target instanceof win.Node && root.contains(event.target)) return;
    if (deps.onTopEscape?.() || handleKey("Escape", false, false)) {
      event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation();
    }
  };

  win.addEventListener("message", onMessage);
  root.addEventListener("pointermove", onRootPointerMove);
  root.addEventListener("keydown", onRootKeyDown);
  root.addEventListener("keyup", onRootKeyUp);
  doc.addEventListener("keydown", onDocKeyDown);
  win.addEventListener("keydown", onWinKeyDown);
  win.addEventListener("keyup", onWinKeyUp);
  win.addEventListener("blur", onWinBlur);

  return {
    renderInkBar,
    toggleInkTool,
    destroy() {
      modeObserver?.disconnect();
      root.removeEventListener("dc:set-mode", onHostSetMode);
      if (hostEl && typeof hostEl.removeEventListener === "function") {
        hostEl.removeEventListener("dc:set-mode", onHostSetMode);
      }
      for (const capsule of floatCapsules) capsule.removeEventListener("pointerdown", stopCapsulePointer);
      minimapButton.removeEventListener("click", onMinimapClick);
      win.removeEventListener("message", onMessage);
      root.removeEventListener("pointermove", onRootPointerMove);
      root.removeEventListener("keydown", onRootKeyDown);
      root.removeEventListener("keyup", onRootKeyUp);
      doc.removeEventListener("keydown", onDocKeyDown);
      win.removeEventListener("keydown", onWinKeyDown);
      win.removeEventListener("keyup", onWinKeyUp);
      win.removeEventListener("blur", onWinBlur);
    },
  };
}
