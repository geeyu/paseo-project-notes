import { createHash } from "node:crypto";
import path from "node:path";
import PQueue from "p-queue";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { PaseoWorkspaceHandle } from "@getpaseo/client";
import type { AnalyzeInput, AnalyzeResult } from "../shared/analyze";
import { INBOX_PROJECT_ID } from "../shared/board";
import type { DesignArchetype } from "../shared/canvas/design";
import { buildDesignLaunchPrompt, inferDesignIntent, type DesignIntentFocus } from "../shared/canvas/intent";
import { ENABLED_LABEL } from "../shared/canvas/prompts";
import type { UiTokenTheme } from "../shared/canvas/themes";
import { effectiveItemPoolId } from "../shared/display-labels";
import {
  launchInputSchema,
  type BindableWorkspace,
  type ChatNote,
  type LaunchAgent,
  type LaunchInput,
  type LaunchOptions,
  type LaunchReceipt,
  type LaunchRecord,
} from "../shared/launch";
import { WORKSPACE_META_KEYS } from "../shared/space-checklist-schema";
import { t } from "../shared/text";
import type { WorkflowConfig } from "../shared/workflows";
import { keyFromDirectory } from "./canvas/paths";
import { invalidateDaemonWorkspaceCache, restoreWorkspace, unarchiveAgent } from "./daemon-rpc";
import { ProjectDirectory } from "./dashboard";
import { updateDesignKeyMeta } from "./design-library";
import { acquireFileLock, isFileLockHeld } from "./file-lock";
import {
  bindableWorkspaces as listBindableWorkspaces,
  bindNewWorkspace,
  bindWorkspace,
  draftFromAgent as buildDraftFromAgent,
  unbindWorkspace,
  type LaunchBindRuntime,
} from "./launch-bind";
import {
  agentPresets,
  budget,
  clearProviderCatalogs,
  clip,
  defaultProvider,
  loadLaunchOptions,
  managedCatalogDirectory,
  MAX_ERROR_CHARS,
  providerCatalog,
  type AgentPreset,
} from "./launch-presets";
import {
  createDefaultWorkspaceProvisioners,
  DirectWorkspaceProvisioner,
  LaunchQueueReclaimer,
  ManagedWorktreeProvisioner,
  ReuseWorkspaceProvisioner,
  selectWorkspaceProvisioner,
  spaceLockPath,
  type WorkspaceProvisioner,
  type WorkspaceProvisionRequest,
  type WorkspaceProvisionResult,
} from "./launch-provisioner";
import {
  attachmentText,
  createManagedWorkspace,
  findAgentByLaunchLabel,
  findWorkspaceByLaunchSlug,
  LaunchStore,
  launchSuffix,
  listItemAgents,
  MAX_LISTED_RECORDS,
  syncWorktreeBaselineHead,
  toLaunchReceipt,
  toLaunchRecord,
  validateLaunchInput,
  type Journal,
  type PreparedLaunch,
  type WorkspaceOwnershipInfo,
} from "./launch-store";
import { LinkStore } from "./links";
import { resolveNoteRepoId } from "./orchestrate";
import { SpacesService, spaceKeyForNote } from "./spaces";
import {
  isPendingLaunchStage,
  isTerminalLaunchStage,
  transitionLaunchState,
  type LaunchJournalStage,
} from "./statechart";
import { BoardStore, defaultStorageRoot } from "./store";
import { formatSkillGuidance, resolveDesignStageSkills, type WorkflowStore } from "./workflows";

export { agentPresets, clearProviderCatalogs, loadLaunchOptions, type AgentPreset };
export { createManagedWorkspace, LaunchStore, type WorkspaceOwnershipInfo };
export {
  createDefaultWorkspaceProvisioners,
  DirectWorkspaceProvisioner,
  LaunchQueueReclaimer,
  ManagedWorktreeProvisioner,
  ReuseWorkspaceProvisioner,
  selectWorkspaceProvisioner,
  type WorkspaceProvisioner,
  type WorkspaceProvisionRequest,
  type WorkspaceProvisionResult,
};

type Paseo = PluginHandlerContext["paseo"];
type Prepared = PreparedLaunch;
const message = (e: unknown) => (e instanceof Error ? e.message : t("serverLaunch.operationFailed"));

/** The labels `start()` puts on the agent it creates. */
export const LAUNCH_LABEL = "project-notes.launch-id", ITEM_LABEL = "project-notes.item-id";

/** Typed statechart error thrown on any illegal launch stage transition without `{ force: true }`. */
export class InvalidLaunchTransitionError extends Error {
  readonly code = "INVALID_LAUNCH_TRANSITION" as const;

