import { realpath } from "node:fs/promises";
import path from "node:path";
import { DESIGN_DIR } from "../../shared/canvas/design";
import { designDirFor, entriesForDir, entryForDir, isValidDesignKey, paseoHome, repoPath } from "./registry";

const SYNTHETIC_KEY = /^pn:key:(.+)$/;
const SYNTHETIC_SNAP = /^pn:snap:(.+)$/;
const SNAPSHOT_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * A design the project plugin opens inside its own page addresses its folder with a synthetic
 * workspace id: `pn:key:<designKey>` for a live design in the design repository, and
 * `pn:snap:<key>` for a snapshot in the project-notes library. Nothing else is accepted.
 */
function syntheticRoot(workspaceRoot: string): { dir: string; key: string | null } | null {
  const live = SYNTHETIC_KEY.exec(workspaceRoot);
  if (live) {
    const key = live[1]!;
    if (!isValidDesignKey(key)) throw new PathError(`Invalid design key: ${key}`);
    return { dir: path.join(repoPath(), designDirFor(key)), key };
  }
  const snapshot = SYNTHETIC_SNAP.exec(workspaceRoot);
  if (snapshot) {
    const key = snapshot[1]!;
    if (!SNAPSHOT_KEY.test(key) || key === "." || key === "..") throw new PathError(`Invalid design key: ${key}`);
    return { dir: path.join(paseoHome(), "plugin-data", "project-notes", "designs", key), key: null };
  }
  return null;
}

export class PathError extends Error {}

/**
 * The folder holding a workspace's designs. With a key, that key's folder in the design repository.
 * Without one, only a workspace with a single registered key resolves; a shared folder is ambiguous.
 * A workspace that is not recorded keeps the old `design/` folder.
 */
export function designRoot(workspaceRoot: string, designKey?: string): string {
  const synthetic = syntheticRoot(workspaceRoot);
  if (synthetic) return synthetic.dir;
  if (designKey !== undefined) {
    if (!isValidDesignKey(designKey)) throw new PathError(`Invalid design key: ${designKey}`);
    return path.join(repoPath(), designDirFor(designKey));
  }
  const entries = entriesForDir(workspaceRoot);
  if (entries.length === 1) return path.join(repoPath(), entries[0]!.dir);
  if (entries.length > 1) {
    throw new PathError(`Workspace ${workspaceRoot} is shared by ${entries.length} design keys; pass itemId or designKey`);
  }
  return path.join(workspaceRoot, DESIGN_DIR);
}

/** The design key of a workspace in the registry, or null when unrecorded or shared without a key. */
export function designKeyFor(workspaceRoot: string, designKey?: string): string | null {
  const synthetic = syntheticRoot(workspaceRoot);
  if (synthetic) return synthetic.key;
  if (designKey !== undefined) return isValidDesignKey(designKey) ? designKey : null;
  const entries = entriesForDir(workspaceRoot);
  if (entries.length === 1) return entries[0]!.designKey;
  return entries.length > 1 ? null : (entryForDir(workspaceRoot)?.designKey ?? null);
}

export function designDir(workspaceRoot: string, slug: string, designKey?: string): string {
  return path.join(designRoot(workspaceRoot, designKey), slug);
}

function within(base: string, target: string): boolean {
  const relative = path.relative(base, target);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/**
 * Resolves `reference` against `fromDir` and accepts it only inside `allowedRoot`, also after
 * following symlinks. Rejects absolute paths, `..` that leaves the root and links pointing out.
 */
export async function resolveInside(allowedRoot: string, fromDir: string, reference: string): Promise<string> {
  if (path.isAbsolute(reference)) throw new PathError(`Absolute paths are not allowed: ${reference}`);
  const target = path.resolve(fromDir, reference);
  if (!within(allowedRoot, target)) throw new PathError(`${reference} is outside ${allowedRoot}`);
  const [realRoot, realTarget] = await Promise.all([realpath(allowedRoot), realpath(target)]);
  if (!within(realRoot, realTarget)) throw new PathError(`${reference} links outside ${allowedRoot}`);
  return realTarget;
}
