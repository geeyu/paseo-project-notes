import { readFile } from "node:fs/promises";
import path from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { artboardKind, type Comment } from "../../shared/canvas/design";
import { handoffPrompt } from "../../shared/canvas/prompts";
import {
  addComment,
  deleteComment,
  deleteDesign,
  designRepoStatus,
  designRepoSync,
  editText,
  exportDesign,
  handoffDesign,
  importDesign,
  publishDesign,
  renameDesign,
  getDesign,
  getCover,
  getDesignVersion,
  initCanvas,
  listHome,
  usesCanvas,
  listDesigns,
  markCommentsSent,
  moveArtboard,
  moveElement,
  saveTweaks,
  updateComment,
  watchDesign,
  watchHome,
} from "../../shared/canvas/rpc";
import { designDir, designKeyFor, designRoot } from "./paths";
import * as store from "./store";
import * as sync from "./sync";
import { watchVersions } from "./watcher";
import { listWorkspaces, workspaceRoot } from "./workspace";
import { publishToHub } from "./publish";

/** The home screen shows this many visible workspaces; the recheck still catches the rest. */
const HOME_VERSION_WORKSPACES = 20;
/** Watched live for the home screen: the active workspace and the five most recent. */
const HOME_LIVE_WORKSPACES = 6;

type VersionEvent = { type: "changed"; version: string } | { type: "error"; message: string };

/** Turns watcher callbacks into subscription events; a released subscription drops them. */
function changeFeed(push: (event: VersionEvent) => Promise<void>) {
  return {
    onVersion: (version: string) => {
      void push({ type: "changed", version }).catch(() => {});
    },
    onError: (message: string) => {
      void push({ type: "error", message: oneLine(message, 500) }).catch(() => {});
    },
  };
}

