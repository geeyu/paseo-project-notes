import { t } from "../shared/text";
import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useMemo, useRef } from "react";
import { Pressable, Text, View } from "react-native";
import { normalizeCoreDesignState } from "../shared/canvas/design";
import { designStatusRpc, type DesignStatus } from "../shared/launch";
import { sanitizeDesignLabel, sanitizeDisplayTitle } from "../shared/display-labels";
import { NO_WRAP_LABEL, cardElevation, clampedPillLabel, fontSize, hairline, hoverable, iconSize, radius, space, toneColor, type Tone } from "./kit";
import { isWeb } from "./platform/capabilities";
import { queryKeys } from "./queries/keys";
import { useForeground } from "./use-foreground";

/** The list never asks for more than this at once; a note outside it keeps its line until the next list shows it. */
export const DESIGN_BATCH = 50;

const NO_DESIGNS: Readonly<Record<string, DesignStatus | null>> = {};

/** Every visible note's design, read together; preserves cached statuses across filter switches to prevent badge flicker. */
export function useDesignStatus(hostId: string | undefined, itemIds: readonly string[]): Readonly<Record<string, DesignStatus | null>> {
  const resolvedHostId = hostId || "default";
  const load = useRpc(designStatusRpc), foreground = useForeground();
  const ids = useMemo(() => [...new Set(itemIds)].slice(0, 100).sort(), [itemIds]);
  const idsKey = useMemo(() => ids.join(","), [ids]);
  const queryKey = useMemo(() => queryKeys.designStatus(resolvedHostId, idsKey), [resolvedHostId, idsKey]);
  const query = useQuery({
    queryKey,
    enabled: foreground && ids.length > 0,
    retry: false,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
    placeholderData: keepPreviousData,
    queryFn: () => load({ itemIds: ids }),
  });
  const cacheRef = useRef<{ hostId: string; map: Record<string, DesignStatus | null> }>({
    hostId: resolvedHostId,
    map: {},
  });
  if (cacheRef.current.hostId !== resolvedHostId) {
    cacheRef.current = { hostId: resolvedHostId, map: {} };
  }
  return useMemo(() => {
    const incoming = query.data;
    const prev = cacheRef.current.map;
    if (!incoming) {
      return Object.keys(prev).length > 0 ? prev : NO_DESIGNS;
    }
    let changed = false;
    let next: Record<string, DesignStatus | null> | null = null;
    for (const [id, status] of Object.entries(incoming)) {
      if (!(id in prev) || prev[id] !== status) {
        if (!changed) {
          changed = true;
          next = { ...prev };
        }
        next![id] = status;
      }
    }
    if (changed && next) {
      cacheRef.current.map = next;
      return next;
    }
    return Object.keys(prev).length > 0 ? prev : NO_DESIGNS;
  }, [query.data, resolvedHostId]);
}

export interface DesignBadge {
  label: string;
  tone: Tone;
}

export type DesignCardStatus = Omit<DesignStatus, "branch" | "commit" | "updatedAt" | "lifecycleState"> & {
  branch?: string | null;
  commit?: string | null;
  updatedAt?: string | null;
  lifecycleState?: string | null;
  artboardCount?: number;
};

/**
 * One signal for a design's business state, converged onto the 3 canonical states:
 * in_review (with optional open decision count) → approved → drafting.
 * Legacy 6-state values (`revising` / `implementing` / `delivered`) and `needsDevSync` map compatibly.
 * Legacy designs without a workflow fall back to null so callers show branch/commit.
 */
export function designStatusBadge(
  status?: Partial<Pick<DesignCardStatus, "lifecycleState" | "openDecisions" | "activeBaseline" | "workingVersion" | "branch" | "commit" | "updatedAt" | "needsDevSync">> | null,
): DesignBadge | null {
  if (!status?.lifecycleState) return null;
  const coreState = normalizeCoreDesignState(status.lifecycleState);
  if (coreState === "in_review") {
    const count = status.openDecisions ?? 0;
    return { label: count > 0 ? t("designs.pillInReviewDecisions", { count }) : t("designs.pillInReview"), tone: "warning" };
  }
  if (coreState === "approved") {
    return {
      label: t("designs.pillApproved", { version: status.activeBaseline ?? status.workingVersion ?? "" }).trim(),
      tone: "success",
    };
  }
  return { label: t("designs.pillDrafting"), tone: "neutral" };
}

