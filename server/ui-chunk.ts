import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import {
  clientChunkPartBudget,
  splitReply,
  type ClientChunkManifest,
} from "../shared/client-chunk";
import { addDefaults, t } from "../shared/i18n";
import { kitLazy } from "../shared/locales/kit/zh-CN.json";
import { getClientChunk } from "../shared/ui-chunk";
import { BOARD_TOOLS_CHUNK } from "../shared/generated/board-tools-chunk-manifest";
import { CANVAS_CHUNK } from "../shared/generated/canvas-chunk-manifest";
import { CANVAS_SHARED_CHUNK } from "../shared/generated/canvas-shared-chunk-manifest";
import { COCKPIT_CHUNK } from "../shared/generated/cockpit-chunk-manifest";
import { DESIGN_DESKTOP_CHUNK } from "../shared/generated/design-desktop-chunk-manifest";
import { DESIGN_DESKTOP_MODES_CHUNK } from "../shared/generated/design-desktop-modes-chunk-manifest";
import { DESIGN_MOBILE_CHUNK } from "../shared/generated/design-mobile-chunk-manifest";
import { DIALOGS_CHUNK } from "../shared/generated/dialogs-chunk-manifest";
import { ENTITY_GRAPH_CHUNK } from "../shared/generated/entity-graph-chunk-manifest";
import { GALLERY_CHUNK } from "../shared/generated/gallery-chunk-manifest";
import { IFRAME_DESKTOP_CHUNK } from "../shared/generated/iframe-desktop-chunk-manifest";
import { IFRAME_PREVIEW_CHUNK } from "../shared/generated/iframe-preview-chunk-manifest";
import { PROMPT_CHUNK } from "../shared/generated/prompt-chunk-manifest";
import { QUICK_CHUNK } from "../shared/generated/quick-chunk-manifest";
import { SPACES_CHUNK } from "../shared/generated/spaces-chunk-manifest";
import { UI_CHUNK } from "../shared/generated/ui-chunk-manifest";
import { resolvePluginDirs } from "./canvas/tools";
import { getRuntimeConfig } from "./runtime-config";
import { PLUGIN_ID } from "./store";

addDefaults({ kitLazy });

const CHUNK_MANIFESTS: readonly ClientChunkManifest[] = [
  UI_CHUNK,
  GALLERY_CHUNK,
  SPACES_CHUNK,
  BOARD_TOOLS_CHUNK,
  ENTITY_GRAPH_CHUNK,
  COCKPIT_CHUNK,
  DIALOGS_CHUNK,
  DESIGN_DESKTOP_CHUNK,
  DESIGN_DESKTOP_MODES_CHUNK,
  DESIGN_MOBILE_CHUNK,
  PROMPT_CHUNK,
  QUICK_CHUNK,
  CANVAS_SHARED_CHUNK,
  CANVAS_CHUNK,
  IFRAME_DESKTOP_CHUNK,
  IFRAME_PREVIEW_CHUNK,
];

interface LazyChunkEntry {
  manifest: ClientChunkManifest;
  slices?: string[];
  loading?: Promise<string[]>;
}

export interface RegisterClientChunksOptions {
  /** Explicit `server/generated` directories probed before default discovery (primarily for tests). */
  generatedDirs?: readonly string[];
  /** When true, skips `import.meta.url` / `__dirname` / `process.cwd()` defaults (simulates CJS cache eval in tests). */
  disableLocalDefaults?: boolean;
  /** Custom async file reader (defaults to `node:fs/promises#readFile`). */
  readFileText?: (filePath: string) => Promise<string>;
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

function hashChunkCode(code: string): string {
  return createHash("sha256").update(code).digest("hex").slice(0, 16);
}

function pushUniqueDir(target: string[], seen: Set<string>, raw: string | null | undefined): void {
  const trimmed = raw?.trim();
  if (!trimmed) return;
  const resolved = path.resolve(trimmed);
  if (seen.has(resolved)) return;
  seen.add(resolved);
  target.push(resolved);
}

function addLocalAnchorDirs(target: string[], seen: Set<string>, anchor: string | null): void {
  if (!anchor) return;
  pushUniqueDir(target, seen, path.resolve(anchor, "generated"));
  pushUniqueDir(target, seen, path.resolve(anchor, "server", "generated"));
  pushUniqueDir(target, seen, path.resolve(anchor, "..", "server", "generated"));
}

function expandHomePath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(homedir(), trimmed.slice(2));
  }
  return trimmed;
}

