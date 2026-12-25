import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  type DesignBaseline,
  designBaselineSchema,
  type DesignDecision,
  designDecisionSchema,
  type DesignDelivery,
  designDeliverySchema,
  type DesignLifecycleState,
  defaultWorkflow,
  designWorkflowFileSchema,
  isUserResolvedDecision,
  nextMinorVersion,
  type RevisionChangeItem,
  revisionChangeItemSchema,
  type StateActor,
  type StateEvidence,
  type DesignWorkflowFile,
  type WorkflowTransitionAudit,
  WORKFLOW_FILE,
} from "../../shared/canvas/design";
import { joinList } from "../../shared/i18n";
import { t } from "../../shared/text";
import { externalLockFile, withPathLock } from "../path-lock";
import { designDir } from "./paths";
import {
  describe,
  ensureDesignExists,
  formatZodError,
  isMissing,
  readManifest,
  serialize,
  writeFileAtomic,
} from "./store-core";

/** A workflow rule or transition was refused; `code` names the reason (NO_ARTBOARDS, BLOCKING_DECISIONS_OPEN…). */
export class DesignWorkflowError extends Error {
  constructor(readonly code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = "DesignWorkflowError";
  }
}

export async function readWorkflowFromDir(dir: string): Promise<DesignWorkflowFile> {
  const file = path.join(dir, WORKFLOW_FILE);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if (isMissing(error)) return defaultWorkflow();
    throw error;
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    throw new Error(`${path.basename(dir)}/${WORKFLOW_FILE} is not valid JSON: ${describe(error)}`);
  }
  const parsed = designWorkflowFileSchema.safeParse(json);
  if (!parsed.success) throw new Error(`${path.basename(dir)}/${WORKFLOW_FILE}: ${formatZodError(parsed.error)}`);
  return parsed.data;
}

export function readWorkflow(root: string, slug: string, designKey?: string, env?: Record<string, string | undefined>): Promise<DesignWorkflowFile> {
  return readWorkflowFromDir(designDir(root, slug, designKey, env));
}

async function writeWorkflowFile(dir: string, workflow: DesignWorkflowFile): Promise<void> {
  await writeFileAtomic(path.join(dir, WORKFLOW_FILE), `${JSON.stringify(designWorkflowFileSchema.parse(workflow), null, 2)}\n`);
}

/** Reads, changes and writes workflow.json under the same per-design lock as comments. */
export function updateWorkflow<T>(
  root: string,
  slug: string,
  change: (current: { file: DesignWorkflowFile }) => { file: DesignWorkflowFile; result: T },
  designKey?: string,
  env?: Record<string, string | undefined>,
): Promise<T> {
  const dir = designDir(root, slug, designKey, env);
  return serialize(path.join(dir, WORKFLOW_FILE), () => withPathLock(externalLockFile(dir, "workflow", env), async () => {
    await ensureDesignExists(dir, slug);
    const current = await readWorkflowFromDir(dir);
    const { file, result } = change({ file: current });
    const parsed = designWorkflowFileSchema.parse(file);
    if (JSON.stringify(parsed) !== JSON.stringify(current)) await writeWorkflowFile(dir, parsed);
    return result;
  }));
}

function appendRequestId(workflow: DesignWorkflowFile, requestId: string | undefined): string[] | undefined {
  if (!requestId) return workflow.processedRequestIds;
  const ids = [...(workflow.processedRequestIds ?? []).filter((id) => id !== requestId), requestId];
  return ids.slice(-200);
}

/** approved/implementing/delivered → revising when an artboard is edited after confirmation. */
export async function enterRevisingIfApproved(root: string, slug: string, designKey?: string, env?: Record<string, string | undefined>): Promise<void> {
  const nowIso = new Date().toISOString();
  await updateWorkflow(root, slug, ({ file }) => {
    const confirmed = file.state === "approved" || file.state === "implementing" || file.state === "delivered";
    if (!confirmed || !file.activeBaseline) return { file, result: undefined };
    return {
      file: { ...file, state: "revising", workingVersion: nextMinorVersion(file.activeBaseline), lastActor: "user", userLockedState: false, updatedAt: nowIso },
      result: undefined,
    };
  }, designKey, env).catch(() => undefined);
}

