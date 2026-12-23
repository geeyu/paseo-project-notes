import type { DesignView } from "../../shared/canvas/rpc";
import type { CanvasApi, FeedKind } from "./canvas-dom";

const FEED_RETRY_MIN = 1000;
const FEED_RETRY_MAX = 30_000;

export interface FeedDeps {
  doc: Document;
  api: CanvasApi;
  pollMs: number;
  isDestroyed(): boolean;
  getSlug(): string | null;
  getDesign(): DesignView | null;
  isBusy(): boolean;
  loadList(): Promise<void>;
  loadDesign(): Promise<void>;
}

export interface FeedController {
  start(): void;
  onDesignSelected(): void;
  destroy(): void;
}

/** Manages live watchList/watchDesign subscriptions, exponential backoff recovery, and fallback polling. */
export function createFeedController(deps: FeedDeps): FeedController {
  const { doc, api } = deps;
  const feedDown = { list: !api.watchList, design: !api.watchDesign };
  let tickTimer: ReturnType<typeof setInterval> | null = null;
  let stopListFeed: (() => void) | null = null;
  let stopDesignFeed: (() => void) | null = null;
  let latestVersion: string | null = null;
  let quietTimer: ReturnType<typeof setTimeout> | null = null;
  let ticking = false;
  let tickCount = 0;
  let feedListVersion: string | null = null;
  const feedRetry: Record<FeedKind, { timer: ReturnType<typeof setTimeout> | null; step: number }> = {
    list: { timer: null, step: 0 },
    design: { timer: null, step: 0 },
  };

  function startPolling(): void {
    if (tickTimer || deps.isDestroyed() || deps.pollMs <= 0) return;
    tickTimer = setInterval(() => void tick(), deps.pollMs);
    void tick();
  }

  function stopPolling(): void {
    clearInterval(tickTimer ?? undefined);
    tickTimer = null;
  }

  function syncPolling(): void {
    if (feedDown.list || feedDown.design) startPolling();
    else stopPolling();
  }

  function clearFeedRetry(kind: FeedKind): void {
    const retry = feedRetry[kind];
    clearTimeout(retry.timer ?? undefined);
    retry.timer = null;
    retry.step = 0;
  }

  function feedAlive(kind: FeedKind): void {
    feedDown[kind] = false;
    clearFeedRetry(kind);
    syncPolling();
  }

  function retryWhenQuiet(): void {
    if (quietTimer || deps.isDestroyed()) return;
    quietTimer = setTimeout(() => {
      quietTimer = null;
      if (deps.isDestroyed()) return;
      if (deps.isBusy()) {
        retryWhenQuiet();
        return;
      }
      if (latestVersion && latestVersion !== deps.getDesign()?.version) void deps.loadDesign().catch(() => {});
    }, 1000);
  }

  function confirmFeed(kind: FeedKind): void {
    if (kind === "list") {
      void deps.loadList().then(
        () => { if (!deps.isDestroyed()) feedAlive("list"); },
        () => retryFeed("list"),
      );
      return;
    }
    const wanted = deps.getSlug();
    if (!wanted) return;
    void api.getDesignVersion(wanted).then(
      (version) => {
        if (deps.isDestroyed() || deps.getSlug() !== wanted) return;
        feedAlive("design");
        latestVersion = version;
        const design = deps.getDesign();
        if (!design || version === design.version) return;
        if (deps.isBusy()) retryWhenQuiet();
        else void deps.loadDesign().catch(() => {});
      },
      () => {
        if (!deps.isDestroyed() && deps.getSlug() === wanted) retryFeed("design");
      },
    );
  }

  function retryFeed(kind: FeedKind): void {
    const retry = feedRetry[kind];
    if (retry.timer || deps.isDestroyed()) return;
    const delay = Math.min(FEED_RETRY_MIN * 2 ** retry.step, FEED_RETRY_MAX);
    retry.step += 1;
    retry.timer = setTimeout(() => {
      retry.timer = null;
      if (deps.isDestroyed()) return;
      if (kind === "list") listFeed();
      else designFeed();
      confirmFeed(kind);
    }, delay);
  }

  function feedFailed(kind: FeedKind, message: string): void {
    if (!feedDown[kind]) console.warn(`[design-canvas] live updates failed: ${message}`);
    feedDown[kind] = true;
    syncPolling();
    retryFeed(kind);
  }

  function listFeed(): void {
    stopListFeed?.();
    stopListFeed = null;
    if (!api.watchList) return;
    stopListFeed = api.watchList(
      (version) => {
        if (deps.isDestroyed()) return;
        feedAlive("list");
        if (version === feedListVersion) return;
        feedListVersion = version;
        void deps.loadList().catch(() => {});
      },
      (message) => feedFailed("list", message),
    );
  }

  function designFeed(): void {
    stopDesignFeed?.();
    stopDesignFeed = null;
    const slug = deps.getSlug();
    if (!slug || !api.watchDesign) return;
    const wanted = slug;
    stopDesignFeed = api.watchDesign(
      wanted,
      (version) => {
        if (deps.isDestroyed() || deps.getSlug() !== wanted) return;
        feedAlive("design");
        latestVersion = version;
        const design = deps.getDesign();
        if (!design || version === design.version) return;
        if (deps.isBusy()) retryWhenQuiet();
        else void deps.loadDesign().catch(() => {});
      },
      (message) => feedFailed("design", message),
    );
  }

  async function tick(): Promise<void> {
    if (ticking || deps.isDestroyed() || doc.hidden) return;
    ticking = true;
    try {
      if (tickCount++ % 3 === 0) await deps.loadList();
      const slug = deps.getSlug();
      const design = deps.getDesign();
      if (slug && design && !deps.isBusy()) {
        const version = await api.getDesignVersion(slug);
        if (!deps.isDestroyed() && version !== design.version) await deps.loadDesign();
      }
    } catch {
      // Retried on the next tick.
    } finally {
      ticking = false;
    }
  }

  return {
    start() {
      listFeed();
      designFeed();
      syncPolling();
    },
    onDesignSelected() {
      latestVersion = null;
      clearTimeout(quietTimer ?? undefined);
      quietTimer = null;
      clearFeedRetry("design");
      designFeed();
      if (feedDown.design) retryFeed("design");
    },
    destroy() {
      stopListFeed?.();
      stopDesignFeed?.();
      stopPolling();
      clearFeedRetry("list");
      clearFeedRetry("design");
      clearTimeout(quietTimer ?? undefined);
      quietTimer = null;
    },
  };
}
