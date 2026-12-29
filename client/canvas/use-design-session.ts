import * as paseoClient from "@getpaseo/plugin/client";
import { QueryClient, QueryClientContext, useQuery } from "@tanstack/react-query";
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { DesignWorkflowFile } from "../../shared/canvas/design";
import { getDesign, getDesignVersion, watchDesign, type DesignView } from "../../shared/canvas/rpc";
import { queryKeys } from "../queries/keys";
import { useForeground } from "../use-foreground";
import type { CallRpc } from "./types";

const DEFAULT_POLL_INTERVAL_MS = 4000;
const FALLBACK_POLL_INTERVAL_MS = 10_000;
const MAX_BACKOFF_POLL_MS = 60_000;
const SUBSCRIPTION_CONNECT_GRACE_MS = 8000;
const CANVAS_GC_TIME_MS = 3 * 60 * 1000;
const VERSION_STALE_TIME_MS = 5 * 60 * 1000;

function safeClientExport<K extends keyof typeof paseoClient>(name: K): (typeof paseoClient)[K] | undefined {
  try {
    return paseoClient[name];
  } catch {
    return undefined;
  }
}

const exportedUseSubscription = safeClientExport("useSubscription");
const rawUseDesignSubscription = typeof exportedUseSubscription === "function"
  ? exportedUseSubscription
  : null;

interface WatchDesignHookParams {
  active: boolean;
  workspaceId: string;
  slug: string | null;
  onVersion(version: string): void;
}

interface WatchDesignHookState {
  supported: boolean;
  live: boolean;
}

const INERT_WATCH_INPUT = { workspaceId: "" } as const;

function useWatchDesignBound(params: WatchDesignHookParams): WatchDesignHookState {
  const { active, workspaceId, slug, onVersion } = params;
  const activeRef = useRef(active);
  activeRef.current = active;
  const onVersionRef = useRef(onVersion);
  onVersionRef.current = onVersion;
  const [degraded, setDegraded] = useState(false);

  const subInput = useMemo(
    () => (active && workspaceId && slug ? { workspaceId, slug } : INERT_WATCH_INPUT),
    [active, workspaceId, slug],
  );

  const handleEvent = useCallback((event: { type: "changed"; version: string } | { type: "error"; message: string }) => {
    if (!activeRef.current) return;
    if (event.type === "changed") {
      setDegraded(false);
      onVersionRef.current(event.version);
    } else if (event.type === "error") {
      setDegraded(true);
    }
  }, []);

  const subState = rawUseDesignSubscription!(watchDesign, subInput, handleEvent) as
    | { status?: "connecting" | "live" | "closed" | "error" }
    | undefined;
  const status = subState?.status;

  useEffect(() => {
    if (!active || !workspaceId || !slug) {
      setDegraded(false);
      return;
    }
    if (status === "live") {
      setDegraded(false);
      return;
    }
    if (status === "error" || status === "closed") {
      setDegraded(true);
      return;
    }
    // Connecting: allow a brief grace period before falling back to 10s polling.
    const timer = setTimeout(() => {
      setDegraded(true);
    }, SUBSCRIPTION_CONNECT_GRACE_MS);
    return () => clearTimeout(timer);
  }, [active, workspaceId, slug, status]);

  return {
    supported: true,
    live: active && !degraded && status !== "error" && status !== "closed",
  };
}

function useWatchDesignNoop(_params: WatchDesignHookParams): WatchDesignHookState {
  return { supported: false, live: false };
}

const useWatchDesign = rawUseDesignSubscription ? useWatchDesignBound : useWatchDesignNoop;

/** Normalizes optional host ids so every canvas query key and invalidation stays scoped to a single host. */
export function resolveCanvasHostId(hostId?: string | null): string {
  return hostId?.trim() || "default";
}

/** Invalidates design library and status caches strictly for `hostId`. */
export async function invalidateDesignLibraryForHost(
  queryClient: QueryClient,
  hostId?: string | null,
): Promise<void> {
  const resolvedHostId = resolveCanvasHostId(hostId);
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: ["project-notes", "designs", resolvedHostId] }),
    queryClient.invalidateQueries({ queryKey: ["project-notes", "design", resolvedHostId] }),
  ]);
}

