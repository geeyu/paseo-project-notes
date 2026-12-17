import { t } from "../shared/text";
import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/react-native";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import type { DesignArtboardRef, DesignLibraryEntryView } from "../shared/report";
import { designLibraryArtboardRpc, designLibraryListRpc } from "../shared/report-rpc";
import { Button, EmptyState, Skeleton, fontSize, hairline, radius, space, toneColor } from "./kit";

export interface DesignSlideTarget {
  key: string;
  slug: string;
  /** Artboard to start on, when opened from a specific card; undefined starts at the first artboard. */
  artboardId?: string;
}

/**
 * A design's artboards as full-screen slides: one artboard per page, interactive inside a sandboxed iframe
 * (scripts allowed, opaque origin, no navigation), manual paging only (←/→ or buttons), Esc exits.
 */
export function DesignSlides({ theme, open, targets, initial, onClose }: {
  theme: PluginTheme;
  open: boolean;
  targets?: readonly DesignLibraryEntryView[];
  initial: DesignSlideTarget | null;
  onClose(): void;
}) {
  const { colors } = theme;
  const loadArtboard = useRpc(designLibraryArtboardRpc);
  const listDesigns = useRpc(designLibraryListRpc);
  const [target, setTarget] = useState<DesignSlideTarget | null>(initial);
  const [index, setIndex] = useState(0);
  useEffect(() => { setTarget(initial); setIndex(0); }, [initial, open]);
  const listQuery = useQuery({
    queryKey: ["project-notes", "design-library", "list"],
    enabled: open && !targets,
    retry: false,
    staleTime: 15_000,
    refetchOnWindowFocus: false,
    queryFn: () => listDesigns({}),
  });
  const list = targets ?? listQuery.data?.designs ?? [];
  // Opened from the board's top bar without a target: start on the newest design's first artboard.
  const first = list.find(item => item.artboardRefs.length > 0) ?? list[0] ?? null;
  const effective: DesignSlideTarget | null = target ?? (open && first ? { key: first.key, slug: first.slug } : null);
  const design = useMemo(() => effective ? list.find(item => item.key === effective.key && item.slug === effective.slug) ?? null : null, [list, effective]);
  const artboards: readonly DesignArtboardRef[] = design?.artboardRefs ?? [];
  // Opening from a specific card starts on that artboard once its design is known.
  useEffect(() => {
    const artboardId = (initial ?? target)?.artboardId;
    if (!open || !artboardId || !design) return;
    const at = design.artboardRefs.findIndex(item => item.id === artboardId);
    if (at >= 0) setIndex(at);
  }, [open, initial, target, design]);
  const safeIndex = artboards.length ? Math.min(Math.max(0, index), artboards.length - 1) : 0;
  const artboard = artboards[safeIndex] ?? null;
  const boardQuery = useQuery({
    queryKey: ["project-notes", "design-library", "artboard", effective?.key, effective?.slug, artboard?.file],
    enabled: open && effective !== null && artboard !== null,
    retry: false,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
    queryFn: () => loadArtboard({ key: effective!.key, slug: effective!.slug, file: artboard!.file }),
  });
  useEffect(() => {
    if (typeof window === "undefined" || !open) return;
    const onKey = (event: KeyboardEvent) => {
      const el = event.target as HTMLElement | null;
      if (el && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key === "Escape") { event.preventDefault(); onClose(); }
      else if (event.key === "ArrowRight" || event.key === "PageDown") { event.preventDefault(); setIndex(current => Math.min(current + 1, Math.max(artboards.length - 1, 0))); }
      else if (event.key === "ArrowLeft" || event.key === "PageUp") { event.preventDefault(); setIndex(current => Math.max(current - 1, 0)); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [artboards.length, onClose, open]);
  const html = boardQuery.data?.html ?? null;
  if (!open) return null;
  return <View style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, zIndex: 60, backgroundColor: colors.surface0 }}>
    <View style={{ flex: 1, minHeight: 0, minWidth: 0 }}>
      {!design && listQuery.isFetching ? <View style={{ padding: space.xl }}><Skeleton theme={theme} rows={4} /></View> : null}
      {!design && !listQuery.isFetching ? <EmptyState theme={theme} icon="Presentation" tone="neutral" title={t("designSlides.emptyTitle")} message={t("designSlides.emptyMessage")}
        action={{ label: t("designSlides.exit"), icon: "X", onPress: onClose }} /> : null}
      {design ? <>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.lg, paddingVertical: space.sm, borderBottomWidth: hairline, borderBottomColor: colors.border, backgroundColor: colors.surface1 }}>
          <Icon name="Presentation" size={16} color={colors.accent} />
          <Text numberOfLines={1} style={{ flexShrink: 1, color: colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>{design.title}</Text>
          <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foregroundMuted, fontSize: fontSize.meta }}>{artboard ? `${safeIndex + 1} / ${artboards.length} · ${artboard.title}` : ""}</Text>
          <Button theme={theme} label={t("designSlides.exit")} icon="X" size="sm" onPress={onClose} />
        </View>
        <View style={{ flex: 1, minHeight: 0, backgroundColor: colors.surface0 }}>
          {artboards.length === 0 ? <EmptyState theme={theme} icon="Presentation" tone="neutral" title={t("designSlides.noArtboards")} message={t("designSlides.noArtboardsMessage")}
            action={{ label: t("designSlides.exit"), icon: "ArrowLeft", onPress: onClose }} />
            : boardQuery.isPending ? <View style={{ padding: space.xl }}><Skeleton theme={theme} rows={6} /></View>
              : boardQuery.isError ? <EmptyState theme={theme} icon="TriangleAlert" tone="warning" title={t("designSlides.loadFailedTitle")}
                message={String((boardQuery.error as Error)?.message ?? "")} action={{ label: t("designSlides.retry"), icon: "RefreshCw", onPress: () => void boardQuery.refetch() }} />
                : html !== null ? <ArtboardStage html={html} width={boardQuery.data?.width ?? 1440} height={boardQuery.data?.height ?? null} /> : null}
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flexWrap: "wrap", paddingHorizontal: space.lg, paddingVertical: space.sm, borderTopWidth: hairline, borderTopColor: colors.border, backgroundColor: colors.surface1 }}>
          <Button theme={theme} label={t("designSlides.prev")} icon="ChevronLeft" size="sm" disabled={safeIndex <= 0} onPress={() => setIndex(safeIndex - 1)} />
          <Button theme={theme} label={t("designSlides.next")} icon="ChevronRight" size="sm" disabled={safeIndex >= artboards.length - 1} onPress={() => setIndex(safeIndex + 1)} />
          {artboards.length > 1 && artboards.length <= 12 ? <View style={{ flexDirection: "row", alignItems: "center", gap: 5, flexWrap: "wrap" }}>
            {artboards.map((item, dot) => <Pressable key={item.id} accessibilityRole="button" accessibilityLabel={t("designSlides.goTo", { page: dot + 1, title: item.title })}
              accessibilityState={{ selected: dot === safeIndex }} onPress={() => setIndex(dot)} hitSlop={6}
              style={{ width: 9, height: 9, borderRadius: radius.full, borderWidth: hairline, borderColor: dot === safeIndex ? colors.accent : colors.border,
                backgroundColor: dot === safeIndex ? colors.accent : colors.surface0 }} />)}
          </View> : null}
          <View style={{ flex: 1 }} />
          {design.live ? <Text style={{ color: toneColor(theme, "warning", "text"), fontSize: fontSize.meta }}>{t("designSlides.liveHint")}</Text> : null}
          {artboards.length > 1 ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("designSlides.keyboardHint")}</Text> : null}
        </View>
      </> : null}
    </View>
  </View>;
}

