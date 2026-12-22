import { t } from "../shared/text";
import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, ScrollView } from "@getpaseo/plugin/client/react-native";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { AttachedReportSummary, DesignLibraryEntryView } from "../shared/report";
import { reportListRpc } from "../shared/report-rpc";
import { EmptyState, Skeleton, fontSize, hairline, radius, relativeTime, space, toneColor } from "./kit";

export type DesignGalleryStatus = "all" | "in_review" | "approved" | "revising" | "drafting" | "archived" | "report";
type Lifecycle = "in_review" | "approved" | "revising" | "drafting";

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
    design.summary ?? "",
    poolName,
    design.poolName ?? "",
    design.noteTitle ?? "",
    ...(design.artboards ?? []),
    ...(design.stageTitles ?? []),
  ];
  return fields.join(" ").toLowerCase().includes(needle);
}

function reportMatchesSearch(report: AttachedReportSummary, needle: string): boolean {
  if (!needle) return true;
  return [report.title, report.summary ?? "", report.designTitle ?? ""].join(" ").toLowerCase().includes(needle);
}

function DesignStatusBadge({ theme, design }: { theme: PluginTheme; design: DesignLibraryEntryView }) {
  const state = designLifecycleOf(design);
  const version = design.activeBaseline ?? design.workingVersion ?? "";
  const label = state === "in_review" ? t("designLibrary.badgePending")
    : state === "approved" ? (version ? t("designLibrary.badgeApproved", { version }) : t("designGallery.statusApproved"))
      : state === "revising" ? (version ? t("designLibrary.badgeRevising", { version }) : t("designGallery.statusRevising"))
        : t("designLibrary.badgeDrafting");
  const tone = state === "in_review" ? "warning" : state === "approved" ? "success" : state === "revising" ? "info" : "neutral";
  const bg = state === "drafting" ? theme.colors.surface2 : toneColor(theme, tone, "soft");
  const fg = state === "drafting" ? theme.colors.foregroundMuted : toneColor(theme, tone, "mark");
  return <View style={{ paddingHorizontal: 7, paddingVertical: 2, borderRadius: radius.full, borderWidth: state === "drafting" ? hairline : 0, borderColor: theme.colors.border, backgroundColor: bg }}>
    <Text style={{ color: fg, fontSize: fontSize.meta, fontWeight: "600", fontVariant: ["tabular-nums"] }}>{label}</Text>
  </View>;
}

function BoardPill({ theme, label, tone }: { theme: PluginTheme; label: string; tone: "default" | "accent" | "muted" }) {
  const { colors } = theme;
  const accent = tone === "accent";
  return <View style={{ paddingHorizontal: 8, paddingVertical: 3, borderRadius: 6, borderWidth: hairline,
    borderColor: accent ? toneColor(theme, "accent", "line") : colors.border,
    backgroundColor: accent ? toneColor(theme, "accent", "soft") : colors.surface0 }}>
    <Text style={{ color: accent ? toneColor(theme, "accent", "text") : tone === "muted" ? colors.foregroundMuted : colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: accent ? "600" : "500", fontVariant: ["tabular-nums"] }}>{label}</Text>
  </View>;
}

