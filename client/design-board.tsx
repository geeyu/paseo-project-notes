import { t } from "../shared/text";
import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/react-native";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Platform, Text, View } from "react-native";
import type { DesignArtboardRef, DesignLibraryEntryView } from "../shared/report";
import { designLibraryArtboardRpc } from "../shared/report-rpc";
import { Button, EmptyState, IconButton, Skeleton, fontSize, hairline, radius, space, toneColor } from "./kit";

const MIN_SCALE = 0.08;
const MAX_SCALE = 2;
const BOARD_GAP = 120;
const BOARD_PAD = 64;

interface ViewState { scale: number; x: number; y: number }

function clampScale(value: number): number {
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, value));
}

/** One artboard on the whiteboard: its HTML in a sandboxed iframe at the designed size. */
function ArtboardFrame({ theme, design, artboard }: { theme: PluginTheme; design: DesignLibraryEntryView; artboard: DesignArtboardRef }) {
  const { colors } = theme;
  const loadArtboard = useRpc(designLibraryArtboardRpc);
  const query = useQuery({
    queryKey: ["project-notes", "design-library", "artboard", design.key, design.slug, artboard.file],
    retry: false,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
    queryFn: () => loadArtboard({ key: design.key, slug: design.slug, file: artboard.file }),
  });
  const width = query.data?.width ?? artboard.width ?? 1440;
  const height = query.data?.height ?? artboard.height ?? 900;
  if (query.isPending) return <View style={{ width, height, alignItems: "center", justifyContent: "center", backgroundColor: colors.surface1, borderRadius: radius.lg, borderWidth: hairline, borderColor: colors.border }}>
    <Skeleton theme={theme} rows={4} />
  </View>;
  if (query.isError) return <EmptyState theme={theme} icon="TriangleAlert" tone="warning" title={t("designBoard.loadFailedTitle")}
    message={String((query.error as Error)?.message ?? "")} action={{ label: t("designBoard.retry"), icon: "RefreshCw", onPress: () => void query.refetch() }} />;
  const html = query.data?.html ?? "";
  if (Platform?.OS === "web") {
    return <div style={{ width, height, borderRadius: 12, overflow: "hidden", background: "#fff", boxShadow: "0 8px 30px rgba(15, 23, 42, 0.12)", border: "1px solid rgba(15, 23, 42, 0.08)" }}>
      <iframe title={artboard.title} sandbox="allow-scripts" srcDoc={html} style={{ border: 0, width, height, display: "block", background: "#fff" }} />
    </div>;
  }
  return <View style={{ width, height, borderRadius: radius.lg, overflow: "hidden", borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface1 }} />;
}

/**
 * The design whiteboard: every artboard of one design laid out on a pannable, zoomable canvas.
 * Reference: design-canvas home → design whiteboard. Pan by dragging the blank canvas, wheel or toolbar to zoom.
 */
