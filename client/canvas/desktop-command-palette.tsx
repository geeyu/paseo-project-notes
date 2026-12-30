import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import type { DesignWorkflowFile } from "../../shared/canvas/design";
import type { DesignView } from "../../shared/canvas/rpc";
import { backdropColor, elevationStyle, fontSize, radius, space, toneColor } from "../kit";
import { isWeb } from "../platform/capabilities";
import {
  formatShortcutLabel,
  getPluginCommandRegistry,
  type CommandDescriptor,
} from "../platform/command-registry";
import { KEY_SCOPE_PRIORITY, useKeyScope } from "../platform/key-scope";
import { createPaletteSearcher } from "./palette-search";
import { WEB_SCROLL_Y } from "./shared-views";
import type { WorkflowTranslate } from "./use-design-workflow";

export interface CommandPaletteItem {
  id: string;
  group: "mode" | "artboard" | "report" | "decision" | "comment" | "action";
  title: string;
  subtitle?: string;
  badge?: string;
  keywords?: string;
  icon: string;
  onSelect(): void;
}

export interface BuildDesktopCommandItemsParams {
  t: WorkflowTranslate;
  view: DesignView | null;
  displayedView: DesignView | null;
  workflow: DesignWorkflowFile | null;
  manifest: DesignView["manifest"] | null;
  totalArtboards: number;
  selectedArtboard: string | null;
  availableBaselines: readonly string[];
  openByArtboard: ReadonlyMap<string, number>;
  reports: DesignView["reports"];
  primary: { key: string; label: string; disabled: boolean; onPress(): void };
  fullscreen: boolean;
  onToggleFullscreen?(): void;
  openOverview(): void;
  openPresent(artboardId?: string | null): void;
  openBoard(artboardId?: string | null): void;
  openDemo(artboardId?: string | null): void;
  openCompare(version: string): void;
  selectCatalogArtboard(artboardId: string): void;
  openReport(reportId: string): void;
  openDecisionsDrawer(): void;
  locateCommentInDrawer(commentId: string, artboardId: string): void;
  runGate(): void;
  toggleDrawer(): void;
  publish(): void;
}

export function buildDesktopCommandItems(p: BuildDesktopCommandItemsParams): CommandPaletteItem[] {
  const {
    t,
    view,
    displayedView,
    workflow,
    manifest,
    totalArtboards,
    selectedArtboard,
    availableBaselines,
    openByArtboard,
    reports,
    primary,
    fullscreen,
    onToggleFullscreen,
  } = p;
  const list: CommandPaletteItem[] = [
    { id: "mode-overview", group: "mode", title: t("modeOverviewShort"), subtitle: t("catalogOverview"), icon: "FileText", onSelect: p.openOverview },
    { id: "mode-present", group: "mode", title: t("modePresentShort"), subtitle: t("desktopPresentMode"), icon: "Presentation", onSelect: () => p.openPresent() },
    { id: "mode-board", group: "mode", title: t("modeBoardShort"), subtitle: t("desktopAllArtboards"), icon: "LayoutGrid", onSelect: () => p.openBoard(null) },
  ];
  if (displayedView && totalArtboards > 0) {
    list.push({ id: "mode-demo", group: "mode", title: t("desktopDemoShort"), subtitle: t("demoModeLabel"), icon: "Play", onSelect: () => p.openDemo(selectedArtboard) });
  }
  for (const ver of availableBaselines) {
    list.push({
      id: `compare-${ver}`,
      group: "mode",
      title: t("compareSelectBaseline", { version: ver }),
      subtitle: t("compareTitle"),
      badge: ver,
      icon: "GitCompare",
      onSelect: () => p.openCompare(ver),
    });
  }
  const stageById = new Map((view?.stages ?? []).map((s) => [s.id, s]));
  const boardTitleById = new Map((view?.artboards ?? []).map((a) => [a.id, a.title]));
  for (const board of view?.artboards ?? []) {
    const stage = board.stageId ? stageById.get(board.stageId) : undefined;
    const openCount = openByArtboard.get(board.id) ?? 0;
    list.push({
      id: `board-${board.id}`,
      group: "artboard",
      title: board.title,
      ...(stage ? { subtitle: stage.title } : {}),
      ...(openCount > 0 ? { badge: t("desktopCommentBadge", { count: openCount }) } : {}),
      keywords: `${board.id} ${board.file}`,
      icon: "Frame",
      onSelect: () => p.selectCatalogArtboard(board.id),
    });
  }
  for (const report of reports) {
    list.push({
      id: `report-${report.id}`,
      group: "report",
      title: report.title,
      badge: t("directoryReport"),
      icon: "FileCheck2",
      onSelect: () => p.openReport(report.id),
    });
  }
  for (const decision of workflow?.decisions ?? []) {
    list.push({
      id: `decision-${decision.id}`,
      group: "decision",
      title: decision.title,
      subtitle: decision.context,
      badge: decision.status === "open" ? t("overviewDecisionOpen") : t("overviewDecisionResolved"),
      keywords: decision.id,
      icon: "CheckSquare",
      onSelect: p.openDecisionsDrawer,
    });
  }
  for (const comment of view?.comments ?? []) {
    const boardTitle = boardTitleById.get(comment.anchor.artboardId) ?? comment.anchor.artboardId;
    list.push({
      id: `comment-${comment.id}`,
      group: "comment",
      title: `#${comment.number ?? "?"} ${comment.body}`,
      subtitle: boardTitle,
      badge: comment.status === "resolved" ? t("status_resolved") : t("status_pending"),
      icon: "MessageSquare",
      onSelect: () => p.locateCommentInDrawer(comment.id, comment.anchor.artboardId),
    });
  }
  if (manifest) {
    list.push(
      { id: "act-gate", group: "action", title: t("desktopGateShort"), subtitle: t("gateReportTitle"), icon: "ShieldCheck", onSelect: p.runGate },
      { id: "act-drawer", group: "action", title: t("desktopDrawerToggle"), icon: "PanelRight", onSelect: p.toggleDrawer },
      { id: "act-share", group: "action", title: t("desktopShare"), icon: "Share2", onSelect: p.publish },
    );
  }
  if (workflow && !primary.disabled) {
    list.push({ id: `act-primary-${primary.key}`, group: "action", title: primary.label, icon: "Sparkles", onSelect: () => primary.onPress() });
  }
  if (onToggleFullscreen) {
    list.push({
      id: "act-fullscreen",
      group: "action",
      title: fullscreen ? t("desktopExitFullscreen") : t("desktopFullscreen"),
      icon: fullscreen ? "Minimize2" : "Maximize2",
      onSelect: onToggleFullscreen,
    });
  }
  return list;
}

