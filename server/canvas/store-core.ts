import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { LRUCache } from "lru-cache";
import pLimit from "p-limit";
import {
  artboardKind,
  CANVAS_FILE,
  MANIFEST_FILE,
  type Artboard,
  type Manifest,
  manifestSchema,
  README_FILE,
  REVISIONS_DIR,
  VERSIONS_DIR,
} from "../../shared/canvas/design";
import type { ArtboardView } from "../../shared/canvas/rpc";
import { atomicWriteFile } from "../atomic-io";
import { loadColdExport, type ColdLoaderOptions } from "../cold-loader";
import { designGuide, GUIDE_START, LEGACY_GUIDE_START } from "./guide";
import type { InlineAssetMemo } from "./inline";
import { designDir, designRoot, resolveInside } from "./paths";
import { ensureDesign, type EnsureDesignOptions } from "./repo";

/** A design folder holds a few dozen files; this bounds a runaway one. */
export const MAX_VERSIONED_FILES = 2000;

/** Maximum image artboard size buffered and base64-encoded for canvas rendering (16 MiB). */
export const MAX_ARTBOARD_IMAGE_BYTES = 16 * 1024 * 1024;

export function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

export function formatZodError(error: { issues: ReadonlyArray<{ path: PropertyKey[]; message: string }> }): string {
  return error.issues
    .map((issue) => (issue.path.length ? `${issue.path.map(String).join(".")}: ${issue.message}` : issue.message))
    .join("; ");
}

/** Writes through a temporary file, so a reader never sees half a file; cleans up the temp file on failure. */
export function writeFileAtomic(file: string, text: string): Promise<void> {
  return atomicWriteFile(file, text, { ensureDir: false });
}

export async function isInitialized(root: string, designKey?: string, env?: Record<string, string | undefined>): Promise<boolean> {
  try {
    return (await stat(path.join(designRoot(root, designKey, env), CANVAS_FILE))).isFile();
  } catch {
    return false;
  }
}

/**
 * Points the workspace at its folder in the design repository and writes the agents' guide and the
 * canvas.json marker there when missing. Returns where the designs now live.
 */
export async function initCanvas(
  root: string,
  options: EnsureDesignOptions = {},
): Promise<{ created: boolean; directory: string; designKey: string; migrated: boolean }> {
  const design = await ensureDesign(root, options);
  await refreshGuide(root, design.designKey, options.env);
  return design;
}

/** Writes design/README.md when it is missing or an older auto-generated version of the guide; a README of the user's stays. */
export async function refreshGuide(root: string, designKey?: string, env?: Record<string, string | undefined>): Promise<void> {
  const readme = path.join(designRoot(root, designKey, env), README_FILE);
  let current: string | null = null;
  try {
    current = await readFile(readme, "utf8");
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  const guide = designGuide();
  const isManagedGuide = current === null || current.startsWith(GUIDE_START) || current.startsWith(LEGACY_GUIDE_START);
  if (current === guide || !isManagedGuide) return;
  await writeFileAtomic(readme, guide);
}

export type ManifestRead = { manifest: Manifest; error: null } | { manifest: null; error: string };

export async function readManifestFromDir(dir: string, slug: string): Promise<ManifestRead> {
  const file = path.join(dir, MANIFEST_FILE);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    return { manifest: null, error: isMissing(error) ? `${slug}/${MANIFEST_FILE} is missing` : describe(error) };
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    return { manifest: null, error: `${slug}/${MANIFEST_FILE} is not valid JSON: ${describe(error)}` };
  }
  const parsed = manifestSchema.safeParse(json);
  if (!parsed.success) return { manifest: null, error: `${slug}/${MANIFEST_FILE}: ${formatZodError(parsed.error)}` };
  return { manifest: parsed.data, error: null };
}

export function readManifest(root: string, slug: string, designKey?: string, env?: Record<string, string | undefined>): Promise<ManifestRead> {
  return readManifestFromDir(designDir(root, slug, designKey, env), slug);
}

export async function writeManifest(
  root: string,
  slug: string,
  manifest: Manifest,
  designKey?: string,
  env?: Record<string, string | undefined>,
): Promise<void> {
  const checked = manifestSchema.parse(manifest);
  await writeFileAtomic(path.join(designDir(root, slug, designKey, env), MANIFEST_FILE), `${JSON.stringify(checked, null, 2)}\n`);
}

export async function ensureDesignExists(dir: string, slug: string): Promise<void> {
  try {
    await stat(path.join(dir, MANIFEST_FILE));
  } catch (error) {
    throw isMissing(error) ? new Error(`No design ${slug}`) : error;
  }
}

