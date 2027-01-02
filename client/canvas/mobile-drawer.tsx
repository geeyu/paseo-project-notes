import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { useEffect, useState, type ComponentType, type ReactNode } from "react";
import * as RN from "react-native";
import { Pressable, Text, TextInput, View, type ViewStyle } from "react-native";
import type { DesignView } from "../../shared/canvas/rpc";
import {
  changeMarkKey,
  groupArtboardsByStage,
  pendingChangeOf,
  type MobileCanvasMode,
} from "./mobile-overview";
import { backdropColor, fontSize, radius, space, toneColor } from "../kit";
import { isIos } from "../platform/capabilities";
import { KEY_SCOPE_PRIORITY, useKeyScope } from "../platform/key-scope";
import { createCanvasStyles } from "./shared-views";

const FILL: ViewStyle = { position: "absolute", top: 0, right: 0, bottom: 0, left: 0 };
const BOX_FILL: ViewStyle = { ...FILL, pointerEvents: "box-none" };
const overlayStyles = createCanvasStyles({
  root: BOX_FILL,
  center: { ...BOX_FILL, alignItems: "center", justifyContent: "center", padding: space.md },
  top: { ...BOX_FILL, alignItems: "center", justifyContent: "flex-start", paddingTop: 52, paddingHorizontal: 14 },
  sheet: { ...BOX_FILL, justifyContent: "flex-end" },
});

function resolveKeyboardAvoidingView(): ComponentType<Record<string, unknown>> {
  try {
    const candidate = (RN as unknown as { KeyboardAvoidingView?: ComponentType<Record<string, unknown>> }).KeyboardAvoidingView;
    if (candidate) return candidate;
  } catch { /* mocked react-native without KeyboardAvoidingView */ }
  return View as unknown as ComponentType<Record<string, unknown>>;
}

type Translate = (key: string, values?: Record<string, string | number>) => string;

export interface MobileOverlayProps {
  open: boolean;
  theme: PluginTheme;
  title: string;
  closeLabel: string;
  /** Accessible label for the dimmed backdrop; defaults to a localized label combining closeLabel and title. */
  backdropLabel?: string;
  onClose(): void;
  /** A busy action keeps the sheet open against backdrop taps and the close button. */
  dismissible?: boolean;
  /** `sheet` rises from the bottom; `center` is a centered card for short confirmations; `top` pins below the
   * status bar so an iOS keyboard never covers a comment input. */
  placement?: "sheet" | "center" | "top";
  zIndex?: number;
  /** Pinned action bar under the scrollable body so a limited height never clips the primary action. */
  footer?: ReactNode;
  children: ReactNode;
}

/**
 * An in-tree overlay: an absolutely positioned backdrop and card inside the viewer's own container.
 * It deliberately does not use a native Modal — the phone viewer already lives inside one when opened
 * from the chat footer, and iOS silently drops a native Modal nested inside another.
 */