/** Invalidates exported report/share caches strictly for `hostId`. */
export async function invalidateDesignReportsForHost(
  queryClient: QueryClient,
  hostId?: string | null,
): Promise<void> {
  const resolvedHostId = resolveCanvasHostId(hostId);
  await queryClient.invalidateQueries({ queryKey: queryKeys.reportExports(resolvedHostId) });
}

/** Invalidates a single canvas design session and optionally its host-scoped library and export caches. */
export async function invalidateDesignSession(
  queryClient: QueryClient,
  hostId: string | null | undefined,
  workspaceId: string,
  slug: string,
  opts?: { includeLibrary?: boolean; includeReports?: boolean },
): Promise<void> {
  const resolvedHostId = resolveCanvasHostId(hostId);
  const tasks: Promise<unknown>[] = [
    queryClient.invalidateQueries({ queryKey: queryKeys.canvasDesign(resolvedHostId, workspaceId, slug) }),
  ];
  if (opts?.includeLibrary !== false) {
    tasks.push(invalidateDesignLibraryForHost(queryClient, resolvedHostId));
  }
  if (opts?.includeReports) {
    tasks.push(invalidateDesignReportsForHost(queryClient, resolvedHostId));
  }
  await Promise.all(tasks);
}

/** Applies an in-place update to the cached live `DesignView` for `(hostId, workspaceId, slug)`. */
export function updateDesignSessionCache(
  queryClient: QueryClient,
  hostId: string | null | undefined,
  workspaceId: string,
  slug: string,
  updater: (previous: DesignView) => DesignView,
): DesignView | undefined {
  const resolvedHostId = resolveCanvasHostId(hostId);
  return queryClient.setQueryData<DesignView>(
    queryKeys.canvasDesign(resolvedHostId, workspaceId, slug),
    (previous) => (previous ? updater(previous) : previous),
  );
}

/** Updates only the comments array of a cached live `DesignView` and returns the new list when present. */
export function updateDesignCommentsCache(
  queryClient: QueryClient,
  hostId: string | null | undefined,
  workspaceId: string,
  slug: string,
  updater: (comments: DesignView["comments"]) => DesignView["comments"],
): DesignView["comments"] | null {
  let nextComments: DesignView["comments"] | null = null;
  updateDesignSessionCache(queryClient, hostId, workspaceId, slug, (previous) => {
    nextComments = updater(previous.comments);
    return { ...previous, comments: nextComments };
  });
  return nextComments;
}

/** Updates only the workflow snapshot of a cached live `DesignView` when its slug matches. */
export function updateDesignWorkflowCache(
  queryClient: QueryClient,
  hostId: string | null | undefined,
  workspaceId: string,
  slug: string,
  workflow: DesignWorkflowFile,
): void {
  updateDesignSessionCache(queryClient, hostId, workspaceId, slug, (previous) =>
    previous.slug === slug ? { ...previous, workflow } : previous,
  );
}

export interface UseDesignSessionOptions {
  hostId?: string | null;
  workspaceId: string;
  slug: string | null | undefined;
  callRpc: CallRpc;
  enabled?: boolean;
  /** Optional historical baseline version or revision snapshot id to fetch read-only. */
  version?: string | null;
  /** Whether to fetch the live working design document (set false for version-only readers like DesktopCompare). */
  includeLive?: boolean;
  /** Enables lightweight background version polling for live working designs. */
  poll?: boolean;
  /** Polling interval in milliseconds when `poll` is true. Defaults to 4000ms. */
  pollIntervalMs?: number;
  /** Fired when background polling observes a newer version and finishes refreshing the live design. */
  onRemoteUpdate?(next: DesignView): void;
}

