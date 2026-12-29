import { homedir } from "node:os";
import path from "node:path";

const PLUGIN_ID = "paseo-project-notes";

export const DEFAULT_DAEMON_TIMEOUT_MS = 120_000;
export const DEFAULT_GIT_TIMEOUT_MS = 8_000;

export interface RuntimeConfig {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly isTest: boolean;
  readonly paseoHome: string;
  readonly pluginDataRoot: string;
  readonly daemonUrl?: string;
  readonly daemonTimeoutMs: number;
  readonly gitTimeoutMs: number;
}

function resolveHomeDir(env: Readonly<Record<string, string | undefined>>): string {
  let home = env.PASEO_HOME?.trim() || path.join(homedir(), ".paseo");
  if (home === "~") home = homedir();
  else if (home.startsWith("~/")) home = path.join(homedir(), home.slice(2));
  return path.resolve(home);
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  const trimmed = raw?.trim();
  if (!trimmed || !/^\d+$/.test(trimmed)) return fallback;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Parses a daemon `listen` address (`host:port`, `:port`, `[::1]:port`) or full WS/HTTP URL into a daemon URL.
 * Returns `undefined` for empty values, Unix sockets, or malformed addresses.
 */
function parseDaemonUrlFromEnv(env: Readonly<Record<string, string | undefined>>): string | undefined {
  const explicitUrl = env.PASEO_DAEMON_URL?.trim();
  if (explicitUrl) return explicitUrl;

  const rawListen = env.PASEO_LISTEN?.trim();
  if (!rawListen || rawListen.startsWith("/") || rawListen.startsWith("unix:")) return undefined;
  if (/^(?:wss?|https?):\/\//i.test(rawListen)) return rawListen;

  let host: string;
  let port: string;
  if (rawListen.startsWith("[")) {
    const closeBracket = rawListen.indexOf("]");
    if (closeBracket < 0 || rawListen[closeBracket + 1] !== ":") return undefined;
    host = rawListen.slice(1, closeBracket);
    port = rawListen.slice(closeBracket + 2);
  } else {
    const separator = rawListen.lastIndexOf(":");
    if (separator < 0 || rawListen.indexOf(":") !== separator) return undefined;
    host = rawListen.slice(0, separator);
    port = rawListen.slice(separator + 1);
  }
  if (!/^\d+$/.test(port)) return undefined;
  const portNum = Number(port);
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return undefined;
  const loopback = host === "" || host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  return `ws://${loopback.includes(":") ? `[${loopback}]` : loopback}:${portNum}/ws`;
}

/** Builds an immutable `RuntimeConfig` snapshot from `env` (defaulting to `process.env`). */
export function createRuntimeConfig(
  env: Record<string, string | undefined> = process.env,
): RuntimeConfig {
  const snapshot: Readonly<Record<string, string | undefined>> = Object.freeze({ ...env });
  const home = resolveHomeDir(snapshot);
  const dataRoot = path.join(home, "plugin-data", PLUGIN_ID);
  const isTest = Boolean(snapshot.VITEST || snapshot.NODE_ENV === "test");
  const daemonUrl = parseDaemonUrlFromEnv(snapshot);
  const daemonTimeoutMs = parsePositiveInt(snapshot.PASEO_DAEMON_TIMEOUT_MS, DEFAULT_DAEMON_TIMEOUT_MS);
  const gitTimeoutMs = parsePositiveInt(snapshot.PASEO_GIT_TIMEOUT_MS, DEFAULT_GIT_TIMEOUT_MS);

  return Object.freeze({
    env: snapshot,
    isTest,
    paseoHome: home,
    pluginDataRoot: dataRoot,
    ...(daemonUrl !== undefined ? { daemonUrl } : {}),
    daemonTimeoutMs,
    gitTimeoutMs,
  });
}

const CACHE_FINGERPRINT_KEYS = [
  "PASEO_HOME",
  "PASEO_DAEMON_URL",
  "PASEO_LISTEN",
  "PORT",
  "PASEO_DAEMON_TIMEOUT_MS",
  "PASEO_GIT_TIMEOUT_MS",
  "VITEST",
  "NODE_ENV",
  "PROJECT_NOTES_CLI",
  "PASEO_DESIGN_REPO",
] as const;

let cachedDefaultFingerprint: string | null = null;
let cachedDefaultConfig: RuntimeConfig | null = null;

function fingerprintEnv(env: Record<string, string | undefined>): string {
  let out = String(Object.keys(env).length);
  for (const key of CACHE_FINGERPRINT_KEYS) {
    const val = env[key];
    out += `\0${val === undefined ? "\u0001" : val}`;
  }
  return out;
}

export function clearRuntimeConfigCache(): void {
  cachedDefaultFingerprint = null;
  cachedDefaultConfig = null;
}

/**
 * Returns the active `RuntimeConfig`.
 * When called with an explicit `env` override (distinct from `process.env`), returns a fresh config built from it.
 * When called without arguments (or with `process.env`), caches the snapshot across unchanged environment keys so
 * dynamic test mutations (`process.env.PASEO_HOME = ...`) take effect immediately without redundant allocations.
 */
export function getRuntimeConfig(env?: Record<string, string | undefined>): RuntimeConfig {
  if (env !== undefined && env !== process.env) {
    return createRuntimeConfig(env);
  }
  const fp = fingerprintEnv(process.env);
  if (cachedDefaultConfig && cachedDefaultFingerprint === fp) {
    return cachedDefaultConfig;
  }
  const config = createRuntimeConfig(process.env);
  cachedDefaultFingerprint = fp;
  cachedDefaultConfig = config;
  return config;
}
