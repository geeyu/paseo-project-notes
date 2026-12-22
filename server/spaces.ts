import { createHash, randomUUID } from "node:crypto";
import { readFile, rename } from "node:fs/promises";
import { join } from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { BoardSnapshot } from "../shared/schema";
import type { LaunchRecord } from "../shared/launch";
import {
  spaceEntrySchema, spacesFileSchema, type SpaceEntry, type SpacePanelSpace, type SpacePage, type SpacesFile, type SpaceTaskGroup,
} from "../shared/spaces";
import { renderSpaceTitle, type SpaceConfig, type WorkflowConfig } from "../shared/workflows";
import { t } from "../shared/text";
import { atomicWriteJson } from "./atomic-io";
import { restoreWorkspace } from "./daemon-rpc";
import { paseoHome } from "./store";
import { withFileLock, type FileLockOptions } from "./file-lock";

type Paseo = PluginHandlerContext["paseo"];

/** Throws when a Paseo workspace archive failed or was blocked by warnings (`archivedAt === null`). */
export function assertWorkspaceArchived(result: { archivedAt?: string | null; error?: string | null; warnings?: ReadonlyArray<{ message: string }> }): void {
  if (result.error) throw new Error(result.error);
  if (!result.archivedAt) {
    const warnings = result.warnings?.map(warning => warning.message.trim()).filter(Boolean).join("; ");
    throw new Error(warnings || "Workspace archive was blocked by warnings");
  }
}
const EMPTY: SpacesFile = { version: 1, entries: {}, log: [] };
const missingKey = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
const JSON_EXT = ".json";

/** `pool:<poolId>` or `repo:<projectId>`; per-task launches are not bound to a Space. */
export function spaceKeyFor(mode: SpaceConfig["mode"], target: { poolId?: string | null; projectId?: string | null; repoId?: string | null }): string | null {
  if (mode === "per-task") return null;
  if (mode === "per-pool") {
    const poolId = target.poolId ?? target.projectId;
    return poolId ? `pool:${poolId}` : null;
  }
  const repoId = target.repoId ?? target.projectId;
  return repoId ? `repo:${repoId}` : null;
}

/** The Space key a board note belongs to under the configured mode. */
export function spaceKeyForNote(mode: SpaceConfig["mode"], note: { poolId?: string | null; projectId?: string | null; repoId?: string | null }, repoId?: string | null): string | null {
  if (mode === "per-pool") return spaceKeyFor(mode, { poolId: note.poolId ?? note.projectId });
  if (mode === "per-repo") return spaceKeyFor(mode, { repoId: repoId ?? note.repoId ?? note.projectId });
  return null;
}

const launchSuffix = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 12);

export function spaceTitle(config: WorkflowConfig, vars: { poolName?: string | null; repoName?: string | null; title?: string | null; projectId?: string | null; poolId?: string | null; repoId?: string | null }): string {
  const repo = vars.repoName ?? "";
  const rendered = renderSpaceTitle(config.space.title, {
    "pool.name": vars.poolName ?? repo, pool: vars.poolName ?? repo, poolId: vars.poolId ?? "",
    "repo.name": repo, repo, repoId: vars.repoId ?? vars.projectId ?? "", projectId: vars.projectId ?? "", title: vars.title ?? "",
  });
  return rendered || vars.poolName || repo || vars.title || "Space";
}

/** `spaces.json` lives beside the boards; every change holds a cross-process lock and lands as an atomic rewrite. */
export class SpaceStore {
  private queue: Promise<unknown> = Promise.resolve();
  constructor(private readonly root = join(paseoHome(), "plugin-data", "project-notes"), private readonly lockOptions: FileLockOptions = {}) {}

  get file() { return join(this.root, "spaces" + JSON_EXT); }
  private get lock() { return this.file + ".lock"; }

  async read(): Promise<SpacesFile> {
    return this.readFile();
  }

  /** Reads land only after an atomic rename, so a lock-free read always sees one complete file. */
  private async readFile(): Promise<SpacesFile> {
    const raw = await readFile(this.file, "utf8").catch(error => { if (missingKey(error)) return null; throw error; });
    if (raw === null) return structuredClone(EMPTY);
    try { return spacesFileSchema.parse(JSON.parse(raw)); }
    catch {
      await rename(this.file, `${this.file}.broken-${Date.now()}-${randomUUID().slice(0, 8)}`).catch(() => undefined);
      return structuredClone(EMPTY);
    }
  }

