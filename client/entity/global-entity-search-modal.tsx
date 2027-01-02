import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View, type TextInput as NativeTextInput } from "react-native";
import {
  ENTITY_NODE_KINDS,
  entitySearchRpc,
  type EntityNode,
  type EntityNodeKind,
} from "../../shared/entity-graph";
import { t, type MessageId } from "../../shared/text";
import { OverlayModalShell } from "../design-modal-shell";
import {
  Banner,
  Chip,
  NO_WRAP_LABEL,
  Skeleton,
  control,
  fontSize,
  hairline,
  hoverable,
  iconSize,
  radius,
  space,
  toneColor,
  type Tone,
} from "../kit";
import { KEY_SCOPE_PRIORITY, useKeyScope } from "../platform/key-scope";
import { queryKeys } from "../queries/keys";

export const ENTITY_KIND_META: Record<EntityNodeKind, { icon: string; tone: Tone; labelKey: MessageId }> = {
  task: { icon: "CheckSquare", tone: "blue", labelKey: "entityGraph.kindTask" },
  design: { icon: "Palette", tone: "green", labelKey: "entityGraph.kindDesign" },
  space: { icon: "Layers", tone: "accent", labelKey: "entityGraph.kindSpace" },
  decision: { icon: "Scale", tone: "amber", labelKey: "entityGraph.kindDecision" },
  prompt: { icon: "Terminal", tone: "violet", labelKey: "entityGraph.kindPrompt" },
};

export interface GlobalEntitySearchModalProps {
  theme: PluginTheme;
  hostId: string;
  open: boolean;
  compact: boolean;
  poolId?: string | null;
  onClose: () => void;
  onSelectNode: (node: EntityNode) => void;
  onInspectGraph?: (node: EntityNode) => void;
}

/**
 * Global `Cmd+K` instant search modal powered by SQLite FTS5 `entities_fts` (`entitySearchRpc`).
 * Spans Task / Design / Space / Decision / Prompt with < 30ms P95 latency, keyboard nav, and 390px touch parity.
 */
