import type { ArtboardConnection, ArtboardPort, Rect } from "../../shared/canvas/design";

/**
 * Pure geometry and storytelling sequence helpers for the Spatial Infinite Flow Canvas:
 * - Topological narrative ordering (`storyOrder` -> roots -> outgoing edges -> remaining boards)
 * - Smooth cubic Bézier port-to-port routing between artboards in world coordinates
 * - SVG connector layer rendering with animated draw-out for newly revealed edges
 */

export interface RoutedEdge {
  connection: ArtboardConnection;
  d: string;
  labelX: number;
  labelY: number;
  lengthEstimate: number;
}

export function computeStoryOrder(
  artboardIds: readonly string[],
  connections: readonly ArtboardConnection[] = [],
  explicitOrder?: readonly string[],
): string[] {
  const valid = new Set(artboardIds);
  const result: string[] = [];
  const seen = new Set<string>();

  if (explicitOrder?.length) {
    for (const id of explicitOrder) {
      if (valid.has(id) && !seen.has(id)) {
        seen.add(id);
        result.push(id);
      }
    }
  }

  if (connections.length > 0 && result.length < artboardIds.length) {
    const outgoing = new Map<string, string[]>();
    const inDegree = new Map<string, number>();
    for (const id of artboardIds) {
      outgoing.set(id, []);
      inDegree.set(id, 0);
    }
    for (const conn of connections) {
      if (!valid.has(conn.from) || !valid.has(conn.to)) continue;
      outgoing.get(conn.from)!.push(conn.to);
      inDegree.set(conn.to, (inDegree.get(conn.to) ?? 0) + 1);
    }
    const queue = artboardIds.filter((id) => !seen.has(id) && (inDegree.get(id) ?? 0) === 0);
    if (queue.length === 0) {
      const first = artboardIds.find((id) => !seen.has(id));
      if (first) queue.push(first);
    }
    while (queue.length > 0) {
      const cur = queue.shift()!;
      if (seen.has(cur)) continue;
      seen.add(cur);
      result.push(cur);
      for (const next of outgoing.get(cur) ?? []) {
        if (!seen.has(next)) queue.push(next);
      }
    }
  }

  for (const id of artboardIds) {
    if (!seen.has(id)) {
      seen.add(id);
      result.push(id);
    }
  }
  return result;
}

function resolvePorts(
  from: Rect,
  to: Rect,
  fromPort: ArtboardPort = "auto",
  toPort: ArtboardPort = "auto",
): { start: "right" | "left" | "top" | "bottom"; end: "right" | "left" | "top" | "bottom" } {
  const fcx = from.x + from.width / 2;
  const fcy = from.y + from.height / 2;
  const tcx = to.x + to.width / 2;
  const tcy = to.y + to.height / 2;
  const dx = tcx - fcx;
  const dy = tcy - fcy;

  let start: "right" | "left" | "top" | "bottom";
  let end: "right" | "left" | "top" | "bottom";

  if (Math.abs(dx) >= Math.abs(dy) * 0.72) {
    start = dx >= 0 ? "right" : "left";
    end = dx >= 0 ? "left" : "right";
  } else {
    start = dy >= 0 ? "bottom" : "top";
    end = dy >= 0 ? "top" : "bottom";
  }
  if (fromPort !== "auto") start = fromPort;
  if (toPort !== "auto") end = toPort;
  return { start, end };
}

function portAnchor(rect: Rect, side: "right" | "left" | "top" | "bottom"): { x: number; y: number; nx: number; ny: number } {
  switch (side) {
    case "right": return { x: rect.x + rect.width, y: rect.y + rect.height / 2, nx: 1, ny: 0 };
    case "left": return { x: rect.x, y: rect.y + rect.height / 2, nx: -1, ny: 0 };
    case "bottom": return { x: rect.x + rect.width / 2, y: rect.y + rect.height, nx: 0, ny: 1 };
    case "top": return { x: rect.x + rect.width / 2, y: rect.y, nx: 0, ny: -1 };
  }
}