  update(change: (current: SpacesFile) => SpacesFile | void): Promise<SpacesFile> {
    const run = this.queue.catch(() => undefined).then(() => withFileLock(this.lock, async owned => {
      const current = await this.readFile();
      const draft = structuredClone(current);
      const next = change(draft) ?? draft;
      const value = spacesFileSchema.parse(next);
      await atomicWriteJson(this.file, value, { beforeRename: owned });
      return value;
    }, this.lockOptions));
    this.queue = run;
    return run;
  }
}

export interface SpaceDeps {
  restoreWorkspace?: (workspaceId: string) => Promise<void>;
}

/** A page an agent runs in: what `workspaces.create` needs to build a fresh Space. */
export interface SpaceCreatePlan {
  key: string;
  projectId: string;
  projectPath: string;
  projectKind: string;
  poolId?: string | null;
  poolName?: string | null;
  repoName?: string | null;
  title: string;
  isolation: SpaceConfig["isolation"];
}

export interface EnsureSpaceResult { entry: SpaceEntry; created: boolean; restored: boolean }

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

export class SpacesService {
  private readonly restore: (workspaceId: string) => Promise<void>;
  constructor(private readonly store = new SpaceStore(), deps: SpaceDeps = {}) {
    this.restore = deps.restoreWorkspace ?? restoreWorkspace;
  }

  async read(): Promise<SpacesFile> { return this.store.read(); }

  /** Find an active Space that is still usable, restoring it when archived, or create one and bind it. */
  async ensureSpace(paseo: Paseo, config: WorkflowConfig, plan: SpaceCreatePlan, createWorkspace: (idempotencyKey: string, title: string, isolation: SpaceConfig["isolation"]) => Promise<{ id: string }>): Promise<EnsureSpaceResult> {
    const file = await this.store.read();
    const existing = file.entries[plan.key];
    if (existing) {
      if (existing.state === "active" && await this.workspaceUsable(paseo, existing.workspaceId)) {
        return { entry: existing, created: false, restored: false };
      }
      if (existing.state === "archived") {
        try {
          await this.restore(existing.workspaceId);
          if (await this.workspaceUsable(paseo, existing.workspaceId)) {
            const updated = await this.touch(plan.key, entry => ({ ...entry, state: "active", updatedAt: new Date().toISOString() }));
            return { entry: updated, created: false, restored: true };
          }
        } catch { /* The old workspace could not be restored; a fresh one replaces the binding below. */ }
      }
    }
    return this.createSpace(plan, createWorkspace, existing);
  }

  private async createSpace(plan: SpaceCreatePlan, createWorkspace: (idempotencyKey: string, title: string, isolation: SpaceConfig["isolation"]) => Promise<{ id: string }>, existing: SpaceEntry | undefined): Promise<EnsureSpaceResult> {
    const idempotencyKey = existing ? `project-notes:space:${plan.key}:${existing.workspaceId}` : `project-notes:space:${plan.key}`;
    const workspace = await createWorkspace(idempotencyKey, plan.title, plan.isolation);
    const now = new Date().toISOString();
    const entry: SpaceEntry = {
      key: plan.key, workspaceId: workspace.id, title: plan.title, projectId: plan.projectId,
      ...(plan.poolId ? { poolId: plan.poolId } : {}),
      isolation: plan.isolation, state: "active", createdAt: existing?.createdAt ?? now, updatedAt: now,
    };
    await this.store.update(current => { current.entries[plan.key] = entry; });
    return { entry, created: true, restored: false };
  }

  private async touch(key: string, change: (entry: SpaceEntry) => SpaceEntry): Promise<SpaceEntry> {
    let result: SpaceEntry | null = null;
    await this.store.update(current => {
      const entry = current.entries[key];
      if (!entry) return;
      result = spaceEntrySchema.parse(change(entry));
      current.entries[key] = result;
    });
    if (!result) throw new Error(t("spaces.missing", { key }));
    return result;
  }

  private async workspaceUsable(paseo: Paseo, workspaceId: string): Promise<boolean> {
    const ref = (paseo.workspaces as unknown as { ref?: (id: string) => { refresh?: () => Promise<unknown> } }).ref?.(workspaceId);
    if (ref && typeof ref.refresh === "function") {
      try {
        const workspace = await ref.refresh();
        return workspace !== null && workspace !== undefined;
      } catch { return false; }
    }
    // A host double without `ref().refresh`: scan the active workspace directory.
    try {
      let cursor: string | undefined;
      const visited = new Set<string>();
      for (let page = 0; page < 50; page++) {
        const result = await paseo.workspaces.list({ page: { limit: 200, ...(cursor ? { cursor } : {}) } });
        if (result.entries.some(entry => entry.id === workspaceId)) return true;
        if (!result.pageInfo?.hasMore) return false;
        const next = result.pageInfo.nextCursor;
        if (!next || visited.has(next)) return false;
        visited.add(next); cursor = next;
      }
    } catch { return false; }
    return false;
  }

