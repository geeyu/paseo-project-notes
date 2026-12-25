import { type Comment, type CommentStatus, effectiveDesignArchetype, isOpen } from "../../shared/canvas/design";
import { commentsPrompt } from "../../shared/canvas/prompts";
import type { ArtboardView, DesignView } from "../../shared/canvas/rpc";
import {
  type CanvasMode,
  type FromRuntime,
  fromRuntimeSchema,
  HOST_CAPS,
  type LinkTitle,
  type Pin,
  PROTOCOL_MARK,
  RUNTIME_REV,
  type RuntimeCommand,
  type Selection,
} from "../../shared/canvas/runtime-protocol";
import { COMPARE_OPACITIES } from "../../shared/canvas/view";
import {
  createCanvasDom,
  type AgentStatus,
  type Board,
  type CanvasApi,
  type CanvasHandle,
  type CanvasOptions,
  type DesignList,
  type Translate,
} from "./canvas-dom";
import { createFeedController } from "./canvas-feeds";
import { createCanvasHistory } from "./canvas-history";
import { createCanvasMenu } from "./canvas-menu";
import { createCanvasMinimap, MINIMAP_ICON_SVG, type CanvasMinimapController } from "./canvas-minimap";
import { createCanvasPopover } from "./canvas-popover";
import { createCanvasStory } from "./canvas-story";
import { createTweaksController } from "./canvas-tweaks";
import { createCanvasViewport } from "./canvas-viewport";
import { createDeliverController } from "./deliver-panel";
import { icon } from "./icons";
import { DEFAULT_PAGE_HEIGHT, MAX_PAGE_HEIGHT } from "./layout";
import { createPresentationInk, INK_PALETTE, type PresentationInkTool } from "./presentation-ink";
import { buildSrcdoc } from "./runtime";
import { applyTheme, CANVAS_CSS } from "./styles";
import { describeError } from "./types";

export type { AgentStatus, CanvasApi, CanvasHandle, CanvasOptions, DesignList, Translate };

