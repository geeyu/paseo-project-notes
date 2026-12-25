import { randomBytes, createHash } from "node:crypto";
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import pLimit from "p-limit";
import {
  artboardKind,
  CANVAS_FILE,
  canvasFileSchema,
  COMMENTS_FILE,
  type Anchor,
  type Artboard,
  type AttachedReportFormat,
  type AttachedReportKind,
  type AttachedReportMeta,
  attachedReportMetaSchema,
  type Comment,
  type CommentsFile,
  type CommentStatus,
  commentsFileSchema,
  compareReportBodySchema,
  type CompareReportBody,
  type DesignBaseline,
  designBaselineSchema,
  type DesignDecision,
  designDecisionSchema,
  type DesignDelivery,
  designDeliverySchema,
  type DesignLifecycleState,
  type DesignRevisionSnapshot,
  defaultWorkflow,
  designWorkflowFileSchema,
  EMPTY_COMMENTS,
  isOpen,
  isUserResolvedDecision,
  MANIFEST_FILE,
  type Manifest,
  manifestSchema,
  type MoveStyle,
  nextMinorVersion,
  normalizeStages,
  README_FILE,
  REVISIONS_DIR,
  type RevisionChangeItem,
  revisionChangeItemSchema,
  REPORTS_DIR,
  REPORTS_FILE,
  reportsFileSchema,
  type ReportsFile,
  slugSchema,
  type StateActor,
  type StateEvidence,
  type TextTarget,
  TRASH_DIR,
  type DesignWorkflowFile,
  type WorkflowTransitionAudit,
  WORKFLOW_FILE,
} from "../../shared/canvas/design";
import {
  prune,
  renderTweaksCss,
  type Tweak,
  TWEAKS_CSS,
  TWEAKS_FILE,
  type TweakValues,
  tweaksFileSchema,
} from "../../shared/canvas/tweaks";
import type { ArtboardView, DesignSummary, DesignView } from "../../shared/canvas/rpc";
import type { MarkdownBlock } from "../../shared/canvas/markdown";
import { atomicWriteFile } from "../atomic-io";
import { htmlUsesCssVariable } from "./check";
import { designGuide } from "./guide";
import { findByDcId, replaceText, setInlineStyle } from "./html-patch";
import { inlineHtml } from "./inline";
import { parseMarkdown } from "./markdown";
import { designDir, designRoot, resolveInside } from "./paths";
import { externalLockFile, withPathLock } from "../path-lock";
import {
  captureRevisionSnapshot as captureDesignRevisionSnapshot,
  listRevisionSnapshots,
  type CaptureRevisionInput,
} from "../design-library";
import { ensureDesign, type EnsureDesignOptions } from "./repo";
import { readZip, writeZip, type ZipEntry } from "./zip";

/** A design folder holds a few dozen files; this bounds a runaway one. */
const MAX_VERSIONED_FILES = 2000;

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

function formatZodError(error: { issues: ReadonlyArray<{ path: PropertyKey[]; message: string }> }): string {
  return error.issues
    .map((issue) => (issue.path.length ? `${issue.path.map(String).join(".")}: ${issue.message}` : issue.message))
    .join("; ");
}

/** Writes through a temporary file, so a reader never sees half a file; cleans up the temp file on failure. */
export function writeFileAtomic(file: string, text: string): Promise<void> {
  return atomicWriteFile(file, text, { ensureDir: false });
}

const locks = new Map<string, Promise<unknown>>();

/** Runs `task` after every earlier task on the same key. */
function serialize<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve();
  const next = previous.then(task, task);
  locks.set(key, next);
  const release = () => {
    if (locks.get(key) === next) locks.delete(key);
  };
  next.then(release, release);
  return next;
}

export async function isInitialized(root: string, designKey?: string, env?: Record<string, string | undefined>): Promise<boolean> {
  try {
    return (await stat(path.join(designRoot(root, designKey, env), CANVAS_FILE))).isFile();
  } catch {
    return false;
  }
}

/**
 * Points the workspace at its folder in the design repository and writes the agents' guide and the
 * canvas.json marker there when missing. Returns where the designs now live.
 */
export async function initCanvas(
  root: string,
  options: EnsureDesignOptions = {},
): Promise<{ created: boolean; directory: string; designKey: string; migrated: boolean }> {
  const design = await ensureDesign(root, options);
  await refreshGuide(root, design.designKey);
  return design;
}

/** How every version of the guide starts, so an older copy of it can be told from a file the user wrote. */
const GUIDE_START = "# Designs\n\nThis folder holds designs shown on the Design canvas in Paseo.";

/** Writes design/README.md when it is missing or an older version of the guide; a README of the user's stays. */
export async function refreshGuide(root: string, designKey?: string, env?: Record<string, string | undefined>): Promise<void> {
  const readme = path.join(designRoot(root, designKey, env), README_FILE);
  let current: string | null = null;
  try {
    current = await readFile(readme, "utf8");
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  const guide = designGuide();
  if (current === guide || (current !== null && !current.startsWith(GUIDE_START))) return;
  await writeFileAtomic(readme, guide);
}

export type ManifestRead = { manifest: Manifest; error: null } | { manifest: null; error: string };

async function readManifestFromDir(dir: string, slug: string): Promise<ManifestRead> {
  const file = path.join(dir, MANIFEST_FILE);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    return { manifest: null, error: isMissing(error) ? `${slug}/${MANIFEST_FILE} is missing` : describe(error) };
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    return { manifest: null, error: `${slug}/${MANIFEST_FILE} is not valid JSON: ${describe(error)}` };
  }
  const parsed = manifestSchema.safeParse(json);
  if (!parsed.success) return { manifest: null, error: `${slug}/${MANIFEST_FILE}: ${formatZodError(parsed.error)}` };
  return { manifest: parsed.data, error: null };
}

export function readManifest(root: string, slug: string, designKey?: string, env?: Record<string, string | undefined>): Promise<ManifestRead> {
  return readManifestFromDir(designDir(root, slug, designKey, env), slug);
}

export async function writeManifest(
  root: string,
  slug: string,
  manifest: Manifest,
  designKey?: string,
  env?: Record<string, string | undefined>,
): Promise<void> {
  const checked = manifestSchema.parse(manifest);
  await writeFileAtomic(path.join(designDir(root, slug, designKey, env), MANIFEST_FILE), `${JSON.stringify(checked, null, 2)}\n`);
}