/** Sending comments returns an in-review design to drafting; on an approved/implementing/delivered design it starts a revision. */
export async function transitionAfterCommentsSent(root: string, slug: string, designKey?: string, env?: Record<string, string | undefined>): Promise<void> {
  const nowIso = new Date().toISOString();
  await updateWorkflow(root, slug, ({ file }) => {
    const confirmed = file.state === "approved" || file.state === "implementing" || file.state === "delivered";
    if (confirmed && file.activeBaseline) {
      return {
        file: { ...file, state: "revising", workingVersion: nextMinorVersion(file.activeBaseline), lastActor: "user", userLockedState: false, updatedAt: nowIso },
        result: undefined,
      };
    }
    if (file.state === "in_review") {
      return { file: { ...file, state: "drafting", lastActor: "user", updatedAt: nowIso }, result: undefined };
    }
    return { file, result: undefined };
  }, designKey, env).catch(() => undefined);
}

export function appendAudit(
  history: readonly WorkflowTransitionAudit[] | undefined,
  entry: WorkflowTransitionAudit,
): WorkflowTransitionAudit[] {
  return [...(history ?? []), entry].slice(-40);
}

export async function submitReview(
  root: string,
  slug: string,
  nowIso: string = new Date().toISOString(),
  designKey?: string,
  env?: Record<string, string | undefined>,
): Promise<DesignWorkflowFile> {
  const read = await readManifest(root, slug, designKey, env);
  if (!read.manifest || read.manifest.artboards.length === 0) {
    throw new DesignWorkflowError("NO_ARTBOARDS", t("serverCanvas.workflowNoArtboardsSubmit"));
  }
  return updateWorkflow(root, slug, ({ file }) => {
    if (file.state === "in_review") return { file, result: file };
    if (file.state !== "drafting") {
      throw new DesignWorkflowError("INVALID_STATE", t("serverCanvas.workflowSubmitInvalidState", { state: file.state }));
    }
    const next: DesignWorkflowFile = { ...file, state: "in_review", updatedAt: nowIso };
    return { file: next, result: next };
  }, designKey, env);
}

export interface ApproveDesignInput {
  note?: string;
  acceptRecommendedDefaults?: boolean;
  requestId: string;
  /** Already notified by the caller when the baseline is locked (the active conversation). */
  syncedAgentId?: string;
}

export interface ApproveDesignResult {
  workflow: DesignWorkflowFile;
  baseline: DesignBaseline;
  snapshotCommit: string;
}

/**
 * Confirms a design (or a revision) and locks a baseline. The snapshot is taken before anything is written:
 * if it fails, workflow.json stays exactly as it was.
 */
