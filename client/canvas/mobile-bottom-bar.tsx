import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import type { DesignWorkflowFile } from "../../shared/canvas/design";
import type { ArtboardView, DesignView } from "../../shared/canvas/rpc";
import { derivePrimaryWorkflowAction } from "../../shared/canvas/workflow-presenter";
import { fontSize, radius, SingleLineText, space, toneColor } from "../kit";
import { useOptionalCanvasSession, useOptionalCanvasUi } from "./canvas-context";
import type { ConfirmKind } from "./mobile-dialogs";
import type { MobileCanvasMode } from "./mobile-overview";

type Translate = (key: string, values?: Record<string, string | number>) => string;

export interface MobileBottomBarProps {
  /** Optional overrides (resolved from `CanvasSessionContext` / `CanvasUiContext` when mounted inside `MobileCanvasPanel`). */
  theme?: PluginTheme;
  t?: Translate;
  current?: DesignView | null;
  workflow?: DesignWorkflowFile | undefined;
  mode?: MobileCanvasMode | null;
  activeBoard?: ArtboardView | null;
  orderedArtboards: ArtboardView[];
  activeOrder: number;
  directoryTitle: string;
  showCatalogWord: boolean;
  pagePosition: string | null;
  openTotal?: number;
  annotate: boolean;
  isReadOnly?: boolean;
  agentId?: string | null;
  sendDisabledReason?: string | null;
  starter?: boolean;
  devAgents?: DesignView["devAgents"];
  needsSync?: boolean;
  publishing: boolean;
  actionBusy?: string | null;
  sendingComments?: boolean;
  onOpenOverview(): void;
  onOpenDrawer(): void;
  onToggleAnnotate(): void;
  onOpenComments(): void;
  onSendPendingComments?(): void;
  onDeliver(): void;
  onAddArtboard?(): void;
  onAskAgentDraft(): void;
  hasLinkedTask?: boolean;
  onConfirm?(kind: ConfirmKind): void;
  onStartImplementation(): void;
  onOpenDevPage(): void;
  onOpenArtboard(id: string): void;
  /** @deprecated Overview now defaults to reading mode (`onOpenArtboard`) instead of forcing annotate mode. */
  onQuickAnnotate?(id: string): void;
}

