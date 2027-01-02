/**
 * Shared i18n facade and catalog validation.
 *
 * - On the Paseo client, backed natively by Paseo 0.22 `defineTranslations` / `client.i18n` (host `i18next`).
 * - On the Node server & CLI, backed by `i18next` (registered via `server/locales.ts`).
 * - Uses standard `i18next` v4 format (`{{name}}` interpolation and `_zero`/`_one`/`_two`/`_few`/`_many`/`_other` plurals).
 * - Pure module (no Node or React APIs) so it stays safe in every client bundle without adding external dependencies.
 */
import { z } from "zod";
import { kitText as kitTextZh } from "./locales/kit/zh-CN.json";

export type Message = string;
export type Section = { readonly [name: string]: Message };
export interface CatalogMeta { readonly name?: string }
export type Catalog = { readonly [section: string]: Section | CatalogMeta | undefined };
export type ParamValue = string | number | boolean | null | undefined;
export type Params = { readonly [name: string]: ParamValue };

export const SOURCE_LANGUAGE = "zh-CN";
export const FALLBACK_LANGUAGE = "en";
export const META_SECTION = "$meta";
export const PLURAL_SUFFIX = /_(zero|one|two|few|many|other)$/;

const IDENTIFIER = /^[A-Za-z][A-Za-z0-9_]*$/;
const PLACEHOLDER = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;
const hasOwn = (value: object, name: string) => Object.prototype.hasOwnProperty.call(value, name);
const isObject = (value: unknown): value is { readonly [name: string]: unknown } =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Strips an i18next plural suffix (`foo_one` → `foo`). */
export function pluralBase(key: string): string {
  return key.replace(PLURAL_SUFFIX, "");
}

/** `["fold", "stepsBefore"]` for `"fold.stepsBefore"`; null for anything that is not `<identifier>.<identifier>`. */
export function splitId(id: string): [string, string] | null {
  const at = id.indexOf(".");
  if (at <= 0) return null;
  const section = id.slice(0, at), name = id.slice(at + 1);
  return IDENTIFIER.test(section) && IDENTIFIER.test(name) ? [section, name] : null;
}

/** Raw string under `id` (or `${id}_other` for pluralized English entries) in one catalog. */
export function lookup(catalog: Catalog, id: string): string | undefined {
  const at = id.indexOf(".");
  if (at <= 0) return undefined;
  const section = id.slice(0, at), name = id.slice(at + 1);
  if (section === META_SECTION || !hasOwn(catalog, section)) return undefined;
  const entries = catalog[section];
  if (!isObject(entries)) return undefined;
  if (hasOwn(entries, name) && typeof entries[name] === "string") return entries[name] as string;
  const other = `${pluralBase(name)}_other`;
  if (hasOwn(entries, other) && typeof entries[other] === "string") return entries[other] as string;
  return undefined;
}

/** Canonical message ids of a catalog (plural variants collapsed to their base id), in file order. */
export function catalogIds(catalog: Catalog): string[] {
  const seen = new Set<string>();
  for (const section of Object.keys(catalog)) {
    const entries = catalog[section];
    if (section === META_SECTION || !IDENTIFIER.test(section) || !isObject(entries)) continue;
    for (const name of Object.keys(entries)) {
      if (IDENTIFIER.test(name) && typeof entries[name] === "string") {
        seen.add(`${section}.${pluralBase(name)}`);
      }
    }
  }
  return Array.from(seen);
}

/** Raw keys of a catalog (preserving `_one`/`_other` suffixes), in file order. */
export function rawCatalogKeys(catalog: Catalog): string[] {
  const ids: string[] = [];
  for (const section of Object.keys(catalog)) {
    const entries = catalog[section];
    if (section === META_SECTION || !IDENTIFIER.test(section) || !isObject(entries)) continue;
    for (const name of Object.keys(entries)) {
      if (IDENTIFIER.test(name) && typeof entries[name] === "string") ids.push(`${section}.${name}`);
    }
  }
  return ids;
}

