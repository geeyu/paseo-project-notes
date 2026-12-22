import { useCallback, useEffect, useState } from "react";
import type { PluginTranslations } from "@getpaseo/plugin/client";
import en from "./locales/en.json";
import zhCN from "./locales/zh-CN.json";
import { sdkExport } from "../boot-translations";
import { currentLanguage, onTextChange } from "../../shared/i18n";
import type { Translate } from "./canvas";

export const CANVAS_RESOURCES = {
  en,
  "zh-CN": zhCN,
} as const;

export type CanvasResource = typeof en;

const defineSdkTranslations = sdkExport("defineTranslations");

/** Paseo 0.22 native translations for the design canvas (unifying canvas copy with host i18n). */
export const canvasTranslations: PluginTranslations<CanvasResource> | null =
  typeof defineSdkTranslations === "function"
    ? defineSdkTranslations({ resources: CANVAS_RESOURCES })
    : null;

const MESSAGES_ZH: Record<string, string> = zhCN;
const MESSAGES_EN: Record<string, string> = en;

function fallbackTranslate(key: string, values?: Record<string, string>): string {
  const catalog = currentLanguage().toLowerCase().startsWith("en") ? MESSAGES_EN : MESSAGES_ZH;
  const raw = catalog[key] ?? MESSAGES_ZH[key] ?? key;
  if (!values || !raw.includes("{{")) return raw;
  return raw.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, name: string) => values[name] ?? "");
}

const rawUseTranslation = sdkExport("useTranslation");
const useSdkTranslation =
  typeof rawUseTranslation === "function" && canvasTranslations ? rawUseTranslation : null;

function useCanvasTranslateNative(): Translate {
  let sdkT: ((k: string, opts?: Record<string, string>) => string) | null = null;
  try {
    sdkT = useSdkTranslation!(canvasTranslations!).t as (k: string, opts?: Record<string, string>) => string;
  } catch {
    // Component mounted directly in a unit test outside Paseo's PluginTranslationProvider.
  }
  const [, bump] = useState(0);
  useEffect(() => onTextChange(() => bump((value) => value + 1)), []);
  return useCallback(
    (key: string, values?: Record<string, string>) => {
      if (sdkT && key in MESSAGES_EN) {
        try {
          return sdkT(key, values);
        } catch {
          return fallbackTranslate(key, values);
        }
      }
      return fallbackTranslate(key, values);
    },
    [sdkT],
  );
}

function useCanvasTranslateFallback(): Translate {
  const [, bump] = useState(0);
  useEffect(() => onTextChange(() => bump((value) => value + 1)), []);
  return useCallback((key: string, values?: Record<string, string>) => fallbackTranslate(key, values), []);
}

/**
 * Uses Paseo 0.22 `useTranslation(canvasTranslations)` in the live app, and falls back seamlessly
 * when unit tests mock `@getpaseo/plugin/client` without `useTranslation` or mount outside a provider.
 */
export const useCanvasTranslate: () => Translate = useSdkTranslation
  ? useCanvasTranslateNative
  : useCanvasTranslateFallback;
