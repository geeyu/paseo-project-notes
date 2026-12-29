import { createElement, useEffect, useMemo, useState, type ComponentType } from "react";
import { ActivityIndicator, Platform, Pressable, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import type { ClientChunkManifest } from "../shared/client-chunk";
import type { DesignLibraryEntryView } from "../shared/report-schema";
import { DESIGN_DESKTOP_CHUNK } from "../shared/generated/design-desktop-chunk-manifest";
import { DESIGN_MOBILE_CHUNK } from "../shared/generated/design-mobile-chunk-manifest";
import { getClientChunk } from "../shared/ui-chunk";
import { addDefaults, t } from "../shared/i18n";
import { kitLazy } from "../shared/locales/kit/zh-CN.json";
import { deleteCachedChunkText, evalChunkFactory, fetchChunkText } from "./chunk-runtime";
import { currentTextSource } from "./i18n-client";
import type { CallRpc } from "./canvas/types";
import { toneColor } from "./kit";
import { createRpcDispatcher } from "./primitives/host-bridge";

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

/** Selects the desktop workbench chunk on wide web layouts and the lightweight mobile viewer chunk elsewhere. */
export function designChunkVariant(compact?: boolean): DesignChunkVariant {
  return Platform.OS !== "web" || compact ? "mobile" : "desktop";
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

const slots: Record<DesignChunkVariant, DesignChunkSlot> = {
  desktop: { loaded: null, pending: null, textHash: null },
  mobile: { loaded: null, pending: null, textHash: null },
};

let slotGeneration = 0;

/** Clears cached desktop/mobile design-view chunk components and pending promises (called on plugin unload). */
export function disposeDesignCanvasViewSlots(): void {
  slotGeneration += 1;
  for (const variant of ["desktop", "mobile"] as const) {
    const slot = slots[variant];
    if (slot.textHash) deleteCachedChunkText(slot.textHash);
    slot.loaded = null;
    slot.pending = null;
    slot.textHash = null;
  }
}

function mismatch(manifest: ClientChunkManifest): Error {
  return new Error(t("kitLazy.mismatch", { label: manifest.name }));
}

function loadDesignView(variant: DesignChunkVariant, callRpc: CallRpc): Promise<DesignViewComponent> {
  const slot = slots[variant];
  if (slot.loaded) return Promise.resolve(slot.loaded);
  if (slot.pending) return slot.pending;
  const manifest = manifestFor(variant);
  const fail = () => mismatch(manifest);
  const generation = slotGeneration;
  slot.pending = fetchChunkText(callRpc, getClientChunk, manifest, fail)
    .then((fetched) => {
      if (generation === slotGeneration) slot.textHash = fetched.hash;
      const chunk = evalChunkFactory(fetched.code, manifest, fail, (name) => `Design chunk dependency unavailable: ${name}`);
      const surfaces = chunk.createSurfaces(undefined, { text: currentTextSource() }) as { DesignCanvasView?: unknown } | null | undefined;
      if (!surfaces || typeof surfaces.DesignCanvasView !== "function") throw fail();
      const loadedView = surfaces.DesignCanvasView as DesignViewComponent;
      if (generation === slotGeneration) slot.loaded = loadedView;
      return loadedView;
    })
    .catch((error) => {
      if (generation === slotGeneration) {
        if (slot.textHash) deleteCachedChunkText(slot.textHash);
        slot.textHash = null;
        slot.pending = null;
      }
      throw error;
    });
  return slot.pending;
}

function LazyDesignCanvasBody(props: DesignCanvasViewProps & { chunkRpc: CallRpc }) {
  const { chunkRpc, ...viewProps } = props;
  const variant = designChunkVariant(props.compact);
  const manifest = manifestFor(variant);
  const [state, setState] = useState<{ variant: DesignChunkVariant; Component?: DesignViewComponent; error?: string }>(() => ({
    variant,
    Component: slots[variant].loaded ?? undefined,
  }));
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const cached = slots[variant].loaded;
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

  const activeComponent = state.variant === variant ? state.Component : slots[variant].loaded ?? undefined;
  if (activeComponent) return createElement(activeComponent, viewProps);
  const activeError = state.variant === variant ? state.error : undefined;
  const colors = props.theme.colors;
  return (
    <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 10, padding: 16 }}>
      {activeError ? (
        <>
          <Text style={{ color: colors.foreground }}>{t("kitLazy.failed", { label: manifest.name, error: activeError })}</Text>
          <Pressable accessibilityRole="button" onPress={() => { setState({ variant }); setAttempt((n) => n + 1); }}>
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
