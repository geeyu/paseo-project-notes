import { Icon } from "@getpaseo/plugin/client/ui";
import { Pressable, Text, View } from "react-native";
import {
  backdropColor,
  elevationStyle,
  fontSize,
  radius,
  SingleLineText,
  space,
  toneColor,
} from "../kit";
import { needsMacTrafficLightPadding } from "../platform/capabilities";
import { KEY_SCOPE_PRIORITY, useKeyScope } from "../platform/key-scope";
import { useCanvasSession, useCanvasUi } from "./canvas-context";
import { CanvasConfirmBody, CanvasCountBadge } from "./shared-views";
import { formatShortTime } from "./use-design-workflow";

export type { DesktopMoreItem } from "./canvas-context";

export function DesktopTopbar() {
  const session = useCanvasSession();
  const uiCtx = useCanvasUi();
  const ui = uiCtx.desktop!;
  const {
    theme,
    t,
    title,
    statusLabel,
    statusTone,
    workflow,
    versionNodes,
    manifest,
    displayedView,
    openComments,
    snapshotRounds,
    primaryAction: primary,
    actionBusy,
    actionError,
    gateResult,
  } = session;
  const {
    mode,
    baselineVersion,
    baselineLabel,
    baselineMenuOpen,
    drawerOpen,
    drawerTab,
    moreOpen,
    moreItems,
    notice,
    publishedUrl,
    publishedDemoUrl,
    fullscreen,
    onToggleFullscreen,
    onClose,
    closeMenus,
    toggleBaselineMenu,
    setBaselineVersion,
    setMode,
    openCompare,
    openOverview,
    openPresent,
    openBoard,
    openDemo,
    selectedArtboard,
    openCommandPalette,
    toggleGate,
    toggleDrawer,
    share,
    toggleMore,
    copyUrl,
    openShareUrl,
    dismissNotice,
  } = ui;

  const menuOpen = baselineMenuOpen || moreOpen;
  useKeyScope(
    KEY_SCOPE_PRIORITY.POPOVER,
    (event) => {
      if (event.key !== "Escape") return false;
      event.preventDefault();
      event.stopPropagation();
      closeMenus();
      return true;
    },
    menuOpen,
  );

  const colors = theme.colors;
  const muted = colors.foregroundMuted;
  const accentText = toneColor(theme, "accent", "text");
  const accentMark = toneColor(theme, "accent", "mark");
  const accentSoft = toneColor(theme, "accent", "soft");
  const accentLine = toneColor(theme, "accent", "line");
  const success = colors.statusSuccess ?? accentText;
  const danger = colors.statusDanger ?? accentText;
  const topBarPadding = needsMacTrafficLightPadding(fullscreen)
    ? { paddingLeft: 80, paddingRight: 14 }
    : { paddingHorizontal: 14 };
  const dropdownShadow = elevationStyle("md", theme);
  const compactBaselineLabel = baselineLabel.split(" · ")[0] ?? baselineLabel;
  const hasManifest = Boolean(manifest);
  const hasArtboards = Boolean(displayedView && displayedView.artboards.length > 0);
  const drawerGateActive = drawerOpen && drawerTab === "gate";

  const onSelectBaseline = (version: string | null, openInPresent?: boolean) => {
    setBaselineVersion(version);
    if (openInPresent) setMode({ kind: "present" });
    else if (mode.kind === "compare") setMode({ kind: mode.returnTo });
    closeMenus();
  };

  const onSelectMode = (next: "overview" | "present" | "board" | "demo") => {
    if (next === "overview") openOverview();
    else if (next === "present") openPresent();
    else if (next === "board") openBoard(selectedArtboard);
    else openDemo(selectedArtboard);
  };

  return (
    <>
      {menuOpen ? (
        <Pressable
          testID="topbar-menu-backdrop"
          accessibilityRole="button"
          accessibilityLabel={t("close")}
          onPress={closeMenus}
          style={{ position: "absolute" as never, top: 0, right: 0, bottom: 0, left: 0, zIndex: 45 }}
        />
      ) : null}
      <View
        style={{
          position: "relative" as never,
          zIndex: 50,
          overflow: "visible" as never,
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          minHeight: 50,
          ...topBarPadding,
          borderBottomWidth: 1,
          borderBottomColor: colors.border,
          backgroundColor: colors.surface1,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 1, minWidth: 120 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 1, minWidth: 0, overflow: "hidden" }}>
            <Icon name="Palette" size={16} color={accentMark} />
            <Text
              numberOfLines={1}
              style={{ flexShrink: 1, minWidth: 0, maxWidth: 220, color: colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}
            >
              {title}
            </Text>
          </View>
          {statusLabel ? (
            <View
              style={{
                flexShrink: 0,
                paddingHorizontal: 7,
                paddingVertical: space.xxs,
                borderRadius: radius.full,
                backgroundColor: toneColor(theme, statusTone, "soft"),
                borderWidth: 1,
                borderColor: toneColor(theme, statusTone, "line"),
              }}
            >
              <SingleLineText style={{ color: toneColor(theme, statusTone, "text"), fontSize: fontSize.meta, fontWeight: "600" }}>
                {statusLabel}
              </SingleLineText>
            </View>
          ) : null}
          {workflow ? (
            <View style={{ position: "relative" as never, flexShrink: 0, zIndex: baselineMenuOpen ? 60 : 1 }}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("desktopBaselinePicker")}
                onPress={toggleBaselineMenu}
                style={{
                  flexShrink: 0,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 3,
                  minHeight: 30,
                  maxWidth: 180,
                  paddingHorizontal: 7,
                  borderRadius: radius.md,
                  borderWidth: 1,
                  borderColor: baselineVersion || baselineMenuOpen ? colors.accent : colors.border,
                  backgroundColor: colors.surface0,
                }}
              >
                <Text
                  numberOfLines={1}
                  style={{ flexShrink: 1, minWidth: 0, color: baselineVersion ? accentText : colors.foreground, fontSize: fontSize.meta, fontWeight: "600" }}
                >
                  {compactBaselineLabel}
                </Text>
                <Icon name="ChevronDown" size={13} color={muted} />
              </Pressable>
              {baselineMenuOpen ? (
                <View
                  testID="baseline-dropdown"
                  style={[
                    {
                      position: "absolute" as never,
                      top: 36,
                      left: 0,
                      minWidth: 288,
                      padding: 6,
                      gap: space.xxs,
                      borderRadius: radius.lg,
                      borderWidth: 1,
                      borderColor: colors.border,
                      backgroundColor: colors.surface1,
                      zIndex: 60,
                    },
                    dropdownShadow,
                  ]}
                >
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t("desktopBaselineWorkingOption", { version: workflow.workingVersion })}
                    onPress={() => onSelectBaseline(null)}
                    style={{
                      paddingHorizontal: 10,
                      minHeight: 32,
                      justifyContent: "center",
                      borderRadius: radius.sm,
                      backgroundColor: baselineVersion === null ? colors.surface2 : "transparent",
                    }}
                  >
                    <Text
                      style={{
                        color: colors.foreground,
                        fontSize: fontSize.small,
                        fontWeight: baselineVersion === null ? "600" : "400",
                      }}
                    >
                      {t("desktopBaselineWorkingOption", { version: workflow.workingVersion })}
                    </Text>
                  </Pressable>
                  {(workflow.versions?.length && versionNodes
                    ? [...versionNodes].reverse().map((node) => ({
                        id: node.id,
                        version: node.label,
                        text: node.branch && node.branch !== "main" ? `${node.label} (${node.branch})` : node.label,
                      }))
                    : [...workflow.baselines].reverse().map((b) => ({
                        id: b.version,
                        version: b.version,
                        text: t("desktopBaselineOption", { version: b.version }),
                      }))
                  ).map((item) => (
                    <View
                      key={item.id}
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        gap: space.xs,
                        borderRadius: radius.sm,
                        backgroundColor: baselineVersion === item.id ? colors.surface2 : "transparent",
                      }}
                    >
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={t("desktopBaselineOption", { version: item.version })}
                        onPress={() => onSelectBaseline(item.id)}
                        style={{ flex: 1, minWidth: 0, paddingHorizontal: 10, minHeight: 32, justifyContent: "center" }}
                      >
                        <Text
                          numberOfLines={1}
                          style={{
                            flexShrink: 1,
                            minWidth: 0,
                            color: colors.foreground,
                            fontSize: fontSize.small,
                            fontWeight: baselineVersion === item.id ? "600" : "400",
                          }}
                        >
                          {item.text}
                        </Text>
                      </Pressable>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={t("compareSelectBaseline", { version: item.version })}
                        onPress={() => openCompare(item.id)}
                        style={({ pressed }) => ({
                          flexShrink: 0,
                          minHeight: 24,
                          paddingHorizontal: 7,
                          marginRight: space.xs,
                          justifyContent: "center",
                          borderRadius: radius.sm,
                          borderWidth: 1,
                          borderColor: accentLine,
                          backgroundColor: pressed ? colors.surface2 : accentSoft,
                        })}
                      >
                        <SingleLineText style={{ color: accentText, fontSize: fontSize.meta, fontWeight: "600" }}>
                          {t("compareSelectBaseline", { version: item.version })}
                        </SingleLineText>
                      </Pressable>
                    </View>
                  ))}
                  {snapshotRounds.length > 0 ? (
                    <>
                      <View style={{ height: 1, backgroundColor: colors.border, marginVertical: space.xs, marginHorizontal: 6 }} />
                      <Text style={{ paddingHorizontal: 10, paddingVertical: space.xxs, color: muted, fontSize: fontSize.meta, fontWeight: "600" }}>
                        {t("desktopBaselineRevisionsHeading")}
                      </Text>
                      {snapshotRounds.slice(0, 6).map((round) => {
                        const snapId = round.snapshot!.id;
                        const optionLabel = t("desktopRevisionOption", {
                          round: round.round,
                          time: formatShortTime(round.at),
                        });
                        return (
                          <Pressable
                            key={snapId}
                            accessibilityRole="button"
                            accessibilityLabel={optionLabel}
                            onPress={() => onSelectBaseline(snapId, true)}
                            style={{
                              paddingHorizontal: 10,
                              minHeight: 32,
                              justifyContent: "center",
                              borderRadius: radius.sm,
                              backgroundColor: baselineVersion === snapId ? colors.surface2 : "transparent",
                            }}
                          >
                            <Text
                              numberOfLines={1}
                              style={{
                                color: colors.foreground,
                                fontSize: fontSize.small,
                                fontWeight: baselineVersion === snapId ? "600" : "400",
                              }}
                            >
                              {optionLabel}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </>
                  ) : null}
                </View>
              ) : null}
            </View>
          ) : null}
        </View>

        <View style={{ flex: 1, minWidth: space.xs }} />

        <View
          testID="topbar-mode-segment"
          style={{
            flexShrink: 0,
            flexDirection: "row",
            alignItems: "center",
            gap: space.xxs,
            padding: space.xxs,
            borderRadius: radius.md,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: colors.surface0,
          }}
        >
          {(
            [
              { key: "overview" as const, label: t("modeOverviewShort"), icon: "FileText", disabled: false },
              { key: "present" as const, label: t("modePresentShort"), icon: "Presentation", disabled: false },
              { key: "board" as const, label: t("modeBoardShort"), icon: "LayoutGrid", disabled: false },
              { key: "demo" as const, label: t("desktopDemoShort"), icon: "Play", disabled: !hasArtboards },
            ]
          ).map((seg) => {
            const active = mode.kind === seg.key && !baselineVersion;
            return (
              <Pressable
                key={seg.key}
                accessibilityRole="button"
                accessibilityLabel={seg.label}
                accessibilityState={{ selected: active, disabled: seg.disabled }}
                disabled={seg.disabled}
                onPress={() => {
                  closeMenus();
                  onSelectMode(seg.key);
                }}
                style={({ pressed }) => ({
                  flexShrink: 0,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: space.xs,
                  minHeight: 26,
                  paddingHorizontal: 7,
                  borderRadius: radius.sm,
                  backgroundColor: active ? accentSoft : pressed ? colors.surface2 : "transparent",
                  opacity: seg.disabled ? 0.45 : 1,
                })}
              >
                <Icon name={seg.icon} size={13} color={active ? accentMark : muted} />
                <SingleLineText style={{ color: active ? accentText : colors.foreground, fontSize: fontSize.meta, fontWeight: active ? "600" : "500" }}>
                  {seg.label}
                </SingleLineText>
              </Pressable>
            );
          })}
          {mode.kind === "compare" ? (
            <View
              testID="topbar-mode-compare-pill"
              style={{
                flexShrink: 0,
                flexDirection: "row",
                alignItems: "center",
                gap: space.xs,
                minHeight: 26,
                paddingHorizontal: 7,
                borderRadius: radius.sm,
                backgroundColor: accentSoft,
              }}
            >
              <Icon name="GitCompare" size={13} color={accentMark} />
              <SingleLineText style={{ color: accentText, fontSize: fontSize.meta, fontWeight: "600" }}>
                {t("modeCompareShort")}
              </SingleLineText>
            </View>
          ) : null}
        </View>

        <View style={{ flex: 1, minWidth: space.xs }} />

        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 0 }}>
          {actionBusy ? <SingleLineText style={{ color: muted, fontSize: fontSize.meta }}>{t("loading")}</SingleLineText> : null}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={primary.label}
            disabled={primary.disabled || !workflow}
            onPress={() => {
              closeMenus();
              primary.onPress();
            }}
            style={{
              flexShrink: 0,
              minHeight: 30,
              justifyContent: "center",
              paddingHorizontal: 11,
              borderRadius: radius.md,
              backgroundColor: colors.accent,
              opacity: primary.disabled || !workflow ? 0.5 : 1,
            }}
          >
            <SingleLineText style={{ color: colors.accentForeground, fontSize: fontSize.small, fontWeight: "600" }}>
              {primary.label}
            </SingleLineText>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("desktopDrawerToggle")}
            onPress={toggleDrawer}
            style={{
              flexShrink: 0,
              flexDirection: "row",
              alignItems: "center",
              gap: space.xs,
              minHeight: 30,
              paddingHorizontal: space.sm,
              borderRadius: radius.md,
              borderWidth: 1,
              borderColor: drawerOpen ? colors.accent : colors.border,
              backgroundColor: drawerOpen ? colors.surface2 : colors.surface1,
            }}
          >
            <SingleLineText style={{ color: colors.foreground, fontSize: fontSize.meta, fontWeight: "600" }}>
              {t("desktopDrawerToggle")}
            </SingleLineText>
            <CanvasCountBadge theme={theme} count={openComments.length} tone="warning" />
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("desktopShare")}
            accessibilityState={{ disabled: !hasManifest || actionBusy !== null }}
            disabled={!hasManifest || actionBusy !== null}
            onPress={share}
            style={({ pressed }) => ({
              flexShrink: 0,
              minHeight: 30,
              minWidth: 30,
              alignItems: "center",
              justifyContent: "center",
              paddingHorizontal: 7,
              borderRadius: radius.md,
              borderWidth: 1,
              borderColor: colors.border,
              backgroundColor: pressed ? colors.surface2 : colors.surface1,
              opacity: !hasManifest || actionBusy !== null ? 0.5 : 1,
            })}
          >
            <Icon name="Share2" size={14} color={accentText} />
          </Pressable>
          <View style={{ position: "relative" as never, flexShrink: 0, zIndex: moreOpen ? 60 : 1 }}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("more")}
              onPress={toggleMore}
              style={{
                position: "relative" as never,
                flexShrink: 0,
                minHeight: 30,
                minWidth: 30,
                alignItems: "center",
                justifyContent: "center",
                borderRadius: radius.md,
                borderWidth: 1,
                borderColor: moreOpen ? colors.accent : colors.border,
                backgroundColor: colors.surface1,
              }}
            >
              <Icon name="MoreHorizontal" size={16} color={colors.foregroundMuted} />
              {gateResult && !gateResult.passed ? (
                <View
                  style={{
                    position: "absolute" as never,
                    top: space.xs,
                    right: space.xs,
                    width: 6,
                    height: 6,
                    borderRadius: 3,
                    backgroundColor: danger,
                  }}
                />
              ) : null}
            </Pressable>
            {moreOpen ? (
              <View
                testID="more-dropdown"
                style={[
                  {
                    position: "absolute" as never,
                    top: 36,
                    right: 0,
                    minWidth: 212,
                    padding: 6,
                    gap: space.xxs,
                    borderRadius: radius.lg,
                    borderWidth: 1,
                    borderColor: colors.border,
                    backgroundColor: colors.surface1,
                    zIndex: 60,
                  },
                  dropdownShadow,
                ]}
              >
                <Pressable
                  testID="more-command-palette-item"
                  accessibilityRole="button"
                  accessibilityLabel={t("commandPaletteOpen")}
                  onPress={() => {
                    closeMenus();
                    openCommandPalette();
                  }}
                  style={({ pressed }) => ({
                    flexDirection: "row",
                    alignItems: "center",
                    gap: space.sm,
                    paddingHorizontal: 10,
                    minHeight: 34,
                    borderRadius: radius.sm,
                    backgroundColor: pressed ? colors.surface2 : "transparent",
                  })}
                >
                  <Icon name="Search" size={14} color={muted} />
                  <SingleLineText style={{ flex: 1, color: colors.foreground, fontSize: fontSize.small, fontWeight: "500" }}>
                    {t("commandPaletteOpen")}
                  </SingleLineText>
                </Pressable>
                <Pressable
                  testID="more-gate-item"
                  accessibilityRole="button"
                  accessibilityLabel={t("desktopGateShort")}
                  disabled={!hasManifest || actionBusy !== null}
                  onPress={() => {
                    closeMenus();
                    toggleGate();
                  }}
                  style={({ pressed }) => ({
                    flexDirection: "row",
                    alignItems: "center",
                    gap: space.sm,
                    paddingHorizontal: 10,
                    minHeight: 34,
                    borderRadius: radius.sm,
                    backgroundColor: drawerGateActive
                      ? toneColor(theme, gateResult?.passed === false ? "danger" : "accent", "soft")
                      : pressed
                        ? colors.surface2
                        : "transparent",
                    opacity: !hasManifest || actionBusy !== null ? 0.5 : 1,
                  })}
                >
                  <Icon name="ShieldCheck" size={14} color={gateResult ? (gateResult.passed ? success : danger) : muted} />
                  <SingleLineText style={{ flex: 1, color: gateResult && !gateResult.passed ? danger : colors.foreground, fontSize: fontSize.small, fontWeight: "500" }}>
                    {t("desktopGateShort")}
                  </SingleLineText>
                  {gateResult ? (
                    <View
                      style={{
                        flexShrink: 0,
                        minWidth: 18,
                        height: 18,
                        paddingHorizontal: 5,
                        borderRadius: radius.full,
                        alignItems: "center",
                        justifyContent: "center",
                        backgroundColor: gateResult.passed ? toneColor(theme, "success", "soft") : toneColor(theme, "danger", "soft"),
                      }}
                    >
                      {gateResult.passed && gateResult.warnings === 0 ? (
                        <Icon name="Check" size={12} color={success} />
                      ) : (
                        <SingleLineText style={{ color: gateResult.passed ? success : danger, fontSize: fontSize.meta, fontWeight: "700", fontVariant: ["tabular-nums"] }}>
                          {gateResult.passed ? String(gateResult.warnings) : String(gateResult.errors)}
                        </SingleLineText>
                      )}
                    </View>
                  ) : null}
                </Pressable>
                {moreItems.length > 0 ? (
                  <View style={{ height: 1, backgroundColor: colors.border, marginVertical: space.xs, marginHorizontal: 6 }} />
                ) : null}
                {moreItems.map((item) => (
                  <Pressable
                    key={item.key}
                    accessibilityRole="button"
                    accessibilityLabel={item.label}
                    disabled={item.disabled}
                    onPress={() => {
                      closeMenus();
                      item.onPress();
                    }}
                    style={({ pressed }) => ({
                      flexDirection: "row",
                      alignItems: "center",
                      gap: space.sm,
                      paddingHorizontal: 10,
                      minHeight: 34,
                      borderRadius: radius.sm,
                      backgroundColor: pressed ? colors.surface2 : "transparent",
                      opacity: item.disabled ? 0.5 : 1,
                    })}
                  >
                    <Icon name={item.icon} size={14} color={item.danger ? danger : muted} />
                    <SingleLineText style={{ color: item.danger ? danger : colors.foreground, fontSize: fontSize.small, fontWeight: "500" }}>
                      {item.label}
                    </SingleLineText>
                  </Pressable>
                ))}
              </View>
            ) : null}
          </View>
          {onToggleFullscreen || onClose ? (
            <>
              <View style={{ width: 1, height: 18, backgroundColor: colors.border }} />
              {onToggleFullscreen ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={fullscreen ? t("desktopExitFullscreen") : t("desktopFullscreen")}
                  onPress={onToggleFullscreen}
                  style={({ pressed }) => ({
                    flexShrink: 0,
                    width: 30,
                    height: 30,
                    alignItems: "center",
                    justifyContent: "center",
                    borderRadius: radius.md,
                    backgroundColor: pressed ? colors.surface2 : "transparent",
                  })}
                >
                  <Icon name={fullscreen ? "Minimize2" : "Maximize2"} size={15} color={colors.foregroundMuted} />
                </Pressable>
              ) : null}
              {onClose ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t("close")}
                  onPress={onClose}
                  style={({ pressed }) => ({
                    flexShrink: 0,
                    width: 30,
                    height: 30,
                    alignItems: "center",
                    justifyContent: "center",
                    borderRadius: radius.md,
                    backgroundColor: pressed ? colors.surface2 : "transparent",
                  })}
                >
                  <Icon name="X" size={16} color={colors.foregroundMuted} />
                </Pressable>
              ) : null}
            </>
          ) : null}
        </View>
      </View>

      {notice || actionError ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            flexWrap: "wrap",
            gap: space.sm,
            paddingHorizontal: space.md,
            paddingVertical: 6,
            borderBottomWidth: 1,
            borderBottomColor: colors.border,
            backgroundColor: colors.surface1,
          }}
        >
          <Text selectable style={{ flex: 1, flexShrink: 1, minWidth: 180, color: actionError ? danger : colors.foreground, fontSize: fontSize.meta }}>
            {actionError ?? notice}
          </Text>
          {!actionError && publishedUrl ? (
            <>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("copyReportLink")}
                onPress={() => copyUrl(publishedUrl, false)}
                style={{
                  flexShrink: 0,
                  minHeight: 24,
                  justifyContent: "center",
                  paddingHorizontal: space.sm,
                  borderRadius: radius.sm,
                  borderWidth: 1,
                  borderColor: colors.border,
                  backgroundColor: colors.surface0,
                }}
              >
                <SingleLineText style={{ color: accentText, fontSize: fontSize.meta, fontWeight: "600" }}>
                  {t("copyReportLink")}
                </SingleLineText>
              </Pressable>
              {publishedDemoUrl ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t("demoCopyLink")}
                  onPress={() => copyUrl(publishedDemoUrl, true)}
                  style={{
                    flexShrink: 0,
                    minHeight: 24,
                    justifyContent: "center",
                    paddingHorizontal: space.sm,
                    borderRadius: radius.sm,
                    borderWidth: 1,
                    borderColor: accentLine,
                    backgroundColor: accentSoft,
                  }}
                >
                  <SingleLineText style={{ color: accentText, fontSize: fontSize.meta, fontWeight: "600" }}>
                    {t("demoCopyLink")}
                  </SingleLineText>
                </Pressable>
              ) : null}
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("openReportLink")}
                onPress={() => openShareUrl(publishedUrl)}
                style={{
                  flexShrink: 0,
                  minHeight: 24,
                  justifyContent: "center",
                  paddingHorizontal: space.sm,
                  borderRadius: radius.sm,
                  borderWidth: 1,
                  borderColor: colors.border,
                  backgroundColor: colors.surface0,
                }}
              >
                <SingleLineText style={{ color: colors.foreground, fontSize: fontSize.meta, fontWeight: "600" }}>
                  {t("openReportLink")}
                </SingleLineText>
              </Pressable>
            </>
          ) : null}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("close")}
            onPress={dismissNotice}
            style={{ flexShrink: 0, width: 24, height: 24, alignItems: "center", justifyContent: "center", borderRadius: radius.sm }}
          >
            <Icon name="X" size={14} color={muted} />
          </Pressable>
        </View>
      ) : null}
    </>
  );
}

