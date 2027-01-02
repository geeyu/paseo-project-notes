import { lstat, readFile, realpath, rm } from "node:fs/promises";
import path from "node:path";
import pLimit from "p-limit";
import { parse, type DefaultTreeAdapterTypes } from "parse5";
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
import { clearJsonCache, fingerprintCache } from "../design-library/paths";
import { htmlUsesCssVariable } from "./check";
import { starterArtboardHtml } from "./guide";
import { findByDcId, replaceText, setInlineStyle } from "./html-patch";
import { designDir, resolveInside } from "./paths";
import {
  contentHash,
  formatZodError,
  isMissing,
  readManifest,
  readManifestFromDir,
  renderArtboard,
  writeFileAtomic,
  writeManifest,
} from "./store-core";
import { enterRevisingIfApprovedUnlocked, withDesignDirLock } from "./workflow-store";

/** Thrown when the page changed on disk since the canvas read it, e.g. because the agent edited it. */
export class ConflictError extends Error {}

const BLOCKS_DISALLOWED_TAGS = new Set([
  "svg",
  "script",
  "canvas",
  "table",
  "iframe",
  "video",
  "audio",
  "form",
  "input",
  "select",
  "textarea",
  "img",
  "object",
  "embed",
]);

const BLOCKS_COMPLEX_LAYOUT_TAGS = new Set([
  "nav",
  "aside",
  "dialog",
  "details",
  "fieldset",
]);

const STARTER_MAIN_DC_IDS = new Set(["board-root", "spec-root", "screen-root"]);

function walkParsedElements(
  root: DefaultTreeAdapterTypes.Node,
  visit: (element: DefaultTreeAdapterTypes.Element) => boolean | void,
): void {
  const stack: DefaultTreeAdapterTypes.Node[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if ("tagName" in node && "attrs" in node) {
      if (visit(node) === false) return;
      if (node.nodeName === "template" && "content" in node && node.content) {
        stack.push(node.content as DefaultTreeAdapterTypes.Node);
      }
    }
    if ("childNodes" in node && Array.isArray(node.childNodes)) {
      for (let i = node.childNodes.length - 1; i >= 0; i -= 1) {
        stack.push(node.childNodes[i]!);
      }
    }
  }
}

function getElementAttr(element: DefaultTreeAdapterTypes.Element, name: string): string | null {
  const lower = name.toLowerCase();
  const found = element.attrs.find((attr) => attr.name.toLowerCase() === lower);
  return found ? found.value : null;
}

/**
 * Returns true when `rawHtml` is safe to edit losslessly in structured `blocks` mode:
 * either explicitly tagged `data-dc-template="blocks-v1"`, or a simple starter skeleton
 * without `<svg>`/`<script>`/`<canvas>`/`<table>`/form/media elements. Complex AI-authored
 * artboards return `false` so blocks mode never silently destroys custom layouts or visuals.
 */
export function isBlocksTemplateHtml(rawHtml: string): boolean {
  if (!rawHtml.trim()) return true;
  const doc = parse(rawHtml);
  let hasDisallowedTag = false;
  let hasComplexLayoutTag = false;
  let hasBlocksTemplateAttr = false;
  let hasStarterMarker = false;
  let hasStarterMainRoot = false;
  let hasBoardDescription = false;

  walkParsedElements(doc, (element) => {
    const tag = element.tagName.toLowerCase();
    if (BLOCKS_DISALLOWED_TAGS.has(tag)) {
      hasDisallowedTag = true;
      return false;
    }
    if (BLOCKS_COMPLEX_LAYOUT_TAGS.has(tag)) {
      hasComplexLayoutTag = true;
    }
    if (getElementAttr(element, "data-dc-template") === "blocks-v1") {
      hasBlocksTemplateAttr = true;
    }
    if (getElementAttr(element, "data-dc-starter") === "true") {
      hasStarterMarker = true;
    }
    const dcId = getElementAttr(element, "data-dc-id");
    if (tag === "main" && dcId && STARTER_MAIN_DC_IDS.has(dcId)) {
      hasStarterMainRoot = true;
    }
    if (dcId === "board-description") {
      hasBoardDescription = true;
    }
  });

  if (hasDisallowedTag) return false;
  if (hasBlocksTemplateAttr) return true;
  if (hasStarterMarker) return true;
  if (hasStarterMainRoot && hasBoardDescription && !hasComplexLayoutTag) return true;
  return false;
}

