import { createElement, useEffect, useMemo, useState, type ComponentType } from "react";
import * as ReactNative from "react-native";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import type { ClientChunkManifest } from "../shared/client-chunk";
import type { DesignLibraryEntryView } from "../shared/report-schema";
import { CANVAS_SHARED_CHUNK } from "../shared/generated/canvas-shared-chunk-manifest";
import { DESIGN_DESKTOP_CHUNK } from "../shared/generated/design-desktop-chunk-manifest";
import { DESIGN_MOBILE_CHUNK } from "../shared/generated/design-mobile-chunk-manifest";
import { getClientChunk } from "../shared/ui-chunk";
import { addDefaults, t } from "../shared/i18n";
import { kitLazy } from "../shared/locales/kit/zh-CN.json";
import { t as pluginT } from "../shared/text";
import { deleteCachedChunkText, evalChunkFactory, fetchChunkText } from "./chunk-runtime";
import { currentTextSource } from "./i18n-client";
import type { CallRpc } from "./canvas/types";
import { IconButton, hairline, space, toneColor } from "./kit";
import { getWebViewportSize, isWeb } from "./platform/capabilities";
import { createRpcDispatcher } from "./primitives/host-bridge";
import { getRuntimeSlots, registerRuntimeCleanup } from "./runtime-slots";

addDefaults({ kitLazy });

export interface DesignCanvasViewProps {
  theme: PluginTheme;
  entry: DesignLibraryEntryView;
  hostId?: string;
  currentAgentId?: string | null;
  compact?: boolean;
  onClose?(): void;
  dialog?: boolean;
  openAgent?(agentId: string): void;
  onConnectionError?(message: string | null): void;
  onEscape?(): void;
  rpc?: CallRpc;
  initialReportId?: string | null;
  initialArtboardId?: string | null;
  onSwitchDesign?(): void;
  onRenameDesign?(): void;
  fullscreen?: boolean;
  onToggleFullscreen?(): void;
}

/** The synthetic workspace id the canvas server resolves to this design's folder (live repository or snapshot library). */
export function canvasWorkspaceId(entry: Pick<DesignLibraryEntryView, "key" | "live">): string {
  return `${entry.live ? "pn:key" : "pn:snap"}:${entry.key}`;
}

export type DesignChunkVariant = "desktop" | "mobile";

/** Web viewport widths strictly narrower than this load the mobile canvas viewer when `compact` is not explicitly `false`. */
export const MOBILE_VIEWPORT_BREAKPOINT = 840;

const rawUseWindowDimensions: (() => { width: number; height: number }) | null = (() => {
  try {
    const fn = (ReactNative as Record<string, unknown>).useWindowDimensions;
    return typeof fn === "function" ? (fn as () => { width: number; height: number }) : null;
  } catch {
    return null;
  }
})();

function useSafeWindowWidth(): number | undefined {
  return rawUseWindowDimensions ? rawUseWindowDimensions().width : undefined;
}

/**
 * Selects the desktop workbench chunk on wide web layouts and the lightweight mobile viewer chunk
 * on native platforms, explicit `compact` callers, or narrow mobile web viewports (`< 840px`).
 */
export function designChunkVariant(compact?: boolean, viewportWidth?: number): DesignChunkVariant {
  if (!isWeb() || compact === true) return "mobile";
  if (compact === false) return "desktop";
  const width =
    typeof viewportWidth === "number"
      ? viewportWidth
      : getWebViewportSize({ width: 0, height: 0 }).width;
  if (width > 0 && width < MOBILE_VIEWPORT_BREAKPOINT) return "mobile";
  return "desktop";
}

function manifestFor(variant: DesignChunkVariant): ClientChunkManifest {
  return variant === "mobile" ? DESIGN_MOBILE_CHUNK : DESIGN_DESKTOP_CHUNK;
}

type DesignViewComponent = ComponentType<DesignCanvasViewProps>;
interface DesignChunkSlot {
  loaded: DesignViewComponent | null;
  pending: Promise<DesignViewComponent> | null;
  textHash: string | null;
}

