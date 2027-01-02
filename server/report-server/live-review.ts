import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import { LRUCache } from "lru-cache";
import { z } from "zod";
import type { Anchor, Comment } from "../../shared/canvas/design";
import { COMMENTS_FILE, MANIFEST_FILE } from "../../shared/canvas/design";
import { addCommentInDir, readCommentsFromDir, readManifestFromDir } from "../canvas/store";
import { assertSafeSegment, REPORT_LIBRARY_KEY } from "../design-library";
import { enqueueUnifiedDbWrite, openUnifiedDb, recordDomainEvent, unifiedDbPath, withUnifiedTx } from "../unified-db";
import { isInside, resolveServingRecordCached } from "./config";

export interface LiveDesignTarget {
  root: string;
  designsRoot: string;
  key: string;
  slug: string;
  designId: string;
  designDir: string;
}

export interface LiveReviewCommentDto {
  id: string;
  number: number;
  artboardId: string;
  body: string;
  status: Comment["status"];
  createdAt: number;
  resolution?: string;
}

export interface LiveReviewCommentsPayload {
  live: true;
  designId: string;
  version: string;
  comments: LiveReviewCommentDto[];
}

export const MAX_LIVE_COMMENT_BODY_BYTES = 16 * 1024;
export const MAX_COMMENTS_PER_DESIGN = 500;
export const MAX_SSE_TOTAL = 64;
export const MAX_SSE_PER_DESIGN = 32;
export const MAX_SSE_PER_CLIENT = 8;

const RATE_WINDOW_MS = 60_000;
const RATE_MAX_PER_CLIENT = 30;
const RATE_MAX_PER_DESIGN = 120;

const submitCommentBodySchema = z.object({
  artboardId: z.string().trim().min(1).max(120).optional(),
  body: z.string().trim().min(1).max(2000),
  author: z.string().trim().max(48).optional(),
  selector: z.string().trim().max(200).optional(),
  x: z.number().finite().min(0).max(10_000).optional(),
  y: z.number().finite().min(0).max(100_000).optional(),
});

const rateBuckets = new LRUCache<string, number[]>({ max: 1024, ttl: RATE_WINDOW_MS });

// Shared per-design comment poll/broadcast channels (at most 1 fs.stat poller per design, auto-stopped at 0 clients).
interface SharedCommentChannel {
  readonly target: LiveDesignTarget;
  readonly commentsFilePath: string;
  readonly subscribers: Set<(payload: LiveReviewCommentsPayload) => void>;
  lastMtimeKey: string;
  lastPayload: LiveReviewCommentsPayload | null;
  pollTimer: ReturnType<typeof setInterval> | null;
  checking: boolean;
}

const channels = new Map<string, SharedCommentChannel>();
const sseClientCounts = new Map<string, number>();
let activeSseTotal = 0;

function mapCommentsDto(comments: readonly Comment[]): LiveReviewCommentDto[] {
  return comments.map(c => ({
    id: c.id,
    number: c.number,
    artboardId: c.anchor.artboardId,
    body: c.body,
    status: c.status,
    createdAt: c.createdAt,
    ...(c.resolution ? { resolution: c.resolution } : {}),
  }));
}

/** Deterministic content hash covering every field (`status`, `body`, `resolution`, `artboardId`) so SSE never drops edits. */
export function versionSignatureOf(comments: readonly LiveReviewCommentDto[]): string {
  return createHash("sha256").update(JSON.stringify(comments)).digest("hex").slice(0, 16);
}

