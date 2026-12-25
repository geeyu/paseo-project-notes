import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import type { DesignWorkflowFile } from "../../shared/canvas/design";
import type { ArtboardView, DesignView } from "../../shared/canvas/rpc";
import { MOBILE_FONT as size, MOBILE_RADIUS as radius, MOBILE_SPACE as space, type ConfirmKind } from "./mobile-dialogs";
import type { MobileCanvasMode } from "./mobile-overview";
import { toneColor } from "../kit";

type Translate = (key: string, values?: Record<string, string | number>) => string;

export interface MobileBottomBarProps {
  theme: PluginTheme;
  t: Translate;
  current: DesignView | null;
  workflow: DesignWorkflowFile | undefined;
  mode: MobileCanvasMode | null;
  activeBoard: ArtboardView | null;
  orderedArtboards: ArtboardView[];
  activeOrder: number;
  directoryTitle: string;
  showCatalogWord: boolean;
  pagePosition: string | null;
  openTotal: number;
  annotate: boolean;
  isReadOnly: boolean;
  agentId: string | null;
  sendDisabledReason: string | null;
  starter: boolean;
  devAgents: DesignView["devAgents"];
  needsSync: boolean;
  publishing: boolean;
  actionBusy: string | null;
  sendingComments: boolean;
  onOpenOverview(): void;
  onOpenDrawer(): void;
  onToggleAnnotate(): void;
  onOpenComments(): void;
  onSendPendingComments(): void;
  onDeliver(): void;
  onAskAgentDraft(): void;
  onConfirm(kind: ConfirmKind): void;
  onStartImplementation(): void;
  onOpenDevPage(): void;
  onOpenArtboard(id: string): void;
  /** Jumps straight from overview into the first annotatable artboard with annotate mode enabled. */
  onQuickAnnotate?(id: string): void;
}