interface CanvasSharedSlot {
  loadedHash: string | null;
  pending: Promise<void> | null;
}

interface DesignCanvasSlotsRegistry {
  version: number;
  generation: number;
  slots: Record<DesignChunkVariant, DesignChunkSlot>;
  canvasShared?: CanvasSharedSlot;
  prefetch?: ((compact: boolean | undefined, callRpc: CallRpc) => void) | null;
  cleanupRegisteredFor?: object | null;
  unregisterCleanup?: (() => void) | null;
}

// Shared globally across resident stub, ui-chunk, and dialogs-chunk so opening a design from
// ChatFooter and then from NotesSurface (or vice versa) never re-evaluates the 260-390 KB chunk twice.
const SLOTS_KEY = "__paseoDesignCanvasSlotsV1";
const SLOTS_VERSION = 1;
const DESIGN_CANVAS_CLEANUP_SCOPE = "design-canvas-view:slots";

function peekSlotsRegistry(): DesignCanvasSlotsRegistry | null {
  const host = globalThis as unknown as Record<string, DesignCanvasSlotsRegistry | undefined>;
  const existing = host[SLOTS_KEY];
  if (existing && existing.version === SLOTS_VERSION && existing.slots?.desktop && existing.slots?.mobile) {
    return existing;
  }
  return null;
}

function clearDesignCanvasViewSlots(registry: DesignCanvasSlotsRegistry): void {
  registry.generation += 1;
  registry.prefetch = null;
  if (registry.canvasShared) {
    if (registry.canvasShared.loadedHash) deleteCachedChunkText(registry.canvasShared.loadedHash);
    registry.canvasShared.loadedHash = null;
    registry.canvasShared.pending = null;
  }
  for (const variant of ["desktop", "mobile"] as const) {
    const slot = registry.slots[variant];
    if (slot.textHash) deleteCachedChunkText(slot.textHash);
    slot.loaded = null;
    slot.pending = null;
    slot.textHash = null;
  }
}

function ensureSlotsCleanupRegistered(registry: DesignCanvasSlotsRegistry): void {
  const container = getRuntimeSlots();
  if (registry.cleanupRegisteredFor === container) return;
  registry.cleanupRegisteredFor = container;
  registry.unregisterCleanup = registerRuntimeCleanup(DESIGN_CANVAS_CLEANUP_SCOPE, () => {
    registry.cleanupRegisteredFor = null;
    registry.unregisterCleanup = null;
    clearDesignCanvasViewSlots(registry);
  });
}

function getSlotsRegistry(): DesignCanvasSlotsRegistry {
  const existing = peekSlotsRegistry();
  if (existing) {
    ensureSlotsCleanupRegistered(existing);
    return existing;
  }
  const host = globalThis as unknown as Record<string, DesignCanvasSlotsRegistry | undefined>;
  const created: DesignCanvasSlotsRegistry = {
    version: SLOTS_VERSION,
    generation: 0,
    slots: {
      desktop: { loaded: null, pending: null, textHash: null },
      mobile: { loaded: null, pending: null, textHash: null },
    },
  };
  host[SLOTS_KEY] = created;
  ensureSlotsCleanupRegistered(created);
  return created;
}

function getLoadedView(variant: DesignChunkVariant): DesignViewComponent | null {
  const registry = getSlotsRegistry();
  const slot = registry.slots[variant];
  const manifest = manifestFor(variant);
  return slot.loaded
    && slot.textHash === manifest.hash
    && registry.canvasShared?.loadedHash === CANVAS_SHARED_CHUNK.hash
    ? slot.loaded
    : null;
}

/** Clears cached desktop/mobile design-view chunk components and pending promises (called on plugin unload). */
export function disposeDesignCanvasViewSlots(): void {
  const registry = peekSlotsRegistry();
  if (!registry) return;
  const unregister = registry.unregisterCleanup;
  registry.cleanupRegisteredFor = null;
  registry.unregisterCleanup = null;
  unregister?.();
  clearDesignCanvasViewSlots(registry);
}

function mismatch(manifest: ClientChunkManifest): Error {
  return new Error(t("kitLazy.mismatch", { label: manifest.name }));
}

