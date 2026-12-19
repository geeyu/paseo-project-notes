import { t } from "../shared/text";
import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/react-native";
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { Pressable, Text, View } from "react-native";
import { designStatusRpc, type DesignStatus } from "../shared/launch";
import { fontSize, hairline, radius, space, toneColor, type Tone } from "./kit";
import { useForeground } from "./visibility";

/** The list never asks for more than this at once; a note outside it keeps its line until the next list shows it. */
export const DESIGN_BATCH = 50;

const NO_DESIGNS: Readonly<Record<string, DesignStatus | null>> = {};

/** Every visible note's design, read together; silent when a read fails, so the board shows no line rather than an error. */
export function useDesignStatus(hostId: string, itemIds: readonly string[]): Readonly<Record<string, DesignStatus | null>> {
  const load = useRpc(designStatusRpc), foreground = useForeground();
  const ids = useMemo(() => [...new Set(itemIds)].slice(0, 100).sort(), [itemIds]);
  const queryKey = useMemo(() => ["project-notes", "design", hostId, ids.join(",")], [hostId, ids]);
  const query = useQuery({
    queryKey, enabled: foreground && ids.length > 0, retry: false, staleTime: 60_000, refetchOnWindowFocus: false,
    queryFn: () => load({ itemIds: ids }),
  });
  return query.data ?? NO_DESIGNS;
}

export interface DesignBadge {
  label: string;
  tone: Tone;
}

/**
 * One signal for a design's business state, ordered by what needs attention:
 * needs dev sync → in review (with open decisions) → revising → approved → drafting.
 * Legacy designs without a workflow fall back to null so callers show branch/commit.
 */
export function designStatusBadge(status?: DesignStatus | null): DesignBadge | null {
  if (!status?.lifecycleState) return null;
  if (status.lifecycleState === "approved" && status.needsDevSync) {
    return { label: t("designs.pillNeedsSync", { version: status.activeBaseline ?? status.workingVersion ?? "" }), tone: "info" };
  }
  if (status.lifecycleState === "in_review") {
    const count = status.openDecisions ?? 0;
    return { label: count > 0 ? t("designs.pillInReviewDecisions", { count }) : t("designs.pillInReview"), tone: "warning" };
  }
  if (status.lifecycleState === "revising") {
    return { label: t("designs.pillRevising", { version: status.workingVersion ?? "" }), tone: "info" };
  }
  if (status.lifecycleState === "approved") {
    return { label: t("designs.pillApproved", { version: status.activeBaseline ?? status.workingVersion ?? "" }), tone: "success" };
  }
  return { label: t("designs.pillDrafting"), tone: "neutral" };
}

/** The legacy branch · commit label for a design without workflow state. */
export function designLegacyLabel(status: DesignStatus): string {
  return t("designs.line", { branch: status.branch ?? t("designs.unknownBranch"), commit: status.commit ? status.commit.slice(0, 7) : t("designs.unknownCommit") });
}

function pillStyle(theme: PluginTheme, tone: Tone) {
  return tone === "neutral"
    ? { borderColor: theme.colors.border, backgroundColor: theme.colors.surface2 }
    : { borderColor: toneColor(theme, tone, "line"), backgroundColor: toneColor(theme, tone, "soft") };
}

function pillColor(theme: PluginTheme, tone: Tone) {
  return tone === "neutral" ? theme.colors.foregroundMuted : toneColor(theme, tone, "mark");
}

/** A note's design on a board card: the business state when the design has a workflow, else branch · commit. */
export function DesignLine({ theme, status, archived = false, onOpen }: { theme: PluginTheme; status?: DesignStatus | null; archived?: boolean; onOpen?: () => void }) {
  if (!status) return null;
  const { colors } = theme;
  const badge = designStatusBadge(status);
  const label = badge?.label ?? designLegacyLabel(status);
  const tone = badge?.tone ?? "info";
  const color = pillColor(theme, tone);
  const frame = { flexDirection: "row" as const, alignItems: "center" as const, gap: 5, alignSelf: "flex-start" as const, maxWidth: "100%" as const, minHeight: 24,
    paddingHorizontal: 8, paddingVertical: 2, borderRadius: radius.full, borderWidth: hairline, ...pillStyle(theme, tone) };
  const content = <>
    <Icon name="Palette" size={12} color={color} />
    <Text numberOfLines={1} style={{ flexShrink: 1, minWidth: 0, color, fontSize: fontSize.meta, fontWeight: "500", lineHeight: 16 }}>{label}</Text>
    {archived ? <Text testID="design-archived" numberOfLines={1} style={{ flexShrink: 0, color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 16, opacity: 0.85 }}>{t("designs.archived")}</Text> : null}
    {onOpen ? <Icon name="ArrowUpRight" size={11} color={color} /> : null}
  </>;
  if (!onOpen) return <View style={frame}>{content}</View>;
  return <Pressable accessibilityRole="button" accessibilityLabel={t("designs.open", { detail: label })} hitSlop={{ top: 6, bottom: 6 }}
    onPress={event => { event?.stopPropagation?.(); onOpen(); }} style={({ pressed }) => [frame, pressed ? { opacity: 0.7 } : null]}>{content}</Pressable>;
}

