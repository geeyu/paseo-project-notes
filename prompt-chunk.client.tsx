import * as paseoClient from "@getpaseo/plugin/client";
import type { PluginClientContext, PluginI18n, PluginTranslations } from "@getpaseo/plugin/client";
import type { ChunkExtras } from "./client/lazy-chunk";
import { PromptScreen, PromptPopover } from "./client/composer";
import {
  boot as bootEn,
  composer as composerEn,
  deferred as deferredEn,
  schema as schemaEn,
} from "./shared/locales/en.json";
import {
  boot as bootZh,
  composer as composerZh,
  deferred as deferredZh,
  schema as schemaZh,
} from "./shared/locales/zh-CN.json";
import {
  kitDeferred as kitDeferredEn,
  kitSend as kitSendEn,
  kitText as kitTextEn,
  kitTime as kitTimeEn,
  kitUi as kitUiEn,
} from "./shared/locales/kit/en.json";
import {
  kitDeferred as kitDeferredZh,
  kitSend as kitSendZh,
  kitText as kitTextZh,
  kitTime as kitTimeZh,
  kitUi as kitUiZh,
} from "./shared/locales/kit/zh-CN.json";
import {
  bindTranslator,
  createTranslator,
  FALLBACK_LANGUAGE,
  lookup,
  normalizeLanguage,
  SOURCE_LANGUAGE,
  type Catalog,
  type Params,
  type TextSource,
  type Translator,
} from "./shared/i18n";

const PROMPT_RESOURCES = {
  en: {
    boot: bootEn,
    composer: composerEn,
    deferred: deferredEn,
    schema: schemaEn,
    kitDeferred: kitDeferredEn,
    kitSend: kitSendEn,
    kitText: kitTextEn,
    kitTime: kitTimeEn,
    kitUi: kitUiEn,
  },
  "zh-CN": {
    boot: bootZh,
    composer: composerZh,
    deferred: deferredZh,
    schema: schemaZh,
    kitDeferred: kitDeferredZh,
    kitSend: kitSendZh,
    kitText: kitTextZh,
    kitTime: kitTimeZh,
    kitUi: kitUiZh,
  },
} as const;

type PromptResource = (typeof PROMPT_RESOURCES)["en"];

function resolveDefineTranslations() {
  try {
    return paseoClient.defineTranslations;
  } catch {
    return undefined;
  }
}

const defineSdkTranslations = resolveDefineTranslations();
const promptTranslations: PluginTranslations<PromptResource> | null =
  typeof defineSdkTranslations === "function"
    ? defineSdkTranslations({ resources: PROMPT_RESOURCES })
    : null;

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

function createPromptSdkTranslator(paseoI18n: PluginI18n, messages: PluginTranslations<PromptResource>): Translator {
  const enCatalog = PROMPT_RESOURCES.en as unknown as Catalog;
  const language = normalizeLanguage(paseoI18n.locale) || SOURCE_LANGUAGE;
  return {
    language,
    hash: `sdk:${language}`,
    t(id, params) {
      if (lookup(enCatalog, id) === undefined) return id;
      try {
        return (paseoI18n.t as (m: unknown, k: string, opts?: Record<string, string | number>) => string)(
          messages,
          id,
          sanitizeParams(params),
        );
      } catch {
        return id;
      }
    },
  };
}

let stopFollowingPromptText: (() => void) | null = null;

function followPromptText(paseoI18n: PluginI18n | undefined, source: TextSource | undefined): () => void {
  stopFollowingPromptText?.();
  stopFollowingPromptText = null;
  const apply = () => {
    const locale = paseoI18n?.locale || source?.translator().language || SOURCE_LANGUAGE;
    if (paseoI18n && promptTranslations) {
      bindTranslator(createPromptSdkTranslator(paseoI18n, promptTranslations));
      return;
    }
    const isEn = locale.toLowerCase().startsWith("en");
    const layers: Catalog[] = isEn
      ? [PROMPT_RESOURCES.en as unknown as Catalog]
      : [PROMPT_RESOURCES["zh-CN"] as unknown as Catalog, PROMPT_RESOURCES.en as unknown as Catalog];
    bindTranslator(createTranslator(isEn ? FALLBACK_LANGUAGE : SOURCE_LANGUAGE, layers));
  };
  apply();
  const unsubscribe = source?.subscribe(apply);
  const stop = () => {
    if (stopFollowingPromptText === stop) stopFollowingPromptText = null;
    unsubscribe?.();
  };
  stopFollowingPromptText = stop;
  return stop;
}

// Paseo freezes exports before running the module body; keep the default hoisted.
export default function chunk() { return { api: 1, createSurfaces }; }

function createSurfaces(client: PluginClientContext, extras?: ChunkExtras) {
  followPromptText(client.i18n, extras?.text);
  return { prompts: PromptScreen, "prompt-popover": PromptPopover };
}
