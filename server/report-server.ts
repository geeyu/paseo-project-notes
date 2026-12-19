import { execFileSync, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readFile, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import net from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import {
  exportRecordSchema, shareHostConfigSchema, type ShareHostCandidate, type ShareHostConfig,
} from "../shared/report";

/**
 * Read-only LAN report server. The display host stays one concrete IPv4 address (never 0.0.0.0/::); the hub listens on
 * every interface so physical LAN, loopback and virtual overlays all reach it, except an explicit --local loopback run.
 * It serves only a share's static export folder under /s/<shareId>/, answers GET/HEAD only and sends no-store/nosniff.
 */

const SHARE_ID = /^[a-f0-9]{32}$/;
const FORBIDDEN_HOSTS = new Set(["", "0.0.0.0", "::", "::0", "0:0:0:0:0:0:0:0", "::ffff:0.0.0.0"]);
const HEALTH_PATH = "/__project-notes-report-server";
const HEALTH_SERVICE = "project-notes-report-server";
export const DEFAULT_REPORT_PORT = 18788;
export const REPORT_PORT_MAX = 18830;

export interface HostSelectionOptions {
  /** Explicit IPv4 address supplied with --host. */
  host?: string;
  /** --local: bind 127.0.0.1 only. */
  local?: boolean;
}

/** Virtual/tunnel adapters (utun, VPN, AWDL, bridge) are not reachable by other LAN devices. */
const VIRTUAL_INTERFACE = /^(utun|tun|tap|ppp|awdl|llw|bridge|vmnet|vboxnet|docker|veth|zt|wg)/i;

function isPrivateIPv4(address: string): boolean {
  const octets = address.split(".").map(Number);
  if (octets.length !== 4 || octets.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const a = octets[0] ?? -1;
  const b = octets[1] ?? -1;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

function firstLanIPv4(ifaces: ReturnType<typeof networkInterfaces> = networkInterfaces()): string | null {
  const candidates: Array<{ address: string; name: string; private: boolean }> = [];
  for (const [name, entries] of Object.entries(ifaces)) {
    if (VIRTUAL_INTERFACE.test(name)) continue;
    for (const entry of entries ?? []) {
      if (entry.internal || entry.family !== "IPv4" || entry.address.startsWith("169.254.")) continue;
      candidates.push({ address: entry.address, name, private: isPrivateIPv4(entry.address) });
    }
  }
  return candidates.find(c => c.private)?.address ?? candidates[0]?.address ?? null;
}

export function assertBindHost(host: string): string {
  const value = host.trim();
  if (FORBIDDEN_HOSTS.has(value) || !net.isIPv4(value)) throw new Error(`拒绝监听非具体 IPv4 地址：${value || "(空)"}`); // i18n-ignore
  return value;
}

export function selectReportHost(options: HostSelectionOptions = {}): string {
  if (options.local) {
    if (options.host && options.host !== "127.0.0.1") throw new Error("--local 不能与不同的 --host 同时使用"); // i18n-ignore
    return "127.0.0.1";
  }
  const explicit = options.host?.trim();
  if (explicit) {
    if (explicit === "127.0.0.1" || explicit === "::1") throw new Error("绑定 127.0.0.1 需要显式使用 --local"); // i18n-ignore
    return assertBindHost(explicit);
  }
  const lan = firstLanIPv4();
  if (!lan) throw new Error("未找到可用的局域网 IPv4 地址；请使用 --local 或 --host 指定地址"); // i18n-ignore
  return assertBindHost(lan);
}

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".pdf": "application/pdf",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
};

function mimeType(file: string): string {
  return MIME_TYPES[path.extname(file).toLowerCase()] ?? "application/octet-stream";
}

function isInside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function applyBaseHeaders(res: ServerResponse): void {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
}

/** Offline share pages keep inline styles/scripts and local assets, but never load remote resources. */
const HTML_CSP_BASE = [
  "default-src 'none'",
  "img-src 'self' data: blob:",
  "style-src 'self' 'unsafe-inline'",
  "script-src 'self' 'unsafe-inline'",
  "font-src 'self' data:",
  "media-src 'self' data: blob:",
  "connect-src 'none'",
  "frame-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "object-src 'none'",
];
/** Top-level share page cannot be framed by any site; embedded artboard HTML may only be framed same-origin. */
const HTML_TOP_CSP = [...HTML_CSP_BASE, "frame-ancestors 'none'"].join("; ");
const HTML_FRAME_CSP = [...HTML_CSP_BASE, "frame-ancestors 'self'"].join("; ");

function sendText(res: ServerResponse, status: number, text: string, extra?: Record<string, string>): void {
  res.statusCode = status;
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  if (extra) for (const [name, value] of Object.entries(extra)) res.setHeader(name, value);
  if (res.req?.method === "HEAD") res.end();
  else res.end(text);
}

type DirResolver = (shareId: string) => Promise<string | null> | string | null;

function createRequestHandler(resolveDir: DirResolver) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    applyBaseHeaders(res);
    const method = (req.method ?? "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      sendText(res, 405, "Method Not Allowed\n", { Allow: "GET, HEAD" });
      return;
    }
    const rawUrl = req.url ?? "/";
    if (rawUrl.length > 8192) { sendText(res, 404, "Not Found\n"); return; }
    const rawPath = rawUrl.split("?")[0] ?? "/";
    if (rawPath === HEALTH_PATH) {
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      if (method === "HEAD") { res.end(); return; }
      res.end(JSON.stringify({ service: HEALTH_SERVICE, pid: process.pid }));
      return;
    }
    if (!rawPath.startsWith("/s/")) { sendText(res, 404, "Not Found\n"); return; }
    const afterPrefix = rawPath.slice(3);
    const slash = afterPrefix.indexOf("/");
    const shareId = slash === -1 ? afterPrefix : afterPrefix.slice(0, slash);
    if (!SHARE_ID.test(shareId)) { sendText(res, 404, "Not Found\n"); return; }
    const restRaw = slash === -1 ? "" : afterPrefix.slice(slash);
    if (restRaw === "") {
      res.statusCode = 302;
      res.setHeader("Location", `/s/${shareId}/`);
      res.end();
      return;
    }
    let targetDir: string | null = null;
    try { targetDir = await resolveDir(shareId); } catch { targetDir = null; }
    if (!targetDir) { sendText(res, 404, "Not Found\n"); return; }
    const rootReal = await realpath(targetDir).catch(() => null);
    if (!rootReal) { sendText(res, 404, "Not Found\n"); return; }

    if (!restRaw.startsWith("/")) { sendText(res, 404, "Not Found\n"); return; }
    const rawSegments = restRaw.slice(1).split("/");
    if (rawSegments.length > 0 && rawSegments[rawSegments.length - 1] === "") rawSegments.pop();
    if (rawSegments.length > 64) { sendText(res, 404, "Not Found\n"); return; }
    const segments: string[] = [];
    for (const raw of rawSegments) {
      if (raw === "") { sendText(res, 404, "Not Found\n"); return; }
      let decoded: string;
      try { decoded = decodeURIComponent(raw); } catch { sendText(res, 404, "Not Found\n"); return; }
      if (!decoded || decoded === "." || decoded === ".." || decoded.includes("/") || decoded.includes("\\") || decoded.includes("\0")) {
        sendText(res, 404, "Not Found\n");
        return;
      }
      segments.push(decoded);
    }
    const candidate = path.resolve(rootReal, ...segments);
    if (!isInside(rootReal, candidate)) { sendText(res, 404, "Not Found\n"); return; }
    const real = await realpath(candidate).catch(() => null);
    if (!real || !isInside(rootReal, real)) { sendText(res, 404, "Not Found\n"); return; }
    let info = await stat(real).catch(() => null);
    let file = real;
    if (info?.isDirectory()) {
      // No directory listing: a folder only serves its own index.html.
      const index = await realpath(path.join(real, "index.html")).catch(() => null);
      if (!index || !isInside(rootReal, index)) { sendText(res, 404, "Not Found\n"); return; }
      info = await stat(index).catch(() => null);
      file = index;
    }
    if (!info?.isFile()) { sendText(res, 404, "Not Found\n"); return; }
    const type = mimeType(file);
    res.statusCode = 200;
    res.setHeader("Content-Type", type);
    res.setHeader("Content-Length", String(info.size));
    if (type.startsWith("text/html")) {
      const topLevel = segments.length === 0 || (segments.length === 1 && segments[0] === "index.html");
      res.setHeader("Content-Security-Policy", topLevel ? HTML_TOP_CSP : HTML_FRAME_CSP);
    }
    if (method === "HEAD") { res.end(); return; }
    const stream = createReadStream(file);
    stream.once("error", () => {
      if (!res.headersSent) sendText(res, 404, "Not Found\n");
      else res.destroy();
    });
    res.once("close", () => stream.destroy());
    stream.pipe(res);
  };
}

