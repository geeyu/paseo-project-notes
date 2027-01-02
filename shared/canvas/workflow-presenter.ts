import type {
  ArtboardChangeKind,
  AttachedReportMeta,
  Comment,
  CoreDesignLifecycleState,
  DesignBaseline,
  DesignDecision,
  DesignDelivery,
  DesignLifecycleState,
  DesignRevisionSnapshot,
  DesignVersionNode,
  DesignWorkflowFile,
  RevisionChangeItem,
  WorkflowTransitionAudit,
} from "./design";
import type { ArtboardView, DevAgent } from "./rpc";

/** Pure zero-Zod core-state mapping (keeps SHARE_RUNTIME_SOURCE free of Zod runtime). */
function normalizeCoreDesignState(state: DesignLifecycleState | string | null | undefined): CoreDesignLifecycleState {
  if (state === "in_review") return "in_review";
  if (state === "approved" || state === "implementing" || state === "delivered") return "approved";
  return "drafting";
}

const REVISION_ID_PATTERN = /^r-[a-z0-9-]{4,30}$/;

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

export function openDecisionsOf(workflow: DesignWorkflowFile): DesignDecision[] {
  return workflow.decisions.filter((decision) => decision.status === "open");
}

export function blockingOpenDecisions(workflow: DesignWorkflowFile): DesignDecision[] {
  return workflow.decisions.filter((decision) => decision.status === "open" && decision.blocking);
}

/** True when a design is actively editing a new revision draft on top of a locked baseline. */
export function isRevisionDraft(
  workflow: Pick<DesignWorkflowFile, "state" | "activeBaseline"> | null | undefined,
): boolean {
  return Boolean(workflow && normalizeCoreDesignState(workflow.state) === "drafting" && workflow.activeBaseline);
}