function ensureCanvasSharedLoaded(registry: DesignCanvasSlotsRegistry, callRpc: CallRpc): Promise<void> {
  const sharedSlot = registry.canvasShared ?? (registry.canvasShared = { loadedHash: null, pending: null });
  if (sharedSlot.loadedHash === CANVAS_SHARED_CHUNK.hash) {
    return Promise.resolve();
  }
  if (sharedSlot.pending) return sharedSlot.pending;
  const fail = () => mismatch(CANVAS_SHARED_CHUNK);
  const generation = registry.generation;
  let fetchedHash: string | null = null;
  sharedSlot.pending = fetchChunkText(callRpc, getClientChunk, CANVAS_SHARED_CHUNK, fail)
    .then((fetched) => {
      fetchedHash = fetched.hash;
      if (generation !== registry.generation) {
        deleteCachedChunkText(fetched.hash);
        throw fail();
      }
      const chunk = evalChunkFactory(fetched.code, CANVAS_SHARED_CHUNK, fail, (name) => `Canvas shared chunk dependency unavailable: ${name}`);
      chunk.createSurfaces(undefined, { text: currentTextSource() });
      if (generation === registry.generation) {
        sharedSlot.loadedHash = fetched.hash;
        sharedSlot.pending = null;
      }
    })
    .catch((error) => {
      if (fetchedHash) deleteCachedChunkText(fetchedHash);
      deleteCachedChunkText(CANVAS_SHARED_CHUNK.name);
      if (generation === registry.generation) {
        if (sharedSlot.loadedHash) deleteCachedChunkText(sharedSlot.loadedHash);
        sharedSlot.loadedHash = null;
        sharedSlot.pending = null;
      }
      throw error;
    });
  return sharedSlot.pending;
}

function loadDesignView(variant: DesignChunkVariant, callRpc: CallRpc): Promise<DesignViewComponent> {
  const registry = getSlotsRegistry();
  const slot = registry.slots[variant];
  const manifest = manifestFor(variant);
  if (
    slot.loaded
    && slot.textHash === manifest.hash
    && registry.canvasShared?.loadedHash === CANVAS_SHARED_CHUNK.hash
  ) {
    return Promise.resolve(slot.loaded);
  }
  if (slot.pending) return slot.pending;
  const fail = () => mismatch(manifest);
  const generation = registry.generation;
  let fetchedHash: string | null = null;
  slot.pending = Promise.all([
    ensureCanvasSharedLoaded(registry, callRpc),
    fetchChunkText(callRpc, getClientChunk, manifest, fail),
  ])
    .then(([, fetched]) => {
      fetchedHash = fetched.hash;
      if (generation !== registry.generation) {
        deleteCachedChunkText(fetched.hash);
        throw fail();
      }
      slot.textHash = fetched.hash;
      const chunk = evalChunkFactory(fetched.code, manifest, fail, (name) => `Design chunk dependency unavailable: ${name}`);
      const surfaces = chunk.createSurfaces(undefined, { text: currentTextSource() }) as { DesignCanvasView?: unknown } | null | undefined;
      if (!surfaces || typeof surfaces.DesignCanvasView !== "function") throw fail();
      const loadedView = surfaces.DesignCanvasView as DesignViewComponent;
      if (generation === registry.generation) {
        slot.loaded = loadedView;
        slot.pending = null;
      }
      return loadedView;
    })
    .catch((error) => {
      if (fetchedHash) deleteCachedChunkText(fetchedHash);
      deleteCachedChunkText(manifest.name);
      if (generation === registry.generation) {
        if (slot.textHash) deleteCachedChunkText(slot.textHash);
        slot.textHash = null;
        slot.pending = null;
      }
      throw error;
    });
  return slot.pending;
}

