import { randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { z } from "zod";
import { t } from "../shared/i18n";
import {
  PROJECT_ACTION_TIMELINE_KIND,
  WORKSPACE_META_KEYS,
  projectActionTimelineSchema,
  spaceTaskStatsSchema,
  type ProjectActionTimelineData,
  type SpaceTaskStats,
} from "../shared/space-checklist-schema";
import { poolColorSchema, type Pool } from "../shared/taxonomy-schema";
import { keyFromDirectory } from "./canvas/paths";
import type { LinkStore } from "./links";
import type { WorkspaceStateBus } from "./state-bus";
import type { BoardStore } from "./store";
import { applyTaxonomyOperation, type TaxonomyStore } from "./taxonomy";
import { withTimeout } from "./timeout";

export type PoolColor = z.infer<typeof poolColorSchema>;

export interface AutoProjectDeps {
  taxonomy: TaxonomyStore;
  links: LinkStore;
  boards: BoardStore;
  launches?: { taskIdsForWorkspace(wsId: string): Promise<string[]> };
  stateBus?: WorkspaceStateBus;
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
]);

// i18n-ignore: placeholder workspace/chat titles filtered out during project name inference.
const PLACEHOLDER_WORKSPACE_NAME = /^(?:新对话|new chat|未命名(?:对话|工作区)?|untitled(?:\s+workspace)?|default)(?:\s*\d+)?$/i;
const SCRATCH_SLUG_PATTERN = /^(?:notes|design|tmp|temp|ws|worktree)-[a-f0-9]{6,}$/i;
const PASEO_WORKTREE_PATH = /[\\/]\.paseo[\\/]worktrees[\\/]/i;
const TMP_ROOT_PATH = /^(?:\/tmp|\/var\/tmp|\/private\/tmp)(?:[\\/]|$)/i;

/** Per-workspace in-process serialization queue preventing duplicate pools across concurrent hooks. */
const workspaceQueues = new Map<string, Promise<unknown>>();

