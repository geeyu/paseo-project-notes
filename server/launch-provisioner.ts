import { createHash } from "node:crypto";
import path from "node:path";
import pLimit from "p-limit";
import type { PaseoWorkspaceHandle } from "@getpaseo/client";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { effectiveItemPoolId } from "../shared/display-labels";
import type { LaunchInput, LaunchReceipt } from "../shared/launch";
import { WORKSPACE_META_KEYS } from "../shared/space-checklist-schema";
import { t } from "../shared/text";
import type { WorkflowConfig } from "../shared/workflows";
import { withTimeout } from "./dashboard";
import { acquireFileLock } from "./file-lock";
import {
  createManagedWorkspace,
  launchSuffix,
  probeGitHeadShort,
  readAgentSnapshotByRef,
  type Journal,
  type LaunchStore,
  type PreparedLaunch,
} from "./launch-store";
import { SpacesService, spaceTitle } from "./spaces";
import {
  isActiveLaunchAgentStatus,
  isSettledLaunchStage,
  type LaunchJournalStage,
} from "./statechart";

type Paseo = PluginHandlerContext["paseo"];

const errorText = (e: unknown) => (e instanceof Error ? e.message : t("serverLaunch.operationFailed"));

export interface WorkspaceProvisionRequest {
  readonly paseo: Paseo;
  readonly launchId: string;
  readonly input: LaunchInput;
  readonly prepared: PreparedLaunch;
  readonly config: WorkflowConfig | null;
  readonly realPoolId: string | null;
  readonly spaceKey: string | null;
  readonly onWorkspaceReplaced?: (fromWorkspaceId: string, toWorkspaceId: string) => Promise<void>;
  readonly onPoolBound?: (workspaceId: string, poolId: string) => Promise<void>;
  readonly onWarn?: (message: string) => void;
}

export interface WorkspaceProvisionResult {
  readonly workspaceId: string;
  readonly spaceId: string | null;
  readonly workspaceHandle: PaseoWorkspaceHandle;
  readonly createdHandle: PaseoWorkspaceHandle | null;
  readonly created: boolean;
  readonly isSharedSpace: boolean;
  readonly spaceIsolation?: "worktree" | "local" | "managed";
  readonly baselineHead: string | null;
}

/**
 * Strategy interface separating workspace provisioning mechanics (reused shared Space,
 * isolated managed/worktree, or direct local directory) from `LaunchService` orchestration.
 */
export interface WorkspaceProvisioner {
  readonly strategy: "reuse-workspace" | "managed-worktree" | "direct-workspace";
  canHandle(req: WorkspaceProvisionRequest): boolean;
  provision(req: WorkspaceProvisionRequest): Promise<WorkspaceProvisionResult>;
}

/** Shared-Space reuse strategy backed by `SpacesService.ensureSpace` (per-pool / per-repo modes). */
export class ReuseWorkspaceProvisioner implements WorkspaceProvisioner {
  readonly strategy = "reuse-workspace" as const;

  constructor(private readonly spaces: SpacesService) {}

  canHandle(req: WorkspaceProvisionRequest): boolean {
    return Boolean(
      req.config
      && req.spaceKey
      && (req.config.space.mode === "per-pool" || req.prepared.project !== null),
    );
  }