export function MobileOverlay({
  open,
  theme,
  title,
  closeLabel,
  backdropLabel,
  onClose,
  dismissible = true,
  placement = "sheet",
  zIndex = 40,
  footer,
  children,
}: MobileOverlayProps) {
  useKeyScope(
    zIndex >= 50 ? KEY_SCOPE_PRIORITY.CONFIRM : KEY_SCOPE_PRIORITY.POPOVER,
    (event) => {
      if (event.key !== "Escape") return false;
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return true;
    },
    open && dismissible,
  );
  if (!open) return null;
  const { colors } = theme;
  const dismiss = () => {
    if (dismissible) onClose();
  };
  const card =
    placement === "center"
      ? { width: "100%" as const, maxWidth: 460, maxHeight: "84%" as const, borderRadius: 16 }
      : placement === "top"
        ? { width: "100%" as const, maxWidth: 460, maxHeight: 340, borderRadius: 16 }
        : { width: "100%" as const, maxHeight: "84%" as const, borderTopLeftRadius: 16, borderTopRightRadius: 16 };
  const resolvedBackdropLabel = backdropLabel ?? (title ? `${closeLabel} ${title}` : closeLabel);
  const AvoidView = resolveKeyboardAvoidingView();
  const useKav = placement === "sheet" || placement === "center";
  const PositionContainer = useKav ? AvoidView : View;
  const kavProps = useKav && AvoidView !== View ? { behavior: isIos() ? ("padding" as const) : undefined } : {};
  return (
    <View style={[overlayStyles.root, { zIndex }]}>
      <Pressable
        testID="mobile-overlay-backdrop"
        accessibilityRole="button"
        accessibilityLabel={resolvedBackdropLabel}
        onPress={dismiss}
        style={{ ...FILL, backgroundColor: backdropColor(theme) }}
      />
      <PositionContainer
        {...kavProps}
        testID={`mobile-overlay-${placement}`}
        style={overlayStyles[placement]}
      >
        <View
          style={{
            ...card,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: colors.surface0,
            overflow: "hidden",
          }}
        >
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: space.sm,
              paddingHorizontal: space.md,
              paddingVertical: space.xs,
              borderBottomWidth: 1,
              borderBottomColor: colors.border,
            }}
          >
            <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.title, fontWeight: "600" }}>
              {title}
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={closeLabel}
              onPress={dismiss}
              disabled={!dismissible}
              hitSlop={8}
              style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center", opacity: dismissible ? 1 : 0.4 }}
            >
              <Icon name="X" size={18} color={colors.foregroundMuted} />
            </Pressable>
          </View>
          <View style={{ flexShrink: 1, minHeight: 0, gap: space.sm, paddingHorizontal: space.md, paddingTop: space.sm, paddingBottom: footer ? space.sm : space.lg }}>
            {children}
          </View>
          {footer ? (
            <View style={{ flexShrink: 0, flexDirection: "row", alignItems: "center", justifyContent: "flex-end", gap: space.sm, paddingHorizontal: space.md, paddingVertical: space.sm, borderTopWidth: 1, borderTopColor: colors.border }}>
              {footer}
            </View>
          ) : null}
        </View>
      </PositionContainer>
    </View>
  );
}

export interface MobileNavDrawerProps {
  open: boolean;
  theme: PluginTheme;
  t: Translate;
  view: DesignView;
  active: MobileCanvasMode | null;
  openDecisions: number;
  isReadOnly?: boolean;
  onEditArtboard?(artboard: DesignView["artboards"][number]): void;
  onClose(): void;
  onSelectOverview(): void;
  onSelectArtboard(id: string): void;
  onSelectReport(id: string): void;
}

