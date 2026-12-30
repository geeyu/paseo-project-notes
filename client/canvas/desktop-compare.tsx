import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { createElement, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { effectiveDesignArchetype, type DesignVersionNode } from "../../shared/canvas/design";
import type { ArtboardView, DesignView } from "../../shared/canvas/rpc";
import {
  fromRuntimeSchema,
  HOST_CAPS,
  PROTOCOL_MARK,
  RUNTIME_REV,
  type RuntimeCommand,
} from "../../shared/canvas/runtime-protocol";
import { elevationStyle, fontSize, radius, SingleLineText, space, toneColor } from "../kit";
import { hasWebDocument, hasWebWindow, requestWebAnimationFrame, subscribeWebWindowEvent } from "../platform/capabilities";
import { buildSrcdoc } from "./runtime";
import { WEB_SCROLL_Y } from "./shared-views";
import { describeError, type CallRpc } from "./types";
import { useDesignSession } from "./use-design-session";
import type { WorkflowTranslate } from "./use-design-workflow";

export const COMPARE_WORKING_ID = "__working__";

export interface DesktopCompareProps {
  theme: PluginTheme;
  t: WorkflowTranslate;
  hostId?: string;
  workspaceId: string;
  slug: string;
  baselineVersion: string;
  /** Optional right-side version id (`"__working__"` for current working draft, or any version node id). */
  rightVersionId?: string;
  availableBaselines: readonly string[];
  /** Optional full version tree nodes for rich left/right selectors. */
  versionNodes?: readonly DesignVersionNode[];
  workingView: DesignView;
  initialArtboardId?: string | null;
  callRpc: CallRpc;
  onChangeBaseline(version: string): void;
  onChangeRightVersion?(versionId: string): void;
  onExit(): void;
}

function CompareArtboardPane({
  theme,
  t,
  artboard,
  widthHint,
  hideProtoNav = false,
  onScaledHeight,
}: {
  theme: PluginTheme;
  t: WorkflowTranslate;
  artboard: ArtboardView | null;
  widthHint?: number;
  hideProtoNav?: boolean;
  onScaledHeight?(height: number): void;
}) {
  const { colors } = theme;
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const [containerW, setContainerW] = useState(0);
  const boardW = widthHint && widthHint > 0 ? widthHint : artboard?.width && artboard.width > 0 ? artboard.width : 1280;
  const defaultH = artboard?.height && artboard.height > 0 ? artboard.height : boardW <= 520 ? 844 : 800;
  const [measuredH, setMeasuredH] = useState(defaultH);

  const srcDoc = useMemo(
    () => (artboard?.html ? buildSrcdoc(artboard.html) : null),
    [artboard?.html],
  );

  useEffect(() => {
    setMeasuredH(defaultH);
  }, [artboard?.id, artboard?.version, defaultH]);

  const post = useCallback((cmd: RuntimeCommand) => {
    try {
      iframeRef.current?.contentWindow?.postMessage({ mark: PROTOCOL_MARK, ...cmd }, "*");
    } catch {
      /* ignore */
    }
  }, []);

  const syncRuntime = useCallback(() => {
    post({ type: "welcome", rev: RUNTIME_REV, caps: [...HOST_CAPS] });
    post({
      type: "host-options",
      nativeScroll: true,
      metaAnnotate: false,
      showPinsInPreview: false,
      hideProtoNav,
    });
    post({ type: "mode", mode: "preview" });
    post({ type: "pins", pins: [], selectedId: null });
  }, [hideProtoNav, post]);

  useEffect(() => {
    if (!hasWebWindow()) return;
    const node = wrapRef.current;
    if (!node) return;
    const update = () => {
      const next = Math.floor(node.getBoundingClientRect().width);
      if (next > 0) setContainerW(next);
    };
    update();
    if (typeof ResizeObserver === "function") {
      const observer = new ResizeObserver(update);
      observer.observe(node);
      return () => observer.disconnect();
    }
    return subscribeWebWindowEvent("resize", update);
  }, [artboard?.id, Boolean(srcDoc)]);

  useEffect(() => {
    if (!srcDoc) return;
    const onMessage = (event: MessageEvent) => {
      const frame = iframeRef.current;
      if (!frame || event.source !== frame.contentWindow) return;
      const parsed = fromRuntimeSchema.safeParse(event.data);
      if (!parsed.success) return;
      const msg = parsed.data;
      if (msg.type === "hello") syncRuntime();
      else if (msg.type === "ready" || msg.type === "size") {
        if (msg.type === "ready") syncRuntime();
        if (Number.isFinite(msg.height) && msg.height > 0) {
          const next = Math.min(20000, Math.max(240, Math.ceil(msg.height)));
          setMeasuredH((prev) => (Math.abs(prev - next) < 2 ? prev : next));
        }
      }
    };
    return subscribeWebWindowEvent("message", onMessage);
  }, [srcDoc, syncRuntime]);

  const availW = containerW > 0 ? containerW : boardW;
  const scale = Math.min(1, availW / boardW);
  const scaledW = Math.round(boardW * scale);
  const scaledH = Math.round(measuredH * scale);

  useEffect(() => {
    if (onScaledHeight && scaledH > 0) onScaledHeight(scaledH);
  }, [onScaledHeight, scaledH]);

  if (!artboard) {
    return (
      <View style={{ padding: space.xxl, alignItems: "center", justifyContent: "center" }}>
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("pageMissing")}</Text>
      </View>
    );
  }

  if (artboard.image && !artboard.html) {
    if (!hasWebDocument()) {
      return (
        <View style={{ padding: space.xl }}>
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{artboard.title}</Text>
        </View>
      );
    }
    return createElement("img", {
      src: artboard.image,
      alt: artboard.title,
      style: { width: "100%", height: "auto", display: "block" },
    });
  }

  if (!srcDoc || !hasWebDocument()) {
    return (
      <View style={{ padding: space.xl }}>
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{artboard.error ?? artboard.title}</Text>
      </View>
    );
  }

  return createElement(
    "div",
    {
      ref: wrapRef,
      style: {
        width: "100%",
        display: "flex",
        justifyContent: "center",
        backgroundColor: "#ffffff",
      },
    },
    createElement(
      "div",
      {
        style: {
          position: "relative",
          width: `${scaledW}px`,
          height: `${scaledH}px`,
          overflow: "hidden",
          flexShrink: 0,
        },
      },
      createElement("iframe", {
        ref: iframeRef,
        title: artboard.title,
        sandbox: "allow-scripts",
        srcDoc,
        onLoad: syncRuntime,
        style: {
          position: "absolute",
          top: 0,
          left: 0,
          width: `${boardW}px`,
          height: `${measuredH}px`,
          border: 0,
          display: "block",
          background: "#ffffff",
          transformOrigin: "top left",
          transform: scale === 1 ? "none" : `scale(${scale})`,
        },
      }),
    ),
  );
}

