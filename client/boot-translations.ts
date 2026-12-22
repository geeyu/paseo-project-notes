import * as paseoClient from "@getpaseo/plugin/client";
import type { PluginTranslations } from "@getpaseo/plugin/client";
import { boot as bootEn } from "../shared/locales/en.json";
import { boot as bootZh } from "../shared/locales/zh-CN.json";
import { kitLazy as kitLazyEn, kitText as kitTextEn } from "../shared/locales/kit/en.json";
import { kitLazy as kitLazyZh, kitText as kitTextZh } from "../shared/locales/kit/zh-CN.json";

export const BOOT_RESOURCES = {
  en: { boot: bootEn, kitLazy: kitLazyEn, kitText: kitTextEn },
  "zh-CN": { boot: bootZh, kitLazy: kitLazyZh, kitText: kitTextZh },
} as const;

export type BootResource = (typeof BOOT_RESOURCES)["en"];

/** Safe accessor for optional `@getpaseo/plugin/client` exports when unit tests partially mock the module. */
export function sdkExport<K extends keyof typeof paseoClient>(name: K): (typeof paseoClient)[K] | undefined {
  try {
    return paseoClient[name];
  } catch {
    return undefined;
  }
}

const defineSdkTranslations = sdkExport("defineTranslations");

/** Paseo 0.22 native translations for the lightweight resident stub (boot + lazy-loader copy only). */
export const bootTranslations: PluginTranslations<BootResource> | null =
  typeof defineSdkTranslations === "function"
    ? defineSdkTranslations({ resources: BOOT_RESOURCES })
    : null;
