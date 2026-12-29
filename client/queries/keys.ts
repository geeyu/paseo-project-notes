import * as paseoClient from "@getpaseo/plugin/client";
import type { QueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { watchWorkspaceStateSub, type WorkspaceStateEvent } from "../../shared/reconcile";

/** Canonical TanStack Query keys shared across Space Cockpit, Page Peek, Board, Sidebar, and Dialogs. */
export const queryKeys = {
  spaceInbox: (hostId: string, workspaceId?: string | null, poolId?: string | null) =>
    ["project-notes", "space-inbox", hostId, workspaceId ?? "__all__", poolId ?? "__all__"] as const,
  taskContext: (hostId: string, itemId: string) =>
    ["project-notes", "task-context", hostId, itemId] as const,
  dashboard: (hostId: string) => ["project-notes", "dashboard", hostId] as const,
  taxonomy: (hostId: string) => ["project-notes", "taxonomy", hostId] as const,
  designs: (hostId: string, scope?: string) =>
    ["project-notes", "designs", hostId, scope ?? "__all__"] as const,
  prompts: (hostId: string) => ["project-notes", "prompts", hostId] as const,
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
} as const;

/** Invalidates all affected project-notes queries for `hostId` after a write or push event. */
export async function invalidateProjectNotesQueries(
  queryClient: QueryClient,
  hostId: string,
  opts?: { itemId?: string; includeDashboard?: boolean; includeDesigns?: boolean; includeTaxonomy?: boolean },
): Promise<void> {
  const tasks: Promise<unknown>[] = [
    queryClient.invalidateQueries({ queryKey: ["project-notes", "space-inbox", hostId] }),
    opts?.itemId
      ? queryClient.invalidateQueries({ queryKey: queryKeys.taskContext(hostId, opts.itemId) })
      : queryClient.invalidateQueries({ queryKey: ["project-notes", "task-context", hostId] }),
  ];
  if (opts?.includeDashboard !== false) {
    tasks.push(queryClient.invalidateQueries({ queryKey: queryKeys.dashboard(hostId) }));
  }
  if (opts?.includeDesigns) {
    tasks.push(
      queryClient.invalidateQueries({ queryKey: ["project-notes", "designs", hostId] }),
      queryClient.invalidateQueries({ queryKey: ["project-notes", "design", hostId] }),
      queryClient.invalidateQueries({ queryKey: ["project-notes", "canvas-design", hostId] }),
    );
  }
  if (opts?.includeTaxonomy) {
    tasks.push(queryClient.invalidateQueries({ queryKey: queryKeys.taxonomy(hostId) }));
  }
  await Promise.all(tasks);
}

type ImperativeSubscribe = (
  contract: typeof watchWorkspaceStateSub,
  input: { workspaceId: string },
  onEvent: (ev: WorkspaceStateEvent) => void,
) => unknown;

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
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  return useCallback((ev?: WorkspaceStateEvent) => {
    if (ev) onEventRef.current?.(ev);
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    const delay = Math.max(0, debounceMsRef.current);
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      void invalidateProjectNotesQueries(qcRef.current, hostIdRef.current, {
        includeDesigns: true,
        includeTaxonomy: true,
      });
    }, delay);
  }, []);
}

/**
 * Subscribes to `watchWorkspaceStateSub` via an imperative `subscribe` handle,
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
    const handle = (opts.subscribe as ImperativeSubscribe)(
      watchWorkspaceStateSub,
      { workspaceId: targetWorkspaceId },
      ev => {
        if (active) schedule(ev);
      },
    );
    const maybeReady = handle && typeof handle === "object" ? (handle as { ready?: unknown }).ready : undefined;
    if (maybeReady && typeof (maybeReady as Promise<unknown>).catch === "function") {
      (maybeReady as Promise<unknown>).catch(() => undefined);
    }
    return () => {
      active = false;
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
  }, [opts.subscribe, targetWorkspaceId, schedule]);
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
}): void {
  const schedule = useDebouncedInvalidator(opts);
  const input = useMemo(() => ({ workspaceId: opts.workspaceId || "*" }), [opts.workspaceId]);
  rawUseHostSubscription!(watchWorkspaceStateSub, input, schedule);
}

function useHostSubscriptionNoop(_opts: {
  queryClient: QueryClient;
  hostId: string;
  workspaceId?: string;
  debounceMs?: number;
  onEvent?: (ev: WorkspaceStateEvent) => void;
}): void {
  // No host subscription hook exported in this runtime.
}

/**
 * Contributed-surface companion to `useWorkspaceStateInvalidation` that binds Paseo's native `useSubscription`
 * hook without ever wrapping a React hook call in `try/catch`.
 */
export const useHostWorkspaceStateInvalidation = rawUseHostSubscription
  ? useHostSubscriptionBound
  : useHostSubscriptionNoop;
