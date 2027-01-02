import { constants, existsSync } from "node:fs";
import { open, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  bindTranslator,
  checkCatalog,
  FALLBACK_LANGUAGE,
  mergeCatalogs,
  normalizeLanguage,
  resolveLanguage,
  SOURCE_LANGUAGE,
  type Catalog,
} from "../shared/i18n";
import { BUILTIN_CATALOGS, createI18nextTranslator } from "./locales";
import { paseoHome, PLUGIN_ID } from "./store";
import { getMetaJson, openUnifiedDb, unifiedDbPath } from "./unified-db";

export { paseoHome };

/**
 * Server & standalone CLI language resolution backed by `i18next`.
 *
 * Reads optional persisted preference from SQLite `schema_meta('i18n_state')`, environment variables
 * (`PASEO_LANG`/`LC_ALL`/`LANG`), and optional user overrides under `$PASEO_HOME/plugin-data/<pluginId>/locales/<code>.json`,
 * delegating CLDR pluralization, BCP-47 fallback, and `{{name}}` interpolation to `i18next`.
 */
export interface LocaleOptions {
  pluginId: string;
  builtins?: Readonly<Record<string, readonly Catalog[] | undefined>>;
  home?: string;
}

export interface LocaleService {
  language(): string;
  folder: string;
  ready: Promise<void>;
  dispose(): void;
}

const LOCALE_FILE = /^([A-Za-z]{2,3}(?:-[A-Za-z0-9]{1,8}){0,3})\.json$/;
const MAX_FILES = 40;
const MAX_BYTES = 2 * 1024 * 1024;
const I18N_STATE_META_KEY = "i18n_state";

/** Reads a bounded regular JSON file without following symlinks. */
async function readBoundedJson(file: string, maxBytes: number): Promise<unknown> {
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > maxBytes) return null;
    const buffer = Buffer.alloc(maxBytes + 1);
    let total = 0;
    while (total < buffer.length) {
      const { bytesRead } = await handle.read(buffer, total, buffer.length - total, null);
      if (!bytesRead) break;
      total += bytesRead;
    }
    return total > maxBytes ? null : JSON.parse(buffer.toString("utf8", 0, total));
  } finally {
    await handle.close();
  }
}

/** Reads optional `i18n_state` from SQLite `schema_meta` in strict read-only mode (zero write/DDL side-effects). */
function readPersistedI18nState(
  base: string,
  env: Record<string, string | undefined>,
): { setting?: unknown; device?: unknown } | null {
  if (!existsSync(unifiedDbPath(base, env))) return null;
  let db: ReturnType<typeof openUnifiedDb> | null = null;
  try {
    db = openUnifiedDb(base, env, { readOnly: true });
    const raw = getMetaJson<unknown>(db, I18N_STATE_META_KEY);
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      return raw as { setting?: unknown; device?: unknown };
    }
    return null;
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      /* ignore close errors */
    }
  }
}

function envLanguage(env: Record<string, string | undefined>): string {
  return normalizeLanguage(env.PASEO_LANG || env.LC_ALL || env.LC_MESSAGES || env.LANG || "");
}

const DEFAULT_PLUGIN_ID = PLUGIN_ID;

/** Loads and binds the active server/CLI language via `i18next`, with English fallback for missing keys/plurals. */
export async function loadLocaleFromDisk(options: {
  pluginId?: string;
  builtins?: Readonly<Record<string, readonly Catalog[] | undefined>>;
  home?: string;
  env?: Record<string, string | undefined>;
  defaultSetting?: string;
} = {}): Promise<string> {
  const pluginId = options.pluginId ?? DEFAULT_PLUGIN_ID;
  const builtins = options.builtins ?? BUILTIN_CATALOGS;
  const english = builtins[FALLBACK_LANGUAGE] ?? [];
  const chinese = builtins[SOURCE_LANGUAGE] ?? [];
  const env = options.env ?? process.env;
  const base = join(options.home ?? paseoHome(env), "plugin-data", pluginId);
  const folder = join(base, "locales");

  const saved = readPersistedI18nState(base, env) ?? {};
  const setting = typeof saved.setting === "string" && saved.setting.length <= 40 ? saved.setting : options.defaultSetting;
  const device = normalizeLanguage(saved.device) || envLanguage(env);

  const files = (await readdir(folder).catch(() => [])).filter((name) => LOCALE_FILE.test(name)).sort().slice(0, MAX_FILES);
  const customs = new Map<string, Catalog>();
  if (files.length > 0) {
    const reference: Catalog = mergeCatalogs([...english, ...chinese]);
    for (const file of files) {
      const code = normalizeLanguage(LOCALE_FILE.exec(file)![1]);
      if (!code || customs.has(code)) continue;
      const raw = await readBoundedJson(join(folder, file), MAX_BYTES).catch(() => null);
      const checked = checkCatalog(raw, reference);
      if (checked.translated > 0) customs.set(code, checked.catalog);
    }
  }

  const available = [...new Set([...Object.keys(builtins), ...customs.keys()])];
  const language = resolveLanguage(setting, device || undefined, available);
  const custom = customs.get(language);
  const primaryLayers: Catalog[] = [
    ...(custom ? [custom] : []),
    ...(builtins[language] ?? []),
  ];
  const fallbackLayers: readonly Catalog[] = language === FALLBACK_LANGUAGE ? chinese : [...english, ...chinese];
  bindTranslator(createI18nextTranslator(language, primaryLayers, { fallbackLayers }));
  return language;
}

export function createLocaleService(_server: PluginServerContext, options: LocaleOptions): LocaleService {
  const builtins = options.builtins ?? BUILTIN_CATALOGS;
  const home = options.home ?? paseoHome();
  const base = join(home, "plugin-data", options.pluginId);
  const folder = join(base, "locales");
  const english = builtins[FALLBACK_LANGUAGE] ?? [];
  const chinese = builtins[SOURCE_LANGUAGE] ?? [];

  const saved = readPersistedI18nState(base, process.env) ?? {};
  const setting = typeof saved.setting === "string" && saved.setting.length <= 40 ? saved.setting : SOURCE_LANGUAGE;
  const device = normalizeLanguage(saved.device) || envLanguage(process.env);
  let active = resolveLanguage(setting, device || undefined, Object.keys(builtins));

  const fallbackLayers: readonly Catalog[] = active === FALLBACK_LANGUAGE ? chinese : [...english, ...chinese];
  bindTranslator(createI18nextTranslator(active, builtins[active] ?? [], { fallbackLayers }));

  let disposed = false;
  // Skip redundant second i18next initialization & 180KB catalog merge when no custom locales/*.json overrides exist.
  const ready = readdir(folder)
    .then(
      names => names.some(name => LOCALE_FILE.test(name)),
      () => false,
    )
    .then(hasCustomOverrides => {
      if (disposed || !hasCustomOverrides) return;
      return loadLocaleFromDisk({ pluginId: options.pluginId, builtins, home, defaultSetting: SOURCE_LANGUAGE })
        .then(resolved => { if (!disposed) active = resolved; });
    })
    .catch(() => undefined);

  return {
    language: () => active,
    folder,
    ready,
    dispose() { disposed = true; },
  };
}
