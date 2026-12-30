import { Icon } from "@getpaseo/plugin/client/ui";
import { useMemo, useState, type ReactNode } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import { changeMarkKey, pendingChangeOf } from "../../shared/canvas/view";
import { changeKindTone } from "../../shared/canvas/workflow-presenter";
import { fontSize, radius, space, toneColor } from "../kit";
import { useCanvasSession, useCanvasUi } from "./canvas-context";
import { CanvasCountBadge, WEB_SCROLL_Y } from "./shared-views";
import { formatReportKindLabel, splitChapterNumber } from "./use-design-workflow";

export function DesktopSidebar() {
  const session = useCanvasSession();
  const ui = useCanvasUi().desktop!;
  const {
    theme,
    t,
    isReadOnly,
    displayedView,
    groups,
    other,
    reports,
    workflow,
    openDecisionCount,
    openByArtboard,
  } = session;
  const {
    leftOpen,
    mode,
    baselineVersion,
    selectedArtboard,
    toggleLeft,
    openOverview,
    openBoard,
    selectCatalogArtboard,
    openReport,
    openAddArtboard,
  } = ui;

  const displayedArtboards = displayedView?.artboards ?? [];
  const totalArtboards = displayedArtboards.length;
  const activeReportId = mode.kind === "report" ? mode.id : null;
  const colors = theme.colors;
  const muted = colors.foregroundMuted;
  const accentText = toneColor(theme, "accent", "text");
  const accentMark = toneColor(theme, "accent", "mark");
  const warning = colors.statusWarning ?? accentText;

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
        gap: space.sm,
        minHeight: options?.compact ? 30 : 34,
        paddingHorizontal: 10,
        paddingVertical: options?.compact ? space.xs : 6,
        borderRadius: radius.md,
        backgroundColor: active ? toneColor(theme, "accent", "soft") : pressed ? colors.surface2 : "transparent",
      })}
    >
      {active ? (
        <View
          style={{
            position: "absolute" as never,
            left: space.xxs,
            width: 3,
            height: 14,
            borderRadius: space.xxs,
            backgroundColor: accentMark,
          }}
        />
      ) : null}
      {options?.leading}
      <Text
        numberOfLines={1}
        style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small, fontWeight: active ? "600" : "400" }}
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
        fontSize: fontSize.meta,
        fontWeight: active ? "700" : "600",
        fontVariant: ["tabular-nums"],
      }}
    >
      {num}
    </Text>
  );

  const commentBadge = (count: number) =>
    count > 0 ? (
      <View
        style={{
          height: 18,
          paddingHorizontal: 5,
          borderRadius: radius.sm - 1,
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: toneColor(theme, "warning", "soft"),
        }}
      >
        <Text style={{ color: toneColor(theme, "warning", "text"), fontSize: fontSize.meta, fontWeight: "600" }}>
          {t("desktopCommentBadge", { count })}
        </Text>
      </View>
    ) : null;

  const markBadge = (kind: "added" | "modified" | "deprecated") => {
    const tone = changeKindTone(kind);
    return (
      <View
        key={kind}
        style={{
          height: 18,
          paddingHorizontal: 5,
          borderRadius: radius.sm - 1,
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: toneColor(theme, tone, "soft"),
          borderWidth: 1,
          borderColor: toneColor(theme, tone, "line"),
        }}
      >
        <Text style={{ color: toneColor(theme, tone, "text"), fontSize: fontSize.meta, fontWeight: "600" }}>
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
          paddingHorizontal: leftOpen ? space.md : 0,
          borderBottomWidth: 1,
          borderBottomColor: colors.border,
        }}
      >
        {leftOpen ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, minWidth: 0 }}>
            <Text style={{ color: muted, fontSize: fontSize.meta, fontWeight: "600" }}>{t("directoryCatalog")}</Text>
            {totalArtboards > 0 ? (
              <Text style={{ color: muted, fontSize: fontSize.meta, fontVariant: ["tabular-nums"], opacity: 0.8 }}>
                {t("overviewStageMeta", { count: totalArtboards })}
              </Text>
            ) : null}
          </View>
        ) : null}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={leftOpen ? t("desktopCollapseCatalog") : t("desktopExpandCatalog")}
          onPress={toggleLeft}
          style={({ pressed }) => ({
            width: 28,
            height: 28,
            borderRadius: radius.sm,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: pressed ? colors.surface2 : "transparent",
          })}
        >
          <Icon name={leftOpen ? "PanelLeftClose" : "PanelLeftOpen"} size={16} color={muted} />
        </Pressable>
      </View>

      {leftOpen ? (
        <View style={{ flex: 1, minHeight: 0, paddingHorizontal: space.sm, paddingVertical: 10, gap: space.xxs, ...WEB_SCROLL_Y }}>
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              minHeight: 30,
              paddingHorizontal: space.sm,
              marginBottom: 6,
              borderRadius: radius.md,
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
                fontSize: fontSize.meta,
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
          {navRow("overview", t("catalogOverview"), mode.kind === "overview" && !baselineVersion, openOverview, {
            leading: (
              <Icon name="FileText" size={14} color={mode.kind === "overview" && !baselineVersion ? accentMark : muted} />
            ),
            trailing: <CanvasCountBadge theme={theme} count={openDecisionCount} tone="warning" />,
          })}

          {noSearchMatches ? (
            <View style={{ paddingHorizontal: 10, paddingVertical: 14 }}>
              <Text style={{ color: muted, fontSize: fontSize.meta }}>{t("commandPaletteEmpty")}</Text>
            </View>
          ) : null}

          {filtered.groups.length > 0 || filtered.other.length > 0 ? (
            <>
              <View style={{ height: 1, backgroundColor: colors.border, marginVertical: space.sm, marginHorizontal: 6 }} />
              <Text style={{ paddingHorizontal: 10, marginBottom: space.xs, color: muted, fontSize: fontSize.meta, fontWeight: "600" }}>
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
                  style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 30, paddingHorizontal: 10, opacity: 0.45 }}
                >
                  {stageParsed.num ? chapterIndex(stageParsed.num, false) : null}
                  <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: muted, fontSize: fontSize.small }}>
                    {stageParsed.label}
                  </Text>
                </View>
              );
            }
            if (artboards.length === 1) {
              const artboard = artboards[0]!;
              const active =
                (mode.kind === "board" || mode.kind === "present") && !baselineVersion && selectedArtboard === artboard.id;
              const artboardParsed = splitChapterNumber(artboard.title);
              const num = artboardParsed.num ?? stageParsed.num;
              const displayLabel = artboardParsed.num ? artboardParsed.label : artboard.title;
              const combinedMarks = new Set<"added" | "modified" | "deprecated">(stageOnlyMarks);
              const artboardChange = workflow ? pendingChangeOf(artboard.id, workflow.pendingChanges) : undefined;
              if (artboardChange) combinedMarks.add(artboardChange.kind);
              const artboardComments = openByArtboard.get(artboard.id) ?? 0;
              return navRow(`board:${artboard.id}`, artboard.title, active, () => selectCatalogArtboard(artboard.id), {
                displayLabel,
                leading: num ? chapterIndex(num, active) : <Icon name="Frame" size={13} color={active ? accentMark : muted} />,
                trailing:
                  combinedMarks.size > 0 || artboardComments > 0 ? (
                    <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
                      {[...combinedMarks].map((kind) => markBadge(kind))}
                      {commentBadge(artboardComments)}
                    </View>
                  ) : undefined,
              });
            }
            return (
              <View key={stage.id} style={{ gap: space.xxs, marginTop: space.sm }}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={stage.title}
                  onPress={() => {
                    const first = artboards[0]?.id;
                    if (first) selectCatalogArtboard(first);
                    else openBoard(null);
                  }}
                  style={({ pressed }) => ({
                    flexDirection: "row",
                    alignItems: "center",
                    gap: space.sm,
                    minHeight: 26,
                    paddingHorizontal: 10,
                    borderRadius: radius.sm,
                    backgroundColor: pressed ? colors.surface2 : "transparent",
                  })}
                >
                  {stageParsed.num ? chapterIndex(stageParsed.num, false) : null}
                  <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: muted, fontSize: fontSize.meta, fontWeight: "600" }}>
                    {stageParsed.label}
                  </Text>
                  {[...stageOnlyMarks].map((kind) => markBadge(kind))}
                  <Text style={{ color: muted, fontSize: fontSize.meta, fontVariant: ["tabular-nums"], opacity: 0.75 }}>
                    {artboards.length}
                  </Text>
                </Pressable>
                <View style={{ marginLeft: space.lg, paddingLeft: space.sm, borderLeftWidth: 1, borderLeftColor: colors.border, gap: space.xxs }}>
                  {artboards.map((artboard) => {
                    const active =
                      (mode.kind === "board" || mode.kind === "present") && !baselineVersion && selectedArtboard === artboard.id;
                    const change = workflow ? pendingChangeOf(artboard.id, workflow.pendingChanges) : undefined;
                    const artboardComments = openByArtboard.get(artboard.id) ?? 0;
                    return navRow(`board:${artboard.id}`, artboard.title, active, () => selectCatalogArtboard(artboard.id), {
                      compact: true,
                      trailing:
                        change || artboardComments > 0 ? (
                          <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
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
            <View style={{ gap: space.xxs, marginTop: filtered.groups.length > 0 ? space.sm : 0 }}>
              {filtered.groups.length > 0 ? (
                <Text style={{ paddingHorizontal: 10, marginBottom: space.xxs, color: muted, fontSize: fontSize.meta, fontWeight: "600" }}>
                  {t("catalogOther")}
                </Text>
              ) : null}
              {filtered.other.map((artboard) => {
                const active =
                  (mode.kind === "board" || mode.kind === "present") && !baselineVersion && selectedArtboard === artboard.id;
                const change = workflow ? pendingChangeOf(artboard.id, workflow.pendingChanges) : undefined;
                const artboardComments = openByArtboard.get(artboard.id) ?? 0;
                return navRow(`other:${artboard.id}`, artboard.title, active, () => selectCatalogArtboard(artboard.id), {
                  leading: <Icon name="Frame" size={13} color={active ? accentMark : muted} />,
                  trailing:
                    change || artboardComments > 0 ? (
                      <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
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
              <View style={{ height: 1, backgroundColor: colors.border, marginVertical: space.sm, marginHorizontal: 6 }} />
              <Text style={{ paddingHorizontal: 10, marginBottom: space.xs, color: muted, fontSize: fontSize.meta, fontWeight: "600" }}>
                {t("catalogReports", { count: filtered.reports.length })}
              </Text>
              {filtered.reports.map((report) => {
                const active = mode.kind === "report" && !baselineVersion && activeReportId === report.id;
                return navRow(`report:${report.id}`, report.title, active, () => openReport(report.id), {
                  leading: <Icon name="FileCheck2" size={14} color={active ? accentMark : muted} />,
                  trailing: (
                    <View style={{ paddingHorizontal: 5, paddingVertical: 1, borderRadius: space.xs, backgroundColor: colors.surface2 }}>
                      <Text style={{ color: muted, fontSize: fontSize.meta, fontWeight: "500" }}>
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
          style={{ flex: 1, minHeight: 0, alignItems: "center", paddingVertical: space.sm, gap: space.xs, ...WEB_SCROLL_Y }}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("catalogOverview")}
            onPress={openOverview}
            style={({ pressed }) => ({
              position: "relative" as never,
              width: 32,
              height: 32,
              borderRadius: radius.md,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: mode.kind === "overview" && !baselineVersion ? toneColor(theme, "accent", "soft") : pressed ? colors.surface2 : "transparent",
              borderWidth: 1,
              borderColor: mode.kind === "overview" && !baselineVersion ? toneColor(theme, "accent", "line") : "transparent",
            })}
          >
            <Icon name="FileText" size={15} color={mode.kind === "overview" && !baselineVersion ? accentMark : muted} />
            {openDecisionCount > 0 ? (
              <View
                style={{
                  position: "absolute" as never,
                  top: space.xs,
                  right: space.xs,
                  width: 6,
                  height: 6,
                  borderRadius: 3,
                  backgroundColor: warning,
                }}
              />
            ) : null}
          </Pressable>
          {displayedArtboards.length > 0 ? (
            <>
              <View style={{ width: 20, height: 1, backgroundColor: colors.border, marginVertical: space.xs }} />
              {displayedArtboards.map((artboard, idx) => {
                const active =
                  (mode.kind === "board" || mode.kind === "present") && !baselineVersion && selectedArtboard === artboard.id;
                const parsed = splitChapterNumber(artboard.title);
                const num = parsed.num ?? String(idx + 1).padStart(2, "0");
                const hasComments = (openByArtboard.get(artboard.id) ?? 0) > 0;
                return (
                  <Pressable
                    key={artboard.id}
                    accessibilityRole="button"
                    accessibilityLabel={artboard.title}
                    onPress={() => selectCatalogArtboard(artboard.id)}
                    style={({ pressed }) => ({
                      position: "relative" as never,
                      width: 32,
                      height: 30,
                      borderRadius: radius.sm + 1,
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
                        fontSize: fontSize.meta,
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
              <View style={{ width: 20, height: 1, backgroundColor: colors.border, marginVertical: space.xs }} />
              {reports.map((report) => {
                const active = mode.kind === "report" && !baselineVersion && activeReportId === report.id;
                return (
                  <Pressable
                    key={report.id}
                    accessibilityRole="button"
                    accessibilityLabel={report.title}
                    onPress={() => openReport(report.id)}
                    style={({ pressed }) => ({
                      width: 32,
                      height: 30,
                      borderRadius: radius.sm + 1,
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
      {!isReadOnly && openAddArtboard ? (
        <View
          style={{
            padding: leftOpen ? space.sm : 6,
            borderTopWidth: 1,
            borderTopColor: colors.border,
            alignItems: leftOpen ? "stretch" : "center",
          }}
        >
          <Pressable
            testID="canvas-add-artboard-btn"
            accessibilityRole="button"
            accessibilityLabel={t("addArtboardAction")}
            onPress={openAddArtboard}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "center",
              gap: 6,
              minHeight: 32,
              ...(leftOpen ? { paddingHorizontal: space.sm } : { width: 32 }),
              borderRadius: radius.md,
              borderWidth: 1,
              borderColor: toneColor(theme, "accent", "line"),
              backgroundColor: pressed ? colors.surface2 : toneColor(theme, "accent", "soft"),
            })}
          >
            <Icon name="Plus" size={14} color={accentMark} />
            {leftOpen ? (
              <Text numberOfLines={1} style={{ color: accentText, fontSize: fontSize.small, fontWeight: "600" }}>
                {t("addArtboardAction")}
              </Text>
            ) : null}
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}
