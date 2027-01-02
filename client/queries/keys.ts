import * as paseoClient from "@getpaseo/plugin/client";
import { QueryClient, QueryClientContext } from "@tanstack/react-query";
import { useCallback, useContext, useEffect, useMemo, useRef } from "react";
import { watchWorkspaceStateSub, type WorkspaceStateEvent } from "../../shared/workspace-state-sub";
import {
  getRuntimeSlots,
  peekRuntimeSlots,
  registerRuntimeCleanup,
  runRuntimeCleanups,
} from "../runtime-slots";

export type WorkspaceStateEventWithMeta = WorkspaceStateEvent & {
  originRequestId?: string;
  totals?: Record<string, number>;
};

const PLUGIN_QC_SLOT = "__paseoProjectNotesQueryClientV1";
type GlobalWithPluginQc = typeof globalThis & { [PLUGIN_QC_SLOT]?: QueryClient | null };

/** Single shared plugin-level QueryClient singleton (shared across lazy client chunks). */
export function getPluginQueryClient(): QueryClient {
  const g = globalThis as GlobalWithPluginQc;
  if (!g[PLUGIN_QC_SLOT]) {
    g[PLUGIN_QC_SLOT] = new QueryClient({
      defaultOptions: { queries: { gcTime: 60_000, retry: false } },
    });
  }
  return g[PLUGIN_QC_SLOT]!;
}

/** Clears and releases the shared plugin QueryClient and query runtime slots on plugin unload or test cleanup. */
export function disposePluginQueryClient(): void {
  const g = globalThis as GlobalWithPluginQc;
  g[PLUGIN_QC_SLOT]?.clear();
  g[PLUGIN_QC_SLOT] = null;
  runRuntimeCleanups("queries:coordinators");
  runRuntimeCleanups("queries:subs");
  const slots = peekRuntimeSlots();
  if (slots) {
    slots.ownMutationRequestsByHost.clear();
    slots.sharedImperativeSubs = new WeakMap();
    slots.hostCoordinators = new WeakMap();
  }
}

/** Reads the ancestor QueryClient when mounted inside `<QueryClientProvider>`, else returns `getPluginQueryClient()`. */
export function usePluginQueryClient(): QueryClient {
  const existing = useContext(QueryClientContext);
  return existing ?? getPluginQueryClient();
}

/** Shared singleton fallback QueryClient alias preserved for legacy callers. */
export function getSharedFallbackQueryClient(): QueryClient {
  return getPluginQueryClient();
}

const OWN_REQUEST_MAX = 32;
const OWN_REQUEST_TTL_MS = 15_000;