  /** Archive the stored Space for a key (or workspace) and append the archive log; tasks are untouched. */
  async archiveSpace(paseo: Paseo, selector: { key?: string; workspaceId?: string }, reason: string, archivedPages: number): Promise<SpaceEntry | null> {
    const file = await this.store.read();
    const entry = selector.key ? file.entries[selector.key] : Object.values(file.entries).find(value => value.workspaceId === selector.workspaceId);
    if (!entry) return null;
    if (entry.state === "active") {
      const result = await paseo.workspaces.ref(entry.workspaceId).archive();
      assertWorkspaceArchived(result);
    }
    const at = new Date().toISOString();
    const next: SpaceEntry = { ...entry, state: "archived", updatedAt: at };
    await this.store.update(current => {
      current.entries[next.key] = next;
      current.log.push({ at, workspaceId: next.workspaceId, key: next.key, reason, archivedPages });
    });
    return next;
  }

  /** Archive an active Space and drop its entry once no active task depends on it; the archive log records why. */
  async purgeSpace(paseo: Paseo, entry: SpaceEntry, reason: string, archivedPages: number): Promise<boolean> {
    const file = await this.store.read();
    const current = file.entries[entry.key];
    if (!current || current.workspaceId !== entry.workspaceId) return false;
    if (current.state === "active") {
      const result = await paseo.workspaces.ref(current.workspaceId).archive();
      assertWorkspaceArchived(result);
    }
    const at = new Date().toISOString();
    await this.store.update(latest => {
      const existing = latest.entries[entry.key];
      if (!existing || existing.workspaceId !== entry.workspaceId) return;
      delete latest.entries[entry.key];
      latest.log.push({ at, workspaceId: entry.workspaceId, key: entry.key, reason, archivedPages });
    });
    return true;
  }

  /** Bring an archived Space back before opening a page in it; null when there is no entry for the key. */
  async restoreSpace(paseo: Paseo, key: string, recreate: (entry: SpaceEntry) => Promise<string>): Promise<SpaceEntry | null> {
    const file = await this.store.read();
    const entry = file.entries[key];
    if (!entry) return null;
    if (entry.state === "active" && await this.workspaceUsable(paseo, entry.workspaceId)) return entry;
    let workspaceId = entry.workspaceId;
    try {
      await this.restore(entry.workspaceId);
      if (!(await this.workspaceUsable(paseo, entry.workspaceId))) throw new Error(t("spaces.restoreFailed"));
    } catch {
      workspaceId = await recreate(entry);
    }
    const updated = await this.touch(key, current => ({ ...current, workspaceId, state: "active", updatedAt: new Date().toISOString() }));
    return updated;
  }

  /** Overlay `design.keys[itemId] = note-<itemId>` on the Space metadata, keeping existing keys; failures propagate. */
  async bindDesign(paseo: Paseo, workspaceId: string, itemId: string): Promise<void> {
    const ref = paseo.workspaces.ref(workspaceId) as unknown as {
      metadata?: unknown; current?: () => { metadata?: unknown } | null; refresh?: () => Promise<{ metadata?: unknown } | null>;
      setMetadata?: (patch: Record<string, unknown>) => Promise<void>;
    };
    if (!ref || typeof ref.setMetadata !== "function") throw new Error(t("spaces.metadataUnsupported"));
    let metadata: unknown = ref.metadata;
    if (!isObject(metadata)) metadata = ref.current?.()?.metadata;
    if (!isObject(metadata) && typeof ref.refresh === "function") {
      const fresh = await ref.refresh();
      metadata = fresh?.metadata;
    }
    const keys = isObject(metadata) && isObject(metadata["design.keys"]) ? metadata["design.keys"] : {};
    const designKey = `note-${itemId}`;
    await ref.setMetadata({ ...(isObject(metadata) ? metadata : {}), "design.keys": { ...keys, [itemId]: designKey }, "design.key": designKey });
  }