export function approveDesign(
  root: string,
  slug: string,
  input: ApproveDesignInput,
  nowIso: string,
  snapshot: (version: string) => Promise<{ commit: string }>,
  designKey?: string,
  env?: Record<string, string | undefined>,
): Promise<ApproveDesignResult> {
  const dir = designDir(root, slug, designKey, env);
  return serialize(path.join(dir, WORKFLOW_FILE), () => withPathLock(externalLockFile(dir, "workflow", env), async () => {
    await ensureDesignExists(dir, slug);
    const read = await readManifest(root, slug, designKey, env);
    if (!read.manifest || read.manifest.artboards.length === 0) {
      throw new DesignWorkflowError("NO_ARTBOARDS", t("serverCanvas.workflowNoArtboardsApprove"));
    }
    const current = await readWorkflowFromDir(dir);
    if ((current.processedRequestIds ?? []).includes(input.requestId)) {
      const baseline =
        current.baselines.find((candidate) => candidate.version === current.activeBaseline) ?? current.baselines.at(-1);
      if (!baseline) {
        throw new DesignWorkflowError("INVALID_STATE", t("serverCanvas.workflowProcessedMissingBaseline", { requestId: input.requestId }));
      }
      return { workflow: current, baseline, snapshotCommit: baseline.commit };
    }
    if (current.state === "approved") {
      throw new DesignWorkflowError("INVALID_STATE", t("serverCanvas.workflowAlreadyApproved"));
    }
    const openBlocking = current.decisions.filter((decision) => decision.status === "open" && decision.blocking);
    let decisions = current.decisions;
    if (openBlocking.length > 0) {
      if (!input.acceptRecommendedDefaults) {
        const items = joinList(
          openBlocking.map((decision) =>
            t("serverCanvas.workflowBlockingDecisionItem", { id: decision.id, title: decision.title }),
          ),
        );
        throw new DesignWorkflowError(
          "BLOCKING_DECISIONS_OPEN",
          t("serverCanvas.workflowBlockingDecisionsOpen", { items }),
        );
      }
      const blockingIds = new Set(openBlocking.map((decision) => decision.id));
      decisions = current.decisions.map((decision) => {
        if (!blockingIds.has(decision.id)) return decision;
        const chosen =
          decision.options.find((option) => option.recommended) ?? decision.options[0];
        return {
          ...decision,
          status: "resolved" as const,
          chosenOptionId: chosen?.id ?? null,
          ...(decision.resolutionNote ? {} : { resolutionNote: t("serverCanvas.workflowAdoptedRecommended") }),
          resolvedAt: nowIso,
        };
      });
    }
    const isRevision = current.state === "revising" || current.activeBaseline !== null;
    const version = isRevision
      ? current.workingVersion && current.workingVersion !== current.activeBaseline
        ? current.workingVersion
        : nextMinorVersion(current.activeBaseline)
      : current.baselines.length === 0 && (!current.workingVersion || /^v0(?:\.|$)/.test(current.workingVersion))
        ? "v1.0"
        : current.workingVersion || "v1.0";
    const snap = await snapshot(version);
    if (!snap?.commit) throw new Error(t("serverCanvas.workflowSnapshotMissingCommit"));
    const baseline = {
      version,
      commit: snap.commit,
      approvedAt: nowIso,
      ...(input.note ? { note: input.note } : {}),
      changes: current.pendingChanges,
      syncedAgentIds: input.syncedAgentId ? [input.syncedAgentId] : [],
    };
    const baselineChecked = designBaselineSchema.parse(baseline);
    const next: DesignWorkflowFile = {
      ...current,
      state: "approved",
      activeBaseline: version,
      workingVersion: version,
      pendingChanges: [],
      baselines: [...current.baselines, baselineChecked],
      decisions,
      lastActor: "user",
      userLockedState: false,
      stateHistory: appendAudit(current.stateHistory, {
        id: `t-${randomBytes(4).toString("hex")}`,
        from: current.state,
        to: "approved",
        actor: "user",
        reason: input.note?.trim() || t("serverCanvas.workflowApproveReason", { version }),
        at: nowIso,
      }),
      updatedAt: nowIso,
      processedRequestIds: appendRequestId(current, input.requestId),
    };
    await writeWorkflowFile(dir, next);
    return { workflow: next, baseline: baselineChecked, snapshotCommit: baselineChecked.commit };
  }));
}

