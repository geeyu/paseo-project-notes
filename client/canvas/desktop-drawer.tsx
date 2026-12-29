import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { Comment, DesignWorkflowFile } from "../../shared/canvas/design";
import type { DesignView, RunDesignGateOutput } from "../../shared/canvas/rpc";
import type { Tweak, TweakValue, TweakValues } from "../../shared/canvas/tweaks";
import type { RevisionRound } from "../../shared/canvas/view";
import { DesktopDecisionCard } from "./desktop-overview";
import { FONT } from "./desktop-report";
import { DesktopBaselinesTab, DesktopTweaksTab } from "./desktop-drawer-history";
import {
  buildReviewSummaryMarkdown,
  DesktopCommentsTab,
  DesktopGateTab,
  type DesktopCommentFilter,
} from "./desktop-drawer-sections";
import { CanvasCountBadge, WEB_NOWRAP_TEXT, WEB_SCROLL_Y } from "./shared-views";
import { copyLinkToClipboard, type WorkflowTranslate } from "./use-design-workflow";

export type DesktopDrawerTab = "comments" | "decisions" | "gate" | "baselines" | "tweaks";
export type { DesktopCommentFilter };

export interface DesktopDrawerProps {
  theme: PluginTheme;
  t: WorkflowTranslate;
  view: DesignView | null;
  workflow: DesignWorkflowFile | null;
  isReadOnly: boolean;
  baselineVersion: string | null;
  activeBaseline: string | null;
  selectedArtboard: string | null;
  drawerTabs: readonly DesktopDrawerTab[];
  drawerTab: DesktopDrawerTab;
  commentFilter: DesktopCommentFilter;
  openComments: readonly Comment[];
  resolvedComments: readonly Comment[];
  shownComments: readonly Comment[];
  pendingComments: readonly Comment[];
  openDecisionCount: number;
  tweaks: readonly Tweak[];
  tweakDraft: TweakValues;
  changedTweaks: number;
  revisionRounds: readonly RevisionRound[];
  snapshotRounds: readonly RevisionRound[];
  roundExpanded: Readonly<Record<string, boolean>>;
  actionBusy: string | null;
  canSendPending: boolean;
  gateResult: RunDesignGateOutput | null;
  onSelectTab(tab: DesktopDrawerTab): void;
  onClose(): void;
  onSelectCommentFilter(filter: DesktopCommentFilter): void;
  onLocateComment(commentId: string, artboardId: string): void;
  onMutateComment(id: string, action: "resolve" | "reopen" | "delete"): void;
  onSendPendingComments(): void;
  onSummaryCopied?(): void;
  onRunGate(): void;
  onAttachGateReport(): void;
  onOpenGateReport(reportId: string): void;
  onJumpToArtboard(artboardId: string): void;
  onResolveDecision(decisionId: string, chosenOptionId: string | null): Promise<void>;
  onReopenDecision(decisionId: string): Promise<void>;
  onChangeTweakDraft(id: string, value: TweakValue): void;
  onCommitTweak(tweak: Tweak, raw: TweakValue): void;
  onResetTweaks(): void;
  onViewBaseline(version: string): void;
  onCompareBaseline?(version: string): void;
  onViewRevisionSnapshot(snapshotId: string): void;
  onToggleRound(roundId: string, nextExpanded: boolean): void;
}

