import { pmProjectInputSchema, type PmProjectInput } from "../../../shared/admin-contract";
import { WORKSPACE_META_KEYS } from "../../../shared/space-checklist-schema";
import { ensureSpaceProject } from "../../auto-project";
import { applyTaxonomyOperation } from "../../taxonomy";
import { syncWorkspaceMetadataSafe } from "../../workspace-sync";
import {
  AdminError,
  assertWritableActor,
  triggerTaskStatsSync,
  type AdminContext,
  type AdminRuntime,
} from "../read-queries";
import { checkPoolDeletable, cleanupDeletedPoolData } from "./helpers";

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
    const result = await ensureSpaceProject(
      {
        taxonomy: runtime.taxonomy,
        links: runtime.links,
        boards: runtime.boards,
        ...(runtime.launches ? { launches: runtime.launches } : {}),
        stateBus: runtime.stateBus,
        env: runtime.env,
      },
      {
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
      },
    );
    triggerTaskStatsSync(runtime, ctx, [workspaceId]);
    const latestTax = result.poolId ? await runtime.taxonomy.read().catch(() => null) : null;
    const targetPool = result.poolId ? latestTax?.pools.find(p => p.id === result.poolId) : undefined;
    return { ...result, project: targetPool ?? undefined };
  }

  const current = await runtime.taxonomy.read();
  if (input.action === "create") {
    let createdId = "";
    const next = await runtime.taxonomy.write(current.revision, value => {
      const afterCreate = applyTaxonomyOperation(value, { type: "pool.create", name: input.name, ...(input.color ? { color: input.color } : {}) });
      const created = afterCreate.pools.find(p => !value.pools.some(old => old.id === p.id)) ?? afterCreate.pools.at(-1)!;
      createdId = created.id;
      return input.repoIds?.length
        ? applyTaxonomyOperation(afterCreate, { type: "pool.update", id: created.id, repoIds: input.repoIds })
        : afterCreate;
    });
    const finalPool = next.pools.find(p => p.id === createdId) ?? next.pools.at(-1)!;
    runtime.stateBus?.emit("*", "board");
    return { project: finalPool, revision: next.revision };
  }
  if (input.action === "update") {
    if (!current.pools.some(p => p.id === input.id)) throw new AdminError("NOT_FOUND", `Project not found: ${input.id}`);
    const next = await runtime.taxonomy.write(current.revision, value =>
      applyTaxonomyOperation(value, {
        type: "pool.update",
        id: input.id,
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.color !== undefined ? { color: input.color } : {}),
        ...(input.repoIds !== undefined ? { repoIds: input.repoIds } : {}),
      }),
    );
    if (input.repoIds !== undefined && runtime.onPoolUpdated) {
      await runtime.onPoolUpdated(input.id, input.repoIds, ctx.paseo).catch(() => undefined);
    }
    runtime.stateBus?.emit("*", "board");
    return { project: next.pools.find(p => p.id === input.id), revision: next.revision };
  }
  // delete
  if (!current.pools.some(p => p.id === input.id)) throw new AdminError("NOT_FOUND", `Project not found: ${input.id}`);
  const check = await checkPoolDeletable({
    poolId: input.id,
    boards: runtime.boards,
    links: runtime.links,
    env: runtime.env,
  });
  if (!check.deletable) {
    throw new AdminError("PROJECT_IN_USE", `Project ${input.id} still has active tasks or linked designs`);
  }
  const next = await runtime.taxonomy.write(current.revision, value =>
    applyTaxonomyOperation(value, { type: "pool.delete", id: input.id }),
  );
  const cleanup = await cleanupDeletedPoolData({
    poolId: input.id,
    boards: runtime.boards,
    links: runtime.links,
    env: runtime.env,
  });
  const affectedSpaces = [...new Set([...check.affectedSpaces, ...cleanup.affectedSpaces])];
  if (ctx.paseo && affectedSpaces.length > 0) {
    for (const wsId of affectedSpaces) {
      void syncWorkspaceMetadataSafe(ctx.paseo, wsId, { [WORKSPACE_META_KEYS.POOL_ID]: null }).catch(() => undefined);
    }
  }
  if (runtime.onPoolDeleted) {
    await runtime.onPoolDeleted(input.id, ctx.paseo).catch(() => undefined);
  } else {
    await runtime.spaces.update(file => {
      for (const [key, entry] of Object.entries(file.entries)) {
        if (key === `pool:${input.id}` || entry.poolId === input.id) {
          delete file.entries[key];
        }
      }
    }).catch(() => undefined);
  }
  runtime.stateBus?.emit(affectedSpaces.length > 0 ? [...affectedSpaces, "*"] : "*", "link");
  if (cleanup.clearedTasks > 0) runtime.stateBus?.emit("*", "board");
  if (cleanup.clearedDesigns > 0) runtime.stateBus?.emit("*", "design");
  return { deleted: input.id, revision: next.revision };
}