export function DesignStatusCard({ theme, status, onOpen, onOpenArtboard, onOpenReport, onCreate, createBusy = false }: {
  theme: PluginTheme;
  status?: DesignStatus | null;
  onOpen?: () => void;
  onOpenArtboard?: (artboardId: string) => void;
  onOpenReport?: (reportId: string) => void;
  onCreate?: () => void;
  createBusy?: boolean;
}) {
  const { colors } = theme;
  if (!status) {
    if (!onCreate) return null;
    return <Pressable accessibilityRole="button" accessibilityLabel={t("designs.createDesign")} disabled={createBusy} onPress={onCreate}
      style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", justifyContent: "center", gap: space.xs + 2, minHeight: 44, paddingHorizontal: space.md,
        borderRadius: radius.md, borderWidth: hairline, borderColor: colors.border, backgroundColor: pressed ? colors.surface2 : colors.surface1, opacity: createBusy ? 0.6 : 1 })}>
      <Icon name="Plus" size={14} color={colors.accent} />
      <Text style={{ color: colors.accent, fontSize: fontSize.small, fontWeight: "600" }}>{createBusy ? t("designs.creatingDesign") : t("designs.createDesign")}</Text>
    </Pressable>;
  }
  const badge = designStatusBadge(status) ?? { label: designLegacyLabel(status), tone: "info" as Tone };
  const title = status.title ?? t("designs.cardUntitled");
  const working = status.activeBaseline && status.workingVersion && status.workingVersion !== status.activeBaseline
    ? ` · ${t("designs.cardWorkingVersion", { version: status.workingVersion })}`
    : "";
  const meta = status.activeBaseline
    ? `${t("designs.cardActiveBaseline", { version: status.activeBaseline })}${working}`
    : status.workingVersion
      ? t("designs.cardWorkingVersion", { version: status.workingVersion })
      : null;
  const stats = [
    (status.openDecisions ?? 0) > 0 ? t("designs.cardDecisions", { count: status.openDecisions ?? 0 }) : null,
    (status.openComments ?? 0) > 0 ? t("designs.cardComments", { count: status.openComments ?? 0 }) : null,
    (status.reportCount ?? 0) > 0 ? t("designs.cardReports", { count: status.reportCount ?? 0 }) : null,
  ].filter((text): text is string => text !== null);
  const color = pillColor(theme, badge.tone);
  const card = { gap: space.xs + 2, padding: space.md, borderRadius: radius.md, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface1 };
  const subPill = { flexDirection: "row" as const, alignItems: "center" as const, gap: 4, maxWidth: "100%" as const, minHeight: 28, paddingHorizontal: 8, paddingVertical: 2,
    borderRadius: radius.full, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface0 };
  return <View style={card}>
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
      <Icon name="Palette" size={15} color={colors.accent} />
      <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>{title}</Text>
      <View style={{ flexShrink: 0, paddingHorizontal: 7, paddingVertical: 2, borderRadius: radius.full, borderWidth: hairline, ...pillStyle(theme, badge.tone) }}>
        <Text numberOfLines={1} style={{ color, fontSize: fontSize.meta, fontWeight: "600" }}>{badge.label}</Text>
      </View>
    </View>
    {status.stageArtboards?.length ? <View style={{ gap: 6 }}>
      {status.stageArtboards.map(stage => <View key={stage.stageId} style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>{stage.stageTitle}</Text>
        {stage.artboards.map(artboard => <Pressable key={artboard.id} accessibilityRole="button"
          accessibilityLabel={t("designs.openArtboard", { title: artboard.title })}
          onPress={() => onOpenArtboard?.(artboard.id)}
          style={({ pressed }) => [subPill, { backgroundColor: pressed ? colors.surface2 : colors.surface0 }]}>
          <Text numberOfLines={1} style={{ flexShrink: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.meta }}>{artboard.title}</Text>
          {artboard.changed ? <Text style={{ color: colors.accent, fontSize: fontSize.meta, fontWeight: "700" }}>·</Text> : null}
        </Pressable>)}
      </View>)}
    </View> : null}
    {status.reports?.length ? <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
      {status.reports.map(report => <Pressable key={report.id} accessibilityRole="button"
        accessibilityLabel={t("designs.openReport", { title: report.title })}
        onPress={() => onOpenReport?.(report.id)}
        style={({ pressed }) => [subPill, { backgroundColor: pressed ? colors.surface2 : colors.surface0 }]}>
        <Icon name="FileText" size={12} color={colors.accent} />
        <Text numberOfLines={1} style={{ flexShrink: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.meta }}>{report.title}</Text>
      </Pressable>)}
    </View> : null}
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        {meta ? <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{meta}</Text> : null}
        {stats.length ? <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
          {stats.map(text => <Text key={text} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{text}</Text>)}
        </View> : null}
      </View>
      {onOpen ? <Pressable accessibilityRole="button" accessibilityLabel={t("designs.cardOverview")} onPress={onOpen}
        style={({ pressed }) => ({ flexShrink: 0, flexDirection: "row", alignItems: "center", gap: 2, minHeight: 32, paddingHorizontal: 8, borderRadius: radius.md, borderWidth: hairline,
          borderColor: colors.border, backgroundColor: pressed ? colors.surface2 : colors.surface0 })}>
        <Text numberOfLines={1} style={{ color: colors.accent, fontSize: fontSize.meta, fontWeight: "600" }}>{t("designs.cardOverview")}</Text>
        <Icon name="ChevronRight" size={13} color={colors.accent} />
      </Pressable> : null}
    </View>
  </View>;
}
