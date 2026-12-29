import { t } from "../shared/text";
import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { memo, useCallback, useMemo, useState } from "react";
import { Platform, Pressable, StyleSheet, Text, View, type ViewStyle } from "react-native";
import type { AttachedReportSummary, DesignLibraryEntryView } from "../shared/report-schema";
import { sanitizeDesignLabel, sanitizeDisplayTitle } from "../shared/display-labels";
import { reportListRpc } from "../shared/report-rpc";
import { reconcileNowRpc } from "../shared/reconcile";
import { EmptyState, IconButton, NO_WRAP_LABEL, ProjectMark, Skeleton, Spacer, StatusDot, VirtualFlatList, cardElevation, control, errorMessage, fontSize, hairline, hoverable, iconSize, isDarkTheme, radius, relativeTime, space, toneColor, withAlpha, type Tone } from "./kit";
import { invalidateProjectNotesQueries, queryKeys } from "./queries/keys";

export type DesignGalleryStatus = "all" | "in_review" | "approved" | "implementing" | "delivered" | "revising" | "drafting" | "archived" | "report";
type Lifecycle = "in_review" | "approved" | "implementing" | "delivered" | "revising" | "drafting";
export type DesignBoardColumnId = "drafting" | "in_review" | "approved" | "delivered";

const BOARD_TWO_COL_MIN_WIDTH = 760;
const BOARD_FOUR_COL_MIN_WIDTH = 1080;
const HORIZONTAL_LIST_MIN_WIDTH = 820;

const touch = StyleSheet.create({ through: { pointerEvents: "box-none" }, ignore: { pointerEvents: "none" } });

export function designLifecycleOf(design: DesignLibraryEntryView): Lifecycle {
  const state = design.lifecycleState;
  return state === "in_review" || state === "approved" || state === "implementing" || state === "delivered" || state === "revising"
    ? state
    : "drafting";
}

export function designDisplayTitle(design: Pick<DesignLibraryEntryView, "title" | "slug" | "key">): string {
  return sanitizeDesignLabel(
    { title: design.title, slug: design.slug, key: design.key },
    t("designs.cardUntitled"),
  );
}

export function designMatchesSearch(design: DesignLibraryEntryView, needle: string, poolName: string): boolean {
  if (!needle) return true;
  const fields = [
    designDisplayTitle(design),
    design.summary ?? "",
    poolName,
    sanitizeDisplayTitle(design.poolName) ?? "",
    sanitizeDisplayTitle(design.noteTitle) ?? "",
    ...(design.artboards ?? []),
    ...(design.stageTitles ?? []),
  ];
  return fields.join(" ").toLowerCase().includes(needle);
}

function reportMatchesSearch(report: AttachedReportSummary, needle: string): boolean {
  if (!needle) return true;
  return [
    sanitizeDisplayTitle(report.title) ?? "",
    report.summary ?? "",
    sanitizeDesignLabel({ title: report.designTitle, slug: report.designSlug, key: report.designKey }, ""),
  ].join(" ").toLowerCase().includes(needle);
}

function DesignColumnGlyph({ theme, id, size = 14 }: { theme: PluginTheme; id: DesignBoardColumnId; size?: number }) {
  const { colors } = theme;
  if (id === "delivered") {
    const color = toneColor(theme, "success", "mark");
    return <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
      style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: color, alignItems: "center", justifyContent: "center" }}>
      <Icon name="Check" size={Math.round(size * 0.68)} color={colors.surface0} />
    </View>;
  }
  if (id === "approved") {
    const color = toneColor(theme, "accent", "mark");
    return <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
      style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: toneColor(theme, "accent", "soft"), borderWidth: 1.25, borderColor: toneColor(theme, "accent", "line"), alignItems: "center", justifyContent: "center" }}>
      <View style={{ width: Math.max(5, Math.round(size * 0.42)), height: Math.max(5, Math.round(size * 0.42)), borderRadius: 4, backgroundColor: color }} />
    </View>;
  }
  if (id === "in_review") {
    const color = toneColor(theme, "warning", "mark");
    return <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
      style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: toneColor(theme, "warning", "soft"), borderWidth: 1.25, borderColor: toneColor(theme, "warning", "line"), alignItems: "center", justifyContent: "center" }}>
      <View style={{ width: Math.max(5, Math.round(size * 0.42)), height: Math.max(5, Math.round(size * 0.42)), borderRadius: 4, backgroundColor: color }} />
    </View>;
  }
  return <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
    style={{ width: size, height: size, borderRadius: size / 2, borderWidth: 1.5, borderColor: colors.foregroundMuted, alignItems: "center", justifyContent: "center", opacity: 0.85 }}>
    <View style={{ width: 4, height: 4, borderRadius: 2, backgroundColor: colors.foregroundMuted }} />
  </View>;
}

function DesignStatusBadge({ theme, design, onPress }: { theme: PluginTheme; design: DesignLibraryEntryView; onPress?(): void }) {
  const { colors } = theme;
  const dark = isDarkTheme(theme);
  const state = designLifecycleOf(design);
  const version = design.activeBaseline ?? design.workingVersion ?? "";
  const label = state === "in_review" ? t("designLibrary.badgePending")
    : state === "delivered" ? t("designLibrary.badgeDelivered")
      : state === "implementing" ? t("designLibrary.badgeImplementing")
        : state === "approved" ? (version ? t("designLibrary.badgeApproved", { version }) : t("designGallery.statusApproved"))
          : state === "revising" ? (version ? t("designLibrary.badgeRevising", { version }) : t("designGallery.statusRevising"))
            : t("designLibrary.badgeDrafting");
  const tone: Tone = state === "in_review" ? "warning"
    : state === "delivered" ? "success"
      : state === "implementing" ? "accent"
        : state === "approved" ? "success"
          : state === "revising" ? "info"
            : "neutral";
  const fg = state === "drafting" ? colors.foregroundMuted : toneColor(theme, tone, "text");
  const dot = state === "drafting" ? colors.foregroundMuted : toneColor(theme, tone, "mark");
  const baseBg = state === "drafting" ? colors.surface2 : toneColor(theme, tone, "soft");
  const baseBorder = state === "drafting" ? colors.border : withAlpha(dot, dark ? 0.32 : 0.26);
  const hoverBorder = state === "drafting" ? colors.foregroundMuted : toneColor(theme, tone, "line");
  const content = <>
    <View style={{ width: 6, height: 6, flexShrink: 0, borderRadius: 3, backgroundColor: dot, opacity: state === "drafting" ? 0.7 : 1 }} />
    <Text style={{ ...NO_WRAP_LABEL, color: fg, fontSize: fontSize.meta, fontWeight: "600", lineHeight: 16, fontVariant: ["tabular-nums"] }}>{label}</Text>
    {onPress ? <Icon name="ChevronDown" size={iconSize.sm} color={fg} /> : null}
  </>;
  const badgeStyle = (hovered = false): ViewStyle => ({
    flexShrink: 0,
    minHeight: 22,
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: radius.full,
    borderWidth: hairline,
    borderColor: hovered ? hoverBorder : baseBorder,
    backgroundColor: hovered && state === "drafting" ? colors.surface1 : baseBg,
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  });
  if (onPress) {
    const title = designDisplayTitle(design);
    return <Pressable testID={`design-status-badge-${design.key}-${design.slug}`} accessibilityRole="button"
      accessibilityLabel={t("designGallery.changeStatusCard", { title })}
      hitSlop={{ top: 6, bottom: 6, left: 4, right: 4 }} onPress={onPress}
      style={state => {
        const { pressed, hovered } = hoverable(state);
        return [badgeStyle(Boolean(hovered)), { opacity: pressed ? 0.72 : 1 }];
      }}>
      {content}
    </Pressable>;
  }
  return <View style={badgeStyle()}>{content}</View>;
}

