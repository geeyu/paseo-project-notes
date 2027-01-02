import { randomBytes } from "node:crypto";
import { readFile, rm, stat } from "node:fs/promises";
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
  deriveVersionTree,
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
import { clearJsonCache } from "../design-library/paths";
import {
  buildApprovedVersionForBaselineUnlocked,
  MAX_VERSION_NODES,
  withVersionSnapshotCheckoutUnlocked,
} from "../design-library/version-tree";
import { externalLockFile, withPathLock } from "../path-lock";
import { transitionDesignState } from "../statechart";
import { designDir, designKeyFor } from "./paths";
import {
  describe,
  ensureDesignExists,
  formatZodError,
  isMissing,
  readManifest,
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
  const file = path.join(dir, WORKFLOW_FILE);
  await writeFileAtomic(file, `${JSON.stringify(designWorkflowFileSchema.parse(workflow), null, 2)}\n`);
  clearJsonCache(file);
}

function newAuditId(): string {
  return `t-${randomBytes(4).toString("hex")}`;
}

/**
 * Acquires the single per-design directory mutex shared across workflow transitions,
 * version-tree operations (`version-tree.ts`), and page/manifest writes (`page-ops.ts`).
 * Non-reentrant: helpers invoked inside this lock MUST use `*Unlocked` variants.
 */
export function withDesignDirLock<T>(
  dir: string,
  task: (owned: () => Promise<void>) => Promise<T>,
  env?: Record<string, string | undefined>,
): Promise<T> {
  return withPathLock(externalLockFile(path.resolve(dir), "workflow", env), task);
}

/** Reads, changes and writes workflow.json under the shared per-design directory lock. */
export function updateWorkflow<T>(
  root: string,
  slug: string,
  change: (current: { file: DesignWorkflowFile }) => { file: DesignWorkflowFile; result: T },
  designKey?: string,
  env?: Record<string, string | undefined>,
): Promise<T> {
  const dir = designDir(root, slug, designKey, env);
  return withDesignDirLock(dir, async () => {
    await ensureDesignExists(dir, slug);
    const current = await readWorkflowFromDir(dir);
    const { file, result } = change({ file: current });
    const parsed = designWorkflowFileSchema.parse(file);
    if (JSON.stringify(parsed) !== JSON.stringify(current)) {
      await writeWorkflowFile(dir, parsed);
    }
    return result;
  }, env);
}

function appendRequestId(workflow: DesignWorkflowFile, requestId: string | undefined): string[] | undefined {
  if (!requestId) return workflow.processedRequestIds;
  const ids = [...(workflow.processedRequestIds ?? []).filter((id) => id !== requestId), requestId];
  return ids.slice(-200);
}

/**
 * Unlocked `approved/implementing/delivered -> revising` transition for callers already holding
 * `withDesignDirLock(dir, ...)` (such as `page-ops.ts` write operations).
 * Returns `true` iff workflow state actually transitioned to `revising`.
 */
export async function enterRevisingIfApprovedUnlocked(dir: string, slug: string): Promise<boolean> {
  await ensureDesignExists(dir, slug);
  const file = await readWorkflowFromDir(dir);
  const confirmed = file.state === "approved" || file.state === "implementing" || file.state === "delivered";
  if (!confirmed || !file.activeBaseline) return false;
  const tr = transitionDesignState(file.state, "revising", {
    actor: "user",
    hasBaseline: Boolean(file.activeBaseline),
  });
  if (!tr.ok) return false;
  const nowIso = new Date().toISOString();
  const next = designWorkflowFileSchema.parse({
    ...file,
    state: tr.next,
    workingVersion: nextMinorVersion(file.activeBaseline),
    lastActor: "user",
    userLockedState: false,
    stateHistory: appendAudit(file.stateHistory, {
      id: newAuditId(),
      from: file.state,
      to: tr.next,
      actor: "user",
      reason: t("serverCanvas.workflowStartRevisionReason"),
      at: nowIso,
    }),
    updatedAt: nowIso,
  });
  if (JSON.stringify(next) !== JSON.stringify(file)) {
    await writeWorkflowFile(dir, next);
    return true;
  }
  return false;
}

