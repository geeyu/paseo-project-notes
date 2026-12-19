import { type Anchor, type Comment, type CommentStatus, isOpen, type MoveStyle, type TextTarget } from "../../shared/canvas/design";
import { applyTweaksPrompt, commentsPrompt, tweaksPrompt } from "../../shared/canvas/prompts";
import type { ArtboardView, DesignSummary, DesignView, PublishedReport } from "../../shared/canvas/rpc";
import {
  type CanvasMode,
  type FromRuntime,
  fromRuntimeSchema,
  HOST_CAPS,
  type Picked,
  type LayerNode,
  type LinkTitle,
  type Pin,
  PROTOCOL_MARK,
  RUNTIME_REV,
  type RuntimeCommand,
  type Selection,
} from "../../shared/canvas/runtime-protocol";
import {
  checkValue,
  effectiveValue,
  formatValue,
  overrides,
  prune,
  type Tweak,
  type TweakValue,
  type TweakValues,
  usesVariable,
} from "../../shared/canvas/tweaks";
import { fileToBase64 } from "./files";
import { icon, type IconName } from "./icons";
import {
  bounds,
  centerOn,
  DEFAULT_PAGE_HEIGHT,
  fitView,
  layoutBoards,
  MAX_PAGE_HEIGHT,
  type Placed,
  stepZoom,
  type View,
  zoomAt,
} from "./layout";
import { buildSrcdoc } from "./runtime";
import { applyTheme, CANVAS_CSS, type PluginFontSizes, type ThemeColors } from "./styles";
import { COMPARE_OPACITIES } from "../../shared/canvas/view";
import { describeError } from "./types";

export type Translate = (key: string, values?: Record<string, string>) => string;
export type AgentStatus = "initializing" | "idle" | "running" | "error" | "closed" | null;

/** The two change feeds the canvas subscribes to; each is polled over while it is down. */
type FeedKind = "list" | "design";
/** How long a failed feed waits before it is rebuilt, and the ceiling that wait doubles up to. */
const FEED_RETRY_MIN = 1000;
const FEED_RETRY_MAX = 30_000;

export interface DesignList {
  initialized: boolean;
  designs: DesignSummary[];
  version: string;
}

/** Everything the canvas needs from Paseo, so it can run against fakes in tests. */
export interface CanvasApi {
  listDesigns(): Promise<DesignList>;
  getDesign(slug: string): Promise<DesignView>;
  getDesignVersion(slug: string): Promise<string>;
  /** Pushes the design list's version when designs change; without it the canvas polls. */
  watchList?(onVersion: (version: string) => void, onError: (message: string) => void): () => void;
  /** Pushes one design's version when its files change; without it the canvas polls. */
  watchDesign?(slug: string, onVersion: (version: string) => void, onError: (message: string) => void): () => void;
  addComment(slug: string, body: string, anchor: Anchor): Promise<Comment>;
  updateComment(slug: string, id: string, patch: { body?: string; status?: CommentStatus }): Promise<Comment>;
  deleteComment(slug: string, id: string): Promise<void>;
  markSent(slug: string, ids: string[]): Promise<void>;
  /** Writes a moved element's style into its page; rejects when the page changed since `expected`. */
  moveElement(slug: string, artboardId: string, dcId: string, style: MoveStyle, expected: string): Promise<{ source: string; version: string }>;
  /** Replaces one text node's text in its page; rejects when the page changed since `expected`. */
  editText(slug: string, artboardId: string, target: TextTarget, before: string, after: string, expected: string): Promise<{ source: string; version: string }>;
  /** Saves tweak values and returns each artboard's new version. */
  saveTweaks(slug: string, values: TweakValues): Promise<{ values: TweakValues; versions: Record<string, string> }>;
  /** Pins an artboard on the canvas, or with null returns it to the automatic layout. */
  moveArtboard(slug: string, artboardId: string, position: { x: number; y: number } | null): Promise<void>;
  /** Sends a message to the panel's agent, as if typed in its chat. */
  sendToAgent(text: string): Promise<void>;
  /** Sets the workspace up for the canvas and asks the agent for a new design. */
  startDesign(brief: string): Promise<void>;
  /** Gives a design a new title. */
  renameDesign(slug: string, title: string): Promise<void>;
  /** Moves a design to design/.trash/ and returns where it went. */
  deleteDesign(slug: string): Promise<string>;
  /** The design as a zip to share, and the name to save it under. */
  exportDesign(slug: string): Promise<{ fileName: string; base64: string }>;
  /** Unpacks an exported design (a zip, in base64) into this workspace. */
  importDesign(base64: string): Promise<{ slug: string; title: string; kept: string[] }>;
  /** Asks the user for a zip to import; null when they cancel. */
  pickZip(): Promise<Blob | null>;
  /** Publishes the design to report-hub, which returns the report it made of it. */
  publishDesign(slug: string, title?: string): Promise<PublishedReport>;
  /** The message that hands the design to an agent implementing it in the app. */
  handoffDesign(slug: string, reportUrl?: string): Promise<string>;
  /** Starts a separate implementation agent on the design; "chat" when only the current chat took it. */
  startImplementation(input: { slug: string; title: string; prompt: string }): Promise<"agent" | "chat">;
}

export interface CanvasOptions {
  host: HTMLElement;
  t: Translate;
  api: CanvasApi;
  theme: ThemeColors;
  /** Host text sizes; when absent the canvas uses its own. */
  fontSizes?: PluginFontSizes;
  initialSlug: string | null;
  onSlugChange(slug: string | null): void;
  /** How often to look for changes on disk. */
  pollMs?: number;
  /** Why comments cannot be sent to an agent (a snapshot without a live session); null when they can. */
  sendDisabledReason?: string | null;
  /** Escape pressed inside an artboard iframe, after the canvas itself had nothing left to cancel. */
  onEscape?(): void;
  /** Embedded in a workspace that already renders the design title and switcher in its own top bar. */
  embedded?: boolean;
  /** Embedded in the three-column desktop workbench: its right review panel replaces the canvas toolbar and DOM review side. */
  embeddedWorkspace?: boolean;
}

export interface CanvasHandle {
  setTheme(colors: ThemeColors, fontSizes?: PluginFontSizes): void;
  setAgentStatus(status: AgentStatus): void;
  /** Shows this design. */
  select(slug: string): void;
  /** Shows the next design that appears beside `known`, as after asking the agent for one. */
  expectNew(known: readonly string[]): void;
  /** Centers the viewport on one artboard using the canvas transform (never DOM scrollIntoView). */
  focusBoard?(artboardId: string): void;
  /** Centers the viewport on one comment pin and opens its popover. */
  revealComment?(commentId: string): void;
  destroy(): void;
}

interface Board {
  view: ArtboardView;
  wrap: HTMLDivElement;
  label: HTMLDivElement;
  frame: HTMLIFrameElement | null;
  /** An image artboard's picture; it has no frame and takes no page messages. */
  picture: HTMLImageElement | null;
  /** The implementation image shown over this page, once the compare button has opened it. */
  overlay: HTMLImageElement | null;
  /** The image the overlay was last pointed at, so a different pairing starts closed. */
  compareSource: string | null;
  /** Which opacity of `COMPARE_OPACITIES` the overlay shows; 0 is closed. */
  compare: number;
  error: HTMLDivElement | null;
  /** The fixed height, else the page's own height once it reports it. */
  height: number;
  ready: boolean;
  placed: Placed | null;
  /** The version our own last write produced, so the canvas does not reload a page it just edited. */
  selfVersion: string | null;
  /** Writes to this page, one after another. */
  writing: Promise<void>;
  /** The user is typing in this page, so it must not reload. */
  editing: boolean;
  /** How many of this page's elements each listed tweak drives, once the page has said. */
  tweakCounts: Record<string, number> | null;
  /** The page's named elements, once it has said while the Properties panel was open. */
  layers: LayerNode[] | null;
  /** On the label: how many elements of this page the hovered tweak drives. */
  badge: HTMLSpanElement | null;
}