  constructor(
    readonly launchId: string,
    readonly from: LaunchJournalStage,
    readonly to: LaunchJournalStage,
    readonly reason: "terminal_state" | "invalid_transition",
  ) {
    super(`Illegal launch stage transition for ${launchId}: ${from} -> ${to} (${reason})`);
    this.name = "InvalidLaunchTransitionError";
  }
}

export interface LaunchServiceOptions {
  /** When present, launches follow the configured Space mode; absent keeps the legacy per-task behaviour. */
  workflows?: WorkflowStore;
  config?: WorkflowConfig;
  spaces?: SpacesService;
  /** First-class relation graph store for Space <-> Design <-> Task synchronization. */
  links?: LinkStore;
  /** The pool library, read when an independent design picks its default repository and records pool ownership. */
  taxonomy?: { read(): Promise<{ pools: Array<{ id: string; repoIds?: readonly string[] }> }> };
  /** Optional custom workspace provisioner strategies (defaults to Reuse -> ManagedWorktree -> Direct). */
  provisioners?: readonly WorkspaceProvisioner[];
  /** Optional callback invoked when a launch links a task to a workspace (`space_task`). */
  onSpaceTaskLinked?: (info: { workspaceId: string; itemId: string; title?: string | null }) => void;
}

/**
 * Orchestrates asynchronous task & design launches using strict `transitionLaunchState` enforcement,
 * `WorkspaceProvisioner` strategies, `LaunchQueueReclaimer`, SQLite WAL v2 `LaunchStore` persistence,
 * and `p-queue` per-Space serialization.
 */
export class LaunchService {
  private accepting = new Map<string, Promise<LaunchReceipt>>();
  private active = new Map<string, { record: Journal; done: Promise<void> }>();
  private stopping = false;
  /** Per-Space `p-queue` gate: concurrent check and page creation of one Space never interleave. */
  private spaceGates = new Map<string, PQueue>();
  private readonly launchStore: LaunchStore;
  private readonly spaces: SpacesService;
  private readonly links: LinkStore;
  private readonly provisioners: readonly WorkspaceProvisioner[];
  private readonly reclaimer: LaunchQueueReclaimer;
  private readonly bindRuntime: LaunchBindRuntime;

  constructor(
    private readonly boards: BoardStore,
    private readonly projects = new ProjectDirectory(),
    private readonly root = path.join(defaultStorageRoot(), "..", "launches"),
    private readonly options: LaunchServiceOptions = {},
  ) {
    this.launchStore = new LaunchStore(this.root);
    this.spaces = options.spaces ?? new SpacesService();
    const defaultLinksFile = path.basename(this.root) === "launches"
      ? path.join(path.dirname(this.root), "links.json")
      : path.join(this.root, "links.json");
    this.links = options.links ?? new LinkStore({ file: defaultLinksFile });
    this.provisioners = options.provisioners ?? createDefaultWorkspaceProvisioners(this.spaces);
    this.reclaimer = new LaunchQueueReclaimer({
      launchStore: this.launchStore,
      spaces: this.spaces,
      launchLabel: LAUNCH_LABEL,
      getWorkflowConfig: () => this.workflowConfig(),
      isStopping: () => this.stopping,
      getActive: id => this.active.get(id),
      setActive: (id, entry) => { this.active.set(id, entry); },
      deleteActiveIfMatch: (id, done) => {
        if (this.active.get(id)?.done === done) this.active.delete(id);
      },
      listActive: () => this.active.values(),
      getAccepting: id => this.accepting.get(id),
      transitionStage: (record, next, opts) => this.advanceStage(record, next, opts),
      executeLaunch: (record, input, paseo) => this.run(record, input, paseo),
    });
    this.bindRuntime = {
      boards: this.boards,
      links: this.links,
      scanRecords: () => this.scanRecords(),
      save: record => this.save(record),
      deleteRecord: id => this.deleteRecord(id),
      read: id => this.read(id),
    };
  }

  private async workflowConfig(): Promise<WorkflowConfig | null> {
    if (this.options.config) return this.options.config;
    if (this.options.workflows) return (await this.options.workflows.read()).config;
    return null;
  }

  // Storage delegation wrappers kept on LaunchService for `LaunchBindRuntime` and unit-test spies.
  private read(id: string): Promise<Journal | null> { return this.launchStore.read(id); }
  private save(record: Journal): Promise<void> { return this.launchStore.save(record); }
  private deleteRecord(id: string): Promise<void> { return this.launchStore.deleteRecord(id); }
  private scanRecords(): Promise<LaunchRecord[]> { return this.launchStore.scanRecords(); }
  private saveQueuedInput(input: LaunchInput): Promise<void> { return this.launchStore.saveQueuedInput(input); }
  private clearQueuedInput(id: string): Promise<void> { return this.launchStore.clearQueuedInput(id); }