export function startRevision(
  root: string,
  slug: string,
  reason?: string,
  nowIso: string = new Date().toISOString(),
  designKey?: string,
  env?: Record<string, string | undefined>,
): Promise<DesignWorkflowFile> {
  return updateWorkflow(root, slug, ({ file }) => {
    if (file.state === "revising") return { file, result: file };
    if (!file.activeBaseline && file.state !== "implementing" && file.state !== "delivered") {
      throw new DesignWorkflowError("NO_BASELINE", t("serverCanvas.workflowNoBaselineStartRevision"));
    }
    if (file.state !== "approved" && file.state !== "implementing" && file.state !== "delivered") {
      throw new DesignWorkflowError("INVALID_STATE", t("serverCanvas.workflowStartRevisionInvalidState", { state: file.state }));
    }
    const next: DesignWorkflowFile = {
      ...file,
      state: "revising",
      workingVersion: nextMinorVersion(file.activeBaseline ?? file.workingVersion),
      lastActor: "user",
      userLockedState: false,
      stateHistory: appendAudit(file.stateHistory, {
        id: `t-${randomBytes(4).toString("hex")}`,
        from: file.state,
        to: "revising",
        actor: "user",
        reason: reason?.trim() || t("serverCanvas.workflowStartRevisionReason"),
        at: nowIso,
      }),
      updatedAt: nowIso,
    };
    return { file: next, result: next };
  }, designKey, env);
}

export interface DiscardRevisionInput {
  requestId?: string;
}

export function discardRevision(
  root: string,
  slug: string,
  input: DiscardRevisionInput,
  nowIso: string,
  restore: (version: string) => Promise<void>,
  designKey?: string,
  env?: Record<string, string | undefined>,
): Promise<DesignWorkflowFile> {
  const dir = designDir(root, slug, designKey, env);
  return serialize(path.join(dir, WORKFLOW_FILE), () => withPathLock(externalLockFile(dir, "workflow", env), async () => {
    await ensureDesignExists(dir, slug);
    const current = await readWorkflowFromDir(dir);
    if (input.requestId && (current.processedRequestIds ?? []).includes(input.requestId)) return current;
    if (current.state !== "revising") {
      throw new DesignWorkflowError("INVALID_STATE", t("serverCanvas.workflowDiscardInvalidState", { state: current.state }));
    }
    if (!current.activeBaseline) throw new DesignWorkflowError("NO_BASELINE", t("serverCanvas.workflowNoBaselineToRestore"));
    const baseline = current.baselines.find((candidate) => candidate.version === current.activeBaseline);
    if (!baseline) throw new DesignWorkflowError("NO_BASELINE", t("serverCanvas.baselineNotFound", { version: current.activeBaseline }));
    await restore(baseline.version);
    const next: DesignWorkflowFile = {
      ...current,
      state: "approved",
      workingVersion: current.activeBaseline,
      pendingChanges: [],
      updatedAt: nowIso,
      processedRequestIds: appendRequestId(current, input.requestId),
    };
    await writeWorkflowFile(dir, next);
    return next;
  }));
}

export interface ResolveDecisionInput {
  decisionId: string;
  chosenOptionId?: string | null;
  resolutionNote?: string;
}

export function resolveDecision(
  root: string,
  slug: string,
  input: ResolveDecisionInput,
  nowIso: string,
  designKey?: string,
  env?: Record<string, string | undefined>,
): Promise<{ decision: DesignDecision; workflow: DesignWorkflowFile }> {
  return updateWorkflow(root, slug, ({ file }) => {
    const index = file.decisions.findIndex((decision) => decision.id === input.decisionId);
    const current = file.decisions[index];
    if (!current) throw new DesignWorkflowError("DECISION_NOT_FOUND", t("serverCanvas.workflowDecisionNotFound", { id: input.decisionId }));
    const decision: DesignDecision = {
      ...current,
      status: "resolved",
      actor: "user",
      ...(input.chosenOptionId !== undefined ? { chosenOptionId: input.chosenOptionId } : {}),
      ...(input.resolutionNote !== undefined ? { resolutionNote: input.resolutionNote } : {}),
      resolvedAt: nowIso,
    };
    const decisions = [...file.decisions];
    decisions[index] = decision;
    const next: DesignWorkflowFile = { ...file, decisions, updatedAt: nowIso };
    return { file: next, result: { decision, workflow: next } };
  }, designKey, env);
}