function GalleryCard({ theme, design, poolName, sharing, shareBusy, onOpen, onMore, onShare }: {
  theme: PluginTheme; design: DesignLibraryEntryView; poolName: string; sharing: boolean; shareBusy?: boolean;
  onOpen(design: DesignLibraryEntryView): void; onMore(design: DesignLibraryEntryView): void; onShare(design: DesignLibraryEntryView): void;
}) {
  const { colors } = theme;
  const accentMark = toneColor(theme, "accent", "mark");
  const accentText = toneColor(theme, "accent", "text");
  const linked = Boolean(design.noteId);
  const time = relativeTime(design.updatedAt ?? design.createdAt ?? "");
  const summary = design.summary?.trim();
  const titles = (design.artboards?.length ? design.artboards : design.artboardRefs?.map(artboard => artboard.title) ?? []).filter(Boolean);
  const boards = titles.slice(0, 4);
  const extra = Math.max(0, titles.length - boards.length);
  const shareLabel = shareBusy ? t("reportExport.exporting") : sharing ? t("designGallery.sharing") : t("designGallery.exportShare");
  const openLabel = t("designLibrary.openWhiteboard", { title: design.title });
  return <View style={{ position: "relative", borderRadius: radius.md, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface1, overflow: "hidden" }}>
    <Pressable testID={`design-card-${design.key}-${design.slug}`} accessibilityRole="button" accessibilityLabel={openLabel}
      onPress={() => onOpen(design)}
      style={({ pressed }) => ({ padding: space.md, gap: space.sm, backgroundColor: pressed ? colors.surface2 : "transparent" })}>
      <View style={{ flexDirection: "row", alignItems: "flex-start", gap: space.sm, paddingRight: 28 }}>
        <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
          <Text style={{ color: colors.foreground, fontSize: fontSize.body, fontWeight: "700", lineHeight: 20 }}>{design.title}</Text>
          <DesignStatusBadge theme={theme} design={design} />
          {design.archived ? <View style={{ paddingHorizontal: 7, paddingVertical: 2, borderRadius: radius.full, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface2 }}>
            <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>{t("designGallery.statusArchived")}</Text>
          </View> : null}
        </View>
      </View>
      {summary ? <Text numberOfLines={2} style={{ color: colors.foregroundMuted, fontSize: fontSize.small, lineHeight: 19 }}>{summary}</Text> : null}
      {boards.length || (design.reportCount ?? 0) > 0 ? <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
        {boards.map(title => <BoardPill key={title} theme={theme} label={title} tone="default" />)}
        {extra > 0 ? <BoardPill theme={theme} label={t("designGallery.morePages", { count: extra })} tone="muted" /> : null}
        {(design.reportCount ?? 0) > 0 ? <BoardPill theme={theme} label={t("designGallery.hasReport")} tone="accent" /> : null}
      </View> : null}
    </Pressable>
    <View style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: space.md, paddingBottom: space.md, paddingTop: space.xs + 2, borderTopWidth: hairline, borderTopColor: colors.border, minHeight: 40 }}>
      <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 6 }}>
        {linked ? <View accessibilityLabel={t("designGallery.linkedTask")}><Icon name="Link" size={12} color={accentMark} /></View> : null}
        <Text numberOfLines={1} style={{ flexShrink: 1, minWidth: 0, color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>{poolName || t("designGallery.unassigned")}</Text>
        {time ? <><Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>·</Text>
          <Text numberOfLines={1} style={{ flexShrink: 0, color: colors.foregroundMuted, fontSize: fontSize.meta, fontVariant: ["tabular-nums"] }}>{time}</Text></> : null}
      </View>
      <Pressable testID={`design-share-${design.key}-${design.slug}`} accessibilityRole="button" accessibilityLabel={sharing ? t("designGallery.shareCardActive", { title: design.title }) : t("designGallery.shareCard", { title: design.title })}
        disabled={Boolean(shareBusy)}
        hitSlop={{ top: 6, bottom: 6 }} onPress={() => onShare(design)}
        style={({ pressed }) => ({ flexShrink: 0, height: 30, paddingHorizontal: 10, borderRadius: 8, borderWidth: hairline,
          borderColor: sharing ? toneColor(theme, "accent", "line") : colors.border, backgroundColor: sharing ? toneColor(theme, "accent", "soft") : colors.surface1,
          flexDirection: "row", alignItems: "center", gap: 4, opacity: shareBusy ? 0.6 : pressed ? 0.75 : 1 })}>
        <Icon name="Share2" size={12} color={sharing ? accentMark : colors.foregroundMuted} />
        <Text style={{ color: sharing ? accentText : colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>{shareLabel}</Text>
      </Pressable>
    </View>
    <Pressable testID={`design-card-more-${design.key}-${design.slug}`} accessibilityRole="button" accessibilityLabel={t("ui.moreTitle", { title: design.title })} hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
      onPress={() => onMore(design)}
      style={({ pressed }) => ({ position: "absolute", top: 6, right: 6, width: 32, height: 32, borderRadius: radius.sm, alignItems: "center", justifyContent: "center",
        backgroundColor: pressed ? colors.surface2 : "transparent" })}>
      <Icon name="Ellipsis" size={16} color={colors.foregroundMuted} />
    </Pressable>
  </View>;
}

export interface DesignGalleryProps {
  theme: PluginTheme;
  designs: readonly DesignLibraryEntryView[];
  attachedReports?: readonly AttachedReportSummary[];
  poolFilterId: string | null;
  needle: string;
  searchText: string;
  width: number;
  loading?: boolean;
  error?: string | null;
  sharingKey?: string | null;
  onRetry?(): void;
  poolNameOf(design: DesignLibraryEntryView): string;
  onOpen(design: DesignLibraryEntryView): void;
  onMore(design: DesignLibraryEntryView): void;
  onShare(design: DesignLibraryEntryView): void;
  onCreate(): void;
  onClearFilters(): void;
  onOpenReport?(report: AttachedReportSummary, design?: DesignLibraryEntryView): void;
}

/** The design view inside 项目: full-width row cards that show the real summary and artboards before opening. */
export function DesignGallery({ theme, designs, attachedReports = [], poolFilterId, needle, searchText, loading = false, error = null, sharingKey = null, onRetry, poolNameOf, onOpen, onMore, onShare, onCreate, onClearFilters, onOpenReport }: DesignGalleryProps) {
  const { colors } = theme;
  const listReports = useRpc(reportListRpc);
  const reports = useQuery({ queryKey: ["project-notes", "report", "exports"], queryFn: () => listReports({}), retry: false, staleTime: 10_000, refetchOnWindowFocus: false });
  const serving = (reports.data?.exports ?? []).filter(record => record.status === "serving" && record.scope === "design" && record.designSlug);
  const [statusFilter, setStatusFilter] = useState<DesignGalleryStatus>("all");
  const inPool = (design: DesignLibraryEntryView) => poolFilterId === null || design.poolId === poolFilterId;
  const allDesigns = designs
    .filter(design => design.kind !== "report" && design.key !== "reports")
    .sort((a, b) => (b.updatedAt ?? b.createdAt ?? "").localeCompare(a.updatedAt ?? a.createdAt ?? ""));
  const legacyReports = designs
    .filter(design => design.kind === "report" || design.key === "reports")
    .sort((a, b) => (b.updatedAt ?? b.createdAt ?? "").localeCompare(a.updatedAt ?? a.createdAt ?? ""));
  const projectDesigns = allDesigns.filter(inPool);
  const activeDesigns = projectDesigns.filter(design => !design.archived);
  const archivedDesigns = projectDesigns.filter(design => design.archived);
  const projectLegacyReports = legacyReports.filter(inPool);
  const projectReports = attachedReports.filter(report => poolFilterId === null || report.poolId === poolFilterId);
  const reportDesigns = projectDesigns.filter(design => (design.reportCount ?? 0) > 0);
  const counts: Record<DesignGalleryStatus, number> = {
    all: activeDesigns.length,
    in_review: activeDesigns.filter(design => designLifecycleOf(design) === "in_review").length,
    approved: activeDesigns.filter(design => designLifecycleOf(design) === "approved").length,
    revising: activeDesigns.filter(design => designLifecycleOf(design) === "revising").length,
    drafting: activeDesigns.filter(design => designLifecycleOf(design) === "drafting").length,
    archived: archivedDesigns.length,
    report: reportDesigns.length + projectReports.length + projectLegacyReports.length,
  };
  const visibleDesigns = (statusFilter === "all" ? activeDesigns
    : statusFilter === "archived" ? archivedDesigns
      : statusFilter === "report" ? []
        : activeDesigns.filter(design => designLifecycleOf(design) === statusFilter))
    .filter(design => designMatchesSearch(design, needle, poolNameOf(design)));
  const visibleReportDesigns = statusFilter === "report" ? reportDesigns.filter(design => designMatchesSearch(design, needle, poolNameOf(design))) : [];
  const visibleAttachedReports = statusFilter === "report" ? projectReports.filter(report => reportMatchesSearch(report, needle)) : [];
  const visibleLegacyReports = statusFilter === "report" ? projectLegacyReports.filter(design => designMatchesSearch(design, needle, poolNameOf(design))) : [];
  const reportEmpty = statusFilter === "report" && visibleReportDesigns.length === 0 && visibleAttachedReports.length === 0 && visibleLegacyReports.length === 0;
  const statuses: Array<{ value: DesignGalleryStatus; label: string }> = [
    { value: "all", label: t("filters.all") },
    { value: "in_review", label: t("designLibrary.badgePending") },
    { value: "approved", label: t("designGallery.statusApproved") },
    { value: "revising", label: t("designGallery.statusRevising") },
    { value: "drafting", label: t("designLibrary.badgeDrafting") },
    { value: "archived", label: t("designGallery.statusArchived") },
    { value: "report", label: t("designGallery.statusReport") },
  ];
  const sharingOf = (design: DesignLibraryEntryView) => serving.some(record => record.designSlug === design.slug && (record.designKey ? record.designKey === design.key : true));
  const clearAll = () => { onClearFilters(); setStatusFilter("all"); };
  const openAttachedReport = (report: AttachedReportSummary) => {
    const owner = allDesigns.find(design => design.key === report.designKey && design.slug === report.designSlug)
      ?? legacyReports.find(design => design.key === report.designKey && design.slug === report.designSlug);
    if (onOpenReport) onOpenReport(report, owner);
    else if (owner) onOpen(owner);
  };

  if (loading && allDesigns.length === 0 && legacyReports.length === 0) return <View style={{ padding: space.md }}><Skeleton theme={theme} rows={4} /></View>;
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
            borderWidth: hairline, borderColor: selected ? toneColor(theme, "accent", "mark") : colors.border, backgroundColor: selected ? toneColor(theme, "accent", "soft") : colors.surface1 }}>
          <Text style={{ color: selected ? colors.foreground : colors.foregroundMuted, fontSize: fontSize.small, fontWeight: "600" }}>{status.label}</Text>
          <Text style={{ color: selected ? toneColor(theme, "accent", "text") : colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600", fontVariant: ["tabular-nums"] }}>{counts[status.value]}</Text>
        </Pressable>;
      })}
    </ScrollView>
    <ScrollView style={{ flex: 1, minHeight: 0 }} keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingHorizontal: space.md, paddingTop: space.xs, paddingBottom: space.xxl, flexGrow: 1 }}>
      {allDesigns.length === 0 && legacyReports.length === 0
        ? <View style={{ flex: 1, justifyContent: "center" }}><EmptyState theme={theme} icon="LayoutGrid" tone="accent" title={t("designGallery.emptyTitle")}
            message={t("designGallery.emptyMessage")} action={{ label: t("designGallery.emptyCreate"), icon: "Plus", onPress: onCreate }} /></View>
        : reportEmpty
          ? <View style={{ flex: 1, justifyContent: "center" }}><EmptyState theme={theme} icon="FileText" tone="accent"
              title={needle ? t("designGallery.noMatches", { query: searchText.trim() }) : t("designGallery.reportEmptyTitle")}
              message={needle ? t("designGallery.noMatchesHint") : t("designGallery.reportEmptyMessage")}
              action={{ label: t("designGallery.clearFilters"), onPress: clearAll }} /></View>
          : statusFilter === "report"
            ? <View testID="design-gallery-reports" style={{ width: "100%", maxWidth: 920, alignSelf: "center", gap: 10 }}>
              {visibleAttachedReports.map(report => <Pressable key={`${report.designKey}/${report.designSlug}/${report.id}`} testID={`design-report-${report.designKey}-${report.id}`}
                accessibilityRole="button" accessibilityLabel={t("designGallery.openReport", { title: report.title })} onPress={() => openAttachedReport(report)}
                style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: space.sm, padding: space.md, borderRadius: radius.md, borderWidth: hairline,
                  borderColor: colors.border, backgroundColor: pressed ? colors.surface2 : colors.surface1 })}>
                <Icon name="FileText" size={16} color={toneColor(theme, "accent", "mark")} />
                <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                  <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: fontSize.body, fontWeight: "700" }}>{report.title}</Text>
                  <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("designGallery.reportFrom", { title: report.designTitle })}</Text>
                </View>
                <Icon name="ChevronRight" size={16} color={colors.foregroundMuted} />
              </Pressable>)}
              {visibleReportDesigns.map(design => <GalleryCard key={`${design.key}/${design.slug}`} theme={theme} design={design} poolName={poolNameOf(design)}
                sharing={sharingOf(design)} shareBusy={sharingKey === `${design.key}/${design.slug}`} onOpen={onOpen} onMore={onMore} onShare={onShare} />)}
              {visibleLegacyReports.map(design => <GalleryCard key={`${design.key}/${design.slug}`} theme={theme} design={design} poolName={poolNameOf(design)}
                sharing={sharingOf(design)} shareBusy={sharingKey === `${design.key}/${design.slug}`} onOpen={onOpen} onMore={onMore} onShare={onShare} />)}
            </View>
            : visibleDesigns.length === 0
              ? <View style={{ flex: 1, justifyContent: "center" }}><EmptyState theme={theme} icon="Search" tone="violet"
                  title={needle ? t("designGallery.noMatches", { query: searchText.trim() }) : t("designGallery.noFilterMatches")}
                  message={t("designGallery.noMatchesHint")} action={{ label: t("designGallery.clearFilters"), onPress: clearAll }} /></View>
              : <View style={{ width: "100%", maxWidth: 920, alignSelf: "center", gap: 10 }}>
                {visibleDesigns.map(design => <GalleryCard key={`${design.key}/${design.slug}`} theme={theme} design={design} poolName={poolNameOf(design)}
                  sharing={sharingOf(design)} shareBusy={sharingKey === `${design.key}/${design.slug}`} onOpen={onOpen} onMore={onMore} onShare={onShare} />)}
              </View>}
    </ScrollView>
  </View>;
}
