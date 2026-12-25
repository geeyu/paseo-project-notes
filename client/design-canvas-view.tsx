import { createElement, useEffect, useMemo, useState, type ComponentType } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import type { DesignLibraryEntryView } from "../shared/report";
import { DESIGN_CHUNK } from "../shared/generated/design-chunk-manifest";
import { getClientChunk } from "../shared/ui-chunk";
import { addDefaults, t } from "../shared/i18n";
import { kitLazy } from "../shared/locales/kit/zh-CN.json";
import { deleteCachedChunkText, evalChunkFactory, fetchChunkText } from "./chunk-runtime";
import { currentTextSource } from "./i18n-client";
import type { CallRpc } from "./canvas/types";
import { toneColor } from "./kit";

addDefaults({ kitLazy });

export interface DesignCanvasViewProps {
  theme: PluginTheme;
  entry: DesignLibraryEntryView;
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

type DesignViewComponent = ComponentType<DesignCanvasViewProps>;
let loadedView: DesignViewComponent | null = null;
let pendingView: Promise<DesignViewComponent> | null = null;
let textHash: string | null = null;

function mismatch(): Error {
  return new Error(t("kitLazy.mismatch", { label: DESIGN_CHUNK.name }));
}

function loadDesignView(callRpc: CallRpc): Promise<DesignViewComponent> {
  if (loadedView) return Promise.resolve(loadedView);
  if (pendingView) return pendingView;
  pendingView = fetchChunkText(callRpc, getClientChunk, DESIGN_CHUNK, mismatch)
    .then((fetched) => {
      textHash = fetched.hash;
      const chunk = evalChunkFactory(fetched.code, DESIGN_CHUNK, mismatch, (name) => `Design chunk dependency unavailable: ${name}`);
      const surfaces = chunk.createSurfaces(undefined, { text: currentTextSource() }) as { DesignCanvasView?: unknown } | null | undefined;
      if (!surfaces || typeof surfaces.DesignCanvasView !== "function") throw mismatch();
      loadedView = surfaces.DesignCanvasView as DesignViewComponent;
      return loadedView;
    })
    .catch((error) => {
      if (textHash) deleteCachedChunkText(textHash);
      pendingView = null;
      throw error;
    });
  return pendingView;
}

function LazyDesignCanvasBody(props: DesignCanvasViewProps & { chunkRpc: CallRpc }) {
  const { chunkRpc, ...viewProps } = props;
  const [state, setState] = useState<{ Component?: DesignViewComponent; error?: string }>(() => ({ Component: loadedView ?? undefined }));
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (state.Component) return;
    let live = true;
    loadDesignView(chunkRpc).then(
      (Component) => { if (live) setState({ Component }); },
      (error: unknown) => { if (live) setState({ error: error instanceof Error ? error.message : String(error) }); },
    );
    return () => { live = false; };
  }, [attempt, chunkRpc, state.Component]);

  if (state.Component) return createElement(state.Component, viewProps);
  const colors = props.theme.colors;
  return (
    <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 10, padding: 16 }}>
      {state.error ? (
        <>
          <Text style={{ color: colors.foreground }}>{t("kitLazy.failed", { label: DESIGN_CHUNK.name, error: state.error })}</Text>
          <Pressable accessibilityRole="button" onPress={() => { setState({}); setAttempt((n) => n + 1); }}>
            <Text style={{ color: toneColor(props.theme, "accent", "text") }}>{t("kitLazy.retry")}</Text>
          </Pressable>
        </>
      ) : (
        <>
          <ActivityIndicator color={colors.foregroundMuted} />
          <Text style={{ color: colors.foregroundMuted }}>{t("kitLazy.loading", { label: DESIGN_CHUNK.name })}</Text>
        </>
      )}
    </View>
  );
}

function LazyDesignCanvasHostRpc(props: DesignCanvasViewProps) {
  const callChunk = useRpc(getClientChunk);
  const chunkRpc = useMemo<CallRpc>(
    () => ((_contract: unknown, input: unknown) => callChunk(input as never)) as CallRpc,
    [callChunk],
  );
  return <LazyDesignCanvasBody {...props} chunkRpc={chunkRpc} />;
}

/** Lazy boundary for the design canvas workspace, keeping heavy desktop/mobile canvas code out of `ui-chunk`. */
export function DesignCanvasView(props: DesignCanvasViewProps) {
  if (props.rpc) return <LazyDesignCanvasBody {...props} chunkRpc={props.rpc} />;
  return <LazyDesignCanvasHostRpc {...props} />;
}
