import { existsSync } from "node:fs";
import { networkInterfaces } from "node:os";
import path from "node:path";
import getPort, { clearLockedPorts, portNumbers } from "get-port";
import ipaddr from "ipaddr.js";
import { z } from "zod";
import { exportRecordSchema, shareHostConfigSchema, type ExportRecord, type ShareHostCandidate, type ShareHostConfig } from "../../shared/report-schema";
import { t } from "../../shared/text";
import {
  deleteMeta,
  enqueueUnifiedDbWrite,
  getMetaJson,
  openUnifiedDb,
  setMetaJson,
  unifiedDbPath,
  withUnifiedTx,
} from "../unified-db";

export const SHARE_ID = /^[a-f0-9]{32}$/;
export const FORBIDDEN_HOSTS = new Set(["", "0.0.0.0", "::", "::0", "0:0:0:0:0:0:0:0", "::ffff:0.0.0.0"]);
export const HEALTH_PATH = "/__project-notes-report-server";
export const HEALTH_SERVICE = "project-notes-report-server";
export const DEFAULT_REPORT_PORT = 18788;
export const REPORT_PORT_MAX = 18830;
export const STATIC_ALLOWED_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
export const MAX_HEALTH_BODY_BYTES = 4 * 1024;

const SHARE_CONFIG_META_KEY = "share_config";
const REPORT_SERVER_STATE_META_KEY = "report_server_state";

export interface HostSelectionOptions {
  /** Explicit IPv4 address supplied with --host. */
  host?: string;
  /** --local: bind 127.0.0.1 only. */
  local?: boolean;
}

export interface HostAllowlistOptions {
  host?: string;
  bindHost?: string;
  root?: string;
}

/** Virtual/tunnel adapters (utun, VPN, AWDL, bridge) are not reachable by other LAN devices. */
const VIRTUAL_INTERFACE = /^(utun|tun|tap|ppp|awdl|llw|bridge|vmnet|vboxnet|docker|veth|zt|wg)/i;

function ipv4Range(address: string): string | null {
  if (!ipaddr.IPv4.isValid(address)) return null;
  return ipaddr.IPv4.parse(address).range();
}

function isPrivateIPv4(address: string): boolean {
  const range = ipv4Range(address);
  return range === "private" || range === "carrierGradeNat";
}

function firstLanIPv4(ifaces: ReturnType<typeof networkInterfaces> = networkInterfaces()): string | null {
  const candidates: Array<{ address: string; name: string; private: boolean }> = [];
  for (const [name, entries] of Object.entries(ifaces)) {
    if (VIRTUAL_INTERFACE.test(name)) continue;
    for (const entry of entries ?? []) {
      if (entry.internal || entry.family !== "IPv4" || ipv4Range(entry.address) === "linkLocal") continue;
      candidates.push({ address: entry.address, name, private: isPrivateIPv4(entry.address) });
    }
  }
  return candidates.find(c => c.private)?.address ?? candidates[0]?.address ?? null;
}

export function assertBindHost(host: string): string {
  const value = host.trim();
  if (FORBIDDEN_HOSTS.has(value) || !ipaddr.IPv4.isValid(value)) {
    throw new Error(t("serverReport.refuseNonSpecificHost", { host: value || t("serverReport.emptyHost") }));
  }
  return value;
}

export function selectReportHost(options: HostSelectionOptions = {}): string {
  if (options.local) {
    if (options.host && options.host !== "127.0.0.1") throw new Error(t("serverReport.localConflictHost"));
    return "127.0.0.1";
  }
  const explicit = options.host?.trim();
  if (explicit) {
    if (explicit === "127.0.0.1" || explicit === "::1") throw new Error(t("serverReport.loopbackRequiresLocal"));
    return assertBindHost(explicit);
  }
  const lan = firstLanIPv4();
  if (!lan) throw new Error(t("serverReport.noLanIpv4"));
  return assertBindHost(lan);
}

export function isInside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

