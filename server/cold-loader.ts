import { access, readdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { onTextChange, translator, type Translator } from "../shared/i18n";
import { resolvePluginDirs } from "./canvas/tools";
import { getRuntimeConfig } from "./runtime-config";
import { PLUGIN_ID } from "./store";
import type * as ColdCheckEntry from "./cold-check-entry";
import type * as ColdExportEntry from "./cold-export-entry";

export type ColdSidecarName = "cold-check" | "cold-export";
export type ColdCheckModule = typeof ColdCheckEntry;
export type ColdExportModule = typeof ColdExportEntry;

export interface ColdLoaderOptions {
  /** Optional Paseo host handle for resolving plugin directories via `paseo.config.get()`. */
  paseo?: unknown;
  /** Optional environment override for plugin paths and `PASEO_HOME`. */
  env?: Record<string, string | undefined>;
  /** Explicit `bin/` directories probed before default discovery (primarily for tests). */
  binDirs?: readonly string[];
  /** When true, bypasses the Vitest live-TS shortcut and loads the pre-built `bin/*.mjs` sidecar. */
  forceBundle?: boolean;
  /** When true, skips `import.meta.url` / `__dirname` / `process.cwd()` defaults (simulates CJS cache eval in tests). */
  disableLocalDefaults?: boolean;
}

interface SyncableSidecar {
  syncTranslator?: (next: Translator | null) => void;
}

const sidecarCache = new Map<ColdSidecarName, Promise<unknown>>();
const loadedSidecars = new Set<SyncableSidecar>();
let cachedBinDir: string | null = null;
let subscribedTextChange = false;

function ensureTextSyncSubscription(): void {
  if (subscribedTextChange) return;
  subscribedTextChange = true;
  onTextChange(() => {
    const active = translator();
    for (const mod of loadedSidecars) {
      try {
        mod.syncTranslator?.(active);
      } catch {
        /* isolate sidecar translator sync */
      }
    }
  });
}

function safeImportMetaDir(): string | null {
  try {
    const metaUrl = typeof import.meta?.url === "string" ? import.meta.url : "";
    if (!metaUrl || !metaUrl.startsWith("file:")) return null;
    return path.dirname(fileURLToPath(metaUrl));
  } catch {
    return null;
  }
}

function safeCjsDir(): string | null {
  try {
    return typeof __dirname === "string" && __dirname.trim() ? __dirname : null;
  } catch {
    return null;
  }
}

function safeArgvScriptDir(): string | null {
  try {
    const script = process.argv[1];
    if (script && path.basename(script) === "notes.mjs") {
      return path.dirname(path.resolve(script));
    }
    return null;
  } catch {
    return null;
  }
}

function pushUniqueDir(target: string[], seen: Set<string>, raw: string | null | undefined): void {
  const trimmed = raw?.trim();
  if (!trimmed) return;
  const resolved = path.resolve(trimmed);
  if (seen.has(resolved)) return;
  seen.add(resolved);
  target.push(resolved);
}

function addLocalAnchorBinDirs(target: string[], seen: Set<string>, anchor: string | null): void {
  if (!anchor) return;
  pushUniqueDir(target, seen, anchor);
  pushUniqueDir(target, seen, path.resolve(anchor, "bin"));
  pushUniqueDir(target, seen, path.resolve(anchor, "..", "bin"));
  pushUniqueDir(target, seen, path.resolve(anchor, "..", "..", "bin"));
}

function expandHomePath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(homedir(), trimmed.slice(2));
  }
  return trimmed;
}

async function resolvePluginDirsFromConfigFile(paseoHome: string): Promise<string[]> {
  const configPath = path.join(paseoHome, "config.json");
  let raw: string;
  try {
    raw = await readFile(configPath, "utf8");
  } catch {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  const rootObj = parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as { plugins?: unknown; config?: { plugins?: unknown } })
    : null;
  const rawPlugins = rootObj?.plugins ?? rootObj?.config?.plugins;
  if (!rawPlugins || typeof rawPlugins !== "object" || Array.isArray(rawPlugins)) return [];
  const plugins = rawPlugins as Record<string, { path?: unknown } | undefined>;

  const dirs: string[] = [];
  const seen = new Set<string>();
  const resolveEntryPath = (rawPath: unknown): string | null => {
    if (typeof rawPath !== "string" || !rawPath.trim()) return null;
    const expanded = expandHomePath(rawPath);
    return path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(paseoHome, expanded);
  };
  const add = (resolved: string | null) => {
    if (!resolved || seen.has(resolved)) return;
    seen.add(resolved);
    dirs.push(resolved);
  };

  add(resolveEntryPath(plugins[PLUGIN_ID]?.path));
  for (const [id, entry] of Object.entries(plugins)) {
    if (id === PLUGIN_ID) continue;
    const resolved = resolveEntryPath(entry?.path);
    if (!resolved || seen.has(resolved)) continue;
    const manifestRaw = await readFile(path.join(resolved, "paseo-plugin.json"), "utf8").catch(() => null);
    if (!manifestRaw) continue;
    try {
      const manifest = JSON.parse(manifestRaw) as { id?: unknown };
      if (manifest?.id === PLUGIN_ID) add(resolved);
    } catch {
      /* ignore malformed plugin manifests */
    }
  }
  return dirs;
}

