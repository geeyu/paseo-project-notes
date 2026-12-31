import { describe, expect, it } from "vitest";
import type { DesignDecision, DesignWorkflowFile } from "../shared/canvas/design";
import type { DevAgent } from "../shared/canvas/rpc";
import {
  activeBaselineRecordOf,
  changeKindTone,
  deriveBaselinePickerLabel,
  deriveBlockingDecisionSummary,
  deriveConfirmPresentation,
  deriveDecisionStatusPresentation,
  deriveDeliverySummary,
  deriveInitialLanding,
  deriveOverviewBanner,
  derivePrimaryWorkflowAction,
  deriveShareCompareVerdict,
  deriveShareStatus,
  deriveSnapshotBannerText,
  deriveWorkflowMenuFlags,
  deriveWorkflowStatus,
  formatWorkflowStatusLabel,
  needsWorkflowAttention,
} from "../shared/canvas/workflow-presenter";

const t = (key: string, values?: Record<string, string | number>) =>
  values ? `${key}:${JSON.stringify(values)}` : key;

function makeWorkflow(overrides: Partial<DesignWorkflowFile> = {}): DesignWorkflowFile {
  return {
    version: 1,
    state: "drafting",
    activeBaseline: null,
    workingVersion: "v1.0",
    pendingChanges: [],
    baselines: [],
    decisions: [],
    updatedAt: "2026-12-28T00:00:00.000Z",
    ...overrides,
  };
}

function makeDecision(overrides: Partial<DesignDecision> = {}): DesignDecision {
  return {
    id: "d-aaaa",
    title: "Navigation style",
    blocking: true,
    options: [
      { id: "tabs", label: "Tabs" },
      { id: "sidebar", label: "Sidebar", recommended: true },
    ],
    status: "open",
    createdAt: "2026-12-28T00:00:00.000Z",
    ...overrides,
  };
}

