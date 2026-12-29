import { type Comment, effectiveDesignArchetype, isOpen } from "../../shared/canvas/design";
import type { ArtboardView, DesignView } from "../../shared/canvas/rpc";
import {
  type FromRuntime,
  fromRuntimeSchema,
  HOST_CAPS,
  type LinkTitle,
  type Pin,
  PROTOCOL_MARK,
  RUNTIME_REV,
  type RuntimeCommand,
} from "../../shared/canvas/runtime-protocol";
import { overrides } from "../../shared/canvas/tweaks";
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
import { createCanvasHistory } from "./canvas-history";
import { createCanvasMenu } from "./canvas-menu";
import { createCanvasMinimap, MINIMAP_ICON_SVG, type CanvasMinimapController } from "./canvas-minimap";
import { createCanvasPopover } from "./canvas-popover";
import { createCanvasStory } from "./canvas-story";
import { createCanvasViewport } from "./canvas-viewport";
import { icon } from "./icons";
import { DEFAULT_PAGE_HEIGHT, MAX_PAGE_HEIGHT } from "./layout";
import { createPresentationInk, INK_PALETTE, type PresentationInkTool } from "./presentation-ink";
import { buildSrcdoc } from "./runtime";
import { applyTheme, CANVAS_CSS } from "./styles";
import { describeError } from "./types";

export type { AgentStatus, CanvasApi, CanvasHandle, CanvasOptions, DesignList, Translate };

