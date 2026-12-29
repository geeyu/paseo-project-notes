import { LRUCache } from "lru-cache";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { t } from "../../shared/text";
import { paseoHostGateway } from "../paseo-host-gateway";

type PaseoApi = PluginHandlerContext["paseo"];

const TTL_MS = 30_000;
const cache = new LRUCache<string, { directory: string; at: number }>({ max: 200, ttl: TTL_MS });

/** The workspace's directory on this host, asked of the daemon via `PaseoHostGateway` rather than trusted from the app. */
export async function workspaceRoot(paseo: PaseoApi, workspaceId: string): Promise<string> {
  // A design opened inside the project plugin names its folder directly; no daemon lookup is needed.
  if (workspaceId.startsWith("pn:")) return workspaceId;
  const cached = cache.get(workspaceId);
  if (cached && Date.now() - cached.at < TTL_MS) return cached.directory;

  const directory = await paseoHostGateway.resolveWorkspaceCwd(paseo, workspaceId, {
    includeDaemonFallback: true,
  });

  if (!directory) {
    throw new Error(t("boot.spaceMissingGeneric"));
  }
  cache.set(workspaceId, { directory, at: Date.now() });
  return directory;
}

