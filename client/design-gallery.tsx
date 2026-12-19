import { t } from "../shared/text";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, ScrollView } from "@getpaseo/plugin/client/react-native";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { DesignLibraryEntryView } from "../shared/report";
import { EmptyState, Skeleton, fontSize, hairline, radius, relativeTime, space, toneColor, withAlpha } from "./kit";

export type DesignGalleryStatus = "all" | "in_review" | "approved" | "revising" | "drafting";
type Lifecycle = Exclude<DesignGalleryStatus, "all">;

export function designLifecycleOf(design: DesignLibraryEntryView): Lifecycle {
  const state = design.lifecycleState;
  return state === "in_review" || state === "approved" || state === "revising" ? state : "drafting";
}

export function designArtboardCount(design: DesignLibraryEntryView): number {
  return design.artboardCount ?? design.artboardRefs?.length ?? design.artboards?.length ?? 0;
}

export function designMatchesSearch(design: DesignLibraryEntryView, needle: string, poolName: string): boolean {
  if (!needle) return true;
  const fields = [
    design.title,
    poolName,
    design.poolName ?? "",
    design.noteTitle ?? "",
    ...(design.artboards ?? []),
    ...(design.stageTitles ?? []),
  ];
  return fields.join(" ").toLowerCase().includes(needle);
}

function DesignStatusBadge({ theme, design }: { theme: PluginTheme; design: DesignLibraryEntryView }) {
  const state = designLifecycleOf(design);
  const version = design.activeBaseline ?? design.workingVersion ?? "";
  const label = state === "in_review" ? t("designLibrary.badgePending")
    : state === "approved" ? (version ? t("designLibrary.badgeApproved", { version }) : t("designGallery.statusApproved"))
      : state === "revising" ? (version ? t("designLibrary.badgeRevising", { version }) : t("designGallery.statusRevising"))
        : t("designLibrary.badgeDrafting");
  const tone = state === "in_review" ? "warning" : state === "approved" ? "success" : state === "revising" ? "info" : "neutral";
  const bg = state === "drafting" ? withAlpha(theme.colors.surface0, 0.92) : toneColor(theme, tone, "soft");
  const fg = state === "drafting" ? theme.colors.foregroundMuted : toneColor(theme, tone, "mark");
  return <View style={{ position: "absolute", top: 7, right: 7, zIndex: 2, paddingHorizontal: 7, paddingVertical: 2, borderRadius: radius.full,
    borderWidth: state === "drafting" ? hairline : 0, borderColor: theme.colors.border, backgroundColor: bg }}>
    <Text style={{ color: fg, fontSize: fontSize.meta, fontWeight: "600", fontVariant: ["tabular-nums"] }}>{label}</Text>
  </View>;
}