async function scanInstalledPluginBinDirs(paseoHome: string): Promise<string[]> {
  const pluginsRoot = path.join(paseoHome, "plugins");
  try {
    const entries = await readdir(pluginsRoot, { withFileTypes: true });
    const out: string[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      if (entry.name === PLUGIN_ID) continue;
      out.push(path.join(pluginsRoot, entry.name, "bin"));
    }
    return out;
  } catch {
    return [];
  }
}

async function probeBinDirs(
  fileName: string,
  dirs: readonly string[],
  tried: Set<string>,
): Promise<{ filePath: string; matchedDir: string } | null> {
  for (const dir of dirs) {
    const normalized = path.resolve(dir);
    if (tried.has(normalized)) continue;
    tried.add(normalized);
    const candidate = path.join(normalized, fileName);
    try {
      await access(candidate);
      return { filePath: candidate, matchedDir: normalized };
    } catch {
      continue;
    }
  }
  return null;
}

function effectivePaseoHome(env: Record<string, string | undefined>): string {
  const explicit = env.PASEO_HOME?.trim();
  if (explicit) return path.resolve(expandHomePath(explicit));
  if (env === process.env) return getRuntimeConfig().paseoHome;
  const home = env.HOME?.trim() || homedir();
  return path.join(home, ".paseo");
}

/**
 * Resolves the pre-built ESM sidecar path (`bin/cold-check.mjs` or `bin/cold-export.mjs`)
 * across local anchors, explicit env overrides, Paseo daemon plugin configuration, and installed plugin dirs.
 */
export async function resolveColdSidecarPath(
  name: ColdSidecarName,
  options: ColdLoaderOptions = {},
): Promise<string> {
  const fileName = `${name}.mjs`;
  const tried = new Set<string>();
  const env = options.env ?? process.env;
  const canCacheBinDir = !options.binDirs?.length && !options.disableLocalDefaults && !options.env;

  // Phase 1: cached verified `bin/` directory + explicit options + fast local ESM/CJS module anchors.
  const phase1Dirs: string[] = [];
  const phase1Seen = new Set<string>();
  if (canCacheBinDir) pushUniqueDir(phase1Dirs, phase1Seen, cachedBinDir);
  for (const dir of options.binDirs ?? []) pushUniqueDir(phase1Dirs, phase1Seen, dir);
  if (!options.disableLocalDefaults) {
    addLocalAnchorBinDirs(phase1Dirs, phase1Seen, safeImportMetaDir());
    addLocalAnchorBinDirs(phase1Dirs, phase1Seen, safeCjsDir());
    addLocalAnchorBinDirs(phase1Dirs, phase1Seen, safeArgvScriptDir());
  }
  const hit1 = await probeBinDirs(fileName, phase1Dirs, tried);
  if (hit1) {
    if (canCacheBinDir) cachedBinDir = hit1.matchedDir;
    return hit1.filePath;
  }

  // Phase 2: explicit env overrides, Paseo daemon plugin config (`resolvePluginDirs` -> `<paseoHome>/config.json`),
  // `<paseoHome>/plugins/<PLUGIN_ID>/bin`, and `process.cwd()/bin`.
  const phase2Dirs: string[] = [];
  const phase2Seen = new Set<string>();
  const runtime = getRuntimeConfig();
  const explicitPluginDir = (env.PASEO_PROJECT_NOTES_DIR ?? (options.env ? undefined : runtime.env.PASEO_PROJECT_NOTES_DIR))?.trim();
  if (explicitPluginDir) {
    pushUniqueDir(phase2Dirs, phase2Seen, path.join(expandHomePath(explicitPluginDir), "bin"));
  }
  const cliPath = (env.PROJECT_NOTES_CLI ?? (options.env ? undefined : runtime.env.PROJECT_NOTES_CLI))?.trim();
  if (cliPath) {
    pushUniqueDir(phase2Dirs, phase2Seen, path.dirname(expandHomePath(cliPath)));
  }

  const paseoHomeDir = effectivePaseoHome(env);
  const paseoReader = options.paseo && typeof options.paseo === "object"
    ? (options.paseo as Parameters<typeof resolvePluginDirs>[0])
    : undefined;
  let pluginDirs = await resolvePluginDirs(paseoReader).catch(() => []);
  if (pluginDirs.length === 0) {
    pluginDirs = await resolvePluginDirsFromConfigFile(paseoHomeDir).catch(() => []);
  }
  for (const pluginDir of pluginDirs) {
    pushUniqueDir(phase2Dirs, phase2Seen, path.join(pluginDir, "bin"));
  }
  if (!options.disableLocalDefaults) {
    pushUniqueDir(phase2Dirs, phase2Seen, path.join(paseoHomeDir, "plugins", PLUGIN_ID, "bin"));
    pushUniqueDir(phase2Dirs, phase2Seen, path.join(process.cwd(), "bin"));
  }
  const hit2 = await probeBinDirs(fileName, phase2Dirs, tried);
  if (hit2) {
    if (canCacheBinDir) cachedBinDir = hit2.matchedDir;
    return hit2.filePath;
  }

  // Phase 3: shallow scan of `<paseoHome>/plugins/*` for git/registry installs under custom folder names.
  if (!options.disableLocalDefaults) {
    const installedDirs = await scanInstalledPluginBinDirs(paseoHomeDir);
    const hit3 = await probeBinDirs(fileName, installedDirs, tried);
    if (hit3) {
      if (canCacheBinDir) cachedBinDir = hit3.matchedDir;
      return hit3.filePath;
    }
  }

  throw new Error(
    `Cold sidecar "${fileName}" not found on disk; run "npm run build" to generate bin/${fileName}`,
  );
}

