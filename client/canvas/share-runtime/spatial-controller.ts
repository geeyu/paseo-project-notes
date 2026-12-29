import type { ArtboardConnection, Rect } from "../../../shared/canvas/design";
import { INK_PALETTE, type PresentationInkTool } from "../presentation-ink";
import { computeStoryOrder, renderEdgesSvg } from "../spatial-flow";
import { computePinchStep } from "./lightbox";
import {
  boardIndexOf,
  getEl,
  requestFrameSize,
  type ShareBoardMeta,
  type ShareState,
} from "./router";

interface SpatialNodeRecord {
  el: HTMLDivElement;
  label: HTMLDivElement;
  iframe: HTMLIFrameElement | null;
  image: HTMLImageElement | null;
}

export interface ShareSpatialControllerDeps {
  boards: readonly ShareBoardMeta[];
  connections: readonly ArtboardConnection[];
  explicitStoryOrder: readonly string[];
  state: ShareState;
  measuredHeights: Record<string, number>;
  label(key: string, fallback?: string): string;
  showView(view: "spatial"): void;
  setHash(hash: string): void;
  markActive(): void;
  bindFrameKeys(frame: HTMLIFrameElement | null): void;
  isDarkTheme(): boolean;
  getInkState(): { tool: PresentationInkTool; color: string; strokeCount: number };
  toggleShareInk(tool: "laser" | "pen"): void;
  setInkColor(hex: string): void;
  clearShareInk(): void;
  onExitImmersive(boardId: string | null): void;
}

export interface ShareSpatialController {
  isMounted(): boolean;
  isStoryActive(): boolean;
  startStory(): void;
  exitStory(): void;
  stepStory(delta: number): void;
  fitSpatial(animate: boolean): void;
  selectSpatial(immersive: boolean, pushHash: boolean): void;
  layoutSpatialNode(boardId: string): void;
  handleSpatialNavBoard(matchedId: string): void;
  renderEdges(): void;
  renderBar(): void;
  resetPointers(): void;
  suspendIframes(): void;
  closeMoreIfOpen(): boolean;
  onDocumentClick(raw: Element): void;
}

