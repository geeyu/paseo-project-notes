import * as paseoClient from "@getpaseo/plugin/client";
import { type QueryClient, useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DesignWorkflowFile } from "../../shared/canvas/design";
import { getDesign, getDesignVersion, watchDesign, type DesignView } from "../../shared/canvas/rpc";
import { queryKeys, usePluginQueryClient } from "../queries/keys";
import { useForeground } from "../use-foreground";
import type { CallRpc } from "./types";

const DEFAULT_POLL_INTERVAL_MS = 4000;
const FALLBACK_POLL_INTERVAL_MS = 10_000;
const MAX_BACKOFF_POLL_MS = 60_000;
const SUBSCRIPTION_CONNECT_GRACE_MS = 8000;
const CANVAS_GC_TIME_MS = 3 * 60 * 1000;
const VERSION_STALE_TIME_MS = 5 * 60 * 1000;
const LEGACY_BASELINE_RE = /^v\d+\.\d+$/;
const REVISION_SNAPSHOT_RE = /^r-[a-z0-9-]{4,30}$/;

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

const DESIGN_LIBRARY_INVALIDATE_PREFIXES = [
  "designs",
  "design",
  "task-context",
  "space-inbox",
  "chat-footer",
  "chat-footer-design",
] as const;

/** Invalidates design library, task/space context, and chat-footer status caches strictly for `hostId`. */
export function invalidateDesignLibraryForHost(
  queryClient: QueryClient,
  hostId?: string | null,
): Promise<void> {
  const resolvedHostId = resolveCanvasHostId(hostId);
  return Promise.all(
    DESIGN_LIBRARY_INVALIDATE_PREFIXES.map((k) =>
      queryClient.invalidateQueries({ queryKey: ["project-notes", k, resolvedHostId] }),
    ),
  ).then(() => undefined);
}

/** Invalidates exported report/share caches strictly for `hostId`. */
export function invalidateDesignReportsForHost(
  queryClient: QueryClient,
  hostId?: string | null,
): Promise<void> {
  return queryClient.invalidateQueries({ queryKey: queryKeys.reportExports(resolveCanvasHostId(hostId)) });
}