  async closeSpace(paseo: Paseo, selector: { key?: string; workspaceId?: string }, records: readonly LaunchRecord[]): Promise<SpaceEntry> {
    const file = await this.store.read();
    const entry = selector.key ? file.entries[selector.key] : Object.values(file.entries).find(value => value.workspaceId === selector.workspaceId);
    if (!entry) throw new Error(t("spaces.missing", { key: selector.key ?? selector.workspaceId ?? "" }));
    if (entry.state === "archived") return entry;
    const pages = await this.liveAgents(paseo, entry.workspaceId).catch(() => null);
    const archivedPages = pages !== null ? pages.length : records.filter(record => record.workspaceId === entry.workspaceId && record.agentId && !record.archivedAt).length;
    const archived = await this.archiveSpace(paseo, { key: entry.key }, "manual-close", archivedPages);
    return archived!;
  }

  /** Non-archived agents of one workspace, when the agent directory is reachable. */
  async liveAgents(paseo: Paseo, workspaceId: string): Promise<{ id: string; status: string }[]> {
    const agents: { id: string; status: string }[] = [];
    let cursor: string | undefined;
    const visited = new Set<string>();
    for (let page = 0; page < 20; page++) {
      const result = await paseo.agents.list({ filter: { includeArchived: false }, page: { limit: 200, ...(cursor ? { cursor } : {}) } });
      for (const { agent } of result.entries) {
        if (agent.workspaceId === workspaceId && !agent.archivedAt) agents.push({ id: agent.id, status: agent.status });
      }
      if (!result.pageInfo?.hasMore) break;
      const next = result.pageInfo.nextCursor;
      if (!next || visited.has(next)) break;
      visited.add(next); cursor = next;
    }
    return agents;
  }

  async panel(paseo: Paseo | undefined, selector: { key?: string; workspaceId?: string }, records: readonly LaunchRecord[], boards: readonly BoardSnapshot[], config: Pick<WorkflowConfig, "space">): Promise<SpacePanelSpace[]> {
    const file = await this.store.read();
    const entries = Object.values(file.entries).filter(entry => (!selector.key || entry.key === selector.key) && (!selector.workspaceId || entry.workspaceId === selector.workspaceId));
    const result: SpacePanelSpace[] = [];
    for (const entry of entries) {
      const pages = records.filter(record => record.workspaceId === entry.workspaceId).map((record): SpacePage => ({ ...record, queued: record.stage === "queued" }));
      const live = paseo ? await this.liveAgents(paseo, entry.workspaceId).catch(() => null) : null;
      const liveStatus = new Map(live?.map(agent => [agent.id, agent.status]) ?? []);
      const withLive = pages.map(page => ({ ...page, liveStatus: page.agentId ? liveStatus.get(page.agentId) ?? null : null }));
      const grouped = new Map<string, string[]>();
      for (const page of pages) if (page.itemId) grouped.set(page.itemId, [...(grouped.get(page.itemId) ?? []), page.launchId]);
      const boardItems = boards.flatMap(board => board.items);
      const byId = new Map(boardItems.map(item => [item.id, item]));
      const matchedActive = boardItems.filter(item => item.deletedAt === null && item.status !== "done" && taskBelongsToSpace(entry, item, config.space.mode));
      const taskIds = new Set([...grouped.keys(), ...matchedActive.map(item => item.id)]);
      const tasks: SpaceTaskGroup[] = [...taskIds].map(itemId => {
        const item = byId.get(itemId);
        return { itemId, title: item?.title ?? null, status: item?.status ?? null, deleted: item ? item.deletedAt !== null : false, active: Boolean(item && item.deletedAt === null && item.status !== "done"), launchIds: grouped.get(itemId) ?? [] };
      });
      const running = live !== null ? live.filter(agent => agent.status === "running" || agent.status === "initializing" || agent.status === "waiting").length
        : pages.filter(page => page.stage === "started" && !page.archivedAt).length;
      result.push({ entry, running, queued: pages.filter(page => page.stage === "queued").length, activeTasks: tasks.filter(task => task.active).length, pages: withLive, tasks });
    }
    return result;
  }
}

function taskBelongsToSpace(entry: SpaceEntry, item: { poolId?: string | null; projectId?: string | null; repoId?: string | null }, mode: SpaceConfig["mode"]): boolean {
  if (mode === "per-pool") return (item.poolId ?? item.projectId) === (entry.poolId ?? entry.key.slice("pool:".length));
  if (mode === "per-repo") return (item.repoId ?? null) === entry.projectId;
  return false;
}

/** Older records may name the workspace only through `workspaceId`; the Space key slug is stable for logs only. */
export { launchSuffix };
