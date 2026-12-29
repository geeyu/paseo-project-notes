import { useRpc } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { readDashboardRpc } from "../shared/board";
import { currentLanguage } from "../shared/i18n";
import { queryKeys, usePluginQueryClient } from "./queries/keys";
import { mergeDashboard, patchDashboard, pollInterval, type BoardPatchInput, type DashboardData } from "./sync";

export interface UseBoardDashboardOptions {
  /** Whether to include trashed items (enabled while Archive/Trash panel is open). Defaults to false. */
  includeTrash?: boolean;
  /** True only when a live `watchWorkspaceStateSub` push stream is active; pauses fallback 8s/30s polling. */
  liveConnected?: boolean;
}

/** The shared dashboard query with summary projection, incremental delta sync, and push-aware polling. */
export function useBoardDashboard(hostId: string, visible: boolean, options?: UseBoardDashboardOptions) {
  const loadDashboard = useRpc(readDashboardRpc);
  const queryClient = usePluginQueryClient();
  const language = currentLanguage();
  const includeTrash = Boolean(options?.includeTrash);
  const liveConnected = Boolean(options?.liveConnected);
  const includeTrashRef = useRef(includeTrash);
  includeTrashRef.current = includeTrash;
  const liveConnectedRef = useRef(liveConnected);
  liveConnectedRef.current = liveConnected;
  const skipRevisionOnceRef = useRef(false);
  const lastFetchedTrashRef = useRef(false);

  // Prefix matches `queryKeys.dashboard(hostId)` so shared `invalidateProjectNotesQueries` invalidates it cleanly.
  const queryKey = useMemo(() => [...queryKeys.dashboard(hostId), language] as const, [hostId, language]);
  const dashboard = useQuery({
    queryKey, retry: false, staleTime: 5_000, refetchOnWindowFocus: false, refetchIntervalInBackground: false,
    queryFn: async (): Promise<DashboardData> => {
      // The query cache is shared by every open view of this host: its revision describes exactly what they show.
      const before = queryClient.getQueryData<DashboardData>(queryKey);
      const wantTrash = includeTrashRef.current;
      const forceFullForTrash = skipRevisionOnceRef.current || (wantTrash && !lastFetchedTrashRef.current);
      skipRevisionOnceRef.current = false;
      const known = forceFullForTrash ? undefined : before?.revision;
      const update = await loadDashboard({
        ...(known ? { revision: known } : {}),
        ...(!forceFullForTrash && before?.pendingProjectIds?.length ? { refreshProjectIds: before.pendingProjectIds } : {}),
        projection: "summary",
        includeTrash: wantTrash,
      });
      lastFetchedTrashRef.current = wantTrash;
      const current = queryClient.getQueryData<DashboardData>(queryKey);
      if (update.unchanged && !current) {
        return mergeDashboard(undefined, await loadDashboard({ projection: "summary", includeTrash: wantTrash }), Date.now());
      }
      return mergeDashboard(current, update, Date.now(), before?.writeEpoch ?? 0);
    },
    refetchInterval: query => (liveConnectedRef.current ? false : pollInterval(visible, query.state.data, Date.now())),
  });
  const wasVisible = useRef(visible);
  useEffect(() => {
    if (visible && !wasVisible.current) void dashboard.refetch({ cancelRefetch: false });
    wasVisible.current = visible;
  }, [visible, dashboard.refetch]);
  const prevIncludeTrash = useRef(includeTrash);
  useEffect(() => {
    if (includeTrash && !prevIncludeTrash.current) {
      skipRevisionOnceRef.current = true;
      void dashboard.refetch({ cancelRefetch: false });
    }
    prevIncludeTrash.current = includeTrash;
  }, [includeTrash, dashboard.refetch]);
  const patchBoard = useCallback((patch: BoardPatchInput) => {
    queryClient.setQueryData<DashboardData>(queryKey, current => patchDashboard(current, patch, Date.now()));
  }, [queryClient, queryKey]);
  return { dashboard, queryKey, patchBoard };
}