async function pollSharedChannel(channel: SharedCommentChannel, force = false): Promise<void> {
  if (channel.checking || channel.subscribers.size === 0) return;
  channel.checking = true;
  try {
    const info = await stat(channel.commentsFilePath).catch(() => null);
    const mtimeKey = info ? `${info.size}:${info.mtimeMs}` : "missing";
    if (!force && mtimeKey === channel.lastMtimeKey) return;
    const payload = await readLiveDesignComments(channel.target);
    // Advance mtimeKey ONLY after a successful read so transient atomic-rename read failures retry on the next tick.
    channel.lastMtimeKey = mtimeKey;
    if (!force && channel.lastPayload && payload.version === channel.lastPayload.version) return;
    channel.lastPayload = payload;
    for (const listener of [...channel.subscribers]) {
      try { listener(payload); } catch { /* isolated per-subscriber */ }
    }
  } catch {
    /* transient read error during atomic rename; retried on next tick */
  } finally {
    channel.checking = false;
  }
}

function getOrCreateChannel(target: LiveDesignTarget): SharedCommentChannel {
  const key = path.resolve(target.designDir);
  let channel = channels.get(key);
  if (!channel) {
    channel = {
      target,
      commentsFilePath: path.join(target.designDir, COMMENTS_FILE),
      subscribers: new Set(),
      lastMtimeKey: "",
      lastPayload: null,
      pollTimer: null,
      checking: false,
    };
    channel.pollTimer = setInterval(() => {
      void pollSharedChannel(channel!, false);
    }, 250);
    (channel.pollTimer as { unref?: () => void }).unref?.();
    channels.set(key, channel);
  }
  return channel;
}

function releaseChannelIfEmpty(designDir: string): void {
  const key = path.resolve(designDir);
  const channel = channels.get(key);
  if (!channel || channel.subscribers.size > 0) return;
  if (channel.pollTimer) {
    clearInterval(channel.pollTimer);
    channel.pollTimer = null;
  }
  channels.delete(key);
}

export function notifyLiveCommentSubscribers(designDir: string): void {
  const channel = channels.get(path.resolve(designDir));
  if (!channel) return;
  void pollSharedChannel(channel, true);
}

function consumeRateBucket(key: string, max: number, now: number): boolean {
  const cutoff = now - RATE_WINDOW_MS;
  let stamps = rateBuckets.get(key);
  if (!stamps) {
    stamps = [];
  } else {
    stamps = stamps.filter(ts => ts > cutoff);
  }
  if (stamps.length >= max) {
    rateBuckets.set(key, stamps);
    return false;
  }
  stamps.push(now);
  rateBuckets.set(key, stamps);
  return true;
}

export function checkLiveReviewRateLimit(designId: string, clientKey: string, now = Date.now()): boolean {
  if (!consumeRateBucket(`design:${designId}`, RATE_MAX_PER_DESIGN, now)) return false;
  return consumeRateBucket(`client:${designId}:${clientKey}`, RATE_MAX_PER_CLIENT, now);
}

/**
 * Resolves a hub-served `shareId` to its backing live design folder under `<root>/designs/<key>/<slug>`.
 * Returns `null` for non-design shares, reports, stopped exports, or any path escaping `<root>/designs`.
 */
export async function resolveLiveDesignTarget(root: string, shareId: string): Promise<LiveDesignTarget | null> {
  const record = await resolveServingRecordCached(root, shareId);
  if (!record || record.scope !== "design" || !record.designKey || !record.designSlug) return null;
  if (record.designKey === REPORT_LIBRARY_KEY) return null;
  let key: string;
  let slug: string;
  try {
    key = assertSafeSegment(record.designKey, "designKey");
    slug = assertSafeSegment(record.designSlug, "designSlug");
  } catch {
    return null;
  }
  const resolvedRoot = path.resolve(root);
  const designsRoot = path.join(resolvedRoot, "designs");
  const designsRootReal = await realpath(designsRoot).catch(() => null);
  if (!designsRootReal) return null;
  const candidate = path.resolve(designsRootReal, key, slug);
  if (!isInside(designsRootReal, candidate)) return null;
  const designDirReal = await realpath(candidate).catch(() => null);
  if (!designDirReal || !isInside(designsRootReal, designDirReal)) return null;
  const manifestInfo = await stat(path.join(designDirReal, MANIFEST_FILE)).catch(() => null);
  if (!manifestInfo?.isFile()) return null;
  return {
    root: resolvedRoot,
    designsRoot: designsRootReal,
    key,
    slug,
    designId: `${key}/${slug}`,
    designDir: designDirReal,
  };
}