/** True when an IP literal (IPv4, IPv6, or IPv4-mapped IPv6 like ::ffff:127.0.0.1) is loopback. */
export function isLoopbackAddress(raw: string | undefined): boolean {
  if (!raw) return false;
  const trimmed = raw.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!trimmed) return false;
  try {
    return ipaddr.process(trimmed).range() === "loopback";
  } catch {
    return false;
  }
}

/** True when a validated Host header hostname refers to local loopback (127.0.0.1 / ::1 / localhost). */
export function isLoopbackHost(hostname: string | undefined): boolean {
  if (!hostname) return false;
  const normalized = hostname.trim().toLowerCase();
  if (normalized === "localhost") return true;
  return isLoopbackAddress(normalized);
}

/** True only when BOTH the validated Host header and TCP remoteAddress are loopback. */
export function isLoopbackRequest(hostname: string | undefined, remoteAddress: string | undefined): boolean {
  return isLoopbackHost(hostname) && isLoopbackAddress(remoteAddress);
}

/** Parses and validates an HTTP Host header, rejecting whitespace, path/userinfo characters, or invalid ports. */
export function parseHostHeader(raw: string | undefined): { hostname: string; hostHeader: string } | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 255 || /[\s\\/@\u0000-\u001f\u007f]/.test(trimmed)) return null;
  const ipv6 = /^\[([0-9a-fA-F:]+)\](?::(\d{1,5}))?$/.exec(trimmed);
  if (ipv6) {
    if (ipv6[2] !== undefined) {
      const port = Number(ipv6[2]);
      if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    }
    const hostname = `[${ipv6[1]!.toLowerCase()}]`;
    return { hostname, hostHeader: ipv6[2] ? `${hostname}:${ipv6[2]}` : hostname };
  }
  const regular = /^([A-Za-z0-9.-]+)(?::(\d{1,5}))?$/.exec(trimmed);
  if (!regular) return null;
  if (regular[2] !== undefined) {
    const port = Number(regular[2]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  }
  const hostname = regular[1]!.toLowerCase();
  if (hostname.startsWith(".") || hostname.endsWith(".") || hostname.includes("..")) return null;
  return { hostname, hostHeader: regular[2] ? `${hostname}:${regular[2]}` : hostname };
}

