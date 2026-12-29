import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { Platform, Pressable, Text, View } from "react-native";
import type { DesignWorkflowFile } from "../../shared/canvas/design";
import type { RunDesignGateOutput } from "../../shared/canvas/rpc";
import type { RevisionRound } from "../../shared/canvas/view";
import { toneColor } from "../kit";
import { FONT } from "./desktop-report";
import { formatShortTime, type WorkflowTranslate } from "./use-design-workflow";

const WEB_NOWRAP_TEXT = Platform?.OS === "web" ? ({ whiteSpace: "nowrap" } as object) : {};

export interface DesktopMoreItem {
  key: string;
  label: string;
  icon: "RefreshCw" | "Download" | "Pencil" | "GitBranch" | "RotateCcw" | "CheckCircle2" | "Search" | "ShieldCheck";
  danger: boolean;
  disabled: boolean;
  onPress(): void;
}

export interface DesktopTopbarProps {
  theme: PluginTheme;
  t: WorkflowTranslate;
  title: string;
  statusLabel: string | null;
  statusTone: "neutral" | "warning" | "success" | "accent";
  workflow: DesignWorkflowFile | null;
  hasManifest: boolean;
  hasArtboards: boolean;
  isReadOnly: boolean;
  modeKind: "overview" | "present" | "board" | "demo" | "compare" | "report";
  baselineVersion: string | null;
  baselineLabel: string;
  baselineMenuOpen: boolean;
  snapshotRounds: readonly RevisionRound[];
  drawerOpen: boolean;
  drawerGateActive: boolean;
  openCommentsCount: number;
  moreOpen: boolean;
  moreItems: readonly DesktopMoreItem[];
  primary: { key: string; label: string; disabled: boolean; onPress(): void };
  actionBusy: string | null;
  actionError: string | null;
  notice: string | null;
  publishedUrl: string | null;
  publishedDemoUrl: string | null;
  gateResult: RunDesignGateOutput | null;
  fullscreen: boolean;
  onToggleFullscreen?(): void;
  onClose?(): void;
  onCloseMenus(): void;
  onToggleBaselineMenu(): void;
  onSelectBaseline(version: string | null, openPresent?: boolean): void;
  onCompareBaseline(version: string): void;
  onSelectMode(next: "overview" | "present" | "board" | "demo"): void;
  onOpenCommandPalette(): void;
  onToggleGate(): void;
  onToggleDrawer(): void;
  onShare(): void;
  onToggleMore(): void;
  onCopyUrl(url: string, demo?: boolean): void;
  onOpenShareUrl(url: string): void;
  onDismissNotice(): void;
}

/** Reserves space for macOS traffic-light window controls when fullscreen inside windowed Paseo Desktop. */
function needsMacTrafficLightPadding(fullscreen: boolean): boolean {
  if (!fullscreen || typeof window === "undefined" || typeof navigator === "undefined") return false;
  if (!(window as { paseoDesktop?: unknown }).paseoDesktop) return false;
  if (!/Mac/i.test(navigator.platform || navigator.userAgent)) return false;
  const nativeFull =
    Boolean(typeof document !== "undefined" && document.fullscreenElement) ||
    (typeof window.screen !== "undefined" &&
      window.innerWidth === window.screen.width &&
      window.innerHeight === window.screen.height);
  return !nativeFull;
}

