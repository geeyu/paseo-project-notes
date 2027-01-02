import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import {
  ENTITY_NODE_KINDS,
  SAVED_VIEW_LAYOUTS,
  entityDeleteViewRpc,
  entityListViewsRpc,
  entityPortfolioRpc,
  entityQueryViewRpc,
  entitySaveViewRpc,
  parseDecisionEntityId,
  type EntityNode,
  type EntityNodeKind,
  type PortfolioHealth,
  type SavedView,
  type SavedViewLayout,
} from "../../shared/entity-graph";
import { parseDesignRef } from "../../shared/links";
import { t } from "../../shared/text";
import { AdaptiveModal, Banner, Button, Chip, NO_WRAP_LABEL, control, fontSize, hairline, hoverable, radius, space, toneColor } from "../kit";
import { queryKeys, usePluginQueryClient } from "../queries/keys";

export interface PortfolioViewsModalProps {
  theme: PluginTheme;
  hostId: string;
  open: boolean;
  compact: boolean;
  initialTab?: "portfolio" | "views";
  onClose: () => void;
  onSelectNode: (node: EntityNode) => void;
  onInspectGraph?: (uid: string) => void;
}

const KIND_ICON: Record<EntityNodeKind, string> = {
  task: "CheckSquare",
  design: "Palette",
  space: "Layers",
  decision: "Scale",
  prompt: "Sparkles",
};

const KIND_LABEL_KEY = {
  task: "entityGraph.kindTask",
  design: "entityGraph.kindDesign",
  space: "entityGraph.kindSpace",
  decision: "entityGraph.kindDecision",
  prompt: "entityGraph.kindPrompt",
} as const satisfies Record<EntityNodeKind, Parameters<typeof t>[0]>;

const LAYOUT_META = {
  list: { icon: "List", labelKey: "entityGraph.layoutList" },
  tree: { icon: "ListTree", labelKey: "entityGraph.layoutTree" },
  board: { icon: "Columns3", labelKey: "entityGraph.layoutBoard" },
  canvas: { icon: "Network", labelKey: "entityGraph.layoutCanvas" },
} as const satisfies Record<SavedViewLayout, { icon: string; labelKey: Parameters<typeof t>[0] }>;

function healthTone(health: PortfolioHealth): "danger" | "warning" | "success" {
  return health === "blocked" ? "danger" : health === "at_risk" ? "warning" : "success";
}

function healthLabel(health: PortfolioHealth): string {
  return health === "blocked"
    ? t("entityGraph.healthBlocked")
    : health === "at_risk"
      ? t("entityGraph.healthAtRisk")
      : t("entityGraph.healthHealthy");
}

function syntheticNodeForDecision(d: {
  uid: string;
  designId: string;
  designKey: string;
  designSlug: string;
  designTitle: string;
  decisionId: string;
  title: string;
  updatedAt: string;
}): EntityNode {
  return {
    uid: d.uid,
    kind: "decision",
    id: `${d.designId}#${d.decisionId}`,
    title: d.title,
    subtitle: d.designTitle,
    status: "open",
    poolId: null,
    updatedAt: d.updatedAt,
    meta: { designKey: d.designKey, designSlug: d.designSlug, decisionId: d.decisionId },
  };
}

function syntheticNodeForEvidence(ev: {
  kind: "report" | "baseline" | "snapshot";
  title: string;
  ref: string;
  entityUid: string;
  updatedAt: string;
}): EntityNode | null {
  const sep = ev.entityUid.indexOf(":");
  if (sep <= 0) return null;
  const rawKind = ev.entityUid.slice(0, sep);
  const id = ev.entityUid.slice(sep + 1);
  if (rawKind === "task") {
    return {
      uid: ev.entityUid,
      kind: "task",
      id,
      title: ev.title,
      status: "done",
      poolId: null,
      updatedAt: ev.updatedAt,
      meta: {},
    };
  }
  if (rawKind === "design") {
    const parsed = parseDesignRef(id);
    return {
      uid: ev.entityUid,
      kind: "design",
      id,
      title: ev.title,
      status: "approved",
      poolId: null,
      updatedAt: ev.updatedAt,
      meta: parsed ? { designKey: parsed.key, designSlug: parsed.slug } : {},
    };
  }
  if (rawKind === "decision") {
    const parsed = parseDecisionEntityId(id);
    return {
      uid: ev.entityUid,
      kind: "decision",
      id,
      title: ev.title,
      status: "open",
      poolId: null,
      updatedAt: ev.updatedAt,
      meta: parsed ? { designKey: parsed.key, designSlug: parsed.slug, decisionId: parsed.decisionId } : {},
    };
  }
  return null;
}