function MiniPreview({ theme, design }: { theme: PluginTheme; design: DesignLibraryEntryView }) {
  const { colors } = theme;
  const titles = Array.from(new Set([...(design.stageTitles ?? []), ...(design.artboards ?? [])].filter(Boolean)));
  const count = designArtboardCount(design);
  const joined = `${design.title} ${titles.join(" ")}`.toLowerCase();
  const soft = toneColor(theme, "accent", "soft");
  const line = hairline;
  if (/流程|链路|架构|状态机|flow/.test(joined)) {
    const nodes = titles.slice(0, 4);
    const rows = nodes.length >= 4 ? [nodes.slice(0, 2), nodes.slice(2, 4)] : nodes.length ? [nodes] : [];
    return <View style={{ flex: 1, justifyContent: "center", gap: 6 }}>
      {rows.length ? rows.map((row, rowIndex) => <View key={rowIndex} style={{ flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 5 }}>
        {row.map((title, index) => {
          const primary = index === 0 || rowIndex === rows.length - 1 && index === row.length - 1;
          return <View key={`${title}-${index}`} style={{ maxWidth: "42%", paddingHorizontal: 6, paddingVertical: 3, borderRadius: 6,
            borderWidth: hairline, borderColor: primary ? colors.accent : colors.border, backgroundColor: primary ? soft : colors.surface0 }}>
            <Text numberOfLines={1} style={{ color: primary ? colors.accent : colors.foregroundMuted, fontSize: 9, fontWeight: "600" }}>{title}</Text>
          </View>;
        })}
      </View>) : [0, 1].map(index => <View key={index} style={{ alignItems: "center" }}>
        <View style={{ width: "55%", height: 16, borderRadius: 6, borderWidth: hairline, borderColor: index === 0 ? colors.accent : colors.border, backgroundColor: index === 0 ? soft : colors.surface0 }} />
      </View>)}
    </View>;
  }
  if (/看板|多端|重构|画廊|面板|board/.test(joined) || (design.stageTitles?.length ?? 0) >= 4) {
    return <View style={{ flex: 1, backgroundColor: colors.surface0, borderWidth: hairline, borderColor: colors.border, borderRadius: 8, padding: 7, gap: 5 }}>
      <View style={{ width: "30%", height: 6, borderRadius: 3, backgroundColor: colors.foreground, opacity: 0.65 }} />
      <View style={{ flex: 1, flexDirection: "row", gap: 4 }}>
        {[3, 2, 1].map((cards, column) => <View key={column} style={{ flex: 1, backgroundColor: colors.surface2, borderRadius: 4, padding: 3, gap: 3 }}>
          {Array.from({ length: cards }).map((_, index) => <View key={index} style={{ height: 10, borderRadius: 3, backgroundColor: colors.surface0, borderWidth: line, borderColor: colors.border }} />)}
        </View>)}
      </View>
    </View>;
  }
  if (count <= 1) {
    const label = titles[0] ?? design.title;
    return <View style={{ flex: 1, backgroundColor: colors.surface0, borderWidth: hairline, borderColor: colors.border, borderRadius: 8, padding: 8, gap: 5 }}>
      <View style={{ height: 7, borderRadius: 4, backgroundColor: colors.surface2, flexDirection: "row", alignItems: "center", gap: 2, paddingHorizontal: 4 }}>
        {[0, 1, 2].map(index => <View key={index} style={{ width: 2, height: 2, borderRadius: 1, backgroundColor: colors.foregroundMuted, opacity: 0.55 }} />)}
      </View>
      <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: 11, fontWeight: "700" }}>{label}</Text>
      <View style={{ height: 5, width: "82%", borderRadius: 3, backgroundColor: colors.surface2 }} />
      <View style={{ height: 5, width: "62%", borderRadius: 3, backgroundColor: colors.surface2 }} />
      <View style={{ marginTop: "auto", flexDirection: "row", alignItems: "center", gap: 4, paddingRight: 16 }}>
        <View style={{ width: 28, height: 7, borderRadius: radius.full, backgroundColor: soft, borderWidth: hairline, borderColor: colors.accent }} />
        <View style={{ width: 20, height: 7, borderRadius: radius.full, backgroundColor: colors.surface2 }} />
        <View style={{ width: 14, height: 7, borderRadius: radius.full, backgroundColor: colors.surface2 }} />
      </View>
    </View>;
  }
  const grid = count >= 4;
  return <View style={{ flex: 1, width: 74, marginHorizontal: "auto", backgroundColor: colors.surface0, borderWidth: hairline, borderColor: colors.border, borderRadius: 10, padding: 6, gap: 4 }}>
    <View style={{ height: 6, width: "42%", borderRadius: 3, backgroundColor: colors.foreground, opacity: 0.7 }} />
    <View style={{ flexDirection: "row", gap: 3 }}>
      {[0, 1, 2].map(index => <View key={index} style={{ flex: 1, height: 8, borderRadius: 3, backgroundColor: index === 0 ? colors.accent : colors.surface2 }} />)}
    </View>
    {grid ? <View style={{ flex: 1, flexDirection: "row", flexWrap: "wrap", gap: 3 }}>
      {[0, 1, 2, 3].map(index => <View key={index} style={{ width: "47%", height: 26, borderRadius: 4, backgroundColor: index % 2 === 1 ? soft : colors.surface2, borderWidth: line, borderColor: index % 2 === 1 ? colors.accent : colors.border }} />)}
    </View> : <>
      <View style={{ height: 18, borderRadius: 5, backgroundColor: colors.surface2, borderWidth: line, borderColor: colors.border }} />
      <View style={{ flex: 1, borderRadius: 5, backgroundColor: soft, borderWidth: line, borderColor: colors.accent }} />
    </>}
  </View>;
}

