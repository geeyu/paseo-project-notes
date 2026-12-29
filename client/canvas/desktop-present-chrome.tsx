import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { createElement, memo, useEffect, type MutableRefObject } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import type { ArtboardChangeKind } from "../../shared/canvas/design";
import type { LinkTitle, Picked, Pin } from "../../shared/canvas/runtime-protocol";
import { toneColor } from "../kit";
import { FONT } from "./desktop-report";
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
 * Keyboard controller for Presentation Mode:
 * - Cmd/Ctrl hold flips browse <-> annotate
 * - Space enables drag-scroll
 * - Escape dismisses popover or annotate mode (when not hosted inside DesktopWorkspace)
 * - ArrowLeft / ArrowRight steps between slides
 */
export function usePresentKeyboard({
  canAnnotate,
  lightboxOpen,
  popoverOpen,
  presentTool,
  hasHostEscape,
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
  hasHostEscape: boolean;
  spaceDragRef: MutableRefObject<{ startY: number; startTop: number } | null>;
  onClosePopover(): void;
  onExitAnnotate(): void;
  onSetModHeld(held: boolean): void;
  onSetSpaceHeld(held: boolean): void;
  onStepSlide(delta: -1 | 1): void;
}): void {
  useEffect(() => {
    if (Platform?.OS !== "web" || typeof window === "undefined") return;
    const isInputTarget = (target: EventTarget | null) => {
      const el = target as HTMLElement | null;
      const tag = el?.tagName ?? "";
      return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || Boolean(el?.isContentEditable);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || lightboxOpen) return;
      const key = event.key;
      if (key === "Escape") {
        // When hosted inside DesktopWorkspace, unified Escape ordering runs via registerStageEscape.
        if (hasHostEscape) return;
        if (
          typeof document !== "undefined" &&
          document.querySelector?.(
            '[data-testid="confirm-backdrop"], [data-testid="command-palette"], [data-testid="topbar-menu-backdrop"], #overlay-root [role="dialog"], #overlay-root [aria-modal="true"], #overlay-root [role="menu"], #overlay-root [role="listbox"]',
          )
        ) {
          return;
        }
        if (popoverOpen) {
          event.preventDefault();
          event.stopPropagation();
          event.stopImmediatePropagation?.();
          onClosePopover();
          return;
        }
        if (presentTool === "comment") {
          event.preventDefault();
          event.stopPropagation();
          event.stopImmediatePropagation?.();
          onExitAnnotate();
          return;
        }
        return;
      }
      if ((key === "Meta" || key === "Control") && canAnnotate && !popoverOpen && !isInputTarget(event.target)) {
        onSetModHeld(true);
        return;
      }
      if (key === " " && !popoverOpen && !isInputTarget(event.target)) {
        event.preventDefault();
        onSetSpaceHeld(true);
        return;
      }
      if (
        (key === "ArrowLeft" || key === "ArrowRight") &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !popoverOpen &&
        !isInputTarget(event.target)
      ) {
        event.preventDefault();
        onStepSlide(key === "ArrowRight" ? 1 : -1);
      }
    };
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
    const keyTarget =
      typeof document !== "undefined" && typeof document.addEventListener === "function" ? document : window;
    keyTarget.addEventListener("keydown", onKeyDown as EventListener, false);
    window.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("blur", onBlur);
    return () => {
      keyTarget.removeEventListener("keydown", onKeyDown as EventListener, false);
      window.removeEventListener("keyup", onKeyUp, true);
      window.removeEventListener("blur", onBlur);
    };
  }, [
    canAnnotate,
    hasHostEscape,
    lightboxOpen,
    onClosePopover,
    onExitAnnotate,
    onSetModHeld,
    onSetSpaceHeld,
    onStepSlide,
    popoverOpen,
    presentTool,
    spaceDragRef,
  ]);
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
                    fontSize: FONT.meta,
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
                  <Text style={{ color: selected ? activeFg : muted, fontSize: FONT.meta, fontWeight: selected ? "600" : "500" }}>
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
                <Text style={{ color: selected ? accentText : muted, fontSize: FONT.meta, fontWeight: selected ? "600" : "500" }}>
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
      style={
        {
          borderRadius: 14,
          borderWidth: 1,
          borderColor: colors.border,
          backgroundColor: colors.surface1,
          overflow: Platform?.OS === "web" ? ("visible" as never) : "hidden",
          ...(Platform?.OS === "web" ? { boxShadow: "0px 8px 28px rgba(15, 23, 42, 0.08)" } : {}),
        } as object
      }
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
            ...(Platform?.OS === "web" ? { position: "sticky", top: 0, zIndex: 8 } : {}),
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
          <Text style={{ color: accentText, fontSize: FONT.meta, fontWeight: "700", fontVariant: ["tabular-nums"] }}>
            {pageNum}
          </Text>
        </View>
        <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "baseline", gap: 8 }}>
          <Text numberOfLines={1} style={{ flexShrink: 1, color: colors.foreground, fontSize: FONT.small, fontWeight: "600" }}>
            {artboard.title}
          </Text>
          {stageTitle ? (
            <Text numberOfLines={1} style={{ color: muted, fontSize: FONT.meta }}>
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
              borderRadius: 5,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: warningSoft,
            }}
          >
            <Text style={{ color: warningText, fontSize: FONT.meta, fontWeight: "600" }}>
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
            gap: 4,
            minHeight: 26,
            paddingHorizontal: 8,
            borderRadius: 7,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: pressed ? colors.surface2 : colors.surface0,
          })}
        >
          <Icon name="ZoomIn" size={13} color={colors.foregroundMuted} />
          <Text style={{ color: colors.foreground, fontSize: FONT.meta, fontWeight: "600" }}>
            {t("lightboxOpen")}
          </Text>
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
            paddingHorizontal: 8,
            borderRadius: 7,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: pressed ? colors.surface2 : colors.surface0,
          })}
        >
          <Icon name="LayoutGrid" size={13} color={colors.foregroundMuted} />
          <Text style={{ color: colors.foreground, fontSize: FONT.meta, fontWeight: "600" }}>
            {t("desktopPresentAnnotate")}
          </Text>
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
  if (!canAnnotate || Platform?.OS !== "web" || typeof document === "undefined") return null;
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

  return createElement(
    "div",
    {
      "data-testid": "present-mode-pill",
      style: {
        position: "absolute",
        left: "50%",
        bottom: "20px",
        transform: "translateX(-50%)",
        zIndex: 35,
        display: "flex",
        alignItems: "center",
        gap: "10px",
        padding: "7px 14px",
        borderRadius: "999px",
        border: `1.5px solid ${isInteractTone ? accentLine : warningLine}`,
        backgroundColor: colors.surface1,
        color: isInteractTone ? accentText : warningText,
        fontSize: "12.5px",
        fontWeight: 600,
        boxShadow: "0 10px 28px rgba(15, 23, 42, 0.18)",
        whiteSpace: "nowrap",
        pointerEvents: isLockedAnnotate ? "auto" : "none",
      },
    },
    createElement("span", null, text),
    isLockedAnnotate
      ? createElement(
          "button",
          {
            type: "button",
            onClick: onExitAnnotate,
            style: {
              padding: "2px 8px",
              borderRadius: "999px",
              border: `1px solid ${colors.border}`,
              backgroundColor: colors.surface0,
              color: colors.foreground,
              fontSize: "12px",
              fontWeight: 600,
              cursor: "pointer",
            },
          },
          t("presentExitAnnotate"),
        )
      : null,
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
  if (Platform?.OS !== "web" || typeof document === "undefined") return null;
  const { colors } = theme;
  return createElement(
    "button",
    {
      type: "button",
      "aria-label": label,
      onClick: onPress,
      style: {
        position: "absolute",
        right: "22px",
        bottom: "22px",
        zIndex: 20,
        height: "34px",
        padding: "0 13px",
        borderRadius: "999px",
        border: `1px solid ${colors.border}`,
        backgroundColor: colors.surface1,
        color: colors.foreground,
        fontSize: "12.5px",
        fontWeight: 600,
        cursor: "pointer",
        boxShadow: "0 8px 24px rgba(15, 23, 42, 0.14)",
      },
    },
    label,
  );
}
