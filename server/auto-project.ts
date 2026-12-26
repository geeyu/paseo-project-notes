import { randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { z } from "zod";
import { isRawInternalId } from "../shared/display-labels";
import { t } from "../shared/i18n";
import { parseDesignRef } from "../shared/links";
import type { BoardItem } from "../shared/schema";
import {
  WORKSPACE_META_KEYS,
  type ProjectActionTimelineData,
} from "../shared/space-checklist-schema";
import { poolColorSchema, type Pool } from "../shared/taxonomy-schema";
import { updateDesignMeta } from "./design-library";
import { fetchDaemonWorkspace } from "./daemon-rpc";
import type { LinkSnapshotIndex, LinkStore } from "./links";
import type { WorkspaceStateBus } from "./state-bus";
import { paseoHome, pluginDataRoot, type BoardStore } from "./store";
import { applyTaxonomyOperation, type TaxonomyStore } from "./taxonomy";
import { withTimeout } from "./timeout";
import {
  buildProjectActionCardTitle,
  emitProjectActionTimelineCard,
  enqueueWorkspaceOp,
  syncWorkspaceMetadataSafe,
  syncWorkspaceTaskStatsMetadata,
  writePendingProjectAction,
  type PaseoWorkspaceSyncHost,
  type PendingProjectActionPayload,
} from "./workspace-sync";

export { syncWorkspaceMetadataSafe, syncWorkspaceTaskStatsMetadata };

export type PoolColor = z.infer<typeof poolColorSchema>;

export interface AutoProjectDeps {
  taxonomy: TaxonomyStore;
  links: LinkStore;
  boards: BoardStore;
  launches?: { taskIdsForWorkspace(wsId: string): Promise<string[]> };
  stateBus?: WorkspaceStateBus;
  env?: Record<string, string | undefined>;
}

export interface EnsureSpaceProjectInput {
  workspaceId: string;
  poolId?: string | null;
  name?: string | null;
  color?: PoolColor;
  repoId?: string | null;
  repoIds?: string[];
  workspaceName?: string | null;
  cwd?: string | null;
  confidence?: "high" | "low";
  reason?: string;
  migrateSpaceTasks?: boolean;
  agentId?: string | null;
  emitCard?: boolean;
  paseo?: unknown;
}

export interface EnsureSpaceProjectResult {
  status:
    | "already_bound"
    | "bound"
    | "created_and_bound"
    | "switched"
    | "created_and_switched"
    | "proposed"
    | "skipped";
  poolId: string | null;
  poolName: string | null;
  previousPoolId: string | null;
  previousPoolName: string | null;
  createdPool: boolean;
  migratedTasks: number;
  cardAppended: boolean;
}

const POOL_COLORS: readonly PoolColor[] = poolColorSchema.options;
const MAX_POOL_WRITE_RETRIES = 3;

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
const MANAGED_WORKSPACE_ID_PATTERN = /^wks_[a-z0-9]{6,}$/i;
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

function isPaseoWorktreePath(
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

/**
 * True when `dirPath` points inside either Paseo plugin internal directories or user projectless managed workspaces.
 */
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** True when workspace metadata marks a `paseo-bot` internal workspace (e.g. butler/chat/cron). */
export function isBotInternalWorkspaceMetadata(metadata: unknown): boolean {
  return isRecord(metadata) && typeof metadata["paseo-bot.kind"] === "string" && metadata["paseo-bot.kind"].trim().length > 0;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function sanitizePoolName(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.replace(/\s+/g, " ").trim().slice(0, 60).trim();
  if (!cleaned) return null;
  if (PLACEHOLDER_WORKSPACE_NAME.test(cleaned)) return null;
  if (isRawInternalId(cleaned) || MANAGED_WORKSPACE_ID_PATTERN.test(cleaned) || SCRATCH_SLUG_PATTERN.test(cleaned)) return null;
  return cleaned;
}

function cleanDirBasename(
  dirPath: string | null | undefined,
  env?: Record<string, string | undefined>,
): string | null {
  if (!dirPath) return null;
  const trimmed = dirPath.trim();
  if (!trimmed || trimmed === "/" || trimmed === "~") return null;
  if (trimmed.startsWith("pn:")) return null;
  const resolved = path.resolve(trimmed);
  if (resolved === path.resolve(homedir())) return null;
  if (TMP_ROOT_PATH.test(resolved)) return null;
  if (isInternalOrManagedPath(resolved, env) || isPaseoWorktreePath(resolved, env)) return null;
  const base = path.basename(resolved).trim();
  if (!base || IGNORED_DIR_NAMES.has(base.toLowerCase()) || SCRATCH_SLUG_PATTERN.test(base) || MANAGED_WORKSPACE_ID_PATTERN.test(base)) return null;
  return sanitizePoolName(base);
}

/**
 * Resolves the main repository root directory name when `cwd` is a Git worktree
 * (where `<cwd>/.git` is a small text file pointing to `<repo>/.git/worktrees/<slug>`).
 */
async function resolveGitWorktreeRepoName(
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

interface PaseoWorkspaceContext {
  repoId: string | null;
  repoName: string | null;
  repoRootPath: string | null;
  workspaceDirectory: string | null;
  workspaceName: string | null;
  metadata: Record<string, unknown> | null;
}

async function inspectPaseoWorkspace(
  paseo: unknown,
  workspaceId: string,
  hintRepoId?: string | null,
): Promise<PaseoWorkspaceContext> {
  const ctx: PaseoWorkspaceContext = {
    repoId: nonEmptyString(hintRepoId),
    repoName: null,
    repoRootPath: null,
    workspaceDirectory: null,
    workspaceName: null,
    metadata: null,
  };
  if (!isRecord(paseo)) return ctx;

  let hasAuthoritativeMeta = false;
  const absorbWorkspace = (raw: unknown, authoritative = false) => {
    if (!isRecord(raw)) return;
    if (authoritative) {
      const nextRepoId = nonEmptyString(raw.projectId);
      if (nextRepoId) ctx.repoId = nextRepoId;
      const nextRepoName = nonEmptyString(raw.projectDisplayName);
      if (nextRepoName) ctx.repoName = nextRepoName;
      const nextRepoRoot = nonEmptyString(raw.projectRootPath);
      if (nextRepoRoot) ctx.repoRootPath = nextRepoRoot;
      const nextDir = nonEmptyString(raw.workspaceDirectory) ?? nonEmptyString(raw.directory);
      if (nextDir) ctx.workspaceDirectory = nextDir;
      const nextName = nonEmptyString(raw.title) ?? nonEmptyString(raw.name);
      if (nextName) ctx.workspaceName = nextName;
      if (isRecord(raw.metadata)) {
        ctx.metadata = { ...raw.metadata };
        hasAuthoritativeMeta = true;
      }
      return;
    }
    ctx.repoId ??= nonEmptyString(raw.projectId);
    ctx.repoName ??= nonEmptyString(raw.projectDisplayName);
    ctx.repoRootPath ??= nonEmptyString(raw.projectRootPath);
    ctx.workspaceDirectory ??= nonEmptyString(raw.workspaceDirectory) ?? nonEmptyString(raw.directory);
    ctx.workspaceName ??= nonEmptyString(raw.title) ?? nonEmptyString(raw.name);
    if (!hasAuthoritativeMeta && isRecord(raw.metadata)) {
      ctx.metadata = ctx.metadata ? { ...raw.metadata, ...ctx.metadata } : { ...raw.metadata };
    }
  };

  try {
    const workspaces = isRecord(paseo.workspaces) ? paseo.workspaces : null;
    let refreshedObj: unknown = null;
    if (workspaces && typeof workspaces.ref === "function") {
      const ref = (workspaces.ref as (id: string) => unknown)(workspaceId);
      if (isRecord(ref)) {
        // Always prioritize fresh `ref.refresh()` over stale `ref.current()` so metadata such as
        // `POOL_UNASSIGNED_BY_USER` is never masked by cached snapshots.
        if (typeof ref.refresh === "function") {
          refreshedObj = await withTimeout(Promise.resolve((ref.refresh as () => unknown)()), 1_500).catch(() => null);
          absorbWorkspace(refreshedObj, true);
        }
        if (typeof ref.current === "function") absorbWorkspace((ref.current as () => unknown)(), false);
        if (!hasAuthoritativeMeta && !ctx.metadata && isRecord(ref.metadata)) ctx.metadata = { ...ref.metadata };
        if (!ctx.workspaceDirectory && typeof ref.directory === "string" && ref.directory.trim()) {
          ctx.workspaceDirectory = ref.directory.trim();
        }
      }
    }
    if ((!isRecord(refreshedObj) || !ctx.repoId || !ctx.metadata) && workspaces && typeof workspaces.get === "function") {
      const got = await withTimeout(
        Promise.resolve((workspaces.get as (id: string) => unknown)(workspaceId)),
        1_500,
      ).catch(() => null);
      if (isRecord(got)) {
        refreshedObj = refreshedObj ?? got;
        absorbWorkspace(got, true);
      }
    }
    if ((!ctx.repoId || !ctx.repoName || !ctx.metadata) && workspaces && typeof workspaces.list === "function") {
      const listed = (await withTimeout(
        Promise.resolve((workspaces.list as (arg: unknown) => unknown)({ page: { limit: 200 } })),
        1_500,
      ).catch(() => null)) as { entries?: unknown[] } | null;
      const found = Array.isArray(listed?.entries)
        ? listed!.entries.find(entry => isRecord(entry) && nonEmptyString(entry.id) === workspaceId)
        : undefined;
      if (isRecord(found)) {
        refreshedObj = refreshedObj ?? found;
        absorbWorkspace(found, false);
      }
    }
    // Fallback to loopback daemon WS when `ref.refresh()` returned null (e.g. projectless Spaces on Paseo 0.22.x).
    if (!isRecord(refreshedObj)) {
      const daemonSnap = await fetchDaemonWorkspace(workspaceId).catch(() => null);
      if (daemonSnap) {
        absorbWorkspace(daemonSnap, true);
      }
    }
  } catch {
    /* Never block auto-project on host workspace lookup errors */
  }

  if (ctx.repoId && (!ctx.repoName || !ctx.repoRootPath)) {
    try {
      const projects = isRecord(paseo.projects) ? paseo.projects : null;
      if (projects && typeof projects.list === "function") {
        const listed = (await withTimeout(
          Promise.resolve((projects.list as () => unknown)()),
          1_500,
        ).catch(() => null)) as { projects?: unknown[] } | null;
        const found = Array.isArray(listed?.projects)
          ? listed!.projects.find(entry => isRecord(entry) && nonEmptyString(entry.projectId) === ctx.repoId)
          : undefined;
        if (isRecord(found)) {
          ctx.repoName ??= nonEmptyString(found.projectDisplayName);
          ctx.repoRootPath ??= nonEmptyString(found.projectRootPath);
        }
      }
    } catch {
      /* Swallow host project directory failures */
    }
  }

  return ctx;
}

async function findLatestInteractiveAgentId(paseo: unknown, workspaceId: string): Promise<string | null> {
  if (!isRecord(paseo) || !isRecord(paseo.agents) || typeof paseo.agents.list !== "function") return null;
  try {
    const listed = (await withTimeout(
      Promise.resolve(
        (paseo.agents.list as (arg: unknown) => unknown)({
          filter: { includeArchived: false },
          page: { limit: 200 },
        }),
      ),
      1_500,
    ).catch(() => null)) as { entries?: unknown[] } | null;
    if (!Array.isArray(listed?.entries)) return null;

    let bestId: string | null = null;
    let bestStamp = "";
    for (const rawEntry of listed.entries) {
      if (!isRecord(rawEntry)) continue;
      const agent = isRecord(rawEntry.agent) ? rawEntry.agent : rawEntry;
      if (nonEmptyString(agent.workspaceId) !== workspaceId) continue;
      if (agent.archivedAt || agent.background || agent.parentAgentId) continue;
      const labels = isRecord(agent.labels) ? agent.labels : null;
      if (labels?.["paseo.parent-agent-id"]) continue;
      const id = nonEmptyString(agent.id);
      if (!id) continue;
      const stamp =
        nonEmptyString(agent.lastUserMessageAt)
        ?? nonEmptyString(agent.updatedAt)
        ?? nonEmptyString(agent.createdAt)
        ?? "";
      if (!bestId || stamp > bestStamp) {
        bestId = id;
        bestStamp = stamp;
      }
    }
    return bestId;
  } catch {
    return null;
  }
}

function pickDistinctColor(pools: readonly Pool[], preferred?: PoolColor): PoolColor {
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

function findPoolByName(pools: readonly Pool[], name: string | null | undefined): Pool | null {
  const clean = sanitizePoolName(name);
  if (!clean) return null;
  const lower = clean.toLowerCase();
  return pools.find(pool => pool.name.trim().toLowerCase() === lower) ?? null;
}

function findUniquePoolByRepo(pools: readonly Pool[], repoId: string | null | undefined): Pool | null {
  if (!repoId) return null;
  const matched = pools.filter(pool => pool.repoIds.includes(repoId));
  return matched.length === 1 ? matched[0]! : null;
}

async function createOrFindPool(
  taxonomy: TaxonomyStore,
  options: { name: string; color?: PoolColor; repoIds?: readonly string[] },
): Promise<{ pool: Pool; created: boolean }> {
  const cleanName = sanitizePoolName(options.name);
  if (!cleanName) throw new Error(t("schema.titleRequired"));
  const cleanRepoIds = [...new Set((options.repoIds ?? []).map(id => id.trim()).filter(Boolean))];

  for (let attempt = 0; attempt < MAX_POOL_WRITE_RETRIES; attempt += 1) {
    const current = await taxonomy.read();
    const existing = findPoolByName(current.pools, cleanName);
    if (existing) {
      if (cleanRepoIds.length > 0 && cleanRepoIds.some(id => !existing.repoIds.includes(id))) {
        try {
          const merged = [...new Set([...existing.repoIds, ...cleanRepoIds])].slice(0, 20);
          const updated = await taxonomy.write(current.revision, value =>
            applyTaxonomyOperation(value, { type: "pool.update", id: existing.id, repoIds: merged }),
          );
          return { pool: updated.pools.find(p => p.id === existing.id) ?? existing, created: false };
        } catch {
          continue;
        }
      }
      return { pool: existing, created: false };
    }

    const color = pickDistinctColor(current.pools, options.color);
    try {
      let createdId = "";
      const next = await taxonomy.write(current.revision, value => {
        const raced = findPoolByName(value.pools, cleanName);
        if (raced) {
          createdId = raced.id;
          return value;
        }
        const afterCreate = applyTaxonomyOperation(value, { type: "pool.create", name: cleanName, color });
        const createdPool = afterCreate.pools.find(p => !value.pools.some(old => old.id === p.id)) ?? afterCreate.pools.at(-1)!;
        createdId = createdPool.id;
        return cleanRepoIds.length > 0
          ? applyTaxonomyOperation(afterCreate, { type: "pool.update", id: createdPool.id, repoIds: cleanRepoIds.slice(0, 20) })
          : afterCreate;
      });
      const pool = next.pools.find(p => p.id === createdId) ?? findPoolByName(next.pools, cleanName);
      if (pool) return { pool, created: !current.pools.some(p => p.id === pool.id) };
    } catch (error) {
      if (attempt === MAX_POOL_WRITE_RETRIES - 1) throw error;
    }
  }
  const latest = await taxonomy.read();
  const fallback = findPoolByName(latest.pools, cleanName);
  if (fallback) return { pool: fallback, created: false };
  throw new Error(t("tree.revision"));
}

async function syncSingleTaskDesignsPool(
  links: LinkStore,
  linkIndex: LinkSnapshotIndex | null,
  taskId: string,
  targetPoolId: string | null,
  env?: Record<string, string | undefined>,
): Promise<void> {
  const idx = linkIndex ?? (await links.snapshotIndex().catch(() => null));
  if (!idx) return;
  for (const link of idx.designsByTask.get(taskId) ?? []) {
    const peerTasks = idx.tasksByDesign.get(link.designId) ?? [];
    if (peerTasks.some(peer => peer.taskId !== taskId)) continue;
    const parsed = parseDesignRef(link.designId);
    if (!parsed) continue;
    await updateDesignMeta(parsed.key, parsed.slug, { poolId: targetPoolId }, env).catch(() => undefined);
    await links.setDesignProject(link.designId, targetPoolId).catch(() => undefined);
  }
}

async function migrateSpaceTasksToPool(
  deps: Pick<AutoProjectDeps, "boards" | "links" | "launches" | "stateBus" | "env">,
  workspaceId: string,
  targetPool: Pool | null,
  options?: { onlyFromPoolIds?: ReadonlySet<string | null> },
): Promise<number> {
  const targetPoolId = targetPool?.id ?? null;
  const targetRepoIds = targetPool?.repoIds ?? [];
  const [linkIndex, launchTaskIds] = await Promise.all([
    deps.links.snapshotIndex().catch(() => null),
    deps.launches ? deps.launches.taskIdsForWorkspace(workspaceId).catch(() => []) : Promise.resolve([]),
  ]);
  const taskIds = [...new Set([
    ...(linkIndex?.tasksBySpace.get(workspaceId) ?? []),
    ...launchTaskIds,
  ])];

  const allowedSources = options?.onlyFromPoolIds;
  let migrated = 0;

  if (taskIds.length > 0) {
    let itemsMap: Map<string, { item: BoardItem; projectId: string }>;
    if (typeof deps.boards.getItemsByIds === "function") {
      itemsMap = await deps.boards.getItemsByIds(taskIds).catch(() => new Map());
    } else {
      const foundList = await Promise.all(taskIds.map(id => deps.boards.getItem(id).catch(() => null)));
      itemsMap = new Map();
      for (const found of foundList) {
        if (found) itemsMap.set(found.item.id, found);
      }
    }

    for (const taskId of taskIds) {
      const found = itemsMap.get(taskId);
      if (!found) continue;
      const { projectId, item } = found;
      if (item.deletedAt !== null || item.kind === "prompt") continue;
      if (item.lockedFields?.includes("poolId")) continue;
      const currentItemPool = item.poolId ?? null;
      if (currentItemPool === targetPoolId) continue;
      if (allowedSources && !allowedSources.has(currentItemPool)) continue;

      const fields: { poolId: string | null; repoId?: string | null } = { poolId: targetPoolId };
      if (!item.lockedFields?.includes("repoId")) {
        if (targetRepoIds.length > 0) {
          if (!item.repoId || !targetRepoIds.includes(item.repoId)) {
            fields.repoId = targetRepoIds[0]!;
          }
        } else if (targetPoolId !== null && item.repoId) {
          fields.repoId = null;
        }
      }

      try {
        await deps.boards.write({
          projectId,
          requestId: `auto-proj-mig-${randomUUID()}`,
          operation: {
            type: "update",
            id: item.id,
            expectedRevision: item.revision,
            fields,
          },
        });
        await syncSingleTaskDesignsPool(deps.links, linkIndex, item.id, targetPoolId, deps.env);
        migrated += 1;
      } catch {
        /* Individual revision conflict must not fail the Space project switch */
      }
    }
  }

  // Also synchronize standalone (taskless) designs belonging exclusively to this Space.
  let designsMoved = 0;
  if (linkIndex) {
    for (const designId of linkIndex.designsBySpace.get(workspaceId) ?? []) {
      if ((linkIndex.tasksByDesign.get(designId)?.length ?? 0) > 0) continue;
      const peerSpaces = linkIndex.spacesByDesign.get(designId) ?? [];
      if (peerSpaces.some(ws => ws !== workspaceId)) continue;
      const currentDesignPool = linkIndex.projectByDesign.get(designId) ?? null;
      if (currentDesignPool === targetPoolId) continue;
      if (allowedSources && !allowedSources.has(currentDesignPool)) continue;
      const parsed = parseDesignRef(designId);
      if (!parsed) continue;
      await updateDesignMeta(parsed.key, parsed.slug, { poolId: targetPoolId }, deps.env).catch(() => undefined);
      await deps.links.setDesignProject(designId, targetPoolId).catch(() => undefined);
      designsMoved += 1;
    }
  }

  if (migrated > 0) {
    deps.stateBus?.emit([workspaceId, "*"], "board");
  }
  if (designsMoved > 0) {
    deps.stateBus?.emit([workspaceId, "*"], "design");
  }
  return migrated;
}

/**
 * Tiered automatic Space -> logical project (pool) creation, binding, and mid-session switching.
 * - Unbound Space or `confidence === "high"`: applies immediately, syncs metadata, migrates unlocked Space tasks,
 *   and emits a 1-click undoable `mode: "applied"` timeline card when an agent is available (or persists
 *   `PENDING_PROJECT_ACTION` in workspace metadata so the first agent open flushes it).
 * - Already bound to a different project with `confidence === "low"`: makes zero mutations and emits a 1-click
 *   `mode: "proposal"` confirmation card (or queues `PENDING_PROJECT_ACTION` when no agent exists yet).
 */
export async function ensureSpaceProject(
  deps: AutoProjectDeps,
  input: EnsureSpaceProjectInput,
): Promise<EnsureSpaceProjectResult> {
  const workspaceId = input.workspaceId.trim();
  if (!workspaceId) {
    return {
      status: "skipped",
      poolId: null,
      poolName: null,
      previousPoolId: null,
      previousPoolName: null,
      createdPool: false,
      migratedTasks: 0,
      cardAppended: false,
    };
  }

  const paseoHost = input.paseo as PaseoWorkspaceSyncHost | undefined;

  return enqueueWorkspaceOp(workspaceId, async () => {
    const [taxonomy, currentLinkedPoolId, wsCtx] = await Promise.all([
      deps.taxonomy.read(),
      deps.links.spaceProjectOf(workspaceId).catch(() => null),
      inspectPaseoWorkspace(input.paseo, workspaceId, input.repoId),
    ]);
    const pools = taxonomy.pools;
    const previousPool = currentLinkedPoolId ? pools.find(pool => pool.id === currentLinkedPoolId) ?? null : null;
    const previousPoolId = previousPool?.id ?? null;
    const previousPoolName = previousPool?.name ?? null;

    const explicitPoolId = nonEmptyString(input.poolId);
    const explicitName = sanitizePoolName(input.name);
    const explicitUnassign = input.poolId === null && !explicitName;
    const hasExplicitTarget = Boolean(explicitPoolId || explicitName || explicitUnassign);

    // Explicit unbind (`poolId: null`): clear space_project and record POOL_UNASSIGNED_BY_USER so auto-binding stays silent.
    if (explicitUnassign) {
      const migrateTasks = input.migrateSpaceTasks !== false;
      await deps.links.setSpaceProject(workspaceId, null);
      await syncWorkspaceMetadataSafe(paseoHost, workspaceId, {
        [WORKSPACE_META_KEYS.POOL_ID]: null,
        [WORKSPACE_META_KEYS.POOL_UNASSIGNED_BY_USER]: true,
        [WORKSPACE_META_KEYS.PENDING_PROJECT_ACTION]: null,
      });
      const migratedTasks = previousPoolId !== null && migrateTasks
        ? await migrateSpaceTasksToPool(deps, workspaceId, null, {
            onlyFromPoolIds: new Set<string | null>([previousPoolId]),
          })
        : 0;
      deps.stateBus?.emit([workspaceId, "*"], "link");
      return {
        status: previousPool ? "switched" : "already_bound",
        poolId: null,
        poolName: null,
        previousPoolId,
        previousPoolName,
        createdPool: false,
        migratedTasks,
        cardAppended: false,
      };
    }

    // Honor explicit user unassign/undo: never silently rebind when no explicit target was supplied.
    if (!hasExplicitTarget && wsCtx.metadata?.[WORKSPACE_META_KEYS.POOL_UNASSIGNED_BY_USER] === true) {
      return {
        status: "skipped",
        poolId: previousPoolId,
        poolName: previousPoolName,
        previousPoolId,
        previousPoolName,
        createdPool: false,
        migratedTasks: 0,
        cardAppended: false,
      };
    }

    const resolvedRepoId = nonEmptyString(input.repoId) ?? wsCtx.repoId;
    const resolvedCwd = nonEmptyString(input.cwd) ?? wsCtx.workspaceDirectory;
    const resolvedWorkspaceName = sanitizePoolName(input.workspaceName) ?? sanitizePoolName(wsCtx.workspaceName);
    const repoNameFromPaseo = sanitizePoolName(wsCtx.repoName) ?? cleanDirBasename(wsCtx.repoRootPath, deps.env);
    const gitRootName = await resolveGitWorktreeRepoName(resolvedCwd, deps.env);
    const cwdName = cleanDirBasename(resolvedCwd, deps.env);

    // When no explicit switch target was requested and the Space already has a valid pool binding, stay idempotent.
    if (!hasExplicitTarget && previousPool) {
      await syncWorkspaceMetadataSafe(paseoHost, workspaceId, {
        [WORKSPACE_META_KEYS.POOL_ID]: previousPool.id,
      });
      return {
        status: "already_bound",
        poolId: previousPool.id,
        poolName: previousPool.name,
        previousPoolId,
        previousPoolName,
        createdPool: false,
        migratedTasks: 0,
        cardAppended: false,
      };
    }

    // Internal / projectless managed directories stay unbound until explicitly assigned (real Git worktrees resolved via `.git` still proceed).
    if (
      !hasExplicitTarget
      && !resolvedRepoId
      && !gitRootName
      && (isInternalOrManagedPath(resolvedCwd, deps.env) || isPaseoWorktreePath(resolvedCwd, deps.env))
    ) {
      return {
        status: "skipped",
        poolId: previousPoolId,
        poolName: previousPoolName,
        previousPoolId,
        previousPoolName,
        createdPool: false,
        migratedTasks: 0,
        cardAppended: false,
      };
    }

    // 1. Target pool resolution priority: explicit poolId -> explicit name -> repoId -> cwd match.
    let matchedPool: Pool | null = null;
    if (explicitPoolId) {
      matchedPool = pools.find(pool => pool.id === explicitPoolId) ?? null;
      if (!matchedPool && !explicitName) {
        throw new Error(t("tree.poolMissing"));
      }
    }
    if (!matchedPool && explicitName) {
      matchedPool = findPoolByName(pools, explicitName);
    }
    if (!matchedPool && !hasExplicitTarget) {
      matchedPool =
        findUniquePoolByRepo(pools, resolvedRepoId)
        ?? findPoolByName(pools, repoNameFromPaseo)
        ?? findPoolByName(pools, gitRootName)
        ?? findPoolByName(pools, cwdName)
        ?? (resolvedRepoId ? findPoolByName(pools, resolvedWorkspaceName) : null);
    }

    // Explicit target resolves to the pool already bound to this Space.
    if (matchedPool && previousPool && matchedPool.id === previousPool.id) {
      await syncWorkspaceMetadataSafe(paseoHost, workspaceId, {
        [WORKSPACE_META_KEYS.POOL_ID]: previousPool.id,
        ...(hasExplicitTarget ? { [WORKSPACE_META_KEYS.POOL_UNASSIGNED_BY_USER]: null } : {}),
      });
      return {
        status: "already_bound",
        poolId: previousPool.id,
        poolName: previousPool.name,
        previousPoolId,
        previousPoolName,
        createdPool: false,
        migratedTasks: 0,
        cardAppended: false,
      };
    }

    // 2. Clean project name derivation when no existing pool matched.
    // Never synthesize a new project pool from an ad-hoc projectless chat title (`resolvedWorkspaceName`);
    // auto-creation requires an explicit target or a verified repository / non-managed directory name.
    const derivedName =
      matchedPool?.name
      ?? explicitName
      ?? repoNameFromPaseo
      ?? gitRootName
      ?? cwdName;

    if (!matchedPool && !derivedName) {
      return {
        status: "skipped",
        poolId: previousPoolId,
        poolName: previousPoolName,
        previousPoolId,
        previousPoolName,
        createdPool: false,
        migratedTasks: 0,
        cardAppended: false,
      };
    }

    const confidence = input.confidence ?? "high";
    const migrateTasks = input.migrateSpaceTasks !== false;
    const isSwitch = Boolean(previousPool && (!matchedPool || matchedPool.id !== previousPool.id));
    const shouldEmitCard = input.emitCard !== false && Boolean(input.paseo);
    const resolveAgent = async (): Promise<string | null> => {
      if (!shouldEmitCard) return null;
      const direct = nonEmptyString(input.agentId);
      if (direct) return direct;
      return findLatestInteractiveAgentId(input.paseo, workspaceId);
    };

    // 3. Low-confidence mid-session project switch -> emit proposal card without mutating persisted state.
    if (isSwitch && confidence === "low") {
      const cardKind: ProjectActionTimelineData["kind"] = matchedPool ? "switch_pool" : "create_and_switch_pool";
      const targetName = matchedPool?.name ?? derivedName!;
      const nowIso = new Date().toISOString();
      const actionId = randomUUID();
      const agentId = await resolveAgent();
      let cardAppended = false;
      if (shouldEmitCard) {
        if (agentId) {
          cardAppended = await emitProjectActionTimelineCard(paseoHost, agentId, {
            actionId,
            mode: "proposal",
            kind: cardKind,
            workspaceId,
            title: buildProjectActionCardTitle("proposal", cardKind, targetName),
            ...(input.reason ? { reason: input.reason.slice(0, 400) } : {}),
            targetPoolId: matchedPool?.id ?? null,
            targetPoolName: targetName,
            previousPoolId,
            previousPoolName,
            repoId: resolvedRepoId,
            migrateSpaceTasks: migrateTasks,
            migratedTasks: 0,
            at: nowIso,
          });
        }
        if (cardAppended) {
          await writePendingProjectAction(paseoHost, workspaceId, null);
        } else {
          await writePendingProjectAction(paseoHost, workspaceId, {
            kind: "confirm_switch_pool",
            targetPoolId: matchedPool?.id ?? null,
            targetPoolName: targetName,
            previousPoolId,
            previousPoolName,
            repoId: resolvedRepoId,
            reason: input.reason?.slice(0, 400) ?? "",
            createdAt: nowIso,
            actionId,
            mode: "proposal",
            cardKind,
            migrateSpaceTasks: migrateTasks,
            migratedTasks: 0,
          });
        }
      }
      return {
        status: "proposed",
        poolId: previousPoolId,
        poolName: previousPoolName,
        previousPoolId,
        previousPoolName,
        createdPool: false,
        migratedTasks: 0,
        cardAppended,
      };
    }

    // 4. High-confidence or unbound Space -> create/bind pool immediately, sync metadata, migrate unlocked tasks.
    const repoIdsToBind = [...new Set([...(input.repoIds ?? []), ...(resolvedRepoId ? [resolvedRepoId] : [])].map(s => s.trim()).filter(Boolean))];
    let targetPool: Pool;
    let createdPool = false;

    if (matchedPool) {
      targetPool = matchedPool;
      // Bind explicit extra repoIds onto an existing matched pool when caller supplied `input.repoIds`.
      if (input.repoIds && input.repoIds.length > 0 && input.repoIds.some(id => !matchedPool!.repoIds.includes(id))) {
        const latest = await deps.taxonomy.read();
        const fresh = latest.pools.find(p => p.id === matchedPool!.id);
        if (fresh) {
          const merged = [...new Set([...fresh.repoIds, ...input.repoIds])].slice(0, 20);
          const updated = await deps.taxonomy.write(latest.revision, value =>
            applyTaxonomyOperation(value, { type: "pool.update", id: fresh.id, repoIds: merged }),
          ).catch(() => null);
          if (updated) targetPool = updated.pools.find(p => p.id === fresh.id) ?? targetPool;
        }
      }
    } else {
      const ensured = await createOrFindPool(deps.taxonomy, {
        name: derivedName!,
        ...(input.color ? { color: input.color } : {}),
        repoIds: repoIdsToBind,
      });
      targetPool = ensured.pool;
      createdPool = ensured.created;
    }

    await deps.links.setSpaceProject(workspaceId, targetPool.id);
    await syncWorkspaceMetadataSafe(paseoHost, workspaceId, {
      [WORKSPACE_META_KEYS.POOL_ID]: targetPool.id,
      ...(hasExplicitTarget ? { [WORKSPACE_META_KEYS.POOL_UNASSIGNED_BY_USER]: null } : {}),
    });

    const migratedTasks = migrateTasks
      ? await migrateSpaceTasksToPool(deps, workspaceId, targetPool, {
          onlyFromPoolIds: isSwitch ? new Set<string | null>([previousPoolId, null]) : new Set<string | null>([null]),
        })
      : 0;

    deps.stateBus?.emit([workspaceId, "*"], "link");

    const cardKind: ProjectActionTimelineData["kind"] = isSwitch
      ? (createdPool ? "create_and_switch_pool" : "switch_pool")
      : (createdPool ? "auto_create_pool" : "auto_bind_pool");
    const pendingKind: PendingProjectActionPayload["kind"] = isSwitch
      ? "auto_switch_pool"
      : "auto_create_pool";
    const nowIso = new Date().toISOString();
    const actionId = randomUUID();
    const cardMigrateTasks = isSwitch ? migrateTasks : (migrateTasks && migratedTasks > 0);

    const agentId = await resolveAgent();
    let cardAppended = false;
    if (shouldEmitCard) {
      if (agentId) {
        cardAppended = await emitProjectActionTimelineCard(paseoHost, agentId, {
          actionId,
          mode: "applied",
          kind: cardKind,
          workspaceId,
          title: buildProjectActionCardTitle("applied", cardKind, targetPool.name),
          ...(input.reason ? { reason: input.reason.slice(0, 400) } : {}),
          targetPoolId: targetPool.id,
          targetPoolName: targetPool.name,
          previousPoolId,
          previousPoolName,
          repoId: resolvedRepoId,
          migrateSpaceTasks: cardMigrateTasks,
          migratedTasks,
          at: nowIso,
        });
      }
      if (cardAppended) {
        await writePendingProjectAction(paseoHost, workspaceId, null);
      } else {
        await writePendingProjectAction(paseoHost, workspaceId, {
          kind: pendingKind,
          targetPoolId: targetPool.id,
          targetPoolName: targetPool.name,
          previousPoolId,
          previousPoolName,
          repoId: resolvedRepoId,
          reason: input.reason?.slice(0, 400) ?? "",
          createdAt: nowIso,
          actionId,
          mode: "applied",
          cardKind,
          migrateSpaceTasks: cardMigrateTasks,
          migratedTasks,
        });
      }
    }

    const status: EnsureSpaceProjectResult["status"] = isSwitch
      ? (createdPool ? "created_and_switched" : "switched")
      : (createdPool ? "created_and_bound" : "bound");

    return {
      status,
      poolId: targetPool.id,
      poolName: targetPool.name,
      previousPoolId,
      previousPoolName,
      createdPool,
      migratedTasks,
      cardAppended,
    };
  });
}

/** Handles interactive 1-click action buttons (`confirm`, `undo`, `switch`, `dismiss`) on a project-action timeline card. */
export async function resolveSpaceProjectAction(
  deps: AutoProjectDeps,
  input: {
    workspaceId: string;
    operation: "confirm" | "undo" | "switch" | "dismiss";
    targetPoolId?: string | null;
    targetPoolName?: string;
    repoId?: string | null;
    previousPoolId?: string | null;
    migrateSpaceTasks?: boolean;
    paseo?: unknown;
  },
): Promise<{
  ok: true;
  workspaceId: string;
  poolId: string | null;
  poolName: string | null;
  createdPool: boolean;
  migratedTasks: number;
}> {
  const workspaceId = input.workspaceId.trim();
  if (!workspaceId) throw new Error(t("spaces.keyMissing"));

  const paseoHost = input.paseo as PaseoWorkspaceSyncHost | undefined;

  return enqueueWorkspaceOp(workspaceId, async () => {
    const migrateTasks = input.migrateSpaceTasks !== false;
    const currentTaxonomy = await deps.taxonomy.read();

    if (input.operation === "dismiss") {
      const currentPoolId = await deps.links.spaceProjectOf(workspaceId).catch(() => null);
      const currentPool = currentPoolId ? currentTaxonomy.pools.find(p => p.id === currentPoolId) ?? null : null;
      await writePendingProjectAction(paseoHost, workspaceId, null);
      return {
        ok: true,
        workspaceId,
        poolId: currentPool?.id ?? null,
        poolName: currentPool?.name ?? null,
        createdPool: false,
        migratedTasks: 0,
      };
    }

    if (input.operation === "undo") {
      const currentPoolId = await deps.links.spaceProjectOf(workspaceId).catch(() => null);
      const requestedPrev = nonEmptyString(input.previousPoolId);
      const prevPool = requestedPrev ? currentTaxonomy.pools.find(p => p.id === requestedPrev) ?? null : null;
      const restoredPoolId = prevPool?.id ?? null;
      const restoredPoolName = prevPool?.name ?? null;
      await deps.links.setSpaceProject(workspaceId, restoredPoolId);
      await syncWorkspaceMetadataSafe(paseoHost, workspaceId, {
        [WORKSPACE_META_KEYS.POOL_ID]: restoredPoolId,
        [WORKSPACE_META_KEYS.POOL_UNASSIGNED_BY_USER]: restoredPoolId === null ? true : null,
        [WORKSPACE_META_KEYS.PENDING_PROJECT_ACTION]: null,
      });
      const migratedTasks = input.migrateSpaceTasks === true && currentPoolId !== null && currentPoolId !== restoredPoolId
        ? await migrateSpaceTasksToPool(deps, workspaceId, prevPool, {
            onlyFromPoolIds: new Set<string | null>([currentPoolId]),
          })
        : 0;
      deps.stateBus?.emit([workspaceId, "*"], "link");
      return {
        ok: true,
        workspaceId,
        poolId: restoredPoolId,
        poolName: restoredPoolName,
        createdPool: false,
        migratedTasks,
      };
    }

    // confirm or switch
    const previousPoolId = await deps.links.spaceProjectOf(workspaceId).catch(() => null);
    const requestedPoolId = nonEmptyString(input.targetPoolId);
    const requestedName = sanitizePoolName(input.targetPoolName);
    const repoIds = nonEmptyString(input.repoId) ? [input.repoId!.trim()] : [];

    let targetPool: Pool | null = null;
    let createdPool = false;

    if (requestedPoolId) {
      targetPool = currentTaxonomy.pools.find(p => p.id === requestedPoolId) ?? null;
      if (!targetPool && input.operation === "switch") {
        throw new Error(t("tree.poolMissing"));
      }
    }

    if (!targetPool && requestedName) {
      const ensured = await createOrFindPool(deps.taxonomy, { name: requestedName, repoIds });
      targetPool = ensured.pool;
      createdPool = ensured.created;
    }

    if (!targetPool && input.operation === "confirm") {
      throw new Error(t("tree.poolMissing"));
    }

    const nextPoolId = targetPool?.id ?? null;
    const nextPoolName = targetPool?.name ?? null;

    await deps.links.setSpaceProject(workspaceId, nextPoolId);
    await syncWorkspaceMetadataSafe(paseoHost, workspaceId, {
      [WORKSPACE_META_KEYS.POOL_ID]: nextPoolId,
      [WORKSPACE_META_KEYS.POOL_UNASSIGNED_BY_USER]: nextPoolId === null ? true : null,
      [WORKSPACE_META_KEYS.PENDING_PROJECT_ACTION]: null,
    });
    const migratedTasks = migrateTasks
      ? await migrateSpaceTasksToPool(deps, workspaceId, targetPool, {
          onlyFromPoolIds: new Set<string | null>([previousPoolId, null]),
        })
      : 0;
    deps.stateBus?.emit([workspaceId, "*"], "link");

    return {
      ok: true,
      workspaceId,
      poolId: nextPoolId,
      poolName: nextPoolName,
      createdPool,
      migratedTasks,
    };
  });
}