function listenOn(server: http.Server, host: string, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const fail = (error: NodeJS.ErrnoException) => {
      server.off("listening", ready);
      if (error.code === "EADDRINUSE") reject(new Error(`无法监听 ${host}:${port}：端口已被占用`)); // i18n-ignore
      else if (error.code === "EADDRNOTAVAIL") reject(new Error(`无法监听 ${host}:${port}：本机没有该地址`)); // i18n-ignore
      else reject(new Error(`无法监听 ${host}:${port}：${error.message}`)); // i18n-ignore
    };
    const ready = () => {
      server.off("error", fail);
      const address = server.address();
      if (address && typeof address === "object") resolve(address.port);
      else reject(new Error("服务器未能取得监听端口")); // i18n-ignore
    };
    server.once("error", fail);
    server.once("listening", ready);
    server.listen(port, host);
  });
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!server.listening) { resolve(); return; }
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  });
}

function validatePort(port: number | undefined): number {
  const value = port ?? DEFAULT_REPORT_PORT;
  if (!Number.isInteger(value) || value < 0 || value > 65535) throw new Error(`端口不合法：${port}`); // i18n-ignore
  return value;
}

/** Whether a port can be bound on one concrete host right now. */
export function isPortFree(host: string, port: number): Promise<boolean> {
  return new Promise(resolve => {
    const probe = net.createServer();
    probe.once("error", () => resolve(false));
    probe.once("listening", () => {
      probe.close(() => resolve(true));
      probe.unref();
    });
    probe.listen(port, host);
  });
}