// ---- Workflow and attached reports ------------------------------------------------------

/** A workflow rule or transition was refused; `code` names the reason (NO_ARTBOARDS, BLOCKING_DECISIONS_OPEN…). */
export class DesignWorkflowError extends Error {
  constructor(readonly code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = "DesignWorkflowError";
  }
}

async function ensureDesignExists(dir: string, slug: string): Promise<void> {
  try {
    await stat(path.join(dir, MANIFEST_FILE));
  } catch (error) {
    throw isMissing(error) ? new Error(`No design ${slug}`) : error;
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
async function enterRevisingIfApproved(root: string, slug: string, designKey?: string, env?: Record<string, string | undefined>): Promise<void> {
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
async function transitionAfterCommentsSent(root: string, slug: string, designKey?: string, env?: Record<string, string | undefined>): Promise<void> {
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

function appendAudit(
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
    throw new DesignWorkflowError("NO_ARTBOARDS", "设计稿至少需要一张画板才能提交待确认"); // i18n-ignore
  }
  return updateWorkflow(root, slug, ({ file }) => {
    if (file.state === "in_review") return { file, result: file };
    if (file.state !== "drafting") {
      throw new DesignWorkflowError("INVALID_STATE", `只能从 drafting 提交待审，当前为 ${file.state}`); // i18n-ignore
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
      throw new DesignWorkflowError("NO_ARTBOARDS", "设计稿至少需要一张画板才能确认"); // i18n-ignore
    }
    const current = await readWorkflowFromDir(dir);
    if ((current.processedRequestIds ?? []).includes(input.requestId)) {
      const baseline =
        current.baselines.find((candidate) => candidate.version === current.activeBaseline) ?? current.baselines.at(-1);
      if (!baseline) throw new DesignWorkflowError("INVALID_STATE", `requestId ${input.requestId} 已处理但没有基线`); // i18n-ignore
      return { workflow: current, baseline, snapshotCommit: baseline.commit };
    }
    if (current.state === "approved") {
      throw new DesignWorkflowError("INVALID_STATE", "设计稿已确认为 approved，不能重复确认"); // i18n-ignore
    }
    const openBlocking = current.decisions.filter((decision) => decision.status === "open" && decision.blocking);
    let decisions = current.decisions;
    if (openBlocking.length > 0) {
      if (!input.acceptRecommendedDefaults) {
        throw new DesignWorkflowError(
          "BLOCKING_DECISIONS_OPEN", // i18n-ignore
          `存在未拍板的阻塞决策：${openBlocking.map((decision) => `${decision.id}（${decision.title}）`).join("、")}`, // i18n-ignore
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
          ...(decision.resolutionNote ? {} : { resolutionNote: "采纳推荐选项" }), // i18n-ignore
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
    if (!snap?.commit) throw new Error("设计库快照未返回 commit"); // i18n-ignore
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
        reason: input.note?.trim() || `确认定稿 ${version}`, // i18n-ignore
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
      throw new DesignWorkflowError("NO_BASELINE", "尚未确认过基线，不能发起修订"); // i18n-ignore
    }
    if (file.state !== "approved" && file.state !== "implementing" && file.state !== "delivered") {
      throw new DesignWorkflowError("INVALID_STATE", `只能从 approved/implementing/delivered 发起修订，当前为 ${file.state}`); // i18n-ignore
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
        reason: reason?.trim() || "发起新修订", // i18n-ignore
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
      throw new DesignWorkflowError("INVALID_STATE", `当前状态 ${current.state} 没有可放弃的修订`); // i18n-ignore
    }
    if (!current.activeBaseline) throw new DesignWorkflowError("NO_BASELINE", "没有可还原的基线"); // i18n-ignore
    const baseline = current.baselines.find((candidate) => candidate.version === current.activeBaseline);
    if (!baseline) throw new DesignWorkflowError("NO_BASELINE", `找不到基线 ${current.activeBaseline}`); // i18n-ignore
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
    if (!current) throw new DesignWorkflowError("DECISION_NOT_FOUND", `没有决策 ${input.decisionId}`); // i18n-ignore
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
    if (!current) throw new DesignWorkflowError("DECISION_NOT_FOUND", `没有决策 ${decisionId}`); // i18n-ignore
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
    if (!current) throw new DesignWorkflowError("DECISION_NOT_FOUND", `没有决策 ${input.decisionId}`); // i18n-ignore
    if (isUserResolvedDecision(current)) {
      throw new DesignWorkflowError("DECISION_RESOLVED", `决策 ${input.decisionId} 已由用户拍板，不能覆盖`); // i18n-ignore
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
          resolutionNote: input.delivery?.summary || input.reason || "已随实现落地自动收敛", // i18n-ignore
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
      throw new DesignWorkflowError("INVALID_STATE", "没有可撤回的自动状态推进记录"); // i18n-ignore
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
        reason: `撤回自动推进（${target.from} → ${target.to}）`, // i18n-ignore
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
        throw new DesignWorkflowError("DECISION_RESOLVED", `决策 ${incoming.id} 已由用户拍板，Agent 不能覆盖`); // i18n-ignore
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
      throw new DesignWorkflowError("INVALID_DECISION_STATE", "Agent 只能登记未拍板的决策"); // i18n-ignore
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
      throw new DesignWorkflowError("INVALID_STATE", `只能在 revising 阶段记录变更，当前为 ${base.state}`); // i18n-ignore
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
    if (!baseline) throw new DesignWorkflowError("BASELINE_NOT_FOUND", `找不到基线 ${input.baselineVersion}`); // i18n-ignore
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

export async function readReportsFromDir(dir: string): Promise<ReportsFile> {
  const file = path.join(dir, REPORTS_FILE);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if (isMissing(error)) return { version: 1, reports: [] };
    throw error;
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    throw new Error(`${path.basename(dir)}/${REPORTS_FILE} is not valid JSON: ${describe(error)}`);
  }
  const parsed = reportsFileSchema.safeParse(json);
  if (!parsed.success) throw new Error(`${path.basename(dir)}/${REPORTS_FILE}: ${formatZodError(parsed.error)}`);
  return parsed.data;
}

export function readReports(root: string, slug: string, designKey?: string, env?: Record<string, string | undefined>): Promise<ReportsFile> {
  return readReportsFromDir(designDir(root, slug, designKey, env));
}

export interface AddReportInput {
  id: string;
  title: string;
  kind: AttachedReportKind;
  format: AttachedReportFormat;
  summary?: string;
  baselineVersion?: string | null;
  stageId?: string;
  createdBy?: "agent" | "user";
  /** Base file name inside reports/; defaults to <id>.<extension>. Slashes are refused. */
  fileName?: string;
  content: string;
}

function reportExtension(format: AttachedReportFormat): string {
  return format === "markdown" ? "md" : format === "html" ? "html" : "json";
}

export function addReport(
  root: string,
  slug: string,
  input: AddReportInput,
  nowIso: string,
  designKey?: string,
  env?: Record<string, string | undefined>,
): Promise<AttachedReportMeta> {
  const dir = designDir(root, slug, designKey, env);
  return serialize(path.join(dir, REPORTS_FILE), () => withPathLock(externalLockFile(dir, "reports", env), async () => {
    await ensureDesignExists(dir, slug);
    const extension = reportExtension(input.format);
    const name = input.fileName ?? `${input.id}.${extension}`;
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\.(?:md|html|json)$/.test(name) || name.includes("..")) {
      throw new DesignWorkflowError("INVALID_REPORT_FILE", `报告文件名不合法：${name}`); // i18n-ignore
    }
    if (!name.endsWith(`.${extension}`)) {
      throw new DesignWorkflowError("INVALID_REPORT_FILE", `format ${input.format} 需要 .${extension} 文件`); // i18n-ignore
    }
    const meta = attachedReportMetaSchema.parse({
      id: input.id,
      title: input.title,
      kind: input.kind,
      format: input.format,
      file: `${REPORTS_DIR}/${name}`,
      ...(input.summary ? { summary: input.summary } : {}),
      ...(input.baselineVersion !== undefined ? { baselineVersion: input.baselineVersion } : {}),
      ...(input.stageId ? { stageId: input.stageId } : {}),
      createdBy: input.createdBy ?? "agent",
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    const reportsDir = path.join(dir, REPORTS_DIR);
    const target = path.resolve(dir, meta.file);
    const relative = path.relative(reportsDir, target);
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
      throw new DesignWorkflowError("INVALID_REPORT_FILE", `报告路径越界：${meta.file}`); // i18n-ignore
    }
    await mkdir(reportsDir, { recursive: true });
    await writeFileAtomic(target, input.content);
    const current = await readReportsFromDir(dir);
    const reports = [...current.reports];
    const index = reports.findIndex((candidate) => candidate.id === meta.id);
    if (index >= 0) reports[index] = { ...meta, createdAt: reports[index]!.createdAt };
    else reports.push(meta);
    await writeFileAtomic(path.join(dir, REPORTS_FILE), `${JSON.stringify(reportsFileSchema.parse({ version: 1, reports }), null, 2)}\n`);
    return reports.find((candidate) => candidate.id === meta.id) ?? meta;
  }));
}

export interface ReportContent {
  meta: AttachedReportMeta;
  markdown?: string;
  blocks?: MarkdownBlock[];
  html?: string;
  compare?: CompareReportBody;
}

export async function readReportContent(
  root: string,
  slug: string,
  reportId: string,
  designKey?: string,
  env?: Record<string, string | undefined>,
): Promise<ReportContent> {
  const dir = designDir(root, slug, designKey, env);
  const file = await readReportsFromDir(dir);
  const meta = file.reports.find((candidate) => candidate.id === reportId);
  if (!meta) throw new DesignWorkflowError("REPORT_NOT_FOUND", `没有报告 ${reportId}`); // i18n-ignore
  if (!meta.file.startsWith(`${REPORTS_DIR}/`) || meta.file.includes("..") || meta.file.includes("\\")) {
    throw new DesignWorkflowError("INVALID_REPORT_FILE", `报告路径不合法：${meta.file}`); // i18n-ignore
  }
  const reportsDir = path.join(dir, REPORTS_DIR);
  let target: string;
  try {
    target = await resolveInside(reportsDir, dir, meta.file);
  } catch (error) {
    if (isMissing(error)) throw new DesignWorkflowError("REPORT_FILE_MISSING", `报告文件缺失：${meta.file}`); // i18n-ignore
    throw new DesignWorkflowError("INVALID_REPORT_FILE", `报告路径越界：${meta.file}`); // i18n-ignore
  }
  let text: string;
  try {
    text = await readFile(target, "utf8");
  } catch (error) {
    throw isMissing(error) ? new DesignWorkflowError("REPORT_FILE_MISSING", `报告文件缺失：${meta.file}`) : error; // i18n-ignore
  }
  if (meta.format === "markdown") return { meta, markdown: text, blocks: parseMarkdown(text) };
  if (meta.format === "html") return { meta, html: text };
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new DesignWorkflowError("INVALID_REPORT_CONTENT", `报告 ${meta.id} 不是有效 JSON`); // i18n-ignore
  }
  const parsed = compareReportBodySchema.safeParse(json);
  if (!parsed.success) throw new DesignWorkflowError("INVALID_REPORT_CONTENT", `报告 ${meta.id}: ${formatZodError(parsed.error)}`); // i18n-ignore
  return { meta, compare: parsed.data };
}

/**
 * Adds one artboard to a design. When it pairs with another artboard that has no group yet, both
 * join that artboard's new group, so the image sits beside the screen it belongs to.
 */
export function addArtboard(
  root: string,
  slug: string,
  artboard: Artboard,
  paired?: string,
  designKey?: string,
  env?: Record<string, string | undefined>,
): Promise<void> {
  const dir = designDir(root, slug, designKey, env);
  return serialize(path.join(dir, MANIFEST_FILE), () => withPathLock(externalLockFile(dir, "manifest", env), async () => {
    const read = await readManifest(root, slug, designKey, env);
    if (!read.manifest) throw new Error(read.error);
    if (read.manifest.artboards.some((candidate) => candidate.id === artboard.id)) {
      throw new Error(`Artboard ${artboard.id} already exists`);
    }
    const artboards = read.manifest.artboards.map((candidate) =>
      candidate.id === paired && candidate.group === undefined && artboard.group !== undefined
        ? { ...candidate, group: artboard.group }
        : candidate,
    );
    artboards.push(artboard);
    await writeManifest(root, slug, { ...read.manifest, artboards }, designKey, env);
  })).then(async () => {
    await enterRevisingIfApproved(root, slug, designKey, env);
  });
}

/** The design folders: every direct child of design/ that has a design.json. */
export async function listSlugs(root: string, designKey?: string, env?: Record<string, string | undefined>): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(designRoot(root, designKey, env), { withFileTypes: true });
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
  const slugs: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !slugSchema.safeParse(entry.name).success) continue;
    try {
      await stat(path.join(designRoot(root, designKey, env), entry.name, MANIFEST_FILE));
      slugs.push(entry.name);
    } catch {
      // A folder without design.json is not a design.
    }
  }
  return slugs.sort();
}

async function readCommentsFromDir(dir: string, slug: string): Promise<CommentsFile> {
  const file = path.join(dir, COMMENTS_FILE);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if (isMissing(error)) return EMPTY_COMMENTS;
    throw error;
  }
  const parsed = commentsFileSchema.safeParse(JSON.parse(text));
  if (!parsed.success) throw new Error(`${slug}/${COMMENTS_FILE}: ${formatZodError(parsed.error)}`);
  return parsed.data;
}

export async function readComments(root: string, slug: string, designKey?: string, env?: Record<string, string | undefined>): Promise<CommentsFile> {
  return readCommentsFromDir(designDir(root, slug, designKey, env), slug);
}

/** Reads, changes and writes comments.json, one change at a time per design. */
export function updateComments<T>(
  root: string,
  slug: string,
  change: (file: CommentsFile) => { file: CommentsFile; result: T },
  designKey?: string,
  env?: Record<string, string | undefined>,
): Promise<T> {
  const dir = designDir(root, slug, designKey, env);
  return serialize(path.join(dir, COMMENTS_FILE), () => withPathLock(externalLockFile(dir, "comments", env), async () => {
    try {
      await stat(path.join(dir, MANIFEST_FILE));
    } catch (error) {
      throw isMissing(error) ? new Error(`No design ${slug}`) : error;
    }
    const { file, result } = change(await readComments(root, slug, designKey, env));
    await writeFileAtomic(path.join(dir, COMMENTS_FILE), `${JSON.stringify(commentsFileSchema.parse(file), null, 2)}\n`);
    return result;
  }));
}

function newCommentId(): string {
  return `c-${randomBytes(6).toString("hex")}`;
}

export function addComment(
  root: string,
  slug: string,
  body: string,
  anchor: Anchor,
  now: number,
  designKey?: string,
  env?: Record<string, string | undefined>,
): Promise<Comment> {
  return updateComments(root, slug, (file) => {
    const comment: Comment = { id: newCommentId(), number: file.nextNumber, body, anchor, status: "pending", createdAt: now };
    return {
      file: { ...file, nextNumber: file.nextNumber + 1, comments: [...file.comments, comment] },
      result: comment,
    };
  }, designKey, env);
}

function replaceComment(
  file: CommentsFile,
  id: string,
  change: (comment: Comment) => Comment,
): { file: CommentsFile; result: Comment } {
  const index = file.comments.findIndex((comment) => comment.id === id);
  const current = file.comments[index];
  if (!current) throw new Error(`No comment ${id}`);
  const updated = change(current);
  const comments = [...file.comments];
  comments[index] = updated;
  return { file: { ...file, comments }, result: updated };
}

export function editComment(
  root: string,
  slug: string,
  id: string,
  edit: { body?: string; status?: CommentStatus },
  now: number,
  designKey?: string,
  env?: Record<string, string | undefined>,
): Promise<Comment> {
  return updateComments(root, slug, (file) =>
    replaceComment(file, id, (comment) => {
      const next: Comment = { ...comment };
      if (edit.body !== undefined) next.body = edit.body;
      if (edit.status !== undefined && edit.status !== comment.status) {
        next.status = edit.status;
        if (edit.status === "resolved") next.resolvedAt = now;
        else {
          delete next.resolvedAt;
          delete next.resolution;
        }
        if (edit.status === "pending") delete next.sentAt;
      }
      return next;
    }), designKey, env);
}

export function deleteComment(root: string, slug: string, id: string, designKey?: string, env?: Record<string, string | undefined>): Promise<void> {
  return updateComments(root, slug, (file) => {
    if (!file.comments.some((comment) => comment.id === id)) throw new Error(`No comment ${id}`);
    return { file: { ...file, comments: file.comments.filter((comment) => comment.id !== id) }, result: undefined };
  }, designKey, env);
}

export async function markSent(
  root: string,
  slug: string,
  ids: readonly string[],
  now: number,
  designKey?: string,
  env?: Record<string, string | undefined>,
): Promise<void> {
  const wanted = new Set(ids);
  await updateComments(root, slug, (file) => ({
    file: {
      ...file,
      comments: file.comments.map((comment) =>
        wanted.has(comment.id) && comment.status === "pending" ? { ...comment, status: "sent" as const, sentAt: now } : comment,
      ),
    },
    result: undefined,
  }), designKey, env);
  await transitionAfterCommentsSent(root, slug, designKey, env);
}

export interface Resolution {
  resolved: number[];
  unknown: string[];
}

export interface ResolveRequest {
  /** The pin number (3, "#3") or the comment id. */
  comment: string | number;
  /** What changed for this comment; the canvas shows it on the comment. */
  note?: string;
}

/** Marks comments resolved, each with its own note. */
export function resolveComments(
  root: string,
  slug: string,
  requests: readonly ResolveRequest[],
  now: number,
  designKey?: string,
  env?: Record<string, string | undefined>,
): Promise<Resolution> {
  return updateComments(root, slug, (file) => {
    const resolved: number[] = [];
    const unknown: string[] = [];
    const comments = [...file.comments];
    for (const { comment: ref, note } of requests) {
      const index = comments.findIndex((comment) =>
        typeof ref === "number" ? comment.number === ref : comment.id === ref || `#${comment.number}` === ref,
      );
      const current = comments[index];
      if (!current) {
        unknown.push(String(ref));
        continue;
      }
      comments[index] = { ...current, status: "resolved", resolvedAt: now, ...(note ? { resolution: note } : {}) };
      resolved.push(current.number);
    }
    return { file: { ...file, comments }, result: { resolved, unknown } };
  }, designKey, env);
}

async function statKey(file: string): Promise<string> {
  try {
    const info = await stat(file);
    return `${file}:${info.size}:${info.mtimeMs}`;
  } catch {
    return `${file}:missing`;
  }
}

function hash(parts: readonly string[]): string {
  return createHash("sha1").update(parts.join("\n")).digest("hex").slice(0, 16);
}

async function walk(dir: string, out: string[]): Promise<void> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (out.length >= MAX_VERSIONED_FILES) return;
    if (entry.name === "baselines" || entry.name === REVISIONS_DIR) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await walk(full, out);
    else if (entry.isFile()) out.push(full);
  }
}

/** Changes when any file of the design changes. */
export async function designVersion(root: string, slug: string, designKey?: string, env?: Record<string, string | undefined>): Promise<string> {
  return designVersionFromDir(designDir(root, slug, designKey, env));
}

async function designVersionFromDir(dir: string): Promise<string> {
  const files: string[] = [];
  await walk(dir, files);
  files.sort();
  const limit = pLimit(16);
  return hash(await Promise.all(files.map((file) => limit(() => statKey(file)))));
}

/** Remembers which agent created a design in the key folder's canvas.json. */
export function rememberDesignAgent(
  root: string,
  slug: string,
  agentId: string,
  designKey?: string,
  env?: Record<string, string | undefined>,
): Promise<void> {
  const base = designRoot(root, designKey, env);
  const file = path.join(base, CANVAS_FILE);
  return serialize(file, () => withPathLock(externalLockFile(base, "canvas", env), async () => {
    let current: Record<string, unknown> = { version: 1 };
    try {
      const parsed = canvasFileSchema.safeParse(JSON.parse(await readFile(file, "utf8")));
      if (parsed.success) current = parsed.data;
    } catch (error) {
      if (!isMissing(error) && !(error instanceof SyntaxError)) throw error;
    }
    const agents = { ...(canvasFileSchema.safeParse(current).data?.agents ?? {}), [slug]: agentId };
    await writeFileAtomic(file, `${JSON.stringify({ ...current, version: 1, agents }, null, 2)}\n`);
  }));
}

/** An export bigger than this is refused; it travels to the app in one message. */
export const MAX_EXPORT_BYTES = 20 * 1024 * 1024;

/**
 * The design as a zip laid out like design/: its own folder, plus files outside it that its pages
 * use (such as shared assets in a sibling folder). Unzipped into another workspace's design/ folder
 * it is a working design again, and its pages open in a browser as they are.
 */
export async function exportDesign(
  root: string,
  slug: string,
  designKey?: string,
  env?: Record<string, string | undefined>,
): Promise<{ fileName: string; zip: Buffer }> {
  const read = await readManifest(root, slug, designKey, env);
  if (!read.manifest) throw new Error(read.error);
  const base = designRoot(root, designKey, env);
  const dir = designDir(root, slug, designKey, env);
  const files: string[] = [];
  await walk(dir, files);
  for (const artboard of read.manifest.artboards) {
    if (artboardKind(artboard) === "image") continue;
    try {
      const file = await resolveInside(dir, dir, artboard.file);
      const { files: used } = await inlineHtml(await readFile(file, "utf8"), file, base);
      files.push(...used);
    } catch {
      // A missing or unreadable page exports as it is.
    }
  }
  const names = new Set<string>();
  const entries: ZipEntry[] = [];
  let total = 0;
  for (const file of files) {
    const relative = path.relative(base, file);
    if (relative.startsWith("..") || path.isAbsolute(relative) || relative.endsWith(".tmp")) continue;
    const name = relative.split(path.sep).join("/");
    if (names.has(name)) continue;
    let info;
    try {
      info = await stat(file);
    } catch {
      continue;
    }
    if (!info.isFile()) continue;
    names.add(name);
    total += info.size;
    if (total > MAX_EXPORT_BYTES) throw new Error(`${slug} is over ${MAX_EXPORT_BYTES / 1024 / 1024} MB, too big to export here. Zip ${dir} instead.`);
    entries.push({ name, data: await readFile(file), mtime: info.mtimeMs });
  }
  entries.sort((a, b) => (a.name === `${slug}/${MANIFEST_FILE}` ? -1 : b.name === `${slug}/${MANIFEST_FILE}` ? 1 : a.name.localeCompare(b.name)));
  return { fileName: `${slug}.zip`, zip: writeZip(entries) };
}

/** An import that unpacks to more than this is refused. */
export const MAX_IMPORT_BYTES = 50 * 1024 * 1024;

export interface ImportResult {
  slug: string;
  title: string;
  /** Shared files (outside the design's folder) the workspace already had with other contents, left as they were. */
  kept: string[];
}

/** A zip entry name as path segments, or null when it could leave the folder it unpacks into. */
function safeSegments(name: string): string[] | null {
  if (name.includes("\\") || name.startsWith("/") || /^[a-z]:/i.test(name)) return null;
  const segments = name.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === ".." || segment.includes("\0"))) return null;
  return segments;
}

