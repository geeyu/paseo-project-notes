import type { DatabaseSync } from "node:sqlite";
import { INBOX_PROJECT_ID } from "../../shared/schema";
import { WORKSPACE_META_KEYS } from "../../shared/space-checklist-schema";
import type { Pool, Taxonomy, TaxonomyOperation } from "../../shared/taxonomy-schema";
import { t } from "../../shared/text";
import { checkPoolDeletable, cleanupDeletedPoolData } from "../admin/board-ops/helpers";
import { AdminError } from "../admin/read-queries/helpers";
import { invalidateDaemonWorkspaceCache } from "../daemon-rpc";
import type { LinkStore } from "../links";
import type { TransactionalOutbox } from "../outbox";
import type { SpaceStore } from "../space-store";
import type { WorkspaceStateBus } from "../state-bus";
import { pluginDataRoot, type BoardStore } from "../store";
import { applyTaxonomyOperation, type TaxonomyStore } from "../taxonomy";
import { enqueueUnifiedDbWrite, openUnifiedDb, registerAfterCommit, unifiedDbPath, withUnifiedTx } from "../unified-db";
import {
  OUTBOX_KIND_WORKSPACE_SYNC_METADATA,
  syncWorkspaceMetadataSafe,
  type PaseoWorkspaceSyncHost,
} from "../workspace-sync";

export interface PoolServiceDeps {
  boards: BoardStore;
  taxonomy: TaxonomyStore;
  links: LinkStore;
  spaces?: Pick<SpaceStore, "update">;
  stateBus?: WorkspaceStateBus;
  outbox?: Pick<TransactionalOutbox, "enqueue">;
  db?: DatabaseSync;
  rootDir?: string;
  env?: Record<string, string | undefined>;
  onHostObserved?: (paseo: unknown, workspaceId?: string | null) => void;
  onPoolDeleted?: (poolId: string, paseo?: unknown) => Promise<void>;
  onPoolUpdated?: (poolId: string, repoIds: readonly string[], paseo?: unknown) => Promise<void>;
}

/**
 * Unified Project/Pool Application Service converging UI (`writeTaxonomyRpc`) and
 * MCP/Agent Admin (`pm_project` create/update/delete) with identical repo validation,
 * pre-delete guards, Space/Design cleanup, and Transactional Outbox metadata projections.
 */
export class PoolService {
  constructor(private readonly deps: PoolServiceDeps) {}

  private env(): Record<string, string | undefined> {
    return this.deps.env ?? process.env;
  }

  private async validateReposExist(
    repoIds: readonly string[] | undefined,
    loadRepos: (() => Promise<ReadonlyArray<{ id: string }> | null>) | undefined,
    asAdminError: boolean,
  ): Promise<void> {
    if (!repoIds || repoIds.length === 0 || !loadRepos) return;
    const listed = await loadRepos().catch(() => null);
    if (listed === null) return;
    const valid = new Set(listed.map(repo => repo.id));
    if (repoIds.some(repoId => !valid.has(repoId))) {
      const msg = t("tree.repoMissing");
      if (asAdminError) throw new AdminError("VALIDATION_ERROR", msg);
      throw new Error(msg);
    }
  }