export function routeConnection(connection: ArtboardConnection, from: Rect, to: Rect): RoutedEdge {
  const { start, end } = resolvePorts(from, to, connection.fromPort ?? "auto", connection.toPort ?? "auto");
  const p1 = portAnchor(from, start);
  const p2 = portAnchor(to, end);
  const dist = Math.hypot(p2.x - p1.x, p2.y - p1.y);
  const tension = Math.min(260, Math.max(64, dist * 0.36));
  const c1x = p1.x + p1.nx * tension;
  const c1y = p1.y + p1.ny * tension;
  const c2x = p2.x + p2.nx * tension;
  const c2y = p2.y + p2.ny * tension;
  // Exact cubic Bézier midpoint at t = 0.5
  const labelX = 0.125 * p1.x + 0.375 * c1x + 0.375 * c2x + 0.125 * p2.x;
  const labelY = 0.125 * p1.y + 0.375 * c1y + 0.375 * c2y + 0.125 * p2.y;
  const d = `M ${p1.x.toFixed(1)} ${p1.y.toFixed(1)} C ${c1x.toFixed(1)} ${c1y.toFixed(1)}, ${c2x.toFixed(1)} ${c2y.toFixed(1)}, ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`;
  return { connection, d, labelX, labelY, lengthEstimate: Math.max(120, Math.round(dist * 1.25)) };
}

const EDGE_COLORS_LIGHT: Record<string, string> = {
  default: "#64748b",
  accent: "#2563eb",
  success: "#16a34a",
  danger: "#dc2626",
};

const EDGE_COLORS_DARK: Record<string, string> = {
  default: "#94a3b8",
  accent: "#60a5fa",
  success: "#4ade80",
  danger: "#f87171",
};

const SVG_NS = "http://www.w3.org/2000/svg";

export interface RenderEdgesOptions {
  svg: SVGSVGElement;
  doc: Document;
  rects: ReadonlyMap<string, Rect>;
  connections: readonly ArtboardConnection[];
  storyActive: boolean;
  revealedIds: ReadonlySet<string>;
  activeBoardId: string | null;
  newestEdgeId: string | null;
  /** Use higher-luminance connector strokes for dark canvas backgrounds. */
  dark?: boolean;
  onSelectTarget(targetBoardId: string, edgeId: string): void;
}