/** Port free on the actual bind address and loopback, so the share URL is always reachable locally. */
async function pickReportPort(bindHost: string, start = DEFAULT_REPORT_PORT, end = REPORT_PORT_MAX): Promise<number> {
  const targets = [...new Set([bindHost, "127.0.0.1"])];
  for (let port = start; port <= end; port += 1) {
    let free = true;
    for (const target of targets) {
      if (!(await isPortFree(target, port))) { free = false; break; }
    }
    if (free) return port;
  }
  throw new Error(`端口 ${start}-${end} 均已被占用`); // i18n-ignore
}

/** First port in [start, end] free on the concrete host and loopback. */
export async function findFreeReportPort(host: string, start = DEFAULT_REPORT_PORT, end = REPORT_PORT_MAX): Promise<number> {
  return pickReportPort(assertBindHost(host), start, end);
}

/** The concrete interface address a hub actually listens on for an advertised host and opt-in flag. */
export function desiredHubBindHost(host: string, allowAllInterfaces = false): string {
  const safe = assertBindHost(host);
  if (safe === "127.0.0.1") return "127.0.0.1";
  return allowAllInterfaces ? "0.0.0.0" : safe;
}

async function resolvePortForBind(bindHost: string, port: number | undefined): Promise<number> {
  return port === undefined ? pickReportPort(bindHost) : validatePort(port);
}

async function resolvePort(host: string, port: number | undefined): Promise<number> {
  return port === undefined ? findFreeReportPort(host) : validatePort(port);
}

export interface ReportServerOptions {
  dir: string;
  host: string;
  port?: number;
  shareId?: string;
}

export interface ReportServerHandle {
  url: string;
  host: string;
  bindHost: string;
  port: number;
  shareId: string;
  dir: string;
  close(): Promise<void>;
}

