import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { createElement, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import type { DesignView } from "../../shared/canvas/rpc";
import { fromRuntimeSchema, HOST_CAPS, PROTOCOL_MARK, RUNTIME_REV, type LinkTitle, type RuntimeCommand } from "../../shared/canvas/runtime-protocol";
import { toneColor } from "../kit";
import { FONT } from "./desktop-report";
import { createPresentationInk, INK_PALETTE, type PresentationInkController, type PresentationInkTool } from "./presentation-ink";
import { buildSrcdoc } from "./runtime";

type Translate = (key: string, values?: Record<string, string | number>) => string;
type ArtboardItem = DesignView["artboards"][number];

const SPEEDS = [1, 0.25, 0.1] as const;

export interface DesktopDemoProps {
  theme: PluginTheme;
  view: DesignView;
  t: Translate;
  initialArtboardId?: string | null;
  busy?: boolean;
  onCopyDemoLink(): void;
  onExit(): void;
}

/**
 * Full-viewport zero-review-chrome Interactive Demo stage:
 * - Plays a single cohesive App Shell (`app.html`) OR seamlessly links multi-artboard flows (`data-dc-link` / `*.html`)
 *   with Back/Forward navigation and synchronous cross-board `window.__dcState` persistence.
 * - Houses the collapsible floating Demo + Motion Debug capsule (Desktop/Phone frame, 1x/0.25x/0.1x speed,
 *   Replay, live `prefers-reduced-motion` simulation, Reset State, Copy Demo Link, Exit).
 */
export function DesktopDemo({ theme, view, t, initialArtboardId, busy = false, onCopyDemoLink, onExit }: DesktopDemoProps) {
  const { colors } = theme;
  const muted = colors.foregroundMuted;
  const accentText = toneColor(theme, "accent", "text");
  const accentSoft = toneColor(theme, "accent", "soft");
  const accentLine = toneColor(theme, "accent", "line");

  const htmlBoards = useMemo(
    () => view.artboards.filter(board => board.kind !== "image" && typeof board.html === "string"),
    [view.artboards],
  );
  const firstId = useMemo(() => {
    if (initialArtboardId && htmlBoards.some(board => board.id === initialArtboardId)) return initialArtboardId;
    const appBoard = htmlBoards.find(board => board.id === "app" || board.file.toLowerCase() === "app.html");
    return appBoard?.id ?? htmlBoards[0]?.id ?? null;
  }, [htmlBoards, initialArtboardId]);

  const [nav, setNav] = useState<{ history: string[]; cursor: number }>(() => ({
    history: firstId ? [firstId] : [],
    cursor: 0,
  }));
  const { history, cursor } = nav;
  const [viewport, setViewport] = useState<"desktop" | "mobile">("desktop");
  const [speed, setSpeed] = useState<number>(1);
  const [reduced, setReduced] = useState(false);
  const [capsuleCollapsed, setCapsuleCollapsed] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [motionMenuOpen, setMotionMenuOpen] = useState(false);
  const [toolsMenuOpen, setToolsMenuOpen] = useState(false);
  const [bootNonce, setBootNonce] = useState(0);
  const [stateKeysCount, setStateKeysCount] = useState(0);
  const [inkTool, setInkTool] = useState<PresentationInkTool>("off");
  const [inkColor, setInkColor] = useState<string>(INK_PALETTE[0]);
  const [inkStrokes, setInkStrokes] = useState(0);

  // Shared cross-artboard state hosted in memory; synchronously bootstrapped on every board jump.
  const sharedStateRef = useRef<Record<string, unknown>>({});
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const stageRef = useRef<View | null>(null);
  const inkRef = useRef<PresentationInkController | null>(null);

  useEffect(() => {
    if (Platform.OS !== "web" || typeof document === "undefined") return;
    const host = stageRef.current as unknown as HTMLElement | null;
    if (!host || typeof host.append !== "function") return;
    const ctrl = createPresentationInk(host, document, {
      onChange(next) {
        setInkTool(next.tool);
        setInkColor(next.color);
        setInkStrokes(next.strokeCount);
      },
    });
    inkRef.current = ctrl;
    return () => {
      ctrl.destroy();
      inkRef.current = null;
    };
  }, []);

  const toggleInk = useCallback((next: PresentationInkTool) => {
    const ctrl = inkRef.current;
    if (!ctrl) return;
    ctrl.setTool(ctrl.getTool() === next ? "off" : next);
  }, []);

  useEffect(() => {
    if (!firstId) return;
    setNav(prev => {
      const current = prev.history[prev.cursor];
      if (prev.history.length > 0 && current && htmlBoards.some(board => board.id === current)) {
        return prev;
      }
      return { history: [firstId], cursor: 0 };
    });
  }, [firstId, htmlBoards]);

  const activeId = history[cursor] ?? firstId;
  const activeBoard: ArtboardItem | null = useMemo(
    () => htmlBoards.find(board => board.id === activeId) ?? htmlBoards[0] ?? null,
    [htmlBoards, activeId],
  );

  const linkTitles = useMemo<LinkTitle[]>(
    () => htmlBoards.map(board => ({ id: board.id, artboard: board.id, file: board.file, title: board.title })),
    [htmlBoards],
  );

  const postToFrame = useCallback((cmd: RuntimeCommand) => {
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    try {
      win.postMessage({ mark: PROTOCOL_MARK, ...cmd }, "*");
    } catch {
      /* detached iframe */
    }
  }, []);

  const navigateTo = useCallback((target: { artboard?: string; file?: string }) => {
    const next = htmlBoards.find(board =>
      (target.artboard && board.id === target.artboard)
      || (target.file && (board.file === target.file || board.file.toLowerCase() === target.file.toLowerCase())),
    );
    if (!next) return;
    setPickerOpen(false);
    setNav(prev => {
      const sliced = prev.history.slice(0, prev.cursor + 1);
      if (sliced[sliced.length - 1] === next.id) return prev;
      const updated = [...sliced, next.id];
      return { history: updated, cursor: updated.length - 1 };
    });
  }, [htmlBoards]);

  const goBack = useCallback(() => {
    setPickerOpen(false);
    setNav(prev => (prev.cursor > 0 ? { ...prev, cursor: prev.cursor - 1 } : prev));
  }, []);

  const goForward = useCallback(() => {
    setPickerOpen(false);
    setNav(prev => (prev.cursor < prev.history.length - 1 ? { ...prev, cursor: prev.cursor + 1 } : prev));
  }, []);

  const replay = useCallback(() => {
    postToFrame({ type: "motion", speed, reduced, replay: true });
  }, [postToFrame, speed, reduced]);

  const resetDemoState = useCallback(() => {
    sharedStateRef.current = {};
    setStateKeysCount(0);
    setBootNonce(n => n + 1);
  }, []);

  // Push live motion speed / reduced-motion updates without reloading the active page.
  useEffect(() => {
    postToFrame({ type: "motion", speed, reduced });
  }, [postToFrame, speed, reduced]);

  const closeSubMenus = useCallback(() => {
    setPickerOpen(false);
    setMotionMenuOpen(false);
    setToolsMenuOpen(false);
  }, []);

  const handleDemoEscape = useCallback(() => {
    if (inkRef.current && inkRef.current.getTool() !== "off") {
      inkRef.current.setTool("off");
      return;
    }
    if (pickerOpen || motionMenuOpen || toolsMenuOpen) {
      closeSubMenus();
      return;
    }
    onExit();
  }, [closeSubMenus, motionMenuOpen, onExit, pickerOpen, toolsMenuOpen]);

  // Listen for iframe runtime protocol messages (hello, ready, navigate, dc-state-update, Escape)
  // and top-level demo shortcuts (Esc, L laser, D pen, C clear).
  useEffect(() => {
    if (Platform.OS !== "web" || typeof window === "undefined") return;
    const isInputTarget = (target: EventTarget | null) => {
      const el = target as HTMLElement | null;
      const tag = el?.tagName ?? "";
      return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || Boolean(el?.isContentEditable);
    };
    const onMessage = (event: MessageEvent) => {
      const frameWin = iframeRef.current?.contentWindow;
      if (!frameWin || event.source !== frameWin) return;
      const raw = event.data;
      if (!raw || typeof raw !== "object" || (raw as { mark?: unknown }).mark !== PROTOCOL_MARK) return;
      const parsed = fromRuntimeSchema.safeParse(raw);
      if (!parsed.success) return;
      const msg = parsed.data;
      if (msg.type === "hello") {
        postToFrame({ type: "welcome", rev: RUNTIME_REV, caps: [...HOST_CAPS] });
        postToFrame({ type: "mode", mode: "preview" });
        postToFrame({ type: "host-options", nativeScroll: true, metaAnnotate: false, showPinsInPreview: false, hideProtoNav: false });
        postToFrame({ type: "link-titles", entries: linkTitles });
        postToFrame({ type: "motion", speed, reduced });
        postToFrame({ type: "dc-state-sync", state: sharedStateRef.current });
      } else if (msg.type === "ready") {
        postToFrame({ type: "mode", mode: "preview" });
        postToFrame({ type: "host-options", nativeScroll: true, metaAnnotate: false, showPinsInPreview: false, hideProtoNav: false });
        postToFrame({ type: "motion", speed, reduced });
      } else if (msg.type === "navigate") {
        navigateTo({ ...(msg.artboard ? { artboard: msg.artboard } : {}), ...(msg.file ? { file: msg.file } : {}) });
      } else if (msg.type === "dc-state-update") {
        sharedStateRef.current = { ...msg.state };
        setStateKeysCount(Object.keys(sharedStateRef.current).length);
      } else if (msg.type === "key" && msg.key === "Escape") {
        handleDemoEscape();
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (event.key === "Escape") {
        // Let higher-priority confirm dialogs, menus, command palette, or Paseo #overlay-root modals handle Escape first.
        if (typeof document !== "undefined" && document.querySelector?.('[data-testid="confirm-backdrop"], [data-testid="command-palette"], [data-testid="topbar-menu-backdrop"], #overlay-root [role="dialog"], #overlay-root [aria-modal="true"], #overlay-root [role="menu"], #overlay-root [role="listbox"]')) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation?.();
        handleDemoEscape();
        return;
      }
      if (event.metaKey || event.ctrlKey || event.altKey || isInputTarget(event.target)) return;
      const lower = event.key.toLowerCase();
      if (lower === "l") {
        event.preventDefault();
        toggleInk("laser");
      } else if (lower === "d") {
        event.preventDefault();
        toggleInk("pen");
      } else if (lower === "c" && (inkRef.current?.getTool() !== "off" || inkRef.current?.hasStrokes())) {
        event.preventDefault();
        inkRef.current?.clear();
      }
    };
    window.addEventListener("message", onMessage);
    const keyTarget = typeof document !== "undefined" && typeof document.addEventListener === "function" ? document : window;
    keyTarget.addEventListener("keydown", onKeyDown as EventListener, false);
    return () => {
      window.removeEventListener("message", onMessage);
      keyTarget.removeEventListener("keydown", onKeyDown as EventListener, false);
    };
  }, [handleDemoEscape, linkTitles, navigateTo, postToFrame, reduced, speed, toggleInk]);

  const srcDoc = useMemo(() => {
    if (!activeBoard?.html) return "";
    return buildSrcdoc(activeBoard.html, {
      initialState: sharedStateRef.current,
      motion: { speed, reduced },
    });
    // Intentionally rebuild srcDoc only when switching artboard, HTML updates, or explicit reset.
    // Live speed/reduced toggles are sent via postMessage to preserve interactive DOM state!
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeBoard?.id, activeBoard?.version, bootNonce]);

  const iframeKey = `${activeBoard?.id ?? "none"}:${activeBoard?.version ?? "0"}:${bootNonce}`;

  if (!activeBoard) {
    return (
      <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 12, backgroundColor: colors.surface0 }}>
        <Text style={{ color: muted, fontSize: FONT.body }}>{t("overviewNoStages")}</Text>
        <Pressable accessibilityRole="button" accessibilityLabel={t("demoExit")} onPress={onExit}
          style={{ minHeight: 34, paddingHorizontal: 14, justifyContent: "center", borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1 }}>
          <Text style={{ color: colors.foreground, fontSize: FONT.small, fontWeight: "600" }}>{t("demoExit")}</Text>
        </Pressable>
      </View>
    );
  }

  const pillBtn = (
    key: string,
    label: string,
    active: boolean,
    onPress: () => void,
    options?: { icon?: string; disabled?: boolean; danger?: boolean; ariaLabel?: string },
  ) => (
    <Pressable
      key={key}
      accessibilityRole="button"
      accessibilityLabel={options?.ariaLabel ?? label}
      disabled={options?.disabled}
      onPress={onPress}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 4,
        minHeight: 28,
        paddingHorizontal: 8,
        borderRadius: 7,
        borderWidth: 1,
        borderColor: active ? accentLine : "transparent",
        backgroundColor: active ? accentSoft : pressed ? colors.surface2 : "transparent",
        opacity: options?.disabled ? 0.4 : 1,
      })}
    >
      {options?.icon ? <Icon name={options.icon} size={13} color={active ? accentText : colors.foregroundMuted} /> : null}
      {label ? <Text style={{ color: active ? accentText : colors.foreground, fontSize: 12, fontWeight: active ? "600" : "500" }}>{label}</Text> : null}
    </Pressable>
  );

  return (
    <View ref={stageRef} testID="desktop-demo-stage" style={{ flex: 1, minHeight: 0, position: "relative" as never, backgroundColor: viewport === "mobile" ? colors.surface0 : "#ffffff" }}>
      <View style={{
        flex: 1,
        minHeight: 0,
        alignItems: viewport === "mobile" ? "center" : "stretch",
        justifyContent: viewport === "mobile" ? "center" : "flex-start",
        padding: viewport === "mobile" ? 16 : 0,
      }}>
        <View style={viewport === "mobile" ? {
          width: 390,
          height: "100%",
          maxHeight: 844,
          borderRadius: 24,
          overflow: "hidden",
          borderWidth: 1,
          borderColor: colors.border,
          backgroundColor: "#ffffff",
          boxShadow: "0 20px 50px rgba(15, 23, 42, 0.22)",
        } as object : { flex: 1, minHeight: 0, width: "100%" }}>
          {Platform.OS === "web" ? createElement("iframe", {
            key: iframeKey,
            ref: iframeRef,
            title: activeBoard.title,
            sandbox: "allow-scripts",
            srcDoc,
            style: { width: "100%", height: "100%", border: 0, display: "block", background: "#ffffff" },
          }) : null}
        </View>
      </View>

      {(pickerOpen || motionMenuOpen || toolsMenuOpen) && !capsuleCollapsed ? (
        <Pressable
          testID="demo-menu-backdrop"
          accessibilityRole="button"
          accessibilityLabel={t("close")}
          onPress={closeSubMenus}
          style={{ position: "absolute" as never, top: 0, right: 0, bottom: 0, left: 0, zIndex: 70 }}
        />
      ) : null}

      {pickerOpen && htmlBoards.length > 1 ? (
        <View style={{
          position: "absolute" as never,
          bottom: 64,
          left: "50%" as never,
          transform: [{ translateX: -140 }],
          width: 280,
          maxHeight: 280,
          overflowY: "auto" as never,
          overflowX: "hidden" as never,
          padding: 6,
          gap: 2,
          borderRadius: 12,
          borderWidth: 1,
          borderColor: colors.border,
          backgroundColor: colors.surface1,
          zIndex: 80,
          boxShadow: "0 14px 36px rgba(15, 23, 42, 0.22)",
        } as object}>
          {htmlBoards.map((board, index) => {
            const selected = board.id === activeBoard.id;
            return (
              <Pressable
                key={board.id}
                accessibilityRole="button"
                accessibilityLabel={board.title}
                onPress={() => navigateTo({ artboard: board.id })}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 8,
                  minHeight: 32,
                  paddingHorizontal: 10,
                  borderRadius: 7,
                  backgroundColor: selected ? accentSoft : pressed ? colors.surface2 : "transparent",
                })}
              >
                <Text style={{ width: 18, fontSize: 12, fontWeight: "700", color: selected ? accentText : muted, fontVariant: ["tabular-nums"] }}>
                  {String(index + 1).padStart(2, "0")}
                </Text>
                <Text numberOfLines={1} style={{ flex: 1, fontSize: 12.5, fontWeight: selected ? "600" : "400", color: colors.foreground }}>
                  {board.title}
                </Text>
              </Pressable>
            );
          })}
        </View>
      ) : null}

      {!capsuleCollapsed ? (
        <View
          testID="demo-motion-menu"
          style={
            {
              display: motionMenuOpen ? "flex" : "none",
              position: "absolute" as never,
              bottom: 64,
              left: "50%" as never,
              transform: [{ translateX: -140 }],
              flexDirection: "row",
              alignItems: "center",
              flexWrap: "wrap",
              gap: 4,
              paddingHorizontal: 8,
              paddingVertical: 6,
              borderRadius: 12,
              borderWidth: 1,
              borderColor: colors.border,
              backgroundColor: colors.surface1,
              zIndex: 80,
              boxShadow: "0 14px 36px rgba(15, 23, 42, 0.22)",
            } as object
          }
        >
          {SPEEDS.map((rate) =>
            pillBtn(`spd-${rate}`, `${rate}×`, speed === rate && !reduced, () => {
              setReduced(false);
              setSpeed(rate);
            }),
          )}
          <View style={{ width: 1, height: 16, backgroundColor: colors.border, marginHorizontal: 2 }} />
          {pillBtn("replay", t("motionReplay"), false, replay, { icon: "RotateCcw" })}
          {pillBtn("reduced", t("motionReduced"), reduced, () => setReduced((v) => !v), { icon: "EyeOff" })}
        </View>
      ) : null}

      {toolsMenuOpen && !capsuleCollapsed ? (
        <View
          testID="demo-tools-menu"
          style={
            {
              position: "absolute" as never,
              bottom: 64,
              left: "50%" as never,
              transform: [{ translateX: -90 }],
              flexDirection: "row",
              alignItems: "center",
              gap: 4,
              paddingHorizontal: 8,
              paddingVertical: 6,
              borderRadius: 12,
              borderWidth: 1,
              borderColor: colors.border,
              backgroundColor: colors.surface1,
              zIndex: 80,
              boxShadow: "0 14px 36px rgba(15, 23, 42, 0.22)",
            } as object
          }
        >
          {pillBtn(
            "reset",
            stateKeysCount > 0 ? `${t("demoResetState")} (${stateKeysCount})` : t("demoResetState"),
            false,
            () => {
              resetDemoState();
              setToolsMenuOpen(false);
            },
            { icon: "RefreshCw" },
          )}
          {pillBtn(
            "copy-demo",
            busy ? t("loading") : t("demoCopyLink"),
            false,
            () => {
              onCopyDemoLink();
              setToolsMenuOpen(false);
            },
            { icon: "Link", disabled: busy },
          )}
        </View>
      ) : null}

      <View style={{
        position: "absolute" as never,
        bottom: 14,
        left: 0,
        right: 0,
        alignItems: "center",
        pointerEvents: "box-none",
        zIndex: 75,
      }}>
        {capsuleCollapsed ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("demoExpandBar")}
            onPress={() => setCapsuleCollapsed(false)}
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              height: 32,
              paddingHorizontal: 12,
              borderRadius: 999,
              borderWidth: 1,
              borderColor: colors.border,
              backgroundColor: colors.surface1,
              boxShadow: "0 10px 28px rgba(15, 23, 42, 0.2)",
            } as object}
          >
            <Icon name="Play" size={12} color={accentText} />
            <Text style={{ color: colors.foreground, fontSize: 12, fontWeight: "600" }}>{t("demoModeLabel")}</Text>
          </Pressable>
        ) : (
          <View
            testID="demo-floating-capsule"
            style={{
              flexDirection: "row",
              flexWrap: "wrap",
              alignItems: "center",
              justifyContent: "center",
              gap: 4,
              maxWidth: "96%",
              paddingHorizontal: 8,
              paddingVertical: 5,
              borderRadius: 14,
              borderWidth: 1,
              borderColor: colors.border,
              backgroundColor: colors.surface1,
              boxShadow: "0 12px 32px rgba(15, 23, 42, 0.22)",
            } as object}
          >
            {htmlBoards.length > 1 ? <>
              {pillBtn("back", "", false, goBack, { icon: "ChevronLeft", disabled: cursor <= 0, ariaLabel: t("demoHistoryBack") })}
              {pillBtn("fwd", "", false, goForward, { icon: "ChevronRight", disabled: cursor >= history.length - 1, ariaLabel: t("demoHistoryForward") })}
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={activeBoard.title}
                onPress={() => {
                  setMotionMenuOpen(false);
                  setToolsMenuOpen(false);
                  setPickerOpen((v) => !v);
                }}
                style={{ flexDirection: "row", alignItems: "center", gap: 4, minHeight: 28, maxWidth: 160, paddingHorizontal: 8, borderRadius: 7, backgroundColor: colors.surface0, borderWidth: 1, borderColor: colors.border }}
              >
                <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: 12, fontWeight: "600" }}>{activeBoard.title}</Text>
                <Text style={{ color: muted, fontSize: 12 }}>▾</Text>
              </Pressable>
              <View style={{ width: 1, height: 16, backgroundColor: colors.border, marginHorizontal: 2 }} />
            </> : null}

            {pillBtn("vp-desk", t("demoDesktop"), viewport === "desktop", () => setViewport("desktop"), { icon: "Monitor" })}
            {pillBtn("vp-mob", t("demoMobile"), viewport === "mobile", () => setViewport("mobile"), { icon: "Smartphone" })}

            <View style={{ width: 1, height: 16, backgroundColor: colors.border, marginHorizontal: 2 }} />

            {pillBtn(
              "motion-menu",
              reduced ? `${t("demoMotionMenu")} · ${t("motionReduced")}` : speed !== 1 ? `${t("demoMotionMenu")} · ${speed}×` : t("demoMotionMenu"),
              motionMenuOpen || reduced || speed !== 1,
              () => {
                setPickerOpen(false);
                setToolsMenuOpen(false);
                setMotionMenuOpen((v) => !v);
              },
              { icon: "Gauge", ariaLabel: t("demoMotionMenu") },
            )}

            <View style={{ width: 1, height: 16, backgroundColor: colors.border, marginHorizontal: 2 }} />

            {pillBtn("ink-laser", t("inkLaser"), inkTool === "laser", () => toggleInk("laser"), { icon: "Crosshair" })}
            {pillBtn("ink-pen", t("inkPen"), inkTool === "pen", () => toggleInk("pen"), { icon: "Pencil" })}
            {inkTool === "pen" ? INK_PALETTE.map(hex => (
              <Pressable
                key={hex}
                accessibilityRole="button"
                accessibilityLabel={t("inkColorLabel", { color: hex })}
                onPress={() => inkRef.current?.setColor(hex)}
                style={{
                  width: 16,
                  height: 16,
                  borderRadius: 99,
                  backgroundColor: hex,
                  borderWidth: inkColor === hex ? 2 : 1,
                  borderColor: inkColor === hex ? colors.foreground : colors.border,
                  marginHorizontal: 1,
                }}
              />
            )) : null}
            {inkStrokes > 0 ? pillBtn("ink-clear", t("inkClear"), false, () => inkRef.current?.clear(), { icon: "Trash2" }) : null}

            <View style={{ width: 1, height: 16, backgroundColor: colors.border, marginHorizontal: 2 }} />

            {pillBtn(
              "tools-menu",
              stateKeysCount > 0 ? `${t("demoToolsMenu")} (${stateKeysCount})` : t("demoToolsMenu"),
              toolsMenuOpen,
              () => {
                setPickerOpen(false);
                setMotionMenuOpen(false);
                setToolsMenuOpen((v) => !v);
              },
              { icon: "Wrench", ariaLabel: t("demoToolsMenu") },
            )}
            {pillBtn("collapse", "", false, () => { closeSubMenus(); setCapsuleCollapsed(true); }, { icon: "ChevronDown", ariaLabel: t("demoCollapseBar") })}
            {pillBtn("exit", t("demoExit"), false, onExit, { icon: "X" })}
          </View>
        )}
      </View>
    </View>
  );
}