function GalleryCard({ theme, design, poolName, onOpen, onMore }: {
  theme: PluginTheme; design: DesignLibraryEntryView; poolName: string; onOpen(design: DesignLibraryEntryView): void; onMore(design: DesignLibraryEntryView): void;
}) {
  const { colors } = theme;
  const pages = designArtboardCount(design);
  const linked = Boolean(design.noteId);
  const time = relativeTime(design.updatedAt ?? design.createdAt ?? "");
  return <View style={{ position: "relative", flex: 1, borderRadius: radius.lg, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface1, overflow: "hidden" }}>
    <Pressable testID={`design-card-${design.key}-${design.slug}`} accessibilityRole="button" accessibilityLabel={t("designLibrary.openWhiteboard", { title: design.title })}
      onPress={() => onOpen(design)}
      style={({ pressed }) => ({ flex: 1, backgroundColor: pressed ? colors.surface2 : "transparent" })}>
      <View style={{ height: 148, backgroundColor: colors.surface2, borderBottomWidth: hairline, borderBottomColor: colors.border, paddingHorizontal: 10, paddingTop: 28, paddingBottom: 28, overflow: "hidden" }}>
        <DesignStatusBadge theme={theme} design={design} />
        <MiniPreview theme={theme} design={design} />
        <View style={{ position: "absolute", bottom: 7, right: 7, zIndex: 2, flexDirection: "row", alignItems: "center", gap: 3,
          paddingHorizontal: 6, paddingVertical: 2, borderRadius: 6, backgroundColor: "rgba(17,24,39,0.72)" }}>
          <Text style={{ color: "#FFFFFF", fontSize: fontSize.meta, fontWeight: "500", fontVariant: ["tabular-nums"] }}>{t("designGallery.pageCount", { count: pages })}</Text>
          {(design.reportCount ?? 0) > 0 ? <Icon name="FileText" size={11} color="#FFFFFF" /> : null}
        </View>
      </View>
      <View style={{ flex: 1, paddingHorizontal: 10, paddingTop: 9, paddingBottom: 10, gap: 5 }}>
        <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 4 }}>
          <Text numberOfLines={2} style={{ flex: 1, minWidth: 0, minHeight: 38, paddingRight: 32, color: colors.foreground, fontSize: fontSize.body, fontWeight: "600", lineHeight: 19 }}>{design.title}</Text>
        </View>
        <View style={{ marginTop: "auto", flexDirection: "row", alignItems: "center", gap: 5, minWidth: 0 }}>
          {linked ? <View accessibilityLabel={t("designGallery.linkedTask")}><Icon name="Link" size={11} color={colors.accent} /></View> : null}
          <Text numberOfLines={1} style={{ flexShrink: 1, minWidth: 0, color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "500" }}>
            {poolName || t("designGallery.unassigned")}
          </Text>
          {time ? <Text numberOfLines={1} style={{ flexShrink: 0, color: colors.foregroundMuted, fontSize: fontSize.meta }}>{`· ${time}`}</Text> : null}
        </View>
      </View>
    </Pressable>
    <Pressable testID={`design-card-more-${design.key}-${design.slug}`} accessibilityRole="button" accessibilityLabel={t("ui.moreTitle", { title: design.title })} hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
      onPress={() => onMore(design)}
      style={({ pressed }) => ({ position: "absolute", top: 150, right: 2, width: 36, height: 36, borderRadius: radius.sm, alignItems: "center", justifyContent: "center",
        backgroundColor: pressed ? colors.surface2 : "transparent" })}>
      <Icon name="Ellipsis" size={16} color={colors.foregroundMuted} />
    </Pressable>
  </View>;
}

export interface DesignGalleryProps {
  theme: PluginTheme;
  designs: readonly DesignLibraryEntryView[];
  poolFilterId: string | null;
  needle: string;
  searchText: string;
  width: number;
  loading?: boolean;
  error?: string | null;
  onRetry?(): void;
  poolNameOf(design: DesignLibraryEntryView): string;
  onOpen(design: DesignLibraryEntryView): void;
  onMore(design: DesignLibraryEntryView): void;
  onCreate(): void;
  onClearFilters(): void;
}