function pruneOwnRequests(map: Map<string, number>, now: number): void {
  for (const [key, expiresAt] of map) {
    if (expiresAt <= now) map.delete(key);
  }
  while (map.size > OWN_REQUEST_MAX) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

/** Records a client-originated mutation `requestId` so echoed `watchWorkspaceStateSub` events skip redundant dashboard refetches. */
export function markOwnMutationRequestId(hostId: string, requestId: string, now = Date.now()): void {
  if (!hostId || !requestId) return;
  const ownMutationRequestsByHost = getRuntimeSlots().ownMutationRequestsByHost;
  let map = ownMutationRequestsByHost.get(hostId);
  if (!map) {
    map = new Map();
    ownMutationRequestsByHost.set(hostId, map);
  }
  pruneOwnRequests(map, now);
  map.delete(requestId);
  map.set(requestId, now + OWN_REQUEST_TTL_MS);
  pruneOwnRequests(map, now);
}

/** Returns true when `requestId` was recently submitted by this client for `hostId`. */
export function isOwnMutationRequestId(hostId: string, requestId: string | undefined, now = Date.now()): boolean {
  if (!hostId || !requestId) return false;
  const ownMutationRequestsByHost = peekRuntimeSlots()?.ownMutationRequestsByHost;
  if (!ownMutationRequestsByHost) return false;
  const map = ownMutationRequestsByHost.get(hostId);
  if (!map) return false;
  const expiresAt = map.get(requestId);
  if (expiresAt === undefined) return false;
  if (expiresAt <= now) {
    map.delete(requestId);
    if (map.size === 0) ownMutationRequestsByHost.delete(hostId);
    return false;
  }
  return true;
}

/** Canonical TanStack Query keys shared across Space Cockpit, Page Peek, Board, Sidebar, and Dialogs. */
export const queryKeys = {
  spaceInbox: (hostId: string, workspaceId?: string | null, poolId?: string | null) =>
    ["project-notes", "space-inbox", hostId, workspaceId ?? "__all__", poolId ?? "__all__"] as const,
  spaceTotals: (hostId: string) =>
    ["project-notes", "space-totals", hostId] as const,
  searchItems: (hostId: string, query: string) =>
    ["project-notes", "search", hostId, query] as const,
  taskContext: (hostId: string, itemId: string) =>
    ["project-notes", "task-context", hostId, itemId] as const,
  chatFooter: (hostId: string, workspaceId: string, itemId?: string | null) =>
    ["project-notes", "chat-footer", hostId, workspaceId, itemId ?? "__space__"] as const,
  chatFooterDesignStatus: (hostId: string, itemId: string) =>
    ["project-notes", "chat-footer-design", hostId, itemId] as const,
  dashboard: (hostId: string) => ["project-notes", "dashboard", hostId] as const,
  taxonomy: (hostId: string) => ["project-notes", "taxonomy", hostId] as const,
  designs: (hostId: string, scope?: string) =>
    ["project-notes", "designs", hostId, scope ?? "__all__"] as const,
  prompts: (hostId: string) => ["project-notes", "prompts", hostId] as const,
  launches: (hostId: string) => ["project-notes", "launches", hostId] as const,
  itemLaunches: (hostId: string, itemId: string) =>
    ["project-notes", "launches", hostId, "item", itemId] as const,
  bindableWorkspaces: (hostId: string) =>
    ["project-notes", "bindable-workspaces", hostId] as const,
  file: (hostId: string, path: string, projectId = "") =>
    ["project-notes", "file", hostId, path, projectId] as const,
  media: (hostId: string, refs: readonly string[]) =>
    ["project-notes", "media", hostId, refs] as const,
  projects: (hostId: string) => ["project-notes", "projects", hostId] as const,
  history: (hostId: string, projectId: string, itemId: string, revision: number) =>
    ["project-notes", "history", hostId, projectId, itemId, revision] as const,
  deferred: (hostId: string, agentId = "") =>
    ["project-notes", "deferred", hostId, agentId] as const,
  quickManagerPrompts: (hostId: string) =>
    ["project-notes", "quick-manager", "prompts", hostId] as const,
  composerPrompts: (hostId: string, language?: string, searchQuery?: string) =>
    language === undefined
      ? (["notes-composer", hostId] as const)
      : searchQuery === undefined
        ? (["notes-composer", hostId, language] as const)
        : (["notes-composer", hostId, language, searchQuery] as const),
  composerQuick: (hostId: string) => ["notes-composer-quick", hostId] as const,
  quickNote: (hostId: string, language: string, projectId: string, itemId: string) =>
    ["project-notes", "quick-note", hostId, language, projectId, itemId] as const,
  launchOptions: (hostId: string, lang: string, scope = "") =>
    ["project-notes", "launch-options", hostId, lang, scope] as const,
  workflows: (hostId: string, lang: string) =>
    ["project-notes", "workflows", hostId, lang] as const,
  reportExports: (hostId: string) =>
    ["project-notes", "report", "exports", hostId] as const,
  designStatus: (hostId: string, idsKey: string) =>
    ["project-notes", "design", hostId, idsKey] as const,
  designLibrary: (hostId: string, scope = "__all__") =>
    ["project-notes", "designs", hostId, scope] as const,
  canvasDesign: (hostId: string, workspaceId: string, slug: string) =>
    ["project-notes", "canvas-design", hostId, workspaceId, slug] as const,
  canvasDesignVersion: (hostId: string, workspaceId: string, slug: string, version: string) =>
    ["project-notes", "canvas-design-version", hostId, workspaceId, slug, version] as const,
  entitySearch: (hostId: string, query: string, kindsKey = "", poolId = "") =>
    ["project-notes", "entity-search", hostId, query, kindsKey, poolId] as const,
  entityBacklinks: (hostId: string, uid: string) =>
    ["project-notes", "entity-backlinks", hostId, uid] as const,
  entityGraph: (hostId: string, focusUid = "", poolId = "", includeArchived = false) =>
    ["project-notes", "entity-graph", hostId, focusUid, poolId, includeArchived ? "1" : "0"] as const,
  entityTimeline: (hostId: string, uid = "", poolId = "") =>
    ["project-notes", "entity-timeline", hostId, uid, poolId] as const,
  entityPortfolio: (hostId: string) =>
    ["project-notes", "entity-portfolio", hostId] as const,
  entityViews: (hostId: string) =>
    ["project-notes", "entity-views", hostId] as const,
  entityViewQuery: (hostId: string, viewId: string, layout: string, kindsKey: string, query: string) =>
    ["project-notes", "entity-view-query", hostId, viewId, layout, kindsKey, query] as const,
  designTemplates: (hostId: string) =>
    ["project-notes", "design-templates", hostId] as const,
} as const;

export interface InvalidateProjectNotesOptions {
  itemId?: string;
  includeSpaceInbox?: boolean;
  includeSpaceTotals?: boolean;
  includeTaskContext?: boolean;
  includeDashboard?: boolean;
  includeDesigns?: boolean;
  includeDesignComments?: boolean;
  includeCanvasDesignsOnly?: boolean;
  includeTaxonomy?: boolean;
  includeLaunches?: boolean;
  includePrompts?: boolean;
}

/** Invalidates affected project-notes queries for `hostId` after a write or push event. */
export async function invalidateProjectNotesQueries(
  queryClient: QueryClient,
  hostId: string,
  opts?: InvalidateProjectNotesOptions,
): Promise<void> {
  const tasks: Promise<unknown>[] = [];
  if (opts?.includeSpaceInbox !== false) {
    tasks.push(
      queryClient.invalidateQueries({ queryKey: ["project-notes", "space-inbox", hostId] }),
      queryClient.invalidateQueries({ queryKey: queryKeys.spaceTotals(hostId) }),
    );
  } else if (opts?.includeSpaceTotals) {
    tasks.push(queryClient.invalidateQueries({ queryKey: queryKeys.spaceTotals(hostId) }));
  }
  if (opts?.includeTaskContext !== false) {
    tasks.push(
      opts?.itemId
        ? queryClient.invalidateQueries({ queryKey: queryKeys.taskContext(hostId, opts.itemId) })
        : queryClient.invalidateQueries({ queryKey: ["project-notes", "task-context", hostId] }),
    );
  }
  if (opts?.includeDashboard !== false) {
    tasks.push(queryClient.invalidateQueries({ queryKey: queryKeys.dashboard(hostId) }));
  }
  if (opts?.includeDesigns) {
    tasks.push(
      queryClient.invalidateQueries({ queryKey: ["project-notes", "designs", hostId] }),
      queryClient.invalidateQueries({ queryKey: ["project-notes", "design", hostId] }),
      queryClient.invalidateQueries({ queryKey: ["project-notes", "canvas-design", hostId] }),
      queryClient.invalidateQueries({ queryKey: ["project-notes", "chat-footer", hostId] }),
      queryClient.invalidateQueries({ queryKey: ["project-notes", "chat-footer-design", hostId] }),
    );
  } else if (opts?.includeDesignComments) {
    tasks.push(
      queryClient.invalidateQueries({ queryKey: ["project-notes", "designs", hostId] }),
      queryClient.invalidateQueries({ queryKey: ["project-notes", "design", hostId] }),
      queryClient.invalidateQueries({ queryKey: ["project-notes", "canvas-design", hostId] }),
    );
  } else if (opts?.includeCanvasDesignsOnly) {
    tasks.push(
      queryClient.invalidateQueries({ queryKey: ["project-notes", "canvas-design", hostId] }),
    );
  }
  if (opts?.includeTaxonomy) {
    tasks.push(queryClient.invalidateQueries({ queryKey: queryKeys.taxonomy(hostId) }));
  }
  if (opts?.includeLaunches) {
    tasks.push(queryClient.invalidateQueries({ queryKey: queryKeys.launches(hostId) }));
  }
  if (opts?.includePrompts) {
    tasks.push(
      queryClient.invalidateQueries({ queryKey: queryKeys.prompts(hostId) }),
      queryClient.invalidateQueries({ queryKey: queryKeys.quickManagerPrompts(hostId) }),
    );
  }
  if (
    opts?.includeDashboard !== false
    || opts?.includeDesigns
    || opts?.includeDesignComments
    || opts?.includeLaunches
    || opts?.includePrompts
    || opts?.includeTaxonomy
  ) {
    tasks.push(
      queryClient.invalidateQueries({ queryKey: ["project-notes", "entity-search", hostId] }),
      queryClient.invalidateQueries({ queryKey: ["project-notes", "entity-backlinks", hostId] }),
      queryClient.invalidateQueries({ queryKey: ["project-notes", "entity-graph", hostId] }),
      queryClient.invalidateQueries({ queryKey: ["project-notes", "entity-timeline", hostId] }),
    );
  }
  await Promise.all(tasks);
}

/** Merges one or more `WorkspaceStateEvent.reason` tokens into the minimal invalidation options needed. */
export function invalidationOptionsForReasons(reasons: ReadonlySet<string>): InvalidateProjectNotesOptions {
  if (reasons.size === 0) {
    return {
      includeSpaceInbox: true,
      includeSpaceTotals: true,
      includeTaskContext: true,
      includeDashboard: true,
      includeDesigns: true,
      includeTaxonomy: true,
      includeLaunches: true,
      includePrompts: true,
    };
  }
  const merged: Required<Omit<InvalidateProjectNotesOptions, "itemId">> = {
    includeSpaceInbox: false,
    includeSpaceTotals: false,
    includeTaskContext: false,
    includeDashboard: false,
    includeDesigns: false,
    includeDesignComments: false,
    includeCanvasDesignsOnly: false,
    includeTaxonomy: false,
    includeLaunches: false,
    includePrompts: false,
  };
  for (const reason of reasons) {
    switch (reason) {
      case "board":
        merged.includeDashboard = true;
        merged.includeSpaceInbox = true;
        merged.includeSpaceTotals = true;
        merged.includeTaskContext = true;
        break;
      case "board:self":
        // Local write already patched the dashboard cache; avoid echoing a second full dashboard refetch.
        merged.includeSpaceInbox = true;
        merged.includeSpaceTotals = true;
        merged.includeTaskContext = true;
        break;
      case "design":
      case "design:totals":
        // Design metadata, workflow, decision, or link changes affect Space Cockpit, TaskDialog, and ChatFooter.
        merged.includeDesigns = true;
        merged.includeSpaceInbox = true;
        merged.includeSpaceTotals = true;
        merged.includeTaskContext = true;
        break;
      case "design:comment":
        // Comment mutations update open-comment badges in Design Gallery (`designs`), Task design cards (`design`),
        // and the open canvas (`canvas-design`) while skipping dashboard/space-inbox/space-totals/chat-footer refetches.
        merged.includeDesignComments = true;
        break;
      case "design:tweak":
        merged.includeCanvasDesignsOnly = true;
        break;
      case "attention":
        merged.includeSpaceInbox = true;
        merged.includeSpaceTotals = true;
        break;
      case "checklist":
        merged.includeSpaceInbox = true;
        merged.includeSpaceTotals = true;
        merged.includeTaskContext = true;
        break;
      case "link":
        merged.includeSpaceInbox = true;
        merged.includeSpaceTotals = true;
        merged.includeTaskContext = true;
        merged.includeDesigns = true;
        break;
      case "launch":
        merged.includeLaunches = true;
        merged.includeSpaceInbox = true;
        merged.includeSpaceTotals = true;
        merged.includeTaskContext = true;
        break;
      case "taxonomy":
        merged.includeTaxonomy = true;
        merged.includeDashboard = true;
        merged.includeSpaceInbox = true;
        merged.includeSpaceTotals = true;
        break;
      case "prompt":
        merged.includePrompts = true;
        break;
      default:
        // Broad or unknown reason (`reconciled`, etc.): full fallback.
        merged.includeSpaceInbox = true;
        merged.includeSpaceTotals = true;
        merged.includeTaskContext = true;
        merged.includeDashboard = true;
        merged.includeDesigns = true;
        merged.includeTaxonomy = true;
        merged.includeLaunches = true;
        merged.includePrompts = true;
        break;
    }
  }
  return merged;
}

export type ImperativeSubscribe = (
  contract: typeof watchWorkspaceStateSub,
  input: { workspaceId: string },
  onEvent: (ev: WorkspaceStateEvent) => void,
) => unknown;

interface SharedSubscriptionEntry {
  listeners: Set<(ev: WorkspaceStateEvent) => void>;
  cleanup: () => void;
}

function getSharedImperativeSubs(): WeakMap<ImperativeSubscribe, Map<string, SharedSubscriptionEntry>> {
  return getRuntimeSlots().sharedImperativeSubs as unknown as WeakMap<ImperativeSubscribe, Map<string, SharedSubscriptionEntry>>;
}

function peekSharedImperativeSubs(): WeakMap<ImperativeSubscribe, Map<string, SharedSubscriptionEntry>> | null {
  const slots = peekRuntimeSlots();
  return slots
    ? (slots.sharedImperativeSubs as unknown as WeakMap<ImperativeSubscribe, Map<string, SharedSubscriptionEntry>>)
    : null;
}

/**
 * Host-level single-instance multiplexer for imperative `watchWorkspaceStateSub` subscriptions.
 * Multiple consumers on the same `(subscribe, hostId, workspaceId)` share one underlying host stream
 * and tear it down immediately when the last consumer unsubscribes.
 */
export function subscribeWorkspaceStateShared(
  subscribe: ImperativeSubscribe,
  hostId: string,
  workspaceId: string,
  listener: (ev: WorkspaceStateEvent) => void,
): () => void {
  const targetWorkspaceId = workspaceId || "*";
  const key = `${hostId || "default"}\0${targetWorkspaceId}`;
  const sharedImperativeSubs = getSharedImperativeSubs();
  let byKey = sharedImperativeSubs.get(subscribe);
  if (!byKey) {
    byKey = new Map();
    sharedImperativeSubs.set(subscribe, byKey);
  }
  let entry = byKey.get(key);
  if (!entry) {
    const listeners = new Set<(ev: WorkspaceStateEvent) => void>();
    const handle = subscribe(
      watchWorkspaceStateSub,
      { workspaceId: targetWorkspaceId },
      ev => {
        for (const fn of [...listeners]) {
          try {
            fn(ev);
          } catch {
            // Listener failures must never disrupt sibling subscribers.
          }
        }
      },
    );
    const maybeReady = handle && typeof handle === "object" ? (handle as { ready?: unknown }).ready : undefined;
    if (maybeReady && typeof (maybeReady as Promise<unknown>).catch === "function") {
      (maybeReady as Promise<unknown>).catch(() => undefined);
    }
    let tornDown = false;
    const teardown = () => {
      if (tornDown) return;
      tornDown = true;
      const currentSubs = peekSharedImperativeSubs();
      const currentByKey = currentSubs?.get(subscribe);
      if (currentSubs && currentByKey && currentByKey.get(key) === createdEntry) {
        currentByKey.delete(key);
        if (currentByKey.size === 0) currentSubs.delete(subscribe);
      }
      listeners.clear();
      try {
        if (typeof handle === "function") {
          (handle as () => void)();
        } else if (
          handle
          && typeof handle === "object"
          && typeof (handle as { unsubscribe?: unknown }).unsubscribe === "function"
        ) {
          (handle as { unsubscribe: () => void }).unsubscribe();
        }
      } catch {
        // Ignore host unsubscribe cleanup errors.
      }
    };
    const unregisterRuntimeCleanup = registerRuntimeCleanup("queries:subs", teardown);
    const createdEntry: SharedSubscriptionEntry = {
      listeners,
      cleanup: () => {
        unregisterRuntimeCleanup();
        teardown();
      },
    };
    entry = createdEntry;
    byKey.set(key, createdEntry);
  }
  entry.listeners.add(listener);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    const currentSubs = peekSharedImperativeSubs();
    const currentByKey = currentSubs?.get(subscribe);
    const currentEntry = currentByKey?.get(key);
    if (!currentEntry) return;
    currentEntry.listeners.delete(listener);
    if (currentEntry.listeners.size === 0) {
      currentByKey!.delete(key);
      if (currentByKey!.size === 0) currentSubs!.delete(subscribe);
      currentEntry.cleanup();
    }
  };
}

