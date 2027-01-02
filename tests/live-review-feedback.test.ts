import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { COMMENTS_FILE, MANIFEST_FILE } from "../shared/canvas/design";
import { renderDesignShareDocument } from "../shared/design-share/template";
import type { ExportSnapshot } from "../shared/report";
import { readCommentsFromDir } from "../server/canvas/store";
import { closeAllWatchers, watchVersions } from "../server/canvas/watcher";
import { externalLockFile } from "../server/path-lock";
import { upsertExportRecord } from "../server/report/export-store";
import { clearServingRecordsCache, writeShareConfig } from "../server/report-server/config";
import {
  createLiveCommentsStreamResponse,
  getActiveLiveReviewStreamCount,
  MAX_SSE_PER_CLIENT,
  resolveLiveDesignTarget,
  versionSignatureOf,
} from "../server/report-server/live-review";
import { createReportHubServer, createReportServer } from "../server/report-server/routes";
import { closeUnifiedDb, openUnifiedDb } from "../server/unified-db";

const dirs: string[] = [];

afterEach(async () => {
  await closeAllWatchers();
  clearServingRecordsCache();
  closeUnifiedDb();
  await Promise.all(dirs.splice(0).map(d => rm(d, { recursive: true, force: true })));
});

interface HttpReply {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function sendHttp(
  port: number,
  reqPath: string,
  method = "GET",
  headers: http.OutgoingHttpHeaders = {},
  body?: string,
): Promise<HttpReply> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: reqPath, method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(typeof c === "string" ? Buffer.from(c) : c));
      res.on("end", () => resolve({
        status: res.statusCode ?? 0,
        headers: res.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      }));
    });
    req.once("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

async function setupLiveDesignShareFixture() {
  const root = await mkdtemp(path.join(tmpdir(), "pn-live-review-"));
  dirs.push(root);
  const key = "dsn-live0001";
  const slug = "mobile-review-demo";
  const designDir = path.join(root, "designs", key, slug);
  await mkdir(designDir, { recursive: true });
  await writeFile(
    path.join(designDir, MANIFEST_FILE),
    JSON.stringify({
      version: 1,
      title: "Mobile Live Review Demo",
      kind: "prototype",
      artboards: [
        { id: "home", title: "01 首页", file: "home.html", width: 1440, height: 900 },
        { id: "detail", title: "02 详情页", file: "detail.html", width: 390, height: 844 },
      ],
    }, null, 2),
    "utf8",
  );
  await writeFile(path.join(designDir, "home.html"), "<!doctype html><h1>Home</h1>", "utf8");
  await writeFile(path.join(designDir, "detail.html"), "<!doctype html><h1>Detail</h1>", "utf8");

  // Initialize unified SQLite DB so domain_event emission is also verified.
  openUnifiedDb(root);

  const exportDir = path.join(root, "exports", "exp-live-1");
  await mkdir(path.join(exportDir, "designs", slug), { recursive: true });
  await writeFile(path.join(exportDir, "designs", slug, "home.html"), "<!doctype html><h1>Home</h1>", "utf8");
  const snapshot: ExportSnapshot = {
    version: 1,
    id: "exp-live-1",
    scope: "design",
    title: "Mobile Live Review Demo",
    generatedAt: "2026-06-01T00:00:00.000Z",
    snapshotAt: "2026-06-01T00:00:00.000Z",
    include: { notes: false, designs: true, comments: true, spacePages: false, launches: false },
    notes: [],
    designs: [
      {
        key,
        slug,
        title: "Mobile Live Review Demo",
        snapshotPath: `designs/${slug}`,
        exportPath: `designs/${slug}`,
        artboards: [
          { id: "home", title: "01 首页", file: "home.html", relPath: `designs/${slug}/home.html`, width: 1440, height: 900 },
          { id: "detail", title: "02 详情页", file: "detail.html", relPath: `designs/${slug}/home.html`, width: 390, height: 844 },
        ],
        comments: [],
      },
    ],
  };
  await writeFile(path.join(exportDir, "index.html"), renderDesignShareDocument(snapshot, snapshot.designs[0]!), "utf8");

  const shareId = randomBytes(16).toString("hex");
  await upsertExportRecord(
    {
      id: "exp-live-1",
      dir: exportDir,
      title: "Mobile Live Review Demo",
      scope: "design",
      designKey: key,
      designSlug: slug,
      createdAt: "2026-06-01T00:00:00.000Z",
      snapshotAt: "2026-06-01T00:00:00.000Z",
      shareId,
      host: "127.0.0.1",
      port: 0,
      status: "serving",
    },
    { root },
  );

  return { root, key, slug, designDir, exportDir, shareId };
}

describe("v0.26 Pillar 3: LAN/Keyway Mobile Real-Time Review Annotations", () => {
  it("streams mobile review comments back to Desktop Canvas watcher in < 1000ms and SSE clients in < 500ms", async () => {
    const { root, slug, designDir, shareId } = await setupLiveDesignShareFixture();
    const hub = await createReportHubServer({ root, host: "127.0.0.1", port: 0 });
    const sseController = new AbortController();
    let releaseWatch: (() => void) | null = null;
    try {
      // 1. Live design share HTML injects pn-live-review meta + connect-src 'self', while artboard stays connect-src 'none'
      const page = await sendHttp(hub.port, `/s/${shareId}/`);
      expect(page.status).toBe(200);
      expect(page.body).toContain('<meta name="pn-live-review" content="1">');
      expect(String(page.headers["content-security-policy"])).toContain("connect-src 'self'");
      expect(String(page.headers["content-security-policy"])).toContain("form-action 'none'");
      expect(String(page.headers["content-security-policy"])).toContain("frame-ancestors 'none'");

      const artboard = await sendHttp(hub.port, `/s/${shareId}/designs/${slug}/home.html`);
      expect(artboard.status).toBe(200);
      expect(String(artboard.headers["content-security-policy"])).toContain("connect-src 'none'");
      expect(String(artboard.headers["content-security-policy"])).toContain("sandbox allow-scripts");

      // 2. Attach Desktop Canvas file watcher (`watchVersions`) on live designDir
      let watchInitialized = false;
      let watcherResolve!: (ts: number) => void;
      const watcherFired = new Promise<number>((resolve) => {
        watcherResolve = resolve;
      });
      releaseWatch = watchVersions(
        {
          dirs: [designDir],
          async version() {
            const raw = await readFile(path.join(designDir, COMMENTS_FILE), "utf8").catch(() => "");
            return `comments:${raw.length}:${raw}`;
          },
        },
        {
          onVersion(version) {
            if (!watchInitialized) {
              watchInitialized = true;
              return;
            }
            if (version.includes("手机端头部间距再收紧 4px")) {
              watcherResolve(Date.now());
            }
          },
          onError() { /* ignore */ },
        },
      );
      // Give chokidar ~120ms to arm inotify before timing the live POST.
      await new Promise(r => setTimeout(r, 150));

      // 3. Connect SSE stream client (`GET /s/:shareId/api/comments/stream`)
      const sseRes = await fetch(`${hub.baseUrl}/s/${shareId}/api/comments/stream`, {
        signal: sseController.signal,
      });
      expect(sseRes.status).toBe(200);
      expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
      const reader = sseRes.body!.getReader();
      const decoder = new TextDecoder();

      const waitForSseMatch = async (needle: string): Promise<number> => {
        let buf = "";
        while (true) {
          const { done, value } = await reader.read();
          if (done) throw new Error("SSE stream closed early");
          buf += decoder.decode(value, { stream: true });
          if (buf.includes(needle)) return Date.now();
        }
      };

      // Consume initial empty snapshot frame
      await waitForSseMatch('"live":true');

      const ssePromise = waitForSseMatch("手机端头部间距再收紧 4px");

      // 4. Mobile reviewer posts real-time annotation
      const postStartedAt = Date.now();
      const postRes = await sendHttp(
        hub.port,
        `/s/${shareId}/api/comments`,
        "POST",
        {
          "Content-Type": "application/json",
          "X-Design-Review": "1",
          "Sec-Fetch-Site": "same-origin",
        },
        JSON.stringify({
          artboardId: "detail",
          author: "产品评审",
          body: "手机端头部间距再收紧 4px",
        }),
      );
      expect(postRes.status).toBe(201);
      const postJson = JSON.parse(postRes.body) as {
        comment: { id: string; number: number; artboardId: string; body: string; status: string };
        comments: Array<{ id: string; body: string }>;
      };
      expect(postJson.comment.number).toBe(1);
      expect(postJson.comment.artboardId).toBe("detail");
      expect(postJson.comment.body).toBe("[产品评审] 手机端头部间距再收紧 4px");
      expect(postJson.comments).toHaveLength(1);

      // 5. Measure end-to-end latencies: SSE < 500ms, Desktop Canvas watcher < 1000ms
      const [sseAt, watcherAt] = await Promise.all([ssePromise, watcherFired]);
      const sseLatencyMs = sseAt - postStartedAt;
      const desktopWatcherLatencyMs = watcherAt - postStartedAt;
      expect(sseLatencyMs).toBeLessThan(500);
      expect(desktopWatcherLatencyMs).toBeLessThan(1000);

      // 6. Verify persisted comments.json, GET API, and SQLite domain_events audit trail
      const commentsOnDisk = await readCommentsFromDir(designDir, slug);
      expect(commentsOnDisk.comments).toHaveLength(1);
      expect(commentsOnDisk.comments[0]!.body).toBe("[产品评审] 手机端头部间距再收紧 4px");

      const getRes = await sendHttp(hub.port, `/s/${shareId}/api/comments`);
      expect(getRes.status).toBe(200);
      expect(JSON.parse(getRes.body).comments).toHaveLength(1);

      const db = openUnifiedDb(root);
      const eventRow = db.prepare(
        "SELECT event_type, aggregate_id, payload_json FROM domain_events WHERE event_type = 'design.review_comment_added'",
      ).get() as { event_type: string; aggregate_id: string; payload_json: string } | undefined;
      expect(eventRow).toBeDefined();
      expect(eventRow!.aggregate_id).toContain(slug);
      expect(eventRow!.payload_json).toContain("手机端头部间距再收紧 4px");

    } finally {
      sseController.abort();
      releaseWatch?.();
      await hub.close();
    }
  });

  it("enforces CSRF, opaque-origin, content-type, payload-size, schema, and read-only standalone boundaries", async () => {
    const { root, exportDir, shareId } = await setupLiveDesignShareFixture();
    const hub = await createReportHubServer({ root, host: "127.0.0.1", port: 0 });
    const standalone = await createReportServer({ dir: exportDir, host: "127.0.0.1", port: 0, shareId });
    try {
      // Missing X-Design-Review header -> 403
      const noHeader = await sendHttp(
        hub.port,
        `/s/${shareId}/api/comments`,
        "POST",
        { "Content-Type": "application/json" },
        JSON.stringify({ body: "no header" }),
      );
      expect(noHeader.status).toBe(403);

      // Wrong Content-Type -> 415
      const badMime = await sendHttp(
        hub.port,
        `/s/${shareId}/api/comments`,
        "POST",
        { "Content-Type": "text/plain", "X-Design-Review": "1" },
        JSON.stringify({ body: "plain" }),
      );
      expect(badMime.status).toBe(415);

      // Opaque origin from sandboxed iframe -> 403
      const opaqueOrigin = await sendHttp(
        hub.port,
        `/s/${shareId}/api/comments`,
        "POST",
        { "Content-Type": "application/json", "X-Design-Review": "1", Origin: "null" },
        JSON.stringify({ body: "from sandbox" }),
      );
      expect(opaqueOrigin.status).toBe(403);

      // Cross-site request -> 403
      const crossSite = await sendHttp(
        hub.port,
        `/s/${shareId}/api/comments`,
        "POST",
        { "Content-Type": "application/json", "X-Design-Review": "1", "Sec-Fetch-Site": "cross-site" },
        JSON.stringify({ body: "csrf" }),
      );
      expect(crossSite.status).toBe(403);

      // Unknown artboardId -> 400
      const unknownBoard = await sendHttp(
        hub.port,
        `/s/${shareId}/api/comments`,
        "POST",
        { "Content-Type": "application/json", "X-Design-Review": "1" },
        JSON.stringify({ artboardId: "nonexistent", body: "bad board" }),
      );
      expect(unknownBoard.status).toBe(400);

      // Oversized payload > 16 KB -> 413
      const huge = await sendHttp(
        hub.port,
        `/s/${shareId}/api/comments`,
        "POST",
        { "Content-Type": "application/json", "X-Design-Review": "1" },
        JSON.stringify({ body: "x".repeat(20_000) }),
      );
      expect(huge.status).toBe(413);

      // Non-API POST on hub -> 405 Allow: GET, HEAD
      const postHtml = await sendHttp(hub.port, `/s/${shareId}/index.html`, "POST");
      expect(postHtml.status).toBe(405);
      expect(postHtml.headers.allow).toBe("GET, HEAD");

      // Standalone createReportServer stays 100% read-only & connect-src 'none'
      const staticPage = await sendHttp(standalone.port, `/s/${shareId}/`);
      expect(staticPage.status).toBe(200);
      expect(staticPage.body).not.toContain('<meta name="pn-live-review" content="1">');
      expect(String(staticPage.headers["content-security-policy"])).toContain("connect-src 'none'");

      const staticPost = await sendHttp(
        standalone.port,
        `/s/${shareId}/api/comments`,
        "POST",
        { "Content-Type": "application/json", "X-Design-Review": "1" },
        JSON.stringify({ body: "nope" }),
      );
      expect(staticPost.status).toBe(405);

      // P1-9 + P2-D: Foreign same-site Origin rejected (403); bare-host customOrigin allowed
      const foreignOrigin = await sendHttp(
        hub.port,
        `/s/${shareId}/api/comments`,
        "POST",
        {
          "Content-Type": "application/json",
          "X-Design-Review": "1",
          Origin: "http://127.0.0.1:9999",
          "Sec-Fetch-Site": "same-site",
        },
        JSON.stringify({ body: "different port" }),
      );
      expect(foreignOrigin.status).toBe(403);

      await writeShareConfig(root, { mode: "custom", customOrigin: "share.lan.example" });
      const bareCustomOrigin = await sendHttp(
        hub.port,
        `/s/${shareId}/api/comments`,
        "POST",
        {
          "Content-Type": "application/json",
          "X-Design-Review": "1",
          Origin: "https://share.lan.example",
          "Sec-Fetch-Site": "same-origin",
          "X-Forwarded-For": "spoofed-left, 203.0.113.55",
        },
        JSON.stringify({ artboardId: "home", body: "bare custom origin ok" }),
      );
      expect(bareCustomOrigin.status).toBe(201);

      // P1-10: Redirect `/s/<shareId>` uses relative Location preserving proxy prefixes
      const redirect = await sendHttp(hub.port, `/s/${shareId}`);
      expect(redirect.status).toBe(302);
      expect(redirect.headers.location).toBe(`${shareId}/`);

      // P0-4: Pre-aborted SSE signal leaks 0 streams; exceeding MAX_SSE_PER_CLIENT returns 429
      const target = await resolveLiveDesignTarget(root, shareId);
      expect(target).not.toBeNull();
      const preAborted = new AbortController();
      preAborted.abort();
      const abortedRes = createLiveCommentsStreamResponse(target!, preAborted.signal, "test-client-abort");
      expect(abortedRes.status).toBe(200);
      expect(getActiveLiveReviewStreamCount()).toBe(0);

      const liveControllers: AbortController[] = [];
      try {
        for (let i = 0; i < MAX_SSE_PER_CLIENT; i += 1) {
          const ac = new AbortController();
          liveControllers.push(ac);
          const res = createLiveCommentsStreamResponse(target!, ac.signal, "test-client-cap");
          expect(res.status).toBe(200);
        }
        const capped = createLiveCommentsStreamResponse(target!, new AbortController().signal, "test-client-cap");
        expect(capped.status).toBe(429);
      } finally {
        for (const ac of liveControllers) ac.abort();
      }
      expect(getActiveLiveReviewStreamCount()).toBe(0);

      // P0-5: Symlinked design directory yields identical canonical external lock path
      const symLinkPath = path.join(root, "designs-symlink-alias");
      await symlink(target!.designDir, symLinkPath);
      expect(externalLockFile(symLinkPath, "comments", process.env, root)).toBe(
        externalLockFile(target!.designDir, "comments", process.env, root),
      );

      // P1-11: versionSignatureOf detects status (pending->sent), body, and resolution edits
      const baseSig = versionSignatureOf([
        { id: "c-1", number: 1, artboardId: "home", body: "a", status: "pending", createdAt: 1 },
      ]);
      const sentSig = versionSignatureOf([
        { id: "c-1", number: 1, artboardId: "home", body: "a", status: "sent", createdAt: 1 },
      ]);
      const editedSig = versionSignatureOf([
        { id: "c-1", number: 1, artboardId: "home", body: "b", status: "pending", createdAt: 1 },
      ]);
      expect(sentSig).not.toBe(baseSig);
      expect(editedSig).not.toBe(baseSig);
    } finally {
      await Promise.all([hub.close(), standalone.close()]);
    }
  });
});
