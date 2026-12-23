import type { PluginI18n, PluginTranslations } from "@getpaseo/plugin/client";
import enRaw from "../shared/locales/en.json";
import zhRaw from "../shared/locales/zh-CN.json";
import kitEnRaw from "../shared/locales/kit/en.json";
import kitZhRaw from "../shared/locales/kit/zh-CN.json";
import { sdkExport } from "./boot-translations";
import { createSdkTranslator } from "./i18n-client";
import { bindTranslator, createTranslator, type Catalog, type TextSource } from "../shared/i18n";

const { $meta: _e, ...en } = enRaw;
const { $meta: _z, ...zh } = zhRaw;
const { $meta: _ke, ...kitEn } = kitEnRaw;
const { $meta: _kz, ...kitZh } = kitZhRaw;

export const FULL_RESOURCES = {
  en: { ...en, ...kitEn },
  "zh-CN": { ...zh, ...kitZh },
} as const;

export type FullResource = (typeof FULL_RESOURCES)["en"];

const defineSdkTranslations = sdkExport("defineTranslations");

/** Paseo 0.22 native translations for lazy-loaded views (never imported by the resident stub). */
export const fullTranslations: PluginTranslations<FullResource> | null =
  typeof defineSdkTranslations === "function"
    ? defineSdkTranslations({ resources: FULL_RESOURCES })
    : null;

let stopFollowingFullText: (() => void) | null = null;

/**
 * Binds the full catalog inside a lazy chunk directly to Paseo's native `client.i18n` (zero RPC round-trips),
 * staying synchronized whenever the resident stub's language changes without stacking subscriptions across reloads.
 */
export function followFullText(paseoI18n: PluginI18n | undefined, source: TextSource | undefined): () => void {
  stopFollowingFullText?.();
  stopFollowingFullText = null;
  const apply = () => {
    const locale = paseoI18n?.locale || source?.translator().language || "zh-CN";
    if (paseoI18n && fullTranslations) {
      bindTranslator(createSdkTranslator(paseoI18n, fullTranslations, FULL_RESOURCES));
      return;
    }
    const isEn = locale.toLowerCase().startsWith("en");
    const layers: Catalog[] = isEn
      ? [FULL_RESOURCES.en as unknown as Catalog]
      : [FULL_RESOURCES["zh-CN"] as unknown as Catalog, FULL_RESOURCES.en as unknown as Catalog];
    bindTranslator(createTranslator(isEn ? "en" : "zh-CN", layers));
  };
  apply();
  const unsubscribe = source?.subscribe(apply);
  const stop = () => {
    if (stopFollowingFullText === stop) stopFollowingFullText = null;
    unsubscribe?.();
  };
  stopFollowingFullText = stop;
  return stop;
}