  async provision(req: WorkspaceProvisionRequest): Promise<WorkspaceProvisionResult> {
    const { paseo, input, prepared, config, realPoolId, spaceKey } = req;
    if (!config || !spaceKey) {
      throw new Error("ReuseWorkspaceProvisioner requires workflow config and spaceKey");
    }
    const project = prepared.project;
    const spacePoolId = effectiveItemPoolId(prepared.note);
    const title = spaceTitle(config, {
      poolName: input.poolName ?? null,
      repoName: project?.name ?? null,
      title: input.title,
      projectId: project?.id ?? null,
      poolId: spacePoolId,
      repoId: project?.id ?? null,
    });

    let createdHandle: PaseoWorkspaceHandle | null = null;
    const spaceIsolation = project ? config.space.isolation : "managed";
    const baselineHead = project?.path ? await probeGitHeadShort(project.path) : null;
    const sharedMeta: Record<string, string> = {
      ...(realPoolId ? { [WORKSPACE_META_KEYS.POOL_ID]: realPoolId } : {}),
      ...(baselineHead ? { [WORKSPACE_META_KEYS.LAST_HEAD]: baselineHead } : {}),
    };
    const hasSharedMeta = Object.keys(sharedMeta).length > 0;

    const ensured = await this.spaces.ensureSpace(
      paseo,
      config,
      {
        key: spaceKey,
        projectId: project?.id ?? null,
        projectPath: project?.path ?? null,
        projectKind: project?.kind ?? null,
        poolId: spacePoolId,
        poolName: input.poolName ?? null,
        repoName: project?.name ?? null,
        title,
        isolation: spaceIsolation,
      },
      async (idempotencyKey, workspaceTitle, isolation) => {
        const suffix = launchSuffix(idempotencyKey);
        if (!project || isolation === "managed") {
          createdHandle = (await createManagedWorkspace(paseo, {
            idempotencyKey,
            title: workspaceTitle,
            ...(hasSharedMeta ? { metadata: sharedMeta } : {}),
            scratchFolder: "managed-workspaces",
            scratchPrefix: "space",
            suffix,
          })).workspace;
          return createdHandle;
        }
        createdHandle = await paseo.workspaces.create({
          idempotencyKey,
          title: workspaceTitle,
          ...(hasSharedMeta ? { metadata: sharedMeta } : {}),
          source: isolation === "worktree"
            ? {
                kind: "worktree",
                projectId: project.id,
                cwd: project.path,
                action: "branch-off",
                branchName: `notes/${suffix}`,
                worktreeSlug: `notes-${suffix}`,
                ...(input.baseBranch ? { baseBranch: input.baseBranch } : {}),
              }
            : { kind: "directory", projectId: project.id, path: project.path },
        });
        return createdHandle;
      },
    );

    const workspaceId = ensured.entry.workspaceId;
    if (ensured.replacedWorkspaceId && ensured.replacedWorkspaceId !== workspaceId && ensured.migrateOldSpace) {
      await req.onWorkspaceReplaced?.(ensured.replacedWorkspaceId, workspaceId).catch(() => undefined);
    }
    if (realPoolId) {
      await req.onPoolBound?.(workspaceId, realPoolId).catch(() => undefined);
    }

    return {
      workspaceId,
      spaceId: workspaceId,
      workspaceHandle: createdHandle ?? paseo.workspaces.ref(workspaceId),
      createdHandle,
      created: ensured.created,
      isSharedSpace: true,
      spaceIsolation,
      baselineHead,
    };
  }
}

async function applyPerTaskWorkspaceMetadata(
  req: WorkspaceProvisionRequest,
  workspace: PaseoWorkspaceHandle,
  baselineHead: string | null,
): Promise<void> {
  const { paseo, input, prepared, realPoolId } = req;
  if (realPoolId) {
    await req.onPoolBound?.(workspace.id, realPoolId).catch(() => undefined);
  }
  const notifyOwner = input.labels?.["paseo.notify.owner"]?.trim() || null;
  const wsDir = workspace.directory ?? workspace.current?.()?.workspaceDirectory ?? null;
  const actualHead = (wsDir && wsDir !== prepared.project?.path ? await probeGitHeadShort(wsDir) : null) ?? baselineHead;
  try {
    const ref = paseo.workspaces?.ref?.(workspace.id);
    if (ref && typeof ref.setMetadata === "function") {
      await ref.setMetadata({
        "design.key": `note-${input.itemId}`,
        ...(realPoolId ? { [WORKSPACE_META_KEYS.POOL_ID]: realPoolId } : {}),
        ...(notifyOwner ? { "paseo.notify.owner": notifyOwner } : {}),
        ...(actualHead ? { [WORKSPACE_META_KEYS.LAST_HEAD]: actualHead } : {}),
      });
    }
  } catch (error) {
    const msg = `[project-notes] workspace metadata write failed: ${errorText(error)}`;
    if (req.onWarn) req.onWarn(msg);
    else console.warn(msg);
  }
}

function buildPerTaskMetadata(
  input: LaunchInput,
  realPoolId: string | null,
  baselineHead: string | null,
): Record<string, string> | undefined {
  const notifyOwner = input.labels?.["paseo.notify.owner"]?.trim() || null;
  const meta: Record<string, string> = {
    ...(realPoolId ? { [WORKSPACE_META_KEYS.POOL_ID]: realPoolId } : {}),
    ...(notifyOwner ? { "paseo.notify.owner": notifyOwner } : {}),
    ...(baselineHead ? { [WORKSPACE_META_KEYS.LAST_HEAD]: baselineHead } : {}),
  };
  return Object.keys(meta).length > 0 ? meta : undefined;
}

/** Per-task isolated worktree or projectless managed-directory provisioning strategy. */
export class ManagedWorktreeProvisioner implements WorkspaceProvisioner {
  readonly strategy = "managed-worktree" as const;

  canHandle(req: WorkspaceProvisionRequest): boolean {
    return !req.prepared.project || req.input.isolation === "managed" || req.input.isolation === "worktree";
  }

