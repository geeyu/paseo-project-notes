import { createElement, useEffect, useState, type ComponentType, type ReactNode } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import type { ClientChunkManifest, createClientChunkRpc } from "../shared/client-chunk";
import { addDefaults, t, translator, type TextSource } from "../shared/i18n";
import { kitLazy } from "../shared/locales/kit/zh-CN.json";
import { deleteCachedChunkText, evalChunkFactory, fetchChunkText } from "./chunk-runtime";
import { useI18n } from "./i18n-client";
import { toneColor } from "./kit";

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

/** Ordinary function components: screens, panels and timeline renderers all accept these without Suspense. */
export function lazySurfaces(client: PluginClientContext, options: Options): LazySurfaceFactory {
  const loader = createChunkLoader(client, options);
  const surface = (id: string) => function LazySurface(props: any) {
    const [state, setState] = useState<{ Component?: ComponentType<any>; error?: string }>(() => ({ Component: loader.peek()?.[id] }));
    const [attempt, setAttempt] = useState(0);
    const version = useTextVersion();
    useEffect(() => {
      if (state.Component) return;
      let live = true;
      loader.load().then((ready) => {
        if (live) setState(ready[id] ? { Component: ready[id] } : { error: t("kitLazy.versionMismatch") });
      }, (error: unknown) => { if (live) setState({ error: error instanceof Error ? error.message : String(error) }); });
      return () => { live = false; };
    }, [attempt]);
    if (state.Component) return createElement(state.Component, { ...props, key: version });
    const colors = props.theme?.colors ?? {};
    return <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 10, padding: 16 }}>
      {state.error ? <><Text selectable style={{ color: colors.foreground }}>{t("kitLazy.failed", { label: loader.label(), error: state.error })}</Text>
        <Pressable accessibilityRole="button" onPress={() => { setState({}); setAttempt((value) => value + 1); }}><Text style={{ color: props.theme ? toneColor(props.theme, "accent", "text") : colors.accent }}>{t("kitLazy.retry")}</Text></Pressable></>
        : options.fallback ? options.fallback(id, props) : <><ActivityIndicator color={colors.foregroundMuted} /><Text style={{ color: colors.foregroundMuted }}>{t("kitLazy.loading", { label: loader.label() })}</Text></>}
    </View>;
  };
  return Object.assign(surface, { dispose: loader.dispose });
}
