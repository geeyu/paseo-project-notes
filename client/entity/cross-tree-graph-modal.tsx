import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  entityGraphRpc,
  entityLinkMutateRpc,
  type EntityNode,
  type EntityRelationEdge,
} from "../../shared/entity-graph";
import { t } from "../../shared/text";
import { OverlayModalShell } from "../design-modal-shell";
import {
  Banner,
  Button,
  Chip,
  NO_WRAP_LABEL,
  Segmented,
  Skeleton,
  fontSize,
  hairline,
  hoverable,
  iconSize,
  radius,
  space,
  toneColor,
} from "../kit";
import { invalidateProjectNotesQueries, queryKeys, usePluginQueryClient } from "../queries/keys";
import { ENTITY_KIND_META } from "./global-entity-search-modal";

export interface CrossTreeGraphModalProps {
  theme: PluginTheme;
  hostId: string;
  open: boolean;
  compact: boolean;
  initialFocusUid?: string | null;
  poolId?: string | null;
  onClose: () => void;
  onOpenNode: (node: EntityNode) => void;
}

type MobileTreeTab = "tasks" | "spaces" | "designs";

/**
 * Penetrating Cross-Tree Relationship Graph Browser:
 * Shows `Task Tree ↔ Space / Session Branches ↔ Design Version & Decision Tree` on one screen,
 * enabling <= 2-click navigation from any task/design to its linked sessions & version branches
 * plus live link/unlink relationship editing.
 */