/** A confirmed baseline that at least one active implementation page has not received yet. */
export function needsDevSyncOf(workflow: DesignWorkflowFile, devAgents: readonly DevAgent[]): boolean {
  if (normalizeCoreDesignState(workflow.state) !== "approved" || !workflow.activeBaseline) return false;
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

export function isRevisionSnapshotId(value: string | null | undefined): boolean {
  return typeof value === "string" && REVISION_ID_PATTERN.test(value);
}

export type WorkflowPresenterTranslate = (key: string, values?: Record<string, string | number>) => string;
export type WorkflowDesktopStatusTone = "neutral" | "warning" | "success" | "accent";
export type WorkflowShareStatusTone = "success" | "warning" | "info" | "neutral";
export type WorkflowBannerTone = "neutral" | "warning" | "accent" | "success";
export type WorkflowConfirmKind = "approve" | "sync" | "discard";

export type WorkflowPrimaryActionKind =
  | "share"
  | "add-artboard"
  | "ask-agent-draft"
  | "confirm-design"
  | "confirm-revision"
  | "start-implementation"
  | "sync-dev"
  | "open-dev";

export interface WorkflowStatusPresentation {
  state: CoreDesignLifecycleState | "archived";
  version: string | null;
  label: string;
  desktopTone: WorkflowDesktopStatusTone;
  shareTone: WorkflowShareStatusTone;
  shareStatusKey: "approved" | "pending" | "draft";
  showVersionInShare: boolean;
  isReviewing: boolean;
}

export interface PrimaryWorkflowActionInput {
  isReadOnly: boolean;
  hasManifest: boolean;
  workflow: Pick<DesignWorkflowFile, "state" | "activeBaseline" | "workingVersion"> | null | undefined;
  starter: boolean;
  devAgents: readonly DevAgent[];
  needsSync?: boolean;
  busy?: boolean;
  /** Whether an agent session is attached to this design (defaults to `true` for backwards compatibility). */
  hasAgent?: boolean;
  /** Whether this design is linked to a task that can orchestrate implementation (defaults to `true` for backwards compatibility). */
  hasLinkedTask?: boolean;
}

export interface PrimaryWorkflowActionDescriptor {
  key: WorkflowPrimaryActionKind;
  labelKey: string;
  confirmKind: "approve" | "sync" | null;
  disabled: boolean;
}

export interface OverviewBannerPresentation {
  kind: "archived" | "unsynced" | "in_review" | "approved";
  title: string;
  text: string;
  tone: WorkflowBannerTone;
  autoAudit: WorkflowTransitionAudit | null;
  pendingChanges: readonly RevisionChangeItem[];
  deliverySummary: string;
}

export interface BlockingDecisionSummary {
  openDecisions: DesignDecision[];
  openCount: number;
  blockingDecisions: DesignDecision[];
  blockingCount: number;
  hasBlocking: boolean;
  sortedDecisions: DesignDecision[];
}

export interface ConfirmPresentation {
  title: string;
  primaryLabel: string;
  isDestructive: boolean;
  showGoResolveDecisions: boolean;
  acceptRecommendedOnConfirm: boolean;
}

export interface WorkflowMenuFlags {
  showConfirmDesignInMenu: boolean;
  showDiscardRevision: boolean;
}

export interface DecisionStatusPresentation {
  settled: boolean;
  statusLabel: string;
  isBlockingOpen: boolean;
  evidenceText: string | undefined;
  recommendedOptionId: string | null;
}

export type InitialLandingRoute =
  | { kind: "artboard"; id: string }
  | { kind: "report"; id: string }
  | { kind: "overview" }
  | { kind: "board" };

export interface ShareStatusPresentation {
  statusKey: "approved" | "pending" | "draft";
  tone: WorkflowShareStatusTone;
  label: string;
}

const SHARE_STATUS_META: Record<
  CoreDesignLifecycleState,
  { key: ShareStatusPresentation["statusKey"]; tone: WorkflowShareStatusTone; showVersion: boolean }
> = {
  approved: { key: "approved", tone: "success", showVersion: true },
  in_review: { key: "pending", tone: "warning", showVersion: false },
  drafting: { key: "draft", tone: "neutral", showVersion: false },
};

/** Derives canonical 3-state workflow badge label & semantic tones across Desktop, Mobile, and Share. */
export function deriveWorkflowStatus(
  workflow: Pick<DesignWorkflowFile, "state" | "activeBaseline" | "workingVersion"> | null | undefined,
  isReadOnly: boolean,
  t: WorkflowPresenterTranslate,
): WorkflowStatusPresentation | null {
  const activeBaseline = workflow?.activeBaseline ?? null;
  const coreState = normalizeCoreDesignState(workflow?.state);
  const shareMeta = SHARE_STATUS_META[coreState];
  if (isReadOnly) {
    return {
      state: "archived",
      version: activeBaseline,
      label: activeBaseline ? `${t("statusArchived")} · ${activeBaseline}` : t("statusArchived"),
      desktopTone: "neutral",
      shareTone: shareMeta.tone,
      shareStatusKey: shareMeta.key,
      showVersionInShare: shareMeta.showVersion,
      isReviewing: false,
    };
  }
  if (!workflow) return null;
  const version = activeBaseline ?? workflow.workingVersion;
  const label =
    coreState === "drafting"
      ? t("statusDraft")
      : coreState === "in_review"
        ? t("statusInReview")
        : t("statusApproved", { version });
  return {
    state: coreState,
    version,
    label,
    desktopTone: coreState === "in_review" ? "warning" : coreState === "approved" ? "success" : "accent",
    shareTone: shareMeta.tone,
    shareStatusKey: shareMeta.key,
    showVersionInShare: shareMeta.showVersion,
    isReviewing: coreState === "in_review",
  };
}

/** Convenience status pill string shared across desktop and mobile headers. */
export function formatWorkflowStatusLabel(
  workflow: Pick<DesignWorkflowFile, "state" | "activeBaseline" | "workingVersion"> | null | undefined,
  isReadOnly: boolean,
  t: WorkflowPresenterTranslate,
): string | null {
  return deriveWorkflowStatus(workflow, isReadOnly, t)?.label ?? null;
}

/** Derives offline Share page status badge label + tone from raw state/version and dictionary (3-state converged). */
export function deriveShareStatus(
  state: string | null | undefined,
  version: string | null | undefined,
  dict: Readonly<Record<string, string>>,
  fallbackLabel = "",
): ShareStatusPresentation {
  const coreState = normalizeCoreDesignState(state);
  const meta = SHARE_STATUS_META[coreState];
  const base = dict[meta.key] ?? fallbackLabel;
  const ver = version?.trim() ?? "";
  const label = meta.showVersion && ver ? `${base} ${ver}` : base;
  return { statusKey: meta.key, tone: meta.tone, label };
}

/** Derives the single primary workflow CTA descriptor used identically by Desktop topbar and Mobile bottom bar. */
export function derivePrimaryWorkflowAction(input: PrimaryWorkflowActionInput): PrimaryWorkflowActionDescriptor {
  const {
    isReadOnly,
    hasManifest,
    workflow,
    starter,
    devAgents,
    busy = false,
    hasAgent = true,
    hasLinkedTask = true,
  } = input;
  const mk = (
    key: WorkflowPrimaryActionKind,
    labelKey: string,
    confirmKind: "approve" | "sync" | null = null,
    disabled = busy,
  ): PrimaryWorkflowActionDescriptor => ({ key, labelKey, confirmKind, disabled });

  if (isReadOnly || !hasManifest) return mk("share", "actionShare");
  const coreState = normalizeCoreDesignState(workflow?.state);

  if (coreState === "drafting" && starter) {
    if (!hasAgent) return mk("add-artboard", "addArtboardAction");
    return mk("ask-agent-draft", "actionAskAgentDraft");
  }
  if (isRevisionDraft(workflow)) return mk("confirm-revision", "actionConfirmRevision", "approve");
  if (coreState === "drafting" || coreState === "in_review") {
    return mk("confirm-design", "actionConfirmDesign", "approve");
  }
  if (devAgents.length === 0) {
    if (!hasAgent && !hasLinkedTask) return mk("share", "actionShare");
    return mk("start-implementation", "actionStartImplementation");
  }
  const needsSync = input.needsSync ?? (workflow ? needsDevSyncOf(workflow as DesignWorkflowFile, devAgents) : false);
  return needsSync ? mk("sync-dev", "actionSyncToDev", "sync") : mk("open-dev", "actionOpenDevPage", null, false);
}

/** True when a design requires human attention (review, revision draft, open decisions, or pending dev sync). */
export function needsWorkflowAttention(
  workflow: DesignWorkflowFile | null | undefined,
  devAgents: readonly DevAgent[],
): boolean {
  if (!workflow) return false;
  return (
    normalizeCoreDesignState(workflow.state) === "in_review" ||
    isRevisionDraft(workflow) ||
    workflow.decisions.some((decision) => decision.status === "open") ||
    needsDevSyncOf(workflow, devAgents)
  );
}

/** Computes initial route when opening a design on Desktop (`defaultTarget: "board"`) or Mobile (`"first-artboard"`). */
export function deriveInitialLanding(input: {
  artboards: readonly Pick<ArtboardView, "id">[];
  reports: readonly Pick<AttachedReportMeta, "id">[];
  workflow: DesignWorkflowFile | null | undefined;
  devAgents: readonly DevAgent[];
  initialArtboardId?: string | null;
  initialReportId?: string | null;
  defaultTarget: "board" | "first-artboard";
}): InitialLandingRoute {
  const { artboards, reports, workflow, devAgents, initialArtboardId, initialReportId, defaultTarget } = input;
  if (initialArtboardId && artboards.some((artboard) => artboard.id === initialArtboardId)) {
    return { kind: "artboard", id: initialArtboardId };
  }
  if (initialReportId && reports.some((report) => report.id === initialReportId)) {
    return { kind: "report", id: initialReportId };
  }
  if (needsWorkflowAttention(workflow, devAgents)) {
    return { kind: "overview" };
  }
  if (defaultTarget === "board") {
    return { kind: "board" };
  }
  const first = artboards[0];
  return first ? { kind: "artboard", id: first.id } : { kind: "overview" };
}

/** Formats concise delivery proof text (commit hash + summary) for Overview & Delivery banners. */
export function deriveDeliverySummary(
  delivery: DesignDelivery | null | undefined,
  t: WorkflowPresenterTranslate,
): string {
  if (!delivery) return "";
  return [
    delivery.commit ? t("desktopCommit", { commit: delivery.commit.slice(0, 7) }) : null,
    delivery.summary ?? null,
  ]
    .filter(Boolean)
    .join(" · ");
}

/** Derives the unified Overview status/revision/attention/delivery banner shared by Desktop & Mobile. */
export function deriveOverviewBanner(
  input: {
    workflow: DesignWorkflowFile;
    devAgents: readonly DevAgent[];
    readOnly: boolean;
    readOnlyReason?: string | null;
    showArchivedWithoutReason?: boolean;
    showApprovedWorkingHint?: boolean;
  },
  t: WorkflowPresenterTranslate,
): OverviewBannerPresentation | null {
  const { workflow, devAgents, readOnly, readOnlyReason, showArchivedWithoutReason = false, showApprovedWorkingHint = false } = input;
  const baseline = workflow.activeBaseline;
  const version = workflow.workingVersion;
  const ver = baseline ?? version;
  const base = {
    autoAudit: latestReconcilerTransition(workflow),
    pendingChanges: [] as readonly RevisionChangeItem[],
    deliverySummary: deriveDeliverySummary(workflow.delivery, t),
  };
  const mk = (kind: OverviewBannerPresentation["kind"], title: string, text: string, tone: WorkflowBannerTone, pendingChanges = base.pendingChanges): OverviewBannerPresentation =>
    ({ ...base, kind, title, text, tone, pendingChanges });

  if (readOnly) {
    if (!readOnlyReason && !showArchivedWithoutReason) return null;
    return mk("archived", t("overviewArchived"), readOnlyReason || t("overviewArchivedBody"), "neutral");
  }
  const coreState = normalizeCoreDesignState(workflow.state);
  if (coreState === "approved" && needsDevSyncOf(workflow, devAgents)) {
    return mk("unsynced", t("overviewApprovedUnsynced", { version: ver }), t("overviewApprovedUnsyncedBody"), "accent");
  }
  if (coreState === "in_review") {
    return mk("in_review", t("overviewAwaitingReview"), t("overviewAwaitingReviewBody", { version }), "warning");
  }
  if (coreState === "approved") {
    const approvedText = base.deliverySummary
      ? t("overviewDeliveredBody", { summary: base.deliverySummary })
      : showApprovedWorkingHint && version !== ver
        ? t("overviewWorkingBadge", { version })
        : "";
    return mk("approved", t("overviewApproved", { version: ver }), approvedText, "success");
  }
  return null;
}

/** Summarizes open, blocking, and sorted decisions (open first) for Overview, Drawer, and Confirm dialogs. */
export function deriveBlockingDecisionSummary(
  workflow: DesignWorkflowFile | null | undefined,
): BlockingDecisionSummary {
  const openDecisions = workflow ? openDecisionsOf(workflow) : [];
  const blockingDecisions = workflow ? blockingOpenDecisions(workflow) : [];
  const sortedDecisions = workflow
    ? [...workflow.decisions].sort((a, b) => Number(a.status !== "open") - Number(b.status !== "open"))
    : [];
  return {
    openDecisions,
    openCount: openDecisions.length,
    blockingDecisions,
    blockingCount: blockingDecisions.length,
    hasBlocking: blockingDecisions.length > 0,
    sortedDecisions,
  };
}

/** Derives confirm modal title, button copy, and blocking-decision behavior for Desktop and Mobile. */
export function deriveConfirmPresentation(
  input: {
    confirm: WorkflowConfirmKind;
    workflow: Pick<DesignWorkflowFile, "state" | "activeBaseline" | "workingVersion"> | null | undefined;
    activeBaseline: string | null;
    workingVersion: string;
    blockingCount: number;
  },
  t: WorkflowPresenterTranslate,
): ConfirmPresentation {
  const { confirm, workflow, activeBaseline, workingVersion, blockingCount } = input;
  const title =
    confirm === "sync"
      ? t("syncTitle", { version: activeBaseline ?? workingVersion })
      : confirm === "discard"
        ? t("discardTitle")
        : isRevisionDraft(workflow)
          ? t("confirmRevisionTitle", { version: workingVersion })
          : t("confirmDesignTitle", { version: workingVersion });
  const primaryLabel =
    confirm === "approve"
      ? blockingCount > 0
        ? t("acceptRecommendedAndConfirm")
        : t("confirm")
      : confirm === "sync"
        ? t("syncConfirm")
        : t("discardConfirm");
  return {
    title,
    primaryLabel,
    isDestructive: confirm === "discard",
    showGoResolveDecisions: confirm === "approve" && blockingCount > 0,
    acceptRecommendedOnConfirm: confirm === "approve" && blockingCount > 0,
  };
}

/** Derives secondary overflow menu workflow action availability across Desktop and Mobile. */
export function deriveWorkflowMenuFlags(input: {
  workflow: Pick<DesignWorkflowFile, "state" | "activeBaseline"> | null | undefined;
  isReadOnly: boolean;
  starter: boolean;
}): WorkflowMenuFlags {
  const { workflow, isReadOnly, starter } = input;
  if (isReadOnly || !workflow) {
    return { showConfirmDesignInMenu: false, showDiscardRevision: false };
  }
  const coreState = normalizeCoreDesignState(workflow.state);
  return {
    showConfirmDesignInMenu: coreState === "drafting" && starter,
    showDiscardRevision: isRevisionDraft(workflow),
  };
}

/** Flattens version tree nodes into DFS order with nesting depth for Desktop & Mobile version lists. */
export function flattenVersionTreeRows(nodes: readonly DesignVersionNode[]): Array<{ node: DesignVersionNode; depth: number }> {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const ch = new Map<string | null, DesignVersionNode[]>();
  for (const n of nodes) {
    const p = n.parentId && byId.has(n.parentId) && n.parentId !== n.id ? n.parentId : null;
    (ch.get(p) ?? ch.set(p, []).get(p)!).push(n);
  }
  const rows: Array<{ node: DesignVersionNode; depth: number }> = [];
  const seen = new Set<string>();
  const walk = (p: string | null, d: number) => {
    for (const n of ch.get(p) ?? []) {
      if (seen.has(n.id)) continue;
      seen.add(n.id);
      rows.push({ node: n, depth: d });
      walk(n.id, d + 1);
    }
  };
  walk(null, 0);
  for (const n of nodes) if (!seen.has(n.id)) { seen.add(n.id); rows.push({ node: n, depth: 0 }); }
  return rows;
}

/** Formats a version tree node tag (`v2` on `main`, or `alt-1 (alt)` on non-main branches). */
export function formatVersionNodeTag(node: Pick<DesignVersionNode, "label" | "branch">): string {
  return node.branch && node.branch !== "main" ? `${node.label} (${node.branch})` : node.label;
}

/** Derives desktop baseline/version picker label for live working versions, version tree nodes, baselines, and revision snapshots. */
export function deriveBaselinePickerLabel(
  workflow:
    | (Pick<DesignWorkflowFile, "state" | "activeBaseline" | "workingVersion"> &
        Partial<Pick<DesignWorkflowFile, "versions" | "baselines" | "currentVersionId" | "primaryVersionId">>)
    | null
    | undefined,
  baselineVersion: string | null,
  activeRevisionRound: Pick<RevisionRound, "round"> | null,
  t: WorkflowPresenterTranslate,
): string {
  const versions = workflow?.versions?.length ? workflow.versions : null;
  if (baselineVersion) {
    if (isRevisionSnapshotId(baselineVersion)) {
      return t("desktopViewingRevision", { round: activeRevisionRound?.round ?? 1 });
    }
    const matched = versions?.find((n) => n.id === baselineVersion || n.label === baselineVersion);
    return t("desktopViewingBaseline", { version: matched ? formatVersionNodeTag(matched) : baselineVersion });
  }
  if (!workflow) return "";
  if (versions) {
    const curId = workflow.currentVersionId ?? versions[versions.length - 1]?.id ?? null;
    const cur = curId ? versions.find((n) => n.id === curId) : undefined;
    if (cur) return formatVersionNodeTag(cur);
  }
  const coreState = normalizeCoreDesignState(workflow.state);
  if (coreState === "approved") {
    return t("desktopCurrentBaseline", { version: workflow.activeBaseline ?? workflow.workingVersion });
  }
  if (coreState === "in_review") return t("desktopWorkingReview", { version: workflow.workingVersion });
  return t("desktopWorkingDraft", { version: workflow.workingVersion });
}

/** Derives read-only historical baseline / revision snapshot banner copy. */
export function deriveSnapshotBannerText(
  baselineVersion: string,
  activeRevisionRound: Pick<RevisionRound, "round" | "at"> | null,
  formatTime: (ts: number) => string,
  t: WorkflowPresenterTranslate,
): string {
  if (isRevisionSnapshotId(baselineVersion) && activeRevisionRound) {
    return t("desktopRevisionBanner", {
      round: activeRevisionRound.round,
      time: formatTime(activeRevisionRound.at),
    });
  }
  return t("desktopBaselineBanner", { version: baselineVersion });
}

/** Derives decision card display state (settled flag, localized status text, evidence note, default option). */
export function deriveDecisionStatusPresentation(
  decision: DesignDecision,
  t: WorkflowPresenterTranslate,
): DecisionStatusPresentation {
  const settled = decision.status !== "open";
  const statusLabel =
    decision.status === "dropped"
      ? t("overviewDecisionDropped")
      : decision.status === "resolved" || decision.status === "converged"
        ? t("overviewDecisionResolved")
        : t("overviewDecisionOpen");
  const evidenceText =
    decision.evidence?.quote ||
    decision.evidence?.note ||
    (decision.actor === "reconciler" ? decision.resolutionNote : undefined);
  const recommended = decision.options.find((option) => option.recommended) ?? decision.options[0];
  return {
    settled,
    statusLabel,
    isBlockingOpen: decision.blocking && !settled,
    evidenceText,
    recommendedOptionId: recommended?.id ?? null,
  };
}

/** Derives verdict copy and CSS tone class for offline Share compare reports. */
export function deriveShareCompareVerdict(
  verdict: string,
  label: (key: string, fallback?: string) => string,
): { text: string; toneClass: "tag-success" | "tag-warning" | "tag" } {
  const text =
    verdict === "pass"
      ? label("verdictPass")
      : verdict === "pass_with_notes"
        ? label("verdictNotes")
        : label("verdictBlocked");
  const toneClass =
    verdict === "pass" ? "tag-success" : verdict === "blocked" ? "tag-warning" : "tag";
  return { text, toneClass };
}

/** Finds the active baseline record on a workflow, if any. */
export function activeBaselineRecordOf(
  workflow: Pick<DesignWorkflowFile, "activeBaseline" | "baselines"> | null | undefined,
): DesignBaseline | null {
  const active = workflow?.activeBaseline;
  if (!active) return null;
  return workflow?.baselines.find((baseline) => baseline.version === active) ?? null;
}

/** Maps a change kind (`added` | `modified` | `deprecated`) to its semantic UI tone. */
export function changeKindTone(kind: ArtboardChangeKind): "success" | "danger" | "info" {
  return kind === "added" ? "success" : kind === "deprecated" ? "danger" : "info";
}
