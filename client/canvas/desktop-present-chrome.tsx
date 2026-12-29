import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { memo, useEffect, type MutableRefObject } from "react";
import { Pressable, Text, View } from "react-native";
import type { ArtboardChangeKind } from "../../shared/canvas/design";
import type { LinkTitle, Picked, Pin } from "../../shared/canvas/runtime-protocol";
import { elevationStyle, fontSize, radius, SingleLineText, space, toneColor } from "../kit";
import { hasWebDocument, isWeb, subscribeWebWindowEvent } from "../platform/capabilities";
import { KEY_SCOPE_PRIORITY, useKeyScope } from "../platform/key-scope";
import {
  SlideFrame,
  type ArtboardItem,
  type PresentTranslate,
  type ScreenBox,
  type SlideFrameBridge,
} from "./present-slide";
import { CanvasChangeMarkBadge, CanvasOverviewMetaBlock } from "./shared-views";

export interface PresentSlide {
  artboard: ArtboardItem;
  stageTitle: string | null;
  index: number;
}

export type ViewportPreset = "native" | "desktop" | "tablet" | "mobile";

export const VIEWPORT_PRESETS: ReadonlyArray<{ key: ViewportPreset; width: number | null; labelKey: string }> = [
  { key: "native", width: null, labelKey: "viewportNative" },
  { key: "desktop", width: 1440, labelKey: "viewportDesktop" },
  { key: "tablet", width: 768, labelKey: "viewportTablet" },
  { key: "mobile", width: 390, labelKey: "viewportMobile" },
];

/**
 * Keyboard controller for Presentation Mode using the unified LIFO key-scope stack:
 * - POPOVER tier: Escape dismisses the floating comment popover
 * - PRESENT tier: Escape exits annotate mode, Cmd/Ctrl hold flips browse <-> annotate,
 *   Space enables drag-scroll, and ArrowLeft / ArrowRight steps between slides
 */
export function usePresentKeyboard({
  canAnnotate,
  lightboxOpen,
  popoverOpen,
  presentTool,
  spaceDragRef,
  onClosePopover,
  onExitAnnotate,
  onSetModHeld,
  onSetSpaceHeld,
  onStepSlide,
}: {
  canAnnotate: boolean;
  lightboxOpen: boolean;
  popoverOpen: boolean;
  presentTool: "preview" | "comment";
  spaceDragRef: MutableRefObject<{ startY: number; startTop: number } | null>;
  onClosePopover(): void;
  onExitAnnotate(): void;
  onSetModHeld(held: boolean): void;
  onSetSpaceHeld(held: boolean): void;
  onStepSlide(delta: -1 | 1): void;
}): void {
  useKeyScope(
    KEY_SCOPE_PRIORITY.POPOVER,
    (event) => {
      if (event.key !== "Escape") return false;
      event.preventDefault();
      event.stopPropagation();
      onClosePopover();
      return true;
    },
    popoverOpen && !lightboxOpen,
  );

  useKeyScope(
    KEY_SCOPE_PRIORITY.PRESENT,
    (event) => {
      const key = event.key;
      if (key === "Escape") {
        if (presentTool === "comment") {
          event.preventDefault();
          event.stopPropagation();
          onExitAnnotate();
          return true;
        }
        return false;
      }
      if ((key === "Meta" || key === "Control") && canAnnotate && !popoverOpen && !event.targetIsEditable) {
        onSetModHeld(true);
        return false;
      }
      if (key === " " && !popoverOpen && !event.targetIsEditable) {
        event.preventDefault();
        event.stopPropagation();
        onSetSpaceHeld(true);
        return true;
      }
      if (
        (key === "ArrowLeft" || key === "ArrowRight") &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !popoverOpen &&
        !event.targetIsEditable
      ) {
        event.preventDefault();
        event.stopPropagation();
        onStepSlide(key === "ArrowRight" ? 1 : -1);
        return true;
      }
      return false;
    },
    !lightboxOpen,
  );

  useEffect(() => {
    const onKeyUp = (event: KeyboardEvent) => {
      if ((event.key === "Meta" || event.key === "Control") && !event.metaKey && !event.ctrlKey) {
        onSetModHeld(false);
      }
      if (event.key === " ") {
        onSetSpaceHeld(false);
        spaceDragRef.current = null;
      }
    };
    const onBlur = () => {
      onSetModHeld(false);
      onSetSpaceHeld(false);
      spaceDragRef.current = null;
    };
    const offKeyUp = subscribeWebWindowEvent("keyup", onKeyUp, true);
    const offBlur = subscribeWebWindowEvent("blur", onBlur);
    return () => {
      offKeyUp();
      offBlur();
    };
  }, [onSetModHeld, onSetSpaceHeld, spaceDragRef]);
}