/** One export folder under one share id. Used by `report serve --dir` and tests. */
export async function createReportServer(options: ReportServerOptions): Promise<ReportServerHandle> {
  const dir = path.resolve(options.dir);
  const info = await stat(dir).catch(() => null);
  if (!info?.isDirectory()) throw new Error(`导出目录不存在：${options.dir}`); // i18n-ignore
  const host = assertBindHost(options.host);
  const port = await resolvePort(host, options.port);
  const shareId = options.shareId ?? randomBytes(16).toString("hex");
  if (!SHARE_ID.test(shareId)) throw new Error("shareId 必须是 32 位小写十六进制字符串（128 bit）"); // i18n-ignore
  const server = http.createServer(createRequestHandler(shareIdValue => shareIdValue === shareId ? dir : null));
  const actualPort = await listenOn(server, host, port);
  return {
    url: `http://${host}:${actualPort}/s/${shareId}/`,
    host,
    bindHost: host,
    port: actualPort,
    shareId,
    dir,
    close: () => closeServer(server),
  };
}

const recordsFileSchema = z.union([
  z.array(exportRecordSchema),
  z.looseObject({ exports: z.array(exportRecordSchema) }),
]);

async function resolveServingDir(root: string, shareId: string): Promise<string | null> {
  const raw = await readFile(path.join(root, "exports.json"), "utf8").catch(() => null);
  if (!raw) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return null; }
  const checked = recordsFileSchema.safeParse(parsed);
  if (!checked.success) return null;
  const rows = Array.isArray(checked.data) ? checked.data : checked.data.exports;
  const record = rows.find(item => item.shareId === shareId && item.status === "serving");
  return record?.dir ?? null;
}

export interface ReportHubServerOptions {
  root: string;
  host: string;
  port?: number;
  /** Opt-in to listen on 0.0.0.0 instead of only the selected LAN address. */
  allowAllInterfaces?: boolean;
}

export interface ReportHubServerHandle {
  baseUrl: string;
  host: string;
  bindHost: string;
  port: number;
  root: string;
  close(): Promise<void>;
}

/** One LAN listener serving every export record marked `serving` in exports.json by its share id. */
export async function createReportHubServer(options: ReportHubServerOptions): Promise<ReportHubServerHandle> {
  const root = path.resolve(options.root);
  await mkdir(root, { recursive: true });
  const host = assertBindHost(options.host);
  const bindHost = desiredHubBindHost(host, options.allowAllInterfaces === true);
  const port = await resolvePortForBind(bindHost, options.port);
  const server = http.createServer(createRequestHandler(shareId => resolveServingDir(root, shareId)));
  const actualPort = await listenOn(server, bindHost, port);
  return {
    baseUrl: `http://${host}:${actualPort}`,
    host,
    bindHost,
    port: actualPort,
    root,
    close: () => closeServer(server),
  };
}

export function shareConfigFile(root: string): string {
  return path.join(path.resolve(root), "share-config.json");
}

export async function readShareConfig(root: string): Promise<ShareHostConfig> {
  const raw = await readFile(shareConfigFile(root), "utf8").catch(() => null);
  if (!raw) return { mode: "lan" };
  try {
    const parsed = shareHostConfigSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return { mode: "lan" };
    const origin = parsed.data.customOrigin?.trim();
    return { mode: parsed.data.mode, ...(origin ? { customOrigin: origin } : {}), ...(parsed.data.allowAllInterfaces ? { allowAllInterfaces: true } : {}) };
  } catch { return { mode: "lan" }; }
}

