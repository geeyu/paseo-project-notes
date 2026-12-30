import { lstat, readFile, realpath, rm } from "node:fs/promises";
import path from "node:path";
import pLimit from "p-limit";
import {
  artboardKind,
  artboardSchema,
  effectiveDesignArchetype,
  MANIFEST_FILE,
  slugSchema,
  type Artboard,
  type ArtboardLayout,
  type Manifest,
  type MoveStyle,
  type TextTarget,
} from "../../shared/canvas/design";
import { escapeHtml } from "../../shared/html-utils";
import {
  prune,
  renderTweaksCss,
  type Tweak,
  TWEAKS_CSS,
  TWEAKS_FILE,
  type TweakValues,
  tweaksFileSchema,
} from "../../shared/canvas/tweaks";
import { clearJsonCache } from "../design-library/paths";
import { externalLockFile, withPathLock } from "../path-lock";
import { htmlUsesCssVariable } from "./check";
import { starterArtboardHtml } from "./guide";
import { findByDcId, replaceText, setInlineStyle } from "./html-patch";
import { designDir, resolveInside } from "./paths";
import {
  contentHash,
  formatZodError,
  isMissing,
  readManifest,
  renderArtboard,
  writeFileAtomic,
  writeManifest,
} from "./store-core";
import { enterRevisingIfApproved } from "./workflow-store";

/** Thrown when the page changed on disk since the canvas read it, e.g. because the agent edited it. */
export class ConflictError extends Error {}

/**
 * Rewrites one artboard's page, after earlier writes to it. The write is refused when the page no
 * longer matches what the canvas showed (`expected` is its `source` hash).
 */
export function patchPage(
  root: string,
  slug: string,
  artboardId: string,
  expected: string,
  patch: (text: string, artboard: Artboard) => string,
  designKey?: string,
  env?: Record<string, string | undefined>,
): Promise<{ source: string; version: string }> {
  const dir = designDir(root, slug, designKey, env);
  return withPathLock(externalLockFile(dir, `artboard-${artboardId}`, env), async () => {
    const read = await readManifest(root, slug, designKey, env);
    if (!read.manifest) throw new Error(read.error);
    const artboard = read.manifest.artboards.find((candidate) => candidate.id === artboardId);
    if (!artboard) throw new Error(`No artboard ${artboardId}`);
    if (artboardKind(artboard) !== "html") throw new Error(`${artboard.file} is an image, not an editable page`);
    const file = await resolveInside(dir, dir, artboard.file);
    const text = await readFile(file, "utf8");
    if (contentHash(text) !== expected) throw new ConflictError(`${artboard.file} changed on disk`);
    await writeFileAtomic(file, patch(text, artboard));
    const view = await renderArtboard(root, slug, artboard, designKey, env);
    return { source: view.source, version: view.version };
  }).then(async (result) => {
    await enterRevisingIfApproved(root, slug, designKey, env);
    return result;
  });
}

/** Writes a moved element's position into the inline style of the element with this data-dc-id. */
export function moveElement(
  root: string,
  slug: string,
  artboardId: string,
  dcId: string,
  style: MoveStyle,
  expected: string,
  designKey?: string,
  env?: Record<string, string | undefined>,
): Promise<{ source: string; version: string }> {
  return patchPage(root, slug, artboardId, expected, (text, artboard) => {
    const tags = findByDcId(text, dcId);
    if (tags.length === 0) throw new Error(`No element with data-dc-id="${dcId}" in ${artboard.file}`);
    if (tags.length > 1) throw new Error(`${tags.length} elements share data-dc-id="${dcId}" in ${artboard.file}`);
    const properties = Object.fromEntries(Object.entries(style).filter((entry): entry is [string, string] => entry[1] !== undefined));
    return setInlineStyle(text, tags[0]!, properties);
  }, designKey, env);
}

/** Replaces one text node's text in the page, if the source still has `before` there. */
export function editText(
  root: string,
  slug: string,
  artboardId: string,
  target: TextTarget,
  before: string,
  after: string,
  expected: string,
  designKey?: string,
  env?: Record<string, string | undefined>,
): Promise<{ source: string; version: string }> {
  return patchPage(root, slug, artboardId, expected, (text) => replaceText(text, target, before, after), designKey, env);
}

