import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { LRUCache } from "lru-cache";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { NO_REPO_ID, type LaunchOptions } from "../shared/launch";
import { t } from "../shared/text";
import { withTimeout, type PaseoProject } from "./dashboard";
import { paseoHome, pluginDataRoot } from "./store";

type Paseo = PluginHandlerContext["paseo"];
type ListProjects = () => Promise<PaseoProject[]>;
type Catalog = LaunchOptions["providers"];

/**
 * Provider and launch errors come from the daemon and the providers as they are. The dialog shows them in full and every
 * connected app can read them, so a stack trace or a dumped request stays bounded; 500 characters still fit any diagnosis.
 */
export const MAX_ERROR_CHARS = 500;

export function clip(text: string, max = MAX_ERROR_CHARS): string {
  const chars = Array.from(text); // code points: never split a surrogate pair
  return chars.length <= max ? text : chars.slice(0, max - 1).join("") + "…";
}

/** Per-call timeouts that together stay inside the host's 30 s plugin RPC limit. */
export function budget(totalMs: number) {
  const end = Date.now() + totalMs;
  return (maxMs: number) => Math.max(1, Math.min(maxMs, end - Date.now()));
}

export function absoluteDirectory(value: string) {
  if (!path.isAbsolute(value)) throw new Error(t("serverLaunch.absolutePathRequired"));
  return value;
}

/**
 * Provider catalogues change when a provider starts, stops, or is reconfigured. One catalogue per project directory is
 * reused across dialog opens and launch validation; a provider snapshot update or a short TTL brings it back.
 */
const CATALOG_TTL_MS = 5 * 60_000;
/** A provider that is still starting makes the catalogue partial: keep it only long enough for the next read. */
const UNREADY_CATALOG_TTL_MS = 5_000;

/** The Paseo Agent 配置 a launch can pick; provider options stay server-side. */
export type AgentPreset = {
  id: string;
  name: string;
  provider: string;
  model: string | null;
  modeId: string | null;
  thinkingOptionId: string | null;
  notes: string | null;
  options?: Record<string, unknown>;
};

const agentsCache = new WeakMap<Paseo, { at: number; value: Promise<AgentPreset[]> }>();

/** Paseo's configured agents, one cache for the dialog and launch validation. */
export function agentPresets(paseo: Paseo): Promise<AgentPreset[]> {
  const cached = agentsCache.get(paseo);
  if (cached && Date.now() - cached.at < CATALOG_TTL_MS) return cached.value;
  const readProfiles = (raw: unknown) => ((raw as { daemon?: { agentProfiles?: unknown }; agentProfiles?: unknown } | null)?.daemon?.agentProfiles
    ?? (raw as { agentProfiles?: unknown } | null)?.agentProfiles ?? []) as {
    id: string; name: string; provider: string; model?: string; modeId?: string; thinkingOptionId?: string; notes?: string; description?: string;
    options?: Record<string, unknown>; featureValues?: Record<string, unknown>;
  }[];
  const value = paseo.config.get().then(async ({ config }) => {
    let profiles = readProfiles(config);
    if (!profiles.length) {
      // Some daemon builds answer config.get without daemon.agentProfiles; the on-disk config is the same authority.
      try {
        const disk: unknown = JSON.parse(await readFile(path.join(paseoHome(), "config.json"), "utf8"));
        profiles = readProfiles(disk);
      } catch { /* no disk config */ }
    }
    return profiles.map(profile => {
      // Paseo 0.22 stores profile provider settings under `options`, falling back to legacy `featureValues`.
      const mergedOptions = profile.options || profile.featureValues
        ? { ...(profile.featureValues ?? {}), ...(profile.options ?? {}) }
        : undefined;
      return {
        id: profile.id, name: profile.name, provider: profile.provider, model: profile.model ?? null,
        modeId: profile.modeId ?? null, thinkingOptionId: profile.thinkingOptionId ?? null,
        notes: typeof profile.notes === "string" && profile.notes.trim() ? profile.notes.trim()
          : typeof profile.description === "string" && profile.description.trim() ? profile.description.trim() : null,
        ...(mergedOptions ? { options: mergedOptions } : {}),
      };
    });
  });
  agentsCache.set(paseo, { at: Date.now(), value });
  value.catch(() => { if (agentsCache.get(paseo)?.value === value) agentsCache.delete(paseo); });
  return value;
}