type ActiveCanvasMode = "comment" | "preview";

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
  const doc = host.ownerDocument;
  const win = doc.defaultView;
  if (!win) throw new Error("The canvas needs a window");
  const dom = createCanvasDom(doc);
  let darkTheme = isDarkColor(options.theme.surface0);
  const { el, button } = dom;

  // ---- Structure (embedded workspace floating capsules) ------------------------------------

  const root = el("div", "dc-root dc-embedded-workspace");
  root.tabIndex = 0;
  root.dataset.testid = "design-canvas";
  const style = el("style");
  style.textContent = CANVAS_CSS;
  root.append(style);
  applyTheme(root, options.theme, options.fontSizes);

  const tools: Array<[ActiveCanvasMode, HTMLButtonElement]> = [
    ["comment", button(t("toolComment"), "comment", () => setMode("comment"), "dc-btn dc-mode-btn")],
    ["preview", button(`${t("toolRun")} (P)`, "play", () => setMode("preview"), "dc-btn dc-mode-btn")],
  ];
  const modeSeg = el("div", "dc-mode-seg");
  for (const [name, node] of tools) {
    node.dataset.tool = name;
    modeSeg.append(node);
  }
  const zoomOut = button(t("zoomOut"), "minus", () => viewportCtrl.zoomStep(-1), "dc-btn dc-icon");
  const zoomLabel = el("span", "dc-zoom", "100%");
  const zoomIn = button(t("zoomIn"), "plus", () => viewportCtrl.zoomStep(1), "dc-btn dc-icon");
  const fitButton = button(t("fit"), "fit", () => viewportCtrl.fit(), "dc-btn dc-icon");
  const readableButton = button(t("readable"), null, () => viewportCtrl.readableView(), "dc-btn");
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
  const status = el("span", "dc-status");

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
  viewport.append(world, previewPill, interactPill, storyBar, floatDock, floatCamera, floatInspect);

  body.append(viewport);
  root.append(body);
  host.append(root);

  // ---- State -------------------------------------------------------------------------------

  let destroyed = false;
  let slug: string | null = options.initialSlug;
  let design: DesignView | null = null;
  let comments: Comment[] = [];
  const boards = new Map<string, Board>();
  const sentTweakVars = new Set<string>();
  let mode: ActiveCanvasMode = "comment";
  let unmovableToastAt = 0;
  let guides = false;
  let grayscale = false;
  let agentStatus: AgentStatus = null;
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

  function sendTweaks(board?: Board): void {
    const vars: Record<string, string> = Object.fromEntries([...sentTweakVars].map((name) => [name, ""]));
    Object.assign(vars, overrides(design?.manifest?.tweaks ?? [], design?.tweakValues ?? {}));
    for (const name of Object.keys(vars)) sentTweakVars.add(name);
    if (Object.keys(vars).length === 0) return;
    if (board) post(board, { type: "tweaks", vars });
    else broadcast({ type: "tweaks", vars });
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
  minimapCtrl.setOpen(true);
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
    refreshComments,
    fail,
  });

  const menuCtrl = createCanvasMenu({
    root,
    dom,
    t,
    isDestroyed: () => destroyed,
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
    board.label.append(el("b", "", artboard.title), el("span", "", size));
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
          viewportCtrl.focusBoard(board.view.id);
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

  // ---- Pins & comments ---------------------------------------------------------------------

  function linkTitles(): LinkTitle[] {
    return (design?.artboards ?? []).flatMap((artboard) => [
      { file: artboard.file, title: artboard.title },
      { artboard: artboard.id, title: artboard.title },
    ]);
  }

  function sendPins(): void {
    const selectedId = popoverCtrl.getSelectedId();
    const open = comments.filter(isOpen);
    for (const board of boards.values()) {
      if (!board.ready) continue;
      const pins: Pin[] = open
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

  function refreshComments(): void {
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

  // ---- Modes & overlays --------------------------------------------------------------------

  function togglePreview(): void {
    setMode(mode === "preview" ? "comment" : "preview");
  }

  function syncInteractPill(): void {
    root.classList.toggle("dc-interact-hold", interactHeld);
    interactPill.textContent = mode === "preview" ? t("presentAnnotatePill") : t("interactPill");
  }

  function setInteractHeld(next: boolean, notifyFrames = true): void {
    if (interactHeld === next) return;
    interactHeld = next;
    syncInteractPill();
    if (notifyFrames) broadcast({ type: "interact-hold", on: interactHeld });
  }

  function setMode(next: ActiveCanvasMode): void {
    mode = next;
    root.dataset.mode = mode;
    syncInteractPill();
    for (const [name, node] of tools) node.classList.toggle("dc-on", name === mode);
    viewportCtrl.syncPanningClasses();
    broadcast({ type: "mode", mode });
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
    history.clear();
    ink?.clear?.();
    slug = next;
    options.onSlugChange(next);
    design = null;
    comments = [];
    sentTweakVars.clear();
    clearBoards();
    viewportCtrl.resetForDesignSwitch();
    storyCtrl.resetForDesignSwitch();
    if (!next) return;
    await loadDesign();
  }

  function applyDesign(next: DesignView): void {
    if (destroyed || slug !== next.slug) return;
    const previous = design;
    design = next;
    comments = next.comments;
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
    if (tweaksChanged || boardsChanged) sendTweaks();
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
      else if (menuCtrl.isModalOpen()) menuCtrl.closeModal();
      else if (popoverCtrl.isOpen()) popoverCtrl.close();
      else if (mode === "preview") setMode("comment");
      else return false;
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
        sendTweaks(board);
        sendPins();
        viewportCtrl.resizeBoard(board, message.height);
        break;
      case "size":
        viewportCtrl.resizeBoard(board, message.height);
        break;
      case "pick":
        if (!board.editing) {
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
        if (message.meta && (message.key === "k" || message.key === "K") && typeof KeyboardEvent === "function") {
          root.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true, cancelable: true }));
          break;
        }
        if (
          message.key === "Escape" &&
          doc.querySelector('[data-testid="topbar-menu-backdrop"], [data-testid="command-palette"], [data-testid="confirm-backdrop"]')
        ) {
          if (typeof KeyboardEvent === "function") {
            root.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
          }
          break;
        }
        if (!handleKey(message.key, message.meta, message.shift) && message.key === "Escape") {
          if (typeof KeyboardEvent === "function") {
            root.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
          } else {
            options.onEscape?.();
          }
        }
        break;
      case "moved":
        if (mode === "comment") history.queueMove(board, message.dcId, message.before, message.after);
        break;
      case "text-edited":
        if (mode === "comment") void history.textEdited(board, message.target, message.before, message.after);
        break;
      case "editing":
        board.editing = message.on;
        if (message.on && popoverCtrl.isNew()) popoverCtrl.close(false);
        break;
      case "uneditable": {
        const now = Date.now();
        if (now - unmovableToastAt > 3000) toast(t(message.reason === "svg" ? "notEditableSvg" : "notEditable"));
        unmovableToastAt = now;
        break;
      }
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
    if (mode !== "comment") return;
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
      }
      return;
    }
    if (handleKey(event.key, event.metaKey || event.ctrlKey, event.shiftKey)) event.preventDefault();
  });

  root.addEventListener("keyup", (event) => {
    if (event.key !== " ") return;
    viewportCtrl.setSpaceHeld(false);
  });

  const onWinKeyDown = (event: KeyboardEvent) => {
    if (typing(event.target)) return;
    if ((event.key === "Meta" || event.key === "Control") && !event.repeat) setInteractHeld(true);
  };
  const onWinKeyUp = (event: KeyboardEvent) => {
    if ((event.key === "Meta" || event.key === "Control") && !event.metaKey && !event.ctrlKey) setInteractHeld(false);
  };
  const onWinBlur = () => {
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

  doc.addEventListener("keydown", onDocKeyDown);
  win.addEventListener("keydown", onWinKeyDown);
  win.addEventListener("keyup", onWinKeyUp);
  win.addEventListener("blur", onWinBlur);

  setMode("comment");
  if (!doc.activeElement || doc.activeElement === doc.body) root.focus({ preventScroll: true });
  viewportCtrl.applyView();
  if (options.initialDesign && options.initialDesign.slug === slug) applyDesign(options.initialDesign);
  else if (slug) void loadDesign();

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
      agentStatus = next;
      renderStatus();
    },
    select(next) {
      void selectDesign(next);
    },
    expectNew() {
      // No-op: DesktopWorkspace owns design list updates.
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
      history.flushAll();
      if (toastTimer) clearTimeout(toastTimer);
      if (syncRetryTimer) clearTimeout(syncRetryTimer);
      pendingSyncDesign = null;
      clearBoards();
      design = null;
      comments = [];
      win.removeEventListener("message", onMessage);
      doc.removeEventListener("keydown", onDocKeyDown);
      win.removeEventListener("keydown", onWinKeyDown);
      win.removeEventListener("keyup", onWinKeyUp);
      win.removeEventListener("blur", onWinBlur);
      root.remove();
    },
  };
}