  /**
   * Advances a launch journal stage strictly through `transitionLaunchState` / `LAUNCH_TRANSITION_TABLE`.
   * Throws `InvalidLaunchTransitionError` on any illegal stage jump unless `{ force: true }` is passed
   * for explicit error-recovery or reset paths.
   */
  advanceStage(
    record: Journal,
    next: LaunchJournalStage,
    options: { force?: boolean } = {},
  ): void {
    if (record.stage === next) return;
    const verdict = transitionLaunchState(record.stage, next, options);
    if (!verdict.allowed) {
      throw new InvalidLaunchTransitionError(record.launchId, record.stage, next, verdict.reason);
    }
    record.stage = verdict.to;
  }

  private effectiveStage(record: Pick<LaunchRecord, "launchId" | "stage">): LaunchJournalStage {
    return isPendingLaunchStage(record.stage) && !this.active.has(record.launchId) && !this.accepting.has(record.launchId)
      ? "uncertain"
      : record.stage;
  }

  private checkAlive() { if (this.stopping) throw new Error(t("serverLaunch.reloading")); }

  async status(id: string, paseo?: Paseo): Promise<LaunchReceipt | null> {
    let record = await this.read(id);
    const running = this.active.get(id);
    if (record && isTerminalLaunchStage(record.stage) && running && isTerminalLaunchStage(running.record.stage)) {
      await running.done;
      record = await this.read(id);
    }
    if (!record) return null;
    if (record.stage !== "started" && record.stage !== "rejected" && record.stage !== "queued" && !this.active.has(id) && !this.accepting.has(id)) {
      if (await isFileLockHeld(this.launchStore.runLock(id))) return toLaunchReceipt(record, true);
      let lookupComplete = false, agentLookupComplete = Boolean(record.agentId), found: { agentId: string; workspaceId: string | null } | null = null;
      let workspaceId = record.workspaceId, projectId = record.projectId, isolation = record.isolation;
      if (paseo && !record.agentId) {
        try {
          found = await findAgentByLaunchLabel(paseo, id, LAUNCH_LABEL);
          workspaceId ??= found?.workspaceId ?? null;
          agentLookupComplete = true;
        } catch { /* A failed lookup is not proof that no resource exists. */ }
      }
      if (paseo && !workspaceId && !found && !record.agentId && isolation !== "local" && isolation !== "managed") {
        try {
          const result = await findWorkspaceByLaunchSlug(paseo, id, projectId ?? undefined);
          workspaceId = result.workspace?.id ?? null;
          if (result.workspace) { projectId = result.workspace.projectId ?? projectId; isolation = "worktree"; }
          lookupComplete = agentLookupComplete && result.complete;
        } catch { /* Keep uncertain when a complete read-only scan is unavailable. */ }
      }
      const latest = await this.read(id);
      if (latest && (latest.stage !== record.stage || latest.workspaceId !== record.workspaceId || latest.agentId !== record.agentId)) {
        return toLaunchReceipt(latest, true);
      }
      if (record.stage === "prepared" && record.projectId && isolation === "worktree" && lookupComplete && !workspaceId && !found && !record.agentId) {
        const rejected: Journal = { ...record, error: t("serverLaunch.interruptedBeforeCreate") };
        this.advanceStage(rejected, "rejected");
        await this.save(rejected);
        return toLaunchReceipt(rejected, true);
      }
      const recovered: Journal = {
        ...record,
        projectId,
        isolation,
        workspaceId,
        agentId: record.agentId ?? found?.agentId ?? null,
        error: record.stage === "uncertain" ? record.error : t("serverLaunch.interruptedUncertain"),
      };
      this.advanceStage(recovered, "uncertain");
      if (found || workspaceId !== record.workspaceId) await this.save(recovered);
      return toLaunchReceipt(recovered, true);
    }
    return toLaunchReceipt(record, true);
  }

  async start(raw: LaunchInput, paseo: Paseo): Promise<LaunchReceipt> {
    const input = launchInputSchema.parse(raw);
    const ongoing = this.accepting.get(input.launchId);
    if (ongoing) {
      await ongoing;
      const stored = await this.read(input.launchId);
      if (!stored || stored.inputHash !== this.hash(input)) throw new Error(t("serverLaunch.idReused"));
      return toLaunchReceipt(stored, true);
    }
    const operation = this.accept(input, paseo);
    this.accepting.set(input.launchId, operation);
    try { return await operation; }
    finally { if (this.accepting.get(input.launchId) === operation) this.accepting.delete(input.launchId); }
  }
  private hash(input: LaunchInput) { return createHash("sha256").update(JSON.stringify(input)).digest("hex"); }