/** The catalog's own name for its language (`$meta.name`), or undefined. */
export function catalogName(catalog: Catalog | undefined): string | undefined {
  const meta = catalog && hasOwn(catalog, META_SECTION) ? catalog[META_SECTION] : undefined;
  const name = isObject(meta) ? meta.name : undefined;
  return typeof name === "string" && name.trim() ? name.trim().slice(0, 60) : undefined;
}

/** Sorted `{{placeholder}}` names referenced by a message string. */
export function placeholdersOf(message: string): string[] {
  const names = new Set<string>();
  for (const match of message.matchAll(PLACEHOLDER)) names.add(match[1]!);
  return Array.from(names).sort();
}

/**
 * Canonical BCP 47 tag without extensions using standard `Intl.getCanonicalLocales`:
 * `"zh_hans_cn"` → `"zh-Hans-CN"`, `"en_US.UTF-8"` → `"en-US"`, `""` for POSIX / invalid tags.
 */
export function normalizeLanguage(tag: unknown): string {
  if (typeof tag !== "string") return "";
  const cleaned = tag.trim().replace(/_/g, "-").split(/[.@]/)[0] ?? "";
  if (!cleaned || /^(c|posix)$/i.test(cleaned)) return "";
  const base = cleaned.split(/-(?:u|t|x)-/i)[0] ?? "";
  const parts = base.split("-");
  if (!parts.length || !/^[A-Za-z]{2,3}$/.test(parts[0]!) || parts.length > 4) return "";
  try {
    return Intl.getCanonicalLocales(base)[0] ?? "";
  } catch {
    return "";
  }
}

const isTraditionalChinese = (tag: string) => /-(Hant|TW|HK|MO)(-|$)/i.test(tag);

/** Picks the closest available locale for `wanted` (handling zh-Hans / zh-Hant script distinction). */
export function matchLanguage(wanted: string, available: readonly string[]): string | null {
  const tag = normalizeLanguage(wanted);
  if (!tag) return null;
  const lower = tag.toLowerCase();
  const exact = available.find((code) => code.toLowerCase() === lower);
  if (exact) return exact;
  const parts = tag.split("-"), primary = parts[0]!;
  const candidates = available.filter((code) => code.split("-")[0]!.toLowerCase() === primary);
  if (!candidates.length) return null;
  if (primary === "zh") {
    const traditional = isTraditionalChinese(tag);
    return candidates.find((code) => isTraditionalChinese(code) === traditional) ?? candidates[0]!;
  }
  const region = parts.length > 1 ? parts[parts.length - 1]! : "";
  const sameRegion = region.length === 2 ? candidates.find((code) => code.split("-").includes(region)) : undefined;
  return sameRegion ?? candidates.find((code) => !code.includes("-")) ?? candidates[0]!;
}

/** The language to speak: the chosen one when available, else the device's, else English. */
export function resolveLanguage(setting: string | undefined, device: string | undefined, available: readonly string[]): string {
  if (setting && setting !== "auto") {
    const chosen = matchLanguage(setting, available);
    if (chosen) return chosen;
  }
  const fromDevice = device ? matchLanguage(device, available) : null;
  if (fromDevice) return fromDevice;
  return available.includes(FALLBACK_LANGUAGE) ? FALLBACK_LANGUAGE : available[0] ?? FALLBACK_LANGUAGE;
}

/** Merges multiple catalog layers (first layer wins per key) for validation or resource assembly. */
export function mergeCatalogs(layers: readonly Catalog[]): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {};
  for (const layer of layers) {
    for (const section of Object.keys(layer)) {
      const entries = layer[section];
      if (section === META_SECTION || !IDENTIFIER.test(section) || !isObject(entries)) continue;
      const target = out[section] ?? (out[section] = {});
      for (const name of Object.keys(entries)) {
        if (IDENTIFIER.test(name) && typeof entries[name] === "string" && !hasOwn(target, name)) {
          target[name] = entries[name] as string;
        }
      }
    }
  }
  return out;
}