function hasInlinedHtmlArtifacts(rawHtml: string): boolean {
  const doc = parse(rawHtml);
  let found = false;
  walkParsedElements(doc, (element) => {
    for (const attr of element.attrs) {
      const lower = attr.name.toLowerCase();
      if (lower === "data-dc-href" || lower === "data-dc-src") {
        found = true;
        return false;
      }
    }
  });
  return found;
}

export interface ArtboardSourceResult {
  rawHtml: string;
  source: string;
  isBlocksTemplate: boolean;
}

/**
 * Reads an HTML artboard's raw disk file directly via `resolveInside` (never running `inlineHtml()`),
 * returning the verbatim disk HTML, its `source` hash for optimistic concurrency, and whether it is
 * safe for lossless structured `blocks` editing.
 */
export async function getArtboardSource(
  dir: string,
  artboardId: string,
): Promise<ArtboardSourceResult> {
  const resolvedDir = path.resolve(dir);
  const read = await readManifestFromDir(resolvedDir, path.basename(resolvedDir));
  if (!read.manifest) throw new Error(read.error);
  const artboard = read.manifest.artboards.find((candidate) => candidate.id === artboardId);
  if (!artboard) throw new Error(`No artboard ${artboardId}`);
  if (artboardKind(artboard) !== "html") {
    throw new Error(`${artboard.file} is an image, not an editable page`);
  }
  const file = await resolveInside(resolvedDir, resolvedDir, artboard.file);
  const rawHtml = await readFile(file, "utf8");
  return {
    rawHtml,
    source: contentHash(rawHtml),
    isBlocksTemplate: isBlocksTemplateHtml(rawHtml),
  };
}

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
): Promise<{ source: string; version: string; workflowChanged: boolean }> {
  const dir = designDir(root, slug, designKey, env);
  return withDesignDirLock(dir, async () => {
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
    const workflowChanged = await enterRevisingIfApprovedUnlocked(dir, slug).catch(() => false);
    return { source: view.source, version: view.version, workflowChanged };
  }, env);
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
): Promise<{ source: string; version: string; workflowChanged: boolean }> {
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
): Promise<{ source: string; version: string; workflowChanged: boolean }> {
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
  return withDesignDirLock(dir, async () => {
    const read = await readManifest(root, slug, designKey, env);
    if (!read.manifest) throw new Error(read.error);
    if (!read.manifest.artboards.some((artboard) => artboard.id === artboardId)) throw new Error(`No artboard ${artboardId}`);
    const artboards = read.manifest.artboards.map((artboard) => {
      if (artboard.id !== artboardId) return artboard;
      const { x: _x, y: _y, ...rest } = artboard;
      return position ? { ...rest, x: Math.round(position.x), y: Math.round(position.y) } : rest;
    });
    await writeManifest(root, slug, { ...read.manifest, artboards }, designKey, env);
  }, env);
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
): Promise<{ values: TweakValues; versions: Record<string, string>; workflowChanged: boolean }> {
  const dir = designDir(root, slug, designKey, env);
  return withDesignDirLock(dir, async () => {
    const read = await readManifest(root, slug, designKey, env);
    if (!read.manifest) throw new Error(read.error);
    const manifest = read.manifest;
    const saved = prune(manifest.tweaks ?? [], values);
    await writeTweakFiles(root, slug, manifest.tweaks ?? [], saved, designKey, env);
    const artboardLimit = pLimit(8);
    const views = await Promise.all(
      manifest.artboards.map((artboard) => artboardLimit(() => renderArtboard(root, slug, artboard, designKey, env))),
    );
    const workflowChanged = await enterRevisingIfApprovedUnlocked(dir, slug).catch(() => false);
    return { values: saved, versions: Object.fromEntries(views.map((view) => [view.id, view.version])), workflowChanged };
  }, env);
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
  return withDesignDirLock(dir, async () => {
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
  }, env);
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
  return withDesignDirLock(dir, async () => {
    const read = await readManifest(root, slug, designKey, env);
    if (!read.manifest) throw new Error(read.error);
    await writeManifest(root, slug, { ...read.manifest, title }, designKey, env);
    clearJsonCache(path.join(dir, MANIFEST_FILE));
    return { title };
  }, env);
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
  return withDesignDirLock(dir, async () => {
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

    const html = starterArtboardHtml({
      title: read.manifest.title,
      artboardTitle: cleanTitle,
      archetype,
      ...(input.description?.trim() ? { description: input.description.trim() } : {}),
    });

    await writeFileAtomic(path.join(dir, file), html);
    const artboards = [...read.manifest.artboards, artboard];
    await writeManifest(root, slug, { ...read.manifest, artboards }, designKey, env);
    clearJsonCache(path.join(dir, MANIFEST_FILE));
    await enterRevisingIfApprovedUnlocked(dir, slug).catch(() => undefined);
    return { artboard };
  }, env);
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
  return withDesignDirLock(dir, async () => {
    const read = await readManifest(root, slug, designKey, env);
    if (!read.manifest) throw new Error(read.error);
    const index = read.manifest.artboards.findIndex((candidate) => candidate.id === input.artboardId);
    if (index < 0) throw new Error(`No artboard ${input.artboardId}`);

    const current = read.manifest.artboards[index]!;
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
      const artboards = [...read.manifest.artboards];
      artboards[index] = updated;
      await writeManifest(root, slug, { ...read.manifest, artboards }, designKey, env);
      clearJsonCache(path.join(dir, MANIFEST_FILE));
    } catch (error) {
      if (pendingHtmlWrite) {
        await writeFileAtomic(pendingHtmlWrite.file, pendingHtmlWrite.rawHtml).catch(() => undefined);
      }
      throw error;
    }

    await enterRevisingIfApprovedUnlocked(dir, slug).catch(() => undefined);
    return { artboard: updated };
  }, env);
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
  return withDesignDirLock(dir, async () => {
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

    const remainingArtboards = read.manifest.artboards
      .filter((candidate) => candidate.id !== artboardId)
      .map((candidate) => {
        if (candidate.pairWith !== artboardId) return candidate;
        const { pairWith: _removed, ...rest } = candidate;
        return rest;
      });

    const nextManifest: Manifest = { ...read.manifest, artboards: remainingArtboards };
    if (read.manifest.connections) {
      const filteredConnections = read.manifest.connections.filter(
        (conn) => conn.from !== artboardId && conn.to !== artboardId,
      );
      if (filteredConnections.length > 0) nextManifest.connections = filteredConnections;
      else delete nextManifest.connections;
    }
    if (read.manifest.storyOrder) {
      const filteredStory = read.manifest.storyOrder.filter((id) => id !== artboardId);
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

    await enterRevisingIfApprovedUnlocked(dir, slug).catch(() => undefined);
    return { removedId: target.id, remainingCount: remainingArtboards.length };
  }, env);
}

