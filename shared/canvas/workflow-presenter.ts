import type {
  ArtboardChangeKind,
  AttachedReportMeta,
  Comment,
  DesignBaseline,
  DesignDecision,
  DesignDelivery,
  DesignLifecycleState,
  DesignRevisionSnapshot,
  DesignWorkflowFile,
  RevisionChangeItem,
  WorkflowTransitionAudit,
} from "./design";
import type { ArtboardView, DevAgent } from "./rpc";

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
  | "ask-agent-draft"
  | "confirm-design"
  | "confirm-revision"
  | "start-implementation"
  | "sync-dev"
  | "open-dev";

export interface WorkflowStatusPresentation {
  state: DesignLifecycleState | "archived";
  version: string | null;
  label: string;
  desktopTone: WorkflowDesktopStatusTone;
  shareTone: WorkflowShareStatusTone;
  shareStatusKey: "delivered" | "implementing" | "approved" | "pending" | "revising" | "draft";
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
}

export interface PrimaryWorkflowActionDescriptor {
  key: WorkflowPrimaryActionKind;
  labelKey: string;
  confirmKind: "approve" | "sync" | null;
  disabled: boolean;
}

export interface OverviewBannerPresentation {
  kind: "archived" | "revising" | "unsynced" | "in_review" | "delivered" | "implementing" | "approved";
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
  showStartRevision: boolean;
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
  statusKey: "delivered" | "implementing" | "approved" | "pending" | "revising" | "draft";
  tone: WorkflowShareStatusTone;
  label: string;
}

const SHARE_STATUS_META: Record<
  DesignLifecycleState,
  { key: ShareStatusPresentation["statusKey"]; tone: WorkflowShareStatusTone; showVersion: boolean }
> = {
  delivered: { key: "delivered", tone: "success", showVersion: true },
  implementing: { key: "implementing", tone: "info", showVersion: true },
  approved: { key: "approved", tone: "success", showVersion: true },
  in_review: { key: "pending", tone: "warning", showVersion: false },
  revising: { key: "revising", tone: "info", showVersion: false },
  drafting: { key: "draft", tone: "neutral", showVersion: false },
};