/** The legacy branch · commit label for a design without workflow state. */
export function designLegacyLabel(status: Pick<DesignCardStatus, "branch" | "commit">): string {
  return t("designs.line", { branch: status.branch ?? t("designs.unknownBranch"), commit: status.commit ? status.commit.slice(0, 7) : t("designs.unknownCommit") });
}

/** Every design a note owns, newest first; a single legacy status is its own one-element list. */
export function designStatusList(status?: DesignStatus | null): DesignStatus[] {
  if (!status) return [];
  if (!status.designs?.length) return [status];
  return status.designs.map(detail => {
    const entryKey = (detail as { key?: string | null }).key ?? status.key;
    return {
      branch: status.branch,
      commit: status.commit,
      updatedAt: status.updatedAt,
      ...detail,
      ...(entryKey !== undefined ? { key: entryKey } : {}),
    };
  });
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
  const frame = { flexDirection: "row" as const, alignItems: "center" as const, gap: 5, alignSelf: "flex-start" as const, flexShrink: 0, maxWidth: "100%" as const, minHeight: 24,
    paddingHorizontal: 8, borderRadius: radius.full, borderWidth: hairline, ...pillStyle(theme, tone) };
  const content = <>
    <Icon name="Palette" size={iconSize.sm} color={color} />
    {badge
      ? <Text style={{ ...NO_WRAP_LABEL, color, fontSize: fontSize.meta, fontWeight: "500", lineHeight: 16 }}>{label}</Text>
      : <Text numberOfLines={isWeb() ? undefined : 1} style={{ ...clampedPillLabel(220), color, fontSize: fontSize.meta, fontWeight: "500", lineHeight: 16 }}>{label}</Text>}
    {archived ? <Text testID="design-archived" style={{ ...NO_WRAP_LABEL, color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 16, opacity: 0.85 }}>{t("designs.archived")}</Text> : null}
    {onOpen ? <Icon name="ArrowUpRight" size={iconSize.sm} color={color} /> : null}
  </>;
  if (!onOpen) return <View style={frame}>{content}</View>;
  return <Pressable accessibilityRole="button" accessibilityLabel={t("designs.open", { detail: label })} hitSlop={{ top: 6, bottom: 6 }}
    onPress={event => { event?.stopPropagation?.(); onOpen(); }} style={state => [frame, hoverable(state).pressed ? { opacity: 0.7 } : null]}>{content}</Pressable>;
}