/** Folders under design/ that are not designs and that an import must not write into. */
const RESERVED = new Set([TRASH_DIR, CANVAS_FILE, README_FILE]);

/**
 * Unpacks a design exported by `exportDesign` (or a zip of a design folder) into this workspace's
 * design/. A taken name gets a -2, -3… suffix. Shared files the workspace lacks are added; ones it
 * has with other contents are kept and reported.
 */
export async function importDesign(
  root: string,
  zip: Buffer,
  designKey?: string,
  env?: Record<string, string | undefined>,
): Promise<ImportResult> {
  const entries = readZip(zip, { maxEntries: MAX_VERSIONED_FILES, maxBytes: MAX_IMPORT_BYTES })
    .filter((entry) => !entry.name.startsWith("__MACOSX/") && !entry.name.endsWith("/.DS_Store") && entry.name !== ".DS_Store");
  const parsed = entries.map((entry) => ({ entry, segments: safeSegments(entry.name) }));
  const unsafe = parsed.find((item) => item.segments === null);
  if (unsafe) throw new Error(`The zip has a file outside its own folder: ${unsafe.entry.name}`);
  // The design is the folder with the shallowest design.json; anything above it is a wrapper.
  const manifests = parsed.filter((item) => item.segments!.at(-1) === MANIFEST_FILE && item.segments!.length >= 2);
  if (manifests.length === 0) throw new Error("The zip has no design: no folder with a design.json");
  const depth = Math.min(...manifests.map((item) => item.segments!.length));
  const top = manifests.filter((item) => item.segments!.length === depth);
  if (top.length > 1) throw new Error("The zip has more than one design; import them one at a time");
  const prefix = top[0]!.segments!.slice(0, -2);
  const from = top[0]!.segments!.at(-2)!;
  const manifest = manifestSchema.safeParse(JSON.parse(top[0]!.entry.data.toString("utf8")));
  if (!manifest.success) throw new Error(`${from}/${MANIFEST_FILE}: ${formatZodError(manifest.error)}`);

  const own: { rel: string[]; data: Buffer }[] = [];
  const shared: { rel: string[]; data: Buffer }[] = [];
  for (const { entry, segments } of parsed) {
    const rel = segments!;
    if (rel.length <= prefix.length || prefix.some((segment, i) => rel[i] !== segment)) continue;
    const inner = rel.slice(prefix.length);
    if (inner[0] === from) own.push({ rel: inner.slice(1), data: entry.data });
    else if (inner.length >= 2 && !RESERVED.has(inner[0]!) && !inner[0]!.startsWith(".")) {
      if (inner.includes(MANIFEST_FILE)) {
        throw new Error(`Shared zip entry cannot write ${MANIFEST_FILE}: ${inner.join("/")}`);
      }
      shared.push({ rel: inner, data: entry.data });
    }
  }

  if (!designKey) await initCanvas(root);
  const base = designRoot(root, designKey, env);
  const realBase = await realpath(base);
  return serialize(path.join(base, "#import"), () => withPathLock(externalLockFile(base, "import", env), async () => {
    const stem = (slugSchema.safeParse(from).success ? from : slugify(manifest.data.title)).slice(0, 56);
    let slug = stem;
    for (let n = 2; await exists(designDir(root, slug, designKey, env)); n++) slug = `${stem}-${n}`;

    // Shared files first: one that would land outside design/ or inside a sibling design stops the import.
    const kept: string[] = [];
    for (const file of shared) {
      const name = file.rel.join("/");
      const siblingRoot = path.join(base, file.rel[0]!);
      if (await exists(path.join(siblingRoot, MANIFEST_FILE))) {
        throw new Error(`${name} cannot write into sibling design ${file.rel[0]!}`);
      }
      const target = path.join(base, ...file.rel);
      let info;
      try {
        info = await lstat(target);
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
      if (info) {
        // A link or anything else already there is left alone.
        if (!info.isFile() || !(await readFile(target)).equals(file.data)) kept.push(name);
        continue;
      }
      // A folder on the way may be a link; only write where it really is inside design/.
      let probe = path.dirname(target);
      while (!(await exists(probe))) probe = path.dirname(probe);
      const inside = path.relative(realBase, await realpath(probe));
      if (inside === ".." || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside)) {
        throw new Error(`${name} would land outside design/`);
      }
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, file.data, { flag: "wx" });
    }
    // Unpacked beside the designs, then moved into place, so the canvas never lists half a design.
    const staging = path.join(base, `.import-${randomBytes(4).toString("hex")}`);
    try {
      for (const file of own) {
        const target = path.join(staging, ...file.rel);
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, file.data);
      }
      await rename(staging, designDir(root, slug, designKey, env));
    } catch (error) {
      await rm(staging, { recursive: true, force: true });
      throw error;
    }

    return { slug, title: manifest.data.title, kept };
  }));
}