describe("shared/canvas/workflow-presenter (Headless Domain Controller)", () => {
  it("derives status badges and tones across Desktop, Mobile, and Share", () => {
    expect(deriveWorkflowStatus(null, false, t)).toBeNull();
    expect(formatWorkflowStatusLabel(null, false, t)).toBeNull();

    const archived = deriveWorkflowStatus(makeWorkflow({ activeBaseline: "v1.2" }), true, t);
    expect(archived).toMatchObject({
      state: "archived",
      label: "statusArchived · v1.2",
      desktopTone: "neutral",
      isReviewing: false,
    });
    expect(formatWorkflowStatusLabel(makeWorkflow({ activeBaseline: null }), true, t)).toBe("statusArchived");

    const cases: Array<{
      wf: DesignWorkflowFile;
      state: string;
      label: string;
      desktopTone: string;
      shareTone: string;
      shareKey: string;
      isReviewing: boolean;
    }> = [
      { wf: makeWorkflow({ state: "drafting" }), state: "drafting", label: "statusDraft", desktopTone: "accent", shareTone: "neutral", shareKey: "draft", isReviewing: false },
      { wf: makeWorkflow({ state: "in_review" }), state: "in_review", label: "statusInReview", desktopTone: "warning", shareTone: "warning", shareKey: "pending", isReviewing: true },
      { wf: makeWorkflow({ state: "revising", workingVersion: "v1.1" }), state: "drafting", label: "statusDraft", desktopTone: "accent", shareTone: "neutral", shareKey: "draft", isReviewing: false },
      { wf: makeWorkflow({ state: "approved", activeBaseline: "v1.0" }), state: "approved", label: 'statusApproved:{"version":"v1.0"}', desktopTone: "success", shareTone: "success", shareKey: "approved", isReviewing: false },
      { wf: makeWorkflow({ state: "implementing", activeBaseline: "v1.0" }), state: "approved", label: 'statusApproved:{"version":"v1.0"}', desktopTone: "success", shareTone: "success", shareKey: "approved", isReviewing: false },
      { wf: makeWorkflow({ state: "delivered", activeBaseline: "v2.0" }), state: "approved", label: 'statusApproved:{"version":"v2.0"}', desktopTone: "success", shareTone: "success", shareKey: "approved", isReviewing: false },
    ];
    for (const c of cases) {
      const result = deriveWorkflowStatus(c.wf, false, t);
      expect(result).toMatchObject({
        state: c.state,
        label: c.label,
        desktopTone: c.desktopTone,
        shareTone: c.shareTone,
        shareStatusKey: c.shareKey,
        isReviewing: c.isReviewing,
      });
    }

    const shareDict = {
      approved: "Approved",
      pending: "In review",
      draft: "Draft",
    };
    expect(deriveShareStatus("delivered", "v1.2", shareDict)).toEqual({
      statusKey: "approved",
      tone: "success",
      label: "Approved v1.2",
    });
    expect(deriveShareStatus("implementing", "v1.1", shareDict)).toEqual({
      statusKey: "approved",
      tone: "success",
      label: "Approved v1.1",
    });
    expect(deriveShareStatus("revising", "v1.1", shareDict)).toEqual({
      statusKey: "draft",
      tone: "neutral",
      label: "Draft",
    });
    expect(deriveShareStatus("in_review", "v1.0", shareDict)).toEqual({
      statusKey: "pending",
      tone: "warning",
      label: "In review",
    });
    expect(deriveShareStatus("unknown", "", {}, "Fallback")).toEqual({
      statusKey: "draft",
      tone: "neutral",
      label: "Fallback",
    });
  });

  it("derives the canonical primary workflow CTA for all lifecycle and sync states", () => {
    const devSynced: DevAgent[] = [{ agentId: "dev-1", title: "Dev", status: "idle", syncedVersion: "v1.0" }];
    const devStale: DevAgent[] = [{ agentId: "dev-1", title: "Dev", status: "idle", syncedVersion: "v0.9" }];

    expect(
      derivePrimaryWorkflowAction({ isReadOnly: true, hasManifest: true, workflow: makeWorkflow({ state: "in_review" }), starter: false, devAgents: [] }),
    ).toMatchObject({ key: "share", labelKey: "actionShare", confirmKind: null, disabled: false });

    expect(
      derivePrimaryWorkflowAction({ isReadOnly: false, hasManifest: false, workflow: makeWorkflow({ state: "in_review" }), starter: false, devAgents: [], busy: true }),
    ).toMatchObject({ key: "share", labelKey: "actionShare", disabled: true });

    expect(
      derivePrimaryWorkflowAction({ isReadOnly: false, hasManifest: true, workflow: makeWorkflow({ state: "drafting" }), starter: true, devAgents: [] }),
    ).toMatchObject({ key: "ask-agent-draft", labelKey: "actionAskAgentDraft", confirmKind: null });

    expect(
      derivePrimaryWorkflowAction({ isReadOnly: false, hasManifest: true, workflow: makeWorkflow({ state: "drafting" }), starter: false, devAgents: [] }),
    ).toMatchObject({ key: "confirm-design", labelKey: "actionConfirmDesign", confirmKind: "approve" });

    expect(
      derivePrimaryWorkflowAction({ isReadOnly: false, hasManifest: true, workflow: makeWorkflow({ state: "in_review" }), starter: false, devAgents: [] }),
    ).toMatchObject({ key: "confirm-design", labelKey: "actionConfirmDesign", confirmKind: "approve" });

    expect(
      derivePrimaryWorkflowAction({ isReadOnly: false, hasManifest: true, workflow: makeWorkflow({ state: "revising" }), starter: false, devAgents: [] }),
    ).toMatchObject({ key: "confirm-revision", labelKey: "actionConfirmRevision", confirmKind: "approve" });

    expect(
      derivePrimaryWorkflowAction({ isReadOnly: false, hasManifest: true, workflow: makeWorkflow({ state: "delivered", activeBaseline: "v1.0" }), starter: false, devAgents: devSynced }),
    ).toMatchObject({ key: "share", labelKey: "actionShare", confirmKind: null });

    expect(
      derivePrimaryWorkflowAction({ isReadOnly: false, hasManifest: true, workflow: makeWorkflow({ state: "approved", activeBaseline: "v1.0" }), starter: false, devAgents: [] }),
    ).toMatchObject({ key: "start-implementation", labelKey: "actionStartImplementation", confirmKind: null });

    expect(
      derivePrimaryWorkflowAction({ isReadOnly: false, hasManifest: true, workflow: makeWorkflow({ state: "approved", activeBaseline: "v1.0" }), starter: false, devAgents: devStale }),
    ).toMatchObject({ key: "sync-dev", labelKey: "actionSyncToDev", confirmKind: "sync" });

    expect(
      derivePrimaryWorkflowAction({ isReadOnly: false, hasManifest: true, workflow: makeWorkflow({ state: "approved", activeBaseline: "v1.0" }), starter: false, devAgents: devSynced, busy: true }),
    ).toMatchObject({ key: "open-dev", labelKey: "actionOpenDevPage", confirmKind: null, disabled: false });

    // Standalone starter without an agent never returns ask-agent-draft (which errors with starterNoAgent).
    expect(
      derivePrimaryWorkflowAction({
        isReadOnly: false,
        hasManifest: true,
        workflow: makeWorkflow({ state: "drafting" }),
        starter: true,
        devAgents: [],
        hasAgent: false,
        hasLinkedTask: false,
      }),
    ).toMatchObject({ key: "add-artboard", labelKey: "addArtboardAction", confirmKind: null, disabled: false });

    // Standalone approved design with no agent and no linked task never returns start-implementation (which errors with noAgent).
    expect(
      derivePrimaryWorkflowAction({
        isReadOnly: false,
        hasManifest: true,
        workflow: makeWorkflow({ state: "approved", activeBaseline: "v1.0" }),
        starter: false,
        devAgents: [],
        hasAgent: false,
        hasLinkedTask: false,
      }),
    ).toMatchObject({ key: "share", labelKey: "actionShare", confirmKind: null, disabled: false });

    // Approved design with no agent BUT a linked task still allows starting implementation through task orchestration.
    expect(
      derivePrimaryWorkflowAction({
        isReadOnly: false,
        hasManifest: true,
        workflow: makeWorkflow({ state: "approved", activeBaseline: "v1.0" }),
        starter: false,
        devAgents: [],
        hasAgent: false,
        hasLinkedTask: true,
      }),
    ).toMatchObject({ key: "start-implementation", labelKey: "actionStartImplementation", confirmKind: null });

    // Approved design with a live agent but no linked task can still hand off to the active chat agent.
    expect(
      derivePrimaryWorkflowAction({
        isReadOnly: false,
        hasManifest: true,
        workflow: makeWorkflow({ state: "approved", activeBaseline: "v1.0" }),
        starter: false,
        devAgents: [],
        hasAgent: true,
        hasLinkedTask: false,
      }),
    ).toMatchObject({ key: "start-implementation", labelKey: "actionStartImplementation", confirmKind: null });
  });

  it("derives landing attention and initial route for both Desktop and Mobile", () => {
    const artboards = [{ id: "a1" }, { id: "a2" }];
    const reports = [{ id: "r-1" }];
    const devStale: DevAgent[] = [{ agentId: "dev-1", title: "Dev", status: "idle", syncedVersion: null }];

    expect(needsWorkflowAttention(makeWorkflow({ state: "drafting" }), [])).toBe(false);
    expect(needsWorkflowAttention(makeWorkflow({ state: "in_review" }), [])).toBe(true);
    expect(needsWorkflowAttention(makeWorkflow({ state: "revising" }), [])).toBe(true);
    expect(needsWorkflowAttention(makeWorkflow({ state: "drafting", decisions: [makeDecision()] }), [])).toBe(true);
    expect(needsWorkflowAttention(makeWorkflow({ state: "approved", activeBaseline: "v1.0" }), devStale)).toBe(true);

    // Explicit artboard / report targets always win.
    expect(
      deriveInitialLanding({ artboards, reports, workflow: makeWorkflow({ state: "in_review" }), devAgents: [], initialArtboardId: "a2", defaultTarget: "first-artboard" }),
    ).toEqual({ kind: "artboard", id: "a2" });
    expect(
      deriveInitialLanding({ artboards, reports, workflow: makeWorkflow({ state: "in_review" }), devAgents: [], initialReportId: "r-1", defaultTarget: "board" }),
    ).toEqual({ kind: "report", id: "r-1" });

    // Attention routes to overview.
    expect(
      deriveInitialLanding({ artboards, reports, workflow: makeWorkflow({ state: "in_review" }), devAgents: [], defaultTarget: "board" }),
    ).toEqual({ kind: "overview" });

    // Plain draft routes to whiteboard on desktop or first artboard on mobile.
    expect(
      deriveInitialLanding({ artboards, reports, workflow: makeWorkflow({ state: "drafting" }), devAgents: [], defaultTarget: "board" }),
    ).toEqual({ kind: "board" });
    expect(
      deriveInitialLanding({ artboards, reports, workflow: makeWorkflow({ state: "drafting" }), devAgents: [], defaultTarget: "first-artboard" }),
    ).toEqual({ kind: "artboard", id: "a1" });
    expect(
      deriveInitialLanding({ artboards: [], reports, workflow: makeWorkflow({ state: "drafting" }), devAgents: [], defaultTarget: "first-artboard" }),
    ).toEqual({ kind: "overview" });
  });

  it("derives overview banners including revising, unsynced, delivery proof, and reconciler audit", () => {
    const devStale: DevAgent[] = [{ agentId: "dev-1", title: "Dev", status: "idle", syncedVersion: "v1.0" }];

    // Desktop omits archived banner on snapshot read-only without explicit reason; Mobile displays default archived copy.
    expect(deriveOverviewBanner({ workflow: makeWorkflow(), devAgents: [], readOnly: true }, t)).toBeNull();
    expect(
      deriveOverviewBanner({ workflow: makeWorkflow(), devAgents: [], readOnly: true, showArchivedWithoutReason: true }, t),
    ).toMatchObject({ kind: "archived", title: "overviewArchived", text: "overviewArchivedBody", tone: "neutral" });

    // Legacy revising collapses onto drafting (returns null banner in 3-state display).
    const revBanner = deriveOverviewBanner(
      {
        workflow: makeWorkflow({
          state: "revising",
          activeBaseline: "v1.0",
          workingVersion: "v1.1",
          pendingChanges: [{ artboardId: "a1", kind: "modified", summary: "Updated CTA" }],
        }),
        devAgents: [],
        readOnly: false,
      },
      t,
    );
    expect(revBanner).toBeNull();

    // Approved unsynced banner takes precedence over plain approved.
    expect(
      deriveOverviewBanner(
        { workflow: makeWorkflow({ state: "approved", activeBaseline: "v1.1", workingVersion: "v1.1" }), devAgents: devStale, readOnly: false },
        t,
      ),
    ).toMatchObject({ kind: "unsynced", tone: "accent" });

    // Legacy delivered collapses onto approved while preserving delivery summary & reconciler audit.
    const delivered = deriveOverviewBanner(
      {
        workflow: makeWorkflow({
          state: "delivered",
          activeBaseline: "v1.0",
          lastActor: "reconciler",
          delivery: { deliveredAt: "2026-12-28T00:00:00.000Z", commit: "abcdef1234567", summary: "Shipped checkout", actor: "reconciler" },
          stateHistory: [{ id: "audit-1", from: "implementing", to: "delivered", actor: "reconciler", reason: "Commit landed", at: "2026-12-28T00:00:00.000Z" }],
        }),
        devAgents: [],
        readOnly: false,
      },
      t,
    );
    expect(delivered?.kind).toBe("approved");
    expect(delivered?.tone).toBe("success");
    expect(delivered?.deliverySummary).toBe('desktopCommit:{"commit":"abcdef1"} · Shipped checkout');
    expect(delivered?.autoAudit?.id).toBe("audit-1");
    expect(deriveDeliverySummary(null, t)).toBe("");

    // Plain drafting returns null banner.
    expect(deriveOverviewBanner({ workflow: makeWorkflow({ state: "drafting" }), devAgents: [], readOnly: false }, t)).toBeNull();
  });

  it("summarizes blocking decisions, confirm modal copy, menu flags, baseline/revision labels, and decision status", () => {
    const openBlocking = makeDecision({ id: "d-1", blocking: true, status: "open" });
    const openOptional = makeDecision({ id: "d-2", blocking: false, status: "open" });
    const resolved = makeDecision({
      id: "d-3",
      blocking: true,
      status: "converged",
      actor: "reconciler",
      evidence: { quote: "User confirmed sidebar" },
    });
    const wf = makeWorkflow({
      state: "revising",
      activeBaseline: "v1.0",
      workingVersion: "v1.1",
      baselines: [{ version: "v1.0", commit: "1234567", approvedAt: "2026-12-28T00:00:00.000Z", changes: [], syncedAgentIds: [] }],
      decisions: [resolved, openBlocking, openOptional],
    });

    const summary = deriveBlockingDecisionSummary(wf);
    expect(summary.openCount).toBe(2);
    expect(summary.blockingCount).toBe(1);
    expect(summary.hasBlocking).toBe(true);
    expect(summary.sortedDecisions.map((d) => d.id)).toEqual(["d-1", "d-2", "d-3"]);
    expect(activeBaselineRecordOf(wf)?.version).toBe("v1.0");

    expect(
      deriveConfirmPresentation({ confirm: "approve", workflow: wf, activeBaseline: "v1.0", workingVersion: "v1.1", blockingCount: 1 }, t),
    ).toEqual({
      title: 'confirmRevisionTitle:{"version":"v1.1"}',
      primaryLabel: "acceptRecommendedAndConfirm",
      isDestructive: false,
      showGoResolveDecisions: true,
      acceptRecommendedOnConfirm: true,
    });
    expect(
      deriveConfirmPresentation({ confirm: "discard", workflow: wf, activeBaseline: "v1.0", workingVersion: "v1.1", blockingCount: 0 }, t),
    ).toEqual({
      title: "discardTitle",
      primaryLabel: "discardConfirm",
      isDestructive: true,
      showGoResolveDecisions: false,
      acceptRecommendedOnConfirm: false,
    });

    expect(deriveWorkflowMenuFlags({ workflow: wf, isReadOnly: false, starter: false })).toEqual({
      showConfirmDesignInMenu: false,
      showDiscardRevision: true,
    });
    expect(deriveWorkflowMenuFlags({ workflow: makeWorkflow({ state: "drafting" }), isReadOnly: false, starter: true })).toEqual({
      showConfirmDesignInMenu: true,
      showDiscardRevision: false,
    });
    expect(deriveWorkflowMenuFlags({ workflow: makeWorkflow({ state: "approved" }), isReadOnly: false, starter: false })).toEqual({
      showConfirmDesignInMenu: false,
      showDiscardRevision: false,
    });

    expect(deriveBaselinePickerLabel(wf, null, null, t)).toBe('desktopWorkingDraft:{"version":"v1.1"}');
    expect(deriveBaselinePickerLabel(wf, "v1.0", null, t)).toBe('desktopViewingBaseline:{"version":"v1.0"}');
    expect(deriveBaselinePickerLabel(wf, "r-20261228-01", { round: 3 }, t)).toBe('desktopViewingRevision:{"round":3}');
    expect(deriveSnapshotBannerText("r-20261228-01", { round: 2, at: 1000 }, () => "12/28 10:00", t)).toBe(
      'desktopRevisionBanner:{"round":2,"time":"12/28 10:00"}',
    );
    expect(deriveSnapshotBannerText("v1.0", null, () => "", t)).toBe('desktopBaselineBanner:{"version":"v1.0"}');

    expect(deriveDecisionStatusPresentation(openBlocking, t)).toMatchObject({
      settled: false,
      statusLabel: "overviewDecisionOpen",
      isBlockingOpen: true,
      recommendedOptionId: "sidebar",
    });
    // Legacy converged status renders identically to resolved (3-state cleanup).
    expect(deriveDecisionStatusPresentation(resolved, t)).toMatchObject({
      settled: true,
      statusLabel: "overviewDecisionResolved",
      isBlockingOpen: false,
      evidenceText: "User confirmed sidebar",
    });

    expect(deriveShareCompareVerdict("pass", (k) => k)).toEqual({ text: "verdictPass", toneClass: "tag-success" });
    expect(deriveShareCompareVerdict("blocked", (k) => k)).toEqual({ text: "verdictBlocked", toneClass: "tag-warning" });
    expect(deriveShareCompareVerdict("pass_with_notes", (k) => k)).toEqual({ text: "verdictNotes", toneClass: "tag" });
    expect(changeKindTone("added")).toBe("success");
    expect(changeKindTone("deprecated")).toBe("danger");
    expect(changeKindTone("modified")).toBe("info");
  });
});