  async provision(req: WorkspaceProvisionRequest): Promise<WorkspaceProvisionResult> {
    const { paseo, input, prepared, realPoolId } = req;
    const project = prepared.project;
    const suffix = launchSuffix(input.launchId);
    const baselineHead = project?.path ? await probeGitHeadShort(project.path) : null;
    const metadata = buildPerTaskMetadata(input, realPoolId, baselineHead);

    const workspace: PaseoWorkspaceHandle = !project || input.isolation === "managed"
      ? (await createManagedWorkspace(paseo, {
          idempotencyKey: `project-notes:${input.launchId}:workspace`,
          title: input.title,
          ...(metadata ? { metadata } : {}),
          scratchFolder: "managed-workspaces",
          scratchPrefix: "task",
          suffix,
        })).workspace
      : await paseo.workspaces.create({
          idempotencyKey: `project-notes:${input.launchId}:workspace`,
          title: input.title,
          ...(metadata ? { metadata } : {}),
          source: {
            kind: "worktree",
            projectId: project.id,
            cwd: project.path,
            action: "branch-off",
            branchName: `notes/${suffix}`,
            worktreeSlug: `notes-${suffix}`,
            ...(input.baseBranch ? { baseBranch: input.baseBranch } : {}),
          },
        });

    await applyPerTaskWorkspaceMetadata(req, workspace, baselineHead);
    return {
      workspaceId: workspace.id,
      spaceId: null,
      workspaceHandle: workspace,
      createdHandle: workspace,
      created: true,
      isSharedSpace: false,
      baselineHead,
    };
  }
}

/** Per-task direct directory provisioning strategy (`isolation === "local"` on an existing repo/directory project). */
export class DirectWorkspaceProvisioner implements WorkspaceProvisioner {
  readonly strategy = "direct-workspace" as const;

  canHandle(req: WorkspaceProvisionRequest): boolean {
    return Boolean(req.prepared.project) && req.input.isolation === "local";
  }

  async provision(req: WorkspaceProvisionRequest): Promise<WorkspaceProvisionResult> {
    const { paseo, input, prepared, realPoolId } = req;
    const project = prepared.project;
    if (!project) {
      throw new Error("DirectWorkspaceProvisioner requires a resolved project");
    }
    const baselineHead = project.path ? await probeGitHeadShort(project.path) : null;
    const metadata = buildPerTaskMetadata(input, realPoolId, baselineHead);

    const workspace = await paseo.workspaces.create({
      idempotencyKey: `project-notes:${input.launchId}:workspace`,
      title: input.title,
      ...(metadata ? { metadata } : {}),
      source: { kind: "directory", projectId: project.id, path: project.path },
    });

    await applyPerTaskWorkspaceMetadata(req, workspace, baselineHead);
    return {
      workspaceId: workspace.id,
      spaceId: null,
      workspaceHandle: workspace,
      createdHandle: workspace,
      created: true,
      isSharedSpace: false,
      baselineHead,
    };
  }
}

export function createDefaultWorkspaceProvisioners(spaces: SpacesService): WorkspaceProvisioner[] {
  return [
    new ReuseWorkspaceProvisioner(spaces),
    new ManagedWorktreeProvisioner(),
    new DirectWorkspaceProvisioner(),
  ];
}

export function selectWorkspaceProvisioner(
  provisioners: readonly WorkspaceProvisioner[],
  req: WorkspaceProvisionRequest,
): WorkspaceProvisioner {
  const matched = provisioners.find(provisioner => provisioner.canHandle(req));
  if (!matched) {
    throw new Error(`No WorkspaceProvisioner available for isolation=${req.input.isolation}`);
  }
  return matched;
}

export function spaceLockPath(root: string, spaceKey: string): string {
  return path.join(root, `space-${createHash("sha256").update(spaceKey).digest("hex").slice(0, 32)}.lock`);
}

// ---------------------------------------------------------------------------
// Stale / Queued Launch Reclaimer
// ---------------------------------------------------------------------------

export interface LaunchQueueReclaimerDeps {
  readonly launchStore: LaunchStore;
  readonly spaces: SpacesService;
  readonly launchLabel: string;
  readonly getWorkflowConfig: () => Promise<WorkflowConfig | null>;
  readonly isStopping: () => boolean;
  readonly getActive: (launchId: string) => { record: Journal; done: Promise<void> } | undefined;
  readonly setActive: (launchId: string, entry: { record: Journal; done: Promise<void> }) => void;
  readonly deleteActiveIfMatch: (launchId: string, done: Promise<void>) => void;
  readonly listActive: () => Iterable<{ record: Journal; done: Promise<void> }>;
  readonly getAccepting: (launchId: string) => Promise<LaunchReceipt> | undefined;
  readonly transitionStage: (record: Journal, next: LaunchJournalStage, opts?: { force?: boolean }) => void;
  readonly executeLaunch: (record: Journal, input: LaunchInput, paseo: Paseo) => Promise<void>;
}