  /** Starts an independent design (no note): supports both repo-backed worktrees and repo-less drawing mode. */
  async startStandaloneDesign(
    input: { launchId: string; brief: string; poolId?: string; noteId?: string; profileId?: string; archetype?: DesignArchetype; focus?: DesignIntentFocus; theme?: UiTokenTheme; repoMode?: "auto" | "none" },
    paseo: Paseo,
  ): Promise<{ agentId: string; workspaceId: string }> {
    const { launchId, brief, profileId, archetype, focus, theme } = input;
    const poolId = input.poolId && input.poolId !== INBOX_PROJECT_ID ? input.poolId : undefined;
    const noteId = input.noteId?.trim() || undefined;
    const intent = inferDesignIntent(brief, { ...(archetype ? { archetype } : {}), ...(focus ? { focus } : {}) });
    const repoMode = input.repoMode ?? (!poolId && intent.suggestedRepoMode === "none" ? "none" : "auto");
    const listed = await this.projects.list(paseo).catch(() => []);
    const valid = new Set(listed.map(project => project.projectId));
    const library = await this.options.taxonomy?.read().catch(() => null) ?? null;
    const pool = poolId ? library?.pools.find(value => value.id === poolId) : undefined;
    const useRepo = repoMode !== "none" && !(pool && (pool.repoIds?.length ?? 0) === 0);
    const repoId = useRepo
      ? resolveNoteRepoId({ poolRepoIds: pool?.repoIds ?? [], firstProjectId: listed[0]?.projectId }, valid)
      : null;

    const suffix = launchSuffix(launchId);
    let providers: LaunchOptions["providers"];
    let agents: LaunchOptions["agents"];
    let project: LaunchOptions["project"] = null;
    if (repoId) {
      const options = await loadLaunchOptions(paseo, repoId, async () => listed);
      project = options.project;
      providers = options.providers;
      agents = options.agents;
    } else {
      const catalogDir = await managedCatalogDirectory();
      const [catalog, presetList] = await Promise.all([
        providerCatalog(paseo, catalogDir, budget(24_000)),
        agentPresets(paseo).catch(() => []),
      ]);
      providers = catalog.some(provider => provider.status === "loading")
        ? await providerCatalog(paseo, catalogDir, budget(24_000), true)
        : catalog;
      agents = presetList.map(({ id, name, provider, model, modeId, thinkingOptionId, notes }) => ({
        id, name, provider, model, modeId, thinkingOptionId, notes,
      }));
    }

    const picked = await defaultProvider(paseo, providers, agents, profileId);
    const title = `设计：${brief.trim().slice(0, 40)}`; // i18n-ignore
    let workspace: PaseoWorkspaceHandle;
    let fallbackDir: string | null = null;
    if (project) {
      workspace = await paseo.workspaces.create({
        idempotencyKey: `project-notes:${launchId}:workspace`,
        title,
        ...(poolId ? { metadata: { [WORKSPACE_META_KEYS.POOL_ID]: poolId } } : {}),
        source: project.kind === "git"
          ? { kind: "worktree", projectId: project.id, cwd: project.path, action: "branch-off", branchName: `design/${suffix}`, worktreeSlug: `design-${suffix}` }
          : { kind: "directory", projectId: project.id, path: project.path },
      });
    } else {
      const created = await createManagedWorkspace(paseo, {
        idempotencyKey: `project-notes:${launchId}:workspace`,
        title,
        ...(poolId ? { metadata: { [WORKSPACE_META_KEYS.POOL_ID]: poolId } } : {}),
        scratchFolder: "design-workspaces",
        scratchPrefix: "design",
        suffix,
      });
      workspace = created.workspace;
      fallbackDir = created.fallbackDir;
    }
    if (poolId) {
      const directory = workspace.directory ?? workspace.current()?.workspaceDirectory ?? fallbackDir;
      if (directory) await updateDesignKeyMeta(keyFromDirectory(directory), { poolId });
      await this.links.setSpaceProject(workspace.id, poolId).catch(() => undefined);
      await workspace.setMetadata({ [WORKSPACE_META_KEYS.POOL_ID]: poolId }).catch(() => undefined);
    }
    if (noteId) {
      await this.links.link({
        relation: "space_task",
        fromType: "space",
        fromId: workspace.id,
        toType: "task",
        toId: noteId,
      }).catch(() => undefined);
    }
    const ownershipHints: string[] = [];
    if (poolId) {
      ownershipHints.push(`- Project (poolId / projectId): \`${poolId}\` (pass \`projectId: "${poolId}"\` to \`design_create\`)`);
    }
    if (noteId) {
      ownershipHints.push(`- Linked task (noteId / taskId): \`${noteId}\` (pass \`taskIds: ["${noteId}"]\` to \`design_create\`)`);
    }
    const ownershipSection = ownershipHints.length > 0
      ? `\n\n## Ownership (must pass to design_create)\n${ownershipHints.join("\n")}`
      : "";
    const workflowConfig = await this.workflowConfig().catch(() => null);
    const skillGuidance = workflowConfig ? formatSkillGuidance(resolveDesignStageSkills(workflowConfig), workflowConfig.skills.mode) : "";
    const agent = await workspace.agents.create({
      idempotencyKey: `project-notes:${launchId}:agent`,
      config: {
        provider: `${picked.providerId}/${picked.modelId}`,
        ...(picked.modeId ? { modeId: picked.modeId } : {}),
        ...(picked.thinkingOptionId ? { thinkingOptionId: picked.thinkingOptionId } : {}),
        ...(picked.options ? { options: picked.options } : {}),
      },
      title,
      autoArchive: false,
      labels: { [ENABLED_LABEL]: "true", ...(noteId ? { [ITEM_LABEL]: noteId } : {}) },
      prompt: `${buildDesignLaunchPrompt(brief, intent, theme)}${ownershipSection}${skillGuidance}`,
    });
    return { agentId: agent.id, workspaceId: workspace.id };
  }