const PALETTE_GROUPS = new Set<CommandPaletteItem["group"]>([
  "mode",
  "artboard",
  "report",
  "decision",
  "comment",
  "action",
]);

/** Adapts a typed `CommandDescriptor` from `CommandRegistry` into a searchable palette row. */
export function commandDescriptorToPaletteItem(command: CommandDescriptor): CommandPaletteItem {
  const group: CommandPaletteItem["group"] =
    command.group && PALETTE_GROUPS.has(command.group as CommandPaletteItem["group"])
      ? (command.group as CommandPaletteItem["group"])
      : "action";
  const firstShortcut = Array.isArray(command.shortcut) ? command.shortcut[0] : command.shortcut;
  return {
    id: command.id,
    group,
    title: command.title,
    ...(firstShortcut ? { badge: formatShortcutLabel(firstShortcut) } : {}),
    ...(command.keywords?.length ? { keywords: command.keywords.join(" ") } : {}),
    icon: command.icon ?? "Sparkles",
    onSelect: () => {
      void command.execute();
    },
  };
}

export interface DesktopCommandPaletteProps {
  theme: PluginTheme;
  t: WorkflowTranslate;
  items: readonly CommandPaletteItem[];
  onClose(): void;
}

/**
 * Global Cmd/Ctrl+K command palette: Fuse.js-powered search over artboards, attached reports,
 * decisions, comments, workspace modes, quick actions, and live `"canvas"` `CommandRegistry` entries.
 */