/**
 * v1.0 Cross-Project Portfolio Rollup & Isomorphic 4-Layout Saved Views workbench modal.
 * Rendered inside `entity-graph-chunk` with zero RN-Web DOM leaks and responsive 390px/1440px layout.
 */
export function PortfolioViewsModal({
  theme,
  hostId,
  open,
  compact,
  initialTab = "portfolio",
  onClose,
  onSelectNode,
  onInspectGraph,
}: PortfolioViewsModalProps) {
  const { colors } = theme;
  const toast = useToast();
  const queryClient = usePluginQueryClient();

  const callPortfolio = useRpc(entityPortfolioRpc);
  const callListViews = useRpc(entityListViewsRpc);
  const callSaveView = useRpc(entitySaveViewRpc);
  const callDeleteView = useRpc(entityDeleteViewRpc);
  const callQueryView = useRpc(entityQueryViewRpc);

  const [tab, setTab] = useState<"portfolio" | "views">(initialTab);
  const [healthFilter, setHealthFilter] = useState<PortfolioHealth | "all">("all");
  const [selectedViewId, setSelectedViewId] = useState<string | null>(null);
  const [layout, setLayout] = useState<SavedViewLayout>("list");
  const [selectedKinds, setSelectedKinds] = useState<EntityNodeKind[]>([]);
  const [searchQuery, setSearchQuery] = useState("");
  const [preservedFilters, setPreservedFilters] = useState<{
    statuses?: string[];
    tags?: string[];
    poolIds?: string[];
    sortBy?: SavedView["filters"]["sortBy"];
  }>({});
  const [viewNameDraft, setViewNameDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [opError, setOpError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setTab(initialTab);
    setOpError(null);
  }, [open, initialTab]);

  const portfolioQuery = useQuery({
    queryKey: queryKeys.entityPortfolio(hostId),
    enabled: open && tab === "portfolio",
    staleTime: 10_000,
    queryFn: () => callPortfolio({ includeUnassigned: true }),
  });

  const viewsListQuery = useQuery({
    queryKey: queryKeys.entityViews(hostId),
    enabled: open && tab === "views",
    staleTime: 10_000,
    queryFn: () => callListViews({}),
  });

  const activeFilters = useMemo(
    () => ({
      ...(selectedKinds.length > 0 ? { kinds: selectedKinds } : {}),
      ...(searchQuery.trim() ? { query: searchQuery.trim() } : {}),
      ...(preservedFilters.statuses?.length ? { statuses: preservedFilters.statuses } : {}),
      ...(preservedFilters.tags?.length ? { tags: preservedFilters.tags } : {}),
      ...(preservedFilters.poolIds?.length ? { poolIds: preservedFilters.poolIds } : {}),
      ...(preservedFilters.sortBy ? { sortBy: preservedFilters.sortBy } : {}),
    }),
    [selectedKinds, searchQuery, preservedFilters],
  );

  const viewDataQuery = useQuery({
    queryKey: queryKeys.entityViewQuery(
      hostId,
      selectedViewId ?? "adhoc",
      layout,
      `${selectedKinds.join(",")}|${(preservedFilters.statuses ?? []).join(",")}|${(preservedFilters.poolIds ?? []).join(",")}|${(preservedFilters.tags ?? []).join(",")}|${preservedFilters.sortBy ?? ""}`,
      searchQuery.trim(),
    ),
    enabled: open && tab === "views",
    staleTime: 5_000,
    queryFn: () =>
      callQueryView({
        ...(selectedViewId ? { viewId: selectedViewId } : {}),
        layout,
        filters: activeFilters,
        limit: 120,
      }),
  });

  const applySavedView = useCallback((view: SavedView) => {
    setSelectedViewId(view.id);
    setLayout(view.layout);
    setSelectedKinds(view.filters.kinds ?? []);
    setSearchQuery(view.filters.query ?? "");
    setPreservedFilters({
      ...(view.filters.statuses?.length ? { statuses: view.filters.statuses } : {}),
      ...(view.filters.tags?.length ? { tags: view.filters.tags } : {}),
      ...(view.filters.poolIds?.length ? { poolIds: view.filters.poolIds } : {}),
      ...(view.filters.sortBy ? { sortBy: view.filters.sortBy } : {}),
    });
    setOpError(null);
  }, []);

  const toggleKind = useCallback((kind: EntityNodeKind) => {
    setSelectedViewId(null);
    setSelectedKinds(prev => (prev.includes(kind) ? prev.filter(k => k !== kind) : [...prev, kind]));
  }, []);

  const handleSaveView = useCallback(async () => {
    const clean = viewNameDraft.trim();
    if (!clean || saving) return;
    setSaving(true);
    setOpError(null);
    try {
      const res = await callSaveView({
        name: clean,
        layout,
        filters: activeFilters,
      });
      setViewNameDraft("");
      setSelectedViewId(res.view.id);
      await queryClient.invalidateQueries({ queryKey: queryKeys.entityViews(hostId) });
      toast?.show?.(t("entityGraph.viewSavedToast"), { variant: "success" });
    } catch (err) {
      setOpError(err instanceof Error ? err.message : t("board.operationFailed"));
    } finally {
      setSaving(false);
    }
  }, [viewNameDraft, saving, callSaveView, layout, activeFilters, queryClient, hostId, toast]);

  const handleDeleteView = useCallback(async (id: string) => {
    if (saving) return;
    setSaving(true);
    setOpError(null);
    try {
      await callDeleteView({ id });
      if (selectedViewId === id) setSelectedViewId(null);
      await queryClient.invalidateQueries({ queryKey: queryKeys.entityViews(hostId) });
      toast?.show?.(t("entityGraph.viewDeletedToast"), { variant: "success" });
    } catch (err) {
      setOpError(err instanceof Error ? err.message : t("board.operationFailed"));
    } finally {
      setSaving(false);
    }
  }, [saving, callDeleteView, selectedViewId, queryClient, hostId, toast]);

  const filteredProjects = useMemo(() => {
    const list = portfolioQuery.data?.projects ?? [];
    if (healthFilter === "all") return list;
    return list.filter(p => p.health === healthFilter);
  }, [portfolioQuery.data, healthFilter]);

  const renderNodeRow = (node: EntityNode, indentPx = 0) => (
    <View
      key={node.uid}
      testID={`saved-view-node-${node.uid}`}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: space.sm,
        paddingVertical: space.xs + 2,
        paddingHorizontal: space.sm,
        paddingLeft: space.sm + indentPx,
        borderRadius: radius.md,
        borderWidth: hairline,
        borderColor: colors.border,
        backgroundColor: colors.surface1,
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={node.title}
        onPress={() => { onClose(); onSelectNode(node); }}
        style={({ pressed }) => ({
          flex: 1,
          minWidth: 0,
          flexDirection: "row",
          alignItems: "center",
          gap: space.xs + 2,
          opacity: pressed ? 0.8 : 1,
        })}
      >
        <Icon name={KIND_ICON[node.kind]} size={14} color={colors.foregroundMuted} />
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "500" }}>
            {node.title}
          </Text>
          <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>
            {t(KIND_LABEL_KEY[node.kind])} · {node.status}{node.poolName ? ` · ${node.poolName}` : ""}
          </Text>
        </View>
      </Pressable>
      {onInspectGraph ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("entityGraph.openInGraph")}
          onPress={() => { onInspectGraph(node.uid); }}
          style={({ pressed }) => ({
            minHeight: 28,
            paddingHorizontal: space.xs + 2,
            borderRadius: radius.sm,
            borderWidth: hairline,
            borderColor: colors.border,
            backgroundColor: pressed ? colors.surface2 : colors.surface0,
            justifyContent: "center",
            alignItems: "center",
          })}
        >
          <Icon name="Network" size={13} color={colors.foregroundMuted} />
        </Pressable>
      ) : null}
    </View>
  );

  const summary = portfolioQuery.data?.summary;
  const views = viewsListQuery.data?.views ?? [];
  const viewData = viewDataQuery.data;

  return (
    <AdaptiveModal
      theme={theme}
      title={t("entityGraph.portfolioTitle")}
      open={open}
      onOpenChange={next => { if (!next) onClose(); }}
      layer="MODAL"
      contentContainerStyle={{ padding: compact ? space.sm : space.md, gap: space.md }}
    >
      {/* Top tab switcher */}
      <View testID="portfolio-views-tabs" style={{ flexDirection: "row", gap: space.xs }}>
        {(["portfolio", "views"] as const).map(key => {
          const active = tab === key;
          const label = key === "portfolio" ? t("entityGraph.tabPortfolio") : t("entityGraph.tabSavedViews");
          const icon = key === "portfolio" ? "LayoutDashboard" : "SlidersHorizontal";
          return (
            <Pressable
              key={key}
              testID={`portfolio-tab-${key}`}
              accessibilityRole="button"
              accessibilityLabel={label}
              accessibilityState={{ selected: active }}
              onPress={() => setTab(key)}
              style={state => {
                const { pressed, hovered } = hoverable(state);
                return {
                  flex: 1,
                  minHeight: compact ? 44 : control.md,
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: 6,
                  paddingHorizontal: space.sm,
                  borderRadius: radius.md,
                  borderWidth: hairline,
                  borderColor: active ? toneColor(theme, "accent", "line") : colors.border,
                  backgroundColor: active ? toneColor(theme, "accent", "soft") : pressed || hovered ? colors.surface2 : colors.surface1,
                };
              }}
            >
              <Icon name={icon} size={15} color={active ? toneColor(theme, "accent", "mark") : colors.foregroundMuted} />
              <Text style={{ ...NO_WRAP_LABEL, color: active ? colors.foreground : colors.foregroundMuted, fontSize: fontSize.small, fontWeight: active ? "600" : "500" }}>
                {label}
              </Text>
            </Pressable>
          );
        })}
      </View>

      {opError ? <Banner theme={theme} tone="danger" message={opError} /> : null}

      {tab === "portfolio" ? (
        <ScrollView testID="portfolio-rollup-scroll" style={{ maxHeight: compact ? 520 : 620 }} contentContainerStyle={{ gap: space.md, paddingBottom: space.md }}>
          {portfolioQuery.isPending ? (
            <View style={{ paddingVertical: space.xl, alignItems: "center" }}>
              <ActivityIndicator size="small" color={colors.foregroundMuted} />
            </View>
          ) : portfolioQuery.isError ? (
            <Banner theme={theme} tone="danger" message={portfolioQuery.error instanceof Error ? portfolioQuery.error.message : t("board.operationFailed")} />
          ) : (
            <>
              {summary ? (
                <View testID="portfolio-kpi-strip" style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
                  {[
                    { key: "projects", label: t("entityGraph.kpiProjects"), value: String(summary.totalProjects), tone: "info" as const },
                    { key: "completion", label: t("entityGraph.kpiCompletion"), value: `${summary.overallCompletionRate}%`, tone: "success" as const },
                    { key: "blocking", label: t("entityGraph.kpiBlocking"), value: String(summary.totalBlockingDecisions), tone: summary.totalBlockingDecisions > 0 ? "danger" as const : "neutral" as const },
                    { key: "evidence", label: t("entityGraph.kpiEvidence"), value: String(summary.totalEvidence), tone: "accent" as const },
                  ].map(kpi => (
                    <View
                      key={kpi.key}
                      style={{
                        flexGrow: 1,
                        flexBasis: compact ? "46%" : "22%",
                        minWidth: compact ? 130 : 110,
                        padding: space.sm,
                        borderRadius: radius.md,
                        borderWidth: hairline,
                        borderColor: toneColor(theme, kpi.tone, "line"),
                        backgroundColor: toneColor(theme, kpi.tone, "soft"),
                        gap: 2,
                      }}
                    >
                      <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{kpi.label}</Text>
                      <Text style={{ color: colors.foreground, fontSize: fontSize.title, fontWeight: "700", fontVariant: ["tabular-nums"] }}>
                        {kpi.value}
                      </Text>
                    </View>
                  ))}
                </View>
              ) : null}

              {/* Health filter chips */}
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
                {(["all", "blocked", "at_risk", "healthy"] as const).map(item => (
                  <Chip
                    key={item}
                    theme={theme}
                    selected={healthFilter === item}
                    label={item === "all" ? t("entityGraph.healthAll") : healthLabel(item)}
                    onPress={() => setHealthFilter(item)}
                  />
                ))}
              </View>

              {filteredProjects.length === 0 ? (
                <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small, paddingVertical: space.md }}>
                  {t("entityGraph.portfolioEmpty")}
                </Text>
              ) : (
                <View style={{ gap: space.sm }}>
                  {filteredProjects.map(project => {
                    const hTone = healthTone(project.health);
                    return (
                      <View
                        key={project.poolId ?? "__unassigned__"}
                        testID={`portfolio-project-${project.poolId ?? "unassigned"}`}
                        style={{
                          padding: space.sm + 2,
                          borderRadius: radius.lg,
                          borderWidth: hairline,
                          borderColor: project.health === "blocked" ? toneColor(theme, "danger", "line") : colors.border,
                          backgroundColor: colors.surface1,
                          gap: space.sm,
                        }}
                      >
                        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm, flexWrap: "wrap" }}>
                          <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, flex: 1, minWidth: 140 }}>
                            <Icon name="Folder" size={15} color={toneColor(theme, hTone, "mark")} />
                            <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: fontSize.body, fontWeight: "600", flex: 1 }}>
                              {project.poolName}
                            </Text>
                          </View>
                          <View
                            style={{
                              paddingHorizontal: space.sm,
                              paddingVertical: 2,
                              borderRadius: radius.full,
                              borderWidth: hairline,
                              borderColor: toneColor(theme, hTone, "line"),
                              backgroundColor: toneColor(theme, hTone, "soft"),
                            }}
                          >
                            <Text style={{ color: toneColor(theme, hTone, "text"), fontSize: fontSize.meta, fontWeight: "600" }}>
                              {healthLabel(project.health)}
                            </Text>
                          </View>
                        </View>

                        {/* Progress bar */}
                        <View style={{ gap: 4 }}>
                          <View style={{ height: 6, borderRadius: 3, backgroundColor: colors.surface2, overflow: "hidden" }}>
                            <View
                              style={{
                                height: "100%",
                                width: `${project.taskCounts.completionRate}%`,
                                backgroundColor: toneColor(theme, hTone, "mark"),
                              }}
                            />
                          </View>
                          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontVariant: ["tabular-nums"] }}>
                            {project.taskCounts.done}/{project.taskCounts.total} ({project.taskCounts.completionRate}%) · {t("entityGraph.kindDesign")} {project.designCounts.approved}/{project.designCounts.total} · {t("entityGraph.kindSpace")} {project.activeSpaceCount}
                            {project.healthReasons.length > 0 ? ` · ${project.healthReasons.join(" / ")}` : ""}
                          </Text>
                        </View>

                        {project.blockingDecisions.length > 0 ? (
                          <View style={{ gap: space.xs }}>
                            <Text style={{ color: toneColor(theme, "danger", "text"), fontSize: fontSize.meta, fontWeight: "600" }}>
                              {t("entityGraph.blockingDecisionsHeading")} ({project.blockingDecisions.length})
                            </Text>
                            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
                              {project.blockingDecisions.slice(0, 6).map(dec => (
                                <Pressable
                                  key={dec.uid}
                                  testID={`portfolio-decision-${dec.decisionId}`}
                                  accessibilityRole="button"
                                  accessibilityLabel={dec.title}
                                  onPress={() => { onClose(); onSelectNode(syntheticNodeForDecision(dec)); }}
                                  style={({ pressed }) => ({
                                    minHeight: compact ? 36 : 28,
                                    paddingHorizontal: space.sm,
                                    paddingVertical: 4,
                                    borderRadius: radius.md,
                                    borderWidth: hairline,
                                    borderColor: toneColor(theme, "danger", "line"),
                                    backgroundColor: pressed ? colors.surface2 : toneColor(theme, "danger", "soft"),
                                    flexDirection: "row",
                                    alignItems: "center",
                                    gap: 5,
                                    maxWidth: "100%",
                                  })}
                                >
                                  <Icon name="Scale" size={12} color={toneColor(theme, "danger", "mark")} />
                                  <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: fontSize.meta, flexShrink: 1 }}>
                                    {dec.designTitle}: {dec.title}
                                  </Text>
                                </Pressable>
                              ))}
                            </View>
                          </View>
                        ) : null}

                        {project.latestEvidence.length > 0 ? (
                          <View style={{ gap: space.xs }}>
                            <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>
                              {t("entityGraph.latestEvidenceHeading")} ({project.evidenceCount})
                            </Text>
                            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
                              {project.latestEvidence.slice(0, 4).map(ev => {
                                const target = syntheticNodeForEvidence(ev);
                                return (
                                  <Pressable
                                    key={`${ev.kind}:${ev.ref}`}
                                    accessibilityRole="button"
                                    accessibilityLabel={ev.title}
                                    onPress={() => {
                                      if (!target) return;
                                      onClose();
                                      onSelectNode(target);
                                    }}
                                    style={({ pressed }) => ({
                                      minHeight: compact ? 34 : 26,
                                      paddingHorizontal: space.sm,
                                      paddingVertical: 3,
                                      borderRadius: radius.md,
                                      borderWidth: hairline,
                                      borderColor: colors.border,
                                      backgroundColor: pressed ? colors.surface2 : colors.surface0,
                                      flexDirection: "row",
                                      alignItems: "center",
                                      gap: 4,
                                      maxWidth: "100%",
                                    })}
                                  >
                                    <Icon name={ev.kind === "report" ? "FileCheck2" : ev.kind === "baseline" ? "GitCommitHorizontal" : "CheckCircle2"} size={12} color={toneColor(theme, "success", "mark")} />
                                    <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: fontSize.meta, flexShrink: 1 }}>
                                      {ev.title}
                                    </Text>
                                  </Pressable>
                                );
                              })}
                            </View>
                          </View>
                        ) : null}
                      </View>
                    );
                  })}
                </View>
              )}
            </>
          )}
        </ScrollView>
      ) : (
        <View style={{ gap: space.sm }}>
          {/* Saved views strip: balanced wrapping grid on compact mobile so pills never collide */}
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
            {views.map(v => {
              const selected = selectedViewId === v.id;
              return (
                <View
                  key={v.id}
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 2,
                    ...(compact ? { flexGrow: 1, flexBasis: "46%" } : { flexShrink: 0 }),
                  }}
                >
                  {compact ? (
                    <Pressable
                      testID={`saved-view-preset-${v.id}`}
                      accessibilityRole="button"
                      accessibilityLabel={v.name}
                      accessibilityState={{ selected }}
                      onPress={() => applySavedView(v)}
                      style={{
                        flex: 1,
                        minHeight: 36,
                        paddingHorizontal: space.sm,
                        borderRadius: radius.md,
                        borderWidth: hairline,
                        borderColor: selected ? toneColor(theme, "accent", "line") : colors.border,
                        backgroundColor: selected ? toneColor(theme, "accent", "soft") : colors.surface1,
                        alignItems: "center",
                        justifyContent: "center",
                      }}
                    >
                      <Text numberOfLines={1} style={{ color: selected ? colors.foreground : colors.foregroundMuted, fontSize: fontSize.small, fontWeight: selected ? "600" : "500" }}>
                        {v.name}
                      </Text>
                    </Pressable>
                  ) : (
                    <Chip
                      theme={theme}
                      selected={selected}
                      label={v.name}
                      onPress={() => applySavedView(v)}
                    />
                  )}
                  {!v.builtin ? (
                    <Pressable
                      testID={`delete-saved-view-${v.id}`}
                      accessibilityRole="button"
                      accessibilityLabel={`${t("board.trash")} ${v.name}`}
                      onPress={() => { void handleDeleteView(v.id); }}
                      style={{ padding: 6 }}
                    >
                      <Icon name="X" size={12} color={colors.foregroundMuted} />
                    </Pressable>
                  ) : null}
                </View>
              );
            })}
          </View>

          {/* Search + Layout switcher */}
          <View style={{ flexDirection: compact ? "column" : "row", gap: space.xs, alignItems: compact ? "stretch" : "center" }}>
            <View style={{ flex: 1, minHeight: compact ? 44 : control.md, flexDirection: "row", alignItems: "center", gap: space.xs, paddingHorizontal: space.sm, borderRadius: radius.md, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface1 }}>
              <Icon name="Search" size={14} color={colors.foregroundMuted} />
              <TextInput
                testID="saved-views-search-input"
                value={searchQuery}
                onChangeText={val => { setSelectedViewId(null); setSearchQuery(val); }}
                placeholder={t("entityGraph.searchPlaceholder")}
                placeholderTextColor={colors.foregroundMuted}
                style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: 16 }}
              />
            </View>
            <View testID="saved-views-layout-bar" style={{ flexDirection: "row", gap: space.xs }}>
              {SAVED_VIEW_LAYOUTS.map(mode => {
                const active = layout === mode;
                const meta = LAYOUT_META[mode];
                return (
                  <Pressable
                    key={mode}
                    testID={`saved-view-layout-${mode}`}
                    accessibilityRole="button"
                    accessibilityLabel={t(meta.labelKey)}
                    accessibilityState={{ selected: active }}
                    onPress={() => setLayout(mode)}
                    style={{
                      flex: compact ? 1 : 0,
                      minHeight: compact ? 40 : control.md,
                      paddingHorizontal: space.sm,
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "center",
                      gap: 4,
                      borderRadius: radius.md,
                      borderWidth: hairline,
                      borderColor: active ? toneColor(theme, "accent", "line") : colors.border,
                      backgroundColor: active ? toneColor(theme, "accent", "soft") : colors.surface1,
                    }}
                  >
                    <Icon name={meta.icon} size={13} color={active ? toneColor(theme, "accent", "mark") : colors.foregroundMuted} />
                    <Text style={{ ...NO_WRAP_LABEL, color: active ? colors.foreground : colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: active ? "600" : "500" }}>
                      {t(meta.labelKey)}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>

          {/* Entity kind filters */}
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
            {ENTITY_NODE_KINDS.map(kind => {
              const selected = selectedKinds.includes(kind);
              if (!compact) {
                return (
                  <Chip
                    key={kind}
                    theme={theme}
                    selected={selected}
                    label={t(KIND_LABEL_KEY[kind])}
                    onPress={() => toggleKind(kind)}
                  />
                );
              }
              return (
                <Pressable
                  key={kind}
                  testID={`saved-view-kind-${kind}`}
                  accessibilityRole="button"
                  accessibilityLabel={t(KIND_LABEL_KEY[kind])}
                  accessibilityState={{ selected }}
                  onPress={() => toggleKind(kind)}
                  style={{
                    flexGrow: 1,
                    flexBasis: "30%",
                    minHeight: 34,
                    paddingHorizontal: space.sm,
                    borderRadius: radius.md,
                    borderWidth: hairline,
                    borderColor: selected ? toneColor(theme, "accent", "line") : colors.border,
                    backgroundColor: selected ? toneColor(theme, "accent", "soft") : colors.surface1,
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "center",
                    gap: 4,
                  }}
                >
                  <Icon name={KIND_ICON[kind]} size={12} color={selected ? toneColor(theme, "accent", "mark") : colors.foregroundMuted} />
                  <Text numberOfLines={1} style={{ color: selected ? colors.foreground : colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: selected ? "600" : "500" }}>
                    {t(KIND_LABEL_KEY[kind])}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          {/* Inline save view row (stacks cleanly on 390px phone to prevent edge clipping) */}
          <View style={{ flexDirection: compact ? "column" : "row", gap: space.xs, alignItems: compact ? "stretch" : "center" }}>
            <View style={{ flex: compact ? undefined : 1, minWidth: 0, minHeight: compact ? 44 : control.md, paddingHorizontal: space.sm, justifyContent: "center", borderRadius: radius.md, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface1 }}>
              <TextInput
                testID="saved-views-name-input"
                value={viewNameDraft}
                onChangeText={setViewNameDraft}
                placeholder={t("entityGraph.viewNamePlaceholder")}
                placeholderTextColor={colors.foregroundMuted}
                style={{ width: "100%", minWidth: 0, color: colors.foreground, fontSize: 16 }}
              />
            </View>
            {compact ? (
              <Pressable
                testID="saved-views-save-btn"
                accessibilityRole="button"
                accessibilityLabel={t("entityGraph.saveViewBtn")}
                accessibilityState={{ disabled: !viewNameDraft.trim() || saving }}
                disabled={!viewNameDraft.trim() || saving}
                onPress={() => { void handleSaveView(); }}
                style={({ pressed }) => ({
                  width: "100%",
                  minHeight: 44,
                  paddingHorizontal: space.md,
                  borderRadius: radius.md,
                  backgroundColor: colors.surface2,
                  borderWidth: hairline,
                  borderColor: colors.border,
                  alignItems: "center",
                  justifyContent: "center",
                  opacity: !viewNameDraft.trim() || saving ? 0.45 : pressed ? 0.8 : 1,
                })}
              >
                <Text style={{ color: colors.foreground, fontSize: fontSize.body, fontWeight: "500" }}>
                  {t("entityGraph.saveViewBtn")}
                </Text>
              </Pressable>
            ) : (
              <View style={{ flexShrink: 0 }}>
                <Button
                  theme={theme}
                  compact={false}
                  testID="saved-views-save-btn"
                  label={t("entityGraph.saveViewBtn")}
                  disabled={!viewNameDraft.trim() || saving}
                  onPress={() => { void handleSaveView(); }}
                />
              </View>
            )}
          </View>

          {/* Result surface */}
          <ScrollView testID="saved-views-results" style={{ maxHeight: compact ? 360 : 440 }} contentContainerStyle={{ gap: space.xs, paddingBottom: space.md }}>
            {viewDataQuery.isPending ? (
              <View style={{ paddingVertical: space.lg, alignItems: "center" }}>
                <ActivityIndicator size="small" color={colors.foregroundMuted} />
              </View>
            ) : viewDataQuery.isError ? (
              <Banner theme={theme} tone="danger" message={viewDataQuery.error instanceof Error ? viewDataQuery.error.message : t("board.operationFailed")} />
            ) : !viewData || viewData.items.length === 0 ? (
              <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small, paddingVertical: space.md }}>
                {t("entityGraph.viewsEmpty")}
              </Text>
            ) : layout === "list" ? (
              viewData.items.map(node => renderNodeRow(node, 0))
            ) : layout === "tree" ? (
              viewData.tree.map(entry => renderNodeRow(entry.node, Math.min(entry.depth, 5) * 16))
            ) : layout === "board" ? (
              compact ? (
                <View style={{ flexDirection: "column", gap: space.sm, alignItems: "stretch" }}>
                  {viewData.lanes.map(lane => (
                    <View
                      key={lane.key}
                      style={{
                        padding: space.xs + 2,
                        borderRadius: radius.md,
                        borderWidth: hairline,
                        borderColor: colors.border,
                        backgroundColor: colors.surface0,
                        gap: space.xs,
                      }}
                    >
                      <Text style={{ color: colors.foreground, fontSize: fontSize.meta, fontWeight: "700" }}>
                        {lane.label} ({lane.items.length})
                      </Text>
                      {lane.items.map(node => renderNodeRow(node, 0))}
                    </View>
                  ))}
                </View>
              ) : (
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator
                  contentContainerStyle={{ flexDirection: "row", gap: space.sm, alignItems: "stretch", paddingBottom: space.xs }}
                >
                  {viewData.lanes.map(lane => (
                    <View
                      key={lane.key}
                      style={{
                        width: 240,
                        flexShrink: 0,
                        padding: space.xs + 2,
                        borderRadius: radius.md,
                        borderWidth: hairline,
                        borderColor: colors.border,
                        backgroundColor: colors.surface0,
                        gap: space.xs,
                      }}
                    >
                      <Text style={{ color: colors.foreground, fontSize: fontSize.meta, fontWeight: "700" }}>
                        {lane.label} ({lane.items.length})
                      </Text>
                      {lane.items.map(node => renderNodeRow(node, 0))}
                    </View>
                  ))}
                </ScrollView>
              )
            ) : (
              <View style={{ gap: space.sm }}>
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
                  {viewData.items.map(node => (
                    <View key={node.uid} style={{ minWidth: compact ? "100%" : 280, flexGrow: 1 }}>
                      {renderNodeRow(node, 0)}
                    </View>
                  ))}
                </View>
                {viewData.edges.length > 0 ? (
                  <View style={{ gap: space.xs, paddingTop: space.xs, borderTopWidth: hairline, borderTopColor: colors.border }}>
                    <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>
                      {t("entityGraph.canvasEdgesHeading", { count: viewData.edges.length })}
                    </Text>
                    {viewData.edges.slice(0, 24).map(edge => (
                      <Text key={edge.id} numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>
                        {edge.fromUid} —[{edge.relation}]→ {edge.toUid}
                      </Text>
                    ))}
                  </View>
                ) : null}
              </View>
            )}
          </ScrollView>
        </View>
      )}
    </AdaptiveModal>
  );
}