  private async accept(input: LaunchInput, paseo: Paseo): Promise<LaunchReceipt> {
    this.checkAlive();
    const existing = await this.read(input.launchId);
    if (existing) {
      if (existing.inputHash !== this.hash(input)) throw new Error(t("serverLaunch.idReusedCheck"));
      return (await this.status(input.launchId, paseo))!;
    }
    let lock: Awaited<ReturnType<typeof acquireFileLock>>;
    try { lock = await acquireFileLock(this.launchStore.runLock(input.launchId)); }
    catch (error) {
      const running = await this.read(input.launchId);
      if (!running) throw error;
      if (running.inputHash !== this.hash(input)) throw new Error(t("serverLaunch.idReusedCheck"));
      return (await this.status(input.launchId, paseo))!;
    }
    try {
      const raced = await this.read(input.launchId);
      if (raced) {
        await lock.release();
        if (raced.inputHash !== this.hash(input)) throw new Error(t("serverLaunch.idReusedCheck"));
        return (await this.status(input.launchId, paseo))!;
      }
      const record: Journal = {
        launchId: input.launchId,
        inputHash: this.hash(input),
        projectId: input.projectId,
        isolation: input.isolation,
        itemId: input.itemId,
        sourceProjectId: input.sourceProjectId,
        createdAt: new Date().toISOString(),
        stage: "prepared",
        workspaceId: null,
        agentId: null,
        error: null,
        ...(input.labels ? { labels: input.labels } : {}),
        ...(input.poolId !== undefined ? { poolId: input.poolId } : {}),
        ...(input.poolName !== undefined ? { poolName: input.poolName } : {}),
        ...(input.defId ? { defId: input.defId } : {}),
        ...(input.workflowStage ? { workflowStage: input.workflowStage } : {}),
        ...(input.workflowVersion !== undefined ? { workflowVersion: input.workflowVersion } : {}),
      };
      await this.save(record);
      const run = Promise.resolve().then(() => this.run(record, input, paseo));
      const done = run.finally(async () => {
        await lock.release().catch(() => undefined);
        if (this.active.get(input.launchId)?.done === done) this.active.delete(input.launchId);
      });
      this.active.set(input.launchId, { record, done });
      void done.catch(() => undefined);
      return toLaunchReceipt(record);
    } catch (error) {
      await lock.release().catch(() => undefined);
      throw error;
    }
  }

  private validate(input: LaunchInput, paseo: Paseo): Promise<Prepared> {
    return validateLaunchInput(input, paseo, this.boards, this.projects);
  }

  /** Serialize launches targeting one Space via `p-queue` (`concurrency: 1`). */
  private withSpaceGate<T>(key: string, fn: () => Promise<T>): Promise<T> {
    let gate = this.spaceGates.get(key);
    if (!gate) {
      gate = new PQueue({ concurrency: 1 });
      this.spaceGates.set(key, gate);
    }
    return gate.add(fn).finally(() => {
      if (gate!.size === 0 && gate!.pending === 0 && this.spaceGates.get(key) === gate) {
        this.spaceGates.delete(key);
      }
    });
  }

