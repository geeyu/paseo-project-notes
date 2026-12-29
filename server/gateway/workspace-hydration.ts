import pLimit from "p-limit";
import { fetchDaemonWorkspace, fetchDaemonWorkspacesByIds } from "../daemon-rpc";
import { withTimeout } from "../timeout";
import {
  asHost,
  extractEntries,
  isRecord,
  nonEmptyString,
  type HostWorkspaceSnapshot,
} from "./identity";

export interface HydrateWorkspaceOptions {
  /**
   * - `"ref-first"` (default): prioritizes fresh `ref().refresh()` over stale `ref().current()`, then `get()`, `list()`, daemon fallback.
   * - `"list-first"`: reads cached `ref().current()` metadata, checks `list()`, then falls back to `ref().refresh()`, `get()`, daemon fallback.
   */
  strategy?: "ref-first" | "list-first";
  timeoutMs?: number;
  listTimeoutMs?: number;
  includeDaemonFallback?: boolean;
  /** Optional metadata key allowing immediate short-circuit when already present on `ref().current()` / `ref.metadata`. */
  fastMetadataKey?: string;
  hintRepoId?: string | null;
  enrichProject?: boolean;
}

/**
 * Multi-tier Workspace hydration: SDK `ref().refresh()` / `ref().current()` / `get()` / `list()`,
 * loopback daemon fallback (`fetchDaemonWorkspace`), and optional `projects.list()` enrichment.
 */