export async function readLiveDesignComments(target: LiveDesignTarget): Promise<LiveReviewCommentsPayload> {
  const file = await readCommentsFromDir(target.designDir, target.slug);
  const comments = mapCommentsDto(file.comments);
  return {
    live: true,
    designId: target.designId,
    version: versionSignatureOf(comments),
    comments,
  };
}

/**
 * Validates and persists a real-time mobile/LAN review annotation directly into the live design's
 * `comments.json` using canonical cross-process locking (`externalLockFile(realpath(designDir), "comments", ..., target.root)`),
 * records an immutable `domain_event` in SQLite, and broadcasts immediately to connected SSE clients.
 */
export async function submitLiveReviewComment(
  target: LiveDesignTarget,
  rawPayload: unknown,
  clientKey: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  if (!checkLiveReviewRateLimit(target.designId, clientKey)) {
    return { status: 429, body: { error: "Too many review comments; please wait a moment." } };
  }
  const parsed = submitCommentBodySchema.safeParse(rawPayload);
  if (!parsed.success) {
    return { status: 400, body: { error: parsed.error.issues[0]?.message ?? "Invalid comment payload" } };
  }

  const manifestRead = await readManifestFromDir(target.designDir, target.slug);
  if (!manifestRead.manifest || manifestRead.manifest.artboards.length === 0) {
    return { status: 404, body: { error: "Design artboards not found" } };
  }

  const requestedBoardId = parsed.data.artboardId;
  const matchedBoard = requestedBoardId
    ? manifestRead.manifest.artboards.find(b => b.id === requestedBoardId)
    : manifestRead.manifest.artboards[0];
  if (!matchedBoard) {
    return { status: 400, body: { error: `Unknown artboardId "${requestedBoardId}"` } };
  }

  const cleanAuthor = parsed.data.author?.replace(/[\r\n\t]+/g, " ").trim() ?? "";
  const cleanBody = parsed.data.body.trim();
  const storedBody = cleanAuthor ? `[${cleanAuthor}] ${cleanBody}` : cleanBody;
  const anchor: Anchor = {
    artboardId: matchedBoard.id,
    path: parsed.data.selector || "body",
    tag: "body",
    text: matchedBoard.title.slice(0, 120),
    html: "",
    rect: {
      x: parsed.data.x ?? 0,
      y: parsed.data.y ?? 0,
      width: 0,
      height: 0,
    },
  };

  // Canonical cross-process lock under `<target.root>/.locks/<sha256(realpath(designDir))>.comments.lock`
  // with MAX_COMMENTS_PER_DESIGN enforced atomically inside the lock (eliminating TOCTOU bursts).
  let created: Comment;
  try {
    created = await addCommentInDir(
      target.designDir,
      target.slug,
      storedBody,
      anchor,
      Date.now(),
      process.env,
      target.root,
      MAX_COMMENTS_PER_DESIGN,
    );
  } catch (err) {
    if ((err as { code?: string })?.code === "COMMENTS_LIMIT_REACHED") {
      return { status: 429, body: { error: `Maximum comment limit (${MAX_COMMENTS_PER_DESIGN}) reached for this design.` } };
    }
    throw err;
  }

  // Record immutable domain event in SQLite so Paseo's WAL watcher & unified timeline update immediately.
  const dbFile = unifiedDbPath(target.root);
  if (existsSync(dbFile)) {
    await enqueueUnifiedDbWrite(dbFile, async () => {
      const db = openUnifiedDb(target.root);
      withUnifiedTx(db, () => {
        recordDomainEvent(db, {
          eventType: "design.review_comment_added",
          aggregateType: "design",
          aggregateId: target.designId,
          actor: "user",
          payload: {
            title: `#${created.number} ${cleanBody.slice(0, 120)}`,
            commentId: created.id,
            number: created.number,
            artboardId: matchedBoard.id,
            ...(cleanAuthor ? { author: cleanAuthor } : {}),
            body: cleanBody,
          },
        });
      });
    }).catch(() => undefined);
  }

  notifyLiveCommentSubscribers(target.designDir);
  const latest = await readLiveDesignComments(target);
  return {
    status: 201,
    body: {
      comment: mapCommentsDto([created])[0]!,
      comments: latest.comments,
      version: latest.version,
    },
  };
}