export function MobileBottomBar({
  theme, t, current, workflow, mode, activeBoard, orderedArtboards, activeOrder, directoryTitle, showCatalogWord,
  pagePosition, openTotal, annotate, isReadOnly, agentId, sendDisabledReason, starter, devAgents, needsSync,
  publishing, actionBusy, sendingComments, onOpenOverview, onOpenDrawer, onToggleAnnotate, onOpenComments,
  onSendPendingComments, onDeliver, onAskAgentDraft, onConfirm, onStartImplementation, onOpenDevPage, onOpenArtboard,
  onQuickAnnotate,
}: MobileBottomBarProps) {
  const colors = theme.colors;
  if (!current?.manifest || !workflow) return null;

  const shareAction = () => (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={t("actionShare")}
      accessibilityState={{ disabled: publishing || !current?.manifest, busy: publishing }}
      disabled={publishing || !current?.manifest}
      onPress={() => onDeliver()}
      style={({ pressed }) => ({
        flex: 1,
        minHeight: 44,
        alignItems: "center",
        justifyContent: "center",
        borderRadius: radius.md,
        borderWidth: 1,
        borderColor: colors.accent,
        backgroundColor: colors.surface1,
        opacity: publishing || !current?.manifest ? 0.45 : pressed ? 0.8 : 1,
      })}
    >
      {publishing ? (
        <ActivityIndicator size="small" color={toneColor(theme, "accent", "mark")} />
      ) : (
        <Text numberOfLines={1} style={{ color: toneColor(theme, "accent", "text"), fontSize: size.small, fontWeight: "600" }}>{t("actionShare")}</Text>
      )}
    </Pressable>
  );

  if (mode?.kind === "report") {
    return (
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.sm, paddingTop: space.sm, paddingBottom: space.sm, borderTopWidth: 1, borderTopColor: colors.border, backgroundColor: colors.surface0 }}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("catalog")}
          onPress={onOpenDrawer}
          style={({ pressed }) => ({ flex: 1, minWidth: 0, minHeight: 44, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 3, paddingHorizontal: space.sm, borderRadius: radius.md, borderWidth: 1, borderColor: colors.border, backgroundColor: pressed ? colors.surface2 : colors.surface1 })}
        >
          <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: size.meta, fontWeight: "600" }}>{directoryTitle}</Text>
          <Text style={{ color: colors.foregroundMuted, fontSize: size.meta }}>▴</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("actionBackOverview")}
          onPress={onOpenOverview}
          style={({ pressed }) => ({ flex: 1, minHeight: 44, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 4, borderRadius: radius.md, backgroundColor: colors.surface1, opacity: pressed ? 0.8 : 1 })}
        >
          <Icon name="ChevronLeft" size={16} color={colors.foreground} />
          <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: size.small, fontWeight: "600" }}>{t("actionBackOverview")}</Text>
        </Pressable>
        {shareAction()}
      </View>
    );
  }

  const hasPending = openTotal > 0;
  const firstArtboard = orderedArtboards[0] ?? null;
  const firstAnnotatable = orderedArtboards.find((board) => board.kind !== "image") ?? null;
  const isOverview = mode?.kind === "overview";
  const isOverviewStartReading = isOverview && !hasPending;
  const middleDisabled = isOverviewStartReading
    ? !firstArtboard
    : hasPending
      ? false
      : isReadOnly || !activeBoard || activeBoard.kind === "image";
  const middleLabel = hasPending
    ? t("pendingSlot", { count: openTotal })
    : isOverviewStartReading
      ? t("mobileStartReading")
      : annotate
        ? t("annotateDone")
        : t("commentsSlot");
  const middleA11y = hasPending
    ? t("comments")
    : isOverviewStartReading
      ? t("mobileStartReading")
      : t("annotate");
  const onMiddle = () => {
    if (hasPending) onOpenComments();
    else if (isOverviewStartReading) {
      if (firstArtboard) onOpenArtboard(firstArtboard.id);
    } else if (activeBoard && activeBoard.kind !== "image" && !isReadOnly) {
      onToggleAnnotate();
    }
  };

  const primary = (() => {
    if (isReadOnly || !current?.manifest) {
      return { key: "share", label: t("actionShare"), disabled: publishing, onPress: () => onDeliver() };
    }
    if (workflow.state === "drafting" && starter) {
      return {
        key: "ask-agent-draft",
        label: t("actionAskAgentDraft"),
        disabled: actionBusy !== null,
        onPress: () => onAskAgentDraft(),
      };
    }
    if (workflow.state === "drafting" || workflow.state === "in_review") {
      return {
        key: "confirm-design",
        label: t("actionConfirmDesign"),
        disabled: actionBusy !== null,
        onPress: () => onConfirm("approve"),
      };
    }
    if (workflow.state === "revising") {
      return {
        key: "confirm-revision",
        label: t("actionConfirmRevision"),
        disabled: actionBusy !== null,
        onPress: () => onConfirm("approve"),
      };
    }
    if (workflow.state === "delivered") {
      return { key: "share", label: t("actionShare"), disabled: publishing, onPress: () => onDeliver() };
    }
    if (devAgents.length === 0) {
      return {
        key: "start-implementation",
        label: t("actionStartImplementation"),
        disabled: actionBusy !== null,
        onPress: () => onStartImplementation(),
      };
    }
    if (needsSync) {
      return {
        key: "sync-dev",
        label: t("actionSyncToDev"),
        disabled: actionBusy !== null,
        onPress: () => onConfirm("sync"),
      };
    }
    return { key: "open-dev", label: t("actionOpenDevPage"), disabled: false, onPress: onOpenDevPage };
  })();

  const atFirst = activeOrder <= 0;
  const atLast = activeOrder < 0 || activeOrder >= orderedArtboards.length - 1;
  const compactPending = mode?.kind === "artboard" && hasPending;
  const compactPendingBadge = compactPending && !showCatalogWord;
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        paddingHorizontal: space.sm,
        paddingTop: space.sm,
        paddingBottom: space.sm,
        borderTopWidth: 1,
        borderTopColor: colors.border,
        backgroundColor: colors.surface0,
      }}
    >
      {mode?.kind === "artboard" && activeBoard ? (
        <View style={{ flexShrink: 0, minWidth: 126, flexDirection: "row", alignItems: "center", borderRadius: radius.md, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1, overflow: "hidden" }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("artboardPrev")}
            accessibilityState={{ disabled: atFirst }}
            disabled={atFirst}
            onPress={() => { const target = orderedArtboards[activeOrder - 1]; if (target) onOpenArtboard(target.id); }}
            style={{ width: 44, height: 44, minHeight: 44, alignItems: "center", justifyContent: "center", opacity: atFirst ? 0.35 : 1 }}
          >
            <Icon name="ChevronLeft" size={18} color={colors.foreground} />
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("catalog")}
            onPress={onOpenDrawer}
            style={({ pressed }) => ({ flex: 1, minWidth: 38, minHeight: 44, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 2, paddingHorizontal: 2, backgroundColor: pressed ? colors.surface2 : "transparent" })}
          >
            <Text numberOfLines={1} style={{ flexShrink: 0, color: colors.foreground, fontSize: size.meta, fontWeight: "600", fontVariant: ["tabular-nums"] }}>{pagePosition}</Text>
            {showCatalogWord ? <Text numberOfLines={1} style={{ flexShrink: 1, minWidth: 0, color: colors.foreground, fontSize: size.meta, fontWeight: "600" }}>{t("directoryCatalog")}</Text> : null}
            <Text style={{ flexShrink: 0, color: colors.foregroundMuted, fontSize: size.meta }}>▴</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("artboardNext")}
            accessibilityState={{ disabled: atLast }}
            disabled={atLast}
            onPress={() => { const target = orderedArtboards[activeOrder + 1]; if (target) onOpenArtboard(target.id); }}
            style={{ width: 44, height: 44, minHeight: 44, alignItems: "center", justifyContent: "center", opacity: atLast ? 0.35 : 1 }}
          >
            <Icon name="ChevronRight" size={18} color={colors.foreground} />
          </Pressable>
        </View>
      ) : (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("catalog")}
          onPress={onOpenDrawer}
          style={({ pressed }) => ({
            flex: 1,
            minWidth: 0,
            minHeight: 44,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "center",
            gap: 4,
            paddingHorizontal: space.sm,
            borderRadius: radius.md,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: pressed ? colors.surface2 : colors.surface1,
          })}
        >
          <Text numberOfLines={1} style={{ flexShrink: 1, color: colors.foreground, fontSize: size.meta, fontWeight: "600" }}>{directoryTitle}</Text>
          <Text style={{ color: colors.foregroundMuted, fontSize: size.meta }}>▴</Text>
        </Pressable>
      )}

      {hasPending && mode?.kind === "artboard" && activeBoard && activeBoard.kind !== "image" && !isReadOnly ? (
        <Pressable
          testID="canvas-annotate-toggle"
          accessibilityRole="button"
          accessibilityLabel={annotate ? t("annotateDone") : t("annotate")}
          accessibilityState={{ selected: annotate }}
          onPress={onToggleAnnotate}
          style={({ pressed }) => ({
            width: 44,
            minWidth: 44,
            height: 44,
            alignItems: "center",
            justifyContent: "center",
            borderRadius: radius.md,
            borderWidth: 1,
            borderColor: annotate ? colors.accent : colors.border,
            backgroundColor: annotate ? colors.accent : pressed ? colors.surface2 : colors.surface1,
          })}
        >
          <Icon name={annotate ? "Check" : "PenLine"} size={16} color={annotate ? colors.accentForeground : colors.foreground} />
        </Pressable>
      ) : null}

      {isOverview && !hasPending && !isReadOnly && firstAnnotatable ? (
        <Pressable
          testID="canvas-overview-annotate"
          accessibilityRole="button"
          accessibilityLabel={t("annotate")}
          onPress={() => {
            if (onQuickAnnotate) onQuickAnnotate(firstAnnotatable.id);
            else onOpenArtboard(firstAnnotatable.id);
          }}
          style={({ pressed }) => ({
            width: 44,
            minWidth: 44,
            height: 44,
            alignItems: "center",
            justifyContent: "center",
            borderRadius: radius.md,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: pressed ? colors.surface2 : colors.surface1,
          })}
        >
          <Icon name="PenLine" size={16} color={colors.foreground} />
        </Pressable>
      ) : null}

      {isOverview && hasPending && firstArtboard ? (
        <Pressable
          testID="canvas-overview-reading"
          accessibilityRole="button"
          accessibilityLabel={t("mobileStartReading")}
          onPress={() => onOpenArtboard(firstArtboard.id)}
          style={({ pressed }) => ({
            width: 44,
            minWidth: 44,
            height: 44,
            alignItems: "center",
            justifyContent: "center",
            borderRadius: radius.md,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: pressed ? colors.surface2 : colors.surface1,
          })}
        >
          <Icon name="BookOpen" size={16} color={colors.foreground} />
        </Pressable>
      ) : null}

      <Pressable
        testID="canvas-annotate"
        accessibilityRole="button"
        accessibilityLabel={middleA11y}
        accessibilityState={{ disabled: middleDisabled, selected: annotate && !hasPending && !isOverviewStartReading }}
        disabled={middleDisabled}
        onPress={onMiddle}
        style={({ pressed }) => ({
          flex: compactPending ? 0 : 0.9,
          flexShrink: compactPending ? 1 : 0,
          minWidth: compactPending ? 48 : 0,
          minHeight: 44,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "center",
          gap: 4,
          paddingHorizontal: compactPending ? 6 : space.sm,
          borderRadius: radius.md,
          borderWidth: 1,
          borderColor: annotate && !hasPending && !isOverviewStartReading ? colors.accent : colors.border,
          backgroundColor: hasPending
            ? colors.surface2
            : annotate && !hasPending && !isOverviewStartReading
              ? colors.accent
              : pressed
                ? colors.surface2
                : colors.surface1,
          opacity: middleDisabled ? 0.45 : 1,
        })}
      >
        <Icon
          name={hasPending ? "MessageSquareText" : isOverviewStartReading ? "BookOpen" : "PenLine"}
          size={14}
          color={annotate && !hasPending && !isOverviewStartReading ? colors.accentForeground : colors.foregroundMuted}
        />
        {compactPendingBadge ? (
          <View
            testID="canvas-pending-badge"
            style={{
              minWidth: 20,
              height: 20,
              paddingHorizontal: 5,
              borderRadius: 10,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: colors.accent,
            }}
          >
            <Text numberOfLines={1} style={{ color: colors.accentForeground, fontSize: size.meta, fontWeight: "700", fontVariant: ["tabular-nums"] }}>
              {openTotal}
            </Text>
          </View>
        ) : (
          <Text numberOfLines={1} style={{ flexShrink: 1, minWidth: 0, color: annotate && !hasPending && !isOverviewStartReading ? colors.accentForeground : colors.foreground, fontSize: size.meta, fontWeight: "600" }}>
            {middleLabel}
          </Text>
        )}
      </Pressable>

      <Pressable
        accessibilityRole="button"
        accessibilityLabel={primary.label}
        accessibilityState={{ disabled: primary.disabled }}
        disabled={primary.disabled}
        onPress={primary.onPress}
        style={({ pressed }) => ({
          flex: 1,
          flexShrink: 0,
          minWidth: 78,
          minHeight: 44,
          alignItems: "center",
          justifyContent: "center",
          paddingHorizontal: space.sm,
          borderRadius: radius.md,
          backgroundColor: colors.accent,
          opacity: primary.disabled ? 0.5 : pressed ? 0.8 : 1,
        })}
      >
        {(actionBusy === "start" && primary.key === "start-implementation") || (actionBusy === "draft" && primary.key === "ask-agent-draft") || (sendingComments && primary.key === "send-pending-ai") ? (
          <ActivityIndicator size="small" color={colors.accentForeground} />
        ) : (
          <Text numberOfLines={1} style={{ color: colors.accentForeground, fontSize: size.small, fontWeight: "600" }}>{primary.label}</Text>
        )}
      </Pressable>
    </View>
  );
}