/** Reopens a previously resolved/converged/dropped decision back to `open` (human override). */
export function reopenDecision(
  root: string,
  slug: string,
  decisionId: string,
  nowIso: string,
  designKey?: string,
  env?: Record<string, string | undefined>,
): Promise<{ decision: DesignDecision; workflow: DesignWorkflowFile }> {
  return updateWorkflow(root, slug, ({ file }) => {
    const index = file.decisions.findIndex((decision) => decision.id === decisionId);
    const current = file.decisions[index];
    if (!current) throw new DesignWorkflowError("DECISION_NOT_FOUND", t("serverCanvas.workflowDecisionNotFound", { id: decisionId }));
    const { evidence: _e, resolutionNote: _n, ...rest } = current;
    const decision: DesignDecision = {
      ...rest,
      status: "open",
      actor: "user",
      chosenOptionId: null,
      resolvedAt: null,
    };
    const decisions = [...file.decisions];
    decisions[index] = decision;
    const lockState = file.state === "approved" || file.state === "delivered" ? true : file.userLockedState;
    const next: DesignWorkflowFile = { ...file, decisions, ...(lockState !== undefined ? { userLockedState: lockState } : {}), updatedAt: nowIso };
    return { file: next, result: { decision, workflow: next } };
  }, designKey, env);
}

export interface ConvergeDecisionInput {
  decisionId: string;
  status: "resolved" | "converged" | "dropped";
  chosenOptionId?: string | null;
  resolutionNote: string;
  actor: StateActor;
  evidence?: StateEvidence;
}

/**
 * Settles an open (or previously reconciler-settled) decision with auditable evidence.
 * Strictly refuses overwriting any decision explicitly resolved by the human.
 */
export function convergeDecision(
  root: string,
  slug: string,
  input: ConvergeDecisionInput,
  nowIso: string,
  designKey?: string,
  env?: Record<string, string | undefined>,
): Promise<{ decision: DesignDecision; workflow: DesignWorkflowFile }> {
  return updateWorkflow(root, slug, ({ file }) => {
    const index = file.decisions.findIndex((decision) => decision.id === input.decisionId);
    const current = file.decisions[index];
    if (!current) throw new DesignWorkflowError("DECISION_NOT_FOUND", t("serverCanvas.workflowDecisionNotFound", { id: input.decisionId }));
    if (isUserResolvedDecision(current)) {
      throw new DesignWorkflowError("DECISION_RESOLVED", t("serverCanvas.workflowDecisionResolvedByUser", { id: input.decisionId }));
    }
    const chosenOptionId = input.chosenOptionId !== undefined
      ? input.chosenOptionId
      : (current.options.find(opt => opt.recommended)?.id ?? current.chosenOptionId ?? null);
    const decision: DesignDecision = {
      ...current,
      status: input.status,
      actor: input.actor,
      chosenOptionId,
      resolutionNote: input.resolutionNote,
      ...(input.evidence ? { evidence: input.evidence } : {}),
      resolvedAt: nowIso,
    };
    const decisions = [...file.decisions];
    decisions[index] = decision;
    const next: DesignWorkflowFile = { ...file, decisions, updatedAt: nowIso };
    return { file: next, result: { decision, workflow: next } };
  }, designKey, env);
}

export interface ReconcileDesignInput {
  targetState?: DesignLifecycleState;
  actor: StateActor;
  reason: string;
  evidence?: StateEvidence;
  delivery?: Omit<DesignDelivery, "deliveredAt" | "actor"> & { deliveredAt?: string };
  decisionUpdates?: ReadonlyArray<{
    decisionId: string;
    status: "resolved" | "converged" | "dropped";
    chosenOptionId?: string | null;
    resolutionNote: string;
    evidence?: StateEvidence;
  }>;
  /** When true on transition to `delivered`, automatically settle any remaining open decisions as `converged`. */
  convergeRemainingOpen?: boolean;
  /** Bypass `userLockedState` only when explicitly invoked by the human or explicit CLI transition. */
  force?: boolean;
}

