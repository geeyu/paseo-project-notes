import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useMemo, useState, type ReactNode } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import type { AttachedReportMeta, DesignWorkflowFile } from "../../shared/canvas/design";
import type { DesignView } from "../../shared/canvas/rpc";
import { changeMarkKey, pendingChangeOf } from "../../shared/canvas/view";
import { toneColor } from "../kit";
import { FONT } from "./desktop-report";
import { formatReportKindLabel, splitChapterNumber, type WorkflowTranslate } from "./use-design-workflow";

export interface DesktopSidebarProps {
  theme: PluginTheme;
  t: WorkflowTranslate;
  leftOpen: boolean;
  modeKind: "overview" | "present" | "board" | "demo" | "compare" | "report";
  activeReportId: string | null;
  baselineVersion: string | null;
  selectedArtboard: string | null;
  totalArtboards: number;
  displayedArtboards: readonly DesignView["artboards"][number][];
  groups: readonly { stage: DesignView["stages"][number]; artboards: readonly DesignView["artboards"][number][] }[];
  other: readonly DesignView["artboards"][number][];
  reports: readonly AttachedReportMeta[];
  workflow: DesignWorkflowFile | null;
  openDecisionCount: number;
  openByArtboard: ReadonlyMap<string, number>;
  onToggleLeft(): void;
  onOpenOverview(): void;
  onOpenPresent(): void;
  onOpenAllBoards(): void;
  onSelectArtboard(artboardId: string): void;
  onOpenReport(reportId: string): void;
}

