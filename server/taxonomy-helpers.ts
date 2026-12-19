import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { boardProjects, type ProjectDirectory } from "./dashboard";
import { INBOX_PROJECT_ID } from "../shared/schema";
import { countActiveTasksForSpace } from "./lifecycle";
import type { LaunchService } from "./launch";
import type { SpacesService } from "./spaces";
import type { BoardStore } from "./store";
import { t } from "../shared/text";
import type { SpaceEntry } from "../shared/spaces";
import type { WorkflowStore } from "./workflows";

type Paseo = PluginHandlerContext["paseo"];

/** Legacy board pools and Space cleanup shared by the taxonomy RPC handlers. */
export function createTaxonomyHelpers(deps: {
  store: BoardStore;
  projects: ProjectDirectory;
  workflows: WorkflowStore;
  launches: LaunchService;
  spaces: SpacesService;
}) {
  // A board older than the library becomes a pool with its Paseo project's name, so no note is orphaned.
  const legacyPools = async (paseo: Paseo) => {
    const [snapshots, listed] = await Promise.all([deps.store.readAll().catch(() => []), deps.projects.list(paseo).catch(() => [])]);
    const names = new Map(boardProjects(listed).map(project => [project.id, project.name]));
    // The inbox always exists, even before the first board file, so the first task has a home.
    return [{ id: INBOX_PROJECT_ID, name: t("serverStore.inbox") }, ...snapshots.map(snapshot => ({ id: snapshot.projectId, name: names.get(snapshot.projectId) ?? t("serverStore.historicalProject", { id: snapshot.projectId.slice(0, 12) }) }))];
  };
  const removeUnusedSpaces = async (paseo: Paseo, reasonFor: (entry: SpaceEntry) => string | null) => {
    const [boards, config, { records }, file] = await Promise.all([
      deps.store.readAll(), deps.workflows.read().then(read => read.config), deps.launches.records(), deps.spaces.read(),
    ]);
    for (const entry of Object.values(file.entries)) {
      const reason = reasonFor(entry);
      if (!reason) continue;
      const linked = new Set(records.filter(record => record.workspaceId === entry.workspaceId && record.itemId).map(record => record.itemId!));
      if (countActiveTasksForSpace(entry, boards, config.space.mode, linked) > 0) continue;
      const pages = records.filter(record => record.workspaceId === entry.workspaceId && record.agentId && !record.bound).length;
      try { await deps.spaces.purgeSpace(paseo, entry, reason, pages); }
      catch (error) { console.warn(`[project-notes] clearing Space ${entry.key} failed: ${error instanceof Error ? error.message : String(error)}`); }
    }
  };
  return { legacyPools, removeUnusedSpaces };
}