type CatalogEntry = Map<string, { at: number; value: Promise<Catalog>; ttl: number }>;
const catalogCache = new LRUCache<object, { state: CatalogEntry; off: (() => void) | null }>({
  max: 4,
  dispose(entry) {
    entry.state.clear();
    if (entry.off) {
      try { entry.off(); } catch { /* already released */ }
    }
  },
});

function catalogState(paseo: Paseo): CatalogEntry {
  const key = (paseo.providers && typeof paseo.providers === "object" ? paseo.providers : paseo) as object;
  let cached = catalogCache.get(key);
  if (!cached) {
    const state: CatalogEntry = new Map();
    let off: (() => void) | null = null;
    try {
      const unsub = paseo.providers.subscribe(() => state.clear());
      if (typeof unsub === "function") off = unsub;
    } catch { /* Without updates the TTL still expires it. */ }
    cached = { state, off };
    catalogCache.set(key, cached);
  }
  return cached.state;
}

/** Releases all cached provider catalog subscriptions (called on LaunchService.stop / plugin unload). */
export function clearProviderCatalogs(): void {
  catalogCache.clear();
}

async function readCatalog(paseo: Paseo, cwd: string, left: (maxMs: number) => number): Promise<Catalog> {
  const timedOut = t("serverLaunch.optionsTimeout");
  let catalog = await withTimeout(paseo.providers.snapshot({ cwd }), left(9_000), timedOut);
  if (!catalog.entries.some(p => p.enabled !== false && p.status === "ready")) {
    const waitMs = Math.max(1, left(8_000) - 500);
    catalog = await withTimeout(paseo.providers.waitForReady({ cwd, timeoutMs: waitMs }), waitMs + 500, timedOut)
      .catch(() => withTimeout(paseo.providers.snapshot({ cwd }), left(5_000), timedOut));
  }
  return catalog.entries.filter(p => p.enabled !== false).map(p => {
    const models = (p.models ?? []).filter(m => m.isSelectable !== false).map(m => ({
      id: m.id, label: m.label || m.id, isDefault: Boolean(m.isDefault),
      thinkingOptions: (m.thinkingOptions ?? []).map(o => ({ id: o.id, label: o.label })),
      defaultThinkingOptionId: m.defaultThinkingOptionId ?? m.thinkingOptions?.find(o => o.isDefault)?.id ?? null,
    }));
    // The SDK requires provider/model; the daemon normalizes "default" to the provider's configured model.
    if (p.status === "ready" && !models.length) models.push({ id: "default", label: t("serverLaunch.defaultModel"), isDefault: true, thinkingOptions: [], defaultThinkingOptionId: null });
    return {
      id: p.provider, label: p.label || p.provider, status: p.status, error: p.error ? clip(p.error) : null, models,
      modes: (p.modes ?? []).map(m => ({ id: m.id, label: m.label })), defaultModeId: p.defaultModeId ?? null,
    };
  });
}

export async function providerCatalog(paseo: Paseo, cwd: string, left: (maxMs: number) => number, fresh = false): Promise<Catalog> {
  const state = catalogState(paseo), cached = state.get(cwd);
  if (!fresh && cached && Date.now() - cached.at < cached.ttl) return cached.value;
  const value = readCatalog(paseo, cwd, left).then(catalog => {
    // Only a settled catalogue earns the full TTL; a provider mid-start would otherwise stay missing for minutes.
    if (state.get(cwd)?.value === value) {
      state.set(cwd, { at: Date.now(), value, ttl: catalog.every(provider => provider.status !== "loading") ? CATALOG_TTL_MS : UNREADY_CATALOG_TTL_MS });
    }
    return catalog;
  });
  state.set(cwd, { at: Date.now(), value, ttl: CATALOG_TTL_MS });
  value.catch(() => { if (state.get(cwd)?.value === value) state.delete(cwd); });
  return value;
}

/** Ensures a clean absolute directory used to probe Paseo's provider catalog during projectless launches. */
export async function managedCatalogDirectory(): Promise<string> {
  const dir = path.join(pluginDataRoot(), "managed-workspaces");
  await mkdir(dir, { recursive: true }).catch(() => undefined);
  return dir;
}

