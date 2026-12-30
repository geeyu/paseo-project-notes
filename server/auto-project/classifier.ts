import { readFile, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import type { z } from "zod";
import { isRawInternalId } from "../../shared/display-labels";
import { poolColorSchema, type Pool } from "../../shared/taxonomy-schema";
import { paseoHostGateway } from "../paseo-host-gateway";
import { paseoHome, pluginDataRoot } from "../store";

export type PoolColor = z.infer<typeof poolColorSchema>;

export const POOL_COLORS: readonly PoolColor[] = poolColorSchema.options;

/** Generic OS / temp / worktree directory names that should never become logical project names. */
const IGNORED_DIR_NAMES = new Set([
  "",
  ".",
  "..",
  "/",
  "tmp",
  "temp",
  "var",
  "home",
  "users",
  "root",
  "opt",
  "srv",
  "etc",
  "usr",
  "bin",
  "workspace",
  "workspaces",
  "worktree",
  "worktrees",
  "sandbox",
  "scratch",
  "desktop",
  "downloads",
  "documents",
  "paseo",
  ".paseo",
  "reconcile",
  "analyze",
  "plugin-data",
  "managed-workspaces",
  "design-workspaces",
  "paseo-project-notes",
]);

// i18n-ignore: placeholder workspace/chat titles filtered out during project name inference.
const PLACEHOLDER_WORKSPACE_NAME = /^(?:新对话|new chat|未命名(?:对话|工作区)?|untitled(?:\s+workspace)?|default)(?:\s*\d+)?$/i;
const SCRATCH_SLUG_PATTERN = /^(?:notes|design|task|space|tmp|temp|ws|worktree)-[a-f0-9]{6,}$/i;
const MANAGED_WORKSPACE_ID_PATTERN = /^wks_[a-z0-9_-]+$/i;
const TEMP_POOL_NAME_PATTERN = /^(?:tmp|temp|scratch|sandbox|worktree|worktrees|workspaces?)$/i;
const PASEO_PLUGIN_INTERNAL_PATH = /[\\/]\.paseo[\\/]plugin-data(?:[\\/]|$)/i;
const PLUGIN_INTERNAL_SUBDIR_PATH = /[\\/]plugin-data[\\/]paseo-project-notes[\\/](?:reconcile|analyze)(?:[\\/]|$)/i;
const PLUGIN_MANAGED_FALLBACK_PATH = /[\\/]plugin-data[\\/]paseo-project-notes[\\/](?:managed-workspaces|design-workspaces)(?:[\\/]|$)/i;
const PASEO_USER_MANAGED_PATH = /[\\/]\.paseo[\\/]workspaces(?:[\\/]|$)/i;
const PASEO_WORKTREE_PATH = /[\\/]\.paseo[\\/]worktrees(?:[\\/]|$)/i;
const TMP_ROOT_PATH = /^(?:\/tmp|\/var\/tmp|\/private\/tmp)(?:[\\/]|$)/i;

function isInsideDir(rootDir: string, targetPath: string): boolean {
  const rel = path.relative(path.resolve(rootDir), targetPath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function isPaseoWorktreePath(
  dirPath: string | null | undefined,
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (!dirPath) return false;
  const trimmed = dirPath.trim();
  if (!trimmed || trimmed.startsWith("pn:")) return false;
  const resolved = path.resolve(trimmed);
  if (PASEO_WORKTREE_PATH.test(resolved)) return true;
  const home = paseoHome(env);
  return isInsideDir(path.join(home, "worktrees"), resolved);
}

/**
 * True when `dirPath` points inside fallback user task/design workspaces under
 * `plugin-data/paseo-project-notes/{managed-workspaces,design-workspaces}` (used when older
 * daemons fall back from `managed_directory` to a directory workspace).
 */
export function isPluginManagedWorkspaceFallbackPath(
  dirPath: string | null | undefined,
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (!dirPath) return false;
  const trimmed = dirPath.trim();
  if (!trimmed || trimmed.startsWith("pn:")) return false;
  const resolved = path.resolve(trimmed);
  if (PLUGIN_MANAGED_FALLBACK_PATH.test(resolved)) return true;
  const dataRoot = pluginDataRoot(env);
  if (isInsideDir(path.join(dataRoot, "managed-workspaces"), resolved)) return true;
  if (isInsideDir(path.join(dataRoot, "design-workspaces"), resolved)) return true;
  return false;
}

/**
 * True ONLY when `dirPath` points inside Paseo plugin internal data directories
 * (`$PASEO_HOME/plugin-data/*`, `pluginDataRoot(env)`, or `plugin-data/paseo-project-notes/{reconcile,analyze}`).
 * Fallback user task/design Spaces (`managed-workspaces`, `design-workspaces`) return `false`.
 */
export function isPluginInternalPath(
  dirPath: string | null | undefined,
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (!dirPath) return false;
  const trimmed = dirPath.trim();
  if (!trimmed || trimmed.startsWith("pn:")) return false;
  if (isPluginManagedWorkspaceFallbackPath(trimmed, env)) return false;
  const resolved = path.resolve(trimmed);
  if (PASEO_PLUGIN_INTERNAL_PATH.test(resolved) || PLUGIN_INTERNAL_SUBDIR_PATH.test(resolved)) return true;
  const home = paseoHome(env);
  if (isInsideDir(path.join(home, "plugin-data"), resolved)) return true;
  const dataRoot = pluginDataRoot(env);
  if (isInsideDir(dataRoot, resolved)) return true;
  return false;
}

/**
 * True ONLY when `dirPath` points inside Paseo's user projectless managed workspaces directory
 * (`$PASEO_HOME/workspaces/*`, `.paseo/workspaces/*`, or fallback `plugin-data/paseo-project-notes/{managed-workspaces,design-workspaces}/*`).
 */
export function isUserManagedWorkspacePath(
  dirPath: string | null | undefined,
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (!dirPath) return false;
  const trimmed = dirPath.trim();
  if (!trimmed || trimmed.startsWith("pn:")) return false;
  if (isPluginManagedWorkspaceFallbackPath(trimmed, env)) return true;
  const resolved = path.resolve(trimmed);
  if (PASEO_USER_MANAGED_PATH.test(resolved)) return true;
  const home = paseoHome(env);
  return isInsideDir(path.join(home, "workspaces"), resolved);
}

/** True when `dirPath` points inside either Paseo plugin internal directories or user projectless managed workspaces. */
export function isInternalOrManagedPath(
  dirPath: string | null | undefined,
  env: Record<string, string | undefined> = process.env,
): boolean {
  return isPluginInternalPath(dirPath, env) || isUserManagedWorkspacePath(dirPath, env);
}

/** True ONLY for user projectless managed workspaces (`$PASEO_HOME/workspaces/*` or managed fallback paths), never plugin internal scratch paths. */
export function isManagedWorkspacePath(
  dirPath: string | null | undefined,
  env?: Record<string, string | undefined>,
): boolean {
  return isUserManagedWorkspacePath(dirPath, env);
}

export function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export function sanitizePoolName(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.replace(/\s+/g, " ").trim().slice(0, 60).trim();
  if (!cleaned) return null;
  if (PLACEHOLDER_WORKSPACE_NAME.test(cleaned)) return null;
  if (
    isRawInternalId(cleaned)
    || MANAGED_WORKSPACE_ID_PATTERN.test(cleaned)
    || SCRATCH_SLUG_PATTERN.test(cleaned)
    || TEMP_POOL_NAME_PATTERN.test(cleaned)
  ) return null;
  return cleaned;
}

export function cleanDirBasename(
  dirPath: string | null | undefined,
  env?: Record<string, string | undefined>,
): string | null {
  if (!dirPath) return null;
  const trimmed = dirPath.trim();
  if (!trimmed || trimmed === "/" || trimmed === "~") return null;
  if (trimmed.startsWith("pn:")) return null;
  const resolved = path.resolve(trimmed);
  if (resolved === path.resolve(homedir())) return null;
  if (TMP_ROOT_PATH.test(resolved) || isInsideDir(tmpdir(), resolved)) return null;
  if (isInternalOrManagedPath(resolved, env) || isPaseoWorktreePath(resolved, env)) return null;
  const base = path.basename(resolved).trim();
  if (!base || IGNORED_DIR_NAMES.has(base.toLowerCase()) || SCRATCH_SLUG_PATTERN.test(base) || MANAGED_WORKSPACE_ID_PATTERN.test(base)) return null;
  return sanitizePoolName(base);
}

/**
 * Resolves the main repository root directory name when `cwd` is a Git worktree
 * (where `<cwd>/.git` is a small text file pointing to `<repo>/.git/worktrees/<slug>`).
 */
export async function resolveGitWorktreeRepoName(
  cwd: string | null | undefined,
  env?: Record<string, string | undefined>,
): Promise<string | null> {
  if (!cwd || cwd.startsWith("pn:")) return null;
  try {
    const dotGit = path.join(cwd, ".git");
    const info = await stat(dotGit);
    if (!info.isFile() || info.size > 4096) return null;
    const text = await readFile(dotGit, "utf8");
    const match = /^\s*gitdir:\s*(.+?)\s*$/im.exec(text);
    if (!match?.[1]) return null;
    const gitDir = path.resolve(cwd, match[1]);
    // `<repoRoot>/.git/worktrees/<name>` -> `<repoRoot>`
    const normalized = gitDir.replace(/\\/g, "/");
    const marker = "/.git/worktrees/";
    const idx = normalized.lastIndexOf(marker);
    if (idx <= 0) return null;
    const repoRoot = gitDir.slice(0, idx);
    return cleanDirBasename(repoRoot, env);
  } catch {
    return null;
  }
}

export interface PaseoWorkspaceContext {
  repoId: string | null;
  repoName: string | null;
  repoRootPath: string | null;
  workspaceDirectory: string | null;
  workspaceName: string | null;
  metadata: Record<string, unknown> | null;
}

export async function inspectPaseoWorkspace(
  paseo: unknown,
  workspaceId: string,
  hintRepoId?: string | null,
): Promise<PaseoWorkspaceContext> {
  const snap = await paseoHostGateway.hydrateWorkspace(paseo, workspaceId, {
    strategy: "ref-first",
    timeoutMs: 1_500,
    hintRepoId,
    enrichProject: true,
  });
  return {
    repoId: snap.projectId,
    repoName: snap.projectDisplayName,
    repoRootPath: snap.projectRootPath,
    workspaceDirectory: snap.workspaceDirectory,
    workspaceName: snap.title ?? snap.name,
    metadata: snap.metadata,
  };
}

export async function findLatestInteractiveAgentId(paseo: unknown, workspaceId: string): Promise<string | null> {
  const agent = await paseoHostGateway.findLatestWorkspaceAgent(paseo, workspaceId, { timeoutMs: 1_500 });
  return agent?.id ?? null;
}

export function pickDistinctColor(pools: readonly Pool[], preferred?: PoolColor): PoolColor {
  if (preferred) return preferred;
  const counts = new Map<PoolColor, number>(POOL_COLORS.map(color => [color, 0]));
  for (const pool of pools) {
    counts.set(pool.color, (counts.get(pool.color) ?? 0) + 1);
  }
  let best: PoolColor = POOL_COLORS[0]!;
  let minCount = Number.POSITIVE_INFINITY;
  for (const color of POOL_COLORS) {
    const used = counts.get(color) ?? 0;
    if (used < minCount) {
      minCount = used;
      best = color;
    }
  }
  return best;
}

export function findPoolByName(pools: readonly Pool[], name: string | null | undefined): Pool | null {
  const clean = sanitizePoolName(name);
  if (!clean) return null;
  const lower = clean.toLowerCase();
  return pools.find(pool => pool.name.trim().toLowerCase() === lower) ?? null;
}

export function findUniquePoolByRepo(pools: readonly Pool[], repoId: string | null | undefined): Pool | null {
  if (!repoId) return null;
  const matched = pools.filter(pool => pool.repoIds.includes(repoId));
  return matched.length === 1 ? matched[0]! : null;
}