export function MobileBottomBar(props: MobileBottomBarProps) {
  const session = useOptionalCanvasSession();
  const ui = useOptionalCanvasUi();
  const mobileUi = ui?.mobile;

  const theme = props.theme ?? session?.theme;
  const t = props.t ?? session?.t;
  const current = props.current !== undefined ? props.current : (session?.displayedView ?? null);
  const workflow = props.workflow !== undefined ? props.workflow : (session?.workflow ?? undefined);
  const mode = props.mode !== undefined ? props.mode : (mobileUi?.mode ?? null);
  const activeBoard = props.activeBoard !== undefined ? props.activeBoard : (mobileUi?.activeBoard ?? null);
  const openTotal = props.openTotal ?? mobileUi?.openTotal ?? 0;
  const isReadOnly = props.isReadOnly ?? session?.isReadOnly ?? false;
  const starter = props.starter ?? session?.starter ?? false;
  const devAgents = props.devAgents ?? session?.devAgents ?? [];
  const needsSync = props.needsSync ?? session?.needsSync ?? false;
  const actionBusy = props.actionBusy !== undefined ? props.actionBusy : (session?.actionBusy ?? null);
  const onConfirm = props.onConfirm ?? ui?.openConfirm;
  const agentId = props.agentId !== undefined ? props.agentId : (session?.agentId ?? null);
  const {
    orderedArtboards,
    activeOrder,
    directoryTitle,
    showCatalogWord,
    pagePosition,
    annotate,
    publishing,
    onOpenOverview,
    onOpenDrawer,
    onToggleAnnotate,
    onOpenComments,
    onDeliver,
    onAddArtboard,
    onAskAgentDraft,
    hasLinkedTask,
    onStartImplementation,
    onOpenDevPage,
    onOpenArtboard,
  } = props;

  if (!theme || !t || !current?.manifest || !workflow) return null;
  const colors = theme.colors;

  const shareAction = () => (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={t("actionShare")}
      accessibilityState={{ disabled: publishing || !current?.manifest, busy: publishing }}
      disabled={publishing || !current?.manifest}
      onPress={() => onDeliver()}
      style={({ pressed }) => ({
        flexShrink: 0,
        minHeight: 44,
        paddingHorizontal: space.md,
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
        <SingleLineText style={{ color: toneColor(theme, "accent", "text"), fontSize: fontSize.small, fontWeight: "600" }}>
          {t("actionShare")}
        </SingleLineText>
      )}
    </Pressable>
  );

  if (mode?.kind === "report") {
    return (
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: space.sm,
          paddingHorizontal: space.sm,
          paddingTop: space.sm,
          paddingBottom: space.sm,
          borderTopWidth: 1,
          borderTopColor: colors.border,
          backgroundColor: colors.surface0,
        }}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("catalog")}
          onPress={onOpenDrawer}
          style={({ pressed }) => ({
            flexShrink: 0,
            minHeight: 44,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "center",
            gap: space.xs,
            paddingHorizontal: 10,
            borderRadius: radius.md,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: pressed ? colors.surface2 : colors.surface1,
          })}
        >
          <SingleLineText style={{ color: colors.foreground, fontSize: fontSize.meta, fontWeight: "600" }}>
            {directoryTitle}
          </SingleLineText>
          <Icon name="ChevronUp" size={14} color={colors.foregroundMuted} />
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("actionBackOverview")}
          onPress={onOpenOverview}
          style={({ pressed }) => ({
            flex: 1,
            minWidth: 0,
            minHeight: 44,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "center",
            gap: space.xs,
            paddingHorizontal: space.sm,
            borderRadius: radius.md,
            backgroundColor: colors.surface1,
            opacity: pressed ? 0.8 : 1,
          })}
        >
          <Icon name="ChevronLeft" size={16} color={colors.foreground} />
          <Text numberOfLines={1} style={{ flexShrink: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>
            {t("actionBackOverview")}
          </Text>
        </Pressable>
        {shareAction()}
      </View>
    );
  }

  const hasPending = openTotal > 0;
  const firstArtboard = orderedArtboards[0] ?? null;
  const isOverview = mode?.kind === "overview";
  const canAnnotateBoard = !isReadOnly && Boolean(activeBoard && activeBoard.kind !== "image");
  const splitAnnotatePending = !isOverview && hasPending && canAnnotateBoard;
  const isAnnotatingSolo = !isOverview && !hasPending && annotate && canAnnotateBoard;
  const isOverviewStartReading = isOverview && !hasPending;

  const middleDisabled = isOverviewStartReading
    ? !firstArtboard
    : hasPending
      ? false
      : !canAnnotateBoard;
  const middleLabel = hasPending
    ? t("pendingSlot", { count: openTotal })
    : isOverviewStartReading
      ? t("mobileStartReading")
      : isAnnotatingSolo
        ? t("annotateDone")
        : t("commentsSlot");
  const middleA11y = hasPending
    ? t("comments")
    : isOverviewStartReading
      ? t("mobileStartReading")
      : t("annotate");
  const middleIcon = hasPending
    ? "MessageSquareText"
    : isOverviewStartReading
      ? "BookOpen"
      : isAnnotatingSolo
        ? "Check"
        : "PenLine";
  const onMiddle = () => {
    if (hasPending) {
      onOpenComments();
    } else if (isOverviewStartReading) {
      if (firstArtboard) onOpenArtboard(firstArtboard.id);
    } else if (canAnnotateBoard) {
      onToggleAnnotate();
    }
  };

  const primaryDesc = derivePrimaryWorkflowAction({
    isReadOnly,
    hasManifest: Boolean(current?.manifest),
    workflow,
    starter,
    devAgents,
    needsSync,
    hasAgent: Boolean(agentId),
    ...(hasLinkedTask !== undefined ? { hasLinkedTask } : {}),
    busy: actionBusy !== null || publishing,
  });
  const primary = {
    key: primaryDesc.key,
    label: t(primaryDesc.labelKey),
    disabled: primaryDesc.key === "share" ? publishing : primaryDesc.disabled,
    onPress: () => {
      switch (primaryDesc.key) {
        case "share":
          onDeliver();
          break;
        case "add-artboard":
          onAddArtboard?.();
          break;
        case "ask-agent-draft":
          onAskAgentDraft();
          break;
        case "confirm-design":
        case "confirm-revision":
          onConfirm?.("approve");
          break;
        case "start-implementation":
          onStartImplementation();
          break;
        case "sync-dev":
          onConfirm?.("sync");
          break;
        case "open-dev":
          onOpenDevPage();
          break;
      }
    },
  };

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
      {/* Slot 1: Pager (artboard mode) or directory picker (overview mode) */}
      {mode?.kind === "artboard" && activeBoard ? (
        <View
          style={{
            flexShrink: 0,
            minWidth: 126,
            flexDirection: "row",
            alignItems: "center",
            borderRadius: radius.md,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: colors.surface1,
            overflow: "hidden",
          }}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("artboardPrev")}
            accessibilityState={{ disabled: atFirst }}
            disabled={atFirst}
            onPress={() => {
              const target = orderedArtboards[activeOrder - 1];
              if (target) onOpenArtboard(target.id);
            }}
            style={{
              flexShrink: 0,
              width: 44,
              height: 44,
              minHeight: 44,
              alignItems: "center",
              justifyContent: "center",
              opacity: atFirst ? 0.35 : 1,
            }}
          >
            <Icon name="ChevronLeft" size={18} color={colors.foreground} />
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("catalog")}
            onPress={onOpenDrawer}
            style={({ pressed }) => ({
              flexShrink: 0,
              minWidth: 40,
              minHeight: 44,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "center",
              gap: 3,
              paddingHorizontal: space.xs,
              backgroundColor: pressed ? colors.surface2 : "transparent",
            })}
          >
            <SingleLineText style={{ color: colors.foreground, fontSize: fontSize.meta, fontWeight: "600", fontVariant: ["tabular-nums"] }}>
              {pagePosition}
            </SingleLineText>
            {showCatalogWord ? (
              <SingleLineText style={{ color: colors.foreground, fontSize: fontSize.meta, fontWeight: "600" }}>
                {t("directoryCatalog")}
              </SingleLineText>
            ) : null}
            <Icon name="ChevronUp" size={14} color={colors.foregroundMuted} />
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("artboardNext")}
            accessibilityState={{ disabled: atLast }}
            disabled={atLast}
            onPress={() => {
              const target = orderedArtboards[activeOrder + 1];
              if (target) onOpenArtboard(target.id);
            }}
            style={{
              flexShrink: 0,
              width: 44,
              height: 44,
              minHeight: 44,
              alignItems: "center",
              justifyContent: "center",
              opacity: atLast ? 0.35 : 1,
            }}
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
            gap: space.xs,
            paddingHorizontal: space.sm,
            borderRadius: radius.md,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: pressed ? colors.surface2 : colors.surface1,
          })}
        >
          <Text numberOfLines={1} style={{ flexShrink: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.meta, fontWeight: "600" }}>
            {directoryTitle}
          </Text>
          <Icon name="ChevronUp" size={14} color={colors.foregroundMuted} />
        </Pressable>
      )}

      {/* Slot 2: Unified annotate toggle + pending comment badge (single slot on 390px) */}
      {splitAnnotatePending ? (
        <View
          style={{
            flexShrink: 1,
            flexDirection: "row",
            alignItems: "center",
            borderRadius: radius.md,
            borderWidth: 1,
            borderColor: annotate ? colors.accent : colors.border,
            backgroundColor: colors.surface1,
            overflow: "hidden",
          }}
        >
          <Pressable
            testID="canvas-annotate-toggle"
            accessibilityRole="button"
            accessibilityLabel={annotate ? t("annotateDone") : t("annotate")}
            accessibilityState={{ selected: annotate }}
            hitSlop={{ left: 4, right: 2 }}
            onPress={onToggleAnnotate}
            style={({ pressed }) => ({
              flexShrink: 0,
              width: 38,
              minWidth: 38,
              height: 44,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: annotate ? colors.accent : pressed ? colors.surface2 : "transparent",
            })}
          >
            <Icon name={annotate ? "Check" : "PenLine"} size={15} color={annotate ? colors.accentForeground : colors.foreground} />
          </Pressable>
          <View style={{ width: 1, height: 22, backgroundColor: colors.border }} />
          <Pressable
            testID="canvas-annotate"
            accessibilityRole="button"
            accessibilityLabel={t("comments")}
            hitSlop={{ left: 2, right: 4 }}
            onPress={onOpenComments}
            style={({ pressed }) => ({
              flexShrink: 1,
              minWidth: 36,
              minHeight: 44,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "center",
              gap: space.xs,
              paddingHorizontal: compactPendingBadge ? 6 : space.sm,
              backgroundColor: pressed ? colors.surface2 : "transparent",
            })}
          >
            {compactPendingBadge ? (
              <View
                testID="canvas-pending-badge"
                style={{
                  flexShrink: 0,
                  minWidth: 22,
                  height: 22,
                  paddingHorizontal: 5,
                  borderRadius: radius.full,
                  alignItems: "center",
                  justifyContent: "center",
                  backgroundColor: colors.accent,
                }}
              >
                <SingleLineText
                  style={{
                    color: colors.accentForeground,
                    fontSize: fontSize.meta,
                    fontWeight: "700",
                    fontVariant: ["tabular-nums"],
                  }}
                >
                  {openTotal}
                </SingleLineText>
              </View>
            ) : (
              <>
                <Icon name="MessageSquareText" size={14} color={colors.foregroundMuted} />
                <SingleLineText style={{ color: colors.foreground, fontSize: fontSize.meta, fontWeight: "600" }}>
                  {middleLabel}
                </SingleLineText>
              </>
            )}
          </Pressable>
        </View>
      ) : (
        <Pressable
          testID="canvas-annotate"
          accessibilityRole="button"
          accessibilityLabel={middleA11y}
          accessibilityState={{ disabled: middleDisabled, selected: isAnnotatingSolo }}
          disabled={middleDisabled}
          onPress={onMiddle}
          style={({ pressed }) => ({
            flex: compactPending ? 0 : 0.85,
            flexShrink: compactPending ? 1 : 0,
            minWidth: compactPending ? 52 : 0,
            minHeight: 44,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "center",
            gap: 5,
            paddingHorizontal: space.sm,
            borderRadius: radius.md,
            borderWidth: 1,
            borderColor: isAnnotatingSolo ? colors.accent : colors.border,
            backgroundColor: isAnnotatingSolo
              ? colors.accent
              : hasPending
                ? colors.surface2
                : pressed
                  ? colors.surface2
                  : colors.surface1,
            opacity: middleDisabled ? 0.45 : 1,
          })}
        >
          <Icon name={middleIcon} size={14} color={isAnnotatingSolo ? colors.accentForeground : colors.foregroundMuted} />
          {compactPendingBadge ? (
            <View
              testID="canvas-pending-badge"
              style={{
                flexShrink: 0,
                minWidth: 20,
                height: 20,
                paddingHorizontal: 5,
                borderRadius: radius.full,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: colors.accent,
              }}
            >
              <SingleLineText
                style={{
                  color: colors.accentForeground,
                  fontSize: fontSize.meta,
                  fontWeight: "700",
                  fontVariant: ["tabular-nums"],
                }}
              >
                {openTotal}
              </SingleLineText>
            </View>
          ) : (
            <SingleLineText
              style={{
                color: isAnnotatingSolo ? colors.accentForeground : colors.foreground,
                fontSize: fontSize.meta,
                fontWeight: "600",
              }}
            >
              {middleLabel}
            </SingleLineText>
          )}
        </Pressable>
      )}

      {/* Slot 3: Primary workflow CTA with ample room at 390px */}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={primary.label}
        accessibilityState={{ disabled: primary.disabled }}
        disabled={primary.disabled}
        onPress={primary.onPress}
        style={({ pressed }) => ({
          flex: 1,
          flexShrink: 0,
          minWidth: 108,
          minHeight: 44,
          alignItems: "center",
          justifyContent: "center",
          paddingHorizontal: space.sm,
          borderRadius: radius.md,
          backgroundColor: colors.accent,
          opacity: primary.disabled ? 0.5 : pressed ? 0.8 : 1,
        })}
      >
        {(actionBusy === "start" && primary.key === "start-implementation") ||
        (actionBusy === "draft" && primary.key === "ask-agent-draft") ? (
          <ActivityIndicator size="small" color={colors.accentForeground} />
        ) : (
          <SingleLineText style={{ color: colors.accentForeground, fontSize: fontSize.small, fontWeight: "600" }}>
            {primary.label}
          </SingleLineText>
        )}
      </Pressable>
    </View>
  );
}