interface HostInvalidationCoordinator {
  refCount: number;
  timer: ReturnType<typeof setTimeout> | null;
  pendingReasons: Set<string>;
  unregisterRuntimeCleanup: () => void;
}

function getHostCoordinators(): WeakMap<QueryClient, Map<string, HostInvalidationCoordinator>> {
  return getRuntimeSlots().hostCoordinators as unknown as WeakMap<QueryClient, Map<string, HostInvalidationCoordinator>>;
}

function peekHostCoordinators(): WeakMap<QueryClient, Map<string, HostInvalidationCoordinator>> | null {
  const slots = peekRuntimeSlots();
  return slots
    ? (slots.hostCoordinators as unknown as WeakMap<QueryClient, Map<string, HostInvalidationCoordinator>>)
    : null;
}

function acquireHostCoordinator(queryClient: QueryClient, hostId: string): HostInvalidationCoordinator {
  const hostCoordinators = getHostCoordinators();
  let byHost = hostCoordinators.get(queryClient);
  if (!byHost) {
    byHost = new Map();
    hostCoordinators.set(queryClient, byHost);
  }
  let coord = byHost.get(hostId);
  if (!coord) {
    const created: HostInvalidationCoordinator = {
      refCount: 0,
      timer: null,
      pendingReasons: new Set(),
      unregisterRuntimeCleanup: () => {},
    };
    created.unregisterRuntimeCleanup = registerRuntimeCleanup("queries:coordinators", () => {
      if (created.timer !== null) {
        clearTimeout(created.timer);
        created.timer = null;
      }
      created.pendingReasons.clear();
      created.refCount = 0;
      const currentCoords = peekHostCoordinators();
      const currentByHost = currentCoords?.get(queryClient);
      if (currentCoords && currentByHost && currentByHost.get(hostId) === created) {
        currentByHost.delete(hostId);
        if (currentByHost.size === 0) currentCoords.delete(queryClient);
      }
    });
    coord = created;
    byHost.set(hostId, coord);
  }
  coord.refCount += 1;
  return coord;
}