export function CrossTreeGraphModal({
  theme,
  hostId,
  open,
  compact,
  initialFocusUid = null,
  poolId = null,
  onClose,
  onOpenNode,
}: CrossTreeGraphModalProps) {
  const { colors } = theme;
  const [focusUid, setFocusUid] = useState<string | null>(initialFocusUid);
  const [includeArchived, setIncludeArchived] = useState(false);
  const [mobileTab, setMobileTab] = useState<MobileTreeTab>("tasks");
  const [linkError, setLinkError] = useState<string | null>(null);
  const fetchGraph = useRpc(entityGraphRpc);
  const mutateLink = useRpc(entityLinkMutateRpc);
  const queryClient = usePluginQueryClient();
  const toast = useToast();

  // Keep local focus aligned when opened with a new focus target.
  const [lastInitial, setLastInitial] = useState<string | null>(initialFocusUid);
  if (initialFocusUid !== lastInitial) {
    setLastInitial(initialFocusUid);
    setFocusUid(initialFocusUid);
  }

  const graphQuery = useQuery({
    queryKey: queryKeys.entityGraph(hostId, focusUid ?? "", poolId ?? "", includeArchived),
    queryFn: () =>
      fetchGraph({
        ...(focusUid ? { focusUid } : {}),
        ...(poolId ? { poolId } : {}),
        includeArchived,
        maxNodes: 240,
      }),
    enabled: open,
    staleTime: 15_000,
    retry: false,
    refetchOnWindowFocus: false,
  });

  const linkMutation = useMutation({
    mutationFn: mutateLink,
    onSuccess: async () => {
      setLinkError(null);
      toast?.show?.(t("entityGraph.linkSaved"), { variant: "success" });
      await invalidateProjectNotesQueries(queryClient, hostId, {
        includeDesigns: true,
        includeSpaceInbox: true,
        includeTaskContext: true,
        includeDashboard: false,
      });
      await graphQuery.refetch();
    },
    onError: err => {
      setLinkError(err instanceof Error ? err.message : t("board.operationFailed"));
    },
  });

  const snapshot = graphQuery.data;
  const nodeByUid = useMemo(() => {
    const map = new Map<string, EntityNode>();
    for (const node of snapshot?.nodes ?? []) map.set(node.uid, node);
    return map;
  }, [snapshot]);

  const focusedNode = focusUid ? nodeByUid.get(focusUid) ?? null : null;

  // Compute direct neighbors of `focusUid` so linked items across all 3 trees highlight immediately.
  const connectedUids = useMemo(() => {
    const set = new Set<string>();
    if (!focusUid || !snapshot) return set;
    set.add(focusUid);
    for (const edge of snapshot.edges) {
      if (edge.fromUid === focusUid) set.add(edge.toUid);
      else if (edge.toUid === focusUid) set.add(edge.fromUid);
    }
    // Include decisions belonging to any connected design
    for (const design of snapshot.trees.designs) {
      if (set.has(design.node.uid)) {
        for (const dec of design.decisions) set.add(dec.uid);
      } else if (design.decisions.some(d => set.has(d.uid))) {
        set.add(design.node.uid);
      }
    }
    return set;
  }, [focusUid, snapshot]);

  const edgeMap = useMemo(() => {
    const map = new Map<string, EntityRelationEdge>();
    for (const edge of snapshot?.edges ?? []) {
      const k = `${edge.relation}\0${edge.fromUid}\0${edge.toUid}`;
      const existing = map.get(k);
      // Prefer mutable edge if both explicit entity_links and system-derived edges exist for the same pair.
      if (!existing || (!existing.mutable && edge.mutable)) {
        map.set(k, edge);
      }
    }
    return map;
  }, [snapshot]);

  const toggleLink = (relation: "design_task" | "design_space" | "space_task", fromId: string, toId: string, currentlyLinked: boolean) => {
    linkMutation.mutate({
      action: currentlyLinked ? "unlink" : "link",
      relation,
      fromId,
      toId,
    });
  };

  const renderLinkToggleFor = (candidate: EntityNode) => {
    if (!focusedNode || focusedNode.uid === candidate.uid) return null;
    let spec: { relation: "design_task" | "design_space" | "space_task"; fromId: string; toId: string; fromUid: string; toUid: string } | null = null;
    if (focusedNode.kind === "task" && candidate.kind === "design") {
      spec = { relation: "design_task", fromId: candidate.id, toId: focusedNode.id, fromUid: candidate.uid, toUid: focusedNode.uid };
    } else if (focusedNode.kind === "design" && candidate.kind === "task") {
      spec = { relation: "design_task", fromId: focusedNode.id, toId: candidate.id, fromUid: focusedNode.uid, toUid: candidate.uid };
    } else if (focusedNode.kind === "space" && candidate.kind === "task") {
      spec = { relation: "space_task", fromId: focusedNode.id, toId: candidate.id, fromUid: focusedNode.uid, toUid: candidate.uid };
    } else if (focusedNode.kind === "task" && candidate.kind === "space") {
      spec = { relation: "space_task", fromId: candidate.id, toId: focusedNode.id, fromUid: candidate.uid, toUid: focusedNode.uid };
    } else if (focusedNode.kind === "design" && candidate.kind === "space") {
      spec = { relation: "design_space", fromId: focusedNode.id, toId: candidate.id, fromUid: focusedNode.uid, toUid: candidate.uid };
    } else if (focusedNode.kind === "space" && candidate.kind === "design") {
      spec = { relation: "design_space", fromId: candidate.id, toId: focusedNode.id, fromUid: candidate.uid, toUid: focusedNode.uid };
    }
    if (!spec) return null;
    const matchedEdge = edgeMap.get(`${spec.relation}\0${spec.fromUid}\0${spec.toUid}`);
    const linked = Boolean(matchedEdge);
    if (matchedEdge && !matchedEdge.mutable) return null;
    return (
      <Pressable
        testID={`graph-toggle-link-${candidate.uid}`}
        accessibilityRole="button"
        accessibilityLabel={linked ? t("entityGraph.unlinkAction") : t("entityGraph.linkAction")}
        disabled={linkMutation.isPending}
        onPress={() => toggleLink(spec!.relation, spec!.fromId, spec!.toId, linked)}
        style={state => {
          const { pressed, hovered } = hoverable(state);
          return {
            minHeight: compact ? 36 : 26,
            paddingHorizontal: space.xs + 4,
            borderRadius: radius.sm,
            borderWidth: hairline,
            borderColor: linked ? toneColor(theme, "danger", "line") : toneColor(theme, "accent", "line"),
            backgroundColor: linked
              ? (pressed || hovered ? toneColor(theme, "danger", "soft") : "transparent")
              : (pressed || hovered ? toneColor(theme, "accent", "soft") : colors.surface0),
            justifyContent: "center",
            alignItems: "center",
            opacity: linkMutation.isPending ? 0.5 : 1,
          };
        }}
      >
        <Text style={{ ...NO_WRAP_LABEL, fontSize: fontSize.meta, fontWeight: "600", color: linked ? toneColor(theme, "danger", "text") : toneColor(theme, "accent", "text") }}>
          {linked ? t("entityGraph.unlinkAction") : t("entityGraph.linkAction")}
        </Text>
      </Pressable>
    );
  };

  const cardStyle = (uid: string) => {
    const isFocused = focusUid === uid;
    const isConnected = connectedUids.has(uid);
    const dimmed = Boolean(focusUid && !isConnected);
    return {
      borderRadius: radius.md,
      borderWidth: isFocused ? 1.5 : hairline,
      borderColor: isFocused ? colors.accent : isConnected ? toneColor(theme, "accent", "line") : colors.border,
      backgroundColor: isFocused ? toneColor(theme, "accent", "soft") : colors.surface1,
      padding: space.sm,
      gap: space.xs,
      opacity: dimmed ? 0.52 : 1,
    };
  };

  const tasksColumn = (
    <View style={{ flex: 1, minWidth: 0, gap: space.xs }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 2 }}>
        <Icon name="ListTree" size={iconSize.sm} color={toneColor(theme, "blue", "mark")} />
        <Text style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "700" }}>
          {`${t("entityGraph.colTasks")} (${snapshot?.trees.tasks.length ?? 0})`}
        </Text>
      </View>
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ gap: space.xs, paddingBottom: space.md }}>
        {(snapshot?.trees.tasks ?? []).length === 0 ? (
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, padding: space.sm }}>{t("entityGraph.noTasksInGraph")}</Text>
        ) : (
          (snapshot?.trees.tasks ?? []).map(item => (
            <View
              key={item.node.uid}
              testID={`graph-task-${item.node.id}`}
              style={[cardStyle(item.node.uid), { marginLeft: Math.min(item.depth, 3) * (compact ? 10 : 14) }]}
            >
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={item.node.title}
                  onPress={() => setFocusUid(prev => (prev === item.node.uid ? null : item.node.uid))}
                  style={{ flex: 1, minWidth: 0, minHeight: compact ? 36 : 26, justifyContent: "center" }}
                >
                  <Text numberOfLines={2} style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>
                    {item.node.title}
                  </Text>
                </Pressable>
                {renderLinkToggleFor(item.node)}
                <Pressable
                  testID={`graph-open-${item.node.uid}`}
                  accessibilityRole="button"
                  accessibilityLabel={t("entityGraph.openEntity")}
                  onPress={() => { onClose(); onOpenNode(item.node); }}
                  style={{ minWidth: compact ? 44 : 28, minHeight: compact ? 36 : 28, alignItems: "center", justifyContent: "center", borderRadius: radius.sm }}
                >
                  <Icon name="ArrowUpRight" size={iconSize.sm} color={colors.foregroundMuted} />
                </Pressable>
              </View>
              <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
                <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{item.node.status}</Text>
                {item.linkedSpaceUids.length > 0 ? (
                  <Text style={{ color: toneColor(theme, "accent", "text"), fontSize: fontSize.meta }}>
                    {`· ${item.linkedSpaceUids.length} ${t("entityGraph.kindSpace")}`}
                  </Text>
                ) : null}
                {item.linkedDesignUids.length > 0 ? (
                  <Text style={{ color: toneColor(theme, "green", "text"), fontSize: fontSize.meta }}>
                    {`· ${item.linkedDesignUids.length} ${t("entityGraph.kindDesign")}`}
                  </Text>
                ) : null}
              </View>
            </View>
          ))
        )}
      </ScrollView>
    </View>
  );

  const spacesColumn = (
    <View style={{ flex: 1, minWidth: 0, gap: space.xs }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 2 }}>
        <Icon name="Layers" size={iconSize.sm} color={toneColor(theme, "accent", "mark")} />
        <Text style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "700" }}>
          {`${t("entityGraph.colSpaces")} (${snapshot?.trees.spaces.length ?? 0})`}
        </Text>
      </View>
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ gap: space.xs, paddingBottom: space.md }}>
        {(snapshot?.trees.spaces ?? []).length === 0 ? (
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, padding: space.sm }}>{t("entityGraph.noSpacesInGraph")}</Text>
        ) : (
          (snapshot?.trees.spaces ?? []).map(item => (
            <View key={item.node.uid} testID={`graph-space-${item.node.id}`} style={cardStyle(item.node.uid)}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={item.node.title}
                  onPress={() => setFocusUid(prev => (prev === item.node.uid ? null : item.node.uid))}
                  style={{ flex: 1, minWidth: 0, minHeight: compact ? 36 : 26, justifyContent: "center" }}
                >
                  <Text numberOfLines={2} style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>
                    {item.node.title}
                  </Text>
                </Pressable>
                {renderLinkToggleFor(item.node)}
                <Pressable
                  testID={`graph-open-${item.node.uid}`}
                  accessibilityRole="button"
                  accessibilityLabel={t("entityGraph.openEntity")}
                  onPress={() => { onClose(); onOpenNode(item.node); }}
                  style={{ minWidth: compact ? 44 : 28, minHeight: compact ? 36 : 28, alignItems: "center", justifyContent: "center", borderRadius: radius.sm }}
                >
                  <Icon name="ArrowUpRight" size={iconSize.sm} color={colors.foregroundMuted} />
                </Pressable>
              </View>
              <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>
                {[
                  item.node.status,
                  `${item.linkedTaskUids.length} ${t("entityGraph.kindTask")}`,
                  `${item.linkedDesignUids.length} ${t("entityGraph.kindDesign")}`,
                ].join(" · ")}
              </Text>
            </View>
          ))
        )}
      </ScrollView>
    </View>
  );

  const designsColumn = (
    <View style={{ flex: 1, minWidth: 0, gap: space.xs }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 2 }}>
        <Icon name="Palette" size={iconSize.sm} color={toneColor(theme, "green", "mark")} />
        <Text style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "700" }}>
          {`${t("entityGraph.colDesigns")} (${snapshot?.trees.designs.length ?? 0})`}
        </Text>
      </View>
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ gap: space.xs, paddingBottom: space.md }}>
        {(snapshot?.trees.designs ?? []).length === 0 ? (
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, padding: space.sm }}>{t("entityGraph.noDesignsInGraph")}</Text>
        ) : (
          (snapshot?.trees.designs ?? []).map(item => (
            <View key={item.node.uid} testID={`graph-design-${item.node.id}`} style={cardStyle(item.node.uid)}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={item.node.title}
                  onPress={() => setFocusUid(prev => (prev === item.node.uid ? null : item.node.uid))}
                  style={{ flex: 1, minWidth: 0, minHeight: compact ? 36 : 26, justifyContent: "center" }}
                >
                  <Text numberOfLines={2} style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>
                    {item.node.title}
                  </Text>
                </Pressable>
                {renderLinkToggleFor(item.node)}
                <Pressable
                  testID={`graph-open-${item.node.uid}`}
                  accessibilityRole="button"
                  accessibilityLabel={t("entityGraph.openEntity")}
                  onPress={() => { onClose(); onOpenNode(item.node); }}
                  style={{ minWidth: compact ? 44 : 28, minHeight: compact ? 36 : 28, alignItems: "center", justifyContent: "center", borderRadius: radius.sm }}
                >
                  <Icon name="ArrowUpRight" size={iconSize.sm} color={colors.foregroundMuted} />
                </Pressable>
              </View>

              {/* Version & branch tree pills */}
              {item.versions.length > 0 ? (
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 4 }}>
                  {item.versions.slice(0, 6).map(ver => (
                    <View
                      key={ver.id}
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 3,
                        paddingHorizontal: 6,
                        paddingVertical: 2,
                        borderRadius: radius.full,
                        borderWidth: hairline,
                        borderColor: ver.isCurrent ? toneColor(theme, "green", "line") : colors.border,
                        backgroundColor: ver.isCurrent ? toneColor(theme, "green", "soft") : colors.surface0,
                      }}
                    >
                      <Icon name="GitBranch" size={10} color={ver.isCurrent ? toneColor(theme, "green", "mark") : colors.foregroundMuted} />
                      <Text style={{ fontSize: 11, fontWeight: ver.isCurrent ? "600" : "500", color: colors.foreground }}>
                        {ver.label}
                      </Text>
                      {ver.branch && ver.branch !== "main" ? (
                        <Text style={{ fontSize: 10, color: colors.foregroundMuted }}>{ver.branch}</Text>
                      ) : null}
                    </View>
                  ))}
                </View>
              ) : null}

              {/* First-class DecisionNode pills (honoring Guardrail 2 locked badge) */}
              {item.decisions.length > 0 ? (
                <View style={{ gap: 4, paddingTop: 2 }}>
                  {item.decisions.slice(0, 4).map(dec => (
                    <Pressable
                      key={dec.uid}
                      accessibilityRole="button"
                      accessibilityLabel={dec.title}
                      onPress={() => { onClose(); onOpenNode(dec); }}
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 5,
                        paddingHorizontal: 6,
                        paddingVertical: 4,
                        borderRadius: radius.sm,
                        backgroundColor: colors.surface0,
                        borderWidth: hairline,
                        borderColor: colors.border,
                      }}
                    >
                      <Icon
                        name={dec.meta.userLockedState ? "Lock" : "Scale"}
                        size={11}
                        color={toneColor(theme, dec.status === "open" ? "warning" : "success", "mark")}
                      />
                      <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, fontSize: fontSize.meta, color: colors.foreground }}>
                        {dec.title}
                      </Text>
                      <Text style={{ fontSize: 10, fontWeight: "600", color: toneColor(theme, dec.status === "open" ? "warning" : "success", "text") }}>
                        {dec.status}
                      </Text>
                    </Pressable>
                  ))}
                </View>
              ) : null}
            </View>
          ))
        )}
      </ScrollView>
    </View>
  );

  return (
    <OverlayModalShell
      theme={theme}
      title={t("entityGraph.graphTitle")}
      icon="Network"
      open={open}
      onClose={onClose}
      size="lg"
      compact={compact}
      scroll={false}
      testID="cross-tree-graph-modal"
    >
      <View style={{ flex: 1, minHeight: 0, padding: space.md, gap: space.sm }}>
        {/* Header bar: summary + focus pill + archived toggle */}
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs, flexGrow: 1, flexShrink: 1, minWidth: 160 }}>
            <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>
              {snapshot
                ? t("entityGraph.edgesSummary", {
                    tasks: snapshot.trees.tasks.length,
                    spaces: snapshot.trees.spaces.length,
                    designs: snapshot.trees.designs.length,
                    edges: snapshot.edges.length,
                  })
                : t("entityGraph.graphSubtitle")}
            </Text>
            {focusedNode ? (
              <Chip
                theme={theme}
                compact={compact}
                icon={ENTITY_KIND_META[focusedNode.kind].icon}
                label={t("entityGraph.focusBanner", { title: focusedNode.title })}
                tone="accent"
                selected
                onRemove={() => setFocusUid(null)}
                testID="graph-focus-chip"
              />
            ) : null}
          </View>
          <View style={{ flexDirection: "row", alignItems: "center", flexShrink: 0, gap: space.xs }}>
            <Chip
              theme={theme}
              compact={compact}
              label={t("entityGraph.includeArchived")}
              selected={includeArchived}
              onPress={() => setIncludeArchived(v => !v)}
              testID="graph-toggle-archived"
            />
            {focusedNode ? (
              <Button
                theme={theme}
                size="sm"
                compact={compact}
                label={t("entityGraph.openEntity")}
                icon="ArrowUpRight"
                onPress={() => { onClose(); onOpenNode(focusedNode); }}
              />
            ) : null}
          </View>
        </View>

        {linkError ? <Banner theme={theme} tone="danger" message={linkError} onDismiss={() => setLinkError(null)} /> : null}
        {graphQuery.isError ? (
          <Banner
            theme={theme}
            tone="danger"
            message={graphQuery.error instanceof Error ? graphQuery.error.message : t("board.operationFailed")}
          />
        ) : null}

        {graphQuery.isPending && !snapshot ? (
          <Skeleton theme={theme} rows={6} />
        ) : compact ? (
          <View style={{ flex: 1, minHeight: 0, gap: space.sm }}>
            <Segmented
              theme={theme}
              size="md"
              compact
              value={mobileTab}
              accessibilityLabel={t("entityGraph.graphTitle")}
              options={[
                { value: "tasks", label: t("entityGraph.colTasks"), icon: "ListTree", count: snapshot?.trees.tasks.length ?? 0 },
                { value: "spaces", label: t("entityGraph.colSpaces"), icon: "Layers", count: snapshot?.trees.spaces.length ?? 0 },
                { value: "designs", label: t("entityGraph.colDesigns"), icon: "Palette", count: snapshot?.trees.designs.length ?? 0 },
              ]}
              onChange={setMobileTab}
            />
            {mobileTab === "tasks" ? tasksColumn : mobileTab === "spaces" ? spacesColumn : designsColumn}
          </View>
        ) : (
          <View style={{ flex: 1, minHeight: 360, flexDirection: "row", gap: space.md }}>
            {tasksColumn}
            <View style={{ width: hairline, backgroundColor: colors.border }} />
            {spacesColumn}
            <View style={{ width: hairline, backgroundColor: colors.border }} />
            {designsColumn}
          </View>
        )}
      </View>
    </OverlayModalShell>
  );
}
