import { createElement, useEffect, useId, useState, type ComponentType, type ReactNode } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import type { ClientChunkManifest, createClientChunkRpc } from "../shared/client-chunk";
import { addDefaults, t, translator, type TextSource } from "../shared/i18n";
import { kitLazy } from "../shared/locales/kit/zh-CN.json";
import { t as pluginT } from "../shared/text";
import { deleteCachedChunkText, evalChunkFactory, fetchChunkText } from "./chunk-runtime";
import { useI18n } from "./i18n-client";
import { IconButton, space, toneColor } from "./kit";
import { OverlayPortal, safeAreaComponent, useNativeOverlaySlot } from "./platform/overlay-portal";

addDefaults({ kitLazy });

type Surfaces = Record<string, ComponentType<any>>;
/** What a chunk gets besides the client: the resident stub's text, so the chunk speaks the same language. */
export interface ChunkExtras { text?: TextSource }
interface Options {
  rpc: ReturnType<typeof createClientChunkRpc>;
  manifest: ClientChunkManifest;
  /** The view's name in loading and error messages; a function follows the language. */
  label: string | (() => string);
  fallback?: (id: string, props: any) => ReactNode;
  /** When true (or predicate returns true), mounts chunk load error UI inside OverlayPortal / NativeOverlayBoundary. */
  portalError?: boolean | ((id: string, props: any) => boolean);
  /** The plugin's text (`createClientI18n`). The chunk waits for it, gets it, and its views redraw when it changes. */
  text?: TextSource;
}

function formatChunkError(stage: string, error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const messageLines = new Set(message.split("\n").map(line => line.trim()).filter(Boolean));
  const firstLine = message.split("\n")[0]?.trim() ?? "";
  const stack = error instanceof Error && typeof error.stack === "string"
    ? error.stack
      .split("\n")
      .map(line => line.trim())
      .filter(line => line && !messageLines.has(line) && (!firstLine || !line.includes(firstLine)))
      .slice(0, 4)
      .join("\n")
    : "";
  return stack ? `[${stage}] ${message}\n${stack}` : `[${stage}] ${message}`;
}

export function createChunkLoader(client: PluginClientContext, options: Options) {
  let pending: Promise<Surfaces> | undefined, loaded: Surfaces | undefined, textHash: string | undefined;
  const label = () => (typeof options.label === "function" ? options.label() : options.label);
  const mismatch = () => new Error(t("kitLazy.mismatch", { label: label() }));
  const callRpc: PluginClientContext["rpc"] = (rpc, input) => client.rpc(rpc, input);
  const load = () => {
    if (loaded) return Promise.resolve(loaded);
    if (pending) return pending;
    let stage = "fetch";
    pending = Promise.all([fetchChunkText(callRpc, options.rpc, options.manifest, mismatch), options.text?.ready()]).then(([fetched]) => {
      textHash = fetched.hash;
      stage = "eval";
      const chunk = evalChunkFactory<Surfaces>(fetched.code, options.manifest, mismatch);
      stage = "init";
      const surfaces = chunk.createSurfaces(client, { text: options.text });
      if (!surfaces || typeof surfaces !== "object" || Array.isArray(surfaces) || Object.values(surfaces).some((value) => typeof value !== "function")) throw mismatch();
      loaded = surfaces;
      return loaded;
    }).catch((error: unknown) => {
      if (textHash) deleteCachedChunkText(textHash);
      pending = undefined;
      console.error("[paseo-project-notes] chunk load failed", { chunk: options.manifest.name, stage, error });
      const wrapped = new Error(formatChunkError(stage, error));
      if (error instanceof Error && error.stack) wrapped.stack = error.stack;
      throw wrapped;
    });
    return pending;
  };
  const dispose = () => {
    loaded = undefined;
    pending = undefined;
    textHash = undefined;
  };
  return { load, peek: () => loaded, label, dispose };
}

/** Which text a view was drawn with; a change of Paseo's language redraws lazy views cleanly. */
function useTextVersion(): string {
  const { language } = useI18n();
  const current = translator();
  return `${language}:${current.hash}`;
}

export type LazySurfaceFactory = ((id: string) => ComponentType<any>) & { dispose(): void };

type DismissibleLazyProps = {
  open?: boolean;
  manualOpen?: boolean;
  onClose?: () => void;
  onManualClose?: () => void;
  onOpenChange?: (open: boolean) => void;
  theme?: PluginTheme;
};

function resolveLazyDismiss(props: DismissibleLazyProps | null | undefined): (() => void) | null {
  if (!props) return null;
  if (typeof props.onClose === "function") return () => props.onClose!();
  if (typeof props.onManualClose === "function") return () => props.onManualClose!();
  if (typeof props.onOpenChange === "function") return () => props.onOpenChange!(false);
  return null;
}

function PortaledDialogFallback({
  children,
  onDismiss,
}: {
  children: ReactNode;
  onDismiss?: () => void;
}) {
  const slotId = useId();
  const hostedNatively = useNativeOverlaySlot(`lazy-dialog:${slotId}`, true, "MODAL", children, {
    ...(onDismiss ? { onDismiss } : {}),
  });
  if (hostedNatively) return null;
  return <OverlayPortal layer="MODAL">{children}</OverlayPortal>;
}