function slugify(title: string): string {
  const slug = title.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return slug || "design";
}

export async function listVersion(root: string, designKey?: string, env?: Record<string, string | undefined>): Promise<string> {
  const slugs = await listSlugs(root, designKey, env);
  const limit = pLimit(12);
  const keys = await Promise.all(
    slugs.map((slug) => limit(() => statKey(path.join(designDir(root, slug, designKey, env), MANIFEST_FILE)))),
  );
  keys.push(await statKey(path.join(designRoot(root, designKey, env), CANVAS_FILE)));
  return hash(keys);
}

/** Changes when any file of any design in these workspaces changes, or one starts using the canvas. */
export async function workspacesVersion(roots: readonly string[], designKey?: string, env?: Record<string, string | undefined>): Promise<string> {
  const rootLimit = pLimit(8);
  const designLimit = pLimit(12);
  const keys = await Promise.all(
    roots.map((root) => rootLimit(async () => {
      const slugs = await listSlugs(root, designKey, env);
      const designs = await Promise.all(
        slugs.map((slug) => designLimit(async () => `${slug}:${await designVersion(root, slug, designKey, env)}`)),
      );
      designs.sort();
      return `${root}\n${await listVersion(root, designKey, env)}\n${designs.join("\n")}`;
    })),
  );
  keys.sort();
  return hash(keys);
}

