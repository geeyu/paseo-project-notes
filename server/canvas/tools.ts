import { readFile } from "node:fs/promises";
import path from "node:path";
import type { AgentToolDefinition } from "@getpaseo/plugin/server";
import type { LinkStore } from "../links";
import type { WorkspaceStateBus } from "../state-bus";
import { PLUGIN_ID } from "../store";

type PluginConfigReader = {
  config?: {
    get?: () => Promise<{ config?: { plugins?: Record<string, { path?: string } | undefined> } }>;
  };
};

/** Resolves the plugin installation directories recorded in daemon config so runtime native modules resolve locally. */
export async function resolvePluginDirs(paseo: PluginConfigReader | null | undefined): Promise<string[]> {
  const config = await paseo?.config?.get?.().then((result) => result?.config, () => null);
  const plugins = config?.plugins;
  if (!plugins) return [];
  const dirs: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string | undefined) => {
    const trimmed = raw?.trim();
    if (!trimmed) return;
    const resolved = path.resolve(trimmed);
    if (seen.has(resolved)) return;
    seen.add(resolved);
    dirs.push(resolved);
  };
  add(plugins[PLUGIN_ID]?.path);
  for (const [id, entry] of Object.entries(plugins)) {
    if (id === PLUGIN_ID) continue;
    const dir = entry?.path?.trim();
    if (!dir) continue;
    const resolved = path.resolve(dir);
    if (seen.has(resolved)) continue;
    const manifest = await readFile(path.join(resolved, "paseo-plugin.json"), "utf8")
      .then((raw) => JSON.parse(raw) as { id?: unknown })
      .catch(() => null);
    if (manifest?.id === PLUGIN_ID) add(resolved);
  }
  return dirs;
}

export interface CreateDesignToolsOptions {
  now?: () => number;
  stateBus?: WorkspaceStateBus;
  links?: Pick<LinkStore, "snapshotIndex">;
}

/**
 * Legacy 9 canvas alias tools have been retired in favor of the unified 12 admin/design tools
 * (`design_create`, `design_mutate`, `design_check`, `design_transition`, `design_share`, `pm_query`, `pm_get`).
 */
export function createDesignTools(
  _nowOrOptions: (() => number) | CreateDesignToolsOptions = Date.now,
  _maybeOptions?: Omit<CreateDesignToolsOptions, "now">,
): AgentToolDefinition[] {
  return [];
}
