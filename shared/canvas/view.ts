import type {
  Artboard,
  ArtboardChangeKind,
  Comment,
  DesignDecision,
  DesignRevisionSnapshot,
  DesignWorkflowFile,
  Manifest,
  RevisionChangeItem,
  Stage,
  WorkflowTransitionAudit,
} from "./design";
import { revisionIdSchema } from "./design";
import type { ArtboardView, DevAgent } from "./rpc";

/** The overview page's content, accepting the legacy summary/goals/nonGoals aliases and description fallback. */
export function overviewContentOf(manifest: Pick<Manifest, "description" | "overview"> | null | undefined): {
  goal: string;
  audience: string;
  inScope: string[];
  outOfScope: string[];
} {
  const overview = manifest?.overview;
  return {
    goal: overview?.goal || overview?.summary || manifest?.description || "",
    audience: overview?.audience ?? "",
    inScope: overview?.inScope ?? overview?.goals ?? [],
    outOfScope: overview?.outOfScope ?? overview?.nonGoals ?? [],
  };
}

/** Closed, then the implementation image over the page at 50%, 30% and 70%. */
export const COMPARE_OPACITIES = [0, 0.5, 0.3, 0.7] as const;

export interface StageGroup {
  stage: Stage;
  artboards: ArtboardView[];
}

/** The chapter an artboard belongs to: stageId first, then its group matched by title or id. */
export function stageIdOf(artboard: Pick<Artboard, "stageId" | "group">, stages: Stage[]): string | null {
  if (artboard.stageId && stages.some((stage) => stage.id === artboard.stageId)) return artboard.stageId;
  if (artboard.group) {
    const exact = stages.find((stage) => stage.id === artboard.group || stage.title === artboard.group);
    if (exact) return exact.id;
    const loose = stages.find((stage) => stage.title.includes(artboard.group!) || artboard.group!.includes(stage.title));
    if (loose) return loose.id;
  }
  return stages.length === 1 ? (stages[0]?.id ?? null) : null;
}

/** Chapters in order, each with its artboards, plus any artboard that matches no chapter. */
export function groupArtboardsByStage(
  stages: Stage[],
  artboards: ArtboardView[],
): { groups: StageGroup[]; other: ArtboardView[] } {
  const buckets = new Map<string, ArtboardView[]>(stages.map((stage) => [stage.id, []]));
  const other: ArtboardView[] = [];
  for (const artboard of artboards) {
    const id = stageIdOf(artboard, stages);
    if (id && buckets.has(id)) buckets.get(id)!.push(artboard);
    else other.push(artboard);
  }
  return { groups: stages.map((stage) => ({ stage, artboards: buckets.get(stage.id) ?? [] })), other };
}

export function pendingChangeOf(artboardId: string, changes: readonly RevisionChangeItem[]): RevisionChangeItem | undefined {
  return changes.find((change) => change.artboardId === artboardId);
}

export function openDecisionsOf(workflow: DesignWorkflowFile): DesignDecision[] {
  return workflow.decisions.filter((decision) => decision.status === "open");
}

export function blockingOpenDecisions(workflow: DesignWorkflowFile): DesignDecision[] {
  return workflow.decisions.filter((decision) => decision.status === "open" && decision.blocking);
}

/** A confirmed baseline that at least one active implementation page has not received yet. */
export function needsDevSyncOf(workflow: DesignWorkflowFile, devAgents: readonly DevAgent[]): boolean {
  if ((workflow.state !== "approved" && workflow.state !== "implementing") || !workflow.activeBaseline) return false;
  return devAgents.some((agent) => agent.syncedVersion !== workflow.activeBaseline);
}

/** Latest automatic transition that led to the current state, when undoable by the user. */
export function latestReconcilerTransition(workflow: DesignWorkflowFile): WorkflowTransitionAudit | null {
  if (workflow.lastActor !== "reconciler") return null;
  const history = workflow.stateHistory;
  if (!history?.length) return null;
  for (let i = history.length - 1; i >= 0; i--) {
    const entry = history[i]!;
    if (entry.actor === "reconciler" && entry.to === workflow.state) return entry;
  }
  return null;
}

/** A freshly created design whose only page is the empty starter placeholder, not a real screen yet. */
export function isStarterPlaceholderDesign(view: { artboards: readonly Pick<ArtboardView, "id" | "html">[] } | null | undefined): boolean {
  if (!view || view.artboards.length !== 1) return false;
  const board = view.artboards[0]!;
  const html = typeof board.html === "string" ? board.html : "";
  if (board.id === "starter" && html.includes('data-dc-starter="true"')) return true;
  return html.includes("Ask the agent to draft the first screen");
}