export async function summarize(root: string, slug: string, designKey?: string, env?: Record<string, string | undefined>): Promise<DesignSummary> {
  const [read, comments] = await Promise.all([
    readManifest(root, slug, designKey, env),
    readComments(root, slug, designKey, env).catch(() => EMPTY_COMMENTS),
  ]);
  const openComments = comments.comments.filter(isOpen).length;
  if (!read.manifest) return { slug, title: slug, kind: null, artboards: 0, openComments, error: read.error };
  return {
    slug,
    title: read.manifest.title,
    kind: read.manifest.kind,
    artboards: read.manifest.artboards.length,
    openComments,
    error: null,
  };
}

export function viewDesign(root: string, slug: string, designKey?: string, env?: Record<string, string | undefined>): Promise<DesignView> {
  return viewDesignFromDir(designDir(root, slug, designKey, env), slug, designRoot(root, designKey, env));
}

export function captureRevisionSnapshot(
  root: string,
  slug: string,
  input: CaptureRevisionInput = {},
  designKey?: string,
  env?: Record<string, string | undefined>,
): Promise<DesignRevisionSnapshot | null> {
  return captureDesignRevisionSnapshot(designDir(root, slug, designKey, env), input);
}

/** Renders one design directly from a folder (live working dir or `baselines/<version>/`). */
export async function viewDesignFromDir(dir: string, slug: string, directory: string): Promise<DesignView> {
  const [read, version, workflow, reports, revisions] = await Promise.all([
    readManifestFromDir(dir, slug),
    designVersionFromDir(dir),
    readWorkflowFromDir(dir).catch(() => defaultWorkflow()),
    readReportsFromDir(dir).catch(() => ({ version: 1 as const, reports: [] })),
    listRevisionSnapshots(dir).catch(() => []),
  ]);
  let comments: Comment[] = [];
  let commentsError: string | null = null;
  try {
    comments = (await readCommentsFromDir(dir, slug)).comments;
  } catch (error) {
    commentsError = describe(error);
  }
  const stages = normalizeStages(read.manifest);
  if (!read.manifest) {
    return {
      slug, directory, manifest: null, error: read.error, commentsError,
      artboards: [], comments, tweakValues: {}, version, stages, workflow, reports: reports.reports, devAgents: [], revisions,
    };
  }
  const artboardLimit = pLimit(8);
  const artboards = await Promise.all(
    read.manifest.artboards.map((artboard) => artboardLimit(() => renderArtboardFromDir(dir, artboard))),
  );
  const tweakValues = prune(
    read.manifest.tweaks ?? [],
    await readTweakValuesFromDir(dir, slug).catch(() => ({})),
  );
  return {
    slug, directory, manifest: read.manifest, error: null, commentsError,
    artboards, comments, tweakValues, version, stages, workflow, reports: reports.reports, devAgents: [], revisions,
  };
}

