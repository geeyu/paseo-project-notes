import type { SpacePage, SpacePanelSpace } from "../shared/spaces";
import { t } from "../shared/text";
import { stageKind } from "../shared/workflows";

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