/**
 * Creates a bounded, leak-free Server-Sent Events (SSE) stream pushing live `comments.json` updates
 * via a single shared per-design directory poller, enforcing global/per-design/per-client caps.
 */
export function createLiveCommentsStreamResponse(
  target: LiveDesignTarget,
  signal: AbortSignal,
  clientKey = "unknown",
): Response {
  const designChannelKey = path.resolve(target.designDir);
  const existingChannel = channels.get(designChannelKey);
  const clientActive = sseClientCounts.get(clientKey) ?? 0;

  if (
    activeSseTotal >= MAX_SSE_TOTAL
    || clientActive >= MAX_SSE_PER_CLIENT
    || (existingChannel && existingChannel.subscribers.size >= MAX_SSE_PER_DESIGN)
  ) {
    return new Response(JSON.stringify({ error: "Too many active live review streams" }), {
      status: 429,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Retry-After": "5",
      },
    });
  }

  const encoder = new TextEncoder();
  let closed = false;
  let lastSentVersion = "";
  let pingTimer: ReturnType<typeof setInterval> | null = null;
  let channel: SharedCommentChannel | null = null;
  let subscriberFn: ((payload: LiveReviewCommentsPayload) => void) | null = null;
  let counted = false;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (pingTimer) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
    if (channel && subscriberFn) {
      channel.subscribers.delete(subscriberFn);
      releaseChannelIfEmpty(target.designDir);
      channel = null;
      subscriberFn = null;
    }
    if (counted) {
      counted = false;
      activeSseTotal = Math.max(0, activeSseTotal - 1);
      const nextClient = (sseClientCounts.get(clientKey) ?? 1) - 1;
      if (nextClient <= 0) sseClientCounts.delete(clientKey);
      else sseClientCounts.set(clientKey, nextClient);
    }
  };

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      if (signal.aborted) {
        cleanup();
        try { controller.close(); } catch { /* already closed */ }
        return;
      }

      counted = true;
      activeSseTotal += 1;
      sseClientCounts.set(clientKey, clientActive + 1);

      const enqueueSafe = (chunk: string) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(chunk));
        } catch {
          cleanup();
        }
      };

      const deliver = (payload: LiveReviewCommentsPayload, force = false) => {
        if (closed) return;
        if (!force && payload.version === lastSentVersion) return;
        lastSentVersion = payload.version;
        enqueueSafe(`event: comments\ndata: ${JSON.stringify(payload)}\n\n`);
      };

      channel = getOrCreateChannel(target);
      subscriberFn = (payload) => deliver(payload, false);
      channel.subscribers.add(subscriberFn);

      void readLiveDesignComments(target)
        .then(payload => {
          if (channel && !channel.lastPayload) channel.lastPayload = payload;
          deliver(payload, true);
        })
        .catch(() => { /* retried on next shared poll */ });

      pingTimer = setInterval(() => {
        enqueueSafe(": ping\n\n");
      }, 15_000);
      (pingTimer as { unref?: () => void }).unref?.();

      signal.addEventListener("abort", () => {
        cleanup();
        try { controller.close(); } catch { /* already closed */ }
      }, { once: true });
    },
    cancel() {
      cleanup();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-store, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    },
  });
}

/** Exposes current live SSE stream count for diagnostics and leak-free verification tests. */
export function getActiveLiveReviewStreamCount(): number {
  return activeSseTotal;
}