export function renderEdgesSvg(opts: RenderEdgesOptions): void {
  const { svg, doc, rects, connections, storyActive, revealedIds, activeBoardId, newestEdgeId, dark = false, onSelectTarget } = opts;
  const palette = dark ? EDGE_COLORS_DARK : EDGE_COLORS_LIGHT;
  svg.replaceChildren();
  if (connections.length === 0) {
    svg.style.display = "none";
    return;
  }
  svg.style.display = "block";

  // Give the SVG an explicit world-space bounding box and matching 1:1 viewBox covering
  // every connected artboard plus Bézier tension/label margin. A 1x1 overflow:visible SVG
  // gets sub-pixel culled by Blink/Skia when zoomed below ~50%.
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const conn of connections) {
    const fromRect = rects.get(conn.from);
    const toRect = rects.get(conn.to);
    if (!fromRect || !toRect) continue;
    minX = Math.min(minX, fromRect.x, toRect.x);
    minY = Math.min(minY, fromRect.y, toRect.y);
    maxX = Math.max(maxX, fromRect.x + fromRect.width, toRect.x + toRect.width);
    maxY = Math.max(maxY, fromRect.y + fromRect.height, toRect.y + toRect.height);
  }
  if (!Number.isFinite(minX)) {
    svg.style.display = "none";
    return;
  }
  const pad = 320;
  const vx = Math.floor(minX - pad);
  const vy = Math.floor(minY - pad);
  const vw = Math.max(1, Math.ceil(maxX - minX + pad * 2));
  const vh = Math.max(1, Math.ceil(maxY - minY + pad * 2));
  svg.style.left = `${vx}px`;
  svg.style.top = `${vy}px`;
  svg.style.width = `${vw}px`;
  svg.style.height = `${vh}px`;
  svg.setAttribute("viewBox", `${vx} ${vy} ${vw} ${vh}`);

  const defs = doc.createElementNS(SVG_NS, "defs");
  for (const [key, stroke] of Object.entries(palette)) {
    const marker = doc.createElementNS(SVG_NS, "marker");
    marker.setAttribute("id", `dc-arrow-${key}`);
    marker.setAttribute("viewBox", "0 0 12 12");
    marker.setAttribute("refX", "10");
    marker.setAttribute("refY", "6");
    marker.setAttribute("markerWidth", "10");
    marker.setAttribute("markerHeight", "10");
    marker.setAttribute("orient", "auto-start-reverse");
    const head = doc.createElementNS(SVG_NS, "path");
    head.setAttribute("d", "M 1 1.5 L 10.5 6 L 1 10.5 z");
    head.setAttribute("fill", stroke);
    marker.append(head);
    defs.append(marker);
  }
  svg.append(defs);

  for (const conn of connections) {
    const fromRect = rects.get(conn.from);
    const toRect = rects.get(conn.to);
    if (!fromRect || !toRect) continue;

    const routed = routeConnection(conn, fromRect, toRect);
    const colorKey = conn.color ?? "default";
    const stroke = palette[colorKey] ?? palette.default!;
    const bothRevealed = !storyActive || (revealedIds.has(conn.from) && revealedIds.has(conn.to));
    const isNextHint = storyActive && conn.from === activeBoardId && !revealedIds.has(conn.to);

    if (storyActive && !bothRevealed && !isNextHint) continue;

    const g = doc.createElementNS(SVG_NS, "g");
    g.setAttribute("class", `dc-edge${bothRevealed ? " is-revealed" : " is-hint"}${conn.id === newestEdgeId ? " is-newest" : ""}`);
    g.setAttribute("data-edge-id", conn.id);
    g.setAttribute("data-from", conn.from);
    g.setAttribute("data-to", conn.to);
    g.style.cursor = "pointer";
    g.addEventListener("click", (ev) => {
      ev.stopPropagation();
      onSelectTarget(conn.to, conn.id);
    });

    // Wide invisible hit path so clicking a thin connector is effortless
    const hit = doc.createElementNS(SVG_NS, "path");
    hit.setAttribute("d", routed.d);
    hit.setAttribute("fill", "none");
    hit.setAttribute("stroke", "transparent");
    hit.setAttribute("stroke-width", "22");
    g.append(hit);

    const pathEl = doc.createElementNS(SVG_NS, "path");
    pathEl.setAttribute("d", routed.d);
    pathEl.setAttribute("fill", "none");
    pathEl.setAttribute("stroke", stroke);
    pathEl.setAttribute("stroke-width", conn.style === "emphasis" ? "3.5" : "2.4");
    pathEl.setAttribute("stroke-linecap", "round");
    pathEl.setAttribute("marker-end", `url(#dc-arrow-${colorKey})`);
    if (conn.style === "dashed" || isNextHint) {
      pathEl.setAttribute("stroke-dasharray", "8 6");
    }
    if (isNextHint) {
      pathEl.setAttribute("opacity", "0.52");
    }
    if (conn.id === newestEdgeId && conn.style !== "dashed") {
      pathEl.setAttribute("stroke-dasharray", String(routed.lengthEstimate));
      pathEl.setAttribute("stroke-dashoffset", String(routed.lengthEstimate));
      pathEl.style.setProperty("--dc-edge-len", String(routed.lengthEstimate));
      pathEl.classList.add("dc-edge-draw");
    }
    g.append(pathEl);

    if (conn.label) {
      const textLen = Math.min(220, Math.max(48, conn.label.length * 13 + 22));
      const pill = doc.createElementNS(SVG_NS, "rect");
      pill.setAttribute("x", String(routed.labelX - textLen / 2));
      pill.setAttribute("y", String(routed.labelY - 14));
      pill.setAttribute("width", String(textLen));
      pill.setAttribute("height", "28");
      pill.setAttribute("rx", "14");
      pill.setAttribute("fill", dark ? "var(--dc-surface, #1e293b)" : "var(--dc-surface, #ffffff)");
      pill.setAttribute("stroke", stroke);
      pill.setAttribute("stroke-width", "1.5");
      g.append(pill);

      const txt = doc.createElementNS(SVG_NS, "text");
      txt.setAttribute("x", String(routed.labelX));
      txt.setAttribute("y", String(routed.labelY + 4));
      txt.setAttribute("text-anchor", "middle");
      txt.setAttribute("fill", dark ? "var(--dc-fg, #f8fafc)" : "var(--dc-fg, #111827)");
      txt.setAttribute("font-size", "12");
      txt.setAttribute("font-weight", "600");
      txt.setAttribute("font-family", "system-ui, -apple-system, sans-serif");
      txt.textContent = conn.label;
      g.append(txt);
    }

    svg.append(g);
  }
}

