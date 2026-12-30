import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { LRUCache } from "lru-cache";
import {
  EMPTY_LINKS,
  isValidLinkEndpoints,
  linkEdgeId,
  linkEdgeSchema,
  type LinkEdge,
  type LinkEntityType,
  type LinkRelation,
  type LinkRole,
  type LinksFile,
} from "../shared/links";
import { pluginDataRoot } from "./store/schema";
import {
  bumpMetaRevision,
  enqueueUnifiedDbWrite,
  getMetaWithUpdatedAt,
  isInUnifiedTx,
  openUnifiedDb,
  recordDomainEvent,
  registerAfterCommit,
  unifiedDbPath,
  withUnifiedTx,
} from "./unified-db";

const MAX_LINK_EDGES = 20_000;
const LINKS_REVISION_KEY = "links_revision";
const SPACES_REVISION_KEY = "spaces_revision";

const cachedLinks = new LRUCache<string, { cacheKey: string; file: LinksFile; index: LinkIndex }>({ max: 32 });

/** Generates a stable decoupled design folder key (`dsn-<8hex>`), independent of tasks or workspaces. */
export function generateDesignKey(): string {
  return `dsn-${randomBytes(4).toString("hex")}`;
}

export function linksFilePath(env: Record<string, string | undefined> = process.env): string {
  return path.join(pluginDataRoot(env), "links.json");
}

export interface LinkFilter {
  relation?: LinkRelation;
  fromType?: LinkEntityType;
  fromId?: string;
  toType?: LinkEntityType;
  toId?: string;
}

export interface UpsertLinkInput {
  relation: LinkRelation;
  fromType: LinkEntityType;
  fromId: string;
  toType: LinkEntityType;
  toId: string;
  role?: LinkRole;
  agentId?: string;
}

interface EntityLinkRow {
  id: string;
  relation: string;
  from_type: string;
  from_id: string;
  to_type: string;
  to_id: string;
  role: string | null;
  agent_id: string | null;
  created_at: string;
  updated_at: string;
}

