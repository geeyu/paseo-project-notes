import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { AccessibilityInfo, Animated, Easing, StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";
import { useSurfaceVisible } from "./kit";
import { isWeb } from "./platform/capabilities";
import { useForeground } from "./use-foreground";

/**
 * Motion for live states. Web uses CSS keyframes (compositor-driven, no JavaScript per frame); native uses
 * Animated on the native driver. Loops pause while the app is in the background and never start when the
 * system asks for reduced motion. One-shot effects (flash) run only when something changes.
 */
const web = isWeb();
const identityEase = (value: number) => value;
// Stable easing functions: a new function per render would restart native loops.
const easeOut = typeof Easing?.out === "function" ? Easing.out(Easing.quad) : identityEase;
const easeSine = typeof Easing?.inOut === "function" ? Easing.inOut(Easing.sin) : identityEase;
const loop = { animationIterationCount: "infinite" };
const createStyles = <T extends Record<string, unknown>>(styles: T): T =>
  typeof StyleSheet?.create === "function" ? StyleSheet.create(styles as never) as T : styles;
// react-native-web compiles `animationKeyframes` only inside StyleSheet.create.
const css = (web ? createStyles({
  ping: { ...loop, animationKeyframes: [{ "0%": { transform: "scale(1)", opacity: 0.6 }, "75%": { transform: "scale(2.3)", opacity: 0 }, "100%": { transform: "scale(2.3)", opacity: 0 } }], animationDuration: "1.7s", animationTimingFunction: "cubic-bezier(0, 0, 0.2, 1)" },
  breathe: { ...loop, animationKeyframes: [{ "0%": { opacity: 1 }, "50%": { opacity: 0.3 }, "100%": { opacity: 1 } }], animationDuration: "2.2s", animationTimingFunction: "ease-in-out" },
  flash: { animationKeyframes: [{ "0%": { opacity: 1 }, "100%": { opacity: 0 } }], animationDuration: "1.8s", animationTimingFunction: "ease-out", animationFillMode: "forwards" },
  paused: { animationPlayState: "paused" },
}) : {}) as Record<"ping" | "breathe" | "flash" | "paused", StyleProp<ViewStyle>>;
// Spelled out: React Native 0.86 (the Paseo 0.13 phone app) removed StyleSheet.absoluteFillObject, and spreading it gave nothing.
const shared = createStyles({ overlay: { position: "absolute" as const, top: 0, right: 0, bottom: 0, left: 0, pointerEvents: "none" as const } });

// One system subscription shared by every animated mark: a long list would otherwise add a listener per row.
let reduced = false;
const reducedListeners = new Set<() => void>();
let reducedSubscription: { remove?: () => void } | undefined;
function subscribeReducedMotion(listener: () => void): () => void {
  reducedListeners.add(listener);
  if (!reducedSubscription) {
    const publish = (next: boolean) => { if (next !== reduced) { reduced = next; for (const notify of reducedListeners) notify(); } };
    reducedSubscription = AccessibilityInfo.addEventListener?.("reduceMotionChanged", publish) ?? {};
    AccessibilityInfo.isReduceMotionEnabled?.().then(publish).catch(() => {});
  }
  return () => {
    reducedListeners.delete(listener);
    if (!reducedListeners.size) { reducedSubscription?.remove?.(); reducedSubscription = undefined; }
  };
}
/** System "reduce motion" (prefers-reduced-motion on web). */
export function useReducedMotion(): boolean {
  return useSyncExternalStore(subscribeReducedMotion, () => reduced, () => reduced);
}
/** Whether looping motion may run right now; `static` means draw the resting frame only. */
function useLoopState(active: boolean): "run" | "paused" | "static" {
  const foreground = useForeground(), visible = useSurfaceVisible(), reduce = useReducedMotion();
  return !active || reduce ? "static" : foreground && visible ? "run" : "paused";
}
function useNativeLoop(state: "run" | "paused" | "static", duration: number, easing = Easing.linear): Animated.Value {
  const value = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    if (web || state !== "run") { if (!web && state === "static") value.setValue(0); return; }
    const animation = Animated.loop(Animated.timing(value, { toValue: 1, duration, easing, useNativeDriver: true, isInteraction: false }));
    animation.start();
    return () => animation.stop();
  }, [state, duration, easing, value]);
  return value;
}

/** A soft ring that keeps expanding out of a status mark ("waiting for you", "live"). */
export function Ping({ size, color, active = true }: { size: number; color: string; active?: boolean }) {
  const state = useLoopState(active);
  const value = useNativeLoop(state, 1700, easeOut);
  if (state === "static") return null;
  const ring: ViewStyle = { position: "absolute", width: size, height: size, borderRadius: size / 2, backgroundColor: color };
  if (web) return <View style={[shared.overlay, { alignItems: "center", justifyContent: "center" }]}><View style={[ring, css.ping, state === "paused" ? css.paused : null]} /></View>;
  return <View style={[shared.overlay, { alignItems: "center", justifyContent: "center" }]}>
    <Animated.View style={[ring, { opacity: value.interpolate({ inputRange: [0, 0.75, 1], outputRange: [0.6, 0, 0] }), transform: [{ scale: value.interpolate({ inputRange: [0, 0.75, 1], outputRange: [1, 2.3, 2.3] }) }] }]} />
  </View>;
}

/** Slow opacity breathing for small "live" marks. */
export function Breathe({ active = true, children }: { active?: boolean; children: ReactNode }) {
  const state = useLoopState(active);
  const value = useNativeLoop(state, 2200, easeSine);
  if (web) return <View style={[state !== "static" ? css.breathe : null, state === "paused" ? css.paused : null]}>{children}</View>;
  return <Animated.View style={state === "static" ? null : { opacity: value.interpolate({ inputRange: [0, 0.5, 1], outputRange: [1, 0.3, 1] }) }}>{children}</Animated.View>;
}

/**
 * Remembers `signal` across renders and reports a change counter: 0 until the first change after mount.
 * Changes in the first seconds after mount are data still arriving (receipts, telemetry), not news, and
 * remounted rows (scrolled back into view) start at 0 again, so only changes seen live are animated.
 */
export function useChangeCount(signal: string, settleMs = 3000): number {
  const last = useRef(signal), mountedAt = useRef(Date.now()), [count, setCount] = useState(0);
  useEffect(() => {
    if (last.current === signal) return;
    last.current = signal;
    if (Date.now() - mountedAt.current > settleMs) setCount(value => value + 1);
  }, [signal, settleMs]);
  return count;
}

/** A tinted wash that fades out once each time `count` increases. */
export function Flash({ count, color, radius = 0 }: { count: number; color: string; radius?: number }) {
  const reduce = useReducedMotion();
  const value = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    if (web || !count || reduce) return;
    value.setValue(1);
    const animation = Animated.timing(value, { toValue: 0, duration: 1800, easing: easeOut, useNativeDriver: true });
    animation.start();
    return () => animation.stop();
  }, [count, reduce, value]);
  if (!count || reduce) return null;
  if (web) return <View key={count} style={[shared.overlay, { backgroundColor: color, borderRadius: radius }, css.flash]} />;
  return <Animated.View style={[shared.overlay, { backgroundColor: color, borderRadius: radius, opacity: value }]} />;
}