export interface SaveArtboardContentBlock {
  heading: string;
  body: string;
}

export interface SaveArtboardContentInput {
  artboardId: string;
  mode: "blocks" | "html";
  title?: string;
  subtitle?: string;
  blocks?: readonly SaveArtboardContentBlock[];
  html?: string;
  expectedSource?: string;
  allowDestructiveOverwrite?: boolean;
}

const ARTBOARD_BASE_CSS = `  * { box-sizing: border-box; }
  html, body { max-width: 100%; overflow-x: hidden; }
  body {
    margin: 0;
    min-height: 100vh;
    background-color: var(--color-bg-canvas, #f2f4f7);
    color: var(--color-text-primary, #111827);
    font: 15px/1.65 system-ui, -apple-system, sans-serif;
    padding: var(--space-6, 24px);
    overflow-wrap: anywhere;
  }
  main { max-width: 880px; margin: 0 auto; display: grid; gap: var(--space-5, 20px); }
  .card {
    background-color: var(--color-bg-surface, #ffffff);
    border: var(--border-width-default, 1px) solid var(--color-border-subtle, #d8dee6);
    border-radius: var(--radius-lg, 14px);
    padding: var(--space-6, 24px);
  }
  .blocks-list { display: grid; gap: var(--space-4, 16px); }
  h1 { margin: 0 0 var(--space-3, 12px); font-size: 24px; line-height: 1.3; color: var(--color-text-primary, #111827); }
  h2 { margin: 0 0 var(--space-3, 12px); font-size: 18px; line-height: 1.35; color: var(--color-text-primary, #111827); }
  p { margin: 0 0 var(--space-3, 12px); color: var(--color-text-secondary, #4b5563); }
  p:last-child { margin-bottom: 0; }
  .board-subtitle:empty { display: none; }
  a { color: var(--color-accent-primary, #1d4ed8); }
  button:focus-visible, a:focus-visible, [tabindex]:focus-visible {
    outline: 2px solid var(--color-accent-primary, #1d4ed8);
    outline-offset: 2px;
  }
  @media (max-width: 820px) {
    body { padding: var(--space-4, 16px); }
    main { gap: var(--space-4, 16px); }
    .card { padding: var(--space-4, 16px); }
    h1 { font-size: 21px; }
    h2 { font-size: 17px; }
  }
  @media (prefers-reduced-motion: reduce) {
    *, *::before, *::after { animation-duration: 0.01ms !important; transition-duration: 0.01ms !important; }
  }`;