/** Pins an artboard where it was dragged, or with null returns it to the automatic layout. */
export function moveArtboard(
  root: string,
  slug: string,
  artboardId: string,
  position: { x: number; y: number } | null,
  designKey?: string,
  env?: Record<string, string | undefined>,
): Promise<void> {
  const dir = designDir(root, slug, designKey, env);
  return withPathLock(externalLockFile(dir, "manifest", env), async () => {
    const read = await readManifest(root, slug, designKey, env);
    if (!read.manifest) throw new Error(read.error);
    if (!read.manifest.artboards.some((artboard) => artboard.id === artboardId)) throw new Error(`No artboard ${artboardId}`);
    const artboards = read.manifest.artboards.map((artboard) => {
      if (artboard.id !== artboardId) return artboard;
      const { x: _x, y: _y, ...rest } = artboard;
      return position ? { ...rest, x: Math.round(position.x), y: Math.round(position.y) } : rest;
    });
    await writeManifest(root, slug, { ...read.manifest, artboards }, designKey, env);
  });
}

// ---- Tweaks ------------------------------------------------------------------------------

export async function readTweakValuesFromDir(dir: string, slug: string): Promise<TweakValues> {
  let text: string;
  try {
    text = await readFile(path.join(dir, TWEAKS_FILE), "utf8");
  } catch (error) {
    if (isMissing(error)) return {};
    throw error;
  }
  const parsed = tweaksFileSchema.safeParse(JSON.parse(text));
  if (!parsed.success) throw new Error(`${slug}/${TWEAKS_FILE}: ${formatZodError(parsed.error)}`);
  return parsed.data.values;
}

export async function readTweakValues(root: string, slug: string, designKey?: string, env?: Record<string, string | undefined>): Promise<TweakValues> {
  return readTweakValuesFromDir(designDir(root, slug, designKey, env), slug);
}

async function writeTweakFiles(
  root: string,
  slug: string,
  tweaks: readonly Tweak[],
  values: TweakValues,
  designKey?: string,
  env?: Record<string, string | undefined>,
): Promise<void> {
  const dir = designDir(root, slug, designKey, env);
  const pruned = prune(tweaks, values);
  await writeFileAtomic(path.join(dir, TWEAKS_FILE), `${JSON.stringify(tweaksFileSchema.parse({ version: 1, values: pruned }), null, 2)}\n`);
  await writeFileAtomic(path.join(dir, TWEAKS_CSS), renderTweaksCss(tweaks, pruned));
}

/**
 * Saves the tweak values and regenerates tweaks.css. Returns each artboard's new version, since a
 * page that links tweaks.css changes with it.
 */
export function saveTweaks(
  root: string,
  slug: string,
  values: TweakValues,
  designKey?: string,
  env?: Record<string, string | undefined>,
): Promise<{ values: TweakValues; versions: Record<string, string> }> {
  const dir = designDir(root, slug, designKey, env);
  return withPathLock(externalLockFile(dir, "manifest", env), async () => {
    const read = await readManifest(root, slug, designKey, env);
    if (!read.manifest) throw new Error(read.error);
    const manifest = read.manifest;
    const saved = prune(manifest.tweaks ?? [], values);
    await writeTweakFiles(root, slug, manifest.tweaks ?? [], saved, designKey, env);
    const artboardLimit = pLimit(8);
    const views = await Promise.all(
      manifest.artboards.map((artboard) => artboardLimit(() => renderArtboard(root, slug, artboard, designKey, env))),
    );
    return { values: saved, versions: Object.fromEntries(views.map((view) => [view.id, view.version])) };
  }).then(async (result) => {
    await enterRevisingIfApproved(root, slug, designKey, env);
    return result;
  });
}

/** Declares a design's tweaks, keeping the values that still fit. Returns the variables no page uses. */
export function setTweaks(
  root: string,
  slug: string,
  tweaks: Tweak[],
  designKey?: string,
  env?: Record<string, string | undefined>,
): Promise<{ unused: string[] }> {
  const dir = designDir(root, slug, designKey, env);
  return withPathLock(externalLockFile(dir, "manifest", env), async () => {
    const read = await readManifest(root, slug, designKey, env);
    if (!read.manifest) throw new Error(read.error);
    const { tweaks: _old, ...rest } = read.manifest;
    const manifest: Manifest = tweaks.length ? { ...rest, tweaks } : rest;
    await writeManifest(root, slug, manifest, designKey, env);
    await writeTweakFiles(
      root,
      slug,
      tweaks,
      await readTweakValues(root, slug, designKey, env).catch(() => ({})),
      designKey,
      env,
    );
    return { unused: await unusedVariables(root, slug, manifest, designKey, env) };
  });
}