export async function loadLaunchOptions(
  paseo: Paseo,
  projectId?: string,
  listProjects: ListProjects = async () => (await paseo.projects.list()).projects,
  options: { allowProjectless?: boolean } = {},
): Promise<LaunchOptions> {
  const projects = (await listProjects()).map(p => ({ id: p.projectId, name: p.projectDisplayName, path: p.projectRootPath, kind: p.projectKind }));
  const projectless = projectId === NO_REPO_ID || (!projectId && options.allowProjectless === true);
  const project = projectId && projectId !== NO_REPO_ID ? projects.find(p => p.id === projectId) ?? null : null;
  if (!project) {
    if (!projectless && !options.allowProjectless) {
      const agents = await agentPresets(paseo).catch(() => []);
      return {
        projects, project: null, providers: [],
        agents: agents.map(({ id, name, provider, model, modeId, thinkingOptionId, notes }) => ({ id, name, provider, model, modeId, thinkingOptionId, notes })),
      };
    }
    const catalogCwd = await managedCatalogDirectory();
    const [catalog, agents] = await Promise.all([providerCatalog(paseo, catalogCwd, budget(24_000)), agentPresets(paseo).catch(() => [])]);
    const providers = catalog.some(provider => provider.status === "loading") ? await providerCatalog(paseo, catalogCwd, budget(24_000), true) : catalog;
    return {
      projects, project: null, providers,
      agents: agents.map(({ id, name, provider, model, modeId, thinkingOptionId, notes }) => ({ id, name, provider, model, modeId, thinkingOptionId, notes })),
    };
  }
  absoluteDirectory(project.path);
  const [catalog, agents] = await Promise.all([providerCatalog(paseo, project.path, budget(24_000)), agentPresets(paseo)]);
  // Paseo starts providers lazily. A catalogue read while one was starting hides it for the whole TTL, and every
  // launch below needs a ready provider: read once more rather than fail on a half-filled list.
  const providers = catalog.some(provider => provider.status === "loading") ? await providerCatalog(paseo, project.path, budget(24_000), true) : catalog;
  return {
    projects, project, providers,
    agents: agents.map(({ id, name, provider, model, modeId, thinkingOptionId, notes }) => ({ id, name, provider, model, modeId, thinkingOptionId, notes })),
  };
}

export interface DefaultProviderSelection {
  providerId: string;
  modelId: string;
  modeId: string | null;
  thinkingOptionId: string | null;
  options?: Record<string, unknown>;
}

/** Resolves the ready provider, model, mode, thinking option, and preset options for a standalone launch. */
export async function defaultProvider(
  paseo: Paseo,
  providers: LaunchOptions["providers"],
  agents: LaunchOptions["agents"],
  profileId?: string,
): Promise<DefaultProviderSelection> {
  const explicit = profileId ? agents.find(agent => agent.id === profileId) : undefined;
  const providerReady = (agent: { provider: string }) =>
    providers.some(provider => provider.id === agent.provider && provider.status === "ready" && provider.models.length > 0);
  if (profileId && (!explicit || !providerReady(explicit))) {
    throw new Error(`Agent 配置不可用或未就绪：${profileId}`); // i18n-ignore
  }
  const preset = explicit ?? agents.find(providerReady) ?? null;
  const provider = preset
    ? providers.find(value => value.id === preset.provider && value.status === "ready" && value.models.length > 0)
    : providers.find(value => value.status === "ready" && value.models.length > 0);
  if (!provider) throw new Error("没有就绪的 Agent 配置，无法开始新设计"); // i18n-ignore
  const model = provider.models.find(value => value.id === preset?.model) ?? provider.models.find(value => value.isDefault) ?? provider.models[0]!;
  const modeId = preset?.modeId ?? provider.defaultModeId;
  const thinkingOptionId = model.thinkingOptions.some(value => value.id === preset?.thinkingOptionId)
    ? preset!.thinkingOptionId
    : model.defaultThinkingOptionId;
  const presetMeta = preset
    ? await agentPresets(paseo).then(list => list.find(agent => agent.id === preset.id)).catch(() => undefined)
    : undefined;
  return {
    providerId: provider.id,
    modelId: model.id,
    modeId,
    thinkingOptionId,
    ...(presetMeta?.options ? { options: presetMeta.options } : {}),
  };
}