function releaseHostCoordinator(queryClient: QueryClient, hostId: string): void {
  const hostCoordinators = peekHostCoordinators();
  const byHost = hostCoordinators?.get(queryClient);
  const coord = byHost?.get(hostId);
  if (!coord) return;
  coord.refCount -= 1;
  if (coord.refCount <= 0) {
    coord.unregisterRuntimeCleanup();
    if (coord.timer !== null) {
      clearTimeout(coord.timer);
      coord.timer = null;
    }
    coord.pendingReasons.clear();
    byHost!.delete(hostId);
    if (byHost!.size === 0) hostCoordinators!.delete(queryClient);
  }
}

function classifyEventReason(hostId: string, ev?: WorkspaceStateEventWithMeta): string {
  const rawReason = typeof ev?.reason === "string" && ev.reason.trim() ? ev.reason.trim() : "__unknown__";
  if (rawReason === "board" && ev?.originRequestId && isOwnMutationRequestId(hostId, ev.originRequestId)) {
    return "board:self";
  }
  if (rawReason === "design" && ev?.totals && Object.keys(ev.totals).length > 0) {
    return "design:totals";
  }
  return rawReason;
}

function useDebouncedInvalidator(opts: {
  queryClient: QueryClient;
  hostId: string;
  debounceMs?: number;
  onEvent?: (ev: WorkspaceStateEvent) => void;
}): (ev?: WorkspaceStateEvent) => void {
  const qcRef = useRef(opts.queryClient);
  qcRef.current = opts.queryClient;
  const hostIdRef = useRef(opts.hostId);
  hostIdRef.current = opts.hostId;
  const debounceMsRef = useRef(opts.debounceMs ?? 250);
  debounceMsRef.current = opts.debounceMs ?? 250;
  const onEventRef = useRef(opts.onEvent);
  onEventRef.current = opts.onEvent;

  useEffect(() => {
    const qc = opts.queryClient;
    const hostId = opts.hostId;
    acquireHostCoordinator(qc, hostId);
    return () => {
      releaseHostCoordinator(qc, hostId);
    };
  }, [opts.queryClient, opts.hostId]);

  return useCallback((ev?: WorkspaceStateEvent) => {
    if (ev) onEventRef.current?.(ev);
    const qc = qcRef.current;
    const hostId = hostIdRef.current;
    const byHost = peekHostCoordinators()?.get(qc);
    const coord = byHost?.get(hostId);
    if (!coord) return;
    const reason = classifyEventReason(hostId, ev as WorkspaceStateEventWithMeta | undefined);
    coord.pendingReasons.add(reason);
    if (coord.timer !== null) clearTimeout(coord.timer);
    const delay = Math.max(0, debounceMsRef.current);
    coord.timer = setTimeout(() => {
      coord.timer = null;
      const reasons = new Set(coord.pendingReasons);
      coord.pendingReasons.clear();
      void invalidateProjectNotesQueries(qc, hostId, invalidationOptionsForReasons(reasons));
    }, delay);
  }, []);
}