export async function writeShareConfig(root: string, input: ShareHostConfig): Promise<ShareHostConfig> {
  const checked = shareHostConfigSchema.parse(input);
  const origin = checked.customOrigin?.trim();
  const config: ShareHostConfig = { mode: checked.mode, ...(origin ? { customOrigin: origin } : {}), ...(checked.allowAllInterfaces ? { allowAllInterfaces: true } : {}) };
  const file = shareConfigFile(root);
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID().slice(0, 8)}.tmp`;
  await writeFile(temp, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  await rename(temp, file);
  return config;
}

/** Every non-loopback IPv4 this machine currently holds (physical LAN first, then virtual overlays), plus loopback. */
export function listShareHostCandidates(ifaces: ReturnType<typeof networkInterfaces> = networkInterfaces()): ShareHostCandidate[] {
  const lan: Array<ShareHostCandidate & { private: boolean }> = [];
  const virtual: ShareHostCandidate[] = [];
  const seen = new Set<string>();
  for (const [name, entries] of Object.entries(ifaces)) {
    for (const entry of entries ?? []) {
      if (entry.internal || entry.family !== "IPv4" || entry.address.startsWith("169.254.") || seen.has(entry.address)) continue;
      seen.add(entry.address);
      if (VIRTUAL_INTERFACE.test(name)) {
        virtual.push({ address: entry.address, kind: "virtual", label: `虚拟网卡 ${name}` }); // i18n-ignore
      } else {
        lan.push({ address: entry.address, kind: "lan", label: `局域网 ${name}`, private: isPrivateIPv4(entry.address) }); // i18n-ignore
      }
    }
  }
  lan.sort((a, b) => Number(b.private) - Number(a.private));
  return [...lan.map(({ private: _private, ...candidate }) => candidate), ...virtual, { address: "127.0.0.1", kind: "local", label: "本机" }]; // i18n-ignore
}

export const reportServerStateSchema = z.object({
  pid: z.number().int().min(2),
  host: z.string().min(1).refine(value => {
    try { return assertBindHost(value) === value.trim(); } catch { return false; }
  }, "host must be a concrete IPv4 address"),
  /** The concrete address the listener bound (a LAN IP, 127.0.0.1, or 0.0.0.0 when all interfaces were opted in). */
  bindHost: z.string().min(1).max(64).refine(value => value === "0.0.0.0" || (() => {
    try { return assertBindHost(value) === value.trim(); } catch { return false; }
  })(), "bindHost must be a concrete IPv4 address or 0.0.0.0").optional(),
  port: z.number().int().min(1).max(65535),
  startedAt: z.string(),
});
export type ReportServerState = z.infer<typeof reportServerStateSchema>;

export function reportServerStateFile(root: string): string {
  return path.join(path.resolve(root), "report-server.json");
}

export async function readReportServerState(root: string): Promise<ReportServerState | null> {
  const raw = await readFile(reportServerStateFile(root), "utf8").catch(() => null);
  if (!raw) return null;
  try {
    const parsed = reportServerStateSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch { return null; }
}

export async function writeReportServerState(root: string, state: ReportServerState): Promise<void> {
  const checked = reportServerStateSchema.parse(state);
  assertBindHost(checked.host);
  if (checked.bindHost && checked.bindHost !== "0.0.0.0") assertBindHost(checked.bindHost);
  const file = reportServerStateFile(root);
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID().slice(0, 8)}.tmp`;
  await writeFile(temp, `${JSON.stringify(checked, null, 2)}\n`, "utf8");
  await rename(temp, file);
}

export async function clearReportServerState(root: string, onlyPid?: number): Promise<void> {
  const state = await readReportServerState(root);
  if (!state) { await unlink(reportServerStateFile(root)).catch(() => undefined); return; }
  if (onlyPid !== undefined && state.pid !== onlyPid) return;
  await unlink(reportServerStateFile(root)).catch(() => undefined);
}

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

/** Confirms a listener is this plugin's report server, not another service that took the port. */
export async function verifyReportServer(
  host: string,
  port: number,
  timeoutMs = 800,
  options: { bindHost?: string; expectedPid?: number } = {},
): Promise<boolean> {
  const probe = (target: string) => new Promise<boolean>(resolve => {
    let settled = false;
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const req = http.get({ host: target, port, path: HEALTH_PATH, timeout: timeoutMs }, res => {
      const chunks: Buffer[] = [];
      res.on("data", chunk => chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk));
      res.on("end", () => {
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { service?: unknown; pid?: unknown };
          const pidOk = options.expectedPid === undefined || parsed.pid === undefined || parsed.pid === options.expectedPid;
          finish(res.statusCode === 200 && parsed.service === HEALTH_SERVICE && pidOk);
        } catch { finish(false); }
      });
      res.on("error", () => finish(false));
    });
    req.on("timeout", () => { req.destroy(); finish(false); });
    req.on("error", () => finish(false));
  });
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
  waitMs?: number;
}

