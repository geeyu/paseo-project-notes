/**
 * Explicit Harel (1987) Statecharts for Task and Launch lifecycles.
 * Pure TypeScript discriminated unions + immutable transition tables with zero runtime dependencies,
 * enforcing human-ownership guards (`userLockedStatus`) and eliminating scattered boolean checks.
 */

// ---------------------------------------------------------------------------
// 1. Task Lifecycle Statechart
// ---------------------------------------------------------------------------

export const TASK_LIFECYCLE_STATES = ["inbox", "todo", "doing", "done"] as const;
export type TaskLifecycleState = (typeof TASK_LIFECYCLE_STATES)[number];

export type TaskTransitionActor = "user" | "agent" | "reconciler";

export type TaskLifecycleEvent =
  | { type: "START_WORK"; actor?: TaskTransitionActor; reason?: string; force?: boolean }
  | { type: "COMPLETE"; actor?: TaskTransitionActor; reason?: string; force?: boolean }
  | { type: "REOPEN"; target?: "todo" | "doing"; actor?: TaskTransitionActor; reason?: string; force?: boolean }
  | { type: "MOVE_INBOX"; actor?: TaskTransitionActor; reason?: string; force?: boolean }
  | { type: "MANUAL_OVERRIDE"; target: TaskLifecycleState; actor?: TaskTransitionActor; reason?: string; force?: boolean };

export interface TaskTransitionGuardContext {
  /** Human-locked status redline: non-user actors (reconciler/agent) must never override a user-locked status unless `force: true`. */
  userLockedStatus?: boolean;
  /** Optional raw `lockedFields` array from `BoardItem`; `"status"` implies `userLockedStatus = true`. */
  lockedFields?: readonly string[] | null;
  /** Explicit user-instructed override flag (can also be supplied on the event). */
  force?: boolean;
}

export type TaskLifecycleSideEffect = "archive" | "restore" | "none";

export type TaskTransitionRejectionReason =
  | "user_locked_status"
  | "forbidden_actor"
  | "invalid_transition";

export type TaskTransitionResult =
  | {
      allowed: true;
      changed: boolean;
      from: TaskLifecycleState;
      to: TaskLifecycleState;
      event: TaskLifecycleEvent["type"];
      sideEffect: TaskLifecycleSideEffect;
    }
  | {
      allowed: false;
      changed: false;
      from: TaskLifecycleState;
      to: TaskLifecycleState;
      event: TaskLifecycleEvent["type"];
      sideEffect: "none";
      reason: TaskTransitionRejectionReason;
    };

type StandardTaskEventType = Exclude<TaskLifecycleEvent["type"], "MANUAL_OVERRIDE">;

/** Immutable state transition matrix for standard task lifecycle events. */
export const TASK_TRANSITION_TABLE: Readonly<
  Record<TaskLifecycleState, Readonly<Partial<Record<StandardTaskEventType, TaskLifecycleState>>>>
> = Object.freeze({
  inbox: Object.freeze({
    START_WORK: "doing",
    COMPLETE: "done",
    REOPEN: "todo",
    MOVE_INBOX: "inbox",
  }),
  todo: Object.freeze({
    START_WORK: "doing",
    COMPLETE: "done",
    REOPEN: "todo",
    MOVE_INBOX: "inbox",
  }),
  doing: Object.freeze({
    START_WORK: "doing",
    COMPLETE: "done",
    REOPEN: "todo",
    MOVE_INBOX: "inbox",
  }),
  done: Object.freeze({
    // Leaving `done` explicitly requires `REOPEN`, `MOVE_INBOX`, or `MANUAL_OVERRIDE` (never raw `START_WORK`).
    REOPEN: "todo",
    MOVE_INBOX: "inbox",
  }),
});

/** True when `status` is protected by human lock (`userLockedStatus` or `lockedFields` containing `"status"`). */
export function isTaskStatusLocked(guard?: TaskTransitionGuardContext): boolean {
  if (!guard) return false;
  if (guard.userLockedStatus === true) return true;
  return Array.isArray(guard.lockedFields) && guard.lockedFields.includes("status");
}

function computeTaskSideEffect(from: TaskLifecycleState, to: TaskLifecycleState): TaskLifecycleSideEffect {
  if (from !== "done" && to === "done") return "archive";
  if (from === "done" && to !== "done") return "restore";
  return "none";
}

/**
 * Evaluates a Task lifecycle transition against the immutable transition table and human-lock guards.
 * Guarantees that neither `actor: "reconciler"` nor `actor: "agent"` can bypass `userLockedStatus`
 * or invoke `MANUAL_OVERRIDE` without explicit `force: true`, and that `actor: "reconciler"` cannot
 * regress a `done` task back to an active state.
 */