function SignalPill({ theme, label, tone, icon }: { theme: PluginTheme; label: string; tone: "warning" | "info" | "accent"; icon: string }) {
  const dark = isDarkTheme(theme);
  const mark = toneColor(theme, tone, "mark");
  return <View style={{
    flexShrink: 0,
    minHeight: 21,
    paddingHorizontal: 7,
    paddingVertical: 1,
    borderRadius: radius.full,
    borderWidth: hairline,
    borderColor: withAlpha(mark, dark ? 0.34 : 0.26),
    backgroundColor: toneColor(theme, tone, "soft"),
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
  }}>
    <Icon name={icon} size={iconSize.sm} color={mark} />
    <Text style={{ ...NO_WRAP_LABEL, color: toneColor(theme, tone, "text"), fontSize: fontSize.meta, fontWeight: "600", lineHeight: 16, fontVariant: ["tabular-nums"] }}>{label}</Text>
  </View>;
}

function BoardPill({ theme, label, tone, maxWidth }: { theme: PluginTheme; label: string; tone: "default" | "accent" | "muted"; maxWidth?: number }) {
  const { colors } = theme;
  const dark = isDarkTheme(theme);
  const accent = tone === "accent";
  const muted = tone === "muted";
  return <View style={{
    flexShrink: 0,
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: radius.sm,
    borderWidth: hairline,
    borderColor: accent ? withAlpha(toneColor(theme, "accent", "mark"), dark ? 0.36 : 0.28) : withAlpha(colors.border, dark ? 0.7 : 0.55),
    backgroundColor: accent ? toneColor(theme, "accent", "soft") : muted ? "transparent" : colors.surface2,
    maxWidth: maxWidth ?? "100%",
  }}>
    <Text numberOfLines={1} style={{
      color: accent ? toneColor(theme, "accent", "text") : colors.foregroundMuted,
      fontSize: fontSize.meta,
      lineHeight: 16,
      fontWeight: accent ? "600" : "500",
      fontVariant: ["tabular-nums"],
    }}>{label}</Text>
  </View>;
}

function ShareActionButton({ theme, design, sharing, shareBusy, iconOnly = false, compact = false, onShare }: {
  theme: PluginTheme; design: DesignLibraryEntryView; sharing: boolean; shareBusy?: boolean; iconOnly?: boolean; compact?: boolean; onShare(design: DesignLibraryEntryView): void;
}) {
  const { colors } = theme;
  const dark = isDarkTheme(theme);
  const accentMark = toneColor(theme, "accent", "mark");
  const accentText = toneColor(theme, "accent", "text");
  const shareLabel = shareBusy ? t("reportExport.exporting") : sharing ? t("designGallery.sharing") : t("designGallery.exportShare");
  const compactIcon = iconOnly && !sharing && !shareBusy;
  const title = designDisplayTitle(design);
  const btnHeight = compact ? control.compactSm : control.sm;
  return <Pressable testID={`design-share-${design.key}-${design.slug}`} accessibilityRole="button"
    accessibilityLabel={sharing ? t("designGallery.shareCardActive", { title }) : t("designGallery.shareCard", { title })}
    disabled={Boolean(shareBusy)}
    hitSlop={compact ? { top: 8, bottom: 8, left: 6, right: 6 } : { top: 6, bottom: 6, left: 4, right: 4 }} onPress={() => onShare(design)}
    style={state => {
      const { pressed, hovered } = hoverable(state);
      return {
        flexShrink: 0,
        height: btnHeight,
        ...(compactIcon ? { width: btnHeight, justifyContent: "center" } : { paddingHorizontal: 9 }),
        borderRadius: radius.sm,
        borderWidth: hairline,
        borderColor: sharing
          ? withAlpha(accentMark, hovered ? 0.65 : dark ? 0.42 : 0.36)
          : hovered ? colors.border : withAlpha(colors.border, dark ? 0.8 : 0.7),
        backgroundColor: sharing
          ? toneColor(theme, "accent", "soft")
          : hovered ? colors.surface2 : dark ? withAlpha(colors.surface2, 0.55) : colors.surface1,
        flexDirection: "row",
        alignItems: "center",
        gap: 5,
        opacity: shareBusy ? 0.55 : pressed ? 0.78 : 1,
      };
    }}>
    {sharing
      ? <StatusDot theme={theme} tone="accent" size={6} />
      : <Icon name="Share2" size={iconSize.sm} color={colors.foregroundMuted} />}
    {compactIcon ? null : <Text style={{ ...NO_WRAP_LABEL, color: sharing ? accentText : colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: sharing ? "600" : "500" }}>{shareLabel}</Text>}
  </Pressable>;
}