/**
 * Incrementally updates SVG connector paths and label pills connected to `boardId` during a board
 * drag without tearing down and rebuilding the entire SVG tree. Returns `false` if a full redraw
 * is needed (for example when the new coordinates expand beyond the SVG viewBox).
 */
export function updateEdgesForBoard(
  svg: SVGSVGElement,
  rects: ReadonlyMap<string, Rect>,
  connections: readonly ArtboardConnection[],
  boardId: string,
): boolean {
  if (connections.length === 0) return true;
  if (typeof svg.querySelectorAll !== "function") return false;
  const vb = (svg.getAttribute("viewBox") || "").split(/\s+/).map(Number);
  if (vb.length !== 4 || vb.some((v) => !Number.isFinite(v))) return false;
  const [vx, vy, vw, vh] = vb as [number, number, number, number];
  const movedRect = rects.get(boardId);
  if (!movedRect) return false;
  const pad = 120;
  if (
    movedRect.x < vx + pad ||
    movedRect.y < vy + pad ||
    movedRect.x + movedRect.width > vx + vw - pad ||
    movedRect.y + movedRect.height > vy + vh - pad
  ) {
    return false;
  }

  let matchedAny = false;
  for (const conn of connections) {
    if (conn.from !== boardId && conn.to !== boardId) continue;
    const fromRect = rects.get(conn.from);
    const toRect = rects.get(conn.to);
    if (!fromRect || !toRect) continue;
    const groups = svg.querySelectorAll<SVGGElement>("g.dc-edge");
    let group: SVGGElement | null = null;
    for (let i = 0; i < groups.length; i += 1) {
      if (groups[i]!.getAttribute("data-edge-id") === conn.id) {
        group = groups[i]!;
        break;
      }
    }
    if (!group) continue;
    matchedAny = true;
    const routed = routeConnection(conn, fromRect, toRect);
    const paths = group.querySelectorAll("path");
    for (let i = 0; i < paths.length; i += 1) {
      paths[i]!.setAttribute("d", routed.d);
    }
    if (conn.label) {
      const textLen = Math.min(220, Math.max(48, conn.label.length * 13 + 22));
      const pill = group.querySelector("rect");
      if (pill) {
        pill.setAttribute("x", String(routed.labelX - textLen / 2));
        pill.setAttribute("y", String(routed.labelY - 14));
      }
      const txt = group.querySelector("text");
      if (txt) {
        txt.setAttribute("x", String(routed.labelX));
        txt.setAttribute("y", String(routed.labelY + 4));
      }
    }
  }
  return matchedAny || !connections.some((c) => c.from === boardId || c.to === boardId);
}