export function DesktopTopbar({
  theme,
  t,
  title,
  statusLabel,
  statusTone,
  workflow,
  hasManifest,
  hasArtboards,
  modeKind,
  baselineVersion,
  baselineLabel,
  baselineMenuOpen,
  snapshotRounds,
  drawerOpen,
  drawerGateActive,
  openCommentsCount,
  moreOpen,
  moreItems,
  primary,
  actionBusy,
  actionError,
  notice,
  publishedUrl,
  publishedDemoUrl,
  gateResult,
  fullscreen,
  onToggleFullscreen,
  onClose,
  onCloseMenus,
  onToggleBaselineMenu,
  onSelectBaseline,
  onCompareBaseline,
  onSelectMode,
  onOpenCommandPalette,
  onToggleGate,
  onToggleDrawer,
  onShare,
  onToggleMore,
  onCopyUrl,
  onOpenShareUrl,
  onDismissNotice,
}: DesktopTopbarProps) {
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
  const menuOpen = baselineMenuOpen || moreOpen;
  const dropdownShadow = { boxShadow: "0px 12px 32px rgba(15, 23, 42, 0.18)" } as object;
  const compactBaselineLabel = baselineLabel.split(" · ")[0] ?? baselineLabel;

  const countBadge =
    openCommentsCount > 0 ? (
      <View
        style={{
          flexShrink: 0,
          minWidth: 20,
          height: 18,
          paddingHorizontal: 6,
          borderRadius: 999,
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: toneColor(theme, "warning", "soft"),
        }}
      >
        <Text
          style={{
            ...WEB_NOWRAP_TEXT,
            flexShrink: 0,
            color: toneColor(theme, "warning", "text"),
            fontSize: FONT.meta,
            fontWeight: "600",
            fontVariant: ["tabular-nums"],
          }}
        >
          {openCommentsCount}
        </Text>
      </View>
    ) : null;

  return (
    <>
      {menuOpen ? (
        <Pressable
          testID="topbar-menu-backdrop"
          accessibilityRole="button"
          accessibilityLabel={t("close")}
          onPress={onCloseMenus}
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
              style={{ flexShrink: 1, minWidth: 0, maxWidth: 220, color: colors.foreground, fontSize: FONT.body, fontWeight: "600" }}
            >
              {title}
            </Text>
          </View>
          {statusLabel ? (
            <View
              style={{
                flexShrink: 0,
                paddingHorizontal: 7,
                paddingVertical: 2,
                borderRadius: 999,
                backgroundColor: toneColor(theme, statusTone, "soft"),
                borderWidth: 1,
                borderColor: toneColor(theme, statusTone, "line"),
              }}
            >
              <Text style={{ ...WEB_NOWRAP_TEXT, flexShrink: 0, color: toneColor(theme, statusTone, "text"), fontSize: FONT.meta, fontWeight: "600" }}>
                {statusLabel}
              </Text>
            </View>
          ) : null}
          {workflow ? (
            <View style={{ position: "relative" as never, flexShrink: 0, zIndex: baselineMenuOpen ? 60 : 1 }}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("desktopBaselinePicker")}
                onPress={onToggleBaselineMenu}
                style={{
                  flexShrink: 0,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 3,
                  minHeight: 30,
                  maxWidth: 180,
                  paddingHorizontal: 7,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: baselineVersion || baselineMenuOpen ? colors.accent : colors.border,
                  backgroundColor: colors.surface0,
                }}
              >
                <Text
                  numberOfLines={1}
                  style={{ flexShrink: 1, minWidth: 0, color: baselineVersion ? accentText : colors.foreground, fontSize: FONT.meta, fontWeight: "600" }}
                >
                  {compactBaselineLabel}
                </Text>
                <Icon name="ChevronDown" size={13} color={muted} />
              </Pressable>
              {baselineMenuOpen ? (
                <View
                  testID="baseline-dropdown"
                  style={{
                    position: "absolute" as never,
                    top: 36,
                    left: 0,
                    minWidth: 288,
                    padding: 6,
                    gap: 2,
                    borderRadius: 12,
                    borderWidth: 1,
                    borderColor: colors.border,
                    backgroundColor: colors.surface1,
                    zIndex: 60,
                    ...dropdownShadow,
                  }}
                >
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t("desktopBaselineWorkingOption", { version: workflow.workingVersion })}
                    onPress={() => onSelectBaseline(null)}
                    style={{
                      paddingHorizontal: 10,
                      minHeight: 32,
                      justifyContent: "center",
                      borderRadius: 6,
                      backgroundColor: baselineVersion === null ? colors.surface2 : "transparent",
                    }}
                  >
                    <Text
                      style={{
                        color: colors.foreground,
                        fontSize: FONT.small,
                        fontWeight: baselineVersion === null ? "600" : "400",
                      }}
                    >
                      {t("desktopBaselineWorkingOption", { version: workflow.workingVersion })}
                    </Text>
                  </Pressable>
                  {[...workflow.baselines].reverse().map((baseline) => (
                    <View
                      key={baseline.version}
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 4,
                        borderRadius: 6,
                        backgroundColor: baselineVersion === baseline.version ? colors.surface2 : "transparent",
                      }}
                    >
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={t("desktopBaselineOption", { version: baseline.version })}
                        onPress={() => onSelectBaseline(baseline.version)}
                        style={{
                          flex: 1,
                          minWidth: 0,
                          paddingHorizontal: 10,
                          minHeight: 32,
                          justifyContent: "center",
                        }}
                      >
                        <Text
                          numberOfLines={1}
                          style={{
                            flexShrink: 1,
                            minWidth: 0,
                            color: colors.foreground,
                            fontSize: FONT.small,
                            fontWeight: baselineVersion === baseline.version ? "600" : "400",
                          }}
                        >
                          {t("desktopBaselineOption", { version: baseline.version })}
                        </Text>
                      </Pressable>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={t("compareSelectBaseline", { version: baseline.version })}
                        onPress={() => onCompareBaseline(baseline.version)}
                        style={({ pressed }) => ({
                          flexShrink: 0,
                          minHeight: 24,
                          paddingHorizontal: 7,
                          marginRight: 4,
                          justifyContent: "center",
                          borderRadius: 6,
                          borderWidth: 1,
                          borderColor: accentLine,
                          backgroundColor: pressed ? colors.surface2 : accentSoft,
                        })}
                      >
                        <Text style={{ ...WEB_NOWRAP_TEXT, flexShrink: 0, color: accentText, fontSize: 12, fontWeight: "600" }}>
                          {t("compareSelectBaseline", { version: baseline.version })}
                        </Text>
                      </Pressable>
                    </View>
                  ))}
                  {snapshotRounds.length > 0 ? (
                    <>
                      <View style={{ height: 1, backgroundColor: colors.border, marginVertical: 4, marginHorizontal: 6 }} />
                      <Text style={{ paddingHorizontal: 10, paddingVertical: 2, color: muted, fontSize: FONT.meta, fontWeight: "600" }}>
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
                              borderRadius: 6,
                              backgroundColor: baselineVersion === snapId ? colors.surface2 : "transparent",
                            }}
                          >
                            <Text
                              numberOfLines={1}
                              style={{
                                color: colors.foreground,
                                fontSize: FONT.small,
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

        <View style={{ flex: 1, minWidth: 4 }} />

        <View
          testID="topbar-mode-segment"
          style={{
            flexShrink: 0,
            flexDirection: "row",
            alignItems: "center",
            gap: 2,
            padding: 2,
            borderRadius: 8,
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
            const active = modeKind === seg.key && !baselineVersion;
            return (
              <Pressable
                key={seg.key}
                accessibilityRole="button"
                accessibilityLabel={seg.label}
                accessibilityState={{ selected: active, disabled: seg.disabled }}
                disabled={seg.disabled}
                onPress={() => {
                  onCloseMenus();
                  onSelectMode(seg.key);
                }}
                style={({ pressed }) => ({
                  flexShrink: 0,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 4,
                  minHeight: 26,
                  paddingHorizontal: 7,
                  borderRadius: 6,
                  backgroundColor: active ? accentSoft : pressed ? colors.surface2 : "transparent",
                  opacity: seg.disabled ? 0.45 : 1,
                })}
              >
                <Icon name={seg.icon} size={13} color={active ? accentMark : muted} />
                <Text
                  style={{
                    ...WEB_NOWRAP_TEXT,
                    flexShrink: 0,
                    color: active ? accentText : colors.foreground,
                    fontSize: FONT.meta,
                    fontWeight: active ? "600" : "500",
                  }}
                >
                  {seg.label}
                </Text>
              </Pressable>
            );
          })}
          {modeKind === "compare" ? (
            <View
              testID="topbar-mode-compare-pill"
              style={{
                flexShrink: 0,
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                minHeight: 26,
                paddingHorizontal: 7,
                borderRadius: 6,
                backgroundColor: accentSoft,
              }}
            >
              <Icon name="GitCompare" size={13} color={accentMark} />
              <Text style={{ ...WEB_NOWRAP_TEXT, flexShrink: 0, color: accentText, fontSize: FONT.meta, fontWeight: "600" }}>
                {t("modeCompareShort")}
              </Text>
            </View>
          ) : null}
        </View>

        <View style={{ flex: 1, minWidth: 4 }} />

        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 0 }}>
        {actionBusy ? <Text style={{ ...WEB_NOWRAP_TEXT, flexShrink: 0, color: muted, fontSize: FONT.meta }}>{t("loading")}</Text> : null}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={primary.label}
          disabled={primary.disabled || !workflow}
          onPress={() => {
            onCloseMenus();
            primary.onPress();
          }}
          style={{
            flexShrink: 0,
            minHeight: 30,
            justifyContent: "center",
            paddingHorizontal: 11,
            borderRadius: 8,
            backgroundColor: colors.accent,
            opacity: primary.disabled || !workflow ? 0.5 : 1,
          }}
        >
          <Text style={{ ...WEB_NOWRAP_TEXT, flexShrink: 0, color: colors.accentForeground, fontSize: FONT.small, fontWeight: "600" }}>{primary.label}</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("desktopDrawerToggle")}
          onPress={onToggleDrawer}
          style={{
            flexShrink: 0,
            flexDirection: "row",
            alignItems: "center",
            gap: 4,
            minHeight: 30,
            paddingHorizontal: 8,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: drawerOpen ? colors.accent : colors.border,
            backgroundColor: drawerOpen ? colors.surface2 : colors.surface1,
          }}
        >
          <Text style={{ ...WEB_NOWRAP_TEXT, flexShrink: 0, color: colors.foreground, fontSize: FONT.meta, fontWeight: "600" }}>
            {t("desktopDrawerToggle")}
          </Text>
          {countBadge}
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("desktopShare")}
          disabled={!hasManifest || actionBusy !== null}
          onPress={onShare}
          style={({ pressed }) => ({
            flexShrink: 0,
            minHeight: 30,
            minWidth: 30,
            alignItems: "center",
            justifyContent: "center",
            paddingHorizontal: 7,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: pressed ? colors.surface2 : colors.surface1,
            opacity: hasManifest ? 1 : 0.5,
          })}
        >
          <Icon name="Share2" size={14} color={accentText} />
        </Pressable>
        <View style={{ position: "relative" as never, flexShrink: 0, zIndex: moreOpen ? 60 : 1 }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("more")}
            onPress={onToggleMore}
            style={{
              position: "relative" as never,
              flexShrink: 0,
              minHeight: 30,
              minWidth: 30,
              alignItems: "center",
              justifyContent: "center",
              borderRadius: 8,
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
                  top: 4,
                  right: 4,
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
              style={{
                position: "absolute" as never,
                top: 36,
                right: 0,
                minWidth: 212,
                padding: 6,
                gap: 2,
                borderRadius: 12,
                borderWidth: 1,
                borderColor: colors.border,
                backgroundColor: colors.surface1,
                zIndex: 60,
                ...dropdownShadow,
              }}
            >
              <Pressable
                testID="more-command-palette-item"
                accessibilityRole="button"
                accessibilityLabel={t("commandPaletteOpen")}
                onPress={() => {
                  onCloseMenus();
                  onOpenCommandPalette();
                }}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 8,
                  paddingHorizontal: 10,
                  minHeight: 34,
                  borderRadius: 6,
                  backgroundColor: pressed ? colors.surface2 : "transparent",
                })}
              >
                <Icon name="Search" size={14} color={muted} />
                <Text style={{ ...WEB_NOWRAP_TEXT, flex: 1, color: colors.foreground, fontSize: FONT.small, fontWeight: "500" }}>
                  {t("commandPaletteOpen")}
                </Text>
              </Pressable>
              <Pressable
                testID="more-gate-item"
                accessibilityRole="button"
                accessibilityLabel={t("desktopGateShort")}
                disabled={!hasManifest || actionBusy !== null}
                onPress={() => {
                  onCloseMenus();
                  onToggleGate();
                }}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 8,
                  paddingHorizontal: 10,
                  minHeight: 34,
                  borderRadius: 6,
                  backgroundColor: drawerGateActive
                    ? toneColor(theme, gateResult?.passed === false ? "danger" : "accent", "soft")
                    : pressed
                      ? colors.surface2
                      : "transparent",
                  opacity: !hasManifest || actionBusy !== null ? 0.5 : 1,
                })}
              >
                <Icon name="ShieldCheck" size={14} color={gateResult ? (gateResult.passed ? success : danger) : muted} />
                <Text style={{ ...WEB_NOWRAP_TEXT, flex: 1, color: gateResult && !gateResult.passed ? danger : colors.foreground, fontSize: FONT.small, fontWeight: "500" }}>
                  {t("desktopGateShort")}
                </Text>
                {gateResult ? (
                  <View
                    style={{
                      flexShrink: 0,
                      minWidth: 18,
                      height: 18,
                      paddingHorizontal: 5,
                      borderRadius: 999,
                      alignItems: "center",
                      justifyContent: "center",
                      backgroundColor: gateResult.passed ? toneColor(theme, "success", "soft") : toneColor(theme, "danger", "soft"),
                    }}
                  >
                    {gateResult.passed && gateResult.warnings === 0 ? (
                      <Icon name="Check" size={12} color={success} />
                    ) : (
                      <Text
                        style={{
                          ...WEB_NOWRAP_TEXT,
                          flexShrink: 0,
                          color: gateResult.passed ? success : danger,
                          fontSize: FONT.meta,
                          fontWeight: "700",
                          fontVariant: ["tabular-nums"],
                        }}
                      >
                        {gateResult.passed ? String(gateResult.warnings) : String(gateResult.errors)}
                      </Text>
                    )}
                  </View>
                ) : null}
              </Pressable>
              {moreItems.length > 0 ? (
                <View style={{ height: 1, backgroundColor: colors.border, marginVertical: 4, marginHorizontal: 6 }} />
              ) : null}
              {moreItems.map((item) => (
                <Pressable
                  key={item.key}
                  accessibilityRole="button"
                  accessibilityLabel={item.label}
                  disabled={item.disabled}
                  onPress={() => {
                    onCloseMenus();
                    item.onPress();
                  }}
                  style={({ pressed }) => ({
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 8,
                    paddingHorizontal: 10,
                    minHeight: 34,
                    borderRadius: 6,
                    backgroundColor: pressed ? colors.surface2 : "transparent",
                    opacity: item.disabled ? 0.5 : 1,
                  })}
                >
                  <Icon name={item.icon} size={14} color={item.danger ? danger : muted} />
                  <Text style={{ ...WEB_NOWRAP_TEXT, flexShrink: 0, color: item.danger ? danger : colors.foreground, fontSize: FONT.small, fontWeight: "500" }}>
                    {item.label}
                  </Text>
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
                  borderRadius: 8,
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
                  borderRadius: 8,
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
            gap: 8,
            paddingHorizontal: 12,
            paddingVertical: 6,
            borderBottomWidth: 1,
            borderBottomColor: colors.border,
            backgroundColor: colors.surface1,
          }}
        >
          <Text selectable style={{ flex: 1, flexShrink: 1, minWidth: 180, color: actionError ? danger : colors.foreground, fontSize: FONT.meta }}>
            {actionError ?? notice}
          </Text>
          {!actionError && publishedUrl ? (
            <>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("copyReportLink")}
                onPress={() => onCopyUrl(publishedUrl, false)}
                style={{
                  flexShrink: 0,
                  minHeight: 24,
                  justifyContent: "center",
                  paddingHorizontal: 8,
                  borderRadius: 6,
                  borderWidth: 1,
                  borderColor: colors.border,
                  backgroundColor: colors.surface0,
                }}
              >
                <Text style={{ ...WEB_NOWRAP_TEXT, flexShrink: 0, color: accentText, fontSize: FONT.meta, fontWeight: "600" }}>{t("copyReportLink")}</Text>
              </Pressable>
              {publishedDemoUrl ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t("demoCopyLink")}
                  onPress={() => onCopyUrl(publishedDemoUrl, true)}
                  style={{
                    flexShrink: 0,
                    minHeight: 24,
                    justifyContent: "center",
                    paddingHorizontal: 8,
                    borderRadius: 6,
                    borderWidth: 1,
                    borderColor: toneColor(theme, "accent", "line"),
                    backgroundColor: toneColor(theme, "accent", "soft"),
                  }}
                >
                  <Text style={{ ...WEB_NOWRAP_TEXT, flexShrink: 0, color: accentText, fontSize: FONT.meta, fontWeight: "600" }}>{t("demoCopyLink")}</Text>
                </Pressable>
              ) : null}
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("openReportLink")}
                onPress={() => onOpenShareUrl(publishedUrl)}
                style={{
                  flexShrink: 0,
                  minHeight: 24,
                  justifyContent: "center",
                  paddingHorizontal: 8,
                  borderRadius: 6,
                  borderWidth: 1,
                  borderColor: colors.border,
                  backgroundColor: colors.surface0,
                }}
              >
                <Text style={{ ...WEB_NOWRAP_TEXT, flexShrink: 0, color: colors.foreground, fontSize: FONT.meta, fontWeight: "600" }}>{t("openReportLink")}</Text>
              </Pressable>
            </>
          ) : null}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("close")}
            onPress={onDismissNotice}
            style={{ flexShrink: 0, width: 24, height: 24, alignItems: "center", justifyContent: "center", borderRadius: 6 }}
          >
            <Icon name="X" size={14} color={muted} />
          </Pressable>
        </View>
      ) : null}
    </>
  );
}