export interface HubStatus {
  host: string;
  bindHost: string;
  port: number;
  reused: boolean;
}

/** Reuses a verified live hub bound exactly as configured, otherwise spawns a detached `notes report serve` hub and waits for it. */
export async function ensureHubServer(options: EnsureHubOptions): Promise<HubStatus> {
  const root = path.resolve(options.root);
  const host = assertBindHost(options.host);
  const allowAllInterfaces = options.allowAllInterfaces === true;
  const desiredBind = desiredHubBindHost(host, allowAllInterfaces);
  const port = options.port === undefined ? undefined : validatePort(options.port);
  const existing = await readReportServerState(root);
  const existingBind = existing ? existing.bindHost ?? (existing.host === "127.0.0.1" ? "127.0.0.1" : "0.0.0.0") : null;
  if (existing && existing.host === host && existingBind === desiredBind && (port === undefined || port === 0 || existing.port === port) && await verifyReportServer(existing.host, existing.port, 800, { bindHost: existingBind, expectedPid: existing.pid })) {
    return { host: existing.host, bindHost: existingBind, port: existing.port, reused: true };
  }
  if (existing) await stopHubProcess(root).catch(() => undefined);
  await mkdir(root, { recursive: true });
  const script = options.cliPath ?? process.argv[1];
  if (!script || !/\.[cm]?[jt]s$/.test(script) || !(await stat(script).then(s => s.isFile(), () => false))) throw new Error("无法定位 notes CLI 入口，不能启动局域网服务"); // i18n-ignore
  const readyFile = path.join(tmpdir(), `pn-report-ready-${randomUUID()}.json`);
  const hostArgs = host === "127.0.0.1" ? ["--host", host, "--local"] : ["--host", host, ...(allowAllInterfaces ? ["--all-interfaces"] : [])];
  const targetPort = port === undefined ? await pickReportPort(desiredBind) : port;
  const child = spawn(process.execPath, [script, "report", "serve", "--root", root, ...hostArgs, "--port", String(targetPort), "--ready-file", readyFile], {
    detached: true,
    stdio: "ignore",
    env: process.env,
  });
  let exited: number | null = null;
  const spawnErrors: Error[] = [];
  child.once("exit", code => { exited = code ?? 1; });
  child.once("error", error => { spawnErrors.push(error); });
  child.unref();
  const deadline = Date.now() + (options.waitMs ?? 8000);
  while (Date.now() < deadline) {
    if (spawnErrors.length) throw new Error(`启动局域网服务失败：${spawnErrors[0]!.message}`); // i18n-ignore
    if (exited !== null) {
      await unlink(readyFile).catch(() => undefined);
      throw new Error(`局域网服务启动失败（退出码 ${exited}）`); // i18n-ignore
    }
    const raw = await readFile(readyFile, "utf8").catch(() => null);
    if (raw) {
      try {
        const parsed = readyFileSchema.safeParse(JSON.parse(raw));
        if (parsed.success) {
          const host = assertBindHost(parsed.data.host);
          await unlink(readyFile).catch(() => undefined);
          return { host, bindHost: desiredBind, port: parsed.data.port, reused: false };
        }
      } catch { /* the child may still be writing; retry next tick */ }
    }
    await sleep(50);
  }
  if (child.pid) { try { process.kill(child.pid, "SIGTERM"); } catch { /* already gone */ } }
  await unlink(readyFile).catch(() => undefined);
  throw new Error("局域网服务启动超时"); // i18n-ignore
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
  const state = await readReportServerState(root);
  if (!state) return { changed: false, bindHost: null };
  const allowAll = config.allowAllInterfaces === true;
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
  const started = await (options.ensureHub ?? ensureHubServer)({
    root, host, port: state.port, allowAllInterfaces: allowAll,
    ...(options.cliPath ? { cliPath: options.cliPath } : {}),
  });
  return { changed: true, bindHost: started.bindHost };
}
