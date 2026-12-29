/**
 * Explicit Harel (1987) Statecharts for Task, Launch, and Design lifecycles.
 * Pure TypeScript discriminated unions + immutable transition tables with zero runtime dependencies,
 * enforcing human-ownership guards (`userLockedStatus`, baseline locking) and eliminating scattered boolean checks.
 */
import type { DesignLifecycleState } from "../shared/canvas/design";

export type { DesignLifecycleState };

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
  | {
      ok: true;
      allowed: true;
      from: LaunchLifecycleState;
      to: LaunchLifecycleState;
      next: LaunchLifecycleState;
    }
  | {
      ok: false;
      allowed: false;
      from: LaunchLifecycleState;
      to: LaunchLifecycleState;
      reason: "terminal_state" | "invalid_transition";
    };

export type LaunchStageTransitionResult =
  | {
      ok: true;
      allowed: true;
      from: LaunchJournalStage;
      to: LaunchJournalStage;
      next: LaunchJournalStage;
    }
  | {
      ok: false;
      allowed: false;
      from: LaunchJournalStage;
      to: LaunchJournalStage;
      reason: "terminal_state" | "invalid_transition";
    };

const LAUNCH_LIFECYCLE_STATE_SET: ReadonlySet<string> = new Set(LAUNCH_LIFECYCLE_STATES);