/** Derives canonical workflow badge status label & semantic tones across Desktop, Mobile, and Share. */
export function deriveWorkflowStatus(
  workflow: Pick<DesignWorkflowFile, "state" | "activeBaseline" | "workingVersion"> | null | undefined,
  isReadOnly: boolean,
  t: WorkflowPresenterTranslate,
): WorkflowStatusPresentation | null {
  const activeBaseline = workflow?.activeBaseline ?? null;
  if (isReadOnly) {
    const label = activeBaseline ? `${t("statusArchived")} · ${activeBaseline}` : t("statusArchived");
    const shareMeta = workflow ? SHARE_STATUS_META[workflow.state] : SHARE_STATUS_META.drafting;
    return {
      state: "archived",
      version: activeBaseline,
      label,
      desktopTone: "neutral",
      shareTone: shareMeta.tone,
      shareStatusKey: shareMeta.key,
      showVersionInShare: shareMeta.showVersion,
      isReviewing: false,
    };
  }
  if (!workflow) return null;
  const version = activeBaseline ?? workflow.workingVersion;
  const shareMeta = SHARE_STATUS_META[workflow.state];
  const label =
    workflow.state === "drafting"
      ? t("statusDraft")
      : workflow.state === "in_review"
        ? t("statusInReview")
        : workflow.state === "revising"
          ? t("statusRevising", { version: workflow.workingVersion })
          : workflow.state === "delivered"
            ? t("statusDelivered", { version })
            : workflow.state === "implementing"
              ? t("statusImplementing", { version })
              : t("statusApproved", { version });
  const desktopTone: WorkflowDesktopStatusTone =
    workflow.state === "in_review"
      ? "warning"
      : workflow.state === "approved" || workflow.state === "delivered"
        ? "success"
        : "accent";
  return {
    state: workflow.state,
    version,
    label,
    desktopTone,
    shareTone: shareMeta.tone,
    shareStatusKey: shareMeta.key,
    showVersionInShare: shareMeta.showVersion,
    isReviewing: workflow.state === "in_review",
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

/** Derives offline Share page status badge label + tone from raw state/version and dictionary. */
export function deriveShareStatus(
  state: string | null | undefined,
  version: string | null | undefined,
  dict: Readonly<Record<string, string>>,
  fallbackLabel = "",
): ShareStatusPresentation {
  const normalized: DesignLifecycleState =
    state === "delivered" ||
    state === "implementing" ||
    state === "approved" ||
    state === "in_review" ||
    state === "revising"
      ? state
      : "drafting";
  const meta = SHARE_STATUS_META[normalized];
  const base = dict[meta.key] ?? fallbackLabel;
  const ver = version?.trim() ?? "";
  const label = meta.showVersion && ver ? `${base} ${ver}` : base;
  return { statusKey: meta.key, tone: meta.tone, label };
}

/** Derives the single primary workflow CTA descriptor used identically by Desktop topbar and Mobile bottom bar. */
export function derivePrimaryWorkflowAction(input: PrimaryWorkflowActionInput): PrimaryWorkflowActionDescriptor {
  const { isReadOnly, hasManifest, workflow, starter, devAgents, busy = false } = input;
  if (isReadOnly || !hasManifest) {
    return { key: "share", labelKey: "actionShare", confirmKind: null, disabled: busy };
  }
  if (workflow?.state === "drafting" && starter) {
    return { key: "ask-agent-draft", labelKey: "actionAskAgentDraft", confirmKind: null, disabled: busy };
  }
  if (workflow?.state === "drafting" || workflow?.state === "in_review") {
    return { key: "confirm-design", labelKey: "actionConfirmDesign", confirmKind: "approve", disabled: busy };
  }
  if (workflow?.state === "revising") {
    return { key: "confirm-revision", labelKey: "actionConfirmRevision", confirmKind: "approve", disabled: busy };
  }
  if (workflow?.state === "delivered") {
    return { key: "share", labelKey: "actionShare", confirmKind: null, disabled: busy };
  }
  if (devAgents.length === 0) {
    return { key: "start-implementation", labelKey: "actionStartImplementation", confirmKind: null, disabled: busy };
  }
  const needsSync =
    input.needsSync ?? (workflow ? needsDevSyncOf(workflow as DesignWorkflowFile, devAgents) : false);
  if (needsSync) {
    return { key: "sync-dev", labelKey: "actionSyncToDev", confirmKind: "sync", disabled: busy };
  }
  return { key: "open-dev", labelKey: "actionOpenDevPage", confirmKind: null, disabled: false };
}

/** True when a design requires human attention (review, revision, open decisions, or pending dev sync). */
export function needsWorkflowAttention(
  workflow: DesignWorkflowFile | null | undefined,
  devAgents: readonly DevAgent[],
): boolean {
  if (!workflow) return false;
  return (
    workflow.state === "in_review" ||
    workflow.state === "revising" ||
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
    /** Mobile shows archived notice whenever readOnly; Desktop suppresses it on snapshot previews without readOnlyReason. */
    showArchivedWithoutReason?: boolean;
    /** Mobile displays workingVersion badge note when approved workingVersion differs from activeBaseline. */
    showApprovedWorkingHint?: boolean;
  },
  t: WorkflowPresenterTranslate,
): OverviewBannerPresentation | null {
  const {
    workflow,
    devAgents,
    readOnly,
    readOnlyReason,
    showArchivedWithoutReason = false,
    showApprovedWorkingHint = false,
  } = input;
  const baseline = workflow.activeBaseline;
  const version = workflow.workingVersion;
  const needsSync = needsDevSyncOf(workflow, devAgents);
  const autoAudit = latestReconcilerTransition(workflow);
  const deliverySummary = deriveDeliverySummary(workflow.delivery, t);

  if (readOnly) {
    if (!readOnlyReason && !showArchivedWithoutReason) return null;
    return {
      kind: "archived",
      title: t("overviewArchived"),
      text: readOnlyReason || t("overviewArchivedBody"),
      tone: "neutral",
      autoAudit,
      pendingChanges: [],
      deliverySummary,
    };
  }
  if (workflow.state === "revising") {
    return {
      kind: "revising",
      title: t("overviewRevising", { version }),
      text: t("overviewRevisingBody", { baseline: baseline ?? "-", version }),
      tone: "warning",
      autoAudit,
      pendingChanges: workflow.pendingChanges,
      deliverySummary,
    };
  }
  if (needsSync) {
    return {
      kind: "unsynced",
      title: t("overviewApprovedUnsynced", { version: baseline ?? version }),
      text: t("overviewApprovedUnsyncedBody"),
      tone: "accent",
      autoAudit,
      pendingChanges: [],
      deliverySummary,
    };
  }
  if (workflow.state === "in_review") {
    return {
      kind: "in_review",
      title: t("overviewAwaitingReview"),
      text: t("overviewAwaitingReviewBody", { version }),
      tone: "warning",
      autoAudit,
      pendingChanges: [],
      deliverySummary,
    };
  }
  if (workflow.state === "delivered") {
    return {
      kind: "delivered",
      title: t("overviewDelivered", { version: baseline ?? version }),
      text: deliverySummary ? t("overviewDeliveredBody", { summary: deliverySummary }) : "",
      tone: "success",
      autoAudit,
      pendingChanges: [],
      deliverySummary,
    };
  }
  if (workflow.state === "implementing") {
    return {
      kind: "implementing",
      title: t("overviewImplementing", { version: baseline ?? version }),
      text: t("overviewImplementingBody"),
      tone: "accent",
      autoAudit,
      pendingChanges: [],
      deliverySummary,
    };
  }
  if (workflow.state === "approved") {
    const approvedVer = baseline ?? version;
    return {
      kind: "approved",
      title: t("overviewApproved", { version: approvedVer }),
      text: showApprovedWorkingHint && version !== approvedVer ? t("overviewWorkingBadge", { version }) : "",
      tone: "success",
      autoAudit,
      pendingChanges: [],
      deliverySummary,
    };
  }
  return null;
}

/** Summarizes open, blocking, and sorted decisions (open first) for Overview, Drawer, and Confirm dialogs. */
export function deriveBlockingDecisionSummary(
  workflow: DesignWorkflowFile | null | undefined,
): BlockingDecisionSummary {
  if (!workflow) {
    return {
      openDecisions: [],
      openCount: 0,
      blockingDecisions: [],
      blockingCount: 0,
      hasBlocking: false,
      sortedDecisions: [],
    };
  }
  const openDecisions = openDecisionsOf(workflow);
  const blockingDecisions = blockingOpenDecisions(workflow);
  const sortedDecisions = [...workflow.decisions].sort(
    (a, b) => Number(a.status !== "open") - Number(b.status !== "open"),
  );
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
        : workflow?.state === "revising"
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
  workflow: Pick<DesignWorkflowFile, "state"> | null | undefined;
  isReadOnly: boolean;
  starter: boolean;
}): WorkflowMenuFlags {
  const { workflow, isReadOnly, starter } = input;
  if (isReadOnly || !workflow) {
    return { showConfirmDesignInMenu: false, showStartRevision: false, showDiscardRevision: false };
  }
  return {
    showConfirmDesignInMenu: workflow.state === "drafting" && starter,
    showStartRevision:
      workflow.state === "approved" || workflow.state === "implementing" || workflow.state === "delivered",
    showDiscardRevision: workflow.state === "revising",
  };
}

/** Derives desktop baseline/version picker label for live working versions, baselines, and revision snapshots. */
export function deriveBaselinePickerLabel(
  workflow: Pick<DesignWorkflowFile, "state" | "activeBaseline" | "workingVersion"> | null | undefined,
  baselineVersion: string | null,
  activeRevisionRound: Pick<RevisionRound, "round"> | null,
  t: WorkflowPresenterTranslate,
): string {
  if (baselineVersion) {
    return isRevisionSnapshotId(baselineVersion)
      ? t("desktopViewingRevision", { round: activeRevisionRound?.round ?? 1 })
      : t("desktopViewingBaseline", { version: baselineVersion });
  }
  if (!workflow) return "";
  if (workflow.state === "approved" || workflow.state === "implementing" || workflow.state === "delivered") {
    return t("desktopCurrentBaseline", { version: workflow.activeBaseline ?? workflow.workingVersion });
  }
  if (workflow.state === "revising") return t("desktopWorkingRevision", { version: workflow.workingVersion });
  if (workflow.state === "in_review") return t("desktopWorkingReview", { version: workflow.workingVersion });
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
    decision.status === "converged"
      ? t("overviewDecisionConverged")
      : decision.status === "dropped"
        ? t("overviewDecisionDropped")
        : decision.status === "resolved"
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