type UndoEntry =
  | { kind: "element"; boardId: string; dcId: string; before: MoveStyle; after: MoveStyle }
  | { kind: "text"; boardId: string; target: TextTarget; before: string; after: string }
  | { kind: "artboard"; boardId: string; before: { x: number; y: number } | null; after: { x: number; y: number } | null };

type Popover =
  | { kind: "new"; boardId: string; picked: Picked; viewport: { x: number; y: number; width: number; height: number } }
  | { kind: "existing"; id: string; boardId: string; viewport: { x: number; y: number; width: number; height: number }; editing: boolean };

export function mountCanvas(options: CanvasOptions): CanvasHandle {
  const { host, t, api } = options;
  const sendDisabledReason = options.sendDisabledReason ?? null;
  const doc = host.ownerDocument;
  const win = doc.defaultView;
  if (!win) throw new Error("The canvas needs a window");

  function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
    const node = doc.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function button(label: string, iconName: IconName | null, onClick: () => void, className = "dc-btn"): HTMLButtonElement {
    const node = el("button", className);
    node.type = "button";
    node.innerHTML = iconName ? icon(iconName) : "";
    if (label) {
      if (className.includes("dc-icon")) {
        // Our own tooltip: the native title one waits about a second and Paseo often never shows it.
        // A trailing "(V)" or "（⌘/Ctrl+0）" becomes the shortcut shown beside the name.
        const match = /^(.*?)\s*[(（]([^()（）]+)[)）]$/.exec(label);
        node.dataset.tip = match ? match[1]! : label;
        if (match) node.dataset.key = match[2]!;
        node.setAttribute("aria-label", label);
      } else node.append(doc.createTextNode(label));
    }
    node.addEventListener("click", (event) => {
      event.stopPropagation();
      onClick();
    });
    return node;
  }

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
    ["preview", button(`${t("toolRun")} (P)`, "play", () => togglePreview(), "dc-btn dc-icon")],
  ];
  for (const [name, node] of tools) node.dataset.tool = name;
  const zoomOut = button(t("zoomOut"), "minus", () => zoomStep(-1), "dc-btn dc-icon");
  const zoomLabel = el("span", "dc-zoom", "100%");
  const zoomIn = button(t("zoomIn"), "plus", () => zoomStep(1), "dc-btn dc-icon");
  const fitButton = button(t("fit"), "fit", () => fit(), "dc-btn dc-icon");
  const readableButton = button(t("readable"), null, () => readableView(), "dc-btn");
  const overviewButton = button(t("overview"), null, () => restoreOverview(), "dc-btn");
  const guidesButton = button(t("guides"), "grid", () => setGuides(!guides), "dc-btn dc-icon");
  const shortcutsButton = button(`${t("shortcutsTitle")} (?)`, "help", () => openShortcuts(), "dc-btn dc-icon");
  const deliverButton = button(t("deliver"), "send", () => toggleDeliverPanel(), "dc-btn dc-icon");
  deliverButton.dataset.testid = "design-canvas-deliver";
  const status = el("span", "dc-status");
  // One toolbar button opens and closes the review stream.
  const panelButton = button(t("panel"), "sliders", () => togglePanel(), "dc-btn dc-icon");
  panelButton.dataset.testid = "design-canvas-panel";
  if (!options.embedded && !options.embeddedWorkspace) toolbar.append(picker, el("span", "dc-sep"));
  toolbar.append(
    ...tools.map(([, node]) => node),
    el("span", "dc-sep"),
    zoomOut,
    zoomLabel,
    zoomIn,
    fitButton,
    readableButton,
    overviewButton,
    guidesButton,
    ...(options.embeddedWorkspace ? [] : [deliverButton]),
    el("span", "dc-spacer"),
    status,
    ...(options.embeddedWorkspace ? [] : [panelButton]),
    shortcutsButton,
  );

  const body = el("div", "dc-body");
  const viewport = el("div", "dc-viewport");
  const world = el("div", "dc-world");
  const previewPill = el("div", "dc-preview-pill", t("runPill"));
  viewport.append(world, previewPill);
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
  const resetButton = button(t("resetTweaks"), "reopen", () => void resetTweaks());
  const applyButton = button(t("applyTweaks"), "check", () => void applyTweaks());
  tweakActions.append(resetButton, applyButton);
  const suggestButton = button(t("suggestTweaks"), "sparkles", () => void suggestTweaks(), "dc-btn dc-primary");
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
  const undoStack: UndoEntry[] = [];
  const redoStack: UndoEntry[] = [];
  const pendingMoves = new Map<string, { board: Board; dcId: string; before: MoveStyle; after: MoveStyle; timer: ReturnType<typeof setTimeout> }>();
  let unmovableToastAt = 0;
  let guides = false;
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
  /** The tweak values on screen; ahead of the server's while a save is pending. */
  let tweakValues: TweakValues = {};
  let tweakSave: ReturnType<typeof setTimeout> | null = null;
  let tweakSaving: Promise<void> = Promise.resolve();
  let tweaksInFlight = 0;
  let tweaksRendered = "";
  /** The tweak whose elements the artboards are outlining, by its variable. */
  let tweakShown: string | null = null;
  let tweakDragging = false;
  /** The tweaks driving the element under the pointer on an artboard. */
  let tweakHoverNames: string[] = [];
  const tweakRows = new Map<string, { row: HTMLElement; uses: HTMLElement; tweak: Tweak }>();
  let menu: HTMLDivElement | null = null;
  /** The delivery panel the top bar button opens beside itself. */
  let deliverPanel: { node: HTMLDivElement; anchor: HTMLElement } | null = null;
  /** The latest report published for the design on screen; kept while a new publish fails. */
  let report: PublishedReport | null = null;
  let publishing = false;
  let publishingError: string | null = null;
  let handingOff = false;
  let deliverRenaming = false;
  let deliverAsking = false;
  /** Bumped on design switch so an in-flight publish or handoff of the old design is ignored. */
  let publishToken = 0;
  let handoffToken = 0;
  updateDeliverButton();
  let popover: { state: Popover; node: HTMLDivElement } | null = null;
  let agentStatus: AgentStatus = null;
  let sending = false;
  /** While the agent draws a new design: the designs there were before, so the new one can be shown. */
  let expectingNew: Set<string> | null = null;
  let spaceHeld = false;
  let banner: HTMLDivElement | null = null;
  let empty: HTMLDivElement | null = null;
  let modal: HTMLDivElement | null = null;
  let toastTimer: ReturnType<typeof setTimeout> | null = null;
  let layoutQueued = false;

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

  function setView(next: View, byUser: boolean): void {
    view = next;
    if (byUser) userMoved = true;
    applyView();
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
    if (!userMoved) fit();
    else applyView();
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
    const n = tweakShown && board.tweakCounts ? board.tweakCounts[tweakShown] ?? 0 : 0;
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

  function syncBoards(next: DesignView): void {
    const wanted = new Set(next.artboards.map((artboard) => artboard.id));
    for (const [id, board] of boards) {
      if (!wanted.has(id)) {
        board.wrap.remove();
        boards.delete(id);
      }
    }
    for (const artboard of next.artboards) {
      const existing = boards.get(artboard.id);
      if (!existing) {
        boards.set(artboard.id, createBoard(artboard));
        continue;
      }
      const ours = existing.selfVersion !== null && artboard.version === existing.selfVersion;
      const reload =
        !ours &&
        (existing.view.version !== artboard.version ||
          existing.view.kind !== artboard.kind ||
          existing.view.html !== artboard.html ||
          existing.view.image !== artboard.image);
      const resized = existing.view.width !== artboard.width || existing.view.height !== artboard.height;
      existing.view = artboard;
      refreshCompare(existing);
      boardLabel(existing);
      if (existing.frame) existing.frame.style.width = `${artboard.width}px`;
      if (existing.picture) existing.picture.style.width = `${artboard.width}px`;
      if (artboard.height) existing.height = artboard.height;
      if (reload) loadFrame(existing);
      if (resized || reload) queueLayout();
    }
    queueLayout();
    if (selection && !boards.has(selection.boardId)) selection = null;
    renderTree();
  }

  function focusBoard(boardId: string): void {
    const board = boards.get(boardId);
    if (!board?.placed) return;
    for (const other of boards.values()) other.wrap.classList.toggle("dc-focus", other === board);
    const { width, height } = viewportSize();
    const top = { ...board.placed, height: Math.min(board.placed.height, height / view.zoom) };
    setView(centerOn(view, top, width, height), true);
    setTimeout(() => board.wrap.classList.remove("dc-focus"), 1600);
  }

  // ---- Delivery ----------------------------------------------------------------------------

  /** What the delivery panel and the top bar button say about the publish state. */
  function deliverStateText(): string {
    if (publishing) return t("deliverStatePublishing");
    if (report) {
      return report.versions === undefined ? t("deliverStatePublishedPlain") : t("deliverStatePublished", { version: String(report.versions) });
    }
    return t("deliverStateUnpublished");
  }

  function updateDeliverButton(): void {
    const label = `${t("deliver")} · ${deliverStateText()}`;
    deliverButton.dataset.tip = label;
    deliverButton.setAttribute("aria-label", label);
    deliverButton.title = label;
    deliverButton.disabled = slug === null;
  }

  function toggleDeliverPanel(): void {
    if (deliverPanel) {
      closeDeliverPanel();
      return;
    }
    openDeliverPanel();
  }

  function closeDeliverPanel(returnFocus = true): void {
    if (!deliverPanel) return;
    deliverPanel.node.remove();
    deliverPanel = null;
    deliverRenaming = false;
    deliverAsking = false;
    if (returnFocus) deliverButton.focus();
  }

  function currentSummary(): DesignSummary | null {
    const wanted = slug;
    if (!wanted) return null;
    const known = list?.designs.find((summary) => summary.slug === wanted);
    if (known) return known;
    return {
      slug: wanted,
      title: design?.manifest?.title ?? wanted,
      kind: design?.manifest?.kind ?? null,
      artboards: design?.artboards.length ?? 0,
      openComments: pending().length,
      error: design?.error ?? null,
    };
  }

  /** A button with an optional busy state, for the panel's actions. */
  function deliverActionButton(
    label: string,
    iconName: IconName | null,
    onClick: () => void,
    className: string,
    testid: string,
    busy?: string,
  ): HTMLButtonElement {
    const node = el("button", className);
    node.type = "button";
    node.dataset.testid = testid;
    if (busy !== undefined) {
      node.disabled = true;
      node.setAttribute("aria-busy", "true");
      node.append(el("span", "dc-spinner"), doc.createTextNode(busy));
    } else {
      if (iconName) node.insertAdjacentHTML("beforeend", icon(iconName));
      node.append(doc.createTextNode(label));
    }
    node.addEventListener("click", (event) => {
      event.stopPropagation();
      onClick();
    });
    return node;
  }

  /** A link in the panel that opens a report, a report page or a PDF in a new tab. */
  function panelLink(label: string, iconName: IconName, url: string, testid: string): HTMLAnchorElement {
    const link = el("a", "dc-deliver-pill-link");
    link.href = url;
    link.target = "_blank";
    link.rel = "noreferrer";
    link.dataset.testid = testid;
    const mark = el("span", "dc-deliver-pill-icon");
    mark.innerHTML = icon(iconName);
    link.append(mark, doc.createTextNode(label));
    return link;
  }

  function openDeliverPanel(): void {
    if (slug === null) return;
    closeMenu();
    closeDeliverPanel(false);
    deliverRenaming = false;
    deliverAsking = false;
    const node = el("div", "dc-deliver");
    node.setAttribute("role", "dialog");
    node.setAttribute("aria-label", t("deliver"));
    node.tabIndex = -1;
    node.dataset.testid = "design-canvas-deliver-panel";
    node.addEventListener("pointerdown", (event) => event.stopPropagation());
    node.addEventListener("keydown", (event) => {
      event.stopPropagation();
      if (event.key === "Escape") {
        event.preventDefault();
        closeDeliverPanel();
        return;
      }
      if (event.key !== "Tab") return;
      const focusable = [...node.querySelectorAll<HTMLElement>("button:not(:disabled), a[href], input:not(:disabled)")];
      if (focusable.length === 0) {
        event.preventDefault();
        return;
      }
      const first = focusable[0]!;
      const last = focusable[focusable.length - 1]!;
      const active = doc.activeElement;
      if (event.shiftKey && (active === first || active === node)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    });
    root.append(node);
    deliverPanel = { node, anchor: deliverButton };
    renderDeliverPanel();
    const box = root.getBoundingClientRect();
    const at = deliverButton.getBoundingClientRect();
    const width = node.offsetWidth;
    const height = node.offsetHeight;
    node.style.left = `${Math.max(8, Math.min(at.right - box.left - width, box.width - width - 8))}px`;
    node.style.top = `${Math.max(8, Math.min(at.bottom - box.top + 6, box.height - height - 8))}px`;
    node.focus({ preventScroll: true });
  }

  function renderDeliverPanel(focusTestId?: string): void {
    if (!deliverPanel) return;
    const node = deliverPanel.node;
    const active = doc.activeElement as HTMLElement | null;
    const keepFocus = focusTestId ?? (active && node.contains(active) ? active.dataset.testid ?? null : null);
    node.innerHTML = "";

    const summary = currentSummary();
    const headingTitle = summary ? titleOf(summary) : design?.manifest?.title ?? slug ?? "";

    // Header: title, publish state, close.
    const head = el("div", "dc-deliver-head");
    head.append(el("span", "dc-deliver-title", t("deliver")));
    head.append(el("span", `dc-deliver-status${publishing ? " dc-publishing" : report ? " dc-published" : ""}`, deliverStateText()));
    head.append(el("span", "dc-spacer"));
    const close = button(t("close"), "close", () => closeDeliverPanel(), "dc-btn dc-icon");
    close.dataset.testid = "design-canvas-deliver-close";
    head.append(close);
    node.append(head);

    const drafts = pending().length;
    if (drafts > 0) {
      const note = el("div", "dc-deliver-drafts", t("deliverPendingDrafts", { count: String(drafts) }));
      note.dataset.testid = "design-canvas-deliver-drafts";
      node.append(note);
    }

    const body = el("div", "dc-deliver-body");

    // Hand the design over: independent of publishing.
    const handBlock = el("section", "dc-deliver-block dc-deliver-handoff");
    handBlock.dataset.testid = "design-canvas-handoff-block";
    handBlock.append(el("div", "dc-deliver-block-title", t("deliverHandoffTitle")));
    handBlock.append(el("p", "dc-deliver-desc", t("deliverHandoffDesc")));
    const handRow = el("div", "dc-deliver-actions");
    handRow.append(
      deliverActionButton(
        t("deliverHandoffAction"),
        "sparkles",
        () => void handOffToAgent(report?.url),
        "dc-btn dc-primary",
        "design-canvas-handoff",
        handingOff ? t("deliverHandingOff") : undefined,
      ),
    );
    handBlock.append(handRow);
    body.append(handBlock);

    // Publish a snapshot: show the last good report while retrying after a failure.
    const publishBlock = el("section", "dc-deliver-block dc-deliver-publish");
    publishBlock.dataset.testid = "design-canvas-publish-block";
    publishBlock.append(el("div", "dc-deliver-block-title", t("deliverPublishTitle")));
    publishBlock.append(el("p", "dc-deliver-desc", t("deliverPublishDesc")));
    const publishRow = el("div", "dc-deliver-actions");
    publishRow.append(
      deliverActionButton(
        report ? t("deliverRepublish") : t("deliverPublish"),
        report ? "reopen" : "upload",
        () => void publishFromPanel(),
        "dc-btn dc-deliver-publish",
        "design-canvas-publish",
        publishing ? t("deliverPublishing") : undefined,
      ),
    );
    publishBlock.append(publishRow);
    if (publishingError) {
      const error = el("div", "dc-deliver-error", publishingError);
      error.setAttribute("role", "alert");
      error.dataset.testid = "design-canvas-publish-error";
      publishBlock.append(error);
    }
    const published = report;
    if (published) {
      const url = el("a", "dc-deliver-link");
      url.href = published.url;
      url.target = "_blank";
      url.rel = "noreferrer";
      url.dataset.testid = "design-canvas-report-link";
      const mark = el("span", "dc-deliver-link-icon");
      mark.innerHTML = icon("download");
      url.append(mark, el("span", "dc-deliver-link-url", published.url));
      publishBlock.append(url);
      const links = el("div", "dc-deliver-links");
      links.append(deliverActionButton(t("copyReportLink"), "reopen", () => void copyLink(published.url), "dc-deliver-pill-link", "design-canvas-copy-link"));
      if (published.versions !== undefined) links.append(panelLink(t("versionHistory"), "reopen", published.url, "design-canvas-versions-link"));
      if (published.compareUrl) links.append(panelLink(t("implementationCompare"), "layers", published.compareUrl, "design-canvas-compare-link"));
      if (published.pdfUrl) links.append(panelLink(t("exportPdf"), "download", published.pdfUrl, "design-canvas-pdf-link"));
      publishBlock.append(links);
    }
    body.append(publishBlock);

    // Secondary actions for the design itself.
    const secondary = el("div", "dc-deliver-secondary");
    secondary.dataset.testid = "design-canvas-deliver-secondary";
    secondary.append(el("div", "dc-deliver-secondary-head", t("deliverManage")));
    if (deliverRenaming && summary) {
      const row = el("div", "dc-deliver-rename");
      const field = el("input", "dc-deliver-field");
      field.value = headingTitle;
      field.dataset.testid = "design-canvas-rename-field";
      field.setAttribute("aria-label", t("renameDesign"));
      let finished = false;
      const finish = (keep: boolean) => {
        if (finished) return;
        finished = true;
        const title = field.value.trim();
        deliverRenaming = false;
        if (keep && title && title !== headingTitle) {
          renderDeliverPanel();
          void renameDesignTo(summary, title);
        } else renderDeliverPanel("design-canvas-rename");
      };
      field.addEventListener("keydown", (event) => {
        event.stopPropagation();
        if (event.key === "Enter") {
          event.preventDefault();
          finish(true);
        } else if (event.key === "Escape") {
          event.preventDefault();
          finish(false);
        }
      });
      field.addEventListener("blur", () => finish(true));
      row.append(field);
      secondary.append(row);
    } else if (deliverAsking && summary) {
      const row = el("div", "dc-deliver-confirm");
      const mark = el("span", "dc-deliver-confirm-icon");
      mark.innerHTML = icon("alert");
      row.append(mark, el("span", "dc-deliver-confirm-text", t("deleteDesignTitle", { title: headingTitle })));
      const no = button(t("cancel"), null, () => {
        deliverAsking = false;
        renderDeliverPanel("design-canvas-delete");
      }, "dc-btn dc-mini");
      no.dataset.testid = "design-canvas-delete-cancel";
      const yes = button(t("deleteConfirm"), null, () => void deleteDesignAction(summary, yes), "dc-btn dc-mini dc-mini-danger");
      yes.dataset.testid = "design-canvas-delete-confirm";
      row.append(no, yes);
      secondary.append(row);
      setTimeout(() => yes.focus(), 0);
    } else {
      const tools = el("div", "dc-deliver-tools");
      tools.append(
        deliverActionButton(t("deliverExportZip"), "download", () => {
          if (summary) void exportFromMenu(summary);
        }, "dc-btn dc-deliver-tool", "design-canvas-export"),
        deliverActionButton(t("importDesign"), "upload", () => {
          closeDeliverPanel(false);
          void importFromFile();
        }, "dc-btn dc-deliver-tool", "design-canvas-import"),
        deliverActionButton(t("renameDesign"), "edit", () => {
          deliverRenaming = true;
          deliverAsking = false;
          renderDeliverPanel("design-canvas-rename-field");
        }, "dc-btn dc-deliver-tool", "design-canvas-rename"),
        deliverActionButton(t("deleteDesign"), "trash", () => {
          deliverAsking = true;
          deliverRenaming = false;
          renderDeliverPanel("design-canvas-delete-confirm");
        }, "dc-btn dc-deliver-tool dc-deliver-tool-danger", "design-canvas-delete"),
      );
      secondary.append(tools);
    }
    body.append(secondary);
    node.append(body);

    if (keepFocus) {
      const next = node.querySelector<HTMLElement>(`[data-testid="${keepFocus}"]`);
      if (next) {
        next.focus({ preventScroll: true });
        if (next.tagName === "INPUT") (next as HTMLInputElement).select();
      }
    }
  }

  /** Publishes a new snapshot without replacing the last good report until it succeeds. */
  async function publishFromPanel(): Promise<void> {
    if (!slug || publishing) return;
    const wanted = slug;
    const title = design?.manifest?.title;
    const token = ++publishToken;
    publishing = true;
    publishingError = null;
    updateDeliverButton();
    renderDeliverPanel("design-canvas-publish");
    try {
      const next = await api.publishDesign(wanted, title);
      if (destroyed || slug !== wanted || token !== publishToken) return;
      report = next;
      toast(t("published", { url: next.url }));
    } catch (error) {
      if (destroyed || slug !== wanted || token !== publishToken) return;
      const message = describeError(error);
      // The one failure worth its own words: nothing is installed to publish with.
      publishingError = t(/report-hub was not found/.test(message) ? "hubUnavailable" : "publishFailed", { error: message });
    } finally {
      if (token === publishToken) {
        publishing = false;
        updateDeliverButton();
        renderDeliverPanel("design-canvas-publish");
      }
    }
  }

  /** Hands the design to a fresh agent that implements it, or to this chat when one cannot start. */
  async function handOffToAgent(reportUrl?: string): Promise<void> {
    if (!slug || handingOff) return;
    const wanted = slug;
    const title = design?.manifest?.title ?? wanted;
    const token = ++handoffToken;
    handingOff = true;
    renderDeliverPanel("design-canvas-handoff");
    try {
      const prompt = reportUrl === undefined ? await api.handoffDesign(wanted) : await api.handoffDesign(wanted, reportUrl);
      if (destroyed || slug !== wanted || token !== handoffToken) return;
      const via = await api.startImplementation({ slug: wanted, title, prompt });
      if (destroyed || slug !== wanted || token !== handoffToken) return;
      toast(t(via === "agent" ? "implementationStarted" : "implementationSent"));
    } catch (error) {
      if (destroyed || slug !== wanted || token !== handoffToken) return;
      toast(t("handoffFailed", { error: describeError(error) }));
    } finally {
      if (token === handoffToken) {
        handingOff = false;
        renderDeliverPanel("design-canvas-handoff");
      }
    }
  }

  async function copyLink(url: string): Promise<void> {
    try {
      const clipboard = doc.defaultView?.navigator.clipboard;
      if (!clipboard) throw new Error("No clipboard");
      await clipboard.writeText(url);
      toast(t("linkCopied"));
    } catch {
      toast(t("linkCopyFailed"));
    }
  }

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
    renderTweakButtons();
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
    const boxWidth = 300;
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

  function renderPopover(): void {
    if (!popover) return;
    const { state, node } = popover;
    node.innerHTML = "";
    if (state.kind === "new") {
      const head = el("div", "dc-popover-head");
      const target = state.picked.dcId ? state.picked.dcId : `<${state.picked.tag}>`;
      head.append(el("b", "", t("newComment")), el("span", "", target));
      const draftKey = `${state.boardId}:${state.picked.dcId ?? state.picked.path}`;
      node.append(
        head,
        composer(commentDrafts.get(draftKey) ?? "", t("addComment"), async (text) => {
          if (!slug) return;
          const comment = await api.addComment(slug, text, { artboardId: state.boardId, ...state.picked });
          commentDrafts.delete(draftKey);
          comments = [...comments, comment];
          closePopover();
          refreshComments();
        }, closePopover, {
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

  function setMode(next: CanvasMode): void {
    mode = next;
    root.dataset.mode = mode;
    for (const [name, node] of tools) node.classList.toggle("dc-on", name === mode);
    // Hand: the artboards stop taking the pointer, so a drag anywhere pans
    const panning = mode === "hand" || spaceHeld;
    viewport.classList.toggle("dc-grab", panning);
    world.classList.toggle("dc-panning", panning);
    broadcast({ type: "mode", mode });
    if (mode !== "comment" && popover?.state.kind === "new") closePopover();
    renderSide();
  }

  function setGuides(on: boolean): void {
    guides = on;
    guidesButton.classList.toggle("dc-on", on);
    broadcast({ type: "guides", on });
  }

  function setSide(open: boolean): void {
    if (options.embeddedWorkspace) { side.hidden = true; return; }
    side.hidden = !open;
    panelButton.classList.toggle("dc-on", open);
    sendTweakScan();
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
    else if (meta && (key === "z" || key === "Z")) void (shift ? redo() : undo());
    else if (!meta && !shift && key === "p") togglePreview();
    else if (!meta && key === "?") openShortcuts();
    else if (key === "Escape") {
      if (menu) closeMenu();
      else if (deliverPanel) closeDeliverPanel();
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

  // ---- Moving ------------------------------------------------------------------------------

  /**
   * Runs one write to a page after earlier writes to it, keeping the page's source hash current.
   * On failure it puts the page back with `revert` and reloads the design.
   */
  function writePage(
    board: Board,
    write: (expected: string) => Promise<{ source: string; version: string }>,
    revert: () => void,
    errors: { conflict: string; failed: string },
  ): Promise<boolean> {
    const run = async (): Promise<boolean> => {
      if (!slug) return false;
      try {
        const result = await write(board.view.source);
        board.view = { ...board.view, source: result.source };
        board.selfVersion = result.version;
        return true;
      } catch (error) {
        revert();
        const message = describeError(error);
        toast(/changed on disk/.test(message) ? t(errors.conflict, { file: board.view.file }) : t(errors.failed, { error: message }));
        void loadDesign();
        return false;
      }
    };
    const next = board.writing.then(run, run);
    board.writing = next.then(() => undefined);
    return next;
  }

  /** Writes one element's style. */
  function writeElement(board: Board, dcId: string, style: MoveStyle, revert: MoveStyle): Promise<boolean> {
    return writePage(
      board,
      (expected) => api.moveElement(slug!, board.view.id, dcId, style, expected),
      () => post(board, { type: "set-style", dcId, style: revert }),
      { conflict: "moveConflict", failed: "moveFailed" },
    );
  }

  /** Writes one text node's text, which the page shows already. */
  function writeText(board: Board, target: TextTarget, from: string, to: string): Promise<boolean> {
    return writePage(
      board,
      (expected) => api.editText(slug!, board.view.id, target, from, to, expected),
      () => post(board, { type: "set-text", target, text: from }),
      { conflict: "textConflict", failed: "textFailed" },
    );
  }

  async function textEdited(board: Board, target: TextTarget, before: string, after: string): Promise<void> {
    if (await writeText(board, target, before, after)) {
      undoStack.push({ kind: "text", boardId: board.view.id, target, before, after });
      redoStack.length = 0;
    }
  }

  /** Nudges arrive one per key press: merge them and write once the keys go quiet. */
  function queueMove(board: Board, dcId: string, before: MoveStyle, after: MoveStyle): void {
    const key = `${board.view.id}\u0000${dcId}`;
    const existing = pendingMoves.get(key);
    if (existing) clearTimeout(existing.timer);
    const entry = { board, dcId, before: existing?.before ?? before, after, timer: setTimeout(() => void flush(key), 250) };
    pendingMoves.set(key, entry);
  }

  async function flush(key: string): Promise<void> {
    const entry = pendingMoves.get(key);
    if (!entry) return;
    pendingMoves.delete(key);
    if (await writeElement(entry.board, entry.dcId, entry.after, entry.before)) {
      undoStack.push({ kind: "element", boardId: entry.board.view.id, dcId: entry.dcId, before: entry.before, after: entry.after });
      redoStack.length = 0;
    }
  }

  async function applyEntry(entry: UndoEntry, side: "before" | "after"): Promise<boolean> {
    const board = boards.get(entry.boardId);
    if (!board || !slug) return false;
    if (entry.kind === "element") {
      const style = entry[side];
      post(board, { type: "set-style", dcId: entry.dcId, style: style as Record<string, string> });
      return writeElement(board, entry.dcId, style, side === "before" ? entry.after : entry.before);
    }
    if (entry.kind === "text") {
      const [from, to] = side === "before" ? [entry.after, entry.before] : [entry.before, entry.after];
      post(board, { type: "set-text", target: entry.target, text: to });
      return writeText(board, entry.target, from, to);
    }
    const position = entry[side];
    try {
      await api.moveArtboard(slug, entry.boardId, position);
      setBoardPosition(board, position);
      return true;
    } catch (error) {
      toast(t("moveFailed", { error: describeError(error) }));
      return false;
    }
  }

  async function undo(): Promise<void> {
    const entry = undoStack.pop();
    if (!entry) return;
    if (await applyEntry(entry, "before")) redoStack.push(entry);
  }

  async function redo(): Promise<void> {
    const entry = redoStack.pop();
    if (!entry) return;
    if (await applyEntry(entry, "after")) undoStack.push(entry);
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
          undoStack.push({ kind: "artboard", boardId: board.view.id, before, after });
          redoStack.length = 0;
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

  // ---- Tweaks ------------------------------------------------------------------------------

  function declaredTweaks(): Tweak[] {
    return design?.manifest?.tweaks ?? [];
  }

  /** Variables this design's pages were given, so a tweak that goes away is cleared too. */
  const sentVars = new Set<string>();

  function sendTweaks(board?: Board): void {
    const vars: Record<string, string> = Object.fromEntries([...sentVars].map((name) => [name, ""]));
    Object.assign(vars, overrides(declaredTweaks(), tweakValues));
    for (const name of Object.keys(vars)) sentVars.add(name);
    if (board) post(board, { type: "tweaks", vars });
    else broadcast({ type: "tweaks", vars });
  }

  function colorHex(value: string): string | null {
    const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(value);
    if (short) return `#${short[1]}${short[1]}${short[2]}${short[2]}${short[3]}${short[3]}`.toLowerCase();
    return /^#[0-9a-f]{6}$/i.test(value) ? value.toLowerCase() : null;
  }

  function tweakRow(tweak: Tweak): HTMLElement {
    const row = el("div", "dc-tweak");
    row.dataset.tweak = tweak.id;
    const head = el("div", "dc-tweak-head");
    const valueLabel = el("span", "dc-tweak-value");
    head.append(el("span", "dc-tweak-name", tweak.label), valueLabel);
    row.append(head);
    const show = (value: TweakValue) => {
      valueLabel.textContent = tweak.type === "toggle" ? "" : formatValue(tweak, value);
      row.classList.toggle("dc-changed", value !== tweak.default);
    };
    const value = effectiveValue(tweak, tweakValues);
    show(value);
    const change = (next: TweakValue) => {
      const checked = setTweak(tweak, next);
      if (checked !== null) show(checked);
      return checked;
    };
    if (tweak.type === "color") {
      const wrap = el("div", "dc-tweak-color");
      const swatch = el("input");
      swatch.type = "color";
      swatch.value = colorHex(String(value)) ?? "#000000";
      const field = el("input", "dc-input");
      field.value = String(value);
      field.spellcheck = false;
      swatch.addEventListener("input", () => {
        field.value = swatch.value;
        change(swatch.value);
      });
      field.addEventListener("change", () => {
        const checked = change(field.value.trim());
        if (checked === null) field.value = String(effectiveValue(tweak, tweakValues));
        else swatch.value = colorHex(String(checked)) ?? swatch.value;
      });
      wrap.append(swatch, field);
      row.append(wrap);
    } else if (tweak.type === "range") {
      const range = el("input", "dc-range");
      range.type = "range";
      range.min = String(tweak.min);
      range.max = String(tweak.max);
      range.step = String(tweak.step ?? "any");
      range.value = String(value);
      range.addEventListener("input", () => change(Number(range.value)));
      row.append(range);
    } else if (tweak.type === "toggle") {
      const label = el("label", "dc-switch");
      const box = el("input");
      box.type = "checkbox";
      box.checked = value === true;
      box.addEventListener("change", () => change(box.checked));
      label.append(box, el("span"));
      head.append(label);
    } else if (tweak.options.length <= 4) {
      const group = el("div", "dc-segments");
      const buttons = tweak.options.map((option) => {
        const node = button(option.label, null, () => {
          if (change(option.value) === null) return;
          for (const other of buttons) other.classList.toggle("dc-on", other === node);
        }, "dc-segment");
        node.classList.toggle("dc-on", option.value === value);
        return node;
      });
      group.append(...buttons);
      row.append(group);
    } else {
      const select = el("select", "dc-select");
      for (const option of tweak.options) {
        const node = el("option", "", option.label);
        node.value = option.value;
        select.append(node);
      }
      select.value = String(value);
      select.addEventListener("change", () => change(select.value));
      row.append(select);
    }
    // What this tweak drives: counted by each page, outlined on hover.
    const uses = el("div", "dc-tweak-uses");
    row.append(uses);
    tweakRows.set(tweak.var, { row, uses, tweak });
    row.addEventListener("mouseenter", () => showTweak(tweak.var));
    row.addEventListener("mouseleave", () => {
      if (!tweakDragging) showTweak(null);
    });
    row.addEventListener("pointerdown", (event) => {
      if ((event.target as HTMLElement).closest("input")) tweakDragging = true;
    });
    return row;
  }

  function renderTweakButtons(): void {
    const tweaks = declaredTweaks();
    const changed = Object.keys(prune(tweaks, tweakValues)).length > 0;
    const running = agentStatus === "running" || agentStatus === "initializing";
    resetButton.disabled = !changed;
    applyButton.disabled = !changed || running;
    tweakActions.hidden = tweaks.length === 0;
    suggestButton.disabled = !slug || !design?.manifest || running;
    tweakHint.textContent = running ? t("agentBusy") : tweaks.length ? t("tweaksHint") : "";
  }

  /** Rebuilds the panel when the tweaks or their values changed; a control being dragged is left alone. */
  function renderTweaks(force = false): void {
    const tweaks = declaredTweaks();
    tweaksTitle.textContent = `${t("sectionTweaks")} · ${tweaks.length}`;
    const signature = JSON.stringify([tweaks, tweakValues, design?.artboards.map((artboard) => artboard.version)]);
    if (force || signature !== tweaksRendered) {
      tweaksRendered = signature;
      tweakList.innerHTML = "";
      tweakRows.clear();
      if (tweaks.length === 0) tweakList.append(el("div", "dc-side-empty", t("tweaksEmpty")));
      for (const tweak of tweaks) tweakList.append(tweakRow(tweak));
      renderUses();
    }
    renderTweakButtons();
  }

  function countText(kind: "elements" | "artboards" | "openComments", n: number): string {
    return t(`${kind}_${n === 1 ? "one" : "other"}`, { count: String(n) });
  }

  /** Each tweak's reach, as the pages counted it; before they say, a quick look at their CSS. */
  function renderUses(): void {
    for (const { row, uses, tweak } of tweakRows.values()) {
      const reported = [...boards.values()].filter((board) => board.tweakCounts && tweak.var in board.tweakCounts);
      let total = 0;
      let onBoards = 0;
      for (const board of reported) {
        const n = board.tweakCounts![tweak.var]!;
        total += n;
        if (n > 0) onBoards++;
      }
      const unused = reported.length
        ? total === 0
        : !design?.artboards.some((artboard) => artboard.html !== null && usesVariable(artboard.html, tweak.var));
      uses.className = unused ? "dc-tweak-warn" : "dc-tweak-uses";
      uses.textContent = unused
        ? t("tweakUnused", { var: tweak.var })
        : reported.length
          ? `${countText("elements", total)} · ${countText("artboards", onBoards)}`
          : "";
      row.classList.toggle("dc-linked", tweakHoverNames.includes(tweak.var));
    }
  }

  function tweaksVisible(): boolean {
    return !side.hidden && declaredTweaks().length > 0;
  }

  /** Tells the pages which variables the open panel lists, or [] when it is closed. */
  function sendTweakScan(board?: Board): void {
    const names = tweaksVisible() ? declaredTweaks().map((tweak) => tweak.var) : [];
    if (!names.length) {
      tweakHoverNames = [];
      showTweak(null);
    }
    if (board) post(board, { type: "tweak-scan", names });
    else broadcast({ type: "tweak-scan", names });
  }

  function refreshBadges(): void {
    for (const board of boards.values()) {
      if (!board.badge) continue;
      const n = tweakShown && board.tweakCounts ? board.tweakCounts[tweakShown] ?? 0 : 0;
      board.badge.textContent = String(n);
      board.badge.classList.toggle("dc-on", n > 0);
    }
  }

  /** Outlines on every artboard what a tweak drives; null clears. */
  function showTweak(name: string | null): void {
    if (tweakShown === name) return;
    tweakShown = name;
    broadcast({ type: "tweak-show", name });
    refreshBadges();
  }

  function setTweak(tweak: Tweak, value: TweakValue): TweakValue | null {
    const checked = checkValue(tweak, value);
    if (checked === null) return null;
    tweakValues = { ...tweakValues, [tweak.id]: checked };
    // The panel shows this value already; don't rebuild it under the pointer.
    tweaksRendered = JSON.stringify([declaredTweaks(), tweakValues, design?.artboards.map((artboard) => artboard.version)]);
    sendTweaks();
    renderTweakButtons();
    if (tweakSave) clearTimeout(tweakSave);
    tweakSave = setTimeout(() => {
      tweakSave = null;
      void persistTweaks();
    }, 400);
    return checked;
  }

  /** Saves the values on screen, after earlier saves. */
  function persistTweaks(): Promise<boolean> {
    if (tweakSave) {
      clearTimeout(tweakSave);
      tweakSave = null;
    }
    const wanted = slug;
    if (!wanted) return Promise.resolve(false);
    const values = prune(declaredTweaks(), tweakValues);
    tweaksInFlight++;
    const run = async (): Promise<boolean> => {
      try {
        const result = await api.saveTweaks(wanted, values);
        if (slug === wanted) {
          for (const [id, version] of Object.entries(result.versions)) {
            const board = boards.get(id);
            if (board) board.selfVersion = version;
          }
        }
        return true;
      } catch (error) {
        toast(t("tweaksSaveFailed", { error: describeError(error) }));
        return false;
      } finally {
        tweaksInFlight--;
      }
    };
    const next = tweakSaving.then(run, run);
    tweakSaving = next.then(() => undefined);
    return next;
  }

  async function resetTweaks(): Promise<void> {
    tweakValues = {};
    sendTweaks();
    renderTweaks(true);
    await persistTweaks();
  }

  /** The page's CSS is the agent's, so writing values into the design is the agent's job. */
  async function applyTweaks(): Promise<void> {
    if (!slug || !design?.manifest) return;
    applyButton.disabled = true;
    try {
      await persistTweaks();
      await api.sendToAgent(applyTweaksPrompt(slug, design.manifest, tweakValues, design.directory));
      toast(t("tweaksApplying"));
    } catch (error) {
      fail(error);
    } finally {
      renderTweakButtons();
    }
  }

  async function suggestTweaks(): Promise<void> {
    if (!slug || !design) return;
    suggestButton.disabled = true;
    try {
      await api.sendToAgent(tweaksPrompt(slug, design.manifest, design.directory));
      toast(t("tweaksAsked"));
    } catch (error) {
      fail(error);
    } finally {
      renderTweakButtons();
    }
  }

  // ---- Designs -----------------------------------------------------------------------------

  function clearBoards(): void {
    for (const board of boards.values()) board.wrap.remove();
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
    closeDeliverPanel(false);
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
      renderDeliverPanel();
      await loadList();
    } catch (error) {
      fail(error);
      renderDeliverPanel();
    }
  }

  async function deleteDesignAction(summary: DesignSummary, confirm: HTMLButtonElement): Promise<void> {
    if (confirm.disabled) return;
    confirm.disabled = true;
    try {
      const where = await api.deleteDesign(summary.slug);
      deliverAsking = false;
      toast(t("designDeleted", { title: titleOf(summary), path: where }));
      if (slug === summary.slug) await selectDesign(null);
      await loadList();
      renderDeliverPanel();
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
    const groups: Array<[string, Array<[string, string]>]> = [
      [
        t("shortcutsTools"),
        [
          ["P", t("toolRun")],
          ["?", t("shortcutsTitle")],
        ],
      ],
      [
        t("shortcutsView"),
        [
          ["⌘/Ctrl +", t("shortcutZoomIn")],
          ["⌘/Ctrl −", t("shortcutZoomOut")],
          ["⌘/Ctrl 0", t("shortcutFit")],
          ["Shift+G", t("shortcutGuides")],
          [t("keySpace"), t("shortcutPan")],
        ],
      ],
      [
        t("shortcutsEdit"),
        [
          ["⌘/Ctrl Z", t("undo")],
          ["⇧⌘/Ctrl Z", t("redo")],
          [t("keyEnter"), t("shortcutEditText")],
          ["↑ ↓ ← →", t("shortcutNudge")],
          ["Esc", t("shortcutEscape")],
        ],
      ],
      [t("shortcutsRun"), [[t("keyHover"), t("shortcutRun")]]],
    ];
    modal = el("div", "dc-modal");
    modal.dataset.testid = "design-canvas-shortcuts";
    modal.addEventListener("pointerdown", (event) => {
      if (event.target === modal) closeModal();
    });
    const card = el("div", "dc-card dc-shortcuts");
    card.setAttribute("role", "dialog");
    card.setAttribute("aria-modal", "true");
    const titleId = "dc-shortcuts-title";
    card.setAttribute("aria-labelledby", titleId);
    const head = el("div", "dc-shortcuts-head");
    const title = el("h2", "", t("shortcutsTitle"));
    title.id = titleId;
    const close = button(t("close"), "close", closeModal, "dc-btn dc-icon");
    head.append(title, close);
    const body = el("div", "dc-shortcuts-groups");
    for (const [name, rows] of groups) {
      const group = el("div", "dc-shortcuts-group");
      group.append(el("h3", "", name));
      for (const [keys, action] of rows) {
        const row = el("div", "dc-shortcut");
        const column = el("span", "dc-keys");
        const kbd = el("kbd");
        kbd.textContent = keys;
        column.append(kbd);
        row.append(column, el("span", "", action));
        group.append(row);
      }
      body.append(group);
    }
    card.append(head, body);
    modal.append(card);
    root.append(modal);
    close.focus();
  }

  async function selectDesign(next: string | null): Promise<void> {
    if (next === slug && design) return;
    slug = next;
    options.onSlugChange(next);
    design = null;
    // A reload skipped while editing belonged to the design being left.
    latestVersion = null;
    clearTimeout(quietTimer ?? undefined);
    quietTimer = null;
    // A rebuild underway belongs to the design being left.
    clearFeedRetry("design");
    designFeed();
    if (feedDown.design) retryFeed("design");
    comments = [];
    // Undo entries name artboards of the design they came from, so they must not outlive it.
    undoStack.length = 0;
    redoStack.length = 0;
    tweakValues = {};
    sentVars.clear();
    tweaksRendered = "";
    tweakShown = null;
    tweakHoverNames = [];
    updateNotice = null;
    queuedSend = false;
    clearBoards();
    userMoved = false;
    // The report on screen belongs to the design it was published from.
    report = null;
    publishing = false;
    publishingError = null;
    handingOff = false;
    publishToken++;
    handoffToken++;
    closeDeliverPanel(false);
    updateDeliverButton();
    renderPicker();
    renderSide();
    if (!next) return;
    await loadDesign();
  }

  async function loadDesign(): Promise<void> {
    if (!slug) return;
    const wanted = slug;
    const previous = design;
    const previousComments = comments;
    try {
      const next = await api.getDesign(wanted);
      if (destroyed || slug !== wanted) return;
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
      if (!tweakSave && tweaksInFlight === 0) tweakValues = next.tweakValues;
      // The design reads fine when only its comments do not; say so without failing the canvas.
      showBanner(
        next.error ?? (next.commentsError ? `${t("comments")}: ${next.commentsError}` : null),
        next.error ? "error" : "warn",
      );
      if (next.manifest) syncBoards(next);
      else clearBoards();
      refreshComments();
      renderTweaks();
      sendTweaks();
      sendTweakScan();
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

  // ---- Change feed -------------------------------------------------------------------------

  /** Whether a feed has failed since it last spoke; polling covers a feed that is down. */
  const feedDown = { list: !api.watchList, design: !api.watchDesign };
  let tickTimer: ReturnType<typeof setInterval> | null = null;
  let stopListFeed: (() => void) | null = null;
  let stopDesignFeed: (() => void) | null = null;
  /** The version a feed last pushed for the design on screen. */
  let latestVersion: string | null = null;
  let quietTimer: ReturnType<typeof setTimeout> | null = null;
  let ticking = false;
  let tickCount = 0;
  /** The version the list feed pushed last; its hash covers more than `list_designs` does. */
  let feedListVersion: string | null = null;
  /** Rebuilding a feed is paced: 1s, 2s, 4s … capped at `FEED_RETRY_MAX`. */
  const feedRetry: Record<FeedKind, { timer: ReturnType<typeof setTimeout> | null; step: number }> = {
    list: { timer: null, step: 0 },
    design: { timer: null, step: 0 },
  };

  /** Reloading under an open comment box or while the user types in a page would lose their work. */
  function busy(): boolean {
    return popoverEditing() || [...boards.values()].some((board) => board.editing);
  }

  function startPolling(): void {
    if (tickTimer || destroyed) return;
    tickTimer = setInterval(() => void tick(), options.pollMs ?? 1500);
    void tick();
  }

  function stopPolling(): void {
    clearInterval(tickTimer ?? undefined);
    tickTimer = null;
  }

  function syncPolling(): void {
    if (feedDown.list || feedDown.design) startPolling();
    else stopPolling();
  }

  function feedAlive(kind: FeedKind): void {
    feedDown[kind] = false;
    clearFeedRetry(kind);
    syncPolling();
  }

  function clearFeedRetry(kind: FeedKind): void {
    const retry = feedRetry[kind];
    clearTimeout(retry.timer ?? undefined);
    retry.timer = null;
    retry.step = 0;
  }

  /** Polling only covers a failed feed; rebuilding it is what brings live updates back. */
  function retryFeed(kind: FeedKind): void {
    const retry = feedRetry[kind];
    if (retry.timer || destroyed) return;
    const delay = Math.min(FEED_RETRY_MIN * 2 ** retry.step, FEED_RETRY_MAX);
    retry.step += 1;
    retry.timer = setTimeout(() => {
      retry.timer = null;
      if (destroyed) return;
      if (kind === "list") listFeed();
      else designFeed();
      confirmFeed(kind);
    }, delay);
  }

  /**
   * A rebuilt feed cannot vouch for itself: one read over the API says the daemon answers again,
   * which ends both the polling and the retries once it does.
   */
  function confirmFeed(kind: FeedKind): void {
    if (kind === "list") {
      void loadList().then(
        () => {
          if (!destroyed) feedAlive("list");
        },
        () => retryFeed("list"),
      );
      return;
    }
    const wanted = slug;
    if (!wanted) return;
    void api.getDesignVersion(wanted).then(
      (version) => {
        if (destroyed || slug !== wanted) return;
        feedAlive("design");
        latestVersion = version;
        if (!design || version === design.version) return;
        if (busy()) retryWhenQuiet();
        else void loadDesign().catch(() => {});
      },
      () => {
        if (!destroyed && slug === wanted) retryFeed("design");
      },
    );
  }

  function feedFailed(kind: FeedKind, message: string): void {
    if (!feedDown[kind]) console.warn(`[design-canvas] live updates failed: ${message}`);
    feedDown[kind] = true;
    syncPolling();
    retryFeed(kind);
  }

  function listFeed(): void {
    stopListFeed?.();
    stopListFeed = null;
    if (!api.watchList) return;
    stopListFeed = api.watchList(
      (version) => {
        if (destroyed) return;
        feedAlive("list");
        // The feed hashes every workspace it watches, so its version never matches `list_designs`;
        // a version it has not pushed before is what says the list may have changed.
        if (version === feedListVersion) return;
        feedListVersion = version;
        void loadList().catch(() => {});
      },
      (message) => feedFailed("list", message),
    );
  }

  function designFeed(): void {
    stopDesignFeed?.();
    stopDesignFeed = null;
    if (!slug || !api.watchDesign) return;
    const wanted = slug;
    stopDesignFeed = api.watchDesign(
      wanted,
      (version) => {
        if (destroyed || slug !== wanted) return;
        feedAlive("design");
        latestVersion = version;
        if (!design || version === design.version) return;
        if (busy()) retryWhenQuiet();
        else void loadDesign().catch(() => {});
      },
      (message) => feedFailed("design", message),
    );
  }

  /** A change that arrived while the user was editing loads once the editing ends. */
  function retryWhenQuiet(): void {
    if (quietTimer || destroyed) return;
    quietTimer = setTimeout(() => {
      quietTimer = null;
      if (destroyed) return;
      if (busy()) {
        retryWhenQuiet();
        return;
      }
      if (latestVersion && latestVersion !== design?.version) void loadDesign().catch(() => {});
    }, 1000);
  }

  async function tick(): Promise<void> {
    if (ticking || destroyed || doc.hidden) return;
    ticking = true;
    try {
      if (tickCount++ % 3 === 0) await loadList();
      if (slug && design && !popoverEditing() && ![...boards.values()].some((board) => board.editing)) {
        const version = await api.getDesignVersion(slug);
        if (!destroyed && version !== design.version) await loadDesign();
      }
    } catch {
      // A failed poll is retried on the next tick.
    } finally {
      ticking = false;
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
        post(board, { type: "mode", mode });
        post(board, { type: "guides", on: guides });
        post(board, { type: "zoom", zoom: view.zoom });
        post(board, { type: "link-titles", entries: linkTitles() });
        sendTweaks(board);
        sendTweakScan(board);
        sendLayers(board);
        if (tweakShown) post(board, { type: "tweak-show", name: tweakShown });
        sendPins();
        resize(board, message.height);
        break;
      case "size":
        resize(board, message.height);
        break;
      case "pick":
        if (mode === "comment" && !board.editing) openPopover({ kind: "new", boardId: board.view.id, picked: message.picked, viewport: message.viewport });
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
        if (!handleKey(message.key, message.meta, message.shift) && message.key === "Escape") options.onEscape?.();
        break;
      case "moved":
        if (mode === "comment" || mode === "move") queueMove(board, message.dcId, message.before, message.after);
        break;
      case "text-edited":
        if (mode === "comment" || mode === "move") void textEdited(board, message.target, message.before, message.after);
        break;
      case "editing":
        board.editing = message.on;
        if (message.on && popover?.state.kind === "new") closePopover(false);
        break;
      case "tweak-uses":
        board.tweakCounts = message.counts;
        renderUses();
        refreshBadges();
        break;
      case "tweak-hover":
        tweakHoverNames = message.names;
        renderUses();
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
  root.addEventListener("pointermove", () => {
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
      // Never let Escape bubble to Paseo's global shortcut, which would interrupt the running task.
      if (handleKey(event.key, event.metaKey || event.ctrlKey, event.shiftKey)) event.preventDefault();
      else options.onEscape?.();
      event.stopPropagation();
      event.stopImmediatePropagation();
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
    if (deliverPanel && !deliverPanel.node.contains(target) && !deliverPanel.anchor.contains(target)) closeDeliverPanel(false);
    if (menu && !menu.contains(target) && !picker.contains(target)) closeMenu();
  };
  doc.addEventListener("pointerdown", closeMenuOutside, true);
  win.addEventListener("blur", closeMenu);
  // A slider dragged past its row keeps the outlines until it is let go.
  const endTweakDrag = (event: PointerEvent) => {
    if (!tweakDragging) return;
    tweakDragging = false;
    // The pointer was captured by the slider: show whichever tweak it is over now.
    const row = (doc.elementFromPoint(event.clientX, event.clientY) as HTMLElement | null)?.closest?.(".dc-tweak");
    const over = [...tweakRows.values()].find((entry) => entry.row === row);
    showTweak(over ? over.tweak.var : null);
  };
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
  listFeed();
  designFeed();
  syncPolling();

  function renderStatus(): void {
    status.innerHTML = "";
    if (agentStatus === "running" || agentStatus === "initializing") {
      status.append(el("span", "dc-dot"), doc.createTextNode(t("agentWorking")));
    }
  }

  return {
    setTheme(colors, fontSizes) {
      applyTheme(root, colors, fontSizes);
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
    destroy() {
      destroyed = true;
      for (const key of [...pendingMoves.keys()]) void flush(key);
      stopListFeed?.();
      stopDesignFeed?.();
      stopPolling();
      clearFeedRetry("list");
      clearFeedRetry("design");
      clearTimeout(quietTimer ?? undefined);
      quietTimer = null;
      if (toastTimer) clearTimeout(toastTimer);
      resizeObserver.disconnect();
      win.removeEventListener("message", onMessage);
      doc.removeEventListener("pointerdown", closeMenuOutside, true);
      win.removeEventListener("blur", closeMenu);
      win.removeEventListener("pointerup", endTweakDrag);
      win.removeEventListener("pointermove", followPan);
      win.removeEventListener("pointerup", endPan);
      root.remove();
    },
  };
}