async function resolvePluginDirsFromConfigFile(
  paseoHome: string,
  readText: (filePath: string) => Promise<string>,
): Promise<string[]> {
  const configPath = path.join(paseoHome, "config.json");
  let raw: string;
  try {
    raw = await readText(configPath);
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
    const manifestRaw = await readText(path.join(resolved, "paseo-plugin.json")).catch(() => null);
    if (!manifestRaw) continue;
    try {
      const manifest = JSON.parse(manifestRaw) as { id?: unknown };
      if (manifest?.id === PLUGIN_ID) add(resolved);
    } catch {
      // Ignore malformed plugin manifests.
    }
  }
  return dirs;
}

async function scanInstalledPluginGeneratedDirs(paseoHome: string): Promise<string[]> {
  const pluginsRoot = path.join(paseoHome, "plugins");
  try {
    const entries = await readdir(pluginsRoot, { withFileTypes: true });
    const out: string[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      if (entry.name === PLUGIN_ID) continue;
      out.push(path.join(pluginsRoot, entry.name, "server", "generated"));
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Registers the `getClientChunk` RPC handler using lazy on-demand disk reads instead of static `.txt` imports.
 * Keeps ~2.24 MiB of client chunk text out of `index.server.ts`'s compile graph and startup memory footprint
 * while verifying SHA-256 hashes against the compiled manifests across ESM, CJS bundle-evaluator, and Paseo daemon layouts.
 */
export function registerClientChunks(
  server: Pick<PluginServerContext, "handle">,
  options: RegisterClientChunksOptions = {},
) {
  const entries = new Map<string, LazyChunkEntry>(
    CHUNK_MANIFESTS.map(manifest => [manifest.name, { manifest }]),
  );
  const readText = options.readFileText ?? ((filePath: string) => readFile(filePath, "utf8"));
  let resolvedGeneratedDir: string | null = null;

  const probeGeneratedDirs = async (
    manifest: ClientChunkManifest,
    dirs: readonly string[],
    tried: Set<string>,
  ): Promise<{ code?: string; matchedDir?: string; mismatchHash?: string }> => {
    const fileName = `${manifest.name}-chunk.txt`;
    let mismatchHash: string | undefined;
    for (const dir of dirs) {
      const normalized = path.resolve(dir);
      if (tried.has(normalized)) continue;
      tried.add(normalized);
      let code: string;
      try {
        code = await readText(path.join(normalized, fileName));
      } catch {
        continue;
      }
      const actualHash = hashChunkCode(code);
      if (actualHash === manifest.hash) {
        return { code, matchedDir: normalized };
      }
      mismatchHash ??= actualHash;
    }
    return mismatchHash ? { mismatchHash } : {};
  };

  const loadChunkCode = async (
    manifest: ClientChunkManifest,
    context?: Partial<PluginHandlerContext>,
  ): Promise<string> => {
    const tried = new Set<string>();
    let sawMismatch: string | undefined;

    // Phase 1: cached verified directory + explicit options + fast local ESM/CJS module anchors (zero extra IPC/fs scans).
    const fastDirs: string[] = [];
    const fastSeen = new Set<string>();
    pushUniqueDir(fastDirs, fastSeen, resolvedGeneratedDir);
    for (const dir of options.generatedDirs ?? []) pushUniqueDir(fastDirs, fastSeen, dir);
    if (!options.disableLocalDefaults) {
      addLocalAnchorDirs(fastDirs, fastSeen, safeImportMetaDir());
      addLocalAnchorDirs(fastDirs, fastSeen, safeCjsDir());
    }
    const phase1 = await probeGeneratedDirs(manifest, fastDirs, tried);
    if (phase1.code !== undefined && phase1.matchedDir) {
      resolvedGeneratedDir = phase1.matchedDir;
      return phase1.code;
    }
    sawMismatch ??= phase1.mismatchHash;

    // Phase 2: Paseo daemon plugin config (`resolvePluginDirs` -> read-only `<paseoHome>/config.json` fallback),
    // env overrides, `PASEO_HOME/plugins/<id>`, and `process.cwd()`.
    const fallbackDirs: string[] = [];
    const fallbackSeen = new Set<string>();
    const runtime = getRuntimeConfig();
    let pluginDirs = await resolvePluginDirs(
      context?.paseo as Parameters<typeof resolvePluginDirs>[0],
    ).catch(() => []);
    if (pluginDirs.length === 0) {
      pluginDirs = await resolvePluginDirsFromConfigFile(runtime.paseoHome, readText).catch(() => []);
    }
    for (const pluginDir of pluginDirs) {
      pushUniqueDir(fallbackDirs, fallbackSeen, path.join(pluginDir, "server", "generated"));
    }
    const explicitPluginDir = (process.env.PASEO_PROJECT_NOTES_DIR ?? runtime.env.PASEO_PROJECT_NOTES_DIR)?.trim();
    if (explicitPluginDir) {
      pushUniqueDir(fallbackDirs, fallbackSeen, path.join(explicitPluginDir, "server", "generated"));
    }
    const cliPath = runtime.env.PROJECT_NOTES_CLI?.trim();
    if (cliPath) {
      pushUniqueDir(fallbackDirs, fallbackSeen, path.resolve(path.dirname(cliPath), "..", "server", "generated"));
    }
    if (!options.disableLocalDefaults) {
      pushUniqueDir(fallbackDirs, fallbackSeen, path.join(runtime.paseoHome, "plugins", PLUGIN_ID, "server", "generated"));
      pushUniqueDir(fallbackDirs, fallbackSeen, path.join(process.cwd(), "server", "generated"));
    }
    const phase2 = await probeGeneratedDirs(manifest, fallbackDirs, tried);
    if (phase2.code !== undefined && phase2.matchedDir) {
      resolvedGeneratedDir = phase2.matchedDir;
      return phase2.code;
    }
    sawMismatch ??= phase2.mismatchHash;

    // Phase 3: shallow scan of `<PASEO_HOME>/plugins/*` for git/registry installs stored under custom directory names.
    if (!options.disableLocalDefaults) {
      const installedDirs = await scanInstalledPluginGeneratedDirs(runtime.paseoHome);
      const phase3 = await probeGeneratedDirs(manifest, installedDirs, tried);
      if (phase3.code !== undefined && phase3.matchedDir) {
        resolvedGeneratedDir = phase3.matchedDir;
        return phase3.code;
      }
      sawMismatch ??= phase3.mismatchHash;
    }

    if (sawMismatch) {
      throw new Error(t("kitLazy.updated"));
    }
    throw new Error(`Client chunk "${manifest.name}" not found on disk`);
  };

  const ensureSlices = (entry: LazyChunkEntry, context?: Partial<PluginHandlerContext>): Promise<string[]> => {
    if (entry.slices) return Promise.resolve(entry.slices);
    if (entry.loading) return entry.loading;
    const inflight = loadChunkCode(entry.manifest, context)
      .then(code => {
        const slices = splitReply(code, clientChunkPartBudget(entry.manifest.name));
        entry.slices = slices;
        entry.loading = undefined;
        return slices;
      })
      .catch(error => {
        entry.loading = undefined;
        throw error;
      });
    entry.loading = inflight;
    return inflight;
  };

  return server.handle(getClientChunk, async ({ name, hash, part }, context) => {
    const entry = entries.get(name);
    if (!entry || !Number.isInteger(part) || part < 0 || part >= 4096) {
      throw new Error("Unknown client chunk or part");
    }
    // A stale stub can discover the current hash at part zero. Never splice two versions on reload.
    if (part > 0 && hash !== entry.manifest.hash) {
      throw new Error(t("kitLazy.updated"));
    }
    const slices = await ensureSlices(entry, context);
    if (part >= slices.length) {
      throw new Error("Unknown client chunk or part");
    }
    return {
      name,
      hash: entry.manifest.hash,
      api: entry.manifest.api,
      part,
      parts: slices.length,
      code: slices[part]!,
    };
  });
}
