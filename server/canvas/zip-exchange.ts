import { randomBytes } from "node:crypto";
import { lstat, mkdir, readFile, realpath, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  artboardKind,
  CANVAS_FILE,
  COMMENTS_FILE,
  MANIFEST_FILE,
  manifestSchema,
  README_FILE,
  REVISIONS_DIR,
  slugSchema,
  TRASH_DIR,
  VERSIONS_DIR,
  WORKFLOW_FILE,
} from "../../shared/canvas/design";
import { externalLockFile, withPathLock } from "../path-lock";
import { inlineHtml } from "./inline";
import { designDir, designRoot, resolveInside } from "./paths";
import {
  formatZodError,
  initCanvas,
  isMissing,
  MAX_VERSIONED_FILES,
  readManifest,
  walk,
} from "./store-core";
import { readZip, writeZip, type ZipEntry } from "./zip";

/** An export bigger than this is refused; it travels to the app in one message. */
export const MAX_EXPORT_BYTES = 20 * 1024 * 1024;

/**
 * The design as a zip laid out like design/: its own folder, plus files outside it that its pages
 * use (such as shared assets in a sibling folder). Unzipped into another workspace's design/ folder
 * it is a working design again, and its pages open in a browser as they are.
 */
export async function exportDesign(
  root: string,
  slug: string,
  designKey?: string,
  env?: Record<string, string | undefined>,
): Promise<{ fileName: string; zip: Buffer }> {
  const read = await readManifest(root, slug, designKey, env);
  if (!read.manifest) throw new Error(read.error);
  const base = designRoot(root, designKey, env);
  const dir = designDir(root, slug, designKey, env);
  const files: string[] = [];
  await walk(dir, files);
  for (const artboard of read.manifest.artboards) {
    if (artboardKind(artboard) === "image") continue;
    try {
      const file = await resolveInside(dir, dir, artboard.file);
      const { files: used } = await inlineHtml(await readFile(file, "utf8"), file, base);
      files.push(...used);
    } catch {
      // A missing or unreadable page exports as it is.
    }
  }
  const names = new Set<string>();
  const entries: ZipEntry[] = [];
  let total = 0;
  for (const file of files) {
    const relative = path.relative(base, file);
    if (relative.startsWith("..") || path.isAbsolute(relative) || relative.endsWith(".tmp")) continue;
    const name = relative.split(path.sep).join("/");
    const parts = name.split("/");
    if (parts.some((segment) => segment.startsWith("."))) continue;
    if (parts[0] === slug && parts.length >= 2 && FORBIDDEN_OWN_ENTRIES.has(parts[1]!)) continue;
    if (names.has(name)) continue;
    let info;
    try {
      info = await stat(file);
    } catch {
      continue;
    }
    if (!info.isFile()) continue;
    names.add(name);
    total += info.size;
    if (total > MAX_EXPORT_BYTES) throw new Error(`${slug} is over ${MAX_EXPORT_BYTES / 1024 / 1024} MB, too big to export here. Zip ${dir} instead.`);
    entries.push({ name, data: await readFile(file), mtime: info.mtimeMs });
  }
  entries.sort((a, b) => (a.name === `${slug}/${MANIFEST_FILE}` ? -1 : b.name === `${slug}/${MANIFEST_FILE}` ? 1 : a.name.localeCompare(b.name)));
  return { fileName: `${slug}.zip`, zip: writeZip(entries) };
}

/** An import that unpacks to more than this is refused. */
export const MAX_IMPORT_BYTES = 50 * 1024 * 1024;

export interface ImportResult {
  slug: string;
  title: string;
  /** Shared files (outside the design's folder) the workspace already had with other contents, left as they were. */
  kept: string[];
}

/** A zip entry name as path segments, or null when it could leave the folder it unpacks into. */
function safeSegments(name: string): string[] | null {
  if (name.includes("\\") || name.startsWith("/") || /^[a-z]:/i.test(name)) return null;
  const segments = name.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === ".." || segment.includes("\0"))) return null;
  return segments;
}

