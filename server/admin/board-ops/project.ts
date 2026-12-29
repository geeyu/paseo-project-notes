import { pmProjectInputSchema, type PmProjectInput } from "../../../shared/admin-contract";
import { PoolService } from "../../services/pool-service";
import { SpaceBindingService } from "../../services/space-binding-service";
import {
  AdminError,
  assertWritableActor,
  triggerTaskStatsSync,
  type AdminContext,
  type AdminRuntime,
} from "../read-queries";

/** Thin MCP/Admin adapter delegating `pm_project` mutations to `PoolService` and `SpaceBindingService`. */
export async function mutateProject(runtime: AdminRuntime, raw: PmProjectInput, ctx: AdminContext = {}) {
  assertWritableActor(ctx, "projects");
  const input = pmProjectInputSchema.parse(raw);

  if (input.action === "ensure_space") {
    const workspaceId = input.workspaceId ?? ctx.workspaceId ?? null;
    if (!workspaceId) {
      throw new AdminError("VALIDATION_ERROR", "ensure_space requires workspaceId (or an active Paseo Space)");
    }
    let wsRepoId: string | null = input.repoIds?.[0] ?? null;
    let wsName: string | null = null;
    let wsCwd: string | null = workspaceId === ctx.workspaceId ? (ctx.cwd ?? null) : null;
    if (!wsRepoId || !wsName || !wsCwd) {
      const live = await runtime.loadWorkspaces().catch(() => []);
      const hit = live.find(w => w.workspaceId === workspaceId && w.status !== "internal" && w.status !== "archived");
      if (hit) {
        wsRepoId ??= hit.projectId ?? null;
        wsName ??= hit.name ?? null;
        wsCwd ??= hit.cwd ?? null;
      }
    }
    const spaceBinding = new SpaceBindingService({
      boards: runtime.boards,
      taxonomy: runtime.taxonomy,
      links: runtime.links,
      launches: runtime.launches,
      stateBus: runtime.stateBus,
      outbox: runtime.outbox,
      env: runtime.env,
      onHostObserved: runtime.onHostObserved,
    });
    const result = await spaceBinding.ensureSpaceProject({
      workspaceId,
      ...(input.poolId !== undefined ? { poolId: input.poolId } : {}),
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.color !== undefined ? { color: input.color } : {}),
      ...(wsRepoId ? { repoId: wsRepoId } : {}),
      ...(input.repoIds ? { repoIds: input.repoIds } : {}),
      ...(wsName ? { workspaceName: wsName } : {}),
      ...(wsCwd ? { cwd: wsCwd } : {}),
      confidence: input.confidence,
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
      migrateSpaceTasks: input.migrateSpaceTasks,
      agentId: ctx.agentId ?? null,
      emitCard: true,
      paseo: ctx.paseo,
    });
    triggerTaskStatsSync(runtime, ctx, [workspaceId]);
    const latestTax = result.poolId ? await runtime.taxonomy.read().catch(() => null) : null;
    const targetPool = result.poolId ? latestTax?.pools.find(p => p.id === result.poolId) : undefined;
    return { ...result, project: targetPool ?? undefined };
  }

  const poolService = new PoolService({
    boards: runtime.boards,
    taxonomy: runtime.taxonomy,
    links: runtime.links,
    spaces: runtime.spaces,
    stateBus: runtime.stateBus,
    outbox: runtime.outbox,
    env: runtime.env,
    onHostObserved: runtime.onHostObserved,
    onPoolDeleted: runtime.onPoolDeleted,
    onPoolUpdated: runtime.onPoolUpdated,
  });

  if (input.action === "create") {
    return poolService.createPool({
      name: input.name,
      ...(input.color ? { color: input.color } : {}),
      ...(input.repoIds ? { repoIds: input.repoIds } : {}),
      loadRepos: runtime.loadRepos,
    });
  }
  if (input.action === "update") {
    return poolService.updatePool({
      id: input.id,
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.color !== undefined ? { color: input.color } : {}),
      ...(input.repoIds !== undefined ? { repoIds: input.repoIds } : {}),
      loadRepos: runtime.loadRepos,
      paseo: ctx.paseo,
    });
  }
  return poolService.deletePool({
    id: input.id,
    paseo: ctx.paseo,
  });
}