  private async syncDeletedPoolSpaces(
    affectedSpaces: readonly string[],
    paseo: unknown,
    extraBroadcasts: ReadonlyArray<"board" | "design" | "taxonomy"> = [],
    options?: { alreadyEnqueued?: ReadonlySet<string>; alreadyEmittedLink?: boolean },
  ): Promise<void> {
    const cleanSpaces = [...new Set(affectedSpaces.filter(ws => ws && ws !== "*"))];
    const remainingSpaces = cleanSpaces.filter(wsId => !options?.alreadyEnqueued?.has(wsId));
    for (const wsId of cleanSpaces) invalidateDaemonWorkspaceCache(wsId);

    const shouldEmitLink = !options?.alreadyEmittedLink || remainingSpaces.length > 0;
    const emitAll = () => {
      if (shouldEmitLink) {
        this.deps.stateBus?.emit(cleanSpaces.length > 0 ? [...cleanSpaces, "*"] : "*", "link");
      }
      for (const kind of extraBroadcasts) {
        this.deps.stateBus?.emit("*", kind);
      }
    };

    if (paseo && this.deps.outbox && remainingSpaces.length > 0) {
      for (const wsId of remainingSpaces) this.deps.onHostObserved?.(paseo, wsId);
      try {
        const env = this.env();
        const dataRoot = this.deps.rootDir ?? pluginDataRoot(env);
        const dbPath = unifiedDbPath(dataRoot, env);
        await enqueueUnifiedDbWrite(dbPath, async () => {
          const db = this.deps.db ?? openUnifiedDb(dataRoot, env);
          withUnifiedTx(db, () => {
            for (const wsId of remainingSpaces) {
              this.deps.outbox!.enqueue(
                OUTBOX_KIND_WORKSPACE_SYNC_METADATA,
                { workspaceId: wsId, patch: { [WORKSPACE_META_KEYS.POOL_ID]: null } },
                { dedupeKey: `${OUTBOX_KIND_WORKSPACE_SYNC_METADATA}:pool_clear:${wsId}`, db },
              );
            }
            registerAfterCommit(db, emitAll);
          });
        });
        return;
      } catch {
        // Fall through to direct best-effort metadata clear + emit.
      }
    }

    if (paseo && remainingSpaces.length > 0) {
      for (const wsId of remainingSpaces) {
        void syncWorkspaceMetadataSafe(paseo as PaseoWorkspaceSyncHost, wsId, {
          [WORKSPACE_META_KEYS.POOL_ID]: null,
        }).catch(() => undefined);
      }
    }
    emitAll();
  }

  /** Executes a UI `writeTaxonomyRpc` operation with repo validation, pre-delete checks, and single-tx outbox sync. */
  async applyTaxonomyWrite(input: {
    expectedRevision: number;
    operation: TaxonomyOperation;
    legacyPools?: () => Promise<Array<{ id: string; name: string }>>;
    loadRepos?: () => Promise<ReadonlyArray<{ id: string }> | null>;
    paseo?: unknown;
  }): Promise<Taxonomy> {
    const current = await this.deps.taxonomy.read(input.legacyPools);
    const { operation } = input;

    let preDeleteAffectedSpaces: string[] = [];
    if (operation.type === "pool.delete") {
      const check = await checkPoolDeletable({
        poolId: operation.id,
        boards: this.deps.boards,
        links: this.deps.links,
        env: this.env(),
      });
      if (!check.deletable) throw new Error(`PROJECT_IN_USE: ${t("tree.poolInUse")}`);
      preDeleteAffectedSpaces = check.affectedSpaces;
    }
    if (operation.type === "pool.update" && operation.repoIds) {
      await this.validateReposExist(operation.repoIds, input.loadRepos, false);
    }

    const isInitialSeedCreate =
      operation.type === "pool.create"
      && input.expectedRevision === 0
      && current.revision === 1
      && current.pools.every(p => p.id === INBOX_PROJECT_ID);
    const expectedRevision = isInitialSeedCreate ? current.revision : input.expectedRevision;

    const preDeleteClean = [...new Set(preDeleteAffectedSpaces.filter(ws => ws && ws !== "*"))];
    const enqueuedInTx = new Set<string>();
    let emittedLinkInTx = false;
    let emittedTaxonomyInTx = false;

    const written = await this.deps.taxonomy.write(
      expectedRevision,
      value => applyTaxonomyOperation(value, operation),
      {
        inTx: db => {
          if (operation.type === "pool.delete") {
            if (input.paseo && this.deps.outbox && preDeleteClean.length > 0) {
              for (const wsId of preDeleteClean) {
                this.deps.onHostObserved?.(input.paseo, wsId);
                this.deps.outbox.enqueue(
                  OUTBOX_KIND_WORKSPACE_SYNC_METADATA,
                  { workspaceId: wsId, patch: { [WORKSPACE_META_KEYS.POOL_ID]: null } },
                  { dedupeKey: `${OUTBOX_KIND_WORKSPACE_SYNC_METADATA}:pool_clear:${wsId}`, db },
                );
                enqueuedInTx.add(wsId);
              }
            }
            registerAfterCommit(db, () => {
              emittedLinkInTx = true;
              for (const wsId of preDeleteClean) invalidateDaemonWorkspaceCache(wsId);
              this.deps.stateBus?.emit(preDeleteClean.length > 0 ? [...preDeleteClean, "*"] : "*", "link");
            });
          } else {
            registerAfterCommit(db, () => {
              emittedTaxonomyInTx = true;
              this.deps.stateBus?.emit("*", "taxonomy");
            });
          }
        },
      },
    );

    if (operation.type === "pool.delete") {
      const cleaned = await cleanupDeletedPoolData({
        poolId: operation.id,
        boards: this.deps.boards,
        links: this.deps.links,
        env: this.env(),
      });
      if (this.deps.onPoolDeleted) {
        await this.deps.onPoolDeleted(operation.id, input.paseo);
      }
      const affectedSpaces = [...new Set([...preDeleteAffectedSpaces, ...cleaned.affectedSpaces])];
      const extraBroadcasts: Array<"board" | "design" | "taxonomy"> = ["taxonomy"];
      if (cleaned.clearedTasks > 0) extraBroadcasts.push("board");
      if (cleaned.clearedDesigns > 0) extraBroadcasts.push("design");
      await this.syncDeletedPoolSpaces(affectedSpaces, input.paseo, extraBroadcasts, {
        alreadyEnqueued: enqueuedInTx,
        alreadyEmittedLink: emittedLinkInTx,
      });
    } else if (operation.type === "pool.update" && operation.repoIds) {
      if (this.deps.onPoolUpdated) {
        await this.deps.onPoolUpdated(operation.id, operation.repoIds, input.paseo);
      }
      if (!emittedTaxonomyInTx) this.deps.stateBus?.emit("*", "taxonomy");
    } else if (!emittedTaxonomyInTx) {
      this.deps.stateBus?.emit("*", "taxonomy");
    }
    return written;
  }

