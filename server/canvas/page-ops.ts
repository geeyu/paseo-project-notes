import { readFile } from "node:fs/promises";
import path from "node:path";
import pLimit from "p-limit";
import {
  artboardKind,
  type Artboard,
  MANIFEST_FILE,
  type Manifest,
  type MoveStyle,
  type TextTarget,
} from "../../shared/canvas/design";
import {
  prune,
  renderTweaksCss,
  type Tweak,
  TWEAKS_CSS,
  TWEAKS_FILE,
  type TweakValues,
  tweaksFileSchema,
} from "../../shared/canvas/tweaks";
import { externalLockFile, withPathLock } from "../path-lock";
import { htmlUsesCssVariable } from "./check";
import { findByDcId, replaceText, setInlineStyle } from "./html-patch";
import { designDir, resolveInside } from "./paths";
import {
  contentHash,
  formatZodError,
  isMissing,
  readManifest,
  renderArtboard,
  serialize,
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
  return serialize(path.join(dir, `#artboard:${artboardId}`), () =>
    withPathLock(externalLockFile(dir, `artboard-${artboardId}`, env), async () => {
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
    }),
  ).then(async (result) => {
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
  return serialize(path.join(dir, MANIFEST_FILE), () => withPathLock(externalLockFile(dir, "manifest", env), async () => {
    const read = await readManifest(root, slug, designKey, env);
    if (!read.manifest) throw new Error(read.error);
    if (!read.manifest.artboards.some((artboard) => artboard.id === artboardId)) throw new Error(`No artboard ${artboardId}`);
    const artboards = read.manifest.artboards.map((artboard) => {
      if (artboard.id !== artboardId) return artboard;
      const { x: _x, y: _y, ...rest } = artboard;
      return position ? { ...rest, x: Math.round(position.x), y: Math.round(position.y) } : rest;
    });
    await writeManifest(root, slug, { ...read.manifest, artboards }, designKey, env);
  }));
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
  return serialize(path.join(dir, MANIFEST_FILE), () => withPathLock(externalLockFile(dir, "manifest", env), async () => {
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
  })).then(async (result) => {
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
  return serialize(path.join(dir, MANIFEST_FILE), () => withPathLock(externalLockFile(dir, "manifest", env), async () => {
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
  }));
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
  return serialize(path.join(dir, MANIFEST_FILE), () => withPathLock(externalLockFile(dir, "manifest", env), async () => {
    const read = await readManifest(root, slug, designKey, env);
    if (!read.manifest) throw new Error(read.error);
    await writeManifest(root, slug, { ...read.manifest, title }, designKey, env);
    return { title };
  }));
}