/** Safe dismissible loading fallback for lazy dialogs/modals so native users are never trapped while a chunk loads. */
export function LazyDialogLoadingFallback({
  theme,
  label,
  open,
  onClose,
  onOpenChange,
  portal = false,
}: {
  theme?: PluginTheme;
  label?: string;
  open?: boolean;
  onClose?: () => void;
  onOpenChange?: (open: boolean) => void;
  /** When true, mounts the loading sheet in `OverlayPortal` / `NativeOverlayBoundary` so sibling flex layouts never shift. */
  portal?: boolean;
}) {
  if (open === false) return null;
  const SafeContainer = safeAreaComponent();
  const colors = theme?.colors;
  const dismiss = resolveLazyDismiss({ onClose, onOpenChange });
  const closeLabel = pluginT("spacePanelUi.close");
  const body = (
    <SafeContainer style={{ flex: 1, backgroundColor: colors?.surface0 }}>
      {dismiss ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "flex-end",
            minHeight: 44,
            paddingHorizontal: space.md,
          }}
        >
          {theme ? (
            <IconButton theme={theme} icon="X" compact label={closeLabel} onPress={dismiss} />
          ) : (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={closeLabel}
              onPress={dismiss}
              style={{ minWidth: 44, minHeight: 44, alignItems: "center", justifyContent: "center" }}
            >
              <Text style={{ color: colors?.foregroundMuted }}>{closeLabel}</Text>
            </Pressable>
          )}
        </View>
      ) : null}
      <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 10, padding: 16 }}>
        <ActivityIndicator color={colors?.foregroundMuted} />
        {label ? <Text style={{ color: colors?.foregroundMuted }}>{t("kitLazy.loading", { label })}</Text> : null}
      </View>
    </SafeContainer>
  );
  if (portal) {
    return <PortaledDialogFallback onDismiss={dismiss ?? undefined}>{body}</PortaledDialogFallback>;
  }
  return body;
}

/** Ordinary function components: screens, panels and timeline renderers all accept these without Suspense. */
export function lazySurfaces(client: PluginClientContext, options: Options): LazySurfaceFactory {
  const loader = createChunkLoader(client, options);
  const surface = (id: string) => function LazySurface(props: any) {
    const [state, setState] = useState<{ Component?: ComponentType<any>; error?: string }>(() => ({ Component: loader.peek()?.[id] }));
    const [attempt, setAttempt] = useState(0);
    useTextVersion();
    useEffect(() => {
      if (state.Component) return;
      let live = true;
      loader.load().then((ready) => {
        if (live) setState(ready[id] ? { Component: ready[id] } : { error: t("kitLazy.versionMismatch") });
      }, (error: unknown) => { if (live) setState({ error: error instanceof Error ? error.message : String(error) }); });
      return () => { live = false; };
    }, [attempt]);
    if (state.Component) return createElement(state.Component, props);
    const dismissibleProps = props as DismissibleLazyProps | undefined;
    const dismiss = resolveLazyDismiss(dismissibleProps);
    const colors = dismissibleProps?.theme?.colors ?? ({} as Partial<PluginTheme["colors"]>);
    if (state.error) {
      if (dismissibleProps?.open === false) return null;
      // Silent background / header-icon surfaces (fallback explicitly returns null) never inject error panes into parent layouts.
      if (options.fallback && options.fallback(id, props) === null) return null;
      const SafeContainer = safeAreaComponent();
      const closeLabel = pluginT("spacePanelUi.close");
      const errorBody = (
        <SafeContainer style={{ flex: 1, backgroundColor: colors.surface0 }}>
          <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 12, padding: 16 }}>
            <Text selectable style={{ color: colors.foreground, textAlign: "center" }}>
              {t("kitLazy.failed", { label: loader.label(), error: state.error })}
            </Text>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("kitLazy.retry")}
                onPress={() => { setState({}); setAttempt((value) => value + 1); }}
                style={{ minHeight: 44, paddingHorizontal: 14, alignItems: "center", justifyContent: "center" }}
              >
                <Text style={{ color: dismissibleProps?.theme ? toneColor(dismissibleProps.theme, "accent", "text") : colors.accent }}>
                  {t("kitLazy.retry")}
                </Text>
              </Pressable>
              {dismiss ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={closeLabel}
                  onPress={dismiss}
                  style={{ minHeight: 44, paddingHorizontal: 14, alignItems: "center", justifyContent: "center" }}
                >
                  <Text style={{ color: colors.foregroundMuted ?? colors.foreground }}>{closeLabel}</Text>
                </Pressable>
              ) : null}
            </View>
          </View>
        </SafeContainer>
      );
      const shouldPortalError = typeof options.portalError === "function"
        ? options.portalError(id, props)
        : Boolean(options.portalError);
      if (shouldPortalError) {
        return <PortaledDialogFallback onDismiss={dismiss ?? undefined}>{errorBody}</PortaledDialogFallback>;
      }
      return errorBody;
    }
    if (options.fallback) {
      const custom = options.fallback(id, props);
      if (custom === null) return null;
      if (custom !== undefined) return <>{custom}</>;
    }
    if (dismiss) {
      return (
        <LazyDialogLoadingFallback
          theme={dismissibleProps?.theme}
          label={loader.label()}
          open={dismissibleProps?.open}
          onClose={dismissibleProps?.onClose}
          onOpenChange={dismissibleProps?.onOpenChange}
        />
      );
    }
    return (
      <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 10, padding: 16 }}>
        <ActivityIndicator color={colors.foregroundMuted} />
        <Text style={{ color: colors.foregroundMuted }}>{t("kitLazy.loading", { label: loader.label() })}</Text>
      </View>
    );
  };
  return Object.assign(surface, { dispose: loader.dispose });
}