function renderEscapedParagraphs(raw: string): string {
  const normalized = raw.replace(/\r\n/g, "\n").trim();
  if (!normalized) return "";
  return normalized
    .split(/\n{2,}/)
    .map((paragraph) => `<p>${escapeHtml(paragraph.trim()).replace(/\n/g, "<br>")}</p>`)
    .join("\n      ");
}

function renderBlocksArtboardHtml(options: {
  title: string;
  subtitle?: string;
  blocks: readonly SaveArtboardContentBlock[];
}): string {
  const safeTitle = escapeHtml(options.title);
  const safeSubtitle = options.subtitle?.trim()
    ? escapeHtml(options.subtitle.trim()).replace(/\r?\n/g, "<br>")
    : "";

  const renderedBlocks = options.blocks
    .map((block, index) => {
      const id = `block-${index + 1}`;
      const heading = block.heading.trim();
      const bodyHtml = renderEscapedParagraphs(block.body);
      const parts: string[] = [];
      if (heading) {
        parts.push(`      <h2 data-dc-id="${id}-heading">${escapeHtml(heading)}</h2>`);
      }
      if (bodyHtml) {
        parts.push(`      <div class="block-body" data-dc-id="${id}-body">\n      ${bodyHtml}\n      </div>`);
      }
      return `    <section class="card block-card" data-dc-id="${id}">\n${parts.join("\n")}\n    </section>`;
    })
    .join("\n");

  const blocksSection = renderedBlocks
    ? `\n    <div class="blocks-list" data-dc-id="board-blocks">\n${renderedBlocks}\n    </div>`
    : "";

  return `<!doctype html>
<html lang="zh-CN" data-dc-template="blocks-v1">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${safeTitle}</title>
<link rel="stylesheet" href="tokens.css">
<style>
${ARTBOARD_BASE_CSS}
</style>
<link rel="stylesheet" href="${TWEAKS_CSS}">
</head>
<body>
  <main data-dc-id="board-root">
    <header class="card board-header" data-dc-id="board-header">
      <h1 data-dc-id="board-title">${safeTitle}</h1>
      <p class="board-subtitle" data-dc-id="board-description">${safeSubtitle}</p>
    </header>${blocksSection}
  </main>
</body>
</html>
`;
}

