import { queryKeys } from "../queries/keys";

export { readDashboardRpc as canvasReadDashboardRpc } from "../../shared/board";
export { designLibraryUpdateMetaRpc as canvasUpdateDesignMetaRpc } from "../../shared/report-rpc";
export { readTaxonomyRpc as canvasReadPoolsRpc } from "../../shared/taxonomy";

const CANVAS_META_PREFIXES = ["designs", "design", "canvas-design", "task-context", "space-inbox", "chat-footer", "chat-footer-design"] as const;

export function invalidateCanvasMetaQueries(
  qc: { invalidateQueries(opts: { queryKey: readonly unknown[] }): Promise<unknown> },
  hostId: string,
  includeDashboard = false,
) {
  const keys: (readonly unknown[])[] = CANVAS_META_PREFIXES.map((k) => ["project-notes", k, hostId]);
  if (includeDashboard) keys.push(queryKeys.dashboard(hostId));
  return Promise.all(keys.map((queryKey) => qc.invalidateQueries({ queryKey })));
}
