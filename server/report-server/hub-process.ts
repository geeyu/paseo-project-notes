import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants, existsSync, readFileSync, statSync } from "node:fs";
import { access, mkdir, readFile, stat, unlink } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { ShareHostConfig } from "../../shared/report";
import { t } from "../../shared/text";
import { withFileLock } from "../file-lock";
import {
  assertBindHost,
  clearReportServerState,
  desiredHubBindHost,
  HEALTH_PATH,
  HEALTH_SERVICE,
  MAX_HEALTH_BODY_BYTES,
  pickReportPort,
  readReportServerState,
  selectReportHost,
  validatePort,
} from "./config";

export function tcpAlive(host: string, port: number, timeoutMs = 800): Promise<boolean> {
  return new Promise(resolve => {
    const socket = net.createConnection({ host, port });
    const finish = (value: boolean) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

export const HUB_BUILD_HASH_ENV = "PASEO_NOTES_HUB_BUILD_HASH";

function hashFileShort(filePath: string): string | null {
  try {
    const info = statSync(filePath);
    if (!info.isFile()) return null;
    return createHash("sha256").update(readFileSync(filePath)).digest("hex").slice(0, 16);
  } catch {
    return null;
  }
}

function defaultBundledCliPath(): string | null {
  try {
    const argvScript = process.argv[1];
    if (argvScript && path.basename(argvScript) === "notes.mjs" && existsSync(argvScript)) {
      return argvScript;
    }
    const metaUrl = typeof import.meta?.url === "string" ? import.meta.url : "";
    if (!metaUrl) return null;
    const selfFile = fileURLToPath(metaUrl);
    if (path.basename(selfFile) === "notes.mjs" && existsSync(selfFile)) return selfFile;
    const candidate = path.resolve(path.dirname(selfFile), "..", "..", "bin", "notes.mjs");
    return existsSync(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

/**
 * Computes a stable 16-char hex build hash for the report hub bundle (`bin/notes.mjs`).
 * When `cliPath` is explicitly provided, hashes that file directly (falling back to `"dev"` if missing).
 * Otherwise honors `PASEO_NOTES_HUB_BUILD_HASH`, then hashes the resolved `bin/notes.mjs` bundle, or `"dev"`.
 */
export function resolveHubBuildHash(
  cliPath?: string,
  env: Record<string, string | undefined> = process.env,
): string {
  if (cliPath) {
    return hashFileShort(cliPath) ?? "dev";
  }
  const fromEnv = env[HUB_BUILD_HASH_ENV]?.trim();
  if (fromEnv) return fromEnv;
  const candidate = defaultBundledCliPath();
  if (candidate) {
    const hashed = hashFileShort(candidate);
    if (hashed) return hashed;
  }
  return "dev";
}

/** Confirms a listener is this plugin's report server, not another service that took the port. */
export async function verifyReportServer(
  host: string,
  port: number,
  timeoutMs = 800,
  options: { bindHost?: string; expectedPid?: number; expectedBuildHash?: string } = {},
): Promise<boolean> {
  const probe = async (target: string): Promise<boolean> => {
    try {
      const formatted = target.includes(":") && !target.startsWith("[") ? `[${target}]` : target;
      const res = await fetch(`http://${formatted}:${port}${HEALTH_PATH}`, {
        signal: AbortSignal.timeout(timeoutMs),
        redirect: "error",
      });
      if (res.status !== 200 || !res.body) {
        await res.body?.cancel().catch(() => undefined);
        return false;
      }
      const declaredLength = Number(res.headers.get("content-length"));
      if (Number.isFinite(declaredLength) && declaredLength > MAX_HEALTH_BODY_BYTES) {
        await res.body.cancel().catch(() => undefined);
        return false;
      }
      const reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let totalBytes = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          totalBytes += value.byteLength;
          if (totalBytes > MAX_HEALTH_BODY_BYTES) {
            await reader.cancel().catch(() => undefined);
            return false;
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
      }
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        service?: unknown;
        pid?: unknown;
        buildHash?: unknown;
      };
      const pidOk = options.expectedPid === undefined || parsed.pid === undefined || parsed.pid === options.expectedPid;
      const buildHashOk =
        options.expectedBuildHash === undefined
        || (typeof parsed.buildHash === "string" && parsed.buildHash === options.expectedBuildHash);
      return parsed.service === HEALTH_SERVICE && pidOk && buildHashOk;
    } catch {
      return false;
    }
  };
  if (host === "127.0.0.1") return probe("127.0.0.1");
  if (await probe(host)) return true;
  // Only fall back to loopback when the hub actually bound 0.0.0.0.
  return options.bindHost === "0.0.0.0" ? probe("127.0.0.1") : false;
}

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/** Fallback identity check when a concrete LAN IP disappeared (e.g. Wi-Fi switch) before hub shutdown. */
function isRecordedHubProcess(pid: number, root: string): boolean {
  try {
    const args = execFileSync("ps", ["-o", "args=", "-p", String(pid)], { encoding: "utf8", timeout: 1000, stdio: ["ignore", "pipe", "ignore"] }).trim();
    return args.includes("report") && args.includes("serve") && args.includes(path.resolve(root));
  } catch {
    return false;
  }
}

/** Stops the recorded hub process after validating its concrete bind address; never signals this process or pid 1. */
export async function stopHubProcess(root: string): Promise<void> {
  const state = await readReportServerState(root);
  if (!state) return;
  assertBindHost(state.host);
  if (state.pid === process.pid || state.pid <= 1) {
    await clearReportServerState(root, state.pid);
    return;
  }
  const bindHost = state.bindHost ?? (state.host === "127.0.0.1" ? "127.0.0.1" : "0.0.0.0");
  // Never signal a pid unless the listener still answers as this plugin's report server (or ps confirms
  // it is the same `report serve --root <root>` process when its concrete LAN IP vanished after a network switch).
  const verifiedHttp = await verifyReportServer(state.host, state.port, 800, { bindHost, expectedPid: state.pid }).catch(() => false);
  const verifiedProc = !verifiedHttp && isRecordedHubProcess(state.pid, root);
  if (!verifiedHttp && !verifiedProc) {
    await clearReportServerState(root, state.pid);
    return;
  }
  const stillUp = () => verifiedHttp ? tcpAlive(state.host, state.port, 150) : Promise.resolve(pidAlive(state.pid));
  if (await stillUp()) {
    try { process.kill(state.pid, "SIGTERM"); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && await stillUp()) await sleep(50);
    if (await stillUp()) {
      try { process.kill(state.pid, "SIGKILL"); } catch { /* already gone */ }
    }
  }
  await clearReportServerState(root, state.pid);
}

const readyFileSchema = z.object({ host: z.string(), port: z.number().int().min(1).max(65535) });

export interface EnsureHubOptions {
  root: string;
  host: string;
  /** Explicit port; omitted means probe [18788, 18830] on 127.0.0.1 and the target LAN address. */
  port?: number;
  /** Opt-in to listen on 0.0.0.0 instead of only the selected LAN address. */
  allowAllInterfaces?: boolean;
  /** Path to the `notes` CLI entry (`bin/notes.mjs`); the plugin host passes it from Paseo config. */
  cliPath?: string;
  /** Optional explicit expected build hash override; defaults to `resolveHubBuildHash(cliPath)`. */
  buildHash?: string;
  waitMs?: number;
}

export interface HubStatus {
  host: string;
  bindHost: string;
  port: number;
  reused: boolean;
}

const NODE_BIN = process.platform === "win32" ? "node.exe" : "node";
const EXTRA_NODE_DIRS = process.platform === "win32" ? [] : ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"];
export const HUB_LOCK_FILE = ".report-hub.lock";
const ensureInFlight = new Map<string, Promise<HubStatus>>();

/** Runs a hub lifecycle mutation under the shared cross-process lock file for `root`. */
export function withHubLock<T>(root: string, fn: () => Promise<T>, options?: { waitMs?: number }): Promise<T> {
  return withFileLock(path.join(path.resolve(root), HUB_LOCK_FILE), () => fn(), options);
}

async function isExecutableFile(candidate: string): Promise<boolean> {
  try {
    const info = await stat(candidate);
    if (!info.isFile()) return false;
    await access(candidate, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

const MIN_NODE_SQLITE_MAJOR = 22;
const MIN_NODE_SQLITE_MINOR = 13;

export function isSupportedNodeSqliteVersion(rawVersion: string): boolean {
  const match = /^v?(\d+)\.(\d+)(?:\.(\d+))?/.exec(rawVersion.trim());
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major > MIN_NODE_SQLITE_MAJOR || (major === MIN_NODE_SQLITE_MAJOR && minor >= MIN_NODE_SQLITE_MINOR);
}

function isStandaloneNodeExecPath(execPath: string): boolean {
  return /^node(?:\.exe)?$/i.test(path.basename(execPath));
}

function probeNodeCandidate(candidate: string): "supported" | "unsupported" | "empty_stub" {
  try {
    const out = execFileSync(candidate, ["-v"], {
      encoding: "utf8",
      timeout: 1500,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (!out) return "empty_stub";
    return isSupportedNodeSqliteVersion(out) ? "supported" : "unsupported";
  } catch {
    return "unsupported";
  }
}

/**
 * Reuses the current standalone Node 22.13+ binary directly when not inside Electron so an outdated
 * `/usr/bin/node` (without unflagged `node:sqlite`) never crashes the detached hub.
 * Inside Electron, prefers a verified Node >= 22.13 binary on PATH/standard dirs, falling back to
 * `process.execPath` with `ELECTRON_RUN_AS_NODE=1`.
 */
export async function resolveHubNodeRuntime(
  env: NodeJS.ProcessEnv = process.env,
  execPath: string = process.execPath,
  extraDirs: readonly string[] = EXTRA_NODE_DIRS,
): Promise<{ command: string; env: NodeJS.ProcessEnv }> {
  const inElectron = Boolean(process.versions?.electron);
  if (
    !inElectron &&
    isStandaloneNodeExecPath(execPath) &&
    (execPath !== process.execPath || isSupportedNodeSqliteVersion(process.versions?.node ?? ""))
  ) {
    return { command: execPath, env: { ...env } };
  }

  const seen = new Set<string>();
  const candidates: string[] = [];
  const addDir = (dir: string | undefined) => {
    const trimmed = dir?.trim();
    if (!trimmed) return;
    const full = path.join(trimmed, NODE_BIN);
    if (!seen.has(full)) {
      seen.add(full);
      candidates.push(full);
    }
  };
  for (const dir of (env.PATH ?? "").split(path.delimiter)) addDir(dir);
  for (const dir of extraDirs) addDir(dir);
  for (const candidate of candidates) {
    if (!(await isExecutableFile(candidate))) continue;
    const probe = probeNodeCandidate(candidate);
    if (probe === "supported" || (!inElectron && probe === "empty_stub")) {
      return { command: candidate, env: { ...env } };
    }
  }
  return { command: execPath, env: { ...env, ELECTRON_RUN_AS_NODE: "1" } };
}

function resolveHubCliScript(cliPath?: string): string | undefined {
  if (cliPath) return cliPath;
  const bundled = defaultBundledCliPath();
  if (bundled) return bundled;
  return process.argv[1];
}

function resolveExpectedHubBuildHash(
  options: Pick<EnsureHubOptions, "cliPath" | "buildHash">,
  script: string | undefined,
): string {
  if (options.buildHash) return options.buildHash;
  if (options.cliPath) return resolveHubBuildHash(script);
  const fromEnv = process.env[HUB_BUILD_HASH_ENV]?.trim();
  if (fromEnv) return fromEnv;
  return resolveHubBuildHash(script);
}

/** Assumes the caller already holds `HUB_LOCK_FILE` for `root`. */
async function ensureHubServerUnlocked(options: EnsureHubOptions): Promise<HubStatus> {
  const root = path.resolve(options.root);
  const host = assertBindHost(options.host);
  const allowAllInterfaces = options.allowAllInterfaces === true;
  const desiredBind = desiredHubBindHost(host, allowAllInterfaces);
  const port = options.port === undefined ? undefined : validatePort(options.port);
  const waitMs = options.waitMs ?? 8000;

  const script = resolveHubCliScript(options.cliPath);
  const expectedBuildHash = resolveExpectedHubBuildHash(options, script);
  const spawnBuildHash = expectedBuildHash;

  const existing = await readReportServerState(root);
  const existingBind = existing ? existing.bindHost ?? (existing.host === "127.0.0.1" ? "127.0.0.1" : "0.0.0.0") : null;
  if (
    existing
    && existing.host === host
    && existingBind === desiredBind
    && (port === undefined || port === 0 || existing.port === port)
    && await verifyReportServer(existing.host, existing.port, 800, {
      bindHost: existingBind,
      expectedPid: existing.pid,
      expectedBuildHash,
    })
  ) {
    return { host: existing.host, bindHost: existingBind, port: existing.port, reused: true };
  }
  if (!script || !/\.[cm]?[jt]s$/.test(script) || !(await stat(script).then(s => s.isFile(), () => false))) throw new Error(t("serverReport.cliEntryMissing"));
  if (existing) await stopHubProcess(root).catch(() => undefined);
  await mkdir(root, { recursive: true });
  const readyFile = path.join(tmpdir(), `pn-report-ready-${randomUUID()}.json`);
  const hostArgs = host === "127.0.0.1" ? ["--host", host, "--local"] : ["--host", host, ...(allowAllInterfaces ? ["--all-interfaces"] : [])];
  const targetPort = port === undefined ? await pickReportPort(desiredBind) : port;
  const runtime = await resolveHubNodeRuntime();
  const child = spawn(runtime.command, [script, "report", "serve", "--root", root, ...hostArgs, "--port", String(targetPort), "--ready-file", readyFile], {
    detached: true,
    stdio: "ignore",
    env: { ...runtime.env, [HUB_BUILD_HASH_ENV]: spawnBuildHash },
  });
  let exited: number | null = null;
  const spawnErrors: Error[] = [];
  child.once("exit", code => { exited = code ?? 1; });
  child.once("error", error => { spawnErrors.push(error); });
  child.unref();
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    if (spawnErrors.length) throw new Error(t("serverReport.hubSpawnFailed", { message: spawnErrors[0]!.message }));
    if (exited !== null) {
      await unlink(readyFile).catch(() => undefined);
      throw new Error(t("serverReport.hubExitFailed", { code: exited }));
    }
    const raw = await readFile(readyFile, "utf8").catch(() => null);
    if (raw) {
      try {
        const parsed = readyFileSchema.safeParse(JSON.parse(raw));
        if (parsed.success) {
          const readyHost = assertBindHost(parsed.data.host);
          await unlink(readyFile).catch(() => undefined);
          return { host: readyHost, bindHost: desiredBind, port: parsed.data.port, reused: false };
        }
      } catch { /* the child may still be writing; retry next tick */ }
    }
    await sleep(50);
  }
  if (child.pid) {
    try { process.kill(child.pid, "SIGTERM"); } catch { /* already gone */ }
    const killDeadline = Date.now() + 500;
    while (Date.now() < killDeadline && exited === null && pidAlive(child.pid)) await sleep(50);
    if (exited === null && pidAlive(child.pid)) {
      try { process.kill(child.pid, "SIGKILL"); } catch { /* already gone */ }
    }
  }
  await unlink(readyFile).catch(() => undefined);
  throw new Error(t("serverReport.hubStartTimeout"));
}

/** Reuses a verified live hub bound exactly as configured, otherwise spawns a detached `notes report serve` hub and waits for it. */
export async function ensureHubServer(options: EnsureHubOptions): Promise<HubStatus> {
  const root = path.resolve(options.root);
  const host = assertBindHost(options.host);
  const allowAllInterfaces = options.allowAllInterfaces === true;
  const desiredBind = desiredHubBindHost(host, allowAllInterfaces);
  const port = options.port === undefined ? undefined : validatePort(options.port);
  const script = resolveHubCliScript(options.cliPath);
  const expectedBuildHash = resolveExpectedHubBuildHash(options, script);
  const sfKey = `${root}\0${host}\0${desiredBind}\0${port ?? ""}\0${expectedBuildHash}`;
  const inflight = ensureInFlight.get(sfKey);
  if (inflight) return inflight;

  const waitMs = options.waitMs ?? 8000;
  const run = withHubLock(
    root,
    () => ensureHubServerUnlocked(options),
    { waitMs: Math.max(10_000, waitMs + 2_000) },
  );

  ensureInFlight.set(sfKey, run);
  return run.finally(() => {
    if (ensureInFlight.get(sfKey) === run) ensureInFlight.delete(sfKey);
  });
}

export interface RebindHubOptions {
  cliPath?: string;
  stopHub?: (root: string) => Promise<void>;
  ensureHub?: (options: EnsureHubOptions) => Promise<HubStatus>;
}

/**
 * Re-binds the running share hub when the saved share mode or allowAllInterfaces no longer matches
 * its actual bind address; does nothing when no hub is recorded.
 */
export async function rebindHubForConfig(root: string, config: ShareHostConfig, options: RebindHubOptions = {}): Promise<{ changed: boolean; bindHost: string | null }> {
  return withHubLock(root, async () => {
    const state = await readReportServerState(root);
    if (!state) return { changed: false, bindHost: null };
    const allowAll = config.allowAllInterfaces === true || config.mode === "custom";
    let host = state.host;
    if (config.mode === "local") host = "127.0.0.1";
    else if (config.mode === "lan") {
      try { host = selectReportHost({}); } catch { /* keep the recorded host when no LAN address is visible */ }
    } else if (state.host === "127.0.0.1") {
      try { host = selectReportHost({}); } catch { /* keep loopback */ }
    }
    const desiredBind = desiredHubBindHost(host, allowAll);
    const currentBind = state.bindHost ?? (state.host === "127.0.0.1" ? "127.0.0.1" : "0.0.0.0");
    if (desiredBind === currentBind && host === state.host) return { changed: false, bindHost: currentBind };
    await (options.stopHub ?? stopHubProcess)(root);
    const startHub = !options.ensureHub || options.ensureHub === ensureHubServer ? ensureHubServerUnlocked : options.ensureHub;
    const started = await startHub({
      root, host, port: state.port, allowAllInterfaces: allowAll,
      ...(options.cliPath ? { cliPath: options.cliPath } : {}),
    });
    return { changed: true, bindHost: started.bindHost };
  });
}