/** The hub's own words for a failure, short enough to show in a toast. */
function oneLine(text: string, max = 300): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** Where a page links onward: `<a href>` and `data-dc-link`, without external or fragment targets. */
function linksOf(html: string): string[] {
  const found: string[] = [];
  const patterns = [/<a\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/gi, /\bdata-dc-link\s*=\s*(?:"([^"]*)"|'([^']*)')/gi];
  for (const pattern of patterns) {
    for (const match of html.matchAll(pattern)) {
      const raw = (match[1] ?? match[2] ?? "").trim();
      if (!raw || /^(?:[a-z][a-z0-9+.-]*:|#)/i.test(raw)) continue;
      const target = raw.replace(/^\.\//, "").replace(/[?#].*$/, "").trim();
      if (!target || found.includes(target)) continue;
      found.push(target);
      if (found.length >= 24) return found;
    }
  }
  return found;
}

export function registerHandlers(server: PluginServerContext, now: () => number = Date.now): void {
  /** Workspaces whose guide has been brought up to date during this plugin run. */
  const guided = new Set<string>();

  /** Queues the design repository commit for a workspace; a workspace without a key is untouched. */
  const touchRepo = (root: string): void => sync.touch(designKeyFor(root));

  server.handle(listDesigns, async ({ workspaceId }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    const [initialized, slugs, version] = await Promise.all([
      store.isInitialized(root),
      store.listSlugs(root),
      store.listVersion(root),
    ]);
    const designs = await Promise.all(slugs.map((slug) => store.summarize(root, slug)));
    return { initialized, designs, version };
  });

  server.handle(getDesign, async ({ workspaceId, slug }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    // Agents read the guide; keep it current when the plugin is updated, once per workspace that has one.
    if (!guided.has(root) && (await store.isInitialized(root))) {
      guided.add(root);
      await store.refreshGuide(root).catch(() => {});
    }
    return store.viewDesign(root, slug);
  });

  server.handle(watchDesign, async ({ workspaceId, slug }, { paseo, push, signal }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    const dirs = slug ? [designDir(root, slug)] : [designRoot(root)];
    const version = slug ? () => store.designVersion(root, slug) : () => store.workspacesVersion([root]);
    const feed = changeFeed(push);
    // An agent writes pages without a canvas RPC, so a version change is what queues their commit.
    const key = designKeyFor(root);
    const stop = watchVersions(
      { dirs, version },
      {
        onVersion: (changed) => {
          sync.touch(key);
          feed.onVersion(changed);
        },
        onError: feed.onError,
      },
    );
    // The subscriber left while the workspace was being looked up.
    if (signal.aborted) stop();
    else signal.addEventListener("abort", () => stop(), { once: true });
  });

  server.handle(watchHome, async (_input, { paseo, push, signal }) => {
    const workspaces = (await listWorkspaces(paseo)).slice(0, HOME_VERSION_WORKSPACES);
    const roots = workspaces.map((workspace) => workspace.directory);
    const live: string[] = [];
    const keys: string[] = [];
    for (const workspace of workspaces.slice(0, HOME_LIVE_WORKSPACES)) {
      if (!(await store.isInitialized(workspace.directory))) continue;
      live.push(designRoot(workspace.directory));
      const key = designKeyFor(workspace.directory);
      if (key) keys.push(key);
    }
    const feed = changeFeed(push);
    const stop = watchVersions(
      { dirs: live, key: `home:${roots.join("\n")}`, version: () => store.workspacesVersion(roots) },
      {
        // One watch covers several workspaces; only the keys whose folder changed are queued.
        onVersion: (changed) => {
          void sync.touchDirty(keys);
          feed.onVersion(changed);
        },
        onError: feed.onError,
      },
    );
    if (signal.aborted) stop();
    else signal.addEventListener("abort", () => stop(), { once: true });
  });

  server.handle(getDesignVersion, async ({ workspaceId, slug }, { paseo }) => ({
    version: await store.designVersion(await workspaceRoot(paseo, workspaceId), slug),
  }));

  server.handle(addComment, async ({ workspaceId, slug, body, anchor }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    const comment = await store.addComment(root, slug, body, anchor, now());
    touchRepo(root);
    return { comment };
  });

  server.handle(updateComment, async ({ workspaceId, slug, id, body, status }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    const comment = await store.editComment(root, slug, id, { body, status }, now());
    touchRepo(root);
    return { comment };
  });

  server.handle(deleteComment, async ({ workspaceId, slug, id }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    await store.deleteComment(root, slug, id);
    touchRepo(root);
    return {};
  });

  server.handle(markCommentsSent, async ({ workspaceId, slug, ids }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    await store.markSent(root, slug, ids, now());
    touchRepo(root);
    return {};
  });

  server.handle(moveElement, async ({ workspaceId, slug, artboardId, dcId, style, expected }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    const result = await store.moveElement(root, slug, artboardId, dcId, style, expected);
    touchRepo(root);
    return result;
  });

  server.handle(moveArtboard, async ({ workspaceId, slug, artboardId, position }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    await store.moveArtboard(root, slug, artboardId, position);
    touchRepo(root);
    return {};
  });

  server.handle(renameDesign, async ({ workspaceId, slug, title }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    const result = await store.renameDesign(root, slug, title);
    touchRepo(root);
    return result;
  });

  server.handle(deleteDesign, async ({ workspaceId, slug }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    const result = await store.trashDesign(root, slug, now());
    touchRepo(root);
    return result;
  });

  server.handle(exportDesign, async ({ workspaceId, slug }, { paseo }) => {
    const { fileName, zip } = await store.exportDesign(await workspaceRoot(paseo, workspaceId), slug);
    return { fileName, base64: zip.toString("base64") };
  });

  server.handle(importDesign, async ({ workspaceId, base64 }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    // The imported design belongs to this workspace's own folder in the repository.
    // A synthetic workspace id is already resolved to its folder; no workspace metadata is involved.
    if (!workspaceId.startsWith("pn:")) await store.initCanvas(root, { paseo, workspaceId });
    const result = await store.importDesign(root, Buffer.from(base64, "base64"));
    touchRepo(root);
    return result;
  });

  server.handle(editText, async ({ workspaceId, slug, artboardId, target, before, after, expected }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    const result = await store.editText(root, slug, artboardId, target, before, after, expected);
    touchRepo(root);
    return result;
  });

  server.handle(saveTweaks, async ({ workspaceId, slug, values }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    const result = await store.saveTweaks(root, slug, values);
    touchRepo(root);
    return result;
  });

  server.handle(listHome, async (_input, { paseo }) => {
    const workspaces = await listWorkspaces(paseo);
    const projects = await Promise.all(
      workspaces.map(async (workspace) => {
        const root = workspace.directory;
        const initialized = await store.isInitialized(root);
        // An older plugin's guide is rewritten once per workspace, whether a design is opened or not.
        if (initialized && !guided.has(root)) {
          guided.add(root);
          await store.refreshGuide(root).catch(() => {});
        }
        const [slugs, agents]: [string[], Record<string, string>] = initialized
          ? await Promise.all([store.listSlugs(root), store.readDesignAgents(root)])
          : [[], {}];
        const designs = await Promise.all(
          slugs.map(async (slug) => ({
            ...(await store.summarize(root, slug)),
            updatedAt: await store.designUpdatedAt(root, slug),
            agentId: agents[slug] ?? null,
          })),
        );
        return { workspaceId: workspace.id, directory: root, project: workspace.project, workspace: workspace.name, designs };
      }),
    );
    return { projects };
  });

  server.handle(getCover, async ({ workspaceId, slug }, { paseo }) => ({
    cover: await store.coverView(await workspaceRoot(paseo, workspaceId), slug),
  }));

  server.handle(usesCanvas, async ({ workspaceId }, { paseo }) => ({
    initialized: await store.isInitialized(await workspaceRoot(paseo, workspaceId)),
  }));

  server.handle(initCanvas, async ({ workspaceId }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    const design = await store.initCanvas(root, { paseo, workspaceId });
    touchRepo(root);
    return { created: design.created, directory: design.directory };
  });

  server.handle(publishDesign, async ({ workspaceId, slug, title }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    // The published snapshot must match what is committed, so the commit is made first.
    const key = designKeyFor(root);
    if (key) await sync.flush(key, "publish");
    return publishToHub(root, slug, title, () => paseo.config.get());
  });

  server.handle(designRepoStatus, async ({ workspaceId }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    return sync.status(designKeyFor(root) ?? undefined);
  });

  server.handle(designRepoSync, async ({ workspaceId }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    const key = designKeyFor(root);
    if (!key) throw new Error("This workspace does not use the design canvas yet");
    await sync.flush(key, "manual");
    return sync.status(key);
  });

  server.handle(handoffDesign, async ({ workspaceId, slug, reportUrl }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    const read = await store.readManifest(root, slug);
    const comments: Comment[] = await store
      .readComments(root, slug)
      .then((file) => file.comments)
      .catch(() => []);
    const directory = designDir(root, slug);
    const links = await Promise.all(
      (read.manifest?.artboards ?? []).filter((artboard) => artboardKind(artboard) === "html").map(async (artboard) => ({
        file: artboard.file,
        targets: linksOf(await readFile(path.join(directory, artboard.file), "utf8").catch(() => "")),
      })),
    );
    return {
      prompt: handoffPrompt({ slug, directory: designRoot(root), manifest: read.manifest, manifestError: read.error, links, comments, reportUrl }),
    };
  });
}