  /** Creates a logical project (pool) for MCP/Agent Admin with identical repo existence validation. */
  async createPool(input: {
    name: string;
    color?: Pool["color"];
    repoIds?: readonly string[];
    loadRepos?: () => Promise<ReadonlyArray<{ id: string }> | null>;
  }): Promise<{ project: Pool; revision: number }> {
    await this.validateReposExist(input.repoIds, input.loadRepos, true);
    const current = await this.deps.taxonomy.read();
    let createdId = "";
    let emittedInTx = false;
    const next = await this.deps.taxonomy.write(
      current.revision,
      value => {
        const afterCreate = applyTaxonomyOperation(value, {
          type: "pool.create",
          name: input.name,
          ...(input.color ? { color: input.color } : {}),
        });
        const created = afterCreate.pools.find(p => !value.pools.some(old => old.id === p.id)) ?? afterCreate.pools.at(-1)!;
        createdId = created.id;
        return input.repoIds?.length
          ? applyTaxonomyOperation(afterCreate, { type: "pool.update", id: created.id, repoIds: [...input.repoIds] })
          : afterCreate;
      },
      {
        inTx: db => {
          registerAfterCommit(db, () => {
            emittedInTx = true;
            this.deps.stateBus?.emit("*", "taxonomy");
          });
        },
      },
    );
    const finalPool = next.pools.find(p => p.id === createdId) ?? next.pools.at(-1)!;
    if (!emittedInTx) this.deps.stateBus?.emit("*", "taxonomy");
    return { project: finalPool, revision: next.revision };
  }