async function importSidecarDirect<T extends SyncableSidecar>(
  name: ColdSidecarName,
  options: ColdLoaderOptions = {},
): Promise<T> {
  const useVitestSource = Boolean(process.env.VITEST) && !options.forceBundle && !options.binDirs?.length && !options.disableLocalDefaults;
  let mod: T;
  if (useVitestSource) {
    const entryTsName = name === "cold-check" ? "cold-check-entry.ts" : "cold-export-entry.ts";
    const metaDir = safeImportMetaDir() ?? safeCjsDir() ?? path.resolve(process.cwd(), "server");
    const tsUrl = pathToFileURL(path.resolve(metaDir, entryTsName)).href;
    mod = (await import(/* @vite-ignore */ tsUrl)) as T;
  } else {
    const filePath = await resolveColdSidecarPath(name, options);
    const url = pathToFileURL(filePath).href;
    try {
      mod = (await import(/* @vite-ignore */ url)) as T;
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      const msg = error instanceof Error ? error.message : String(error);
      if (code === "ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING" || /dynamic import callback/i.test(msg)) {
        mod = createRequire(filePath)(filePath) as T;
      } else {
        throw error;
      }
    }
  }
  ensureTextSyncSubscription();
  mod.syncTranslator?.(translator());
  loadedSidecars.add(mod);
  return mod;
}

function loadSidecar<T extends SyncableSidecar>(
  name: ColdSidecarName,
  options?: ColdLoaderOptions,
): Promise<T> {
  const customProbe = Boolean(options?.binDirs?.length || options?.forceBundle || options?.disableLocalDefaults);
  if (customProbe) {
    return importSidecarDirect<T>(name, options);
  }
  const existing = sidecarCache.get(name);
  if (existing) {
    return existing as Promise<T>;
  }
  const inflight = importSidecarDirect<T>(name, options).catch(error => {
    if (sidecarCache.get(name) === inflight) {
      sidecarCache.delete(name);
    }
    throw error;
  });
  sidecarCache.set(name, inflight);
  return inflight;
}

/** Lazily loads the cold quality-gate / baseline-diff / `parse5` link-extraction sidecar in-process. */
export function loadColdCheck(options?: ColdLoaderOptions): Promise<ColdCheckModule> {
  return loadSidecar<ColdCheckModule>("cold-check", options);
}

/** Lazily loads the cold zip/report/share/markdown/HTML-inlining sidecar in-process. */
export function loadColdExport(options?: ColdLoaderOptions): Promise<ColdExportModule> {
  return loadSidecar<ColdExportModule>("cold-export", options);
}

/** Clears cached sidecar promises and resolved `bin/` directory (for isolated tests). */
export function resetColdLoaderCache(): void {
  sidecarCache.clear();
  loadedSidecars.clear();
  cachedBinDir = null;
}