function contentHash(text: string): string {
  return createHash("sha1").update(text).digest("hex").slice(0, 16);
}

function imageMimeFromBytes(bytes: Buffer): string {
  if (bytes.length >= 8 && bytes.readUInt32BE(0) === 0x89504e47) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  return "image/webp";
}

/** One artboard as the canvas shows it: the inlined page, or the image file as a data URI. */
async function renderArtboard(
  root: string,
  slug: string,
  artboard: Artboard,
  designKey?: string,
  env?: Record<string, string | undefined>,
): Promise<ArtboardView> {
  return renderArtboardFromDir(designDir(root, slug, designKey, env), artboard);
}

async function renderArtboardFromDir(dir: string, artboard: Artboard): Promise<ArtboardView> {
  if (artboardKind(artboard) === "image") {
    try {
      const file = await resolveInside(dir, dir, artboard.file);
      const bytes = await readFile(file);
      const info = await stat(file);
      return {
        ...artboard,
        html: null,
        image: `data:${imageMimeFromBytes(bytes)};base64,${bytes.toString("base64")}`,
        error: null,
        // The file's own age and size, so a replaced reference reloads the canvas.
        version: hash([`${file}:${info.size}:${info.mtimeMs}`]),
        source: createHash("sha1").update(bytes).digest("hex").slice(0, 16),
      };
    } catch (error) {
      const message = isMissing(error) ? `${artboard.file} is missing` : describe(error);
      return { ...artboard, html: null, image: null, error: message, version: "missing", source: "missing" };
    }
  }
  try {
    const file = await resolveInside(dir, dir, artboard.file);
    const source = await readFile(file, "utf8");
    const { html, files } = await inlineHtml(source, file, dir);
    const statLimit = pLimit(16);
    const keys = await Promise.all([file, ...files].map((target) => statLimit(() => statKey(target))));
    return { ...artboard, html, image: null, error: null, version: hash(keys), source: contentHash(source) };
  } catch (error) {
    const message = isMissing(error) ? `${artboard.file} is missing` : describe(error);
    return { ...artboard, html: null, image: null, error: message, version: "missing", source: "missing" };
  }
}