export function DesktopDrawer({
  theme,
  t,
  view,
  workflow,
  isReadOnly,
  baselineVersion,
  activeBaseline,
  selectedArtboard,
  drawerTabs,
  drawerTab,
  commentFilter,
  openComments,
  resolvedComments,
  shownComments,
  pendingComments,
  openDecisionCount,
  tweaks,
  tweakDraft,
  changedTweaks,
  revisionRounds,
  snapshotRounds,
  roundExpanded,
  actionBusy,
  canSendPending,
  gateResult,
  onSelectTab,
  onClose,
  onSelectCommentFilter,
  onLocateComment,
  onMutateComment,
  onSendPendingComments,
  onSummaryCopied,
  onRunGate,
  onAttachGateReport,
  onOpenGateReport,
  onJumpToArtboard,
  onResolveDecision,
  onReopenDecision,
  onChangeTweakDraft,
  onCommitTweak,
  onResetTweaks,
  onViewBaseline,
  onCompareBaseline,
  onViewRevisionSnapshot,
  onToggleRound,
}: DesktopDrawerProps) {
  const { colors } = theme;
  const muted = colors.foregroundMuted;

  const [commentQuery, setCommentQuery] = useState("");
  const [summaryCopied, setSummaryCopied] = useState(false);
  const [gateCategoryFilter, setGateCategoryFilter] = useState<string | null>(null);

  useEffect(() => {
    if (!summaryCopied) return;
    const id = setTimeout(() => setSummaryCopied(false), 2000);
    return () => clearTimeout(id);
  }, [summaryCopied]);

  useEffect(() => {
    setGateCategoryFilter(null);
  }, [gateResult?.checkedAt]);

  const filteredComments = useMemo(() => {
    const q = commentQuery.trim().toLowerCase();
    if (!q) return shownComments;
    return shownComments.filter((comment) => {
      const boardTitle = view?.artboards.find((a) => a.id === comment.anchor.artboardId)?.title ?? "";
      const hay = [
        `#${comment.number ?? ""}`,
        comment.body,
        comment.resolution ?? "",
        comment.anchor.text,
        comment.anchor.dcId ?? "",
        boardTitle,
      ]
        .join(" ")
        .toLowerCase();
      return hay.includes(q);
    });
  }, [commentQuery, shownComments, view?.artboards]);

  const gateCategories = useMemo(() => {
    if (!gateResult) return [];
    const counts = new Map<string, number>();
    if (gateResult.byCategory) {
      for (const [cat, count] of Object.entries(gateResult.byCategory)) {
        if (count > 0) counts.set(cat, count);
      }
    }
    if (counts.size === 0) {
      for (const issue of gateResult.issues) {
        const cat = issue.category ?? issue.source;
        counts.set(cat, (counts.get(cat) ?? 0) + 1);
      }
    }
    return [...counts.entries()];
  }, [gateResult]);

  const filteredGateIssues = useMemo(() => {
    if (!gateResult) return [];
    if (!gateCategoryFilter) return gateResult.issues;
    return gateResult.issues.filter((issue) => (issue.category ?? issue.source) === gateCategoryFilter);
  }, [gateCategoryFilter, gateResult]);

  const copySummary = async () => {
    if (!view) return;
    const markdown = buildReviewSummaryMarkdown(view, workflow, filteredComments, t);
    const ok = await copyLinkToClipboard(markdown);
    if (ok) {
      setSummaryCopied(true);
      onSummaryCopied?.();
    }
  };

  return (
    <View style={{ width: 368, borderLeftWidth: 1, borderLeftColor: colors.border, backgroundColor: colors.surface1 }}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "flex-start",
          gap: 4,
          padding: 8,
          borderBottomWidth: 1,
          borderBottomColor: colors.border,
        }}
      >
        <View style={{ flex: 1, minWidth: 0, flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 4 }}>
          {drawerTabs.map((tab) => {
            const label =
              tab === "comments"
                ? t("desktopTabComments")
                : tab === "decisions"
                  ? t("desktopTabDecisions")
                  : tab === "gate"
                    ? t("drawerTabGate")
                    : tab === "baselines"
                      ? t("desktopTabBaselines")
                      : t("desktopTabTweaks");
            const active = drawerTab === tab;
            const badge =
              tab === "comments"
                ? openComments.length
                : tab === "decisions"
                  ? openDecisionCount
                  : tab === "gate"
                    ? gateResult
                      ? gateResult.errors + gateResult.warnings
                      : 0
                    : tab === "baselines"
                      ? (workflow?.baselines.length ?? 0) + revisionRounds.length
                      : changedTweaks;
            const badgeTone =
              tab === "gate"
                ? gateResult && gateResult.errors > 0
                  ? "danger"
                  : "warning"
                : tab === "comments" || tab === "decisions"
                  ? "warning"
                  : "neutral";
            return (
              <Pressable
                key={tab}
                accessibilityRole="tab"
                accessibilityLabel={label}
                onPress={() => onSelectTab(tab)}
                style={{
                  flexGrow: 1,
                  flexShrink: 0,
                  flexBasis: "auto" as never,
                  paddingHorizontal: 8,
                  minHeight: 30,
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: 4,
                  borderRadius: 6,
                  backgroundColor: active ? colors.surface2 : "transparent",
                  borderWidth: 1,
                  borderColor: active ? colors.border : "transparent",
                }}
              >
                <Text
                  style={{ ...WEB_NOWRAP_TEXT, flexShrink: 0, color: active ? colors.foreground : muted, fontSize: FONT.small, fontWeight: active ? "600" : "400" }}
                >
                  {label}
                </Text>
                <CanvasCountBadge theme={theme} count={badge} tone={badgeTone} />
              </Pressable>
            );
          })}
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("desktopDrawerClose")}
          onPress={onClose}
          style={{ flexShrink: 0, width: 28, height: 28, alignItems: "center", justifyContent: "center", borderRadius: 6 }}
        >
          <Icon name="X" size={15} color={muted} />
        </Pressable>
      </View>

      <View style={{ flex: 1, minHeight: 0, padding: 12, gap: 8, ...WEB_SCROLL_Y }}>
        {drawerTab === "comments" ? (
          <DesktopCommentsTab
            theme={theme}
            t={t}
            view={view}
            isReadOnly={isReadOnly}
            selectedArtboard={selectedArtboard}
            commentFilter={commentFilter}
            openComments={openComments}
            resolvedComments={resolvedComments}
            filteredComments={filteredComments}
            commentQuery={commentQuery}
            summaryCopied={summaryCopied}
            onSelectCommentFilter={onSelectCommentFilter}
            onChangeQuery={setCommentQuery}
            onCopySummary={() => void copySummary()}
            onLocateComment={onLocateComment}
            onMutateComment={onMutateComment}
          />
        ) : null}

        {drawerTab === "decisions" && workflow ? (
          workflow.decisions.length === 0 ? (
            <Text style={{ color: muted, fontSize: FONT.small }}>{t("desktopDecisionsEmpty")}</Text>
          ) : (
            [...workflow.decisions]
              .sort((a, b) => Number(a.status !== "open") - Number(b.status !== "open"))
              .map((decision) => (
                <DesktopDecisionCard
                  key={decision.id}
                  theme={theme}
                  t={t}
                  decision={decision}
                  readOnly={isReadOnly || baselineVersion !== null}
                  busy={actionBusy === `decision:${decision.id}` || actionBusy === `reopen:${decision.id}`}
                  onResolve={onResolveDecision}
                  onReopen={onReopenDecision}
                />
              ))
          )
        ) : null}

        {drawerTab === "gate" ? (
          <DesktopGateTab
            theme={theme}
            t={t}
            view={view}
            isReadOnly={isReadOnly}
            actionBusy={actionBusy}
            gateResult={gateResult}
            gateCategories={gateCategories}
            gateCategoryFilter={gateCategoryFilter}
            filteredGateIssues={filteredGateIssues}
            onSelectCategory={setGateCategoryFilter}
            onRunGate={onRunGate}
            onAttachGateReport={onAttachGateReport}
            onOpenGateReport={onOpenGateReport}
            onJumpToArtboard={onJumpToArtboard}
          />
        ) : null}

        {drawerTab === "tweaks" ? (
          <DesktopTweaksTab
            theme={theme}
            t={t}
            tweaks={tweaks}
            tweakDraft={tweakDraft}
            changedTweaks={changedTweaks}
            isReadOnly={isReadOnly}
            actionBusy={actionBusy}
            onChangeTweakDraft={onChangeTweakDraft}
            onCommitTweak={onCommitTweak}
            onResetTweaks={onResetTweaks}
          />
        ) : null}

        {drawerTab === "baselines" && workflow ? (
          <DesktopBaselinesTab
            theme={theme}
            t={t}
            view={view}
            workflow={workflow}
            baselineVersion={baselineVersion}
            activeBaseline={activeBaseline}
            revisionRounds={revisionRounds}
            snapshotRounds={snapshotRounds}
            roundExpanded={roundExpanded}
            onViewBaseline={onViewBaseline}
            onCompareBaseline={onCompareBaseline}
            onViewRevisionSnapshot={onViewRevisionSnapshot}
            onToggleRound={onToggleRound}
            onLocateComment={onLocateComment}
          />
        ) : null}
      </View>

      {drawerTab === "comments" && canSendPending && pendingComments.length > 0 ? (
        <View
          style={{
            paddingHorizontal: 12,
            paddingBottom: 12,
            paddingTop: 8,
            borderTopWidth: 1,
            borderTopColor: colors.border,
          }}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("desktopSendPending", { count: pendingComments.length })}
            disabled={actionBusy !== null}
            onPress={onSendPendingComments}
            style={{
              flexShrink: 0,
              minHeight: 34,
              paddingHorizontal: 10,
              alignItems: "center",
              justifyContent: "center",
              borderRadius: 8,
              backgroundColor: colors.accent,
              opacity: actionBusy ? 0.5 : 1,
            }}
          >
            <Text style={{ ...WEB_NOWRAP_TEXT, flexShrink: 0, color: colors.accentForeground, fontSize: FONT.small, fontWeight: "600" }}>
              {t("desktopSendPending", { count: pendingComments.length })}
            </Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}