export function DesktopSidebar({
  theme,
  t,
  leftOpen,
  modeKind,
  activeReportId,
  baselineVersion,
  selectedArtboard,
  totalArtboards,
  displayedArtboards,
  groups,
  other,
  reports,
  workflow,
  openDecisionCount,
  openByArtboard,
  onToggleLeft,
  onOpenOverview,
  onOpenPresent,
  onOpenAllBoards,
  onSelectArtboard,
  onOpenReport,
}: DesktopSidebarProps) {
  const colors = theme.colors;
  const muted = colors.foregroundMuted;
  const accentText = toneColor(theme, "accent", "text");
  const accentMark = toneColor(theme, "accent", "mark");
  const warning = colors.statusWarning ?? accentText;
  const webScrollY = { overflowY: "auto", overflowX: "hidden" } as object;
  const [searchQuery, setSearchQuery] = useState("");
  const trimmedQuery = searchQuery.trim().toLowerCase();

  const filtered = useMemo(() => {
    if (!trimmedQuery) return { groups, other, reports };
    const matches = (value: string | undefined | null) => Boolean(value && value.toLowerCase().includes(trimmedQuery));
    const nextGroups = groups
      .map((group) => {
        if (matches(group.stage.title)) return group;
        const matchedBoards = group.artboards.filter((a) => matches(a.title) || matches(a.id));
        return matchedBoards.length > 0 ? { ...group, artboards: matchedBoards } : null;
      })
      .filter((g): g is NonNullable<typeof g> => g !== null);
    const nextOther = other.filter((a) => matches(a.title) || matches(a.id));
    const nextReports = reports.filter((r) => matches(r.title) || matches(r.kind));
    return { groups: nextGroups, other: nextOther, reports: nextReports };
  }, [groups, other, reports, trimmedQuery]);

  const noSearchMatches =
    Boolean(trimmedQuery) && filtered.groups.length === 0 && filtered.other.length === 0 && filtered.reports.length === 0;

  const navRow = (
    key: string,
    label: string,
    active: boolean,
    onPress: () => void,
    options?: {
      displayLabel?: string;
      leading?: ReactNode;
      trailing?: ReactNode;
      compact?: boolean;
    },
  ) => (
    <Pressable
      key={key}
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      style={({ pressed }) => ({
        position: "relative" as never,
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        minHeight: options?.compact ? 30 : 34,
        paddingHorizontal: 10,
        paddingVertical: options?.compact ? 4 : 6,
        borderRadius: 8,
        backgroundColor: active ? toneColor(theme, "accent", "soft") : pressed ? colors.surface2 : "transparent",
      })}
    >
      {active ? (
        <View
          style={{
            position: "absolute" as never,
            left: 2,
            width: 3,
            height: 14,
            borderRadius: 2,
            backgroundColor: accentMark,
          }}
        />
      ) : null}
      {options?.leading}
      <Text
        numberOfLines={1}
        style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: FONT.small, fontWeight: active ? "600" : "400" }}
      >
        {options?.displayLabel ?? label}
      </Text>
      {options?.trailing}
    </Pressable>
  );

  const chapterIndex = (num: string, active: boolean) => (
    <Text
      style={{
        width: 18,
        color: active ? accentText : muted,
        fontSize: FONT.meta,
        fontWeight: active ? "700" : "600",
        fontVariant: ["tabular-nums"],
      }}
    >
      {num}
    </Text>
  );

  const countBadge = (count: number, tone: "warning" | "neutral" = "neutral") =>
    count > 0 ? (
      <View
        style={{
          minWidth: 20,
          height: 18,
          paddingHorizontal: 6,
          borderRadius: 9,
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: tone === "warning" ? toneColor(theme, "warning", "soft") : colors.surface2,
        }}
      >
        <Text
          style={{
            color: tone === "warning" ? toneColor(theme, "warning", "text") : muted,
            fontSize: FONT.meta,
            fontWeight: "600",
            fontVariant: ["tabular-nums"],
          }}
        >
          {count}
        </Text>
      </View>
    ) : null;

  const commentBadge = (count: number) =>
    count > 0 ? (
      <View
        style={{
          height: 18,
          paddingHorizontal: 5,
          borderRadius: 5,
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: toneColor(theme, "warning", "soft"),
        }}
      >
        <Text style={{ color: toneColor(theme, "warning", "text"), fontSize: FONT.meta, fontWeight: "600" }}>
          {t("desktopCommentBadge", { count })}
        </Text>
      </View>
    ) : null;

  const markBadge = (kind: "added" | "modified" | "deprecated") => {
    const tone = kind === "added" ? "success" : kind === "deprecated" ? "danger" : "info";
    return (
      <View
        key={kind}
        style={{
          height: 18,
          paddingHorizontal: 5,
          borderRadius: 5,
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: toneColor(theme, tone, "soft"),
          borderWidth: 1,
          borderColor: toneColor(theme, tone, "line"),
        }}
      >
        <Text style={{ color: toneColor(theme, tone, "text"), fontSize: FONT.meta, fontWeight: "600" }}>
          {t(changeMarkKey(kind))}
        </Text>
      </View>
    );
  };

  return (
    <View
      style={{
        width: leftOpen ? 268 : 44,
        borderRightWidth: 1,
        borderRightColor: colors.border,
        backgroundColor: colors.surface1,
      }}
    >
      <View
        style={{
          height: 44,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: leftOpen ? "space-between" : "center",
          paddingHorizontal: leftOpen ? 12 : 0,
          borderBottomWidth: 1,
          borderBottomColor: colors.border,
        }}
      >
        {leftOpen ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, minWidth: 0 }}>
            <Text style={{ color: muted, fontSize: FONT.meta, fontWeight: "600" }}>{t("directoryCatalog")}</Text>
            {totalArtboards > 0 ? (
              <Text style={{ color: muted, fontSize: FONT.meta, fontVariant: ["tabular-nums"], opacity: 0.8 }}>
                {t("overviewStageMeta", { count: totalArtboards })}
              </Text>
            ) : null}
          </View>
        ) : null}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={leftOpen ? t("desktopCollapseCatalog") : t("desktopExpandCatalog")}
          onPress={onToggleLeft}
          style={({ pressed }) => ({
            width: 28,
            height: 28,
            borderRadius: 6,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: pressed ? colors.surface2 : "transparent",
          })}
        >
          <Icon name={leftOpen ? "PanelLeftClose" : "PanelLeftOpen"} size={16} color={muted} />
        </Pressable>
      </View>

      {leftOpen ? (
        <View style={{ flex: 1, minHeight: 0, paddingHorizontal: 8, paddingVertical: 10, gap: 2, ...webScrollY }}>
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              minHeight: 30,
              paddingHorizontal: 8,
              marginBottom: 6,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: colors.border,
              backgroundColor: colors.surface0,
            }}
          >
            <Icon name="Search" size={13} color={muted} />
            <TextInput
              testID="sidebar-search-input"
              accessibilityLabel={t("sidebarSearchPlaceholder")}
              placeholder={t("sidebarSearchPlaceholder")}
              placeholderTextColor={muted}
              value={searchQuery}
              onChangeText={setSearchQuery}
              style={{
                flex: 1,
                minWidth: 0,
                minHeight: 26,
                color: colors.foreground,
                fontSize: FONT.meta,
                outlineStyle: "none" as never,
              }}
            />
            {searchQuery ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("cancel")}
                onPress={() => setSearchQuery("")}
                style={{ width: 20, height: 20, alignItems: "center", justifyContent: "center" }}
              >
                <Icon name="X" size={12} color={muted} />
              </Pressable>
            ) : null}
          </View>
          {navRow("overview", t("catalogOverview"), modeKind === "overview" && !baselineVersion, onOpenOverview, {
            leading: (
              <Icon name="FileText" size={14} color={modeKind === "overview" && !baselineVersion ? accentMark : muted} />
            ),
            trailing: countBadge(openDecisionCount, "warning"),
          })}
          {navRow("present", t("desktopPresentMode"), modeKind === "present" && !baselineVersion, onOpenPresent, {
            leading: (
              <Icon
                name="Presentation"
                size={14}
                color={modeKind === "present" && !baselineVersion ? accentMark : muted}
              />
            ),
          })}
          {navRow(
            "all",
            t("desktopAllArtboards"),
            modeKind === "board" && !baselineVersion && selectedArtboard === null,
            onOpenAllBoards,
            {
              leading: (
                <Icon
                  name="LayoutGrid"
                  size={14}
                  color={modeKind === "board" && !baselineVersion && selectedArtboard === null ? accentMark : muted}
                />
              ),
            },
          )}

          {noSearchMatches ? (
            <View style={{ paddingHorizontal: 10, paddingVertical: 14 }}>
              <Text style={{ color: muted, fontSize: FONT.meta }}>{t("commandPaletteEmpty")}</Text>
            </View>
          ) : null}

          {filtered.groups.length > 0 || filtered.other.length > 0 ? (
            <>
              <View style={{ height: 1, backgroundColor: colors.border, marginVertical: 8, marginHorizontal: 6 }} />
              <Text style={{ paddingHorizontal: 10, marginBottom: 4, color: muted, fontSize: FONT.meta, fontWeight: "600" }}>
                {t("overviewStagesTitle")}
              </Text>
            </>
          ) : null}

          {filtered.groups.map(({ stage, artboards }) => {
            const stageParsed = splitChapterNumber(stage.title);
            const stageOnlyMarks = new Set<"added" | "modified" | "deprecated">();
            for (const change of workflow?.pendingChanges ?? []) {
              if (change.stageId === stage.id && !change.artboardId) stageOnlyMarks.add(change.kind);
            }
            if (artboards.length === 0) {
              return (
                <View
                  key={stage.id}
                  style={{ flexDirection: "row", alignItems: "center", gap: 8, minHeight: 30, paddingHorizontal: 10, opacity: 0.45 }}
                >
                  {stageParsed.num ? chapterIndex(stageParsed.num, false) : null}
                  <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: muted, fontSize: FONT.small }}>
                    {stageParsed.label}
                  </Text>
                </View>
              );
            }
            if (artboards.length === 1) {
              const artboard = artboards[0]!;
              const active =
                (modeKind === "board" || modeKind === "present") && !baselineVersion && selectedArtboard === artboard.id;
              const artboardParsed = splitChapterNumber(artboard.title);
              const num = artboardParsed.num ?? stageParsed.num;
              const displayLabel = artboardParsed.num ? artboardParsed.label : artboard.title;
              const combinedMarks = new Set<"added" | "modified" | "deprecated">(stageOnlyMarks);
              const artboardChange = workflow ? pendingChangeOf(artboard.id, workflow.pendingChanges) : undefined;
              if (artboardChange) combinedMarks.add(artboardChange.kind);
              const artboardComments = openByArtboard.get(artboard.id) ?? 0;
              return navRow(`board:${artboard.id}`, artboard.title, active, () => onSelectArtboard(artboard.id), {
                displayLabel,
                leading: num ? chapterIndex(num, active) : <Icon name="Frame" size={13} color={active ? accentMark : muted} />,
                trailing:
                  combinedMarks.size > 0 || artboardComments > 0 ? (
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                      {[...combinedMarks].map((kind) => markBadge(kind))}
                      {commentBadge(artboardComments)}
                    </View>
                  ) : undefined,
              });
            }
            return (
              <View key={stage.id} style={{ gap: 2, marginTop: 8 }}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={stage.title}
                  onPress={() => {
                    const first = artboards[0]?.id;
                    if (first) onSelectArtboard(first);
                    else onOpenAllBoards();
                  }}
                  style={({ pressed }) => ({
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 8,
                    minHeight: 26,
                    paddingHorizontal: 10,
                    borderRadius: 6,
                    backgroundColor: pressed ? colors.surface2 : "transparent",
                  })}
                >
                  {stageParsed.num ? chapterIndex(stageParsed.num, false) : null}
                  <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: muted, fontSize: FONT.meta, fontWeight: "600" }}>
                    {stageParsed.label}
                  </Text>
                  {[...stageOnlyMarks].map((kind) => markBadge(kind))}
                  <Text style={{ color: muted, fontSize: FONT.meta, fontVariant: ["tabular-nums"], opacity: 0.75 }}>
                    {artboards.length}
                  </Text>
                </Pressable>
                <View style={{ marginLeft: 16, paddingLeft: 8, borderLeftWidth: 1, borderLeftColor: colors.border, gap: 2 }}>
                  {artboards.map((artboard) => {
                    const active =
                      (modeKind === "board" || modeKind === "present") && !baselineVersion && selectedArtboard === artboard.id;
                    const change = workflow ? pendingChangeOf(artboard.id, workflow.pendingChanges) : undefined;
                    const artboardComments = openByArtboard.get(artboard.id) ?? 0;
                    return navRow(`board:${artboard.id}`, artboard.title, active, () => onSelectArtboard(artboard.id), {
                      compact: true,
                      trailing:
                        change || artboardComments > 0 ? (
                          <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                            {change ? markBadge(change.kind) : null}
                            {commentBadge(artboardComments)}
                          </View>
                        ) : undefined,
                    });
                  })}
                </View>
              </View>
            );
          })}

          {filtered.other.length > 0 ? (
            <View style={{ gap: 2, marginTop: filtered.groups.length > 0 ? 8 : 0 }}>
              {filtered.groups.length > 0 ? (
                <Text style={{ paddingHorizontal: 10, marginBottom: 2, color: muted, fontSize: FONT.meta, fontWeight: "600" }}>
                  {t("catalogOther")}
                </Text>
              ) : null}
              {filtered.other.map((artboard) => {
                const active =
                  (modeKind === "board" || modeKind === "present") && !baselineVersion && selectedArtboard === artboard.id;
                const change = workflow ? pendingChangeOf(artboard.id, workflow.pendingChanges) : undefined;
                const artboardComments = openByArtboard.get(artboard.id) ?? 0;
                return navRow(`other:${artboard.id}`, artboard.title, active, () => onSelectArtboard(artboard.id), {
                  leading: <Icon name="Frame" size={13} color={active ? accentMark : muted} />,
                  trailing:
                    change || artboardComments > 0 ? (
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                        {change ? markBadge(change.kind) : null}
                        {commentBadge(artboardComments)}
                      </View>
                    ) : undefined,
                });
              })}
            </View>
          ) : null}

          {filtered.reports.length > 0 ? (
            <>
              <View style={{ height: 1, backgroundColor: colors.border, marginVertical: 8, marginHorizontal: 6 }} />
              <Text style={{ paddingHorizontal: 10, marginBottom: 4, color: muted, fontSize: FONT.meta, fontWeight: "600" }}>
                {t("catalogReports", { count: filtered.reports.length })}
              </Text>
              {filtered.reports.map((report) => {
                const active = modeKind === "report" && !baselineVersion && activeReportId === report.id;
                return navRow(`report:${report.id}`, report.title, active, () => onOpenReport(report.id), {
                  leading: <Icon name="FileCheck2" size={14} color={active ? accentMark : muted} />,
                  trailing: (
                    <View style={{ paddingHorizontal: 5, paddingVertical: 1, borderRadius: 4, backgroundColor: colors.surface2 }}>
                      <Text style={{ color: muted, fontSize: FONT.meta, fontWeight: "500" }}>
                        {formatReportKindLabel(report.kind, t)}
                      </Text>
                    </View>
                  ),
                });
              })}
            </>
          ) : null}
        </View>
      ) : (
        <View
          testID="collapsed-catalog-rail"
          style={{ flex: 1, minHeight: 0, alignItems: "center", paddingVertical: 8, gap: 4, ...webScrollY }}
        >
          {[
            {
              key: "rail-overview",
              label: t("catalogOverview"),
              icon: "FileText" as const,
              active: modeKind === "overview" && !baselineVersion,
              dot: openDecisionCount > 0,
              onPress: onOpenOverview,
            },
            {
              key: "rail-present",
              label: t("desktopPresentMode"),
              icon: "Presentation" as const,
              active: modeKind === "present" && !baselineVersion,
              dot: false,
              onPress: onOpenPresent,
            },
            {
              key: "rail-all",
              label: t("desktopAllArtboards"),
              icon: "LayoutGrid" as const,
              active: modeKind === "board" && !baselineVersion && selectedArtboard === null,
              dot: false,
              onPress: onOpenAllBoards,
            },
          ].map((item) => (
            <Pressable
              key={item.key}
              accessibilityRole="button"
              accessibilityLabel={item.label}
              onPress={item.onPress}
              style={({ pressed }) => ({
                position: "relative" as never,
                width: 32,
                height: 32,
                borderRadius: 8,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: item.active ? toneColor(theme, "accent", "soft") : pressed ? colors.surface2 : "transparent",
                borderWidth: 1,
                borderColor: item.active ? toneColor(theme, "accent", "line") : "transparent",
              })}
            >
              <Icon name={item.icon} size={15} color={item.active ? accentMark : muted} />
              {item.dot ? (
                <View
                  style={{
                    position: "absolute" as never,
                    top: 4,
                    right: 4,
                    width: 6,
                    height: 6,
                    borderRadius: 3,
                    backgroundColor: warning,
                  }}
                />
              ) : null}
            </Pressable>
          ))}
          {displayedArtboards.length > 0 ? (
            <>
              <View style={{ width: 20, height: 1, backgroundColor: colors.border, marginVertical: 4 }} />
              {displayedArtboards.map((artboard, idx) => {
                const active =
                  (modeKind === "board" || modeKind === "present") && !baselineVersion && selectedArtboard === artboard.id;
                const parsed = splitChapterNumber(artboard.title);
                const num = parsed.num ?? String(idx + 1).padStart(2, "0");
                const hasComments = (openByArtboard.get(artboard.id) ?? 0) > 0;
                return (
                  <Pressable
                    key={artboard.id}
                    accessibilityRole="button"
                    accessibilityLabel={artboard.title}
                    onPress={() => onSelectArtboard(artboard.id)}
                    style={({ pressed }) => ({
                      position: "relative" as never,
                      width: 32,
                      height: 30,
                      borderRadius: 7,
                      alignItems: "center",
                      justifyContent: "center",
                      backgroundColor: active ? toneColor(theme, "accent", "soft") : pressed ? colors.surface2 : "transparent",
                      borderWidth: 1,
                      borderColor: active ? toneColor(theme, "accent", "line") : "transparent",
                    })}
                  >
                    <Text
                      style={{
                        color: active ? accentText : muted,
                        fontSize: FONT.meta,
                        fontWeight: "700",
                        fontVariant: ["tabular-nums"],
                      }}
                    >
                      {num}
                    </Text>
                    {hasComments ? (
                      <View
                        style={{
                          position: "absolute" as never,
                          top: 3,
                          right: 3,
                          width: 5,
                          height: 5,
                          borderRadius: 2.5,
                          backgroundColor: warning,
                        }}
                      />
                    ) : null}
                  </Pressable>
                );
              })}
            </>
          ) : null}
          {reports.length > 0 ? (
            <>
              <View style={{ width: 20, height: 1, backgroundColor: colors.border, marginVertical: 4 }} />
              {reports.map((report) => {
                const active = modeKind === "report" && !baselineVersion && activeReportId === report.id;
                return (
                  <Pressable
                    key={report.id}
                    accessibilityRole="button"
                    accessibilityLabel={report.title}
                    onPress={() => onOpenReport(report.id)}
                    style={({ pressed }) => ({
                      width: 32,
                      height: 30,
                      borderRadius: 7,
                      alignItems: "center",
                      justifyContent: "center",
                      backgroundColor: active ? toneColor(theme, "accent", "soft") : pressed ? colors.surface2 : "transparent",
                      borderWidth: 1,
                      borderColor: active ? toneColor(theme, "accent", "line") : "transparent",
                    })}
                  >
                    <Icon name="FileCheck2" size={14} color={active ? accentMark : muted} />
                  </Pressable>
                );
              })}
            </>
          ) : null}
        </View>
      )}
    </View>
  );
}
