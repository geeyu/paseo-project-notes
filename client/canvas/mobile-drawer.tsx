import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, Modal, ScrollView } from "@getpaseo/plugin/client/ui";
import { Pressable, Text, View } from "react-native";
import type { DesignView } from "../../shared/canvas/rpc";
import {
  changeMarkKey,
  groupArtboardsByStage,
  pendingChangeOf,
  type MobileCanvasMode,
} from "./mobile-overview";

type Translate = (key: string, values?: Record<string, string | number>) => string;

const space = { xs: 4, sm: 8, md: 12, lg: 16 } as const;
const font = { meta: 12, small: 13, body: 14, title: 16 } as const;
const radius = { sm: 6, md: 8, lg: 12, full: 999 } as const;

export interface MobileNavDrawerProps {
  open: boolean;
  theme: PluginTheme;
  t: Translate;
  view: DesignView;
  active: MobileCanvasMode | null;
  openDecisions: number;
  onClose(): void;
  onSelectOverview(): void;
  onSelectArtboard(id: string): void;
  onSelectReport(id: string): void;
}

/** Chapter directory drawer: overview, chapters with artboards and attached reports. */
export function MobileNavDrawer({
  open,
  theme,
  t,
  view,
  active,
  openDecisions,
  onClose,
  onSelectOverview,
  onSelectArtboard,
  onSelectReport,
}: MobileNavDrawerProps) {
  const { colors } = theme;
  const { groups, other } = groupArtboardsByStage(view.stages, view.artboards);
  const openByArtboard = new Map<string, number>();
  for (const comment of view.comments) {
    if (comment.status === "resolved") continue;
    openByArtboard.set(comment.anchor.artboardId, (openByArtboard.get(comment.anchor.artboardId) ?? 0) + 1);
  }
  const muted = { color: colors.foregroundMuted, fontSize: font.meta, lineHeight: 17 };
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
        <Text style={{ color: colors.accent, fontSize: font.meta, fontWeight: "600" }}>{t(changeMarkKey(change.kind))}</Text>
      </View>
    );
  };
  const artboardRow = (artboard: DesignView["artboards"][number]) => {
    const selected = active?.kind === "artboard" && active.id === artboard.id;
    const open = openByArtboard.get(artboard.id) ?? 0;
    return (
      <Pressable
        key={artboard.id}
        accessibilityRole="button"
        accessibilityLabel={t("showArtboard", { title: artboard.title })}
        accessibilityState={{ selected }}
        onPress={() => onSelectArtboard(artboard.id)}
        style={({ pressed }) => rowStyle(selected, pressed)}
      >
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Text numberOfLines={1} style={{ flexShrink: 1, color: colors.foreground, fontSize: font.small, fontWeight: selected ? "600" : "400" }}>
              {artboard.title}
            </Text>
            {marker(artboard.id)}
          </View>
          {artboard.note ? <Text numberOfLines={1} style={muted}>{artboard.note}</Text> : null}
        </View>
        {open > 0 ? (
          <View style={{ minWidth: 22, height: 20, paddingHorizontal: 6, borderRadius: 10, alignItems: "center", justifyContent: "center", backgroundColor: colors.surface2, borderWidth: 1, borderColor: colors.border }}>
            <Text style={{ color: colors.foreground, fontSize: font.meta, fontWeight: "600" }}>{open}</Text>
          </View>
        ) : null}
        {selected ? <Icon name="Check" size={15} color={colors.accent} /> : null}
      </Pressable>
    );
  };

  return (
    <Modal title={t("drawerTitle")} open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
      <Modal.Content scrollable={false} contentContainerStyle={{ gap: space.sm }}>
        <ScrollView style={{ maxHeight: 520 }} contentContainerStyle={{ gap: space.sm, paddingBottom: space.sm }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("catalogOverview")}
            accessibilityState={{ selected: active?.kind === "overview" }}
            onPress={onSelectOverview}
            style={({ pressed }) => rowStyle(active?.kind === "overview", pressed)}
          >
            <Icon name="Layers" size={16} color={colors.accent} />
            <Text style={{ flex: 1, color: colors.foreground, fontSize: font.body, fontWeight: "600" }}>{t("catalogOverview")}</Text>
            {openDecisions > 0 ? (
              <View style={{ minWidth: 22, height: 20, paddingHorizontal: 6, borderRadius: 10, alignItems: "center", justifyContent: "center", backgroundColor: colors.surface2, borderWidth: 1, borderColor: colors.statusWarning }}>
                <Text style={{ color: colors.statusWarning, fontSize: font.meta, fontWeight: "700" }}>{openDecisions}</Text>
              </View>
            ) : null}
            {active?.kind === "overview" ? <Icon name="Check" size={15} color={colors.accent} /> : null}
          </Pressable>

          {groups.map(({ stage, artboards }) => (
            <View key={stage.id} style={{ gap: 4 }}>
              <Text style={{ color: colors.foregroundMuted, fontSize: font.meta, fontWeight: "600", paddingHorizontal: space.xs, paddingTop: space.sm }}>
                {stage.title}
              </Text>
              {artboards.length === 0 ? (
                <Text style={{ ...muted, paddingHorizontal: space.xs }}>{t("drawerStageEmpty")}</Text>
              ) : (
                artboards.map((artboard) => artboardRow(artboard))
              )}
            </View>
          ))}

          {other.length > 0 ? (
            <View style={{ gap: 4 }}>
              <Text style={{ color: colors.foregroundMuted, fontSize: font.meta, fontWeight: "600", paddingHorizontal: space.xs, paddingTop: space.sm }}>
                {t("catalogOther")}
              </Text>
              {other.map((artboard) => artboardRow(artboard))}
            </View>
          ) : null}

          <View style={{ gap: 4, marginTop: space.sm, paddingTop: space.sm, borderTopWidth: 1, borderTopColor: colors.border }}>
            <Text style={{ color: colors.foregroundMuted, fontSize: font.meta, fontWeight: "600", paddingHorizontal: space.xs }}>
              {t("catalogReports", { count: view.reports.length })}
            </Text>
            {view.reports.length === 0 ? (
              <Text style={{ ...muted, paddingHorizontal: space.xs }}>{t("overviewNoReports")}</Text>
            ) : (
              view.reports.map((report) => {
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
                    <Icon name="FileText" size={15} color={colors.accent} />
                    <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                      <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: font.small, fontWeight: selected ? "600" : "400" }}>{report.title}</Text>
                      <Text numberOfLines={1} style={muted}>{t(`reportKind_${report.kind}`)}</Text>
                    </View>
                    {selected ? <Icon name="Check" size={15} color={colors.accent} /> : null}
                  </Pressable>
                );
              })
            )}
          </View>
        </ScrollView>
      </Modal.Content>
    </Modal>
  );
}

export interface MobileMoreAction {
  key: string;
  label: string;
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
  actions: readonly MobileMoreAction[];
  onClose(): void;
}

/** Overflow actions menu for the unique compact top bar. */
export function MobileMoreMenu({ open, theme, title, actions, onClose }: MobileMoreMenuProps) {
  const { colors } = theme;
  return (
    <Modal title={title} open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
      <Modal.Content scrollable={false} contentContainerStyle={{ gap: space.xs }}>
        {actions.map((action) => {
          const color = action.tone === "danger" ? colors.statusDanger : colors.foreground;
          return (
            <Pressable
              key={action.key}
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
                <Text style={{ color, fontSize: font.body }}>{action.label}</Text>
                {action.hint ? <Text style={{ color: colors.foregroundMuted, fontSize: font.meta, lineHeight: 16 }}>{action.hint}</Text> : null}
              </View>
            </Pressable>
          );
        })}
      </Modal.Content>
    </Modal>
  );
}
