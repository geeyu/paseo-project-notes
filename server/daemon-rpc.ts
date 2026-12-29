import { randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { LRUCache } from "lru-cache";
import { z } from "zod";
import { statKey } from "./atomic-io";
import { getRuntimeConfig } from "./runtime-config";

const DEFAULT_PORT = 6767;
const FETCH_WORKSPACE_TIMEOUT_MS = 1_500;
const FETCH_WORKSPACES_BATCH_TIMEOUT_MS = 1_800;
const MAX_BATCH_WORKSPACE_IDS = 12;
const MAX_TOTAL_BATCH_WORKSPACE_IDS = 36;
const WORKSPACE_CACHE_TTL_MS = 15_000;
const WORKSPACE_CACHE_MAX_ENTRIES = 512;
const INVALIDATION_GEN_MAX_ENTRIES = 1_024;
const FrameSchema = z.object({ type: z.literal("session"), message: z.object({ type: z.string(), payload: z.unknown() }) });
const ReplySchema = z.object({ requestId: z.string().optional(), accepted: z.boolean().optional(), status: z.string().optional(), error: z.unknown().optional() });
const ConfigSchema = z.object({ daemon: z.object({ listen: z.string().optional() }).optional() });

export interface DaemonWorkspaceSnapshot {
  id: string;
  name?: string | null;
  title?: string | null;
  projectId?: string | null;
  projectDisplayName?: string | null;
  workspaceDirectory?: string | null;
  status?: string | null;
  activityAt?: string | null;
  archivedAt?: string | null;
  archivingAt?: string | null;
  internal?: boolean;
  metadata?: Record<string, unknown>;
}

interface WorkspaceCacheEntry {
  value: DaemonWorkspaceSnapshot | null;
}

const workspaceCache = new LRUCache<string, WorkspaceCacheEntry>({
  max: WORKSPACE_CACHE_MAX_ENTRIES,
  ttl: WORKSPACE_CACHE_TTL_MS,
});
const inFlightWorkspaceFetches = new Map<string, Promise<DaemonWorkspaceSnapshot | null>>();
let cacheGeneration = 0;
let globalClearGeneration = 0;
const keyInvalidationGeneration = new LRUCache<string, number>({
  max: INVALIDATION_GEN_MAX_ENTRIES,
});

interface CachedDaemonFiles {
  home: string;
  configKey: string;
  passwordKey: string;
  configListen: string | undefined;
  configExists: boolean;
  password: string;
  passwordExists: boolean;
}

let daemonFilesCache: CachedDaemonFiles | null = null;

/** Clears the in-memory daemon workspace TTL cache and singleflight table (primarily for unit tests). */
export function clearDaemonWorkspaceCache(): void {
  cacheGeneration += 1;
  globalClearGeneration = cacheGeneration;
  workspaceCache.clear();
  inFlightWorkspaceFetches.clear();
  keyInvalidationGeneration.clear();
  daemonFilesCache = null;
}

/**
 * Invalidates either one workspace's daemon cache entry or the entire cache.
 * Advances generation counters so concurrent in-flight fetches cannot write back stale snapshots.
 */
export function invalidateDaemonWorkspaceCache(workspaceId?: string): void {
  const id = typeof workspaceId === "string" ? workspaceId.trim() : "";
  if (!id) {
    clearDaemonWorkspaceCache();
    return;
  }
  cacheGeneration += 1;
  keyInvalidationGeneration.set(id, cacheGeneration);
  workspaceCache.delete(id);
  inFlightWorkspaceFetches.delete(id);
}

function canWriteCache(workspaceId: string, batchGen: number): boolean {
  if (globalClearGeneration > batchGen) return false;
  const keyGen = keyInvalidationGeneration.peek(workspaceId) ?? 0;
  return keyGen <= batchGen;
}

function getCachedWorkspace(workspaceId: string): DaemonWorkspaceSnapshot | null | undefined {
  const entry = workspaceCache.get(workspaceId);
  return entry ? entry.value : undefined;
}

function setCachedWorkspace(workspaceId: string, value: DaemonWorkspaceSnapshot | null): void {
  workspaceCache.set(workspaceId, { value });
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asNullableString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function parseDaemonWorkspaceSnapshot(raw: unknown): DaemonWorkspaceSnapshot | null {
  if (!isPlainRecord(raw)) return null;
  const id = asNullableString(raw.id);
  if (!id) return null;
  return {
    id,
    name: asNullableString(raw.name),
    title: asNullableString(raw.title),
    projectId: asNullableString(raw.projectId),
    projectDisplayName: asNullableString(raw.projectDisplayName),
    workspaceDirectory:
      asNullableString(raw.workspaceDirectory)
      ?? asNullableString(raw.directory)
      ?? asNullableString(raw.projectRootPath),
    status: asNullableString(raw.status),
    activityAt:
      asNullableString(raw.activityAt)
      ?? asNullableString(raw.statusEnteredAt)
      ?? asNullableString(raw.updatedAt),
    archivedAt: asNullableString(raw.archivedAt),
    archivingAt: asNullableString(raw.archivingAt),
    ...(typeof raw.internal === "boolean" ? { internal: raw.internal } : {}),
    ...(isPlainRecord(raw.metadata) ? { metadata: raw.metadata } : {}),
  };
}

/**
 * Fetches a single workspace snapshot directly from the local Paseo daemon loopback WebSocket
 * advertising `capabilities: { projectless_workspaces: true }`.
 * Used as a fallback when plugin SDK `workspaces.ref(id).refresh()` omits projectless Spaces.
 * Never throws; returns `null` under Vitest unless `forceInTest` is explicitly enabled.
 */
export async function fetchDaemonWorkspace(
  workspaceId: string,
  options?: { timeoutMs?: number; forceInTest?: boolean },
): Promise<DaemonWorkspaceSnapshot | null> {
  if (getRuntimeConfig().isTest && !options?.forceInTest) return null;
  const id = workspaceId.trim();
  if (!id) return null;

  const cached = getCachedWorkspace(id);
  if (cached !== undefined) return cached;

  const existing = inFlightWorkspaceFetches.get(id);
  if (existing) return existing;

  const batch = await fetchDaemonWorkspacesByIds([id], {
    timeoutMs: options?.timeoutMs ?? FETCH_WORKSPACE_TIMEOUT_MS,
    forceInTest: options?.forceInTest,
  });
  return batch.get(id) ?? null;
}

/**
 * Batch-fetches missing workspaces over loopback WebSocket connections (first resolving all cached
 * and in-flight hits, then chunking up to 36 uncached misses into batches of 12) and populates
 * the 15s LRU cache ONLY for authoritatively answered IDs (never negatively caching timeouts/errors).
 */
export async function fetchDaemonWorkspacesByIds(
  ids: readonly string[],
  options?: { timeoutMs?: number; forceInTest?: boolean },
): Promise<Map<string, DaemonWorkspaceSnapshot>> {
  const result = new Map<string, DaemonWorkspaceSnapshot>();
  if (getRuntimeConfig().isTest && !options?.forceInTest) return result;

  const uniqueIds: string[] = [];
  const seen = new Set<string>();
  for (const rawId of ids) {
    const id = typeof rawId === "string" ? rawId.trim() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    uniqueIds.push(id);
  }
  if (uniqueIds.length === 0) return result;

  const pendingPromises: Array<{ id: string; promise: Promise<DaemonWorkspaceSnapshot | null> }> = [];
  const missedIds: string[] = [];

  for (const id of uniqueIds) {
    const cached = getCachedWorkspace(id);
    if (cached !== undefined) {
      if (cached) result.set(id, cached);
      continue;
    }
    const existing = inFlightWorkspaceFetches.get(id);
    if (existing) {
      pendingPromises.push({ id, promise: existing });
      continue;
    }
    if (missedIds.length < MAX_TOTAL_BATCH_WORKSPACE_IDS) {
      missedIds.push(id);
    }
  }

  if (missedIds.length > 0) {
    const timeoutMs = options?.timeoutMs ?? FETCH_WORKSPACES_BATCH_TIMEOUT_MS;
    const chunks: string[][] = [];
    for (let i = 0; i < missedIds.length; i += MAX_BATCH_WORKSPACE_IDS) {
      chunks.push(missedIds.slice(i, i + MAX_BATCH_WORKSPACE_IDS));
    }

    for (const chunk of chunks) {
      const batchGen = cacheGeneration;
      const chunkResolvers = new Map<string, (value: DaemonWorkspaceSnapshot | null) => void>();
      const chunkPromises = new Map<string, Promise<DaemonWorkspaceSnapshot | null>>();

      for (const id of chunk) {
        let resolveSelf!: (value: DaemonWorkspaceSnapshot | null) => void;
        const promise = new Promise<DaemonWorkspaceSnapshot | null>(resolve => {
          resolveSelf = resolve;
        });
        inFlightWorkspaceFetches.set(id, promise);
        chunkResolvers.set(id, resolveSelf);
        chunkPromises.set(id, promise);
        pendingPromises.push({ id, promise });
      }

      void queryDaemonWorkspacesOnce(chunk, timeoutMs)
        .then(fetched => {
          for (const id of chunk) {
            const authoritative = fetched !== null && fetched.has(id);
            const snapshot = authoritative ? (fetched.get(id) ?? null) : null;
            if (authoritative && canWriteCache(id, batchGen)) {
              setCachedWorkspace(id, snapshot);
            }
            chunkResolvers.get(id)?.(snapshot);
          }
        })
        .catch(() => {
          for (const id of chunk) {
            chunkResolvers.get(id)?.(null);
          }
        })
        .finally(() => {
          for (const id of chunk) {
            const ownPromise = chunkPromises.get(id);
            if (ownPromise && inFlightWorkspaceFetches.get(id) === ownPromise) {
              inFlightWorkspaceFetches.delete(id);
            }
          }
        });
    }
  }

  const settled = await Promise.all(pendingPromises.map(async ({ id, promise }) => ({ id, value: await promise })));
  for (const { id, value } of settled) {
    if (value) result.set(id, value);
  }
  return result;
}

/**
 * Parses a daemon `listen` address (`host:port`, `:port`, `[::1]:port`) into a loopback WS URL.
 * Rejects Unix sockets, missing/non-numeric ports, and unbracketed or portless IPv6 literals.
 */
function parseListenAddress(rawListen: string): string | null {
  const listen = rawListen.trim();
  if (!listen || listen.startsWith("/") || listen.startsWith("unix:")) return null;
  let host: string;
  let port: string;
  if (listen.startsWith("[")) {
    const closeBracket = listen.indexOf("]");
    if (closeBracket < 0 || listen[closeBracket + 1] !== ":") return null;
    host = listen.slice(1, closeBracket);
    port = listen.slice(closeBracket + 2);
  } else {
    const separator = listen.lastIndexOf(":");
    if (separator < 0 || listen.indexOf(":") !== separator) return null;
    host = listen.slice(0, separator);
    port = listen.slice(separator + 1);
  }
  if (!/^\d+$/.test(port)) return null;
  const portNum = Number(port);
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return null;
  const loopback = host === "" || host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  return `ws://${loopback.includes(":") ? `[${loopback}]` : loopback}:${portNum}/ws`;
}

/** Reads `$PASEO_HOME/config.json` and `$PASEO_HOME/cli-password` with `statKey` caching so unchanged files skip disk reads. */
async function readCachedDaemonFiles(): Promise<CachedDaemonFiles> {
  const home = getRuntimeConfig().paseoHome;
  const configPath = join(home, "config.json");
  const passwordPath = join(home, "cli-password");
  const [configInfo, passwordInfo] = await Promise.all([
    stat(configPath, { bigint: true }).catch(() => null),
    stat(passwordPath, { bigint: true }).catch(() => null),
  ]);
  const configKey = configInfo?.isFile() ? statKey(configInfo) : "missing";
  const passwordKey = passwordInfo?.isFile() ? statKey(passwordInfo) : "missing";
  if (
    daemonFilesCache
    && daemonFilesCache.home === home
    && daemonFilesCache.configKey === configKey
    && daemonFilesCache.passwordKey === passwordKey
  ) {
    return daemonFilesCache;
  }
  const [configRaw, passwordRaw] = await Promise.all([
    configKey !== "missing" ? readFile(configPath, "utf8").catch(() => null) : Promise.resolve(null),
    passwordKey !== "missing" ? readFile(passwordPath, "utf8").catch(() => null) : Promise.resolve(null),
  ]);
  let configListen: string | undefined;
  if (configRaw !== null) {
    try {
      configListen = ConfigSchema.parse(JSON.parse(configRaw)).daemon?.listen;
    } catch {
      configListen = undefined;
    }
  }
  const entry: CachedDaemonFiles = {
    home,
    configKey,
    passwordKey,
    configListen,
    configExists: configRaw !== null,
    password: (passwordRaw ?? "").trim(),
    passwordExists: passwordRaw !== null,
  };
  daemonFilesCache = entry;
  return entry;
}

/**
 * Resolves loopback WS endpoint + CLI password; returns `null` immediately when neither
 * `PASEO_LISTEN` nor `$PASEO_HOME/config.json` nor `$PASEO_HOME/cli-password` exists.
 */
async function readDaemonLoopbackConfig(): Promise<{ url: string; password: string } | null> {
  const runtime = getRuntimeConfig();
  const envListen = runtime.env.PASEO_LISTEN?.trim() || undefined;
  const explicitDaemonUrl = runtime.env.PASEO_DAEMON_URL?.trim() || undefined;
  const files = await readCachedDaemonFiles();
  if (!envListen && !explicitDaemonUrl && !files.configExists && !files.passwordExists) {
    return null;
  }
  if (!envListen && explicitDaemonUrl) {
    return {
      url: explicitDaemonUrl,
      password: files.password,
    };
  }
  const listen = envListen ?? files.configListen ?? `127.0.0.1:${runtime.env.PORT ?? DEFAULT_PORT}`;
  const url = parseListenAddress(listen);
  if (!url) return null;
  return {
    url,
    password: files.password,
  };
}

/**
 * Opens one loopback WS session, sends `fetch_workspace_request` for every ID in `workspaceIds`,
 * and collects ONLY authoritatively answered IDs (`fetch_workspace_response` or `rpc_error`) within `timeoutMs`.
 * Returns `null` when loopback configuration is absent or socket creation fails; unresponded IDs on timeout
 * or premature close are omitted from the returned Map so callers never negatively cache transient failures.
 */
async function queryDaemonWorkspacesOnce(
  workspaceIds: readonly string[],
  timeoutMs: number,
): Promise<Map<string, DaemonWorkspaceSnapshot | null> | null> {
  const config = await readDaemonLoopbackConfig().catch(() => null);
  if (!config) return null;

  const resolved = new Map<string, DaemonWorkspaceSnapshot | null>();
  const pendingByReqId = new Map<string, string>();
  const pendingByWsId = new Map<string, string>();
  const sessionId = randomUUID();

  let socket: WebSocket;
  try {
    socket = new WebSocket(config.url);
  } catch {
    return null;
  }

  let settled = false;
  let sentRequests = false;

  await new Promise<void>(resolve => {
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.onopen = null;
      socket.onmessage = null;
      socket.onerror = null;
      socket.onclose = null;
      try { socket.close(); } catch { /* ignore */ }
      resolve();
    };

    const timer = setTimeout(finish, Math.max(50, timeoutMs));
    (timer as { unref?: () => void }).unref?.();

    socket.onopen = () => {
      try {
        socket.send(JSON.stringify({
          type: "hello",
          clientId: `paseo-project-notes-${sessionId}`,
          clientType: "cli",
          protocolVersion: 1,
          capabilities: { projectless_workspaces: true },
          ...(config.password ? { auth: { kind: "password", password: config.password } } : {}),
        }));
      } catch {
        finish();
      }
    };

    socket.onerror = finish;
    socket.onclose = finish;

    socket.onmessage = event => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(String(event.data));
      } catch {
        return;
      }
      const frame = FrameSchema.safeParse(parsed);
      if (!frame.success) return;
      const { type, payload } = frame.data.message;
      if (!isPlainRecord(payload)) return;

      if (type === "status" && payload.status === "server_info") {
        if (sentRequests) return;
        sentRequests = true;
        try {
          for (const wsId of workspaceIds) {
            const reqId = randomUUID();
            pendingByReqId.set(reqId, wsId);
            pendingByWsId.set(wsId, reqId);
            socket.send(JSON.stringify({
              type: "session",
              message: { type: "fetch_workspace_request", requestId: reqId, workspaceId: wsId },
            }));
          }
        } catch {
          finish();
        }
        return;
      }

      if (type === "fetch_workspace_response") {
        const reqId = typeof payload.requestId === "string" && payload.requestId ? payload.requestId : null;
        const snapId = isPlainRecord(payload.workspace) ? asNullableString(payload.workspace.id) : null;
        let matchedReqId: string | null = null;
        if (reqId && pendingByReqId.has(reqId)) {
          matchedReqId = reqId;
        } else if (!reqId && snapId && pendingByWsId.has(snapId)) {
          matchedReqId = pendingByWsId.get(snapId)!;
        } else if (!reqId && pendingByReqId.size === 1) {
          const [onlyReqId, onlyWsId] = pendingByReqId.entries().next().value as [string, string];
          if (!snapId || snapId === onlyWsId) {
            matchedReqId = onlyReqId;
          }
        }
        if (!matchedReqId) return;
        const wsId = pendingByReqId.get(matchedReqId)!;
        pendingByReqId.delete(matchedReqId);
        if (pendingByWsId.get(wsId) === matchedReqId) pendingByWsId.delete(wsId);
        resolved.set(wsId, parseDaemonWorkspaceSnapshot(payload.workspace));
        if (pendingByReqId.size === 0) finish();
        return;
      }

      if (type === "rpc_error") {
        const reqId = typeof payload.requestId === "string" && payload.requestId ? payload.requestId : null;
        if (!reqId || !pendingByReqId.has(reqId)) return;
        const wsId = pendingByReqId.get(reqId)!;
        pendingByReqId.delete(reqId);
        if (pendingByWsId.get(wsId) === reqId) pendingByWsId.delete(wsId);
        resolved.set(wsId, null);
        if (pendingByReqId.size === 0) finish();
      }
    };
  });

  return resolved;
}

