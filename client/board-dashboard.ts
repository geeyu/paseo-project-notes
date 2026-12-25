import { useRpc } from "@getpaseo/plugin/client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { readDashboardRpc, type BoardSnapshot } from "../shared/board";
import { currentLanguage } from "../shared/i18n";
import { queryKeys } from "./queries/keys";
import { mergeDashboard, patchDashboard, pollInterval, type DashboardData } from "./sync";

/** The shared dashboard query with incremental delta sync and visibility-aware polling. */
export function useBoardDashboard(hostId: string, visible: boolean) {
  const loadDashboard = useRpc(readDashboardRpc);
  const queryClient = useQueryClient();
  const language = currentLanguage();
  // Prefix matches `queryKeys.dashboard(hostId)` so shared `invalidateProjectNotesQueries` invalidates it cleanly.
  const queryKey = useMemo(() => [...queryKeys.dashboard(hostId), language] as const, [hostId, language]);
  const dashboard = useQuery({
    queryKey, retry: false, staleTime: 5_000, refetchOnWindowFocus: false, refetchIntervalInBackground: false,
    queryFn: async (): Promise<DashboardData> => {
      // The query cache is shared by every open view of this host: its revision describes exactly what they show.
      const before = queryClient.getQueryData<DashboardData>(queryKey);
      const known = before?.revision;
      const update = await loadDashboard({ ...(known ? { revision: known } : {}), ...(before?.pendingProjectIds?.length ? { refreshProjectIds: before.pendingProjectIds } : {}) });
      const current = queryClient.getQueryData<DashboardData>(queryKey);
      if (update.unchanged && !current) return mergeDashboard(undefined, await loadDashboard({}), Date.now());
      return mergeDashboard(current, update, Date.now(), before?.writeEpoch ?? 0);
    },
    refetchInterval: query => pollInterval(visible, query.state.data, Date.now()),
  });
  const wasVisible = useRef(visible);
  useEffect(() => {
    if (visible && !wasVisible.current) void dashboard.refetch({ cancelRefetch: false });
    wasVisible.current = visible;
  }, [visible, dashboard.refetch]);
  const patchBoard = useCallback((snapshot: BoardSnapshot) => {
    queryClient.setQueryData<DashboardData>(queryKey, current => patchDashboard(current, snapshot, Date.now()));
  }, [queryClient, queryKey]);
  return { dashboard, queryKey, patchBoard };
}