/** Warms the desktop or mobile design-canvas chunk in parallel with dialog metadata fetching. */
export function prefetchDesignCanvasView(compact: boolean | undefined, callRpc: CallRpc): void {
  const variant = designChunkVariant(compact);
  const registry = getSlotsRegistry();
  const slot = registry.slots[variant];
  const manifest = manifestFor(variant);
  if (
    (slot.loaded && slot.textHash === manifest.hash && registry.canvasShared?.loadedHash === CANVAS_SHARED_CHUNK.hash)
    || slot.pending
  ) {
    return;
  }
  void loadDesignView(variant, callRpc).catch(() => undefined);
}

/** Registers the shared prefetch hook on the global slot registry so DesignDialog can warm the canvas chunk. */
export function registerDesignCanvasPrefetch(): void {
  getSlotsRegistry().prefetch = prefetchDesignCanvasView;
}

function LazyDesignCanvasBody(props: DesignCanvasViewProps & { chunkRpc: CallRpc }) {
  const { chunkRpc, ...viewProps } = props;
  const windowWidth = useSafeWindowWidth();
  const variant = designChunkVariant(props.compact, windowWidth);
  const manifest = manifestFor(variant);
  const [state, setState] = useState<{ variant: DesignChunkVariant; Component?: DesignViewComponent; error?: string }>(() => ({
    variant,
    Component: getLoadedView(variant) ?? undefined,
  }));
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const cached = getLoadedView(variant);
    if (cached) {
      setState(prev => (prev.variant === variant && prev.Component === cached ? prev : { variant, Component: cached }));
      return;
    }
    setState(prev => (prev.variant === variant && !prev.Component && !prev.error ? prev : { variant }));
    let live = true;
    loadDesignView(variant, chunkRpc).then(
      (Component) => { if (live) setState({ variant, Component }); },
      (error: unknown) => { if (live) setState({ variant, error: error instanceof Error ? error.message : String(error) }); },
    );
    return () => { live = false; };
  }, [attempt, chunkRpc, variant]);

  const activeComponent = state.variant === variant ? state.Component : getLoadedView(variant) ?? undefined;
  if (activeComponent) return createElement(activeComponent, viewProps);
  const activeError = state.variant === variant ? state.error : undefined;
  const colors = props.theme.colors;
  return (
    <View style={{ flex: 1, backgroundColor: colors.surface0 }}>
      {props.onClose ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "flex-end",
            minHeight: 44,
            paddingHorizontal: space.md,
            borderBottomWidth: hairline,
            borderBottomColor: colors.border,
          }}
        >
          <IconButton
            theme={props.theme}
            icon="X"
            compact
            label={pluginT("spacePanelUi.close")}
            onPress={props.onClose}
          />
        </View>
      ) : null}
      <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 10, padding: 16 }}>
        {activeError ? (
          <>
            <Text style={{ color: colors.foreground, textAlign: "center" }}>{t("kitLazy.failed", { label: manifest.name, error: activeError })}</Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("kitLazy.retry")}
              onPress={() => { setState({ variant }); setAttempt((n) => n + 1); }}
              style={{ minHeight: 44, paddingHorizontal: 14, alignItems: "center", justifyContent: "center" }}
            >
              <Text style={{ color: toneColor(props.theme, "accent", "text") }}>{t("kitLazy.retry")}</Text>
            </Pressable>
          </>
        ) : (
          <>
            <ActivityIndicator color={colors.foregroundMuted} />
            <Text style={{ color: colors.foregroundMuted }}>{t("kitLazy.loading", { label: manifest.name })}</Text>
          </>
        )}
      </View>
    </View>
  );
}

function LazyDesignCanvasHostRpc(props: DesignCanvasViewProps) {
  const callChunk = useRpc(getClientChunk);
  const chunkRpc = useMemo<CallRpc>(
    () => createRpcDispatcher<CallRpc>([[getClientChunk, callChunk]]),
    [callChunk],
  );
  return <LazyDesignCanvasBody {...props} chunkRpc={chunkRpc} />;
}

/** Lazy boundary for the design canvas workspace, routing desktop and mobile clients to separate chunks. */
export function DesignCanvasView(props: DesignCanvasViewProps) {
  if (props.rpc) return <LazyDesignCanvasBody {...props} chunkRpc={props.rpc} />;
  return <LazyDesignCanvasHostRpc {...props} />;
}
