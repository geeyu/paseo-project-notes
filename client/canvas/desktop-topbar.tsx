import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { Pressable, Text, View } from "react-native";
import type { DesignWorkflowFile } from "../../shared/canvas/design";
import type { RunDesignGateOutput } from "../../shared/canvas/rpc";
import type { RevisionRound } from "../../shared/canvas/view";
import { toneColor } from "../kit";
import { FONT } from "./desktop-report";
import { formatShortTime, type WorkflowTranslate } from "./use-design-workflow";

export interface DesktopMoreItem {
  key: string;
  label: string;
  icon: "RefreshCw" | "Download" | "Pencil" | "GitBranch" | "RotateCcw";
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
  starter: boolean;
  modeKind: "overview" | "present" | "board" | "demo" | "report";
  baselineVersion: string | null;
  baselineLabel: string;
  baselineMenuOpen: boolean;
  snapshotRounds: readonly RevisionRound[];
  drawerOpen: boolean;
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
  gateOpen: boolean;
  fullscreen: boolean;
  onToggleFullscreen?(): void;
  onClose?(): void;
  onCloseMenus(): void;
  onToggleBaselineMenu(): void;
  onSelectBaseline(version: string | null, openPresent?: boolean): void;
  onToggleDemo(): void;
  onToggleGate(): void;
  onTogglePresent(): void;
  onOpenConfirmApprove(): void;
  onToggleDrawer(): void;
  onShare(): void;
  onToggleMore(): void;
  onCopyUrl(url: string, demo?: boolean): void;
  onOpenShareUrl(url: string): void;
  onDismissNotice(): void;
  onAttachGateReport(): void;
  onOpenGateReport(reportId: string): void;
  onCloseGate(): void;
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
  isReadOnly,
  starter,
  modeKind,
  baselineVersion,
  baselineLabel,
  baselineMenuOpen,
  snapshotRounds,
  drawerOpen,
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
  gateOpen,
  fullscreen,
  onToggleFullscreen,
  onClose,
  onCloseMenus,
  onToggleBaselineMenu,
  onSelectBaseline,
  onToggleDemo,
  onToggleGate,
  onTogglePresent,
  onOpenConfirmApprove,
  onToggleDrawer,
  onShare,
  onToggleMore,
  onCopyUrl,
  onOpenShareUrl,
  onDismissNotice,
  onAttachGateReport,
  onOpenGateReport,
  onCloseGate,
}: DesktopTopbarProps) {
  const colors = theme.colors;
  const muted = colors.foregroundMuted;
  const accentText = toneColor(theme, "accent", "text");
  const accentMark = toneColor(theme, "accent", "mark");
  const warning = colors.statusWarning ?? accentText;
  const success = colors.statusSuccess ?? accentText;
  const danger = colors.statusDanger ?? accentText;
  const topBarPadding = needsMacTrafficLightPadding(fullscreen)
    ? { paddingLeft: 80, paddingRight: 14 }
    : { paddingHorizontal: 14 };
  const menuOpen = baselineMenuOpen || (moreOpen && moreItems.length > 0);
  const dropdownShadow = { boxShadow: "0px 12px 32px rgba(15, 23, 42, 0.18)" } as object;
  const webScrollY = { overflowY: "auto", overflowX: "hidden" } as object;

  const countBadge =
    openCommentsCount > 0 ? (
      <View
        style={{
          minWidth: 20,
          height: 18,
          paddingHorizontal: 6,
          borderRadius: 9,
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: toneColor(theme, "warning", "soft"),
        }}
      >
        <Text
          style={{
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
          gap: 8,
          minHeight: 50,
          ...topBarPadding,
          borderBottomWidth: 1,
          borderBottomColor: colors.border,
          backgroundColor: colors.surface1,
        }}
      >
        <Icon name="Palette" size={16} color={accentMark} />
        <Text
          numberOfLines={1}
          style={{ flexShrink: 1, maxWidth: 400, color: colors.foreground, fontSize: FONT.body, fontWeight: "600" }}
        >
          {title}
        </Text>
        {statusLabel ? (
          <View
            style={{
              paddingHorizontal: 8,
              paddingVertical: 2,
              borderRadius: 9,
              backgroundColor: toneColor(theme, statusTone, "soft"),
              borderWidth: 1,
              borderColor: toneColor(theme, statusTone, "line"),
            }}
          >
            <Text style={{ color: toneColor(theme, statusTone, "text"), fontSize: FONT.meta, fontWeight: "600" }}>
              {statusLabel}
            </Text>
          </View>
        ) : null}
        {workflow ? (
          <View style={{ position: "relative" as never, zIndex: baselineMenuOpen ? 60 : 1 }}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("desktopBaselinePicker")}
              onPress={onToggleBaselineMenu}
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                minHeight: 30,
                paddingHorizontal: 8,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: baselineVersion || baselineMenuOpen ? colors.accent : colors.border,
                backgroundColor: colors.surface0,
              }}
            >
              <Text
                numberOfLines={1}
                style={{ color: baselineVersion ? accentText : colors.foreground, fontSize: FONT.meta, fontWeight: "600" }}
              >
                {baselineLabel}
              </Text>
              <Text style={{ color: muted, fontSize: FONT.meta }}>▾</Text>
            </Pressable>
            {baselineMenuOpen ? (
              <View
                testID="baseline-dropdown"
                style={{
                  position: "absolute" as never,
                  top: 36,
                  left: 0,
                  minWidth: 248,
                  padding: 6,
                  gap: 2,
                  borderRadius: 10,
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
                  <Pressable
                    key={baseline.version}
                    accessibilityRole="button"
                    accessibilityLabel={t("desktopBaselineOption", { version: baseline.version })}
                    onPress={() => onSelectBaseline(baseline.version)}
                    style={{
                      paddingHorizontal: 10,
                      minHeight: 32,
                      justifyContent: "center",
                      borderRadius: 6,
                      backgroundColor: baselineVersion === baseline.version ? colors.surface2 : "transparent",
                    }}
                  >
                    <Text
                      style={{
                        color: colors.foreground,
                        fontSize: FONT.small,
                        fontWeight: baselineVersion === baseline.version ? "600" : "400",
                      }}
                    >
                      {t("desktopBaselineOption", { version: baseline.version })}
                    </Text>
                  </Pressable>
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
        <View style={{ flex: 1 }} />
        {actionBusy ? <Text style={{ color: muted, fontSize: FONT.meta }}>{t("loading")}</Text> : null}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("desktopDemoShort")}
          disabled={!hasArtboards}
          onPress={onToggleDemo}
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 5,
            minHeight: 30,
            paddingHorizontal: 9,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: modeKind === "demo" ? toneColor(theme, "accent", "line") : colors.border,
            backgroundColor: modeKind === "demo" ? toneColor(theme, "accent", "soft") : colors.surface1,
            opacity: !hasArtboards ? 0.45 : 1,
          }}
        >
          <Icon name="Play" size={13} color={modeKind === "demo" ? accentMark : colors.foregroundMuted} />
          <Text style={{ color: modeKind === "demo" ? accentText : colors.foreground, fontSize: FONT.meta, fontWeight: "600" }}>
            {t("desktopDemoShort")}
          </Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("desktopGateShort")}
          disabled={!hasManifest || actionBusy !== null}
          onPress={onToggleGate}
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 5,
            minHeight: 30,
            paddingHorizontal: 9,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: gateOpen
              ? toneColor(theme, gateResult?.passed === false ? "danger" : "accent", "line")
              : colors.border,
            backgroundColor: gateOpen
              ? toneColor(theme, gateResult?.passed === false ? "danger" : "accent", "soft")
              : colors.surface1,
            opacity: !hasManifest || actionBusy !== null ? 0.5 : 1,
          }}
        >
          <Icon name="ShieldCheck" size={14} color={gateResult ? (gateResult.passed ? success : danger) : colors.foregroundMuted} />
          <Text style={{ color: gateResult && !gateResult.passed ? danger : colors.foreground, fontSize: FONT.meta, fontWeight: "600" }}>
            {t("desktopGateShort")}
          </Text>
          {gateResult ? (
            <View
              style={{
                minWidth: 18,
                height: 18,
                paddingHorizontal: 5,
                borderRadius: 9,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: gateResult.passed ? toneColor(theme, "success", "soft") : toneColor(theme, "danger", "soft"),
              }}
            >
              <Text
                style={{
                  color: gateResult.passed ? success : danger,
                  fontSize: FONT.meta,
                  fontWeight: "700",
                  fontVariant: ["tabular-nums"],
                }}
              >
                {gateResult.passed ? (gateResult.warnings > 0 ? String(gateResult.warnings) : "✓") : String(gateResult.errors)}
              </Text>
            </View>
          ) : null}
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("desktopPresentShort")}
          onPress={onTogglePresent}
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 5,
            minHeight: 30,
            paddingHorizontal: 9,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: modeKind === "present" ? toneColor(theme, "accent", "line") : colors.border,
            backgroundColor: modeKind === "present" ? toneColor(theme, "accent", "soft") : colors.surface1,
          }}
        >
          <Icon name="Presentation" size={14} color={modeKind === "present" ? accentMark : colors.foregroundMuted} />
          <Text style={{ color: modeKind === "present" ? accentText : colors.foreground, fontSize: FONT.meta, fontWeight: "600" }}>
            {t("desktopPresentShort")}
          </Text>
        </Pressable>
        {!isReadOnly && workflow?.state === "drafting" && starter ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("actionConfirmDesign")}
            disabled={actionBusy !== null}
            onPress={onOpenConfirmApprove}
            style={{
              minHeight: 30,
              justifyContent: "center",
              paddingHorizontal: 9,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: colors.border,
              backgroundColor: colors.surface1,
              opacity: actionBusy ? 0.5 : 1,
            }}
          >
            <Text style={{ color: colors.foreground, fontSize: FONT.meta, fontWeight: "600" }}>
              {t("actionConfirmDesign")}
            </Text>
          </Pressable>
        ) : null}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("desktopDrawerToggle")}
          onPress={onToggleDrawer}
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 5,
            minHeight: 30,
            paddingHorizontal: 9,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: drawerOpen ? colors.accent : colors.border,
            backgroundColor: drawerOpen ? colors.surface2 : colors.surface1,
          }}
        >
          <Text style={{ color: colors.foreground, fontSize: FONT.meta, fontWeight: "600" }}>
            {t("desktopDrawerToggle")}
          </Text>
          {countBadge}
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("desktopShare")}
          disabled={!hasManifest || actionBusy !== null}
          onPress={onShare}
          style={{
            minHeight: 30,
            justifyContent: "center",
            paddingHorizontal: 9,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: colors.surface1,
            opacity: hasManifest ? 1 : 0.5,
          }}
        >
          <Text style={{ color: accentText, fontSize: FONT.meta, fontWeight: "600" }}>{t("desktopShare")}</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={primary.label}
          disabled={primary.disabled || !workflow}
          onPress={() => {
            onCloseMenus();
            primary.onPress();
          }}
          style={{
            minHeight: 30,
            justifyContent: "center",
            paddingHorizontal: 12,
            borderRadius: 8,
            backgroundColor: colors.accent,
            opacity: primary.disabled || !workflow ? 0.5 : 1,
          }}
        >
          <Text style={{ color: colors.accentForeground, fontSize: FONT.small, fontWeight: "600" }}>{primary.label}</Text>
        </Pressable>
        {moreItems.length > 0 ? (
          <View style={{ position: "relative" as never, zIndex: moreOpen ? 60 : 1 }}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("more")}
              onPress={onToggleMore}
              style={{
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
            </Pressable>
            {moreOpen ? (
              <View
                testID="more-dropdown"
                style={{
                  position: "absolute" as never,
                  top: 36,
                  right: 0,
                  minWidth: 192,
                  padding: 6,
                  gap: 2,
                  borderRadius: 10,
                  borderWidth: 1,
                  borderColor: colors.border,
                  backgroundColor: colors.surface1,
                  zIndex: 60,
                  ...dropdownShadow,
                }}
              >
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
                      borderRadius: 7,
                      backgroundColor: pressed ? colors.surface2 : "transparent",
                      opacity: item.disabled ? 0.5 : 1,
                    })}
                  >
                    <Icon name={item.icon} size={14} color={item.danger ? danger : muted} />
                    <Text style={{ color: item.danger ? danger : colors.foreground, fontSize: FONT.small, fontWeight: "500" }}>
                      {item.label}
                    </Text>
                  </Pressable>
                ))}
              </View>
            ) : null}
          </View>
        ) : null}
        {onToggleFullscreen || onClose ? (
          <>
            <View style={{ width: 1, height: 18, backgroundColor: colors.border }} />
            {onToggleFullscreen ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={fullscreen ? t("desktopExitFullscreen") : t("desktopFullscreen")}
                onPress={onToggleFullscreen}
                style={({ pressed }) => ({
                  width: 32,
                  height: 32,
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
                  width: 32,
                  height: 32,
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
          <Text selectable style={{ flex: 1, minWidth: 180, color: actionError ? danger : colors.foreground, fontSize: FONT.meta }}>
            {actionError ?? notice}
          </Text>
          {!actionError && publishedUrl ? (
            <>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("copyReportLink")}
                onPress={() => onCopyUrl(publishedUrl, false)}
                style={{
                  minHeight: 24,
                  justifyContent: "center",
                  paddingHorizontal: 8,
                  borderRadius: 6,
                  borderWidth: 1,
                  borderColor: colors.border,
                  backgroundColor: colors.surface0,
                }}
              >
                <Text style={{ color: accentText, fontSize: FONT.meta, fontWeight: "600" }}>{t("copyReportLink")}</Text>
              </Pressable>
              {publishedDemoUrl ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t("demoCopyLink")}
                  onPress={() => onCopyUrl(publishedDemoUrl, true)}
                  style={{
                    minHeight: 24,
                    justifyContent: "center",
                    paddingHorizontal: 8,
                    borderRadius: 6,
                    borderWidth: 1,
                    borderColor: toneColor(theme, "accent", "line"),
                    backgroundColor: toneColor(theme, "accent", "soft"),
                  }}
                >
                  <Text style={{ color: accentText, fontSize: FONT.meta, fontWeight: "600" }}>{t("demoCopyLink")}</Text>
                </Pressable>
              ) : null}
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("openReportLink")}
                onPress={() => onOpenShareUrl(publishedUrl)}
                style={{
                  minHeight: 24,
                  justifyContent: "center",
                  paddingHorizontal: 8,
                  borderRadius: 6,
                  borderWidth: 1,
                  borderColor: colors.border,
                  backgroundColor: colors.surface0,
                }}
              >
                <Text style={{ color: colors.foreground, fontSize: FONT.meta, fontWeight: "600" }}>{t("openReportLink")}</Text>
              </Pressable>
            </>
          ) : null}
          <Pressable accessibilityRole="button" accessibilityLabel={t("close")} onPress={onDismissNotice}>
            <Text style={{ color: muted, fontSize: FONT.meta }}>×</Text>
          </Pressable>
        </View>
      ) : null}

      {gateOpen && gateResult && modeKind !== "demo" ? (
        <View
          testID="desktop-gate-bar"
          style={{
            paddingHorizontal: 14,
            paddingVertical: 10,
            gap: 8,
            borderBottomWidth: 1,
            borderBottomColor: colors.border,
            backgroundColor: colors.surface1,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
            <View
              style={{
                paddingHorizontal: 8,
                paddingVertical: 2,
                borderRadius: 999,
                backgroundColor: gateResult.passed ? toneColor(theme, "success", "soft") : toneColor(theme, "danger", "soft"),
                borderWidth: 1,
                borderColor: gateResult.passed ? toneColor(theme, "success", "line") : toneColor(theme, "danger", "line"),
              }}
            >
              <Text style={{ color: gateResult.passed ? success : danger, fontSize: FONT.meta, fontWeight: "700" }}>
                {gateResult.summary || t("gateCleanSummary")}
              </Text>
            </View>
            <Text numberOfLines={1} style={{ flex: 1, minWidth: 160, color: muted, fontSize: FONT.meta }}>
              {gateResult.externalUiGate.message}
            </Text>
            {!isReadOnly ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("gateAttachReport")}
                disabled={actionBusy !== null}
                onPress={onAttachGateReport}
                style={{
                  minHeight: 26,
                  paddingHorizontal: 9,
                  justifyContent: "center",
                  borderRadius: 6,
                  borderWidth: 1,
                  borderColor: colors.border,
                  backgroundColor: colors.surface0,
                  opacity: actionBusy ? 0.5 : 1,
                }}
              >
                <Text style={{ color: accentText, fontSize: FONT.meta, fontWeight: "600" }}>{t("gateAttachReport")}</Text>
              </Pressable>
            ) : null}
            {gateResult.reportId ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("gateViewReport")}
                onPress={() => onOpenGateReport(gateResult.reportId!)}
                style={{
                  minHeight: 26,
                  paddingHorizontal: 9,
                  justifyContent: "center",
                  borderRadius: 6,
                  borderWidth: 1,
                  borderColor: colors.border,
                  backgroundColor: colors.surface0,
                }}
              >
                <Text style={{ color: colors.foreground, fontSize: FONT.meta, fontWeight: "600" }}>{t("gateViewReport")}</Text>
              </Pressable>
            ) : null}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("close")}
              onPress={onCloseGate}
              style={{ width: 24, height: 24, alignItems: "center", justifyContent: "center" }}
            >
              <Text style={{ color: muted, fontSize: FONT.body }}>×</Text>
            </Pressable>
          </View>
          {gateResult.issues.length > 0 ? (
            <View style={{ maxHeight: 150, gap: 4, ...webScrollY }}>
              {gateResult.issues.slice(0, 10).map((issue, idx) => (
                <View key={`${issue.code}-${idx}`} style={{ flexDirection: "row", alignItems: "flex-start", gap: 8, paddingVertical: 3 }}>
                  <Text
                    style={{
                      color: issue.severity === "error" ? danger : warning,
                      fontSize: FONT.meta,
                      fontWeight: "700",
                      minWidth: 36,
                    }}
                  >
                    {issue.severity === "error" ? "ERR" : "WARN"}
                  </Text>
                  <Text style={{ color: muted, fontSize: FONT.meta, fontFamily: "monospace" as never }}>
                    {[issue.artboardId, issue.code].filter(Boolean).join(" · ")}
                  </Text>
                  <Text style={{ flex: 1, color: colors.foreground, fontSize: FONT.meta }}>{issue.message}</Text>
                </View>
              ))}
            </View>
          ) : null}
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
            style={{ paddingHorizontal: 12, minHeight: 32, justifyContent: "center", borderRadius: 8, borderWidth: 1, borderColor: colors.border }}>
            <Text style={{ color: colors.foregroundMuted, fontSize: FONT.small }}>{t("cancel")}</Text>
          </Pressable>
          {confirm === "approve" && blockingDecisions.length > 0 ? (
            <Pressable accessibilityRole="button" accessibilityLabel={t("goResolveDecisions")} disabled={actionBusy !== null} onPress={onResolveDecisions}
              style={{ paddingHorizontal: 12, minHeight: 32, justifyContent: "center", borderRadius: 8, borderWidth: 1, borderColor: colors.border }}>
              <Text style={{ color: colors.foreground, fontSize: FONT.small, fontWeight: "500" }}>{t("goResolveDecisions")}</Text>
            </Pressable>
          ) : null}
          <Pressable accessibilityRole="button" accessibilityLabel={primaryLabel} disabled={actionBusy !== null} onPress={onConfirm}
            style={{ paddingHorizontal: 12, minHeight: 32, justifyContent: "center", borderRadius: 8, backgroundColor: confirm === "discard" ? danger : colors.accent, opacity: actionBusy ? 0.5 : 1 }}>
            <Text style={{ color: colors.accentForeground, fontSize: FONT.small, fontWeight: "600" }}>{primaryLabel}</Text>
          </Pressable>
        </View>
      </View>
    </View>
  );
}