/**
 * The artboard in a sandboxed iframe at its design width, scaled to fit and scrollable inside the stage.
 * No allow-same-origin: the page runs in an opaque origin (state stays in memory, no host access).
 * Web only; other platforms show a notice instead of an embedded document.
 */
function ArtboardStage({ html, width, height }: { html: string; width: number; height: number | null }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [box, setBox] = useState({ w: 0, h: 0 });
  useEffect(() => {
    const host = ref.current;
    if (!host || typeof ResizeObserver === "undefined") return;
    const measure = () => setBox({ w: host.clientWidth, h: host.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(host);
    return () => observer.disconnect();
  }, []);
  const maxW = box.w > 0 ? box.w : width;
  const scale = Math.min(1, maxW / width);
  const scaledW = width * scale;
  const frameHeight = height !== null ? height * scale : (box.h > 0 ? Math.max(box.h, 400) : 900);
  if (Platform?.OS !== "web") return <Text style={{ padding: space.lg }}>{height !== null ? `${width}×${height}` : `${width}`}</Text>;
  return <div ref={ref} style={{ flex: 1, minHeight: 0, overflow: "auto", display: "flex", justifyContent: "center", alignItems: "flex-start" }}>
    <iframe
      title="design-artboard"
      sandbox="allow-scripts"
      srcDoc={html}
      style={{ border: 0, width: scaledW, height: frameHeight, flexShrink: 0, background: "#fff" }}
    />
  </div>;
}