/** The design view inside 项目: a project-scoped, searchable square gallery that opens the canvas in one tap. */
export function DesignGallery({ theme, designs, poolFilterId, needle, searchText, width, loading = false, error = null, onRetry, poolNameOf, onOpen, onMore, onCreate, onClearFilters }: DesignGalleryProps) {
  const { colors } = theme;
  const [statusFilter, setStatusFilter] = useState<DesignGalleryStatus>("all");
  const allDesigns = designs
    .filter(design => design.kind !== "report" && design.key !== "reports" && !design.archived)
    .sort((a, b) => (b.updatedAt ?? b.createdAt ?? "").localeCompare(a.updatedAt ?? a.createdAt ?? ""));
  const projectDesigns = allDesigns.filter(design => poolFilterId === null || design.poolId === poolFilterId);
  const counts: Record<DesignGalleryStatus, number> = {
    all: projectDesigns.length,
    in_review: projectDesigns.filter(design => designLifecycleOf(design) === "in_review").length,
    approved: projectDesigns.filter(design => designLifecycleOf(design) === "approved").length,
    revising: projectDesigns.filter(design => designLifecycleOf(design) === "revising").length,
    drafting: projectDesigns.filter(design => designLifecycleOf(design) === "drafting").length,
  };
  const visible = projectDesigns
    .filter(design => statusFilter === "all" || designLifecycleOf(design) === statusFilter)
    .filter(design => designMatchesSearch(design, needle, poolNameOf(design)));
  const statuses: Array<{ value: DesignGalleryStatus; label: string }> = [
    { value: "all", label: t("filters.all") },
    { value: "in_review", label: t("designLibrary.badgePending") },
    { value: "approved", label: t("designGallery.statusApproved") },
    { value: "revising", label: t("designGallery.statusRevising") },
    { value: "drafting", label: t("designLibrary.badgeDrafting") },
  ];
  const columns = width < 900 ? 2 : width < 1280 ? 3 : 4;

  if (loading && allDesigns.length === 0) return <View style={{ padding: space.md }}><Skeleton theme={theme} rows={4} /></View>;
  if (error) return <View style={{ flex: 1, justifyContent: "center" }}><EmptyState theme={theme} icon="CloudOff" tone="danger" title={t("designGallery.loadFailed", { message: error })}
    action={onRetry ? { label: t("designGallery.retry"), icon: "RefreshCw", onPress: onRetry } : undefined} /></View>;

  return <View style={{ flex: 1, minHeight: 0 }}>
    <ScrollView horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="handled" style={{ flexGrow: 0, flexShrink: 0 }}
      contentContainerStyle={{ flexDirection: "row", alignItems: "center", gap: 7, paddingHorizontal: space.md, paddingTop: space.sm, paddingBottom: space.xs }}
      accessibilityRole="tablist" accessibilityLabel={t("designGallery.statusFilterLabel")}>
      {statuses.map(status => {
        const selected = statusFilter === status.value;
        return <Pressable key={status.value} accessibilityRole="tab" accessibilityLabel={`${status.label} ${counts[status.value]}`} accessibilityState={{ selected }}
          aria-selected={selected} testID={`design-status-${status.value}`} onPress={() => setStatusFilter(status.value)}
          style={{ minHeight: 34, paddingHorizontal: space.md, flexDirection: "row", alignItems: "center", gap: 5, borderRadius: radius.full,
            borderWidth: hairline, borderColor: selected ? theme.colors.accent : colors.border, backgroundColor: selected ? toneColor(theme, "accent", "soft") : colors.surface1 }}>
          <Text style={{ color: selected ? colors.foreground : colors.foregroundMuted, fontSize: fontSize.small, fontWeight: "600" }}>{status.label}</Text>
          <Text style={{ color: selected ? colors.accent : colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600", fontVariant: ["tabular-nums"] }}>{counts[status.value]}</Text>
        </Pressable>;
      })}
    </ScrollView>
    <ScrollView style={{ flex: 1, minHeight: 0 }} keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingHorizontal: space.md, paddingTop: space.xs, paddingBottom: space.xxl, flexGrow: 1 }}>
      {allDesigns.length === 0
        ? <View style={{ flex: 1, justifyContent: "center" }}><EmptyState theme={theme} icon="LayoutGrid" tone="accent" title={t("designGallery.emptyTitle")}
            message={t("designGallery.emptyMessage")} action={{ label: t("designGallery.emptyCreate"), icon: "Plus", onPress: onCreate }} /></View>
        : visible.length === 0
          ? <View style={{ flex: 1, justifyContent: "center" }}><EmptyState theme={theme} icon="Search" tone="violet"
              title={needle ? t("designGallery.noMatches", { query: searchText.trim() }) : t("designGallery.noFilterMatches")}
              message={t("designGallery.noMatchesHint")} action={{ label: t("designGallery.clearFilters"), onPress: onClearFilters }} /></View>
          : <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "stretch", marginHorizontal: -5 }}>
            {visible.map(design => <View key={`${design.key}/${design.slug}`} style={{ width: `${100 / columns}%` as never, padding: 5, alignItems: "stretch" }}>
              <GalleryCard theme={theme} design={design} poolName={poolNameOf(design)} onOpen={onOpen} onMore={onMore} />
            </View>)}
          </View>}
    </ScrollView>
  </View>;
}