/** Thrown when the page changed on disk since the canvas read it, e.g. because the agent edited it. */
export class ConflictError extends Error {}

/**
 * Rewrites one artboard's page, after earlier writes to it. The write is refused when the page no
 * longer matches what the canvas showed (`expected` is its `source` hash).
 */
function patchPage(
  root: string,
  slug: string,
  artboardId: string,
  expected: string,
  patch: (text: string, artboard: Artboard) => string,
  designKey?: string,
  env?: Record<string, string | undefined>,
): Promise<{ source: string; version: string }> {
  const dir = designDir(root, slug, designKey, env);
  return serialize(path.join(dir, `#artboard:${artboardId}`), () =>
    withPathLock(externalLockFile(dir, `artboard-${artboardId}`, env), async () => {
      const read = await readManifest(root, slug, designKey, env);
      if (!read.manifest) throw new Error(read.error);
      const artboard = read.manifest.artboards.find((candidate) => candidate.id === artboardId);
      if (!artboard) throw new Error(`No artboard ${artboardId}`);
      if (artboardKind(artboard) !== "html") throw new Error(`${artboard.file} is an image, not an editable page`);
      const file = await resolveInside(dir, dir, artboard.file);
      const text = await readFile(file, "utf8");
      if (contentHash(text) !== expected) throw new ConflictError(`${artboard.file} changed on disk`);
      await writeFileAtomic(file, patch(text, artboard));
      const view = await renderArtboard(root, slug, artboard, designKey, env);
      return { source: view.source, version: view.version };
    }),
  ).then(async (result) => {
    await enterRevisingIfApproved(root, slug, designKey, env);
    return result;
  });
}

/** Writes a moved element's position into the inline style of the element with this data-dc-id. */
export function moveElement(
  root: string,
  slug: string,
  artboardId: string,
  dcId: string,
  style: MoveStyle,
  expected: string,
  designKey?: string,
  env?: Record<string, string | undefined>,
): Promise<{ source: string; version: string }> {
  return patchPage(root, slug, artboardId, expected, (text, artboard) => {
    const tags = findByDcId(text, dcId);
    if (tags.length === 0) throw new Error(`No element with data-dc-id="${dcId}" in ${artboard.file}`);
    if (tags.length > 1) throw new Error(`${tags.length} elements share data-dc-id="${dcId}" in ${artboard.file}`);
    const properties = Object.fromEntries(Object.entries(style).filter((entry): entry is [string, string] => entry[1] !== undefined));
    return setInlineStyle(text, tags[0]!, properties);
  }, designKey, env);
}

/** Replaces one text node's text in the page, if the source still has `before` there. */
export function editText(
  root: string,
  slug: string,
  artboardId: string,
  target: TextTarget,
  before: string,
  after: string,
  expected: string,
  designKey?: string,
  env?: Record<string, string | undefined>,
): Promise<{ source: string; version: string }> {
  return patchPage(root, slug, artboardId, expected, (text) => replaceText(text, target, before, after), designKey, env);
}