function extractCustomOriginHostname(origin: string | undefined): string | null {
  const trimmed = origin?.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`);
    return parsed.hostname ? parsed.hostname.toLowerCase() : null;
  } catch {
    return null;
  }
}

function localActiveIPv4s(): Set<string> {
  const addrs = new Set<string>();
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === "IPv4" && entry.address) addrs.add(entry.address.toLowerCase());
    }
  }
  return addrs;
}

export async function isAllowedRequestHost(hostname: string, options: HostAllowlistOptions): Promise<boolean> {
  if (STATIC_ALLOWED_HOSTS.has(hostname)) return true;
  if (options.host && options.host.trim().toLowerCase() === hostname) return true;
  if (options.bindHost && options.bindHost !== "0.0.0.0" && options.bindHost.trim().toLowerCase() === hostname) return true;
  if (options.bindHost === "0.0.0.0" && localActiveIPv4s().has(hostname)) return true;
  if (options.root) {
    const config = await readShareConfig(options.root).catch(() => null);
    const customHost = extractCustomOriginHostname(config?.customOrigin);
    if (customHost && customHost === hostname) return true;
  }
  return false;
}

export function validatePort(port: number | undefined): number {
  const value = port ?? DEFAULT_REPORT_PORT;
  if (!Number.isInteger(value) || value < 0 || value > 65535) throw new Error(t("serverReport.invalidPort", { port: String(port) }));
  return value;
}

/** Port free on the actual bind address and loopback, via `get-port`, so the share URL is always reachable locally. */
export async function pickReportPort(bindHost: string, start = DEFAULT_REPORT_PORT, end = REPORT_PORT_MAX): Promise<number> {
  clearLockedPorts();
  // Omitting `host` lets `get-port` verify every local interface (loopback, LAN, and 0.0.0.0) in one pass.
  const picked = await getPort({
    ...(bindHost === "127.0.0.1" ? { host: "127.0.0.1" } : {}),
    port: portNumbers(start, end),
  }).catch(() => -1);
  if (picked < start || picked > end) throw new Error(t("serverReport.portRangeInUse", { start, end }));
  return picked;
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

export async function resolvePortForBind(bindHost: string, port: number | undefined): Promise<number> {
  return port === undefined ? pickReportPort(bindHost) : validatePort(port);
}

export async function resolvePort(host: string, port: number | undefined): Promise<number> {
  return port === undefined ? findFreeReportPort(host) : validatePort(port);
}

/** Legacy path helper kept for migration/compatibility only; share config is persisted in SQLite `schema_meta`. */
export function shareConfigFile(root: string): string {
  return path.join(path.resolve(root), "share-config.json");
}

export async function readShareConfig(root: string): Promise<ShareHostConfig> {
  const resolved = path.resolve(root);
  if (!existsSync(unifiedDbPath(resolved))) return { mode: "lan" };
  try {
    const db = openUnifiedDb(resolved);
    const raw = getMetaJson<unknown>(db, SHARE_CONFIG_META_KEY);
    if (raw === null) return { mode: "lan" };
    const parsed = shareHostConfigSchema.safeParse(raw);
    if (!parsed.success) return { mode: "lan" };
    const origin = parsed.data.customOrigin?.trim();
    return {
      mode: parsed.data.mode,
      ...(origin ? { customOrigin: origin } : {}),
      ...(parsed.data.allowAllInterfaces ? { allowAllInterfaces: true } : {}),
    };
  } catch {
    return { mode: "lan" };
  }
}

export async function writeShareConfig(root: string, input: ShareHostConfig): Promise<ShareHostConfig> {
  const resolved = path.resolve(root);
  const checked = shareHostConfigSchema.parse(input);
  const origin = checked.customOrigin?.trim();
  const config: ShareHostConfig = {
    mode: checked.mode,
    ...(origin ? { customOrigin: origin } : {}),
    ...(checked.allowAllInterfaces ? { allowAllInterfaces: true } : {}),
  };
  const dbPath = unifiedDbPath(resolved);
  await enqueueUnifiedDbWrite(dbPath, async () => {
    const db = openUnifiedDb(resolved);
    withUnifiedTx(db, () => {
      setMetaJson(db, SHARE_CONFIG_META_KEY, config);
    });
  });
  return config;
}

/** Every non-loopback IPv4 this machine currently holds (physical LAN first, then virtual overlays), plus loopback. */
export function listShareHostCandidates(ifaces: ReturnType<typeof networkInterfaces> = networkInterfaces()): ShareHostCandidate[] {
  const lan: Array<ShareHostCandidate & { private: boolean }> = [];
  const virtual: ShareHostCandidate[] = [];
  const seen = new Set<string>();
  for (const [name, entries] of Object.entries(ifaces)) {
    for (const entry of entries ?? []) {
      if (entry.internal || entry.family !== "IPv4" || ipv4Range(entry.address) === "linkLocal" || seen.has(entry.address)) continue;
      seen.add(entry.address);
      if (VIRTUAL_INTERFACE.test(name)) {
        virtual.push({ address: entry.address, kind: "virtual", label: t("serverReport.nicVirtual", { name }) });
      } else {
        lan.push({ address: entry.address, kind: "lan", label: t("serverReport.nicLan", { name }), private: isPrivateIPv4(entry.address) });
      }
    }
  }
  lan.sort((a, b) => Number(b.private) - Number(a.private));
  return [...lan.map(({ private: _private, ...candidate }) => candidate), ...virtual, { address: "127.0.0.1", kind: "local", label: t("serverReport.nicLocal") }];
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

/** Legacy path helper kept for migration/compatibility only; report server state is persisted in SQLite `schema_meta`. */
export function reportServerStateFile(root: string): string {
  return path.join(path.resolve(root), "report-server.json");
}

export async function readReportServerState(root: string): Promise<ReportServerState | null> {
  const resolved = path.resolve(root);
  if (!existsSync(unifiedDbPath(resolved))) return null;
  try {
    const db = openUnifiedDb(resolved);
    const raw = getMetaJson<unknown>(db, REPORT_SERVER_STATE_META_KEY);
    if (raw === null) return null;
    const parsed = reportServerStateSchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export async function writeReportServerState(root: string, state: ReportServerState): Promise<void> {
  const resolved = path.resolve(root);
  const checked = reportServerStateSchema.parse(state);
  assertBindHost(checked.host);
  if (checked.bindHost && checked.bindHost !== "0.0.0.0") assertBindHost(checked.bindHost);
  const dbPath = unifiedDbPath(resolved);
  await enqueueUnifiedDbWrite(dbPath, async () => {
    const db = openUnifiedDb(resolved);
    withUnifiedTx(db, () => {
      setMetaJson(db, REPORT_SERVER_STATE_META_KEY, checked);
    });
  });
}

export async function clearReportServerState(root: string, onlyPid?: number): Promise<void> {
  const resolved = path.resolve(root);
  const dbPath = unifiedDbPath(resolved);
  if (!existsSync(dbPath)) return;
  await enqueueUnifiedDbWrite(dbPath, async () => {
    const db = openUnifiedDb(resolved);
    withUnifiedTx(db, () => {
      if (onlyPid !== undefined) {
        const raw = getMetaJson<unknown>(db, REPORT_SERVER_STATE_META_KEY);
        const parsed = raw !== null ? reportServerStateSchema.safeParse(raw) : null;
        if (parsed?.success && parsed.data.pid !== onlyPid) return;
      }
      deleteMeta(db, REPORT_SERVER_STATE_META_KEY);
    });
  });
}

/** No-op compatibility hook: serving export lookups query SQLite WAL `published_exports` directly. */
export function clearServingRecordsCache(_root?: string): void {
  /* SQLite WAL reads are always live; no in-memory file cache to invalidate. */
}

/** Queries active `serving` export records directly from SQLite `published_exports`. */
export async function readServingRecordsCached(root: string): Promise<ExportRecord[]> {
  const resolved = path.resolve(root);
  if (!existsSync(unifiedDbPath(resolved))) return [];
  try {
    const db = openUnifiedDb(resolved);
    const rows = db
      .prepare("SELECT payload_json FROM published_exports WHERE status = 'serving' ORDER BY created_at ASC, rowid ASC")
      .all() as Array<{ payload_json: string }>;
    const records: ExportRecord[] = [];
    for (const row of rows) {
      try {
        const checked = exportRecordSchema.safeParse(JSON.parse(row.payload_json));
        if (checked.success && checked.data.status === "serving") {
          records.push(checked.data);
        }
      } catch {
        /* skip malformed row */
      }
    }
    return records;
  } catch {
    return [];
  }
}

/** Resolves a serving export record by `shareId` directly via SQLite `published_exports`. */
export async function resolveServingRecordCached(root: string, shareId: string): Promise<ExportRecord | null> {
  const resolved = path.resolve(root);
  if (!existsSync(unifiedDbPath(resolved))) return null;
  try {
    const db = openUnifiedDb(resolved);
    const row = db
      .prepare(
        `SELECT payload_json FROM published_exports
         WHERE status = 'serving' AND share_id = ?
         ORDER BY created_at ASC, rowid ASC
         LIMIT 1`,
      )
      .get(shareId) as { payload_json: string } | undefined;
    if (!row) return null;
    const checked = exportRecordSchema.safeParse(JSON.parse(row.payload_json));
    return checked.success && checked.data.status === "serving" ? checked.data : null;
  } catch {
    return null;
  }
}

/** Resolves a serving share directory by `shareId` directly via SQLite `published_exports` partial index. */
export async function resolveServingDirCached(root: string, shareId: string): Promise<string | null> {
  const record = await resolveServingRecordCached(root, shareId);
  return record?.dir ?? null;
}