export interface CatalogIssue {
  code: "notObject" | "notSection" | "unknownMessage" | "badShape" | "tooLong" | "badPlaceholder" | "link" | "open" | "notFile" | "tooBig" | "badJson";
  id?: string;
  detail?: string;
}

export interface CatalogCheck {
  catalog: Catalog;
  name?: string;
  translated: number;
  total: number;
  unknown: number;
  invalid: number;
  issues: CatalogIssue[];
}

const MESSAGE_LIMIT = 4000;
const ISSUE_LIMIT = 20;
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/;
const shown = (value: string) => value.replace(/[^\x20-\x7e]/g, "?").slice(0, 60);
const plainObjectSchema = z.record(z.string(), z.unknown());
const validMessageSchema = z.string().max(MESSAGE_LIMIT).refine((text) => !CONTROL.test(text));

/** Validates a user-provided locale JSON against the English reference catalog using Zod schemas. */
export function checkCatalog(input: unknown, reference: Catalog): CatalogCheck {
  const ids = catalogIds(reference);
  const result: CatalogCheck = { catalog: {}, translated: 0, total: ids.length, unknown: 0, invalid: 0, issues: [] };
  const note = (issue: CatalogIssue) => { if (result.issues.length < ISSUE_LIMIT) result.issues.push(issue); };
  const root = plainObjectSchema.safeParse(input);
  if (!root.success) {
    note({ code: "notObject" });
    return result;
  }
  result.name = catalogName(root.data as Catalog);
  const out: Record<string, Record<string, string>> = {};
  const counted = new Set<string>();
  for (const [section, rawSection] of Object.entries(root.data)) {
    if (section === META_SECTION) continue;
    const entries = plainObjectSchema.safeParse(rawSection);
    const known = hasOwn(reference, section) && isObject(reference[section]);
    if (!entries.success) {
      result.invalid += 1;
      note({ code: "notSection", id: shown(section) });
      continue;
    }
    for (const [name, message] of Object.entries(entries.data)) {
      const id = `${section}.${name}`;
      const baseId = `${section}.${pluralBase(name)}`;
      const expected = known ? lookup(reference, baseId) : undefined;
      if (expected === undefined) {
        result.unknown += 1;
        note({ code: "unknownMessage", id: shown(id) });
        continue;
      }
      if (typeof message !== "string") {
        result.invalid += 1;
        note({ code: "badShape", id });
        continue;
      }
      if (!validMessageSchema.safeParse(message).success) {
        result.invalid += 1;
        note({ code: "tooLong", id });
        continue;
      }
      const allowed = placeholdersOf(expected);
      const extra = placeholdersOf(message).filter((placeholder) => !allowed.includes(placeholder));
      if (extra.length) {
        result.invalid += 1;
        note({ code: "badPlaceholder", id, detail: `{{${extra.join("}}, {{")}}}` });
        continue;
      }
      const target = out[section] ?? (out[section] = {});
      target[name] = message;
      if (!counted.has(baseId)) {
        counted.add(baseId);
        result.translated += 1;
      }
    }
  }
  result.catalog = out;
  return result;
}

export interface Translator {
  readonly language: string;
  readonly hash: string;
  t(id: string, params?: Params): string;
  has?(id: string): boolean;
}

export type TranslatorFactory = (
  language: string,
  layers: readonly Catalog[],
  options?: { hash?: string; missing?: "id" | "empty"; fallbackLayers?: readonly Catalog[] },
) => Translator;

let engineFactory: TranslatorFactory | null = null;

/** Registered by `server/locales.ts` (i18next) so every `createTranslator` call in Node runs on i18next. */
export function registerTranslatorEngine(factory: TranslatorFactory): void {
  engineFactory = factory;
}