/** Pins an artboard where it was dragged, or with null returns it to the automatic layout. */
export function moveArtboard(
  root: string,
  slug: string,
  artboardId: string,
  position: { x: number; y: number } | null,
  designKey?: string,
  env?: Record<string, string | undefined>,
): Promise<void> {
  const dir = designDir(root, slug, designKey, env);
  return serialize(path.join(dir, MANIFEST_FILE), () => withPathLock(externalLockFile(dir, "manifest", env), async () => {
    const read = await readManifest(root, slug, designKey, env);
    if (!read.manifest) throw new Error(read.error);
    if (!read.manifest.artboards.some((artboard) => artboard.id === artboardId)) throw new Error(`No artboard ${artboardId}`);
    const artboards = read.manifest.artboards.map((artboard) => {
      if (artboard.id !== artboardId) return artboard;
      const { x: _x, y: _y, ...rest } = artboard;
      return position ? { ...rest, x: Math.round(position.x), y: Math.round(position.y) } : rest;
    });
    await writeManifest(root, slug, { ...read.manifest, artboards }, designKey, env);
  }));
}

// ---- Tweaks ------------------------------------------------------------------------------

async function readTweakValuesFromDir(dir: string, slug: string): Promise<TweakValues> {
  let text: string;
  try {
    text = await readFile(path.join(dir, TWEAKS_FILE), "utf8");
  } catch (error) {
    if (isMissing(error)) return {};
    throw error;
  }
  const parsed = tweaksFileSchema.safeParse(JSON.parse(text));
  if (!parsed.success) throw new Error(`${slug}/${TWEAKS_FILE}: ${formatZodError(parsed.error)}`);
  return parsed.data.values;
}

export async function readTweakValues(root: string, slug: string, designKey?: string, env?: Record<string, string | undefined>): Promise<TweakValues> {
  return readTweakValuesFromDir(designDir(root, slug, designKey, env), slug);
}

async function writeTweakFiles(
  root: string,
  slug: string,
  tweaks: readonly Tweak[],
  values: TweakValues,
  designKey?: string,
  env?: Record<string, string | undefined>,
): Promise<void> {
  const dir = designDir(root, slug, designKey, env);
  const pruned = prune(tweaks, values);
  await writeFileAtomic(path.join(dir, TWEAKS_FILE), `${JSON.stringify(tweaksFileSchema.parse({ version: 1, values: pruned }), null, 2)}\n`);
  await writeFileAtomic(path.join(dir, TWEAKS_CSS), renderTweaksCss(tweaks, pruned));
}

/**
 * Saves the tweak values and regenerates tweaks.css. Returns each artboard's new version, since a
 * page that links tweaks.css changes with it.
 */
export function saveTweaks(
  root: string,
  slug: string,
  values: TweakValues,
  designKey?: string,
  env?: Record<string, string | undefined>,
): Promise<{ values: TweakValues; versions: Record<string, string> }> {
  const dir = designDir(root, slug, designKey, env);
  return serialize(path.join(dir, MANIFEST_FILE), () => withPathLock(externalLockFile(dir, "manifest", env), async () => {
    const read = await readManifest(root, slug, designKey, env);
    if (!read.manifest) throw new Error(read.error);
    const manifest = read.manifest;
    const saved = prune(manifest.tweaks ?? [], values);
    await writeTweakFiles(root, slug, manifest.tweaks ?? [], saved, designKey, env);
    const artboardLimit = pLimit(8);
    const views = await Promise.all(
      manifest.artboards.map((artboard) => artboardLimit(() => renderArtboard(root, slug, artboard, designKey, env))),
    );
    return { values: saved, versions: Object.fromEntries(views.map((view) => [view.id, view.version])) };
  })).then(async (result) => {
    await enterRevisingIfApproved(root, slug, designKey, env);
    return result;
  });
}

/** Declares a design's tweaks, keeping the values that still fit. Returns the variables no page uses. */
export function setTweaks(
  root: string,
  slug: string,
  tweaks: Tweak[],
  designKey?: string,
  env?: Record<string, string | undefined>,
): Promise<{ unused: string[] }> {
  const dir = designDir(root, slug, designKey, env);
  return serialize(path.join(dir, MANIFEST_FILE), () => withPathLock(externalLockFile(dir, "manifest", env), async () => {
    const read = await readManifest(root, slug, designKey, env);
    if (!read.manifest) throw new Error(read.error);
    const { tweaks: _old, ...rest } = read.manifest;
    const manifest: Manifest = tweaks.length ? { ...rest, tweaks } : rest;
    await writeManifest(root, slug, manifest, designKey, env);
    await writeTweakFiles(
      root,
      slug,
      tweaks,
      await readTweakValues(root, slug, designKey, env).catch(() => ({})),
      designKey,
      env,
    );
    return { unused: await unusedVariables(root, slug, manifest, designKey, env) };
  }));
}

/** Tweak variables that no artboard page (or a stylesheet it pulls in) refers to. */
export async function unusedVariables(
  root: string,
  slug: string,
  manifest: Manifest,
  designKey?: string,
  env?: Record<string, string | undefined>,
): Promise<string[]> {
  if (!manifest.tweaks?.length) return [];
  const artboardLimit = pLimit(8);
  const views = await Promise.all(
    manifest.artboards.map((artboard) => artboardLimit(() => renderArtboard(root, slug, artboard, designKey, env))),
  );
  return manifest.tweaks.map((tweak) => tweak.var).filter((name) => !views.some((view) => htmlUsesCssVariable(view.html ?? "", name)));
}

// ---- Deleting ----------------------------------------------------------------------------

async function exists(file: string): Promise<boolean> {
  try {
    await lstat(file);
    return true;
  } catch {
    return false;
  }
}

/** Changes the title the canvas and the agents see; the folder keeps its name. */
export function renameDesign(
  root: string,
  slug: string,
  title: string,
  designKey?: string,
  env?: Record<string, string | undefined>,
): Promise<{ title: string }> {
  const dir = designDir(root, slug, designKey, env);
  return serialize(path.join(dir, MANIFEST_FILE), () => withPathLock(externalLockFile(dir, "manifest", env), async () => {
    const read = await readManifest(root, slug, designKey, env);
    if (!read.manifest) throw new Error(read.error);
    await writeManifest(root, slug, { ...read.manifest, title }, designKey, env);
    return { title };
  }));
}
