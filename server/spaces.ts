import { createHash, randomUUID } from "node:crypto";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { INBOX_PROJECT_ID } from "../shared/board";
import { isRawInternalId } from "../shared/display-labels";
import type { BoardSnapshot } from "../shared/schema";
import { NO_REPO_ID, type LaunchRecord } from "../shared/launch";
import {
  spaceEntrySchema, type SpaceEntry, type SpacePanelSpace, type SpacePage, type SpacesFile, type SpaceTaskGroup,
} from "../shared/spaces";
import { renderSpaceTitle, type SpaceConfig, type WorkflowConfig } from "../shared/workflows";
import { t } from "../shared/text";
import { fetchDaemonWorkspace, invalidateDaemonWorkspaceCache, restoreWorkspace, type DaemonWorkspaceSnapshot } from "./daemon-rpc";
import { SpaceStore } from "./space-store";

export { SpaceStore } from "./space-store";

type Paseo = PluginHandlerContext["paseo"];

/** Throws when a Paseo workspace archive failed or was blocked by warnings (`archivedAt === null`). */
export function assertWorkspaceArchived(result: { archivedAt?: string | null; error?: string | null; warnings?: ReadonlyArray<{ message: string }> }): void {
  if (result.error) throw new Error(result.error);
  if (!result.archivedAt) {
    const warnings = result.warnings?.map(warning => warning.message.trim()).filter(Boolean).join("; ");
    throw new Error(warnings || "Workspace archive was blocked by warnings");
  }
}