/**
 * Owns FIFO queued-launch reclamation, per-Space concurrency counting, and queue cancellation
 * so `LaunchService` remains focused on launch orchestration.
 */
export class LaunchQueueReclaimer {
  private reclaiming: Promise<void> | null = null;
  private reclaimPending = false;
  private readonly resuming = new Set<string>();

  constructor(private readonly deps: LaunchQueueReclaimerDeps) {}

  isResuming(launchId: string): boolean {
    return this.resuming.has(launchId);
  }

  /** Running pages of one Space; the agent directory is authoritative, SQLite launch records are the offline fallback. */
  async runningInSpace(paseo: Paseo, workspaceId: string, excludeLaunchId?: string): Promise<number> {
    const seenAgents = new Set<string>();
    const seenLaunches = new Set<string>();
    let count = 0;
    let listed = false;
    try {
      let cursor: string | undefined;
      let complete = false;
      const visited = new Set<string>();
      for (let page = 0; page < 50; page++) {
        const result = await withTimeout(
          paseo.agents.list({ filter: { includeArchived: false }, page: { limit: 200, ...(cursor ? { cursor } : {}) } }),
          5_000,
          t("serverLaunch.agentLookupTimeout"),
        );
        for (const { agent } of result.entries) {
          if (agent.workspaceId !== workspaceId) continue;
          seenAgents.add(agent.id);
          const launchId = (agent.labels ?? {})[this.deps.launchLabel];
          if (launchId) seenLaunches.add(launchId);
          if (agent.archivedAt || !isActiveLaunchAgentStatus(agent.status)) continue;
          count++;
        }
        if (!result.pageInfo?.hasMore) { complete = true; break; }
        const next = result.pageInfo.nextCursor;
        if (!next || visited.has(next)) break;
        visited.add(next);
        cursor = next;
      }
      listed = complete;
    } catch {
      listed = false;
    }

    if (!listed) {
      count = 0;
      seenAgents.clear();
      seenLaunches.clear();
      for (const record of await this.deps.launchStore.listByWorkspaceId(workspaceId)) {
        if (record.stage !== "started" || !record.agentId || record.archivedAt) continue;
        count++;
        seenAgents.add(record.agentId);
        seenLaunches.add(record.launchId);
      }
    } else {
      const missingRecords = (await this.deps.launchStore.listByWorkspaceId(workspaceId)).filter(
        record =>
          record.stage === "started" && record.agentId && !record.archivedAt
          && record.launchId !== excludeLaunchId && !seenAgents.has(record.agentId),
      );
      if (missingRecords.length > 0) {
        const limit = pLimit(6);
        await Promise.all(missingRecords.slice(0, 40).map(record => limit(async () => {
          const candidate = await readAgentSnapshotByRef(paseo, record.agentId!);
          if (!candidate) return;
          seenAgents.add(record.agentId!);
          seenLaunches.add(record.launchId);
          const status = typeof candidate.status === "string" ? candidate.status : "";
          if (!candidate.archivedAt && isActiveLaunchAgentStatus(status)) count++;
        })));
      }
    }

    for (const { record } of this.deps.listActive()) {
      if (record.workspaceId !== workspaceId || record.launchId === excludeLaunchId) continue;
      if (isSettledLaunchStage(record.stage) && record.stage !== "started") continue;
      if (record.stage === "prepared" || record.stage === "creating_workspace") continue;
      if (record.agentId && seenAgents.has(record.agentId)) continue;
      if (seenLaunches.has(record.launchId)) continue;
      count++;
    }
    return count;
  }

  /** Resume queued launches in FIFO order when their Space has a free concurrent slot. */
  async reclaimQueued(paseo: Paseo): Promise<void> {
    if (this.deps.isStopping()) return;
    if (this.reclaiming) {
      this.reclaimPending = true;
      return this.reclaiming;
    }
    let run!: Promise<void>;
    run = (async () => {
      try {
        for (;;) {
          this.reclaimPending = false;
          if (this.deps.isStopping()) return;
          await this.doReclaim(paseo);
          if (this.reclaimPending && !this.deps.isStopping()) continue;
          if (this.reclaiming === run) this.reclaiming = null;
          return;
        }
      } finally {
        if (this.reclaiming === run) this.reclaiming = null;
        if (this.reclaimPending && !this.deps.isStopping()) {
          this.reclaimPending = false;
          void this.reclaimQueued(paseo).catch(error => console.warn(`[project-notes] woken queue failed: ${errorText(error)}`));
        }
      }
    })();
    this.reclaiming = run;
    return run;
  }