export async function hydrateWorkspace(
  paseo: unknown,
  workspaceId: string,
  options: HydrateWorkspaceOptions = {},
): Promise<HostWorkspaceSnapshot> {
  const wsId = workspaceId.trim();
  const strategy = options.strategy ?? "ref-first";
  const timeoutMs = options.timeoutMs ?? 1_500;
  const listTimeoutMs = options.listTimeoutMs ?? timeoutMs;
  const includeDaemonFallback = options.includeDaemonFallback !== false;

  const snap: HostWorkspaceSnapshot = {
    id: wsId,
    name: null,
    title: null,
    projectId: nonEmptyString(options.hintRepoId),
    projectDisplayName: null,
    projectRootPath: null,
    workspaceDirectory: null,
    status: null,
    archivedAt: null,
    archivingAt: null,
    metadata: null,
    found: false,
  };
  if (!wsId) return snap;

  let hasAuthoritativeMeta = false;
  const absorb = (raw: unknown, authoritative: boolean): void => {
    if (!isRecord(raw)) return;
    snap.found = true;
    const nextProjectId = nonEmptyString(raw.projectId);
    const nextDisplayName = nonEmptyString(raw.projectDisplayName);
    const nextRootPath = nonEmptyString(raw.projectRootPath);
    const nextDir = nonEmptyString(raw.workspaceDirectory) ?? nonEmptyString(raw.directory);
    const nextTitle = nonEmptyString(raw.title);
    const nextName = nonEmptyString(raw.name);
    const nextStatus = nonEmptyString(raw.status);
    const nextArchivedAt = nonEmptyString(raw.archivedAt);
    const nextArchivingAt = nonEmptyString(raw.archivingAt);

    if (authoritative) {
      if (nextProjectId) snap.projectId = nextProjectId;
      if (nextDisplayName) snap.projectDisplayName = nextDisplayName;
      if (nextRootPath) snap.projectRootPath = nextRootPath;
      if (nextDir) snap.workspaceDirectory = nextDir;
      if (nextTitle) snap.title = nextTitle;
      if (nextName) snap.name = nextName;
      if (nextStatus) snap.status = nextStatus;
      if (nextArchivedAt) snap.archivedAt = nextArchivedAt;
      if (nextArchivingAt) snap.archivingAt = nextArchivingAt;
      if (typeof raw.internal === "boolean") snap.internal = raw.internal;
      if (isRecord(raw.metadata)) {
        snap.metadata = { ...raw.metadata };
        hasAuthoritativeMeta = true;
      }
      return;
    }
    snap.projectId ??= nextProjectId;
    snap.projectDisplayName ??= nextDisplayName;
    snap.projectRootPath ??= nextRootPath;
    snap.workspaceDirectory ??= nextDir;
    snap.title ??= nextTitle;
    snap.name ??= nextName;
    snap.status ??= nextStatus;
    snap.archivedAt ??= nextArchivedAt;
    snap.archivingAt ??= nextArchivingAt;
    if (snap.internal === undefined && typeof raw.internal === "boolean") snap.internal = raw.internal;
    if (!hasAuthoritativeMeta && isRecord(raw.metadata)) {
      snap.metadata = snap.metadata ? { ...raw.metadata, ...snap.metadata } : { ...raw.metadata };
    }
  };

  const host = asHost(paseo);
  const workspaces = host && isRecord(host.workspaces) ? host.workspaces : null;

  if (workspaces) {
    try {
      let refreshedObj: unknown = null;
      const ref = typeof workspaces.ref === "function" ? workspaces.ref(wsId) : null;

      if (strategy === "list-first") {
        // 1. Cached ref metadata (zero I/O)
        if (isRecord(ref)) {
          const cur = typeof ref.current === "function" ? ref.current() : null;
          if (isRecord(cur)) absorb(cur, false);
          if (!hasAuthoritativeMeta && !snap.metadata && isRecord(ref.metadata)) {
            snap.metadata = { ...ref.metadata };
          }
          if (!snap.workspaceDirectory && typeof ref.directory === "string" && ref.directory.trim()) {
            snap.workspaceDirectory = ref.directory.trim();
          }
        }
        // 2. workspaces.list()
        let foundInList = false;
        if (typeof workspaces.list === "function") {
          const listed = await withTimeout(
            Promise.resolve(workspaces.list({ page: { limit: 200 } })),
            listTimeoutMs,
          ).catch(() => null);
          const entries = extractEntries(listed);
          const found = entries?.find(entry => isRecord(entry) && nonEmptyString(entry.id) === wsId);
          if (isRecord(found)) {
            foundInList = true;
            absorb(found, true);
          }
        }
        // 3. Direct ref().refresh() + get() fallback for projectless/managed Spaces omitted from list()
        if (!foundInList) {
          if (isRecord(ref) && typeof ref.refresh === "function") {
            refreshedObj = await withTimeout(Promise.resolve(ref.refresh()), timeoutMs).catch(() => null);
            if (isRecord(refreshedObj)) absorb(refreshedObj, true);
          }
          if (!isRecord(refreshedObj) && typeof workspaces.get === "function") {
            const got = await withTimeout(Promise.resolve(workspaces.get(wsId)), timeoutMs).catch(() => null);
            if (isRecord(got)) {
              refreshedObj = got;
              absorb(got, true);
            }
          }
          if (includeDaemonFallback && !isRecord(refreshedObj) && (!snap.workspaceDirectory || !snap.metadata)) {
            const daemonSnap = await fetchDaemonWorkspace(wsId).catch(() => null);
            if (daemonSnap) absorb(daemonSnap, true);
          }
        }
      } else {
        // strategy === "ref-first"
        if (isRecord(ref)) {
          const cur = typeof ref.current === "function" ? ref.current() : null;
          if (options.fastMetadataKey) {
            const curMeta = isRecord(cur) && isRecord(cur.metadata)
              ? cur.metadata
              : (isRecord(ref.metadata) ? ref.metadata : null);
            if (curMeta && curMeta[options.fastMetadataKey] != null) {
              if (isRecord(cur)) absorb(cur, false);
              snap.metadata = { ...curMeta };
              snap.found = true;
              return snap;
            }
          }
          // Prioritize fresh `ref.refresh()` over stale `ref.current()` so flags like `POOL_UNASSIGNED_BY_USER` are never masked.
          if (typeof ref.refresh === "function") {
            refreshedObj = await withTimeout(Promise.resolve(ref.refresh()), timeoutMs).catch(() => null);
            if (isRecord(refreshedObj)) absorb(refreshedObj, true);
          }
          if (isRecord(cur)) absorb(cur, false);
          if (!hasAuthoritativeMeta && !snap.metadata && isRecord(ref.metadata)) {
            snap.metadata = { ...ref.metadata };
          }
          if (!snap.workspaceDirectory && typeof ref.directory === "string" && ref.directory.trim()) {
            snap.workspaceDirectory = ref.directory.trim();
          }
          if (
            options.fastMetadataKey
            && (
              (snap.metadata && snap.metadata[options.fastMetadataKey] != null)
              || (isRecord(refreshedObj) && refreshedObj.metadata === undefined)
            )
          ) {
            return snap;
          }
        }
        if ((!isRecord(refreshedObj) || !snap.projectId || !snap.metadata) && typeof workspaces.get === "function") {
          const got = await withTimeout(Promise.resolve(workspaces.get(wsId)), timeoutMs).catch(() => null);
          if (isRecord(got)) {
            refreshedObj = refreshedObj ?? got;
            absorb(got, true);
            if (options.fastMetadataKey && (snap.metadata || got.metadata === undefined)) {
              return snap;
            }
          }
        }
        if ((!snap.projectId || !snap.projectDisplayName || !snap.metadata) && typeof workspaces.list === "function") {
          const listed = await withTimeout(
            Promise.resolve(workspaces.list({ page: { limit: 200 } })),
            listTimeoutMs,
          ).catch(() => null);
          const entries = extractEntries(listed);
          const found = entries?.find(entry => isRecord(entry) && nonEmptyString(entry.id) === wsId);
          if (isRecord(found)) {
            refreshedObj = refreshedObj ?? found;
            absorb(found, false);
          }
        }
        if (includeDaemonFallback && !isRecord(refreshedObj)) {
          const daemonSnap = await fetchDaemonWorkspace(wsId).catch(() => null);
          if (daemonSnap) absorb(daemonSnap, true);
        }
      }
    } catch {
      /* Host lookup failures must never crash callers */
    }
  } else if (includeDaemonFallback) {
    const daemonSnap = await fetchDaemonWorkspace(wsId).catch(() => null);
    if (daemonSnap) absorb(daemonSnap, true);
  }

  if (options.enrichProject && snap.projectId && (!snap.projectDisplayName || !snap.projectRootPath) && host?.projects?.list) {
    try {
      const listed = await withTimeout(Promise.resolve(host.projects.list()), timeoutMs).catch(() => null);
      const projects = isRecord(listed) && Array.isArray(listed.projects) ? listed.projects : [];
      const found = projects.find(entry => isRecord(entry) && nonEmptyString(entry.projectId) === snap.projectId);
      if (isRecord(found)) {
        snap.projectDisplayName ??= nonEmptyString(found.projectDisplayName);
        snap.projectRootPath ??= nonEmptyString(found.projectRootPath);
      }
    } catch {
      /* Swallow host project directory failures */
    }
  }

  return snap;
}