export function createShareSpatialController(deps: ShareSpatialControllerDeps): ShareSpatialController {
  const { boards, connections, explicitStoryOrder, state, measuredHeights, label } = deps;

  const spatialStage = getEl<HTMLElement>("spatial-stage");
  const spatialWorld = getEl<HTMLElement>("spatial-world");
  const spatialEdges = document.getElementById("spatial-edges") as SVGSVGElement | null;
  const spatialBar = getEl<HTMLElement>("spatial-bar");

  const spatialView: {
    x: number;
    y: number;
    zoom: number;
    animRaf: number;
    transformRaf: number;
    mounted: boolean;
    lastLabelZoom: number;
  } = { x: 48, y: 64, zoom: 0.55, animRaf: 0, transformRaf: 0, mounted: false, lastLabelZoom: -1 };

  let spatialStageRect: { left: number; top: number; width: number; height: number } | null = null;
  let spatialHydrateTimer = 0;
  let spatialMoreOpen = false;
  let resetPointersImpl: () => void = () => {};

  const spatialNodes = new Map<string, SpatialNodeRecord>();
  const spatialRects = new Map<string, Rect>();
  const spatialStory: {
    active: boolean;
    immersive: boolean;
    seq: string[];
    visited: string[];
    cursor: number;
    revealed: Set<string>;
    newestEdgeId: string | null;
  } = {
    active: false,
    immersive: false,
    seq: [],
    visited: [],
    cursor: 0,
    revealed: new Set<string>(),
    newestEdgeId: null,
  };

  function refreshSpatialStageRect(): { left: number; top: number; width: number; height: number } {
    if (spatialStage) {
      const rect = spatialStage.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        spatialStageRect = { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
      }
    }
    return spatialStageRect ?? { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
  }

  function getCachedSpatialStageRect(): { left: number; top: number; width: number; height: number } {
    return spatialStageRect ?? refreshSpatialStageRect();
  }

  function hydrateSpatialNode(board: ShareBoardMeta): void {
    const node = spatialNodes.get(board.id);
    const ifr = node?.iframe;
    if (!ifr) return;
    if (ifr.getAttribute("data-loaded") === "1") return;
    ifr.setAttribute("data-loaded", "1");
    ifr.src = board.src;
  }

  function hydrateSpatialVisible(priorityId?: string): void {
    if (!spatialView.mounted || state.view !== "spatial") return;
    const stageRect = getCachedSpatialStageRect();
    const vw = Math.max(320, stageRect.width || window.innerWidth);
    const vh = Math.max(320, stageRect.height || window.innerHeight);
    const z = Math.max(0.05, spatialView.zoom);
    const padX = vw / z;
    const padY = vh / z;
    const left = -spatialView.x / z - padX;
    const top = -spatialView.y / z - padY;
    const right = (vw - spatialView.x) / z + padX;
    const bottom = (vh - spatialView.y) / z + padY;

    for (const board of boards) {
      if (board.isImage) continue;
      if (spatialStory.active && !spatialStory.revealed.has(board.id) && board.id !== priorityId) continue;
      if (boards.length <= 4 || board.id === priorityId) {
        hydrateSpatialNode(board);
        continue;
      }
      const r = spatialRects.get(board.id);
      if (!r) continue;
      const intersects = r.x + r.width >= left && r.x <= right && r.y + r.height >= top && r.y <= bottom;
      if (intersects) hydrateSpatialNode(board);
    }
  }

  function suspendIframes(): void {
    if (!spatialView.mounted) return;
    if (spatialHydrateTimer) {
      window.clearTimeout(spatialHydrateTimer);
      spatialHydrateTimer = 0;
    }
    if (spatialView.transformRaf) {
      cancelAnimationFrame(spatialView.transformRaf);
      spatialView.transformRaf = 0;
    }
    for (const node of spatialNodes.values()) {
      const ifr = node.iframe;
      if (!ifr || ifr.getAttribute("data-loaded") !== "1") continue;
      ifr.setAttribute("data-loaded", "0");
      ifr.src = "about:blank";
    }
  }

  function scheduleSpatialHydrate(): void {
    if (spatialHydrateTimer) window.clearTimeout(spatialHydrateTimer);
    spatialHydrateTimer = window.setTimeout(() => {
      spatialHydrateTimer = 0;
      hydrateSpatialVisible();
    }, 80);
  }

  function applySpatialTransform(): void {
    spatialView.transformRaf = 0;
    if (!spatialWorld) return;
    spatialWorld.style.transform = `translate3d(${spatialView.x}px,${spatialView.y}px,0) scale(${spatialView.zoom})`;
    if (spatialView.lastLabelZoom !== spatialView.zoom) {
      const prevShow = spatialView.lastLabelZoom >= 0.18;
      const showLbl = spatialView.zoom >= 0.18;
      spatialView.lastLabelZoom = spatialView.zoom;
      if (showLbl || prevShow) {
        for (const board of boards) {
          const node = spatialNodes.get(board.id);
          if (node?.label) {
            node.label.style.transform = `scale(${showLbl ? 1 / spatialView.zoom : 1})`;
            node.label.style.opacity = showLbl ? "1" : "0";
          }
        }
      }
    }
    scheduleSpatialHydrate();
  }

  function scheduleSpatialTransform(): void {
    if (spatialView.transformRaf) return;
    spatialView.transformRaf = requestAnimationFrame(applySpatialTransform);
  }

  function animateSpatialTo(target: { x: number; y: number; zoom: number }, animate: boolean): void {
    if (spatialView.animRaf) {
      cancelAnimationFrame(spatialView.animRaf);
      spatialView.animRaf = 0;
    }
    const reduced =
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (!animate || reduced) {
      spatialView.x = target.x;
      spatialView.y = target.y;
      spatialView.zoom = target.zoom;
      applySpatialTransform();
      return;
    }
    const sx = spatialView.x;
    const sy = spatialView.y;
    const sz = spatialView.zoom;
    const t0 = performance.now();
    const dur = 400;
    const tick = (now: number) => {
      const p = Math.min(1, (now - t0) / dur);
      const ease = 1 - Math.pow(1 - p, 3);
      spatialView.x = sx + (target.x - sx) * ease;
      spatialView.y = sy + (target.y - sy) * ease;
      spatialView.zoom = sz + (target.zoom - sz) * ease;
      applySpatialTransform();
      if (p < 1) spatialView.animRaf = requestAnimationFrame(tick);
      else spatialView.animRaf = 0;
    };
    spatialView.animRaf = requestAnimationFrame(tick);
  }

  function spatialBounds(): Rect {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const board of boards) {
      const r = spatialRects.get(board.id);
      if (!r) continue;
      if (r.x < minX) minX = r.x;
      if (r.y - 44 < minY) minY = r.y - 44;
      if (r.x + r.width > maxX) maxX = r.x + r.width;
      if (r.y + r.height > maxY) maxY = r.y + r.height;
    }
    return Number.isFinite(minX)
      ? { x: minX, y: minY, width: Math.max(1, maxX - minX), height: Math.max(1, maxY - minY) }
      : { x: 0, y: 0, width: 1200, height: 800 };
  }

  function fitSpatial(animate: boolean): void {
    if (!spatialStage) return;
    const rect = refreshSpatialStageRect();
    const vw = Math.max(320, rect.width || window.innerWidth);
    const vh = Math.max(320, rect.height || window.innerHeight);
    const bottomReserve = 76;
    const usableH = Math.max(200, vh - bottomReserve);
    const b = spatialBounds();
    const pad = vw < 640 ? 28 : 64;
    const z = Math.max(0.08, Math.min(1, Math.min((vw - pad * 2) / b.width, (usableH - pad * 2) / b.height)));
    animateSpatialTo(
      { zoom: z, x: (vw - b.width * z) / 2 - b.x * z, y: (usableH - b.height * z) / 2 - b.y * z },
      animate,
    );
    hydrateSpatialVisible();
  }

  function focusSpatialNode(id: string, animate: boolean): void {
    const r = spatialRects.get(id);
    if (!spatialStage || !r) return;
    hydrateSpatialVisible(id);
    const rect = getCachedSpatialStageRect();
    const vw = Math.max(320, rect.width || window.innerWidth);
    const vh = Math.max(320, rect.height || window.innerHeight);
    const bottomReserve = 76;
    const usableH = Math.max(200, vh - bottomReserve);
    const padX = vw < 640 ? 24 : 76;
    const padY = vw < 640 ? 36 : 72;
    const focusH = Math.min(r.height, 920);
    const z = Math.max(
      0.24,
      Math.min(1.05, Math.min((vw - padX * 2) / r.width, (usableH - padY * 2) / focusH)),
    );
    animateSpatialTo(
      {
        zoom: z,
        x: (vw - r.width * z) / 2 - r.x * z,
        y: Math.max(32, (usableH - focusH * z) / 2) - r.y * z,
      },
      animate,
    );
  }

  function renderEdges(): void {
    const activeId = spatialStory.active ? (spatialStory.visited[spatialStory.cursor] ?? null) : null;
    for (const board of boards) {
      const nd = spatialNodes.get(board.id);
      if (!nd) continue;
      nd.el.classList.toggle("is-hidden", spatialStory.active && !spatialStory.revealed.has(board.id));
      nd.el.classList.toggle("is-active", spatialStory.active && board.id === activeId);
    }
    if (!spatialEdges) return;
    renderEdgesSvg({
      svg: spatialEdges,
      doc: document,
      rects: spatialRects,
      connections,
      storyActive: spatialStory.active,
      revealedIds: spatialStory.revealed,
      activeBoardId: activeId,
      newestEdgeId: spatialStory.newestEdgeId,
      dark: deps.isDarkTheme(),
      onSelectTarget(toId, edgeId) {
        if (spatialStory.active) revealStoryNode(toId, edgeId);
        else focusSpatialNode(toId, true);
      },
    });
  }

  function revealStoryNode(id: string, edgeId: string | null): void {
    spatialStory.revealed.add(id);
    spatialStory.newestEdgeId = edgeId;
    const exIdx = spatialStory.visited.indexOf(id);
    if (exIdx >= 0 && exIdx <= spatialStory.cursor) {
      spatialStory.cursor = exIdx;
    } else {
      spatialStory.visited = [...spatialStory.visited.slice(0, spatialStory.cursor + 1), id];
      spatialStory.cursor = spatialStory.visited.length - 1;
    }
    renderEdges();
    renderBar();
    focusSpatialNode(id, true);
  }

  function stepStory(delta: number): void {
    if (!spatialStory.active) return;
    if (delta < 0) {
      if (spatialStory.cursor <= 0) return;
      spatialStory.cursor -= 1;
      spatialStory.newestEdgeId = null;
      renderEdges();
      renderBar();
      const prevId = spatialStory.visited[spatialStory.cursor];
      if (prevId) focusSpatialNode(prevId, true);
      return;
    }
    if (spatialStory.cursor < spatialStory.visited.length - 1) {
      spatialStory.cursor += 1;
      spatialStory.newestEdgeId = null;
      renderEdges();
      renderBar();
      const nextVisited = spatialStory.visited[spatialStory.cursor];
      if (nextVisited) focusSpatialNode(nextVisited, true);
      return;
    }
    const curId = spatialStory.visited[spatialStory.cursor];
    const outgoing = connections.filter((c) => c.from === curId && !spatialStory.revealed.has(c.to));
    if (outgoing.length > 0) {
      revealStoryNode(outgoing[0]!.to, outgoing[0]!.id);
      return;
    }
    const nextId = spatialStory.seq.find((id) => !spatialStory.revealed.has(id));
    if (nextId) {
      const edge = connections.find((c) => c.to === nextId && spatialStory.revealed.has(c.from));
      revealStoryNode(nextId, edge?.id ?? null);
    } else {
      fitSpatial(true);
    }
  }

  function startStory(): void {
    spatialStory.seq = computeStoryOrder(
      boards.map((b) => b.id),
      connections,
      explicitStoryOrder,
    );
    const first = spatialStory.seq[0];
    if (!first) return;
    spatialStory.active = true;
    spatialStory.revealed = new Set([first]);
    spatialStory.visited = [first];
    spatialStory.cursor = 0;
    spatialStory.newestEdgeId = null;
    renderEdges();
    renderBar();
    focusSpatialNode(first, true);
  }

  function exitStory(): void {
    spatialStory.active = false;
    spatialStory.newestEdgeId = null;
    if (spatialStory.immersive) {
      spatialStory.immersive = false;
      document.body.removeAttribute("data-spatial-immersive");
      deps.onExitImmersive(state.boardId);
      return;
    }
    renderEdges();
    renderBar();
    fitSpatial(true);
  }

  function renderBar(): void {
    if (!spatialBar) return;
    while (spatialBar.firstChild) spatialBar.removeChild(spatialBar.firstChild);
    const mkBtn = (text: string, cls: string, onClick: () => void, disabled = false): HTMLButtonElement => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = `demo-btn${cls ? ` ${cls}` : ""}`;
      b.textContent = text;
      b.disabled = disabled;
      b.addEventListener("click", onClick);
      return b;
    };
    const mkSep = (): HTMLSpanElement => {
      const s = document.createElement("span");
      s.className = "demo-sep";
      return s;
    };

    const secondary = document.createElement("div");
    secondary.className = `capsule-secondary${spatialMoreOpen ? " is-open" : ""}`;

    if (!spatialStory.active) {
      spatialBar.appendChild(mkBtn(label("spatialStoryStart"), "active", startStory));
      spatialBar.appendChild(mkBtn(label("spatialStoryFit"), "", () => fitSpatial(true)));
    } else {
      const curId = spatialStory.visited[spatialStory.cursor] ?? spatialStory.seq[0] ?? "";
      const curBoard = boards[boardIndexOf(boards, curId)];
      const revCount = spatialStory.revealed.size;
      spatialBar.appendChild(
        mkBtn(`‹ ${label("spatialStoryPrev")}`, "capsule-compact", () => stepStory(-1), spatialStory.cursor <= 0),
      );
      const posSpan = document.createElement("span");
      posSpan.className = "capsule-pos";
      posSpan.textContent = `${revCount}/${spatialStory.seq.length} · ${curBoard ? curBoard.displayTitle || curBoard.title : curId}`;
      spatialBar.appendChild(posSpan);

      const outgoing = connections.filter((c) => c.from === curId);
      if (outgoing.length >= 2) {
        const firstEdge = outgoing[0]!;
        const firstTb = boards[boardIndexOf(boards, firstEdge.to)];
        const firstLbl = firstEdge.label || (firstTb ? firstTb.displayTitle || firstTb.title : firstEdge.to);
        spatialBar.appendChild(
          mkBtn(`${label("spatialBranchPrefix")}: ${firstLbl} ›`, "active", () =>
            revealStoryNode(firstEdge.to, firstEdge.id),
          ),
        );
        for (const edge of outgoing.slice(1, 3)) {
          const tb = boards[boardIndexOf(boards, edge.to)];
          const lbl = edge.label || (tb ? tb.displayTitle || tb.title : edge.to);
          secondary.appendChild(
            mkBtn(`${label("spatialBranchPrefix")}: ${lbl} ›`, "active", () => {
              spatialMoreOpen = false;
              revealStoryNode(edge.to, edge.id);
            }),
          );
        }
      } else {
        const hasMore = revCount < spatialStory.seq.length || spatialStory.cursor < spatialStory.visited.length - 1;
        spatialBar.appendChild(
          mkBtn(`${hasMore ? label("spatialStoryNext") : label("spatialStoryFit")} ›`, "active", () =>
            stepStory(1),
          ),
        );
      }
      secondary.appendChild(mkSep());
      secondary.appendChild(
        mkBtn(label("spatialStoryFit"), "", () => {
          spatialMoreOpen = false;
          renderBar();
          fitSpatial(true);
        }),
      );
      secondary.appendChild(
        mkBtn(label("spatialStoryReset"), "", () => {
          spatialMoreOpen = false;
          startStory();
        }),
      );
      secondary.appendChild(
        mkBtn(label("spatialStoryExit"), "", () => {
          spatialMoreOpen = false;
          exitStory();
        }),
      );
    }

    const ink = deps.getInkState();
    secondary.appendChild(mkSep());
    secondary.appendChild(
      mkBtn(label("inkLaser"), ink.tool === "laser" ? "active" : "", () => deps.toggleShareInk("laser")),
    );
    secondary.appendChild(
      mkBtn(label("inkPen"), ink.tool === "pen" ? "active" : "", () => deps.toggleShareInk("pen")),
    );
    if (ink.tool === "pen") {
      for (const hex of INK_PALETTE) {
        const d = document.createElement("button");
        d.type = "button";
        d.className = `ink-dot${ink.color === hex ? " active" : ""}`;
        d.style.backgroundColor = hex;
        d.addEventListener("click", () => {
          deps.setInkColor(hex);
          renderBar();
        });
        secondary.appendChild(d);
      }
    }
    if (ink.strokeCount > 0) {
      secondary.appendChild(mkBtn(label("inkClear"), "", deps.clearShareInk));
    }

    const moreBtn = document.createElement("button");
    moreBtn.type = "button";
    moreBtn.className = `demo-btn capsule-more-btn${spatialMoreOpen ? " active" : ""}`;
    moreBtn.textContent = "⋯";
    moreBtn.setAttribute("aria-expanded", spatialMoreOpen ? "true" : "false");
    const moreLabel = label("moreControls", "More controls");
    moreBtn.title = moreLabel;
    moreBtn.setAttribute("aria-label", moreLabel);
    moreBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      spatialMoreOpen = !spatialMoreOpen;
      renderBar();
    });

    spatialBar.appendChild(secondary);
    spatialBar.appendChild(moreBtn);
  }

  function layoutSpatialNode(boardId: string): void {
    const node = spatialNodes.get(boardId);
    const rect = spatialRects.get(boardId);
    if (!node || !rect) return;
    const idx = boardIndexOf(boards, boardId);
    if (idx < 0) return;
    const b = boards[idx]!;
    const baseH = b.height || (rect.width <= 520 ? 844 : 720);
    const measured = measuredHeights[boardId] || 0;
    const nextH = Math.min(24000, Math.max(baseH, measured));
    if (rect.height !== nextH) {
      rect.height = nextH;
      node.el.style.height = `${nextH}px`;
      renderEdges();
    }
  }

  function mountSpatialOnce(): void {
    if (spatialView.mounted || !spatialWorld || !spatialStage) return;
    spatialView.mounted = true;
    let cursorX = 0;
    for (const b of boards) {
      const bw = b.width || 1100;
      const baseH = b.height || (bw <= 520 ? 844 : 720);
      const bh = Math.min(24000, Math.max(baseH, measuredHeights[b.id] || 0));
      const bx = typeof b.x === "number" ? b.x : cursorX;
      const by = typeof b.y === "number" ? b.y : 64;
      cursorX = Math.max(cursorX, bx + bw + 180);
      spatialRects.set(b.id, { x: bx, y: by, width: bw, height: bh });

      const wrap = document.createElement("div");
      wrap.className = "spatial-node";
      wrap.setAttribute("data-spatial-board", b.id);
      wrap.style.left = `${bx}px`;
      wrap.style.top = `${by}px`;
      wrap.style.width = `${bw}px`;
      wrap.style.height = `${bh}px`;

      const lbl = document.createElement("div");
      lbl.className = "spatial-node-label";
      lbl.textContent = b.title;
      lbl.addEventListener("click", (ev) => {
        ev.stopPropagation();
        focusSpatialNode(b.id, true);
      });
      wrap.appendChild(lbl);

      if (b.isImage) {
        const img = document.createElement("img");
        img.className = "spatial-node-img";
        img.alt = b.title;
        img.src = b.src;
        img.setAttribute("data-board-id", b.id);
        img.addEventListener("load", () => {
          if (!b.height && img.naturalWidth > 0 && img.naturalHeight > 0) {
            const nextH = Math.min(24000, Math.max(120, Math.round(bw * (img.naturalHeight / img.naturalWidth))));
            measuredHeights[b.id] = nextH;
            const r = spatialRects.get(b.id);
            if (r && r.height !== nextH) {
              r.height = nextH;
              wrap.style.height = `${nextH}px`;
              renderEdges();
            }
          }
        });
        wrap.appendChild(img);
        spatialWorld.appendChild(wrap);
        spatialNodes.set(b.id, { el: wrap, label: lbl, iframe: null, image: img });
      } else {
        const ifr = document.createElement("iframe");
        ifr.setAttribute("sandbox", "allow-scripts");
        ifr.setAttribute("loading", "lazy");
        ifr.setAttribute("data-board-id", b.id);
        ifr.setAttribute("data-src", b.src);
        ifr.setAttribute("data-loaded", "0");
        ifr.title = b.title;
        ifr.addEventListener("load", () => {
          if (ifr.getAttribute("data-loaded") !== "1") return;
          deps.bindFrameKeys(ifr);
          requestFrameSize(ifr);
        });
        wrap.appendChild(ifr);
        spatialWorld.appendChild(wrap);
        spatialNodes.set(b.id, { el: wrap, label: lbl, iframe: ifr, image: null });
      }
    }

    if (typeof ResizeObserver === "function") {
      new ResizeObserver(() => {
        if (state.view === "spatial") {
          refreshSpatialStageRect();
          scheduleSpatialHydrate();
        }
      }).observe(spatialStage);
    }

    spatialStage.addEventListener(
      "wheel",
      (ev) => {
        ev.preventDefault();
        const rect = getCachedSpatialStageRect();
        const px = ev.clientX - rect.left;
        const py = ev.clientY - rect.top;
        if (ev.ctrlKey || ev.metaKey || (Math.abs(ev.deltaY) > 0 && Math.abs(ev.deltaX) === 0)) {
          const factor = Math.exp(-Math.max(-60, Math.min(60, ev.deltaY)) * 0.008);
          const nextZ = Math.max(0.08, Math.min(3, spatialView.zoom * factor));
          const wx = (px - spatialView.x) / spatialView.zoom;
          const wy = (py - spatialView.y) / spatialView.zoom;
          spatialView.zoom = nextZ;
          spatialView.x = px - wx * nextZ;
          spatialView.y = py - wy * nextZ;
        } else {
          spatialView.x -= ev.deltaX;
          spatialView.y -= ev.deltaY;
        }
        scheduleSpatialTransform();
      },
      { passive: false },
    );

    const activePointers = new Map<number, { x: number; y: number }>();
    let pinchPrev: { midX: number; midY: number; dist: number } | null = null;
    let singleDrag: {
      id: number;
      startX: number;
      startY: number;
      vx: number;
      vy: number;
      moved: boolean;
      targetBoardId: string | null;
    } | null = null;
    let lastSpatialTap: { time: number; x: number; y: number; boardId: string | null } = {
      time: 0,
      x: 0,
      y: 0,
      boardId: null,
    };

    const getPinchMetrics = () => {
      const vals = Array.from(activePointers.values());
      const p1 = vals[0]!;
      const p2 = vals[1]!;
      return {
        midX: (p1.x + p2.x) / 2,
        midY: (p1.y + p2.y) / 2,
        dist: Math.hypot(p2.x - p1.x, p2.y - p1.y),
      };
    };

    spatialStage.addEventListener("dblclick", (ev) => {
      const target = ev.target instanceof Element ? ev.target : null;
      const nodeEl = target?.closest<HTMLElement>("[data-spatial-board]");
      const boardId = nodeEl?.getAttribute("data-spatial-board");
      if (boardId) {
        ev.preventDefault();
        focusSpatialNode(boardId, true);
      }
    });

    spatialStage.addEventListener("pointerdown", (ev) => {
      if (ev.pointerType === "mouse" && ev.button !== 0 && ev.button !== 1) return;
      const target = ev.target instanceof Element ? ev.target : null;
      if (target?.closest(".spatial-node-label, .spatial-edge, .dc-edge")) return;
      if (spatialView.animRaf) {
        cancelAnimationFrame(spatialView.animRaf);
        spatialView.animRaf = 0;
      }
      const rect = refreshSpatialStageRect();
      const px = ev.clientX - rect.left;
      const py = ev.clientY - rect.top;
      activePointers.set(ev.pointerId, { x: px, y: py });
      try {
        spatialStage.setPointerCapture?.(ev.pointerId);
      } catch {
        // Ignore capture failure.
      }
      if (activePointers.size >= 2) {
        singleDrag = null;
        pinchPrev = getPinchMetrics();
      } else {
        pinchPrev = null;
        const hitBoard = target?.closest<HTMLElement>("[data-spatial-board]")?.getAttribute("data-spatial-board") ?? null;
        singleDrag = {
          id: ev.pointerId,
          startX: px,
          startY: py,
          vx: spatialView.x,
          vy: spatialView.y,
          moved: false,
          targetBoardId: hitBoard,
        };
      }
      spatialStage.classList.add("is-dragging");
      spatialWorld.classList.add("is-dragging");
    });

    spatialStage.addEventListener("pointermove", (ev) => {
      if (!activePointers.has(ev.pointerId)) return;
      const rect = getCachedSpatialStageRect();
      const px = ev.clientX - rect.left;
      const py = ev.clientY - rect.top;
      activePointers.set(ev.pointerId, { x: px, y: py });

      if (activePointers.size >= 2 && pinchPrev) {
        const next = getPinchMetrics();
        const stepped = computePinchStep(
          { x: spatialView.x, y: spatialView.y, scale: spatialView.zoom },
          pinchPrev.midX,
          pinchPrev.midY,
          pinchPrev.dist,
          next.midX,
          next.midY,
          next.dist,
          0.08,
          3.0,
        );
        spatialView.x = stepped.x;
        spatialView.y = stepped.y;
        spatialView.zoom = stepped.scale;
        pinchPrev = next;
        scheduleSpatialTransform();
      } else if (singleDrag && singleDrag.id === ev.pointerId) {
        const dx = px - singleDrag.startX;
        const dy = py - singleDrag.startY;
        if (Math.hypot(dx, dy) > 5) singleDrag.moved = true;
        spatialView.x = singleDrag.vx + dx;
        spatialView.y = singleDrag.vy + dy;
        scheduleSpatialTransform();
      }
    });

    resetPointersImpl = () => {
      activePointers.clear();
      pinchPrev = null;
      singleDrag = null;
      spatialStage.classList.remove("is-dragging");
      spatialWorld.classList.remove("is-dragging");
    };

    const endSpatialDrag = (ev: PointerEvent) => {
      if (!activePointers.has(ev.pointerId)) return;
      const wasTap =
        singleDrag &&
        singleDrag.id === ev.pointerId &&
        !singleDrag.moved &&
        activePointers.size === 1 &&
        ev.type === "pointerup";
      const tapBoardId = singleDrag?.targetBoardId ?? null;
      const tapPos = activePointers.get(ev.pointerId);
      activePointers.delete(ev.pointerId);

      if (activePointers.size >= 2) {
        pinchPrev = getPinchMetrics();
        singleDrag = null;
      } else if (activePointers.size === 1) {
        const [remainId, remainPos] = Array.from(activePointers.entries())[0]!;
        pinchPrev = null;
        singleDrag = {
          id: remainId,
          startX: remainPos.x,
          startY: remainPos.y,
          vx: spatialView.x,
          vy: spatialView.y,
          moved: true,
          targetBoardId: null,
        };
      } else if (activePointers.size === 0) {
        pinchPrev = null;
        singleDrag = null;
        spatialStage.classList.remove("is-dragging");
        spatialWorld.classList.remove("is-dragging");
      }

      if (wasTap && tapPos && tapBoardId) {
        const now = Date.now();
        if (
          now - lastSpatialTap.time < 320 &&
          lastSpatialTap.boardId === tapBoardId &&
          Math.hypot(tapPos.x - lastSpatialTap.x, tapPos.y - lastSpatialTap.y) < 28
        ) {
          lastSpatialTap = { time: 0, x: 0, y: 0, boardId: null };
          focusSpatialNode(tapBoardId, true);
        } else {
          lastSpatialTap = { time: now, x: tapPos.x, y: tapPos.y, boardId: tapBoardId };
        }
      }
    };
    spatialStage.addEventListener("pointerup", endSpatialDrag);
    spatialStage.addEventListener("pointercancel", endSpatialDrag);
    spatialStage.addEventListener("lostpointercapture", endSpatialDrag);
  }

  function selectSpatial(immersive: boolean, pushHash: boolean): void {
    if (!boards.length) return;
    mountSpatialOnce();
    spatialStory.immersive = immersive;
    if (spatialStory.immersive) document.body.setAttribute("data-spatial-immersive", "true");
    else document.body.removeAttribute("data-spatial-immersive");
    deps.showView("spatial");
    refreshSpatialStageRect();
    if (pushHash) deps.setHash("#spatial");
    if (immersive || connections.length) {
      startStory();
    } else {
      spatialStory.active = false;
      renderEdges();
      renderBar();
      fitSpatial(false);
    }
    hydrateSpatialVisible();
  }

  function handleSpatialNavBoard(matchedId: string): void {
    if (spatialStory.active) {
      const edge = connections.find((c) => c.to === matchedId && spatialStory.revealed.has(c.from));
      revealStoryNode(matchedId, edge?.id ?? null);
    } else {
      state.boardId = matchedId;
      deps.markActive();
      focusSpatialNode(matchedId, true);
    }
  }

  return {
    isMounted: () => spatialView.mounted,
    isStoryActive: () => spatialStory.active,
    startStory,
    exitStory,
    stepStory,
    fitSpatial,
    selectSpatial,
    layoutSpatialNode,
    handleSpatialNavBoard,
    renderEdges,
    renderBar,
    resetPointers: () => resetPointersImpl(),
    suspendIframes,
    closeMoreIfOpen() {
      if (!spatialMoreOpen) return false;
      spatialMoreOpen = false;
      renderBar();
      return true;
    },
    onDocumentClick(raw) {
      if (spatialMoreOpen && !raw.closest("#spatial-bar")) {
        spatialMoreOpen = false;
        renderBar();
      }
    },
  };
}