function ProjectMeta({ theme, poolName, linked, commentCount, time, alignEnd = false }: {
  theme: PluginTheme; poolName: string; linked: boolean; commentCount: number; time: string; alignEnd?: boolean;
}) {
  const { colors } = theme;
  const accentMark = toneColor(theme, "accent", "mark");
  const cleanPool = sanitizeDisplayTitle(poolName) ?? "";
  const label = cleanPool || t("designGallery.unassigned");
  return <View style={[touch.ignore, { flex: alignEnd ? 0 : 1, minWidth: 0, flexDirection: "row", alignItems: "center", justifyContent: alignEnd ? "flex-end" : "flex-start", gap: 6 }]}>
    {cleanPool
      ? <ProjectMark theme={theme} name={cleanPool} size={15} />
      : <View style={{ width: 15, height: 15, flexShrink: 0, borderRadius: radius.sm - 2, backgroundColor: colors.surface2, alignItems: "center", justifyContent: "center" }}>
          <Icon name="Inbox" size={iconSize.sm} color={colors.foregroundMuted} />
        </View>}
    <Text numberOfLines={1} style={{ flexShrink: 1, minWidth: 0, color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "500" }}>{label}</Text>
    {linked ? <View accessibilityLabel={t("designGallery.linkedTask")} style={{ flexShrink: 0 }}><Icon name="Link" size={iconSize.sm} color={accentMark} /></View> : null}
    {commentCount > 0 ? <View accessibilityLabel={t("designGallery.commentsCount", { count: commentCount })} style={{ flexDirection: "row", alignItems: "center", flexShrink: 0, gap: 3 }}>
      <Icon name="MessageSquare" size={iconSize.sm} color={colors.foregroundMuted} />
      <Text style={{ ...NO_WRAP_LABEL, color: colors.foregroundMuted, fontSize: fontSize.meta, fontVariant: ["tabular-nums"] }}>{commentCount}</Text>
    </View> : null}
    {time ? <>
      <Text style={{ ...NO_WRAP_LABEL, color: colors.foregroundMuted, fontSize: fontSize.meta, opacity: 0.55 }}>·</Text>
      <Text style={{ ...NO_WRAP_LABEL, color: colors.foregroundMuted, fontSize: fontSize.meta, fontVariant: ["tabular-nums"] }}>{time}</Text>
    </> : null}
  </View>;
}

const designKeyExtractor = (design: DesignLibraryEntryView) => `${design.key}/${design.slug}`;

