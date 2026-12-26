import { useRpc } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { INBOX_PROJECT_ID } from "../shared/board";
import { currentLanguage } from "../shared/i18n";
import { NO_REPO_ID } from "../shared/launch";
import type { SpaceEntry, SpacePage, SpacePanelSpace } from "../shared/spaces";
import { t } from "../shared/text";
import { stageKind, workflowsReadRpc, type SpaceConfig } from "../shared/workflows";

/** The Space policy (`space.mode` / `isolation` / `concurrent`) used by bindings and task helpers. */
export function useSpaceConfig(hostId: string, enabled = true): SpaceConfig | null {
  const read = useRpc(workflowsReadRpc);
  const query = useQuery({
    queryKey: ["project-notes", "workflows", hostId, currentLanguage()],
    queryFn: () => read({}),
    enabled,
    retry: false,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
  return query.data?.config.space ?? null;
}

/** `pool:<id>` / `repo:<id>` under the configured mode; null when Space is per-task. */
export function spaceKeyForNote(
  mode: SpaceConfig["mode"],
  note: { poolId?: string | null; projectId?: string | null; repoId?: string | null },
): string | null {
  if (mode === "per-task") return null;
  if (mode === "per-pool") {
    const poolId = note.poolId ?? note.projectId;
    if (!poolId || poolId === NO_REPO_ID) return null;
    return `pool:${poolId}`;
  }
  const repoId = note.repoId ?? note.projectId;
  if (!repoId || repoId === NO_REPO_ID || repoId === INBOX_PROJECT_ID) return null;
  return `repo:${repoId}`;
}

/** The Space a note belongs to: bound key first, then the Space that already holds one of its pages. */
export function spaceOfNote(
  spaces: readonly SpacePanelSpace[],
  mode: SpaceConfig["mode"],
  note: { id: string; poolId?: string | null; projectId?: string | null; repoId?: string | null },
): SpacePanelSpace | undefined {
  const key = spaceKeyForNote(mode, note);
  return (key ? spaces.find(space => space.entry.key === key) : undefined)
    ?? spaces.find(space => space.pages.some(page => page.itemId === note.id) || space.tasks.some(task => task.itemId === note.id));
}

export type PagePhase = "running" | "queued" | "failed" | "waiting" | "idle" | "archived" | "ended";

/** One page's visible state from its live directory status and the launch record. */
export function pagePhase(page: SpacePage): PagePhase {
  if (page.stage === "queued" || page.queued) return "queued";
  if (page.archivedAt) return "archived";
  if (page.liveStatus === "running" || page.liveStatus === "initializing") return "running";
  if (page.liveStatus === "error" || page.stage === "rejected") return "failed";
  if (page.liveStatus === "closed") return "ended";
  if (page.liveStatus === "idle" || page.liveStatus === "done") return "idle";
  if (page.stage === "started") return "idle";
  return "waiting";
}

/** The page's role: design stages are the ones that read / write the design canvas. */
export function pageRole(page: Pick<SpacePage, "workflowStage" | "defId" | "bound">): "design" | "implement" | "page" {
  if (page.bound) return "page";
  const kind = stageKind(page.workflowStage, undefined, page.defId);
  return kind === "design" || kind === "implement" ? kind : "page";
}

export function pageRoleLabel(page: Pick<SpacePage, "workflowStage" | "defId" | "bound">): string {
  const role = pageRole(page);
  return role === "design" ? t("spacePanelUi.roleDesign") : role === "implement" ? t("spacePanelUi.roleImplement") : t("spacePanelUi.rolePage");
}

/** The card pill for a note's most important page: running > queued > failed > waiting > idle. */
export function notePagePill(
  space: SpacePanelSpace | undefined,
  itemId: string,
): { stage: string; status: string; queuedPosition?: number } | null {
  const pages = space?.pages.filter(page => page.itemId === itemId) ?? [];
  if (!pages.length) return null;
  const rank: Record<PagePhase, number> = { running: 0, queued: 1, failed: 2, waiting: 3, idle: 4, ended: 5, archived: 6 };
  const ranked = pages
    .map(page => ({ page, phase: pagePhase(page) }))
    .sort((a, b) => rank[a.phase] - rank[b.phase] || (b.page.at ?? "").localeCompare(a.page.at ?? ""));
  const best = ranked[0]!;
  const queuedPages = (space?.pages ?? [])
    .filter(page => pagePhase(page) === "queued")
    .sort((a, b) => (a.at ?? "").localeCompare(b.at ?? ""));
  const queuedAt = best.phase === "queued" ? queuedPages.findIndex(page => page.launchId === best.page.launchId) + 1 : 0;
  return {
    stage: pageRoleLabel(best.page),
    status: best.phase === "queued" ? "queued" : best.phase,
    ...(queuedAt > 0 ? { queuedPosition: queuedAt } : {}),
  };
}

/** Archive log reason labels; `tasks-finished` is the automatic task-linked reason. */
export function spaceLogReason(reason: string): string {
  switch (reason) {
    case "tasks-finished": return t("spacePanelUi.reasonTasksFinished");
    case "manual-close": return t("spacePanelUi.reasonManualClose");
    case "pool-deleted": return t("spacePanelUi.reasonPoolDeleted");
    case "repo-unbound": return t("spacePanelUi.reasonRepoUnbound");
    default: return t("spacePanelUi.reasonOther");
  }
}

/** Space mode labels for the policy (`space.mode`). */
export function spaceModeLabel(mode: SpaceConfig["mode"] | null | undefined): string {
  switch (mode) {
    case "per-pool": return t("spacePanelUi.modePerPool");
    case "per-repo": return t("spacePanelUi.modePerRepo");
    case "per-task": return t("spacePanelUi.modePerTask");
    default: return t("spacePanelUi.modeUnknown");
  }
}

/** Isolation labels for a Space entry. */
export function spaceIsolationLabel(isolation: SpaceEntry["isolation"] | null | undefined): string {
  return isolation === "worktree" ? t("spacePanelUi.isolationWorktree") : t("spacePanelUi.isolationLocal");
}