export async function statKey(file: string): Promise<string> {
  try {
    const info = await stat(file, { bigint: true });
    return `${file}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
  } catch {
    return `${file}:missing`;
  }
}

export function hash(parts: readonly string[]): string {
  return createHash("sha1").update(parts.join("\n")).digest("hex").slice(0, 16);
}

export function contentHash(text: string): string {
  return createHash("sha1").update(text).digest("hex").slice(0, 16);
}

export async function walk(dir: string, out: string[]): Promise<void> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (out.length >= MAX_VERSIONED_FILES) return;
    if (entry.name === "baselines" || entry.name === REVISIONS_DIR || entry.name === VERSIONS_DIR) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await walk(full, out);
    else if (entry.isFile()) out.push(full);
  }
}

function imageMimeFromBytes(bytes: Buffer): string {
  if (bytes.length >= 8 && bytes.readUInt32BE(0) === 0x89504e47) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  return "image/webp";
}

const ARTBOARD_RENDER_CACHE_MAX_BYTES = 32 * 1024 * 1024;

type CachedArtboardRender =
  | {
      kind: "html";
      html: string;
      source: string;
      depFiles: string[];
      version: string;
      bytes: number;
    }
  | {
      kind: "image";
      image: string;
      source: string;
      statKey: string;
      version: string;
      bytes: number;
    };

/** Byte-bounded LRU cache for rendered artboards (inlined HTML & base64 image data URIs), validated by dependency stat keys. */
const artboardRenderCache = new LRUCache<string, CachedArtboardRender>({
  maxSize: ARTBOARD_RENDER_CACHE_MAX_BYTES,
  sizeCalculation: (entry) => entry.bytes,
});

export interface RenderArtboardOptions {
  assetMemo?: InlineAssetMemo;
  coldLoader?: ColdLoaderOptions;
}

/** One artboard as the canvas shows it: the inlined page, or the image file as a data URI. */
export async function renderArtboard(
  root: string,
  slug: string,
  artboard: Artboard,
  designKey?: string,
  env?: Record<string, string | undefined>,
  options?: RenderArtboardOptions,
): Promise<ArtboardView> {
  const effectiveOptions: RenderArtboardOptions | undefined = options?.coldLoader || !env
    ? options
    : { ...options, coldLoader: { env } };
  return renderArtboardFromDir(designDir(root, slug, designKey, env), artboard, effectiveOptions);
}

export async function renderArtboardFromDir(
  dir: string,
  artboard: Artboard,
  options?: RenderArtboardOptions,
): Promise<ArtboardView> {
  if (artboardKind(artboard) === "image") {
    try {
      const file = await resolveInside(dir, dir, artboard.file);
      const info = await stat(file, { bigint: true });
      if (!info.isFile()) {
        return { ...artboard, html: null, image: null, error: `${artboard.file} is not a file`, version: "missing", source: "missing" };
      }
      const fileStatKey = `${file}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
      if (info.size > BigInt(MAX_ARTBOARD_IMAGE_BYTES)) {
        return {
          ...artboard,
          html: null,
          image: null,
          error: `${artboard.file} exceeds ${MAX_ARTBOARD_IMAGE_BYTES / 1024 / 1024} MB image artboard limit (${info.size.toString()} bytes)`,
          version: hash([fileStatKey]),
          source: "too-large",
        };
      }
      const cacheKey = `img:${file}`;
      const cached = artboardRenderCache.get(cacheKey);
      if (cached?.kind === "image" && cached.statKey === fileStatKey) {
        return {
          ...artboard,
          html: null,
          image: cached.image,
          error: null,
          version: cached.version,
          source: cached.source,
        };
      }
      const bytes = await readFile(file);
      const image = `data:${imageMimeFromBytes(bytes)};base64,${bytes.toString("base64")}`;
      const version = hash([fileStatKey]);
      const source = createHash("sha1").update(bytes).digest("hex").slice(0, 16);
      const entryBytes = Math.max(1, Buffer.byteLength(image, "utf8"));
      if (entryBytes <= ARTBOARD_RENDER_CACHE_MAX_BYTES / 2) {
        artboardRenderCache.set(cacheKey, {
          kind: "image",
          image,
          source,
          statKey: fileStatKey,
          version,
          bytes: entryBytes,
        });
      }
      return {
        ...artboard,
        html: null,
        image,
        error: null,
        // The file's own age and size, so a replaced reference reloads the canvas.
        version,
        source,
      };
    } catch (error) {
      const message = isMissing(error) ? `${artboard.file} is missing` : describe(error);
      return { ...artboard, html: null, image: null, error: message, version: "missing", source: "missing" };
    }
  }
  try {
    const file = await resolveInside(dir, dir, artboard.file);
    const cacheKey = `html:${path.resolve(dir)}\0${file}`;
    const statLimit = pLimit(16);
    const cached = artboardRenderCache.get(cacheKey);
    if (cached?.kind === "html") {
      const currentKeys = await Promise.all([file, ...cached.depFiles].map((target) => statLimit(() => statKey(target))));
      if (hash(currentKeys) === cached.version) {
        return {
          ...artboard,
          html: cached.html,
          image: null,
          error: null,
          version: cached.version,
          source: cached.source,
        };
      }
    }
    const source = await readFile(file, "utf8");
    const { inlineHtml } = await loadColdExport(options?.coldLoader);
    const { html, files } = await inlineHtml(
      source,
      file,
      dir,
      options?.assetMemo ? { assetMemo: options.assetMemo } : undefined,
    );
    const keys = await Promise.all([file, ...files].map((target) => statLimit(() => statKey(target))));
    const version = hash(keys);
    const sourceHash = contentHash(source);
    const entryBytes = Math.max(1, Buffer.byteLength(html, "utf8"));
    if (entryBytes <= ARTBOARD_RENDER_CACHE_MAX_BYTES / 2) {
      artboardRenderCache.set(cacheKey, {
        kind: "html",
        html,
        source: sourceHash,
        depFiles: files,
        version,
        bytes: entryBytes,
      });
    }
    return { ...artboard, html, image: null, error: null, version, source: sourceHash };
  } catch (error) {
    const message = isMissing(error) ? `${artboard.file} is missing` : describe(error);
    return { ...artboard, html: null, image: null, error: message, version: "missing", source: "missing" };
  }
}
