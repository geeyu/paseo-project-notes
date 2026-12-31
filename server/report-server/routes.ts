import { randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readFile, realpath, stat } from "node:fs/promises";
import http, { type IncomingMessage } from "node:http";
import path from "node:path";
import { Readable } from "node:stream";
import { getRequestListener, type HttpBindings } from "@hono/node-server";
import { Hono } from "hono";
import { currentLanguage } from "../../shared/i18n";
import { renderShareHubHtml, type ShareHubItem } from "../../shared/share-hub-html";
import { t } from "../../shared/text";
import {
  assertBindHost,
  desiredHubBindHost,
  HEALTH_PATH,
  HEALTH_SERVICE,
  isAllowedRequestHost,
  isInside,
  isLoopbackRequest,
  parseHostHeader,
  readServingRecordsCached,
  resolvePort,
  resolvePortForBind,
  resolveServingDirCached,
  SHARE_ID,
  type HostAllowlistOptions,
} from "./config";
import {
  ACTIVE_NON_HTML_CSP,
  applySecurityHeaders,
  baseSecurityHeaders,
  extractRedirectLangQuery,
  HTML_DESIGN_ARTBOARD_CSP,
  HTML_FRAME_CSP,
  HTML_TOP_CSP,
  inlineLocalStylesheets,
  isActiveNonHtmlMime,
  MAX_HTML_INLINE_BYTES,
  mimeType,
  patchEmbedShareIndexHtml,
  renderHubIndexForbiddenHtml,
  textResponse,
} from "./html-shell";
import { resolveHubBuildHash } from "./hub-process";

type DirResolver = (shareId: string) => Promise<string | null> | string | null;
type HubIndexRenderer = (req: IncomingMessage, validatedHost: string) => Promise<string>;

interface RequestHandlerOptions extends HostAllowlistOptions {
  /** Opt-in to allow non-loopback (LAN) requests to enumerate active shares on Hub root routes. */
  allowLanIndex?: boolean;
  /** Stable build hash captured at server startup for stale-hub restart detection. */
  buildHash?: string;
}

function createRequestHandler(
  resolveDir: DirResolver,
  renderHubIndex?: HubIndexRenderer,
  hostOptions: RequestHandlerOptions = {},
): http.RequestListener {
  const app = new Hono<{
    Bindings: HttpBindings;
    Variables: { validatedHost: string; validatedHostname: string; rawUrl: string };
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
    c.set("validatedHostname", parsedHost.hostname);
    c.set("rawUrl", rawUrl);
    await next();
    applySecurityHeaders(c.res.headers);
  });

  const buildHash = hostOptions.buildHash ?? resolveHubBuildHash();

  app.get(HEALTH_PATH, (c) => {
    const headers = baseSecurityHeaders({ "Content-Type": "application/json; charset=utf-8" });
    const body = c.req.method === "HEAD" ? null : JSON.stringify({ service: HEALTH_SERVICE, pid: process.pid, buildHash });
    return new Response(body, { status: 200, headers });
  });

  if (renderHubIndex) {
    const isHubIndexAllowed = (c: { env: HttpBindings; get: (key: "validatedHostname") => string }): boolean =>
      hostOptions.allowLanIndex === true || isLoopbackRequest(c.get("validatedHostname"), c.env.incoming.socket?.remoteAddress);

    const forbiddenHubIndex = (method: string): Response => {
      const headers = baseSecurityHeaders({
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": HTML_TOP_CSP,
      });
      return new Response(method.toUpperCase() === "HEAD" ? null : renderHubIndexForbiddenHtml(), { status: 403, headers });
    };

    const serveHubIndex = async (c: {
      env: HttpBindings;
      req: { method: string };
      get: {
        (key: "validatedHost"): string;
        (key: "validatedHostname"): string;
      };
    }) => {
      if (!isHubIndexAllowed(c)) {
        return forbiddenHubIndex(c.req.method);
      }
      const html = await renderHubIndex(c.env.incoming, c.get("validatedHost"));
      const headers = baseSecurityHeaders({
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": HTML_TOP_CSP,
      });
      return new Response(c.req.method.toUpperCase() === "HEAD" ? null : html, { status: 200, headers });
    };

    app.get("/favicon.ico", () => new Response(null, { status: 204, headers: baseSecurityHeaders() }));
    app.get("/s", (c) => {
      if (!isHubIndexAllowed(c)) {
        return forbiddenHubIndex(c.req.method);
      }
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
    if (normalizedRel === "index.html" && info.size <= MAX_HTML_INLINE_BYTES) {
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
    if (normalizedRel !== "index.html" && /\.html?$/i.test(file) && info.size <= MAX_HTML_INLINE_BYTES) {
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
    } else if (isActiveNonHtmlMime(type)) {
      headers.set("Content-Security-Policy", ACTIVE_NON_HTML_CSP);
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

export interface ReportServerOptions {
  dir: string;
  host: string;
  port?: number;
  shareId?: string;
  buildHash?: string;
}

export interface ReportServerHandle {
  url: string;
  host: string;
  bindHost: string;
  port: number;
  shareId: string;
  dir: string;
  buildHash: string;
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
  const buildHash = options.buildHash ?? resolveHubBuildHash();
  const server = http.createServer(
    createRequestHandler(shareIdValue => shareIdValue === shareId ? dir : null, undefined, { host, bindHost: host, buildHash }),
  );
  const actualPort = await listenOn(server, host, port);
  return {
    url: `http://${host}:${actualPort}/s/${shareId}/`,
    host,
    bindHost: host,
    port: actualPort,
    shareId,
    dir,
    buildHash,
    close: () => closeServer(server),
  };
}

async function collectHubItems(root: string): Promise<ShareHubItem[]> {
  const records = await readServingRecordsCached(root);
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
  /** Opt-in to expose the Hub share directory listing on `/`, `/index.html`, `/s/`, `/s/index.html` to non-loopback requests. */
  allowLanIndex?: boolean;
  /** Optional build hash frozen at hub startup; defaults to `resolveHubBuildHash()`. */
  buildHash?: string;
}

export interface ReportHubServerHandle {
  baseUrl: string;
  host: string;
  bindHost: string;
  port: number;
  root: string;
  buildHash: string;
  close(): Promise<void>;
}

/** One LAN listener serving every export record marked `serving` in exports.json by its share id. */
export async function createReportHubServer(options: ReportHubServerOptions): Promise<ReportHubServerHandle> {
  const root = path.resolve(options.root);
  await mkdir(root, { recursive: true });
  const host = assertBindHost(options.host);
  const bindHost = desiredHubBindHost(host, options.allowAllInterfaces === true);
  const port = await resolvePortForBind(bindHost, options.port);
  const buildHash = options.buildHash ?? resolveHubBuildHash();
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
    createRequestHandler(
      shareId => resolveServingDirCached(root, shareId),
      renderHubIndex,
      { host, bindHost, root, allowLanIndex: options.allowLanIndex === true, buildHash },
    ),
  );
  actualPort = await listenOn(server, bindHost, port);
  return {
    baseUrl: `http://${host}:${actualPort}`,
    host,
    bindHost,
    port: actualPort,
    root,
    buildHash,
    close: () => closeServer(server),
  };
}
