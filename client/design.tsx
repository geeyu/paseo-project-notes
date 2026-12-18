import { t } from "../shared/text";
import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/react-native";
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { Pressable, Text, View } from "react-native";
import { designStatusRpc, type DesignStatus } from "../shared/launch";
import { fontSize, hairline, radius, space, toneColor } from "./kit";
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

/**
 * A note's design on its card and in its detail: the design repository's branch and the short commit its designs were
 * last saved at. Pressing it opens the design canvas; nothing shows for a note without a design.
 */
export function DesignLine({ theme, status, archived = false, onOpen }: { theme: PluginTheme; status?: DesignStatus | null; archived?: boolean; onOpen?: () => void }) {
  if (!status) return null;
  const { colors } = theme;
  const label = t("designs.line", { branch: status.branch ?? t("designs.unknownBranch"), commit: status.commit ? status.commit.slice(0, 7) : t("designs.unknownCommit") });
  const body = <>
    <Icon name="Palette" size={12} color={colors.foregroundMuted} />
    <Text numberOfLines={1} style={{ flexShrink: 1, minWidth: 0, color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 16 }}>{label}</Text>
    {archived ? <Text testID="design-archived" numberOfLines={1} style={{ flexShrink: 0, color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 16, opacity: 0.85 }}>{t("designs.archived")}</Text> : null}
    {onOpen ? <Icon name="ArrowUpRight" size={11} color={colors.foregroundMuted} /> : null}
  </>;
  const frame = { flexDirection: "row" as const, alignItems: "center" as const, gap: 5, alignSelf: "flex-start" as const, maxWidth: "100%" as const, minHeight: 24,
    paddingHorizontal: 8, paddingVertical: 2, borderRadius: radius.full, borderWidth: hairline, borderColor: toneColor(theme, "info", "line"), backgroundColor: toneColor(theme, "info", "soft") };
  const content = <>
    <Icon name="Palette" size={12} color={toneColor(theme, "info", "mark")} />
    <Text numberOfLines={1} style={{ flexShrink: 1, minWidth: 0, color: toneColor(theme, "info", "text"), fontSize: fontSize.meta, fontWeight: "500", lineHeight: 16 }}>{label}</Text>
    {archived ? <Text testID="design-archived" numberOfLines={1} style={{ flexShrink: 0, color: theme.colors.foregroundMuted, fontSize: fontSize.meta, opacity: 0.85 }}>{t("designs.archived")}</Text> : null}
    {onOpen ? <Icon name="ArrowUpRight" size={11} color={toneColor(theme, "info", "mark")} /> : null}
  </>;
  if (!onOpen) return <View style={frame}>{content}</View>;
  return <Pressable accessibilityRole="button" accessibilityLabel={t("designs.open", { detail: label })} hitSlop={{ top: 6, bottom: 6 }}
    onPress={event => { event?.stopPropagation?.(); onOpen(); }} style={({ pressed }) => [frame, pressed ? { opacity: 0.7 } : null]}>{content}</Pressable>;
}
