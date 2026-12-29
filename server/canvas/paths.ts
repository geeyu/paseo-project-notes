import { createHash } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import { CANVAS_FILE } from "../../shared/canvas/design";
import { designLibraryRoot } from "../design-library/paths";

const SYNTHETIC_KEY = /^pn:(?:key|snap):(.+)$/;
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export class PathError extends Error {}

/** The one place that decides whether a library key may be used in a path. */
export function isValidDesignKey(designKey: string): boolean {
  return SEGMENT.test(designKey) && designKey !== "." && designKey !== "..";
}

/** A design key that does not depend on paseo: the workspace's own path. */
export function keyFromDirectory(workspaceRoot: string): string {
  const digest = createHash("sha256").update(path.resolve(workspaceRoot)).digest("hex").slice(0, 12);
  return `ws-${digest}`;
}

/**
 * Both synthetic workspace ids (`pn:key:<key>` and `pn:snap:<key>`) address the same flat
 * library folder `designs/<key>/`. Nothing else is accepted.
 */
function syntheticRoot(workspaceRoot: string, env?: Record<string, string | undefined>): { dir: string; key: string } | null {
  const match = SYNTHETIC_KEY.exec(workspaceRoot);
  if (!match) return null;
  const key = match[1]!;
  if (!isValidDesignKey(key)) throw new PathError(`Invalid design key: ${key}`);
  return { dir: path.join(designLibraryRoot(env), key), key };
}

function assertValidDesignSlug(slug: string): string {
  if (!slug || slug.startsWith(".") || slug.includes("/") || slug.includes("\\") || slug.includes("..") || slug.includes("\0")) {
    throw new PathError(`Invalid design slug: ${slug}`);
  }
  return slug;
}

/**
 * The folder holding a workspace's designs. Synthetic ids resolve straight to their library key;
 * a real workspace uses its explicit key (from agent labels / task id) or the directory-hash key
 * `ws-<sha256(cwd)[:12]>`. Designs never live inside a business code repository.
 */
export function designRoot(workspaceRoot: string, designKey?: string, env?: Record<string, string | undefined>): string {
  const synthetic = syntheticRoot(workspaceRoot, env);
  if (synthetic) return synthetic.dir;
  if (designKey !== undefined) {
    if (!isValidDesignKey(designKey)) throw new PathError(`Invalid design key: ${designKey}`);
    return path.join(designLibraryRoot(env), designKey);
  }
  return path.join(designLibraryRoot(env), keyFromDirectory(workspaceRoot));
}

/** The design key of a workspace, or null when an explicit key is invalid. */
export function designKeyFor(workspaceRoot: string, designKey?: string): string | null {
  const synthetic = syntheticRoot(workspaceRoot);
  if (synthetic) return synthetic.key;
  if (designKey !== undefined) return isValidDesignKey(designKey) ? designKey : null;
  return keyFromDirectory(workspaceRoot);
}

export function designDir(workspaceRoot: string, slug: string, designKey?: string, env?: Record<string, string | undefined>): string {
  const safeSlug = assertValidDesignSlug(slug);
  const root = designRoot(workspaceRoot, designKey, env);
  const target = path.join(root, safeSlug);
  if (!within(root, target)) throw new PathError(`Design slug escapes root: ${slug}`);
  return target;
}

/** Whether this workspace's key folder has been initialized (canvas.json present). */
export async function isInitializedForWorkspace(
  workspaceRoot: string,
  designKey?: string,
  env?: Record<string, string | undefined>,
): Promise<boolean> {
  const key = designKeyFor(workspaceRoot, designKey);
  if (!key) return false;
  try {
    return (await stat(path.join(designLibraryRoot(env), key, CANVAS_FILE))).isFile();
  } catch {
    return false;
  }
}

function within(base: string, target: string): boolean {
  const relative = path.relative(base, target);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

/**
 * Resolves `reference` against `fromDir` and accepts it only inside `allowedRoot`, also after
 * following symlinks. Rejects absolute paths, `..` that leaves the root and links pointing out.
 */
export async function resolveInside(allowedRoot: string, fromDir: string, reference: string): Promise<string> {
  if (path.isAbsolute(reference)) throw new PathError(`Absolute paths are not allowed: ${reference}`);
  const target = path.resolve(fromDir, reference);
  const realRoot = await realpath(allowedRoot);
  if (!within(allowedRoot, target) && !within(realRoot, target)) throw new PathError(`${reference} is outside ${allowedRoot}`);
  const realTarget = await realpath(target);
  if (!within(realRoot, realTarget)) throw new PathError(`${reference} links outside ${allowedRoot}`);
  return realTarget;
}
