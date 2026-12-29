import { execFileSync, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { constants as fsConstants, createReadStream } from "node:fs";
import { access, mkdir, readFile, realpath, stat, unlink } from "node:fs/promises";
import http, { type IncomingMessage } from "node:http";
import net from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { getRequestListener, type HttpBindings } from "@hono/node-server";
import getPort, { clearLockedPorts, portNumbers } from "get-port";
import { Hono } from "hono";
import ipaddr from "ipaddr.js";
import mime from "mime";
import { parse as parseHtml, type DefaultTreeAdapterTypes } from "parse5";
import { z } from "zod";
import {
  exportRecordSchema, shareHostConfigSchema, type ExportRecord, type ShareHostCandidate, type ShareHostConfig,
} from "../shared/report";
import { renderShareHubHtml, type ShareHubItem } from "../shared/share-hub-html";
import { currentLanguage } from "../shared/i18n";
import { t } from "../shared/text";
import { atomicWriteJson } from "./atomic-io";
import { withFileLock } from "./file-lock";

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

const UTF8_MIME = /^(text\/|application\/(javascript|json|xml)$|image\/svg\+xml$)/;

function mimeType(file: string): string {
  const type = mime.getType(file);
  if (!type) return "application/octet-stream";
  return UTF8_MIME.test(type) ? `${type}; charset=utf-8` : type;
}

function isInside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function baseSecurityHeaders(extra?: Record<string, string>): Headers {
  const headers = new Headers({
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
  });
  if (extra) {
    for (const [name, value] of Object.entries(extra)) headers.set(name, value);
  }
  return headers;
}

function applySecurityHeaders(headers: Headers): void {
  headers.set("Cache-Control", "no-store");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "no-referrer");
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
  "base-uri 'self'",
  "form-action 'none'",
  "object-src 'none'",
];
/** Top-level share page cannot be framed by any site; embedded artboard HTML may only be framed same-origin. */
const HTML_TOP_CSP = [...HTML_CSP_BASE, "frame-ancestors 'none'"].join("; ");
const HTML_FRAME_CSP = [...HTML_CSP_BASE, "frame-ancestors 'self'"].join("; ");
/** Design artboard HTML served under /s/<shareId>/designs/** runs in an opaque sandbox with scripts only. */
const HTML_DESIGN_ARTBOARD_CSP = [...HTML_CSP_BASE, "sandbox allow-scripts", "frame-ancestors 'self'"].join("; ");

const STATIC_ALLOWED_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
const MAX_HEALTH_BODY_BYTES = 4 * 1024;

interface HostAllowlistOptions {
  host?: string;
  bindHost?: string;
  root?: string;
}