/**
 * Version Compare workbench view: compares any two version nodes (or any snapshot against
 * the current working draft) in synchronized Side-by-Side or adjustable-opacity Overlay mode.
 */
export function DesktopCompare({
  theme,
  t,
  hostId,
  workspaceId,
  slug,
  baselineVersion,
  rightVersionId,
  availableBaselines,
  versionNodes,
  workingView,
  initialArtboardId,
  callRpc,
  onChangeBaseline,
  onChangeRightVersion,
  onExit,
}: DesktopCompareProps) {
  const { colors } = theme;
  const muted = colors.foregroundMuted;
  const accentText = toneColor(theme, "accent", "text");
  const accentSoft = toneColor(theme, "accent", "soft");
  const accentLine = toneColor(theme, "accent", "line");
  const danger = colors.statusDanger ?? accentText;
  const dropdownShadow = elevationStyle("md", theme);

  const [compareMode, setCompareMode] = useState<"side" | "overlay">("side");
  const [overlayPct, setOverlayPct] = useState(50);
  const [overlayBaseH, setOverlayBaseH] = useState(0);
  const [overlayWorkH, setOverlayWorkH] = useState(0);
  const [internalRightId, setInternalRightId] = useState<string>(rightVersionId ?? COMPARE_WORKING_ID);
  const [openPicker, setOpenPicker] = useState<"left" | "right" | null>(null);

  useEffect(() => {
    if (rightVersionId !== undefined) setInternalRightId(rightVersionId);
  }, [rightVersionId]);

  const activeRightId = rightVersionId ?? internalRightId;
  const rightIsWorking = activeRightId === COMPARE_WORKING_ID;

  const selectRightVersion = (nextId: string) => {
    setInternalRightId(nextId);
    onChangeRightVersion?.(nextId);
    setOpenPicker(null);
  };

  const leftOptions = useMemo(() => {
    const out: Array<{ id: string; label: string }> = [];
    const seen = new Set<string>();
    if (versionNodes && versionNodes.length > 0) {
      for (const node of [...versionNodes].reverse()) {
        if (seen.has(node.id)) continue;
        seen.add(node.id);
        const label = node.branch && node.branch !== "main" ? `${node.label} (${node.branch})` : node.label;
        out.push({ id: node.id, label });
      }
    }
    for (const ver of availableBaselines) {
      if (seen.has(ver)) continue;
      seen.add(ver);
      out.push({ id: ver, label: ver });
    }
    if (baselineVersion && !seen.has(baselineVersion)) {
      out.unshift({ id: baselineVersion, label: baselineVersion });
    }
    return out;
  }, [availableBaselines, baselineVersion, versionNodes]);

  const rightOptions = useMemo(
    () => [{ id: COMPARE_WORKING_ID, label: t("versionWorkingDraft") }, ...leftOptions],
    [leftOptions, t],
  );

  const leftLabel = useMemo(() => {
    const matched = leftOptions.find((opt) => opt.id === baselineVersion);
    return matched ? matched.label : baselineVersion;
  }, [baselineVersion, leftOptions]);

  const rightLabel = useMemo(() => {
    if (rightIsWorking) return t("versionWorkingDraft");
    const matched = leftOptions.find((opt) => opt.id === activeRightId);
    return matched ? matched.label : activeRightId;
  }, [activeRightId, leftOptions, rightIsWorking, t]);

  const baselineSession = useDesignSession({
    hostId,
    workspaceId,
    slug,
    callRpc,
    enabled: Boolean(slug && baselineVersion),
    version: baselineVersion,
    includeLive: false,
    poll: false,
  });

  const rightSession = useDesignSession({
    hostId,
    workspaceId,
    slug,
    callRpc,
    enabled: Boolean(slug && !rightIsWorking && activeRightId),
    version: rightIsWorking ? null : activeRightId,
    includeLive: false,
    poll: false,
  });

  const baselineView = baselineSession.versionView;
  const rightView = rightIsWorking ? workingView : rightSession.versionView;
  const workingVersion = workingView.workflow?.workingVersion ?? "v1.0";
  const leftPaneTitle = leftOptions.some((o) => o.id === baselineVersion) && versionNodes?.length
    ? leftLabel
    : t("compareBaselineLabel", { version: baselineVersion });
  const rightPaneTitle = rightIsWorking
    ? `${t("versionWorkingDraft")} (${workingVersion})`
    : rightLabel;

  const hideProtoNavWorking = effectiveDesignArchetype(rightView?.manifest ?? workingView.manifest) !== "ui";
  const hideProtoNavBaseline = effectiveDesignArchetype(baselineView?.manifest ?? workingView.manifest) !== "ui";

  const isLoadingCompare = baselineSession.isVersionPending || (!rightIsWorking && rightSession.isVersionPending);
  const compareError = baselineSession.isVersionError
    ? baselineSession.versionError
    : !rightIsWorking && rightSession.isVersionError
      ? rightSession.versionError
      : null;

  // Build union list of artboards across right + left versions so added/removed screens remain inspectable.
  const artboardEntries = useMemo(() => {
    const map = new Map<string, { id: string; title: string; working: ArtboardView | null; baseline: ArtboardView | null }>();
    for (const board of rightView?.artboards ?? workingView.artboards) {
      map.set(board.id, { id: board.id, title: board.title, working: board, baseline: null });
    }
    for (const board of baselineView?.artboards ?? []) {
      const existing = map.get(board.id);
      if (existing) existing.baseline = board;
      else map.set(board.id, { id: board.id, title: board.title, working: null, baseline: board });
    }
    return [...map.values()];
  }, [baselineView?.artboards, rightView?.artboards, workingView.artboards]);

  const [selectedId, setSelectedId] = useState<string | null>(() => {
    if (initialArtboardId && workingView.artboards.some((b) => b.id === initialArtboardId)) return initialArtboardId;
    return workingView.artboards[0]?.id ?? null;
  });

  useEffect(() => {
    if (selectedId && artboardEntries.some((entry) => entry.id === selectedId)) return;
    setSelectedId(artboardEntries[0]?.id ?? null);
  }, [artboardEntries, selectedId]);

  const activeIdx = Math.max(0, artboardEntries.findIndex((entry) => entry.id === selectedId));
  const activeEntry = artboardEntries[activeIdx] ?? null;

  const leftScrollRef = useRef<HTMLDivElement | null>(null);
  const rightScrollRef = useRef<HTMLDivElement | null>(null);
  const syncingScrollRef = useRef<"left" | "right" | null>(null);

  const syncScroll = (source: "left" | "right") => {
    if (syncingScrollRef.current && syncingScrollRef.current !== source) return;
    const from = source === "left" ? leftScrollRef.current : rightScrollRef.current;
    const to = source === "left" ? rightScrollRef.current : leftScrollRef.current;
    if (!from || !to) return;
    syncingScrollRef.current = source;
    to.scrollTop = from.scrollTop;
    requestWebAnimationFrame(
      () => {
        syncingScrollRef.current = null;
      },
      { fallbackSync: true },
    );
  };

  const sharedWidth = Math.max(
    activeEntry?.working?.width ?? 0,
    activeEntry?.baseline?.width ?? 0,
  ) || 1280;

  return (
    <View testID="desktop-compare-stage" style={{ flex: 1, minHeight: 0, position: "relative" as never, backgroundColor: colors.surface0 }}>
      {openPicker ? (
        <Pressable
          testID="compare-picker-backdrop"
          accessibilityRole="button"
          accessibilityLabel={t("close")}
          onPress={() => setOpenPicker(null)}
          style={{ position: "absolute" as never, top: 0, right: 0, bottom: 0, left: 0, zIndex: 35 }}
        />
      ) : null}
      <View
        style={{
          position: "relative" as never,
          zIndex: 40,
          overflow: "visible" as never,
          flexDirection: "row",
          alignItems: "center",
          flexWrap: "wrap",
          gap: 8,
          paddingHorizontal: 14,
          paddingVertical: 8,
          borderBottomWidth: 1,
          borderBottomColor: colors.border,
          backgroundColor: colors.surface1,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Icon name="GitCompare" size={15} color={accentText} />
          <Text style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "700" }}>{t("compareTitle")}</Text>
        </View>

        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, zIndex: 45 }}>
          {(
            [
              {
                side: "left" as const,
                prefix: t("versionCompareLeft"),
                value: baselineVersion,
                label: leftLabel,
                labelColor: colors.foreground,
                options: leftOptions,
                onPick: (id: string) => { onChangeBaseline(id); setOpenPicker(null); },
              },
              {
                side: "right" as const,
                prefix: t("versionCompareRight"),
                value: activeRightId,
                label: rightLabel,
                labelColor: accentText,
                options: rightOptions,
                onPick: selectRightVersion,
              },
            ]
          ).map((picker, idx) => {
            const isOpen = openPicker === picker.side;
            return (
              <View key={picker.side} style={{ flexDirection: "row", alignItems: "center", gap: 6, zIndex: isOpen ? 50 : 1 }}>
                {idx === 1 ? <SingleLineText style={{ color: muted, fontSize: fontSize.meta }}>{t("compareVs")}</SingleLineText> : null}
                <View style={{ position: "relative" as never, zIndex: isOpen ? 50 : 1 }}>
                  <Pressable
                    testID={`compare-${picker.side}-picker`}
                    accessibilityRole="button"
                    accessibilityLabel={`${picker.prefix}: ${picker.label}`}
                    onPress={() => setOpenPicker((prev) => (prev === picker.side ? null : picker.side))}
                    style={{
                      flexShrink: 0,
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 5,
                      minHeight: 28,
                      paddingHorizontal: space.sm,
                      borderRadius: radius.sm,
                      borderWidth: 1,
                      borderColor: isOpen ? accentLine : colors.border,
                      backgroundColor: colors.surface0,
                    }}
                  >
                    <SingleLineText style={{ color: muted, fontSize: fontSize.meta }}>{picker.prefix}</SingleLineText>
                    <SingleLineText style={{ color: picker.labelColor, fontSize: fontSize.meta, fontWeight: "600" }}>{picker.label}</SingleLineText>
                    <Icon name="ChevronDown" size={12} color={muted} />
                  </Pressable>
                  {isOpen ? (
                    <View
                      testID={`compare-${picker.side}-menu`}
                      style={[
                        {
                          position: "absolute" as never,
                          top: 32,
                          left: 0,
                          minWidth: 180,
                          maxHeight: 260,
                          padding: 5,
                          gap: 2,
                          borderRadius: radius.md,
                          borderWidth: 1,
                          borderColor: colors.border,
                          backgroundColor: colors.surface1,
                          zIndex: 55,
                        },
                        dropdownShadow,
                      ]}
                    >
                      {picker.options.map((opt) => {
                        const selected = opt.id === picker.value;
                        return (
                          <Pressable
                            key={opt.id}
                            testID={`compare-${picker.side}-option-${opt.id}`}
                            accessibilityRole="button"
                            accessibilityLabel={`${picker.prefix}: ${opt.label}`}
                            accessibilityState={{ selected }}
                            onPress={() => picker.onPick(opt.id)}
                            style={{
                              minHeight: 28,
                              paddingHorizontal: space.sm,
                              justifyContent: "center",
                              borderRadius: radius.sm,
                              backgroundColor: selected ? accentSoft : "transparent",
                            }}
                          >
                            <SingleLineText style={{ color: selected ? accentText : colors.foreground, fontSize: fontSize.meta, fontWeight: selected ? "600" : "400" }}>
                              {opt.label}
                            </SingleLineText>
                          </Pressable>
                        );
                      })}
                    </View>
                  ) : null}
                </View>
              </View>
            );
          })}
        </View>

        <View style={{ width: 1, height: 18, backgroundColor: colors.border }} />

        {artboardEntries.length > 1 ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 4, flexShrink: 1, minWidth: 0 }}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("artboardPrev")}
              disabled={activeIdx <= 0}
              onPress={() => {
                const prev = artboardEntries[activeIdx - 1];
                if (prev) setSelectedId(prev.id);
              }}
              style={{
                flexShrink: 0,
                width: 26,
                height: 26,
                borderRadius: 6,
                borderWidth: 1,
                borderColor: colors.border,
                alignItems: "center",
                justifyContent: "center",
                opacity: activeIdx <= 0 ? 0.4 : 1,
              }}
            >
              <Icon name="ChevronLeft" size={14} color={colors.foreground} />
            </Pressable>
            <Text numberOfLines={1} style={{ flexShrink: 1, minWidth: 0, maxWidth: 200, color: colors.foreground, fontSize: fontSize.meta, fontWeight: "600" }}>
              {`${activeIdx + 1}/${artboardEntries.length} · ${activeEntry?.title ?? ""}`}
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("artboardNext")}
              disabled={activeIdx >= artboardEntries.length - 1}
              onPress={() => {
                const next = artboardEntries[activeIdx + 1];
                if (next) setSelectedId(next.id);
              }}
              style={{
                flexShrink: 0,
                width: 26,
                height: 26,
                borderRadius: 6,
                borderWidth: 1,
                borderColor: colors.border,
                alignItems: "center",
                justifyContent: "center",
                opacity: activeIdx >= artboardEntries.length - 1 ? 0.4 : 1,
              }}
            >
              <Icon name="ChevronRight" size={14} color={colors.foreground} />
            </Pressable>
          </View>
        ) : activeEntry ? (
          <Text numberOfLines={1} style={{ flexShrink: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.meta, fontWeight: "600" }}>
            {activeEntry.title}
          </Text>
        ) : null}

        <View style={{ flex: 1 }} />

        <View
          style={{
            flexShrink: 0,
            flexDirection: "row",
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
              { key: "side" as const, label: t("compareSideBySide") },
              { key: "overlay" as const, label: t("compareOverlay") },
            ]
          ).map((opt) => {
            const on = compareMode === opt.key;
            return (
              <Pressable
                key={opt.key}
                accessibilityRole="button"
                accessibilityLabel={opt.label}
                accessibilityState={{ selected: on }}
                onPress={() => setCompareMode(opt.key)}
                style={{
                  flexShrink: 0,
                  minHeight: 26,
                  paddingHorizontal: 10,
                  justifyContent: "center",
                  borderRadius: 6,
                  backgroundColor: on ? accentSoft : "transparent",
                }}
              >
                <SingleLineText style={{ color: on ? accentText : muted, fontSize: fontSize.meta, fontWeight: on ? "600" : "500" }}>
                  {opt.label}
                </SingleLineText>
              </Pressable>
            );
          })}
        </View>

        {compareMode === "overlay" ? (
          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
            {hasWebDocument()
              ? createElement("input", {
                  type: "range",
                  min: 0,
                  max: 100,
                  step: 5,
                  value: overlayPct,
                  "aria-label": t("compareOverlay"),
                  onChange: (event: Event) => {
                    const target = event.target as HTMLInputElement;
                    setOverlayPct(Number(target.value));
                  },
                  style: { width: "96px", accentColor: colors.accent, cursor: "pointer" },
                })
              : null}
            <SingleLineText style={{ minWidth: 36, color: colors.foreground, fontSize: fontSize.meta, fontWeight: "600", fontVariant: ["tabular-nums"] }}>
              {`${overlayPct}%`}
            </SingleLineText>
            {([0, 50, 100] as const).map((pct) => (
              <Pressable
                key={pct}
                accessibilityRole="button"
                accessibilityLabel={`${t("compareOverlay")} ${pct}%`}
                onPress={() => setOverlayPct(pct)}
                style={{
                  flexShrink: 0,
                  minHeight: 22,
                  paddingHorizontal: 6,
                  justifyContent: "center",
                  borderRadius: radius.sm,
                  borderWidth: 1,
                  borderColor: overlayPct === pct ? accentLine : colors.border,
                  backgroundColor: overlayPct === pct ? accentSoft : colors.surface0,
                }}
              >
                <SingleLineText style={{ color: overlayPct === pct ? accentText : muted, fontSize: fontSize.meta, fontWeight: "600", fontVariant: ["tabular-nums"] }}>
                  {`${pct}%`}
                </SingleLineText>
              </Pressable>
            ))}
          </View>
        ) : null}

        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("compareExit")}
          onPress={onExit}
          style={({ pressed }) => ({
            flexShrink: 0,
            flexDirection: "row",
            alignItems: "center",
            gap: 4,
            minHeight: 28,
            paddingHorizontal: 10,
            borderRadius: 7,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: pressed ? colors.surface2 : colors.surface0,
          })}
        >
          <Icon name="X" size={13} color={colors.foregroundMuted} />
          <SingleLineText style={{ color: colors.foreground, fontSize: fontSize.meta, fontWeight: "600" }}>{t("compareExit")}</SingleLineText>
        </Pressable>
      </View>

      {isLoadingCompare ? (
        <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: space.xl }}>
          <Text style={{ color: muted, fontSize: fontSize.small }}>{t("loading")}</Text>
        </View>
      ) : compareError ? (
        <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: space.xl, gap: 10 }}>
          <Text style={{ color: danger, fontSize: fontSize.small }}>
            {t("desktopBaselineLoadFailed", { error: describeError(compareError) })}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("retry")}
            onPress={() => {
              if (baselineSession.isVersionError) void baselineSession.refetchVersion();
              if (!rightIsWorking && rightSession.isVersionError) void rightSession.refetchVersion();
            }}
            style={{
              flexShrink: 0,
              minHeight: 30,
              paddingHorizontal: space.md,
              justifyContent: "center",
              borderRadius: radius.md,
              borderWidth: 1,
              borderColor: colors.border,
              backgroundColor: colors.surface1,
            }}
          >
            <SingleLineText style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{t("retry")}</SingleLineText>
          </Pressable>
        </View>
      ) : !activeEntry ? (
        <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: space.xl }}>
          <Text style={{ color: muted, fontSize: fontSize.small }}>{t("overviewNoStages")}</Text>
        </View>
      ) : compareMode === "side" ? (
        <View style={{ flex: 1, minHeight: 0, flexDirection: "row" }}>
          <View style={{ flex: 1, minWidth: 0, minHeight: 0, borderRightWidth: 1, borderRightColor: colors.border }}>
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                paddingHorizontal: 12,
                paddingVertical: 6,
                borderBottomWidth: 1,
                borderBottomColor: colors.border,
                backgroundColor: colors.surface1,
              }}
            >
              <Text style={{ color: muted, fontSize: fontSize.meta, fontWeight: "600" }}>
                {leftPaneTitle}
              </Text>
            </View>
            {hasWebDocument() ? (
              createElement(
                "div",
                {
                  ref: leftScrollRef,
                  onScroll: () => syncScroll("left"),
                  style: { flex: 1, minHeight: 0, height: "calc(100% - 30px)", overflowY: "auto", overflowX: "hidden", padding: "14px" },
                },
                <CompareArtboardPane theme={theme} t={t} artboard={activeEntry.baseline} widthHint={sharedWidth} hideProtoNav={hideProtoNavBaseline} />,
              )
            ) : (
              <CompareArtboardPane theme={theme} t={t} artboard={activeEntry.baseline} widthHint={sharedWidth} hideProtoNav={hideProtoNavBaseline} />
            )}
          </View>
          <View style={{ flex: 1, minWidth: 0, minHeight: 0 }}>
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                paddingHorizontal: 12,
                paddingVertical: 6,
                borderBottomWidth: 1,
                borderBottomColor: colors.border,
                backgroundColor: colors.surface1,
              }}
            >
              <Text style={{ color: accentText, fontSize: fontSize.meta, fontWeight: "600" }}>
                {rightPaneTitle}
              </Text>
            </View>
            {hasWebDocument() ? (
              createElement(
                "div",
                {
                  ref: rightScrollRef,
                  onScroll: () => syncScroll("right"),
                  style: { flex: 1, minHeight: 0, height: "calc(100% - 30px)", overflowY: "auto", overflowX: "hidden", padding: "14px" },
                },
                <CompareArtboardPane theme={theme} t={t} artboard={activeEntry.working} widthHint={sharedWidth} hideProtoNav={hideProtoNavWorking} />,
              )
            ) : (
              <CompareArtboardPane theme={theme} t={t} artboard={activeEntry.working} widthHint={sharedWidth} hideProtoNav={hideProtoNavWorking} />
            )}
          </View>
        </View>
      ) : (
        <View style={{ flex: 1, minHeight: 0, padding: 14, ...WEB_SCROLL_Y }}>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 10, marginBottom: 10 }}>
            <Text style={{ color: muted, fontSize: fontSize.meta, fontWeight: "600" }}>
              {`${leftPaneTitle} (${100 - overlayPct}%)`}
            </Text>
            <Text style={{ color: muted, fontSize: fontSize.meta }}>{t("compareVs")}</Text>
            <Text style={{ color: accentText, fontSize: fontSize.meta, fontWeight: "600" }}>
              {`${rightPaneTitle} (${overlayPct}%)`}
            </Text>
          </View>
          <View
            style={{
              width: "100%",
              maxWidth: 1280,
              minHeight: Math.max(overlayBaseH, overlayWorkH, 240),
              alignSelf: "center",
              position: "relative" as never,
              borderRadius: 10,
              overflow: "hidden",
              borderWidth: 1,
              borderColor: colors.border,
            }}
          >
            <CompareArtboardPane
              theme={theme}
              t={t}
              artboard={activeEntry.baseline}
              widthHint={sharedWidth}
              hideProtoNav={hideProtoNavBaseline}
              onScaledHeight={setOverlayBaseH}
            />
            <View
              style={{
                position: "absolute" as never,
                top: 0,
                left: 0,
                right: 0,
                opacity: overlayPct / 100,
                pointerEvents: "none",
              }}
            >
              <CompareArtboardPane
                theme={theme}
                t={t}
                artboard={activeEntry.working}
                widthHint={sharedWidth}
                hideProtoNav={hideProtoNavWorking}
                onScaledHeight={setOverlayWorkH}
              />
            </View>
          </View>
        </View>
      )}
    </View>
  );
}
