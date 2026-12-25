import { type Comment, type CommentStatus, isOpen } from "../../shared/canvas/design";
import { commentsPrompt } from "../../shared/canvas/prompts";
import type { ArtboardView, DesignSummary, DesignView } from "../../shared/canvas/rpc";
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
import { fileToBase64 } from "./files";
import { icon } from "./icons";
import {
  bounds,
  centerOn,
  DEFAULT_PAGE_HEIGHT,
  fitView,
  layoutBoards,
  MAX_PAGE_HEIGHT,
  stepZoom,
  type View,
  zoomAt,
} from "./layout";
import { buildSrcdoc } from "./runtime";
import { applyTheme, CANVAS_CSS } from "./styles";
import { COMPARE_OPACITIES } from "../../shared/canvas/view";
import { describeError } from "./types";
import {
  buildShortcutsModal,
  createCanvasDom,
  type AgentStatus,
  type Board,
  type CanvasApi,
  type CanvasHandle,
  type CanvasOptions,
  type DesignList,
  type Popover,
  type Translate,
} from "./canvas-dom";
import { createDeliverController } from "./deliver-panel";
import { createFeedController } from "./canvas-feeds";
import { createCanvasHistory } from "./canvas-history";
import { createTweaksController } from "./canvas-tweaks";
import { createPresentationInk, INK_PALETTE, type PresentationInkTool } from "./presentation-ink";
import { computeStoryOrder, renderEdgesSvg } from "./spatial-flow";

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
    if (menu) closeMenu();
    else openMenu();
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
  const zoomOut = button(t("zoomOut"), "minus", () => zoomStep(-1), "dc-btn dc-icon");
  const zoomLabel = el("span", "dc-zoom", "100%");
  const zoomIn = button(t("zoomIn"), "plus", () => zoomStep(1), "dc-btn dc-icon");
  const fitButton = button(t("fit"), "fit", () => fit(), "dc-btn dc-icon");
  const readableButton = button(t("readable"), null, () => readableView(), "dc-btn");
  const overviewButton = button(t("overview"), null, () => restoreOverview(), "dc-btn");
  const guidesButton = button(t("guides"), "grid", () => setGuides(!guides), "dc-btn dc-icon");
  const grayscaleButton = button(t("grayscale"), "contrast", () => setGrayscale(!grayscale), "dc-btn dc-icon");
  grayscaleButton.dataset.testid = "design-canvas-grayscale";
  grayscaleButton.setAttribute("aria-pressed", "false");
  const storyButton = button(t("storyToggle"), "story", () => toggleStory(), "dc-btn");
  storyButton.dataset.testid = "design-canvas-story";
  storyButton.setAttribute("aria-pressed", "false");
  const laserButton = button(t("inkLaser"), "laser", () => toggleInkTool("laser"), "dc-btn dc-icon");
  laserButton.dataset.testid = "design-canvas-laser";
  laserButton.setAttribute("aria-pressed", "false");
  const penButton = button(t("inkPen"), "pen", () => toggleInkTool("pen"), "dc-btn dc-icon");
  penButton.dataset.testid = "design-canvas-pen";
  penButton.setAttribute("aria-pressed", "false");
  const shortcutsButton = button(`${t("shortcutsTitle")} (?)`, "help", () => openShortcuts(), "dc-btn dc-icon");
  const deliverButton = button(t("deliver"), "send", () => deliver.toggle(), "dc-btn dc-icon");
  deliverButton.dataset.testid = "design-canvas-deliver";
  const status = el("span", "dc-status");
  // One toolbar button opens and closes the review stream.
  const panelButton = button(t("panel"), "sliders", () => togglePanel(), "dc-btn dc-icon");
  panelButton.dataset.testid = "design-canvas-panel";
  if (!options.embedded && !options.embeddedWorkspace) toolbar.append(picker, el("span", "dc-sep"));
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
    guidesButton,
    grayscaleButton,
    ...(options.embeddedWorkspace ? [] : [deliverButton]),
    el("span", "dc-spacer"),
    gestureHint,
    status,
    ...(options.embeddedWorkspace ? [] : [panelButton]),
    shortcutsButton,
  );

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
  viewport.append(world, previewPill, interactPill, storyBar, inkBar);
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
    // Keep the stage view controls (preview, zoom, fit, guides, shortcuts), hide only the duplicate review drawer.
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
  let view: View = { x: 48, y: 48, zoom: 1 };
  let userMoved = false;
  let mode: CanvasMode = "comment";
  let unmovableToastAt = 0;
  let guides = false;
  let grayscale = false;
  let showResolved = false;
  let structureOpen = false;
  /** A send the user asked for while the agent was working; it goes out once the agent is idle. */
  let queuedSend = false;
  /** Unsent text of new comments, by artboard and element, so switching targets keeps the draft. */
  const commentDrafts = new Map<string, string>();
  /** The latest agent update on this design, shown at the top of the review stream until dismissed. */
  let updateNotice: { version: string; items: Array<{ number: number; resolution: string }> } | null = null;
  /** What the Move tool has selected, as the Properties panel shows it. */
  let selection: { boardId: string; node: Selection } | null = null;
  /** Tree rows the user folded: an artboard id, or artboard id and element id. */
  const folded = new Set<string>();
  let menu: HTMLDivElement | null = null;
  let popover: { state: Popover; node: HTMLDivElement } | null = null;
  let agentStatus: AgentStatus = null;
  let sending = false;
  /** While the agent draws a new design: the designs there were before, so the new one can be shown. */
  let expectingNew: Set<string> | null = null;
  let pendingFocusBoardId: string | null = null;
  let spaceHeld = false;
  let interactHeld = false;
  let banner: HTMLDivElement | null = null;
  let empty: HTMLDivElement | null = null;
  let modal: HTMLDivElement | null = null;
  let toastTimer: ReturnType<typeof setTimeout> | null = null;
  let syncRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingSyncDesign: DesignView | null = null;
  let layoutQueued = false;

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
    titleOf,
    toast,
    closeMenu,
    exportFromMenu,
    importFromFile,
    renameDesignTo,
    deleteDesignAction,
  });

  const history = createCanvasHistory({
    api,
    t,
    boards,
    getSlug: () => slug,
    post,
    toast,
    loadDesign,
    setBoardPosition,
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
    isBusy: () => popoverEditing() || [...boards.values()].some((board) => board.editing),
    loadList,
    loadDesign,
  });

  // ---- Small helpers -----------------------------------------------------------------------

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

  function viewportSize(): { width: number; height: number } {
    return { width: viewport.clientWidth, height: viewport.clientHeight };
  }

  /** A box inside a board's page, in viewport pixels. */
  function toScreen(boardId: string, rect: { x: number; y: number; width: number; height: number }) {
    const placed = boards.get(boardId)?.placed;
    if (!placed) return null;
    return {
      x: view.x + (placed.x + rect.x) * view.zoom,
      y: view.y + (placed.y + rect.y) * view.zoom,
      width: rect.width * view.zoom,
      height: rect.height * view.zoom,
    };
  }

  // ---- View --------------------------------------------------------------------------------

  let sentZoom = 0;
  let zoomQueued = false;
  function sendZoom(): void {
    zoomQueued = false;
    if (sentZoom === view.zoom) return;
    sentZoom = view.zoom;
    broadcast({ type: "zoom", zoom: view.zoom });
  }

  function applyView(): void {
    if (!zoomQueued && sentZoom !== view.zoom) {
      zoomQueued = true;
      win!.requestAnimationFrame(sendZoom);
    }
    world.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.zoom})`;
    zoomLabel.textContent = `${Math.round(view.zoom * 100)}%`;
    // Counter-scaled titles overlap into unreadable rows when zoomed far out (e.g. a 40-artboard design at 5%).
    const showLabels = view.zoom >= 0.22;
    for (const board of boards.values()) {
      board.label.style.transform = `scale(${showLabels ? 1 / view.zoom : 1})`;
      board.label.style.opacity = showLabels ? "1" : "0";
    }
    positionPopover();
  }

  let viewAnimRaf = 0;
  function cancelViewAnim(): void {
    if (viewAnimRaf && win) {
      win.cancelAnimationFrame(viewAnimRaf);
      viewAnimRaf = 0;
    }
  }
  function animateView(target: View, durationMs = 380): void {
    cancelViewAnim();
    const reduced = typeof win?.matchMedia === "function" && win.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reduced || durationMs <= 0 || !win) {
      setView(target, true);
      return;
    }
    const start: View = { ...view };
    const t0 = performance.now();
    const step = (now: number) => {
      const p = Math.min(1, (now - t0) / durationMs);
      const ease = 1 - Math.pow(1 - p, 3);
      view = {
        x: start.x + (target.x - start.x) * ease,
        y: start.y + (target.y - start.y) * ease,
        zoom: start.zoom + (target.zoom - start.zoom) * ease,
      };
      userMoved = true;
      pendingFocusBoardId = null;
      applyView();
      if (p < 1 && !destroyed) viewAnimRaf = win!.requestAnimationFrame(step);
      else viewAnimRaf = 0;
    };
    viewAnimRaf = win.requestAnimationFrame(step);
  }

  function setView(next: View, byUser: boolean): void {
    cancelViewAnim();
    view = next;
    if (byUser) {
      userMoved = true;
      pendingFocusBoardId = null;
    }
    applyView();
  }

  // ---- Presentation Ink (Laser Pointer & Drawing Pen) & Progressive Storytelling -----------

  let storyActive = false;
  let storySequence: string[] = [];
  let storyVisited: string[] = [];
  let storyCursor = 0;
  let storyRevealed = new Set<string>();
  let newestEdgeId: string | null = null;

  const ink = createPresentationInk(viewport, doc, {
    onChange() { renderInkBar(); },
  });

  function toggleInkTool(next: PresentationInkTool): void {
    const target: PresentationInkTool = ink.getTool() === next ? "off" : next;
    ink.setTool(target);
  }

  function renderInkBar(): void {
    const activeTool = ink.getTool();
    laserButton.classList.toggle("dc-on", activeTool === "laser");
    laserButton.setAttribute("aria-pressed", String(activeTool === "laser"));
    penButton.classList.toggle("dc-on", activeTool === "pen" || activeTool === "highlighter");
    penButton.setAttribute("aria-pressed", String(activeTool === "pen" || activeTool === "highlighter"));
    inkBar.hidden = activeTool === "off" && !ink.hasStrokes();
    inkBar.replaceChildren();
    if (inkBar.hidden) return;
    const laserMini = button(t("inkLaser"), "laser", () => toggleInkTool("laser"), `dc-btn${activeTool === "laser" ? " dc-on" : ""}`);
    const penMini = button(t("inkPen"), "pen", () => toggleInkTool("pen"), `dc-btn${activeTool === "pen" ? " dc-on" : ""}`);
    const hlMini = button(t("inkHighlighter"), null, () => toggleInkTool("highlighter"), `dc-btn${activeTool === "highlighter" ? " dc-on" : ""}`);
    inkBar.append(laserMini, penMini, hlMini);
    if (activeTool === "pen" || activeTool === "highlighter") {
      inkBar.append(el("span", "dc-sep"));
      for (const hex of INK_PALETTE) {
        const sw = el("button", `dc-ink-swatch${ink.getColor() === hex ? " dc-on" : ""}`);
        sw.type = "button";
        sw.style.backgroundColor = hex;
        sw.setAttribute("aria-label", hex);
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

  function boardCameraFor(boardId: string): View | null {
    const board = boards.get(boardId);
    if (!board?.placed) return null;
    const { width, height } = viewportSize();
    const padX = 88;
    const padY = 96;
    const fitW = (width - padX * 2) / Math.max(board.placed.width, 1);
    const fitH = (height - padY * 2) / Math.max(Math.min(board.placed.height, 960), 1);
    const zoom = Math.max(0.28, Math.min(1.08, Math.min(fitW, fitH)));
    return {
      zoom,
      x: (width - board.placed.width * zoom) / 2 - board.placed.x * zoom,
      y: Math.max(40, (height - Math.min(board.placed.height, 960) * zoom) / 2) - board.placed.y * zoom,
    };
  }

  function renderSpatialEdges(): void {
    const connections = design?.manifest?.connections ?? [];
    const rects = new Map<string, { x: number; y: number; width: number; height: number }>();
    for (const [id, b] of boards) {
      if (b.placed) rects.set(id, b.placed);
    }
    const activeId = storyActive ? (storyVisited[storyCursor] ?? null) : null;
    renderEdgesSvg({
      svg: edgesSvg,
      doc,
      rects,
      connections,
      storyActive,
      revealedIds: storyRevealed,
      activeBoardId: activeId,
      newestEdgeId,
      dark: darkTheme,
      onSelectTarget(targetId, edgeId) {
        if (storyActive) {
          revealAndFocusStoryBoard(targetId, edgeId);
        } else {
          const cam = boardCameraFor(targetId);
          if (cam) animateView(cam, 360);
          else focusBoard(targetId);
        }
      },
    });
    for (const [id, b] of boards) {
      b.wrap.classList.toggle("dc-story-hidden", storyActive && !storyRevealed.has(id));
      b.wrap.classList.toggle("dc-story-active", storyActive && id === activeId);
    }
  }

  function revealAndFocusStoryBoard(boardId: string, viaEdgeId: string | null = null): void {
    if (!boards.has(boardId)) return;
    storyRevealed.add(boardId);
    newestEdgeId = viaEdgeId;
    const existingIdx = storyVisited.indexOf(boardId);
    if (existingIdx >= 0 && existingIdx <= storyCursor) {
      storyCursor = existingIdx;
    } else {
      storyVisited = [...storyVisited.slice(0, storyCursor + 1), boardId];
      storyCursor = storyVisited.length - 1;
    }
    renderSpatialEdges();
    renderStoryBar();
    const cam = boardCameraFor(boardId);
    if (cam) animateView(cam, 420);
  }

  function stepStory(delta: 1 | -1): void {
    if (!storyActive) return;
    if (delta < 0) {
      if (storyCursor <= 0) return;
      storyCursor -= 1;
      newestEdgeId = null;
      const targetId = storyVisited[storyCursor]!;
      renderSpatialEdges();
      renderStoryBar();
      const cam = boardCameraFor(targetId);
      if (cam) animateView(cam, 360);
      return;
    }
    if (storyCursor < storyVisited.length - 1) {
      storyCursor += 1;
      newestEdgeId = null;
      const targetId = storyVisited[storyCursor]!;
      renderSpatialEdges();
      renderStoryBar();
      const cam = boardCameraFor(targetId);
      if (cam) animateView(cam, 380);
      return;
    }
    const curId = storyVisited[storyCursor];
    const connections = design?.manifest?.connections ?? [];
    const outgoing = connections.filter((c) => c.from === curId && !storyRevealed.has(c.to));
    if (outgoing.length > 0) {
      revealAndFocusStoryBoard(outgoing[0]!.to, outgoing[0]!.id);
      return;
    }
    const nextUnvisited = storySequence.find((id) => !storyRevealed.has(id));
    if (nextUnvisited) {
      const edge = connections.find((c) => c.to === nextUnvisited && storyRevealed.has(c.from));
      revealAndFocusStoryBoard(nextUnvisited, edge?.id ?? null);
    } else {
      const { width, height } = viewportSize();
      animateView(fitView(contentBounds(), width, height), 420);
    }
  }

  function renderStoryBar(): void {
    storyButton.classList.toggle("dc-on", storyActive);
    storyButton.setAttribute("aria-pressed", String(storyActive));
    storyBar.hidden = !storyActive;
    storyBar.replaceChildren();
    if (!storyActive) return;

    const curId = storyVisited[storyCursor] ?? storySequence[0] ?? null;
    const curBoard = curId ? boards.get(curId) : null;
    const connections = design?.manifest?.connections ?? [];
    const outgoing = curId ? connections.filter((c) => c.from === curId) : [];
    const hasMoreUnrevealed = storySequence.some((id) => !storyRevealed.has(id)) || storyCursor < storyVisited.length - 1;

    const prevBtn = button(t("storyPrev"), "arrowLeft", () => stepStory(-1), "dc-btn");
    prevBtn.disabled = storyCursor <= 0;
    const pos = el(
      "span",
      "dc-story-pos",
      `${storyRevealed.size}/${storySequence.length} · ${curBoard?.view.title ?? curId ?? ""}`,
    );
    storyBar.append(prevBtn, pos);

    if (outgoing.length >= 2) {
      for (const edge of outgoing.slice(0, 3)) {
        const targetBoard = boards.get(edge.to);
        const label = edge.label || targetBoard?.view.title || edge.to;
        const bBtn = button(`${t("storyBranchPrefix")}: ${label}`, "arrowRight", () => revealAndFocusStoryBoard(edge.to, edge.id), "dc-btn dc-story-branch");
        storyBar.append(bBtn);
      }
    } else {
      const nextBtn = button(hasMoreUnrevealed ? t("storyNext") : t("storyOverview"), "arrowRight", () => stepStory(1), "dc-btn dc-primary");
      storyBar.append(nextBtn);
    }

    storyBar.append(
      el("span", "dc-sep"),
      button(t("storyOverview"), "fit", () => {
        const { width, height } = viewportSize();
        animateView(fitView(contentBounds(), width, height), 400);
      }, "dc-btn"),
      button(t("storyReset"), "reopen", () => {
        if (storySequence.length === 0) return;
        storyRevealed = new Set([storySequence[0]!]);
        storyVisited = [storySequence[0]!];
        storyCursor = 0;
        newestEdgeId = null;
        renderSpatialEdges();
        renderStoryBar();
        const cam = boardCameraFor(storySequence[0]!);
        if (cam) animateView(cam, 380);
      }, "dc-btn"),
      button(t("storyExit"), "close", () => toggleStory(false), "dc-btn"),
    );
  }

  function toggleStory(force?: boolean): void {
    const next = force ?? !storyActive;
    storyActive = next;
    if (!storyActive) {
      newestEdgeId = null;
      renderSpatialEdges();
      renderStoryBar();
      return;
    }
    const ids = design?.artboards.map((a) => a.id) ?? [];
    if (ids.length === 0) {
      storyActive = false;
      renderStoryBar();
      return;
    }
    storySequence = computeStoryOrder(ids, design?.manifest?.connections ?? [], design?.manifest?.storyOrder);
    storyRevealed = new Set([storySequence[0]!]);
    storyVisited = [storySequence[0]!];
    storyCursor = 0;
    newestEdgeId = null;
    renderSpatialEdges();
    renderStoryBar();
    const cam = boardCameraFor(storySequence[0]!);
    if (cam) animateView(cam, 420);
  }

  function contentBounds() {
    return bounds([...boards.values()].flatMap((board) => (board.placed ? [board.placed] : [])));
  }

  // Readable view: one artboard at a human-readable size (down to 1x for phone frames), top-aligned and
  // centered horizontally. The previous view is kept so "overview" restores exactly how it looked before.
  let readableReturn: View | null = null;
  function centeredBoard(): Board | null {
    const selected = selection ? boards.get(selection.boardId) : undefined;
    if (selected?.placed) return selected;
    const { width, height } = viewportSize();
    const cx = (width / 2 - view.x) / view.zoom, cy = (height / 2 - view.y) / view.zoom;
    let best: Board | null = null, bestDistance = Infinity;
    for (const board of boards.values()) {
      const placed = board.placed;
      if (!placed) continue;
      const distance = Math.hypot(placed.x + placed.width / 2 - cx, placed.y + placed.height / 2 - cy);
      if (distance < bestDistance) { bestDistance = distance; best = board; }
    }
    return best;
  }
  function readableView(): void {
    const board = centeredBoard();
    if (!board?.placed) { fit(); return; }
    const { width } = viewportSize();
    const placed = board.placed;
    if (!readableReturn) readableReturn = view;
    const zoom = Math.max(0.35, Math.min(1.25, (width - 48) / placed.width));
    setView({ x: (width - placed.width * zoom) / 2 - placed.x * zoom, y: 24 - placed.y * zoom, zoom }, true);
    readableButton.classList.add("dc-on");
    overviewButton.classList.add("dc-on");
  }
  function restoreOverview(): void {
    if (readableReturn) { setView(readableReturn, false); readableReturn = null; }
    else fit();
    readableButton.classList.remove("dc-on");
    overviewButton.classList.remove("dc-on");
  }
  function fit(): void {
    const { width, height } = viewportSize();
    setView(fitView(contentBounds(), width, height), false);
    userMoved = false;
    readableReturn = null;
    readableButton.classList.remove("dc-on");
    overviewButton.classList.remove("dc-on");
  }

  function zoomStep(direction: 1 | -1): void {
    const { width, height } = viewportSize();
    setView(zoomAt(view, stepZoom(view.zoom, direction), width / 2, height / 2), true);
  }

  function wheel(deltaX: number, deltaY: number, zoom: boolean, px: number, py: number): void {
    if (zoom) {
      const step = Math.max(-60, Math.min(60, deltaY));
      setView(zoomAt(view, view.zoom * Math.exp(-step * 0.01), px, py), true);
    } else {
      setView({ ...view, x: view.x - deltaX, y: view.y - deltaY }, true);
    }
  }

  function relayout(): void {
    layoutQueued = false;
    if (!design?.manifest) return;
    const order = design.artboards.map((artboard) => boards.get(artboard.id)).filter((b): b is Board => !!b);
    const placed = layoutBoards(
      order.map((board) => ({
        id: board.view.id,
        width: board.view.width,
        height: board.height,
        ...(board.view.group !== undefined ? { group: board.view.group } : {}),
        ...(board.view.x !== undefined && board.view.y !== undefined ? { x: board.view.x, y: board.view.y } : {}),
      })),
    );
    for (const rect of placed) {
      const board = boards.get(rect.id);
      if (!board) continue;
      board.placed = rect;
      Object.assign(board.wrap.style, {
        left: `${rect.x}px`,
        top: `${rect.y}px`,
        width: `${rect.width}px`,
        height: `${rect.height}px`,
      });
      if (board.frame) board.frame.style.height = `${rect.height}px`;
      if (board.picture) board.picture.style.height = `${rect.height}px`;
    }
    if (pendingFocusBoardId) {
      const targetId = pendingFocusBoardId;
      if (boards.get(targetId)?.placed) {
        pendingFocusBoardId = null;
        focusBoard(targetId);
        return;
      }
    }
    if (!userMoved) fit();
    else applyView();
    renderSpatialEdges();
    if (storyActive) renderStoryBar();
  }

  function queueLayout(): void {
    if (layoutQueued) return;
    layoutQueued = true;
    win!.requestAnimationFrame(relayout);
  }

  // ---- Boards ------------------------------------------------------------------------------

  /** The image artboard that carries this page's implementation, when one is paired with it. */
  function compareImage(artboard: ArtboardView): ArtboardView | null {
    // A picture is the implementation itself; only a page has one laid over it.
    if (artboard.kind === "image") return null;
    return design?.artboards.find((candidate) => candidate.kind === "image" && candidate.pairWith === artboard.id) ?? null;
  }

  /** Points the overlay at this board's paired image, or removes it when there is none. */
  function refreshCompare(board: Board): void {
    const src = compareImage(board.view)?.image ?? null;
    // Another image, or none at all, closes the compare: a stale opacity would otherwise carry over.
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
    // Closed means out of the paint and the accessibility tree, not merely transparent.
    overlay.hidden = board.compare === 0;
    overlay.style.opacity = String(COMPARE_OPACITIES[board.compare] ?? 0);
  }

  function boardLabel(board: Board): void {
    const { view: artboard } = board;
    board.label.innerHTML = "";
    const size = artboard.height ? `${artboard.width} × ${artboard.height}` : `${artboard.width}`;
    // The count of what the hovered tweak drives sits by the name, where a long label can't push it off.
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
    toggle.append(doc.createTextNode(step === 0 ? t("compare") : `${t("compare")} ${Math.round(COMPARE_OPACITIES[step]! * 100)}%`));
    // The label drags the artboard in the Move tool; the toggle must not start that drag.
    toggle.addEventListener("pointerdown", (event) => event.stopPropagation());
    toggle.addEventListener("click", (event) => {
      event.stopPropagation();
      board.compare = (board.compare + 1) % COMPARE_OPACITIES.length;
      refreshCompare(board);
      boardLabel(board);
    });
    board.label.append(toggle);
  }

  /** Shows why a board has nothing to draw: a page that could not be read, or an image that is gone. */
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
          // Without a fixed height the picture's own ratio decides; the contract always gives one.
          if (board.view.height || created.naturalWidth <= 0) return;
          const height = Math.min(
            MAX_PAGE_HEIGHT,
            Math.max(120, Math.round((board.view.width * created.naturalHeight) / created.naturalWidth)),
          );
          if (Math.abs(height - board.height) < 1) return;
          board.height = height;
          queueLayout();
        });
        // A picture has no elements: a click only picks the artboard, as its title does.
        created.addEventListener("click", () => {
          if (mode !== "move" && mode !== "hand") focusBoard(board.view.id);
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
      // No allow-same-origin: the design runs in an opaque origin and cannot reach Paseo.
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
    label.addEventListener("pointerdown", (event) => startBoardDrag(board, event));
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
    if (structureChanged) queueLayout();
    if (selection && !boards.has(selection.boardId)) selection = null;
    if (structureChanged) renderTree();
    return structureChanged;
  }

  function focusBoard(boardId: string): void {
    const board = boards.get(boardId);
    if (!board?.placed) {
      pendingFocusBoardId = boardId;
      return;
    }
    pendingFocusBoardId = null;
    for (const other of boards.values()) other.wrap.classList.toggle("dc-focus", other === board);
    const { width, height } = viewportSize();
    const top = { ...board.placed, height: Math.min(board.placed.height, height / view.zoom) };
    setView(centerOn(view, top, width, height), true);
    setTimeout(() => board.wrap.classList.remove("dc-focus"), 1600);
  }

  // ---- Delivery ----------------------------------------------------------------------------

  /** What the delivery panel and the top bar button say about the publish state. */
  // ---- Pins and comments -------------------------------------------------------------------

  function visibleComments(): Comment[] {
    return comments.filter((comment) => showResolved || isOpen(comment));
  }

  /** Every page and artboard of the design with its title, so Preview can name a link's target. */
  function linkTitles(): LinkTitle[] {
    return (design?.artboards ?? []).flatMap((artboard) => [
      { file: artboard.file, title: artboard.title },
      { artboard: artboard.id, title: artboard.title },
    ]);
  }

  function sendPins(): void {
    const selectedId = popover?.state.kind === "existing" ? popover.state.id : null;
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

  function pending(): Comment[] {
    return comments.filter((comment) => comment.status === "pending");
  }

  function renderSide(): void {
    streamFeed.innerHTML = "";
    if (updateNotice) {
      const card = el("div", "dc-update");
      card.dataset.testid = "design-canvas-update";
      const head = el("div", "dc-update-head");
      head.append(
        el("span", "dc-update-title", updateNotice.items.length
          ? t("updateArrived", { count: String(updateNotice.items.length) })
          : t("updateArrivedPlain")),
      );
      const dismiss = button(t("close"), "close", () => {
        updateNotice = null;
        renderSide();
      }, "dc-btn dc-icon");
      dismiss.dataset.testid = "design-canvas-update-dismiss";
      head.append(dismiss);
      card.append(head);
      if (updateNotice.items.length) {
        const list = el("ul", "dc-update-list");
        for (const item of updateNotice.items) list.append(el("li", "dc-update-item", `#${item.number} ✓ ${item.resolution}`));
        card.append(list);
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

  function commentCard(comment: Comment): HTMLElement {
    const item = el("div", "dc-item");
    item.dataset.comment = comment.id;
    if (popover?.state.kind === "existing" && popover.state.id === comment.id) item.classList.add("dc-on");
    const head = el("div", "dc-item-head");
    const artboard = design?.artboards.find((candidate) => candidate.id === comment.anchor.artboardId);
    head.append(el("span", `dc-num ${comment.status}`, String(comment.number)), el("span", "", artboard?.title ?? comment.anchor.artboardId));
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

  async function changeCommentStatus(comment: Comment, status: CommentStatus): Promise<void> {
    if (!slug) return;
    try {
      const updated = await api.updateComment(slug, comment.id, { status });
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
      if (popover?.state.kind === "existing" && popover.state.id === comment.id) closePopover();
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
    if (popover?.state.kind === "existing" && !comments.some((comment) => popover?.state.kind === "existing" && comment.id === popover.state.id)) {
      closePopover();
    } else if (popover?.state.kind === "existing") {
      renderPopover();
    }
  }

  function revealComment(id: string, editing = false): void {
    const comment = comments.find((candidate) => candidate.id === id);
    if (!comment) return;
    const board = boards.get(comment.anchor.artboardId);
    if (!board?.placed) return;
    const { width, height } = viewportSize();
    const rect = comment.anchor.rect;
    setView(centerOn(view, { x: board.placed.x + rect.x, y: board.placed.y + rect.y, width: rect.width, height: rect.height }, width, height), true);
    openPopover({ kind: "existing", id, boardId: board.view.id, viewport: rect, editing });
  }

  // ---- Popover -----------------------------------------------------------------------------

  function closePopover(clearSelection = true): void {
    if (!popover) return;
    popover.node.remove();
    popover = null;
    if (clearSelection) broadcast({ type: "clear-selection" });
    sendPins();
    renderSide();
  }

  function openPopover(state: Popover): void {
    popover?.node.remove();
    popover = { state, node: el("div", "dc-popover") };
    popover.node.dataset.testid = "design-canvas-popover";
    popover.node.addEventListener("pointerdown", (event) => event.stopPropagation());
    popover.node.addEventListener("wheel", (event) => event.stopPropagation());
    viewport.append(popover.node);
    renderPopover();
    sendPins();
    renderSide();
  }

  function positionPopover(): void {
    if (!popover) return;
    const screen = toScreen(popover.state.boardId, popover.state.viewport);
    if (!screen) return;
    const { width, height } = viewportSize();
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
        fail(error);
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

  function formatPickedTarget(picked: Popover extends infer _ ? { dcId?: string; tag: string; text: string; rect: { width: number; height: number } } : never): string {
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

  let carryDraft: string | null = null;

  function stepPick(boardId: string, delta: 1 | -1): void {
    const board = boards.get(boardId);
    if (!board) return;
    const area = popover?.node.querySelector<HTMLTextAreaElement>(".dc-textarea");
    carryDraft = area?.value ?? null;
    post(board, { type: "pick-step", delta });
  }

  function renderPopover(): void {
    if (!popover) return;
    const { state, node } = popover;
    node.innerHTML = "";
    if (state.kind === "new") {
      const head = el("div", "dc-popover-head");
      const targetText = formatPickedTarget(state.picked);
      const targetSpan = el("span", "dc-popover-target", targetText);
      targetSpan.title = state.picked.dcId || state.picked.text || state.picked.path;
      const sizeSpan = el("span", "dc-popover-size", `${Math.round(state.picked.rect.width)}×${Math.round(state.picked.rect.height)}`);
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
        composer(initialDraft, t("addComment"), async (text) => {
          if (!slug) return;
          const comment = await api.addComment(slug, text, { artboardId: state.boardId, ...state.picked });
          commentDrafts.delete(draftKey);
          comments = [...comments, comment];
          closePopover();
          refreshComments();
        }, closePopover, {
          focus: true,
          onInput: (value) => {
            if (value) commentDrafts.set(draftKey, value);
            else commentDrafts.delete(draftKey);
          },
        }),
      );
    } else {
      const comment = comments.find((candidate) => candidate.id === state.id);
      if (!comment) return;
      const head = el("div", "dc-popover-head");
      head.append(el("span", `dc-num ${comment.status}`, String(comment.number)), el("b", "", t(`status_${comment.status}`)));
      head.append(el("span", "dc-spacer"), button(t("close"), "close", closePopover, "dc-btn dc-icon"));
      node.append(head);
      const anchorChip = el("div", "dc-popover-anchor", formatPickedTarget(comment.anchor));
      anchorChip.title = comment.anchor.dcId || comment.anchor.text || comment.anchor.path;
      node.append(anchorChip);
      if (state.editing) {
        node.append(
          composer(comment.body, t("save"), async (text) => {
            if (!slug) return;
            // An edited comment the agent already saw goes out again with the next batch.
            const patch = comment.status === "sent" ? { body: text, status: "pending" as const } : { body: text };
            const updated = await api.updateComment(slug, comment.id, patch);
            comments = comments.map((candidate) => (candidate.id === updated.id ? updated : candidate));
            state.editing = false;
            refreshComments();
          }, () => {
            state.editing = false;
            renderPopover();
          }, { focus: true }),
        );
      } else {
        node.append(el("div", "dc-popover-body", comment.body));
        if (comment.resolution) node.append(el("div", "dc-resolution", `✓ ${comment.resolution}`));
        const row = el("div", "dc-row");
        const change = async (patch: { status: CommentStatus }) => {
          if (!slug) return;
          try {
            const updated = await api.updateComment(slug, comment.id, patch);
            comments = comments.map((candidate) => (candidate.id === updated.id ? updated : candidate));
            refreshComments();
          } catch (error) {
            fail(error);
          }
        };
        row.append(
          button(t("delete"), "trash", () => {
            if (!slug) return;
            api.deleteComment(slug, comment.id).then(() => {
              comments = comments.filter((candidate) => candidate.id !== comment.id);
              closePopover();
              refreshComments();
            }, fail);
          }, "dc-btn dc-icon"),
          el("span", "dc-spacer"),
        );
        if (comment.status !== "resolved") {
          row.append(
            button(t("edit"), "edit", () => {
              state.editing = true;
              renderPopover();
            }),
            button(t("resolve"), "check", () => void change({ status: "resolved" })),
          );
        } else {
          row.append(button(t("reopen"), "reopen", () => void change({ status: "pending" })));
        }
        node.append(row);
      }
    }
    positionPopover();
  }

  // ---- Sending -----------------------------------------------------------------------------

  async function sendComments(): Promise<void> {
    const batch = pending();
    if (!slug || !design || batch.length === 0 || sending) return;
    if (sendDisabledReason) { fail(new Error(sendDisabledReason)); return; }
    queuedSend = false;
    sending = true;
    renderSide();
    try {
      await api.sendToAgent(commentsPrompt(slug, design.manifest, batch, design.directory));
      await api.markSent(slug, batch.map((comment) => comment.id));
      const sentIds = new Set(batch.map((comment) => comment.id));
      const now = Date.now();
      comments = comments.map((comment) => (sentIds.has(comment.id) ? { ...comment, status: "sent" as const, sentAt: now } : comment));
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

  // ---- Modes -------------------------------------------------------------------------------

  /** Run shows the page as a prototype; pressing P or Esc again returns to reviewing. */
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
    // Hand: the artboards stop taking the pointer, so a drag anywhere pans
    const panning = mode === "hand" || spaceHeld;
    viewport.classList.toggle("dc-grab", panning);
    world.classList.toggle("dc-panning", panning);
    broadcast({ type: "mode", mode });
    if (mode !== "comment" && mode !== "preview" && popover?.state.kind === "new") closePopover();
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
    if (options.embeddedWorkspace) { side.hidden = true; return; }
    side.hidden = !open;
    panelButton.classList.toggle("dc-on", open);
    tweaks.sendTweakScan();
    sendLayers();
    renderTree();
    if (open) renderSide();
  }

  /** Opens the review stream, or closes it. */
  function togglePanel(): void {
    setSide(side.hidden);
  }

  function closeSide(): void {
    setSide(false);
  }

  /** The structure tree stays folded in the stream until asked for. */
  function toggleStructure(): void {
    structureOpen = !structureOpen;
    structureSection.hidden = !structureOpen;
    structureButton.classList.toggle("dc-on", structureOpen);
    if (!structureOpen) broadcast({ type: "point", id: null });
    sendLayers();
    renderTree();
  }

  // ---- Properties --------------------------------------------------------------------------

  function propertiesShown(): boolean {
    return !side.hidden && structureOpen;
  }

  /** The pages report their named elements and the selection only while the panel is open. */
  function sendLayers(board?: Board): void {
    const on = propertiesShown();
    if (board) post(board, { type: "layers", on });
    else broadcast({ type: "layers", on });
  }

  function selectLayer(board: Board, id: string): void {
    for (const other of boards.values()) if (other !== board && other.ready) post(other, { type: "select", id: null });
    post(board, { type: "select", id });
    // The arrow keys nudge from inside the page, as after a click on the element there.
    board.frame?.focus({ preventScroll: true });
  }

  function onSelection(board: Board, node: Selection | null): void {
    if (node) {
      const before = selection && selection.boardId !== board.view.id ? boards.get(selection.boardId) : undefined;
      if (before?.ready) post(before, { type: "select", id: null });
      selection = { boardId: board.view.id, node };
    } else if (selection?.boardId === board.view.id) selection = null;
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
    } else fold.disabled = true;
    row.append(fold);
    row.addEventListener("click", onClick);
    return row;
  }

  /** Each artboard, and the elements the agent named in it, nested as they are in the page. */
  function renderTree(reveal = false): void {
    if (!propertiesShown()) return;
    const scroll = tree.scrollTop;
    // The focused fold button goes with the rows; keep the keys on the canvas.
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
        const list = children.get(node.parent) ?? [];
        list.push(index);
        children.set(node.parent, list);
      });
      const head = treeRow(0, artboard.id, nodes.length > 0, () => focusBoard(artboard.id));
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
      for (const root of children.get(-1) ?? []) add(root, 1);
    }
    if (named === 0 && (design?.artboards.length ?? 0) > 0) tree.append(el("div", "dc-side-empty", t("noLayers")));
    if (hadFocus) root.focus({ preventScroll: true });
    // The properties below the tree take room from it, so lay them out before revealing the row.
    renderProps();
    tree.scrollTop = scroll;
    if (reveal) tree.querySelector<HTMLElement>(".dc-tree-row.dc-on")?.scrollIntoView?.({ block: "nearest" });
  }

  /** The selected element's box, text and the styles worth knowing, leaving out the defaults. */
  function renderProps(): void {
    props.innerHTML = "";
    props.hidden = !selection;
    if (!selection) return;
    const { node } = selection;
    // 13.3333px reads as 13.3px
    const style = (name: string) => (node.styles[name] ?? "").replace(/\d+\.\d{2,}/g, (n) => String(Math.round(Number(n) * 10) / 10));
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
    const blank = (value: string) => !value || /^(0px\s*)+$/.test(value) || value === "rgba(0, 0, 0, 0)" || value === "transparent";
    row("propPosition", `${round(node.rect.x)}, ${round(node.rect.y)}`);
    row("propSize", `${round(node.rect.width)} × ${round(node.rect.height)}`);
    row("propText", node.text);
    const family = (style("font-family").split(",")[0] ?? "").replace(/["']/g, "").trim();
    row("propFont", [family, style("font-size"), style("font-weight")].filter(Boolean).join(" · "));
    if (style("line-height") !== "normal") row("propLineHeight", style("line-height"));
    row("propColor", style("color"), style("color"));
    if (!blank(style("background-color"))) row("propBackground", style("background-color"), style("background-color"));
    if (!blank(style("padding"))) row("propPadding", style("padding"));
    if (!blank(style("margin"))) row("propMargin", style("margin"));
    if (!blank(style("border-radius"))) row("propRadius", style("border-radius"));
    if (style("opacity") && style("opacity") !== "1") row("propOpacity", style("opacity"));
    row("propDisplay", style("display"));
    props.append(head, grid);
  }

  function handleKey(key: string, meta: boolean, shift: boolean): boolean {
    if (meta && (key === "=" || key === "+")) zoomStep(1);
    else if (meta && key === "-") zoomStep(-1);
    else if (meta && key === "0") fit();
    else if (shift && (key === "G" || key === "g")) setGuides(!guides);
    else if (shift && (key === "M" || key === "m")) setGrayscale(!grayscale);
    else if (meta && (key === "z" || key === "Z")) void (shift ? history.redo() : history.undo());
    else if (!meta && !shift && key.toLowerCase() === "p") togglePreview();
    else if (!meta && !shift && key.toLowerCase() === "s") toggleStory();
    else if (!meta && !shift && key.toLowerCase() === "l") toggleInkTool("laser");
    else if (!meta && !shift && key.toLowerCase() === "d") toggleInkTool("pen");
    else if (!meta && !shift && key.toLowerCase() === "c" && (ink.getTool() !== "off" || ink.hasStrokes())) ink.clear();
    else if (!meta && storyActive && key === "ArrowRight") stepStory(1);
    else if (!meta && storyActive && key === "ArrowLeft") stepStory(-1);
    else if (!meta && !shift && key === "0" && storyActive) {
      const { width, height } = viewportSize();
      animateView(fitView(contentBounds(), width, height), 380);
    }
    else if (!meta && key === "?") openShortcuts();
    else if (key === "Escape") {
      if (ink.getTool() !== "off") ink.setTool("off");
      else if (storyActive) toggleStory(false);
      else if (menu) closeMenu();
      else if (deliver.isOpen()) deliver.close();
      else if (modal) closeModal();
      else if (popover) closePopover();
      else if (mode === "preview") setMode("comment");
      else if (selection) {
        selection = null;
        broadcast({ type: "clear-selection" });
        renderTree();
      } else return false;
    } else return false;
    return true;
  }

  function setBoardPosition(board: Board, position: { x: number; y: number } | null): void {
    const { x: _x, y: _y, ...rest } = board.view;
    board.view = position ? { ...rest, x: position.x, y: position.y } : rest;
    queueLayout();
  }

  /** An artboard's title drags the artboard, unless Pan is held; a click without dragging centres it. */
  function startBoardDrag(board: Board, event: PointerEvent): void {
    if (event.button !== 0) return;
    event.stopPropagation();
    if (!board.placed || mode === "hand") return;
    event.preventDefault();
    const start = { x: board.placed.x, y: board.placed.y };
    const before = board.view.x !== undefined && board.view.y !== undefined ? { x: board.view.x, y: board.view.y } : null;
    const from = { x: event.clientX, y: event.clientY };
    let moved = false;
    board.label.setPointerCapture(event.pointerId);
    world.classList.add("dc-panning");
    const move = (next: PointerEvent) => {
      const dx = (next.clientX - from.x) / view.zoom;
      const dy = (next.clientY - from.y) / view.zoom;
      if (!moved && Math.abs(dx) + Math.abs(dy) < 3 / view.zoom) return;
      moved = true;
      if (!board.placed) return;
      board.placed = { ...board.placed, x: Math.round(start.x + dx), y: Math.round(start.y + dy) };
      board.wrap.style.left = `${board.placed.x}px`;
      board.wrap.style.top = `${board.placed.y}px`;
      positionPopover();
    };
    const up = () => {
      board.label.removeEventListener("pointermove", move);
      board.label.removeEventListener("pointerup", up);
      board.label.removeEventListener("pointercancel", up);
      if (mode !== "hand" && !spaceHeld) world.classList.remove("dc-panning");
      if (!moved) {
        focusBoard(board.view.id);
        return;
      }
      if (!board.placed || !slug) return;
      const after = { x: board.placed.x, y: board.placed.y };
      userMoved = true;
      setBoardPosition(board, after);
      api.moveArtboard(slug, board.view.id, after).then(
        () => {
          history.recordArtboardMove(board.view.id, before, after);
        },
        (error) => {
          setBoardPosition(board, before);
          toast(t("moveFailed", { error: describeError(error) }));
        },
      );
    };
    board.label.addEventListener("pointermove", move);
    board.label.addEventListener("pointerup", up);
    board.label.addEventListener("pointercancel", up);
  }

  // ---- Designs -----------------------------------------------------------------------------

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
    closePopover();
  }

  /** A line over the canvas; "warn" marks a degraded part (such as comments) rather than a failed design. */
  function showBanner(message: string | null, tone: "error" | "warn" = "error"): void {
    banner?.remove();
    banner = null;
    if (!message) return;
    banner = el("div", tone === "warn" ? "dc-banner dc-warn" : "dc-banner", message);
    banner.setAttribute("role", tone === "warn" ? "status" : "alert");
    viewport.append(banner);
  }

  function renderPicker(): void {
    const designs = list?.designs ?? [];
    const current = designs.find((summary) => summary.slug === slug);
    pickerLabel.textContent = current ? (current.error ? `${current.slug} ⚠` : current.title) : "";
    picker.hidden = designs.length === 0;
    if (menu) renderMenu();
  }

  // ---- Design menu -------------------------------------------------------------------------
  // One row per design, by its name; the menu only switches between designs or starts a new one.

  function openMenu(): void {
    closeMenu();
    deliver.close(false);
    menu = el("div", "dc-menu");
    menu.setAttribute("role", "menu");
    menu.dataset.testid = "design-canvas-menu";
    menu.addEventListener("pointerdown", (event) => event.stopPropagation());
    menu.addEventListener("keydown", menuKey);
    root.append(menu);
    renderMenu();
    const at = picker.getBoundingClientRect();
    const box = root.getBoundingClientRect();
    menu.style.left = `${at.left - box.left}px`;
    menu.style.top = `${at.bottom - box.top + 4}px`;
    picker.classList.add("dc-on");
    picker.setAttribute("aria-expanded", "true");
    (menu.querySelector<HTMLElement>(".dc-current .dc-menu-pick") ?? menu.querySelector<HTMLElement>(".dc-menu-pick"))?.focus();
  }

  function closeMenu(): void {
    if (!menu) return;
    menu.remove();
    menu = null;
    picker.classList.remove("dc-on");
    picker.setAttribute("aria-expanded", "false");
  }

  function titleOf(summary: DesignSummary): string {
    return summary.error ? summary.slug : summary.title;
  }

  function menuRow(summary: DesignSummary): HTMLElement {
    const current = summary.slug === slug;
    const item = el("div", "dc-menu-item");
    item.dataset.design = summary.slug;
    item.classList.toggle("dc-current", current);
    const mark = el("span", "dc-menu-icon");
    if (current) mark.innerHTML = icon("check");
    const pick = el("button", "dc-menu-pick");
    pick.type = "button";
    pick.setAttribute("role", "menuitemradio");
    pick.setAttribute("aria-checked", String(current));
    pick.append(mark, el("span", "dc-menu-title", titleOf(summary)));
    pick.addEventListener("click", () => {
      closeMenu();
      void selectDesign(summary.slug);
    });
    item.append(pick);
    return item;
  }

  async function exportFromMenu(summary: DesignSummary): Promise<void> {
    const view = win;
    if (!view) return;
    try {
      const { fileName, base64 } = await api.exportDesign(summary.slug);
      const binary = view.atob(base64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      const url = view.URL.createObjectURL(new view.Blob([bytes], { type: "application/zip" }));
      const link = doc.createElement("a");
      link.href = url;
      link.download = fileName;
      link.style.display = "none";
      root.append(link);
      link.click();
      link.remove();
      setTimeout(() => view.URL.revokeObjectURL(url), 30_000);
      toast(t("designExported", { file: fileName }));
    } catch (error) {
      fail(error);
    }
  }

  function renderMenu(): void {
    if (!menu) return;
    menu.innerHTML = "";
    for (const summary of list?.designs ?? []) menu.append(menuRow(summary));
    menu.append(el("div", "dc-menu-sep"));
    const add = el("button", "dc-menu-pick dc-menu-new");
    add.type = "button";
    add.setAttribute("role", "menuitem");
    const plus = el("span", "dc-menu-icon");
    plus.innerHTML = icon("plus");
    add.append(plus, el("span", "dc-menu-title", t("newDesign")));
    add.addEventListener("click", () => {
      closeMenu();
      openNewDesign();
    });
    // In a row like the designs', so its hover spans the same width.
    const row = el("div", "dc-menu-item");
    row.append(add);
    menu.append(row);
  }

  let importing = false;
  async function importFromFile(): Promise<void> {
    if (importing) return;
    const file = await api.pickZip();
    if (!file) return;
    importing = true;
    try {
      const { slug: imported, title, kept } = await api.importDesign(await fileToBase64(file));
      toast(kept.length ? t("designImportedKept", { title, files: kept.join(", ") }) : t("designImported", { title }));
      await loadList();
      hideEmpty();
      await selectDesign(imported);
    } catch (error) {
      fail(error);
    } finally {
      importing = false;
    }
  }

  async function renameDesignTo(summary: DesignSummary, title: string): Promise<void> {
    try {
      await api.renameDesign(summary.slug, title);
      if (list) list = { ...list, designs: list.designs.map((d) => (d.slug === summary.slug ? { ...d, title } : d)) };
      renderPicker();
      deliver.render();
      await loadList();
    } catch (error) {
      fail(error);
      deliver.render();
    }
  }

  async function deleteDesignAction(summary: DesignSummary, confirm: HTMLButtonElement): Promise<void> {
    if (confirm.disabled) return;
    confirm.disabled = true;
    try {
      const where = await api.deleteDesign(summary.slug);
      deliver.clearAsking();
      toast(t("designDeleted", { title: titleOf(summary), path: where }));
      if (slug === summary.slug) await selectDesign(null);
      await loadList();
      deliver.render();
    } catch (error) {
      confirm.disabled = false;
      fail(error);
    }
  }

  function menuKey(event: KeyboardEvent): void {
    if (!menu) return;
    event.stopPropagation();
    const items = [...menu.querySelectorAll<HTMLElement>(".dc-menu-pick")];
    const at = items.indexOf(doc.activeElement as HTMLElement);
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      items[(at + (event.key === "ArrowDown" ? 1 : items.length - 1)) % items.length]?.focus();
    } else if (event.key === "Escape") {
      event.preventDefault();
      closeMenu();
      picker.focus();
    }
  }

  function showEmpty(): void {
    // The list is polled; keep the card that is up, or a half-typed brief would be lost.
    if (empty) return;
    empty = el("div", "dc-empty");
    empty.append(newDesignCard(false));
    viewport.append(empty);
  }

  function hideEmpty(): void {
    empty?.remove();
    empty = null;
  }

  function newDesignCard(inModal: boolean): HTMLElement {
    const card = el("div", "dc-card");
    card.dataset.testid = "design-canvas-new";
    card.append(el("h2", "", t(inModal ? "newDesignTitle" : "emptyTitle")));
    if (sendDisabledReason) {
      card.append(el("p", "", sendDisabledReason));
      const row = el("div", "dc-row");
      if (inModal) row.append(button(t("cancel"), null, closeModal));
      else row.append(el("span", "dc-hint", t("submitHint")), button(t("importDesign"), "upload", () => void importFromFile()));
      card.append(row);
      return card;
    }
    const area = el("textarea", "dc-textarea");
    const row = el("div", "dc-row");
    const submit = button(t("startDesign"), "sparkles", () => void go(), "dc-btn dc-primary");
    async function go(): Promise<void> {
      const brief = area.value.trim();
      if (!brief || submit.disabled) return;
      submit.disabled = true;
      try {
        await api.startDesign(brief);
        expectingNew = new Set(list?.designs.map((summary) => summary.slug) ?? []);
        closeModal();
        toast(t("startedDesign"));
        area.value = "";
      } catch (error) {
        fail(error);
      } finally {
        submit.disabled = false;
      }
    }
    area.addEventListener("keydown", (event) => {
      event.stopPropagation();
      if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        void go();
      } else if (event.key === "Escape" && inModal) closeModal();
    });
    if (inModal) row.append(el("span", "dc-hint", t("submitHint")), button(t("cancel"), null, closeModal), submit);
    else row.append(el("span", "dc-hint", t("submitHint")), button(t("importDesign"), "upload", () => void importFromFile()), submit);
    card.append(area, row);
    setTimeout(() => area.focus(), 0);
    return card;
  }

  function openNewDesign(): void {
    closeModal();
    modal = el("div", "dc-modal");
    modal.addEventListener("pointerdown", (event) => {
      if (event.target === modal) closeModal();
    });
    modal.append(newDesignCard(true));
    root.append(modal);
  }

  function closeModal(): void {
    modal?.remove();
    modal = null;
    // The canvas holds the shortcuts again; a text field in the card is gone with it.
    if (!destroyed) root.focus({ preventScroll: true });
  }

  /** The modal every shortcut the canvas handles is listed in, opened from the ? key or its button. */
  function openShortcuts(): void {
    closeModal();
    const built = buildShortcutsModal(dom, t, closeModal);
    modal = built.modal;
    root.append(modal);
    built.close.focus();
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
    pendingFocusBoardId = null;
    userMoved = false;
    deliver.resetForDesignSwitch();
    renderPicker();
    renderSide();
    if (!next) return;
    await loadDesign();
  }

  function applyDesign(next: DesignView): void {
    if (destroyed || slug !== next.slug) return;
    const previous = design;
    const previousComments = comments;
    // Our own move or text edit bumps one page; an agent update bumps something we did not write.
    const sameComments =
      next.comments.length === previousComments.length &&
      next.comments.every((comment, index) => {
        const before = previousComments[index];
        return before && comment.id === before.id && comment.status === before.status && comment.resolution === before.resolution;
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
      const resolved = next.comments.filter((comment) => comment.status === "resolved" && comment.resolution && sentIds.has(comment.id));
      updateNotice = {
        version: next.version,
        items: resolved.map((comment) => ({ number: comment.number, resolution: comment.resolution! })),
      };
    }
    // Values the user is still changing win over the saved ones.
    tweaks.onDesignLoaded(next.tweakValues);
    // The design reads fine when only its comments do not; say so without failing the canvas.
    showBanner(
      next.error ?? (next.commentsError ? `${t("comments")}: ${next.commentsError}` : null),
      next.error ? "error" : "warn",
    );
    const tweaksChanged =
      !previous ||
      JSON.stringify(previous.tweakValues) !== JSON.stringify(next.tweakValues) ||
      JSON.stringify(previous.manifest?.tweaks ?? []) !== JSON.stringify(next.manifest?.tweaks ?? []);
    const boardsChanged = next.manifest ? syncBoards(next) : (clearBoards(), true);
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
      if (popoverEditing() || [...boards.values()].some((board) => board.editing)) {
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
    if (changed) renderPicker();
    const slugs = next.designs.map((summary) => summary.slug);
    if (slugs.length === 0) {
      showEmpty();
      if (slug) await selectDesign(null);
      return;
    }
    hideEmpty();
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

  /** Reloading under an open comment box would move it; wait until it closes. */
  function popoverEditing(): boolean {
    return popover?.state.kind === "new" || (popover?.state.kind === "existing" && popover.state.editing);
  }

  // ---- Events ------------------------------------------------------------------------------

  function boardFor(source: unknown): Board | null {
    for (const board of boards.values()) if (board.frame && board.frame.contentWindow === source) return board;
    return null;
  }

  function onMessage(event: MessageEvent): void {
    const board = boardFor(event.source);
    if (!board) return;
    const parsed = fromRuntimeSchema.safeParse(event.data);
    if (!parsed.success) return;
    handle(board, parsed.data);
  }

  function handle(board: Board, message: FromRuntime): void {
    switch (message.type) {
      case "hello":
        post(board, { type: "welcome", rev: RUNTIME_REV, caps: [...HOST_CAPS] });
        break;
      case "ready":
        board.ready = true;
        post(board, { type: "host-options", metaAnnotate: true });
        post(board, { type: "mode", mode });
        if (interactHeld) post(board, { type: "interact-hold", on: true });
        post(board, { type: "guides", on: guides });
        post(board, { type: "zoom", zoom: view.zoom });
        post(board, { type: "link-titles", entries: linkTitles() });
        tweaks.sendTweaks(board);
        tweaks.sendTweakScan(board);
        sendLayers(board);
        const shown = tweaks.getShown();
        if (shown) post(board, { type: "tweak-show", name: shown });
        sendPins();
        resize(board, message.height);
        break;
      case "size":
        resize(board, message.height);
        break;
      case "pick":
        if ((mode === "comment" || mode === "preview") && !board.editing) {
          openPopover({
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
        openPopover({ kind: "existing", id: message.id, boardId: board.view.id, viewport: message.viewport, editing: false });
        break;
      case "wheel": {
        const screen = toScreen(board.view.id, { x: message.x, y: message.y, width: 0, height: 0 });
        if (screen) wheel(message.deltaX, message.deltaY, message.zoom, screen.x, screen.y);
        break;
      }
      case "pan":
        if (message.phase === "start") panFrom(board, message.x, message.y);
        else if (drag?.pointer === null) stopDrag();
        break;
      case "key":
        if (!handleKey(message.key, message.meta, message.shift) && message.key === "Escape") {
          if (options.embeddedWorkspace && typeof KeyboardEvent === "function") {
            // Dispatch a cancelable bubbling Escape from root so DesktopWorkspace drawers/confirms run before the modal shell.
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
        if (message.on && popover?.state.kind === "new") closePopover(false);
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
        if (target) focusBoard(target.id);
        else if (message.file) toast(t("noSuchPage", { file: message.file }));
        else toast(t("noSuchArtboard", { id: message.artboard ?? "" }));
        break;
      }
    }
  }

  function resize(board: Board, height: number): void {
    if (board.view.height) return;
    const next = Math.min(MAX_PAGE_HEIGHT, Math.max(120, Math.ceil(height)));
    if (Math.abs(next - board.height) < 1) return;
    board.height = next;
    queueLayout();
  }

  win.addEventListener("message", onMessage);

  viewport.addEventListener(
    "wheel",
    (event) => {
      event.preventDefault();
      const rect = viewport.getBoundingClientRect();
      wheel(event.deltaX, event.deltaY, event.ctrlKey || event.metaKey, event.clientX - rect.left, event.clientY - rect.top);
    },
    { passive: false },
  );

  /**
   * A pan in progress, in client coordinates. `pointer` is null for a middle-button drag that
   * began over an artboard: its press went to the iframe, and the window follows the rest.
   */
  let drag: { x: number; y: number; view: View; pointer: number | null } | null = null;
  function startDrag(x: number, y: number, pointer: number | null): void {
    drag = { x, y, view, pointer };
    viewport.classList.add("dc-grabbing");
    world.classList.add("dc-panning");
    root.focus({ preventScroll: true });
  }
  function dragTo(x: number, y: number): void {
    if (drag) setView({ ...drag.view, x: drag.view.x + x - drag.x, y: drag.view.y + y - drag.y }, true);
  }
  function stopDrag(): void {
    drag = null;
    viewport.classList.remove("dc-grabbing");
    if (!spaceHeld && mode !== "hand") world.classList.remove("dc-panning");
  }
  /** A middle-button press over an artboard, at a point in its page. */
  function panFrom(board: Board, x: number, y: number): void {
    if (drag) return;
    const screen = toScreen(board.view.id, { x, y, width: 0, height: 0 });
    if (!screen) return;
    const rect = viewport.getBoundingClientRect();
    startDrag(rect.left + screen.x, rect.top + screen.y, null);
  }
  viewport.addEventListener("pointerdown", (event) => {
    const onBackground = event.target === viewport || event.target === world;
    if (!(onBackground || spaceHeld || mode === "hand" || event.button === 1)) return;
    if (event.button !== 0 && event.button !== 1) return;
    if (popover && onBackground && !spaceHeld && mode !== "hand") closePopover();
    startDrag(event.clientX, event.clientY, event.pointerId);
    viewport.setPointerCapture(event.pointerId);
    event.preventDefault();
  });
  // The artboards let the pointer through once the pan starts, so the window hears the rest.
  const followPan = (event: PointerEvent) => {
    if (drag?.pointer !== null || event.pointerType !== "mouse") return;
    if (event.buttons & 4) dragTo(event.clientX, event.clientY);
    else stopDrag();
  };
  const endPan = (event: PointerEvent) => {
    if (drag?.pointer !== null || event.button !== 1) return;
    dragTo(event.clientX, event.clientY);
    stopDrag();
  };
  win.addEventListener("pointermove", followPan);
  win.addEventListener("pointerup", endPan);
  // The canvas only hears the pointer when it is not over an artboard.
  let hoverClearedAt = 0;
  root.addEventListener("pointermove", (event) => {
    if (interactHeld && !event.metaKey && !event.ctrlKey) setInteractHeld(false);
    if (mode !== "comment" && mode !== "move") return;
    const now = Date.now();
    if (now - hoverClearedAt < 200) return;
    hoverClearedAt = now;
    broadcast({ type: "clear-hover" });
  });
  viewport.addEventListener("pointermove", (event) => {
    if (!drag || event.pointerId !== drag.pointer) return;
    dragTo(event.clientX, event.clientY);
  });
  const endDrag = (event: PointerEvent) => {
    if (!drag || event.pointerId !== drag.pointer) return;
    stopDrag();
  };
  viewport.addEventListener("pointerup", endDrag);
  viewport.addEventListener("pointercancel", endDrag);

  function typing(target: EventTarget | null): boolean {
    return target instanceof win!.HTMLElement && !!target.closest("textarea, input, select, [contenteditable]");
  }

  root.addEventListener("keydown", (event) => {
    if (typing(event.target)) return;
    if (event.key === " " && !event.repeat) {
      spaceHeld = true;
      viewport.classList.add("dc-grab");
      world.classList.add("dc-panning");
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
        // Never let Escape bubble to Paseo's global shortcut when standalone.
        event.stopPropagation();
        event.stopImmediatePropagation();
      }
      return;
    }
    if (handleKey(event.key, event.metaKey || event.ctrlKey, event.shiftKey)) event.preventDefault();
  });
  root.addEventListener("keyup", (event) => {
    if (event.key !== " ") return;
    spaceHeld = false;
    if (mode === "hand") return;
    viewport.classList.remove("dc-grab");
    if (!drag) world.classList.remove("dc-panning");
  });

  // A press anywhere else, or into an artboard (which takes focus), closes the design menu.
  const closeMenuOutside = (event: PointerEvent) => {
    const target = event.target as Node;
    if (deliver.isOpen() && !deliver.contains(target)) deliver.close(false);
    if (menu && !menu.contains(target) && !picker.contains(target)) closeMenu();
  };
  const onWinKeyDown = (event: KeyboardEvent) => {
    if (typing(event.target)) return;
    if ((event.key === "Meta" || event.key === "Control") && !event.repeat) {
      setInteractHeld(true);
    }
  };
  const onWinKeyUp = (event: KeyboardEvent) => {
    if ((event.key === "Meta" || event.key === "Control") && !event.metaKey && !event.ctrlKey) {
      setInteractHeld(false);
    }
  };
  const onWinBlur = () => {
    closeMenu();
    const focusedArtboard = doc.activeElement instanceof win!.HTMLIFrameElement && root.contains(doc.activeElement);
    if (!focusedArtboard) setInteractHeld(false);
    if (spaceHeld) {
      spaceHeld = false;
      if (mode !== "hand") {
        viewport.classList.remove("dc-grab");
        if (!drag) world.classList.remove("dc-panning");
      }
    }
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
  doc.addEventListener("pointerdown", closeMenuOutside, true);
  doc.addEventListener("keydown", onDocKeyDown);
  win.addEventListener("keydown", onWinKeyDown);
  win.addEventListener("keyup", onWinKeyUp);
  win.addEventListener("blur", onWinBlur);
  // A slider dragged past its row keeps the outlines until it is let go.
  const endTweakDrag = (event: PointerEvent) => tweaks.onPointerUp(event);
  win.addEventListener("pointerup", endTweakDrag);
  resolvedBox.addEventListener("change", () => {
    showResolved = resolvedBox.checked;
    refreshComments();
  });

  const resizeObserver = new win.ResizeObserver(() => {
    if (!userMoved) fit();
    else positionPopover();
  });
  resizeObserver.observe(viewport);

  setMode("comment");
  // Focus the canvas so its shortcuts work right away; the chat keeps its own focus when shown beside it.
  if (!doc.activeElement || doc.activeElement === doc.body) root.focus({ preventScroll: true });
  if (!options.embeddedWorkspace) setSide(host.clientWidth >= 900);
  renderSide();
  applyView();
  if (options.initialDesign && options.initialDesign.slug === slug) {
    applyDesign(options.initialDesign);
  }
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
        renderSpatialEdges();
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
      focusBoard(artboardId);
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
      if (popoverEditing() || [...boards.values()].some((board) => board.editing)) {
        pendingSyncDesign = next;
        schedulePendingDesignSync();
        return;
      }
      pendingSyncDesign = null;
      applyDesign(next);
    },
    destroy() {
      destroyed = true;
      cancelViewAnim();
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
      resizeObserver.disconnect();
      win.removeEventListener("message", onMessage);
      doc.removeEventListener("pointerdown", closeMenuOutside, true);
      doc.removeEventListener("keydown", onDocKeyDown);
      win.removeEventListener("keydown", onWinKeyDown);
      win.removeEventListener("keyup", onWinKeyUp);
      win.removeEventListener("blur", onWinBlur);
      win.removeEventListener("pointerup", endTweakDrag);
      win.removeEventListener("pointermove", followPan);
      win.removeEventListener("pointerup", endPan);
      root.remove();
    },
  };
}