function wrapHtmlFragmentDocument(title: string, fragment: string): string {
  const safeTitle = escapeHtml(title);
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${safeTitle}</title>
<link rel="stylesheet" href="tokens.css">
<style>
${ARTBOARD_BASE_CSS}
</style>
<link rel="stylesheet" href="${TWEAKS_CSS}">
</head>
<body>
  <main data-dc-id="board-root">
${fragment.trim()}
  </main>
</body>
</html>
`;
}

/**
 * Manually saves an HTML artboard's content in either structured `blocks` mode or raw `html` mode,
 * optionally syncing `artboard.title` in `design.json` and invalidating caches.
 * Deliberately preserves the design's workflow state (never silently downgrading `approved` to `revising`);
 * unsaved edits are surfaced via `isDirty` until saved as a new version node.
 */
export function saveArtboardContent(
  root: string,
  slug: string,
  input: SaveArtboardContentInput,
  designKey?: string,
  env?: Record<string, string | undefined>,
): Promise<{ artboard: Artboard; html: string; source: string }> {
  const dir = designDir(root, slug, designKey, env);
  return withDesignDirLock(dir, async () => {
    const read = await readManifest(root, slug, designKey, env);
    if (!read.manifest) throw new Error(read.error);
    const index = read.manifest.artboards.findIndex((candidate) => candidate.id === input.artboardId);
    if (index < 0) throw new Error(`No artboard ${input.artboardId}`);

    const current = read.manifest.artboards[index]!;
    if (artboardKind(current) !== "html") {
      throw new Error(`${current.file} is an image, not an editable page`);
    }

    const htmlFile = await resolveInside(dir, dir, current.file);
    const rawTitle = input.title !== undefined ? input.title.trim() : undefined;
    if (input.title !== undefined && !rawTitle) {
      throw new Error("Artboard title is required");
    }
    const nextManifestTitle = rawTitle !== undefined ? rawTitle.slice(0, 120) : current.title;
    const updated = artboardSchema.parse({
      ...current,
      title: nextManifestTitle,
    });

    if (input.mode === "html") {
      const rawHtml = input.html ?? "";
      if (!rawHtml.trim()) {
        throw new Error("HTML content must not be empty");
      }
      if (hasInlinedHtmlArtifacts(rawHtml)) {
        const err = new Error(
          "INLINED_HTML_REJECTED: Refusing to save inlined preview HTML containing data-dc-href/data-dc-src artifacts; fetch raw source via getArtboardSource first",
        ) as Error & { code: string };
        err.code = "INLINED_HTML_REJECTED";
        throw err;
      }
    }

    const prevHtml = await readFile(htmlFile, "utf8").catch((error) => {
      if (isMissing(error)) return null;
      throw error;
    });

    if (input.expectedSource !== undefined) {
      const actualSource = prevHtml !== null ? contentHash(prevHtml) : null;
      if (actualSource !== input.expectedSource) {
        throw new ConflictError(`${current.file} changed on disk`);
      }
    }

    if (
      input.mode === "blocks"
      && prevHtml !== null
      && !isBlocksTemplateHtml(prevHtml)
      && input.allowDestructiveOverwrite !== true
    ) {
      const err = new Error(
        "DESTRUCTIVE_BLOCKS_OVERWRITE: Target artboard is not a blocks template; pass allowDestructiveOverwrite=true to overwrite it in blocks mode",
      ) as Error & { code: string };
      err.code = "DESTRUCTIVE_BLOCKS_OVERWRITE";
      throw err;
    }

    let nextHtml: string;
    if (input.mode === "blocks") {
      nextHtml = renderBlocksArtboardHtml({
        title: rawTitle ?? current.title,
        ...(input.subtitle !== undefined ? { subtitle: input.subtitle } : {}),
        blocks: input.blocks ?? [],
      });
    } else {
      const rawHtml = input.html ?? "";
      const strippedLeading = rawHtml.replace(/^(?:\s|<!--[\s\S]*?-->)+/, "");
      nextHtml = /^(?:<!doctype\s+html\b[^>]*>(?:\s|<!--[\s\S]*?-->)*)?<html[\s>]/i.test(strippedLeading)
        ? rawHtml
        : wrapHtmlFragmentDocument(rawTitle ?? current.title, rawHtml);
    }

    await writeFileAtomic(htmlFile, nextHtml);
    if (updated.title !== current.title) {
      try {
        const artboards = [...read.manifest.artboards];
        artboards[index] = updated;
        await writeManifest(root, slug, { ...read.manifest, artboards }, designKey, env);
        clearJsonCache(path.join(dir, MANIFEST_FILE));
      } catch (error) {
        if (prevHtml !== null) {
          await writeFileAtomic(htmlFile, prevHtml).catch(() => undefined);
        }
        throw error;
      }
    }
    fingerprintCache.delete(path.resolve(dir));
    return { artboard: updated, html: nextHtml, source: contentHash(nextHtml) };
  }, env);
}