  private async run(record: Journal, input: LaunchInput, paseo: Paseo): Promise<void> {
    try {
      const prepared = await this.validate(input, paseo);
      const config = await this.workflowConfig();
      this.checkAlive();
      this.advanceStage(record, "creating_workspace");
      await this.save(record);
      this.checkAlive();

      const realPoolId = effectiveItemPoolId(prepared.note);
      const spaceKey = config
        ? spaceKeyForNote(config.space.mode, prepared.note, prepared.project?.id ?? null)
        : null;

      const provisionReq: WorkspaceProvisionRequest = {
        paseo,
        launchId: record.launchId,
        input,
        prepared,
        config,
        realPoolId,
        spaceKey,
        onWorkspaceReplaced: async (fromId, toId) => {
          await this.migrateWorkspace(fromId, toId).catch(() => undefined);
          await this.links.migrateWorkspaceLinks(fromId, toId).catch(() => undefined);
        },
        onPoolBound: async (workspaceId, poolId) => {
          await this.links.setSpaceProject(workspaceId, poolId).catch(() => undefined);
        },
      };

      const provisioner = selectWorkspaceProvisioner(this.provisioners, provisionReq);
      if (provisioner.strategy === "reuse-workspace" && config && spaceKey) {
        await this.runInSharedSpace(record, input, prepared, paseo, config, spaceKey, provisioner, provisionReq);
      } else {
        const provisioned = await provisioner.provision(provisionReq);
        record.workspaceId = provisioned.workspaceId;
        this.advanceStage(record, "workspace_ready");
        await this.save(record);
        await this.createPage(record, input, prepared, provisioned.workspaceHandle);
      }
    } catch (e) {
      const noMutation = record.stage === "prepared" || record.stage === "queued";
      // Error-recovery fallback (`!noMutation`): explicitly uses `{ force: true }` so post-`started` fsync failures downgrade cleanly to `uncertain`.
      this.advanceStage(record, noMutation ? "rejected" : "uncertain", { force: !noMutation });
      const failure = noMutation ? "serverLaunch.failedBeforeCreate" : "serverLaunch.failedUncertain";
      const guidanceLength = Array.from(t(failure, { cause: "" })).length;
      const cause = clip(message(e), Math.max(1, Math.min(MAX_ERROR_CHARS, MAX_ERROR_CHARS + 100 - guidanceLength)));
      record.error = t(failure, { cause });
      try { await this.save(record); } catch { /* A prior durable stage still prevents automatic replay after restart. */ }
      await this.clearQueuedInput(input.launchId);
    }
  }

  private async runInSharedSpace(
    record: Journal,
    input: LaunchInput,
    prepared: Prepared,
    paseo: Paseo,
    config: WorkflowConfig,
    spaceKey: string,
    provisioner: WorkspaceProvisioner,
    provisionReq: WorkspaceProvisionRequest,
  ): Promise<void> {
    await this.withSpaceGate(spaceKey, async () => {
      const spaceLock = await acquireFileLock(spaceLockPath(this.root, spaceKey));
      try {
        const provisioned = await provisioner.provision(provisionReq);
        const workspaceId = provisioned.workspaceId;
        record.workspaceId = workspaceId;
        record.spaceId = provisioned.spaceId ?? workspaceId;
        this.advanceStage(record, "workspace_ready");
        await this.save(record);
        this.checkAlive();

        const running = provisioned.created ? 0 : await this.reclaimer.runningInSpace(paseo, workspaceId, record.launchId);
        if (running >= config.space.concurrent) {
          this.advanceStage(record, "queued");
          record.error = null;
          await this.saveQueuedInput(input);
          await this.save(record);
          return;
        }
        if (provisioned.created && prepared.project && provisioned.spaceIsolation === "worktree") {
          await syncWorktreeBaselineHead(
            paseo,
            workspaceId,
            provisioned.createdHandle,
            prepared.project.path,
            provisioned.baselineHead,
            error => {
              console.warn(`[project-notes] shared worktree LAST_HEAD metadata write failed: ${message(error)}`);
            },
          );
        }
        if (!prepared.project || provisioned.spaceIsolation === "managed") {
          try { await this.spaces.bindDesign(paseo, workspaceId, input.itemId); }
          catch (error) { console.warn(`[project-notes] managed space design metadata write failed: ${message(error)}`); }
        } else {
          await this.spaces.bindDesign(paseo, workspaceId, input.itemId);
        }
        await this.createPage(record, input, prepared, provisioned.workspaceHandle);
      } finally {
        await spaceLock.release().catch(() => undefined);
      }
    });
  }