/** Tweak variables that no artboard page (or a stylesheet it pulls in) refers to. */
export async function unusedVariables(
  root: string,
  slug: string,
  manifest: Manifest,
  designKey?: string,
  env?: Record<string, string | undefined>,
): Promise<string[]> {
  if (!manifest.tweaks?.length) return [];
  const artboardLimit = pLimit(8);
  const views = await Promise.all(
    manifest.artboards.map((artboard) => artboardLimit(() => renderArtboard(root, slug, artboard, designKey, env))),
  );
  return manifest.tweaks.map((tweak) => tweak.var).filter((name) => !views.some((view) => htmlUsesCssVariable(view.html ?? "", name)));
}

/** Changes the title the canvas and the agents see; the folder keeps its name. */
export function renameDesign(
  root: string,
  slug: string,
  title: string,
  designKey?: string,
  env?: Record<string, string | undefined>,
): Promise<{ title: string }> {
  const dir = designDir(root, slug, designKey, env);
  return withPathLock(externalLockFile(dir, "manifest", env), async () => {
    const read = await readManifest(root, slug, designKey, env);
    if (!read.manifest) throw new Error(read.error);
    await writeManifest(root, slug, { ...read.manifest, title }, designKey, env);
    clearJsonCache(path.join(dir, MANIFEST_FILE));
    return { title };
  });
}

function nextManualArtboardId(
  title: string,
  existingIds: ReadonlySet<string>,
  existingFiles: ReadonlySet<string>,
): { id: string; file: string } {
  const ascii = title
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  const stem = ascii && slugSchema.safeParse(ascii).success ? ascii : "board";
  let n = existingIds.size + 1;
  let id = !existingIds.has(stem) && !existingFiles.has(`${stem}.html`) ? stem : `${stem}-${n}`;
  while (existingIds.has(id) || existingFiles.has(`${id}.html`) || !slugSchema.safeParse(id).success) {
    n += 1;
    id = `${stem.slice(0, 50)}-${n}`;
  }
  return { id, file: `${id}.html` };
}

export interface AddManualArtboardInput {
  title: string;
  description?: string;
  layout?: ArtboardLayout;
  stageId?: string;
}

/**
 * Manually appends a new editable HTML artboard to an existing design without requiring an AI agent,
 * placing it at non-overlapping canvas coordinates beside existing artboards.
 */