export function DesignBoard({ theme, design, open, onClose, onBack, onOpenDesign }: {
  theme: PluginTheme;
  design: DesignLibraryEntryView | null;
  open: boolean;
  onClose(): void;
  /** Back to the design grid; when absent the header close exits. */
  onBack?(): void;
  /** Opens the live design panel when the design belongs to a task. */
  onOpenDesign?(): void;
}) {
  const { colors } = theme;
  const artboards = design?.artboardRefs ?? [];
  const viewportRef = useRef<{ width: number; height: number }>({ width: 1280, height: 800 });
  const [view, setView] = useState<ViewState>({ scale: 0.4, x: 0, y: 0 });
  const drag = useRef<{ startX: number; startY: number; originX: number; originY: number } | null>(null);
  const [dragging, setDragging] = useState(false);

  const layout = useMemo(() => {
    if (artboards.length === 0) return { totalWidth: 0, totalHeight: 0, cells: [] as Array<{ x: number; y: number; w: number; h: number; artboard: DesignArtboardRef }> };
    const cellW = Math.max(...artboards.map(item => item.width ?? 1440));
    const cellH = Math.max(...artboards.map(item => item.height ?? 900));
    const cols = artboards.length <= 2 ? artboards.length : artboards.length <= 4 ? 2 : 3;
    const rows = Math.ceil(artboards.length / cols);
    return {
      totalWidth: cols * cellW + (cols - 1) * BOARD_GAP,
      totalHeight: rows * cellH + (rows - 1) * BOARD_GAP,
      cells: artboards.map((artboard, index) => ({
        x: (index % cols) * (cellW + BOARD_GAP),
        y: Math.floor(index / cols) * (cellH + BOARD_GAP),
        w: cellW,
        h: cellH,
        artboard,
      })),
    };
  }, [artboards]);

  const fit = useCallback(() => {
    const { width, height } = viewportRef.current;
    if (layout.totalWidth === 0 || layout.totalHeight === 0) { setView({ scale: 1, x: 0, y: 0 }); return; }
    const scale = clampScale(Math.min(1, (width - BOARD_PAD * 2) / layout.totalWidth, (height - BOARD_PAD * 2) / layout.totalHeight));
    setView({ scale, x: (width - layout.totalWidth * scale) / 2, y: (height - layout.totalHeight * scale) / 2 });
  }, [layout]);

  useEffect(() => {
    if (!open) return;
    if (typeof window !== "undefined") viewportRef.current = { width: window.innerWidth, height: window.innerHeight };
    fit();
    const onResize = () => {
      if (typeof window === "undefined") return;
      viewportRef.current = { width: window.innerWidth, height: window.innerHeight };
      fit();
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [open, design?.key, design?.slug, fit]);

  useEffect(() => {
    if (!open || typeof window === "undefined") return;
    const onKey = (event: KeyboardEvent) => {
      const el = event.target as HTMLElement | null;
      if (el && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) return;
      if (event.key === "Escape") { event.preventDefault(); onClose(); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  const zoomAt = useCallback((factor: number, cx?: number, cy?: number) => {
    setView(current => {
      const { width, height } = viewportRef.current;
      const px = cx ?? width / 2;
      const py = cy ?? height / 2;
      const next = clampScale(current.scale * factor);
      if (next === current.scale) return current;
      const wx = (px - current.x) / current.scale;
      const wy = (py - current.y) / current.scale;
      return { scale: next, x: px - wx * next, y: py - wy * next };
    });
  }, []);

  const onWheel = useCallback((event: React.WheelEvent<HTMLDivElement>) => {
    event.preventDefault();
    zoomAt(event.deltaY < 0 ? 1.1 : 0.9, event.clientX, event.clientY);
  }, [zoomAt]);

  const onPointerDown = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    drag.current = { startX: event.clientX, startY: event.clientY, originX: view.x, originY: view.y };
    setDragging(true);
    event.currentTarget.setPointerCapture?.(event.pointerId);
  }, [view.x, view.y]);

  const onPointerMove = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    const current = drag.current;
    if (!current) return;
    setView(state => ({ ...state, x: current.originX + (event.clientX - current.startX), y: current.originY + (event.clientY - current.startY) }));
  }, []);

  const onPointerUp = useCallback(() => {
    drag.current = null;
    setDragging(false);
  }, []);

  if (!open) return null;

  return <View style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, zIndex: 65, backgroundColor: colors.surface0 }}>
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.lg, paddingVertical: space.sm, borderBottomWidth: hairline, borderBottomColor: colors.border, backgroundColor: colors.surface1 }}>
      {onBack ? <Button theme={theme} label={t("designBoard.backToLibrary")} icon="ArrowLeft" size="sm" onPress={onBack} /> : null}
      <Icon name="PenTool" size={16} color={colors.accent} />
      <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "baseline", gap: space.sm, flexWrap: "wrap" }}>
        <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>{design?.title ?? ""}</Text>
        <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("designBoard.artboardCount", { count: artboards.length })}</Text>
        {design?.live ? <Text style={{ color: toneColor(theme, "warning", "text"), fontSize: fontSize.meta }}>{t("designBoard.liveHint")}</Text> : null}
      </View>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
        <IconButton theme={theme} icon="Minus" label={t("designBoard.zoomOut")} size="sm" onPress={() => zoomAt(0.9)} />
        <Button theme={theme} label={t("designBoard.fit")} size="sm" onPress={fit} accessibilityLabel={t("designBoard.fit")} />
        <IconButton theme={theme} icon="Plus" label={t("designBoard.zoomIn")} size="sm" onPress={() => zoomAt(1.1)} />
        <Button theme={theme} label={t("designBoard.zoomTo100")} size="sm" onPress={() => zoomAt(1 / view.scale)} accessibilityLabel={t("designBoard.zoomTo100")} />
      </View>
      {onOpenDesign && design?.noteId ? <Button theme={theme} label={t("designLibrary.openDesign")} icon="ExternalLink" size="sm" onPress={onOpenDesign} /> : null}
      <Button theme={theme} label={t("designLibrary.close")} icon="X" size="sm" variant="ghost" onPress={onClose} />
    </View>
    {artboards.length === 0 ? <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: space.xl }}>
      <EmptyState theme={theme} icon="PenTool" tone="neutral" title={t("designBoard.noArtboards")} message={t("designBoard.noArtboardsMessage")}
        action={{ label: t("designBoard.backToLibrary"), icon: "ArrowLeft", onPress: onBack ?? onClose }} />
    </View> : Platform?.OS === "web" ? (
      <div
        onWheel={onWheel}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        style={{ position: "relative", flex: 1, minHeight: 0, overflow: "hidden", cursor: dragging ? "grabbing" : "grab", backgroundColor: "#f4f5f7",
          backgroundImage: "radial-gradient(rgba(15,23,42,0.10) 1px, transparent 1px)", backgroundSize: "24px 24px", userSelect: "none" }}
      >
        <div style={{ position: "absolute", left: 0, top: 0, transformOrigin: "0 0", transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})`, width: layout.totalWidth, height: layout.totalHeight }}>
          {layout.cells.map(cell => <div key={cell.artboard.id} style={{ position: "absolute", left: cell.x, top: cell.y, width: cell.w, height: cell.h }}>
            <div style={{ position: "absolute", left: 0, top: -30, fontSize: 20, fontWeight: 600, color: "#475569", pointerEvents: "none", whiteSpace: "nowrap" }}>{cell.artboard.title}</div>
            <ArtboardFrame theme={theme} design={design!} artboard={cell.artboard} />
          </div>)}
        </div>
        <div style={{ position: "absolute", right: 16, bottom: 16, display: "flex", alignItems: "center", gap: 8, padding: "6px 12px", borderRadius: 999,
          backgroundColor: "rgba(255,255,255,0.92)", border: "1px solid rgba(15,23,42,0.1)", color: "#475569", fontSize: 12, pointerEvents: "none" }}>
          <span>{t("designBoard.hint")}</span>
          <span style={{ fontVariantNumeric: "tabular-nums" }}>{Math.round(view.scale * 100)}%</span>
        </div>
      </div>
    ) : <View style={{ flex: 1, padding: space.xl, gap: space.xl, overflow: "scroll" }}>
      {layout.cells.map(cell => <View key={cell.artboard.id} style={{ gap: space.xs }}>
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small, fontWeight: "600" }}>{cell.artboard.title}</Text>
        <ArtboardFrame theme={theme} design={design!} artboard={cell.artboard} />
      </View>)}
    </View>}
  </View>;
}

