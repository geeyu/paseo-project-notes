import type { DesignView } from "../../shared/canvas/rpc";
import type { Board, CanvasDomHelpers, Translate } from "./canvas-dom";
import { type bounds, fitView, type View } from "./layout";
import { computeStoryOrder, renderEdgesSvg } from "./spatial-flow";

export interface CanvasStoryDeps {
  doc: Document;
  dom: CanvasDomHelpers;
  t: Translate;
  edgesSvg: SVGSVGElement;
  storyBar: HTMLDivElement;
  storyButton: HTMLButtonElement;
  boards: Map<string, Board>;
  darkTheme: boolean;
  getDesign(): DesignView | null;
  viewportSize(): { width: number; height: number };
  contentBounds(): ReturnType<typeof bounds>;
  boardCameraFor(boardId: string): View | null;
  animateView(target: View, durationMs?: number): void;
  focusBoard(boardId: string): void;
}

export interface CanvasStoryController {
  isActive(): boolean;
  toggle(force?: boolean): void;
  step(delta: 1 | -1): void;
  fitOverview(): void;
  revealBoard(boardId: string, viaEdgeId?: string | null): void;
  renderEdges(): void;
  renderBar(): void;
  setDarkTheme(dark: boolean): void;
  resetForDesignSwitch(): void;
}

export function createCanvasStory(deps: CanvasStoryDeps): CanvasStoryController {
  const { doc, dom, t, edgesSvg, storyBar, storyButton, boards } = deps;
  const { el, button } = dom;

  let darkTheme = deps.darkTheme;
  let storyActive = false;
  let storySequence: string[] = [];
  let storyVisited: string[] = [];
  let storyCursor = 0;
  let storyRevealed = new Set<string>();
  let newestEdgeId: string | null = null;

  function fitOverview(): void {
    const { width, height } = deps.viewportSize();
    deps.animateView(fitView(deps.contentBounds(), width, height), 400);
  }

  function renderEdges(): void {
    const connections = deps.getDesign()?.manifest?.connections ?? [];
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
          revealBoard(targetId, edgeId);
        } else {
          const cam = deps.boardCameraFor(targetId);
          if (cam) deps.animateView(cam, 360);
          else deps.focusBoard(targetId);
        }
      },
    });
    for (const [id, b] of boards) {
      b.wrap.classList.toggle("dc-story-hidden", storyActive && !storyRevealed.has(id));
      b.wrap.classList.toggle("dc-story-active", storyActive && id === activeId);
    }
  }

  function revealBoard(boardId: string, viaEdgeId: string | null = null): void {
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
    renderEdges();
    renderBar();
    const cam = deps.boardCameraFor(boardId);
    if (cam) deps.animateView(cam, 420);
  }

  function step(delta: 1 | -1): void {
    if (!storyActive) return;
    if (delta < 0) {
      if (storyCursor <= 0) return;
      storyCursor -= 1;
      newestEdgeId = null;
      const targetId = storyVisited[storyCursor]!;
      renderEdges();
      renderBar();
      const cam = deps.boardCameraFor(targetId);
      if (cam) deps.animateView(cam, 360);
      return;
    }
    if (storyCursor < storyVisited.length - 1) {
      storyCursor += 1;
      newestEdgeId = null;
      const targetId = storyVisited[storyCursor]!;
      renderEdges();
      renderBar();
      const cam = deps.boardCameraFor(targetId);
      if (cam) deps.animateView(cam, 380);
      return;
    }
    const curId = storyVisited[storyCursor];
    const connections = deps.getDesign()?.manifest?.connections ?? [];
    const outgoing = connections.filter((c) => c.from === curId && !storyRevealed.has(c.to));
    if (outgoing.length > 0) {
      revealBoard(outgoing[0]!.to, outgoing[0]!.id);
      return;
    }
    const nextUnvisited = storySequence.find((id) => !storyRevealed.has(id));
    if (nextUnvisited) {
      const edge = connections.find((c) => c.to === nextUnvisited && storyRevealed.has(c.from));
      revealBoard(nextUnvisited, edge?.id ?? null);
    } else {
      fitOverview();
    }
  }

  function renderBar(): void {
    storyButton.classList.toggle("dc-on", storyActive);
    storyButton.setAttribute("aria-pressed", String(storyActive));
    storyBar.hidden = !storyActive;
    storyBar.replaceChildren();
    if (!storyActive) return;

    const curId = storyVisited[storyCursor] ?? storySequence[0] ?? null;
    const curBoard = curId ? boards.get(curId) : null;
    const connections = deps.getDesign()?.manifest?.connections ?? [];
    const outgoing = curId ? connections.filter((c) => c.from === curId) : [];
    const hasMoreUnrevealed =
      storySequence.some((id) => !storyRevealed.has(id)) || storyCursor < storyVisited.length - 1;

    const prevBtn = button(t("storyPrev"), "arrowLeft", () => step(-1), "dc-btn");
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
        const bBtn = button(
          `${t("storyBranchPrefix")}: ${label}`,
          "arrowRight",
          () => revealBoard(edge.to, edge.id),
          "dc-btn dc-story-branch",
        );
        storyBar.append(bBtn);
      }
    } else {
      const nextBtn = button(
        hasMoreUnrevealed ? t("storyNext") : t("storyOverview"),
        "arrowRight",
        () => step(1),
        "dc-btn dc-primary",
      );
      storyBar.append(nextBtn);
    }

    storyBar.append(
      el("span", "dc-sep"),
      button(t("storyOverview"), "fit", fitOverview, "dc-btn"),
      button(
        t("storyReset"),
        "reopen",
        () => {
          if (storySequence.length === 0) return;
          storyRevealed = new Set([storySequence[0]!]);
          storyVisited = [storySequence[0]!];
          storyCursor = 0;
          newestEdgeId = null;
          renderEdges();
          renderBar();
          const cam = deps.boardCameraFor(storySequence[0]!);
          if (cam) deps.animateView(cam, 380);
        },
        "dc-btn",
      ),
      button(t("storyExit"), "close", () => toggle(false), "dc-btn"),
    );
  }

  function toggle(force?: boolean): void {
    const next = force ?? !storyActive;
    storyActive = next;
    if (!storyActive) {
      newestEdgeId = null;
      renderEdges();
      renderBar();
      return;
    }
    const design = deps.getDesign();
    const ids = design?.artboards.map((a) => a.id) ?? [];
    if (ids.length === 0) {
      storyActive = false;
      renderBar();
      return;
    }
    storySequence = computeStoryOrder(ids, design?.manifest?.connections ?? [], design?.manifest?.storyOrder);
    storyRevealed = new Set([storySequence[0]!]);
    storyVisited = [storySequence[0]!];
    storyCursor = 0;
    newestEdgeId = null;
    renderEdges();
    renderBar();
    const cam = deps.boardCameraFor(storySequence[0]!);
    if (cam) deps.animateView(cam, 420);
  }

  return {
    isActive: () => storyActive,
    toggle,
    step,
    fitOverview,
    revealBoard,
    renderEdges,
    renderBar,
    setDarkTheme(dark) {
      if (dark === darkTheme) return;
      darkTheme = dark;
      renderEdges();
    },
    resetForDesignSwitch() {
      storyActive = false;
      storySequence = [];
      storyVisited = [];
      storyCursor = 0;
      storyRevealed = new Set();
      newestEdgeId = null;
      renderBar();
    },
  };
}
