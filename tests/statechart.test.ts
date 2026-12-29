import { describe, expect, it } from "vitest";
import {
  canTransitionDesign,
  DESIGN_LIFECYCLE_STATES,
  DESIGN_TRANSITION_TABLE,
  LAUNCH_STAGE_TRANSITION_TABLE,
  LAUNCH_TRANSITION_TABLE,
  TASK_TRANSITION_TABLE,
  transitionDesignState,
  transitionLaunchState,
  transitionTaskState,
  type DesignLifecycleState,
  type DesignTransitionEvent,
  type LaunchJournalStage,
} from "../server/statechart";

describe("DESIGN_TRANSITION_TABLE and transitionDesignState", () => {
  it("exports an immutable transition table covering every DesignLifecycleState", () => {
    expect(Object.isFrozen(DESIGN_TRANSITION_TABLE)).toBe(true);
    expect(Object.keys(DESIGN_TRANSITION_TABLE).sort()).toEqual([...DESIGN_LIFECYCLE_STATES].sort());
    for (const state of DESIGN_LIFECYCLE_STATES) {
      expect(Object.isFrozen(DESIGN_TRANSITION_TABLE[state])).toBe(true);
    }
    const events: DesignTransitionEvent[] = [
      "SUBMIT_REVIEW",
      "APPROVE",
      "START_REVISION",
      "DISCARD_REVISION",
      "COMMENTS_SENT",
      "START_IMPLEMENTING",
      "MARK_DELIVERED",
      "UNDO_RECONCILE",
      "MANUAL_OVERRIDE",
    ];
    expect(events).toHaveLength(9);
  });

  it("allows every legal lifecycle transition and enforces baseline & actor guards", () => {
    // Standard review & approval flow
    expect(transitionDesignState("drafting", "in_review", { actor: "agent" })).toEqual({ ok: true, next: "in_review" });
    expect(transitionDesignState("in_review", "drafting", { actor: "user" })).toEqual({ ok: true, next: "drafting" });
    expect(transitionDesignState("in_review", "approved", { actor: "user", hasBaseline: true })).toEqual({ ok: true, next: "approved" });
    expect(transitionDesignState("drafting", "approved", { actor: "user", hasBaseline: true })).toEqual({ ok: true, next: "approved" });

    // Revision & delivery flow
    expect(transitionDesignState("approved", "revising", { actor: "user", hasBaseline: true })).toEqual({ ok: true, next: "revising" });
    expect(transitionDesignState("revising", "approved", { actor: "user", hasBaseline: true })).toEqual({ ok: true, next: "approved" });
    expect(transitionDesignState("approved", "implementing", { actor: "reconciler", hasBaseline: true })).toEqual({ ok: true, next: "implementing" });
    expect(transitionDesignState("implementing", "delivered", { actor: "reconciler" })).toEqual({ ok: true, next: "delivered" });
    expect(transitionDesignState("delivered", "revising", { actor: "user", hasBaseline: false })).toEqual({ ok: true, next: "revising" });
    expect(transitionDesignState("delivered", "approved", { actor: "user", hasBaseline: true })).toEqual({ ok: true, next: "approved" });

    // Idempotent self-transition
    for (const state of DESIGN_LIFECYCLE_STATES) {
      expect(transitionDesignState(state, state)).toEqual({ ok: true, next: state });
    }

    // Hard redline: entering `approved` without a locked baseline is forbidden even with force=true
    expect(transitionDesignState("drafting", "approved", { actor: "user", hasBaseline: false, force: true })).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/approveDesign/i),
    });
    expect(transitionDesignState("in_review", "approved", { actor: "user" })).toMatchObject({ ok: false });

    // Hard redline: non-user actors cannot approve even if hasBaseline=true
    expect(transitionDesignState("in_review", "approved", { actor: "agent", hasBaseline: true })).toMatchObject({ ok: false });
    expect(transitionDesignState("in_review", "approved", { actor: "reconciler", hasBaseline: true })).toMatchObject({ ok: false });

    // Illegal non-forced transitions
    expect(transitionDesignState("drafting", "revising", { actor: "user" })).toMatchObject({ ok: false });
    expect(transitionDesignState("in_review", "revising", { actor: "user" })).toMatchObject({ ok: false });
    expect(transitionDesignState("approved", "in_review", { actor: "agent", hasBaseline: true })).toMatchObject({ ok: false });
    expect(transitionDesignState("approved", "revising", { actor: "user", hasBaseline: false })).toMatchObject({ ok: false });
    expect(transitionDesignState("delivered", "implementing", { actor: "reconciler" })).toMatchObject({ ok: false });
    expect(canTransitionDesign("revising", "drafting", { actor: "user" })).toBe(false);

    // Reconciler may never jump to drafting/in_review/revising
    for (const forbidden of ["drafting", "in_review", "revising", "approved"] as DesignLifecycleState[]) {
      const from: DesignLifecycleState = forbidden === "delivered" ? "approved" : "implementing";
      expect(transitionDesignState(from, forbidden, { actor: "reconciler", hasBaseline: true })).toMatchObject({ ok: false });
    }

    // Human manual override (`force: true`) can roll back any non-approved state
    expect(transitionDesignState("delivered", "drafting", { actor: "user", force: true })).toEqual({ ok: true, next: "drafting" });
    expect(transitionDesignState("approved", "in_review", { actor: "user", force: true })).toEqual({ ok: true, next: "in_review" });
  });
});