/** A task's design as one compact, whole-card clickable row shared across NoteDetail and TaskDialog. */
export function DesignListCard({ theme, status, compact = false, openLabel, onOpen, onOpenReport }: {
  theme: PluginTheme;
  status?: DesignCardStatus | null;
  compact?: boolean;
  openLabel?: (title: string) => string;
  onOpen?: (slug?: string | null, designKey?: string | null) => void;
  onOpenReport?: (reportId: string, slug?: string | null, designKey?: string | null) => void;
}) {
  const { colors } = theme;
  if (!status) return null;
  const slug = status.slug ?? null;
  const designKey = status.key ?? null;
  const hasLegacyRef = Boolean(status.branch || status.commit);
  const badge = designStatusBadge(status) ?? (hasLegacyRef ? { label: designLegacyLabel(status), tone: "info" as Tone } : null);
  const title = sanitizeDesignLabel({ title: status.title, slug: status.slug, key: status.key }, t("designs.cardUntitled"));
  const stageArtboards = (status.stageArtboards ?? []).reduce((sum, stage) => sum + stage.artboards.length, 0);
  const artboards = stageArtboards > 0 ? stageArtboards : (status.artboardCount ?? 0);
  const versionText = status.activeBaseline
    ? t("designs.cardActiveBaseline", { version: status.activeBaseline })
    : status.workingVersion ? t("designs.cardWorkingVersion", { version: status.workingVersion }) : null;
  const stats = [
    artboards > 0 ? t("designs.cardArtboards", { count: artboards }) : null,
    versionText,
    (status.openDecisions ?? 0) > 0 ? t("designs.cardDecisions", { count: status.openDecisions ?? 0 }) : null,
    (status.openComments ?? 0) > 0 ? t("designs.cardComments", { count: status.openComments ?? 0 }) : null,
  ].filter((text): text is string => text !== null);
  const color = badge ? pillColor(theme, badge.tone) : colors.foregroundMuted;
  return <View style={[{ borderRadius: radius.md, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface1, overflow: "hidden" }, cardElevation(theme)]}>
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={openLabel ? openLabel(title) : t("designs.open", { detail: title })}
      disabled={!onOpen}
      hitSlop={compact ? { top: 4, bottom: 4 } : undefined}
      onPress={() => onOpen?.(slug, designKey)}
      style={state => {
        const { pressed, hovered } = hoverable(state);
        return { width: "100%", gap: space.xs + 2, padding: space.md, minHeight: compact ? 48 : 44, backgroundColor: pressed || hovered ? colors.surface2 : "transparent" };
      }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
        <Icon name="Palette" size={iconSize.lg} color={toneColor(theme, "accent", "mark")} />
        <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>{title}</Text>
        {onOpen ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 3, flexShrink: 0 }}>
            <Text style={{ ...NO_WRAP_LABEL, color: toneColor(theme, "accent", "text"), fontSize: fontSize.meta, fontWeight: "500" }}>{t("designs.viewCanvas")}</Text>
            <Icon name="ArrowUpRight" size={iconSize.sm} color={toneColor(theme, "accent", "mark")} />
          </View>
        ) : (
          <Icon name="ChevronRight" size={iconSize.md} color={colors.foregroundMuted} />
        )}
      </View>
      {badge || stats.length > 0 ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs + 2 }}>
          {badge ? (
            <View style={{ flexShrink: 0, minHeight: 24, justifyContent: "center", paddingHorizontal: 8, borderRadius: radius.full, borderWidth: hairline, ...pillStyle(theme, badge.tone) }}>
              <Text style={{ ...NO_WRAP_LABEL, color, fontSize: fontSize.meta, fontWeight: "600", lineHeight: 16 }}>{badge.label}</Text>
            </View>
          ) : null}
          {stats.length ? <Text numberOfLines={1} style={{ flexShrink: 1, minWidth: 0, color: colors.foregroundMuted, fontSize: fontSize.meta }}>{stats.join(t("ui.metaSeparator"))}</Text> : null}
        </View>
      ) : null}
    </Pressable>
    {status.reports?.length ? <View style={{ borderTopWidth: hairline, borderTopColor: colors.border }}>
      {status.reports.map(report => {
        const reportTitle = sanitizeDisplayTitle(report.title) ?? t("designGallery.statusReport");
        return <Pressable key={report.id} accessibilityRole="button" accessibilityLabel={t("designs.openReport", { title: reportTitle })}
          onPress={() => onOpenReport?.(report.id, slug, designKey)}
          style={state => {
            const { pressed, hovered } = hoverable(state);
            return { width: "100%", flexDirection: "row", alignItems: "center", gap: space.xs + 2, paddingHorizontal: space.md, paddingVertical: space.xs + 2, backgroundColor: pressed || hovered ? colors.surface2 : "transparent" };
          }}>
          <Icon name="FileText" size={iconSize.sm} color={toneColor(theme, "accent", "mark")} />
          <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.meta }}>{reportTitle}</Text>
          <Icon name="ChevronRight" size={iconSize.sm} color={colors.foregroundMuted} />
        </Pressable>;
      })}
    </View> : null}
  </View>;
}
