import type { Anchor, Comment, CommentStatus, MoveStyle, TextTarget } from "../../shared/canvas/design";
import type { ArtboardView, DesignSummary, DesignView, PublishedReport } from "../../shared/canvas/rpc";
import type { LayerNode, Picked } from "../../shared/canvas/runtime-protocol";
import type { TweakValues } from "../../shared/canvas/tweaks";
import { icon, type IconName } from "./icons";
import type { Placed } from "./layout";
import type { PluginFontSizes, ThemeColors } from "./styles";

export type Translate = (key: string, values?: Record<string, string>) => string;
export type AgentStatus = "initializing" | "idle" | "running" | "error" | "closed" | null;
export type FeedKind = "list" | "design";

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
  watchList?(onVersion: (version: string) => void, onError: (message: string) => void): () => void;
  watchDesign?(slug: string, onVersion: (version: string) => void, onError: (message: string) => void): () => void;
  addComment(slug: string, body: string, anchor: Anchor): Promise<Comment>;
  updateComment(slug: string, id: string, patch: { body?: string; status?: CommentStatus }): Promise<Comment>;
  deleteComment(slug: string, id: string): Promise<void>;
  markSent(slug: string, ids: string[]): Promise<void>;
  moveElement(slug: string, artboardId: string, dcId: string, style: MoveStyle, expected: string): Promise<{ source: string; version: string }>;
  editText(slug: string, artboardId: string, target: TextTarget, before: string, after: string, expected: string): Promise<{ source: string; version: string }>;
  saveTweaks(slug: string, values: TweakValues): Promise<{ values: TweakValues; versions: Record<string, string> }>;
  moveArtboard(slug: string, artboardId: string, position: { x: number; y: number } | null): Promise<void>;
  sendToAgent(text: string): Promise<void>;
  startDesign(brief: string): Promise<void>;
  renameDesign(slug: string, title: string): Promise<void>;
  deleteDesign(slug: string): Promise<string>;
  exportDesign(slug: string): Promise<{ fileName: string; base64: string }>;
  importDesign(base64: string): Promise<{ slug: string; title: string; kept: string[] }>;
  pickZip(): Promise<Blob | null>;
  publishDesign(slug: string, title?: string): Promise<PublishedReport>;
  handoffDesign(slug: string, reportUrl?: string): Promise<string>;
  startImplementation(input: { slug: string; title: string; prompt: string }): Promise<"agent" | "chat">;
}

export interface CanvasOptions {
  host: HTMLElement;
  t: Translate;
  api: CanvasApi;
  theme: ThemeColors;
  fontSizes?: PluginFontSizes;
  initialSlug: string | null;
  onSlugChange(slug: string | null): void;
  pollMs?: number;
  sendDisabledReason?: string | null;
  onEscape?(): void;
  embedded?: boolean;
  embeddedWorkspace?: boolean;
  /** Optional pre-loaded design snapshot when mounted inside DesktopWorkspace (avoids a duplicate initial fetch). */
  initialDesign?: DesignView | null;
}

export interface CanvasHandle {
  setTheme(colors: ThemeColors, fontSizes?: PluginFontSizes): void;
  setAgentStatus(status: AgentStatus): void;
  select(slug: string): void;
  expectNew(known: readonly string[]): void;
  focusBoard?(artboardId: string): void;
  revealComment?(commentId: string): void;
  syncComments?(comments: readonly Comment[]): void;
  syncDesign?(view: DesignView): void;
  destroy(): void;
}

export interface Board {
  view: ArtboardView;
  wrap: HTMLDivElement;
  label: HTMLDivElement;
  frame: HTMLIFrameElement | null;
  picture: HTMLImageElement | null;
  overlay: HTMLImageElement | null;
  compareSource: string | null;
  compare: number;
  error: HTMLDivElement | null;
  height: number;
  ready: boolean;
  placed: Placed | null;
  selfVersion: string | null;
  writing: Promise<void>;
  editing: boolean;
  tweakCounts: Record<string, number> | null;
  layers: LayerNode[] | null;
  badge: HTMLSpanElement | null;
}

export type UndoEntry =
  | { kind: "element"; boardId: string; dcId: string; before: MoveStyle; after: MoveStyle }
  | { kind: "text"; boardId: string; target: TextTarget; before: string; after: string }
  | { kind: "artboard"; boardId: string; before: { x: number; y: number } | null; after: { x: number; y: number } | null };

export type Popover =
  | {
      kind: "new";
      boardId: string;
      picked: Picked;
      viewport: { x: number; y: number; width: number; height: number };
      canExpand?: boolean;
      canShrink?: boolean;
    }
  | { kind: "existing"; id: string; boardId: string; viewport: { x: number; y: number; width: number; height: number }; editing: boolean };

export interface CanvasDomHelpers {
  el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K];
  button(label: string, iconName: IconName | null, onClick: () => void, className?: string): HTMLButtonElement;
  deliverActionButton(
    label: string,
    iconName: IconName | null,
    onClick: () => void,
    className: string,
    testid: string,
    busy?: string,
  ): HTMLButtonElement;
  panelLink(label: string, iconName: IconName, url: string, testid: string): HTMLAnchorElement;
}

export function createCanvasDom(doc: Document): CanvasDomHelpers {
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

  return { el, button, deliverActionButton, panelLink };
}

export function colorHex(value: string): string | null {
  const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(value);
  if (short) return `#${short[1]}${short[1]}${short[2]}${short[2]}${short[3]}${short[3]}`.toLowerCase();
  return /^#[0-9a-f]{6}$/i.test(value) ? value.toLowerCase() : null;
}

export function buildShortcutsModal(
  dom: CanvasDomHelpers,
  t: Translate,
  onClose: () => void,
): { modal: HTMLDivElement; close: HTMLButtonElement } {
  const { el, button } = dom;
  const groups: Array<[string, Array<[string, string]>]> = [
    [
      t("shortcutsTools"),
      [
        [t("keyDrag"), t("shortcutMarquee")],
        [`Alt + ${t("keyClick")}`, t("shortcutSnapNamed")],
        [`⌘/Ctrl + ${t("keyClick")}`, t("shortcutInteract")],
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
        ["Shift+M", t("shortcutGrayscale")],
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
  const modal = el("div", "dc-modal");
  modal.dataset.testid = "design-canvas-shortcuts";
  modal.addEventListener("pointerdown", (event) => {
    if (event.target === modal) onClose();
  });
  const card = el("div", "dc-card dc-shortcuts");
  card.setAttribute("role", "dialog");
  card.setAttribute("aria-modal", "true");
  const titleId = "dc-shortcuts-title";
  card.setAttribute("aria-labelledby", titleId);
  const head = el("div", "dc-shortcuts-head");
  const title = el("h2", "", t("shortcutsTitle"));
  title.id = titleId;
  const close = button(t("close"), "close", onClose, "dc-btn dc-icon");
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
  return { modal, close };
}