/** Invalidates a single canvas design session and optionally its host-scoped library and export caches. */
export function invalidateDesignSession(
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
  if (opts?.includeLibrary !== false) tasks.push(invalidateDesignLibraryForHost(queryClient, resolvedHostId));
  if (opts?.includeReports) tasks.push(invalidateDesignReportsForHost(queryClient, resolvedHostId));
  return Promise.all(tasks).then(() => undefined);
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
  /** Optional historical baseline version (`v1.0`), revision snapshot id (`r-...`), or version tree node id (`v1`, `v2-alt`) to fetch read-only. */
  version?: string | null;
  /** Optional explicit version tree node id or snapshot ref passed directly via `getDesign({ versionId })`. */
  versionId?: string | null;
  /** Known version tree node ids for routing when `includeLive: false` (prevents `versions/vX.Y` from routing to `baselineVersion`). */
  knownVersionIds?: readonly string[];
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
 * Backed unconditionally by TanStack Query via `usePluginQueryClient()` with `hostId`-scoped keys.
 */
export function useDesignSession({
  hostId,
  workspaceId,
  slug,
  callRpc,
  enabled = true,
  version = null,
  versionId = null,
  knownVersionIds,
  includeLive = true,
  poll = false,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  onRemoteUpdate,
}: UseDesignSessionOptions): DesignSessionResult {
  const resolvedHostId = resolveCanvasHostId(hostId);
  const activeSlug = slug?.trim() || null;
  const activeVersionId = versionId?.trim() || null;
  const activeVersion = activeVersionId || version?.trim() || null;
  const queryClient = usePluginQueryClient();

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

  const liveQuery = useQuery<DesignView>(
    {
      queryKey: designKey,
      queryFn: () => callRpc(getDesign, { workspaceId, slug: activeSlug! }),
      enabled: liveEnabled,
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
    if (!pollEnabled || !hasLiveData) return;
    const timer = setTimeout(() => {
      setPollArmed(true);
    }, effectivePollMs);
    return () => clearTimeout(timer);
  }, [pollEnabled, hasLiveData, resolvedHostId, workspaceId, activeSlug, effectivePollMs]);

  const pollQueryActive = pollEnabled && hasLiveData && pollArmed;

  const pollQuery = useQuery<{ version: string }>(
    {
      queryKey: pollKey,
      queryFn: () =>
        callRpc(getDesignVersion, { workspaceId, slug: activeSlug! }).then(
          (result) => {
            setPollFailures((prev) => (prev === 0 ? prev : 0));
            return result;
          },
          (err) => {
            setPollFailures((prev) => Math.min(prev + 1, 3));
            throw err;
          },
        ),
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
      queryFn: () => {
        if (activeVersionId) {
          return callRpc(getDesign, { workspaceId, slug: activeSlug!, versionId: activeVersionId });
        }
        const lower = activeVersion!.toLowerCase();
        const cachedVersions = liveQuery.data?.workflow?.versions
          ?? queryClient.getQueryData<DesignView>(designKey)?.workflow?.versions;
        const isExplicitVersionNode = Boolean(
          knownVersionIds?.some((id) => id === activeVersion || id.toLowerCase() === lower)
          || cachedVersions?.some((v) => v.id === activeVersion || v.id.toLowerCase() === lower),
        );
        if (!isExplicitVersionNode && (LEGACY_BASELINE_RE.test(activeVersion!) || REVISION_SNAPSHOT_RE.test(activeVersion!))) {
          return callRpc(getDesign, { workspaceId, slug: activeSlug!, baselineVersion: activeVersion! });
        }
        return callRpc(getDesign, { workspaceId, slug: activeSlug!, versionId: activeVersion! });
      },
      enabled: versionEnabled,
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
    if (!liveEnabled || !activeSlug) return;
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

  const liveView = liveEnabled ? (liveQuery.data ?? null) : null;
  const versionView = versionEnabled ? (versionQuery.data ?? null) : null;
  const displayedView = activeVersion ? versionView : liveView;

  const refetch = useCallback((): Promise<DesignView | null> => {
    if (!activeSlug) return Promise.resolve(null);
    return liveRefetchRef.current().then((r) => r.data ?? null);
  }, [activeSlug]);

  const refreshLive = useCallback(
    (options?: { force?: boolean; slug?: string }): Promise<DesignView | null> => {
      const targetSlug = options?.slug?.trim() || activeSlugRef.current;
      if (!targetSlug) return Promise.resolve(null);
      const key = queryKeys.canvasDesign(resolvedHostId, workspaceId, targetSlug);
      const cached = queryClient.getQueryData<DesignView>(key);
      const fetchFull = () =>
        targetSlug === activeSlugRef.current
          ? liveRefetchRef.current().then((r) => r.data ?? null)
          : callRpc(getDesign, { workspaceId, slug: targetSlug }).then((next) => {
              queryClient.setQueryData<DesignView>(key, next);
              return next;
            });
      if (!options?.force && cached) {
        return callRpc(getDesignVersion, { workspaceId, slug: targetSlug }).then(({ version: remoteVersion }) => {
          if (activeSlugRef.current !== targetSlug) return null;
          return remoteVersion === cached.version ? cached : fetchFull();
        });
      }
      return fetchFull();
    },
    [resolvedHostId, workspaceId, queryClient, callRpc],
  );

  const refetchVersion = useCallback((): Promise<DesignView | null> => {
    if (!activeSlug || !activeVersion) return Promise.resolve(null);
    return versionRefetchRef.current().then((r) => r.data ?? null);
  }, [activeSlug, activeVersion]);

  const setLiveData = useCallback(
    (updater: (previous: DesignView | null) => DesignView | null, targetSlug?: string) => {
      const slugKey = targetSlug?.trim() || activeSlugRef.current;
      if (!slugKey) return;
      queryClient.setQueryData<DesignView | undefined>(
        queryKeys.canvasDesign(resolvedHostId, workspaceId, slugKey),
        (previous) => updater(previous ?? null) ?? undefined,
      );
    },
    [queryClient, resolvedHostId, workspaceId],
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
    (opts?: { includeLibrary?: boolean; includeReports?: boolean }) => {
      const slugKey = activeSlugRef.current;
      return slugKey ? invalidateDesignSession(queryClient, resolvedHostId, workspaceId, slugKey, opts) : Promise.resolve();
    },
    [queryClient, resolvedHostId, workspaceId],
  );

  const isPending = liveEnabled && liveQuery.isPending;
  const isError = liveEnabled && liveQuery.isError;
  const error = liveEnabled ? liveQuery.error : null;
  const isVersionPending = versionEnabled && versionQuery.isPending;
  const isVersionError = versionEnabled && versionQuery.isError;
  const versionError = versionEnabled ? versionQuery.error : null;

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