/**
 * Subscribes to `watchWorkspaceStateSub` via an imperative `subscribe` handle (multiplexed per host/workspace),
 * debouncing event bursts (default 250ms) and cleaning up both timer and subscription on unmount.
 */
export function useWorkspaceStateInvalidation(opts: {
  queryClient: QueryClient;
  hostId: string;
  workspaceId?: string;
  subscribe?: unknown;
  debounceMs?: number;
  onEvent?: (ev: WorkspaceStateEvent) => void;
}): void {
  const schedule = useDebouncedInvalidator(opts);
  const targetWorkspaceId = opts.workspaceId || "*";

  useEffect(() => {
    if (typeof opts.subscribe !== "function") return;
    let active = true;
    const unsub = subscribeWorkspaceStateShared(
      opts.subscribe as ImperativeSubscribe,
      opts.hostId,
      targetWorkspaceId,
      ev => {
        if (active) schedule(ev);
      },
    );
    return () => {
      active = false;
      unsub();
    };
  }, [opts.subscribe, opts.hostId, targetWorkspaceId, schedule]);
}

function safeClientExport<K extends keyof typeof paseoClient>(name: K): (typeof paseoClient)[K] | undefined {
  try {
    return paseoClient[name];
  } catch {
    return undefined;
  }
}