/**
 * Advances a design's lifecycle and/or converges open decisions atomically with an audit trail
 * that supports one-click undo in the UI.
 */
export function reconcileDesignWorkflow(
  root: string,
  slug: string,
  input: ReconcileDesignInput,
  nowIso: string = new Date().toISOString(),
  designKey?: string,
  env?: Record<string, string | undefined>,
): Promise<{ changed: boolean; workflow: DesignWorkflowFile; settledDecisionIds: string[] }> {
  return updateWorkflow<{ changed: boolean; workflow: DesignWorkflowFile; settledDecisionIds: string[] }>(root, slug, ({ file }) => {
    if (
      input.targetState !== undefined
      && input.targetState !== "implementing"
      && input.targetState !== "delivered"
      && !(input.targetState === "approved" && file.state === "approved")
    ) {
      throw new DesignWorkflowError(
        "INVALID_STATE",
        input.targetState === "approved"
          ? "Cannot directly transition a design to approved without a baseline snapshot; use approveDesign to lock a baseline"
          : `Reconciler only allows transitioning design state to implementing or delivered, not ${input.targetState}`,
      );
    }
    if (file.userLockedState && !input.force && input.actor !== "user") {
      return { file, result: { changed: false, workflow: file, settledDecisionIds: [] } };
    }
    const settledDecisionIds: string[] = [];
    let decisionsChanged = false;
    const updateMap = new Map((input.decisionUpdates ?? []).map(item => [item.decisionId, item]));
    const decisions = file.decisions.map(decision => {
      if (isUserResolvedDecision(decision)) return decision;
      const explicit = updateMap.get(decision.id);
      if (explicit) {
        if (
          decision.status === explicit.status
          && (explicit.chosenOptionId === undefined || decision.chosenOptionId === explicit.chosenOptionId)
          && decision.resolutionNote === explicit.resolutionNote
        ) return decision;
        decisionsChanged = true;
        if (decision.status === "open") settledDecisionIds.push(decision.id);
        return {
          ...decision,
          status: explicit.status,
          actor: input.actor,
          ...(explicit.chosenOptionId !== undefined ? { chosenOptionId: explicit.chosenOptionId } : {}),
          resolutionNote: explicit.resolutionNote,
          ...(explicit.evidence ?? input.evidence ? { evidence: explicit.evidence ?? input.evidence } : {}),
          resolvedAt: nowIso,
        };
      }
      if (input.convergeRemainingOpen && input.targetState === "delivered" && decision.status === "open") {
        const chosen = decision.options.find(opt => opt.recommended)?.id ?? decision.chosenOptionId ?? null;
        decisionsChanged = true;
        settledDecisionIds.push(decision.id);
        return {
          ...decision,
          status: "converged" as const,
          actor: input.actor,
          chosenOptionId: chosen,
          resolutionNote: input.delivery?.summary || input.reason || t("serverCanvas.workflowAutoConvergedOnDelivery"),
          ...(input.evidence ? { evidence: input.evidence } : {}),
          resolvedAt: nowIso,
        };
      }
      return decision;
    });

    const nextState = input.targetState ?? file.state;
    const stateChanged = nextState !== file.state;
    const delivery = input.targetState === "delivered"
      ? designDeliverySchema.parse({
          deliveredAt: input.delivery?.deliveredAt ?? nowIso,
          ...(input.delivery?.commit ?? input.evidence?.commit ? { commit: input.delivery?.commit ?? input.evidence?.commit } : {}),
          ...(input.delivery?.branch ? { branch: input.delivery.branch } : {}),
          ...(input.delivery?.taskId ?? input.evidence?.taskId ? { taskId: input.delivery?.taskId ?? input.evidence?.taskId } : {}),
          ...(input.delivery?.summary ? { summary: input.delivery.summary } : { summary: input.reason }),
          actor: input.actor,
        })
      : file.delivery;

    if (!stateChanged && !decisionsChanged) {
      return { file, result: { changed: false, workflow: file, settledDecisionIds: [] } };
    }
    const audit: WorkflowTransitionAudit = {
      id: `t-${randomBytes(4).toString("hex")}`,
      from: file.state,
      to: nextState,
      actor: input.actor,
      reason: input.reason,
      ...(input.evidence ? { evidence: input.evidence } : {}),
      ...(settledDecisionIds.length > 0 ? { settledDecisionIds } : {}),
      at: nowIso,
    };
    const next: DesignWorkflowFile = {
      ...file,
      state: nextState,
      decisions,
      ...(delivery !== undefined ? { delivery } : {}),
      lastActor: input.actor,
      ...(input.actor === "user" ? { userLockedState: false } : {}),
      stateHistory: appendAudit(file.stateHistory, audit),
      updatedAt: nowIso,
    };
    return { file: next, result: { changed: true, workflow: next, settledDecisionIds } };
  }, designKey, env);
}