/**
 * Unarchive a workspace and recreate its worktree, the request the app's History → Restore button sends. Paseo's
 * plugin API has no restore call, so this opens a short-lived loopback session (the daemon's own protocol).
 */
export async function restoreWorkspace(workspaceId: string): Promise<void> {
  await request(
    requestId => ({ type: "workspace.recovery.restore.request", workspaceId, requestId }),
    (type, reply) => {
      if (type !== "workspace.recovery.restore.response") return undefined;
      return reply.accepted ? null : errorText(reply.error, "The daemon rejected the restore");
    },
  );
  invalidateDaemonWorkspaceCache(workspaceId);
}

/** Unarchive an agent and reload its conversation from disk without sending it a message. */
export function unarchiveAgent(agentId: string): Promise<void> {
  return request(
    requestId => ({ type: "refresh_agent_request", agentId, requestId }),
    (type, reply) => {
      if (type === "status" && reply.status === "agent_refreshed") return null;
      if (type === "rpc_error") return errorText(reply.error, "The daemon could not unarchive the agent");
      return undefined;
    },
  );
}

async function request(build: (requestId: string) => Record<string, unknown>, settle: (type: string, reply: z.infer<typeof ReplySchema>) => string | null | undefined): Promise<void> {
  // Read the endpoint and password before opening the socket: handlers attach in the same synchronous block, so the
  // dial can never complete (and fire `open`) while this function is still awaiting the password file.
  const files = await readCachedDaemonFiles();
  const url = resolveDaemonWebSocketUrl(files);
  const password = files.password;
  const requestId = randomUUID();
  const socket = new WebSocket(url);
  let settled = false;
  let sent = false;
  let settleOutcome: (error: Error | null) => void = () => undefined;
  const promise = new Promise<void>((resolve, reject) => { settleOutcome = error => { if (error) reject(error); else resolve(); }; });
  const finish = (error: string | null) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    settleOutcome(error ? new Error(error) : null);
  };
  const timer = setTimeout(() => finish("Timed out waiting for the daemon"), getRuntimeConfig().daemonTimeoutMs);
  (timer as { unref?: () => void }).unref?.();
  // The local daemon asks its clients for the CLI password; the plugin subprocess runs on the same machine.
  socket.onopen = () => {
    try {
      socket.send(JSON.stringify({
        type: "hello",
        clientId: `paseo-project-notes-${requestId}`,
        clientType: "cli",
        protocolVersion: 1,
        capabilities: { projectless_workspaces: true },
        ...(password ? { auth: { kind: "password", password } } : {}),
      }));
    } catch (err) {
      finish(errorText(err, `Cannot reach the daemon at ${url}`));
    }
  };
  socket.onerror = () => finish(`Cannot reach the daemon at ${url}`);
  socket.onclose = event => finish(`The daemon closed the connection (${event.code})`);
  socket.onmessage = event => {
    let parsed: unknown;
    try { parsed = JSON.parse(String(event.data)); } catch { return; }
    const frame = FrameSchema.safeParse(parsed);
    if (!frame.success) return;
    const { type, payload } = frame.data.message;
    const reply = ReplySchema.safeParse(payload);
    if (!reply.success) return;
    if (type === "status" && reply.data.status === "server_info") {
      if (sent) return;
      sent = true;
      try {
        socket.send(JSON.stringify({ type: "session", message: build(requestId) }));
      } catch (err) {
        finish(errorText(err, `Failed to send request to daemon at ${url}`));
      }
      return;
    }
    if (reply.data.requestId !== requestId) return;
    const outcome = settle(type, reply.data);
    if (outcome !== undefined) finish(outcome);
  };
  try {
    await promise;
  } finally {
    clearTimeout(timer);
    socket.onopen = null;
    socket.onmessage = null;
    socket.onerror = null;
    socket.onclose = null;
    try { socket.close(); } catch { /* ignore */ }
  }
}

function errorText(error: unknown, fallback: string): string {
  if (typeof error === "string" && error) return error;
  if (error && typeof error === "object" && "message" in error) return String(error.message);
  return fallback;
}

/** The local daemon's WebSocket endpoint: its configured listen address, else the default port. */
function resolveDaemonWebSocketUrl(files: CachedDaemonFiles): string {
  const runtime = getRuntimeConfig();
  const envListen = runtime.env.PASEO_LISTEN?.trim();
  const explicitDaemonUrl = runtime.env.PASEO_DAEMON_URL?.trim();
  if (!envListen && explicitDaemonUrl) return explicitDaemonUrl;
  const listen = envListen || files.configListen || `127.0.0.1:${runtime.env.PORT ?? DEFAULT_PORT}`;
  if (listen.startsWith("/") || listen.startsWith("unix:")) throw new Error(`The daemon listens on a Unix socket (${listen}), which this plugin does not support`);
  const url = parseListenAddress(listen);
  if (!url) throw new Error(`Invalid daemon listen address (${listen})`);
  return url;
}