  private async doReclaim(paseo: Paseo): Promise<void> {
    const config = await this.deps.getWorkflowConfig();
    if (!config || config.space.mode === "per-task") return;
    const records = await this.deps.launchStore.listByStatus("queued");
    if (!records.length) return;
    const file = await this.deps.spaces.read();
    const base = new Map<string, number>();
    const reserved = new Map<string, number>();

    for (const record of records) {
      const active = this.deps.getActive(record.launchId);
      if (active) {
        if (active.record.stage === "queued") {
          void active.done.then(() => this.reclaimQueued(paseo)).catch(() => undefined);
        }
        continue;
      }
      const accepting = this.deps.getAccepting(record.launchId);
      if (accepting) {
        void accepting.then(() => this.reclaimQueued(paseo)).catch(() => undefined);
        continue;
      }
      const workspaceId = record.workspaceId;
      if (!workspaceId) continue;
      const entry = Object.values(file.entries).find(value => value.workspaceId === workspaceId);
      if (!entry || entry.state === "archived") {
        await this.rejectQueued(record.launchId, t("spaces.spaceClosed"));
        continue;
      }
      if (!base.has(workspaceId)) base.set(workspaceId, await this.runningInSpace(paseo, workspaceId));
      const used = base.get(workspaceId)! + (reserved.get(workspaceId) ?? 0);
      if (used >= config.space.concurrent) continue;
      const input = await this.deps.launchStore.readQueuedInput(record.launchId).catch(() => null);
      if (!input) {
        await this.rejectQueued(record.launchId, t("serverLaunch.queueInputMissing"));
        continue;
      }
      const current = await this.deps.launchStore.read(record.launchId);
      if (!current || current.stage !== "queued") continue;

      reserved.set(workspaceId, (reserved.get(workspaceId) ?? 0) + 1);
      this.resuming.add(record.launchId);
      const op = (async () => {
        const lock = await acquireFileLock(this.deps.launchStore.runLock(record.launchId));
        try {
          const latest = await this.deps.launchStore.read(record.launchId);
          if (!latest || latest.stage !== "queued") return;
          const activeEntry = this.deps.getActive(record.launchId);
          if (activeEntry) activeEntry.record = latest;
          await this.deps.executeLaunch(latest, input, paseo);
        } finally {
          await lock.release().catch(() => undefined);
        }
      })().finally(() => this.resuming.delete(record.launchId));

      this.deps.setActive(record.launchId, { record: current, done: op });
      void op
        .finally(() => this.deps.deleteActiveIfMatch(record.launchId, op))
        .catch(() => undefined);
    }
  }

  async rejectQueued(launchId: string, error: string): Promise<void> {
    if (this.resuming.has(launchId)) return;
    const record = await this.deps.launchStore.read(launchId);
    if (!record || record.stage !== "queued") return;
    const next: Journal = { ...record, error };
    this.deps.transitionStage(next, "rejected");
    await this.deps.launchStore.save(next);
    await this.deps.launchStore.clearQueuedInput(launchId);
  }

  /** Cancel one queued launch; a launch already started or finished is refused. */
  async cancelQueued(launchId: string): Promise<void> {
    const record = await this.deps.launchStore.read(launchId);
    if (!record) throw new Error(t("serverLaunch.invalidId"));
    if (record.stage === "rejected") return;
    if (record.stage !== "queued" || this.resuming.has(launchId)) throw new Error(t("serverLaunch.notQueued"));
    const next: Journal = { ...record, error: t("spaces.queuedCancelled") };
    this.deps.transitionStage(next, "rejected");
    await this.deps.launchStore.save(next);
    await this.deps.launchStore.clearQueuedInput(launchId);
  }

  /** Cancel every queued page of a Space, e.g. when the person closes it by hand. */
  async cancelQueuedInWorkspace(workspaceId: string): Promise<void> {
    for (const record of await this.deps.launchStore.listByWorkspaceId(workspaceId)) {
      if (record.stage === "queued" && !this.resuming.has(record.launchId)) {
        await this.rejectQueued(record.launchId, t("spaces.spaceClosed"));
      }
    }
  }

  async stop(): Promise<void> {
    this.reclaimPending = false;
    if (this.reclaiming) {
      await Promise.allSettled([this.reclaiming]);
    }
  }
}
