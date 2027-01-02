import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  entityBacklinksRpc,
  entityTimelineRpc,
  type EntityNode,
} from "../../shared/entity-graph";
import { t } from "../../shared/text";
import {
  Banner,
  Button,
  NO_WRAP_LABEL,
  Segmented,
  Skeleton,
  fontSize,
  hairline,
  iconSize,
  radius,
  space,
  toneColor,
} from "../kit";
import { queryKeys } from "../queries/keys";
import { ENTITY_KIND_META } from "./global-entity-search-modal";

export interface EntityBacklinksPanelProps {
  theme: PluginTheme;
  hostId: string;
  uid: string;
  compact: boolean;
  onOpenNode?: (node: EntityNode) => void;
  onOpenGraph?: (uid: string) => void;
}

/**
 * Compact, lazy-mounted Bidirectional Backlinks & Unified Node Activity Timeline panel
 * embedded inside Task Detail and Design Overview surfaces.
 */
export function EntityBacklinksPanel({
  theme,
  hostId,
  uid,
  compact,
  onOpenNode,
  onOpenGraph,
}: EntityBacklinksPanelProps) {
  const { colors } = theme;
  const [tab, setTab] = useState<"backlinks" | "timeline">("backlinks");
  const fetchBacklinks = useRpc(entityBacklinksRpc);
  const fetchTimeline = useRpc(entityTimelineRpc);

  const backlinksQuery = useQuery({
    queryKey: queryKeys.entityBacklinks(hostId, uid),
    queryFn: () => fetchBacklinks({ uid }),
    enabled: Boolean(uid),
    staleTime: 20_000,
    retry: false,
    refetchOnWindowFocus: false,
  });

  const timelineQuery = useQuery({
    queryKey: queryKeys.entityTimeline(hostId, uid),
    queryFn: () => fetchTimeline({ uid, limit: 30 }),
    enabled: Boolean(uid) && tab === "timeline",
    staleTime: 20_000,
    retry: false,
    refetchOnWindowFocus: false,
  });

  const incoming = backlinksQuery.data?.incoming ?? [];
  const outgoing = backlinksQuery.data?.outgoing ?? [];
  const totalBacklinks = backlinksQuery.data?.counts.total ?? 0;
  const timelineItems = timelineQuery.data?.items ?? [];

  const renderNodeRow = (entry: { edge: { id: string; relation: string }; node: EntityNode }) => {
    const meta = ENTITY_KIND_META[entry.node.kind];
    return (
      <Pressable
        key={entry.edge.id}
        testID={`backlink-row-${entry.node.uid}`}
        accessibilityRole="button"
        accessibilityLabel={entry.node.title}
        onPress={() => onOpenNode?.(entry.node)}
        style={({ pressed }) => ({
          flexDirection: "row",
          alignItems: "center",
          gap: space.sm,
          minHeight: compact ? 44 : 36,
          paddingHorizontal: space.sm,
          paddingVertical: space.xs,
          borderRadius: radius.md,
          borderWidth: hairline,
          borderColor: colors.border,
          backgroundColor: pressed ? colors.surface2 : colors.surface0,
        })}
      >
        <Icon name={meta.icon} size={iconSize.sm} color={toneColor(theme, meta.tone, "mark")} />
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "500" }}>
            {entry.node.title}
          </Text>
          <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>
            {[t(meta.labelKey), entry.edge.relation, entry.node.status].join(" · ")}
          </Text>
        </View>
        {onOpenNode ? <Icon name="ChevronRight" size={iconSize.sm} color={colors.foregroundMuted} /> : null}
      </Pressable>
    );
  };

  return (
    <View
      testID="entity-backlinks-panel"
      style={{
        borderRadius: radius.lg,
        borderWidth: hairline,
        borderColor: colors.border,
        backgroundColor: colors.surface1,
        padding: space.md,
        gap: space.sm,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: space.xs }}>
        <Segmented
          theme={theme}
          size="sm"
          compact={compact}
          value={tab}
          accessibilityLabel={t("entityGraph.backlinksTitle")}
          options={[
            { value: "backlinks", label: t("entityGraph.backlinksTitle"), icon: "Link2", count: totalBacklinks },
            { value: "timeline", label: t("entityGraph.timelineTitle"), icon: "Activity" },
          ]}
          onChange={setTab}
        />
        {onOpenGraph ? (
          <Button
            theme={theme}
            size="sm"
            compact={compact}
            variant="secondary"
            icon="Network"
            label={t("entityGraph.openInGraph")}
            testID="entity-backlinks-open-graph"
            onPress={() => onOpenGraph(uid)}
          />
        ) : null}
      </View>

      {tab === "backlinks" ? (
        backlinksQuery.isError ? (
          <Banner
            theme={theme}
            tone="danger"
            message={backlinksQuery.error instanceof Error ? backlinksQuery.error.message : t("board.operationFailed")}
          />
        ) : backlinksQuery.isPending ? (
          <Skeleton theme={theme} rows={2} />
        ) : incoming.length === 0 && outgoing.length === 0 ? (
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("entityGraph.backlinksEmpty")}</Text>
        ) : (
          <View style={{ gap: space.sm }}>
            {incoming.length > 0 ? (
              <View style={{ gap: space.xs }}>
                <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>
                  {t("entityGraph.backlinksIncoming", { count: incoming.length })}
                </Text>
                {incoming.map(renderNodeRow)}
              </View>
            ) : null}
            {outgoing.length > 0 ? (
              <View style={{ gap: space.xs }}>
                <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>
                  {t("entityGraph.backlinksOutgoing", { count: outgoing.length })}
                </Text>
                {outgoing.map(renderNodeRow)}
              </View>
            ) : null}
          </View>
        )
      ) : timelineQuery.isError ? (
        <Banner
          theme={theme}
          tone="danger"
          message={timelineQuery.error instanceof Error ? timelineQuery.error.message : t("board.operationFailed")}
        />
      ) : timelineQuery.isPending ? (
        <Skeleton theme={theme} rows={3} />
      ) : timelineItems.length === 0 ? (
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("entityGraph.timelineEmpty")}</Text>
      ) : (
        <View style={{ gap: space.xs }}>
          {timelineItems.map(ev => (
            <View
              key={ev.id}
              testID={`timeline-ev-${ev.id}`}
              style={{
                paddingHorizontal: space.sm,
                paddingVertical: space.xs + 2,
                borderRadius: radius.md,
                borderWidth: hairline,
                borderColor: colors.border,
                backgroundColor: colors.surface0,
                gap: 2,
              }}
            >
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.xs }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 5, flex: 1, minWidth: 0 }}>
                  <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "600", flex: 1, minWidth: 0 }}>
                    {ev.title}
                  </Text>
                  {ev.locked ? (
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 2, paddingHorizontal: 5, paddingVertical: 1, borderRadius: radius.full, backgroundColor: toneColor(theme, "warning", "soft") }}>
                      <Icon name="Lock" size={10} color={toneColor(theme, "warning", "mark")} />
                      <Text style={{ ...NO_WRAP_LABEL, color: toneColor(theme, "warning", "text"), fontSize: 10, fontWeight: "600" }}>
                        {t("entityGraph.lockedBadge")}
                      </Text>
                    </View>
                  ) : null}
                </View>
                <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>
                  {ev.timestamp.slice(5, 16).replace("T", " ")}
                </Text>
              </View>
              {ev.detail ? (
                <Text numberOfLines={2} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>
                  {ev.detail}
                </Text>
              ) : null}
              <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>
                {[ev.actor, ev.eventType, ev.branch, ev.commit?.slice(0, 7)].filter(Boolean).join(" · ")}
              </Text>
            </View>
          ))}
        </View>
      )}
    </View>
  );
}
