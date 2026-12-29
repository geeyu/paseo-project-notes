import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, type BigIntStats } from "node:fs";
import { readFile, rename, stat } from "node:fs/promises";
import path from "node:path";
import { LRUCache } from "lru-cache";
import PQueue from "p-queue";
import {
  EMPTY_LINKS,
  isValidLinkEndpoints,
  linkEdgeId,
  linkEdgeSchema,
  linksFileSchema,
  type LinkEdge,
  type LinkEntityType,
  type LinkRelation,
  type LinkRole,
  type LinksFile,
} from "../shared/links";
import { statKey } from "./atomic-io";
import { pluginDataRoot } from "./store";
import {
  getStateDocumentMeta,
  migrateJsonDocumentIfNeeded,
  openUnifiedDb,
  readStateDocument,
  readStateDocumentVersion,
  setStateDocumentMeta,
  unifiedDbPath,
  withUnifiedTx,
  writeStateDocument,
} from "./unified-db";

const MAX_LINK_EDGES = 20_000;
const cachedLinks = new LRUCache<string, { key: string; file: LinksFile; index: LinkIndex }>({ max: 32 });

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

function isEnoent(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

function linksNamespaceFor(filePath: string): string {
  const base = path.basename(filePath);
  return base === "links.json" ? "links" : `links:${base}`;
}

/**
 * First-class relation graph backed by unified SQLite WAL (`boards.sqlite`, namespace `links`),
 * serialized in-process with `p-queue` (`concurrency: 1`) and lossless auto-migration from legacy `links.json`.
 */
export class LinkStore {
  readonly file: string;
  private readonly rootDir: string;
  private readonly env?: Record<string, string | undefined>;
  private readonly namespace: string;
  private readonly queue = new PQueue({ concurrency: 1 });
  /** Set once `state_document_meta` exists and legacy `links.json` was observed absent, skipping hot-path stat(). */
  private legacyMigratedAbsent = false;

  constructor(options: { file?: string; env?: Record<string, string | undefined> } = {}) {
    this.env = options.env;
    this.file = path.resolve(options.file ?? linksFilePath(options.env));
    this.rootDir = path.dirname(this.file);
    this.namespace = linksNamespaceFor(this.file);
  }

  private cacheKeyPrefix(): string {
    return `${this.rootDir}\0${this.namespace}`;
  }

  private async statLegacyFile(): Promise<BigIntStats | null> {
    try {
      const info = await stat(this.file, { bigint: true });
      return info.isFile() ? info : null;
    } catch (error) {
      if (isEnoent(error)) return null;
      throw error;
    }
  }

  private async importExternalJsonIfNeeded(quarantineCorrupt: boolean): Promise<void> {
    if (this.legacyMigratedAbsent) return;
    const legacyInfo = await this.statLegacyFile();
    if (!legacyInfo) {
      if (existsSync(unifiedDbPath(this.rootDir, this.env))) {
        const db = openUnifiedDb(this.rootDir, this.env);
        if (getStateDocumentMeta(db, this.namespace)) {
          this.legacyMigratedAbsent = true;
        }
      }
      return;
    }

    const db = openUnifiedDb(this.rootDir, this.env);
    const existingVersion = readStateDocumentVersion(db, this.namespace);
    if (!existingVersion) {
      try {
        const migrated = await migrateJsonDocumentIfNeeded(
          db,
          this.namespace,
          this.file,
          raw => linksFileSchema.parse(raw),
          { backupLegacy: true },
        );
        cachedLinks.delete(this.cacheKeyPrefix());
        if (migrated.migrated && migrated.backupPath) {
          this.legacyMigratedAbsent = true;
        }
        return;
      } catch (error) {
        if (isEnoent(error)) return;
        if (quarantineCorrupt) {
          await rename(this.file, `${this.file}.broken-${Date.now()}-${randomUUID().slice(0, 8)}`).catch(() => undefined);
          cachedLinks.delete(this.cacheKeyPrefix());
        }
        return;
      }
    }

    // If a hand-edited or externally written `links.json` appeared after migration, re-import it atomically.
    const meta = getStateDocumentMeta(db, this.namespace);
    const key = statKey(legacyInfo);
    if (meta?.lastStatKey === key) return;
    try {
      const raw = await readFile(this.file, "utf8");
      const parsed = linksFileSchema.parse(JSON.parse(raw));
      const nowIso = new Date().toISOString();
      const updated = withUnifiedTx(db, () => {
        if (getStateDocumentMeta(db, this.namespace)?.lastStatKey === key) return false;
        writeStateDocument(db, this.namespace, parsed, { updatedAt: nowIso });
        setStateDocumentMeta(db, this.namespace, this.file, key, nowIso);
        return true;
      });
      if (updated) cachedLinks.delete(this.cacheKeyPrefix());
    } catch (error) {
      if (isEnoent(error)) return;
      if (quarantineCorrupt) {
        await rename(this.file, `${this.file}.broken-${Date.now()}-${randomUUID().slice(0, 8)}`).catch(() => undefined);
        cachedLinks.delete(this.cacheKeyPrefix());
      }
    }
  }

  private async loadCached(): Promise<{ file: LinksFile; index: LinkIndex }> {
    const cacheId = this.cacheKeyPrefix();
    if (!this.legacyMigratedAbsent) {
      const dbExists = existsSync(unifiedDbPath(this.rootDir, this.env));
      const legacyInfo = await this.statLegacyFile();

      if (!dbExists && !legacyInfo) {
        const cached = cachedLinks.get(cacheId);
        if (cached?.key === "missing") return cached;
        const entry = { key: "missing", file: EMPTY_LINKS, index: buildLinkIndex(EMPTY_LINKS) };
        cachedLinks.set(cacheId, entry);
        return entry;
      }

      if (legacyInfo) {
        await this.importExternalJsonIfNeeded(false);
      } else if (dbExists) {
        const db = openUnifiedDb(this.rootDir, this.env);
        if (getStateDocumentMeta(db, this.namespace)) {
          this.legacyMigratedAbsent = true;
        }
      }

      if (!existsSync(unifiedDbPath(this.rootDir, this.env))) {
        return { file: EMPTY_LINKS, index: buildLinkIndex(EMPTY_LINKS) };
      }
    }

    const db = openUnifiedDb(this.rootDir, this.env);
    const meta = readStateDocumentVersion(db, this.namespace);
    if (!meta) {
      const entry = { key: "empty", file: EMPTY_LINKS, index: buildLinkIndex(EMPTY_LINKS) };
      cachedLinks.set(cacheId, entry);
      return entry;
    }

    const versionKey = `v${meta.version}:${meta.updatedAt}`;
    const cached = cachedLinks.get(cacheId);
    if (cached?.key === versionKey) return cached;

    const doc = readStateDocument<unknown>(db, this.namespace);
    if (!doc) {
      const entry = { key: "empty", file: EMPTY_LINKS, index: buildLinkIndex(EMPTY_LINKS) };
      cachedLinks.set(cacheId, entry);
      return entry;
    }
    try {
      const parsed = linksFileSchema.parse(doc.payload);
      const entry = { key: `v${doc.version}:${doc.updatedAt}`, file: parsed, index: buildLinkIndex(parsed) };
      cachedLinks.set(cacheId, entry);
      return entry;
    } catch {
      cachedLinks.delete(cacheId);
      return { file: EMPTY_LINKS, index: buildLinkIndex(EMPTY_LINKS) };
    }
  }

  async read(): Promise<LinksFile> {
    const loaded = await this.loadCached();
    return structuredClone(loaded.file);
  }

  private readFromDbLocked(): LinksFile {
    const db = openUnifiedDb(this.rootDir, this.env);
    const ver = readStateDocumentVersion(db, this.namespace);
    if (!ver) return { ...EMPTY_LINKS, edges: [] };
    const cacheId = this.cacheKeyPrefix();
    const cached = cachedLinks.get(cacheId);
    if (cached?.key === `v${ver.version}:${ver.updatedAt}`) {
      return { ...cached.file, edges: cached.file.edges.slice() };
    }
    const doc = readStateDocument<unknown>(db, this.namespace);
    if (!doc) return { ...EMPTY_LINKS, edges: [] };
    try {
      const parsed = linksFileSchema.parse(doc.payload);
      return { ...parsed, edges: parsed.edges.slice() };
    } catch {
      return { ...EMPTY_LINKS, edges: [] };
    }
  }

  private mutate<T>(fn: (file: LinksFile, nowIso: string) => { changed: boolean; result: T }): Promise<T> {
    return this.queue.add(async () => {
      await this.importExternalJsonIfNeeded(true);
      const db = openUnifiedDb(this.rootDir, this.env);
      return withUnifiedTx(db, () => {
        const current = this.readFromDbLocked();
        const nowIso = new Date().toISOString();
        const { changed, result } = fn(current, nowIso);
        if (changed) {
          if (current.edges.length > MAX_LINK_EDGES) {
            throw new Error(`Link graph exceeds maximum edge limit (${MAX_LINK_EDGES})`);
          }
          current.revision += 1;
          current.updatedAt = nowIso;
          const written = writeStateDocument(db, this.namespace, current, { updatedAt: nowIso });
          if (!this.legacyMigratedAbsent && !getStateDocumentMeta(db, this.namespace)) {
            setStateDocumentMeta(db, this.namespace, null, null, nowIso);
            this.legacyMigratedAbsent = true;
          }
          cachedLinks.set(this.cacheKeyPrefix(), {
            key: `v${written.version}:${written.updatedAt}`,
            file: current,
            index: buildLinkIndex(current),
          });
        }
        return result;
      });
    });
  }

  async list(filter: LinkFilter = {}): Promise<LinkEdge[]> {
    const { file, index } = await this.loadCached();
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

  /** Idempotently creates or updates an edge. `design_project` and `space_project` keep at most one project per entity. */
  async link(input: UpsertLinkInput): Promise<{ edge: LinkEdge; created: boolean }> {
    const fromId = input.fromId.trim();
    const toId = input.toId.trim();
    if (!fromId || !toId) throw new Error("link endpoints must be non-empty");
    if (!isValidLinkEndpoints(input.relation, input.fromType, input.toType)) {
      throw new Error(`Invalid link endpoints for ${input.relation}: ${input.fromType} -> ${input.toType}`);
    }
    return this.mutate<{ edge: LinkEdge; created: boolean }>((file, nowIso) => {
      const id = linkEdgeId(input.relation, fromId, toId);
      let changed = false;
      if (input.relation === "design_project" || input.relation === "space_project") {
        const before = file.edges.length;
        file.edges = file.edges.filter(
          edge => !(edge.relation === input.relation && edge.fromId === fromId && edge.toId !== toId),
        );
        if (file.edges.length !== before) changed = true;
      }
      const index = file.edges.findIndex(edge => edge.id === id);
      if (index >= 0) {
        const existing = file.edges[index]!;
        const nextRole = input.role ?? existing.role;
        const nextAgent = input.agentId ?? existing.agentId;
        if (nextRole !== existing.role || nextAgent !== existing.agentId) {
          const updated = linkEdgeSchema.parse({
            ...existing,
            ...(nextRole ? { role: nextRole } : {}),
            ...(nextAgent ? { agentId: nextAgent } : {}),
            updatedAt: nowIso,
          });
          file.edges[index] = updated;
          return { changed: true, result: { edge: { ...updated }, created: false } };
        }
        return { changed, result: { edge: { ...existing }, created: false } };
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
      file.edges.push(edge);
      return { changed: true, result: { edge: { ...edge }, created: true } };
    });
  }

  /** Removes all edges matching the filter; requires at least one filter field so accidental empty calls never wipe the graph. */
  async unlink(filter: LinkFilter): Promise<{ removed: number; removedEdges: LinkEdge[] }> {
    if (!filter.relation && !filter.fromType && !filter.fromId && !filter.toType && !filter.toId) {
      throw new Error("unlink requires at least one filter field");
    }
    return this.mutate<{ removed: number; removedEdges: LinkEdge[] }>((file) => {
      const removedEdges: LinkEdge[] = [];
      const kept: LinkEdge[] = [];
      for (const edge of file.edges) {
        if (matchesFilter(edge, filter)) removedEdges.push(edge);
        else kept.push(edge);
      }
      file.edges = kept;
      return { changed: removedEdges.length > 0, result: { removed: removedEdges.length, removedEdges } };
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

  /** Replaces a Space's single optional project (`space_project`); `null` unbinds it. */
  async setSpaceProject(workspaceId: string, poolId: string | null): Promise<void> {
    const fromId = workspaceId.trim();
    if (!fromId) throw new Error("workspaceId must be non-empty");
    const nextPool = poolId?.trim() || null;
    if (!nextPool) {
      await this.unlink({ relation: "space_project", fromType: "space", fromId });
      return;
    }
    await this.link({ relation: "space_project", fromType: "space", fromId, toType: "project", toId: nextPool });
  }

  /** Replaces a design's linked task list atomically. */
  async setDesignTasks(designId: string, taskIds: readonly string[], role: LinkRole = "primary"): Promise<LinkEdge[]> {
    const clean = [...new Set(taskIds.map(id => id.trim()).filter(Boolean))];
    return this.mutate<LinkEdge[]>((file, nowIso) => {
      const existingByTask = new Map<string, LinkEdge>();
      const kept: LinkEdge[] = [];
      let changed = false;
      for (const edge of file.edges) {
        if (edge.relation === "design_task" && edge.fromId === designId) {
          existingByTask.set(edge.toId, edge);
          if (!clean.includes(edge.toId)) changed = true;
        } else {
          kept.push(edge);
        }
      }
      const nextEdges: LinkEdge[] = [];
      for (const taskId of clean) {
        const existing = existingByTask.get(taskId);
        if (existing) {
          nextEdges.push(existing);
        } else {
          changed = true;
          nextEdges.push(
            linkEdgeSchema.parse({
              id: linkEdgeId("design_task", designId, taskId),
              relation: "design_task",
              fromType: "design",
              fromId: designId,
              toType: "task",
              toId: taskId,
              role,
              createdAt: nowIso,
              updatedAt: nowIso,
            }),
          );
        }
      }
      file.edges = [...kept, ...nextEdges];
      return { changed, result: nextEdges };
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
    return this.mutate<{ syncedDesignIds: string[]; totalLinks: number }>((file, nowIso) => {
      let changed = false;
      const ensure = (relation: LinkRelation, fromType: LinkEntityType, fromId: string, toType: LinkEntityType, toId: string, edgeRole?: LinkRole) => {
        const id = linkEdgeId(relation, fromId, toId);
        if (file.edges.some(edge => edge.id === id)) return;
        changed = true;
        file.edges.push(
          linkEdgeSchema.parse({
            id,
            relation,
            fromType,
            fromId,
            toType,
            toId,
            ...(edgeRole ? { role: edgeRole } : {}),
            createdAt: nowIso,
            updatedAt: nowIso,
          }),
        );
      };

      ensure("space_task", "space", workspaceId, "task", taskId);

      const designSet = new Set<string>();
      for (const edge of file.edges) {
        if (edge.relation === "design_space" && edge.toId === workspaceId) designSet.add(edge.fromId);
      }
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
      return {
        changed,
        result: { syncedDesignIds, totalLinks: syncedDesignIds.length + 1 },
      };
    });
  }

  /** Drops every edge referencing a deleted design in one atomic transaction. */
  async removeDesignLinks(designId: string): Promise<number> {
    return this.mutate<number>((file) => {
      const before = file.edges.length;
      file.edges = file.edges.filter(
        edge => !((edge.fromType === "design" && edge.fromId === designId) || (edge.toType === "design" && edge.toId === designId)),
      );
      const removed = before - file.edges.length;
      return { changed: removed > 0, result: removed };
    });
  }

  /**
   * Atomically migrates `space_task`, `space_project`, and `design_space` edges from an archived/rebuilt
   * workspace to its replacement workspace, deduplicating against any already-existing edges on `toWorkspaceId`.
   */
  async migrateWorkspaceLinks(fromWorkspaceId: string, toWorkspaceId: string): Promise<number> {
    const fromId = fromWorkspaceId.trim();
    const toId = toWorkspaceId.trim();
    if (!fromId || !toId || fromId === toId) return 0;
    return this.mutate<number>((file, nowIso) => {
      const isMigratedEdge = (edge: LinkEdge): boolean =>
        (edge.relation === "space_task" && edge.fromType === "space" && edge.fromId === fromId)
        || (edge.relation === "space_project" && edge.fromType === "space" && edge.fromId === fromId)
        || (edge.relation === "design_space" && edge.toType === "space" && edge.toId === fromId);

      const seenIds = new Set<string>();
      let targetHasSpaceProject = false;
      for (const edge of file.edges) {
        if (isMigratedEdge(edge)) continue;
        seenIds.add(edge.id);
        if (edge.relation === "space_project" && edge.fromType === "space" && edge.fromId === toId) {
          targetHasSpaceProject = true;
        }
      }

      const nextEdges: LinkEdge[] = [];
      let migrated = 0;
      let changed = false;

      for (const edge of file.edges) {
        if (!isMigratedEdge(edge)) {
          nextEdges.push(edge);
          continue;
        }
        changed = true;
        if (edge.relation === "space_task") {
          const nextId = linkEdgeId("space_task", toId, edge.toId);
          if (!seenIds.has(nextId)) {
            seenIds.add(nextId);
            nextEdges.push({ ...edge, id: nextId, fromId: toId, updatedAt: nowIso });
            migrated += 1;
          }
        } else if (edge.relation === "space_project") {
          const nextId = linkEdgeId("space_project", toId, edge.toId);
          if (!seenIds.has(nextId) && !targetHasSpaceProject) {
            seenIds.add(nextId);
            targetHasSpaceProject = true;
            nextEdges.push({ ...edge, id: nextId, fromId: toId, updatedAt: nowIso });
            migrated += 1;
          }
        } else {
          // design_space
          const nextId = linkEdgeId("design_space", edge.fromId, toId);
          if (!seenIds.has(nextId)) {
            seenIds.add(nextId);
            nextEdges.push({ ...edge, id: nextId, toId, updatedAt: nowIso });
            migrated += 1;
          }
        }
      }

      if (changed) file.edges = nextEdges;
      return { changed, result: migrated };
    });
  }

  /**
   * Convenience query helpers cached by SQLite document version so repeated reads on unchanged state are O(1).
   * Treat the returned `LinkIndex` as a readonly view (do not mutate its maps).
   */
  async snapshotIndex(): Promise<LinkIndex> {
    return (await this.loadCached()).index;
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