/** Folders under design/ that are not designs and that an import must not write into. */
const RESERVED = new Set([TRASH_DIR, CANVAS_FILE, README_FILE]);

/** Internal governance files/directories inside a design folder that zip imports must never overwrite. */
const FORBIDDEN_OWN_ENTRIES = new Set([WORKFLOW_FILE, COMMENTS_FILE, "baselines", REVISIONS_DIR, VERSIONS_DIR]);

async function createDirTrackingNew(dir: string, stopAt: string, createdDirs: string[]): Promise<void> {
  const missing: string[] = [];
  let cursor = path.resolve(dir);
  const stop = path.resolve(stopAt);
  while (cursor !== stop && cursor.startsWith(`${stop}${path.sep}`)) {
    if (await exists(cursor)) break;
    missing.push(cursor);
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  await mkdir(dir, { recursive: true });
  for (let i = missing.length - 1; i >= 0; i -= 1) {
    createdDirs.push(missing[i]!);
  }
}

function slugify(title: string): string {
  const slug = title.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return slug || "design";
}

async function exists(file: string): Promise<boolean> {
  try {
    await lstat(file);
    return true;
  } catch {
    return false;
  }
}

/**
 * Unpacks a design exported by `exportDesign` (or a zip of a design folder) into this workspace's
 * design/. A taken name gets a -2, -3… suffix. Shared files the workspace lacks are added; ones it
 * has with other contents are kept and reported.
 */
export async function importDesign(
  root: string,
  zip: Buffer,
  designKey?: string,
  env?: Record<string, string | undefined>,
): Promise<ImportResult> {
  const entries = readZip(zip, { maxEntries: MAX_VERSIONED_FILES, maxBytes: MAX_IMPORT_BYTES })
    .filter((entry) => !entry.name.startsWith("__MACOSX/") && !entry.name.endsWith("/.DS_Store") && entry.name !== ".DS_Store");
  const parsed = entries.map((entry) => ({ entry, segments: safeSegments(entry.name) }));
  const unsafe = parsed.find((item) => item.segments === null);
  if (unsafe) throw new Error(`The zip has a file outside its own folder: ${unsafe.entry.name}`);
  const dotfile = parsed.find((item) => item.segments!.some((segment) => segment.startsWith(".")));
  if (dotfile) throw new Error(`The zip contains a hidden dotfile entry that is not allowed: ${dotfile.entry.name}`);
  // The design is the folder with the shallowest design.json; anything above it is a wrapper.
  const manifests = parsed.filter((item) => item.segments!.at(-1) === MANIFEST_FILE && item.segments!.length >= 2);
  if (manifests.length === 0) throw new Error("The zip has no design: no folder with a design.json");
  const depth = Math.min(...manifests.map((item) => item.segments!.length));
  const top = manifests.filter((item) => item.segments!.length === depth);
  if (top.length > 1) throw new Error("The zip has more than one design; import them one at a time");
  const prefix = top[0]!.segments!.slice(0, -2);
  const from = top[0]!.segments!.at(-2)!;
  let rawManifest: unknown;
  try {
    rawManifest = JSON.parse(top[0]!.entry.data.toString("utf8"));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`${from}/${MANIFEST_FILE} is not valid JSON: ${detail}`);
  }
  const manifest = manifestSchema.safeParse(rawManifest);
  if (!manifest.success) throw new Error(`${from}/${MANIFEST_FILE}: ${formatZodError(manifest.error)}`);

  const own: { rel: string[]; data: Buffer }[] = [];
  const shared: { rel: string[]; data: Buffer }[] = [];
  for (const { entry, segments } of parsed) {
    const rel = segments!;
    if (rel.length <= prefix.length || prefix.some((segment, i) => rel[i] !== segment)) continue;
    const inner = rel.slice(prefix.length);
    if (inner[0] === from) {
      const ownRel = inner.slice(1);
      if (ownRel.length === 0) continue;
      if (FORBIDDEN_OWN_ENTRIES.has(ownRel[0]!)) {
        throw new Error(`Design zip cannot overwrite internal governance metadata: ${from}/${ownRel.join("/")}`);
      }
      own.push({ rel: ownRel, data: entry.data });
    } else if (inner.length >= 2 && !RESERVED.has(inner[0]!) && !inner[0]!.startsWith(".")) {
      if (inner.includes(MANIFEST_FILE)) {
        throw new Error(`Shared zip entry cannot write ${MANIFEST_FILE}: ${inner.join("/")}`);
      }
      shared.push({ rel: inner, data: entry.data });
    }
  }

  const base = designRoot(root, designKey, env);
  if (!designKey && !root.startsWith("pn:")) {
    await initCanvas(root, env ? { env } : {});
  } else {
    await mkdir(base, { recursive: true });
  }
  const realBase = await realpath(base);
  return withPathLock(externalLockFile(base, "import", env), async () => {
    const stem = (slugSchema.safeParse(from).success ? from : slugify(manifest.data.title)).slice(0, 56);
    let slug = stem;
    for (let n = 2; await exists(designDir(root, slug, designKey, env)); n++) slug = `${stem}-${n}`;

    // Phase 1: Validate every shared entry before writing any file to disk.
    const kept: string[] = [];
    const sharedToWrite: { target: string; data: Buffer; name: string }[] = [];
    const seenSharedTargets = new Set<string>();
    for (const file of shared) {
      const name = file.rel.join("/");
      const siblingRoot = path.join(base, file.rel[0]!);
      if (await exists(path.join(siblingRoot, MANIFEST_FILE))) {
        throw new Error(`${name} cannot write into sibling design ${file.rel[0]!}`);
      }
      const target = path.join(base, ...file.rel);
      let info;
      try {
        info = await lstat(target);
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
      if (info) {
        // A link or anything else already there is left alone.
        if (!info.isFile() || !(await readFile(target)).equals(file.data)) kept.push(name);
        continue;
      }
      // A folder on the way may be a link; only write where it really is inside design/.
      let probe = path.dirname(target);
      while (!(await exists(probe))) probe = path.dirname(probe);
      const inside = path.relative(realBase, await realpath(probe));
      if (inside === ".." || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside)) {
        throw new Error(`${name} would land outside design/`);
      }
      if (seenSharedTargets.has(target)) {
        throw new Error(`Duplicate shared entry in zip: ${name}`);
      }
      seenSharedTargets.add(target);
      sharedToWrite.push({ target, data: file.data, name });
    }

    // Phase 2: Write staged design + validated shared files, rolling back best-effort on any failure.
    const staging = path.join(base, `.import-${randomBytes(4).toString("hex")}`);
    const writtenSharedFiles: string[] = [];
    const createdSharedDirs: string[] = [];
    try {
      for (const file of own) {
        const target = path.join(staging, ...file.rel);
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, file.data);
      }
      for (const file of sharedToWrite) {
        await createDirTrackingNew(path.dirname(file.target), base, createdSharedDirs);
        await writeFile(file.target, file.data, { flag: "wx" });
        writtenSharedFiles.push(file.target);
      }
      await rename(staging, designDir(root, slug, designKey, env));
    } catch (error) {
      await rm(staging, { recursive: true, force: true }).catch(() => undefined);
      for (let i = writtenSharedFiles.length - 1; i >= 0; i -= 1) {
        await rm(writtenSharedFiles[i]!, { force: true }).catch(() => undefined);
      }
      for (let i = createdSharedDirs.length - 1; i >= 0; i -= 1) {
        await rmdir(createdSharedDirs[i]!).catch(() => undefined);
      }
      throw error;
    }

    return { slug, title: manifest.data.title, kept };
  });
}