export function addManualArtboard(
  root: string,
  slug: string,
  input: AddManualArtboardInput,
  designKey?: string,
  env?: Record<string, string | undefined>,
): Promise<{ artboard: Artboard }> {
  const dir = designDir(root, slug, designKey, env);
  return withPathLock(externalLockFile(dir, "manifest", env), async () => {
    const read = await readManifest(root, slug, designKey, env);
    if (!read.manifest) throw new Error(read.error);
    if (read.manifest.artboards.length >= 48) {
      throw new Error("Design already reached the maximum of 48 artboards");
    }
    const cleanTitle = input.title.trim().slice(0, 120);
    if (!cleanTitle) throw new Error("Artboard title is required");

    const existingIds = new Set(read.manifest.artboards.map(b => b.id));
    const existingFiles = new Set(read.manifest.artboards.map(b => b.file));
    const { id, file } = nextManualArtboardId(cleanTitle, existingIds, existingFiles);

    const archetype = effectiveDesignArchetype(read.manifest);
    const effectiveLayout: ArtboardLayout = input.layout ?? (archetype === "diagram" ? "diagram" : "flow");
    const width = effectiveLayout === "fixed" ? 390 : effectiveLayout === "diagram" ? 1200 : 1440;
    const height = effectiveLayout === "fixed" ? 844 : undefined;

    const GAP = 80;
    const positioned = read.manifest.artboards.filter(b => typeof b.x === "number" && typeof b.y === "number");
    let nextX = 0;
    let nextY = 0;
    if (positioned.length > 0) {
      nextY = Math.round(positioned[0]!.y!);
      const maxRight = Math.max(...positioned.map(b => b.x! + b.width));
      nextX = Math.round(maxRight + GAP);
    } else if (read.manifest.artboards.length > 0) {
      let cursor = 0;
      for (const board of read.manifest.artboards) {
        cursor += board.width + GAP;
      }
      nextX = Math.round(cursor);
      nextY = 0;
    }

    const validStageId = input.stageId && (!read.manifest.stages || read.manifest.stages.some(s => s.id === input.stageId))
      ? input.stageId
      : undefined;

    const artboard = artboardSchema.parse({
      id,
      title: cleanTitle,
      file,
      width,
      ...(height !== undefined ? { height } : {}),
      layout: effectiveLayout,
      ...(validStageId ? { stageId: validStageId } : {}),
      ...(input.description?.trim() ? { note: input.description.trim().slice(0, 4000) } : {}),
      x: nextX,
      y: nextY,
    });

    let html = starterArtboardHtml({
      title: read.manifest.title,
      artboardTitle: cleanTitle,
      archetype,
    });
    if (input.description?.trim()) {
      const safeDesc = escapeHtml(input.description.trim());
      html = html.replace(
        /<p>请替换为[^<]*<\/p>/,
        () => `<p data-dc-id="board-description">${safeDesc}</p>`,
      );
    }

    await writeFileAtomic(path.join(dir, file), html);
    const artboards = [...read.manifest.artboards, artboard];
    await writeManifest(root, slug, { ...read.manifest, artboards }, designKey, env);
    clearJsonCache(path.join(dir, MANIFEST_FILE));
    return { artboard };
  }).then(async (result) => {
    await enterRevisingIfApproved(root, slug, designKey, env);
    return result;
  });
}

export interface UpdateManualArtboardInput {
  artboardId: string;
  title?: string;
  width?: number;
  group?: string;
}

function replaceHeadTitle(rawHtml: string, nextTitle: string): string {
  const safeTitle = escapeHtml(nextTitle);
  return rawHtml.replace(/<head\b[^>]*>[\s\S]*?<\/head>/i, (headBlock) =>
    headBlock.replace(/<title\b[^>]*>[\s\S]*?<\/title>/i, () => `<title>${safeTitle}</title>`),
  );
}

/**
 * Updates an existing artboard's metadata (`title`, `width`, `group`) in `design.json`
 * and syncs `<head><title>` inside its HTML file when renamed.
 */
export function updateManualArtboard(
  root: string,
  slug: string,
  input: UpdateManualArtboardInput,
  designKey?: string,
  env?: Record<string, string | undefined>,
): Promise<{ artboard: Artboard }> {
  const dir = designDir(root, slug, designKey, env);
  return withPathLock(externalLockFile(dir, "manifest", env), async () => {
    const read = await readManifest(root, slug, designKey, env);
    if (!read.manifest) throw new Error(read.error);
    const index = read.manifest.artboards.findIndex((candidate) => candidate.id === input.artboardId);
    if (index < 0) throw new Error(`No artboard ${input.artboardId}`);

    const current = read.manifest.artboards[index]!;
    return withPathLock(externalLockFile(dir, `artboard-${current.id}`, env), async () => {
      const nextTitle = input.title !== undefined ? input.title.trim().slice(0, 120) : current.title;
      if (!nextTitle) throw new Error("Artboard title is required");
      const nextWidth = input.width !== undefined ? Math.round(input.width) : current.width;
      const nextGroup = input.group !== undefined ? input.group.trim().slice(0, 80) : current.group;

      const updated = artboardSchema.parse({
        ...current,
        title: nextTitle,
        width: nextWidth,
        ...(nextGroup ? { group: nextGroup } : {}),
      });

      let pendingHtmlWrite: { file: string; rawHtml: string; nextHtml: string } | null = null;
      if (input.title !== undefined && artboardKind(updated) === "html") {
        const htmlFile = await resolveInside(dir, dir, updated.file);
        try {
          const rawHtml = await readFile(htmlFile, "utf8");
          const nextHtml = replaceHeadTitle(rawHtml, updated.title);
          if (nextHtml !== rawHtml) {
            pendingHtmlWrite = { file: htmlFile, rawHtml, nextHtml };
          }
        } catch (error) {
          if (!isMissing(error)) throw error;
        }
      }

      if (pendingHtmlWrite) {
        await writeFileAtomic(pendingHtmlWrite.file, pendingHtmlWrite.nextHtml);
      }
      try {
        const artboards = [...read.manifest!.artboards];
        artboards[index] = updated;
        await writeManifest(root, slug, { ...read.manifest!, artboards }, designKey, env);
        clearJsonCache(path.join(dir, MANIFEST_FILE));
      } catch (error) {
        if (pendingHtmlWrite) {
          await writeFileAtomic(pendingHtmlWrite.file, pendingHtmlWrite.rawHtml).catch(() => undefined);
        }
        throw error;
      }

      return { artboard: updated };
    });
  }).then(async (result) => {
    await enterRevisingIfApproved(root, slug, designKey, env);
    return result;
  });
}