function enqueueWorkspace<T>(workspaceId: string, fn: () => Promise<T>): Promise<T> {
  const key = workspaceId.trim();
  const prev = workspaceQueues.get(key) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  workspaceQueues.set(key, next);
  return next.finally(() => {
    if (workspaceQueues.get(key) === next) workspaceQueues.delete(key);
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function sanitizePoolName(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.replace(/\s+/g, " ").trim().slice(0, 60).trim();
  if (!cleaned) return null;
  if (PLACEHOLDER_WORKSPACE_NAME.test(cleaned)) return null;
  return cleaned;
}

function cleanDirBasename(dirPath: string | null | undefined): string | null {
  if (!dirPath) return null;
  const trimmed = dirPath.trim();
  if (!trimmed || trimmed === "/" || trimmed === "~") return null;
  if (trimmed.startsWith("pn:")) return null;
  const resolved = path.resolve(trimmed);
  if (resolved === path.resolve(homedir())) return null;
  if (TMP_ROOT_PATH.test(resolved)) return null;
  if (PASEO_WORKTREE_PATH.test(resolved)) return null;
  const base = path.basename(resolved).trim();
  if (!base || IGNORED_DIR_NAMES.has(base.toLowerCase()) || SCRATCH_SLUG_PATTERN.test(base)) return null;
  return sanitizePoolName(base);
}

/**
 * Resolves the main repository root directory name when `cwd` is a Git worktree
 * (where `<cwd>/.git` is a small text file pointing to `<repo>/.git/worktrees/<slug>`).
 */
async function resolveGitWorktreeRepoName(cwd: string | null | undefined): Promise<string | null> {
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
    return cleanDirBasename(repoRoot);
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
  };
  if (!isRecord(paseo)) return ctx;

  const absorbWorkspace = (raw: unknown) => {
    if (!isRecord(raw)) return;
    ctx.repoId ??= nonEmptyString(raw.projectId);
    ctx.repoName ??= nonEmptyString(raw.projectDisplayName);
    ctx.repoRootPath ??= nonEmptyString(raw.projectRootPath);
    ctx.workspaceDirectory ??= nonEmptyString(raw.workspaceDirectory) ?? nonEmptyString(raw.directory);
    ctx.workspaceName ??= nonEmptyString(raw.title) ?? nonEmptyString(raw.name);
  };

  try {
    const workspaces = isRecord(paseo.workspaces) ? paseo.workspaces : null;
    if (workspaces && typeof workspaces.ref === "function") {
      const ref = (workspaces.ref as (id: string) => unknown)(workspaceId);
      if (isRecord(ref)) {
        if (typeof ref.current === "function") absorbWorkspace((ref.current as () => unknown)());
        if (!ctx.repoId && typeof ref.refresh === "function") {
          const refreshed = await withTimeout(Promise.resolve((ref.refresh as () => unknown)()), 1_500).catch(() => null);
          absorbWorkspace(refreshed);
        }
      }
    }
    if ((!ctx.repoId || !ctx.repoName) && workspaces && typeof workspaces.list === "function") {
      const listed = (await withTimeout(
        Promise.resolve((workspaces.list as (arg: unknown) => unknown)({ page: { limit: 200 } })),
        1_500,
      ).catch(() => null)) as { entries?: unknown[] } | null;
      const found = Array.isArray(listed?.entries)
        ? listed!.entries.find(entry => isRecord(entry) && nonEmptyString(entry.id) === workspaceId)
        : undefined;
      absorbWorkspace(found);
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

async function migrateSpaceTasksToPool(
  deps: Pick<AutoProjectDeps, "boards" | "links" | "launches" | "stateBus">,
  workspaceId: string,
  targetPoolId: string | null,
  options?: { onlyFromPoolIds?: ReadonlySet<string | null> },
): Promise<number> {
  const [linkIndex, launchTaskIds] = await Promise.all([
    deps.links.snapshotIndex().catch(() => null),
    deps.launches ? deps.launches.taskIdsForWorkspace(workspaceId).catch(() => []) : Promise.resolve([]),
  ]);
  const taskIds = [...new Set([
    ...(linkIndex?.tasksBySpace.get(workspaceId) ?? []),
    ...launchTaskIds,
  ])];
  if (taskIds.length === 0) return 0;

  const allowedSources = options?.onlyFromPoolIds;
  let migrated = 0;
  for (const taskId of taskIds) {
    const found = await deps.boards.getItem(taskId).catch(() => null);
    if (!found) continue;
    const { projectId, item } = found;
    if (item.deletedAt !== null || item.kind === "prompt") continue;
    if (item.lockedFields?.includes("poolId")) continue;
    const currentItemPool = item.poolId ?? null;
    if (currentItemPool === targetPoolId) continue;
    if (allowedSources && !allowedSources.has(currentItemPool)) continue;

    try {
      await deps.boards.write({
        projectId,
        requestId: `auto-proj-mig-${randomUUID()}`,
        operation: {
          type: "update",
          id: item.id,
          expectedRevision: item.revision,
          fields: { poolId: targetPoolId },
        },
      });
      migrated += 1;
    } catch {
      /* Individual revision conflict must not fail the Space project switch */
    }
  }
  if (migrated > 0) {
    deps.stateBus?.emit([workspaceId, "*"], "board");
  }
  return migrated;
}

function buildActionCardTitle(
  mode: ProjectActionTimelineData["mode"],
  kind: ProjectActionTimelineData["kind"],
  targetPoolName: string,
): string {
  if (mode === "proposal") {
    if (kind === "create_and_switch_pool") return t("projectAction.proposalCreateSwitch", { name: targetPoolName }) || targetPoolName;
    return t("projectAction.proposalSwitch", { name: targetPoolName }) || targetPoolName;
  }
  if (kind === "auto_create_pool") return t("projectAction.appliedAutoCreate", { name: targetPoolName }) || targetPoolName;
  if (kind === "auto_bind_pool") return t("projectAction.appliedAutoBind", { name: targetPoolName }) || targetPoolName;
  if (kind === "create_and_switch_pool") return t("projectAction.appliedCreateSwitch", { name: targetPoolName }) || targetPoolName;
  return t("projectAction.appliedSwitch", { name: targetPoolName }) || targetPoolName;
}

async function appendProjectActionCard(
  paseo: unknown,
  agentId: string | null,
  data: ProjectActionTimelineData,
): Promise<boolean> {
  if (!agentId || !isRecord(paseo) || !isRecord(paseo.agents) || typeof paseo.agents.ref !== "function") {
    return false;
  }
  try {
    const handle = (paseo.agents.ref as (id: string) => unknown)(agentId);
    if (!isRecord(handle) || !isRecord(handle.timeline) || typeof handle.timeline.append !== "function") {
      return false;
    }
    const validated = projectActionTimelineSchema.parse(data);
    await (handle.timeline.append as (item: unknown) => Promise<unknown>)({
      type: "plugin",
      id: `project-action:${validated.actionId}`,
      kind: PROJECT_ACTION_TIMELINE_KIND,
      version: 1,
      data: validated,
    });
    return true;
  } catch {
    return false;
  }
}

/** Safely writes metadata keys to a Paseo workspace handle; swallows unsupported-host or transient errors. */
export async function syncWorkspaceMetadataSafe(
  paseo: unknown,
  workspaceId: string,
  patch: Record<string, unknown>,
): Promise<void> {
  const wsId = workspaceId.trim();
  if (!wsId || !isRecord(paseo) || !isRecord(paseo.workspaces) || typeof paseo.workspaces.ref !== "function") {
    return;
  }
  try {
    const handle = (paseo.workspaces.ref as (id: string) => unknown)(wsId);
    if (!isRecord(handle) || typeof handle.setMetadata !== "function") return;
    await (handle.setMetadata as (data: Record<string, unknown>) => unknown)(patch);
  } catch {
    /* Hosts without entityMetadata or transient errors must never break core persistence */
  }
}

/**
 * Tiered automatic Space -> logical project (pool) creation, binding, and mid-session switching.
 * - Unbound Space or `confidence === "high"`: applies immediately, syncs metadata, migrates unlocked Space tasks,
 *   and emits a 1-click undoable `mode: "applied"` timeline card when an agent is available.
 * - Already bound to a different project with `confidence === "low"`: makes zero mutations and emits a 1-click
 *   `mode: "proposal"` confirmation card instead.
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

  return enqueueWorkspace(workspaceId, async () => {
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
    const hasExplicitTarget = Boolean(explicitPoolId || explicitName);

    const resolvedRepoId = nonEmptyString(input.repoId) ?? wsCtx.repoId;
    const resolvedCwd = nonEmptyString(input.cwd) ?? wsCtx.workspaceDirectory;
    const resolvedWorkspaceName = sanitizePoolName(input.workspaceName) ?? sanitizePoolName(wsCtx.workspaceName);
    const repoNameFromPaseo = sanitizePoolName(wsCtx.repoName) ?? cleanDirBasename(wsCtx.repoRootPath);
    const gitRootName = await resolveGitWorktreeRepoName(resolvedCwd);
    const cwdName = cleanDirBasename(resolvedCwd);

    // When no explicit switch target was requested and the Space already has a valid pool binding, stay idempotent.
    if (!hasExplicitTarget && previousPool) {
      await syncWorkspaceMetadataSafe(input.paseo, workspaceId, {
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

    // 1. Target pool resolution priority: explicit poolId -> explicit name -> repoId -> cwd/workspaceName match.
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
        ?? findPoolByName(pools, resolvedWorkspaceName);
    }

    // Explicit target resolves to the pool already bound to this Space.
    if (matchedPool && previousPool && matchedPool.id === previousPool.id) {
      await syncWorkspaceMetadataSafe(input.paseo, workspaceId, {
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

    // 2. Clean project name derivation when no existing pool matched.
    const derivedName =
      matchedPool?.name
      ?? explicitName
      ?? repoNameFromPaseo
      ?? gitRootName
      ?? cwdName
      ?? resolvedWorkspaceName;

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
      const agentId = await resolveAgent();
      const cardAppended = await appendProjectActionCard(input.paseo, agentId, {
        actionId: randomUUID(),
        mode: "proposal",
        kind: cardKind,
        workspaceId,
        title: buildActionCardTitle("proposal", cardKind, targetName),
        ...(input.reason ? { reason: input.reason.slice(0, 400) } : {}),
        targetPoolId: matchedPool?.id ?? null,
        targetPoolName: targetName,
        previousPoolId,
        previousPoolName,
        repoId: resolvedRepoId,
        migrateSpaceTasks: migrateTasks,
        migratedTasks: 0,
        at: new Date().toISOString(),
      });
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
    await syncWorkspaceMetadataSafe(input.paseo, workspaceId, {
      [WORKSPACE_META_KEYS.POOL_ID]: targetPool.id,
    });

    const migratedTasks = isSwitch && migrateTasks
      ? await migrateSpaceTasksToPool(deps, workspaceId, targetPool.id, {
          onlyFromPoolIds: new Set<string | null>([previousPoolId, null]),
        })
      : 0;

    deps.stateBus?.emit([workspaceId, "*"], "link");

    const cardKind: ProjectActionTimelineData["kind"] = isSwitch
      ? (createdPool ? "create_and_switch_pool" : "switch_pool")
      : (createdPool ? "auto_create_pool" : "auto_bind_pool");

    const agentId = await resolveAgent();
    const cardAppended = await appendProjectActionCard(input.paseo, agentId, {
      actionId: randomUUID(),
      mode: "applied",
      kind: cardKind,
      workspaceId,
      title: buildActionCardTitle("applied", cardKind, targetPool.name),
      ...(input.reason ? { reason: input.reason.slice(0, 400) } : {}),
      targetPoolId: targetPool.id,
      targetPoolName: targetPool.name,
      previousPoolId,
      previousPoolName,
      repoId: resolvedRepoId,
      migrateSpaceTasks: isSwitch ? migrateTasks : false,
      migratedTasks,
      at: new Date().toISOString(),
    });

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

  return enqueueWorkspace(workspaceId, async () => {
    const migrateTasks = input.migrateSpaceTasks !== false;
    const currentTaxonomy = await deps.taxonomy.read();

    if (input.operation === "dismiss") {
      const currentPoolId = await deps.links.spaceProjectOf(workspaceId).catch(() => null);
      const currentPool = currentPoolId ? currentTaxonomy.pools.find(p => p.id === currentPoolId) ?? null : null;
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
      await syncWorkspaceMetadataSafe(input.paseo, workspaceId, {
        [WORKSPACE_META_KEYS.POOL_ID]: restoredPoolId,
      });
      const migratedTasks = input.migrateSpaceTasks === true && currentPoolId !== null && currentPoolId !== restoredPoolId
        ? await migrateSpaceTasksToPool(deps, workspaceId, restoredPoolId, {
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
      if (!targetPool && input.operation === "switch" && !requestedName) {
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
    await syncWorkspaceMetadataSafe(input.paseo, workspaceId, {
      [WORKSPACE_META_KEYS.POOL_ID]: nextPoolId,
    });
    const migratedTasks = migrateTasks
      ? await migrateSpaceTasksToPool(deps, workspaceId, nextPoolId, {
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

/**
 * Computes zero-polling Space task & design counts (merging `links.json` and launch journals)
 * and syncs them into `workspace.metadata[WORKSPACE_META_KEYS.TASK_STATS]`.
 */
export async function syncWorkspaceTaskStatsMetadata(
  deps: {
    boards: BoardStore;
    links: LinkStore;
    launches?: { taskIdsForWorkspace(wsId: string): Promise<string[]> };
    designs?: { statusForWorkspace(wsId: string, cwdKey?: string | null): Promise<{ count: number }> };
  },
  paseo: unknown,
  workspaceId: string,
  cwd?: string | null,
): Promise<SpaceTaskStats> {
  const wsId = workspaceId.trim();
  const cwdKey = cwd && !cwd.startsWith("pn:") ? keyFromDirectory(cwd) : null;

  const [linkIndex, launchTaskIds, designStatus] = await Promise.all([
    deps.links.snapshotIndex().catch(() => null),
    deps.launches ? deps.launches.taskIdsForWorkspace(wsId).catch(() => []) : Promise.resolve([]),
    deps.designs ? deps.designs.statusForWorkspace(wsId, cwdKey).catch(() => ({ count: 0 })) : Promise.resolve(null),
  ]);

  const taskIds = new Set<string>([
    ...(linkIndex?.tasksBySpace.get(wsId) ?? []),
    ...launchTaskIds,
  ]);

  let active = 0;
  let doing = 0;
  let done = 0;
  let inbox = 0;

  if (taskIds.size > 0) {
    const items = await Promise.all([...taskIds].map(id => deps.boards.getItem(id).catch(() => null)));
    for (const found of items) {
      if (!found) continue;
      const { item } = found;
      if (item.deletedAt !== null || item.kind === "prompt") continue;
      if (item.status === "doing") {
        doing += 1;
        active += 1;
      } else if (item.status === "todo") {
        active += 1;
      } else if (item.status === "done") {
        done += 1;
      } else if (item.status === "inbox") {
        inbox += 1;
      }
    }
  }

  const designCount = designStatus ? designStatus.count : (linkIndex?.designsBySpace.get(wsId)?.length ?? 0);
  const stats = spaceTaskStatsSchema.parse({
    active,
    doing,
    done,
    inbox,
    designs: designCount,
    updatedAt: new Date().toISOString(),
  });

  await syncWorkspaceMetadataSafe(paseo, wsId, {
    [WORKSPACE_META_KEYS.TASK_STATS]: stats,
  });

  return stats;
}