/** Lightweight fallback used only before Paseo `client.i18n` or server `i18next` binds (e.g. resident boot defaults). */
function createFallbackTranslator(
  language: string,
  layers: readonly Catalog[],
  options: { hash?: string; missing?: "id" | "empty" } = {},
): Translator {
  const showId = options.missing !== "empty";
  const selectForm = (id: string, count?: number): string | undefined => {
    const split = splitId(id);
    if (!split) return undefined;
    const [section, name] = split;
    const category = typeof count === "number" && Number.isFinite(count)
      ? (() => { try { return new Intl.PluralRules(language).select(Math.abs(count)); } catch { return count === 1 ? "one" : "other"; } })()
      : null;
    for (const layer of layers) {
      const entries = hasOwn(layer, section) ? layer[section] : undefined;
      if (!isObject(entries)) continue;
      if (category && hasOwn(entries, `${name}_${category}`) && typeof entries[`${name}_${category}`] === "string") {
        return entries[`${name}_${category}`] as string;
      }
      if (hasOwn(entries, name) && typeof entries[name] === "string") return entries[name] as string;
      if (hasOwn(entries, `${name}_other`) && typeof entries[`${name}_other`] === "string") return entries[`${name}_other`] as string;
    }
    return undefined;
  };
  return {
    language,
    hash: options.hash ?? "",
    has(id) {
      return selectForm(id) !== undefined;
    },
    t(id, params) {
      const raw = selectForm(id, typeof params?.count === "number" ? params.count : undefined);
      if (raw === undefined) return showId ? id : "";
      if (!params || !raw.includes("{{")) return raw;
      return raw.replace(PLACEHOLDER, (whole, name: string) =>
        hasOwn(params, name) ? (params[name] === undefined || params[name] === null ? "" : String(params[name])) : whole,
      );
    },
  };
}

export function createTranslator(
  language: string,
  layers: readonly Catalog[],
  options: { hash?: string; missing?: "id" | "empty"; fallbackLayers?: readonly Catalog[] } = {},
): Translator {
  return engineFactory ? engineFactory(language, layers, options) : createFallbackTranslator(language, layers, options);
}

// --- Active bundle translator -------------------------------------------------------------------------------------

const defaults: Catalog[] = [{ kitText: kitTextZh }];
const sourceTranslator = createFallbackTranslator(SOURCE_LANGUAGE, defaults, { missing: "empty" });
let bound: Translator | null = null;
const extraLayers = new Map<symbol, Translator>();
const compositeTranslators = new WeakSet<Translator>();
let layerVersion = 0;
let cachedComposite: { bound: Translator | null; version: number; translator: Translator } | null = null;
const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const listener of Array.from(listeners)) {
    try { listener(); } catch { /* isolate broken views */ }
  }
}

/** Kit modules register built-in zh-CN strings used only while no host/server translator is bound. */
export function addDefaults(catalog: Catalog): void {
  if (!defaults.includes(catalog)) defaults.push(catalog);
}

/** Switches the active primary translator and notifies listeners. */
export function bindTranslator(next: Translator | null): void {
  if (next && compositeTranslators.has(next)) return;
  if (next === bound) return;
  bound = next;
  cachedComposite = null;
  notifyListeners();
}

/**
 * Registers or updates an additive chunk translator layer on the shared `@pn/core/i18n` singleton.
 * Ensures multiple lazily loaded client chunks (`ui`, `cockpit`, `dialogs`, `gallery`, `spaces`, etc.)
 * combine their pruned translation catalogs without clobbering each other's keys.
 */
export function registerTranslatorLayer(layerId: symbol, next: Translator): () => void {
  const prev = extraLayers.get(layerId);
  if (prev !== next) {
    extraLayers.set(layerId, next);
    layerVersion += 1;
    cachedComposite = null;
    notifyListeners();
  }
  return () => {
    if (extraLayers.delete(layerId)) {
      layerVersion += 1;
      cachedComposite = null;
      notifyListeners();
    }
  };
}

