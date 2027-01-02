import { queryKeys } from "../queries/keys";

export { readDashboardRpc as canvasReadDashboardRpc } from "../../shared/board";
export { designLibraryUpdateMetaRpc as canvasUpdateDesignMetaRpc } from "../../shared/report-rpc";
export { readTaxonomyRpc as canvasReadPoolsRpc } from "../../shared/taxonomy";

const CANVAS_META_PREFIXES = ["designs", "design", "canvas-design", "task-context", "space-inbox", "chat-footer", "chat-footer-design"] as const;

export type CachedDashboardSnapshot = {
  boards?: Array<{ items?: Array<{ id?: string; title?: string; kind?: string; deletedAt?: string | null; status?: string }> }>;
};

/**
 * Reads the warm dashboard cache regardless of the trailing locale segment (`[...queryKeys.dashboard(hostId), lang]`).
 * Falls back to exact `getQueryData` when running under minimal unit-test query-client mocks.
 */
export function readCachedDashboard(
  qc: {
    getQueriesData?: <T = unknown>(filters: { queryKey: readonly unknown[] }) => Array<[readonly unknown[], T | undefined]>;
    getQueryData?: <T = unknown>(queryKey: readonly unknown[]) => T | undefined;
  },
  hostId: string,
): CachedDashboardSnapshot | undefined {
  const prefix = queryKeys.dashboard(hostId);
  if (typeof qc.getQueriesData === "function") {
    const entries = qc.getQueriesData<CachedDashboardSnapshot>({ queryKey: prefix });
    for (const [, data] of entries) {
      if (data && Array.isArray(data.boards)) return data;
    }
  }
  return qc.getQueryData?.<CachedDashboardSnapshot>(prefix);
}

export function invalidateCanvasMetaQueries(
  qc: { invalidateQueries(opts: { queryKey: readonly unknown[] }): Promise<unknown> },
  hostId: string,
  includeDashboard = false,
) {
  const keys: (readonly unknown[])[] = CANVAS_META_PREFIXES.map((k) => ["project-notes", k, hostId]);
  if (includeDashboard) keys.push(queryKeys.dashboard(hostId));
  return Promise.all(keys.map((queryKey) => qc.invalidateQueries({ queryKey })));
}