/** Chapter directory drawer: overview, searchable chapters with artboards and attached reports. */
export function MobileNavDrawer({
  open,
  theme,
  t,
  view,
  active,
  openDecisions,
  isReadOnly = false,
  onEditArtboard,
  onClose,
  onSelectOverview,
  onSelectArtboard,
  onSelectReport,
}: MobileNavDrawerProps) {
  const { colors } = theme;
  const [query, setQuery] = useState("");
  useEffect(() => {
    if (!open) setQuery("");
  }, [open]);

  const { groups, other } = groupArtboardsByStage(view.stages, view.artboards);
  const needle = query.trim().toLowerCase();
  const matchesText = (...fields: Array<string | null | undefined>): boolean =>
    !needle || fields.some((field) => typeof field === "string" && field.toLowerCase().includes(needle));
  const showOverview = !needle || matchesText(t("catalogOverview"), view.manifest?.title);
  const filteredGroups = groups
    .map(({ stage, artboards }) => {
      if (!needle) return { stage, artboards };
      if (matchesText(stage.title)) return { stage, artboards };
      const matched = artboards.filter((board) => matchesText(board.title, board.note));
      return { stage, artboards: matched };
    })
    .filter(({ artboards }) => !needle || artboards.length > 0);
  const filteredOther = needle ? other.filter((board) => matchesText(board.title, board.note)) : other;
  const filteredReports = needle
    ? view.reports.filter((report) => matchesText(report.title, report.summary, t(`reportKind_${report.kind}`)))
    : view.reports;
  const hasAnyMatch =
    showOverview ||
    filteredGroups.some((g) => g.artboards.length > 0) ||
    filteredOther.length > 0 ||
    filteredReports.length > 0;

  const openByArtboard = new Map<string, number>();
  for (const comment of view.comments) {
    if (comment.status === "resolved") continue;
    openByArtboard.set(comment.anchor.artboardId, (openByArtboard.get(comment.anchor.artboardId) ?? 0) + 1);
  }
  const muted = { color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 };
  const rowStyle = (selected: boolean, pressed: boolean) => ({
    minHeight: 44,
    flexDirection: "row" as const,
    alignItems: "center" as const,
    gap: space.sm,
    paddingHorizontal: space.md,
    paddingVertical: space.xs,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: selected ? colors.accent : colors.border,
    backgroundColor: selected ? colors.surface2 : pressed ? colors.surface1 : colors.surface0,
  });
  const marker = (artboardId: string) => {
    const change = pendingChangeOf(artboardId, view.workflow.pendingChanges);
    if (!change) return null;
    return (
      <View style={{ paddingHorizontal: 5, paddingVertical: 1, borderRadius: radius.full, backgroundColor: colors.surface2 }}>
        <Text style={{ color: toneColor(theme, "accent", "text"), fontSize: fontSize.meta, fontWeight: "600" }}>{t(changeMarkKey(change.kind))}</Text>
      </View>
    );
  };
  const artboardRow = (artboard: DesignView["artboards"][number]) => {
    const selected = active?.kind === "artboard" && active.id === artboard.id;
    const openCount = openByArtboard.get(artboard.id) ?? 0;
    const showEdit = !isReadOnly && Boolean(onEditArtboard);
    const selectButton = (
      <Pressable
        key={showEdit ? undefined : artboard.id}
        accessibilityRole="button"
        accessibilityLabel={t("showArtboard", { title: artboard.title })}
        accessibilityState={{ selected }}
        onPress={() => onSelectArtboard(artboard.id)}
        style={({ pressed }) => ({ ...rowStyle(selected, pressed), ...(showEdit ? { flex: 1, minWidth: 0 } : {}) })}
      >
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Text numberOfLines={1} style={{ flexShrink: 1, color: colors.foreground, fontSize: fontSize.small, fontWeight: selected ? "600" : "400" }}>
              {artboard.title}
            </Text>
            {marker(artboard.id)}
          </View>
          {artboard.note ? <Text numberOfLines={1} style={muted}>{artboard.note}</Text> : null}
        </View>
        {openCount > 0 ? (
          <View style={{ minWidth: 22, height: 20, paddingHorizontal: 6, borderRadius: 10, alignItems: "center", justifyContent: "center", backgroundColor: colors.surface2, borderWidth: 1, borderColor: colors.border }}>
            <Text style={{ color: colors.foreground, fontSize: fontSize.meta, fontWeight: "600" }}>{openCount}</Text>
          </View>
        ) : null}
        {selected ? <Icon name="Check" size={15} color={toneColor(theme, "accent", "mark")} /> : null}
      </Pressable>
    );
    if (!showEdit) return selectButton;
    return (
      <View key={artboard.id} style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
        {selectButton}
        <Pressable
          testID={`mobile-drawer-edit-artboard-${artboard.id}`}
          accessibilityRole="button"
          accessibilityLabel={`${t("mobileEditArtboard")} ${artboard.title}`}
          onPress={() => onEditArtboard!(artboard)}
          style={({ pressed }) => ({
            width: 44,
            height: 44,
            flexShrink: 0,
            alignItems: "center",
            justifyContent: "center",
            borderRadius: radius.md,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: pressed ? colors.surface2 : colors.surface1,
          })}
        >
          <Icon name="Pencil" size={15} color={colors.foregroundMuted} />
        </Pressable>
      </View>
    );
  };

  return (
    <MobileOverlay open={open} theme={theme} title={t("drawerTitle")} closeLabel={t("close")} onClose={onClose} placement="sheet" zIndex={40}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: space.sm,
          paddingHorizontal: space.md,
          minHeight: 42,
          borderRadius: radius.md,
          borderWidth: 1,
          borderColor: colors.border,
          backgroundColor: colors.surface1,
        }}
      >
        <Icon name="Search" size={15} color={colors.foregroundMuted} />
        <TextInput
          testID="mobile-drawer-search"
          value={query}
          onChangeText={setQuery}
          placeholder={t("mobileDrawerSearch")}
          placeholderTextColor={colors.foregroundMuted}
          accessibilityLabel={t("mobileDrawerSearch")}
          style={{
            flex: 1,
            minWidth: 0,
            paddingVertical: 8,
            color: colors.foreground,
            fontSize: 16,
          }}
        />
        {query.length > 0 ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("close")}
            hitSlop={8}
            onPress={() => setQuery("")}
            style={{ width: 28, height: 28, alignItems: "center", justifyContent: "center" }}
          >
            <Icon name="X" size={14} color={colors.foregroundMuted} />
          </Pressable>
        ) : null}
      </View>

      <ScrollView style={{ flexShrink: 1 }} keyboardShouldPersistTaps="handled" contentContainerStyle={{ gap: space.sm, paddingBottom: space.sm }}>
        {!hasAnyMatch ? (
          <Text style={{ ...muted, paddingHorizontal: space.xs, paddingVertical: space.md }}>{t("commandPaletteEmpty")}</Text>
        ) : null}

        {showOverview ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("catalogOverview")}
            accessibilityState={{ selected: active?.kind === "overview" }}
            onPress={onSelectOverview}
            style={({ pressed }) => rowStyle(active?.kind === "overview", pressed)}
          >
            <Icon name="Layers" size={16} color={toneColor(theme, "accent", "mark")} />
            <Text style={{ flex: 1, color: colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>{t("catalogOverview")}</Text>
            {openDecisions > 0 ? (
              <View style={{ minWidth: 22, height: 20, paddingHorizontal: 6, borderRadius: 10, alignItems: "center", justifyContent: "center", backgroundColor: colors.surface2, borderWidth: 1, borderColor: colors.statusWarning }}>
                <Text style={{ color: colors.statusWarning, fontSize: fontSize.meta, fontWeight: "700" }}>{openDecisions}</Text>
              </View>
            ) : null}
            {active?.kind === "overview" ? <Icon name="Check" size={15} color={toneColor(theme, "accent", "mark")} /> : null}
          </Pressable>
        ) : null}

        {filteredGroups.map(({ stage, artboards }) => (
          <View key={stage.id} style={{ gap: 4 }}>
            <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600", paddingHorizontal: space.xs, paddingTop: space.sm }}>
              {stage.title}
            </Text>
            {artboards.length === 0 ? (
              <Text style={{ ...muted, paddingHorizontal: space.xs }}>{t("drawerStageEmpty")}</Text>
            ) : (
              artboards.map((artboard) => artboardRow(artboard))
            )}
          </View>
        ))}

        {filteredOther.length > 0 ? (
          <View style={{ gap: 4 }}>
            <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600", paddingHorizontal: space.xs, paddingTop: space.sm }}>
              {t("catalogOther")}
            </Text>
            {filteredOther.map((artboard) => artboardRow(artboard))}
          </View>
        ) : null}

        {(!needle || filteredReports.length > 0) ? (
          <View style={{ gap: 4, marginTop: space.sm, paddingTop: space.sm, borderTopWidth: 1, borderTopColor: colors.border }}>
            <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600", paddingHorizontal: space.xs }}>
              {t("catalogReports", { count: filteredReports.length })}
            </Text>
            {filteredReports.length === 0 ? (
              <Text style={{ ...muted, paddingHorizontal: space.xs }}>{t("overviewNoReports")}</Text>
            ) : (
              filteredReports.map((report) => {
                const selected = active?.kind === "report" && active.id === report.id;
                return (
                  <Pressable
                    key={report.id}
                    accessibilityRole="button"
                    accessibilityLabel={report.title}
                    accessibilityState={{ selected }}
                    onPress={() => onSelectReport(report.id)}
                    style={({ pressed }) => rowStyle(selected, pressed)}
                  >
                    <Icon name="FileText" size={15} color={toneColor(theme, "accent", "mark")} />
                    <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                      <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: selected ? "600" : "400" }}>{report.title}</Text>
                      <Text numberOfLines={1} style={muted}>{t(`reportKind_${report.kind}`)}</Text>
                    </View>
                    {selected ? <Icon name="Check" size={15} color={toneColor(theme, "accent", "mark")} /> : null}
                  </Pressable>
                );
              })
            )}
          </View>
        ) : null}
      </ScrollView>
    </MobileOverlay>
  );
}