/** Removes all additive chunk translator layers (called on plugin unload). */
export function clearTranslatorLayers(): void {
  if (extraLayers.size === 0) return;
  extraLayers.clear();
  layerVersion += 1;
  cachedComposite = null;
  notifyListeners();
}

function resolveCompositeTranslation(id: string, params?: Params): string {
  if (bound) {
    if (extraLayers.size === 0) return bound.t(id, params);
    if (bound.has ? bound.has(id) : false) return bound.t(id, params);
  }
  for (const layer of extraLayers.values()) {
    if (layer.has ? layer.has(id) : true) return layer.t(id, params);
  }
  return (bound ?? sourceTranslator).t(id, params);
}

export const translator = (): Translator => {
  if (extraLayers.size === 0) return bound ?? sourceTranslator;
  if (cachedComposite && cachedComposite.bound === bound && cachedComposite.version === layerVersion) {
    return cachedComposite.translator;
  }
  let latestLayer: Translator | null = null;
  for (const layer of extraLayers.values()) latestLayer = layer;
  const primary = bound ?? latestLayer ?? sourceTranslator;
  const composite: Translator = {
    language: primary.language,
    hash: `${primary.hash}:L${layerVersion}`,
    has(id) {
      if (bound?.has?.(id)) return true;
      for (const layer of extraLayers.values()) {
        if (layer.has?.(id)) return true;
      }
      return false;
    },
    t: resolveCompositeTranslation,
  };
  compositeTranslators.add(composite);
  cachedComposite = { bound, version: layerVersion, translator: composite };
  return composite;
};
export const t = (id: string, params?: Params): string => resolveCompositeTranslation(id, params);
export const currentLanguage = (): string => translator().language;

export function onTextChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export interface TextSource {
  ready(): Promise<void>;
  translator(): Translator;
  subscribe(listener: () => void): () => void;
  refresh?(): Promise<void>;
  locale?(): string;
  bindFull?(): void;
}

export const SHARED_CORE_TEXT_SOURCE = Symbol.for("paseo.projectNotes.sharedCoreTextSource");

function isSharedCoreTextSource(source: TextSource | undefined): boolean {
  return Boolean(source && (source as unknown as Record<symbol, unknown>)[SHARED_CORE_TEXT_SOURCE]);
}

let textSource: TextSource | null = null;
let stopFollowingText: (() => void) | null = null;

export function followText(source: TextSource | undefined): () => void {
  if (!source) {
    stopFollowingText?.();
    stopFollowingText = null;
    return () => {};
  }
  // When a lazy chunk shares `@pn/core/i18n` with its host, `currentTextSource()` already reads this exact singleton.
  if (isSharedCoreTextSource(source)) return () => {};
  stopFollowingText?.();
  stopFollowingText = null;
  textSource = source;
  bindTranslator(source.translator());
  const unsubscribe = source.subscribe(() => bindTranslator(source.translator()));
  const stop = () => {
    if (stopFollowingText === stop) stopFollowingText = null;
    unsubscribe();
  };
  stopFollowingText = stop;
  return stop;
}

export function setTextSource(source: TextSource): void {
  if (isSharedCoreTextSource(source)) return;
  textSource = source;
}

export function clearTextSource(source?: TextSource): void {
  if (!source || textSource === source) {
    stopFollowingText?.();
    stopFollowingText = null;
    textSource = null;
  }
}

export const refreshText = (): Promise<void> => textSource?.refresh?.() ?? Promise.resolve();
export const readyText = (): Promise<void> => textSource?.ready() ?? Promise.resolve();

/** "a、b、c" in Chinese, "a, b, c" in English. */
export const joinList = (items: readonly string[]): string => items.join(t("kitText.listSeparator"));