describe("transitionLaunchState (LaunchJournalStage & LaunchLifecycleState)", () => {
  it("validates journal stage transitions and returns { ok, next } / { ok: false, reason }", () => {
    const happyPath: Array<[LaunchJournalStage, LaunchJournalStage]> = [
      ["prepared", "creating_workspace"],
      ["creating_workspace", "workspace_ready"],
      ["workspace_ready", "queued"],
      ["queued", "creating_agent"],
      ["creating_agent", "agent_ready"],
      ["agent_ready", "sending"],
      ["sending", "started"],
    ];
    for (const [from, to] of happyPath) {
      expect(transitionLaunchState(from, to)).toMatchObject({ ok: true, allowed: true, next: to });
    }

    expect(transitionLaunchState("queued", "rejected")).toMatchObject({ ok: true, next: "rejected" });
    expect(transitionLaunchState("uncertain", "rejected")).toMatchObject({ ok: true, next: "rejected" });

    // Terminal journal stages refuse transitions unless forced
    expect(transitionLaunchState("started", "queued")).toMatchObject({ ok: false, allowed: false, reason: "terminal_state" });
    expect(transitionLaunchState("rejected", "creating_workspace")).toMatchObject({ ok: false, allowed: false, reason: "terminal_state" });

    // Illegal skips rejected
    expect(transitionLaunchState("prepared", "started")).toMatchObject({ ok: false, allowed: false, reason: "invalid_transition" });
    expect(transitionLaunchState("workspace_ready", "started")).toMatchObject({ ok: false, allowed: false, reason: "invalid_transition" });

    // Force escape hatch
    expect(transitionLaunchState("started", "uncertain", { force: true })).toMatchObject({ ok: true, next: "uncertain" });
    expect(Object.isFrozen(LAUNCH_STAGE_TRANSITION_TABLE)).toBe(true);
    expect(Object.isFrozen(LAUNCH_TRANSITION_TABLE)).toBe(true);
  });

  it("preserves LaunchLifecycleState & TASK_TRANSITION_TABLE compatibility", () => {
    expect(transitionLaunchState("queued", "launching")).toMatchObject({ ok: true, allowed: true, next: "launching" });
    expect(transitionLaunchState("failed", "running")).toMatchObject({ ok: false, allowed: false, reason: "terminal_state" });
    expect(transitionLaunchState("queued", "idle")).toMatchObject({ ok: false, allowed: false, reason: "invalid_transition" });
    expect(Object.isFrozen(TASK_TRANSITION_TABLE)).toBe(true);
    expect(transitionTaskState("todo", { type: "START_WORK", actor: "user" })).toMatchObject({ allowed: true, to: "doing" });
  });
});