/** The instruction sent to the linked agent so it drafts real artboards for a blank starter design. */
export function starterDraftPrompt(title: string, slug: string): string {
  return `请为设计稿「${title}」（slug: ${slug}）出稿：当前只有空白占位画板，请按阶段拆分成较小的画板逐个绘制真实设计稿（每个画板对应一个清晰章节），完成后调用 design_transition(action="submit_review")（兼容旧名 design_submit_review）提交评审。`; // i18n-ignore
}

export function changeMarkKey(kind: ArtboardChangeKind): string {
  return kind === "added" ? "markAdded" : kind === "deprecated" ? "markDeprecated" : "markModified";
}

export function changeKindKey(kind: ArtboardChangeKind): string {
  return kind === "added" ? "changeAdded" : kind === "deprecated" ? "changeDeprecated" : "changeModified";
}

export function isRevisionSnapshotId(value: string | null | undefined): boolean {
  return typeof value === "string" && revisionIdSchema.safeParse(value).success;
}

export interface RevisionRound {
  id: string;
  /** 1-based chronological round index (1 = oldest). */
  round: number;
  /** Timestamp (ms) representing when this round completed. */
  at: number;
  /** Backing auto-captured snapshot if present on disk. */
  snapshot: DesignRevisionSnapshot | null;
  /** Resolved comments settled in this round, sorted by comment number ascending. */
  comments: Comment[];
}

const REVISION_ROUND_WINDOW_MS = 3 * 60 * 1000;

/**
 * Unifies resolved comments (including historical rounds recorded before auto-snapshots existed)
 * and auto-captured per-round snapshots into one reverse-chronological revision timeline.
 */
export function groupRevisionRounds(
  comments: readonly Comment[],
  revisions: readonly DesignRevisionSnapshot[] = [],
): RevisionRound[] {
  const sortedRevisions = [...revisions].sort(
    (a, b) => (Date.parse(a.createdAt) || 0) - (Date.parse(b.createdAt) || 0) || a.id.localeCompare(b.id),
  );
  // Map each comment number to the latest snapshot that recorded it.
  const ownerSnapshot = new Map<number, DesignRevisionSnapshot>();
  for (const snapshot of sortedRevisions) {
    for (const num of snapshot.commentNumbers) ownerSnapshot.set(num, snapshot);
  }

  const resolved = comments
    .filter((comment) => comment.status === "resolved")
    .sort((a, b) => (a.resolvedAt ?? a.createdAt) - (b.resolvedAt ?? b.createdAt) || a.number - b.number);

  interface Bucket {
    at: number;
    snapshot: DesignRevisionSnapshot | null;
    comments: Comment[];
  }
  const buckets: Bucket[] = [];
  const usedSnapshotIds = new Set<string>();

  for (const comment of resolved) {
    const commentAt = comment.resolvedAt ?? comment.createdAt;
    const snap = ownerSnapshot.get(comment.number) ?? null;
    const last = buckets.at(-1);
    const sameSnapshot = snap !== null && last?.snapshot?.id === snap.id;
    const sameWindow = snap === null && last !== undefined && last.snapshot === null
      && Math.abs(commentAt - last.at) <= REVISION_ROUND_WINDOW_MS;
    if (sameSnapshot || sameWindow) {
      last!.comments.push(comment);
      if (commentAt > last!.at) last!.at = commentAt;
    } else {
      if (snap) usedSnapshotIds.add(snap.id);
      const snapAt = snap ? Date.parse(snap.createdAt) || commentAt : commentAt;
      buckets.push({
        at: Math.max(commentAt, snapAt),
        snapshot: snap,
        comments: [comment],
      });
    }
  }

  // Standalone snapshots without matched resolved comments (e.g. initial draft submitted for review).
  for (const snapshot of sortedRevisions) {
    if (usedSnapshotIds.has(snapshot.id)) continue;
    buckets.push({
      at: Date.parse(snapshot.createdAt) || 0,
      snapshot,
      comments: [],
    });
  }

  buckets.sort((a, b) => a.at - b.at || (a.snapshot?.id ?? "").localeCompare(b.snapshot?.id ?? ""));
  const numbered: RevisionRound[] = buckets.map((bucket, idx) => ({
    id: bucket.snapshot?.id ?? `round-${idx + 1}-${bucket.at}`,
    round: idx + 1,
    at: bucket.at,
    snapshot: bucket.snapshot,
    comments: [...bucket.comments].sort((a, b) => a.number - b.number),
  }));
  return numbered.reverse();
}