export function transitionTaskState(
  current: TaskLifecycleState,
  event: TaskLifecycleEvent,
  guard?: TaskTransitionGuardContext,
): TaskTransitionResult {
  const actor: TaskTransitionActor = event.actor ?? "user";
  const forced = event.force === true || guard?.force === true;
  const isHumanOrForced = actor === "user" || forced;

  if (event.type === "MANUAL_OVERRIDE") {
    if (!isHumanOrForced) {
      return {
        allowed: false,
        changed: false,
        from: current,
        to: current,
        event: event.type,
        sideEffect: "none",
        reason: "forbidden_actor",
      };
    }
    const target = event.target;
    return {
      allowed: true,
      changed: current !== target,
      from: current,
      to: target,
      event: event.type,
      sideEffect: computeTaskSideEffect(current, target),
    };
  }

  if (!isHumanOrForced && isTaskStatusLocked(guard)) {
    return {
      allowed: false,
      changed: false,
      from: current,
      to: current,
      event: event.type,
      sideEffect: "none",
      reason: "user_locked_status",
    };
  }

  const mapped = TASK_TRANSITION_TABLE[current][event.type];
  if (!mapped) {
    return {
      allowed: false,
      changed: false,
      from: current,
      to: current,
      event: event.type,
      sideEffect: "none",
      reason: "invalid_transition",
    };
  }

  const target: TaskLifecycleState =
    event.type === "REOPEN" && event.target ? event.target : mapped;

  if (current === "done" && target !== "done" && actor === "reconciler" && !forced) {
    return {
      allowed: false,
      changed: false,
      from: current,
      to: current,
      event: event.type,
      sideEffect: "none",
      reason: "forbidden_actor",
    };
  }

  return {
    allowed: true,
    changed: current !== target,
    from: current,
    to: target,
    event: event.type,
    sideEffect: computeTaskSideEffect(current, target),
  };
}

export function canTransitionTask(
  current: TaskLifecycleState,
  event: TaskLifecycleEvent,
  guard?: TaskTransitionGuardContext,
): boolean {
  return transitionTaskState(current, event, guard).allowed;
}

export type TaskLifecycleAction = "done" | "reopen" | "delete" | "restore";

/** Maps an observed task board status/trash transition into an explicit `TaskLifecycle` action. */
export function deriveTaskLifecycleAction(input: {
  previousStatus?: TaskLifecycleState;
  nextStatus?: TaskLifecycleState;
  deleted?: boolean;
  restored?: boolean;
}): TaskLifecycleAction | null {
  if (input.deleted) return "delete";
  if (input.restored) return "restore";
  if (!input.nextStatus) return null;
  if (!input.previousStatus) {
    return input.nextStatus === "done" ? "done" : "reopen";
  }
  const event: TaskLifecycleEvent =
    input.nextStatus === "done"
      ? { type: "COMPLETE" }
      : input.previousStatus === "done"
        ? { type: "REOPEN", target: input.nextStatus === "doing" ? "doing" : "todo" }
        : { type: "MANUAL_OVERRIDE", target: input.nextStatus };
  const result = transitionTaskState(input.previousStatus, event);
  if (!result.allowed) return null;
  if (result.sideEffect === "archive") return "done";
  if (result.sideEffect === "restore") return "reopen";
  return null;
}

// ---------------------------------------------------------------------------
// 2. Launch Lifecycle Statechart
// ---------------------------------------------------------------------------

export const LAUNCH_LIFECYCLE_STATES = [
  "queued",
  "launching",
  "starting",
  "running",
  "waiting",
  "needs",
  "idle",
  "check",
  "failed",
  "rejected",
  "ended",
] as const;

export type LaunchLifecycleState = (typeof LAUNCH_LIFECYCLE_STATES)[number];

export type LaunchJournalStage =
  | "prepared"
  | "creating_workspace"
  | "workspace_ready"
  | "creating_agent"
  | "agent_ready"
  | "sending"
  | "queued"
  | "started"
  | "rejected"
  | "uncertain";

export const TERMINAL_LAUNCH_STATES: ReadonlySet<LaunchLifecycleState> = new Set([
  "failed",
  "rejected",
  "ended",
]);

/** Immutable legal transition matrix for high-level Launch lifecycle states. */
export const LAUNCH_TRANSITION_TABLE: Readonly<
  Record<LaunchLifecycleState, readonly LaunchLifecycleState[]>
> = Object.freeze({
  queued: Object.freeze(["launching", "starting", "rejected", "check", "ended"] as const),
  launching: Object.freeze(["queued", "starting", "running", "check", "failed", "rejected", "ended"] as const),
  starting: Object.freeze(["running", "waiting", "needs", "idle", "check", "failed", "ended"] as const),
  running: Object.freeze(["waiting", "needs", "idle", "failed", "ended"] as const),
  waiting: Object.freeze(["running", "needs", "idle", "failed", "ended"] as const),
  needs: Object.freeze(["running", "waiting", "idle", "failed", "ended"] as const),
  idle: Object.freeze(["running", "waiting", "needs", "failed", "ended"] as const),
  check: Object.freeze(["launching", "starting", "running", "idle", "failed", "rejected", "ended"] as const),
  failed: Object.freeze([] as const),
  rejected: Object.freeze([] as const),
  ended: Object.freeze([] as const),
});

export function isTerminalLaunchState(state: LaunchLifecycleState): boolean {
  return TERMINAL_LAUNCH_STATES.has(state);
}