  private async createPage(record: Journal, input: LaunchInput, prepared: Prepared, agentWorkspace: PaseoWorkspaceHandle): Promise<void> {
    this.checkAlive();
    this.advanceStage(record, "creating_agent");
    await this.save(record);
    this.checkAlive();

    const eventSaveQueue = new PQueue({ concurrency: 1 });
    let settled = false;
    let agent: Awaited<ReturnType<PaseoWorkspaceHandle["agents"]["create"]>>;
    try {
      agent = await agentWorkspace.agents.create({
        idempotencyKey: `project-notes:${input.launchId}:agent`,
        onEvent: snapshot => {
          if (settled || !snapshot.agentId || snapshot.agentId === record.agentId) return;
          record.agentId = snapshot.agentId;
          if (record.stage !== "started") {
            this.advanceStage(record, "agent_ready");
            const copy: Journal = { ...record };
            void eventSaveQueue.add(() => (settled ? undefined : this.save(copy))).catch(() => undefined);
          }
        },
        config: {
          provider: `${input.provider}/${input.model}`,
          ...(input.modeId ? { modeId: input.modeId } : {}),
          ...(input.thinkingOptionId ? { thinkingOptionId: input.thinkingOptionId } : {}),
          ...(prepared.options ? { options: prepared.options } : {}),
        },
        title: input.title,
        autoArchive: false,
        labels: { ...(input.labels ?? {}), [LAUNCH_LABEL]: input.launchId, [ITEM_LABEL]: input.itemId },
        prompt: [input.prompt, ...prepared.attachments.map(attachmentText)].join("\n\n"),
        clientMessageId: `project-notes-${input.launchId}`,
      });
    } finally {
      settled = true;
      await eventSaveQueue.onIdle();
    }
    record.agentId = agent.id;
    record.pageId = agent.id;
    this.advanceStage(record, "started");
    record.error = null;
    await this.save(record);
    if (record.workspaceId && record.itemId) {
      const linked = await this.links.link({
        relation: "space_task",
        fromType: "space",
        fromId: record.workspaceId,
        toType: "task",
        toId: record.itemId,
      }).then(() => true, () => false);
      if (linked && this.options.onSpaceTaskLinked) {
        try {
          const maybePromise: unknown = this.options.onSpaceTaskLinked({
            workspaceId: record.workspaceId,
            itemId: record.itemId,
            title: prepared.note.title ?? input.title ?? null,
          });
          if (maybePromise && typeof (maybePromise as { catch?: unknown }).catch === "function") {
            void (maybePromise as Promise<unknown>).catch(() => undefined);
          }
        } catch { /* Never break launch on notification hook error */ }
      }
    }
    await this.clearQueuedInput(input.launchId);
  }

  /** Resume queued launches in FIFO order when their Space has a free concurrent slot; called from reads and agent events. */
  reclaimQueued(paseo: Paseo): Promise<void> {
    return this.reclaimer.reclaimQueued(paseo);
  }

  /** Cancel one queued launch; a launch already started or finished is refused. */
  cancelQueued(launchId: string): Promise<void> {
    return this.reclaimer.cancelQueued(launchId);
  }

  /** Cancel every queued page of a Space, e.g. when the person closes it by hand. */
  cancelQueuedInWorkspace(workspaceId: string): Promise<void> {
    return this.reclaimer.cancelQueuedInWorkspace(workspaceId);
  }

  // ---- Workspace binding, restore, & ledger queries ----------------------------------

  bindableWorkspaces(
    paseo: Paseo,
    extraWorkspaceIds?: Iterable<string>,
    agentIdByWorkspace?: ReadonlyMap<string, string>,
  ): Promise<BindableWorkspace[]> {
    return listBindableWorkspaces(paseo, extraWorkspaceIds, agentIdByWorkspace);
  }

  bind(input: { itemId: string; sourceProjectId: string; workspaceId: string; agentId?: string; syncDesigns?: boolean }, paseo: Paseo): Promise<LaunchRecord> {
    return bindWorkspace(this.bindRuntime, input, paseo);
  }

  draftFromAgent(
    agentId: string,
    paseo: Paseo,
    options: { pools?: ReadonlyArray<{ id: string; name: string; repoIds?: readonly string[] }>; analyze?: (input: AnalyzeInput) => Promise<AnalyzeResult> } = {},
  ): Promise<{ title: string; body: string; workType: "requirement" | "bug" | "chore"; poolId: string | null }> {
    return buildDraftFromAgent(agentId, paseo, options);
  }

  bindNew(
    input: { workspaceId: string; agentId?: string; title: string; body: string; workType?: "requirement" | "bug" | "chore"; poolId?: string | null; syncDesigns?: boolean },
    paseo: Paseo,
  ): Promise<LaunchRecord> {
    return bindNewWorkspace(this.bindRuntime, input, paseo);
  }

  unbind(launchId: string): Promise<{ workspaceId: string | null }> {
    return unbindWorkspace(this.bindRuntime, launchId);
  }

  /** Tries to unarchive the session/workspace; false means the caller should restart a new session for the note. */
  async restoreArchived(input: { launchId?: string; agentId?: string | null; workspaceId?: string | null }): Promise<{ restored: boolean; agentId: string | null; workspaceId: string | null; wasProjectless: boolean }> {
    const record = input.launchId ? await this.read(input.launchId).catch(() => null) : null;
    const workspaceId = record?.workspaceId ?? input.workspaceId ?? null;
    const agentId = record?.agentId ?? input.agentId ?? null;
    const wasProjectless = Boolean(record && (record.projectId === null || record.isolation === "managed"));
    let workspaceBack = false, agentBack = false;
    if (workspaceId) {
      try { await restoreWorkspace(workspaceId); workspaceBack = true; } catch { /* shared Spaces restore their page agent instead */ }
    }
    if (agentId) {
      try { await unarchiveAgent(agentId); agentBack = true; } catch { /* reported below */ }
    }
    if (workspaceBack && workspaceId) {
      invalidateDaemonWorkspaceCache(workspaceId);
      await this.spaces.markActiveByWorkspaceId(workspaceId).catch(() => undefined);
      await this.markArchivedByWorkspaceId(workspaceId, false).catch(() => undefined);
    }
    if (agentId ? agentBack : workspaceBack) {
      if (record) await this.markArchived(record.launchId, false).catch(() => undefined);
      return { restored: true, agentId, workspaceId, wasProjectless };
    }
    return { restored: false, agentId, workspaceId, wasProjectless };
  }