export interface DesignSessionResult {
  hostId: string;
  designKey: ReturnType<typeof queryKeys.canvasDesign>;
  versionKey: ReturnType<typeof queryKeys.canvasDesignVersion> | null;
  /** Live working design view (independent of any selected historical version preview). */
  view: DesignView | null;
  /** Historical baseline or revision snapshot view when `version` is selected. */
  versionView: DesignView | null;
  /** Active view to render: `versionView` when `version` is selected, otherwise `view`. */
  displayedView: DesignView | null;
  isPending: boolean;
  isError: boolean;
  error: unknown;
  isVersionPending: boolean;
  isVersionError: boolean;
  versionError: unknown;
  /** Forces a fresh fetch of the live design document. */
  refetch(): Promise<DesignView | null>;
  /** Refreshes the live design, starting with a cheap version check unless `force` is true. */
  refreshLive(options?: { force?: boolean; slug?: string }): Promise<DesignView | null>;
  /** Forces a fresh fetch of the active historical version snapshot. */
  refetchVersion(): Promise<DesignView | null>;
  /** Optimistic / in-place cache updater for the live design document. */
  setLiveData(updater: (previous: DesignView | null) => DesignView | null, targetSlug?: string): void;
  /** Optimistic / in-place comment list updater returning the updated comment array when cached. */
  updateComments(updater: (comments: DesignView["comments"]) => DesignView["comments"]): DesignView["comments"] | null;
  /** Optimistic / in-place workflow updater. */
  updateWorkflow(workflow: DesignWorkflowFile, targetSlug?: string): void;
  /** Host-scoped invalidation for this session and optional sibling caches. */
  invalidate(opts?: { includeLibrary?: boolean; includeReports?: boolean }): Promise<void>;
}

/**
 * Shared design-canvas data session used by both Desktop (workbench, compare) and Mobile viewers.
 * Uses TanStack Query with `hostId`-scoped query keys whenever a `QueryClientProvider` is mounted,
 * and falls back cleanly to local request state when standalone lightweight tests render without one.
 */