export function DesktopPresentHeader({
  theme,
  t,
  title,
  slideCount,
  goal,
  viewportPreset,
  canAnnotate,
  presentTool,
  zoom,
  onSelectViewport,
  onSelectTool,
  onSelectZoom,
}: {
  theme: PluginTheme;
  t: PresentTranslate;
  title: string;
  slideCount: number;
  goal: string;
  viewportPreset: ViewportPreset;
  canAnnotate: boolean;
  presentTool: "preview" | "comment";
  zoom: "fit" | "actual";
  onSelectViewport(preset: ViewportPreset): void;
  onSelectTool(tool: "preview" | "comment"): void;
  onSelectZoom(zoom: "fit" | "actual"): void;
}) {
  const { colors } = theme;
  const muted = colors.foregroundMuted;
  const accentText = toneColor(theme, "accent", "text");
  const accentSoft = toneColor(theme, "accent", "soft");
  const warningText = toneColor(theme, "warning", "text");
  const warningSoft = toneColor(theme, "warning", "soft");
  const warningLine = toneColor(theme, "warning", "line");

  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        flexWrap: "wrap",
        gap: 12,
        paddingHorizontal: 18,
        paddingVertical: 14,
        borderRadius: 12,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface1,
      }}
    >
      <CanvasOverviewMetaBlock
        theme={theme}
        title={title}
        badge={t("desktopPresentCount", { count: slideCount })}
        goal={goal}
        hint={t("desktopPresentHint")}
      />
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <View
          testID="present-viewport-switcher"
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 2,
            padding: 3,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: colors.surface0,
          }}
        >
          {VIEWPORT_PRESETS.map((preset) => {
            const selected = viewportPreset === preset.key;
            const label = t(preset.labelKey);
            return (
              <Pressable
                key={preset.key}
                accessibilityRole="button"
                accessibilityLabel={label}
                accessibilityState={{ selected }}
                onPress={() => onSelectViewport(preset.key)}
                style={{
                  minHeight: 26,
                  paddingHorizontal: 8,
                  borderRadius: 6,
                  alignItems: "center",
                  justifyContent: "center",
                  backgroundColor: selected ? accentSoft : "transparent",
                }}
              >
                <Text
                  style={{
                    color: selected ? accentText : muted,
                    fontSize: fontSize.meta,
                    fontWeight: selected ? "600" : "500",
                    fontVariant: ["tabular-nums"],
                  }}
                >
                  {label}
                </Text>
              </Pressable>
            );
          })}
        </View>
        {canAnnotate ? (
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 4,
              padding: 3,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: presentTool === "comment" ? warningLine : colors.border,
              backgroundColor: colors.surface0,
            }}
          >
            {(
              [
                { key: "preview" as const, label: t("desktopPresentInteract") },
                { key: "comment" as const, label: t("desktopPresentAnnotateToggle") },
              ]
            ).map((option) => {
              const selected = presentTool === option.key;
              const activeBg = option.key === "comment" ? warningSoft : accentSoft;
              const activeFg = option.key === "comment" ? warningText : accentText;
              return (
                <Pressable
                  key={option.key}
                  accessibilityRole="button"
                  accessibilityLabel={option.label}
                  accessibilityState={{ selected }}
                  onPress={() => onSelectTool(option.key)}
                  style={{
                    minHeight: 26,
                    paddingHorizontal: 10,
                    borderRadius: 6,
                    alignItems: "center",
                    justifyContent: "center",
                    backgroundColor: selected ? activeBg : "transparent",
                  }}
                >
                  <Text style={{ color: selected ? activeFg : muted, fontSize: fontSize.meta, fontWeight: selected ? "600" : "500" }}>
                    {option.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        ) : null}
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 4,
            padding: 3,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: colors.surface0,
          }}
        >
          {(["fit", "actual"] as const).map((option) => {
            const selected = zoom === option;
            const label = option === "fit" ? t("desktopPresentFit") : t("desktopPresentActual");
            return (
              <Pressable
                key={option}
                accessibilityRole="button"
                accessibilityLabel={label}
                accessibilityState={{ selected }}
                onPress={() => onSelectZoom(option)}
                style={{
                  minHeight: 26,
                  paddingHorizontal: 10,
                  borderRadius: 6,
                  alignItems: "center",
                  justifyContent: "center",
                  backgroundColor: selected ? accentSoft : "transparent",
                }}
              >
                <Text style={{ color: selected ? accentText : muted, fontSize: fontSize.meta, fontWeight: selected ? "600" : "500" }}>
                  {label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>
    </View>
  );
}

export const PresentSlideCard = memo(function PresentSlideCard({
  theme,
  t,
  slide,
  totalSlides,
  changeKind,
  openCommentCount,
  mounted,
  zoom,
  viewportOverride,
  hideProtoNav,
  canAnnotate,
  presentTool,
  modHeld,
  pins,
  selectedPinId,
  linkTitles,
  registerFrame,
  onOpenLightbox,
  onAnnotateArtboard,
  onPick,
  onPin,
  onInteractHold,
  onNavigate,
  onKey,
}: {
  theme: PluginTheme;
  t: PresentTranslate;
  slide: PresentSlide;
  totalSlides: number;
  changeKind?: ArtboardChangeKind;
  openCommentCount: number;
  mounted: boolean;
  zoom: "fit" | "actual";
  viewportOverride: number | null;
  hideProtoNav: boolean;
  canAnnotate: boolean;
  presentTool: "preview" | "comment";
  modHeld: boolean;
  pins: readonly Pin[];
  selectedPinId: string | null;
  linkTitles: readonly LinkTitle[];
  registerFrame(artboardId: string, bridge: SlideFrameBridge | null): void;
  onOpenLightbox(index: number): void;
  onAnnotateArtboard(artboardId: string): void;
  onPick(payload: { artboardId: string; picked: Picked; anchorRect: ScreenBox; canExpand: boolean; canShrink: boolean }): void;
  onPin(payload: { artboardId: string; id: string; anchorRect: ScreenBox }): void;
  onInteractHold(on: boolean): void;
  onNavigate(dest: { file?: string; artboard?: string }): void;
  onKey(key: string, meta?: boolean): void;
}) {
  const { colors } = theme;
  const muted = colors.foregroundMuted;
  const accentText = toneColor(theme, "accent", "text");
  const accentSoft = toneColor(theme, "accent", "soft");
  const accentLine = toneColor(theme, "accent", "line");
  const warningText = toneColor(theme, "warning", "text");
  const warningSoft = toneColor(theme, "warning", "soft");
  const { artboard, stageTitle, index } = slide;
  const pageNum = `${String(index + 1).padStart(2, "0")} / ${String(totalSlides).padStart(2, "0")}`;

  return (
    <View
      testID={`present-card-${artboard.id}`}
      style={[
        {
          borderRadius: 14,
          borderWidth: 1,
          borderColor: colors.border,
          backgroundColor: colors.surface1,
          overflow: isWeb() ? ("visible" as never) : "hidden",
        },
        elevationStyle("md", theme),
      ]}
    >
      <View
        style={
          {
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            minHeight: 40,
            paddingHorizontal: 14,
            paddingVertical: 6,
            borderBottomWidth: 1,
            borderBottomColor: colors.border,
            borderTopLeftRadius: 13,
            borderTopRightRadius: 13,
            backgroundColor: colors.surface1,
            ...(isWeb() ? { position: "sticky", top: 0, zIndex: 8 } : {}),
          } as object
        }
      >
        <View
          style={{
            paddingHorizontal: 7,
            paddingVertical: 2,
            borderRadius: 6,
            backgroundColor: accentSoft,
            borderWidth: 1,
            borderColor: accentLine,
          }}
        >
          <Text style={{ color: accentText, fontSize: fontSize.meta, fontWeight: "700", fontVariant: ["tabular-nums"] }}>
            {pageNum}
          </Text>
        </View>
        <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "baseline", gap: space.sm }}>
          <Text numberOfLines={1} style={{ flexShrink: 1, color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>
            {artboard.title}
          </Text>
          {stageTitle ? (
            <Text numberOfLines={1} style={{ color: muted, fontSize: fontSize.meta }}>
              {stageTitle}
            </Text>
          ) : null}
        </View>
        {changeKind ? <CanvasChangeMarkBadge theme={theme} t={t} kind={changeKind} /> : null}
        {openCommentCount > 0 ? (
          <View
            style={{
              height: 20,
              paddingHorizontal: 6,
              borderRadius: radius.sm,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: warningSoft,
            }}
          >
            <Text style={{ color: warningText, fontSize: fontSize.meta, fontWeight: "600" }}>
              {t("desktopCommentBadge", { count: openCommentCount })}
            </Text>
          </View>
        ) : null}
        <Pressable
          testID={`present-lightbox-${artboard.id}`}
          accessibilityRole="button"
          accessibilityLabel={`${t("lightboxOpen")} · ${artboard.title}`}
          onPress={() => onOpenLightbox(index)}
          style={({ pressed }) => ({
            flexDirection: "row",
            alignItems: "center",
            gap: space.xs,
            minHeight: 26,
            paddingHorizontal: space.sm,
            borderRadius: radius.md,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: pressed ? colors.surface2 : colors.surface0,
          })}
        >
          <Icon name="ZoomIn" size={13} color={colors.foregroundMuted} />
          <SingleLineText style={{ color: colors.foreground, fontSize: fontSize.meta, fontWeight: "600" }}>
            {t("lightboxOpen")}
          </SingleLineText>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("desktopPresentAnnotateFor", { title: artboard.title })}
          onPress={() => onAnnotateArtboard(artboard.id)}
          style={({ pressed }) => ({
            flexDirection: "row",
            alignItems: "center",
            gap: 5,
            minHeight: 26,
            paddingHorizontal: space.sm,
            borderRadius: radius.md,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: pressed ? colors.surface2 : colors.surface0,
          })}
        >
          <Icon name="LayoutGrid" size={13} color={colors.foregroundMuted} />
          <SingleLineText style={{ color: colors.foreground, fontSize: fontSize.meta, fontWeight: "600" }}>
            {t("desktopPresentAnnotate")}
          </SingleLineText>
        </Pressable>
      </View>
      <SlideFrame
        theme={theme}
        artboard={artboard}
        mounted={mounted}
        zoom={zoom}
        viewportOverride={viewportOverride}
        hideProtoNav={hideProtoNav}
        readOnly={!canAnnotate}
        toolMode={presentTool}
        modHeld={modHeld}
        pins={pins}
        selectedPinId={selectedPinId}
        linkTitles={linkTitles}
        registerFrame={registerFrame}
        onPick={onPick}
        onPin={onPin}
        onInteractHold={onInteractHold}
        onNavigate={onNavigate}
        onKey={onKey}
      />
    </View>
  );
});

export function PresentStatusPill({
  theme,
  t,
  canAnnotate,
  presentTool,
  modHeld,
  onExitAnnotate,
}: {
  theme: PluginTheme;
  t: PresentTranslate;
  canAnnotate: boolean;
  presentTool: "preview" | "comment";
  modHeld: boolean;
  onExitAnnotate(): void;
}) {
  if (!canAnnotate || !hasWebDocument()) return null;
  const isTempAnnotate = presentTool === "preview" && modHeld;
  const isTempInteract = presentTool === "comment" && modHeld;
  const isLockedAnnotate = presentTool === "comment" && !modHeld;
  if (!isTempAnnotate && !isTempInteract && !isLockedAnnotate) return null;

  const { colors } = theme;
  const accentText = toneColor(theme, "accent", "text");
  const accentLine = toneColor(theme, "accent", "line");
  const warningText = toneColor(theme, "warning", "text");
  const warningLine = toneColor(theme, "warning", "line");
  const isInteractTone = isTempInteract;
  const text = isTempAnnotate
    ? t("presentAnnotatePill")
    : isTempInteract
      ? t("interactPill")
      : t("presentAnnotateLockedPill");

  return (
    <View
      testID="present-mode-pill"
      pointerEvents={isLockedAnnotate ? "auto" : "none"}
      style={[
        {
          position: "absolute" as never,
          left: 0,
          right: 0,
          bottom: 20,
          zIndex: 35,
          alignItems: "center",
        },
      ]}
    >
      <View
        style={[
          {
            flexDirection: "row",
            alignItems: "center",
            gap: 10,
            paddingHorizontal: 14,
            paddingVertical: 7,
            borderRadius: radius.full,
            borderWidth: 1.5,
            borderColor: isInteractTone ? accentLine : warningLine,
            backgroundColor: colors.surface1,
          },
          elevationStyle("md", theme),
        ]}
      >
        <SingleLineText style={{ color: isInteractTone ? accentText : warningText, fontSize: fontSize.meta, fontWeight: "600" }}>
          {text}
        </SingleLineText>
        {isLockedAnnotate ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("presentExitAnnotate")}
            onPress={onExitAnnotate}
            style={{
              paddingHorizontal: space.sm,
              paddingVertical: space.xxs,
              borderRadius: radius.full,
              borderWidth: 1,
              borderColor: colors.border,
              backgroundColor: colors.surface0,
            }}
          >
            <SingleLineText style={{ color: colors.foreground, fontSize: fontSize.meta, fontWeight: "600" }}>
              {t("presentExitAnnotate")}
            </SingleLineText>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}

export function PresentBackToTopButton({
  theme,
  label,
  onPress,
}: {
  theme: PluginTheme;
  label: string;
  onPress(): void;
}) {
  if (!isWeb()) return null;
  const { colors } = theme;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      style={[
        {
          position: "absolute" as never,
          right: 22,
          bottom: 22,
          zIndex: 20,
          height: 34,
          paddingHorizontal: 13,
          borderRadius: radius.full,
          borderWidth: 1,
          borderColor: colors.border,
          backgroundColor: colors.surface1,
          alignItems: "center",
          justifyContent: "center",
        },
        elevationStyle("md", theme),
      ]}
    >
      <SingleLineText style={{ color: colors.foreground, fontSize: fontSize.meta, fontWeight: "600" }}>
        {label}
      </SingleLineText>
    </Pressable>
  );
}