function rowToEdge(row: EntityLinkRow): LinkEdge {
  return {
    id: row.id,
    relation: row.relation as LinkRelation,
    fromType: row.from_type as LinkEntityType,
    fromId: row.from_id,
    toType: row.to_type as LinkEntityType,
    toId: row.to_id,
    ...(row.role ? { role: row.role as LinkRole } : {}),
    ...(row.agent_id ? { agentId: row.agent_id } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function readAllEdgesFromDb(db: DatabaseSync): LinkEdge[] {
  const rows = db
    .prepare(
      `SELECT id, relation, from_type, from_id, to_type, to_id, role, agent_id, created_at, updated_at
       FROM entity_links
       ORDER BY rowid ASC`,
    )
    .all() as unknown as EntityLinkRow[];
  return rows.map(rowToEdge);
}

function countEdgesInDb(db: DatabaseSync): number {
  const row = db.prepare("SELECT COUNT(*) AS cnt FROM entity_links").get() as { cnt: number } | undefined;
  return Number(row?.cnt ?? 0);
}

/**
 * Atomically keeps `workspaces.pool_id` (and `payload_json.poolId` for managed Space entries)
 * synchronized with `entity_links` `space_project` mutations inside the active SQLite transaction.
 */
function syncWorkspacePoolIdInTx(
  db: DatabaseSync,
  workspaceId: string,
  poolId: string | null,
  nowIso: string,
): void {
  const existing = db
    .prepare("SELECT space_key, pool_id, payload_json FROM workspaces WHERE workspace_id = ?")
    .get(workspaceId) as { space_key: string | null; pool_id: string | null; payload_json: string | null } | undefined;

  if (poolId !== null) {
    if (!existing) {
      db.prepare(
        `INSERT INTO workspaces (workspace_id, pool_id, state, created_at, updated_at)
         VALUES (?, ?, 'active', ?, ?)`,
      ).run(workspaceId, poolId, nowIso, nowIso);
      return;
    }
    let nextPayloadJson = existing.payload_json;
    let payloadChanged = false;
    if (existing.payload_json) {
      try {
        const parsed = JSON.parse(existing.payload_json) as Record<string, unknown>;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && parsed.poolId !== poolId) {
          parsed.poolId = poolId;
          parsed.updatedAt = nowIso;
          nextPayloadJson = JSON.stringify(parsed);
          payloadChanged = true;
        }
      } catch {
        /* preserve unreadable payload_json */
      }
    }
    if (existing.pool_id !== poolId || payloadChanged) {
      db.prepare(
        "UPDATE workspaces SET pool_id = ?, payload_json = ?, updated_at = ? WHERE workspace_id = ?",
      ).run(poolId, nextPayloadJson, nowIso, workspaceId);
      if (existing.space_key !== null) {
        bumpMetaRevision(db, SPACES_REVISION_KEY, nowIso);
      }
    }
    return;
  }

  if (!existing) return;
  let nextPayloadJson = existing.payload_json;
  let payloadChanged = false;
  if (existing.payload_json) {
    try {
      const parsed = JSON.parse(existing.payload_json) as Record<string, unknown>;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && parsed.poolId != null) {
        delete parsed.poolId;
        parsed.updatedAt = nowIso;
        nextPayloadJson = JSON.stringify(parsed);
        payloadChanged = true;
      }
    } catch {
      /* preserve unreadable payload_json */
    }
  }
  if (existing.pool_id !== null || payloadChanged) {
    db.prepare(
      "UPDATE workspaces SET pool_id = NULL, payload_json = ?, updated_at = ? WHERE workspace_id = ?",
    ).run(nextPayloadJson, nowIso, workspaceId);
    if (existing.space_key !== null) {
      bumpMetaRevision(db, SPACES_REVISION_KEY, nowIso);
    }
  }
}

function buildFilterWhere(filter: LinkFilter): { clause: string; params: string[] } {
  const parts: string[] = [];
  const params: string[] = [];
  if (filter.relation) {
    parts.push("relation = ?");
    params.push(filter.relation);
  }
  if (filter.fromType) {
    parts.push("from_type = ?");
    params.push(filter.fromType);
  }
  if (filter.fromId) {
    parts.push("from_id = ?");
    params.push(filter.fromId);
  }
  if (filter.toType) {
    parts.push("to_type = ?");
    params.push(filter.toType);
  }
  if (filter.toId) {
    parts.push("to_id = ?");
    params.push(filter.toId);
  }
  return { clause: parts.join(" AND "), params };
}

/**
 * First-class relation graph backed directly by the normalized `entity_links` SQLite WAL v2 table
 * (`boards.sqlite`), with DB-enforced single-project cardinality (`uq_entity_links_space_project`,
 * `uq_entity_links_design_project`), atomic `workspaces.pool_id` synchronization, `domain_events`
 * audit logging, and an O(1) revision-keyed `LinkIndex` cache.
 */
export class LinkStore {
  readonly file: string;
  private readonly rootDir: string;
  private readonly env?: Record<string, string | undefined>;

  constructor(options: { file?: string; env?: Record<string, string | undefined> } = {}) {
    this.env = options.env;
    this.file = path.resolve(options.file ?? linksFilePath(options.env));
    this.rootDir = path.dirname(this.file);
  }

  private dbPath(): string {
    return unifiedDbPath(this.rootDir, this.env);
  }

  private resolveDb(db?: DatabaseSync): DatabaseSync {
    return db ?? openUnifiedDb(this.rootDir, this.env);
  }

  private enqueueWrite<T>(fn: () => T): Promise<T> {
    return enqueueUnifiedDbWrite(this.dbPath(), async () => fn());
  }

  private scheduleCacheInvalidation(db: DatabaseSync): void {
    const key = this.dbPath();
    registerAfterCommit(db, () => {
      cachedLinks.delete(key);
    });
  }

  private loadCached(): { file: LinksFile; index: LinkIndex } {
    const dbPath = this.dbPath();
    if (!existsSync(dbPath)) {
      const cached = cachedLinks.get(dbPath);
      if (cached?.cacheKey === "missing") return cached;
      const entry = { cacheKey: "missing", file: EMPTY_LINKS, index: buildLinkIndex(EMPTY_LINKS) };
      cachedLinks.set(dbPath, entry);
      return entry;
    }

    const db = openUnifiedDb(this.rootDir, this.env);
    const inTx = isInUnifiedTx(db);
    const meta = getMetaWithUpdatedAt(db, LINKS_REVISION_KEY);

    if (meta) {
      const cacheKey = `${meta.value}:${meta.updatedAt}`;
      if (!inTx) {
        const cached = cachedLinks.get(dbPath);
        if (cached?.cacheKey === cacheKey) return cached;
      }
      const revision = Number.parseInt(meta.value, 10);
      const edges = readAllEdgesFromDb(db);
      const file: LinksFile = {
        version: 1,
        revision: Number.isFinite(revision) ? revision : 0,
        edges,
        updatedAt: meta.updatedAt,
      };
      const entry = { cacheKey, file, index: buildLinkIndex(file) };
      if (!inTx) cachedLinks.set(dbPath, entry);
      return entry;
    }

    const count = countEdgesInDb(db);
    if (count === 0) {
      if (!inTx) {
        const cached = cachedLinks.get(dbPath);
        if (cached?.cacheKey === "0:empty") return cached;
      }
      const entry = { cacheKey: "0:empty", file: EMPTY_LINKS, index: buildLinkIndex(EMPTY_LINKS) };
      if (!inTx) cachedLinks.set(dbPath, entry);
      return entry;
    }

    const edges = readAllEdgesFromDb(db);
    const file: LinksFile = {
      version: 1,
      revision: 0,
      edges,
      updatedAt: edges[edges.length - 1]?.updatedAt ?? EMPTY_LINKS.updatedAt,
    };
    return { file, index: buildLinkIndex(file) };
  }

  async read(): Promise<LinksFile> {
    const loaded = this.loadCached();
    return structuredClone(loaded.file);
  }

  async list(filter: LinkFilter = {}): Promise<LinkEdge[]> {
    const { file, index } = this.loadCached();
    const candidates = filter.fromId
      ? (index.edgesByFromId.get(filter.fromId) ?? [])
      : filter.toId
        ? (index.edgesByToId.get(filter.toId) ?? [])
        : filter.relation
          ? (index.edgesByRelation.get(filter.relation) ?? [])
          : file.edges;
    const matched: LinkEdge[] = [];
    for (const edge of candidates) {
      if (matchesFilter(edge, filter)) matched.push({ ...edge });
    }
    return matched;
  }

  /**
   * Synchronously idempotently creates or updates an edge inside an active or new SQLite transaction.
   * Enforces single-project cardinality (`space_project`, `design_project`) and atomically syncs
   * `workspaces.pool_id` for `space_project` mutations.
   */
  linkInTx(input: UpsertLinkInput, db?: DatabaseSync): { edge: LinkEdge; created: boolean } {
    const fromId = input.fromId.trim();
    const toId = input.toId.trim();
    if (!fromId || !toId) throw new Error("link endpoints must be non-empty");
    if (!isValidLinkEndpoints(input.relation, input.fromType, input.toType)) {
      throw new Error(`Invalid link endpoints for ${input.relation}: ${input.fromType} -> ${input.toType}`);
    }

    const targetDb = this.resolveDb(db);
    return withUnifiedTx(targetDb, () => {
      const nowIso = new Date().toISOString();
      const id = linkEdgeId(input.relation, fromId, toId);
      let changed = false;

      if (input.relation === "design_project" || input.relation === "space_project") {
        const deleted = targetDb
          .prepare("DELETE FROM entity_links WHERE relation = ? AND from_id = ? AND to_id != ?")
          .run(input.relation, fromId, toId);
        if (Number(deleted.changes) > 0) changed = true;
      }

      const existingRow = targetDb
        .prepare(
          `SELECT id, relation, from_type, from_id, to_type, to_id, role, agent_id, created_at, updated_at
           FROM entity_links WHERE id = ?`,
        )
        .get(id) as EntityLinkRow | undefined;

      if (existingRow) {
        const existing = rowToEdge(existingRow);
        const nextRole = input.role ?? existing.role;
        const nextAgent = input.agentId ?? existing.agentId;
        let edge = existing;

        if (nextRole !== existing.role || nextAgent !== existing.agentId) {
          edge = linkEdgeSchema.parse({
            ...existing,
            ...(nextRole ? { role: nextRole } : {}),
            ...(nextAgent ? { agentId: nextAgent } : {}),
            updatedAt: nowIso,
          });
          targetDb
            .prepare("UPDATE entity_links SET role = ?, agent_id = ?, updated_at = ? WHERE id = ?")
            .run(edge.role ?? null, edge.agentId ?? null, nowIso, id);
          changed = true;
        }

        if (input.relation === "space_project") {
          syncWorkspacePoolIdInTx(targetDb, fromId, toId, nowIso);
        }

        if (changed) {
          bumpMetaRevision(targetDb, LINKS_REVISION_KEY, nowIso);
          recordDomainEvent(targetDb, {
            eventType: "link.updated",
            aggregateType: "link",
            aggregateId: edge.id,
            actor: "system",
            payload: {
              relation: edge.relation,
              fromType: edge.fromType,
              fromId: edge.fromId,
              toType: edge.toType,
              toId: edge.toId,
              ...(edge.role ? { role: edge.role } : {}),
              ...(edge.agentId ? { agentId: edge.agentId } : {}),
            },
            createdAt: nowIso,
          });
          this.scheduleCacheInvalidation(targetDb);
        }

        return { edge: { ...edge }, created: false };
      }

      if (countEdgesInDb(targetDb) >= MAX_LINK_EDGES) {
        throw new Error(`Link graph exceeds maximum edge limit (${MAX_LINK_EDGES})`);
      }

      const edge = linkEdgeSchema.parse({
        id,
        relation: input.relation,
        fromType: input.fromType,
        fromId,
        toType: input.toType,
        toId,
        ...(input.role ? { role: input.role } : {}),
        ...(input.agentId ? { agentId: input.agentId } : {}),
        createdAt: nowIso,
        updatedAt: nowIso,
      });

      targetDb
        .prepare(
          `INSERT INTO entity_links
             (id, relation, from_type, from_id, to_type, to_id, role, agent_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          edge.id,
          edge.relation,
          edge.fromType,
          edge.fromId,
          edge.toType,
          edge.toId,
          edge.role ?? null,
          edge.agentId ?? null,
          edge.createdAt,
          edge.updatedAt,
        );

      if (input.relation === "space_project") {
        syncWorkspacePoolIdInTx(targetDb, fromId, toId, nowIso);
      }

      bumpMetaRevision(targetDb, LINKS_REVISION_KEY, nowIso);
      recordDomainEvent(targetDb, {
        eventType: "link.created",
        aggregateType: "link",
        aggregateId: edge.id,
        actor: "system",
        payload: {
          relation: edge.relation,
          fromType: edge.fromType,
          fromId: edge.fromId,
          toType: edge.toType,
          toId: edge.toId,
          ...(edge.role ? { role: edge.role } : {}),
          ...(edge.agentId ? { agentId: edge.agentId } : {}),
        },
        createdAt: nowIso,
      });
      this.scheduleCacheInvalidation(targetDb);
      return { edge: { ...edge }, created: true };
    });
  }

  /** Idempotently creates or updates an edge. `design_project` and `space_project` keep at most one project per entity. */
  async link(
    input: UpsertLinkInput,
    options?: { inTx?: (db: DatabaseSync) => void },
  ): Promise<{ edge: LinkEdge; created: boolean }> {
    const fromId = input.fromId.trim();
    const toId = input.toId.trim();
    if (!fromId || !toId) throw new Error("link endpoints must be non-empty");
    if (!isValidLinkEndpoints(input.relation, input.fromType, input.toType)) {
      throw new Error(`Invalid link endpoints for ${input.relation}: ${input.fromType} -> ${input.toType}`);
    }
    return this.enqueueWrite(() => {
      const db = openUnifiedDb(this.rootDir, this.env);
      return withUnifiedTx(db, () => {
        const result = this.linkInTx(input, db);
        options?.inTx?.(db);
        return result;
      });
    });
  }

  /**
   * Synchronously removes all edges matching `filter` inside an active or new SQLite transaction.
   * Requires at least one filter field so accidental empty calls never wipe the graph.
   */
  unlinkInTx(filter: LinkFilter, db?: DatabaseSync): { removed: number; removedEdges: LinkEdge[] } {
    if (!filter.relation && !filter.fromType && !filter.fromId && !filter.toType && !filter.toId) {
      throw new Error("unlink requires at least one filter field");
    }

    const targetDb = this.resolveDb(db);
    return withUnifiedTx(targetDb, () => {
      const { clause, params } = buildFilterWhere(filter);
      const rows = targetDb
        .prepare(
          `SELECT id, relation, from_type, from_id, to_type, to_id, role, agent_id, created_at, updated_at
           FROM entity_links
           WHERE ${clause}
           ORDER BY rowid ASC`,
        )
        .all(...params) as unknown as EntityLinkRow[];

      if (rows.length === 0) {
        return { removed: 0, removedEdges: [] };
      }

      const nowIso = new Date().toISOString();
      const removedEdges = rows.map(rowToEdge);
      targetDb.prepare(`DELETE FROM entity_links WHERE ${clause}`).run(...params);

      for (const edge of removedEdges) {
        if (edge.relation === "space_project") {
          syncWorkspacePoolIdInTx(targetDb, edge.fromId, null, nowIso);
        }
      }

      bumpMetaRevision(targetDb, LINKS_REVISION_KEY, nowIso);
      if (removedEdges.length <= 50) {
        for (const edge of removedEdges) {
          recordDomainEvent(targetDb, {
            eventType: "link.removed",
            aggregateType: "link",
            aggregateId: edge.id,
            actor: "system",
            payload: {
              relation: edge.relation,
              fromType: edge.fromType,
              fromId: edge.fromId,
              toType: edge.toType,
              toId: edge.toId,
            },
            createdAt: nowIso,
          });
        }
      } else {
        recordDomainEvent(targetDb, {
          eventType: "link.bulk_removed",
          aggregateType: "link",
          aggregateId: filter.fromId ?? filter.toId ?? filter.relation ?? "bulk",
          actor: "system",
          payload: { filter, removed: removedEdges.length },
          createdAt: nowIso,
        });
      }
      this.scheduleCacheInvalidation(targetDb);
      return { removed: removedEdges.length, removedEdges };
    });
  }

  /** Removes all edges matching the filter; requires at least one filter field so accidental empty calls never wipe the graph. */
  async unlink(
    filter: LinkFilter,
    options?: { inTx?: (db: DatabaseSync) => void },
  ): Promise<{ removed: number; removedEdges: LinkEdge[] }> {
    if (!filter.relation && !filter.fromType && !filter.fromId && !filter.toType && !filter.toId) {
      throw new Error("unlink requires at least one filter field");
    }
    return this.enqueueWrite(() => {
      const db = openUnifiedDb(this.rootDir, this.env);
      return withUnifiedTx(db, () => {
        const result = this.unlinkInTx(filter, db);
        options?.inTx?.(db);
        return result;
      });
    });
  }

  /** Sets a design's single optional project (null clears it). */
  async setDesignProject(designId: string, projectId: string | null): Promise<void> {
    if (!projectId) {
      await this.unlink({ relation: "design_project", fromType: "design", fromId: designId });
      return;
    }
    await this.link({ relation: "design_project", fromType: "design", fromId: designId, toType: "project", toId: projectId });
  }

  /** Returns the single project (poolId) associated with a Space, or null when unbound. */
  async spaceProjectOf(workspaceId: string): Promise<string | null> {
    const trimmed = workspaceId.trim();
    if (!trimmed) return null;
    const index = await this.snapshotIndex();
    return index.projectBySpace.get(trimmed) ?? null;
  }

  /**
   * Synchronously replaces a Space's single optional project (`space_project`) and atomically syncs
   * `workspaces.pool_id` inside the active or new SQLite transaction; `null` unbinds it.
   */
  setSpaceProjectInTx(workspaceId: string, poolId: string | null, db?: DatabaseSync): void {
    const fromId = workspaceId.trim();
    if (!fromId) throw new Error("workspaceId must be non-empty");
    const nextPool = poolId?.trim() || null;
    if (!nextPool) {
      const targetDb = this.resolveDb(db);
      withUnifiedTx(targetDb, () => {
        const { removed } = this.unlinkInTx({ relation: "space_project", fromType: "space", fromId }, targetDb);
        if (removed === 0) {
          syncWorkspacePoolIdInTx(targetDb, fromId, null, new Date().toISOString());
        }
      });
      return;
    }
    this.linkInTx({ relation: "space_project", fromType: "space", fromId, toType: "project", toId: nextPool }, db);
  }

  /** Replaces a Space's single optional project (`space_project`); `null` unbinds it. */
  async setSpaceProject(
    workspaceId: string,
    poolId: string | null,
    options?: { inTx?: (db: DatabaseSync) => void },
  ): Promise<void> {
    const fromId = workspaceId.trim();
    if (!fromId) throw new Error("workspaceId must be non-empty");
    await this.enqueueWrite(() => {
      const db = openUnifiedDb(this.rootDir, this.env);
      withUnifiedTx(db, () => {
        this.setSpaceProjectInTx(fromId, poolId, db);
        options?.inTx?.(db);
      });
    });
  }

  /** Synchronously replaces a design's linked task list inside an active or new SQLite transaction. */
  setDesignTasksInTx(
    designId: string,
    taskIds: readonly string[],
    role: LinkRole = "primary",
    db?: DatabaseSync,
  ): LinkEdge[] {
    const clean = [...new Set(taskIds.map(id => id.trim()).filter(Boolean))];
    const targetDb = this.resolveDb(db);
    return withUnifiedTx(targetDb, () => {
      const nowIso = new Date().toISOString();
      const existingRows = targetDb
        .prepare(
          `SELECT id, relation, from_type, from_id, to_type, to_id, role, agent_id, created_at, updated_at
           FROM entity_links
           WHERE relation = 'design_task' AND from_id = ?
           ORDER BY rowid ASC`,
        )
        .all(designId) as unknown as EntityLinkRow[];
      const existingByTask = new Map<string, LinkEdge>();
      const cleanSet = new Set(clean);
      let changed = false;

      for (const row of existingRows) {
        const edge = rowToEdge(row);
        existingByTask.set(edge.toId, edge);
        if (!cleanSet.has(edge.toId)) {
          targetDb.prepare("DELETE FROM entity_links WHERE id = ?").run(edge.id);
          changed = true;
        }
      }

      const toInsert: LinkEdge[] = [];
      const nextEdges: LinkEdge[] = [];
      for (const taskId of clean) {
        const existing = existingByTask.get(taskId);
        if (existing) {
          nextEdges.push(existing);
        } else {
          const edge = linkEdgeSchema.parse({
            id: linkEdgeId("design_task", designId, taskId),
            relation: "design_task",
            fromType: "design",
            fromId: designId,
            toType: "task",
            toId: taskId,
            role,
            createdAt: nowIso,
            updatedAt: nowIso,
          });
          toInsert.push(edge);
          nextEdges.push(edge);
          changed = true;
        }
      }

      if (toInsert.length > 0) {
        if (countEdgesInDb(targetDb) + toInsert.length > MAX_LINK_EDGES) {
          throw new Error(`Link graph exceeds maximum edge limit (${MAX_LINK_EDGES})`);
        }
        const insertStmt = targetDb.prepare(
          `INSERT INTO entity_links
             (id, relation, from_type, from_id, to_type, to_id, role, agent_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const edge of toInsert) {
          insertStmt.run(
            edge.id,
            edge.relation,
            edge.fromType,
            edge.fromId,
            edge.toType,
            edge.toId,
            edge.role ?? null,
            edge.agentId ?? null,
            edge.createdAt,
            edge.updatedAt,
          );
        }
      }

      if (changed) {
        bumpMetaRevision(targetDb, LINKS_REVISION_KEY, nowIso);
        recordDomainEvent(targetDb, {
          eventType: "link.design_tasks_set",
          aggregateType: "link",
          aggregateId: designId,
          actor: "system",
          payload: { designId, taskIds: clean, role },
          createdAt: nowIso,
        });
        this.scheduleCacheInvalidation(targetDb);
      }

      return nextEdges;
    });
  }

  /** Replaces a design's linked task list atomically. */
  async setDesignTasks(designId: string, taskIds: readonly string[], role: LinkRole = "primary"): Promise<LinkEdge[]> {
    return this.enqueueWrite(() => {
      const db = openUnifiedDb(this.rootDir, this.env);
      return this.setDesignTasksInTx(designId, taskIds, role, db);
    });
  }

  /** Associates a design with a Paseo Space (and optionally the creating agent). */
  async bindDesignToSpace(designId: string, workspaceId: string, agentId?: string): Promise<LinkEdge> {
    const { edge } = await this.link({
      relation: "design_space",
      fromType: "design",
      fromId: designId,
      toType: "space",
      toId: workspaceId,
      ...(agentId ? { agentId } : {}),
    });
    return edge;
  }

  /** Associates a Space with a Task and propagates all designs on that Space to the Task. */
  async syncSpaceToTask(
    workspaceId: string,
    taskId: string,
    options: { extraDesignRefs?: readonly string[]; role?: LinkRole } = {},
  ): Promise<{ syncedDesignIds: string[]; totalLinks: number }> {
    const role = options.role ?? "primary";
    return this.enqueueWrite(() => {
      const db = openUnifiedDb(this.rootDir, this.env);
      return withUnifiedTx(db, () => {
        const nowIso = new Date().toISOString();
        let changed = false;
        let currentCount = countEdgesInDb(db);

        const existsStmt = db.prepare("SELECT 1 FROM entity_links WHERE id = ?");
        const insertStmt = db.prepare(
          `INSERT INTO entity_links
             (id, relation, from_type, from_id, to_type, to_id, role, agent_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );

        const ensure = (
          relation: LinkRelation,
          fromType: LinkEntityType,
          fromId: string,
          toType: LinkEntityType,
          toId: string,
          edgeRole?: LinkRole,
        ) => {
          const id = linkEdgeId(relation, fromId, toId);
          if (existsStmt.get(id)) return;
          if (currentCount >= MAX_LINK_EDGES) {
            throw new Error(`Link graph exceeds maximum edge limit (${MAX_LINK_EDGES})`);
          }
          const edge = linkEdgeSchema.parse({
            id,
            relation,
            fromType,
            fromId,
            toType,
            toId,
            ...(edgeRole ? { role: edgeRole } : {}),
            createdAt: nowIso,
            updatedAt: nowIso,
          });
          insertStmt.run(
            edge.id,
            edge.relation,
            edge.fromType,
            edge.fromId,
            edge.toType,
            edge.toId,
            edge.role ?? null,
            edge.agentId ?? null,
            edge.createdAt,
            edge.updatedAt,
          );
          currentCount += 1;
          changed = true;
        };

        ensure("space_task", "space", workspaceId, "task", taskId);

        const designSet = new Set<string>();
        const existingDesignRows = db
          .prepare("SELECT from_id FROM entity_links WHERE relation = 'design_space' AND to_id = ?")
          .all(workspaceId) as Array<{ from_id: string }>;
        for (const row of existingDesignRows) designSet.add(row.from_id);

        for (const ref of options.extraDesignRefs ?? []) {
          const trimmed = ref.trim();
          if (!trimmed) continue;
          designSet.add(trimmed);
          ensure("design_space", "design", trimmed, "space", workspaceId);
        }

        const syncedDesignIds = [...designSet].sort();
        for (const designId of syncedDesignIds) {
          ensure("design_task", "design", designId, "task", taskId, role);
        }

        if (changed) {
          bumpMetaRevision(db, LINKS_REVISION_KEY, nowIso);
          recordDomainEvent(db, {
            eventType: "link.space_task_synced",
            aggregateType: "link",
            aggregateId: `${workspaceId}->${taskId}`,
            actor: "system",
            payload: { workspaceId, taskId, syncedDesignIds },
            createdAt: nowIso,
          });
          this.scheduleCacheInvalidation(db);
        }

        return { syncedDesignIds, totalLinks: syncedDesignIds.length + 1 };
      });
    });
  }

  /** Synchronously drops every edge referencing a deleted design inside an active or new SQLite transaction. */
  removeDesignLinksInTx(designId: string, db?: DatabaseSync): number {
    const targetDb = this.resolveDb(db);
    return withUnifiedTx(targetDb, () => {
      const nowIso = new Date().toISOString();
      const res = targetDb
        .prepare(
          `DELETE FROM entity_links
           WHERE (from_type = 'design' AND from_id = ?) OR (to_type = 'design' AND to_id = ?)`,
        )
        .run(designId, designId);
      const removed = Number(res.changes);
      if (removed > 0) {
        bumpMetaRevision(targetDb, LINKS_REVISION_KEY, nowIso);
        recordDomainEvent(targetDb, {
          eventType: "link.design_links_removed",
          aggregateType: "link",
          aggregateId: designId,
          actor: "system",
          payload: { designId, removed },
          createdAt: nowIso,
        });
        this.scheduleCacheInvalidation(targetDb);
      }
      return removed;
    });
  }

  /** Drops every edge referencing a deleted design in one atomic transaction. */
  async removeDesignLinks(designId: string): Promise<number> {
    return this.enqueueWrite(() => this.removeDesignLinksInTx(designId));
  }

  /**
   * Atomically migrates `space_task`, `space_project`, and `design_space` edges from an archived/rebuilt
   * workspace to its replacement workspace, deduplicating against any already-existing edges on `toWorkspaceId`
   * and atomically syncing `workspaces.pool_id` for both workspaces.
   */
  async migrateWorkspaceLinks(fromWorkspaceId: string, toWorkspaceId: string): Promise<number> {
    const fromId = fromWorkspaceId.trim();
    const toId = toWorkspaceId.trim();
    if (!fromId || !toId || fromId === toId) return 0;

    return this.enqueueWrite(() => {
      const db = openUnifiedDb(this.rootDir, this.env);
      return withUnifiedTx(db, () => {
        const nowIso = new Date().toISOString();
        const rows = db
          .prepare(
            `SELECT id, relation, from_type, from_id, to_type, to_id, role, agent_id, created_at, updated_at
             FROM entity_links
             WHERE (relation = 'space_task' AND from_type = 'space' AND from_id = ?)
                OR (relation = 'space_project' AND from_type = 'space' AND from_id = ?)
                OR (relation = 'design_space' AND to_type = 'space' AND to_id = ?)
             ORDER BY rowid ASC`,
          )
          .all(fromId, fromId, fromId) as unknown as EntityLinkRow[];

        if (rows.length === 0) return 0;

        let targetHasSpaceProject = Boolean(
          db
            .prepare("SELECT 1 FROM entity_links WHERE relation = 'space_project' AND from_id = ? LIMIT 1")
            .get(toId),
        );

        const deleteStmt = db.prepare("DELETE FROM entity_links WHERE id = ?");
        const existsStmt = db.prepare("SELECT 1 FROM entity_links WHERE id = ?");
        const insertStmt = db.prepare(
          `INSERT INTO entity_links
             (id, relation, from_type, from_id, to_type, to_id, role, agent_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );

        let migrated = 0;

        for (const row of rows) {
          const edge = rowToEdge(row);
          deleteStmt.run(edge.id);

          if (edge.relation === "space_task") {
            const nextId = linkEdgeId("space_task", toId, edge.toId);
            if (!existsStmt.get(nextId)) {
              insertStmt.run(
                nextId,
                "space_task",
                "space",
                toId,
                edge.toType,
                edge.toId,
                edge.role ?? null,
                edge.agentId ?? null,
                edge.createdAt,
                nowIso,
              );
              migrated += 1;
            }
          } else if (edge.relation === "space_project") {
            syncWorkspacePoolIdInTx(db, fromId, null, nowIso);
            const nextId = linkEdgeId("space_project", toId, edge.toId);
            if (!targetHasSpaceProject && !existsStmt.get(nextId)) {
              targetHasSpaceProject = true;
              insertStmt.run(
                nextId,
                "space_project",
                "space",
                toId,
                "project",
                edge.toId,
                edge.role ?? null,
                edge.agentId ?? null,
                edge.createdAt,
                nowIso,
              );
              syncWorkspacePoolIdInTx(db, toId, edge.toId, nowIso);
              migrated += 1;
            }
          } else if (edge.relation === "design_space") {
            const nextId = linkEdgeId("design_space", edge.fromId, toId);
            if (!existsStmt.get(nextId)) {
              insertStmt.run(
                nextId,
                "design_space",
                edge.fromType,
                edge.fromId,
                "space",
                toId,
                edge.role ?? null,
                edge.agentId ?? null,
                edge.createdAt,
                nowIso,
              );
              migrated += 1;
            }
          }
        }

        bumpMetaRevision(db, LINKS_REVISION_KEY, nowIso);
        recordDomainEvent(db, {
          eventType: "link.workspace_migrated",
          aggregateType: "link",
          aggregateId: `${fromId}->${toId}`,
          actor: "system",
          payload: { fromWorkspaceId: fromId, toWorkspaceId: toId, migrated },
          createdAt: nowIso,
        });
        this.scheduleCacheInvalidation(db);
        return migrated;
      });
    });
  }

  /**
   * Convenience query helpers cached by `schema_meta('links_revision')` so repeated reads on unchanged state are O(1).
   * Treat the returned `LinkIndex` as a readonly view (do not mutate its maps).
   */
  async snapshotIndex(): Promise<LinkIndex> {
    return this.loadCached().index;
  }
}

export interface LinkIndex {
  designsByTask: Map<string, Array<{ designId: string; role: LinkRole }>>;
  tasksByDesign: Map<string, Array<{ taskId: string; role: LinkRole }>>;
  designsBySpace: Map<string, string[]>;
  spacesByDesign: Map<string, string[]>;
  projectByDesign: Map<string, string>;
  designsByProject: Map<string, string[]>;
  projectBySpace: Map<string, string>;
  spacesByProject: Map<string, string[]>;
  tasksBySpace: Map<string, string[]>;
  spacesByTask: Map<string, string[]>;
  originsByTarget: Map<string, string[]>;
  targetsByIdea: Map<string, Array<{ type: "task" | "design"; id: string }>>;
  edgesByRelation: Map<LinkRelation, LinkEdge[]>;
  edgesByFromId: Map<string, LinkEdge[]>;
  edgesByToId: Map<string, LinkEdge[]>;
}

export type LinkSnapshotIndex = LinkIndex;

function pushUnique<T>(map: Map<string, T[]>, key: string, value: T, same: (a: T, b: T) => boolean = (a, b) => a === b): void {
  let list = map.get(key);
  if (!list) { list = []; map.set(key, list); }
  if (!list.some(item => same(item, value))) list.push(value);
}

function pushEdge<K>(map: Map<K, LinkEdge[]>, key: K, edge: LinkEdge): void {
  let list = map.get(key);
  if (!list) {
    list = [];
    map.set(key, list);
  }
  list.push(edge);
}

export function buildLinkIndex(file: LinksFile): LinkIndex {
  const index: LinkIndex = {
    designsByTask: new Map(),
    tasksByDesign: new Map(),
    designsBySpace: new Map(),
    spacesByDesign: new Map(),
    projectByDesign: new Map(),
    designsByProject: new Map(),
    projectBySpace: new Map(),
    spacesByProject: new Map(),
    tasksBySpace: new Map(),
    spacesByTask: new Map(),
    originsByTarget: new Map(),
    targetsByIdea: new Map(),
    edgesByRelation: new Map(),
    edgesByFromId: new Map(),
    edgesByToId: new Map(),
  };
  for (const edge of file.edges) {
    pushEdge(index.edgesByRelation, edge.relation, edge);
    pushEdge(index.edgesByFromId, edge.fromId, edge);
    pushEdge(index.edgesByToId, edge.toId, edge);
    if (edge.relation === "design_task") {
      const role = edge.role ?? "primary";
      pushUnique(index.designsByTask, edge.toId, { designId: edge.fromId, role }, (a, b) => a.designId === b.designId);
      pushUnique(index.tasksByDesign, edge.fromId, { taskId: edge.toId, role }, (a, b) => a.taskId === b.taskId);
    } else if (edge.relation === "design_space") {
      pushUnique(index.designsBySpace, edge.toId, edge.fromId);
      pushUnique(index.spacesByDesign, edge.fromId, edge.toId);
    } else if (edge.relation === "design_project") {
      index.projectByDesign.set(edge.fromId, edge.toId);
      pushUnique(index.designsByProject, edge.toId, edge.fromId);
    } else if (edge.relation === "space_project") {
      index.projectBySpace.set(edge.fromId, edge.toId);
      pushUnique(index.spacesByProject, edge.toId, edge.fromId);
    } else if (edge.relation === "space_task") {
      pushUnique(index.tasksBySpace, edge.fromId, edge.toId);
      pushUnique(index.spacesByTask, edge.toId, edge.fromId);
    } else if (edge.relation === "idea_origin" && (edge.toType === "task" || edge.toType === "design")) {
      pushUnique(index.originsByTarget, `${edge.toType}:${edge.toId}`, edge.fromId);
      pushUnique(index.targetsByIdea, edge.fromId, { type: edge.toType, id: edge.toId }, (a, b) => a.type === b.type && a.id === b.id);
    }
  }
  return index;
}

function matchesFilter(edge: LinkEdge, filter: LinkFilter): boolean {
  if (filter.relation && edge.relation !== filter.relation) return false;
  if (filter.fromType && edge.fromType !== filter.fromType) return false;
  if (filter.fromId && edge.fromId !== filter.fromId) return false;
  if (filter.toType && edge.toType !== filter.toType) return false;
  if (filter.toId && edge.toId !== filter.toId) return false;
  return true;
}
