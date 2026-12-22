import { constants, existsSync, readFileSync } from "node:fs";
import { open, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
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

/**
 * Server & standalone CLI language resolution backed by `i18next`.
 *
 * Reads optional persisted preference (`i18n-state.json`), environment variables (`PASEO_LANG`/`LC_ALL`/`LANG`),
 * and optional user overrides under `$PASEO_HOME/plugin-data/<pluginId>/locales/<code>.json`, delegating
 * CLDR pluralization, BCP-47 fallback, and `{{name}}` interpolation to `i18next`.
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

export function paseoHome(env: Record<string, string | undefined> = process.env): string {
  let home = env.PASEO_HOME?.trim() || join(homedir(), ".paseo");
  if (home === "~") home = homedir();
  else if (home.startsWith("~/")) home = join(homedir(), home.slice(2));
  return resolve(home);
}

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

function envLanguage(env: Record<string, string | undefined>): string {
  return normalizeLanguage(env.PASEO_LANG || env.LC_ALL || env.LC_MESSAGES || env.LANG || "");
}

const DEFAULT_PLUGIN_ID = "paseo-project-notes";
const LEGACY_PLUGIN_ID = "project-notes";

function resolvePluginDataDir(home: string, pluginId: string): string {
  const target = join(home, "plugin-data", pluginId);
  if (pluginId === DEFAULT_PLUGIN_ID && !existsSync(target)) {
    const legacy = join(home, "plugin-data", LEGACY_PLUGIN_ID);
    if (existsSync(legacy)) return legacy;
  }
  return target;
}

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
  const reference: Catalog = mergeCatalogs([...english, ...chinese]);
  const env = options.env ?? process.env;
  const base = resolvePluginDataDir(options.home ?? paseoHome(env), pluginId);
  const folder = join(base, "locales");

  const state = await readBoundedJson(join(base, "i18n-state.json"), 16 * 1024).catch(() => null);
  const saved = state && typeof state === "object" ? (state as { setting?: unknown; device?: unknown }) : {};
  const setting = typeof saved.setting === "string" && saved.setting.length <= 40 ? saved.setting : options.defaultSetting;
  const device = normalizeLanguage(saved.device) || envLanguage(env);

  const files = (await readdir(folder).catch(() => [])).filter((name) => LOCALE_FILE.test(name)).sort().slice(0, MAX_FILES);
  const customs = new Map<string, Catalog>();
  for (const file of files) {
    const code = normalizeLanguage(LOCALE_FILE.exec(file)![1]);
    if (!code || customs.has(code)) continue;
    const raw = await readBoundedJson(join(folder, file), MAX_BYTES).catch(() => null);
    const checked = checkCatalog(raw, reference);
    if (checked.translated > 0) customs.set(code, checked.catalog);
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
  const base = resolvePluginDataDir(home, options.pluginId);
  const folder = join(base, "locales");
  let active = SOURCE_LANGUAGE;

  try {
    const saved = JSON.parse(readFileSync(join(base, "i18n-state.json"), "utf8")) as { setting?: unknown; device?: unknown };
    const setting = typeof saved.setting === "string" && saved.setting.length <= 40 ? saved.setting : SOURCE_LANGUAGE;
    const device = normalizeLanguage(saved.device) || envLanguage(process.env);
    active = resolveLanguage(setting, device || undefined, Object.keys(builtins));
  } catch {
    active = resolveLanguage(SOURCE_LANGUAGE, envLanguage(process.env) || undefined, Object.keys(builtins));
  }
  const fallback = active === FALLBACK_LANGUAGE ? builtins[SOURCE_LANGUAGE] ?? [] : builtins[FALLBACK_LANGUAGE] ?? [];
  bindTranslator(createI18nextTranslator(active, builtins[active] ?? [], { fallbackLayers: fallback }));

  let disposed = false;
  const ready = loadLocaleFromDisk({ pluginId: options.pluginId, builtins, home, defaultSetting: SOURCE_LANGUAGE })
    .then((resolved) => { if (!disposed) active = resolved; })
    .catch(() => undefined);

  return {
    language: () => active,
    folder,
    ready,
    dispose() { disposed = true; },
  };
}