/** One-click undo of the latest reconciler transition: restores `from` state, optionally reopens auto-settled decisions, and sets `userLockedState`. */
export function undoLastReconcile(
  root: string,
  slug: string,
  options: { reopenDecisions?: boolean } = {},
  nowIso: string = new Date().toISOString(),
  designKey?: string,
  env?: Record<string, string | undefined>,
): Promise<{ restoredState: DesignLifecycleState; reopenedDecisions: number; workflow: DesignWorkflowFile }> {
  return updateWorkflow(root, slug, ({ file }) => {
    const history = file.stateHistory ?? [];
    let target: WorkflowTransitionAudit | null = null;
    for (let i = history.length - 1; i >= 0; i--) {
      const entry = history[i]!;
      if (entry.actor === "reconciler" && entry.to === file.state) {
        target = entry;
        break;
      }
    }
    if (!target) {
      throw new DesignWorkflowError("INVALID_STATE", t("serverCanvas.workflowNoReconcileToUndo"));
    }
    const reopenSet = new Set(options.reopenDecisions !== false ? (target.settledDecisionIds ?? []) : []);
    let reopenedDecisions = 0;
    const decisions = file.decisions.map(decision => {
      if (!reopenSet.has(decision.id) || isUserResolvedDecision(decision)) return decision;
      reopenedDecisions += 1;
      const { evidence: _e, resolutionNote: _n, ...rest } = decision;
      return { ...rest, status: "open" as const, actor: "user" as const, chosenOptionId: null, resolvedAt: null };
    });
    const next: DesignWorkflowFile = {
      ...file,
      state: target.from,
      decisions,
      ...(target.to === "delivered" ? { delivery: null } : {}),
      lastActor: "user",
      userLockedState: true,
      stateHistory: appendAudit(file.stateHistory, {
        id: `t-${randomBytes(4).toString("hex")}`,
        from: file.state,
        to: target.from,
        actor: "user",
        reason: t("serverCanvas.workflowUndoReconcileReason", { from: target.from, to: target.to }),
        at: nowIso,
      }),
      updatedAt: nowIso,
    };
    return { file: next, result: { restoredState: target.from, reopenedDecisions, workflow: next } };
  }, designKey, env);
}