export function DesktopCommandPalette({ theme, t, items, onClose }: DesktopCommandPaletteProps) {
  const { colors } = theme;
  const muted = colors.foregroundMuted;
  const accentText = toneColor(theme, "accent", "text");
  const accentSoft = toneColor(theme, "accent", "soft");
  const accentLine = toneColor(theme, "accent", "line");

  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<TextInput | null>(null);
  const executedRef = useRef(false);

  const registry = getPluginCommandRegistry();
  const [registryRev, setRegistryRev] = useState(0);
  useEffect(() => registry.subscribe(() => setRegistryRev((rev) => rev + 1)), [registry]);

  const mergedItems = useMemo<readonly CommandPaletteItem[]>(() => {
    const registered = registry.list({ scope: "canvas" });
    if (registered.length === 0) return items;
    const seen = new Set(items.map((item) => item.id));
    const extras: CommandPaletteItem[] = [];
    for (const command of registered) {
      if (seen.has(command.id)) continue;
      seen.add(command.id);
      extras.push(commandDescriptorToPaletteItem(command));
    }
    return extras.length > 0 ? [...items, ...extras] : items;
  }, [items, registry, registryRev]);

  const searcher = useMemo(() => createPaletteSearcher(mergedItems), [mergedItems]);
  const filtered = useMemo(() => searcher.search(query), [searcher, query]);
  const visible = useMemo(() => filtered.slice(0, 60), [filtered]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query, visible.length]);

  useEffect(() => {
    if (!isWeb()) return;
    const id = setTimeout(() => inputRef.current?.focus?.(), 0);
    return () => clearTimeout(id);
  }, []);

  const execute = (item: CommandPaletteItem | undefined) => {
    if (!item || executedRef.current) return;
    executedRef.current = true;
    onClose();
    item.onSelect();
  };

  useKeyScope(
    KEY_SCOPE_PRIORITY.POPOVER,
    (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
        return true;
      }
      if (event.key === "ArrowDown") {
        event.preventDefault();
        event.stopPropagation();
        setActiveIndex((prev) => (visible.length > 0 ? (prev + 1) % visible.length : 0));
        return true;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        event.stopPropagation();
        setActiveIndex((prev) => (visible.length > 0 ? (prev - 1 + visible.length) % visible.length : 0));
        return true;
      }
      if (event.key === "Enter" && visible.length > 0) {
        event.preventDefault();
        event.stopPropagation();
        execute(visible[activeIndex] ?? visible[0]);
        return true;
      }
      return false;
    },
    true,
  );

  return (
    <View
      testID="command-palette"
      style={{
        position: (isWeb() ? "fixed" : "absolute") as never,
        top: 0,
        right: 0,
        bottom: 0,
        left: 0,
        zIndex: 140,
        alignItems: "center",
        paddingTop: 64,
        backgroundColor: backdropColor(theme),
      }}
    >
      <Pressable
        testID="command-palette-backdrop"
        accessibilityRole="button"
        accessibilityLabel={t("close")}
        onPress={onClose}
        style={{ position: "absolute" as never, top: 0, right: 0, bottom: 0, left: 0 }}
      />
      <View
        style={[
          {
            width: 560,
            maxWidth: "92%",
            maxHeight: "74%",
            borderRadius: radius.lg,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: colors.surface1,
            overflow: "hidden",
          },
          elevationStyle("lg", theme),
        ]}
      >
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: space.sm,
            paddingHorizontal: 14,
            minHeight: 46,
            borderBottomWidth: 1,
            borderBottomColor: colors.border,
            backgroundColor: colors.surface0,
          }}
        >
          <Icon name="Search" size={15} color={muted} />
          <TextInput
            ref={inputRef}
            testID="command-palette-input"
            accessibilityLabel={t("commandPalettePlaceholder")}
            placeholder={t("commandPalettePlaceholder")}
            placeholderTextColor={muted}
            value={query}
            onChangeText={setQuery}
            onSubmitEditing={() => execute(visible[activeIndex] ?? visible[0])}
            style={{
              flex: 1,
              minHeight: 34,
              color: colors.foreground,
              fontSize: fontSize.body,
              outlineStyle: "none" as never,
            }}
          />
          {query ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("cancel")}
              onPress={() => setQuery("")}
              style={{ width: 24, height: 24, alignItems: "center", justifyContent: "center" }}
            >
              <Icon name="X" size={13} color={muted} />
            </Pressable>
          ) : null}
          <View
            style={{
              paddingHorizontal: 6,
              paddingVertical: space.xxs,
              borderRadius: radius.sm,
              borderWidth: 1,
              borderColor: colors.border,
              backgroundColor: colors.surface1,
            }}
          >
            <Text style={{ color: muted, fontSize: fontSize.meta, fontWeight: "600" }}>ESC</Text>
          </View>
        </View>

        <View style={{ maxHeight: 420, padding: 6, gap: space.xxs, ...WEB_SCROLL_Y }}>
          {visible.length === 0 ? (
            <View style={{ paddingVertical: 28, alignItems: "center" }}>
              <Text style={{ color: muted, fontSize: fontSize.small }}>{t("commandPaletteEmpty")}</Text>
            </View>
          ) : (
            visible.map((item, idx) => {
              const active = idx === activeIndex;
              return (
                <Pressable
                  key={item.id}
                  testID={`command-item-${item.id}`}
                  accessibilityRole="button"
                  accessibilityLabel={item.title}
                  accessibilityState={{ selected: active }}
                  onPress={() => execute(item)}
                  style={({ pressed }) => ({
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 10,
                    minHeight: 38,
                    paddingHorizontal: 10,
                    paddingVertical: 6,
                    borderRadius: radius.md,
                    borderWidth: 1,
                    borderColor: active ? accentLine : "transparent",
                    backgroundColor: active ? accentSoft : pressed ? colors.surface2 : "transparent",
                  })}
                >
                  <Icon name={item.icon} size={15} color={active ? accentText : muted} />
                  <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
                    <Text
                      numberOfLines={1}
                      style={{
                        color: active ? accentText : colors.foreground,
                        fontSize: fontSize.small,
                        fontWeight: active ? "600" : "500",
                      }}
                    >
                      {item.title}
                    </Text>
                    {item.subtitle ? (
                      <Text numberOfLines={1} style={{ color: muted, fontSize: fontSize.meta }}>
                        {item.subtitle}
                      </Text>
                    ) : null}
                  </View>
                  {item.badge ? (
                    <View
                      style={{
                        paddingHorizontal: 6,
                        paddingVertical: space.xxs,
                        borderRadius: radius.sm,
                        backgroundColor: colors.surface2,
                      }}
                    >
                      <Text style={{ color: muted, fontSize: fontSize.meta, fontWeight: "600" }}>{item.badge}</Text>
                    </View>
                  ) : null}
                </Pressable>
              );
            })
          )}
        </View>
      </View>
    </View>
  );
}