export function GlobalEntitySearchModal({
  theme,
  hostId,
  open,
  compact,
  poolId = null,
  onClose,
  onSelectNode,
  onInspectGraph,
}: GlobalEntitySearchModalProps) {
  const { colors } = theme;
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [kindFilter, setKindFilter] = useState<EntityNodeKind | "all">("all");
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<NativeTextInput | null>(null);
  const runSearch = useRpc(entitySearchRpc);

  useEffect(() => {
    if (!open) return;
    setActiveIndex(0);
    const timer = setTimeout(() => {
      try {
        (inputRef.current as unknown as { focus?: () => void } | null)?.focus?.();
      } catch {
        /* ignore focus errors on native platforms */
      }
    }, 40);
    return () => clearTimeout(timer);
  }, [open]);

  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedQuery(query.trim());
    }, 80);
    return () => clearTimeout(timer);
  }, [query]);

  const kindsArg = useMemo<EntityNodeKind[] | undefined>(
    () => (kindFilter === "all" ? undefined : [kindFilter]),
    [kindFilter],
  );

  const searchQuery = useQuery({
    queryKey: queryKeys.entitySearch(hostId, debouncedQuery, kindFilter, poolId ?? ""),
    queryFn: () =>
      runSearch({
        query: debouncedQuery,
        ...(kindsArg ? { kinds: kindsArg } : {}),
        ...(poolId ? { poolId } : {}),
        limit: 40,
      }),
    enabled: open,
    staleTime: 10_000,
    retry: false,
    refetchOnWindowFocus: false,
  });

  const items = searchQuery.data?.items ?? [];
  const safeActiveIndex = items.length > 0 ? Math.min(activeIndex, items.length - 1) : 0;

  useEffect(() => {
    setActiveIndex(0);
  }, [debouncedQuery, kindFilter]);

  useKeyScope(
    KEY_SCOPE_PRIORITY.MODAL + 5,
    event => {
      if (!open) return false;
      if (event.key === "ArrowDown") {
        if (!items.length) return false;
        event.preventDefault();
        setActiveIndex(idx => (idx + 1) % items.length);
        return true;
      }
      if (event.key === "ArrowUp") {
        if (!items.length) return false;
        event.preventDefault();
        setActiveIndex(idx => (idx - 1 + items.length) % items.length);
        return true;
      }
      if (event.key === "Enter" && items[safeActiveIndex]) {
        event.preventDefault();
        const chosen = items[safeActiveIndex]!;
        onClose();
        onSelectNode(chosen);
        return true;
      }
      return false;
    },
    open && !compact,
  );

  return (
    <OverlayModalShell
      theme={theme}
      title={t("entityGraph.searchTitle")}
      icon="Search"
      open={open}
      onClose={onClose}
      size="md"
      compact={compact}
      scroll={false}
      testID="global-entity-search-modal"
    >
      <View style={{ flex: 1, minHeight: 0, gap: space.sm, padding: space.md }}>
        {/* Search bar (>= 16px input prevents iOS Safari zoom) */}
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: space.xs + 2,
            minHeight: compact ? control.compactLg : control.lg,
            paddingHorizontal: space.sm + 2,
            borderRadius: radius.md,
            borderWidth: hairline,
            borderColor: colors.accent,
            backgroundColor: colors.surface2,
          }}
        >
          <Icon name="Search" size={iconSize.md} color={colors.accent} />
          <TextInput
            ref={inputRef}
            testID="global-entity-search-input"
            value={query}
            onChangeText={setQuery}
            placeholder={t("entityGraph.searchPlaceholder")}
            placeholderTextColor={colors.foregroundMuted}
            autoCapitalize="none"
            autoCorrect={false}
            returnKeyType="search"
            onSubmitEditing={() => {
              const chosen = items[safeActiveIndex];
              if (!chosen) return;
              onClose();
              onSelectNode(chosen);
            }}
            style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: 16, paddingVertical: 8 }}
          />
          {query ? (
            <Pressable
              testID="global-entity-search-clear"
              accessibilityRole="button"
              accessibilityLabel={t("vNext.clearSearch")}
              onPress={() => setQuery("")}
              style={{ width: 32, height: 32, alignItems: "center", justifyContent: "center", borderRadius: radius.sm }}
            >
              <Icon name="X" size={iconSize.sm} color={colors.foregroundMuted} />
            </Pressable>
          ) : null}
        </View>

        {/* Kind filter chips (wrapping flex avoids horizontal clipping on 390px viewports) */}
        <View
          style={{
            flexDirection: "row",
            flexWrap: "wrap",
            alignItems: "center",
            gap: space.xs + 2,
            paddingVertical: 2,
          }}
        >
          <Chip
            theme={theme}
            compact={compact}
            label={t("entityGraph.kindAll")}
            selected={kindFilter === "all"}
            tone={kindFilter === "all" ? "accent" : undefined}
            onPress={() => setKindFilter("all")}
            testID="entity-search-filter-all"
          />
          {ENTITY_NODE_KINDS.map(kind => {
            const meta = ENTITY_KIND_META[kind];
            const selected = kindFilter === kind;
            return (
              <Chip
                key={kind}
                theme={theme}
                compact={compact}
                icon={meta.icon}
                label={t(meta.labelKey)}
                selected={selected}
                tone={selected ? meta.tone : undefined}
                onPress={() => setKindFilter(selected ? "all" : kind)}
                testID={`entity-search-filter-${kind}`}
              />
            );
          })}
        </View>

        {/* Status / Latency header */}
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>
            {debouncedQuery ? t("entityGraph.searchLatency", { ms: searchQuery.data?.tookMs ?? 0, total: searchQuery.data?.total ?? 0 }) : t("entityGraph.searchRecent")}
          </Text>
          {!compact ? (
            <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("entityGraph.searchHint")}</Text>
          ) : null}
        </View>

        {/* Result list */}
        <ScrollView
          style={{ flex: 1, minHeight: 200 }}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={{ gap: space.xs, paddingBottom: space.md }}
        >
          {searchQuery.isError ? (
            <Banner
              theme={theme}
              tone="danger"
              message={searchQuery.error instanceof Error ? searchQuery.error.message : t("board.operationFailed")}
            />
          ) : null}
          {searchQuery.isPending && items.length === 0 ? (
            <Skeleton theme={theme} rows={5} />
          ) : items.length === 0 ? (
            <View style={{ paddingVertical: space.xl, alignItems: "center", gap: space.xs }}>
              <Icon name="SearchX" size={24} color={colors.foregroundMuted} />
              <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("entityGraph.searchEmpty")}</Text>
            </View>
          ) : (
            items.map((node, index) => {
              const meta = ENTITY_KIND_META[node.kind];
              const focused = !compact && index === safeActiveIndex;
              const isLocked = Boolean(node.meta.userLockedState || (node.meta.lockedFields?.length ?? 0) > 0);
              return (
                <View
                  key={node.uid}
                  testID={`entity-search-hit-${node.uid}`}
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: space.xs,
                    borderRadius: radius.md,
                    borderWidth: hairline,
                    borderColor: focused ? colors.accent : colors.border,
                    backgroundColor: focused ? toneColor(theme, "accent", "soft") : colors.surface1,
                    paddingHorizontal: space.sm,
                    paddingVertical: space.xs + 2,
                    minHeight: compact ? 52 : 46,
                  }}
                >
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={node.title}
                    onPress={() => {
                      onClose();
                      onSelectNode(node);
                    }}
                    style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: space.sm }}
                  >
                    <View
                      style={{
                        width: 28,
                        height: 28,
                        borderRadius: radius.sm,
                        alignItems: "center",
                        justifyContent: "center",
                        backgroundColor: toneColor(theme, meta.tone, "soft"),
                        flexShrink: 0,
                      }}
                    >
                      <Icon name={meta.icon} size={iconSize.sm} color={toneColor(theme, meta.tone, "mark")} />
                    </View>
                    <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                        <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>
                          {node.title}
                        </Text>
                        {isLocked ? (
                          <View style={{ flexDirection: "row", alignItems: "center", gap: 3, paddingHorizontal: 5, paddingVertical: 1, borderRadius: radius.full, backgroundColor: toneColor(theme, "warning", "soft") }}>
                            <Icon name="Lock" size={10} color={toneColor(theme, "warning", "mark")} />
                            <Text style={{ ...NO_WRAP_LABEL, color: toneColor(theme, "warning", "text"), fontSize: 10, fontWeight: "600" }}>
                              {t("entityGraph.lockedBadge")}
                            </Text>
                          </View>
                        ) : null}
                      </View>
                      <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>
                        {[t(meta.labelKey), node.status, node.subtitle ?? node.snippet].filter(Boolean).join(" · ")}
                      </Text>
                    </View>
                  </Pressable>
                  {onInspectGraph ? (
                    <Pressable
                      testID={`entity-search-graph-${node.uid}`}
                      accessibilityRole="button"
                      accessibilityLabel={t("entityGraph.openInGraph")}
                      onPress={() => {
                        onClose();
                        onInspectGraph(node);
                      }}
                      hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
                      style={state => {
                        const { pressed, hovered } = hoverable(state);
                        return {
                          minWidth: compact ? 44 : 32,
                          minHeight: compact ? 44 : 32,
                          paddingHorizontal: space.xs,
                          borderRadius: radius.sm,
                          alignItems: "center",
                          justifyContent: "center",
                          backgroundColor: pressed || hovered ? colors.surface2 : "transparent",
                        };
                      }}
                    >
                      <Icon name="Network" size={iconSize.sm} color={colors.foregroundMuted} />
                    </Pressable>
                  ) : null}
                </View>
              );
            })
          )}
        </ScrollView>
      </View>
    </OverlayModalShell>
  );
}