/** Agents register or update open decisions; a decision the person already resolved is never overwritten. */
export function addDecision(
  root: string,
  slug: string,
  decision: DesignDecision,
  nowIso: string,
  designKey?: string,
  env?: Record<string, string | undefined>,
): Promise<{ decision: DesignDecision; workflow: DesignWorkflowFile }> {
  const incoming = designDecisionSchema.parse(decision);
  return updateWorkflow(root, slug, ({ file }) => {
    const index = file.decisions.findIndex((candidate) => candidate.id === incoming.id);
    if (index >= 0) {
      const existing = file.decisions[index]!;
      if (isUserResolvedDecision(existing)) {
        throw new DesignWorkflowError("DECISION_RESOLVED", t("serverCanvas.workflowDecisionResolvedAgentCannotOverwrite", { id: incoming.id }));
      }
      const updated: DesignDecision = {
        ...incoming,
        status: existing.status === "open" ? "open" : existing.status,
        createdAt: existing.createdAt,
        resolvedAt: existing.resolvedAt,
        chosenOptionId: existing.chosenOptionId,
        resolutionNote: existing.resolutionNote,
        ...(existing.actor ? { actor: existing.actor } : {}),
        ...(existing.evidence ? { evidence: existing.evidence } : {}),
      };
      const decisions = [...file.decisions];
      decisions[index] = updated;
      const next: DesignWorkflowFile = { ...file, decisions, updatedAt: nowIso };
      return { file: next, result: { decision: updated, workflow: next } };
    }
    if (incoming.status !== "open") {
      throw new DesignWorkflowError("INVALID_DECISION_STATE", t("serverCanvas.workflowAgentOnlyOpenDecision"));
    }
    const decisions = [...file.decisions, incoming];
    const next: DesignWorkflowFile = { ...file, decisions, updatedAt: nowIso };
    return { file: next, result: { decision: incoming, workflow: next } };
  }, designKey, env);
}

/** Records (or replaces) one pending revision change; editing an approved design enters revising first. */
export function recordRevisionChange(
  root: string,
  slug: string,
  item: RevisionChangeItem,
  nowIso: string,
  designKey?: string,
  env?: Record<string, string | undefined>,
): Promise<{ change: RevisionChangeItem; workflow: DesignWorkflowFile }> {
  const parsed = revisionChangeItemSchema.parse(item);
  return updateWorkflow(root, slug, ({ file }) => {
    let base = file;
    if (base.state === "approved" && base.activeBaseline) {
      base = { ...base, state: "revising", workingVersion: nextMinorVersion(base.activeBaseline) };
    }
    if (base.state !== "revising") {
      throw new DesignWorkflowError("INVALID_STATE", t("serverCanvas.workflowRecordChangeInvalidState", { state: base.state }));
    }
    const pending = [...base.pendingChanges];
    const index = parsed.artboardId === undefined ? -1 : pending.findIndex((candidate) => candidate.artboardId === parsed.artboardId);
    if (index >= 0) pending[index] = parsed;
    else pending.push(parsed);
    const next: DesignWorkflowFile = { ...base, pendingChanges: pending.slice(-60), updatedAt: nowIso };
    return { file: next, result: { change: parsed, workflow: next } };
  }, designKey, env);
}

export interface MarkSyncedInput {
  baselineVersion: string;
  agentId: string;
  requestId: string;
}

export function markRevisionSynced(
  root: string,
  slug: string,
  input: MarkSyncedInput,
  nowIso: string,
  designKey?: string,
  env?: Record<string, string | undefined>,
): Promise<DesignWorkflowFile> {
  return updateWorkflow(root, slug, ({ file }) => {
    if ((file.processedRequestIds ?? []).includes(input.requestId)) return { file, result: file };
    const index = file.baselines.findIndex((baseline) => baseline.version === input.baselineVersion);
    const baseline = file.baselines[index];
    if (!baseline) throw new DesignWorkflowError("BASELINE_NOT_FOUND", t("serverCanvas.baselineNotFound", { version: input.baselineVersion }));
    const syncedAgentIds = baseline.syncedAgentIds.includes(input.agentId)
      ? baseline.syncedAgentIds
      : [...baseline.syncedAgentIds, input.agentId];
    const baselines = [...file.baselines];
    baselines[index] = { ...baseline, syncedAgentIds };
    const next: DesignWorkflowFile = {
      ...file,
      baselines,
      updatedAt: nowIso,
      processedRequestIds: appendRequestId(file, input.requestId),
    };
    return { file: next, result: next };
  }, designKey, env);
}