/**
 * Batch workspace hydration: reads `workspaces.list()`, concurrently refreshes missing IDs via
 * `workspaces.ref(id).refresh()`, and falls back to `fetchDaemonWorkspacesByIds` for projectless/archived Spaces.
 */
export async function hydrateWorkspacesBatch(
  paseo: unknown,
  workspaceIds: Iterable<string>,
  options: { listTimeoutMs?: number; refTimeoutMs?: number; maxHydrate?: number; concurrency?: number } = {},
): Promise<Map<string, HostWorkspaceSnapshot>> {
  const out = new Map<string, HostWorkspaceSnapshot>();
  const targetIds = [...new Set([...workspaceIds].map(id => id.trim()).filter(Boolean))];
  const host = asHost(paseo);
  const workspaces = host && isRecord(host.workspaces) ? host.workspaces : null;
  const listTimeoutMs = options.listTimeoutMs ?? 2_500;
  const refTimeoutMs = options.refTimeoutMs ?? 1_500;
  const maxHydrate = options.maxHydrate ?? 12;
  const concurrency = options.concurrency ?? 6;

  const toSnapshot = (id: string, raw: Record<string, unknown>): HostWorkspaceSnapshot => ({
    id,
    name: nonEmptyString(raw.name),
    title: nonEmptyString(raw.title),
    projectId: nonEmptyString(raw.projectId),
    projectDisplayName: nonEmptyString(raw.projectDisplayName),
    projectRootPath: nonEmptyString(raw.projectRootPath),
    workspaceDirectory:
      nonEmptyString(raw.workspaceDirectory) ?? nonEmptyString(raw.directory) ?? nonEmptyString(raw.projectRootPath),
    status: nonEmptyString(raw.status),
    archivedAt: nonEmptyString(raw.archivedAt),
    archivingAt: nonEmptyString(raw.archivingAt),
    ...(typeof raw.internal === "boolean" ? { internal: raw.internal } : {}),
    metadata: isRecord(raw.metadata) ? { ...raw.metadata } : null,
    found: true,
  });

  if (workspaces && typeof workspaces.list === "function") {
    const listed = await withTimeout(
      Promise.resolve(workspaces.list({ page: { limit: 200 } })),
      listTimeoutMs,
    ).catch(() => null);
    for (const entry of extractEntries(listed) ?? []) {
      if (!isRecord(entry)) continue;
      const id = nonEmptyString(entry.id);
      if (id) out.set(id, toSnapshot(id, entry));
    }
  }

  const missing = targetIds.filter(id => !out.has(id)).slice(0, maxHydrate);
  if (missing.length > 0 && workspaces && typeof workspaces.ref === "function") {
    const limit = pLimit(concurrency);
    await Promise.all(
      missing.map(id =>
        limit(async () => {
          try {
            const ref = workspaces.ref!(id);
            const refreshed = typeof ref?.refresh === "function"
              ? await withTimeout(Promise.resolve(ref.refresh()), refTimeoutMs).catch(() => null)
              : null;
            if (isRecord(refreshed)) {
              out.set(id, toSnapshot(id, refreshed));
            }
          } catch { /* best-effort direct hydration */ }
        }),
      ),
    );
  }

  const stillMissing = missing.filter(id => !out.has(id));
  if (stillMissing.length > 0) {
    const daemonMap = await fetchDaemonWorkspacesByIds(stillMissing).catch(() => new Map());
    for (const [id, daemonSnap] of daemonMap) {
      out.set(id, toSnapshot(id, daemonSnap as unknown as Record<string, unknown>));
    }
  }

  return out;
}

/** Safely writes metadata keys to a Paseo workspace; swallows unsupported-host or transient errors. */
export async function setWorkspaceMetadata(
  paseo: unknown,
  workspaceId: string,
  patch: Record<string, unknown>,
): Promise<boolean> {
  const wsId = workspaceId.trim();
  if (!wsId) return false;
  const host = asHost(paseo);
  const workspaces = host && isRecord(host.workspaces) ? host.workspaces : null;
  if (!workspaces) return false;
  try {
    if (typeof workspaces.ref === "function") {
      const handle = workspaces.ref(wsId);
      if (isRecord(handle) && typeof handle.setMetadata === "function") {
        await handle.setMetadata(patch);
        return true;
      }
    }
    if (typeof workspaces.setMetadata === "function") {
      await workspaces.setMetadata(wsId, patch);
      return true;
    }
    return false;
  } catch {
    return false;
  }
}
