import { useCallback, useSyncExternalStore } from "react";

/** Optional design target hint forwarded when opening a specific design canvas in place. */
export interface OpenDesignDialogTarget {
  slug?: string | null;
  key?: string | null;
}

/** One big dialog for the current Space: composer pill, chat footer, and cockpit ask this dialog to open a design or a task. */
export type DialogRequest =
  | { kind: "design"; itemId: string; agentId?: string; slug?: string; designKey?: string; seq: number }
  | { kind: "task"; itemId: string; agentId?: string; workspaceId?: string; seq: number }
  | { kind: "latest-design"; workspaceId: string; itemId?: string; agentId?: string; slug?: string; designKey?: string; seq: number };

export type DialogHostRegistration = { agentId: string; workspaceId: string | null };
export type DialogTarget = { kind?: "design" | "task" | "latest-design"; agentId?: string; workspaceId?: string };

interface SpaceDialogBusState {
  request: DialogRequest | null;
  seq: number;
  listeners: Map<() => void, DialogHostRegistration>;
  graphOpeners: Set<(focusUid: string | null) => void>;
  graphFallbackOpener: ((focusUid: string | null) => void) | null;
}

// Shared globally so the resident boot bundle, dialogs-chunk, and cockpit-chunk coordinate the same Space dialog host.
const BUS_KEY = "__paseoSpaceDialogBusV1";

function getBus(): SpaceDialogBusState {
  const host = globalThis as unknown as Record<string, SpaceDialogBusState | undefined>;
  let bus = host[BUS_KEY];
  if (!bus) {
    bus = { request: null, seq: 0, listeners: new Map(), graphOpeners: new Set(), graphFallbackOpener: null };
    host[BUS_KEY] = bus;
  } else {
    if (!bus.graphOpeners) bus.graphOpeners = new Set();
    if (bus.graphFallbackOpener === undefined) bus.graphFallbackOpener = null;
  }
  return bus;
}

export function registerEntityGraphOpener(opener: (focusUid: string | null) => void): () => void {
  const bus = getBus();
  bus.graphOpeners.add(opener);
  return () => {
    bus.graphOpeners.delete(opener);
  };
}

export function registerEntityGraphFallbackOpener(opener: (focusUid: string | null) => void): () => void {
  const bus = getBus();
  bus.graphFallbackOpener = opener;
  return () => {
    if (bus.graphFallbackOpener === opener) bus.graphFallbackOpener = null;
  };
}

export function openEntityGraphOverlay(focusUid: string | null = null): boolean {
  const bus = getBus();
  const openers = [...bus.graphOpeners];
  if (openers.length > 0) {
    openers[openers.length - 1]!(focusUid);
    return true;
  }
  if (bus.graphFallbackOpener) {
    bus.graphFallbackOpener(focusUid);
    return true;
  }
  return false;
}

function emit(): void {
  const bus = getBus();
  for (const listener of [...bus.listeners.keys()]) listener();
}

function matchesDialogHost(host: DialogHostRegistration, target: DialogTarget): boolean {
  if (target.kind === "latest-design") {
    if (target.agentId) return target.agentId === host.agentId;
    return !target.workspaceId || !host.workspaceId || target.workspaceId === host.workspaceId;
  }
  if (target.kind === "task") {
    if (target.agentId) return target.agentId === host.agentId;
    if (target.workspaceId) return host.workspaceId === target.workspaceId;
    return true;
  }
  return !target.agentId || target.agentId === host.agentId;
}

export function registerSpaceDialogHost(listener: () => void, host: DialogHostRegistration): () => void {
  const bus = getBus();
  bus.listeners.set(listener, host);
  return () => { bus.listeners.delete(listener); };
}

export function hasSpaceDialogHost(target?: DialogTarget): boolean {
  const { listeners } = getBus();
  if (listeners.size === 0) return false;
  if (!target) return true;
  for (const reg of listeners.values()) {
    if (matchesDialogHost(reg, target)) return true;
  }
  return false;
}

export function openDesignDialog(itemId: string, agentId?: string, target?: OpenDesignDialogTarget): void {
  const bus = getBus();
  const slug = target?.slug?.trim() || undefined;
  const designKey = target?.key?.trim() || undefined;
  bus.request = {
    kind: "design",
    itemId,
    ...(agentId ? { agentId } : {}),
    ...(slug ? { slug } : {}),
    ...(designKey ? { designKey } : {}),
    seq: ++bus.seq,
  };
  emit();
}

/** The header button's one-step path: opens the newest design belonging to this Space or its bound task (never another Space's). */
export function openLatestDesignDialog(
  workspaceId: string,
  agentId?: string,
  itemId?: string,
  designKey?: string,
  slug?: string,
): void {
  const bus = getBus();
  const cleanKey = designKey?.trim() || undefined;
  const cleanSlug = slug?.trim() || undefined;
  bus.request = {
    kind: "latest-design",
    workspaceId,
    ...(itemId ? { itemId } : {}),
    ...(agentId ? { agentId } : {}),
    ...(cleanKey ? { designKey: cleanKey } : {}),
    ...(cleanSlug ? { slug: cleanSlug } : {}),
    seq: ++bus.seq,
  };
  emit();
}

export function openTaskDialog(itemId: string, agentId?: string, workspaceId?: string): void {
  const bus = getBus();
  bus.request = {
    kind: "task",
    itemId,
    ...(agentId ? { agentId } : {}),
    ...(workspaceId ? { workspaceId } : {}),
    seq: ++bus.seq,
  };
  emit();
}

export function closeDesignDialog(): void {
  getBus().request = null;
  emit();
}

export function closeOwnerDialog(agentId: string): void {
  if (getBus().request?.agentId === agentId) closeDesignDialog();
}

export function useSpaceDialog(agentId: string, workspaceId?: string | null): DialogRequest | null {
  const normalizedWorkspaceId = workspaceId ?? null;
  const subscribe = useCallback(
    (listener: () => void) => registerSpaceDialogHost(listener, { agentId, workspaceId: normalizedWorkspaceId }),
    [agentId, normalizedWorkspaceId],
  );
  return useSyncExternalStore(
    subscribe,
    () => {
      const current = getBus().request;
      if (!current) return null;
      return matchesDialogHost({ agentId, workspaceId: normalizedWorkspaceId }, current) ? current : null;
    },
    () => null,
  );
}