export function useDesignSession({
  hostId,
  workspaceId,
  slug,
  callRpc,
  enabled = true,
  version = null,
  includeLive = true,
  poll = false,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  onRemoteUpdate,
}: UseDesignSessionOptions): DesignSessionResult {
  const resolvedHostId = resolveCanvasHostId(hostId);
  const activeSlug = slug?.trim() || null;
  const activeVersion = version?.trim() || null;

  const contextClient = useContext(QueryClientContext);
  const useTanStack = Boolean(contextClient);

  // Component-scoped inert QueryClient allocated only when rendered outside a QueryClientProvider.
  // All useQuery hooks stay disabled in that mode, and the client is cleared on unmount (zero leaks).
  const inertClientRef = useRef<QueryClient | null>(null);
  if (!contextClient && !inertClientRef.current) {
    inertClientRef.current = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
  }
  useEffect(() => () => {
    inertClientRef.current?.clear();
    inertClientRef.current = null;
  }, []);
  const queryClient = contextClient ?? inertClientRef.current!;

  const designKey = useMemo(
    () => queryKeys.canvasDesign(resolvedHostId, workspaceId, activeSlug ?? ""),
    [resolvedHostId, workspaceId, activeSlug],
  );
  const pollKey = useMemo(() => [...designKey, "version"] as const, [designKey]);
  const versionKey = useMemo(
    () => (activeVersion ? queryKeys.canvasDesignVersion(resolvedHostId, workspaceId, activeSlug ?? "", activeVersion) : null),
    [resolvedHostId, workspaceId, activeSlug, activeVersion],
  );
  const queryVersionKey = useMemo(
    () => queryKeys.canvasDesignVersion(resolvedHostId, workspaceId, activeSlug ?? "", activeVersion ?? ""),
    [resolvedHostId, workspaceId, activeSlug, activeVersion],
  );

  const foreground = useForeground();
  const liveEnabled = Boolean(enabled && includeLive && activeSlug);
  const versionEnabled = Boolean(enabled && activeSlug && activeVersion);
  // Pause background version polling / subscriptions when viewing a historical baseline snapshot.
  const syncEnabled = Boolean(liveEnabled && poll && foreground && !activeVersion);

  const onRemoteUpdateRef = useRef(onRemoteUpdate);
  onRemoteUpdateRef.current = onRemoteUpdate;
  const activeSlugRef = useRef(activeSlug);
  activeSlugRef.current = activeSlug;

  // --- TanStack Query mode (production & all QueryClientProvider-wrapped surfaces) ---
  const liveQuery = useQuery<DesignView>(
    {
      queryKey: designKey,
      queryFn: () => callRpc(getDesign, { workspaceId, slug: activeSlug! }),
      enabled: useTanStack && liveEnabled,
      gcTime: CANVAS_GC_TIME_MS,
      retry: false,
      refetchOnWindowFocus: false,
    },
    queryClient,
  );

  const [pushedVersion, setPushedVersion] = useState<{ token: string; version: string } | null>(null);
  const [pollFailures, setPollFailures] = useState(0);
  const watchState = useWatchDesign({
    active: syncEnabled,
    workspaceId,
    slug: activeSlug,
    onVersion: useCallback(
      (nextVersion: string) => {
        setPushedVersion({ token: `${resolvedHostId}:${workspaceId}:${activeSlugRef.current ?? ""}`, version: nextVersion });
      },
      [resolvedHostId, workspaceId],
    ),
  });

  // Disable polling completely while a live `watchDesign` push subscription is healthy.
  const pollEnabled = syncEnabled && !watchState.live;
  const basePollMs = watchState.supported ? Math.max(pollIntervalMs, FALLBACK_POLL_INTERVAL_MS) : pollIntervalMs;
  const effectivePollMs = Math.min(MAX_BACKOFF_POLL_MS, basePollMs * Math.pow(2, Math.min(pollFailures, 3)));

  useEffect(() => {
    setPollFailures(0);
    setPushedVersion(null);
  }, [resolvedHostId, workspaceId, activeSlug, watchState.live]);

  // Defer the first background version poll by one interval so mounting does not fire
  // a redundant `getDesignVersion` concurrently with the initial `getDesign` at t=0.
  const hasLiveData = Boolean(liveQuery.data);
  const [pollArmed, setPollArmed] = useState(false);
  useEffect(() => {
    setPollArmed(false);
    if (!useTanStack || !pollEnabled || !hasLiveData) return;
    const timer = setTimeout(() => {
      setPollArmed(true);
    }, effectivePollMs);
    return () => clearTimeout(timer);
  }, [useTanStack, pollEnabled, hasLiveData, resolvedHostId, workspaceId, activeSlug, effectivePollMs]);

  const pollQueryActive = useTanStack && pollEnabled && hasLiveData && pollArmed;

  const pollQuery = useQuery<{ version: string }>(
    {
      queryKey: pollKey,
      queryFn: async () => {
        try {
          const result = await callRpc(getDesignVersion, { workspaceId, slug: activeSlug! });
          setPollFailures((prev) => (prev === 0 ? prev : 0));
          return result;
        } catch (err) {
          setPollFailures((prev) => Math.min(prev + 1, 3));
          throw err;
        }
      },
      enabled: pollQueryActive,
      retry: false,
      refetchOnMount: false,
      refetchInterval: pollQueryActive ? effectivePollMs : false,
      refetchIntervalInBackground: false,
      refetchOnWindowFocus: false,
    },
    queryClient,
  );

  const versionQuery = useQuery<DesignView>(
    {
      queryKey: queryVersionKey,
      queryFn: () => callRpc(getDesign, { workspaceId, slug: activeSlug!, baselineVersion: activeVersion! }),
      enabled: useTanStack && versionEnabled,
      retry: false,
      staleTime: VERSION_STALE_TIME_MS,
      gcTime: CANVAS_GC_TIME_MS,
      refetchOnWindowFocus: false,
    },
    queryClient,
  );

  const liveRefetchRef = useRef(liveQuery.refetch);
  liveRefetchRef.current = liveQuery.refetch;
  const versionRefetchRef = useRef(versionQuery.refetch);
  versionRefetchRef.current = versionQuery.refetch;

  const currentScopeToken = `${resolvedHostId}:${workspaceId}:${activeSlug ?? ""}`;
  const remoteSignalVersion =
    pushedVersion && pushedVersion.token === currentScopeToken
      ? pushedVersion.version
      : pollQuery.data?.version;

  const appliedVersionRef = useRef<string | null>(null);
  useEffect(() => {
    if (!useTanStack || !liveEnabled || !activeSlug) return;
    const remote = remoteSignalVersion;
    if (!remote) return;
    const token = `${resolvedHostId}:${workspaceId}:${activeSlug}:${remote}`;
    if (liveQuery.data?.version === remote) {
      appliedVersionRef.current = token;
      return;
    }
    if (liveQuery.isPending || liveQuery.isFetching) return;
    if (appliedVersionRef.current === token && !liveQuery.isError) return;
    const hadLoaded = Boolean(liveQuery.data);
    appliedVersionRef.current = token;
    void liveRefetchRef.current().then((result) => {
      if (result.isError) {
        if (appliedVersionRef.current === token) appliedVersionRef.current = null;
      } else if (hadLoaded && result.data) {
        onRemoteUpdateRef.current?.(result.data);
      }
    });
  }, [
    useTanStack,
    liveEnabled,
    resolvedHostId,
    workspaceId,
    activeSlug,
    remoteSignalVersion,
    pollQuery.dataUpdatedAt,
    liveQuery.data,
    liveQuery.isPending,
    liveQuery.isFetching,
    liveQuery.isError,
  ]);

  // --- Lightweight standalone fallback (only active when no QueryClientProvider exists) ---
  const [fallbackLive, setFallbackLive] = useState<{ slug: string; view: DesignView } | null>(null);
  const [fallbackLiveLoading, setFallbackLiveLoading] = useState(false);
  const [fallbackLiveError, setFallbackLiveError] = useState<unknown>(null);
  const [fallbackVersion, setFallbackVersion] = useState<{ slug: string; version: string; view: DesignView } | null>(null);
  const [fallbackVersionLoading, setFallbackVersionLoading] = useState(false);
  const [fallbackVersionError, setFallbackVersionError] = useState<unknown>(null);

  const fallbackLiveRef = useRef(fallbackLive);
  fallbackLiveRef.current = fallbackLive;
  const fallbackLiveReqRef = useRef(0);
  const fallbackVersionReqRef = useRef(0);

  const fetchFallbackLive = useCallback(
    async (targetSlug: string, options?: { force?: boolean }): Promise<DesignView | null> => {
      const token = ++fallbackLiveReqRef.current;
      setFallbackLiveError(null);
      setFallbackLiveLoading(true);
      try {
        const existing = fallbackLiveRef.current;
        if (!options?.force && existing?.slug === targetSlug) {
          const { version: remoteVersion } = await callRpc(getDesignVersion, { workspaceId, slug: targetSlug });
          if (token !== fallbackLiveReqRef.current || activeSlugRef.current !== targetSlug) return null;
          if (remoteVersion === existing.view.version) return existing.view;
        }
        const next = await callRpc(getDesign, { workspaceId, slug: targetSlug });
        if (token !== fallbackLiveReqRef.current || activeSlugRef.current !== targetSlug) return null;
        setFallbackLive({ slug: targetSlug, view: next });
        return next;
      } catch (failure) {
        if (token === fallbackLiveReqRef.current && activeSlugRef.current === targetSlug) {
          setFallbackLiveError(failure);
        }
        return null;
      } finally {
        if (token === fallbackLiveReqRef.current) setFallbackLiveLoading(false);
      }
    },
    [callRpc, workspaceId],
  );

  const fetchFallbackVersion = useCallback(
    async (targetSlug: string, targetVersion: string): Promise<DesignView | null> => {
      const token = ++fallbackVersionReqRef.current;
      setFallbackVersionLoading(true);
      setFallbackVersionError(null);
      try {
        const snapshot = await callRpc(getDesign, { workspaceId, slug: targetSlug, baselineVersion: targetVersion });
        if (token !== fallbackVersionReqRef.current || activeSlugRef.current !== targetSlug) return null;
        setFallbackVersion({ slug: targetSlug, version: targetVersion, view: snapshot });
        return snapshot;
      } catch (failure) {
        if (token === fallbackVersionReqRef.current && activeSlugRef.current === targetSlug) {
          setFallbackVersionError(failure);
        }
        return null;
      } finally {
        if (token === fallbackVersionReqRef.current) setFallbackVersionLoading(false);
      }
    },
    [callRpc, workspaceId],
  );

  useEffect(() => {
    if (useTanStack) return;
    if (!liveEnabled || !activeSlug) {
      fallbackLiveReqRef.current += 1;
      setFallbackLive(null);
      setFallbackLiveLoading(false);
      setFallbackLiveError(null);
      return;
    }
    void fetchFallbackLive(activeSlug);
  }, [useTanStack, liveEnabled, activeSlug, fetchFallbackLive]);

  useEffect(() => {
    if (useTanStack) return;
    if (!versionEnabled || !activeSlug || !activeVersion) {
      fallbackVersionReqRef.current += 1;
      setFallbackVersion(null);
      setFallbackVersionLoading(false);
      setFallbackVersionError(null);
      return;
    }
    void fetchFallbackVersion(activeSlug, activeVersion);
  }, [useTanStack, versionEnabled, activeSlug, activeVersion, fetchFallbackVersion]);

  // Standalone push refresh when `watchDesign` fires outside a QueryClientProvider.
  useEffect(() => {
    if (useTanStack || !liveEnabled || !activeSlug) return;
    if (!pushedVersion || pushedVersion.token !== currentScopeToken) return;
    const existing = fallbackLiveRef.current;
    if (!existing || existing.slug !== activeSlug || existing.view.version === pushedVersion.version) return;
    void fetchFallbackLive(activeSlug, { force: true }).then((next) => {
      if (next) onRemoteUpdateRef.current?.(next);
    });
  }, [useTanStack, liveEnabled, activeSlug, pushedVersion, currentScopeToken, fetchFallbackLive]);

  useEffect(() => {
    if (useTanStack || !pollEnabled || !activeSlug) return;
    let cancelled = false;
    let inFlight = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let failures = 0;
    const polledSlug = activeSlug;
    const scheduleNext = () => {
      if (cancelled) return;
      const delay = Math.min(MAX_BACKOFF_POLL_MS, basePollMs * Math.pow(2, Math.min(failures, 3)));
      timer = setTimeout(() => {
        if (cancelled || inFlight || activeSlugRef.current !== polledSlug) {
          scheduleNext();
          return;
        }
        const existing = fallbackLiveRef.current;
        if (!existing || existing.slug !== polledSlug) {
          scheduleNext();
          return;
        }
        inFlight = true;
        void (async () => {
          try {
            const versionRes = await callRpc(getDesignVersion, { workspaceId, slug: polledSlug });
            failures = 0;
            if (cancelled || activeSlugRef.current !== polledSlug) return;
            const remoteVersion = versionRes?.version;
            if (!remoteVersion || remoteVersion === fallbackLiveRef.current?.view.version) return;
            const token = ++fallbackLiveReqRef.current;
            const next = await callRpc(getDesign, { workspaceId, slug: polledSlug });
            if (cancelled || token !== fallbackLiveReqRef.current || activeSlugRef.current !== polledSlug) return;
            setFallbackLive({ slug: polledSlug, view: next });
            onRemoteUpdateRef.current?.(next);
          } catch {
            failures = Math.min(failures + 1, 3);
            // Silent background poll: transient errors back off without disrupting reading.
          } finally {
            inFlight = false;
            scheduleNext();
          }
        })();
      }, delay);
    };
    scheduleNext();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [useTanStack, pollEnabled, activeSlug, callRpc, workspaceId, basePollMs]);

  // --- Shared imperative helpers ---
  const liveView = useTanStack
    ? (liveEnabled ? (liveQuery.data ?? null) : null)
    : (fallbackLive && fallbackLive.slug === activeSlug ? fallbackLive.view : null);

  const versionView = useTanStack
    ? (versionEnabled ? (versionQuery.data ?? null) : null)
    : (fallbackVersion && fallbackVersion.slug === activeSlug && fallbackVersion.version === activeVersion
        ? fallbackVersion.view
        : null);

  const displayedView = activeVersion ? versionView : liveView;

  const refetch = useCallback(async (): Promise<DesignView | null> => {
    if (!activeSlug) return null;
    if (useTanStack) {
      const result = await liveRefetchRef.current();
      return result.data ?? null;
    }
    return fetchFallbackLive(activeSlug, { force: true });
  }, [activeSlug, useTanStack, fetchFallbackLive]);

  const refreshLive = useCallback(
    async (options?: { force?: boolean; slug?: string }): Promise<DesignView | null> => {
      const targetSlug = options?.slug?.trim() || activeSlugRef.current;
      if (!targetSlug) return null;
      if (!useTanStack) {
        return fetchFallbackLive(targetSlug, options);
      }
      const key = queryKeys.canvasDesign(resolvedHostId, workspaceId, targetSlug);
      const cached = queryClient.getQueryData<DesignView>(key);
      if (!options?.force && cached) {
        const { version: remoteVersion } = await callRpc(getDesignVersion, { workspaceId, slug: targetSlug });
        if (activeSlugRef.current !== targetSlug) return null;
        if (remoteVersion === cached.version) return cached;
      }
      if (targetSlug === activeSlugRef.current) {
        const result = await liveRefetchRef.current();
        return result.data ?? null;
      }
      const next = await callRpc(getDesign, { workspaceId, slug: targetSlug });
      queryClient.setQueryData<DesignView>(key, next);
      return next;
    },
    [useTanStack, fetchFallbackLive, resolvedHostId, workspaceId, queryClient, callRpc],
  );

  const refetchVersion = useCallback(async (): Promise<DesignView | null> => {
    if (!activeSlug || !activeVersion) return null;
    if (useTanStack) {
      const result = await versionRefetchRef.current();
      return result.data ?? null;
    }
    return fetchFallbackVersion(activeSlug, activeVersion);
  }, [activeSlug, activeVersion, useTanStack, fetchFallbackVersion]);

  const setLiveData = useCallback(
    (updater: (previous: DesignView | null) => DesignView | null, targetSlug?: string) => {
      const slugKey = targetSlug?.trim() || activeSlugRef.current;
      if (!slugKey) return;
      if (useTanStack) {
        queryClient.setQueryData<DesignView | undefined>(
          queryKeys.canvasDesign(resolvedHostId, workspaceId, slugKey),
          (previous) => updater(previous ?? null) ?? undefined,
        );
      } else {
        setFallbackLive((previous) => {
          const existing = previous && previous.slug === slugKey ? previous.view : null;
          const next = updater(existing);
          return next ? { slug: slugKey, view: next } : null;
        });
      }
    },
    [useTanStack, queryClient, resolvedHostId, workspaceId],
  );

  const updateComments = useCallback(
    (updater: (comments: DesignView["comments"]) => DesignView["comments"]): DesignView["comments"] | null => {
      const slugKey = activeSlugRef.current;
      if (!slugKey) return null;
      let nextComments: DesignView["comments"] | null = null;
      setLiveData((previous) => {
        if (!previous) return previous;
        nextComments = updater(previous.comments);
        return { ...previous, comments: nextComments };
      }, slugKey);
      return nextComments;
    },
    [setLiveData],
  );

  const updateWorkflow = useCallback(
    (workflowNext: DesignWorkflowFile, targetSlug?: string) => {
      const slugKey = targetSlug?.trim() || activeSlugRef.current;
      if (!slugKey) return;
      setLiveData(
        (previous) => (previous && previous.slug === slugKey ? { ...previous, workflow: workflowNext } : previous),
        slugKey,
      );
    },
    [setLiveData],
  );

  const invalidate = useCallback(
    async (opts?: { includeLibrary?: boolean; includeReports?: boolean }) => {
      const slugKey = activeSlugRef.current;
      if (!slugKey) return;
      if (useTanStack) {
        await invalidateDesignSession(queryClient, resolvedHostId, workspaceId, slugKey, opts);
      }
    },
    [useTanStack, queryClient, resolvedHostId, workspaceId],
  );

  const isPending = useTanStack ? (liveEnabled && liveQuery.isPending) : fallbackLiveLoading;
  const isError = useTanStack ? (liveEnabled && liveQuery.isError) : fallbackLiveError !== null;
  const error = useTanStack ? (liveEnabled ? liveQuery.error : null) : fallbackLiveError;
  const isVersionPending = useTanStack ? (versionEnabled && versionQuery.isPending) : fallbackVersionLoading;
  const isVersionError = useTanStack ? (versionEnabled && versionQuery.isError) : fallbackVersionError !== null;
  const versionError = useTanStack ? (versionEnabled ? versionQuery.error : null) : fallbackVersionError;

  return useMemo<DesignSessionResult>(
    () => ({
      hostId: resolvedHostId,
      designKey,
      versionKey,
      view: liveView,
      versionView,
      displayedView,
      isPending,
      isError,
      error,
      isVersionPending,
      isVersionError,
      versionError,
      refetch,
      refreshLive,
      refetchVersion,
      setLiveData,
      updateComments,
      updateWorkflow,
      invalidate,
    }),
    [
      resolvedHostId,
      designKey,
      versionKey,
      liveView,
      versionView,
      displayedView,
      isPending,
      isError,
      error,
      isVersionPending,
      isVersionError,
      versionError,
      refetch,
      refreshLive,
      refetchVersion,
      setLiveData,
      updateComments,
      updateWorkflow,
      invalidate,
    ],
  );
}