function isDarkColor(color: string | undefined): boolean {
  if (!color) return false;
  const hex = color.trim().replace(/^#/, "");
  const full = hex.length === 3 ? hex.split("").map((c) => c + c).join("") : hex;
  if (!/^[0-9a-f]{6}$/i.test(full)) return false;
  const r = parseInt(full.slice(0, 2), 16);
  const g = parseInt(full.slice(2, 4), 16);
  const b = parseInt(full.slice(4, 6), 16);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b < 128;
}

export function mountCanvas(options: CanvasOptions): CanvasHandle {
  const { host, t, api } = options;
  const sendDisabledReason = options.sendDisabledReason ?? null;
  const doc = host.ownerDocument;
  const win = doc.defaultView;
  if (!win) throw new Error("The canvas needs a window");
  const dom = createCanvasDom(doc);
  let darkTheme = isDarkColor(options.theme.surface0);
  const { el, button } = dom;

  // ---- Structure ---------------------------------------------------------------------------

  const root = el("div", "dc-root");
  root.tabIndex = 0;
  root.dataset.testid = "design-canvas";
  const style = el("style");
  style.textContent = CANVAS_CSS;
  root.append(style);
  applyTheme(root, options.theme, options.fontSizes);

  const toolbar = el("div", "dc-toolbar");
  const picker = el("button", "dc-picker");
  picker.type = "button";
  picker.setAttribute("aria-haspopup", "menu");
  picker.setAttribute("aria-label", t("designPicker"));
  picker.dataset.testid = "design-canvas-picker";
  const pickerLabel = el("span", "dc-picker-label");
  picker.append(pickerLabel);
  picker.insertAdjacentHTML("beforeend", icon("chevron"));
  picker.addEventListener("click", (event) => {
    event.stopPropagation();
    menuCtrl.toggle();
  });

  const tools: Array<[CanvasMode, HTMLButtonElement]> = [
    ["comment", button(t("toolComment"), "comment", () => setMode("comment"), "dc-btn dc-mode-btn")],
    ["preview", button(`${t("toolRun")} (P)`, "play", () => setMode("preview"), "dc-btn dc-mode-btn")],
  ];
  const modeSeg = el("div", "dc-mode-seg");
  for (const [name, node] of tools) {
    node.dataset.tool = name;
    modeSeg.append(node);
  }
  const gestureHint = el("span", "dc-gesture-hint", t("canvasGestureHint"));
  const zoomOut = button(t("zoomOut"), "minus", () => viewportCtrl.zoomStep(-1), "dc-btn dc-icon");
  const zoomLabel = el("span", "dc-zoom", "100%");
  const zoomIn = button(t("zoomIn"), "plus", () => viewportCtrl.zoomStep(1), "dc-btn dc-icon");
  const fitButton = button(t("fit"), "fit", () => viewportCtrl.fit(), "dc-btn dc-icon");
  const readableButton = button(t("readable"), null, () => viewportCtrl.readableView(selection?.boardId), "dc-btn");
  const overviewButton = button(t("overview"), null, () => viewportCtrl.restoreOverview(), "dc-btn");
  const guidesButton = button(t("guides"), "grid", () => setGuides(!guides), "dc-btn dc-icon");
  const grayscaleButton = button(t("grayscale"), "contrast", () => setGrayscale(!grayscale), "dc-btn dc-icon");
  grayscaleButton.dataset.testid = "design-canvas-grayscale";
  grayscaleButton.setAttribute("aria-pressed", "false");
  const storyButton = button(t("storyToggle"), "story", () => storyCtrl.toggle(), "dc-btn");
  storyButton.dataset.testid = "design-canvas-story";
  storyButton.setAttribute("aria-pressed", "false");
  const laserButton = button(t("inkLaser"), "laser", () => toggleInkTool("laser"), "dc-btn dc-icon");
  laserButton.dataset.testid = "design-canvas-laser";
  laserButton.setAttribute("aria-pressed", "false");
  const penButton = button(t("inkPen"), "pen", () => toggleInkTool("pen"), "dc-btn dc-icon");
  penButton.dataset.testid = "design-canvas-pen";
  penButton.setAttribute("aria-pressed", "false");
  const shortcutsButton = button(`${t("shortcutsTitle")} (?)`, "help", () => menuCtrl.openShortcuts(), "dc-btn dc-icon");
  const minimapButton = el("button", "dc-btn dc-icon");
  minimapButton.type = "button";
  minimapButton.innerHTML = MINIMAP_ICON_SVG;
  minimapButton.dataset.tip = t("minimapToggle");
  minimapButton.setAttribute("aria-label", t("minimapToggle"));
  minimapButton.dataset.testid = "design-canvas-minimap-toggle";
  const deliverButton = button(t("deliver"), "send", () => deliver.toggle(), "dc-btn dc-icon");
  deliverButton.dataset.testid = "design-canvas-deliver";
  const status = el("span", "dc-status");
  const panelButton = button(t("panel"), "sliders", () => togglePanel(), "dc-btn dc-icon");
  panelButton.dataset.testid = "design-canvas-panel";

  const dockInk = el("span", "dc-dock-ink");
  dockInk.hidden = true;
  const floatDock = el("div", "dc-float-capsule dc-float-dock");
  floatDock.dataset.testid = "design-canvas-dock";
  const floatCamera = el("div", "dc-float-capsule dc-float-camera");
  floatCamera.dataset.testid = "design-canvas-camera";
  const floatInspect = el("div", "dc-float-capsule dc-float-inspect");
  floatInspect.dataset.testid = "design-canvas-inspect";
  const stopCapsulePointer = (event: PointerEvent) => event.stopPropagation();
  floatDock.addEventListener("pointerdown", stopCapsulePointer);
  floatCamera.addEventListener("pointerdown", stopCapsulePointer);
  floatInspect.addEventListener("pointerdown", stopCapsulePointer);

  if (options.embeddedWorkspace) {
    toolbar.hidden = true;
    floatDock.append(modeSeg, el("span", "dc-sep"), storyButton, laserButton, penButton, dockInk);
    floatCamera.append(
      zoomOut,
      zoomLabel,
      zoomIn,
      el("span", "dc-sep"),
      fitButton,
      readableButton,
      overviewButton,
      el("span", "dc-sep"),
      minimapButton,
    );
    floatInspect.append(status, guidesButton, grayscaleButton, shortcutsButton);
  } else {
    if (!options.embedded) toolbar.append(picker, el("span", "dc-sep"));
    toolbar.append(
      modeSeg,
      el("span", "dc-sep"),
      storyButton,
      laserButton,
      penButton,
      el("span", "dc-sep"),
      zoomOut,
      zoomLabel,
      zoomIn,
      fitButton,
      readableButton,
      overviewButton,
      minimapButton,
      guidesButton,
      grayscaleButton,
      deliverButton,
      el("span", "dc-spacer"),
      gestureHint,
      status,
      panelButton,
      shortcutsButton,
    );
  }

  const body = el("div", "dc-body");
  const viewport = el("div", "dc-viewport");
  const world = el("div", "dc-world");
  const edgesSvg = doc.createElementNS("http://www.w3.org/2000/svg", "svg");
  edgesSvg.setAttribute("class", "dc-edges");
  world.append(edgesSvg);
  const previewPill = el("div", "dc-preview-pill", t("runPill"));
  const interactPill = el("div", "dc-interact-pill", t("interactPill"));
  const storyBar = el("div", "dc-story-bar");
  storyBar.hidden = true;
  const inkBar = el("div", "dc-ink-bar");
  inkBar.hidden = true;
  viewport.append(
    world,
    previewPill,
    interactPill,
    storyBar,
    inkBar,
    ...(options.embeddedWorkspace ? [floatDock, floatCamera, floatInspect] : []),
  );

  const side = el("div", "dc-side");
  const sideHead = el("div", "dc-side-head");
  const sideTitle = el("span", "dc-side-head-title", t("streamTitle"));
  const streamCount = el("span", "dc-badge");
  streamCount.hidden = true;
  const resolvedToggle = el("label", "dc-check");
  const resolvedBox = el("input");
  resolvedBox.type = "checkbox";
  resolvedToggle.append(resolvedBox, doc.createTextNode(t("showResolved")));
  const structureButton = button(t("structure"), "layers", () => toggleStructure());
  structureButton.dataset.testid = "design-canvas-structure";
  const sideClose = button(t("close"), "close", () => closeSide(), "dc-btn dc-icon");
  sideHead.append(sideTitle, streamCount, el("span", "dc-spacer"), resolvedToggle, structureButton, sideClose);

  const stream = el("div", "dc-stream");
  const streamFeed = el("div", "dc-stream-feed");
  const tweaksSection = el("div", "dc-stream-section");
  tweaksSection.dataset.testid = "design-canvas-tweaks";
  const tweaksTitle = el("div", "dc-side-section", t("sectionTweaks"));
  const tweakList = el("div", "dc-tweaks");
  const tweakFoot = el("div", "dc-tweak-foot");
  const tweakActions = el("div", "dc-row dc-tweak-actions");
  const resetButton = button(t("resetTweaks"), "reopen", () => void tweaks.reset());
  const applyButton = button(t("applyTweaks"), "check", () => void tweaks.apply());
  tweakActions.append(resetButton, applyButton);
  const suggestButton = button(t("suggestTweaks"), "sparkles", () => void tweaks.suggest(), "dc-btn dc-primary");
  const tweakHint = el("span", "dc-hint");
  tweakFoot.append(tweakActions, suggestButton, tweakHint);
  tweaksSection.append(tweaksTitle, tweakList, tweakFoot);

  const structureSection = el("div", "dc-stream-section dc-structure");
  structureSection.hidden = true;
  structureSection.dataset.testid = "design-canvas-properties";
  const tree = el("div", "dc-tree");
  const props = el("div", "dc-props");
  props.hidden = true;
  structureSection.append(tree, props);
  stream.append(streamFeed, tweaksSection, structureSection);

  const sideFoot = el("div", "dc-side-foot");
  const sendButton = button("", "send", () => requestSend(), "dc-btn dc-primary");
  sendButton.dataset.testid = "design-canvas-send";
  const sendLabel = el("span");
  sendButton.append(sendLabel);
  const sendHint = el("span", "dc-hint");
  sideFoot.append(sendButton, sendHint);
  side.append(sideHead, stream, sideFoot);
  body.append(viewport, side);
  root.append(toolbar, body);
  if (options.embeddedWorkspace) {
    root.classList.add("dc-embedded-workspace");
    side.hidden = true;
  }
  host.append(root);

  // ---- State -------------------------------------------------------------------------------

  let destroyed = false;
  let list: DesignList | null = null;
  let slug: string | null = options.initialSlug;
  let design: DesignView | null = null;
  let comments: Comment[] = [];
  const boards = new Map<string, Board>();
  let mode: CanvasMode = "comment";
  let unmovableToastAt = 0;
  let guides = false;
  let grayscale = false;
  let showResolved = false;
  let structureOpen = false;
  let queuedSend = false;
  let updateNotice: { version: string; items: Array<{ number: number; resolution: string }> } | null = null;
  let selection: { boardId: string; node: Selection } | null = null;
  const folded = new Set<string>();
  let agentStatus: AgentStatus = null;
  let sending = false;
  let expectingNew: Set<string> | null = null;
  let interactHeld = false;
  let banner: HTMLDivElement | null = null;
  let toastTimer: ReturnType<typeof setTimeout> | null = null;
  let syncRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingSyncDesign: DesignView | null = null;

  // ---- Core helpers ------------------------------------------------------------------------

  function toast(message: string): void {
    root.querySelector(".dc-toast")?.remove();
    const node = el("div", "dc-toast", message);
    root.append(node);
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => node.remove(), 3500);
  }

  function fail(error: unknown): void {
    toast(t("error", { error: describeError(error) }));
  }

  function post(board: Board, message: RuntimeCommand): void {
    board.frame?.contentWindow?.postMessage({ mark: PROTOCOL_MARK, ...message }, "*");
  }

  function broadcast(message: RuntimeCommand): void {
    for (const board of boards.values()) if (board.ready) post(board, message);
  }

  function pending(): Comment[] {
    return comments.filter((comment) => comment.status === "pending");
  }

  // ---- Sub-controllers ---------------------------------------------------------------------

  let minimapCtrl: CanvasMinimapController | null = null;

  const viewportCtrl = createCanvasViewport({
    win,
    root,
    viewport,
    world,
    zoomLabel,
    readableButton,
    overviewButton,
    boards,
    api,
    t,
    isDestroyed: () => destroyed,
    getSlug: () => slug,
    getDesign: () => design,
    getMode: () => mode,
    broadcast,
    hasOpenPopover: () => popoverCtrl.isOpen(),
    closePopover: () => popoverCtrl.close(),
    positionPopover: () => popoverCtrl.position(),
    onViewChange() {
      minimapCtrl?.render();
    },
    onAfterLayout() {
      storyCtrl.renderEdges();
      if (storyCtrl.isActive()) storyCtrl.renderBar();
      minimapCtrl?.render();
    },
    recordArtboardMove: (boardId, before, after) => history.recordArtboardMove(boardId, before, after),
    toast,
  });

  minimapCtrl = createCanvasMinimap({
    doc,
    boards,
    getView: () => viewportCtrl.getView(),
    viewportSize: () => viewportCtrl.viewportSize(),
    setView: (next, byUser) => viewportCtrl.setView(next, byUser),
    ariaLabel: t("minimapToggle"),
  });
  minimapCtrl.setOpen(Boolean(options.embeddedWorkspace));
  minimapButton.classList.toggle("dc-on", minimapCtrl.isOpen());
  minimapButton.setAttribute("aria-pressed", String(minimapCtrl.isOpen()));
  minimapButton.addEventListener("click", (event) => {
    event.stopPropagation();
    if (!minimapCtrl) return;
    const nextOpen = minimapCtrl.toggle();
    minimapButton.classList.toggle("dc-on", nextOpen);
    minimapButton.setAttribute("aria-pressed", String(nextOpen));
  });
  viewport.append(minimapCtrl.element);

  const storyCtrl = createCanvasStory({
    doc,
    dom,
    t,
    edgesSvg,
    storyBar,
    storyButton,
    boards,
    darkTheme,
    getDesign: () => design,
    viewportSize: () => viewportCtrl.viewportSize(),
    contentBounds: () => viewportCtrl.contentBounds(),
    boardCameraFor: (boardId) => viewportCtrl.boardCameraFor(boardId),
    animateView: (target, durationMs) => viewportCtrl.animateView(target, durationMs),
    focusBoard: (boardId) => viewportCtrl.focusBoard(boardId),
  });

  const popoverCtrl = createCanvasPopover({
    viewport,
    dom,
    t,
    api,
    boards,
    getSlug: () => slug,
    getComments: () => comments,
    setComments(next) {
      comments = next;
    },
    viewportSize: () => viewportCtrl.viewportSize(),
    toScreen: (boardId, rect) => viewportCtrl.toScreen(boardId, rect),
    post,
    broadcast,
    sendPins,
    renderSide,
    refreshComments,
    fail,
  });

  const menuCtrl = createCanvasMenu({
    doc,
    win,
    root,
    viewport,
    picker,
    pickerLabel,
    dom,
    t,
    api,
    sendDisabledReason,
    isDestroyed: () => destroyed,
    getSlug: () => slug,
    getList: () => list,
    setList(next) {
      list = next;
    },
    setExpectingNew(known) {
      expectingNew = known;
    },
    closeDeliver: (restoreFocus) => deliver.close(restoreFocus),
    renderDeliver: () => deliver.render(),
    clearDeliverAsking: () => deliver.clearAsking(),
    selectDesign,
    loadList,
    toast,
    fail,
  });

  const deliver = createDeliverController({
    doc,
    root,
    deliverButton,
    dom,
    t,
    api,
    isDestroyed: () => destroyed,
    getSlug: () => slug,
    getDesign: () => design,
    getList: () => list,
    pendingCount: () => pending().length,
    titleOf: menuCtrl.titleOf,
    toast,
    closeMenu: menuCtrl.close,
    exportFromMenu: menuCtrl.exportFromMenu,
    importFromFile: menuCtrl.importFromFile,
    renameDesignTo: menuCtrl.renameDesignTo,
    deleteDesignAction: menuCtrl.deleteDesignAction,
  });

  const history = createCanvasHistory({
    api,
    t,
    boards,
    getSlug: () => slug,
    post,
    toast,
    loadDesign,
    setBoardPosition: viewportCtrl.setBoardPosition,
    isDestroyed: () => destroyed,
  });

  const tweaks = createTweaksController({
    doc,
    dom,
    t,
    api,
    boards,
    side,
    tweaksTitle,
    tweakList,
    tweakActions,
    resetButton,
    applyButton,
    suggestButton,
    tweakHint,
    getSlug: () => slug,
    getDesign: () => design,
    getAgentStatus: () => agentStatus,
    post,
    broadcast,
    toast,
    fail,
  });

  const feeds = createFeedController({
    doc,
    api,
    pollMs: options.pollMs ?? 1500,
    isDestroyed: () => destroyed,
    getSlug: () => slug,
    getDesign: () => design,
    isBusy: () => popoverCtrl.isEditing() || [...boards.values()].some((board) => board.editing),
    loadList,
    loadDesign,
  });

  // ---- Presentation Ink --------------------------------------------------------------------

  const ink = createPresentationInk(viewport, doc, {
    onChange() {
      renderInkBar();
    },
  });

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
    if (options.embeddedWorkspace) {
      inkBar.hidden = true;
      inkBar.replaceChildren();
      dockInk.hidden = !showControls;
      dockInk.replaceChildren();
      if (!showControls) return;
      if (activeTool === "pen" || activeTool === "highlighter") {
        dockInk.append(
          button(
            t("inkHighlighter"),
            null,
            () => toggleInkTool("highlighter"),
            `dc-btn${activeTool === "highlighter" ? " dc-on" : ""}`,
          ),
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
      return;
    }
    inkBar.hidden = !showControls;
    inkBar.replaceChildren();
    if (inkBar.hidden) return;
    inkBar.append(
      button(t("inkLaser"), "laser", () => toggleInkTool("laser"), `dc-btn${activeTool === "laser" ? " dc-on" : ""}`),
      button(t("inkPen"), "pen", () => toggleInkTool("pen"), `dc-btn${activeTool === "pen" ? " dc-on" : ""}`),
      button(
        t("inkHighlighter"),
        null,
        () => toggleInkTool("highlighter"),
        `dc-btn${activeTool === "highlighter" ? " dc-on" : ""}`,
      ),
    );
    if (activeTool === "pen" || activeTool === "highlighter") {
      inkBar.append(el("span", "dc-sep"));
      for (const hex of INK_PALETTE) {
        const sw = el("button", `dc-ink-swatch${ink.getColor() === hex ? " dc-on" : ""}`);
        sw.type = "button";
        sw.style.backgroundColor = hex;
        sw.setAttribute("aria-label", t("inkColorLabel", { color: hex }));
        sw.addEventListener("click", () => ink.setColor(hex));
        inkBar.append(sw);
      }
    }
    if (ink.hasStrokes()) {
      inkBar.append(
        el("span", "dc-sep"),
        button(t("inkUndo"), "reopen", () => ink.undo(), "dc-btn"),
        button(t("inkClear"), "trash", () => ink.clear(), "dc-btn"),
      );
    }
    if (activeTool !== "off") {
      inkBar.append(el("span", "dc-sep"), button(t("inkDone"), "close", () => ink.setTool("off"), "dc-btn"));
    }
  }

  // ---- Boards ------------------------------------------------------------------------------

  function compareImage(artboard: ArtboardView): ArtboardView | null {
    if (artboard.kind === "image") return null;
    return design?.artboards.find((candidate) => candidate.kind === "image" && candidate.pairWith === artboard.id) ?? null;
  }

  function refreshCompare(board: Board): void {
    const src = compareImage(board.view)?.image ?? null;
    if (src !== board.compareSource) {
      board.compareSource = src;
      board.compare = 0;
    }
    if (!src) {
      board.overlay?.remove();
      board.overlay = null;
      return;
    }
    let overlay = board.overlay;
    if (!overlay) {
      overlay = el("img", "dc-board-compare-layer");
      overlay.alt = "";
      overlay.draggable = false;
      overlay.dataset.testid = "compare-overlay";
      board.overlay = overlay;
      board.wrap.append(overlay);
    }
    if (overlay.getAttribute("src") !== src) overlay.src = src;
    overlay.hidden = board.compare === 0;
    overlay.style.opacity = String(COMPARE_OPACITIES[board.compare] ?? 0);
  }

  function boardLabel(board: Board): void {
    const { view: artboard } = board;
    board.label.innerHTML = "";
    const size = artboard.height ? `${artboard.width} × ${artboard.height}` : `${artboard.width}`;
    board.badge = el("span", "dc-count");
    const shown = tweaks.getShown();
    const n = shown && board.tweakCounts ? board.tweakCounts[shown] ?? 0 : 0;
    board.badge.textContent = String(n);
    board.badge.classList.toggle("dc-on", n > 0);
    board.label.append(el("b", "", artboard.title), board.badge, el("span", "", size));
    if (artboard.group) board.label.append(el("span", "", artboard.group));
    if (artboard.note) board.label.append(el("span", "dc-board-note", artboard.note));
    if (!compareImage(artboard)) return;
    const step = board.compare;
    const toggle = el("button", "dc-board-compare-toggle");
    toggle.type = "button";
    toggle.dataset.testid = "compare-toggle";
    toggle.classList.toggle("dc-on", step > 0);
    toggle.innerHTML = icon("layers");
    toggle.append(
      doc.createTextNode(step === 0 ? t("compare") : `${t("compare")} ${Math.round(COMPARE_OPACITIES[step]! * 100)}%`),
    );
    toggle.addEventListener("pointerdown", (event) => event.stopPropagation());
    toggle.addEventListener("click", (event) => {
      event.stopPropagation();
      board.compare = (board.compare + 1) % COMPARE_OPACITIES.length;
      refreshCompare(board);
      boardLabel(board);
    });
    board.label.append(toggle);
  }

  function showBoardError(board: Board, title: string, detail: string | null): void {
    board.frame?.remove();
    board.frame = null;
    board.picture?.remove();
    board.picture = null;
    board.overlay?.remove();
    board.overlay = null;
    board.ready = false;
    const error = el("div", "dc-board-error");
    error.append(el("strong", "dc-board-error-title", title));
    if (detail) error.append(el("span", "dc-board-error-detail", detail));
    board.error = error;
    board.wrap.append(error);
  }

  function loadFrame(board: Board): void {
    board.error?.remove();
    board.error = null;
    const { view: artboard } = board;
    if (artboard.kind === "image") {
      const src = artboard.image;
      if (!src) {
        showBoardError(board, t("imageMissing"), null);
        return;
      }
      board.frame?.remove();
      board.frame = null;
      board.ready = false;
      let picture = board.picture;
      if (!picture) {
        const created = el("img", "dc-board-image");
        created.alt = artboard.title;
        created.draggable = false;
        created.addEventListener("load", () => {
          if (board.picture !== created) return;
          if (board.view.height || created.naturalWidth <= 0) return;
          const height = Math.min(
            MAX_PAGE_HEIGHT,
            Math.max(120, Math.round((board.view.width * created.naturalHeight) / created.naturalWidth)),
          );
          if (Math.abs(height - board.height) < 1) return;
          board.height = height;
          viewportCtrl.queueLayout();
        });
        created.addEventListener("click", () => {
          if (mode !== "move" && mode !== "hand") viewportCtrl.focusBoard(board.view.id);
        });
        board.picture = created;
        board.wrap.append(created);
        picture = created;
      }
      picture.style.width = `${artboard.width}px`;
      if (artboard.height) picture.style.height = `${artboard.height}px`;
      if (picture.getAttribute("src") !== src) picture.src = src;
      return;
    }
    board.picture?.remove();
    board.picture = null;
    if (artboard.html === null) {
      showBoardError(board, t("pageMissing"), board.view.error);
      return;
    }
    if (!board.frame) {
      const frame = el("iframe", "dc-board-frame");
      frame.setAttribute("sandbox", "allow-scripts allow-modals");
      frame.title = board.view.title;
      frame.style.width = `${board.view.width}px`;
      board.frame = frame;
      board.wrap.append(frame);
    }
    board.ready = false;
    board.frame.srcdoc = buildSrcdoc(artboard.html);
  }

  function createBoard(artboard: ArtboardView): Board {
    const wrap = el("div", "dc-board");
    wrap.dataset.board = artboard.id;
    const label = el("div", "dc-board-label");
    wrap.append(label);
    world.append(wrap);
    const board: Board = {
      view: artboard,
      wrap,
      label,
      frame: null,
      picture: null,
      overlay: null,
      compareSource: null,
      compare: 0,
      error: null,
      height: artboard.height ?? DEFAULT_PAGE_HEIGHT,
      ready: false,
      placed: null,
      selfVersion: null,
      writing: Promise.resolve(),
      editing: false,
      tweakCounts: null,
      layers: null,
      badge: null,
    };
    label.addEventListener("pointerdown", (event) => viewportCtrl.startBoardDrag(board, event));
    boardLabel(board);
    loadFrame(board);
    return board;
  }

  function syncBoards(next: DesignView): boolean {
    let structureChanged = false;
    const wanted = new Set(next.artboards.map((artboard) => artboard.id));
    for (const [id, board] of boards) {
      if (!wanted.has(id)) {
        board.wrap.remove();
        boards.delete(id);
        structureChanged = true;
      }
    }
    for (const artboard of next.artboards) {
      const existing = boards.get(artboard.id);
      if (!existing) {
        boards.set(artboard.id, createBoard(artboard));
        structureChanged = true;
        continue;
      }
      const ours = existing.selfVersion !== null && artboard.version === existing.selfVersion;
      const reload =
        !ours &&
        (existing.view.version !== artboard.version ||
          existing.view.kind !== artboard.kind ||
          existing.view.html !== artboard.html ||
          existing.view.image !== artboard.image);
      const resized =
        existing.view.width !== artboard.width ||
        existing.view.height !== artboard.height ||
        existing.view.x !== artboard.x ||
        existing.view.y !== artboard.y ||
        existing.view.group !== artboard.group;
      const metaChanged =
        resized ||
        reload ||
        existing.view.title !== artboard.title ||
        existing.view.note !== artboard.note ||
        existing.view.pairWith !== artboard.pairWith;
      existing.view = artboard;
      if (metaChanged) {
        refreshCompare(existing);
        boardLabel(existing);
      }
      if (resized && existing.frame) existing.frame.style.width = `${artboard.width}px`;
      if (resized && existing.picture) existing.picture.style.width = `${artboard.width}px`;
      if (artboard.height) existing.height = artboard.height;
      if (reload) loadFrame(existing);
      if (resized || reload) structureChanged = true;
    }
    if (structureChanged) viewportCtrl.queueLayout();
    if (selection && !boards.has(selection.boardId)) selection = null;
    if (structureChanged) renderTree();
    return structureChanged;
  }

  function clearBoards(): void {
    for (const board of boards.values()) {
      board.frame?.remove();
      board.frame = null;
      board.picture?.remove();
      board.picture = null;
      board.overlay?.remove();
      board.overlay = null;
      board.wrap.remove();
    }
    boards.clear();
    popoverCtrl.close();
  }

  // ---- Pins, comments & review stream ------------------------------------------------------

  function visibleComments(): Comment[] {
    return comments.filter((comment) => showResolved || isOpen(comment));
  }

  function linkTitles(): LinkTitle[] {
    return (design?.artboards ?? []).flatMap((artboard) => [
      { file: artboard.file, title: artboard.title },
      { artboard: artboard.id, title: artboard.title },
    ]);
  }

  function sendPins(): void {
    const selectedId = popoverCtrl.getSelectedId();
    for (const board of boards.values()) {
      if (!board.ready) continue;
      const pins: Pin[] = visibleComments()
        .filter((comment) => comment.anchor.artboardId === board.view.id)
        .map((comment) => ({
          id: comment.id,
          number: comment.number,
          status: comment.status,
          ...(comment.anchor.dcId ? { dcId: comment.anchor.dcId } : {}),
          path: comment.anchor.path,
          rect: comment.anchor.rect,
        }));
      post(board, { type: "pins", pins, selectedId });
    }
  }

  function commentCard(comment: Comment): HTMLElement {
    const item = el("div", "dc-item");
    item.dataset.comment = comment.id;
    if (popoverCtrl.getSelectedId() === comment.id) item.classList.add("dc-on");
    const head = el("div", "dc-item-head");
    const artboard = design?.artboards.find((candidate) => candidate.id === comment.anchor.artboardId);
    head.append(
      el("span", `dc-num ${comment.status}`, String(comment.number)),
      el("span", "", artboard?.title ?? comment.anchor.artboardId),
    );
    const meta = el("div", "dc-item-meta", comment.anchor.text || comment.anchor.dcId || `<${comment.anchor.tag}>`);
    item.append(head, el("div", "dc-item-body", comment.body), meta);
    if (comment.resolution) item.append(el("div", "dc-item-meta", `✓ ${comment.resolution}`));
    item.addEventListener("click", () => revealComment(comment.id));
    const actions = el("div", "dc-item-actions");
    actions.append(
      button(t("locate"), "pointer", () => revealComment(comment.id), "dc-btn dc-mini"),
      comment.status === "resolved"
        ? button(t("reopen"), "reopen", () => void changeCommentStatus(comment, "pending"), "dc-btn dc-mini")
        : button(t("edit"), "edit", () => revealComment(comment.id, true), "dc-btn dc-mini"),
      button(t("delete"), "trash", () => void removeComment(comment), "dc-btn dc-mini dc-act-danger"),
    );
    item.append(actions);
    return item;
  }

  function renderSide(): void {
    streamFeed.innerHTML = "";
    if (updateNotice) {
      const card = el("div", "dc-update");
      card.dataset.testid = "design-canvas-update";
      const head = el("div", "dc-update-head");
      head.append(
        el(
          "span",
          "dc-update-title",
          updateNotice.items.length
            ? t("updateArrived", { count: String(updateNotice.items.length) })
            : t("updateArrivedPlain"),
        ),
      );
      const dismiss = button(
        t("close"),
        "close",
        () => {
          updateNotice = null;
          renderSide();
        },
        "dc-btn dc-icon",
      );
      dismiss.dataset.testid = "design-canvas-update-dismiss";
      head.append(dismiss);
      card.append(head);
      if (updateNotice.items.length) {
        const itemsList = el("ul", "dc-update-list");
        for (const item of updateNotice.items) {
          itemsList.append(el("li", "dc-update-item", `#${item.number} ✓ ${item.resolution}`));
        }
        card.append(itemsList);
      }
      streamFeed.append(card);
    }
    const sections: Array<[CommentStatus, string]> = [
      ["pending", t("sectionPending")],
      ["sent", t("sectionSent")],
      ["resolved", t("sectionResolved")],
    ];
    let shown = 0;
    const running = agentStatus === "running" || agentStatus === "initializing";
    for (const [statusName, title] of sections) {
      if (statusName === "resolved" && !showResolved) continue;
      const items = comments.filter((comment) => comment.status === statusName);
      if (items.length === 0) continue;
      const section = el("div", "dc-side-section", `${title} · ${items.length}`);
      if (statusName === "sent" && running) section.append(el("span", "dc-section-note", ` · ${t("agentWorking")}`));
      streamFeed.append(section);
      for (const comment of items) {
        shown++;
        streamFeed.append(commentCard(comment));
      }
    }
    if (shown === 0) streamFeed.append(el("div", "dc-side-empty", t("streamEmpty")));
    const count = pending().length;
    sendLabel.textContent = queuedSend
      ? t("sendQueued", { count: String(count) })
      : count
        ? t("sendComments", { count: String(count) })
        : t("sendNone");
    sendButton.disabled = count === 0 || sending || !slug || Boolean(sendDisabledReason);
    sendButton.classList.toggle("dc-on", queuedSend);
    if (sendDisabledReason && count > 0) sendHint.textContent = sendDisabledReason;
    else if (sending) sendHint.textContent = t("sending");
    else if (running && count > 0) sendHint.textContent = queuedSend ? t("sendQueuedHint") : t("agentBusyQueue");
    else if (count === 0) sendHint.textContent = t("sendNoneHint");
    else sendHint.textContent = "";
    const open = comments.filter(isOpen).length;
    streamCount.textContent = String(open);
    streamCount.hidden = open === 0;
    tweaks.renderButtons();
  }

  async function changeCommentStatus(comment: Comment, statusNext: CommentStatus): Promise<void> {
    if (!slug) return;
    try {
      const updated = await api.updateComment(slug, comment.id, { status: statusNext });
      comments = comments.map((candidate) => (candidate.id === updated.id ? updated : candidate));
      refreshComments();
    } catch (error) {
      fail(error);
    }
  }

  async function removeComment(comment: Comment): Promise<void> {
    if (!slug) return;
    try {
      await api.deleteComment(slug, comment.id);
      comments = comments.filter((candidate) => candidate.id !== comment.id);
      if (popoverCtrl.getSelectedId() === comment.id) popoverCtrl.close();
      refreshComments();
    } catch (error) {
      fail(error);
    }
  }

  function requestSend(): void {
    const count = pending().length;
    if (!slug || count === 0 || sending) return;
    if (agentStatus === "running" || agentStatus === "initializing") {
      queuedSend = true;
      renderSide();
      return;
    }
    void sendComments();
  }

  function refreshComments(): void {
    renderSide();
    sendPins();
    popoverCtrl.syncAfterCommentsChange();
  }

  function revealComment(id: string, editing = false): void {
    const comment = comments.find((candidate) => candidate.id === id);
    if (!comment) return;
    const board = boards.get(comment.anchor.artboardId);
    if (!board?.placed) return;
    const rect = comment.anchor.rect;
    viewportCtrl.centerRect(board.view.id, rect);
    popoverCtrl.open({ kind: "existing", id, boardId: board.view.id, viewport: rect, editing });
  }

  async function sendComments(): Promise<void> {
    const batch = pending();
    if (!slug || !design || batch.length === 0 || sending) return;
    if (sendDisabledReason) {
      fail(new Error(sendDisabledReason));
      return;
    }
    queuedSend = false;
    sending = true;
    renderSide();
    try {
      await api.sendToAgent(commentsPrompt(slug, design.manifest, batch, design.directory));
      await api.markSent(slug, batch.map((comment) => comment.id));
      const sentIds = new Set(batch.map((comment) => comment.id));
      const now = Date.now();
      comments = comments.map((comment) =>
        sentIds.has(comment.id) ? { ...comment, status: "sent" as const, sentAt: now } : comment,
      );
      toast(t("sent", { count: String(batch.length) }));
    } catch (error) {
      fail(error);
    } finally {
      sending = false;
      const running = agentStatus === "running" || agentStatus === "initializing";
      if (queuedSend && !running) {
        queuedSend = false;
        if (pending().length > 0) {
          void sendComments();
          return;
        }
      }
      refreshComments();
    }
  }

  // ---- Modes & side panels -----------------------------------------------------------------

  function togglePreview(): void {
    setMode(mode === "preview" ? "comment" : "preview");
  }

  function syncInteractPill(): void {
    const active = interactHeld && (mode === "comment" || mode === "move" || mode === "preview");
    root.classList.toggle("dc-interact-hold", active);
    interactPill.textContent = mode === "preview" ? t("presentAnnotatePill") : t("interactPill");
  }

  function setInteractHeld(next: boolean, notifyFrames = true): void {
    if (interactHeld === next) return;
    interactHeld = next;
    syncInteractPill();
    if (notifyFrames) broadcast({ type: "interact-hold", on: interactHeld });
  }

  function setMode(next: CanvasMode): void {
    mode = next;
    root.dataset.mode = mode;
    syncInteractPill();
    for (const [name, node] of tools) node.classList.toggle("dc-on", name === mode);
    viewportCtrl.syncPanningClasses();
    broadcast({ type: "mode", mode });
    if (mode !== "comment" && mode !== "preview" && popoverCtrl.isNew()) popoverCtrl.close();
    renderSide();
  }

  function setGuides(on: boolean): void {
    guides = on;
    guidesButton.classList.toggle("dc-on", on);
    broadcast({ type: "guides", on });
  }

  function setGrayscale(on: boolean): void {
    grayscale = on;
    grayscaleButton.classList.toggle("dc-on", on);
    grayscaleButton.setAttribute("aria-pressed", String(on));
    root.classList.toggle("dc-grayscale", on);
  }

  function setSide(open: boolean): void {
    if (options.embeddedWorkspace) {
      side.hidden = true;
      return;
    }
    side.hidden = !open;
    panelButton.classList.toggle("dc-on", open);
    tweaks.sendTweakScan();
    sendLayers();
    renderTree();
    if (open) renderSide();
  }

  function togglePanel(): void {
    setSide(side.hidden);
  }

  function closeSide(): void {
    setSide(false);
  }

  function toggleStructure(): void {
    structureOpen = !structureOpen;
    structureSection.hidden = !structureOpen;
    structureButton.classList.toggle("dc-on", structureOpen);
    if (!structureOpen) broadcast({ type: "point", id: null });
    sendLayers();
    renderTree();
  }

  // ---- Layers & properties inspector -------------------------------------------------------

  function propertiesShown(): boolean {
    return !side.hidden && structureOpen;
  }

  function sendLayers(board?: Board): void {
    const on = propertiesShown();
    if (board) post(board, { type: "layers", on });
    else broadcast({ type: "layers", on });
  }

  function selectLayer(board: Board, id: string): void {
    for (const other of boards.values()) if (other !== board && other.ready) post(other, { type: "select", id: null });
    post(board, { type: "select", id });
    board.frame?.focus({ preventScroll: true });
  }

  function onSelection(board: Board, node: Selection | null): void {
    if (node) {
      const before = selection && selection.boardId !== board.view.id ? boards.get(selection.boardId) : undefined;
      if (before?.ready) post(before, { type: "select", id: null });
      selection = { boardId: board.view.id, node };
    } else if (selection?.boardId === board.view.id) {
      selection = null;
    }
    renderTree(true);
  }

  function treeRow(depth: number, key: string, kids: boolean, onClick: () => void): HTMLElement {
    const row = el("div", "dc-tree-row");
    row.style.paddingLeft = `${6 + depth * 14}px`;
    const fold = el("button", "dc-tree-fold");
    fold.type = "button";
    fold.tabIndex = -1;
    if (kids) {
      fold.innerHTML = icon("chevron");
      fold.classList.toggle("dc-folded", folded.has(key));
      fold.addEventListener("click", (event) => {
        event.stopPropagation();
        if (folded.has(key)) folded.delete(key);
        else folded.add(key);
        renderTree();
      });
    } else {
      fold.disabled = true;
    }
    row.append(fold);
    row.addEventListener("click", onClick);
    return row;
  }

  function renderTree(reveal = false): void {
    if (!propertiesShown()) return;
    const scroll = tree.scrollTop;
    const hadFocus = tree.contains(doc.activeElement);
    tree.innerHTML = "";
    let named = 0;
    for (const artboard of design?.artboards ?? []) {
      const board = boards.get(artboard.id);
      if (!board) continue;
      const nodes = board.layers ?? [];
      named += nodes.length;
      const children = new Map<number, number[]>();
      nodes.forEach((node, index) => {
        const listKids = children.get(node.parent) ?? [];
        listKids.push(index);
        children.set(node.parent, listKids);
      });
      const head = treeRow(0, artboard.id, nodes.length > 0, () => viewportCtrl.focusBoard(artboard.id));
      head.classList.add("dc-tree-board");
      head.append(el("span", "dc-tree-name", artboard.title));
      tree.append(head);
      if (folded.has(artboard.id)) continue;
      const add = (index: number, depth: number) => {
        const node = nodes[index]!;
        const key = `${artboard.id}/${node.id}`;
        const kids = children.get(index) ?? [];
        const row = treeRow(depth, key, kids.length > 0, () => selectLayer(board, node.id));
        row.dataset.layer = key;
        row.append(el("span", "dc-tree-name", node.id), el("span", "dc-tree-tag", node.tag));
        const on = selection?.boardId === artboard.id && selection.node.id === node.id;
        row.classList.toggle("dc-on", on);
        row.addEventListener("pointerenter", () => post(board, { type: "point", id: node.id }));
        row.addEventListener("pointerleave", () => post(board, { type: "point", id: null }));
        tree.append(row);
        if (!folded.has(key)) for (const kid of kids) add(kid, depth + 1);
      };
      for (const rootIdx of children.get(-1) ?? []) add(rootIdx, 1);
    }
    if (named === 0 && (design?.artboards.length ?? 0) > 0) tree.append(el("div", "dc-side-empty", t("noLayers")));
    if (hadFocus) root.focus({ preventScroll: true });
    renderProps();
    tree.scrollTop = scroll;
    if (reveal) tree.querySelector<HTMLElement>(".dc-tree-row.dc-on")?.scrollIntoView?.({ block: "nearest" });
  }

  function renderProps(): void {
    props.innerHTML = "";
    props.hidden = !selection;
    if (!selection) return;
    const { node } = selection;
    const styleOf = (name: string) =>
      (node.styles[name] ?? "").replace(/\d+\.\d{2,}/g, (n) => String(Math.round(Number(n) * 10) / 10));
    const round = (n: number) => String(Math.round(n));
    const head = el("div", "dc-props-head");
    head.append(el("span", "", node.id), el("span", "dc-tree-tag", node.tag));
    const grid = el("div", "dc-props-grid");
    const row = (key: string, value: string, swatch?: string) => {
      if (!value) return;
      const cell = el("span", "dc-props-value");
      if (swatch) {
        const chip = el("span", "dc-swatch");
        chip.style.background = swatch;
        cell.append(chip);
      }
      cell.append(doc.createTextNode(value));
      grid.append(el("span", "dc-props-label", t(key)), cell);
    };
    const blank = (value: string) =>
      !value || /^(0px\s*)+$/.test(value) || value === "rgba(0, 0, 0, 0)" || value === "transparent";
    row("propPosition", `${round(node.rect.x)}, ${round(node.rect.y)}`);
    row("propSize", `${round(node.rect.width)} × ${round(node.rect.height)}`);
    row("propText", node.text);
    const family = (styleOf("font-family").split(",")[0] ?? "").replace(/["']/g, "").trim();
    row("propFont", [family, styleOf("font-size"), styleOf("font-weight")].filter(Boolean).join(" · "));
    if (styleOf("line-height") !== "normal") row("propLineHeight", styleOf("line-height"));
    row("propColor", styleOf("color"), styleOf("color"));
    if (!blank(styleOf("background-color"))) row("propBackground", styleOf("background-color"), styleOf("background-color"));
    if (!blank(styleOf("padding"))) row("propPadding", styleOf("padding"));
    if (!blank(styleOf("margin"))) row("propMargin", styleOf("margin"));
    if (!blank(styleOf("border-radius"))) row("propRadius", styleOf("border-radius"));
    if (styleOf("opacity") && styleOf("opacity") !== "1") row("propOpacity", styleOf("opacity"));
    row("propDisplay", styleOf("display"));
    props.append(head, grid);
  }

  // ---- Design lifecycle & banner -----------------------------------------------------------

  function showBanner(message: string | null, tone: "error" | "warn" = "error"): void {
    banner?.remove();
    banner = null;
    if (!message) return;
    banner = el("div", tone === "warn" ? "dc-banner dc-warn" : "dc-banner", message);
    banner.setAttribute("role", tone === "warn" ? "status" : "alert");
    viewport.append(banner);
  }

  async function selectDesign(next: string | null): Promise<void> {
    if (next === slug && design) return;
    slug = next;
    options.onSlugChange(next);
    design = null;
    feeds.onDesignSelected();
    comments = [];
    history.clear();
    tweaks.onDesignSwitched();
    updateNotice = null;
    queuedSend = false;
    clearBoards();
    viewportCtrl.resetForDesignSwitch();
    storyCtrl.resetForDesignSwitch();
    deliver.resetForDesignSwitch();
    menuCtrl.renderPicker();
    renderSide();
    if (!next) return;
    await loadDesign();
  }

  function applyDesign(next: DesignView): void {
    if (destroyed || slug !== next.slug) return;
    const previous = design;
    const previousComments = comments;
    const sameComments =
      next.comments.length === previousComments.length &&
      next.comments.every((comment, index) => {
        const before = previousComments[index];
        return (
          before &&
          comment.id === before.id &&
          comment.status === before.status &&
          comment.resolution === before.resolution
        );
      });
    const ours =
      sameComments &&
      next.artboards.every((artboard) => {
        const board = boards.get(artboard.id);
        return !board || board.selfVersion === artboard.version || board.view.version === artboard.version;
      });
    const hadSent = previousComments.some((comment) => comment.status === "sent");
    design = next;
    comments = next.comments;
    if (previous && next.version !== previous.version && hadSent && !ours) {
      const sentIds = new Set(previousComments.filter((comment) => comment.status === "sent").map((comment) => comment.id));
      const resolved = next.comments.filter(
        (comment) => comment.status === "resolved" && comment.resolution && sentIds.has(comment.id),
      );
      updateNotice = {
        version: next.version,
        items: resolved.map((comment) => ({ number: comment.number, resolution: comment.resolution! })),
      };
    }
    tweaks.onDesignLoaded(next.tweakValues);
    showBanner(
      next.error ?? (next.commentsError ? `${t("comments")}: ${next.commentsError}` : null),
      next.error ? "error" : "warn",
    );
    const tweaksChanged =
      !previous ||
      JSON.stringify(previous.tweakValues) !== JSON.stringify(next.tweakValues) ||
      JSON.stringify(previous.manifest?.tweaks ?? []) !== JSON.stringify(next.manifest?.tweaks ?? []);
    const boardsChanged = next.manifest ? syncBoards(next) : (clearBoards(), true);
    broadcast({ type: "host-options", metaAnnotate: true, hideProtoNav: effectiveDesignArchetype(next.manifest) !== "ui" });
    refreshComments();
    if (tweaksChanged || boardsChanged) {
      tweaks.render();
      tweaks.sendTweaks();
      tweaks.sendTweakScan();
    }
  }

  function schedulePendingDesignSync(): void {
    if (syncRetryTimer || destroyed) return;
    syncRetryTimer = setTimeout(() => {
      syncRetryTimer = null;
      if (destroyed || !pendingSyncDesign) return;
      if (popoverCtrl.isEditing() || [...boards.values()].some((board) => board.editing)) {
        schedulePendingDesignSync();
        return;
      }
      const next = pendingSyncDesign;
      pendingSyncDesign = null;
      if (next.slug === slug && next.version !== design?.version) applyDesign(next);
    }, 1000);
  }

  async function loadDesign(): Promise<void> {
    if (!slug) return;
    const wanted = slug;
    try {
      const next = await api.getDesign(wanted);
      if (destroyed || slug !== wanted) return;
      applyDesign(next);
    } catch (error) {
      if (slug === wanted) showBanner(describeError(error));
    }
  }

  async function loadList(): Promise<void> {
    const next = await api.listDesigns();
    if (destroyed) return;
    const changed = list?.version !== next.version;
    list = next;
    if (changed) menuCtrl.renderPicker();
    const slugs = next.designs.map((summary) => summary.slug);
    if (slugs.length === 0) {
      menuCtrl.showEmpty();
      if (slug) await selectDesign(null);
      return;
    }
    menuCtrl.hideEmpty();
    const known = expectingNew;
    const added = known ? slugs.find((candidate) => !known.has(candidate)) : undefined;
    if (added) {
      expectingNew = null;
      await selectDesign(added);
    } else if (!slug || !slugs.includes(slug)) {
      await selectDesign(slugs[0] ?? null);
    } else if (changed) {
      await loadDesign();
    }
  }

  // ---- Keyboard & iframe message dispatch --------------------------------------------------

  function handleKey(key: string, meta: boolean, shift: boolean): boolean {
    if (meta && (key === "=" || key === "+")) viewportCtrl.zoomStep(1);
    else if (meta && key === "-") viewportCtrl.zoomStep(-1);
    else if (meta && key === "0") viewportCtrl.fit();
    else if (shift && (key === "G" || key === "g")) setGuides(!guides);
    else if (shift && (key === "M" || key === "m")) setGrayscale(!grayscale);
    else if (meta && (key === "z" || key === "Z")) void (shift ? history.redo() : history.undo());
    else if (!meta && !shift && key.toLowerCase() === "p") togglePreview();
    else if (!meta && !shift && key.toLowerCase() === "s") storyCtrl.toggle();
    else if (!meta && !shift && key.toLowerCase() === "l") toggleInkTool("laser");
    else if (!meta && !shift && key.toLowerCase() === "d") toggleInkTool("pen");
    else if (!meta && !shift && key.toLowerCase() === "c" && (ink.getTool() !== "off" || ink.hasStrokes())) ink.clear();
    else if (!meta && storyCtrl.isActive() && key === "ArrowRight") storyCtrl.step(1);
    else if (!meta && storyCtrl.isActive() && key === "ArrowLeft") storyCtrl.step(-1);
    else if (!meta && !shift && key === "0" && storyCtrl.isActive()) storyCtrl.fitOverview();
    else if (!meta && key === "?") menuCtrl.openShortcuts();
    else if (key === "Escape") {
      if (ink.getTool() !== "off") ink.setTool("off");
      else if (storyCtrl.isActive()) storyCtrl.toggle(false);
      else if (menuCtrl.isOpen()) menuCtrl.close();
      else if (deliver.isOpen()) deliver.close();
      else if (menuCtrl.isModalOpen()) menuCtrl.closeModal();
      else if (popoverCtrl.isOpen()) popoverCtrl.close();
      else if (mode === "preview") setMode("comment");
      else if (selection) {
        selection = null;
        broadcast({ type: "clear-selection" });
        renderTree();
      } else return false;
    } else return false;
    return true;
  }

  function boardFor(source: unknown): Board | null {
    for (const board of boards.values()) if (board.frame && board.frame.contentWindow === source) return board;
    return null;
  }

  function handle(board: Board, message: FromRuntime): void {
    switch (message.type) {
      case "hello":
        post(board, { type: "welcome", rev: RUNTIME_REV, caps: [...HOST_CAPS] });
        break;
      case "ready":
        board.ready = true;
        post(board, { type: "host-options", metaAnnotate: true, hideProtoNav: effectiveDesignArchetype(design?.manifest) !== "ui" });
        post(board, { type: "mode", mode });
        if (interactHeld) post(board, { type: "interact-hold", on: true });
        post(board, { type: "guides", on: guides });
        post(board, { type: "zoom", zoom: viewportCtrl.getView().zoom });
        post(board, { type: "link-titles", entries: linkTitles() });
        tweaks.sendTweaks(board);
        tweaks.sendTweakScan(board);
        sendLayers(board);
        {
          const shown = tweaks.getShown();
          if (shown) post(board, { type: "tweak-show", name: shown });
        }
        sendPins();
        viewportCtrl.resizeBoard(board, message.height);
        break;
      case "size":
        viewportCtrl.resizeBoard(board, message.height);
        break;
      case "pick":
        if ((mode === "comment" || mode === "preview") && !board.editing) {
          popoverCtrl.open({
            kind: "new",
            boardId: board.view.id,
            picked: message.picked,
            viewport: message.viewport,
            canExpand: message.canExpand,
            canShrink: message.canShrink,
          });
        }
        break;
      case "pin":
        popoverCtrl.open({ kind: "existing", id: message.id, boardId: board.view.id, viewport: message.viewport, editing: false });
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
        if (message.meta && (message.key === "k" || message.key === "K") && options.embeddedWorkspace && typeof KeyboardEvent === "function") {
          root.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true, cancelable: true }));
          break;
        }
        if (
          message.key === "Escape" &&
          options.embeddedWorkspace &&
          doc.querySelector('[data-testid="topbar-menu-backdrop"], [data-testid="command-palette"], [data-testid="confirm-backdrop"]')
        ) {
          if (typeof KeyboardEvent === "function") {
            root.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
          }
          break;
        }
        if (!handleKey(message.key, message.meta, message.shift) && message.key === "Escape") {
          if (options.embeddedWorkspace && typeof KeyboardEvent === "function") {
            root.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
          } else {
            options.onEscape?.();
          }
        }
        break;
      case "moved":
        if (mode === "comment" || mode === "move") history.queueMove(board, message.dcId, message.before, message.after);
        break;
      case "text-edited":
        if (mode === "comment" || mode === "move") void history.textEdited(board, message.target, message.before, message.after);
        break;
      case "editing":
        board.editing = message.on;
        if (message.on && popoverCtrl.isNew()) popoverCtrl.close(false);
        break;
      case "tweak-uses":
        board.tweakCounts = message.counts;
        tweaks.renderUses();
        tweaks.refreshBadges();
        break;
      case "tweak-hover":
        tweaks.onHoverNames(message.names);
        break;
      case "uneditable": {
        const now = Date.now();
        if (now - unmovableToastAt > 3000) toast(t(message.reason === "svg" ? "notEditableSvg" : "notEditable"));
        unmovableToastAt = now;
        break;
      }
      case "layers":
        board.layers = message.nodes;
        renderTree();
        break;
      case "selection":
        onSelection(board, message.node);
        break;
      case "interact-hold":
        setInteractHeld(message.on, false);
        for (const other of boards.values()) {
          if (other !== board) post(other, { type: "interact-hold", on: message.on });
        }
        break;
      case "unmovable": {
        const now = Date.now();
        if (now - unmovableToastAt > 3000) toast(t(message.reason === "unit" ? "notMovableUnit" : "notMovable"));
        unmovableToastAt = now;
        break;
      }
      case "navigate": {
        const target = message.file
          ? design?.artboards.find((artboard) => artboard.file === message.file)
          : design?.artboards.find((artboard) => artboard.id === message.artboard);
        if (target) viewportCtrl.focusBoard(target.id);
        else if (message.file) toast(t("noSuchPage", { file: message.file }));
        else toast(t("noSuchArtboard", { id: message.artboard ?? "" }));
        break;
      }
    }
  }

  const onMessage = (event: MessageEvent) => {
    const board = boardFor(event.source);
    if (!board) return;
    const parsed = fromRuntimeSchema.safeParse(event.data);
    if (!parsed.success) return;
    handle(board, parsed.data);
  };
  win.addEventListener("message", onMessage);

  let hoverClearedAt = 0;
  root.addEventListener("pointermove", (event) => {
    if (interactHeld && !event.metaKey && !event.ctrlKey) setInteractHeld(false);
    if (mode !== "comment" && mode !== "move") return;
    const now = Date.now();
    if (now - hoverClearedAt < 200) return;
    hoverClearedAt = now;
    broadcast({ type: "clear-hover" });
  });

  function typing(target: EventTarget | null): boolean {
    return target instanceof win!.HTMLElement && !!target.closest("textarea, input, select, [contenteditable]");
  }

  root.addEventListener("keydown", (event) => {
    if (typing(event.target)) return;
    if (event.key === " " && !event.repeat) {
      viewportCtrl.setSpaceHeld(true);
      event.preventDefault();
      return;
    }
    if (event.key === "Escape") {
      if (handleKey(event.key, event.metaKey || event.ctrlKey, event.shiftKey)) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
      } else if (!options.embeddedWorkspace) {
        if (options.onEscape) {
          event.preventDefault();
          options.onEscape();
        }
        event.stopPropagation();
        event.stopImmediatePropagation();
      }
      return;
    }
    if (handleKey(event.key, event.metaKey || event.ctrlKey, event.shiftKey)) event.preventDefault();
  });

  root.addEventListener("keyup", (event) => {
    if (event.key !== " ") return;
    viewportCtrl.setSpaceHeld(false);
  });

  const closeMenuOutside = (event: PointerEvent) => {
    const target = event.target as Node;
    if (deliver.isOpen() && !deliver.contains(target)) deliver.close(false);
    if (menuCtrl.isOpen() && !menuCtrl.contains(target) && !picker.contains(target)) menuCtrl.close();
  };
  const onWinKeyDown = (event: KeyboardEvent) => {
    if (typing(event.target)) return;
    if ((event.key === "Meta" || event.key === "Control") && !event.repeat) setInteractHeld(true);
  };
  const onWinKeyUp = (event: KeyboardEvent) => {
    if ((event.key === "Meta" || event.key === "Control") && !event.metaKey && !event.ctrlKey) setInteractHeld(false);
  };
  const onWinBlur = () => {
    menuCtrl.close();
    const focusedArtboard = doc.activeElement instanceof win!.HTMLIFrameElement && root.contains(doc.activeElement);
    if (!focusedArtboard) setInteractHeld(false);
    if (viewportCtrl.isSpaceHeld()) viewportCtrl.setSpaceHeld(false);
  };
  const onDocKeyDown = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || event.defaultPrevented || typing(event.target)) return;
    if (event.target instanceof win!.Node && root.contains(event.target)) return;
    if (handleKey("Escape", false, false)) {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
    }
  };
  const endTweakDrag = (event: PointerEvent) => tweaks.onPointerUp(event);

  doc.addEventListener("pointerdown", closeMenuOutside, true);
  doc.addEventListener("keydown", onDocKeyDown);
  win.addEventListener("keydown", onWinKeyDown);
  win.addEventListener("keyup", onWinKeyUp);
  win.addEventListener("blur", onWinBlur);
  win.addEventListener("pointerup", endTweakDrag);
  resolvedBox.addEventListener("change", () => {
    showResolved = resolvedBox.checked;
    refreshComments();
  });

  setMode("comment");
  if (!doc.activeElement || doc.activeElement === doc.body) root.focus({ preventScroll: true });
  if (!options.embeddedWorkspace) setSide(host.clientWidth >= 900);
  renderSide();
  viewportCtrl.applyView();
  if (options.initialDesign && options.initialDesign.slug === slug) applyDesign(options.initialDesign);
  if ((options.pollMs ?? 1500) <= 0 && !api.watchList && !api.watchDesign) {
    if (!design && slug) void loadDesign();
  } else {
    feeds.start();
  }

  function renderStatus(): void {
    status.innerHTML = "";
    if (agentStatus === "running" || agentStatus === "initializing") {
      status.append(el("span", "dc-dot"), doc.createTextNode(t("agentWorking")));
    }
  }

  return {
    setTheme(colors, fontSizes) {
      applyTheme(root, colors, fontSizes);
      const nextDark = isDarkColor(colors.surface0);
      if (nextDark !== darkTheme) {
        darkTheme = nextDark;
        storyCtrl.setDarkTheme(darkTheme);
      }
    },
    setAgentStatus(next) {
      const wasRunning = agentStatus === "running" || agentStatus === "initializing";
      agentStatus = next;
      const running = agentStatus === "running" || agentStatus === "initializing";
      renderStatus();
      if (wasRunning && !running && queuedSend) {
        if (sending) {
          renderSide();
          return;
        }
        if (pending().length > 0) {
          void sendComments();
          return;
        }
        queuedSend = false;
      }
      renderSide();
    },
    select(next) {
      expectingNew = null;
      void selectDesign(next);
    },
    expectNew(known) {
      expectingNew = new Set(known);
      void loadList().catch(() => {});
    },
    focusBoard(artboardId) {
      viewportCtrl.focusBoard(artboardId);
    },
    revealComment(commentId) {
      revealComment(commentId);
    },
    syncComments(next) {
      comments = [...next];
      refreshComments();
    },
    syncDesign(next) {
      if (destroyed || next.slug !== slug || next.version === design?.version) return;
      if (popoverCtrl.isEditing() || [...boards.values()].some((board) => board.editing)) {
        pendingSyncDesign = next;
        schedulePendingDesignSync();
        return;
      }
      pendingSyncDesign = null;
      applyDesign(next);
    },
    destroy() {
      destroyed = true;
      viewportCtrl.destroy();
      minimapCtrl?.destroy();
      ink.destroy();
      tweaks.destroy();
      history.flushAll();
      feeds.destroy();
      if (toastTimer) clearTimeout(toastTimer);
      if (syncRetryTimer) clearTimeout(syncRetryTimer);
      pendingSyncDesign = null;
      clearBoards();
      design = null;
      comments = [];
      win.removeEventListener("message", onMessage);
      doc.removeEventListener("pointerdown", closeMenuOutside, true);
      doc.removeEventListener("keydown", onDocKeyDown);
      win.removeEventListener("keydown", onWinKeyDown);
      win.removeEventListener("keyup", onWinKeyUp);
      win.removeEventListener("blur", onWinBlur);
      win.removeEventListener("pointerup", endTweakDrag);
      root.remove();
    },
  };
}