export function DesktopConfirmCard() {
  const session = useCanvasSession();
  const uiCtx = useCanvasUi();
  const ui = uiCtx.desktop!;
  const confirm = uiCtx.confirm;
  const presentation = uiCtx.confirmPresentation;

  useKeyScope(
    KEY_SCOPE_PRIORITY.CONFIRM,
    (event) => {
      if (event.key !== "Escape") return false;
      event.preventDefault();
      event.stopPropagation();
      uiCtx.cancelConfirm();
      return true;
    },
    confirm !== null,
  );

  if (!confirm || !presentation) return null;

  const { theme, t, activeBaseline, activeBaselineRecord, blockingDecisions, actionBusy, actionError } = session;
  const colors = theme.colors;
  const accentText = toneColor(theme, "accent", "text");
  const danger = colors.statusDanger ?? accentText;

  return (
    <View
      testID="desktop-confirm-overlay"
      style={{
        position: "absolute",
        top: 0,
        right: 0,
        bottom: 0,
        left: 0,
        alignItems: "center",
        justifyContent: "center",
        zIndex: 130,
        backgroundColor: backdropColor(theme),
      }}
    >
      <Pressable
        testID="confirm-backdrop"
        accessibilityRole="button"
        accessibilityLabel={t("cancel")}
        onPress={uiCtx.cancelConfirm}
        style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0 }}
      />
      <View
        style={[
          {
            width: 420,
            maxWidth: "92%",
            padding: space.lg,
            gap: 10,
            borderRadius: radius.lg,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: colors.surface1,
          },
          elevationStyle("lg", theme),
        ]}
      >
        <Text style={{ color: colors.foreground, fontSize: fontSize.title, fontWeight: "600" }}>
          {presentation.title}
        </Text>
        <CanvasConfirmBody
          theme={theme}
          t={t}
          confirm={confirm}
          activeBaseline={activeBaseline}
          activeBaselineRecord={activeBaselineRecord}
          blocking={blockingDecisions}
          error={null}
        />
        {actionError ? <Text style={{ color: danger, fontSize: fontSize.meta }}>{actionError}</Text> : null}
        <View style={{ flexDirection: "row", justifyContent: "flex-end", flexWrap: "wrap", gap: space.sm }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("cancel")}
            disabled={actionBusy !== null}
            onPress={uiCtx.cancelConfirm}
            style={{
              flexShrink: 0,
              paddingHorizontal: space.md,
              minHeight: 32,
              justifyContent: "center",
              borderRadius: radius.md,
              borderWidth: 1,
              borderColor: colors.border,
            }}
          >
            <SingleLineText style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>
              {t("cancel")}
            </SingleLineText>
          </Pressable>
          {presentation.showGoResolveDecisions ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("goResolveDecisions")}
              disabled={actionBusy !== null}
              onPress={() => {
                uiCtx.cancelConfirm();
                ui.openOverview();
              }}
              style={{
                flexShrink: 0,
                paddingHorizontal: space.md,
                minHeight: 32,
                justifyContent: "center",
                borderRadius: radius.md,
                borderWidth: 1,
                borderColor: colors.border,
              }}
            >
              <SingleLineText style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "500" }}>
                {t("goResolveDecisions")}
              </SingleLineText>
            </Pressable>
          ) : null}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={presentation.primaryLabel}
            disabled={actionBusy !== null}
            onPress={() => uiCtx.executeConfirm(confirm)}
            style={{
              flexShrink: 0,
              paddingHorizontal: space.md,
              minHeight: 32,
              justifyContent: "center",
              borderRadius: radius.md,
              backgroundColor: presentation.isDestructive ? danger : colors.accent,
              opacity: actionBusy ? 0.5 : 1,
            }}
          >
            <SingleLineText style={{ color: colors.accentForeground, fontSize: fontSize.small, fontWeight: "600" }}>
              {presentation.primaryLabel}
            </SingleLineText>
          </Pressable>
        </View>
      </View>
    </View>
  );
}
