import { Icon } from "@getpaseo/plugin/client/ui";
import type { ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import { formatVersionNodeTag } from "../../shared/canvas/workflow-presenter";
import { backdropColor, elevationStyle, fontSize, radius, SingleLineText, space, toneColor } from "../kit";
import { needsMacTrafficLightPadding } from "../platform/capabilities";
import { KEY_SCOPE_PRIORITY, useKeyScope } from "../platform/key-scope";
import { useCanvasSession, useCanvasUi } from "./canvas-context";
import { CanvasConfirmBody, CanvasCountBadge, WEB_SCROLL_Y } from "./shared-views";
import { formatShortTime } from "./use-design-workflow";

export type { DesktopMoreItem } from "./canvas-context";
const ABS_FILL = { position: "absolute" as never, top: 0, right: 0, bottom: 0, left: 0 };
const ROW = { flexDirection: "row" as const, alignItems: "center" as const };
const tBtn = (
  label: string,
  onPress: () => void,
  style: object | ((s: { pressed: boolean }) => object),
  children: ReactNode,
  opts?: { key?: string; testID?: string; disabled?: boolean; a11yState?: { selected?: boolean; disabled?: boolean } },
) => (
  <Pressable
    key={opts?.key}
    testID={opts?.testID}
    accessibilityRole="button"
    accessibilityLabel={label}
    accessibilityState={opts?.a11yState}
    disabled={opts?.disabled}
    onPress={onPress}
    style={style as never}
  >
    {children}
  </Pressable>
);
const sl = (children: ReactNode, c: string, s: number = fontSize.meta, w: "400" | "500" | "600" | "700" = "600", style?: object, testID?: string) => (
  <SingleLineText testID={testID} style={{ color: c, fontSize: s, fontWeight: w, ...style }}>{children}</SingleLineText>
);

export function DesktopTopbar() {
  const session = useCanvasSession();
  const ui = useCanvasUi().desktop!;
  const {
    theme, t, title, statusLabel, statusTone, workflow, versionNodes, currentVersionId,
    manifest, view, displayedView, isReadOnly, openComments, snapshotRounds,
    primaryAction: primary, actionBusy, actionError, gateResult, saveVersion, switchVersion,
  } = session;
  const {
    mode, baselineVersion, baselineLabel, baselineMenuOpen, drawerOpen, drawerTab,
    moreOpen, moreItems, notice, publishedUrl, publishedDemoUrl, fullscreen,
    onToggleFullscreen, onClose, closeMenus, toggleBaselineMenu, setBaselineVersion,
    setMode, openCompare, openOverview, openPresent, openBoard, openDemo,
    selectedArtboard, openCommandPalette, toggleGate, toggleDrawer, share,
    toggleMore, copyUrl, openShareUrl, dismissNotice,
  } = ui;

  const menuOpen = baselineMenuOpen || moreOpen;
  useKeyScope(KEY_SCOPE_PRIORITY.POPOVER, (e) => {
    if (e.key !== "Escape") return false;
    e.preventDefault(); e.stopPropagation(); closeMenus(); return true;
  }, menuOpen);

  const { colors } = theme;
  const muted = colors.foregroundMuted;
  const accentText = toneColor(theme, "accent", "text");
  const accentMark = toneColor(theme, "accent", "mark");
  const accentSoft = toneColor(theme, "accent", "soft");
  const accentLine = toneColor(theme, "accent", "line");
  const warnText = toneColor(theme, "warning", "text");
  const warnMark = colors.statusWarning ?? warnText;
  const success = colors.statusSuccess ?? accentText;
  const danger = colors.statusDanger ?? accentText;
  const pad = needsMacTrafficLightPadding(fullscreen) ? { paddingLeft: 80, paddingRight: 14 } : { paddingHorizontal: 14 };
  const shadow = elevationStyle("md", theme);
  const compactBaselineLabel = baselineLabel.split(" · ")[0] ?? baselineLabel;
  const isDirty = Boolean(!baselineVersion && view?.isDirty);
  const hasManifest = Boolean(manifest);
  const hasArtboards = Boolean(displayedView && displayedView.artboards.length > 0);
  const hasTree = Boolean(workflow?.versions?.length && versionNodes?.length);
  const busy = actionBusy !== null;

  const onSelectBaseline = (v: string | null, present?: boolean) => {
    setBaselineVersion(v);
    if (present) setMode({ kind: "present" });
    else if (mode.kind === "compare") setMode({ kind: mode.returnTo });
    closeMenus();
  };
  const dropBox = { position: "absolute" as never, top: 36, padding: 6, gap: space.xxs, borderRadius: radius.lg, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1, zIndex: 60 };
  const rowBtn = (pressed: boolean, extra?: object) => ({ ...ROW, gap: space.sm, paddingHorizontal: 10, minHeight: 34, borderRadius: radius.sm, backgroundColor: pressed ? colors.surface2 : "transparent", ...extra });
  const chip = (accent?: boolean, extra?: object) => ({ flexShrink: 0, minHeight: 24, paddingHorizontal: 7, justifyContent: "center" as const, borderRadius: radius.sm, borderWidth: 1, borderColor: accent ? accentLine : colors.border, backgroundColor: accent ? accentSoft : colors.surface0, ...extra });
  const barBox = (active?: boolean, extra?: object) => ({ flexShrink: 0, minHeight: 30, ...ROW, justifyContent: "center" as const, borderRadius: radius.md, borderWidth: 1, borderColor: active ? colors.accent : colors.border, ...extra });
  const iconBtn = (pressed: boolean) => ({ flexShrink: 0, width: 30, height: 30, alignItems: "center" as const, justifyContent: "center" as const, borderRadius: radius.md, backgroundColor: pressed ? colors.surface2 : "transparent" });
  const sep = <View style={{ width: 1, height: 18, backgroundColor: colors.border }} />;
  const div = <View style={{ height: 1, backgroundColor: colors.border, marginVertical: space.xs, marginHorizontal: 6 }} />;
  const noticePill = (label: string, onPress: () => void, opts?: { color?: string; accent?: boolean }) =>
    tBtn(label, onPress, chip(opts?.accent, { paddingHorizontal: space.sm }), sl(label, opts?.color ?? accentText), { key: label });
  const versionItems = workflow
    ? hasTree
      ? [...versionNodes!].reverse().map((n) => ({ id: n.id, version: n.label, text: formatVersionNodeTag(n), tree: true }))
      : [...workflow.baselines].reverse().map((b) => ({ id: b.version, version: b.version, text: t("desktopBaselineOption", { version: b.version }), tree: false }))
    : [];

  return (
    <>
      {menuOpen ? tBtn(t("close"), closeMenus, { ...ABS_FILL, zIndex: 45 }, null, { testID: "topbar-menu-backdrop" }) : null}
      <View style={{ position: "relative" as never, zIndex: 50, overflow: "visible" as never, ...ROW, gap: 6, minHeight: 50, ...pad, borderBottomWidth: 1, borderBottomColor: colors.border, backgroundColor: colors.surface1 }}>
        <View style={{ ...ROW, gap: 6, flexShrink: 1, minWidth: 120 }}>
          <View style={{ ...ROW, gap: 6, flexShrink: 1, minWidth: 0, overflow: "hidden" }}>
            <Icon name="Palette" size={16} color={accentMark} />
            <Text numberOfLines={1} style={{ flexShrink: 1, minWidth: 0, maxWidth: 220, color: colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>{title}</Text>
          </View>
          {statusLabel ? (
            <View style={{ flexShrink: 0, paddingHorizontal: 7, paddingVertical: space.xxs, borderRadius: radius.full, backgroundColor: toneColor(theme, statusTone, "soft"), borderWidth: 1, borderColor: toneColor(theme, statusTone, "line") }}>
              {sl(statusLabel, toneColor(theme, statusTone, "text"))}
            </View>
          ) : null}
          {workflow ? (
            <View style={{ position: "relative" as never, flexShrink: 0, zIndex: baselineMenuOpen ? 60 : 1 }}>
              {tBtn(
                t("desktopBaselinePicker"),
                toggleBaselineMenu,
                barBox(Boolean(baselineVersion || baselineMenuOpen), { gap: 4, maxWidth: 220, paddingHorizontal: 7, backgroundColor: colors.surface0, ...(isDirty && !baselineVersion && !baselineMenuOpen ? { borderColor: warnMark } : {}) }),
                <>
                  {isDirty ? <View testID="topbar-version-dirty-dot" style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: warnMark }} /> : null}
                  <Text numberOfLines={1} style={{ flexShrink: 1, minWidth: 0, color: baselineVersion ? accentText : colors.foreground, fontSize: fontSize.meta, fontWeight: "600" }}>{compactBaselineLabel}</Text>
                  {isDirty ? sl(t("versionDirty"), warnText, fontSize.meta, "600", undefined, "topbar-version-dirty-label") : null}
                  <Icon name="ChevronDown" size={13} color={muted} />
                </>,
              )}
              {baselineMenuOpen ? (
                <View testID="baseline-dropdown" style={[{ ...dropBox, left: 0, minWidth: 310, maxHeight: 320, ...WEB_SCROLL_Y }, shadow]}>
                  {!isReadOnly && saveVersion ? (
                    <>
                      {tBtn(
                        t("saveVersionQuick"),
                        () => { closeMenus(); void saveVersion(); },
                        ({ pressed }) => ({ ...ROW, gap: 6, paddingHorizontal: 10, minHeight: 32, borderRadius: radius.sm, borderWidth: 1, borderColor: isDirty ? toneColor(theme, "warning", "line") : accentLine, backgroundColor: pressed ? colors.surface2 : isDirty ? toneColor(theme, "warning", "soft") : accentSoft, opacity: busy ? 0.5 : 1 }),
                        <>
                          <Icon name="Save" size={13} color={isDirty ? warnText : accentText} />
                          {sl(t("saveVersionQuick"), isDirty ? warnText : accentText, fontSize.small, "600", { flex: 1 })}
                          {isDirty ? sl(t("versionDirty"), warnText, fontSize.meta, "500") : null}
                        </>,
                        { testID: "topbar-save-version-btn", disabled: busy },
                      )}
                      {div}
                    </>
                  ) : null}
                  {tBtn(
                    t("desktopBaselineWorkingOption", { version: workflow.workingVersion }),
                    () => onSelectBaseline(null),
                    { paddingHorizontal: 10, minHeight: 32, justifyContent: "center", borderRadius: radius.sm, backgroundColor: baselineVersion === null ? colors.surface2 : "transparent" },
                    <Text style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: baselineVersion === null ? "600" : "400" }}>{t("desktopBaselineWorkingOption", { version: workflow.workingVersion })}</Text>,
                  )}
                  {versionItems.map((item) => {
                    const isCur = item.tree && item.id === currentVersionId;
                    return (
                      <View key={item.id} style={{ ...ROW, gap: space.xs, borderRadius: radius.sm, backgroundColor: baselineVersion === item.id ? colors.surface2 : "transparent" }}>
                        {tBtn(
                          t("desktopBaselineOption", { version: item.version }),
                          () => onSelectBaseline(item.id),
                          { flex: 1, minWidth: 0, ...ROW, gap: 5, paddingHorizontal: 10, minHeight: 32 },
                          <>
                            <Text numberOfLines={1} style={{ flexShrink: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small, fontWeight: baselineVersion === item.id || isCur ? "600" : "400" }}>{item.text}</Text>
                            {isCur ? <View style={{ paddingHorizontal: 5, paddingVertical: 1, borderRadius: radius.full, backgroundColor: accentSoft }}>{sl(t("versionCurrentBadge"), accentText)}</View> : null}
                          </>,
                        )}
                        {item.tree && !isReadOnly && switchVersion && !isCur
                          ? tBtn(`${t("switchToWorking")} ${item.version}`, () => { closeMenus(); void switchVersion(item.id); }, ({ pressed }) => chip(false, { backgroundColor: pressed ? colors.surface2 : colors.surface0, opacity: busy ? 0.5 : 1 }), sl(t("switchToWorking"), colors.foreground), { testID: `topbar-switch-version-${item.id}`, disabled: busy })
                          : null}
                        {tBtn(t("compareSelectBaseline", { version: item.version }), () => openCompare(item.id), ({ pressed }) => chip(true, { marginRight: space.xs, backgroundColor: pressed ? colors.surface2 : accentSoft }), sl(t("compareSelectBaseline", { version: item.version }), accentText))}
                      </View>
                    );
                  })}
                  {snapshotRounds.length > 0 ? (
                    <>
                      {div}
                      <Text style={{ paddingHorizontal: 10, paddingVertical: space.xxs, color: muted, fontSize: fontSize.meta, fontWeight: "600" }}>{t("desktopBaselineRevisionsHeading")}</Text>
                      {snapshotRounds.slice(0, 6).map((round) => {
                        const snapId = round.snapshot!.id;
                        const label = t("desktopRevisionOption", { round: round.round, time: formatShortTime(round.at) });
                        return tBtn(label, () => onSelectBaseline(snapId, true), { paddingHorizontal: 10, minHeight: 32, justifyContent: "center", borderRadius: radius.sm, backgroundColor: baselineVersion === snapId ? colors.surface2 : "transparent" }, <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: baselineVersion === snapId ? "600" : "400" }}>{label}</Text>, { key: snapId });
                      })}
                    </>
                  ) : null}
                </View>
              ) : null}
            </View>
          ) : null}
        </View>

        <View style={{ flex: 1, minWidth: space.xs }} />

        <View testID="topbar-mode-segment" style={{ flexShrink: 0, ...ROW, gap: space.xxs, padding: space.xxs, borderRadius: radius.md, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface0 }}>
          {([
            ["overview", t("modeOverviewShort"), "FileText", false, openOverview],
            ["present", t("modePresentShort"), "Presentation", false, openPresent],
            ["board", t("modeBoardShort"), "LayoutGrid", false, () => openBoard(selectedArtboard)],
            ["demo", t("desktopDemoShort"), "Play", !hasArtboards, () => openDemo(selectedArtboard)],
          ] as const).map(([key, label, icon, disabled, run]) => {
            const active = mode.kind === key && !baselineVersion;
            return tBtn(
              label,
              () => { closeMenus(); run(); },
              ({ pressed }) => ({ flexShrink: 0, ...ROW, gap: space.xs, minHeight: 26, paddingHorizontal: 7, borderRadius: radius.sm, backgroundColor: active ? accentSoft : pressed ? colors.surface2 : "transparent", opacity: disabled ? 0.45 : 1 }),
              <><Icon name={icon} size={13} color={active ? accentMark : muted} />{sl(label, active ? accentText : colors.foreground, fontSize.meta, active ? "600" : "500")}</>,
              { key, disabled, a11yState: { selected: active, disabled } },
            );
          })}
          {mode.kind === "compare" ? (
            <View testID="topbar-mode-compare-pill" style={{ flexShrink: 0, ...ROW, gap: space.xs, minHeight: 26, paddingHorizontal: 7, borderRadius: radius.sm, backgroundColor: accentSoft }}>
              <Icon name="GitCompare" size={13} color={accentMark} />
              {sl(t("modeCompareShort"), accentText)}
            </View>
          ) : null}
        </View>

        <View style={{ flex: 1, minWidth: space.xs }} />

        <View style={{ ...ROW, gap: 6, flexShrink: 0 }}>
          {actionBusy ? sl(t("loading"), muted, fontSize.meta, "400") : null}
          {tBtn(primary.label, () => { closeMenus(); primary.onPress(); }, { flexShrink: 0, minHeight: 30, justifyContent: "center", paddingHorizontal: 11, borderRadius: radius.md, backgroundColor: colors.accent, opacity: primary.disabled || !workflow ? 0.5 : 1 }, sl(primary.label, colors.accentForeground, fontSize.small), { disabled: primary.disabled || !workflow })}
          {tBtn(t("desktopDrawerToggle"), toggleDrawer, barBox(drawerOpen, { gap: space.xs, paddingHorizontal: space.sm, backgroundColor: drawerOpen ? colors.surface2 : colors.surface1 }), <>{sl(t("desktopDrawerToggle"), colors.foreground)}<CanvasCountBadge theme={theme} count={openComments.length} tone="warning" /></>)}
          {tBtn(t("desktopShare"), share, ({ pressed }) => barBox(false, { minWidth: 30, paddingHorizontal: 7, backgroundColor: pressed ? colors.surface2 : colors.surface1, opacity: !hasManifest || busy ? 0.5 : 1 }), <Icon name="Share2" size={14} color={accentText} />, { disabled: !hasManifest || busy, a11yState: { disabled: !hasManifest || busy } })}
          <View style={{ position: "relative" as never, flexShrink: 0, zIndex: moreOpen ? 60 : 1 }}>
            {tBtn(t("more"), toggleMore, barBox(moreOpen, { position: "relative" as never, minWidth: 30, backgroundColor: colors.surface1 }), <>
              <Icon name="MoreHorizontal" size={16} color={muted} />
              {gateResult && !gateResult.passed ? <View style={{ position: "absolute" as never, top: space.xs, right: space.xs, width: 6, height: 6, borderRadius: 3, backgroundColor: danger }} /> : null}
            </>)}
            {moreOpen ? (
              <View testID="more-dropdown" style={[{ ...dropBox, right: 0, minWidth: 212 }, shadow]}>
                {tBtn(t("commandPaletteOpen"), () => { closeMenus(); openCommandPalette(); }, ({ pressed }) => rowBtn(pressed), <><Icon name="Search" size={14} color={muted} />{sl(t("commandPaletteOpen"), colors.foreground, fontSize.small, "500", { flex: 1 })}</>, { testID: "more-command-palette-item" })}
                {tBtn(
                  t("desktopGateShort"),
                  () => { closeMenus(); toggleGate(); },
                  ({ pressed }) => rowBtn(pressed, { ...(drawerOpen && drawerTab === "gate" ? { backgroundColor: toneColor(theme, gateResult?.passed === false ? "danger" : "accent", "soft") } : {}), opacity: !hasManifest || busy ? 0.5 : 1 }),
                  <>
                    <Icon name="ShieldCheck" size={14} color={gateResult ? (gateResult.passed ? success : danger) : muted} />
                    {sl(t("desktopGateShort"), gateResult && !gateResult.passed ? danger : colors.foreground, fontSize.small, "500", { flex: 1 })}
                    {gateResult ? (
                      <View style={{ flexShrink: 0, minWidth: 18, height: 18, paddingHorizontal: 5, borderRadius: radius.full, alignItems: "center", justifyContent: "center", backgroundColor: toneColor(theme, gateResult.passed ? "success" : "danger", "soft") }}>
                        {gateResult.passed && gateResult.warnings === 0
                          ? <Icon name="Check" size={12} color={success} />
                          : sl(String(gateResult.passed ? gateResult.warnings : gateResult.errors), gateResult.passed ? success : danger, fontSize.meta, "700", { fontVariant: ["tabular-nums"] })}
                      </View>
                    ) : null}
                  </>,
                  { testID: "more-gate-item", disabled: !hasManifest || busy },
                )}
                {moreItems.length > 0 ? div : null}
                {moreItems.map((item) =>
                  tBtn(item.label, () => { closeMenus(); item.onPress(); }, ({ pressed }) => rowBtn(pressed, { opacity: item.disabled ? 0.5 : 1 }), <><Icon name={item.key === "delete-artboard" ? "Trash2" : item.icon} size={14} color={item.danger ? danger : muted} />{sl(item.label, item.danger ? danger : colors.foreground, fontSize.small, "500")}</>, { key: item.key, disabled: item.disabled }),
                )}
              </View>
            ) : null}
          </View>
          {onToggleFullscreen || onClose ? (
            <>
              {sep}
              {onToggleFullscreen ? tBtn(t(fullscreen ? "desktopExitFullscreen" : "desktopFullscreen"), onToggleFullscreen, ({ pressed }) => iconBtn(pressed), <Icon name={fullscreen ? "Minimize2" : "Maximize2"} size={15} color={muted} />) : null}
              {onClose ? tBtn(t("close"), onClose, ({ pressed }) => iconBtn(pressed), <Icon name="X" size={16} color={muted} />) : null}
            </>
          ) : null}
        </View>
      </View>

      {notice || actionError ? (
        <View style={{ ...ROW, flexWrap: "wrap", gap: space.sm, paddingHorizontal: space.md, paddingVertical: 6, borderBottomWidth: 1, borderBottomColor: colors.border, backgroundColor: colors.surface1 }}>
          <Text selectable style={{ flex: 1, flexShrink: 1, minWidth: 180, color: actionError ? danger : colors.foreground, fontSize: fontSize.meta }}>{actionError ?? notice}</Text>
          {!actionError && publishedUrl ? (
            <>
              {noticePill(t("copyReportLink"), () => copyUrl(publishedUrl, false))}
              {publishedDemoUrl ? noticePill(t("demoCopyLink"), () => copyUrl(publishedDemoUrl, true), { accent: true }) : null}
              {noticePill(t("openReportLink"), () => openShareUrl(publishedUrl), { color: colors.foreground })}
            </>
          ) : null}
          {tBtn(t("close"), dismissNotice, { flexShrink: 0, width: 24, height: 24, alignItems: "center", justifyContent: "center", borderRadius: radius.sm }, <Icon name="X" size={14} color={muted} />)}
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

  useKeyScope(KEY_SCOPE_PRIORITY.CONFIRM, (e) => {
    if (e.key !== "Escape") return false;
    e.preventDefault(); e.stopPropagation(); uiCtx.cancelConfirm(); return true;
  }, confirm !== null);

  if (!confirm || !presentation) return null;

  const { theme, t, activeBaseline, activeBaselineRecord, blockingDecisions, actionBusy, actionError } = session;
  const { colors } = theme;
  const danger = colors.statusDanger ?? toneColor(theme, "accent", "text");
  const btn = { flexShrink: 0, paddingHorizontal: space.md, minHeight: 32, justifyContent: "center" as const, borderRadius: radius.md };
  const outline = { ...btn, borderWidth: 1, borderColor: colors.border };
  const busy = actionBusy !== null;

  return (
    <View testID="desktop-confirm-overlay" style={{ ...ABS_FILL, alignItems: "center", justifyContent: "center", zIndex: 130, backgroundColor: backdropColor(theme) }}>
      {tBtn(t("cancel"), uiCtx.cancelConfirm, ABS_FILL, null, { testID: "confirm-backdrop" })}
      <View style={[{ width: 420, maxWidth: "92%", padding: space.lg, gap: 10, borderRadius: radius.lg, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1 }, elevationStyle("lg", theme)]}>
        <Text style={{ color: colors.foreground, fontSize: fontSize.title, fontWeight: "600" }}>{presentation.title}</Text>
        <CanvasConfirmBody theme={theme} t={t} confirm={confirm} activeBaseline={activeBaseline} activeBaselineRecord={activeBaselineRecord} blocking={blockingDecisions} error={null} />
        {actionError ? <Text style={{ color: danger, fontSize: fontSize.meta }}>{actionError}</Text> : null}
        <View style={{ flexDirection: "row", justifyContent: "flex-end", flexWrap: "wrap", gap: space.sm }}>
          {tBtn(t("cancel"), uiCtx.cancelConfirm, outline, sl(t("cancel"), colors.foregroundMuted, fontSize.small, "400"), { disabled: busy })}
          {presentation.showGoResolveDecisions ? tBtn(t("goResolveDecisions"), () => { uiCtx.cancelConfirm(); ui.openOverview(); }, outline, sl(t("goResolveDecisions"), colors.foreground, fontSize.small, "500"), { disabled: busy }) : null}
          {tBtn(presentation.primaryLabel, () => uiCtx.executeConfirm(confirm), { ...btn, backgroundColor: presentation.isDestructive ? danger : colors.accent, opacity: busy ? 0.5 : 1 }, sl(presentation.primaryLabel, colors.accentForeground, fontSize.small), { disabled: busy })}
        </View>
      </View>
    </View>
  );
}
