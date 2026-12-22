import { createInstance, type i18n as I18nInstance, type Resource } from "i18next";
import zh from "../shared/locales/zh-CN.json";
import en from "../shared/locales/en.json";
import kitZh from "../shared/locales/kit/zh-CN.json";
import kitEn from "../shared/locales/kit/en.json";
import {
  FALLBACK_LANGUAGE,
  mergeCatalogs,
  registerTranslatorEngine,
  type Catalog,
  type Params,
  type Translator,
} from "../shared/i18n";

export const BUILTIN_CATALOGS: {
  readonly "zh-CN": readonly Catalog[];
  readonly en: readonly Catalog[];
  readonly [language: string]: readonly Catalog[] | undefined;
} = {
  "zh-CN": [zh, kitZh],
  en: [en, kitEn],
};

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

/** Creates an `i18next`-backed translator with genuine CLDR pluralization and multi-language fallback. */
export function createI18nextTranslator(
  language: string,
  layers: readonly Catalog[],
  options: { hash?: string; missing?: "id" | "empty"; fallbackLayers?: readonly Catalog[] } = {},
): Translator {
  const resources: Resource = {
    [language]: { translation: mergeCatalogs(layers) },
  };
  const fallbackLng: string[] = [];
  if (options.fallbackLayers?.length) {
    const fbCode = language === FALLBACK_LANGUAGE ? "x-fallback" : FALLBACK_LANGUAGE;
    resources[fbCode] = { translation: mergeCatalogs(options.fallbackLayers) };
    fallbackLng.push(fbCode);
  }
  const engine: I18nInstance = createInstance();
  void engine.init({
    initAsync: false,
    lng: language,
    fallbackLng: fallbackLng.length ? fallbackLng : false,
    resources,
    interpolation: { escapeValue: false },
    returnNull: false,
    returnEmptyString: false,
    returnObjects: false,
  });
  const showId = options.missing !== "empty";
  return {
    language,
    hash: options.hash ?? "",
    t(id, params) {
      const opts = sanitizeParams(params) ?? {};
      if (!engine.exists(id, opts)) return showId ? id : "";
      return String(engine.t(id, opts));
    },
  };
}

// Register i18next as the active engine for Node server, CLI, and tests.
registerTranslatorEngine(createI18nextTranslator);