  async records(options: { itemId?: string; paseo?: Paseo } = {}): Promise<{
    revision: string;
    records: LaunchRecord[];
    agents?: LaunchAgent[];
    linkedWorkspaceIds?: string[];
    linkedWorkspaceIdsByItem?: Record<string, string[]>;
  }> {
    if (!options.itemId) {
      const { revision, records, linkedWorkspaceIdsByItem } = await this.launchStore.buildUnifiedLedger(
        this.links,
        record => this.effectiveStage(record),
      );
      return {
        revision,
        records: records.filter(record => record.itemId !== null).slice(0, MAX_LISTED_RECORDS),
        linkedWorkspaceIdsByItem,
      };
    }
    const { records, linkedWorkspaceIds } = await this.launchStore.buildItemLedger(
      options.itemId,
      this.links,
      record => this.effectiveStage(record),
    );
    const agents = options.paseo
      ? await listItemAgents(options.paseo, options.itemId, records, { launchLabel: LAUNCH_LABEL, itemLabel: ITEM_LABEL })
      : [];
    const seenIds = new Set(records.map(record => record.launchId));
    const missingLaunchIds = [...new Set(agents.flatMap(agent => (agent.launchId && !seenIds.has(agent.launchId) ? [agent.launchId] : [])))];
    let merged = records;
    if (missingLaunchIds.length > 0) {
      const extras = (await Promise.all(missingLaunchIds.map(id => this.getRecordByLaunchId(id).catch(() => null))))
        .filter((rec): rec is LaunchRecord => Boolean(rec && (rec.itemId === null || rec.itemId === options.itemId)));
      if (extras.length > 0) {
        merged = [...records, ...extras].sort((a, b) => b.at.localeCompare(a.at) || a.launchId.localeCompare(b.launchId));
      }
    }
    const revision = createHash("sha256").update(JSON.stringify({ records: merged, linkedWorkspaceIds })).digest("hex").slice(0, 16);
    return { revision, records: merged, agents, linkedWorkspaceIds };
  }

  async getRecordByLaunchId(launchId: string): Promise<LaunchRecord | null> {
    const journal = await this.read(launchId).catch(() => null);
    if (!journal) return null;
    const record = toLaunchRecord(journal);
    return { ...record, stage: this.effectiveStage(record) };
  }

  inspectWorkspaceOwnership(workspaceId: string): Promise<WorkspaceOwnershipInfo> {
    return this.launchStore.inspectWorkspaceOwnership(workspaceId, this.links, this.spaces, record => this.effectiveStage(record));
  }

  async taskIdsForWorkspace(workspaceId: string): Promise<string[]> {
    const records = await this.launchStore.listByWorkspaceId(workspaceId);
    return [...new Set(records.map(r => r.itemId).filter((id): id is string => Boolean(id)))];
  }

  notesForWorkspace(workspaceId: string): Promise<ChatNote[]> {
    return this.launchStore.loadNotesForWorkspace(workspaceId, this.boards, this.links);
  }

  async noteForWorkspace(workspaceId: string): Promise<ChatNote | null> {
    const notes = await this.notesForWorkspace(workspaceId);
    return notes[0] ?? null;
  }

  migrateWorkspace(fromWorkspaceId: string, toWorkspaceId: string): Promise<number> {
    return this.launchStore.migrateWorkspace(fromWorkspaceId, toWorkspaceId);
  }

  markArchived(launchId: string, archived: boolean): Promise<void> {
    return this.launchStore.markArchived(launchId, archived);
  }

  markArchivedByWorkspaceId(workspaceId: string, archived: boolean): Promise<number> {
    return this.launchStore.markArchivedByWorkspaceId(workspaceId, archived);
  }

  async stop() {
    this.stopping = true;
    clearProviderCatalogs();
    await Promise.allSettled([
      ...this.accepting.values(),
      this.reclaimer.stop(),
    ]);
    await Promise.allSettled([...this.active.values()].map(run => run.done));
    while (this.spaceGates.size > 0) {
      await Promise.allSettled([...this.spaceGates.values()].map(gate => gate.onIdle()));
      if ([...this.spaceGates.values()].every(gate => gate.size === 0 && gate.pending === 0)) break;
    }
    await this.reclaimer.stop();
  }
}