export interface MobileMoreAction {
  key: string;
  label: string;
  section?: string;
  icon?: string;
  hint?: string;
  disabled?: boolean;
  tone?: "danger";
  onPress(): void;
}

export interface MobileMoreMenuProps {
  open: boolean;
  theme: PluginTheme;
  title: string;
  closeLabel: string;
  actions: readonly MobileMoreAction[];
  onClose(): void;
}

/** Overflow actions menu for the unique compact top bar, supporting optional section headers. */
export function MobileMoreMenu({ open, theme, title, closeLabel, actions, onClose }: MobileMoreMenuProps) {
  const { colors } = theme;
  return (
    <MobileOverlay open={open} theme={theme} title={title} closeLabel={closeLabel} onClose={onClose} placement="sheet" zIndex={40}>
      <ScrollView style={{ flexShrink: 1 }} keyboardShouldPersistTaps="handled" contentContainerStyle={{ gap: 2, paddingBottom: 8 }}>
        {actions.map((action, index) => {
          const prevSection = index > 0 ? actions[index - 1]?.section : undefined;
          const showSectionHeader = Boolean(action.section && action.section !== prevSection);
          const color = action.tone === "danger" ? colors.statusDanger : colors.foreground;
          return (
            <View key={action.key}>
              {showSectionHeader ? (
                <View
                  style={{
                    paddingHorizontal: space.md,
                    paddingTop: index === 0 ? space.xs : space.md,
                    paddingBottom: space.xs,
                    marginTop: index === 0 ? 0 : space.xs,
                    borderTopWidth: index === 0 ? 0 : 1,
                    borderTopColor: colors.border,
                  }}
                >
                  <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>
                    {action.section}
                  </Text>
                </View>
              ) : null}
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={action.label}
                accessibilityState={{ disabled: !!action.disabled }}
                disabled={action.disabled}
                onPress={() => {
                  onClose();
                  action.onPress();
                }}
                style={({ pressed }) => ({
                  minHeight: 48,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: space.md,
                  paddingHorizontal: space.md,
                  borderRadius: radius.md,
                  backgroundColor: pressed ? colors.surface2 : "transparent",
                  opacity: action.disabled ? 0.45 : 1,
                })}
              >
                {action.icon ? <Icon name={action.icon} size={16} color={action.tone === "danger" ? colors.statusDanger : colors.foregroundMuted} /> : null}
                <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                  <Text style={{ color, fontSize: fontSize.body }}>{action.label}</Text>
                  {action.hint ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 16 }}>{action.hint}</Text> : null}
                </View>
              </Pressable>
            </View>
          );
        })}
      </ScrollView>
    </MobileOverlay>
  );
}