const GalleryCard = memo(function GalleryCard({ theme, design, poolName, sharing, shareBusy, dense = false, tight = false, horizontal = false, compact = false, onOpen, onMore, onShare, onStatus }: {
  theme: PluginTheme; design: DesignLibraryEntryView; poolName: string; sharing: boolean; shareBusy?: boolean; dense?: boolean; tight?: boolean; horizontal?: boolean; compact?: boolean;
  onOpen(design: DesignLibraryEntryView): void; onMore(design: DesignLibraryEntryView): void; onShare(design: DesignLibraryEntryView): void;
  onStatus?(design: DesignLibraryEntryView): void;
}) {
  const { colors } = theme;
  const dark = isDarkTheme(theme);
  const [hovered, setHovered] = useState(false);
  const linked = Boolean(design.noteId);
  const time = relativeTime(design.updatedAt ?? design.createdAt ?? "");
  const summary = design.summary?.trim();
  const titles = (design.artboards?.length ? design.artboards : design.artboardRefs?.map(artboard => artboard.title) ?? []).filter(Boolean);
  const boards = titles.slice(0, dense ? 2 : 4);
  const extra = Math.max(0, titles.length - boards.length);
  const openDecisions = design.openDecisions ?? 0;
  const commentCount = design.commentCount ?? 0;
  const title = designDisplayTitle(design);
  const noteTitle = sanitizeDisplayTitle(design.noteTitle);
  const openLabel = t("designLibrary.openWhiteboard", { title });
  const pad = dense ? 12 : 14;
  const baseBg = dark ? colors.surface1 : colors.surface0;
  const hoverBg = dark ? colors.surface2 : colors.surface0;
  const borderColor = hovered
    ? withAlpha(colors.foreground, dark ? 0.2 : 0.16)
    : dark ? withAlpha(colors.foreground, 0.08) : withAlpha(colors.border, 0.95);
  const archivedBadge = design.archived ? (onStatus
    ? <Pressable accessibilityRole="button" accessibilityLabel={t("designGallery.changeStatusCard", { title })}
        hitSlop={{ top: 6, bottom: 6, left: 4, right: 4 }} onPress={() => onStatus(design)}
        style={state => {
          const { pressed, hovered: pillHovered } = hoverable(state);
          return {
            flexShrink: 0,
            minHeight: 22, paddingHorizontal: 7, paddingVertical: 2, borderRadius: radius.full, borderWidth: hairline,
            borderColor: pillHovered ? colors.foregroundMuted : colors.border, backgroundColor: colors.surface2,
            flexDirection: "row", alignItems: "center", gap: 3, opacity: pressed ? 0.72 : 1,
          };
        }}>
        <Icon name="Archive" size={iconSize.sm} color={colors.foregroundMuted} />
        <Text style={{ ...NO_WRAP_LABEL, color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>{t("designGallery.statusArchived")}</Text>
      </Pressable>
    : <View style={{ flexShrink: 0, minHeight: 22, paddingHorizontal: 7, paddingVertical: 2, borderRadius: radius.full, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface2, flexDirection: "row", alignItems: "center", gap: 3 }}>
        <Icon name="Archive" size={iconSize.sm} color={colors.foregroundMuted} />
        <Text style={{ ...NO_WRAP_LABEL, color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>{t("designGallery.statusArchived")}</Text>
      </View>) : null;
  const signals = <>
    {openDecisions > 0 ? <SignalPill theme={theme} label={t("designGallery.openDecisions", { count: openDecisions })} tone="warning" icon="CircleAlert" /> : null}
    {design.needsDevSync ? <SignalPill theme={theme} label={t("designGallery.needsDevSync")} tone="info" icon="RefreshCw" /> : null}
    {design.lastActor === "reconciler" ? <SignalPill theme={theme} label={t("designGallery.autoSyncedBadge")} tone="accent" icon="Sparkles" /> : null}
  </>;
  const moreButton = <IconButton
    theme={theme}
    testID={`design-card-more-${design.key}-${design.slug}`}
    icon="Ellipsis"
    size="sm"
    compact={compact}
    label={t("ui.moreTitle", { title })}
    onPress={() => onMore(design)}
  />;
  const webHover = Platform.OS === "web" ? { onPointerEnter: () => setHovered(true), onPointerLeave: () => setHovered(false) } : {};

  if (horizontal) {
    return <View {...webHover} style={[{
      position: "relative",
      borderRadius: radius.lg,
      borderWidth: hairline,
      borderColor,
      backgroundColor: hovered ? hoverBg : baseBg,
      overflow: "hidden",
    }, cardElevation(theme, hovered)]}>
      <Pressable testID={`design-card-${design.key}-${design.slug}`} accessibilityRole="button" accessibilityLabel={openLabel}
        onPress={() => onOpen(design)}
        style={state => ({
          position: "absolute", top: 0, right: 0, bottom: 0, left: 0,
          backgroundColor: hoverable(state).pressed ? colors.surface2 : "transparent",
        })} />
      <View style={[touch.through, { flexDirection: "row", alignItems: "center", gap: space.lg, paddingHorizontal: space.lg - 2, paddingVertical: space.md }]}>
        <View style={[touch.through, { flex: 1, minWidth: 0, gap: 6 }]}>
          <View style={[touch.through, { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 7 }]}>
            <Text numberOfLines={1} style={[touch.ignore, { flexShrink: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.body, fontWeight: "600", lineHeight: 20 }]}>{title}</Text>
            <DesignStatusBadge theme={theme} design={design} onPress={onStatus ? () => onStatus(design) : undefined} />
            {archivedBadge}
            {signals}
          </View>
          {summary ? <Text numberOfLines={1} style={[touch.ignore, { color: colors.foregroundMuted, fontSize: fontSize.small, lineHeight: 19 }]}>{summary}</Text> : null}
          {boards.length || (design.reportCount ?? 0) > 0 ? <View style={[touch.ignore, { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6, paddingTop: 1 }]}>
            {boards.map(boardTitle => <BoardPill key={boardTitle} theme={theme} label={boardTitle} tone="default" maxWidth={220} />)}
            {extra > 0 ? <BoardPill theme={theme} label={t("designGallery.morePages", { count: extra })} tone="muted" /> : null}
            {(design.reportCount ?? 0) > 0 ? <BoardPill theme={theme} label={t("designGallery.hasReport")} tone="accent" /> : null}
          </View> : null}
        </View>
        <View style={[touch.through, { flexDirection: "row", alignItems: "center", gap: space.md, flexShrink: 0 }]}>
          <View style={[touch.ignore, { alignItems: "flex-end", gap: 3, maxWidth: 250 }]}>
            <ProjectMeta theme={theme} poolName={poolName} linked={linked} commentCount={commentCount} time={time} alignEnd />
            {noteTitle ? <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, opacity: 0.78 }}>{noteTitle}</Text> : null}
          </View>
          <View style={[touch.through, { flexDirection: "row", alignItems: "center", gap: 6 }]}>
            <ShareActionButton theme={theme} design={design} sharing={sharing} shareBusy={shareBusy} compact={compact} onShare={onShare} />
            {moreButton}
          </View>
        </View>
      </View>
    </View>;
  }

  return <View {...webHover} style={[{
    position: "relative",
    borderRadius: radius.lg,
    borderWidth: hairline,
    borderColor,
    backgroundColor: hovered ? hoverBg : baseBg,
    overflow: "hidden",
  }, cardElevation(theme, hovered)]}>
    <Pressable testID={`design-card-${design.key}-${design.slug}`} accessibilityRole="button" accessibilityLabel={openLabel}
      onPress={() => onOpen(design)}
      style={state => ({
        position: "absolute", top: 0, right: 0, bottom: 0, left: 0,
        backgroundColor: hoverable(state).pressed ? colors.surface2 : "transparent",
      })} />
    <View style={[touch.through, { paddingHorizontal: pad, paddingTop: pad, paddingBottom: pad - 2, gap: 7 }]}>
      <View style={[touch.through, { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6, paddingRight: compact ? 38 : 32 }]}>
        <DesignStatusBadge theme={theme} design={design} onPress={onStatus ? () => onStatus(design) : undefined} />
        {archivedBadge}
        {signals}
      </View>
      <Text numberOfLines={dense ? 2 : undefined} style={[touch.ignore, { color: colors.foreground, fontSize: fontSize.body, fontWeight: "600", lineHeight: 20 }]}>{title}</Text>
      {summary ? <Text numberOfLines={2} style={[touch.ignore, { color: colors.foregroundMuted, fontSize: fontSize.small, lineHeight: 19 }]}>{summary}</Text> : null}
      {boards.length || (design.reportCount ?? 0) > 0 ? <View style={[touch.ignore, { flexDirection: "row", flexWrap: "wrap", gap: 5, paddingTop: 2 }]}>
        {boards.map(boardTitle => <BoardPill key={boardTitle} theme={theme} label={boardTitle} tone="default" maxWidth={dense ? 156 : 220} />)}
        {extra > 0 ? <BoardPill theme={theme} label={t("designGallery.morePages", { count: extra })} tone="muted" /> : null}
        {(design.reportCount ?? 0) > 0 ? <BoardPill theme={theme} label={t("designGallery.hasReport")} tone="accent" /> : null}
      </View> : null}
    </View>
    <View style={[touch.through, {
      flexDirection: "row",
      alignItems: "center",
      gap: 8,
      paddingHorizontal: pad,
      paddingTop: 8,
      paddingBottom: pad - 2,
      borderTopWidth: hairline,
      borderTopColor: withAlpha(colors.border, dark ? 0.65 : 0.6),
      minHeight: 40,
    }]}>
      <ProjectMeta theme={theme} poolName={poolName} linked={linked} commentCount={commentCount} time={time} />
      <ShareActionButton theme={theme} design={design} sharing={sharing} shareBusy={shareBusy} iconOnly={tight} compact={compact} onShare={onShare} />
    </View>
    <View style={{ position: "absolute", top: 8, right: 8 }}>{moreButton}</View>
  </View>;
});

function reportKindMeta(kind: AttachedReportSummary["kind"]): { label: string; tone: Tone } {
  switch (kind) {
    case "research": return { label: t("designGallery.reportKindResearch"), tone: "info" };
    case "review": return { label: t("designGallery.reportKindReview"), tone: "warning" };
    case "verify": return { label: t("designGallery.reportKindVerify"), tone: "success" };
    default: return { label: t("designGallery.reportKindNote"), tone: "neutral" };
  }
}

export interface DesignGalleryProps {
  theme: PluginTheme;
  hostId?: string;
  designs: readonly DesignLibraryEntryView[];
  attachedReports?: readonly AttachedReportSummary[];
  poolFilterId: string | null;
  needle: string;
  searchText: string;
  width: number;
  /** Mirrors Task board/list toggle: `"board"` shows a 4-col kanban on >=1080px, 2x2 grid on 760–1079px, single column on narrow phones. */
  layout?: "board" | "list";
  loading?: boolean;
  error?: string | null;
  sharingKey?: string | null;
  onRetry?(): void;
  poolNameOf(design: DesignLibraryEntryView): string;
  onOpen(design: DesignLibraryEntryView): void;
  onMore(design: DesignLibraryEntryView): void;
  onShare(design: DesignLibraryEntryView): void;
  onStatus?(design: DesignLibraryEntryView): void;
  onCreate(): void;
  onClearFilters(): void;
  onOpenReport?(report: AttachedReportSummary, design?: DesignLibraryEntryView): void;
}

/** The design view inside 项目: adapts cleanly across 4-col desktop, 2x2 narrow-desktop, and 390px single-column mobile. */
export function DesignGallery({ theme, hostId = "default", designs, attachedReports = [], poolFilterId, needle, searchText, width, layout = "list", loading = false, error = null, sharingKey = null, onRetry, poolNameOf, onOpen, onMore, onShare, onStatus, onCreate, onClearFilters, onOpenReport }: DesignGalleryProps) {
  const { colors } = theme;
  const dark = isDarkTheme(theme);
  const resolvedHostId = hostId || "default";
  const toast = useToast();
  const queryClient = useQueryClient();
  const listReports = useRpc(reportListRpc);
  const runReconcile = useRpc(reconcileNowRpc);
  const [reconciling, setReconciling] = useState(false);
  const reports = useQuery({ queryKey: queryKeys.reportExports(resolvedHostId), queryFn: () => listReports({}), retry: false, staleTime: 10_000, refetchOnWindowFocus: false });
  const { servingByKeySlug, servingBySlug } = useMemo(() => {
    const byKeySlug = new Set<string>();
    const bySlug = new Set<string>();
    for (const record of reports.data?.exports ?? []) {
      if (record.status !== "serving" || record.scope !== "design" || !record.designSlug) continue;
      if (record.designKey) byKeySlug.add(`${record.designKey}/${record.designSlug}`);
      else bySlug.add(record.designSlug);
    }
    return { servingByKeySlug: byKeySlug, servingBySlug: bySlug };
  }, [reports.data?.exports]);
  const [statusFilter, setStatusFilter] = useState<DesignGalleryStatus>("all");
  const handleReconcile = async () => {
    if (reconciling) return;
    setReconciling(true);
    try {
      const report = await runReconcile({ scope: "all", dryRun: false });
      await invalidateProjectNotesQueries(queryClient, resolvedHostId, { includeDesigns: true });
      toast.show(
        report.changedCount > 0
          ? t("designGallery.reconcileDone", { count: report.changedCount })
          : t("designGallery.reconcileClean"),
        { variant: "success" },
      );
    } catch (failure) {
      toast.show(t("designGallery.reconcileFailed", { message: errorMessage(failure) }), { variant: "error" });
    } finally {
      setReconciling(false);
    }
  };
  const { allDesigns, legacyReports } = useMemo(() => {
    const regular: DesignLibraryEntryView[] = [];
    const legacy: DesignLibraryEntryView[] = [];
    for (const design of designs) {
      if (design.kind === "report" || design.key === "reports") legacy.push(design);
      else regular.push(design);
    }
    const byUpdated = (a: DesignLibraryEntryView, b: DesignLibraryEntryView) =>
      (b.updatedAt ?? b.createdAt ?? "").localeCompare(a.updatedAt ?? a.createdAt ?? "");
    regular.sort(byUpdated);
    legacy.sort(byUpdated);
    return { allDesigns: regular, legacyReports: legacy };
  }, [designs]);

  const { activeDesigns, archivedDesigns, projectLegacyReports, projectReports, reportDesigns, counts } = useMemo(() => {
    const inPool = (design: DesignLibraryEntryView) => poolFilterId === null || design.poolId === poolFilterId;
    const active: DesignLibraryEntryView[] = [];
    const archived: DesignLibraryEntryView[] = [];
    const withReports: DesignLibraryEntryView[] = [];
    const c: Record<DesignGalleryStatus, number> = {
      all: 0, in_review: 0, approved: 0, implementing: 0, delivered: 0, revising: 0, drafting: 0, archived: 0, report: 0,
    };
    for (const design of allDesigns) {
      if (!inPool(design)) continue;
      if ((design.reportCount ?? 0) > 0) withReports.push(design);
      if (design.archived) {
        archived.push(design);
      } else {
        active.push(design);
        c[designLifecycleOf(design)]++;
      }
    }
    const legacyInPool = legacyReports.filter(inPool);
    const reportsInPool = attachedReports.filter(report => poolFilterId === null || report.poolId === poolFilterId);
    c.all = active.length;
    c.archived = archived.length;
    c.report = withReports.length + reportsInPool.length + legacyInPool.length;
    return {
      activeDesigns: active,
      archivedDesigns: archived,
      projectLegacyReports: legacyInPool,
      projectReports: reportsInPool,
      reportDesigns: withReports,
      counts: c,
    };
  }, [allDesigns, legacyReports, attachedReports, poolFilterId]);

  const visibleDesigns = useMemo(() => {
    const base = statusFilter === "all" ? activeDesigns
      : statusFilter === "archived" ? archivedDesigns
        : statusFilter === "report" ? []
          : activeDesigns.filter(design => designLifecycleOf(design) === statusFilter);
    if (!needle) return base;
    return base.filter(design => designMatchesSearch(design, needle, poolNameOf(design)));
  }, [statusFilter, activeDesigns, archivedDesigns, needle, poolNameOf]);

  const { visibleReportDesigns, visibleAttachedReports, visibleLegacyReports } = useMemo(() => {
    if (statusFilter !== "report") {
      return {
        visibleReportDesigns: [] as DesignLibraryEntryView[],
        visibleAttachedReports: [] as AttachedReportSummary[],
        visibleLegacyReports: [] as DesignLibraryEntryView[],
      };
    }
    return {
      visibleReportDesigns: needle ? reportDesigns.filter(design => designMatchesSearch(design, needle, poolNameOf(design))) : reportDesigns,
      visibleAttachedReports: needle ? projectReports.filter(report => reportMatchesSearch(report, needle)) : projectReports,
      visibleLegacyReports: needle ? projectLegacyReports.filter(design => designMatchesSearch(design, needle, poolNameOf(design))) : projectLegacyReports,
    };
  }, [statusFilter, reportDesigns, projectReports, projectLegacyReports, needle, poolNameOf]);

  const reportEmpty = statusFilter === "report" && visibleReportDesigns.length === 0 && visibleAttachedReports.length === 0 && visibleLegacyReports.length === 0;
  const primaryStatuses: Array<{ value: DesignGalleryStatus; label: string; tone?: Tone }> = [
    { value: "all", label: t("filters.all"), tone: "accent" },
    { value: "in_review", label: t("designLibrary.badgePending"), tone: "warning" },
    { value: "approved", label: t("designGallery.statusApproved"), tone: "success" },
    { value: "implementing", label: t("designGallery.statusImplementing"), tone: "accent" },
    { value: "delivered", label: t("designGallery.statusDelivered"), tone: "success" },
    { value: "revising", label: t("designGallery.statusRevising"), tone: "info" },
    { value: "drafting", label: t("designLibrary.badgeDrafting"), tone: "neutral" },
  ];
  const secondaryStatuses: Array<{ value: DesignGalleryStatus; label: string; icon: string; tone: Tone }> = [
    { value: "archived", label: t("designGallery.statusArchived"), icon: "Archive", tone: "neutral" },
    { value: "report", label: t("designGallery.statusReport"), icon: "FileText", tone: "accent" },
  ];
  const sharingOf = useCallback(
    (design: DesignLibraryEntryView) => servingByKeySlug.has(`${design.key}/${design.slug}`) || servingBySlug.has(design.slug),
    [servingByKeySlug, servingBySlug],
  );
  const clearAll = useCallback(() => { onClearFilters(); setStatusFilter("all"); }, [onClearFilters]);
  const openAttachedReport = useCallback((report: AttachedReportSummary) => {
    const owner = allDesigns.find(design => design.key === report.designKey && design.slug === report.designSlug)
      ?? legacyReports.find(design => design.key === report.designKey && design.slug === report.designSlug);
    if (onOpenReport) onOpenReport(report, owner);
    else if (owner) onOpen(owner);
  }, [allDesigns, legacyReports, onOpenReport, onOpen]);

  const isNarrowPhone = width > 0 && width < BOARD_TWO_COL_MIN_WIDTH;
  const kanbanActive = layout === "board" && (width === 0 || width >= BOARD_TWO_COL_MIN_WIDTH) && statusFilter === "all" && visibleDesigns.length > 0;
  const kanbanTwoCol = kanbanActive && width > 0 && width < BOARD_FOUR_COL_MIN_WIDTH;
  const horizontalList = !kanbanActive && width >= HORIZONTAL_LIST_MIN_WIDTH;
  const kanbanColumns = useMemo<Array<{
    id: DesignBoardColumnId;
    label: string;
    tone: "neutral" | "warning" | "accent" | "success";
    items: DesignLibraryEntryView[];
  }>>(() => {
    const drafting: DesignLibraryEntryView[] = [];
    const inReview: DesignLibraryEntryView[] = [];
    const approved: DesignLibraryEntryView[] = [];
    const delivered: DesignLibraryEntryView[] = [];
    for (const design of visibleDesigns) {
      const state = designLifecycleOf(design);
      if (state === "in_review") inReview.push(design);
      else if (state === "approved" || state === "implementing") approved.push(design);
      else if (state === "delivered") delivered.push(design);
      else drafting.push(design);
    }
    return [
      { id: "drafting", label: t("designGallery.columnDrafting"), tone: "neutral", items: drafting },
      { id: "in_review", label: t("designGallery.columnInReview"), tone: "warning", items: inReview },
      { id: "approved", label: t("designGallery.columnApproved"), tone: "accent", items: approved },
      { id: "delivered", label: t("designGallery.columnDelivered"), tone: "success", items: delivered },
    ];
  }, [visibleDesigns]);
  const tightKanban = kanbanActive && !kanbanTwoCol && width > 0 && width < 1200;
  const renderCard = useCallback((design: DesignLibraryEntryView, options: { dense?: boolean; horizontal?: boolean } = {}) =>
    <GalleryCard key={`${design.key}/${design.slug}`} theme={theme} design={design} poolName={poolNameOf(design)}
      sharing={sharingOf(design)} shareBusy={sharingKey === `${design.key}/${design.slug}`}
      dense={options.dense} tight={Boolean(options.dense && tightKanban)} horizontal={options.horizontal} compact={isNarrowPhone}
      onOpen={onOpen} onMore={onMore} onShare={onShare} onStatus={onStatus} />,
    [theme, poolNameOf, sharingOf, sharingKey, tightKanban, isNarrowPhone, onOpen, onMore, onShare, onStatus],
  );
  const renderListItem = useCallback(({ item }: { item: DesignLibraryEntryView }) =>
    renderCard(item, { horizontal: horizontalList }), [renderCard, horizontalList]);
  const renderKanbanItem = useCallback(({ item }: { item: DesignLibraryEntryView }) =>
    renderCard(item, { dense: true }), [renderCard]);
  const listContentContainerStyle = useMemo(() => ({
    paddingHorizontal: space.md,
    paddingTop: space.md,
    paddingBottom: space.xxl,
    gap: 10,
    flexGrow: 1,
  }), []);
  const laneContentContainerStyle = useMemo(() => ({
    gap: 10,
    paddingBottom: space.xl,
    flexGrow: 1,
  }), []);

  const renderStatusTab = (item: { value: DesignGalleryStatus; label: string; tone?: Tone; icon?: string }) => {
    const selected = statusFilter === item.value;
    const count = counts[item.value];
    const tone = item.tone ?? "neutral";
    const tinted = tone !== "neutral";
    const markColor = tinted ? toneColor(theme, tone, "mark") : colors.foregroundMuted;
    const textTone = tinted ? toneColor(theme, tone, "text") : colors.foreground;
    return <Pressable key={item.value} accessibilityRole="tab" accessibilityLabel={`${item.label} ${count}`} accessibilityState={{ selected }}
      aria-selected={selected} testID={`design-status-${item.value}`} onPress={() => setStatusFilter(item.value)}
      hitSlop={isNarrowPhone ? { top: 6, bottom: 6 } : { top: 4, bottom: 4 }}
      style={state => {
        const { pressed, hovered } = hoverable(state);
        return {
          flexShrink: 0,
          minHeight: isNarrowPhone ? control.compactSm : 30,
          paddingHorizontal: 10,
          flexDirection: "row",
          alignItems: "center",
          gap: 5,
          borderRadius: radius.full,
          borderWidth: hairline,
          borderColor: selected
            ? tinted ? withAlpha(markColor, dark ? 0.55 : 0.45) : colors.foregroundMuted
            : hovered ? colors.border : withAlpha(colors.border, dark ? 0.65 : 0.7),
          backgroundColor: selected
            ? tinted ? toneColor(theme, tone, "soft") : colors.surface2
            : hovered ? colors.surface1 : "transparent",
          opacity: pressed ? 0.78 : 1,
        };
      }}>
      {item.icon
        ? <Icon name={item.icon} size={iconSize.sm} color={selected ? (tinted ? markColor : colors.foreground) : colors.foregroundMuted} />
        : item.value !== "all"
          ? <StatusDot theme={theme} tone={tone} size={6} />
          : null}
      <Text style={{ ...NO_WRAP_LABEL, color: selected ? colors.foreground : colors.foregroundMuted, fontSize: fontSize.small, fontWeight: selected ? "600" : "500" }}>{item.label}</Text>
      <Text style={{
        ...NO_WRAP_LABEL,
        color: selected ? (tinted ? textTone : colors.foreground) : colors.foregroundMuted,
        fontSize: fontSize.meta,
        fontWeight: selected ? "600" : "500",
        fontVariant: ["tabular-nums"],
        opacity: !selected && count === 0 ? 0.52 : 1,
      }}>{count}</Text>
    </Pressable>;
  };

  const renderKanbanLane = (col: typeof kanbanColumns[number], innerScroll: boolean) => {
    const neutral = col.tone === "neutral";
    const toneMark = neutral ? colors.foregroundMuted : toneColor(theme, col.tone, "mark");
    const headColor = neutral ? colors.foreground : toneColor(theme, col.tone, "text");
    const laneBg = neutral
      ? (dark ? withAlpha(colors.surface1, 0.68) : colors.surface1)
      : withAlpha(toneMark, dark ? 0.075 : 0.045);
    const laneBorder = neutral
      ? withAlpha(colors.border, dark ? 0.85 : 0.85)
      : withAlpha(toneMark, dark ? 0.24 : 0.18);
    const countBg = neutral ? colors.surface2 : toneColor(theme, col.tone, "soft");
    const dashedColor = neutral ? colors.border : withAlpha(toneMark, dark ? 0.34 : 0.28);
    const emptyLane = <View style={{ minHeight: 84, alignItems: "center", justifyContent: "center", gap: 6, borderRadius: radius.md, borderWidth: 1, borderStyle: "dashed", borderColor: dashedColor, padding: space.md }}>
      <Icon name={col.id === "approved" ? "CheckCircle2" : col.id === "in_review" ? "Sparkles" : "Palette"} size={iconSize.lg} color={colors.foregroundMuted} />
      <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("designGallery.columnEmpty")}</Text>
    </View>;
    return <View key={col.id} testID={`design-column-${col.id}`} style={{
      flex: 1,
      minWidth: 0,
      minHeight: 0,
      borderRadius: radius.lg,
      borderWidth: hairline,
      borderColor: laneBorder,
      backgroundColor: laneBg,
      paddingTop: space.sm,
      paddingHorizontal: space.sm,
      ...(innerScroll ? {} : { paddingBottom: space.sm }),
    }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 7, minHeight: 34, paddingHorizontal: space.xs, marginBottom: space.sm }}>
        <DesignColumnGlyph theme={theme} id={col.id} size={iconSize.md} />
        <Text style={{ ...NO_WRAP_LABEL, color: headColor, fontSize: fontSize.small, fontWeight: "600" }}>{col.label}</Text>
        <View style={{ flexShrink: 0, minWidth: 22, paddingHorizontal: 7, paddingVertical: 1, borderRadius: radius.full, backgroundColor: countBg, alignItems: "center" }}>
          <Text style={{ ...NO_WRAP_LABEL, color: neutral ? colors.foregroundMuted : headColor, fontSize: fontSize.meta, fontWeight: "600", fontVariant: ["tabular-nums"] }}>{col.items.length}</Text>
        </View>
        <Spacer />
        {col.id === "drafting" ? <IconButton theme={theme} icon="Plus" size="sm" label={t("designGallery.createDesign")} onPress={onCreate} /> : null}
      </View>
      {innerScroll ? (
        <VirtualFlatList
          data={col.items}
          keyExtractor={designKeyExtractor}
          initialNumToRender={12}
          maxToRenderPerBatch={10}
          windowSize={5}
          style={{ flex: 1, minHeight: 0 }}
          keyboardShouldPersistTaps="handled"
          nestedScrollEnabled
          contentContainerStyle={laneContentContainerStyle}
          ListEmptyComponent={emptyLane}
          renderItem={renderKanbanItem}
        />
      ) : (
        <View style={{ gap: 10 }}>
          {col.items.length > 0 ? col.items.map(design => renderCard(design, { dense: true })) : emptyLane}
        </View>
      )}
    </View>;
  };

  if (loading && allDesigns.length === 0 && legacyReports.length === 0) return <View style={{ padding: space.md }}><Skeleton theme={theme} rows={4} /></View>;
  if (error) return <View style={{ flex: 1, justifyContent: "center" }}><EmptyState theme={theme} icon="CloudOff" tone="danger" title={t("designGallery.loadFailed", { message: error })}
    action={onRetry ? { label: t("designGallery.retry"), icon: "RefreshCw", onPress: onRetry } : undefined} /></View>;

  const statusFilterContent = <>
    {primaryStatuses.map(renderStatusTab)}
    <View style={{ width: hairline, height: 15, backgroundColor: colors.border, marginHorizontal: 3 }} />
    {secondaryStatuses.map(renderStatusTab)}
    <View style={{ width: hairline, height: 15, backgroundColor: colors.border, marginHorizontal: 3 }} />
    <Pressable testID="design-gallery-reconcile" accessibilityRole="button"
      accessibilityLabel={t("designGallery.reconcileAction")} disabled={reconciling}
      hitSlop={isNarrowPhone ? { top: 6, bottom: 6 } : { top: 4, bottom: 4 }}
      onPress={() => void handleReconcile()}
      style={state => {
        const { pressed, hovered } = hoverable(state);
        return {
          flexShrink: 0,
          minHeight: isNarrowPhone ? control.compactSm : 30,
          paddingHorizontal: 10,
          flexDirection: "row",
          alignItems: "center",
          gap: 5,
          borderRadius: radius.full,
          borderWidth: hairline,
          borderColor: hovered ? toneColor(theme, "accent", "line") : withAlpha(colors.border, dark ? 0.65 : 0.7),
          backgroundColor: hovered ? toneColor(theme, "accent", "soft") : "transparent",
          opacity: reconciling ? 0.55 : pressed ? 0.75 : 1,
        };
      }}>
      <Icon name="RefreshCw" size={iconSize.sm} color={toneColor(theme, "accent", "mark")} />
      <Text style={{ ...NO_WRAP_LABEL, color: toneColor(theme, "accent", "text"), fontSize: fontSize.small, fontWeight: "500" }}>
        {reconciling ? t("designGallery.reconcileRunning") : t("designGallery.reconcileAction")}
      </Text>
    </Pressable>
  </>;

  return <View style={{ flex: 1, minHeight: 0 }}>
    {isNarrowPhone ? (
      <ScrollView horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="handled"
        style={{ flexGrow: 0, flexShrink: 0, borderBottomWidth: hairline, borderBottomColor: withAlpha(colors.border, dark ? 0.8 : 0.75) }}
        contentContainerStyle={{ flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: space.md, paddingVertical: space.sm }}
        accessibilityRole="tablist" accessibilityLabel={t("designGallery.statusFilterLabel")}>
        {statusFilterContent}
      </ScrollView>
    ) : (
      <View
        style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6, paddingHorizontal: space.md, paddingVertical: space.sm, borderBottomWidth: hairline, borderBottomColor: withAlpha(colors.border, dark ? 0.8 : 0.75) }}
        accessibilityRole="tablist" accessibilityLabel={t("designGallery.statusFilterLabel")}>
        {statusFilterContent}
      </View>
    )}
    {kanbanActive
      ? kanbanTwoCol
        ? <ScrollView testID="design-gallery-board" style={{ flex: 1, minHeight: 0 }} keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding: space.md, gap: space.md, paddingBottom: space.xxl }}>
          <View style={{ flexDirection: "row", gap: space.md, alignItems: "flex-start" }}>
            {renderKanbanLane(kanbanColumns[0]!, false)}
            {renderKanbanLane(kanbanColumns[1]!, false)}
          </View>
          <View style={{ flexDirection: "row", gap: space.md, alignItems: "flex-start" }}>
            {renderKanbanLane(kanbanColumns[2]!, false)}
            {renderKanbanLane(kanbanColumns[3]!, false)}
          </View>
        </ScrollView>
        : <View testID="design-gallery-board" style={{ flex: 1, minHeight: 0, flexDirection: "row", gap: space.md, paddingHorizontal: space.md, paddingTop: space.md, paddingBottom: space.md }}>
          {kanbanColumns.map(col => renderKanbanLane(col, true))}
        </View>
      : allDesigns.length === 0 && legacyReports.length === 0
        ? <ScrollView style={{ flex: 1, minHeight: 0 }} keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingHorizontal: space.md, paddingTop: space.md, paddingBottom: space.xxl, flexGrow: 1 }}>
            <View style={{ flex: 1, justifyContent: "center" }}><EmptyState theme={theme} icon="Palette" tone="accent" title={t("designGallery.emptyTitle")}
              message={t("designGallery.emptyMessage")} action={{ label: t("designGallery.emptyCreate"), icon: "Plus", onPress: onCreate }} /></View>
          </ScrollView>
        : statusFilter === "report"
          ? <ScrollView style={{ flex: 1, minHeight: 0 }} keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingHorizontal: space.md, paddingTop: space.md, paddingBottom: space.xxl, flexGrow: 1 }}>
            {reportEmpty
              ? <View style={{ flex: 1, justifyContent: "center" }}><EmptyState theme={theme} icon="FileText" tone="accent"
                  title={needle ? t("designGallery.noMatches", { query: searchText.trim() }) : t("designGallery.reportEmptyTitle")}
                  message={needle ? t("designGallery.noMatchesHint") : t("designGallery.reportEmptyMessage")}
                  action={{ label: t("designGallery.clearFilters"), onPress: clearAll }} /></View>
              : <View testID="design-gallery-reports" style={{ width: "100%", gap: 10 }}>
              {visibleAttachedReports.map(report => {
                const kind = reportKindMeta(report.kind);
                const reportTime = relativeTime(report.updatedAt ?? report.createdAt ?? "");
                const reportTitle = sanitizeDisplayTitle(report.title) ?? t("designGallery.statusReport");
                const reportDesignTitle = sanitizeDesignLabel(
                  { title: report.designTitle, slug: report.designSlug, key: report.designKey },
                  t("designs.cardUntitled"),
                );
                return <Pressable key={`${report.designKey}/${report.designSlug}/${report.id}`} testID={`design-report-${report.designKey}-${report.id}`}
                  accessibilityRole="button" accessibilityLabel={t("designGallery.openReport", { title: reportTitle })} onPress={() => openAttachedReport(report)}
                  style={state => {
                    const { pressed, hovered } = hoverable(state);
                    return [{
                      width: "100%", flexDirection: "row", alignItems: "center", gap: space.md, paddingHorizontal: space.md + 2, paddingVertical: space.md,
                      borderRadius: radius.lg, borderWidth: hairline,
                      borderColor: hovered ? withAlpha(colors.foreground, dark ? 0.2 : 0.16) : colors.border,
                      backgroundColor: pressed ? colors.surface2 : hovered ? (dark ? colors.surface2 : colors.surface0) : (dark ? colors.surface1 : colors.surface0),
                    }, cardElevation(theme, Boolean(hovered))];
                  }}>
                  <View style={{ width: 34, height: 34, flexShrink: 0, borderRadius: radius.md, backgroundColor: toneColor(theme, kind.tone, "soft"), alignItems: "center", justifyContent: "center" }}>
                    <Icon name="FileText" size={iconSize.lg} color={kind.tone === "neutral" ? colors.foregroundMuted : toneColor(theme, kind.tone, "mark")} />
                  </View>
                  <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 7, minWidth: 0 }}>
                      <Text numberOfLines={1} style={{ flex: 1, flexShrink: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>{reportTitle}</Text>
                      <View style={{ flexShrink: 0, paddingHorizontal: 7, paddingVertical: 1, borderRadius: radius.full, backgroundColor: toneColor(theme, kind.tone, "soft") }}>
                        <Text style={{ ...NO_WRAP_LABEL, color: kind.tone === "neutral" ? colors.foregroundMuted : toneColor(theme, kind.tone, "text"), fontSize: fontSize.meta, fontWeight: "600" }}>{kind.label}</Text>
                      </View>
                    </View>
                    <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>
                      {t("designGallery.reportFrom", { title: reportDesignTitle })}{reportTime ? ` · ${reportTime}` : ""}
                    </Text>
                  </View>
                  <Icon name="ChevronRight" size={iconSize.lg} color={colors.foregroundMuted} />
                </Pressable>;
              })}
              {visibleReportDesigns.map(design => renderCard(design, { horizontal: horizontalList }))}
              {visibleLegacyReports.map(design => renderCard(design, { horizontal: horizontalList }))}
            </View>}
          </ScrollView>
          : visibleDesigns.length === 0
            ? <ScrollView style={{ flex: 1, minHeight: 0 }} keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingHorizontal: space.md, paddingTop: space.md, paddingBottom: space.xxl, flexGrow: 1 }}>
                <View style={{ flex: 1, justifyContent: "center" }}><EmptyState theme={theme} icon="Search" tone="violet"
                  title={needle ? t("designGallery.noMatches", { query: searchText.trim() }) : t("designGallery.noFilterMatches")}
                  message={t("designGallery.noMatchesHint")} action={{ label: t("designGallery.clearFilters"), onPress: clearAll }} /></View>
              </ScrollView>
            : <VirtualFlatList
                data={visibleDesigns}
                keyExtractor={designKeyExtractor}
                initialNumToRender={12}
                maxToRenderPerBatch={12}
                windowSize={5}
                style={{ flex: 1, minHeight: 0 }}
                keyboardShouldPersistTaps="handled"
                contentContainerStyle={listContentContainerStyle}
                renderItem={renderListItem}
              />}
  </View>;
}