/** `pool:<poolId>` or `repo:<projectId>`; per-task launches are not bound to a Space. */
export function spaceKeyFor(mode: SpaceConfig["mode"], target: { poolId?: string | null; projectId?: string | null; repoId?: string | null }): string | null {
  if (mode === "per-task") return null;
  if (mode === "per-pool") {
    const poolId = target.poolId ?? target.projectId;
    return poolId ? `pool:${poolId}` : null;
  }
  const repoId = target.repoId ?? target.projectId;
  return repoId && repoId !== INBOX_PROJECT_ID && repoId !== NO_REPO_ID ? `repo:${repoId}` : null;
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

export interface SpaceDeps {
  restoreWorkspace?: (workspaceId: string) => Promise<void>;
  fetchDaemonWorkspace?: (workspaceId: string) => Promise<DaemonWorkspaceSnapshot | null>;
}

/** A page an agent runs in: what `workspaces.create` needs to build a fresh Space. */
export interface SpaceCreatePlan {
  key: string;
  projectId: string | null;
  projectPath: string | null;
  projectKind: string | null;
  poolId?: string | null;
  poolName?: string | null;
  repoName?: string | null;
  title: string;
  isolation: SpaceEntry["isolation"];
}

export interface EnsureSpaceResult {
  entry: SpaceEntry;
  created: boolean;
  restored: boolean;
  replacedWorkspaceId?: string;
  /** True only when the replaced Space was unusable/archived and rebuilt, so callers should migrate launch records & links. */
  migrateOldSpace?: boolean;
  /** True when an existing Space was replaced because its plan (`projectId` / `isolation`) changed. */
  replacedWasReplacedDueToMismatch?: boolean;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function spaceMissingError(target: string | undefined): Error {
  const clean = typeof target === "string" ? target.trim() : "";
  if (!clean || isRawInternalId(clean)) {
    return new Error(t("boot.spaceMissingGeneric") || "Workspace not found");
  }
  return new Error(t("spaces.missing", { key: clean }) || `Space not found: ${clean}`);
}

function isUsableWorkspaceDescriptor(workspace: unknown): boolean {
  if (!isObject(workspace)) return false;
  if (workspace.archivedAt || workspace.archivingAt || workspace.status === "archived" || workspace.internal === true) {
    return false;
  }
  return true;
}

export class SpacesService {
  private readonly restore: (workspaceId: string) => Promise<void>;
  private readonly fetchWorkspace: (workspaceId: string) => Promise<DaemonWorkspaceSnapshot | null>;
  constructor(private readonly store = new SpaceStore(), deps: SpaceDeps = {}) {
    this.restore = deps.restoreWorkspace ?? restoreWorkspace;
    this.fetchWorkspace = deps.fetchDaemonWorkspace ?? fetchDaemonWorkspace;
  }

  async read(): Promise<SpacesFile> { return this.store.read(); }

  /** Find an active Space that is still usable, restoring it when archived, or create one and bind it. */
  async ensureSpace(paseo: Paseo, config: WorkflowConfig, plan: SpaceCreatePlan, createWorkspace: (idempotencyKey: string, title: string, isolation: SpaceEntry["isolation"]) => Promise<{ id: string }>): Promise<EnsureSpaceResult> {
    const file = await this.store.read();
    const existing = file.entries[plan.key];
    const matchesPlan = Boolean(
      existing
      && (existing.projectId ?? null) === (plan.projectId ?? null)
      && (existing.isolation === "managed") === (plan.isolation === "managed"),
    );
    if (existing && matchesPlan) {
      if (existing.state === "active" && await this.workspaceUsable(paseo, existing.workspaceId)) {
        return { entry: existing, created: false, restored: false };
      }
      if (existing.state === "archived") {
        try {
          await this.restore(existing.workspaceId);
          invalidateDaemonWorkspaceCache(existing.workspaceId);
          if (await this.workspaceUsable(paseo, existing.workspaceId)) {
            const updated = await this.touch(plan.key, entry => ({ ...entry, state: "active", updatedAt: new Date().toISOString() }));
            return { entry: updated, created: false, restored: true };
          }
        } catch { /* The old workspace could not be restored; a fresh one replaces the binding below. */ }
      }
      // Existing Space matched the plan but is unusable/unrestorable: rebuild and migrate its records/links.
      return this.createSpace(plan, createWorkspace, existing, {
        migrateOldSpace: true,
        replacedDueToMismatch: false,
      });
    }
    if (existing) {
      // Plan changed (e.g. 0-repo <-> bound-repo): only migrate if the old Space is already unusable/archived.
      // Never forcefully uproot active tasks/links from a Space that is still running.
      const oldStillUsable = existing.state === "active" && await this.workspaceUsable(paseo, existing.workspaceId);
      return this.createSpace(plan, createWorkspace, existing, {
        migrateOldSpace: !oldStillUsable,
        replacedDueToMismatch: true,
      });
    }
    return this.createSpace(plan, createWorkspace, undefined, {
      migrateOldSpace: false,
      replacedDueToMismatch: false,
    });
  }

  private async createSpace(
    plan: SpaceCreatePlan,
    createWorkspace: (idempotencyKey: string, title: string, isolation: SpaceEntry["isolation"]) => Promise<{ id: string }>,
    existing: SpaceEntry | undefined,
    meta: { migrateOldSpace: boolean; replacedDueToMismatch: boolean },
  ): Promise<EnsureSpaceResult> {
    const uniqueSuffix = `${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
    const idempotencyKey = existing
      ? `project-notes:space:${plan.key}:${existing.workspaceId}:${uniqueSuffix}`
      : `project-notes:space:${plan.key}:${uniqueSuffix}`;
    const workspace = await createWorkspace(idempotencyKey, plan.title, plan.isolation);
    const now = new Date().toISOString();
    const entry: SpaceEntry = {
      key: plan.key, workspaceId: workspace.id, title: plan.title, projectId: plan.projectId,
      ...(plan.poolId && plan.poolId !== INBOX_PROJECT_ID ? { poolId: plan.poolId } : {}),
      isolation: plan.isolation, state: "active", createdAt: existing?.createdAt ?? now, updatedAt: now,
    };
    await this.store.update(current => { current.entries[plan.key] = entry; });
    const replacedWorkspaceId = existing && existing.workspaceId !== workspace.id ? existing.workspaceId : undefined;
    return {
      entry,
      created: true,
      restored: false,
      ...(replacedWorkspaceId ? {
        replacedWorkspaceId,
        migrateOldSpace: meta.migrateOldSpace,
        ...(meta.replacedDueToMismatch ? { replacedWasReplacedDueToMismatch: true } : {}),
      } : {}),
    };
  }

  /** Marks any archived Space entry matching `workspaceId` back to `"active"` after an external restore succeeds. */
  async markActiveByWorkspaceId(workspaceId: string): Promise<boolean> {
    const wsId = workspaceId.trim();
    if (!wsId) return false;
    let updated = false;
    await this.store.update(current => {
      const now = new Date().toISOString();
      for (const [key, entry] of Object.entries(current.entries)) {
        if (entry.workspaceId === wsId && entry.state !== "active") {
          current.entries[key] = spaceEntrySchema.parse({ ...entry, state: "active", updatedAt: now });
          updated = true;
        }
      }
    });
    invalidateDaemonWorkspaceCache(wsId);
    return updated;
  }

  /** Marks any active Space entry matching `workspaceId` to `"archived"` after an external archive event. */
  async markArchivedByWorkspaceId(workspaceId: string, reason = "external-archive"): Promise<boolean> {
    const wsId = workspaceId.trim();
    if (!wsId) return false;
    let updated = false;
    await this.store.update(current => {
      const at = new Date().toISOString();
      for (const [key, entry] of Object.entries(current.entries)) {
        if (entry.workspaceId === wsId && entry.state === "active") {
          current.entries[key] = spaceEntrySchema.parse({ ...entry, state: "archived", updatedAt: at });
          current.log.push({ at, workspaceId: wsId, key, reason, archivedPages: 0 });
          updated = true;
        }
      }
    });
    invalidateDaemonWorkspaceCache(wsId);
    return updated;
  }

  private async touch(key: string, change: (entry: SpaceEntry) => SpaceEntry): Promise<SpaceEntry> {
    let result: SpaceEntry | null = null;
    await this.store.update(current => {
      const entry = current.entries[key];
      if (!entry) return;
      result = spaceEntrySchema.parse(change(entry));
      current.entries[key] = result;
    });
    if (!result) throw spaceMissingError(key);
    return result;
  }

  private async workspaceUsable(paseo: Paseo, workspaceId: string): Promise<boolean> {
    const ref = (paseo.workspaces as unknown as { ref?: (id: string) => { refresh?: () => Promise<unknown> } }).ref?.(workspaceId);
    if (ref && typeof ref.refresh === "function") {
      try {
        const workspace = await ref.refresh();
        if (isObject(workspace)) return isUsableWorkspaceDescriptor(workspace);
      } catch { /* fall through to daemon loopback fallback */ }
      const daemonWs = await this.fetchWorkspace(workspaceId).catch(() => null);
      return isUsableWorkspaceDescriptor(daemonWs);
    }
    // A host double without `ref().refresh`: scan the active workspace directory.
    try {
      let cursor: string | undefined;
      const visited = new Set<string>();
      for (let page = 0; page < 50; page++) {
        const result = await paseo.workspaces.list({ page: { limit: 200, ...(cursor ? { cursor } : {}) } });
        const hit = result.entries.find(entry => entry.id === workspaceId);
        if (hit) return isUsableWorkspaceDescriptor(hit);
        if (!result.pageInfo?.hasMore) break;
        const next = result.pageInfo.nextCursor;
        if (!next || visited.has(next)) break;
        visited.add(next); cursor = next;
      }
    } catch { /* fall through to daemon loopback fallback */ }
    const daemonWs = await this.fetchWorkspace(workspaceId).catch(() => null);
    return isUsableWorkspaceDescriptor(daemonWs);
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
    invalidateDaemonWorkspaceCache(entry.workspaceId);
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
    invalidateDaemonWorkspaceCache(entry.workspaceId);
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
      invalidateDaemonWorkspaceCache(entry.workspaceId);
      if (!(await this.workspaceUsable(paseo, entry.workspaceId))) throw new Error(t("spaces.restoreFailed"));
    } catch {
      workspaceId = await recreate(entry);
    }
    invalidateDaemonWorkspaceCache(entry.workspaceId);
    if (workspaceId !== entry.workspaceId) {
      invalidateDaemonWorkspaceCache(workspaceId);
    }
    const updated = await this.touch(key, current => ({ ...current, workspaceId, state: "active", updatedAt: new Date().toISOString() }));
    return updated;
  }

  /** Overlay `design.keys[itemId] = <designKey>` on the Space metadata, keeping existing keys; failures propagate. */
  async bindDesign(paseo: Paseo, workspaceId: string, itemId: string, designKey = `note-${itemId}`): Promise<void> {
    const ref = paseo.workspaces.ref(workspaceId) as unknown as {
      metadata?: unknown; current?: () => { metadata?: unknown } | null; refresh?: () => Promise<{ metadata?: unknown } | null>;
      setMetadata?: (patch: Record<string, unknown>) => Promise<void>;
    };
    if (!ref || typeof ref.setMetadata !== "function") throw new Error(t("spaces.metadataUnsupported"));
    let metadata: unknown = ref.metadata;
    if (!isObject(metadata)) metadata = ref.current?.()?.metadata;
    if (!isObject(metadata) && typeof ref.refresh === "function") {
      try {
        const fresh = await ref.refresh();
        metadata = fresh?.metadata;
      } catch { /* fall through to daemon loopback fallback */ }
    }
    if (!isObject(metadata)) {
      const daemonWs = await this.fetchWorkspace(workspaceId).catch(() => null);
      metadata = daemonWs?.metadata;
    }
    const keys = isObject(metadata) && isObject(metadata["design.keys"]) ? metadata["design.keys"] : {};
    await ref.setMetadata({ ...(isObject(metadata) ? metadata : {}), "design.keys": { ...keys, [itemId]: designKey }, "design.key": designKey });
  }

  async closeSpace(paseo: Paseo, selector: { key?: string; workspaceId?: string }, records: readonly LaunchRecord[]): Promise<SpaceEntry> {
    const file = await this.store.read();
    const entry = selector.key ? file.entries[selector.key] : Object.values(file.entries).find(value => value.workspaceId === selector.workspaceId);
    if (!entry) throw spaceMissingError(selector.key ?? selector.workspaceId);
    if (entry.state === "archived") return entry;
    const knownAgentIds = records
      .filter(record => record.workspaceId === entry.workspaceId && record.agentId && !record.archivedAt)
      .map(record => record.agentId!);
    const pages = await this.liveAgents(paseo, entry.workspaceId, knownAgentIds).catch(() => null);
    const archivedPages = pages !== null ? pages.length : knownAgentIds.length;
    const archived = await this.archiveSpace(paseo, { key: entry.key }, "manual-close", archivedPages);
    return archived!;
  }

  /** Non-archived agents of one workspace, when the agent directory is reachable (falls back to ref().refresh() for known projectless agents). */
  async liveAgents(
    paseo: Paseo,
    workspaceId: string,
    knownAgentIds?: Iterable<string>,
  ): Promise<{ id: string; status: string }[]> {
    const agents: { id: string; status: string }[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    const visited = new Set<string>();
    for (let page = 0; page < 20; page++) {
      const result = await paseo.agents.list({ filter: { includeArchived: false }, page: { limit: 200, ...(cursor ? { cursor } : {}) } });
      for (const { agent } of result.entries) {
        if (agent.workspaceId === workspaceId && !agent.archivedAt) {
          seen.add(agent.id);
          agents.push({ id: agent.id, status: agent.status });
        }
      }
      if (!result.pageInfo?.hasMore) break;
      const next = result.pageInfo.nextCursor;
      if (!next || visited.has(next)) break;
      visited.add(next); cursor = next;
    }
    if (agents.length === 0 && knownAgentIds) {
      const refFn = (paseo.agents as unknown as {
        ref?: (id: string) => { refresh?: () => Promise<unknown>; get?: () => Promise<unknown> } | null | undefined;
      })?.ref;
      if (typeof refFn === "function") {
        const ids = [...new Set(knownAgentIds)]
          .map(id => id.trim())
          .filter(id => id && !seen.has(id))
          .slice(0, 40);
        await Promise.all(ids.map(async id => {
          try {
            const ref = refFn.call(paseo.agents, id);
            const reader = ref && typeof ref.refresh === "function"
              ? ref.refresh
              : ref && typeof ref.get === "function"
                ? ref.get
                : null;
            if (!reader) return;
            const raw = await reader.call(ref);
            if (!isObject(raw)) return;
            const candidate = isObject(raw.agent) ? raw.agent : raw;
            if (candidate.archivedAt) return;
            const agentWsId = typeof candidate.workspaceId === "string" ? candidate.workspaceId : null;
            if (agentWsId && agentWsId !== workspaceId) return;
            const status = typeof candidate.status === "string" ? candidate.status : null;
            if (!status) return;
            const resolvedId = typeof candidate.id === "string" && candidate.id ? candidate.id : id;
            if (!seen.has(resolvedId)) {
              seen.add(resolvedId);
              agents.push({ id: resolvedId, status });
            }
          } catch { /* ignore individual refresh failures */ }
        }));
      }
    }
    return agents;
  }

  async panel(paseo: Paseo | undefined, selector: { key?: string; workspaceId?: string }, records: readonly LaunchRecord[], boards: readonly BoardSnapshot[], config: Pick<WorkflowConfig, "space">): Promise<SpacePanelSpace[]> {
    const file = await this.store.read();
    const entries = Object.values(file.entries).filter(entry => (!selector.key || entry.key === selector.key) && (!selector.workspaceId || entry.workspaceId === selector.workspaceId));
    const result: SpacePanelSpace[] = [];
    for (const entry of entries) {
      const pages = records.filter(record => record.workspaceId === entry.workspaceId).map((record): SpacePage => ({ ...record, queued: record.stage === "queued" }));
      const knownAgentIds = pages.filter(page => page.agentId && !page.archivedAt).map(page => page.agentId!);
      const live = paseo ? await this.liveAgents(paseo, entry.workspaceId, knownAgentIds).catch(() => null) : null;
      const liveStatus = new Map(live?.map(agent => [agent.id, agent.status]) ?? []);
      const withLive = pages.map(page => ({ ...page, liveStatus: page.agentId ? liveStatus.get(page.agentId) ?? null : null }));
      const grouped = new Map<string, string[]>();
      for (const page of pages) if (page.itemId) grouped.set(page.itemId, [...(grouped.get(page.itemId) ?? []), page.launchId]);
      const boardItems = boards.flatMap(board => board.items);
      const byId = new Map(boardItems.map(item => [item.id, item]));
      const matchedActive = boardItems.filter(item => item.kind === "task" && item.deletedAt === null && item.status !== "done" && taskBelongsToSpace(entry, item, config.space.mode));
      const taskIds = new Set([...grouped.keys(), ...matchedActive.map(item => item.id)]);
      const tasks: SpaceTaskGroup[] = [...taskIds].map(itemId => {
        const item = byId.get(itemId);
        return { itemId, title: item?.title ?? null, status: item?.status ?? null, deleted: item ? item.deletedAt !== null : false, active: Boolean(item && item.kind === "task" && item.deletedAt === null && item.status !== "done"), launchIds: grouped.get(itemId) ?? [] };
      });
      const running = live !== null ? live.filter(agent => agent.status === "running" || agent.status === "initializing" || agent.status === "waiting").length
        : pages.filter(page => page.stage === "started" && !page.archivedAt).length;
      result.push({ entry, running, queued: pages.filter(page => page.stage === "queued").length, activeTasks: tasks.filter(task => task.active).length, pages: withLive, tasks });
    }
    return result;
  }
}

function taskBelongsToSpace(entry: SpaceEntry, item: { kind?: string; poolId?: string | null; projectId?: string | null; repoId?: string | null }, mode: SpaceConfig["mode"]): boolean {
  if (item.kind !== "task") return false;
  if (mode === "per-pool") return (item.poolId ?? item.projectId) === (entry.poolId ?? entry.key.slice("pool:".length));
  if (mode === "per-repo") return Boolean(entry.projectId) && (item.repoId ?? null) === entry.projectId;
  return false;
}

/** Older records may name the workspace only through `workspaceId`; the Space key slug is stable for logs only. */
export { launchSuffix };