/** Parses and validates an HTTP Host header, rejecting whitespace, path/userinfo characters, or invalid ports. */
function parseHostHeader(raw: string | undefined): { hostname: string; hostHeader: string } | null {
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

async function isAllowedRequestHost(hostname: string, options: HostAllowlistOptions): Promise<boolean> {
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

function textResponse(status: number, text: string, method = "GET", extra?: Record<string, string>): Response {
  const headers = baseSecurityHeaders({ "Content-Type": "text/plain; charset=utf-8", ...extra });
  return new Response(method === "HEAD" ? null : text, { status, headers });
}

type DirResolver = (shareId: string) => Promise<string | null> | string | null;
type HubIndexRenderer = (req: IncomingMessage, validatedHost: string) => Promise<string>;

const EMBED_HEAD_SCRIPT = `<script>(function(){try{if(window.self!==window.top)document.documentElement.classList.add('kw-embed');}catch(e){document.documentElement.classList.add('kw-embed');}})();</script>`;
const IOS26_LIQUID_GLASS_OVERRIDE = `<style id="kw-ios26-glass">:root{--t-bg-canvas:#f2f2f7;--t-r-lg:20px;}body{background:#f2f2f7!important;}.deck-hero,.deck-card,.overview-card{border-radius:20px!important;border:0.5px solid rgba(15,23,42,0.05)!important;box-shadow:0 1px 2px rgba(15,23,42,0.035),0 6px 20px -4px rgba(15,23,42,0.055)!important;}.mode-seg,.segmented{border-radius:9999px!important;padding:3px!important;background:rgba(118,118,128,0.11)!important;border:0!important;}.mode-seg button,.seg-btn{border-radius:9999px!important;}@media(max-width:899px){.mobile-bar{left:16px!important;right:16px!important;bottom:max(10px,calc(env(safe-area-inset-bottom,0px) - 6px))!important;padding:5px 8px!important;border-radius:9999px!important;background:linear-gradient(180deg,rgba(255,255,255,0.84) 0%,rgba(255,255,255,0.70) 100%)!important;-webkit-backdrop-filter:saturate(200%) blur(24px)!important;backdrop-filter:saturate(200%) blur(24px)!important;border:1px solid rgba(255,255,255,0.88)!important;box-shadow:0 10px 30px rgba(15,23,42,0.12),0 2px 8px rgba(15,23,42,0.05),inset 0 1px 0.5px rgba(255,255,255,0.95)!important;}}</style>`;

/**
 * Ensures pre-exported static share pages also collapse standalone chrome before first paint,
 * adopt iOS 26 Liquid Glass styling, and use `location.replace` for hub back-navigation.
 */
function patchEmbedShareIndexHtml(html: string): string {
  let out = html;
  const headEnd = out.search(/<\/head>/i);
  const headSlice = headEnd === -1 ? "" : out.slice(0, headEnd);
  if (
    headEnd !== -1 &&
    !headSlice.includes("classList.add('kw-embed')") &&
    !headSlice.includes('classList.add("kw-embed")')
  ) {
    const headOpen = out.search(/<head\b[^>]*>/i);
    if (headOpen !== -1) {
      const insertAt = out.indexOf(">", headOpen) + 1;
      out = `${out.slice(0, insertAt)}\n${EMBED_HEAD_SCRIPT}${out.slice(insertAt)}`;
    }
  }
  const headCloseAfter = out.search(/<\/head>/i);
  if (headCloseAfter !== -1 && !out.includes('id="kw-ios26-glass"')) {
    out = `${out.slice(0, headCloseAfter)}${IOS26_LIQUID_GLASS_OVERRIDE}\n${out.slice(headCloseAfter)}`;
  }
  out = out.replace(/location\.href\s*=\s*(["'])\.\.\/\.\.\/\1\s*;/g, 'location.replace("../../");');
  return out;
}

/**
 * Traverses the HTML5 AST via `parse5` (ignoring comments/scripts) and inlines local sibling
 * `<link rel="stylesheet">` files confined strictly inside `rootReal`.
 */
async function inlineLocalStylesheets(html: string, htmlFile: string, rootReal: string): Promise<string> {
  const doc = parseHtml(html, { sourceCodeLocationInfo: true });
  const linkNodes: Array<{ start: number; end: number; href: string }> = [];
  const stack: DefaultTreeAdapterTypes.Node[] = [doc];

  while (stack.length > 0) {
    const node = stack.pop()!;
    if ("tagName" in node && node.tagName.toLowerCase() === "link" && "attrs" in node) {
      let isStylesheet = false;
      let rawHref = "";
      for (const attr of node.attrs) {
        const name = attr.name.toLowerCase();
        if (name === "rel") {
          isStylesheet = attr.value.toLowerCase().split(/\s+/).includes("stylesheet");
        } else if (name === "href") {
          rawHref = attr.value.trim();
        }
      }
      const loc = node.sourceCodeLocation;
      if (
        isStylesheet &&
        rawHref &&
        !/^(?:https?:|\/\/|data:|\/)/i.test(rawHref) &&
        loc &&
        typeof loc.startOffset === "number" &&
        typeof loc.endOffset === "number"
      ) {
        linkNodes.push({ start: loc.startOffset, end: loc.endOffset, href: rawHref });
      }
    }
    if ("childNodes" in node && Array.isArray(node.childNodes)) {
      for (let i = node.childNodes.length - 1; i >= 0; i -= 1) {
        stack.push(node.childNodes[i]!);
      }
    }
  }

  if (linkNodes.length === 0) return html;
  linkNodes.sort((a, b) => a.start - b.start);

  const replacements: Array<{ start: number; end: number; css: string }> = [];
  for (const link of linkNodes) {
    const cleanHref = link.href.split(/[?#]/)[0] ?? "";
    if (!cleanHref) continue;
    const cssCandidate = path.resolve(path.dirname(htmlFile), cleanHref);
    if (!isInside(rootReal, cssCandidate)) continue;
    const cssReal = await realpath(cssCandidate).catch(() => null);
    if (!cssReal || !isInside(rootReal, cssReal)) continue;
    const css = await readFile(cssReal, "utf8").catch(() => null);
    if (css === null) continue;
    replacements.push({ start: link.start, end: link.end, css });
  }

  if (replacements.length === 0) return html;
  let out = "";
  let cursor = 0;
  for (const rep of replacements) {
    if (rep.start < cursor) continue;
    out += html.slice(cursor, rep.start);
    out += `<style>${rep.css.replace(/<\/style/gi, "<\\/style")}</style>`;
    cursor = rep.end;
  }
  out += html.slice(cursor);
  return out;
}

function extractRedirectLangQuery(rawUrl: string): string {
  const qIdx = rawUrl.indexOf("?");
  if (qIdx === -1) return "";
  const params = new URLSearchParams(rawUrl.slice(qIdx + 1));
  const langParam = params.get("lang")?.trim().toLowerCase();
  if (!langParam) return "";
  if (langParam === "en" || langParam.startsWith("en-")) return "?lang=en";
  if (langParam === "zh" || langParam.startsWith("zh-")) return "?lang=zh-CN";
  return "";
}

function createRequestHandler(
  resolveDir: DirResolver,
  renderHubIndex?: HubIndexRenderer,
  hostOptions: HostAllowlistOptions = {},
): http.RequestListener {
  const app = new Hono<{
    Bindings: HttpBindings;
    Variables: { validatedHost: string; rawUrl: string };
  }>();

  // Security gate: Host allowlist (anti-DNS-rebinding), GET/HEAD-only enforcement, URL length cap, and baseline headers.
  app.use("*", async (c, next) => {
    const method = (c.req.method ?? "GET").toUpperCase();
    const parsedHost = parseHostHeader(c.req.header("host"));
    if (!parsedHost || !(await isAllowedRequestHost(parsedHost.hostname, hostOptions))) {
      return textResponse(403, "Forbidden\n", method);
    }
    if (method !== "GET" && method !== "HEAD") {
      return textResponse(405, "Method Not Allowed\n", method, { Allow: "GET, HEAD" });
    }
    const rawUrl = c.env.incoming.url ?? "/";
    if (rawUrl.length > 8192) {
      return textResponse(404, "Not Found\n", method);
    }
    c.set("validatedHost", parsedHost.hostHeader);
    c.set("rawUrl", rawUrl);
    await next();
    applySecurityHeaders(c.res.headers);
  });

  app.get(HEALTH_PATH, (c) => {
    const headers = baseSecurityHeaders({ "Content-Type": "application/json; charset=utf-8" });
    const body = c.req.method === "HEAD" ? null : JSON.stringify({ service: HEALTH_SERVICE, pid: process.pid });
    return new Response(body, { status: 200, headers });
  });

  if (renderHubIndex) {
    const serveHubIndex = async (c: {
      env: HttpBindings;
      req: { method: string };
      get: (key: "validatedHost") => string;
    }) => {
      const html = await renderHubIndex(c.env.incoming, c.get("validatedHost"));
      const headers = baseSecurityHeaders({
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": HTML_TOP_CSP,
      });
      return new Response(c.req.method === "HEAD" ? null : html, { status: 200, headers });
    };

    app.get("/favicon.ico", () => new Response(null, { status: 204, headers: baseSecurityHeaders() }));
    app.get("/s", (c) => {
      const location = `/s/${extractRedirectLangQuery(c.get("rawUrl"))}`;
      return new Response(null, { status: 302, headers: baseSecurityHeaders({ Location: location }) });
    });
    app.get("/", serveHubIndex);
    app.get("/index.html", serveHubIndex);
    app.get("/s/", serveHubIndex);
    app.get("/s/index.html", serveHubIndex);
  }

  app.get("/s/:shareId", (c) => {
    const method = c.req.method.toUpperCase();
    const rawUrl = c.get("rawUrl");
    const rawPath = rawUrl.split("?")[0] ?? "/";
    const shareId = c.req.param("shareId");
    // Match exact raw path so WHATWG URL normalization of `/s/<id>/../<other>` can never trigger a redirect.
    if (!SHARE_ID.test(shareId) || rawPath !== `/s/${shareId}`) {
      return textResponse(404, "Not Found\n", method);
    }
    const location = `/s/${shareId}/${extractRedirectLangQuery(rawUrl)}`;
    return new Response(null, { status: 302, headers: baseSecurityHeaders({ Location: location }) });
  });

  app.get("/s/:shareId/*", async (c) => {
    const method = c.req.method.toUpperCase();
    const rawPath = c.get("rawUrl").split("?")[0] ?? "/";
    if (!rawPath.startsWith("/s/")) return textResponse(404, "Not Found\n", method);
    const afterPrefix = rawPath.slice(3);
    const slash = afterPrefix.indexOf("/");
    const shareId = slash === -1 ? afterPrefix : afterPrefix.slice(0, slash);
    if (!SHARE_ID.test(shareId) || slash === -1) return textResponse(404, "Not Found\n", method);
    const restRaw = afterPrefix.slice(slash);
    if (!restRaw.startsWith("/")) return textResponse(404, "Not Found\n", method);

    let targetDir: string | null = null;
    try { targetDir = await resolveDir(shareId); } catch { targetDir = null; }
    if (!targetDir) return textResponse(404, "Not Found\n", method);
    const rootReal = await realpath(targetDir).catch(() => null);
    if (!rootReal) return textResponse(404, "Not Found\n", method);

    const rawSegments = restRaw.slice(1).split("/");
    if (rawSegments.length > 0 && rawSegments[rawSegments.length - 1] === "") rawSegments.pop();
    if (rawSegments.length > 64) return textResponse(404, "Not Found\n", method);
    const segments: string[] = [];
    for (const raw of rawSegments) {
      if (raw === "") return textResponse(404, "Not Found\n", method);
      let decoded: string;
      try { decoded = decodeURIComponent(raw); } catch { return textResponse(404, "Not Found\n", method); }
      if (!decoded || decoded === "." || decoded === ".." || decoded.includes("/") || decoded.includes("\\") || decoded.includes("\0")) {
        return textResponse(404, "Not Found\n", method);
      }
      segments.push(decoded);
    }

    const candidate = path.resolve(rootReal, ...segments);
    if (!isInside(rootReal, candidate)) return textResponse(404, "Not Found\n", method);
    const real = await realpath(candidate).catch(() => null);
    if (!real || !isInside(rootReal, real)) return textResponse(404, "Not Found\n", method);

    let info = await stat(real).catch(() => null);
    let file = real;
    if (info?.isDirectory()) {
      // No directory listing: a folder only serves its own index.html, confined inside rootReal.
      const index = await realpath(path.join(real, "index.html")).catch(() => null);
      if (!index || !isInside(rootReal, index)) return textResponse(404, "Not Found\n", method);
      info = await stat(index).catch(() => null);
      file = index;
    }
    if (!info?.isFile()) return textResponse(404, "Not Found\n", method);

    const normalizedRel = path.relative(rootReal, file).split(path.sep).join("/");
    if (normalizedRel === "index.html") {
      const rawHtml = await readFile(file, "utf8").catch(() => null);
      if (rawHtml !== null) {
        const html = patchEmbedShareIndexHtml(rawHtml);
        const headers = baseSecurityHeaders({
          "Content-Type": "text/html; charset=utf-8",
          "Content-Security-Policy": HTML_TOP_CSP,
        });
        return new Response(method === "HEAD" ? null : html, { status: 200, headers });
      }
    }
    // Sandboxed artboard iframes (`sandbox="allow-scripts"`, opaque origin) do not send SameSite=Lax
    // auth cookies on subresource stylesheet fetches when proxied behind a gateway like Keyway.
    // Inline local sibling CSS files confined inside rootReal so artboards always render with full styles.
    if (normalizedRel !== "index.html" && /\.html?$/i.test(file)) {
      const rawHtml = await readFile(file, "utf8").catch(() => null);
      if (rawHtml !== null) {
        const html = await inlineLocalStylesheets(rawHtml, file, rootReal);
        const isDesignArtboardHtml = normalizedRel.startsWith("designs/") && /\.html?$/i.test(normalizedRel);
        const headers = baseSecurityHeaders({
          "Content-Type": "text/html; charset=utf-8",
          "Content-Security-Policy": isDesignArtboardHtml ? HTML_DESIGN_ARTBOARD_CSP : HTML_FRAME_CSP,
        });
        return new Response(method === "HEAD" ? null : html, { status: 200, headers });
      }
    }

    const type = mimeType(file);
    const headers = baseSecurityHeaders({
      "Content-Type": type,
      "Content-Length": String(info.size),
    });
    if (type.startsWith("text/html")) {
      const topLevel = normalizedRel === "index.html";
      const designArtboard = normalizedRel.startsWith("designs/") && /\.html?$/i.test(normalizedRel);
      headers.set("Content-Security-Policy", topLevel ? HTML_TOP_CSP : designArtboard ? HTML_DESIGN_ARTBOARD_CSP : HTML_FRAME_CSP);
    }
    if (method === "HEAD") {
      return new Response(null, { status: 200, headers });
    }
    return new Response(Readable.toWeb(createReadStream(file)) as unknown as BodyInit, { status: 200, headers });
  });

  app.notFound((c) => textResponse(404, "Not Found\n", c.req.method.toUpperCase()));

  return getRequestListener(app.fetch, {
    errorHandler: (error) => {
      const message = error instanceof Error ? error.message : String(error);
      if (/host/i.test(message)) return textResponse(403, "Forbidden\n");
      return textResponse(404, "Not Found\n");
    },
  });
}

function listenOn(server: http.Server, host: string, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const fail = (error: NodeJS.ErrnoException) => {
      server.off("listening", ready);
      if (error.code === "EADDRINUSE") reject(new Error(t("serverReport.portInUse", { host, port })));
      else if (error.code === "EADDRNOTAVAIL") reject(new Error(t("serverReport.addrNotAvailable", { host, port })));
      else reject(new Error(t("serverReport.listenFailed", { host, port, message: error.message })));
    };
    const ready = () => {
      server.off("error", fail);
      const address = server.address();
      if (address && typeof address === "object") resolve(address.port);
      else reject(new Error(t("serverReport.noListenPort")));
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
  if (!Number.isInteger(value) || value < 0 || value > 65535) throw new Error(t("serverReport.invalidPort", { port: String(port) }));
  return value;
}

/** Port free on the actual bind address and loopback, via `get-port`, so the share URL is always reachable locally. */
async function pickReportPort(bindHost: string, start = DEFAULT_REPORT_PORT, end = REPORT_PORT_MAX): Promise<number> {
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
  if (!info?.isDirectory()) throw new Error(t("serverReport.exportDirMissing", { dir: options.dir }));
  const host = assertBindHost(options.host);
  const port = await resolvePort(host, options.port);
  const shareId = options.shareId ?? randomBytes(16).toString("hex");
  if (!SHARE_ID.test(shareId)) throw new Error(t("serverReport.invalidShareId"));
  const server = http.createServer(
    createRequestHandler(shareIdValue => shareIdValue === shareId ? dir : null, undefined, { host, bindHost: host }),
  );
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

async function readServingRecords(root: string): Promise<ExportRecord[]> {
  const raw = await readFile(path.join(root, "exports.json"), "utf8").catch(() => null);
  if (!raw) return [];
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return []; }
  const checked = recordsFileSchema.safeParse(parsed);
  if (!checked.success) return [];
  const rows = Array.isArray(checked.data) ? checked.data : checked.data.exports;
  return rows.filter(item => item.status === "serving");
}

async function resolveServingDir(root: string, shareId: string): Promise<string | null> {
  const rows = await readServingRecords(root);
  const record = rows.find(item => item.shareId === shareId);
  return record?.dir ?? null;
}

async function collectHubItems(root: string): Promise<ShareHubItem[]> {
  const records = await readServingRecords(root);
  return Promise.all(records.map(async (record): Promise<ShareHubItem> => {
    const indexStat = await stat(path.join(record.dir, "index.html")).catch(() => null);
    if (!indexStat?.isFile()) return { record, broken: true };
    let artboardCount: number | undefined;
    if (record.scope === "design") {
      const snapRaw = await readFile(path.join(record.dir, "snapshot.json"), "utf8").catch(() => null);
      if (snapRaw) {
        try {
          const snap = JSON.parse(snapRaw) as { designs?: Array<{ artboards?: unknown[] }> };
          const count = snap.designs?.[0]?.artboards?.length;
          if (typeof count === "number" && count > 0) artboardCount = count;
        } catch { /* ignore malformed snapshot metadata */ }
      }
    }
    return { record, ...(artboardCount !== undefined ? { artboardCount } : {}) };
  }));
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
  let actualPort = 0;
  const renderHubIndex: HubIndexRenderer = async (req, validatedHost) => {
    const items = await collectHubItems(root);
    const trustedHost = validatedHost || `${host}:${actualPort}`;
    const rawUrl = req.url ?? "/";
    const queryIndex = rawUrl.indexOf("?");
    const rawPath = queryIndex === -1 ? rawUrl : rawUrl.slice(0, queryIndex);
    const query = queryIndex === -1 ? "" : rawUrl.slice(queryIndex + 1);
    const langParam = new URLSearchParams(query).get("lang")?.trim().toLowerCase() ?? "";
    const lang: "zh-CN" | "en" = langParam === "en" || langParam.startsWith("en-")
      ? "en"
      : langParam === "zh" || langParam === "zh-cn" || langParam.startsWith("zh-")
        ? "zh-CN"
        : currentLanguage().toLowerCase().startsWith("en")
          ? "en"
          : "zh-CN";
    const sharePrefix = rawPath === "/s/" || rawPath === "/s/index.html" ? "" : "s/";
    return renderShareHubHtml(items, { baseUrl: `http://${trustedHost}`, sharePrefix, lang });
  };
  const server = http.createServer(
    createRequestHandler(shareId => resolveServingDir(root, shareId), renderHubIndex, { host, bindHost, root }),
  );
  actualPort = await listenOn(server, bindHost, port);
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
  await atomicWriteJson(shareConfigFile(root), config);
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
  await atomicWriteJson(reportServerStateFile(root), checked);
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
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { service?: unknown; pid?: unknown };
      const pidOk = options.expectedPid === undefined || parsed.pid === undefined || parsed.pid === options.expectedPid;
      return parsed.service === HEALTH_SERVICE && pidOk;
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

/**
 * Prefers a system `node` binary over Electron's `process.execPath` so detached report hubs never spawn
 * a full Electron app instance; when falling back to `process.execPath`, injects `ELECTRON_RUN_AS_NODE=1`.
 */
export async function resolveHubNodeRuntime(
  env: NodeJS.ProcessEnv = process.env,
  execPath: string = process.execPath,
  extraDirs: readonly string[] = EXTRA_NODE_DIRS,
): Promise<{ command: string; env: NodeJS.ProcessEnv }> {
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
    if (await isExecutableFile(candidate)) {
      return { command: candidate, env: { ...env } };
    }
  }
  return { command: execPath, env: { ...env, ELECTRON_RUN_AS_NODE: "1" } };
}

/** Assumes the caller already holds `HUB_LOCK_FILE` for `root`. */
async function ensureHubServerUnlocked(options: EnsureHubOptions): Promise<HubStatus> {
  const root = path.resolve(options.root);
  const host = assertBindHost(options.host);
  const allowAllInterfaces = options.allowAllInterfaces === true;
  const desiredBind = desiredHubBindHost(host, allowAllInterfaces);
  const port = options.port === undefined ? undefined : validatePort(options.port);
  const waitMs = options.waitMs ?? 8000;

  const existing = await readReportServerState(root);
  const existingBind = existing ? existing.bindHost ?? (existing.host === "127.0.0.1" ? "127.0.0.1" : "0.0.0.0") : null;
  if (existing && existing.host === host && existingBind === desiredBind && (port === undefined || port === 0 || existing.port === port) && await verifyReportServer(existing.host, existing.port, 800, { bindHost: existingBind, expectedPid: existing.pid })) {
    return { host: existing.host, bindHost: existingBind, port: existing.port, reused: true };
  }
  const script = options.cliPath ?? process.argv[1];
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
    env: runtime.env,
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
  const sfKey = `${root}\0${host}\0${desiredBind}\0${port ?? ""}`;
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