/** approved/implementing/delivered → revising when an artboard is edited after confirmation. */
export async function enterRevisingIfApproved(root: string, slug: string, designKey?: string, env?: Record<string, string | undefined>): Promise<boolean> {
  const dir = designDir(root, slug, designKey, env);
  return withDesignDirLock(dir, () => enterRevisingIfApprovedUnlocked(dir, slug), env).catch(() => false);
}

/** Sending comments returns an in-review design to drafting; on an approved/implementing/delivered design it starts a revision. */
export async function transitionAfterCommentsSent(root: string, slug: string, designKey?: string, env?: Record<string, string | undefined>): Promise<void> {
  const nowIso = new Date().toISOString();
  await updateWorkflow(root, slug, ({ file }) => {
    const confirmed = file.state === "approved" || file.state === "implementing" || file.state === "delivered";
    if (confirmed && file.activeBaseline) {
      const tr = transitionDesignState(file.state, "revising", {
        actor: "user",
        hasBaseline: Boolean(file.activeBaseline),
      });
      if (!tr.ok) return { file, result: undefined };
      return {
        file: {
          ...file,
          state: tr.next,
          workingVersion: nextMinorVersion(file.activeBaseline),
          lastActor: "user",
          userLockedState: false,
          stateHistory: appendAudit(file.stateHistory, {
            id: newAuditId(),
            from: file.state,
            to: tr.next,
            actor: "user",
            reason: t("serverCanvas.workflowStartRevisionReason"),
            at: nowIso,
          }),
          updatedAt: nowIso,
        },
        result: undefined,
      };
    }
    if (file.state === "in_review") {
      const tr = transitionDesignState(file.state, "drafting", {
        actor: "user",
        hasBaseline: Boolean(file.activeBaseline),
      });
      if (!tr.ok) return { file, result: undefined };
      return {
        file: {
          ...file,
          state: tr.next,
          lastActor: "user",
          stateHistory: appendAudit(file.stateHistory, {
            id: newAuditId(),
            from: file.state,
            to: tr.next,
            actor: "user",
            reason: "Returned to drafting after comments sent",
            at: nowIso,
          }),
          updatedAt: nowIso,
        },
        result: undefined,
      };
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
    const tr = transitionDesignState(file.state, "in_review", {
      actor: "agent",
      hasBaseline: Boolean(file.activeBaseline),
    });
    if (!tr.ok) {
      throw new DesignWorkflowError("INVALID_STATE", t("serverCanvas.workflowSubmitInvalidState", { state: file.state }));
    }
    const next: DesignWorkflowFile = {
      ...file,
      state: tr.next,
      lastActor: "agent",
      stateHistory: appendAudit(file.stateHistory, {
        id: newAuditId(),
        from: file.state,
        to: tr.next,
        actor: "agent",
        reason: "Submitted design for review",
        at: nowIso,
      }),
      updatedAt: nowIso,
    };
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
 * Confirms a design (or a revision) and locks an approved version node under `versions/<id>/`
 * without duplicating a second full snapshot into `baselines/`. If an optional external `snapshot`
 * hook is supplied, it runs first so failures leave `workflow.json` untouched.
 */
export function approveDesign(
  root: string,
  slug: string,
  input: ApproveDesignInput,
  nowIso: string,
  snapshot?: ((version: string) => Promise<{ commit: string }>) | null,
  designKey?: string,
  env?: Record<string, string | undefined>,
): Promise<ApproveDesignResult> {
  const dir = designDir(root, slug, designKey, env);
  return withDesignDirLock(dir, async () => {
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
    const approveTransition = transitionDesignState(current.state, "approved", {
      actor: "user",
      hasBaseline: true,
    });
    if (!approveTransition.ok) {
      throw new DesignWorkflowError("INVALID_STATE", approveTransition.reason);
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
    const existingVersionCount = current.versions?.length
      ? current.versions.length
      : deriveVersionTree(current).versions.length;
    if (existingVersionCount >= MAX_VERSION_NODES) {
      throw new DesignWorkflowError(
        "VERSION_LIMIT_EXCEEDED",
        `Version tree has reached the maximum limit of ${MAX_VERSION_NODES} versions`,
      );
    }
    const isRevision = current.state === "revising" || current.activeBaseline !== null;
    const version = isRevision
      ? current.workingVersion && current.workingVersion !== current.activeBaseline
        ? current.workingVersion
        : nextMinorVersion(current.activeBaseline)
      : current.baselines.length === 0 && (!current.workingVersion || /^v0(?:\.|$)/.test(current.workingVersion))
        ? "v1.0"
        : current.workingVersion || "v1.0";
    const snap = snapshot ? await snapshot(version) : null;
    if (snapshot && !snap?.commit) throw new Error(t("serverCanvas.workflowSnapshotMissingCommit"));
    const versionSync = await buildApprovedVersionForBaselineUnlocked(dir, current, {
      baselineVersion: version,
      ...(snap?.commit ? { commit: snap.commit } : {}),
      ...(input.note ? { note: input.note } : {}),
      nowIso,
    });
    const commit = snap?.commit ?? versionSync.versionNode.fingerprint;
    const baseline = {
      version,
      commit,
      approvedAt: nowIso,
      ...(input.note ? { note: input.note } : {}),
      changes: current.pendingChanges,
      syncedAgentIds: input.syncedAgentId ? [input.syncedAgentId] : [],
    };
    const baselineChecked = designBaselineSchema.parse(baseline);
    const next: DesignWorkflowFile = {
      ...current,
      state: approveTransition.next,
      activeBaseline: version,
      workingVersion: version,
      pendingChanges: [],
      baselines: [...current.baselines, baselineChecked],
      decisions,
      versions: versionSync.versions,
      currentVersionId: versionSync.currentVersionId,
      primaryVersionId: versionSync.primaryVersionId,
      lastActor: "user",
      userLockedState: false,
      stateHistory: appendAudit(current.stateHistory, {
        id: newAuditId(),
        from: current.state,
        to: approveTransition.next,
        actor: "user",
        reason: input.note?.trim() || t("serverCanvas.workflowApproveReason", { version }),
        at: nowIso,
      }),
      updatedAt: nowIso,
      processedRequestIds: appendRequestId(current, input.requestId),
    };
    try {
      await writeWorkflowFile(dir, next);
    } catch (error) {
      await rm(path.join(dir, versionSync.versionNode.snapshotRef), { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
    return { workflow: next, baseline: baselineChecked, snapshotCommit: baselineChecked.commit };
  }, env);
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
    const tr = transitionDesignState(file.state, "revising", {
      actor: "user",
      hasBaseline: Boolean(file.activeBaseline),
    });
    if (!tr.ok) {
      throw new DesignWorkflowError("INVALID_STATE", t("serverCanvas.workflowStartRevisionInvalidState", { state: file.state }));
    }
    const next: DesignWorkflowFile = {
      ...file,
      state: tr.next,
      workingVersion: nextMinorVersion(file.activeBaseline ?? file.workingVersion),
      lastActor: "user",
      userLockedState: false,
      stateHistory: appendAudit(file.stateHistory, {
        id: newAuditId(),
        from: file.state,
        to: tr.next,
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
  /** @internal Test seam for overriding final workflow persistence to verify checkout rollback semantics. */
  writeWorkflow?: (dir: string, workflow: DesignWorkflowFile) => Promise<void>;
}

export function discardRevision(
  root: string,
  slug: string,
  input: DiscardRevisionInput,
  nowIso: string,
  restore?: ((version: string, commit: () => Promise<void>) => Promise<void>) | null,
  designKey?: string,
  env?: Record<string, string | undefined>,
): Promise<DesignWorkflowFile> {
  const dir = designDir(root, slug, designKey, env);
  return withDesignDirLock(dir, async () => {
    await ensureDesignExists(dir, slug);
    const current = await readWorkflowFromDir(dir);
    if (input.requestId && (current.processedRequestIds ?? []).includes(input.requestId)) return current;
    if (current.state !== "revising") {
      throw new DesignWorkflowError("INVALID_STATE", t("serverCanvas.workflowDiscardInvalidState", { state: current.state }));
    }
    if (!current.activeBaseline) throw new DesignWorkflowError("NO_BASELINE", t("serverCanvas.workflowNoBaselineToRestore"));
    const baseline = current.baselines.find((candidate) => candidate.version === current.activeBaseline);
    if (!baseline) throw new DesignWorkflowError("NO_BASELINE", t("serverCanvas.baselineNotFound", { version: current.activeBaseline }));
    const tr = transitionDesignState(current.state, "approved", {
      actor: "user",
      hasBaseline: true,
    });
    if (!tr.ok) {
      throw new DesignWorkflowError("INVALID_STATE", tr.reason);
    }
    const restoredVersionId =
      [...(current.versions ?? [])].reverse().find(
        (v) => v.approved && (v.label === current.activeBaseline || v.fingerprint === baseline.commit),
      )?.id
      ?? current.primaryVersionId
      ?? (current.currentVersionId !== undefined ? current.activeBaseline.toLowerCase() : undefined);
    const next: DesignWorkflowFile = {
      ...current,
      state: tr.next,
      workingVersion: current.activeBaseline,
      pendingChanges: [],
      ...(restoredVersionId !== undefined ? { currentVersionId: restoredVersionId } : {}),
      lastActor: "user",
      stateHistory: appendAudit(current.stateHistory, {
        id: newAuditId(),
        from: current.state,
        to: tr.next,
        actor: "user",
        reason: `Discarded revision and restored baseline ${current.activeBaseline}`,
        at: nowIso,
      }),
      updatedAt: nowIso,
      processedRequestIds: appendRequestId(current, input.requestId),
    };
    const persistWorkflow = input.writeWorkflow ?? writeWorkflowFile;
    let committed = false;
    const commit = async () => {
      await persistWorkflow(dir, next);
      committed = true;
    };
    if (restore) {
      await restore(baseline.version, commit);
      if (!committed) await commit();
    } else {
      await withVersionSnapshotCheckoutUnlocked(dir, baseline.version, commit);
    }
    return next;
  }, env);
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
    const lockState =
      file.state === "approved" || file.state === "delivered" || file.state === "implementing"
        ? true
        : file.userLockedState;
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
    const normalizedStatus = input.status === "converged" ? "resolved" : input.status;
    const decision: DesignDecision = {
      ...current,
      status: normalizedStatus,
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
    let resolvedTargetState: DesignLifecycleState = file.state;
    if (input.targetState !== undefined) {
      const tr = transitionDesignState(file.state, input.targetState, {
        actor: input.actor,
        hasBaseline: Boolean(file.activeBaseline),
        force: input.force,
      });
      if (!tr.ok) {
        throw new DesignWorkflowError("INVALID_STATE", tr.reason);
      }
      resolvedTargetState = tr.next;
    }
    const settledDecisionIds: string[] = [];
    let decisionsChanged = false;
    const updateMap = new Map((input.decisionUpdates ?? []).map(item => [item.decisionId, item]));
    const decisions = file.decisions.map(decision => {
      if (isUserResolvedDecision(decision)) return decision;
      const explicit = updateMap.get(decision.id);
      if (explicit) {
        const normalizedExplicitStatus = explicit.status === "converged" ? "resolved" : explicit.status;
        if (
          decision.status === normalizedExplicitStatus
          && (explicit.chosenOptionId === undefined || decision.chosenOptionId === explicit.chosenOptionId)
          && decision.resolutionNote === explicit.resolutionNote
        ) return decision;
        decisionsChanged = true;
        if (decision.status === "open") settledDecisionIds.push(decision.id);
        return {
          ...decision,
          status: normalizedExplicitStatus,
          actor: input.actor,
          ...(explicit.chosenOptionId !== undefined ? { chosenOptionId: explicit.chosenOptionId } : {}),
          resolutionNote: explicit.resolutionNote,
          ...(explicit.evidence ?? input.evidence ? { evidence: explicit.evidence ?? input.evidence } : {}),
          resolvedAt: nowIso,
        };
      }
      if (
        input.convergeRemainingOpen
        && input.targetState === "delivered"
        && decision.status === "open"
        && !(input.actor !== "user" && decision.actor === "user")
      ) {
        const chosen = decision.options.find(opt => opt.recommended)?.id ?? decision.chosenOptionId ?? null;
        decisionsChanged = true;
        settledDecisionIds.push(decision.id);
        return {
          ...decision,
          status: "resolved" as const,
          actor: input.actor,
          chosenOptionId: chosen,
          resolutionNote: input.delivery?.summary || input.reason || t("serverCanvas.workflowAutoConvergedOnDelivery"),
          ...(input.evidence ? { evidence: input.evidence } : {}),
          resolvedAt: nowIso,
        };
      }
      return decision;
    });

    const nextState = resolvedTargetState;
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
    const undoTransition = transitionDesignState(file.state, target.from, {
      actor: "user",
      hasBaseline: target.from === "approved" ? true : Boolean(file.activeBaseline),
      force: true,
    });
    if (!undoTransition.ok) {
      throw new DesignWorkflowError("INVALID_STATE", undoTransition.reason);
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
      state: undoTransition.next,
      decisions,
      ...(target.to === "delivered" ? { delivery: null } : {}),
      lastActor: "user",
      userLockedState: true,
      stateHistory: appendAudit(file.stateHistory, {
        id: newAuditId(),
        from: file.state,
        to: undoTransition.next,
        actor: "user",
        reason: t("serverCanvas.workflowUndoReconcileReason", { from: target.from, to: target.to }),
        at: nowIso,
      }),
      updatedAt: nowIso,
    };
    return { file: next, result: { restoredState: undoTransition.next, reopenedDecisions, workflow: next } };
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
      const tr = transitionDesignState(base.state, "revising", {
        actor: "agent",
        hasBaseline: Boolean(base.activeBaseline),
      });
      if (!tr.ok) {
        throw new DesignWorkflowError("INVALID_STATE", tr.reason);
      }
      base = {
        ...base,
        state: tr.next,
        workingVersion: nextMinorVersion(base.activeBaseline),
        lastActor: "agent",
        userLockedState: false,
        stateHistory: appendAudit(base.stateHistory, {
          id: newAuditId(),
          from: base.state,
          to: tr.next,
          actor: "agent",
          reason: parsed.summary,
          at: nowIso,
        }),
      };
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

/**
 * Manually sets a design's lifecycle state via `DESIGN_TRANSITION_TABLE`, records a `stateHistory`
 * audit entry, and writes `workflow.json` (sole SSOT for design lifecycle state).
 * Direct non-approved -> approved bypasses without a baseline snapshot are strictly refused.
 */
export async function setDesignStateManual(
  root: string,
  slug: string,
  state: DesignLifecycleState,
  nowIso: string = new Date().toISOString(),
  designKey?: string,
  env: Record<string, string | undefined> = process.env,
): Promise<{ state: DesignLifecycleState; updatedAt: string }> {
  const dir = designDir(root, slug, designKey, env);
  const key = designKeyFor(root, designKey);
  const info = await stat(dir).catch(() => null);
  if (!info?.isDirectory()) {
    throw new Error(t("serverDesign.designNotFound", { design: `${key ?? path.basename(path.dirname(dir))}/${slug}` }));
  }
  return withDesignDirLock(dir, async () => {
    const current = await readWorkflowFromDir(dir).catch(() => defaultWorkflow());
    if (state === "approved" && current.state === "approved") {
      return { state: current.state, updatedAt: current.updatedAt };
    }
    const tr = transitionDesignState(current.state, state, {
      actor: "user",
      hasBaseline: false,
      force: state !== "approved",
    });
    if (!tr.ok) {
      throw new DesignWorkflowError("VALIDATION_ERROR", tr.reason);
    }
    const order: Record<DesignLifecycleState, number> = {
      drafting: 0,
      in_review: 1,
      approved: 2,
      implementing: 3,
      delivered: 4,
      revising: 2,
    };
    const isManualRollback = order[tr.next] < order[current.state];
    const delivery = tr.next === "delivered"
      ? (current.delivery ?? { deliveredAt: nowIso, summary: t("serverDesign.manualDeliveredSummary"), actor: "user" as const })
      : tr.next === "drafting" || tr.next === "in_review" || isManualRollback ? null : current.delivery;
    const next = designWorkflowFileSchema.parse({
      ...current,
      state: tr.next,
      ...(delivery !== undefined ? { delivery } : {}),
      lastActor: "user",
      userLockedState: tr.next === "drafting" || tr.next === "in_review" || isManualRollback,
      stateHistory: appendAudit(current.stateHistory, {
        id: newAuditId(),
        from: current.state,
        to: tr.next,
        actor: "user",
        reason: t("serverDesign.manualStateReason", { state: tr.next }),
        at: nowIso,
      }),
      updatedAt: nowIso,
    });
    await writeWorkflowFile(dir, next);
    return { state: next.state, updatedAt: next.updatedAt };
  }, env);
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