export function canTransitionLaunch(
  from: LaunchLifecycleState,
  to: LaunchLifecycleState,
): boolean {
  if (isTerminalLaunchState(from)) return false;
  return LAUNCH_TRANSITION_TABLE[from].includes(to);
}

export type LaunchStateTransitionResult =
  | { allowed: true; from: LaunchLifecycleState; to: LaunchLifecycleState }
  | {
      allowed: false;
      from: LaunchLifecycleState;
      to: LaunchLifecycleState;
      reason: "terminal_state" | "invalid_transition";
    };

export function transitionLaunchState(
  from: LaunchLifecycleState,
  to: LaunchLifecycleState,
): LaunchStateTransitionResult {
  if (isTerminalLaunchState(from)) {
    return { allowed: false, from, to, reason: "terminal_state" };
  }
  if (!LAUNCH_TRANSITION_TABLE[from].includes(to)) {
    return { allowed: false, from, to, reason: "invalid_transition" };
  }
  return { allowed: true, from, to };
}

// ---------------------------------------------------------------------------
// 3. Launch Journal Stage Statechart (Server Persistence & Recovery Alignment)
// ---------------------------------------------------------------------------

export const TERMINAL_LAUNCH_STAGES: ReadonlySet<LaunchJournalStage> = new Set([
  "started",
  "rejected",
  "uncertain",
]);

export const SETTLED_LAUNCH_STAGES: ReadonlySet<LaunchJournalStage> = new Set([
  "started",
  "queued",
  "rejected",
  "uncertain",
]);

export const PENDING_LAUNCH_STAGES: ReadonlySet<LaunchJournalStage> = new Set([
  "prepared",
  "creating_workspace",
  "workspace_ready",
  "creating_agent",
  "agent_ready",
  "sending",
]);

export const ACTIVE_AGENT_STATUSES: ReadonlySet<string> = new Set([
  "running",
  "initializing",
  "waiting",
]);

export const LAUNCH_STAGE_TRANSITION_TABLE: Readonly<
  Record<LaunchJournalStage, readonly LaunchJournalStage[]>
> = Object.freeze({
  prepared: Object.freeze(["creating_workspace", "rejected", "uncertain"] as const),
  creating_workspace: Object.freeze(["workspace_ready", "uncertain"] as const),
  workspace_ready: Object.freeze(["queued", "creating_agent", "uncertain"] as const),
  queued: Object.freeze(["creating_workspace", "workspace_ready", "creating_agent", "rejected", "uncertain"] as const),
  creating_agent: Object.freeze(["agent_ready", "started", "uncertain"] as const),
  agent_ready: Object.freeze(["sending", "started", "uncertain"] as const),
  sending: Object.freeze(["started", "uncertain"] as const),
  started: Object.freeze([] as const),
  rejected: Object.freeze([] as const),
  uncertain: Object.freeze(["rejected", "uncertain"] as const),
});

export function isTerminalLaunchStage(stage: LaunchJournalStage): boolean {
  return TERMINAL_LAUNCH_STAGES.has(stage);
}

export function isSettledLaunchStage(stage: LaunchJournalStage): boolean {
  return SETTLED_LAUNCH_STAGES.has(stage);
}

export function isPendingLaunchStage(stage: LaunchJournalStage): boolean {
  return PENDING_LAUNCH_STAGES.has(stage);
}

export function isActiveLaunchAgentStatus(status: string | null | undefined): boolean {
  return typeof status === "string" && ACTIVE_AGENT_STATUSES.has(status);
}

export function canTransitionLaunchStage(
  from: LaunchJournalStage,
  to: LaunchJournalStage,
): boolean {
  return LAUNCH_STAGE_TRANSITION_TABLE[from].includes(to);
}

/** Projects a persisted journal stage (plus optional live agent status) onto `LaunchLifecycleState`. */
export function launchStageToLifecycleState(
  stage: LaunchJournalStage,
  options: { liveAgentStatus?: string | null; archivedAt?: string | null; pendingPermissions?: number } = {},
): LaunchLifecycleState {
  if (stage === "rejected") return "rejected";
  if (stage === "queued") return "queued";
  if (stage === "uncertain") return "check";
  if (stage === "prepared" || stage === "creating_workspace" || stage === "workspace_ready" || stage === "creating_agent") {
    return "launching";
  }
  if (stage === "agent_ready" || stage === "sending") {
    return "starting";
  }
  // stage === "started"
  if (options.archivedAt) return "ended";
  if ((options.pendingPermissions ?? 0) > 0) return "needs";
  switch (options.liveAgentStatus) {
    case "initializing":
      return "starting";
    case "running":
      return "running";
    case "waiting":
      return "waiting";
    case "error":
      return "failed";
    case "closed":
      return "ended";
    case "idle":
      return "idle";
    default:
      return "idle";
  }
}

/** True when a launch record is eligible to be archived/restored by TaskLifecycle (started & plugin-owned). */
export function isLifecycleManagedLaunch(record: {
  stage: LaunchJournalStage;
  bound?: boolean;
}): boolean {
  return record.stage === "started" && !record.bound;
}