export interface DesktopConfirmCardProps {
  theme: PluginTheme;
  t: WorkflowTranslate;
  confirm: "approve" | "sync" | "discard";
  confirmTitle: string;
  activeBaseline: string | null;
  activeBaselineRecord: DesignWorkflowFile["baselines"][number] | null;
  blockingDecisions: readonly DesignWorkflowFile["decisions"][number][];
  actionBusy: string | null;
  actionError: string | null;
  onCancel(): void;
  onResolveDecisions(): void;
  onConfirm(): void;
}

export function DesktopConfirmCard({
  theme,
  t,
  confirm,
  confirmTitle,
  activeBaseline,
  activeBaselineRecord,
  blockingDecisions,
  actionBusy,
  actionError,
  onCancel,
  onResolveDecisions,
  onConfirm,
}: DesktopConfirmCardProps) {
  const colors = theme.colors;
  const accentText = toneColor(theme, "accent", "text");
  const warning = colors.statusWarning ?? accentText;
  const danger = colors.statusDanger ?? accentText;
  const primaryLabel =
    confirm === "approve"
      ? blockingDecisions.length > 0
        ? t("acceptRecommendedAndConfirm")
        : t("confirm")
      : confirm === "sync"
        ? t("syncConfirm")
        : t("discardConfirm");

  return (
    <View style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, alignItems: "center", justifyContent: "center", zIndex: 20, backgroundColor: "rgba(0,0,0,0.45)" }}>
      <Pressable testID="confirm-backdrop" accessibilityRole="button" accessibilityLabel={t("cancel")} onPress={onCancel}
        style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0 }} />
      <View style={{ width: 420, maxWidth: "92%", padding: 16, gap: 10, borderRadius: 12, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1 }}>
        <Text style={{ color: colors.foreground, fontSize: FONT.title, fontWeight: "600" }}>{confirmTitle}</Text>
        {confirm === "approve" ? <>
          <Text style={{ color: colors.foregroundMuted, fontSize: FONT.small, lineHeight: 19 }}>{t("confirmDesignBody")}</Text>
          {blockingDecisions.length > 0 ? <View style={{ gap: 4, padding: 10, borderRadius: 8, borderWidth: 1, borderColor: warning, backgroundColor: colors.surface0 }}>
            <Text style={{ color: warning, fontSize: FONT.small, fontWeight: "600" }}>{t("blockingDecisionsTitle", { count: blockingDecisions.length })}</Text>
            {blockingDecisions.map(decision => <Text key={decision.id} style={{ color: colors.foreground, fontSize: FONT.small }}>{`${decision.id} · ${decision.title}`}</Text>)}
            <Text style={{ color: colors.foregroundMuted, fontSize: FONT.meta }}>{t("blockingDecisionsHint")}</Text>
          </View> : null}
        </> : null}
        {confirm === "sync" ? <>
          <Text style={{ color: colors.foregroundMuted, fontSize: FONT.small, lineHeight: 19 }}>{t("syncBody")}</Text>
          <View style={{ gap: 4, padding: 8, borderRadius: 8, backgroundColor: colors.surface0 }}>
            {(activeBaselineRecord?.changes ?? []).length === 0
              ? <Text style={{ color: colors.foregroundMuted, fontSize: FONT.small }}>{t("syncNoChanges")}</Text>
              : (activeBaselineRecord?.changes ?? []).map((change, index) => <Text key={index} style={{ color: colors.foreground, fontSize: FONT.meta }}>{`${change.summary}`}</Text>)}
          </View>
        </> : null}
        {confirm === "discard" ? <Text style={{ color: colors.foregroundMuted, fontSize: FONT.small, lineHeight: 19 }}>{t("discardBody", { version: activeBaseline ?? "-" })}</Text> : null}
        {actionError ? <Text style={{ color: danger, fontSize: FONT.meta }}>{actionError}</Text> : null}
        <View style={{ flexDirection: "row", justifyContent: "flex-end", flexWrap: "wrap", gap: 8 }}>
          <Pressable accessibilityRole="button" accessibilityLabel={t("cancel")} disabled={actionBusy !== null} onPress={onCancel}
            style={{ flexShrink: 0, paddingHorizontal: 12, minHeight: 32, justifyContent: "center", borderRadius: 8, borderWidth: 1, borderColor: colors.border }}>
            <Text style={{ ...WEB_NOWRAP_TEXT, flexShrink: 0, color: colors.foregroundMuted, fontSize: FONT.small }}>{t("cancel")}</Text>
          </Pressable>
          {confirm === "approve" && blockingDecisions.length > 0 ? (
            <Pressable accessibilityRole="button" accessibilityLabel={t("goResolveDecisions")} disabled={actionBusy !== null} onPress={onResolveDecisions}
              style={{ flexShrink: 0, paddingHorizontal: 12, minHeight: 32, justifyContent: "center", borderRadius: 8, borderWidth: 1, borderColor: colors.border }}>
              <Text style={{ ...WEB_NOWRAP_TEXT, flexShrink: 0, color: colors.foreground, fontSize: FONT.small, fontWeight: "500" }}>{t("goResolveDecisions")}</Text>
            </Pressable>
          ) : null}
          <Pressable accessibilityRole="button" accessibilityLabel={primaryLabel} disabled={actionBusy !== null} onPress={onConfirm}
            style={{ flexShrink: 0, paddingHorizontal: 12, minHeight: 32, justifyContent: "center", borderRadius: 8, backgroundColor: confirm === "discard" ? danger : colors.accent, opacity: actionBusy ? 0.5 : 1 }}>
            <Text style={{ ...WEB_NOWRAP_TEXT, flexShrink: 0, color: colors.accentForeground, fontSize: FONT.small, fontWeight: "600" }}>{primaryLabel}</Text>
          </Pressable>
        </View>
      </View>
    </View>
  );
}