/**
 * Removes an artboard from `design.json` (cleaning up dangling `pairWith`, `connections`, and `storyOrder`
 * references) and safely deletes its exclusive sibling HTML file inside the design folder.
 * Refuses to delete the last remaining artboard (`CANNOT_DELETE_LAST_ARTBOARD`).
 */
export function deleteManualArtboard(
  root: string,
  slug: string,
  artboardId: string,
  designKey?: string,
  env?: Record<string, string | undefined>,
): Promise<{ removedId: string; remainingCount: number }> {
  const dir = designDir(root, slug, designKey, env);
  return withPathLock(externalLockFile(dir, "manifest", env), async () => {
    const read = await readManifest(root, slug, designKey, env);
    if (!read.manifest) throw new Error(read.error);
    const target = read.manifest.artboards.find((candidate) => candidate.id === artboardId);
    if (!target) throw new Error(`No artboard ${artboardId}`);
    if (read.manifest.artboards.length <= 1) {
      const err = new Error("CANNOT_DELETE_LAST_ARTBOARD: Cannot delete the last remaining artboard in a design") as Error & {
        code: string;
      };
      err.code = "CANNOT_DELETE_LAST_ARTBOARD";
      throw err;
    }

    return withPathLock(externalLockFile(dir, `artboard-${target.id}`, env), async () => {
      const remainingArtboards = read.manifest!.artboards
        .filter((candidate) => candidate.id !== artboardId)
        .map((candidate) => {
          if (candidate.pairWith !== artboardId) return candidate;
          const { pairWith: _removed, ...rest } = candidate;
          return rest;
        });

      const nextManifest: Manifest = { ...read.manifest!, artboards: remainingArtboards };
      if (read.manifest!.connections) {
        const filteredConnections = read.manifest!.connections.filter(
          (conn) => conn.from !== artboardId && conn.to !== artboardId,
        );
        if (filteredConnections.length > 0) nextManifest.connections = filteredConnections;
        else delete nextManifest.connections;
      }
      if (read.manifest!.storyOrder) {
        const filteredStory = read.manifest!.storyOrder.filter((id) => id !== artboardId);
        if (filteredStory.length > 0) nextManifest.storyOrder = filteredStory;
        else delete nextManifest.storyOrder;
      }

      await writeManifest(root, slug, nextManifest, designKey, env);
      clearJsonCache(path.join(dir, MANIFEST_FILE));

      const targetFileLower = target.file.toLowerCase();
      if (
        artboardKind(target) === "html"
        && !target.file.includes("/")
        && !target.file.includes("\\")
        && !target.file.includes("..")
        && /\.html$/i.test(target.file)
        && !remainingArtboards.some((candidate) => candidate.file.toLowerCase() === targetFileLower)
      ) {
        const candidate = path.join(dir, target.file);
        const info = await lstat(candidate).catch(() => null);
        if (info && !info.isSymbolicLink() && info.isFile()) {
          const [realDir, realFile] = await Promise.all([
            realpath(dir).catch(() => null),
            realpath(candidate).catch(() => null),
          ]);
          if (realDir && realFile && path.dirname(realFile) === realDir) {
            await rm(realFile, { force: true }).catch(() => undefined);
          }
        }
      }

      return { removedId: target.id, remainingCount: remainingArtboards.length };
    });
  }).then(async (result) => {
    await enterRevisingIfApproved(root, slug, designKey, env);
    return result;
  });
}
