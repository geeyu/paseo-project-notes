import { LRUCache } from "lru-cache";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { t } from "../../shared/text";
import { fetchDaemonWorkspace } from "../daemon-rpc";

type PaseoApi = PluginHandlerContext["paseo"];

const TTL_MS = 30_000;
const cache = new LRUCache<string, { directory: string; at: number }>({ max: 200, ttl: TTL_MS });

/** The workspace's directory on this host, asked of the daemon rather than trusted from the app. */
export async function workspaceRoot(paseo: PaseoApi, workspaceId: string): Promise<string> {
  // A design opened inside the project plugin names its folder directly; no daemon lookup is needed.
  if (workspaceId.startsWith("pn:")) return workspaceId;
  const cached = cache.get(workspaceId);
  if (cached && Date.now() - cached.at < TTL_MS) return cached.directory;

  let directory: string | null = null;
  try {
    const handle = paseo.workspaces.ref(workspaceId);
    const refreshed = await handle.refresh().catch(() => null);
    const refreshedDir =
      refreshed && typeof refreshed === "object"
        ? ((refreshed as { workspaceDirectory?: string | null; directory?: string | null }).workspaceDirectory
          ?? (refreshed as { directory?: string | null }).directory
          ?? null)
        : null;
    directory =
      (typeof handle.directory === "string" && handle.directory.trim() ? handle.directory.trim() : null)
      ?? (typeof refreshedDir === "string" && refreshedDir.trim() ? refreshedDir.trim() : null);
  } catch {
    directory = null;
  }

  if (!directory) {
    const daemonSnap = await fetchDaemonWorkspace(workspaceId).catch(() => null);
    if (daemonSnap?.workspaceDirectory) {
      directory = daemonSnap.workspaceDirectory;
    }
  }

  if (!directory) {
    throw new Error(t("boot.spaceMissingGeneric"));
  }
  cache.set(workspaceId, { directory, at: Date.now() });
  return directory;
}