  /** Updates a logical project (pool) for MCP/Agent Admin with identical repo existence validation. */
  async updatePool(input: {
    id: string;
    name?: string;
    color?: Pool["color"];
    repoIds?: readonly string[];
    loadRepos?: () => Promise<ReadonlyArray<{ id: string }> | null>;
    paseo?: unknown;
  }): Promise<{ project: Pool | undefined; revision: number }> {
    const current = await this.deps.taxonomy.read();
    if (!current.pools.some(p => p.id === input.id)) {
      throw new AdminError("NOT_FOUND", `Project not found: ${input.id}`);
    }
    await this.validateReposExist(input.repoIds, input.loadRepos, true);
    let emittedInTx = false;
    const next = await this.deps.taxonomy.write(
      current.revision,
      value =>
        applyTaxonomyOperation(value, {
          type: "pool.update",
          id: input.id,
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.color !== undefined ? { color: input.color } : {}),
          ...(input.repoIds !== undefined ? { repoIds: [...input.repoIds] } : {}),
        }),
      {
        inTx: db => {
          registerAfterCommit(db, () => {
            emittedInTx = true;
            this.deps.stateBus?.emit("*", "taxonomy");
          });
        },
      },
    );
    if (input.repoIds !== undefined && this.deps.onPoolUpdated) {
      await this.deps.onPoolUpdated(input.id, input.repoIds, input.paseo).catch(() => undefined);
    }
    if (!emittedInTx) this.deps.stateBus?.emit("*", "taxonomy");
    return { project: next.pools.find(p => p.id === input.id), revision: next.revision };
  }

  /** Deletes a logical project (pool) for MCP/Agent Admin after enforcing `checkPoolDeletable`. */
  async deletePool(input: {
    id: string;
    paseo?: unknown;
  }): Promise<{ deleted: string; revision: number; project?: Pool }> {
    const current = await this.deps.taxonomy.read();
    if (!current.pools.some(p => p.id === input.id)) {
      throw new AdminError("NOT_FOUND", `Project not found: ${input.id}`);
    }
    const check = await checkPoolDeletable({
      poolId: input.id,
      boards: this.deps.boards,
      links: this.deps.links,
      env: this.env(),
    });
    if (!check.deletable) {
      throw new AdminError("PROJECT_IN_USE", `Project ${input.id} still has active tasks or linked designs`);
    }
    const preDeleteClean = [...new Set(check.affectedSpaces.filter(ws => ws && ws !== "*"))];
    const enqueuedInTx = new Set<string>();
    let emittedLinkInTx = false;

    const next = await this.deps.taxonomy.write(
      current.revision,
      value => applyTaxonomyOperation(value, { type: "pool.delete", id: input.id }),
      {
        inTx: db => {
          if (input.paseo && this.deps.outbox && preDeleteClean.length > 0) {
            for (const wsId of preDeleteClean) {
              this.deps.onHostObserved?.(input.paseo, wsId);
              this.deps.outbox.enqueue(
                OUTBOX_KIND_WORKSPACE_SYNC_METADATA,
                { workspaceId: wsId, patch: { [WORKSPACE_META_KEYS.POOL_ID]: null } },
                { dedupeKey: `${OUTBOX_KIND_WORKSPACE_SYNC_METADATA}:pool_clear:${wsId}`, db },
              );
              enqueuedInTx.add(wsId);
            }
          }
          registerAfterCommit(db, () => {
            emittedLinkInTx = true;
            for (const wsId of preDeleteClean) invalidateDaemonWorkspaceCache(wsId);
            this.deps.stateBus?.emit(preDeleteClean.length > 0 ? [...preDeleteClean, "*"] : "*", "link");
          });
        },
      },
    );
    const cleanup = await cleanupDeletedPoolData({
      poolId: input.id,
      boards: this.deps.boards,
      links: this.deps.links,
      env: this.env(),
    });
    const affectedSpaces = [...new Set([...check.affectedSpaces, ...cleanup.affectedSpaces])];
    if (this.deps.onPoolDeleted) {
      await this.deps.onPoolDeleted(input.id, input.paseo).catch(() => undefined);
    } else if (this.deps.spaces) {
      await this.deps.spaces.update(file => {
        for (const [key, entry] of Object.entries(file.entries)) {
          if (key === `pool:${input.id}` || entry.poolId === input.id) {
            delete file.entries[key];
          }
        }
      }).catch(() => undefined);
    }
    const extraBroadcasts: Array<"board" | "design" | "taxonomy"> = ["taxonomy"];
    if (cleanup.clearedTasks > 0) extraBroadcasts.push("board");
    if (cleanup.clearedDesigns > 0) extraBroadcasts.push("design");
    await this.syncDeletedPoolSpaces(affectedSpaces, input.paseo, extraBroadcasts, {
      alreadyEnqueued: enqueuedInTx,
      alreadyEmittedLink: emittedLinkInTx,
    });
    return { deleted: input.id, revision: next.revision };
  }
}
