import { randomBytes, randomUUID } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { readFile, rename, stat } from "node:fs/promises";
import path from "node:path";
import { LRUCache } from "lru-cache";
import {
  EMPTY_LINKS,
  isValidLinkEndpoints,
  linkEdgeId,
  linksFileSchema,
  type LinkEdge,
  type LinkEntityType,
  type LinkRelation,
  type LinkRole,
  type LinksFile,
} from "../shared/links";
import { atomicWriteJson, statKey } from "./atomic-io";
import { withFileLock } from "./file-lock";
import { pluginDataRoot } from "./store";

const cachedLinks = new LRUCache<string, { key: string; file: LinksFile }>({ max: 32 });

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

/**
 * Cross-process locked first-class relation graph (`links.json`).
 * Decouples design/task/project/space/idea ownership from physical directory paths.
 */
export class LinkStore {
  readonly file: string;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: { file?: string; env?: Record<string, string | undefined> } = {}) {
    this.file = path.resolve(options.file ?? linksFilePath(options.env));
  }

  private get lockFile(): string {
    return `${this.file}.lock`;
  }

  async read(): Promise<LinksFile> {
    let info: BigIntStats;
    try {
      info = await stat(this.file, { bigint: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        cachedLinks.delete(this.file);
        return structuredClone(EMPTY_LINKS);
      }
      throw error;
    }
    if (!info.isFile()) return structuredClone(EMPTY_LINKS);
    const key = statKey(info);
    const cached = cachedLinks.get(this.file);
    if (cached?.key === key) return structuredClone(cached.file);
    const raw = await readFile(this.file, "utf8");
    try {
      const parsed = linksFileSchema.parse(JSON.parse(raw));
      cachedLinks.set(this.file, { key, file: parsed });
      return structuredClone(parsed);
    } catch {
      cachedLinks.delete(this.file);
      return structuredClone(EMPTY_LINKS);
    }
  }

  private async readLocked(): Promise<LinksFile> {
    let raw: string;
    try {
      raw = await readFile(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return structuredClone(EMPTY_LINKS);
      throw error;
    }
    try {
      return linksFileSchema.parse(JSON.parse(raw));
    } catch {
      await rename(this.file, `${this.file}.broken-${Date.now()}-${randomUUID().slice(0, 8)}`).catch(() => undefined);
      cachedLinks.delete(this.file);
      return structuredClone(EMPTY_LINKS);
    }
  }

  private mutate<T>(fn: (file: LinksFile, nowIso: string) => { changed: boolean; result: T }): Promise<T> {
    const run = this.queue.catch(() => undefined).then(() =>
      withFileLock(this.lockFile, async owned => {
        const current = await this.readLocked();
        const nowIso = new Date().toISOString();
        const { changed, result } = fn(current, nowIso);
        if (changed) {
          current.revision += 1;
          current.updatedAt = nowIso;
          const validated = linksFileSchema.parse(current);
          await atomicWriteJson(this.file, validated, { beforeRename: owned });
          cachedLinks.delete(this.file);
        }
        return result;
      }),
    );
    this.queue = run;
    return run;
  }

  async list(filter: LinkFilter = {}): Promise<LinkEdge[]> {
    const file = await this.read();
    return file.edges.filter(edge => matchesFilter(edge, filter));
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
          const updated: LinkEdge = {
            ...existing,
            ...(nextRole ? { role: nextRole } : {}),
            ...(nextAgent ? { agentId: nextAgent } : {}),
            updatedAt: nowIso,
          };
          file.edges[index] = updated;
          return { changed: true, result: { edge: updated, created: false } };
        }
        return { changed, result: { edge: existing, created: false } };
      }
      const edge: LinkEdge = {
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
      };
      file.edges.push(edge);
      return { changed: true, result: { edge, created: true } };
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
          nextEdges.push({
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
        file.edges.push({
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

  /** Convenience query helpers built over one atomic read. */
  async snapshotIndex(): Promise<LinkIndex> {
    return buildLinkIndex(await this.read());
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
}

export type LinkSnapshotIndex = LinkIndex;

function pushUnique<T>(map: Map<string, T[]>, key: string, value: T, same: (a: T, b: T) => boolean = (a, b) => a === b): void {
  let list = map.get(key);
  if (!list) { list = []; map.set(key, list); }
  if (!list.some(item => same(item, value))) list.push(value);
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
  };
  for (const edge of file.edges) {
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
