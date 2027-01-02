import { useEffect, useSyncExternalStore } from "react";
import type { PluginClientContext, PluginI18n, PluginTranslations } from "@getpaseo/plugin/client";
import { bootTranslations, BOOT_RESOURCES } from "./boot-translations";
import {
  bindTranslator,
  clearTextSource,
  clearTranslatorLayers,
  createTranslator,
  FALLBACK_LANGUAGE,
  lookup,
  normalizeLanguage,
  onTextChange,
  readyText,
  refreshText,
  setTextSource,
  SHARED_CORE_TEXT_SOURCE,
  SOURCE_LANGUAGE,
  t,
  translator,
  type Catalog,
  type Params,
  type TextSource,
  type Translator,
} from "../shared/i18n";

/**
 * Client i18n powered natively by Paseo 0.22 `client.i18n` + `defineTranslations` / `useTranslation`.
 * Zero `i18n.catalog` RPC round-trips, zero `localStorage` caches, zero manual event polling.
 */
export interface ClientI18n extends TextSource {
  isReady(): boolean;
  refresh(): Promise<void>;
  localized(register: () => Cleanup | readonly Cleanup[]): Cleanup;
  dispose(): void;
}
type Cleanup = () => void;

const asCleanup = (value: Cleanup | readonly Cleanup[]): Cleanup =>
  typeof value === "function" ? value : () => { for (const cleanup of value) cleanup(); };

function sanitizeParams(params: Params | undefined): Record<string, string | number> | undefined {
  if (!params) return undefined;
  const out: Record<string, string | number> = {};
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) out[key] = "";
    else if (typeof value === "number") out[key] = value;
    else out[key] = String(value);
  }
  return out;
}

/** Wraps Paseo's host `PluginI18n` + a `defineTranslations` bundle into our shared `Translator` interface. */
export function createSdkTranslator(
  paseoI18n: PluginI18n,
  messages: PluginTranslations<any>,
  resources: { readonly en: Record<string, unknown>; readonly "zh-CN": Record<string, unknown> },
): Translator {
  const enCatalog = resources.en as unknown as Catalog;
  const language = normalizeLanguage(paseoI18n.locale) || SOURCE_LANGUAGE;
  return {
    language,
    hash: `sdk:${language}`,
    has(id) {
      return lookup(enCatalog, id) !== undefined;
    },
    t(id, params) {
      if (lookup(enCatalog, id) === undefined) return id;
      const clean = sanitizeParams(params);
      try {
        return (paseoI18n.t as (m: unknown, k: string, opts?: Record<string, string | number>) => string)(
          messages,
          id,
          clean,
        );
      } catch {
        return id;
      }
    },
  };
}

let activeLocaleSync: ((locale: string) => void) | null = null;
let activeClientTextSource: ClientI18n | null = null;

/** Exposes the active TextSource so nested lazy chunks (e.g. design-chunk) stay synchronized on language switches. */
export function currentTextSource(): TextSource {
  return {
    [SHARED_CORE_TEXT_SOURCE]: true,
    ready: () => activeClientTextSource?.ready() ?? readyText(),
    translator,
    subscribe: listener => (activeClientTextSource ? activeClientTextSource.subscribe(listener) : onTextChange(listener)),
    refresh: () => activeClientTextSource?.refresh() ?? refreshText(),
    locale: () => activeClientTextSource?.locale?.() ?? translator().language,
  } as TextSource;
}

/** Initializes client i18n directly from Paseo 0.22 `client.i18n` + `bootTranslations`. */
export function createClientI18n(
  client: PluginClientContext,
  _options?: { pluginId?: string; boot?: Record<string, Catalog>; load?: "eager" | "lazy" },
): ClientI18n {
  const paseoI18n = client.i18n;
  const listeners = new Set<() => void>();
  let disposed = false;

  const buildForLocale = (localeHint?: string): Translator => {
    if (paseoI18n && bootTranslations) {
      return createSdkTranslator(paseoI18n, bootTranslations, BOOT_RESOURCES);
    }
    const lang = normalizeLanguage(localeHint || paseoI18n?.locale || "") || SOURCE_LANGUAGE;
    const isEn = lang.toLowerCase().startsWith("en");
    const layers: Catalog[] = isEn
      ? [BOOT_RESOURCES.en as unknown as Catalog]
      : [BOOT_RESOURCES["zh-CN"] as unknown as Catalog, BOOT_RESOURCES.en as unknown as Catalog];
    return createTranslator(isEn ? FALLBACK_LANGUAGE : SOURCE_LANGUAGE, layers, { missing: "empty" });
  };

  let current: Translator = buildForLocale();
  bindTranslator(current);

  const notify = () => {
    for (const listener of Array.from(listeners)) {
      try { listener(); } catch { /* isolate broken subscribers */ }
    }
  };

  const syncLocale = (nextLocale: string) => {
    if (disposed) return;
    const normalized = normalizeLanguage(nextLocale) || SOURCE_LANGUAGE;
    if (normalized === current.language) return;
    current = buildForLocale(normalized);
    bindTranslator(current);
    notify();
  };
  activeLocaleSync = syncLocale;

  let stopSdkLocale: (() => void) | null = null;
  const runtimeI18n = paseoI18n as (PluginI18n & { subscribe?: (listener: () => void) => () => void }) | undefined;
  if (typeof runtimeI18n?.subscribe === "function") {
    try {
      stopSdkLocale = runtimeI18n.subscribe(() => {
        if (runtimeI18n.locale) syncLocale(runtimeI18n.locale);
      });
    } catch {
      stopSdkLocale = null;
    }
  }

  const store: ClientI18n = {
    [SHARED_CORE_TEXT_SOURCE]: true,
    ready: () => Promise.resolve(),
    isReady: () => true,
    translator: () => current,
    locale: () => paseoI18n?.locale || current.language,
    refresh: () => {
      if (paseoI18n?.locale) syncLocale(paseoI18n.locale);
      return Promise.resolve();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    localized(register) {
      let cleanup = asCleanup(register());
      let shown = current.language;
      const redo = () => {
        if (current.language === shown) return;
        shown = current.language;
        cleanup();
        cleanup = asCleanup(register());
      };
      listeners.add(redo);
      return () => {
        listeners.delete(redo);
        cleanup();
      };
    },
    dispose() {
      disposed = true;
      stopSdkLocale?.();
      stopSdkLocale = null;
      if (activeLocaleSync === syncLocale) activeLocaleSync = null;
      if (activeClientTextSource === store) activeClientTextSource = null;
      listeners.clear();
      clearTranslatorLayers();
      clearTextSource(store);
    },
  } as ClientI18n;
  activeClientTextSource = store;
  setTextSource(store);
  return store;
}

function getTranslatorSnapshot(): string {
  const current = translator();
  return `${current.language}:${current.hash}`;
}

/** Subscribes to live translator / host locale updates without calling React hooks inside `try/catch`. */
export function useI18n(options?: { full?: boolean }): { t: typeof t; language: string } {
  useSyncExternalStore(onTextChange, getTranslatorSnapshot, getTranslatorSnapshot);
  const full = options?.full === true;
  useEffect(() => {
    if (full) void readyText();
  }, [full]);
  useEffect(() => {
    const liveLocale = activeClientTextSource?.locale?.();
    if (liveLocale) activeLocaleSync?.(liveLocale);
  }, []);
  return { t, language: translator().language };
}