const exportedUseSubscription = safeClientExport("useSubscription");
const rawUseHostSubscription = typeof exportedUseSubscription === "function"
  ? exportedUseSubscription
  : null;

function useHostSubscriptionBound(opts: {
  queryClient: QueryClient;
  hostId: string;
  workspaceId?: string;
  debounceMs?: number;
  onEvent?: (ev: WorkspaceStateEvent) => void;
}): boolean {
  const schedule = useDebouncedInvalidator(opts);
  const input = useMemo(() => ({ workspaceId: opts.workspaceId || "*" }), [opts.workspaceId]);
  const state = rawUseHostSubscription!(watchWorkspaceStateSub, input, schedule);
  // Real Paseo SDK reports `{ status: "connecting" | "live" | "closed" | "error" }`;
  // minimal test mocks that return `undefined` still count as registered.
  return state === undefined ? true : state.status === "live";
}

function useHostSubscriptionNoop(_opts: {
  queryClient: QueryClient;
  hostId: string;
  workspaceId?: string;
  debounceMs?: number;
  onEvent?: (ev: WorkspaceStateEvent) => void;
}): boolean {
  // No host subscription hook exported in this runtime.
  return false;
}

/**
 * Contributed-surface companion to `useWorkspaceStateInvalidation` that binds Paseo's native `useSubscription`
 * hook without ever wrapping a React hook call in `try/catch`.
 * Returns `true` only when a live push subscription is active (allowing callers to pause fallback polling).
 */
export const useHostWorkspaceStateInvalidation = rawUseHostSubscription
  ? useHostSubscriptionBound
  : useHostSubscriptionNoop;