export function transitionLaunchState(
  current: LaunchJournalStage,
  next: LaunchJournalStage,
  options?: { force?: boolean },
): LaunchStageTransitionResult;
export function transitionLaunchState(
  from: LaunchLifecycleState,
  to: LaunchLifecycleState,
  options?: { force?: boolean },
): LaunchStateTransitionResult;
export function transitionLaunchState(
  current: LaunchJournalStage | LaunchLifecycleState,
  next: LaunchJournalStage | LaunchLifecycleState,
  options?: { force?: boolean },
): LaunchStageTransitionResult | LaunchStateTransitionResult {
  if (options?.force === true) {
    return { ok: true, allowed: true, from: current as never, to: next as never, next: next as never };
  }

  const currentIsStage = Object.prototype.hasOwnProperty.call(LAUNCH_STAGE_TRANSITION_TABLE, current);
  const nextIsStage = Object.prototype.hasOwnProperty.call(LAUNCH_STAGE_TRANSITION_TABLE, next);
  const currentIsLifecycle = LAUNCH_LIFECYCLE_STATE_SET.has(current);
  const nextIsLifecycle = LAUNCH_LIFECYCLE_STATE_SET.has(next);

  // Use the high-level lifecycle matrix whenever either endpoint is exclusively a LaunchLifecycleState.
  if (currentIsLifecycle && nextIsLifecycle && (!currentIsStage || !nextIsStage)) {
    const from = current as LaunchLifecycleState;
    const to = next as LaunchLifecycleState;
    if (isTerminalLaunchState(from)) {
      return { ok: false, allowed: false, from, to, reason: "terminal_state" };
    }
    if (!LAUNCH_TRANSITION_TABLE[from].includes(to)) {
      return { ok: false, allowed: false, from, to, reason: "invalid_transition" };
    }
    return { ok: true, allowed: true, from, to, next: to };
  }

  // Otherwise evaluate the persisted LaunchJournalStage matrix (and cross-check terminal lifecycle rules).
  const from = current as LaunchJournalStage;
  const to = next as LaunchJournalStage;
  if (from === "started" || from === "rejected") {
    return { ok: false, allowed: false, from, to, reason: "terminal_state" };
  }
  const allowedTargets = LAUNCH_STAGE_TRANSITION_TABLE[from];
  if (!allowedTargets || !allowedTargets.includes(to)) {
    return { ok: false, allowed: false, from, to, reason: "invalid_transition" };
  }
  // Cross-validate against LAUNCH_TRANSITION_TABLE when both endpoints overlap (`queued`, `rejected`).
  if (currentIsLifecycle && nextIsLifecycle && !LAUNCH_TRANSITION_TABLE[from as LaunchLifecycleState].includes(to as LaunchLifecycleState)) {
    return { ok: false, allowed: false, from, to, reason: "invalid_transition" };
  }
  return { ok: true, allowed: true, from, to, next: to };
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

// ---------------------------------------------------------------------------
// 4. Design Lifecycle Statechart
// ---------------------------------------------------------------------------

export const DESIGN_LIFECYCLE_STATES = [
  "drafting",
  "in_review",
  "approved",
  "implementing",
  "delivered",
  "revising",
] as const;

export type DesignTransitionActor = "user" | "agent" | "reconciler";

export type DesignTransitionEvent =
  | "SUBMIT_REVIEW"
  | "APPROVE"
  | "START_REVISION"
  | "DISCARD_REVISION"
  | "COMMENTS_SENT"
  | "START_IMPLEMENTING"
  | "MARK_DELIVERED"
  | "UNDO_RECONCILE"
  | "MANUAL_OVERRIDE";

/** Immutable legal transition matrix for Design Canvas lifecycle states. */
export const DESIGN_TRANSITION_TABLE: Readonly<
  Record<DesignLifecycleState, readonly DesignLifecycleState[]>
> = Object.freeze({
  drafting: Object.freeze(["in_review", "approved", "implementing", "delivered"] as const),
  in_review: Object.freeze(["drafting", "approved", "implementing", "delivered"] as const),
  approved: Object.freeze(["revising", "implementing", "delivered"] as const),
  implementing: Object.freeze(["approved", "delivered", "revising"] as const),
  delivered: Object.freeze(["approved", "revising"] as const),
  revising: Object.freeze(["approved", "implementing", "delivered"] as const),
});

export interface DesignTransitionOptions {
  actor?: DesignTransitionActor;
  hasBaseline?: boolean;
  force?: boolean;
}

export type DesignTransitionResult =
  | { ok: true; next: DesignLifecycleState }
  | { ok: false; reason: string };

/**
 * Evaluates a Design lifecycle transition against `DESIGN_TRANSITION_TABLE` and hard invariants:
 * - Entering `"approved"` from any non-approved state ALWAYS requires `hasBaseline: true` and `actor: "user"`
 *   (cannot be bypassed even with `force: true` so baselines are never forged without a locked snapshot).
 * - `actor: "reconciler"` may only advance to `"implementing"` or `"delivered"` (or remain on the same state).
 * - Entering `"revising"` from `"approved"` requires `hasBaseline: true` unless `force: true`.
 * - Non-forced transitions outside `DESIGN_TRANSITION_TABLE[current]` are rejected; `actor: "user"` with
 *   `force: true` permits manual rollbacks/overrides to any non-`approved` state (or undo of a prior reconcile).
 */
export function transitionDesignState(
  current: DesignLifecycleState,
  target: DesignLifecycleState,
  options: DesignTransitionOptions = {},
): DesignTransitionResult {
  const actor: DesignTransitionActor = options.actor ?? "user";
  const hasBaseline = options.hasBaseline === true;
  const force = options.force === true;

  if (current === target) {
    return { ok: true, next: current };
  }

  if (target === "approved") {
    if (!hasBaseline) {
      return {
        ok: false,
        reason: "Cannot transition design state to approved without locking a baseline snapshot; use approveDesign instead",
      };
    }
    if (actor !== "user") {
      return {
        ok: false,
        reason: `Actor "${actor}" cannot approve a design; only the user may lock or restore an approved baseline`,
      };
    }
  }

  if (actor === "reconciler" && target !== "implementing" && target !== "delivered") {
    return {
      ok: false,
      reason: `Reconciler only allows transitioning design state to implementing or delivered, not ${target}`,
    };
  }

  if (current === "approved" && target === "revising" && !hasBaseline && !force) {
    return {
      ok: false,
      reason: "Cannot enter revising from approved without an active baseline",
    };
  }

  if (force && actor === "user") {
    return { ok: true, next: target };
  }

  const allowed = DESIGN_TRANSITION_TABLE[current];
  if (!allowed || !allowed.includes(target)) {
    return {
      ok: false,
      reason: `Invalid design state transition: ${current} -> ${target}`,
    };
  }

  return { ok: true, next: target };
}

export function canTransitionDesign(
  current: DesignLifecycleState,
  target: DesignLifecycleState,
  options?: DesignTransitionOptions,
): boolean {
  return transitionDesignState(current, target, options).ok;
}
